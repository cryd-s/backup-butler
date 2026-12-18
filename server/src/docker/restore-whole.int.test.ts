import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hangingFileCalls } from '../fs/bounded.ts';
import { DOCKER_LIMITS } from '../limits.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { restorePlaces } from '../restore/destination.ts';
import { RunEvents } from '../runs/events.ts';
import { runRestore, type RestoreRunDeps, type WholeRunRequest } from '../runs/restore-run.ts';
import { runBackup, type RunnerDeps } from '../runs/runner.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { FakeDocker } from './fake.ts';
import { expectNothingLeftStopped, noteRunning } from './group-run.test-helper.ts';
import type { DockerRunDeps } from './group-run.ts';
import { readJournal } from './whole-restore.ts';

// „Ganzen Container zurückspielen" as a run (Design 10, 4d) with the real restic 0.20.0 and the stand-in of Docker: a
// container is backed up by the run, changed, and then played back as a whole. Its folder is set aside, the state lies in
// its place, the group (Nextcloud needs MariaDB) is stopped and started in order, the set-aside row has its size, and the
// missing template is back.

const SECRET = 'ub-test-geheim-1';
const HOST = 'homeserver';
const TEMPLATE = `<Container><Name>nextcloud</Name><Config Name="DB_PASS">${SECRET}</Config></Container>`;

