import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UPLOAD_PROGRESS_WRITE_MS, UPLOAD_RATE_MIN_MS, UPLOAD_STALL_MS } from '../limits.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore, type PairState } from '../store/pairs.ts';
import { TargetStore } from '../store/targets.ts';
import { isFirstUpload, remainingSeconds, UploadProgress, uploadStalled } from './first-upload.ts';

const GB = 1_000_000_000;
const START = '2026-12-01T10:00:00.000Z';

/** A pair as the store gives it, begun or not. */
function pairWith(patch: Partial<PairState> = {}): PairState {
  return {
    itemId: 'i1', targetId: 't1', lastSuccessAt: null, lastDurationSeconds: null, lastResult: null, lastWarning: null,
    lastSnapshotId: null, firstComplete: false, upload: null, ...patch,
  };
}

describe('remainingSeconds', () => {
  const upload = (rate: number | null, totalBytes: number | null = 312 * GB) =>
    ({ doneBytes: 120 * GB, totalBytes, rateBytesPerSecond: rate, progressAt: START });

  it('divides what is left by the rate measured, also when there is a limit', () => {
    expect(remainingSeconds(upload(2_500_000), null)).toBe(76_800);
    expect(remainingSeconds(upload(2_500_000), 40)).toBe(76_800);
  });

  it('takes the limit while no rate is measured', () => {
    expect(remainingSeconds(upload(null), 20)).toBe(76_800);
  });

  it('knows none without a rate and without a limit, or without a total', () => {
    expect(remainingSeconds(upload(null), null)).toBeNull();
    expect(remainingSeconds(upload(2_500_000, null), 20)).toBeNull();
  });

  it('says 0 once nothing is left', () => {
    expect(remainingSeconds({ doneBytes: 5, totalBytes: 4, rateBytesPerSecond: 1, progressAt: null }, null)).toBe(0);
  });
});

describe('uploadStalled', () => {
  const now = new Date(START);
  const ago = (ms: number): string => new Date(now.getTime() - ms).toISOString();
  const begun = (progressAt: string | null, firstComplete = false): PairState =>
    pairWith({ firstComplete, upload: { doneBytes: 10, totalBytes: 100, rateBytesPerSecond: null, progressAt } });

  it('warns after two days without progress, not a minute before', () => {
    expect(UPLOAD_STALL_MS).toBe(48 * 3_600_000);
    expect(uploadStalled(begun(ago(47 * 3_600_000 + 59 * 60_000)), now)).toBe(false);
    expect(uploadStalled(begun(ago(48 * 3_600_000)), now)).toBe(true);
  });

  it('never warns for a complete pair, nor for one never begun', () => {
    expect(uploadStalled(begun(ago(30 * 86_400_000), true), now)).toBe(false);
    expect(uploadStalled(pairWith(), now)).toBe(false);
  });
});

describe('isFirstUpload', () => {
  it('holds over the internet until the first state is complete', () => {
    expect(isFirstUpload({ kind: 'storagebox' }, null)).toBe(true);
    expect(isFirstUpload({ kind: 'sftp' }, pairWith())).toBe(true);
    expect(isFirstUpload({ kind: 'storagebox' }, pairWith({ firstComplete: true }))).toBe(false);
    expect(isFirstUpload({ kind: 'local' }, null)).toBe(false);
    expect(isFirstUpload({ kind: 'nas' }, pairWith())).toBe(false);
  });
});

