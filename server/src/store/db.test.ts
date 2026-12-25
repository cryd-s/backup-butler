import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountStore } from './account.ts';
import { LegacyAreaStore } from './legacy-areas.test-helper.ts';
import { ItemStore } from './items.ts';
import { MIGRATIONS } from './migrations.ts';
import { PairStore } from './pairs.ts';
import { RunStore } from './runs.ts';
import { SessionStore } from './sessions.ts';
import { SettingsStore } from './settings.ts';
import { TargetStore } from './targets.ts';
import {
  ConfigDirError, DatabaseCopyError, DataFolderNotOwnableError, DataFolderNotRootError, SchemaTooNewError, inSavepoint, openDatabase,
  openMemoryDatabase,
} from './db.ts';
import { legacyState } from './legacy-state.test-helper.ts';

/**
 * Every path a DatabaseSync was opened with, and 'open' in the order of
 * events the ownership tests record; with `failWith` set, opening throws it,
 * as on a read-only mount. Otherwise the real class.
 */
const opened = vi.hoisted(() => ({ paths: [] as string[], events: [] as string[], failWith: null as Error | null }));
vi.mock('node:sqlite', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:sqlite')>();
  class RecordingDatabaseSync extends real.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof real.DatabaseSync>) {
      opened.paths.push(String(args[0]));
      opened.events.push('open');
      if (opened.failWith !== null) throw opened.failWith;
      super(...args);
    }
  }
  return { ...real, DatabaseSync: RecordingDatabaseSync };
});

/** The thirteen columns schema 11 gives every target (Design 2.5 and 5), as an upgrade leaves them. */
const SCHEMA_11_TARGET_DEFAULTS = {
  app_settings_saved_at: null, app_settings_failures: 0, app_settings_failed_since: null, emergency_key_pending: 0,
  taken_over_at: null, taken_over_by: null, taken_from: null, taken_from_at: null, take_back_pending: 0,
  other_writer_at: null, other_writer_ack: null, prune_failures: 0, prune_failed_since: null,
} as const;

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-db-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('openMemoryDatabase', () => {
  // Etappe 7: the staged targets of connecting are read as the store holds them, in a database that never is a file.
  it('opens a database in memory with every table of the schema, and writes no file', () => {
    opened.paths.length = 0;
    const tablesOf = (db: DatabaseSync) =>
      (db.prepare("select name from sqlite_master where type = 'table' order by name").all() as { name: string }[]).map((row) => row.name);
    const memory = openMemoryDatabase();
    const onDisk = openDatabase(path.join(tmp, 'config'));
    try {
      expect(opened.paths[0]).toBe(':memory:');
      expect(tablesOf(memory)).toEqual(tablesOf(onDisk));
      expect(tablesOf(memory)).toContain('target_checks');
      expect(fs.readdirSync(tmp)).toEqual(['config']);
    } finally {
      memory.close();
      onDisk.close();
    }
  });
});

describe('inSavepoint (Etappe 9, R15)', () => {
  it('keeps what work wrote, rolls all of it back when work throws, also inside a transaction, and takes only a plain name', () => {
    const db = openDatabase(tmp);
    try {
      const values = () => (db.prepare("select key from settings where key like 'test-%' order by key").all() as { key: string }[]).map((r) => r.key);
      const put = db.prepare('insert into settings (key, value) values (?, ?)');
      expect(inSavepoint(db, 'eins', () => { put.run('test-a', '1'); return 7; })).toBe(7);
      const boom = new Error('test');
      expect(() => inSavepoint(db, 'zwei', () => { put.run('test-b', '1'); put.run('test-c', '1'); throw boom; })).toThrow(boom);
      expect(values()).toEqual(['test-a']);
      expect(db.isTransaction).toBe(false);
      // Inside an open transaction: the savepoint goes, the transaction stays open and decides.
      db.exec('begin');
      expect(() => inSavepoint(db, 'drei', () => { put.run('test-d', '1'); throw boom; })).toThrow(boom);
      inSavepoint(db, 'vier', () => { put.run('test-e', '1'); });
      expect(db.isTransaction).toBe(true);
      db.exec('commit');
      expect(values()).toEqual(['test-a', 'test-e']);
      for (const name of ['', 'a b', 'x; drop table settings', '1x', 'a-b']) {
        expect(() => inSavepoint(db, name, () => put.run('test-z', '1')), name).toThrow(TypeError);
      }
      expect(values()).toEqual(['test-a', 'test-e']);
    } finally { db.close(); }
  });
});

describe('openDatabase', () => {
  it('creates the folder and the file', () => {
    const dir = path.join(tmp, 'nested', 'config');
    openDatabase(dir).close();
    expect(fs.existsSync(path.join(dir, 'backup.db'))).toBe(true);
  });
  it('sets the schema version', () => {
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
    } finally { db.close(); }
  });
  it('keeps data across reopening', () => {
    let db = openDatabase(tmp);
    db.prepare('insert into settings values (?, ?)').run('k', 'v');
    db.close();
    db = openDatabase(tmp);
    try {
      expect(db.prepare('select value from settings where key = ?').get('k')).toEqual({ value: 'v' });
    } finally { db.close(); }
  });
  it('refuses a database from a newer version and leaves it alone', () => {
    const db = openDatabase(tmp); db.exec('pragma user_version = 109'); db.close();
    const file = path.join(tmp, 'backup.db');
    const before = fs.readFileSync(file);
    const sideFiles = fs.readdirSync(tmp).sort();
    expect(() => openDatabase(tmp)).toThrow(SchemaTooNewError);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.readdirSync(tmp).sort()).toEqual(sideFiles);
  });
  it('names the folder when it cannot be used', () => {
    const file = path.join(tmp, 'not-a-folder'); fs.writeFileSync(file, 'x');
    try { openDatabase(file); expect.unreachable(); }
    catch (e) { expect(e).toBeInstanceOf(ConfigDirError); expect((e as ConfigDirError).dir).toBe(file); }
  });
  it('refuses an existing database file it cannot write to', () => {
    openDatabase(tmp).close();
    const file = path.join(tmp, 'backup.db');
    fs.chmodSync(file, 0o444);
    try {
      let opened: DatabaseSync | undefined;
      let error: unknown;
      try { opened = openDatabase(tmp); } catch (e) { error = e; }
      opened?.close();
      expect(opened === undefined, 'opened the read-only file without an error').toBe(true);
      expect(error).toBeInstanceOf(ConfigDirError);
      expect((error as ConfigDirError).dir).toBe(tmp);
    } finally {
      fs.chmodSync(file, 0o644);
    }
  });
  const posix = process.platform !== 'win32';
  it.runIf(posix)('keeps the folder and the database private', () => {
    const dir = path.join(tmp, 'privat');
    openDatabase(dir).close();
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, 'backup.db')).mode & 0o777).toBe(0o600);
  });
  it.runIf(posix)('tightens an existing loose database', () => {
    openDatabase(tmp).close(); fs.chmodSync(path.join(tmp, 'backup.db'), 0o644);
    openDatabase(tmp).close();
    expect(fs.statSync(path.join(tmp, 'backup.db')).mode & 0o777).toBe(0o600);
  });
  it.runIf(posix)('tightens the side files of an open database too', () => {
    const db = openDatabase(tmp);
    try {
      db.exec('create table t (x)'); // in WAL mode this creates backup.db-wal and -shm
      for (const name of ['backup.db-wal', 'backup.db-shm']) fs.chmodSync(path.join(tmp, name), 0o644);
      const second = openDatabase(tmp);
      second.close();
      for (const name of ['backup.db-wal', 'backup.db-shm']) {
        expect(fs.statSync(path.join(tmp, name)).mode & 0o777, name).toBe(0o600);
      }
    } finally { db.close(); }
  });
  it('refuses a file that is not a database', () => {
    fs.writeFileSync(path.join(tmp, 'backup.db'), 'das ist keine Datenbank, sondern nur Text. '.repeat(20));
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
  });
});

