import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withUnitLock } from '../docker/group-run.ts';
import { VM_LIMITS, type VmLimits } from '../limits.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { VmStore } from '../store/vms.ts';
import { FakeVm, type FakeVmInit } from './fake.ts';
import {
  holdVm, settleVmWatchers, startVm, stopVmWatchers, vmHeldByRun, type VmHeld, type VmHoldEnd, type VmRunDeps, type VmTurn,
} from './hold.ts';
import { expectNoVmLeftOff, noteVms, recordSink } from './hold.test-helper.ts';
import type { VmHoldRecord, VmInfo, VmRunState } from './types.ts';

const UUID = '6f1c2d3e-4a5b-4c6d-8e7f-0123456789ab';
const NAME = 'Windows 11';
const SECRET = 'ub-test-geheim-1';
const L: VmLimits = VM_LIMITS;
const T0 = Date.UTC(2026, 11, 4, 10);

const xmlOf = (uuid: string, name: string) =>
  `<domain type='kvm'><name>${name}</name><uuid>${uuid}</uuid><devices><graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/></devices></domain>`;

const vmInit = (over: Partial<FakeVmInit> = {}): FakeVmInit => ({ uuid: UUID, name: NAME, state: 'running', xml: xmlOf(UUID, NAME), ...over });

