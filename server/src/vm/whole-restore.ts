import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { StepCode, StepLevel, TargetKind } from '../api-types.ts';
import { fileCall } from '../fs/bounded.ts';
import { markedFolder, PathError, resolveInside, SKIP_MARKER } from '../fs/paths.ts';
import { FILE_ACCESS_MS, limitSignal, TimeLimitError, VM_DESCRIPTION_MAX_BYTES, VM_NVRAM_MAX_BYTES, VM_TPM_MAX_BYTES, type Limits } from '../limits.ts';
import { ResticError, RestoreVerifyError, type DumpCall, type RepoAccess, type ResticClient, type RestoreProgress } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import type { RunStore } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { StoppedUnitStore } from '../store/stopped-units.ts';
import type { VmStore } from '../store/vms.ts';
import { domainOf } from './domain.ts';
import type { VmManifest } from './manifest.ts';
import { checkMetaSize, removeVmMeta, startVmMeta, VM_XML_FILE, writeManifest, type VmMetaPlace } from './meta.ts';
import { inPoolPlaces, putSmallFiles, SmallFileError, tpmDirFor } from './small-files.ts';
import { UUID_PATTERN, VirshError, type VmEngine, type VmHoldRecord, type VmInfo } from './types.ts';

// „Ganze VM zurückspielen“ (Design 9, VD28 to VD33, VP25): the core that runs while the VM is off. Every disk file of
// the state is restored into its own helper folder `.ub-zurueck-<8>-<n>` beside its real place (same drive, same
// parent; <8> the first 8 characters of the run's id, <n> the file's position in the plan from 1, so that a file on a
// drive and a missing one written through /mnt/user never share one folder of the merged view), and only when all are
// there they are renamed over the old ones, one after another (way „daneben“); or the helper folders are made, the old
// files deleted and then restored the same way (way „erst löschen“). Then NVRAM and TPM state go back through libvirt,
// and the description from the state is defined when the plan says so. This is code that replaces and deletes the
// owner's disk files, so it keeps to these rules:
//
// - It replaces and deletes only what the server's check named (the plan: real places from realPlaceOf, the files from
//   the state's manifest) and what it looked at again right before: every rename and every delete is preceded by
//   `checkedPlace` (lstat of every part from dataRoot down, no link on the way or at the place, a plain file or
//   nothing, at least three parts below dataRoot, so never a whole share or drive, and no marker file at the parent or
//   above). A file is renamed only from the helper folder the memo names onto the place it was checked for.
// - The memo (settings key `vm_restore`: run, UUID, way, phase, and per file the place, the helper file and a phase;
//   paths only) is written BEFORE every step at the disk and names it as possibly begun. A crash is decided at the next
//   start by the memo and what lies on the disk (`undoInterruptedVmRestore`).
// - Until the first rename or delete the VM is unchanged: any failure or a cancel ends `untouched` (the helper folders
//   go). A rename or delete that threw counts only when it happened (the temp gone, the old file gone). From the first
//   rename or delete on, every failure ends `left_off` (restore_incomplete_at set); from the phase
//   swapping on, a cancel is not looked at any more: half a replace would be worse than a whole one (Design 9).
// - The description of the VM (with passwords), NVRAM and TPM state lie only below <META_ROOT>/vm-restore/<uuid>/
//   (folder 0700, files 0600) and go to libvirt as paths; the folder is removed at every end. No log line, step or
//   error message carries a content, a text of virsh or of restic (only op and kind, or the name of an error).

/** The key of the memo in `settings` (VP25). */
export const VM_RESTORE_SETTING = 'vm_restore';

/** Was der Kern von der Prüfung braucht; VmWholePlan (Aufgabe 19) erfüllt es. */
export interface VmApplyPlan {
  uuid: string; name: string; itemId: string; stateId: string; manifest: VmManifest;
  files: { statePath: string; realPath: string; drive: string | null; existsNow: boolean; allocatedBytes: number; sizeBytes: number }[];
  way: 'beside' | 'delete_first';
  defineFromState: boolean;
  /** The VM as the check found it; null: it was gone. The core expects it `shut off` (or still gone) before each change. */
  vmToday: VmInfo | null;
}

/**
 * Each phase is written before the step it names (so it may have begun when the app died). Memo: restoring (restic
 * writes into the helper folders), deleting (the old files may be being deleted), swapping (renames may have begun),
 * small_files, define. File: planned, deleted (the old file is gone), swapping (its rename may have happened: decided by
 * whether `temp` is still there), swapped.
 */
export interface VmRestoreMemo {
  runId: string; uuid: string; name: string; itemId: string | null; way: 'beside' | 'delete_first';
  phase: 'restoring' | 'swapping' | 'deleting' | 'small_files' | 'define';
  files: { final: string; temp: string; phase: 'planned' | 'swapping' | 'swapped' | 'deleted' }[];
}

/** The disk as this file uses it for writing; tests put a stand-in around the real one. */
export interface VmRestoreDisk {
  lstat(p: string): Promise<Stats>;
  /** Replaces a file at `to` in one step. */
  rename(from: string, to: string): Promise<void>;
  /** One file: `fsp.rm` without recursive, which follows no link (a link would itself be removed, never its target). */
  rm(p: string): Promise<void>;
  /** One folder, never its parents; EEXIST when anything lies there. */
  mkdir(p: string, mode: number): Promise<void>;
  /** An empty folder only. */
  rmdir(p: string): Promise<void>;
  readdir(p: string): Promise<string[]>;
}

/** The real disk; every call through the module object at the time of the call, so a spy on fsp sees it. */
export const REAL_VM_DISK: VmRestoreDisk = {
  lstat: (p) => fsp.lstat(p),
  rename: (from, to) => fsp.rename(from, to),
  rm: (p) => fsp.rm(p),
  mkdir: async (p, mode) => {
    await fsp.mkdir(p, { mode });
  },
  rmdir: (p) => fsp.rmdir(p),
  readdir: (p) => fsp.readdir(p),
};

export interface VmApplyDeps {
  restic: Pick<ResticClient, 'restore' | 'dump'>; repo: RepoAccess; settings: SettingsStore; vms: VmStore;
  engine: VmEngine; dataRoot: string; metaRoot: string; limits: Limits; log?: (line: string) => void; now?: () => Date;
  /** Tests: Platte; ohne sie fsp (rename, rm, mkdir, lstat). */
  disk?: VmRestoreDisk;
  /** The kind of the target, for restic's limits (the silence of a restore, the time of the dumps of the small files). */
  targetKind: TargetKind;
  /** META_ROOT must be memory before the description with passwords, NVRAM and TPM keys are written (as the hold). */
  checkTmpfs: boolean;
}

