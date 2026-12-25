import path from 'node:path';
import type {
  AreaKind, CopyFailReason, FailureReason, LiveRun, PathStatus, RunResult, RunScope, RunStep, RunTrigger, StepCode, StepLevel,
} from '../api-types.ts';
import {
  errorForLog, runGroup, type DockerRunDeps, type GroupEnd, type GroupHeld, type GroupMember, type GroupWork, type HoldRecord,
  type PreparedMember,
} from '../docker/group-run.ts';
import { membersOf, planGroups, type NeedsSource, type PlannedGroup } from '../docker/groups.ts';
import { findTemplate, MetaError, removeMeta, writeMeta, type MetaPlace, type TemplateFound } from '../docker/meta.ts';
import { classifyMount, classifyWithoutDisk, containerPathToBackUp, isTicked, uniqueMounts } from '../docker/paths.ts';
import type { DockerMount } from '../docker/types.ts';
import { fileCall } from '../fs/bounded.ts';
import { folderToBackUp, isInside, PathError } from '../fs/paths.ts';
import { resticPathOf } from '../fs/share-link.ts';
import { CONTAINER_META_MAX_BYTES, LIMITS, limitSignal, STOP_WAIT_DEFAULT_S, TimeLimitError, type Limits } from '../limits.ts';
import { PROGRESS_INTERVAL_MS } from '../limits.ts';
import {
  escapeExclude, kindTagOf, ResticError, type BackupOutcome, type BackupProgress, type BackupRequest, type ResticClient,
} from '../restic/client.ts';
import { ownDiskFull } from '../restic/parse.ts';
import type { RestorePlaces } from '../restore/destination.ts';
import type { ReadGate } from '../restore/gate.ts';
import type { ContainerSettings } from '../store/containers.ts';
import type { Item, ItemStore, SourceState } from '../store/items.ts';
import type { PairKey, PairState, PairStore } from '../store/pairs.ts';
import type { ProtectedDayStore } from '../store/protected-days.ts';
import { localDay } from '../overview/days.ts';
import { hostName } from '../store/app-identity.ts';
import { effectiveRetention } from '../store/retention.ts';
import type { RunStore } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import { shrinkExpectedKey } from '../store/shrink-expected.ts';
import { sizeOutdatedKey } from '../store/size-outdated.ts';
import type { TargetKindStore } from '../store/target-kinds.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { noteUsual } from '../store/usual.ts';
import { compareRunOrder, isInternetKind, isPathKind } from '../targets/kinds.ts';
import { resticDetail } from '../targets/kinds.ts';
import type { TargetHealth, TargetService } from '../targets/service.ts';
import { defaultSchedule, kindPlan } from '../schedule/target-schedule.ts';
import type { AppSettingsOutcome, AppSettingsSaver } from '../app-settings/types.ts';
import { checkRule, checkTargetParts, checkTmpDirOf, type CheckDeps, type CheckEnd } from './check.ts';
import { trialRestore, trialRow, trialTmpDirOf, type TrialDeps, type TrialEnd } from './trial.ts';
import { cleanUp, cleanUpRule, noteStateCount, recordPruneEnd, type CleanUpEnd } from './clean-up.ts';
import { DirectCourse, type CopyOrder, type CourseNote, type DirectEnd } from './copy-course.ts';
import { entryFacts, recordNotes, recordPlan, resumePlan, type DecisionRecord, type FactsDeps } from './copy-facts.ts';
import { copySource, planEntry, planGroup, type EntryFacts, type EntryPlan } from './copy-plan.ts';
import { runCopySection, type CopyJob, type CopyRunContext } from './copy-run.ts';
import type { CopySizes } from './copy-size.ts';
import type { RunEvents } from './events.ts';
import { isFirstUpload, remainingSeconds, sameChoice, UploadProgress } from './first-upload.ts';
import { pairsOf, type RunPair } from './pairs.ts';
import { scopeAreas } from './scope-areas.ts';
import { backUpVm, type VmTurnContext } from './vm-turn.ts';
import type { VmRunDeps } from '../vm/hold.ts';
import type { Lang } from '../language.ts';

// Moved (3b): the detail of restic's text to targets/kinds.ts, the beat of the progress to limits.ts; named here still.
export { resticDetail, PROGRESS_INTERVAL_MS };
// Moved (Etappe 7): the server's name as restic takes it for --host, to store/app-identity.ts; named here still.
export { hostName };

// One backup run over pairs of folder and target (Spec 2.4, „Schnitt"): which
// pairs it holds and in which order says pairsOf. Each target of the run is
// checked once, and only a target that proved to hold the stored id is
// written to; then each pair is backed up, the folder and the target read
// again from the store when its turn comes. Whatever goes wrong with one pair,
// the run goes on with the next. After all backups, each target the run
// reached is thinned (each pair by its folder's own numbers, else the
// target's), cleaned up by Regel A (clean-up.ts) and measured. A run always
// ends recorded and announced, whatever is thrown inside it. Every call at a
// target and every check of a folder has its own time limit (limits.ts), a
// backup a limit of silence instead: a limit that strikes is neither a cancel
// nor a stop, it fails that one call with its own reason.

/** What a run works at right now (RunnerDeps.working). */
export interface WorkingBackup {
  targetId: string;
  limitKib: number | null;
  folder?: { id: string; excluded: string[] };
}

export interface RunnerDeps {
  items: ItemStore; targets: TargetStore; pairs: PairStore; runs: RunStore;
  targetService: Pick<TargetService, 'access' | 'check'> & Partial<Pick<TargetService, 'withTwoTargets'>>;
  restic: Pick<ResticClient, 'backup' | 'unlock' | 'usedBytes' | 'forget' | 'prune' | 'snapshots'>
    & Partial<Pick<ResticClient, 'copy' | 'listStates'>>
    /** Etappe 7, Design 4.4: without it no target is checked, in a run or by hand. */
    & Partial<Pick<ResticClient, 'check'>>
    /** Etappe 21: with `trials`, without them nothing is restored on trial. */
    & Partial<Pick<ResticClient, 'walkState' | 'restore'>>;
  /** Teil 5: für effectiveSchedule; ohne: jeder Rhythmus gilt als beschädigt (24 h, CP11). */
  settings?: Pick<SettingsStore, 'get'>;
  /**
   * Etappe 16: where the routes mark an entry whose exclusions just grew (store/shrink-expected.ts). Its next stored
   * backup then sets no hold, and the mark goes. Without it: no mark is ever seen.
   */
  shrinkExpected?: Pick<SettingsStore, 'get' | 'delete'>;
  /**
   * Etappe 21: where the new data and the time of the last backups of each pair are remembered (store/usual.ts), so one far
   * beyond them is told. Without it nothing is remembered.
   */
  usual?: Pick<SettingsStore, 'get' | 'set'>;
  /** Etappe 21: where the end of each trial restore is stored (store/trials.ts). Without it none is made. */
  trials?: Pick<SettingsStore, 'get' | 'set'>;
  /**
   * Etappe 9 (R16): the rows of target_kinds, for the numbers restic forget keeps (item ?? kind ?? target) and the rhythm
   * of a kind a copy is judged by. Without it: no rows, as before schema 13.
   */
  targetKinds?: Pick<TargetKindStore, 'get'>;
  /** CL5: die eine Stelle für `stats`; ohne: Größe einer ersten Kopie unbekannt (CP40). */
  copySizes?: Pick<CopySizes, 'size'>;
  serverName: string; configDir: string; sharesRoot: string; events: RunEvents; now?: () => Date;
  /** Design 2.6: the name of the states (--host); without it hostName(serverName). */
  statesHost?: () => string;
  /** How many runs wait behind this one (the queue tells); 0 without it. */
  waiting?: () => number;
  /** Gets the run's id once its result is stored (or could not be), before the end is announced. */
  ended?: (runId: string) => void;
  /**
   * Gets a line when something goes wrong that no step can record, and a „Zeitgrenze" line when the check of a
   * target or of a folder runs out of time.
   */
  log?: (line: string) => void;
  /**
   * True while a lock of a run cut off by the last stop may be left: the
   * unlock at the start of a run then removes every lock, also a live one of
   * someone else (as „Backups löschen" does, item-routes.ts). Never the unlock
   * before a clean-up (clean-up.ts).
   */
  removeAllLocks?: () => boolean;
  /** cleanUpHeldBack, asked when the clean-up would begin: true means the run does not clean up. */
  cleanUpHeldBack?: () => boolean;
  /** Without it, LIMITS. */
  limits?: Limits;
  /**
   * Told right before each restic `backup` which target it works at and with which upload limit (KiB/s, null without
   * one), and with null once it has ended. Gives a signal the queue aborts with ABORT_BY_LIMIT when the limit of that
   * target has changed; null when nothing is watching. Never told of a clean-up: that runs to its end with the limit
   * it began with. `folder`: the backup of a folder, with the subfolders it leaves out; the queue aborts the signal
   * with ABORT_BY_CHOICE when the folder leaves out others by now.
   */
  working?: (runId: string, backup: WorkingBackup | null) => AbortSignal | null;
  /**
   * S1: told true right before restic's `backup` of a first upload over the internet, and false once it has ended.
   * Gives the signal the queue aborts with ABORT_BY_YIELD to make room (aborted already when a run waits); null when
   * nothing is watching.
   */
  uploading?: (runId: string, on: boolean) => AbortSignal | null;
  /** S9, 2: an unfinished pair (a first upload) had its turn in this run. */
  tried?: (runId: string, pair: PairKey) => void;
  /**
   * Design 4.6: told true right before restic checks a part of a target, and false once it has ended. Gives the signal
   * the queue aborts with ABORT_BY_YIELD to make room for another job (aborted already when one waits); null when
   * nothing is watching.
   */
  checking?: (runId: string, on: boolean) => AbortSignal | null;
  /**
   * Etappe 7, Design 2.3: saves the app's settings into each target the run reached, as the last step of the target.
   * Without it nothing is saved.
   */
  appSettings?: AppSettingsSaver;
  /**
   * F3, optional so that no stand-in breaks: where a restore may write, and the restic calls of a restore (the queue's
   * runRestore). Without either a restore ends as an error with restore_failed and the line „Zurückholen nicht
   * eingerichtet".
   */
  places?: RestorePlaces;
  restoreRestic?: Pick<ResticClient, 'restore' | 'restorePreview' | 'listDir' | 'walkTree'>;
  /** The language of the app when a restore makes its new folder (R9); without it German. */
  language?: () => Lang;
  /** Q5: the gate of a target for readers, closed around a clean-up and around exclusive work that changes a target. */
  gate?: ReadGate;
  /** Etappe 4: the access to Docker and the group layer (docker/group-run.ts); without it no container is backed up. */
  docker?: DockerRunDeps;
  /**
   * Etappe 5: the access to libvirt and the hold layer (vm/hold.ts); `snapshots: false` reads no snapshot of libvirt.
   * Without it no VM is backed up and nothing is shut down: libvirt_unreachable for each switched-on VM of the run.
   * `restoreOpen(uuid)`: a restore of the whole VM is not finished (its memo names the VM): true; the memo cannot be
   * read: 'unreadable'. Either way the VM is not backed up.
   */
  vm?: VmRunDeps & { snapshots?: boolean; restoreOpen?: (uuid: string) => boolean | 'unreadable' };
  /**
   * The marked places a path of a container must not lie in (the places of the targets on a path and the app's data
   * folder): the same function the DockerCatalog of the overview gets. Without it: the locations of the targets on a
   * path and configDir, as the check of a folder takes them.
   */
  marked?: () => readonly string[];
  /**
   * Etappe 11 (T7.3, P13): where each backup run, at its end, writes the protected amount of the day. Without it nothing
   * is written (the many tests that build these deps).
   */
  protectedDays?: Pick<ProtectedDayStore, 'record'>;
}

/** Design 5.8 and 6.1. Patterns without escaping: they apply at every depth. */
export const GENERAL_EXCLUDES: readonly string[] = ['.Recycle.Bin', '.Trash-*'];
/** Beyond these, one step counts the rest, so the log keeps room for the following items. */
export const MAX_UNREADABLE_STEPS_PER_ITEM = 20;
/** The reason the queue aborts with when the app stops: the run is then interrupted, not cancelled. */
export const ABORT_BY_STOP = 'stop';
/** The reason the queue aborts the signal of `working` with when the upload limit of the target changed: a restart, neither a cancel nor a stop. */
export const ABORT_BY_LIMIT = 'limit';
/**
 * The reason the queue aborts the signal of `working` with when the folder that is backed up ticks other subfolders now
 * (beta, 20.12.2026): a restart with the new choice, neither a cancel nor a stop.
 */
export const ABORT_BY_CHOICE = 'choice';
/** The reason the queue aborts the signal of `uploading` with to make room for another job (S3): neither a cancel nor a stop. */
export const ABORT_BY_YIELD = 'yield';
/** A folder at least this big that shrinks to less than half holds its old states until the owner confirms. */
export const SHRINK_GUARD_MIN_BYTES = 1_000_000; // 1 MB
/** The setting that holds until when a lock of an interrupted run may still be left at a target. */
export const LOCKS_SUSPECT_SETTING = 'locks_suspect_until';
/** After that, restic itself takes a lock of another host for stale (after an update the container has another name). */
export const LOCKS_SUSPECT_MS = 30 * 60_000;

/**
 * True until the stored time; false without it or with a value that is no
 * time. A time further ahead than LOCKS_SUSPECT_MS was written by a clock that
 * was ahead: it counts for nothing, so the window cannot stay open by it.
 */
export function locksSuspect(settings: Pick<SettingsStore, 'get'>, now: Date): boolean {
  const left = Date.parse(settings.get(LOCKS_SUSPECT_SETTING) ?? '') - now.getTime();
  return Number.isFinite(left) && left > 0 && left <= LOCKS_SUSPECT_MS;
}

/** Two refresh intervals of restic after the window in which the app removes every lock. */
export const CLEAN_UP_HOLD_AFTER_WINDOW_MS = 10 * 60_000;

/**
 * True from the start of the lock window until CLEAN_UP_HOLD_AFTER_WINDOW_MS
 * after its end: no clean-up then. A program whose live lock the app removed
 * in the window works on without it and puts it back only at its next
 * refresh. A stored time further ahead than the window's length was written
 * by a wrong clock and does not count (as in locksSuspect).
 */
export function cleanUpHeldBack(settings: Pick<SettingsStore, 'get'>, now: Date): boolean {
  const left = Date.parse(settings.get(LOCKS_SUSPECT_SETTING) ?? '') - now.getTime();
  return Number.isFinite(left) && left <= LOCKS_SUSPECT_MS && left > -CLEAN_UP_HOLD_AFTER_WINDOW_MS;
}

/** What each step of a pair carries about its target: the name, and the upload limit when it has one. */
export function pairData(target: Pick<Target, 'name' | 'uploadLimitMbit'>): { targetName: string; uploadLimitMbit?: number } {
  return target.uploadLimitMbit === null
    ? { targetName: target.name }
    : { targetName: target.name, uploadLimitMbit: target.uploadLimitMbit };
}

const DETAIL_MAX = 2000;
const UNREACHABLE: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null };
const CHANGED = ['overview', 'runs', 'targets'] as const;

type Aborted = 'cancelled' | 'interrupted';
type ItemEnd = 'ok' | 'warning' | 'error' | Aborted;
type Refusal = 'source_missing' | 'source_not_allowed';
/** K1: Google's two refusals that close a Google Drive for the rest of a run. */
type Closing = 'upload_limit' | 'target_full';
/**
 * How the check and the unlock at the start of a run found a target: reached, the run aborted, or the step for each of
 * its pairs. `warning`: the step is a warning and the pairs keep their last result (a USB-Platte that is missing).
 */
type Opened = 'reached' | 'aborted' | { code: StepCode; data: RunStep['data']; warning?: true };
type Refused = Exclude<Opened, 'reached' | 'aborted'>;

/**
 * What a container backs up into each target of its turn (Design 7): the ticked paths and the meta folder; or a VM
 * (Design 4, VP20): every file of every chain and its folder below META_ROOT.
 */
interface ContainerBackup {
  kind: 'docker' | 'vms';
  paths: string[];
  metaDir: string;
  /** The paths that are not saved, each told once per backup (path_not_saved). */
  unsaved: { path: string; reason: PathStatus }[];
}

/** A container the run backs up, as the pairs of the run name it: its entry, its first pair's index, its targets. */
interface ContainerEntry {
  item: Item;
  index: number;
  targets: Target[];
}

/** One container in a run: its entry and settings as read when its turn came, its targets in this run. */
interface ContainerTurn {
  item: Item;
  /** The index of its first pair in the run (for the live display). */
  index: number;
  settings: ContainerSettings | null;
  /** The targets it is backed up into, in the order of the runs. */
  targets: Target[];
  /** The ticked, readable paths (check). */
  paths: string[];
  unsaved: { path: string; reason: PathStatus }[];
  /** Its ends: one per backup, and the level of each step about it that is not info. */
  ends: ItemEnd[];
  /** The targets a backup was begun at. */
  begun: Set<string>;
  /** Teil 5: its course in the hold (copy-course.ts); without it every target is backed up directly, as before. */
  course?: DirectCourse;
}

/**
 * Where a pair's backup stands: the target as last read (a failure names the limit it ran with), and, once it ended,
 * the id of the stored state, or that the state of a VM was incomplete (a failure at the entry, KD43).
 */
interface PairAt {
  target: Target;
  snapshotId?: string;
  entryFailed?: true;
}

/** What copying needs from restic and from the targets (CP32): the run copies only when all three are there. */
interface CopyKit {
  restic: Pick<ResticClient, 'copy' | 'listStates'>;
  targetService: Pick<TargetService, 'access' | 'check' | 'withTwoTargets'>;
}

/** A copy of the run's copy section, with the key of its group (one call per group, source and target). */
interface PlacedOrder {
  key: string;
  item: Item;
  order: CopyOrder;
}

/** How a direct backup in the hold ended, for the course (copy-course.ts); a container's failure is always at the target (CL3). */
function directEndOf(end: ItemEnd | null, at: PairAt): DirectEnd {
  switch (end) {
    case null:
      return { kind: 'skipped' };
    case 'ok':
    case 'warning':
      return at.snapshotId === undefined ? { kind: 'failed', side: 'target' } : { kind: 'stored', snapshotId: at.snapshotId };
    case 'error':
      return { kind: 'failed', side: at.entryFailed === true ? 'entry' : 'target' };
    case 'cancelled':
    case 'interrupted':
      return { kind: 'aborted' };
  }
}

/** One dash per character outside a-z and 0-9, nothing collapsed. */
function nameTag(name: string): string {
  return `name-${name.toLowerCase().replace(/[^a-z0-9]/gu, '-')}`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : `kein Error-Objekt (${typeof err})`;
}

/**
 * The reason a failure of restic names. A cancel restic did not get from this run is `other`; so is Google's daily
 * limit at any target but Google Drive (only restic's words decide the kind, and they can quote a path).
 */
function reasonOf(kind: ResticError['kind'], targetKind: Target['kind'] | null): FailureReason {
  if (kind === 'cancelled') return 'other';
  if (kind === 'upload_limit' && targetKind !== 'gdrive') return 'other';
  return kind;
}

