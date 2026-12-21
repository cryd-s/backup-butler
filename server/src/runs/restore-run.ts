import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AreaKind, RunResult, RunStep, StepCode, StepLevel, TargetKind, VmWholeRequest, WholeRestoreRequest } from '../api-types.ts';
import { accessStateOfError } from '../docker/engine.ts';
import { runGroup, withUnitLock, type DockerRunDeps, type GroupHeld, type GroupMember, type HoldRecord } from '../docker/group-run.ts';
import { membersOf, planGroups, type NeedsSource } from '../docker/groups.ts';
import { TEMPLATE_FILE } from '../docker/meta.ts';
import { containersAtPlaces, wasLive } from '../docker/place-users.ts';
import {
  applyWhole, closeJournal, measureSetAside, placesOfWhole, putTemplateAlone, readJournal, spaceOf, WHOLE_JOURNAL_KEY, WholeRefused,
  type WholeDisk, type WholeOutcome, type WholePlace,
} from '../docker/whole-restore.ts';
import { fileCall } from '../fs/bounded.ts';
import {
  CONTAINER_META_MAX_BYTES, LIMITS, limitSignal, PROGRESS_INTERVAL_MS, STOP_WAIT_DEFAULT_S, TimeLimitError, type Limits,
} from '../limits.ts';
import type { DumpCall, RepoAccess, ResticClient, RestoreProgress } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { BROWSE_ENTRIES_MAX } from '../restore/caps.ts';
import type { RestorePlaces } from '../restore/destination.ts';
import { untilAborted } from '../restore/reader.ts';
import { restoreJob, type RestoreJobDeps, type RestoreJobRun, type RestoreRequest } from '../restore/restore-job.ts';
import type { ContainerStore } from '../store/containers.ts';
import type { ItemStore } from '../store/items.ts';
import type { RunStore } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { SHUTDOWN_WAIT_DEFAULT_S, VM_LIMITS } from '../limits.ts';
import { kindTagOf, ResticError, type SnapshotInfo } from '../restic/client.ts';
import { holdVm, startVm, type VmHeld, type VmHoldEnd, type VmRunDeps, type VmTurn } from '../vm/hold.ts';
import type { VmEngine, VmHoldRecord } from '../vm/types.ts';
import { checkVmWhole, type VmWholeCheckDeps, type VmWholePlan } from '../vm/whole-check.ts';
import {
  applyVmWhole, closeVmRestoreMemo, readVmRestoreMemo, REAL_VM_DISK, VM_RESTORE_SETTING, type VmApplyDeps, type VmApplyEnd,
  type VmRestoreDisk,
} from '../vm/whole-restore.ts';
import type { RunEvents } from './events.ts';
import { ABORT_BY_STOP } from './runner.ts';
import type { Lang } from '../language.ts';

// Zurückholen als Lauf (Spec 3.3): a run of its own in the queue, never beside a backup or work that changes a target.
// What the restore proves and does is restoreJob's (restore/restore-job.ts, shared with the program for the PC); this
// adapter gives it the app's store, target service and events, and records the run as before 3b.
//
// „Ganzen Container zurückspielen" (Design 10, 4d) is a restore run too (`WholeRunRequest`, runWhole below): it checks
// the target and the places again before anything is stopped, stops the container's group (groups.ts, runGroup),
// lets the core (docker/whole-restore.ts, applyWhole) set the paths aside and restore the state while the group is
// down, and starts the group again. After lost data (P52, P59) the container and every one that needs it stay off.

export type { RestoreRequest } from '../restore/restore-job.ts';

/**
 * What the app queues (P18): the request of restoreJob (shared with the program for the PC, unchanged) and the area of
 * the entry it belongs to. A container's: `treeRoot` is one of its saved paths, and an old place is that path.
 * `area` missing is 'folders'. `hold`: the container to stop for the restore (only with `to.kind === 'original'`, ED24).
 */
export type AppRestoreRequest = RestoreRequest & { area?: AreaKind; hold?: { itemId: string; name: string } };

/**
 * „Ganzen Container zurückspielen" (4d): `paths` are the paths of the state as the server's check read them (never
 * the browser's), `expect` what the dialog showed of their places, `noCopy` the owner's confirmed loss (P52).
 */
export type WholeRunRequest = {
  whole: true; targetId: string; itemId: string; itemName: string; stateId: string; stateTime: string;
  paths: { path: string; type: 'dir' | 'file' }[]; expect: WholeRestoreRequest['expect']; noCopy: boolean;
  /**
   * „Nur Docker“ (21.12.2026): only the Unraid template of the state is put back where none is there. Nothing is
   * stopped, renamed, deleted or restored; `paths` and `expect` are empty and `noCopy` is false.
   */
  only?: 'template';
};

/**
 * „Ganze VM zurückspielen" (Etappe 5, Design 9): what the server's check of the order showed. `itemId` is the entry the
 * state belongs to (its tag `item-<id>`; for a removed VM the former one), `uuid` the VM of the state, `expect` what the
 * dialog showed (the run refuses with whole_restore_changed when the check says otherwise now). The files to replace
 * are never part of it: the run reads them from the state and its own check.
 */
export type VmWholeRunRequest = {
  wholeVm: true; targetId: string; itemId: string; itemName: string; uuid: string; stateId: string; stateTime: string;
  startAfter: boolean; expect: VmWholeRequest['expect'];
};

/** What `queue.enqueueRestore` takes. */
export type QueuedRestore = AppRestoreRequest | WholeRunRequest | VmWholeRunRequest;

/** What only the whole restore needs (main wires it, task 15). */
export interface WholeRunDeps {
  /** The journal of the core (P50). */
  settings: SettingsStore;
  containers: ContainerStore;
  items: Pick<ItemStore, 'get'>;
  dataRoot: string;
  marked: () => readonly string[];
  templatesDir: string;
  /** The template of the state is read with `dump` into the run's memory, before anything is stopped (P55). */
  restic: Pick<ResticClient, 'dump'>;
  /** Tests: the free space at a place (placesOfWhole); without it fsp.statfs. */
  statfs?: (dir: string) => Promise<{ bavail: number; bsize: number }>;
  /** Tests: the disk of the core; without it the real one. */
  disk?: WholeDisk;
}

export interface RestoreRunDeps {
  targets: Pick<TargetStore, 'get'>; runs: RunStore; events: RunEvents;
  targetService: Pick<TargetService, 'access' | 'check'>;
  restic: Pick<ResticClient, 'restore' | 'restorePreview' | 'listDir' | 'walkTree'>;
  places: RestorePlaces; limits?: Limits; log?: (line: string) => void; waiting?: () => number; now?: () => Date;
  /** R9: the language of the app at the time of the restore (the name of the new folder); without it German. */
  language?: () => Lang;
  /** Etappe 4: the group layer; with `request.hold` the container is stopped around the restore (purpose 'restore'). */
  docker?: DockerRunDeps;
  /** 4c: the entries, for the names of a group (membersOf). Without it a hold stops only its own container. */
  items?: Pick<ItemStore, 'get'>;
  /** 4d: the whole restore; without it a WholeRunRequest ends as an error before anything is touched. */
  whole?: WholeRunDeps;
  /** Etappe 5: the whole VM; without it a VmWholeRunRequest ends as an error before anything is touched. */
  vmWhole?: VmWholeRunDeps;
}

/**
 * What only the whole restore of a VM needs (main wires it, task 24): the hold layer (VmRunDeps: shut down, start,
 * crash list, `late`), the check and the core without the repository (the run gives the target's), and restic. The
 * check and the core get `restic` and `repo` of the run; the core the kind of the target and the hold's `checkTmpfs`
 * (one switch for the folder in memory, backup and restore alike). `listStates`: the run reads
 * the paths of the state again by its id (the check needs them), never from the order. `listDir`: the check looks into
 * the state's tree (every disk file must be in it).
 */
export interface VmWholeRunDeps extends VmRunDeps {
  check: Omit<VmWholeCheckDeps, 'repo' | 'restic'>;
  apply: Omit<VmApplyDeps, 'repo' | 'restic' | 'targetKind' | 'checkTmpfs'>;
  restic: Pick<ResticClient, 'restore' | 'dump' | 'listStates' | 'listDir'>;
}

/** What the queue hands over: `restic` or `places` missing while the app has not wired them (F3). */
export type QueuedRestoreDeps = Omit<RestoreRunDeps, 'restic' | 'places'> & Partial<Pick<RestoreRunDeps, 'restic' | 'places'>>;

const DETAIL_MAX = 2000;

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

function isWhole(request: QueuedRestore): request is WholeRunRequest {
  return (request as Partial<WholeRunRequest>).whole === true;
}

function isVmWhole(request: QueuedRestore): request is VmWholeRunRequest {
  return (request as Partial<VmWholeRunRequest>).wholeVm === true;
}

/**
 * Wie runBackup: verwirft nie, endet immer aufgezeichnet und gemeldet. `signal` aborts on „Abbrechen" and on a stop of
 * the app, `stopSignal` only on a stop. Without `restic` or `places` (not wired, F3) the run ends as an error without
 * calling anything.
 */