/** Every file below `dir` with its content; a folder as '<name>/'. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string, rel: string): void => {
    for (const name of fs.readdirSync(at).sort()) {
      const full = path.join(at, name);
      const key = rel === '' ? name : `${rel}/${name}`;
      if (fs.lstatSync(full).isDirectory()) {
        out[`${key}/`] = '';
        walk(full, key);
      } else out[key] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir, '');
  return out;
}

describe('a whole container played back by the run, with the real restic', () => {
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let appdata: string;
  let nextcloudDir: string;
  let templatesDir: string;
  let metaRoot: string;
  let client: ResticClient;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let runs: RunStore;
  let containers: ContainerStore;
  let settings: SettingsStore;
  let units: StoppedUnitStore;
  let target: Target;
  let repo: RepoAccess;
  let fake: FakeDocker;
  let docker: DockerRunDeps;
  let nextcloud: Item;
  let lines: string[];

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-whole-int-')));
    dataRoot = path.join(tmp, 'mnt');
    appdata = path.join(dataRoot, 'user', 'appdata');
    nextcloudDir = path.join(appdata, 'nextcloud');
    fs.mkdirSync(path.join(nextcloudDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(nextcloudDir, 'config', 'config.php'), 'stand config');
    fs.writeFileSync(path.join(nextcloudDir, 'daten.txt'), 'stand daten');
    // A neighbour in the same parent: never touched.
    fs.mkdirSync(path.join(appdata, 'mariadb'));
    fs.writeFileSync(path.join(appdata, 'mariadb', 'ibdata'), 'nachbar');
    templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    fs.writeFileSync(path.join(templatesDir, 'my-nextcloud.xml'), TEMPLATE);
    metaRoot = path.join(tmp, 'shm');
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    db = openDatabase(path.join(tmp, 'config'));
    items = new ItemStore(db);
    targets = new TargetStore(db);
    runs = new RunStore(db);
    containers = new ContainerStore(db);
    settings = new SettingsStore(db);
    units = new StoppedUnitStore(db);
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    // Cleaned up just now: no clean-up is due.
    targets.setLastPrunedAt(target.id, new Date().toISOString());
    repo = { location: target.location, passwordFile };
    await client.init(repo);
    fake = new FakeDocker({
      containers: [
        { name: 'nextcloud', env: [`DB_PASS=${SECRET}`], mounts: [{ type: 'bind', source: nextcloudDir, destination: '/config', rw: true }] },
        { name: 'mariadb' },
        { name: 'paperless' },
      ],
      ownName: 'unraid-backup', stoppedUnits: units,
    });
    lines = [];
    docker = {
      engine: fake, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
      limits: DOCKER_LIMITS, sleep: async () => {}, log: (line) => void lines.push(line),
    };
    containers.ensureItem('mariadb');
    nextcloud = items.update(containers.ensureItem('nextcloud').id, { enabled: true, targetIds: [target.id] });
  }, 60_000);

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    expect(hangingFileCalls()).toBe(0);
  });

  const targetService = () => ({
    access: vi.fn<TargetService['access']>(() => repo),
    check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null })),
  });

  /** The state of Nextcloud, as the run backs the container up (its path, its description and its template). */
  async function backUp(): Promise<{ id: string; time: string }> {
    const deps: RunnerDeps = {
      items, targets, pairs: new PairStore(db), runs, targetService: targetService(), restic: client, serverName: HOST,
      configDir: path.join(tmp, 'config'), sharesRoot: path.join(dataRoot, 'user'), events: new RunEvents(),
      log: (line) => void lines.push(line), docker,
    };
    const id = runs.add('manual', { kind: 'item', itemId: nextcloud.id });
    expect(await runBackup(deps, id, { scope: { kind: 'item', itemId: nextcloud.id }, trigger: 'manual' }, new AbortController().signal)).toBe('ok');
    const [state] = await client.snapshots(repo, ['kind-docker', `item-${nextcloud.id}`]);
    return { id: state!.id, time: state!.time };
  }

  /** The names `op` was called for since `from`, in order. */
  async function order(op: 'stop' | 'start', from: number): Promise<string[]> {
    const names = new Map((await fake.list()).map((c) => [c.id, c.name]));
    return fake.calls.slice(from).filter((call) => call.op === op).map((call) => names.get(call.id) ?? call.id);
  }

  it('sets the folder aside, restores the state, stops and starts the group in order, measures the aside, writes the template', { timeout: 30_000 }, async () => {
    const state = await backUp();
    // Changed since the backup; the template is gone.
    fs.writeFileSync(path.join(nextcloudDir, 'config', 'config.php'), 'heute config');
    fs.writeFileSync(path.join(nextcloudDir, 'neu.txt'), 'heute neu');
    fs.rmSync(path.join(templatesDir, 'my-nextcloud.xml'));
    // Nextcloud needs MariaDB from now on: the group of the restore.
    containers.setNeedsByName('nextcloud', ['mariadb']);
    await noteRunning(fake);
    const mark = fake.calls.length;
    const deps: RestoreRunDeps = {
      targets, runs, events: new RunEvents(), targetService: targetService(), restic: client,
      places: restorePlaces({ sharesRoot: path.join(dataRoot, 'user'), dataRoot, refuse: false }), docker, items,
      log: (line) => void lines.push(line),
      whole: { settings, containers, items, dataRoot, marked: () => [], templatesDir, restic: client },
    };
    const request: WholeRunRequest = {
      whole: true, targetId: target.id, itemId: nextcloud.id, itemName: 'nextcloud', stateId: state.id, stateTime: state.time,
      paths: [{ path: nextcloudDir, type: 'dir' }], expect: [{ path: nextcloudDir, now: 'dir' }], noCopy: false,
    };
    const runId = runs.add('manual', { kind: 'item', itemId: nextcloud.id }, 'restore');
    const result = await runRestore(deps, runId, request, new AbortController().signal, new AbortController().signal);

    expect(result).toBe('ok');
    const [aside] = fs.readdirSync(appdata).filter((name) => name.startsWith('nextcloud.alt-'));
    expect(aside).toBeDefined();
    expect(tree(appdata)).toEqual({
      'mariadb/': '', 'mariadb/ibdata': 'nachbar',
      'nextcloud/': '', 'nextcloud/config/': '', 'nextcloud/config/config.php': 'stand config', 'nextcloud/daten.txt': 'stand daten',
      [`${aside}/`]: '', [`${aside}/config/`]: '', [`${aside}/config/config.php`]: 'heute config', [`${aside}/daten.txt`]: 'stand daten',
      [`${aside}/neu.txt`]: 'heute neu',
    });
    expect(await order('stop', mark)).toEqual(['nextcloud', 'mariadb']);
    expect(await order('start', mark)).toEqual(['mariadb', 'nextcloud']);
    const rows = containers.setAsideOf(nextcloud.id);
    expect(rows.map((row) => ({ path: row.path, size: row.sizeBytes }))).toEqual([{
      path: path.join(appdata, aside!), size: 'heute config'.length + 'stand daten'.length + 'heute neu'.length,
    }]);
    expect(fs.readFileSync(path.join(templatesDir, 'my-nextcloud.xml'), 'utf8')).toBe(TEMPLATE);
    expect(runs.get(runId)!.steps.map((step) => step.code)).toEqual([
      'container_stopped', 'container_stopped', 'whole_restore_set_aside', 'template_written', 'whole_restore_done',
      'container_started', 'container_downtime', 'container_started', 'container_downtime',
    ]);
    expect(JSON.stringify(runs.get(runId))).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(readJournal(settings)).toBeNull();
    await expectNothingLeftStopped(fake, units);
  });
});
