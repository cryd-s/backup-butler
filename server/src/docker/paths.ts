import fsp from 'node:fs/promises';
import path from 'node:path';
import type { PathStatus } from '../api-types.ts';
import { fileCall } from '../fs/bounded.ts';
import { isInside, markedFolder, PathError, resolveInside } from '../fs/paths.ts';
import { sharesRootOf, throughShareLink } from '../fs/share-link.ts';
import type { DockerMount } from './types.ts';

// Which paths of a container the app can read (Design 1, ED5). The rule is the one of `folderToBackUp` with `dataRoot`
// as the root, for folders and for single files.

/** A part of the path is exactly `appdata`, whatever the case. */
export function isAppdata(source: string): boolean {
  return source.split(/[\\/]+/).some((part) => part.toLowerCase() === 'appdata');
}

/** The same source once (first wins), for bind mounts only; every other mount stays (two tmpfs mounts both have no source). */
export function uniqueMounts(mounts: readonly DockerMount[]): DockerMount[] {
  const seen = new Set<string>();
  const out: DockerMount[] = [];
  for (const mount of mounts) {
    if (mount.type === 'bind') {
      if (seen.has(mount.source)) continue;
      seen.add(mount.source);
    }
    out.push(mount);
  }
  return out;
}

/** First folders below dataRoot that are devices of their own, not ways to the shares. */
const NOT_A_WAY = new Set(['disks', 'remotes', 'addons']);

/** [way, ...rest] of a path below dataRoot, or null when it lies outside it or is dataRoot itself. */
function wayAndRest(dataRoot: string, p: string): { way: string; rest: string[] } | null {
  const rel = path.relative(path.resolve(dataRoot), path.resolve(p));
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  const [way, ...rest] = rel.split(/[\\/]/);
  return { way: way!, rest };
}

function startsWith(list: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= list.length && prefix.every((part, i) => list[i] === part);
}

/**
 * One share has several ways below dataRoot on Unraid (user, user0, diskN, a pool), and the marker of a target lies on
 * one disk only. Compared by the rest below the first folder: a path whose rest is equal to or inside the rest of a
 * marked place is marked (whatever the ways); a path that contains a marked place by rest (or is a whole way) on a
 * DIFFERENT way is marked too, since the marker may be invisible there. On the same way a place inside stays
 * readable. disks, remotes and addons are no ways, and a marked place that is a whole way matches only as text.
 * Pure: no disk access.
 */
export function markedByWay(dataRoot: string, candidate: string, marked: readonly string[]): boolean {
  const c = wayAndRest(dataRoot, candidate);
  if (c === null || NOT_A_WAY.has(c.way)) return false;
  for (const place of marked) {
    const m = wayAndRest(dataRoot, place);
    if (m === null || NOT_A_WAY.has(m.way) || m.rest.length === 0) continue;
    if (startsWith(c.rest, m.rest)) return true;
    if (c.way !== m.way && startsWith(m.rest, c.rest)) return true;
  }
  return false;
}

type Inspected =
  | { ok: true; path: string; type: 'dir' | 'file' }
  | { ok: false; why: 'outside' | 'missing' | 'link' | 'marked' };

/**
 * Etappe 8 (Design 3.4): a share link of Unraid as the first part below `<dataRoot>/user` is no link, so long as the
 * real path is exactly the one through it (no further link below it); the marker is looked for on the real way too.
 * `exactLink: 'link'`: a path that IS the share link stays a link (QD9, the mounts of a container); 'allowed' takes it
 * (the parent of a place of a whole restore).
 */
async function throughOwnShareLink(
  dataRoot: string, checked: string, realPath: string, realTop: string, exactLink: 'link' | 'allowed',
): Promise<'ok' | 'link' | 'marked'> {
  const shares = sharesRootOf(dataRoot);
  if (exactLink === 'link' && path.dirname(checked) === shares) return 'link';
  if ((await throughShareLink(shares, dataRoot, checked)) !== realPath) return 'link';
  return (await markedFolder(realTop, realPath)) === null ? 'ok' : 'marked';
}

