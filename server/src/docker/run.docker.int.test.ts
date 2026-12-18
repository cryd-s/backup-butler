import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunStep } from '../api-types.ts';
import { DOCKER_LIMITS } from '../limits.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { restorePlaces } from '../restore/destination.ts';
import { RunEvents } from '../runs/events.ts';
import { runRestore, type AppRestoreRequest, type RestoreRunDeps } from '../runs/restore-run.ts';
import { runBackup, type RunnerDeps } from '../runs/runner.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { createEngine, type DockerEngine } from './engine.ts';
import { runGroup, type DockerRunDeps, type GroupMember } from './group-run.ts';
import { META_FILE } from './meta.ts';
import { recoverStopped } from './recovery.ts';
import { testDocker } from './test-docker.ts';

// The run, the crash list and the restore against the real Docker of the runner and the real restic (Design 11,
// „Integration mit echtem Docker"); the targets are local, the data root lies under $RUNNER_TEMP. Only in CI (job `test`
// in .github/workflows/ci.yml, step `bash ci/docker-test.sh`); skipped where UB_TEST_DOCKER is not set. The own
// container is given from outside: these tests do not run inside a container.

const docker = testDocker('ub-e4-run');
const PREFIX = 'ub-e4-run-';
/** An id of no container: the own container of these tests. */
const OWN_ID = 'f'.repeat(64);
const SECRET = 'ub-test-geheim-1';
const HOST = 'homeserver';
/** Does not end on TERM: no --init, and the shell of the container ignores the signal. */
const DEAF = ['sh', '-c', 'trap "" TERM; while true; do sleep 1; done'];
const SLEEP = ['sleep', '600'];
/** The times of the app a little shorter than in production; the stop and its waits stay real. */
const LIMITS = { ...DOCKER_LIMITS, startSettleMs: 500, healthPollMs: 500 };

/** restic that first does what the test wants done „during the backup" (once). */
class HookedRestic extends ResticClient {
  before: (() => Promise<void>) | null = null;
  override async backup(...args: Parameters<ResticClient['backup']>): ReturnType<ResticClient['backup']> {
    const hook = this.before;
    this.before = null;
    if (hook !== null) await hook();
    return super.backup(...args);
  }
}

/** Every file below `dir` (recursive), as bytes. */
function filesBelow(dir: string): Buffer[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name)));
}

