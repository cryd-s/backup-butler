import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { FakeDocker } from '../docker/fake.ts';
import { expectNothingLeftStopped, noteRunning } from '../docker/group-run.test-helper.ts';
import type { DockerRunDeps } from '../docker/group-run.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { DOCKER_LIMITS } from '../limits.ts';
import { RcloneClient, RcloneError } from '../rclone/client.ts';
import { ResticClient, type RepoAccess, type SnapshotInfo } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { restorePlaces } from '../restore/destination.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { runRestore, type RestoreRunDeps, type WholeRunRequest } from './restore-run.ts';
import { runBackup, type RunnerDeps } from './runner.ts';

// Teil 5 with the real restic 0.20.0 and two real local targets (Design 12): a container of the stand-in of Docker is
// stopped once, backed up into the source (A), and B gets a copy of the state while it runs again. B is made by the real
// TargetService, so it splits as A does and the copy stores nothing twice. Never wait for a percent: the end of
// `runBackup` is the end.

const PASSWORD = 'ub-test-kopie-geheim';
const SECRET = 'ub-test-geheim-1';
const HOST = 'homeserver';
const TEMPLATE = `<Container><Name>nextcloud</Name><Config Name="DB_PASS">${SECRET}</Config></Container>`;
const TAGS_OF = (item: Item): string[] => ['kind-docker', `item-${item.id}`];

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

