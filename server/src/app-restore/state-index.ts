import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import zlib from 'node:zlib';
import type { DirEntry, DirListing, TreeEntry } from '../restic/client.ts';
import { STATE_INDEX_BYTES_MAX, STATE_INDEX_CHUNK, STATE_INDEX_ENTRIES_MAX } from '../restore/caps.ts';
import type { ReaderIndex, StateIndexStatus, StateIndexWriter } from '../restore/indexer.ts';

// The file list of the states the app has read, on the server's disk (Etappe 13, B4, Decision E1): a second SQLite
// file, a cache only. It lives here, not in restore/: that folder is shared with the program for the PC and stays free
// of node:sqlite (restore/shared.test.ts); the reader knows it only as a ReaderIndex (restore/indexer.ts). It holds
// target ids, state ids, tree paths, and per entry name, type, size and mtime; nothing else. A state never changes,
// so nothing here gets old: what goes, goes for room (the state used longest ago) or because its target is gone.
// Deleting the file loses nothing; any trouble with it turns it off, never the app.

/** The version of the file's layout; a file of another one is made anew. */
const VERSION = 1;

const SCHEMA = `
create table states (
  -- Never used again for another state: a search over the index that a removal cut short must not read another one.
  key integer primary key autoincrement,
  target_id text not null,
  state_id text not null,
  status text not null,
  entries integer not null,
  bytes integer not null,
  used_at integer not null,
  unique (target_id, state_id)
);
create table folders (
  state_key integer not null,
  path text not null,
  entries integer not null,
  chunks integer not null,
  primary key (state_key, path)
) without rowid;
create table chunks (
  state_key integer not null,
  path text not null,
  seq integer not null,
  packed integer not null,
  data blob not null,
  primary key (state_key, path, seq)
) without rowid;
`;

/** Writes are grouped: a transaction ends after so many rows, or after so many ms. */
const TX_ROWS = 300;
const TX_MS = 250;
/** A lookup marks its state as used at most once in so many ms. */
const TOUCH_MS = 60_000;

export type { StateIndexStatus, StateIndexWriter } from '../restore/indexer.ts';

export interface StateIndexOptions {
  now?: () => number;
  log?: (line: string) => void;
  /** Tests: smaller caps than STATE_INDEX_ENTRIES_MAX and STATE_INDEX_BYTES_MAX. */
  entriesMax?: number;
  bytesMax?: number;
}

/** A complete state lost a part while it was walked (it went for room): the caller asks restic instead. */
export class StateIndexGoneError extends Error {
  constructor() {
    super('state_index_gone');
    this.name = 'StateIndexGoneError';
  }
}

/** One entry as a chunk holds it, in the order of DirEntry's fields. */
type Packed = [string, DirEntry['type'], number | null, string | null];

interface StateRow { key: number; status: StateIndexStatus }

interface OpenFolder { path: string; pending: Packed[]; seq: number; count: number }

export class StateIndex implements ReaderIndex {
  #db: DatabaseSync | null;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #entriesMax: number;
  readonly #bytesMax: number;
  #txRows = 0;
  #txAt = 0;
  #txTimer: NodeJS.Timeout | undefined;
  /** When a lookup last marked each state (by its key) as used. */
  readonly #touched = new Map<number, number>();
  /** The writers at work, by the key of their state: removing a state ends its writer. */
  readonly #writers = new Map<number, { dead: boolean }>();
  /** The statements prepared so far, by their text. */
  readonly #statements = new Map<string, StatementSync>();

  private constructor(db: DatabaseSync | null, opts: StateIndexOptions) {
    this.#db = db;
    this.#now = opts.now ?? Date.now;
    this.#log = opts.log ?? (() => {});
    this.#entriesMax = opts.entriesMax ?? STATE_INDEX_ENTRIES_MAX;
    this.#bytesMax = opts.bytesMax ?? STATE_INDEX_BYTES_MAX;
  }

