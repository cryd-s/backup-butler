import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunDetail } from '../../api-types.ts';
import { get, makeApp, post, signedIn, type TestApp } from '../../http/test-helpers.ts';
import { CONNECTION_TEST_MS, LIMITS, testLimits, type Limits } from '../../limits.ts';
import { RcloneClient, RcloneError } from '../../rclone/client.ts';
import { REMOTE, renderConfig } from '../../rclone/config.ts';
import { testRcloneBinary } from '../../rclone/test-binary.ts';
import { testSamba } from '../../rclone/test-samba.ts';
import { ResticClient } from '../../restic/client.ts';
import { testResticBinary } from '../../restic/test-binary.ts';
import { SecretStore } from '../../secrets/store.ts';
import { TargetSecrets } from '../../secrets/targets.ts';
import { openDatabase } from '../../store/db.ts';
import { TargetStore } from '../../store/targets.ts';
import { TargetService, type TargetError } from '../service.ts';

// Only in CI (job `test` in .github/workflows/ci.yml, which starts the Samba server from ci/samba); skipped where
// UB_TEST_SMB_* are not set, and in CI never. The slice NAS against a real share (Design, section 6): Verbindung testen,
// Anlegen, Übernehmen, the check, a run through the app, each code of a failure, the password of section 3 with every
// kind of character (Review Focus 4) and the limit of a device that does not answer (Review Focus 3). Each test works
// in folders of its own and removes them at the end, as far as it can.

const samba = testSamba();
/** An address no one answers at: the device is off. Seen in the probe of the slice: rclone waits more than 40 s. */
const SILENT_HOST = '10.255.255.1';

