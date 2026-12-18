import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SHUTDOWN_WAIT_DEFAULT_S, SHUTDOWN_WAIT_MAX_S, SHUTDOWN_WAIT_MIN_S } from '../limits.ts';
import { AreaStore } from './areas.ts';
import { openDatabase } from './db.ts';
import { ItemStore } from './items.ts';
import { SettingsStore } from './settings.ts';
import { TargetStore } from './targets.ts';
import { VmStore } from './vms.ts';

const UUID = '6f1c2d3e-4a5b-4c6d-8e7f-0123456789ab';
const UUID_2 = '7a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d';

let tmp: string;
let db: DatabaseSync;
let items: ItemStore;
let settings: SettingsStore;
let store: VmStore;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vms-'));
  db = openDatabase(tmp);
  const now = () => new Date('2026-12-04T10:00:00.000Z');
  items = new ItemStore(db, now);
  settings = new SettingsStore(db);
  store = new VmStore(db, items, new AreaStore(db), settings, now);
});
afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const rows = (table: string) => (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n;

describe('ensureItem', () => {
  it('ensureItem makes a switched-off entry with default targets and marks it seen', () => {
    const targets = new TargetStore(db);
    const a = targets.add({ name: 'A', kind: 'local', location: '/mnt/user/backup', repoId: 'a'.repeat(64) });
    const b = targets.add({ name: 'B', kind: 'local', location: '/mnt/user/backup2', repoId: 'b'.repeat(64) });
    const areas = new AreaStore(db);
    areas.setDefaultTargets('vms', [b.id, 'gibt-es-nicht']);
    areas.setDefaultTargets('docker', [a.id]);
    const item = store.ensureItem(UUID, 'Windows 11');
    expect(item).toEqual({
      id: expect.any(String), kind: 'vms', ref: UUID, name: 'Windows 11', enabled: false, excluded: [], targetIds: [b.id],
      retention: null, createdAt: '2026-12-04T10:00:00.000Z', tickedAt: {},
    });
    expect(store.settings(item.id)).toEqual({
      itemId: item.id, shutdownWaitSeconds: 300, forceOff: false, startFailedAt: null, restoreIncompleteAt: null,
    });
    expect(db.prepare('select item_id from vms').all()).toEqual([{ item_id: item.id }]);
    expect(store.seenUuids()).toEqual([UUID]);
  });

  it('ensureItem gives a new VM the preselected targets, and a VM that has a row keeps its own (E9-15)', () => {
    const targets = new TargetStore(db);
    const a = targets.add({ name: 'A', kind: 'local', location: '/mnt/user/backup', repoId: 'a'.repeat(64) });
    const b = targets.add({ name: 'B', kind: 'local', location: '/mnt/user/backup2', repoId: 'b'.repeat(64) });
    new AreaStore(db).setDefaultTargets('vms', [b.id]);
    const first = store.ensureItem(UUID, 'Windows 11');
    expect(first.targetIds).toEqual([b.id]);
    items.update(first.id, { enabled: true, targetIds: [a.id] });
    expect(store.ensureItem(UUID_2, 'Ubuntu').targetIds).toEqual([a.id]);
    // The first one has a row and keeps its ticks.
    expect(store.ensureItem(UUID, 'Windows 11').targetIds).toEqual([a.id]);
  });

  it('ensureItem twice returns the same', () => {
    const first = store.ensureItem(UUID, 'Windows 11');
    store.setShutdownWait(first.id, 600);
    const second = store.ensureItem(UUID, 'Anderer Name');
    expect(second).toEqual(first);
    expect(second.name).toBe('Windows 11');
    expect(rows('items')).toBe(1);
    expect(rows('vms')).toBe(1);
    expect(store.settings(first.id).shutdownWaitSeconds).toBe(600);
    expect(store.seenUuids()).toEqual([UUID]);
  });

  it('ref is the uuid in lower case', () => {
    const item = store.ensureItem(UUID.toUpperCase(), 'Windows 11');
    expect(item.ref).toBe(UUID);
    expect(store.byUuid(UUID)).toEqual(item);
    expect(store.byUuid(UUID.toUpperCase())).toEqual(item);
    expect(store.ensureItem(UUID, 'Windows 11')).toEqual(item);
    expect(store.seenUuids()).toEqual([UUID]);
    expect(store.byUuid(UUID_2)).toBeNull();
    expect(store.byUuid('Windows 11')).toBeNull();
  });

  it('refuses what is no UUID or no name, and makes nothing', () => {
    for (const bad of ['', 'Windows 11', `${UUID}x`, UUID.replaceAll('-', ''), '../../etc']) {
      expect(() => store.ensureItem(bad, 'Windows 11'), bad).toThrow(TypeError);
    }
    expect(() => store.ensureItem(UUID, '')).toThrow(TypeError);
    expect(rows('items')).toBe(0);
    expect(settings.get('vms_seen')).toBeNull();
  });

  it('rolls everything back when the row in vms fails', () => {
    db.exec('drop table vms');
    db.exec("create table vms (item_id text primary key, check (item_id = 'never')) strict");
    expect(() => store.ensureItem(UUID, 'Windows 11')).toThrow();
    expect(rows('items')).toBe(0);
    expect(settings.get('vms_seen')).toBeNull();
  });

  it('works inside a transaction of the caller', () => {
    db.exec('begin');
    store.ensureItem(UUID, 'Windows 11');
    db.exec('rollback');
    expect(store.byUuid(UUID)).toBeNull();
  });

  it('does not take an entry of another kind with the same ref', () => {
    db.prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at) values ('f1', 'folders', ?, 'x', 1, '[]', '2026-12-04T09:00:00.000Z')").run(UUID);
    expect(store.byUuid(UUID)).toBeNull();
    expect(store.ensureItem(UUID, 'Windows 11').kind).toBe('vms');
  });
});

