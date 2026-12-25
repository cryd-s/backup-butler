import type { Lang, NotifyChannelKind, NotifyChoices, ReasonLevel, RunStep, StatusReason } from '../api-types.ts';
import {
  ALMOST_FULL_CLEAR, SPACE_FRESH_MS, NOTIFY_BUNDLE_MAX_MS, NOTIFY_CONFIRM_MS, NOTIFY_EVAL_EVERY_MS, NOTIFY_RUN_DEBOUNCE_MS, NOTIFY_TICK_MS, START_EVAL_DELAY_MS,
} from '../limits.ts';
import type { RunEvents } from '../runs/events.ts';
import type { ItemStore } from '../store/items.ts';
import type { NotifyStore, SeenRow, StoredChannel, ToldRow } from '../store/notify.ts';
import type { PairStore } from '../store/pairs.ts';
import type { RunStore, StoredRunDetail } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { StoppedUnit, UnitKind } from '../store/stopped-units.ts';
import type { TargetStore } from '../store/targets.ts';
import { checkOverdue } from '../status/reasons.ts';
import { keyOf, REASONS, type StatusSource, type StatusView } from '../status/view.ts';
import type { OutgoingMessage } from './channel.ts';
import { compose as realCompose, type Compose, type NotifyEvent } from './compose.ts';
import { languageOf } from '../language.ts';
import { formatFor } from './format.ts';
import { internalErrorLine } from './outbox.ts';
import { notifyTexts, type NotifyChoice, type RunLine } from './texts.ts';
import { sendWeeklyIfDue } from './weekly.ts';

// When a message goes out (Design 7): the standing reasons of the state (status.get) and the finished runs (events), once
// per reason and channel, with „Erledigt", bundled per evaluation. Only when quiet (nothing works, no run holds the crash
// list, quietOf, Design 7.5); a run never waits for anything of this: the listener on the run events only sets a timer, and
// every piece catches its own errors and writes one line without content (Design 16).

export type EvaluationCause = 'run_end' | 'regular' | 'start';

/**
 * Design 7.2: the reasons that come from runs; found at a run end they are confirmed at once. Etappe 7 (its Design 4.9)
 * adds the five that a run leaves: a check that found damage, a take-over and another writer seen when saving the
 * settings, and the third failed clean-up or save in a row. check_overdue comes with the time and needs a second sighting.
 */
export const FROM_RUNS: ReadonlySet<StatusReason['code']> = new Set<StatusReason['code']>([
  'failed', 'pair_warning', 'unreadable', 'shrunk', 'grown', 'slow', 'run_warning', 'container_start_failed', 'vm_start_failed',
  'vm_restore_incomplete', 'usb_missing', 'target_refused', 'signin_expired',
  'check_failed', 'trial_failed', 'target_taken_over', 'other_writer', 'prune_failing', 'app_settings_failing',
]);

export interface QuietDeps {
  queue: { isIdle(): boolean };
  stoppedUnits: { list(kind: UnitKind): Pick<StoppedUnit, 'unitId' | 'stoppedAt'>[] };
  /** A run of this process (or its watcher) holds the entry now (docker heldByRun, vm vmHeldByRun). */
  held: (kind: UnitKind, unitId: string) => boolean;
  now?: () => Date;
}

/**
 * „Quiet" for the notifier, the weekly overview and the daily check of the targets (Design 5.2, 7.5, 16): the queue is
 * idle, and no entry of the crash list stands that a run of this process holds or that is younger than
 * NOTIFY_BUNDLE_MAX_MS. An older entry nobody holds (a start Docker never answered, a VM libvirt cannot start) is no
 * longer a run doing its work: it must not silence everything. A time in the future (a clock set back) counts as young.
 */
export function quietOf(deps: QuietDeps): () => boolean {
  const now = deps.now ?? (() => new Date());
  return () => {
    if (!deps.queue.isIdle()) return false;
    const at = now().getTime();
    return (['container', 'vm'] as const).every((kind) => deps.stoppedUnits.list(kind).every((entry) => {
      if (deps.held(kind, entry.unitId)) return false;
      const stopped = Date.parse(entry.stoppedAt);
      return Number.isNaN(stopped) || at - stopped >= NOTIFY_BUNDLE_MAX_MS;
    }));
  };
}

