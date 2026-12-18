import { describe, expect, it } from 'vitest';
import type { Schedule } from '../api-types.ts';
import { UPLOAD_STALL_MS } from '../limits.ts';
import type { PairState } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import { dueOf, neverSince, overdueAfterMs, pairView } from './pairs.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date('2026-12-01T12:00:00.000Z');
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();

describe('overdueAfterMs', () => {
  it.each<[string, Schedule, number | null]>([
    ['daily', { kind: 'daily', time: '03:00' }, 129_600_000],
    ['sundays', { kind: 'weekdays', weekdays: [7], time: '04:00' }, 648_000_000],
    ['Monday and Thursday: the widest gap is Thursday to Monday, 4 days', { kind: 'weekdays', weekdays: [1, 4], time: '04:00' }, 388_800_000],
    ['weekdays given out of order, and twice', { kind: 'weekdays', weekdays: [4, 1, 4], time: '04:00' }, 388_800_000],
    ['every day of the week: one day', { kind: 'weekdays', weekdays: [1, 2, 3, 4, 5, 6, 7], time: '04:00' }, 129_600_000],
    ['every 2 days', { kind: 'everyDays', days: 2, time: '02:00', from: '2026-12-01' }, 216_000_000],
    ['every 30 days', { kind: 'everyDays', days: 30, time: '02:00', from: '2026-12-01' }, 30 * DAY + 12 * HOUR],
    ['monthly', { kind: 'monthly', day: 1, time: '03:00' }, 2_721_600_000],
    ['manual', { kind: 'manual' }, null],
  ])('is right for %s', (_, schedule, expected) => {
    expect(overdueAfterMs(schedule)).toBe(expected);
  });
});

