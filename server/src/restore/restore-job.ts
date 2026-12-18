import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FailureReason, RunResult, RunStep, StepCode, StepLevel, TargetKind } from '../api-types.ts';
import { fileCall } from '../fs/bounded.ts';
import { limitSignal, PROGRESS_INTERVAL_MS, TimeLimitError, type Limits } from '../limits.ts';
import {
  ResticError, RestoreVerifyError, type RepoAccess, type ResticClient, type RestoreOutcome, type RestoreProgress,
} from '../restic/client.ts';
import { resticDetail } from '../targets/kinds.ts';
import { BROWSE_ENTRIES_MAX, RESTORE_FAILED_STEPS_MAX, RESTORE_PATHS_MAX, RESTORE_SKIPPED_STEPS_MAX } from './caps.ts';
import { DestinationError, type RestorePlaces } from './destination.ts';
import { makeFolderAt, makeRestoreFolder, NewFolderExhaustedError, type MadeFolder } from './new-folder.ts';
import type { Lang } from '../language.ts';
import { relPathOf } from './paths.ts';
import { includesAfter, previewChanged, previewPlace, type PlacePreview } from './preview.ts';
import { untilAborted } from './reader.ts';

// Zurückholen (Spec 3.3), shared by the run of the app (runs/restore-run.ts) and the program for the PC (3b): it records
// through RestoreRecord and knows neither the store nor the queue. Right before restic writes, it proves again what the
// dialog showed: the target is the expected one, the place passes the rule for folders (or the new folder is one it has
// just made), no link and no change between folder and file lies on the way of a chosen path at the old place, and, to
// replace, the fresh preview replaces nothing the dialog did not show. Whatever it cannot prove, it does not do, and
// says so in a step.

export interface RestoreRequest {
  targetId: string; itemId: string; itemName: string; stateId: string; stateTime: string; treeRoot: string;
  /** Relative to the folder ('/Verträge'); empty: the whole folder. */
  paths: string[];
  /** `shown`: what the dialog's preview showed as files to replace; null with `replace`: never replace. */
  to: { kind: 'original'; place: string; replace: boolean; shown: ReadonlyMap<string, { sizeHere: number; mtimeHere: string }> | null }
    | { kind: 'folder'; parent: string };
  /** Name des neuen Ordners statt itemName (das Programm auf Windows: pcFolderName, F11); fehlt: itemName. */
  folderName?: string;
  /** `--sparse`: empty parts of the restored file take no space (a disk file of a VM, Design 9). */
  sparse?: boolean;
}

/** Warum das Programm einen Pfad vor restic auslässt (F6: SkipReason von link-walk.ts bleibt 'link' | 'type'). */
export type NarrowSkipReason = 'case' | 'name' | 'too_many' | 'too_large';
export interface NarrowSkip {
  path: string; why: NarrowSkipReason;
  /** Bei 'name': Ordner oder Datei (F18). */ type?: 'dir' | 'file';
  /** Bei 'too_many': der erste Name, der es verursacht hat (relativ zur Wurzel des Stands). */ first?: string;
}

export interface RestoreJobTarget { id: string; name: string; kind: TargetKind }

export interface RestoreRecord {
  step(level: StepLevel, code: StepCode, data: RunStep['data'], detail: string | null): void;
  /** Leitet nur weiter; restoreJob drosselt selbst (F25). */
  progress(p: { percent: number | null; doneBytes: number; totalBytes: number }): void;
  log(line: string): void;
}

