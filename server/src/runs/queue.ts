import type { RunResult, RunScope, RunTrigger } from '../api-types.ts';
import { CHOICE_SETTLE_MS, LIMIT_SETTLE_MS, uploadLimitKib, YIELD_WAIT_MS } from '../limits.ts';
import type { PairKey } from '../store/pairs.ts';
import { sameChoice } from './first-upload.ts';
import { pairsOf } from './pairs.ts';
import { sameAreas } from './scope-areas.ts';
import {
  runRestore, type QueuedRestore, type QueuedRestoreDeps, type VmWholeRunDeps, type VmWholeRunRequest, type WholeRunDeps,
} from './restore-run.ts';
import {
  ABORT_BY_CHOICE, ABORT_BY_LIMIT, ABORT_BY_STOP, ABORT_BY_YIELD, runBackup, runCheck, type RunnerDeps, type WorkingBackup,
} from './runner.ts';

// Only one run works at a time; the others wait in the order they came. A run
// in the first upload of a pair over the internet (its upload phase, S1) makes
// room for every other job that comes (S2 to S5), and the queue continues the
// upload behind them in a run `uploads` (S7).

const UPLOADS: RunScope = { kind: 'uploads' };

/**
 * exclusive() waited for a run to make room (S5), and it did not end in time: the work never ran. `by` tells what made
 * room: a first upload, or a part of a check (Design 4.6), which the routes answer each with a code of its own.
 */
export class YieldTimeoutError extends Error {
  readonly by: 'upload' | 'check';

  constructor(by: 'upload' | 'check' = 'upload') {
    super(by === 'check' ? 'The check did not make room in time' : 'The first upload did not make room in time');
    this.name = 'YieldTimeoutError';
    this.by = by;
  }
}

interface Queued {
  id: string;
  scope: RunScope;
  /** Handed on to the run: with the scope it decides which targets the run cleans up. */
  trigger: RunTrigger;
  /** A restore (its scope is the folder's, for the log): never merged with any other run, never found by find(). */
  restore?: QueuedRestore;
  /**
   * „Jetzt prüfen" (Design 4.5): a run `check` of the target of its scope; merged only with a check of the same target
   * (enqueueCheck), never found by find(), and it asks no run for room.
   */
  check?: true;
}

interface Running extends Queued {
  /** Aborted by a cancel and by a stop. */
  controller: AbortController;
  /** Aborted only by a stop, also after a cancel: a second abort of `controller` would change nothing, and a clean-up under way would go on. */
  stopController: AbortController;
  /** Its result is stored: it no longer counts, though the next has not started yet. */
  ended: boolean;
  /**
   * Aborted to end the backup that works now and start it anew: with ABORT_BY_LIMIT when its target's upload limit
   * changed, with ABORT_BY_CHOICE when the subfolders of its folder changed; null while none works.
   */
  limitController: AbortController | null;
  /**
   * The backup that works now, as the run told: its target, the upload limit it began with and, of a folder, the
   * subfolders it leaves out; null while none works.
   */
  working: WorkingBackup | null;
  /** S1: restic works in a first upload of this run right now, and it has not been asked to make room. */
  uploading: boolean;
  /** Aborted (with ABORT_BY_YIELD) to make room; null outside the upload phase. */
  yieldController: AbortController | null;
  /** The run was asked to make room: it is ending, and no longer counts for its scope. */
  madeRoom: boolean;
  /** The unfinished pairs it tried (S9, 2). */
  tried: PairKey[];
  /** The run `uploads` its making room queued; null when it queued none. */
  queuedUploads: string | null;
  /** Design 4.6: restic checks a part of a target in this run right now, and it has not been asked to make room. */
  checking: boolean;
  /** Aborted (with ABORT_BY_YIELD) to make room while a part is checked; null outside a part. */
  checkYield: AbortController | null;
}

/** Whether a queued job asks the working run for room: anything but `uploads` and a check (Design 4.6). */
function asksRoom(queued: Queued): boolean {
  return queued.scope.kind !== 'uploads' && queued.check !== true;
}

/** The targets whose gates exclusive work closes: a list, or a function read when the work is about to begin. */
export type TargetIds = readonly string[] | (() => readonly string[]);

/** Exclusive work that waits until the run that makes room for it has ended (S5). */
interface PendingWork {
  begin(): void;
  refuse(err: Error): void;
}

