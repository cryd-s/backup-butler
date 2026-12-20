import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AreaKind, RunScope, RunTrigger, Schedule } from '../api-types.ts';
import { sameScope } from '../runs/queue.ts';
import { scopeAreas } from '../runs/scope-areas.ts';
import { AreaStore } from '../store/areas.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { MIGRATIONS } from '../store/migrations.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import { sentScheduleOf } from './next.ts';
import { CATCH_UP_SETTING, Scheduler } from './scheduler.ts';
import type { Presence } from './usb-return.ts';

// Etappe 9 (Design 4, R5, R7): the scheduler with a base takt per target and a takt per kind with a schedule of its own.
// Every test runs under a false clock in Europe/Berlin. The queue is a fake that keeps the scopes that wait and compares
// them as the real one does (sameScope); `ran()` lets them end.

const DAILY: Schedule = { kind: 'daily', time: '03:00' };
const MANUAL: Schedule = { kind: 'manual' };
/** „Docker sonntags“: Sunday 04:00, in December 03:00Z. */
const DOCKER_SUNDAYS: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
const BACK = 'Eine USB-Platte ist wieder eingehängt; die App holt ihr Backup nach.';
/** The quotation marks of the log lines, as code points. */
const q = (name: string): string => String.fromCharCode(0x201e) + name + String.fromCharCode(0x201c);