export type VmApplyEnd =
  | { kind: 'done'; defined: boolean }
  /**
   * Vor dem ersten Ersetzen/Löschen abgebrochen oder gescheitert; die VM ist unverändert, das Merkblatt geleert.
   * started: die VM lief, als der Kern vor einem Schritt nachsah (B1); er hat sie gelassen, wie sie war.
   */
  | { kind: 'untouched'; started?: true }
  /**
   * Nach dem ersten Ersetzen oder Löschen gescheitert: back/notYet sind Dateinamen; tpmFailed: der TPM-Zustand ließ sich
   * nicht zurücklegen. restore_incomplete_at ist gesetzt; das Merkblatt bleibt offen, bis der Aufrufer die VM von der
   * Absturzliste genommen hat (`held.keepOff()`) und es mit closeVmRestoreMemo schließt.
   */
  | { kind: 'left_off'; back: string[]; notYet: string[]; tpmFailed: boolean; started?: true };

/** The fewest parts a disk file has below dataRoot: `/mnt/user/domains` is a whole share, never a place. */
const PLACE_DEPTH_MIN = 3;
/** The fewest parts of a folder the app may make missing folders below: the share (`/mnt/user/domains`) must be there. */
const MAKE_BELOW_DEPTH_MIN = 2;
const HELPER_PREFIX = '.ub-zurueck-';
/** A run's id as the name of a helper folder may take its first 8 characters from. */
const RUN_ID = /^[A-Za-z0-9-]{8,}$/;
/** The folder of the restore below META_ROOT (VP13) and the one of the backup in the state (VP20). */
const RESTORE_ROOT = 'vm-restore';
const BACKUP_ROOT = 'vm';

/**
 * The helper folder of the n-th file of a run (n from 1) beside it: exactly `.ub-zurueck-`, the first 8 characters of
 * the run's id, `-` and n. One folder per file: a file found on /mnt/diskN and a missing one of the same folder written
 * through /mnt/user would otherwise meet in one folder of the merged view.
 */
function helperNameOf(runId: string, n: number): string {
  return `${HELPER_PREFIX}${runId.slice(0, 8)}-${n}`;
}
/** How often a check in the swap that ran into its time limit is tried again before it counts as a failure. */
const SWAP_CHECK_RETRIES = 3;

// ---------------------------------------------------------------------------------------------------------------------
// The memo.

const MEMO_PHASES: readonly string[] = ['restoring', 'swapping', 'deleting', 'small_files', 'define'];
const FILE_PHASES: readonly string[] = ['planned', 'swapping', 'swapped', 'deleted'];

function parseMemo(raw: string): VmRestoreMemo | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const m = value as Record<string, unknown>;
  if (typeof m.runId !== 'string' || !RUN_ID.test(m.runId) || typeof m.uuid !== 'string' || !UUID_PATTERN.test(m.uuid)
    || typeof m.name !== 'string' || (m.itemId !== null && typeof m.itemId !== 'string')
    || (m.way !== 'beside' && m.way !== 'delete_first') || typeof m.phase !== 'string' || !MEMO_PHASES.includes(m.phase)
    || !Array.isArray(m.files)) return null;
  const files: VmRestoreMemo['files'] = [];
  for (const f of m.files as unknown[]) {
    if (typeof f !== 'object' || f === null) return null;
    const e = f as Record<string, unknown>;
    if (typeof e.final !== 'string' || typeof e.temp !== 'string' || typeof e.phase !== 'string' || !FILE_PHASES.includes(e.phase)) return null;
    files.push({ final: e.final, temp: e.temp, phase: e.phase as VmRestoreMemo['files'][number]['phase'] });
  }
  return {
    runId: m.runId, uuid: m.uuid, name: m.name, itemId: m.itemId as string | null, way: m.way,
    phase: m.phase as VmRestoreMemo['phase'], files,
  };
}

/** Das offene Merkblatt; null, wenn keins da ist oder es sich nicht lesen lässt. */
export function readVmRestoreMemo(settings: SettingsStore): VmRestoreMemo | null {
  const raw = settings.get(VM_RESTORE_SETTING);
  return raw === null ? null : parseMemo(raw);
}

/** Schließt das Merkblatt: das letzte Wort des Aufrufers nach `left_off`, sobald die VM die Absturzliste verlassen hat. */
export function closeVmRestoreMemo(settings: SettingsStore): void {
  settings.delete(VM_RESTORE_SETTING);
}

/** A field of a memo that is otherwise unreadable, when it can still be had. */
function fieldOf(raw: string, field: 'uuid' | 'name' | 'itemId'): string | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const one = (value as Record<string, unknown>)[field];
    return typeof one === 'string' && one !== '' ? one : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers.

function codeOf(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** What may go into a log line about an error: op and kind of virsh, the reason of our own errors, else a code or name. */
function errorName(err: unknown): string {
  if (err instanceof VirshError) return `${err.op} ${err.kind}`;
  if (err instanceof PlaceRefused) return `PlaceRefused ${err.why}`;
  if (err instanceof SmallFileError) return `${err.kind} ${err.reason}`;
  if (err instanceof ResticError) return `restic ${err.command} ${err.kind}`;
  return codeOf(err) ?? (err instanceof Error ? err.name : typeof err);
}

function safeLog(log: ((line: string) => void) | undefined): (line: string) => void {
  return (line) => {
    try {
      log?.(line);
    } catch {
      // a failing logger must not break the work
    }
  };
}

/** A disk call that writes: no limit (a rename given up on could still happen later), counted, never refused. */
function write<T>(work: () => Promise<T>): Promise<T> {
  return fileCall(work, undefined, { refuse: false });
}

/** A disk call that only reads: under the limit of a file access (and `signal`), never refused. */
function read<T>(work: () => Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return fileCall(work, limitSignal(ms, signal), { refuse: false });
}

/** The place is not one the app may touch, or not as the check found it. The message and `why` name no path. */
class PlaceRefused extends Error {
  readonly why: string;

  constructor(why: string) {
    super(`vm restore: place refused (${why})`);
    this.name = 'PlaceRefused';
    this.why = why;
  }
}

/** A check in the swap: one that ran into its time limit (a drive spinning up, a busy shfs) is tried again. */
async function patiently<T>(work: () => Promise<T>): Promise<T> {
  for (let again = 0; ; again++) {
    try {
      return await work();
    } catch (err) {
      if (!(err instanceof TimeLimitError) || again >= SWAP_CHECK_RETRIES) throw err;
    }
  }
}

/** The parts of `p` below dataRoot; PlaceRefused for a path outside, not absolute, not clean, or dataRoot itself. */
function partsBelow(dataRoot: string, p: string): string[] {
  let checked: string;
  try {
    checked = resolveInside(dataRoot, p);
  } catch (err) {
    if (err instanceof PathError) throw new PlaceRefused('outside');
    throw err;
  }
  // Only a clean path: `a/../b` or a trailing separator is not what the check looked at.
  if (checked !== p) throw new PlaceRefused('not clean');
  const rel = path.relative(path.resolve(dataRoot), checked);
  if (rel === '') throw new PlaceRefused('the root');
  return rel.split(/[\\/]+/);
}

interface PlaceLook {
  now: 'file' | 'missing';
  /** Size of the file at the place; null when missing. */
  size: number | null;
  /** The deepest folder on the way that is there (the parent when the place is a file). */
  existing: string;
}

/**
 * THE rule before every rename and delete (global constraints, „Die App ersetzt und löscht nur, was sie selbst geprüft
 * hat“): at least three parts below dataRoot; every part from dataRoot down looked at with lstat, never following a
 * link: a link anywhere on the way or at the place, something on the way that is no folder, or at the place something
 * that is no plain file, is refused; no marker file at the deepest existing folder or above it. Only reads.
 */
async function checkedPlace(dataRoot: string, disk: VmRestoreDisk, file: string, ms: number, signal?: AbortSignal): Promise<PlaceLook> {
  const parts = partsBelow(dataRoot, file);
  if (parts.length < PLACE_DEPTH_MIN) throw new PlaceRefused('a whole share');
  if (parts[parts.length - 1] === SKIP_MARKER) throw new PlaceRefused('the marker');
  const root = path.resolve(dataRoot);
  let at = root;
  let existing = root;
  let look: PlaceLook | null = null;
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part);
    let stats: Stats;
    try {
      stats = await read(() => disk.lstat(at), ms, signal);
    } catch (err) {
      const code = codeOf(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        look = { now: 'missing', size: null, existing };
        break;
      }
      throw err;
    }
    if (stats.isSymbolicLink()) throw new PlaceRefused('a link');
    const last = i === parts.length - 1;
    if (last) {
      if (!stats.isFile()) throw new PlaceRefused('no plain file');
      look = { now: 'file', size: stats.size, existing };
    } else {
      if (!stats.isDirectory()) throw new PlaceRefused('no folder on the way');
      existing = at;
    }
  }
  if (look === null) throw new PlaceRefused('no place');
  // A target or the app's data folder (a marker file at the folder or above it) is never written into.
  if ((await read(() => markedFolder(root, look.existing), ms, signal)) !== null) throw new PlaceRefused('marked');
  return look;
}

