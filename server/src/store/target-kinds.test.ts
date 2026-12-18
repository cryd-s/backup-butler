import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Retention, Schedule } from '../api-types.ts';
import { openDatabase } from './db.ts';
import { TargetKindStore } from './target-kinds.ts';
import { TargetStore } from './targets.ts';

const SUNDAY_0400: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
const DAILY_0300: Schedule = { kind: 'daily', time: '03:00' };
const NUMBERS: Retention = { daily: 3, weekly: 2, monthly: 6 };
const DUE = '2026-12-06T03:00:00.000Z';

describe('TargetKindStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let kinds: TargetKindStore;
  let id: string;
  let other: string;
  const rows = () => db.prepare('select * from target_kinds order by target_id, kind').all();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'target-kinds-'));
    db = openDatabase(dir);
    targets = new TargetStore(db, () => new Date('2026-12-01T10:00:00.000Z'));
    kinds = new TargetKindStore(db);
    id = targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/a', repoId: 'r1' }).id;
    other = targets.add({ name: 'Zweite', kind: 'local', location: '/mnt/b', repoId: 'r2' }).id;
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('set stores an own schedule with its due time, get and list read it, list in the order folders, docker, vms', () => {
    kinds.set(id, 'docker', { schedule: SUNDAY_0400 }, DUE);
    expect(kinds.get(id, 'docker')).toEqual({
      targetId: id, kind: 'docker', schedule: SUNDAY_0400, nextDueAt: DUE, lastScheduledAt: null, retention: null,
    });
    kinds.set(id, 'vms', { retention: NUMBERS });
    kinds.set(id, 'folders', { schedule: DAILY_0300, retention: NUMBERS }, '2026-12-02T02:00:00.000Z');
    expect(kinds.list(id).map((row) => row.kind)).toEqual(['folders', 'docker', 'vms']);
    expect(kinds.list(id)[2]).toEqual({
      targetId: id, kind: 'vms', schedule: null, nextDueAt: null, lastScheduledAt: null, retention: NUMBERS,
    });
    // Only kinds with something of their own; another target has none.
    expect(kinds.get(id, 'docker')).not.toBeNull();
    expect(kinds.get(other, 'docker')).toBeNull();
    expect(kinds.list(other)).toEqual([]);
    // Stored as the schedule scheduleOf cleans: the weekdays sorted and once.
    kinds.set(other, 'docker', { schedule: { kind: 'weekdays', weekdays: [7, 3, 7], time: '05:00' } });
    expect(kinds.get(other, 'docker')!.schedule).toEqual({ kind: 'weekdays', weekdays: [3, 7], time: '05:00' });
  });

  it('a field left out stays; numbers and schedule change on their own', () => {
    kinds.set(id, 'docker', { schedule: SUNDAY_0400 }, DUE);
    kinds.setDue(id, 'docker', { lastScheduledAt: '2026-11-29T03:00:00.000Z' });
    kinds.set(id, 'docker', { retention: NUMBERS });
    expect(kinds.get(id, 'docker')).toEqual({
      targetId: id, kind: 'docker', schedule: SUNDAY_0400, nextDueAt: DUE, lastScheduledAt: '2026-11-29T03:00:00.000Z',
      retention: NUMBERS,
    });
    // A new schedule with a new due time; nextDueAt undefined keeps the stored one.
    kinds.set(id, 'docker', { schedule: DAILY_0300 }, '2026-12-02T02:00:00.000Z');
    kinds.set(id, 'docker', { schedule: DAILY_0300 });
    expect(kinds.get(id, 'docker')).toMatchObject({ schedule: DAILY_0300, nextDueAt: '2026-12-02T02:00:00.000Z', retention: NUMBERS });
    kinds.set(id, 'docker', { retention: null });
    expect(kinds.get(id, 'docker')).toMatchObject({ schedule: DAILY_0300, retention: null });
  });

  it('a row whose schedule and numbers are both null is deleted', () => {
    kinds.set(id, 'docker', { schedule: SUNDAY_0400, retention: NUMBERS }, DUE);
    kinds.set(id, 'docker', { schedule: null });
    expect(rows()).toHaveLength(1);
    kinds.set(id, 'docker', { retention: null });
    expect(rows()).toEqual([]);
    expect(kinds.get(id, 'docker')).toBeNull();
    // Nothing of its own from the start: no row is made.
    kinds.set(id, 'vms', { schedule: null, retention: null }, DUE);
    kinds.set(id, 'vms', {});
    expect(rows()).toEqual([]);
  });

  it('schedule null empties next_due_at and last_scheduled_at of a row that keeps its numbers', () => {
    kinds.set(id, 'docker', { schedule: SUNDAY_0400, retention: NUMBERS }, DUE);
    kinds.setDue(id, 'docker', { lastScheduledAt: '2026-11-29T03:00:00.000Z' });
    // A due time given with it does not stand without a schedule.
    kinds.set(id, 'docker', { schedule: null }, '2026-12-24T03:00:00.000Z');
    expect(kinds.get(id, 'docker')).toEqual({
      targetId: id, kind: 'docker', schedule: null, nextDueAt: null, lastScheduledAt: null, retention: NUMBERS,
    });
    // Numbers only: a due time given is not stored either.
    kinds.set(id, 'vms', { retention: NUMBERS }, DUE);
    expect(kinds.get(id, 'vms')!.nextDueAt).toBeNull();
  });

  it('a schedule scheduleOf refuses and numbers retentionOf refuses throw TypeError; an unknown target throws', () => {
    kinds.set(id, 'docker', { schedule: SUNDAY_0400 }, DUE);
    const before = rows();
    const badSchedules = [
      { kind: 'daily', time: '25:99' }, { kind: 'weekdays', weekdays: [], time: '04:00' }, { kind: 'stündlich' }, 'x{',
    ] as unknown as Schedule[];
    for (const schedule of badSchedules) {
      expect(() => kinds.set(id, 'docker', { schedule }), JSON.stringify(schedule)).toThrow(TypeError);
    }
    const badNumbers = [
      { daily: 0, weekly: 0, monthly: 0 }, { daily: 1000, weekly: 1, monthly: 1 }, { daily: 1.5, weekly: 1, monthly: 1 },
      { daily: -1, weekly: 1, monthly: 1 }, { daily: 1, weekly: 1 },
    ] as unknown as Retention[];
    for (const retention of badNumbers) {
      expect(() => kinds.set(id, 'docker', { retention }), JSON.stringify(retention)).toThrow(TypeError);
    }
    // A refused schedule beside good numbers writes neither.
    expect(() => kinds.set(id, 'vms', { schedule: badSchedules[0]!, retention: NUMBERS })).toThrow(TypeError);
    expect(() => kinds.set('gibt-es-nicht', 'docker', { retention: NUMBERS })).toThrow(Error);
    expect(() => kinds.set(id, 'container' as never, { retention: NUMBERS })).toThrow(TypeError);
    expect(rows()).toEqual(before);
  });

  it('stored text that is no JSON comes back as that text', () => {
    db.prepare("insert into target_kinds (target_id, kind, schedule, next_due_at) values (?, 'vms', 'x{', ?)").run(id, DUE);
    expect(kinds.get(id, 'vms')).toEqual({
      targetId: id, kind: 'vms', schedule: 'x{', nextDueAt: DUE, lastScheduledAt: null, retention: null,
    });
    expect(kinds.list(id)).toEqual([kinds.get(id, 'vms')]);
    // Numbers stored outside what retentionOf takes are never read as numbers of the kind: like the target.
    db.prepare('insert into target_kinds (target_id, kind, keep_daily, keep_weekly, keep_monthly) values (?, ?, 0, 0, 0)').run(id, 'docker');
    expect(kinds.get(id, 'docker')!.retention).toBeNull();
  });

  it('setDue changes only what it names and does nothing without a row', () => {
    kinds.set(id, 'docker', { schedule: SUNDAY_0400 }, DUE);
    kinds.setDue(id, 'docker', { lastScheduledAt: '2026-11-29T03:00:00.000Z' });
    expect(kinds.get(id, 'docker')).toMatchObject({ nextDueAt: DUE, lastScheduledAt: '2026-11-29T03:00:00.000Z' });
    kinds.setDue(id, 'docker', { nextDueAt: '2026-12-13T03:00:00.000Z' });
    expect(kinds.get(id, 'docker')).toMatchObject({ nextDueAt: '2026-12-13T03:00:00.000Z', lastScheduledAt: '2026-11-29T03:00:00.000Z' });
    kinds.setDue(id, 'docker', {});
    kinds.setDue(id, 'docker', { nextDueAt: null });
    expect(kinds.get(id, 'docker')).toMatchObject({ nextDueAt: null, lastScheduledAt: '2026-11-29T03:00:00.000Z' });
    kinds.setDue(id, 'vms', { nextDueAt: DUE, lastScheduledAt: DUE });
    kinds.setDue(other, 'docker', { nextDueAt: DUE });
    expect(rows()).toHaveLength(1);
    expect(kinds.get(id, 'vms')).toBeNull();
  });

  it('inSavepoint rolls back every write when work throws', () => {
    kinds.set(id, 'docker', { schedule: SUNDAY_0400 }, DUE);
    const before = rows();
    const boom = new Error('mitten drin');
    expect(() => kinds.inSavepoint('patch_target', () => {
      kinds.set(id, 'docker', { schedule: null });
      kinds.set(id, 'vms', { retention: NUMBERS });
      targets.setRetention(id, NUMBERS);
      throw boom;
    })).toThrow(boom);
    expect(rows()).toEqual(before);
    expect(targets.get(id)!.retention).toEqual({ daily: 7, weekly: 4, monthly: 12 });
    expect(db.isTransaction).toBe(false);
    // Without an error everything stands, and work's answer comes back.
    expect(kinds.inSavepoint('patch_target', () => {
      kinds.set(id, 'vms', { retention: NUMBERS });
      return 'fertig';
    })).toBe('fertig');
    expect(kinds.get(id, 'vms')!.retention).toEqual(NUMBERS);
    expect(db.isTransaction).toBe(false);
  });
});
