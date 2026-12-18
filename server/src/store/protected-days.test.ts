import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './db.ts';
import { ProtectedDayStore } from './protected-days.ts';

describe('ProtectedDayStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let days: ProtectedDayStore;
  const rows = () => db.prepare('select day, bytes, at from protected_days order by day').all();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-days-'));
    db = openDatabase(dir);
    days = new ProtectedDayStore(db);
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('record overwrites the value of the same day; the last one wins', () => {
    days.record('2026-12-12', 100, '2026-12-12T02:10:00.000Z');
    days.record('2026-12-13', 200, '2026-12-13T02:10:00.000Z');
    days.record('2026-12-12', 150, '2026-12-12T09:00:00.000Z');
    days.record('2026-12-12', 120, '2026-12-12T21:00:00.000Z');
    expect(rows()).toEqual([
      { day: '2026-12-12', bytes: 120, at: '2026-12-12T21:00:00.000Z' },
      { day: '2026-12-13', bytes: 200, at: '2026-12-13T02:10:00.000Z' },
    ]);
  });

  it('since gives the days from day on, oldest first', () => {
    for (const [day, bytes] of [['2026-12-13', 3], ['2026-11-30', 1], ['2026-12-01', 2], ['2026-11-29', 0]] as const) {
      days.record(day, bytes, `${day}T02:00:00.000Z`);
    }
    expect(days.since('2026-11-30')).toEqual([
      { day: '2026-11-30', bytes: 1 }, { day: '2026-12-01', bytes: 2 }, { day: '2026-12-13', bytes: 3 },
    ]);
    expect(days.since('2026-12-14')).toEqual([]);
    expect(days.since('2026-01-01')).toHaveLength(4);
  });

  it('purgeBefore removes the days before day and says how many', () => {
    for (const day of ['2025-11-01', '2025-11-08', '2025-11-09', '2026-12-13']) days.record(day, 1, `${day}T02:00:00.000Z`);
    expect(days.purgeBefore('2025-11-09')).toBe(2);
    expect(days.since('2000-01-01').map((row) => row.day)).toEqual(['2025-11-09', '2026-12-13']);
    expect(days.purgeBefore('2025-11-09')).toBe(0);
  });

  it('refuses negative bytes (check constraint)', () => {
    expect(() => days.record('2026-12-13', -1, '2026-12-13T02:00:00.000Z')).toThrow('CHECK constraint failed');
    expect(rows()).toEqual([]);
    days.record('2026-12-13', 0, '2026-12-13T02:00:00.000Z');
    expect(days.since('2026-12-13')).toEqual([{ day: '2026-12-13', bytes: 0 }]);
  });
});
