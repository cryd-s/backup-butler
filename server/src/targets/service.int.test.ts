import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SKIP_MARKER, writeSkipMarker } from '../fs/paths.ts';
import { RcloneClient, RcloneError } from '../rclone/client.ts';
import { ResticClient, ResticError, type RepoAccess } from '../restic/client.ts';
import { leaveExclusiveLock, testResticBinary } from '../restic/test-binary.ts';
import { EmergencyKeyMissingError, SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { ItemStore } from '../store/items.ts';
import { openDatabase } from '../store/db.ts';
import { TargetStore } from '../store/targets.ts';
import { fileSystemTypeOf, TargetError, TargetService } from './service.ts';

const posix = process.platform !== 'win32';
const BACKUP_PASSWORD = 'mein-backup-passwort';

/** Fails the first addKey, as if the app had stopped after setting up the target. */
class KeyFailsOnce extends ResticClient {
  failed = false;

  override async addKey(repo: RepoAccess, newPasswordFile: string): Promise<void> {
    if (!this.failed) {
      this.failed = true;
      throw new ResticError('key add', 'other', 1, '');
    }
    return super.addKey(repo, newPasswordFile);
  }
}

/**
 * Every change that fs.watch reports in `dir` while `action` runs, so a file
 * that appears and disappears again is seen too. Waits a moment for late events.
 */
async function changesIn(dir: string, action: () => Promise<unknown>): Promise<string[]> {
  const changes: string[] = [];
  const watcher = fs.watch(dir, (type, name) => changes.push(`${type} ${name}`));
  watcher.on('error', (err) => changes.push(`error ${err.message}`));
  try {
    await action();
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally {
    watcher.close();
  }
  return changes;
}

describe('TargetService', { timeout: 120_000 }, () => {
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let configDir: string;
  let place: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let items: ItemStore;
  let secrets: SecretStore;
  let restic: ResticClient;
  let service: TargetService;

  /** For targets on a path rclone and ssh-keyscan are never called: here they do not exist. */
  function remoteDeps() {
    return {
      rclone: new RcloneClient({ binary: path.join(tmp, 'rclone-gibt-es-nicht'), cacheDir: path.join(configDir, 'cache', 'rclone') }),
      targetSecrets: new TargetSecrets(configDir),
      scanHostKeys: async (): Promise<string> => {
        throw new RcloneError('ssh-keyscan', 'not_installed', null, '');
      },
    };
  }

  function makeService(client: ResticClient): TargetService {
    return new TargetService({ targets, secrets, restic: client, dataRoot, configDir, ...remoteDeps() });
  }

  function missingRestic(): ResticClient {
    return new ResticClient({ binary: path.join(tmp, 'gibt-es-nicht'), cacheDir: path.join(tmp, 'cache') });
  }

  function withBackupPassword(location: string): RepoAccess {
    return { location, passwordFile: secrets.backupPasswordFile() };
  }

  const keysIn = (dir: string): string[] => fs.readdirSync(path.join(dir, 'keys'));
  const locksIn = (dir: string): string[] => fs.readdirSync(path.join(dir, 'locks'));

  function leaveLock(location: string): Promise<void> {
    return leaveExclusiveLock(binary, location, secrets.backupPasswordFile(), path.join(tmp, 'cache'));
  }

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-targets-'));
    dataRoot = path.join(tmp, 'mnt');
    configDir = path.join(dataRoot, 'user', 'appdata', 'app');
    place = path.join(dataRoot, 'disk1', 'backup');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(place, { recursive: true });
    db = openDatabase(configDir);
    targets = new TargetStore(db);
    items = new ItemStore(db);
    secrets = new SecretStore(configDir);
    restic = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    service = makeService(restic);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('needs the backup password first', async () => {
    await expect(service.addLocal('Lokale Platte', place)).rejects.toMatchObject({ code: 'backup_password_required' });
    // before anything else, also before the name is looked at
    await expect(service.addLocal('', place)).rejects.toMatchObject({ code: 'backup_password_required' });
    expect(fs.readdirSync(place)).toEqual([]);
    expect(targets.list()).toEqual([]);
  });

  it('has a TargetError with code, field and name', () => {
    const e = new TargetError('invalid_input', 'name');
    expect(e).toBeInstanceOf(Error);
    expect(e).toMatchObject({ code: 'invalid_input', field: 'name', name: 'TargetError' });
    expect(new TargetError('not_found').field).toBeUndefined();
  });

  describe('with a backup password', () => {
    beforeEach(() => {
      // The key first, as the setup does: once the password is stored, no key is made.
      secrets.emergencyKey();
      secrets.setBackupPassword(BACKUP_PASSWORD);
    });

    it('makes no new emergency key when its file is gone, and touches nothing', async () => {
      const keyFile = secrets.emergencyKeyFile();
      fs.rmSync(keyFile);
      await expect(service.addLocal('Lokale Platte', place)).rejects.toBeInstanceOf(EmergencyKeyMissingError);
      expect(fs.readdirSync(place)).toEqual([]);
      expect(targets.list()).toEqual([]);
      expect(fs.existsSync(keyFile)).toBe(false);
    });

    it('sets up an empty folder and adds the emergency key', async () => {
      const t = await service.addLocal('  Lokale Platte ', place);
      expect(t).toMatchObject({ name: 'Lokale Platte', kind: 'local', location: place });
      expect(t.repoId).toMatch(/^[0-9a-f]{64}$/);
      await expect(restic.repositoryId({ location: place, passwordFile: secrets.emergencyKeyFile() })).resolves.toBe(t.repoId);
      await expect(restic.repositoryId(withBackupPassword(place))).resolves.toBe(t.repoId);
      expect(targets.list()).toEqual([t]);
    });

    it('takes over a target that was made with the same password', async () => {
      const repo = withBackupPassword(place);
      const id = await restic.init(repo);
      const src = path.join(tmp, 'quelle');
      fs.mkdirSync(src);
      fs.writeFileSync(path.join(src, 'a.txt'), 'a');
      const stored = await restic.backup(repo, { paths: [src], excludes: [], tags: [], host: 'homeserver' });

      const t = await service.addLocal('Alte Platte', place);
      expect(t).toMatchObject({ name: 'Alte Platte', location: place, repoId: id });
      expect((await restic.snapshots(repo)).map((s) => s.id)).toEqual([stored.snapshotId]);
      await expect(restic.repositoryId({ location: place, passwordFile: secrets.emergencyKeyFile() })).resolves.toBe(id);
      expect(keysIn(place)).toHaveLength(2);
    });

    it('takes over a target that the emergency key opens already, without a third key', async () => {
      const repo = withBackupPassword(place);
      const id = await restic.init(repo);
      await restic.addKey(repo, secrets.emergencyKeyFile());

      await expect(service.addLocal('A', place)).resolves.toMatchObject({ repoId: id });
      expect(keysIn(place)).toHaveLength(2);
    });

    it('takes over a target that carries a lock of a killed process', async () => {
      const repo = withBackupPassword(place);
      const id = await restic.init(repo);
      await restic.addKey(repo, secrets.emergencyKeyFile());
      await leaveLock(place);
      const locks = locksIn(place);

      await expect(service.addLocal('A', place)).resolves.toMatchObject({ repoId: id });
      expect(locksIn(place)).toEqual(locks);
    });

    it('refuses a target made with another password', async () => {
      const other = path.join(tmp, 'anderes-passwort');
      fs.writeFileSync(other, 'anderes-passwort-7');
      await restic.init({ location: place, passwordFile: other });
      const before = fs.readdirSync(place).sort();
      const keysBefore = keysIn(place);

      const err = await service.addLocal('A', place).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TargetError);
      expect(err).toMatchObject({ code: 'target_wrong_password', name: 'TargetError' });
      const { message } = err as TargetError;
      for (const secret of [secrets.backupPasswordFile(), secrets.emergencyKeyFile(), BACKUP_PASSWORD, secrets.emergencyKey()]) {
        expect(message).not.toContain(secret);
      }
      expect(targets.list()).toEqual([]);
      expect(fs.readdirSync(place).sort()).toEqual(before);
      expect(keysIn(place)).toEqual(keysBefore);
    });

    it('refuses a folder with other files and leaves them alone', async () => {
      fs.writeFileSync(path.join(place, 'urlaub.jpg'), 'x');
      await expect(service.addLocal('A', place)).rejects.toMatchObject({ code: 'target_not_empty' });
      expect(fs.readdirSync(place)).toEqual(['urlaub.jpg']);
    });

    it('refuses a target that the backup password opens but restic cannot read, and leaves it alone', async () => {
      await restic.init(withBackupPassword(place));
      fs.chmodSync(path.join(place, 'config'), 0o644); // restic leaves its files read-only
      fs.writeFileSync(path.join(place, 'config'), 'kein ziel');
      const before = fs.readdirSync(place).sort();

      await expect(service.addLocal('A', place)).rejects.toMatchObject({ code: 'target_not_empty' });
      expect(fs.readdirSync(place).sort()).toEqual(before);
      expect(fs.readFileSync(path.join(place, 'config'), 'utf8')).toBe('kein ziel');
      expect(keysIn(place)).toHaveLength(1);
      expect(targets.list()).toEqual([]);
    });

    it('takes a folder that has a config folder instead of a config file as not empty', async () => {
      fs.mkdirSync(path.join(place, 'config'));
      fs.mkdirSync(path.join(place, 'keys'));
      await expect(service.addLocal('A', place)).rejects.toMatchObject({ code: 'target_not_empty' });
      expect(fs.readdirSync(place).sort()).toEqual(['config', 'keys']);
    });

    it('says when restic is missing and leaves an existing target alone', async () => {
      await restic.init(withBackupPassword(place));
      const before = fs.readdirSync(place).sort();

      const err = await makeService(missingRestic()).addLocal('A', place).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ResticError);
      expect(err).toMatchObject({ kind: 'not_installed' });
      expect(fs.readdirSync(place).sort()).toEqual(before);
      expect(targets.list()).toEqual([]);
    });

    it.each([['', 'name'], ['x'.repeat(41), 'name'], ['   ', 'name']])('refuses the name %j', async (name, field) => {
      await expect(service.addLocal(name, place)).rejects.toMatchObject({ code: 'invalid_input', field });
      expect(fs.readdirSync(place)).toEqual([]);
    });

    it('takes a name of 40 characters once it is trimmed', async () => {
      // The name passes; the next check, on the folder, is the one that refuses.
      fs.writeFileSync(path.join(place, 'urlaub.jpg'), 'x');
      await expect(service.addLocal(`  ${'x'.repeat(40)}  `, place)).rejects.toMatchObject({ code: 'target_not_empty' });
    });

    it('refuses a name or a place that is not text', async () => {
      await expect(service.addLocal(7 as unknown as string, place)).rejects.toMatchObject({ code: 'invalid_input', field: 'name' });
      await expect(service.addLocal('A', null as unknown as string)).rejects.toMatchObject({ code: 'invalid_input', field: 'path' });
      expect(fs.readdirSync(place)).toEqual([]);
    });

    it('refuses places outside the root, missing places and the data folder of the app', async () => {
      await expect(service.addLocal('A', path.join(dataRoot, '..', 'x'))).rejects.toMatchObject({ code: 'path_not_allowed' });
      await expect(service.addLocal('A', path.join(dataRoot, 'fehlt'))).rejects.toMatchObject({ code: 'path_not_found' });
      fs.mkdirSync(path.join(configDir, 'ziel'));
      await expect(service.addLocal('A', path.join(configDir, 'ziel'))).rejects.toMatchObject({ code: 'path_not_allowed' });
      expect(fs.readdirSync(path.join(configDir, 'ziel'))).toEqual([]);
      await expect(service.addLocal('A', path.dirname(configDir))).rejects.toMatchObject({ code: 'path_not_allowed' }); // enthält den Datenordner
      await expect(service.addLocal('A', configDir)).rejects.toMatchObject({ code: 'path_not_allowed' });
      expect(fs.existsSync(path.join(dataRoot, 'fehlt'))).toBe(false);
    });

    it('refuses a relative place and a file as the place', async () => {
      await expect(service.addLocal('A', path.join('disk1', 'backup'))).rejects.toMatchObject({ code: 'path_not_allowed' });
      const file = path.join(dataRoot, 'disk1', 'datei.txt');
      fs.writeFileSync(file, 'x');
      await expect(service.addLocal('A', file)).rejects.toMatchObject({ code: 'path_not_found' });
    });

    it('answers an unknown target with not_found', async () => {
      await expect(service.check('gibt-es-nicht')).rejects.toMatchObject({ code: 'not_found' });
      expect(() => service.remove('gibt-es-nicht')).toThrow(expect.objectContaining({ code: 'not_found' }));
    });

    it('refuses the same place or name twice', async () => {
      const first = await service.addLocal('Lokale Platte', place);
      await expect(service.addLocal('Zweite', place)).rejects.toMatchObject({ code: 'already_added' });
      expect(keysIn(place)).toHaveLength(2);

      const second = path.join(dataRoot, 'disk2', 'backup');
      fs.mkdirSync(second, { recursive: true });
      await expect(service.addLocal('LOKALE PLATTE', second)).rejects.toMatchObject({ code: 'name_taken' });
      expect(fs.readdirSync(second)).toEqual([]);
      expect(targets.list()).toEqual([first]);
    });

    it('refuses a copy of a target that is already added and leaves the copy alone', async () => {
      await service.addLocal('A', place);
      const copy = path.join(dataRoot, 'disk2', 'kopie');
      fs.cpSync(place, copy, { recursive: true });
      const before = fs.readdirSync(copy).sort();

      await expect(service.addLocal('B', copy)).rejects.toMatchObject({ code: 'already_added' });
      expect(fs.readdirSync(copy).sort()).toEqual(before);
      expect(keysIn(copy)).toHaveLength(2);
      expect(targets.list()).toHaveLength(1);
    });

    it('refuses a copy of a target that is already added also when the copy carries a lock', async () => {
      await service.addLocal('A', place);
      const copy = path.join(dataRoot, 'disk2', 'kopie');
      fs.cpSync(place, copy, { recursive: true });
      await leaveLock(copy);
      const before = fs.readdirSync(copy).sort();
      const locks = locksIn(copy);

      const changes = await changesIn(path.join(copy, 'locks'), async () => {
        await expect(service.addLocal('B', copy)).rejects.toMatchObject({ code: 'already_added' });
      });
      expect(changes).toEqual([]);
      expect(locksIn(copy)).toEqual(locks);
      expect(fs.readdirSync(copy).sort()).toEqual(before);
    });

    it('sets up a folder only once when two requests come at once', async () => {
      const results = await Promise.allSettled([service.addLocal('A', place), service.addLocal('B', place)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const refused = results.filter((r) => r.status === 'rejected');
      expect(refused).toHaveLength(1);
      expect(refused[0]!.reason).toMatchObject({ code: 'already_added' });

      const stored = targets.list();
      expect(stored).toHaveLength(1);
      expect(keysIn(place)).toHaveLength(2);
      await expect(restic.repositoryId(withBackupPassword(place))).resolves.toBe(stored[0]!.repoId);
    });

    it('answers each of two requests at once on its own, also after the first fails', async () => {
      fs.writeFileSync(path.join(place, 'urlaub.jpg'), 'x');
      const [first, second] = await Promise.allSettled([
        service.addLocal('A', place),
        service.addLocal('B', path.join(dataRoot, 'fehlt')),
      ]);
      expect(first).toMatchObject({ status: 'rejected', reason: { code: 'target_not_empty' } });
      expect(second).toMatchObject({ status: 'rejected', reason: { code: 'path_not_found' } });
    });

    it('completes a setup that stopped before the emergency key was added', async () => {
      const flaky = makeService(new KeyFailsOnce({ binary, cacheDir: path.join(tmp, 'cache') }));
      await expect(flaky.addLocal('A', place)).rejects.toBeInstanceOf(ResticError);
      expect(targets.list()).toEqual([]);
      expect(fs.readdirSync(place)).not.toContain(SKIP_MARKER);
      expect(keysIn(place)).toHaveLength(1);
      const id = await restic.repositoryId(withBackupPassword(place));

      const t = await flaky.addLocal('A', place);
      expect(t).toMatchObject({ name: 'A', location: place, repoId: id });
      await expect(restic.repositoryId({ location: place, passwordFile: secrets.emergencyKeyFile() })).resolves.toBe(id);
      expect(keysIn(place)).toHaveLength(2);
      expect(fs.readdirSync(place)).toContain(SKIP_MARKER);
    });

    it('marks the target folder and repairs a lost marker', async () => {
      const t = await service.addLocal('A', place);
      expect(fs.readdirSync(place)).toContain(SKIP_MARKER);
      fs.rmSync(path.join(place, SKIP_MARKER));
      await service.check(t.id);
      expect(fs.readdirSync(place)).toContain(SKIP_MARKER);
    });

    it('takes a folder that holds only the marker as empty', async () => {
      writeSkipMarker(place);
      await expect(service.addLocal('A', place)).resolves.toMatchObject({ location: place });
    });

    it('refuses a place below a marked folder', async () => {
      const outer = path.join(dataRoot, 'user', 'appdata', 'unraid-backup');
      fs.mkdirSync(path.join(outer, 'x'), { recursive: true });
      writeSkipMarker(outer); // so sieht der Datenordner der App über seinen zweiten Weg aus
      await expect(service.addLocal('A', path.join(outer, 'x'))).rejects.toMatchObject({ code: 'path_not_allowed' });
      expect(fs.readdirSync(path.join(outer, 'x'))).toEqual([]);
    });

    it('refuses the data folder of the app under its second path', async () => {
      const second = path.join(dataRoot, 'user', 'appdata', 'unraid-backup');
      fs.mkdirSync(path.join(second, 'secrets'), { recursive: true });
      fs.writeFileSync(path.join(second, 'backup.db'), 'x');
      writeSkipMarker(second);
      await expect(service.addLocal('A', second)).rejects.toMatchObject({ code: 'target_not_empty' });
      expect(fs.readdirSync(second).sort()).toEqual([SKIP_MARKER, 'backup.db', 'secrets'].sort());
    });

    describe('the file system of the place', () => {
      const keyFile = () => path.join(configDir, 'secrets', 'emergency-key');

      it.each([
        ['tmpfs', 0x01021994],
        ['ramfs', 0x858458f6],
        ['overlayfs', 0x794c7630],
      ])('refuses a place on %s before anything is written', async (_, type) => {
        const asked: string[] = [];
        const key = fs.readFileSync(keyFile(), 'utf8');
        const onDisk = new TargetService({
          targets, secrets, restic: missingRestic(), dataRoot, configDir, ...remoteDeps(),
          fileSystemType: async (dir) => {
            asked.push(dir);
            return type;
          },
        });
        await expect(onDisk.addLocal('A', place)).rejects.toMatchObject({ code: 'target_not_on_disk', name: 'TargetError' });
        expect(asked).toEqual([fs.realpathSync.native(place)]);
        expect(fs.readdirSync(place)).toEqual([]);
        expect(targets.list()).toEqual([]);
        expect(fs.readFileSync(keyFile(), 'utf8')).toBe(key);
      });

      it('takes a place on another file system', async () => {
        const ext4 = new TargetService({
          targets, secrets, restic, dataRoot, configDir, ...remoteDeps(), fileSystemType: async () => 0xef53,
        });
        await expect(ext4.addLocal('A', place)).resolves.toMatchObject({ location: place });
      });

      it('takes the place when the file system cannot be asked', async () => {
        const failing = new TargetService({
          targets, secrets, restic: missingRestic(), dataRoot, configDir, ...remoteDeps(),
          fileSystemType: async () => {
            throw Object.assign(new Error('ENOSYS: function not implemented, statfs'), { code: 'ENOSYS' });
          },
        });
        // Past the check, as far as restic, which is missing here.
        await expect(failing.addLocal('A', place)).rejects.toMatchObject({ name: 'ResticError', kind: 'not_installed' });
      });

      it('asks nothing when it is switched off', async () => {
        // statfs is asked once all the same, for the space of the finished target (noteSetUp): only once the target
        // stands in the store, so never for the type of a place that might be refused.
        const stored: number[] = [];
        const real = fsp.statfs.bind(fsp);
        vi.spyOn(fsp, 'statfs').mockImplementation(async (...args: Parameters<typeof fsp.statfs>) => {
          stored.push(targets.list().length);
          return real(...args);
        });
        await expect(service.addLocal('A', place)).resolves.toMatchObject({ location: place });
        expect(stored).toEqual([1]);
      });

      it('reads the type with statfs', async () => {
        expect(await fileSystemTypeOf(place)).toBe((await fsp.statfs(place)).type);
      });
    });

    it.runIf(posix)('refuses the same target under a second path', async () => {
      await service.addLocal('A', place);
      const second = path.join(dataRoot, 'zweiter-weg');
      fs.symlinkSync(place, second);
      await expect(service.addLocal('B', second)).rejects.toMatchObject({ code: 'already_added' });
      expect(keysIn(place)).toHaveLength(2);
    });

    it.runIf(posix)('refuses a link that leads below a marked folder', async () => {
      const outer = path.join(dataRoot, 'user', 'appdata', 'unraid-backup');
      fs.mkdirSync(path.join(outer, 'x'), { recursive: true });
      writeSkipMarker(outer);
      const link = path.join(dataRoot, 'verknuepfung');
      fs.symlinkSync(path.join(outer, 'x'), link);
      await expect(service.addLocal('A', link)).rejects.toMatchObject({ code: 'path_not_allowed' });
      expect(fs.readdirSync(path.join(outer, 'x'))).toEqual([]);
    });

    it.runIf(posix)('refuses a link into the data folder of the app', async () => {
      fs.mkdirSync(path.join(configDir, 'ziel'));
      const link = path.join(dataRoot, 'verknuepfung');
      fs.symlinkSync(path.join(configDir, 'ziel'), link);
      await expect(service.addLocal('A', link)).rejects.toMatchObject({ code: 'path_not_allowed' });
      expect(fs.readdirSync(path.join(configDir, 'ziel'))).toEqual([]);
    });

    it('reports a healthy target with free space', async () => {
      const t = await service.addLocal('A', place);
      const health = await service.check(t.id);
      expect(health).toMatchObject({ reachable: true, freeBytes: expect.any(Number), totalBytes: expect.any(Number) });
      expect(health.freeBytes!).toBeGreaterThan(0);
      expect(health.freeBytes!).toBeLessThanOrEqual(health.totalBytes!);
    });

    it('reports an empty folder at the place as not reachable and creates nothing there', async () => {
      const t = await service.addLocal('A', place);
      fs.rmSync(place, { recursive: true });
      fs.mkdirSync(place); // als wäre die Platte nicht eingehängt
      expect(await service.check(t.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
      expect(fs.readdirSync(place)).toEqual([]);
    });

    it('reports a missing folder as not reachable and creates nothing', async () => {
      const gone = path.join(dataRoot, 'disk3', 'backup');
      const t = targets.add({ name: 'A', kind: 'local', location: gone, repoId: 'f'.repeat(64) });
      expect(await service.check(t.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
      expect(fs.existsSync(path.join(dataRoot, 'disk3'))).toBe(false);
    });

    it('reports another target at the same place as not reachable', async () => {
      const t = await service.addLocal('A', place);
      fs.rmSync(place, { recursive: true });
      fs.mkdirSync(place);
      const otherId = await restic.init(withBackupPassword(place));
      expect(otherId).not.toBe(t.repoId);
      const before = fs.readdirSync(place).sort();
      const locks = locksIn(place);

      const changes = await changesIn(path.join(place, 'locks'), async () => {
        expect((await service.check(t.id)).reachable).toBe(false);
      });
      expect(changes).toEqual([]);
      expect(locksIn(place)).toEqual(locks);
      expect(fs.readdirSync(place).sort()).toEqual(before);
    });

    it('reports the right target as reachable while a lock of a killed process lies in it', async () => {
      const t = await service.addLocal('A', place);
      await leaveLock(place);
      const locks = locksIn(place);
      expect(locks).toHaveLength(1);

      const changes = await changesIn(path.join(place, 'locks'), async () => {
        expect(await service.check(t.id)).toMatchObject({ reachable: true });
      });
      expect(changes).toEqual([]);
      expect(locksIn(place)).toEqual(locks);
    });

    it('reports a target as not reachable when restic fails, without throwing', async () => {
      const t = await service.addLocal('A', place);
      fs.rmSync(path.join(place, SKIP_MARKER));
      expect(await makeService(missingRestic()).check(t.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
      expect(fs.readdirSync(place)).not.toContain(SKIP_MARKER);
    });

    it.runIf(posix && process.getuid?.() !== 0)('stays reachable when the marker cannot be written', async () => {
      const t = await service.addLocal('A', place);
      fs.rmSync(path.join(place, SKIP_MARKER));
      fs.chmodSync(place, 0o555);
      try {
        expect(await service.check(t.id)).toMatchObject({ reachable: true });
        expect(fs.readdirSync(place)).not.toContain(SKIP_MARKER);
      } finally {
        fs.chmodSync(place, 0o755);
      }
    });

    it('opens a target with the backup password', () => {
      const t = targets.add({ name: 'A', kind: 'local', location: place, repoId: 'f'.repeat(64) });
      expect(service.access(t)).toEqual({ location: place, passwordFile: secrets.backupPasswordFile() });
    });

    it('keeps a target that a folder still ticks', async () => {
      const t = await service.addLocal('A', place);
      const folder = items.addFolder(path.join(dataRoot, 'user', 'Fotos'), [], [t.id]);
      expect(() => service.remove(t.id)).toThrow(expect.objectContaining({ code: 'target_in_use' }));
      expect(targets.list()).toEqual([t]);
      items.update(folder.id, { targetIds: [] });
      service.remove(t.id);
      expect(targets.list()).toEqual([]);
      expect(fs.existsSync(path.join(place, 'config'))).toBe(true);
      await expect(service.check(t.id)).rejects.toMatchObject({ code: 'not_found' });
    });
  });
});