describe.skipIf(samba === null)('NAS oder PC im Heimnetz against the Samba server of the tests', { timeout: 120_000 }, () => {
  const server = samba!;
  let rcloneBinary: string;
  let resticBinary: string;
  let tmp: string;
  let rclone: RcloneClient;
  /** Config files that reach a folder of this test, for the cleaning up. */
  let cleanUp: { config: string; remotePath: string }[];

  beforeAll(() => {
    rcloneBinary = testRcloneBinary();
    resticBinary = testResticBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-nas-'));
    rclone = new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(tmp, 'rclone-cache') });
    cleanUp = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // As far as it can: a folder left behind disturbs no other test, each has its own.
    for (const { config, remotePath } of cleanUp) {
      spawnSync(rcloneBinary, ['purge', `${REMOTE}:${remotePath}`], {
        env: { PATH: process.env.PATH ?? '', RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache') },
        windowsHide: true,
        timeout: 60_000,
      });
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 120_000);

  /** The body of the form for a folder of its own in `share`, which the cleaning up removes. */
  async function bodyFor(
    share: string = server.shares.writable, user: string = server.user, password: string = server.password, port: number = server.port,
  ): Promise<Record<string, unknown>> {
    const folder = `ub-test-${randomUUID()}`;
    const config = path.join(tmp, `${randomUUID()}.conf`);
    fs.writeFileSync(config, renderConfig({
      [REMOTE]: { type: 'smb', host: server.host, port, user, obscuredPass: await rclone.obscure(password) },
    }), { mode: 0o600 });
    cleanUp.push({ config, remotePath: `${share}/${folder}` });
    return { kind: 'nas', name: `NAS ${folder.slice(-6)}`, host: server.host, port, share, user, password, path: folder };
  }

  /**
   * Etappe 10: the body of the form without login for a folder of its own in `share` of the server for guests; with
   * `clean`, the cleaning up removes the folder as a guest (only where a test makes it).
   */
  function guestBodyFor(share: string, clean: boolean): Record<string, unknown> {
    const guestPort = server.guest!.port;
    const folder = `ub-test-${randomUUID()}`;
    if (clean) {
      const config = path.join(tmp, `${randomUUID()}.conf`);
      fs.writeFileSync(config, renderConfig({
        [REMOTE]: { type: 'smb', host: server.host, port: guestPort, user: 'guest', obscuredPass: null },
      }), { mode: 0o600 });
      cleanUp.push({ config, remotePath: `${share}/${folder}` });
    }
    return { kind: 'nas', name: `Gast ${folder.slice(-6)}`, host: server.host, port: guestPort, share, guest: true, path: folder };
  }

  describe('TargetService', () => {
    let configDir: string;
    let db: DatabaseSync;
    let targets: TargetStore;
    let secrets: SecretStore;
    let targetSecrets: TargetSecrets;
    let restic: ResticClient;
    let lines: string[];

    function serviceWith(limits?: Limits): TargetService {
      return new TargetService({
        targets, secrets, restic, dataRoot: path.join(tmp, 'mnt'), configDir, limits, log: (line) => lines.push(line),
        rclone: new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(configDir, 'cache', 'rclone') }),
        targetSecrets,
        scanHostKeys: async () => {
          throw new RcloneError('ssh-keyscan', 'not_found', 1, '');
        },
      });
    }

    const codeOf = (call: Promise<unknown>): Promise<unknown> =>
      call.then(() => 'kein Fehler', (e: unknown) => (e as TargetError).code ?? e);

    function tmpFolders(): string[] {
      const dir = path.join(configDir, 'secrets', 'tmp');
      return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    }

    beforeEach(() => {
      configDir = path.join(tmp, 'config');
      fs.mkdirSync(path.join(tmp, 'mnt'), { recursive: true });
      db = openDatabase(configDir);
      targets = new TargetStore(db);
      secrets = new SecretStore(configDir);
      secrets.emergencyKey();
      secrets.setBackupPassword('mein-backup-passwort');
      targetSecrets = new TargetSecrets(configDir);
      restic = new ResticClient({ binary: resticBinary, cacheDir: path.join(tmp, 'restic-cache') });
      lines = [];
    });

    afterEach(() => {
      db.close();
    });

    it('tests the connection: a new folder and the space of the share, and each refusal in its code', async () => {
      const service = serviceWith();
      const body = await bodyFor();
      expect(await service.testKind('nas', body)).toMatchObject({ ok: true, folder: 'new', freeBytes: expect.any(Number), totalBytes: expect.any(Number) });
      expect(await service.testKind('nas', { ...body, password: 'ein-falsches-erfundenes-passwort-9' })).toEqual({ ok: false, code: 'nas_logon_refused' });
      expect(await service.testKind('nas', { ...body, share: 'gibtsnicht' })).toEqual({ ok: false, code: 'nas_share_missing' });
      expect(await service.testKind('nas', { ...body, port: server.port + 1 })).toEqual({ ok: false, code: 'nas_unreachable' });
      expect(await service.testKind('nas', { ...body, host: 'gibtsnicht.invalid' })).toEqual({ ok: false, code: 'nas_unreachable' });
      // A share the user is not admitted to.
      expect(await service.testKind('nas', { ...body, user: server.special.user, password: server.special.password })).toEqual({ ok: false, code: 'nas_not_writable' });
      expect(tmpFolders()).toEqual([]);
      expect(lines.join('\n')).not.toContain(server.password);
    });

    it('sets up a target, backs up into it, checks it, and takes it over after it was removed', async () => {
      const service = serviceWith();
      const body = await bodyFor();
      const target = await service.addKind('nas', body);
      expect(target).toMatchObject({ kind: 'nas', settings: { host: server.host, port: server.port, share: 'backup', user: server.user, path: body.path } });
      const conf = targetSecrets.read(target.id, 'rclone.conf')!;
      expect(conf.split('\n').slice(0, 2)).toEqual(['[ziel]', 'type = smb']);
      expect(conf).not.toContain(server.password);
      expect(await rclone.lsjson(cleanUp[0]!.config, `backup/${String(body.path)}`)).toContainEqual({ name: 'config', isDir: false });

      const docs = path.join(tmp, 'Dokumente');
      fs.mkdirSync(docs);
      fs.writeFileSync(path.join(docs, 'a.txt'), 'a');
      await restic.backup(service.access(target), { paths: [docs], excludes: [], tags: ['kind-folder', 'item-1'], host: 'homeserver' });
      expect(await restic.snapshots(service.access(target))).toHaveLength(1);

      const health = await service.check(target.id);
      expect(health).toMatchObject({ reachable: true, freeBytes: expect.any(Number), totalBytes: expect.any(Number) });
      expect(health.freeBytes).toBeGreaterThan(0);

      // Removed, the data stays; a new add of the same folder takes the target over.
      service.remove(target.id);
      expect(await service.testKind('nas', body)).toMatchObject({ ok: true, folder: 'target' });
      const again = await service.addKind('nas', body);
      expect(again.repoId).toBe(target.repoId);
      expect(await service.check(again.id)).toMatchObject({ reachable: true });
      expect(await restic.snapshots(service.access(again))).toHaveLength(1);
      // The app has it already.
      expect(await codeOf(service.addKind('nas', { ...body, name: 'NAS zwei' }))).toBe('already_added');
    });

    it('is not reachable once the password at the device is another, with one refused login', async () => {
      const service = serviceWith();
      const target = await service.addKind('nas', await bodyFor());
      const file = targetSecrets.file(target.id, 'rclone.conf');
      const wrong = await rclone.obscure('ein-falsches-erfundenes-passwort-9');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^pass = .*$/m, `pass = ${wrong}`));
      const started = Date.now();
      expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
      // One try of the login, not rclone's ten and then restic's.
      expect(Date.now() - started).toBeLessThan(15_000);
    });

    it('refuses a share it may only read and one that is not there, and leaves nothing behind', async () => {
      const service = serviceWith();
      expect(await codeOf(service.addKind('nas', await bodyFor(server.shares.readOnly)))).toBe('nas_not_writable');
      expect(await codeOf(service.addKind('nas', { ...(await bodyFor()), share: 'gibtsnicht' }))).toBe('nas_share_missing');
      expect(await codeOf(service.addKind('nas', { ...(await bodyFor()), password: 'ein-falsches-erfundenes-passwort-9' }))).toBe('nas_logon_refused');
      expect(await codeOf(service.addKind('nas', { ...(await bodyFor()), port: server.port + 1 }))).toBe('nas_unreachable');
      expect(targets.list()).toEqual([]);
      const made = path.join(configDir, 'secrets', 'targets');
      expect(fs.existsSync(made) ? fs.readdirSync(made) : []).toEqual([]);
    });

    it('logs in with a password with a space at the start, quotes, #, =, a backslash and umlauts', async () => {
      const service = serviceWith();
      const body = await bodyFor(server.special.share, server.special.user, server.special.password);
      expect(await service.testKind('nas', body)).toMatchObject({ ok: true, folder: 'new' });
      const target = await service.addKind('nas', body);
      expect(await service.check(target.id)).toMatchObject({ reachable: true });
      expect(targetSecrets.read(target.id, 'rclone.conf')).not.toContain(server.special.password.trim());
      // Cut at either end, it is another password.
      expect(await service.testKind('nas', { ...body, password: server.special.password.trim() })).toEqual({ ok: false, code: 'nas_logon_refused' });
    });

    it('ends a device that does not answer at the limits: of the test, of the add and of the check', async () => {
      const shortCheck = 5_000;
      const service = serviceWith(testLimits({ of: (call, kind) => (kind === 'nas' && call === 'check' ? shortCheck : LIMITS.of(call, kind)) }));
      const body = await bodyFor();

      // The add looks at the device under the limit of a check of a NAS.
      let started = Date.now();
      expect(await codeOf(service.addKind('nas', { ...body, host: SILENT_HOST }))).toBe('nas_unreachable');
      expect(Date.now() - started).toBeLessThan(shortCheck + 10_000);
      expect(targets.list()).toEqual([]);

      // A target whose device is off: not reachable at the limit, as for SFTP.
      const target = await service.addKind('nas', body);
      const file = targetSecrets.file(target.id, 'rclone.conf');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^host = .*$/m, `host = ${SILENT_HOST}`));
      started = Date.now();
      expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: shortCheck });
      expect(Date.now() - started).toBeLessThan(shortCheck + 10_000);

      // Verbindung testen, under its own limit (rclone gives up on the address itself first).
      started = Date.now();
      expect(await service.testKind('nas', { ...body, host: SILENT_HOST })).toEqual({ ok: false, code: 'nas_unreachable' });
      expect(Date.now() - started).toBeLessThan(CONNECTION_TEST_MS + 10_000);
      expect(tmpFolders()).toEqual([]);
    }, CONNECTION_TEST_MS + 60_000);

    // Etappe 10: a share without login, at the second server (ci/samba/smb-gast.conf). Only what the probe of 12.12.2026
    // showed (design, „Technik" 0): the user guest with no pass line gets in and writes in `offen`, may not make a folder in
    // `offenlesen`, is not admitted to `zu`, gets „Network Name Not Found" for a share that is not there, and is refused at
    // the first server (map to guest = never). Each test works in a folder of its own.
    describe.skipIf(samba === null || samba.guest === null)('without login', { timeout: 120_000 }, () => {
      const hasPassLine = (conf: string): boolean => conf.split('\n').some((line) => line.startsWith('pass'));

      it('as a guest in a share guests write in: tests, sets up, checks, and takes the same folder over again', async () => {
        const service = serviceWith();
        const body = guestBodyFor(server.guest!.open, true);
        expect(await service.testKind('nas', body)).toMatchObject({ ok: true, folder: 'new', freeBytes: expect.any(Number), totalBytes: expect.any(Number) });
        const target = await service.addKind('nas', body);
        expect(target).toMatchObject({
          kind: 'nas', settings: { host: server.host, port: server.guest!.port, share: 'offen', user: 'guest', path: body.path, guest: true },
        });
        expect(hasPassLine(targetSecrets.read(target.id, 'rclone.conf')!)).toBe(false);
        expect(await service.check(target.id)).toMatchObject({ reachable: true });
        // Removed, the data stays; a new add of the same folder takes the target over.
        service.remove(target.id);
        const again = await service.addKind('nas', body);
        expect(again.repoId).toBe(target.repoId);
      });

      it('as a guest in a share guests may only read: the add is refused with nas_guest_not_writable', async () => {
        const service = serviceWith();
        expect(await codeOf(service.addKind('nas', guestBodyFor(server.guest!.readOnly, false)))).toBe('nas_guest_not_writable');
        expect(targets.list()).toEqual([]);
        const made = path.join(configDir, 'secrets', 'targets');
        expect(fs.existsSync(made) ? fs.readdirSync(made) : []).toEqual([]);
      });

      it('as a guest in a share that admits no guest: Verbindung testen answers nas_guest_not_writable', async () => {
        const service = serviceWith();
        expect(await service.testKind('nas', guestBodyFor(server.guest!.closed, false))).toEqual({ ok: false, code: 'nas_guest_not_writable' });
      });

      it('as a guest at a device that lets no guest in: Verbindung testen answers nas_guest_refused', async () => {
        const service = serviceWith();
        const body = { ...guestBodyFor(server.guest!.open, false), port: server.port, share: server.shares.writable };
        expect(await service.testKind('nas', body)).toEqual({ ok: false, code: 'nas_guest_refused' });
      });

      it('as a guest with a share that is not there: Verbindung testen answers nas_share_missing', async () => {
        const service = serviceWith();
        const body = { ...guestBodyFor(server.guest!.open, false), share: 'gibtsnicht' };
        expect(await service.testKind('nas', body)).toEqual({ ok: false, code: 'nas_share_missing' });
      });

      it('„Zugang ändern" from a guest to a guest of a target in a share guests write in', async () => {
        const service = serviceWith();
        const target = await service.addKind('nas', guestBodyFor(server.guest!.open, true));
        const changed = await service.changeAccess(target.id, { kind: 'nas', guest: true }, new AbortController().signal);
        expect(changed).toMatchObject({ userChanged: false, target: { settings: { user: 'guest', guest: true } } });
        expect(hasPassLine(targetSecrets.read(target.id, 'rclone.conf')!)).toBe(false);
      });

      it('„Zugang ändern" to a guest of a target of the user in a share that admits no guest: nas_guest_not_writable, nothing changed', async () => {
        const service = serviceWith();
        const target = await service.addKind('nas', await bodyFor(server.guest!.closed, server.user, server.password, server.guest!.port));
        const before = targetSecrets.read(target.id, 'rclone.conf');
        expect(await codeOf(service.changeAccess(target.id, { kind: 'nas', guest: true }, new AbortController().signal))).toBe('nas_guest_not_writable');
        expect(targets.get(target.id)!.settings).toEqual(target.settings);
        expect(targetSecrets.read(target.id, 'rclone.conf')).toBe(before);
      });
    });
  });

  describe('a run through the app', () => {
    let t: TestApp | undefined;

    afterEach(async () => {
      await t?.close();
      t = undefined;
    });

    /** Every RcloneClient of the app runs the real rclone. */
    function realRclone(): void {
      const real = new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(tmp, 'rclone-cache-app') });
      const proto = RcloneClient.prototype;
      const methods = ['programPath', 'obscure', 'about', 'lsjson', 'cat', 'rcat', 'mkdir', 'version'] as const;
      for (const name of methods) {
        const original = proto[name] as (...args: unknown[]) => unknown;
        vi.spyOn(proto, name).mockImplementation(((...args: unknown[]) => original.apply(real, args)) as never);
      }
    }

    it('backs a folder up to the share with the password of every kind of character, which stands nowhere in plain text', async () => {
      realRclone();
      t = makeApp({ restic: true });
      const cookie = await signedIn(t.app);
      expect((await post(t.app, '/api/setup/backup-password', { password: 'mein-backup-passwort' }, cookie)).statusCode).toBe(201);
      const body = await bodyFor(server.special.share, server.special.user, server.special.password);
      const added = await post(t.app, '/api/targets', body, cookie);
      expect(added.statusCode, added.body).toBe(201);
      const docs = path.join(t.sharesRoot, 'Dokumente');
      fs.mkdirSync(docs);
      fs.writeFileSync(path.join(docs, 'liesmich.txt'), 'hallo');
      // The folder, added after the only target, ticks it.
      expect((await post(t.app, '/api/items/folders', { path: docs, excluded: [] }, cookie)).statusCode).toBe(201);

      const started = await post(t.app, '/api/runs', { scope: { kind: 'all' } }, cookie);
      expect(started.statusCode).toBe(202);
      await t.queue.idle();
      const run = (await get(t.app, `/api/runs/${started.json().runId}`, cookie)).json() as RunDetail;
      expect(run.result, JSON.stringify(run.steps)).toBe('ok');
      expect(run.steps.map((s) => [s.itemName, s.code])).toContainEqual(['Dokumente', 'backup_done']);
      const listed = (await get(t.app, '/api/targets', cookie)).json() as Record<string, unknown>[];
      expect(listed[0]).toMatchObject({ kind: 'nas', reachable: true, takesUploadLimit: false });

      // Review Focus 4: the password stands in no answer, no log line, and no file but obscured in the target's file.
      const id = (added.json() as { id: string }).id;
      expect(fs.readFileSync(path.join(t.configDir, 'secrets', 'targets', id, 'rclone.conf'), 'utf8')).toMatch(/^pass = [A-Za-z0-9_-]+$/m);
      const secret = server.special.password.trim();
      const answers = [added.body, JSON.stringify(run), JSON.stringify(listed), ...t.lines];
      for (const text of answers) expect(text).not.toContain(secret);
      // The database (with its journal) and every other file under the app's folder.
      for (const entry of fs.readdirSync(t.configDir, { withFileTypes: true, recursive: true })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        expect(fs.readFileSync(file).includes(Buffer.from(secret, 'utf8')), file).toBe(false);
      }
    });
  });
});
