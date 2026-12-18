import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { restorePlaces } from '../restore/destination.ts';
import { RunEvents } from '../runs/events.ts';
import { runRestore, type AppRestoreRequest, type RestoreRunDeps } from '../runs/restore-run.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { RunStore } from '../store/runs.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { FakeDocker } from './fake.ts';
import { expectNothingLeftStopped, noteRunning } from './group-run.test-helper.ts';
import type { DockerRunDeps } from './group-run.ts';

// Zurückholen mit Anhalten (Design 10) with the real restic and the stand-in of Docker: a file of a saved path of a
// container goes back to its old place with a hold, and into another folder without one.

const TAGS = ['kind-docker', 'item-c1', 'name-nextcloud'];

describe('a restore of a container with a hold, with the real restic', { timeout: 60_000 }, () => {
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let appdata: string;
  let client: ResticClient;
  let db: DatabaseSync;
  let runs: RunStore;
  let units: StoppedUnitStore;
  let target: Target;
  let repo: RepoAccess;
  let fake: FakeDocker;
  let deps: RestoreRunDeps;
  let itemId: string;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-hold-')));
    dataRoot = path.join(tmp, 'mnt');
    appdata = path.join(dataRoot, 'user', 'appdata', 'nextcloud');
    fs.mkdirSync(appdata, { recursive: true });
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    db = openDatabase(path.join(tmp, 'config'));
    const targets = new TargetStore(db);
    runs = new RunStore(db);
    units = new StoppedUnitStore(db);
    const containers = new ContainerStore(db);
    itemId = containers.ensureItem('nextcloud').id;
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    repo = { location: target.location, passwordFile };
    fake = new FakeDocker({ containers: [{ name: 'nextcloud' }, { name: 'mariadb' }], ownName: 'unraid-backup', stoppedUnits: units });
    const docker: DockerRunDeps = {
      engine: fake, stoppedUnits: units, containers, dataRoot, metaRoot: path.join(tmp, 'shm'),
      templatesDir: path.join(tmp, 'templates'), checkTmpfs: false, sleep: async () => undefined,
    };
    deps = {
      targets, runs, events: new RunEvents(),
      targetService: {
        access: vi.fn<TargetService['access']>(() => repo),
        check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null })),
      },
      restic: client, places: restorePlaces({ sharesRoot: path.join(dataRoot, 'user'), dataRoot, refuse: false }), docker,
    };
    await noteRunning(fake);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /** One state of the saved path, as a backup of the container writes it. */
  async function stage(): Promise<{ stateId: string; stateTime: string; treeRoot: string }> {
    fs.writeFileSync(path.join(appdata, 'config.php'), 'aus dem stand');
    await client.init(repo);
    const state = await client.backup(repo, { paths: [appdata], excludes: [], tags: TAGS, host: 'homeserver' });
    const [info] = (await client.snapshots(repo, ['kind-docker', 'item-c1'])).filter((one) => one.id === state.snapshotId);
    return { stateId: state.snapshotId, stateTime: info!.time, treeRoot: treePathOf(appdata) };
  }

  async function restoreOf(to: AppRestoreRequest['to'], hold: boolean): Promise<{ id: string; result: string }> {
    const state = await stage();
    fs.rmSync(path.join(appdata, 'config.php'));
    const id = runs.add('manual', { kind: 'item', itemId }, 'restore');
    const request: AppRestoreRequest = {
      targetId: target.id, itemId, itemName: 'nextcloud', ...state, paths: [], to, area: 'docker',
      ...(hold ? { hold: { itemId, name: 'nextcloud' } } : {}),
    };
    const result = await runRestore(deps, id, request, new AbortController().signal, new AbortController().signal);
    return { id, result };
  }

  it('puts the file back at the old place with a hold: the container runs, the crash list is empty', async () => {
    const { id, result } = await restoreOf({ kind: 'original', place: appdata, replace: false, shown: null }, true);
    expect(result).toBe('ok');
    expect(fs.readFileSync(path.join(appdata, 'config.php'), 'utf8')).toBe('aus dem stand');
    expect(fake.calls.filter((call) => call.op === 'stop')).toHaveLength(1);
    expect(runs.get(id)!.steps.map((step) => step.code)).toEqual([
      'container_stopped', 'restore_started', 'restore_done', 'container_started', 'container_downtime',
    ]);
    expect(fake.stateOf('nextcloud')).toBe('running');
    await expectNothingLeftStopped(fake, units);
  });

  it('into another folder never stops the container', async () => {
    const parent = path.join(dataRoot, 'user', 'Zurueck');
    fs.mkdirSync(parent);
    const { result } = await restoreOf({ kind: 'folder', parent }, true);
    expect(result).toBe('ok');
    expect(fake.calls.filter((call) => call.op === 'stop')).toEqual([]);
    expect(fs.readdirSync(parent)).toHaveLength(1);
    await expectNothingLeftStopped(fake, units);
  });
});