/** The longest an evaluation waits for the state of the server before it counts as an internal error. */
const STATUS_LIMIT_MS = 120_000;

/** Starts a timer and returns what stops it. */
export type SetTimer = (callback: () => void, ms: number) => () => void;

const startTimer: SetTimer = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  timer.unref();
  return () => clearTimeout(timer);
};
const startTicker: SetTimer = (callback, ms) => {
  const timer = setInterval(callback, ms);
  timer.unref();
  return () => clearInterval(timer);
};

export interface NotifierDeps {
  status: StatusSource;
  store: Pick<NotifyStore,
    'channel' | 'channels' | 'told' | 'tell' | 'forget' | 'seen' | 'see' | 'unsee' | 'enqueue' | 'silence' | 'unnotifiedRuns' |
    'markRunsNotified'>;
  /** The outbox, kicked after each enqueue. */
  outbox: { kick(): void };
  runs: Pick<RunStore, 'get' | 'finishedBetween'>;
  items: Pick<ItemStore, 'get' | 'list'>;
  /** `check`: whether a reason of the checks ended because it was fixed (saysDone), and „geprüft am" of the weekly overview. */
  targets: Pick<TargetStore, 'get' | 'list' | 'check'>;
  pairs: Pick<PairStore, 'ofTarget'>;
  settings: Pick<SettingsStore, 'get' | 'set'>;
  events: Pick<RunEvents, 'on' | 'emit'>;
  /** Nothing works and no run holds the crash list (main.ts: quietOf); without it the app is never quiet. */
  quiet?: () => boolean;
  serverName: string;
  log: (line: string) => void;
  now?: () => Date;
  setTimer?: SetTimer;
  setTicker?: SetTimer;
  /** The real composer unless a test gives another: notifier.test.ts checks what goes out, compose.test.ts the words. */
  compose?: Compose;
  /** When the next backup is due, for the weekly overview. */
  nextBackupAt?: (now: Date) => Promise<string | null>;
  /**
   * When the app began its start (main.ts). A run „Wiederanlauf" queued between it and start() of the notifier is the
   * one the app made at its start („Nach ihrem Neustart"); without it none is.
   */
  appStartedAt?: Date;
}

/** The steps of a run „Wiederanlauf" that started something again. */
const STARTED_STEPS: ReadonlySet<RunStep['code']> = new Set<RunStep['code']>([
  'container_restarted_after_crash', 'vm_restarted_after_crash', 'vm_off_after_giving_up',
]);

/** The ids a reason is about; '' where it has none. */
function idsOf(reason: StatusReason): { itemId: string; targetId: string } {
  return {
    itemId: 'itemId' in reason ? reason.itemId : '',
    targetId: 'targetId' in reason ? reason.targetId : '',
  };
}

const byRank = (a: StatusReason, b: StatusReason) => REASONS[a.code].rank - REASONS[b.code].rank;

/** Whether the channel's ticks want a reason of this level. */
function wants(choices: NotifyChoices, level: ReasonLevel): boolean {
  return level === 'error' ? choices.onErrors : level === 'warning' ? choices.onWarnings : false;
}

/** notify_failing of a channel goes out over the other one only (Design 9.5). */
function goesTo(reason: StatusReason, kind: NotifyChannelKind): boolean {
  return !(reason.code === 'notify_failing' && reason.channel === kind);
}

/** The state within a limit: an answer that never comes ends as an error named TimeoutError. */
async function limited<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('time up');
      error.name = 'TimeoutError';
      reject(error);
    }, ms);
    timer.unref();
  });
  try {
    return await Promise.race([work, timeUp]);
  } finally {
    clearTimeout(timer);
  }
}

export class Notifier {
  private readonly deps: NotifierDeps;
  private readonly now: () => Date;
  private readonly compose: Compose;
  /** P9: key → time of the first evaluation that missed a seen reason (in memory only). */
  private readonly missing = new Map<string, number>();
  /** The first run end not yet told; null when none waits. */
  private bundleSince: number | null = null;
  /** A run ended since the last evaluation at a run end. */
  private runEndPending = false;
  private lastEvalAt: number | null = null;
  private startDue = false;
  private evaluatedOnce = false;
  /** The head reason of the last evaluation (key and sentence), for changed 'overview'. */
  private head: string | null | undefined = undefined;
  private chain: Promise<void> = Promise.resolve();
  private inFlight = 0;
  private stops: (() => void)[] = [];
  private stopDebounce: (() => void) | null = null;
  private stopped = false;
  /** When start() was called last; null before. */
  private startedAt: number | null = null;