describe('the owner of the data folder', () => {
  // Neither the test machines nor CI run as root: getuid, stat, lstat, chown and chmod are faked.
  const realGetuid = Object.getOwnPropertyDescriptor(process, 'getuid');
  afterEach(() => {
    vi.restoreAllMocks();
    opened.failWith = null;
    if (realGetuid) Object.defineProperty(process, 'getuid', realGetuid);
    else delete (process as { getuid?: unknown }).getuid;
  });

  /** Runs the rest of the test as `uid`; undefined: without getuid, as on Windows. */
  function runAs(uid: number | undefined): void {
    Object.defineProperty(process, 'getuid', {
      value: uid === undefined ? undefined : () => uid,
      configurable: true,
      writable: true,
    });
  }

  const same = (a: unknown, b: string) => path.resolve(String(a)) === path.resolve(b);
  const failure = (code: string, p: unknown) =>
    Object.assign(new Error(`${code}: chown '${String(p)}'`), { code });

  /**
   * Lets `dir` seem to belong to `owner`, and each entry directly in it, as
   * lstat sees it, to `entries[name]` (root when not named); stat of an entry
   * stays real. chown changes only what stat reports, the folder on disk
   * stays as it is: with `fails` it throws EPERM, with `read-only` EROFS, with
   * `keeps the group` it changes only the owner, as a mount that ignores
   * chgrp, with `plants a file` someone puts a file into the folder right
   * after it. Every chown, every chmod of `dir` and every database opened
   * lands in `opened.events`, in order.
   */
  function fakeOwner(
    dir: string,
    owner: { uid: number; gid: number },
    chown: 'works' | 'fails' | 'read-only' | 'keeps the group' | 'plants a file' = 'works',
    entries: Record<string, number> = {},
  ) {
    const realStat = fs.statSync;
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stats = realStat(p, options);
      return stats && same(p, dir) ? Object.assign(stats, owner) : stats;
    }) as typeof fs.statSync);
    const realLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stats = realLstat(p, options);
      if (!stats || !same(path.dirname(String(p)), dir)) return stats;
      return Object.assign(stats, { uid: entries[path.basename(String(p))] ?? 0 });
    }) as typeof fs.lstatSync);
    const chownSync = vi.spyOn(fs, 'chownSync').mockImplementation((p, uid, gid) => {
      opened.events.push('chown');
      if (chown === 'fails') throw failure('EPERM', p);
      if (chown === 'read-only') throw failure('EROFS', p);
      if (same(p, dir)) Object.assign(owner, chown === 'keeps the group' ? { uid } : { uid, gid });
      if (chown === 'plants a file') fs.writeFileSync(path.join(dir, 'untergeschoben'), 'x');
    });
    const realChmod = fs.chmodSync;
    const chmodSync = vi.spyOn(fs, 'chmodSync').mockImplementation((p, mode) => {
      if (same(p, dir)) opened.events.push(`chmod ${Number(mode).toString(8)}`);
      realChmod(p, mode);
    });
    opened.events.length = 0;
    opened.paths.length = 0;
    const statsOfDir = () => stat.mock.calls.filter(([p]) => same(p, dir));
    return { chownSync, chmodSync, statsOfDir };
  }

  /** Every file and folder under `dir` with the bytes of each file. */
  function snapshot(dir: string): Record<string, string> {
    const all: Record<string, string> = {};
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      all[path.relative(dir, file)] = entry.isFile() ? fs.readFileSync(file).toString('hex') : 'folder';
    }
    return all;
  }

  /** The error openDatabase throws, or undefined when it opens (and the database is closed again). */
  function errorOf(dir: string, log?: (line: string) => void): unknown {
    try {
      openDatabase(dir, log).close();
      return undefined;
    } catch (e) {
      return e;
    }
  }

  const warning = (dir: string) => `Der Datenordner ${dir} gehört nicht root und ließ sich nicht übernehmen. Andere Programme auf dem Server können darin Dateien löschen.`;

  describe('a folder of another owner', () => {
    it('takes over a folder of nobody:users when it runs as root', () => {
      runAs(0);
      const { chownSync } = fakeOwner(tmp, { uid: 99, gid: 100 });
      const lines: string[] = [];
      openDatabase(tmp, (line) => lines.push(line)).close();
      expect(chownSync.mock.calls).toEqual([[tmp, 0, 0]]);
      expect(lines).toEqual([]);
    });
    it('takes an empty folder over and closes it before it makes anything in it', () => {
      runAs(0);
      fakeOwner(tmp, { uid: 99, gid: 100 });
      openDatabase(tmp).close();
      expect(opened.events.slice(0, 3)).toEqual(['chown', 'chmod 700', 'open']);
    });
    it('refuses an empty folder it cannot take over, and makes nothing in it', () => {
      runAs(0);
      const { chownSync } = fakeOwner(tmp, { uid: 99, gid: 100 }, 'fails');
      const lines: string[] = [];
      const error = errorOf(tmp, (line) => lines.push(line));
      expect(error).toBeInstanceOf(DataFolderNotOwnableError);
      expect((error as DataFolderNotOwnableError).dir).toBe(tmp);
      expect(chownSync).toHaveBeenCalledTimes(1);
      expect(opened.paths).toEqual([]);
      expect(fs.readdirSync(tmp)).toEqual([]);
      expect(lines).toEqual([]);
    });
    it('refuses such a folder again on the next start, never as a foreign folder with files', () => {
      runAs(0);
      fakeOwner(tmp, { uid: 99, gid: 100 }, 'fails');
      for (let start = 1; start <= 2; start++) {
        expect(errorOf(tmp), `start ${start}`).toBeInstanceOf(DataFolderNotOwnableError);
        expect(fs.readdirSync(tmp), `start ${start}`).toEqual([]);
      }
      expect(opened.paths).toEqual([]);
    });
    it('leaves a read-only folder to the usual report', () => {
      runAs(0);
      const { chownSync } = fakeOwner(tmp, { uid: 99, gid: 100 }, 'read-only');
      // As on a read-only mount, the database cannot be opened.
      opened.failWith = new Error('unable to open database file');
      const error = errorOf(tmp);
      expect(error).toBeInstanceOf(ConfigDirError);
      expect((error as ConfigDirError).dir).toBe(tmp);
      expect(chownSync).toHaveBeenCalledTimes(1);
    });
    it('refuses a folder that someone fills right after it was taken over', () => {
      runAs(0);
      fakeOwner(tmp, { uid: 99, gid: 100 }, 'plants a file');
      expect(errorOf(tmp)).toBeInstanceOf(DataFolderNotRootError);
      expect(opened.paths).toEqual([]);
    });
    it('refuses a folder that is still not root\'s after the take-over', () => {
      runAs(0);
      const { chownSync } = fakeOwner(tmp, { uid: 99, gid: 100 });
      chownSync.mockImplementation(() => {}); // reports success and changes nothing
      expect(errorOf(tmp)).toBeInstanceOf(DataFolderNotOwnableError);
      expect(opened.paths).toEqual([]);
    });
    it('says nothing when root owns the folder afterwards and only the group stayed', () => {
      runAs(0);
      const { chownSync } = fakeOwner(tmp, { uid: 99, gid: 100 }, 'keeps the group');
      const lines: string[] = [];
      openDatabase(tmp, (line) => lines.push(line)).close();
      // Once before anything is made, once more after the write test for the group.
      expect(chownSync.mock.calls).toEqual([[tmp, 0, 0], [tmp, 0, 0]]);
      expect(lines).toEqual([]);
    });

    const fill = {
      'a database': (dir: string) => fs.writeFileSync(path.join(dir, 'backup.db'), 'SQLite format 3, mit fremdem Konto'),
      'only a dotfile': (dir: string) => fs.writeFileSync(path.join(dir, '.versteckt'), 'x'),
      'only a folder secrets': (dir: string) => fs.mkdirSync(path.join(dir, 'secrets')),
    };

    it.each(Object.keys(fill) as (keyof typeof fill)[])('refuses it, holding %s, and touches nothing', (what) => {
      fill[what](tmp);
      const before = snapshot(tmp);
      runAs(0);
      const { chownSync, chmodSync } = fakeOwner(tmp, { uid: 99, gid: 100 });
      const lines: string[] = [];
      const error = errorOf(tmp, (line) => lines.push(line));
      expect(error).toBeInstanceOf(DataFolderNotRootError);
      expect((error as DataFolderNotRootError).dir).toBe(tmp);
      expect(chownSync).not.toHaveBeenCalled();
      expect(chmodSync).not.toHaveBeenCalled();
      expect(opened.paths).toEqual([]);
      expect(snapshot(tmp)).toEqual(before);
      expect(lines).toEqual([]);
    });
    it('does not refuse when the folder cannot be listed; the usual way goes on', () => {
      fill['only a dotfile'](tmp);
      runAs(0);
      const { chownSync } = fakeOwner(tmp, { uid: 99, gid: 100 });
      const realReaddir = fs.readdirSync;
      vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, options?: unknown) => {
        if (same(p, tmp)) throw Object.assign(new Error(`EACCES: permission denied, scandir '${String(p)}'`), { code: 'EACCES' });
        return (realReaddir as (p: fs.PathLike, o?: unknown) => unknown)(p, options);
      }) as typeof fs.readdirSync);
      openDatabase(tmp).close();
      expect(chownSync.mock.calls).toEqual([[tmp, 0, 0]]);
    });
  });

  describe('a folder of root', () => {
    it('takes over a folder that belongs to root but to another group', () => {
      runAs(0);
      const { chownSync } = fakeOwner(tmp, { uid: 0, gid: 100 });
      openDatabase(tmp).close();
      expect(chownSync.mock.calls).toEqual([[tmp, 0, 0]]);
    });
    it('leaves a folder of root:root alone', () => {
      runAs(0);
      const { chownSync } = fakeOwner(tmp, { uid: 0, gid: 0 });
      const lines: string[] = [];
      openDatabase(tmp, (line) => lines.push(line)).close();
      expect(chownSync).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });
    it('uses it with entries of root, and the group still becomes root\'s', () => {
      fs.writeFileSync(path.join(tmp, '.versteckt'), 'x');
      fs.mkdirSync(path.join(tmp, 'secrets'));
      runAs(0);
      const { chownSync } = fakeOwner(tmp, { uid: 0, gid: 100 });
      openDatabase(tmp).close();
      expect(chownSync.mock.calls).toEqual([[tmp, 0, 0]]);
    });
    it('uses a folder of root:root whose entries are all root\'s', () => {
      openDatabase(tmp).close();
      runAs(0);
      fakeOwner(tmp, { uid: 0, gid: 0 });
      expect(errorOf(tmp)).toBeUndefined();
    });
    it.each(['a file', 'a link'])('refuses it when %s in it belongs to someone else', (what) => {
      openDatabase(tmp).close();
      const name = what === 'a file' ? 'fremd.txt' : 'verweis';
      fs.writeFileSync(path.join(tmp, name), 'x');
      runAs(0);
      // For the link: lstat (the entry itself) says 99, stat (its target) stays as it is.
      fakeOwner(tmp, { uid: 0, gid: 0 }, 'works', { [name]: 99 });
      const error = errorOf(tmp);
      expect(error).toBeInstanceOf(DataFolderNotRootError);
      expect(opened.paths).toEqual([]);
    });
    it('does not refuse when an entry cannot be read', () => {
      openDatabase(tmp).close();
      runAs(0);
      fakeOwner(tmp, { uid: 0, gid: 0 });
      const realLstat = fs.lstatSync;
      vi.mocked(fs.lstatSync).mockImplementation(((p: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (same(path.dirname(String(p)), tmp)) throw Object.assign(new Error(`EACCES: lstat '${String(p)}'`), { code: 'EACCES' });
        return realLstat(p, options);
      }) as typeof fs.lstatSync);
      expect(errorOf(tmp)).toBeUndefined();
    });
    it('opens the database all the same when the owner cannot be read, and says so', () => {
      runAs(0);
      const realStat = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (same(p, tmp)) throw Object.assign(new Error(`EACCES: permission denied, stat '${String(p)}'`), { code: 'EACCES' });
        return realStat(p, options);
      }) as typeof fs.statSync);
      const chownSync = vi.spyOn(fs, 'chownSync').mockImplementation(() => {});
      const lines: string[] = [];
      openDatabase(tmp, (line) => lines.push(line)).close();
      expect(chownSync.mock.calls).toEqual([[tmp, 0, 0]]);
      expect(lines).toEqual([warning(tmp)]);
    });
    it('takes nothing over before the write test has passed', () => {
      openDatabase(tmp).close();
      const file = path.join(tmp, 'backup.db');
      fs.chmodSync(file, 0o444);
      try {
        runAs(0);
        // Root's folder with another group, which would be taken over: a foreign
        // owner with files in it is refused before anything (see above).
        const { chownSync } = fakeOwner(tmp, { uid: 0, gid: 100 });
        const lines: string[] = [];
        expect(() => openDatabase(tmp, (line) => lines.push(line)).close()).toThrow(ConfigDirError);
        expect(chownSync).not.toHaveBeenCalled();
        expect(lines).toEqual([]);
      } finally {
        fs.chmodSync(file, 0o644);
      }
    });
  });

  describe('not as root', () => {
    it('changes no owner when it does not run as root', () => {
      runAs(1000);
      const { chownSync, statsOfDir } = fakeOwner(tmp, { uid: 99, gid: 100 });
      const lines: string[] = [];
      openDatabase(tmp, (line) => lines.push(line)).close();
      expect(chownSync).not.toHaveBeenCalled();
      expect(statsOfDir()).toEqual([]);
      expect(lines).toEqual([]);
    });
    it('changes no owner where there are no user ids', () => {
      runAs(undefined);
      const { chownSync } = fakeOwner(tmp, { uid: 99, gid: 100 });
      openDatabase(tmp).close();
      expect(chownSync).not.toHaveBeenCalled();
    });
    it('starts as before with files of another owner when it does not run as root', () => {
      fs.writeFileSync(path.join(tmp, '.versteckt'), 'x');
      runAs(1000);
      const { chownSync } = fakeOwner(tmp, { uid: 99, gid: 100 }, 'works', { '.versteckt': 99 });
      openDatabase(tmp).close();
      expect(chownSync).not.toHaveBeenCalled();
    });
    it('starts as before with files of another owner where there are no user ids', () => {
      fs.writeFileSync(path.join(tmp, '.versteckt'), 'x');
      runAs(undefined);
      fakeOwner(tmp, { uid: 99, gid: 100 }, 'works', { '.versteckt': 99 });
      openDatabase(tmp).close();
    });
  });
});

describe('schema 2', () => {
  const NEW_TABLES = ['targets', 'areas', 'items', 'item_state', 'runs', 'run_steps'];
  const tables = (db: DatabaseSync) => (db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((r) => r.name);

  /** A database exactly as stage 1 left it: the real migration 1, nothing else. */
  function makeVersion1(): string {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    old.exec(MIGRATIONS[0]!);
    old.exec('pragma user_version = 1');
    new AccountStore(old).create('anna', 'hash-1');
    const token = new SessionStore(old).create();
    old.close();
    return token;
  }

  it('upgrades a database of version 1 and keeps the account and the session', () => {
    const token = makeVersion1();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(new AccountStore(db).get()).toMatchObject({ username: 'anna', passwordHash: 'hash-1' });
      expect(new SessionStore(db).touch(token)).toBe(true);
      for (const name of NEW_TABLES) {
        expect(tables(db), name).toContain(name);
        expect(db.prepare(`select count(*) as n from ${name}`).get(), name).toEqual({ n: 0 });
      }
    } finally { db.close(); }
  });

  it('leaves the database at version 1 when the upgrade fails half way', () => {
    makeVersion1();
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    // run_steps is created late in migration 2, so the tables before it must be rolled back
    old.exec('create table run_steps (x text)');
    old.close();
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(check.prepare('pragma user_version').get()).toEqual({ user_version: 1 });
      const names = tables(check);
      for (const name of ['targets', 'areas', 'items', 'item_state', 'runs']) expect(names, name).not.toContain(name);
      expect(new AccountStore(check).get()).toMatchObject({ username: 'anna' });
    } finally { check.close(); }
  });

  // „refuses a database of version 14 and leaves it alone" stands under schema 13 now: version 13 is this schema.

  it('turns foreign keys on for the connection', () => {
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma foreign_keys').get()).toEqual({ foreign_keys: 1 });
    } finally { db.close(); }
  });
});

/**
 * A database as stage 2a left it on the owner's server: the real
 * migrations 1 and 2, WAL mode, version 2, rows written with plain SQL as
 * the stores of 2a wrote them. `extraSql` runs last, before it is closed.
 */
function stage2a(extraSql?: string): void {
  const old = new DatabaseSync(path.join(tmp, 'backup.db'));
  old.exec(MIGRATIONS[0]!);
  old.exec(MIGRATIONS[1]!);
  old.exec('pragma journal_mode = wal');
  old.exec('pragma user_version = 2');
  old.exec(`
    insert into account (id, username, password_hash, created_at)
      values (1, 'chef', 'scrypt$16384$8$1$c2FsdA$aGFzaA', '2026-11-29T08:00:00.000Z');
    insert into sessions (token_hash, created_at, last_seen_at, expires_at)
      values ('${'a'.repeat(64)}', '2026-11-29T08:00:00.000Z', '2026-11-29T09:00:00.000Z', '2026-12-29T09:00:00.000Z');
    insert into targets (id, name, kind, location, repo_id, created_at, used_bytes)
      values ('t1', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-11-29T08:10:00.000Z', 4000000000);
    insert into areas (kind, schedule, target_ids) values ('folders', '{"kind":"manual"}', '["t1"]');
    insert into items (id, kind, ref, name, enabled, excluded, created_at)
      values ('i1', 'folders', '/mnt/user/Backups/Paperless', 'Paperless', 1, '[]', '2026-11-29T08:20:00.000Z');
    insert into items (id, kind, ref, name, enabled, excluded, created_at)
      values ('i2', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '["Cache"]', '2026-11-29T08:21:00.000Z');
    insert into item_state (item_id, last_success_at, last_duration_seconds, last_size_bytes, last_result, last_snapshot_id)
      values ('i1', '2026-11-29T10:05:00.000Z', 300, 3900000000, 'ok', '${'c'.repeat(64)}');
    insert into item_state (item_id, last_success_at, last_duration_seconds, last_size_bytes, last_result, last_snapshot_id)
      values ('i2', '2026-11-29T10:06:00.000Z', 60, 1000000, 'warning', '${'d'.repeat(64)}');
    insert into runs (id, trigger, scope, started_at, finished_at, result, new_bytes, item_count, areas)
      values ('fertig', 'manual', '{"kind":"all"}', '2026-11-29T10:00:00.000Z', '2026-11-29T10:06:00.000Z', 'ok', 3900000000, 2, '["folders"]');
    insert into run_steps (run_id, at, item_name, level, code, data, detail)
      values ('fertig', '2026-11-29T10:00:01.000Z', 'Paperless', 'info', 'backup_started', '{}', null);
    insert into run_steps (run_id, at, item_name, level, code, data, detail)
      values ('fertig', '2026-11-29T10:05:00.000Z', 'Paperless', 'info', 'backup_done', '{"newBytes":3900000000,"files":120,"durationSeconds":299}', null);
    insert into runs (id, trigger, scope, started_at, finished_at, result, new_bytes, item_count, areas)
      values ('absturz', 'manual', '{"kind":"item","itemId":"i1"}', '2026-11-29T11:00:00.000Z', '2026-11-29T11:30:00.000Z', 'error', 0, 0, '[]');
    insert into run_steps (run_id, at, item_name, level, code, data, detail)
      values ('absturz', '2026-11-29T11:00:01.000Z', 'Paperless', 'info', 'backup_started', '{}', null);
    insert into run_steps (run_id, at, item_name, level, code, data, detail)
      values ('absturz', '2026-11-29T11:00:09.000Z', 'Paperless', 'info', 'backup_done', '{"newBytes":5000,"files":4,"durationSeconds":8}', null);
    insert into run_steps (run_id, at, item_name, level, code, data, detail)
      values ('absturz', '2026-11-29T11:30:00.000Z', null, 'error', 'interrupted', '{}', null);
    insert into runs (id, trigger, scope, started_at, finished_at, result, new_bytes, item_count, areas)
      values ('wartend', 'manual', '{"kind":"item","itemId":"i2"}', '2026-11-29T12:00:30.000Z', null, null, 0, 0, '[]');
    insert into runs (id, trigger, scope, started_at, finished_at, result, new_bytes, item_count, areas)
      values ('offen', 'manual', '{"kind":"all"}', '2026-11-29T12:00:00.000Z', null, null, 0, 0, '[]');
    insert into run_steps (run_id, at, item_name, level, code, data, detail)
      values ('offen', '2026-11-29T12:00:01.000Z', 'Paperless', 'info', 'backup_started', '{}', null);
    insert into run_steps (run_id, at, item_name, level, code, data, detail)
      values ('offen', '2026-11-29T12:00:07.000Z', 'Paperless', 'info', 'backup_done', '{"newBytes":1024,"files":3,"durationSeconds":6}', null);
  `);
  if (extraSql !== undefined) old.exec(extraSql);
  old.close();
}

