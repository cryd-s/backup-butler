import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  CheckPercent, FailureReason, LiveRun, RunScope, RunStep, RunTrigger, StepCode, StepLevel, TargetCheckView,
} from '../api-types.ts';
import { CHECK_EVERY_MS, limitSignal, limitStruck, uploadLimitKib, type Limits } from '../limits.ts';
import { ResticError, type RepoAccess, type ResticClient } from '../restic/client.ts';
import type { CheckSummary } from '../restic/parse.ts';
import type { PairStore } from '../store/pairs.ts';
import type { CheckDamage, Target, TargetCheckRow, TargetStore } from '../store/targets.ts';
import type { TrialResult } from '../store/trials.ts';
import { isInternetKind } from '../targets/kinds.ts';

// Checking a target once a month in parts (Etappe 7, Design 4.3 to 4.8): restic check reads the structure of the
// target and one group of its packs per part (--read-data-subset=<g+1>/100). A round has `percent` parts and turns
// the groups on by `percent` when it is complete; a part that ends any other way than well leaves the round where it
// was, and the next fitting run goes on from there. Nothing here repairs, removes or writes at the target but the
// lock of check itself. A finding is read a second time before it counts (PD13); before a round the states are
// counted, and with fewer than expected nothing is checked (PD14). Which run checks which target says checkRule.

/**
 * check: check now; not_due: the last complete round is younger than CHECK_EVERY_MS, or (in a run) the row says damaged;
 * held, deferred, not_this_run as in cleanUpRule.
 */
export type CheckRule = 'check' | 'not_due' | 'held' | 'deferred' | 'not_this_run';

/** How checkTargetParts ended. `cancelled`: the run's signal ended it (a cancel or a stop); the run tells which. */
export type CheckEnd = 'completed' | 'damaged' | 'incomplete' | 'paused' | 'cancelled' | 'states_missing';

/** The folder below the data folder that a check takes for its temporary files and its fresh cache (Design 4.1, N8). */
export function checkTmpDirOf(configDir: string): string {
  return path.join(configDir, 'cache', 'check');
}

/** Empties the temporary folder of a check and makes it anew, 0700. Rejects when that fails. */
export async function clearCheckTmp(tmpDir: string): Promise<void> {
  await fsp.rm(tmpDir, { recursive: true, force: true });
  await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
}

/** Where the time of the next round counts from: the beginning of the last complete round, else when the row was made. */
function dueBase(row: TargetCheckRow): string {
  return row.lastCompleteAt ?? row.createdAt;
}

/**
 * Design 4.3: lastCompleteAt (without one: createdAt) at least CHECK_EVERY_MS back, or a round begun and not complete.
 * A time that cannot be read, or one after `now` (the clock was set back), makes it due, as pruneDue does.
 */
export function checkDue(row: TargetCheckRow, now: Date): boolean {
  if (row.roundStartedAt !== null) return true;
  const since = now.getTime() - Date.parse(dueBase(row));
  if (!Number.isFinite(since) || since < 0) return true;
  return since >= CHECK_EVERY_MS;
}

/** lastCompleteAt (without one: createdAt) + CHECK_EVERY_MS; a time that cannot be read stays as it is. */
export function checkDueAt(row: TargetCheckRow): string {
  const base = Date.parse(dueBase(row));
  return Number.isFinite(base) ? new Date(base + CHECK_EVERY_MS).toISOString() : dueBase(row);
}

/**
 * Design 4.3, built as cleanUpRule. A target taken over by another server is never checked here (the route refuses it
 * before). In a run: never in `uploads`, never after the run made room, never after a cancel; a target in the house in
 * every run that reached it, one over the internet only in its own scheduled run (`{ kind: 'target' }` with the trigger
 * `schedule`, which a run caught up keeps; with or without `areas`: every scheduled run of the target counts, whatever
 * kinds it holds, E9-5); only when due, and never while the row says damaged (`not_due`, also with a
 * round open: only „Jetzt prüfen" reads it again). In a run and by hand: not in the window after an interrupted
 * run (`heldBack`, as cleanUpHeldBack), not over the internet while a first upload is begun there.
 */
export function checkRule(
  target: Target,
  row: TargetCheckRow,
  run: { trigger: RunTrigger; scope: RunScope; madeRoom: boolean; cancelled: boolean } | 'by_hand',
  context: { pairs: Pick<PairStore, 'resumable'>; now: Date; heldBack: boolean },
): CheckRule {
  if (target.takenOverAt !== null) return 'not_this_run';
  const overInternet = isInternetKind(target.kind);
  if (run !== 'by_hand') {
    if (run.cancelled || run.madeRoom || run.scope.kind === 'uploads') return 'not_this_run';
    const ownScheduledRun = run.scope.kind === 'target' && run.scope.targetId === target.id && run.trigger === 'schedule';
    if (overInternet && !ownScheduledRun) return 'not_this_run';
    // Review A2, Important 3: while the row says damaged, no run reads the target again (each would read the groups up
    // to the damage, twice without the cache); „Jetzt prüfen" is the way out and clears it with a good round.
    if (row.result === 'damaged') return 'not_due';
    if (!checkDue(row, context.now)) return 'not_due';
  }
  if (context.heldBack) return 'held';
  if (overInternet && context.pairs.resumable(target.id).length > 0) return 'deferred';
  return 'check';
}