let tmp: string;
let db: DatabaseSync;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vm-hold-'));
  db = openDatabase(tmp);
});
afterEach(async () => {
  vi.useRealTimers();
  stopVmWatchers();
  await settleVmWatchers();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Hooks {
  /** Called by every wait of the hold layer (after the clock moved on), with its count from 1. */
  sleep?: (ms: number, count: number, signal?: AbortSignal) => void | Promise<void>;
}

/** The stand-in with the crash list as `requireListed`; the clock moves only by the waits. */
async function setUp(init: FakeVmInit, options: { limits?: VmLimits; hooks?: Hooks } = {}) {
  const clock = { ms: T0 };
  const now = () => new Date(clock.ms);
  const units = new StoppedUnitStore(db, now);
  const items = new ItemStore(db, now);
  const vms = new VmStore(db, items, new AreaStore(db), new SettingsStore(db), now);
  const item = vms.ensureItem(UUID, NAME);
  const fake = new FakeVm({ vms: [init], serverRoot: tmp, now, requireListed: units });
  const sleeps: number[] = [];
  const sleep = async (ms: number, signal?: AbortSignal) => {
    sleeps.push(ms);
    if (signal?.aborted) return;
    clock.ms += ms;
    await options.hooks?.sleep?.(ms, sleeps.length, signal);
  };
  const logs: string[] = [];
  const kicks = { count: 0 };
  const late: { itemId: string; uuid: string; name: string; outcome: 'started' | 'gone' | 'failed' }[] = [];
  const deps: VmRunDeps = {
    engine: fake, stoppedUnits: units, vms, dataRoot: '/mnt', metaRoot: '/dev/shm/unraid-backup', checkTmpfs: false,
    limits: options.limits ?? L, sleep, now, log: (line) => void logs.push(line),
    recovery: { kick: () => void kicks.count++ }, late: (vm, outcome) => void late.push({ ...vm, outcome }),
  };
  const sink = recordSink();
  const stepAt: number[] = [];
  const record: VmHoldRecord = {
    step: (...args) => {
      stepAt.push(clock.ms);
      sink.step(...args);
    },
    phase: sink.phase,
  };
  const cancel = new AbortController();
  const appStop = new AbortController();
  await noteVms(fake, units);
  const turnOf = (over: Partial<VmTurn> = {}): VmTurn => ({
    itemId: item.id, uuid: UUID, name: NAME, waitSeconds: 300, forceOff: false, purpose: 'backup', runId: 'run-1', ...over,
  });
  const infoOf = (state: VmRunState = init.state): VmInfo => ({ uuid: UUID, name: NAME, state, persistent: true, autostart: false, managedSave: false });
  const worked = { count: 0 };
  const hold = (
    work: (held: VmHeld, signal: AbortSignal) => Promise<void> = async () => undefined,
    over: Partial<VmTurn> = {}, forceAfterWait = false,
  ): Promise<VmHoldEnd> => holdVm(deps, turnOf(over), infoOf(), { forceAfterWait }, async (held, signal) => {
    worked.count++;
    await work(held, signal);
  }, record, cancel.signal, appStop.signal);
  /** The clock at each call of `op` on the stand-in. */
  const timesOf = (op: 'start' | 'shutdown' | 'destroy') => {
    const times: number[] = [];
    const original = fake[op].bind(fake);
    vi.spyOn(fake, op).mockImplementation(async (uuid: string, signal?: AbortSignal) => {
      times.push(clock.ms);
      return original(uuid, signal) as never;
    });
    return times;
  };
  const count = (op: string) => fake.calls.filter((call) => call.startsWith(op + ' ')).length;
  const codes = () => sink.steps.map((step) => `${step.level} ${step.code}`);
  return {
    clock, units, vms, item, fake, deps, sink, record, stepAt, cancel, appStop, logs, kicks, late, sleeps, worked, hold,
    turnOf, timesOf, count, codes,
  };
}

/** Moves the fake timers on until `promise` settled (only for the limits of calls that hang). */
async function drive<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  promise.then(() => (done = true), () => (done = true));
  for (let i = 0; i < 200 && !done; i++) await vi.advanceTimersByTimeAsync(5_000);
  return promise;
}

describe('holdVm: shutting down and starting', () => {
  it('the entry is stored before shutdown', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 4_000 }));
    const seen: unknown[] = [];
    const original = s.fake.shutdown.bind(s.fake);
    vi.spyOn(s.fake, 'shutdown').mockImplementation(async (uuid, signal) => {
      seen.push(s.units.list('vm'));
      return original(uuid, signal);
    });
    expect(await s.hold()).toBe('done');
    expect(seen).toEqual([[{
      kind: 'vm', unitId: UUID, name: NAME, itemId: s.item.id, runId: 'run-1', purpose: 'backup',
      stoppedAt: new Date(T0).toISOString(), waitSeconds: 300,
    }]]);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('shuts down, works, starts; entry gone; steps vm_shut_down and vm_started', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 6_000 }));
    let stateInWork: string | null = null;
    expect(await s.hold(async () => {
      stateInWork = s.fake.vm(UUID).state;
    })).toBe('done');
    expect(stateInWork).toBe('shut off');
    expect(s.fake.calls).toEqual([`shutdown ${UUID}`, `start ${UUID}`]);
    expect(s.sink.steps).toEqual([
      { level: 'info', code: 'vm_shut_down', itemName: NAME, data: { seconds: 6 }, detail: null },
      { level: 'info', code: 'vm_started', itemName: NAME, data: {}, detail: null },
    ]);
    expect(s.units.list('vm')).toEqual([]);
    expect(vmHeldByRun(UUID)).toBe(false);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('off before: works without touching, stays off, vm_was_off', async () => {
    const s = await setUp(vmInit({ state: 'shut off' }));
    expect(await s.hold()).toBe('done');
    expect(s.worked.count).toBe(1);
    expect(s.fake.calls).toEqual([]);
    expect(s.codes()).toEqual(['info vm_was_off']);
    expect(s.fake.vm(UUID).state).toBe('shut off');
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('off and on the crash list: counts as running before, started at the end', async () => {
    const s = await setUp(vmInit({ state: 'shut off' }));
    s.units.add({ kind: 'vm', unitId: UUID, name: NAME, itemId: s.item.id, runId: 'old-run', purpose: 'backup', waitSeconds: 300 });
    await noteVms(s.fake, s.units);
    let entryInWork: string | null = null;
    expect(await s.hold(async () => {
      entryInWork = s.units.list('vm')[0]?.runId ?? null;
    })).toBe('done');
    expect(entryInWork).toBe('run-1');
    expect(s.fake.calls).toEqual([`start ${UUID}`]);
    expect(s.codes()).toEqual(['info vm_started']);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('in shutdown: waits without own shutdown, works, stays off', async () => {
    const s = await setUp(vmInit({ state: 'in shutdown' }), {
      hooks: { sleep: (_ms, count) => { if (count === 3) s.fake.set(UUID, { state: 'shut off' }); } },
    });
    expect(await s.hold()).toBe('done');
    expect(s.worked.count).toBe(1);
    expect(s.fake.calls).toEqual([]);
    expect(s.codes()).toEqual(['info vm_was_off']);
    expect(s.fake.vm(UUID).state).toBe('shut off');
    expect(s.units.list('vm')).toEqual([]);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('shutdown is sent again every 60 s', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }));
    const times = s.timesOf('shutdown');
    expect(await s.hold()).toBe('not_worked');
    expect(times.map((t) => (t - T0) / 1000)).toEqual([0, 60, 120, 180, 240]);
    // Every look 2 s apart until the wait is over.
    expect(s.sleeps.slice(0, 150).every((ms) => ms === L.shutdownPollMs)).toBe(true);
    await settleVmWatchers();
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('wait runs out with force: destroy, vm_forced_off, works, starts', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }));
    const destroyed = s.timesOf('destroy');
    expect(await s.hold(async () => undefined, { forceOff: true })).toBe('done');
    expect(destroyed).toEqual([T0 + 300_000]);
    expect(s.worked.count).toBe(1);
    expect(s.count('destroy')).toBe(1);
    expect(s.fake.calls.at(-1)).toBe(`start ${UUID}`);
    expect(s.sink.steps[0]).toEqual({ level: 'warning', code: 'vm_forced_off', itemName: NAME, data: { minutes: 5 }, detail: null });
    expect(s.codes()).toEqual(['warning vm_forced_off', 'info vm_started']);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('wait runs out without force: vm_shutdown_timeout, no work, entry stays, the watcher starts it when it goes off within 2 × wait + 60 s, late is told', async () => {
    const atFirstWatch: { listed: boolean; held: boolean }[] = [];
    const s = await setUp(vmInit({ shutdownAfterMs: 400_000 }), {
      hooks: {
        sleep: (ms) => {
          if (ms === L.giveUpWatchPollMs && atFirstWatch.length === 0) atFirstWatch.push({ listed: s.units.has('vm', UUID), held: vmHeldByRun(UUID) });
        },
      },
    });
    const started = s.timesOf('start');
    expect(await s.hold()).toBe('not_worked');
    expect(s.worked.count).toBe(0);
    expect(s.count('destroy')).toBe(0);
    expect(s.sink.steps[0]).toEqual({ level: 'error', code: 'vm_shutdown_timeout', itemName: NAME, data: { minutes: 5 }, detail: null });
    expect(s.stepAt[0]).toBe(T0 + 300_000);
    expect(atFirstWatch).toEqual([{ listed: true, held: true }]);
    await settleVmWatchers();
    expect(started).toEqual([T0 + 400_000]);
    expect(s.late).toEqual([{ itemId: s.item.id, uuid: UUID, name: NAME, outcome: 'started' }]);
    expect(vmHeldByRun(UUID)).toBe(false);
    expect(s.kicks.count).toBe(0);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('the watcher ends at the end of its window and removes the entry while the VM runs', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }));
    const removedAt: number[] = [];
    const original = s.units.remove.bind(s.units);
    vi.spyOn(s.units, 'remove').mockImplementation((kind, id) => {
      removedAt.push(s.clock.ms);
      original(kind, id);
    });
    expect(await s.hold()).toBe('not_worked');
    await settleVmWatchers();
    expect(removedAt).toEqual([T0 + 2 * 300_000 + 60_000]);
    expect(s.count('start')).toBe(0);
    expect(s.late).toEqual([]);
    expect(s.fake.vm(UUID).state).toBe('running');
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('restore: forceAfterWait destroys even without the switch', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }));
    expect(await s.hold(async () => undefined, { purpose: 'restore', forceOff: false }, true)).toBe('done');
    expect(s.count('destroy')).toBe(1);
    expect(s.codes()).toEqual(['warning vm_forced_off', 'info vm_started']);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('a backup without the switch never destroys', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }));
    expect(await s.hold(async () => undefined, { forceOff: false }, false)).toBe('not_worked');
    await settleVmWatchers();
    expect(s.count('destroy')).toBe(0);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('destroy fails: vm_shutdown_timeout and the watcher', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 350_000 }));
    s.fake.failNext('destroy', 'failed', 'error: Failed to terminate process: Device or resource busy');
    expect(await s.hold(async () => undefined, { forceOff: true })).toBe('not_worked');
    expect(s.worked.count).toBe(0);
    expect(s.sink.steps).toEqual([{
      level: 'error', code: 'vm_shutdown_timeout', itemName: NAME, data: { minutes: 5 },
      detail: 'error: Failed to terminate process: Device or resource busy',
    }]);
    expect(s.units.has('vm', UUID)).toBe(true);
    await settleVmWatchers();
    expect(s.late).toHaveLength(1);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('the work throws after the shutdown: the VM starts', async () => {
    const s = await setUp(vmInit());
    await expect(s.hold(async () => {
      throw new Error('restic failed');
    })).rejects.toThrow('restic failed');
    expect(s.codes()).toEqual(['info vm_shut_down', 'info vm_started']);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('restic hangs until silence: the VM starts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = await setUp(vmInit());
    const held = s.hold(() => new Promise<void>((_resolve, reject) => {
      setTimeout(() => reject(new Error('stalled')), 600_000);
    }));
    await expect(drive(held)).rejects.toThrow('stalled');
    expect(s.codes()).toEqual(['info vm_shut_down', 'info vm_started']);
    expectNoVmLeftOff(s.fake, s.units);
  });
});

