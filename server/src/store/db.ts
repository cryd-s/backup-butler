import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './migrations.ts';

export const SCHEMA_VERSION = MIGRATIONS.length;

export class ConfigDirError extends Error {
  readonly dir: string;
  constructor(dir: string, cause: unknown) {
    super(`Cannot use config folder ${dir}`, { cause });
    this.name = 'ConfigDirError';
    this.dir = dir;
  }
}

export class SchemaTooNewError extends Error {
  readonly found: number;
  readonly known: number;
  constructor(found: number, known: number) {
    super(`Database has schema version ${found}, this program knows up to ${known}`);
    this.name = 'SchemaTooNewError';
    this.found = found;
    this.known = known;
  }
}

/**
 * As root: the data folder, or an entry directly in it, does not belong to
 * root, and the folder is not an empty one to take over. Someone who can
 * write to appdata could have put a prepared folder or file there; the app
 * neither opens nor takes it over.
 */
export class DataFolderNotRootError extends Error {
  readonly dir: string;
  constructor(dir: string) {
    super(`Data folder ${dir} or something in it does not belong to root`);
    this.name = 'DataFolderNotRootError';
    this.dir = dir;
  }
}

/**
 * As root: an empty data folder of another owner cannot be made root's, as on
 * a network share or a FAT disk. The app would make files there that the next
 * start could not tell from planted ones, so it makes none.
 */
export class DataFolderNotOwnableError extends Error {
  readonly dir: string;
  constructor(dir: string, cause?: unknown) {
    super(`Data folder ${dir} cannot be taken over for root`, { cause });
    this.name = 'DataFolderNotOwnableError';
    this.dir = dir;
  }
}

/**
 * The copy of the database before an upgrade could not be written. Nothing
 * was upgraded: without the copy there would be no way back to the version
 * before.
 */
export class DatabaseCopyError extends Error {
  readonly dir: string;
  readonly file: string;
  constructor(dir: string, file: string, cause: unknown) {
    super(`Cannot write a copy of the database to ${file}`, { cause });
    this.name = 'DatabaseCopyError';
    this.dir = dir;
    this.file = file;
  }
}

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

/** The owners of the entries directly in the folder, as lstat sees them; refuses one that is not root's. */
function refuseForeignEntries(configDir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(configDir);
  } catch {
    return;
  }
  for (const name of names) {
    let uid: number;
    try {
      uid = fs.lstatSync(path.join(configDir, name)).uid;
    } catch {
      continue; // not a reason to refuse
    }
    // What the app makes as root is root's; anything else someone else put there.
    if (uid !== 0) throw new DataFolderNotRootError(configDir);
  }
}

/**
 * As root, before anything is opened or made in the data folder. A folder of
 * another owner with something in it is refused. An empty one, a first
 * installation, is taken over for root and closed (0700) right away, then
 * checked: root's and still empty, else refused. A read-only one is left to
 * the usual report. Then every entry must be root's. Reads only owners and
 * names. A folder that cannot be read is no reason to refuse here: the usual
 * way reports it. Not root, or no user ids: nothing happens.
 */
function secureDataFolder(configDir: string): void {
  if (process.getuid?.() !== 0) return;
  let uid: number;
  try {
    uid = fs.statSync(configDir).uid;
  } catch {
    return;
  }
  if (uid !== 0) {
    let entries: string[];
    try {
      entries = fs.readdirSync(configDir);
    } catch {
      return;
    }
    if (entries.length > 0) throw new DataFolderNotRootError(configDir);
    try {
      fs.chownSync(configDir, 0, 0);
      fs.chmodSync(configDir, 0o700);
    } catch (e) {
      // A read-only folder: the usual way reports it with its own text.
      if (errorCode(e) === 'EROFS') return;
      throw new DataFolderNotOwnableError(configDir, e);
    }
    let after: { uid: number; entries: string[] };
    try {
      after = { uid: fs.statSync(configDir).uid, entries: fs.readdirSync(configDir) };
    } catch (e) {
      throw new DataFolderNotOwnableError(configDir, e);
    }
    if (after.uid !== 0) throw new DataFolderNotOwnableError(configDir);
    // Something was put in between the check and the take-over.
    if (after.entries.length > 0) throw new DataFolderNotRootError(configDir);
    return;
  }
  refuseForeignEntries(configDir);
}

function readVersion(db: DatabaseSync): number {
  const row = db.prepare('pragma user_version').get() as { user_version: number };
  return row.user_version;
}

/**
 * A read-only file or folder opens fine and fails only at the first write,
 * so try one and roll it back: the file stays as it was. BEGIN IMMEDIATE
 * alone is not enough, on a read-only file SQLite starts a read transaction.
 */
function probeWrite(db: DatabaseSync, version: number): void {
  db.exec('begin immediate');
  try {
    db.exec(`pragma user_version = ${version}`);
  } finally {
    if (db.isTransaction) db.exec('rollback');
  }
}

const DB_FILES = ['backup.db', 'backup.db-wal', 'backup.db-shm', 'backup.db-journal'];
/** The copies made before an upgrade: backup.db.v2 holds the database as version 2 left it. */
const COPY_NAME = /^backup\.db\.v\d+$/;

/** Folder 0700, database, its side files and its copies 0600. A failure here never stops the start. */
function tightenRights(configDir: string): void {
  try {
    fs.chmodSync(configDir, 0o700);
  } catch { /* not a startup error */ }
  // Only files the app made: a folder or a link of such a name keeps its rights (the entry's own type, no link followed).
  let copies: string[] = [];
  try {
    copies = fs.readdirSync(configDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && COPY_NAME.test(entry.name))
      .map((entry) => entry.name);
  } catch { /* not a startup error */ }
  for (const name of [...DB_FILES, ...copies]) {
    try {
      fs.chmodSync(path.join(configDir, name), 0o600);
    } catch { /* missing or not ours: not a startup error */ }
  }
}