describe.skipIf(docker === null)('a run, the crash list and a restore against the Docker of the runner', { timeout: 120_000 }, () => {
  const real = docker!;
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let configDir: string;
  let metaRoot: string;
  let templatesDir: string;
  let passwordFile: string;
  let client: HookedRestic;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let containers: ContainerStore;
  let units: StoppedUnitStore;
  let target: Target;
  let repo: RepoAccess;
  let engine: DockerEngine;
  let lines: string[];
  let extraNames: string[];

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'ub-docker-run-')));
    dataRoot = path.join(tmp, 'mnt');
    fs.mkdirSync(path.join(dataRoot, 'user', 'appdata'), { recursive: true });
    configDir = path.join(tmp, 'config');
    metaRoot = path.join(tmp, 'shm');
    templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    client = new HookedRestic({ binary, cacheDir: path.join(tmp, 'cache') });
    db = openDatabase(configDir);
    items = new ItemStore(db);
    targets = new TargetStore(db);
    pairs = new PairStore(db);
    runs = new RunStore(db);
    containers = new ContainerStore(db);
    units = new StoppedUnitStore(db);
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    // Cleaned up just now: no clean-up is due.
    targets.setLastPrunedAt(target.id, new Date().toISOString());
    repo = { location: target.location, passwordFile };
    await client.init(repo);
    engine = createEngine({ socketPath: real.socketPath, limits: DOCKER_LIMITS, findOwn: async () => OWN_ID });
    expect((await engine.access()).state).toBe('ok');
    lines = [];
    extraNames = [];
  }, 60_000);

  afterEach(async () => {
    db.close();
    await real.removeAll();
    if (extraNames.length > 0) await real.docker(['rm', '-f', ...extraNames]).catch(() => undefined);
    await real.cleanDir(tmp);
  }, 60_000);

  const fullName = (name: string) => `${PREFIX}${name}`;
  const appdataOf = (name: string) => path.join(dataRoot, 'user', 'appdata', name);
  const metaDirOf = (name: string) => path.join(metaRoot, 'container', fullName(name));
  const stateOf = async (id: string) => (await engine.inspect(id))?.description.state;
  const stateByName = async (name: string) => (await engine.list()).find((one) => one.name === name)?.state;

  /** A test container with its folder below appdata bound to /data, an item that ticks the target. */
  async function container(name: string, args: readonly string[] = ['--init'], command: readonly string[] = SLEEP): Promise<{ id: string; item: Item; dir: string }> {
    const dir = appdataOf(name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'daten.txt'), `Daten von ${name}`);
    const id = await real.run(name, ['-v', `${dir}:/data`, ...args], command);
    const item = items.update(containers.ensureItem(fullName(name)).id, { enabled: true, targetIds: [target.id] });
    return { id, item, dir };
  }

  function deps(patch: Partial<DockerRunDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: {
        access: vi.fn<TargetService['access']>(() => repo),
        check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null })),
      },
      restic: client, serverName: HOST, configDir, sharesRoot: path.join(dataRoot, 'user'), events: new RunEvents(),
      log: (line) => void lines.push(line),
      docker: {
        engine, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
        limits: LIMITS, log: (line) => void lines.push(line), ...patch,
      },
    };
  }

  async function run(item: Item): Promise<{ id: string; result: string; steps: RunStep[] }> {
    const id = runs.add('manual', { kind: 'item', itemId: item.id });
    const result = await runBackup(deps(), id, { scope: { kind: 'item', itemId: item.id }, trigger: 'manual' }, new AbortController().signal);
    return { id, result, steps: runs.get(id)!.steps };
  }

  const codes = (steps: RunStep[]) => steps.map((step) => step.code);

  /** A file of a state, as restic dumps it. */
  function dump(stateId: string, file: string): string {
    const result = runResticForTest(binary, ['dump', '--no-cache', `--repo=${repo.location}`, stateId, treePathOf(file)], {
      PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile,
    });
    if (result.status !== 0) throw new Error(`restic dump ended with ${result.status}: ${result.stderr}`);
    return result.stdout;
  }

  /** „Nichts bleibt gestoppt" against the real engine: the crash list is empty and the container runs. */
  async function expectRunning(name: string): Promise<void> {
    expect(units.list()).toEqual([]);
    expect(await stateByName(fullName(name))).toBe('running');
  }

  it('backs up a running --init container: stopped, saved, started; the state holds the path and container.json', async () => {
    const { id, item, dir } = await container('nextcloud');
    fs.writeFileSync(path.join(templatesDir, 'my-nextcloud.xml'), `<Container><Name>${fullName('nextcloud')}</Name></Container>`);
    let during: string | undefined;
    client.before = async () => {
      during = await stateOf(id);
    };
    const { result, steps } = await run(item);
    expect(result).toBe('ok');
    expect(during).toBe('exited');
    expect(codes(steps)).toEqual(expect.arrayContaining(['container_stopped', 'backup_done', 'container_started']));
    expect(codes(steps).indexOf('container_stopped')).toBeLessThan(codes(steps).indexOf('container_started'));
    const states = await client.snapshots(repo, ['kind-docker', `item-${item.id}`]);
    expect(states).toHaveLength(1);
    expect([...states[0]!.paths].sort()).toEqual([dir, metaDirOf('nextcloud')].sort());
    expect(dump(states[0]!.id, path.join(dir, 'daten.txt'))).toBe('Daten von nextcloud');
    const description = JSON.parse(dump(states[0]!.id, path.join(metaDirOf('nextcloud'), META_FILE))) as { Id: string; Name: string };
    expect(description.Id).toBe(id);
    expect(description.Name).toBe(`/${fullName('nextcloud')}`);
    await expectRunning('nextcloud');
    expect(fs.readdirSync(path.join(metaRoot, 'container'))).toEqual([]);
  });

  it('a container ignoring TERM is killed after its wait: container_killed', async () => {
    const { item } = await container('taub', [], DEAF);
    containers.setStopWait(item.id, 5);
    const started = Date.now();
    const { result, steps } = await run(item);
    expect(result).toBe('ok');
    expect(Date.now() - started).toBeGreaterThan(5_000);
    expect(steps.find((step) => step.code === 'container_killed')?.data).toMatchObject({ seconds: 5 });
    expect(codes(steps)).toContain('container_started');
    await expectRunning('taub');
  });

  it('a container with --health-cmd starts and reports healthy', async () => {
    const { item } = await container('gesund', ['--init', '--health-cmd', 'true', '--health-interval', '1s']);
    const { result, steps } = await run(item);
    expect(result).toBe('ok');
    expect(steps.find((step) => step.code === 'container_started')?.data).toMatchObject({ healthy: 1 });
    expect(codes(steps)).not.toContain('container_not_healthy');
    await expectRunning('gesund');
    const health = (await engine.inspect((await engine.list()).find((one) => one.name === fullName('gesund'))!.id))?.description.health;
    expect(health).toBe('healthy');
  });

  it('a paused container is not touched', async () => {
    const { id, item } = await container('pausiert');
    await real.docker(['pause', id]);
    const { steps } = await run(item);
    expect(codes(steps)).toContain('container_paused');
    expect(codes(steps)).not.toContain('container_stopped');
    expect(await stateOf(id)).toBe('paused');
    expect(units.list()).toEqual([]);
  });

  it('removed during the backup: container_gone_before_start, the crash list is empty', async () => {
    const { id, item } = await container('weg');
    client.before = async () => {
      await real.docker(['rm', '-f', id]);
    };
    const { steps } = await run(item);
    expect(codes(steps)).toContain('container_gone_before_start');
    expect(await stateByName(fullName('weg'))).toBeUndefined();
    expect(units.list()).toEqual([]);
  });

  it('renamed during the backup: started by its id', async () => {
    const { id, item } = await container('alt');
    const renamed = fullName('neu');
    extraNames.push(renamed);
    client.before = async () => {
      await real.docker(['rename', id, renamed]);
    };
    const { result, steps } = await run(item);
    expect(result).toBe('ok');
    expect(codes(steps)).toContain('container_started');
    expect(await stateOf(id)).toBe('running');
    expect(units.list()).toEqual([]);
  });

  it('recreated during the backup: the new one with the same name is started, container_recreated', async () => {
    const { id, item, dir } = await container('neu-gemacht');
    client.before = async () => {
      await real.docker(['rm', '-f', id]);
      await real.docker(['create', '--name', fullName('neu-gemacht'), '--init', '-v', `${dir}:/data`, real.image, ...SLEEP]);
    };
    const { steps } = await run(item);
    expect(codes(steps)).toEqual(expect.arrayContaining(['container_recreated', 'container_started']));
    const fresh = (await engine.list()).find((one) => one.name === fullName('neu-gemacht'));
    expect(fresh).toBeDefined();
    expect(fresh!.id).not.toBe(id);
    expect(fresh!.state).toBe('running');
    expect(units.list()).toEqual([]);
  });

  it('crash list: stop without start, then recoverStopped starts it', async () => {
    const { id, item } = await container('absturz');
    const runId = runs.add('manual', { kind: 'item', itemId: item.id });
    units.add({ kind: 'container', unitId: id, name: fullName('absturz'), itemId: item.id, runId, purpose: 'backup' });
    await real.docker(['stop', '-t', '1', id]);
    expect(await stateOf(id)).toBe('exited');
    const result = await recoverStopped(
      { engine, stoppedUnits: units, containers, runs, events: new RunEvents(), limits: LIMITS, log: (line) => void lines.push(line) },
      new AbortController().signal,
    );
    expect(result).toBe('done');
    await expectRunning('absturz');
  });

  it('restore of a file to the original place with hold: stopped, restored, started', async () => {
    const { id, item, dir } = await container('zurueck');
    fs.writeFileSync(path.join(dir, 'config.php'), 'aus dem stand');
    const tags = ['kind-docker', `item-${item.id}`, `name-${fullName('zurueck')}`];
    const state = await client.backup(repo, { paths: [dir], excludes: [], tags, host: HOST });
    const [info] = (await client.snapshots(repo, ['kind-docker', `item-${item.id}`])).filter((one) => one.id === state.snapshotId);
    fs.rmSync(path.join(dir, 'config.php'));
    let during: string | undefined;
    const restoreDeps: RestoreRunDeps = {
      targets, runs, events: new RunEvents(),
      targetService: {
        access: vi.fn<TargetService['access']>(() => repo),
        check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null })),
      },
      restic: client, places: restorePlaces({ sharesRoot: path.join(dataRoot, 'user'), dataRoot, refuse: false }),
      docker: {
        engine, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
        limits: LIMITS, log: (line) => void lines.push(line),
      },
    };
    // What the restore does while it holds the container: the container is off then.
    const original = client.restore.bind(client);
    client.restore = async (...args: Parameters<ResticClient['restore']>) => {
      during = await stateOf(id);
      return original(...args);
    };
    const runId = runs.add('manual', { kind: 'item', itemId: item.id }, 'restore');
    const request: AppRestoreRequest = {
      targetId: target.id, itemId: item.id, itemName: fullName('zurueck'), stateId: state.snapshotId, stateTime: info!.time,
      treeRoot: treePathOf(dir), paths: [], to: { kind: 'original', place: dir, replace: false, shown: null }, area: 'docker',
      hold: { itemId: item.id, name: fullName('zurueck') },
    };
    const result = await runRestore(restoreDeps, runId, request, new AbortController().signal, new AbortController().signal);
    expect(result).toBe('ok');
    expect(during).toBe('exited');
    expect(fs.readFileSync(path.join(dir, 'config.php'), 'utf8')).toBe('aus dem stand');
    expect(runs.get(runId)!.steps.map((step) => step.code)).toEqual([
      'container_stopped', 'restore_started', 'restore_done', 'container_started', 'container_downtime',
    ]);
    await expectRunning('zurueck');
  });

  it('UB_GEHEIM=ub-test-geheim-1 is in no file of the config dir and in no log line', async () => {
    const { item } = await container('geheim', ['--init', '-e', `UB_GEHEIM=${SECRET}`]);
    fs.writeFileSync(path.join(templatesDir, 'my-geheim.xml'), `<Container><Name>${fullName('geheim')}</Name><Config Name="X">${SECRET}</Config></Container>`);
    const { id, result } = await run(item);
    expect(result).toBe('ok');
    const stored = filesBelow(configDir);
    expect(stored.length).toBeGreaterThan(0);
    for (const bytes of stored) expect(bytes.includes(SECRET)).toBe(false);
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(JSON.stringify(runs.get(id))).not.toContain(SECRET);
    expect(fs.readdirSync(path.join(metaRoot, 'container'))).toEqual([]);
    await expectRunning('geheim');
  });

  it('after the client gave up, Docker still finishes the stop, and the app starts the container again (P28)', async () => {
    const { id, item } = await container('p28', [], DEAF);
    const startedAt = async () => (JSON.parse((await engine.inspect(id))!.raw) as { State: { StartedAt: string } }).State.StartedAt;
    const firstStart = await startedAt();
    // The client of the stop gives up after 800 ms, the container ends only after its 3 s: the stop call ends first.
    const impatient: DockerEngine = {
      ...engine,
      stop: (stopId, wait, options) => engine.stop(stopId, wait, { ...options, timeoutMs: 800 }),
    };
    const limits = { ...DOCKER_LIMITS, stopGraceMs: 200, healthPollMs: 500 };
    const member: GroupMember = { itemId: item.id, name: fullName('p28'), stopWaitSeconds: 3, worked: true, needsStop: true };
    const runId = runs.add('manual', { kind: 'item', itemId: item.id });
    const steps: { code: string; level: string }[] = [];
    const end = await runGroup(
      { engine: impatient, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false, limits, log: (line) => void lines.push(line) },
      runId, 'backup', [member],
      { check: async () => true, work: async () => undefined },
      { step: (level, code) => void steps.push({ code, level }), phase: () => undefined },
      new AbortController().signal, new AbortController().signal,
    );
    expect(end).toBe('not_worked');
    expect(steps.map((step) => step.code)).toEqual(['container_stop_failed']);
    const atGiveUp = await stateOf(id);
    // Docker ends the stop a little later; the watcher either starts the container again or lets go of the entry.
    await vi.waitFor(() => expect(units.list()).toEqual([]), { timeout: 60_000, interval: 250 });
    const finalState = await stateOf(id);
    const restarted = (await startedAt()) !== firstStart;
    const told = lines.filter((line) => line.startsWith('Docker:'));
    const againLine = told.some((line) => line.includes('hielt nach Ablauf der Grenze doch noch an'));
    const keptLine = told.some((line) => line.includes('läuft weiter; die App sieht nicht mehr nach'));
    const which = restarted ? 'A: Docker finished the stop after the client gave up, the app started the container again' : 'B: the container kept running, the entry left the list after the stop window';
    console.log(`P28-PROBE: case ${which}; state at give-up=${atGiveUp}, final=${finalState}, restarted=${restarted}, logAgain=${againLine}, logKept=${keptLine}`);
    console.log(`P28-PROBE: log ${JSON.stringify(told)}`);
    expect(finalState).toBe('running');
    expect(await stateByName(fullName('p28'))).toBe('running');
    expect(restarted ? againLine : keptLine).toBe(true);
  });
});
