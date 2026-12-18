import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { limitSignal, SSH_KEYSCAN_MS } from '../limits.ts';
import { RcloneClient } from '../rclone/client.ts';
import { REMOTE, renderConfig, type SftpSection } from '../rclone/config.ts';
import { scanHostKeys } from '../rclone/keyscan.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { testSftp } from '../rclone/test-sftp.ts';
import { ResticClient } from '../restic/client.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { openDatabase } from '../store/db.ts';
import { TargetStore } from '../store/targets.ts';
import type { RemoteTargetInput } from './remote.ts';
import { TargetService } from './service.ts';

// Only in CI (job `test` in .github/workflows/ci.yml, which starts the SFTP server from ci/sftp); skipped where
// UB_TEST_SFTP_* are not set, and in CI never. Each test works in folders of its own on the server and removes them
// at the end, as far as it can.

const sftp = testSftp();

describe.skipIf(sftp === null)('remote targets against the SFTP server of the tests', { timeout: 180_000 }, () => {
  const server = sftp!;
  let rcloneBinary: string;
  let resticBinary: string;
  let tmp: string;
  let rclone: RcloneClient;
  /** Config files that reach a folder of this test, each with its section named `ziel`, for the cleaning up. */
  let cleanUp: { config: string; folder: string }[];

  beforeAll(() => {
    rcloneBinary = testRcloneBinary();
    resticBinary = testResticBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-remote-'));
    rclone = new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(tmp, 'rclone-cache') });
    cleanUp = [];
  });

  afterEach(() => {
    // As far as it can: a folder left behind disturbs no other test, each has its own.
    for (const { config, folder } of cleanUp) {
      spawnSync(rcloneBinary, ['purge', `${REMOTE}:${folder}`], {
        env: { PATH: process.env.PATH ?? '', RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache') },
        windowsHide: true,
        timeout: 60_000,
      });
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('the two-targets probe under Linux', async () => {
    // Spec 2.6: a new target over rclone gets the chunker of an existing one over rclone, and `restic copy` runs
    // between them, with one config file that holds both as [quelle] and [ziel]. Written by hand here, without the
    // code of this task.
    const scanned = await scanHostKeys('ssh-keyscan', server.host, server.port, limitSignal(SSH_KEYSCAN_MS));
    const knownHosts = path.join(tmp, 'known_hosts');
    fs.writeFileSync(knownHosts, scanned, { mode: 0o600 });
    const obscured = await rclone.obscure(server.password);
    const section = (user: string): SftpSection => ({
      type: 'sftp', host: server.host, port: server.port, user, knownHostsFile: knownHosts, obscuredPass: obscured,
    });

    const sourceFolder = `ub-test-${randomUUID()}`;
    const targetFolder = `ub-test-${randomUUID()}`;
    const sourceConfig = path.join(tmp, 'quelle.conf');
    const targetConfig = path.join(tmp, 'ziel.conf');
    fs.writeFileSync(sourceConfig, renderConfig({ [REMOTE]: section(server.users[0]) }), { mode: 0o600 });
    fs.writeFileSync(targetConfig, renderConfig({ [REMOTE]: section(server.users[1]) }), { mode: 0o600 });
    cleanUp.push({ config: sourceConfig, folder: sourceFolder }, { config: targetConfig, folder: targetFolder });

    const merged = path.join(tmp, 'zusammen.conf');
    fs.writeFileSync(merged, renderConfig({ quelle: section(server.users[0]), ziel: section(server.users[1]) }), { mode: 0o600 });

    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    const env = {
      PATH: process.env.PATH ?? '',
      RCLONE_CONFIG: merged,
      RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache'),
      RESTIC_CACHE_DIR: path.join(tmp, 'restic-cache'),
      RESTIC_PASSWORD_FILE: passwordFile,
      RESTIC_FROM_PASSWORD_FILE: passwordFile,
    };
    const options = [
      `--option=rclone.program=${rclone.programPath()}`,
      '--option=rclone.args=serve restic --stdio --b2-hard-delete',
      '--option=rclone.connections=4',
    ];
    const source = `rclone:quelle:${sourceFolder}`;
    const target = `rclone:ziel:${targetFolder}`;
    const restic = (args: string[]): string => {
      const result = runResticForTest(resticBinary, [...args, ...options], env);
      expect(result.status, `restic ${args[0]}: ${result.stderr}`).toBe(0);
      return result.stdout;
    };

    restic(['init', '--json', `--repo=${source}`]);
    restic(['init', '--json', `--repo=${target}`, `--from-repo=${source}`, '--copy-chunker-params']);
    const polynomial = (repo: string): unknown => (JSON.parse(restic(['cat', 'config', `--repo=${repo}`])) as Record<string, unknown>).chunker_polynomial;
    expect(polynomial(source)).toEqual(expect.any(String));
    expect(polynomial(target)).toBe(polynomial(source));

    const docs = path.join(tmp, 'Dokumente');
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, 'a.txt'), 'a');
    restic(['backup', '--json', `--repo=${source}`, '--host=homeserver', docs]);
    restic(['copy', '--json', `--repo=${target}`, `--from-repo=${source}`]);
    const snapshots = JSON.parse(restic(['snapshots', '--json', `--repo=${target}`])) as unknown[];
    expect(snapshots).toHaveLength(1);

    // Both folders are where each account keeps them: the source with ubtest1, the new target with ubtest2.
    expect(await rclone.lsjson(sourceConfig, sourceFolder)).toContainEqual({ name: 'config', isDir: false });
    expect(await rclone.lsjson(targetConfig, targetFolder)).toContainEqual({ name: 'config', isDir: false });
  });

  describe('TargetService', () => {
    let configDir: string;
    let db: DatabaseSync;
    let targets: TargetStore;
    let secrets: SecretStore;
    let targetSecrets: TargetSecrets;
    let restic: ResticClient;
    let service: TargetService;
    let knownHosts: string;

    /** A config file for `user` with the password and nothing else, written by hand; kept for the cleaning up. */
    async function passwordConfig(user: string, password = server.password): Promise<string> {
      const file = path.join(tmp, `${user}-${randomUUID()}.conf`);
      const section: SftpSection = {
        type: 'sftp', host: server.host, port: server.port, user, knownHostsFile: knownHosts, obscuredPass: await rclone.obscure(password),
      };
      fs.writeFileSync(file, renderConfig({ [REMOTE]: section }), { mode: 0o600 });
      return file;
    }

    /** The input of a target in a folder of its own of `user`, which the cleaning up removes. */
    async function inputFor(user: string, auth: 'key' | 'password' = 'key'): Promise<RemoteTargetInput> {
      const folder = `ub-test-${randomUUID()}`;
      cleanUp.push({ config: await passwordConfig(user), folder });
      return {
        kind: 'sftp', name: `SFTP ${folder.slice(-6)}`, host: server.host, port: server.port, user, path: folder, auth,
        password: server.password, uploadLimitMbit: null,
      };
    }

    beforeEach(async () => {
      configDir = path.join(tmp, 'config');
      fs.mkdirSync(path.join(tmp, 'mnt'), { recursive: true });
      db = openDatabase(configDir);
      targets = new TargetStore(db);
      secrets = new SecretStore(configDir);
      secrets.emergencyKey();
      secrets.setBackupPassword('mein-backup-passwort');
      targetSecrets = new TargetSecrets(configDir);
      restic = new ResticClient({ binary: resticBinary, cacheDir: path.join(tmp, 'restic-cache') });
      service = new TargetService({
        targets, secrets, restic, dataRoot: path.join(tmp, 'mnt'), configDir,
        rclone: new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(configDir, 'cache', 'rclone') }),
        targetSecrets,
        scanHostKeys: (host, port, signal) => scanHostKeys('ssh-keyscan', host, port, signal),
      });
      knownHosts = path.join(tmp, 'known_hosts');
      fs.writeFileSync(knownHosts, await scanHostKeys('ssh-keyscan', server.host, server.port, limitSignal(SSH_KEYSCAN_MS)), { mode: 0o600 });
    }, 60_000);

    afterEach(() => {
      db.close();
    });

    it('sets up a target with a key, and the account still takes its password', async () => {
      const input = await inputFor(server.users[0]);
      const { target, keyFallback } = await service.addRemote(input);
      expect(keyFallback).toBe(false);
      expect(target.settings).toMatchObject({ auth: 'key', user: server.users[0], path: input.path });
      const publicLine = service.publicKey(target.id)!;
      const fresh = await passwordConfig(server.users[0]);
      expect((await rclone.cat(fresh, '.ssh/authorized_keys'))!.split('\n')).toContain(publicLine);
      // The account still takes its password: a fresh file with user and password alone lists the folder.
      expect(await rclone.lsjson(fresh, input.path)).toContainEqual({ name: 'config', isDir: false });
      // And the target, with the key alone, is reachable.
      expect(await service.check(target.id)).toMatchObject({ reachable: true });
      expect(targetSecrets.read(target.id, 'rclone.conf')).not.toMatch(/^pass = /m);
    });

    it('falls back to the password at an account whose .ssh cannot be written', async () => {
      const input = await inputFor(server.users[2]);
      const { target, keyFallback } = await service.addRemote(input);
      expect(keyFallback).toBe(true);
      expect(target.settings).toMatchObject({ auth: 'password' });
      expect(targetSecrets.read(target.id, 'ssh-key')).toBeNull();
      expect(await service.check(target.id)).toMatchObject({ reachable: true });
    });

    it("an unchanged restic opens the target with a fresh config, the user's password and the emergency key, and lists the state", async () => {
      const input = await inputFor(server.users[1]);
      const { target } = await service.addRemote(input);
      const docs = path.join(tmp, 'Dokumente');
      fs.mkdirSync(docs);
      fs.writeFileSync(path.join(docs, 'a.txt'), 'a');
      await restic.backup(service.access(target), { paths: [docs], excludes: [], tags: ['kind-folder', 'item-1'], host: 'homeserver' });

      // Spec 2.15, 4: without the app, with what the owner has on paper.
      const fresh = await passwordConfig(server.users[1]);
      const result = runResticForTest(resticBinary, [
        'snapshots', '--json', `--repo=rclone:${REMOTE}:${input.path}`,
        `--option=rclone.program=${rclone.programPath()}`, '--option=rclone.args=serve restic --stdio --b2-hard-delete',
      ], {
        PATH: process.env.PATH ?? '', RCLONE_CONFIG: fresh, RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache'),
        RESTIC_CACHE_DIR: path.join(tmp, 'restic-cache-fresh'), RESTIC_PASSWORD_FILE: secrets.emergencyKeyFile(),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toHaveLength(1);
    });

    it('answers a connection test in words', async () => {
      const input = await inputFor(server.users[0], 'password');
      expect(await service.testConnection(input)).toMatchObject({ ok: true, folder: 'new' });
      expect(await service.testConnection({ ...input, password: 'falsches-passwort-9' })).toEqual({ ok: false, code: 'target_auth_failed' });
      expect(fs.existsSync(path.join(configDir, 'secrets', 'tmp')) ? fs.readdirSync(path.join(configDir, 'secrets', 'tmp')) : []).toEqual([]);
    });
  });
});