/** lstat as a plain answer: missing, a folder, a plain file (with size) or anything else; errors but ENOENT are thrown. */
async function typeAt(disk: VmRestoreDisk, p: string, ms: number, signal?: AbortSignal): Promise<{ type: 'missing' | 'dir' | 'file' | 'other'; size: number }> {
  try {
    const stats = await read(() => disk.lstat(p), ms, signal);
    if (stats.isSymbolicLink()) return { type: 'other', size: 0 };
    if (stats.isDirectory()) return { type: 'dir', size: 0 };
    return stats.isFile() ? { type: 'file', size: stats.size } : { type: 'other', size: 0 };
  } catch (err) {
    const code = codeOf(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { type: 'missing', size: 0 };
    throw err;
  }
}

/**
 * The helper folder of the memo file at `index` (from 0), when it is one the app may remove: `dirname(temp)` is exactly
 * `.ub-zurueck-<8>-<index + 1>` of the memo's run in the parent of `final`, at least three parts below dataRoot, no link
 * on the way. Null otherwise.
 */
async function helperOfMemoFile(dataRoot: string, disk: VmRestoreDisk, runId: string, index: number,
  file: { final: string; temp: string }, signal?: AbortSignal): Promise<string | null> {
  try {
    const helper = path.dirname(file.temp);
    if (path.basename(helper) !== helperNameOf(runId, index + 1) || path.dirname(helper) !== path.dirname(file.final)) return null;
    // Clean paths below dataRoot only; the helper itself at least three parts down (never a share or a drive).
    partsBelow(dataRoot, file.temp);
    partsBelow(dataRoot, file.final);
    const parts = partsBelow(dataRoot, helper);
    if (parts.length < PLACE_DEPTH_MIN) return null;
    let at = path.resolve(dataRoot);
    for (const part of parts) {
      at = path.join(at, part);
      const now = await typeAt(disk, at, FILE_ACCESS_MS, signal);
      if (now.type === 'missing') return helper;
      if (now.type !== 'dir') return null;
    }
    return helper;
  } catch (err) {
    if (err instanceof PlaceRefused) return null;
    throw err;
  }
}

/**
 * Removes a helper folder the memo names, when it is empty or holds only the memo's own files (plain files whose names
 * the memo gives as `temp` in it): those are unlinked, then the folder. Anything else in it: it stays (logged). Never
 * throws for the disk; an abort of `signal` is passed on.
 */
async function removeHelper(dataRoot: string, disk: VmRestoreDisk, helper: string, own: ReadonlySet<string>,
  log: (line: string) => void, signal?: AbortSignal): Promise<void> {
  try {
    const there = await typeAt(disk, helper, FILE_ACCESS_MS, signal);
    if (there.type === 'missing') return;
    if (there.type !== 'dir') {
      log('Ganze VM: ein Hilfsordner ist kein Ordner; er bleibt');
      return;
    }
    const names = await read(() => disk.readdir(helper), FILE_ACCESS_MS, signal);
    const strange = names.filter((name) => !own.has(name));
    if (strange.length > 0) {
      log(`Ganze VM: ein Hilfsordner enthält ${strange.length} fremde Einträge; er bleibt`);
      return;
    }
    for (const name of names) {
      const file = path.join(helper, name);
      // Checked again right before: the helper's own file, a plain file, never a link or a folder.
      if ((await typeAt(disk, file, FILE_ACCESS_MS, signal)).type !== 'file') {
        log('Ganze VM: im Hilfsordner liegt etwas anderes als eine Datei; er bleibt');
        return;
      }
      partsBelow(dataRoot, file);
      await write(() => disk.rm(file));
    }
    await write(() => disk.rmdir(helper));
  } catch (err) {
    if (signal?.aborted) throw err;
    log(`Ganze VM: Hilfsordner nicht entfernt (${errorName(err)})`);
  }
}

/**
 * Removes every helper folder the memo names (each validated for its position, with only its own file). `tolerant`: a
 * disk error at one helper is logged and that helper stays (an abort is passed on); otherwise it is thrown.
 */
async function removeMemoHelpers(dataRoot: string, disk: VmRestoreDisk, memo: Pick<VmRestoreMemo, 'runId' | 'files'>,
  log: (line: string) => void, signal: AbortSignal | undefined, tolerant: boolean): Promise<void> {
  for (const [i, file] of memo.files.entries()) {
    try {
      const helper = await helperOfMemoFile(dataRoot, disk, memo.runId, i, file, signal);
      if (helper === null) {
        log('Ganze VM: ein Hilfsordner des Merkblatts liegt nicht, wo die App ihn anlegt; er bleibt');
        continue;
      }
      await removeHelper(dataRoot, disk, helper, new Set([path.basename(file.temp)]), log, signal);
    } catch (err) {
      if (!tolerant || signal?.aborted) throw err;
      log(`Ganze VM: ein Hilfsordner ließ sich nicht prüfen (${errorName(err)}); er bleibt`);
    }
  }
}

/** The files back and not yet back, by the memo and the disk (VP25): back is a swapping or swapped file whose temp is gone. */
async function backAndNotYet(disk: VmRestoreDisk, files: VmRestoreMemo['files'], signal?: AbortSignal): Promise<{ back: string[]; notYet: string[]; isBack: boolean[] }> {
  const back: string[] = [];
  const notYet: string[] = [];
  const isBack: boolean[] = [];
  for (const file of files) {
    let gone = false;
    if (file.phase === 'swapping' || file.phase === 'swapped') {
      try {
        gone = (await typeAt(disk, file.temp, FILE_ACCESS_MS, signal)).type === 'missing';
      } catch (err) {
        if (signal?.aborted) throw err;
        gone = false;
      }
    }
    (gone ? back : notYet).push(path.basename(file.final));
    isBack.push(gone);
  }
  return { back, notYet, isBack };
}

/** The bytes of a dump, at most `max`; throws above it or when the dump fails (restic's text goes nowhere). */
async function readDump(call: DumpCall, max: number): Promise<Buffer> {
  let failure: unknown = null;
  const ended = call.done.then(() => true, (err: unknown) => {
    failure = err;
    return false;
  });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of call.stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > max) {
        call.stream.destroy();
        await ended;
        throw new RangeError('vm restore: a file of the state is too big');
      }
      chunks.push(bytes);
    }
  } catch (err) {
    await ended;
    throw failure ?? err;
  }
  if (!(await ended)) throw failure ?? new Error('vm restore: dump failed');
  return Buffer.concat(chunks);
}

