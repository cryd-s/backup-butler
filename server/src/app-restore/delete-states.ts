import type { AreaKind, FailureReason, RunResult, RunStep, StepCode, StepLevel } from '../api-types.ts';
import { LIMITS, limitSignal, limitStruck, type Limits } from '../limits.ts';
import { kindTagOf, ResticError, StatesCheckError, type EntryTags, type ResticClient, type SnapshotInfo } from '../restic/client.ts';
import { statesCheck } from '../restic/states-check.ts';
import { formerName } from '../restore/former-name.ts';
import type { ReadGate } from '../restore/gate.ts';
import type { RunEvents } from '../runs/events.ts';
import { locksSuspect, resticDetail } from '../runs/runner.ts';
import { statesHostOf } from '../store/app-identity.ts';
import type { ItemStore } from '../store/items.ts';
import type { PairStore } from '../store/pairs.ts';
import type { RunStore } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { isInternetKind } from '../targets/kinds.ts';
import type { TargetHealth, TargetService } from '../targets/service.ts';

// Deleting single states of a folder at one target (Spec 3.4, steps 5 to 11): the exclusive work behind the double
// confirmation. A state deleted here is gone for good, so the work deletes exactly the ticked states and nothing at all
// when it cannot prove that: the gate of the target is closed for readers, the target is checked, the states are read
// fresh, and only forgetStates deletes, after it has found every id again with both tags and this server's host.

export interface DeleteStatesRequest {
  targetId: string; itemId: string; ids: string[]; emptyConfirmed: boolean;
  /** The area of the entry (its states carry kind-folder or kind-docker); missing: folders. A container's states are deleted by kind-docker only. */
  area?: AreaKind;
  /** App-Ordner: undefined (Name schon in der Route verglichen); entfernter Ordner: der getippte Name (Q4, Regel 23). */
  formerName?: string;
}

export type DeleteStatesEnd =
  | { ok: true; deleted: number; remaining: number; spaceFreedBy: 'next_run' | 'own_scheduled_run' }
  | {
    ok: false; code: 'not_found' | 'target_unreachable' | 'target_timed_out' | 'states_changed' | 'states_other_host'
      | 'last_state_unconfirmed' | 'name_mismatch' | 'states_not_deleted' | 'states_partly_deleted';
  };

export interface DeleteStatesDeps {
  items: Pick<ItemStore, 'get'>; pairs: Pick<PairStore, 'get' | 'update'>; targets: Pick<TargetStore, 'get' | 'addExpectedStates'>;
  runs: RunStore; events: RunEvents; settings: Pick<SettingsStore, 'get'>; serverName: string; gate: ReadGate;
  targetService: Pick<TargetService, 'access' | 'check'>; restic: Pick<ResticClient, 'unlock' | 'listStates' | 'forgetStates'>;
  limits?: Limits; log?: (line: string) => void; now?: () => Date;
  /**
   * Design 2.6: the name of the states (--host). Without it statesHostOf(settings, serverName): hostName(serverName) as
   * before while states_host is not set (the route of „Stände löschen" gives none).
   */
  statesHost?: () => string;
}

type Refused = 'states_changed' | 'states_other_host' | 'last_state_unconfirmed' | 'name_mismatch';
type Failed = Extract<DeleteStatesEnd, { ok: false }>['code'];

/** How the work ended: the answer, the result of the run, and the one step that tells a failure (none for success). */
interface Ending {
  end: DeleteStatesEnd;
  result: RunResult;
  step: { level: StepLevel; code: StepCode; data: RunStep['data']; detail: string | null } | null;
}

const UNREACHABLE: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null };
const DETAIL_MAX = 2000;
const HOST_LINE = 'Stände löschen: ein Stand trägt einen anderen Rechnernamen';

/** A limit in whole seconds, as the data of a step names it. */
function secondsOf(limitMs: number): number {
  return Math.round(limitMs / 1000);
}

/** The name, and the kind of a restic error: never a message, never restic's output. */
function errorName(err: unknown): string {
  if (err instanceof ResticError) return `${err.name} (${err.kind})`;
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : `kein Error-Objekt (${typeof err})`;
}

/** A time as stored (toISOString); a time that cannot be read stays as restic wrote it. */
function isoTime(time: string): string {
  const ms = Date.parse(time);
  return Number.isNaN(ms) ? time : new Date(ms).toISOString();
}

function tagsOf(itemId: string, area: AreaKind = 'folders'): EntryTags {
  return [kindTagOf(area), `item-${itemId}`];
}

