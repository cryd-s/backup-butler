import { describe, expect, it } from 'vitest';
import type { AreaKind, TargetKind } from '../api-types.ts';
import type { Item } from '../store/items.ts';
import type { Target } from '../store/targets.ts';
import { copyFitOf } from './copy-fit.ts';

function target(id: string, kind: TargetKind = 'local', createdAt = '2026-12-01T00:00:00.000Z'): Target {
  return { id, name: `Ziel ${id}`, kind, createdAt } as Target;
}

function item(kind: AreaKind, targetIds: string[], enabled = true): Item {
  return { id: `${kind}-${targetIds.join('')}`, kind, ref: 'r', name: 'x', enabled, excluded: [], createdAt: '', targetIds, retention: null, tickedAt: {} };
}

const a = target('a');
const b = target('b', 'local', '2026-12-02T00:00:00.000Z');
const far = target('far', 'sftp');
const all = [a, b, far];

describe('copyFitOf', () => {
  it('one entry per source of switched-on containers and VMs that copy into the target', () => {
    const items = [
      item('docker', ['a', 'b', 'far']), item('vms', ['a', 'b']), item('docker', ['far', 'b']), item('vms', ['b', 'far']),
    ];
    const same = (): string | null => 'p';
    // Into far: from a (two entries, one line) and from b; the source of the last two entries is b.
    expect(copyFitOf(far, items, all, same)).toEqual([{ sourceName: 'Ziel a', fits: true }, { sourceName: 'Ziel b', fits: true }]);
    // Into b: from a only (the other two entries have b itself as source).
    expect(copyFitOf(b, items, all, same)).toEqual([{ sourceName: 'Ziel a', fits: true }]);
  });

  it('fits true for equal polynomials, false for different, null when one is unknown', () => {
    const items = [item('docker', ['a', 'b', 'far'])];
    const polynomials: Record<string, string | null> = { a: 'p1', b: 'p1', far: 'p2' };
    const of = (id: string): string | null => polynomials[id] ?? null;
    expect(copyFitOf(b, items, all, of)).toEqual([{ sourceName: 'Ziel a', fits: true }]);
    expect(copyFitOf(far, items, all, of)).toEqual([{ sourceName: 'Ziel a', fits: false }]);
    polynomials.a = null;
    expect(copyFitOf(b, items, all, of)).toEqual([{ sourceName: 'Ziel a', fits: null }]);
    polynomials.a = 'p1';
    polynomials.b = null;
    expect(copyFitOf(b, items, all, of)).toEqual([{ sourceName: 'Ziel a', fits: null }]);
  });

  it('a target that is itself the source has none', () => {
    const items = [item('docker', ['a', 'b']), item('vms', ['a'])];
    expect(copyFitOf(a, items, all, () => 'p')).toEqual([]);
  });

  it('folders and switched-off entries count for nothing', () => {
    const items = [item('folders', ['a', 'b']), item('docker', ['a', 'b'], false), item('vms', ['a', 'b'], false), item('docker', ['a'])];
    expect(copyFitOf(b, items, all, () => 'p')).toEqual([]);
    expect(copyFitOf(b, [], all, () => 'p')).toEqual([]);
  });
});
