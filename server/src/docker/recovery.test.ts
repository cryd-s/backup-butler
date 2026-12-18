import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOCKER_LIMITS, STOP_WAIT_MAX_S } from '../limits.ts';
import { RunEvents } from '../runs/events.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { RunStore } from '../store/runs.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { FakeDocker, type FakeContainerInit } from './fake.ts';
import { recoverStopped, startRecovery, type RecoveryDeps } from './recovery.ts';
import { DockerError } from './types.ts';

const SECRET = 'ub-test-geheim-1';
const L = DOCKER_LIMITS;

let tmp: string;
let db: DatabaseSync;
let units: StoppedUnitStore;
let containers: ContainerStore;
let runs: RunStore;
/** The clock of the pass and of the crash list; it moves only when a test moves it. */
let clockMs = 0;

beforeEach(() => {
  clockMs = Date.parse('2026-12-03T10:00:00.000Z');
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-recovery-'));
  db = openDatabase(tmp);
  units = new StoppedUnitStore(db, () => new Date(clockMs));
  containers = new ContainerStore(db);
  runs = new RunStore(db);
});
afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function setUp(inits: FakeContainerInit[], options: { sleep?: (ms: number) => Promise<void>; fakeSleep?: (ms: number) => Promise<void> } = {}) {
  const fake = new FakeDocker({ containers: inits, ownName: 'unraid-backup', ...(options.fakeSleep ? { sleep: options.fakeSleep } : {}) });
  const logs: string[] = [];
  const sleeps: number[] = [];
  const events = new RunEvents();
  const changed: string[] = [];
  events.on((event) => {
    if (event.type === 'changed') changed.push(event.what);
  });
  const deps: RecoveryDeps = {
    engine: fake, stoppedUnits: units, containers, runs, events,
    sleep: async (ms) => {
      sleeps.push(ms);
      await options.sleep?.(ms);
    },
    log: (line) => void logs.push(line),
    now: () => new Date(clockMs),
  };
  /** An entry as a run writes it before the stop. */
  const listed = async (name: string, id?: string) => {
    const itemId = containers.ensureItem(name).id;
    const unitId = id ?? (await fake.list()).find((c) => c.name === name)!.id;
    units.add({ kind: 'container', unitId, name, itemId, runId: 'r-alt', purpose: 'backup' });
    return itemId;
  };
  return { fake, deps, logs, sleeps, changed, listed };
}