export interface RestoreJobDeps {
  /** null: das Ziel gibt es nicht mehr (die App). Read once, when the job begins. */
  target: RestoreJobTarget | null;
  access(target: RestoreJobTarget): RepoAccess;
  check(signal: AbortSignal): Promise<{
    reachable: boolean;
    /** usb_missing and s3_refused (the app's check of a USB-Platte, of S3): not reachable, as any problem not named below. */
    problem?: 'host_key_changed' | 'auth_failed' | 'other_target' | 'signin_expired' | 'client_refused' | 'usb_missing' | 's3_refused';
    timedOutAfterMs?: number;
  }>;
  restic?: Pick<ResticClient, 'restore' | 'listDir' | 'walkTree'> & Partial<Pick<ResticClient, 'restorePreview'>>;
  /** restic oder places fehlen: „nicht eingerichtet" wie heute. */
  places?: RestorePlaces;
  limits: Limits;
  record: RestoreRecord;
  /** Ob ein Abbruch ein Stopp ist (interrupted) und kein „Abbrechen" (cancelled). */
  stopped(): boolean;
  /** Nur bei `to.kind === 'folder'`, vor dem Anlegen des Ordners ([] = ganzer Ordner). `excludes` nur, wenn `paths` [] ist. */
  narrow?(paths: string[], signal: AbortSignal): Promise<{ paths: string[] | 'nothing'; excludes: string[]; skipped: NarrowSkip[] }>;
  /** false: der neue Ordner übernimmt Besitzer und Rechte nicht, und es gibt keinen Schritt restore_owner_not_set (das Programm, F24). Vorgabe true. */
  copyOwner?: boolean;
  /** The language of the app at the time of the restore (R9: the name of the new folder). Without it German. */
  language?: () => Lang;
  now?: () => Date;
}

/**
 * What only the run of the app adds (runs/restore-run.ts), so that the app's record and log stay as they were before
 * 3b: its record is begun before anything else, and its log lines name its run. Without it the job begins nothing, and
 * its lines name no run.
 */
export interface RestoreJobRun {
  /** Before anything else, also before `deps.target` is read. */
  begin(): void;
  /** The log line of a restore restic or its check failed, by the name of the error. */
  failedLine(errorName: string): string;
  /** The log line of an error outside the steps (failedOutside); null: none. */
  outsideLine(errorName: string): string | null;
  /** The log line when not even the step of such an error could be written. */
  lostLine(errorName: string): string;
}

/** The job alone (the program): its log lines name the error, never its message (F11). */
const ALONE: RestoreJobRun = {
  begin: () => undefined,
  failedLine: (name) => `Zur\u00fcckholen gescheitert: ${name}`,
  outsideLine: (name) => `Zur\u00fcckholen gescheitert: ${name}`,
  lostLine: (name) => `Zur\u00fcckholen unerwartet beendet: ${name}`,
};

type JobRestic = NonNullable<RestoreJobDeps['restic']>;
/** The restic calls of an order for the old place: with the fresh preview. */
type PreviewRestic = Pick<ResticClient, 'restore' | 'restorePreview' | 'listDir' | 'walkTree'>;

const DETAIL_MAX = 2000;
/** The errors of making the new folder that mean: nothing can be written in this place (no right, read-only, full). */
const NO_WRITE_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOSPC']);
const UNREACHABLE = { reachable: false } as const;

type Aborted = 'cancelled' | 'interrupted';
type Mode = 'keep' | 'replace' | 'new_folder';

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : `kein Error-Objekt (${typeof err})`;
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

/** A limit as the data of a step names it. */
function secondsOf(limitMs: number): number {
  return Math.round(limitMs / 1000);
}

function withPreview(restic: JobRestic): restic is JobRestic & PreviewRestic {
  return restic.restorePreview !== undefined;
}

/** Whether an error of the fresh preview came from its limit (restic's or a file call's). */
function byLimit(err: unknown): boolean {
  return err instanceof TimeLimitError || (err instanceof ResticError && (err.kind === 'timed_out' || err.kind === 'stalled'));
}

/** The data of the step for a path narrow left out: `type` and `first` only when they are set. */
function skipData(skip: NarrowSkip): RunStep['data'] {
  return {
    path: skip.path, why: skip.why,
    ...(skip.type === undefined ? {} : { type: skip.type }),
    ...(skip.first === undefined ? {} : { first: skip.first }),
  };
}

