import fsp from 'node:fs/promises';
import path from 'node:path';
import type { BrowseResponse, FolderEntry } from '../../server/src/api-types.ts';
import { fileCall } from '../../server/src/fs/bounded.ts';
import { PathError, readSubfolders } from '../../server/src/fs/paths.ts';
import { limitSignal, LIMITS, TimeLimitError, type Limits } from '../../server/src/limits.ts';

// The folder choice on the PC: at the top "Dieser PC" (the user's folder and the drives), below it real folders. Only
// reads, each access through fileCall: the check of a folder and the top list with the limit of file accesses, the
// entries of a folder with the longer limit of a folder's listing; a limit that strikes is a TimeLimitError.

export interface PcEnv {
  home: string;
  user: string;
  platform: NodeJS.Platform;
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/** The error of a folder that cannot be read, as the code the caller sends; others are passed on. */
function pathErrorOf(err: unknown): unknown {
  if (err instanceof PathError) return err;
  const code = errnoCode(err);
  if (code === 'EACCES' || code === 'EPERM') return new PathError('path_not_allowed');
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'ENAMETOOLONG') return new PathError('path_not_found');
  return err;
}

/** The subfolders of `dir` for the top list; a folder that is not there, not readable or too slow has none. */
async function subfoldersOrNone(dir: string, limits: Limits): Promise<FolderEntry[]> {
  try {
    return await fileCall(() => readSubfolders(dir), limitSignal(limits.fileAccessMs));
  } catch (err) {
    if (err instanceof TimeLimitError || err instanceof PathError) return [];
    const code = errnoCode(err);
    if (code === 'EACCES' || code === 'EPERM') return [];
    throw err;
  }
}

/** The drives A: to Z: that answer; one that does not answer in time is left out, so one dead drive hides no other. */
async function windowsDrives(limits: Limits): Promise<FolderEntry[]> {
  const letters = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i));
  const found = await Promise.all(letters.map(async (letter): Promise<FolderEntry | null> => {
    const root = `${letter}:\\`;
    try {
      await fileCall(() => fsp.stat(root), limitSignal(limits.fileAccessMs));
      return { name: root, path: root };
    } catch {
      return null;
    }
  }));
  return found.filter((entry): entry is FolderEntry => entry !== null);
}

async function topList(env: PcEnv, limits: Limits): Promise<FolderEntry[]> {
  const flavour = env.platform === 'win32' ? path.win32 : path.posix;
  const entries: FolderEntry[] = [{ name: flavour.basename(env.home) || env.home, path: env.home }];
  if (env.platform === 'win32') return [...entries, ...(await windowsDrives(limits))];
  // A user name that is a path itself leads nowhere: its folders are not listed.
  const user = /^[^/\\\0]+$/.test(env.user) && env.user !== '..' && env.user !== '.' ? env.user : null;
  const places = env.platform === 'darwin'
    ? ['/Volumes']
    : [...(user === null ? [] : [`/media/${user}`, `/run/media/${user}`]), '/mnt'];
  for (const place of places) {
    // Joined as the platform of the listing writes paths (the disk is the same one in every real use).
    for (const { name } of await subfoldersOrNone(place, limits)) entries.push({ name, path: flavour.join(place, name) });
  }
  entries.push({ name: '/', path: '/' });
  return entries;
}

/**
 * Without `path`: "Dieser PC" (path '', parent null, root 'pc'): the user's folder (its last part as the name), then on
 * Windows the drives A: to Z: that exist, on macOS `/Volumes/*` and `/`, else `/media/<user>/*`, `/run/media/<user>/*`,
 * `/mnt/*` and `/`. With `path`: the real subfolders of its real path, `parent` the folder above, null at a root. A
 * path that is not absolute: path_not_allowed. An unreadable folder (EACCES, EPERM): PathError('path_not_allowed'); one
 * that is not there or no folder: path_not_found. A limit that strikes: TimeLimitError (the check of the folder within
 * `fileAccessMs`, reading its entries within `folderListMs`).
 */
export async function browsePc(given: string | undefined, env: PcEnv, limits: Limits = LIMITS): Promise<BrowseResponse> {
  // An empty path is the top entry's own path coming back: the same list as no path.
  if (given === undefined || given === '') return { root: 'pc', path: '', parent: null, entries: await topList(env, limits) };
  const flavour = env.platform === 'win32' ? path.win32 : path.posix;
  if (given.includes('\0') || !flavour.isAbsolute(given)) throw new PathError('path_not_allowed');
  try {
    const real = await fileCall(async () => {
      const found = await fsp.realpath(given);
      if (!(await fsp.stat(found)).isDirectory()) throw new PathError('path_not_found');
      return found;
    }, limitSignal(limits.fileAccessMs));
    // As in the app: reading the entries has a longer limit of its own. Their kinds are asked in the background, so a
    // limit can strike there; with the short one a big folder on a slow drive would end as an error.
    const entries = await fileCall(() => readSubfolders(real), limitSignal(limits.folderListMs));
    const above = flavour.dirname(real);
    return { root: 'pc', path: real, parent: above === real ? null : above, entries } satisfies BrowseResponse;
  } catch (err) {
    throw pathErrorOf(err);
  }
}
