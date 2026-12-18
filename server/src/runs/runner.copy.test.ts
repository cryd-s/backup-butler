import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunScope, RunStep, RunTrigger, TargetKind } from '../api-types.ts';
import { DockerError } from '../docker/types.ts';
import { FakeDocker, type FakeContainerInit } from '../docker/fake.ts';
import type { DockerRunDeps } from '../docker/group-run.ts';
import { expectNothingLeftStopped, noteRunning } from '../docker/group-run.test-helper.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { DOCKER_LIMITS } from '../limits.ts';
import {
  ResticError, type BackupOutcome, type CopyOutcome, type RepoAccess, type ResticClient, type SnapshotInfo,
} from '../restic/client.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetHealth, TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { ABORT_BY_LIMIT, ABORT_BY_STOP, ABORT_BY_YIELD, runBackup, type RunnerDeps } from './runner.ts';

// Teil 5 in the run (Design 3 to 5, Task 11), containers and folders: a container is stopped only for a direct backup,
// the other targets get copies after it runs again; first copies come last and go on in the run `uploads`. The
// stand-in of restic keeps the states of each target in memory (backup adds one, copy copies one with `original`).

type Backup = ResticClient['backup'];
type Copy = ResticClient['copy'];
type ListStates = ResticClient['listStates'];

const START = '2026-12-04T03:00:00.000Z';
const OLD_PRUNE = '2026-01-01T00:00:00.000Z';
const HOUR = 3_600_000;
const MIN = 60_000;
const all: RunScope = { kind: 'all' };

