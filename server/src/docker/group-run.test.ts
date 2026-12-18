import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepCode, StepLevel } from '../api-types.ts';
import { DOCKER_LIMITS, TimeLimitError } from '../limits.ts';
import { RunEvents } from '../runs/events.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { RunStore } from '../store/runs.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { FakeDocker, type FakeContainerInit } from './fake.ts';
import {
  heldByRun, runGroup, type DockerRunDeps, type GroupHeld, type GroupMember, type GroupWork, type HoldRecord,
  type PreparedMember,
} from './group-run.ts';
import { callOrder, expectNothingLeftStopped, noteRunning } from './group-run.test-helper.ts';
import { membersOf, planGroups } from './groups.ts';
import { recoverStopped } from './recovery.ts';
import { DockerError } from './types.ts';

const SECRET = 'ub-test-geheim-1';
const OWN = 'unraid-backup';
const L = DOCKER_LIMITS;

let tmp: string;
let db: DatabaseSync;
let units: StoppedUnitStore;
let containers: ContainerStore;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-group-run-'));
  db = openDatabase(tmp);
  units = new StoppedUnitStore(db);
  containers = new ContainerStore(db);
});
afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Step { level: StepLevel; code: StepCode; itemName: string; data: Record<string, string | number | null>; detail: string | null }

interface Hooks {
  /** Called by the wait of the group layer (after the clock moved on), with the signal that may end the wait. */
  sleep?: (ms: number, signal?: AbortSignal) => void | Promise<void>;
  /** Called by the wait of the stand-in (stopTakes, 'hang'). */
  fakeSleep?: (ms: number) => void | Promise<void>;
}

/** The stand-in with its own container and the crash list; the clock moves only by the waits. */
async function setUp(inits: FakeContainerInit[], hooks: Hooks = {}) {
  const clock = { ms: Date.UTC(2026, 11, 3, 10) };
  const sleeps: number[] = [];
  const sleep = async (ms: number, signal?: AbortSignal) => {
    sleeps.push(ms);
    clock.ms += ms;
    await hooks.sleep?.(ms, signal);
  };
  const fakeSleep = async (ms: number) => {
    clock.ms += ms;
    await hooks.fakeSleep?.(ms);
  };
  // The stand-in refuses a stop without an entry; only Docker itself (dockerStops) stops without asking the list.
  const outside = { on: false };
  const entries = { has: (kind: 'container', id: string) => outside.on || units.has(kind, id) };
  const fake = new FakeDocker({ containers: inits, ownName: OWN, stoppedUnits: entries, sleep: fakeSleep });
  const logs: string[] = [];
  const kicks = { count: 0 };
  const deps: DockerRunDeps = {
    engine: fake, stoppedUnits: units, containers, dataRoot: '/mnt', metaRoot: '/dev/shm/unraid-backup',
    templatesDir: '/boot/config/plugins/dockerMan/templates-user', checkTmpfs: false,
    sleep, now: () => new Date(clock.ms), recovery: { kick: () => void kicks.count++ }, log: (line) => void logs.push(line),
  };
  const steps: Step[] = [];
  const phases: [string | null, string | null][] = [];
  const record: HoldRecord = {
    step: (level, code, itemName, data = {}, detail = null) => void steps.push({ level, code, itemName, data, detail }),
    phase: (phase, itemName) => void phases.push([phase, itemName]),
  };
  const cancel = new AbortController();
  const appStop = new AbortController();
  await noteRunning(fake);
  const run = (members: GroupMember[], work: GroupWork, runId = 'run-1') =>
    runGroup(deps, runId, 'backup', members, work, record, cancel.signal, appStop.signal);
  return {
    fake, deps, steps, phases, logs, sleeps, kicks, record, cancel, appStop, run, clock,
    /** As the queue does at a stop of the app: both signals abort. */
    stopApp: () => {
      cancel.abort('stop');
      appStop.abort('stop');
    },
    idOf: async (name: string) => (await fake.list()).find((c) => c.name === name)!.id,
    /** Docker ends the container on its own (a stop it finishes late), whatever the crash list holds. */
    dockerStops: async (id: string) => {
      outside.on = true;
      try {
        await fake.stop(id, 0, { secrets: [], timeoutMs: 1 });
      } finally {
        outside.on = false;
      }
    },
    codes: () => steps.map((s) => `${s.itemName}:${s.code}`),
    ops: (op: string) => fake.calls.filter((c) => c.op === op),
  };
}

function member(name: string, options: Partial<Omit<GroupMember, 'name' | 'itemId'>> = {}): GroupMember {
  return { itemId: containers.ensureItem(name).id, name, stopWaitSeconds: 10, worked: true, needsStop: true, ...options };
}

/** Resolves once `condition` holds (looked at every millisecond, at most 200 times). */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
}

/** A work that records whom it worked on; `onWork` runs inside it. */
function working(onWork?: (m: PreparedMember, held: GroupHeld, signal: AbortSignal) => unknown) {
  const worked: string[] = [];
  const work: GroupWork = {
    check: async () => true,
    work: async (m, held, signal) => {
      worked.push(m.name);
      await onWork?.(m, held, signal);
    },
  };
  return { work, worked };
}

/** The example of the design (Design 5): Nextcloud and Paperless need MariaDB. */
const DESIGN: Record<string, string[]> = { nextcloud: ['mariadb'], paperless: ['mariadb'] };
const DESIGN_CONTAINERS: FakeContainerInit[] = [{ name: 'nextcloud' }, { name: 'paperless' }, { name: 'mariadb' }];

/** The one group of `worked`, planned by groups.ts as the runner does it (planGroups, membersOf): the dependents first. */
function plannedGroup(needs: Record<string, string[]>, worked: readonly string[]): GroupMember[] {
  for (const [name, list] of Object.entries(needs)) containers.setNeedsByName(name, list);
  const ranks = containers.ranks();
  const plans = planGroups(worked.map((name) => containers.ensureItem(name).id), containers, (id) => ranks.get(id) ?? Infinity);
  expect(plans).toHaveLength(1);
  return membersOf(plans[0]!, { items: new ItemStore(db), containers });
}