/**
 * missing and tags: the states changed; host: a state of another server (or of this one under a former name), also told
 * in the log (M11); name: the typed name does not fit.
 */
function refusalOf(rule: StatesCheckError['rule']): Refused {
  if (rule === 'name') return 'name_mismatch';
  return rule === 'host' ? 'states_other_host' : 'states_changed';
}

/**
 * Für check-delete (Aufgabe 6): statesCheck (Aufgabe 1, F-m5) an einer frisch gelesenen Liste, ohne zu löschen;
 * remaining zählt nur Stände dieses Rechners (F-m15). `times`: the times of the ticked states in the order of `ids`,
 * as stored (toISOString).
 */
export function checkStates(
  states: readonly SnapshotInfo[], itemId: string, ids: readonly string[], expect: { host: string; name?: string },
  area: AreaKind = 'folders',
): { ok: true; remaining: number; times: string[] } | { ok: false; rule: StatesCheckError['rule'] } {
  const check = statesCheck(states, tagsOf(itemId, area), ids, expect);
  if (!check.ok) return { ok: false, rule: check.rule };
  return { ok: true, remaining: check.remaining.length, times: check.checked.map((state) => isoTime(state.time)) };
}

/**
 * Die Arbeit für queue.exclusive. Verwirft nie; zeichnet immer auf (außer bei `not_found`: dann geschieht nichts).
 * `signal` aborts only when the app stops. Order: the target (and for a folder of the app the folder) read anew; the
 * gate closed; the run recorded; then under one limit (`forgetAll` of the kind) the check, the unlock, the fresh list
 * with the check of the ids and whether a state of this host would remain, and forgetStates. The gate opens again
 * whatever happened. The expected number of states and the pair change only after forget ended with exit code 0.
 */
export async function deleteStates(deps: DeleteStatesDeps, request: DeleteStatesRequest, signal: AbortSignal): Promise<DeleteStatesEnd> {
  const log = (line: string): void => {
    try {
      deps.log?.(line);
    } catch {
      // Nothing is left to tell.
    }
  };
  const former = request.formerName !== undefined;
  let target: Target | null;
  let itemName: string | null;
  try {
    // Read again inside the work: what the request named may have gone meanwhile (F-m15). A removed folder must be
    // one: should the app have a folder with this id, the pair would not follow the deletion.
    target = deps.targets.get(request.targetId);
    const item = deps.items.get(request.itemId);
    if (target === null || (former ? item !== null : item === null || item.kind !== (request.area ?? 'folders'))) return { ok: false, code: 'not_found' };
    // A removed folder is named only once the fresh list proves its name: never by the name as typed (F-m18).
    itemName = item?.name ?? null;
  } catch (err) {
    log(`Stände löschen: Ziel oder Ordner nicht lesbar: ${errorName(err)}`);
    return { ok: false, code: 'states_not_deleted' };
  }

  const targetId = target.id;
  await deps.gate.close(targetId);
  try {
    return await recorded(deps, request, signal, target, itemName, log);
  } catch (err) {
    // Only the log itself can fail here: whatever the work did is told by its run, as far as it could be written.
    log(`Stände löschen unerwartet beendet: ${errorName(err)}`);
    return { ok: false, code: 'states_not_deleted' };
  } finally {
    deps.gate.open(targetId);
  }
}

/** The run of the work: added and begun, its steps, finished whatever the work ended with. Throws only when it cannot be added. */
async function recorded(
  deps: DeleteStatesDeps, request: DeleteStatesRequest, signal: AbortSignal, target: Target, itemName: string | null,
  log: (line: string) => void,
): Promise<DeleteStatesEnd> {
  const runId = deps.runs.add('manual', { kind: 'item', itemId: request.itemId }, 'delete_states');
  /**
   * Every step names the folder: a removed folder by the name derived from the fresh list once it is read (F-m18),
   * before that by none.
   */
  let name = itemName;
  const addStep = (level: StepLevel, code: StepCode, data: RunStep['data'], detail: string | null = null): void => {
    try {
      deps.runs.addStep(runId, { itemName: name, level, code, data, detail });
    } catch (err) {
      log(`Stände löschen ${runId}: Schritt nicht aufgezeichnet: ${errorName(err)}`);
    }
  };

  let ending: Ending;
  try {
    deps.runs.begin(runId, { itemCount: 1, areas: [request.area ?? 'folders'] });
    deps.events.emit({ type: 'changed', what: 'runs' });
    ending = await work(deps, request, signal, target, log, {
      step: addStep,
      named: (derived) => {
        if (derived !== null && derived !== '') name = derived;
      },
    });
  } catch (err) {
    // Around restic: the store, the log. Nothing was deleted unless the step says so.
    log(`Stände löschen unerwartet beendet: ${errorName(err)}`);
    ending = {
      end: { ok: false, code: 'states_not_deleted' }, result: 'error',
      step: { level: 'error', code: 'delete_failed', data: { reason: 'other', targetName: target.name, forgetBegan: 0 }, detail: null },
    };
  }
  if (ending.step !== null) addStep(ending.step.level, ending.step.code, ending.step.data, ending.step.detail);
  try {
    deps.runs.finish(runId, ending.result, { newBytes: 0, itemCount: 1, areas: [request.area ?? 'folders'] });
  } catch (err) {
    log(`Stände löschen ${runId} konnte nicht abgeschlossen werden: ${errorName(err)}`);
  }
  for (const what of ['overview', 'runs', 'targets'] as const) deps.events.emit({ type: 'changed', what });
  return ending.end;
}