describe('schema 3', () => {
  const rows = (db: DatabaseSync, table: string): number =>
    (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n;
  const columns = (db: DatabaseSync, table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

  it('upgrades a database of stage 2a without a manual step and loses nothing', () => {
    stage2a();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(new AccountStore(db).get()?.username).toBe('chef');
      expect([rows(db, 'sessions'), rows(db, 'targets'), rows(db, 'items')]).toEqual([1, 1, 2]);
      // Migration 4 too: never cleaned up, and the number of states not known yet.
      expect(new TargetStore(db).get('t1')).toMatchObject({ lastPrunedAt: null, expectedStates: null });
      expect(new LegacyAreaStore(db).get('folders')).toEqual({ kind: 'folders', schedule: { kind: 'manual' }, targetIds: ['t1'],
        retention: { daily: 7, weekly: 4, monthly: 12 }, nextDueAt: null, lastScheduledAt: null });
      const runs = new RunStore(db);
      expect(runs.get('fertig')).toMatchObject({ queuedAt: '2026-11-29T10:00:00.000Z', startedAt: '2026-11-29T10:00:00.000Z', result: 'ok', newBytes: 3_900_000_000 });
      expect(runs.get('absturz')).toMatchObject({ result: 'interrupted', kind: 'backup' });
      expect(runs.get('absturz')!.steps.at(-1)).toMatchObject({ code: 'interrupted', level: 'warning' });
      // 2a ended it with 0 bytes; its backup_done step says what it stored.
      expect(runs.get('absturz')).toMatchObject({ newBytes: 5000, startedAt: '2026-11-29T11:00:00.000Z' });
      // Killed while it still waited: no result, no step, so it never had its turn.
      expect(runs.get('wartend')).toMatchObject({ queuedAt: '2026-11-29T12:00:30.000Z', startedAt: null, result: null });
      expect(db.prepare('select count(*) as n from item_state where hold_bytes is not null').get()).toEqual({ n: 0 });
      expect(runs.markInterrupted().map((run) => run.id)).toEqual(['offen', 'wartend']);
      expect(runs.get('offen')).toMatchObject({ result: 'interrupted', finishedAt: '2026-11-29T12:00:07.000Z', newBytes: 1024 });
      expect(runs.get('offen')!.steps.at(-1)).toMatchObject({ code: 'interrupted', level: 'warning', itemName: null });
      expect(runs.get('wartend')).toMatchObject({
        result: 'interrupted', startedAt: null, finishedAt: '2026-11-29T12:00:30.000Z', newBytes: 0,
      });
      expect(legacyState(new ItemStore(db), 'i2')).toMatchObject({ lastResult: 'warning', lastWarning: 'unreadable' });
    } finally { db.close(); }
  });

  it('leaves the database at version 2 when the upgrade fails half way', () => {
    // The last statement of migration 3 makes this index, so everything before it must be rolled back.
    stage2a('create index runs_queued on runs (started_at)');
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(check.prepare('pragma user_version').get()).toEqual({ user_version: 2 });
      expect(columns(check, 'runs')).toContain('started_at');
      expect(columns(check, 'runs')).not.toContain('queued_at');
      expect(columns(check, 'runs')).not.toContain('kind');
      expect(columns(check, 'areas')).not.toContain('keep_daily');
      expect(columns(check, 'item_state')).not.toContain('hold_bytes');
      expect(check.prepare("select result, new_bytes from runs where id = 'absturz'").get()).toEqual({ result: 'error', new_bytes: 0 });
      expect(check.prepare("select level from run_steps where run_id = 'absturz' and code = 'interrupted'").get())
        .toEqual({ level: 'error' });
    } finally { check.close(); }
    // The copy made before the upgrade stays.
    const copy = new DatabaseSync(copyFile());
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 2 });
      expect(rows(copy, 'items')).toBe(2);
    } finally { copy.close(); }
  });

  const copyFile = () => path.join(tmp, 'backup.db.v2');
  const copies = () => fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'));

  it('keeps a copy of the database of version 2 beside it before the upgrade', () => {
    stage2a();
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v2']);
    const copy = new DatabaseSync(copyFile());
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 2 });
      expect(new AccountStore(copy).get()?.username).toBe('chef');
      expect([rows(copy, 'sessions'), rows(copy, 'targets'), rows(copy, 'items'), rows(copy, 'runs'), rows(copy, 'run_steps')])
        .toEqual([1, 1, 2, 4, 7]);
      expect(copy.prepare("select ref from items where id = 'i1'").get()).toEqual({ ref: '/mnt/user/Backups/Paperless' });
      expect(copy.prepare("select result from runs where id = 'absturz'").get()).toEqual({ result: 'error' });
      expect(columns(copy, 'item_state')).not.toContain('hold_bytes');
    } finally { copy.close(); }
  });

  it('writes no new copy on the next start and leaves the first alone', () => {
    stage2a();
    openDatabase(tmp).close();
    const first = fs.readFileSync(copyFile());
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v2']);
    expect(fs.readFileSync(copyFile()).equals(first)).toBe(true);
  });

  it('writes no copy of a fresh database', () => {
    openDatabase(tmp).close();
    openDatabase(tmp).close();
    expect(copies()).toEqual([]);
  });

  it('replaces an older file of that name', () => {
    stage2a();
    fs.writeFileSync(copyFile(), 'eine alte Datei');
    openDatabase(tmp).close();
    const copy = new DatabaseSync(copyFile());
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 2 });
      expect(rows(copy, 'items')).toBe(2);
    } finally { copy.close(); }
  });

  it('upgrades nothing when the copy cannot be written', () => {
    stage2a();
    fs.mkdirSync(copyFile());
    fs.writeFileSync(path.join(copyFile(), 'darin.txt'), 'x');
    let error: unknown;
    try {
      openDatabase(tmp).close();
    } catch (e) {
      error = e;
    } finally {
      // Whatever the start did to the folder, the temporary folder can be removed afterwards.
      fs.chmodSync(copyFile(), 0o755);
    }
    expect(error).toBeInstanceOf(DatabaseCopyError);
    expect(error).toMatchObject({ dir: tmp });
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(check.prepare('pragma user_version').get()).toEqual({ user_version: 2 });
      expect(columns(check, 'item_state')).not.toContain('hold_bytes');
      expect(rows(check, 'items')).toBe(2);
    } finally { check.close(); }
    expect(fs.readFileSync(path.join(copyFile(), 'darin.txt'), 'utf8')).toBe('x');
  });

  it.skipIf(process.platform === 'win32')('leaves the rights of a folder named like a copy alone', () => {
    stage2a();
    fs.mkdirSync(copyFile());
    fs.chmodSync(copyFile(), 0o755);
    fs.writeFileSync(path.join(copyFile(), 'darin.txt'), 'x');
    let mode = 0;
    try {
      expect(() => openDatabase(tmp)).toThrow(DatabaseCopyError);
      mode = fs.statSync(copyFile()).mode & 0o777;
      expect(fs.readFileSync(path.join(copyFile(), 'darin.txt'), 'utf8')).toBe('x');
    } finally {
      fs.chmodSync(copyFile(), 0o755);
    }
    expect(mode).toBe(0o755);
  });

  it.skipIf(process.platform === 'win32')('gives the copy the rights of the database', () => {
    stage2a();
    openDatabase(tmp).close();
    expect(fs.statSync(copyFile()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(tmp, 'backup.db')).mode & 0o777).toBe(0o600);
  });

  it('runs the upgrade only once', () => {
    stage2a();
    openDatabase(tmp).close();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(new RunStore(db).list(10).map((run) => run.id)).toEqual(['wartend', 'offen', 'absturz', 'fertig']);
    } finally { db.close(); }
  });
});

describe('schema 4', () => {
  const rows = (db: DatabaseSync, table: string): number =>
    (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n;
  const columns = (db: DatabaseSync, table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const copyFile = () => path.join(tmp, 'backup.db.v3');
  const copies = () => fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'));

  /**
   * A database as delivery 2b-1 left it: the real migrations 1 to 3, WAL
   * mode, version 3, rows written with plain SQL. `extraSql` runs last.
   */
  function stage3(extraSql?: string): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    old.exec(MIGRATIONS[0]!);
    old.exec(MIGRATIONS[1]!);
    old.exec(MIGRATIONS[2]!);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 3');
    old.exec(`
      insert into account (id, username, password_hash, created_at)
        values (1, 'chef', 'scrypt$16384$8$1$c2FsdA$aGFzaA', '2026-11-29T08:00:00.000Z');
      insert into targets (id, name, kind, location, repo_id, created_at, used_bytes)
        values ('t1', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-11-29T08:10:00.000Z', 1000);
      insert into areas (kind, schedule, target_ids, keep_daily, keep_weekly, keep_monthly, next_due_at)
        values ('folders', '{"kind":"daily","time":"03:00"}', '["t1"]', 3, 4, 12, '2026-12-01T02:00:00.000Z');
      insert into items (id, kind, ref, name, enabled, excluded, created_at)
        values ('i1', 'folders', '/mnt/user/Backups/Paperless', 'Paperless', 1, '[]', '2026-11-29T08:20:00.000Z');
      insert into item_state (item_id, last_success_at, last_duration_seconds, last_size_bytes, last_result, last_snapshot_id, last_warning, hold_bytes)
        values ('i1', '2026-11-29T10:05:00.000Z', 300, 3900000000, 'warning', '${'c'.repeat(64)}', 'shrunk', 100000000);
      insert into runs (id, trigger, scope, queued_at, started_at, finished_at, result, new_bytes, item_count, areas, kind)
        values ('fertig', 'manual', '{"kind":"all"}', '2026-11-29T10:00:00.000Z', '2026-11-29T10:00:00.000Z', '2026-11-29T10:06:00.000Z', 'ok', 5, 1, '["folders"]', 'backup');
      insert into runs (id, trigger, scope, queued_at, started_at, finished_at, result, new_bytes, item_count, areas, kind)
        values ('geloescht', 'manual', '{"kind":"item","itemId":"i1"}', '2026-11-29T11:00:00.000Z', '2026-11-29T11:00:00.000Z', '2026-11-29T11:01:00.000Z', 'ok', 0, 1, '[]', 'delete');
      insert into runs (id, trigger, scope, queued_at, started_at, finished_at, result, new_bytes, item_count, areas, kind)
        values ('offen', 'manual', '{"kind":"all"}', '2026-11-29T12:00:00.000Z', '2026-11-29T12:00:01.000Z', null, null, 0, 0, '[]', 'backup');
    `);
    if (extraSql !== undefined) old.exec(extraSql);
    old.close();
  }

  it('upgrades a database of version 3 without a manual step and loses nothing', () => {
    stage3();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(new TargetStore(db).get('t1')).toMatchObject({ id: 't1', usedBytes: 1000, lastPrunedAt: null, expectedStates: null });
      expect(columns(db, 'targets')).toEqual(expect.arrayContaining(['last_pruned_at', 'expected_states']));
      expect(new LegacyAreaStore(db).get('folders')).toMatchObject({ targetIds: ['t1'], retention: { daily: 3, weekly: 4, monthly: 12 },
        nextDueAt: '2026-12-01T02:00:00.000Z' });
      expect(legacyState(new ItemStore(db), 'i1')).toMatchObject({ lastWarning: 'shrunk', holdBytes: 100_000_000 });
      const runs = new RunStore(db);
      expect(runs.get('geloescht')).toMatchObject({ kind: 'delete', result: 'ok' });
      expect(runs.markInterrupted().map((run) => run.id)).toEqual(['offen']);
      expect(new AccountStore(db).get()?.username).toBe('chef');
      expect(copies()).toEqual(['backup.db.v3']);
    } finally { db.close(); }
  });

  it('leaves the database at version 3 when the upgrade fails', () => {
    // The last statement of migration 4 adds this column, so the one before it must be rolled back.
    stage3('alter table targets add column expected_states integer');
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(check.prepare('pragma user_version').get()).toEqual({ user_version: 3 });
      expect(columns(check, 'targets')).not.toContain('last_pruned_at');
      expect(check.prepare("select id, used_bytes from targets where id = 't1'").get()).toEqual({ id: 't1', used_bytes: 1000 });
    } finally { check.close(); }
    const copy = new DatabaseSync(copyFile());
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 3 });
      expect(copy.prepare("select id, used_bytes from targets where id = 't1'").get()).toEqual({ id: 't1', used_bytes: 1000 });
    } finally { copy.close(); }
  });

  it('keeps a copy of the database of version 3 beside it before the upgrade', () => {
    stage3();
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v3']);
    const read = () => fs.readFileSync(copyFile());
    const copy = new DatabaseSync(copyFile());
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 3 });
      expect([rows(copy, 'targets'), rows(copy, 'items'), rows(copy, 'runs')]).toEqual([1, 1, 3]);
      expect(copy.prepare("select used_bytes from targets where id = 't1'").get()).toEqual({ used_bytes: 1000 });
      expect(copy.prepare("select ref from items where id = 'i1'").get()).toEqual({ ref: '/mnt/user/Backups/Paperless' });
      expect(columns(copy, 'targets')).not.toContain('last_pruned_at');
      expect(columns(copy, 'targets')).not.toContain('expected_states');
    } finally { copy.close(); }
    const first = read();
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v3']);
    expect(read().equals(first)).toBe(true);
  });
});

