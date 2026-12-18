import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileCall } from '../fs/bounded.ts';
import { containerPathToBackUp } from '../docker/paths.ts';
import { folderToBackUp, isInside, markedFolder, PathError, realFolderInside, resolveInside } from '../fs/paths.ts';
import { shareLinkAt, sharesRootOf, throughShareLink } from '../fs/share-link.ts';
import { SKIP_UNDER_MNT } from '../vm/real-place.ts';

// Where a restore may write, and where "Neuer Ordner" may make a folder: the old place of a folder, or a folder of
// the owner's choice in which the restore makes a new one. Only reads; nothing here writes.

export type DestinationErrorCode =
  | 'folder_not_here' | 'folder_in_target' | 'target_not_on_disk' | 'path_not_found' | 'path_not_allowed'
  | 'restore_place_not_allowed';

/** The message is the code: never the path. */
export class DestinationError extends Error {
  readonly code: DestinationErrorCode;

  constructor(code: DestinationErrorCode) {
    super(code);
    this.name = 'DestinationError';
    this.code = code;
  }
}

/**
 * File systems that are no disk: tmpfs and ramfs live in memory (on Unraid
 * expected for /mnt itself and for /mnt/disks, /mnt/remotes and /mnt/addons
 * while nothing is mounted there; the acceptance checks it), the overlay is
 * the container's own layer inside the Docker image file.
 */
const NOT_ON_DISK: ReadonlySet<number> = new Set([0x01021994, 0x858458f6, 0x794c7630]);

/**
 * Whether `realDir` lies in memory or in the container's layer. Only a file system that says so counts; one that
 * cannot be asked does not, nor any when `fileSystemType` is left out (the demo, most tests).
 */
export async function notOnDisk(fileSystemType: ((dir: string) => Promise<number>) | undefined, realDir: string): Promise<boolean> {
  if (fileSystemType === undefined) return false;
  try {
    return NOT_ON_DISK.has(await fileSystemType(realDir));
  } catch {
    return false;
  }
}

/**
 * How many levels below the data root a new folder's parent lies at least.
 * On Unraid a folder made in /mnt itself is in memory, and one made directly
 * in /mnt/user, /mnt/disk1 or a pool is a new share.
 */
const PARENT_DEPTH_MIN = 2;

/** How many folders `dir` lies below `root`, which holds it. */
function depthBelow(root: string, dir: string): number {
  const relative = path.relative(path.resolve(root), path.resolve(dir));
  return relative === '' ? 0 : relative.split(path.sep).length;
}

/**
 * Regel von „Neuer Ordner" für den Elternordner (bisher TargetService.parentForFolder): unter dataRoot, mindestens zwei
 * Ebenen tief (geschrieben und echt), nicht markiert, nicht in Speicher oder Schicht des Containers. Gibt den
 * bereinigten Pfad. Wirft DestinationError mit den bisherigen Codes.
 * In this order: an existing folder inside the root, on the given and on the real path (`path_not_allowed`,
 * `path_not_found`); less than two levels deep (`folder_not_here`); marked or in a marked folder (`folder_in_target`);
 * in memory or in the container's layer (`target_not_on_disk`). Only reads.
 */
export async function restoreDestination(
  dataRoot: string, parent: string, opts: { fileSystemType?: (dir: string) => Promise<number> },
): Promise<string> {
  return (await checkedParent(dataRoot, parent, opts)).checked;
}

/**
 * The rule of restoreDestination; gives the cleaned path as written and the real path that was checked. The real
 * path is checked to lie inside the real root on its own: it is read after realFolderInside, and a link swapped in
 * between must not lead out.
 */
async function checkedParent(
  dataRoot: string, parent: string, opts: { fileSystemType?: (dir: string) => Promise<number> },
): Promise<{ checked: string; realParent: string }> {
  let checked: string;
  try {
    checked = await realFolderInside(dataRoot, parent);
  } catch (err) {
    if (err instanceof PathError) throw new DestinationError(err.code);
    throw err;
  }
  const realParent = await fsp.realpath(checked);
  const realRoot = await fsp.realpath(dataRoot);
  if (!isInside(realRoot, realParent)) throw new DestinationError('path_not_allowed');
  if (depthBelow(dataRoot, checked) < PARENT_DEPTH_MIN || depthBelow(realRoot, realParent) < PARENT_DEPTH_MIN) {
    throw new DestinationError('folder_not_here');
  }
  // Nothing is made in a target or in the app's data folder, however the way there is written.
  if ((await markedFolder(dataRoot, checked)) !== null || (await markedFolder(realRoot, realParent)) !== null) {
    throw new DestinationError('folder_in_target');
  }
  if (await notOnDisk(opts.fileSystemType, realParent)) throw new DestinationError('target_not_on_disk');
  return { checked, realParent };
}