type NarrowAnswer = Awaited<ReturnType<NonNullable<RestoreJobDeps['narrow']>>>;

/** An answer of narrow that the job cannot prove to narrow the request: it does nothing. Its message names no path. */
class NarrowAnswerError extends Error {
  constructor(what: string) {
    super(`The answer of narrow ${what}`);
    this.name = 'NarrowAnswerError';
  }
}

/**
 * null when `answer` only narrows the chosen paths (`chosen`, [] = the whole folder), else what is wrong with it:
 * `excludes` only beside the whole folder ([]); every path one of `chosen` or below one of them (a chosen folder
 * narrowed to its entries), and [] only for the whole folder; 'nothing' only with a reason in `skipped`.
 */
function wrongNarrowing(chosen: string[], answer: NarrowAnswer): string | null {
  const { paths, excludes, skipped } = answer;
  if (!Array.isArray(excludes) || !Array.isArray(skipped) || (paths !== 'nothing' && !Array.isArray(paths))) return 'is no answer';
  if (excludes.length > 0 && (paths === 'nothing' || paths.length > 0)) return 'leaves paths out beside chosen paths or nothing';
  if (paths === 'nothing') return skipped.length === 0 ? 'leaves nothing without a reason' : null;
  if (paths.length === 0) return chosen.length === 0 ? null : 'asks the whole folder for chosen paths';
  // relPathOf: below a chosen folder by its words only (`..`) is not below it.
  const narrows = (rel: string): boolean =>
    relPathOf(rel, { root: false }) === rel && chosen.some((one) => rel === one || rel.startsWith(`${one}/`));
  return paths.every(narrows) ? null : 'names a path that was not chosen';
}

/** The top entries of a state more than one restore takes, or more than a listing holds: not restored by halves. */
class TopTooLargeError extends Error {
  constructor() {
    super('The folder of the state has too many top entries to restore them one by one');
    this.name = 'TopTooLargeError';
  }
}

/**
 * Wie RestoreRun.restore vor 3b (runs/restore-run.ts ist jetzt sein Adapter); verwirft nie. Ohne restorePreview endet ein Auftrag `original` als restore_failed
 * (reason 'other'). `signal` aborts on „Abbrechen" and on a stop; `deps.stopped()` tells which. `run`: only the app's
 * run (RestoreJobRun).
 */
export async function restoreJob(
  deps: RestoreJobDeps, request: RestoreRequest, signal: AbortSignal, run: RestoreJobRun = ALONE,
): Promise<RunResult> {
  const job = new RestoreJob(deps, request, signal, run);
  try {
    return await job.restore();
  } catch (err) {
    job.failedOutside(err);
    return 'error';
  }
}

class RestoreJob {
  private readonly deps: RestoreJobDeps;
  private readonly request: RestoreRequest;
  private readonly signal: AbortSignal;
  private readonly run: RestoreJobRun;
  private readonly now: () => Date;
  private targetName: string | null = null;
  private lastAnnouncedAt: number | null = null;
  /** A step that makes the run a warning was written (an owner not handed over, a path left out). */
  private warned = false;
  /**
   * Where something may lie now: the folder just made (empty until restic writes), or the place restic was started
   * at. Every end step from then on names it (`destination`); null before.
   */
  private written: string | null = null;
  /**
   * The new folder could not be made in this place for want of the right, a read-only or a full disk (NO_WRITE_CODES):
   * the step of the error outside the steps (failedOutside) adds `noWrite: 1` and, while it names no place, `parent`.
   * The program's page tells this case apart; the app's page reads neither field.
   */
  private noWriteIn: string | null = null;

  constructor(deps: RestoreJobDeps, request: RestoreRequest, signal: AbortSignal, run: RestoreJobRun) {
    this.deps = deps;
    this.request = request;
    this.signal = signal;
    this.run = run;
    this.now = deps.now ?? (() => new Date());
  }

