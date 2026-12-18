import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Schedule } from '../api-types.ts';
import { openDatabase } from '../store/db.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { DEFAULT_SCHEDULE_SETTING, defaultSchedule, effectiveSchedule, kindPlan, taktsOf } from './target-schedule.ts';

describe('schedule/target-schedule', () => {
  let dir: string;
  let db: DatabaseSync;
  let settings: SettingsStore;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-target-schedule-'));
    db = openDatabase(dir);
    settings = new SettingsStore(db);
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const DAILY: Schedule = { kind: 'daily', time: '03:00' };

  describe('defaultSchedule', () => {
    it('is manual without a value', () => {
      expect(defaultSchedule(settings)).toEqual({ kind: 'manual' });
    });
    it('reads the stored schedule', () => {
      settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify(DAILY));
      expect(defaultSchedule(settings)).toEqual(DAILY);
    });
    it('is null for text that is no JSON and for JSON that is no schedule', () => {
      settings.set(DEFAULT_SCHEDULE_SETTING, 'x{');
      expect(defaultSchedule(settings)).toBeNull();
      settings.set(DEFAULT_SCHEDULE_SETTING, '{"kind":"daily","time":"25:99"}');
      expect(defaultSchedule(settings)).toBeNull();
    });
  });

  describe('effectiveSchedule', () => {
    it('takes the own schedule of the target', () => {
      expect(effectiveSchedule({ schedule: { kind: 'weekdays', weekdays: [7], time: '04:00' } }, DAILY))
        .toEqual({ kind: 'weekdays', weekdays: [7], time: '04:00' });
    });
    it('follows the overall schedule without an own one', () => {
      expect(effectiveSchedule({ schedule: null }, DAILY)).toEqual(DAILY);
    });
    it('is null when the one that counts is damaged', () => {
      expect(effectiveSchedule({ schedule: null }, null)).toBeNull();
      expect(effectiveSchedule({ schedule: 'x{' }, DAILY)).toBeNull();
      expect(effectiveSchedule({ schedule: { kind: 'daily', time: '25:99' } }, DAILY)).toBeNull();
    });
    it('does not let a damaged overall schedule touch a target with its own', () => {
      expect(effectiveSchedule({ schedule: DAILY }, null)).toEqual(DAILY);
    });
  });

  // Etappe 9 (Design 3, 4, R2): the plan of a kind in a target, and the takts of a target.
  describe('kindPlan and taktsOf', () => {
    const DAILY_0300: Schedule = { kind: 'daily', time: '03:00' };
    const SUNDAY_0400: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
    const MONTHLY: Schedule = { kind: 'monthly', day: 1, time: '05:00' };
    const NUMBERS = { daily: 3, weekly: 2, monthly: 6 };
    const TARGET_NUMBERS = { daily: 7, weekly: 4, monthly: 12 };
    const TARGET_DUE = '2026-12-12T02:00:00.000Z';
    const TARGET_LAST = '2026-12-11T02:00:00.000Z';
    const DOCKER_DUE = '2026-12-13T03:00:00.000Z';
    let targets: TargetStore;
    let kinds: TargetKindStore;
    let target: Target;

    beforeEach(() => {
      targets = new TargetStore(db, () => new Date('2026-12-01T10:00:00.000Z'));
      kinds = new TargetKindStore(db);
      const id = targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/a', repoId: 'r1' }).id;
      targets.setDue(id, { nextDueAt: TARGET_DUE, lastScheduledAt: TARGET_LAST });
      target = targets.get(id)!;
    });

    it('kindPlan without a row is the target: its schedule, due time and numbers', () => {
      for (const kind of ['folders', 'docker', 'vms'] as const) {
        expect(kindPlan(target, kind, null, DAILY_0300), kind).toEqual({
          kind, schedule: DAILY_0300, ownSchedule: false, nextDueAt: TARGET_DUE, retention: TARGET_NUMBERS, ownRetention: false,
        });
      }
      // The target's own schedule, and a damaged overall one for a target without its own: as effectiveSchedule.
      targets.setSchedule(target.id, MONTHLY, TARGET_DUE);
      expect(kindPlan(targets.get(target.id)!, 'docker', null, DAILY_0300).schedule).toEqual(MONTHLY);
      expect(kindPlan(target, 'docker', null, null)).toMatchObject({ schedule: null, ownSchedule: false });
    });

    it('kindPlan with an own schedule takes the row\'s due time; with own numbers only those', () => {
      kinds.set(target.id, 'docker', { schedule: SUNDAY_0400 }, DOCKER_DUE);
      expect(kindPlan(target, 'docker', kinds.get(target.id, 'docker'), DAILY_0300)).toEqual({
        kind: 'docker', schedule: SUNDAY_0400, ownSchedule: true, nextDueAt: DOCKER_DUE, retention: TARGET_NUMBERS, ownRetention: false,
      });
      // Its own schedule counts even when the overall one is damaged.
      expect(kindPlan(target, 'docker', kinds.get(target.id, 'docker'), null).schedule).toEqual(SUNDAY_0400);
      kinds.set(target.id, 'vms', { retention: NUMBERS });
      expect(kindPlan(target, 'vms', kinds.get(target.id, 'vms'), DAILY_0300)).toEqual({
        kind: 'vms', schedule: DAILY_0300, ownSchedule: false, nextDueAt: TARGET_DUE, retention: NUMBERS, ownRetention: true,
      });
      // A row of another kind or another target is a mistake of the caller, never read as this kind's.
      expect(() => kindPlan(target, 'folders', kinds.get(target.id, 'vms'), DAILY_0300)).toThrow(TypeError);
      expect(() => kindPlan({ ...target, id: 'anderes-ziel' }, 'vms', kinds.get(target.id, 'vms'), DAILY_0300)).toThrow(TypeError);
    });

    it('kindPlan of damaged stored text: schedule null, ownSchedule true', () => {
      db.prepare("insert into target_kinds (target_id, kind, schedule, next_due_at) values (?, 'docker', 'x{', ?)").run(target.id, DOCKER_DUE);
      expect(kindPlan(target, 'docker', kinds.get(target.id, 'docker'), DAILY_0300)).toEqual({
        kind: 'docker', schedule: null, ownSchedule: true, nextDueAt: DOCKER_DUE, retention: TARGET_NUMBERS, ownRetention: false,
      });
      // JSON that is no schedule as well.
      db.prepare(`update target_kinds set schedule = '{"kind":"daily","time":"25:99"}' where target_id = ?`).run(target.id);
      expect(kindPlan(target, 'docker', kinds.get(target.id, 'docker'), DAILY_0300)).toMatchObject({ schedule: null, ownSchedule: true });
    });

    it('taktsOf without rows is one base takt with all three kinds', () => {
      expect(taktsOf(target, [], DAILY_0300).map((k) => [k.key, k.kinds])).toEqual([[target.id, ['folders', 'docker', 'vms']]]);
      expect(taktsOf(target, [], DAILY_0300)).toEqual([{
        key: target.id, own: null, kinds: ['folders', 'docker', 'vms'], schedule: DAILY_0300, nextDueAt: TARGET_DUE,
        lastScheduledAt: TARGET_LAST,
      }]);
      expect(taktsOf(target, [], null)[0]!.schedule).toBeNull();
    });

    it('taktsOf with docker sundays: the base takt folders, vms and the takt docker; a row with only numbers makes no takt', () => {
      kinds.set(target.id, 'docker', { schedule: SUNDAY_0400 }, DOCKER_DUE);
      kinds.setDue(target.id, 'docker', { lastScheduledAt: '2026-12-06T03:00:00.000Z' });
      kinds.set(target.id, 'vms', { retention: NUMBERS });
      expect(taktsOf(target, kinds.list(target.id), DAILY_0300)).toEqual([
        { key: target.id, own: null, kinds: ['folders', 'vms'], schedule: DAILY_0300, nextDueAt: TARGET_DUE, lastScheduledAt: TARGET_LAST },
        {
          key: `${target.id}:docker`, own: 'docker', kinds: ['docker'], schedule: SUNDAY_0400, nextDueAt: DOCKER_DUE,
          lastScheduledAt: '2026-12-06T03:00:00.000Z',
        },
      ]);
      // Every kind with its own schedule: the base takt stays, with no kind; the takts in the order folders, docker, vms.
      kinds.set(target.id, 'vms', { schedule: MONTHLY }, '2027-01-01T04:00:00.000Z');
      kinds.set(target.id, 'folders', { schedule: DAILY_0300 }, TARGET_DUE);
      expect(taktsOf(target, kinds.list(target.id), DAILY_0300).map((k) => [k.key, k.own, k.kinds])).toEqual([
        [target.id, null, []],
        [`${target.id}:folders`, 'folders', ['folders']],
        [`${target.id}:docker`, 'docker', ['docker']],
        [`${target.id}:vms`, 'vms', ['vms']],
      ]);
      // A damaged schedule of a kind: its takt with schedule null (the scheduler logs it).
      db.prepare("update target_kinds set schedule = 'x{' where target_id = ? and kind = 'vms'").run(target.id);
      expect(taktsOf(target, kinds.list(target.id), DAILY_0300)[3]).toMatchObject({ own: 'vms', schedule: null });
      // Rows of another target are a mistake of the caller.
      expect(() => taktsOf({ ...target, id: 'anderes-ziel' }, kinds.list(target.id), DAILY_0300)).toThrow(TypeError);
    });
  });
});