const notAllowed = (): DestinationError => new DestinationError('restore_place_not_allowed');

/** The rule of a place: folderToBackUp, or for a container's path containerPathToBackUp. */
type PlaceRule = (root: string, dir: string) => Promise<unknown>;

/** The rule for a folder's old place. */
const FOLDER_RULE: PlaceRule = (root, dir) => folderToBackUp(root, dir);
/** The rule for a container's old place: the one of its paths (Design 1), with dataRoot as the root. */
const dataRule = (marked: readonly string[]): PlaceRule => (root, dir) => containerPathToBackUp(root, dir, undefined, marked);

/**
 * Design 3.6 step 1: a place that is not below sharesRoot but exactly `<dirname(sharesRoot)>/<pool>/<name>` (a pool by
 * the rule of 3.3: a real folder right below the data root, no link, not in SKIP_UNDER_MNT, not basename(sharesRoot))
 * becomes `<sharesRoot>/<name>`: the states of a whole exclusive share carry the real path (B11). Any other place stays
 * as it is (and is refused below when it lies outside sharesRoot).
 */
async function placeOfShare(sharesRoot: string, place: string): Promise<string> {
  if (typeof place !== 'string' || place.includes('\0') || !path.isAbsolute(place)) return place;
  const shares = path.resolve(sharesRoot);
  const dataRoot = path.dirname(shares);
  const resolved = path.resolve(place);
  if (isInside(shares, resolved) || !isInside(dataRoot, resolved)) return place;
  const parts = path.relative(dataRoot, resolved).split(path.sep);
  if (parts.length !== 2) return place;
  const [pool, name] = parts as [string, string];
  if (SKIP_UNDER_MNT.includes(pool) || pool === path.basename(shares)) return place;
  try {
    const info = await fsp.lstat(path.join(dataRoot, pool));
    if (info.isSymbolicLink() || !info.isDirectory()) return place;
  } catch (err) {
    if (typeof (err as NodeJS.ErrnoException | null)?.code === 'string') return place;
    throw err;
  }
  return path.join(shares, name);
}

/** The rule, with every refusal as restore_place_not_allowed; any other error is passed on. */
async function passesRule(sharesRoot: string, dir: string, rule: PlaceRule): Promise<void> {
  try {
    await rule(sharesRoot, dir);
  } catch (err) {
    if (err instanceof PathError) throw notAllowed();
    throw err;
  }
}

/**
 * Alter Platz: zuerst lstat(place) (F6). Ein Ordner, den folderToBackUp(sharesRoot, place) annimmt → { exists: true }.
 * exists: false NUR, wenn lstat ENOENT sagt UND sein Elternordner dieselbe Regel erfüllt (oder sharesRoot selbst ist).
 * Eine Verknüpfung am Platz (auch eine ins Leere), eine Datei oder sonst ein Nicht-Ordner → DestinationError('restore_place_not_allowed');
 * ebenso alles, was folderToBackUp ablehnt.
 * A place outside sharesRoot (or not absolute) is refused before the disk is touched. Below a file (ENOTDIR) or in a
 * loop of links (ELOOP) nothing counts as missing: refused. Any other error of lstat is passed on. Only reads.
 */
export async function originalPlace(sharesRoot: string, place: string): Promise<OriginalPlace> {
  return placeBy(sharesRoot, await placeOfShare(sharesRoot, place), FOLDER_RULE, false, sharesRoot);
}

/**
 * The old place of a container's path (Design 10): as originalPlace, but under `dataRoot` by the rule of
 * containerPathToBackUp. A missing place is made only in a parent below dataRoot itself (never directly in it: on Unraid
 * that is in memory). /dev/shm and everything outside dataRoot is restore_place_not_allowed. Only reads.
 */
export async function originalPlaceInData(dataRoot: string, place: string, marked: readonly string[] = []): Promise<OriginalPlace> {
  return placeBy(dataRoot, place, dataRule(marked), true, sharesRootOf(dataRoot));
}

/**
 * `shares`: where a share link of Unraid may stand (fs/share-link.ts); its data root is the folder above it (P4). With
 * a share link as the first part, the place also gets `real` (Design 3.6 step 2): there it is read and written.
 */
