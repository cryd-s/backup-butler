import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { createEngine, type DockerEngine } from './engine.ts';
import { testDocker } from './test-docker.ts';
import { readJournal } from './whole-restore.ts';

// „Ganzen Container zurückspielen" as a run against the real Docker of the runner (Design 10 and 11): a container is
// backed up by the run, a file changed, and then the whole container is played back. The container must be off while
// its folder is set aside and the state restored; its Docker times (State.FinishedAt) are compared with the change time
// of the aside folder, and the state of the container is read at the moment restic restores. Only in CI (step
// `bash ci/docker-test.sh` of job `test` in .github/workflows/ci.yml); skipped where UB_TEST_DOCKER is not set.
// The own container is given from outside: these tests do not run inside a container.

const docker = testDocker('ub-test-whole');
const HOST = 'homeserver';
const OWN_ID = 'f'.repeat(64);
const SLEEP = ['sleep', '600'];
/** The times of the app a little shorter than in production; the stop and its waits stay real. */
const LIMITS = { ...DOCKER_LIMITS, startSettleMs: 500, healthPollMs: 500 };
/** The clock of file times is the kernel's coarse one; it may be a few milliseconds behind Docker's. */
const COARSE_CLOCK_NS = 20_000_000n;

/** Docker's time (RFC 3339 with up to nine digits) as nanoseconds. */
function nanosOf(text: string): bigint {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z$/.exec(text);
  if (match === null) throw new Error(`Keine Zeit von Docker: ${text}`);
  return BigInt(Date.parse(`${match[1]}Z`)) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

/** restic that looks at what the test wants to know when it restores (once per call). */
class WatchedRestic extends ResticClient {
  onRestore: (() => Promise<void>) | null = null;
  override async restore(...args: Parameters<ResticClient['restore']>): ReturnType<ResticClient['restore']> {
    await this.onRestore?.();
    return super.restore(...args);
  }
}

describe.skipIf(docker === null)('a whole container played back by the run against the Docker of the runner', { timeout: 120_000 }, () => {
  const real = docker!;
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let appdata: string;
  let configDir: string;
  let metaRoot: string;
  let templatesDir: string;
  let client: WatchedRestic;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let runs: RunStore;
  let containers: ContainerStore;
  let settings: SettingsStore;
  let units: StoppedUnitStore;
  let target: Target;
  let repo: RepoAccess;
  let engine: DockerEngine;
  let lines: string[];

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'ub-docker-whole-')));
    dataRoot = path.join(tmp, 'mnt');
    appdata = path.join(dataRoot, 'user', 'appdata');
    fs.mkdirSync(appdata, { recursive: true });
    configDir = path.join(tmp, 'config');
    metaRoot = path.join(tmp, 'shm');
    templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    client = new WatchedRestic({ binary, cacheDir: path.join(tmp, 'cache') });
    db = openDatabase(configDir);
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
    engine = createEngine({ socketPath: real.socketPath, limits: DOCKER_LIMITS, findOwn: async () => OWN_ID });
    expect((await engine.access()).state).toBe('ok');
    lines = [];
  }, 60_000);

  afterEach(async () => {
    db.close();
    await real.removeAll();
    await real.cleanDir(tmp);
  }, 60_000);

  const targetService = () => ({
    access: vi.fn<TargetService['access']>(() => repo),
    check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null })),
  });

  const dockerDeps = () => ({
    engine, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
    limits: LIMITS, log: (line: string) => void lines.push(line),
  });

  const stateOf = async (id: string) => (await engine.inspect(id))?.description.state;

  it('stops the container, sets its folder aside, puts the state in its place and starts it again', async () => {
    const name = 'ub-test-whole-nextcloud';
    const dir = path.join(appdata, name);
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config', 'config.php'), 'stand config');
    fs.writeFileSync(path.join(dir, 'daten.txt'), 'stand daten');
    const id = await real.run('nextcloud', ['-v', `${dir}:/data`, '--init'], SLEEP);
    const item: Item = items.update(containers.ensureItem(name).id, { enabled: true, targetIds: [target.id] });

    // The backup of the run: stopped, saved, started.
    const backupDeps: RunnerDeps = {
      items, targets, pairs: new PairStore(db), runs, targetService: targetService(), restic: client, serverName: HOST,
      configDir, sharesRoot: path.join(dataRoot, 'user'), events: new RunEvents(), log: (line) => void lines.push(line),
      docker: dockerDeps(),
    };
    const backupId = runs.add('manual', { kind: 'item', itemId: item.id });
    expect(await runBackup(backupDeps, backupId, { scope: { kind: 'item', itemId: item.id }, trigger: 'manual' }, new AbortController().signal)).toBe('ok');
    const [state] = await client.snapshots(repo, ['kind-docker', `item-${item.id}`]);
    expect(state).toBeDefined();
    expect(await stateOf(id)).toBe('running');

    // Changed since the backup.
    fs.writeFileSync(path.join(dir, 'config', 'config.php'), 'heute config');
    fs.writeFileSync(path.join(dir, 'neu.txt'), 'heute neu');

    let during: { container: string | undefined; asideThere: boolean } | null = null;
    client.onRestore = async () => {
      during = {
        container: await stateOf(id),
        asideThere: fs.readdirSync(appdata).some((entry) => entry.startsWith(`${name}.alt-`)),
      };
    };
    const deps: RestoreRunDeps = {
      targets, runs, events: new RunEvents(), targetService: targetService(), restic: client,
      places: restorePlaces({ sharesRoot: path.join(dataRoot, 'user'), dataRoot, refuse: false }), docker: dockerDeps(), items,
      log: (line) => void lines.push(line),
      whole: { settings, containers, items, dataRoot, marked: () => [], templatesDir, restic: client },
    };
    const request: WholeRunRequest = {
      whole: true, targetId: target.id, itemId: item.id, itemName: name, stateId: state!.id, stateTime: state!.time,
      paths: [{ path: dir, type: 'dir' }], expect: [{ path: dir, now: 'dir' }], noCopy: false,
    };
    const runId = runs.add('manual', { kind: 'item', itemId: item.id }, 'restore');
    const result = await runRestore(deps, runId, request, new AbortController().signal, new AbortController().signal);
    const codes = runs.get(runId)!.steps.map((step) => step.code);
    expect(result).toBe('ok');

    // The container was off when restic restored, with the old folder already set aside.
    expect(during).toEqual({ container: 'exited', asideThere: true });
    // Docker's time of the end of the container is not after the change time of the aside folder (the rename).
    const aside = fs.readdirSync(appdata).filter((entry) => entry.startsWith(`${name}.alt-`));
    expect(aside).toHaveLength(1);
    const asideDir = path.join(appdata, aside[0]!);
    const finished = nanosOf((JSON.parse((await engine.inspect(id))!.raw) as { State: { FinishedAt: string } }).State.FinishedAt);
    expect(finished <= fs.statSync(asideDir, { bigint: true }).ctimeNs + COARSE_CLOCK_NS).toBe(true);

    // The state is in the place, the changed folder is kept beside it.
    expect(fs.readFileSync(path.join(dir, 'config', 'config.php'), 'utf8')).toBe('stand config');
    expect(fs.readFileSync(path.join(dir, 'daten.txt'), 'utf8')).toBe('stand daten');
    expect(fs.existsSync(path.join(dir, 'neu.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(asideDir, 'config', 'config.php'), 'utf8')).toBe('heute config');
    expect(fs.readFileSync(path.join(asideDir, 'neu.txt'), 'utf8')).toBe('heute neu');
    expect(containers.setAsideOf(item.id).map((row) => row.path)).toEqual([asideDir]);

    // The same container (not a new one) runs again, nothing is left on the crash list, the journal is closed.
    expect(codes).toEqual(expect.arrayContaining(['container_stopped', 'whole_restore_set_aside', 'whole_restore_done', 'container_started']));
    expect(codes.indexOf('container_stopped')).toBeLessThan(codes.indexOf('whole_restore_set_aside'));
    expect(codes.indexOf('whole_restore_done')).toBeLessThan(codes.indexOf('container_started'));
    expect((await engine.list()).find((one) => one.name === name)).toMatchObject({ id, state: 'running' });
    expect(units.list()).toEqual([]);
    expect(readJournal(settings)).toBeNull();
  });
});
