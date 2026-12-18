import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FolderSizesResponse } from '../api-types.ts';
import { META_PREFIX } from '../app-restore/service.ts';
import { isInside } from '../fs/paths.ts';
import { throughShareLink } from '../fs/share-link.ts';
import { LIMITS, limitSignal, type Limits } from '../limits.ts';
import { kindTagOf, ResticError, type ResticClient } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { STATE_INDEX_RETRY_MS } from '../restore/caps.ts';
import { StateNotFoundError, TargetUnreachableError } from '../restore/errors.ts';
import { TargetBusyError, type Lease, type ReadGate } from '../restore/gate.ts';
import type { ReaderIndex } from '../restore/indexer.ts';
import { busyReason, untilAborted } from '../restore/reader.ts';
import type { Item, ItemStore } from '../store/items.ts';
import type { PairStore } from '../store/pairs.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { compareRunOrder } from '../targets/kinds.ts';
import type { TargetService } from '../targets/service.ts';
import { SIZE_DEPTH, SIZE_DIRS_MAX, SizeTally, sizeTreeOf, type SizeDir, type SizeTree } from './tally.ts';

// Etappe 16 „Ordner auslassen“: how big each folder was in the newest stored backup of an entry (a folder entry or a
// container), for `GET /api/sizes`. The first question for a state starts ONE read of it in the background, never
// awaited: from the index of states when that holds the state complete, else one walk with restic under the place in
// the background of the target's gate, as the index's own walk takes it. One state is read at a time. What a read
// found is kept per entry in a file of its own under the cache (`<dir>/<itemId>.json`, the newest state only); the
// database and the index of states are not touched. Of an error only its kind is logged, never restic's text.

/** The layout of a file of sizes; a file of another one counts as none. */
export const SIZES_VERSION = 1;
/** How many entries a walk over the index of states takes between two looks at the event loop and the lease. */
const INDEX_SLICE = 5_000;
/**
 * How many entries' sizes are kept in memory besides their files: the dialog asks one entry, folder after folder, and a
 * state may hold SIZE_DIRS_MAX folders and more.
 */
const KEPT_MAX = 2;
const ID_FILE = /^([A-Za-z0-9-]{1,64})\.json$/;

export interface FolderSizesDeps {
  items: Pick<ItemStore, 'get' | 'list'>;
  pairs: Pick<PairStore, 'ofItem'>;
  targets: Pick<TargetStore, 'get'>;
  restic: Pick<ResticClient, 'listStates' | 'walkState'>;
  /** The gate the reads of states use: a read of sizes takes its place in the background. */
  gate: Pick<ReadGate, 'enterBackground'>;
  targetService: Pick<TargetService, 'access' | 'checkShared'>;
  /** Where the files of sizes lie (`<config>/cache/sizes`); made when the first is written. */
  dir: string;
  /**
   * Where the shares live: a container's path below a share link is also asked as written, while restic got the real
   * path of the share (resticPathOf, the folder above sharesRoot as dataRoot).
   */
  sharesRoot: string;
  /** Where the meta folders of the containers lie in memory, with the closing slash: never a root of sizes. */
  metaPrefix?: string;
  /** The real path of a path through a share link of Unraid, else null (tests); throughShareLink otherwise. */
  realOf?: (p: string) => Promise<string | null>;
  /** The index of states: a state complete there is not walked with restic. */
  index?: Pick<ReaderIndex, 'status' | 'walk'>;
  limits?: Limits;
  now?: () => number;
  log?: (line: string) => void;
  /** Tests: other caps than SIZE_DEPTH and SIZE_DIRS_MAX, another wait after a failure than STATE_INDEX_RETRY_MS. */
  depth?: number;
  dirsMax?: number;
  retryMs?: number;
}

/** What the route answers: the entry is none of the app's folders or containers, the path lies outside its roots, or the answer. */
export type SizesAsk = { kind: 'not_found' } | { kind: 'invalid_path' } | { kind: 'answer'; answer: FolderSizesResponse };

