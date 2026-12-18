import { STOP_WAIT_DEFAULT_S } from '../limits.ts';
import type { ContainerStore } from '../store/containers.ts';
import type { ItemStore } from '../store/items.ts';
import type { GroupMember } from './group-run.ts';

// Groups of containers over „braucht“ and the order of stopping and starting them (Design 3 „Gruppen", 5
// „Reihenfolge", ED9, P33, P34). Pure: the needs come from a NeedsSource, the rank (rowid in items) from the caller.

/** Who a container needs and who needs it, as ids of entries in items. */
export interface NeedsSource {
  needs(itemId: string): string[];
  neededBy(itemId: string): string[];
}

/** ids: Anhalte-Reihenfolge (zuerst die Abhängigen); worked: die der Lauf sichert. */
export interface PlannedGroup {
  ids: string[];
  worked: ReadonlySet<string>;
}

function unique(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

/** Everything reachable from `start` over „braucht" in either direction (ED9), `start` first, then as found. */
export function componentOf(start: readonly string[], source: NeedsSource): string[] {
  const found = unique(start);
  const seen = new Set(found);
  for (let i = 0; i < found.length; i++) {
    const id = found[i]!;
    for (const next of [...source.needs(id), ...source.neededBy(id)]) {
      if (!seen.has(next)) {
        seen.add(next);
        found.push(next);
      }
    }
  }
  return found;
}

/**
 * The order of stopping (P34): a container only after every one of `ids` that needs it; among the ready ones the
 * lowest rank first (rowid in items; equal ranks by id). Only the needs between `ids` count. Should the data hold a
 * circle, the rest follows by rank and `log` gets one line, so the order is always complete.
 */
export function stopOrder(
  ids: readonly string[], source: NeedsSource, rank: (id: string) => number, log?: (line: string) => void,
): string[] {
  const members = unique(ids);
  const inGroup = new Set(members);
  // needed.get(y): the members y needs (each once, never itself); waiting.get(x): how many members need x.
  const needed = new Map<string, string[]>();
  const waiting = new Map<string, number>(members.map((id) => [id, 0]));
  for (const id of members) {
    const list = unique(source.needs(id)).filter((other) => other !== id && inGroup.has(other));
    needed.set(id, list);
    for (const other of list) waiting.set(other, waiting.get(other)! + 1);
  }
  const before = (a: string, b: string) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
  const ready = members.filter((id) => waiting.get(id) === 0);
  const order: string[] = [];
  while (ready.length > 0) {
    ready.sort(before);
    const id = ready.shift()!;
    order.push(id);
    for (const other of needed.get(id)!) {
      const left = waiting.get(other)! - 1;
      waiting.set(other, left);
      if (left === 0) ready.push(other);
    }
  }
  if (order.length < members.length) {
    const placed = new Set(order);
    const rest = members.filter((id) => !placed.has(id)).sort(before);
    log?.(`Docker: „braucht“ bildet einen Kreis; ${rest.length} Container in der Reihenfolge ihrer Anlage angehängt (${rest.join(', ')})`);
    order.push(...rest);
  }
  return order;
}

/** The order of starting: exactly the order of stopping reversed (the needed ones first). */
export function startOrder(ids: readonly string[], source: NeedsSource, rank: (id: string) => number): string[] {
  return stopOrder(ids, source, rank).reverse();
}

/**
 * The groups of a run: each entry the run works brings everything connected to it over „braucht" (ED9); a group
 * holds its members in the order of stopping. The groups come in the order of their oldest member (lowest rank of
 * any member, worked or not). `log` as in stopOrder.
 */
export function planGroups(
  worked: readonly string[], source: NeedsSource, rank: (id: string) => number, log?: (line: string) => void,
): PlannedGroup[] {
  const placed = new Set<string>();
  const groups: { group: PlannedGroup; oldest: number }[] = [];
  const all = unique(worked);
  for (const id of all) {
    if (placed.has(id)) continue;
    const component = componentOf([id], source);
    for (const member of component) placed.add(member);
    const inComponent = new Set(component);
    const ids = stopOrder(component, source, rank, log);
    groups.push({
      group: { ids, worked: new Set(all.filter((one) => inComponent.has(one))) },
      oldest: Math.min(...component.map(rank)),
    });
  }
  return groups.sort((a, b) => a.oldest - b.oldest).map((entry) => entry.group);
}

/**
 * Die Kette von `to` zurück zu `from`, wenn „from braucht to" einen Kreis schlösse; sonst null.
 * `from === to` (a container that needs itself) gives `[from]`.
 */
export function findCircle(needsOf: (id: string) => readonly string[], from: string, to: string): string[] | null {
  if (from === to) return [from];
  const seen = new Set<string>([to]);
  const walk = (id: string, chain: string[]): string[] | null => {
    for (const next of needsOf(id)) {
      if (next === from) return [...chain, next];
      if (seen.has(next)) continue;
      seen.add(next);
      const found = walk(next, [...chain, next]);
      if (found !== null) return found;
    }
    return null;
  };
  return walk(to, [to]);
}

/**
 * The members of a planned group for runGroup, in its order of stopping: name = item.ref, the wait from the
 * container's settings (STOP_WAIT_DEFAULT_S without a row in containers), worked from the plan, needsStop true (the
 * caller's check sets it). An id without an entry in items is left out.
 */
export function membersOf(plan: PlannedGroup, deps: {
  items: Pick<ItemStore, 'get'>; containers: Pick<ContainerStore, 'settings'>;
}): GroupMember[] {
  const members: GroupMember[] = [];
  for (const id of plan.ids) {
    const item = deps.items.get(id);
    if (item === null) continue;
    members.push({
      itemId: id,
      name: item.ref,
      stopWaitSeconds: deps.containers.settings(id)?.stopWaitSeconds ?? STOP_WAIT_DEFAULT_S,
      worked: plan.worked.has(id),
      needsStop: true,
    });
  }
  return members;
}