/** A limit as the data of a step names it. */
function secondsOf(limitMs: number): number {
  return Math.round(limitMs / 1000);
}

/** The data of a step about a target that did not answer within `limitMs`. */
function targetTimedOut(limitMs: number, targetName: string): RunStep['data'] {
  return { reason: 'timed_out', limitSeconds: secondsOf(limitMs), targetName };
}

/**
 * The hold of an entry after a stored backup that found `size` bytes. Without
 * a hold, any stored backup, complete or not, that finds a folder of at least
 * SHRINK_GUARD_MIN_BYTES shrunk to less than half, or a folder of any size
 * suddenly empty, holds at the old size: an incomplete one must not lower the
 * size the next backup is compared with unnoticed. A hold ends once the
 * folder is half its held size again, whatever else the backup reports.
 */
export function holdAfter(state: SourceState, size: number): number | null {
  const { holdBytes: hold, lastSizeBytes: previous } = state;
  if (hold !== null) return size >= hold / 2 ? null : hold;
  if (previous === null) return null;
  if (previous > 0 && size === 0) return previous;
  if (previous >= SHRINK_GUARD_MIN_BYTES && size < previous / 2) return previous;
  return null;
}

/** The queue asked a first upload to make room (read anew each time: the queue aborts it while restic works). */
function roomAsked(yieldSignal: AbortSignal | null): boolean {
  return yieldSignal?.aborted === true;
}

function isAborted(end: ItemEnd): end is Aborted {
  return end === 'cancelled' || end === 'interrupted';
}

/** How a clean-up counts for the run's result; null when it does not count. */
function endOfCleanUp(cleanedUp: CleanUpEnd): ItemEnd | null {
  switch (cleanedUp.kind) {
    case 'failed':
    case 'unreachable':
    case 'states_missing':
    case 'timed_out':
      return 'warning';
    case 'stopped':
      return 'interrupted';
    case 'done':
    case 'skipped':
      return null;
  }
}

/**
 * How a check counts for the run's result (Design 6, PD26): a damage is an error, a check that did not finish or did
 * not begin a warning; null when it does not count. A cancel is told by the run itself.
 */
function endOfCheck(checked: Exclude<CheckEnd, 'cancelled'>): ItemEnd | null {
  switch (checked) {
    case 'damaged':
      return 'error';
    case 'incomplete':
    case 'states_missing':
      return 'warning';
    case 'completed':
    case 'paused':
      return null;
  }
}

/** The step of a saving of the settings that ended, and how it counts for the run's result (Design 2.3, 2.7, 6). */
function appSettingsStep(outcome: AppSettingsOutcome, targetName: string): { level: StepLevel; code: StepCode; data: RunStep['data']; end: ItemEnd | null } {
  switch (outcome.kind) {
    case 'saved':
      return { level: 'info', code: 'app_settings_saved', data: { targetName }, end: null };
    case 'failed':
      return {
        level: 'warning', code: 'app_settings_failed', end: 'warning',
        data: outcome.limitMs === null
          ? { targetName, reason: outcome.reason }
          : { targetName, reason: outcome.reason, limitSeconds: secondsOf(outcome.limitMs) },
      };
    case 'taken_over':
      return { level: 'error', code: 'target_taken_over', data: { targetName, at: outcome.at }, end: 'error' };
  }
}

/** The worst end; `info` steps make none. */
function resultOf(ends: readonly ItemEnd[]): RunResult {
  if (ends.includes('interrupted')) return 'interrupted';
  if (ends.includes('cancelled')) return 'cancelled';
  if (ends.includes('error')) return 'error';
  if (ends.includes('warning')) return 'warning';
  return 'ok';
}

/** The targets of the pairs, each once, in the order of the runs. */
function targetsOf(pairs: readonly RunPair[]): Target[] {
  const byId = new Map<string, Target>();
  for (const { target } of pairs) if (!byId.has(target.id)) byId.set(target.id, target);
  return [...byId.values()].sort(compareRunOrder);
}

/** What checkTargetParts gets from a run; null when the run has no restic check (nothing is checked then). */
function checkDepsOf(
  deps: RunnerDeps, runId: string, limits: Limits, log: (line: string) => void, report: Pick<CheckDeps, 'step' | 'live'>,
): CheckDeps | null {
  const check = deps.restic.check;
  if (typeof check !== 'function') return null;
  const restic = deps.restic as Pick<ResticClient, 'check' | 'snapshots'>;
  return {
    restic, targets: deps.targets, access: (target) => deps.targetService.access(target), limits,
    tmpDir: checkTmpDirOf(deps.configDir), ...report, log,
    checking: (on) => deps.checking?.(runId, on) ?? null,
  };
}

/** What trialRestore gets from a run; null when the run is not set up for it (nothing is tried then). */
function trialDepsOf(
  deps: RunnerDeps, runId: string, limits: Limits, log: (line: string) => void, step: TrialDeps['step'],
): TrialDeps | null {
  const settings = deps.trials;
  if (settings === undefined || typeof deps.restic.walkState !== 'function' || typeof deps.restic.restore !== 'function') return null;
  return {
    restic: deps.restic as TrialDeps['restic'], items: deps.items, settings, access: (target) => deps.targetService.access(target),
    limits, tmpDir: trialTmpDirOf(deps.configDir), step, log, checking: (on) => deps.checking?.(runId, on) ?? null,
  };
}

/** How a trial restore that was not cancelled counts for the run's result: only files that did not come back, as an error. */
function endOfTrial(tried: Exclude<TrialEnd, 'cancelled'>): ItemEnd | null {
  return tried === 'failed' ? 'error' : tried === 'incomplete' ? 'warning' : null;
}

/**
 * Design 4.5, „Jetzt prüfen": a run of the kind `check` at one target. It only checks: nothing is backed up, thinned,
 * cleaned up, measured or saved. Refused (a step, nothing called at the target) for a target taken over, held back
 * after an interrupted run or deferred for a begun first upload; otherwise the check of the target (as at the start of
 * a run), the plain unlock, then checkTargetParts, which goes on with an open round or begins one. Never rejects: the
 * run is finished, `run: null` and the `changed` events are sent, whatever happens inside. `signal` aborts on a cancel
 * and on a stop of the app; the stop interrupts the run, a cancel cancels it, the round stays.
 */
export async function runCheck(
  deps: RunnerDeps, runId: string, targetId: string, signal: AbortSignal,
  stopSignal: AbortSignal = new AbortController().signal,
): Promise<RunResult> {
  const now = deps.now ?? (() => new Date());
  const limits = deps.limits ?? LIMITS;
  const log = (line: string): void => {
    try {
      deps.log?.(line.replace(/\s+/g, ' ').slice(0, DETAIL_MAX));
    } catch {
      // Nothing is left to tell.
    }
  };
  const step = (level: StepLevel, code: StepCode, data: RunStep['data'] = {}): void => {
    deps.runs.addStep(runId, { itemName: null, level, code, data, detail: null });
  };
  const aborted = (): RunResult => {
    const end = signal.reason === ABORT_BY_STOP || stopSignal.aborted ? 'interrupted' : 'cancelled';
    step('warning', end);
    return end;
  };
  let result: RunResult = 'error';
  try {
    deps.runs.begin(runId, { itemCount: 0, areas: [] });
    deps.events.emit({ type: 'changed', what: 'runs' });
    result = await (async (): Promise<RunResult> => {
      const target = deps.targets.get(targetId);
      // Removed while the run waited: nothing to check.
      if (target === null) return 'ok';
      const targetName = target.name;
      const checkDeps = checkDepsOf(deps, runId, limits, log, {
        step: (level, code, data) => step(level, code, data),
        live: (checking) => deps.events.emit({
          type: 'run',
          run: {
            id: runId, itemName: null, itemIndex: 0, itemCount: 0, percent: null, waiting: deps.waiting?.() ?? 0,
            ...(checking === null ? {} : { checkTarget: checking }),
          },
        }),
      });
      if (checkDeps === null) throw new Error('Prüfen nicht eingerichtet');
      if (target.takenOverAt !== null) {
        step('error', 'target_taken_over', { targetName, at: target.takenOverAt });
        return 'error';
      }
      const row = deps.targets.check(target.id);
      if (row === null) throw new Error('Keine Zeile der Prüfungen');
      let heldBack: boolean;
      try {
        heldBack = deps.cleanUpHeldBack?.() ?? false;
      } catch {
        heldBack = true;
      }
      const rule = checkRule(target, row, 'by_hand', { pairs: deps.pairs, now: now(), heldBack });
      if (rule === 'deferred') {
        step('info', 'check_deferred', { targetName });
        return 'ok';
      }
      // Asked for while the window after an interrupted run was not open yet: a lock may still be someone's.
      if (rule !== 'check') {
        step('warning', 'check_incomplete', { targetName, reason: 'locked' });
        return 'warning';
      }
      // As at the start of a run: only a target found with its stored id is called.
      let health: TargetHealth;
      try {
        health = await deps.targetService.check(target.id, signal, { limit: 'runCheck' });
      } catch {
        health = UNREACHABLE;
      }
      if (signal.aborted) return aborted();
      if (!health.reachable) {
        const limitMs = health.timedOutAfterMs;
        step('error', 'target_unreachable', limitMs === undefined
          ? { targetName, targetKind: target.kind }
          : { ...targetTimedOut(limitMs, targetName), targetKind: target.kind });
        return 'error';
      }
      let removeAll = false;
      try {
        removeAll = deps.removeAllLocks?.() ?? false;
      } catch {
        // Only the plain unlock then.
      }
      try {
        await deps.restic.unlock(deps.targetService.access(target), { all: removeAll, signal: limitSignal(limits.of('unlock', target.kind), signal) });
      } catch {
        // A lock that stays makes the check end as locked; that is recorded there.
      }
      if (signal.aborted) return aborted();
      const checked = await checkTargetParts(checkDeps, target, now, signal);
      if (checked === 'cancelled') return aborted();
      deps.events.emit({ type: 'changed', what: 'targets' });
      let end = endOfCheck(checked);
      // Etappe 21: by hand the way back is tried too, whenever the check found all well.
      const trial = checked === 'completed' ? trialDepsOf(deps, runId, limits, log, step) : null;
      if (trial !== null) {
        checkDeps.live({ id: target.id, name: targetName, part: 1, parts: 1, startedAt: now().toISOString(), trial: true });
        const tried = await trialRestore(trial, target, now, signal);
        if (tried === 'cancelled') return aborted();
        deps.events.emit({ type: 'changed', what: 'targets' });
        end = endOfTrial(tried);
      }
      return end === null ? 'ok' : end === 'error' ? 'error' : 'warning';
    })();
  } catch (err) {
    log(`Prüfen ${runId} unerwartet beendet: ${describeError(err)}`);
    try {
      step('warning', 'check_incomplete', { reason: 'other', targetName: deps.targets.get(targetId)?.name ?? '' });
    } catch {
      // The result tells it.
    }
    result = 'warning';
  } finally {
    try {
      deps.runs.finish(runId, result, { newBytes: 0, itemCount: 0, areas: [] });
    } catch (err) {
      log(`Lauf ${runId} konnte nicht abgeschlossen werden: ${describeError(err)}`);
    }
    try {
      deps.ended?.(runId);
    } catch (err) {
      log(`Lauf ${runId}: Ende nicht weitergegeben: ${describeError(err)}`);
    }
    deps.events.emit({ type: 'run', run: null });
    for (const what of CHANGED) deps.events.emit({ type: 'changed', what });
  }
  return result;
}

/**
 * Never rejects: the run is finished, `run: null` and the `changed` events are
 * sent, whatever happens inside. `signal` aborts on a cancel and on a stop of
 * the app, `stopSignal` only on a stop (left out: one that never aborts); only
 * the latter reaches a clean-up once it has begun. `signal` also reaches the
 * checks of the targets, the unlocks, the measuring and the count. `run.trigger`
 * decides with the scope which targets the run cleans up (Regel A).
 */
export async function runBackup(
  deps: RunnerDeps, runId: string, run: { scope: RunScope; trigger: RunTrigger }, signal: AbortSignal,
  stopSignal: AbortSignal = new AbortController().signal,
): Promise<RunResult> {
  const backupRun = new BackupRun(deps, runId, run, signal, stopSignal);
  let result: RunResult = 'error';
  try {
    result = await backupRun.backUp();
  } catch (err) {
    backupRun.failedOutside(err);
  } finally {
    backupRun.end(result);
  }
  return result;
}

class BackupRun {
  private readonly deps: RunnerDeps;
  private readonly runId: string;
  private readonly run: { scope: RunScope; trigger: RunTrigger };
  private readonly signal: AbortSignal;
  /** Aborted only by a stop of the app, also after a cancel aborted `signal` already. */
  private readonly stopSignal: AbortSignal;
  private readonly now: () => Date;
  /** The pairs of the run. */
  private itemCount = 0;
  /** The folders of the run, with a target or without. */
  private folderCount = 0;
  /** The containers of the run, with a target or without. */
  private containerCount = 0;
  /** The VMs of the run, with a target or without. */
  private vmCount = 0;
  private newBytes = 0;
  private lastAnnouncedAt: number | null = null;
  /** Pairs whose backup in this run went well, in the order of the backups. */
  private readonly tidy: RunPair[] = [];
  /**
   * Folders that had a hold before the run, or after one of their backups in
   * it: none of their pairs is thinned in this run, in any target. A hold that
   * ended in this run removes nothing yet; the next run does.
   */
  private readonly held = new Set<string>();
  /** Folders whose retention_paused this run has recorded: once per folder and run. */
  private readonly pausedTold = new Set<string>();
  /** Etappe 21: the entries whose subfolders were chosen anew before this run: new data is what the person asked for. */
  private readonly chosenAnew = new Set<string>();
  /**
   * Targets at which a backup of this run failed for another reason than a
   * full target: the run does not clean them up, or it would throw away what
   * that backup had stored already, and the next backup would start that
   * folder from the beginning.
   */
  private readonly failedAt = new Set<string>();
  /**
   * Targets at which a removal of old states ran out of time: it may have
   * removed states, and the target does not answer in time. The run removes
   * nothing more there, does not clean it up and does not measure it.
   */
  private readonly removingTimedOutAt = new Set<string>();
  /**
   * K1 (Frage 5 of Google Drive, „in Ruhe lassen“): each Google Drive whose backup or copy in this run ended with
   * Google's daily limit or as full, with the reason of that first refusal. For the rest of the run restic is not
   * started there: each later pair is entered at once as the refused one was, nothing is stopped or shut down for it,
   * and the end of the run neither thins, cleans up nor measures it. Only in memory: the next run tries again.
   */
  private readonly closedAt = new Map<string, Closing>();
  /** A first upload of this run made room for another job (S3): then the run neither thins, cleans up, measures nor counts. */
  private yielded = false;
  /**
   * P7, Design 4.6: a part of a check made room for another job. From then on the run checks, cleans up and measures no
   * target, but still thins and saves the settings.
   */
  private checkPaused = false;
  /** A write of the progress of a first upload failed in this run: logged once. */
  private uploadStoreFailed = false;
  private readonly limits: Limits;
  /** Teil 5: what copying needs; null: every target of a container or a VM is backed up directly, as before (CP32). */
  private readonly copying: CopyKit | null;
  /** The copies of the run's copy section, in the order of the pairs (Design 5). */
  private readonly orders: PlacedOrder[] = [];
  /** Sources that are no target of this run and that its opening reached (CP52): read, never thinned, cleaned up or measured. */
  private readonly sourcesReached = new Set<string>();
  /**
   * Review M5: the store could not be read when the sources were to be opened (CP52): its error, and the targets of the
   * run (only a source among them was opened). null: the sources were opened.
   */
  private sourcesUnknown: { error: unknown; inRun: ReadonlySet<string> } | null = null;
  /** The targets as the store held them at the start of the run: a source removed meanwhile keeps its name in a step. */
  private startTargets = new Map<string, Target>();
  /** The targets of the run the opening (and step 0) reached; set in backUpPairs. */
  private reached: ReadonlySet<string> = new Set();
  /** The index of each entry's first pair in the run (for the live display of a copy). */
  private readonly firstIndex = new Map<string, number>();
  /** Counts the groups of containers, so that each group's copies go into calls of their own. */
  private groupCount = 0;

  constructor(
    deps: RunnerDeps, runId: string, run: { scope: RunScope; trigger: RunTrigger }, signal: AbortSignal, stopSignal: AbortSignal,
  ) {
    this.deps = deps;
    this.runId = runId;
    this.run = run;
    this.signal = signal;
    this.stopSignal = stopSignal;
    this.now = deps.now ?? (() => new Date());
    this.limits = deps.limits ?? LIMITS;
    const { restic, targetService } = deps;
    this.copying = typeof restic.copy === 'function' && typeof restic.listStates === 'function'
      && typeof targetService.withTwoTargets === 'function'
      ? {
        restic: restic as Pick<ResticClient, 'copy' | 'listStates'>,
        targetService: targetService as Pick<TargetService, 'access' | 'check' | 'withTwoTargets'>,
      }
      : null;
  }

  async backUp(): Promise<RunResult> {
    let found: ReturnType<typeof pairsOf>;
    try {
      found = pairsOf(this.deps, this.run.scope);
    } catch (err) {
      // The run had its turn all the same: it begins, then the error takes its path.
      this.beginWithoutItems();
      throw err;
    }
    const { withoutTarget } = found;
    // A run `uploads` never holds anything: without copying, a container's or a VM's pair has no place in it (CP32).
    const pairs = this.run.scope.kind === 'uploads' && this.copying === null
      ? found.pairs.filter((pair) => pair.item.kind === 'folders')
      : found.pairs;
    this.itemCount = pairs.length;
    const entries = [...pairs.map((pair) => pair.item), ...withoutTarget];
    this.containerCount = entries.filter((item) => item.kind === 'docker').length;
    this.vmCount = entries.filter((item) => item.kind === 'vms').length;
    this.folderCount = entries.length - this.containerCount - this.vmCount;
    this.begin();
    const ends: ItemEnd[] = [];
    for (const listed of withoutTarget) {
      const end = await this.forItem(listed, { target: null }, async (item) => {
        this.step(item.name, 'error', 'no_target');
        return 'error';
      });
      if (end !== null) ends.push(end);
    }
    if (pairs.length > 0) ends.push(...(await this.backUpPairs(pairs)));
    return resultOf(ends);
  }

  /** An error outside the pairs: one step without an item name explains the result. Never throws. */
  failedOutside(err: unknown): void {
    try {
      this.step(null, 'error', 'backup_failed', { reason: 'other' }, describeError(err).slice(0, DETAIL_MAX));
    } catch {
      this.log(`Lauf ${this.runId} unerwartet beendet: ${describeError(err)}`);
    }
  }

  /** Never throws. */
  end(result: RunResult): void {
    try {
      this.deps.runs.finish(this.runId, result, { newBytes: this.newBytes, itemCount: this.itemCount, areas: this.areas() });
    } catch (err) {
      this.log(`Lauf ${this.runId} konnte nicht abgeschlossen werden: ${describeError(err)}`);
    }
    // Etappe 11 (T7.3): the protected amount of today, after every result. Never turns an ended run into an error; the
    // line names no path and no entry, only the kind of the error.
    try {
      const now = this.now();
      this.deps.protectedDays?.record(localDay(now), this.deps.items.protectedSum(), now.toISOString());
    } catch (err) {
      this.log(`Lauf ${this.runId}: gesicherte Menge des Tages nicht gespeichert: ${err instanceof Error ? err.name : typeof err}`);
    }
    try {
      this.deps.ended?.(this.runId);
    } catch (err) {
      this.log(`Lauf ${this.runId}: Ende nicht weitergegeben: ${describeError(err)}`);
    }
    this.deps.events.emit({ type: 'run', run: null });
    for (const what of CHANGED) this.deps.events.emit({ type: 'changed', what });
  }