describe('holdVm: cancel and the stop of the app', () => {
  it('cancel during the wait: no destroy, the watcher starts it when it goes off', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 100_000 }), {
      hooks: { sleep: (_ms, count) => { if (count === 5) s.cancel.abort(); } },
    });
    const started = s.timesOf('start');
    expect(await s.hold(async () => undefined, { forceOff: true })).toBe('cancelled');
    expect(s.worked.count).toBe(0);
    expect(s.count('destroy')).toBe(0);
    expect(s.sink.steps).toEqual([]);
    expect(s.units.has('vm', UUID)).toBe(true);
    await settleVmWatchers();
    expect(started).toEqual([T0 + 100_000]);
    expect(s.late).toHaveLength(1);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('cancel between shutdown and the first look: no destroy, the watcher starts it when it goes off', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 30_000 }));
    const original = s.fake.shutdown.bind(s.fake);
    vi.spyOn(s.fake, 'shutdown').mockImplementation(async (uuid, signal) => {
      const answer = await original(uuid, signal);
      s.cancel.abort();
      return answer;
    });
    expect(await s.hold(async () => undefined, { forceOff: true })).toBe('cancelled');
    expect(s.count('shutdown')).toBe(1);
    expect(s.count('destroy')).toBe(0);
    await settleVmWatchers();
    expect(s.count('start')).toBe(1);
    expect(s.late).toHaveLength(1);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('cancel during the work: starts', async () => {
    const s = await setUp(vmInit());
    expect(await s.hold(async (_held, signal) => {
      s.cancel.abort();
      expect(signal.aborted).toBe(true);
      throw new Error('restic killed');
    })).toBe('cancelled');
    expect(s.codes()).toEqual(['info vm_shut_down', 'info vm_started']);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('app stop while off: one start at once, no retry', async () => {
    const s = await setUp(vmInit({ startFails: 1 }));
    expect(await s.hold(async () => {
      s.appStop.abort();
    })).toBe('interrupted');
    expect(s.count('start')).toBe(1);
    expect(s.sleeps.includes(L.startRetryMs)).toBe(false);
    expect(s.codes()).toEqual(['info vm_shut_down', 'error vm_start_failed']);
    // The entry stays for the next start of the app; no start_failed_at while the app stops.
    expect(s.units.has('vm', UUID)).toBe(true);
    expect(s.vms.settings(s.item.id).startFailedAt).toBeNull();
    expectNoVmLeftOff(s.fake, s.units, { watching: [NAME] });
  });

  it('app stop while off: the one start succeeds at once', async () => {
    const s = await setUp(vmInit());
    expect(await s.hold(async () => {
      s.appStop.abort();
    })).toBe('interrupted');
    expect(s.count('start')).toBe(1);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('app stop while shutting down: nothing, entry stays', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }), {
      hooks: { sleep: (_ms, count) => { if (count === 3) s.appStop.abort(); } },
    });
    expect(await s.hold(async () => undefined, { forceOff: true })).toBe('interrupted');
    expect(s.fake.calls).toEqual([`shutdown ${UUID}`]);
    expect(s.units.has('vm', UUID)).toBe(true);
    // No watcher: the pass over the list at the next start decides.
    expect(vmHeldByRun(UUID)).toBe(false);
    await settleVmWatchers();
    expect(s.fake.calls).toEqual([`shutdown ${UUID}`]);
    expectNoVmLeftOff(s.fake, s.units, { watching: [NAME] });
  });

  it('app stop while shutting down, but off by now: one start at once', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 5_000 }), {
      hooks: { sleep: (_ms, count) => { if (count === 3) s.appStop.abort(); } },
    });
    expect(await s.hold()).toBe('interrupted');
    expect(s.worked.count).toBe(0);
    expect(s.count('start')).toBe(1);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('stopVmWatchers ends a watcher without touching the entry', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }), {
      hooks: { sleep: (ms) => { if (ms === L.giveUpWatchPollMs) stopVmWatchers(); } },
    });
    expect(await s.hold()).toBe('not_worked');
    await settleVmWatchers();
    expect(s.units.has('vm', UUID)).toBe(true);
    expect(s.kicks.count).toBe(0);
    expect(vmHeldByRun(UUID)).toBe(false);
    expectNoVmLeftOff(s.fake, s.units, { watching: [NAME] });
  });
});