  async restore(): Promise<RunResult> {
    const { request } = this;
    this.run.begin();
    const { target } = this.deps;
    this.targetName = target?.name ?? null;
    const { to, paths } = request;
    this.step('info', 'restore_started', {
      targetName: this.targetName, stateTime: request.stateTime,
      destination: to.kind === 'original' ? to.place : to.parent,
      mode: this.modeOf(), count: paths.length, whole: paths.length === 0 ? 1 : 0,
    });
    const { restic, places } = this.deps;
    if (restic === undefined || places === undefined) {
      this.log('Zur\u00fcckholen nicht eingerichtet');
      this.step('error', 'restore_failed', { reason: 'other' });
      return 'error';
    }
    if (target === null) {
      this.step('error', 'restore_failed', { reason: 'other', targetName: null });
      return 'error';
    }
    // The browser's paths are never trusted (relPathOf); the route checked them already.
    if (paths.length > RESTORE_PATHS_MAX || paths.some((rel) => relPathOf(rel, { root: false }) !== rel)) {
      this.step('error', 'restore_failed', { reason: 'other', targetName: target.name });
      return 'error';
    }
    // Without the fresh preview the old place cannot be walked: nothing is touched.
    const previewing = withPreview(restic) ? restic : null;
    if (to.kind === 'original' && previewing === null) {
      this.step('error', 'restore_failed', { reason: 'other', targetName: target.name });
      return 'error';
    }
    this.announce({ percent: null, doneBytes: 0, totalBytes: 0 }, true);

    const reached = await this.checkTarget(target);
    if (reached !== null) return reached;

    let includes = paths;
    let excludes: string[] | null = null;
    const { narrow } = this.deps;
    if (to.kind === 'folder' && narrow !== undefined) {
      const narrowed = await this.narrow(narrow, target);
      if (narrowed.end !== null) return narrowed.end;
      includes = narrowed.paths;
      excludes = narrowed.excludes;
    }

    const placed = await this.place(places, target);
    if (placed.end !== null) return placed.end;
    // Etappe 8 (Design 3.6): `destination` is where restic and the walk after it read and write (the real path of a
    // place at a share link of Unraid); the steps name `shown`, the place as written.
    const { destination, shown, exists } = placed;

    const repo = this.deps.access(target);
    if (to.kind === 'original' && exists) {
      // Checked above: an order for the old place has the preview.
      if (previewing === null) throw new TypeError('The old place cannot be walked without the fresh preview');
      const walked = await this.walk(previewing, repo, target, destination);
      if (typeof walked === 'string') return walked;
      includes = walked.includes;
    }
    // Only an old place that was there, walked and previewed, is ever replaced: a new folder, or an old place the run
    // has just made, has nothing to replace.
    const overwrite = to.kind === 'original' && exists && to.replace ? 'if-changed' : 'never';
    // A cancel or a stop that came while the last check answered: restic does not start.
    if (this.signal.aborted) return this.abortedNow();
    return this.write(restic, repo, target, includes, excludes, destination, overwrite, shown);
  }

