import type { AreaKind, RunStep, Schedule, StepCode, StepLevel } from '../api-types.ts';
import { limitSignal, type Limits, TimeLimitError } from '../limits.ts';
import { kindTagOf, ResticError, type ResticClient } from '../restic/client.ts';
import type { SnapshotInfo } from '../restic/parse.ts';
import type { Item } from '../store/items.ts';
import type { PairStore } from '../store/pairs.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import type { CopyOrder, CourseNote } from './copy-course.ts';
import { copySource, countingState, type EntryFacts, type EntryPlan } from './copy-plan.ts';

// What a run reads before it plans a container or a VM (CP36), and the steps of the plan (Design 3, CL1); the plan of
// a begun first copy in the run `uploads` (Design 5, CP42).

export interface FactsDeps {
  targets: Pick<TargetStore, 'get' | 'list'>;
  pairs: Pick<PairStore, 'get'>;
  restic: Pick<ResticClient, 'listStates'>;
  targetService: Pick<TargetService, 'access'>;
  limits: Limits;
  /** Etappe 9 (Design 5): kindPlan(target, kind, …).schedule, the rhythm of `kind` in the target; null: beschädigt. */
  schedule(target: Target, kind: AreaKind): Schedule | null;
  now(): Date;
  log(line: string): void;
}

/** The kind of an error for the log: never the text of restic (it may quote an address or a configuration). */
function errorKind(err: unknown): string {
  if (err instanceof ResticError) return `${err.kind}${err.exitCode === null ? '' : `, exit code ${err.exitCode}`}`;
  if (err instanceof TimeLimitError) return `Zeitgrenze nach ${Math.ceil(err.limitMs / 1000)} s`;
  return err instanceof Error ? err.name : typeof err;
}

/**
 * Liest, was planEntry braucht (CP36); wirft nie für eine Liste von restic: eine Liste, die nicht gelesen werden kann,
 * ist null (ein Fehler des Speichers beim Lesen der Ziele oder Paare wirft). Tags: kindTagOf, item-<id>.
 * Die Liste eines Ziels T aus run nur, wenn die Liste der Quelle gelesen wurde und pair(T).lastSnapshotId gesetzt ist:
 * nur dann sieht planEntry sie an (Review M1).
 * Eine erreichte Quelle, deren Paar kein lastSnapshotId hat, hat die Liste [] (darin kann nichts zählen; restic wird
 * nicht gefragt). null heißt für planEntry nur: nicht erreicht, oder die Liste konnte nicht gelesen werden (Review 11 M7).
 */
export async function entryFacts(
  deps: FactsDeps, item: Item, run: readonly Target[], sourceReached: boolean, signal: AbortSignal,
): Promise<EntryFacts> {
  const targets = deps.targets.list();
  const source = copySource(item, targets);
  const lists = new Map<string, readonly SnapshotInfo[] | null>();
  const tags = [kindTagOf(item.kind), `item-${item.id}`];

  const read = async (target: Target): Promise<void> => {
    try {
      const repo = deps.targetService.access(target);
      lists.set(target.id, await deps.restic.listStates(repo, tags, limitSignal(deps.limits.of('countStates', target.kind), signal)));
    } catch (err) {
      lists.set(target.id, null);
      deps.log(`Kopieren: Stände von ${item.name} in ${target.name} nicht gelesen (${errorKind(err)})`);
    }
  };

  // CP36: with the source in the run (or without a source) planEntry decides without any list.
  if (source !== null && !run.some((target) => target.id === source.id)) {
    const counts = sourceReached && (deps.pairs.get(item.id, source.id)?.lastSnapshotId ?? null) !== null;
    if (counts) await read(source);
    // Reached without a state its pair counts: nothing in it can count (source_no_state, CL1), no list of a target either.
    else if (sourceReached) lists.set(source.id, []);
    if (counts && (lists.get(source.id) ?? null) !== null) {
      for (const target of run) {
        if ((deps.pairs.get(item.id, target.id)?.lastSnapshotId ?? null) !== null) await read(target);
      }
    }
  }

  const byId = new Map(targets.map((target) => [target.id, target]));
  return {
    item, targets, run, sourceReached,
    pair: (targetId) => deps.pairs.get(item.id, targetId),
    states: (targetId) => lists.get(targetId) ?? null,
    // A copy is too old by the rhythm of the entry's kind in the receiving target (Etappe 9, Design 5).
    schedule: (targetId) => {
      const target = byId.get(targetId) ?? deps.targets.get(targetId);
      return target === null ? null : deps.schedule(target, item.kind);
    },
    now: deps.now(),
  };
}