/**
 * Before the first migration of a database that has data (version 1 and up):
 * a copy of it as it stands, beside it as backup.db.v<version>, the way back
 * to the version before. An older file of that name goes first. VACUUM INTO
 * gives a consistent copy whatever the journal mode. Made by this process,
 * so as root it is root's and passes the start rule; the rights follow the
 * database's. Throws DatabaseCopyError when the copy cannot be written.
 */
function copyBeforeUpgrade(db: DatabaseSync, configDir: string, found: number): void {
  if (found < 1 || found >= SCHEMA_VERSION) return;
  const file = path.join(configDir, `backup.db.v${found}`);
  try {
    fs.rmSync(file, { force: true });
    db.exec(`vacuum into '${file.replaceAll("'", "''")}'`);
  } catch (e) {
    try {
      // A half-written copy is no way back. A folder of that name stays.
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true) fs.rmSync(file, { force: true });
    } catch { /* told by the error below */ }
    throw new DatabaseCopyError(configDir, file, e);
  }
  tightenRights(configDir);
}

/**
 * Unraid makes the data folder as nobody:users before the first start. As
 * the folder's owner, anything running as nobody could then delete or rename
 * what lies in it, backup.db among it. secureDataFolder already took such an
 * empty folder over before anything was made; what is left here is a folder
 * of root with another group, which becomes root:root, and a folder whose
 * owner could not be read then. What lies in it the app made, it is root's
 * already. A failure here never stops the start. Only an owner other than
 * root is logged: with mode 0700 a foreign group has no rights at all.
 */
function takeOverFolder(configDir: string, log: (line: string) => void): void {
  if (process.getuid?.() !== 0) return;
  /** Owner and group, null when the folder cannot be read. */
  const owner = (): { uid: number; gid: number } | null => {
    try {
      const stats = fs.statSync(configDir);
      return { uid: stats.uid, gid: stats.gid };
    } catch {
      return null;
    }
  };
  const before = owner();
  if (before !== null && before.uid === 0 && before.gid === 0) return;
  try {
    fs.chownSync(configDir, 0, 0);
  } catch { /* told below */ }
  if (owner()?.uid !== 0) {
    log(`Der Datenordner ${configDir} gehört nicht root und ließ sich nicht übernehmen. Andere Programme auf dem Server können darin Dateien löschen.`);
  }
}

/** A savepoint's name goes into the SQL as it is: a plain word only. */
const SAVEPOINT_NAME = /^[a-z_][a-z0-9_]*$/i;

/**
 * Etappe 9 (R15): work in one step. savepoint/release; bei einem Fehler rollback to und release, dann wirft er weiter.
 * Works inside an open transaction too (a savepoint nests). TypeError for a name that is not a plain word.
 */
export function inSavepoint<T>(db: DatabaseSync, name: string, work: () => T): T {
  if (!SAVEPOINT_NAME.test(name)) throw new TypeError('A savepoint is named by a plain word');
  db.exec(`savepoint ${name}`);
  let result: T;
  try {
    result = work();
  } catch (err) {
    db.exec(`rollback to ${name}`);
    db.exec(`release ${name}`);
    throw err;
  }
  db.exec(`release ${name}`);
  return result;
}

/**
 * A database in memory at this schema (every migration, never a file on the disk), for what must be read as the store
 * would hold it without touching the real database; the caller closes it.
 */
export function openMemoryDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('pragma temp_store = memory');
    for (const migration of MIGRATIONS) db.exec(migration);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/** `log` gets the lines for the start log; the database opens without them too. */
export function openDatabase(configDir: string, log: (line: string) => void = () => {}): DatabaseSync {
  let db: DatabaseSync;
  try {
    fs.mkdirSync(configDir, { recursive: true });
    // Before anything is opened or made in the folder.
    secureDataFolder(configDir);
    db = new DatabaseSync(path.join(configDir, 'backup.db'));
  } catch (e) {
    if (e instanceof DataFolderNotRootError || e instanceof DataFolderNotOwnableError) throw e;
    throw new ConfigDirError(configDir, e);
  }
  try {
    // Check the version before any write (journal mode, migrations).
    const found = readVersion(db);
    if (found > SCHEMA_VERSION) throw new SchemaTooNewError(found, SCHEMA_VERSION);
    probeWrite(db, found);
    // Only now: chmod makes a read-only file writable again on Windows and
    // would hide what the probe just found. The owner follows the same rule:
    // a folder that cannot be used is reported, not taken over.
    takeOverFolder(configDir, log);
    tightenRights(configDir);
    // Before anything changes in the file; without the copy nothing is upgraded.
    copyBeforeUpgrade(db, configDir, found);
    db.exec('pragma journal_mode = wal');
    // FULL: an entry of stopped_units written before a container is stopped survives a power cut too (Design 4).
    db.exec('pragma synchronous = full');
    db.exec('pragma foreign_keys = on');
    // One transaction per migration: a failing one leaves the database at the version before it.
    for (let v = found; v < SCHEMA_VERSION; v++) {
      db.exec('begin');
      try {
        db.exec(MIGRATIONS[v]!);
        db.exec(`pragma user_version = ${v + 1}`);
        db.exec('commit');
      } catch (e) {
        if (db.isTransaction) db.exec('rollback');
        throw e;
      }
    }
    tightenRights(configDir); // the side files of WAL mode exist only now
    return db;
  } catch (e) {
    db.close();
    if (e instanceof SchemaTooNewError || e instanceof DatabaseCopyError) throw e;
    throw new ConfigDirError(configDir, e);
  }
}
