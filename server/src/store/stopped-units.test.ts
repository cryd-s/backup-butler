import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './db.ts';
import { StoppedUnitStore } from './stopped-units.ts';

let tmp: string;
let db: DatabaseSync;
let clock: number;
const now = (): Date => new Date(Date.UTC(2026, 11, 3, 10, 0, clock++));

const unit = (unitId: string, name = 'nextcloud') => ({
  kind: 'container' as const, unitId, name, itemId: null, runId: 'r1', purpose: 'backup' as const,
});
const UUID_A = '6f1c2d3e-0000-4000-8000-00000000000a';
const UUID_B = '6f1c2d3e-0000-4000-8000-00000000000b';
const UUID_C = '6f1c2d3e-0000-4000-8000-00000000000c';
const vm = (unitId: string, name = 'Windows 11') => ({
  kind: 'vm' as const, unitId, name, itemId: 'v1', runId: 'r1', purpose: 'backup' as const,
});

beforeEach(() => {
  clock = 0;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-stopped-'));
  db = openDatabase(tmp);
});
afterEach(() => {
  try { db.close(); } catch { /* closed by the test */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('StoppedUnitStore', () => {
  it('has what was added', () => {
    const store = new StoppedUnitStore(db, now);
    expect(store.has('container', 'c1')).toBe(false);
    store.add(unit('c1'));
    expect(store.has('container', 'c1')).toBe(true);
    expect(store.list()).toEqual([{ ...unit('c1'), stoppedAt: '2026-12-03T10:00:00.000Z' }]);
  });

  it('replaces an entry of the same id', () => {
    const store = new StoppedUnitStore(db, now);
    store.add(unit('c1', 'alt'));
    store.add({ ...unit('c1', 'neu'), purpose: 'restore', runId: null });
    expect(store.list()).toEqual([
      { kind: 'container', unitId: 'c1', name: 'neu', itemId: null, runId: null, purpose: 'restore', stoppedAt: '2026-12-03T10:00:01.000Z' },
    ]);
  });

  it('lists by time of the stop, then by order of writing', () => {
    const same = new StoppedUnitStore(db, () => new Date('2026-12-03T10:00:00.000Z'));
    same.add(unit('b'));
    same.add(unit('a'));
    expect(same.list().map((u) => u.unitId)).toEqual(['b', 'a']);
    const later = new StoppedUnitStore(db, () => new Date('2026-12-03T09:00:00.000Z'));
    later.add(unit('z'));
    expect(later.list().map((u) => u.unitId)).toEqual(['z', 'b', 'a']);
  });

  it('removes an entry, and an unknown id does not throw', () => {
    const store = new StoppedUnitStore(db, now);
    store.add(unit('c1'));
    store.remove('container', 'gibt-es-nicht');
    expect(store.has('container', 'c1')).toBe(true);
    store.remove('container', 'c1');
    expect(store.list()).toEqual([]);
  });

  it('is still there after the database was closed and opened again', () => {
    new StoppedUnitStore(db, now).add({ ...unit('c1'), itemId: 'i1' });
    db.close();
    db = openDatabase(tmp);
    expect(new StoppedUnitStore(db, now).list()).toMatchObject([{ unitId: 'c1', name: 'nextcloud', itemId: 'i1', runId: 'r1' }]);
  });

  it('vm entries carry wait_seconds', () => {
    const store = new StoppedUnitStore(db, now);
    store.add({ ...vm(UUID_A), waitSeconds: 300 });
    store.add(vm(UUID_B));
    expect(store.list('vm')).toEqual([
      { ...vm(UUID_A), waitSeconds: 300, stoppedAt: '2026-12-03T10:00:00.000Z' },
      { ...vm(UUID_B), waitSeconds: null, stoppedAt: '2026-12-03T10:00:01.000Z' },
    ]);
    expect(db.prepare('select unit_id, wait_seconds from stopped_units order by rowid').all()).toEqual([
      { unit_id: UUID_A, wait_seconds: 300 }, { unit_id: UUID_B, wait_seconds: null },
    ]);
    // A container keeps the shape it had before VMs: no waitSeconds at all.
    store.add(unit('c1'));
    expect(store.list()).toEqual([{ ...unit('c1'), stoppedAt: '2026-12-03T10:00:02.000Z' }]);
    expect(Object.keys(store.list()[0]!)).not.toContain('waitSeconds');
    expect(db.prepare("select wait_seconds from stopped_units where kind = 'container'").get()).toEqual({ wait_seconds: null });
  });

  it('list() without kind returns only containers', () => {
    const store = new StoppedUnitStore(db, now);
    store.add({ ...vm(UUID_A), waitSeconds: 120 });
    store.add(unit('c1'));
    store.add({ ...vm(UUID_B), waitSeconds: 60 });
    store.add(unit('c2'));
    expect(store.list().map((u) => [u.kind, u.unitId])).toEqual([['container', 'c1'], ['container', 'c2']]);
    expect(store.list('container')).toEqual(store.list());
  });

  it("list('vm') returns only vms in order", () => {
    const at = (iso: string) => new StoppedUnitStore(db, () => new Date(iso));
    at('2026-12-03T10:00:00.000Z').add({ ...vm(UUID_B), waitSeconds: 300 });
    at('2026-12-03T10:00:00.000Z').add({ ...vm(UUID_A), waitSeconds: 300 });
    at('2026-12-03T09:00:00.000Z').add(unit('c1'));
    at('2026-12-03T09:00:00.000Z').add({ ...vm(UUID_C), waitSeconds: 600 });
    expect(new StoppedUnitStore(db).list('vm').map((u) => u.unitId)).toEqual([UUID_C, UUID_B, UUID_A]);
    expect(new StoppedUnitStore(db).list('vm').every((u) => u.kind === 'vm')).toBe(true);
  });

  it('has and remove are per kind', () => {
    const store = new StoppedUnitStore(db, now);
    store.add(unit(UUID_A));
    store.add({ ...vm(UUID_A), waitSeconds: 300 });
    expect(store.has('container', UUID_A)).toBe(true);
    expect(store.has('vm', UUID_A)).toBe(true);
    store.remove('vm', UUID_A);
    expect(store.has('vm', UUID_A)).toBe(false);
    expect(store.has('container', UUID_A)).toBe(true);
    expect(store.list()).toMatchObject([{ kind: 'container', unitId: UUID_A }]);
    store.add({ ...vm(UUID_A), waitSeconds: 300 });
    store.remove('container', UUID_A);
    expect(store.has('container', UUID_A)).toBe(false);
    expect(store.list('vm')).toMatchObject([{ kind: 'vm', unitId: UUID_A, waitSeconds: 300 }]);
    // Replacing goes by kind and id too.
    store.add({ ...vm(UUID_A, 'Neuer Name'), waitSeconds: 900 });
    expect(store.list('vm')).toMatchObject([{ unitId: UUID_A, name: 'Neuer Name', waitSeconds: 900 }]);
  });

  it('leaves no transaction open after a failed add', () => {
    const store = new StoppedUnitStore(db, now);
    expect(() => store.add({ ...unit('c1'), purpose: 'other' as 'backup' })).toThrow();
    expect(db.isTransaction).toBe(false);
    store.add(unit('c2'));
    expect(store.list().map((u) => u.unitId)).toEqual(['c2']);
  });
});
