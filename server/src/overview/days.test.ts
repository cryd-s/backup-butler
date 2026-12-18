import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunResult } from '../api-types.ts';
import { openMemoryDatabase } from '../store/db.ts';
import { RunStore } from '../store/runs.ts';
import { dayResults, lastDays, localDay, worstOfDay } from './days.ts';

describe('the days of the overview (Etappe 11, T7.3)', () => {
  // The days are counted in the server's zone; each test names the zone it runs in.
  let savedZone: string | undefined;
  beforeEach(() => {
    savedZone = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
  });
  afterEach(() => {
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  });

  it('worstOfDay: error > warning > ok > interrupted > cancelled (L1)', () => {
    expect(worstOfDay(['ok', 'interrupted'])).toBe('ok'); expect(worstOfDay(['ok', 'cancelled'])).toBe('ok');
    expect(worstOfDay(['warning', 'ok'])).toBe('warning'); expect(worstOfDay(['interrupted', 'cancelled'])).toBe('interrupted');
    expect(worstOfDay(['ok', 'error', 'warning'])).toBe('error'); expect(worstOfDay([])).toBeNull();
    // The order of the runs does not matter.
    expect(worstOfDay(['interrupted', 'ok'])).toBe('ok'); expect(worstOfDay(['cancelled'])).toBe('cancelled');
    expect(worstOfDay(['cancelled', 'interrupted', 'warning', 'ok'])).toBe('warning');
  });

  it('lastDays counts calendar days over the switch to summer and to winter time (Europe/Berlin, 29.3. and 25.10.2026)', () => {
    // Half past midnight right after each switch: 24 hours back would land on the wrong day.
    expect(lastDays(new Date(2026, 2, 30, 0, 30), 3)).toEqual(['2026-03-28', '2026-03-29', '2026-03-30']);
    expect(lastDays(new Date(2026, 2, 29, 23, 30), 2)).toEqual(['2026-03-28', '2026-03-29']);
    expect(lastDays(new Date(2026, 9, 26, 0, 30), 3)).toEqual(['2026-10-24', '2026-10-25', '2026-10-26']);
    expect(lastDays(new Date(2026, 9, 25, 23, 30), 2)).toEqual(['2026-10-24', '2026-10-25']);
    // Over the turn of a month and of a year; 28 days, each once, the last one today.
    const days = lastDays(new Date(2027, 0, 3, 12, 0), 28);
    expect(days).toHaveLength(28);
    expect(new Set(days).size).toBe(28);
    expect(days[0]).toBe('2026-12-07');
    expect(days.slice(-4)).toEqual(['2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']);
    expect(lastDays(new Date(2026, 2, 1, 12, 0), 2)).toEqual(['2026-02-28', '2026-03-01']);
  });

  it('dayResults gives exactly 28 days, the last today, null for a day without run', () => {
    const now = new Date(2026, 11, 13, 12, 0);
    const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0).toISOString();
    const days = dayResults([
      { result: 'ok', at: at(13, 3) },
      { result: 'warning', at: at(12, 3) },
      { result: 'ok', at: at(12, 9) },
      { result: 'cancelled', at: at(11, 3) },
    ], now);
    expect(days).toHaveLength(28);
    expect(days[0]).toEqual({ day: '2026-11-16', result: null });
    expect(days.at(-1)).toEqual({ day: '2026-12-13', result: 'ok' });
    expect(days.at(-2)).toEqual({ day: '2026-12-12', result: 'warning' });
    expect(days.at(-3)).toEqual({ day: '2026-12-11', result: 'cancelled' });
    expect(days.slice(0, -3).every((day) => day.result === null)).toBe(true);
    expect(days.map((day) => day.day)).toEqual(lastDays(now, 28));
    // Without any run: 28 days of null.
    expect(dayResults([], now)).toEqual(lastDays(now, 28).map((day) => ({ day, result: null })));
  });

  it('a run queued before midnight and started after it counts for the day of its start', () => {
    let clock = new Date(2026, 11, 11, 23, 59);
    const db = openMemoryDatabase();
    try {
      const runs = new RunStore(db, () => clock);
      const late = runs.add('schedule', { kind: 'all' });
      clock = new Date(2026, 11, 12, 0, 1);
      runs.begin(late, { itemCount: 1, areas: ['folders'] });
      runs.finish(late, 'error', { newBytes: 0, itemCount: 1, areas: ['folders'] });
      // One cancelled while it waited, queued on the 11th: its queue time counts.
      clock = new Date(2026, 11, 11, 23, 0);
      const waited = runs.add('manual', { kind: 'all' });
      runs.finish(waited, 'cancelled', { newBytes: 0, itemCount: 0, areas: [] });
      const now = new Date(2026, 11, 13, 12, 0);
      const rows = runs.backupResultsSince(new Date(2026, 10, 15).toISOString());
      const days = dayResults(rows, now);
      expect(days.find((day) => day.day === '2026-12-12')).toEqual({ day: '2026-12-12', result: 'error' });
      expect(days.find((day) => day.day === '2026-12-11')).toEqual({ day: '2026-12-11', result: 'cancelled' });
    } finally { db.close(); }
  });

  it('rows before the first of the 28 days fall away', () => {
    const now = new Date(2026, 11, 13, 12, 0);
    const days = dayResults([
      // The evening before the first day, and a day long ago: neither is one of the 28.
      { result: 'error', at: new Date(2026, 10, 15, 23, 59).toISOString() },
      { result: 'error', at: new Date(2026, 0, 1, 3, 0).toISOString() },
      // The first moment of the first day is.
      { result: 'warning', at: new Date(2026, 10, 16, 0, 0).toISOString() },
      // A time the clock of a run put after now is no day of the calendar either.
      { result: 'error', at: new Date(2026, 11, 14, 3, 0).toISOString() },
    ], now);
    expect(days).toHaveLength(28);
    expect(days[0]).toEqual({ day: '2026-11-16', result: 'warning' });
    expect(days.slice(1).every((day) => day.result === null)).toBe(true);
  });

  it('the same local start times give the same days in Europe/Berlin and in UTC, and the switch to summer time moves no day', () => {
    // From 22.3. to 4.4.2026: the switch to summer time lies on 29.3. Each run starts at 02:30 local time, the hour that
    // does not exist on 29.3. in Berlin; a second run at 23:30 on the 28th and the 29th.
    const plan: [number, number, number, number, RunResult][] = [];
    for (let day = 22; day <= 31; day++) plan.push([2, day, 2, 30, day % 3 === 0 ? 'warning' : 'ok']);
    for (let day = 1; day <= 4; day++) plan.push([3, day, 2, 30, day === 2 ? 'error' : 'ok']);
    plan.push([2, 28, 23, 30, 'interrupted'], [2, 29, 23, 30, 'error']);
    const zones = ['Europe/Berlin', 'UTC'];
    const seen = zones.map((zone) => {
      process.env.TZ = zone;
      const rows = plan.map(([month, day, hour, minute, result]) => ({ result, at: new Date(2026, month, day, hour, minute).toISOString() }));
      return dayResults(rows, new Date(2026, 3, 4, 12, 0));
    });
    expect(seen[0]).toEqual(seen[1]);
    const byDay = new Map(seen[0]!.map((day) => [day.day, day.result]));
    expect(byDay.get('2026-03-27')).toBe('warning');
    expect(byDay.get('2026-03-28')).toBe('ok');
    expect(byDay.get('2026-03-29')).toBe('error');
    expect(byDay.get('2026-03-30')).toBe('warning');
    expect(byDay.get('2026-04-02')).toBe('error');
    expect(byDay.get('2026-04-04')).toBe('ok');
    expect(byDay.get('2026-03-21')).toBeNull();
    // localDay reads the zone the server runs in.
    process.env.TZ = 'UTC';
    expect(localDay(new Date('2026-03-28T23:30:00.000Z'))).toBe('2026-03-28');
    process.env.TZ = 'Europe/Berlin';
    expect(localDay(new Date('2026-03-28T23:30:00.000Z'))).toBe('2026-03-29');
  });
});
