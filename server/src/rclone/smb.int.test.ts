import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ResticClient } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { RcloneClient, RcloneError } from './client.ts';
import { REMOTE, renderConfig, type SmbSection } from './config.ts';
import { smbRefusalOf } from './smb-errors.ts';
import { testRcloneBinary } from './test-binary.ts';
import { testSamba } from './test-samba.ts';

// Only in CI (job `test` in .github/workflows/ci.yml, which starts the Samba server from ci/samba); skipped where
// UB_TEST_SMB_* are not set, and in CI never. rclone's smb as the slice NAS uses it, and the texts of the device that
// smb-errors.ts reads, as this Samba gives them. Each test works in a folder of its own and removes it at the end.

const samba = testSamba();

describe.skipIf(samba === null)('rclone against the Samba server of the tests', { timeout: 60_000 }, () => {
  const server = samba!;
  let binary: string;
  let tmp: string;
  let client: RcloneClient;
  /** The test's own folder in the share `backup`. */
  let folder: string;
  /** Config files and the folders they reach, for the cleaning up. */
  let cleanUp: { config: string; remotePath: string }[];

  async function writeConfig(change: Partial<SmbSection> & { password?: string } = {}): Promise<string> {
    const { password = server.password, ...rest } = change;
    const section: SmbSection = {
      type: 'smb', host: server.host, port: server.port, user: server.user, obscuredPass: await client.obscure(password), ...rest,
    };
    const file = path.join(tmp, `${randomUUID()}.conf`);
    fs.writeFileSync(file, renderConfig({ [REMOTE]: section }), { mode: 0o600 });
    return file;
  }

  /** The code smb-errors.ts gives the text of the failure of `call`; the failure must be an RcloneError. */
  async function codeOf(call: Promise<unknown>): Promise<string | null> {
    const error = await call.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(RcloneError);
    return smbRefusalOf((error as RcloneError).detail);
  }

  beforeAll(() => {
    binary = testRcloneBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-smb-'));
    client = new RcloneClient({ binary, cacheDir: path.join(tmp, 'cache') });
    folder = `ub-test-${randomUUID()}`;
    cleanUp = [];
  });

  afterEach(() => {
    // As far as it can: a folder left behind disturbs no other test, each has its own.
    for (const { config, remotePath } of cleanUp) {
      spawnSync(binary, ['purge', `${REMOTE}:${remotePath}`], {
        env: { PATH: process.env.PATH ?? '', RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(tmp, 'cache') },
        windowsHide: true,
        timeout: 60_000,
      });
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 60_000);

  it('lists, makes and writes in the share, and tells the space of the share', async () => {
    const config = await writeConfig();
    cleanUp.push({ config, remotePath: `backup/${folder}` });
    const before = fs.readFileSync(config);
    expect(await client.lsjson(config, `backup/${folder}`, undefined, { quick: true })).toBeNull();
    await client.mkdir(config, `backup/${folder}/a`);
    await client.rcat(config, `backup/${folder}/a/b.txt`, 'hallo\n');
    expect(await client.cat(config, `backup/${folder}/a/b.txt`)).toBe('hallo\n');
    expect(await client.lsjson(config, `backup/${folder}`)).toEqual([{ name: 'a', isDir: true }]);
    expect(await client.lsjson(config, `backup/${folder}/a`, undefined, { quick: true })).toEqual([{ name: 'b.txt', isDir: false }]);

    // H9: the space of the share, with its path; quick or not.
    for (const space of [await client.about(config, undefined, { path: 'backup' }), await client.about(config, undefined, { path: 'backup', quick: true })]) {
      expect(space.totalBytes).toBeGreaterThan(0);
      expect(space.freeBytes).toBeGreaterThan(0);
    }
    // rclone writes nothing into the file of the target.
    expect(fs.readFileSync(config).equals(before)).toBe(true);
  });

  it('logs in with a password that has a space at the start, quotes, #, =, a backslash and umlauts, obscured over stdin', async () => {
    expect(server.special.password).toMatch(/^ .*".*#.*=.*\\.*[äöü]/);
    const config = await writeConfig({ user: server.special.user, password: server.special.password });
    cleanUp.push({ config, remotePath: `${server.special.share}/${folder}` });
    expect(await client.lsjson(config, `${server.special.share}/${folder}`, undefined, { quick: true })).toBeNull();
    await client.mkdir(config, `${server.special.share}/${folder}`);
    await client.rcat(config, `${server.special.share}/${folder}/a.txt`, 'a');
    expect(await client.lsjson(config, `${server.special.share}/${folder}`)).toEqual([{ name: 'a.txt', isDir: false }]);
    // The same password without its space at the start is another one.
    const trimmed = await writeConfig({ user: server.special.user, password: server.special.password.trim() });
    expect(await codeOf(client.lsjson(trimmed, `${server.special.share}/${folder}`, undefined, { quick: true }))).toBe('nas_logon_refused');
  });

  it('gives each refusal of the device a text that smb-errors.ts knows', async () => {
    const wrong = await writeConfig({ password: 'ein-falsches-erfundenes-passwort-9' });
    expect(await codeOf(client.lsjson(wrong, `backup/${folder}`, undefined, { quick: true }))).toBe('nas_logon_refused');
    expect(await codeOf(client.about(wrong, undefined, { path: 'backup', quick: true }))).toBe('nas_logon_refused');
    const stranger = await writeConfig({ user: 'gibt-es-nicht' });
    expect(await codeOf(client.lsjson(stranger, `backup/${folder}`, undefined, { quick: true }))).toBe('nas_logon_refused');

    const good = await writeConfig();
    expect(await codeOf(client.lsjson(good, `gibtsnicht/${folder}`, undefined, { quick: true }))).toBe('nas_share_missing');

    // A share the user may only read: the folder is not there, and it cannot be made.
    expect(await client.lsjson(good, `${server.shares.readOnly}/${folder}`, undefined, { quick: true })).toBeNull();
    expect(await codeOf(client.mkdir(good, `${server.shares.readOnly}/${folder}`))).toBe('nas_not_writable');
    // A share the user is not admitted to.
    const special = await writeConfig({ user: server.special.user, password: server.special.password });
    expect(await codeOf(client.lsjson(special, `${server.shares.writable}/${folder}`, undefined, { quick: true }))).toBe('nas_not_writable');

    // Nothing listens at the port, and a name that no one knows.
    const closed = await writeConfig({ port: server.port + 1 });
    expect(await codeOf(client.lsjson(closed, `backup/${folder}`, undefined, { quick: true }))).toBe('nas_unreachable');
    const unknown = await writeConfig({ host: 'gibtsnicht.invalid' });
    expect(await codeOf(client.lsjson(unknown, `backup/${folder}`, undefined, { quick: true }))).toBe('nas_unreachable');
  });

  // Etappe 10: the user guest with no pass line at the second server (ci/samba/smb-gast.conf), as the probe of 12.12.2026
  // saw it (design, „Technik" 0), and the texts of its refusals.
  describe.skipIf(samba === null || samba.guest === null)('without login', { timeout: 60_000 }, () => {
    /** A config of the user guest with no pass line, at the server for guests unless `port` says another. */
    function guestConfig(port: number = server.guest!.port): string {
      const file = path.join(tmp, `${randomUUID()}.conf`);
      fs.writeFileSync(file, renderConfig({ [REMOTE]: { type: 'smb', host: server.host, port, user: 'guest', obscuredPass: null } }), { mode: 0o600 });
      expect(fs.readFileSync(file, 'utf8')).not.toMatch(/^pass/m);
      return file;
    }

    it('lists, makes and tells the space in a share guests write in', async () => {
      const config = guestConfig();
      const open = server.guest!.open;
      cleanUp.push({ config, remotePath: `${open}/${folder}` });
      expect(await client.lsjson(config, `${open}/${folder}`, undefined, { quick: true })).toBeNull();
      await client.mkdir(config, `${open}/${folder}`);
      expect(await client.lsjson(config, `${open}/${folder}`, undefined, { quick: true })).toEqual([]);
      const space = await client.about(config, undefined, { path: open, quick: true });
      expect(space.totalBytes).toEqual(expect.any(Number));
      expect(space.freeBytes).toEqual(expect.any(Number));
    });

    it('gives each refusal of a guest a text that smb-errors.ts knows', async () => {
      const config = guestConfig();
      // Guests may only read: no folder can be made.
      expect(await codeOf(client.mkdir(config, `${server.guest!.readOnly}/${folder}`))).toBe('nas_not_writable');
      // A share that admits no guest.
      expect(await codeOf(client.lsjson(config, `${server.guest!.closed}/${folder}`, undefined, { quick: true }))).toBe('nas_not_writable');
      // A share that is not there.
      expect(await codeOf(client.lsjson(config, `gibtsnicht/${folder}`, undefined, { quick: true }))).toBe('nas_share_missing');
      // The first server lets no guest in (map to guest = never).
      expect(await codeOf(client.lsjson(guestConfig(server.port), `${server.shares.writable}/${folder}`, undefined, { quick: true }))).toBe('nas_logon_refused');
    });
  });

  it('carries a target of restic over rclone, and restic tells a refused login in a text smb-errors.ts knows', async () => {
    const config = await writeConfig();
    cleanUp.push({ config, remotePath: `backup/${folder}` });
    const restic = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(tmp, 'restic-cache') });
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    const repo = (file: string) => ({
      location: `rclone:${REMOTE}:backup/${folder}`,
      passwordFile,
      env: { RCLONE_CONFIG: file, RCLONE_CACHE_DIR: path.join(tmp, 'cache') },
      options: [`rclone.program=${client.programPath()}`, 'rclone.args=serve restic --stdio --b2-hard-delete', 'rclone.connections=4'],
    });
    const docs = path.join(tmp, 'Dokumente');
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, 'a.txt'), 'a');
    const id = await restic.init(repo(config));
    expect(await restic.repositoryId(repo(config))).toBe(id);
    expect(await restic.backup(repo(config), { paths: [docs], excludes: [], tags: ['kind-folder', 'item-1'], host: 'homeserver' }))
      .toMatchObject({ complete: true, files: 1 });
    expect(await restic.snapshots(repo(config))).toHaveLength(1);
    expect(await client.lsjson(config, `backup/${folder}`)).toContainEqual({ name: 'config', isDir: false });

    const wrong = await writeConfig({ password: 'ein-falsches-erfundenes-passwort-9' });
    const error = await restic.repositoryId(repo(wrong)).then(() => null, (e: unknown) => e as { detail?: unknown });
    expect(error).not.toBeNull();
    expect(smbRefusalOf(String(error!.detail))).toBe('nas_logon_refused');
  });
});
