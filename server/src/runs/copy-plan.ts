import type { CopyDirectReason, Schedule } from '../api-types.ts';
import { MANUAL_RHYTHM_MS } from '../limits.ts';
import { overdueAfterMs } from '../overview/pairs.ts';
import type { SnapshotInfo } from '../restic/parse.ts';
import { newestFirst } from '../restore/former-name.ts';
import type { Item } from '../store/items.ts';
import type { PairState } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import { compareRunOrder, isInternetKind } from '../targets/kinds.ts';
import { combinable } from '../targets/two-targets.ts';

// Pure (Teil 5, Design 2 to 4): what a run does with each pair of a container or a VM — back it up directly (with a
// stop), copy the counting state of the source into it, nothing (present), refuse (Regel E) or wait for the source
// (CL1). No database, no restic, no clock but facts.now. Times of states are compared only through Date.parse (CP23).

/** The slack overdueAfterMs adds to the gap between two due times; the rhythm is without it (CD4, CP11). */
const SLACK_MS = 12 * 3_600_000;

export type PairPlan =
  /** Direkt nach targetId, mit Anhalten. reason null: das Ziel ist die Quelle (oder es gibt keine, CP14). */
  | { kind: 'direct'; targetId: string; reason: CopyDirectReason | null; stateTime?: string; by?: string }
  /** Kopie aus sourceId. state null: der Stand entsteht erst in diesem Lauf (Quelle in R). */
  | {
    kind: 'copy'; targetId: string; sourceId: string; state: { id: string; time: string } | null;
    /** Regel E: Dürfte die App in dieses Ziel auch direkt sichern (CL11; nur planGroup liest es). */
    directAllowed: boolean;
  }
  /** T hat schon einen zählenden Stand, so jung wie der der Quelle oder jünger; stateTime: der in T. */
  | {
    kind: 'present'; targetId: string; sourceId: string; stateTime: string;
    /** Regel E: Dürfte die App in dieses Ziel auch direkt sichern (CL11; nur planGroup liest es). */
    directAllowed: boolean;
  }
  /** Regel E: weder kopieren noch direkt. stateTime nur bei source_too_old. */
  | { kind: 'refused'; targetId: string; sourceId: string; reason: CopyDirectReason; stateTime?: string }
  /** CL1: Die erste Kopie wartet auf den ersten Stand der Quelle; kein Fehler. */
  | { kind: 'waiting'; targetId: string; sourceId: string };

export interface EntryFacts {
  item: Pick<Item, 'id' | 'targetIds'>;
  /** Alle Ziele, die der Speicher hält. */
  targets: readonly Target[];
  /** R: die Ziele der Paare dieses Eintrags in diesem Lauf, die die Prüfung erreicht hat, in der Reihenfolge der Läufe. */
  run: readonly Target[];
  /** Ob der Lauf die Quelle geöffnet hat (Prüfung „erreichbar“ und unlock); nur von Belang, wenn sie nicht in run ist. */
  sourceReached: boolean;
  pair(targetId: string): PairState | null;
  /** Die Stände des Eintrags in diesem Ziel (listStates mit kind-… und item-…); null: nicht gelesen oder gescheitert. */
  states(targetId: string): readonly SnapshotInfo[] | null;
  /** Der wirksame Zeitplan des Ziels (effectiveSchedule); null: beschädigt. */
  schedule(targetId: string): Schedule | null;
  now: Date;
  /** Vorgabe: combinable aus targets/two-targets.ts (Tests geben eine andere). */
  combinable?: (source: Pick<Target, 'kind'>, dest: Pick<Target, 'kind'>) => boolean;
}

export interface EntryPlan {
  sourceId: string | null;
  /** Die Quelle ist eines der Ziele in run. */
  sourceInRun: boolean;
  /** Je Ziel aus run eines, in derselben Reihenfolge. */
  pairs: PairPlan[];
}

