import type { AreaKind, RunScope } from '../api-types.ts';
import type { Item, ItemStore } from '../store/items.ts';
import type { PairStore } from '../store/pairs.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { compareRunOrder, isInternetKind } from '../targets/kinds.ts';
import { AREA_KINDS } from './scope-areas.ts';

// Which pairs of folder and target a run holds, and in which order (Spec 2.4,
// „Schnitt"). A folder ticks its targets; only the targets the store holds
// count. A first upload over the internet that is not complete yet waits at
// the end of the whole run, so that it holds up no other backup.

export interface RunPair { item: Item; target: Target }

type PairsDeps = {
  items: Pick<ItemStore, 'list'>; targets: Pick<TargetStore, 'get'>; pairs: Pick<PairStore, 'get' | 'resumable'>;
};

/** The switched-on entries of one kind in a scope that is not `uploads`, in the order they were added. */
function entriesOf(deps: PairsDeps, scope: Exclude<RunScope, { kind: 'uploads' }>, kind: AreaKind): Item[] {
  const entries = deps.items.list(kind).filter((item) => item.enabled);
  switch (scope.kind) {
    case 'all':
      return entries;
    case 'area':
      return scope.area === kind ? entries : [];
    case 'item':
      return entries.filter((item) => item.id === scope.itemId);
    case 'target':
      // Etappe 9 (Design 4): a run of a target holds only its kinds; without areas all three.
      if (!(scope.areas ?? AREA_KINDS).includes(kind)) return [];
      return entries.filter((item) => item.targetIds.includes(scope.targetId));
  }
}

/** The stored targets among `ids`, each once, in the order of the runs. */
function presentTargets(deps: PairsDeps, ids: readonly string[]): Target[] {
  return [...new Set(ids)]
    .map((id) => deps.targets.get(id))
    .filter((target): target is Target => target !== null)
    .sort(compareRunOrder);
}

/**
 * Die Paare eines Laufs in seiner Reihenfolge: target: die eingeschalteten Einträge, die das Ziel anhaken (nur die Arten aus
 * areas; fehlt es, alle drei); item, all: je Ordner
 * seine vorhandenen Ziele nach compareRunOrder; uploads: PairStore.resumable(). Unfertige erste Hochladen (Ziel über das Internet,
 * firstComplete false) ans Ende der Ordner, in ihrer Reihenfolge; danach die Container, dann die VMs (Design 6), je nach
 * rowid. `uploads` (Teil 5, Design 5): erst die Ordner, dann die Container und VMs, je in der Reihenfolge von
 * resumable(); bei Containern und VMs sind das genau die begonnenen ersten Kopien (nur eine Kopie setzt dort upload_*).
 * Einträge ohne vorhandenes Ziel: in `withoutTarget`. A run of a target the store no longer holds has neither.
 */
export function pairsOf(deps: PairsDeps, scope: RunScope): { pairs: RunPair[]; withoutTarget: Item[] } {
  if (scope.kind === 'uploads') {
    const folders = new Map(deps.items.list('folders').map((item) => [item.id, item]));
    const held = new Map([...deps.items.list('docker'), ...deps.items.list('vms')].map((item) => [item.id, item]));
    const pairs: RunPair[] = [];
    const copies: RunPair[] = [];
    for (const key of deps.pairs.resumable()) {
      const target = deps.targets.get(key.targetId);
      if (target === null) continue;
      const folder = folders.get(key.itemId);
      if (folder !== undefined) {
        pairs.push({ item: folder, target });
        continue;
      }
      const item = held.get(key.itemId);
      if (item !== undefined) copies.push({ item, target });
    }
    return { pairs: [...pairs, ...copies], withoutTarget: [] };
  }
  const first: RunPair[] = [];
  /** Over the internet and not complete: begun, or never tried. */
  const unfinished: RunPair[] = [];
  const withoutTarget: Item[] = [];
  const containerPairs: RunPair[] = [];
  const add = (item: Item, into: RunPair[], held: RunPair[]): void => {
    const targets = presentTargets(deps, scope.kind === 'target' ? [scope.targetId] : item.targetIds);
    if (targets.length === 0) {
      if (scope.kind !== 'target') withoutTarget.push(item);
      return;
    }
    for (const target of targets) {
      const firstUpload = isInternetKind(target.kind) && deps.pairs.get(item.id, target.id)?.firstComplete !== true;
      // A folder's unfinished first upload waits at the end of the folders; a container has no such wait (ED7).
      (firstUpload && held !== into ? held : into).push({ item, target });
    }
  };
  for (const item of entriesOf(deps, scope, 'folders')) add(item, first, unfinished);
  for (const item of entriesOf(deps, scope, 'docker')) add(item, containerPairs, containerPairs);
  // Design 6: the VMs after the containers, in the order of their entries; like a container, no wait at the end (VD18).
  const vmPairs: RunPair[] = [];
  for (const item of entriesOf(deps, scope, 'vms')) add(item, vmPairs, vmPairs);
  return { pairs: [...first, ...unfinished, ...containerPairs, ...vmPairs], withoutTarget };
}
