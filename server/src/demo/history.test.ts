import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunResult } from '../api-types.ts';
import { dayResults, lastDays, localDay } from '../overview/days.ts';
import { openMemoryDatabase } from '../store/db.ts';
import { ProtectedDayStore } from '../store/protected-days.ts';
import { RunStore } from '../store/runs.ts';
import { demoAmount, writeDemoHistory } from './history.ts';

describe('the history of the demo (Etappe 11, T7.6)', () => {
  let savedZone: string | undefined;
  let db: DatabaseSync;
  let now: Date;
  /** 'YYYY-MM-DD' of today−back. */
  const dayBack = (back: number): string => localDay(new Date(2026, 11, 13 - back, 12, 0));
  const runRows = () => db.prepare('select * from runs order by queued_at').all() as {
    id: string; kind: string; trigger: string; scope: string; queued_at: string; started_at: string; finished_at: string;
    result: RunResult; new_bytes: number; item_count: number; areas: string;
  }[];

  beforeEach(() => {
    savedZone = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    now = new Date(2026, 11, 13, 12, 0);
    db = openMemoryDatabase();
  });
  afterEach(() => {
    db.close();
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  });

  it('writes runs for today−27 … today−1 with the results of T7.6: −20, −12 warning, −6 error, −15 interrupted, none on −16', () => {
    expect(writeDemoHistory(db, now)).toBe(true);
    const rows = runRows();
    // 26 days with a run, one of them with two.
    expect(rows).toHaveLength(27);
    const byDay = new Map<string, RunResult[]>();
    for (const row of rows) {
      const day = localDay(new Date(row.started_at));
      byDay.set(day, [...(byDay.get(day) ?? []), row.result]);
      expect(row).toMatchObject({
        kind: 'backup', trigger: 'schedule', scope: '{"kind":"all"}', new_bytes: 0, item_count: 0, areas: '[]',
      });
      expect(row.queued_at).toBe(row.started_at);
      // Begun at 03:00 (or 09:00), ended four minutes later, local time.
      const start = new Date(row.started_at);
      expect([3, 9]).toContain(start.getHours());
      expect(start.getMinutes()).toBe(0);
      expect(Date.parse(row.finished_at) - start.getTime()).toBe(4 * 60_000);
    }
    for (let back = 1; back <= 27; back++) {
      const expected: RunResult[] = back === 16 ? [] : back === 9 ? ['interrupted', 'ok']
        : back === 20 || back === 12 ? ['warning'] : back === 6 ? ['error'] : back === 15 ? ['interrupted'] : ['ok'];
      expect(byDay.get(dayBack(back)) ?? [], `today−${back}`).toEqual(expected);
    }
    // Nothing today, nothing before today−27.
    expect(byDay.has(dayBack(0))).toBe(false);
    expect(byDay.has(dayBack(28))).toBe(false);
  });

  it('today−9 has two runs, interrupted at 03:00 and ok at 09:00, and dayResults gives ok for that day (L1)', () => {
    writeDemoHistory(db, now);
    const nine = runRows().filter((row) => localDay(new Date(row.started_at)) === dayBack(9));
    expect(nine.map((row) => [new Date(row.started_at).getHours(), row.result])).toEqual([[3, 'interrupted'], [9, 'ok']]);
    // The calendar, as the overview reads it.
    const days = dayResults(new RunStore(db).backupResultsSince(new Date(2026, 10, 14).toISOString()), now);
    const result = (back: number) => days.find((day) => day.day === dayBack(back))!.result;
    expect(result(9)).toBe('ok');
    expect(result(16)).toBeNull();
    expect(result(15)).toBe('interrupted');
    expect(result(6)).toBe('error');
    expect(result(12)).toBe('warning');
    expect(result(20)).toBe('warning');
    expect(result(1)).toBe('ok');
    expect(result(0)).toBeNull();
    expect(days.map((day) => day.day)).toEqual(lastDays(now, 28));
  });

  it('every run with warning, error or interrupted has its one step without entry; every run is in notify_runs', () => {
    writeDemoHistory(db, now);
    const runs = new RunStore(db);
    for (const row of runRows()) {
      const { steps } = runs.get(row.id)!;
      if (row.result === 'ok') {
        expect(steps).toEqual([]);
        continue;
      }
      expect(steps).toHaveLength(1);
      const [step] = steps;
      expect(step!.itemName).toBeNull();
      expect(step!.at).toBe(row.finished_at);
      if (row.result === 'warning') expect(step).toMatchObject({ level: 'warning', code: 'more_unreadable', data: { count: 3 }, detail: null });
      if (row.result === 'error') expect(step).toMatchObject({ level: 'error', code: 'backup_failed', data: { reason: 'other' }, detail: null });
      if (row.result === 'interrupted') expect(step).toMatchObject({ level: 'warning', code: 'interrupted', data: {}, detail: null });
    }
    const notified = db.prepare('select run_id, at from notify_runs').all() as { run_id: string; at: string }[];
    expect(notified.map((row) => row.run_id).sort()).toEqual(runRows().map((row) => row.id).sort());
    expect(new Set(notified.map((row) => row.at))).toEqual(new Set([now.toISOString()]));
  });

  it('protected_days holds today−29 … today−1 with 140_000 + d² × 80, d = 0 … 28', () => {
    writeDemoHistory(db, now);
    const rows = new ProtectedDayStore(db).since('2000-01-01');
    expect(rows).toHaveLength(29);
    expect(rows.map((row) => row.day)).toEqual(lastDays(now, 30).slice(0, 29));
    expect(rows.map((row) => row.bytes)).toEqual(Array.from({ length: 29 }, (_, d) => 140_000 + d * d * 80));
    // ältester 140_000, neuester 202_720; kein Wert für heute
    expect(rows[0]).toEqual({ day: dayBack(29), bytes: 140_000 });
    expect(rows.at(-1)).toEqual({ day: dayBack(1), bytes: 202_720 });
    expect(demoAmount(28)).toBe(202_720);
    expect(rows.some((row) => row.day === dayBack(0))).toBe(false);
  });

  it('the invented amounts rise gently and end just below what the demo really protects today (205_370 bytes, measured)', () => {
    const amounts = Array.from({ length: 29 }, (_, d) => demoAmount(d));
    // Pure: the same day gives the same amount.
    expect(Array.from({ length: 29 }, (_, d) => demoAmount(d))).toEqual(amounts);
    for (let d = 1; d <= 28; d++) {
      expect(amounts[d]!, `day ${d}`).toBeGreaterThanOrEqual(amounts[d - 1]!);
      // Gently: no day more than 3 % above the one before.
      expect(amounts[d]! / amounts[d - 1]!, `day ${d}`).toBeLessThan(1.03);
    }
    // Today's real value of the filled demo continues the curve: a small step up, never a factor of two.
    const measured = 205_370;
    expect(amounts[28]!).toBeLessThan(measured);
    expect(measured / amounts[28]!).toBeLessThan(1.05);
  });

  it('writes nothing a second time, and nothing when a backup run before today exists', () => {
    expect(writeDemoHistory(db, now)).toBe(true);
    const count = () => ({
      runs: (db.prepare('select count(*) as n from runs').get() as { n: number }).n,
      steps: (db.prepare('select count(*) as n from run_steps').get() as { n: number }).n,
      days: (db.prepare('select count(*) as n from protected_days').get() as { n: number }).n,
      notified: (db.prepare('select count(*) as n from notify_runs').get() as { n: number }).n,
    });
    const once = count();
    expect(once).toEqual({ runs: 27, steps: 5, days: 29, notified: 27 });
    expect(writeDemoHistory(db, now)).toBe(false);
    // A day later too: the runs of the history lie before that day.
    expect(writeDemoHistory(db, new Date(2026, 11, 14, 12, 0))).toBe(false);
    expect(count()).toEqual(once);

    // Another database with a real backup run of yesterday: no history.
    const other = openMemoryDatabase();
    try {
      const runs = new RunStore(other, () => new Date(2026, 11, 12, 23, 59));
      runs.add('manual', { kind: 'all' });
      expect(writeDemoHistory(other, now)).toBe(false);
      expect((other.prepare('select count(*) as n from protected_days').get() as { n: number }).n).toBe(0);
      expect((other.prepare('select count(*) as n from runs').get() as { n: number }).n).toBe(1);
      // A run of today, or a check of yesterday, is no reason not to write.
      const third = openMemoryDatabase();
      try {
        new RunStore(third, () => new Date(2026, 11, 12, 3, 0)).add('manual', { kind: 'target', targetId: 't' }, 'check');
        new RunStore(third, () => new Date(2026, 11, 13, 0, 1)).add('manual', { kind: 'all' });
        expect(writeDemoHistory(third, now)).toBe(true);
      } finally { third.close(); }
    } finally { other.close(); }
  });

  it('names no target, no address and no person', () => {
    writeDemoHistory(db, now);
    const everything = JSON.stringify([
      db.prepare('select * from runs').all(), db.prepare('select * from run_steps').all(),
      db.prepare('select * from protected_days').all(), db.prepare('select * from notify_runs').all(),
    ]);
    expect(everything).not.toMatch(/targetName|targetId|"targetKind"|itemName/);
    expect(everything).not.toMatch(/https?:|@|\/mnt\/|[A-Z]:\\\\|192\.168|\.local\b/);
    expect((db.prepare('select count(*) as n from run_steps where item_name is not null').get() as { n: number }).n).toBe(0);
    expect((db.prepare('select count(*) as n from targets').get() as { n: number }).n).toBe(0);
    expect((db.prepare('select count(*) as n from items').get() as { n: number }).n).toBe(0);
  });
});