/**
 * Equal by what they hold, not by identity. Two runs of a target are the same only with the same set of kinds (Etappe 9,
 * Design 4; areas missing = all three): a waiting docker run does not swallow the folders of the same target.
 */
export function sameScope(a: RunScope, b: RunScope): boolean {
  if (a.kind === 'all' || b.kind === 'all') return a.kind === b.kind;
  if (a.kind === 'area') return b.kind === 'area' && a.area === b.area;
  if (a.kind === 'item') return b.kind === 'item' && a.itemId === b.itemId;
  if (a.kind === 'uploads') return b.kind === 'uploads';
  return b.kind === 'target' && a.targetId === b.targetId && sameAreas(a.areas, b.areas);
}

/**
 * The queue's dependencies: a run's, and what only a whole-container restore (4d) and a whole-VM restore (Etappe 5)
 * need, handed on to runRestore.
 */
export type QueueDeps = RunnerDeps & { whole?: WholeRunDeps; vmWhole?: VmWholeRunDeps };

/** A queued restore of a whole VM. */
function vmWholeOf(queued: Queued): VmWholeRunRequest | null {
  const restore = queued.restore as Partial<VmWholeRunRequest> | undefined;
  return restore?.wholeVm === true ? (restore as VmWholeRunRequest) : null;
}

export class RunQueue {
  private readonly deps: RunnerDeps;
  private readonly whole: WholeRunDeps | undefined;
  private readonly vmWhole: VmWholeRunDeps | undefined;
  private readonly waiting: Queued[] = [];
  private running: Running | null = null;
  private idleWaiters: (() => void)[] = [];
  private stopped = false;
  /** Aborts the exclusive work under way; null while there is none. */
  private exclusiveWork: AbortController | null = null;
  /** Exclusive work that begins once the run that makes room for it has ended; null while there is none. */
  private pendingWork: PendingWork | null = null;
  /** The quiet time of each target whose upload limit changed. */
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>>();
  /** The quiet time of each folder whose subfolders changed. */
  private readonly choosing = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(deps: QueueDeps) {
    this.whole = deps.whole;
    this.vmWhole = deps.vmWhole;
    this.deps = {
      ...deps,
      waiting: () => this.waiting.length,
      ended: (runId) => {
        if (this.running?.id === runId) this.running.ended = true;
      },
      working: (runId, backup) => this.working(runId, backup),
      uploading: (runId, on) => this.uploadPhase(runId, on),
      tried: (runId, pair) => {
        if (this.running?.id === runId) this.running.tried.push(pair);
      },
      checking: (runId, on) => this.checking(runId, on),
    };
  }

  /**
   * A run of the same scope that works or waits gives its id; else a new run is recorded at once, waiting until it
   * begins. A run in its upload phase does not count for any scope but `uploads`, and for `uploads` it counts whatever
   * its scope (S4, S6). Anything but `uploads` asks it for room (S2).
   */
  enqueue(trigger: RunTrigger, scope: RunScope): string {
    if (this.stopped) throw new Error('The run queue is stopped');
    const same = this.find(scope);
    if (same !== null) {
      // An uploads asked for from elsewhere, merged into the one a run's making room queued, is no longer only that
      // run's: its cancel must not drop it (S10).
      if (scope.kind === 'uploads' && this.running?.queuedUploads === same) this.running.queuedUploads = null;
      return same;
    }
    const id = this.deps.runs.add(trigger, scope);
    this.queue({ id, scope, trigger });
    return id;
  }

  /**
   * A restore (Regel 6, C5): a run of its own, recorded at once as `restore` of the folder. Never merged with another
   * run, and never found for a backup's scope: each request gets a new id. Asks a first upload for room like any job
   * but `uploads`. Nothing is queued after it. A whole-container restore (WholeRunRequest, 4d) is queued the same way.
   */
  enqueueRestore(request: QueuedRestore): string {
    if (this.stopped) throw new Error('The run queue is stopped');
    const scope: RunScope = { kind: 'item', itemId: request.itemId };
    const id = this.deps.runs.add('manual', scope, 'restore');
    this.queue({ id, scope, trigger: 'manual', restore: request });
    return id;
  }

