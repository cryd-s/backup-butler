import type { AreaKind, Retention, Schedule } from '../api-types.ts';
import { AREA_KINDS } from '../runs/scope-areas.ts';
import { effectiveRetention } from '../store/retention.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { TargetKindRow } from '../store/target-kinds.ts';
import type { Target } from '../store/targets.ts';
import { scheduleOf } from './next.ts';

/** The setting that holds the overall schedule, as JSON. */
export const DEFAULT_SCHEDULE_SETTING = 'default_schedule';

/** The overall schedule. No value: manual. Unreadable: null (damaged). */
export function defaultSchedule(settings: Pick<SettingsStore, 'get'>): Schedule | null {
  const text = settings.get(DEFAULT_SCHEDULE_SETTING);
  if (text === null) return { kind: 'manual' };
  try {
    return scheduleOf(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * The target's own schedule (a schedule, unreadable stored text or null) or,
 * for null, the overall one; each cleaned by scheduleOf. null: damaged.
 */
export function effectiveSchedule(target: Pick<Target, 'schedule'>, overall: Schedule | null): Schedule | null {
  return target.schedule === null ? scheduleOf(overall) : scheduleOf(target.schedule);
}

/** Der Plan einer Art in einem Ziel: wirksamer Zeitplan, ob er eigen ist, Fälligkeit, wirksame Zahlen (Design 3). */
export interface KindPlan { kind: AreaKind; schedule: Schedule | null; ownSchedule: boolean; nextDueAt: string | null;
  retention: Retention; ownRetention: boolean }

/** The row given for this target and kind; one of another target or kind is a mistake of the caller (TypeError). */
function ownRow(target: Pick<Target, 'id'>, kind: AreaKind, row: TargetKindRow | null): TargetKindRow | null {
  if (row !== null && (row.targetId !== target.id || row.kind !== kind)) {
    throw new TypeError(`A row of ${row.kind} in another target, or of another kind, given for ${kind}`);
  }
  return row;
}

/**
 * Design 3: Zeitplan der Art = target_kinds.schedule ?? targets.schedule ?? Gesamtzeitplan; Zahlen der Art =
 * target_kinds.keep_* ?? targets.keep_*. nextDueAt: bei eigenem Zeitplan die der Zeile, sonst die des Ziels. A damaged
 * own schedule (text that is no schedule) is schedule null with ownSchedule true: nothing runs by plan for this kind.
 * `row`: the row of target_kinds of this target and kind, or null (TypeError for another).
 */
export function kindPlan(target: Target, kind: AreaKind, row: TargetKindRow | null, overall: Schedule | null): KindPlan {
  const own = ownRow(target, kind, row);
  const ownSchedule = own !== null && own.schedule !== null;
  return {
    kind,
    schedule: ownSchedule ? scheduleOf(own.schedule) : effectiveSchedule(target, overall),
    ownSchedule,
    nextDueAt: ownSchedule ? own.nextDueAt : target.nextDueAt,
    retention: effectiveRetention({ retention: null }, target, own),
    ownRetention: own !== null && own.retention !== null,
  };
}

/**
 * Ein Takt (Design 4): der Grundtakt (key = targetId, own = null, kinds = Arten ohne eigenen Zeitplan, auch leer) und je
 * Art mit eigenem Zeitplan einer (key = `${targetId}:${kind}`, own = kind, kinds = [kind]). schedule wie kindPlan
 * (null: beschädigt); nextDueAt, lastScheduledAt aus targets bzw. der Zeile. Reihenfolge: Grundtakt, dann AREA_KINDS.
 */
export interface Takt { key: string; own: AreaKind | null; kinds: AreaKind[]; schedule: Schedule | null;
  nextDueAt: string | null; lastScheduledAt: string | null }

/** `rows`: the rows of target_kinds of this target (TargetKindStore.list); a row of another target is a TypeError. */
export function taktsOf(target: Target, rows: readonly TargetKindRow[], overall: Schedule | null): Takt[] {
  const ownOf = new Map<AreaKind, TargetKindRow>();
  for (const row of rows) {
    const own = ownRow(target, row.kind, row)!;
    if (own.schedule !== null && !ownOf.has(own.kind)) ownOf.set(own.kind, own);
  }
  const base: Takt = {
    key: target.id, own: null, kinds: AREA_KINDS.filter((kind) => !ownOf.has(kind)),
    schedule: effectiveSchedule(target, overall), nextDueAt: target.nextDueAt, lastScheduledAt: target.lastScheduledAt,
  };
  const ofKinds = AREA_KINDS.flatMap((kind): Takt[] => {
    const row = ownOf.get(kind);
    if (row === undefined) return [];
    return [{
      key: `${target.id}:${kind}`, own: kind, kinds: [kind], schedule: scheduleOf(row.schedule),
      nextDueAt: row.nextDueAt, lastScheduledAt: row.lastScheduledAt,
    }];
  });
  return [base, ...ofKinds];
}