describe('recoverStopped', () => {
  it('a running container right after its stop: the entry stays until its stop window is over (C1)', async () => {
    const t = setUp([{ name: 'stur' }]);
    const itemId = await t.listed('stur');
    containers.setStopWait(itemId, 10);
    const id = (await t.fake.list())[0]!.id;
    // The window: 2 × (10 s + DOCKER_STOP_GRACE_MS) from the stop.
    const windowMs = 2 * (10_000 + L.stopGraceMs);
    // The app came back while Docker still waits for the container to stop: it runs, and that proves nothing yet.
    clockMs += 5_000;
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('waiting');
    clockMs += 10_000;
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('waiting');
    expect(units.list().map((u) => u.unitId)).toEqual([id]);
    expect(t.fake.calls.filter((c) => c.op === 'start')).toEqual([]);
    expect(runs.list(10)).toEqual([]);
    // One line when it first decides to wait, none at the next look (Minor 8).
    expect(t.logs).toHaveLength(1);
    // Docker finishes the stop it accepted: off at the next pass, started with the step of the restart.
    await t.fake.stop(id, 0, { secrets: [], timeoutMs: 1 });
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(t.fake.stateOf('stur')).toBe('running');
    expect(units.list()).toEqual([]);
    expect(runs.get(runs.list(10)[0]!.id)!.steps.map((s) => s.code)).toEqual(['container_restarted_after_crash']);
    // A new entry whose container runs after its whole window: it goes silently (no run), start_failed_at cleared (I2).
    await t.listed('stur');
    containers.markStartFailed(itemId, '2026-12-01T10:00:00.000Z');
    clockMs += windowMs;
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(units.list()).toEqual([]);
    expect(runs.list(10)).toHaveLength(1);
    expect(t.fake.calls.filter((c) => c.op === 'start')).toHaveLength(1);
    expect(containers.settings(itemId)?.startFailedAt).toBeNull();
  });

  it('a stop time in the future (clock set back): the window counts from the first look of this process', async () => {
    const t = setUp([{ name: 'stur' }]);
    const itemId = await t.listed('stur');
    containers.setStopWait(itemId, 10);
    const windowMs = 2 * (10_000 + L.stopGraceMs);
    clockMs -= 3_600_000;
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('waiting');
    clockMs += windowMs - 1;
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('waiting');
    clockMs += 1;
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(units.list()).toEqual([]);
  });

  it('without the stop wait of its item the window is the longest wait (STOP_WAIT_MAX_S)', async () => {
    const t = setUp([{ name: 'stur' }]);
    const id = (await t.fake.list())[0]!.id;
    units.add({ kind: 'container', unitId: id, name: 'stur', itemId: null, runId: 'r-alt', purpose: 'backup' });
    clockMs += 2 * (STOP_WAIT_MAX_S * 1000 + L.stopGraceMs) - 1;
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('waiting');
    clockMs += 1;
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(units.list()).toEqual([]);
  });

  it('Docker refuses the look at a container: the entry stays and the next pass is planned (Minor 1)', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }]);
    await t.listed('nextcloud');
    t.fake.failNext('inspect', new DockerError('inspect', 'refused', 500, 'nein'));
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('waiting');
    expect(units.list()).toHaveLength(1);
  });

  it('an off container: started, a run recovery with container_restarted_after_crash', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb', state: 'exited' }]);
    const nextcloud = await t.listed('nextcloud');
    await t.listed('mariadb');
    containers.markStartFailed(nextcloud, '2026-12-01T10:00:00.000Z');
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(t.fake.stateOf('mariadb')).toBe('running');
    expect(units.list()).toEqual([]);
    expect(containers.settings(nextcloud)?.startFailedAt).toBeNull();
    // Stopped dependents first, started the other way round; START_SETTLE_MS between two starts, none after the last.
    expect(t.fake.calls.filter((c) => c.op === 'start').map((c) => c.id)).toEqual([
      (await t.fake.list()).find((c) => c.name === 'mariadb')!.id, (await t.fake.list()).find((c) => c.name === 'nextcloud')!.id,
    ]);
    expect(t.sleeps).toEqual([L.startSettleMs]);
    const [run] = runs.list(10);
    expect(run).toMatchObject({
      kind: 'recovery', trigger: 'resume', scope: { kind: 'area', area: 'docker' }, result: 'warning', areas: ['docker'], itemCount: 2,
    });
    expect(runs.get(run!.id)!.steps.map((s) => [s.itemName, s.level, s.code])).toEqual([
      ['mariadb', 'warning', 'container_restarted_after_crash'], ['nextcloud', 'warning', 'container_restarted_after_crash'],
    ]);
    expect(t.changed).toEqual(expect.arrayContaining(['runs', 'overview']));
  });

  it('a gone container: its entry goes, no run', async () => {
    const t = setUp([]);
    await t.listed('nextcloud', 'a'.repeat(64));
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(units.list()).toEqual([]);
    expect(runs.list(10)).toEqual([]);
  });

  it('the start fails: container_start_failed, start_failed_at, the entry goes; no secret in the detail', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited', env: [`UB_GEHEIM=${SECRET}`] }]);
    const itemId = await t.listed('nextcloud');
    t.fake.failNext('start', new DockerError('start', 'refused', 500, `bad value ${SECRET}`));
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(units.list()).toEqual([]);
    expect(containers.settings(itemId)?.startFailedAt).toBe('2026-12-03T10:00:00.000Z');
    const [run] = runs.list(10);
    expect(run).toMatchObject({ kind: 'recovery', result: 'error' });
    expect(runs.get(run!.id)!.steps).toMatchObject([
      { itemName: 'nextcloud', level: 'error', code: 'container_start_failed', detail: 'bad value ***' },
    ]);
    expect(JSON.stringify([runs.get(run!.id), t.logs])).not.toContain(SECRET);
  });

  it('Docker does not answer: the entries stay, no run', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }]);
    await t.listed('nextcloud');
    t.fake.setAccess('unreachable');
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('docker_unreachable');
    expect(units.list()).toHaveLength(1);
    expect(runs.list(10)).toEqual([]);
  });

  it('Docker stops answering in the middle: the rest stays', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb', state: 'exited' }]);
    await t.listed('nextcloud');
    await t.listed('mariadb');
    t.fake.failNext('start', new DockerError('start', 'timed_out'));
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('docker_unreachable');
    expect(units.list().map((u) => u.name)).toEqual(['nextcloud', 'mariadb']);
  });

  it('the crash list cannot be read: not done, the rhythm tries again (M8)', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }]);
    units.list = () => {
      throw new Error('database is locked');
    };
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('docker_unreachable');
  });

  it('id gone, name there: the container by its name', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }]);
    await t.listed('nextcloud', 'b'.repeat(64));
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(units.list()).toEqual([]);
    expect(runs.list(10)).toHaveLength(1);
  });
});