describe('schema 5', () => {
  const rows = (db: DatabaseSync, table: string): number =>
    (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n;
  const columns = (db: DatabaseSync, table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const copies = () => fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'));

  /**
   * A database as the delivery "Aufräumen" left it, with the owner's data: the
   * real migrations 1 to 4, WAL mode, version 4, rows written with plain SQL.
   * `extraSql` runs last.
   */
  function stage4(extraSql?: string): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 4)) old.exec(migration);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 4');
    old.exec(`
      insert into account (id, username, password_hash, created_at)
        values (1, 'chef', 'scrypt$16384$8$1$c2FsdA$aGFzaA', '2026-11-29T08:00:00.000Z');
      insert into targets (id, name, kind, location, repo_id, created_at, used_bytes, last_pruned_at, expected_states)
        values ('t1', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-11-29T08:10:00.000Z', 4000000000,
                '2026-11-28T03:20:00.000Z', 42);
      insert into areas (kind, schedule, target_ids, keep_daily, keep_weekly, keep_monthly, next_due_at, last_scheduled_at)
        values ('folders', '{"kind":"daily","time":"03:00"}', '["t1"]', 10, 4, 12, '2026-12-01T02:00:00.000Z', '2026-11-30T02:00:00.000Z');
      insert into items (id, kind, ref, name, enabled, excluded, created_at)
        values ('i1', 'folders', '/mnt/user/Backups/Paperless', 'Paperless', 1, '[]', '2026-11-29T08:20:00.000Z');
      insert into items (id, kind, ref, name, enabled, excluded, created_at)
        values ('i2', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '["Cache"]', '2026-11-29T08:21:00.000Z');
      insert into items (id, kind, ref, name, enabled, excluded, created_at)
        values ('i3', 'folders', '/mnt/user/Rechnungen', 'Rechnungen', 0, '[]', '2026-11-29T08:22:00.000Z');
      insert into item_state (item_id, last_success_at, last_duration_seconds, last_size_bytes, last_result, last_snapshot_id, last_warning, hold_bytes)
        values ('i1', '2026-11-30T02:05:00.000Z', 300, 3900000000, 'warning', '${'c'.repeat(64)}', 'shrunk', 100000000);
      insert into item_state (item_id, last_result) values ('i2', 'error');
      insert into item_state (item_id, last_success_at, last_duration_seconds, last_size_bytes, last_result, last_snapshot_id, last_warning, hold_bytes)
        values ('i3', '2026-11-30T02:06:00.000Z', 20, 2000000, 'warning', '${'d'.repeat(64)}', 'shrunk_unreadable', 5000000);
      insert into runs (id, trigger, scope, queued_at, started_at, finished_at, result, new_bytes, item_count, areas, kind)
        values ('fertig', 'schedule', '{"kind":"area","area":"folders"}', '2026-11-30T02:00:00.000Z', '2026-11-30T02:00:00.000Z',
                '2026-11-30T02:06:00.000Z', 'warning', 5, 3, '["folders"]', 'backup');
    `);
    if (extraSql !== undefined) old.exec(extraSql);
    old.close();
  }

  it('carries a database of version 4 over so that every folder runs at the same time into the same target and keeps as many states', () => {
    stage4();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(new TargetStore(db).get('t1')).toEqual(expect.objectContaining({
        kind: 'local', location: '/mnt/user/backup', usedBytes: 4_000_000_000, lastPrunedAt: '2026-11-28T03:20:00.000Z',
        expectedStates: 42, schedule: null, nextDueAt: '2026-12-01T02:00:00.000Z', lastScheduledAt: '2026-11-30T02:00:00.000Z',
        retention: { daily: 10, weekly: 4, monthly: 12 }, settings: {}, uploadLimitMbit: null, chunkerFrom: null,
      }));
      expect(new SettingsStore(db).get('default_schedule')).toBe('{"kind":"daily","time":"03:00"}');
      const items = new ItemStore(db);
      for (const id of ['i1', 'i2', 'i3']) expect(items.get(id)).toMatchObject({ targetIds: ['t1'], retention: null });
      const pairs = new PairStore(db);
      expect(pairs.get('i1', 't1')).toMatchObject({ firstComplete: true, lastResult: 'warning', lastWarning: null, upload: null });
      expect(pairs.get('i2', 't1')).toMatchObject({ firstComplete: false, lastResult: 'error', lastSuccessAt: null });
      expect(pairs.get('i3', 't1')).toMatchObject({ lastWarning: 'unreadable' });
      expect(items.sourceState('i1')).toEqual({ lastSizeBytes: 3_900_000_000, holdBytes: 100_000_000 });
      expect(new LegacyAreaStore(db).defaultTargets('folders')).toEqual(['t1']);
      expect(db.prepare('pragma foreign_key_check').all()).toEqual([]);
      expect(copies()).toEqual(['backup.db.v4']);
      // What the run, the scheduler and the overview read until their tasks: the same as before the update.
      expect(new LegacyAreaStore(db).get('folders')).toEqual({
        kind: 'folders', schedule: { kind: 'daily', time: '03:00' }, targetIds: ['t1'], retention: { daily: 10, weekly: 4, monthly: 12 },
        nextDueAt: '2026-12-01T02:00:00.000Z', lastScheduledAt: '2026-11-30T02:00:00.000Z',
      });
      expect(legacyState(items, 'i1')).toEqual({
        lastSuccessAt: '2026-11-30T02:05:00.000Z', lastDurationSeconds: 300, lastSizeBytes: 3_900_000_000, lastResult: 'warning',
        lastSnapshotId: 'c'.repeat(64), lastWarning: 'shrunk', holdBytes: 100_000_000,
      });
      expect(legacyState(items, 'i3')).toMatchObject({ lastWarning: 'shrunk_unreadable', holdBytes: 5_000_000, lastSizeBytes: 2_000_000 });
      expect(items.get('i3')).toMatchObject({ enabled: false });
      expect(new AccountStore(db).get()?.username).toBe('chef');
      expect(new RunStore(db).get('fertig')).toMatchObject({ result: 'warning', scope: { kind: 'area', area: 'folders' } });
    } finally { db.close(); }
  });

  it('carries a database of version 2 over in one start', () => {
    stage2a();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(new TargetStore(db).get('t1')).toMatchObject({
        usedBytes: 4_000_000_000, retention: { daily: 7, weekly: 4, monthly: 12 }, schedule: null, nextDueAt: null, lastScheduledAt: null,
      });
      expect(new SettingsStore(db).get('default_schedule')).toBe('{"kind":"manual"}');
      const items = new ItemStore(db);
      for (const id of ['i1', 'i2']) expect(items.get(id)).toMatchObject({ targetIds: ['t1'], retention: null });
      const pairs = new PairStore(db);
      expect(pairs.get('i1', 't1')).toMatchObject({
        firstComplete: true, lastResult: 'ok', lastSuccessAt: '2026-11-29T10:05:00.000Z', lastDurationSeconds: 300, lastSnapshotId: 'c'.repeat(64),
      });
      // Migration 3 set it from the warning.
      expect(pairs.get('i2', 't1')).toMatchObject({ firstComplete: true, lastResult: 'warning', lastWarning: 'unreadable' });
      expect(items.sourceState('i2')).toEqual({ lastSizeBytes: 1_000_000, holdBytes: null });
      expect(new RunStore(db).markInterrupted().map((run) => run.id)).toEqual(['offen', 'wartend']);
      expect(db.prepare('pragma foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
    expect(copies()).toEqual(['backup.db.v2']);
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v2'));
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 2 });
    } finally { copy.close(); }
  });

  it('keeps version 4 and the copy when migration 5 fails', () => {
    stage4('create table item_target_state (x integer)');
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(check.prepare('pragma user_version').get()).toEqual({ user_version: 4 });
      expect(columns(check, 'targets')).not.toContain('settings');
      expect(columns(check, 'areas')).toContain('schedule');
      expect(columns(check, 'items')).not.toContain('target_ids');
      expect(check.prepare("select id, used_bytes from targets where id = 't1'").get()).toEqual({ id: 't1', used_bytes: 4000000000 });
      expect(check.prepare("select count(*) as n from settings where key = 'default_schedule'").get()).toEqual({ n: 0 });
    } finally { check.close(); }
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v4'));
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 4 });
      expect(rows(copy, 'items')).toBe(3);
    } finally { copy.close(); }
  });

  it("carries over odd rows of the owner's database", () => {
    stage4(`
      update areas set target_ids = '["weg"]', schedule = 'nicht json' where kind = 'folders';
      insert into areas (kind, schedule, target_ids) values ('docker', '{"kind":"manual"}', '[]');
    `);
    const db = openDatabase(tmp);
    try {
      const items = new ItemStore(db);
      for (const id of ['i1', 'i2', 'i3']) expect(items.get(id)).toMatchObject({ targetIds: [] });
      expect(rows(db, 'item_target_state')).toBe(0);
      expect(new SettingsStore(db).get('default_schedule')).toBe('nicht json');
      expect(db.prepare('select kind from areas order by kind').all()).toEqual([{ kind: 'docker' }, { kind: 'folders' }]);
      expect(new LegacyAreaStore(db).get('folders').schedule).toBe('nicht json');
      // Size and hold stay with the folder.
      expect(items.sourceState('i1')).toEqual({ lastSizeBytes: 3_900_000_000, holdBytes: 100_000_000 });
      expect(new TargetStore(db).get('t1')).toMatchObject({ nextDueAt: null, lastScheduledAt: null, retention: { daily: 10, weekly: 4, monthly: 12 } });
      expect(db.prepare('pragma foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });

  it('area without a target', () => {
    stage4("update areas set target_ids = '[]' where kind = 'folders'");
    const db = openDatabase(tmp);
    try {
      const items = new ItemStore(db);
      for (const id of ['i1', 'i2', 'i3']) expect(items.get(id)).toMatchObject({ targetIds: [] });
      expect(rows(db, 'item_target_state')).toBe(0);
      expect(new TargetStore(db).get('t1')).toMatchObject({
        nextDueAt: null, lastScheduledAt: null, retention: { daily: 10, weekly: 4, monthly: 12 }, expectedStates: 42,
      });
      expect(new LegacyAreaStore(db).defaultTargets('folders')).toEqual([]);
      expect(db.prepare('pragma foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });

  it('refuses a target whose location breaks the rule', () => {
    stage4();
    const db = openDatabase(tmp);
    try {
      let n = 0;
      const insert = (id: string, kind: string, location: string): void => {
        n += 1;
        db.prepare('insert into targets (id, name, kind, location, repo_id, created_at) values (?, ?, ?, ?, ?, ?)')
          .run(id, `Ziel ${n}`, kind, location, `repo-${n}`, '2026-12-01T00:00:00.000Z');
      };
      expect(() => insert('t2', 'sftp', 'rclone:ziel:x')).toThrow('CHECK constraint failed');
      expect(() => insert('t3', 'local', 'relative/x')).toThrow('CHECK constraint failed');
      expect(() => insert('t4', 'sftp', '/mnt/x')).toThrow('CHECK constraint failed');
      expect(() => insert('t5', 'sftp', 'C:\\x')).toThrow('CHECK constraint failed');
      expect(() => insert('t6', 'cloud', 'cloud:t6')).toThrow('CHECK constraint failed');
      expect(() => insert('t2', 'storagebox', 'storagebox:t2')).not.toThrow();
      expect(() => insert('t7', 'local', '/mnt/x')).not.toThrow();
      expect(() => insert('t8', 'local', 'C:\\x')).not.toThrow();
      expect(rows(db, 'targets')).toBe(4);
    } finally { db.close(); }
  });

  it('refuses a folder retention of 1000', () => {
    stage4();
    const db = openDatabase(tmp);
    try {
      expect(() => db.prepare('update items set keep_daily = 1000').run()).toThrow('CHECK constraint failed: keep_daily between 0 and 999');
      expect(db.prepare('select keep_daily, keep_weekly, keep_monthly from items').all()).toEqual([
        { keep_daily: null, keep_weekly: null, keep_monthly: null },
        { keep_daily: null, keep_weekly: null, keep_monthly: null },
        { keep_daily: null, keep_weekly: null, keep_monthly: null },
      ]);
    } finally { db.close(); }
  });
});

describe('schema 6', () => {
  const columns = (db: DatabaseSync, table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

  /** A database as „Ziele außerhalb, Teil 3" left it: the real migrations 1 to 5, version 5, a local folder and a USB-Platte. */
  function stage5(extraSql?: string): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 5)) old.exec(migration);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 5');
    old.exec(`
      insert into targets (id, name, kind, location, repo_id, created_at, next_due_at)
        values ('t1', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-12-01T08:00:00.000Z', '2026-12-04T02:00:00.000Z');
      insert into targets (id, name, kind, location, repo_id, created_at)
        values ('t2', 'USB-Platte', 'usb', '/mnt/disks/usb/backup', '${'c'.repeat(64)}', '2026-12-01T08:10:00.000Z');
    `);
    if (extraSql !== undefined) old.exec(extraSql);
    old.close();
  }

  it('gives every target of version 5 the column missed_at, empty, and keeps everything else', () => {
    stage5();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(columns(db, 'targets')).toContain('missed_at');
      const store = new TargetStore(db);
      expect(store.get('t1')).toMatchObject({ kind: 'local', location: '/mnt/user/backup', nextDueAt: '2026-12-04T02:00:00.000Z', missedAt: null });
      expect(store.get('t2')).toMatchObject({ kind: 'usb', location: '/mnt/disks/usb/backup', missedAt: null });
      expect(fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'))).toEqual(['backup.db.v5']);
    } finally { db.close(); }
  });

  it('keeps version 5 when migration 6 fails', () => {
    stage5('alter table targets add column missed_at text');
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(check.prepare('pragma user_version').get()).toEqual({ user_version: 5 });
    } finally { check.close(); }
  });
});

describe('schema 7', () => {
  it('migrates a schema 6 database with folders, pairs and a USB target to 7', () => {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 6)) old.exec(migration);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 6');
    old.exec(`
      insert into targets (id, name, kind, location, repo_id, created_at, next_due_at)
        values ('t1', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-12-01T08:00:00.000Z', '2026-12-04T02:00:00.000Z');
      insert into targets (id, name, kind, location, repo_id, created_at, missed_at)
        values ('t2', 'USB-Platte', 'usb', '/mnt/disks/usb/backup', '${'c'.repeat(64)}', '2026-12-01T08:10:00.000Z', '2026-12-02T02:00:00.000Z');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
        values ('i1', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '[]', '2026-12-01T08:20:00.000Z', '["t1","t2"]');
      insert into item_target_state (item_id, target_id, last_success_at, last_result, first_complete)
        values ('i1', 't1', '2026-12-02T02:05:00.000Z', 'ok', 1);
    `);
    const itemsBefore = old.prepare('select * from items order by id').all();
    const targetsBefore = old.prepare('select * from targets order by id').all();
    const pairsBefore = old.prepare('select * from item_target_state order by item_id, target_id').all();
    old.close();

    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      // Schema 10 adds ticked_at (the switched-on folder ticks both targets) and the four columns of reachability.
      expect(db.prepare('select * from items order by id').all()).toEqual(itemsBefore.map((row) => ({
        ...row, ticked_at: expect.stringMatching(/^\{"t1":"[^"]+","t2":"[^"]+"\}$/),
      })));
      expect(db.prepare('select * from targets order by id').all()).toEqual(targetsBefore.map((row) => ({
        ...row, chunker_polynomial: null,
        last_check_at: null, unreachable_since: null, unreachable_checks: 0, reach_problem: null,
        // Schema 11: the columns of saving the settings, of taking over and of the clean-up, all at their defaults.
        ...SCHEMA_11_TARGET_DEFAULTS,
        // Schema 13: no kinds noted for the missed USB-Platte, which counts as all three.
        missed_areas: null,
      })));
      expect(db.prepare('select * from item_target_state order by item_id, target_id').all()).toEqual(pairsBefore.map((row) => ({ ...row, copied_from: null, copied_state_at: null })));
      expect(db.prepare('select count(*) as n from containers').get()).toEqual({ n: 0 });
      for (const table of ['container_needs', 'container_suggestions_refused', 'stopped_units', 'set_aside']) {
        expect(db.prepare(`select count(*) as n from ${table}`).get()).toEqual({ n: 0 });
      }
      expect(db.prepare('pragma synchronous').get()).toEqual({ synchronous: 2 });
      expect(fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'))).toEqual(['backup.db.v6']);
    } finally { db.close(); }
  });

  it('opens a fresh database with synchronous FULL', () => {
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma synchronous').get()).toEqual({ synchronous: 2 });
    } finally { db.close(); }
  });
});

describe('schema 8', () => {
  const tables = (db: DatabaseSync) => (db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((r) => r.name);
  const columns = (db: DatabaseSync, table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const copies = () => fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'));
  const ENTRIES = 'select kind, unit_id, name, item_id, run_id, purpose, stopped_at from stopped_units';

  /**
   * A database as Etappe 4 left it: the real migrations 1 to 7, WAL mode, version 7, a folder, a container and three
   * open entries of containers on the crash list, written out of the order of their times (one with run_id null, two
   * at the same time). `extraSql` runs last.
   */
  function stage7(extraSql?: string): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 7)) old.exec(migration);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 7');
    old.exec(`
      insert into targets (id, name, kind, location, repo_id, created_at)
        values ('t1', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-12-01T08:00:00.000Z');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
        values ('i1', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '[]', '2026-12-01T08:20:00.000Z', '["t1"]');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
        values ('i2', 'docker', 'nextcloud', 'nextcloud', 1, '[]', '2026-12-01T08:21:00.000Z', '["t1"]');
      insert into containers (item_id, stop_wait_seconds) values ('i2', 90);
      insert into stopped_units (kind, unit_id, name, item_id, run_id, purpose, stopped_at)
        values ('container', 'c-spaet', 'nextcloud', 'i2', 'r1', 'backup', '2026-12-03T10:00:05.000Z');
      insert into stopped_units (kind, unit_id, name, item_id, run_id, purpose, stopped_at)
        values ('container', 'c-frueh-b', 'mariadb', null, null, 'restore', '2026-12-03T10:00:00.000Z');
      insert into stopped_units (kind, unit_id, name, item_id, run_id, purpose, stopped_at)
        values ('container', 'c-frueh-a', 'redis', null, 'r1', 'backup', '2026-12-03T10:00:00.000Z');
    `);
    if (extraSql !== undefined) old.exec(extraSql);
    old.close();
  }

  /** The entries of stage7 in the order they were written. */
  function entriesOf(db: DatabaseSync): unknown[] {
    return db.prepare(`${ENTRIES} order by rowid`).all();
  }

  it('migration 8 keeps open container entries in order', () => {
    stage7();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = entriesOf(check);
    const listedBefore = check.prepare(`${ENTRIES} order by stopped_at, rowid`).all();
    check.close();
    expect(before).toHaveLength(3);

    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(entriesOf(db)).toEqual(before);
      expect(db.prepare(`${ENTRIES} order by stopped_at, rowid`).all()).toEqual(listedBefore);
      expect(db.prepare(`${ENTRIES} order by stopped_at, rowid`).all().map((row) => (row as { unit_id: string }).unit_id))
        .toEqual(['c-frueh-b', 'c-frueh-a', 'c-spaet']);
      expect(columns(db, 'stopped_units')).toEqual([
        'kind', 'unit_id', 'name', 'item_id', 'run_id', 'purpose', 'stopped_at', 'wait_seconds',
      ]);
      expect(db.prepare('select wait_seconds from stopped_units').all()).toEqual([
        { wait_seconds: null }, { wait_seconds: null }, { wait_seconds: null },
      ]);
      expect(db.prepare("select unit_id, run_id from stopped_units where run_id is null").all())
        .toEqual([{ unit_id: 'c-frueh-b', run_id: null }]);
      expect(tables(db)).not.toContain('stopped_units_new');
      // Everything else of Etappe 4 stays as it was.
      expect(db.prepare('select item_id, stop_wait_seconds from containers').all()).toEqual([{ item_id: 'i2', stop_wait_seconds: 90 }]);
      expect(db.prepare('select id from items order by rowid').all()).toEqual([{ id: 'i1' }, { id: 'i2' }]);
      expect(db.prepare('select count(*) as n from vms').get()).toEqual({ n: 0 });
      expect(db.prepare('pragma foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });

  it('migration 8 refuses kind other than container and vm', () => {
    stage7();
    const db = openDatabase(tmp);
    try {
      const insert = db.prepare(
        "insert into stopped_units (kind, unit_id, name, item_id, run_id, purpose, stopped_at) values (?, ?, 'x', null, null, 'backup', '2026-12-04T10:00:00.000Z')",
      );
      expect(() => insert.run('vm', '6f1c2d3e-0000-4000-8000-000000000001')).not.toThrow();
      expect(() => insert.run('container', 'c-neu')).not.toThrow();
      for (const kind of ['x', 'VM', 'folder', 'docker']) {
        expect(() => insert.run(kind, `u-${kind}`), kind).toThrow('CHECK constraint failed');
      }
      // The key is the kind and the id: the same id may stand once per kind.
      expect(() => insert.run('vm', 'c-spaet')).not.toThrow();
      expect(() => insert.run('container', 'c-spaet')).toThrow('UNIQUE constraint failed');
      expect(() => db.prepare(
        "insert into stopped_units (kind, unit_id, name, purpose, stopped_at, wait_seconds) values ('vm', 'v2', 'x', 'backup', '2026-12-04T10:00:00.000Z', 'viel')",
      ).run()).toThrow();
    } finally { db.close(); }
  });

  it('migration 8 makes vms with defaults and checks', () => {
    stage7("insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids) values ('v1', 'vms', '6f1c2d3e-0000-4000-8000-000000000001', 'Windows 11', 0, '[]', '2026-12-04T08:00:00.000Z', '[]')");
    const db = openDatabase(tmp);
    try {
      expect(columns(db, 'vms')).toEqual(['item_id', 'shutdown_wait_seconds', 'force_off', 'start_failed_at', 'restore_incomplete_at']);
      db.prepare("insert into vms (item_id) values ('v1')").run();
      expect(db.prepare('select * from vms').get()).toEqual({
        item_id: 'v1', shutdown_wait_seconds: 300, force_off: 0, start_failed_at: null, restore_incomplete_at: null,
      });
      const wait = db.prepare("update vms set shutdown_wait_seconds = ? where item_id = 'v1'");
      expect(() => wait.run(59)).toThrow('CHECK constraint failed');
      expect(() => wait.run(3601)).toThrow('CHECK constraint failed');
      expect(() => wait.run(60)).not.toThrow();
      expect(() => wait.run(3600)).not.toThrow();
      const force = db.prepare("update vms set force_off = ? where item_id = 'v1'");
      expect(() => force.run(2)).toThrow('CHECK constraint failed');
      expect(() => force.run(1)).not.toThrow();
      // Only for an entry that is there, and gone with it.
      expect(() => db.prepare("insert into vms (item_id) values ('gibt-es-nicht')").run()).toThrow('FOREIGN KEY constraint failed');
      db.prepare("delete from items where id = 'v1'").run();
      expect(db.prepare('select count(*) as n from vms').get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });

  it('copy backup.db.v7 before migration 8', () => {
    stage7();
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v7']);
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v7'));
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 7 });
      expect(tables(copy)).not.toContain('vms');
      expect(columns(copy, 'stopped_units')).not.toContain('wait_seconds');
      expect(entriesOf(copy)).toHaveLength(3);
    } finally { copy.close(); }
  });

  it('a failing migration 8 leaves schema 7 and the entries', () => {
    // The second statement of migration 8 makes this table, so the first (vms) must be rolled back.
    stage7('create table stopped_units_new (x integer)');
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = entriesOf(check);
    check.close();
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const after = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(after.prepare('pragma user_version').get()).toEqual({ user_version: 7 });
      expect(tables(after)).not.toContain('vms');
      expect(columns(after, 'stopped_units')).not.toContain('wait_seconds');
      expect(entriesOf(after)).toEqual(before);
      expect(columns(after, 'stopped_units_new')).toEqual(['x']);
    } finally { after.close(); }
    expect(copies()).toEqual(['backup.db.v7']);
  });
});

describe('schema 9', () => {
  const columns = (db: DatabaseSync, table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const copies = () => fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'));
  const UUID_VM = '6f1c2d3e-0000-4000-8000-000000000001';
  const SNAPSHOT = [
    'select id, name, kind, location, repo_id, expected_states from targets order by rowid',
    'select id, kind, ref, name, target_ids from items order by rowid',
    `select item_id, target_id, last_snapshot_id, first_complete, upload_done_bytes, upload_total_bytes, upload_rate,
       upload_progress_at, last_result from item_target_state order by rowid`,
    'select kind, unit_id, name, item_id, run_id, purpose, stopped_at, wait_seconds from stopped_units order by rowid',
  ];
  const everything = (db: DatabaseSync): unknown[] => SNAPSHOT.map((sql) => db.prepare(sql).all());

  /** A database as Teil 4 left it: the real migrations 1 to 8, version 8, a folder, a container and a VM on two targets. */
  function stage8(extraSql?: string): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 8)) old.exec(migration);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 8');
    old.exec(`
      insert into targets (id, name, kind, location, repo_id, created_at, expected_states)
        values ('t1', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-12-01T08:00:00.000Z', 7);
      insert into targets (id, name, kind, location, repo_id, created_at, expected_states)
        values ('t2', 'USB-Platte', 'usb', '/mnt/disks/usb/backup', '${'c'.repeat(64)}', '2026-12-01T08:10:00.000Z', null);
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
        values ('i1', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '[]', '2026-12-01T08:20:00.000Z', '["t1","t2"]');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
        values ('i2', 'docker', 'nextcloud', 'nextcloud', 1, '[]', '2026-12-01T08:21:00.000Z', '["t1","t2"]');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
        values ('i3', 'vms', '${UUID_VM}', 'Windows 11', 1, '[]', '2026-12-01T08:22:00.000Z', '["t1","t2"]');
      insert into containers (item_id, stop_wait_seconds) values ('i2', 90);
      insert into vms (item_id) values ('i3');
      insert into item_target_state (item_id, target_id, last_success_at, last_result, last_snapshot_id, first_complete)
        values ('i1', 't1', '2026-12-03T02:00:00.000Z', 'ok', 'snap-1', 1);
      insert into item_target_state (item_id, target_id, last_success_at, last_result, last_snapshot_id, first_complete)
        values ('i2', 't1', '2026-12-03T02:10:00.000Z', 'ok', 'snap-2', 1);
      insert into item_target_state (item_id, target_id, last_snapshot_id, first_complete, upload_done_bytes,
                                     upload_total_bytes, upload_rate, upload_progress_at)
        values ('i3', 't2', null, 0, 4096, 1048576, 512, '2026-12-03T03:00:00.000Z');
      insert into stopped_units (kind, unit_id, name, item_id, run_id, purpose, stopped_at, wait_seconds)
        values ('container', 'c-1', 'nextcloud', 'i2', 'r1', 'backup', '2026-12-03T10:00:05.000Z', null);
      insert into stopped_units (kind, unit_id, name, item_id, run_id, purpose, stopped_at, wait_seconds)
        values ('vm', '${UUID_VM}', 'Windows 11', 'i3', 'r1', 'backup', '2026-12-03T10:00:00.000Z', 300);
    `);
    if (extraSql !== undefined) old.exec(extraSql);
    old.close();
  }

  it('migration 9 keeps every pair, target and open entry of the crash list', () => {
    stage8();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(everything(db)).toEqual(before);
      expect((before[2] as unknown[]).length).toBe(3);
      expect((before[3] as unknown[]).length).toBe(2);
      expect(columns(db, 'targets')).toContain('chunker_polynomial');
      expect(columns(db, 'item_target_state')).toEqual(expect.arrayContaining(['copied_from', 'copied_state_at']));
      expect(db.prepare('select chunker_polynomial from targets').all()).toEqual([
        { chunker_polynomial: null }, { chunker_polynomial: null },
      ]);
      expect(db.prepare('select copied_from, copied_state_at from item_target_state').all()).toEqual([
        { copied_from: null, copied_state_at: null }, { copied_from: null, copied_state_at: null },
        { copied_from: null, copied_state_at: null },
      ]);
    } finally { db.close(); }
  });

  it('copy backup.db.v8 before migration 9', () => {
    stage8();
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v8']);
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v8'));
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 8 });
      expect(columns(copy, 'targets')).not.toContain('chunker_polynomial');
      expect(columns(copy, 'item_target_state')).not.toContain('copied_from');
      expect((everything(copy)[2] as unknown[]).length).toBe(3);
    } finally { copy.close(); }
  });

  it('a failing migration 9 leaves schema 8 and every row', () => {
    // The second statement of migration 9 adds copied_from, so the first (targets) must be rolled back.
    stage8('alter table item_target_state add column copied_from text');
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const after = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(after.prepare('pragma user_version').get()).toEqual({ user_version: 8 });
      expect(columns(after, 'targets')).not.toContain('chunker_polynomial');
      expect(columns(after, 'item_target_state')).not.toContain('copied_state_at');
      expect(everything(after)).toEqual(before);
    } finally { after.close(); }
    expect(copies()).toEqual(['backup.db.v8']);
  });
});