  constructor(deps: NotifierDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.compose = deps.compose ?? realCompose;
  }

  /** Listens to the runs, ticks every NOTIFY_TICK_MS, and evaluates START_EVAL_DELAY_MS after the start. */
  start(): void {
    this.stopped = false;
    this.startedAt = this.now().getTime();
    const setTimer = this.deps.setTimer ?? startTimer;
    this.stops.push(this.deps.events.on((event) => {
      if (event.type === 'changed' && event.what === 'runs') this.runsChanged();
    }));
    this.stops.push((this.deps.setTicker ?? startTicker)(() => void this.tick(), NOTIFY_TICK_MS));
    this.stops.push(setTimer(() => {
      this.startDue = true;
      void this.tick();
    }, START_EVAL_DELAY_MS));
  }

  stop(): void {
    this.stopped = true;
    for (const stop of this.stops) stop();
    this.stops = [];
    this.stopDebounce?.();
    this.stopDebounce = null;
  }

  /** Resolves once the work under way has ended. */
  idle(): Promise<void> {
    return this.chain;
  }

  /** One evaluation (Design 7.2); never rejects, an error becomes one line of the log. */
  evaluate(now: Date, cause: EvaluationCause): Promise<void> {
    return this.exclusive(() => this.evaluateNow(now, cause));
  }

  /** One tick: a waiting run end, the regular evaluation, the weekly overview. Never rejects. */
  tick(): Promise<void> {
    if (this.stopped || this.inFlight > 0) return this.chain;
    return this.exclusive(() => this.tickNow());
  }

  /**
   * The choices of a channel changed (or it was saved for the first time, `before` null): switched on or a level ticked,
   * every reason that stands and fits is told without being sent; switched off, its told rows and unsent messages go
   * (Design 7.6). Runs in the one-at-a-time chain of the evaluations, after the one in flight, so that no evaluation
   * reads the channel as switched on before its ground state is written. Rejects, having written nothing, when the state
   * could not be read (an error, or no answer within STATUS_LIMIT_MS) or the write failed; the caller then must not
   * store the channel as switched on (notify-routes.ts).
   */
  choicesChanged(kind: NotifyChannelKind, before: NotifyChoices | null, after: NotifyChoices, now: Date): Promise<void> {
    return this.queued(() => this.groundState(kind, before, after, now));
  }

  private async groundState(kind: NotifyChannelKind, before: NotifyChoices | null, after: NotifyChoices, now: Date): Promise<void> {
    if (!after.enabled) {
      if (before !== null && before.enabled) this.deps.store.silence(kind);
      return;
    }
    const switchedOn = before === null || !before.enabled;
    const ticked = switchedOn || (!before.onErrors && after.onErrors) || (!before.onWarnings && after.onWarnings);
    if (!ticked) return;
    const view = await limited(this.deps.status.get(now), STATUS_LIMIT_MS);
    // Review R3, M2: only keys not told yet; a told row keeps its time and its silent (QD2 compares that time).
    const told = new Set(this.deps.store.told(kind).map((row) => row.key));
    const rows = view.reasons
      .filter((reason) => reason.notify && wants(after, reason.level) && goesTo(reason, kind) && !told.has(reason.key))
      .map((reason) => ({ key: reason.key, level: reason.level }));
    this.deps.store.tell(kind, rows, now.toISOString());
  }

  /** The test message of a channel (Design 8.6): the state now and the choices it has or would get. */
  async testMessage(kind: NotifyChannelKind, choices: NotifyChoices, now: Date): Promise<OutgoingMessage> {
    const view = await limited(this.deps.status.get(now), STATUS_LIMIT_MS);
    const ticked = (['onErrors', 'onWarnings', 'afterRuns', 'weekly'] as const).filter((choice) => choices[choice]);
    return this.compose.test({
      lang: languageOf(this.deps.settings), server: this.deps.serverName, now, kind, health: view.health, open: view.reasons.filter((reason) => reason.notify),
      enabled: choices.enabled, choices: ticked as NotifyChoice[],
    });
  }