describe('recoverStopped: the needed first (P39)', () => {
  /** The ids of the containers Docker was asked to start, as names. */
  const startedNames = async (fake: FakeDocker) => {
    const byId = new Map((await fake.list()).map((c) => [c.id, c.name]));
    return fake.calls.filter((c) => c.op === 'start').map((c) => byId.get(c.id));
  };

  it('after a crash MariaDB starts before Nextcloud though Nextcloud was stopped last', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb', state: 'exited' }]);
    // MariaDB is the older entry: by age alone (and by the time of stopping) Nextcloud would come first.
    containers.ensureItem('mariadb');
    containers.ensureItem('nextcloud');
    containers.setNeedsByName('nextcloud', ['mariadb']);
    await t.listed('mariadb');
    clockMs += 1_000;
    await t.listed('nextcloud');
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(await startedNames(t.fake)).toEqual(['mariadb', 'nextcloud']);
    expect(t.sleeps).toEqual([L.startSettleMs]);
    expect(units.list()).toEqual([]);
    expect(runs.get(runs.list(10)[0]!.id)!.steps.map((s) => [s.itemName, s.code])).toEqual([
      ['mariadb', 'container_restarted_after_crash'], ['nextcloud', 'container_restarted_after_crash'],
    ]);
  });

  it('a needed one reached through a container not on the list still starts first', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb', state: 'exited' }, { name: 'redis' }]);
    containers.ensureItem('mariadb');
    containers.ensureItem('redis');
    containers.ensureItem('nextcloud');
    containers.setNeedsByName('nextcloud', ['redis']);
    containers.setNeedsByName('redis', ['mariadb']);
    await t.listed('mariadb');
    clockMs += 1_000;
    await t.listed('nextcloud');
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(await startedNames(t.fake)).toEqual(['mariadb', 'nextcloud']);
  });

  it('without needs, neededBy and ranks in its deps: the reverse order of stopping, as before', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb', state: 'exited' }]);
    containers.ensureItem('mariadb');
    containers.ensureItem('nextcloud');
    containers.setNeedsByName('nextcloud', ['mariadb']);
    await t.listed('mariadb');
    clockMs += 1_000;
    await t.listed('nextcloud');
    const deps: RecoveryDeps = {
      ...t.deps,
      containers: { markStartFailed: (id, at) => containers.markStartFailed(id, at), settings: (id) => containers.settings(id) },
    };
    expect(await recoverStopped(deps, new AbortController().signal)).toBe('done');
    expect(await startedNames(t.fake)).toEqual(['nextcloud', 'mariadb']);
  });

  it('the needs cannot be read: one log line, the reverse order of stopping, every entry started', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb', state: 'exited' }]);
    containers.ensureItem('mariadb');
    containers.ensureItem('nextcloud');
    containers.setNeedsByName('nextcloud', ['mariadb']);
    await t.listed('mariadb');
    clockMs += 1_000;
    await t.listed('nextcloud');
    containers.needs = () => {
      throw new Error('database is locked');
    };
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(await startedNames(t.fake)).toEqual(['nextcloud', 'mariadb']);
    expect(t.logs.filter((line) => line.includes('braucht'))).toHaveLength(1);
    expect(units.list()).toEqual([]);
  });

  it('a needed one that fails to start does not hold back the others', async () => {
    const t = setUp([
      { name: 'nextcloud', state: 'exited' }, { name: 'mariadb', state: 'exited', env: [`UB_GEHEIM=${SECRET}`] },
    ]);
    const mariadb = containers.ensureItem('mariadb').id;
    containers.ensureItem('nextcloud');
    containers.setNeedsByName('nextcloud', ['mariadb']);
    await t.listed('mariadb');
    clockMs += 1_000;
    await t.listed('nextcloud');
    t.fake.failNext('start', new DockerError('start', 'refused', 500, `bad value ${SECRET}`));
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    // MariaDB was asked first and said no; Nextcloud starts all the same (P37).
    expect(await startedNames(t.fake)).toEqual(['mariadb', 'nextcloud']);
    expect(t.fake.stateOf('mariadb')).toBe('exited');
    expect(t.fake.stateOf('nextcloud')).toBe('running');
    expect(units.list()).toEqual([]);
    expect(containers.settings(mariadb)?.startFailedAt).toBe(new Date(clockMs).toISOString());
    const [run] = runs.list(10);
    expect(run).toMatchObject({ kind: 'recovery', result: 'error', itemCount: 2 });
    expect(runs.get(run!.id)!.steps.map((s) => [s.itemName, s.level, s.code])).toEqual([
      ['mariadb', 'error', 'container_start_failed'], ['nextcloud', 'warning', 'container_restarted_after_crash'],
    ]);
    expect(JSON.stringify([runs.get(run!.id), t.logs])).not.toContain(SECRET);
  });

  it('entries without row come last', async () => {
    const t = setUp([
      { name: 'ohne-eins', state: 'exited' }, { name: 'nextcloud', state: 'exited' }, { name: 'weg', state: 'exited' },
      { name: 'mariadb', state: 'exited' }, { name: 'ohne-zwei', state: 'exited' },
    ]);
    containers.ensureItem('mariadb');
    containers.ensureItem('nextcloud');
    containers.setNeedsByName('nextcloud', ['mariadb']);
    const idOf = async (name: string) => (await t.fake.list()).find((c) => c.name === name)!.id;
    const withoutRow = async (name: string) => {
      units.add({ kind: 'container', unitId: await idOf(name), name, itemId: null, runId: 'r-alt', purpose: 'backup' });
    };
    // Stopped in this order; „weg" had an entry in items that was removed after the stop.
    await withoutRow('ohne-eins');
    clockMs += 1_000;
    await t.listed('nextcloud');
    clockMs += 1_000;
    const weg = await t.listed('weg');
    clockMs += 1_000;
    await t.listed('mariadb');
    clockMs += 1_000;
    await withoutRow('ohne-zwei');
    new ItemStore(db).remove(weg);
    expect(units.list().find((u) => u.name === 'weg')?.itemId).toBe(weg);
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    // With a row in the order of the needs; then the rest in the reverse order of stopping, the removed one among them.
    expect(await startedNames(t.fake)).toEqual(['mariadb', 'nextcloud', 'ohne-zwei', 'weg', 'ohne-eins']);
    expect(t.sleeps).toEqual([L.startSettleMs, L.startSettleMs, L.startSettleMs, L.startSettleMs]);
    expect(units.list()).toEqual([]);
  });

  it('the rule of 2 × (wait + grace) still holds per entry', async () => {
    // MariaDB and Redis still run (Docker may still stop them), Nextcloud is off.
    const t = setUp([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb' }, { name: 'redis' }]);
    const mariadb = containers.ensureItem('mariadb').id;
    const redis = containers.ensureItem('redis').id;
    const nextcloud = containers.ensureItem('nextcloud').id;
    containers.setNeedsByName('nextcloud', ['mariadb', 'redis']);
    containers.setStopWait(mariadb, 10);
    containers.setStopWait(redis, 30);
    containers.setStopWait(nextcloud, 60);
    await t.listed('mariadb');
    await t.listed('redis');
    await t.listed('nextcloud');
    // In their windows the needed ones hold back nothing: Nextcloud, off, starts at once (P37), the pass waits.
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('waiting');
    expect(await startedNames(t.fake)).toEqual(['nextcloud']);
    expect(units.list().map((u) => u.name).sort()).toEqual(['mariadb', 'redis']);
    // Each by its own wait: 2 × (10 s + grace) for MariaDB, 2 × (30 s + grace) for Redis.
    clockMs += 2 * (10_000 + L.stopGraceMs) - 1;
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('waiting');
    expect(units.list().map((u) => u.name).sort()).toEqual(['mariadb', 'redis']);
    clockMs += 1;
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('waiting');
    expect(units.list().map((u) => u.name)).toEqual(['redis']);
    clockMs += 2 * (30_000 + L.stopGraceMs) - 2 * (10_000 + L.stopGraceMs);
    expect(await recoverStopped(t.deps, new AbortController().signal)).toBe('done');
    expect(units.list()).toEqual([]);
    // Seen running after their windows: no start, no further step.
    expect(await startedNames(t.fake)).toEqual(['nextcloud']);
    expect(runs.list(10)).toHaveLength(1);
    expect(t.logs.some((line) => line.includes('Docker antwortet nicht'))).toBe(false);
  });
});