  /**
   * Design 4.5, „Jetzt prüfen": a run `check` of the target, recorded at once. A check of the same target that waits, or
   * that works and is neither being cancelled nor making room, gives its id. It asks no run for room: a check of
   * another target waits its turn.
   */
  enqueueCheck(targetId: string): { runId: string } {
    if (this.stopped) throw new Error('The run queue is stopped');
    const same = (queued: Queued): boolean =>
      queued.check === true && queued.scope.kind === 'target' && queued.scope.targetId === targetId;
    const running = this.running;
    if (running !== null && same(running) && !running.ended && !running.controller.signal.aborted && !running.madeRoom) {
      return { runId: running.id };
    }
    const waiting = this.waiting.find(same);
    if (waiting !== undefined) return { runId: waiting.id };
    const scope: RunScope = { kind: 'target', targetId };
    const id = this.deps.runs.add('manual', scope, 'check');
    this.queue({ id, scope, trigger: 'manual', check: true });
    return { runId: id };
  }

  /**
   * Design 4.6: what the run says about a part of a check (RunnerDeps.checking); only the working run is heard. Gives
   * the signal askRoom aborts with ABORT_BY_YIELD; aborted at once when a job waits already, or exclusive work waits for
   * room. null when the run is not the working one, and after `on: false`.
   */
  checking(runId: string, on: boolean): AbortSignal | null {
    const running = this.running;
    if (running === null || running.id !== runId || running.ended) return null;
    if (!on) {
      running.checking = false;
      running.checkYield = null;
      return null;
    }
    running.checkYield = new AbortController();
    running.checking = true;
    if (running.madeRoom || this.pendingWork !== null || this.waiting.some(asksRoom)) this.yieldCheck(running);
    return running.checkYield.signal;
  }

  /** Puts a recorded run in line, and starts it when nothing works or waits for the room. */
  private queue(queued: Queued): void {
    this.waiting.push(queued);
    // The log page shows it waiting from now on.
    this.deps.events.emit({ type: 'changed', what: 'runs' });
    if (this.running === null && this.exclusiveWork === null && this.pendingWork === null) {
      this.startNext();
    } else {
      if (asksRoom(queued)) this.askRoom();
      this.announceWaiting();
    }
  }

  /**
   * Cancels the run with this id: the working one is aborted, a waiting one
   * ends as cancelled without starting. False when the queue holds no such
   * run, so a late press never hits the run after it.
   */
  cancel(runId: string): boolean {
    const running = this.running;
    if (running !== null && running.id === runId) {
      if (running.ended) return false;
      running.controller.abort();
      // S10: no uploads after a cancel, also when it comes while the run makes room.
      this.dropQueuedUploads(running);
      return true;
    }
    const index = this.waiting.findIndex((queued) => queued.id === runId);
    if (index === -1) return false;
    this.waiting.splice(index, 1);
    this.endUnstarted(runId, 'cancelled');
    this.announceWaiting();
    return true;
  }

  /** A run of this scope works (and is not being cancelled, nor making room) or waits, as enqueue counts it. */
  has(scope: RunScope): boolean {
    return this.find(scope) !== null;
  }

  /**
   * VP30: a whole restore of the VM with this UUID waits or works. A working one counts until its result is stored,
   * also while it is being cancelled (from the swap on it goes on to the end).
   */
  hasVmRestore(uuid: string): boolean {
    const wanted = typeof uuid === 'string' ? uuid.toLowerCase() : '';
    const same = (queued: Queued): boolean => vmWholeOf(queued)?.uuid.toLowerCase() === wanted;
    const running = this.running;
    return (running !== null && !running.ended && same(running)) || this.waiting.some(same);
  }

