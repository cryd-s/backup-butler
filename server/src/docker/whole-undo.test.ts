import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOCKER_LIMITS, LIMITS } from '../limits.ts';
import { RunEvents } from '../runs/events.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { FakeDocker, type FakeContainerInit } from './fake.ts';
import { runGroup, type HoldRecord } from './group-run.ts';
import { membersOf, planGroups } from './groups.ts';
import { startRecovery } from './recovery.ts';
import { DockerError } from './types.ts';
import { REAL_DISK, WHOLE_JOURNAL_KEY, type WholeDisk, type WholeJournal } from './whole-restore.ts';
import { journalHold, undoWholeAtStart, type WholeUndoDeps } from './whole-undo.ts';

// The way back of an unfinished whole restore at the start of the app (P51, I3, M6 of the rulings): around the core's
// undoInterruptedWhole, what Docker does and what leaves the crash list. The disk is real (a temp folder), Docker the
// stand-in.

let tmp: string;
let db: DatabaseSync;
let settings: SettingsStore;
let containers: ContainerStore;
let items: ItemStore;
let units: StoppedUnitStore;
let runs: RunStore;
let events: RunEvents;
let lines: string[];
let appdata: string;
let nc: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-whole-undo-')));
  db = openDatabase(path.join(tmp, 'config'));
  settings = new SettingsStore(db);
  containers = new ContainerStore(db);
  items = new ItemStore(db);
  units = new StoppedUnitStore(db);
  runs = new RunStore(db);
  events = new RunEvents();
  lines = [];
  appdata = path.join(tmp, 'mnt', 'user', 'appdata');
  nc = path.join(appdata, 'nextcloud');
  fs.mkdirSync(appdata, { recursive: true });
});
afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const ASIDE_SUFFIX = '.alt-2026-12-03-0300';

/** The world after a crash in phase aside: nextcloud's folder lies under its aside name, the journal says so. */
function crashedInAside(itemId: string): string {
  const aside = `${nc}${ASIDE_SUFFIX}`;
  fs.mkdirSync(aside);
  fs.writeFileSync(path.join(aside, 'alt.txt'), 'die alten Daten');
  const row = containers.addSetAside({ itemId, path: aside, originalPath: nc });
  journal({ runId: 'lauf-alt', itemId, name: 'nextcloud', noCopy: false, entries: [{ original: nc, type: 'dir', aside, setAsideId: row, phase: 'aside' }] });
  return aside;
}

/** After a crash in phase deleted (noCopy): the old data counts as gone, the half-restored folder lies at the place. */
function crashedInDeleted(itemId: string): void {
  fs.mkdirSync(nc);
  fs.writeFileSync(path.join(nc, 'halb.txt'), 'halb');
  journal({ runId: 'lauf-alt', itemId, name: 'nextcloud', noCopy: true, entries: [{ original: nc, type: 'dir', aside: `${nc}${ASIDE_SUFFIX}`, setAsideId: null, phase: 'deleted' }] });
}

function journal(value: WholeJournal): void {
  settings.set(WHOLE_JOURNAL_KEY, JSON.stringify(value));
}

function world(inits: FakeContainerInit[], over: Partial<WholeUndoDeps> = {}) {
  const fake = new FakeDocker({ containers: inits, ownName: 'unraid-backup', stoppedUnits: units });
  const deps: WholeUndoDeps = {
    settings, containers, items, stoppedUnits: units, runs, events,
    group: {
      engine: fake, stoppedUnits: units, containers, dataRoot: path.join(tmp, 'mnt'), metaRoot: path.join(tmp, 'shm'),
      templatesDir: path.join(tmp, 'templates'), checkTmpfs: false, sleep: async () => undefined, log: (line) => void lines.push(line),
    },
    dataRoot: path.join(tmp, 'mnt'), marked: () => [path.join(tmp, 'config')], templatesDir: path.join(tmp, 'templates'), limits: LIMITS,
    log: (line) => void lines.push(line),
    ...over,
  };
  /** An entry as the crashed run wrote it before its stop. */
  const listed = async (name: string) => {
    const itemId = containers.ensureItem(name).id;
    const unitId = (await fake.list()).find((c) => c.name === name)!.id;
    units.add({ kind: 'container', unitId, name, itemId, runId: 'lauf-alt', purpose: 'restore' });
    return itemId;
  };
  return { fake, deps, listed };
}

