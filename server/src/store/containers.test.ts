import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AreaStore } from './areas.ts';
import { ContainerStore, NeedsCircleError } from './containers.ts';
import { openDatabase } from './db.ts';
import { ItemStore } from './items.ts';
import { TargetStore } from './targets.ts';

let tmp: string;
let db: DatabaseSync;
let store: ContainerStore;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-containers-'));
  db = openDatabase(tmp);
  store = new ContainerStore(db, () => new Date('2026-12-03T10:00:00.000Z'));
});
afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('ensureItem', () => {
  it('makes an entry that is off, with the defaults of the area', () => {
    const target = new TargetStore(db).add({ name: 'A', kind: 'local', location: '/mnt/user/backup', repoId: 'a'.repeat(64) });
    new AreaStore(db).setDefaultTargets('docker', [target.id]);
    const item = store.ensureItem('nextcloud');
    expect(item).toMatchObject({
      kind: 'docker', ref: 'nextcloud', name: 'nextcloud', enabled: false, excluded: [], targetIds: [target.id], retention: null,
      createdAt: '2026-12-03T10:00:00.000Z',
    });
    expect(store.settings(item.id)).toEqual({
      itemId: item.id, stopWaitSeconds: 60, pathChoices: {}, lastContainerId: null, startFailedAt: null,
    });
    expect(store.seenNames()).toContain('nextcloud');
  });

  it('ensureItem gives a new container the preselected targets', () => {
    const targets = new TargetStore(db);
    const a = targets.add({ name: 'A', kind: 'local', location: '/mnt/user/backup', repoId: 'a'.repeat(64) });
    const b = targets.add({ name: 'B', kind: 'local', location: '/mnt/user/backup2', repoId: 'b'.repeat(64) });
    new AreaStore(db).setDefaultTargets('docker', [b.id]);
    const one = store.ensureItem('plex');
    const two = store.ensureItem('mariadb');
    // Only these two are switched on: what they have in common is `a`, not the stored list.
    new ItemStore(db).update(one.id, { enabled: true, targetIds: [a.id, b.id] });
    new ItemStore(db).update(two.id, { enabled: true, targetIds: [a.id] });
    expect(store.ensureItem('nextcloud').targetIds).toEqual([a.id]);
  });

  it('a container that has a row keeps its own ticks when it is switched on (E9-15)', () => {
    const targets = new TargetStore(db);
    const a = targets.add({ name: 'A', kind: 'local', location: '/mnt/user/backup', repoId: 'a'.repeat(64) });
    const b = targets.add({ name: 'B', kind: 'local', location: '/mnt/user/backup2', repoId: 'b'.repeat(64) });
    const items = new ItemStore(db);
    const mine = store.ensureItem('nextcloud');
    items.update(mine.id, { targetIds: [b.id] });
    const other = store.ensureItem('plex');
    items.update(other.id, { enabled: true, targetIds: [a.id] });
    expect(store.ensureItem('nextcloud').targetIds).toEqual([b.id]);
    expect(items.update(mine.id, { enabled: true }).targetIds).toEqual([b.id]);
  });

  it('makes one row however often it is called, and changes nothing the second time', () => {
    const first = store.ensureItem('nextcloud');
    store.setStopWait(first.id, 30);
    const second = store.ensureItem('nextcloud');
    expect(second).toEqual(first);
    expect(db.prepare("select count(*) as n from items where kind = 'docker'").get()).toEqual({ n: 1 });
    expect(db.prepare('select count(*) as n from containers').get()).toEqual({ n: 1 });
    expect(store.settings(first.id)!.stopWaitSeconds).toBe(30);
  });

  it('rolls everything back when the second row fails', () => {
    db.exec('drop table containers');
    db.exec('create table containers (item_id text primary key, check (item_id = \'never\')) strict');
    expect(() => store.ensureItem('nextcloud')).toThrow();
    expect(db.prepare('select count(*) as n from items').get()).toEqual({ n: 0 });
    expect(store.seenNames()).toBeNull();
  });

  it('refuses what is no name of a container', () => {
    for (const bad of ['', '/nextcloud', 'a b', '-x']) expect(() => store.ensureItem(bad)).toThrow(TypeError);
  });

  it('works inside a transaction of the caller', () => {
    db.exec('begin');
    store.ensureItem('mariadb');
    db.exec('rollback');
    expect(store.byName('mariadb')).toBeNull();
  });
});