async function inspect(
  dataRoot: string,
  input: string,
  realRoot?: Promise<string>,
  marked: readonly string[] = [],
  exactLink: 'link' | 'allowed' = 'allowed',
): Promise<Inspected> {
  let checked: string;
  try {
    checked = resolveInside(dataRoot, input);
  } catch (err) {
    if (err instanceof PathError) return { ok: false, why: 'outside' };
    throw err;
  }
  const relative = path.relative(path.resolve(dataRoot), checked);
  if (relative === '') return { ok: false, why: 'outside' };
  let type: 'dir' | 'file';
  try {
    const info = await fsp.stat(checked);
    if (info.isDirectory()) type = 'dir';
    else if (info.isFile()) type = 'file';
    else return { ok: false, why: 'missing' };
    const realPath = await fsp.realpath(checked);
    const realTop = await (realRoot ?? fsp.realpath(dataRoot));
    if (path.relative(realTop, realPath) !== relative) {
      const through = await throughOwnShareLink(dataRoot, checked, realPath, realTop, exactLink);
      if (through !== 'ok') return { ok: false, why: through };
    }
    if ((await markedFolder(dataRoot, checked)) !== null) return { ok: false, why: 'marked' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ELOOP') return { ok: false, why: 'link' };
    // Cannot be read now (EACCES, EIO, ...): not tickable, and a ticked one makes the run report it. A TimeLimitError
    // and anything without an error code is not swallowed.
    if (typeof code === 'string') return { ok: false, why: 'missing' };
    throw err;
  }
  if (marked.some((place) => isInside(place, checked)) || markedByWay(dataRoot, checked, marked)) {
    return { ok: false, why: 'marked' };
  }
  return { ok: true, path: checked, type };
}

/**
 * The rule of folderToBackUp with dataRoot as the root, for folders and files; PathError as there. With `marked` (the
 * places of the targets and the app's data folder) a path inside one of them, or the same data on another way, is
 * refused ('path_not_allowed') as well. A share link of Unraid as the first part below `<dataRoot>/user` is taken
 * (Etappe 8); `opts.exactLink: 'link'` refuses a path that is exactly the link (QD9: the mounts of a container in the
 * run), the default takes it (the parent of a place of a whole restore).
 */
export async function containerPathToBackUp(
  dataRoot: string,
  input: string,
  realRoot?: Promise<string>,
  marked: readonly string[] = [],
  opts: { exactLink?: 'link' | 'allowed' } = {},
): Promise<{ path: string; type: 'dir' | 'file' }> {
  const found = await inspect(dataRoot, input, realRoot, marked, opts.exactLink ?? 'allowed');
  if (found.ok) return { path: found.path, type: found.type };
  throw new PathError(found.why === 'missing' ? 'path_not_found' : 'path_not_allowed');
}

/** The table of Design 1 in its order; `marked`: the places of the targets (local, usb) and the app's data folder. */
export async function classifyMount(
  dataRoot: string,
  mount: DockerMount,
  marked: readonly string[],
): Promise<{ status: PathStatus; type: 'dir' | 'file' | null; hasTargetInside: boolean }> {
  const early = classifyWithoutDisk(dataRoot, mount);
  if (early !== null) return { status: early, type: null, hasTargetInside: false };
  // QD9: a mount that is exactly the share link stays a link (the run would back up only the link).
  const found = await fileCall(() => inspect(dataRoot, mount.source, undefined, marked, 'link'));
  if (!found.ok) return { status: found.why, type: null, hasTargetInside: false };
  const hasTargetInside = marked.some((place) => place !== found.path && isInside(found.path, place));
  return { status: 'readable', type: found.type, hasTargetInside };
}

/**
 * The appdata folder itself: `<dataRoot>/<way>/appdata`, on whatever way (user, a pool, a disk) and in whatever case
 * of its name. It holds the folders of all containers, so it is never a path of one container to back up (Etappe 17):
 * ticked, it took everything along with that container, or made its backup fail where a marked place lies in it. A
 * folder of that name deeper down is none: only the name directly below a way is Unraid's appdata share.
 */
export function isAppdataRoot(dataRoot: string, p: string): boolean {
  const found = wayAndRest(dataRoot, p);
  return found !== null && found.rest.length === 1 && found.rest[0]!.toLowerCase() === 'appdata';
}

/** Only without a disk: volume, not_a_path, outside, appdata_root; else null (P4). */
export function classifyWithoutDisk(dataRoot: string, mount: DockerMount): PathStatus | null {
  if (mount.type === 'volume') return 'volume';
  if (mount.type !== 'bind') return 'not_a_path';
  try {
    const checked = resolveInside(dataRoot, mount.source);
    if (path.relative(path.resolve(dataRoot), checked) === '') return 'outside';
    return isAppdataRoot(dataRoot, checked) ? 'appdata_root' : null;
  } catch (err) {
    if (err instanceof PathError) return 'outside';
    throw err;
  }
}

/**
 * readable, missing, link or marked (a wanted path that cannot be read must be reported by the run, ED18, I3) and (the
 * owner's choice ?? isAppdata(source)). Every other state is never ticked, whatever was chosen: so the appdata folder
 * itself (appdata_root) is never wanted, though the rule of appdata would tick it.
 */
export function isTicked(source: string, status: PathStatus, choices: Readonly<Record<string, boolean>>): boolean {
  if (status !== 'readable' && status !== 'missing' && status !== 'link' && status !== 'marked') return false;
  return Object.hasOwn(choices, source) ? choices[source]! : isAppdata(source);
}
