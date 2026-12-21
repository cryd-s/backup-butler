import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { StepCode, StepLevel, TargetKind, WholePlaceNow, WholeRefusal } from '../api-types.ts';
import { fileCall } from '../fs/bounded.ts';
import { readDirents } from '../fs/dirents.ts';
import { isInside, markedFolder, PathError, resolveInside, SKIP_MARKER } from '../fs/paths.ts';
import { sharesRootOf, throughShareLink } from '../fs/share-link.ts';
import { CONTAINER_META_MAX_BYTES, limitSignal, SET_ASIDE_SUFFIX_MAX, WHOLE_SPACE_FACTOR, type Limits } from '../limits.ts';
import type { RepoAccess, ResticClient, RestoreProgress } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import type { ContainerStore } from '../store/containers.ts';
import type { SettingsStore } from '../store/settings.ts';
import { findTemplate } from './meta.ts';
import { containerPathToBackUp, markedByWay } from './paths.ts';
import { CONTAINER_NAME } from './types.ts';

// „Ganzen Container zurückspielen“ (Design 10, ED25, P47 bis P55): the paths of the container that are there today are
// renamed aside (`<Pfad>.alt-JJJJ-MM-TT-HHMM`), the state is restored fresh into their places, and when anything fails
// on the way, everything goes back as it was. This is the only code of the app that moves or deletes the owner's own
// folders, so it holds to these rules:
//
// - It moves and deletes only what it set aside itself: the paths come from the state (the caller reads them on the
//   server), a delete takes only a name the journal holds, and an aside name is taken exclusively before anything is
//   renamed onto it (P49), so nothing that is there is ever replaced.
// - Before every rename and every delete the place is checked anew (`lookAt`): at least three parts below dataRoot
//   (never a whole share or device), its parent by the rule of containerPathToBackUp (a real folder, no link on the
//   way, no marker) and not in a marked place, no link at the place, not marked and no marked place inside it. Before a
//   delete the aside is walked for the marker file, in time or nothing is deleted. `fsp.rm` follows no link.
// - The journal (settings key `whole_restore`, only paths, ids and phases) is written BEFORE every step at the disk and
//   names that step as possibly begun; what a crash leaves between two writes is told apart by what lies on the disk
//   (see `undoEntry`), by content and never by whether a call reported success. `undoInterruptedWhole` runs it at the
//   next start of the app, before the restart of the stopped containers. A way back that ends `lost` leaves the journal
//   open (`lost: true`) until the caller closes it.
// - Neither the template nor anything of the description is ever put into a log line, a step or an error message.

/** The key of the journal in `settings`. */
export const WHOLE_JOURNAL_KEY = 'whole_restore';

/** One path of the state as the check found its place today; `type` is the state's, `now` what lies there. */
export interface WholePlace { path: string; type: 'dir' | 'file'; now: WholePlaceNow; freeBytes: number | null }

/** The check refuses; the message is the reason, never a path. */
export class WholeRefused extends Error {
  readonly refusal: WholeRefusal;

  constructor(refusal: WholeRefusal) {
    super(`whole restore refused: ${refusal.reason}`);
    this.name = 'WholeRefused';
    this.refusal = refusal;
  }
}

/** Every name from `<Name>` to `<Name> 99` is taken (P49); the message names no path. */
export class AsideNamesTaken extends Error {
  constructor() {
    super(`every set-aside name up to ${SET_ASIDE_SUFFIX_MAX} is taken`);
    this.name = 'AsideNamesTaken';
  }
}

/**
 * The disk as this file uses it for writing; tests put a stand-in around the real one. `exclusive` (POSIX): an aside
 * name is taken by making it (an empty folder or file) and the path is renamed over it; without it (Windows, only
 * tests and the demo) it is looked at and then renamed (P49).
 */
export interface WholeDisk {
  exclusive: boolean;
  lstat(p: string): Promise<Stats>;
  rename(from: string, to: string): Promise<void>;
  /** One folder, never its parents; EEXIST when anything lies there. */
  mkdir(p: string): Promise<void>;
  /** An empty file, `wx`; EEXIST when anything lies there. */
  createFile(p: string): Promise<void>;
  rmdir(p: string): Promise<void>;
  unlink(p: string): Promise<void>;
  /** `fsp.rm(p, { recursive: true })`: follows no link. */
  rm(p: string): Promise<void>;
  readdir(p: string): Promise<string[]>;
  /** A new file with `flag: 'wx'` (never replaces), its mode and, when given, its owner. */
  writeNew(file: string, data: Buffer, like: { mode: number; uid: number | null; gid: number | null }): Promise<void>;
}