describe('schema 10', () => {
  const columns = (db: DatabaseSync, table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const tables = (db: DatabaseSync): string[] =>
    (db.prepare(`select name from sqlite_master where type = 'table' order by name`).all() as { name: string }[])
      .map((row) => row.name);
  const copies = () => fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'));
  const SNAPSHOT = [
    'select id, name, kind, location, repo_id, expected_states, chunker_polynomial from targets order by rowid',
    'select id, kind, ref, name, enabled, target_ids from items order by rowid',
    'select id, kind, trigger, scope, queued_at, started_at, finished_at, result from runs order by rowid',
    'select item_id, target_id, last_snapshot_id, last_result from item_target_state order by rowid',
  ];
  const everything = (db: DatabaseSync): unknown[] => SNAPSHOT.map((sql) => db.prepare(sql).all());

  /**
   * A database as Teil 5 left it: the real migrations 1 to 9, version 9; two targets, a switched-on folder ticking both,
   * a switched-off container ticking one, a switched-on VM ticking none; two finished runs and one that never ended.
   */
  function stage9(extraSql?: string): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 9)) old.exec(migration);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 9');
    old.exec(`
      insert into targets (id, name, kind, location, repo_id, created_at, expected_states)
        values ('t1', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-12-01T08:00:00.000Z', 7);
      insert into targets (id, name, kind, location, repo_id, created_at, expected_states)
        values ('t2', 'USB-Platte', 'usb', '/mnt/disks/usb/backup', '${'c'.repeat(64)}', '2026-12-01T08:10:00.000Z', null);
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
        values ('i1', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '[]', '2026-12-01T08:20:00.000Z', '["t1","t2"]');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
        values ('i2', 'docker', 'nextcloud', 'nextcloud', 0, '[]', '2026-12-01T08:21:00.000Z', '["t1"]');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
        values ('i3', 'vms', '6f1c2d3e-0000-4000-8000-000000000001', 'Windows 11', 1, '[]', '2026-12-01T08:22:00.000Z', '[]');
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
        values ('r1', 'backup', 'schedule', '{"kind":"all"}', '2026-12-02T02:00:00.000Z', '2026-12-02T02:00:00.000Z',
                '2026-12-02T02:10:00.000Z', 'ok');
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
        values ('r2', 'prune', 'manual', '{"kind":"target","targetId":"t1"}', '2026-12-03T09:00:00.000Z',
                '2026-12-03T09:00:00.000Z', '2026-12-03T09:01:00.000Z', 'error');
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
        values ('r3', 'backup', 'schedule', '{"kind":"all"}', '2026-12-04T02:00:00.000Z', '2026-12-04T02:00:00.000Z', null, null);
    `);
    if (extraSql !== undefined) old.exec(extraSql);
    old.close();
  }

  it('schema 10 adds the five tables, the index and the new columns', () => {
    stage9();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(tables(db)).toEqual(expect.arrayContaining([
        'notify_channels', 'notify_told', 'status_seen', 'notify_outbox', 'notify_runs',
      ]));
      expect(columns(db, 'notify_channels')).toEqual([
        'kind', 'enabled', 'on_errors', 'on_warnings', 'after_runs', 'weekly', 'settings', 'pinned_cert', 'last_ok_at',
        'failing_since', 'last_failure', 'updated_at',
      ]);
      // Schema 12 (Etappe 8, Design 1.3) adds silent after the columns of schema 10.
      expect(columns(db, 'notify_told')).toEqual(['channel', 'key', 'level', 'told_at', 'silent']);
      expect(columns(db, 'status_seen')).toEqual(['key', 'first_seen_at', 'last_seen_at', 'sightings', 'reason']);
      expect(columns(db, 'notify_outbox')).toEqual([
        'id', 'channel', 'created_at', 'next_try_at', 'tries', 'subject', 'body', 'short_body', 'kind', 'last_failure',
      ]);
      expect(columns(db, 'notify_runs')).toEqual(['run_id', 'at']);
      expect(db.prepare(`select name from sqlite_master where type = 'index' and tbl_name = 'notify_outbox'`).all())
        .toEqual([{ name: 'notify_outbox_due' }]);
      expect(columns(db, 'items')).toContain('ticked_at');
      expect(columns(db, 'targets')).toEqual(expect.arrayContaining([
        'last_check_at', 'unreachable_since', 'unreachable_checks', 'reach_problem',
      ]));
      expect(db.prepare('select id, last_check_at, unreachable_since, unreachable_checks, reach_problem from targets').all())
        .toEqual([
          { id: 't1', last_check_at: null, unreachable_since: null, unreachable_checks: 0, reach_problem: null },
          { id: 't2', last_check_at: null, unreachable_since: null, unreachable_checks: 0, reach_problem: null },
        ]);
      expect(() => db.exec(`insert into notify_channels (kind, updated_at) values ('sms', '2026-12-10T08:00:00.000Z')`))
        .toThrow();
    } finally { db.close(); }
  });

  it('schema 10 marks every finished run as notified, leaves an unfinished one, and gives each ticked target of a switched-on entry the time of the upgrade', () => {
    stage9();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    const from = Date.now();
    const db = openDatabase(tmp);
    const to = Date.now();
    const atUpgrade = (iso: string): boolean => {
      const ms = Date.parse(iso);
      return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(iso) && ms >= from - 1000 && ms <= to + 1000;
    };
    try {
      expect(everything(db)).toEqual(before);
      const notified = db.prepare('select run_id, at from notify_runs order by run_id').all() as { run_id: string; at: string }[];
      expect(notified.map((row) => row.run_id)).toEqual(['r1', 'r2']);
      expect(notified.every((row) => atUpgrade(row.at))).toBe(true);
      const ticked = JSON.parse((db.prepare(`select ticked_at from items where id = 'i1'`).get() as { ticked_at: string }).ticked_at) as
        Record<string, string>;
      expect(Object.keys(ticked)).toEqual(['t1', 't2']);
      expect(Object.values(ticked).every(atUpgrade)).toBe(true);
      expect(db.prepare(`select ticked_at from items where id = 'i3'`).get()).toEqual({ ticked_at: '{}' });
    } finally { db.close(); }
  });

  it('schema 10 leaves ticked_at empty for a switched-off entry', () => {
    stage9();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare(`select ticked_at from items where id = 'i2'`).get()).toEqual({ ticked_at: '{}' });
    } finally { db.close(); }
  });

  it('keeps a copy backup.db.v9 before the upgrade', () => {
    stage9();
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v9']);
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v9'));
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 9 });
      expect(tables(copy)).not.toContain('notify_channels');
      expect(columns(copy, 'items')).not.toContain('ticked_at');
      expect((everything(copy)[2] as unknown[]).length).toBe(3);
    } finally { copy.close(); }
  });

  it('a failing step of schema 10 leaves version 9 and the data', () => {
    // The last column of schema 10 is there already, so its alter fails, and every step before it must be rolled back.
    stage9('alter table targets add column reach_problem text');
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const after = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(after.prepare('pragma user_version').get()).toEqual({ user_version: 9 });
      expect(tables(after)).not.toContain('notify_channels');
      expect(tables(after)).not.toContain('notify_runs');
      expect(columns(after, 'items')).not.toContain('ticked_at');
      expect(columns(after, 'targets')).not.toContain('last_check_at');
      expect(everything(after)).toEqual(before);
    } finally { after.close(); }
    expect(copies()).toEqual(['backup.db.v9']);
  });
});

