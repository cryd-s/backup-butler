import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileCall } from '../fs/bounded.ts';
import { readDirents } from '../fs/dirents.ts';
import { PathError, resolveInside } from '../fs/paths.ts';
import { shareLinkAt, sharesRootOf } from '../fs/share-link.ts';
import { VM_RESTORE_SPACE_FACTOR, VM_RESTORE_SPACE_SPARE } from '../limits.ts';

// „Echter Ort“ (Design 9, VD28, VP24, VP26): where a disk file of a VM really lies below dataRoot (`/mnt` on the
// server), so that the whole-VM restore writes its new file on the same drive as the old one and replaces it by one
// rename on one file system, never through `/mnt/user` (shfs). This code only reads. It decides which file a later
// step replaces, so it is strict: every part of the way is looked at with `lstat` and no link is ever followed; a link
// on the way or at the file, something that is not a folder on the way or not a plain file at the end, a whole share
// and a path outside dataRoot are refused. A tree below `/mnt` that looks other than expected leads to a refusal.

/** First folders below dataRoot that are no drive of their own: the ways of shfs and the devices outside the array. */
export const SKIP_UNDER_MNT: readonly string[] = ['user', 'user0', 'disks', 'remotes', 'rootshare', 'addons'];

/** The first folders below dataRoot that show the shares of all drives (shfs). */
const SHARE_WAYS: readonly string[] = ['user', 'user0'];

export type RealPlace =
  | { kind: 'found'; real: string; drive: string }
  | { kind: 'missing'; dir: string; drive: string | null }
  | { kind: 'ambiguous'; candidates: string[] }
  | { kind: 'refused'; why: 'link' | 'outside' | 'not_file' | 'share' | 'no_drive' };

type Refusal = Extract<RealPlace, { kind: 'refused' }>;