  /**
   * Work beside which no run works. null when a run works or waits, such
   * work is under way or waiting already, or the queue has stopped. While it
   * is under way, runs are queued and recorded, but begin only once `work` has
   * settled. `stop()` aborts `signal` and, like `idle()`, waits until `work`
   * has settled.
   *
   * S5: while the working run is in its upload phase, or checks a part
   * (Design 4.6), it is asked for room instead, and the work begins once that
   * run has ended, before anything queued meanwhile. Has it not ended within
   * `yieldWaitMs`, the promise rejects with YieldTimeoutError (`by` what made
   * room) and the work never runs. A limit of the work's own begins with the
   * work.
   *
   * `targetIds` (Q5): the gate of each of these targets is closed before
   * `work` (the wait for the reads to end belongs to the work) and opened
   * again once it has settled, also after a failure. All gates are closed at
   * once, then their waits are awaited together. Given as a function, the list
   * is read when the work is about to begin (after a wait for room), so that a
   * target that came meanwhile is closed too; a throw of it rejects like the
   * work. A restore never runs beside it: it is a run like any other.
   */
  exclusive<T>(
    work: (signal: AbortSignal) => Promise<T>, options: { yieldWaitMs?: number; targetIds?: TargetIds } = {},
  ): Promise<T> | null {
    const state = this.exclusiveState();
    if (state === 'busy') return null;
    const targetIds = options.targetIds ?? [];
    if (state === 'after_yield' || state === 'after_check') {
      return this.afterRoom(work, this.running!, options.yieldWaitMs ?? YIELD_WAIT_MS, targetIds, state === 'after_check' ? 'check' : 'upload');
    }
    return this.beginExclusive(work, targetIds);
  }

  /**
   * What exclusive() would do now, without doing anything: 'free' to begin at once, 'after_yield' to begin once the
   * first upload that works now has made room (S5), 'after_check' to begin once the part of a check that works now has
   * made room (Design 4.6; nothing is uploaded then), 'busy' to answer null.
   */
  exclusiveState(): 'free' | 'after_yield' | 'after_check' | 'busy' {
    if (this.stopped || this.exclusiveWork !== null || this.pendingWork !== null) return 'busy';
    const running = this.running;
    // In the upload phase only an `uploads` can wait (any other job has asked for room, which ends the phase); it never
    // asks for room itself, so the work asks for it. "Wartet schon ein Lauf" in S5 means a run other than `uploads`.
    if (running !== null && running.uploading && !running.ended && !running.controller.signal.aborted) return 'after_yield';
    // Design 4.6: a part of a check makes room for the work as a first upload does; nothing but `uploads` and checks
    // can wait then (any other job has asked for room, which ended the part).
    if (running !== null && running.checking && !running.ended && !running.controller.signal.aborted) return 'after_check';
    // `running` also holds a run that has ended until the next one starts: in that gap the next would start beside the work.
    if (running !== null || this.waiting.length > 0) return 'busy';
    return 'free';
  }

  private beginExclusive<T>(work: (signal: AbortSignal) => Promise<T>, targetIds: TargetIds): Promise<T> {
    const controller = new AbortController();
    this.exclusiveWork = controller;
    const gate = this.deps.gate;
    /** The gates this work has closed (each counts at once, before its wait). */
    const closed: string[] = [];
    // A work that throws at once rejects like one that fails later.
    const done = (async () => {
      const ids = new Set(typeof targetIds === 'function' ? targetIds() : targetIds);
      if (gate !== undefined) {
        // Every gate counts as closed at once; the reads at work at all of them get their while together.
        const waits: Promise<void>[] = [];
        for (const id of ids) {
          closed.push(id);
          waits.push(gate.close(id));
        }
        await Promise.all(waits);
      }
      return work(controller.signal);
    })();
    const release = (): void => {
      for (const id of closed) {
        try {
          gate!.open(id);
        } catch (err) {
          this.log(`Tor nicht ge\u00f6ffnet: ${describeError(err)}`);
        }
      }
      this.exclusiveWork = null;
      // Starts what was queued meanwhile, or tells the idle waiters.
      if (this.running === null) this.startNext();
    };
    // Registered before the caller can await `done`: the queue is free once the caller learns the end.
    void done.then(release, release);
    return done;
  }

  /**
   * S5: asks `running` for room; the work begins when it has ended, unless `waitMs` pass first. `by`: what makes room,
   * as the YieldTimeoutError tells it.
   */
  private afterRoom<T>(
    work: (signal: AbortSignal) => Promise<T>, running: Running, waitMs: number, targetIds: TargetIds, by: 'upload' | 'check',
  ): Promise<T> {
    const result = Promise.withResolvers<T>();
    const pending: PendingWork = {
      begin: () => {
        clearTimeout(timer);
        this.beginExclusive(work, targetIds).then(result.resolve, result.reject);
      },
      refuse: (err) => {
        clearTimeout(timer);
        result.reject(err);
      },
    };
    const timer = setTimeout(() => {
      if (this.pendingWork !== pending) return;
      // The run ends when restic has ended; the queue goes on then as without the work.
      this.pendingWork = null;
      result.reject(new YieldTimeoutError(by));
    }, waitMs);
    // unref: the wait alone keeps the process from nothing.
    timer.unref();
    this.pendingWork = pending;
    this.makeRoom(running);
    return result.promise;
  }