  /**
   * Opens the file at `file` (its folder is made). Never throws: on any error the file and its -wal and -shm are
   * removed and made anew once; if that fails too, the index is off and one line with the error's name is logged.
   */
  static open(file: string, opts: StateIndexOptions = {}): StateIndex {
    let failure: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      let db: DatabaseSync | undefined;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        db = new DatabaseSync(file);
        prepare(db);
        return new StateIndex(db, opts);
      } catch (err) {
        failure = err;
        try {
          db?.close();
        } catch {
          // Closed already, or never open.
        }
        if (attempt === 0) {
          for (const one of [file, `${file}-wal`, `${file}-shm`]) {
            try {
              fs.rmSync(one, { force: true });
            } catch {
              // The second attempt tells.
            }
          }
        }
      }
    }
    const index = new StateIndex(null, opts);
    index.#tell(failure);
    return index;
  }

  /** True when the index is off: every lookup is unknown, nothing is written. */
  get off(): boolean {
    return this.#db === null;
  }

  status(targetId: string, stateId: string): StateIndexStatus | null {
    return this.#guard(null, () => this.#state(targetId, stateId)?.status ?? null);
  }

  /**
   * A held folder of the state: its first `max` entries, `truncated` when it has more (what listDir answers). The state
   * complete and no folder at `treePath`: not found. Otherwise null (unknown). Marks the state as used.
   */
  lookup(targetId: string, stateId: string, treePath: string, max: number): DirListing | null {
    return this.#guard(null, () => {
      const state = this.#state(targetId, stateId);
      if (state === null || state.status === 'too_big') return null;
      const folder = this.#stmt('select entries, chunks from folders where state_key = ? and path = ?').get(state.key, treePath) as
        { entries: number; chunks: number } | undefined;
      if (folder === undefined) return state.status === 'complete' ? { found: false, entries: [], truncated: false } : null;
      if (state.status === 'complete') this.#touch(state.key);
      const entries: DirEntry[] = [];
      for (let seq = 0; seq < folder.chunks && entries.length < max; seq++) {
        const chunk = this.#chunk(state.key, treePath, seq);
        if (chunk === null) return null;
        for (const [name, type, size, mtime] of chunk) {
          if (entries.length >= max) break;
          entries.push({ name, type, size, mtime });
        }
      }
      // restic prints no node for the top: listDir answers it with its entries but `found: false`, and so does this.
      return { found: treePath !== '/', entries, truncated: folder.entries > max };
    });
  }

  /**
   * Every entry below `treeRoot` of a complete state, its path relative to `treeRoot`, in restic's order (depth first,
   * a folder's own entry before what it holds): what walkTree gives. Nothing for a state that is not complete, or
   * below a path that is no folder. StateIndexGoneError when a part is missing (the state went meanwhile).
   */
  *walk(targetId: string, stateId: string, treeRoot: string): Generator<TreeEntry> {
    if (this.#db === null) return;
    const state = this.#state(targetId, stateId);
    if (state === null || state.status !== 'complete') return;
    const top = this.#folder(state.key, treeRoot);
    if (top === undefined) return;
    const stack: { path: string; rel: string; chunks: number; seq: number; items: Packed[]; at: number }[] = [
      { path: treeRoot, rel: '', chunks: top.chunks, seq: 0, items: [], at: 0 },
    ];
    while (stack.length > 0) {
      const open = stack.at(-1)!;
      if (open.at >= open.items.length) {
        if (open.seq >= open.chunks) {
          stack.pop();
          continue;
        }
        if (this.#db === null) throw new StateIndexGoneError();
        const chunk = this.#chunk(state.key, open.path, open.seq++);
        if (chunk === null) throw new StateIndexGoneError();
        open.items = chunk;
        open.at = 0;
        continue;
      }
      const [name, type, size, mtime] = open.items[open.at++]!;
      const rel = `${open.rel}/${name}`;
      yield { path: rel, name, type, size, mtime };
      if (type !== 'dir') continue;
      if (this.#db === null) throw new StateIndexGoneError();
      const below = joinTreePath(open.path, name);
      const folder = this.#folder(state.key, below);
      if (folder === undefined) throw new StateIndexGoneError();
      stack.push({ path: below, rel, chunks: folder.chunks, seq: 0, items: [], at: 0 });
    }
  }

  /** A writer for the state; null when it is complete, too big, being written, or the index is off. */
  begin(targetId: string, stateId: string): StateIndexWriter | null {
    return this.#guard(null, () => {
      if (this.#state(targetId, stateId) !== null) return null;
      this.#commit();
      const row = this.#stmt(`insert into states (target_id, state_id, status, entries, bytes, used_at) values (?, ?, 'building', 0, 0, ?) returning key`)
        .get(targetId, stateId, this.#now()) as { key: number };
      const life = { dead: false };
      this.#writers.set(row.key, life);
      return new Writer(this, row.key, life);
    });
  }

  /** Everything of a target not in `ids` goes, also a state being written (its writer writes nothing more). */
  keepTargets(ids: readonly string[]): void {
    this.#guard(undefined, () => {
      const kept = new Set(ids);
      const rows = this.#stmt('select key, target_id from states').all() as { key: number; target_id: string }[];
      const gone = rows.filter((row) => !kept.has(row.target_id)).map((row) => row.key);
      if (gone.length > 0) this.#removeStates(gone);
    });
  }

  /** The bytes a state holds (tests and the report); null for none. */
  bytesOf(targetId: string, stateId: string): number | null {
    return this.#guard(null, () => {
      const state = this.#state(targetId, stateId);
      return state === null ? null : (this.#stmt('select bytes from states where key = ?').get(state.key) as { bytes: number }).bytes;
    });
  }

  /** When a state was last marked as used; null for none. */
  usedAt(targetId: string, stateId: string): number | null {
    return this.#guard(null, () => {
      const row = this.#stmt('select used_at from states where target_id = ? and state_id = ?').get(targetId, stateId) as
        { used_at: number } | undefined;
      return row?.used_at ?? null;
    });
  }

  /** Writes what is pending and closes the file; the index is off afterwards. */
  close(): void {
    const db = this.#db;
    if (db === null) return;
    try {
      this.#commit();
    } catch {
      // A cache: what was not written is read again.
    }
    this.#shut();
  }

  // ---- for the writer ----

  /** Writes one chunk of a folder; the bytes it holds. */
  writeChunk(key: number, folder: string, seq: number, items: Packed[]): number {
    const raw = Buffer.from(JSON.stringify(items), 'utf8');
    const deflated = zlib.deflateRawSync(raw);
    const [packed, data] = deflated.length < raw.length ? [1, deflated] : [0, raw];
    this.#write(() => {
      this.#stmt('insert into chunks (state_key, path, seq, packed, data) values (?, ?, ?, ?, ?)').run(key, folder, seq, packed, data);
    });
    return data.length + Buffer.byteLength(folder);
  }

  /** Writes the row of a folder whose chunks are all written: only now it counts as held. The bytes it holds. */
  writeFolder(key: number, folder: string, entries: number, chunks: number): number {
    this.#write(() => {
      this.#stmt('insert into folders (state_key, path, entries, chunks) values (?, ?, ?, ?)').run(key, folder, entries, chunks);
    });
    return Buffer.byteLength(folder) + 16;
  }

  /** The state is complete; then states used longest ago go while all hold more than bytesMax, never this one. */
  finishState(key: number, entries: number, bytes: number): void {
    this.#writers.delete(key);
    const db = this.#db!;
    this.#write(() => {
      this.#stmt(`update states set status = 'complete', entries = ?, bytes = ?, used_at = ? where key = ?`).run(entries, bytes, this.#now(), key);
    });
    this.#commit();
    this.#touched.set(key, this.#now());
    let total = (this.#stmt(`select coalesce(sum(bytes), 0) as total from states where status = 'complete'`).get() as { total: number }).total;
    while (total > this.#bytesMax) {
      const oldest = this.#stmt(`select key, bytes from states where status = 'complete' and key != ? order by used_at, key limit 1`).get(key) as
        { key: number; bytes: number } | undefined;
      if (oldest === undefined) break;
      this.#removeStates([oldest.key]);
      total -= oldest.bytes;
    }
  }

  /** The state has more than entriesMax entries: what was written goes, the state is marked too big. */
  tooBig(key: number): void {
    this.#writers.delete(key);
    const db = this.#db!;
    this.#commit();
    db.exec('begin');
    try {
      this.#stmt('delete from chunks where state_key = ?').run(key);
      this.#stmt('delete from folders where state_key = ?').run(key);
      this.#stmt(`update states set status = 'too_big', entries = 0, bytes = 0 where key = ?`).run(key);
      db.exec('commit');
    } catch (err) {
      if (db.isTransaction) db.exec('rollback');
      throw err;
    }
  }

  /** What was written of a state goes. */
  abandonState(key: number): void {
    this.#writers.delete(key);
    this.#removeStates([key]);
  }

  get entriesMax(): number {
    return this.#entriesMax;
  }

  /** Runs `work` with the open file; any error turns the index off (logged once) and answers `fallback`. */
  guard<R>(fallback: R, work: () => R): R {
    return this.#guard(fallback, work);
  }

  // ---- inside ----

  #guard<R>(fallback: R, work: () => R): R {
    if (this.#db === null) return fallback;
    try {
      return work();
    } catch (err) {
      this.#fail(err);
      return fallback;
    }
  }

  #stmt(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#db!.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #state(targetId: string, stateId: string): StateRow | null {
    const row = this.#stmt('select key, status from states where target_id = ? and state_id = ?').get(targetId, stateId) as
      StateRow | undefined;
    return row ?? null;
  }

  #folder(key: number, treePath: string): { chunks: number } | undefined {
    return this.#stmt('select chunks from folders where state_key = ? and path = ?').get(key, treePath) as { chunks: number } | undefined;
  }

  #chunk(key: number, folder: string, seq: number): Packed[] | null {
    const row = this.#stmt('select packed, data from chunks where state_key = ? and path = ? and seq = ?').get(key, folder, seq) as
      { packed: number; data: Uint8Array } | undefined;
    if (row === undefined) return null;
    const bytes = Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength);
    return JSON.parse((row.packed === 1 ? zlib.inflateRawSync(bytes) : bytes).toString('utf8')) as Packed[];
  }

  #touch(key: number): void {
    const now = this.#now();
    const last = this.#touched.get(key);
    if (last !== undefined && now - last < TOUCH_MS) return;
    this.#touched.set(key, now);
    this.#write(() => {
      this.#stmt('update states set used_at = ? where key = ?').run(now, key);
    });
  }

  /** One write inside the open transaction, begun if none is; it ends after TX_ROWS rows or TX_MS. */
  #write(run: () => void): void {
    const db = this.#db!;
    if (!db.isTransaction) {
      db.exec('begin');
      this.#txRows = 0;
      this.#txAt = this.#now();
      this.#txTimer = setTimeout(() => {
        this.#guard(undefined, () => this.#commit());
      }, TX_MS);
      this.#txTimer.unref();
    }
    run();
    this.#txRows++;
    if (this.#txRows >= TX_ROWS || this.#now() - this.#txAt >= TX_MS) this.#commit();
  }

  #commit(): void {
    clearTimeout(this.#txTimer);
    this.#txTimer = undefined;
    const db = this.#db;
    if (db !== null && db.isTransaction) db.exec('commit');
  }

  #removeStates(keys: readonly number[]): void {
    const db = this.#db!;
    this.#commit();
    db.exec('begin');
    try {
      for (const key of keys) {
        this.#stmt('delete from chunks where state_key = ?').run(key);
        this.#stmt('delete from folders where state_key = ?').run(key);
        this.#stmt('delete from states where key = ?').run(key);
      }
      db.exec('commit');
    } catch (err) {
      if (db.isTransaction) db.exec('rollback');
      throw err;
    }
    for (const key of keys) {
      this.#touched.delete(key);
      const writer = this.#writers.get(key);
      if (writer !== undefined) writer.dead = true;
      this.#writers.delete(key);
    }
  }

  #fail(err: unknown): void {
    this.#tell(err);
    this.#shut();
  }

  #tell(err: unknown): void {
    try {
      this.#log(`Verzeichnis der Stände abgeschaltet: ${err instanceof Error ? err.name : typeof err}`);
    } catch {
      // Nothing is left to tell.
    }
  }

  #shut(): void {
    clearTimeout(this.#txTimer);
    this.#txTimer = undefined;
    const db = this.#db;
    this.#db = null;
    this.#statements.clear();
    for (const writer of this.#writers.values()) writer.dead = true;
    this.#writers.clear();
    try {
      db?.close();
    } catch {
      // A cache: nothing to keep.
    }
  }
}