/** A part of a relative path of the state's folder: no empty part, no `.`/`..`, no back slash or NUL. */
function plainParts(rel: string): string[] {
  const parts = rel.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || /[\\\0]/.test(part))) throw new Error('vm restore: not a plain path');
  return parts;
}

// ---------------------------------------------------------------------------------------------------------------------
// The run.

interface FilePlan {
  statePath: string;
  final: string;
  helper: string;
  temp: string;
  existsNow: boolean;
  /** The size of the file in the state (manifest). */
  stateSize: number;
  /** This call deleted the old file (delete_first): the phase it goes back to when its rename did not happen. */
  deleted: boolean;
}

interface Ctx {
  deps: VmApplyDeps;
  plan: VmApplyPlan;
  disk: VmRestoreDisk;
  memo: VmRestoreMemo;
  files: FilePlan[];
  log: (line: string) => void;
  now: () => Date;
  record: VmHoldRecord;
  /** Helper folders this call made (only those are removed at its end). */
  madeHelpers: Set<string>;
  /** Folders on the way to a place this call made, in the order made. */
  madeParents: string[];
  /** A rename or a delete happened (or putSmallFiles began): from here on the VM is not unchanged. */
  touched: boolean;
  /** This call wrote the memo (only then it may clear it). */
  memoSaved: boolean;
}

function save(ctx: Ctx): void {
  ctx.deps.settings.set(VM_RESTORE_SETTING, JSON.stringify(ctx.memo));
  ctx.memoSaved = true;
}

function step(ctx: Ctx, level: StepLevel, code: StepCode, data: Record<string, string | number | null> = {}): void {
  try {
    ctx.record.step(level, code, ctx.plan.name, data, null);
  } catch (err) {
    ctx.log(`Ganze VM: Schritt ${code} nicht geschrieben (${errorName(err)})`);
  }
}

/** The plan as the core works with it; throws (nothing touched) when it is not one the core may follow. */
function filesOf(deps: VmApplyDeps, plan: VmApplyPlan, runId: string): FilePlan[] {
  if (!RUN_ID.test(runId)) throw new Error('vm restore: not a run id');
  if (typeof plan.uuid !== 'string' || !UUID_PATTERN.test(plan.uuid) || plan.manifest.uuid !== plan.uuid) throw new Error('vm restore: not this VM');
  if (plan.way !== 'beside' && plan.way !== 'delete_first') throw new Error('vm restore: no way');
  // The fence (A11), before anything is touched: every place a small file goes to through a libvirt pool.
  const { smallFiles, tpm } = plan.manifest;
  const poolPlaces = [...smallFiles.map((file) => file.serverPath), ...(tpm === null ? [] : [tpm.dir, ...(tpm.source === null ? [] : [tpm.source.path])])];
  if (poolPlaces.some((place) => !inPoolPlaces(place))) throw new PlaceRefused('a small file outside the places of libvirt');
  // The files come from the state's manifest (read by the server), never from anywhere else.
  const inState = new Map<string, number>();
  for (const disk of plan.manifest.disks) for (const link of disk.chain) inState.set(link.path, link.sizeBytes);
  const out: FilePlan[] = [];
  const finals = new Set<string>();
  const stateKeys = new Set<string>();
  for (const [i, file] of plan.files.entries()) {
    const stateSize = inState.get(file.statePath);
    if (stateSize === undefined) throw new PlaceRefused('not in the manifest');
    const parts = partsBelow(deps.dataRoot, file.realPath);
    if (parts.length < PLACE_DEPTH_MIN) throw new PlaceRefused('a whole share');
    if (finals.has(file.realPath)) throw new PlaceRefused('twice');
    finals.add(file.realPath);
    // The real place keeps the name of the state's file (realPlaceOf changes only the way): restic writes that name.
    const name = path.basename(file.statePath);
    if (name === '' || name === '.' || name === '..' || name !== path.basename(file.realPath)) throw new PlaceRefused('another name');
    const key = path.resolve(file.statePath);
    if (stateKeys.has(key)) throw new PlaceRefused('a file of the state twice');
    stateKeys.add(key);
    const helperDir = path.join(path.dirname(file.realPath), helperNameOf(runId, i + 1));
    out.push({
      statePath: file.statePath, final: file.realPath, helper: helperDir, temp: path.join(helperDir, name),
      existsNow: file.existsNow === true, stateSize, deleted: false,
    });
  }
  // Every link of every chain of the state, none left out (whole-check names each one, by path.resolve as here): a
  // qcow2 overlay without its backing file, or one disk of two, is not a whole VM.
  const chainKeys = new Set(plan.manifest.disks.flatMap((disk) => disk.chain.map((link) => path.resolve(link.path))));
  if (chainKeys.size !== stateKeys.size || [...chainKeys].some((key) => !stateKeys.has(key))) throw new PlaceRefused('not the whole state');
  return out;
}

/** The place as the check found it: a plain file when it was there, nothing when not; a missing parent only below a share. */
async function placeAsChecked(ctx: Ctx, file: FilePlan, expect: 'file' | 'missing', signal?: AbortSignal): Promise<PlaceLook> {
  const look = await checkedPlace(ctx.deps.dataRoot, ctx.disk, file.final, ctx.deps.limits.fileAccessMs, signal);
  if (look.now !== expect) throw new PlaceRefused('changed since the check');
  if (look.now === 'missing' && look.existing !== path.dirname(file.final)) {
    // The folder of the file is missing (a VM deleted with its folder): it may be made, but never a share or a drive.
    if (partsBelow(ctx.deps.dataRoot, look.existing).length < MAKE_BELOW_DEPTH_MIN) throw new PlaceRefused('no share');
  }
  return look;
}

/**
 * The folder of the file, made one folder at a time below the deepest existing one when missing (VP26). Runs before any
 * delete, so the place is still as the check found it.
 */