export async function runRestore(
  deps: RestoreRunDeps | QueuedRestoreDeps, runId: string, request: QueuedRestore, signal: AbortSignal, stopSignal: AbortSignal,
): Promise<RunResult> {
  /** One line; never throws. */
  const log = (line: string): void => {
    try {
      deps.log?.(line.replace(/\s+/g, ' ').slice(0, DETAIL_MAX));
    } catch {
      // Nothing is left to tell.
    }
  };
  if (isVmWhole(request)) {
    let result: RunResult = 'error';
    try {
      result = await new VmWholeRun(deps, runId, request, signal, stopSignal, log).go();
    } catch (err) {
      // Never meant to happen: every part catches its own. The run still ends recorded.
      log(`Ganze VM ${runId} unerwartet beendet: ${errorName(err)}`);
    } finally {
      endVmRun(deps, runId, result, log);
    }
    return result;
  }
  if (isWhole(request)) {
    let result: RunResult = 'error';
    try {
      result = await new WholeRun(deps, runId, request, signal, stopSignal, log).go();
    } catch (err) {
      // Never meant to happen: every part catches its own. The run still ends recorded.
      log(`Ganzer Container ${runId} unerwartet beendet: ${errorName(err)}`);
    } finally {
      end(deps, runId, result, log, 'docker');
    }
    return result;
  }
  const area = request.area ?? 'folders';
  /** The target as the store had it when the job began; null until then, or when it is gone. */
  let stored: Target | null = null;
  /** Whether the store was read: once per run, the same answer afterwards. */
  let read = false;
  const storedTarget = (): Target => {
    if (stored === null) throw new TypeError('The target of the restore was not read');
    return stored;
  };
  // The run's record begun first, then the target read (job.begin, then deps.target): the order of the run before 3b.
  let begun = false;
  const run: RestoreJobRun = {
    begin: () => {
      // Once: with a hold the run begins before the group stops anything, and restoreJob calls it again.
      if (begun) return;
      begun = true;
      deps.runs.begin(runId, { itemCount: 1, areas: [area] });
      deps.events.emit({ type: 'changed', what: 'runs' });
    },
    failedLine: (name) => `Zurückholen ${runId} gescheitert: ${name}`,
    // The step's detail names the error; the app's log has no line for it (as before 3b).
    outsideLine: () => null,
    lostLine: (name) => `Lauf ${runId} unerwartet beendet: ${name}`,
  };
  const jobDeps: RestoreJobDeps = {
    get target() {
      if (!read) {
        stored = deps.targets.get(request.targetId);
        read = true;
      }
      return stored;
    },
    access: () => deps.targetService.access(storedTarget()),
    check: (checkSignal) => deps.targetService.check(storedTarget().id, checkSignal, { limit: 'runCheck' }),
    restic: deps.restic,
    // A container's old place lies under dataRoot, a folder's under sharesRoot; without the rule for data, the folder's refuses it.
    places: deps.places !== undefined && area === 'docker' && deps.places.originalInData !== undefined
      ? { ...deps.places, original: deps.places.originalInData }
      : deps.places,
    limits: deps.limits ?? LIMITS,
    language: deps.language,
    record: {
      step: (level, code, data, detail) => {
        // False means the run holds the most steps it may; the rest is dropped on purpose.
        deps.runs.addStep(runId, { itemName: request.itemName, level, code, data, detail });
      },
      // The LiveRun names neither a folder nor a target of its own: it must not look like a backup of the pair.
      progress: (p) => deps.events.emit({
        type: 'run',
        run: {
          id: runId, itemName: null, itemIndex: 1, itemCount: 1, percent: p.percent,
          waiting: deps.waiting?.() ?? 0,
          restore: { itemName: request.itemName, targetName: stored?.name ?? '', doneBytes: p.doneBytes, totalBytes: p.totalBytes },
        },
      }),
      log: (line) => deps.log?.(line),
    },
    stopped: () => stopSignal.aborted || signal.reason === ABORT_BY_STOP,
    ...(deps.now === undefined ? {} : { now: deps.now }),
  };
  let result: RunResult = 'error';
  try {
    const hold = request.hold !== undefined && request.to.kind === 'original' && deps.docker !== undefined ? request.hold : null;
    // A disk file of a VM goes back thin (Design 9, VD34): empty parts take no space.
    const job: AppRestoreRequest = area === 'vms' ? { ...request, sparse: true } : request;
    if (hold === null || deps.docker === undefined) result = await restoreJob(jobDeps, job, signal, run);
    else result = await restoreHeld(deps, deps.docker, runId, request, hold, signal, stopSignal, jobDeps, run, log);
  } finally {
    end(deps, runId, result, log, area);
  }
  return result;
}

/** Never throws. */
function end(deps: QueuedRestoreDeps, runId: string, result: RunResult, log: (line: string) => void, area: AreaKind): void {
  try {
    deps.runs.finish(runId, result, { newBytes: 0, itemCount: 1, areas: [area] });
  } catch (err) {
    log(`Lauf ${runId} konnte nicht abgeschlossen werden: ${errorName(err)}`);
  }
  deps.events.emit({ type: 'run', run: null });
  deps.events.emit({ type: 'changed', what: 'runs' });
  deps.events.emit({ type: 'changed', what: 'overview' });
}

/** The rank of an entry for the order of a group (rowid in items, P34); an unknown one last. */
function rankOf(containers: Pick<ContainerStore, 'ranks'>): (id: string) => number {
  const ranks = containers.ranks();
  return (id) => ranks.get(id) ?? Number.MAX_SAFE_INTEGER;
}

/**
 * The members of the group of `hold` (P60): with the entries known, everything connected to it over „braucht", in the
 * order of stopping (groups.ts); without them, or when the plan does not hold the entry, it alone.
 */
function holdMembers(deps: QueuedRestoreDeps, docker: DockerRunDeps, hold: { itemId: string; name: string }, log: (line: string) => void): GroupMember[] {
  const alone: GroupMember[] = [{
    itemId: hold.itemId, name: hold.name, worked: true, needsStop: true,
    stopWaitSeconds: docker.containers.settings(hold.itemId)?.stopWaitSeconds ?? STOP_WAIT_DEFAULT_S,
  }];
  const items = deps.items ?? deps.whole?.items;
  if (items === undefined) return alone;
  const [plan] = planGroups([hold.itemId], docker.containers, rankOf(docker.containers), log);
  const members = plan === undefined ? [] : membersOf(plan, { items, containers: docker.containers });
  // The worked member is the one of the hold, by its name: the entry's name is the container's.
  return members.some((member) => member.itemId === hold.itemId && member.worked) ? members : alone;
}

/**
 * Zurueckholen mit Anhalten (Design 10, ED24): the group layer around restoreJob. It stops the container and, with 4c,
 * its group (P60), calls the job while it is down, and starts it again in every case; the crash list and its steps are
 * the group layer's (purpose 'restore'). A container that is gone is no reason to refuse (the files go back without a
 * stop); one that is off is not stopped (P13). Where the stop fails, nothing is restored and restore_failed is not
 * written (container_stop_failed is).
 */
async function restoreHeld(
  deps: QueuedRestoreDeps, docker: DockerRunDeps, runId: string, request: AppRestoreRequest,
  hold: { itemId: string; name: string }, signal: AbortSignal, stopSignal: AbortSignal,
  jobDeps: RestoreJobDeps, run: RestoreJobRun, log: (line: string) => void,
): Promise<RunResult> {
  // The run begins first, as it does without a hold: the group layer writes steps before the job does.
  run.begin();
  let gone = false;
  let jobResult: RunResult | null = null;
  const record: HoldRecord = {
    step: (level, code, itemName, data, detail) => {
      if (code === 'container_gone' && itemName === hold.name) gone = true;
      deps.runs.addStep(runId, { itemName, level, code, data: data ?? {}, detail: detail ?? null });
    },
    phase: (phase) => {
      deps.events.emit({
        type: 'run',
        run: {
          id: runId, itemName: null, itemIndex: 1, itemCount: 1, percent: null, waiting: deps.waiting?.() ?? 0,
          restore: { itemName: request.itemName, targetName: deps.targets.get(request.targetId)?.name ?? '', doneBytes: 0, totalBytes: 0 },
          ...(phase === null ? {} : { phase }),
        },
      });
    },
  };
  const end = await runGroup(docker, runId, 'restore', holdMembers(deps, docker, hold, log), {
    check: async () => true,
    work: async () => {
      jobResult = await restoreJob(jobDeps, request, signal, run);
    },
  }, record, signal, stopSignal);
  if (jobResult !== null) return jobResult;
  if (end === 'cancelled' || end === 'interrupted') {
    // Aborted before the job began (during the stop): the step of the abort is the job's, so it is written here.
    deps.runs.addStep(runId, { itemName: request.itemName, level: 'warning', code: end, data: {}, detail: null });
    return end;
  }
  if (gone) {
    log(`Zurückholen ${runId}: der Container ${hold.name} ist weg, die Dateien gehen ohne Anhalten zurück`);
    return restoreJob(jobDeps, request, signal, run);
  }
  return 'error';
}

// ---------------------------------------------------------------------------------------------------------------------
// The whole container (Design 10 „Ganzer Container", Ablauf 1 bis 6; P50, P52, P54, P56, P59).

const LEVEL_RANK: Readonly<Record<StepLevel, number>> = { info: 0, warning: 1, error: 2 };

/** A run that ends before the group layer: how it ends. */
class Ended {
  readonly result: RunResult;

  constructor(result: RunResult) {
    this.result = result;
  }
}

/**
 * The whole restore of one container as a run. Before anything is stopped, renamed or deleted: the target (as
 * restoreJob checks it), an open journal, the places against what the dialog showed (placesOfWhole), the space for
 * `noCopy`, the template read into memory, Docker and the container. Then the group is stopped (runGroup), the core
 * works while it is down, and the group is started again; `lost` keeps the container and its dependents off.
 */
class WholeRun {
  private readonly deps: RestoreRunDeps | QueuedRestoreDeps;
  private readonly runId: string;
  private readonly request: WholeRunRequest;
  private readonly signal: AbortSignal;
  private readonly stopSignal: AbortSignal;
  private readonly log: (line: string) => void;
  private readonly limits: Limits;
  private readonly now: () => Date;
  /** The worst level of any step of this run. */
  private worst: StepLevel = 'info';
  private targetName = '';
  private lastProgressAt: number | null = null;
  /** The core told template_written (M2 of the review: whole_restore_container_gone says whether the template is back). */
  private templateWritten = false;
  /**
   * M4 of the review: applyWhole threw (not WholeRefused) and this run's journal is still open, or cannot be read: the
   * container and its dependents stay off as after `lost`, and the journal stays for the next start of the app.
   */
  private journalLeft = false;

  constructor(
    deps: RestoreRunDeps | QueuedRestoreDeps, runId: string, request: WholeRunRequest, signal: AbortSignal, stopSignal: AbortSignal,
    log: (line: string) => void,
  ) {
    this.deps = deps;
    this.runId = runId;
    this.request = request;
    this.signal = signal;
    this.stopSignal = stopSignal;
    this.log = log;
    this.limits = deps.limits ?? LIMITS;
    this.now = deps.now ?? (() => new Date());
  }

  async go(): Promise<RunResult> {
    this.deps.runs.begin(this.runId, { itemCount: 1, areas: ['docker'] });
    this.deps.events.emit({ type: 'changed', what: 'runs' });
    try {
      return await this.inside();
    } catch (err) {
      if (err instanceof Ended) return err.result;
      throw err;
    }
  }

