import type { FailureReason, RunScope, RunTrigger, TargetKind } from '../api-types.ts';
import { LIMITS, limitSignal, type Limits } from '../limits.ts';
import { MAX_REPACK_MIB, ResticError, type RepoAccess, type ResticClient } from '../restic/client.ts';
import type { PairStore } from '../store/pairs.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { isInternetKind } from '../targets/kinds.ts';
import type { TargetHealth, TargetService } from '../targets/service.ts';

// Cleaning up a target: restic prune frees for good what no state needs any
// more. Nothing is called at the target unless the check has just found the
// target with its stored id, and nothing is pruned while fewer states are
// there than the app expects: of a target of which a part is hidden (a disk of
// a user share not mounted) prune would delete for good what the hidden states
// need. This is the only place that calls prune. Only a stop of the app ends a
// clean-up once it has begun; a cancel does not reach it. Each call at the
// target has its own time limit (limits.ts); a limit is neither a stop nor a
// cancel, and a prune it ended may have freed a part. Which run cleans up which
// target says cleanUpRule (Regel A, Spec 2.4); the count before prune is its
// fifth point.

export const PRUNE_INTERVAL_MS = 7 * 86_400_000;
/** A clean-up is due from 6.5 days on, so that a weekly run at the same hour does not miss it by minutes. */
export const PRUNE_SLACK_MS = 12 * 3_600_000;

const MIB = 1024 * 1024;
const DETAIL_MAX = 2000;
const UNREACHABLE: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null };

/** True without a time, with a time that cannot be read, with a time after `now` (the clock was set back), and from PRUNE_INTERVAL_MS - PRUNE_SLACK_MS after it on. */
export function pruneDue(lastPrunedAt: string | null, now: Date): boolean {
  if (lastPrunedAt === null) return true;
  const since = now.getTime() - Date.parse(lastPrunedAt);
  if (!Number.isFinite(since) || since < 0) return true;
  return since >= PRUNE_INTERVAL_MS - PRUNE_SLACK_MS;
}

/** What a target over the internet whose free space is not known may repack in one clean-up: 10 GiB. */
export const UNKNOWN_SPACE_REPACK_MIB = 10_240;

/**
 * min(MAX_REPACK_MIB (50 GiB, the most the space taken grows by during a clean-up), half of freeBytes in whole MiB,
 * rounded down). Without a free space: 0 in the house, UNKNOWN_SPACE_REPACK_MIB over the internet (a cloud that tells
 * none has room enough for what it holds).
 */
export function repackLimitMiB(freeBytes: number | null, kind: TargetKind): number {
  if (freeBytes === null && isInternetKind(kind)) return UNKNOWN_SPACE_REPACK_MIB;
  if (freeBytes === null || !(freeBytes > 0)) return 0;
  return Math.min(MAX_REPACK_MIB, Math.floor(freeBytes / 2 / MIB));
}

/** Over the internet less is repacked (downloaded and uploaded again): 10 % may stay unused there, 5 % elsewhere. */
export function maxUnusedPercentOf(kind: TargetKind): 5 | 10 {
  return isInternetKind(kind) ? 10 : 5;
}

/**
 * clean: clean up now; not_due: the last clean-up is less than a week ago; held: no clean-up so soon after an
 * interrupted run; deferred: a first upload is begun at the target (the run says so with prune_deferred);
 * not_this_run: this run does not clean up this target (also: another server took it over, in a run and by hand);
 * held_damaged: the last check found the target damaged (Design 4.11), the run says so with prune_held_damaged and the
 * route refuses with clean_up_damaged.
 */
export type CleanUpRule = 'clean' | 'not_due' | 'held' | 'deferred' | 'not_this_run' | 'held_damaged';

/**
 * Regel A, Punkte 1 bis 4 (Punkt 5 ist cleanUp selbst). 1: a target in the house after every run but `uploads`; one over
 * the internet only in its own scheduled run (`{ kind: 'target' }` with the trigger `schedule`, with or without `areas`:
 * every scheduled run of the target counts, whatever kinds it holds, E9-5); never a run that made room. 2: due (pruneDue), not asked by hand. Design 4.11: not after a check that found the target damaged (`checks`,
 * read now), in a run and by hand, until a later check is ok. 3: not held back (cleanUpHeldBack, given as
 * `heldBack`). 4: a target over the internet at which a first upload is begun and not complete (PairStore.resumable)
 * waits, by hand as well. Without `checks` no damage is known. Before all of them (Design 2.7, review B1 I6): a target
 * another server took over (`takenOverAt`) is that server's to clean up; nothing is removed there, not even a lock (the
 * route refuses it with target_taken_over before asking this).
 */
