import type { Item } from '../store/items.ts';
import type { Target } from '../store/targets.ts';
import { copySource } from '../runs/copy-plan.ts';
import { compareRunOrder } from './kinds.ts';

/** Je Quelle, aus der eingeschaltete Container oder VMs in `target` kopieren (Quelle ≠ target), in der Reihenfolge der Läufe. */
export function copyFitOf(
  target: Target, items: readonly Item[], targets: readonly Target[], polynomial: (targetId: string) => string | null,
): { sourceName: string; fits: boolean | null }[] {
  const sources = new Map<string, Target>();
  for (const item of items) {
    if (!item.enabled || (item.kind !== 'docker' && item.kind !== 'vms')) continue;
    if (!item.targetIds.includes(target.id)) continue;
    const source = copySource(item, targets);
    if (source === null || source.id === target.id) continue;
    sources.set(source.id, source);
  }
  const mine = polynomial(target.id);
  return [...sources.values()].sort(compareRunOrder).map((source) => {
    const theirs = polynomial(source.id);
    return { sourceName: source.name, fits: mine === null || theirs === null ? null : mine === theirs };
  });
}