  /** null when the check found the target, else how the run ends. */
  private async checkTarget(target: RestoreJobTarget): Promise<RunResult | null> {
    let health: Awaited<ReturnType<RestoreJobDeps['check']>>;
    try {
      health = await this.deps.check(this.signal);
    } catch {
      health = UNREACHABLE;
    }
    if (this.signal.aborted) return this.abortedNow();
    if (health.reachable) return null;
    const named = { targetName: target.name, targetKind: target.kind };
    // As a backup's run says it (runner.ts): not the expected server, whatever else.
    if (health.problem === 'host_key_changed') {
      this.step('error', 'host_key_changed', named);
      return 'error';
    }
    // The sign-in at Microsoft expired: restic is never started.
    if (health.problem === 'signin_expired') {
      this.step('error', 'signin_expired', named);
      return 'error';
    }
    // Google refuses the app's client (or its Drive API is off): restic is never started. Only at Google Drive; any
    // other kind that answered it is not reachable, as before.
    if (health.problem === 'client_refused' && target.kind === 'gdrive') {
      this.step('error', 'gdrive_access_refused', named);
      return 'error';
    }
    // Another target answers where this one was (the program): nothing of it is read or written.
    if (health.problem === 'other_target') {
      this.step('error', 'target_unreachable', { ...named, otherTarget: 1 });
      return 'error';
    }
    const limitMs = health.timedOutAfterMs;
    if (limitMs === undefined) {
      this.step('error', 'target_unreachable', named);
    } else {
      // For the owner, who reads the log to learn whether a limit is too tight: no path, no name.
      this.log(`Zeitgrenze: Pr\u00fcfung des Ziels nach ${secondsOf(limitMs)} s aufgegeben`);
      this.step('error', 'target_unreachable', { ...named, reason: 'timed_out', limitSeconds: secondsOf(limitMs) });
    }
    return 'error';
  }

  /**
   * The program's narrowing of a new folder's paths, before the folder is made, under the limit of a search. What it
   * leaves out is told, and the run is a warning then; when nothing remains, nothing is made. A failure, or an answer
   * that is no narrowing of the request (wrongNarrowing), ends the run as a failed preview does: nothing made, nothing
   * written.
   */
  private async narrow(
    narrow: NonNullable<RestoreJobDeps['narrow']>, target: RestoreJobTarget,
  ): Promise<{ end: RunResult } | { end: null; paths: string[]; excludes: string[] }> {
    const narrowSignal = limitSignal(this.deps.limits.of('search', target.kind), this.signal);
    let narrowed: Awaited<ReturnType<typeof narrow>>;
    try {
      narrowed = await untilAborted(narrow(this.request.paths, narrowSignal), narrowSignal);
    } catch (err) {
      return { end: this.previewFailed(target, err) };
    }
    const wrong = wrongNarrowing(this.request.paths, narrowed);
    if (wrong !== null) return { end: this.previewFailed(target, new NarrowAnswerError(wrong)) };
    const { skipped } = narrowed;
    for (const skip of skipped.slice(0, RESTORE_SKIPPED_STEPS_MAX)) this.step('warning', 'restore_path_skipped', skipData(skip));
    if (skipped.length > RESTORE_SKIPPED_STEPS_MAX) {
      this.step('warning', 'restore_path_skipped', {
        count: skipped.length - RESTORE_SKIPPED_STEPS_MAX, why: skipped[RESTORE_SKIPPED_STEPS_MAX]!.why,
      });
    }
    if (skipped.length > 0) this.warned = true;
    if (narrowed.paths === 'nothing') return { end: 'warning' };
    return { end: null, paths: narrowed.paths, excludes: narrowed.excludes };
  }