describe('UploadProgress', () => {
  let dir: string;
  let db: DatabaseSync;
  let pairs: PairStore;
  let t: number;
  let key: { itemId: string; targetId: string };
  const now = (): Date => new Date(t);
  const stored = () => pairs.get(key.itemId, key.targetId)!.upload;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-upload-'));
    db = openDatabase(path.join(dir, 'config'));
    pairs = new PairStore(db);
    const box = new TargetStore(db).add({
      name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64),
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
    });
    const item = new ItemStore(db).addFolder(path.join(dir, 'Fotos'), [], [box.id]);
    key = { itemId: item.id, targetId: box.id };
    pairs.ensure(item.id, box.id);
    t = Date.parse(START);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('marks a pair begun with 0 bytes, and keeps what an earlier attempt reached', () => {
    new UploadProgress(pairs, key, now).begin();
    // When it began counts as its last progress, so that two days without any growth warn as well.
    expect(stored()).toEqual({ doneBytes: 0, totalBytes: null, rateBytesPerSecond: null, progressAt: START });
    t += 3_600_000;
    new UploadProgress(pairs, key, now).begin();
    expect(stored()).toEqual({ doneBytes: 0, totalBytes: null, rateBytesPerSecond: null, progressAt: START });
    pairs.setUpload(key.itemId, key.targetId, { doneBytes: 500, totalBytes: 1000 });
    new UploadProgress(pairs, key, now).begin();
    expect(stored()).toMatchObject({ doneBytes: 500, totalBytes: 1000, progressAt: START });
  });

  it('warns two days after an upload began that never grew', () => {
    new UploadProgress(pairs, key, now).begin();
    const pair = pairs.get(key.itemId, key.targetId)!;
    expect(uploadStalled(pair, new Date(t + UPLOAD_STALL_MS - 1))).toBe(false);
    expect(uploadStalled(pair, new Date(t + UPLOAD_STALL_MS))).toBe(true);
  });

  it('writes at most once a minute, only when the mark grew, and at once on a flush', () => {
    const progress = new UploadProgress(pairs, key, now);
    progress.begin();
    progress.seen(100, 1000);
    t += UPLOAD_PROGRESS_WRITE_MS - 1;
    progress.seen(200, 1000);
    expect(stored()!.doneBytes).toBe(0);
    t += 1;
    progress.seen(300, 1000);
    expect(stored()).toMatchObject({ doneBytes: 300, totalBytes: 1000, progressAt: new Date(t).toISOString() });
    // A minute on without growth: nothing is written.
    t += UPLOAD_PROGRESS_WRITE_MS;
    progress.seen(300, 1000);
    expect(stored()!.progressAt).toBe(new Date(t - UPLOAD_PROGRESS_WRITE_MS).toISOString());
    progress.seen(400, 1000);
    expect(stored()!.doneBytes).toBe(400);
    t += 1;
    progress.seen(450, 1000);
    expect(stored()!.doneBytes).toBe(400);
    progress.flush('yield');
    expect(stored()!.doneBytes).toBe(450);
  });

  it('says rereading below the mark the attempt began with', () => {
    pairs.setUpload(key.itemId, key.targetId, { doneBytes: 500, totalBytes: 1000 });
    const progress = new UploadProgress(pairs, key, now);
    progress.begin();
    expect(progress.seen(200, 1000)).toEqual({ rereading: true });
    expect(progress.rereadOf).toBe(500);
    expect(progress.seen(500, 1000)).toEqual({ rereading: false });
    expect(progress.seen(600, 1000)).toEqual({ rereading: false });
  });

  it('measures the rate over the growth beyond the old mark, after ten minutes of it, then every ten minutes and at the end', () => {
    pairs.setUpload(key.itemId, key.targetId, { doneBytes: 1_000_000, totalBytes: 10 * GB });
    const progress = new UploadProgress(pairs, key, now);
    progress.begin();
    // Rereading takes a while and is not counted.
    t += 300_000;
    progress.seen(1_000_000, 10 * GB);
    progress.seen(1_000_001, 10 * GB);
    t += UPLOAD_RATE_MIN_MS - 1;
    progress.seen(500_000_000, 10 * GB);
    expect(stored()!.rateBytesPerSecond).toBeNull();
    t += 1;
    progress.seen(601_000_000, 10 * GB);
    expect(stored()!.rateBytesPerSecond).toBe(1_000_000);
    // Five minutes on: the rate is not written again, the progress is.
    t += 300_000;
    progress.seen(751_000_000, 10 * GB);
    expect(stored()).toMatchObject({ doneBytes: 751_000_000, rateBytesPerSecond: 1_000_000 });
    t += 300_000;
    progress.seen(1_201_000_000, 10 * GB);
    expect(stored()!.rateBytesPerSecond).toBe(1_000_000);
    t += 60_000;
    progress.seen(1_261_000_000, 10 * GB);
    progress.flush('end');
    expect(stored()!.rateBytesPerSecond).toBe(1_000_000);
    expect(progress.upload).toMatchObject({ doneBytes: 1_261_000_000, rateBytesPerSecond: 1_000_000 });
  });

  it('clears the rate on a restart for the limit, and keeps it after an attempt shorter than ten minutes', () => {
    pairs.setUpload(key.itemId, key.targetId, { doneBytes: 1000, totalBytes: 10 * GB, rateBytesPerSecond: 2_500_000 });
    const progress = new UploadProgress(pairs, key, now);
    progress.begin();
    expect(progress.upload.rateBytesPerSecond).toBe(2_500_000);
    t += 60_000;
    progress.seen(5000, 10 * GB);
    progress.flush('cancel');
    expect(stored()).toMatchObject({ doneBytes: 5000, rateBytesPerSecond: 2_500_000 });
    progress.flush('limit');
    expect(stored()).toMatchObject({ doneBytes: 5000, rateBytesPerSecond: null });
    expect(progress.upload.rateBytesPerSecond).toBeNull();
  });
});
