import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Schedule } from '../api-types.ts';
import { firstDay, nextDue, scheduleOf, sentScheduleOf, settleSchedule } from './next.ts';

describe('schedule/next', () => {
  let oldTz: string | undefined;
  beforeAll(() => {
    oldTz = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
  });
  afterAll(() => {
    if (oldTz === undefined) delete process.env.TZ;
    else process.env.TZ = oldTz;
  });

  const due = (schedule: Schedule, after: string) => nextDue(schedule, new Date(after))?.toISOString() ?? null;
  const daily = (time: string): Schedule => ({ kind: 'daily', time });
  const M31: Schedule = { kind: 'monthly', day: 31, time: '02:00' };
  const rows: Array<[string, Schedule, string, string]> = [
    ['daily, a second before', daily('03:00'), '2026-12-01T01:59:59.000Z', '2026-12-01T02:00:00.000Z'],
    ['daily, at the time itself', daily('03:00'), '2026-12-01T02:00:00.000Z', '2026-12-02T02:00:00.000Z'],
    ['weekdays, Tuesday to Thursday', { kind: 'weekdays', weekdays: [4, 1], time: '04:00' }, '2026-12-01T11:00:00.000Z', '2026-12-03T03:00:00.000Z'],
    ['monthly 31 in February', M31, '2027-01-31T01:00:00.000Z', '2027-02-28T01:00:00.000Z'],
    ['monthly 31 in March', M31, '2027-02-28T01:00:00.000Z', '2027-03-31T00:00:00.000Z'],
    ['monthly 30 in a leap February', { kind: 'monthly', day: 30, time: '02:00' }, '2028-02-01T00:00:00.000Z', '2028-02-29T01:00:00.000Z'],
    ['Lücke: 02:30 does not exist', daily('02:30'), '2027-03-27T12:00:00.000Z', '2027-03-28T01:00:00.000Z'],
    ['Lücke: 02:00 does not exist', daily('02:00'), '2027-03-27T12:00:00.000Z', '2027-03-28T01:00:00.000Z'],
    ['Lücke: the day after', daily('02:30'), '2027-03-28T01:00:00.000Z', '2027-03-29T00:30:00.000Z'],
    ['doppelt: the first 02:30', daily('02:30'), '2027-10-30T12:00:00.000Z', '2027-10-31T00:30:00.000Z'],
    ['doppelt: not the second', daily('02:30'), '2027-10-31T00:30:00.000Z', '2027-11-01T01:30:00.000Z'],
    ['doppelt: nor from within it', daily('02:30'), '2027-10-31T01:10:00.000Z', '2027-11-01T01:30:00.000Z'],
  ];
  it.each(rows)('%s', (_name, schedule, after, expected) => {
    expect(due(schedule, after)).toBe(expected);
  });
  it('has no due time for „Nur von Hand"', () => {
    expect(nextDue({ kind: 'manual' }, new Date())).toBeNull();
  });

  it('cleans a schedule', () => {
    expect(scheduleOf({ kind: 'weekdays', weekdays: [7, 1, 1], time: '04:30', mehr: 1 })).toEqual({ kind: 'weekdays', weekdays: [1, 7], time: '04:30' });
    expect(scheduleOf({ kind: 'manual', time: '03:00' })).toEqual({ kind: 'manual' });
  });
  it.each([
    null, 'daily', {}, { kind: 'daily' }, { kind: 'daily', time: '24:00' }, { kind: 'daily', time: '3:00' },
    { kind: 'weekdays', weekdays: [], time: '03:00' }, { kind: 'weekdays', weekdays: [8], time: '03:00' },
    { kind: 'monthly', day: 0, time: '03:00' }, { kind: 'monthly', day: 32, time: '03:00' }, { kind: 'monthly', day: 1.5, time: '03:00' },
  ])('refuses %j', (value) => {
    expect(scheduleOf(value)).toBeNull();
  });

  describe('every N days', () => {
    const every2 = { kind: 'everyDays', days: 2, time: '02:00', from: '2026-12-01' } as const;
    const every = (days: number, time: string, from: string): Schedule => ({ kind: 'everyDays', days, time, from });

    it('runs on the grid from `from`, and an outage moves nothing', () => {
      expect(nextDue(every2, new Date('2026-11-30T12:00:00+01:00'))).toEqual(new Date('2026-12-01T02:00:00+01:00'));
      expect(nextDue(every2, new Date('2026-12-01T02:00:00+01:00'))).toEqual(new Date('2026-12-03T02:00:00+01:00'));
      expect(nextDue(every2, new Date('2026-12-06T09:00:00+01:00'))).toEqual(new Date('2026-12-07T02:00:00+01:00'));
    });
    it('goes over the end of a month', () => {
      expect(due(every(2, '02:00', '2026-01-30'), '2026-01-30T01:30:00.000Z')).toBe('2026-02-01T01:00:00.000Z');
    });
    it('goes over the end of a year', () => {
      expect(due(every(3, '02:00', '2026-12-31'), '2026-12-31T01:30:00.000Z')).toBe('2027-01-03T01:00:00.000Z');
    });
    it('skips the missing 02:30 in March', () => {
      expect(due(every(2, '02:30', '2027-03-26'), '2027-03-26T12:00:00.000Z')).toBe('2027-03-28T01:00:00.000Z');
    });
    it('takes the first 02:30 in October', () => {
      expect(due(every(2, '02:30', '2026-10-23'), '2026-10-23T12:00:00.000Z')).toBe('2026-10-25T00:30:00.000Z');
    });
    it('works for 2 and for 30 days', () => {
      expect(due(every(2, '02:00', '2026-12-01'), '2026-12-01T01:30:00.000Z')).toBe('2026-12-03T01:00:00.000Z');
      expect(due(every(30, '02:00', '2026-12-01'), '2026-12-01T01:30:00.000Z')).toBe('2026-12-31T01:00:00.000Z');
    });
    it('keeps the grid across the change of time', () => {
      // 2026-10-23 plus 4 days is the 27th, after the change on the 25th.
      expect(due(every(2, '02:00', '2026-10-23'), '2026-10-25T12:00:00.000Z')).toBe('2026-10-27T01:00:00.000Z');
    });

    it('cleans an every-N-days schedule', () => {
      expect(scheduleOf({ ...every2, extra: 1 })).toEqual(every2);
    });
    it.each([
      { ...every2, days: 1 }, { ...every2, days: 31 }, { ...every2, days: 2.5 }, { kind: 'everyDays', days: 2, time: '02:00' },
      { ...every2, from: '2026-02-30' }, { ...every2, from: '30.11.2026' }, { ...every2, time: '24:00' },
    ])('refuses %j', (value) => {
      expect(scheduleOf(value)).toBeNull();
    });

    it('takes today when the time is still ahead, else tomorrow', () => {
      expect(firstDay('22:00', new Date('2026-11-30T21:59:00+01:00'))).toBe('2026-11-30');
      expect(firstDay('22:00', new Date('2026-11-30T22:00:00+01:00'))).toBe('2026-12-01');
    });

    describe('settleSchedule', () => {
      const now = new Date('2026-11-30T23:00:00+01:00');
      it('sets `from` for another number, another time and another kind', () => {
        expect(settleSchedule({ kind: 'everyDays', days: 3, time: '02:00' }, every2, now)).toEqual(every(3, '02:00', '2026-12-01'));
        expect(settleSchedule({ kind: 'everyDays', days: 2, time: '22:00' }, every2, now)).toEqual(every(2, '22:00', '2026-12-01'));
        expect(settleSchedule({ kind: 'everyDays', days: 2, time: '23:30' }, { kind: 'daily', time: '23:30' }, now))
          .toEqual(every(2, '23:30', '2026-11-30'));
        expect(settleSchedule({ kind: 'everyDays', days: 2, time: '02:00' }, null, now)).toEqual(every(2, '02:00', '2026-12-01'));
      });
      it('keeps the stored `from` for the same rhythm, also when `from` is sent', () => {
        expect(settleSchedule({ kind: 'everyDays', days: 2, time: '02:00' }, every(2, '02:00', '2026-11-20'), now))
          .toEqual(every(2, '02:00', '2026-11-20'));
        expect(settleSchedule(every(2, '02:00', '2030-01-01'), every(2, '02:00', '2026-11-20'), now)).toEqual(every(2, '02:00', '2026-11-20'));
      });
      it('passes the other kinds on', () => {
        expect(settleSchedule({ kind: 'daily', time: '03:00' }, every2, now)).toEqual({ kind: 'daily', time: '03:00' });
      });
    });

    describe('sentScheduleOf', () => {
      const now = new Date('2026-11-30T23:00:00+01:00');
      it('takes every-N-days without `from`', () => {
        expect(sentScheduleOf({ kind: 'everyDays', days: 2, time: '02:00' }, null, now)).toEqual(every(2, '02:00', '2026-12-01'));
      });
      it('passes over a sent `from`, even a bad one', () => {
        expect(sentScheduleOf({ kind: 'everyDays', days: 2, time: '02:00', from: 'gestern' }, null, now)).toEqual(every(2, '02:00', '2026-12-01'));
        expect(sentScheduleOf({ ...every2, from: '2020-01-01' }, every2, now)).toEqual(every2);
      });
      it('refuses 31 days, a bad time and no schedule', () => {
        expect(sentScheduleOf({ kind: 'everyDays', days: 31, time: '02:00' }, null, now)).toBeNull();
        expect(sentScheduleOf({ kind: 'everyDays', days: 2, time: '25:00' }, null, now)).toBeNull();
        expect(sentScheduleOf({ kind: 'everyDays', days: 2 }, null, now)).toBeNull();
        expect(sentScheduleOf(null, null, now)).toBeNull();
        expect(sentScheduleOf({ kind: 'daily' }, null, now)).toBeNull();
      });
      it('cleans the other kinds', () => {
        expect(sentScheduleOf({ kind: 'daily', time: '03:00', x: 1 }, null, now)).toEqual({ kind: 'daily', time: '03:00' });
      });
    });
  });
});