describe('schema 11', () => {
  const columns = (db: DatabaseSync, table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const tables = (db: DatabaseSync): string[] =>
    (db.prepare(`select name from sqlite_master where type = 'table' order by name`).all() as { name: string }[])
      .map((row) => row.name);
  const copies = () => fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'));
  const SNAPSHOT = [
    'select * from targets order by rowid',
    'select * from items order by rowid',
    'select * from runs order by rowid',
    'select * from item_target_state order by rowid',
    'select * from settings order by key',
    'select * from notify_channels order by kind',
  ];
  const everything = (db: DatabaseSync): unknown[] => SNAPSHOT.map((sql) => db.prepare(sql).all());
  const NEW_TARGET_COLUMNS = Object.keys(SCHEMA_11_TARGET_DEFAULTS);

  /**
   * A database as Etappe 6 left it: the real migrations 1 to 10, version 10; three targets (one with the columns of
   * reachability set), a switched-on folder, a finished run, a pair, a setting and a channel of the notifications.
   */
  function stage10(extraSql?: string): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 10)) old.exec(migration);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 10');
    old.exec(`
      insert into targets (id, name, kind, location, repo_id, created_at, expected_states, last_pruned_at)
        values ('t1', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-12-01T08:00:00.000Z', 7,
                '2026-12-05T02:30:00.000Z');
      insert into targets (id, name, kind, location, repo_id, created_at, settings, last_check_at, unreachable_since,
                           unreachable_checks, reach_problem)
        values ('t2', 'Storage Box', 'storagebox', 'storagebox:t2', '${'c'.repeat(64)}', '2026-12-01T08:10:00.000Z',
                '{"host":"box.invalid","port":23,"user":"u1","path":"backup","auth":"key"}', '2026-12-09T10:00:00.000Z',
                '2026-12-08T10:00:00.000Z', 4, 'unreachable');
      insert into targets (id, name, kind, location, repo_id, created_at)
        values ('t3', 'USB-Platte', 'usb', '/mnt/disks/usb/backup', '${'d'.repeat(64)}', '2026-12-02T09:00:00.000Z');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids, ticked_at)
        values ('i1', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '[]', '2026-12-01T08:20:00.000Z', '["t1","t2"]',
                '{"t1":"2026-12-05T02:00:00.000Z","t2":"2026-12-05T02:00:00.000Z"}');
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
        values ('r1', 'backup', 'schedule', '{"kind":"all"}', '2026-12-05T02:00:00.000Z', '2026-12-05T02:00:00.000Z',
                '2026-12-05T02:10:00.000Z', 'ok');
      insert into item_target_state (item_id, target_id, last_success_at, last_result, last_snapshot_id, first_complete)
        values ('i1', 't1', '2026-12-05T02:05:00.000Z', 'ok', 'snap-1', 1);
      insert into settings (key, value) values ('default_schedule', '{"kind":"daily","time":"03:00"}');
      insert into notify_channels (kind, enabled, settings, updated_at)
        values ('email', 1, '{"to":"empfaenger@example.invalid"}', '2026-12-06T08:00:00.000Z');
    `);
    if (extraSql !== undefined) old.exec(extraSql);
    old.close();
  }

  it('schema 11 adds the columns of Design 2.5, prune_failures, prune_failed_since and target_checks', () => {
    stage10();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      // The thirteen columns come last (before missed_areas of schema 13), in the order of the design; every row keeps
      // what it had and gets the defaults.
      expect(columns(db, 'targets').slice(-14, -1)).toEqual([
        'app_settings_saved_at', 'app_settings_failures', 'app_settings_failed_since', 'emergency_key_pending', 'taken_over_at',
        'taken_over_by', 'taken_from', 'taken_from_at', 'take_back_pending', 'other_writer_at', 'other_writer_ack',
        'prune_failures', 'prune_failed_since',
      ]);
      expect(NEW_TARGET_COLUMNS).toEqual(columns(db, 'targets').slice(-14, -1));
      const [targetsBefore, ...restBefore] = before as [Record<string, unknown>[], ...unknown[]];
      const [targetsAfter, ...restAfter] = everything(db) as [Record<string, unknown>[], ...unknown[]];
      expect(targetsAfter).toEqual(targetsBefore.map((row) => ({ ...row, ...SCHEMA_11_TARGET_DEFAULTS, missed_areas: null })));
      expect(restAfter).toEqual(restBefore);
      expect(tables(db)).toContain('target_checks');
      expect(columns(db, 'target_checks')).toEqual([
        'target_id', 'percent', 'next_group', 'created_at', 'round_started_at', 'parts_done', 'last_complete_at', 'result',
        'result_at', 'damage',
      ]);
      // The checks of the table hold: the two flags are 0 or 1, the percent one of five, the group 0 to 99, the result ok or damaged.
      const flag = (column: string) => db.prepare(`update targets set ${column} = ? where id = 't1'`);
      for (const column of ['emergency_key_pending', 'take_back_pending']) {
        expect(() => flag(column).run(2), column).toThrow('CHECK constraint failed');
        expect(() => flag(column).run(1), column).not.toThrow();
      }
      const set = (column: string) => db.prepare(`update target_checks set ${column} = ? where target_id = 't1'`);
      for (const percent of [0, 3, 50, 100]) expect(() => set('percent').run(percent), String(percent)).toThrow('CHECK constraint failed');
      for (const percent of [1, 2, 5, 10, 20]) expect(() => set('percent').run(percent), String(percent)).not.toThrow();
      for (const group of [-1, 100]) expect(() => set('next_group').run(group), String(group)).toThrow('CHECK constraint failed');
      for (const group of [0, 99]) expect(() => set('next_group').run(group), String(group)).not.toThrow();
      expect(() => set('result').run('kaputt')).toThrow('CHECK constraint failed');
      for (const result of ['ok', 'damaged', null]) expect(() => set('result').run(result), String(result)).not.toThrow();
      // strict: a word where a number belongs is refused.
      expect(() => set('parts_done').run('viele')).toThrow();
      expect(() => db.prepare(`insert into target_checks (target_id) values ('ohne-zeit')`).run()).toThrow('NOT NULL constraint failed');
      expect(() => db.prepare(`insert into target_checks (target_id, created_at) values ('t1', 'x')`).run()).toThrow('UNIQUE constraint failed');
    } finally { db.close(); }
  });

  it('schema 11 gives every target a row in target_checks with created_at of the upgrade and percent 5', () => {
    stage10();
    const from = Date.now();
    const db = openDatabase(tmp);
    const to = Date.now();
    const atUpgrade = (iso: string): boolean => {
      const ms = Date.parse(iso);
      return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(iso) && ms >= from - 1000 && ms <= to + 1000;
    };
    try {
      const rows = db.prepare('select * from target_checks order by target_id').all() as Record<string, unknown>[];
      expect(rows.map((row) => row.target_id)).toEqual(['t1', 't2', 't3']);
      for (const row of rows) {
        expect(atUpgrade(row.created_at as string), String(row.target_id)).toBe(true);
        expect({ ...row, created_at: 'jetzt' }).toEqual({
          target_id: row.target_id, percent: 5, next_group: 0, created_at: 'jetzt', round_started_at: null, parts_done: 0,
          last_complete_at: null, result: null, result_at: null, damage: null,
        });
      }
    } finally { db.close(); }
  });

  it('schema 11 gives a database without targets an empty target_checks', () => {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 10)) old.exec(migration);
    old.exec('pragma user_version = 10');
    old.close();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('select count(*) as n from target_checks').get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });

  it('keeps a copy backup.db.v10 before the upgrade', () => {
    stage10();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v10']);
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v10'));
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 10 });
      expect(tables(copy)).not.toContain('target_checks');
      for (const column of NEW_TARGET_COLUMNS) expect(columns(copy, 'targets'), column).not.toContain(column);
      expect(everything(copy)).toEqual(before);
    } finally { copy.close(); }
    // The next start writes no new copy.
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v10']);
  });

  it('a failing step of schema 11 leaves version 10 and the data', () => {
    // target_checks is there already, so its create fails after every column was added, and each of them must be rolled back.
    stage10('create table target_checks (x integer)');
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const after = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(after.prepare('pragma user_version').get()).toEqual({ user_version: 10 });
      for (const column of NEW_TARGET_COLUMNS) expect(columns(after, 'targets'), column).not.toContain(column);
      expect(columns(after, 'target_checks')).toEqual(['x']);
      expect(everything(after)).toEqual(before);
    } finally { after.close(); }
    expect(copies()).toEqual(['backup.db.v10']);
  });
});

