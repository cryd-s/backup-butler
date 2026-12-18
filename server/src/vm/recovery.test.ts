import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VM_LIMITS, type VmLimits } from '../limits.ts';
import { RunEvents } from '../runs/events.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { VmStore } from '../store/vms.ts';
import { FakeVm, type FakeVmInit } from './fake.ts';
import { recordLate, recoverStoppedVms, startVmRecovery, type VmRecoveryDeps } from './recovery.ts';
import { VirshError, type VmHoldRecord, type VmRunState } from './types.ts';

const SECRET = 'ub-test-geheim-1';
const WIN = '0d6a3c1e-2b4f-4c5d-8e9f-1a2b3c4d5e6f';
const HA = '1e7b4d2f-3c5a-4d6e-9f0a-2b3c4d5e6f70';
const UBU = '2f8c5e3a-4d6b-4e7f-a01b-3c4d5e6f7081';

let tmp: string;
let db: DatabaseSync;
let units: StoppedUnitStore;
let items: ItemStore;
let vms: VmStore;
let runs: RunStore;
/** The clock of the pass, of the crash list and of the fake; it moves only when a test moves it. */
let clockMs = 0;

beforeEach(() => {
  clockMs = Date.parse('2026-12-04T10:00:00.000Z');
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vm-recovery-'));
  db = openDatabase(tmp);
  const now = () => new Date(clockMs);
  units = new StoppedUnitStore(db, now);
  items = new ItemStore(db, now);
  vms = new VmStore(db, items, new AreaStore(db), new SettingsStore(db), now);
  runs = new RunStore(db);
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function xmlOf(uuid: string, name: string): string {
  return `<domain type='kvm'><name>${name}</name><uuid>${uuid}</uuid><devices><graphics type='vnc' port='-1' passwd='${SECRET}'/></devices></domain>`;
}

function vm(uuid: string, name: string, state: VmRunState, more: Partial<FakeVmInit> = {}): FakeVmInit {
  return { uuid, name, state, xml: xmlOf(uuid, name), ...more };
}

/** Step 7 as the hold layer does it, without its own entry handling: what the recovery sees of a start. */
async function startOf(fake: FakeVm, uuid: string, signal?: AbortSignal): Promise<'started' | 'gone' | 'failed' | 'no_answer'> {
  try {
    await fake.start(uuid, signal);
    return 'started';
  } catch (err) {
    if (err instanceof VirshError && err.kind === 'not_found') return 'gone';
    if (err instanceof VirshError && err.kind === 'failed') return 'failed';
    return 'no_answer';
  }
}

function setUp(inits: FakeVmInit[], over: Partial<VmRecoveryDeps> = {}, limits: VmLimits = VM_LIMITS) {
  const fake = new FakeVm({ vms: inits, serverRoot: tmp, now: () => new Date(clockMs) });
  const logs: string[] = [];
  const order: string[] = [];
  const starts: { itemId: string | null; uuid: string; name: string }[] = [];
  const events = new RunEvents();
  const changed: string[] = [];
  events.on((event) => {
    if (event.type === 'changed') changed.push(event.what);
  });
  const deps: VmRecoveryDeps = {
    engine: fake, stoppedUnits: units, vms, items, runs, limits, events,
    log: (line) => void logs.push(line),
    now: () => new Date(clockMs),
    start: async (target, _record: VmHoldRecord, signal) => {
      order.push(`start ${target.uuid}`);
      starts.push(target);
      return startOf(fake, target.uuid, signal);
    },
    held: () => false,
    ...over,
  };
  /** An entry as a run writes it before the shutdown. */
  const listed = (uuid: string, name: string, waitSeconds: number | null = 60, purpose: 'backup' | 'restore' = 'backup') => {
    const itemId = vms.ensureItem(uuid, name).id;
    units.add({ kind: 'vm', unitId: uuid, name, itemId, runId: 'r-alt', purpose, waitSeconds });
    return itemId;
  };
  return { fake, deps, logs, order, starts, changed, listed };
}

const vmEntries = () => units.list('vm').map((u) => u.unitId);
const stepsOf = (runId: string) => runs.get(runId)!.steps.map((s) => ({ level: s.level, code: s.code, itemName: s.itemName }));

/** No made-up secret of the description in a log line, a run or a step. */
function expectNoSecret(logs: string[]): void {
  expect(logs.join('\n')).not.toContain(SECRET);
  for (const run of runs.list(50)) expect(JSON.stringify(runs.get(run.id))).not.toContain(SECRET);
}

describe('recoverStoppedVms', () => {
  it('beforeRecovery runs first, then cleanPools, then the entries', async () => {
    const before = vi.fn(async () => {
      t.order.push('before');
    });
    const t = setUp([vm(WIN, 'Windows 11', 'shut off')], {
      beforeRecovery: before,
      cleanPools: async (signal) => {
        t.order.push('pools');
        return t.fake.removeLeftoverPools(signal);
      },
    });
    t.listed(WIN, 'Windows 11');
    t.fake.addPool('ub-0a1b2c3d', '/mnt/user/domains/Windows 11');
    t.fake.addPool('default', '/var/lib/libvirt/images');
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(t.order).toEqual(['before', 'pools', `start ${WIN}`]);
    expect(t.fake.pools()).toEqual(['default']);
    expect(t.fake.calls).toEqual(['pool-cleanup', `start ${WIN}`]);
    // Both only at the start: a later pass (a run of this process may hold a journal or a pool) calls neither.
    t.listed(WIN, 'Windows 11');
    t.fake.set(WIN, { state: 'shut off' });
    await recoverStoppedVms(t.deps);
    expect(before).toHaveBeenCalledTimes(1);
    expect(t.order).toEqual(['before', 'pools', `start ${WIN}`, `start ${WIN}`]);
    expectNoSecret(t.logs);
  });

  it('off: started, vm_restarted_after_crash, entry gone, one recovery run with area vms', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'shut off'), vm(HA, 'Home Assistant', 'running')]);
    const itemId = t.listed(WIN, 'Windows 11');
    vms.markStartFailed(itemId, '2026-12-01T10:00:00.000Z');
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(t.fake.vm(WIN).state).toBe('running');
    expect(t.fake.calls).toEqual([`start ${WIN}`]);
    expect(t.starts).toEqual([{ itemId, uuid: WIN, name: 'Windows 11' }]);
    expect(vmEntries()).toEqual([]);
    expect(vms.settings(itemId).startFailedAt).toBeNull();
    const list = runs.list(10);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'recovery', trigger: 'resume', scope: { kind: 'area', area: 'vms' }, result: 'warning', areas: ['vms'] });
    expect(stepsOf(list[0]!.id)).toEqual([{ level: 'warning', code: 'vm_restarted_after_crash', itemName: 'Windows 11' }]);
    expect(t.changed).toEqual(['runs', 'runs', 'overview']);
    expectNoSecret(t.logs);
  });

  it('running within 2 × wait + 60 s: entry stays and a later pass starts it after it went off', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'running')]);
    t.listed(WIN, 'Windows 11', 60);
    // The window: 2 × 60 s + 60 s = 180 s from stopped_at.
    clockMs += 10_000;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    clockMs += 169_999;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(vmEntries()).toEqual([WIN]);
    expect(t.fake.calls).toEqual([]);
    expect(runs.list(10)).toEqual([]);
    // One line when it first decides to wait, none at the next look.
    expect(t.logs).toHaveLength(1);
    // libvirt finishes the shutdown the app asked for before it went: off at the next pass, started.
    t.fake.set(WIN, { state: 'shut off' });
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(t.fake.vm(WIN).state).toBe('running');
    expect(vmEntries()).toEqual([]);
    expect(stepsOf(runs.list(10)[0]!.id).map((s) => s.code)).toEqual(['vm_restarted_after_crash']);
  });

  it('running after the window: entry gone without start', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'running')]);
    const itemId = t.listed(WIN, 'Windows 11', 60);
    vms.markStartFailed(itemId, '2026-12-01T10:00:00.000Z');
    clockMs += 180_001;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(vmEntries()).toEqual([]);
    expect(t.fake.calls).toEqual([]);
    expect(runs.list(10)).toEqual([]);
    // Seen running: the mark of a failed start goes (as with containers).
    expect(vms.settings(itemId).startFailedAt).toBeNull();
  });

  it('the window uses the setting of the item without a written wait, and the scale of the demo', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'running')], {}, { ...VM_LIMITS, shutdownWaitScale: 1 / 60 });
    const itemId = t.listed(WIN, 'Windows 11', null);
    vms.setShutdownWait(itemId, 300);
    // 2 × 300 s / 60 + 60 s = 70 s.
    clockMs += 70_000;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    clockMs += 1;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(vmEntries()).toEqual([]);
  });

  it('a stop time in the future (clock set back): the window counts from the first look of this process', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'running')]);
    t.listed(WIN, 'Windows 11', 60);
    clockMs -= 3_600_000;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    clockMs += 180_000;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    clockMs += 1;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(vmEntries()).toEqual([]);
  });

  it('gone: vm_gone_before_start', async () => {
    const t = setUp([]);
    t.listed(WIN, 'Windows 11');
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(vmEntries()).toEqual([]);
    expect(t.starts).toEqual([]);
    const list = runs.list(10);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'recovery', result: 'error' });
    expect(stepsOf(list[0]!.id)).toEqual([{ level: 'error', code: 'vm_gone_before_start', itemName: 'Windows 11' }]);
  });

  it('paused, asleep, in shutdown within the window: every entry stays, nothing written', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'paused'), vm(HA, 'Home Assistant', 'pmsuspended'), vm(UBU, 'Ubuntu Server', 'in shutdown')]);
    t.listed(WIN, 'Windows 11', 60);
    t.listed(HA, 'Home Assistant', 60);
    t.listed(UBU, 'Ubuntu Server', 60);
    // The window: 2 × 60 s + 60 s = 180 s from stopped_at; its last moment still counts.
    clockMs += 180_000;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(vmEntries()).toEqual([WIN, HA, UBU]);
    expect(t.fake.calls).toEqual([]);
    expect(runs.list(10)).toEqual([]);
    expect(t.logs).toEqual([]);
    // Back from the pause, off: started at the next pass.
    t.fake.set(WIN, { state: 'shut off' });
    await recoverStoppedVms(t.deps);
    expect(vmEntries()).toEqual([HA, UBU]);
    expect(t.fake.vm(WIN).state).toBe('running');
  });

  for (const [state, word] of [['paused', 'pausiert'], ['pmsuspended', 'schlafend']] as const) {
    it(`${state} after the window counts as running: the entry goes with a log line naming the state, nothing started`, async () => {
      const t = setUp([vm(WIN, 'Windows 11', state)]);
      const itemId = t.listed(WIN, 'Windows 11', 60);
      vms.markStartFailed(itemId, '2026-12-01T10:00:00.000Z');
      clockMs += 180_001;
      expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
      expect(vmEntries()).toEqual([]);
      expect(t.fake.calls).toEqual([]);
      expect(t.starts).toEqual([]);
      expect(runs.list(10)).toEqual([]);
      expect(t.logs).toEqual([`Absturzliste (VMs): Windows 11 ist ${word} (${state}), nicht aus; Eintrag entfernt`]);
      expect(vms.settings(itemId).startFailedAt).toBeNull();
      // A later pass finds nothing more to do.
      expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
      expectNoSecret(t.logs);
    });
  }

  it('in shutdown stays even long after the window', async () => {
    const t = setUp([vm(UBU, 'Ubuntu Server', 'in shutdown')]);
    t.listed(UBU, 'Ubuntu Server', 60);
    clockMs += 24 * 3_600_000;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(vmEntries()).toEqual([UBU]);
    expect(t.fake.calls).toEqual([]);
    expect(runs.list(10)).toEqual([]);
  });

  it('held by a run: passed over', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'shut off'), vm(HA, 'Home Assistant', 'shut off')], { held: (uuid) => uuid === WIN });
    t.listed(WIN, 'Windows 11');
    t.listed(HA, 'Home Assistant');
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(t.fake.calls).toEqual([`start ${HA}`]);
    expect(vmEntries()).toEqual([WIN]);
    expect(t.fake.vm(WIN).state).toBe('shut off');
    // A held that throws counts as held.
    const u = setUp([vm(WIN, 'Windows 11', 'shut off')], { held: () => { throw new Error('boom'); } });
    expect(await recoverStoppedVms(u.deps)).toEqual({ pending: true });
    expect(u.fake.calls).toEqual([]);
  });

  it('start failed twice: entry gone, start_failed_at', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'shut off', { startFails: 2 })], {
      // The hold layer tries twice and writes vm_start_failed into the record; the recovery decides on 'failed'.
      start: async (target, record, signal) => {
        for (let i = 0; i < 2; i += 1) {
          const answer = await startOf(t.fake, target.uuid, signal);
          if (answer !== 'failed') return answer;
        }
        record.step('error', 'vm_start_failed', target.name, {}, null);
        return 'failed';
      },
    });
    const itemId = t.listed(WIN, 'Windows 11');
    clockMs += 5_000;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(t.fake.calls).toEqual([`start ${WIN}`, `start ${WIN}`]);
    expect(vmEntries()).toEqual([]);
    expect(vms.settings(itemId).startFailedAt).toBe(new Date(clockMs).toISOString());
    const list = runs.list(10);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'recovery', result: 'error', areas: ['vms'] });
    expect(stepsOf(list[0]!.id)).toEqual([{ level: 'error', code: 'vm_start_failed', itemName: 'Windows 11' }]);
  });

  it('a start without an answer keeps the entry; the own vm_started of the start is not written', async () => {
    let answer: 'no_answer' | 'started' = 'no_answer';
    const t = setUp([vm(WIN, 'Windows 11', 'shut off')], {
      start: async (target, record) => {
        if (answer === 'started') record.step('info', 'vm_started', target.name);
        return answer;
      },
    });
    t.listed(WIN, 'Windows 11');
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(vmEntries()).toEqual([WIN]);
    expect(runs.list(10)).toEqual([]);
    answer = 'started';
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(vmEntries()).toEqual([]);
    expect(stepsOf(runs.list(10)[0]!.id).map((s) => s.code)).toEqual(['vm_restarted_after_crash']);
  });

  it('a look libvirt does not answer keeps this entry and the rest; a refused look keeps only this one', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'shut off'), vm(HA, 'Home Assistant', 'shut off')]);
    t.listed(WIN, 'Windows 11');
    t.listed(HA, 'Home Assistant');
    t.fake.failNext('info', 'timeout');
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(vmEntries()).toEqual([WIN, HA]);
    expect(t.fake.calls).toEqual([]);
    t.fake.failNext('info', 'failed', `error: ${SECRET}`);
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(vmEntries()).toEqual([WIN]);
    expect(t.fake.calls).toEqual([`start ${HA}`]);
    expectNoSecret(t.logs);
  });

  it('libvirt unreachable: entries stay, retried every 60 s, logged once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = setUp([vm(WIN, 'Windows 11', 'shut off')]);
    t.listed(WIN, 'Windows 11');
    t.fake.setAccess('no_socket');
    const access = vi.spyOn(t.fake, 'access');
    const recovery = startVmRecovery(t.deps);
    await recovery.ready;
    expect(access).toHaveBeenCalledTimes(1);
    for (let i = 2; i <= 4; i += 1) {
      await vi.advanceTimersByTimeAsync(59_999);
      expect(access).toHaveBeenCalledTimes(i - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(access).toHaveBeenCalledTimes(i);
    }
    expect(vmEntries()).toEqual([WIN]);
    expect(t.fake.calls).toEqual([]);
    expect(t.logs).toEqual(['Absturzliste (VMs): libvirt antwortet nicht (no_socket); die App versucht es alle 60 Sekunden wieder']);
    // The VM service is there: started at the next pass, and no further pass after that.
    t.fake.setAccess('ok');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.fake.calls).toEqual([`start ${WIN}`]);
    expect(vmEntries()).toEqual([]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(access).toHaveBeenCalledTimes(5);
    // A new outage is told again.
    t.listed(WIN, 'Windows 11');
    t.fake.setAccess('unreachable');
    recovery.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.logs).toHaveLength(2);
    recovery.stop();
  });

  it('container entries are never touched by the VM recovery', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'shut off')]);
    units.add({ kind: 'container', unitId: 'c'.repeat(64), name: 'nextcloud', itemId: null, runId: 'r-alt', purpose: 'backup' });
    const access = vi.spyOn(t.fake, 'access');
    const info = vi.spyOn(t.fake, 'info');
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(units.list().map((u) => u.unitId)).toEqual(['c'.repeat(64)]);
    expect(t.fake.calls).toEqual([]);
    expect(access).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    // Beside an entry of a VM: the container entry stays, only the VM is looked at.
    t.listed(WIN, 'Windows 11');
    await recoverStoppedVms(t.deps);
    expect(info.mock.calls.map((call) => call[0])).toEqual([WIN]);
    expect(t.fake.calls).toEqual([`start ${WIN}`]);
    expect(units.list().map((u) => u.unitId)).toEqual(['c'.repeat(64)]);
    expect(vmEntries()).toEqual([]);
  });

  it('a failed beforeRecovery keeps the VMs of a restore off and is tried again; other VMs start', async () => {
    let fails = true;
    const before = vi.fn(async () => {
      if (fails) throw new Error(SECRET);
    });
    const t = setUp([vm(WIN, 'Windows 11', 'shut off'), vm(HA, 'Home Assistant', 'shut off')], { beforeRecovery: before });
    t.listed(WIN, 'Windows 11', 60, 'restore');
    t.listed(HA, 'Home Assistant');
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(t.fake.calls).toEqual([`start ${HA}`]);
    expect(vmEntries()).toEqual([WIN]);
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(t.logs).toHaveLength(1);
    fails = false;
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    expect(before).toHaveBeenCalledTimes(3);
    expect(t.fake.calls).toEqual([`start ${HA}`, `start ${WIN}`]);
    expectNoSecret(t.logs);
  });

  it('two looks at the same VM wait for each other (lock vm:<uuid>)', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = setUp([vm(WIN, 'Windows 11', 'shut off')], {
      start: async (target, _record, signal) => {
        t.order.push(`start ${target.uuid}`);
        await gate;
        return startOf(t.fake, target.uuid, signal);
      },
    });
    t.listed(WIN, 'Windows 11');
    const first = recoverStoppedVms(t.deps);
    const second = recoverStoppedVms(t.deps);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await Promise.all([first, second]);
    // The second pass read the entry again under the lock: gone, so no second start.
    expect(t.order).toEqual([`start ${WIN}`]);
    expect(t.fake.calls).toEqual([`start ${WIN}`]);
    expect(runs.list(10)).toHaveLength(1);
  });

  it('no run when nothing happened', async () => {
    const t = setUp([vm(WIN, 'Windows 11', 'running')]);
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: false });
    t.listed(WIN, 'Windows 11');
    expect(await recoverStoppedVms(t.deps)).toEqual({ pending: true });
    expect(runs.list(10)).toEqual([]);
    expect(t.changed).toEqual([]);
  });
});