/** Design 4.8; null without a row. The estimate of the download only over the internet, and only with a measured size. */
export function targetCheckView(target: Target, row: TargetCheckRow | null, trial: TrialResult | null = null): TargetCheckView | null {
  if (row === null) return null;
  return {
    percent: row.percent as CheckPercent,
    lastCompleteAt: row.lastCompleteAt,
    result: row.result,
    resultAt: row.resultAt,
    dueAt: checkDueAt(row),
    // Review A2, Minor 2: a percent lowered within a round must not read „12 von 5 Teilen".
    open: row.roundStartedAt === null
      ? null
      : { partsDone: row.partsDone, parts: Math.max(row.percent, row.partsDone), startedAt: row.roundStartedAt },
    damage: row.result === 'damaged' ? row.damage : null,
    downloadEstimateBytes: isInternetKind(target.kind) && target.usedBytes !== null
      ? Math.round((target.usedBytes * row.percent) / 100)
      : null,
    ...(trial === null ? {} : { trial }),
  };
}

export interface CheckDeps {
  restic: Pick<ResticClient, 'check' | 'snapshots'>;
  targets: Pick<TargetStore, 'get' | 'check' | 'beginCheckRound' | 'checkPartDone' | 'checkDamaged' | 'checkCompleted'>;
  access: (target: Target) => RepoAccess;
  limits: Limits;
  /** checkTmpDirOf(configDir): emptied before each part; never the normal cache of a target. */
  tmpDir: string;
  /** Records a step of the run, without an entry's name. */
  step: (level: StepLevel, code: StepCode, data: RunStep['data']) => void;
  /** Told the part being checked before it begins, and null once the check of the target is over. */
  live: (checking: NonNullable<LiveRun['checkTarget']> | null) => void;
  /**
   * The queue (Design 4.6): told true right before each part and false after it. Gives the signal it aborts to make
   * room for another job (aborted already when one waits); null when nothing is watching.
   */
  checking?: (on: boolean) => AbortSignal | null;
  /** One line for the log; never restic's text. */
  log?: (line: string) => void;
}

/** How one reading of a part ended. */
type Reading =
  | { kind: 'ok' }
  | { kind: 'finding'; summary: CheckSummary }
  | { kind: 'paused' }
  | { kind: 'aborted' }
  | { kind: 'failed'; reason: FailureReason; limitMs: number | null };