export function cleanUpRule(
  target: Target,
  run: { scope: RunScope; trigger: RunTrigger; yielded: boolean } | 'by_hand',
  deps: { pairs: Pick<PairStore, 'resumable'>; now: Date; heldBack: boolean; checks?: Pick<TargetStore, 'check'> },
): CleanUpRule {
  if (target.takenOverAt !== null) return 'not_this_run';
  const overInternet = isInternetKind(target.kind);
  if (run !== 'by_hand') {
    if (run.yielded || run.scope.kind === 'uploads') return 'not_this_run';
    const ownScheduledRun = run.scope.kind === 'target' && run.scope.targetId === target.id && run.trigger === 'schedule';
    if (overInternet && !ownScheduledRun) return 'not_this_run';
    if (!pruneDue(target.lastPrunedAt, deps.now)) return 'not_due';
  }
  if (deps.checks?.check(target.id)?.result === 'damaged') return 'held_damaged';
  if (deps.heldBack) return 'held';
  if (overInternet && deps.pairs.resumable(target.id).length > 0) return 'deferred';
  return 'clean';
}

export type CleanUpEnd =
  | { kind: 'done'; freedBytes: number; durationSeconds: number }
  /** `limitMs` with reason `timed_out`: the unlock or the count ran out of time. */
  | { kind: 'failed'; reason: FailureReason; detail: string; limitMs?: number }
  /** `limitMs`: the check ran out of time. */
  | { kind: 'unreachable'; limitMs?: number }
  /** `onChecked` returned false, or the signal of the check aborted during it: nothing was called at the target. */
  | { kind: 'skipped' }
  | { kind: 'stopped' }
  /** Fewer states at the target than expected: nothing was pruned, nothing stored. */
  | { kind: 'states_missing'; expected: number; found: number }
  /** prune ran out of time: it may have freed a part. The time of the last clean-up stays, so it stays due. */
  | { kind: 'timed_out'; limitMs: number };

/**
 * Design 5: a clean-up that failed (prune_failed), ran out of time (prune_timed_out) or found states missing
 * (prune_states_missing) counts one more in a row (pruneFailed, the first of the row keeps its time); one that pruned
 * clears the row. A target not reached, a clean-up that never began and a stop count neither way. Called in the run
 * and by hand; an unknown target changes nothing.
 */
export function recordPruneEnd(
  targets: Pick<TargetStore, 'pruneFailed' | 'pruneSucceeded'>, targetId: string, end: CleanUpEnd, at: string,
): void {
  switch (end.kind) {
    case 'failed':
    case 'timed_out':
    case 'states_missing':
      targets.pruneFailed(targetId, at);
      return;
    case 'done':
      targets.pruneSucceeded(targetId);
      return;
    case 'unreachable':
    case 'skipped':
    case 'stopped':
      return;
  }
}

export interface CleanUpDeps {
  targetService: Pick<TargetService, 'check' | 'access'>;
  restic: Pick<ResticClient, 'unlock' | 'snapshots' | 'prune'>;
  targets: Pick<TargetStore, 'get' | 'setLastPrunedAt' | 'setExpectedStates'>;
  now?: () => Date;
  /** Without it, LIMITS. */
  limits?: Limits;
}

export interface CleanUpOptions {
  /**
   * The signal of the check; without it, `stop`. Should it abort during the check, the clean-up ends as skipped,
   * with nothing called at the target and without `onChecked`.
   */
  checkSignal?: AbortSignal;
  /**
   * After the check: is the target reachable, and the limit when the check ran out of time; false as the answer
   * ends the clean-up as skipped.
   */
  onChecked?: (reachable: boolean, timedOutAfterMs?: number) => boolean;
  /** After the states were counted: null when none is missing, otherwise the numbers. Called once, before prune starts or instead of it. */
  onCounted?: (missing: { expected: number; found: number } | null) => void;
  /** The owner confirmed that the missing states are gone for good: the count becomes the expected number and the clean-up goes on. */
  acceptMissing?: boolean;
}

/**
 * Counts the states at the target and raises the expected number to the
 * count; a number not known yet becomes the count. Never lowers it, so that a
 * part of the target that is hidden now does not become the new normal. A
 * count that fails, also one that `signal` ended, changes nothing and is not
 * reported. Never rejects.
 */
export async function noteStateCount(
  deps: { restic: Pick<ResticClient, 'snapshots'>; targets: Pick<TargetStore, 'get' | 'setExpectedStates'> },
  targetId: string,
  repo: RepoAccess,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const found = (await deps.restic.snapshots(repo, [], signal)).length;
    const expected = deps.targets.get(targetId)?.expectedStates;
    if (expected === undefined) return;
    if (expected === null || found > expected) deps.targets.setExpectedStates(targetId, found);
  } catch {
    // The number stays; the next count tries again.
  }
}

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : `kein Error-Objekt (${typeof err})`;
}

/**
 * A call that the stop ended is `stopped`; any other failure is `failed`, a cancel not asked for by the stop as
 * `other`, one that its limit ended as `timed_out` with the limit.
 */