/** Das erste angehakte, gespeicherte Ziel nach compareRunOrder; null ohne eines (Design 2, CD1). */
export function copySource(item: Pick<Item, 'targetIds'>, targets: readonly Target[]): Target | null {
  const ticked = new Set(item.targetIds);
  return targets.filter((target) => ticked.has(target.id)).sort(compareRunOrder)[0] ?? null;
}

/** CP11: overdueAfterMs(schedule) − 12 h; manual und null: MANUAL_RHYTHM_MS. */
export function rhythmMs(schedule: Schedule | null): number {
  const overdue = schedule === null ? null : overdueAfterMs(schedule);
  return overdue === null ? MANUAL_RHYTHM_MS : overdue - SLACK_MS;
}

/** Der zählende Stand: der Eintrag der Liste mit der Kennung pair.lastSnapshotId; null ohne Paar, Kennung oder Liste. */
export function countingState(pair: PairState | null, states: readonly SnapshotInfo[] | null): SnapshotInfo | null {
  const id = pair?.lastSnapshotId ?? null;
  if (id === null || states === null) return null;
  return states.find((state) => state.id === id) ?? null;
}

/** Regel E (CD7): Direkt in target sichern darf die App, wenn es die Quelle ist, im Haus ist (!isInternetKind) oder
 *  das Paar firstComplete hat. */
export function directAllowed(target: Pick<Target, 'id' | 'kind'>, pair: PairState | null, sourceId: string | null): boolean {
  return target.id === sourceId || !isInternetKind(target.kind) || pair?.firstComplete === true;
}

/** CP15: kein Paar, oder lastResult, lastSnapshotId und upload alle null. */
export function neverTried(pair: PairState | null): boolean {
  return pair === null || (pair.lastResult === null && pair.lastSnapshotId === null && pair.upload === null);
}