  private exclusive(work: () => Promise<void>): Promise<void> {
    this.inFlight += 1;
    const next = this.chain
      .then(work)
      .catch((error: unknown) => { this.deps.log(internalErrorLine(error)); })
      .finally(() => { this.inFlight -= 1; });
    this.chain = next;
    return next;
  }

  /** As exclusive, but the caller gets the error (the promise rejects) instead of a line of the log; the chain goes on. */
  private queued(work: () => Promise<void>): Promise<void> {
    this.inFlight += 1;
    const result = this.chain.then(work);
    this.chain = result.then(() => {}, () => {}).finally(() => { this.inFlight -= 1; });
    return result;
  }

  /** The listener on the runs: only a timer, never more (Design 16). */
  private runsChanged(): void {
    if (this.stopped) return;
    this.stopDebounce?.();
    this.stopDebounce = (this.deps.setTimer ?? startTimer)(() => {
      this.stopDebounce = null;
      void this.exclusive(async () => {
        const ends = this.endedRuns().map((run) => Date.parse(run.finishedAt ?? '')).filter(Number.isFinite);
        if (ends.length === 0) return;
        // The bundle waits at most NOTIFY_BUNDLE_MAX_MS after the first run end not yet told.
        this.bundleSince ??= Math.min(...ends);
        this.runEndPending = true;
      }).then(() => this.tick());
    }, NOTIFY_RUN_DEBOUNCE_MS);
  }

  /** The finished runs not yet looked at that can tell something (a run „Benachrichtigung" never does). */
  private endedRuns(): StoredRunDetail[] {
    return this.deps.store.unnotifiedRuns()
      .map((id) => this.deps.runs.get(id))
      .filter((run): run is StoredRunDetail => run !== null && run.kind !== 'notify');
  }

  private async tickNow(): Promise<void> {
    const now = this.now();
    const quiet = this.deps.quiet?.() ?? false;
    if (this.runEndPending) {
      if (quiet) {
        await this.evaluateNow(now, 'run_end');
        return;
      }
      if (this.bundleSince !== null && now.getTime() - this.bundleSince >= NOTIFY_BUNDLE_MAX_MS) {
        await this.tellAtCap(now);
        return;
      }
    }
    if (!quiet) return;
    // The timer of a run event is still out (runsChanged): it ticks in a moment and knows then whether a run has ended.
    // An evaluation now would look at a run that just ended as a regular one does and mark it as looked at: its failure
    // would wait ten minutes for a second sighting instead of going out at the run's end, and no evaluation at a run end
    // would follow (the 30-second tick fell into those 5 seconds in the click tests at GitHub, 14.12.2026).
    if (this.stopDebounce !== null) return;
    if (!this.evaluatedOnce) {
      if (this.startDue) await this.evaluateNow(now, 'start');
    } else if (this.lastEvalAt === null || now.getTime() - this.lastEvalAt >= NOTIFY_EVAL_EVERY_MS) {
      await this.evaluateNow(now, 'regular');
    }
    const weekly = await sendWeeklyIfDue({
      status: { get: (at) => limited(this.deps.status.get(at), STATUS_LIMIT_MS) },
      store: this.deps.store, runs: this.deps.runs, items: this.deps.items, targets: this.deps.targets, pairs: this.deps.pairs,
      settings: this.deps.settings, serverName: this.deps.serverName, compose: this.compose,
      nextBackupAt: this.deps.nextBackupAt === undefined ? undefined : (at) => limited(this.deps.nextBackupAt!(at), STATUS_LIMIT_MS),
    }, now);
    if (weekly > 0) this.sent();
  }

  private sent(): void {
    this.deps.outbox.kick();
    this.deps.events.emit({ type: 'changed', what: 'notify' });
  }