  private async inside(): Promise<RunResult> {
    const { request, deps } = this;
    const { whole, docker, restic } = deps;
    const onlyTemplate = request.only === 'template';
    if (whole === undefined || docker === undefined || restic === undefined || (!onlyTemplate && request.paths.length === 0)) {
      this.log(`Ganzer Container ${this.runId}: nicht eingerichtet`);
      return this.notStarted();
    }
    // (1) The target, as restoreJob checks it, before anything else.
    const target = deps.targets.get(request.targetId);
    if (target === null) {
      // Removed since the check of the dialog.
      this.step('error', 'whole_restore_changed', {});
      return 'error';
    }
    this.targetName = target.name;
    this.announce({ percent: null, doneBytes: 0, totalBytes: 0 }, true);
    await this.checkTarget(target);
    // „Nur Docker“: no path is touched, so neither a journal nor a place nor the group matters.
    if (onlyTemplate) return this.templateOnly(whole, docker, target);
    // Another whole restore not finished (its journal is open): the core would touch nothing; nothing is stopped. A
    // `lost` journal whose kept-off containers have left the crash list is only a close that failed before: closed here.
    if (!this.journalClear(whole, docker)) {
      this.step('error', 'whole_restore_changed', { open: 1 });
      return 'error';
    }
    // (2) The places again, against what the dialog showed.
    const places = await this.checkPlaces(whole, target.kind);
    const repo = deps.targetService.access(target);
    let noCopy = request.noCopy;
    if (noCopy) {
      const space = await this.stillShort(restic, repo, places, docker);
      if (space === 'missing_short') {
        // M7 of the review of task 15: a path missing today is short of space; no deletion is known to free room for it.
        this.log(`Ganzer Container ${this.runId}: ohne Sicherheitskopie nicht möglich, ein fehlender Pfad hat zu wenig Platz`);
        this.step('error', 'whole_restore_changed', {});
        return 'error';
      }
      if (space !== 'short') {
        this.step('info', 'whole_restore_kept_copy', space === 'unknown' ? { unknown: 1 } : {});
        noCopy = false;
      }
    }
    // (3) The template of the state, into the run's memory, before the stop.
    const { template, mounted } = await this.template(whole, docker, repo, target.kind);
    this.stopIfAborted();
    // (4) Docker: the container and its group.
    const member = await this.container(docker, whole, places);
    const before = new Set(this.rowsOf(whole));
    const work = { restic, repo, whole, places, noCopy, template, mounted, kind: target.kind };
    let outcome: WholeOutcome | null;
    let end: Awaited<ReturnType<typeof runGroup>> | 'gone';
    if (member === 'gone') {
      outcome = await this.apply(work);
      // M6: without a container there is no crash-list entry to wait for; the journal of a `lost` is closed at once.
      if (outcome.kind === 'lost') this.closeJournal(whole);
      end = 'gone';
    } else {
      ({ outcome, end } = await this.inGroup(docker, whole, member, work));
      if (outcome === null && end === 'gone') {
        await this.stillFree(docker, whole, places);
        outcome = await this.apply(work);
        if (outcome.kind === 'lost') this.closeJournal(whole);
      }
    }
    // (5) After the start: the size of every row this run set aside (P54).
    await this.measure(whole, docker, before);
    // (6) The end.
    return this.resultOf(outcome, end);
  }

  /**
   * „Nur Docker“ (21.12.2026): the template of the state where the container has none; a template that is there stays
   * as it is, byte for byte. Docker is only asked whether it still has the container (then nothing more is to do), and
   * when it has not, the last step says to install it again in Unraid; Docker not answering changes nothing. The state
   * is read only with the templates mounted. Ends `warning` when nothing could be written.
   */
  private async templateOnly(whole: WholeRunDeps, docker: DockerRunDeps, target: Target): Promise<RunResult> {
    const item = whole.items.get(this.request.itemId);
    if (item === null) {
      // The entry was removed since the order (P45: only a container with an entry).
      this.step('error', 'whole_restore_changed', {});
      return 'error';
    }
    const repo = this.deps.targetService.access(target);
    const { template, mounted } = await this.template(whole, docker, repo, target.kind);
    this.stopIfAborted();
    if (!mounted) {
      this.step('warning', 'template_not_mounted', {});
      return 'warning';
    }
    if (template === null) {
      this.step('warning', 'template_not_in_state', {});
      return 'warning';
    }
    const put = await putTemplateAlone({
      templatesDir: whole.templatesDir, limits: this.limits, log: this.log,
      record: (level, code, data) => this.step(level, code, flat(data)),
      ...(whole.disk === undefined ? {} : { disk: whole.disk }),
    }, this.request.itemName, template);
    if (put === 'failed') return 'warning';
    if (put === 'kept') this.step('info', 'template_kept', {});
    let gone = false;
    try {
      const listing = await docker.engine.list(this.signal);
      gone = !listing.some((one) => one.name === item.ref && one.state !== 'removing');
    } catch {
      // Docker does not say: the template is back, and the step about Unraid is left out.
    }
    this.stopIfAborted();
    if (gone) this.step('info', 'template_install_next', {});
    return 'ok';
  }

  /** Steps of the abort, and the result of an outcome and the group's end. */
  private resultOf(outcome: WholeOutcome | null, end: Awaited<ReturnType<typeof runGroup>> | 'gone'): RunResult {
    if (outcome === null) {
      if (end === 'cancelled' || end === 'interrupted') return this.abortedNow();
      // Refused, not reachable, not stopped: the group layer wrote why; nothing was touched.
      return 'error';
    }
    if (outcome.kind === 'done') {
      if (end === 'gone') this.step('info', 'whole_restore_container_gone', this.templateWritten ? { template: 1 } : {});
      return this.worst === 'error' ? 'error' : this.worst === 'warning' ? 'warning' : 'ok';
    }
    if (this.signal.aborted || this.stopSignal.aborted) {
      const aborted = this.abortedNow();
      return outcome.kind === 'lost' ? 'error' : aborted;
    }
    return 'error';
  }

  /**
   * True when no journal is open, or when the open one is a `lost` journal whose container and dependents are no longer
   * on the crash list (M5 of the review: the retry of the close after `lost`, which failed before; closed here). False:
   * another whole restore is not finished (or its state cannot be told); the next start of the app cleans it up.
   */
  private journalClear(whole: WholeRunDeps, docker: DockerRunDeps): boolean {
    try {
      if (whole.settings.get(WHOLE_JOURNAL_KEY) === null) return true;
      const journal = readJournal(whole.settings);
      if (journal?.lost === true) {
        const ids = new Set([journal.itemId, ...dependentsOf(journal.itemId, whole.containers)]);
        if (!docker.stoppedUnits.list().some((unit) => unit.itemId !== null && ids.has(unit.itemId))) {
          closeJournal(whole.settings);
          this.log(`Ganzer Container ${this.runId}: das Journal eines früheren Zurückspielens mit verlorenen Daten geschlossen`);
          return true;
        }
      }
      this.log(`Ganzer Container ${this.runId}: ein anderes Zurückspielen ist nicht abgeschlossen`);
    } catch (err) {
      this.log(`Ganzer Container ${this.runId}: Journal nicht geprüft (${errorName(err)})`);
    }
    return false;
  }

  /**
   * whole_restore_failed for a run that touched nothing (not wired, a throw of the group layer before the work), with
   * phase start (M8 of the final review): the restore did not begin. Each caller has written its log line before.
   */
  private notStarted(): RunResult {
    this.step('error', 'whole_restore_failed', { path: this.request.paths[0]?.path ?? '', phase: 'start' });
    return 'error';
  }

  /** As restoreJob's checkTarget; returns when the target answered, else ends the run. */
  private async checkTarget(target: Target): Promise<void> {
    let health: { reachable: boolean; problem?: string; timedOutAfterMs?: number };
    try {
      health = await this.deps.targetService.check(target.id, this.signal, { limit: 'runCheck' });
    } catch {
      health = { reachable: false };
    }
    this.stopIfAborted();
    if (health.reachable) return;
    const named = { targetName: target.name, targetKind: target.kind };
    if (health.problem === 'host_key_changed') this.step('error', 'host_key_changed', named);
    else if (health.problem === 'signin_expired') this.step('error', 'signin_expired', named);
    else if (health.problem === 'client_refused' && target.kind === 'gdrive') this.step('error', 'gdrive_access_refused', named);
    else if (health.timedOutAfterMs !== undefined) {
      const seconds = Math.round(health.timedOutAfterMs / 1000);
      this.log(`Zeitgrenze: Prüfung des Ziels nach ${seconds} s aufgegeben`);
      this.step('error', 'target_unreachable', { ...named, reason: 'timed_out', limitSeconds: seconds });
    } else this.step('error', 'target_unreachable', named);
    throw new Ended('error');
  }

  /** placesOfWhole anew; every path with the `now` the dialog showed, else whole_restore_changed and the end. */
  private async checkPlaces(whole: WholeRunDeps, kind: TargetKind): Promise<WholePlace[]> {
    let places: WholePlace[];
    try {
      places = await placesOfWhole({
        dataRoot: whole.dataRoot, marked: whole.marked, signal: limitSignal(this.limits.of('folderCheck', kind), this.signal),
        ...(whole.statfs === undefined ? {} : { statfs: whole.statfs }),
      }, this.request.paths);
    } catch (err) {
      this.stopIfAborted();
      // A place that is refused now (a link, a marker) or did not answer in time: not what the dialog showed.
      if (err instanceof TimeLimitError) this.log(`Zeitgrenze: Prüfung der Pfade eines ganzen Containers nach ${Math.round(err.limitMs / 1000)} s aufgegeben`);
      else if (!(err instanceof WholeRefused)) this.log(`Ganzer Container ${this.runId}: Pfade nicht geprüft (${errorName(err)})`);
      this.step('error', 'whole_restore_changed', {});
      throw new Ended('error');
    }
    const shown = new Map(this.request.expect.map((one) => [path.resolve(one.path), one.now]));
    const same = shown.size === places.length && this.request.expect.length === places.length
      && places.every((place) => shown.get(path.resolve(place.path)) === place.now);
    if (!same) {
      this.step('error', 'whole_restore_changed', {});
      throw new Ended('error');
    }
    return places;
  }