// Each test runs real restic many times (check, backup, list, copy, and a whole restore): 46 s seen
// in the whole suite on the development machine. The limit only stops a test that hangs; it is not what is tested.
describe('runBackup with two real targets: a container', { timeout: 120_000 }, () => {
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let configDir: string;
  let appdata: string;
  let nextcloudDir: string;
  let templatesDir: string;
  let metaRoot: string;
  let client: ResticClient;
  let service: TargetService;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let containers: ContainerStore;
  let settings: SettingsStore;
  let units: StoppedUnitStore;
  let a: Target;
  let b: Target;
  let fake: FakeDocker;
  let docker: DockerRunDeps;
  let nextcloud: Item;
  let lines: string[];
  /** What the container was doing while each backup and copy ran. */
  let seen: string[];
  let forget: MockInstance<ResticClient['forget']>;

  const accessOf = (where: Target): RepoAccess => service.access(where);
  const statesIn = (where: Target): Promise<SnapshotInfo[]> => client.snapshots(accessOf(where), TAGS_OF(nextcloud));
  const nameOf = (location: string): string => targets.list().find((one) => one.location === location)?.name ?? location;
  const ops = (op: string): number => fake.calls.filter((call) => call.op === op).length;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-runner-copy-int-')));
    dataRoot = path.join(tmp, 'mnt');
    configDir = path.join(dataRoot, 'user', 'appdata', 'app');
    appdata = path.join(dataRoot, 'user', 'appdata');
    nextcloudDir = path.join(appdata, 'nextcloud');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(path.join(nextcloudDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(nextcloudDir, 'config', 'config.php'), 'stand config');
    fs.writeFileSync(path.join(nextcloudDir, 'daten.txt'), 'stand daten');
    fs.mkdirSync(path.join(appdata, 'mariadb'));
    fs.writeFileSync(path.join(appdata, 'mariadb', 'ibdata'), 'nachbar');
    templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    fs.writeFileSync(path.join(templatesDir, 'my-nextcloud.xml'), TEMPLATE);
    metaRoot = path.join(tmp, 'shm');
    db = openDatabase(configDir);
    items = new ItemStore(db);
    targets = new TargetStore(db);
    pairs = new PairStore(db);
    runs = new RunStore(db);
    containers = new ContainerStore(db);
    settings = new SettingsStore(db);
    units = new StoppedUnitStore(db);
    const secrets = new SecretStore(configDir);
    secrets.emergencyKey();
    secrets.setBackupPassword(PASSWORD);
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    service = new TargetService({
      targets, secrets, restic: client, dataRoot, configDir,
      rclone: new RcloneClient({ binary: path.join(tmp, 'rclone-gibt-es-nicht'), cacheDir: path.join(configDir, 'cache', 'rclone') }),
      targetSecrets: new TargetSecrets(configDir),
      scanHostKeys: async () => {
        throw new RcloneError('ssh-keyscan', 'not_installed', null, '');
      },
    });
    // A is the oldest target (the source); B is made after it and splits as A does (the chunker of A).
    for (const name of ['Lokale Platte', 'Zweite Platte']) {
      const place = path.join(dataRoot, name === 'Lokale Platte' ? 'disk1' : 'disk2', 'backup');
      fs.mkdirSync(place, { recursive: true });
      const made = await service.addLocal(name, place);
      // Cleaned up just now: no clean-up is due.
      targets.setLastPrunedAt(made.id, new Date().toISOString());
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    a = targets.list().find((one) => one.name === 'Lokale Platte')!;
    b = targets.list().find((one) => one.name === 'Zweite Platte')!;
    expect(b.chunkerFrom).toBe(a.id);
    fake = new FakeDocker({
      containers: [
        { name: 'nextcloud', env: [`DB_PASS=${SECRET}`], mounts: [{ type: 'bind', source: nextcloudDir, destination: '/config', rw: true }] },
        { name: 'mariadb' },
      ],
      ownName: 'unraid-backup', stoppedUnits: units,
    });
    lines = [];
    seen = [];
    docker = {
      engine: fake, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
      limits: DOCKER_LIMITS, sleep: async () => {}, log: (line) => void lines.push(line),
    };
    containers.ensureItem('mariadb');
    nextcloud = items.update(containers.ensureItem('nextcloud').id, { enabled: true, targetIds: [a.id, b.id] });

    // The real client, watched: the state of the container while each backup and copy runs.
    const realBackup = client.backup.bind(client);
    vi.spyOn(client, 'backup').mockImplementation(async (repo, request, ...rest) => {
      seen.push(`backup ${nameOf(repo.location)}: ${fake.stateOf('nextcloud')}`);
      return realBackup(repo, request, ...rest);
    });
    const realCopy = client.copy.bind(client);
    vi.spyOn(client, 'copy').mockImplementation(async (dest, source, ...rest) => {
      seen.push(`copy ${nameOf(source.location)}>${nameOf(dest.location)}: ${fake.stateOf('nextcloud')}`);
      return realCopy(dest, source, ...rest);
    });
    forget = vi.spyOn(client, 'forget');
  }, 60_000);

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    expect(hangingFileCalls()).toBe(0);
  });

  function deps(): RunnerDeps {
    return {
      items, targets, pairs, runs, targetService: service, restic: client, serverName: HOST, configDir,
      sharesRoot: path.join(dataRoot, 'user'), events: new RunEvents(), log: (line) => void lines.push(line), docker,
    };
  }

  async function run(scope: Parameters<RunStore['add']>[1], trigger: 'manual' | 'schedule' = 'manual'): Promise<{ result: string; id: string }> {
    await noteRunning(fake);
    const id = runs.add(trigger, scope);
    const result = await runBackup(deps(), id, { scope, trigger }, new AbortController().signal);
    return { result, id };
  }

  it('a container of the fake with two real targets through runBackup: stopped once, B has the copied state with original, the thinning of B finds it', async () => {
    const { result, id } = await run({ kind: 'item', itemId: nextcloud.id });
    expect(result).toBe('ok');
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    expect(seen).toEqual(['backup Lokale Platte: exited', 'copy Lokale Platte>Zweite Platte: running']);

    const inA = await statesIn(a);
    const inB = await statesIn(b);
    expect(inA).toHaveLength(1);
    expect(inB).toHaveLength(1);
    expect(inA[0]!.original).toBeUndefined();
    expect(inB[0]!.original).toBe(inA[0]!.id);
    expect(inB[0]!.tags).toEqual(inA[0]!.tags);
    expect(inB[0]!.paths).toEqual(inA[0]!.paths);
    expect(inB[0]!.host).toBe(HOST);
    expect(pairs.get(nextcloud.id, a.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: inA[0]!.id, firstComplete: true });
    expect(pairs.get(nextcloud.id, b.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: inB[0]!.id, firstComplete: true });
    expect(pairs.copied(nextcloud.id, b.id)).toEqual({ targetId: a.id, stateAt: inB[0]!.time });
    expect(runs.get(id)!.steps.filter((step) => step.code === 'copy_done')).toMatchObject([
      { itemName: 'nextcloud', data: { sourceName: 'Lokale Platte', targetName: 'Zweite Platte' } },
    ]);

    // The thinning of B sees the copied state and keeps it (the standard retention keeps one state).
    const inForgetB = forget.mock.calls.findIndex(([repo]) => repo.location === b.location);
    expect(inForgetB).toBeGreaterThanOrEqual(0);
    expect(await forget.mock.results[inForgetB]!.value).toEqual({ removed: 0, kept: 1 });
    expect((await statesIn(b)).map((state) => state.id)).toEqual([inB[0]!.id]);

    // The copy stored nothing twice: B has the pack data of A (a second copy would find everything there).
    const packs = (where: Target): number => fs.readdirSync(path.join(where.location, 'data'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile()).length;
    expect(packs(b)).toBeGreaterThan(0);
    expect(packs(b)).toBeLessThanOrEqual(packs(a));

    expect(JSON.stringify(runs.get(id))).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain(PASSWORD);
    await expectNothingLeftStopped(fake, units);
  });

  it('the whole container back from B', async () => {
    expect((await run({ kind: 'item', itemId: nextcloud.id })).result).toBe('ok');
    const [state] = await statesIn(b);
    expect(state!.original).toBeDefined();
    // Changed since the backup; the template is gone.
    fs.writeFileSync(path.join(nextcloudDir, 'config', 'config.php'), 'heute config');
    fs.writeFileSync(path.join(nextcloudDir, 'neu.txt'), 'heute neu');
    fs.rmSync(path.join(templatesDir, 'my-nextcloud.xml'));
    containers.setNeedsByName('nextcloud', ['mariadb']);
    await noteRunning(fake);
    const mark = fake.calls.length;
    const restoreDeps: RestoreRunDeps = {
      targets, runs, events: new RunEvents(), targetService: service, restic: client,
      places: restorePlaces({ sharesRoot: path.join(dataRoot, 'user'), dataRoot, refuse: false }), docker, items,
      log: (line) => void lines.push(line),
      whole: { settings, containers, items, dataRoot, marked: () => [], templatesDir, restic: client },
    };
    const request: WholeRunRequest = {
      whole: true, targetId: b.id, itemId: nextcloud.id, itemName: 'nextcloud', stateId: state!.id, stateTime: state!.time,
      paths: [{ path: nextcloudDir, type: 'dir' }], expect: [{ path: nextcloudDir, now: 'dir' }], noCopy: false,
    };
    const runId = runs.add('manual', { kind: 'item', itemId: nextcloud.id }, 'restore');
    const result = await runRestore(restoreDeps, runId, request, new AbortController().signal, new AbortController().signal);

    expect(result).toBe('ok');
    const [aside] = fs.readdirSync(appdata).filter((name) => name.startsWith('nextcloud.alt-'));
    expect(aside).toBeDefined();
    expect(tree(appdata)).toMatchObject({
      'mariadb/': '', 'mariadb/ibdata': 'nachbar',
      'nextcloud/': '', 'nextcloud/config/': '', 'nextcloud/config/config.php': 'stand config', 'nextcloud/daten.txt': 'stand daten',
      [`${aside}/config/config.php`]: 'heute config', [`${aside}/neu.txt`]: 'heute neu',
    });
    expect(Object.keys(tree(path.join(appdata, 'nextcloud'))).sort()).toEqual(['config/', 'config/config.php', 'daten.txt']);
    expect(fs.readFileSync(path.join(templatesDir, 'my-nextcloud.xml'), 'utf8')).toBe(TEMPLATE);
    const started = fake.calls.slice(mark).filter((call) => call.op === 'start').length;
    expect(started).toBe(2);
    expect(JSON.stringify(runs.get(runId))).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain(SECRET);
    await expectNothingLeftStopped(fake, units);
  });

  it('the run of B alone copies without stopping', async () => {
    // The state of A comes from an earlier run that knew only A.
    items.update(nextcloud.id, { targetIds: [a.id] });
    expect((await run({ kind: 'item', itemId: nextcloud.id })).result).toBe('ok');
    expect(await statesIn(b)).toEqual([]);
    items.update(nextcloud.id, { targetIds: [a.id, b.id] });
    const stops = ops('stop');
    seen = [];

    const { result } = await run({ kind: 'target', targetId: b.id }, 'schedule');
    expect(result).toBe('ok');
    expect(ops('stop')).toBe(stops);
    expect(seen).toEqual(['copy Lokale Platte>Zweite Platte: running']);
    const inA = await statesIn(a);
    const inB = await statesIn(b);
    expect(inA).toHaveLength(1);
    expect(inB).toHaveLength(1);
    expect(inB[0]!.original).toBe(inA[0]!.id);
    expect(pairs.get(nextcloud.id, b.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: inB[0]!.id, firstComplete: true });
    await expectNothingLeftStopped(fake, units);
  });
});