  private async evaluateNow(now: Date, cause: EvaluationCause): Promise<void> {
    const store = this.deps.store;
    const at = now.toISOString();
    const view = await limited(this.deps.status.get(now), STATUS_LIMIT_MS);
    const reasons = view.reasons;
    const current = new Map(reasons.map((reason) => [reason.key, reason]));
    const before = new Map(store.seen().map((row) => [row.key, row]));
    store.see(reasons, at);

    // Gone (Design 7.2, 3): missing at a run end, or at two evaluations at least NOTIFY_CONFIRM_MS apart.
    const gone = new Map<string, SeenRow>();
    for (const row of before.values()) {
      if (current.has(row.key)) continue;
      const first = this.missing.get(row.key);
      if (cause === 'run_end' || (first !== undefined && now.getTime() - first >= NOTIFY_CONFIRM_MS)) gone.set(row.key, row);
      else if (first === undefined) this.missing.set(row.key, now.getTime());
    }
    for (const key of current.keys()) this.missing.delete(key);
    for (const key of gone.keys()) this.missing.delete(key);
    store.unsee([...gone.keys()]);

    // Confirmed (Design 7.2, 2).
    const confirmed = reasons.filter((reason) => {
      if (!reason.notify) return false;
      if (cause === 'run_end' && FROM_RUNS.has(reason.code)) return true;
      const seen = before.get(reason.key);
      return seen !== undefined && now.getTime() - Date.parse(seen.firstSeenAt) >= NOTIFY_CONFIRM_MS;
    });

    const runIds = store.unnotifiedRuns();
    const ended = this.endedRuns();
    let enqueued = false;
    for (const channel of store.channels()) {
      if (!channel.choices.enabled) continue;
      const told = new Map(store.told(channel.kind).map((row) => [row.key, row]));
      const fresh = confirmed.filter((reason) => wants(channel.choices, reason.level) && !told.has(reason.key) && goesTo(reason, channel.kind));
      const split = this.splitQuiet(fresh, told, current);
      const again = this.saidAgain(channel, told, current, cause === 'run_end');
      const loud = reasons.filter((reason) => again.has(reason.key) || split.loud.includes(reason));
      const quiet = split.quiet;
      const done: StatusReason[] = [];
      const forget: string[] = [];
      // An entry with a new reason in this message gets no „Erledigt" beside it: the new line says enough.
      const freshItems = new Set(loud.map((reason) => idsOf(reason).itemId).filter((id) => id !== ''));
      for (const [key, toldRow] of told) {
        if (current.has(key)) continue;
        const row = gone.get(key);
        if (row !== undefined) {
          // Etappe 8 (QD4): a quiet row is forgotten like any, but never said done; the loud reason of its outage says it.
          if (!toldRow.silent && this.saysDone(row.reason, reasons, now) && !freshItems.has(idsOf(row.reason).itemId)) done.push(row.reason);
          forget.push(key);
        } else if (!before.has(key)) {
          // Told but neither standing nor seen (a ground state of a reason that ended before an evaluation saw it).
          forget.push(key);
        }
      }
      done.sort(byRank);
      if (this.enqueueState(channel, now, view, loud, done, ended)) enqueued = true;
      store.tell(channel.kind, loud.map((reason) => ({ key: reason.key, level: reason.level })), at);
      store.tell(channel.kind, quiet.map((reason) => ({ key: reason.key, level: reason.level })), at, { silent: true });
      store.forget(channel.kind, forget);
    }
    // P10: every finished run is looked at once, also without a channel.
    store.markRunsNotified(runIds, at);
    if (cause === 'run_end') this.runEndPending = false;
    this.bundleSince = null;
    this.lastEvalAt = now.getTime();
    this.evaluatedOnce = true;
    if (enqueued) this.sent();

    const first = reasons[0];
    const head = first === undefined ? null : `${first.key}\n${notifyTexts.reason(first, now)}`;
    if (cause === 'regular' && this.head !== undefined && head !== this.head) this.deps.events.emit({ type: 'changed', what: 'overview' });
    this.head = head;
  }