export interface DecisionRecord {
  step(itemName: string, level: StepLevel, code: StepCode, data: RunStep['data']): void;
  /** Das Paar ist rot (lastResult error), sein letzter Erfolg bleibt. */
  red(item: Item, targetId: string): void;
}

/** The name of a target for a step; null when the store holds it no longer. */
function nameOf(target: (id: string) => Target | null, id: string | null): string | null {
  return id === null ? null : (target(id)?.name ?? null);
}

/** Vor jedem Anhalten: copy_direct je direct mit Grund, copy_present, copy_first_refused (Paar rot), copy_waiting_source; vm: 1 bei einer VM. */
export function recordPlan(record: DecisionRecord, item: Item, plan: EntryPlan, target: (id: string) => Target | null): void {
  const vm: RunStep['data'] = item.kind === 'vms' ? { vm: 1 } : {};
  const sourceName = nameOf(target, plan.sourceId);
  for (const pair of plan.pairs) {
    const dest = target(pair.targetId);
    // A target the store no longer holds gets no step (as today).
    if (dest === null) continue;
    const where = { targetName: dest.name, targetKind: dest.kind };
    switch (pair.kind) {
      case 'direct': {
        // The source itself (or no source at all, CP14): backed up directly as before, no step.
        if (pair.reason === null) break;
        const data: RunStep['data'] = { sourceName, ...where, reason: pair.reason, ...vm };
        if (pair.reason === 'source_too_old' && pair.stateTime !== undefined) data['stateTime'] = pair.stateTime;
        if (pair.reason === 'group' && pair.by !== undefined) data['by'] = pair.by;
        record.step(item.name, 'info', 'copy_direct', data);
        break;
      }
      case 'present':
        record.step(item.name, 'info', 'copy_present', { ...where, stateTime: pair.stateTime });
        break;
      case 'refused': {
        const data: RunStep['data'] = { sourceName, ...where, reason: pair.reason, ...vm };
        if (pair.reason === 'source_too_old' && pair.stateTime !== undefined) data['stateTime'] = pair.stateTime;
        record.step(item.name, 'error', 'copy_first_refused', data);
        record.red(item, pair.targetId);
        break;
      }
      case 'waiting':
        record.step(item.name, 'info', 'copy_waiting_source', { sourceName, ...where });
        break;
      case 'copy':
        break;
    }
  }
}

/** Die Schritte aus DirectCourse.ended (copy_first_refused: Paar rot). */
export function recordNotes(record: DecisionRecord, item: Item, notes: readonly CourseNote[], target: (id: string) => Target | null): void {
  const vm: RunStep['data'] = item.kind === 'vms' ? { vm: 1 } : {};
  for (const note of notes) {
    const dest = target(note.targetId);
    if (dest === null) continue;
    const data: RunStep['data'] = {
      sourceName: nameOf(target, note.sourceId), targetName: dest.name, targetKind: dest.kind, reason: note.reason, ...vm,
    };
    if (note.code === 'copy_direct') {
      record.step(item.name, 'info', 'copy_direct', data);
    } else {
      record.step(item.name, 'error', 'copy_first_refused', data);
      record.red(item, note.targetId);
    }
  }
}

/** Lauf `uploads` (Design 5, CP42): kopieren, was Q jetzt zählt, ohne Frische; nie anhalten. */
export function resumePlan(facts: EntryFacts, targetId: string):
  | { kind: 'copy'; order: CopyOrder } | { kind: 'waiting'; sourceId: string } | { kind: 'none' } {
  const source = copySource(facts.item, facts.targets);
  // CP42: the target is the source now, or the entry has none: nothing; the next run of the target decides.
  if (source === null || source.id === targetId) return { kind: 'none' };
  const counting = countingState(facts.pair(source.id), facts.states(source.id));
  if (counting === null) return { kind: 'waiting', sourceId: source.id };
  return {
    kind: 'copy',
    order: { itemId: facts.item.id, sourceId: source.id, targetId, state: { id: counting.id, time: counting.time } },
  };
}