/** Steps 6 to 10 at the target, all under one limit. Records the steps of a success itself; a failure is returned. */
async function work(
  deps: DeleteStatesDeps, request: DeleteStatesRequest, signal: AbortSignal, target: Target, log: (line: string) => void,
  run: { step(level: StepLevel, code: StepCode, data: RunStep['data']): void; named(derived: string | null): void },
): Promise<Ending> {
  const limits = deps.limits ?? LIMITS;
  const now = deps.now ?? (() => new Date());
  const limitMs = limits.of('forgetAll', target.kind);
  // It aborts at its time even after the work has ended; nothing listens to it.
  const bounded = limitSignal(limitMs, signal);
  const targetName = target.name;
  const host = deps.statesHost?.() ?? statesHostOf(deps.settings, deps.serverName);
  const tags = tagsOf(request.itemId, request.area);
  const failed = (code: Failed, result: RunResult, level: StepLevel, stepCode: StepCode, data: RunStep['data'], detail: string | null = null): Ending =>
    ({ end: { ok: false, code }, result, step: { level, code: stepCode, data, detail } });
  const refused = (code: Refused): Ending =>
    failed(code, 'error', 'error', 'delete_failed', { reason: 'other', targetName, refused: code, forgetBegan: 0 });
  const limitLine = (): void => log(`Zeitgrenze: Stände löschen nach ${secondsOf(limitMs)} s abgebrochen`);

  // Step 6: not reachable means not the expected target; it gets no call but the check (Regel 16).
  let health: TargetHealth;
  try {
    health = await deps.targetService.check(target.id, bounded);
  } catch {
    health = UNREACHABLE;
  }
  const kindData = { targetName, targetKind: target.kind };
  if (bounded.aborted) {
    // Read right after the check: ended by this signal, it answers not reachable without a limit of its own.
    if (limitStruck(bounded) !== null) {
      limitLine();
      return failed('target_timed_out', 'error', 'error', 'target_unreachable', { ...kindData, reason: 'timed_out', limitSeconds: secondsOf(limitMs) });
    }
    return failed('states_not_deleted', 'interrupted', 'warning', 'interrupted', {});
  }
  if (!health.reachable) {
    if (health.timedOutAfterMs === undefined) return failed('target_unreachable', 'error', 'error', 'target_unreachable', kindData);
    return failed('target_timed_out', 'error', 'error', 'target_unreachable', {
      ...kindData, reason: 'timed_out', limitSeconds: secondsOf(health.timedOutAfterMs),
    });
  }

  let deleted: { removedIds: string[]; remaining: SnapshotInfo[] };
  let times: Map<string, string | null>;
  try {
    // Regel 14: only the access of the request's target.
    const repo = deps.targetService.access(target);
    // Step 7: as "Backups löschen"; nothing works beside this, so every lock goes only in the window after a stop.
    await deps.restic.unlock(repo, { all: locksSuspect(deps.settings, now()), signal: bounded });
    // Step 8: the list fresh; the same rule as forgetStates, and whether a state of this host would remain.
    const listed = await deps.restic.listStates(repo, tags, bounded);
    if (request.formerName !== undefined) {
      run.named(formerName(listed.filter((state) => state.host === host && tags.every((tag) => state.tags.includes(tag)))));
    }
    const check = checkStates(listed, request.itemId, request.ids, { host, name: request.formerName }, request.area);
    if (!check.ok) {
      if (check.rule === 'host') log(HOST_LINE);
      return refused(refusalOf(check.rule));
    }
    if (check.remaining === 0 && !request.emptyConfirmed) return refused('last_state_unconfirmed');
    times = new Map(request.ids.map((id, index) => [id, check.times[index] ?? null]));

    // Step 9: the one call that checks every id again and deletes exactly these (Regel 15). Never prune (Regel 21).
    deleted = await deps.restic.forgetStates(repo, tags, request.ids, { host, name: request.formerName }, bounded);
  } catch (err) {
    if (err instanceof StatesCheckError) {
      if (err.rule === 'host') log(HOST_LINE);
      return refused(refusalOf(err.rule));
    }
    // Step 11: forget may have removed a part once it began; the expected number stays either way (Regel 19).
    const began = err instanceof ResticError && err.command === 'forget';
    const code: Failed = began ? 'states_partly_deleted' : 'states_not_deleted';
    // Ended by this work's signal: the client names the limit timed_out, a stop cancelled.
    if (err instanceof ResticError && (err.kind === 'cancelled' || err.kind === 'timed_out') && bounded.aborted) {
      if (limitStruck(bounded) !== null) {
        limitLine();
        if (began) return failed(code, 'error', 'error', 'delete_timed_out', { targetName, limitSeconds: secondsOf(limitMs) });
        return failed(code, 'error', 'error', 'delete_failed', { reason: 'timed_out', targetName, forgetBegan: 0, limitSeconds: secondsOf(limitMs) });
      }
      if (signal.aborted) return failed(code, 'interrupted', 'warning', 'interrupted', {});
    }
    log(`Stände ließen sich nicht löschen: ${errorName(err)}`);
    const reason: FailureReason = err instanceof ResticError ? (err.kind === 'cancelled' ? 'other' : err.kind) : 'other';
    // restic's words (or an error's message) only for a target on a path: for any other they can quote its address (Regel 22).
    const detail = resticDetail(target.kind, err instanceof ResticError ? err.detail : describeError(err))?.slice(0, DETAIL_MAX) ?? null;
    // A limit of the client (the silence) is named with its seconds, as every other app limit.
    const data: RunStep['data'] = { reason, targetName, forgetBegan: began ? 1 : 0 };
    if (err instanceof ResticError && (err.kind === 'timed_out' || err.kind === 'stalled') && err.limitMs !== null) {
      data.limitSeconds = secondsOf(err.limitMs);
    }
    return failed(code, 'error', 'error', 'delete_failed', data, detail);
  }

  // Step 10, exit code 0: outside the try above, so that nothing after the deletion is ever told as "nothing deleted".
  const { removedIds, remaining } = deleted;
  for (const id of removedIds) run.step('info', 'state_deleted', { targetName, stateTime: times.get(id) ?? null });
  run.step('info', 'states_deleted', { count: removedIds.length, targetName });
  try {
    // Regel 19: exactly by the states removed.
    deps.targets.addExpectedStates(target.id, -removedIds.length);
  } catch (err) {
    log(`Stände löschen: Zahl der Stände nicht nachgeführt: ${errorName(err)}`);
  }
  // forgetStates gives only this host's states; checked again, so that no other host's state counts (F-m15).
  const ours = remaining.filter((state) => state.host === host);
  if (request.formerName === undefined) {
    try {
      followPair(deps, request.itemId, target.id, ours);
    } catch (err) {
      log(`Stände löschen: Paar nicht nachgeführt: ${errorName(err)}`);
    }
  }
  return {
    end: { ok: true, deleted: removedIds.length, remaining: ours.length, spaceFreedBy: isInternetKind(target.kind) ? 'own_scheduled_run' : 'next_run' },
    result: 'ok',
    step: null,
  };
}

/**
 * Regel 20: the pair follows the newest remaining state of this host; without one it waits for its first backup. The
 * upload and the hold stay as they are. Nothing without a pair row.
 */
function followPair(deps: DeleteStatesDeps, itemId: string, targetId: string, remaining: readonly SnapshotInfo[]): void {
  const pair = deps.pairs.get(itemId, targetId);
  if (pair === null) return;
  const newest = remaining[0];
  if (newest?.id === pair.lastSnapshotId) return;
  if (newest === undefined) {
    deps.pairs.update(itemId, targetId, { lastSuccessAt: null, lastSnapshotId: null, lastResult: null, lastWarning: null, firstComplete: false });
    return;
  }
  deps.pairs.update(itemId, targetId, {
    lastSnapshotId: newest.id, lastSuccessAt: new Date(newest.summary?.endedAt ?? newest.time).toISOString(),
  });
}
