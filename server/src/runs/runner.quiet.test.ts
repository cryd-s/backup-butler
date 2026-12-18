import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunScope, RunStep, RunTrigger, TargetKind } from '../api-types.ts';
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
import type { PairKey } from '../store/pairs.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { runBackup, type RunnerDeps } from './runner.ts';

// K1 (Frage 5 of the delivery „Google Drive“, answered 4.12.2026: „Ja, in Ruhe lassen“): the first backup or copy into
// a Google Drive that ends upload_limit or target_full closes that target for the rest of the run. Every later pair
// there is entered at once as the refused one was, restic is not started for it, nothing is stopped for it, and at the
// end the target is neither thinned, cleaned up nor measured. Every other kind stays as it was. The stand-in of restic
// keeps the states of each target in memory and writes every call into `order`.

type Backup = ResticClient['backup'];
type Copy = ResticClient['copy'];
type ListStates = ResticClient['listStates'];
type Refusal = 'upload_limit' | 'target_full';

const START = '2026-12-04T03:00:00.000Z';
const OLD_PRUNE = '2026-01-01T00:00:00.000Z';
const EARLIER = '2026-12-03T03:00:00.000Z';
const HOUR = 3_600_000;
const all: RunScope = { kind: 'all' };

describe('runBackup: Google Drive takes nothing more, the run leaves it alone (K1)', () => {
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
  let repos: Map<string, SnapshotInfo[]>;
  let seq: number;
  /** Every call of the stand-in of restic: `<method> <target>` (copy: `copy <Q>><T>`). */
  let order: string[];
  /** Which target refuses from which of its backups (or copies) on, counted from 1, with which kind. */
  let refusing: Map<string, { kind: Refusal; from: number; copy?: true }>;
  let tried: PairKey[];
  let backup: Mock<Backup>;
  let copy: Mock<Copy>;
  let listStates: Mock<ListStates>;
  let check: Mock<TargetService['check']>;
  let withTwoTargets: Mock<TargetService['withTwoTargets']>;

  let lokal: Target;
  let drive: Target;
  let box: Target;

  const now = (): Date => t;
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
  const newId = (): string => createHash('sha256').update(`state-${++seq}`).digest('hex');
  const of = (method: string): string[] => order.filter((line) => line.startsWith(`${method} `));
  /** Every call at the target, but the check and the unlock at the start of the run. */
  const workAt = (name: string): string[] => order.filter((line) => line.includes(name) && !line.startsWith('unlock '));
  /** The steps that name the target, as code and data. */
  const stepsAt = (name: string): [string, RunStep['data']][] =>
    steps().filter((s) => s.data['targetName'] === name).map((s) => [s.code, s.data]);
  /** How often the target refused so far, and the calls it got. */
  const counts = new Map<string, number>();

  function addTarget(name: string, kind: TargetKind, dir?: string): Target {
    const made = targets.add({
      name, kind, ...(dir === undefined ? {} : { location: path.join(tmp, dir) }), repoId: createHash('sha256').update(name).digest('hex'),
    });
    targets.setLastPrunedAt(made.id, START);
    return targets.get(made.id)!;
  }

  /** A folder that was backed up into each target before (not a first upload): ok, with a last success. */
  function folder(name: string, on: Target[]): Item {
    const dir = path.join(shares, name);
    fs.mkdirSync(dir, { recursive: true });
    const made = items.addFolder(dir, [], on.map((where) => where.id));
    for (const where of on) {
      pairs.ensure(made.id, where.id);
      pairs.update(made.id, where.id, { lastResult: 'ok', lastSuccessAt: EARLIER, firstComplete: true });
    }
    return made;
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
  function counted(item: Item, where: Target, time: string): string {
    const id = newId();
    statesAt(repoOf(where)).push({
      id, time, tags: [item.kind === 'docker' ? 'kind-docker' : 'kind-folder', `item-${item.id}`], paths: ['/data'], host: 'homeserver',
      summary: null,
    });
    pairs.ensure(item.id, where.id);
    pairs.update(item.id, where.id, { lastResult: 'ok', lastSuccessAt: time, lastSnapshotId: id, firstComplete: true });
    return id;
  }

  /** The refusal of restic after its retries, as client.ts throws it (Google's kind, no limit). */
  function refuses(where: Target, kind: Refusal, from = 1, asCopy = false): void {
    refusing.set(where.location, { kind, from, ...(asCopy ? { copy: true as const } : {}) });
  }

  /** Throws when the target refuses this call. */
  function maybeRefuse(repo: RepoAccess, command: 'backup' | 'copy'): void {
    const refusal = refusing.get(repo.location);
    if (refusal === undefined || (refusal.copy === true) !== (command === 'copy')) return;
    const key = `${command} ${repo.location}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count >= refusal.from) throw new ResticError(command, refusal.kind, 1, 'Fatal: unable to save snapshot');
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: { access: vi.fn<TargetService['access']>((where) => repoOf(where)), check, withTwoTargets: withTwoTargets as TargetService['withTwoTargets'] },
      restic: {
        backup, copy, listStates,
        unlock: vi.fn(async (repo: RepoAccess) => void order.push(`unlock ${nameAt(repo)}`)),
        usedBytes: vi.fn(async (repo: RepoAccess) => {
          order.push(`usedBytes ${nameAt(repo)}`);
          return 5000;
        }),
        forget: vi.fn(async (repo: RepoAccess) => {
          order.push(`forget ${nameAt(repo)}`);
          return { removed: 0, kept: 1 };
        }),
        prune: vi.fn(async (repo: RepoAccess) => {
          order.push(`prune ${nameAt(repo)}`);
          return { freedBytes: 0 };
        }),
        snapshots: vi.fn(async (repo: RepoAccess) => {
          order.push(`snapshots ${nameAt(repo)}`);
          return statesAt(repo);
        }),
      },
      serverName: 'homeserver', configDir, sharesRoot: shares, events: hub, now, log: (line) => void logs.push(line),
      tried: (_id, pair) => void tried.push(pair),
      docker: dockerDeps(),
      ...patch,
    };
  }

  async function run(scope: RunScope = all, trigger: RunTrigger = 'manual', patch: Partial<RunnerDeps> = {}) {
    if (fake === null) await noteRunning(docker());
    runId = runs.add(trigger, scope);
    return runBackup(deps(patch), runId, { scope, trigger }, controller.signal, stopController.signal);
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-quiet-'));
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
    refusing = new Map();
    counts.clear();
    tried = [];
    // The order of the runs: Lokale Platte (in the house), then Google Drive (older), then the Storage Box.
    drive = addTarget('Google Drive', 'gdrive');
    box = addTarget('Storage Box', 'storagebox');
    lokal = addTarget('Lokale Platte', 'local', 'lokal');
    backup = vi.fn<Backup>(async (repo, request) => {
      order.push(`backup ${nameAt(repo)}`);
      maybeRefuse(repo, 'backup');
      const id = newId();
      statesAt(repo).push({ id, time: t.toISOString(), tags: request.tags, paths: request.paths, host: request.host, summary: null });
      const outcome: BackupOutcome = {
        snapshotId: id, newBytes: 1024, totalBytes: 4096, files: 3, durationSeconds: 2, unreadable: [], complete: true,
      };
      return outcome;
    });
    copy = vi.fn<Copy>(async (dest, source, ids): Promise<CopyOutcome> => {
      order.push(`copy ${nameAt(source)}>${nameAt(dest)}`);
      maybeRefuse(dest, 'copy');
      const saved: CopyOutcome['saved'] = [];
      for (const id of ids) {
        const from = statesAt(source).find((state) => state.id === id);
        if (from === undefined) throw new ResticError('copy', 'other', 1, '');
        const made = newId();
        statesAt(dest).push({ ...from, id: made, original: id });
        saved.push({ id8: made.slice(0, 8), sourceId8: id.slice(0, 8) });
      }
      return { saved };
    });
    listStates = vi.fn<ListStates>(async (repo, tags) => statesAt(repo).filter((state) => tags.every((tag) => state.tags.includes(tag))));
    check = vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: 1000, totalBytes: 2000 }));
    withTwoTargets = vi.fn(async (source: Target, dest: Target, call: (dest: RepoAccess, source: RepoAccess) => Promise<unknown>) =>
      call(repoOf(dest), repoOf(source))) as unknown as Mock<TargetService['withTwoTargets']>;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(hangingFileCalls()).toBe(0);
  });

  // --- folders ---

  it.each(['upload_limit', 'target_full'] as const)(
    'three folders into Google Drive, the first refused with %s: restic once, the others entered at once, nothing at the end',
    async (kind) => {
      const fotos = folder('Fotos', [drive]);
      const dokumente = folder('Dokumente', [drive]);
      const musik = folder('Musik', [drive]);
      // Its own scheduled run: a clean-up would be due, and the end of the run would measure it.
      targets.setLastPrunedAt(drive.id, OLD_PRUNE);
      refuses(drive, kind);
      expect(await run({ kind: 'target', targetId: drive.id }, 'schedule')).toBe('error');
      expect(of('backup')).toEqual(['backup Google Drive']);
      expect(workAt('Google Drive')).toEqual(['backup Google Drive']);
      // The same step, with the same reason and the same data, for each folder; only the first began.
      const failed = { reason: kind, targetName: 'Google Drive' };
      expect(stepsOf('backup_failed').map((s) => [s.itemName, s.level, s.data, s.detail])).toEqual([
        ['Fotos', 'error', failed, null], ['Dokumente', 'error', failed, null], ['Musik', 'error', failed, null],
      ]);
      expect(steps().map((s) => s.code)).toEqual(['backup_started', 'backup_failed', 'backup_failed', 'backup_failed']);
      for (const item of [fotos, dokumente, musik]) {
        expect(pairs.get(item.id, drive.id)).toMatchObject({ lastResult: 'error', lastSuccessAt: EARLIER, firstComplete: true });
      }
      // Nothing was measured: „Belegt“ stays unknown.
      expect(targets.get(drive.id)!.usedBytes).toBeNull();
    },
  );

  it('the first folder succeeds, the second is refused: the first stays a success, the third is entered without restic, nothing thinned or measured', async () => {
    const fotos = folder('Fotos', [drive]);
    const dokumente = folder('Dokumente', [drive]);
    const musik = folder('Musik', [drive]);
    targets.setLastPrunedAt(drive.id, OLD_PRUNE);
    refuses(drive, 'upload_limit', 2);
    expect(await run({ kind: 'target', targetId: drive.id }, 'schedule')).toBe('error');
    expect(workAt('Google Drive')).toEqual(['backup Google Drive', 'backup Google Drive']);
    expect(pairs.get(fotos.id, drive.id)).toMatchObject({ lastResult: 'ok', lastSuccessAt: START });
    expect(pairs.get(dokumente.id, drive.id)).toMatchObject({ lastResult: 'error', lastSuccessAt: EARLIER });
    expect(pairs.get(musik.id, drive.id)).toMatchObject({ lastResult: 'error', lastSuccessAt: EARLIER });
    expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data])).toEqual([
      ['Dokumente', { reason: 'upload_limit', targetName: 'Google Drive' }],
      ['Musik', { reason: 'upload_limit', targetName: 'Google Drive' }],
    ]);
    // No removal of old states (it would have waited about 10 minutes), no step and no warning about it.
    expect(steps().map((s) => s.code)).toEqual([
      'backup_started', 'backup_done', 'backup_started', 'backup_failed', 'backup_failed',
    ]);
  });

  it('two targets: Google Drive refuses at the first folder, the local one gets every folder and is thinned, cleaned up and measured', async () => {
    const fotos = folder('Fotos', [lokal, drive]);
    const dokumente = folder('Dokumente', [lokal, drive]);
    const musik = folder('Musik', [lokal, drive]);
    targets.setLastPrunedAt(lokal.id, OLD_PRUNE);
    refuses(drive, 'target_full');
    expect(await run()).toBe('error');
    expect(workAt('Lokale Platte')).toEqual([
      'backup Lokale Platte', 'backup Lokale Platte', 'backup Lokale Platte',
      'forget Lokale Platte', 'forget Lokale Platte', 'forget Lokale Platte',
      'snapshots Lokale Platte', 'prune Lokale Platte', 'usedBytes Lokale Platte', 'snapshots Lokale Platte',
    ]);
    expect(workAt('Google Drive')).toEqual(['backup Google Drive']);
    for (const item of [fotos, dokumente, musik]) {
      expect(pairs.get(item.id, lokal.id)).toMatchObject({ lastResult: 'ok', lastSuccessAt: START });
      expect(pairs.get(item.id, drive.id)).toMatchObject({ lastResult: 'error', lastSuccessAt: EARLIER });
    }
    expect(stepsOf('pruned')).toHaveLength(1);
    expect(stepsAt('Google Drive').map(([code]) => code)).toEqual(['backup_started', 'backup_failed', 'backup_failed', 'backup_failed']);
  });

  it.each([
    ['onedrive', 'target_full'], ['storagebox', 'target_full'], ['onedrive', 'upload_limit'],
  ] as const)('a target of kind %s that refuses with %s: unchanged, every folder is tried and the target is measured', async (kind, refusal) => {
    const other = addTarget('Anderes Ziel', kind);
    folder('Fotos', [other]);
    folder('Dokumente', [other]);
    folder('Musik', [other]);
    refuses(other, refusal);
    expect(await run()).toBe('error');
    expect(of('backup')).toEqual(['backup Anderes Ziel', 'backup Anderes Ziel', 'backup Anderes Ziel']);
    expect(of('usedBytes')).toEqual(['usedBytes Anderes Ziel']);
    // Google's daily limit means nothing at another kind (reasonOf).
    const reason = refusal === 'upload_limit' ? 'other' : refusal;
    expect(stepsOf('backup_failed').map((s) => s.data)).toEqual(Array(3).fill({ reason, targetName: 'Anderes Ziel' }));
    expect(stepsOf('backup_started')).toHaveLength(3);
  });

  // Review M1: at a Google Drive „no space left on device" cannot come from Google: it is the server's own disk (restic's
  // cache or its temporary files). Only Google's own words close the target.
  it('a backup into Google Drive that fails only with „no space left on device“ closes nothing: the next folder is tried', async () => {
    folder('Fotos', [drive]);
    folder('Dokumente', [drive]);
    folder('Musik', [drive]);
    let calls = 0;
    backup.mockImplementation(async (repo) => {
      order.push(`backup ${nameAt(repo)}`);
      calls += 1;
      if (calls === 1) {
        throw new ResticError('backup', 'target_full', 1, 'Fatal: unable to save snapshot: write /config/cache/abc: no space left on device');
      }
      throw new ResticError('backup', 'locked', 11, '');
    });
    expect(await run()).toBe('error');
    expect(of('backup')).toEqual(['backup Google Drive', 'backup Google Drive', 'backup Google Drive']);
    // The step of the failed folder keeps its reason; the others are their own failures, not the closing one.
    expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data['reason']])).toEqual([
      ['Fotos', 'target_full'], ['Dokumente', 'locked'], ['Musik', 'locked'],
    ]);
  });

  it('with Google\'s own words beside „no space left on device“ the Google Drive is closed as before', async () => {
    folder('Fotos', [drive]);
    folder('Dokumente', [drive]);
    backup.mockImplementation(async (repo) => {
      order.push(`backup ${nameAt(repo)}`);
      throw new ResticError('backup', 'target_full', 1, [
        'rclone: googleapi: Error 403: The user\'s Drive storage quota has been exceeded., storageQuotaExceeded',
        'Fatal: unable to save snapshot: no space left on device',
      ].join('\n'));
    });
    expect(await run()).toBe('error');
    expect(of('backup')).toEqual(['backup Google Drive']);
    expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data['reason']])).toEqual([['Fotos', 'target_full'], ['Dokumente', 'target_full']]);
  });

  it('a copy into Google Drive that fails only with „no space left on device“ closes nothing: the next copy is tried', async () => {
    const nextcloud = container('nextcloud', [lokal, drive]);
    const mariadb = container('mariadb', [lokal, drive]);
    counted(nextcloud, drive, ago(48 * HOUR));
    counted(mariadb, drive, ago(48 * HOUR));
    copy.mockImplementation(async (dest, source) => {
      order.push(`copy ${nameAt(source)}>${nameAt(dest)}`);
      throw new ResticError('copy', 'target_full', 1, 'Fatal: write /tmp/restic-temp-pack-123: no space left on device');
    });
    expect(await run()).toBe('error');
    expect(of('copy')).toEqual(['copy Lokale Platte>Google Drive', 'copy Lokale Platte>Google Drive']);
    expect(stepsOf('copy_failed').map((s) => [s.itemName, s.data['reason']])).toEqual([['nextcloud', 'target_full'], ['mariadb', 'target_full']]);
    await expectNothingLeftStopped(docker(), units);
  });

  it('another refusal of Google Drive (locked) closes nothing: every folder is tried', async () => {
    folder('Fotos', [drive]);
    folder('Dokumente', [drive]);
    backup.mockImplementation(async (repo) => {
      order.push(`backup ${nameAt(repo)}`);
      throw new ResticError('backup', 'locked', 11, '');
    });
    expect(await run()).toBe('error');
    expect(of('backup')).toEqual(['backup Google Drive', 'backup Google Drive']);
    expect(of('usedBytes')).toEqual(['usedBytes Google Drive']);
  });

  it('a second run (a new runner on the same store) calls restic again for that target', async () => {
    folder('Fotos', [drive]);
    folder('Dokumente', [drive]);
    refuses(drive, 'upload_limit');
    expect(await run()).toBe('error');
    expect(of('backup')).toEqual(['backup Google Drive']);
    // The next night Google takes it again.
    refusing.clear();
    order = [];
    expect(await run()).toBe('ok');
    expect(of('backup')).toEqual(['backup Google Drive', 'backup Google Drive']);
    expect(of('usedBytes')).toEqual(['usedBytes Google Drive']);
  });

  it('a first upload into the closed target in a scheduled run: entered, told tried, its progress kept', async () => {
    folder('Fotos', [drive]);
    const neu = folder('Neu', [drive]);
    pairs.update(neu.id, drive.id, { firstComplete: false, lastResult: null, lastSuccessAt: null });
    pairs.setUpload(neu.id, drive.id, { doneBytes: 1_000_000, totalBytes: 5_000_000 });
    const before = pairs.get(neu.id, drive.id)!;
    refuses(drive, 'upload_limit');
    expect(await run({ kind: 'target', targetId: drive.id }, 'schedule')).toBe('error');
    expect(of('backup')).toEqual(['backup Google Drive']);
    expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data])).toEqual([
      ['Fotos', { reason: 'upload_limit', targetName: 'Google Drive' }],
      ['Neu', { reason: 'upload_limit', targetName: 'Google Drive' }],
    ]);
    // The queue hears that it had its turn: no run „Hochladen fortgesetzt“ right after this one.
    expect(tried).toEqual([{ itemId: neu.id, targetId: drive.id }]);
    expect(pairs.get(neu.id, drive.id)).toEqual({ ...before, lastResult: 'error' });
  });

  it('the run „Hochladen fortgesetzt“: after the first refusal the other first uploads there are not started and nothing new is entered', async () => {
    const fotos = folder('Fotos', [drive]);
    const neu = folder('Neu', [drive]);
    for (const item of [fotos, neu]) {
      pairs.update(item.id, drive.id, { firstComplete: false, lastResult: null, lastSuccessAt: null });
      pairs.setUpload(item.id, drive.id, { doneBytes: 1_000_000, totalBytes: 5_000_000 });
    }
    const before = pairs.get(neu.id, drive.id)!;
    refuses(drive, 'upload_limit');
    expect(await run({ kind: 'uploads' }, 'resume')).toBe('error');
    expect(of('backup')).toEqual(['backup Google Drive']);
    expect(stepsOf('backup_failed').map((s) => s.itemName)).toEqual(['Fotos']);
    expect(steps().filter((s) => s.itemName === 'Neu')).toEqual([]);
    expect(pairs.get(neu.id, drive.id)).toEqual(before);
  });

  // --- containers (Teil 5: the course in the hold) ---

  it('a container whose only target is the closed Google Drive: nothing stopped, its pair red with the reason', async () => {
    folder('Fotos', [drive]);
    const nextcloud = container('nextcloud', [drive]);
    counted(nextcloud, drive, ago(48 * HOUR));
    refuses(drive, 'upload_limit');
    expect(await run()).toBe('error');
    expect(ops('stop')).toBe(0);
    expect(ops('start')).toBe(0);
    expect(of('backup')).toEqual(['backup Google Drive']);
    expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data, s.detail])).toEqual([
      ['Fotos', { reason: 'upload_limit', targetName: 'Google Drive' }, null],
      ['nextcloud', { reason: 'upload_limit', targetName: 'Google Drive' }, null],
    ]);
    expect(pairs.get(nextcloud.id, drive.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: expect.any(String) });
    expect(workAt('Google Drive')).toEqual(['backup Google Drive']);
    await expectNothingLeftStopped(docker(), units);
  });

  it('the closed Google Drive as the source of a container: failed at the target without a try, directly into the next target Regel E allows, one stop', async () => {
    folder('Fotos', [drive]);
    // Both over the internet: Google Drive (older) is the source; the Storage Box has a complete state (Regel E).
    const nextcloud = container('nextcloud', [drive, box]);
    counted(nextcloud, drive, ago(48 * HOUR));
    counted(nextcloud, box, ago(48 * HOUR));
    refuses(drive, 'target_full');
    expect(await run()).toBe('error');
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    expect(of('backup')).toEqual(['backup Google Drive', 'backup Storage Box']);
    expect(of('copy')).toEqual([]);
    expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data])).toEqual([
      ['Fotos', { reason: 'target_full', targetName: 'Google Drive' }],
      ['nextcloud', { reason: 'target_full', targetName: 'Google Drive' }],
    ]);
    expect(stepsOf('copy_direct')).toMatchObject([
      { itemName: 'nextcloud', data: { sourceName: 'Google Drive', targetName: 'Storage Box', reason: 'source_failed' } },
    ]);
    expect(pairs.get(nextcloud.id, drive.id)).toMatchObject({ lastResult: 'error' });
    expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ lastResult: 'ok', lastSuccessAt: START });
    expect(workAt('Google Drive')).toEqual(['backup Google Drive']);
    await expectNothingLeftStopped(docker(), units);
  });

  it('a container with the local source and the closed Google Drive: stopped once for the local target, the copy into Google Drive not started', async () => {
    folder('Fotos', [drive]);
    const nextcloud = container('nextcloud', [lokal, drive]);
    counted(nextcloud, drive, ago(48 * HOUR));
    refuses(drive, 'upload_limit');
    expect(await run()).toBe('error');
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    expect(of('backup')).toEqual(['backup Google Drive', 'backup Lokale Platte']);
    expect(copy).not.toHaveBeenCalled();
    expect(stepsOf('copy_failed').map((s) => [s.itemName, s.level, s.data, s.detail])).toEqual([[
      'nextcloud', 'error',
      { sourceName: 'Lokale Platte', targetKind: 'gdrive', reason: 'upload_limit', stateTime: null, targetName: 'Google Drive' }, null,
    ]]);
    expect(pairs.get(nextcloud.id, lokal.id)).toMatchObject({ lastResult: 'ok' });
    expect(pairs.get(nextcloud.id, drive.id)).toMatchObject({ lastResult: 'error', lastSuccessAt: expect.any(String) });
    expect(workAt('Google Drive')).toEqual(['backup Google Drive']);
    await expectNothingLeftStopped(docker(), units);
  });

  it('a copy that itself is refused closes Google Drive for the copies after it; the source is still read and measured', async () => {
    const nextcloud = container('nextcloud', [lokal, drive]);
    const mariadb = container('mariadb', [lokal, drive]);
    counted(nextcloud, drive, ago(48 * HOUR));
    counted(mariadb, drive, ago(48 * HOUR));
    refuses(drive, 'target_full', 1, true);
    expect(await run()).toBe('error');
    expect(ops('stop')).toBe(2);
    expect(of('copy')).toEqual(['copy Lokale Platte>Google Drive']);
    expect(stepsOf('copy_failed').map((s) => [s.itemName, s.data['reason'], s.data['targetName']])).toEqual([
      ['nextcloud', 'target_full', 'Google Drive'], ['mariadb', 'target_full', 'Google Drive'],
    ]);
    for (const item of [nextcloud, mariadb]) expect(pairs.get(item.id, drive.id)).toMatchObject({ lastResult: 'error' });
    expect(workAt('Google Drive')).toEqual(['copy Lokale Platte>Google Drive']);
    expect(of('usedBytes')).toEqual(['usedBytes Lokale Platte']);
    await expectNothingLeftStopped(docker(), units);
  });

  it('a closed Google Drive as the source of a copy is no reason to skip it: reading works', async () => {
    // Both over the internet: Google Drive (older) is the source of both containers.
    const nextcloud = container('nextcloud', [drive, box]);
    const mariadb = container('mariadb', [drive]);
    counted(nextcloud, box, ago(48 * HOUR));
    counted(mariadb, drive, ago(48 * HOUR));
    // Nextcloud's backup into Google Drive goes through; Mariadb's is refused and closes the target.
    refuses(drive, 'upload_limit', 2);
    expect(await run()).toBe('error');
    expect(of('backup')).toEqual(['backup Google Drive', 'backup Google Drive']);
    expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data])).toEqual([
      ['mariadb', { reason: 'upload_limit', targetName: 'Google Drive' }],
    ]);
    // The copy out of the closed target into the Storage Box runs all the same.
    expect(of('copy')).toEqual(['copy Google Drive>Storage Box']);
    expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ lastResult: 'ok', lastSuccessAt: START });
    expect(pairs.get(nextcloud.id, drive.id)).toMatchObject({ lastResult: 'ok', lastSuccessAt: START });
    // Nextcloud's success stays; the closed target is neither thinned nor measured (the next run thins it).
    expect(workAt('Google Drive')).toEqual(['backup Google Drive', 'backup Google Drive', 'copy Google Drive>Storage Box']);
    expect(of('usedBytes')).toEqual(['usedBytes Storage Box']);
    await expectNothingLeftStopped(docker(), units);
  });
});