describe('pairView', () => {
  const DAILY: Schedule = { kind: 'daily', time: '03:00' };
  const WEEKLY: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
  const disk = (over: Partial<Target> = {}): Target => ({
    id: 't-disk', name: 'Lokale Platte', kind: 'local', location: '/mnt/disk1/backup', repoId: 'a'.repeat(64),
    createdAt: '2026-11-01T00:00:00.000Z', usedBytes: null, lastPrunedAt: null, expectedStates: null, settings: {},
    chunkerFrom: null, uploadLimitMbit: null, schedule: null, nextDueAt: null, lastScheduledAt: null,
    retention: { daily: 7, weekly: 4, monthly: 12 }, signin: null, checkedAt: null, missedAt: null,
    appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
    takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
    pruneFailures: 0, pruneFailedSince: null,
    freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null, ...over,
  });
  const box = (over: Partial<Target> = {}): Target => disk({ id: 't-box', name: 'Storage Box', kind: 'storagebox', uploadLimitMbit: 20, ...over });
  const pair = (over: Partial<PairState> = {}): PairState => ({
    itemId: 'i', targetId: 't-disk', lastSuccessAt: null, lastDurationSeconds: null, lastResult: null, lastWarning: null,
    lastSnapshotId: null, firstComplete: false, upload: null, ...over,
  });
  const done = (age: number, over: Partial<PairState> = {}): PairState =>
    pair({ lastSuccessAt: ago(age), lastResult: 'ok', firstComplete: true, ...over });
  const view = (p: PairState | null, t: Target, schedule: Schedule | null, working = false) => pairView(p, t, schedule, NOW, working);

  it('is waiting without a pair and without an attempt, and never overdue then', () => {
    expect(view(null, disk(), DAILY)).toEqual({
      targetId: 't-disk', targetName: 'Lokale Platte', kind: 'local', state: 'waiting', lastSuccessAt: null,
      nextDueAt: expect.any(String), overdueDays: null, upload: null,
    });
    expect(view(pair(), disk(), DAILY).state).toBe('waiting');
    expect(view(pair(), box(), DAILY).state).toBe('waiting');
  });

  it('is ok within the rhythm, and a weekly target 6 days old is no reason', () => {
    expect(view(done(10 * HOUR), disk(), DAILY).state).toBe('ok');
    expect(view(done(6 * DAY, { targetId: 't-box' }), disk(), WEEKLY)).toMatchObject({ state: 'ok', overdueDays: null });
  });

  it('is overdue after the gap of the rhythm and twelve hours, with whole days', () => {
    expect(view(done(8 * DAY), disk(), WEEKLY)).toMatchObject({ state: 'overdue', overdueDays: 8, lastSuccessAt: ago(8 * DAY) });
    expect(view(done(37 * HOUR), disk(), DAILY)).toMatchObject({ state: 'overdue', overdueDays: 1 });
    expect(view(done(35 * HOUR), disk(), DAILY).state).toBe('ok');
    // Only by hand, or a damaged rhythm: never.
    expect(view(done(100 * DAY), disk(), { kind: 'manual' }).state).toBe('ok');
    expect(view(done(100 * DAY), disk(), null)).toMatchObject({ state: 'ok', nextDueAt: null });
  });

  it('is failed after a failed backup, also when the target could not be reached', () => {
    // The pair holds only its last result: an unreachable target is a failed attempt like another; the log tells why.
    expect(view(done(5 * HOUR, { lastResult: 'error' }), disk(), DAILY).state).toBe('failed');
    expect(view(pair({ lastResult: 'error' }), disk(), DAILY).state).toBe('failed');
    // A failure goes before "overdue".
    expect(view(done(8 * DAY, { lastResult: 'error' }), disk(), WEEKLY).state).toBe('failed');
  });

  it('is unreadable when the last backup could not read files', () => {
    expect(view(done(HOUR, { lastResult: 'warning', lastWarning: 'unreadable' }), disk(), DAILY).state).toBe('unreadable');
    // Overdue is the worse of the two.
    expect(view(done(8 * DAY, { lastResult: 'warning', lastWarning: 'unreadable' }), disk(), WEEKLY).state).toBe('overdue');
  });

  describe('a first upload over the internet', () => {
    const upload = (over: Partial<NonNullable<PairState['upload']>> = {}): NonNullable<PairState['upload']> => ({
      doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, rateBytesPerSecond: null, progressAt: ago(HOUR), ...over,
    });
    const first = (over: Partial<PairState> = {}): PairState => pair({ targetId: 't-box', upload: upload(), ...over });

    it('is paused while no run works on it, and under way while one does', () => {
      expect(view(first(), box(), DAILY)).toMatchObject({
        state: 'first_upload_paused', lastSuccessAt: null,
        upload: { doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, remainingSeconds: 76_800, uploadLimitMbit: 20 },
      });
      expect(view(first(), box(), DAILY, true).state).toBe('first_upload');
    });

    it('uses the measured rate before the limit, and knows no time without either', () => {
      expect(view(first({ upload: upload({ rateBytesPerSecond: 6_400_000 }) }), box(), DAILY).upload!.remainingSeconds).toBe(30_000);
      expect(view(first(), box({ uploadLimitMbit: null }), DAILY).upload).toMatchObject({ remainingSeconds: null, uploadLimitMbit: null });
    });

    it('is never overdue, and stalled after two days without progress', () => {
      expect(view(first({ upload: upload({ progressAt: ago(UPLOAD_STALL_MS - HOUR) }) }), box(), WEEKLY).state).toBe('first_upload_paused');
      expect(view(first({ upload: upload({ progressAt: ago(UPLOAD_STALL_MS + HOUR) }) }), box(), WEEKLY).state).toBe('first_upload_stalled');
      expect(view(first({ upload: upload({ progressAt: ago(UPLOAD_STALL_MS + HOUR) }) }), box(), WEEKLY, true).state).toBe('first_upload_stalled');
    });

    it('is failed when the last attempt failed, whatever the progress', () => {
      expect(view(first({ lastResult: 'error' }), box(), DAILY, true)).toMatchObject({ state: 'failed', upload: { doneBytes: 120_000_000_000 } });
      expect(view(first({ lastResult: 'error', upload: upload({ progressAt: ago(5 * DAY) }) }), box(), DAILY).state).toBe('failed');
    });

    it('is waiting while it was never begun', () => {
      expect(view(pair({ targetId: 't-box' }), box(), DAILY)).toMatchObject({ state: 'waiting', upload: null });
    });

    it('is no first upload any more once complete: then it is ok', () => {
      expect(view(done(HOUR, { targetId: 't-box', upload: upload() }), box(), DAILY)).toMatchObject({ state: 'ok', upload: null });
    });
  });

  describe('a USB-Platte that a run by schedule found missing', () => {
    const usb = (missedAt: string | null): Target =>
      disk({ id: 't-usb', name: 'USB-Platte', kind: 'usb', location: '/mnt/disks/usb/backup', missedAt });
    const MISSED = ago(4 * DAY);

    it('is usb_missing, before overdue, before unreadable files and before ok', () => {
      expect(view(done(10 * DAY, { targetId: 't-usb' }), usb(MISSED), DAILY)).toMatchObject({ state: 'usb_missing', overdueDays: null });
      expect(view(done(HOUR, { targetId: 't-usb', lastWarning: 'unreadable' }), usb(MISSED), DAILY).state).toBe('usb_missing');
      expect(view(done(HOUR, { targetId: 't-usb' }), usb(MISSED), DAILY).state).toBe('usb_missing');
    });

    it('is usb_missing also before its first backup, which never came', () => {
      expect(view(null, usb(MISSED), DAILY).state).toBe('usb_missing');
      expect(view(pair({ targetId: 't-usb' }), usb(MISSED), DAILY).state).toBe('usb_missing');
    });

    it('leaves a failed backup failed: red goes first', () => {
      expect(view(done(HOUR, { targetId: 't-usb', lastResult: 'error' }), usb(MISSED), DAILY).state).toBe('failed');
    });

    it('is as before once nothing is missed', () => {
      expect(view(done(10 * DAY, { targetId: 't-usb' }), usb(null), DAILY)).toMatchObject({ state: 'overdue', overdueDays: 10 });
      expect(view(done(HOUR, { targetId: 't-usb' }), usb(null), DAILY).state).toBe('ok');
    });
  });

  describe('never backed up (Design 5.1)', () => {
    // Local time through the local constructor: ticked on Monday 30.11. 10:00, the first daily due time after it is
    // Tuesday 1.12. 03:00, and with the 12 hours of slack the pair is „noch nie" from 15:00 on.
    const TICKED = new Date(2026, 10, 30, 10, 0).toISOString();
    const at = (hour: number, minute = 0): Date => new Date(2026, 11, 1, hour, minute);
    const local = (p: PairState | null, t: Target, schedule: Schedule | null, now: Date, tickedAt: string | null = TICKED) =>
      pairView(p, t, schedule, now, false, tickedAt);

    it('never after the first due time after tickedAt plus 12 hours, not before', () => {
      expect(local(null, disk(), DAILY, at(14, 59)).state).toBe('waiting');
      expect(local(null, disk(), DAILY, at(15, 0)).state).toBe('waiting');
      expect(local(null, disk(), DAILY, at(15, 1))).toMatchObject({ state: 'never', overdueDays: null, lastSuccessAt: null });
      // A pair whose attempts left no result counts as never tried.
      expect(local(pair(), disk(), DAILY, at(15, 1)).state).toBe('never');
      // Without a time of the tick nothing is known: it waits.
      expect(local(null, disk(), DAILY, at(23, 0), null).state).toBe('waiting');
      // A failed attempt is failed, a begun first upload is a first upload, a success is ok: never only without them.
      expect(local(pair({ lastResult: 'error' }), disk(), DAILY, at(23, 0)).state).toBe('failed');
      expect(local(done(HOUR), disk(), DAILY, at(23, 0)).state).toBe('ok');
      expect(neverSince(DAILY, TICKED)).toEqual(new Date(2026, 11, 1, 3, 0));
    });

    it('never not for a target by hand', () => {
      expect(local(null, disk(), { kind: 'manual' }, at(23, 0)).state).toBe('waiting');
      expect(local(null, disk(), null, at(23, 0)).state).toBe('waiting');
      expect(neverSince({ kind: 'manual' }, TICKED)).toBeNull();
      expect(neverSince(null, TICKED)).toBeNull();
    });

    it('usb_missing before never', () => {
      const usb = disk({ id: 't-usb', name: 'USB-Platte', kind: 'usb', location: '/mnt/disks/usb/backup', missedAt: at(3, 0).toISOString() });
      expect(local(null, usb, DAILY, at(23, 0)).state).toBe('usb_missing');
      expect(local(null, { ...usb, missedAt: null }, DAILY, at(23, 0)).state).toBe('never');
    });
  });

  it('a warning without unreadable is warning, with unreadable stays unreadable', () => {
    expect(view(done(HOUR, { lastResult: 'warning' }), disk(), DAILY)).toMatchObject({ state: 'warning', overdueDays: null });
    expect(view(done(HOUR, { lastResult: 'warning', lastWarning: 'unreadable' }), disk(), DAILY).state).toBe('unreadable');
    // Overdue and failed go before it, as before unreadable files.
    expect(view(done(8 * DAY, { lastResult: 'warning' }), disk(), WEEKLY).state).toBe('overdue');
    expect(view(done(HOUR, { lastResult: 'ok' }), disk(), DAILY).state).toBe('ok');
  });

  describe('the due time', () => {
    it('is the stored one, else worked out; never before now; none for manual or a damaged rhythm', () => {
      expect(dueOf({ nextDueAt: '2026-12-03T02:00:00.000Z' }, DAILY, NOW)).toBe('2026-12-03T02:00:00.000Z');
      expect(dueOf({ nextDueAt: '2026-11-20T02:00:00.000Z' }, DAILY, NOW)).toBe(NOW.toISOString());
      expect(dueOf({ nextDueAt: null }, DAILY, NOW)).not.toBeNull();
      expect(Date.parse(dueOf({ nextDueAt: null }, DAILY, NOW)!)).toBeGreaterThan(NOW.getTime());
      expect(dueOf({ nextDueAt: '2026-12-03T02:00:00.000Z' }, { kind: 'manual' }, NOW)).toBeNull();
      expect(dueOf({ nextDueAt: '2026-12-03T02:00:00.000Z' }, null, NOW)).toBeNull();
    });
  });
});