describe('byName', () => {
  it('finds the entry by its name, case as stored', () => {
    const item = store.ensureItem('nextcloud');
    expect(store.byName('nextcloud')).toEqual(item);
    expect(store.byName('Nextcloud')).toBeNull();
    expect(store.byName('mariadb')).toBeNull();
  });
});

describe('settings', () => {
  it('is null without a row', () => {
    expect(store.settings('gibt-es-nicht')).toBeNull();
  });

  it.each([4, 601, 5.5, Number.NaN, 0])('refuses a wait of %s with a RangeError', (seconds) => {
    const item = store.ensureItem('nextcloud');
    expect(() => store.setStopWait(item.id, seconds)).toThrow(RangeError);
    expect(store.settings(item.id)!.stopWaitSeconds).toBe(60);
  });

  it('takes the limits of the wait', () => {
    const item = store.ensureItem('nextcloud');
    store.setStopWait(item.id, 5);
    expect(store.settings(item.id)!.stopWaitSeconds).toBe(5);
    store.setStopWait(item.id, 600);
    expect(store.settings(item.id)!.stopWaitSeconds).toBe(600);
  });

  it('keeps only the last decision of a path, and the others', () => {
    const item = store.ensureItem('nextcloud');
    store.setPathChoice(item.id, '/mnt/user/appdata/nextcloud', true);
    store.setPathChoice(item.id, '/mnt/user/appdata/nextcloud', false);
    expect(store.settings(item.id)!.pathChoices).toEqual({ '/mnt/user/appdata/nextcloud': false });
    store.setPathChoice(item.id, '/mnt/user/Fotos', true);
    expect(store.settings(item.id)!.pathChoices).toEqual({ '/mnt/user/appdata/nextcloud': false, '/mnt/user/Fotos': true });
  });

  it('stores the last id and the failed start', () => {
    const item = store.ensureItem('nextcloud');
    store.setLastContainerId(item.id, 'abc123');
    store.markStartFailed(item.id, '2026-12-03T10:05:00.000Z');
    expect(store.settings(item.id)).toMatchObject({ lastContainerId: 'abc123', startFailedAt: '2026-12-03T10:05:00.000Z' });
    store.markStartFailed(item.id, null);
    expect(store.settings(item.id)!.startFailedAt).toBeNull();
  });

  it('throws for an entry without a row', () => {
    expect(() => store.setPathChoice('x', '/a', true)).toThrow();
    expect(() => store.setStopWait('x', 30)).toThrow();
    expect(() => store.markStartFailed('x', null)).toThrow();
  });

  it('goes with the entry when it is deleted', () => {
    const item = store.ensureItem('nextcloud');
    db.prepare('delete from items where id = ?').run(item.id);
    expect(db.prepare('select count(*) as n from containers').get()).toEqual({ n: 0 });
    expect(store.settings(item.id)).toBeNull();
  });
});

describe('needs', () => {
  it('lists the entries a container needs, in the order they were made', () => {
    const cloud = store.ensureItem('nextcloud');
    const maria = store.ensureItem('mariadb');
    const redis = store.ensureItem('redis');
    expect(store.needs(cloud.id)).toEqual([]);
    const insert = db.prepare("insert into container_needs (item_id, needs_item_id, origin, created_at) values (?, ?, 'owner', ?)");
    insert.run(cloud.id, redis.id, '2026-12-03T10:00:00.000Z');
    insert.run(cloud.id, maria.id, '2026-12-03T10:01:00.000Z');
    expect(store.needs(cloud.id)).toEqual([redis.id, maria.id]);
  });
});

function itemCount(): number {
  return (db.prepare('select count(*) as n from items').get() as { n: number }).n;
}

/** The chain of the NeedsCircleError `work` throws; fails when it throws nothing else or nothing. */
function circleOf(work: () => unknown): string[] {
  try {
    work();
  } catch (err) {
    expect(err).toBeInstanceOf(NeedsCircleError);
    return (err as NeedsCircleError).chain;
  }
  throw new Error('No NeedsCircleError');
}

function originsOf(itemId: string): { needs: string; origin: string; createdAt: string }[] {
  return db
    .prepare('select needs_item_id as needs, origin, created_at as createdAt from container_needs where item_id = ? order by rowid')
    .all(itemId) as unknown as { needs: string; origin: string; createdAt: string }[];
}

