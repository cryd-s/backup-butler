import type { AreaKind, RestoreFolder } from '../api-types.ts';
import type { Item, ItemStore } from '../store/items.ts';
import type { PairStore } from '../store/pairs.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { compareRunOrder } from '../targets/kinds.ts';

// What can be restored from where, from the database alone (Spec 3.3, Woher): no call at a target.

export interface CatalogDeps { items: Pick<ItemStore, 'list' | 'get'>; pairs: Pick<PairStore, 'ofItem'>; targets: Pick<TargetStore, 'get' | 'list'> }

/** The id of a former folder as the routes take it: the part after item- of its tag. */
const FORMER_ID = /^[A-Za-z0-9-]{1,64}$/;

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Ordner (kind folders, auch ausgeschaltete), danach Container (kind docker, `container: true`, path leer) nach Name (de), unter gleichem Namen nach Kennung; Ziele aus den
 * Paar-Zeilen, compareRunOrder; ticked = targetIds enthält es.
 */
export function restoreFolders(deps: CatalogDeps): RestoreFolder[] {
  const targets = new Map(deps.targets.list().map((target) => [target.id, target]));
  const byName = (a: Item, b: Item): number => a.name.localeCompare(b.name, 'de') || byText(a.id, b.id);
  const rowOf = (item: Item): RestoreFolder => ({
    itemId: item.id,
    name: item.name,
    path: item.ref,
    enabled: item.enabled,
    targets: deps.pairs.ofItem(item.id)
      .map((pair) => targets.get(pair.targetId))
      .filter((target): target is Target => target !== undefined)
      .sort(compareRunOrder)
      .map((target) => ({ id: target.id, name: target.name, kind: target.kind, ticked: item.targetIds.includes(target.id) })),
  });
  // The containers after the folders (Design 10): no path of their own, the states have several.
  return [
    ...deps.items.list('folders').sort(byName).map(rowOf),
    ...deps.items.list('docker').sort(byName).map((item): RestoreFolder => ({ ...rowOf(item), path: '', container: true })),
    // The VMs after the containers (Design 9): no path of their own either.
    ...deps.items.list('vms').sort(byName).map((item): RestoreFolder => ({ ...rowOf(item), path: '', vm: true })),
  ];
}

/** The area of an entry, as its states are tagged (kind-folder, kind-docker, kind-vm). A removed entry carries its own (P46). */
export function areaOfRef(ref: FolderRef): AreaKind {
  if (ref.kind === 'former') return ref.area;
  return ref.item.kind;
}

export type FolderRef =
  | { kind: 'app'; item: Item; target: Target }
  | { kind: 'former'; itemId: string; target: Target; area: AreaKind };

/**
 * App-Ordner: nur mit Paar-Zeile zu diesem Ziel (sonst null). Andere Kennung (/^[A-Za-z0-9-]{1,64}$/): former. Ziel
 * fehlt: null. `area`: the tag of a removed entry's states (P46; an entry of the app has its own). 
 */
export function folderRef(deps: CatalogDeps, targetId: string, itemId: string, area: AreaKind = 'folders'): FolderRef | null {
  const target = deps.targets.get(targetId);
  if (target === null) return null;
  const item = deps.items.get(itemId);
  if (item !== null) {
    if (!deps.pairs.ofItem(item.id).some((pair) => pair.targetId === target.id)) return null;
    return { kind: 'app', item, target };
  }
  return FORMER_ID.test(itemId) ? { kind: 'former', itemId, target, area } : null;
}
