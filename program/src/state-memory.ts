import zlib from 'node:zlib';
import type { DirEntry, DirListing, TreeEntry } from '../../server/src/restic/client.ts';
import { STATE_INDEX_CHUNK, STATE_INDEX_ENTRIES_MAX } from '../../server/src/restore/caps.ts';
import type { ReaderIndex, StateIndexStatus, StateIndexWriter } from '../../server/src/restore/indexer.ts';
import { PROGRAM_STATE_INDEX_BYTES_MAX } from './caps.ts';

// The file list of the states the program has read, in its memory (Etappe 18): the same answers as the app's StateIndex
// (server/src/app-restore/state-index.ts, on SQLite, which the program must not bundle), as a ReaderIndex for
// StateReader. The entries of a folder are held as deflated JSON chunks, so that a state stays small; nothing is written
// to disk and nothing outlives the process. A state never changes, so what goes, goes for room: the state used longest
// ago.

export interface MemoryStateIndexOptions {
  now?: () => number;
  /** Tests: smaller caps than STATE_INDEX_ENTRIES_MAX, PROGRAM_STATE_INDEX_BYTES_MAX and STATE_INDEX_CHUNK. */
  entriesMax?: number;
  bytesMax?: number;
  chunk?: number;
}

/** One entry as a chunk holds it, in the order of DirEntry's fields. */
type Packed = [string, DirEntry['type'], number | null, string | null];

/** The entries of a folder, one piece: raw JSON, or deflated when that is smaller. */
interface Chunk { packed: boolean; data: Buffer }

/** A folder whose chunks are all written: only now it counts as held. */
interface Folder { entries: number; chunks: Chunk[] }

interface State {
  /** Never used again for another state: ties in `usedAt` go to the older one. */
  key: number;
  status: StateIndexStatus;
  bytes: number;
  usedAt: number;
  folders: Map<string, Folder>;
}

interface OpenFolder { path: string; pending: Packed[]; chunks: Chunk[]; count: number }

export class MemoryStateIndex implements ReaderIndex {
  readonly #now: () => number;
  readonly #entriesMax: number;
  readonly #bytesMax: number;
  readonly #chunk: number;
  /** By target id, then state id. */
  readonly #states = new Map<string, Map<string, State>>();
  #nextKey = 1;

  constructor(opts: MemoryStateIndexOptions = {}) {
    this.#now = opts.now ?? Date.now;
    this.#entriesMax = opts.entriesMax ?? STATE_INDEX_ENTRIES_MAX;
    this.#bytesMax = opts.bytesMax ?? PROGRAM_STATE_INDEX_BYTES_MAX;
    this.#chunk = opts.chunk ?? STATE_INDEX_CHUNK;
  }

  status(targetId: string, stateId: string): StateIndexStatus | null {
    return this.#state(targetId, stateId)?.status ?? null;
  }

  /**
   * A held folder of the state: its first `max` entries, `truncated` when it has more (what listDir answers). The state
   * complete and no folder at `treePath`: not found. Otherwise null (unknown). Marks a complete state as used.
   */
  lookup(targetId: string, stateId: string, treePath: string, max: number): DirListing | null {
    const state = this.#state(targetId, stateId);
    if (state === null || state.status === 'too_big') return null;
    const folder = state.folders.get(treePath);
    if (folder === undefined) return state.status === 'complete' ? { found: false, entries: [], truncated: false } : null;
    if (state.status === 'complete') state.usedAt = this.#now();
    const entries: DirEntry[] = [];
    for (let seq = 0; seq < folder.chunks.length && entries.length < max; seq++) {
      for (const [name, type, size, mtime] of unpack(folder.chunks[seq]!)) {
        if (entries.length >= max) break;
        entries.push({ name, type, size, mtime });
      }
    }
    // restic prints no node for the top: listDir answers it with its entries but `found: false`, and so does this.
    return { found: treePath !== '/', entries, truncated: folder.entries > max };
  }

  /**
   * Every entry below `treeRoot` of a complete state, its path relative to `treeRoot`, in restic's order (depth first,
   * a folder's own entry before what it holds): what walkTree gives. Nothing for a state that is not complete, or below
   * a path that is no folder. Marks the state as used. A state that goes for room meanwhile is still walked to its end.
   */
  *walk(targetId: string, stateId: string, treeRoot: string): Generator<TreeEntry> {
    const state = this.#state(targetId, stateId);
    if (state === null || state.status !== 'complete') return;
    const top = state.folders.get(treeRoot);
    if (top === undefined) return;
    state.usedAt = this.#now();
    const stack: { path: string; rel: string; chunks: Chunk[]; seq: number; items: Packed[]; at: number }[] = [
      { path: treeRoot, rel: '', chunks: top.chunks, seq: 0, items: [], at: 0 },
    ];
    while (stack.length > 0) {
      const open = stack.at(-1)!;
      if (open.at >= open.items.length) {
        if (open.seq >= open.chunks.length) {
          stack.pop();
          continue;
        }
        open.items = unpack(open.chunks[open.seq++]!);
        open.at = 0;
        continue;
      }
      const [name, type, size, mtime] = open.items[open.at++]!;
      const rel = `${open.rel}/${name}`;
      yield { path: rel, name, type, size, mtime };
      if (type !== 'dir') continue;
      const below = joinTreePath(open.path, name);
      const folder = state.folders.get(below);
      if (folder === undefined) throw new Error('state index: a folder of the state is missing');
      stack.push({ path: below, rel, chunks: folder.chunks, seq: 0, items: [], at: 0 });
    }
  }