  /**
   * P52: `noCopy` holds only while a path that is there today is still short of space for its state; its size from the
   * state (walkTree, at most wholeSizeMs). 'short': `noCopy` holds. Else a copy is kept: 'enough' everywhere, or
   * 'unknown' when a size or the free space could not be told (M1 of the review: its own sentence). 'missing_short' (M7
   * of the review of task 15): a path that is missing today is short of space; no deletion is known to free room for
   * it, so the run must not go on without a copy (it would delete the old data and then fail for space).
   */
  private async stillShort(
    restic: NonNullable<QueuedRestoreDeps['restic']>, repo: RepoAccess, places: readonly WholePlace[], docker: DockerRunDeps,
  ): Promise<'short' | 'enough' | 'unknown' | 'missing_short'> {
    const limitMs = (docker.limits ?? this.limits.docker).wholeSizeMs;
    let unknown = false;
    let shortThere = false;
    for (const place of places) {
      const size = await this.sizeInState(restic, repo, place, limitMs);
      this.stopIfAborted();
      const space = spaceOf(size, place.freeBytes);
      if (place.now === 'missing') {
        if (space === 'short') return 'missing_short';
        continue;
      }
      if (space === 'short') shortThere = true;
      if (space === 'unknown') unknown = true;
    }
    return shortThere ? 'short' : unknown ? 'unknown' : 'enough';
  }

  /** The sum of the file sizes of `place` in the state; null when it cannot be had in time. restic's text goes nowhere. */
  private async sizeInState(
    restic: NonNullable<QueuedRestoreDeps['restic']>, repo: RepoAccess, place: WholePlace, limitMs: number,
  ): Promise<number | null> {
    const walkSignal = limitSignal(limitMs, this.signal);
    try {
      if (place.type === 'file') {
        const listing = await untilAborted(
          restic.listDir(repo, this.request.stateId, treePathOf(path.dirname(place.path)), BROWSE_ENTRIES_MAX, walkSignal), walkSignal,
        );
        const entry = listing.entries.find((one) => one.name === path.basename(place.path));
        return entry?.type === 'file' && entry.size !== null ? entry.size : null;
      }
      let total = 0;
      await untilAborted(restic.walkTree(repo, this.request.stateId, treePathOf(place.path), (entry) => {
        if (entry.type === 'file' && entry.size !== null) total += entry.size;
        return true;
      }, walkSignal), walkSignal);
      return Number.isSafeInteger(total) ? total : null;
    } catch {
      return null;
    }
  }

  /**
   * The Unraid template of the state (`<metaRoot>/container/<Name>/unraid-vorlage.xml`), read with `dump` into memory,
   * at most CONTAINER_META_MAX_BYTES; null without it. Only with the templates mounted (P55). Its content goes only to
   * the core, which writes the file.
   */
  private async template(
    whole: WholeRunDeps, docker: DockerRunDeps, repo: RepoAccess, kind: TargetKind,
  ): Promise<{ template: Buffer | null; mounted: boolean }> {
    let mounted = false;
    try {
      const stats = await fileCall(() => fsp.stat(whole.templatesDir), limitSignal(this.limits.fileAccessMs, this.signal), { refuse: false });
      mounted = stats.isDirectory();
    } catch {
      this.stopIfAborted();
    }
    if (!mounted) return { template: null, mounted };
    const file = path.join(docker.metaRoot, 'container', this.request.itemName, TEMPLATE_FILE);
    const dumpSignal = limitSignal(this.limits.of('listDir', kind), this.signal);
    let call: DumpCall;
    try {
      call = whole.restic.dump(repo, this.request.stateId, treePathOf(file), this.limits.downloadSilenceMs, dumpSignal);
    } catch {
      return { template: null, mounted };
    }
    const template = await readAtMost(call, CONTAINER_META_MAX_BYTES);
    this.stopIfAborted();
    return { template, mounted };
  }

  /**
   * The container in Docker: 'gone' when Docker lists none of its name; else its member of the group. Docker not
   * reachable: docker_unreachable, the end. Another container whose bind source is a place or lies inside one, on any
   * way to the share, would lose its data under its feet (containersAtPlaces carries the rule): one outside the group in
   * any state, off too; a member of the group only when the container itself is not live as the group layer counts it
   * (running, restarting, or off and on the crash list; then the group is not stopped, I2 of the review) and the member
   * runs, restarts or is paused. Then whole_restore_changed, the end (rulings on the reviews of tasks 7 and 14; the
   * check refuses the same, so reaching the run means something changed). A source that holds the place (a file
   * manager with /mnt/user) does not refuse. The planned group is read in every case.
   */
  private async container(docker: DockerRunDeps, whole: WholeRunDeps, places: readonly WholePlace[]): Promise<GroupMember | 'gone'> {
    const item = whole.items.get(this.request.itemId);
    if (item === null) {
      // The entry was removed since the check (P45: only a container with an entry).
      this.step('error', 'whole_restore_changed', {});
      throw new Ended('error');
    }
    let access: string;
    let listing: Awaited<ReturnType<DockerRunDeps['engine']['list']>>;
    try {
      access = (await docker.engine.access(this.signal)).state;
      this.stopIfAborted();
      if (access !== 'ok') throw new Ended(this.unreachable(access));
      listing = await docker.engine.list(this.signal);
    } catch (err) {
      if (err instanceof Ended) throw err;
      this.stopIfAborted();
      throw new Ended(this.unreachable(accessStateOfError(err)));
    }
    const found = listing.find((one) => one.name === item.ref && one.state !== 'removing');
    const live = found !== undefined && wasLive(found, item.id, this.crashList(docker));
    this.refuseUsers(listing, whole, places, item, live);
    if (found === undefined) return 'gone';
    return { itemId: item.id, name: item.ref, stopWaitSeconds: STOP_WAIT_DEFAULT_S, worked: true, needsStop: true };
  }

  /** containersAtPlaces for the container `item` (with the names of its planned group): anyone named → whole_restore_changed, the end. */
  private refuseUsers(
    listing: Awaited<ReturnType<DockerRunDeps['engine']['list']>>, whole: WholeRunDeps, places: readonly WholePlace[],
    item: { id: string; ref: string }, live: boolean,
  ): void {
    const group = new Set([item.ref]);
    const [plan] = planGroups([item.id], whole.containers, rankOf(whole.containers), this.log);
    for (const id of plan?.ids ?? [item.id]) {
      const name = whole.items.get(id)?.ref;
      if (name !== undefined) group.add(name);
    }
    const users = containersAtPlaces(listing, places.map((place) => place.path), whole.dataRoot, { name: item.ref, live, group });
    if (users.length > 0) {
      this.log(`Ganzer Container ${this.runId}: ein Container außerhalb der Gruppe, oder einer der Gruppe, der nicht mit angehalten wird, nutzt einen der Pfade`);
      this.step('error', 'whole_restore_changed', {});
      throw new Ended('error');
    }
  }

  /**
   * M2 of the final review: the container went away between this run's list and the group layer's, so its group was
   * not stopped. Docker's list is asked again and the guard runs as for a container that is not live (a running member
   * of its group at a place counts too). Anyone named: whole_restore_changed, the end, nothing touched. Docker not
   * answering: docker_unreachable, the end.
   */
  private async stillFree(docker: DockerRunDeps, whole: WholeRunDeps, places: readonly WholePlace[]): Promise<void> {
    const item = whole.items.get(this.request.itemId);
    if (item === null) {
      this.step('error', 'whole_restore_changed', {});
      throw new Ended('error');
    }
    let listing: Awaited<ReturnType<DockerRunDeps['engine']['list']>>;
    try {
      listing = await docker.engine.list(this.signal);
    } catch (err) {
      this.stopIfAborted();
      throw new Ended(this.unreachable(accessStateOfError(err)));
    }
    this.refuseUsers(listing, whole, places, item, false);
  }

  /** The crash list for wasLive (place-users.ts, shared with the check of the dialog); null when it cannot be read. */
  private crashList(docker: DockerRunDeps): ReturnType<DockerRunDeps['stoppedUnits']['list']> | null {
    try {
      return docker.stoppedUnits.list();
    } catch (err) {
      this.log(`Ganzer Container ${this.runId}: Absturzliste nicht gelesen (${errorName(err)})`);
      return null;
    }
  }

  private unreachable(access: string): RunResult {
    this.step('error', 'docker_unreachable', { access });
    return 'error';
  }

  /**
   * The group of the container (planGroups, membersOf), stopped by runGroup; the core works while it is down. `lost`:
   * held.keepOff for the container and every one that needs it, directly or not, and whole_restore_left_off.
   */
  private async inGroup(
    docker: DockerRunDeps, whole: WholeRunDeps, member: GroupMember, work: WorkInput,
  ): Promise<{ outcome: WholeOutcome | null; end: Awaited<ReturnType<typeof runGroup>> | 'gone' }> {
    const [plan] = planGroups([member.itemId], whole.containers, rankOf(whole.containers), this.log);
    const members = plan === undefined ? [] : membersOf(plan, { items: whole.items, containers: whole.containers });
    let outcome: WholeOutcome | null = null;
    let gone = false;
    let told = 0;
    let keptOff: string[] = [];
    const record: HoldRecord = {
      step: (level, code, itemName, data, detail) => {
        if (code === 'container_gone' && itemName === member.name) gone = true;
        told++;
        this.write(itemName, level, code, data ?? {}, detail ?? null);
      },
      phase: (phase) => this.emit({ percent: null, doneBytes: 0, totalBytes: 0 }, phase),
    };
    let end: Awaited<ReturnType<typeof runGroup>>;
    try {
      end = await runGroup(docker, this.runId, 'restore', members, {
        check: async () => true,
        work: async (_worked, held: GroupHeld) => {
          outcome = await this.apply(work);
          if (outcome.kind === 'lost' || this.journalLeft) keptOff = await this.keepOff(docker, whole, held, member, members);
        },
      }, record, this.signal, this.stopSignal);
    } catch (err) {
      // Thrown by the store before anything was stopped, or after the start: logged, and the end says error.
      this.log(`Ganzer Container ${this.runId}: Gruppe unerwartet beendet (${errorName(err)})`);
      if (outcome === null) this.notStarted();
      return { outcome: outcome ?? { kind: 'undone' }, end: 'not_worked' };
    }
    // M6: with `lost` the core leaves its journal open (`lost: true`). It is closed here, after runGroup returned, once the
    // kept-off entries have left the crash list. When an entry is still listed, or runGroup threw (the catch above), it
    // stays open on purpose: the next start of the app keeps the container off and closes it. A journal this run left
    // after a throw of the core (M4) is never closed here: the next start undoes it.
    const answered = outcome as WholeOutcome | null;
    if (answered?.kind === 'lost' && !this.journalLeft && this.stillListed(docker, keptOff)) this.closeJournal(whole);
    if (outcome === null && gone && end === 'not_worked') {
      // Removed between the list of this run and the group's: back without a stop, as when it was gone before.
      this.log(`Ganzer Container ${this.runId}: der Container ist weg, die Daten gehen ohne Anhalten zurück`);
      return { outcome: null, end: 'gone' };
    }
    if (outcome === null && end === 'not_worked' && told === 0) {
      // Not worked without a step of the group layer: the container is this app itself, which the check refuses; reaching
      // the run means the check was passed by (M7 of the review). Nothing was touched.
      this.log(`Ganzer Container ${this.runId}: die Gruppe wurde nicht angehalten`);
      this.step('error', 'whole_restore_changed', {});
    }
    return { outcome, end };
  }