  /**
   * The run ends waited NOTIFY_BUNDLE_MAX_MS while something still works (Design 7.2, 7.5): a restricted evaluation. The
   * runs and events go out now, with the fresh reasons of the codes in FROM_RUNS (left by finished runs, not caused by
   * the working one), each confirmed at once. Nothing is gone, so no „Erledigt", and status_seen is written only for
   * those codes; everything else waits for the evaluation after the runs. The line of the state is the state now.
   */
  private async tellAtCap(now: Date): Promise<void> {
    const store = this.deps.store;
    const at = now.toISOString();
    const view = await limited(this.deps.status.get(now), STATUS_LIMIT_MS);
    const fromRuns = view.reasons.filter((reason) => reason.notify && FROM_RUNS.has(reason.code));
    store.see(fromRuns, at);
    for (const reason of fromRuns) this.missing.delete(reason.key);
    const runIds = store.unnotifiedRuns();
    const ended = this.endedRuns();
    let enqueued = false;
    const current = new Map(view.reasons.map((reason) => [reason.key, reason]));
    for (const channel of store.channels()) {
      if (!channel.choices.enabled) continue;
      const told = new Map(store.told(channel.kind).map((row) => [row.key, row]));
      const fresh = fromRuns.filter((reason) => wants(channel.choices, reason.level) && !told.has(reason.key) && goesTo(reason, channel.kind));
      const split = this.splitQuiet(fresh, told, current);
      // A run end too: a quiet failed whose outage is over is said (I1); target_unreachable waits for the evaluation after the runs.
      const again = this.saidAgain(channel, told, current, true);
      const loud = fromRuns.filter((reason) => again.has(reason.key) || split.loud.includes(reason));
      const quiet = split.quiet;
      if (this.enqueueState(channel, now, view, loud, [], ended)) enqueued = true;
      store.tell(channel.kind, loud.map((reason) => ({ key: reason.key, level: reason.level })), at);
      store.tell(channel.kind, quiet.map((reason) => ({ key: reason.key, level: reason.level })), at, { silent: true });
    }
    store.markRunsNotified(runIds, at);
    this.bundleSince = null;
    if (enqueued) this.sent();
  }

  /**
   * Etappe 8 (its Design 1.2, QD2, QD3): one message instead of two for a target a backup did not reach. A fresh reason
   * of a channel is quiet (told, but not sent) when the channel already said the same outage aloud, judged only against
   * rows told before this evaluation (`told`, silent rows never count):
   * - target_unreachable of T, when a failed of any entry at T still stands and was told at or after unreachable_since
   *   of T (the outage began before that message);
   * - failed of an entry at T, when target_unreachable of T still stands and was told.
   * Two such reasons fresh in the same evaluation are both loud (one message with both lines). No other code is quiet.
   */
  private splitQuiet(
    fresh: StatusReason[], told: ReadonlyMap<string, ToldRow>, current: ReadonlyMap<string, StatusReason>,
  ): { loud: StatusReason[]; quiet: StatusReason[] } {
    const loud: StatusReason[] = [];
    const quiet: StatusReason[] = [];
    for (const reason of fresh) (this.isQuiet(reason, told, current) ? quiet : loud).push(reason);
    return { loud, quiet };
  }

  /** The rule of splitQuiet for one reason. */
  private isQuiet(reason: StatusReason, told: ReadonlyMap<string, ToldRow>, current: ReadonlyMap<string, StatusReason>): boolean {
    const saidAloud = (key: string) => {
      const row = told.get(key);
      return row !== undefined && !row.silent && current.has(key) ? row : null;
    };
    if (reason.code === 'failed') return saidAloud(keyOf('target_unreachable', { targetId: reason.targetId })) !== null;
    if (reason.code !== 'target_unreachable') return false;
    const since = Date.parse(this.deps.targets.get(reason.targetId)?.unreachableSince ?? '');
    if (Number.isNaN(since)) return false;
    return [...told.keys()].some((key) => {
      const other = current.get(key);
      const row = saidAloud(key);
      return other?.code === 'failed' && other.targetId === reason.targetId && row !== null && Date.parse(row.toldAt) >= since;
    });
  }

  /**
   * Review R3 (I1, M3): the keys of silent rows of this channel that are said aloud now, once (the loud tell makes the row
   * loud with this time, so its later end says „Erledigt"). Only a reason that still stands and that the channel wants:
   * - target_unreachable of T, as soon as the rule of splitQuiet no longer calls it quiet (no failed at T said aloud
   *   stands any more, e.g. the entry was switched off while T stays down);
   * - failed of an entry at T, only at a run end, when no target_unreachable of T said aloud is told any more: the outage
   *   was over before this evaluation (its „Erledigt" went out earlier, never in the same message), the failure is not.
   *   Any run end counts: the steps of a run name entry and target only by their names, and not every failing step
   *   names the target, so which pair a run tried cannot be read reliably (fallback of the ruling).
   */
  private saidAgain(
    channel: StoredChannel, told: ReadonlyMap<string, ToldRow>, current: ReadonlyMap<string, StatusReason>, runEnd: boolean,
  ): Set<string> {
    const again = new Set<string>();
    for (const [key, row] of told) {
      const reason = current.get(key);
      if (!row.silent || reason === undefined || !reason.notify || !wants(channel.choices, reason.level) || !goesTo(reason, channel.kind)) continue;
      if (reason.code === 'target_unreachable' && !this.isQuiet(reason, told, current)) again.add(key);
      if (reason.code === 'failed' && runEnd) {
        const outage = told.get(keyOf('target_unreachable', { targetId: reason.targetId }));
        if (outage === undefined || outage.silent) again.add(key);
      }
    }
    return again;
  }