/** Checks the version, makes the layout of a new file, and removes states an earlier process left unfinished. */
function prepare(db: DatabaseSync): void {
  const found = (db.prepare('pragma user_version').get() as { user_version: number }).user_version;
  if (found !== 0 && found !== VERSION) throw new Error('state index of another version');
  db.exec('pragma journal_mode = wal');
  // normal, not off (after the review of stage 13): with a write-ahead log, normal keeps the file whole through a power
  // cut and only syncs at a checkpoint. off could leave a list marked complete with pages missing, and such a list would
  // answer folders wrongly for good. Lost through a power cut are at most the last lists, which are read again.
  db.exec('pragma synchronous = normal');
  if (found === 0) {
    db.exec('begin');
    try {
      db.exec(SCHEMA);
      db.exec(`pragma user_version = ${VERSION}`);
      db.exec('commit');
    } catch (err) {
      if (db.isTransaction) db.exec('rollback');
      throw err;
    }
  }
  db.exec('begin');
  try {
    db.exec(`delete from chunks where state_key in (select key from states where status = 'building')`);
    db.exec(`delete from folders where state_key in (select key from states where status = 'building')`);
    db.exec(`delete from states where status = 'building'`);
    db.exec('commit');
  } catch (err) {
    if (db.isTransaction) db.exec('rollback');
    throw err;
  }
}