async function placeBy(
  sharesRoot: string, place: string, rule: PlaceRule, belowRoot: boolean, shares: string,
): Promise<OriginalPlace> {
  let checked: string;
  try {
    checked = resolveInside(sharesRoot, place);
  } catch (err) {
    if (err instanceof PathError) throw notAllowed();
    throw err;
  }
  const linkData = path.dirname(path.resolve(shares));
  let stats: Stats;
  try {
    stats = await fsp.lstat(checked);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOTDIR' || code === 'ELOOP') throw notAllowed();
    if (code !== 'ENOENT') throw err;
    // Missing: the run makes it (I1), in a parent that passes the rule. Its parent lies inside the root, or is the root
    // (the place itself cannot be: the root is there).
    const parent = path.dirname(checked);
    const root = path.resolve(sharesRoot);
    if (parent !== root) await passesRule(sharesRoot, parent, rule);
    else if (belowRoot) throw notAllowed();
    // The real path of the checked parent, in which the run makes the folder: read after the rule, so it must still lie
    // where the rule found the parent (no link on the way), as restoreDestination checks its real parent.
    let realParent: string;
    let realRoot: string;
    try {
      realParent = await fsp.realpath(parent);
      realRoot = await fsp.realpath(root);
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException | null)?.code;
      if (missing === 'ENOENT' || missing === 'ENOTDIR') throw notAllowed();
      throw err;
    }
    if (path.relative(realRoot, realParent) !== path.relative(root, parent)) {
      // The one link allowed on the way: a share link of Unraid as the first part, with nothing else linked below it.
      if ((await throughShareLink(shares, linkData, parent)) !== realParent) throw notAllowed();
      return { place: checked, exists: false, realParent, real: path.join(realParent, path.basename(checked)) };
    }
    return { place: checked, exists: false, realParent };
  }
  if (stats.isSymbolicLink()) {
    // A link at the place is refused, unless it is exactly a share link of Unraid (Design 3.6 step 2).
    const link = await shareLinkAt(shares, linkData, checked);
    if (link === null) throw notAllowed();
    await passesRule(sharesRoot, checked, rule);
    return { place: checked, exists: true, real: link.real };
  }
  if (!stats.isDirectory()) throw notAllowed();
  await passesRule(sharesRoot, checked, rule);
  // The rule took it; below a share link its real path is the one through the link (the rule compared both).
  const real = await throughShareLink(shares, linkData, checked);
  return real === null ? { place: checked, exists: true } : { place: checked, exists: true, real };
}

/**
 * The old place as the check found it: a folder that is there, or a missing one with the real path of its checked
 * parent, in which the run makes it (I1). `real` (Etappe 8, Design 3.6): the place lies at or below a share link of
 * Unraid; shown is `place`, everything that reads and writes takes `real ?? place`.
 */
export type OriginalPlace =
  | { place: string; exists: true; real?: string }
  | { place: string; exists: false; realParent: string; real?: string };

export interface RestorePlaces {
  original(place: string, signal: AbortSignal): Promise<OriginalPlace>;
  /** originalPlaceInData: the old place of a container's path, under dataRoot. A restore of a container uses it in place of `original`. */
  originalInData?(place: string, signal: AbortSignal): Promise<OriginalPlace>;
  /**
   * The rule of restoreDestination; answers the REAL path of the checked parent (links followed), in which the restore
   * makes its folder: a link on the way swapped later cannot redirect it (Aufgabe 4, Fixrunde 1). The target dialogs'
   * makeFolder keeps the path as written.
   */
  folderParent(parent: string, signal: AbortSignal): Promise<string>;
}

/** Beide über fileCall mit dem Signal des Aufrufers (refuse: false im Lauf). Der Lauf gibt ein Signal mit Grenze (F5, Aufgabe 4). */
export function restorePlaces(
  opts: { sharesRoot: string; dataRoot: string; fileSystemType?: (dir: string) => Promise<number>; refuse: boolean;
    /** The places marked as not to be backed up (the same list as the backup check uses). */
    marked?: () => readonly string[];
  },
): RestorePlaces {
  const { sharesRoot, dataRoot, fileSystemType, refuse, marked } = opts;
  return {
    original: (place, signal) => fileCall(() => originalPlace(sharesRoot, place), signal, { refuse }),
    originalInData: (place, signal) => fileCall(() => originalPlaceInData(dataRoot, place, marked?.() ?? []), signal, { refuse }),
    folderParent: (parent, signal) => fileCall(
      async () => (await checkedParent(dataRoot, parent, { fileSystemType })).realParent, signal, { refuse },
    ),
  };
}
