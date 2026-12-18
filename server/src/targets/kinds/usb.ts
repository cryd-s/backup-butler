import fsp from 'node:fs/promises';
import path from 'node:path';
import type { EmergencyFileTarget, EmergencyTarget, UsbTargetInput } from '../../api-types.ts';
import { fileCall } from '../../fs/bounded.ts';
import { isInside, placeSkipMarker } from '../../fs/paths.ts';
import { TimeLimitError } from '../../limits.ts';
import { ResticError, type RepoAccess } from '../../restic/client.ts';
import type { Target } from '../../store/targets.ts';
import type { CheckCall, KindContext, KindHandler } from '../kind-handler.ts';
import { TargetError, type TargetHealth } from '../service.ts';

// USB-Platte (Ziele außerhalb, Teil 4; the design, section 2): a folder on a disk that Unassigned Devices mounts under
// /mnt/disks. It is set up as a local folder is, with one rule more: the folder lies, also by its real path, below
// /mnt/disks on a disk. A disk that is not there is no error but a missing disk (usb_missing, yellow): the folder is
// gone or answers with an error of the device (a mount left behind by a disk pulled without unmounting), lies in memory (on Unraid /mnt/disks without a disk is tmpfs: a folder made there would take a whole backup
// into memory), holds no file config, holds no target, or holds another one (another disk under the same name). The
// check writes nothing before the target's id is known to match; until then nothing is ever made at its place.

/** The folder of the disks below the data root: /mnt/disks in the container. */
const DISKS = 'disks';
/** As target-routes.ts: the longest path taken (Linux's PATH_MAX). */
const PATH_MAX = 4096;
/** As a local folder: the longest name. */
const NAME_MAX = 40;

const MISSING: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null, problem: 'usb_missing' };
const UNREACHABLE: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null };

function fieldOf(body: unknown, field: string): unknown {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[field] : undefined;
}

/** `child` lies below `parent`, not at it. */
function below(parent: string, child: string): boolean {
  return isInside(parent, child) && path.relative(path.resolve(parent), path.resolve(child)) !== '';
}

/**
 * The answers of a disk that is not there: gone or something else where a folder should be (not mounted), or a mount
 * left behind by a disk pulled without unmounting it, which answers with an error of the device (EIO, ENOTCONN of
 * ntfs-3g, ENODEV, ENXIO, ESTALE). The owner pulls a disk this way; it is missing as well (yellow, caught up).
 */
const ABSENT_CODES: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'EIO', 'ENOTCONN', 'ENODEV', 'ENXIO', 'ESTALE']);

/** The disk is not there: see ABSENT_CODES. */
function isAbsent(err: unknown): boolean {
  return ABSENT_CODES.has((err as { code?: unknown } | null)?.code);
}

/**
 * Refuses a folder that is no mounted disk below <data root>/disks, by the given and by the real path, with
 * usb_not_on_disk at `location`. A folder that is not there is left to ctx.addPath, which answers it as for a local
 * folder (path_not_found). Every file access with the limit of one.
 */
async function refuseOffDisk(location: string, ctx: KindContext): Promise<void> {
  const disks = path.join(ctx.dataRoot, DISKS);
  if (!path.isAbsolute(location) || !below(disks, location)) throw new TargetError('usb_not_on_disk', 'location');
  let real: string;
  try {
    real = await fileCall(() => fsp.realpath(location), ctx.fileLimit());
  } catch (err) {
    if (err instanceof TimeLimitError) throw err;
    return;
  }
  const realDisks = await fileCall(() => fsp.realpath(disks), ctx.fileLimit());
  if (!below(realDisks, real)) throw new TargetError('usb_not_on_disk', 'location');
  if (await fileCall(() => ctx.notOnDisk(real), ctx.fileLimit())) throw new TargetError('usb_not_on_disk', 'location');
}

function accessOf(target: Target, ctx: KindContext): RepoAccess {
  return { location: target.location, passwordFile: ctx.secrets.backupPasswordFile() };
}

export const usbHandler: KindHandler<UsbTargetInput> = {
  kind: 'usb',
  offered: true,

  parse(body: unknown): UsbTargetInput {
    const rawName = fieldOf(body, 'name');
    if (typeof rawName !== 'string') throw new TargetError('invalid_input', 'name');
    const name = rawName.trim();
    if (name.length < 1 || name.length > NAME_MAX) throw new TargetError('invalid_input', 'name');
    const location = fieldOf(body, 'location');
    if (typeof location !== 'string' || location === '' || location.length > PATH_MAX) {
      throw new TargetError('invalid_input', 'location');
    }
    return { kind: 'usb', name, location };
  },

  async add(input: UsbTargetInput, ctx: KindContext): Promise<Target> {
    if (!ctx.secrets.hasBackupPassword()) throw new TargetError('backup_password_required');
    await refuseOffDisk(input.location, ctx);
    return ctx.addPath(input.name, input.location, 'usb');
  },

  access: accessOf,

  async check(target: Target, limit: AbortSignal, call: CheckCall, ctx: KindContext): Promise<TargetHealth> {
    const ends = (err: unknown): boolean => limit.aborted || err instanceof TimeLimitError;
    const step = <T>(work: () => Promise<T>): Promise<T> => fileCall(work, limit, { refuse: call.refuse });
    const place = target.location;

    // Is the disk there? The folder, on a disk, with the file config in it; nothing is written meanwhile.
    try {
      if (!(await step(() => fsp.stat(place))).isDirectory()) return { ...MISSING };
      if (await step(() => ctx.notOnDisk(place))) return { ...MISSING };
      if (!(await step(() => fsp.stat(path.join(place, 'config')))).isFile()) return { ...MISSING };
    } catch (err) {
      if (ends(err)) throw err;
      return isAbsent(err) ? { ...MISSING } : { ...UNREACHABLE };
    }

    // The target with the stored id. No target there, or another: the right disk is missing. Any other failure of
    // restic at a target that is there (locked, a wrong password, its limit, damaged) is not reachable, as at a local
    // folder.
    try {
      // restic ends its process at the limit, but that can take a while: the check does not wait for it.
      const repoId = await ctx.untilAborted(() => ctx.restic.repositoryId(accessOf(target, ctx), limit), limit);
      if (repoId !== target.repoId) return { ...MISSING };
    } catch (err) {
      if (ends(err)) throw err;
      return err instanceof ResticError && err.kind === 'repo_missing' ? { ...MISSING } : { ...UNREACHABLE };
    }

    // Only now one write of its own: the folder is known to hold the target. Never for a connect (Design 3.3 Schritt
    // 8, Minor 1 of the review): its check writes nothing at a target.
    if (!ctx.staged) {
      try {
        await step(() => placeSkipMarker(place));
      } catch (err) {
        if (ends(err)) throw err;
        // The target is there all the same; the next check tries again.
      }
    }

    try {
      const s = await step(() => fsp.statfs(place));
      return { reachable: true, freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
    } catch (err) {
      if (ends(err)) throw err;
      return { reachable: true, freeBytes: null, totalBytes: null };
    }
  },

  place: (target: Target) => target.location,

  emergency: (target: Target) => {
    // Unchanged from a local folder: the program opens it as a folder this PC sees, the disk plugged in there.
    const file: EmergencyFileTarget = { name: target.name, kind: target.kind, repoId: target.repoId, path: target.location };
    const page: EmergencyTarget = { name: target.name, kind: target.kind, path: target.location };
    return { file, page };
  },
};
