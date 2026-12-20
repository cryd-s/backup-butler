import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TargetKind } from '../api-types.ts';
import { openDatabase } from './db.ts';
import { ItemStore } from './items.ts';
import { PairStore } from './pairs.ts';
import { TargetStore } from './targets.ts';

describe('PairStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let pairs: PairStore;
  let items: ItemStore;
  let targets: TargetStore;

  const box = { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;
  const addTarget = (id: string, kind: TargetKind, createdAt = '2026-12-01T10:00:00.000Z'): string => {
    const stores = new TargetStore(db, () => new Date(createdAt));
    return kind === 'local' || kind === 'usb'
      ? stores.add({ id, name: id, kind, location: `/mnt/${id}`, repoId: id }).id
      : stores.add({ id, name: id, kind, repoId: id, settings: box }).id;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pairs-'));
    db = openDatabase(dir);
    pairs = new PairStore(db);
    items = new ItemStore(db);
    targets = new TargetStore(db);
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('ensure makes one row and keeps it', () => {
    const t = addTarget('t1', 'local');
    const item = items.addFolder('/mnt/user/a', [], [t]);
    expect(pairs.get(item.id, t)).toBeNull();
    const made = pairs.ensure(item.id, t);
    expect(made).toEqual({
      itemId: item.id, targetId: t, lastSuccessAt: null, lastDurationSeconds: null, lastResult: null, lastWarning: null,
      lastSnapshotId: null, firstComplete: false, upload: null,
    });
    pairs.update(item.id, t, { lastResult: 'ok', firstComplete: true });
    expect(pairs.ensure(item.id, t)).toMatchObject({ lastResult: 'ok', firstComplete: true });
    expect(db.prepare('select count(*) as n from item_target_state').get()).toEqual({ n: 1 });
  });

  it('update changes only what it names', () => {
    const t = addTarget('t1', 'local');
    const item = items.addFolder('/mnt/user/a', [], [t]);
    pairs.ensure(item.id, t);
    pairs.update(item.id, t, {
      lastSuccessAt: '2026-12-01T11:00:00.000Z', lastDurationSeconds: 5, lastResult: 'warning', lastWarning: 'unreadable', lastSnapshotId: 's1',
    });
    pairs.update(item.id, t, { lastResult: 'error' });
    expect(pairs.get(item.id, t)).toMatchObject({
      lastSuccessAt: '2026-12-01T11:00:00.000Z', lastDurationSeconds: 5, lastResult: 'error', lastWarning: 'unreadable', lastSnapshotId: 's1',
      firstComplete: false,
    });
    pairs.update(item.id, t, { lastWarning: null });
    expect(pairs.get(item.id, t)!.lastWarning).toBeNull();
  });

  it('update and setUpload throw a TypeError for a missing row', () => {
    const t = addTarget('t1', 'local');
    const item = items.addFolder('/mnt/user/a', [], [t]);
    expect(() => pairs.update(item.id, t, { lastResult: 'ok' })).toThrow(TypeError);
    expect(() => pairs.setUpload(item.id, t, { doneBytes: 0 })).toThrow(TypeError);
    expect(pairs.get(item.id, t)).toBeNull();
  });

  it('upload is null until doneBytes is set', () => {
    const t = addTarget('t1', 'storagebox');
    const item = items.addFolder('/mnt/user/a', [], [t]);
    pairs.ensure(item.id, t);
    pairs.setUpload(item.id, t, { totalBytes: 1000, rateBytesPerSecond: 10 });
    expect(pairs.get(item.id, t)!.upload).toBeNull();
    pairs.setUpload(item.id, t, { doneBytes: 0 });
    expect(pairs.get(item.id, t)!.upload).toEqual({ doneBytes: 0, totalBytes: 1000, rateBytesPerSecond: 10, progressAt: null });
    pairs.setUpload(item.id, t, { doneBytes: 400, progressAt: '2026-12-01T12:00:00.000Z' });
    pairs.setUpload(item.id, t, { totalBytes: null });
    expect(pairs.get(item.id, t)!.upload).toEqual({ doneBytes: 400, totalBytes: null, rateBytesPerSecond: 10, progressAt: '2026-12-01T12:00:00.000Z' });
  });

  // Beta, 20.12.2026: a tester picked 1 of 24 subfolders after a first attempt and still read „132 MB von 8 GB“.
  it('restartUploads: the first uploads of a folder that began and did not end count anew; a complete or never begun one stays', () => {
    const [begun, complete, never, other] = [addTarget('t1', 'storagebox'), addTarget('t2', 'storagebox'), addTarget('t3', 'storagebox'), addTarget('t4', 'storagebox')];
    const item = items.addFolder('/mnt/user/a', [], [begun, complete, never, other]);
    const second = items.addFolder('/mnt/user/b', [], [begun]);
    for (const t of [begun, complete, never, other]) pairs.ensure(item.id, t);
    pairs.ensure(second.id, begun);
    const counted = { doneBytes: 132, totalBytes: 8000, rateBytesPerSecond: 10, progressAt: '2026-12-01T12:00:00.000Z' };
    for (const t of [begun, complete, other]) pairs.setUpload(item.id, t, counted);
    pairs.update(item.id, complete, { firstComplete: true });
    pairs.setUpload(second.id, begun, counted);
    const at = '2026-12-20T16:00:00.000Z';
    // Only the pair named.
    expect(pairs.restartUploads(item.id, at, begun)).toBe(1);
    expect(pairs.get(item.id, begun)!.upload).toEqual({ doneBytes: 0, totalBytes: null, rateBytesPerSecond: 10, progressAt: at });
    expect(pairs.get(item.id, other)!.upload).toEqual(counted);
    // All of the folder: the one left and the one just restarted; never the complete one, the one never begun, another folder's.
    expect(pairs.restartUploads(item.id, at)).toBe(2);
    expect(pairs.get(item.id, other)!.upload).toEqual({ doneBytes: 0, totalBytes: null, rateBytesPerSecond: 10, progressAt: at });
    expect(pairs.get(item.id, complete)!.upload).toEqual(counted);
    expect(pairs.get(item.id, never)!.upload).toBeNull();
    expect(pairs.get(second.id, begun)!.upload).toEqual(counted);
    // A folder without such a pair, or an unknown one: nothing, and no error.
    expect(pairs.restartUploads('unbekannt', at)).toBe(0);
  });

  it('lists the pairs of an item and of a target, and removes one', () => {
    const t1 = addTarget('t1', 'local');
    const t2 = addTarget('t2', 'storagebox');
    const a = items.addFolder('/mnt/user/a', [], [t1, t2]);
    const b = items.addFolder('/mnt/user/b', [], [t1]);
    pairs.ensure(a.id, t2);
    pairs.ensure(a.id, t1);
    pairs.ensure(b.id, t1);
    expect(pairs.ofItem(a.id).map((p) => p.targetId)).toEqual([t2, t1]);
    expect(pairs.ofTarget(t1).map((p) => p.itemId)).toEqual([a.id, b.id]);
    pairs.remove(a.id, t1);
    expect(pairs.ofItem(a.id).map((p) => p.targetId)).toEqual([t2]);
    expect(pairs.ofTarget(t1).map((p) => p.itemId)).toEqual([b.id]);
  });

  it('resumable lists only begun, unfinished pairs of switched-on folders over the internet that still tick the target', () => {
    // The older target is added first: a target never gets a creation time earlier than one already stored.
    const box2 = addTarget('box2', 'sftp', '2026-12-01T00:00:00.000Z');
    const box1 = addTarget('box1', 'storagebox', '2026-12-02T00:00:00.000Z');
    const disk = addTarget('disk', 'local');
    const begun = (itemId: string, targetId: string): void => {
      pairs.ensure(itemId, targetId);
      pairs.setUpload(itemId, targetId, { doneBytes: 100, totalBytes: 1000 });
    };
    // 1. Begun, to a Storage Box: yes.
    const yes = items.addFolder('/mnt/user/ja', [], [box1, box2]);
    begun(yes.id, box1);
    // 2. Never begun: no.
    const never = items.addFolder('/mnt/user/nie', [], [box1]);
    pairs.ensure(never.id, box1);
    // 3. Complete already: no.
    const done = items.addFolder('/mnt/user/fertig', [], [box1]);
    begun(done.id, box1);
    pairs.update(done.id, box1, { firstComplete: true });
    // 4. Folder switched off: no.
    const off = items.addFolder('/mnt/user/aus', [], [box1]);
    begun(off.id, box1);
    items.update(off.id, { enabled: false });
    // 5. Target no longer ticked: no.
    const unticked = items.addFolder('/mnt/user/abgehakt', [], [box1]);
    begun(unticked.id, box1);
    items.update(unticked.id, { targetIds: [] });
    // 6. Begun, to a local disk: no.
    const local = items.addFolder('/mnt/user/lokal', [], [disk]);
    begun(local.id, disk);
    // The first item has a second begun pair, to an older target: by item, then in run order.
    begun(yes.id, box2);

    expect(pairs.resumable()).toEqual([{ itemId: yes.id, targetId: box2 }, { itemId: yes.id, targetId: box1 }]);
    expect(pairs.resumable(box1)).toEqual([{ itemId: yes.id, targetId: box1 }]);
    expect(pairs.resumable(disk)).toEqual([]);
    expect(targets.list()).toHaveLength(3);
  });

  describe('copied (schema 9)', () => {
    const from = { targetId: 't-quelle', stateAt: '2026-12-04T02:00:00.000Z' };

    it('copied is null without a row and after ensure', () => {
      const t = addTarget('t1', 'local');
      const item = items.addFolder('/mnt/user/a', [], [t]);
      expect(pairs.copied(item.id, t)).toBeNull();
      pairs.ensure(item.id, t);
      expect(pairs.copied(item.id, t)).toBeNull();
    });

    it('setCopied stores source and time, null clears both', () => {
      const t = addTarget('t1', 'local');
      const item = items.addFolder('/mnt/user/a', [], [t]);
      pairs.ensure(item.id, t);
      pairs.setCopied(item.id, t, from);
      expect(pairs.copied(item.id, t)).toEqual(from);
      pairs.setCopied(item.id, t, null);
      expect(pairs.copied(item.id, t)).toBeNull();
      expect(db.prepare('select copied_from, copied_state_at from item_target_state').get())
        .toEqual({ copied_from: null, copied_state_at: null });
    });

    it('setCopied without a row throws a TypeError', () => {
      const t = addTarget('t1', 'local');
      const item = items.addFolder('/mnt/user/a', [], [t]);
      expect(() => pairs.setCopied(item.id, t, from)).toThrow(TypeError);
      expect(() => pairs.setCopied(item.id, t, null)).toThrow(TypeError);
    });

    it('update and setUpload leave copied as it is', () => {
      const t = addTarget('t1', 'local');
      const item = items.addFolder('/mnt/user/a', [], [t]);
      pairs.ensure(item.id, t);
      pairs.setCopied(item.id, t, from);
      pairs.update(item.id, t, { lastResult: 'ok', lastSnapshotId: 's1', firstComplete: true });
      pairs.setUpload(item.id, t, { doneBytes: 5, totalBytes: 10 });
      expect(pairs.copied(item.id, t)).toEqual(from);
    });

    it('get and ofItem are unchanged by a copied pair', () => {
      const t = addTarget('t1', 'local');
      const item = items.addFolder('/mnt/user/a', [], [t]);
      pairs.ensure(item.id, t);
      const plain = pairs.get(item.id, t);
      pairs.setCopied(item.id, t, from);
      expect(pairs.get(item.id, t)).toEqual(plain);
      expect(pairs.ofItem(item.id)).toEqual([plain]);
      expect(Object.keys(pairs.get(item.id, t)!)).not.toContain('copiedFrom');
      expect(Object.keys(pairs.get(item.id, t)!)).not.toContain('copied');
    });
  });

  it('removes the rows with the item', () => {
    const t = addTarget('t1', 'local');
    const item = items.addFolder('/mnt/user/a', [], [t]);
    pairs.ensure(item.id, t);
    items.remove(item.id);
    expect(pairs.get(item.id, t)).toBeNull();
    expect(db.prepare('select count(*) as n from item_target_state').get()).toEqual({ n: 0 });
  });
});
