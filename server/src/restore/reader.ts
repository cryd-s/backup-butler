import path from 'node:path';
import type { EntriesResponse, SearchResponse, TargetKind } from '../api-types.ts';
import { LIMITS, limitSignal, STATES_CACHE_MS, type Limits, type TargetCall } from '../limits.ts';
import { ResticError, type DirListing, type DumpCall, type RepoAccess, type ResticClient, type SnapshotInfo } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { entriesPage } from './browse.ts';
import { BrowseCache, TtlCache } from './cache.ts';
import { BROWSE_CACHE_ENTRIES, BROWSE_CACHE_FOLDERS, BROWSE_ENTRIES_MAX, STATE_INDEX_RETRY_MS, ZIP_BUFFER_MAX } from './caps.ts';
import { StateNotFoundError, StatePathNotFoundError, StateRootError, StateUnsupportedError, TargetUnreachableError } from './errors.ts';
import { TargetBusyError, type Lease, type ReadGate } from './gate.ts';
import { joinTree } from './paths.ts';
import { searchHits, searchState } from './search.ts';
import type { ReaderIndex, StateIndexWriter } from './indexer.ts';
import { windowsZip } from './windows-zip.ts';

/** How many entries a search over the index takes between two looks at the event loop and the request's signal. */
const INDEX_SEARCH_SLICE = 5_000;

// Reading the states of a target (Spec 3.3), shared by the app and the program for the PC: the lists of states, a
// folder of a state, a search, a download. Every read at a target holds a lease of its gate until its restic has ended
// (Q5), and one request holds at most one lease at a time (F-m8). Nothing here writes at a target, and nothing here
// knows the database: which states a folder shows, and under which name, the caller decides. On the disk only the
// index of states the caller may give is written (Etappe 13, B4 and B5: a cache of what restic printed).

/** What the reader needs of a target; the caller's own kind of target may carry more (the app: its Target). */
export interface ReadTarget { id: string; kind: TargetKind }

export interface StateReaderDeps<T extends ReadTarget = ReadTarget> {
  /** walkState only for the index (the app); the program's restic has none. */
  restic: Pick<ResticClient, 'listStates' | 'listDir' | 'walkTree' | 'dump' | 'dumpZip' | 'dumpTar'> & Partial<Pick<ResticClient, 'walkState'>>;
  gate: ReadGate;
  /** Der Zugang genau dieses Ziels (Regel 14). */
  access(target: T): RepoAccess;
  /** Antwortet das Ziel? Die App: checkShared; das Programm: Aufgabe 6c. Aufgegeben, wenn `signal` abbricht. Darf selbst werfen (das Programm:
   *  OtherTargetError); der Leser gibt das weiter. */
  reachable(target: T, signal: AbortSignal): Promise<{ reachable: boolean; timedOutAfterMs?: number }>;
  /**
   * Asks the target itself, whatever `reachable` still trusts (the app, Etappe 13: its reachable trusts a check for a
   * while). Called after a read failed with restic's error; without it that error stays as it is (the program).
   */
  recheck?(target: T, signal: AbortSignal): Promise<{ reachable: boolean; timedOutAfterMs?: number }>;
  limits?: Limits;
  now?: () => number;
  /** How long a list of states is kept; without it STATES_CACHE_MS (the program). The app: STATES_LIST_MS (Etappe 13, B2). */
  listsTtlMs?: number;
  /**
   * Etappe 13 (B4 to B6): the file lists of states on the disk. Folders and searches are answered from it where it
   * knows them; an unknown state is walked once in the background. Without it nothing of this happens (the program).
   */
  index?: ReaderIndex;
  /** One line per walk that did not become complete, with the kind of its error only. */
  log?: (line: string) => void;
}

export interface OpenDownload { name: string; zip: boolean; call: DumpCall; lease: Lease }

/** The names in a ZIP of a folder: restic's own (`as-is`), or names Windows can hold (`windows`, Spec E2). */
export type DownloadNames = 'as-is' | 'windows';

/** The reason when the gate ended the lease (close(), F-m10): the read is answered as target_busy. */
export function busyReason(lease: Lease): TargetBusyError | null {
  return lease.signal.aborted && lease.signal.reason instanceof TargetBusyError ? lease.signal.reason : null;
}