describe('needs by name', () => {
  it('setNeedsByName makes missing rows switched off in one transaction', () => {
    const item = store.setNeedsByName('Nextcloud', ['MariaDB', 'Redis']);
    expect(item).toMatchObject({ kind: 'docker', ref: 'Nextcloud', enabled: false });
    const maria = store.byName('MariaDB')!;
    const redis = store.byName('Redis')!;
    expect(maria).toMatchObject({ enabled: false, ref: 'MariaDB' });
    expect(store.settings(maria.id)).not.toBeNull();
    expect(store.settings(redis.id)).not.toBeNull();
    expect(store.needs(item.id)).toEqual([maria.id, redis.id]);
    expect(store.neededBy(maria.id)).toEqual([item.id]);
    expect(store.needsByName(item.id)).toEqual([{ name: 'MariaDB', enabled: false }, { name: 'Redis', enabled: false }]);
    expect(originsOf(item.id).map((row) => row.origin)).toEqual(['owner', 'owner']);
    expect(store.seenNames()).toEqual(['Nextcloud', 'MariaDB', 'Redis']);
    // the list is replaced: Redis goes, its entry stays
    store.setNeedsByName('Nextcloud', ['MariaDB']);
    expect(store.needs(item.id)).toEqual([maria.id]);
    expect(store.byName('Redis')).not.toBeNull();
    store.setNeedsByName('Nextcloud', []);
    expect(store.needs(item.id)).toEqual([]);
  });

  it('setNeedsByName rolls back the rows it made when a name is bad', () => {
    expect(() => store.setNeedsByName('Nextcloud', ['MariaDB', '/kaputt'])).toThrow(TypeError);
    expect(itemCount()).toBe(0);
    expect(store.seenNames()).toBeNull();
  });

  it('setNeedsByName refuses the circle another tab closed', () => {
    store.setNeedsByName('Nextcloud', ['MariaDB']);
    const before = itemCount();
    expect(circleOf(() => store.setNeedsByName('MariaDB', ['Redis', 'Nextcloud']))).toEqual(['MariaDB', 'Nextcloud', 'MariaDB']);
    expect(itemCount()).toBe(before);
    expect(store.byName('Redis')).toBeNull();
    expect(store.needs(store.byName('MariaDB')!.id)).toEqual([]);
    expect(store.seenNames()).toEqual(['Nextcloud', 'MariaDB']);
  });

  it('refuses a circle over three', () => {
    store.setNeedsByName('A', ['B']);
    store.setNeedsByName('B', ['C']);
    expect(circleOf(() => store.setNeedsByName('C', ['A']))).toEqual(['C', 'A', 'B', 'C']);
    expect(circleOf(() => store.addNeedByName('C', 'A', 'suggestion'))).toEqual(['C', 'A', 'B', 'C']);
    expect(store.needs(store.byName('C')!.id)).toEqual([]);
  });

  it('refuses self', () => {
    expect(circleOf(() => store.setNeedsByName('Nextcloud', ['Nextcloud']))).toEqual(['Nextcloud', 'Nextcloud']);
    expect(circleOf(() => store.addNeedByName('Nextcloud', 'Nextcloud', 'owner'))).toEqual(['Nextcloud', 'Nextcloud']);
    expect(itemCount()).toBe(0);
  });

  it('keeps origin of an existing need', () => {
    store.addNeedByName('Nextcloud', 'MariaDB', 'suggestion');
    const item = store.byName('Nextcloud')!;
    const first = originsOf(item.id);
    expect(first).toEqual([{ needs: store.byName('MariaDB')!.id, origin: 'suggestion', createdAt: '2026-12-03T10:00:00.000Z' }]);
    store.setNeedsByName('Nextcloud', ['MariaDB', 'Redis']);
    expect(originsOf(item.id).map((row) => row.origin)).toEqual(['suggestion', 'owner']);
    expect(originsOf(item.id)[0]).toEqual(first[0]);
    store.addNeedByName('Nextcloud', 'Redis', 'suggestion');
    expect(originsOf(item.id).map((row) => row.origin)).toEqual(['suggestion', 'owner']);
  });

  it('addNeedByName makes both rows and adds one need', () => {
    store.addNeedByName('Paperless', 'MariaDB', 'owner');
    store.addNeedByName('Nextcloud', 'MariaDB', 'suggestion');
    const maria = store.byName('MariaDB')!;
    expect(store.neededBy(maria.id)).toEqual([store.byName('Paperless')!.id, store.byName('Nextcloud')!.id]);
    expect(store.needPairs()).toEqual(new Set(['Paperless\nMariaDB', 'Nextcloud\nMariaDB']));
  });

  it('refuseSuggestion makes a row for the one that needs', () => {
    store.refuseSuggestion('Nextcloud', 'MariaDB');
    const item = store.byName('Nextcloud')!;
    expect(item).toMatchObject({ enabled: false });
    expect(store.settings(item.id)).not.toBeNull();
    expect(store.byName('MariaDB')).toBeNull();
    expect(store.refusedPairs()).toEqual(new Set(['Nextcloud\nMariaDB']));
    store.refuseSuggestion('Nextcloud', 'MariaDB');
    expect(store.refusedPairs().size).toBe(1);
    expect(store.needPairs().size).toBe(0);
  });

  it('ranks are the rowids of the entries of containers', () => {
    const cloud = store.ensureItem('nextcloud');
    db.prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids) values ('f', 'folders', '/mnt/user/Fotos', 'Fotos', 0, '[]', ?, '[]')")
      .run('2026-12-03T10:00:00.000Z');
    const maria = store.ensureItem('mariadb');
    const ranks = store.ranks();
    expect([...ranks.keys()].sort()).toEqual([cloud.id, maria.id].sort());
    expect(ranks.get(cloud.id)!).toBeLessThan(ranks.get(maria.id)!);
  });

  it('works inside a transaction of the caller', () => {
    db.exec('begin');
    store.setNeedsByName('Nextcloud', ['MariaDB']);
    db.exec('rollback');
    expect(itemCount()).toBe(0);
  });
});