  /**
   * The upload limit of a target was changed (and stored). After LIMIT_SETTLE_MS without another change of the same
   * target, a backup of the working run to this target that began with another value is ended, and the run starts it
   * anew with the new one. Nothing else happens: no run, no due time, no uploads, and a clean-up never restarts.
   */
  limitChanged(targetId: string): void {
    if (this.stopped) return;
    const before = this.settling.get(targetId);
    if (before !== undefined) clearTimeout(before);
    // unref: the quiet time alone keeps the process from nothing.
    const timer = setTimeout(() => this.settled(targetId), LIMIT_SETTLE_MS);
    timer.unref();
    this.settling.set(targetId, timer);
  }

  private settled(targetId: string): void {
    this.settling.delete(targetId);
    const running = this.running;
    // A run that makes room ends: its successor reads the limit anew.
    if (this.stopped || running === null || running.ended || running.controller.signal.aborted || running.madeRoom) return;
    const { working, limitController } = running;
    if (working === null || limitController === null || working.targetId !== targetId || limitController.signal.aborted) return;
    let limitKib: number | null;
    try {
      const mbit = this.deps.targets.get(targetId)?.uploadLimitMbit ?? null;
      limitKib = mbit === null ? null : uploadLimitKib(mbit);
    } catch {
      return;
    }
    if (limitKib !== working.limitKib) limitController.abort(ABORT_BY_LIMIT);
  }

  /**
   * The subfolders of a folder were changed (and stored). After CHOICE_SETTLE_MS without another change of the same
   * folder, a backup of the working run that began with other subfolders of it is ended, and the run starts it anew
   * with the stored ones. Nothing else happens: no run, no due time, and a clean-up never restarts.
   */
  choiceChanged(itemId: string): void {
    if (this.stopped) return;
    const before = this.choosing.get(itemId);
    if (before !== undefined) clearTimeout(before);
    // unref: the quiet time alone keeps the process from nothing.
    const timer = setTimeout(() => this.chosen(itemId), CHOICE_SETTLE_MS);
    timer.unref();
    this.choosing.set(itemId, timer);
  }

  private chosen(itemId: string): void {
    this.choosing.delete(itemId);
    const running = this.running;
    // A run that makes room ends: its successor reads the folder anew.
    if (this.stopped || running === null || running.ended || running.controller.signal.aborted || running.madeRoom) return;
    const { working, limitController } = running;
    const folder = working?.folder;
    if (folder === undefined || folder.id !== itemId || limitController === null || limitController.signal.aborted) return;
    let excluded: string[] | undefined;
    try {
      excluded = this.deps.items.get(itemId)?.excluded;
    } catch {
      return;
    }
    // A folder that is gone ends with its backup: the run sees that by itself.
    if (excluded !== undefined && !sameChoice(excluded, folder.excluded)) limitController.abort(ABORT_BY_CHOICE);
  }

  /** What the run says about its backups (RunnerDeps.working); only the working run is heard. */
  private working(runId: string, backup: WorkingBackup | null): AbortSignal | null {
    const running = this.running;
    if (running === null || running.id !== runId || running.ended) return null;
    running.working = backup;
    running.limitController = backup === null ? null : new AbortController();
    return running.limitController?.signal ?? null;
  }

  /**
   * What the run says about the first upload of a pair (RunnerDeps.uploading, S1); only the working run is heard. A
   * job that waits already (it came while the run backed up other pairs) gets its room as the upload begins: the
   * signal is then aborted before restic starts.
   */
  private uploadPhase(runId: string, on: boolean): AbortSignal | null {
    const running = this.running;
    if (running === null || running.id !== runId || running.ended) return null;
    if (!on) {
      running.uploading = false;
      running.yieldController = null;
      return null;
    }
    running.yieldController = new AbortController();
    running.uploading = !running.madeRoom;
    if (this.waiting.some(asksRoom)) this.askRoom();
    return running.yieldController.signal;
  }

  /** S2: the working run makes room, when it is in its upload phase or checks a part (Design 4.6). */
  private askRoom(): void {
    const running = this.running;
    if (running === null || !(running.uploading || running.checking) || running.ended || running.controller.signal.aborted || this.stopped) return;
    this.makeRoom(running);
  }