  /**
   * Regel 5, F5: the old place checked again (and made at the real path of its checked parent when it is missing, I1),
   * or the parent checked and the new folder made in it, all under the limit of the check of a folder in a run. `end`
   * is how the run ends when it may not write.
   */
  private async place(
    places: RestorePlaces, target: RestoreJobTarget,
  ): Promise<
    | { end: RunResult; destination?: undefined; shown?: undefined; exists?: undefined }
    | { end: null; destination: string; shown: string; exists: boolean }
  > {
    const { to } = this.request;
    const copyOwner = this.deps.copyOwner ?? true;
    const placeSignal = limitSignal(this.deps.limits.of('folderCheck', target.kind), this.signal);
    const asked = to.kind === 'original' ? to.place : to.parent;
    try {
      let parent: string;
      let made: MadeFolder;
      let shown: string | null = null;
      if (to.kind === 'original') {
        const found = await untilAborted(places.original(to.place, placeSignal), placeSignal);
        // At a share link of Unraid: read and written at the real path, shown as written (Design 3.6 step 2).
        if (found.exists) return { end: null, destination: found.real ?? found.place, shown: found.place, exists: true };
        if (found.real !== undefined) shown = found.place;
        // I1: a missing old place is made here, as the new folder below (owner and rights of the folder above through
        // its handle), never by restic, which would make it for root alone. One that is there by now is not taken.
        parent = found.realParent;
        try {
          made = await untilAborted(makeFolderAt(parent, path.basename(found.place), placeSignal), placeSignal);
        } catch (err) {
          if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw err;
          this.step('error', 'restore_place_refused', { destination: asked });
          return { end: 'error' };
        }
      } else {
        parent = await untilAborted(places.folderParent(to.parent, placeSignal), placeSignal);
        const name = this.request.folderName ?? this.request.itemName;
        try {
          made = await untilAborted(makeRestoreFolder(parent, name, this.request.stateTime, placeSignal, copyOwner, this.deps.language?.()), placeSignal);
        } catch (err) {
          if (!(err instanceof NewFolderExhaustedError)) {
            if (NO_WRITE_CODES.has((err as NodeJS.ErrnoException | null)?.code ?? '')) this.noWriteIn = asked;
            throw err;
          }
          this.step('error', 'restore_folder_exists', { destination: to.parent });
          return { end: 'error' };
        }
      }
      // A missing old place behind a share link is shown as written and made in its real parent on the pool; any other
      // new folder is named by the path it was made at, as before.
      const named = shown ?? made.path;
      this.written = named;
      // Made at the real path of the checked parent: should a folder on the way have been swapped for a link since,
      // the new folder lies elsewhere, and nothing is written there.
      const real = await untilAborted(fileCall(() => fsp.realpath(made.path), placeSignal, { refuse: false }), placeSignal);
      if (real !== path.join(parent, made.name)) {
        this.step('error', 'restore_place_refused', { destination: asked });
        return { end: 'error' };
      }
      // Windows has no owner to hand over (F-m14); the program hands over none at all (F24).
      if (copyOwner && !made.ownerCopied && process.platform !== 'win32') {
        this.warned = true;
        this.step('warning', 'restore_owner_not_set', { destination: named });
      }
      return { end: null, destination: made.path, shown: named, exists: false };
    } catch (err) {
      if (this.signal.aborted) return { end: this.abortedNow() };
      if (err instanceof DestinationError) {
        this.step('error', 'restore_place_refused', { destination: asked });
        return { end: 'error' };
      }
      if (err instanceof TimeLimitError) {
        // No path, no name. `place`: the place did not answer in time, not the target (F11).
        this.log(`Zeitgrenze: Pr\u00fcfung des Orts eines Zur\u00fcckholens nach ${secondsOf(err.limitMs)} s aufgegeben`);
        this.step('error', 'restore_failed', this.withDestination({
          reason: 'timed_out', limitSeconds: secondsOf(err.limitMs), targetName: target.name, place: 1,
        }));
        return { end: 'error' };
      }
      throw err;
    }
  }

