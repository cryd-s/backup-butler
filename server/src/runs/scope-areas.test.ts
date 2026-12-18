import { describe, expect, it } from 'vitest';
import type { RunScope } from '../api-types.ts';
import { AREA_KINDS, sameAreas, scopeAreas, targetScope } from './scope-areas.ts';

describe('runs/scope-areas', () => {
  it('AREA_KINDS are the three kinds in the order of a run', () => {
    expect(AREA_KINDS).toEqual(['folders', 'docker', 'vms']);
  });

  it('targetScope orders, drops duplicates, leaves out all three and throws for none', () => {
    expect(targetScope('z', ['vms', 'folders', 'vms'])).toEqual({ kind: 'target', targetId: 'z', areas: ['folders', 'vms'] });
    expect(JSON.stringify(targetScope('z', ['docker', 'vms', 'folders']))).toBe('{"kind":"target","targetId":"z"}');
    expect(JSON.stringify(targetScope('z', ['docker']))).toBe('{"kind":"target","targetId":"z","areas":["docker"]}');
    expect(targetScope('z', ['docker', 'folders', 'vms', 'docker'])).not.toHaveProperty('areas');
    expect(() => targetScope('z', [])).toThrow(TypeError);
  });

  it('scopeAreas and sameAreas (undefined is all three)', () => {
    expect(scopeAreas({ kind: 'target', targetId: 'z' })).toEqual(['folders', 'docker', 'vms']);
    expect(scopeAreas({ kind: 'target', targetId: 'z', areas: ['docker'] })).toEqual(['docker']);
    expect(scopeAreas({ kind: 'area', area: 'vms' })).toEqual(['vms']);
    for (const scope of [{ kind: 'all' }, { kind: 'item', itemId: 'i' }, { kind: 'uploads' }] as const) {
      expect(scopeAreas(scope), scope.kind).toEqual(['folders', 'docker', 'vms']);
    }
    // A copy: changing the answer changes no constant and no scope.
    const scope: RunScope = { kind: 'target', targetId: 'z', areas: ['docker'] };
    scopeAreas(scope).push('vms');
    scopeAreas({ kind: 'all' }).pop();
    expect(scope).toEqual({ kind: 'target', targetId: 'z', areas: ['docker'] });
    expect(AREA_KINDS).toEqual(['folders', 'docker', 'vms']);

    expect(sameAreas(undefined, undefined)).toBe(true);
    expect(sameAreas(undefined, ['vms', 'docker', 'folders'])).toBe(true);
    expect(sameAreas(['folders', 'docker', 'vms'], undefined)).toBe(true);
    expect(sameAreas(['vms', 'folders'], ['folders', 'vms', 'vms'])).toBe(true);
    expect(sameAreas(['docker'], undefined)).toBe(false);
    expect(sameAreas(['docker'], ['vms'])).toBe(false);
    expect(sameAreas(['docker', 'vms'], ['vms'])).toBe(false);
  });
});