describe('set_aside', () => {
  it('set_aside rows: add, of item, orphans after the item is removed (item_id null), size, remove', () => {
    const cloud = store.ensureItem('nextcloud');
    const maria = store.ensureItem('mariadb');
    const first = store.addSetAside({
      itemId: cloud.id, path: '/mnt/user/appdata/nextcloud.alt-1', originalPath: '/mnt/user/appdata/nextcloud',
    });
    const second = store.addSetAside({
      itemId: maria.id, path: '/mnt/user/appdata/mariadb.unvollstaendig-1', originalPath: '/mnt/user/appdata/mariadb',
    });
    expect(store.setAsideOf(cloud.id)).toEqual([{
      id: first, itemId: cloud.id, path: '/mnt/user/appdata/nextcloud.alt-1', originalPath: '/mnt/user/appdata/nextcloud',
      createdAt: '2026-12-03T10:00:00.000Z', sizeBytes: null,
    }]);
    expect(store.setAsideOrphans()).toEqual([]);
    store.setAsideSize(first, 1234);
    expect(store.setAsideById(first)!.sizeBytes).toBe(1234);
    store.setAsideSize(first, null);
    expect(store.setAsideById(first)!.sizeBytes).toBeNull();

    db.prepare('delete from items where id = ?').run(maria.id);
    expect(store.setAsideOf(maria.id)).toEqual([]);
    expect(store.setAsideOrphans()).toEqual([expect.objectContaining({ id: second, itemId: null, originalPath: '/mnt/user/appdata/mariadb' })]);

    store.removeSetAside(second);
    expect(store.setAsideOrphans()).toEqual([]);
    expect(store.setAsideById(second)).toBeNull();
    store.removeSetAside(second);
    store.setAsideSize(second, 5);
    expect(store.setAsideById('gibt-es-nicht')).toBeNull();
    expect(store.setAsideOf(cloud.id).map((row) => row.id)).toEqual([first]);
  });
});

describe('the names seen', () => {
  it('is null before the first look, then a list without doubles', () => {
    expect(store.seenNames()).toBeNull();
    store.addSeen(['a', 'b']);
    store.addSeen(['b', 'c']);
    expect(store.seenNames()).toEqual(['a', 'b', 'c']);
  });

  it('is made empty by an empty first look', () => {
    store.addSeen([]);
    expect(store.seenNames()).toEqual([]);
  });

  it('remembers that the introduction was shown', () => {
    expect(store.introShown()).toBe(false);
    store.setIntroShown();
    expect(store.introShown()).toBe(true);
  });
});