describe('startVmRecovery', () => {
  it('ready resolves after RECOVERY_START_MS while libvirt hangs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = setUp([vm(WIN, 'Windows 11', 'shut off')]);
    t.listed(WIN, 'Windows 11');
    t.fake.hangNext('access');
    const recovery = startVmRecovery(t.deps);
    let ready = false;
    void recovery.ready.then(() => {
      ready = true;
    });
    await vi.advanceTimersByTimeAsync(VM_LIMITS.recoveryStartMs - 1);
    expect(ready).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toBe(true);
    expect(vmEntries()).toEqual([WIN]);
    // stop() ends the hanging pass; the entry stays for the next start of the app.
    recovery.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(vmEntries()).toEqual([WIN]);
    expect(t.fake.calls).toEqual([]);
  });

  it('ready resolves after the first pass, and a kick starts another one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = setUp([vm(WIN, 'Windows 11', 'shut off')]);
    const recovery = startVmRecovery(t.deps);
    await recovery.ready;
    t.listed(WIN, 'Windows 11');
    recovery.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.fake.calls).toEqual([`start ${WIN}`]);
    expect(vmEntries()).toEqual([]);
    recovery.stop();
  });
});

describe('recordLate', () => {
  it('recordLate writes one recovery run with the step', () => {
    const t = setUp([]);
    recordLate({ runs: t.deps.runs, log: t.deps.log, events: t.deps.events }, 'Windows 11');
    const list = runs.list(10);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'recovery', trigger: 'resume', scope: { kind: 'area', area: 'vms' }, result: 'warning', areas: ['vms'] });
    expect(list[0]!.finishedAt).not.toBeNull();
    expect(stepsOf(list[0]!.id)).toEqual([{ level: 'warning', code: 'vm_off_after_giving_up', itemName: 'Windows 11' }]);
    expect(t.changed).toEqual(['runs', 'runs', 'overview']);
  });

  it('the watcher found the VM gone or could not start it: one recovery run with the error step', () => {
    const t = setUp([]);
    recordLate({ runs: t.deps.runs, log: t.deps.log, events: t.deps.events }, 'Windows 11', 'gone');
    recordLate({ runs: t.deps.runs, log: t.deps.log, events: t.deps.events }, 'Windows 11', 'failed');
    const list = runs.list(10);
    expect(list).toHaveLength(2);
    expect(list.map((run) => run.result)).toEqual(['error', 'error']);
    expect(list.flatMap((run) => stepsOf(run.id)).map((step) => step.code).sort()).toEqual(['vm_gone_before_start', 'vm_start_failed']);
    expect(list.flatMap((run) => stepsOf(run.id)).every((step) => step.level === 'error' && step.itemName === 'Windows 11')).toBe(true);
  });

  it('a store that throws is only logged', () => {
    const logs: string[] = [];
    const broken = { add: () => { throw new Error('disk full'); } } as unknown as RunStore;
    expect(() => recordLate({ runs: broken, log: (line) => void logs.push(line) }, 'Windows 11')).not.toThrow();
    expect(logs).toEqual(['Absturzliste (VMs): Protokoll nicht geschrieben (Error)']);
  });
});