  /** One message for a channel when there is anything for it (Design 7.7); true when one was put into the outbox. */
  private enqueueState(
    channel: StoredChannel, now: Date, view: StatusView, fresh: StatusReason[], done: StatusReason[], ended: StoredRunDetail[],
  ): boolean {
    const choices = channel.choices;
    // One language for the whole message: the one stored now (R8: a message once queued keeps it).
    const lang = languageOf(this.deps.settings);
    const events = ended.flatMap((run) => this.eventOf(run, choices, now, lang) ?? []);
    const runs = choices.afterRuns ? ended.filter((run) => run.kind === 'backup').map((run) => this.runLineOf(run, now, lang)) : [];
    const doneSaid = done.filter((reason) => notifyTexts.done(reason) !== null);
    if (fresh.length === 0 && events.length === 0 && doneSaid.length === 0 && runs.length === 0) return false;
    const message = this.compose.state({
      lang, server: this.deps.serverName, now, health: view.health, open: view.reasons.filter((reason) => reason.notify),
      fresh, events, done: doneSaid, runs,
    });
    this.deps.store.enqueue({ channel: channel.kind, kind: 'state', ...message }, now.toISOString());
    return true;
  }

  /**
   * „Erledigt" only while the entry is on, still ticks the target, and the target is there, and no other reason of the same
   * entry and target stands (Design 7.4); never for a reason without a done sentence, nor for one that ended without being
   * fixed: almost_full only with fresh space of 11 % or more (not because the space grew old), notify_failing only while
   * its channel is there and on (not because it was switched off or removed).
   */
  private saysDone(reason: StatusReason, standing: readonly StatusReason[], now: Date): boolean {
    if (notifyTexts.done(reason) === null) return false;
    if (reason.code === 'almost_full') {
      const target = this.deps.targets.get(reason.targetId);
      const checked = target?.checkedAt == null ? Number.NaN : Date.parse(target.checkedAt);
      if (target == null || target.freeBytes === null || target.totalBytes === null || Number.isNaN(checked)
        || now.getTime() - checked >= SPACE_FRESH_MS || target.freeBytes < ALMOST_FULL_CLEAR * target.totalBytes) return false;
    }
    if (reason.code === 'notify_failing') {
      const channel = this.deps.store.channel(reason.channel);
      if (channel === null || !channel.choices.enabled) return false;
    }
    if (!this.fixedAtTarget(reason, now)) return false;
    const { itemId, targetId } = idsOf(reason);
    if (itemId !== '') {
      const item = this.deps.items.get(itemId);
      if (item === null || !item.enabled) return false;
      if (targetId !== '' && !item.targetIds.includes(targetId)) return false;
    }
    if (targetId !== '' && this.deps.targets.get(targetId) === null) return false;
    if (itemId === '' && targetId === '') return true;
    return !standing.some((other) => {
      if (other.key === reason.key) return false;
      const ids = idsOf(other);
      return ids.itemId === itemId && ids.targetId === targetId;
    });
  }

  /**
   * Etappe 7 (its Design 4.9 „Erledigt-Sätze"): a reason of a target ended because the target shows it fixed now, not
   * because the target is no longer ticked or was removed, or another reason of the target took its place. True for every
   * other code. target_taken_over only after „Hier weiter sichern" (taken_over_at empty, the target there); check_failed
   * only with a check in order; check_overdue only with a complete round within CHECK_OVERDUE_MS; prune_failing and
   * app_settings_failing only after one that succeeded (the counter 0). other_writer has no sentence (notifyTexts.done).
   */
  private fixedAtTarget(reason: StatusReason, now: Date): boolean {
    switch (reason.code) {
      case 'target_taken_over': {
        const target = this.deps.targets.get(reason.targetId);
        return target !== null && target.takenOverAt === null;
      }
      case 'check_failed': return this.deps.targets.check(reason.targetId)?.result === 'ok';
      case 'check_overdue': {
        const row = this.deps.targets.check(reason.targetId);
        return row !== null && row.lastCompleteAt !== null && !checkOverdue(row, now);
      }
      case 'prune_failing': return this.deps.targets.get(reason.targetId)?.pruneFailures === 0;
      case 'app_settings_failing': return this.deps.targets.get(reason.targetId)?.appSettingsFailures === 0;
      default: return true;
    }
  }