describe('rename', () => {
  it('rename', () => {
    const item = store.ensureItem(UUID, 'Windows 11');
    store.rename(item.id, 'Windows 11 Pro');
    expect(items.get(item.id)).toMatchObject({ name: 'Windows 11 Pro', ref: UUID });
    expect(() => store.rename('gibt-es-nicht', 'x')).toThrow('Unknown VM');
    expect(() => store.rename(item.id, '')).toThrow(TypeError);
    const folder = items.addFolder('/mnt/user/Fotos', []);
    expect(() => store.rename(folder.id, 'x')).toThrow('Unknown VM');
    expect(items.get(folder.id)!.name).toBe('Fotos');
  });
});

describe('settings', () => {
  it('gives the defaults without a row in vms', () => {
    expect(store.settings('ohne-zeile')).toEqual({
      itemId: 'ohne-zeile', shutdownWaitSeconds: SHUTDOWN_WAIT_DEFAULT_S, forceOff: false, startFailedAt: null, restoreIncompleteAt: null,
    });
  });

  it('setShutdownWait bounds', () => {
    const item = store.ensureItem(UUID, 'Windows 11');
    for (const bad of [SHUTDOWN_WAIT_MIN_S - 1, SHUTDOWN_WAIT_MAX_S + 1, 120.5, Number.NaN, Number.POSITIVE_INFINITY, 0, -300]) {
      expect(() => store.setShutdownWait(item.id, bad), String(bad)).toThrow(RangeError);
    }
    expect(store.settings(item.id).shutdownWaitSeconds).toBe(300);
    store.setShutdownWait(item.id, SHUTDOWN_WAIT_MIN_S);
    expect(store.settings(item.id).shutdownWaitSeconds).toBe(60);
    store.setShutdownWait(item.id, SHUTDOWN_WAIT_MAX_S);
    expect(store.settings(item.id).shutdownWaitSeconds).toBe(3600);
    expect(() => store.setShutdownWait('gibt-es-nicht', 600)).toThrow('Unknown VM');
  });

  it('setForceOff', () => {
    const item = store.ensureItem(UUID, 'Windows 11');
    store.setForceOff(item.id, true);
    expect(store.settings(item.id).forceOff).toBe(true);
    store.setForceOff(item.id, false);
    expect(store.settings(item.id).forceOff).toBe(false);
  });

  it('markStartFailed / markRestoreIncomplete set and clear', () => {
    const item = store.ensureItem(UUID, 'Windows 11');
    store.markStartFailed(item.id, '2026-12-04T10:05:00.000Z');
    store.markRestoreIncomplete(item.id, '2026-12-04T10:06:00.000Z');
    expect(store.settings(item.id)).toMatchObject({
      startFailedAt: '2026-12-04T10:05:00.000Z', restoreIncompleteAt: '2026-12-04T10:06:00.000Z',
    });
    store.markStartFailed(item.id, null);
    expect(store.settings(item.id)).toMatchObject({ startFailedAt: null, restoreIncompleteAt: '2026-12-04T10:06:00.000Z' });
    store.markRestoreIncomplete(item.id, null);
    expect(store.settings(item.id)).toMatchObject({ startFailedAt: null, restoreIncompleteAt: null });
    expect(() => store.markStartFailed('gibt-es-nicht', null)).toThrow('Unknown VM');
    expect(() => store.markRestoreIncomplete('gibt-es-nicht', null)).toThrow('Unknown VM');
  });

  it('makes the row in vms with the first setting of an entry without one', () => {
    const item = store.ensureItem(UUID, 'Windows 11');
    db.prepare('delete from vms').run();
    expect(store.settings(item.id).shutdownWaitSeconds).toBe(300);
    store.setForceOff(item.id, true);
    expect(store.settings(item.id)).toEqual({
      itemId: item.id, shutdownWaitSeconds: 300, forceOff: true, startFailedAt: null, restoreIncompleteAt: null,
    });
    expect(rows('vms')).toBe(1);
  });
});

describe('seen and intro', () => {
  it('seen and intro via settings', () => {
    expect(store.seenUuids()).toEqual([]);
    expect(store.introShown()).toBe(false);
    store.addSeen([UUID_2, UUID.toUpperCase(), UUID_2]);
    store.addSeen([UUID]);
    expect(store.seenUuids()).toEqual([UUID_2, UUID]);
    expect(JSON.parse(settings.get('vms_seen')!)).toEqual([UUID_2, UUID]);
    expect(() => store.addSeen(['Windows 11'])).toThrow(TypeError);
    expect(store.seenUuids()).toEqual([UUID_2, UUID]);
    store.setIntroShown();
    expect(store.introShown()).toBe(true);
    expect(settings.get('vms_intro_shown')).not.toBeNull();
    // The keys of the containers stay apart.
    expect(settings.get('docker_seen')).toBeNull();
    expect(settings.get('docker_intro_shown')).toBeNull();
  });
});

describe('removing the entry', () => {
  it('remove of the item removes the vms row', () => {
    const item = store.ensureItem(UUID, 'Windows 11');
    store.setForceOff(item.id, true);
    items.remove(item.id);
    expect(rows('vms')).toBe(0);
    expect(store.byUuid(UUID)).toBeNull();
    expect(store.settings(item.id)).toMatchObject({ forceOff: false, shutdownWaitSeconds: 300 });
  });
});