/** Date.parse; a time that does not parse counts as the oldest, so it is never fresh and never newer (CP23). */
function moment(time: string): number {
  const ms = Date.parse(time);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/** Design 3: die Art jedes Paars aus run (Reihenfolge der Prüfungen in Aufgabe 4). */
export function planEntry(facts: EntryFacts): EntryPlan {
  const fits = facts.combinable ?? combinable;
  const source = copySource(facts.item, facts.targets);

  // CP14: no source (no ticked target is stored any more): every pair direct, as before Teil 5.
  if (source === null) {
    return { sourceId: null, sourceInRun: false, pairs: facts.run.map((t) => ({ kind: 'direct', targetId: t.id, reason: null })) };
  }

  const sourceId = source.id;
  const sourceInRun = facts.run.some((t) => t.id === sourceId);

  if (sourceInRun) {
    // The source is backed up directly in this run; every other target gets a copy of the state it makes.
    const pairs = facts.run.map((t): PairPlan => {
      if (t.id === sourceId) return { kind: 'direct', targetId: t.id, reason: null };
      if (!fits(source, t)) return { kind: 'direct', targetId: t.id, reason: 'not_combinable' };
      return { kind: 'copy', targetId: t.id, sourceId, state: null, directAllowed: directAllowed(t, facts.pair(t.id), sourceId) };
    });
    return { sourceId, sourceInRun, pairs };
  }

  // The source is not in this run: its counting state, read once for every target of the run.
  const sourceStates = facts.sourceReached ? facts.states(sourceId) : null;
  const sourcePair = facts.pair(sourceId);
  const counting = countingState(sourcePair, sourceStates);

  const pairs = facts.run.map((t): PairPlan => {
    // a. CP13: a target that cannot be opened together with the source is a second source: direct, Regel E aside.
    if (!fits(source, t)) return { kind: 'direct', targetId: t.id, reason: 'not_combinable' };

    let reason: CopyDirectReason;
    let stateTime: string | undefined;
    if (!facts.sourceReached) reason = source.kind === 'usb' ? 'source_usb_missing' : 'source_unreachable';
    else if (sourceStates === null) reason = 'source_unreachable'; // CP12
    else if (counting === null) reason = 'source_no_state';
    else if (facts.now.getTime() - moment(counting.time) >= rhythmMs(facts.schedule(t.id))) {
      reason = 'source_too_old';
      stateTime = counting.time;
    } else {
      // f. Fresh: nothing to do when T already counts a state as young or younger (CP12: no list of T, no check).
      const inTarget = countingState(facts.pair(t.id), facts.states(t.id));
      const allowed = directAllowed(t, facts.pair(t.id), sourceId);
      if (inTarget !== null && moment(inTarget.time) >= moment(counting.time)) {
        return { kind: 'present', targetId: t.id, sourceId, stateTime: inTarget.time, directAllowed: allowed };
      }
      return { kind: 'copy', targetId: t.id, sourceId, state: { id: counting.id, time: counting.time }, directAllowed: allowed };
    }

    // Regel E (CD7), CL1.
    if (directAllowed(t, facts.pair(t.id), sourceId)) {
      return stateTime === undefined
        ? { kind: 'direct', targetId: t.id, reason }
        : { kind: 'direct', targetId: t.id, reason, stateTime };
    }
    if (reason === 'source_no_state' && neverTried(sourcePair)) return { kind: 'waiting', targetId: t.id, sourceId };
    return stateTime === undefined
      ? { kind: 'refused', targetId: t.id, sourceId, reason }
      : { kind: 'refused', targetId: t.id, sourceId, reason, stateTime };
  });
  return { sourceId, sourceInRun, pairs };
}

/** Mindestens ein Paar ist direct: Nur dann wird angehalten bzw. heruntergefahren. */
export function needsHold(plan: EntryPlan): boolean {
  return plan.pairs.some((pair) => pair.kind === 'direct');
}

export interface GroupMemberPlan { itemId: string; name: string; plan: EntryPlan }

/** CD8, CP9, CP10, CL11: je Ziel ganz direkt, wo Regel E es erlaubt; ein Paar, das nicht direkt gesichert werden darf,
 *  bleibt Kopie. Ein Mitglied, dessen Quelle im Lauf ist, bleibt, wie es ist (Review M1): Seine anderen Ziele werden
 *  ohnehin Kopien des Stands aus diesem Anhalten. Gleiche Reihenfolge, neue Pläne. */
export function planGroup(members: readonly GroupMemberPlan[]): GroupMemberPlan[] {
  // Per target: the name of the first member (in the given order) that is backed up directly into it.
  const directBy = new Map<string, string>();
  for (const member of members) {
    for (const pair of member.plan.pairs) {
      if (pair.kind === 'direct' && !directBy.has(pair.targetId)) directBy.set(pair.targetId, member.name);
    }
  }
  return members.map((member) => ({
    itemId: member.itemId,
    name: member.name,
    plan: {
      sourceId: member.plan.sourceId,
      sourceInRun: member.plan.sourceInRun,
      pairs: member.plan.pairs.map((pair): PairPlan => {
        const by = directBy.get(pair.targetId);
        // CP10: refused and waiting stay; direct stays as it is. CL11: a copy that Regel E forbids to back up directly
        // stays a copy (the group is mixed in T for this run). M1: with its source in the run, the member is backed up
        // into the source within this hold and T gets a copy of that state (CP33 would turn a `group` direct into the
        // same copy, after a step that said otherwise); after a failure there its waiting copy turns direct anyway.
        if (by === undefined || member.plan.sourceInRun || (pair.kind !== 'copy' && pair.kind !== 'present') || !pair.directAllowed) {
          return structuredClone(pair);
        }
        return { kind: 'direct', targetId: pair.targetId, reason: 'group', by };
      }),
    },
  }));
}

/** CP24: der jüngste Stand mit original === sourceStateId; null ohne. */
export function findCopy(states: readonly SnapshotInfo[], sourceStateId: string): SnapshotInfo | null {
  return states.filter((state) => state.original === sourceStateId).sort(newestFirst)[0] ?? null;
}
