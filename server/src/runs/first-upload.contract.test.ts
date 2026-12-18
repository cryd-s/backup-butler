// The interface (the overview over pairs) consumes remainingSeconds and uploadStalled; these are its tests of the two,
// written against the signatures of the plan and kept beside first-upload.test.ts.
import { describe, expect, it } from 'vitest';
import { UPLOAD_STALL_MS } from '../limits.ts';
import type { PairState } from '../store/pairs.ts';
import { remainingSeconds, uploadStalled } from './first-upload.ts';

const NOW = new Date('2026-12-01T12:00:00.000Z');
const upload = (over: Partial<NonNullable<PairState['upload']>> = {}): NonNullable<PairState['upload']> => ({
  doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, rateBytesPerSecond: null, progressAt: NOW.toISOString(), ...over,
});
const pair = (over: Partial<PairState> = {}): PairState => ({
  itemId: 'i', targetId: 't', lastSuccessAt: null, lastDurationSeconds: null, lastResult: null, lastWarning: null,
  lastSnapshotId: null, firstComplete: false, upload: upload(), ...over,
});

describe('remainingSeconds', () => {
  it('divides what is left by the measured rate', () => {
    expect(remainingSeconds(upload({ rateBytesPerSecond: 2_500_000 }), 20)).toBe(76_800);
  });

  it('takes the limit in bytes per second while nothing is measured, also after a changed limit', () => {
    // 20 Mbit/s = 2 500 000 B/s
    expect(remainingSeconds(upload({ rateBytesPerSecond: null }), 20)).toBe(76_800);
  });

  it('knows nothing without a rate and without a limit, and without a total', () => {
    expect(remainingSeconds(upload({ rateBytesPerSecond: null }), null)).toBeNull();
    expect(remainingSeconds(upload({ totalBytes: null, rateBytesPerSecond: 1000 }), 20)).toBeNull();
  });

  it('never goes below zero', () => {
    expect(remainingSeconds(upload({ doneBytes: 5000, totalBytes: 4000, rateBytesPerSecond: 1000 }), null)).toBe(0);
  });
});

describe('uploadStalled', () => {
  // The boundary is the one of first-upload.test.ts: stalled from exactly two days on.
  it('is true from two days without progress of an unfinished first upload on', () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    expect(uploadStalled(pair({ upload: upload({ progressAt: at(UPLOAD_STALL_MS) }) }), NOW)).toBe(true);
    expect(uploadStalled(pair({ upload: upload({ progressAt: at(UPLOAD_STALL_MS - 1) }) }), NOW)).toBe(false);
  });

  it('is false for a pair without upload, a complete one and one without a time of progress', () => {
    const old = new Date(NOW.getTime() - 3 * UPLOAD_STALL_MS).toISOString();
    expect(uploadStalled(pair({ upload: null }), NOW)).toBe(false);
    expect(uploadStalled(pair({ firstComplete: true, upload: upload({ progressAt: old }) }), NOW)).toBe(false);
    expect(uploadStalled(pair({ upload: upload({ progressAt: null }) }), NOW)).toBe(false);
  });
});
