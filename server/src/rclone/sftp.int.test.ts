import { spawnSync } from 'node:child_process';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { limitSignal, SSH_KEYSCAN_MS } from '../limits.ts';
import { ResticClient } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { RcloneClient, RcloneError } from './client.ts';
import { REMOTE, renderConfig, type SftpSection } from './config.ts';
import { scanHostKeys } from './keyscan.ts';
import { testRcloneBinary } from './test-binary.ts';
import { testSftp } from './test-sftp.ts';

// Only in CI (job `test` in .github/workflows/ci.yml, which starts the SFTP server from ci/sftp); skipped where
// UB_TEST_SFTP_* are not set. Each test works in a folder of its own on the server and removes it at the end.

const sftp = testSftp();

/** A public ed25519 key in the form of known_hosts that no server has. */
function strangeHostKey(): string {
  const raw = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const field = (value: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(value.length);
    return Buffer.concat([length, value]);
  };
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from('ssh-ed25519')), field(raw)]).toString('base64')}`;
}

describe.skipIf(sftp === null)('rclone against the SFTP server of the tests', { timeout: 120_000 }, () => {
  const server = sftp!;
  let binary: string;
  let tmp: string;
  let client: RcloneClient;
  let knownHosts: string;
  let scanned: string;
  let obscured: string;
  /** The test's own folder on the server. */
  let folder: string;
  /** A config file that reaches the server with the right password, for the cleaning up. */
  let goodConfig: string;

  function section(change: Partial<SftpSection> = {}): SftpSection {
    return { type: 'sftp', host: server.host, port: server.port, user: server.users[0], knownHostsFile: knownHosts, obscuredPass: obscured, ...change };
  }

  function writeConfig(name: string, change: Partial<SftpSection> = {}): string {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, renderConfig({ [REMOTE]: section(change) }), { mode: 0o600 });
    return file;
  }

  beforeAll(() => {
    binary = testRcloneBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-sftp-'));
    client = new RcloneClient({ binary, cacheDir: path.join(tmp, 'cache') });
    scanned = await scanHostKeys('ssh-keyscan', server.host, server.port, limitSignal(SSH_KEYSCAN_MS));
    knownHosts = path.join(tmp, 'known_hosts');
    fs.writeFileSync(knownHosts, scanned, { mode: 0o600 });
    obscured = await client.obscure(server.password);
    folder = `ub-test-${randomUUID()}`;
    goodConfig = writeConfig('aufraeumen.conf');
  }, 60_000);

  afterEach(() => {
    // As far as it can: a folder left behind disturbs no other test, each has its own.
    spawnSync(binary, ['purge', `${REMOTE}:${folder}`], {
      env: { PATH: process.env.PATH ?? '', RCLONE_CONFIG: goodConfig, RCLONE_CACHE_DIR: path.join(tmp, 'cache') },
      windowsHide: true,
      timeout: 60_000,
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 60_000);

  it('lists and writes with a password and a scanned host key', async () => {
    expect(scanned.split('\n').filter((line) => line !== '').length).toBeGreaterThanOrEqual(1);
    expect(scanned).toMatch(/ssh-ed25519 /);
    const config = writeConfig('rclone.conf');
    expect(await client.lsjson(config, folder)).toBeNull();
    await client.mkdir(config, `${folder}/a`);
    await client.rcat(config, `${folder}/a/b.txt`, 'hallo\n');
    expect(await client.cat(config, `${folder}/a/b.txt`)).toBe('hallo\n');
    expect(await client.cat(config, `${folder}/a/fehlt.txt`)).toBeNull();
    expect(await client.lsjson(config, folder)).toEqual([{ name: 'a', isDir: true }]);
    expect(await client.lsjson(config, `${folder}/a`)).toEqual([{ name: 'b.txt', isDir: false }]);
    const space = await client.about(config);
    expect(space.totalBytes).toBeGreaterThan(0);
  });

  it('tells host_key_changed when the stored host key is another', async () => {
    const hostField = scanned.split('\n')[0]!.split(' ')[0]!;
    fs.writeFileSync(knownHosts, `${hostField} ${strangeHostKey()}\n`);
    const config = writeConfig('rclone.conf');
    const error = await client.lsjson(config, folder).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RcloneError);
    expect(error).toMatchObject({ kind: 'host_key_changed' });
    // Not even a missing folder: the answer is no null.
    await expect(client.cat(config, `${folder}/x.txt`)).rejects.toMatchObject({ kind: 'host_key_changed' });
  });

  it('tells auth_failed for a wrong password', async () => {
    const config = writeConfig('rclone.conf', { obscuredPass: await client.obscure('falsches-passwort-9') });
    const error = await client.lsjson(config, folder).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RcloneError);
    expect(error).toMatchObject({ kind: 'auth_failed' });
    await expect(client.cat(config, `${folder}/x.txt`)).rejects.toMatchObject({ kind: 'auth_failed' });
  });

  it('leaves the config file of the target unchanged after about, lsjson and a backup', async () => {
    const config = writeConfig('rclone.conf');
    const before = fs.readFileSync(config);
    await client.about(config);
    await client.lsjson(config, folder);
    await client.mkdir(config, folder);
    await client.lsjson(config, folder);

    const restic = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(tmp, 'restic-cache') });
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    const repo = {
      location: `rclone:${REMOTE}:${folder}/ziel`,
      passwordFile,
      env: { RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(tmp, 'cache') },
      options: [`rclone.program=${client.programPath()}`, 'rclone.args=serve restic --stdio --b2-hard-delete', 'rclone.connections=4'],
    };
    const docs = path.join(tmp, 'Dokumente');
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, 'a.txt'), 'a');
    await restic.init(repo);
    const out = await restic.backup(repo, { paths: [docs], excludes: [], tags: ['kind-folder', 'item-1'], host: 'homeserver' });
    expect(out).toMatchObject({ complete: true, files: 1 });
    expect(await restic.snapshots(repo)).toHaveLength(1);
    expect(await client.lsjson(config, `${folder}/ziel`)).toContainEqual({ name: 'config', isDir: false });

    expect(fs.readFileSync(config).equals(before)).toBe(true);
  });
});