  /** Design 7.1: a finished run as an event for a channel, or null. */
  private eventOf(run: StoredRunDetail, choices: NotifyChoices, now: Date, lang: Lang): NotifyEvent | null {
    const began = run.startedAt ?? run.queuedAt;
    const format = formatFor(lang);
    const day = format.dayWord(began, now);
    const start = format.formatTimeOfDay(began);
    switch (run.kind) {
      case 'backup':
        // With „nach jedem Backup" an interrupted run is told among the runs (as the same sentence when alone).
        return run.result === 'interrupted' && choices.onWarnings && !choices.afterRuns ? { kind: 'interrupted', level: 'warning', day, start } : null;
      case 'restore':
      case 'download':
        return run.result === 'error' && choices.onErrors ? { kind: 'restore_failed', level: 'error', day, start } : null;
      case 'prune': {
        const target = run.scope.kind === 'target' ? this.deps.targets.get(run.scope.targetId)?.name ?? null : null;
        if (run.result === 'error' && choices.onErrors) return { kind: 'prune_failed', level: 'error', target, day, start };
        if (run.result === 'warning' && choices.onWarnings) return { kind: 'prune_warning', level: 'warning', target, day, start };
        return null;
      }
      case 'delete':
      case 'delete_states':
        return run.result === 'error' && choices.onErrors ? { kind: 'delete_failed', level: 'error', day, start } : null;
      case 'recovery': {
        if (!choices.onWarnings) return null;
        const startFailed = run.steps.some((step) => step.code === 'container_start_failed' || step.code === 'vm_start_failed');
        if (this.madeAtStart(run)) return { kind: 'recovery', level: 'warning', day, start, startFailed, atStart: true };
        // Later runs (a container started late, a VM that shut down late) are told only when they started something.
        if (!run.steps.some((step) => STARTED_STEPS.has(step.code))) return null;
        return { kind: 'recovery', level: 'warning', day, start, startFailed, atStart: false };
      }
      case 'notify':
        return null;
      // Etappe 7 (its Design 4.9 „Ereignisse"): never an event. What a check finds the standing reason check_failed tells;
      // an unfinished check nobody tells (it goes on next time; left lying, check_overdue comes after 45 days).
      case 'check':
      case 'connect':
        return null;
    }
  }

  /** A run queued while the app made its start: from appStartedAt up to the start of the notifier. */
  private madeAtStart(run: StoredRunDetail): boolean {
    const began = this.deps.appStartedAt?.getTime();
    const queued = Date.parse(run.queuedAt);
    return began !== undefined && this.startedAt !== null && queued >= began && queued <= this.startedAt;
  }

  /** A backup run as a line of a message (Design 8.2 „Laufzeile"). */
  private runLineOf(run: StoredRunDetail, now: Date, lang: Lang): RunLine {
    const began = run.startedAt ?? run.queuedAt;
    const format = formatFor(lang);
    const namesOf = (level: RunStep['level']) => [
      ...new Set(run.steps.filter((step) => step.level === level && step.itemName !== null).map((step) => step.itemName!)),
    ];
    const scope = run.scope.kind === 'item' ? 'item' : run.scope.kind === 'target' ? 'target' : null;
    const scopeName = run.scope.kind === 'item'
      ? this.deps.items.get(run.scope.itemId)?.name ?? null
      : run.scope.kind === 'target' ? this.deps.targets.get(run.scope.targetId)?.name ?? null : null;
    return {
      result: run.result ?? 'interrupted', trigger: run.trigger, scope, scopeName,
      day: format.dayWord(began, now), start: format.formatTimeOfDay(began), end: format.formatTimeOfDay(run.finishedAt ?? began),
      itemCount: run.itemCount, newBytes: run.newBytes, errorNames: namesOf('error'), warningNames: namesOf('warning'),
    };
  }
}