/**
 * Settles with `work`, or rejects with `signal.reason` as soon as it aborts; no listener stays on `signal`. A `work`
 * given up on may still fail: that rejection is handled here (left alone, it would end the process).
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const giveUp = (): void => reject(signal.reason);
    signal.addEventListener('abort', giveUp, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', giveUp);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', giveUp);
        reject(err);
      },
    );
  });
}

/** Der Stand aus der Liste: StateNotFoundError; mehr als ein Pfad: StateUnsupportedError. */
export function stateOf(list: readonly SnapshotInfo[], stateId: string): SnapshotInfo & { treeRoot: string } {
  const info = list.find((state) => state.id === stateId);
  if (info === undefined) throw new StateNotFoundError();
  if (info.paths.length !== 1) throw new StateUnsupportedError();
  return { ...info, treeRoot: treePathOf(info.paths[0]!) };
}

/**
 * The top of one saved path of a state with several (a container, Design 10): the tree of `root` lies at its full path.
 * `root` must be one of the paths of the state, else StateRootError (a StateUnsupportedError).
 */
export function stateRootOf(state: SnapshotInfo, root: string): { treeRoot: string } {
  if (!state.paths.includes(root)) throw new StateRootError();
  return { treeRoot: treePathOf(root) };
}

export class StateReader<T extends ReadTarget = ReadTarget> {
  private readonly deps: StateReaderDeps<T>;
  private readonly limits: Limits;
  /** The lists of states by `${targetId}|${key}`, as `shown` made them. */
  private readonly stateLists: TtlCache<string, SnapshotInfo[]>;
  private readonly browse = new BrowseCache({ folders: BROWSE_CACHE_FOLDERS, entries: BROWSE_CACHE_ENTRIES });
  /** Counts the calls of dropLists: a list read before one is not kept after it. */
  private generation = 0;
  /** The states being walked into the index, by `${targetId}\u0000${stateId}`. */
  private readonly walking = new Set<string>();
  /** When a walk of each state was last begun (deps.now); one that did not become complete waits STATE_INDEX_RETRY_MS. */
  private readonly tried = new Map<string, number>();

  constructor(deps: StateReaderDeps<T>) {
    this.deps = deps;
    this.limits = deps.limits ?? LIMITS;
    this.stateLists = new TtlCache(deps.listsTtlMs ?? STATES_CACHE_MS, deps.now ?? Date.now);
  }

  /**
   * Eine Liste am Tor unter countStates (F-m9); ohne `fresh` aus dem Zwischenspeicher `${target.id}|${key}`
   * (listsTtlMs), so wie `shown` sie macht. Gelesen wird listStates(tags), behalten nur Stände mit allen `tags`.
   * `fresh` liest neu, füllt den Zwischenspeicher (unless dropLists was called meanwhile) und antwortet ungefiltert
   * (F4 aus 3a). A kept list is answered before the gate (Etappe 13, B3): no place, no wait, also while it is closed.
   */
  async list(
    target: T, key: string, read: { tags: string[]; shown(states: SnapshotInfo[]): SnapshotInfo[] },
    opts: { fresh: boolean; signal?: AbortSignal },
  ): Promise<SnapshotInfo[]> {
    if (!opts.fresh) {
      const kept = this.stateLists.get(`${target.id}|${key}`);
      if (kept !== undefined) return kept;
    }
    return this.atGate(target, opts.signal, (lease) => this.listUnder(lease, target, key, read, opts.fresh));
  }

  /**
   * Several lists, each as list() reads and keeps it, under ONE lease and in the order of `reads`. A request that needs
   * them all holds its one place (F-m8) until the last is read: a gate that closes meanwhile waits for the request as a
   * whole, instead of turning it away between two lists. When every list is kept (and none is asked `fresh`), no place
   * is taken (B3).
   */
  async lists(
    target: T, reads: readonly { key: string; tags: string[]; shown(states: SnapshotInfo[]): SnapshotInfo[] }[],
    opts: { fresh: boolean; signal?: AbortSignal },
  ): Promise<SnapshotInfo[][]> {
    if (!opts.fresh) {
      const kept = reads.map((read) => this.stateLists.get(`${target.id}|${read.key}`));
      if (kept.every((list) => list !== undefined)) return kept as SnapshotInfo[][];
    }
    return this.atGate(target, opts.signal, async (lease) => {
      const lists: SnapshotInfo[][] = [];
      for (const read of reads) lists.push(await this.listUnder(lease, target, read.key, read, opts.fresh));
      return lists;
    });
  }

