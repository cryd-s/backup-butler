import type { SnapshotInfo } from '../restic/parse.ts';

// Pure (Q4, Spec 3.3, Entfernte Ordner): the name under which the states of a folder that the app no longer has are
// shown, and the one order of states that everything newest-first uses.

type Dated = Pick<SnapshotInfo, 'time' | 'id'>;

/** Date.parse, an unreadable time as the oldest. */
function moment(time: string): number {
  const ms = Date.parse(time);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/**
 * Sort key, newest first: Date.parse(time) descending, then id descending. Not the string of the time: restic writes
 * offsets and nanoseconds, and the strings order wrongly across offsets (F-m6). Two states in the same millisecond are
 * told apart by their id, so the order never depends on the order restic listed them in.
 */
export function newestFirst(a: Dated, b: Dated): number {
  const byTime = moment(b.time) - moment(a.time);
  if (byTime !== 0 && !Number.isNaN(byTime)) return byTime;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** The meta folder of a container (<root>/container/<name>): the state of a container holds it among its paths (P46). */
const META_FOLDER = /[\\/]container[\\/][^\\/]+$/;

/** The meta folder of a VM (<META_ROOT>/vm/<uuid>): the state of a VM holds it among its paths (Etappe 5). */
const VM_META_FOLDER = /[\\/]vm[\\/][0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/**
 * The name of a removed VM: a state holds none of its own, so it is the folder of the first disk file (Unraid's default
 * is <domains>/<VM name>/vdisk1.img), or the UUID when the state holds no disk. null: this is no state of a VM.
 */
function vmName(paths: readonly string[]): string | null {
  const meta = paths.find((one) => VM_META_FOLDER.test(one));
  if (meta === undefined) return null;
  const disk = paths.find((one) => one !== meta);
  const where = (disk === undefined ? meta : disk.replaceAll('\\', '/').replace(/\/[^/]*$/, '')).replaceAll('\\', '/');
  return where.split('/').filter((part) => part !== '').at(-1) ?? '';
}

/**
 * The last part (separators / and \) of paths[0] of the newest state (newestFirst), for a container's state (several
 * paths) that of its meta folder, for a VM's state its own rule (vmName); '' if that state names no path; null for an
 * empty list.
 */
export function formerName(states: readonly Pick<SnapshotInfo, 'time' | 'id' | 'paths'>[]): string | null {
  const newest = [...states].sort(newestFirst)[0];
  if (newest === undefined) return null;
  const ofVm = vmName(newest.paths);
  if (ofVm !== null) return ofVm;
  const parts = (newest.paths.find((one) => META_FOLDER.test(one)) ?? newest.paths[0] ?? '').split(/[\\/]/).filter((part) => part !== '');
  return parts.at(-1) ?? '';
}