  private areas(): AreaKind[] {
    const areas: AreaKind[] = [];
    if (this.folderCount > 0) areas.push('folders');
    if (this.containerCount > 0) areas.push('docker');
    if (this.vmCount > 0) areas.push('vms');
    return areas;
  }

  /** The run's turn has come; the log page learns it at once. */
  private begin(): void {
    this.deps.runs.begin(this.runId, { itemCount: this.itemCount, areas: this.areas() });
    this.deps.events.emit({ type: 'changed', what: 'runs' });
  }

  /** Never throws: the error that called it is the one the step records. */
  private beginWithoutItems(): void {
    try {
      this.begin();
    } catch (err) {
      this.log(`Lauf ${this.runId} konnte nicht beginnen: ${describeError(err)}`);
    }
  }

  /** How an abort ends the run: a stop of the app interrupts it, a press of the button cancels it. */
  private aborted(): Aborted {
    return this.signal.reason === ABORT_BY_STOP ? 'interrupted' : 'cancelled';
  }

  /** The abort, told in one step without an entry's name. */
  private abortedBetween(): Aborted {
    const end = this.aborted();
    this.step(null, 'warning', end);
    return end;
  }

  /** One line; never throws. */
  private log(line: string): void {
    try {
      this.deps.log?.(line.replace(/\s+/g, ' ').slice(0, DETAIL_MAX));
    } catch {
      // Nothing is left to tell.
    }
  }

  /** Steps 2 to 4 of Spec 2.4: check and unlock each target once, back up each pair, then finish each target reached. */
  private async backUpPairs(pairs: RunPair[]): Promise<ItemEnd[]> {
    // A hold from before the run keeps a folder from being thinned in this run, even should the hold end in it.
    for (const id of new Set(pairs.map((pair) => pair.item.id))) {
      if (this.deps.items.sourceState(id).holdBytes !== null) this.held.add(id);
    }
    const targets = targetsOf(pairs);
    // Asked once, at the start of the run: what it says later does not count.
    const removeAll = this.removeAllLocks();
    const ends: ItemEnd[] = [];
    const reached = new Set<string>();
    /** When the check of each reached target ended (step 0 of Design 3 checks again when it is too old). */
    const checkedAt = new Map<string, number>();
    for (const target of targets) {
      // P6, Design 2.7: another server took the target over. One step for the run; nothing is called at the target, and
      // its pairs stay as they are (no result, no date).
      if (target.takenOverAt !== null) {
        this.step(null, 'error', 'target_taken_over', { targetName: target.name, at: target.takenOverAt });
        ends.push('error');
        continue;
      }
      const opened = await this.openTarget(target, removeAll);
      // A cancel or a stop during a check or an unlock ends the run at once: no further target is called.
      if (opened === 'aborted') {
        ends.push(this.abortedBetween());
        return ends;
      }
      if (opened === 'reached') {
        reached.add(target.id);
        checkedAt.set(target.id, this.now().getTime());
        continue;
      }
      // Not reachable means: not the expected target. Each of its pairs gets the step; nothing is written to it.
      for (const pair of pairs) {
        if (pair.target.id !== target.id) continue;
        const end = await this.forItem(pair.item, { target }, async (item) => {
          // A container's or a VM's first upload is never tracked as progress (P7, VD18).
          if (item.kind === 'folders') this.noteTried(item, target);
          return this.refusedAt(item, target, opened);
        });
        if (end !== null) ends.push(end);
      }
    }
    this.reached = reached;
    if (this.copying !== null) {
      for (const [index, pair] of pairs.entries()) if (!this.firstIndex.has(pair.item.id)) this.firstIndex.set(pair.item.id, index + 1);
      // CP52: the source of each container and VM that is no target of this run, opened as one, only to be read.
      if ((await this.openSources(pairs, targets, removeAll)) === 'aborted') {
        ends.push(this.abortedBetween());
        return ends;
      }
    }

    /** Targets at which a pair had its turn: only they may be cleaned up. */
    const hadTurn = new Set<string>();
    /** Targets that did not answer the check again before a stop or a shutdown: each later pair there gets the same step. */
    const refusedLater = new Map<string, Refused>();
    /** The pairs of containers: after all folders (Design 3), at the targets reached. */
    const containerPairs: { pair: RunPair; index: number }[] = [];
    /** The pairs of VMs: after all containers (Design 6), at the targets reached. */
    const vmPairs: { pair: RunPair; index: number }[] = [];
    /** The run `uploads`: the begun first copies of containers and VMs; never held (Design 5, CP42). */
    const resumed: RunPair[] = [];
    for (const [index, pair] of pairs.entries()) {
      if (!reached.has(pair.target.id)) continue;
      if (pair.item.kind !== 'folders' && this.run.scope.kind === 'uploads') {
        resumed.push(pair);
        continue;
      }
      if (pair.item.kind === 'docker') {
        containerPairs.push({ pair, index });
        continue;
      }
      if (pair.item.kind === 'vms') {
        vmPairs.push({ pair, index });
        continue;
      }
      // Also catches a cancel that came too late for the previous pair, whose backup then ended normally.
      if (this.signal.aborted) {
        ends.push(this.abortedBetween());
        return ends;
      }
      // After making room this run begins no further first upload (S3); they are the last pairs of the run.
      if (this.yielded && this.isFirstUploadPair(pair.item, pair.target)) continue;
      // The target as the pair's backup last read it: a failure names the limit that backup ran with.
      const at = { target: pair.target };
      const end = await this.forItem(pair.item, at, (item) => this.backUpPair(item, pair.target, index + 1, pairs.length, at));
      if (end === null) continue;
      ends.push(end);
      hadTurn.add(pair.target.id);
      if (isAborted(end)) return ends;
    }

    if (containerPairs.length > 0) {
      // A cancel that came too late for the last folder, whose backup then ended normally.
      if (this.signal.aborted) {
        ends.push(this.abortedBetween());
        return ends;
      }
      const containerEnds = await this.backUpContainers(containerPairs, pairs.length, reached, checkedAt, refusedLater, hadTurn);
      ends.push(...containerEnds);
      if (containerEnds.some(isAborted)) return ends;
    }

    if (vmPairs.length > 0) {
      // A cancel that came too late for the last folder or container, whose backup then ended normally.
      if (this.signal.aborted) {
        ends.push(this.abortedBetween());
        return ends;
      }
      const vmEnds = await this.backUpVms(vmPairs, pairs.length, reached, checkedAt, refusedLater, hadTurn);
      ends.push(...vmEnds);
      if (vmEnds.some(isAborted)) return ends;
    }

    if (resumed.length > 0) {
      const resumedEnds = await this.resumeCopies(resumed, hadTurn);
      ends.push(...resumedEnds);
      if (resumedEnds.some(isAborted)) return ends;
    }

    // Design 5, CD9: the copies after the folders, containers and VMs, before the end of each target.
    // After a first upload made room, no first copy begins either (S3); the ordinary copies go on as the backups did.
    const jobs = this.copying === null ? [] : this.copyJobs().filter((job) => !(this.yielded && job.first));
    if (this.copying !== null && jobs.length > 0) {
      if (this.signal.aborted) {
        ends.push(this.abortedBetween());
        return ends;
      }
      const section = await runCopySection(this.copyContext(this.copying, pairs.length), jobs);
      ends.push(...section.ends);
      if (section.yielded) this.yielded = true;
      if (section.ends.some(isAborted)) return ends;
    }

    if (this.yielded) return ends;
    for (const target of targets) {
      if (!reached.has(target.id)) continue;
      // A cancel or a stop that came during the last backup, or after the work of the target before, leaves this
      // target as it is: the run says so.
      if (this.signal.aborted || this.stopSignal.aborted) {
        const end = this.lateAbort(false);
        if (end !== null) {
          this.step(null, 'warning', end);
          ends.push(end);
        }
        return ends;
      }
      // K1: a closed Google Drive gets nothing that writes or waits: its successes of this run are thinned by the next.
      if (this.closedAt.has(target.id)) continue;
      const targetEnds = await this.finishTarget(target, hadTurn.has(target.id), pairs.length);
      ends.push(...targetEnds);
      if (targetEnds.some(isAborted)) return ends;
    }
    return ends;
  }

  /**
   * The check (with the longer limit of a run's check: when it strikes, the
   * whole run is lost at that target) and, for a target found, one unlock.
   */
  private async openTarget(target: Target, removeAll: boolean, asSource = false): Promise<Opened> {
    const checked = await this.checkTarget(target, asSource);
    if (checked !== 'reached') return checked;
    try {
      await this.deps.restic.unlock(this.deps.targetService.access(target), {
        all: removeAll, signal: limitSignal(this.limits.of('unlock', target.kind), this.signal),
      });
    } catch (err) {
      // A target that does not answer in time: otherwise each backup would wait out its silence. A cancel or a
      // stop that came while restic was still being ended goes first, as at the check.
      if (err instanceof ResticError && err.kind === 'timed_out' && err.limitMs !== null) {
        if (this.signal.aborted) return 'aborted';
        return { code: 'target_unreachable', data: { ...targetTimedOut(err.limitMs, target.name), targetKind: target.kind } };
      }
      // A lock that stays makes the backup fail with "locked"; that is recorded there. A cancel or a stop that
      // ended the unlock is told before the first pair.
    }
    if (this.signal.aborted) return 'aborted';
    // A USB-Platte that is reached is no longer missed, whatever started the run; a source only read is not this run's (CP52).
    if (target.kind === 'usb' && !asSource) this.noteMissed(target, null);
    return 'reached';
  }

  /**
   * CP52: the source of each container and VM of the run that is no target of the run is opened as a target is (check
   * and unlock), without a step and without missedAt; a source reached goes into sourcesReached. 'aborted': an abort
   * during it. A store that cannot be read leaves the sources unopened and unknown (Review M5): an entry whose source is
   * no target of the run is then not planned (CL14).
   */
  private async openSources(pairs: readonly RunPair[], targets: readonly Target[], removeAll: boolean): Promise<'aborted' | null> {
    let stored: Target[];
    try {
      stored = this.deps.targets.list();
    } catch (err) {
      this.log(`Lauf ${this.runId}: Ziele nicht gelesen: ${describeError(err)}`);
      // Review M5: no source was opened, so none counts as „not reachable": an entry whose source is no target of the
      // run is not planned in this run (CL14), even should the store answer again.
      this.sourcesUnknown = { error: err, inRun: new Set(targets.map((target) => target.id)) };
      return null;
    }
    this.startTargets = new Map(stored.map((target) => [target.id, target]));
    const inRun = new Set(targets.map((target) => target.id));
    const opened = new Set<string>();
    for (const { item } of pairs) {
      if (item.kind === 'folders') continue;
      const source = copySource(item, stored);
      if (source === null || inRun.has(source.id) || opened.has(source.id)) continue;
      opened.add(source.id);
      const end = await this.openTarget(source, removeAll, true);
      if (end === 'aborted') return 'aborted';
      if (end === 'reached') this.sourcesReached.add(source.id);
    }
    return null;
  }

  /** Whether the run opened the target and it still answers: a target of the run reached, or a source read (CP52). */
  private sourceReached(id: string | null): boolean {
    return id !== null && (this.reached.has(id) || this.sourcesReached.has(id));
  }

  /**
   * Review M5: the store could not be read when the sources were to be opened, and `source` is no target of the run:
   * whether it answers is unknown. Throws the error of that read, so that the entry is treated as CL14.
   */
  private throwIfSourceUnknown(source: Target | null): void {
    const unknown = this.sourcesUnknown;
    if (unknown !== null && source !== null && !unknown.inRun.has(source.id)) throw unknown.error;
  }

  /** The step of a pair at a target that was not reached: a warning that keeps the pair's last result, or its refusal. */
  private refusedAt(item: Item, target: Target, opened: Refused): ItemEnd {
    if (opened.warning === true) {
      this.step(item.name, 'warning', opened.code, opened.data);
      return 'warning';
    }
    return this.refuse(item, target, opened.code, opened.data);
  }

  /** The check of a target (runCheck), as at the start of a run and again before a container is stopped (ED17). */
  private async checkTarget(target: Target, asSource = false): Promise<Opened> {
    const named = { targetName: target.name, targetKind: target.kind };
    let health: TargetHealth;
    try {
      health = await this.deps.targetService.check(target.id, this.signal, { limit: 'runCheck' });
    } catch {
      health = UNREACHABLE;
    }
    if (this.signal.aborted) return 'aborted';
    if (!health.reachable) {
      if (health.problem === 'host_key_changed') return { code: 'host_key_changed', data: named };
      // The sign-in at Microsoft expired: nothing is backed up into this target, the others go on.
      if (health.problem === 'signin_expired') return { code: 'signin_expired', data: named };
      // Google refuses the app's client (or its Drive API is off): the same, with its own step. Only at Google Drive;
      // any other kind that answered it is not reachable, as before.
      if (health.problem === 'client_refused' && target.kind === 'gdrive') return { code: 'gdrive_access_refused', data: named };
      // A USB-Platte that is not there is yellow, never red: a warning, and its pairs keep their last result. A run by
      // schedule is caught up once the disk is back (catchUp 1); a run by hand is not.
      if (health.problem === 'usb_missing' && target.kind === 'usb') {
        const scheduled = this.run.trigger === 'schedule';
        // Only a run by schedule is caught up: it notes when the disk was first missed (kept while one is stored).
        if (scheduled && !asSource) this.noteMissed(target, this.now().toISOString());
        return { code: 'usb_missing', data: { ...named, catchUp: scheduled ? 1 : 0 }, warning: true };
      }
      // The provider of an S3 target refuses its access key: an error of its own; only at S3.
      if (health.problem === 's3_refused' && target.kind === 's3') return { code: 's3_access_refused', data: named };
      const limitMs = health.timedOutAfterMs;
      if (limitMs === undefined) return { code: 'target_unreachable', data: named };
      // For the owner, who reads the log to learn whether a limit is too tight: no path, no name.
      this.log(`Zeitgrenze: Prüfung des Ziels nach ${secondsOf(limitMs)} s aufgegeben`);
      return { code: 'target_unreachable', data: { ...targetTimedOut(limitMs, target.name), targetKind: target.kind } };
    }
    // Etappe 7, Design 3.4 Schritt 5: the check laid the emergency key a connect made into this target.
    if (health.keyAdded === true) this.step(null, 'info', 'emergency_key_added', { targetName: target.name });
    return 'reached';
  }

  /**
   * missedAt of a USB-Platte (TargetStore.setMissedAt) with the kinds of this run (Etappe 9, E9-6, R5: a miss notes them,
   * a run that reaches the disk takes only them out); never throws: the run goes on, the log says why.
   */
  private noteMissed(target: Target, at: string | null): void {
    try {
      this.deps.targets.setMissedAt(target.id, at, scopeAreas(this.run.scope));
    } catch (err) {
      this.log(`Lauf ${this.runId}: Fehlen der USB-Platte nicht vermerkt: ${describeError(err)}`);
    }
  }

  /**
   * After all backups, at one target the run reached: thin its tidy pairs,
   * clean it up by Regel A, check it (Design 4.4), measure it, save the app's
   * settings into it (Design 2.3). Only when a pair of it had its turn does the
   * run clean up, never after a cancel or a stop, not after a backup there that
   * failed (unless the target was full), and not after a removal there that
   * ran out of time: it stays due. The check and the saving never change a
   * pair: each failure of theirs is a step of its own.
   */
  private async finishTarget(target: Target, hadTurn: boolean, count: number): Promise<ItemEnd[]> {
    const ends = await this.thinCleanAndMeasure(target, hadTurn, count);
    if (ends.some(isAborted)) return ends;
    // Design 2.3: the last step of the target.
    ends.push(...(await this.saveAppSettings(target, hadTurn)));
    return ends;
  }

  /** Thinning, clean-up, check and measuring of finishTarget. */
  private async thinCleanAndMeasure(target: Target, hadTurn: boolean, count: number): Promise<ItemEnd[]> {
    const ends: ItemEnd[] = [];
    const removal = await this.removeOldStates(target);
    if (removal !== null) {
      ends.push(removal);
      if (isAborted(removal)) return ends;
    }
    let cleanedUp: CleanUpEnd | null = null;
    if (
      hadTurn && !this.failedAt.has(target.id) && !this.removingTimedOutAt.has(target.id)
      && !this.signal.aborted && !this.stopSignal.aborted
    ) {
      cleanedUp = await this.cleanUpTarget(target, count);
      const end = cleanedUp === null ? null : endOfCleanUp(cleanedUp);
      if (end !== null) ends.push(end);
    }
    // A cancel or a stop during the last removal, which then ended normally, is told now. A cancel during a clean-up
    // that had begun is passed over; a stop is not.
    if (!ends.some(isAborted)) {
      const begun = cleanedUp?.kind === 'done' || cleanedUp?.kind === 'failed' || cleanedUp?.kind === 'states_missing'
        || cleanedUp?.kind === 'timed_out';
      const end = this.lateAbort(begun);
      if (end !== null) {
        this.step(null, 'warning', end);
        ends.push(end);
      }
    }
    // Design 4.4: after the clean-up and before measuring. Not at a target that did not answer in time.
    if (!ends.some(isAborted) && this.measures(target, cleanedUp)) {
      const checked = await this.checkInRun(target, count);
      if (checked === 'cancelled') {
        const end = this.aborted();
        this.step(null, 'warning', end);
        ends.push(end);
        return ends;
      }
      const end = checked === null ? null : endOfCheck(checked);
      if (end !== null) ends.push(end);
      // Etappe 21: the way back, once a month by its own time. Not after a check that found something or did not finish.
      const tried = checked === null || checked === 'completed' ? await this.trialInRun(target, count) : null;
      if (tried === 'cancelled') {
        const aborted = this.aborted();
        this.step(null, 'warning', aborted);
        ends.push(aborted);
        return ends;
      }
      const trialEnd = tried === null ? null : endOfTrial(tried);
      if (trialEnd !== null) ends.push(trialEnd);
    }
    // After a cancel or a stop the end shows at once; measuring the target would hold it up. After a check made room
    // (P7), the job that waits comes first.
    if (!ends.some(isAborted) && !this.checkPaused && this.measures(target, cleanedUp)) {
      // Aborted here, the run's signal can only tell a cancel that the clean-up passed over: the target is measured as
      // without it, and only the stop reaches the measuring, which then interrupts the run as it would the clean-up.
      const cancelPassedOver = this.signal.aborted;
      await this.storeUsedBytes(target, cancelPassedOver ? this.stopSignal : this.signal);
      if (cancelPassedOver && this.stopSignal.aborted) {
        this.step(null, 'warning', 'interrupted');
        ends.push('interrupted');
      }
    }
    return ends;
  }