function failedBy(err: unknown, stop: AbortSignal): CleanUpEnd {
  if (err instanceof ResticError) {
    if (err.kind === 'cancelled' && stop.aborted) return { kind: 'stopped' };
    const reason = err.kind === 'cancelled' ? 'other' : err.kind;
    const detail = err.detail.slice(0, DETAIL_MAX);
    return err.limitMs === null ? { kind: 'failed', reason, detail } : { kind: 'failed', reason, detail, limitMs: err.limitMs };
  }
  // Name and message only: never the environment, never a file content.
  return { kind: 'failed', reason: 'other', detail: describeError(err).slice(0, DETAIL_MAX) };
}

/**
 * Never rejects. `stop` aborts only when the app stops. Order: the check
 * (with `checkSignal`, without it `stop`), `onChecked` (for a target that is
 * not reachable its answer does not count), the plain unlock, the count of the
 * states, the expected number read afresh, `onCounted`, prune. A count that
 * fails ends the clean-up as failed (or stopped) without `onCounted`: nothing
 * was counted. Each call at the target gets a fresh signal with its own limit
 * that the stop aborts as well.
 */
export async function cleanUp(
  deps: CleanUpDeps, target: Target, stop: AbortSignal, options: CleanUpOptions = {},
): Promise<CleanUpEnd> {
  const { onChecked = () => true, onCounted = () => {}, acceptMissing = false } = options;
  const checkSignal = options.checkSignal ?? stop;
  const now = deps.now ?? (() => new Date());
  const limits = deps.limits ?? LIMITS;
  try {
    let health: TargetHealth;
    try {
      health = await deps.targetService.check(target.id, checkSignal);
    } catch {
      health = UNREACHABLE;
    }
    // Ended by its signal, the check found nothing out about the target: nothing is called at it.
    if (checkSignal.aborted) return { kind: 'skipped' };
    // Not reachable means: not the expected target. Nothing is called at it, not even an unlock.
    if (!health.reachable) {
      const limitMs = health.timedOutAfterMs;
      if (limitMs === undefined) {
        onChecked(false);
        return { kind: 'unreachable' };
      }
      onChecked(false, limitMs);
      return { kind: 'unreachable', limitMs };
    }
    if (!onChecked(true)) return { kind: 'skipped' };

    const started = now();
    const repo = deps.targetService.access(target);
    try {
      // Never every lock: a live one is someone else's restic at work, and prune must not work beside it.
      // It then fails as "locked", a warning; the next run tries again.
      await deps.restic.unlock(repo, { all: false, signal: limitSignal(limits.of('unlock', target.kind), stop) });
    } catch (err) {
      // A target that does not answer in time would make the count and prune wait for their limits too.
      if (err instanceof ResticError && err.kind === 'timed_out') return failedBy(err, stop);
      // A lock that stays makes the prune fail with "locked"; that is recorded there.
      if (stop.aborted) return { kind: 'stopped' };
    }
    let found: number;
    try {
      found = (await deps.restic.snapshots(repo, [], limitSignal(limits.of('countStates', target.kind), stop))).length;
    } catch (err) {
      return failedBy(err, stop);
    }
    // Read afresh: what the app added and removed since the run began counts.
    const stored = deps.targets.get(target.id);
    if (stored === null) throw new Error('The target is no longer stored');
    const expected = stored.expectedStates;
    if (expected !== null && found < expected && !acceptMissing) {
      onCounted({ expected, found });
      return { kind: 'states_missing', expected, found };
    }
    deps.targets.setExpectedStates(target.id, found);
    onCounted(null);
    const maxRepackMiB = repackLimitMiB(health.freeBytes, target.kind);
    let freedBytes: number;
    try {
      // The limit of the target as stored now: its upload limit may have changed since the run began.
      ({ freedBytes } = await deps.restic.prune(
        repo, { maxRepackMiB, maxUnusedPercent: maxUnusedPercentOf(target.kind) }, limitSignal(limits.pruneMs(maxRepackMiB, stored), stop),
      ));
    } catch (err) {
      // It may have freed a part: no amount is claimed, the time of the last clean-up stays, and it stays due. No
      // window for removing every lock either: this app ended that restic, so its lock is stale at once (same host,
      // the process gone) and the plain unlock of the next run removes it.
      if (err instanceof ResticError && err.kind === 'timed_out' && err.limitMs !== null) {
        return { kind: 'timed_out', limitMs: err.limitMs };
      }
      return failedBy(err, stop);
    }
    // The beginning, so that a weekly run does not move on by the length of the clean-up.
    deps.targets.setLastPrunedAt(target.id, started.toISOString());
    return { kind: 'done', freedBytes, durationSeconds: Math.max(1, Math.round((now().getTime() - started.getTime()) / 1000)) };
  } catch (err) {
    // Only what lies around restic: the check's answer, the store. The time stays as it was; the next run tries again.
    return { kind: 'failed', reason: 'other', detail: describeError(err).slice(0, DETAIL_MAX) };
  }
}