/** The steps of the one run of the kind recovery, as code and data. */
function recoverySteps(): { code: string; data: Record<string, unknown> }[] {
  const recovery = runs.list(10).filter((run) => run.kind === 'recovery');
  expect(recovery).toHaveLength(1);
  return runs.get(recovery[0]!.id)!.steps.map((step) => ({ code: step.code, data: step.data }));
}

describe('undoWholeAtStart', () => {
  it('no journal: nothing, no run', async () => {
    const { deps } = world([{ name: 'nextcloud' }]);
    expect(await undoWholeAtStart(deps)).toBe('none');
    expect(runs.list(10)).toEqual([]);
  });

  it('the container off on the crash list: renamed back directly, nothing started, the journal closed', async () => {
    const { fake, deps, listed } = world([{ name: 'nextcloud', state: 'exited' }]);
    const itemId = await listed('nextcloud');
    crashedInAside(itemId);
    expect(await undoWholeAtStart(deps)).toBe('done');
    expect(fs.readFileSync(path.join(nc, 'alt.txt'), 'utf8')).toBe('die alten Daten');
    expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
    // Nothing started or stopped here: the pass over the crash list starts it afterwards.
    expect(fake.calls.filter((call) => call.op === 'start' || call.op === 'stop')).toEqual([]);
    expect(units.list().map((unit) => unit.name)).toEqual(['nextcloud']);
    expect(recoverySteps().map((step) => step.code)).toEqual(['whole_restore_undone']);
  });

  it('the container RUNNING: it is stopped before anything is renamed, and started again afterwards', async () => {
    const order: string[] = [];
    const disk: WholeDisk = {
      ...REAL_DISK,
      rename: async (from, to) => {
        order.push(`rename (nextcloud ${fake.stateOf('nextcloud')})`);
        await fsp.rename(from, to);
      },
    };
    const { fake, deps } = world([{ name: 'nextcloud' }, { name: 'mariadb' }], { disk });
    const itemId = containers.ensureItem('nextcloud').id;
    containers.setNeedsByName('nextcloud', ['mariadb']);
    crashedInAside(itemId);
    expect(await undoWholeAtStart(deps)).toBe('done');
    expect(order).toEqual(['rename (nextcloud exited)']);
    expect(fs.readFileSync(path.join(nc, 'alt.txt'), 'utf8')).toBe('die alten Daten');
    // Its group was stopped with it (the dependents first) and started again (the needed first).
    const names = new Map((await fake.list()).map((c) => [c.id, c.name]));
    expect(fake.calls.filter((call) => call.op === 'stop').map((call) => names.get(call.id))).toEqual(['nextcloud', 'mariadb']);
    expect(fake.calls.filter((call) => call.op === 'start').map((call) => names.get(call.id))).toEqual(['mariadb', 'nextcloud']);
    expect(fake.stateOf('nextcloud')).toBe('running');
    expect(fake.stateOf('mariadb')).toBe('running');
    expect(units.list()).toEqual([]);
    expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
  });

  it('the container RUNNING and the way back loses data: stopped first, then kept off with what needs it', async () => {
    const { fake, deps } = world([{ name: 'nextcloud' }, { name: 'mariadb' }, { name: 'app2' }]);
    const itemId = containers.ensureItem('nextcloud').id;
    containers.setNeedsByName('nextcloud', ['mariadb']);
    containers.setNeedsByName('app2', ['nextcloud']);
    crashedInDeleted(itemId);
    expect(await undoWholeAtStart(deps)).toBe('done');
    expect(fake.stateOf('nextcloud')).toBe('exited');
    expect(fake.stateOf('app2')).toBe('exited');
    expect(fake.stateOf('mariadb')).toBe('running');
    expect(units.list()).toEqual([]);
    expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
    expect(recoverySteps().find((step) => step.code === 'whole_restore_left_off')).toEqual({ code: 'whole_restore_left_off', data: { names: 'nextcloud, app2' } });
  });

  it('after lost: the entry and everything that needs it leave the crash list unstarted, then the journal is closed', async () => {
    const { fake, deps, listed } = world([
      { name: 'nextcloud', state: 'exited' }, { name: 'app2', state: 'exited' }, { name: 'app3', state: 'exited' }, { name: 'fremd', state: 'exited' },
    ]);
    const itemId = await listed('nextcloud');
    await listed('app2');
    await listed('app3');
    await listed('fremd');
    containers.setNeedsByName('app2', ['nextcloud']);
    containers.setNeedsByName('app3', ['app2']);
    crashedInDeleted(itemId);
    // The pass over the crash list may not touch them while the journal is open.
    const hold = journalHold(settings, containers);
    expect(units.list().map((unit) => [unit.name, hold(unit)])).toEqual([['nextcloud', true], ['app2', true], ['app3', true], ['fremd', false]]);
    expect(await undoWholeAtStart(deps)).toBe('done');
    expect(units.list().map((unit) => unit.name)).toEqual(['fremd']);
    expect(fake.calls.filter((call) => call.op === 'start')).toEqual([]);
    expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
    expect(recoverySteps().find((step) => step.code === 'whole_restore_left_off')).toEqual({ code: 'whole_restore_left_off', data: { names: 'nextcloud, app2, app3' } });
    expect(units.list().map((unit) => hold(unit))).toEqual([false]);
    // The pass afterwards starts only the one that was not kept off.
    const recovery = startRecovery({ engine: fake, stoppedUnits: units, containers, runs, events, sleep: async () => undefined, log: () => undefined, skip: hold });
    await recovery.ready;
    await expect.poll(() => fake.stateOf('fremd')).toBe('running');
    recovery.stop();
    expect(fake.stateOf('nextcloud')).toBe('exited');
  });

  // M4 of the final review (the earlier ruling „Docker not answering at all → the direct way" is withdrawn): a Docker
  // slow at boot may already run the container that Unraid started; nothing is renamed under it.
  it('M4: Docker never answers: asked four times, ten seconds apart; open, nothing renamed, the step says docker', async () => {
    const renamed: string[] = [];
    const disk: WholeDisk = { ...REAL_DISK, rename: async (from, to) => {
      renamed.push(from);
      await fsp.rename(from, to);
    } };
    const pauses: number[] = [];
    const { fake, deps, listed } = world([{ name: 'nextcloud', state: 'exited' }, { name: 'app2', state: 'exited' }], { disk });
    deps.group = { ...deps.group, sleep: async (ms) => void pauses.push(ms) };
    const itemId = await listed('nextcloud');
    await listed('app2');
    containers.setNeedsByName('app2', ['nextcloud']);
    const aside = crashedInAside(itemId);
    fake.setAccess('unreachable');
    const access = vi.spyOn(fake, 'access');
    expect(await undoWholeAtStart(deps)).toBe('open');
    expect(access).toHaveBeenCalledTimes(4);
    expect(pauses).toEqual([10_000, 10_000, 10_000]);
    expect(renamed).toEqual([]);
    expect(fs.existsSync(aside)).toBe(true);
    expect(fs.existsSync(nc)).toBe(false);
    expect(settings.get(WHOLE_JOURNAL_KEY)).not.toBeNull();
    // The crash list is left as it is; the pass over it leaves the held entries alone while the journal is open.
    expect(units.list().map((unit) => unit.name).sort()).toEqual(['app2', 'nextcloud']);
    expect(fake.calls.filter((call) => call.op === 'start' || call.op === 'stop')).toEqual([]);
    expect(recoverySteps()).toEqual([{ code: 'whole_restore_changed', data: { open: 1, cause: 'docker', name: 'nextcloud', by: 'nextcloud' } }]);
  });

  it('M4: Docker answers at the second try and lists the container running: the way back runs inside the group', async () => {
    const order: string[] = [];
    const disk: WholeDisk = {
      ...REAL_DISK,
      rename: async (from, to) => {
        order.push(`rename (nextcloud ${fake.stateOf('nextcloud')})`);
        await fsp.rename(from, to);
      },
    };
    const { fake, deps } = world([{ name: 'nextcloud' }], { disk });
    // The pauses before the way back (the group layer's own waits after the start come later).
    deps.group = { ...deps.group, sleep: async (ms) => void order.push(`pause ${ms}`) };
    const itemId = containers.ensureItem('nextcloud').id;
    crashedInAside(itemId);
    vi.spyOn(fake, 'access').mockResolvedValueOnce({ state: 'unreachable', apiVersion: null });
    expect(await undoWholeAtStart(deps)).toBe('done');
    expect(order.slice(0, 2)).toEqual(['pause 10000', 'rename (nextcloud exited)']);
    expect(fs.readFileSync(path.join(nc, 'alt.txt'), 'utf8')).toBe('die alten Daten');
    expect(fake.stateOf('nextcloud')).toBe('running');
    expect(units.list()).toEqual([]);
    expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
  });

  it('the container paused: nothing is touched, the journal stays open', async () => {
    const { fake, deps } = world([{ name: 'nextcloud', state: 'paused' }]);
    const itemId = containers.ensureItem('nextcloud').id;
    const aside = crashedInAside(itemId);
    expect(await undoWholeAtStart(deps)).toBe('open');
    expect(fs.existsSync(aside)).toBe(true);
    expect(fs.existsSync(nc)).toBe(false);
    expect(settings.get(WHOLE_JOURNAL_KEY)).not.toBeNull();
    expect(fake.calls.filter((call) => call.op === 'start' || call.op === 'stop')).toEqual([]);
    // M4 of the review of task 15: the owner learns why, in one error step.
    expect(recoverySteps()).toEqual([{ code: 'whole_restore_changed', data: { open: 1, cause: 'paused', name: 'nextcloud', by: 'nextcloud' } }]);
  });

  // M4 of the review of task 15: every way the undo at start ends open without having undone leaves ONE error step
  // whole_restore_changed { open, cause, name, by } in the recovery run.
  it('M4: a member of the group paused, a member that is this app, a stop that fails: one step each, nothing renamed', async () => {
    const cases: { cause: string; by: string; arrange: (fake: FakeDocker) => void; inits: FakeContainerInit[] }[] = [
      { cause: 'paused', by: 'mariadb', inits: [{ name: 'nextcloud' }, { name: 'mariadb', state: 'paused' }], arrange: () => containers.setNeedsByName('nextcloud', ['mariadb']) },
      { cause: 'own', by: 'unraid-backup', inits: [{ name: 'nextcloud' }], arrange: () => containers.setNeedsByName('nextcloud', ['unraid-backup']) },
      {
        cause: 'stop', by: 'nextcloud', inits: [{ name: 'nextcloud' }],
        arrange: (fake) => fake.failNext('stop', new DockerError('stop', 'refused', 500)),
      },
    ];
    const seen = new Set<string>();
    for (const one of cases) {
      const { fake, deps } = world(one.inits);
      const itemId = containers.ensureItem('nextcloud').id;
      one.arrange(fake);
      const aside = crashedInAside(itemId);
      expect(await undoWholeAtStart(deps), one.cause).toBe('open');
      expect(fs.existsSync(aside), one.cause).toBe(true);
      expect(fs.existsSync(nc), one.cause).toBe(false);
      expect(settings.get(WHOLE_JOURNAL_KEY), one.cause).not.toBeNull();
      // The one recovery run of this case.
      const mine = runs.list(10).filter((run) => run.kind === 'recovery' && !seen.has(run.id));
      expect(mine, one.cause).toHaveLength(1);
      seen.add(mine[0]!.id);
      const told = runs.get(mine[0]!.id)!.steps.filter((step) => step.code === 'whole_restore_changed').map((step) => step.data);
      expect(told, one.cause).toEqual([{ open: 1, cause: one.cause, name: 'nextcloud', by: one.by }]);
      // The next case on a clean slate: no journal, no row, no entry, no needs.
      settings.delete(WHOLE_JOURNAL_KEY);
      fs.rmSync(aside, { recursive: true, force: true });
      for (const row of containers.setAsideOf(itemId)) containers.removeSetAside(row.id);
      for (const unit of units.list()) units.remove('container', unit.unitId);
      containers.setNeedsByName('nextcloud', []);
    }
  });

  // I2 of the review of task 15: Docker listed the container RUNNING; when it then fails inside runGroup (a busy Docker
  // at boot), nothing may be renamed under it: open, the aside still there, the step with cause docker.
  it('I2: inspect fails after the container was listed running: open, nothing renamed, the step says docker', async () => {
    const renamed: string[] = [];
    const disk: WholeDisk = { ...REAL_DISK, rename: async (from, to) => {
      renamed.push(from);
      await fsp.rename(from, to);
    } };
    const { fake, deps } = world([{ name: 'nextcloud' }], { disk });
    const itemId = containers.ensureItem('nextcloud').id;
    const aside = crashedInAside(itemId);
    fake.failNext('inspect', new DockerError('inspect', 'timed_out'));
    expect(await undoWholeAtStart(deps)).toBe('open');
    expect(renamed).toEqual([]);
    expect(fs.existsSync(aside)).toBe(true);
    expect(fs.existsSync(nc)).toBe(false);
    expect(fake.stateOf('nextcloud')).toBe('running');
    expect(settings.get(WHOLE_JOURNAL_KEY)).not.toBeNull();
    expect(recoverySteps().filter((step) => step.code === 'whole_restore_changed'))
      .toEqual([{ code: 'whole_restore_changed', data: { open: 1, cause: 'docker', name: 'nextcloud', by: 'nextcloud' } }]);
  });

  // M8 of the review of task 15: a journal without an item id whose removal throws: the promise resolves, never rejects.
  it('M8: a journal without an entry whose store throws: open, no reject', async () => {
    const { deps } = world([{ name: 'nextcloud', state: 'exited' }]);
    settings.set(WHOLE_JOURNAL_KEY, '{kaputt');
    const broken = vi.spyOn(settings, 'delete').mockImplementation(() => {
      throw new Error('database is locked');
    });
    try {
      await expect(undoWholeAtStart(deps)).resolves.toBe('open');
    } finally {
      broken.mockRestore();
    }
    expect(settings.get(WHOLE_JOURNAL_KEY)).toBe('{kaputt');
    expect(lines.some((line) => line.includes('das Journal bleibt offen'))).toBe(true);
  });

  // I1 of the review of task 15: while the way back hangs and the journal is open, a backup through runGroup (with
  // `held` as main.ts gives it to the runs) must not take over the container's entry and start it on half-restored data.
  it('I1: a backup while the way back hangs leaves the container off and its entry untouched; after the way back it runs', async () => {
    const hang = Promise.withResolvers<void>();
    const disk: WholeDisk = { ...REAL_DISK, rename: async (from, to) => {
      await hang.promise;
      await fsp.rename(from, to);
    } };
    const { fake, deps, listed } = world([{ name: 'nextcloud', state: 'exited' }], { disk });
    const itemId = await listed('nextcloud');
    crashedInAside(itemId);
    const undo = undoWholeAtStart(deps);
    expect(await Promise.race([undo.then(() => 'ended'), new Promise((resolve) => setTimeout(() => resolve('late'), 50))])).toBe('late');
    expect(settings.get(WHOLE_JOURNAL_KEY)).not.toBeNull();
    const entryBefore = units.list();
    // The backup run, with the runs' deps as main.ts builds them.
    const steps: { code: string; itemName: string; data: Record<string, unknown> | undefined }[] = [];
    const record: HoldRecord = { step: (_level, code, itemName, data) => void steps.push({ code, itemName, data }), phase: () => undefined };
    const backup = () => runGroup(
      { ...deps.group, held: journalHold(settings, containers) }, 'sicherung-1', 'backup',
      membersOf(planGroups([itemId], containers, () => 0)!.at(0)!, { items, containers }),
      { check: async () => true, work: async () => undefined }, record, new AbortController().signal, new AbortController().signal,
    );
    expect(await backup()).toBe('not_worked');
    expect(fake.stateOf('nextcloud')).toBe('exited');
    expect(units.list()).toEqual(entryBefore);
    expect(fake.calls.filter((call) => call.op === 'start' || call.op === 'stop')).toEqual([]);
    expect(steps).toEqual([{ code: 'container_group_refused', itemName: 'nextcloud', data: { cause: 'restore', by: 'nextcloud' } }]);
    expect(fs.existsSync(nc)).toBe(false);
    // A journal that cannot be read holds too (a throw of `held` counts as held).
    steps.length = 0;
    const throwing = () => {
      throw new Error('database is locked');
    };
    expect(await runGroup(
      { ...deps.group, held: throwing }, 'sicherung-2', 'backup', membersOf(planGroups([itemId], containers, () => 0)!.at(0)!, { items, containers }),
      { check: async () => true, work: async () => undefined }, record, new AbortController().signal, new AbortController().signal,
    )).toBe('not_worked');
    expect(fake.stateOf('nextcloud')).toBe('exited');
    expect(units.list()).toEqual(entryBefore);
    expect(steps.map((step) => step.data)).toEqual([{ cause: 'restore', by: 'nextcloud' }]);
    // The disk answers: the way back ends, the journal closes; the kick lets the pass start it.
    hang.resolve();
    expect(await undo).toBe('done');
    expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
    const recovery = startRecovery({
      engine: fake, stoppedUnits: units, containers, runs, events, sleep: async () => undefined, log: (line) => void lines.push(line),
      skip: journalHold(settings, containers), limits: { ...DOCKER_LIMITS, startSettleMs: 0 },
    });
    await recovery.ready;
    recovery.kick();
    await expect.poll(() => fake.stateOf('nextcloud')).toBe('running');
    recovery.stop();
    expect(fs.readFileSync(path.join(nc, 'alt.txt'), 'utf8')).toBe('die alten Daten');
    // A backup now is no longer held.
    steps.length = 0;
    expect(await backup()).toBe('done');
    expect(steps.some((step) => step.code === 'container_group_refused')).toBe(false);
  });

  it('a journal that names no entry is removed by the core; one with lost keeps its entry off and is closed', async () => {
    const { deps, listed } = world([{ name: 'nextcloud', state: 'exited' }]);
    settings.set(WHOLE_JOURNAL_KEY, '{kaputt');
    expect(await undoWholeAtStart(deps)).toBe('none');
    expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
    const itemId = await listed('nextcloud');
    journal({ runId: 'lauf-alt', itemId, name: 'nextcloud', noCopy: true, entries: [], lost: true });
    expect(await undoWholeAtStart(deps)).toBe('done');
    expect(units.list()).toEqual([]);
    expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
  });

  it('the way back does not end in time: the app goes on, the journal stays open, the pass leaves the container off', async () => {
    const hang = Promise.withResolvers<void>();
    const disk: WholeDisk = { ...REAL_DISK, rename: async (from, to) => {
      await hang.promise;
      await fsp.rename(from, to);
    } };
    const { fake, deps, listed } = world([{ name: 'nextcloud', state: 'exited' }, { name: 'app2', state: 'exited' }, { name: 'fremd', state: 'exited' }], { disk });
    const itemId = await listed('nextcloud');
    await listed('app2');
    await listed('fremd');
    containers.setNeedsByName('app2', ['nextcloud']);
    crashedInAside(itemId);
    const undo = undoWholeAtStart(deps);
    // The bound of main.ts (waitAtMost) runs out: the app goes on.
    expect(await Promise.race([undo.then(() => 'ended'), new Promise((resolve) => setTimeout(() => resolve('late'), 50))])).toBe('late');
    expect(settings.get(WHOLE_JOURNAL_KEY)).not.toBeNull();
    const recovery = startRecovery({
      engine: fake, stoppedUnits: units, containers, runs, events, sleep: async () => undefined, log: (line) => void lines.push(line),
      skip: journalHold(settings, containers), limits: { ...DOCKER_LIMITS, startSettleMs: 0 },
    });
    await recovery.ready;
    await expect.poll(() => fake.stateOf('fremd')).toBe('running');
    expect(fake.stateOf('nextcloud')).toBe('exited');
    expect(fake.stateOf('app2')).toBe('exited');
    expect(units.list().map((unit) => unit.name).sort()).toEqual(['app2', 'nextcloud']);
    expect(lines.filter((line) => line.includes('bleibt aus, solange'))).toHaveLength(2);
    // The disk answers at last: the way back ends, the journal closes, and a kick lets the pass start them.
    hang.resolve();
    expect(await undo).toBe('done');
    expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
    recovery.kick();
    await expect.poll(() => fake.stateOf('nextcloud')).toBe('running');
    await expect.poll(() => fake.stateOf('app2')).toBe('running');
    recovery.stop();
  });
});