  /** One list under a lease the caller holds: from the cache without `fresh`, else read under countStates and kept. */
  private async listUnder(
    lease: Lease, target: T, key: string, read: { tags: string[]; shown(states: SnapshotInfo[]): SnapshotInfo[] }, fresh: boolean,
  ): Promise<SnapshotInfo[]> {
    const cacheKey = `${target.id}|${key}`;
    const { tags } = read;
    if (!fresh) {
      const cached = this.stateLists.get(cacheKey);
      if (cached !== undefined) return cached;
    }
    const generation = this.generation;
    const states = await this.call(target, lease, 'countStates', async (repo, signal) =>
      (await this.deps.restic.listStates(repo, tags, signal)).filter((state) => tags.every((tag) => state.tags.includes(tag))));
    const list = read.shown(states);
    if (generation === this.generation) this.stateLists.set(cacheKey, list);
    // A copy for the caller of a fresh list: the cache keeps its own list.
    return fresh ? [...states] : list;
  }

  /** The list under `${targetId}|${key}` from the cache, as `shown` made it; undefined where none is kept. */
  cached(targetId: string, key: string): SnapshotInfo[] | undefined {
    return this.stateLists.get(`${targetId}|${key}`);
  }

  /** Leert den Zwischenspeicher der Listen; eine vorher begonnene Liste wird danach nicht behalten. */
  dropLists(): void {
    this.generation++;
    this.stateLists.clear();
  }

  /** `rel` was checked by the caller (relPathOf with root). StatePathNotFoundError for a path that is no folder in the state. */
  async entries(target: T, stateId: string, treeRoot: string, rel: string, offset: number, signal?: AbortSignal): Promise<EntriesResponse> {
    const listing = await this.listing(target, stateId, joinTree(treeRoot, rel), signal);
    if (!listing.found) throw new StatePathNotFoundError();
    return entriesPage(listing, rel, offset);
  }

  /**
   * `normalizedQuery` as normalizeQuery made it. A state complete in the index is searched there, without the gate and
   * without restic, with exactly searchState's answer (Etappe 13, B6); otherwise at the gate as before, and the walk of
   * the state is started.
   */
  async search(target: T, stateId: string, treeRoot: string, normalizedQuery: string, signal?: AbortSignal): Promise<SearchResponse> {
    const { index } = this.deps;
    if (index !== undefined && index.status(target.id, stateId) === 'complete') {
      const answer = await this.searchIndex(index, target.id, stateId, treeRoot, normalizedQuery, signal);
      if (answer !== null) return answer;
    }
    this.startWalk(target, stateId);
    return this.atGate(target, signal, (lease) =>
      this.call(target, lease, 'search', (repo, signal) => searchState(this.deps.restic, repo, stateId, treeRoot, normalizedQuery, signal)));
  }

  /**
   * The search over the index, in slices between which the event loop runs and the request's signal is looked at.
   * null when the index lost the state meanwhile (or failed): the caller asks restic.
   */
  private async searchIndex(
    index: ReaderIndex, targetId: string, stateId: string, treeRoot: string, query: string, signal?: AbortSignal,
  ): Promise<SearchResponse | null> {
    const hits = searchHits(query);
    try {
      let taken = 0;
      for (const entry of index.walk(targetId, stateId, treeRoot)) {
        if (!hits.take(entry)) break;
        if (++taken % INDEX_SEARCH_SLICE === 0) {
          await new Promise((resolve) => setImmediate(resolve));
          signal?.throwIfAborted();
        }
      }
    } catch (err) {
      if (signal?.aborted === true) throw signal.reason;
      return null;
    }
    return hits.answer();
  }

  /**
   * Whether a path the state is known to hold (one of its saved paths) is a folder: 'dir' where restic lists it as one,
   * else 'file'. The listing stays in the cache of folders, as the browsing below it will want it.
   */
  async typeAt(target: T, stateId: string, treePath: string, signal?: AbortSignal): Promise<'dir' | 'file'> {
    return (await this.listing(target, stateId, treePath, signal)).found ? 'dir' : 'file';
  }