  /**
   * P52, P59: the container and every one that needs it, directly or not, stay off: keepOff for all of them, and the
   * step names those that are off now (one that runs, because the container was off and nothing was stopped, is not
   * named; a list that cannot be read names all). Never throws: the container itself is kept off first (I1 of the
   * review); when its dependents cannot be read, every member of the planned group stays off.
   */
  private async keepOff(
    docker: DockerRunDeps, whole: WholeRunDeps, held: GroupHeld, member: GroupMember, members: readonly GroupMember[],
  ): Promise<string[]> {
    held.keepOff([member.itemId]);
    let ids: string[];
    try {
      ids = [member.itemId, ...dependentsOf(member.itemId, whole.containers)];
    } catch (err) {
      this.log(`Ganzer Container ${this.runId}: abhängige Container nicht gelesen (${errorName(err)}); die ganze Gruppe bleibt aus`);
      ids = [...new Set([member.itemId, ...members.map((one) => one.itemId)])];
    }
    held.keepOff(ids);
    const known = new Map(members.map((one) => [one.itemId, one.name]));
    known.set(member.itemId, member.name);
    const named = ids.flatMap((id) => {
      let name = known.get(id);
      try {
        name ??= whole.items.get(id)?.ref;
      } catch {
        // Its name cannot be read; it stays off all the same.
      }
      return name === undefined ? [] : [{ id, name }];
    });
    let names = named.map((one) => one.name);
    try {
      const listing = await docker.engine.list();
      const live = new Set(listing.filter((one) => one.state === 'running' || one.state === 'restarting').map((one) => one.name));
      const there = new Set(listing.map((one) => one.name));
      names = named.filter((one) => one.id === member.itemId || (there.has(one.name) && !live.has(one.name))).map((one) => one.name);
    } catch (err) {
      this.log(`Ganzer Container ${this.runId}: Liste von Docker nicht gelesen (${errorName(err)}); alle genannt`);
    }
    this.step('error', 'whole_restore_left_off', { names: names.join(', ') });
    return ids;
  }

  /**
   * A kept-off entry that could not leave the crash list would be started by the next start of the app: one more try to
   * remove the entries of them (whatever run wrote them, M3 of the review), then a line that names those left. True
   * when none is left (the journal of the `lost` may be closed); false keeps it open, so that the next start keeps the
   * entry off.
   */
  private stillListed(docker: DockerRunDeps, keptOff: readonly string[]): boolean {
    if (keptOff.length === 0) return true;
    const wanted = new Set(keptOff);
    try {
      const order = (itemId: string | null): number => keptOff.indexOf(itemId ?? '');
      const left = docker.stoppedUnits.list()
        .filter((unit) => unit.itemId !== null && wanted.has(unit.itemId))
        .sort((a, b) => order(a.itemId) - order(b.itemId));
      if (left.length === 0) return true;
      const stuck: string[] = [];
      for (const unit of left) {
        try {
          docker.stoppedUnits.remove('container', unit.unitId);
        } catch {
          stuck.push(unit.name);
        }
      }
      if (stuck.length === 0) return true;
      this.log(`Ganzer Container ${this.runId}: ${stuck.join(', ')} bleiben auf der Absturzliste; das Journal bleibt offen, damit der nächste Start der App sie aus lässt`);
      return false;
    } catch (err) {
      this.log(`Ganzer Container ${this.runId}: Absturzliste nicht gelesen (${errorName(err)}); das Journal bleibt offen`);
      return false;
    }
  }

  /** M6: the last word after `lost`. A failure leaves it open: the next start keeps the entry off and closes it. */
  private closeJournal(whole: WholeRunDeps): void {
    try {
      closeJournal(whole.settings);
    } catch (err) {
      this.log(`Ganzer Container ${this.runId}: Journal nicht geschlossen (${errorName(err)})`);
    }
  }

  /** The core. A refusal before it writes anything (WholeRefused, never expected after placesOfWhole) counts as undone. */
  private async apply(work: WorkInput): Promise<WholeOutcome> {
    const { whole } = work;
    let told = false;
    try {
      const outcome = await applyWhole({
        restic: work.restic, repo: work.repo, settings: whole.settings, containers: whole.containers, dataRoot: whole.dataRoot,
        marked: whole.marked, templatesDir: whole.templatesDir, limits: this.limits, log: this.log, now: this.now,
        record: (level, code, data) => {
          if (level === 'error') told = true;
          if (code === 'template_written') this.templateWritten = true;
          this.step(level, code, flat(data));
        },
        onProgress: (p) => this.progressed(p),
        ...(whole.disk === undefined ? {} : { disk: whole.disk }),
      }, {
        runId: this.runId, itemId: this.request.itemId, name: this.request.itemName, stateId: this.request.stateId,
        places: work.places, noCopy: work.noCopy, template: work.template, templatesMounted: work.mounted, targetKind: work.kind,
      }, this.signal);
      // Undone without a word: the core met another open journal and touched nothing (a journal of its own it could not
      // write, it tells itself as whole_restore_failed with phase start, M6 of the final review).
      if (outcome.kind === 'undone' && !told && !this.signal.aborted) this.step('error', 'whole_restore_changed', this.otherJournal(whole) ? { open: 1 } : {});
      return outcome;
    } catch (err) {
      this.log(`Ganzer Container ${this.runId}: nicht begonnen (${errorName(err)})`);
      // The core refused before any write (a place it may not touch): the check no longer holds. Nothing is kept off.
      if (err instanceof WholeRefused) {
        this.step('error', 'whole_restore_changed', {});
        return { kind: 'undone' };
      }
      this.step('error', 'whole_restore_failed', { path: this.request.paths[0]?.path ?? '', phase: 'rename' });
      // M4: by its contract the core throws only before it writes; should its journal still be open, what it did is not
      // known: the container and its dependents stay off, the journal stays for the next start of the app.
      this.journalLeft = this.ownJournalOpen(whole);
      return { kind: 'undone' };
    }
  }

  /** A journal of another run is open now (the core met it); a store that cannot be read says no. */
  private otherJournal(whole: WholeRunDeps): boolean {
    try {
      if (whole.settings.get(WHOLE_JOURNAL_KEY) === null) return false;
      return readJournal(whole.settings)?.runId !== this.runId;
    } catch {
      return false;
    }
  }

  /** This run's journal is still open; true too when the store cannot be read (the safe side: kept off). */
  private ownJournalOpen(whole: WholeRunDeps): boolean {
    try {
      if (whole.settings.get(WHOLE_JOURNAL_KEY) === null) return false;
      const journal = readJournal(whole.settings);
      const left = journal === null || journal.runId === this.runId;
      if (left) this.log(`Ganzer Container ${this.runId}: das Journal ist nach dem Fehler noch offen; der Container bleibt aus`);
      return left;
    } catch (err) {
      this.log(`Ganzer Container ${this.runId}: Journal nicht gelesen (${errorName(err)}); der Container bleibt aus`);
      return true;
    }
  }

  /** The ids of the rows of „Zur Seite gelegt" of this entry. */
  private rowsOf(whole: WholeRunDeps): string[] {
    try {
      return whole.containers.setAsideOf(this.request.itemId).map((row) => row.id);
    } catch {
      return [];
    }
  }

  /** P54: after the start, the size of every row this run added (an aside, or what was half restored). */
  private async measure(whole: WholeRunDeps, docker: DockerRunDeps, before: ReadonlySet<string>): Promise<void> {
    const limitMs = (docker.limits ?? this.limits.docker).setAsideSizeMs;
    let rows: ReturnType<ContainerStore['setAsideOf']>;
    try {
      rows = whole.containers.setAsideOf(this.request.itemId).filter((row) => !before.has(row.id));
    } catch (err) {
      this.log(`Ganzer Container ${this.runId}: zur Seite Gelegtes nicht gelesen (${errorName(err)})`);
      return;
    }
    for (const row of rows) {
      const size = await measureSetAside(row.path, limitMs);
      try {
        whole.containers.setAsideSize(row.id, size);
      } catch (err) {
        this.log(`Ganzer Container ${this.runId}: Größe nicht vermerkt (${errorName(err)})`);
      }
    }
  }

  /** An abort before the group: its step, and the end. */
  private stopIfAborted(): void {
    if (this.signal.aborted || this.stopSignal.aborted) throw new Ended(this.abortedNow());
  }

  private abortedNow(): 'cancelled' | 'interrupted' {
    const end = this.stopSignal.aborted || this.signal.reason === ABORT_BY_STOP ? 'interrupted' : 'cancelled';
    this.step('warning', end, {});
    return end;
  }

  private progressed(p: RestoreProgress): void {
    this.announce({ percent: p.percent, doneBytes: p.doneBytes, totalBytes: p.totalBytes }, false);
  }

  /** At most once per PROGRESS_INTERVAL_MS, unless `always`. */
  private announce(progress: { percent: number | null; doneBytes: number; totalBytes: number }, always: boolean): void {
    const at = this.now().getTime();
    if (!always && this.lastProgressAt !== null && at - this.lastProgressAt < PROGRESS_INTERVAL_MS) return;
    this.lastProgressAt = at;
    this.emit(progress, null);
  }

  /** The live view of a restore: it names the container and the target, never as a backup of a pair. Never throws. */
  private emit(progress: { percent: number | null; doneBytes: number; totalBytes: number }, phase: 'stopping' | 'starting' | 'waiting_healthy' | null): void {
    try {
      this.deps.events.emit({
        type: 'run',
        run: {
          id: this.runId, itemName: null, itemIndex: 1, itemCount: 1, percent: progress.percent, waiting: this.deps.waiting?.() ?? 0,
          restore: { itemName: this.request.itemName, targetName: this.targetName, doneBytes: progress.doneBytes, totalBytes: progress.totalBytes },
          ...(phase === null ? {} : { phase }),
        },
      });
    } catch {
      // Only the live view misses it.
    }
  }