  /**
   * Whether the run measures a target at its end: not after a removal or a
   * clean-up there that ran out of time (the target does not answer in time;
   * what that clean-up freed is measured by a later run), and not at a target
   * the check before the clean-up did not find (it is not the expected one).
   */
  private measures(target: Target, cleanedUp: CleanUpEnd | null): boolean {
    if (this.removingTimedOutAt.has(target.id)) return false;
    switch (cleanedUp?.kind) {
      case 'unreachable':
      case 'timed_out':
        return false;
      case 'failed':
        return cleanedUp.reason !== 'timed_out';
      default:
        return true;
    }
  }

  /**
   * How an abort that came while no step could tell it ends the run; null
   * when none came, or when a clean-up passed over the cancel. A stop of the
   * app that only `stopSignal` tells (the cancel came first) interrupts a
   * clean-up; elsewhere a stop after a cancel is the cancel.
   */
  private lateAbort(cancelPassedOver: boolean): Aborted | null {
    if (this.stopSignal.aborted && (cancelPassedOver || !this.signal.aborted)) return 'interrupted';
    if (this.signal.aborted && !cancelPassedOver) return this.aborted();
    return null;
  }

  /**
   * Cleans up the target, read again first, when Regel A says so
   * (cleanUpRule); null, with nothing called at the target, when it does not,
   * or when the target is no longer stored. A clean-up deferred for a begun
   * first upload says so in a step. The browsers learn that it begins. The
   * check before it tells whether a cancel or a stop came meanwhile: then
   * nothing is called at the target. From then on only the stop reaches it.
   * Records its step, without an entry's name, unless it was skipped; a
   * failure, also of the store that reads the target again, is a warning and
   * leaves every pair as its backup ended.
   */
  private async cleanUpTarget(listed: Target, count: number): Promise<CleanUpEnd | null> {
    let target: Target | null;
    let rule: ReturnType<typeof cleanUpRule>;
    try {
      target = this.deps.targets.get(listed.id);
      if (target === null) return null;
      // A check that made room (P7) counts as making room: the job that waits comes first.
      rule = cleanUpRule(
        target,
        { ...this.run, yielded: this.yielded || this.checkPaused },
        { pairs: this.deps.pairs, now: this.now(), heldBack: this.cleanUpHeldBack(), checks: this.deps.targets },
      );
    } catch (err) {
      return this.cleanedUp({ kind: 'failed', reason: 'other', detail: describeError(err).slice(0, DETAIL_MAX) }, listed);
    }
    if (rule === 'deferred') {
      this.step(null, 'info', 'prune_deferred', { targetName: target.name });
      return null;
    }
    // Design 4.11: after a damaged check nothing is removed for good there, until a check is ok again.
    if (rule === 'held_damaged') {
      this.step(null, 'info', 'prune_held_damaged', { targetName: target.name });
      return null;
    }
    // Not this run's (also a target found taken over by another server since the run began: no unlock, no prune there,
    // and no step, the next run says target_taken_over), not due, or held back after the app may have removed someone's
    // live lock: it stays due.
    if (rule !== 'clean') return null;
    const live = { itemName: null, itemIndex: count, itemCount: count, percent: null };
    this.announce({ ...live, cleanUpTarget: { id: target.id, name: target.name, startedAt: this.now().toISOString() } }, true);
    // Q5: no read at the target while prune may remove what it reads; the reads at work get a while to end.
    const gate = this.deps.gate;
    await gate?.close(target.id);
    let cleanedUp: CleanUpEnd;
    try {
      cleanedUp = await cleanUp(
        {
          targetService: this.deps.targetService, restic: this.deps.restic, targets: this.deps.targets, now: this.now,
          limits: this.limits,
        },
        target,
        this.stopSignal,
        // A cancel ends a check that hangs; once the check has answered, only the stop reaches the clean-up.
        { checkSignal: this.signal, onChecked: () => !this.signal.aborted && !this.stopSignal.aborted },
      );
    } finally {
      gate?.open(target.id);
    }
    // The browsers learn at once that it is over: measuring the target after it can take a while.
    this.announce(live, true);
    return this.cleanedUp(cleanedUp, target);
  }

  /** Records the step of a clean-up that ended, and counts it (recordPruneEnd, Design 5). */
  private cleanedUp(cleanedUp: CleanUpEnd, target: Target): CleanUpEnd {
    const targetName = target.name;
    try {
      recordPruneEnd(this.deps.targets, target.id, cleanedUp, this.now().toISOString());
    } catch (err) {
      this.log(`Lauf ${this.runId}: Aufräumen nicht gezählt: ${describeError(err)}`);
    }
    switch (cleanedUp.kind) {
      case 'done':
        this.step(null, 'info', 'pruned', {
          freedBytes: cleanedUp.freedBytes, durationSeconds: cleanedUp.durationSeconds, targetName,
        });
        break;
      case 'failed': {
        const { reason, limitMs } = cleanedUp;
        const data: RunStep['data'] = limitMs === undefined
          ? { reason, targetName }
          : { reason, limitSeconds: secondsOf(limitMs), targetName };
        this.step(null, 'warning', 'prune_failed', data, resticDetail(target.kind, cleanedUp.detail));
        break;
      }
      case 'unreachable':
        // The kind lets the log tell a target over the internet to check the connection, not a disk.
        this.step(null, 'warning', 'prune_unreachable', cleanedUp.limitMs === undefined
          ? { targetName, targetKind: target.kind }
          : { ...targetTimedOut(cleanedUp.limitMs, targetName), targetKind: target.kind });
        break;
      case 'timed_out':
        // As for a stop: what it freed already is gone, no amount is claimed. The clean-up stays due.
        this.step(null, 'warning', 'prune_timed_out', { targetName, limitSeconds: secondsOf(cleanedUp.limitMs) });
        break;
      case 'states_missing':
        // The clean-up stays due: every run on this target says it again until the states are back or the owner confirms.
        this.step(null, 'warning', 'prune_states_missing', { expected: cleanedUp.expected, found: cleanedUp.found, targetName });
        break;
      case 'stopped':
        // As for a backup that a stop ended: what it freed already is gone, no amount is claimed.
        this.step(null, 'warning', 'interrupted');
        break;
      case 'skipped':
        // The cancel or the stop that came during the check is told as after the last backup.
        break;
    }
    return cleanedUp;
  }

  /** Whether the unlocks at the start of the run remove every lock; false when that cannot be told. */
  private removeAllLocks(): boolean {
    try {
      return this.deps.removeAllLocks?.() ?? false;
    } catch {
      return false;
    }
  }

  /** Whether the clean-up is held back; true when that cannot be told. */
  private cleanUpHeldBack(): boolean {
    try {
      return this.deps.cleanUpHeldBack?.() ?? false;
    } catch {
      return true;
    }
  }

  /**
   * Design 4.3, 4.4: checks the target, read again first, when checkRule says so; null, with nothing called at the
   * target, when it does not, when the run has no restic check, or when the target or its row is no longer stored. A
   * check deferred for a begun first upload says so in a step. The browsers learn of each part, and after the check
   * that the target and the overview changed. A pause (the queue asked for room) holds every later check and measuring.
   */
  private async checkInRun(listed: Target, count: number): Promise<CheckEnd | null> {
    const deps = checkDepsOf(this.deps, this.runId, this.limits, (line) => this.log(line), {
      step: (level, code, data) => this.step(null, level, code, data),
      live: (checking) => this.announce(
        { itemName: null, itemIndex: count, itemCount: count, percent: null, ...(checking === null ? {} : { checkTarget: checking }) }, true,
      ),
    });
    if (deps === null) return null;
    let target: Target | null;
    let rule: ReturnType<typeof checkRule>;
    try {
      target = this.deps.targets.get(listed.id);
      const row = target === null ? null : this.deps.targets.check(target.id);
      if (target === null || row === null) return null;
      rule = checkRule(
        target, row,
        {
          trigger: this.run.trigger, scope: this.run.scope, madeRoom: this.yielded || this.checkPaused,
          cancelled: this.signal.aborted || this.stopSignal.aborted,
        },
        { pairs: this.deps.pairs, now: this.now(), heldBack: this.cleanUpHeldBack() },
      );
    } catch (err) {
      this.log(`Lauf ${this.runId}: Prüfen nicht begonnen: ${describeError(err)}`);
      return null;
    }
    if (rule === 'deferred') {
      this.step(null, 'info', 'check_deferred', { targetName: target.name });
      return null;
    }
    if (rule !== 'check') return null;
    const checked = await checkTargetParts(deps, target, this.now, this.signal);
    if (checked === 'paused') this.checkPaused = true;
    this.deps.events.emit({ type: 'changed', what: 'targets' });
    this.deps.events.emit({ type: 'changed', what: 'overview' });
    return checked;
  }

  /** Etappe 21: restores a few files of the target on trial when that is due by the rules of a check; null when it is not. */
  private async trialInRun(listed: Target, count: number): Promise<TrialEnd | null> {
    const deps = trialDepsOf(this.deps, this.runId, this.limits, (line) => this.log(line), (level, code, data) => this.step(null, level, code, data));
    if (deps === null) return null;
    let target: Target | null;
    try {
      target = this.deps.targets.get(listed.id);
      const row = target === null ? null : this.deps.targets.check(target.id);
      if (target === null || row === null) return null;
      const rule = checkRule(
        target, trialRow(row, deps.settings),
        {
          trigger: this.run.trigger, scope: this.run.scope, madeRoom: this.yielded || this.checkPaused,
          cancelled: this.signal.aborted || this.stopSignal.aborted,
        },
        { pairs: this.deps.pairs, now: this.now(), heldBack: this.cleanUpHeldBack() },
      );
      if (rule !== 'check') return null;
    } catch (err) {
      this.log(`Lauf ${this.runId}: Zurückspielen zur Probe nicht begonnen: ${describeError(err)}`);
      return null;
    }
    const place = { itemName: null, itemIndex: count, itemCount: count, percent: null };
    this.announce({
      ...place, checkTarget: { id: target.id, name: target.name, part: 1, parts: 1, startedAt: this.now().toISOString(), trial: true },
    }, true);
    const tried = await trialRestore(deps, target, this.now, this.signal);
    this.announce(place, true);
    if (tried === 'paused') this.checkPaused = true;
    this.deps.events.emit({ type: 'changed', what: 'targets' });
    this.deps.events.emit({ type: 'changed', what: 'overview' });
    return tried;
  }

  /**
   * Design 2.3: saves the app's settings into the target, as the last step of the target, when a pair of it had its turn,
   * the run is no `uploads`, neither a cancel nor a stop came, and the target (read again) is not taken over. The saver
   * never throws and keeps its own limit; should it throw all the same, that is a failure like any other. Its failure
   * is a warning, a take-over an error; neither changes a pair. A cancel or a stop during it is told as such.
   */
  private async saveAppSettings(listed: Target, hadTurn: boolean): Promise<ItemEnd[]> {
    const saver = this.deps.appSettings;
    if (saver === undefined || !hadTurn || this.run.scope.kind === 'uploads') return [];
    if (this.signal.aborted || this.stopSignal.aborted) return [];
    let target: Target | null;
    try {
      target = this.deps.targets.get(listed.id);
    } catch (err) {
      this.log(`Lauf ${this.runId}: Einstellungen nicht gesichert: ${describeError(err)}`);
      return [];
    }
    if (target === null || target.takenOverAt !== null) return [];
    let outcome: AppSettingsOutcome;
    try {
      outcome = await saver.save(target, this.now(), this.signal);
    } catch (err) {
      this.log(`Lauf ${this.runId}: Sichern der Einstellungen unerwartet beendet: ${describeError(err)}`);
      outcome = { kind: 'failed', reason: 'other', limitMs: null };
    }
    const ends: ItemEnd[] = [];
    if (this.signal.aborted && outcome.kind === 'failed') {
      // Ended by the cancel or the stop: that is the run's end, not a failure of the saving.
      const end = this.aborted();
      this.step(null, 'warning', end);
      ends.push(end);
    } else {
      const { level, code, data, end } = appSettingsStep(outcome, target.name);
      this.step(null, level, code, data);
      if (end !== null) ends.push(end);
    }
    this.deps.events.emit({ type: 'changed', what: 'targets' });
    return ends;
  }

  /**
   * Removes the old states of each pair of this target in `tidy`, by the
   * folder's own numbers, else the target's, both read at that moment,
   * limited to the folder's own two tags. Each folder is read again first and
   * passed over when it was removed, switched off or held in this run. The
   * first failure ends the removing at this target as a warning; the pairs
   * stay in order. Frees no space at the target. An abort of this run ends it
   * as it ends a backup. Each forget has its own limit.
   */
  private async removeOldStates(listed: Target): Promise<ItemEnd | null> {
    for (const pair of this.tidy) {
      if (pair.target.id !== listed.id) continue;
      if (this.signal.aborted) return this.abortedBetween();
      let name = pair.item.name;
      let at = listed;
      try {
        const item = this.deps.items.get(pair.item.id);
        if (item === null || !item.enabled || this.held.has(item.id)) continue;
        const target = this.deps.targets.get(listed.id);
        if (target === null) return null;
        name = item.name;
        at = target;
        // Etappe 9 (Design 3, 6): the entry's own numbers, else those of its kind in this target, else the target's;
        // read now, as the entry and the target are, and only the row of THIS kind in THIS target.
        const kindRow = this.deps.targetKinds?.get(target.id, item.kind) ?? null;
        const { removed } = await this.deps.restic.forget(
          this.deps.targetService.access(target),
          { tags: [kindTagOf(item.kind), `item-${item.id}`], keep: effectiveRetention(item, target, kindRow) },
          limitSignal(this.limits.of('forget', target.kind), this.signal),
        );
        this.addExpectedStates(target.id, -removed);
        if (removed > 0) this.step(item.name, 'info', 'states_removed', { count: removed, ...pairData(target) });
      } catch (err) {
        return this.removingFailed(name, at, err);
      }
    }
    return null;
  }

  /**
   * A forget that this run's abort ended may have removed states already: no
   * count is claimed, the abort is told as for a backup. Any other failure is
   * one warning without an entry's name; one that its limit ended (it too may
   * have removed states, and no count is claimed) names the limit and ends
   * the run's work at that target (removingTimedOutAt).
   */
  private removingFailed(name: string, target: Target, err: unknown): ItemEnd {
    if (err instanceof ResticError && err.kind === 'cancelled' && this.signal.aborted) {
      const end = this.aborted();
      this.step(name, 'warning', end, pairData(target));
      return end;
    }
    const [reason, detail]: [FailureReason, string | null] = err instanceof ResticError
      ? [reasonOf(err.kind, target.kind), resticDetail(target.kind, err.detail)]
      : ['other', describeError(err)];
    const limitMs = err instanceof ResticError ? err.limitMs : null;
    if (reason === 'timed_out') this.removingTimedOutAt.add(target.id);
    const data: RunStep['data'] = limitMs === null
      ? { reason, targetName: target.name }
      : { reason, limitSeconds: secondsOf(limitMs), targetName: target.name };
    this.step(null, 'warning', 'retention_failed', data, detail?.slice(0, DETAIL_MAX) ?? null);
    return 'warning';
  }

  /**
   * Runs `work` with the folder as the store holds it now; passes it over
   * (null, no step) when it was removed or switched off meanwhile. Any error
   * within it is the failure of the pair with `at.target` as it is when the
   * error comes (null for a folder without a target), and the run goes on.
   * Only a failure that cannot be recorded leaves here.
   */
  private async forItem(
    listed: Item, at: { target: Target | null }, work: (item: Item) => Promise<ItemEnd | null>,
  ): Promise<ItemEnd | null> {
    try {
      const item = this.deps.items.get(listed.id);
      if (item === null || !item.enabled) return null;
      return await work(item);
    } catch (err) {
      return this.failed(listed, at.target, err);
    }
  }

