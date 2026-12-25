import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { readDirents } from './dirents.ts';
import { shareLinkAt, throughShareLink } from './share-link.ts';

// Every path that comes from a request is checked here. Paths are compared as
// text and exactly: case counts, nothing is lower-cased.

export class PathError extends Error {
  readonly code: 'path_not_allowed' | 'path_not_found';

  constructor(code: 'path_not_allowed' | 'path_not_found') {
    super(code);
    this.name = 'PathError';
    this.code = code;
  }
}

export const SKIP_MARKER = '.unraid-backup-nicht-sichern';

// Both languages one after the other (R13): nobody knows a session here. Existing files are never rewritten, and nothing
// compares the content of a marker file; only its presence counts.
const MARKER_TEXT =
  'Dieser Ordner gehört zu Backup Butler und wird nie mitgesichert. Bitte nicht löschen.\n' +
  'This folder belongs to Backup Butler and is never backed up. Please do not delete it.\n';

/** True when `child` equals `parent` or lies below it (checked at folder boundaries). */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** Returns the cleaned absolute path, or throws PathError('path_not_allowed'). Does not touch the disk. */
export function resolveInside(root: string, input: string): string {
  if (typeof input !== 'string' || input.includes('\0') || !path.isAbsolute(input)) {
    throw new PathError('path_not_allowed');
  }
  const resolved = path.resolve(input);
  if (!isInside(root, resolved)) throw new PathError('path_not_allowed');
  return resolved;
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Like resolveInside, but the folder must exist and its real path (links followed)
 * must lie inside the real path of `root`. Returns the cleaned text path.
 */
export async function realFolderInside(root: string, input: string): Promise<string> {
  const checked = resolveInside(root, input);
  try {
    if (!(await fsp.stat(checked)).isDirectory()) throw new PathError('path_not_found');
    const realRoot = await fsp.realpath(root);
    const realDir = await fsp.realpath(checked);
    if (!isInside(realRoot, realDir)) throw new PathError('path_not_allowed');
  } catch (err) {
    if (isMissing(err)) throw new PathError('path_not_found');
    throw err;
  }
  return checked;
}

/**
 * Direct real subfolders (no links, no files) of a folder the caller has
 * checked already, sorted for German. A folder gone meanwhile: PathError('path_not_found').
 * With `sharesRoot` and `checked` equal to it, the share links of Unraid stand in the list too (name, written path;
 * Design 3.4); every other link stays out. `read` is told how many entries the folder has (files too), once they are
 * read: what a listing that took long is measured by.
 */
export async function readSubfolders(
  checked: string, sharesRoot?: string, read?: (entries: number) => void,
): Promise<{ name: string; path: string }[]> {
  let entries: fs.Dirent[];
  try {
    entries = await readDirents(checked);
  } catch (err) {
    if (isMissing(err)) throw new PathError('path_not_found');
    throw err;
  }
  read?.(entries.length);
  const atShares = sharesRoot !== undefined && path.resolve(checked) === path.resolve(sharesRoot);
  const listed: { name: string; path: string }[] = [];
  for (const e of entries) {
    const at = path.join(checked, e.name);
    if (e.isDirectory()) listed.push({ name: e.name, path: at });
    else if (atShares && e.isSymbolicLink() && (await shareLinkAt(sharesRoot, path.dirname(path.resolve(sharesRoot)), at)) !== null) {
      listed.push({ name: e.name, path: at });
    }
  }
  return listed.sort((a, b) => a.name.localeCompare(b.name, 'de'));
}

/**
 * Direct real subfolders of `dir` (no links, no files), sorted for German.
 * Mit sharesRoot: liegt der geprüfte Ordner gleich sharesRoot, stehen Freigabe-Verweise mit darin (Design 3.4), und ein
 * Ordner hinter einem Freigabe-Verweis lässt sich öffnen, auch wenn sein Realweg außerhalb von `root` liegt (die
 * Ordnerwahl der Freigaben); hinter dem Verweis bleibt jeder weitere Verweis verboten.
 */
export async function listSubfolders(root: string, dir: string, sharesRoot?: string): Promise<{ name: string; path: string }[]> {
  return readSubfolders(await folderToList(root, dir, sharesRoot), sharesRoot);
}

/**
 * The first half of listSubfolders: `dir` checked as a folder that may be listed, cleaned; readSubfolders reads it.
 * Two halves, because the routes give the check the limit of a file access and the reading a longer one.
 */
export async function folderToList(root: string, dir: string, sharesRoot?: string): Promise<string> {
  try {
    return await realFolderInside(root, dir);
  } catch (err) {
    if (!(err instanceof PathError) || err.code !== 'path_not_allowed' || sharesRoot === undefined) throw err;
    return behindShareLink(root, dir, sharesRoot, err);
  }
}

/** `dir` below root and sharesRoot, whose real path is exactly the real path through its share link; else `refusal`. */
async function behindShareLink(root: string, dir: string, sharesRoot: string, refusal: PathError): Promise<string> {
  const checked = resolveInside(root, dir);
  if (!isInside(sharesRoot, checked)) throw refusal;
  const through = await throughShareLink(sharesRoot, path.dirname(path.resolve(sharesRoot)), checked);
  if (through === null) throw refusal;
  let real: string;
  try {
    real = await fsp.realpath(checked);
  } catch (err) {
    if (isMissing(err)) throw new PathError('path_not_found');
    throw err;
  }
  if (real !== through) throw refusal;
  return checked;
}

/** Creates the marker file in `dir` if it is missing; an existing file stays as it is. Blocks: for the start-up only. */
export function writeSkipMarker(dir: string): void {
  try {
    fs.writeFileSync(path.join(dir, SKIP_MARKER), MARKER_TEXT, { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
}

// Asynchronous on purpose: on Unraid one look can take seconds while a disk
// spins up, and a blocking one would hold up the whole server meanwhile.

/** Creates the marker file in `dir` if it is missing, without blocking; an existing file stays as it is. */
export async function placeSkipMarker(dir: string): Promise<void> {
  try {
    await fsp.writeFile(path.join(dir, SKIP_MARKER), MARKER_TEXT, { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
}

async function hasMarker(dir: string): Promise<boolean> {
  try {
    await fsp.lstat(path.join(dir, SKIP_MARKER));
    return true;
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

/** `dir` or the nearest folder above it, up to and including `root`, that holds the marker; else null. */
export async function markedFolder(root: string, dir: string): Promise<string | null> {
  if (!isInside(root, dir)) return null;
  const top = path.resolve(root);
  let current = path.resolve(dir);
  for (;;) {
    if (await hasMarker(current)) return current;
    if (current === top) return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Etappe 17: the appdata folder itself, `<shares>/appdata` in any case of its name. It holds the folders of all
 * containers, and the app never takes it as a whole: not as a folder to add (POST /api/items/folders), and not as a
 * path of a container (docker/paths.ts, `appdata_root`). A folder in it is a folder as any other. Only the text of the
 * path is read, no disk.
 */
export function isAppdataShare(sharesRoot: string, folder: string): boolean {
  return path.relative(path.resolve(sharesRoot), path.resolve(folder)).toLowerCase() === 'appdata';
}

// Etappe 21: the boot drive of Unraid (`/boot`), the one folder outside the shares that may be backed up. It is mounted
// read only and as a whole: neither a folder in it nor a place to restore to. Off until main.ts names its folder (the demo
// never does), so nothing outside the shares is allowed by accident.
let stickDir: string | null = null;

/** The name of its entry, the same in both languages. */
export const STICK_NAME = 'Unraid-Stick';

export function setStickDir(dir: string | null): void {
  stickDir = dir === null ? null : path.resolve(dir);
}

export function stickDirNow(): string | null {
  return stickDir;
}

/** True for exactly the folder of the stick, never for one in it. */
export function isStick(folder: string): boolean {
  return stickDir !== null && path.isAbsolute(folder) && path.resolve(folder) === stickDir;
}

/**
 * The stick is really there. The folder alone says nothing: the mount of the templates below it makes an empty `/boot` in
 * the container, and a backup of that would look like a stick that lost everything.
 */
async function stickMounted(dir: string): Promise<boolean> {
  for (const sign of ['bzimage', path.join('config', 'ident.cfg')]) {
    try {
      if ((await fsp.lstat(path.join(dir, sign))).isFile()) return true;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
  }
  return false;
}

/**
 * The one rule for a folder that may be backed up, for the routes, the
 * overview and the run. Allowed is an existing folder below `sharesRoot`:
 * - not the root itself (a share or a folder in one, never everything at once);
 * - no symbolic link anywhere from the root down to the folder itself: its real
 *   path, seen from the real root, is the path as written. A link would let
 *   one folder be stored under many names, and could hide a marker above it.
 *   The one exception (Etappe 8): a share link of Unraid as the first part
 *   (fs/share-link.ts), with no further link below it;
 * - neither carrying the marker nor below a marked folder (a target or the
 *   app's data folder).
 * Etappe 21: and the stick of Unraid itself, when it is mounted (stickMounted).
 * Otherwise PathError: 'path_not_found' when it does not exist or is no
 * folder, else 'path_not_allowed'; a path outside the root is refused before
 * the disk is touched. Returns the cleaned text path. `realRoot` is the real
 * path of `sharesRoot` when the caller has it already.
 */
export async function folderToBackUp(sharesRoot: string, input: string, realRoot?: Promise<string>): Promise<string> {
  if (typeof input === 'string' && isStick(input)) {
    if (!(await stickMounted(stickDir!))) throw new PathError('path_not_found');
    return stickDir!;
  }
  const folder = resolveInside(sharesRoot, input);
  const relative = path.relative(path.resolve(sharesRoot), folder);
  if (relative === '') throw new PathError('path_not_allowed');
  let realFolder: string;
  let realTop: string;
  try {
    if (!(await fsp.stat(folder)).isDirectory()) throw new PathError('path_not_found');
    realFolder = await fsp.realpath(folder);
    realTop = await (realRoot ?? fsp.realpath(sharesRoot));
  } catch (err) {
    if (isMissing(err)) throw new PathError('path_not_found');
    throw err;
  }
  if (path.relative(realTop, realFolder) !== relative) {
    // Etappe 8 (Design 3.3, 3.4): the one exception, a share link of Unraid as the first part; its real path must be
    // the real path of the folder, so that no further link lies below it. The marker is looked for on the real way too.
    const dataRoot = path.dirname(path.resolve(sharesRoot));
    const through = await throughShareLink(sharesRoot, dataRoot, folder);
    if (through === null || through !== realFolder) throw new PathError('path_not_allowed');
    if ((await markedFolder(await fsp.realpath(dataRoot), realFolder)) !== null) throw new PathError('path_not_allowed');
  }
  // With no link on the way (or only the share link), the folders above it as written are the real ones.
  if ((await markedFolder(sharesRoot, folder)) !== null) throw new PathError('path_not_allowed');
  return folder;
}