describe('runGroup', () => {
  it('writes the crash entry before stop', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const id = await t.idOf('nextcloud');
    let during: unknown[] = [];
    const { work } = working(() => {
      during = units.list();
    });
    const m = member('nextcloud');
    expect(await t.run([m], work)).toBe('done');
    expect(during).toMatchObject([{ kind: 'container', unitId: id, name: 'nextcloud', itemId: m.itemId, runId: 'run-1', purpose: 'backup' }]);
    expect(t.codes()).toContain('nextcloud:container_stopped');
    await expectNothingLeftStopped(t.fake, units);

    // The other way round: a list that writes nothing; the stand-in refuses the stop, so nothing is stopped.
    const blind = await setUp([{ name: 'mariadb' }]);
    const realAdd = units.add.bind(units);
    units.add = () => undefined;
    try {
      const { work: work2, worked } = working();
      expect(await blind.run([member('mariadb')], work2)).toBe('not_worked');
      expect(blind.codes()).toEqual(['mariadb:container_stop_failed']);
      expect(worked).toEqual([]);
      expect(blind.fake.stateOf('mariadb')).toBe('running');
    } finally {
      units.add = realAdd;
    }
  });

  it('stops, works, starts and removes the entry', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const { work, worked } = working();
    const m = member('nextcloud');
    expect(await t.run([m], work)).toBe('done');
    expect(worked).toEqual(['nextcloud']);
    expect(t.steps).toEqual([
      { level: 'info', code: 'container_stopped', itemName: 'nextcloud', data: { seconds: 0 }, detail: null },
      { level: 'info', code: 'container_started', itemName: 'nextcloud', data: { healthy: 0, seconds: 10 }, detail: null },
      { level: 'info', code: 'container_downtime', itemName: 'nextcloud', data: { seconds: 10 }, detail: null },
    ]);
    expect(t.phases).toEqual([['stopping', 'nextcloud'], [null, null], ['starting', 'nextcloud'], [null, null]]);
    expect(t.sleeps).toEqual([L.startSettleMs]);
    expect(containers.settings(m.itemId)?.lastContainerId).toBe(await t.idOf('nextcloud'));
    await expectNothingLeftStopped(t.fake, units);
  });

  it('a container that was off is backed up without stopping and stays off', async () => {
    const t = await setUp([{ name: 'nextcloud', state: 'exited' }]);
    const { work, worked } = working();
    expect(await t.run([member('nextcloud')], work)).toBe('done');
    expect(worked).toEqual(['nextcloud']);
    expect(t.codes()).toEqual(['nextcloud:container_was_off']);
    expect(t.ops('stop')).toEqual([]);
    expect(t.ops('start')).toEqual([]);
    expect(t.fake.stateOf('nextcloud')).toBe('exited');
    await expectNothingLeftStopped(t.fake, units);
  });

  it('without a ticked path nothing is stopped (ED16)', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const { work, worked } = working();
    expect(await t.run([member('nextcloud', { needsStop: false })], work)).toBe('done');
    expect(worked).toEqual(['nextcloud']);
    expect(t.steps).toEqual([]);
    expect(t.ops('stop')).toEqual([]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('docker not ok: docker_unreachable for each member, nothing stopped', async () => {
    const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }]);
    t.fake.setAccess('unreachable');
    const { work, worked } = working();
    expect(await t.run([member('nextcloud'), member('mariadb'), member('paperless', { worked: false })], work)).toBe('not_worked');
    expect(t.steps).toEqual([
      { level: 'error', code: 'docker_unreachable', itemName: 'nextcloud', data: { access: 'unreachable' }, detail: null },
      { level: 'error', code: 'docker_unreachable', itemName: 'mariadb', data: { access: 'unreachable' }, detail: null },
    ]);
    expect(worked).toEqual([]);
    t.fake.setAccess('ok');
    expect(t.ops('stop')).toEqual([]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('own_unknown: nothing stopped, nothing worked', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    t.fake.setAccess('own_unknown');
    const { work, worked } = working();
    expect(await t.run([member('nextcloud')], work)).toBe('not_worked');
    expect(t.steps).toMatchObject([{ code: 'docker_unreachable', data: { access: 'own_unknown' } }]);
    expect(worked).toEqual([]);
    expect(t.ops('stop')).toEqual([]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('paused: container_paused, nothing stopped', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    t.fake.pause('nextcloud');
    const { work, worked } = working();
    expect(await t.run([member('nextcloud')], work)).toBe('not_worked');
    expect(t.steps).toEqual([{ level: 'warning', code: 'container_paused', itemName: 'nextcloud', data: {}, detail: null }]);
    expect(worked).toEqual([]);
    expect(t.ops('stop')).toEqual([]);
    expect(t.fake.stateOf('nextcloud')).toBe('paused');
    expect(units.list()).toEqual([]);
  });

  it('a gone member: container_gone, the rest goes on', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const { work } = working();
    expect(await t.run([member('nextcloud'), member('weg')], work)).toBe('done');
    expect(t.codes()).toEqual(['weg:container_gone', 'nextcloud:container_stopped', 'nextcloud:container_started', 'nextcloud:container_downtime']);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('killed after the wait says container_killed', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    t.fake.stopTakes('nextcloud', 11_000);
    const { work } = working();
    expect(await t.run([member('nextcloud', { stopWaitSeconds: 10 })], work)).toBe('done');
    expect(t.fake.hardKilled).toEqual(['nextcloud']);
    expect(t.steps[0]).toEqual({ level: 'info', code: 'container_killed', itemName: 'nextcloud', data: { seconds: 10 }, detail: null });
    await expectNothingLeftStopped(t.fake, units);
  });

  it('measures the seconds of a stop within the wait', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    t.fake.stopTakes('nextcloud', 4_400);
    const { work } = working();
    await t.run([member('nextcloud', { stopWaitSeconds: 10 })], work);
    expect(t.steps[0]).toMatchObject({ code: 'container_stopped', data: { seconds: 4 } });
  });

  describe('how long a container was down (Etappe 16)', () => {
    it('container_started tells the seconds of starting and settling, container_downtime those from the stop on', async () => {
      const t = await setUp([{ name: 'nextcloud' }]);
      t.fake.stopTakes('nextcloud', 4_400);
      const { work } = working(() => {
        t.clock.ms += 60_000;
      });
      expect(await t.run([member('nextcloud', { stopWaitSeconds: 10 })], work)).toBe('done');
      expect(t.steps).toEqual([
        { level: 'info', code: 'container_stopped', itemName: 'nextcloud', data: { seconds: 4 }, detail: null },
        { level: 'info', code: 'container_started', itemName: 'nextcloud', data: { healthy: 0, seconds: 10 }, detail: null },
        { level: 'info', code: 'container_downtime', itemName: 'nextcloud', data: { seconds: 74 }, detail: null },
      ]);
    });

    it('counts the wait for „gesund" into both', async () => {
      let polls = 0;
      let fake: FakeDocker | null = null;
      const t = await setUp([{ name: 'nextcloud', healthcheck: true }], {
        sleep: (ms) => {
          if (ms === L.healthPollMs && ++polls === 3) fake!.setHealth('nextcloud', 'healthy');
        },
      });
      fake = t.fake;
      const { work } = working(() => {
        t.fake.setHealth('nextcloud', 'starting');
        t.clock.ms += 20_000;
      });
      expect(await t.run([member('nextcloud')], work)).toBe('done');
      expect(t.steps.slice(1)).toEqual([
        { level: 'info', code: 'container_started', itemName: 'nextcloud', data: { healthy: 1, seconds: 6 }, detail: null },
        { level: 'info', code: 'container_downtime', itemName: 'nextcloud', data: { seconds: 26 }, detail: null },
      ]);
    });

    it('in a group each from its own stop to its own start', async () => {
      const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }]);
      t.fake.stopTakes('nextcloud', 3_000);
      t.fake.stopTakes('mariadb', 5_000);
      const { work } = working();
      expect(await t.run([member('nextcloud'), member('mariadb')], work)).toBe('done');
      expect(t.steps.filter((s) => s.code !== 'container_stopped').map((s) => [s.itemName, s.code, s.data])).toEqual([
        ['mariadb', 'container_started', { healthy: 0, seconds: 10 }], ['mariadb', 'container_downtime', { seconds: 15 }],
        ['nextcloud', 'container_started', { healthy: 0, seconds: 10 }], ['nextcloud', 'container_downtime', { seconds: 28 }],
      ]);
    });

    it('none for a container that was off, nor for one whose start fails', async () => {
      const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb', state: 'exited' }]);
      t.fake.failNext('start', new DockerError('start', 'refused'), 2);
      const { work } = working();
      await t.run([member('nextcloud'), member('mariadb')], work);
      expect(t.codes()).not.toContain('nextcloud:container_downtime');
      expect(t.codes()).not.toContain('mariadb:container_downtime');
      expect(t.codes()).toContain('nextcloud:container_start_failed');
    });
  });

  // „Nichts bleibt gestoppt", je Fehlerpfad (Design 11):

  it('work throws: started', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const { work } = working(() => {
      throw new Error('restic kaputt');
    });
    await expect(t.run([member('nextcloud')], work)).rejects.toThrow('restic kaputt');
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_started', 'nextcloud:container_downtime']);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('work hangs until the silence limit (work rejects with TimeLimitError): started', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    let silence: (err: Error) => void = () => undefined;
    let entered: () => void = () => undefined;
    const inWork = new Promise<void>((resolve) => {
      entered = resolve;
    });
    // restic gives no sign; only its silence limit ends it.
    const { work } = working(() => new Promise<void>((_resolve, reject) => {
      silence = reject;
      entered();
    }));
    let settled = false;
    const running = t.run([member('nextcloud')], work).finally(() => {
      settled = true;
    });
    await inWork;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(t.fake.stateOf('nextcloud')).toBe('exited');
    silence(new TimeLimitError(600_000));
    await expect(running).rejects.toBeInstanceOf(TimeLimitError);
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    await expectNothingLeftStopped(t.fake, units);
  });

  it('work hangs until the cancel: started with waiting; cancelled', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    // A work that only the abort of the run ends.
    const { work } = working((_m, _held, signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('restic beendet')), { once: true });
      setTimeout(() => t.cancel.abort(), 20);
    }));
    expect(await t.run([member('nextcloud')], work)).toBe('cancelled');
    expect(t.sleeps).toEqual([L.startSettleMs]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('the crash list cannot be written for the second member: it is not stopped, the first is started again', async () => {
    const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }]);
    const mariadb = await t.idOf('mariadb');
    const realAdd = units.add.bind(units);
    let adds = 0;
    units.add = (unit) => {
      adds += 1;
      if (adds === 2) throw new Error('database is locked');
      realAdd(unit);
    };
    const { work, worked } = working();
    expect(await t.run([member('nextcloud'), member('mariadb')], work)).toBe('not_worked');
    expect(worked).toEqual([]);
    expect(t.ops('stop').map((c) => c.id)).not.toContain(mariadb);
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'mariadb:container_stop_failed', 'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('cancel during stop: the stop is awaited, then started with waiting; cancelled', async () => {
    let cancel: () => void = () => undefined;
    const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }], { fakeSleep: (ms) => (ms === 3_000 ? cancel() : undefined) });
    cancel = () => t.cancel.abort();
    t.fake.stopTakes('nextcloud', 3_000);
    const { work, worked } = working();
    expect(await t.run([member('nextcloud'), member('mariadb')], work)).toBe('cancelled');
    expect(worked).toEqual([]);
    // The stop was answered and counted; the second member was not stopped any more.
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_started', 'nextcloud:container_downtime']);
    expect(t.ops('stop')).toHaveLength(1);
    expect(t.sleeps).toEqual([L.startSettleMs]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('cancel during work: started with waiting; cancelled', async () => {
    const t = await setUp([{ name: 'nextcloud', healthcheck: true }]);
    const { work } = working((_m, _held, signal) => {
      t.cancel.abort();
      expect(signal.aborted).toBe(true);
      throw new Error('restic wurde beendet');
    });
    expect(await t.run([member('nextcloud')], work)).toBe('cancelled');
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_started', 'nextcloud:container_downtime']);
    expect(t.steps[1]!.data).toEqual({ healthy: 1, seconds: 0 });
    expect(t.phases).toContainEqual(['waiting_healthy', 'nextcloud']);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('cancel while waiting for healthy: the wait ends, the container runs', async () => {
    let cancel: () => void = () => undefined;
    const t = await setUp([{ name: 'nextcloud', healthcheck: true }], { sleep: (ms) => (ms === L.healthPollMs ? cancel() : undefined) });
    cancel = () => t.cancel.abort();
    t.fake.setHealth('nextcloud', 'starting');
    const { work } = working();
    expect(await t.run([member('nextcloud')], work)).toBe('cancelled');
    expect(t.sleeps).toEqual([L.healthPollMs]);
    expect(t.steps[1]).toMatchObject({ code: 'container_started', data: { healthy: 0 } });
    await expectNothingLeftStopped(t.fake, units);
  });

  describe('app stop: one start each, no waiting; interrupted', () => {
    it('during stop', async () => {
      let stopApp: () => void = () => undefined;
      const t = await setUp([{ name: 'nextcloud', healthcheck: true }, { name: 'mariadb', healthcheck: true }], {
        fakeSleep: (ms) => (ms === 2_000 ? stopApp() : undefined),
      });
      stopApp = t.stopApp;
      t.fake.stopTakes('mariadb', 2_000);
      const { work, worked } = working();
      expect(await t.run([member('nextcloud'), member('mariadb')], work)).toBe('interrupted');
      expect(worked).toEqual([]);
      expect(t.ops('start').map((c) => c.id)).toEqual([await t.idOf('mariadb'), await t.idOf('nextcloud')]);
      expect(t.sleeps).toEqual([]);
      expect(t.phases).not.toContainEqual(['waiting_healthy', 'mariadb']);
      await expectNothingLeftStopped(t.fake, units);
    });

    it('during work', async () => {
      const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }]);
      const { work, worked } = working(() => t.stopApp());
      expect(await t.run([member('nextcloud'), member('mariadb')], work)).toBe('interrupted');
      expect(worked).toEqual(['nextcloud']);
      expect(t.ops('start')).toHaveLength(2);
      expect(t.sleeps).toEqual([]);
      expect(t.steps.filter((s) => s.code === 'container_started').map((s) => s.data)).toEqual([
        { healthy: 0, seconds: 0 }, { healthy: 0, seconds: 0 },
      ]);
      await expectNothingLeftStopped(t.fake, units);
    });

    it('during waiting for healthy', async () => {
      let stopApp: () => void = () => undefined;
      const t = await setUp([{ name: 'nextcloud', healthcheck: true }, { name: 'mariadb', healthcheck: true }], {
        sleep: (ms) => (ms === L.healthPollMs ? stopApp() : undefined),
      });
      stopApp = t.stopApp;
      t.fake.setHealth('mariadb', 'starting');
      const { work } = working();
      expect(await t.run([member('nextcloud'), member('mariadb')], work)).toBe('interrupted');
      // mariadb (needed, started first) was waited for until the stop; nextcloud then at once, without waiting.
      expect(t.sleeps).toEqual([L.healthPollMs]);
      expect(t.ops('start')).toHaveLength(2);
      expect(t.phases.filter(([phase]) => phase === 'waiting_healthy')).toEqual([['waiting_healthy', 'mariadb']]);
      await expectNothingLeftStopped(t.fake, units);
    });

    it('a start that fails after the stop of the app stays on the list, without a second try (P10)', async () => {
      const t = await setUp([{ name: 'nextcloud' }]);
      const { work } = working(() => {
        t.stopApp();
        t.fake.failNext('start', new DockerError('start', 'refused', 500, 'nein'));
      });
      expect(await t.run([member('nextcloud')], work)).toBe('interrupted');
      expect(t.ops('start')).toHaveLength(1);
      expect(t.sleeps).toEqual([]);
      expect(t.kicks.count).toBe(0);
      await expectNothingLeftStopped(t.fake, units, { listed: ['nextcloud'] });
    });

    // C1: the stop of the app is read anew at every decision of the start; a refused start then stays on the list.
    it('the stop comes during the first start call: no second try, the entry stays', async () => {
      const t = await setUp([{ name: 'nextcloud' }]);
      const m = member('nextcloud');
      const realStart = t.fake.start.bind(t.fake);
      t.fake.start = async (id, options) => {
        t.stopApp();
        return realStart(id, options);
      };
      t.fake.failNext('start', new DockerError('start', 'refused', 500, 'Docker ist beschäftigt'));
      expect(await t.run([m], working().work)).toBe('interrupted');
      expect(t.ops('start')).toHaveLength(1);
      expect(t.sleeps).toEqual([]);
      expect(t.kicks.count).toBe(0);
      expect(containers.settings(m.itemId)?.startFailedAt).toBeNull();
      await expectNothingLeftStopped(t.fake, units, { listed: ['nextcloud'] });
    });

    it('the stop comes during the retry sleep: the sleep ends at once, the entry stays', async () => {
      let stopApp: () => void = () => undefined;
      const t = await setUp([{ name: 'nextcloud' }], {
        sleep: (ms, signal) => {
          if (ms !== L.startRetryMs) return undefined;
          // A wait that only the signal it was given ends.
          setTimeout(stopApp, 10);
          return new Promise<void>((resolve) => {
            if (signal === undefined) return;
            if (signal.aborted) resolve();
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      });
      stopApp = t.stopApp;
      t.fake.failNext('start', new DockerError('start', 'refused', 500, 'port is already allocated'));
      expect(await t.run([member('nextcloud')], working().work)).toBe('interrupted');
      expect(t.ops('start')).toHaveLength(1);
      expect(t.kicks.count).toBe(0);
      await expectNothingLeftStopped(t.fake, units, { listed: ['nextcloud'] });
    });

    it('the stop comes between the two starts: no second try, the entry stays', async () => {
      let stopApp: () => void = () => undefined;
      const t = await setUp([{ name: 'nextcloud' }], { sleep: (ms) => (ms === L.startRetryMs ? stopApp() : undefined) });
      stopApp = t.stopApp;
      t.fake.failNext('start', new DockerError('start', 'refused', 500, 'port is already allocated'));
      expect(await t.run([member('nextcloud')], working().work)).toBe('interrupted');
      expect(t.ops('start')).toHaveLength(1);
      expect(t.kicks.count).toBe(0);
      await expectNothingLeftStopped(t.fake, units, { listed: ['nextcloud'] });
    });
  });

  it('stop fails for the second member: nothing worked, the first started at once (ED10)', async () => {
    let failNext: () => void = () => undefined;
    const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }], { fakeSleep: (ms) => (ms === 1_000 ? failNext() : undefined) });
    failNext = () => t.fake.failNext('stop', new DockerError('stop', 'refused', 500, 'kein Anhalten'));
    t.fake.stopTakes('nextcloud', 1_000);
    const mariadb = await t.idOf('mariadb');
    // A refused stop is no proof that it keeps running: its entry goes only once it was seen running after its window.
    let windowEnd = 0;
    let removedAt: number | null = null;
    const realStop = t.fake.stop.bind(t.fake);
    t.fake.stop = async (iid, wait, options) => {
      if (iid === mariadb) windowEnd = t.clock.ms + wait * 1000 + L.stopGraceMs;
      return realStop(iid, wait, options);
    };
    const realRemove = units.remove.bind(units);
    units.remove = (kind, unitId) => {
      if (unitId === mariadb) removedAt ??= t.clock.ms;
      realRemove(kind, unitId);
    };
    // A stand-in of the grouping (4c, planGroups) that puts both into one group.
    const fakeGroupsOf = (all: GroupMember[]) => [all];
    const { work, worked } = working();
    const [group] = fakeGroupsOf([member('nextcloud'), member('mariadb')]);
    expect(await t.run(group!, work)).toBe('not_worked');
    expect(worked).toEqual([]);
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'mariadb:container_stop_failed', 'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    expect(t.steps[1]).toMatchObject({ data: { group: 1 }, detail: 'kein Anhalten' });
    expect(t.ops('stop')).toHaveLength(2);
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    await vi.waitFor(() => expect(units.list()).toEqual([]));
    expect(removedAt).toBeGreaterThanOrEqual(windowEnd);
    expect(t.kicks.count).toBe(0);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('a stop Docker refused, still running at the start, off within its stop window: the watcher starts it (P28)', async () => {
    // The watcher's first look waits until the test lets it go.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const t = await setUp([{ name: 'nextcloud' }], {
      sleep: async (ms) => {
        if (ms === L.healthPollMs && first) {
          first = false;
          await gate;
        }
      },
    });
    const id = await t.idOf('nextcloud');
    const windowEnd = t.clock.ms + 10_000 + L.stopGraceMs;
    // Docker's 500 on a stop: it tried to kill it, but saw no exit yet. The container may still exit.
    t.fake.failNext('stop', new DockerError('stop', 'refused', 500, 'cannot stop container: tried to kill container, but did not receive an exit event'));
    expect(await t.run([member('nextcloud', { stopWaitSeconds: 10 })], working().work)).toBe('not_worked');
    expect(t.codes()).toEqual(['nextcloud:container_stop_failed']);
    // The start answered 304; the entry stays, the run holds it.
    expect(units.list().map((u) => u.unitId)).toEqual([id]);
    expect(heldByRun(id)).toBe(true);
    // The container exits late, inside its stop window.
    await t.dockerStops(id);
    expect(t.clock.ms).toBeLessThan(windowEnd);
    release();
    await vi.waitFor(() => expect(units.list()).toEqual([]));
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(t.ops('start')).toHaveLength(2);
    expect(t.kicks.count).toBe(0);
    expect(heldByRun(id)).toBe(false);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('a container still running after its stop: container_stop_failed, started', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    // Docker answers 204, but the state read after it says running.
    const realInspect = t.fake.inspect.bind(t.fake);
    let afterStop = false;
    t.fake.inspect = async (id, signal) => {
      const found = await realInspect(id, signal);
      if (afterStop && found !== null) found.description.state = 'running';
      return found;
    };
    const realStop = t.fake.stop.bind(t.fake);
    t.fake.stop = async (...args) => {
      const answer = await realStop(...args);
      afterStop = true;
      return answer;
    };
    const { work, worked } = working();
    expect(await t.run([member('nextcloud')], work)).toBe('not_worked');
    expect(worked).toEqual([]);
    expect(t.steps).toMatchObject([{ code: 'container_stop_failed', data: { group: 0 } }, { code: 'container_started' }]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('start fails once: started on the second try after START_RETRY_MS', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    t.fake.failNext('start', new DockerError('start', 'refused', 500, 'noch nicht'));
    const { work } = working();
    expect(await t.run([member('nextcloud')], work)).toBe('done');
    expect(t.sleeps).toEqual([L.startRetryMs, L.startSettleMs]);
    expect(t.ops('start')).toHaveLength(2);
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_started', 'nextcloud:container_downtime']);
    // The retry counts into both.
    expect(t.steps.slice(1).map((s) => s.data)).toEqual([
      { healthy: 0, seconds: (L.startRetryMs + L.startSettleMs) / 1000 }, { seconds: (L.startRetryMs + L.startSettleMs) / 1000 },
    ]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('start fails twice (refused): container_start_failed, start_failed_at set, entry removed', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    t.fake.failNext('start', new DockerError('start', 'refused', 500, 'port is already allocated'), 2);
    const m = member('nextcloud');
    const { work } = working();
    expect(await t.run([m], work)).toBe('done');
    expect(t.steps[1]).toEqual({
      level: 'error', code: 'container_start_failed', itemName: 'nextcloud', data: {}, detail: 'port is already allocated',
    });
    expect(containers.settings(m.itemId)?.startFailedAt).toBe(new Date(t.clock.ms).toISOString());
    expect(t.kicks.count).toBe(0);
    await expectNothingLeftStopped(t.fake, units, { off: ['nextcloud'] });
  });

  it('start fails twice (unreachable): entry stays, recovery kicked (P9)', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    t.fake.failNext('start', new DockerError('start', 'unreachable', null, 'ECONNREFUSED'), 2);
    const m = member('nextcloud');
    const { work } = working();
    await t.run([m], work);
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_start_failed']);
    expect(containers.settings(m.itemId)?.startFailedAt).not.toBeNull();
    expect(t.kicks.count).toBe(1);
    // The pass the kick starts may take it: the run no longer holds it.
    expect(heldByRun(units.list()[0]!.unitId)).toBe(false);
    await expectNothingLeftStopped(t.fake, units, { listed: ['nextcloud'] });
  });

  it('a later successful start clears start_failed_at', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const m = member('nextcloud');
    containers.markStartFailed(m.itemId, '2026-12-01T10:00:00.000Z');
    await t.run([m], working().work);
    expect(containers.settings(m.itemId)?.startFailedAt).toBeNull();
  });

  it('a container seen running clears start_failed_at, also when nothing is stopped (I2)', async () => {
    // The owner started it himself after the app could not.
    const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb', state: 'exited' }]);
    const nextcloud = member('nextcloud');
    const mariadb = member('mariadb');
    containers.markStartFailed(nextcloud.itemId, '2026-12-01T10:00:00.000Z');
    containers.markStartFailed(mariadb.itemId, '2026-12-01T10:00:00.000Z');
    const work: GroupWork = { check: async () => false, work: async () => undefined };
    expect(await t.run([nextcloud, mariadb], work)).toBe('not_worked');
    expect(t.ops('stop')).toEqual([]);
    expect(containers.settings(nextcloud.itemId)?.startFailedAt).toBeNull();
    // One that is off keeps it.
    expect(containers.settings(mariadb.itemId)?.startFailedAt).toBe('2026-12-01T10:00:00.000Z');
  });

  it('container removed during work: container_gone_before_start, entry removed', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const { work } = working(() => t.fake.remove('nextcloud'));
    expect(await t.run([member('nextcloud')], work)).toBe('done');
    expect(t.steps[1]).toEqual({ level: 'error', code: 'container_gone_before_start', itemName: 'nextcloud', data: {}, detail: null });
    await expectNothingLeftStopped(t.fake, units);
  });

  it('container renamed during work: started by its id', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const id = await t.idOf('nextcloud');
    const { work } = working(() => t.fake.rename('nextcloud', 'nextcloud-neu'));
    expect(await t.run([member('nextcloud')], work)).toBe('done');
    expect(t.ops('start').map((c) => c.id)).toEqual([id]);
    expect(t.fake.stateOf('nextcloud-neu')).toBe('running');
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_started', 'nextcloud:container_downtime']);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('container recreated during work: the new one started, container_recreated', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const old = await t.idOf('nextcloud');
    const { work } = working(() => t.fake.recreate('nextcloud'));
    expect(await t.run([member('nextcloud')], work)).toBe('done');
    const fresh = await t.idOf('nextcloud');
    expect(fresh).not.toBe(old);
    expect(t.ops('start').map((c) => c.id)).toEqual([old, fresh]);
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'nextcloud:container_recreated', 'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('container started from outside during work: startedMeanwhile names it; not stopped again', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    let meanwhile: string[] = [];
    const { work } = working(async (_m, held) => {
      expect(await held.startedMeanwhile()).toEqual([]);
      t.fake.startOutside('nextcloud');
      meanwhile = await held.startedMeanwhile();
    });
    expect(await t.run([member('nextcloud')], work)).toBe('done');
    expect(meanwhile).toEqual(['nextcloud']);
    expect(t.ops('stop')).toHaveLength(1);
    // The caller was told and writes the step of ED33 itself: the 304 at the start is no second one. The entry is gone.
    expect(t.codes()).toEqual(['nextcloud:container_stopped']);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('container started from outside and the caller never asked: the 304 at its start is told once', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const { work } = working(async () => {
      t.fake.startOutside('nextcloud');
    });
    expect(await t.run([member('nextcloud')], work)).toBe('done');
    expect(t.ops('stop')).toHaveLength(1);
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_started_meanwhile']);
    expect(t.steps[1]!.level).toBe('warning');
    await expectNothingLeftStopped(t.fake, units);
  });

  it('docker stops answering mid-way: entry stays, recovery kicked', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const { work } = working(() => t.fake.setAccess('unreachable'));
    await t.run([member('nextcloud')], work);
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_start_failed']);
    expect(t.kicks.count).toBe(1);
    t.fake.setAccess('ok');
    await expectNothingLeftStopped(t.fake, units, { listed: ['nextcloud'] });
  });

  it('the database throws on removing the entry: started anyway, entry stays', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    units.remove = () => {
      throw new Error('database is not open');
    };
    const { work } = working();
    expect(await t.run([member('nextcloud')], work)).toBe('done');
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_started', 'nextcloud:container_downtime']);
    expect(t.logs.some((line) => line.includes('nicht aus der Absturzliste entfernt'))).toBe(true);
    await expectNothingLeftStopped(t.fake, units, { listed: ['nextcloud'] });
  });

  it('a step that cannot be written does not keep the container from starting', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    t.record.step = () => {
      throw new Error('Run run-1 is finished');
    };
    expect(await t.run([member('nextcloud')], working().work)).toBe('done');
    await expectNothingLeftStopped(t.fake, units);
  });

  it('late stop: the container runs at the end', async () => {
    // The stop takes longer than its limit; the stand-in ends the container all the same (Docker stops it anyway).
    const t = await setUp([{ name: 'nextcloud' }]);
    t.fake.stopTakes('nextcloud', 10 * 1000 + L.stopGraceMs + 1);
    const { work, worked } = working();
    expect(await t.run([member('nextcloud', { stopWaitSeconds: 10 })], work)).toBe('not_worked');
    expect(worked).toEqual([]);
    expect(t.codes()).toEqual(['nextcloud:container_stop_failed', 'nextcloud:container_started']);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('late stop after the call gave up: the watcher starts it once it is off (P28)', async () => {
    // The watcher's first look waits until the test lets it go.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const t = await setUp([{ name: 'nextcloud' }], {
      sleep: async (ms) => {
        if (ms === L.healthPollMs && first) {
          first = false;
          await gate;
        }
      },
    });
    const id = await t.idOf('nextcloud');
    // Docker does not answer the stop within its limit; the container still runs when the group starts.
    t.fake.failNext('stop', 'hang');
    const { work } = working();
    expect(await t.run([member('nextcloud')], work)).toBe('not_worked');
    expect(t.codes()).toEqual(['nextcloud:container_stop_failed']);
    // Docker may still stop it: the entry stays, and the run holds it (no pass over the list takes it).
    expect(units.list().map((u) => u.unitId)).toEqual([id]);
    expect(heldByRun(id)).toBe(true);
    // Docker finishes the stop only now.
    await t.dockerStops(id);
    expect(t.fake.stateOf('nextcloud')).toBe('exited');
    release();
    await vi.waitFor(() => expect(units.list()).toEqual([]));
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(heldByRun(id)).toBe(false);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('Docker hangs for the whole watch, then finishes the stop late: the entry stays, a later pass starts it (P28)', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const id = await t.idOf('nextcloud');
    // From the start on (304), Docker answers no inspect any more: each one runs out of time.
    let hangs = false;
    const realInspect = t.fake.inspect.bind(t.fake);
    t.fake.inspect = async (iid, signal) => {
      if (!hangs) return realInspect(iid, signal);
      t.clock.ms += L.requestMs;
      throw new DockerError('inspect', 'timed_out');
    };
    const realStart = t.fake.start.bind(t.fake);
    t.fake.start = async (iid, options) => {
      const answer = await realStart(iid, options);
      hangs = true;
      return answer;
    };
    t.fake.failNext('stop', 'hang');
    expect(await t.run([member('nextcloud')], working().work)).toBe('not_worked');
    await vi.waitFor(() => expect(t.kicks.count).toBe(1));
    expect(units.list().map((u) => u.unitId)).toEqual([id]);
    expect(heldByRun(id)).toBe(false);
    // Docker is back; the stop it accepted long ago is finished only now.
    hangs = false;
    await t.dockerStops(id);
    const runs = new RunStore(db);
    const deps = { engine: t.fake, stoppedUnits: units, containers, runs, events: new RunEvents(), log: () => undefined };
    expect(await recoverStopped(deps, new AbortController().signal)).toBe('done');
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(units.list()).toEqual([]);
  });

  it('a stop without an answer: the entry goes only after Docker answers „running" after the stop window (P28)', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const began = t.clock.ms;
    const windowEnd = began + 10_000 + L.stopGraceMs;
    // The stop request is lost at once (connection reset): Docker may still be stopping it.
    t.fake.failNext('stop', new DockerError('stop', 'unreachable', null, 'ECONNRESET'));
    let watching = false;
    let answeredRunning = false;
    let removed: { at: number; afterRunning: boolean } | null = null;
    const realStart = t.fake.start.bind(t.fake);
    t.fake.start = async (iid, options) => {
      const answer = await realStart(iid, options);
      watching = true;
      return answer;
    };
    const realInspect = t.fake.inspect.bind(t.fake);
    t.fake.inspect = async (iid, signal) => {
      if (watching && t.clock.ms < windowEnd + 10_000) throw new DockerError('inspect', 'timed_out');
      const found = await realInspect(iid, signal);
      if (watching) answeredRunning = found?.description.state === 'running';
      return found;
    };
    const realRemove = units.remove.bind(units);
    units.remove = (kind, unitId) => {
      removed ??= { at: t.clock.ms, afterRunning: answeredRunning };
      realRemove(kind, unitId);
    };
    expect(await t.run([member('nextcloud', { stopWaitSeconds: 10 })], working().work)).toBe('not_worked');
    await vi.waitFor(() => expect(units.list()).toEqual([]));
    expect(removed).toMatchObject({ afterRunning: true });
    expect(removed!.at).toBeGreaterThanOrEqual(windowEnd);
    expect(t.ops('start')).toHaveLength(1);
    expect(t.kicks.count).toBe(0);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('a stop that ran into its limit, running at the next looks, Docker\'s stop gets through seconds later: the watcher starts it (P28)', async () => {
    // Docker gets the stop through only at the watcher's third look, 6 s after the call gave up.
    let polls = 0;
    let stopLate: () => Promise<void> = async () => undefined;
    const t = await setUp([{ name: 'nextcloud' }], {
      sleep: async (ms) => {
        if (ms === L.healthPollMs && ++polls === 3) await stopLate();
      },
    });
    const id = await t.idOf('nextcloud');
    stopLate = () => t.dockerStops(id);
    let watching = false;
    const seen: (string | null)[] = [];
    const realStart = t.fake.start.bind(t.fake);
    t.fake.start = async (iid, options) => {
      const answer = await realStart(iid, options);
      watching = true;
      return answer;
    };
    const realInspect = t.fake.inspect.bind(t.fake);
    t.fake.inspect = async (iid, signal) => {
      const found = await realInspect(iid, signal);
      if (watching) seen.push(found?.description.state ?? null);
      return found;
    };
    // The stop call runs into its limit (wait + DOCKER_STOP_GRACE_MS) and gives up; the container still runs.
    t.fake.failNext('stop', 'hang');
    expect(await t.run([member('nextcloud', { stopWaitSeconds: 10 })], working().work)).toBe('not_worked');
    await vi.waitFor(() => expect(units.list()).toEqual([]));
    expect(seen.slice(0, 3)).toEqual(['running', 'running', 'exited']);
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(t.ops('start')).toHaveLength(2);
    expect(t.kicks.count).toBe(0);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('the watcher of an earlier run neither starts the container during a later run nor takes its entry (I1)', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const t = await setUp([{ name: 'nextcloud' }], {
      sleep: async (ms) => {
        if (ms === L.healthPollMs && first) {
          first = false;
          await gate;
        }
      },
    });
    const id = await t.idOf('nextcloud');
    const m = member('nextcloud');
    t.fake.failNext('stop', 'hang');
    // Run 1: the stop gets no answer, the container still runs; its watcher waits at its first look.
    expect(await t.run([m], working().work, 'run-1')).toBe('not_worked');
    // Docker finishes run 1's stop late.
    await t.dockerStops(id);
    let during: unknown = null;
    const { work } = working(async () => {
      // Now the watcher of run 1 looks, while run 2 backs the container up.
      release();
      await vi.waitFor(() => expect(t.logs.some((line) => line.includes('gehört jetzt einem anderen Lauf'))).toBe(true));
      during = { state: t.fake.stateOf('nextcloud'), entries: units.list().map((u) => [u.unitId, u.runId]) };
    });
    expect(await t.run([m], work, 'run-2')).toBe('done');
    expect(during).toEqual({ state: 'exited', entries: [[id, 'run-2']] });
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(units.list()).toEqual([]);
    expect(heldByRun(id)).toBe(false);
  });

  it('a pass over the crash list and a run that takes the container meanwhile do not cross (I2)', async () => {
    const t = await setUp([{ name: 'nextcloud', state: 'exited' }]);
    const id = await t.idOf('nextcloud');
    const m = member('nextcloud');
    units.add({ kind: 'container', unitId: id, name: 'nextcloud', itemId: m.itemId, runId: 'old-run', purpose: 'backup' });
    const runs = new RunStore(db);
    let recoveryDone: Promise<unknown> = Promise.resolve();
    let runDone: Promise<string> = Promise.resolve('none');
    let during: unknown = null;
    const { work } = working(async () => {
      await recoveryDone;
      during = { state: t.fake.stateOf('nextcloud'), entries: units.list().map((u) => u.runId) };
    });
    // Between the pass's look at the container and its start, a run takes the container.
    let trigger = true;
    const realInspect = t.fake.inspect.bind(t.fake);
    t.fake.inspect = async (iid, signal) => {
      if (trigger) {
        trigger = false;
        runDone = t.run([m], work, 'run-2');
        await Promise.race([until(() => heldByRun(id)), new Promise((resolve) => setTimeout(resolve, 30))]);
      }
      return realInspect(iid, signal);
    };
    recoveryDone = recoverStopped(
      { engine: t.fake, stoppedUnits: units, containers, runs, events: new RunEvents(), log: () => undefined }, new AbortController().signal,
    );
    await recoveryDone;
    expect(await runDone).toBe('done');
    expect(during).toEqual({ state: 'exited', entries: ['run-2'] });
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(units.list()).toEqual([]);
  });

  it('an entry whose id Docker still has is not taken over by name or entry (I3)', async () => {
    // „nextcloud" was renamed while it was stopped; a new, off „nextcloud" of the same entry took its name.
    const t = await setUp([{ name: 'nextcloud-alt', state: 'exited' }, { name: 'nextcloud', state: 'exited' }]);
    const old = await t.idOf('nextcloud-alt');
    const m = member('nextcloud');
    units.add({ kind: 'container', unitId: old, name: 'nextcloud', itemId: m.itemId, runId: 'old-run', purpose: 'backup' });
    expect(await t.run([m], working().work)).toBe('done');
    expect(t.codes()).toEqual(['nextcloud:container_was_off']);
    expect(t.ops('start')).toEqual([]);
    expect(units.list()).toMatchObject([{ unitId: old, runId: 'old-run' }]);
    const runs = new RunStore(db);
    await recoverStopped({ engine: t.fake, stoppedUnits: units, containers, runs, events: new RunEvents(), log: () => undefined }, new AbortController().signal);
    expect(t.fake.stateOf('nextcloud-alt')).toBe('running');
    expect(t.fake.stateOf('nextcloud')).toBe('exited');
    expect(units.list()).toEqual([]);
  });

  it('a container recreated with other values: Docker\'s text is redacted with the values of the new one (I4)', async () => {
    const other = 'ub-test-geheim-2';
    const t = await setUp([{ name: 'nextcloud', env: [`UB_GEHEIM=${SECRET}`] }, { name: 'nextcloud-neu', state: 'exited', env: [`UB_GEHEIM=${other}`] }]);
    const fresh = await t.idOf('nextcloud-neu');
    const realStart = t.fake.start.bind(t.fake);
    t.fake.start = async (iid, options) => {
      if (iid === fresh) throw new DockerError('start', 'refused', 500, `invalid value ${other}`);
      return realStart(iid, options);
    };
    // During the backup the container is replaced by one of the same name with another value.
    const { work } = working(() => {
      t.fake.remove('nextcloud');
      t.fake.rename('nextcloud-neu', 'nextcloud');
    });
    await t.run([member('nextcloud')], work);
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_recreated', 'nextcloud:container_start_failed']);
    expect(t.steps[2]!.detail).toBe('invalid value ***');
    expect(JSON.stringify([t.steps, t.logs])).not.toContain(other);
    await expectNothingLeftStopped(t.fake, units, { off: ['nextcloud'] });
  });

  it('a recreated container whose description cannot be read: the step carries no text of Docker (I4)', async () => {
    const other = 'ub-test-geheim-2';
    const t = await setUp([{ name: 'nextcloud' }, { name: 'nextcloud-neu', state: 'exited', env: [`UB_GEHEIM=${other}`] }]);
    const fresh = await t.idOf('nextcloud-neu');
    const realInspect = t.fake.inspect.bind(t.fake);
    t.fake.inspect = async (iid, signal) => {
      if (iid === fresh) throw new DockerError('inspect', 'refused', 500);
      return realInspect(iid, signal);
    };
    const realStart = t.fake.start.bind(t.fake);
    t.fake.start = async (iid, options) => {
      if (iid === fresh) throw new DockerError('start', 'refused', 500, `invalid value ${other}`);
      return realStart(iid, options);
    };
    const { work } = working(() => {
      t.fake.remove('nextcloud');
      t.fake.rename('nextcloud-neu', 'nextcloud');
    });
    await t.run([member('nextcloud')], work);
    expect(t.steps[2]).toMatchObject({ code: 'container_start_failed', detail: null });
  });

  it('the wait for „gesund" ends after HEALTH_WAIT_MS of time, also with slow answers (M1)', async () => {
    const t = await setUp([{ name: 'nextcloud', healthcheck: true }]);
    t.fake.setHealth('nextcloud', 'starting');
    let started = false;
    let looks = 0;
    const realStart = t.fake.start.bind(t.fake);
    t.fake.start = async (iid, options) => {
      started = true;
      return realStart(iid, options);
    };
    const realInspect = t.fake.inspect.bind(t.fake);
    t.fake.inspect = async (iid, signal) => {
      if (started) {
        looks += 1;
        t.clock.ms += 50_000;
      }
      return realInspect(iid, signal);
    };
    expect(await t.run([member('nextcloud')], working().work)).toBe('done');
    // Etappe 16: it runs again, so the log tells how long it was down, also without „gesund".
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_not_healthy', 'nextcloud:container_downtime']);
    expect(looks).toBe(3);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('the wait for „gesund" ends also when the clock does not move: by the number of looks', async () => {
    const t = await setUp([{ name: 'nextcloud', healthcheck: true }]);
    t.fake.setHealth('nextcloud', 'starting');
    // A clock that stands still (or was set back): without a second limit the wait would never end.
    const fixed = t.clock.ms;
    t.deps.now = () => new Date(fixed);
    t.deps.sleep = async () => undefined;
    expect(await t.run([member('nextcloud')], working().work)).toBe('done');
    // Etappe 16: it runs again, so the log tells how long it was down, also without „gesund".
    expect(t.codes()).toEqual(['nextcloud:container_stopped', 'nextcloud:container_not_healthy', 'nextcloud:container_downtime']);
    expect(t.ops('inspect').length).toBeLessThanOrEqual(2 * Math.ceil(L.healthWaitMs / L.healthPollMs) + 15);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('a container on the crash list that is off counts as was running and is started', async () => {
    const t = await setUp([{ name: 'nextcloud', state: 'exited' }]);
    const id = await t.idOf('nextcloud');
    const m = member('nextcloud');
    units.add({ kind: 'container', unitId: id, name: 'nextcloud', itemId: m.itemId, runId: 'old-run', purpose: 'backup' });
    const { work, worked } = working();
    expect(await t.run([m], work)).toBe('done');
    expect(worked).toEqual(['nextcloud']);
    expect(t.ops('stop')).toEqual([]);
    expect(t.codes()).toEqual(['nextcloud:container_started']);
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(units.list()).toEqual([]);
  });

  it('an off container on the crash list is started even when nothing is worked', async () => {
    const t = await setUp([{ name: 'nextcloud', state: 'exited' }]);
    const id = await t.idOf('nextcloud');
    const m = member('nextcloud');
    units.add({ kind: 'container', unitId: 'f'.repeat(64), name: 'nextcloud', itemId: m.itemId, runId: 'old-run', purpose: 'backup' });
    const refuse: GroupWork = { check: async () => false, work: async () => undefined };
    expect(await t.run([m], refuse)).toBe('not_worked');
    expect(t.ops('start').map((c) => c.id)).toEqual([id]);
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    // The old entry (another id, the same entry) goes with the new one.
    expect(units.list()).toEqual([]);
  });

  it('a pass over the crash list during the work leaves the held container alone', async () => {
    const t = await setUp([{ name: 'nextcloud' }]);
    const runs = new RunStore(db);
    let during: string | undefined;
    const { work } = working(async () => {
      await recoverStopped({ engine: t.fake, stoppedUnits: units, containers, runs, events: new RunEvents(), log: () => undefined }, new AbortController().signal);
      during = t.fake.stateOf('nextcloud');
    });
    expect(await t.run([member('nextcloud')], work)).toBe('done');
    expect(during).toBe('exited');
    expect(runs.list(10)).toEqual([]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('unhealthy ends the wait at once (P11); no answer within the wait: container_not_healthy', async () => {
    const t = await setUp([{ name: 'nextcloud', healthcheck: true }, { name: 'mariadb', healthcheck: true }]);
    t.fake.setHealth('nextcloud', 'unhealthy');
    t.fake.setHealth('mariadb', 'starting');
    const { work } = working();
    expect(await t.run([member('nextcloud'), member('mariadb')], work)).toBe('done');
    expect(t.steps.filter((s) => s.level === 'warning')).toEqual([
      { level: 'warning', code: 'container_not_healthy', itemName: 'mariadb', data: {}, detail: null },
      { level: 'warning', code: 'container_not_healthy', itemName: 'nextcloud', data: {}, detail: null },
    ]);
    expect(t.sleeps).toEqual(Array(Math.ceil(L.healthWaitMs / L.healthPollMs)).fill(L.healthPollMs));
    await expectNothingLeftStopped(t.fake, units);
  });

  it('a member that is only stopped with the group is stopped and started, not worked (4c)', async () => {
    const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }]);
    const { work, worked } = working();
    expect(await t.run([member('nextcloud'), member('mariadb', { worked: false, needsStop: false })], work)).toBe('done');
    expect(worked).toEqual(['nextcloud']);
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'mariadb:container_stopped', 'mariadb:container_started', 'mariadb:container_downtime',
      'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('no secret in steps, details or log lines', async () => {
    const t = await setUp([{ name: 'nextcloud', env: [`UB_GEHEIM=${SECRET}`, 'KURZ=abc'] }]);
    t.fake.failNext('start', new DockerError('start', 'refused', 500, `error: invalid value ${SECRET} in config`), 2);
    const { work } = working();
    await t.run([member('nextcloud')], work);
    expect(t.steps[1]).toMatchObject({ code: 'container_start_failed', detail: 'error: invalid value *** in config' });
    const everything = JSON.stringify([t.steps, t.logs, t.phases, db.prepare('select * from stopped_units').all(), db.prepare('select * from containers').all()]);
    expect(everything).not.toContain(SECRET);
  });
});

// 4c: groups of several members (Design 3 steps 1 to 7, ED10, ED11, ED16, ED18, P35 to P38, P59). Each failure path
// checks „Nichts bleibt gestoppt" and the order of the calls: stopped the dependents first, started the needed first.
describe('runGroup with groups (4c)', () => {
  it('design example: stop Nextcloud, Paperless, MariaDB; start in exactly the reverse order MariaDB, Paperless, Nextcloud', async () => {
    // Nextcloud and Paperless start after MariaDB is „gesund"; between them the exact reverse of the stop (P34).
    let fake: FakeDocker | undefined;
    const startsAtSleep: [number, string[]][] = [];
    const t = await setUp([{ name: 'nextcloud' }, { name: 'paperless' }, { name: 'mariadb', healthcheck: true }], {
      sleep: async (ms) => {
        startsAtSleep.push([ms, await callOrder(fake!, 'start')]);
        if (ms === L.healthPollMs) fake!.setHealth('mariadb', 'healthy');
      },
    });
    fake = t.fake;
    t.fake.setHealth('mariadb', 'starting');
    const { work, worked } = working();
    expect(await t.run(plannedGroup(DESIGN, ['nextcloud', 'paperless']), work)).toBe('done');
    expect(worked).toEqual(['nextcloud', 'paperless']);
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'paperless', 'mariadb']);
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb', 'paperless', 'nextcloud']);
    // Each start only after the wait of the one before: MariaDB until „gesund", the others START_SETTLE_MS.
    expect(startsAtSleep).toEqual([
      [L.healthPollMs, ['mariadb']],
      [L.startSettleMs, ['mariadb', 'paperless']],
      [L.startSettleMs, ['mariadb', 'paperless', 'nextcloud']],
    ]);
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'paperless:container_stopped', 'mariadb:container_stopped',
      'mariadb:container_started', 'mariadb:container_downtime', 'paperless:container_started', 'paperless:container_downtime',
      'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    expect(t.steps.find((s) => s.itemName === 'mariadb' && s.code === 'container_started')!.data).toEqual({ healthy: 1, seconds: 2 });
    await expectNothingLeftStopped(t.fake, units);
  });

  it('an off needed member is stopped after and started before, not backed up', async () => {
    const t = await setUp(DESIGN_CONTAINERS);
    const members = plannedGroup(DESIGN, ['nextcloud']);
    expect(members.map((m) => [m.name, m.worked])).toEqual([['nextcloud', true], ['paperless', false], ['mariadb', false]]);
    const checked: string[] = [];
    const { work, worked } = working();
    const check = work.check;
    work.check = async (m, signal) => {
      checked.push(m.name);
      return check(m, signal);
    };
    expect(await t.run(members, work)).toBe('done');
    expect(checked).toEqual(['nextcloud']);
    expect(worked).toEqual(['nextcloud']);
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'paperless', 'mariadb']);
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb', 'paperless', 'nextcloud']);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('a paused member refuses the whole group before any stop', async () => {
    const t = await setUp([{ name: 'nextcloud' }, { name: 'paperless' }, { name: 'mariadb', state: 'paused' }]);
    const checked: string[] = [];
    const { work, worked } = working();
    work.check = async (m) => {
      checked.push(m.name);
      return true;
    };
    expect(await t.run(plannedGroup(DESIGN, ['nextcloud', 'paperless']), work)).toBe('not_worked');
    expect(t.steps).toEqual([
      { level: 'warning', code: 'container_paused', itemName: 'mariadb', data: {}, detail: null },
      { level: 'warning', code: 'container_group_refused', itemName: 'nextcloud', data: { cause: 'paused', by: 'mariadb' }, detail: null },
      { level: 'warning', code: 'container_group_refused', itemName: 'paperless', data: { cause: 'paused', by: 'mariadb' }, detail: null },
    ]);
    expect(checked).toEqual([]);
    expect(worked).toEqual([]);
    expect(t.ops('stop')).toEqual([]);
    expect(t.ops('start')).toEqual([]);
    expect(t.fake.stateOf('mariadb')).toBe('paused');
    await expectNothingLeftStopped(t.fake, units);
  });

  it('the own container in a group refuses it', async () => {
    const t = await setUp([{ name: 'nextcloud' }, { name: 'paperless' }]);
    const { work, worked } = working();
    // runGroup trusts its caller's group; „braucht" never names this app, but should a group hold it, nothing stops.
    const members = [member('nextcloud'), member('paperless'), member(OWN, { worked: false })];
    expect(await t.run(members, work)).toBe('not_worked');
    expect(t.steps).toEqual([
      { level: 'error', code: 'container_group_refused', itemName: 'nextcloud', data: { cause: 'own', by: OWN }, detail: null },
      { level: 'error', code: 'container_group_refused', itemName: 'paperless', data: { cause: 'own', by: OWN }, detail: null },
    ]);
    expect(t.logs.some((line) => line.includes(`${OWN} ist diese App`))).toBe(true);
    expect(worked).toEqual([]);
    expect(t.ops('stop')).toEqual([]);
    expect(t.ops('start')).toEqual([]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('a missing path takes only that member out; the others are backed up with the group stopped', async () => {
    const t = await setUp(DESIGN_CONTAINERS);
    const worked: string[] = [];
    const work: GroupWork = {
      check: async (m) => {
        if (m.name !== 'paperless') return true;
        // The caller's check (runner.ts) writes the step of the missing path.
        t.record.step('error', 'container_path_missing', 'paperless', { path: '/mnt/user/appdata/paperless', group: 1 });
        return false;
      },
      work: async (m) => void worked.push(m.name),
    };
    expect(await t.run(plannedGroup(DESIGN, ['nextcloud', 'paperless']), work)).toBe('done');
    expect(worked).toEqual(['nextcloud']);
    // Paperless is not backed up, but stopped with its group (P35, P36).
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'paperless', 'mariadb']);
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb', 'paperless', 'nextcloud']);
    expect(t.codes()).toEqual([
      'paperless:container_path_missing',
      'nextcloud:container_stopped', 'paperless:container_stopped', 'mariadb:container_stopped',
      'mariadb:container_started', 'mariadb:container_downtime', 'paperless:container_started', 'paperless:container_downtime',
      'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('no member has a ticked path: nothing stops', async () => {
    const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }]);
    const worked: string[] = [];
    // ED16: the check finds no ticked path for either of them.
    const work: GroupWork = {
      check: async (m) => {
        m.needsStop = false;
        return true;
      },
      work: async (m) => void worked.push(m.name),
    };
    expect(await t.run(plannedGroup({ nextcloud: ['mariadb'] }, ['nextcloud', 'mariadb']), work)).toBe('done');
    expect(worked).toEqual(['nextcloud', 'mariadb']);
    expect(t.steps).toEqual([]);
    expect(t.ops('stop')).toEqual([]);
    expect(t.ops('start')).toEqual([]);
    await expectNothingLeftStopped(t.fake, units);

    // Also a running member that is not backed up stays running when no backed-up member needs the stop (P36).
    const alone = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }]);
    worked.length = 0;
    expect(await alone.run(plannedGroup({ nextcloud: ['mariadb'] }, ['nextcloud']), work)).toBe('done');
    expect(worked).toEqual(['nextcloud']);
    expect(alone.steps).toEqual([]);
    expect(alone.ops('stop')).toEqual([]);
    expect(alone.ops('start')).toEqual([]);
    await expectNothingLeftStopped(alone.fake, units);
  });

  it('a member without path in a group that stops is stopped', async () => {
    const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }]);
    const worked: string[] = [];
    // P36: MariaDB has no ticked path; Nextcloud has one, so the whole group stops.
    const work: GroupWork = {
      check: async (m) => {
        m.needsStop = m.name === 'nextcloud';
        return true;
      },
      work: async (m) => void worked.push(m.name),
    };
    expect(await t.run(plannedGroup({ nextcloud: ['mariadb'] }, ['nextcloud', 'mariadb']), work)).toBe('done');
    expect(worked).toEqual(['nextcloud', 'mariadb']);
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'mariadb']);
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb', 'nextcloud']);
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'mariadb:container_stopped', 'mariadb:container_started', 'mariadb:container_downtime',
      'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    await expectNothingLeftStopped(t.fake, units);
  });

  /** Nextcloud off with a ticked path; MariaDB running, its `worked` and ticked path as given. */
  async function offWithRunningNeighbour(mariadb: { worked: boolean; path: boolean }) {
    const t = await setUp([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb' }]);
    const worked: string[] = [];
    let during: string[] = [];
    const work: GroupWork = {
      check: async (m) => {
        m.needsStop = m.name === 'nextcloud' || mariadb.path;
        return true;
      },
      work: async (m) => {
        worked.push(m.name);
        during = units.list().map((u) => u.name);
      },
    };
    const end = await t.run(plannedGroup({ nextcloud: ['mariadb'] }, mariadb.worked ? ['nextcloud', 'mariadb'] : ['nextcloud']), work);
    return { t, end, worked, during };
  }

  it('an off member with a ticked path does not stop its running neighbour', async () => {
    const { t, end, worked, during } = await offWithRunningNeighbour({ worked: false, path: false });
    expect(end).toBe('done');
    expect(worked).toEqual(['nextcloud']);
    expect(t.ops('stop')).toEqual([]);
    expect(t.ops('start')).toEqual([]);
    expect(during).toEqual([]);
    // Nextcloud's files are at rest; MariaDB gets no step and no crash entry.
    expect(t.steps).toEqual([{ level: 'info', code: 'container_was_off', itemName: 'nextcloud', data: {}, detail: null }]);
    expect(t.fake.stateOf('mariadb')).toBe('running');
    expect(t.fake.stateOf('nextcloud')).toBe('exited');
    await expectNothingLeftStopped(t.fake, units);
  });

  it('an off member beside a running backed-up member with a ticked path: the group stops for the running one', async () => {
    const { t, end, worked, during } = await offWithRunningNeighbour({ worked: true, path: true });
    expect(end).toBe('done');
    expect(worked).toEqual(['nextcloud', 'mariadb']);
    expect(during).toEqual(['mariadb']);
    expect(await callOrder(t.fake, 'stop')).toEqual(['mariadb']);
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb']);
    expect(t.codes()).toEqual([
      'nextcloud:container_was_off', 'mariadb:container_stopped', 'mariadb:container_started', 'mariadb:container_downtime',
    ]);
    expect(t.fake.stateOf('nextcloud')).toBe('exited');
    await expectNothingLeftStopped(t.fake, units);
  });

  it('an off member beside a running backed-up member without a ticked path: nothing stops', async () => {
    const { t, end, worked, during } = await offWithRunningNeighbour({ worked: true, path: false });
    expect(end).toBe('done');
    expect(worked).toEqual(['nextcloud', 'mariadb']);
    expect(during).toEqual([]);
    expect(t.ops('stop')).toEqual([]);
    expect(t.ops('start')).toEqual([]);
    expect(t.codes()).toEqual(['nextcloud:container_was_off']);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('the stop of the second member fails: the first is started at once', async () => {
    const t = await setUp(DESIGN_CONTAINERS);
    const paperless = await t.idOf('paperless');
    const realStop = t.fake.stop.bind(t.fake);
    t.fake.stop = async (id, wait, options) => {
      if (id === paperless) t.fake.failNext('stop', new DockerError('stop', 'refused', 500, 'kein Anhalten'));
      return realStop(id, wait, options);
    };
    const { work, worked } = working();
    expect(await t.run(plannedGroup(DESIGN, ['nextcloud', 'paperless']), work)).toBe('not_worked');
    expect(worked).toEqual([]);
    // ED10: MariaDB is never stopped; Nextcloud starts at once. Paperless (Docker may still stop it) answers „running".
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'paperless']);
    expect(await callOrder(t.fake, 'start')).toEqual(['paperless', 'nextcloud']);
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'paperless:container_stop_failed', 'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    expect(t.steps[1]).toMatchObject({ level: 'error', data: { group: 1 }, detail: 'kein Anhalten' });
    // Its entry goes only once the watcher saw it running after its stop window (P28).
    await vi.waitFor(() => expect(units.list()).toEqual([]));
    await expectNothingLeftStopped(t.fake, units);
  });

  it('the needed member fails to start twice: the dependents still start', async () => {
    const t = await setUp(DESIGN_CONTAINERS);
    const members = plannedGroup(DESIGN, ['nextcloud', 'paperless']);
    const { work } = working();
    // The first start of the group is MariaDB's: it fails, and so does its second try.
    t.fake.failNext('start', new DockerError('start', 'refused', 500, 'port is already allocated'), 2);
    expect(await t.run(members, work)).toBe('done');
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'paperless', 'mariadb']);
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb', 'mariadb', 'paperless', 'nextcloud']);
    expect(t.sleeps).toEqual([L.startRetryMs, L.startSettleMs, L.startSettleMs]);
    // A start that fails tells no time down (Etappe 16).
    expect(t.codes().slice(3)).toEqual([
      'mariadb:container_start_failed', 'paperless:container_started', 'paperless:container_downtime',
      'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    // P37: start_failed_at only at the needed one.
    const failedAt = (name: string) => containers.settings(members.find((m) => m.name === name)!.itemId)?.startFailedAt;
    expect(failedAt('mariadb')).not.toBeNull();
    expect(failedAt('nextcloud')).toBeNull();
    expect(failedAt('paperless')).toBeNull();
    await expectNothingLeftStopped(t.fake, units, { off: ['mariadb'] });
  });

  it('cancel during the stop of the second member: both run at the end, in order', async () => {
    let cancel: () => void = () => undefined;
    const t = await setUp(DESIGN_CONTAINERS, { fakeSleep: (ms) => (ms === 3_000 ? cancel() : undefined) });
    cancel = () => t.cancel.abort();
    t.fake.stopTakes('paperless', 3_000);
    const { work, worked } = working();
    expect(await t.run(plannedGroup(DESIGN, ['nextcloud', 'paperless']), work)).toBe('cancelled');
    expect(worked).toEqual([]);
    // The stop of Paperless was awaited; MariaDB was not stopped any more.
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'paperless']);
    expect(await callOrder(t.fake, 'start')).toEqual(['paperless', 'nextcloud']);
    expect(t.sleeps).toEqual([L.startSettleMs, L.startSettleMs]);
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'paperless:container_stopped', 'paperless:container_started', 'paperless:container_downtime',
      'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('app stop during the backup: one start each, needed first, no waits', async () => {
    const t = await setUp([{ name: 'nextcloud' }, { name: 'paperless' }, { name: 'mariadb', healthcheck: true }]);
    t.fake.setHealth('mariadb', 'starting');
    const { work, worked } = working(() => t.stopApp());
    expect(await t.run(plannedGroup(DESIGN, ['nextcloud', 'paperless']), work)).toBe('interrupted');
    expect(worked).toEqual(['nextcloud']);
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'paperless', 'mariadb']);
    // P10: one start each, the needed first, no wait for „gesund" or START_SETTLE_MS.
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb', 'paperless', 'nextcloud']);
    expect(t.sleeps).toEqual([]);
    expect(t.phases.filter(([phase]) => phase === 'waiting_healthy')).toEqual([]);
    expect(t.steps.filter((s) => s.code === 'container_started').map((s) => [s.itemName, s.data])).toEqual([
      ['mariadb', { healthy: 0, seconds: 0 }], ['paperless', { healthy: 0, seconds: 0 }], ['nextcloud', { healthy: 0, seconds: 0 }],
    ]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('a member gone before the run: the group runs without it', async () => {
    // MariaDB (needed, not backed up) is gone from Docker.
    const t = await setUp([{ name: 'nextcloud' }, { name: 'paperless' }]);
    const { work, worked } = working();
    expect(await t.run(plannedGroup(DESIGN, ['nextcloud', 'paperless']), work)).toBe('done');
    expect(worked).toEqual(['nextcloud', 'paperless']);
    expect(t.logs.some((line) => line.includes('mariadb gibt es nicht mehr'))).toBe(true);
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'paperless']);
    expect(await callOrder(t.fake, 'start')).toEqual(['paperless', 'nextcloud']);
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'paperless:container_stopped', 'paperless:container_started', 'paperless:container_downtime',
      'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    await expectNothingLeftStopped(t.fake, units);
  });

  it('a member started from outside meanwhile: container_started_meanwhile, not stopped again', async () => {
    const t = await setUp(DESIGN_CONTAINERS);
    let meanwhile: string[] = [];
    const { work, worked } = working(async (m, held) => {
      if (m.name !== 'nextcloud') return;
      t.fake.startOutside('mariadb');
      meanwhile = await held.startedMeanwhile();
    });
    expect(await t.run(plannedGroup(DESIGN, ['nextcloud', 'paperless']), work)).toBe('done');
    expect(worked).toEqual(['nextcloud', 'paperless']);
    expect(meanwhile).toEqual(['mariadb']);
    // ED33: not stopped again; its start answers „running" and is not told twice (the caller was told).
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'paperless', 'mariadb']);
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb', 'paperless', 'nextcloud']);
    // Started from outside: no time down is told for it (Etappe 16).
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'paperless:container_stopped', 'mariadb:container_stopped',
      'paperless:container_started', 'paperless:container_downtime', 'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    await expectNothingLeftStopped(t.fake, units);

    // The caller never asked: the „running" at its start is told once, as container_started_meanwhile.
    const quiet = await setUp(DESIGN_CONTAINERS);
    const { work: work2 } = working((m) => (m.name === 'nextcloud' ? quiet.fake.startOutside('mariadb') : undefined));
    expect(await quiet.run(plannedGroup(DESIGN, ['nextcloud', 'paperless']), work2)).toBe('done');
    expect(await callOrder(quiet.fake, 'stop')).toEqual(['nextcloud', 'paperless', 'mariadb']);
    expect(await callOrder(quiet.fake, 'start')).toEqual(['mariadb', 'paperless', 'nextcloud']);
    expect(quiet.steps.filter((s) => s.code === 'container_started_meanwhile')).toEqual([
      { level: 'warning', code: 'container_started_meanwhile', itemName: 'mariadb', data: {}, detail: null },
    ]);
    await expectNothingLeftStopped(quiet.fake, units);
  });

  it('keepOff: those ids leave the crash list unstarted, the others start', async () => {
    const t = await setUp(DESIGN_CONTAINERS);
    const members = plannedGroup(DESIGN, ['nextcloud']);
    const nextcloud = members.find((m) => m.name === 'nextcloud')!.itemId;
    let during: string[] = [];
    const { work } = working((_m, held) => {
      during = units.list().map((u) => u.name);
      // An id that is no member is passed over.
      held.keepOff([nextcloud, 'kein-mitglied']);
    });
    expect(await t.run(members, work)).toBe('done');
    expect(during.sort()).toEqual(['mariadb', 'nextcloud', 'paperless']);
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'paperless', 'mariadb']);
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb', 'paperless']);
    // No step for Nextcloud at the start: the caller writes whole_restore_left_off.
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'paperless:container_stopped', 'mariadb:container_stopped',
      'mariadb:container_started', 'mariadb:container_downtime', 'paperless:container_started', 'paperless:container_downtime',
    ]);
    expect(t.fake.stateOf('nextcloud')).toBe('exited');
    expect(t.kicks.count).toBe(0);
    // P59, the one wanted exception: off, and not on the crash list (no start of the app starts it).
    await expectNothingLeftStopped(t.fake, units, { off: ['nextcloud'] });
  });

  it('the watcher of a late stop works per member in a group', async () => {
    // The watcher's first look waits until the test lets it go.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const t = await setUp([{ name: 'nextcloud' }, { name: 'mariadb' }], {
      sleep: async (ms) => {
        if (ms === L.healthPollMs && first) {
          first = false;
          await gate;
        }
      },
    });
    const nextcloud = await t.idOf('nextcloud');
    const mariadb = await t.idOf('mariadb');
    // Docker does not answer the stop of MariaDB within its limit; it still runs when the group starts.
    const realStop = t.fake.stop.bind(t.fake);
    t.fake.stop = async (id, wait, options) => {
      if (id === mariadb) t.fake.failNext('stop', 'hang');
      return realStop(id, wait, options);
    };
    const { work, worked } = working();
    expect(await t.run(plannedGroup({ nextcloud: ['mariadb'] }, ['nextcloud', 'mariadb']), work)).toBe('not_worked');
    expect(worked).toEqual([]);
    expect(t.codes()).toEqual([
      'nextcloud:container_stopped', 'mariadb:container_stop_failed', 'nextcloud:container_started', 'nextcloud:container_downtime',
    ]);
    expect(await callOrder(t.fake, 'stop')).toEqual(['nextcloud', 'mariadb']);
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb', 'nextcloud']);
    // Nextcloud is started and free; MariaDB's entry stays, held by its watcher.
    expect(units.list().map((u) => u.unitId)).toEqual([mariadb]);
    expect(heldByRun(mariadb)).toBe(true);
    expect(heldByRun(nextcloud)).toBe(false);
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    // Docker finishes the stop of MariaDB only now; the watcher starts it.
    t.fake.stop = realStop;
    await t.dockerStops(mariadb);
    release();
    await vi.waitFor(() => expect(units.list()).toEqual([]));
    expect(await callOrder(t.fake, 'start')).toEqual(['mariadb', 'nextcloud', 'mariadb']);
    expect(heldByRun(mariadb)).toBe(false);
    expect(t.kicks.count).toBe(0);
    await expectNothingLeftStopped(t.fake, units);
  });
});