/** Lets every look of the USB return that has its answer finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

function makeQueue() {
  const waiting: RunScope[] = [];
  return {
    waiting,
    enqueue: vi.fn((_trigger: RunTrigger, scope: RunScope): string => {
      if (!waiting.some((one) => sameScope(one, scope))) waiting.push(scope);
      return 'lauf';
    }),
    has: vi.fn((scope: RunScope): boolean => waiting.some((one) => sameScope(one, scope))),
  };
}

describe('Scheduler with takts per kind (Etappe 9)', () => {
  let dir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let kinds: TargetKindStore;
  let items: ItemStore;
  let areas: AreaStore;
  let runs: RunStore;
  let settings: SettingsStore;
  let queue: ReturnType<typeof makeQueue>;
  let logs: string[];
  let presence: ReturnType<typeof vi.fn<(location: string) => Promise<Presence>>>;
  let scheduler: Scheduler;
  let target: Target;
  let t: Date;
  let savedZone: string | undefined;

  const at = (iso: string): void => {
    t = new Date(iso);
  };
  const make = (withKinds = true): Scheduler => new Scheduler({
    targets, items, areas, pairs: { resumable: () => [] }, runs, queue, settings, now: () => t,
    ...(withKinds ? { targetKinds: kinds } : {}),
    setTicker: () => () => {}, usbPresence: presence, log: (line) => logs.push(line),
  });
  /** Every scope queued so far, in order. */
  const enqueued = (): RunScope[] => queue.enqueue.mock.calls.map((call) => call[1]);
  const json = (): string[] => enqueued().map((scope) => JSON.stringify(scope));
  /** The runs that wait have ended. */
  const ran = (): void => {
    queue.waiting.splice(0);
  };
  const whole = (id: string): RunScope => ({ kind: 'target', targetId: id });
  const only = (id: string, ...list: AreaKind[]): RunScope => ({ kind: 'target', targetId: id, areas: list });
  const folder = (name: string, targetIds: string[]): Item => items.addFolder(path.join(dir, name), [], targetIds);
  const container = (name: string, targetIds: string[], enabled = true): Item => {
    const entry = new ContainerStore(db).ensureItem(name);
    return items.update(entry.id, { enabled, targetIds });
  };
  let vmCount = 0;
  const vm = (name: string, targetIds: string[], enabled = true): Item => {
    vmCount += 1;
    const uuid = `0a1b2c3d-0000-4000-8000-${String(vmCount).padStart(12, '0')}`;
    const entry = new VmStore(db, items, areas, settings).ensureItem(uuid, name);
    return items.update(entry.id, { enabled, targetIds });
  };
  /** A schedule of its own for the kind; its due time is worked out by the scheduler, unless given. */
  const own = (kind: AreaKind, schedule: Schedule, nextDueAt: string | null = null, of: Target = target): void => {
    kinds.set(of.id, kind, { schedule }, nextDueAt);
  };
  const row = (kind: AreaKind, of: Target = target) => kinds.get(of.id, kind);
  const base = (of: Target = target) => targets.get(of.id)!;
  /** A scheduled run queued now, begun and cut off by a stop. */
  const interrupted = (scope: RunScope): void => {
    const id = runs.add('schedule', scope);
    runs.begin(id, { itemCount: 1, areas: scopeAreas(scope) });
    runs.markInterrupted();
  };
  /** A scheduled run queued now that ended ok. */
  const finished = (scope: RunScope): void => {
    const id = runs.add('schedule', scope);
    runs.begin(id, { itemCount: 1, areas: scopeAreas(scope) });
    runs.finish(id, 'ok', { newBytes: 0, itemCount: 1, areas: scopeAreas(scope) });
  };
  /** Ticks every 30 seconds from `from` up to and including `to`; the runs end after each tick. */
  const tickThrough = (from: string, to: string): void => {
    for (let ms = Date.parse(from); ms <= Date.parse(to); ms += 30_000) {
      at(new Date(ms).toISOString());
      scheduler.tick();
      ran();
    }
  };

  beforeEach(() => {
    savedZone = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-scheduler-kinds-'));
    db = openDatabase(path.join(dir, 'config'));
    t = new Date('2026-12-07T12:00:00.000Z');
    targets = new TargetStore(db, () => t);
    kinds = new TargetKindStore(db);
    items = new ItemStore(db, () => t);
    areas = new AreaStore(db);
    runs = new RunStore(db, () => t);
    settings = new SettingsStore(db);
    settings.set('default_schedule', JSON.stringify(DAILY));
    queue = makeQueue();
    logs = [];
    presence = vi.fn(async () => 'missing' as Presence);
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(dir, 'platte'), repoId: 'l'.repeat(64) });
    vmCount = 0;
    scheduler = make();
  });

  afterEach(() => {
    scheduler.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  });

  describe('nothing of its own per kind (R7, Review Focus 1)', () => {
    it('without anything of its own per kind: one run per due time, scope exactly as before', () => {
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      vm('Windows', [target.id]);
      scheduler.start();
      expect(base()).toMatchObject({ nextDueAt: '2026-12-08T02:00:00.000Z', lastScheduledAt: null });
      tickThrough('2026-12-08T01:59:30.000Z', '2026-12-08T02:05:00.000Z');
      expect(queue.enqueue.mock.calls.map((call) => call[0])).toEqual(['schedule']);
      expect(JSON.stringify(queue.enqueue.mock.calls[0]![1])).toBe(`{"kind":"target","targetId":"${target.id}"}`);
      expect(base()).toMatchObject({ nextDueAt: '2026-12-09T02:00:00.000Z', lastScheduledAt: '2026-12-08T02:00:00.000Z' });
      tickThrough('2026-12-09T01:59:30.000Z', '2026-12-09T02:05:00.000Z');
      expect(json()).toEqual(Array(2).fill(`{"kind":"target","targetId":"${target.id}"}`));
      expect(db.prepare('select count(*) as n from target_kinds').get()).toEqual({ n: 0 });
    });

    it('queues the same as a scheduler without the store of the kinds', () => {
      folder('Dokumente', [target.id]);
      const other = targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 's'.repeat(64), settings: {
        host: 'box.invalid', port: 23, user: 'u1', path: 'backup', auth: 'key',
      } });
      targets.setSchedule(other.id, DOCKER_SUNDAYS, null);
      container('nextcloud', [target.id, other.id]);
      const record = (): string[] => {
        const seen: string[] = [];
        scheduler.start();
        for (let ms = Date.parse('2026-12-07T12:00:00.000Z'); ms <= Date.parse('2026-12-14T04:00:00.000Z'); ms += 15 * 60_000) {
          at(new Date(ms).toISOString());
          const before = queue.enqueue.mock.calls.length;
          scheduler.tick();
          ran();
          for (const call of queue.enqueue.mock.calls.slice(before)) seen.push(`${t.toISOString()} ${JSON.stringify(call[1])}`);
        }
        scheduler.stop();
        return seen;
      };
      const withStore = record();
      for (const id of [target.id, other.id]) targets.setDue(id, { nextDueAt: null, lastScheduledAt: null });
      at('2026-12-07T12:00:00.000Z');
      scheduler = make(false);
      const without = record();
      expect(withStore).toEqual(without);
      expect(withStore).toHaveLength(8);
      expect(withStore).toContain(`2026-12-13T03:00:00.000Z {"kind":"target","targetId":"${other.id}"}`);
      expect(withStore.at(-1)).toBe(`2026-12-14T02:00:00.000Z {"kind":"target","targetId":"${target.id}"}`);
    });

    it('a database upgraded from schema 12 queues {"kind":"target","targetId":…} at the same due times as before, and catches up a run interrupted before the update', async () => {
      scheduler.stop();
      db.close();
      // As the app of stage 8 left it: schema 12, a target following the overall schedule whose run of 11.12. was cut off
      // by the update, and a USB disk with its own schedule that a run before the update found missing.
      const configDir = path.join(dir, 'alt');
      fs.mkdirSync(configDir);
      const old = new DatabaseSync(path.join(configDir, 'backup.db'));
      for (const migration of MIGRATIONS.slice(0, 12)) old.exec(migration);
      old.exec('pragma journal_mode = wal');
      old.exec('pragma user_version = 12');
      old.exec(`
        insert into targets (id, name, kind, location, repo_id, created_at, schedule, next_due_at, last_scheduled_at)
          values ('t1', 'Lokale Platte', 'local', '/mnt/user/backup', '${'b'.repeat(64)}', '2026-12-01T08:00:00.000Z',
                  null, '2026-12-12T02:00:00.000Z', '2026-12-11T02:00:00.000Z');
        insert into targets (id, name, kind, location, repo_id, created_at, schedule, next_due_at, last_scheduled_at, missed_at)
          values ('t2', 'USB-Platte', 'usb', '/mnt/disks/usb/backup', '${'c'.repeat(64)}', '2026-12-01T08:10:00.000Z',
                  '{"kind":"weekdays","weekdays":[7],"time":"04:00"}', '2026-12-13T03:00:00.000Z', '2026-12-06T03:00:00.000Z',
                  '2026-12-06T03:00:05.000Z');
        insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids, ticked_at)
          values ('i1', 'folders', '/mnt/user/Fotos', 'Fotos', 1, '[]', '2026-12-01T08:20:00.000Z', '["t1","t2"]', '{}');
        insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
          values ('r1', 'backup', 'schedule', '{"kind":"target","targetId":"t1"}', '2026-12-10T02:00:00.000Z',
                  '2026-12-10T02:00:00.000Z', '2026-12-10T02:10:00.000Z', 'ok');
        insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result)
          values ('r3', 'backup', 'schedule', '{"kind":"target","targetId":"t1"}', '2026-12-11T02:00:00.000Z',
                  '2026-12-11T02:00:00.000Z', '2026-12-11T02:04:00.000Z', 'interrupted');
        insert into settings (key, value) values ('default_schedule', '{"kind":"daily","time":"03:00"}');
      `);
      old.close();
      db = openDatabase(configDir);
      expect(db.prepare('pragma user_version').get()).toEqual({ user_version: 15 });
      targets = new TargetStore(db, () => t);
      kinds = new TargetKindStore(db);
      items = new ItemStore(db, () => t);
      areas = new AreaStore(db);
      runs = new RunStore(db, () => t);
      settings = new SettingsStore(db);
      // The disk is not plugged in yet.
      presence.mockImplementation(async () => 'missing');
      at('2026-12-11T09:00:00.000Z');
      scheduler = make();
      scheduler.start();
      await settle();
      // The cut-off run is due one millisecond after it was queued; it waits for the two minutes after the start.
      expect(targets.get('t1')!.nextDueAt).toBe('2026-12-11T02:00:00.001Z');
      expect(targets.get('t2')!.nextDueAt).toBe('2026-12-13T03:00:00.000Z');
      tickThrough('2026-12-11T09:00:30.000Z', '2026-12-11T09:01:30.000Z');
      expect(enqueued()).toEqual([]);
      const seen: string[] = [];
      const watch = (from: string, to: string): void => {
        for (let ms = Date.parse(from); ms <= Date.parse(to); ms += 30_000) {
          at(new Date(ms).toISOString());
          const before = queue.enqueue.mock.calls.length;
          scheduler.tick();
          ran();
          for (const call of queue.enqueue.mock.calls.slice(before)) seen.push(`${t.toISOString()} ${JSON.stringify(call[1])}`);
        }
      };
      watch('2026-12-11T09:02:00.000Z', '2026-12-11T09:03:00.000Z');
      watch('2026-12-12T01:58:00.000Z', '2026-12-12T02:02:00.000Z');
      watch('2026-12-13T01:58:00.000Z', '2026-12-13T03:02:00.000Z');
      // The same due times as stage 8 worked out, the same JSON, character for character.
      expect(seen).toEqual([
        '2026-12-11T09:02:00.000Z {"kind":"target","targetId":"t1"}',
        '2026-12-12T02:00:00.000Z {"kind":"target","targetId":"t1"}',
        '2026-12-13T02:00:00.000Z {"kind":"target","targetId":"t1"}',
        '2026-12-13T03:00:00.000Z {"kind":"target","targetId":"t2"}',
      ]);
      expect(targets.get('t1')).toMatchObject({ nextDueAt: '2026-12-14T02:00:00.000Z', lastScheduledAt: '2026-12-13T02:00:00.000Z' });
      expect(targets.get('t2')).toMatchObject({ nextDueAt: '2026-12-20T03:00:00.000Z', lastScheduledAt: '2026-12-13T03:00:00.000Z' });
      // The disk missed before the update comes back: the whole run, as before.
      await settle();
      presence.mockImplementation(async () => 'there');
      queue.enqueue.mockClear();
      scheduler.tick();
      await settle();
      expect(json()).toEqual(['{"kind":"target","targetId":"t2"}']);
      expect(logs).toEqual([BACK]);
      expect(db.prepare('select count(*) as n from target_kinds').get()).toEqual({ n: 0 });
    });
  });

  describe('takts per kind', () => {
    it('folders daily 03:00, docker sundays 04:00: Tuesday 03:00 a run with areas folders, vms; Sunday 04:00 a run with areas docker', () => {
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      own('docker', DOCKER_SUNDAYS);
      scheduler.start();
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-13T03:00:00.000Z', lastScheduledAt: null });
      tickThrough('2026-12-08T01:59:30.000Z', '2026-12-08T02:01:00.000Z');
      // R7: the kinds of the base takt, also without a VM.
      expect(enqueued()).toEqual([only(target.id, 'folders', 'vms')]);
      for (const day of ['09', '10', '11', '12', '13']) tickThrough(`2026-12-${day}T01:59:30.000Z`, `2026-12-${day}T03:01:00.000Z`);
      expect(enqueued()).toEqual([...Array(6).fill(only(target.id, 'folders', 'vms')), only(target.id, 'docker')]);
      expect(enqueued()[0]).toEqual({ kind: 'target', targetId: target.id, areas: ['folders', 'vms'] });
      expect(enqueued().at(-1)).toEqual({ kind: 'target', targetId: target.id, areas: ['docker'] });
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-20T03:00:00.000Z', lastScheduledAt: '2026-12-13T03:00:00.000Z' });
      expect(base()).toMatchObject({ nextDueAt: '2026-12-14T02:00:00.000Z', lastScheduledAt: '2026-12-13T02:00:00.000Z' });
    });

    it('two takts due in the same minute are one run (E9-2)', () => {
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      own('docker', { kind: 'weekdays', weekdays: [7], time: '03:00' });
      at('2026-12-12T12:00:00.000Z');
      scheduler.start();
      tickThrough('2026-12-13T01:59:30.000Z', '2026-12-13T02:05:00.000Z');
      expect(json()).toEqual([`{"kind":"target","targetId":"${target.id}"}`]);
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-20T02:00:00.000Z', lastScheduledAt: '2026-12-13T02:00:00.000Z' });
      expect(base()).toMatchObject({ nextDueAt: '2026-12-14T02:00:00.000Z', lastScheduledAt: '2026-12-13T02:00:00.000Z' });
      tickThrough('2026-12-14T01:59:30.000Z', '2026-12-14T02:05:00.000Z');
      expect(enqueued().at(-1)).toEqual(only(target.id, 'folders', 'vms'));
      expect(enqueued()).toHaveLength(2);
    });

    it('two targets at the same minute: each its own run, the house first, each once', () => {
      const box = targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 's'.repeat(64), settings: {
        host: 'box.invalid', port: 23, user: 'u1', path: 'backup', auth: 'key',
      } });
      // Made before the local disk all the same: the house comes first.
      db.prepare('update targets set created_at = ? where id = ?').run('2020-01-01T00:00:00.000Z', box.id);
      targets.setSchedule(box.id, { kind: 'daily', time: '04:00' }, null);
      folder('Dokumente', [target.id, box.id]);
      container('nextcloud', [target.id, box.id]);
      own('docker', DOCKER_SUNDAYS);
      at('2026-12-12T12:00:00.000Z');
      scheduler.start();
      tickThrough('2026-12-13T01:59:30.000Z', '2026-12-13T03:05:00.000Z');
      expect(enqueued()).toEqual([only(target.id, 'folders', 'vms'), only(target.id, 'docker'), whole(box.id)]);
      expect(queue.enqueue.mock.calls.slice(1).map((call) => call[0])).toEqual(['schedule', 'schedule']);
    });

    it('a takt without a switched-on entry of its kinds queues nothing and still moves on', () => {
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id], false);
      own('docker', DOCKER_SUNDAYS);
      at('2026-12-12T12:00:00.000Z');
      scheduler.start();
      tickThrough('2026-12-13T01:59:30.000Z', '2026-12-13T03:05:00.000Z');
      // The base takt of 03:00 runs the folders; the docker takt of 04:00 queues nothing.
      expect(enqueued()).toEqual([only(target.id, 'folders', 'vms')]);
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-20T03:00:00.000Z', lastScheduledAt: '2026-12-13T03:00:00.000Z' });
      // The base takt, whose kinds only a switched-off folder has: nothing either, and it moves on.
      items.update(items.list('folders')[0]!.id, { enabled: false });
      container('nextcloud', [target.id]);
      tickThrough('2026-12-14T01:59:30.000Z', '2026-12-14T02:05:00.000Z');
      expect(enqueued()).toHaveLength(1);
      expect(base()).toMatchObject({ nextDueAt: '2026-12-15T02:00:00.000Z', lastScheduledAt: '2026-12-14T02:00:00.000Z' });
    });

    it('a base takt without kinds never queues a run and adds no kind to one', () => {
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      vm('Windows', [target.id]);
      own('folders', DAILY);
      own('docker', DOCKER_SUNDAYS);
      own('vms', { kind: 'monthly', day: 1, time: '05:00' });
      scheduler.start();
      // The base takt is due at 03:00 as the folders are: one run of the folders only.
      tickThrough('2026-12-08T01:59:30.000Z', '2026-12-08T02:05:00.000Z');
      expect(enqueued()).toEqual([only(target.id, 'folders')]);
      expect(base()).toMatchObject({ nextDueAt: '2026-12-09T02:00:00.000Z', lastScheduledAt: '2026-12-08T02:00:00.000Z' });
      // With nothing of the folders on, the base takt alone queues nothing.
      kinds.set(target.id, 'folders', { schedule: { kind: 'manual' } });
      tickThrough('2026-12-09T01:59:30.000Z', '2026-12-09T02:05:00.000Z');
      expect(enqueued()).toHaveLength(1);
      expect(base().lastScheduledAt).toBe('2026-12-09T02:00:00.000Z');
    });

    it('a waiting docker run does not swallow the folders takt: a second run is queued after it', () => {
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      own('docker', { kind: 'weekdays', weekdays: [7], time: '02:30' });
      at('2026-12-12T12:00:00.000Z');
      scheduler.start();
      at('2026-12-13T01:30:10.000Z');
      scheduler.tick();
      expect(enqueued()).toEqual([only(target.id, 'docker')]);
      // The docker run still works or waits at 03:00.
      at('2026-12-13T02:00:10.000Z');
      scheduler.tick();
      scheduler.tick();
      expect(enqueued()).toEqual([only(target.id, 'docker'), only(target.id, 'folders', 'vms')]);
      expect(queue.waiting).toEqual([only(target.id, 'docker'), only(target.id, 'folders', 'vms')]);
    });

    it('a docker takt is not queued twice while the write of its row fails, and the failure is said once', () => {
      container('nextcloud', [target.id]);
      settings.set('default_schedule', JSON.stringify(MANUAL));
      own('docker', DOCKER_SUNDAYS);
      scheduler.start();
      let failing = true;
      const failingKinds = {
        list: kinds.list.bind(kinds),
        setDue: (...args: Parameters<TargetKindStore['setDue']>) => {
          if (failing) throw new Error('Platte voll');
          kinds.setDue(...args);
        },
      };
      scheduler.stop();
      scheduler = new Scheduler({
        targets, targetKinds: failingKinds, items, areas, pairs: { resumable: () => [] }, runs, queue, settings, now: () => t,
        setTicker: () => () => {}, usbPresence: presence, log: (line) => logs.push(line),
      });
      scheduler.start();
      tickThrough('2026-12-13T03:00:00.000Z', '2026-12-13T03:05:00.000Z');
      expect(enqueued()).toEqual([only(target.id, 'docker')]);
      expect(logs).toEqual([`Zeitplan für ${q('Lokale Platte')} fehlgeschlagen: Error`]);
      failing = false;
      tickThrough('2026-12-13T03:05:30.000Z', '2026-12-13T03:06:00.000Z');
      expect(enqueued()).toHaveLength(1);
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-20T03:00:00.000Z', lastScheduledAt: '2026-12-13T03:00:00.000Z' });
    });

    it('a run that works or waits with the kinds of a due takt takes them: nothing more for them, the takt moves on', () => {
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      own('docker', DOCKER_SUNDAYS);
      at('2026-12-12T12:00:00.000Z');
      scheduler.start();
      // A whole run of the target (by hand, or caught up) waits at Sunday 04:00: the docker takt queues nothing more.
      queue.waiting.push(whole(target.id));
      at('2026-12-13T03:00:10.000Z');
      scheduler.tick();
      expect(enqueued()).toEqual([]);
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-20T03:00:00.000Z', lastScheduledAt: '2026-12-13T03:00:00.000Z' });
      // A run of only the docker waits when the base takt and the docker takt come due together (its due time set to
      // Monday 03:00 for this): the new run holds folders and vms, the docker is not queued twice.
      ran();
      vm('Windows', [target.id]);
      queue.waiting.push(only(target.id, 'docker'));
      own('docker', DOCKER_SUNDAYS, '2026-12-14T02:00:00.000Z');
      at('2026-12-14T02:00:10.000Z');
      scheduler.tick();
      scheduler.tick();
      expect(enqueued()).toEqual([only(target.id, 'folders', 'vms')]);
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-20T03:00:00.000Z', lastScheduledAt: '2026-12-14T02:00:00.000Z' });
    });
  });

  describe('the clock (Review Focus 3)', () => {
    it('the clock set back after the docker run does not queue the same due time again', () => {
      container('nextcloud', [target.id]);
      settings.set('default_schedule', JSON.stringify(MANUAL));
      own('docker', DOCKER_SUNDAYS);
      scheduler.start();
      at('2026-12-13T03:00:10.000Z');
      scheduler.tick();
      ran();
      expect(enqueued()).toEqual([only(target.id, 'docker')]);
      // Set back to 03:30: the stored due time follows the clock, but 04:00 was queued already.
      at('2026-12-13T02:30:00.000Z');
      scheduler.tick();
      expect(row('docker')!.nextDueAt).toBe('2026-12-13T03:00:00.000Z');
      tickThrough('2026-12-13T02:30:30.000Z', '2026-12-13T03:10:00.000Z');
      expect(enqueued()).toHaveLength(1);
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-20T03:00:00.000Z', lastScheduledAt: '2026-12-13T03:00:00.000Z' });
      // Also after a restart in that hour.
      at('2026-12-13T02:30:00.000Z');
      scheduler.stop();
      scheduler = make();
      scheduler.start();
      tickThrough('2026-12-13T02:30:30.000Z', '2026-12-13T03:10:00.000Z');
      expect(enqueued()).toHaveLength(1);
      // The next Sunday runs.
      tickThrough('2026-12-20T02:59:30.000Z', '2026-12-20T03:01:00.000Z');
      expect(enqueued()).toEqual([only(target.id, 'docker'), only(target.id, 'docker')]);
    });

    it('the clock set forward over two Sundays queues one docker run', () => {
      container('nextcloud', [target.id]);
      settings.set('default_schedule', JSON.stringify(MANUAL));
      own('docker', DOCKER_SUNDAYS);
      at('2026-12-12T12:00:00.000Z');
      scheduler.start();
      expect(row('docker')!.nextDueAt).toBe('2026-12-13T03:00:00.000Z');
      // From Saturday to Wednesday after next: the 13th and the 20th are passed.
      tickThrough('2026-12-23T12:00:00.000Z', '2026-12-23T12:10:00.000Z');
      expect(enqueued()).toEqual([only(target.id, 'docker')]);
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-27T03:00:00.000Z', lastScheduledAt: '2026-12-13T03:00:00.000Z' });
    });

    it('daylight saving: docker sundays 02:30 runs once on 29.3.2026 and once on 25.10.2026', () => {
      container('nextcloud', [target.id]);
      settings.set('default_schedule', JSON.stringify(MANUAL));
      const sundays: Schedule = { kind: 'weekdays', weekdays: [7], time: '02:30' };
      own('docker', sundays);
      // Spring: 02:30 does not exist; the run comes at the first minute after the gap, 03:00 summer time.
      at('2026-03-28T12:00:00.000Z');
      scheduler.start();
      expect(row('docker')!.nextDueAt).toBe('2026-03-29T01:00:00.000Z');
      tickThrough('2026-03-28T23:00:00.000Z', '2026-03-29T04:00:00.000Z');
      expect(queue.enqueue.mock.calls.length).toBe(1);
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-04-05T00:30:00.000Z', lastScheduledAt: '2026-03-29T01:00:00.000Z' });
      // Autumn: 02:30 comes twice (00:30Z summer time, 01:30Z winter time); the run comes once, at the first.
      scheduler.stop();
      kinds.setDue(target.id, 'docker', { nextDueAt: null });
      at('2026-10-24T12:00:00.000Z');
      scheduler = make();
      scheduler.start();
      expect(row('docker')!.nextDueAt).toBe('2026-10-25T00:30:00.000Z');
      tickThrough('2026-10-24T22:00:00.000Z', '2026-10-25T04:00:00.000Z');
      expect(queue.enqueue.mock.calls.length).toBe(2);
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-11-01T01:30:00.000Z', lastScheduledAt: '2026-10-25T00:30:00.000Z' });
      expect(enqueued()).toEqual([only(target.id, 'docker'), only(target.id, 'docker')]);
    });
  });

  describe('catching up after the start', () => {
    it('all takts missed before the start are one catch-up run two minutes after it', () => {
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      vm('Windows', [target.id]);
      // Off from Saturday to Wednesday: the base takt of Tuesday, docker of Sunday and the vms of the 1st are missed.
      targets.setDue(target.id, { nextDueAt: '2026-12-08T02:00:00.000Z', lastScheduledAt: '2026-12-07T02:00:00.000Z' });
      own('docker', DOCKER_SUNDAYS, '2026-12-06T03:00:00.000Z');
      own('vms', { kind: 'monthly', day: 1, time: '05:00' }, '2026-12-01T04:00:00.000Z');
      at('2026-12-09T12:00:00.000Z');
      scheduler.start();
      tickThrough('2026-12-09T12:00:30.000Z', '2026-12-09T12:01:30.000Z');
      expect(enqueued()).toEqual([]);
      tickThrough('2026-12-09T12:02:00.000Z', '2026-12-09T12:10:00.000Z');
      expect(json()).toEqual([`{"kind":"target","targetId":"${target.id}"}`]);
      expect(base()).toMatchObject({ nextDueAt: '2026-12-10T02:00:00.000Z', lastScheduledAt: '2026-12-08T02:00:00.000Z' });
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-13T03:00:00.000Z', lastScheduledAt: '2026-12-06T03:00:00.000Z' });
      expect(row('vms')).toMatchObject({ nextDueAt: '2027-01-01T04:00:00.000Z', lastScheduledAt: '2026-12-01T04:00:00.000Z' });
    });

    it('catch-up off: missed takts only move on', () => {
      settings.set(CATCH_UP_SETTING, '0');
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      targets.setDue(target.id, { nextDueAt: '2026-12-08T02:00:00.000Z' });
      own('docker', DOCKER_SUNDAYS, '2026-12-06T03:00:00.000Z');
      at('2026-12-09T12:00:00.000Z');
      scheduler.start();
      expect(base().nextDueAt).toBe('2026-12-10T02:00:00.000Z');
      expect(row('docker')!.nextDueAt).toBe('2026-12-13T03:00:00.000Z');
      tickThrough('2026-12-09T12:00:30.000Z', '2026-12-09T12:10:00.000Z');
      expect(enqueued()).toEqual([]);
      // Nothing was queued for them, so nothing counts as scheduled.
      expect(base().lastScheduledAt).toBeNull();
      expect(row('docker')!.lastScheduledAt).toBeNull();
    });

    it('an interrupted docker run makes only the docker takt due; an interrupted run without areas makes every takt due; then one run', () => {
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      own('docker', DOCKER_SUNDAYS);
      at('2026-12-12T12:00:00.000Z');
      scheduler.start();
      // Sunday: the base run of 03:00 ended, the docker run of 04:00 was cut off by a stop at 04:30.
      at('2026-12-13T02:00:05.000Z');
      scheduler.tick();
      finished(only(target.id, 'folders', 'vms'));
      at('2026-12-13T03:00:05.000Z');
      scheduler.tick();
      interrupted(only(target.id, 'docker'));
      scheduler.stop();
      expect(enqueued()).toEqual([only(target.id, 'folders', 'vms'), only(target.id, 'docker')]);
      ran();
      at('2026-12-13T03:30:00.000Z');
      scheduler = make();
      scheduler.start();
      expect(row('docker')!.nextDueAt).toBe('2026-12-13T03:00:05.001Z');
      expect(base().nextDueAt).toBe('2026-12-14T02:00:00.000Z');
      tickThrough('2026-12-13T03:30:30.000Z', '2026-12-13T03:40:00.000Z');
      expect(enqueued().slice(2)).toEqual([only(target.id, 'docker')]);
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-20T03:00:00.000Z', lastScheduledAt: '2026-12-13T03:00:05.001Z' });
      // Monday: a run of all three (asked for as one) was cut off: both takts are due again, and that is one run.
      scheduler.stop();
      at('2026-12-14T02:00:05.000Z');
      interrupted(whole(target.id));
      targets.setDue(target.id, { nextDueAt: '2026-12-15T02:00:00.000Z', lastScheduledAt: '2026-12-14T02:00:00.000Z' });
      at('2026-12-14T02:30:00.000Z');
      scheduler = make();
      scheduler.start();
      expect(base().nextDueAt).toBe('2026-12-14T02:00:05.001Z');
      expect(row('docker')!.nextDueAt).toBe('2026-12-14T02:00:05.001Z');
      tickThrough('2026-12-14T02:30:30.000Z', '2026-12-14T02:40:00.000Z');
      expect(json().slice(3)).toEqual([`{"kind":"target","targetId":"${target.id}"}`]);
      expect(base()).toMatchObject({ nextDueAt: '2026-12-15T02:00:00.000Z', lastScheduledAt: '2026-12-14T02:00:05.001Z' });
      expect(row('docker')).toMatchObject({ nextDueAt: '2026-12-20T03:00:00.000Z', lastScheduledAt: '2026-12-14T02:00:05.001Z' });
      // Another restart: caught up once, never again.
      scheduler.stop();
      at('2026-12-14T03:00:00.000Z');
      scheduler = make();
      scheduler.start();
      tickThrough('2026-12-14T03:00:30.000Z', '2026-12-14T03:10:00.000Z');
      expect(enqueued()).toHaveLength(4);
    });

    it("the area's run before schema 5 counts only for the base takt", () => {
      // The target stood in the area's list before that run, as the database of an earlier version holds it.
      db.prepare('update targets set created_at = ? where id = ?').run('2026-11-01T00:00:00.000Z', target.id);
      areas.setDefaultTargets('folders', [target.id]);
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      own('docker', DOCKER_SUNDAYS, '2026-12-13T03:00:00.000Z');
      kinds.setDue(target.id, 'docker', { lastScheduledAt: '2026-12-06T03:00:00.000Z' });
      targets.setDue(target.id, { nextDueAt: '2026-12-08T02:00:00.000Z', lastScheduledAt: '2026-12-07T02:00:00.000Z' });
      at('2026-12-07T02:00:05.000Z');
      interrupted({ kind: 'area', area: 'folders' });
      at('2026-12-07T09:00:00.000Z');
      scheduler.start();
      expect(base().nextDueAt).toBe('2026-12-07T02:00:05.001Z');
      expect(row('docker')!.nextDueAt).toBe('2026-12-13T03:00:00.000Z');
      tickThrough('2026-12-07T09:00:30.000Z', '2026-12-07T09:10:00.000Z');
      expect(enqueued()).toEqual([only(target.id, 'folders', 'vms')]);
    });

    it('everyDays of a kind keeps its grid; a catch-up does not move it', () => {
      container('nextcloud', [target.id]);
      settings.set('default_schedule', JSON.stringify(MANUAL));
      const every: Schedule = { kind: 'everyDays', days: 3, time: '04:00', from: '2026-12-01' };
      // The grid: the 1st, 4th, 7th, 10th, 13th; the 7th is missed while the app is off.
      own('docker', every, '2026-12-07T03:00:00.000Z');
      at('2026-12-08T12:00:00.000Z');
      scheduler.start();
      tickThrough('2026-12-08T12:02:00.000Z', '2026-12-08T12:05:00.000Z');
      expect(enqueued()).toEqual([only(target.id, 'docker')]);
      expect(row('docker')).toMatchObject({ schedule: every, nextDueAt: '2026-12-10T03:00:00.000Z', lastScheduledAt: '2026-12-07T03:00:00.000Z' });
      tickThrough('2026-12-10T02:59:30.000Z', '2026-12-10T03:01:00.000Z');
      expect(enqueued()).toHaveLength(2);
      expect(row('docker')!.nextDueAt).toBe('2026-12-13T03:00:00.000Z');
      // Sent again unchanged, the stored grid stays (Design 4: sentScheduleOf with the row's schedule).
      expect(sentScheduleOf({ kind: 'everyDays', days: 3, time: '04:00' }, row('docker')!.schedule as Schedule, t)).toEqual(every);
    });
  });

  describe('a damaged schedule of a kind', () => {
    it('a damaged schedule of a kind: one log line naming the kind, nothing by plan for it, the others run', () => {
      folder('Dokumente', [target.id]);
      container('nextcloud', [target.id]);
      db.prepare(`insert into target_kinds (target_id, kind, schedule, next_due_at) values (?, 'docker', 'x{', '2026-12-13T03:00:00.000Z')`)
        .run(target.id);
      scheduler.start();
      for (const day of ['08', '09', '10', '11', '12', '13']) tickThrough(`2026-12-${day}T01:59:30.000Z`, `2026-12-${day}T03:01:00.000Z`);
      expect(logs).toEqual([
        `Zeitplan für ${q('Lokale Platte')} (Docker) ist beschädigt, nichts läuft nach Plan. Stell ihn in den Einstellungen neu ein.`,
      ]);
      expect(logs.join()).not.toContain('x{');
      expect(row('docker')!.nextDueAt).toBeNull();
      // The docker is in no run; the folders run every day as before.
      expect(enqueued()).toEqual(Array(6).fill(only(target.id, 'folders', 'vms')));
      // Repaired: no line; damaged again with other text: said again.
      own('docker', DOCKER_SUNDAYS);
      scheduler.tick();
      db.prepare(`update target_kinds set schedule = '{"kind":"daily","time":"25:99"}' where target_id = ?`).run(target.id);
      scheduler.tick();
      scheduler.tick();
      expect(logs).toHaveLength(2);
      expect(logs[1]).toBe(logs[0]);
    });
  });

  describe('a USB disk (E9-6, R5)', () => {
    let disk: Target;

    beforeEach(() => {
      settings.set('default_schedule', JSON.stringify(MANUAL));
      disk = targets.add({ name: 'USB-Platte', kind: 'usb', location: path.join(dir, 'disks', 'usb'), repoId: 'u'.repeat(64) });
      presence.mockImplementation(async () => 'there');
    });

    it('a disk missing at the vms run and plugged in again: one run with areas vms', async () => {
      folder('Dokumente', [disk.id]);
      vm('Windows', [disk.id]);
      targets.setMissedAt(disk.id, '2026-12-06T04:00:05.000Z', ['vms']);
      scheduler.start();
      await settle();
      for (let i = 0; i < 3; i++) {
        scheduler.tick();
        await settle();
      }
      expect(enqueued()).toEqual([only(disk.id, 'vms')]);
      expect(queue.enqueue.mock.calls[0]![0]).toBe('schedule');
      expect(logs).toEqual([BACK]);
    });

    it('missing at the folders and the vms run: one run with folders and vms; missed before the update: the whole run', async () => {
      folder('Dokumente', [disk.id]);
      container('nextcloud', [disk.id]);
      vm('Windows', [disk.id]);
      targets.setMissedAt(disk.id, '2026-12-06T02:00:05.000Z', ['folders']);
      targets.setMissedAt(disk.id, '2026-12-06T04:00:05.000Z', ['vms']);
      const old = targets.add({ name: 'Alte Platte', kind: 'usb', location: path.join(dir, 'disks', 'alt'), repoId: 'a'.repeat(64) });
      folder('Fotos', [old.id]);
      // As schema 13 found it: missed_at set, missed_areas empty.
      db.prepare('update targets set missed_at = ?, missed_areas = null where id = ?').run('2026-12-01T02:00:05.000Z', old.id);
      scheduler.start();
      await settle();
      scheduler.tick();
      await settle();
      expect(json().sort()).toEqual([
        `{"kind":"target","targetId":"${disk.id}","areas":["folders","vms"]}`, `{"kind":"target","targetId":"${old.id}"}`,
      ].sort());
      expect(logs).toEqual([BACK, BACK]);
    });

    it('a folders run that reaches the plugged-in disk leaves vms missed; the vms are caught up (R5)', async () => {
      // The folders and containers daily 03:00 in the base takt; the VM on Sundays 05:00 in its own.
      settings.set('default_schedule', JSON.stringify(DAILY));
      folder('Dokumente', [disk.id]);
      container('nextcloud', [disk.id]);
      vm('Windows', [disk.id]);
      own('vms', { kind: 'weekdays', weekdays: [7], time: '05:00' }, null, disk);
      // The run of the VM on Sunday did not find the disk (as noteMissed writes it).
      targets.setMissedAt(disk.id, '2026-12-13T04:00:05.000Z', scopeAreas(only(disk.id, 'vms')));
      // The disk is plugged in again on Sunday evening; the first look comes only after the folders run reached it.
      presence.mockImplementation(async () => 'missing');
      at('2026-12-13T18:00:00.000Z');
      scheduler.start();
      await settle();
      at('2026-12-14T02:00:10.000Z');
      scheduler.tick();
      await settle();
      expect(enqueued()).toEqual([only(disk.id, 'folders', 'docker')]);
      // The folders run reaches the disk: it clears only its own kinds (noteMissed, R5).
      targets.setMissedAt(disk.id, null, scopeAreas(enqueued()[0]!));
      ran();
      expect(targets.get(disk.id)!.missedAt).toBe('2026-12-13T04:00:05.000Z');
      expect(targets.missedAreas(disk.id)).toEqual(['vms']);
      // The next look sees it: the vms are caught up, nothing else.
      presence.mockImplementation(async () => 'there');
      at('2026-12-14T02:00:40.000Z');
      scheduler.tick();
      await settle();
      expect(enqueued()).toEqual([only(disk.id, 'folders', 'docker'), only(disk.id, 'vms')]);
      expect(logs).toEqual([BACK]);
    });

    it('missed areas no switched-on entry ticks are cleared, nothing is queued (R5)', async () => {
      folder('Dokumente', [disk.id]);
      vm('Windows', [disk.id], false);
      targets.setMissedAt(disk.id, '2026-12-06T04:00:05.000Z', ['vms']);
      scheduler.start();
      await settle();
      expect(enqueued()).toEqual([]);
      expect(targets.get(disk.id)!.missedAt).toBeNull();
      expect(targets.missedAreas(disk.id)).toBeNull();
      expect(logs).toEqual([]);
    });

    it('catching up clears only the kinds no switched-on entry ticks, never the others (areas given explicitly)', async () => {
      folder('Dokumente', [disk.id]);
      vm('Windows', [disk.id], false);
      targets.setMissedAt(disk.id, '2026-12-06T04:00:05.000Z', ['folders', 'vms']);
      // A run of the disk waits with the folders: nothing is queued, so the vms are taken out; the folders stay missed
      // (the waiting run reaches the disk and clears them itself), the disk stays yellow.
      queue.waiting.push(only(disk.id, 'folders'));
      scheduler.start();
      await settle();
      expect(enqueued()).toEqual([]);
      expect(targets.get(disk.id)!.missedAt).toBe('2026-12-06T04:00:05.000Z');
      expect(targets.missedAreas(disk.id)).toEqual(['folders']);
      expect(logs).toEqual([]);
    });

    it('a catch-up whose run does not reach the queue takes out nothing (R1-M1)', async () => {
      folder('Dokumente', [disk.id]);
      vm('Windows', [disk.id], false);
      targets.setMissedAt(disk.id, '2026-12-06T04:00:05.000Z', ['folders', 'vms']);
      // The run does not reach the queue: every missed kind stays, the disk stays yellow.
      queue.enqueue.mockImplementation(() => {
        throw new Error('voll');
      });
      scheduler.start();
      await settle();
      expect(targets.get(disk.id)!.missedAt).toBe('2026-12-06T04:00:05.000Z');
      expect(targets.missedAreas(disk.id)).toEqual(['folders', 'vms']);
      expect(logs).toEqual(['Nachholen einer USB-Platte nicht eingereiht: Error']);
    });

    it('a catch-up that never reached the disk: the next one is again the whole run, with a container switched on since (R1-M1)', async () => {
      // A target without any row in target_kinds; it missed everything; only a folder ticks it.
      folder('Dokumente', [disk.id]);
      targets.setMissedAt(disk.id, '2026-12-06T02:00:05.000Z');
      expect(kinds.list(disk.id)).toEqual([]);
      scheduler.start();
      await settle();
      expect(json()).toEqual([`{"kind":"target","targetId":"${disk.id}"}`]);
      // The run never reaches the disk: the server restarts before it was its turn (the queue is empty again).
      ran();
      scheduler.stop();
      expect(targets.get(disk.id)!.missedAt).toBe('2026-12-06T02:00:05.000Z');
      expect(targets.missedAreas(disk.id)).toBeNull();
      // Meanwhile a container is switched on for the disk.
      container('nextcloud', [disk.id]);
      scheduler = make();
      scheduler.start();
      await settle();
      expect(json()).toEqual([`{"kind":"target","targetId":"${disk.id}"}`, `{"kind":"target","targetId":"${disk.id}"}`]);
      expect(logs).toEqual([BACK, BACK]);
    });

    it('a run of the disk that works or waits with the missed kinds takes them: nothing more is queued', async () => {
      folder('Dokumente', [disk.id]);
      vm('Windows', [disk.id]);
      targets.setMissedAt(disk.id, '2026-12-06T04:00:05.000Z', ['folders', 'vms']);
      queue.waiting.push(whole(disk.id));
      scheduler.start();
      await settle();
      expect(enqueued()).toEqual([]);
      // Only a part waits: the rest is queued.
      queue.waiting.splice(0, 1, only(disk.id, 'folders'));
      presence.mockImplementation(async () => 'missing');
      scheduler.tick();
      await settle();
      presence.mockImplementation(async () => 'there');
      scheduler.tick();
      await settle();
      expect(enqueued()).toEqual([only(disk.id, 'vms')]);
    });
  });
});