/** What one walk down a path below a known folder found. */
type Walked = { kind: 'file' } | { kind: 'absent' } | Refusal;

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** lstat, or null when nothing is there; every other error is thrown. */
async function look(at: string, signal?: AbortSignal): Promise<Stats | null> {
  try {
    return await fileCall(() => fsp.lstat(at), signal);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/**
 * Walks `parts` below `base` (not looked at itself) one `lstat` at a time, never following a link: a link anywhere on
 * the way or at the end is refused ('link'), something on the way that is not a folder or at the end that is not a
 * plain file is refused ('not_file'); 'absent' when a part is not there, 'file' when the last part is a plain file.
 */
async function walk(base: string, parts: readonly string[], signal?: AbortSignal): Promise<Walked> {
  let at = base;
  for (let i = 0; i < parts.length; i++) {
    at = path.join(at, parts[i]!);
    const info = await look(at, signal);
    if (info === null) return { kind: 'absent' };
    if (info.isSymbolicLink()) return { kind: 'refused', why: 'link' };
    const last = i === parts.length - 1;
    if (last ? !info.isFile() : !info.isDirectory()) return { kind: 'refused', why: 'not_file' };
  }
  return { kind: 'file' };
}

/** The parts of `p` below dataRoot, or null when it lies outside dataRoot or is dataRoot itself. */
function partsBelow(dataRoot: string, p: string): string[] | null {
  let checked: string;
  try {
    checked = resolveInside(dataRoot, p);
  } catch (err) {
    if (err instanceof PathError) return null;
    throw err;
  }
  const rel = path.relative(path.resolve(dataRoot), checked);
  if (rel === '') return null;
  return rel.split(/[\\/]+/);
}

/** The drives below dataRoot, sorted: plain folders (no link, no file) whose name is not in SKIP_UNDER_MNT. */
async function drivesBelow(root: string, signal?: AbortSignal): Promise<string[]> {
  const entries = await fileCall(() => readDirents(root), signal);
  return entries
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !SKIP_UNDER_MNT.includes(e.name))
    .map((e) => e.name)
    .sort();
}

/**
 * path: a path from the manifest (mostly <dataRoot>/user/<share>/<rest>). Only reads; lstat on every part, no link on
 * the way. A path whose first part below dataRoot is `user` or `user0` is looked up on every drive `/mnt/<x>` (without
 * SKIP_UNDER_MNT): exactly one plain file is the place ('found'), none is 'missing' with the folder of the file over the
 * given way (Unraid then picks the drive), more are 'ambiguous'. A plain file seen over `user`/`user0` but on no drive the
 * app knows (a pool type or a mount it does not walk) is refused ('no_drive'): it is there, only its place is unknown. Any other path is the real place already. Fewer than
 * three parts below dataRoot (a whole share, a whole drive) is refused ('share').
 */
export async function realPlaceOf(dataRoot: string, file: string, signal?: AbortSignal): Promise<RealPlace> {
  const parts = partsBelow(dataRoot, file);
  if (parts === null) return { kind: 'refused', why: 'outside' };
  if (parts.length < 3) return { kind: 'refused', why: 'share' };
  const root = path.resolve(dataRoot);
  const [way, ...rest] = parts as [string, ...string[]];
  const given = path.join(root, ...parts);

  // Etappe 8 (Design 3.4): the share link of Unraid as the second part (<dataRoot>/user/<name>) leads to the one pool the
  // share lies on; below it, as everywhere, no link is followed.
  if (way === 'user') {
    const link = await shareLinkAt(sharesRootOf(root), root, path.join(root, way, rest[0]!), signal);
    if (link !== null) {
      const drive = path.join(root, link.pool);
      const real = path.join(drive, ...rest);
      const below = await walk(path.join(drive, rest[0]!), rest.slice(1), signal);
      if (below.kind === 'refused') return below;
      if (below.kind === 'file') return { kind: 'found', real, drive };
      return { kind: 'missing', dir: path.dirname(real), drive };
    }
  }

  // The path as given: no link and nothing odd on its way, whichever way it is.
  const seen = await walk(root, parts, signal);
  if (seen.kind === 'refused') return seen;

  if (!SHARE_WAYS.includes(way)) {
    const drive = path.join(root, way);
    if (seen.kind === 'file') return { kind: 'found', real: given, drive };
    return { kind: 'missing', dir: path.dirname(given), drive };
  }

  const hits: { real: string; drive: string }[] = [];
  for (const name of await drivesBelow(root, signal)) {
    const drive = path.join(root, name);
    const found = await walk(drive, rest, signal);
    if (found.kind === 'refused') return found;
    if (found.kind === 'file') hits.push({ real: path.join(drive, ...rest), drive });
  }
  if (hits.length > 1) return { kind: 'ambiguous', candidates: hits.map((hit) => hit.real) };
  if (hits.length === 1) return { kind: 'found', ...hits[0]! };
  if (seen.kind === 'file') return { kind: 'refused', why: 'no_drive' };
  return { kind: 'missing', dir: path.dirname(given), drive: null };
}

/** statfs of the folder: bavail × bsize; null over user/user0 (shfs), outside dataRoot, or on an error. */
export async function freeBytesAt(
  dataRoot: string,
  dir: string,
  statfs: (dir: string) => Promise<{ bavail: number; bsize: number }> = (d) => fileCall(() => fsp.statfs(d)),
): Promise<number | null> {
  const parts = partsBelow(dataRoot, dir);
  if (parts === null || SHARE_WAYS.includes(parts[0]!)) return null;
  try {
    const info = await statfs(path.resolve(dir));
    const free = info.bavail * info.bsize;
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch {
    return null;
  }
}

export interface SpaceInput {
  drive: string | null;
  freeBytes: number | null;
  newBytes: number;
  oldBytes: number;
}

/**
 * VP24 per drive: 'beside' when on every drive the free space reaches the new files there × 1.1 + 1 GiB, or, on a drive
 * with nothing to delete (no old bytes), × 1.1; else 'delete_first' when on every drive that does not fit so there is
 * something to delete and free + the old files there reach the new ones × 1.1; else null (no_space). So delete_first is
 * never chosen for a drive where it would delete nothing. Free
 * space unknown counts as beside, and so never alone leads to 'delete_first'. Inputs of the same drive are added up;
 * inputs without a drive (over /mnt/user) stand each for themselves.
 */
export function wayOf(drives: readonly SpaceInput[]): 'beside' | 'delete_first' | null {
  const byDrive = new Map<string, SpaceInput>();
  const each: SpaceInput[] = [];
  for (const input of drives) {
    if (input.drive === null) {
      each.push({ ...input });
      continue;
    }
    const sum = byDrive.get(input.drive);
    if (sum === undefined) {
      const copy = { ...input };
      byDrive.set(input.drive, copy);
      each.push(copy);
      continue;
    }
    sum.newBytes += input.newBytes;
    sum.oldBytes += input.oldBytes;
    // One drive has one free space; should two inputs differ, the smaller known one counts.
    if (input.freeBytes !== null) {
      sum.freeBytes = sum.freeBytes === null ? input.freeBytes : Math.min(sum.freeBytes, input.freeBytes);
    }
  }
  // Rounded to whole bytes: 100 GB × 1.1 is a hair above 110 GB in floating point.
  const needed = (d: SpaceInput) => Math.round(d.newBytes * VM_RESTORE_SPACE_FACTOR);
  const beside = (d: SpaceInput) =>
    d.freeBytes === null || d.freeBytes >= needed(d) + VM_RESTORE_SPACE_SPARE || (d.oldBytes === 0 && d.freeBytes >= needed(d));
  if (each.every(beside)) return 'beside';
  // A drive with nothing to delete must fit beside: one that does not has free < new × 1.1 (see beside), so free + 0
  // never reaches it here either; delete_first is only ever chosen for a drive where deleting frees something.
  const deleteFirst = (d: SpaceInput) => beside(d) || d.freeBytes! + d.oldBytes >= needed(d);
  if (each.every(deleteFirst)) return 'delete_first';
  return null;
}