  /**
   * Art aus dem Elternordner (Wurzel '/' ist ein Ordner), dann dump bzw. dumpZip mit limits.downloadSilenceMs, am Tor.
   * Die Leihe gibt der Aufrufer frei, wenn call.done sich erledigt hat. Fehlt der Eintrag: StatePathNotFoundError.
   * A folder is a ZIP with the folder's name inside (`Verträge/…`); the root too, named `rootName` (`Dokumente/…`).
   * Anything else that is no folder goes to dump. A folder with `names` 'windows' is windowsZip(dumpTar(…)) with the
   * same treeRoot/relative as dumpZip would get, and the same name; a file is the same for every `names`.
   */
  async openDownload(
    target: T, stateId: string, treeRoot: string, rel: string, rootName: string, signal: AbortSignal, names: DownloadNames = 'as-is',
    rootKind: 'dir' | 'file' = 'dir',
  ): Promise<OpenDownload> {
    let zip = true;
    let name = rootName;
    if (rel === '/' && rootKind === 'file') {
      // A container's saved path that is one file: the root itself is downloaded, as any other file.
      zip = false;
      name = path.posix.basename(treeRoot);
    } else if (rel !== '/') {
      const cut = rel.lastIndexOf('/');
      name = rel.slice(cut + 1);
      const listing = await this.listing(target, stateId, joinTree(treeRoot, cut === 0 ? '/' : rel.slice(0, cut)));
      const entry = listing.found ? listing.entries.find((one) => one.name === name) : undefined;
      if (entry === undefined) throw new StatePathNotFoundError();
      zip = entry.type === 'dir';
    }
    // The ZIP of the root comes from the folder above it, so that it holds the folder by its name as any other.
    const root = path.posix.dirname(treeRoot);
    if (zip && rel === '/' && root === treeRoot) throw new StateUnsupportedError();

    // Both leases above are left: only now this request takes its one for the download (F-m8).
    const lease = await this.deps.gate.enter(target.id, signal);
    try {
      await this.reachable(target, lease);
      const repo = this.deps.access(target);
      const silence = this.limits.downloadSilenceMs;
      if (!zip) return { name, zip, call: this.deps.restic.dump(repo, stateId, joinTree(treeRoot, rel), silence, lease.signal), lease };
      const [zipRoot, zipRel] = rel === '/' ? [root, `/${path.posix.basename(treeRoot)}`] : [treeRoot, rel];
      const call = names === 'windows'
        ? windowsZip(this.deps.restic.dumpTar(repo, stateId, zipRoot, zipRel, silence, lease.signal), { writer: { bufferMax: ZIP_BUFFER_MAX } })
        : this.deps.restic.dumpZip(repo, stateId, zipRoot, zipRel, silence, lease.signal);
      return { name: `${name}.zip`, zip, call, lease };
    } catch (err) {
      lease.leave();
      throw busyReason(lease) ?? err;
    }
  }

  /**
   * A place at the gate of `target` (TargetBusyError when closed or full), `work` with the lease, and the lease left
   * in every case. An error after the gate aborted the lease is that TargetBusyError (F-m10), never restic's cancel.
   * restic's own error of a target that no longer answers is TargetUnreachableError (goneOr).
   */
  async atGate<R>(target: T, signal: AbortSignal | undefined, work: (lease: Lease) => Promise<R>): Promise<R> {
    const lease = await this.deps.gate.enter(target.id, signal);
    try {
      return await work(lease);
    } catch (err) {
      throw busyReason(lease) ?? (await this.goneOr(target, lease, err));
    } finally {
      lease.leave();
    }
  }

  /**
   * `err` of a read at `target`, or TargetUnreachableError when it is restic's error and the target itself, asked now
   * (deps.recheck), does not answer: the app trusts a check of the target for a while (B1), and a target that went
   * away in that while must not look like an error of the app. A limit that struck and an ended read stay what they
   * are. Never throws.
   */
  private async goneOr(target: T, lease: Lease, err: unknown): Promise<unknown> {
    const { recheck } = this.deps;
    if (recheck === undefined || !(err instanceof ResticError) || err.kind === 'timed_out' || err.kind === 'cancelled') return err;
    try {
      const health = await untilAborted(recheck(target, lease.signal), lease.signal);
      return health.reachable ? err : new TargetUnreachableError(health.timedOutAfterMs);
    } catch {
      return busyReason(lease) ?? err;
    }
  }

  /** deps.reachable, given up on when the lease aborts; not reachable: TargetUnreachableError (F7). */
  async reachable(target: T, lease: Lease): Promise<void> {
    const health = await untilAborted(this.deps.reachable(target, lease.signal), lease.signal);
    if (!health.reachable) throw new TargetUnreachableError(health.timedOutAfterMs);
  }

  /** reachable, then `run` in the access of the request's target (Regel 14) under the limit of `call` and the lease. */
  async call<R>(target: T, lease: Lease, call: TargetCall, run: (repo: RepoAccess, signal: AbortSignal) => Promise<R>): Promise<R> {
    await this.reachable(target, lease);
    const signal = limitSignal(this.limits.of(call, target.kind), lease.signal);
    return run(this.deps.access(target), signal);
  }