describe('holdVm: the start', () => {
  it('start fails once: retried after 30 s', async () => {
    const s = await setUp(vmInit({ startFails: 1 }));
    const started = s.timesOf('start');
    expect(await s.hold()).toBe('done');
    expect(started).toHaveLength(2);
    expect(started[1]! - started[0]!).toBe(L.startRetryMs);
    expect(s.codes()).toEqual(['info vm_shut_down', 'info vm_started']);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('start fails twice: vm_start_failed, start_failed_at set, entry gone', async () => {
    const s = await setUp(vmInit({ startFails: 2 }));
    expect(await s.hold()).toBe('done');
    expect(s.count('start')).toBe(2);
    expect(s.sink.steps.at(-1)).toEqual({
      level: 'error', code: 'vm_start_failed', itemName: NAME, data: {}, detail: 'internal error: the fake was told to fail',
    });
    expect(s.vms.settings(s.item.id).startFailedAt).toBe(new Date(T0 + L.shutdownPollMs + L.startRetryMs).toISOString());
    expect(s.kicks.count).toBe(0);
    expectNoVmLeftOff(s.fake, s.units, { failedToStart: [NAME] });
  });

  it('a later start clears start_failed_at', async () => {
    const s = await setUp(vmInit());
    s.vms.markStartFailed(s.item.id, '2026-12-01T00:00:00.000Z');
    expect(await s.hold()).toBe('done');
    expect(s.vms.settings(s.item.id).startFailedAt).toBeNull();
  });

  it('a start that runs into its limit keeps the entry and kicks the recovery', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = await setUp(vmInit());
    s.fake.hangNext('start');
    s.fake.hangNext('start');
    expect(await drive(s.hold())).toBe('done');
    expect(s.count('start')).toBe(2);
    expect(s.units.has('vm', UUID)).toBe(true);
    expect(s.kicks.count).toBe(1);
    expect(s.codes()).toEqual(['info vm_shut_down', 'error vm_start_failed']);
    expectNoVmLeftOff(s.fake, s.units, { watching: [NAME] });
  });

  it('the VM is gone before the start: vm_gone_before_start, entry gone', async () => {
    const s = await setUp(vmInit());
    expect(await s.hold(async () => {
      s.fake.remove(UUID);
    })).toBe('done');
    expect(s.codes()).toEqual(['info vm_shut_down', 'error vm_gone_before_start']);
    expect(s.units.list('vm')).toEqual([]);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('libvirt stops answering in the middle: entry stays, recovery kicked', async () => {
    const s = await setUp(vmInit());
    expect(await s.hold(async () => {
      s.fake.setAccess('unreachable');
    })).toBe('done');
    expect(s.units.has('vm', UUID)).toBe(true);
    expect(s.kicks.count).toBe(1);
    expect(s.codes()).toEqual(['info vm_shut_down', 'error vm_start_failed']);
    s.fake.setAccess('ok');
    expectNoVmLeftOff(s.fake, s.units, { watching: [NAME] });
  });

  it('the store throws while removing the entry after the start: the VM runs, the entry stays for recovery', async () => {
    const s = await setUp(vmInit());
    vi.spyOn(s.units, 'remove').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    expect(await s.hold()).toBe('done');
    expect(s.fake.vm(UUID).state).toBe('running');
    expect(s.units.has('vm', UUID)).toBe(true);
    expect(s.kicks.count).toBe(1);
    expectNoVmLeftOff(s.fake, s.units, { watching: [NAME] });
  });

  it('the store throws while writing the entry: nothing is shut down', async () => {
    const s = await setUp(vmInit());
    vi.spyOn(s.units, 'add').mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });
    await expect(s.hold()).rejects.toThrow('disk I/O error');
    expect(s.fake.calls).toEqual([]);
    expect(s.worked.count).toBe(0);
    expect(vmHeldByRun(UUID)).toBe(false);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('startVm called inside withUnitLock([\'vm:\' + uuid]) returns', async () => {
    const s = await setUp(vmInit({ state: 'shut off' }));
    const sink = recordSink();
    const outcome = await withUnitLock(['vm:' + UUID], [], () => startVm(s.deps, { itemId: s.item.id, uuid: UUID, name: NAME }, sink));
    expect(outcome).toBe('started');
    expect(sink.steps.map((step) => step.code)).toEqual(['vm_started']);
    expect(s.fake.vm(UUID).state).toBe('running');
  });

  it('startVm: already running counts as started, without a step', async () => {
    const s = await setUp(vmInit());
    const sink = recordSink();
    expect(await startVm(s.deps, { itemId: null, uuid: UUID, name: NAME }, sink)).toBe('started');
    expect(sink.steps).toEqual([]);
  });

  it('startVm: gone and refused twice', async () => {
    const s = await setUp(vmInit({ state: 'shut off', startFails: 2 }));
    s.units.add({ kind: 'vm', unitId: UUID, name: NAME, itemId: s.item.id, runId: null, purpose: 'backup', waitSeconds: 300 });
    const sink = recordSink();
    expect(await startVm(s.deps, { itemId: s.item.id, uuid: UUID, name: NAME }, sink)).toBe('failed');
    expect(s.units.has('vm', UUID)).toBe(false);
    s.fake.remove(UUID);
    expect(await startVm(s.deps, { itemId: s.item.id, uuid: UUID, name: NAME }, sink)).toBe('gone');
    expect(sink.steps.map((step) => step.code)).toEqual(['vm_start_failed', 'vm_gone_before_start']);
  });
});

describe('holdVm: what the work may ask', () => {
  it('startedMeanwhile: true once when the fake starts it from outside; no second start at the end', async () => {
    const s = await setUp(vmInit());
    const answers: boolean[] = [];
    expect(await s.hold(async (held) => {
      answers.push(await held.startedMeanwhile());
      await s.fake.start(UUID);
      answers.push(await held.startedMeanwhile());
      answers.push(await held.startedMeanwhile());
    })).toBe('done');
    expect(answers).toEqual([false, true, false]);
    expect(s.count('start')).toBe(1);
    expect(s.codes()).toEqual(['info vm_shut_down']);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('keepOff: the entry leaves the list unstarted', async () => {
    const s = await setUp(vmInit());
    await expect(s.hold(async (held) => {
      held.keepOff();
      throw new Error('replacing failed');
    }, { purpose: 'restore' }, true)).rejects.toThrow('replacing failed');
    expect(s.count('start')).toBe(0);
    expect(s.codes()).toEqual(['info vm_shut_down']);
    expect(s.fake.vm(UUID).state).toBe('shut off');
    expectNoVmLeftOff(s.fake, s.units, { keptOff: [NAME] });
  });

  it('startAtEnd: an off VM is started at the end', async () => {
    const s = await setUp(vmInit({ state: 'shut off' }));
    expect(await s.hold(async (held) => {
      held.startAtEnd();
    }, { purpose: 'restore' }, true)).toBe('done');
    expect(s.fake.calls).toEqual([`start ${UUID}`]);
    expect(s.codes()).toEqual(['info vm_was_off', 'info vm_started']);
    expectNoVmLeftOff(s.fake, s.units, { startedOnPurpose: [NAME] });
  });
});

describe('holdVm: locks, phases, scale', () => {
  it('two holds of the same VM wait for each other (lock vm:<uuid>); vmHeldByRun while held and while its watcher runs', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 2_000 }));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inFirst: () => void = () => undefined;
    const firstWorking = new Promise<void>((resolve) => {
      inFirst = resolve;
    });
    expect(vmHeldByRun(UUID)).toBe(false);
    const first = s.hold(async () => {
      inFirst();
      await gate;
    });
    await firstWorking;
    const second = s.hold(async () => undefined, { runId: 'run-2' });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(vmHeldByRun(UUID)).toBe(true);
    expect(s.fake.calls).toEqual([`shutdown ${UUID}`]);
    expect(s.units.list('vm').map((entry) => entry.runId)).toEqual(['run-1']);
    release();
    expect(await first).toBe('done');
    expect(await second).toBe('done');
    expect(s.fake.calls).toEqual([`shutdown ${UUID}`, `start ${UUID}`, `shutdown ${UUID}`, `start ${UUID}`]);
    expect(vmHeldByRun(UUID)).toBe(false);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('a watcher stops when a new hold takes the VM over', async () => {
    let second: Promise<VmHoldEnd> | null = null;
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }), {
      hooks: {
        sleep: (ms) => {
          if (ms === L.giveUpWatchPollMs && second === null) {
            s.fake.set(UUID, { shutdownAfterMs: 0 });
            second = s.hold(async () => undefined, { runId: 'run-2' });
          }
        },
      },
    });
    expect(await s.hold()).toBe('not_worked');
    await settleVmWatchers();
    expect(await second).toBe('done');
    expect(s.late).toEqual([]);
    expect(s.logs.some((line) => line.includes('gehört jetzt einem anderen Lauf'))).toBe(true);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('phases: shutting_down with seconds, starting, null', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 4_000 }));
    expect(await s.hold()).toBe('done');
    const shutting = s.sink.phases.filter((p) => p.phase === 'shutting_down');
    expect(shutting.map((p) => p.progress)).toEqual([
      { seconds: 0, waitSeconds: 300 }, { seconds: 2, waitSeconds: 300 }, { seconds: 4, waitSeconds: 300 },
    ]);
    expect(shutting.every((p) => p.itemName === NAME)).toBe(true);
    const order = s.sink.phases.map((p) => p.phase).filter((phase, i, all) => i === 0 || all[i - 1] !== phase);
    expect(order).toEqual(['shutting_down', null, 'starting', null]);
    expect(s.sink.phases.find((p) => p.phase === 'starting')?.itemName).toBe(NAME);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('demo scale: a wait of 300 s lasts 5 s; the watcher window scales only the wait (2 × 5 s + 60 s)', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }), { limits: { ...L, shutdownWaitScale: 1 / 60 } });
    const removedAt: number[] = [];
    const original = s.units.remove.bind(s.units);
    vi.spyOn(s.units, 'remove').mockImplementation((kind, id) => {
      removedAt.push(s.clock.ms);
      original(kind, id);
    });
    expect(await s.hold()).toBe('not_worked');
    expect(s.sink.steps[0]).toEqual({ level: 'error', code: 'vm_shutdown_timeout', itemName: NAME, data: { minutes: 5 }, detail: null });
    expect(s.stepAt[0]).toBe(T0 + 5_000);
    expect(s.count('shutdown')).toBe(1);
    await settleVmWatchers();
    expect(removedAt).toEqual([T0 + 2 * 5_000 + 60_000]);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('a state the hold does not touch, read again under the lock: its step, nothing touched', async () => {
    const s = await setUp(vmInit({ state: 'paused' }));
    expect(await s.hold()).toBe('not_worked');
    expect(s.codes()).toEqual(['warning vm_paused']);
    expect(s.fake.calls).toEqual([]);
    expect(s.worked.count).toBe(0);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('libvirt unreachable at the first look: libvirt_unreachable, nothing touched', async () => {
    const s = await setUp(vmInit());
    s.fake.setAccess('unreachable');
    expect(await s.hold()).toBe('not_worked');
    expect(s.codes()).toEqual(['error libvirt_unreachable']);
    expect(s.fake.calls).toEqual([]);
    s.fake.setAccess('ok');
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('gone during the shutdown: vm_gone, entry gone, nothing worked', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }), {
      hooks: { sleep: (_ms, count) => { if (count === 2) s.fake.remove(UUID); } },
    });
    expect(await s.hold()).toBe('not_worked');
    expect(s.codes()).toEqual(['error vm_gone']);
    expect(s.units.list('vm')).toEqual([]);
    expect(s.worked.count).toBe(0);
    expectNoVmLeftOff(s.fake, s.units);
  });
});