  /**
   * Q1, Q2: the fresh preview with the walk over the old place, also to keep. Without it the run knows no link on the
   * way: it ends without restic. To replace, it must match what the dialog showed. What it leaves out is told; what
   * remains goes to restic as includes, or the run ends when nothing remains.
   */
  private async walk(
    restic: PreviewRestic, repo: RepoAccess, target: RestoreJobTarget, place: string,
  ): Promise<RunResult | { includes: string[] }> {
    const { request } = this;
    const { to } = request;
    const previewSignal = limitSignal(this.deps.limits.of('restorePreview', target.kind), this.signal);
    let fresh: PlacePreview;
    try {
      fresh = await previewPlace(
        restic, repo, { stateId: request.stateId, treeRoot: request.treeRoot, chosen: request.paths, place }, previewSignal,
      );
    } catch (err) {
      return this.previewFailed(target, err);
    }
    if (to.kind === 'original' && to.replace) {
      const changed = to.shown === null ? [] : previewChanged(to.shown, fresh);
      if (changed !== null) {
        this.step('warning', 'restore_preview_changed', { count: changed.length > 0 ? changed.length : fresh.counts.updated });
        return 'warning';
      }
    }
    for (const { path: where, why } of fresh.skipped.slice(0, RESTORE_SKIPPED_STEPS_MAX)) {
      this.step('warning', 'restore_path_skipped', { path: where, why });
    }
    if (fresh.skipped.length > RESTORE_SKIPPED_STEPS_MAX) {
      this.step('warning', 'restore_path_skipped', { count: fresh.skipped.length - RESTORE_SKIPPED_STEPS_MAX });
    }
    if (fresh.skipped.length > 0) this.warned = true;
    let includes: string[] | 'nothing';
    try {
      includes = await includesAfter(request.paths, fresh.skipped, () => this.top(restic, repo, previewSignal));
    } catch (err) {
      return this.previewFailed(target, err);
    }
    if (includes === 'nothing') return 'warning';
    return { includes };
  }

  /** The top entries of the state, for a whole folder with a path left out; all of them or none. */
  private async top(restic: PreviewRestic, repo: RepoAccess, signal: AbortSignal): Promise<string[]> {
    const listing = await restic.listDir(repo, this.request.stateId, this.request.treeRoot, BROWSE_ENTRIES_MAX, signal);
    if (listing.truncated || listing.entries.length > RESTORE_PATHS_MAX) throw new TopTooLargeError();
    return listing.entries.map((entry) => `/${entry.name}`);
  }

  /** The fresh preview (or the narrowing) failed: nothing is written (a warning, restic never ran). */
  private previewFailed(target: RestoreJobTarget, err: unknown): RunResult {
    if (this.signal.aborted) return this.abortedNow();
    const detail = err instanceof ResticError ? resticDetail(target.kind, err.detail) : describeError(err);
    this.step('warning', 'restore_failed', { reason: byLimit(err) ? 'timed_out' : 'other', targetName: target.name },
      detail?.slice(0, DETAIL_MAX) ?? null);
    return 'warning';
  }

  /**
   * restic writes, in the access of the request's target (Regel 14), at `destination`; its end in steps, which name
   * `shown` (the place as written, Design 3.6).
   */
  private async write(
    restic: JobRestic, repo: RepoAccess, target: RestoreJobTarget, includes: string[], excludes: string[] | null,
    writeAt: string, overwrite: 'never' | 'if-changed', destination: string,
  ): Promise<RunResult> {
    let outcome: RestoreOutcome;
    this.written = destination;
    try {
      outcome = await restic.restore(
        repo, this.request.stateId, this.request.treeRoot, includes, writeAt, overwrite,
        {
          onProgress: (p) => this.progressed(p),
          silenceMs: this.deps.limits.of('restoreSilence', target.kind),
          verifyMs: this.deps.limits.verifyMs,
          // Only what narrow left out (the program); the app's run gives none.
          ...(excludes === null ? {} : { excludes }),
          ...(this.request.sparse === true ? { sparse: true } : {}),
        },
        this.signal,
      );
    } catch (err) {
      return this.restoreFailed(target, destination, err);
    }
    if (outcome.failedCount > 0 || outcome.failed.length > 0) {
      // Regel 12: restic ended before its check; no step claims the restore was done or checked.
      const written = outcome.failed.slice(0, RESTORE_FAILED_STEPS_MAX);
      for (const where of written) this.step('warning', 'restore_file_failed', { path: where });
      const rest = outcome.failedCount - written.length;
      if (rest > 0) this.step('warning', 'restore_more_failed', { count: rest });
      // Where they went and how many came back: restored and kept leave out every path with an error line; no bytes
      // (restic's number counts the failed files too), and nothing here says checked.
      this.step('warning', 'restore_incomplete', {
        files: outcome.restored, skipped: outcome.kept, destination, failed: outcome.failedCount,
      });
      return 'warning';
    }
    this.step('info', 'restore_done', { files: outcome.restored, skipped: outcome.kept, bytes: outcome.bytes, destination });
    return this.warned ? 'warning' : 'ok';
  }