async function makeParent(ctx: Ctx, file: FilePlan, signal: AbortSignal): Promise<void> {
  const look = await placeAsChecked(ctx, file, file.existsNow ? 'file' : 'missing', signal);
  const parent = path.dirname(file.final);
  if (look.existing === parent) return;
  const missing = path.relative(look.existing, parent).split(/[\\/]+/);
  let at = look.existing;
  for (const part of missing) {
    at = path.join(at, part);
    await write(() => ctx.disk.mkdir(at, 0o777));
    ctx.madeParents.push(at);
  }
}

/** The file's own helper folder beside it, made by this call (exclusively: EEXIST when anything lies there). */
async function makeHelper(ctx: Ctx, file: FilePlan): Promise<void> {
  await write(() => ctx.disk.mkdir(file.helper, 0o700));
  ctx.madeHelpers.add(file.helper);
}

/** restic writes the file of the state into its helper folder (P48 with --sparse); then it must be the state's file. */
async function restoreOne(ctx: Ctx, file: FilePlan, onProgress: ((p: RestoreProgress) => void) | undefined, signal: AbortSignal): Promise<void> {
  const { restic, repo, limits } = ctx.deps;
  const kind = ctx.deps.targetKind;
  const outcome = await restic.restore(
    repo, ctx.plan.stateId, treePathOf(path.dirname(file.statePath)), [`/${path.basename(file.statePath)}`], file.helper, 'never',
    { silenceMs: limits.of('restoreSilence', kind), verifyMs: limits.verifyMs, sparse: true, ...(onProgress === undefined ? {} : { onProgress }) },
    signal,
  );
  if (outcome.failedCount > 0 || outcome.failed.length > 0) throw new RestoreIncomplete();
  await checkTemp(ctx, file, signal);
}

/** restic ended without its check: a file had an error line. */
class RestoreIncomplete extends Error {
  constructor() {
    super('vm restore: restic named a failed file');
    this.name = 'RestoreIncomplete';
  }
}

/** The restored file in the helper folder: a plain file of the state's size in a real folder (no link). */
async function checkTemp(ctx: Ctx, file: FilePlan, signal?: AbortSignal): Promise<void> {
  const ms = ctx.deps.limits.fileAccessMs;
  if ((await typeAt(ctx.disk, file.helper, ms, signal)).type !== 'dir') throw new PlaceRefused('the helper folder');
  const temp = await typeAt(ctx.disk, file.temp, ms, signal);
  if (temp.type !== 'file' || temp.size !== file.stateSize) throw new PlaceRefused('not the state\'s file');
}

/** One step of restic failed: what the restore code of the app records, never restic's text (global constraints). */
function tellRestic(ctx: Ctx, err: unknown): void {
  ctx.log(`Ganze VM: Zurückholen einer Plattendatei gescheitert (${errorName(err)})`);
  if (err instanceof RestoreVerifyError) {
    step(ctx, 'error', 'restore_verify_failed');
    return;
  }
  if (err instanceof ResticError) {
    const reason = err.kind === 'cancelled' ? 'other' : err.kind;
    step(ctx, 'error', 'restore_failed', err.limitMs === null ? { reason } : { reason, limitSeconds: Math.round(err.limitMs / 1000) });
    return;
  }
  step(ctx, 'error', 'restore_failed', { reason: 'other' });
}

/** <META_ROOT>/vm-restore/<uuid>/ with vm.xml, manifest.json and the small files of the state (Ablauf 1). Nothing touched yet. */
async function layReady(ctx: Ctx, place: VmMetaPlace, signal: AbortSignal): Promise<string> {
  const { deps, plan } = ctx;
  const kind = deps.targetKind;
  const fromState = (rel: string, max: number): Promise<Buffer> => {
    const file = path.join(deps.metaRoot, BACKUP_ROOT, plan.uuid, ...plainParts(rel));
    const call = deps.restic.dump(deps.repo, plan.stateId, treePathOf(file), deps.limits.downloadSilenceMs,
      limitSignal(deps.limits.of('listDir', kind), signal));
    return readDump(call, max);
  };
  const xml = (await fromState(VM_XML_FILE, VM_DESCRIPTION_MAX_BYTES)).toString('utf8');
  // The description that is defined must be this VM's (an error names no content).
  if (plan.defineFromState) domainOf(xml, plan.uuid);
  const dir = await startVmMeta(place, plan.uuid, xml);
  await writeManifest(dir, plan.manifest);
  const sums = { nvram: 0, tpm: 0 };
  const made = new Set<string>();
  for (const entry of plan.manifest.smallFiles) {
    // Unraid's snapshot file is never put back (VD11).
    if (entry.kind === 'snapshotdb') continue;
    sums[entry.kind] += entry.sizeBytes;
    if (sums.nvram > VM_NVRAM_MAX_BYTES || sums.tpm > VM_TPM_MAX_BYTES) throw new RangeError('vm restore: small files too big');
    const parts = plainParts(entry.file);
    const bytes = await fromState(entry.file, entry.kind === 'nvram' ? VM_NVRAM_MAX_BYTES : VM_TPM_MAX_BYTES);
    // putSmallFiles takes only a file of exactly the manifest's size; a mismatch is found here, while nothing is touched.
    if (bytes.length !== entry.sizeBytes) throw new RangeError('vm restore: a small file differs from the manifest');
    await writeSmall(dir, parts, bytes, made);
  }
  await checkMetaSize(dir);
  return dir;
}