describe('startRecovery', () => {
  it('Docker gone: entries stay, one log line, after RECOVERY_RETRY_MS a second pass finds Docker and starts', async () => {
    let fake: FakeDocker | null = null;
    let retries = 0;
    const t = setUp([{ name: 'nextcloud', state: 'exited' }], {
      sleep: async (ms) => {
        if (ms !== L.recoveryRetryMs) return;
        retries += 1;
        // Docker answers again only from the third pass on.
        if (retries === 2) fake?.setAccess('ok');
      },
    });
    fake = t.fake;
    await t.listed('nextcloud');
    t.fake.setAccess('unreachable');
    const handle = startRecovery(t.deps);
    await handle.ready;
    await vi.waitFor(() => expect(t.fake.stateOf('nextcloud')).toBe('running'));
    handle.stop();
    expect(units.list()).toEqual([]);
    expect(retries).toBe(2);
    expect(t.logs).toHaveLength(1);
    expect(runs.list(10)).toMatchObject([{ kind: 'recovery', result: 'warning' }]);
  });

  it('ready resolves after RECOVERY_START_MS, also when Docker hangs', async () => {
    // The stand-in's own wait never ends: its list hangs until the stop aborts it.
    const t = setUp([{ name: 'nextcloud', state: 'exited' }], { fakeSleep: () => new Promise<void>(() => undefined) });
    await t.listed('nextcloud');
    t.fake.failNext('list', 'hang');
    const handle = startRecovery(t.deps);
    await handle.ready;
    expect(t.sleeps).toEqual([L.recoveryStartMs]);
    expect(units.list()).toHaveLength(1);
    handle.stop();
    await vi.waitFor(() => expect(t.fake.calls.filter((c) => c.op === 'list')).toHaveLength(2));
    expect(units.list()).toHaveLength(1);
  });

  it('an entry in its stop window: the next pass after RECOVERY_RETRY_MS, without „Docker antwortet nicht" (C1)', async () => {
    let retries = 0;
    const t = setUp([{ name: 'stur' }], {
      sleep: async (ms) => {
        if (ms !== L.recoveryRetryMs) return;
        retries += 1;
        clockMs += ms;
      },
    });
    const itemId = await t.listed('stur');
    containers.setStopWait(itemId, 10);
    const handle = startRecovery(t.deps);
    await handle.ready;
    await vi.waitFor(() => expect(units.list()).toEqual([]));
    handle.stop();
    // 2 × (10 s + 60 s) = 140 s: the pass after three waits of 60 s is the first after the window.
    expect(retries).toBe(3);
    expect(t.logs.some((line) => line.includes('Docker antwortet nicht'))).toBe(false);
    expect(t.fake.calls.filter((c) => c.op === 'start')).toEqual([]);
  });

  it('kick() starts a pass when it waits; stop() ends it', async () => {
    const t = setUp([{ name: 'nextcloud', state: 'exited' }]);
    const handle = startRecovery(t.deps);
    await handle.ready;
    // Nothing on the list yet: the first pass did nothing and waits for a kick.
    await t.listed('nextcloud');
    handle.kick();
    await vi.waitFor(() => expect(t.fake.stateOf('nextcloud')).toBe('running'));
    expect(units.list()).toEqual([]);
    handle.stop();
  });
});