  private restoreFailed(target: RestoreJobTarget, destination: string, err: unknown): RunResult {
    // A cancel counts only when this run asked for it; otherwise restic was ended from outside.
    if (err instanceof ResticError && err.kind === 'cancelled' && this.signal.aborted) return this.abortedNow();
    // Its name only: the message could quote what restic printed.
    this.log(this.run.failedLine(errorName(err)));
    if (err instanceof RestoreVerifyError) {
      this.step('error', 'restore_verify_failed', { destination });
      return 'error';
    }
    if (err instanceof ResticError) {
      const reason: FailureReason = err.kind === 'cancelled' ? 'other' : err.kind;
      const data: RunStep['data'] = err.limitMs === null
        ? { reason, targetName: target.name }
        : { reason, limitSeconds: secondsOf(err.limitMs), targetName: target.name };
      this.step('error', 'restore_failed', this.withDestination(data), resticDetail(target.kind, err.detail)?.slice(0, DETAIL_MAX) ?? null);
      return 'error';
    }
    if (this.signal.aborted) return this.abortedNow();
    this.step('error', 'restore_failed', this.withDestination({ reason: 'other', targetName: target.name }), describeError(err).slice(0, DETAIL_MAX));
    return 'error';
  }

  /** An error outside the steps above: its name in the log (F11), one step explains the result. Never throws. */
  failedOutside(err: unknown): void {
    const line = this.run.outsideLine(errorName(err));
    if (line !== null) this.log(line);
    try {
      const data = this.withDestination({ reason: 'other', targetName: this.targetName });
      if (this.noWriteIn !== null) {
        data.noWrite = 1;
        if (data.destination === undefined) data.parent = this.noWriteIn;
      }
      this.step('error', 'restore_failed', data, describeError(err).slice(0, DETAIL_MAX));
    } catch {
      this.log(this.run.lostLine(errorName(err)));
    }
  }

  private modeOf(): Mode {
    const { to } = this.request;
    if (to.kind === 'folder') return 'new_folder';
    return to.replace ? 'replace' : 'keep';
  }

  /** The abort, told in one step: a stop interrupts the run, „Abbrechen" cancels it. */
  private abortedNow(): Aborted {
    const end: Aborted = this.deps.stopped() ? 'interrupted' : 'cancelled';
    this.step('warning', end, this.withDestination({}));
    return end;
  }

  /** `data` with `destination` once something may lie there (`written`). */
  private withDestination(data: RunStep['data']): RunStep['data'] {
    return this.written === null ? data : { ...data, destination: this.written };
  }

  private progressed(p: RestoreProgress): void {
    this.announce({ percent: p.percent, doneBytes: p.doneBytes, totalBytes: p.totalBytes }, false);
  }

  /** At most once per PROGRESS_INTERVAL_MS, unless `always` (F25: the record only passes it on). */
  private announce(progress: { percent: number | null; doneBytes: number; totalBytes: number }, always: boolean): void {
    const at = this.now().getTime();
    if (!always && this.lastAnnouncedAt !== null && at - this.lastAnnouncedAt < PROGRESS_INTERVAL_MS) return;
    this.lastAnnouncedAt = at;
    this.deps.record.progress(progress);
  }

  /** One line; never throws. */
  private log(line: string): void {
    try {
      this.deps.record.log(line.replace(/\s+/g, ' ').slice(0, DETAIL_MAX));
    } catch {
      // Nothing is left to tell.
    }
  }

  private step(level: StepLevel, code: StepCode, data: RunStep['data'], detail: string | null = null): void {
    // The record may drop steps beyond its most on purpose (the app's run).
    this.deps.record.step(level, code, data, detail);
  }
}