  /** Design 4.6: ends the part of a check that `running` works at; no `uploads` follows, the round stays open. */
  private yieldCheck(running: Running): void {
    running.checking = false;
    running.madeRoom = true;
    running.checkYield?.abort(ABORT_BY_YIELD);
  }

  /**
   * S3, S7: ends the upload phase of `running` and aborts its signal; the run ends once restic has. `uploads` is queued
   * behind what waits now (and behind work that waits for the room, which comes first), unless one waits already. A
   * part of a check makes room without that (yieldCheck).
   */
  private makeRoom(running: Running): void {
    if (running.checking) {
      this.yieldCheck(running);
      return;
    }
    running.uploading = false;
    running.madeRoom = true;
    running.yieldController?.abort(ABORT_BY_YIELD);
    if (this.waiting.some((queued) => queued.scope.kind === 'uploads')) return;
    try {
      const id = this.deps.runs.add('resume', UPLOADS);
      this.waiting.push({ id, scope: UPLOADS, trigger: 'resume' });
      running.queuedUploads = id;
      this.deps.events.emit({ type: 'changed', what: 'runs' });
    } catch (err) {
      // The upload goes on after the next scheduled run (S9, 2) or after a start (S9, 1).
      this.log(`Hochladen nicht eingereiht: ${describeError(err)}`);
    }
  }

  /** Nothing waits and nothing works right now: the same condition as `idle()` (Design 16). */
  isIdle(): boolean {
    return this.running === null && this.waiting.length === 0 && this.exclusiveWork === null && this.pendingWork === null;
  }