/** The reason a failure of restic names; a cancel restic did not get from this run, and Google's daily limit, are `other`. */
function reasonOf(err: unknown): { reason: FailureReason; limitMs: number | null } {
  if (!(err instanceof ResticError)) return { reason: 'other', limitMs: null };
  const reason: FailureReason = err.kind === 'cancelled' || err.kind === 'upload_limit' ? 'other' : err.kind;
  return { reason, limitMs: err.limitMs };
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

/**
 * Design 4.4 (with N8 to N10): the parts of a round at `target`, from parts_done on. Counts the states first; with fewer
 * than expected it checks nothing (check_states_missing). Begins a round when none is open. Each part k reads the group
 * (next_group + k) mod 100, the first part of a round without the cache, the next with it, over the internet with a
 * limit at the target's limit (--limit-download), each within limits.checkPartMs. A finding is read a second time
 * (without the cache): only two findings make `damaged` (check_damaged), one alone is check_retried. Any other failure
 * is check_incomplete with its reason, the round stays. A job that asks for room pauses the part (check_paused), the
 * round stays. `signal` (the run's cancel and stop) ends it as `cancelled`, without a step. Never rejects.
 */
export async function checkTargetParts(deps: CheckDeps, target: Target, now: () => Date, signal: AbortSignal): Promise<CheckEnd> {
  const targetName = target.name;
  const started = now();
  try {
    const repo = deps.access(target);
    let found: number;
    try {
      found = (await deps.restic.snapshots(repo, [], limitSignal(deps.limits.of('countStates', target.kind), signal))).length;
    } catch (err) {
      if (signal.aborted) return 'cancelled';
      return incomplete(deps, targetName, reasonOf(err));
    }
    if (signal.aborted) return 'cancelled';
    const stored = deps.targets.get(target.id);
    if (stored === null) return 'incomplete';
    const expected = stored.expectedStates;
    if (expected !== null && found < expected) {
      deps.step('warning', 'check_states_missing', { targetName, found, expected });
      return 'states_missing';
    }
    deps.targets.beginCheckRound(target.id, started.toISOString());
    const row = deps.targets.check(target.id);
    if (row === null) return 'incomplete';
    const parts = row.percent;
    const liveStartedAt = started.toISOString();
    let partsDone = row.partsDone;
    for (let k = row.partsDone; k < parts; k += 1) {
      const subset = ((row.nextGroup + k) % 100) + 1;
      deps.live({ id: target.id, name: targetName, part: k + 1, parts, startedAt: liveStartedAt });
      let reading = await readPart(deps, target, repo, subset, k > 0, signal);
      let retried = false;
      if (reading.kind === 'finding') {
        // PD13: a disturbance of the connection must not count as damage; the same part once more, from the target.
        reading = await readPart(deps, target, repo, subset, false, signal);
        retried = true;
      }
      switch (reading.kind) {
        case 'ok':
          deps.targets.checkPartDone(target.id);
          partsDone += 1;
          if (retried) deps.step('info', 'check_retried', { targetName });
          break;
        case 'finding':
          deps.targets.checkDamaged(target.id, now().toISOString(), damageOf(reading.summary));
          deps.step('error', 'check_damaged', { targetName });
          return 'damaged';
        case 'paused':
          deps.step('info', 'check_paused', { targetName, partsDone, parts });
          return 'paused';
        case 'aborted':
          return 'cancelled';
        case 'failed':
          return incomplete(deps, targetName, reading);
      }
    }
    deps.targets.checkCompleted(target.id, now().toISOString());
    const seconds = Math.max(1, Math.round((now().getTime() - started.getTime()) / 1000));
    deps.step('info', 'checked', { targetName, percent: parts, seconds });
    return 'completed';
  } catch (err) {
    // Only what lies around restic: the store, the step. The round stays where the store has it.
    if (signal.aborted) return 'cancelled';
    try {
      deps.log?.(`Prüfen von „${targetName}“ unerwartet beendet: ${describeError(err)}`);
      return incomplete(deps, targetName, { reason: 'other', limitMs: null });
    } catch {
      return 'incomplete';
    }
  } finally {
    try {
      deps.live(null);
    } catch {
      // The end of the run tells the browsers.
    }
  }
}

/**
 * N10: restic's suggest_repair_index is false with a missing index, so it is not taken alone: the index counts as to
 * repair when restic says so, or when errors were found and no pack is named (the damage lies outside the packs).
 */
function damageOf(summary: CheckSummary): CheckDamage {
  const brokenPacks = summary.brokenPacks.length;
  return {
    errors: summary.numErrors,
    brokenPacks,
    repairIndex: summary.suggestRepairIndex || brokenPacks === 0,
  };
}

function incomplete(deps: CheckDeps, targetName: string, failed: { reason: FailureReason; limitMs: number | null }): CheckEnd {
  const data: RunStep['data'] = failed.limitMs === null
    ? { targetName, reason: failed.reason }
    : { targetName, reason: failed.reason, limitSeconds: Math.round(failed.limitMs / 1000) };
  deps.step('warning', 'check_incomplete', data);
  return 'incomplete';
}

/** Whether `signal` is aborted now: read afresh after an await (the compiler keeps an earlier check of `.aborted`). */
function abortedNow(signal: AbortSignal | null): boolean {
  return signal?.aborted === true;
}

/** One reading of the group `subset`: the temporary folder emptied first, the queue told while restic works. */
async function readPart(
  deps: CheckDeps, target: Target, repo: RepoAccess, subset: number, withCache: boolean, signal: AbortSignal,
): Promise<Reading> {
  if (signal.aborted) return { kind: 'aborted' };
  try {
    await clearCheckTmp(deps.tmpDir);
  } catch (err) {
    deps.log?.(`Prüfen: vorläufiger Ordner nicht geleert: ${describeError(err)}`);
    return { kind: 'failed', reason: 'other', limitMs: null };
  }
  const yieldSignal = deps.checking?.(true) ?? null;
  try {
    if (yieldSignal?.aborted === true) return { kind: 'paused' };
    // The target as stored now: its limit and its size may have changed since the run began.
    const stored = deps.targets.get(target.id) ?? target;
    const mbit = isInternetKind(stored.kind) ? stored.uploadLimitMbit : null;
    const request = {
      subset, withCache, tmpDir: deps.tmpDir, ...(mbit === null ? {} : { limitDownloadKib: uploadLimitKib(mbit) }),
    };
    const limited = limitSignal(deps.limits.checkPartMs(stored), signal);
    const given = yieldSignal === null ? limited : AbortSignal.any([limited, yieldSignal]);
    const result = await deps.restic.check(repo, request, given);
    if (result.ok) return { kind: 'ok' };
    // Review A2, Important 1: a finding counts only from a call that ran to its end. restic still prints a summary with
    // num_errors 1 when it is ended (time limit, cancel, room for another job); the client throws then, and this holds
    // the same should one ever come back.
    if (given.aborted) {
      if (signal.aborted) return { kind: 'aborted' };
      if (abortedNow(yieldSignal)) return { kind: 'paused' };
      return { kind: 'failed', reason: 'timed_out', limitMs: limitStruck(limited) };
    }
    return { kind: 'finding', summary: result.summary };
  } catch (err) {
    if (signal.aborted) return { kind: 'aborted' };
    if (yieldSignal?.aborted === true) return { kind: 'paused' };
    return { kind: 'failed', ...reasonOf(err) };
  } finally {
    deps.checking?.(false);
  }
}
