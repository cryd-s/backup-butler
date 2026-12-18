import type { FolderSize } from '../api-types.ts';
import type { TreeEntry } from '../restic/client.ts';

// Etappe 16 „Ordner auslassen“: how big each folder of a state is. One walk of the whole state in restic's order (depth
// first, a folder before what it holds) adds up the files in passing: a stack of the open folders, each handing its sum
// to its parent when the walk leaves it. Only folders at most `depth` levels below a root are kept, and at most
// `dirsMax` of them (levels 1 to ALWAYS_LEVEL always); deeper or left out folders count in the folders above them.

/** Folders down to this many levels below a root of the state are kept (the root is level 0). */
export const SIZE_DEPTH = 8;
/** The most folders of one state that are kept; levels 1 to ALWAYS_LEVEL get one also beyond it. */
export const SIZE_DIRS_MAX = 200_000;
/** Folders down to this level always get an entry, whatever the cap. */
const ALWAYS_LEVEL = 3;

/**
 * One kept folder: the index of its parent (-1 for a root, whose name is then its tree path), its name, the bytes and
 * the number of the files below it at any depth, and 1 when some of its folders got no entry for the cap. A parent
 * always stands before its folders.
 */
export type SizeDir = [parent: number, name: string, bytes: number, files: number, cut: 0 | 1];

/** What a folder of the state answers: as FolderSizesResponse `ready` has it. */
export interface FolderAnswer { totalBytes: number | null; entries: FolderSize[]; tooDeep: boolean }

interface Open {
  path: string;
  /** Levels below its root; null outside every root. */
  level: number | null;
  /** Its index in the kept folders; -1 when it has none. */
  at: number;
  bytes: number;
  files: number;
}

export class SizeTally {
  readonly #roots: ReadonlySet<string>;
  readonly #depth: number;
  readonly #dirsMax: number;
  readonly #dirs: SizeDir[] = [];
  readonly #stack: Open[];
  #seen = 0;

  /** `treeRoots`: the roots as paths in the tree of the state (treePathOf), the meta folder left out. */
  constructor(treeRoots: readonly string[], opts: { depth?: number; dirsMax?: number } = {}) {
    this.#roots = new Set(treeRoots);
    this.#depth = opts.depth ?? SIZE_DEPTH;
    this.#dirsMax = opts.dirsMax ?? SIZE_DIRS_MAX;
    this.#stack = [this.#open('/', null)];
  }

  /** The nodes taken so far. */
  get seen(): number {
    return this.#seen;
  }

  /** One node of the walk, its path absolute in the tree. A node whose folder is not open (restic's order broken) throws. */
  add(node: TreeEntry): void {
    if (!node.path.startsWith('/') || node.path === '/') throw new Error('sizes: a node outside the tree');
    const cut = node.path.lastIndexOf('/');
    const parent = cut === 0 ? '/' : node.path.slice(0, cut);
    while (this.#stack.length > 0 && this.#stack.at(-1)!.path !== parent) this.#close();
    const top = this.#stack.at(-1);
    if (top === undefined) throw new Error('sizes: a node out of order');
    this.#seen++;
    if (node.type === 'dir') {
      this.#stack.push(this.#open(node.path, this.#roots.has(node.path) ? null : top));
    } else if (node.type === 'file' && top.level !== null) {
      top.bytes += node.size ?? 0;
      top.files++;
    }
  }

  /** The kept folders, once the walk is through; nothing is to be added afterwards. */
  finish(): SizeDir[] {
    while (this.#stack.length > 0) this.#close();
    return this.#dirs;
  }

  /** A folder opened below `parent`; with parent null a root (or the top of the tree, when '/' is none). */
  #open(path: string, parent: Open | null): Open {
    const isRoot = this.#roots.has(path);
    const level = isRoot ? 0 : parent === null || parent.level === null ? null : parent.level + 1;
    let at = -1;
    if (isRoot) {
      at = this.#keep(-1, path);
    } else if (parent !== null && parent.at !== -1 && level !== null && level <= this.#depth) {
      if (level <= ALWAYS_LEVEL || this.#dirs.length < this.#dirsMax) at = this.#keep(parent.at, path.slice(path.lastIndexOf('/') + 1));
      else this.#dirs[parent.at]![4] = 1;
    }
    return { path, level, at, bytes: 0, files: 0 };
  }

  #keep(parent: number, name: string): number {
    this.#dirs.push([parent, name, 0, 0, 0]);
    return this.#dirs.length - 1;
  }

  /** Leaves the folder on top: its sums are kept and handed to the folder above it, when that lies in a root. */
  #close(): void {
    const done = this.#stack.pop()!;
    if (done.at !== -1) {
      const kept = this.#dirs[done.at]!;
      kept[2] = done.bytes;
      kept[3] = done.files;
    }
    const parent = this.#stack.at(-1);
    if (parent !== undefined && parent.level !== null) {
      parent.bytes += done.bytes;
      parent.files += done.files;
    }
  }
}