describe('schema 12', () => {
  const columns = (db: DatabaseSync, table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const copies = () => fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'));
  const SNAPSHOT = [
    'select * from targets order by rowid',
    'select * from items order by rowid',
    'select * from runs order by rowid',
    'select * from settings order by key',
    'select * from notify_channels order by kind',
    'select * from notify_told order by channel, key',
    'select * from status_seen order by key',
    'select * from target_checks order by target_id',
  ];
  const everything = (db: DatabaseSync): unknown[] => SNAPSHOT.map((sql) => db.prepare(sql).all());
  const TOLD = (db: DatabaseSync) => db.prepare('select * from notify_told order by channel, key').all() as Record<string, unknown>[];

  /**
   * A database as Etappe 7 left it: the real migrations 1 to 11, version 11; a target, a switched-on folder, a finished
   * run, both channels of the notifications and what each was told (Etappe 8, Design 1.3).
   */
  function stage11(extraSql?: string): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 11)) old.exec(migration);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 11');
    old.exec(`
      insert into targets (id, name, kind, location, repo_id, created_at, settings, last_check_at, unreachable_since,
                           unreachable_checks, reach_problem)
        values ('t1', 'Storage Box', 'storagebox', 'storagebox:t1', '${'c'.repeat(64)}', '2026-12-01T08:10:00.000Z',
                '{"host":"box.invalid","port":23,"user":"u1","path":"backup","auth":"key"}', '2026-12-10T03:30:00.000Z',
                '2026-12-10T02:59:00.000Z', 2, 'unreachable');
      insert into target_checks (target_id, created_at) values ('t1', '2026-12-01T08:10:00.000Z');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids, ticked_at)
        values ('i1', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '[]', '2026-12-01T08:20:00.000Z', '["t1"]',
                '{"t1":"2026-12-05T02:00:00.000Z"}');
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
        values ('r1', 'backup', 'schedule', '{"kind":"all"}', '2026-12-10T02:58:00.000Z', '2026-12-10T02:58:00.000Z',
                '2026-12-10T03:00:00.000Z', 'error');
      insert into settings (key, value) values ('default_schedule', '{"kind":"daily","time":"03:00"}');
      insert into notify_channels (kind, enabled, settings, updated_at)
        values ('email', 1, '{"to":"empfaenger@example.invalid"}', '2026-12-06T08:00:00.000Z');
      insert into notify_channels (kind, enabled, settings, updated_at)
        values ('ha', 1, '{"address":"http://127.0.0.1:8123"}', '2026-12-06T08:00:00.000Z');
      insert into notify_told (channel, key, level, told_at) values ('email', 'failed|i1|t1|-', 'error', '2026-12-10T03:00:30.000Z');
      insert into notify_told (channel, key, level, told_at) values ('ha', 'failed|i1|t1|-', 'error', '2026-12-10T03:00:30.000Z');
      insert into notify_told (channel, key, level, told_at) values ('ha', 'check_overdue|-|t1|-', 'warning', '2026-12-08T10:00:00.000Z');
      insert into status_seen (key, first_seen_at, last_seen_at, sightings, reason)
        values ('failed|i1|t1|-', '2026-12-10T03:00:30.000Z', '2026-12-10T03:30:00.000Z', 4, '{"code":"failed"}');
    `);
    if (extraSql !== undefined) old.exec(extraSql);
    old.close();
  }

  it('schema 12 adds notify_told.silent, 0 for every old row', () => {
    stage11();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    const toldBefore = TOLD(check);
    check.close();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(columns(db, 'notify_told')).toEqual(['channel', 'key', 'level', 'told_at', 'silent']);
      expect(toldBefore).toHaveLength(3);
      expect(TOLD(db)).toEqual(toldBefore.map((row) => ({ ...row, silent: 0 })));
      // Every other table keeps each row as it was; the targets get missed_areas of schema 13, empty.
      const after = everything(db);
      const told = SNAPSHOT.indexOf('select * from notify_told order by channel, key');
      const withSchema13 = before.map((rows, i) =>
        (i === 0 ? (rows as Record<string, unknown>[]).map((row) => ({ ...row, missed_areas: null })) : rows));
      expect(after.filter((_, i) => i !== told)).toEqual(withSchema13.filter((_, i) => i !== told));
    } finally { db.close(); }
  });

  it('schema 12 refuses silent 2', () => {
    stage11();
    const db = openDatabase(tmp);
    try {
      const set = db.prepare(`update notify_told set silent = ? where channel = 'email' and key = 'failed|i1|t1|-'`);
      expect(() => set.run(2)).toThrow('CHECK constraint failed');
      expect(() => set.run(-1)).toThrow('CHECK constraint failed');
      // strict: a word where a number belongs is refused; not null holds.
      expect(() => set.run('ja')).toThrow();
      expect(() => set.run(null)).toThrow('NOT NULL constraint failed');
      expect(() => set.run(1)).not.toThrow();
      expect(() => set.run(0)).not.toThrow();
      // A row written without the column gets 0.
      db.prepare(`insert into notify_told (channel, key, level, told_at) values ('email', 'neu', 'warning', '2026-12-10T04:00:00.000Z')`).run();
      expect(db.prepare(`select silent from notify_told where key = 'neu'`).get()).toEqual({ silent: 0 });
    } finally { db.close(); }
  });

  it('keeps a copy of the database before the upgrade to 12', () => {
    stage11();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v11']);
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v11'));
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 11 });
      expect(columns(copy, 'notify_told')).not.toContain('silent');
      expect(everything(copy)).toEqual(before);
    } finally { copy.close(); }
    // The next start writes no new copy.
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v11']);
  });

  it('a failing step of schema 12 leaves version 11 and the data', () => {
    // A column silent is there already (of another type), so the alter of schema 12 fails and nothing may change.
    stage11('alter table notify_told add column silent text');
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const after = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(after.prepare('pragma user_version').get()).toEqual({ user_version: 11 });
      expect((after.prepare('pragma table_info(notify_told)').all() as { name: string; type: string }[])
        .map((c) => [c.name, c.type])).toEqual([['channel', 'TEXT'], ['key', 'TEXT'], ['level', 'TEXT'], ['told_at', 'TEXT'], ['silent', 'TEXT']]);
      expect(everything(after)).toEqual(before);
    } finally { after.close(); }
    expect(copies()).toEqual(['backup.db.v11']);
  });
});

describe('schema 13', () => {
  const columns = (db: DatabaseSync, table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const tables = (db: DatabaseSync): string[] =>
    (db.prepare(`select name from sqlite_master where type = 'table' order by name`).all() as { name: string }[])
      .map((row) => row.name);
  const copies = () => fs.readdirSync(tmp).filter((name) => name.startsWith('backup.db.v'));
  const TARGETS = 'select id, next_due_at, last_scheduled_at, schedule, keep_daily, keep_weekly, keep_monthly, missed_at from targets order by rowid';
  const RUNS = 'select id, trigger, scope, result from runs order by rowid';
  const SNAPSHOT = [
    'select * from targets order by rowid',
    'select * from items order by rowid',
    'select * from runs order by rowid',
    'select * from settings order by key',
    'select * from target_checks order by target_id',
    'select * from notify_told order by channel, key',
  ];
  const everything = (db: DatabaseSync): unknown[] => SNAPSHOT.map((sql) => db.prepare(sql).all());
  const T1 = 'aaaaaaaa-0000-4000-8000-000000000001';
  const T2 = 'aaaaaaaa-0000-4000-8000-000000000002';

  /**
   * A database as Etappe 8 left it: the real migrations 1 to 12, version 12; two targets with their due times (one with an
   * own schedule and numbers, a USB-Platte missed since the night), a switched-on folder ticking both, and three runs
   * of the targets by schedule, one of them cut off by a stop (Review Focus 1).
   */
  function stage12(extraSql?: string): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 12)) old.exec(migration);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 12');
    old.exec(`
      insert into targets (id, name, kind, location, repo_id, created_at, schedule, next_due_at, last_scheduled_at,
                           keep_daily, keep_weekly, keep_monthly)
        values ('${T1}', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-12-01T08:00:00.000Z',
                null, '2026-12-12T02:00:00.000Z', '2026-12-11T02:00:00.000Z', 7, 4, 12);
      insert into targets (id, name, kind, location, repo_id, created_at, schedule, next_due_at, last_scheduled_at,
                           keep_daily, keep_weekly, keep_monthly, missed_at)
        values ('${T2}', 'USB-Platte', 'usb', '/mnt/disks/usb/backup', '${'c'.repeat(64)}', '2026-12-01T08:10:00.000Z',
                '{"kind":"weekdays","weekdays":[7],"time":"04:00"}', '2026-12-13T03:00:00.000Z', '2026-12-06T03:00:00.000Z',
                14, 8, 24, '2026-12-06T03:00:05.000Z');
      insert into target_checks (target_id, created_at) values ('${T1}', '2026-12-01T08:00:00.000Z');
      insert into target_checks (target_id, created_at) values ('${T2}', '2026-12-01T08:10:00.000Z');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids, ticked_at)
        values ('i1', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '[]', '2026-12-01T08:20:00.000Z', '["${T1}","${T2}"]', '{}');
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
        values ('r1', 'backup', 'schedule', '{"kind":"target","targetId":"${T1}"}', '2026-12-10T02:00:00.000Z',
                '2026-12-10T02:00:00.000Z', '2026-12-10T02:10:00.000Z', 'ok');
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
        values ('r2', 'backup', 'schedule', '{"kind":"target","targetId":"${T2}"}', '2026-12-06T03:00:00.000Z',
                '2026-12-06T03:00:00.000Z', '2026-12-06T03:00:05.000Z', 'warning');
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
        values ('r3', 'backup', 'schedule', '{"kind":"target","targetId":"${T1}"}', '2026-12-11T02:00:00.000Z',
                '2026-12-11T02:00:00.000Z', '2026-12-11T02:04:00.000Z', 'interrupted');
      insert into settings (key, value) values ('default_schedule', '{"kind":"daily","time":"03:00"}');
      insert into notify_told (channel, key, level, told_at, silent) values ('email', 'usb_missing|-|${T2}|-', 'warning', '2026-12-07T08:00:00.000Z', 1);
    `);
    if (extraSql !== undefined) old.exec(extraSql);
    old.close();
  }

  it('schema 13 adds target_kinds and targets.missed_areas', () => {
    stage12();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(tables(db)).toContain('target_kinds');
      expect(columns(db, 'target_kinds')).toEqual([
        'target_id', 'kind', 'schedule', 'next_due_at', 'last_scheduled_at', 'keep_daily', 'keep_weekly', 'keep_monthly',
      ]);
      expect(columns(db, 'targets').at(-1)).toBe('missed_areas');
      // Every other table keeps each row as it was; the targets get the new column, empty.
      const [targetsAfter, ...restAfter] = everything(db) as [Record<string, unknown>[], ...unknown[]];
      const check = new DatabaseSync(path.join(tmp, 'backup.db.v12'));
      try {
        const [targetsBefore, ...restBefore] = everything(check) as [Record<string, unknown>[], ...unknown[]];
        expect(targetsAfter).toEqual(targetsBefore.map((row) => ({ ...row, missed_areas: null })));
        expect(restAfter).toEqual(restBefore);
      } finally { check.close(); }
    } finally { db.close(); }
  });

  it('schema 13 keeps next_due_at, last_scheduled_at of every target and the scope text of every run, and writes no row into target_kinds', () => {
    stage12();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = { targets: check.prepare(TARGETS).all(), runs: check.prepare(RUNS).all() };
    check.close();
    expect(before.targets).toHaveLength(2);
    expect(before.runs).toHaveLength(3);
    const db = openDatabase(tmp);
    try {
      const after = { targets: db.prepare(TARGETS).all(), runs: db.prepare(RUNS).all() };
      expect(after.targets).toEqual(before.targets);
      expect(after.runs).toEqual(before.runs);
      // Zeichen für Zeichen the JSON of today (E9-1).
      expect((after.runs as { scope: string }[]).map((run) => run.scope)).toEqual([
        `{"kind":"target","targetId":"${T1}"}`, `{"kind":"target","targetId":"${T2}"}`, `{"kind":"target","targetId":"${T1}"}`,
      ]);
      expect(db.prepare('select count(*) as n from target_kinds').get()).toEqual({ n: 0 });
      expect(db.prepare('select missed_areas from targets').all()).toEqual([{ missed_areas: null }, { missed_areas: null }]);
    } finally { db.close(); }
  });

  it('schema 13 refuses a row with only some numbers, and a kind other than folders, docker, vms', () => {
    stage12();
    const db = openDatabase(tmp);
    try {
      const insert = db.prepare(
        `insert into target_kinds (target_id, kind, schedule, keep_daily, keep_weekly, keep_monthly) values (?, ?, ?, ?, ?, ?)`,
      );
      expect(() => insert.run(T1, 'docker', null, 7, null, null)).toThrow('CHECK constraint failed');
      expect(() => insert.run(T1, 'docker', null, 7, 4, null)).toThrow('CHECK constraint failed');
      expect(() => insert.run(T1, 'docker', null, null, null, 12)).toThrow('CHECK constraint failed');
      expect(() => insert.run(T1, 'container', '{"kind":"manual"}', null, null, null)).toThrow('CHECK constraint failed');
      expect(() => insert.run(T1, 'Docker', '{"kind":"manual"}', null, null, null)).toThrow('CHECK constraint failed');
      // strict: a word where a number belongs is refused; not null holds.
      expect(() => insert.run(T1, 'vms', null, 'sieben', 4, 12)).toThrow();
      expect(() => insert.run(null, 'vms', null, 7, 4, 12)).toThrow('NOT NULL constraint failed');
      // All three numbers, or none with a schedule: taken. One row per target and kind.
      expect(() => insert.run(T1, 'docker', null, 7, 4, 12)).not.toThrow();
      expect(() => insert.run(T1, 'vms', '{"kind":"manual"}', null, null, null)).not.toThrow();
      expect(() => insert.run(T1, 'docker', '{"kind":"manual"}', null, null, null)).toThrow('UNIQUE constraint failed');
      expect(db.prepare('select target_id, kind from target_kinds order by kind').all()).toEqual([
        { target_id: T1, kind: 'docker' }, { target_id: T1, kind: 'vms' },
      ]);
    } finally { db.close(); }
  });

  it('keeps a copy of the database before the upgrade to 13', () => {
    stage12();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v12']);
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v12'));
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 12 });
      expect(tables(copy)).not.toContain('target_kinds');
      expect(columns(copy, 'targets')).not.toContain('missed_areas');
      expect(everything(copy)).toEqual(before);
    } finally { copy.close(); }
    // The next start writes no new copy.
    openDatabase(tmp).close();
    expect(copies()).toEqual(['backup.db.v12']);
  });

  it('a failing step of schema 13 leaves version 12 and the data', () => {
    // A column missed_areas is there already, so the alter fails after target_kinds was made, which must be rolled back.
    stage12('alter table targets add column missed_areas integer');
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = everything(check);
    check.close();
    expect(() => openDatabase(tmp)).toThrow(ConfigDirError);
    const after = new DatabaseSync(path.join(tmp, 'backup.db'));
    try {
      expect(after.prepare('pragma user_version').get()).toEqual({ user_version: 12 });
      expect(tables(after)).not.toContain('target_kinds');
      expect(everything(after)).toEqual(before);
    } finally { after.close(); }
    expect(copies()).toEqual(['backup.db.v12']);
  });

  it('refuses a database of version 16 and leaves it alone', () => {
    const db = openDatabase(tmp); db.exec('pragma user_version = 17'); db.close();
    const before = fs.readFileSync(path.join(tmp, 'backup.db'));
    expect(() => openDatabase(tmp)).toThrow(SchemaTooNewError);
    expect(fs.readFileSync(path.join(tmp, 'backup.db')).equals(before)).toBe(true);
  });

  it('U3: json_extract reads $.kind and $.targetId of runs.scope', () => {
    stage12();
    const db = openDatabase(tmp);
    try {
      db.prepare("insert into runs (id, trigger, scope, queued_at) values ('r4', 'schedule', ?, '2026-12-11T04:00:00.000Z')")
        .run(`{"kind":"target","targetId":"${T2}","areas":["docker"]}`);
      db.prepare("insert into runs (id, trigger, scope, queued_at) values ('r5', 'manual', '{\"kind\":\"all\"}', '2026-12-11T05:00:00.000Z')").run();
      const read = db.prepare(
        `select id, json_extract(scope, '$.kind') as kind, json_extract(scope, '$.targetId') as target,
                json_extract(scope, '$.areas') as areas from runs order by rowid`,
      ).all();
      expect(read).toEqual([
        { id: 'r1', kind: 'target', target: T1, areas: null },
        { id: 'r2', kind: 'target', target: T2, areas: null },
        { id: 'r3', kind: 'target', target: T1, areas: null },
        { id: 'r4', kind: 'target', target: T2, areas: '["docker"]' },
        { id: 'r5', kind: 'all', target: null, areas: null },
      ]);
      const ofTarget = db.prepare(
        `select id from runs where json_extract(scope, '$.kind') = 'target' and json_extract(scope, '$.targetId') = ? order by rowid`,
      );
      expect(ofTarget.all(T1)).toEqual([{ id: 'r1' }, { id: 'r3' }]);
      expect(ofTarget.all(T2)).toEqual([{ id: 'r2' }, { id: 'r4' }]);
    } finally { db.close(); }
  });
});