type Reason = Extract<FolderSizesResponse, { status: 'unavailable' }>['reason'];

/** The file of one entry. `paths`: the state's own paths without the meta folder, as restic names them. */
interface SizeFile {
  version: typeof SIZES_VERSION;
  targetId: string;
  stateId: string;
  stateTime: string;
  paths: string[];
  depth: number;
  dirs: SizeDir[];
}

interface Kept { targetId: string; stateId: string; stateTime: string; paths: string[]; tree: SizeTree }

interface Job { key: string; item: Item; target: Target; stateId: string; tally: SizeTally | null }

const NOT_FOUND: SizesAsk = { kind: 'not_found' };
const INVALID: SizesAsk = { kind: 'invalid_path' };
const answer = (body: FolderSizesResponse): SizesAsk => ({ kind: 'answer', answer: body });

export class FolderSizes {
  readonly #deps: FolderSizesDeps;
  readonly #limits: Limits;
  readonly #metaPrefix: string;
  readonly #retryMs: number;
  /** The sizes of the entries asked last, by item id; null: no usable file. The one used last stands last. */
  readonly #kept = new Map<string, Kept | null>();
  readonly #loading = new Map<string, Promise<Kept | null>>();
  /** The reads waiting or at work, by `${itemId}|${targetId}|${stateId}`. */
  readonly #jobs = new Map<string, Job>();
  readonly #queue: Job[] = [];
  #running: Promise<void> | null = null;
  /** The last read of a state that did not become complete: its reason and when it ended (deps.now). */
  readonly #failed = new Map<string, { reason: Reason; at: number }>();

  constructor(deps: FolderSizesDeps) {
    this.#deps = deps;
    this.#limits = deps.limits ?? LIMITS;
    this.#metaPrefix = deps.metaPrefix ?? META_PREFIX;
    this.#retryMs = deps.retryMs ?? STATE_INDEX_RETRY_MS;
  }

  /** Whether `itemId` is an entry whose sizes can be asked: a folder entry or a container of the app. */
  has(itemId: string): boolean {
    const item = this.#deps.items.get(itemId);
    return item !== null && (item.kind === 'folders' || item.kind === 'docker');
  }

  /**
   * The sizes of the folders directly in `p` (an absolute, cleaned path the route has checked) in the newest stored
   * state of the entry `itemId`. Never throws for what a read at a target does: that is `unavailable` with its reason.
   */
  async ask(itemId: string, p: string): Promise<SizesAsk> {
    const item = this.#deps.items.get(itemId);
    if (item === null || (item.kind !== 'folders' && item.kind !== 'docker')) return NOT_FOUND;
    const latest = this.#latest(item);
    const kept = latest === null ? null : await this.#keptOf(item.id);
    if (kept !== null && latest !== null && kept.targetId === latest.target.id && kept.stateId === latest.stateId) {
      const at = await this.#locate(item, kept.paths, p);
      if (at === null) return INVALID;
      return answer({ status: 'ready', stateTime: kept.stateTime, ...kept.tree.folder(treePathOf(at.root), at.parts) });
    }
    // A container's roots are known only once its state is read; until then nothing about `p` is answered.
    if (item.kind === 'folders' && !isInside(item.ref, p)) return INVALID;
    if (latest === null) return answer({ status: 'none' });

    const key = `${item.id}|${latest.target.id}|${latest.stateId}`;
    const job = this.#jobs.get(key);
    if (job !== undefined) return answer({ status: 'reading', read: job.tally?.seen ?? 0 });
    const held = this.#heldBack(key);
    if (held !== null) return answer({ status: 'unavailable', reason: held });
    const fresh: Job = { key, item, target: latest.target, stateId: latest.stateId, tally: null };
    this.#jobs.set(key, fresh);
    this.#queue.push(fresh);
    this.#pump();
    // The gate gave no place at once: said now, not at the next question.
    const refused = this.#heldBack(key);
    return answer(refused === null ? { status: 'reading', read: 0 } : { status: 'unavailable', reason: refused });
  }