  /** A step of the container of this run. */
  private step(level: StepLevel, code: StepCode, data: RunStep['data']): void {
    this.write(this.request.itemName, level, code, data, null);
  }

  /** Every step of the run goes here; its level counts for the end of `done`. Never throws. */
  private write(itemName: string, level: StepLevel, code: StepCode, data: RunStep['data'], detail: string | null): void {
    if (LEVEL_RANK[level] > LEVEL_RANK[this.worst]) this.worst = level;
    try {
      this.deps.runs.addStep(this.runId, { itemName, level, code, data, detail });
    } catch (err) {
      this.log(`Ganzer Container ${this.runId}: Schritt ${code} nicht geschrieben (${errorName(err)})`);
    }
  }
}

interface WorkInput {
  restic: Pick<ResticClient, 'restore'>; repo: RepoAccess; whole: WholeRunDeps; places: readonly WholePlace[];
  noCopy: boolean; template: Buffer | null; mounted: boolean; kind: TargetKind;
}

/** Every entry that needs `itemId`, directly or not (neededBy, transitively), as found. */
function dependentsOf(itemId: string, source: NeedsSource): string[] {
  const found: string[] = [];
  const seen = new Set([itemId]);
  for (let i = -1; i < found.length; i++) {
    const id = i < 0 ? itemId : found[i]!;
    for (const next of source.neededBy(id)) {
      if (seen.has(next)) continue;
      seen.add(next);
      found.push(next);
    }
  }
  return found;
}

/** The data of a step holds strings and numbers only: a list is joined with „, ". */
function flat(data: Record<string, string | number | string[]>): RunStep['data'] {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value]));
}

/** The bytes of a dump, at most `max`; null above it or when the dump fails. Never throws. */
async function readAtMost(call: DumpCall, max: number): Promise<Buffer | null> {
  const ended = call.done.then(() => true, () => false);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of call.stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > max) {
        call.stream.destroy();
        await ended;
        return null;
      }
      chunks.push(bytes);
    }
  } catch {
    await ended;
    return null;
  }
  return (await ended) ? Buffer.concat(chunks) : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// The whole VM (Etappe 5, Design 9 „Ablauf" 1 bis 3, 9, „Abbrechen und Absturz"; VD27, VD31, VD32, VD40; VP25, VP27,
// VP28, VP30). The run checks the target first (VD40), reads the paths of the state again by its id and runs the
// server's check anew (checkVmWhole); a refusal, or a check other than the dialog showed, ends it before anything is
// touched (whole_restore_changed). Another whole restore not finished (its memo open or unreadable) ends it there too,
// before the VM is shut down (vm_restore_other_open). A VM that is there today is held (holdVm, purpose 'restore'): a
// running one is shut down with its wait and then switched off hard (forceAfterWait, VD27), an off one is not touched;
// a VM that is gone is worked without a hold. While it is off: a saved memory is dropped (VD31), then the core
// (applyVmWhole) replaces the files. done: vm_restored (and vm_defined); it starts at the end only when `startAfter`
// asks for it (VP28; without the tick a VM that ran stays off, B3). untouched: vm_restore_left_untouched, the VM as
// before; a VM that did not stay off meanwhile (`started`) is let be, with vm_restore_not_off (B1). left_off:
// vm_restore_interrupted (or vm_restore_tpm_failed), the VM stays off and leaves the crash list without a start (VD32);
// once it has left the list, the memo of the core is closed. A stop of the app after the first rename ends as after a
// crash (VP25).

/** Never throws; a whole VM is a run of the area 'vms'. */
function endVmRun(deps: QueuedRestoreDeps, runId: string, result: RunResult, log: (line: string) => void): void {
  try {
    deps.runs.finish(runId, result, { newBytes: 0, itemCount: 1, areas: ['vms'] });
  } catch (err) {
    log(`Lauf ${runId} konnte nicht abgeschlossen werden: ${errorName(err)}`);
  }
  deps.events.emit({ type: 'run', run: null });
  deps.events.emit({ type: 'changed', what: 'runs' });
  deps.events.emit({ type: 'changed', what: 'overview' });
}

/** The same paths in both, each once. */
function sameSet(ours: readonly string[], shown: readonly string[]): boolean {
  return new Set(ours).size === ours.length && new Set(shown).size === shown.length && ours.length === shown.length
    && shown.every((one) => ours.includes(one));
}

/** A change of libvirt the core would begin after the app began to stop. Its message names no path. */
class VmRestoreStopping extends Error {
  constructor(op: string) {
    super(`vm restore: ${op} not begun, the app stops`);
    this.name = 'VmRestoreStopping';
  }
}

/**
 * The engine as the core of the restore gets it. The core does not look at a cancel or a stop from the swap on, so that
 * every rename ends (a half replace would be worse than a whole one); after the swap, once the app stops, it begins no
 * further work on libvirt: no leftover pool is removed, no pool is opened for the small files, nothing is defined. The
 * core then ends `left_off` with its memo, and the run leaves it as after a crash (the VM off, the memo for
 * undoInterruptedVmRestore at the next start, VP25). A file being put into a pool already open goes on; reads and the
 * removal of the core's own pools go through.
 */
function haltingAtStop(engine: VmEngine, stop: AbortSignal): VmEngine {
  const changing = <T>(op: string, call: () => Promise<T>): Promise<T> => (stop.aborted ? Promise.reject(new VmRestoreStopping(op)) : call());
  return {
    access: (signal) => engine.access(signal),
    list: (signal) => engine.list(signal),
    info: (uuid, signal) => engine.info(uuid, signal),
    state: (uuid, signal) => engine.state(uuid, signal),
    describe: (uuid, options, signal) => engine.describe(uuid, options, signal),
    snapshotNames: (uuid, signal) => engine.snapshotNames(uuid, signal),
    snapshotXml: (uuid, name, signal) => engine.snapshotXml(uuid, name, signal),
    shutdown: (uuid, signal) => changing('shutdown', () => engine.shutdown(uuid, signal)),
    destroy: (uuid, signal) => changing('destroy', () => engine.destroy(uuid, signal)),
    start: (uuid, signal) => changing('start', () => engine.start(uuid, signal)),
    define: (file, signal) => changing('define', () => engine.define(file, signal)),
    setAutostart: (uuid, on, signal) => engine.setAutostart(uuid, on, signal),
    removeManagedSave: (uuid, signal) => changing('managedsave-remove', () => engine.removeManagedSave(uuid, signal)),
    poolCreate: (dir, signal) => changing('pool-create', () => engine.poolCreate(dir, signal)),
    poolDefineBuild: (dir, signal) => changing('pool-define-build', () => engine.poolDefineBuild(dir, signal)),
    poolRemove: (pool, options, signal) => engine.poolRemove(pool, options, signal),
    removeLeftoverPools: (signal) => changing('pool-cleanup', () => engine.removeLeftoverPools(signal)),
    volList: (pool, signal) => engine.volList(pool, signal),
    volInfo: (pool, name, signal) => engine.volInfo(pool, name, signal),
    volDownload: (pool, name, toFile, signal) => engine.volDownload(pool, name, toFile, signal),
    volUpload: (pool, name, fromFile, signal) => engine.volUpload(pool, name, fromFile, signal),
    volCreate: (pool, spec, signal) => engine.volCreate(pool, spec, signal),
    volDelete: (pool, name, signal) => engine.volDelete(pool, name, signal),
  };
}

/**
 * What came of the work while the VM was off. `as_crash`: the app stops after the first rename or delete (or the core
 * threw with its memo open): the VM stays off, the memo stays for undoInterruptedVmRestore at the next start (VP25).
 */
type VmWorkEnd = VmApplyEnd | { kind: 'as_crash' };

/** The whole restore of one VM as a run (see above). */
class VmWholeRun {
  private readonly deps: RestoreRunDeps | QueuedRestoreDeps;
  private readonly runId: string;
  private readonly request: VmWholeRunRequest;
  private readonly signal: AbortSignal;
  private readonly stopSignal: AbortSignal;
  private readonly log: (line: string) => void;
  private readonly limits: Limits;
  private readonly now: () => Date;
  /** The worst level of any step of this run. */
  private worst: StepLevel = 'info';
  private targetName = '';
  private lastProgressAt: number | null = null;
  /** The core began a replace (rename) of a disk file (watchedDisk). */
  private renameTried = false;

  constructor(
    deps: RestoreRunDeps | QueuedRestoreDeps, runId: string, request: VmWholeRunRequest, signal: AbortSignal, stopSignal: AbortSignal,
    log: (line: string) => void,
  ) {
    this.deps = deps;
    this.runId = runId;
    this.request = request;
    this.signal = signal;
    this.stopSignal = stopSignal;
    this.log = log;
    this.limits = deps.limits ?? LIMITS;
    this.now = deps.now ?? (() => new Date());
  }

  async go(): Promise<RunResult> {
    this.deps.runs.begin(this.runId, { itemCount: 1, areas: ['vms'] });
    this.deps.events.emit({ type: 'changed', what: 'runs' });
    try {
      return await this.inside();
    } catch (err) {
      if (err instanceof Ended) return err.result;
      throw err;
    }
  }

