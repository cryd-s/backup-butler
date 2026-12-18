import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileCall } from '../../server/src/fs/bounded.ts';
import { markedFolder } from '../../server/src/fs/paths.ts';
import { DestinationError, type RestorePlaces } from '../../server/src/restore/destination.ts';

// The place on the PC into which the program restores: a folder of the owner's choice, in which the restore makes a
// new one. Only reads. The folder must not lie in the opened target (a restore there would write into it) and must not
// be a marked folder; both are checked on the REAL path, so a link or a junction is resolved before anything is
// compared. The run calls the same function again right before restic.

/**
 * Whether `child` equals `parent` or lies below it, as the file system of `platform` compares: on Windows without
 * regard to case and to `\` versus `/` (drive letters and UNC paths too), on macOS without regard to case, on Linux
 * exactly. Both paths must be absolute; nothing touches the disk.
 */
export function isInsidePc(parent: string, child: string, platform: NodeJS.Platform = process.platform): boolean {
  const flavour = platform === 'win32' ? path.win32 : path.posix;
  const fold = (value: string): string => {
    const resolved = flavour.resolve(value);
    return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved;
  };
  const relative = flavour.relative(fold(parent), fold(child));
  if (relative === '') return true;
  return relative !== '..' && !relative.startsWith('..' + flavour.sep) && !flavour.isAbsolute(relative);
}

const notAllowed = (): DestinationError => new DestinationError('restore_place_not_allowed');

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/** The refusal for an error of the disk: no permission, or not there; any other error is passed on. */
function refusalOf(err: unknown): DestinationError | null {
  if (err instanceof DestinationError) return err;
  const code = errnoCode(err);
  if (code === 'EACCES' || code === 'EPERM') return new DestinationError('path_not_allowed');
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'ENAMETOOLONG') {
    return new DestinationError('path_not_found');
  }
  return null;
}

/**
 * The real path of the opened target's folder. A folder that is gone (ENOENT, ENOTDIR) counts as written; any other
 * failure refuses the place (path_not_allowed), because then the program cannot prove that the place lies outside the target.
 */
async function realTargetFolder(localFolder: string): Promise<string> {
  try {
    return await fsp.realpath(localFolder);
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return path.resolve(localFolder);
    throw new DestinationError('path_not_allowed');
  }
}

/** What a restic target holds at its top (M4): a folder with all four is one, whatever its name or marker. */
const TARGET_LAYOUT = ['config', 'keys', 'snapshots', 'data'] as const;

/** Whether `name` is there in `dir` (lstat: a link counts as there). Not there: ENOENT, ENOTDIR; any other error is thrown. */
async function present(dir: string, name: string): Promise<boolean> {
  try {
    await fsp.lstat(path.join(dir, name));
    return true;
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

/**
 * Whether `real` or a folder above it, up to the root of its drive, holds the layout of a restic target. Catches a
 * target that the real-path and marker checks miss: the same share under another spelling of the server, a Storage Box
 * also mounted as a drive, a case-blind file system on Linux, a copy of a target without the marker.
 */
async function inTargetLayout(real: string): Promise<boolean> {
  for (let current = real; ; current = path.dirname(current)) {
    let all = true;
    for (const name of TARGET_LAYOUT) {
      if (!(await present(current, name))) {
        all = false;
        break;
      }
    }
    if (all) return true;
    if (path.dirname(current) === current) return false;
  }
}

/**
 * RestorePlaces for the PC. `original` always refuses (restore_place_not_allowed): the program restores only into a new
 * folder. `folderParent(parent)`: an absolute path (else path_not_allowed) that is a folder (else path_not_found), its
 * REAL path neither inside the opened target's folder (`localFolder`, null for a target that is no folder) nor equal to
 * it, neither marked nor below a marked folder up to the root of its drive, and neither holding nor below a folder that
 * holds config, keys, snapshots and data (else folder_in_target). Answers the real
 * path, in which the run makes its folder. No permission (EACCES, EPERM): path_not_allowed. Each look goes through
 * fileCall with the signal of the caller; a limit that strikes rejects with the signal's reason.
 */
export function pcPlaces(opts: { localFolder: string | null; refuse: boolean }): RestorePlaces {
  const { localFolder, refuse } = opts;
  return {
    original: () => Promise.reject(notAllowed()),
    folderParent: (parent, signal) => fileCall(async () => {
      if (typeof parent !== 'string' || parent.includes('\0') || !path.isAbsolute(parent)) {
        throw new DestinationError('path_not_allowed');
      }
      let real: string;
      try {
        real = await fsp.realpath(parent);
        if (!(await fsp.stat(real)).isDirectory()) throw new DestinationError('path_not_found');
        if (localFolder !== null && isInsidePc(await realTargetFolder(localFolder), real)) {
          throw new DestinationError('folder_in_target');
        }
        if ((await markedFolder(path.parse(real).root, real)) !== null) throw new DestinationError('folder_in_target');
        if (await inTargetLayout(real)) throw new DestinationError('folder_in_target');
      } catch (err) {
        throw refusalOf(err) ?? err;
      }
      return real;
    }, signal, { refuse }),
  };
}