  /** Removes the files of entries the app no longer has (and what a write left half done). Never throws. */
  async removeGone(): Promise<void> {
    let names: string[];
    try {
      names = await fsp.readdir(this.#deps.dir);
    } catch {
      return;
    }
    let ids: Set<string>;
    try {
      ids = new Set(this.#deps.items.list().filter((one) => one.kind === 'folders' || one.kind === 'docker').map((one) => one.id));
    } catch {
      return;
    }
    for (const name of names) {
      const id = ID_FILE.exec(name)?.[1];
      if (id !== undefined ? ids.has(id) : !name.endsWith('.tmp')) continue;
      await fsp.rm(path.join(this.#deps.dir, name), { force: true }).catch(() => {});
    }
  }

  /** Settles once no read waits or works (tests). */
  async settled(): Promise<void> {
    while (this.#running !== null) await this.#running;
  }

  /** The newest stored state of the entry over its targets; on the same time the target first in the order of the runs. */
  #latest(item: Item): { target: Target; stateId: string } | null {
    const known: { target: Target; stateId: string; at: string }[] = [];
    for (const pair of this.#deps.pairs.ofItem(item.id)) {
      if (pair.lastSnapshotId === null || pair.lastSuccessAt === null) continue;
      const target = this.#deps.targets.get(pair.targetId);
      if (target !== null) known.push({ target, stateId: pair.lastSnapshotId, at: pair.lastSuccessAt });
    }
    known.sort((a, b) => (a.at !== b.at ? (a.at < b.at ? 1 : -1) : compareRunOrder(a.target, b.target)));
    return known[0] ?? null;
  }

  /**
   * Where `p` lies in the state: the root (as the state names it) and the parts below it. A folder entry's own folder
   * as written stands for its state's path (a share link: restic got the real path); a container's path is also
   * looked up through a share link. null: none of the roots.
   */
  async #locate(item: Item, paths: readonly string[], p: string): Promise<{ root: string; parts: string[] } | null> {
    const ways: [from: string, root: string][] = paths.map((one) => [one, one]);
    if (item.kind === 'folders' && paths.length === 1) ways.unshift([item.ref, paths[0]!]);
    for (const [from, root] of ways) if (isInside(from, p)) return { root, parts: partsOf(from, p) };
    if (item.kind !== 'docker') return null;
    let real: string | null;
    try {
      const shares = path.resolve(this.#deps.sharesRoot);
      real = await (this.#deps.realOf ?? ((one: string) => throughShareLink(shares, path.dirname(shares), one)))(p);
    } catch {
      real = null;
    }
    if (real === null) return null;
    for (const root of paths) if (isInside(root, real)) return { root, parts: partsOf(root, real) };
    return null;
  }

  /** The reason of a read of `key` that failed less than retryMs ago, else null. */
  #heldBack(key: string): Reason | null {
    const failed = this.#failed.get(key);
    return failed !== undefined && this.#now() - failed.at < this.#retryMs ? failed.reason : null;
  }

  #pump(): void {
    if (this.#running !== null) return;
    const job = this.#queue.shift();
    if (job === undefined) return;
    this.#running = this.#run(job).finally(() => {
      this.#jobs.delete(job.key);
      this.#running = null;
      this.#pump();
    });
  }

  /** One read under the place in the background of the target's gate. Never rejects. */
  async #run(job: Job): Promise<void> {
    const { target, item, stateId } = job;
    const lease = this.#deps.gate.enterBackground(target.id);
    if (lease === null) {
      this.#fail(job.key, 'busy', 'target_busy');
      return;
    }
    try {
      await this.#reachable(target, lease);
      const repo = this.#deps.targetService.access(target);
      const tags = [kindTagOf(item.kind), `item-${item.id}`];
      const listed = await this.#deps.restic.listStates(repo, tags, limitSignal(this.#limits.of('countStates', target.kind), lease.signal));
      const info = listed.find((one) => one.id === stateId);
      if (info === undefined) throw new StateNotFoundError();
      const paths = info.paths.filter((one) => !one.startsWith(this.#metaPrefix));
      const depth = this.#deps.depth ?? SIZE_DEPTH;
      const tallyOf = (): SizeTally => {
        job.tally = new SizeTally(paths.map(treePathOf), { depth, dirsMax: this.#deps.dirsMax ?? SIZE_DIRS_MAX });
        return job.tally;
      };
      let tally = await this.#fromIndex(target.id, stateId, tallyOf, lease.signal);
      if (tally === null) {
        tally = tallyOf();
        const walked = tally;
        const signal = limitSignal(this.#limits.of('search', target.kind), lease.signal);
        await this.#deps.restic.walkState(repo, stateId, (node) => {
          walked.add(node);
          return true;
        }, signal);
        // A walk ended from outside (the gate, the limit) is never complete, whatever its restic answered.
        if (signal.aborted) throw new ResticError('ls', signal.reason instanceof TargetBusyError ? 'cancelled' : 'timed_out', null, '');
      }
      const data: SizeFile = {
        version: SIZES_VERSION, targetId: target.id, stateId, stateTime: info.time, paths, depth, dirs: tally.finish(),
      };
      const kept = keptOf(data);
      if (kept === null) throw new TypeError('sizes: a state with sizes out of range');
      this.#remember(item.id, kept);
      this.#failed.delete(job.key);
      await this.#write(item.id, data);
    } catch (err) {
      const [reason, kind] = await this.#reasonOf(err, target, lease);
      this.#fail(job.key, reason, kind);
    } finally {
      lease.leave();
    }
  }

  /** deps.checkShared, given up on when the lease aborts; not reachable: TargetUnreachableError. */
  async #reachable(target: Target, lease: Lease): Promise<void> {
    const health = await untilAborted(this.#deps.targetService.checkShared(target.id), lease.signal);
    if (!health.reachable) throw new TargetUnreachableError(health.timedOutAfterMs);
  }

  /**
   * The state from the index of states, when it holds it complete: walked in slices between which the event loop runs
   * and the lease is looked at. null when the index does not hold it (or lost it meanwhile): restic walks it.
   */
  async #fromIndex(targetId: string, stateId: string, tallyOf: () => SizeTally, signal: AbortSignal): Promise<SizeTally | null> {
    const { index } = this.#deps;
    if (index === undefined || index.status(targetId, stateId) !== 'complete') return null;
    const tally = tallyOf();
    try {
      let taken = 0;
      for (const entry of index.walk(targetId, stateId, '/')) {
        tally.add(entry);
        if (++taken % INDEX_SLICE === 0) {
          await new Promise((resolve) => setImmediate(resolve));
          signal.throwIfAborted();
        }
      }
    } catch {
      if (signal.aborted) throw signal.reason;
      return null;
    }
    return tally;
  }

  /** The reason the route answers, and the kind the log names (never a text of restic). */
  async #reasonOf(err: unknown, target: Target, lease: Lease): Promise<[Reason, string]> {
    if (busyReason(lease) !== null || err instanceof TargetBusyError) return ['busy', 'target_busy'];
    if (err instanceof TargetUnreachableError) return ['unreachable', err.message];
    if (err instanceof ResticError) {
      if (err.kind === 'wrong_password' || err.kind === 'repo_missing') return ['unreachable', err.kind];
      if (err.kind !== 'timed_out' && err.kind !== 'cancelled') {
        // The check before the read may be a while old: the target itself says whether it went away.
        try {
          if (!(await untilAborted(this.#deps.targetService.checkShared(target.id), lease.signal)).reachable) return ['unreachable', err.kind];
        } catch {
          return busyReason(lease) !== null ? ['busy', 'target_busy'] : ['failed', err.kind];
        }
      }
      return ['failed', err.kind];
    }
    return ['failed', err instanceof Error ? err.name : typeof err];
  }

  #fail(key: string, reason: Reason, kind: string): void {
    const now = this.#now();
    for (const [other, failed] of this.#failed) if (now - failed.at >= this.#retryMs) this.#failed.delete(other);
    this.#failed.set(key, { reason, at: now });
    this.#tell(`Größen eines Stands nicht gelesen: ${kind}`);
  }

  /** The kept sizes of an entry: from memory, else from its file (read once also when asked twice at once). */
  async #keptOf(itemId: string): Promise<Kept | null> {
    if (this.#kept.has(itemId)) {
      const kept = this.#kept.get(itemId)!;
      this.#remember(itemId, kept);
      return kept;
    }
    let loading = this.#loading.get(itemId);
    if (loading === undefined) {
      loading = this.#load(itemId).finally(() => this.#loading.delete(itemId));
      this.#loading.set(itemId, loading);
    }
    const loaded = await loading;
    // A read that ended meanwhile wins over the file read before it.
    if (!this.#kept.has(itemId)) this.#remember(itemId, loaded);
    return this.#kept.get(itemId) ?? null;
  }

  async #load(itemId: string): Promise<Kept | null> {
    try {
      return keptOf(JSON.parse(await fsp.readFile(this.#fileOf(itemId), 'utf8')));
    } catch {
      return null;
    }
  }

  #remember(itemId: string, kept: Kept | null): void {
    this.#kept.delete(itemId);
    this.#kept.set(itemId, kept);
    while (this.#kept.size > KEPT_MAX) this.#kept.delete(this.#kept.keys().next().value!);
  }

  /** Through a file beside it and a rename: a file is whole or not there. A failure is logged by its code; memory keeps the sizes. */
  async #write(itemId: string, data: SizeFile): Promise<void> {
    const file = this.#fileOf(itemId);
    const part = `${file}.tmp`;
    try {
      await fsp.mkdir(this.#deps.dir, { recursive: true });
      await fsp.writeFile(part, JSON.stringify(data));
      await fsp.rename(part, file);
    } catch (err) {
      await fsp.rm(part, { force: true }).catch(() => {});
      const code = (err as NodeJS.ErrnoException | null)?.code;
      this.#tell(`Größen eines Stands nicht behalten: ${typeof code === 'string' ? code : err instanceof Error ? err.name : typeof err}`);
    }
  }

  #fileOf(itemId: string): string {
    return path.join(this.#deps.dir, `${itemId}.json`);
  }

  #tell(line: string): void {
    try {
      this.#deps.log?.(line);
    } catch {
      // Nothing is left to tell.
    }
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }
}

/** The parts of `p` below `root`, both absolute paths of this platform. */
function partsOf(root: string, p: string): string[] {
  return path.relative(path.resolve(root), path.resolve(p)).split(path.sep).filter((part) => part !== '');
}

/** The sizes a file holds; null when it is of another version or anything in it is not well-formed. */
function keptOf(value: unknown): Kept | null {
  if (typeof value !== 'object' || value === null) return null;
  const file = value as Partial<Record<keyof SizeFile, unknown>>;
  if (file.version !== SIZES_VERSION) return null;
  const { targetId, stateId, stateTime, paths, depth } = file;
  if (typeof targetId !== 'string' || typeof stateId !== 'string' || typeof stateTime !== 'string') return null;
  if (!Array.isArray(paths) || !paths.every((one) => typeof one === 'string')) return null;
  if (!Number.isSafeInteger(depth) || (depth as number) < 0) return null;
  const tree = sizeTreeOf(file.dirs, depth as number);
  return tree === null ? null : { targetId, stateId, stateTime, paths: paths as string[], tree };
}