  /**
   * One pair. The target is read again: one that was removed meanwhile is
   * passed over without a step. It is read once more after the check of the
   * folder, which can wait minutes for a disk: the upload limit and the
   * silence of the backup come from that reading right before restic starts
   * (a limit changed during the check counts at once), and so after each
   * restart. `at.target` follows the reading in use, so that a failure or an
   * abort names the limit the backup ran with. The folder keeps a target it
   * unticked during the run: this run still backs it up there. The pair's row
   * is made before restic starts, so that „Backups löschen" finds a state
   * restic stored just before a hard end, and a failed first try stands as an
   * error.
   */
  private async backUpPair(
    item: Item, listed: Target, index: number, count: number, at: PairAt, container: ContainerBackup | null = null,
  ): Promise<ItemEnd | null> {
    const first = this.deps.targets.get(listed.id);
    if (first === null) return null;
    at.target = first;
    // K1: restic is not started at a Google Drive that refused earlier in this run.
    if (this.closedAt.has(first.id)) return this.passClosed(item, first, container === null);
    // A first upload over the internet (S1 to S10). The queue learns at once that this run tried it, whatever follows.
    // A container's never (P7): it makes no room and is not tracked as progress; its paths are checked already.
    const firstUpload = container === null && this.isFirstUploadPair(item, first);
    if (firstUpload) this.tellTried(item, first);
    const marked: { firstUpload?: true } = firstUpload ? { firstUpload: true } : {};
    const started = pairData(first);
    // Etappe 11 (T7.5): the target's id and the entry's kind only live, never in a step.
    this.announce({
      itemName: item.name, itemIndex: index, itemCount: count, ...started, targetId: first.id, area: item.kind, ...marked, percent: null,
    }, true);
    this.step(item.name, 'info', 'backup_started', started);
    // B11: the path restic gets for the folder (the real path of exactly a share link of Unraid, else as written).
    let folderPath: string = item.ref;
    if (container === null) {
      const checked = await this.refusal(item, first);
      if ('refusal' in checked) return this.refuse(item, first, checked.refusal, started);
      folderPath = checked.resticPath;
    } else {
      // Design 1: what is not readable is told in each backup, never passed over in silence.
      for (const { path: unsaved, reason } of container.unsaved) this.step(item.name, 'info', 'path_not_saved', { path: unsaved, reason });
    }
    // The last read before restic starts, and the one the row depends on: a target removed during the check gets no row.
    const checked = this.deps.targets.get(listed.id);
    if (checked === null) return null;
    this.deps.pairs.ensure(item.id, checked.id);
    let target: Target = checked;
    at.target = target;
    let data = pairData(target);
    let live: Omit<LiveRun, 'id' | 'waiting' | 'percent'> = {
      itemName: item.name, itemIndex: index, itemCount: count, ...data, targetId: target.id, area: item.kind, ...marked,
    };
    let outcome: BackupOutcome;
    /** The folder as the attempt backs it up: read anew when its subfolders change under the backup. */
    let source = item;
    // Once more, with the new limit, as often as the limit of the target changes under a backup; and with the new
    // subfolders, as often as those of the folder change under it.
    for (;;) {
      const repo = this.deps.targetService.access(target);
      const limit = this.deps.working?.(this.runId, {
        targetId: target.id, limitKib: repo.limitUploadKib ?? null,
        ...(container === null ? { folder: { id: source.id, excluded: source.excluded } } : {}),
      }) ?? null;
      // Each attempt of a first upload marks the pair begun (its row is made above), keeps its progress and clears the
      // last attempt's failure.
      const progress = firstUpload ? this.beginUpload(item, target) : null;
      // S1: right before restic starts, only for a first upload; the signal is the one the queue makes room with.
      const yieldSignal = firstUpload ? this.uploadPhase(true) : null;
      const reading = target;
      const attemptLive = live;
      try {
        // The queue asked for room before restic started: a run waits already.
        if (roomAsked(yieldSignal)) return this.madeRoom(item, target, progress);
        const signals = [this.signal, limit, yieldSignal].filter((signal): signal is AbortSignal => signal !== null);
        const request = container === null
          ? this.request(source, target, folderPath)
          : container.kind === 'vms' ? await this.vmRequest(item, target, container) : await this.containerRequest(item, target, container);
        outcome = await this.deps.restic.backup(
          repo,
          // A first upload names bytes while it runs: restic counts what really goes to the target (the owner's remark
          // of 21.12.2026: what is read is not what is sent).
          firstUpload ? { ...request, countAdded: true } : request,
          (p) => this.progressed(p, attemptLive, reading, progress),
          signals.length === 1 ? this.signal : AbortSignal.any(signals),
          this.limits.silenceMs(target),
        );
        // Room asked for as the upload ended: it is complete, and the run ends at once all the same (S3, S5).
        if (roomAsked(yieldSignal)) this.yielded = true;
        this.flushUpload(progress, 'end');
        break;
      } catch (err) {
        // Making room ends the attempt; the run begins no further first upload and does not finish its targets.
        if (this.endedByYield(err, yieldSignal)) {
          const end = this.madeRoom(item, target, progress);
          if (container === null) this.forgetOldChoice(source, target);
          return end;
        }
        // The folder ticks other subfolders now: once more, with the folder as it is stored now.
        if (container === null && this.endedByChoice(err, limit)) {
          const changed = this.deps.items.get(item.id);
          const same = changed !== null && sameChoice(changed.excluded, source.excluded);
          // Back at the choice it ran with: it starts anew all the same, and what it counted stays.
          if (same) this.flushUpload(progress, 'choice');
          else if (firstUpload) this.restartUpload(item, target);
          // Removed or switched off meanwhile: passed over, as when the run comes to such a folder (forItem).
          if (changed === null || !changed.enabled) return null;
          if (!same) this.step(item.name, 'info', 'choice_changed', { targetName: target.name });
          source = changed;
          this.announce({ ...live, percent: null }, true);
          continue;
        }
        // Only the limit's own abort restarts: a cancel or a stop of the run, or any other end, goes on as for any backup.
        if (!this.endedByLimit(err, limit)) {
          if (firstUpload) {
            try {
              return this.uploadEnded(item, target, progress, err);
            } finally {
              if (container === null) this.forgetOldChoice(source, target);
            }
          }
          throw err;
        }
        this.flushUpload(progress, 'limit');
        const changed = this.deps.targets.get(target.id);
        if (changed === null) return null;
        // Back at the value it ran with (changed back while restic was ending): it starts anew all the same, but nothing changed.
        if (changed.uploadLimitMbit !== target.uploadLimitMbit) {
          this.step(item.name, 'info', 'limit_changed', {
            targetName: changed.name, fromMbit: target.uploadLimitMbit, toMbit: changed.uploadLimitMbit,
          });
        }
        target = changed;
        at.target = target;
        data = pairData(target);
        live = { itemName: item.name, itemIndex: index, itemCount: count, ...data, targetId: target.id, area: item.kind, ...marked };
        this.announce({ ...live, percent: null, restarting: true }, true);
      } finally {
        this.deps.working?.(this.runId, null);
        if (firstUpload) this.uploadPhase(false);
      }
    }
    // A state is stored, complete or not.
    this.addExpectedStates(target.id, 1);
    if (container?.kind === 'vms') {
      const end = this.storedVm(item, target, outcome);
      // An incomplete state of a VM fails at the entry (CL3, KD43); any other end is a state that counts.
      if (end === 'error') at.entryFailed = true;
      else at.snapshotId = outcome.snapshotId;
      return end;
    }
    const end = this.stored(item, target, outcome, container === null ? source.excluded : undefined);
    at.snapshotId = outcome.snapshotId;
    return end;
  }

  /**
   * K1: closes a Google Drive whose backup or copy ended with Google's daily limit or as full (only gdrive: at any other
   * kind „full“ cannot be told from the app's own disk running full, GD18). The first refusal names the reason. A
   * detail that says „no space left on device" without Google's own words (ownDiskFull) closes nothing (review M1): that
   * is the server's own disk (restic's cache or its temporary files), and the next folder may well work.
   */
  private closeAfter(target: Pick<Target, 'id' | 'kind'>, reason: FailureReason | CopyFailReason, detail: string): void {
    if (target.kind !== 'gdrive' || (reason !== 'upload_limit' && reason !== 'target_full')) return;
    if (ownDiskFull(detail)) return;
    if (!this.closedAt.has(target.id)) this.closedAt.set(target.id, reason);
  }

  /**
   * K1: the pair at a closed target, entered at once as the refused backup was (backup_failed with that reason, the
   * pair red, its last success kept); restic is not started. null when the target is open.
   */
  private closedEnd(item: Item, target: Target): ItemEnd | null {
    const closed = this.closedAt.get(target.id);
    return closed === undefined ? null : this.failure(item, target, closed, null, null, false);
  }

  /**
   * K1: a pair whose backup would begin at a closed target. A folder's first upload had its turn all the same (S9, 2:
   * so that the queue does not start the run „Hochladen fortgesetzt“ for it right after). In that run itself nothing new
   * is entered (null): the pair and its progress stay as they are.
   */
  private passClosed(item: Item, target: Target, folder: boolean): ItemEnd | null {
    if (folder && this.isFirstUploadPair(item, target)) this.tellTried(item, target);
    if (this.run.scope.kind === 'uploads') return null;
    return this.closedEnd(item, target);
  }

  /**
   * K1, before a hold: each direct target the course names next that is closed counts as failed at the target without
   * a try, its pair entered first (closedEnd), so that the course goes on as after such a failure (Regel E). An entry
   * left without a direct backup is then not stopped or shut down.
   */
  private passClosedCourse(item: Item, course: DirectCourse, ends: ItemEnd[]): void {
    for (let id = course.next(); id !== null && this.closedAt.has(id); id = course.next()) {
      const target = this.storedTarget(id);
      if (target === null) {
        this.writeNotes(item, course.ended(id, { kind: 'skipped' }), ends);
        continue;
      }
      ends.push(this.closedEnd(item, target)!);
      this.writeNotes(item, course.ended(id, { kind: 'failed', side: 'target' }), ends);
    }
  }

  /** K1: the targets that are not closed; the pair at each closed one is entered (closedEnd), its end into `ends`. */
  private openTargets(item: Item, targets: readonly Target[], ends: ItemEnd[]): Target[] {
    return targets.filter((target) => {
      const closed = this.closedEnd(item, target);
      if (closed !== null) ends.push(closed);
      return closed === null;
    });
  }

  /** The target as the store holds it now; null when it was removed or cannot be read. */
  private storedTarget(id: string): Target | null {
    try {
      return this.deps.targets.get(id);
    } catch {
      return null;
    }
  }

  /** Whether the pair is a first upload over the internet, as the store holds it now; by the target's kind when that cannot be told. */
  private isFirstUploadPair(item: Item, target: Target): boolean {
    try {
      return isFirstUpload(target, this.deps.pairs.get(item.id, target.id));
    } catch {
      return isInternetKind(target.kind);
    }
  }

  /** S9, 2: tells the queue that this run tried an unfinished pair. Never throws. */
  private tellTried(item: Item, target: Target): void {
    try {
      this.deps.tried?.(this.runId, { itemId: item.id, targetId: target.id });
    } catch (err) {
      this.log(`Lauf ${this.runId}: Versuch nicht weitergegeben: ${describeError(err)}`);
    }
  }

  /** The first try of each pair over the internet that is not complete, as for the pairs of a target not reachable. */
  private noteTried(item: Item, target: Target): void {
    if (this.isFirstUploadPair(item, target)) this.tellTried(item, target);
  }

  /** Tells the queue in which phase of a first upload this run is (S1); the signal it gives, or null. Never throws. */
  private uploadPhase(on: boolean): AbortSignal | null {
    try {
      return this.deps.uploading?.(this.runId, on) ?? null;
    } catch (err) {
      this.log(`Lauf ${this.runId}: Hochladen nicht gemeldet: ${describeError(err)}`);
      return null;
    }
  }

  /**
   * The progress of one attempt, begun; null when the store could not take it (logged once). While the first upload is
   * not complete, the attempt clears the result of the last one: only a failure writes 'error' again, so that making
   * room, a cancel, a restart or a changed limit leave no failure standing (Spec 2.4).
   */
  private beginUpload(item: Item, target: Target): UploadProgress | null {
    let progress: UploadProgress;
    try {
      progress = new UploadProgress(this.deps.pairs, { itemId: item.id, targetId: target.id }, this.now);
      progress.begin();
    } catch (err) {
      this.uploadNotStored(err);
      return null;
    }
    try {
      if (this.deps.pairs.get(item.id, target.id)?.firstComplete === false) {
        this.deps.pairs.update(item.id, target.id, { lastResult: null });
      }
    } catch (err) {
      this.uploadNotStored(err);
    }
    return progress;
  }

  /** Never throws. */
  private flushUpload(progress: UploadProgress | null, reason: Parameters<UploadProgress['flush']>[0]): void {
    try {
      progress?.flush(reason);
    } catch (err) {
      this.uploadNotStored(err);
    }
  }

  /** The progress of a first upload is for the display; the data are in the target. A failure to store it is logged once per run. */
  private uploadNotStored(err: unknown): void {
    if (this.uploadStoreFailed) return;
    this.uploadStoreFailed = true;
    this.log(`Lauf ${this.runId}: Fortschritt des Hochladens nicht gespeichert: ${describeError(err)}`);
  }

  /** A status line of restic: announced at most once a second; a first upload also says how far it got and how long it still takes. */
  private progressed(
    p: BackupProgress, live: Omit<LiveRun, 'id' | 'waiting' | 'percent'>, target: Target, progress: UploadProgress | null,
  ): void {
    if (live.firstUpload !== true) {
      this.announce({ ...live, percent: p.percent }, false);
      return;
    }
    let rereading = false;
    try {
      rereading = progress?.seen(p.bytesDone, p.totalBytes).rereading ?? false;
    } catch (err) {
      this.uploadNotStored(err);
    }
    const upload = progress?.upload ?? null;
    this.announce({
      ...live, percent: p.percent, rereading, doneBytes: p.bytesDone, totalBytes: p.totalBytes,
      ...(p.addedBytes === undefined ? {} : { addedBytes: p.addedBytes }),
      ...(rereading && progress !== null ? { rereadOf: progress.rereadOf } : {}),
      remainingSeconds: upload === null ? null : remainingSeconds(upload, target.uploadLimitMbit),
    }, false);
  }

  /** What upload_paused says of the progress: as the attempt has it, else as stored. */
  private pausedData(item: Item, target: Target, progress: UploadProgress | null, reason: 'yield' | 'cancelled'): RunStep['data'] {
    let upload = progress?.upload ?? null;
    if (upload === null) {
      try {
        upload = this.deps.pairs.get(item.id, target.id)?.upload ?? null;
      } catch {
        upload = null;
      }
    }
    return { targetName: target.name, reason, doneBytes: upload?.doneBytes ?? 0, totalBytes: upload?.totalBytes ?? null };
  }

  /**
   * S3: the first upload made room. Its progress is stored at once; the run begins no further first upload and skips
   * the end of its targets (yielded). The pair counts for nothing in the run's result.
   */
  private madeRoom(item: Item, target: Target, progress: UploadProgress | null): null {
    this.yielded = true;
    this.flushUpload(progress, 'yield');
    this.step(item.name, 'info', 'upload_paused', this.pausedData(item, target, progress, 'yield'));
    return null;
  }

  /**
   * A first upload that ended otherwise than by making room or by a restart. Its progress is stored at once. A cancel
   * (S10) pauses it in a step of its own, and the run is cancelled; a stop or a failure goes on as for any backup.
   */
  private uploadEnded(item: Item, target: Target, progress: UploadProgress | null, err: unknown): ItemEnd {
    const aborted = err instanceof ResticError && err.kind === 'cancelled' && this.signal.aborted;
    this.flushUpload(progress, aborted ? 'cancel' : 'error');
    if (!aborted || this.aborted() !== 'cancelled') throw err;
    this.step(item.name, 'warning', 'upload_paused', this.pausedData(item, target, progress, 'cancelled'));
    return 'cancelled';
  }

  /** The backup ended because the queue aborted the signal of `uploading` to make room, while the run itself goes on. */
  private endedByYield(err: unknown, yieldSignal: AbortSignal | null): boolean {
    return err instanceof ResticError && err.kind === 'cancelled' && yieldSignal !== null && yieldSignal.aborted
      && yieldSignal.reason === ABORT_BY_YIELD && !this.signal.aborted && !this.stopSignal.aborted;
  }

  /** The backup ended because the queue aborted `limit` for a changed upload limit, while the run itself goes on. */
  private endedByLimit(err: unknown, limit: AbortSignal | null): boolean {
    return err instanceof ResticError && err.kind === 'cancelled' && limit !== null && limit.aborted
      && limit.reason === ABORT_BY_LIMIT && !this.signal.aborted && !this.stopSignal.aborted;
  }

  /** The backup ended because the queue aborted the signal of `working` for other subfolders, while the run itself goes on. */
  private endedByChoice(err: unknown, working: AbortSignal | null): boolean {
    return err instanceof ResticError && err.kind === 'cancelled' && working !== null && working.aborted
      && working.reason === ABORT_BY_CHOICE && !this.signal.aborted && !this.stopSignal.aborted;
  }

  /** The first upload of the pair counts anew (PairStore.restartUploads). Never throws. */
  private restartUpload(item: Item, target: Target): void {
    try {
      this.deps.pairs.restartUploads(item.id, this.now().toISOString(), target.id);
    } catch (err) {
      this.uploadNotStored(err);
    }
  }

  /**
   * After an attempt of a first upload that ended otherwise than by a restart, its count just stored: when the folder
   * ticks other subfolders by now than `source` did, the count belongs to the old choice (it would stand in the row
   * until the next attempt, as „132 MB von 8 GB“ did for a tester), and the pair counts anew. Never throws.
   */
  private forgetOldChoice(source: Item, target: Target): void {
    try {
      const now = this.deps.items.get(source.id);
      if (now !== null && !sameChoice(now.excluded, source.excluded)) this.restartUpload(source, target);
    } catch (err) {
      this.uploadNotStored(err);
    }
  }

  /**
   * Keeps the number of states the target should hold in step with what the
   * run stored and removed. A failure is only logged: the backups go on.
   */
  private addExpectedStates(targetId: string, delta: number): void {
    if (delta === 0) return;
    try {
      this.deps.targets.addExpectedStates(targetId, delta);
    } catch (err) {
      this.log(`Lauf ${this.runId}: Zahl der Stände nicht nachgeführt: ${describeError(err)}`);
    }
  }

  /**
   * Checked right before the backup of the folder, a run can last hours: by
   * the one rule for folders (outside the shares, a link on the way, a marker)
   * and by the places of the targets on a path and of the app's data folder.
   * Any other error is the pair's failure; a TimeLimitError when the folder
   * does not answer within its limit. The check only reads: a check given up
   * on that goes on in the background changes nothing. Never refused for the
   * hanging accesses of requests, so that they cannot hold up a run.
   */
  private async refusal(item: Item, target: Target): Promise<{ refusal: Refusal } | { resticPath: string }> {
    const folder = item.ref;
    let resticPath: string;
    try {
      resticPath = await fileCall(
        async () => {
          await folderToBackUp(this.deps.sharesRoot, folder);
          return resticPathOf(this.deps.sharesRoot, folder);
        },
        limitSignal(this.limits.of('folderCheck', target.kind), this.signal),
        { refuse: false },
      );
    } catch (err) {
      // Only the limit gives a TimeLimitError here; a cancel or a stop gives its own reason. No path, no name.
      if (err instanceof TimeLimitError) this.log(`Zeitgrenze: Prüfung eines Ordners nach ${secondsOf(err.limitMs)} s aufgegeben`);
      if (!(err instanceof PathError)) throw err;
      return { refusal: err.code === 'path_not_found' ? 'source_missing' : 'source_not_allowed' };
    }
    // Only the location of a target on a path is a path; every other is '<kind>:<id>'. Etappe 8: a share link counts by
    // either way, as written and as its real path.
    const ways = resticPath === folder ? [folder] : [folder, resticPath];
    if (this.deps.targets.list().some((t) => isPathKind(t.kind) && ways.some((way) => isInside(t.location, way)))) {
      return { refusal: 'source_not_allowed' };
    }
    if (ways.some((way) => isInside(this.deps.configDir, way))) return { refusal: 'source_not_allowed' };
    return { resticPath };
  }

  /**
   * `resticPath`: the folder as restic gets it (resticPathOf, B11); the excludes are made with it, for a place inside
   * the folder by either way.
   */
  private request(item: Item, target: Target, resticPath: string): BackupRequest {
    const folder = item.ref;
    // A name of the first level, or a deeper folder whose parts are joined with `/` (Etappe 16).
    const excludes = item.excluded.map((name) => escapeExclude(path.join(resticPath, ...name.split('/'))));
    // A target reached by another way stays out through its marker (restic client).
    const places = isPathKind(target.kind) ? [path.resolve(target.location)] : [];
    for (const place of [...places, path.resolve(this.deps.configDir)]) {
      if (isInside(folder, place)) excludes.push(escapeExclude(path.join(resticPath, path.relative(folder, place))));
      else if (resticPath !== folder && isInside(resticPath, place)) excludes.push(escapeExclude(place));
    }
    return {
      paths: [resticPath],
      host: this.statesHost(),
      tags: ['kind-folder', `item-${item.id}`, nameTag(item.name)],
      excludes: [...excludes, ...GENERAL_EXCLUDES],
    };
  }

  /**
   * Design 7: one state with the ticked paths and the meta folder, the tags of a container (ED35); the exceptions of a
   * folder: the general ones, the marker (restic client), and each marked place that lies in a ticked path. Etappe 16:
   * before them each folder the container leaves out that lies strictly inside a ticked path, made with that path as
   * restic gets it; one in no ticked path does nothing.
   */
  private async containerRequest(item: Item, target: Target, container: ContainerBackup): Promise<BackupRequest> {
    const places = new Set([
      ...(isPathKind(target.kind) ? [path.resolve(target.location)] : []), path.resolve(this.deps.configDir),
      ...this.markedPlaces().map((place) => path.resolve(place)),
    ]);
    const ways = await this.resticPaths(container.paths, target.kind);
    const excludes: string[] = [];
    for (const left of item.excluded) {
      container.paths.forEach((ticked, index) => {
        const rel = path.relative(path.resolve(ticked), path.resolve(left));
        if (rel !== '' && isInside(ticked, left)) excludes.push(escapeExclude(path.join(ways[index]!, rel)));
      });
    }
    for (const place of places) {
      if (container.paths.some((ticked) => isInside(ticked, place))) excludes.push(escapeExclude(place));
    }
    return {
      paths: [...ways, container.metaDir],
      host: this.statesHost(),
      tags: [kindTagOf('docker'), `item-${item.id}`, nameTag(item.name)],
      excludes: [...excludes, ...GENERAL_EXCLUDES],
    };
  }