/** A file below the restore folder: its folders 0700 (not recursive), the file new (wx) and 0600. */
async function writeSmall(dir: string, parts: string[], bytes: Buffer, made: Set<string>): Promise<void> {
  await write(async () => {
    let at = dir;
    for (const part of parts.slice(0, -1)) {
      at = path.join(at, part);
      if (!made.has(at)) {
        await fsp.mkdir(at, { mode: 0o700 });
        await fsp.chmod(at, 0o700);
        made.add(at);
      }
    }
    const file = path.join(at, parts[parts.length - 1]!);
    const handle = await fsp.open(file, 'wx', 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
  });
}

/** restore_incomplete_at of the VM's entry; an entry without a row (a removed VM, VD33) gets none. Never throws. */
function markIncomplete(ctx: Ctx, at: string | null): void {
  try {
    const item = ctx.deps.vms.byUuid(ctx.plan.uuid);
    if (item === null || item.id !== ctx.plan.itemId) return;
    ctx.deps.vms.markRestoreIncomplete(item.id, at);
  } catch (err) {
    ctx.log(`Ganze VM: Vermerk „unvollständig“ nicht geschrieben (${errorName(err)})`);
  }
}

function clearMemo(ctx: Ctx): void {
  try {
    ctx.deps.settings.delete(VM_RESTORE_SETTING);
  } catch (err) {
    ctx.log(`Ganze VM: Merkblatt nicht geleert (${errorName(err)})`);
  }
}

/** The end after a failure or a cancel: untouched before the first rename or delete, left_off after it. */
async function failedEnd(ctx: Ctx, opts: { tpmFailed?: boolean; started?: boolean } = {}): Promise<VmApplyEnd> {
  const tpmFailed = opts.tpmFailed === true;
  if (!ctx.touched) return opts.started === true ? { kind: 'untouched', started: true } : { kind: 'untouched' };
  markIncomplete(ctx, ctx.now().toISOString());
  const { back, notYet, isBack } = await backAndNotYet(ctx.disk, ctx.memo.files);
  // The helper folders go at the end of this call; the memo stays open for the caller. It must then say what the disk
  // says now (a `swapping` file is decided by its temp, which is about to go): back → swapped; a swapping one that is
  // not back gets the phase it had before (deleted when this call deleted its old file, else planned), so a VM with a
  // deleted disk is never taken for unchanged. When it cannot be written, the next start may misjudge it; logged.
  let changed = false;
  for (const [i, file] of ctx.memo.files.entries()) {
    if (file.phase !== 'swapping') continue;
    file.phase = isBack[i] === true ? 'swapped' : ctx.files[i]?.deleted === true ? 'deleted' : 'planned';
    changed = true;
  }
  if (changed) saveBefore(ctx);
  return opts.started === true ? { kind: 'left_off', back, notYet, tpmFailed, started: true } : { kind: 'left_off', back, notYet, tpmFailed };
}

/**
 * B1: the VM as the plan expects it: `shut off`, or absent when the check found it gone. `started`: anything else (it
 * runs, is paused, crashed, is there again or was removed). `no_answer`: libvirt did not answer within its time.
 */
async function vmAsPlanned(ctx: Ctx): Promise<'as_planned' | 'started' | 'no_answer'> {
  // Only the call's own limit: from the swap on a cancel is not looked at, and the answer is needed either way.
  try {
    const state = await ctx.deps.engine.state(ctx.plan.uuid, limitSignal(ctx.deps.limits.vm.virshCallMs));
    return ctx.plan.vmToday !== null && state === 'shut off' ? 'as_planned' : 'started';
  } catch (err) {
    if (err instanceof VirshError && err.kind === 'not_found') return ctx.plan.vmToday === null ? 'as_planned' : 'started';
    ctx.log(`Ganze VM: Zustand der VM nicht erfragt (${errorName(err)})`);
    return 'no_answer';
  }
}

/** The end when the VM is not as planned: untouched (left as it is) before the first change, left_off after it. */
function notAsPlanned(ctx: Ctx, now: 'started' | 'no_answer'): Promise<VmApplyEnd> {
  if (now === 'started') ctx.log('Ganze VM: die VM wurde während des Zurückspielens gestartet; die App ersetzt nichts weiter');
  return failedEnd(ctx, { started: now === 'started' });
}

/** Whether `p` is still a plain file of that type; false also when it cannot be looked at (then it may have changed). */
async function stillA(ctx: Ctx, p: string, type: 'file'): Promise<boolean> {
  try {
    return (await typeAt(ctx.disk, p, ctx.deps.limits.fileAccessMs)).type === type;
  } catch {
    return false;
  }
}

/** The old file of the i-th file is gone: the VM is changed, the memo says so. False (logged) when it cannot be written. */
function markDeleted(ctx: Ctx, i: number): boolean {
  ctx.touched = true;
  ctx.files[i]!.deleted = true;
  ctx.memo.files[i]!.phase = 'deleted';
  return saveBefore(ctx);
}

/** Saves the memo before a step; false (logged) when it cannot be written: the step must not follow. */
function saveBefore(ctx: Ctx): boolean {
  try {
    save(ctx);
    return true;
  } catch (err) {
    ctx.log(`Ganze VM: Merkblatt nicht geschrieben (${errorName(err)}); nichts weiter angefasst`);
    return false;
  }
}

/**
 * Ablauf (Design 9 „Ablauf“ 1, 4 bis 8, 10): (1) the restore folder below META_ROOT; (2) the memo `restoring` with every
 * file `planned`; the folders of every file and its own helper folder made; delete_first: the memo `deleting`, each
 * file that is there checked and deleted, its phase `deleted`;
 * (3) each file restored into its helper folder; (4) the memo `swapping`, each file `swapping`, checked, renamed,
 * `swapped`; the helper folders removed; (5) `small_files`; (6) `define`; (7) memo cleared, restore_incomplete_at
 * cleared; (8) at every end the restore folder and the helper folders this call made go.
 */
export async function applyVmWhole(deps: VmApplyDeps, plan: VmApplyPlan,
  ctx: { runId: string; record: VmHoldRecord; onProgress?: (p: RestoreProgress) => void }, signal: AbortSignal): Promise<VmApplyEnd> {
  const log = safeLog(deps.log);
  const now = deps.now ?? (() => new Date());
  const disk = deps.disk ?? REAL_VM_DISK;

  try {
    const open = deps.settings.get(VM_RESTORE_SETTING);
    if (open !== null) {
      // The VM of the open memo by its name only, so that the cause can be found (the end stays untouched).
      const other = fieldOf(open, 'name') ?? 'unbekannt';
      log(`Ganze VM: ein anderes Zurückspielen (VM „${other}“) ist nicht abgeschlossen; nichts angefasst`);
      return { kind: 'untouched' };
    }
  } catch (err) {
    log(`Ganze VM: Merkblatt nicht gelesen (${errorName(err)}); nichts angefasst`);
    return { kind: 'untouched' };
  }

  let files: FilePlan[];
  try {
    files = filesOf(deps, plan, ctx.runId);
  } catch (err) {
    log(`Ganze VM: der Plan passt nicht (${errorName(err)}); nichts angefasst`);
    return { kind: 'untouched' };
  }

  const c: Ctx = {
    deps, plan, disk, files, log, now, record: ctx.record, madeHelpers: new Set(), madeParents: [], touched: false, memoSaved: false,
    memo: {
      runId: ctx.runId, uuid: plan.uuid, name: plan.name, itemId: plan.itemId, way: plan.way, phase: 'restoring',
      files: files.map((file) => ({ final: file.final, temp: file.temp, phase: 'planned' as const })),
    },
  };
  const place: VmMetaPlace = { root: path.join(deps.metaRoot, RESTORE_ROOT), checkTmpfs: deps.checkTmpfs };

  let end: VmApplyEnd;
  try {
    end = await work(c, place, ctx.onProgress, signal);
  } catch (err) {
    // Nothing above should throw; if it does, it ends like any failure.
    log(`Ganze VM: unerwartet beendet (${errorName(err)})`);
    end = await failedEnd(c).catch(() => (c.touched ? { kind: 'left_off' as const, back: [], notYet: [], tpmFailed: false } : { kind: 'untouched' as const }));
  }
  // (8) At every end: the restore folder (description, NVRAM, TPM state) and the helper folders this call made.
  await removeVmMeta(place, plan.uuid, log);
  for (const [i, file] of files.entries()) {
    if (!c.madeHelpers.has(file.helper)) continue;
    // The same rule as at the start of the app: only the memo's helper of this position, never through a link on the way.
    const checked = await helperOfMemoFile(deps.dataRoot, disk, ctx.runId, i, { final: file.final, temp: file.temp }).catch(() => null);
    if (checked !== file.helper) {
      log('Ganze VM: der Weg zu einem Hilfsordner ist nicht mehr, wie die App ihn anlegte; er bleibt');
      continue;
    }
    await removeHelper(deps.dataRoot, disk, file.helper, new Set([path.basename(file.temp)]), log);
  }
  if (end.kind === 'untouched') {
    // Unchanged: folders this call made on the way go again when they are empty (deepest first), then its memo.
    for (const dir of [...c.madeParents].reverse()) await write(() => disk.rmdir(dir)).catch(() => undefined);
    if (c.memoSaved) clearMemo(c);
  }
  return end;
}

async function work(c: Ctx, place: VmMetaPlace, onProgress: ((p: RestoreProgress) => void) | undefined, signal: AbortSignal): Promise<VmApplyEnd> {
  const { deps, plan, files, log } = c;

  // Before anything: every place is still as the check found it (read only).
  try {
    for (const file of files) await placeAsChecked(c, file, file.existsNow ? 'file' : 'missing', signal);
  } catch (err) {
    if (signal.aborted) return { kind: 'untouched' };
    log(`Ganze VM: ein Platz ist nicht mehr, wie die Prüfung ihn fand (${errorName(err)}); nichts angefasst`);
    if (err instanceof PlaceRefused) step(c, 'error', 'whole_restore_changed');
    return { kind: 'untouched' };
  }

  // (1) The restore folder.
  let dir: string;
  try {
    dir = await layReady(c, place, signal);
  } catch (err) {
    if (!signal.aborted) log(`Ganze VM: Beschreibung und kleine Dateien nicht bereitgelegt (${errorName(err)}); nichts angefasst`);
    return { kind: 'untouched' };
  }
  if (signal.aborted) return { kind: 'untouched' };

  // (2) The memo, the folders of every file and its helper folder (they cost no space, so before any delete), then
  // (delete_first) the old files.
  if (!saveBefore(c)) return { kind: 'untouched' };
  for (const file of files) {
    if (signal.aborted) return failedEnd(c);
    try {
      await makeParent(c, file, signal);
      await makeHelper(c, file);
    } catch (err) {
      if (!signal.aborted) log(`Ganze VM: Hilfsordner nicht angelegt (${errorName(err)})`);
      return failedEnd(c);
    }
  }
  if (plan.way === 'delete_first') {
    c.memo.phase = 'deleting';
    if (!saveBefore(c)) return failedEnd(c);
    // B1: still off right before the first delete (a VM started meanwhile keeps its files).
    const now = await vmAsPlanned(c);
    if (now !== 'as_planned') return notAsPlanned(c, now);
    for (const [i, file] of files.entries()) {
      if (!file.existsNow) continue;
      if (signal.aborted) return failedEnd(c);
      try {
        await placeAsChecked(c, file, 'file', signal);
      } catch (err) {
        if (!signal.aborted) log(`Ganze VM: alte Plattendatei nicht gelöscht (${errorName(err)})`);
        return failedEnd(c);
      }
      try {
        await write(() => c.disk.rm(file.final));
      } catch (err) {
        log(`Ganze VM: alte Plattendatei nicht gelöscht (${errorName(err)})`);
        // A delete that threw counts only when the old file is gone (or cannot be looked at).
        if (!(await stillA(c, file.final, 'file'))) markDeleted(c, i);
        return failedEnd(c);
      }
      if (!markDeleted(c, i)) return failedEnd(c);
    }
    c.memo.phase = 'restoring';
    if (!saveBefore(c)) return failedEnd(c);
  }

  // (3) Every file into its helper folder.
  for (const file of files) {
    if (signal.aborted) return failedEnd(c);
    try {
      await restoreOne(c, file, onProgress, signal);
    } catch (err) {
      if (!signal.aborted) tellRestic(c, err);
      return failedEnd(c);
    }
  }
  if (signal.aborted) return failedEnd(c);

  // (4) Swap. Checked once more right before the first rename: a link put at a place since stops it here, untouched.
  const expected = (file: FilePlan): 'file' | 'missing' => (plan.way === 'beside' && file.existsNow ? 'file' : 'missing');
  try {
    for (const file of files) {
      await placeAsChecked(c, file, expected(file), signal);
      await checkTemp(c, file, signal);
    }
  } catch (err) {
    if (signal.aborted) return failedEnd(c);
    log(`Ganze VM: ein Platz änderte sich vor dem Ersetzen (${errorName(err)})`);
    if (err instanceof PlaceRefused) step(c, 'error', 'whole_restore_changed');
    return failedEnd(c);
  }
  if (signal.aborted) return failedEnd(c);
  // B1: still off right before the first rename.
  const beforeSwap = await vmAsPlanned(c);
  if (beforeSwap !== 'as_planned') return notAsPlanned(c, beforeSwap);
  c.memo.phase = 'swapping';
  if (!saveBefore(c)) return failedEnd(c);
  // From here on a cancel is not looked at: all files are swapped, then it goes on (Design 9 „Abbrechen“).
  for (const [i, file] of files.entries()) {
    try {
      c.memo.files[i]!.phase = 'swapping';
      save(c);
      // Only from the memo's helper folder, only onto the place checked right now. A check that ran into its time limit
      // is tried again: a slow drive is no reason to leave a VM half replaced.
      await patiently(() => placeAsChecked(c, file, expected(file)));
      await patiently(() => checkTemp(c, file));
    } catch (err) {
      log(`Ganze VM: Ersetzen gescheitert (${errorName(err)})`);
      if (err instanceof PlaceRefused && !c.touched) step(c, 'error', 'whole_restore_changed');
      return failedEnd(c);
    }
    try {
      await write(() => c.disk.rename(file.temp, file.final));
    } catch (err) {
      log(`Ganze VM: Ersetzen gescheitert (${errorName(err)})`);
      // A rename that threw happened only when its temp is gone (or cannot be looked at); else nothing changed by it.
      if (!(await stillA(c, file.temp, 'file'))) c.touched = true;
      return failedEnd(c);
    }
    c.touched = true;
    c.memo.files[i]!.phase = 'swapped';
    if (!saveBefore(c)) return failedEnd(c);
  }
  for (const helper of c.madeHelpers) {
    try {
      await write(() => c.disk.rmdir(helper));
      c.madeHelpers.delete(helper);
    } catch (err) {
      log(`Ganze VM: Hilfsordner nicht entfernt (${errorName(err)})`);
    }
  }

  // (5) NVRAM and TPM state through libvirt (VD8): leftover pools first (a failure is only told). B1: still off.
  const beforeSmall = await vmAsPlanned(c);
  if (beforeSmall !== 'as_planned') return notAsPlanned(c, beforeSmall);
  c.memo.phase = 'small_files';
  if (!saveBefore(c)) return failedEnd(c);
  try {
    await deps.engine.removeLeftoverPools();
  } catch (err) {
    log(`Ganze VM: übrig gebliebene vorübergehende Bereiche nicht entfernt (${errorName(err)})`);
  }
  const smallDeps = { engine: deps.engine, log, metaRoot: deps.metaRoot };
  let tpmTarget: string | null;
  try {
    tpmTarget = await tpmDirFor(smallDeps, plan.manifest, plan.uuid);
  } catch (err) {
    log(`Ganze VM: Ort des TPM-Zustands nicht gefunden (${errorName(err)})`);
    return failedEnd(c, { tpmFailed: true });
  }
  // The fence again (A11): the folder the TPM state goes into is decided only now.
  if (tpmTarget !== null && !inPoolPlaces(tpmTarget)) {
    log('Ganze VM: der Ort des TPM-Zustands liegt außerhalb der Orte, die die App über libvirt beschreibt');
    return failedEnd(c, { tpmFailed: true });
  }
  try {
    // putSmallFiles deletes, creates and uploads: once it has begun, NVRAM or TPM state on the server may be missing or
    // empty, so any failure from here on is left_off (also for a VM without a disk file, where nothing was renamed).
    c.touched = true;
    await putSmallFiles(smallDeps, plan.manifest.smallFiles, dir, tpmTarget === null ? null : { targetDir: tpmTarget });
  } catch (err) {
    log(`Ganze VM: kleine Dateien nicht zurückgelegt (${errorName(err)})`);
    return failedEnd(c, { tpmFailed: err instanceof SmallFileError && err.kind === 'tpm' });
  }

  // (6) The description from the state, only when the plan says so (VD30); the autostart as in the manifest.
  c.memo.phase = 'define';
  if (!saveBefore(c)) return failedEnd(c);
  if (plan.defineFromState) {
    // B1: still off (or still gone) right before the define.
    const beforeDefine = await vmAsPlanned(c);
    if (beforeDefine !== 'as_planned') return notAsPlanned(c, beforeDefine);
    try {
      await deps.engine.define(path.join(dir, VM_XML_FILE));
      await deps.engine.setAutostart(plan.uuid, plan.manifest.autostart);
    } catch (err) {
      log(`Ganze VM: VM nicht angelegt (${errorName(err)})`);
      return failedEnd(c);
    }
  }

  // (7) Done: the memo cleared, the mark cleared.
  clearMemo(c);
  markIncomplete(c, null);
  return { kind: 'done', defined: plan.defineFromState };
}

// ---------------------------------------------------------------------------------------------------------------------
// The way back after a crash (VP25), at the start of the app before the restart of the crash list.

/**
 * Beim Start der App, vor dem Wiederanlauf (VP25). Schreibt bei Bedarf einen Lauf recovery mit vm_restore_interrupted.
 * No memo: returns at once. Nothing swapped, swapping or deleted (memo `restoring`, or `swapping` before the first file):
 * the helper folders the memo names go, the memo is cleared, and the entry stays for the restart. Otherwise:
 * restore_incomplete_at set, the entry removed from the crash list without a start, a run `recovery` with
 * vm_restore_interrupted (back: files whose temp is gone and whose phase is swapping or swapped; not yet: the rest),
 * then the helper folders go (a disk error at one is logged, that one stays), the memo is cleared. Throws when the
 * stores cannot be written (the recovery tries again; every step is safe to repeat); the memo is cleared last.
 */
export async function undoInterruptedVmRestore(deps: {
  settings: SettingsStore; vms: VmStore; stoppedUnits: StoppedUnitStore; runs: RunStore; dataRoot: string;
  log: (line: string) => void; now?: () => Date;
}, signal?: AbortSignal): Promise<void> {
  const log = safeLog(deps.log);
  const now = deps.now ?? (() => new Date());
  const raw = deps.settings.get(VM_RESTORE_SETTING);
  if (raw === null) return;
  const memo = parseMemo(raw);
  if (memo === null) {
    const uuid = fieldOf(raw, 'uuid')?.toLowerCase() ?? null;
    if (uuid === null || !UUID_PATTERN.test(uuid)) {
      log('Ganze VM: Merkblatt unlesbar und ohne VM; gelöscht');
      deps.settings.delete(VM_RESTORE_SETTING);
      return;
    }
    // Nothing known about the files: the VM stays off.
    log('Ganze VM: Merkblatt unlesbar; die VM bleibt aus');
    keepOff(deps, { uuid, name: fieldOf(raw, 'name') ?? uuid }, [], [], now);
    deps.settings.delete(VM_RESTORE_SETTING);
    return;
  }
  if (signal?.aborted) throw signal.reason;

  const disk = REAL_VM_DISK;
  // Nothing renamed or deleted: the memo stood before the deletes (restoring) or before the first file's rename
  // (swapping with every file planned; a file's rename is always preceded by its phase swapping).
  const untouched = (memo.phase === 'restoring' || memo.phase === 'swapping') && memo.files.every((file) => file.phase === 'planned');
  if (untouched) {
    // A disk error here is thrown: the VM stays on the crash list, the recovery tries again.
    await removeMemoHelpers(deps.dataRoot, disk, memo, log, signal, false);
    log('Ganze VM: ein Zurückspielen wurde vor dem Ersetzen unterbrochen; die VM ist unverändert');
    deps.settings.delete(VM_RESTORE_SETTING);
    return;
  }
  // Decided by the disk before the helper folders go (a file that cannot be looked at counts as not yet back); then
  // the VM is kept off in the database first, so a disk error at a helper never leaves it off without a reason.
  const sorted = await backAndNotYet(disk, memo.files, signal);
  log('Ganze VM: ein Zurückspielen wurde beim Ersetzen unterbrochen; die VM bleibt aus');
  keepOff(deps, memo, sorted.back, sorted.notYet, now);
  await removeMemoHelpers(deps.dataRoot, disk, memo, log, signal, true);
  deps.settings.delete(VM_RESTORE_SETTING);
}

/** VD32: restore_incomplete_at, off the crash list without a start, a run `recovery` with vm_restore_interrupted. Throws. */
function keepOff(deps: { vms: VmStore; stoppedUnits: StoppedUnitStore; runs: RunStore }, vm: { uuid: string; name: string },
  back: string[], notYet: string[], now: () => Date): void {
  const item = deps.vms.byUuid(vm.uuid);
  // An entry without a row (a removed VM, VD33) gets none; only the step tells.
  if (item !== null) deps.vms.markRestoreIncomplete(item.id, now().toISOString());
  deps.stoppedUnits.remove('vm', vm.uuid);
  const name = item?.name ?? vm.name;
  const runId = deps.runs.add('resume', { kind: 'area', area: 'vms' }, 'recovery');
  deps.runs.begin(runId, { itemCount: 0, areas: ['vms'] });
  deps.runs.addStep(runId, { itemName: name, level: 'error', code: 'vm_restore_interrupted', data: { back: back.join(', '), notYet: notYet.join(', ') }, detail: null });
  deps.runs.finish(runId, 'error', { newBytes: 0, itemCount: 1, areas: ['vms'] });
}