describe('holdVm: after the review', () => {
  /** Hold A (run-1) gives up at +300 s; at the watcher's first wait `onWatch` runs once (it may start a second hold). */
  async function gaveUp(onWatch: (s: Awaited<ReturnType<typeof setUp>>) => void, more: Hooks['sleep'] = () => undefined) {
    let watched = false;
    const holder: { s?: Awaited<ReturnType<typeof setUp>> } = {};
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }), {
      hooks: {
        sleep: async (ms, count, signal) => {
          if (ms === L.giveUpWatchPollMs && !watched) {
            watched = true;
            onWatch(holder.s!);
          }
          await more(ms, count, signal);
        },
      },
    });
    holder.s = s;
    return s;
  }

  it('R1: a second hold finds it „in shutdown" and times out; the first watcher keeps watching and starts it in its window', async () => {
    let second: Promise<VmHoldEnd> | null = null;
    const s = await gaveUp((t) => {
      t.fake.set(UUID, { state: 'in shutdown' });
      second = t.hold(async () => undefined, { runId: 'run-2', waitSeconds: 60 });
    }, () => {
      // The guest finishes the shutdown of hold A after hold B gave up, inside A's window (T0 + 660 s).
      if (s.clock.ms >= T0 + 450_000 && s.fake.vm(UUID).state === 'in shutdown') s.fake.set(UUID, { state: 'shut off' });
    });
    expect(await s.hold()).toBe('not_worked');
    await settleVmWatchers();
    expect(await second).toBe('not_worked');
    expect(s.codes()).toEqual(['error vm_shutdown_timeout', 'error vm_shutdown_timeout']);
    expect(s.late).toEqual([{ itemId: s.item.id, uuid: UUID, name: NAME, outcome: 'started' }]);
    expect(s.count('start')).toBe(1);
    expect(s.kicks.count).toBe(0);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('R3: a second hold gets no answer at its first look; the first watcher keeps watching and starts it in its window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let second: Promise<VmHoldEnd> | null = null;
    let watcherWaits = 0;
    const s = await gaveUp((t) => {
      t.fake.hangNext('state');
      second = t.hold(async () => undefined, { runId: 'run-2' });
    }, async (ms) => {
      // The watcher looks once while hold B's look hangs; from its second wait on it waits until B has ended (B's
      // limit runs on the fake timers that `drive` moves).
      if (ms === L.giveUpWatchPollMs && ++watcherWaits >= 2 && second !== null) await second;
      if (s.clock.ms >= T0 + 450_000 && s.fake.vm(UUID).state === 'running') s.fake.set(UUID, { state: 'shut off' });
    });
    expect(await drive(s.hold())).toBe('not_worked');
    await drive(settleVmWatchers());
    expect(await drive(second!)).toBe('not_worked');
    expect(s.codes()).toEqual(['error vm_shutdown_timeout', 'error libvirt_unreachable']);
    expect(s.late).toEqual([{ itemId: s.item.id, uuid: UUID, name: NAME, outcome: 'started' }]);
    expect(s.logs.some((line) => line.includes('anderen Lauf'))).toBe(false);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('while another hold has the VM to the end of the window: the entry stays and the recovery is kicked', async () => {
    let second: Promise<VmHoldEnd> | null = null;
    const s = await gaveUp((t) => {
      t.fake.set(UUID, { state: 'in shutdown' });
      second = t.hold(async () => undefined, { runId: 'run-2', waitSeconds: 3_600 });
    }, () => {
      if (s.clock.ms >= T0 + 800_000) s.cancel.abort();
    });
    expect(await s.hold()).toBe('not_worked');
    await settleVmWatchers();
    expect(await second).toBe('cancelled');
    expect(s.kicks.count).toBe(1);
    expect(s.units.list('vm').map((entry) => entry.runId)).toEqual(['run-1']);
    expect(s.logs.some((line) => line.includes('nichts Sicheres'))).toBe(true);
    expectNoVmLeftOff(s.fake, s.units, { watching: [NAME] });
  });

  it('listed before, first shutdown answers not_running: the entry stays and the VM starts at the end', async () => {
    const s = await setUp(vmInit());
    s.units.add({ kind: 'vm', unitId: UUID, name: NAME, itemId: s.item.id, runId: 'run-0', purpose: 'backup', waitSeconds: 300 });
    const original = s.fake.shutdown.bind(s.fake);
    vi.spyOn(s.fake, 'shutdown').mockImplementation(async (uuid, signal) => {
      s.fake.set(UUID, { state: 'shut off' });
      return original(uuid, signal);
    });
    let entryInWork: string | null = null;
    expect(await s.hold(async () => {
      entryInWork = s.units.list('vm')[0]?.runId ?? null;
    })).toBe('done');
    expect(entryInWork).toBe('run-1');
    expect(s.count('start')).toBe(1);
    expect(s.codes()).toEqual(['info vm_started']);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('not listed, first shutdown answers not_running: vm_was_off, entry gone, stays off', async () => {
    const s = await setUp(vmInit());
    const original = s.fake.shutdown.bind(s.fake);
    vi.spyOn(s.fake, 'shutdown').mockImplementation(async (uuid, signal) => {
      s.fake.set(UUID, { state: 'shut off' });
      return original(uuid, signal);
    });
    expect(await s.hold()).toBe('done');
    expect(s.worked.count).toBe(1);
    expect(s.count('start')).toBe(0);
    expect(s.codes()).toEqual(['info vm_was_off']);
    expect(s.units.list('vm')).toEqual([]);
    expect(s.fake.vm(UUID).state).toBe('shut off');
    // Switched off by someone else between the look and the shutdown: off on purpose, so not started.
    expectNoVmLeftOff(s.fake, s.units, { keptOff: [NAME] });
  });

  it('R4: a cancel while forceOff waits for the lock of the VM: no destroy', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }));
    const original = s.fake.state.bind(s.fake);
    let taken = false;
    vi.spyOn(s.fake, 'state').mockImplementation(async (uuid, signal) => {
      const state = await original(uuid, signal);
      if (!taken && s.clock.ms >= T0 + 300_000) {
        // Another holder (a pass over the list) takes the lock right after the last look; the cancel comes meanwhile.
        taken = true;
        void withUnitLock(['vm:' + UUID], [], async () => {
          for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
          s.cancel.abort();
        });
      }
      return state;
    });
    expect(await s.hold(async () => undefined, { forceOff: true })).toBe('cancelled');
    expect(taken).toBe(true);
    expect(s.count('destroy')).toBe(0);
    expect(s.worked.count).toBe(0);
    expect(s.codes()).toEqual([]);
    await settleVmWatchers();
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('a resend answering not_running: off at once, vm_shut_down', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 'never' }));
    const original = s.fake.shutdown.bind(s.fake);
    let sends = 0;
    vi.spyOn(s.fake, 'shutdown').mockImplementation(async (uuid, signal) => {
      sends++;
      if (sends === 2) s.fake.set(UUID, { state: 'shut off' });
      return original(uuid, signal);
    });
    const workedAt: number[] = [];
    expect(await s.hold(async () => {
      workedAt.push(s.clock.ms);
    })).toBe('done');
    expect(sends).toBe(2);
    expect(workedAt).toEqual([T0 + 60_000]);
    expect(s.sink.steps[0]).toEqual({ level: 'info', code: 'vm_shut_down', itemName: NAME, data: { seconds: 60 }, detail: null });
    expect(s.codes()).toEqual(['info vm_shut_down', 'info vm_started']);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('in shutdown and on the crash list: started at the end', async () => {
    const s = await setUp(vmInit({ state: 'in shutdown' }), {
      hooks: { sleep: (_ms, count) => { if (count === 3) s.fake.set(UUID, { state: 'shut off' }); } },
    });
    s.units.add({ kind: 'vm', unitId: UUID, name: NAME, itemId: s.item.id, runId: 'run-0', purpose: 'backup', waitSeconds: 300 });
    expect(await s.hold()).toBe('done');
    expect(s.fake.calls).toEqual([`start ${UUID}`]);
    expect(s.codes()).toEqual(['info vm_started']);
    expectNoVmLeftOff(s.fake, s.units, { startedOnPurpose: [NAME] });
  });

  it('startAtEnd plus keepOff: keepOff wins, the VM stays off', async () => {
    const s = await setUp(vmInit({ state: 'shut off' }));
    expect(await s.hold(async (held) => {
      held.startAtEnd();
      held.keepOff();
    }, { purpose: 'restore' }, true)).toBe('done');
    expect(s.fake.calls).toEqual([]);
    expect(s.fake.vm(UUID).state).toBe('shut off');
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('late: the watcher tells a start refused twice (failed); no step of its own', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 400_000, startFails: 2 }));
    expect(await s.hold()).toBe('not_worked');
    await settleVmWatchers();
    expect(s.late).toEqual([{ itemId: s.item.id, uuid: UUID, name: NAME, outcome: 'failed' }]);
    expect(s.vms.settings(s.item.id).startFailedAt).not.toBeNull();
    expect(s.codes()).toEqual(['error vm_shutdown_timeout']);
    expectNoVmLeftOff(s.fake, s.units, { failedToStart: [NAME] });
  });

  it('late: the watcher tells a VM libvirt no longer knows (gone)', async () => {
    const s = await gaveUp((t) => t.fake.remove(UUID));
    expect(await s.hold()).toBe('not_worked');
    await settleVmWatchers();
    expect(s.late).toEqual([{ itemId: s.item.id, uuid: UUID, name: NAME, outcome: 'gone' }]);
    expect(s.units.list('vm')).toEqual([]);
    expectNoVmLeftOff(s.fake, s.units);
  });

  it('late: a watcher start without an answer is not told; the entry stays and the recovery is kicked', async () => {
    const s = await setUp(vmInit({ shutdownAfterMs: 400_000 }));
    s.fake.failNext('start', 'timeout');
    s.fake.failNext('start', 'timeout');
    expect(await s.hold()).toBe('not_worked');
    await settleVmWatchers();
    expect(s.late).toEqual([]);
    expect(s.kicks.count).toBe(1);
    expect(s.units.has('vm', UUID)).toBe(true);
    expectNoVmLeftOff(s.fake, s.units, { watching: [NAME] });
  });
});