  /** A writer for the state; null when the state exists in any status. */
  begin(targetId: string, stateId: string): StateIndexWriter | null {
    if (this.#state(targetId, stateId) !== null) return null;
    const state: State = { key: this.#nextKey++, status: 'building', bytes: 0, usedAt: this.#now(), folders: new Map() };
    let byState = this.#states.get(targetId);
    if (byState === undefined) this.#states.set(targetId, (byState = new Map()));
    byState.set(stateId, state);
    return new Writer(this, state, () => this.#drop(targetId, stateId, state), this.#entriesMax, this.#chunk);
  }

  /** The state is complete; then states used longest ago go while all hold more than bytesMax, never this one. */
  finishState(state: State, bytes: number): void {
    state.status = 'complete';
    state.bytes = bytes;
    state.usedAt = this.#now();
    let total = 0;
    const others: { target: string; id: string; state: State }[] = [];
    for (const [target, byState] of this.#states) {
      for (const [id, one] of byState) {
        if (one.status !== 'complete') continue;
        total += one.bytes;
        if (one !== state) others.push({ target, id, state: one });
      }
    }
    others.sort((a, b) => a.state.usedAt - b.state.usedAt || a.state.key - b.state.key);
    for (const oldest of others) {
      if (total <= this.#bytesMax) break;
      this.#drop(oldest.target, oldest.id, oldest.state);
      total -= oldest.state.bytes;
    }
  }

  /** The state has more than entriesMax entries: what was written goes, the state is marked too big. */
  tooBig(state: State): void {
    state.folders.clear();
    state.status = 'too_big';
    state.bytes = 0;
  }

  #state(targetId: string, stateId: string): State | null {
    return this.#states.get(targetId)?.get(stateId) ?? null;
  }

  /** Removes `state` if it is still the one held under these ids. */
  #drop(targetId: string, stateId: string, state: State): void {
    const byState = this.#states.get(targetId);
    if (byState?.get(stateId) !== state) return;
    byState.delete(stateId);
    if (byState.size === 0) this.#states.delete(targetId);
    state.folders.clear();
  }
}

function unpack(chunk: Chunk): Packed[] {
  return JSON.parse((chunk.packed ? zlib.inflateRawSync(chunk.data) : chunk.data).toString('utf8')) as Packed[];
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
 * walk has left it; only their chunks not written yet are held as plain entries.
 */
class Writer implements StateIndexWriter {
  readonly #index: MemoryStateIndex;
  readonly #state: State;
  readonly #remove: () => void;
  readonly #entriesMax: number;
  readonly #chunkSize: number;
  readonly #stack: OpenFolder[] = [{ path: '/', pending: [], chunks: [], count: 0 }];
  #entries = 0;
  #bytes = 0;
  #ended = false;

  constructor(index: MemoryStateIndex, state: State, remove: () => void, entriesMax: number, chunkSize: number) {
    this.#index = index;
    this.#state = state;
    this.#remove = remove;
    this.#entriesMax = entriesMax;
    this.#chunkSize = chunkSize;
  }

  add(node: TreeEntry): boolean {
    if (this.#ended) return false;
    if (!node.path.startsWith('/') || node.path === '/') throw new Error('state index: a node outside the tree');
    const parent = folderOf(node.path);
    let at = this.#stack.length - 1;
    while (at >= 0 && this.#stack[at]!.path !== parent) at--;
    if (at < 0) throw new Error('state index: a node out of order');
    while (this.#stack.length > at + 1) this.#close(this.#stack.pop()!);
    this.#entries++;
    if (this.#entries > this.#entriesMax) {
      this.#ended = true;
      this.#stack.length = 0;
      this.#index.tooBig(this.#state);
      return false;
    }
    const open = this.#stack.at(-1)!;
    open.pending.push([node.name, node.type, node.size, node.mtime]);
    open.count++;
    if (open.pending.length >= this.#chunkSize) this.#flush(open);
    if (node.type === 'dir') this.#stack.push({ path: node.path, pending: [], chunks: [], count: 0 });
    return true;
  }

  finish(): void {
    if (this.#ended) return;
    this.#ended = true;
    while (this.#stack.length > 0) this.#close(this.#stack.pop()!);
    this.#index.finishState(this.#state, this.#bytes);
  }

  abandon(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#stack.length = 0;
    this.#remove();
  }

  #flush(open: OpenFolder): void {
    const raw = Buffer.from(JSON.stringify(open.pending), 'utf8');
    const deflated = zlib.deflateRawSync(raw);
    const chunk: Chunk = deflated.length < raw.length ? { packed: true, data: deflated } : { packed: false, data: raw };
    open.chunks.push(chunk);
    this.#bytes += chunk.data.length + Buffer.byteLength(open.path);
    open.pending = [];
  }

  #close(open: OpenFolder): void {
    if (open.pending.length > 0) this.#flush(open);
    this.#state.folders.set(open.path, { entries: open.count, chunks: open.chunks });
    this.#bytes += Buffer.byteLength(open.path) + 16;
  }
}