  /**
   * B11: each path of a container or a VM as restic gets it, by the one choice of resticPathOf. A path below a share link
   * goes as written (QD10); a path that is exactly the link never comes here (QD9: the check calls it `link`).
   * Review r2 M1: the disk is asked only inside fileCall, under the limit of a folder check and the run's signal, as
   * `refusal` does for folders: a hanging share ends with the limit (TimeLimitError), a cancel ends the wait.
   */
  private async resticPaths(paths: readonly string[], kind: Target['kind']): Promise<string[]> {
    const signal = limitSignal(this.limits.of('folderCheck', kind), this.signal);
    return fileCall(async () => {
      const out: string[] = [];
      for (const one of paths) out.push(await resticPathOf(this.deps.sharesRoot, one, signal));
      return out;
    }, signal, { refuse: false });
  }

  /**
   * Design 4, VP20: one state with every file of every chain (as the description and the heads name them) and the
   * VM's folder below META_ROOT, the tags of a VM, `--ignore-inode` (VD20). Nothing is excluded: the paths are files
   * checked by the plan, and the folder holds only what the turn laid ready.
   */
  private async vmRequest(item: Item, target: Target, vm: ContainerBackup): Promise<BackupRequest> {
    return {
      paths: [...(await this.resticPaths(vm.paths, target.kind)), vm.metaDir],
      host: this.statesHost(),
      tags: [kindTagOf('vms'), `item-${item.id}`, nameTag(item.name)],
      excludes: [],
      ignoreInode: true,
    };
  }

  /** Design 2.6: RunnerDeps.statesHost, else hostName(serverName) as before. */
  private statesHost(): string {
    return this.deps.statesHost?.() ?? hostName(this.deps.serverName);
  }

  /** RunnerDeps.marked, else the places a folder's check refuses; [] when it cannot be told (the marker still holds). */
  private markedPlaces(): readonly string[] {
    try {
      if (this.deps.marked !== undefined) return this.deps.marked();
      return [
        ...this.deps.targets.list().filter((target) => isPathKind(target.kind)).map((target) => target.location),
        this.deps.configDir,
      ];
    } catch (err) {
      this.log(`Lauf ${this.runId}: markierte Orte nicht gelesen: ${describeError(err)}`);
      return [];
    }
  }

  // --- Docker-Container (Design 3, 7) ---

  /**
   * The containers of the run, after all folders: their pairs are taken together per entry (ED6: one stop for all its
   * targets of this run) and in groups over „braucht" (planGroups, ED9: each entry with everything connected to it, the
   * groups by their oldest member), one group after the other. Each entry is read anew when its group's turn comes
   * (Review Focus 5). Returns as soon as an abort ended a group.
   */
  private async backUpContainers(
    listed: readonly { pair: RunPair; index: number }[], count: number, reached: Set<string>, checkedAt: Map<string, number>,
    refusedLater: Map<string, Refused>, hadTurn: Set<string>,
  ): Promise<ItemEnd[]> {
    const entries = new Map<string, ContainerEntry>();
    for (const { pair, index } of listed) {
      const entry = entries.get(pair.item.id);
      if (entry === undefined) entries.set(pair.item.id, { item: pair.item, index, targets: [pair.target] });
      else entry.targets.push(pair.target);
    }
    const ends: ItemEnd[] = [];
    const docker = this.deps.docker;
    if (docker === undefined) {
      // Without the access to Docker no container is backed up (Design 1); nothing is stopped.
      for (const entry of entries.values()) {
        const end = await this.forItem(entry.item, { target: null }, async (item) => {
          this.step(item.name, 'error', 'docker_unreachable', { access: 'unreachable' });
          for (const target of entry.targets) {
            hadTurn.add(target.id);
            this.writePair(item, target, { lastResult: 'error' });
          }
          return 'error';
        });
        if (end !== null) ends.push(end);
      }
      return ends;
    }
    for (const plan of this.planContainerGroups(docker, [...entries.keys()])) {
      if (this.signal.aborted) {
        ends.push(this.abortedBetween());
        return ends;
      }
      const groupEnds = await this.backUpGroup(docker, plan, entries, count, reached, checkedAt, refusedLater, hadTurn);
      ends.push(...groupEnds);
      if (groupEnds.some(isAborted)) return ends;
    }
    return ends;
  }

  /**
   * planGroups over the stored „braucht" and the age of the entries (P33, P34). What cannot be read counts as no need
   * (each entry its own group, as in 4a) or as the youngest age, with one log line; the run goes on.
   */
  private planContainerGroups(docker: DockerRunDeps, ids: readonly string[]): PlannedGroup[] {
    let ranks: Map<string, number>;
    try {
      ranks = docker.containers.ranks();
    } catch (err) {
      this.log(`Lauf ${this.runId}: Reihenfolge der Container nicht gelesen: ${describeError(err)}`);
      ranks = new Map();
    }
    let unread = false;
    const read = (of: (itemId: string) => string[]) => (itemId: string): string[] => {
      try {
        return of(itemId);
      } catch (err) {
        if (!unread) this.log(`Lauf ${this.runId}: „braucht“ nicht gelesen: ${describeError(err)}`);
        unread = true;
        return [];
      }
    };
    const source: NeedsSource = {
      needs: read((itemId) => docker.containers.needs(itemId)),
      neededBy: read((itemId) => docker.containers.neededBy(itemId)),
    };
    // An entry without a rank (removed meanwhile) comes last; ties by id (stopOrder).
    const rank = (id: string): number => ranks.get(id) ?? Number.MAX_SAFE_INTEGER;
    return planGroups(ids, source, rank, (line) => this.log(line));
  }

  /**
   * One group: each entry the run backs up read anew and its targets checked again if need be (step 0, ED17), then
   * the group layer with every member of the planned group (membersOf, in the order of stopping). A member the run
   * does not back up (not in the run, switched off, removed from the run's targets, or none of its targets answers)
   * is only stopped and started with its group; it gets no pair and no step but those of the group layer.
   */
  private async backUpGroup(
    docker: DockerRunDeps, plan: PlannedGroup, entries: ReadonlyMap<string, ContainerEntry>, count: number,
    reached: Set<string>, checkedAt: Map<string, number>, refusedLater: Map<string, Refused>, hadTurn: Set<string>,
  ): Promise<ItemEnd[]> {
    const ends: ItemEnd[] = [];
    const turns: ContainerTurn[] = [];
    for (const id of plan.ids) {
      const entry = plan.worked.has(id) ? entries.get(id) : undefined;
      if (entry === undefined) continue;
      let turn: ContainerTurn | null | 'aborted';
      try {
        turn = await this.containerTurn(docker, entry, reached, checkedAt, refusedLater, ends, hadTurn);
      } catch (err) {
        ends.push(this.failed(entry.item, null, err));
        continue;
      }
      if (turn === 'aborted') {
        ends.push(this.abortedBetween());
        return ends;
      }
      if (turn !== null) turns.push(turn);
    }
    // Step 0: nobody left with a pair to back up: nothing is stopped, Docker is not asked.
    if (turns.length === 0) return ends;

    // Teil 5: each turn planned (Design 3, 4); a turn without a direct backup is no turn of the hold, its copies stay.
    const key = `group:${this.groupCount++}`;
    if (this.copying !== null) {
      const planned = await this.planTurns(this.copying, turns, ends);
      if (planned === 'aborted') {
        ends.push(this.abortedBetween());
        return ends;
      }
      const held: ContainerTurn[] = [];
      for (const turn of turns) {
        for (const target of turn.targets) hadTurn.add(target.id);
        // CL14: a plan that failed: the entry is not stopped for itself (its failure is written, its pairs are red); a
        // member of a held group stops with its group, is not backed up and is started again.
        if (turn.course === undefined) {
          ends.push(...turn.ends);
          continue;
        }
        // K1: a direct target closed in this run is failed without a try before anything is stopped.
        this.passClosedCourse(turn.item, turn.course, ends);
        if (turn.course.next() === null) this.settleCourse(turn.item, turn.course, key);
        else held.push(turn);
      }
      // Nobody needs a direct backup: nothing is stopped, Docker is not asked (needsHold).
      if (held.length === 0) return ends;
      turns.splice(0, turns.length, ...held);
    }

    const byName = new Map(turns.map((turn) => [turn.item.ref, turn]));
    const byId = new Map(turns.map((turn) => [turn.item.id, turn]));
    const members = this.membersOfGroup(docker, plan, turns).map((member) => ({ ...member, worked: byId.has(member.itemId) }));
    /** The levels of the steps the group layer wrote for members not backed up (a start that failed): they count for the run. */
    const others: ItemEnd[] = [];
    const record: HoldRecord = {
      step: (level, code, itemName, data = {}, detail = null) => {
        if (level !== 'info') (byName.get(itemName)?.ends ?? others).push(level);
        this.step(itemName, level, code, data, detail);
      },
      phase: (phase, itemName) => {
        // The live display names the member being stopped or started, also one not backed up.
        const turn = (itemName === null ? undefined : byName.get(itemName)) ?? turns[0]!;
        this.announce({
          itemName: itemName ?? turn.item.name, itemIndex: turn.index + 1, itemCount: count, percent: null,
          ...(phase === null ? {} : { phase }),
        }, true);
      },
    };
    const work: GroupWork = {
      check: (member, signal) => this.checkContainer(docker, byId.get(member.itemId)!, member, members.length > 1, signal),
      work: (member, held, signal) => this.workOnContainer(docker, byId.get(member.itemId)!, member, held, record, signal, count),
    };
    let end: GroupEnd;
    try {
      end = await runGroup(docker, this.runId, 'backup', members, work, record, this.signal, this.stopSignal);
    } catch (err) {
      // Only what the work threw, after the group was started again; its own failures it records itself.
      end = 'done';
      for (const turn of turns) turn.ends.push(this.failed(turn.item, null, err));
    }
    // A group the layer did not work for an error of one member (its stop failed, ED10): no member was backed up, so
    // every member's pair is red, not only the one whose step names the error.
    const groupFailed = end === 'not_worked' && (others.includes('error') || turns.some((turn) => turn.ends.includes('error')));
    for (const turn of turns) {
      for (const target of turn.targets) hadTurn.add(target.id);
      if (turn.course !== undefined) {
        // Teil 5: the course says which pairs are red and what is copied (CP35, JD11: a group not worked copies nothing).
        this.endCourse(turn.course, end === 'cancelled' || end === 'interrupted' || turn.ends.some(isAborted),
          groupFailed || turn.ends.includes('error'));
        this.settleCourse(turn.item, turn.course, key);
        ends.push(...turn.ends);
        continue;
      }
      // A container that was not backed up into a target for an error (Docker, its paths, its meta folder, its
      // group): the pair is red. A warning alone (paused) and an abort leave the pair as it was.
      if (groupFailed || turn.ends.includes('error')) {
        for (const target of turn.targets) {
          if (turn.begun.has(target.id)) continue;
          try {
            this.writePair(turn.item, target, { lastResult: 'error' });
          } catch (err) {
            this.log(`Lauf ${this.runId}: Paar nicht geschrieben: ${describeError(err)}`);
          }
        }
      }
      ends.push(...turn.ends);
    }
    ends.push(...others);
    if ((end === 'cancelled' || end === 'interrupted') && !ends.some(isAborted)) ends.push(this.abortedBetween());
    return ends;
  }

  /**
   * The members of a planned group for the group layer, in its order of stopping (membersOf, read now). Should the
   * store not answer: only the entries this run backs up, in the same order, with one log line (the group is then
   * smaller than it should be; the run goes on as in 4a).
   */
  private membersOfGroup(docker: DockerRunDeps, plan: PlannedGroup, turns: readonly ContainerTurn[]): GroupMember[] {
    try {
      return membersOf(plan, { items: this.deps.items, containers: docker.containers });
    } catch (err) {
      this.log(`Lauf ${this.runId}: Mitglieder einer Gruppe nicht gelesen: ${describeError(err)}`);
      return turns.map((turn) => ({
        itemId: turn.item.id, name: turn.item.ref, stopWaitSeconds: turn.settings?.stopWaitSeconds ?? STOP_WAIT_DEFAULT_S,
        worked: true, needsStop: true,
      }));
    }
  }

  /**
   * A container when its group's turn comes: null when it was removed or switched off meanwhile (no step). Its targets:
   * the ones of the run it still ticks and the store still holds; each whose check is older than recheckBeforeStopMs
   * is checked again (ED17); one not reached gets its step as at the start of the run. 'aborted': an abort during
   * that check. The steps of targets go into `ends`.
   */
  private async containerTurn(
    docker: DockerRunDeps, entry: ContainerEntry, reached: Set<string>,
    checkedAt: Map<string, number>, refusedLater: Map<string, Refused>, ends: ItemEnd[], hadTurn: Set<string>,
  ): Promise<ContainerTurn | null | 'aborted'> {
    const item = this.deps.items.get(entry.item.id);
    if (item === null || !item.enabled) return null;
    const settings = docker.containers.settings(item.id);
    const recheckMs = (docker.limits ?? this.limits.docker).recheckBeforeStopMs;
    const rechecked = await this.recheckTargets(item, entry.targets, recheckMs, reached, checkedAt, refusedLater, ends, hadTurn);
    if (rechecked === 'aborted') return 'aborted';
    // K1, without copying (every target backed up directly): a closed target is entered here and left out, so that the
    // container is not stopped for it. With copying its course passes it over (passClosedCourse).
    const targets = this.copying === null ? this.openTargets(item, rechecked, ends) : rechecked;
    if (targets.length === 0) return null;
    return { item, index: entry.index, settings, targets, paths: [], unsaved: [], ends: [], begun: new Set() };
  }

  /**
   * Step 0 (ED17) of a container or a VM: its targets of the run it still ticks and the store still holds; each whose
   * check is older than `recheckMs` is checked again; one not reached gets its step as at the start of the run (into
   * `ends`), and every later entry there the same step without a further check. 'aborted': an abort during a check.
   */
  private async recheckTargets(
    item: Item, listedTargets: readonly Target[], recheckMs: number, reached: Set<string>, checkedAt: Map<string, number>,
    refusedLater: Map<string, Refused>, ends: ItemEnd[], hadTurn: Set<string>,
  ): Promise<Target[] | 'aborted'> {
    const targets: Target[] = [];
    for (const listed of listedTargets) {
      const target = this.deps.targets.get(listed.id);
      // Removed, or no longer ticked by the entry: this run does not back it up there (Review Focus 5).
      if (target === null || !item.targetIds.includes(target.id)) continue;
      const refused = refusedLater.get(target.id);
      if (refused !== undefined) {
        hadTurn.add(target.id);
        ends.push(this.refusedAt(item, target, refused));
        continue;
      }
      if (this.now().getTime() - (checkedAt.get(target.id) ?? 0) > recheckMs) {
        const checked = await this.checkTarget(target);
        if (checked === 'aborted') return 'aborted';
        if (checked !== 'reached') {
          // Not reachable now: neither this entry nor a later one stops for it, and the run does not finish it.
          refusedLater.set(target.id, checked);
          reached.delete(target.id);
          hadTurn.add(target.id);
          ends.push(this.refusedAt(item, target, checked));
          continue;
        }
        checkedAt.set(target.id, this.now().getTime());
      }
      targets.push(target);
    }
    return targets;
  }

  // --- VMs (Etappe 5, Design 6) ---

  /**
   * The VMs of the run, after all containers: their pairs taken together per entry (VD16: one shutdown for all its
   * targets of this run), one VM after the other in the order of their entries (VD15). Returns as soon as an abort ended
   * a VM.
   *
   * What keeps two VMs from being off at once (VD15) is the serial queue (queue.ts: one run at a time, restore runs
   * included) together with this loop, which begins the next VM only after the hold of the last one has ended. The
   * lock of the hold layer (`vm-hold:<uuid>`) is per VM and does not wait for another VM. Accepted: after the app gave
   * up on VM A, A's watcher (hold.ts) still looks for up to 2 × wait + 60 s while the next VM goes down; if A goes off
   * in that time, both are off until the watcher has started A again.
   */
  private async backUpVms(
    listed: readonly { pair: RunPair; index: number }[], count: number, reached: Set<string>, checkedAt: Map<string, number>,
    refusedLater: Map<string, Refused>, hadTurn: Set<string>,
  ): Promise<ItemEnd[]> {
    const entries = new Map<string, ContainerEntry>();
    for (const { pair, index } of listed) {
      const entry = entries.get(pair.item.id);
      if (entry === undefined) entries.set(pair.item.id, { item: pair.item, index, targets: [pair.target] });
      else entry.targets.push(pair.target);
    }
    const ends: ItemEnd[] = [];
    const vm = this.deps.vm;
    for (const entry of entries.values()) {
      if (this.signal.aborted) {
        ends.push(this.abortedBetween());
        return ends;
      }
      let aborted = false;
      const end = await this.forItem(entry.item, { target: null }, async (item) => {
        if (vm === undefined) {
          // Without the access to libvirt no VM is backed up (Design 6 step 1); nothing is shut down.
          this.step(item.name, 'error', 'libvirt_unreachable');
          for (const target of entry.targets) {
            hadTurn.add(target.id);
            this.writePair(item, target, { lastResult: 'error' });
          }
          return 'error';
        }
        for (const target of entry.targets) hadTurn.add(target.id);
        const pairKeys = entry.targets.map((target) => ({ itemId: item.id, targetId: target.id }));
        if (this.copying === null) {
          const ctx = this.vmContext(vm, entry, count, reached, checkedAt, refusedLater, hadTurn);
          return (await backUpVm(ctx, item, pairKeys)).result;
        }
        // Teil 5: planned before anything is touched; without a direct pair libvirt is not even asked (needsHold).
        const decided: ItemEnd[] = [];
        // Review M9: only the targets the VM still ticks (as step 0 keeps them): one unticked during the run gets no
        // step of the plan and is not made red. The plan stays before step 0 (libvirt is asked only for a direct pair).
        const ticked = entry.targets.filter((target) => item.targetIds.includes(target.id));
        const plan = await this.planOf(this.copying, item, ticked, decided);
        if (plan === 'aborted') {
          aborted = true;
          return null;
        }
        // CL14: the store could not be read: libvirt is not asked, the VM is not shut down.
        if (plan === 'failed') return resultOf(decided);
        recordPlan(this.decisionRecord(decided), item, plan, (id) => this.namedTarget(id));
        const course = this.courseOf(item, plan);
        const key = `vm:${item.id}`;
        if (course.next() !== null) {
          const ctx = this.vmContext(vm, entry, count, reached, checkedAt, refusedLater, hadTurn, { course, decided, sourceId: plan.sourceId });
          decided.push((await backUpVm(ctx, item, pairKeys)).result);
        }
        this.settleCourse(item, course, key);
        return resultOf(decided);
      });
      if (aborted) {
        ends.push(this.abortedBetween());
        return ends;
      }
      if (end === null) continue;
      ends.push(end);
      if (isAborted(end)) return ends;
    }
    return ends;
  }