const collator = new Intl.Collator('de');

/** The kept folders of a state, to be asked by root and path. */
export class SizeTree {
  readonly #dirs: readonly SizeDir[];
  readonly #depth: number;
  /** The index of each folder by `${parent}\u0000${name}`. */
  readonly #byName = new Map<string, number>();
  /** The folders of each folder, by its index. */
  readonly #children = new Map<number, number[]>();

  constructor(dirs: readonly SizeDir[], depth: number) {
    this.#dirs = dirs;
    this.#depth = depth;
    dirs.forEach(([parent, name], at) => {
      this.#byName.set(`${parent}\u0000${name}`, at);
      if (parent === -1) return;
      const list = this.#children.get(parent);
      if (list === undefined) this.#children.set(parent, [at]);
      else list.push(at);
    });
  }

  /** How many folders are kept. */
  get size(): number {
    return this.#dirs.length;
  }

  /** The folder `parts` below the root at `treeRoot` (its tree path): its sum and its folders, sorted by name. */
  folder(treeRoot: string, parts: readonly string[]): FolderAnswer {
    const missing = (tooDeep: boolean): FolderAnswer => ({ totalBytes: null, entries: [], tooDeep });
    if (parts.length > this.#depth) return missing(true);
    let at = this.#byName.get(`-1\u0000${treeRoot}`);
    if (at === undefined) return missing(false);
    for (const part of parts) {
      const next = this.#byName.get(`${at}\u0000${part}`);
      // Not kept: the state does not hold it, or the cap left out the folders of its parent.
      if (next === undefined) return missing(this.#dirs[at]![4] === 1);
      at = next;
    }
    const [, , totalBytes, , cut] = this.#dirs[at]!;
    if (parts.length >= this.#depth) return { totalBytes, entries: [], tooDeep: true };
    const entries = (this.#children.get(at) ?? [])
      .map((child): FolderSize => ({ name: this.#dirs[child]![1], bytes: this.#dirs[child]![2], files: this.#dirs[child]![3] }))
      .sort((a, b) => collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { totalBytes, entries, tooDeep: cut === 1 };
  }
}

/** A tree of folders as a file holds them; null when any of them is not well-formed. */
export function sizeTreeOf(dirs: unknown, depth: number): SizeTree | null {
  if (!Array.isArray(dirs)) return null;
  for (let at = 0; at < dirs.length; at++) {
    const one: unknown = dirs[at];
    if (!Array.isArray(one) || one.length !== 5) return null;
    const [parent, name, bytes, files, cut] = one as unknown[];
    if (!Number.isSafeInteger(parent) || (parent as number) < -1 || (parent as number) >= at) return null;
    if (typeof name !== 'string' || name === '' || (parent !== -1 && name.includes('/'))) return null;
    if (!Number.isSafeInteger(bytes) || (bytes as number) < 0 || !Number.isSafeInteger(files) || (files as number) < 0) return null;
    if (cut !== 0 && cut !== 1) return null;
  }
  return new SizeTree(dirs as SizeDir[], depth);
}
