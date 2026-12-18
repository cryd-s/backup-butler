import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunScope, Schedule } from '../api-types.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { ContainerStore } from '../store/containers.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import type { PairKey } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import { TARGET_DAILY_CHECK_MS, TARGET_RECHECK_MS } from '../limits.ts';
import { checkOutcomeOf, type TargetHealth } from '../targets/service.ts';
import { CATCH_UP_DELAY_MS,CATCH_UP_SETTING, Scheduler, TICK_MS } from './scheduler.ts';

const DAILY: Schedule = { kind: 'daily', time: '03:00' };
const areaScope = { kind: 'area', area: 'folders' } as const;
/** The quotation marks of the log lines, as code points. */
const q = (name: string): string => String.fromCharCode(0x201e) + name + String.fromCharCode(0x201c);

const makeQueue = () => ({ enqueue: vi.fn((): string => 'lauf'), has: vi.fn((): boolean => false) });

describe('Scheduler', () => {
  let dir: string;
  let db: DatabaseSync;
  let areas: LegacyAreaStore;
  let items: ItemStore;
  let targets: TargetStore;
  /** Etappe 9: the store of the kinds, empty: every test here runs as an installation without anything of its own per kind. */
  let kinds: TargetKindStore;
  let target: Target;
  let scope: { kind: 'target'; targetId: string };
  let resumable: PairKey[];
  let runs: RunStore;
  let settings: SettingsStore;
  let t: Date;
  let queue: ReturnType<typeof makeQueue>;
  let logs: string[];
  let scheduler: Scheduler;
  let savedZone: string | undefined;

  const at = (iso: string): void => {
    t = new Date(iso);
  };
  const area = () => areas.get('folders');
  const pairs = () => ({ resumable: () => resumable });
  /** What a target store given in place of the real one must also have (the USB disk, Etappe 9). */
  const usb = () => ({ missedAreas: targets.missedAreas.bind(targets), setMissedAt: targets.setMissedAt.bind(targets) });
  const make = (): Scheduler =>
    new Scheduler({ targets, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, log: (line) => logs.push(line) });

  beforeEach(() => {
    savedZone = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-scheduler-'));
    db = openDatabase(dir);
    t = new Date('2026-12-01T00:00:00.000Z');
    areas = new LegacyAreaStore(db);
    items = new ItemStore(db);
    runs = new RunStore(db, () => t);
    settings = new SettingsStore(db);
    queue = makeQueue();
    logs = [];
    targets = new TargetStore(db);
    kinds = new TargetKindStore(db);
    resumable = [];
    // Schema 5 keeps schedule and due time at the target; the entry ticks the default targets.
    target = targets.add({ name: 'Ziel', kind: 'local', location: path.join(dir, 'ziel'), repoId: 'z'.repeat(64) });
    scope = { kind: 'target', targetId: target.id };
    areas.setTargets('folders', [target.id]);
    items.addFolder(path.join(dir, 'Dokumente'), []);
    scheduler = make();
  });
  afterEach(() => {
    scheduler.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  });

  it('enqueues the area when its time has come, once', () => {
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    expect(area().nextDueAt).toBe('2026-12-01T02:00:00.000Z');
    expect(queue.enqueue).not.toHaveBeenCalled();
    at('2026-12-01T02:00:20.000Z');
    scheduler.tick();
    scheduler.tick();
    expect(queue.enqueue.mock.calls).toEqual([['schedule', scope]]);
    expect(area()).toMatchObject({ nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
  });

  it('catches up once, two minutes after the start, however many times were missed', () => {
    areas.update('folders', { schedule: DAILY, nextDueAt: '2026-11-28T02:00:00.000Z' });
    at('2026-12-01T09:00:00.000Z');
    scheduler.start();
    at('2026-12-01T09:01:59.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
    at('2026-12-01T09:02:00.000Z');
    scheduler.tick();
    scheduler.tick();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(area().nextDueAt).toBe('2026-12-02T02:00:00.000Z');
  });

  it('follows the clock when it is set back or forward', () => {
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    at('2026-12-01T01:30:00.000Z');
    scheduler.tick();
    expect(area().nextDueAt).toBe('2026-12-01T02:00:00.000Z');
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    // Etappe 9 (Review Focus 3): the due time scheduled last is not queued a second time; the time moves on.
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(area()).toMatchObject({ nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
    at('2026-12-04T10:00:00.000Z');
    scheduler.tick();
    scheduler.tick();
    // Three days ahead: one run.
    expect(queue.enqueue).toHaveBeenCalledTimes(2);
    expect(area().nextDueAt).toBe('2026-12-05T02:00:00.000Z');
  });

  /** A scheduled run queued at 02:00:05Z, begun and cut off by the stop. */
  function interruptedRun(of: RunScope = scope): void {
    at('2026-12-01T02:00:05.000Z');
    const id = runs.add('schedule', of);
    runs.begin(id, { itemCount: 1, areas: ['folders'] });
    runs.markInterrupted();
  }

  it('catches up a scheduled run that the last stop interrupted', () => {
    areas.update('folders', { schedule: DAILY, nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
    interruptedRun();
    at('2026-12-01T02:00:40.000Z');
    scheduler.start();
    at('2026-12-01T02:02:39.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
    at('2026-12-01T02:02:40.000Z');
    scheduler.tick();
    scheduler.tick();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(area()).toMatchObject({ nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:05.001Z' });
  });

  it('catches up an interrupted run queued exactly at the last scheduled time, once', () => {
    areas.update('folders', { schedule: DAILY, nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:05.000Z' });
    interruptedRun();
    at('2026-12-01T02:00:40.000Z');
    scheduler.start();
    at('2026-12-01T02:02:40.000Z');
    scheduler.tick();
    scheduler.tick();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    scheduler.stop();
    at('2026-12-01T02:05:00.000Z');
    scheduler = make();
    scheduler.start();
    at('2026-12-01T02:10:00.000Z');
    scheduler.tick();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it('does not lose a time when the app restarts in the minute it is due', () => {
    areas.update('folders', { schedule: DAILY, nextDueAt: '2026-12-01T02:00:00.000Z' });
    at('2026-12-01T02:00:20.000Z');
    scheduler.start();
    at('2026-12-01T02:02:19.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
    at('2026-12-01T02:02:20.000Z');
    scheduler.tick();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it('only works out the next time when catching up is switched off', () => {
    settings.set(CATCH_UP_SETTING, '0');
    areas.update('folders', { schedule: DAILY, nextDueAt: '2026-12-01T02:00:00.000Z' });
    at('2026-12-01T09:00:00.000Z');
    scheduler.start();
    expect(area().nextDueAt).toBe('2026-12-02T02:00:00.000Z');
    at('2026-12-01T09:05:00.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('skips a due time while a run of the area works or waits', () => {
    queue.has.mockReturnValue(true);
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(area().nextDueAt).toBe('2026-12-02T02:00:00.000Z');
    queue.has.mockReturnValue(false);
    at('2026-12-02T02:00:10.000Z');
    scheduler.tick();
    scheduler.tick();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it('takes a changed schedule from the next time on', () => {
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    areas.update('folders', { schedule: { kind: 'daily', time: '05:00' }, nextDueAt: '2026-12-01T04:00:00.000Z' });
    at('2026-12-01T02:00:00.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
    at('2026-12-01T04:00:00.000Z');
    scheduler.tick();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it('does not repeat a catch-up after another restart', () => {
    const only = items.list('folders')[0]!;
    items.update(only.id, { enabled: false });
    areas.update('folders', { schedule: DAILY, nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
    interruptedRun();
    at('2026-12-01T02:00:40.000Z');
    scheduler.start();
    at('2026-12-01T02:02:40.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(area().lastScheduledAt).toBe('2026-12-01T02:00:05.001Z');
    scheduler.stop();

    at('2026-12-01T02:05:00.000Z');
    scheduler = make();
    scheduler.start();
    expect(area().nextDueAt).toBe('2026-12-02T02:00:00.000Z');
    at('2026-12-01T02:10:00.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(area().nextDueAt).toBe('2026-12-02T02:00:00.000Z');
  });

  it('reads the catch-up setting at every tick', () => {
    areas.update('folders', { schedule: DAILY, nextDueAt: '2026-11-30T02:00:00.000Z' });
    at('2026-12-01T09:00:00.000Z');
    scheduler.start();
    at('2026-12-01T09:01:00.000Z');
    settings.set(CATCH_UP_SETTING, '0');
    at('2026-12-01T09:02:00.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(area().nextDueAt).toBe('2026-12-02T02:00:00.000Z');
  });

  it('enqueues nothing while no entry is switched on', () => {
    const only = items.list('folders')[0]!;
    items.update(only.id, { enabled: false });
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(area().nextDueAt).toBe('2026-12-02T02:00:00.000Z');
  });

  it('clears the due time of an area backed up only by hand', () => {
    areas.update('folders', { schedule: { kind: 'manual' }, nextDueAt: '2026-12-02T02:00:00.000Z' });
    scheduler.start();
    expect(area().nextDueAt).toBeNull();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('works out nothing from a stored schedule that is no schedule', () => {
    areas.update('folders', { nextDueAt: '2026-12-02T02:00:00.000Z' });
    const changed = db.prepare("insert or replace into settings (key, value) values ('default_schedule', '{\"kind\":\"daily\",\"time\":\"25:99\"}')").run();
    expect(changed.changes).toBe(1);
    scheduler.start();
    scheduler.tick();
    scheduler.tick();
    expect(area().nextDueAt).toBeNull();
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(logs).toEqual([`Zeitplan für ${q('Ziel')} ist beschädigt, nichts läuft nach Plan. Stell ihn in den Einstellungen neu ein.`]);
    expect(logs.join()).not.toContain('25:99');
  });

  it('goes on when the queue throws', () => {
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    queue.enqueue.mockImplementation(() => {
      throw new TypeError('kaputt mit Geheimnis');
    });
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    scheduler.tick();
    scheduler.tick();
    expect(area()).toMatchObject({ nextDueAt: '2026-12-01T02:00:00.000Z', lastScheduledAt: null });
    expect(logs).toEqual([`Zeitplan für ${q('Ziel')} nicht eingereiht: TypeError`]);
    queue.enqueue.mockImplementation(() => 'lauf');
    scheduler.tick();
    scheduler.tick();
    expect(queue.enqueue).toHaveBeenCalledTimes(4);
    expect(area().nextDueAt).toBe('2026-12-02T02:00:00.000Z');
  });

  it('does not enqueue the same due time twice while the store write fails', () => {
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    const real = targets.setDue.bind(targets);
    let failing = true;
    const failingTargets = { list: targets.list.bind(targets), get: targets.get.bind(targets), ...usb(), setDue: (...args: Parameters<TargetStore['setDue']>) => {
      if (failing) throw new Error('Platte voll');
      return real(...args);
    } };
    scheduler.stop();
    scheduler = new Scheduler({ targets: failingTargets, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, log: (line) => logs.push(line) });
    scheduler.start();
    at('2026-12-01T02:00:10.000Z');
    for (let i = 0; i < 5; i++) {
      at(new Date(t.getTime() + 60_000).toISOString());
      scheduler.tick();
    }
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([`Zeitplan für ${q('Ziel')} fehlgeschlagen: Error`]);
    failing = false;
    scheduler.tick();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(area().nextDueAt).toBe('2026-12-02T02:00:00.000Z');
  });

  it('names a code of an error but never its message', () => {
    areas.update('folders', { schedule: DAILY });
    const broken = { ...targets, list: targets.list.bind(targets), get: targets.get.bind(targets), ...usb(), setDue: () => {
      throw Object.assign(new Error('geheim'), { code: 'ERR_SQLITE_ERROR' });
    } };
    scheduler = new Scheduler({ targets: broken, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, log: (line) => logs.push(line) });
    scheduler.tick();
    expect(logs).toEqual([`Zeitplan für ${q('Ziel')} fehlgeschlagen: Error (ERR_SQLITE_ERROR)`]);
  });

  it('never throws out of a tick, names the failing target and goes on with the others', () => {
    const other = targets.add({ name: 'Zweites', kind: 'local', location: path.join(dir, 'zwei'), repoId: 'y'.repeat(64) });
    items.addFolder(path.join(dir, 'Fotos'), [], [other.id]);
    areas.update('folders', { schedule: DAILY });
    db.prepare("update areas set target_ids = 'kein json' where kind = 'folders'").run();
    const real = targets.setDue.bind(targets);
    const failingTargets = { list: targets.list.bind(targets), get: targets.get.bind(targets), ...usb(), setDue: (id: string, due: Parameters<TargetStore['setDue']>[1]) => {
      if (id === target.id) throw new SyntaxError('kaputt');
      real(id, due);
    } };
    scheduler = new Scheduler({ targets: failingTargets, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, log: (line) => logs.push(line) });
    scheduler.start();
    expect(() => scheduler.tick()).not.toThrow();
    scheduler.tick();
    scheduler.tick();
    // The damaged default list stops the catch-up of the first target only; the other target gets its due time.
    expect(logs).toEqual([
      `Nachholen für ${q('Ziel')} nicht vorbereitet: SyntaxError`,
      `Nachholen für ${q('Zweites')} nicht vorbereitet: SyntaxError`,
      `Zeitplan für ${q('Ziel')} fehlgeschlagen: SyntaxError`,
    ]);
    expect(targets.get(other.id)!.nextDueAt).not.toBeNull();
  });

  it('says once that the targets cannot be read, and goes on at the next tick', () => {
    let failing = true;
    const broken = { list: () => { if (failing) throw new Error('geheim'); return targets.list(); }, get: targets.get.bind(targets), ...usb(), setDue: targets.setDue.bind(targets) };
    scheduler = new Scheduler({ targets: broken, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, log: (line) => logs.push(line) });
    scheduler.start();
    scheduler.tick();
    expect(logs).toEqual(['Nachholen nicht vorbereitet: Error', 'Zeitplan nicht gelesen: Error']);
    failing = false;
    areas.update('folders', { schedule: DAILY });
    scheduler.tick();
    expect(targets.get(target.id)!.nextDueAt).not.toBeNull();
  });

  /** Another target; its folder ticks only it. */
  function addTarget(name: string, kind: 'local' | 'storagebox' = 'local', clock?: () => Date): Target {
    const store = clock === undefined ? targets : new TargetStore(db, clock);
    const added = store.add({
      name, kind, repoId: name.padEnd(64, 'x'), ...(kind === 'local' ? { location: path.join(dir, name) } : {}),
    });
    items.addFolder(path.join(dir, `Ordner ${name}`), [], [added.id]);
    return added;
  }
  const scopeOf = (id: string): RunScope => ({ kind: 'target', targetId: id });
  const enqueued = (): RunScope[] => queue.enqueue.mock.calls.map((call) => (call as unknown as [string, RunScope])[1]);

  it('queues each due target once, in the house first, then by age', () => {
    const box = addTarget('Storage Box', 'storagebox');
    const old = addTarget('Alt', 'local');
    // A target added later is never older; an old one is made as the database of an earlier version would hold it.
    db.prepare('update targets set created_at = ? where id = ?').run('2020-01-01T00:00:00.000Z', old.id);
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    scheduler.tick();
    expect(enqueued()).toEqual([scopeOf(old.id), scopeOf(target.id), scopeOf(box.id)]);
    expect(queue.enqueue.mock.calls.map((call) => (call as unknown as [string])[0])).toEqual(['schedule', 'schedule', 'schedule']);
    expect(targets.get(box.id)).toMatchObject({ nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
  });

  it('follows the overall schedule for targets without their own', () => {
    const own = addTarget('Eigenes');
    targets.setSchedule(own.id, { kind: 'weekdays', weekdays: [7], time: '04:00' }, null);
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    expect(targets.get(target.id)!.nextDueAt).toBe('2026-12-01T02:00:00.000Z');
    expect(targets.get(own.id)!.nextDueAt).toBe('2026-12-06T03:00:00.000Z');
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    expect(enqueued()).toEqual([scope]);
    at('2026-12-06T03:00:10.000Z');
    scheduler.tick();
    expect(enqueued()).toEqual([scope, scope, scopeOf(own.id)]);
  });

  it('queues nothing for a target that no switched-on folder ticks', () => {
    const idle = targets.add({ name: 'Leer', kind: 'local', location: path.join(dir, 'leer'), repoId: 'l'.repeat(64) });
    const off = addTarget('Aus');
    items.update(items.list('folders').find((item) => item.targetIds.includes(off.id))!.id, { enabled: false });
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    expect(enqueued()).toEqual([scope]);
    // The time moves on all the same.
    expect(targets.get(idle.id)).toMatchObject({ nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
    expect(targets.get(off.id)!.nextDueAt).toBe('2026-12-02T02:00:00.000Z');
  });

  /** A switched-on container that ticks exactly these targets. */
  function container(name: string, targetIds: string[]): void {
    const entry = new ContainerStore(db).ensureItem(name);
    items.update(entry.id, { enabled: true, targetIds });
  }

  /** A switched-on VM that ticks exactly these targets. */
  function vm(name: string, targetIds: string[]): void {
    const entry = new VmStore(db, items, new AreaStore(db), settings).ensureItem('0a1b2c3d-0000-4000-8000-000000000001', name);
    items.update(entry.id, { enabled: true, targetIds });
  }

  it('scheduler: a switched-on VM ticks its target', () => {
    const only = targets.add({ name: 'Nur VM', kind: 'local', location: path.join(dir, 'nurvm'), repoId: 'v'.repeat(64) });
    vm('windows', [only.id]);
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    expect(enqueued()).toEqual([scope, scopeOf(only.id)]);
  });

  it('catchUpUsb counts a VM', async () => {
    const disk = targets.add({ name: 'USB', kind: 'usb', location: path.join(dir, 'usbvm'), repoId: 'w'.repeat(64) });
    targets.setMissedAt(disk.id, '2026-12-01T00:00:00.000Z');
    vm('windows', [disk.id]);
    const there = new Scheduler({
      targets, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, log: (line) => logs.push(line),
      usbPresence: async () => 'there',
    });
    there.start();
    try {
      there.tick();
      await vi.waitFor(() => expect(enqueued()).toContainEqual(scopeOf(disk.id)));
    } finally {
      there.stop();
    }
  });

  it('runs a target that only a container ticks', () => {
    const only = targets.add({ name: 'Nur Container', kind: 'local', location: path.join(dir, 'nur'), repoId: 'n'.repeat(64) });
    container('nextcloud', [only.id]);
    at('2026-12-01T01:00:00.000Z');
    areas.update('folders', { schedule: DAILY });
    scheduler.start();
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    expect(enqueued()).toEqual([scope, scopeOf(only.id)]);
  });

  it('catches up a USB disk that only a container ticks', async () => {
    const disk = targets.add({ name: 'USB', kind: 'usb', location: path.join(dir, 'usb'), repoId: 'u'.repeat(64) });
    targets.setMissedAt(disk.id, '2026-12-01T00:00:00.000Z');
    container('nextcloud', [disk.id]);
    const there = new Scheduler({
      targets, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, log: (line) => logs.push(line),
      usbPresence: async () => 'there',
    });
    there.start();
    try {
      there.tick();
      await vi.waitFor(() => expect(enqueued()).toContainEqual(scopeOf(disk.id)));
      expect(queue.enqueue).toHaveBeenCalledWith('schedule', scopeOf(disk.id));
    } finally {
      there.stop();
    }
  });

  it('catches an every-2-days target up once after an outage over two due times and hits the grid after', () => {
    const every = { kind: 'everyDays', days: 2, time: '02:00', from: '2026-12-01' } as const;
    targets.setSchedule(target.id, every, '2026-12-03T01:00:00.000Z');
    targets.setDue(target.id, { lastScheduledAt: '2026-12-01T01:00:00.000Z' });
    // The app was off from the 2nd to the 6th at 09:00 (08:00Z): the 3rd and the 5th are missed.
    at('2026-12-06T08:00:00.000Z');
    scheduler.start();
    at('2026-12-06T08:01:59.000Z');
    scheduler.tick();
    expect(queue.enqueue).not.toHaveBeenCalled();
    at('2026-12-06T08:02:00.000Z');
    scheduler.tick();
    scheduler.tick();
    expect(enqueued()).toEqual([scope]);
    expect(targets.get(target.id)).toMatchObject({ nextDueAt: '2026-12-07T01:00:00.000Z', lastScheduledAt: '2026-12-03T01:00:00.000Z' });
    at('2026-12-07T01:00:10.000Z');
    scheduler.tick();
    expect(queue.enqueue).toHaveBeenCalledTimes(2);
    expect(targets.get(target.id)!.nextDueAt).toBe('2026-12-09T01:00:00.000Z');
  });

  it("catches up a run the update cut off by the area's run", () => {
    // The target stood in the area's list before that run, as the database of an earlier version holds it.
    db.prepare('update targets set created_at = ? where id = ?').run('2026-11-01T00:00:00.000Z', target.id);
    areas.update('folders', { schedule: DAILY, nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
    interruptedRun(areaScope);
    at('2026-12-01T02:00:40.000Z');
    scheduler.start();
    at('2026-12-01T02:02:40.000Z');
    scheduler.tick();
    scheduler.tick();
    expect(enqueued()).toEqual([scope]);
    expect(targets.get(target.id)).toMatchObject({ nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:05.001Z' });
  });

  it("takes the area's run only for a target made before it", () => {
    db.prepare('update targets set created_at = ? where id = ?').run('2026-11-01T00:00:00.000Z', target.id);
    // Added after the update, in the middle of the day: the area's run of the night was never its own.
    const box = addTarget('Storage Box', 'storagebox', () => new Date('2026-12-01T09:00:00.000Z'));
    areas.update('folders', { schedule: DAILY });
    areas.setTargets('folders', [target.id, box.id]);
    for (const id of [target.id, box.id]) targets.setDue(id, { nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
    interruptedRun(areaScope);
    at('2026-12-01T10:00:00.000Z');
    scheduler.start();
    at('2026-12-01T10:02:00.000Z');
    scheduler.tick();
    scheduler.tick();
    expect(enqueued()).toEqual([scope]);
    expect(targets.get(box.id)).toMatchObject({ nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
  });

  it("does not take the area's run for a target that is no default target", () => {
    const other = addTarget('Anders');
    targets.setDue(other.id, { nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
    areas.update('folders', { schedule: DAILY });
    interruptedRun(areaScope);
    at('2026-12-01T02:00:40.000Z');
    scheduler.start();
    expect(targets.get(other.id)!.nextDueAt).toBe('2026-12-02T02:00:00.000Z');
    expect(targets.get(other.id)!.lastScheduledAt).toBe('2026-12-01T02:00:00.000Z');
  });

  it('catches up the cut-off run of a target, for that target only', () => {
    const other = addTarget('Anders');
    areas.update('folders', { schedule: DAILY });
    for (const id of [target.id, other.id]) targets.setDue(id, { nextDueAt: '2026-12-02T02:00:00.000Z', lastScheduledAt: '2026-12-01T02:00:00.000Z' });
    interruptedRun(scopeOf(other.id));
    at('2026-12-01T02:00:40.000Z');
    scheduler.start();
    at('2026-12-01T02:02:40.000Z');
    scheduler.tick();
    expect(enqueued()).toEqual([scopeOf(other.id)]);
  });

  it('logs a damaged schedule of a target once and runs nothing by plan', () => {
    const own = addTarget('Eigenes');
    const good = addTarget('Gut');
    db.prepare("update targets set schedule = 'x{' where id = ?").run(own.id);
    targets.setSchedule(good.id, DAILY, null);
    targets.setDue(own.id, { nextDueAt: '2026-12-02T02:00:00.000Z' });
    settings.set('default_schedule', '{"kind":"daily","time":"25:99"}');
    targets.setDue(target.id, { nextDueAt: '2026-12-02T02:00:00.000Z' });
    at('2026-12-01T01:00:00.000Z');
    scheduler.start();
    at('2026-12-01T02:00:10.000Z');
    scheduler.tick();
    scheduler.tick();
    // The target that follows the overall schedule and the one with unreadable text: each once.
    expect(logs.slice().sort()).toEqual([
      `Zeitplan für ${q('Eigenes')} ist beschädigt, nichts läuft nach Plan. Stell ihn in den Einstellungen neu ein.`,
      `Zeitplan für ${q('Ziel')} ist beschädigt, nichts läuft nach Plan. Stell ihn in den Einstellungen neu ein.`,
    ]);
    expect(targets.get(target.id)!.nextDueAt).toBeNull();
    expect(targets.get(own.id)!.nextDueAt).toBeNull();
    // The target with its own valid schedule is not touched by the damaged overall one.
    expect(enqueued()).toEqual([scopeOf(good.id)]);
    expect(logs.join()).not.toContain('25:99');
    // Repaired and broken again: said again.
    settings.set('default_schedule', JSON.stringify(DAILY));
    scheduler.tick();
    settings.set('default_schedule', 'kaputt');
    scheduler.tick();
    expect(logs).toHaveLength(3);
  });

  describe('uploads', () => {
    const begun: PairKey = { itemId: 'i', targetId: 't' };

    it('queues uploads once after the catch-up, only with a begun upload', () => {
      areas.update('folders', { schedule: DAILY, nextDueAt: '2026-11-30T02:00:00.000Z' });
      resumable = [begun];
      at('2026-12-01T09:00:00.000Z');
      scheduler.start();
      at('2026-12-01T09:01:59.000Z');
      scheduler.tick();
      expect(queue.enqueue).not.toHaveBeenCalled();
      at('2026-12-01T09:02:00.000Z');
      scheduler.tick();
      // The missed target first, the uploads behind it.
      expect(queue.enqueue.mock.calls).toEqual([['schedule', scope], ['resume', { kind: 'uploads' }]]);
      scheduler.tick();
      at('2026-12-01T09:05:00.000Z');
      scheduler.tick();
      expect(queue.enqueue).toHaveBeenCalledTimes(2);
    });

    it('queues none without a begun upload, and none later in the same start', () => {
      at('2026-12-01T09:00:00.000Z');
      scheduler.start();
      at('2026-12-01T09:02:00.000Z');
      scheduler.tick();
      resumable = [begun];
      at('2026-12-01T09:03:00.000Z');
      scheduler.tick();
      expect(queue.enqueue).not.toHaveBeenCalled();
    });

    it('asks again after a new start', () => {
      at('2026-12-01T09:00:00.000Z');
      scheduler.start();
      at('2026-12-01T09:02:00.000Z');
      scheduler.tick();
      scheduler.stop();
      resumable = [begun];
      scheduler.start();
      at('2026-12-01T09:04:00.000Z');
      scheduler.tick();
      expect(queue.enqueue.mock.calls).toEqual([['resume', { kind: 'uploads' }]]);
    });

    it('goes on when the queue refuses uploads', () => {
      resumable = [begun];
      queue.enqueue.mockImplementation(() => {
        throw new TypeError('geheim');
      });
      at('2026-12-01T09:00:00.000Z');
      scheduler.start();
      at('2026-12-01T09:02:00.000Z');
      scheduler.tick();
      scheduler.tick();
      expect(logs).toEqual(['Hochladen nicht fortgesetzt: TypeError']);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
    });
  });

  it('ticks every TICK_MS through the injected ticker until it is stopped', () => {
    const stopTicker = vi.fn();
    let tickEvery: (() => void) | undefined;
    const setTicker = vi.fn((callback: () => void) => {
      tickEvery = callback;
      return stopTicker;
    });
    areas.update('folders', { schedule: DAILY });
    scheduler = new Scheduler({ targets, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, setTicker });
    scheduler.start();
    expect(setTicker).toHaveBeenCalledWith(expect.any(Function), TICK_MS);
    at('2026-12-01T02:00:10.000Z');
    tickEvery!();
    expect(area().nextDueAt).toBe('2026-12-02T02:00:00.000Z');
    scheduler.stop();
    expect(stopTicker).toHaveBeenCalledTimes(1);
    expect(CATCH_UP_DELAY_MS).toBe(120_000);
  });

  describe('daily check of the targets', () => {
    const MIN = 60_000;
    const HOUR = 3_600_000;
    const NOW = '2026-12-01T00:00:00.000Z';
    const ago = (ms: number): string => new Date(Date.parse(NOW) - ms).toISOString();
    const later = (ms: number): void => at(new Date(Date.parse(NOW) + ms).toISOString());
    const EXPIRED: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null, problem: 'signin_expired' };
    const GOOD: TargetHealth = { reachable: true, freeBytes: 1, totalBytes: 2 };
    const UNREACHABLE: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null };
    const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    let check: ReturnType<typeof vi.fn<(id: string) => Promise<TargetHealth>>>;
    let quiet: boolean;
    let folders: number;

    const withCheck = (): void => {
      scheduler.stop();
      scheduler = new Scheduler({
        targets, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, log: (line) => logs.push(line),
        connectionCheck: check, quiet: () => quiet,
      });
    };
    /** A switched-on folder that ticks the target, so the daily check may take it. */
    const tickedBy = (ticked: Target): void => {
      items.addFolder(path.join(dir, `Ordner ${++folders}`), [], [ticked.id]);
    };
    /** As the service does: the answer of a check noted at the time of the scheduler's clock. */
    const noting = (health: TargetHealth) => async (id: string): Promise<TargetHealth> => {
      targets.recordCheck(id, checkOutcomeOf(health), t.toISOString());
      return health;
    };
    const used = <T extends Target>(added: T, lastCheckAt: string | null): T => {
      if (lastCheckAt !== null) targets.recordCheck(added.id, { kind: 'reachable', freeBytes: null, totalBytes: null }, lastCheckAt);
      targets.setSchedule(added.id, { kind: 'manual' }, null);
      tickedBy(added);
      return added;
    };
    const oneDrive = (lastCheckAt: string | null, name = 'OneDrive', id?: string): Target =>
      used(targets.add({ id, name, kind: 'onedrive', repoId: name.padEnd(64, 'o'), signin: 'ok' }), lastCheckAt);
    const box = (lastCheckAt: string | null, name = 'Storage Box', id?: string): Target =>
      used(targets.add({ id, name, kind: 'storagebox', repoId: name.padEnd(64, 'b') }), lastCheckAt);
    const line = (name: string): string =>
      `Verbindungspr\u00fcfung: Die Anmeldung bei Microsoft f\u00fcr \u201e${name}\u201c ist abgelaufen.`;

    beforeEach(() => {
      at(NOW);
      quiet = true;
      folders = 0;
      check = vi.fn(async () => GOOD);
      // The folder of the outer tests ticks the target in the house: switched off here, unless a test needs it.
      for (const item of items.list()) items.update(item.id, { enabled: false });
      withCheck();
    });

    it('has the limits of Design 18', () => {
      expect(TARGET_DAILY_CHECK_MS).toBe(25 * HOUR);
      expect(TARGET_RECHECK_MS).toBe(30 * MIN);
    });

    it('the daily check starts only when quiet and never two at once', async () => {
      // Ids in the order they were added: the order of the runs, also when both were made in the same millisecond.
      const first = box(null, 'Erste', 'a-erste');
      const second = box(null, 'Zweite', 'b-zweite');
      quiet = false;
      scheduler.tick();
      expect(check).not.toHaveBeenCalled();
      // Not known to be quiet: none either.
      scheduler = new Scheduler({
        targets, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, connectionCheck: check,
        quiet: () => {
          throw new Error('x');
        },
      });
      scheduler.tick();
      // Without quiet the app is never quiet.
      scheduler = new Scheduler({ targets, targetKinds: kinds, items, areas, pairs: pairs(), runs, queue, settings, now: () => t, connectionCheck: check });
      scheduler.tick();
      expect(check).not.toHaveBeenCalled();
      withCheck();
      quiet = true;
      let finish!: (health: TargetHealth) => void;
      check.mockImplementation(() => new Promise<TargetHealth>((resolve) => (finish = resolve)));
      scheduler.tick(); // returns although the check is out: a tick never waits for it
      expect(check.mock.calls).toEqual([[first.id]]);
      // While it is out: no second, not of the other target either.
      scheduler.tick();
      later(HOUR);
      scheduler.tick();
      expect(check).toHaveBeenCalledTimes(1);
      finish(GOOD);
      await settle();
      // Back within the 30 minutes of the first: the other one goes.
      at(NOW);
      scheduler.tick();
      expect(check.mock.calls).toEqual([[first.id], [second.id]]);
    });

    it('a target a run wrote to 24 hours ago is not checked, one 25 hours and 1 minute ago is', () => {
      box(ago(24 * HOUR), 'Gestern');
      scheduler.tick();
      expect(check).not.toHaveBeenCalled();
      const late = box(ago(25 * HOUR + MIN), 'Vorgestern');
      scheduler.tick();
      expect(check.mock.calls).toEqual([[late.id]]);
    });

    it('checks a target in the house too, and one that was never checked, at the start', () => {
      const house = targets.get(target.id)!;
      tickedBy(house);
      scheduler.start();
      expect(check.mock.calls).toEqual([[house.id]]);
    });

    it('after one unreachable check the same target comes again after 30 minutes', async () => {
      const gone = box(null);
      check.mockImplementation(noting(UNREACHABLE));
      scheduler.tick();
      await settle();
      expect(targets.get(gone.id)).toMatchObject({ reachProblem: 'unreachable', unreachableChecks: 1 });
      later(30 * MIN - 1);
      scheduler.tick();
      expect(check).toHaveBeenCalledTimes(1);
      later(30 * MIN);
      scheduler.tick();
      await settle();
      expect(check.mock.calls).toEqual([[gone.id], [gone.id]]);
      expect(targets.get(gone.id)).toMatchObject({ unreachableChecks: 2 });
      // Two make it unreachable: the next is the daily one.
      later(2 * 30 * MIN);
      scheduler.tick();
      later(30 * MIN + 25 * HOUR);
      scheduler.tick();
      expect(check).toHaveBeenCalledTimes(2);
      later(30 * MIN + 25 * HOUR + 1);
      scheduler.tick();
      expect(check).toHaveBeenCalledTimes(3);
    });

    it('never a usb disk, never a nas, never a target no switched-on entry ticks', () => {
      used(targets.add({ name: 'USB-Platte', kind: 'usb', location: path.join(dir, 'usb'), repoId: 'u'.repeat(64) }), null);
      used(targets.add({ name: 'NAS', kind: 'nas', repoId: 'n'.repeat(64) }), null);
      targets.add({ name: 'Frei', kind: 'storagebox', repoId: 'f'.repeat(64) });
      const off = targets.add({ name: 'Aus', kind: 'storagebox', repoId: 'a'.repeat(64) });
      items.update(items.addFolder(path.join(dir, 'Aus'), [], [off.id]).id, { enabled: false });
      for (let i = 0; i < 3; i++) {
        later(i * 26 * HOUR);
        scheduler.tick();
      }
      expect(check).not.toHaveBeenCalled();
    });

    it('also checks a OneDrive or Google Drive target no switched-on entry ticks, so that its sign-in stays alive', async () => {
      const checked = (added: Target): Target => {
        targets.recordCheck(added.id, { kind: 'reachable', freeBytes: null, totalBytes: null }, NOW);
        targets.setSchedule(added.id, { kind: 'manual' }, null);
        return added;
      };
      const onedrive = checked(targets.add({ name: 'OneDrive frei', kind: 'onedrive', repoId: 'o'.repeat(64), signin: 'ok' }));
      const drive = checked(targets.add({ name: 'Drive frei', kind: 'gdrive', repoId: 'g'.repeat(64), signin: 'ok', settings: { path: 'Unraid-Backup' } }));
      checked(targets.add({ name: 'Platte frei', kind: 'local', location: path.join(dir, 'frei'), repoId: 'l'.repeat(64) }));
      checked(targets.add({ name: 'SFTP frei', kind: 'sftp', repoId: 's'.repeat(64) }));
      // Ticked only by a switched-off entry: unused as well.
      items.update(items.addFolder(path.join(dir, 'Aus'), [], [drive.id]).id, { enabled: false });
      check.mockImplementation(noting(GOOD));
      later(25 * HOUR);
      scheduler.tick();
      expect(check).not.toHaveBeenCalled();
      later(25 * HOUR + 1);
      scheduler.tick();
      await settle();
      scheduler.tick();
      await settle();
      scheduler.tick();
      await settle();
      expect(check.mock.calls.map(([id]) => id).sort()).toEqual([onedrive.id, drive.id].sort());
    });

    it('the sign-in check of OneDrive and Google runs with it at most every 25 hours', async () => {
      const onedrive = oneDrive(null);
      const drive = used(targets.add({ name: 'Google Drive', kind: 'gdrive', repoId: 'g'.repeat(64), signin: 'ok', settings: { path: 'Unraid-Backup' } }), null);
      check.mockImplementation(noting(GOOD));
      scheduler.tick();
      await settle();
      scheduler.tick();
      await settle();
      expect(check.mock.calls.map(([id]) => id).sort()).toEqual([onedrive.id, drive.id].sort());
      // An expired sign-in is noted too: not again before 25 hours.
      check.mockImplementation(noting(EXPIRED));
      later(25 * HOUR);
      scheduler.tick();
      expect(check).toHaveBeenCalledTimes(2);
      later(25 * HOUR + 1);
      scheduler.tick();
      await settle();
      later(25 * HOUR + 2);
      scheduler.tick();
      await settle();
      expect(check).toHaveBeenCalledTimes(4);
      later(50 * HOUR);
      scheduler.tick();
      expect(check).toHaveBeenCalledTimes(4);
    });

    it('logs the change to expired once', async () => {
      const old = oneDrive(null);
      check.mockImplementation(async (id) => {
        targets.setSignin(id, 'expired');
        return EXPIRED;
      });
      scheduler.tick();
      await settle();
      expect(logs).toEqual([line('OneDrive')]);
      later(30 * MIN);
      scheduler.tick();
      await settle();
      expect(check).toHaveBeenCalledTimes(2);
      expect(targets.get(old.id)!.signin).toBe('expired');
      expect(logs).toEqual([line('OneDrive')]);
    });

    it('lets a check that rejects or throws change nothing: one line with the name, later ticks go on', async () => {
      const other = oneDrive(null, 'Zweites');
      oneDrive(null);
      check.mockImplementation((id) => {
        if (id === other.id) throw Object.assign(new Error('secret-message C:\\pfad'), { name: 'LimitError', code: 'E_LIMIT' });
        return Promise.reject(new TypeError('secret-message'));
      });
      for (let i = 0; i < 2; i++) {
        scheduler.tick();
        await settle();
      }
      expect(logs.sort()).toEqual([
        `Verbindungspr\u00fcfung f\u00fcr \u201eOneDrive\u201c fehlgeschlagen: TypeError`,
        `Verbindungspr\u00fcfung f\u00fcr \u201eZweites\u201c fehlgeschlagen: LimitError (E_LIMIT)`,
      ]);
      logs.length = 0;
      later(30 * MIN);
      for (let i = 0; i < 2; i++) {
        scheduler.tick();
        await settle();
      }
      expect(check).toHaveBeenCalledTimes(4);
      expect(logs).toEqual([]); // the same failure is said once
    });

    it('still enqueues a due folder in the tick in which a check throws', () => {
      for (const item of items.list()) items.update(item.id, { enabled: true });
      check.mockImplementation(() => {
        throw new Error('boom');
      });
      targets.setSchedule(target.id, DAILY, '2026-12-01T00:30:00.000Z');
      at('2026-12-01T01:00:00.000Z');
      scheduler.tick();
      expect(check).toHaveBeenCalledTimes(1);
      expect(queue.enqueue.mock.calls).toEqual([['schedule', scope]]);
    });

    it('says a failure again after a good check in between', async () => {
      oneDrive(null);
      check.mockRejectedValueOnce(new TypeError('x')).mockResolvedValueOnce(GOOD).mockRejectedValueOnce(new TypeError('x'));
      for (let i = 0; i < 3; i++) {
        later(i * 30 * MIN);
        scheduler.tick();
        await settle();
      }
      expect(check).toHaveBeenCalledTimes(3);
      const failed = `Verbindungspr\u00fcfung f\u00fcr \u201eOneDrive\u201c fehlgeschlagen: TypeError`;
      expect(logs).toEqual([failed, failed]);
    });

    it('writes nothing when a check fails after the stop', async () => {
      oneDrive(null);
      let fail!: (err: unknown) => void;
      check.mockImplementation(() => new Promise<TargetHealth>((_, reject) => (fail = reject)));
      scheduler.start();
      scheduler.stop();
      fail(new TypeError('x'));
      await settle();
      expect(logs).toEqual([]);
    });

    it('counts a lastCheckAt later than now as due', () => {
      const ahead = oneDrive(ago(-24 * HOUR));
      scheduler.tick();
      expect(check.mock.calls).toEqual([[ahead.id]]);
    });

    it('lets an attempt noted later than now not block: the retry counts from the new time', async () => {
      const old = oneDrive(null);
      check.mockImplementation(async () => EXPIRED);
      scheduler.tick(); // attempt at NOW
      await settle();
      const back = Date.parse(NOW) - 24 * HOUR; // the clock was set back by a day
      at(new Date(back).toISOString());
      scheduler.tick();
      await settle();
      expect(check.mock.calls).toEqual([[old.id], [old.id]]);
      at(new Date(back + TARGET_RECHECK_MS - 1).toISOString());
      scheduler.tick();
      expect(check).toHaveBeenCalledTimes(2);
      at(new Date(back + TARGET_RECHECK_MS).toISOString());
      scheduler.tick();
      expect(check).toHaveBeenCalledTimes(3);
    });

    it('says a start that throws once, leaves the target unmarked and takes the next one', () => {
      const onedrive = oneDrive(null, 'OneDrive', 'a-onedrive');
      const next = box(null, 'Storage Box', 'b-box');
      const listed = targets.list();
      for (const entry of listed) {
        if (entry.id === onedrive.id) {
          Object.defineProperty(entry, 'lastCheckAt', {
            get() {
              throw new RangeError('x');
            },
          });
        }
      }
      vi.spyOn(targets, 'list').mockReturnValue(listed);
      check.mockImplementation(() => new Promise<TargetHealth>(() => {}));
      scheduler.tick();
      scheduler.tick();
      scheduler.tick();
      expect(check.mock.calls).toEqual([[next.id]]);
      expect(logs).toEqual([`Verbindungspr\u00fcfung f\u00fcr \u201eOneDrive\u201c nicht gestartet: RangeError`]);
    });

    it('says once that the entries could not be read, and checks nothing then', () => {
      box(null);
      vi.spyOn(items, 'list').mockImplementation(() => {
        throw Object.assign(new Error('secret'), { name: 'SqliteError' });
      });
      scheduler.tick();
      scheduler.tick();
      expect(check).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.startsWith('Verbindungspr'))).toEqual(['Verbindungspr\u00fcfung nicht gestartet: SqliteError']);
    });

    it('writes nothing when the check ends after the stop', async () => {
      oneDrive(null);
      let finish!: (health: TargetHealth) => void;
      check.mockImplementation(() => new Promise<TargetHealth>((resolve) => (finish = resolve)));
      scheduler.start();
      scheduler.stop();
      finish(EXPIRED);
      await settle();
      expect(logs).toEqual([]);
    });

    describe('at Google', () => {
      const REFUSED: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null, problem: 'client_refused' };
      const googleDrive = (lastCheckAt: string | null, name = 'Google Drive', id?: string): Target =>
        used(targets.add({ id, name, kind: 'gdrive', repoId: name.padEnd(64, 'g'), signin: 'ok', settings: { path: 'Unraid-Backup' } }), lastCheckAt);
      const googleExpired = (name: string): string =>
        `Verbindungspr\u00fcfung: Die Anmeldung bei Google f\u00fcr \u201e${name}\u201c ist abgelaufen.`;
      const refused = (name: string): string =>
        `Verbindungspr\u00fcfung: Google lehnt den Zugang der App f\u00fcr \u201e${name}\u201c ab.`;
      /** One check per turn: each tick a retry later than the last (the stand-in notes nothing). */
      const nextTurn = (i: number): void => later(i * TARGET_RECHECK_MS);

      it('names Google in the log line of an expired sign-in at Google', async () => {
        googleDrive(null);
        oneDrive(null);
        check.mockImplementation(async (id) => {
          targets.setSignin(id, 'expired');
          return EXPIRED;
        });
        for (let i = 0; i < 2; i++) {
          scheduler.tick();
          await settle();
        }
        expect(logs.sort()).toEqual([googleExpired('Google Drive'), line('OneDrive')].sort());
        expect(logs).toContain('Verbindungspr\u00fcfung: Die Anmeldung bei Google f\u00fcr \u201eGoogle Drive\u201c ist abgelaufen.');
        expect(logs).toContain('Verbindungspr\u00fcfung: Die Anmeldung bei Microsoft f\u00fcr \u201eOneDrive\u201c ist abgelaufen.');
      });

      it('logs a refused access at Google once', async () => {
        const drive = googleDrive(null);
        check.mockResolvedValueOnce(REFUSED).mockResolvedValueOnce(REFUSED).mockResolvedValueOnce(GOOD).mockResolvedValueOnce(REFUSED);
        for (let i = 0; i < 2; i++) {
          nextTurn(i);
          scheduler.tick();
          await settle();
        }
        // Two checks, each finished (which clears the failures of a check): one line.
        expect(check.mock.calls).toEqual([[drive.id], [drive.id]]);
        expect(logs).toEqual([refused('Google Drive')]);
        expect(logs).toEqual(['Verbindungspr\u00fcfung: Google lehnt den Zugang der App f\u00fcr \u201eGoogle Drive\u201c ab.']);
        // A good check forgets it; the next refusal is a change again (F36).
        for (let i = 2; i < 4; i++) {
          nextTurn(i);
          scheduler.tick();
          await settle();
        }
        expect(check).toHaveBeenCalledTimes(4);
        expect(logs).toEqual([refused('Google Drive'), refused('Google Drive')]);
      });

      it('forgets a refused access after a check that answers otherwise, not after one that fails', async () => {
        googleDrive(null);
        check.mockResolvedValueOnce(REFUSED).mockResolvedValueOnce(UNREACHABLE).mockResolvedValueOnce(REFUSED)
          .mockRejectedValueOnce(new TypeError('x')).mockResolvedValueOnce(REFUSED);
        for (let i = 0; i < 5; i++) {
          nextTurn(i);
          scheduler.tick();
          await settle();
        }
        expect(check).toHaveBeenCalledTimes(5);
        // A check that throws tells nothing of the access: the refusal after it is no change.
        const failed = `Verbindungspr\u00fcfung f\u00fcr \u201eGoogle Drive\u201c fehlgeschlagen: TypeError`;
        expect(logs).toEqual([refused('Google Drive'), refused('Google Drive'), failed]);
      });

      it('logs a refused access of each Google Drive target by its own name', async () => {
        googleDrive(null, 'Meine Bilder 2024');
        googleDrive(null, 'a');
        check.mockResolvedValue(REFUSED);
        for (let i = 0; i < 2; i++) {
          scheduler.tick();
          await settle();
        }
        expect(logs.sort()).toEqual([refused('Meine Bilder 2024'), refused('a')].sort());
      });

      it('forgets the refused access of a removed target', async () => {
        const gone = googleDrive(null, 'Google Drive', 'gd-id');
        check.mockResolvedValue(REFUSED);
        scheduler.tick();
        await settle();
        targets.remove(gone.id);
        scheduler.tick();
        // The same id again; the folder still ticks it.
        targets.add({ id: 'gd-id', name: 'Google Drive', kind: 'gdrive', repoId: 'g'.repeat(64), signin: 'ok', settings: { path: 'Unraid-Backup' } });
        scheduler.tick();
        await settle();
        expect(check).toHaveBeenCalledTimes(2);
        expect(logs).toEqual([refused('Google Drive'), refused('Google Drive')]);
      });

      it('never names Google for another kind that answers client_refused', async () => {
        oneDrive(null);
        check.mockResolvedValue(REFUSED);
        scheduler.tick();
        await settle();
        expect(logs).toEqual([]);
      });

      it('writes no refused access when the check ends after the stop', async () => {
        googleDrive(null);
        let finish!: (health: TargetHealth) => void;
        check.mockImplementation(() => new Promise<TargetHealth>((resolve) => (finish = resolve)));
        scheduler.start();
        scheduler.stop();
        finish(REFUSED);
        await settle();
        expect(logs).toEqual([]);
      });
    });

    it('forgets a removed target: the same id is checked at once when it comes back', async () => {
      const gone = oneDrive(null, 'OneDrive', 'weg-id');
      scheduler.tick();
      await settle();
      expect(check).toHaveBeenCalledTimes(1);
      targets.remove(gone.id);
      scheduler.tick();
      targets.add({ id: 'weg-id', name: 'OneDrive', kind: 'onedrive', repoId: 'OneDrive'.padEnd(64, 'o'), signin: 'ok' });
      scheduler.tick();
      expect(check).toHaveBeenCalledTimes(2);
    });
  });
});
