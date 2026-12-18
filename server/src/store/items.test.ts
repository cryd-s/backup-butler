import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AreaStore } from './areas.ts';
import { openDatabase } from './db.ts';
import { ItemStore } from './items.ts';
import { PairStore } from './pairs.ts';
import { effectiveRetention } from './retention.ts';
import { SettingsStore } from './settings.ts';
import { noteShrinkExpected, shrinkExpectedKey } from './shrink-expected.ts';
import { AlreadyAddedError, TargetStore } from './targets.ts';
import { legacyState, legacySetState } from './legacy-state.test-helper.ts';

describe('ItemStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let items: ItemStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'items-'));
    db = openDatabase(dir);
    items = new ItemStore(db, () => new Date('2026-12-01T10:00:00.000Z'));
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('adds a folder switched on, named after its last part', () => {
    const item = items.addFolder('/mnt/user/Dokumente', ['Downloads']);
    expect(item).toMatchObject({
      kind: 'folders', ref: '/mnt/user/Dokumente', name: 'Dokumente', enabled: true,
      excluded: ['Downloads'], createdAt: '2026-12-01T10:00:00.000Z',
    });
    expect(items.get(item.id)).toEqual(item);
    expect(() => items.addFolder('/mnt/user/Dokumente', [])).toThrow(AlreadyAddedError);
    expect(items.list()).toHaveLength(1);
  });

  it('names a folder after the last segment of the path as given', () => {
    expect(items.addFolder('/mnt/user/Fotos/Urlaub 2026', []).name).toBe('Urlaub 2026');
  });

  it('names a native path after its last part on every platform', () => {
    expect(items.addFolder(path.join(os.tmpdir(), 'demo', 'Dokumente'), []).name).toBe('Dokumente');
  });

  it.runIf(process.platform !== 'win32')('keeps a backslash as an ordinary character of the name', () => {
    expect(items.addFolder('/mnt/user/a\\b', []).name).toBe('a\\b');
  });

  it('compares paths exactly, case counts', () => {
    items.addFolder('/mnt/user/Backups', []);
    expect(() => items.addFolder('/mnt/user/backup', [])).not.toThrow();
  });

  it('does not turn other database errors into AlreadyAddedError', () => {
    db.exec('drop table item_state; drop table items');
    let error: unknown;
    try { items.addFolder('/mnt/user/x', []); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AlreadyAddedError);
  });

  it('lists in the order of adding and filters by kind', () => {
    const a = items.addFolder('/mnt/user/b', []);
    const b = items.addFolder('/mnt/user/a', []);
    db.prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at) values ('d1', 'docker', 'nginx', 'nginx', 1, '[]', 'x')").run();
    expect(items.list().map((i) => i.id)).toEqual([a.id, b.id, 'd1']);
    expect(items.list('folders').map((i) => i.id)).toEqual([a.id, b.id]);
    expect(items.list('docker').map((i) => i.id)).toEqual(['d1']);
    expect(items.list('vms')).toEqual([]);
  });

  it('returns null for an unknown id', () => {
    expect(items.get('nope')).toBeNull();
  });

  it('updates enabled and excluded, each on its own', () => {
    const item = items.addFolder('/mnt/user/Dokumente', ['a']);
    expect(items.update(item.id, { enabled: false })).toMatchObject({ enabled: false, excluded: ['a'] });
    expect(items.update(item.id, { excluded: ['b', 'c'] })).toMatchObject({ enabled: false, excluded: ['b', 'c'] });
    expect(items.update(item.id, {})).toEqual(items.get(item.id));
    expect(items.get(item.id)).toMatchObject({ enabled: false, excluded: ['b', 'c'] });
  });

  describe('ticked_at (Design 5.1)', () => {
    let clock: Date;
    let timed: ItemStore;
    beforeEach(() => {
      clock = new Date('2026-12-01T10:00:00.000Z');
      timed = new ItemStore(db, () => clock);
    });
    const at = (iso: string): void => { clock = new Date(iso); };

    it('addFolder gives each ticked target the time now', () => {
      const item = timed.addFolder('/mnt/user/Fotos', [], ['t1', 't2']);
      expect(item.tickedAt).toEqual({ t1: '2026-12-01T10:00:00.000Z', t2: '2026-12-01T10:00:00.000Z' });
      expect(timed.get(item.id)!.tickedAt).toEqual(item.tickedAt);
      expect(timed.addFolder('/mnt/user/Leer', [], []).tickedAt).toEqual({});
    });

    it('switching an entry on gives all its targets the time now', () => {
      const item = timed.addFolder('/mnt/user/Fotos', [], ['t1', 't2']);
      at('2026-12-02T10:00:00.000Z');
      expect(timed.update(item.id, { enabled: false }).tickedAt).toEqual(item.tickedAt);
      at('2026-12-03T10:00:00.000Z');
      expect(timed.update(item.id, { excluded: ['x'] }).tickedAt).toEqual(item.tickedAt);
      at('2026-12-04T10:00:00.000Z');
      expect(timed.update(item.id, { enabled: true }).tickedAt)
        .toEqual({ t1: '2026-12-04T10:00:00.000Z', t2: '2026-12-04T10:00:00.000Z' });
      at('2026-12-05T10:00:00.000Z');
      expect(timed.update(item.id, { enabled: true }).tickedAt)
        .toEqual({ t1: '2026-12-04T10:00:00.000Z', t2: '2026-12-04T10:00:00.000Z' });

      // A container is created switched off without times and gets them when it is switched on.
      db.prepare(`insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
                  values ('d1', 'docker', 'nginx', 'nginx', 0, '[]', 'x', '["t1"]')`).run();
      expect(timed.get('d1')!.tickedAt).toEqual({});
      expect(timed.update('d1', { enabled: true }).tickedAt).toEqual({ t1: '2026-12-05T10:00:00.000Z' });
    });

    it('a new tick gets the time now, a kept one keeps its time, a removed one leaves the map', () => {
      const item = timed.addFolder('/mnt/user/Fotos', [], ['t1', 't2']);
      at('2026-12-02T10:00:00.000Z');
      expect(timed.update(item.id, { targetIds: ['t2', 't3'] }).tickedAt)
        .toEqual({ t2: '2026-12-01T10:00:00.000Z', t3: '2026-12-02T10:00:00.000Z' });
      at('2026-12-03T10:00:00.000Z');
      expect(timed.update(item.id, { targetIds: [] }).tickedAt).toEqual({});

      // Ticks of a switched-off entry are noted too; switching it on gives every target the time of switching on.
      timed.update(item.id, { enabled: false });
      at('2026-12-04T10:00:00.000Z');
      expect(timed.update(item.id, { targetIds: ['t1'] }).tickedAt).toEqual({ t1: '2026-12-04T10:00:00.000Z' });
      at('2026-12-05T10:00:00.000Z');
      expect(timed.update(item.id, { enabled: true, targetIds: ['t1', 't4'] }).tickedAt)
        .toEqual({ t1: '2026-12-05T10:00:00.000Z', t4: '2026-12-05T10:00:00.000Z' });
    });
  });

  it('throws a plain Error when updating or removing an unknown id', () => {
    for (const fn of [() => items.update('nope', { enabled: false }), () => items.remove('nope')]) {
      let error: unknown;
      try { fn(); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).constructor).toBe(Error);
    }
  });

  /** A target that the folders area backs up to, as the stores of schema 4 had it: the pair of the legacy state. */
  const areaTarget = (location = '/mnt/ziel'): string => {
    const target = new TargetStore(db).add({ name: location, kind: 'local', location, repoId: location });
    new AreaStore(db).setDefaultTargets('folders', [target.id]);
    return target.id;
  };

  const empty = {
    lastSuccessAt: null, lastDurationSeconds: null, lastSizeBytes: null, lastResult: null, lastSnapshotId: null,
    lastWarning: null, holdBytes: null,
  };

  it('starts with an empty state and removes it with the item', () => {
    areaTarget();
    const item = items.addFolder('/mnt/user/Dokumente', []);
    expect(legacyState(items, item.id)).toEqual(empty);
    legacySetState(items, item.id, { lastSuccessAt: '2026-12-01T11:00:00.000Z', lastDurationSeconds: 42, lastSizeBytes: 1000, lastResult: 'ok', lastSnapshotId: 'abc' });
    expect(legacyState(items, item.id)).toEqual({ ...empty, lastSuccessAt: '2026-12-01T11:00:00.000Z', lastDurationSeconds: 42, lastSizeBytes: 1000, lastResult: 'ok', lastSnapshotId: 'abc' });
    expect(db.prepare('select count(*) as n from item_state').get()).toEqual({ n: 1 });
    items.remove(item.id);
    expect(items.get(item.id)).toBeNull();
    expect(db.prepare('select count(*) as n from item_state').get()).toEqual({ n: 0 });
    expect(legacyState(items, item.id)).toEqual(empty);
  });

  it('removes the mark of an expected shrink with the item, and only its own (Etappe 16)', () => {
    const settings = new SettingsStore(db);
    const gone = items.addFolder('/mnt/user/medien', []);
    const kept = items.addFolder('/mnt/user/appdata', []);
    noteShrinkExpected(settings, gone.id, [], ['Cache']);
    noteShrinkExpected(settings, kept.id, [], ['Cache']);
    items.remove(gone.id);
    expect(settings.get(shrinkExpectedKey(gone.id))).toBeNull();
    expect(settings.get(shrinkExpectedKey(kept.id))).toBe('1');
  });

  it('gives an all-null state for an unknown item', () => {
    expect(legacyState(items, 'nope')).toEqual(empty);
  });

  it('merges a state patch and lets null clear a field', () => {
    areaTarget();
    const item = items.addFolder('/mnt/user/Dokumente', []);
    legacySetState(items, item.id, { lastResult: 'warning', lastSizeBytes: 5 });
    legacySetState(items, item.id, { lastResult: 'ok', lastSnapshotId: 's1' });
    expect(legacyState(items, item.id)).toEqual({ ...empty, lastResult: 'ok', lastSizeBytes: 5, lastSnapshotId: 's1' });
    legacySetState(items, item.id, { lastSizeBytes: null });
    expect(legacyState(items, item.id).lastSizeBytes).toBeNull();
  });

  it('stores the warning of the last backup and the hold of a folder that shrank, and lets null clear them', () => {
    const target = areaTarget();
    const item = items.addFolder('/mnt/user/Dokumente', []);
    legacySetState(items, item.id, { lastResult: 'warning', lastWarning: 'shrunk', holdBytes: 100_000_000, lastSizeBytes: 40_000_000 });
    expect(legacyState(items, item.id)).toEqual({ ...empty, lastResult: 'warning', lastWarning: 'shrunk', holdBytes: 100_000_000, lastSizeBytes: 40_000_000 });
    expect(db.prepare('select hold_bytes from item_state where item_id = ?').get(item.id)).toEqual({ hold_bytes: 100_000_000 });
    expect(db.prepare('select last_warning from item_target_state where item_id = ? and target_id = ?').get(item.id, target))
      .toEqual({ last_warning: null });
    legacySetState(items, item.id, { lastResult: 'ok' });
    expect(legacyState(items, item.id)).toMatchObject({ lastWarning: 'shrunk', holdBytes: 100_000_000 });
    legacySetState(items, item.id, { lastWarning: 'unreadable', holdBytes: null });
    expect(legacyState(items, item.id)).toMatchObject({ lastWarning: 'unreadable', holdBytes: null });
    legacySetState(items, item.id, { lastWarning: null });
    expect(legacyState(items, item.id)).toMatchObject({ lastWarning: null, holdBytes: null, lastResult: 'ok' });
  });

  it('throws on damaged JSON instead of inventing a default', () => {
    const item = items.addFolder('/mnt/user/Dokumente', []);
    db.prepare('update items set excluded = ? where id = ?').run('{kaputt', item.id);
    expect(() => items.get(item.id)).toThrow();
  });

  it("stores the folder's own retention only as all three numbers or none", () => {
    const item = items.addFolder('/mnt/user/Dokumente', []);
    expect(item.retention).toBeNull();
    expect(items.update(item.id, { retention: { daily: 14, weekly: 8, monthly: 24 } }).retention).toEqual({ daily: 14, weekly: 8, monthly: 24 });
    expect(items.get(item.id)!.retention).toEqual({ daily: 14, weekly: 8, monthly: 24 });
    expect(db.prepare('select keep_daily, keep_weekly, keep_monthly from items where id = ?').get(item.id))
      .toEqual({ keep_daily: 14, keep_weekly: 8, keep_monthly: 24 });
    // Not named: kept.
    expect(items.update(item.id, { enabled: false }).retention).toEqual({ daily: 14, weekly: 8, monthly: 24 });
    expect(items.update(item.id, { retention: null }).retention).toBeNull();
    expect(db.prepare('select keep_daily, keep_weekly, keep_monthly from items where id = ?').get(item.id))
      .toEqual({ keep_daily: null, keep_weekly: null, keep_monthly: null });
    // Only one of the three: damaged, not read as either.
    db.prepare('update items set keep_daily = 3 where id = ?').run(item.id);
    expect(() => items.get(item.id)).toThrow();
  });

  it("keeps the folder's own numbers in every target, or else the target's", () => {
    const target = { retention: { daily: 7, weekly: 4, monthly: 12 } };
    expect(effectiveRetention({ retention: null }, target)).toEqual({ daily: 7, weekly: 4, monthly: 12 });
    expect(effectiveRetention({ retention: { daily: 1, weekly: 0, monthly: 0 } }, target)).toEqual({ daily: 1, weekly: 0, monthly: 0 });
  });

  it('stores the targets the folder ticks', () => {
    const item = items.addFolder('/mnt/user/Dokumente', [], ['a', 'b']);
    expect(item.targetIds).toEqual(['a', 'b']);
    expect(items.update(item.id, { targetIds: ['b'] }).targetIds).toEqual(['b']);
    expect(items.update(item.id, { excluded: ['x'] }).targetIds).toEqual(['b']);
    expect(items.update(item.id, { targetIds: [] }).targetIds).toEqual([]);
  });

  it('inSavepoint keeps every write of the work, or none of them when it throws (Etappe 9, R15)', () => {
    const one = items.addFolder('/mnt/user/Dokumente', [], ['a']);
    const two = items.addFolder('/mnt/user/Fotos', [], ['a']);
    const kept = items.inSavepoint('bulk', () => {
      items.update(one.id, { enabled: false });
      items.update(two.id, { targetIds: ['a', 'b'] });
      return 'fertig';
    });
    expect(kept).toBe('fertig');
    expect(items.get(one.id)!.enabled).toBe(false);
    expect(items.get(two.id)!.targetIds).toEqual(['a', 'b']);

    expect(() => items.inSavepoint('bulk', () => {
      items.update(one.id, { enabled: true });
      items.addFolder('/mnt/user/Musik', []);
      throw new Error('mitten drin');
    })).toThrow('mitten drin');
    // Nothing of the work that threw stays: the switch, the new row.
    expect(items.get(one.id)!.enabled).toBe(false);
    expect(items.list().map((item) => item.name)).toEqual(['Dokumente', 'Fotos']);
    // It nests inside a transaction of the caller, and the name must be a plain word.
    db.exec('begin');
    items.inSavepoint('bulk', () => items.update(two.id, { targetIds: ['b'] }));
    db.exec('rollback');
    expect(items.get(two.id)!.targetIds).toEqual(['a', 'b']);
    expect(() => items.inSavepoint('bulk; drop table items', () => 1)).toThrow(TypeError);
  });

  it('keeps size and hold of the folder apart from the pairs', () => {
    const item = items.addFolder('/mnt/user/Dokumente', []);
    expect(items.sourceState(item.id)).toEqual({ lastSizeBytes: null, holdBytes: null });
    items.setSourceState(item.id, { lastSizeBytes: 1000 });
    items.setSourceState(item.id, { holdBytes: 4000 });
    expect(items.sourceState(item.id)).toEqual({ lastSizeBytes: 1000, holdBytes: 4000 });
    items.setSourceState(item.id, { holdBytes: null });
    expect(items.sourceState(item.id)).toEqual({ lastSizeBytes: 1000, holdBytes: null });
    expect(items.sourceState('nope')).toEqual({ lastSizeBytes: null, holdBytes: null });
  });

  it("keeps the legacy state in step with the pair of the area's target", () => {
    const target = areaTarget();
    const item = items.addFolder('/mnt/user/Dokumente', []);
    const pairs = new PairStore(db);
    legacySetState(items, item.id, { lastWarning: 'shrunk_unreadable', holdBytes: 5 });
    expect(pairs.get(item.id, target)).toMatchObject({ lastWarning: 'unreadable' });
    expect(items.sourceState(item.id).holdBytes).toBe(5);
    expect(legacyState(items, item.id).lastWarning).toBe('shrunk_unreadable');
    legacySetState(items, item.id, { lastWarning: 'shrunk' });
    expect(pairs.get(item.id, target)).toMatchObject({ lastWarning: null });
    expect(legacyState(items, item.id).lastWarning).toBe('shrunk');
    legacySetState(items, item.id, { holdBytes: null });
    expect(legacyState(items, item.id).lastWarning).toBeNull();
    // A success is the first complete state in the target.
    expect(pairs.get(item.id, target)!.firstComplete).toBe(false);
    legacySetState(items, item.id, { lastSuccessAt: '2026-12-01T11:00:00.000Z', lastResult: 'ok', lastDurationSeconds: 7, lastSnapshotId: 's' });
    expect(pairs.get(item.id, target)).toMatchObject({
      firstComplete: true, lastSuccessAt: '2026-12-01T11:00:00.000Z', lastResult: 'ok', lastDurationSeconds: 7, lastSnapshotId: 's',
    });
    legacySetState(items, item.id, { lastResult: 'error' });
    expect(pairs.get(item.id, target)).toMatchObject({ firstComplete: true, lastResult: 'error' });
    // The first target that is still there counts.
    const second = new TargetStore(db).add({ name: 'Zwei', kind: 'local', location: '/mnt/zwei', repoId: 'r-zwei' });
    new AreaStore(db).setDefaultTargets('folders', ['weg', second.id, target]);
    expect(legacyState(items, item.id)).toMatchObject({ lastResult: null, lastSuccessAt: null });
  });

  it('setState on a folder without a pair row creates it', () => {
    const target = areaTarget();
    const item = items.addFolder('/mnt/user/Neu', []);
    const pairs = new PairStore(db);
    expect(pairs.get(item.id, target)).toBeNull();
    legacySetState(items, item.id, { lastResult: 'error' });
    expect(pairs.ofItem(item.id)).toEqual([expect.objectContaining({ itemId: item.id, targetId: target, lastResult: 'error', firstComplete: false })]);
    expect(legacyState(items, item.id)).toEqual({ ...empty, lastResult: 'error' });
    // Only size and hold: no pair row is needed.
    const other = items.addFolder('/mnt/user/Anders', []);
    legacySetState(items, other.id, { lastSizeBytes: 3 });
    expect(pairs.ofItem(other.id)).toEqual([]);
  });

  it('drops pair fields without an area target', () => {
    const item = items.addFolder('/mnt/user/Dokumente', []);
    legacySetState(items, item.id, { lastResult: 'ok', lastSuccessAt: '2026-12-01T11:00:00.000Z', lastWarning: 'shrunk', lastSizeBytes: 5, holdBytes: 9 });
    expect(legacyState(items, item.id)).toEqual({ ...empty, lastSizeBytes: 5, holdBytes: 9, lastWarning: 'shrunk' });
    expect(db.prepare('select count(*) as n from item_target_state').get()).toEqual({ n: 0 });
    // A listed target that is gone is no area target either.
    new AreaStore(db).setDefaultTargets('folders', ['weg']);
    legacySetState(items, item.id, { lastResult: 'error' });
    expect(legacyState(items, item.id).lastResult).toBeNull();
    expect(db.prepare('select count(*) as n from item_target_state').get()).toEqual({ n: 0 });
  });

  it('adds a folder with the default targets when none are given', () => {
    expect(items.addFolder('/mnt/user/a', []).targetIds).toEqual([]);
    const target = areaTarget();
    new AreaStore(db).setDefaultTargets('folders', ['weg', target]);
    expect(items.addFolder('/mnt/user/b', []).targetIds).toEqual([target]);
    expect(items.addFolder('/mnt/user/c', [], ['x', 'y']).targetIds).toEqual(['x', 'y']);
    expect(items.addFolder('/mnt/user/d', [], []).targetIds).toEqual([]);
  });

  it('protectedSum adds last_size_bytes of the switched-on items; missing values and switched-off items count 0', () => {
    expect(items.protectedSum()).toBe(0);
    const a = items.addFolder('/mnt/user/a', []);
    const b = items.addFolder('/mnt/user/b', []);
    const off = items.addFolder('/mnt/user/aus', []);
    items.addFolder('/mnt/user/ohne-zeile', []);
    const unknown = items.addFolder('/mnt/user/unbekannt', []);
    items.setSourceState(a.id, { lastSizeBytes: 1_000 });
    items.setSourceState(b.id, { lastSizeBytes: 2_500 });
    items.setSourceState(off.id, { lastSizeBytes: 9_999_999 });
    items.setSourceState(unknown.id, { holdBytes: 5 });
    items.update(off.id, { enabled: false });
    expect(items.sourceState(unknown.id).lastSizeBytes).toBeNull();
    expect(items.protectedSum()).toBe(3_500);
    // Switched on again, it counts again.
    items.update(off.id, { enabled: true });
    expect(items.protectedSum()).toBe(10_003_499);
  });
});
