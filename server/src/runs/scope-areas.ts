import type { AreaKind, RunScope } from '../api-types.ts';

// Etappe 9 (Design 4): which kinds a run holds. A run of a target names its kinds only when it holds some of them, so
// the JSON of a run without anything of its own per kind stays the one of today ({"kind":"target","targetId":"…"}, E9-1).

/** The three kinds, in the order a run takes them. */
export const AREA_KINDS: readonly AreaKind[] = ['folders', 'docker', 'vms'];

/** The kinds of `kinds`, each once, in the order of AREA_KINDS; anything else is left out. */
function ordered(kinds: readonly AreaKind[]): AreaKind[] {
  return AREA_KINDS.filter((kind) => kinds.includes(kind));
}

/** target: areas ?? alle drei; area: [area]; all, item, uploads: alle drei. Always a new list. */
export function scopeAreas(scope: RunScope): AreaKind[] {
  if (scope.kind === 'target') return [...(scope.areas ?? AREA_KINDS)];
  if (scope.kind === 'area') return [scope.area];
  return [...AREA_KINDS];
}

/** Normalisiert: jede Art einmal, Reihenfolge AREA_KINDS; alle drei → ohne areas. Wirft TypeError bei leerer Liste. */
export function targetScope(targetId: string, areas: readonly AreaKind[]): Extract<RunScope, { kind: 'target' }> {
  const kinds = ordered(areas);
  if (kinds.length === 0) throw new TypeError('A run of a target holds at least one kind');
  return kinds.length === AREA_KINDS.length ? { kind: 'target', targetId } : { kind: 'target', targetId, areas: kinds };
}

/** Gleiche Menge (undefined = alle drei). */
export function sameAreas(a: readonly AreaKind[] | undefined, b: readonly AreaKind[] | undefined): boolean {
  const left = ordered(a ?? AREA_KINDS);
  const right = ordered(b ?? AREA_KINDS);
  return left.length === right.length && left.every((kind, i) => kind === right[i]);
}
