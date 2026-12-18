import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UPLOAD_PROGRESS_WRITE_MS } from '../limits.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { TargetStore } from '../store/targets.ts';
import { FirstCopyProgress } from './first-copy.ts';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const START = '2026-12-01T10:00:00.000Z';

describe('FirstCopyProgress', () => {
  let dir: string;
  let db: DatabaseSync;
  let pairs: PairStore;
  let t: number;
  let key: { itemId: string; targetId: string };
  let writes: number;
  const now = (): Date => new Date(t);
  const stored = () => pairs.get(key.itemId, key.targetId)!.upload;
  /** The store, counting the writes of the progress. */
  const counted = (): Pick<PairStore, 'get' | 'setUpload'> => ({
    get: (itemId, targetId) => pairs.get(itemId, targetId),
    setUpload: (itemId, targetId, patch) => {
      writes += 1;
      pairs.setUpload(itemId, targetId, patch);
    },
  });
  const packs = (packsDone: number, packsTotal: number) => ({ percent: packsDone / packsTotal, packsDone, packsTotal });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-copy-'));
    db = openDatabase(path.join(dir, 'config'));
    pairs = new PairStore(db);
    const box = new TargetStore(db).add({
      name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64),
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
    });
    const item = new ItemStore(db).addFolder(path.join(dir, 'Nextcloud'), [], [box.id]);
    key = { itemId: item.id, targetId: box.id };
    pairs.ensure(item.id, box.id);
    t = Date.parse(START);
    writes = 0;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('CL4: a resumed attempt goes on from the stored value and never back', () => {
    pairs.setUpload(key.itemId, key.targetId, { doneBytes: 300 * MIB, totalBytes: GIB, progressAt: START });
    const progress = new FirstCopyProgress(pairs, key, now);
    progress.begin(GIB);
    // restic counts only the packs still missing: 0 of 9 is where the last attempt got to.
    progress.seen(packs(0, 9));
    expect(progress.upload.doneBytes).toBe(300 * MIB);
    progress.seen(packs(3, 9));
    expect(progress.upload.doneBytes).toBe(300 * MIB + Math.floor((3 / 9) * (GIB - 300 * MIB)));
    // A line with fewer packs (restic's count never goes back, but should it) does not lower it.
    const reached = progress.upload.doneBytes;
    progress.seen(packs(1, 9));
    expect(progress.upload.doneBytes).toBe(reached);
    progress.seen(packs(9, 9));
    expect(progress.upload.doneBytes).toBeLessThan(GIB);
    expect(progress.upload.doneBytes).toBeGreaterThan(reached);
    progress.flush('end');
    expect(stored()).toMatchObject({ doneBytes: GIB, totalBytes: GIB });
  });

  it('CL4: each new attempt starts from what the one before stored', () => {
    const first = new FirstCopyProgress(pairs, key, now);
    first.begin(GIB);
    first.seen(packs(4, 8));
    first.flush('yield');
    expect(stored()!.doneBytes).toBe(GIB / 2);
    t += 86_400_000;
    const second = new FirstCopyProgress(pairs, key, now);
    second.begin(GIB);
    second.seen(packs(0, 4));
    expect(second.upload.doneBytes).toBe(GIB / 2);
    second.seen(packs(2, 4));
    expect(second.upload.doneBytes).toBe(GIB / 2 + GIB / 4);
  });

  it('the first attempt starts at 0', () => {
    const progress = new FirstCopyProgress(pairs, key, now);
    progress.begin(GIB);
    // Begun: 0 bytes, the total known, and when it began counts as its last progress.
    expect(stored()).toEqual({ doneBytes: 0, totalBytes: GIB, rateBytesPerSecond: null, progressAt: START });
    expect(progress.upload).toEqual({ doneBytes: 0, totalBytes: GIB, rateBytesPerSecond: null, progressAt: START });
    progress.seen(packs(1, 4));
    expect(progress.upload.doneBytes).toBe(GIB / 4);
  });

  it('an unknown size keeps done and total as stored (CP40)', () => {
    pairs.setUpload(key.itemId, key.targetId, { doneBytes: 300 * MIB, totalBytes: GIB, progressAt: START });
    const progress = new FirstCopyProgress(pairs, key, now);
    progress.begin(null);
    t += UPLOAD_PROGRESS_WRITE_MS;
    progress.seen(packs(5, 9));
    expect(progress.upload).toMatchObject({ doneBytes: 300 * MIB, totalBytes: GIB, progressAt: START });
    progress.flush('end');
    expect(stored()).toMatchObject({ doneBytes: 300 * MIB, totalBytes: GIB, progressAt: START });
  });

  it('an unknown size of a pair never begun: 0 bytes, no total', () => {
    const progress = new FirstCopyProgress(pairs, key, now);
    progress.begin(null);
    progress.seen(packs(5, 9));
    progress.flush('error');
    expect(stored()).toEqual({ doneBytes: 0, totalBytes: null, rateBytesPerSecond: null, progressAt: START });
  });

  it('written at most once a minute and at once on each flush', () => {
    const progress = new FirstCopyProgress(counted(), key, now);
    progress.begin(GIB);
    expect(writes).toBe(1);
    t += 1_000;
    progress.seen(packs(1, 100));
    t += UPLOAD_PROGRESS_WRITE_MS - 2_000;
    progress.seen(packs(2, 100));
    expect(writes).toBe(1);
    expect(stored()!.doneBytes).toBe(0);
    t += 1_000;
    progress.seen(packs(3, 100));
    expect(writes).toBe(2);
    expect(stored()!.doneBytes).toBe(Math.floor(0.03 * GIB));
    // Nothing grew: nothing written, however long it takes.
    t += 5 * UPLOAD_PROGRESS_WRITE_MS;
    progress.seen(packs(3, 100));
    expect(writes).toBe(2);
    t += 1_000;
    progress.seen(packs(4, 100));
    expect(writes).toBe(3);
    // Each flush writes at once, whatever the minute says.
    t += 1_000;
    progress.seen(packs(5, 100));
    expect(writes).toBe(3);
    for (const reason of ['yield', 'limit', 'cancel', 'error', 'end'] as const) progress.flush(reason);
    expect(writes).toBe(8);
  });

  it('progressAt only when done grew', () => {
    pairs.setUpload(key.itemId, key.targetId, { doneBytes: 300 * MIB, totalBytes: GIB, progressAt: START });
    const progress = new FirstCopyProgress(pairs, key, now);
    t += 3_600_000;
    progress.begin(GIB);
    // Beginning anew is no progress.
    expect(progress.upload.progressAt).toBe(START);
    t += 60_000;
    progress.seen(packs(0, 9));
    expect(progress.upload.progressAt).toBe(START);
    progress.flush('minute');
    expect(stored()!.progressAt).toBe(START);
    t += 60_000;
    progress.seen(packs(1, 9));
    const grewAt = new Date(t).toISOString();
    expect(progress.upload.progressAt).toBe(grewAt);
    t += 60_000;
    progress.seen(packs(1, 9));
    progress.flush('yield');
    expect(stored()!.progressAt).toBe(grewAt);
  });

  it('a changed limit clears the rate; the rest of the attempt is kept', () => {
    pairs.setUpload(key.itemId, key.targetId, { doneBytes: 0, totalBytes: GIB, rateBytesPerSecond: 1_000_000, progressAt: START });
    const progress = new FirstCopyProgress(pairs, key, now);
    progress.begin(GIB);
    progress.seen(packs(1, 2));
    progress.flush('limit');
    expect(stored()).toMatchObject({ doneBytes: GIB / 2, totalBytes: GIB, rateBytesPerSecond: null });
  });

  it('a pair without a row is refused before anything is written', () => {
    const progress = new FirstCopyProgress(counted(), { itemId: key.itemId, targetId: 'missing' }, now);
    expect(() => progress.begin(GIB)).toThrow(TypeError);
    expect(writes).toBe(0);
  });
});