/** The tree path of `name` in the folder `folder` ('/' + name at the top). */
function joinTreePath(folder: string, name: string): string {
  return folder === '/' ? `/${name}` : `${folder}/${name}`;
}

/** The folder a node of the walk lies in: '/a/b' → '/a', '/a' → '/'. */
function folderOf(treePath: string): string {
  const cut = treePath.lastIndexOf('/');
  return cut <= 0 ? '/' : treePath.slice(0, cut);
}

/**
 * Takes the nodes of a walk of the whole state in restic's order: a stack of the open folders, each finished once the
 * walk has left it; only their chunks not written yet are held in memory.
 */
class Writer implements StateIndexWriter {
  readonly #index: StateIndex;
  readonly #key: number;
  readonly #life: { dead: boolean };
  readonly #stack: OpenFolder[] = [{ path: '/', pending: [], seq: 0, count: 0 }];
  #entries = 0;
  #bytes = 0;
  #ended = false;

  constructor(index: StateIndex, key: number, life: { dead: boolean }) {
    this.#index = index;
    this.#key = key;
    this.#life = life;
  }

  add(node: TreeEntry): boolean {
    if (this.#ended || this.#life.dead || this.#index.off) return false;
    if (!node.path.startsWith('/') || node.path === '/') throw new Error('state index: a node outside the tree');
    const parent = folderOf(node.path);
    let at = this.#stack.length - 1;
    while (at >= 0 && this.#stack[at]!.path !== parent) at--;
    if (at < 0) throw new Error('state index: a node out of order');
    return this.#index.guard(false, () => {
      while (this.#stack.length > at + 1) this.#close(this.#stack.pop()!);
      this.#entries++;
      if (this.#entries > this.#index.entriesMax) {
        this.#ended = true;
        this.#index.tooBig(this.#key);
        return false;
      }
      const open = this.#stack.at(-1)!;
      open.pending.push([node.name, node.type, node.size, node.mtime]);
      open.count++;
      if (open.pending.length >= STATE_INDEX_CHUNK) this.#flush(open);
      if (node.type === 'dir') this.#stack.push({ path: node.path, pending: [], seq: 0, count: 0 });
      return true;
    }) && !this.#life.dead;
  }

  finish(): void {
    if (this.#ended || this.#life.dead || this.#index.off) return;
    this.#ended = true;
    this.#index.guard(undefined, () => {
      while (this.#stack.length > 0) this.#close(this.#stack.pop()!);
      this.#index.finishState(this.#key, this.#entries, this.#bytes);
    });
  }

  abandon(): void {
    if (this.#ended || this.#life.dead || this.#index.off) return;
    this.#ended = true;
    this.#index.guard(undefined, () => this.#index.abandonState(this.#key));
  }

  #flush(open: OpenFolder): void {
    this.#bytes += this.#index.writeChunk(this.#key, open.path, open.seq++, open.pending);
    open.pending = [];
  }

  #close(open: OpenFolder): void {
    if (open.pending.length > 0) this.#flush(open);
    this.#bytes += this.#index.writeFolder(this.#key, open.path, open.count, open.seq);
  }
}