/** The real disk; every call through the module object at the time of the call, so a spy on fsp sees it. */
export const REAL_DISK: WholeDisk = {
  exclusive: process.platform !== 'win32',
  lstat: (p) => fsp.lstat(p),
  rename: (from, to) => fsp.rename(from, to),
  mkdir: async (p) => {
    await fsp.mkdir(p, { mode: 0o700 });
  },
  createFile: async (p) => {
    const handle = await fsp.open(p, 'wx', 0o600);
    await handle.close();
  },
  rmdir: (p) => fsp.rmdir(p),
  unlink: (p) => fsp.unlink(p),
  rm: (p) => fsp.rm(p, { recursive: true }),
  readdir: (p) => fsp.readdir(p),
  writeNew: async (file, data, like) => {
    const handle = await fsp.open(file, 'wx', like.mode);
    try {
      try {
        await handle.chmod(like.mode);
        if (like.uid !== null && like.gid !== null && process.getuid?.() === 0) await handle.chown(like.uid, like.gid);
        await handle.writeFile(data);
      } finally {
        await handle.close();
      }
    } catch (err) {
      // Only the file this call made, half written.
      await fsp.unlink(file).catch(() => undefined);
      throw err;
    }
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// The check (P47): only reads.

function codeOf(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** A path of the state, cleaned; outside dataRoot, not absolute or dataRoot itself: refused before the disk is touched. */
function cleanPlace(dataRoot: string, input: string): string {
  let checked: string;
  try {
    checked = resolveInside(dataRoot, input);
  } catch (err) {
    if (err instanceof PathError) throw new WholeRefused({ reason: 'place', path: String(input) });
    throw err;
  }
  if (path.relative(path.resolve(dataRoot), checked) === '') throw new WholeRefused({ reason: 'place', path: input });
  return checked;
}

/** Two paths of which one holds the other (or the same twice): the inner one is refused, before the disk is touched. */
function refuseNested(places: readonly string[]): void {
  for (const [i, outer] of places.entries()) {
    for (const [j, inner] of places.entries()) {
      if (i !== j && isInside(outer, inner)) throw new WholeRefused({ reason: 'place', path: places[Math.max(i, j)]! });
    }
  }
}

/**
 * The fewest parts a place has below dataRoot (C1 of the review): `/mnt/user/appdata`, `/mnt/user/Medien` or
 * `/mnt/disks/usb` is a whole share or device and never a place of a whole restore; `/mnt/user/appdata/nextcloud` is.
 */
const PLACE_DEPTH_MIN = 3;

/** First folders below dataRoot that are devices of their own, not ways to the shares (as in docker/paths.ts). */
const NOT_A_WAY: ReadonlySet<string> = new Set(['disks', 'remotes', 'addons']);

/** The parts of `p` below dataRoot ([] for dataRoot itself or outside it). */
function partsBelow(dataRoot: string, p: string): string[] {
  const rel = path.relative(path.resolve(dataRoot), path.resolve(p));
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return [];
  return rel.split(/[\\/]/);
}

/**
 * Whether `dir` lies in a marked place or is one: as text, or on any way to the same share (the first rule of
 * markedByWay). Unlike markedByWay it does not refuse a folder that HOLDS a marked place on another way: for the parent
 * of a place that is no reason (M4 of the review); the place itself keeps every rule.
 */
function insideMarked(dataRoot: string, dir: string, marked: readonly string[]): boolean {
  if (marked.some((one) => isInside(one, dir))) return true;
  const [way, ...rest] = partsBelow(dataRoot, dir);
  if (way === undefined || NOT_A_WAY.has(way)) return false;
  return marked.some((one) => {
    const [markedWay, ...markedRest] = partsBelow(dataRoot, one);
    if (markedWay === undefined || NOT_A_WAY.has(markedWay) || markedRest.length === 0) return false;
    return markedRest.length <= rest.length && markedRest.every((part, i) => rest[i] === part);
  });
}

/**
 * What lies at `place` today, by the rule of the whole restore; WholeRefused({ reason: 'place' }) otherwise. A place
 * with fewer than three parts below dataRoot is refused. The parent is checked by containerPathToBackUp (an existing
 * real folder below dataRoot, no link on the way, no marker file at it or above) and must not lie in a marked place;
 * the place itself is looked at with lstat: a link (also one into nothing) or anything that is no folder and no file is
 * refused, and so is a place that is marked, lies in a marked place or holds one (also on another way to the same
 * share). A time limit or an abort is passed on. Only reads.
 */
async function lookAt(dataRoot: string, marked: readonly string[], place: string): Promise<WholePlaceNow> {
  const refuse = (): never => {
    throw new WholeRefused({ reason: 'place', path: place });
  };
  const root = path.resolve(dataRoot);
  const parent = path.dirname(place);
  if (parent === root || !isInside(root, parent) || !isInside(root, place)) refuse();
  if (partsBelow(dataRoot, place).length < PLACE_DEPTH_MIN) refuse();
  try {
    let parentType: 'dir' | 'file';
    try {
      parentType = (await containerPathToBackUp(dataRoot, parent)).type;
    } catch (err) {
      if (err instanceof PathError) return refuse();
      throw err;
    }
    if (parentType !== 'dir' || insideMarked(dataRoot, parent, marked)) refuse();
    if (marked.some((one) => isInside(one, place) || isInside(place, one)) || markedByWay(dataRoot, place, marked)) refuse();
    let stats: Stats;
    try {
      stats = await fsp.lstat(place);
    } catch (err) {
      if (codeOf(err) === 'ENOENT') return 'missing';
      throw err;
    }
    if (stats.isSymbolicLink()) return refuse();
    if (stats.isFile()) return 'file';
    if (!stats.isDirectory()) return refuse();
    // The parent's way is checked: with no link above it, a marker in the folder itself is the one left to look for.
    if ((await markedFolder(dataRoot, place)) !== null) refuse();
    return 'dir';
  } catch (err) {
    if (err instanceof WholeRefused) throw err;
    // The disk said no (EACCES, ENOTDIR, ELOOP, EIO …): refused. A time limit or an abort has no code and goes on.
    if (codeOf(err) !== undefined) refuse();
    throw err;
  }
}

/** The free space of `dir` (bavail × bsize), null when it cannot be had; an abort of `signal` is passed on. */
async function freeIn(
  statfs: (dir: string) => Promise<{ bavail: number; bsize: number }>, dir: string, signal: AbortSignal,
): Promise<number | null> {
  try {
    const stats = await fileCall(() => statfs(dir), signal);
    const free = Number(stats.bavail) * Number(stats.bsize);
    return Number.isSafeInteger(free) && free >= 0 ? free : null;
  } catch (err) {
    if (signal.aborted) throw err;
    return null;
  }
}

/**
 * Nur lesend. Je Pfad: unter dataRoot, Regel containerPathToBackUp für den Elternordner, keine Verknüpfung am Platz und
 * auf dem Weg, nicht markiert; freier Platz. Wirft WholeRefused({ reason: 'place', path }). Two paths of which one
 * holds the other are refused too (the rename of the outer would move the inner). Every look through fileCall with
 * `signal`.
 */
export async function placesOfWhole(
  deps: { dataRoot: string; marked: () => readonly string[]; signal: AbortSignal; statfs?: (dir: string) => Promise<{ bavail: number; bsize: number }> },
  paths: readonly { path: string; type: 'dir' | 'file' }[],
): Promise<WholePlace[]> {
  const cleaned = paths.map((one) => {
    const checked = cleanPlace(deps.dataRoot, one.path);
    if (one.type !== 'dir' && one.type !== 'file') throw new WholeRefused({ reason: 'place', path: checked });
    return { path: checked, type: one.type };
  });
  refuseNested(cleaned.map((one) => one.path));
  const marked = deps.marked();
  const statfs = deps.statfs ?? ((dir: string) => fsp.statfs(dir));
  const out: WholePlace[] = [];
  for (const one of cleaned) {
    const now = await fileCall(() => lookAt(deps.dataRoot, marked, one.path), deps.signal);
    const freeBytes = await freeIn(statfs, path.dirname(one.path), deps.signal);
    out.push({ path: one.path, type: one.type, now, freeBytes });
  }
  return out;
}

/** „Reicht“: free ≥ size × 1.1 (WHOLE_SPACE_FACTOR); an unknown size or space: unknown. */
export function spaceOf(sizeBytes: number | null, freeBytes: number | null): 'enough' | 'short' | 'unknown' {
  if (sizeBytes === null || freeBytes === null || !Number.isFinite(sizeBytes) || !Number.isFinite(freeBytes)) return 'unknown';
  return freeBytes >= sizeBytes * WHOLE_SPACE_FACTOR ? 'enough' : 'short';
}

// ---------------------------------------------------------------------------------------------------------------------
// Names (P49).

function two(n: number): string {
  return String(n).padStart(2, '0');
}

/** JJJJ-MM-TT-HHMM in the local time of the process (Unraid sets TZ). */
function stampOf(at: Date): string {
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}`;
}

/** `<Pfad>.alt-…`, then `<Name> 2` … `<Name> 99`. */
function namesFor(original: string, kind: 'alt' | 'unvollstaendig', at: Date): string[] {
  const base = `${original}.${kind}-${stampOf(at)}`;
  const names = [base];
  for (let n = 2; n <= SET_ASIDE_SUFFIX_MAX; n++) names.push(`${base} ${n}`);
  return names;
}

/** Der erste freie Name nach P49 (nur zum Zeigen; der Lauf belegt exklusiv). All taken: AsideNamesTaken. */
export async function asideNameFor(original: string, at: Date, exists: (p: string) => Promise<boolean>): Promise<string> {
  for (const name of namesFor(original, 'alt', at)) {
    if (!(await exists(name))) return name;
  }
  throw new AsideNamesTaken();
}

// ---------------------------------------------------------------------------------------------------------------------
// The journal (P50).

type Phase = 'planned' | 'aside' | 'deleted' | 'restoring' | 'restored';

/**
 * Phases, each written before the step it names (so it may have begun when the app died):
 * - planned: nothing done; with `aside` set the name is taken and the rename to it may have happened (also written
 *   right before an aside is renamed back).
 * - aside: renamed to `aside`.
 * - deleted (only noCopy): the delete of `aside` may have begun; the old data counts as gone.
 * - restoring: restic may have written something at `original`.
 * - restored: `original` holds the state.
 * `lost`: the way back ended and the entry stays off; the caller closes the journal (closeJournal) once the entry has
 * left the crash list.
 */
export interface WholeJournal {
  runId: string; itemId: string; name: string; noCopy: boolean;
  entries: { original: string; type: 'dir' | 'file'; aside: string | null; setAsideId: string | null; phase: Phase }[];
  lost?: true;
}
type Entry = WholeJournal['entries'][number];

const PHASES: ReadonlySet<string> = new Set(['planned', 'aside', 'deleted', 'restoring', 'restored']);

function isEntry(value: unknown): value is Entry {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Record<string, unknown>;
  return typeof e.original === 'string' && (e.type === 'dir' || e.type === 'file')
    && (e.aside === null || typeof e.aside === 'string') && (e.setAsideId === null || typeof e.setAsideId === 'string')
    && typeof e.phase === 'string' && PHASES.has(e.phase);
}

function parseJournal(raw: string): WholeJournal | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const j = value as Record<string, unknown>;
  if (typeof j.runId !== 'string' || typeof j.itemId !== 'string' || typeof j.name !== 'string' || typeof j.noCopy !== 'boolean'
    || !Array.isArray(j.entries) || !j.entries.every(isEntry) || (j.lost !== undefined && j.lost !== true)) return null;
  return {
    runId: j.runId, itemId: j.itemId, name: j.name, noCopy: j.noCopy,
    entries: j.entries.map((e) => ({ original: e.original, type: e.type, aside: e.aside, setAsideId: e.setAsideId, phase: e.phase })),
    ...(j.lost === true ? { lost: true as const } : {}),
  };
}

/** The `itemId` of a journal that is otherwise unreadable, when it can still be had (M7 of the review). */
function itemIdOf(raw: string): string | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const itemId = (value as Record<string, unknown>).itemId;
    return typeof itemId === 'string' && itemId !== '' ? itemId : null;
  } catch {
    return null;
  }
}

/** The open journal (also one marked `lost`); null when there is none (or it cannot be read). */
export function readJournal(settings: SettingsStore): WholeJournal | null {
  const raw = settings.get(WHOLE_JOURNAL_KEY);
  return raw === null ? null : parseJournal(raw);
}

/** Empties the journal: the caller's last word after a `lost` (once the entries have left the crash list, M6). */
export function closeJournal(settings: SettingsStore): void {
  settings.delete(WHOLE_JOURNAL_KEY);
}

// ---------------------------------------------------------------------------------------------------------------------
// The run.

export interface WholeApplyDeps {
  restic: Pick<ResticClient, 'restore'>; repo: RepoAccess; settings: SettingsStore;
  containers: Pick<ContainerStore, 'addSetAside' | 'removeSetAside'>; dataRoot: string; marked: () => readonly string[];
  templatesDir: string; limits: Limits; log: (line: string) => void; now: () => Date;
  record: (level: StepLevel, code: StepCode, data: Record<string, string | number | string[]>) => void;
  /** The disk (tests): REAL_DISK when left out. */
  disk?: WholeDisk;
  /** restic's progress while a path is restored. */
  onProgress?: (p: RestoreProgress) => void;
}

export type WholeOutcome =
  | { kind: 'done'; aside: { id: string; path: string }[] }
  /** Ganz wie vorher (Umbenennen, Zurückspielen oder Abbruch gescheitert). */
  | { kind: 'undone' }
  /**
   * Nicht ganz zurück und nicht ganz wie vorher: ohne Sicherheitskopie gelöscht, oder eine Seitenkopie ließ sich nicht
   * zurückbenennen (ihre Daten liegen unter dem Namen, den der Schritt nennt, oder sind nicht mehr da). Aus lassen; das
   * Journal bleibt mit `lost: true` offen, bis der Aufrufer es mit closeJournal schließt.
   */
  | { kind: 'lost' };

type UndoDeps = Omit<WholeApplyDeps, 'restic' | 'repo'>;

interface Ctx {
  deps: UndoDeps;
  disk: WholeDisk;
  journal: WholeJournal;
}

/** What the step of the template needs of a Ctx: a whole restore has it, and so has the template alone („nur Docker“). */
interface TemplateCtx {
  deps: Pick<UndoDeps, 'templatesDir' | 'limits' | 'log' | 'record'>;
  disk: WholeDisk;
}

/** A step that failed in a way the run tells as whole_restore_failed. */
class StepFailed extends Error {
  constructor(what: string) {
    super(what);
    this.name = 'StepFailed';
  }
}

/** A disk call that writes: no limit (a rename given up on could still happen later), counted, never refused. */
function write<T>(work: () => Promise<T>): Promise<T> {
  return fileCall(work, undefined, { refuse: false });
}

/** A disk call that only reads: under the limit of a file access, never refused (M5 of the review). */
function read<T>(ctx: TemplateCtx, work: () => Promise<T>): Promise<T> {
  return fileCall(work, limitSignal(ctx.deps.limits.fileAccessMs), { refuse: false });
}

function save(ctx: Ctx): void {
  ctx.deps.settings.set(WHOLE_JOURNAL_KEY, JSON.stringify(ctx.journal));
}

/**
 * For the way back, before a step that makes the stored phase of `entry` untrue (I1 of the final review): the journal
 * says `planned` first. False when it cannot be written (logged); the phase stays as stored, and nothing may follow.
 */
function saveOrKeep(ctx: Ctx, entry: Entry): boolean {
  const was = entry.phase;
  entry.phase = 'planned';
  try {
    save(ctx);
    return true;
  } catch (err) {
    entry.phase = was;
    say(ctx, `Ganzer Container: Journal nicht geschrieben (${nameOf(err)}); nichts weiter angefasst`);
    return false;
  }
}

/** For the way back: a journal that cannot be written does not stop it (the disk tells what was done). */
function trySave(ctx: Ctx): void {
  try {
    save(ctx);
  } catch (err) {
    say(ctx, `Ganzer Container: Journal nicht geschrieben (${nameOf(err)})`);
  }
}

function say(ctx: TemplateCtx, line: string): void {
  try {
    ctx.deps.log(line);
  } catch {
    // a failing logger must not break the way back
  }
}

function tell(ctx: TemplateCtx, level: StepLevel, code: StepCode, data: Record<string, string | number | string[]>): void {
  try {
    ctx.deps.record(level, code, data);
  } catch (err) {
    say(ctx, `Ganzer Container: Schritt ${code} nicht geschrieben (${nameOf(err)})`);
  }
}

/** The code of a file error or the name of an error: never its message (it could hold a path). */
function nameOf(err: unknown): string {
  return codeOf(err) ?? (err instanceof Error ? err.name : typeof err);
}

/** lookAt under the limit of a file access, never refused. */
function look(ctx: Ctx, place: string): Promise<WholePlaceNow> {
  return read(ctx, () => lookAt(ctx.deps.dataRoot, ctx.deps.marked(), place));
}

/** What lies at `p` without any rule (for the way back): ENOENT is missing, any other error is passed on. */
async function typeAt(ctx: Ctx, p: string): Promise<'missing' | 'dir' | 'file' | 'other'> {
  try {
    const stats = await read(ctx, () => ctx.disk.lstat(p));
    if (stats.isSymbolicLink()) return 'other';
    if (stats.isDirectory()) return 'dir';
    return stats.isFile() ? 'file' : 'other';
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return 'missing';
    throw err;
  }
}

/**
 * Whether anything is under a name, by its content (I2 of the review): `empty` is an empty folder or a file of size 0
 * (what takeName makes), `full` anything else (a link too). Any error but ENOENT is passed on.
 */
async function contentAt(ctx: Ctx, name: string): Promise<'missing' | 'empty' | 'full'> {
  let stats: Stats;
  try {
    stats = await read(ctx, () => ctx.disk.lstat(name));
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return 'missing';
    throw err;
  }
  if (stats.isSymbolicLink()) return 'full';
  if (stats.isFile()) return stats.size === 0 ? 'empty' : 'full';
  if (!stats.isDirectory()) return 'full';
  return (await read(ctx, () => ctx.disk.readdir(name))).length === 0 ? 'empty' : 'full';
}

/**
 * Takes the first free name of `kind` for `original` (P49): exclusive, by making it as an empty folder or file (POSIX),
 * or after lstat says it is free (Windows). AsideNamesTaken after „ 99“.
 */
async function takeName(ctx: Ctx, original: string, kind: 'alt' | 'unvollstaendig', type: 'dir' | 'file'): Promise<string> {
  for (const name of namesFor(original, kind, ctx.deps.now())) {
    if (ctx.disk.exclusive) {
      try {
        await write(() => (type === 'dir' ? ctx.disk.mkdir(name) : ctx.disk.createFile(name)));
        return name;
      } catch (err) {
        if (codeOf(err) === 'EEXIST') continue;
        throw err;
      }
    }
    if ((await typeAt(ctx, name)) === 'missing') return name;
  }
  throw new AsideNamesTaken();
}

/**
 * The empty folder or file `takeName` made under `name` (POSIX only), when nothing was renamed onto it: rmdir removes
 * only an empty folder, and a file only when it is empty. True when nothing is under the name any more; false when
 * something is left (on Windows the app made nothing there, so whatever lies there stays). Never throws.
 */
async function dropPlaceholder(ctx: Ctx, name: string, type: 'dir' | 'file'): Promise<boolean> {
  try {
    const stats = await read(ctx, () => ctx.disk.lstat(name));
    if (!ctx.disk.exclusive) return false;
    if (type === 'dir' && stats.isDirectory() && !stats.isSymbolicLink()) await write(() => ctx.disk.rmdir(name));
    else if (type === 'file' && stats.isFile() && stats.size === 0) await write(() => ctx.disk.unlink(name));
    else return false;
    return true;
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return true;
    say(ctx, `Ganzer Container: leerer Platzhalter nicht entfernt (${nameOf(err)})`);
    return false;
  }
}

function removeRow(ctx: Ctx, id: string | null): void {
  if (id === null) return;
  try {
    ctx.deps.containers.removeSetAside(id);
  } catch (err) {
    say(ctx, `Ganzer Container: Zeile von „Zur Seite gelegt“ nicht entfernt (${nameOf(err)})`);
  }
}

/** The entry has nothing set aside any more: row gone, journal says so. */
function forget(ctx: Ctx, entry: Entry): void {
  removeRow(ctx, entry.setAsideId);
  entry.aside = null;
  entry.setAsideId = null;
  entry.phase = 'planned';
  trySave(ctx);
}

/**
 * After a rename of `original` to `name` that threw (I1 of the review): decided by the disk, never by the error. The
 * old place is there → nothing moved: the placeholder goes and then the row, true. The old place is gone (the rename
 * happened after all) or anything cannot be had → false: name and row stay for the way back.
 */
async function settleFailedMove(ctx: Ctx, original: string, name: string, type: 'dir' | 'file', id: string): Promise<boolean> {
  let atPlace: Awaited<ReturnType<typeof typeAt>>;
  try {
    atPlace = await typeAt(ctx, original);
  } catch {
    return false;
  }
  if (atPlace === 'missing' || !(await dropPlaceholder(ctx, name, type))) return false;
  removeRow(ctx, id);
  return true;
}

/**
 * Step (1) for one path: checked anew, an aside name taken exclusively, its `set_aside` row, the journal with the name,
 * then the rename. A failure that moved nothing leaves the path where it was, the placeholder and the row removed; a
 * failure after which the old place is gone keeps name and row for the way back. It throws.
 */
async function setAside(ctx: Ctx, entry: Entry, expected: WholePlaceNow): Promise<void> {
  const now = await look(ctx, entry.original);
  if (now !== expected) throw new StepFailed('the place changed');
  if (now === 'missing') return;
  const name = await takeName(ctx, entry.original, 'alt', now);
  let id: string;
  try {
    id = ctx.deps.containers.addSetAside({ itemId: ctx.journal.itemId, path: name, originalPath: entry.original });
  } catch (err) {
    await dropPlaceholder(ctx, name, now);
    throw err;
  }
  entry.aside = name;
  entry.setAsideId = id;
  try {
    save(ctx);
    // Checked once more right before: a link swapped in on the way since the first look stops it here.
    if ((await look(ctx, entry.original)) !== now) throw new StepFailed('the place changed');
    await write(() => ctx.disk.rename(entry.original, name));
  } catch (err) {
    if (await settleFailedMove(ctx, entry.original, name, now, id)) {
      entry.aside = null;
      entry.setAsideId = null;
    }
    trySave(ctx);
    throw err;
  }
  tell(ctx, 'info', 'whole_restore_set_aside', { path: entry.original, aside: name });
  entry.phase = 'aside';
  save(ctx);
}

/** The aside of `entry` as the journal names it, checked before it is deleted or renamed back; its type. */
async function checkedAside(ctx: Ctx, entry: Entry, kind: 'alt' | 'unvollstaendig' = 'alt'): Promise<'dir' | 'file'> {
  const aside = entry.aside;
  if (aside === null) throw new StepFailed('no aside');
  const own = `${path.basename(entry.original)}.${kind}-`;
  if (path.dirname(aside) !== path.dirname(entry.original) || !path.basename(aside).startsWith(own)) {
    throw new StepFailed('not a name of the app');
  }
  const now = await look(ctx, aside);
  if (now === 'missing') throw new StepFailed('the aside is gone');
  return now;
}

/**
 * C1 (c) of the review: below `top` no folder holds the marker file (the app's data folder, a target), walked without
 * following a link, within `limits.docker.wholeSizeMs`. Found, not finished in time, or any error: it throws, and
 * nothing is deleted.
 */
async function refuseMarkerInside(ctx: Ctx, top: string): Promise<void> {
  const signal = limitSignal(ctx.deps.limits.docker.wholeSizeMs);
  const open = [top];
  while (open.length > 0) {
    const current = open.pop()!;
    const entries = await fileCall(() => readDirents(current), signal, { refuse: false });
    for (const entry of entries) {
      if (entry.name === SKIP_MARKER) throw new StepFailed('a marked folder inside');
      if (entry.isDirectory() && !entry.isSymbolicLink()) open.push(path.join(current, entry.name));
    }
  }
  if (signal.aborted) throw new StepFailed('the walk did not end in time');
}

/**
 * Step (2), noCopy: the aside checked again (place rule), the journal says `deleted` (only once that is stored, M1),
 * then deleted. The walk for the marker inside is not repeated here: it ran for every aside before the first delete
 * (step (2) in `applyWhole`), and the container is stopped. Throws on failure; after the journal said `deleted` the delete
 * may have begun.
 */
async function deleteAside(ctx: Ctx, entry: Entry): Promise<void> {
  await checkedAside(ctx, entry);
  const aside = entry.aside!;
  entry.phase = 'deleted';
  try {
    save(ctx);
  } catch (err) {
    entry.phase = 'aside';
    throw err;
  }
  await write(() => ctx.disk.rm(aside));
  tell(ctx, 'warning', 'whole_restore_deleted', { path: entry.original });
  removeRow(ctx, entry.setAsideId);
  entry.setAsideId = null;
  save(ctx);
}

/**
 * Etappe 8 (Design 3.6, review r2 I1): where restic writes the place below `parent`. Through Unraid's share link at the
 * real path, for a parent that is the link and one below it; otherwise the parent as written. Shown, journaled, renamed
 * and looked at stays the written path (the disk follows the link); the link itself is never renamed, removed or
 * replaced.
 */
async function restoreTarget(ctx: Ctx, parent: string): Promise<string> {
  const { dataRoot } = ctx.deps;
  return (await read(ctx, () => throughShareLink(sharesRootOf(dataRoot), dataRoot, parent))) ?? parent;
}

/** Step (3) for one path (P48): only into a place that is free, only its own name, never overwriting. Throws on failure. */
async function restoreOne(
  ctx: Ctx, restic: Pick<ResticClient, 'restore'>, repo: RepoAccess, stateId: string, kind: TargetKind, entry: Entry,
  signal: AbortSignal,
): Promise<void> {
  if ((await look(ctx, entry.original)) !== 'missing') throw new StepFailed('the place is not free');
  const parent = path.dirname(entry.original);
  const { limits, onProgress } = ctx.deps;
  const writeAt = await restoreTarget(ctx, parent);
  const outcome = await restic.restore(
    repo, stateId, treePathOf(parent), [`/${path.basename(entry.original)}`], writeAt, 'never',
    { silenceMs: limits.of('restoreSilence', kind), verifyMs: limits.verifyMs, ...(onProgress === undefined ? {} : { onProgress }) },
    signal,
  );
  if (outcome.failedCount > 0 || outcome.failed.length > 0) throw new StepFailed('files failed');
  if ((await look(ctx, entry.original)) !== entry.type) throw new StepFailed('not what the state has');
}

/**
 * What lies at the old place goes aside as `<Pfad>.unvollstaendig-…` (taken as an aside name is, with its row). True when
 * the place is free now; false when it could not be done (logged).
 */
async function setAsidePartial(ctx: Ctx, original: string): Promise<boolean> {
  try {
    const now = await look(ctx, original);
    if (now === 'missing') return true;
    const name = await takeName(ctx, original, 'unvollstaendig', now);
    let id: string;
    try {
      id = ctx.deps.containers.addSetAside({ itemId: ctx.journal.itemId, path: name, originalPath: original });
    } catch (err) {
      await dropPlaceholder(ctx, name, now);
      throw err;
    }
    try {
      if ((await look(ctx, original)) !== now) throw new StepFailed('the place changed');
      await write(() => ctx.disk.rename(original, name));
    } catch (err) {
      // Decided by the disk (I1): moved after all → it lies aside with its row.
      if (!(await settleFailedMove(ctx, original, name, now, id)) && (await typeAt(ctx, original)) === 'missing') {
        tell(ctx, 'warning', 'whole_restore_partial_aside', { path: original, aside: name });
        return true;
      }
      throw err;
    }
    tell(ctx, 'warning', 'whole_restore_partial_aside', { path: original, aside: name });
    return true;
  } catch (err) {
    say(ctx, `Ganzer Container: halb Zurückgespieltes nicht zur Seite gelegt (${nameOf(err)})`);
    return false;
  }
}

type Undone = 'nothing' | 'back' | 'lost' | 'failed';

/**
 * The way back for one entry, from the journal and what lies on the disk (P50, P51):
 * - planned with a name, the old place there: decided by the content under the name (I2). Missing, or the app's empty
 *   placeholder → not renamed: the placeholder goes (if that fails it stays with its row), nothing else is touched.
 *   Content under the name (POSIX) → renamed and the old place made anew since: on as below.
 * - deleted (noCopy, phase deleted or later): the old data counts as gone. What lies at the old place goes aside; lost.
 * - Otherwise what lies at the old place is not the old data and goes aside as `.unvollstaendig-`; then the aside is
 *   renamed back (the journal says `planned` with the name right before, M2). The aside gone: undo_failed with
 *   `gone: 1`, kept off.
 * The write of `planned` before the rename back, and the one after a half restore without an aside was laid aside, are
 * hard (I1 of the final review): when the journal cannot be written, nothing more is done for the entry ('failed', kept
 * off), so the journal on the disk never says less than what the disk holds after the run.
 * Never throws.
 */
async function undoEntry(ctx: Ctx, entry: Entry): Promise<Undone> {
  const { journal } = ctx;
  try {
    if (entry.phase === 'planned') {
      if (entry.aside === null) return 'nothing';
      if ((await typeAt(ctx, entry.original)) !== 'missing') {
        const under = await contentAt(ctx, entry.aside);
        if (under === 'missing' || !ctx.disk.exclusive) {
          forget(ctx, entry);
          return 'nothing';
        }
        if (under === 'empty') {
          if (await dropPlaceholder(ctx, entry.aside, (await typeAt(ctx, entry.aside)) === 'dir' ? 'dir' : 'file')) forget(ctx, entry);
          return 'nothing';
        }
      }
    }
    const deleted = journal.noCopy && entry.aside !== null && entry.phase !== 'planned' && entry.phase !== 'aside';
    const asideThere = entry.aside !== null && !deleted && (await typeAt(ctx, entry.aside)) !== 'missing';
    const gone = entry.aside !== null && !deleted && !asideThere;
    if ((await typeAt(ctx, entry.original)) !== 'missing' && !(await setAsidePartial(ctx, entry.original))) {
      if (entry.aside !== null && !deleted) {
        tell(ctx, 'error', 'whole_restore_undo_failed', gone ? { path: entry.original, aside: entry.aside, gone: 1 } : { path: entry.original, aside: entry.aside });
      }
      return 'failed';
    }
    if (deleted) {
      // A delete that ended: its row goes. One that did not stays with its row, for the owner to see and delete.
      if ((await typeAt(ctx, entry.aside!)) === 'missing') {
        removeRow(ctx, entry.setAsideId);
        entry.setAsideId = null;
      }
      entry.phase = 'deleted';
      trySave(ctx);
      return 'lost';
    }
    if (entry.aside === null) {
      // I1 of the final review: hard. A journal left saying `restoring` would make the next start lay aside what the
      // container wrote at the place once it ran again; a failed write keeps the entry off instead (lost).
      if (!saveOrKeep(ctx, entry)) return 'failed';
      return 'nothing';
    }
    if (gone) {
      tell(ctx, 'error', 'whole_restore_undo_failed', { path: entry.original, aside: entry.aside, gone: 1 });
      return 'failed';
    }
    try {
      // I1 of the final review: nothing is renamed back unless the journal says `planned` first (hard). A journal left
      // saying `aside` after the rename back would make the next start call the aside gone and lay the owner's live
      // data aside as unfinished.
      if (!saveOrKeep(ctx, entry)) throw new StepFailed('the journal was not written');
      await checkedAside(ctx, entry);
      if ((await look(ctx, entry.original)) !== 'missing') throw new StepFailed('the place is not free');
      const aside = entry.aside;
      await write(() => ctx.disk.rename(aside, entry.original));
    } catch (err) {
      say(ctx, `Ganzer Container: Zurückbenennen gescheitert (${nameOf(err)})`);
      tell(ctx, 'error', 'whole_restore_undo_failed', { path: entry.original, aside: entry.aside });
      return 'failed';
    }
    forget(ctx, entry);
    tell(ctx, 'info', 'whole_restore_undone', { path: entry.original });
    return 'back';
  } catch (err) {
    say(ctx, `Ganzer Container: Rückweg gescheitert (${nameOf(err)})`);
    if (entry.aside !== null) tell(ctx, 'error', 'whole_restore_undo_failed', { path: entry.original, aside: entry.aside });
    return 'failed';
  }
}

/**
 * The way back for every entry, the last first. undone: the journal is emptied. lost: it stays open with `lost: true`
 * until the caller closes it (M6).
 */
async function rollBack(ctx: Ctx): Promise<'undone' | 'lost'> {
  let lost = false;
  for (const entry of [...ctx.journal.entries].reverse()) {
    const done = await undoEntry(ctx, entry);
    if (done === 'lost' || done === 'failed') lost = true;
  }
  if (!lost) {
    clearJournal(ctx);
    return 'undone';
  }
  ctx.journal.lost = true;
  trySave(ctx);
  return 'lost';
}

function clearJournal(ctx: Ctx): void {
  try {
    ctx.deps.settings.delete(WHOLE_JOURNAL_KEY);
  } catch (err) {
    say(ctx, `Ganzer Container: Journal nicht geleert (${nameOf(err)})`);
  }
}

/** Mode and owner of a template that is there (the first other *.xml file), else 0600 and no owner. */
async function likeTheOthers(ctx: TemplateCtx, mine: string): Promise<{ mode: number; uid: number | null; gid: number | null }> {
  try {
    const names = (await read(ctx, () => ctx.disk.readdir(ctx.deps.templatesDir))).filter((n) => n !== mine && n.endsWith('.xml')).sort();
    for (const name of names) {
      const stats = await read(ctx, () => ctx.disk.lstat(path.join(ctx.deps.templatesDir, name)));
      if (stats.isFile()) return { mode: stats.mode & 0o777, uid: stats.uid, gid: stats.gid };
    }
  } catch {
    // below: the default
  }
  return { mode: 0o600, uid: null, gid: null };
}

/**
 * Step (4), P55: only with the mount, only when findTemplate says `none` and the state had a template; written as
 * my-<Name>.xml with `wx` (never replaces). A failure is a warning: the data is back. No content anywhere but the file.
 * Tells template_written and template_write_failed (the latter with `failedData`); `kept`: a template was there, or was
 * made meanwhile, and stays as it is; `none`: no mount or no template, nothing looked at.
 */
async function putTemplate(
  ctx: TemplateCtx, name: string, template: Buffer | null, mounted: boolean, failedData: Record<string, number> = {},
): Promise<'written' | 'kept' | 'failed' | 'none'> {
  if (!mounted || template === null) return 'none';
  try {
    if (!CONTAINER_NAME.test(name)) throw new StepFailed('no name of a container');
    const found = await findTemplate(ctx.deps.templatesDir, name, CONTAINER_META_MAX_BYTES, limitSignal(ctx.deps.limits.fileAccessMs));
    if (found.kind === 'found') return 'kept';
    if (found.kind !== 'none') throw new StepFailed(found.kind);
    const mine = `my-${name}.xml`;
    const like = await likeTheOthers(ctx, mine);
    await write(() => ctx.disk.writeNew(path.join(ctx.deps.templatesDir, mine), template, like));
  } catch (err) {
    // Made meanwhile: it stays as it is.
    if (codeOf(err) === 'EEXIST') return 'kept';
    say(ctx, `Ganzer Container: Unraid-Vorlage nicht angelegt (${nameOf(err)})`);
    tell(ctx, 'warning', 'template_write_failed', failedData);
    return 'failed';
  }
  tell(ctx, 'info', 'template_written', {});
  return 'written';
}

/**
 * „Nur Docker“ (21.12.2026): the template of a state alone, by the rules of step (4): only where none is there, written
 * new with `wx`, never over a file. Nothing else is touched (no path, no journal, no container), so nothing needs a way
 * back. Tells template_written, or template_write_failed with `alone: 1` (no data came back with it); `kept` is told by
 * the caller. No content of the template anywhere but in the file.
 */
export async function putTemplateAlone(
  deps: Pick<WholeApplyDeps, 'templatesDir' | 'limits' | 'log' | 'record' | 'disk'>, name: string, template: Buffer,
): Promise<'written' | 'kept' | 'failed'> {
  const put = await putTemplate({ deps, disk: deps.disk ?? REAL_DISK }, name, template, true, { alone: 1 });
  return put === 'none' ? 'failed' : put;
}

/**
 * Ablauf nach P50: (1) every path that is there renamed aside (its row first), (2) only noCopy: every aside deleted,
 * (3) every path restored, (4) the template, (5) the journal emptied. (1) fails or is cancelled: what was renamed goes
 * back (ED25), `undone`. (2) refused (a marker inside, the walk too long, the place rule) or cancelled: nothing more is
 * deleted, what is left goes back; `undone` when nothing was deleted yet, else `lost`. (3) fails or is cancelled: what
 * lies at the old places goes aside as `.unvollstaendig-`, every aside back, `undone`; after a delete `lost`. Any open
 * journal: nothing is touched, `undone`. `places` come from placesOfWhole of the caller; each is checked again before
 * it is touched. `targetKind` (left out: local) names the limit of restic's silence.
 */
export async function applyWhole(deps: WholeApplyDeps, input: {
  runId: string; itemId: string; name: string; stateId: string; places: readonly WholePlace[];
  noCopy: boolean; template: Buffer | null; templatesMounted: boolean; targetKind?: TargetKind;
}, signal: AbortSignal): Promise<WholeOutcome> {
  const disk = deps.disk ?? REAL_DISK;
  if (deps.settings.get(WHOLE_JOURNAL_KEY) !== null) {
    deps.log('Ganzer Container: ein anderes Zurückspielen ist nicht abgeschlossen; nichts angefasst');
    return { kind: 'undone' };
  }
  const places = input.places.map((place) => ({ ...place, path: cleanPlace(deps.dataRoot, place.path) }));
  refuseNested(places.map((place) => place.path));
  const journal: WholeJournal = {
    runId: input.runId, itemId: input.itemId, name: input.name, noCopy: input.noCopy,
    entries: places.map((place) => ({ original: place.path, type: place.type, aside: null, setAsideId: null, phase: 'planned' })),
  };
  const ctx: Ctx = { deps, disk, journal };
  try {
    save(ctx);
  } catch (err) {
    deps.log(`Ganzer Container: Journal nicht geschrieben (${nameOf(err)}); nichts angefasst`);
    // M6 of the final review: the restore did not begin, and the step says so (the run adds nothing to it).
    tell(ctx, 'error', 'whole_restore_failed', { path: journal.entries[0]?.original ?? '', phase: 'start' });
    return { kind: 'undone' };
  }

  const failed = async (entry: Entry, phase: 'rename' | 'delete' | 'restore', err: unknown): Promise<WholeOutcome> => {
    if (!signal.aborted) {
      say(ctx, `Ganzer Container: ${phase} gescheitert (${nameOf(err)})`);
      tell(ctx, 'error', 'whole_restore_failed', { path: entry.original, phase });
    }
    return { kind: await rollBack(ctx) };
  };

  // (1) Every path that is there, renamed aside.
  for (const [i, entry] of journal.entries.entries()) {
    if (signal.aborted) return { kind: await rollBack(ctx) };
    try {
      await setAside(ctx, entry, places[i]!.now);
    } catch (err) {
      return failed(entry, 'rename', err);
    }
  }

  // (2) Only without a copy: every aside deleted (P52). Before the first delete every aside is checked and looked
  // through for the marker; a refusal at any of them deletes nothing at all (undone). A cancel is looked at before
  // each delete (M3).
  if (input.noCopy) {
    if (signal.aborted) return { kind: await rollBack(ctx) };
    for (const entry of journal.entries) {
      if (entry.aside === null) continue;
      try {
        if ((await checkedAside(ctx, entry)) === 'dir') await refuseMarkerInside(ctx, entry.aside);
      } catch (err) {
        return failed(entry, 'delete', err);
      }
    }
    for (const entry of journal.entries) {
      if (signal.aborted) return { kind: await rollBack(ctx) };
      if (entry.aside === null) continue;
      try {
        await deleteAside(ctx, entry);
      } catch (err) {
        return failed(entry, 'delete', err);
      }
    }
  }

  // (3) Every path restored.
  const kind = input.targetKind ?? 'local';
  for (const entry of journal.entries) {
    if (signal.aborted) return { kind: await rollBack(ctx) };
    try {
      entry.phase = 'restoring';
      save(ctx);
      await restoreOne(ctx, deps.restic, deps.repo, input.stateId, kind, entry, signal);
      entry.phase = 'restored';
      save(ctx);
    } catch (err) {
      return failed(entry, 'restore', err);
    }
  }

  // (4) The template, (5) the journal emptied.
  await putTemplate(ctx, input.name, input.template, input.templatesMounted);
  clearJournal(ctx);
  tell(ctx, 'info', 'whole_restore_done', {});
  return {
    kind: 'done',
    aside: journal.entries.flatMap((entry) =>
      entry.aside !== null && entry.setAsideId !== null ? [{ id: entry.setAsideId, path: entry.aside }] : []),
  };
}

/**
 * Beim Start der App: der Rückweg nach dem Journal (P51), vor dem Wiederanlauf. No journal: nothing. A journal with
 * `lost: true` (a way back that ended before): nothing is touched, no step, its entry stays off, the journal stays for
 * the caller's closeJournal. Every path restored: the restore counts as done (asides stay, `whole_restore_done`).
 * Otherwise the way back of applyWhole. An unreadable journal whose `itemId` can be read: that entry stays off, the
 * journal stays for closeJournal; one without: removed with a log line.
 * `undone`: a journal was found and handled (steps were told through `record`; the caller writes them into a run of
 * the kind recovery, `readJournal` before the call names the entry). `keepOff`: the entry whose data is not whole
 * (deleted without a copy, or an aside that could not go back); the containers that need it are the caller's to add,
 * and the caller closes the journal once they have left the crash list.
 */
export async function undoInterruptedWhole(deps: Omit<WholeApplyDeps, 'restic' | 'repo'>): Promise<{ undone: boolean; keepOff: string[] }> {
  const raw = deps.settings.get(WHOLE_JOURNAL_KEY);
  if (raw === null) return { undone: false, keepOff: [] };
  const journal = parseJournal(raw);
  if (journal === null) {
    const itemId = itemIdOf(raw);
    if (itemId !== null) {
      deps.log('Ganzer Container: Journal unlesbar; der Eintrag bleibt aus');
      return { undone: true, keepOff: [itemId] };
    }
    deps.log('Ganzer Container: Journal unlesbar; gelöscht');
    deps.settings.delete(WHOLE_JOURNAL_KEY);
    return { undone: false, keepOff: [] };
  }
  if (journal.lost === true) return { undone: true, keepOff: [journal.itemId] };
  const ctx: Ctx = { deps, disk: deps.disk ?? REAL_DISK, journal };
  if (journal.entries.length > 0 && journal.entries.every((entry) => entry.phase === 'restored')) {
    clearJournal(ctx);
    tell(ctx, 'info', 'whole_restore_done', {});
    return { undone: true, keepOff: [] };
  }
  const outcome = await rollBack(ctx);
  return { undone: true, keepOff: outcome === 'lost' ? [journal.itemId] : [] };
}

/**
 * P54: the sum of the sizes of the files below `path` (lstat, no link followed, a link counts nothing); null after
 * `limitMs` or when anything cannot be read.
 */
export async function measureSetAside(aside: string, limitMs: number): Promise<number | null> {
  const signal = limitSignal(limitMs);
  try {
    let total = 0;
    const open = [aside];
    while (open.length > 0) {
      const current = open.pop()!;
      const stats = await fileCall(() => fsp.lstat(current), signal, { refuse: false });
      if (stats.isSymbolicLink()) continue;
      if (stats.isFile()) total += stats.size;
      else if (stats.isDirectory()) {
        const names = await fileCall(() => fsp.readdir(current), signal, { refuse: false });
        for (const name of names) open.push(path.join(current, name));
      }
    }
    return signal.aborted ? null : total;
  } catch {
    return null;
  }
}