  /** What the turn of one VM gets from the run (vm-turn.ts). */
  private vmContext(
    vm: NonNullable<RunnerDeps['vm']>, entry: ContainerEntry, count: number, reached: Set<string>,
    checkedAt: Map<string, number>, refusedLater: Map<string, Refused>, hadTurn: Set<string>,
    copy?: { course: DirectCourse; decided: ItemEnd[]; sourceId: string | null },
  ): VmTurnContext {
    const itemIndex = entry.index + 1;
    return {
      ...(copy === undefined ? {} : {
        course: copy.course,
        notes: (item: Item, notes: readonly CourseNote[]) => this.writeNotes(item, notes, copy.decided),
      }),
      run: { id: this.runId },
      vm,
      signal: this.signal,
      stopSignal: this.stopSignal,
      record: {
        step: (itemName, level, code, data = {}, detail = null) => this.step(itemName, level, code, data, detail),
        phase: (phase, itemName, progress) => {
          this.announce({
            itemName: itemName ?? entry.item.name, itemIndex, itemCount: count, percent: null,
            ...(phase === null ? {} : { phase }),
            ...(phase === 'shutting_down' && progress !== undefined ? { shutdown: progress } : {}),
          }, true);
        },
      },
      targetsOf: async (item) => {
        const ends: ItemEnd[] = [];
        const targets = await this.recheckTargets(
          item, entry.targets, this.limits.docker.recheckBeforeStopMs, reached, checkedAt, refusedLater, ends, hadTurn,
        );
        if (targets === 'aborted') return 'aborted';
        // CL13: the source of the run lost in this check; the course turns the copies waiting for it (keep).
        const source = copy?.sourceId ?? null;
        if (source === null || targets.some((target) => target.id === source)) return { targets, ends };
        return { targets, ends, lost: refusedLater.get(source)?.code === 'usb_missing' ? 'source_usb_missing' : 'source_unreachable' };
      },
      marked: () => this.markedPlaces(),
      backUpPair: async (item, target, unit) => {
        const before = this.newBytes;
        const at: PairAt = { target };
        let end: ItemEnd | null;
        try {
          end = await this.backUpPair(item, target, itemIndex, count, at, { kind: 'vms', paths: unit.paths, metaDir: unit.metaDir, unsaved: [] });
        } catch (err) {
          end = this.failed(item, at.target, err);
        }
        return {
          end, newBytes: this.newBytes - before, side: at.entryFailed === true ? 'entry' : 'target',
          ...(at.snapshotId === undefined ? {} : { snapshotId: at.snapshotId }),
        };
      },
      failed: (item, target, err) => this.failed(item, target, err),
      closed: (item, target) => this.closedEnd(item, target),
      markPair: (item, targetId, lastResult) => {
        try {
          const target = this.deps.targets.get(targetId);
          if (target !== null) this.writePair(item, target, { lastResult });
        } catch (err) {
          this.log(`Lauf ${this.runId}: Paar nicht geschrieben: ${describeError(err)}`);
        }
      },
      abortedBetween: () => this.abortedBetween(),
      log: (line) => this.log(line),
    };
  }

  /** A step about the container; its level counts for the container's end. */
  private containerStep(turn: ContainerTurn, level: StepLevel, code: StepCode, data: RunStep['data'] = {}): void {
    if (level !== 'info') turn.ends.push(level);
    this.step(turn.item.name, level, code, data);
  }

  /**
   * Step 2: each mount as the overview sees it (one rule, docker/paths.ts), the ticked ones checked with
   * containerPathToBackUp against the marked places; within the limit of a folder's check at its first target. A
   * ticked path that is missing: container_path_missing, and it is not backed up (ED18; alone it is not stopped, in a
   * group of more than one it stops with its group when another member needs it, so the step carries `group: 1`, P61).
   * Without a ticked path it need not stop (ED16): the check settles `needsStop` of the member, which the group layer
   * reads after it.
   */
  private async checkContainer(
    docker: DockerRunDeps, turn: ContainerTurn, member: PreparedMember, inGroup: boolean, signal: AbortSignal,
  ): Promise<boolean> {
    const choices = turn.settings?.pathChoices ?? {};
    const marked = this.markedPlaces();
    const first = turn.targets[0]!;
    let found: { source: string; status: PathStatus; path: string | null }[];
    try {
      found = await fileCall(async () => {
        const out: { source: string; status: PathStatus; path: string | null }[] = [];
        for (const mount of uniqueMounts(member.inspect.description.mounts)) {
          out.push({ source: mount.source, ...(await this.containerPathOf(docker.dataRoot, mount, marked)) });
        }
        return out;
      }, limitSignal(this.limits.of('folderCheck', first.kind), signal), { refuse: false });
    } catch (err) {
      // A cancel or a stop: the group layer ends as the abort.
      if (signal.aborted) throw err;
      if (err instanceof TimeLimitError) this.log(`Zeitgrenze: Prüfung eines Ordners nach ${secondsOf(err.limitMs)} s aufgegeben`);
      turn.ends.push(this.failed(turn.item, first, err));
      return false;
    }
    const ticked = found.filter((one) => isTicked(one.source, one.status, choices));
    const missing = ticked.filter((one) => one.status !== 'readable' || one.path === null);
    for (const one of missing) {
      this.containerStep(turn, 'error', 'container_path_missing', { path: one.source, ...(inGroup ? { group: 1 } : {}) });
    }
    if (missing.length > 0) return false;
    turn.paths = ticked.map((one) => one.path!);
    turn.unsaved = found
      .filter((one) => one.status !== 'readable')
      .map((one) => ({ path: one.source, reason: one.status }));
    member.needsStop = turn.paths.length > 0;
    return true;
  }

  /** The state of one mount (the table of Design 1); `path`: the checked path of a readable one. */
  private async containerPathOf(
    dataRoot: string, mount: DockerMount, marked: readonly string[],
  ): Promise<{ status: PathStatus; path: string | null }> {
    const early = classifyWithoutDisk(dataRoot, mount);
    if (early !== null) return { status: early, path: null };
    try {
      // QD9: a mount that is exactly a share link of Unraid stays a link; one below it is read as written.
      const checked = await containerPathToBackUp(dataRoot, mount.source, undefined, marked, { exactLink: 'link' });
      return { status: 'readable', path: checked.path };
    } catch (err) {
      if (!(err instanceof PathError)) throw err;
      if (err.code === 'path_not_found') return { status: 'missing', path: null };
    }
    // Not allowed: the reason as the overview names it (link, marked); readable just now counts as marked.
    const { status } = await classifyMount(dataRoot, mount, marked);
    return { status: status === 'readable' ? 'marked' : status, path: null };
  }

  /**
   * Step 5 (and 6, 8) for one container while it is stopped: its template (once per container and run), its
   * description read after the stop into the meta folder, then one backup into each of its targets, in the order of
   * the runs; after each, which stopped members of the group were started meanwhile (ED33): each one named gets its
   * warning, also a member this run does not back up (the group layer names each once). The meta folder goes in every
   * case.
   */
  private async workOnContainer(
    docker: DockerRunDeps, turn: ContainerTurn, member: PreparedMember, held: GroupHeld, record: HoldRecord,
    signal: AbortSignal, count: number,
  ): Promise<void> {
    const place: MetaPlace = { root: path.join(docker.metaRoot, 'container'), checkTmpfs: docker.checkTmpfs };
    try {
      // Read after the stop (Design 7); never logged, never in a step: only into container.json.
      let raw: string | null = null;
      try {
        raw = (await docker.engine.inspect(member.containerId, signal))?.raw ?? null;
      } catch (err) {
        if (signal.aborted) throw err;
        this.log(`Docker: Beschreibung von ${member.name} nach dem Anhalten nicht gelesen (${errorForLog(err)})`);
      }
      if (raw === null) {
        this.containerStep(turn, 'error', 'container_meta_failed');
        return;
      }
      const template = await this.templateOf(docker, turn, member.name, signal);
      let metaDir: string;
      try {
        metaDir = await writeMeta(place, member.name, raw, template);
      } catch (err) {
        this.log(`Docker: Beschreibung und Vorlage von ${member.name} nicht bereitgelegt (${err instanceof MetaError ? err.reason : errorForLog(err)})`);
        this.containerStep(turn, 'error', 'container_meta_failed');
        return;
      }
      const container: ContainerBackup = { kind: 'docker', paths: turn.paths, metaDir, unsaved: turn.unsaved };
      if (turn.course !== undefined) {
        await this.workThroughCourse(turn, turn.course, container, held, record, signal, count);
        return;
      }
      for (const target of turn.targets) {
        if (signal.aborted) return;
        turn.begun.add(target.id);
        const at = { target };
        let end: ItemEnd | null;
        try {
          end = await this.backUpPair(turn.item, target, turn.index + 1, count, at, container);
        } catch (err) {
          end = this.failed(turn.item, at.target, err);
        }
        if (end !== null) turn.ends.push(end);
        if (end !== null && isAborted(end)) return;
        // Step 6: started by someone else during this backup: the state may be inconsistent.
        for (const name of await held.startedMeanwhile()) record.step('warning', 'container_started_meanwhile', name);
      }
    } finally {
      await removeMeta(place, member.name, (line) => this.log(line));
    }
  }

  /**
   * Teil 5, while the container is stopped: one direct backup into each target the course names (course.next()), until
   * it names none; each end goes back to the course (ended, exactly once per next()), its notes into the log. A success
   * turns every target not tried into a copy of that state (CP33); a failure at the target tries the next one, still
   * stopped (CD6). After each backup, as before, which members were started meanwhile (ED33, CP16).
   */
  private async workThroughCourse(
    turn: ContainerTurn, course: DirectCourse, container: ContainerBackup, held: GroupHeld, record: HoldRecord,
    signal: AbortSignal, count: number,
  ): Promise<void> {
    for (let id = course.next(); id !== null; id = course.next()) {
      if (signal.aborted) {
        course.ended(id, { kind: 'aborted' });
        return;
      }
      const target = turn.targets.find((one) => one.id === id);
      if (target === undefined) {
        this.writeNotes(turn.item, course.ended(id, { kind: 'skipped' }), turn.ends);
        continue;
      }
      // K1: closed meanwhile (by another member of the group, or a target a failure turned direct): failed without a try.
      const closed = this.closedEnd(turn.item, target);
      if (closed !== null) {
        turn.ends.push(closed);
        this.writeNotes(turn.item, course.ended(target.id, { kind: 'failed', side: 'target' }), turn.ends);
        continue;
      }
      turn.begun.add(target.id);
      // Review M1: a target a failure or a lost source turned direct is announced now that it is backed up directly.
      this.writeNotes(turn.item, course.begin(target.id), turn.ends);
      const at: PairAt = { target };
      let end: ItemEnd | null;
      try {
        end = await this.backUpPair(turn.item, target, turn.index + 1, count, at, container);
      } catch (err) {
        end = this.failed(turn.item, at.target, err);
      }
      if (end !== null) turn.ends.push(end);
      // A container fails only at the target (CL3): its unreadable files make a warning, a state that counts.
      this.writeNotes(turn.item, course.ended(target.id, directEndOf(end, at)), turn.ends);
      if (end !== null && isAborted(end)) return;
      for (const name of await held.startedMeanwhile()) record.step('warning', 'container_started_meanwhile', name);
    }
  }

  // --- Teil 5: plans, courses, copies (Design 3 to 5) ---

  /** What entryFacts reads with: the store, restic's lists, the effective schedule of a target. */
  private factsDeps(kit: CopyKit): FactsDeps {
    return {
      targets: this.deps.targets, pairs: this.deps.pairs, restic: kit.restic, targetService: this.deps.targetService,
      limits: this.limits, now: this.now, log: (line) => this.log(line),
      // Etappe 9 (Design 5): the rhythm of the entry's kind in the target (its own, else the target's, else the overall).
      schedule: (target, kind) => {
        const settings = this.deps.settings;
        if (settings === undefined) return null;
        try {
          return kindPlan(target, kind, this.deps.targetKinds?.get(target.id, kind) ?? null, defaultSchedule(settings)).schedule;
        } catch {
          return null;
        }
      },
    };
  }

  /** A target for a step: as read at the start of the run, else as the store holds it now (a removed source keeps its name). */
  private namedTarget(id: string): Target | null {
    const start = this.startTargets.get(id);
    if (start !== undefined) return start;
    try {
      return this.deps.targets.get(id);
    } catch {
      return null;
    }
  }

  /** The steps of the plan and of the course; their levels go into `ends`, a pair named red is red. */
  private decisionRecord(ends: ItemEnd[]): DecisionRecord {
    return {
      step: (itemName, level, code, data) => {
        if (level !== 'info') ends.push(level);
        this.step(itemName, level, code, data);
      },
      red: (item, targetId) => this.markRed(item, targetId),
    };
  }

  private writeNotes(item: Item, notes: readonly CourseNote[], ends: ItemEnd[]): void {
    if (notes.length > 0) recordNotes(this.decisionRecord(ends), item, notes, (id) => this.namedTarget(id));
  }

  /** The pair is red (lastResult error), its last success stays. Never throws. */
  private markRed(item: Item, targetId: string): void {
    try {
      const target = this.deps.targets.get(targetId);
      if (target !== null) this.writePair(item, target, { lastResult: 'error' });
    } catch (err) {
      this.log(`Lauf ${this.runId}: Paar nicht geschrieben: ${describeError(err)}`);
    }
  }

  /**
   * The plan of one entry over R (its targets of this run after step 0, Design 3): entryFacts and planEntry.
   * 'aborted': the run was cancelled or stopped while the lists were read (then every list is null and nothing may be
   * decided, nor stopped). 'failed' (CL14): the store could not be read (now, or when the sources were to be opened
   * and the source is no target of the run, Review M5); the entry is not stopped or shut down for itself in this run (a
   * member of a held group stops with its group, is not backed up and is started again), not backed up, not copied;
   * its failure is written once (its level into `ends`) and each of its pairs of this run is red. No fallback plan: a
   * guess of „every target direct" could back up into a first target over the internet (Regel E).
   */
  private async planOf(kit: CopyKit, item: Item, run: readonly Target[], ends: ItemEnd[]): Promise<EntryPlan | 'aborted' | 'failed'> {
    let plan: EntryPlan;
    try {
      const source = copySource(item, this.deps.targets.list());
      this.throwIfSourceUnknown(source);
      const facts = await entryFacts(this.factsDeps(kit), item, run, this.sourceReached(source?.id ?? null), this.signal);
      plan = planEntry(facts);
    } catch (err) {
      if (this.signal.aborted) return 'aborted';
      ends.push(this.failed(item, null, err));
      for (const target of run) this.markRed(item, target.id);
      return 'failed';
    }
    if (this.signal.aborted) return 'aborted';
    return plan;
  }

  /** The course of one entry in the hold; reads the store anew at each question (a target removed meanwhile is skipped, CP34). */
  private courseOf(item: Item, plan: EntryPlan): DirectCourse {
    return new DirectCourse(plan, {
      itemId: item.id,
      pair: (targetId) => {
        try {
          return this.deps.pairs.get(item.id, targetId);
        } catch {
          return null;
        }
      },
      target: (id) => {
        try {
          return this.deps.targets.get(id);
        } catch {
          return null;
        }
      },
    });
  }

  /**
   * The turns of one group of containers planned (Design 3, 4): each entry by itself, then the group (planGroup, CD8,
   * CL11); then for each the steps of its plan (before anything is stopped) and its course. Step 0 has run already, so
   * keep() drops nothing here. 'aborted': nothing was decided, nothing is stopped. A turn whose plan failed (CL14) gets
   * no course: it is no turn of the hold, the group is planned without it; it is not stopped for itself, but when its
   * group is held for another member it stops with its group, is not backed up and is started again.
   */
  private async planTurns(kit: CopyKit, turns: readonly ContainerTurn[], ends: ItemEnd[]): Promise<'aborted' | null> {
    const plans: { itemId: string; name: string; plan: EntryPlan }[] = [];
    const planned: ContainerTurn[] = [];
    for (const turn of turns) {
      const plan = await this.planOf(kit, turn.item, turn.targets, ends);
      if (plan === 'aborted') return 'aborted';
      if (plan === 'failed') continue;
      plans.push({ itemId: turn.item.id, name: turn.item.name, plan });
      planned.push(turn);
    }
    const grouped = planGroup(plans);
    const record = this.decisionRecord(ends);
    for (const [index, turn] of planned.entries()) {
      const plan = grouped[index]!.plan;
      recordPlan(record, turn.item, plan, (id) => this.namedTarget(id));
      const course = this.courseOf(turn.item, plan);
      this.writeNotes(turn.item, course.keep(turn.targets.map((target) => target.id)), ends);
      turn.course = course;
    }
    return null;
  }

  /**
   * A course left with a direct target untried when the hold is over: ended as an abort (the pairs stay as they were:
   * a cancel, a stop, a warning such as a paused container) or, after an error before or around the backups, as a
   * failure at the entry (CP35: every pair not backed up is red, nothing is copied).
   */
  private endCourse(course: DirectCourse, aborted: boolean, failed: boolean): void {
    const next = course.next();
    if (next === null) return;
    // The target left untried was never begun: no backup wrote its pair, so it must not count as tried.
    if (!aborted && !this.signal.aborted && failed) course.entryFailed();
    else course.ended(next, { kind: 'aborted' });
  }

  /** settle(): the pairs it names are red, its copies go into the copy section under `key` (one call per group). */
  private settleCourse(item: Item, course: DirectCourse, key: string): void {
    const { orders, red } = course.settle();
    for (const targetId of red) this.markRed(item, targetId);
    for (const order of orders) this.orders.push({ key, item, order });
  }

  /**
   * The run `uploads` (Design 5, CP42): each begun first copy of a container or a VM, never held. Its source copies
   * what it counts now (resumePlan): a copy into the copy section, copy_waiting_source when the source has no state
   * any more, nothing when the target is the source now or the entry has none.
   */
  private async resumeCopies(listed: readonly RunPair[], hadTurn: Set<string>): Promise<ItemEnd[]> {
    const ends: ItemEnd[] = [];
    const kit = this.copying;
    if (kit === null) return ends;
    const keys = this.resumeKeys(listed);
    for (const pair of listed) {
      if (this.signal.aborted) {
        ends.push(this.abortedBetween());
        return ends;
      }
      let aborted = false;
      const end = await this.forItem(pair.item, { target: null }, async (item) => {
        let target: Target | null;
        let facts: EntryFacts;
        /** Whether the source's pair names a state (Review M6). */
        let named: boolean;
        try {
          target = this.deps.targets.get(pair.target.id);
          if (target === null) return null;
          const source = copySource(item, this.deps.targets.list());
          this.throwIfSourceUnknown(source);
          facts = await entryFacts(this.factsDeps(kit), item, [target], this.sourceReached(source?.id ?? null), this.signal);
          named = source !== null && (this.deps.pairs.get(item.id, source.id)?.lastSnapshotId ?? null) !== null;
        } catch (err) {
          // Review M5, CL14: the store could not be read: the failure once, the begun pair red, nothing copied.
          const failed = this.failed(item, null, err);
          if (!isAborted(failed)) this.markRed(item, pair.target.id);
          return failed;
        }
        if (this.signal.aborted) {
          aborted = true;
          return null;
        }
        const plan = resumePlan(facts, target.id);
        if (plan.kind === 'copy') {
          hadTurn.add(target.id);
          this.orders.push({ key: keys.get(item.id) ?? `item:${item.id}`, item, order: plan.order });
          return null;
        }
        // Review M4: this run had its turn at the pair, though nothing could be copied; the queue hears it as tried.
        this.tellTried(item, target);
        if (plan.kind === 'none') return null;
        hadTurn.add(target.id);
        // Review 11 M2, M6: the source did not answer, or it answered and its list could not be read while its pair
        // names a state: unreachable: 1 (it may well have that state).
        const unread = facts.states(plan.sourceId) === null && named;
        this.step(item.name, 'info', 'copy_waiting_source', {
          sourceName: this.namedTarget(plan.sourceId)?.name ?? null, targetName: target.name, targetKind: target.kind,
          ...(this.sourceReached(plan.sourceId) && !unread ? {} : { unreachable: 1 }),
        });
        return null;
      });
      if (aborted) {
        ends.push(this.abortedBetween());
        return ends;
      }
      if (end !== null) ends.push(end);
    }
    return ends;
  }

