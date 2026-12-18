import { escapeInclude, type EntryType, type RepoAccess } from '../../server/src/restic/client.ts';
import type { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { BROWSE_ENTRIES_MAX, RESTORE_PATHS_MAX, WALK_PARENTS_MAX } from '../../server/src/restore/caps.ts';
import { joinTree, relPathOf } from '../../server/src/restore/paths.ts';
import type { NarrowSkip, RestoreJobDeps } from '../../server/src/restore/restore-job.ts';
import { badName, foldedKey } from '../../server/src/restore/windows-names.ts';
import { INCLUDE_CHARS_MAX_WIN32, NARROW_ENTRIES_MAX } from './caps.ts';

// Names in a state that the PC cannot hold, found before restic writes anything (Spec 3.5, Risiko 12). restic on
// Windows writes the second of two names that differ only in case into the first (P-b2), and writes a name Windows
// does not allow as an empty file with the content in a hidden NTFS stream (P-b4); so the program leaves such names
// out and says so. Of two names that fall together, the later in restic's order (by the bytes of the name) falls out,
// whatever order restic answers in.

type Narrow = NonNullable<RestoreJobDeps['narrow']>;
type Answer = Awaited<ReturnType<Narrow>>;

export { badName, foldedKey, pcFolderName } from '../../server/src/restore/windows-names.ts';

/** Zeichen der Argumente `--include=<escapeInclude(p)>` (bzw. `--exclude=`) zusammen (F2). */
export function includeChars(paths: readonly string[], flag: 'include' | 'exclude'): number {
  let chars = 0;
  for (const p of paths) chars += `--${flag}=${escapeInclude(p)}`.length;
  return chars;
}

/** An entry of the state, relative to its folder ('/Bilder/a.jpg'); `type` null when the state did not say. */
interface Entry {
  path: string;
  type: EntryType | null;
}

/** Who holds a folded path first: an entry, or (implicit) a folder on the way to a chosen path. */
interface Claim {
  real: string;
  dir: boolean;
  implicit: boolean;
}

function partsOf(rel: string): string[] {
  return rel.slice(1).split('/');
}

function parentOf(rel: string): string {
  const cut = rel.lastIndexOf('/');
  return cut === 0 ? '/' : rel.slice(0, cut);
}

function childOf(parent: string, name: string): string {
  return parent === '/' ? `/${name}` : `${parent}/${name}`;
}

/** Whether `rel` lies strictly below `folder`. */
function below(rel: string, folder: string): boolean {
  return rel.startsWith(`${folder}/`);
}

/**
 * In restic's order: folder by folder, each name by its bytes (Go compares strings by their UTF-8 bytes), a folder
 * before what it holds. The parts joined with NUL, which no name holds and which comes before every other byte.
 */
function inTreeOrder<T>(items: Iterable<T>, pathOf: (item: T) => string): T[] {
  const keyed = [...items].map((item) => ({ item, key: Buffer.from(partsOf(pathOf(item)).join('\0'), 'utf8') }));
  keyed.sort((a, b) => Buffer.compare(a.key, b.key));
  return keyed.map(({ item }) => item);
}

function skipType(type: EntryType | null): Pick<NarrowSkip, 'type'> {
  if (type === null) return {};
  return { type: type === 'dir' ? 'dir' : 'file' };
}

/**
 * The hits among `entries` (F4, F15), in restic's order: an entry whose own name Windows does not take (`name`), or one
 * whose folded whole path an earlier entry holds (`case`). What lies below a hit is not looked at. Two folders on the
 * way to chosen paths may fall together (what they hold lands in one folder); an entry may not fall together with
 * another entry, nor a file with such a folder.
 */
function findHits(entries: Iterable<Entry>, platform: NodeJS.Platform): Map<string, NarrowSkip> {
  const hits = new Map<string, NarrowSkip>();
  const claims = new Map<string, Claim>();
  const fold = (part: string): string => foldedKey(part, platform) ?? part;
  for (const entry of inTreeOrder(entries, (e) => e.path)) {
    const parts = partsOf(entry.path);
    const reals: string[] = [];
    const foldeds: string[] = [];
    let real = '';
    let folded = '';
    for (const part of parts) {
      real += `/${part}`;
      folded += `/${fold(part)}`;
      reals.push(real);
      foldeds.push(folded);
    }
    const last = parts.length - 1;
    if (reals.slice(0, last).some((up) => hits.has(up))) continue;
    if (badName(parts[last]!, platform)) {
      hits.set(entry.path, { path: entry.path, why: 'name', ...skipType(entry.type) });
      continue;
    }
    const isDir = entry.type === 'dir';
    let clash = false;
    for (let i = 0; i < last && !clash; i++) {
      const claim = claims.get(foldeds[i]!);
      clash = claim !== undefined && claim.real !== reals[i] && !claim.dir;
    }
    const own = claims.get(folded);
    if (!clash && own !== undefined && own.real !== entry.path) clash = !own.implicit || !isDir;
    if (clash) {
      hits.set(entry.path, { path: entry.path, why: 'case' });
      continue;
    }
    for (let i = 0; i < last; i++) {
      if (!claims.has(foldeds[i]!)) claims.set(foldeds[i]!, { real: reals[i]!, dir: true, implicit: true });
    }
    if (own === undefined || own.real === entry.path) claims.set(folded, { real: entry.path, dir: isDir, implicit: false });
  }
  return hits;
}

/** The paths of one restic call, counted as they are added and taken away (F2). */
class PathSet {
  readonly #paths = new Set<string>();
  readonly #platform: NodeJS.Platform;
  #chars = 0;

  constructor(platform: NodeJS.Platform) {
    this.#platform = platform;
  }

  has(p: string): boolean {
    return this.#paths.has(p);
  }

  add(p: string): void {
    if (this.#paths.has(p)) return;
    this.#paths.add(p);
    this.#chars += includeChars([p], 'include');
  }

  delete(p: string): void {
    if (!this.#paths.delete(p)) return;
    this.#chars -= includeChars([p], 'include');
  }

  /** More than one restore takes, or (Windows) more than its command line holds. */
  tooMany(): boolean {
    return this.#paths.size > RESTORE_PATHS_MAX || (this.#platform === 'win32' && this.#chars > INCLUDE_CHARS_MAX_WIN32);
  }

  values(): string[] {
    return [...this.#paths];
  }
}

class Narrowing {
  readonly #restic: Pick<ReadOnlyRestic, 'listDir' | 'walkTree'>;
  readonly #repo: RepoAccess;
  readonly #stateId: string;
  readonly #treeRoot: string;
  readonly #platform: NodeJS.Platform;
  readonly #signal: AbortSignal;
  readonly #entriesMax: number;
  /** The entries of the walks this narrowing holds, together. */
  #held = 0;

  constructor(
    restic: Pick<ReadOnlyRestic, 'listDir' | 'walkTree'>, repo: RepoAccess, stateId: string, treeRoot: string,
    platform: NodeJS.Platform, signal: AbortSignal, entriesMax: number,
  ) {
    this.#restic = restic;
    this.#repo = repo;
    this.#stateId = stateId;
    this.#treeRoot = treeRoot;
    this.#platform = platform;
    this.#signal = signal;
    this.#entriesMax = entriesMax;
  }

  /**
   * Every entry below `rel` (the whole folder for '/'), relative to the folder. null when the entries held would exceed
   * `entriesMax`: restic is ended at the first entry above it, and what this walk found is dropped (M1: memory, a
   * blocked server, a crash of Node with a few million entries).
   */
  async #walk(rel: string): Promise<Entry[] | null> {
    const prefix = rel === '/' ? '' : rel;
    const found: Entry[] = [];
    let over = false;
    await this.#restic.walkTree(this.#repo, this.#stateId, joinTree(this.#treeRoot, rel), (entry) => {
      if (this.#held + found.length >= this.#entriesMax) {
        over = true;
        return false;
      }
      found.push({ path: `${prefix}${entry.path}`, type: entry.type });
      return true;
    }, this.#signal);
    if (over) return null;
    this.#held += found.length;
    return found;
  }

  /**
   * "Alles" (F9 B): one walk; every hit as a path to leave out, nothing expanded. Too many to leave out: nothing at all,
   * named by the first hit. More entries than it can hold: nothing at all (`too_large`).
   */
  async whole(): Promise<Answer> {
    const entries = await this.#walk('/');
    if (entries === null) return { paths: 'nothing', excludes: [], skipped: [{ path: '/', why: 'too_large' }] };
    const skipped = [...findHits(entries, this.#platform).values()];
    if (skipped.length === 0) return { paths: [], excludes: [], skipped: [] };
    // A name with \ cannot be named to restic on Windows: it reads `--exclude=/a\b` as /a/b and would leave out that
    // entry instead (tried on 01.12.2026). restic does not write such a name there anyway ("invalid child node name").
    const excludes = skipped.map((skip) => skip.path)
      .filter((p) => !(this.#platform === 'win32' && p.slice(p.lastIndexOf('/') + 1).includes('\\')));
    if (excludes.length > RESTORE_PATHS_MAX
      || (this.#platform === 'win32' && includeChars(excludes, 'exclude') > INCLUDE_CHARS_MAX_WIN32)) {
      return { paths: 'nothing', excludes: [], skipped: [{ path: '/', why: 'too_many', first: skipped[0]!.path }] };
    }
    return { paths: [], excludes, skipped };
  }

  /** Chosen paths (F4, F10): each kept, expanded around its hits (only --include, P-b3), or left out. */
  async chosen(request: readonly string[]): Promise<Answer> {
    const skips = new Map<string, NarrowSkip>();
    const picks = inTreeOrder(new Set(request), (p) => p);
    // (a) A part of the way Windows does not take: the pick falls out; its kind comes from (c).
    const named = new Set(picks.filter((p) => partsOf(p).some((part) => badName(part, this.#platform))));

    // (c) The kinds of the picks: one listing per different parent folder; above WALK_PARENTS_MAX of them one walk of
    // the whole state that keeps only the picks' kinds (as the app's preview, restore/preview.ts).
    const types = new Map<string, EntryType>();
    const cutShort = new Set<string>();
    const wanted = new Set(picks);
    const parents = inTreeOrder(new Set(picks.map(parentOf)), (p) => p);
    if (parents.length > WALK_PARENTS_MAX) {
      await this.#restic.walkTree(this.#repo, this.#stateId, joinTree(this.#treeRoot, '/'), (entry) => {
        if (wanted.has(entry.path)) types.set(entry.path, entry.type);
        return types.size < wanted.size;
      }, this.#signal);
    } else {
      for (const parent of parents) {
        const listing = await this.#restic.listDir(
          this.#repo, this.#stateId, joinTree(this.#treeRoot, parent), BROWSE_ENTRIES_MAX, this.#signal,
        );
        for (const entry of listing.entries) {
          const rel = childOf(parent, entry.name);
          if (wanted.has(rel)) types.set(rel, entry.type);
        }
        if (listing.truncated) cutShort.add(parent);
      }
    }
    for (const p of named) skips.set(p, { path: p, why: 'name', ...skipType(types.get(p) ?? null) });

    // (d) A walk only for chosen folders (and for a pick a cut-short listing did not show), none for one below another.
    // A folder whose walk would hold more than entriesMax falls out (`too_large`), and the picks below it with it.
    const rest = picks.filter((p) => !named.has(p));
    const walked: string[] = [];
    const tooLarge: string[] = [];
    const found = new Map<string, Entry[]>();
    for (const p of rest) {
      const type = types.get(p);
      const folder = type === 'dir' || (type === undefined && cutShort.has(parentOf(p)));
      if (!folder || walked.some((w) => below(p, w)) || tooLarge.some((w) => below(p, w))) continue;
      const inside = await this.#walk(p);
      if (inside === null) tooLarge.push(p);
      else {
        walked.push(p);
        found.set(p, inside);
      }
    }
    const outLarge = (p: string): boolean => tooLarge.some((w) => p === w || below(p, w));
    for (const p of tooLarge) skips.set(p, { path: p, why: 'too_large' });
    const remaining = rest.filter((p) => !outLarge(p));
    const entries = new Map<string, Entry>(remaining.map((p) => [p, { path: p, type: types.get(p) ?? null }]));
    for (const inside of found.values()) for (const entry of inside) entries.set(entry.path, entry);
    found.clear();
    const hits = findHits(entries.values(), this.#platform);

    // (e) What remains, in restic's order. A pick below another one comes with it (and falls out with it).
    const tops: string[] = [];
    for (const p of remaining) {
      let hitAt: string | null = null;
      for (let up = p; hitAt === null; up = parentOf(up)) {
        if (hits.has(up)) hitAt = up;
        if (up === '/') break;
      }
      if (hitAt !== null) {
        // The pick is a hit, or lies below one (of a folder its twin comes before).
        skips.set(p, hits.get(p) ?? { path: p, why: 'case' });
        continue;
      }
      if (!tops.some((top) => below(p, top))) tops.push(p);
    }
    /** The hits below each top, in restic's order. */
    const topSet = new Set(tops);
    const inside = new Map<string, NarrowSkip[]>();
    for (const hit of hits.values()) {
      for (let up = parentOf(hit.path); up !== '/'; up = parentOf(up)) {
        if (!topSet.has(up)) continue;
        const list = inside.get(up);
        if (list === undefined) inside.set(up, [hit]);
        else list.push(hit);
        break;
      }
    }
    const children = new Map<string, Entry[]>();
    for (const entry of inTreeOrder(entries.values(), (e) => e.path)) {
      const parent = parentOf(entry.path);
      const list = children.get(parent);
      if (list === undefined) children.set(parent, [entry]);
      else list.push(entry);
    }
    /** The folders on the way to a hit. */
    const onWay = new Set<string>();
    for (const hit of hits.keys()) {
      for (let up = parentOf(hit); up !== '/' && !onWay.has(up); up = parentOf(up)) onWay.add(up);
    }
    /** A folder replaced by its entries, recursively only on the way to its hits; the hits themselves fall out. */
    const expand = (folder: string, into: string[]): void => {
      for (const child of children.get(folder) ?? []) {
        if (hits.has(child.path)) continue;
        if (onWay.has(child.path)) expand(child.path, into);
        else into.push(child.path);
      }
    };

    const kept = new PathSet(this.#platform);
    for (const top of tops) kept.add(top);
    for (const top of tops) {
      const hitsBelow = inside.get(top);
      if (hitsBelow === undefined) continue;
      const expansion: string[] = [];
      expand(top, expansion);
      // Fix-Runde 1: an entry that is no hit but that no restore takes as a path (a control character on macOS, a path
      // longer than REL_PATH_MAX; restoreJob and the client refuse it, relPathOf) cannot be listed: the top falls out.
      const listable = expansion.every((p) => relPathOf(p, { root: false }) === p);
      kept.delete(top);
      const added = listable ? expansion.filter((p) => !kept.has(p)) : [];
      for (const p of added) kept.add(p);
      if (!listable || kept.tooMany()) {
        for (const p of added) kept.delete(p);
        skips.set(top, { path: top, why: 'too_many', first: hitsBelow[0]!.path });
        continue;
      }
      for (const hit of hitsBelow) skips.set(hit.path, hit);
    }

    const skipped = inTreeOrder(skips.values(), (skip) => skip.path);
    const paths = inTreeOrder(kept.values(), (p) => p);
    return { paths: paths.length === 0 ? 'nothing' : paths, excludes: [], skipped };
  }
}

/**
 * Der `narrow` von restoreJob für den PC (P-b2 bis P-b4, P-b9): auf Linux nichts; sonst für "Alles" Ausschlüsse, für
 * gewählte Pfade die übrigen, um ihre Treffer erweitert. Speicher O(Einträge der Auswahl), höchstens `entriesMax`
 * Einträge (NARROW_ENTRIES_MAX; Tests kleiner); darüber `too_large`.
 */
export function narrowForPc(
  restic: Pick<ReadOnlyRestic, 'listDir' | 'walkTree'>, repo: RepoAccess, stateId: string, treeRoot: string,
  platform: NodeJS.Platform, entriesMax: number = NARROW_ENTRIES_MAX,
): Narrow {
  return async (paths, signal) => {
    if (platform !== 'win32' && platform !== 'darwin') return { paths: [...paths], excludes: [], skipped: [] };
    const narrowing = new Narrowing(restic, repo, stateId, treeRoot, platform, signal, entriesMax);
    return paths.length === 0 ? narrowing.whole() : narrowing.chosen(paths);
  };
}