  /** Resolves once nothing works and nothing waits. */
  idle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /**
   * For shutting the app down: takes nothing new, ends the waiting runs as
   * interrupted without starting them, gives up work that waits for room,
   * aborts the working one so it ends as interrupted, and resolves once
   * nothing works any more. Calling it again does no harm.
   */
  stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.settling.values()) clearTimeout(timer);
    this.settling.clear();
    for (const timer of this.choosing.values()) clearTimeout(timer);
    this.choosing.clear();
    for (const queued of this.waiting.splice(0)) this.endUnstarted(queued.id, 'interrupted');
    const pending = this.pendingWork;
    this.pendingWork = null;
    pending?.refuse(new Error('The run queue is stopped'));
    this.running?.controller.abort(ABORT_BY_STOP);
    this.running?.stopController.abort(ABORT_BY_STOP);
    this.exclusiveWork?.abort(ABORT_BY_STOP);
    return this.idle();
  }

  /** Never throws: a run left open is marked interrupted at the next start. */
  private endUnstarted(id: string, result: 'cancelled' | 'interrupted'): void {
    try {
      this.deps.runs.addStep(id, { itemName: null, level: 'warning', code: result, data: {}, detail: null });
      this.deps.runs.finish(id, result, { newBytes: 0, itemCount: 0, areas: [] });
    } catch (err) {
      this.log(`Lauf ${id} konnte nicht abgeschlossen werden: ${describeError(err)}`);
    }
    this.deps.events.emit({ type: 'changed', what: 'runs' });
  }

  /** One line; never throws. */
  private log(line: string): void {
    try {
      this.deps.log?.(line.replace(/\s+/g, ' '));
    } catch {
      // Nothing is left to tell.
    }
  }

  private find(scope: RunScope): string | null {
    // A run that has ended, is being cancelled or makes room no longer counts: asking again starts a new one. A restore
    // never counts (C5): a backup asked for is never answered with a restore's id.
    // A check (Design 4.5) never counts for a backup's scope either.
    const running = this.running;
    if (
      running !== null && running.restore === undefined && running.check !== true && !running.ended
      && !running.controller.signal.aborted && !running.madeRoom
    ) {
      const counts = scope.kind === 'uploads'
        ? running.uploading || sameScope(running.scope, scope)
        : !running.uploading && sameScope(running.scope, scope);
      if (counts) return running.id;
    }
    return this.waiting.find((queued) => queued.restore === undefined && queued.check !== true && sameScope(queued.scope, scope))?.id ?? null;
  }

  private startNext(): void {
    // S5: work that waited for the room comes before anything queued.
    const pending = this.pendingWork;
    if (pending !== null) {
      this.pendingWork = null;
      this.running = null;
      pending.begin();
      return;
    }
    let next = this.waiting.shift();
    // S8: an `uploads` without pairs (another run finished the upload) ends without a trace.
    while (next !== undefined && next.scope.kind === 'uploads' && this.nothingToUpload(next.id)) next = this.waiting.shift();
    if (next === undefined) {
      this.running = null;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
      return;
    }
    const controller = new AbortController();
    const stopController = new AbortController();
    const running: Running = {
      ...next, controller, stopController, ended: false, limitController: null, working: null,
      uploading: false, yieldController: null, madeRoom: false, tried: [], queuedUploads: null, checking: false, checkYield: null,
    };
    this.running = running;
    // runBackup and runRestore never reject; should one all the same, the next run starts anyway.
    const done = (result: RunResult | null): void => {
      this.afterRun(running, result);
      this.startNext();
    };
    const started = next.restore !== undefined
      ? runRestore(this.restoreDeps(), next.id, next.restore, controller.signal, stopController.signal)
      : next.check === true && next.scope.kind === 'target'
        ? runCheck(this.deps, next.id, next.scope.targetId, controller.signal, stopController.signal)
        : runBackup(this.deps, next.id, { scope: next.scope, trigger: next.trigger }, controller.signal, stopController.signal);
    void started.then(done, () => done(null));
  }

  /** What a restore takes from the queue's dependencies; `restic` or `places` missing ends it as not wired (F3). */
  private restoreDeps(): QueuedRestoreDeps {
    const { targets, runs, events, targetService, limits, log, waiting, now, docker, items, language } = this.deps;
    return {
      targets, runs, events, targetService, limits, log, waiting, now, docker, items, language,
      restic: this.deps.restoreRestic, places: this.deps.places, ...(this.whole === undefined ? {} : { whole: this.whole }),
      ...(this.vmWhole === undefined ? {} : { vmWhole: this.vmWhole }),
    };
  }

  /** Ends, without a trace, the `uploads` that the making room of `running` queued, while it has not begun (S10). */
  private dropQueuedUploads(running: Running): void {
    const id = running.queuedUploads;
    running.queuedUploads = null;
    const index = id === null ? -1 : this.waiting.findIndex((queued) => queued.id === id);
    if (id === null || index === -1) return;
    this.waiting.splice(index, 1);
    try {
      this.deps.runs.remove(id);
    } catch (err) {
      this.log(`Lauf ${id} konnte nicht entfernt werden: ${describeError(err)}`);
    }
    this.deps.events.emit({ type: 'changed', what: 'runs' });
    this.announceWaiting();
  }

  /** True, with the row removed and the log page told, when the run `uploads` with this id finds no pairs. */
  private nothingToUpload(id: string): boolean {
    try {
      if (pairsOf(this.deps, UPLOADS).pairs.length > 0) return false;
    } catch {
      // The run itself records the error.
      return false;
    }
    try {
      this.deps.runs.remove(id);
    } catch (err) {
      this.log(`Lauf ${id} konnte nicht entfernt werden: ${describeError(err)}`);
    }
    this.deps.events.emit({ type: 'changed', what: 'runs' });
    return true;
  }

  /**
   * S9, 2: after a scheduled run that ended without an abort, a begun first upload it did not try goes on in `uploads`.
   * Not after a run by hand or `uploads` itself, nor after a cancel or a stop: a failure would repeat in a loop, and
   * who cancels wants the line free now.
   */
  private afterRun(run: Running, result: RunResult | null): void {
    if (this.stopped || run.trigger !== 'schedule' || result === null || result === 'cancelled' || result === 'interrupted') return;
    try {
      const untried = this.deps.pairs.resumable()
        .some((key) => !run.tried.some((pair) => pair.itemId === key.itemId && pair.targetId === key.targetId));
      if (untried) this.enqueue('resume', UPLOADS);
    } catch (err) {
      this.log(`Hochladen nicht eingereiht: ${describeError(err)}`);
    }
  }

  /** The browsers learn at once how many wait, not only at the next progress. */
  private announceWaiting(): void {
    const live = this.deps.events.current();
    if (live === null || live.id !== this.running?.id) return;
    this.deps.events.emit({ type: 'run', run: { ...live, waiting: this.waiting.length } });
  }
}

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : `kein Error-Objekt (${typeof err})`;
}