  /**
   * The keys of the copy section in the run `uploads` (Review 11 I2, CD8, Design 5): the containers of one group (as
   * backUpGroup knows them) share one key `group:<n>`, so their begun first copy goes on in one call. A container
   * without a group is a group of its own; a VM keeps `item:<id>` (no entry in the map). Without the access to Docker,
   * or when the groups cannot be planned, each entry keeps its own key (one log line); nothing is stopped either way.
   */
  private resumeKeys(listed: readonly RunPair[]): Map<string, string> {
    const keys = new Map<string, string>();
    const ids = [...new Set(listed.filter((pair) => pair.item.kind === 'docker').map((pair) => pair.item.id))];
    if (ids.length === 0) return keys;
    const docker = this.deps.docker;
    if (docker === undefined) {
      this.log(`Lauf ${this.runId}: Gruppen der Container nicht bekannt (kein Zugang zu Docker); jede erste Kopie für sich`);
      return keys;
    }
    let groups: PlannedGroup[];
    try {
      groups = this.planContainerGroups(docker, ids);
    } catch (err) {
      this.log(`Lauf ${this.runId}: Gruppen der Container nicht geplant: ${describeError(err)}; jede erste Kopie für sich`);
      return keys;
    }
    for (const group of groups) {
      const key = `group:${this.groupCount++}`;
      for (const id of group.worked) keys.set(id, key);
    }
    return keys;
  }

  /** The jobs of the copy section: one per group (or entry), source and target, in the order of the orders (Design 5). */
  private copyJobs(): CopyJob[] {
    const jobs = new Map<string, CopyJob>();
    for (const { key, item, order } of this.orders) {
      const at = `${key}\n${order.sourceId}\n${order.targetId}`;
      let job = jobs.get(at);
      if (job === undefined) {
        job = { sourceId: order.sourceId, targetId: order.targetId, members: [], first: false };
        jobs.set(at, job);
      }
      job.members.push({ item, stateId: order.state.id, stateTime: order.state.time });
      // CD14: a first copy over the internet when it is one for any member.
      const target = this.namedTarget(order.targetId);
      if (target !== null && this.isFirstUploadPair(item, target)) job.first = true;
    }
    return [...jobs.values()];
  }

  /** What the copy section gets from the run (copy-run.ts). */
  private copyContext(kit: CopyKit, count: number): CopyRunContext {
    return {
      runId: this.runId,
      targets: this.deps.targets,
      pairs: this.deps.pairs,
      restic: kit.restic,
      targetService: kit.targetService,
      limits: this.limits,
      now: this.now,
      signal: this.signal,
      stopSignal: this.stopSignal,
      step: (itemName, level, code, data = {}, detail = null) => this.step(itemName, level, code, data, detail),
      announce: (live, always) => this.announce(live, always),
      writePair: (item, target, patch) => this.writePair(item, target, patch),
      addExpectedStates: (targetId, delta) => this.addExpectedStates(targetId, delta),
      tidy: (item, target) => void this.tidy.push({ item, target }),
      failedAt: (targetId) => void this.failedAt.add(targetId),
      closed: (target) => this.closedAt.get(target.id) ?? null,
      refused: (target, reason, detail) => this.closeAfter(target, reason, detail),
      resumed: this.run.scope.kind === 'uploads',
      working: (target) => {
        const repo = this.deps.targetService.access(target);
        const signal = this.deps.working?.(this.runId, { targetId: target.id, limitKib: repo.limitUploadKib ?? null }) ?? null;
        return { signal, done: () => void this.deps.working?.(this.runId, null) };
      },
      uploading: (on) => this.uploadPhase(on),
      tried: (item, target) => this.tellTried(item, target),
      firstCopySize: (source, stateId) => this.firstCopySize(source, stateId),
      itemIndex: (item) => this.firstIndex.get(item.id) ?? count,
      itemCount: count,
      log: (line) => this.log(line),
      items: this.deps.items,
    };
  }

  /**
   * The size of a state in the source for a first copy (CP40), or null. Review M3: a cancel or a stop of the app does
   * not wait for it: the read ends with the run's signal as null (the `stats` in line may run on and fill the cache,
   * CL5), and the copy section then ends as it does for an abort at that point. Never throws.
   */
  private async firstCopySize(source: Target, stateId: string): Promise<number | null> {
    const sizes = this.deps.copySizes;
    if (sizes === undefined || this.signal.aborted) return null;
    const ended = Promise.withResolvers<null>();
    const onAbort = (): void => ended.resolve(null);
    this.signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.race([sizes.size(source, stateId).catch(() => null), ended.promise]);
    } finally {
      this.signal.removeEventListener('abort', onAbort);
    }
  }

  /** findTemplate within FILE_ACCESS_MS; its step: not mounted (or the folder cannot be listed) a warning (ED19), none an info. */
  private async templateOf(docker: DockerRunDeps, turn: ContainerTurn, name: string, signal: AbortSignal): Promise<TemplateFound> {
    let found: TemplateFound;
    try {
      found = await findTemplate(docker.templatesDir, name, CONTAINER_META_MAX_BYTES, limitSignal(this.limits.fileAccessMs, signal));
    } catch (err) {
      if (signal.aborted) throw err;
      this.log(`Docker: Vorlage von ${name} nicht gelesen (${err instanceof TimeLimitError ? 'Zeitgrenze' : errorForLog(err)})`);
      found = { kind: 'unreadable' };
    }
    if (found.kind === 'not_mounted' || found.kind === 'unreadable') this.containerStep(turn, 'warning', 'templates_not_mounted');
    else if (found.kind === 'none') this.containerStep(turn, 'info', 'template_missing');
    return found;
  }

  /** Etappe 16: the entry is marked as expected to shrink, and no hold stands. Reading the mark never fails the backup. */
  private shrinkExpected(item: Item, before: SourceState): boolean {
    if (before.holdBytes !== null || this.deps.shrinkExpected === undefined) return false;
    try {
      return this.deps.shrinkExpected.get(shrinkExpectedKey(item.id)) !== null;
    } catch (err) {
      this.deps.log?.(`Merker „kleiner erwartet" nicht lesbar: ${err instanceof Error ? err.name : typeof err}`);
      return false;
    }
  }

  /**
   * Beta, 20.12.2026: the size just stored is that of the subfolders `ranWith`. Are they the stored ones, the mark
   * „measured with other subfolders" goes (store/size-outdated.ts); changed meanwhile, it stays. Never fails the backup.
   */
  private sizeMeasured(item: Item, ranWith: readonly string[]): void {
    if (this.deps.shrinkExpected === undefined) return;
    try {
      const now = this.deps.items.get(item.id);
      if (now !== null && sameChoice(now.excluded, ranWith)) this.deps.shrinkExpected.delete(sizeOutdatedKey(item.id));
    } catch (err) {
      this.deps.log?.(`Merker „Größe mit anderer Auswahl" nicht gelöscht: ${err instanceof Error ? err.name : typeof err}`);
    }
  }

  /**
   * Etappe 21: remembers what this backup brought beside the ones before it. The first one into a target is no measure
   * (everything is new), and neither is one with subfolders chosen since the last (`size-outdated`; asked once per run,
   * as the first pair clears the mark). Never fails the backup.
   */
  private noteUsual(item: Item, target: Target, outcome: BackupOutcome): void {
    const settings = this.deps.usual;
    if (settings === undefined) return;
    try {
      if (settings.get(sizeOutdatedKey(item.id)) !== null) this.chosenAnew.add(item.id);
      if ((this.deps.pairs.get(item.id, target.id)?.lastSuccessAt ?? null) === null) return;
      noteUsual(settings, item.id, target.id, {
        bytes: outcome.newBytes, seconds: outcome.durationSeconds, totalBytes: outcome.totalBytes,
      }, this.chosenAnew.has(item.id));
    } catch (err) {
      this.deps.log?.(`Übliche Menge nicht gemerkt: ${err instanceof Error ? err.name : typeof err}`);
    }
  }

  /**
   * A stored backup: the pair gets its success, the folder its size and its
   * hold (holdAfter; the size compared with is the last stored one, from
   * whichever pair). retention_paused is told once per folder and run, at the
   * first pair after whose backup the folder has a hold.
   */
  private stored(item: Item, target: Target, outcome: BackupOutcome, ranWith?: readonly string[]): ItemEnd {
    const data = pairData(target);
    const { unreadable } = outcome;
    for (const file of unreadable.slice(0, MAX_UNREADABLE_STEPS_PER_ITEM)) {
      this.step(item.name, 'warning', 'file_unreadable', { path: file, ...data });
    }
    if (unreadable.length > MAX_UNREADABLE_STEPS_PER_ITEM) {
      this.step(item.name, 'warning', 'more_unreadable', { count: unreadable.length - MAX_UNREADABLE_STEPS_PER_ITEM, ...data });
    }
    this.step(item.name, 'info', 'backup_done', {
      newBytes: outcome.newBytes, files: outcome.files, durationSeconds: outcome.durationSeconds, ...data,
    });
    this.newBytes += outcome.newBytes;
    this.noteUsual(item, target, outcome);
    const clean = outcome.complete && unreadable.length === 0;
    const before = this.deps.items.sourceState(item.id);
    // Etappe 16: the person left out more just now; without a hold standing, this backup sets none, and the mark goes.
    // A hold that stands is not lifted by it: that stays the owner's confirmation, and the mark waits.
    const expected = this.shrinkExpected(item, before);
    const hold = expected ? null : holdAfter(before, outcome.totalBytes);
    if (before.holdBytes !== null || hold !== null) this.held.add(item.id);
    if (hold !== null && !this.pausedTold.has(item.id)) {
      this.pausedTold.add(item.id);
      this.step(item.name, 'warning', 'retention_paused', { sizeBytes: outcome.totalBytes, previousBytes: hold, ...data });
    }
    const end = clean && hold === null ? 'ok' : 'warning';
    // The new size is the one to compare with from now on.
    if (this.deps.items.get(item.id) !== null) {
      this.deps.items.setSourceState(item.id, { lastSizeBytes: outcome.totalBytes, holdBytes: hold });
      if (expected) this.deps.shrinkExpected?.delete(shrinkExpectedKey(item.id));
      if (ranWith !== undefined) this.sizeMeasured(item, ranWith);
    }
    // A warning is a success too: the state is stored.
    this.writePair(item, target, {
      lastResult: end, lastSuccessAt: this.now().toISOString(), lastDurationSeconds: outcome.durationSeconds,
      lastWarning: clean ? null : 'unreadable', lastSnapshotId: outcome.snapshotId, firstComplete: true,
    });
    // CP5: a state backed up directly was copied from nowhere.
    if (item.kind !== 'folders') this.clearCopied(item, target);
    if (end === 'ok') this.tidy.push({ item, target });
    return end;
  }

  /** setCopied(…, null) after a direct backup; never throws (the pair may be gone with its entry or target). */
  private clearCopied(item: Item, target: Target): void {
    try {
      if (this.deps.pairs.get(item.id, target.id) !== null) this.deps.pairs.setCopied(item.id, target.id, null);
    } catch (err) {
      this.log(`Lauf ${this.runId}: Herkunft eines Stands nicht geleert: ${describeError(err)}`);
    }
  }

  /**
   * The state of a VM (A1): complete, it counts as any other state. With a file restic could not read (an incomplete
   * snapshot) it is no backup: a chain of disk files with a gap cannot be restored whole. Then the pair is red, its last
   * success, its last state and firstComplete stay as they were, one vm_disk_unreadable (error) per file names it, and
   * the pair is not thinned. The snapshot stays in the repository; the whole check refuses it.
   */
  private storedVm(item: Item, target: Target, outcome: BackupOutcome): ItemEnd {
    if (outcome.complete && outcome.unreadable.length === 0) return this.stored(item, target, outcome);
    const data = pairData(target);
    // restic said „incomplete" without naming a file: the step says „eine Datei".
    const files = outcome.unreadable.length > 0 ? outcome.unreadable : [''];
    for (const file of files.slice(0, MAX_UNREADABLE_STEPS_PER_ITEM)) {
      this.step(item.name, 'error', 'vm_disk_unreadable', { path: file, ...data });
    }
    if (files.length > MAX_UNREADABLE_STEPS_PER_ITEM) {
      this.step(item.name, 'error', 'more_unreadable', { count: files.length - MAX_UNREADABLE_STEPS_PER_ITEM, ...data });
    }
    try {
      this.writePair(item, target, { lastResult: 'error' });
    } catch (err) {
      // The steps tell it; a pair that cannot be written must not stop the run.
      this.log(`Lauf ${this.runId}: Paar nicht geschrieben: ${describeError(err)}`);
    }
    return 'error';
  }

  private failed(item: Item, target: Target | null, err: unknown): ItemEnd {
    if (err instanceof ResticError) {
      // A cancel counts only when this run asked for it; otherwise restic was ended from outside.
      // The pair stays as it was, whether the button or a stop of the app asked.
      if (err.kind === 'cancelled' && this.signal.aborted) return this.abortedAt(item, target);
      // A backup gone silent (`stalled`) names its limit.
      const detail = target === null ? null : resticDetail(target.kind, err.detail);
      const reason = reasonOf(err.kind, target?.kind ?? null);
      // K1: Google's refusal of this backup closes the Google Drive for the rest of the run.
      if (target !== null) this.closeAfter(target, reason, err.detail);
      return this.failure(item, target, reason, detail, err.limitMs);
    }
    // The check of the folder ran out of time. Nothing was stored, as for a refused folder: the clean-up may go on.
    if (err instanceof TimeLimitError) return this.failure(item, target, 'timed_out', null, err.limitMs, false);
    // The run's abort ended the check of the folder: its reason comes here, told as the abort.
    if (this.signal.aborted) return this.abortedAt(item, target);
    // Name and message only: never the environment, never a file content.
    return this.failure(item, target, 'other', describeError(err).slice(0, DETAIL_MAX));
  }

  /** The abort, told in the pair's step; the pair stays as it was. */
  private abortedAt(item: Item, target: Target | null): Aborted {
    const end = this.aborted();
    this.step(item.name, 'warning', end, target === null ? {} : pairData(target));
    return end;
  }

  /**
   * The last success of the pair stays as it was, so the overview still shows
   * it. `limitMs`: the limit that ended it. `backupRan`: false when restic's
   * backup never started for it, so it stored nothing a clean-up could throw
   * away.
   */
  private failure(
    item: Item, target: Target | null, reason: FailureReason, detail: string | null, limitMs: number | null = null, backupRan = true,
  ): ItemEnd {
    if (reason !== 'target_full' && backupRan && target !== null) this.failedAt.add(target.id);
    const named = target === null ? {} : pairData(target);
    const data: RunStep['data'] = limitMs === null ? { reason, ...named } : { reason, limitSeconds: secondsOf(limitMs), ...named };
    this.step(item.name, 'error', 'backup_failed', data, detail);
    if (target === null) return 'error';
    try {
      this.writePair(item, target, { lastResult: 'error' });
    } catch {
      // The step tells it; a pair that cannot be written must not stop the run.
    }
    return 'error';
  }

  /** The pair is not backed up; its last success stays as it was. The row first: a log that fails cannot leave the pair without one. */
  private refuse(item: Item, target: Target, code: StepCode, data: RunStep['data']): ItemEnd {
    this.writePair(item, target, { lastResult: 'error' });
    this.step(item.name, 'error', code, data);
    return 'error';
  }

  /**
   * A folder or a target removed meanwhile has no pair any more and gets none. A pair saved (a success, of a backup or
   * a copy) reached its target: noted as a check that reached it, without space (Design 5.2), so the daily check
   * leaves it alone for 25 hours; that failing costs the pair nothing.
   */
  private writePair(item: Item, target: Target, patch: Partial<Omit<PairState, 'itemId' | 'targetId' | 'upload'>>): void {
    if (this.deps.items.get(item.id) === null || this.deps.targets.get(target.id) === null) return;
    this.deps.pairs.ensure(item.id, target.id);
    this.deps.pairs.update(item.id, target.id, patch);
    if (patch.lastSuccessAt == null) return;
    try {
      this.deps.targets.recordCheck(target.id, { kind: 'reachable', freeBytes: null, totalBytes: null }, patch.lastSuccessAt);
    } catch (err) {
      this.log(`Die Erreichbarkeit von „${target.name}“ wurde nicht gespeichert: ${err instanceof Error ? err.name : 'Fehler'}`);
    }
  }

  /**
   * Measures „Belegt" and counts the states, which only raises the number the
   * target should hold; each within its limit. `signal` (the run's, or only
   * the stop after a cancel the clean-up passed over) ends both at once,
   * without a step here. A target removed meanwhile is not measured.
   */
  private async storeUsedBytes(listed: Target, signal: AbortSignal): Promise<void> {
    let target: Target | null;
    try {
      target = this.deps.targets.get(listed.id);
    } catch {
      return;
    }
    if (target === null) return;
    const repo = this.deps.targetService.access(target);
    try {
      const used = await this.deps.restic.usedBytes(repo, limitSignal(this.limits.of('measureUsed', target.kind), signal));
      this.deps.targets.setUsedBytes(target.id, used);
    } catch (err) {
      // The old value stays; the next run tries again. A target that did not answer in time would not answer
      // the count either.
      if ((err instanceof ResticError && err.kind === 'timed_out') || signal.aborted) return;
    }
    await noteStateCount(this.deps, target.id, repo, limitSignal(this.limits.of('countStates', target.kind), signal));
  }

  /** The start of a pair always; progress at most once a second. */
  private announce(live: Omit<LiveRun, 'id' | 'waiting'>, always: boolean): void {
    const at = this.now().getTime();
    if (!always && this.lastAnnouncedAt !== null && at - this.lastAnnouncedAt < PROGRESS_INTERVAL_MS) return;
    this.lastAnnouncedAt = at;
    this.deps.events.emit({ type: 'run', run: { id: this.runId, ...live, waiting: this.deps.waiting?.() ?? 0 } });
  }

  private step(itemName: string | null, level: StepLevel, code: StepCode, data: RunStep['data'] = {}, detail: string | null = null): void {
    // False means the run holds the most steps it may; the rest is dropped on purpose.
    this.deps.runs.addStep(this.runId, { itemName, level, code, data, detail });
  }
}