describe('runBackup with copies (Teil 5): containers and folders', () => {
  let tmp: string;
  let dataRoot: string;
  let shares: string;
  let appdata: string;
  let configDir: string;
  let metaRoot: string;
  let templatesDir: string;
  let db: DatabaseSync;
  let t: Date;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let containers: ContainerStore;
  let units: StoppedUnitStore;
  let hub: RunEvents;
  let controller: AbortController;
  let stopController: AbortController;
  let logs: string[];
  let inits: FakeContainerInit[];
  let fake: FakeDocker | null;
  let runId: string;
  /** The states of each target, by its location. */
  let repos: Map<string, SnapshotInfo[]>;
  let seq: number;
  /** Every call of the stand-in of restic and the check, in order: `<method> <target>` (copy: `copy <Q>><T>`). */
  let order: string[];
  /** For each backup and copy: the state of every container while it ran. */
  let seen: { what: string; states: Record<string, string | undefined> }[];
  let unreachable: Map<string, TargetHealth['problem'] | undefined>;
  let backup: Mock<Backup>;
  let copy: Mock<Copy>;
  let listStates: Mock<ListStates>;
  let check: Mock<TargetService['check']>;
  let forget: Mock<ResticClient['forget']>;
  let prune: Mock<ResticClient['prune']>;
  let usedBytes: Mock<ResticClient['usedBytes']>;
  let unlock: Mock<ResticClient['unlock']>;
  let withTwoTargets: Mock<TargetService['withTwoTargets']>;

  let lokal: Target;
  let zweite: Target;
  let box: Target;

  const now = (): Date => t;
  const advance = (ms: number): void => {
    t = new Date(t.getTime() + ms);
  };
  const ago = (ms: number): string => new Date(t.getTime() - ms).toISOString();
  const steps = (id = runId): RunStep[] => runs.get(id)!.steps;
  const stepsOf = (code: string, id = runId): RunStep[] => steps(id).filter((s) => s.code === code);
  const repoOf = (where: Target): RepoAccess => ({ location: where.location, passwordFile: path.join(configDir, 'pw') });
  const ops = (op: string): number => docker().calls.filter((c) => c.op === op).length;
  const statesAt = (repo: RepoAccess): SnapshotInfo[] => {
    let list = repos.get(repo.location);
    if (list === undefined) {
      list = [];
      repos.set(repo.location, list);
    }
    return list;
  };
  const nameAt = (repo: RepoAccess): string => targets.list().find((one) => one.location === repo.location)?.name ?? repo.location;
  const stateNow = (): Record<string, string | undefined> => Object.fromEntries(inits.map((init) => [init.name, docker().stateOf(init.name)]));
  const newId = (): string => createHash('sha256').update(`state-${++seq}`).digest('hex');
  const of = (method: string): string[] => order.filter((line) => line.startsWith(`${method} `));

  /** A target cleaned up just now (no clean-up is due). */
  function addTarget(name: string, kind: TargetKind, dir?: string): Target {
    const made = targets.add({
      name, kind, ...(dir === undefined ? {} : { location: path.join(tmp, dir) }), repoId: createHash('sha256').update(name).digest('hex'),
    });
    targets.setLastPrunedAt(made.id, START);
    return targets.get(made.id)!;
  }

  function folder(name: string, on: Target[]): Item {
    const dir = path.join(shares, name);
    fs.mkdirSync(dir, { recursive: true });
    return items.addFolder(dir, [], on.map((where) => where.id));
  }

  function container(name: string, on: Target[]): Item {
    const dir = path.join(appdata, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'daten.txt'), name);
    inits.push({
      name, state: 'running', env: ['TZ=Europe/Berlin'],
      mounts: [{ type: 'bind', source: dir, destination: '/data', rw: true }], healthcheck: false,
    });
    const made = containers.ensureItem(name);
    return items.update(made.id, { enabled: true, targetIds: on.map((where) => where.id) });
  }

  function docker(): FakeDocker {
    fake ??= new FakeDocker({ containers: inits, ownName: 'unraid-backup', stoppedUnits: units });
    return fake;
  }

  function dockerDeps(): DockerRunDeps {
    return {
      engine: docker(), stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
      limits: DOCKER_LIMITS, sleep: async () => {}, now, log: (line) => void logs.push(line),
    };
  }

  /** A state of the entry in the target, counted by its pair (a backup of an earlier run); its id. */
  function counted(item: Item, where: Target, time: string, patch: { complete?: boolean } = {}): string {
    const id = newId();
    statesAt(repoOf(where)).push({
      id, time, tags: [item.kind === 'docker' ? 'kind-docker' : 'kind-folder', `item-${item.id}`], paths: ['/data'], host: 'homeserver',
      summary: null,
    });
    pairs.ensure(item.id, where.id);
    pairs.update(item.id, where.id, {
      lastResult: 'ok', lastSuccessAt: time, lastSnapshotId: id, firstComplete: patch.complete ?? true,
    });
    return id;
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: { access: vi.fn<TargetService['access']>((where) => repoOf(where)), check, withTwoTargets: withTwoTargets as TargetService['withTwoTargets'] },
      restic: {
        backup, unlock, usedBytes, forget, prune, copy, listStates,
        snapshots: vi.fn(async (repo: RepoAccess) => statesAt(repo)),
      },
      serverName: 'homeserver', configDir, sharesRoot: shares, events: hub, now, log: (line) => void logs.push(line),
      docker: dockerDeps(),
      ...patch,
    };
  }

  async function run(scope: RunScope = all, patch: Partial<RunnerDeps> = {}, trigger: RunTrigger = 'manual') {
    if (fake === null) await noteRunning(docker());
    runId = runs.add(trigger, scope);
    return runBackup(deps(patch), runId, { scope, trigger }, controller.signal, stopController.signal);
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-copy-'));
    dataRoot = path.join(tmp, 'mnt');
    shares = path.join(dataRoot, 'user');
    appdata = path.join(shares, 'appdata');
    fs.mkdirSync(appdata, { recursive: true });
    configDir = path.join(tmp, 'config');
    metaRoot = path.join(tmp, 'shm');
    templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    db = openDatabase(configDir);
    t = new Date(START);
    items = new ItemStore(db, now);
    targets = new TargetStore(db, now);
    pairs = new PairStore(db);
    runs = new RunStore(db, now);
    containers = new ContainerStore(db, now);
    units = new StoppedUnitStore(db, now);
    hub = new RunEvents();
    controller = new AbortController();
    stopController = new AbortController();
    logs = [];
    inits = [];
    fake = null;
    repos = new Map();
    seq = 0;
    order = [];
    seen = [];
    unreachable = new Map();
    // The order of the runs: Lokale Platte (oldest, in the house) is the source, then Zweite Platte, then the Storage Box.
    lokal = addTarget('Lokale Platte', 'local', 'lokal');
    zweite = addTarget('Zweite Platte', 'local', 'zweite');
    box = addTarget('Storage Box', 'storagebox');
    backup = vi.fn<Backup>(async (repo, request) => {
      const id = newId();
      order.push(`backup ${nameAt(repo)}`);
      seen.push({ what: `backup ${nameAt(repo)}`, states: stateNow() });
      statesAt(repo).push({ id, time: t.toISOString(), tags: request.tags, paths: request.paths, host: request.host, summary: null });
      const outcome: BackupOutcome = {
        snapshotId: id, newBytes: 1024, totalBytes: 4096, files: 3, durationSeconds: 2, unreadable: [], complete: true,
      };
      return outcome;
    });
    copy = vi.fn<Copy>(async (dest, source, ids, onProgress): Promise<CopyOutcome> => {
      order.push(`copy ${nameAt(source)}>${nameAt(dest)}`);
      seen.push({ what: `copy ${nameAt(source)}>${nameAt(dest)}`, states: stateNow() });
      onProgress?.({ percent: 1, packsDone: 4, packsTotal: 4 });
      const saved: CopyOutcome['saved'] = [];
      for (const id of ids) {
        const from = statesAt(source).find((state) => state.id === id);
        if (from === undefined) throw new ResticError('copy', 'other', 1, '');
        if (statesAt(dest).some((state) => state.original === id)) continue;
        const made = newId();
        statesAt(dest).push({ ...from, id: made, original: id });
        saved.push({ id8: made.slice(0, 8), sourceId8: id.slice(0, 8) });
      }
      return { saved };
    });
    listStates = vi.fn<ListStates>(async (repo, tags) => {
      order.push(`listStates ${nameAt(repo)}`);
      return statesAt(repo).filter((state) => tags.every((tag) => state.tags.includes(tag)));
    });
    check = vi.fn<TargetService['check']>(async (id) => {
      order.push(`check ${targets.get(id)?.name ?? id}`);
      if (!unreachable.has(id)) return { reachable: true, freeBytes: 1000, totalBytes: 2000 };
      const problem = unreachable.get(id);
      return { reachable: false, freeBytes: null, totalBytes: null, ...(problem === undefined ? {} : { problem }) };
    });
    unlock = vi.fn<ResticClient['unlock']>(async (repo) => void order.push(`unlock ${nameAt(repo)}`));
    forget = vi.fn<ResticClient['forget']>(async (repo) => {
      order.push(`forget ${nameAt(repo)}`);
      return { removed: 0, kept: 1 };
    });
    prune = vi.fn<ResticClient['prune']>(async (repo) => {
      order.push(`prune ${nameAt(repo)}`);
      return { freedBytes: 0 };
    });
    usedBytes = vi.fn<ResticClient['usedBytes']>(async (repo) => {
      order.push(`usedBytes ${nameAt(repo)}`);
      return 5000;
    });
    withTwoTargets = vi.fn(async (source: Target, dest: Target, call: (dest: RepoAccess, source: RepoAccess) => Promise<unknown>) =>
      call(repoOf(dest), repoOf(source))) as unknown as Mock<TargetService['withTwoTargets']>;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(hangingFileCalls()).toBe(0);
  });

  // --- CP32 ---

  it('with copy, listStates and withTwoTargets the run copies; without one of them it backs up into every target as before', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe('ok');
    expect(of('backup')).toEqual(['backup Lokale Platte']);
    expect(of('copy')).toEqual(['copy Lokale Platte>Zweite Platte']);
    expect(ops('stop')).toBe(1);

    // Without listStates (or copy, or withTwoTargets): the way of before, each target directly within the one stop.
    for (const without of ['copy', 'listStates', 'withTwoTargets'] as const) {
      order = [];
      fake = null;
      inits.splice(0);
      repos = new Map();
      const other = container(`mariadb-${without}`, [lokal, zweite]);
      const patch: Partial<RunnerDeps> = without === 'withTwoTargets'
        ? { targetService: { access: (where) => repoOf(where), check } }
        : {
          restic: {
            backup, unlock, usedBytes, forget, prune, snapshots: vi.fn(async () => []),
            ...(without === 'copy' ? { listStates } : { copy }),
          },
        };
      expect(await run({ kind: 'item', itemId: other.id }, patch)).toBe('ok');
      expect(of('backup')).toEqual(['backup Lokale Platte', 'backup Zweite Platte']);
      expect(of('copy')).toEqual([]);
      expect(of('listStates')).toEqual([]);
      expect(ops('stop')).toBe(1);
      expect(stepsOf('copy_direct')).toEqual([]);
      await expectNothingLeftStopped(docker(), units);
    }
  });

  // --- one stop, then copies (Review Focus 3) ---

  it('„Jetzt sichern“ with two targets stops once and copies after the start', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe('ok');
    // stop, backup Q, start, copy: the backup while it stood, the copy while it ran again.
    expect(seen).toEqual([
      { what: 'backup Lokale Platte', states: { nextcloud: 'exited' } },
      { what: 'copy Lokale Platte>Zweite Platte', states: { nextcloud: 'running' } },
    ]);
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    expect(backup.mock.invocationCallOrder[0]!).toBeLessThan(copy.mock.invocationCallOrder[0]!);
    const inSource = pairs.get(nextcloud.id, lokal.id)!.lastSnapshotId!;
    const copied = statesAt(repoOf(zweite)).find((state) => state.original === inSource)!;
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: copied.id, firstComplete: true });
    expect(pairs.copied(nextcloud.id, zweite.id)).toEqual({ targetId: lokal.id, stateAt: copied.time });
    expect(stepsOf('copy_done')).toMatchObject([
      { itemName: 'nextcloud', level: 'info', data: { sourceName: 'Lokale Platte', targetName: 'Zweite Platte', targetKind: 'local' } },
    ]);
    // The source of the run is backed up directly without a step of its own about copying.
    expect(stepsOf('copy_direct')).toEqual([]);
    await expectNothingLeftStopped(docker(), units);
  });

  it('the run of the second target never stops and copies the fresh state of the source', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    const fresh = counted(nextcloud, lokal, ago(HOUR));
    expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('ok');
    expect(ops('stop')).toBe(0);
    expect(of('backup')).toEqual([]);
    expect(copy.mock.calls.map((call) => call[2])).toEqual([[fresh]]);
    expect(seen).toEqual([{ what: 'copy Lokale Platte>Zweite Platte', states: { nextcloud: 'running' } }]);
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'ok', firstComplete: true });
    await expectNothingLeftStopped(docker(), units);
  });

  it('a state just as old as in the target: copy_present, nothing stopped, no copy', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    const time = ago(HOUR);
    counted(nextcloud, lokal, time);
    counted(nextcloud, zweite, time);
    const before = pairs.get(nextcloud.id, zweite.id);
    expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('ok');
    expect(stepsOf('copy_present')).toMatchObject([
      { itemName: 'nextcloud', level: 'info', data: { targetName: 'Zweite Platte', targetKind: 'local', stateTime: time } },
    ]);
    expect(ops('stop')).toBe(0);
    expect(copy).not.toHaveBeenCalled();
    expect(pairs.get(nextcloud.id, zweite.id)).toEqual(before);
    await expectNothingLeftStopped(docker(), units);
  });

  it('the source not reachable: copy_direct source_unreachable, stopped once, backed up directly', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    counted(nextcloud, lokal, ago(HOUR));
    unreachable.set(lokal.id, undefined);
    expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('ok');
    expect(stepsOf('copy_direct')).toMatchObject([
      { itemName: 'nextcloud', level: 'info', data: { sourceName: 'Lokale Platte', targetName: 'Zweite Platte', reason: 'source_unreachable' } },
    ]);
    // CP52: the source that is no target of the run gets no step of its own.
    expect(stepsOf('target_unreachable')).toEqual([]);
    expect(ops('stop')).toBe(1);
    expect(seen).toEqual([{ what: 'backup Zweite Platte', states: { nextcloud: 'exited' } }]);
    expect(copy).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  it('a missing USB-Platte as source: copy_direct source_usb_missing, its missedAt not set (CP52)', async () => {
    // A USB-Platte older than the Lokale Platte: the source of an entry that ticks both.
    const usb = addTarget('USB-Platte', 'usb', 'usb');
    db.prepare('update targets set created_at = ? where id = ?').run('2026-01-01T00:00:00.000Z', usb.id);
    const nextcloud = container('nextcloud', [usb, lokal]);
    counted(nextcloud, usb, ago(HOUR));
    unreachable.set(usb.id, 'usb_missing');
    expect(await run({ kind: 'target', targetId: lokal.id }, {}, 'schedule')).toBe('ok');
    expect(stepsOf('copy_direct')).toMatchObject([
      { itemName: 'nextcloud', data: { sourceName: 'USB-Platte', targetName: 'Lokale Platte', reason: 'source_usb_missing' } },
    ]);
    expect(stepsOf('usb_missing')).toEqual([]);
    expect(targets.get(usb.id)!.missedAt).toBeNull();
    expect(ops('stop')).toBe(1);
    expect(of('backup')).toEqual(['backup Lokale Platte']);
    await expectNothingLeftStopped(docker(), units);
  });

  it('rule E: nothing stopped, the pair red, copy_first_refused', async () => {
    const nextcloud = container('nextcloud', [lokal, box]);
    counted(nextcloud, lokal, ago(HOUR));
    unreachable.set(lokal.id, undefined);
    expect(await run({ kind: 'target', targetId: box.id }, {}, 'schedule')).toBe('error');
    expect(stepsOf('copy_first_refused')).toMatchObject([{
      itemName: 'nextcloud', level: 'error',
      data: { sourceName: 'Lokale Platte', targetName: 'Storage Box', targetKind: 'storagebox', reason: 'source_unreachable' },
    }]);
    expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: null });
    expect(ops('stop')).toBe(0);
    expect(of('backup')).toEqual([]);
    expect(copy).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  it('CL1: the source never tried: copy_waiting_source, nothing stopped, the pair unchanged', async () => {
    const nextcloud = container('nextcloud', [lokal, box]);
    expect(await run({ kind: 'target', targetId: box.id }, {}, 'schedule')).toBe('ok');
    expect(stepsOf('copy_waiting_source')).toMatchObject([
      { itemName: 'nextcloud', level: 'info', data: { sourceName: 'Lokale Platte', targetName: 'Storage Box', targetKind: 'storagebox' } },
    ]);
    expect(pairs.get(nextcloud.id, box.id)).toBeNull();
    expect(ops('stop')).toBe(0);
    expect(of('backup')).toEqual([]);
    await expectNothingLeftStopped(docker(), units);
  });

  it('the backup into the source fails at the target: still stopped, directly into the next target with copy_direct source_failed, one stop', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    backup.mockImplementationOnce(async (repo) => {
      order.push(`backup ${nameAt(repo)}`);
      seen.push({ what: `backup ${nameAt(repo)}`, states: stateNow() });
      throw new ResticError('backup', 'locked', 11, '');
    });
    expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe('error');
    expect(seen).toEqual([
      { what: 'backup Lokale Platte', states: { nextcloud: 'exited' } },
      { what: 'backup Zweite Platte', states: { nextcloud: 'exited' } },
    ]);
    expect(stepsOf('copy_direct')).toMatchObject([
      { itemName: 'nextcloud', data: { sourceName: 'Lokale Platte', targetName: 'Zweite Platte', reason: 'source_failed' } },
    ]);
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    expect(copy).not.toHaveBeenCalled();
    expect(pairs.get(nextcloud.id, lokal.id)).toMatchObject({ lastResult: 'error' });
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'ok' });
    await expectNothingLeftStopped(docker(), units);
  });

  it('a container that cannot be stopped: not backed up, nothing copied, every pair red (the first target was never tried)', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    await noteRunning(docker());
    vi.spyOn(docker(), 'stop').mockImplementation(async () => {
      // The app's own refusal before Docker is asked: certain, nothing was stopped.
      throw new DockerError('stop', 'own', null, null);
    });
    expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe('error');
    expect(stepsOf('container_stop_failed')).toHaveLength(1);
    expect(backup).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
    // CP35: the direct pair that was never begun is red, and so is the copy that waited for its state.
    expect(pairs.get(nextcloud.id, lokal.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: null });
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: null });
    expect(docker().stateOf('nextcloud')).toBe('running');
    await expectNothingLeftStopped(docker(), units);
  });

  it('a throw between stop and start still starts the container', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    backup.mockImplementationOnce(async () => {
      throw new ResticError('backup', 'locked', 11, '');
    });
    // The step the course asks for after the failure cannot be written: the work throws while the container stands.
    const throwing = Object.create(runs) as RunStore;
    throwing.addStep = (id, step) => {
      if (step.code === 'copy_direct') throw new Error('Speicher voll');
      return runs.addStep(id, step);
    };
    expect(await run({ kind: 'item', itemId: nextcloud.id }, { runs: throwing })).toBe('error');
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    expect(docker().stateOf('nextcloud')).toBe('running');
    expect(copy).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  /** A store whose pair of `itemId` in `targetId` cannot be read (only the plan reads it in the runs below). */
  function brokenPairs(itemId: string, targetId: string): PairStore {
    const broken = Object.create(pairs) as PairStore;
    broken.get = (one, where) => {
      if (one === itemId && where === targetId) throw new Error('database is locked');
      return pairs.get(one, where);
    };
    return broken;
  }

  it('the store throws while planning: nothing is stopped, the failure is written, the pairs are red', async () => {
    // CL14: no guess of „every target direct" (the Storage Box has no complete state: Regel E).
    const nextcloud = container('nextcloud', [lokal, zweite, box]);
    counted(nextcloud, lokal, ago(HOUR));
    const own = counted(nextcloud, zweite, ago(2 * HOUR));
    expect(await run({ kind: 'target', targetId: box.id }, { pairs: brokenPairs(nextcloud.id, lokal.id) }, 'schedule')).toBe('error');
    expect(stepsOf('backup_failed')).toMatchObject([{ itemName: 'nextcloud', level: 'error', data: { reason: 'other' } }]);
    expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: null, firstComplete: false });
    expect(ops('stop')).toBe(0);
    expect(ops('start')).toBe(0);
    expect(backup).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
    expect(stepsOf('copy_direct')).toEqual([]);

    // The run of the Zweite Platte: the same; its pair keeps its last state.
    order = [];
    expect(await run({ kind: 'target', targetId: zweite.id }, { pairs: brokenPairs(nextcloud.id, lokal.id) }, 'schedule')).toBe('error');
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: own });
    expect(ops('stop')).toBe(0);
    expect(backup).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  it('the store throws while planning one member of a group: the other member goes on as planned', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    const mariadb = container('mariadb', [lokal, zweite]);
    containers.setNeedsByName('nextcloud', ['mariadb']);
    counted(nextcloud, lokal, ago(HOUR));
    // MariaDB's state is too old: it is backed up directly.
    counted(mariadb, lokal, ago(48 * HOUR));
    expect(await run({ kind: 'target', targetId: zweite.id }, { pairs: brokenPairs(nextcloud.id, lokal.id) }, 'schedule')).toBe('error');
    expect(stepsOf('backup_failed')).toMatchObject([{ itemName: 'nextcloud' }]);
    expect(backup.mock.calls.map(([repo, request]) => [request.tags[1], nameAt(repo)])).toEqual([[`item-${mariadb.id}`, 'Zweite Platte']]);
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: null });
    expect(pairs.get(mariadb.id, zweite.id)).toMatchObject({ lastResult: 'ok' });
    expect(copy).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  for (const how of ['cancel', 'stop'] as const) {
    it(`a ${how === 'cancel' ? 'cancel' : 'stop of the app'} while the lists are read: nothing is stopped, no copy_direct`, async () => {
      const nextcloud = container('nextcloud', [lokal, zweite]);
      counted(nextcloud, lokal, ago(HOUR));
      // The list of the source ends with the abort, as restic does: read as null it would say source_unreachable.
      listStates.mockImplementationOnce(async () => {
        if (how === 'stop') stopController.abort(ABORT_BY_STOP);
        controller.abort(how === 'stop' ? ABORT_BY_STOP : undefined);
        throw new ResticError('snapshots', 'cancelled', 130, '');
      });
      expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe(how === 'cancel' ? 'cancelled' : 'interrupted');
      expect(stepsOf('copy_direct')).toEqual([]);
      expect(ops('stop')).toBe(0);
      expect(ops('start')).toBe(0);
      expect(backup).not.toHaveBeenCalled();
      expect(copy).not.toHaveBeenCalled();
      await expectNothingLeftStopped(docker(), units);
    });
  }

  it('the source drops out in the recheck: the waiting target in the house is backed up directly with copy_direct, one stop', async () => {
    folder('Dokumente', [lokal]);
    const nextcloud = container('nextcloud', [lokal, zweite]);
    // The folder backs up for eleven minutes; then the Lokale Platte does not answer the check before the stop (ED17).
    backup.mockImplementationOnce(async (repo, request) => {
      order.push(`backup ${nameAt(repo)}`);
      advance(11 * MIN);
      unreachable.set(lokal.id, undefined);
      statesAt(repo).push({ id: newId(), time: t.toISOString(), tags: request.tags, paths: request.paths, host: request.host, summary: null });
      return { snapshotId: statesAt(repo).at(-1)!.id, newBytes: 1, totalBytes: 1, files: 1, durationSeconds: 1, unreadable: [], complete: true };
    });
    expect(await run()).toBe('error');
    expect(stepsOf('target_unreachable')).toMatchObject([{ itemName: 'nextcloud', data: { targetName: 'Lokale Platte' } }]);
    expect(stepsOf('copy_direct')).toMatchObject([
      { itemName: 'nextcloud', data: { sourceName: 'Lokale Platte', targetName: 'Zweite Platte', reason: 'source_unreachable' } },
    ]);
    expect(ops('stop')).toBe(1);
    expect(seen).toEqual([{ what: 'backup Zweite Platte', states: { nextcloud: 'exited' } }]);
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'ok' });
    expect(copy).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  it('M1: three targets in the house, the source locked: copy_direct only for the target backed up directly, the third is a copy of it', async () => {
    const dritte = addTarget('Dritte Platte', 'local', 'dritte');
    const nextcloud = container('nextcloud', [lokal, zweite, dritte]);
    backup.mockImplementationOnce(async (repo) => {
      order.push(`backup ${nameAt(repo)}`);
      throw new ResticError('backup', 'locked', 11, '');
    });
    expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe('error');
    expect(of('backup')).toEqual(['backup Lokale Platte', 'backup Zweite Platte']);
    expect(of('copy')).toEqual(['copy Zweite Platte>Dritte Platte']);
    // The log announces only the direct backup that happened; the Dritte Platte is named by its copy alone.
    expect(stepsOf('copy_direct').map((s) => s.data)).toEqual([
      { sourceName: 'Lokale Platte', targetName: 'Zweite Platte', targetKind: 'local', reason: 'source_failed' },
    ]);
    expect(stepsOf('copy_done')).toMatchObject([{ itemName: 'nextcloud', data: { sourceName: 'Zweite Platte', targetName: 'Dritte Platte' } }]);
    // The announcement comes right before that backup.
    const codes = steps().map((s) => s.code);
    expect(codes.indexOf('copy_direct')).toBe(codes.lastIndexOf('backup_started') - 1);
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    await expectNothingLeftStopped(docker(), units);
  });

  for (const how of ['cancel', 'stop'] as const) {
    it(`a ${how === 'cancel' ? 'cancel' : 'stop of the app'} during the direct backup in the hold: the container runs, no copy, the waiting copy untouched`, async () => {
      const nextcloud = container('nextcloud', [lokal, zweite]);
      const own = counted(nextcloud, zweite, ago(48 * HOUR));
      const before = pairs.get(nextcloud.id, zweite.id);
      backup.mockImplementationOnce(async (repo) => {
        order.push(`backup ${nameAt(repo)}`);
        seen.push({ what: `backup ${nameAt(repo)}`, states: stateNow() });
        if (how === 'stop') stopController.abort(ABORT_BY_STOP);
        controller.abort(how === 'stop' ? ABORT_BY_STOP : undefined);
        throw new ResticError('backup', 'cancelled', 130, '');
      });
      expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe(how === 'cancel' ? 'cancelled' : 'interrupted');
      expect(seen).toEqual([{ what: 'backup Lokale Platte', states: { nextcloud: 'exited' } }]);
      expect(docker().stateOf('nextcloud')).toBe('running');
      expect(ops('stop')).toBe(1);
      expect(ops('start')).toBe(1);
      expect(copy).not.toHaveBeenCalled();
      expect(stepsOf('copy_direct')).toEqual([]);
      // The waiting copy into the Zweite Platte: its pair as it was, not red, its state still the counted one.
      expect(pairs.get(nextcloud.id, zweite.id)).toEqual(before);
      expect(pairs.get(nextcloud.id, zweite.id)!.lastSnapshotId).toBe(own);
      await expectNothingLeftStopped(docker(), units);
    });
  }

  it('M5: the store cannot be read when the sources are opened: the entry is not planned (CL14), nothing stopped, its pair red', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    counted(nextcloud, lokal, ago(HOUR));
    const own = counted(nextcloud, zweite, ago(2 * HOUR));
    // The first read of every target (the opening of the sources) fails; the store answers again for the plan.
    const flaky = Object.create(targets) as TargetStore;
    let lists = 0;
    flaky.list = () => {
      lists += 1;
      if (lists === 1) throw new Error('database is locked');
      return targets.list();
    };
    expect(await run({ kind: 'target', targetId: zweite.id }, { targets: flaky }, 'schedule')).toBe('error');
    // Without the fix the source would count as „not reachable": a stop and a direct backup (source_unreachable).
    expect(stepsOf('backup_failed')).toMatchObject([{ itemName: 'nextcloud', level: 'error', data: { reason: 'other' } }]);
    expect(stepsOf('copy_direct')).toEqual([]);
    expect(of('check')).not.toContain('check Lokale Platte');
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: own });
    expect(ops('stop')).toBe(0);
    expect(backup).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  // --- groups (CD8, CL11) ---

  describe('groups over „braucht“', () => {
    /** The id the stand-in of Docker gives the container `name` (set before the stand-in is made). */
    function fixedId(name: string): string {
      const id = createHash('sha256').update(`container-${name}`).digest('hex');
      inits.find((init) => init.name === name)!.id = id;
      return id;
    }
    const callsOn = (op: string, id: string): number => docker().calls.filter((c) => c.op === op && c.id === id).length;

    it('M1: Nextcloud (Lokale, Zweite) with MariaDB (only Zweite): no copy_direct, Nextcloud\'s Zweite Platte is a copy of this stop', async () => {
      const nextcloud = container('nextcloud', [lokal, zweite]);
      const mariadb = container('mariadb', [zweite]);
      containers.setNeedsByName('nextcloud', ['mariadb']);
      expect(await run()).toBe('ok');
      // The review's sequence: no „mariadb lässt sich nicht kopieren" for a target MariaDB is backed up into as its source.
      expect(stepsOf('copy_direct')).toEqual([]);
      expect(backup.mock.calls.map(([repo, request]) => [request.tags[1], nameAt(repo)])).toEqual([
        [`item-${nextcloud.id}`, 'Lokale Platte'], [`item-${mariadb.id}`, 'Zweite Platte'],
      ]);
      expect(seen.at(-1)).toEqual({ what: 'copy Lokale Platte>Zweite Platte', states: { nextcloud: 'running', mariadb: 'running' } });
      expect(copy.mock.calls.map((call) => call[2])).toEqual([[pairs.get(nextcloud.id, lokal.id)!.lastSnapshotId]]);
      expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'ok', firstComplete: true });
      expect(pairs.get(mariadb.id, zweite.id)).toMatchObject({ lastResult: 'ok' });
      // One stop of the group: each member once.
      expect(ops('stop')).toBe(2);
      expect(ops('start')).toBe(2);
      await expectNothingLeftStopped(docker(), units);
    });

    it('CL14 in a group: the member whose plan failed stops and starts once with its group and is not backed up; alone in a group nobody holds, it is not stopped', async () => {
      const nextcloud = container('nextcloud', [lokal, zweite]);
      const mariadb = container('mariadb', [lokal, zweite]);
      containers.setNeedsByName('nextcloud', ['mariadb']);
      const nextcloudId = fixedId('nextcloud');
      const mariadbId = fixedId('mariadb');
      counted(nextcloud, lokal, ago(HOUR));
      // MariaDB's state is too old: the group is held for the Zweite Platte.
      counted(mariadb, lokal, ago(48 * HOUR));
      expect(await run({ kind: 'target', targetId: zweite.id }, { pairs: brokenPairs(nextcloud.id, lokal.id) }, 'schedule')).toBe('error');
      expect(stepsOf('backup_failed')).toMatchObject([{ itemName: 'nextcloud' }]);
      expect(callsOn('stop', nextcloudId)).toBe(1);
      expect(callsOn('start', nextcloudId)).toBe(1);
      expect(callsOn('stop', mariadbId)).toBe(1);
      expect(callsOn('start', mariadbId)).toBe(1);
      // Stopped with its group, but not backed up: only MariaDB is.
      expect(backup.mock.calls.map(([repo, request]) => [request.tags[1], nameAt(repo)])).toEqual([[`item-${mariadb.id}`, 'Zweite Platte']]);
      expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'error' });
      await expectNothingLeftStopped(docker(), units);

      // MariaDB fresh now: nobody in the group needs a stop, the member whose plan failed is not stopped at all.
      order = [];
      backup.mockClear();
      advance(2 * HOUR);
      counted(mariadb, lokal, ago(HOUR));
      const stops = ops('stop');
      expect(await run({ kind: 'target', targetId: zweite.id }, { pairs: brokenPairs(nextcloud.id, lokal.id) }, 'schedule')).toBe('error');
      expect(ops('stop')).toBe(stops);
      expect(callsOn('stop', nextcloudId)).toBe(1);
      expect(backup).not.toHaveBeenCalled();
      expect(of('copy')).toEqual(['copy Lokale Platte>Zweite Platte']);
      await expectNothingLeftStopped(docker(), units);
    });

    it('group of Nextcloud and MariaDB, MariaDB\'s state too old: the whole group direct for that target, one stop', async () => {
      const nextcloud = container('nextcloud', [lokal, zweite]);
      const mariadb = container('mariadb', [lokal, zweite]);
      containers.setNeedsByName('nextcloud', ['mariadb']);
      counted(nextcloud, lokal, ago(HOUR));
      // Without a schedule the rhythm is a day (CP11): two days is too old.
      const old = ago(48 * HOUR);
      counted(mariadb, lokal, old);
      expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('ok');
      expect(stepsOf('copy_direct').map((s) => [s.itemName, s.data])).toEqual([
        ['nextcloud', { sourceName: 'Lokale Platte', targetName: 'Zweite Platte', targetKind: 'local', reason: 'group', by: 'mariadb' }],
        ['mariadb', { sourceName: 'Lokale Platte', targetName: 'Zweite Platte', targetKind: 'local', reason: 'source_too_old', stateTime: old }],
      ]);
      // Each member stopped once, both backed up within that stop, nothing copied.
      expect(ops('stop')).toBe(2);
      expect(ops('start')).toBe(2);
      expect(seen).toEqual([
        { what: 'backup Zweite Platte', states: { nextcloud: 'exited', mariadb: 'exited' } },
        { what: 'backup Zweite Platte', states: { nextcloud: 'exited', mariadb: 'exited' } },
      ]);
      expect(copy).not.toHaveBeenCalled();
      await expectNothingLeftStopped(docker(), units);
    });

    it('a group whose members can all be copied is not stopped: one call with both states', async () => {
      const nextcloud = container('nextcloud', [lokal, zweite]);
      const mariadb = container('mariadb', [lokal, zweite]);
      containers.setNeedsByName('nextcloud', ['mariadb']);
      const a = counted(nextcloud, lokal, ago(HOUR));
      const b = counted(mariadb, lokal, ago(2 * HOUR));
      expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('ok');
      expect(ops('stop')).toBe(0);
      expect(copy.mock.calls.map((call) => call[2])).toEqual([[a, b]]);
      expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'ok' });
      expect(pairs.get(mariadb.id, zweite.id)).toMatchObject({ lastResult: 'ok' });
      await expectNothingLeftStopped(docker(), units);
    });

    it('a refused member alone stops nobody', async () => {
      const nextcloud = container('nextcloud', [lokal, box]);
      const mariadb = container('mariadb', [lokal, box]);
      containers.setNeedsByName('nextcloud', ['mariadb']);
      const a = counted(nextcloud, lokal, ago(HOUR));
      counted(nextcloud, box, ago(8 * 24 * HOUR));
      // MariaDB was tried at the Lokale Platte and has no state there; it has none in the Box either: refused.
      pairs.ensure(mariadb.id, lokal.id);
      pairs.update(mariadb.id, lokal.id, { lastResult: 'error' });
      expect(await run({ kind: 'target', targetId: box.id }, {}, 'schedule')).toBe('error');
      expect(stepsOf('copy_first_refused')).toMatchObject([{ itemName: 'mariadb', data: { reason: 'source_no_state' } }]);
      expect(ops('stop')).toBe(0);
      expect(copy.mock.calls.map((call) => call[2])).toEqual([[a]]);
      expect(pairs.get(mariadb.id, box.id)).toMatchObject({ lastResult: 'error' });
      await expectNothingLeftStopped(docker(), units);
    });

    it('a group member whose first copy over the internet is pending stays a copy: it is not backed up directly into that target while the group is held', async () => {
      // Nextcloud: Lokale Platte (source) and a new Storage Box; MariaDB only the Box (its source): the group is held for the Box.
      const nextcloud = container('nextcloud', [lokal, box]);
      const mariadb = container('mariadb', [box]);
      containers.setNeedsByName('nextcloud', ['mariadb']);
      expect(await run()).toBe('ok');
      expect(ops('stop')).toBe(2);
      // Within the one stop: Nextcloud into its source, MariaDB into the Box; never Nextcloud directly into the Box.
      expect(backup.mock.calls.map(([repo, request]) => [request.tags[1], nameAt(repo)])).toEqual([
        [`item-${nextcloud.id}`, 'Lokale Platte'], [`item-${mariadb.id}`, 'Storage Box'],
      ]);
      expect(stepsOf('copy_direct')).toEqual([]);
      // After the start: Nextcloud's first copy into the Box, of the state of this stop.
      expect(seen.at(-1)).toEqual({ what: 'copy Lokale Platte>Storage Box', states: { nextcloud: 'running', mariadb: 'running' } });
      expect(copy.mock.calls.map((call) => call[2])).toEqual([[pairs.get(nextcloud.id, lokal.id)!.lastSnapshotId]]);
      expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ lastResult: 'ok', firstComplete: true });
      await expectNothingLeftStopped(docker(), units);
    });
  });

  // --- the copy section (Design 5) ---

  it('order: folders, containers, copies, first copies last, then finishTarget', async () => {
    folder('Dokumente', [lokal, zweite]);
    container('nextcloud', [lokal, zweite, box]);
    expect(await run()).toBe('ok');
    const work = order.filter((line) => /^(backup|copy|forget|usedBytes|prune) /.test(line));
    expect(work).toEqual([
      'backup Lokale Platte', 'backup Zweite Platte', // the folder into both
      'backup Lokale Platte', // the container into its source only
      'copy Lokale Platte>Zweite Platte', // the ordinary copy
      'copy Lokale Platte>Storage Box', // the first copy over the internet last
      'forget Lokale Platte', 'forget Lokale Platte', 'usedBytes Lokale Platte',
      'forget Zweite Platte', 'forget Zweite Platte', 'usedBytes Zweite Platte',
      'forget Storage Box', 'usedBytes Storage Box',
    ]);
    expect(ops('stop')).toBe(1);
    await expectNothingLeftStopped(docker(), units);
  });

  it('the source is checked and unlocked but not thinned, cleaned up or measured', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    counted(nextcloud, lokal, ago(HOUR));
    // A clean-up would be due at both.
    targets.setLastPrunedAt(lokal.id, OLD_PRUNE);
    targets.setLastPrunedAt(zweite.id, OLD_PRUNE);
    expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('ok');
    expect(of('check')).toContain('check Lokale Platte');
    expect(of('unlock')).toContain('unlock Lokale Platte');
    expect(of('listStates')).toContain('listStates Lokale Platte');
    for (const method of ['forget', 'prune', 'usedBytes']) expect(of(method)).not.toContain(`${method} Lokale Platte`);
    // The target of the run is finished as before.
    expect(of('prune')).toEqual(['prune Zweite Platte']);
    expect(of('usedBytes')).toEqual(['usedBytes Zweite Platte']);
    expect(steps().filter((s) => s.data['targetName'] === 'Lokale Platte' && s.code !== 'copy_done')).toEqual([]);
    expect(ops('stop')).toBe(0);
    expect(ops('start')).toBe(0);
    await expectNothingLeftStopped(docker(), units);
  });

  it('a failed copy: the target in failedAt, not cleaned up', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    counted(nextcloud, lokal, ago(HOUR));
    targets.setLastPrunedAt(zweite.id, OLD_PRUNE);
    copy.mockRejectedValueOnce(new ResticError('copy', 'other', 1, 'Fatal: something'));
    expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('error');
    expect(stepsOf('copy_failed')).toMatchObject([{
      itemName: 'nextcloud', level: 'error', data: { sourceName: 'Lokale Platte', targetName: 'Zweite Platte', reason: 'other' },
    }]);
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'error' });
    expect(prune).not.toHaveBeenCalled();
    // CD18: no direct backup after a failed copy.
    expect(ops('stop')).toBe(0);
    expect(backup).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  it('expected_states grow by the new states of a copy', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    counted(nextcloud, lokal, ago(HOUR));
    targets.setExpectedStates(zweite.id, 3);
    expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('ok');
    expect(targets.get(zweite.id)!.expectedStates).toBe(4);
    // A second copy of the same state stores nothing and counts nothing.
    advance(MIN);
    pairs.update(nextcloud.id, zweite.id, { lastSnapshotId: null });
    expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('ok');
    expect(copy).toHaveBeenCalledTimes(2);
    expect(targets.get(zweite.id)!.expectedStates).toBe(4);
    expect(ops('stop')).toBe(0);
    expect(ops('start')).toBe(0);
    await expectNothingLeftStopped(docker(), units);
  });

  it('a copied pair is thinned at the end of the run with the item\'s retention', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    // The entry keeps more than the target would: its own numbers count (Spec 2.4).
    items.update(nextcloud.id, { retention: { daily: 14, weekly: 8, monthly: 24 } });
    targets.setRetention(zweite.id, { daily: 3, weekly: 0, monthly: 0 });
    counted(nextcloud, lokal, ago(HOUR));
    expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('ok');
    expect(forget.mock.calls.map(([repo, options]) => [repo.location, options.tags, options.keep])).toEqual([
      [zweite.location, ['kind-docker', `item-${nextcloud.id}`], { daily: 14, weekly: 8, monthly: 24 }],
    ]);
    expect(order.indexOf('forget Zweite Platte')).toBeGreaterThan(order.indexOf('copy Lokale Platte>Zweite Platte'));
    expect(ops('stop')).toBe(0);
    expect(ops('start')).toBe(0);
    await expectNothingLeftStopped(docker(), units);
  });

  it('a hold stops thinning in every target but not copying (CD27)', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    items.setSourceState(nextcloud.id, { lastSizeBytes: 100_000_000, holdBytes: 100_000_000 });
    expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe('warning');
    expect(of('copy')).toEqual(['copy Lokale Platte>Zweite Platte']);
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastSnapshotId: expect.any(String) });
    expect(forget).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  it('a direct backup clears copiedFrom', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    counted(nextcloud, lokal, ago(HOUR));
    counted(nextcloud, zweite, ago(2 * HOUR));
    pairs.setCopied(nextcloud.id, zweite.id, { targetId: lokal.id, stateAt: ago(2 * HOUR) });
    unreachable.set(lokal.id, undefined);
    expect(await run({ kind: 'target', targetId: zweite.id }, {}, 'schedule')).toBe('ok');
    expect(of('backup')).toEqual(['backup Zweite Platte']);
    expect(pairs.copied(nextcloud.id, zweite.id)).toBeNull();
    await expectNothingLeftStopped(docker(), units);
  });

  it('the limit changes during a copy: it starts again with the new one', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    counted(nextcloud, lokal, ago(HOUR));
    let limit: AbortController | null = null;
    const working = vi.fn<NonNullable<RunnerDeps['working']>>((_id, now) => {
      limit = now === null ? null : new AbortController();
      return limit?.signal ?? null;
    });
    copy.mockImplementationOnce(async (_dest, _source, _ids, _progress, signal) => {
      order.push('copy (abgebrochen)');
      targets.setUploadLimit(zweite.id, 20);
      limit!.abort(ABORT_BY_LIMIT);
      expect(signal!.aborted).toBe(true);
      throw new ResticError('copy', 'cancelled', 130, '');
    });
    expect(await run({ kind: 'target', targetId: zweite.id }, { working }, 'schedule')).toBe('ok');
    expect(copy).toHaveBeenCalledTimes(2);
    expect(stepsOf('limit_changed')).toMatchObject([
      { itemName: 'nextcloud', data: { targetName: 'Zweite Platte', fromMbit: null, toMbit: 20, copy: 1 } },
    ]);
    expect(working.mock.calls.map(([, now]) => now)).toEqual([
      { targetId: zweite.id, limitKib: null }, null, { targetId: zweite.id, limitKib: null }, null,
    ]);
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: 'ok' });
    expect(ops('stop')).toBe(0);
  });

  it('a cancel during the copy section: the container runs, the run is cancelled', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    copy.mockImplementationOnce(async (_dest, _source, _ids, _progress, signal) => {
      seen.push({ what: 'copy', states: stateNow() });
      controller.abort();
      expect(signal!.aborted).toBe(true);
      throw new ResticError('copy', 'cancelled', 130, '');
    });
    expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe('cancelled');
    expect(seen.map((one) => one.states.nextcloud)).toEqual(['exited', 'running']);
    expect(stepsOf('cancelled')).toMatchObject([{ itemName: 'nextcloud', data: { targetName: 'Zweite Platte', copy: 1 } }]);
    expect(docker().stateOf('nextcloud')).toBe('running');
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    // The pair stays as it was (its row is made before restic starts); nothing is finished after a cancel.
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: null, lastSnapshotId: null });
    expect(usedBytes).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  it('a stop of the app during the copy section: interrupted, the container runs', async () => {
    const nextcloud = container('nextcloud', [lokal, zweite]);
    copy.mockImplementationOnce(async (_dest, _source, _ids, _progress, signal) => {
      seen.push({ what: 'copy', states: stateNow() });
      stopController.abort(ABORT_BY_STOP);
      controller.abort(ABORT_BY_STOP);
      expect(signal!.aborted).toBe(true);
      throw new ResticError('copy', 'cancelled', 130, '');
    });
    expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe('interrupted');
    expect(seen.map((one) => one.states.nextcloud)).toEqual(['exited', 'running']);
    expect(stepsOf('interrupted')).toMatchObject([{ itemName: 'nextcloud', data: { targetName: 'Zweite Platte', copy: 1 } }]);
    expect(docker().stateOf('nextcloud')).toBe('running');
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    expect(pairs.get(nextcloud.id, zweite.id)).toMatchObject({ lastResult: null, lastSnapshotId: null });
    expect(usedBytes).not.toHaveBeenCalled();
    await expectNothingLeftStopped(docker(), units);
  });

  // --- first copies, the run `uploads`, Regel A (CD14) ---

  describe('first copies over the internet', () => {
    /** The queue's signal to make room, handed out right before restic starts a first copy (S1). */
    let yieldController: AbortController | null;
    const uploading = vi.fn<NonNullable<RunnerDeps['uploading']>>((_id, on) => {
      yieldController = on ? new AbortController() : null;
      return yieldController?.signal ?? null;
    });
    /** A copy that makes room after `packs` of `total` packs. */
    const makesRoom = (packs: number, total: number): Copy => async (dest, source, _ids, onProgress, signal) => {
      order.push(`copy ${nameAt(source)}>${nameAt(dest)}`);
      onProgress?.({ percent: packs / total, packsDone: packs, packsTotal: total });
      yieldController!.abort(ABORT_BY_YIELD);
      expect(signal!.aborted).toBe(true);
      throw new ResticError('copy', 'cancelled', 130, '');
    };
    const size = { size: vi.fn(async () => 1000) };

    beforeEach(() => {
      yieldController = null;
      uploading.mockClear();
    });

    it('a first copy makes room and goes on in the run uploads without stopping anything', async () => {
      const nextcloud = container('nextcloud', [lokal, box]);
      copy.mockImplementationOnce(makesRoom(3, 10));
      expect(await run({ kind: 'item', itemId: nextcloud.id }, { uploading, copySizes: size })).toBe('ok');
      expect(ops('stop')).toBe(1);
      expect(stepsOf('upload_paused')).toMatchObject([{ itemName: 'nextcloud', data: { targetName: 'Storage Box', reason: 'yield', copy: 1 } }]);
      expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ firstComplete: false, upload: { doneBytes: 300, totalBytes: 1000 } });
      expect(pairs.resumable()).toEqual([{ itemId: nextcloud.id, targetId: box.id }]);

      expect(await run({ kind: 'uploads' }, { uploading, copySizes: size }, 'schedule')).toBe('ok');
      expect(ops('stop')).toBe(1);
      expect(of('backup')).toEqual(['backup Lokale Platte']);
      expect(of('copy')).toEqual(['copy Lokale Platte>Storage Box', 'copy Lokale Platte>Storage Box']);
      expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ lastResult: 'ok', firstComplete: true });
      expect(pairs.resumable()).toEqual([]);
      await expectNothingLeftStopped(docker(), units);
    });

    it('the target of a begun first copy is not cleaned up (Regel A)', async () => {
      const nextcloud = container('nextcloud', [lokal, box]);
      counted(nextcloud, lokal, ago(HOUR));
      // Begun in an earlier run: 300 of 1000 bytes.
      pairs.ensure(nextcloud.id, box.id);
      pairs.setUpload(nextcloud.id, box.id, { doneBytes: 300, totalBytes: 1000, progressAt: ago(HOUR) });
      targets.setLastPrunedAt(box.id, OLD_PRUNE);
      // The source does not answer this time: the copy is refused, the first copy stays begun and unfinished.
      unreachable.set(lokal.id, undefined);
      expect(await run({ kind: 'target', targetId: box.id }, {}, 'schedule')).toBe('error');
      expect(stepsOf('copy_first_refused')).toHaveLength(1);
      expect(stepsOf('prune_deferred')).toMatchObject([{ data: { targetName: 'Storage Box' } }]);
      expect(prune).not.toHaveBeenCalled();
      expect(ops('stop')).toBe(0);
      await expectNothingLeftStopped(docker(), units);
    });

    it('a first copy that makes room every night arrives', async () => {
      const nextcloud = container('nextcloud', [lokal, box]);
      const state = counted(nextcloud, lokal, ago(HOUR));
      const progress: number[] = [];
      const restic: string[][] = [];

      // Night 1: the scheduled run of the Box begins the first copy; after 3 of 10 packs it makes room.
      copy.mockImplementationOnce(makesRoom(3, 10));
      expect(await run({ kind: 'target', targetId: box.id }, { uploading, copySizes: size }, 'schedule')).toBe('ok');
      progress.push(pairs.get(nextcloud.id, box.id)!.upload!.doneBytes);
      restic.push(order.splice(0));

      // Night 2: the run `uploads` goes on with a plain copy (restic counts only the packs still missing); room again.
      advance(24 * HOUR);
      copy.mockImplementationOnce(makesRoom(3, 7));
      expect(await run({ kind: 'uploads' }, { uploading, copySizes: size }, 'schedule')).toBe('ok');
      progress.push(pairs.get(nextcloud.id, box.id)!.upload!.doneBytes);
      restic.push(order.splice(0));

      // Night 3: it arrives.
      advance(24 * HOUR);
      expect(await run({ kind: 'uploads' }, { uploading, copySizes: size }, 'schedule')).toBe('ok');
      restic.push(order.splice(0));

      // Each attempt is a plain `copy` of the same state; before it only the opening and the lists, nothing else.
      expect(copy.mock.calls.map((call) => call[2])).toEqual([[state], [state], [state]]);
      for (const night of restic) {
        const before = night.slice(0, night.findIndex((line) => line.startsWith('copy ')));
        expect(before.every((line) => /^(check|unlock|listStates) /.test(line))).toBe(true);
      }
      // CL4: the stored progress never goes back.
      expect(progress).toEqual([300, 600]);
      const copied = statesAt(repoOf(box)).find((one) => one.original === state)!;
      expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ lastResult: 'ok', firstComplete: true, lastSnapshotId: copied.id });
      expect(pairs.copied(nextcloud.id, box.id)).toEqual({ targetId: lokal.id, stateAt: copied.time });
      expect(ops('stop')).toBe(0);
      await expectNothingLeftStopped(docker(), units);
    });

    it('uploads: the source has no counting state any more: copy_waiting_source, nothing stopped', async () => {
      const nextcloud = container('nextcloud', [lokal, box]);
      counted(nextcloud, lokal, ago(HOUR));
      // Its state was removed from the source („Stände löschen“): the pair still names it, the list does not.
      repos.set(lokal.location, []);
      pairs.ensure(nextcloud.id, box.id);
      pairs.setUpload(nextcloud.id, box.id, { doneBytes: 300, totalBytes: 1000, progressAt: ago(HOUR) });
      expect(await run({ kind: 'uploads' }, { uploading }, 'schedule')).toBe('ok');
      expect(stepsOf('copy_waiting_source')).toMatchObject([
        { itemName: 'nextcloud', level: 'info', data: { sourceName: 'Lokale Platte', targetName: 'Storage Box', targetKind: 'storagebox' } },
      ]);
      // The source answered: it has no state, it is not „unreachable" (Review 11 M2).
      expect(stepsOf('copy_waiting_source')[0]!.data).not.toHaveProperty('unreachable');
      expect(copy).not.toHaveBeenCalled();
      expect(ops('stop')).toBe(0);
      expect(backup).not.toHaveBeenCalled();
      await expectNothingLeftStopped(docker(), units);
    });

    it('uploads: the source does not answer: copy_waiting_source with unreachable, nothing stopped', async () => {
      const nextcloud = container('nextcloud', [lokal, box]);
      counted(nextcloud, lokal, ago(HOUR));
      pairs.ensure(nextcloud.id, box.id);
      pairs.setUpload(nextcloud.id, box.id, { doneBytes: 300, totalBytes: 1000, progressAt: ago(HOUR) });
      unreachable.set(lokal.id, undefined);
      expect(await run({ kind: 'uploads' }, { uploading }, 'schedule')).toBe('ok');
      expect(stepsOf('copy_waiting_source')).toMatchObject([{
        itemName: 'nextcloud', level: 'info',
        data: { sourceName: 'Lokale Platte', targetName: 'Storage Box', targetKind: 'storagebox', unreachable: 1 },
      }]);
      // CP52: the source gets no step of its own, and no missedAt.
      expect(stepsOf('target_unreachable')).toEqual([]);
      expect(targets.get(lokal.id)!.missedAt).toBeNull();
      expect(copy).not.toHaveBeenCalled();
      expect(ops('stop')).toBe(0);
      expect(ops('start')).toBe(0);
      expect(backup).not.toHaveBeenCalled();
      expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ upload: { doneBytes: 300 } });
      await expectNothingLeftStopped(docker(), units);
    });

    it('M2: a limit changed while the size of a first copy is read counts for that copy', async () => {
      const nextcloud = container('nextcloud', [lokal, box]);
      counted(nextcloud, lokal, ago(HOUR));
      // The size takes its time; meanwhile the owner sets 5 Mbit/s for the Box.
      const slow = { size: vi.fn(async () => {
        targets.setUploadLimit(box.id, 5);
        return 1000;
      }) };
      const working = vi.fn<NonNullable<RunnerDeps['working']>>(() => null);
      const access = (where: Target): RepoAccess => ({
        ...repoOf(where), ...(where.uploadLimitMbit === null ? {} : { limitUploadKib: where.uploadLimitMbit * 100 }),
      });
      const targetService = { access, check, withTwoTargets: withTwoTargets as TargetService['withTwoTargets'] };
      expect(await run({ kind: 'target', targetId: box.id }, { uploading, copySizes: slow, working, targetService }, 'schedule')).toBe('ok');
      // The queue hears the new limit right before restic, and restic runs with it.
      expect(working.mock.calls.map(([, now]) => now)).toEqual([{ targetId: box.id, limitKib: 500 }, null]);
      expect(withTwoTargets.mock.calls.map((call) => call[1].uploadLimitMbit)).toEqual([5]);
      expect(copy).toHaveBeenCalledTimes(1);
      expect(stepsOf('limit_changed')).toEqual([]);
      expect(ops('stop')).toBe(0);
      await expectNothingLeftStopped(docker(), units);
    });

    for (const how of ['cancel', 'stop'] as const) {
      it(`M3: a ${how === 'cancel' ? 'cancel' : 'stop of the app'} while the run waits for the size of a first copy ends the run at once`, async () => {
        const nextcloud = container('nextcloud', [lokal, box]);
        counted(nextcloud, lokal, ago(HOUR));
        // A `stats` that does not end (in line behind others, or slow): the run must not wait for it.
        const hanging = { size: vi.fn(() => {
          setTimeout(() => {
            if (how === 'stop') stopController.abort(ABORT_BY_STOP);
            controller.abort(how === 'stop' ? ABORT_BY_STOP : undefined);
          }, 0);
          return new Promise<number | null>(() => {});
        }) };
        expect(await run({ kind: 'target', targetId: box.id }, { uploading, copySizes: hanging }, 'schedule'))
          .toBe(how === 'cancel' ? 'cancelled' : 'interrupted');
        expect(hanging.size).toHaveBeenCalledTimes(1);
        expect(copy).not.toHaveBeenCalled();
        // As for an abort right before restic: a cancel pauses the first copy, a stop interrupts it; the pair keeps its state.
        if (how === 'cancel') expect(stepsOf('upload_paused')).toMatchObject([{ itemName: 'nextcloud', data: { reason: 'cancelled', copy: 1 } }]);
        else expect(stepsOf('interrupted')).toMatchObject([{ itemName: 'nextcloud', data: { targetName: 'Storage Box', copy: 1 } }]);
        expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ lastSnapshotId: null, firstComplete: false });
        expect(ops('stop')).toBe(0);
        await expectNothingLeftStopped(docker(), units);
      });
    }

    it('M4: uploads that cannot copy tells the queue it tried the pair (waiting, and the target is the source now)', async () => {
      const nextcloud = container('nextcloud', [lokal, box]);
      counted(nextcloud, lokal, ago(HOUR));
      repos.set(lokal.location, []);
      pairs.ensure(nextcloud.id, box.id);
      pairs.setUpload(nextcloud.id, box.id, { doneBytes: 300, totalBytes: 1000, progressAt: ago(HOUR) });
      const tried = vi.fn<NonNullable<RunnerDeps['tried']>>();
      expect(await run({ kind: 'uploads' }, { uploading, tried }, 'schedule')).toBe('ok');
      expect(stepsOf('copy_waiting_source')).toHaveLength(1);
      expect(tried.mock.calls.map(([, pair]) => pair)).toEqual([{ itemId: nextcloud.id, targetId: box.id }]);

      // The Lokale Platte unticked: the Box is the source now (CP42), nothing to copy, tried all the same.
      tried.mockClear();
      items.update(nextcloud.id, { targetIds: [box.id] });
      expect(await run({ kind: 'uploads' }, { uploading, tried }, 'schedule')).toBe('ok');
      expect(stepsOf('copy_waiting_source')).toEqual([]);
      expect(tried.mock.calls.map(([, pair]) => pair)).toEqual([{ itemId: nextcloud.id, targetId: box.id }]);
      expect(copy).not.toHaveBeenCalled();
      expect(ops('stop')).toBe(0);
      await expectNothingLeftStopped(docker(), units);
    });

    it('M5: uploads with a store that cannot be read: the failure once, the begun pair red, nothing copied', async () => {
      const nextcloud = container('nextcloud', [lokal, box]);
      counted(nextcloud, lokal, ago(HOUR));
      pairs.ensure(nextcloud.id, box.id);
      pairs.setUpload(nextcloud.id, box.id, { doneBytes: 300, totalBytes: 1000, progressAt: ago(HOUR) });
      expect(await run({ kind: 'uploads' }, { uploading, pairs: brokenPairs(nextcloud.id, lokal.id) }, 'schedule')).toBe('error');
      expect(stepsOf('backup_failed')).toMatchObject([{ itemName: 'nextcloud', level: 'error', data: { reason: 'other' } }]);
      expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ lastResult: 'error', upload: { doneBytes: 300 } });
      expect(copy).not.toHaveBeenCalled();
      expect(ops('stop')).toBe(0);
      await expectNothingLeftStopped(docker(), units);
    });

    it('M6: uploads, the source answers but its list cannot be read: copy_waiting_source with unreachable', async () => {
      const nextcloud = container('nextcloud', [lokal, box]);
      counted(nextcloud, lokal, ago(HOUR));
      pairs.ensure(nextcloud.id, box.id);
      pairs.setUpload(nextcloud.id, box.id, { doneBytes: 300, totalBytes: 1000, progressAt: ago(HOUR) });
      listStates.mockImplementationOnce(async () => {
        throw new ResticError('snapshots', 'timed_out', null, '');
      });
      expect(await run({ kind: 'uploads' }, { uploading }, 'schedule')).toBe('ok');
      expect(of('check')).toContain('check Lokale Platte');
      expect(stepsOf('copy_waiting_source')).toMatchObject([{ itemName: 'nextcloud', data: { sourceName: 'Lokale Platte', unreachable: 1 } }]);
      expect(copy).not.toHaveBeenCalled();
      expect(ops('stop')).toBe(0);
      await expectNothingLeftStopped(docker(), units);
    });

    /** Nextcloud needs MariaDB; both tick the Lokale Platte and the Box; their first copy into the Box is begun. */
    function begunGroup(): { a: string; b: string } {
      const nextcloud = container('nextcloud', [lokal, box]);
      const mariadb = container('mariadb', [lokal, box]);
      containers.setNeedsByName('nextcloud', ['mariadb']);
      const a = counted(nextcloud, lokal, ago(HOUR));
      const b = counted(mariadb, lokal, ago(HOUR));
      for (const one of [nextcloud, mariadb]) {
        pairs.ensure(one.id, box.id);
        pairs.setUpload(one.id, box.id, { doneBytes: 300, totalBytes: 1000, progressAt: ago(HOUR) });
      }
      return { a, b };
    }

    it('uploads: a begun first copy of a group goes on in one call', async () => {
      const { a, b } = begunGroup();
      expect(await run({ kind: 'uploads' }, { uploading, copySizes: size }, 'schedule')).toBe('ok');
      // CD8, K8: both states of the group in one call, so that the Box holds both or neither.
      expect(copy).toHaveBeenCalledTimes(1);
      expect([...copy.mock.calls[0]![2]].sort()).toEqual([a, b].sort());
      expect(pairs.resumable()).toEqual([]);
      expect(ops('stop')).toBe(0);
      expect(ops('start')).toBe(0);
      await expectNothingLeftStopped(docker(), units);
    });

    it('uploads without the access to Docker: each begun first copy on its own, one log line, nothing stopped', async () => {
      const { a, b } = begunGroup();
      expect(await run({ kind: 'uploads' }, { uploading, copySizes: size, docker: undefined }, 'schedule')).toBe('ok');
      expect(copy.mock.calls.map((call) => call[2]).sort()).toEqual([[a], [b]].sort());
      expect(logs.filter((line) => line.includes('Gruppen der Container nicht bekannt'))).toHaveLength(1);
      expect(ops('stop')).toBe(0);
      await expectNothingLeftStopped(docker(), units);
    });

    it('a folder made room before the copy section: no first copy begins, the ordinary copies run, no finishTarget', async () => {
      const dokumente = folder('Dokumente', [box]);
      const nextcloud = container('nextcloud', [lokal, zweite, box]);
      // The folder's first upload into the Box makes room.
      backup.mockImplementationOnce(async (repo) => {
        order.push(`backup ${nameAt(repo)}`);
        yieldController!.abort(ABORT_BY_YIELD);
        throw new ResticError('backup', 'cancelled', 130, '');
      });
      expect(await run(all, { uploading, copySizes: size })).toBe('ok');
      expect(stepsOf('upload_paused')).toMatchObject([{ itemName: 'Dokumente', data: { targetName: 'Storage Box' } }]);
      // The container is still backed up into its source, once stopped, and its ordinary copy runs.
      expect(of('backup')).toEqual(['backup Storage Box', 'backup Lokale Platte']);
      expect(of('copy')).toEqual(['copy Lokale Platte>Zweite Platte']);
      // Its first copy into the Box never began: it is not resumable, it waits for the next run of the Box.
      expect(pairs.get(nextcloud.id, box.id)).toBeNull();
      expect(pairs.resumable()).toEqual([{ itemId: dokumente.id, targetId: box.id }]);
      // No finishTarget after making room.
      expect(forget).not.toHaveBeenCalled();
      expect(usedBytes).not.toHaveBeenCalled();
      expect(ops('stop')).toBe(1);
      expect(ops('start')).toBe(1);
      await expectNothingLeftStopped(docker(), units);
    });
  });
});
