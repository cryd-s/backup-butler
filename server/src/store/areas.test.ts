import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AreaStore } from './areas.ts';
import { openDatabase } from './db.ts';
import { ItemStore } from './items.ts';
import { TargetStore } from './targets.ts';

// What an area keeps in schema 5 is one list: the targets a new entry ticks beforehand. The forms of schema 4 (one
// schedule, one list and one retention for the whole area) are gone; the tests that need them in the setup use
// legacy-areas.test-helper.ts.

describe('AreaStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let areas: AreaStore;
  let targets: TargetStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'areas-'));
    db = openDatabase(dir);
    areas = new AreaStore(db);
    targets = new TargetStore(db);
    for (const id of ['t1', 't2', 't3']) targets.add({ id, name: id, kind: 'local', location: `/mnt/${id}`, repoId: id });
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('starts every area without default targets', () => {
    for (const kind of ['folders', 'docker', 'vms'] as const) expect(areas.defaultTargets(kind)).toEqual([]);
  });

  it('makes the row on the first list and keeps the areas apart', () => {
    areas.setDefaultTargets('folders', ['t2', 't1']);
    expect(areas.defaultTargets('folders')).toEqual(['t2', 't1']);
    expect(areas.defaultTargets('docker')).toEqual([]);
    areas.setDefaultTargets('vms', ['t3', 'weg']);
    expect(areas.defaultTargets('vms')).toEqual(['t3']);
  });

  it('drops removed targets from what it returns, and keeps what is stored', () => {
    areas.setDefaultTargets('folders', ['t2', 't1', 'unknown']);
    expect(db.prepare("select target_ids from areas where kind = 'folders'").get()).toEqual({ target_ids: '["t2","t1","unknown"]' });
    expect(areas.defaultTargets('folders')).toEqual(['t2', 't1']);
    db.prepare("delete from targets where id = 't2'").run();
    expect(areas.defaultTargets('folders')).toEqual(['t1']);
  });

  it('replaces the list and can empty it', () => {
    areas.setDefaultTargets('folders', ['t1', 't2']);
    areas.setDefaultTargets('folders', ['t3']);
    expect(areas.defaultTargets('folders')).toEqual(['t3']);
    areas.setDefaultTargets('folders', []);
    expect(areas.defaultTargets('folders')).toEqual([]);
  });

  it('writes nothing over the targets of a folder or the numbers of a target', () => {
    const items = new ItemStore(db);
    const folder = items.addFolder('/mnt/user/a', [], ['t1']);
    targets.setRetention('t1', { daily: 3, weekly: 2, monthly: 1 });
    areas.setDefaultTargets('folders', ['t2', 't3']);
    expect(items.get(folder.id)!.targetIds).toEqual(['t1']);
    expect(targets.get('t1')).toMatchObject({ retention: { daily: 3, weekly: 2, monthly: 1 } });
    expect(targets.get('t2')).toMatchObject({ retention: { daily: 7, weekly: 4, monthly: 12 } });
  });

  it('throws on damaged JSON instead of inventing a default', () => {
    db.prepare("insert into areas (kind, target_ids) values ('folders', '{kaputt')").run();
    expect(() => areas.defaultTargets('folders')).toThrow();
  });
});

describe('AreaStore.preselected', () => {
  let dir: string;
  let db: DatabaseSync;
  let areas: AreaStore;
  let targets: TargetStore;
  let items: ItemStore;
  let lokal: string;
  let box: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'areas-pre-'));
    db = openDatabase(dir);
    areas = new AreaStore(db);
    targets = new TargetStore(db);
    items = new ItemStore(db);
    lokal = targets.add({ id: 'lokal', name: 'lokal', kind: 'local', location: '/mnt/lokal', repoId: 'lokal' }).id;
    box = targets.add({ id: 'box', name: 'box', kind: 'local', location: '/mnt/box', repoId: 'box' }).id;
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** An entry of the kind with its own row in items, as ensureItem makes it. */
  function entry(kind: 'docker' | 'vms', ref: string, enabled: boolean, targetIds: string[]): void {
    db.prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids) values (?, ?, ?, ?, ?, '[]', ?, ?)")
      .run(`id-${ref}`, kind, ref, ref, enabled ? 1 : 0, '2026-12-11T10:00:00.000Z', JSON.stringify(targetIds));
  }

  it('preselected is the targets every switched-on entry of the kind ticks', () => {
    areas.setDefaultTargets('docker', [box]);
    entry('docker', 'nextcloud', true, [lokal, box]);
    entry('docker', 'plex', true, [lokal, box]);
    entry('docker', 'mariadb', true, [lokal]);
    entry('docker', 'off', false, [box]);
    expect(areas.preselected('docker')).toEqual([lokal]);
    // the other kind is not asked
    expect(areas.preselected('vms')).toEqual([]);
  });

  it('preselected: none switched on, or nothing in common, is defaultTargets; a removed target never counts', () => {
    areas.setDefaultTargets('docker', [box]);
    entry('docker', 'a', false, [lokal]);
    expect(areas.preselected('docker')).toEqual([box]);
    entry('docker', 'b', true, [lokal]);
    entry('docker', 'c', true, [box]);
    expect(areas.preselected('docker')).toEqual([box]);
    // a target that is gone is not common
    db.prepare("update items set target_ids = ? where ref in ('b', 'c')").run(JSON.stringify([lokal, 'gone']));
    expect(areas.preselected('docker')).toEqual([lokal]);
    // a switched-on entry without any tick has nothing in common with anyone
    entry('docker', 'd', true, []);
    expect(areas.preselected('docker')).toEqual([box]);
  });
});