  private async inside(): Promise<RunResult> {
    const { deps, request } = this;
    const vm = deps.vmWhole;
    if (vm === undefined) {
      this.log(`Ganze VM ${this.runId}: nicht eingerichtet`);
      return this.notStarted();
    }
    // (1) The target, before libvirt or the disk is asked (VD40).
    const target = deps.targets.get(request.targetId);
    if (target === null) {
      // Removed since the check of the dialog.
      this.step('error', 'whole_restore_changed', {});
      return 'error';
    }
    this.targetName = target.name;
    this.announce({ percent: null, doneBytes: 0, totalBytes: 0 }, true);
    await this.checkTarget(target);
    const repo = deps.targetService.access(target);
    // (2) The paths of the state, read again by its id; the wait and the switch of the VM from the store (its entry of
    // today, when there is one; for a removed VM the defaults).
    const statePaths = await this.statePaths(vm, repo, target.kind);
    const itemId = this.currentEntry(vm) ?? request.itemId;
    const settings = this.settingsOf(vm, itemId);
    // (3) The check anew, against what the dialog showed.
    const plan = await this.check(vm, repo, statePaths, itemId, settings.shutdownWaitSeconds);
    this.stopIfAborted();
    // (4) Another whole restore not finished (its memo open, or not readable): the end before the VM is shut down (B6).
    if (this.otherRestoreOpen(vm)) return 'error';
    // (5) The VM held (or not, when it is gone today), the work while it is off.
    const record = this.vmRecord();
    const applyDeps: VmApplyDeps = {
      ...vm.apply, engine: haltingAtStop(vm.apply.engine, this.stopSignal), restic: vm.restic, repo, targetKind: target.kind,
      checkTmpfs: vm.checkTmpfs, disk: this.watchedDisk(vm.apply.disk ?? REAL_VM_DISK),
    };
    let outcome: VmWorkEnd | null = null;
    const work = async (held: VmHeld | null, signal: AbortSignal): Promise<void> => {
      outcome = await this.work(vm, applyDeps, plan, held, record, signal);
    };
    let end: VmHoldEnd | 'gone';
    if (plan.vmToday === null) {
      // Gone today (VD33): nothing to shut down, nothing on the crash list; the core lays it anew from the state.
      await work(null, AbortSignal.any([this.signal, this.stopSignal]));
      end = 'gone';
    } else {
      const turn: VmTurn = {
        itemId, uuid: plan.uuid, name: request.itemName, waitSeconds: settings.shutdownWaitSeconds, forceOff: settings.forceOff,
        purpose: 'restore', runId: this.runId,
      };
      try {
        // VD27: after the wait it is switched off hard, whatever its switch says; never after a cancel (VP27).
        end = await holdVm(vm, turn, plan.vmToday, { forceAfterWait: true }, (held, signal) => work(held, signal), record, this.signal, this.stopSignal);
      } catch (err) {
        // The crash list could not be written before the shutdown (nothing touched), or the work threw (after the start).
        this.log(`Ganze VM ${this.runId}: Halten der VM unerwartet beendet (${errorName(err)})`);
        if (outcome === null) this.notStarted();
        end = 'not_worked';
      }
    }
    const worked = outcome as VmWorkEnd | null;
    // (6) A VM laid anew starts only when the owner asked for it (VP28); after left_off the memo is closed once the VM
    // has left the crash list.
    if (worked?.kind === 'done' && end === 'gone' && request.startAfter) await this.startDefined(vm, plan, itemId, record);
    if (worked?.kind === 'left_off') this.closeMemo(vm, plan.uuid);
    return this.resultOf(worked, end);
  }

  /**
   * While the VM is off (or gone): the saved memory dropped (VD31), the core, and the steps of its end. The start at the
   * end is the hold's: done with `startAfter` asks for it (VP28); left_off keeps the VM off (VD32). Never throws.
   */
  private async work(
    vm: VmWholeRunDeps, applyDeps: VmApplyDeps, plan: VmWholePlan, held: VmHeld | null, record: VmHoldRecord, signal: AbortSignal,
  ): Promise<VmWorkEnd> {
    if (plan.vmToday?.managedSave === true) {
      try {
        // Otherwise the VM would start with the memory of other disks.
        await vm.engine.removeManagedSave(plan.uuid, limitSignal((vm.limits ?? VM_LIMITS).virshCallMs, signal));
      } catch (err) {
        if (!signal.aborted) {
          this.log(`Ganze VM ${this.runId}: gespeicherter Arbeitsspeicher nicht verworfen (${errorName(err)})`);
          this.notStarted();
        }
        this.step('info', 'vm_restore_left_untouched', {});
        return { kind: 'untouched' };
      }
    }
    let end: VmApplyEnd;
    try {
      end = await applyVmWhole(applyDeps, plan, { runId: this.runId, record, onProgress: (p) => this.progressed(p) }, signal);
    } catch (err) {
      // Never meant to happen: the core catches its own. With its memo open what it did is not known: the VM stays off.
      this.log(`Ganze VM ${this.runId}: Zurückspielen unerwartet beendet (${errorName(err)})`);
      if (this.ownMemoOpen(vm)) {
        held?.keepOff();
        this.step('error', 'whole_restore_failed', { path: this.request.itemName, phase: 'restore' });
        return { kind: 'as_crash' };
      }
      this.notStarted();
      this.step('info', 'vm_restore_left_untouched', {});
      return { kind: 'untouched' };
    }
    if (end.kind === 'done') {
      this.step('info', 'vm_restored', { stateTime: this.request.stateTime });
      if (end.defined) this.step('info', 'vm_defined', {});
      // B3: „danach starten" decides, also for a VM that ran before: without the tick it stays off and leaves the crash
      // list unstarted (nothing is incomplete, it is whole).
      if (this.request.startAfter) held?.startAtEnd();
      else held?.keepOff();
      return end;
    }
    if (end.kind === 'untouched') {
      if (end.started === true) {
        // B1: the VM did not stay off (started, removed or changed in Unraid) before anything was replaced. It is left as
        // it is: no start, no shutdown, no destroy; its entry leaves the crash list.
        held?.keepOff();
        this.step('error', 'vm_restore_not_off', { untouched: 1 });
        return end;
      }
      // The core writes the step of a place that changed and of restic; for the rest the reason is told here.
      if (!signal.aborted && this.worst !== 'error') this.untouchedWhy(vm);
      this.step('info', 'vm_restore_left_untouched', {});
      return end;
    }
    // left_off: off the crash list without a start (VD32); restore_incomplete_at is set by the core.
    held?.keepOff();
    // B1: it did not stay off after the first change: told before what is back and what not.
    if (end.started === true) this.step('error', 'vm_restore_not_off', {});
    if (this.stopped()) {
      // The app stops after the first rename or delete: as after a crash. The memo stays for the next start, whose
      // way back (undoInterruptedVmRestore) keeps the VM off and writes vm_restore_interrupted in a run of its own.
      this.log(`Ganze VM ${this.runId}: die App stoppt; ${this.request.itemName} bleibt aus, der nächste Start meldet es`);
      return { kind: 'as_crash' };
    }
    if (end.tpmFailed) this.step('error', 'vm_restore_tpm_failed', {});
    else this.step('error', 'vm_restore_interrupted', { back: end.back.join(', '), notYet: end.notYet.join(', ') });
    return end;
  }

  /**
   * untouched without a step of the core: another restore's memo was opened meanwhile (looked at before the hold too);
   * the first replace failed with nothing changed, after everything was restored (B11: phase swap); or the core did not
   * begin (its log says why).
   */
  private untouchedWhy(vm: VmWholeRunDeps): void {
    const other = this.memoOfOther(vm);
    if (other !== null) this.step('error', 'vm_restore_other_open', other.name === null ? {} : { name: other.name });
    else if (this.renameTried) this.step('error', 'whole_restore_failed', { path: this.request.itemName, phase: 'swap' });
    else this.notStarted();
  }

  /**
   * B6: before the VM is shut down. Another whole restore's memo is open (or cannot be read): this one would be refused
   * by the core after the shutdown, so it ends here with nothing touched, naming the other VM. True when it ended.
   */
  private otherRestoreOpen(vm: VmWholeRunDeps): boolean {
    const other = this.memoOfOther(vm);
    if (other === null) return false;
    this.log(`Ganze VM ${this.runId}: ein früheres Zurückspielen ist nicht abgeschlossen; ${this.request.itemName} nicht angefasst`);
    this.step('error', 'vm_restore_other_open', other.name === null ? {} : { name: other.name });
    return true;
  }

  /**
   * The memo of another run, when one is open: `name` its VM (the name the app wrote, never a browser's), null when it
   * cannot be read (an unreadable memo counts as open). Null when none is open, or it is this run's own.
   */
  private memoOfOther(vm: VmWholeRunDeps): { name: string | null } | null {
    try {
      if (vm.apply.settings.get(VM_RESTORE_SETTING) === null) return null;
      const memo = readVmRestoreMemo(vm.apply.settings);
      if (memo === null) return { name: null };
      if (memo.runId === this.runId) return null;
      return { name: memo.name.trim() === '' ? null : memo.name };
    } catch (err) {
      this.log(`Ganze VM ${this.runId}: Merkblatt nicht gelesen (${errorName(err)})`);
      return { name: null };
    }
  }

  /**
   * The disk of the core, which notes that a replace (rename) was begun: an untouched end after it failed at the first
   * replace (B11), not before the work. Every call goes to `disk` at the time of the call.
   */
  private watchedDisk(disk: VmRestoreDisk): VmRestoreDisk {
    return {
      lstat: (p) => disk.lstat(p),
      rename: (from, to) => {
        this.renameTried = true;
        return disk.rename(from, to);
      },
      rm: (p) => disk.rm(p),
      mkdir: (p, mode) => disk.mkdir(p, mode),
      rmdir: (p) => disk.rmdir(p),
      readdir: (p) => disk.readdir(p),
    };
  }

  /** This run's memo is still open; true too when it cannot be read (the safe side: the VM stays off). */
  private ownMemoOpen(vm: VmWholeRunDeps): boolean {
    try {
      if (vm.apply.settings.get(VM_RESTORE_SETTING) === null) return false;
      const memo = readVmRestoreMemo(vm.apply.settings);
      return memo === null || memo.runId === this.runId;
    } catch {
      return true;
    }
  }

  /**
   * After left_off, once the VM has left the crash list: the memo of the core is closed (else every further restore is
   * refused until the next start). An entry still listed (keepOff could not remove it) is removed once more; when that
   * fails too, the memo stays open, so that the next start keeps the VM off (VP25).
   */
  private closeMemo(vm: VmWholeRunDeps, uuid: string): void {
    try {
      if (vm.stoppedUnits.has('vm', uuid)) vm.stoppedUnits.remove('vm', uuid);
    } catch (err) {
      this.log(`Ganze VM ${this.runId}: ${this.request.itemName} bleibt auf der Absturzliste (${errorName(err)}); das Merkblatt bleibt offen, damit der nächste Start der App sie aus lässt`);
      return;
    }
    try {
      if (readVmRestoreMemo(vm.apply.settings)?.runId !== this.runId) return;
      closeVmRestoreMemo(vm.apply.settings);
    } catch (err) {
      this.log(`Ganze VM ${this.runId}: Merkblatt nicht geschlossen (${errorName(err)})`);
    }
  }