  /**
   * One folder of a state, from the cache of folders, then the index, or read at the gate under listDir. Only found
   * folders are kept. What is kept or in the index is answered before the gate (Etappe 13, B3); a folder of a state the
   * index does not know starts the walk of that state (B5) beside the direct read.
   */
  private async listing(target: T, stateId: string, treePath: string, signal?: AbortSignal): Promise<DirListing> {
    const key = `${target.id}\u0000${stateId}\u0000${treePath}`;
    const known = this.known(target.id, stateId, treePath, key);
    if (known !== undefined) return known;
    this.startWalk(target, stateId);
    return this.atGate(target, signal, async (lease) => {
      // Another request may have read it while this one waited for its place, or the walk may have left it.
      const cached = this.known(target.id, stateId, treePath, key);
      if (cached !== undefined) return cached;
      const listing = await this.call(
        target, lease, 'listDir', (repo, signal) => this.deps.restic.listDir(repo, stateId, treePath, BROWSE_ENTRIES_MAX, signal),
      );
      if (listing.found) this.browse.set(key, listing);
      return listing;
    });
  }

  /** A folder from the cache of folders, else from the index (a found one is kept in the cache too); undefined: unknown. */
  private known(targetId: string, stateId: string, treePath: string, key: string): DirListing | undefined {
    const kept = this.browse.get(key);
    if (kept !== undefined) return kept;
    const indexed = this.deps.index?.lookup(targetId, stateId, treePath, BROWSE_ENTRIES_MAX) ?? null;
    if (indexed === null) return undefined;
    if (indexed.found) this.browse.set(key, indexed);
    return indexed;
  }

  /**
   * Starts the walk of a whole state into the index, not awaited (B5). Nothing happens without an index, for a state
   * complete, too big or being walked, for one tried within STATE_INDEX_RETRY_MS, or when the gate gives no place in the
   * background. No error of a walk reaches a request; one line with its kind is logged.
   */
  private startWalk(target: T, stateId: string): void {
    const { index } = this.deps;
    if (index === undefined || this.deps.restic.walkState === undefined) return;
    const key = `${target.id}\u0000${stateId}`;
    if (this.walking.has(key)) return;
    const now = this.now();
    const tried = this.tried.get(key);
    if (tried !== undefined && now - tried < STATE_INDEX_RETRY_MS) return;
    if (index.status(target.id, stateId) !== null) return;
    const lease = this.deps.gate.enterBackground(target.id);
    if (lease === null) return;
    const writer = index.begin(target.id, stateId);
    if (writer === null) {
      lease.leave();
      return;
    }
    for (const [other, at] of this.tried) if (now - at >= STATE_INDEX_RETRY_MS) this.tried.delete(other);
    this.tried.set(key, now);
    this.walking.add(key);
    void this.walk(target, stateId, writer, lease).finally(() => this.walking.delete(key));
  }

  /** Under the lease in the background: reachable, then walkState under the limit of 'search' into the writer. Never rejects. */
  private async walk(target: T, stateId: string, writer: StateIndexWriter, lease: Lease): Promise<void> {
    let finished = false;
    try {
      await this.reachable(target, lease);
      const signal = limitSignal(this.limits.of('search', target.kind), lease.signal);
      const { stopped } = await this.deps.restic.walkState!(this.deps.access(target), stateId, (node) => writer.add(node), signal);
      // Stopped: the writer said so (too big, or the index or the state went); it has done what is to be done.
      if (!stopped) {
        // A list written as complete stays for good: a walk ended from outside (the gate, the limit) is never complete,
        // whatever its restic answered.
        if (signal.aborted) throw new ResticError('ls', 'cancelled', null, '');
        writer.finish();
      }
      finished = true;
    } catch (err) {
      try {
        this.deps.log?.(`Liste der Dateien eines Stands nicht gelesen: ${kindOf(err)}`);
      } catch {
        // Nothing is left to tell.
      }
    } finally {
      if (!finished) {
        try {
          writer.abandon();
        } catch {
          // The index turns itself off on its own errors.
        }
      }
      lease.leave();
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

/** The kind of an error of a walk, never its text: restic's kind, else the error's name. */
function kindOf(err: unknown): string {
  if (err instanceof ResticError) return err.kind;
  return err instanceof Error ? err.name : typeof err;
}