describe('schema 14', () => {
  const T1 = 'aaaaaaaa-0000-4000-8000-000000000001';
  const T2 = 'aaaaaaaa-0000-4000-8000-000000000002';
  /** Every row of each table the owner's installation holds, as `select *` reads it. */
  const rowsOf = (db: DatabaseSync) => ({
    targets: db.prepare('select * from targets order by rowid').all(),
    targetKinds: db.prepare('select * from target_kinds order by target_id, kind').all(),
    items: db.prepare('select * from items order by rowid').all(),
    itemState: db.prepare('select * from item_state order by item_id').all(),
    pairs: db.prepare('select * from item_target_state order by item_id, target_id').all(),
    runs: db.prepare('select * from runs order by rowid').all(),
  });

  /**
   * A database as Etappe 9 and 10 left it: the real migrations 1 to 13, version 13; two targets with their schedules and
   * due times, a row of target_kinds, three entries with their sizes, their pairs, and three runs.
   */
  function stage13(): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (const migration of MIGRATIONS.slice(0, 13)) old.exec(migration);
    old.exec('pragma journal_mode = wal');
    old.exec('pragma user_version = 13');
    old.exec(`
      insert into targets (id, name, kind, location, repo_id, created_at, schedule, next_due_at, last_scheduled_at,
                           keep_daily, keep_weekly, keep_monthly, used_bytes, free_bytes, total_bytes)
        values ('${T1}', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-12-01T08:00:00.000Z',
                null, '2026-12-13T02:00:00.000Z', '2026-12-12T02:00:00.000Z', 7, 4, 12, 5000, 900000, 1000000);
      insert into targets (id, name, kind, location, repo_id, created_at, schedule, next_due_at, last_scheduled_at,
                           keep_daily, keep_weekly, keep_monthly)
        values ('${T2}', 'Zweite Platte', 'usb', '/mnt/disks/usb/backup', '${'c'.repeat(64)}', '2026-12-01T08:10:00.000Z',
                '{"kind":"weekdays","weekdays":[7],"time":"04:00"}', '2026-12-13T03:00:00.000Z', '2026-12-06T03:00:00.000Z',
                14, 8, 24);
      insert into target_kinds (target_id, kind, schedule, next_due_at, last_scheduled_at, keep_daily, keep_weekly, keep_monthly)
        values ('${T1}', 'docker', '{"kind":"daily","time":"05:00"}', '2026-12-13T04:00:00.000Z', '2026-12-12T04:00:00.000Z', 3, 2, 1);
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids, ticked_at)
        values ('i1', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '[]', '2026-12-01T08:20:00.000Z', '["${T1}","${T2}"]', '{}');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids, ticked_at)
        values ('i2', 'folders', '/mnt/user/Dokumente', 'Dokumente', 0, '["Downloads"]', '2026-12-01T08:21:00.000Z', '["${T1}"]', '{}');
      insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids, ticked_at)
        values ('i3', 'docker', 'Nextcloud', 'Nextcloud', 1, '[]', '2026-12-01T08:22:00.000Z', '["${T1}"]', '{}');
      insert into item_state (item_id, last_size_bytes, hold_bytes) values ('i1', 123456, null);
      insert into item_state (item_id, last_size_bytes, hold_bytes) values ('i2', 789, 1000);
      insert into item_state (item_id, last_size_bytes, hold_bytes) values ('i3', null, null);
      insert into item_target_state (item_id, target_id, last_success_at, last_result, last_snapshot_id, first_complete)
        values ('i1', '${T1}', '2026-12-12T02:05:00.000Z', 'ok', '${'d'.repeat(64)}', 1);
      insert into item_target_state (item_id, target_id, last_success_at, last_result, last_snapshot_id, first_complete)
        values ('i1', '${T2}', null, 'error', null, 0);
      insert into item_target_state (item_id, target_id, last_success_at, last_result, last_snapshot_id, first_complete)
        values ('i3', '${T1}', '2026-12-12T04:03:00.000Z', 'warning', '${'e'.repeat(64)}', 1);
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result, new_bytes, item_count, areas)
        values ('r1', 'backup', 'schedule', '{"kind":"target","targetId":"${T1}"}', '2026-12-12T02:00:00.000Z',
                '2026-12-12T02:00:00.000Z', '2026-12-12T02:10:00.000Z', 'ok', 4096, 1, '["folders"]');
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
        values ('r2', 'backup', 'manual', '{"kind":"all"}', '2026-12-12T09:00:00.000Z',
                '2026-12-12T09:00:01.000Z', '2026-12-12T09:00:05.000Z', 'warning');
      insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
        values ('r3', 'check', 'manual', '{"kind":"target","targetId":"${T2}"}', '2026-12-12T10:00:00.000Z',
                '2026-12-12T10:00:00.000Z', '2026-12-12T10:04:00.000Z', 'ok');
    `);
    old.close();
  }

  it('schema 14 adds protected_days (day primary key, bytes >= 0, at), strict', () => {
    stage13();
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      const columns = db.prepare('pragma table_info(protected_days)').all() as { name: string; type: string; notnull: number; pk: number }[];
      expect(columns.map(({ name, type, notnull, pk }) => [name, type, notnull, pk])).toEqual([
        // A strict table's primary key is never null.
        ['day', 'TEXT', 1, 1], ['bytes', 'INTEGER', 1, 0], ['at', 'TEXT', 1, 0],
      ]);
      const insert = db.prepare('insert into protected_days (day, bytes, at) values (?, ?, ?)');
      insert.run('2026-12-12', 0, '2026-12-12T02:10:00.000Z');
      expect(() => insert.run('2026-12-12', 5, '2026-12-12T03:00:00.000Z')).toThrow('UNIQUE constraint failed');
      expect(() => insert.run('2026-12-11', -1, '2026-12-11T02:10:00.000Z')).toThrow('CHECK constraint failed');
      expect(() => insert.run('2026-12-11', null, '2026-12-11T02:10:00.000Z')).toThrow('NOT NULL constraint failed');
      expect(() => insert.run('2026-12-11', 5, null)).toThrow('NOT NULL constraint failed');
      // strict: a word where a number belongs is refused.
      expect(() => insert.run('2026-12-11', 'viel', '2026-12-11T02:10:00.000Z')).toThrow();
      const strict = db.prepare("select sql from sqlite_master where name = 'protected_days'").get() as { sql: string };
      expect(strict.sql).toMatch(/\)\s*strict$/i);
    } finally { db.close(); }
  });

  it('schema 14 keeps every target, target_kinds row, item, item_state row, pair and run, and protected_days is empty', () => {
    stage13();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = rowsOf(check);
    check.close();
    expect(before.targets).toHaveLength(2);
    expect(before.targetKinds).toHaveLength(1);
    expect(before.items).toHaveLength(3);
    expect(before.itemState).toHaveLength(3);
    expect(before.pairs).toHaveLength(3);
    expect(before.runs).toHaveLength(3);
    const db = openDatabase(tmp);
    try {
      const after = rowsOf(db);
      expect(after.targets).toEqual(before.targets);
      expect(after.targetKinds).toEqual(before.targetKinds);
      expect(after.items).toEqual(before.items);
      expect(after.itemState).toEqual(before.itemState);
      expect(after.pairs).toEqual(before.pairs);
      expect(after.runs).toEqual(before.runs);
      expect(db.prepare('select count(*) as n from protected_days').get()).toEqual({ n: 0 });
    } finally { db.close(); }
    // The way back: the copy of version 13 beside it, without the new table.
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v13'));
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 13 });
      expect(copy.prepare("select count(*) as n from sqlite_master where name = 'protected_days'").get()).toEqual({ n: 0 });
      expect(rowsOf(copy)).toEqual(before);
    } finally { copy.close(); }
  });
});

describe('schema 15 (Benachrichtigungen über Telegram)', () => {
  const COLUMNS = `kind, enabled, on_errors, on_warnings, after_runs, weekly, settings, pinned_cert, last_ok_at, failing_since,
    last_failure, updated_at`;
  const channels = (db: DatabaseSync) => db.prepare(`select ${COLUMNS} from notify_channels order by kind`).all();

  /** A database exactly as schema 14 left it, with both channels of before set up, one of them failing. */
  function stage14(): void {
    const old = new DatabaseSync(path.join(tmp, 'backup.db'));
    for (let v = 0; v < 14; v += 1) old.exec(MIGRATIONS[v]!);
    old.exec('pragma user_version = 14');
    old.exec(`
      insert into notify_channels (${COLUMNS}) values
        ('email', 1, 1, 0, 1, 1, '{"provider":"other","host":"mail.example.org","port":587,"security":"starttls","user":"","from":"a@example.org","to":"b@example.org"}',
         'AB:CD', '2026-12-18T03:00:00.000Z', null, null, '2026-12-17T10:00:00.000Z'),
        ('ha', 0, 1, 1, 0, 0, '{"address":"http://127.0.0.1:8123","service":"mobile_app_testhandy","serviceLabel":"Handy-App: testhandy"}',
         null, null, '2026-12-19T03:00:00.000Z', 'ha_timeout', '2026-12-17T11:00:00.000Z');
      insert into notify_told (channel, key, level, told_at) values ('email', 'docker_unreachable', 'error', '2026-12-18T03:00:00.000Z');
    `);
    old.close();
  }

  it('takes the kind telegram, and still no other', () => {
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      db.prepare("insert into notify_channels (kind, settings, updated_at) values ('telegram', '{}', '2026-12-20T10:00:00.000Z')").run();
      expect(channels(db)).toHaveLength(1);
      expect(() => db.prepare("insert into notify_channels (kind, settings, updated_at) values ('sms', '{}', 'x')").run()).toThrow();
      expect(() => db.prepare("insert into notify_channels (kind, settings, updated_at) values ('telegram', '{}', 'x')").run()).toThrow();
    } finally { db.close(); }
  });

  it('upgrades a database of schema 14 and keeps both channels as they were, with their state', () => {
    stage14();
    const check = new DatabaseSync(path.join(tmp, 'backup.db'));
    const before = channels(check);
    check.close();
    expect(before).toHaveLength(2);
    const db = openDatabase(tmp);
    try {
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 16 });
      expect(channels(db)).toEqual(before);
      expect(db.prepare('select count(*) as n from notify_told').get()).toEqual({ n: 1 });
      expect((db.prepare("select name from sqlite_master where name like 'notify_channels%' order by name").all() as { name: string }[])
        .filter((row) => !row.name.startsWith('sqlite_')).map((row) => row.name)).toEqual(['notify_channels']);
      // The default of a new row is as before: switched off until it is saved.
      db.prepare("insert into notify_channels (kind, updated_at) values ('telegram', '2026-12-20T10:00:00.000Z')").run();
      expect(db.prepare("select enabled, on_errors, on_warnings, after_runs, weekly, settings, pinned_cert from notify_channels where kind = 'telegram'").get())
        .toEqual({ enabled: 0, on_errors: 1, on_warnings: 1, after_runs: 0, weekly: 0, settings: '{}', pinned_cert: null });
    } finally { db.close(); }
    // The way back: the copy of version 14 beside it, where the kind telegram does not exist.
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v14'));
    try {
      expect(copy.prepare('pragma user_version').get()).toEqual({ user_version: 14 });
      expect(channels(copy)).toEqual(before);
      expect(() => copy.prepare("insert into notify_channels (kind, settings, updated_at) values ('telegram', '{}', 'x')").run()).toThrow();
    } finally { copy.close(); }
  });
});

describe('schema 16 (ntfy, Gotify, Discord)', () => {
  it('keeps the channels of schema 15 as they were, takes the three new kinds, and leaves a copy of version 15', () => {
    const file = path.join(tmp, 'backup.db');
    const old = new DatabaseSync(file);
    for (let v = 0; v < 15; v += 1) old.exec(MIGRATIONS[v]!);
    old.exec('pragma user_version = 15');
    old.exec(`insert into notify_channels (kind, enabled, weekly, settings, pinned_cert, last_ok_at, failing_since, last_failure, updated_at) values
      ('email', 1, 1, '{"host":"mail.example.org"}', 'AB:CD', '2026-12-18T03:00:00.000Z', null, null, '2026-12-17T10:00:00.000Z'),
      ('telegram', 0, 0, '{"chatId":"4711","chatLabel":"Ich"}', null, null, '2026-12-19T03:00:00.000Z', 'telegram_timeout', '2026-12-17T11:00:00.000Z')`);
    const all = (db: DatabaseSync) => db.prepare('select * from notify_channels order by kind').all();
    const before = all(old);
    old.close();
    const db = openDatabase(tmp);
    try {
      expect(all(db)).toEqual(before);
      const add = db.prepare("insert into notify_channels (kind, updated_at) values (?, '2026-12-24T10:00:00.000Z')");
      for (const kind of ['ntfy', 'gotify', 'discord']) add.run(kind);
      expect(all(db)).toHaveLength(5);
      expect(() => add.run('sms')).toThrow();
    } finally { db.close(); }
    const copy = new DatabaseSync(path.join(tmp, 'backup.db.v15'));
    try { expect(all(copy)).toEqual(before); } finally { copy.close(); }
  });
});