  /** A VM gone today and laid anew from the state, started when the owner asked for it (VP28), under the VM's lock. */
  private async startDefined(vm: VmWholeRunDeps, plan: VmWholePlan, itemId: string, record: VmHoldRecord): Promise<void> {
    try {
      await withUnitLock(['vm:' + plan.uuid], [], () => startVm(vm, { itemId, uuid: plan.uuid, name: this.request.itemName }, record, this.stopSignal));
    } catch (err) {
      this.log(`Ganze VM ${this.runId}: Start nach dem Anlegen unerwartet beendet (${errorName(err)})`);
    }
  }

  /** The end of the run: the step of an abort, and the result. */
  private resultOf(outcome: VmWorkEnd | null, end: VmHoldEnd | 'gone'): RunResult {
    const aborted = this.signal.aborted || this.stopSignal.aborted;
    if (outcome === null) {
      // Not worked: the hold wrote why (or it was cancelled before the work).
      return end === 'cancelled' || end === 'interrupted' ? this.abortedNow() : 'error';
    }
    if (outcome.kind === 'done') {
      // A cancel from the swap on waited for the end (Design 9): the VM is whole.
      return this.worst === 'error' ? 'error' : this.worst === 'warning' ? 'warning' : 'ok';
    }
    if (outcome.kind === 'untouched') return aborted ? this.abortedNow() : 'error';
    if (aborted) this.abortedNow();
    return 'error';
  }

  /** As restoreJob's checkTarget; returns when the target answered, else ends the run. */
  private async checkTarget(target: Target): Promise<void> {
    let health: { reachable: boolean; problem?: string; timedOutAfterMs?: number };
    try {
      health = await this.deps.targetService.check(target.id, this.signal, { limit: 'runCheck' });
    } catch {
      health = { reachable: false };
    }
    this.stopIfAborted();
    if (health.reachable) return;
    const named = { targetName: target.name, targetKind: target.kind };
    if (health.problem === 'host_key_changed') this.step('error', 'host_key_changed', named);
    else if (health.problem === 'signin_expired') this.step('error', 'signin_expired', named);
    else if (health.problem === 'client_refused' && target.kind === 'gdrive') this.step('error', 'gdrive_access_refused', named);
    else if (health.timedOutAfterMs !== undefined) {
      const seconds = Math.round(health.timedOutAfterMs / 1000);
      this.log(`Zeitgrenze: Prüfung des Ziels nach ${seconds} s aufgegeben`);
      this.step('error', 'target_unreachable', { ...named, reason: 'timed_out', limitSeconds: seconds });
    } else this.step('error', 'target_unreachable', named);
    throw new Ended('error');
  }

  /** The paths of the state (its SnapshotInfo), read by its id among the states of the entry; restic's text goes nowhere. */
  private async statePaths(vm: VmWholeRunDeps, repo: RepoAccess, kind: TargetKind): Promise<readonly string[]> {
    let states: SnapshotInfo[];
    try {
      states = await vm.restic.listStates(
        repo, [kindTagOf('vms'), `item-${this.request.itemId}`], limitSignal(this.limits.of('countStates', kind), this.signal),
      );
    } catch (err) {
      this.stopIfAborted();
      this.log(`Ganze VM ${this.runId}: Stände nicht gelesen (${errorName(err)})`);
      if (err instanceof ResticError) {
        const reason = err.kind === 'cancelled' ? 'other' : err.kind;
        this.step('error', 'restore_failed', err.limitMs === null ? { reason } : { reason, limitSeconds: Math.round(err.limitMs / 1000) });
      } else this.step('error', 'restore_failed', { reason: 'other' });
      throw new Ended('error');
    }
    const state = states.find((one) => one.id === this.request.stateId);
    if (state === undefined) {
      // Deleted since the dialog.
      this.step('error', 'whole_restore_changed', {});
      throw new Ended('error');
    }
    return state.paths;
  }

  /** The entry of the VM today (by its UUID); null without one. */
  private currentEntry(vm: VmWholeRunDeps): string | null {
    try {
      return vm.vms.byUuid(this.request.uuid)?.id ?? null;
    } catch (err) {
      this.log(`Ganze VM ${this.runId}: Eintrag nicht gelesen (${errorName(err)})`);
      return null;
    }
  }

  /** The wait and the switch of the VM; the defaults when they cannot be read. */
  private settingsOf(vm: VmWholeRunDeps, itemId: string): { shutdownWaitSeconds: number; forceOff: boolean } {
    try {
      const settings = vm.vms.settings(itemId);
      return { shutdownWaitSeconds: settings.shutdownWaitSeconds, forceOff: settings.forceOff };
    } catch (err) {
      this.log(`Ganze VM ${this.runId}: Einstellungen nicht gelesen (${errorName(err)})`);
      return { shutdownWaitSeconds: SHUTDOWN_WAIT_DEFAULT_S, forceOff: false };
    }
  }

  /**
   * checkVmWhole anew. A refusal, another VM, or a check other than the dialog showed (the VM running, off or gone; the
   * way; the set of files): whole_restore_changed, the end, nothing touched.
   */
  private async check(
    vm: VmWholeRunDeps, repo: RepoAccess, statePaths: readonly string[], itemId: string, waitSeconds: number,
  ): Promise<VmWholePlan> {
    const { request } = this;
    let answer: Awaited<ReturnType<typeof checkVmWhole>>;
    try {
      answer = await checkVmWhole({ ...vm.check, restic: vm.restic, repo }, {
        itemId, itemName: request.itemName, stateId: request.stateId, stateTime: request.stateTime, statePaths,
        shutdownWaitSeconds: waitSeconds,
      }, this.signal);
    } catch (err) {
      this.stopIfAborted();
      this.log(`Ganze VM ${this.runId}: Prüfung unerwartet beendet (${errorName(err)})`);
      throw new Ended(this.notStarted());
    }
    const { check, plan } = answer;
    if (check.refusal !== null || plan === null) {
      this.log(`Ganze VM ${this.runId}: die Prüfung lehnt jetzt ab (${check.refusal?.reason ?? 'ohne Plan'})`);
      this.step('error', 'whole_restore_changed', {});
      throw new Ended('error');
    }
    const shown = request.expect;
    const files = check.files.map((file) => file.path);
    // B9: also which files are there today (a file there now is replaced without the owner's tick otherwise) and whether
    // the description is laid anew from the state (Unraid's changes would be lost).
    const present = check.files.filter((file) => file.existsNow).map((file) => file.path);
    const same = plan.uuid === request.uuid && check.vm === shown.vm && plan.way === shown.way
      && sameSet(files, shown.files) && sameSet(present, shown.present) && check.description === shown.description;
    if (!same) {
      this.log(`Ganze VM ${this.runId}: die Prüfung ergibt nicht mehr, was der Dialog zeigte`);
      this.step('error', 'whole_restore_changed', {});
      throw new Ended('error');
    }
    return plan;
  }

  /** The record of the hold and the core: steps of this run, the phases in the live view. */
  private vmRecord(): VmHoldRecord {
    return {
      step: (level, code, itemName, data, detail) => {
        // The hold's sentence for a VM found off speaks of a backup („gesichert ohne Herunterfahren, bleibt aus"); a
        // restore says what came of the VM with vm_restored and the start.
        if (code === 'vm_was_off') return;
        this.write(itemName, level, code, data ?? {}, detail ?? null);
      },
      phase: (phase, _itemName, progress) => this.emit({ percent: null, doneBytes: 0, totalBytes: 0 }, phase, progress),
    };
  }

  /**
   * whole_restore_failed with phase start: the restore did not begin, nothing was touched. The caller logged why. Its
   * path is the VM's name (B10: nothing of the browser goes into a step).
   */
  private notStarted(): RunResult {
    this.step('error', 'whole_restore_failed', { path: this.request.itemName, phase: 'start' });
    return 'error';
  }

  /** An abort before the hold: its step, and the end. */
  private stopIfAborted(): void {
    if (this.signal.aborted || this.stopSignal.aborted) throw new Ended(this.abortedNow());
  }

  private stopped(): boolean {
    return this.stopSignal.aborted || this.signal.reason === ABORT_BY_STOP;
  }

  private abortedNow(): 'cancelled' | 'interrupted' {
    const end = this.stopped() ? 'interrupted' : 'cancelled';
    this.step('warning', end, {});
    return end;
  }

  private progressed(p: RestoreProgress): void {
    this.announce({ percent: p.percent, doneBytes: p.doneBytes, totalBytes: p.totalBytes }, false);
  }

  /** At most once per PROGRESS_INTERVAL_MS, unless `always`. */
  private announce(progress: { percent: number | null; doneBytes: number; totalBytes: number }, always: boolean): void {
    const at = this.now().getTime();
    if (!always && this.lastProgressAt !== null && at - this.lastProgressAt < PROGRESS_INTERVAL_MS) return;
    this.lastProgressAt = at;
    this.emit(progress, null);
  }

  /** The live view of a restore: it names the VM and the target, never as a backup of a pair. Never throws. */
  private emit(
    progress: { percent: number | null; doneBytes: number; totalBytes: number }, phase: 'shutting_down' | 'starting' | null,
    shutdown?: { seconds: number; waitSeconds: number },
  ): void {
    try {
      this.deps.events.emit({
        type: 'run',
        run: {
          id: this.runId, itemName: null, itemIndex: 1, itemCount: 1, percent: progress.percent, waiting: this.deps.waiting?.() ?? 0,
          restore: { itemName: this.request.itemName, targetName: this.targetName, doneBytes: progress.doneBytes, totalBytes: progress.totalBytes },
          ...(phase === null ? {} : { phase }),
          ...(phase === 'shutting_down' && shutdown !== undefined ? { shutdown } : {}),
        },
      });
    } catch {
      // Only the live view misses it.
    }
  }

  /** A step of the VM of this run. */
  private step(level: StepLevel, code: StepCode, data: RunStep['data']): void {
    this.write(this.request.itemName, level, code, data, null);
  }

  /** Every step of the run goes here; its level counts for the end of `done`. Never throws. */
  private write(itemName: string, level: StepLevel, code: StepCode, data: RunStep['data'], detail: string | null): void {
    if (LEVEL_RANK[level] > LEVEL_RANK[this.worst]) this.worst = level;
    try {
      this.deps.runs.addStep(this.runId, { itemName, level, code, data, detail });
    } catch (err) {
      this.log(`Ganze VM ${this.runId}: Schritt ${code} nicht geschrieben (${errorName(err)})`);
    }
  }
}
