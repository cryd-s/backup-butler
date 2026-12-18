import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunStep } from '../api-types.ts';
import { DOCKER_LIMITS } from '../limits.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { RunEvents } from '../runs/events.ts';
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
import { openSuggestions, SuggestionCache } from './suggestions.ts';
import { testDocker } from './test-docker.ts';

// A group „App braucht Datenbank" against the real Docker of the runner (Design 11, „Integration mit echtem Docker"):
// the suggestion comes from the real description of the containers (an environment variable that names the other),
// and the run over the runner stops the app first and the database second, backs both up and starts the database
// first. The order is read from Docker's own times of the containers (State.FinishedAt, State.StartedAt). Only in CI
// (step `bash ci/docker-test.sh` of job `test` in .github/workflows/ci.yml); skipped where UB_TEST_DOCKER is not set.
// The own container is given from outside: these tests do not run inside a container.

const docker = testDocker('ub-test');
const SECRET = 'ub-test-geheim-1';
const HOST = 'homeserver';
const OWN_ID = 'f'.repeat(64);
const SLEEP = ['sleep', '600'];
/** The times of the app a little shorter than in production; the stop and its waits stay real. */
const LIMITS = { ...DOCKER_LIMITS, startSettleMs: 500, healthPollMs: 500 };

/** Every file below `dir` (recursive), as bytes. */
function filesBelow(dir: string): Buffer[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name)));
}

/** Docker's time (RFC 3339 with up to nine digits) as nanoseconds, so that two times compare exactly. */
function nanosOf(text: string): bigint {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z$/.exec(text);
  if (match === null) throw new Error(`Keine Zeit von Docker: ${text}`);
  return BigInt(Date.parse(`${match[1]}Z`)) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

describe.skipIf(docker === null)('a group over „braucht" against the Docker of the runner', { timeout: 120_000 }, () => {
  const real = docker!;
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let configDir: string;
  let metaRoot: string;
  let templatesDir: string;
  let client: ResticClient;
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

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'ub-docker-group-')));
    dataRoot = path.join(tmp, 'mnt');
    fs.mkdirSync(path.join(dataRoot, 'user', 'appdata'), { recursive: true });
    configDir = path.join(tmp, 'config');
    metaRoot = path.join(tmp, 'shm');
    templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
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
  }, 60_000);

  afterEach(async () => {
    db.close();
    await real.removeAll();
    await real.cleanDir(tmp);
  }, 60_000);

  const fullName = (name: string) => `ub-test-${name}`;

  /** A test container with its folder below appdata bound to /data, an item that ticks the target. */
  async function container(name: string, args: readonly string[]): Promise<{ id: string; item: Item }> {
    const dir = path.join(dataRoot, 'user', 'appdata', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'daten.txt'), `Daten von ${name}`);
    const id = await real.run(name, ['-v', `${dir}:/data`, '--init', ...args], SLEEP);
    const item = items.update(containers.ensureItem(fullName(name)).id, { enabled: true, targetIds: [target.id] });
    return { id, item };
  }

  /** State.<field> of a container as Docker tells it, in nanoseconds. */
  async function timeOf(id: string, field: 'StartedAt' | 'FinishedAt'): Promise<bigint> {
    const state = (JSON.parse((await engine.inspect(id))!.raw) as { State: Record<string, string> }).State;
    return nanosOf(state[field]!);
  }

  const stateOf = async (id: string) => (await engine.inspect(id))?.description.state;

  function runnerDeps(): RunnerDeps {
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
        limits: LIMITS, log: (line) => void lines.push(line),
      },
    };
  }

  it('suggests „ub-test-app braucht ub-test-db (env DB_HOST)" from the real descriptions; after the owner confirms, the run stops the app first and starts the database first', async () => {
    const database = await container('db', []);
    const app = await container('app', ['-e', `DB_HOST=${fullName('db')}`, '-e', `UB_GEHEIM=${SECRET}`]);

    // 1. The suggestion, read from Docker's own description of the two containers.
    const cache = new SuggestionCache({ engine, limits: DOCKER_LIMITS, hostNames: () => [], log: (line) => void lines.push(line) });
    const raw = await cache.fresh(new AbortController().signal);
    const mine = raw.filter((view) => [fullName('app'), fullName('db')].includes(view.name));
    expect(mine).toEqual([{ name: fullName('app'), needs: fullName('db'), reason: 'env', variable: 'DB_HOST' }]);
    const open = openSuggestions(raw, containers).filter((view) => view.name === fullName('app'));
    expect(open).toEqual(mine);
    // The value of the other variable is in no answer of the suggestions.
    expect(JSON.stringify(raw)).not.toContain(SECRET);
    expect(JSON.stringify(cache.cached())).not.toContain(SECRET);

    // 2. The owner confirms: the app needs the database.
    containers.setNeedsByName(fullName('app'), [fullName('db')]);

    // 3. One run over both: during the backup both are off.
    let during: { app: string | undefined; db: string | undefined } | null = null;
    const original = client.backup.bind(client);
    client.backup = async (...args: Parameters<ResticClient['backup']>) => {
      during ??= { app: await stateOf(app.id), db: await stateOf(database.id) };
      return original(...args);
    };
    const firstStart = { app: await timeOf(app.id, 'StartedAt'), db: await timeOf(database.id, 'StartedAt') };
    const runId = runs.add('manual', { kind: 'area', area: 'docker' });
    const result = await runBackup(runnerDeps(), runId, { scope: { kind: 'area', area: 'docker' }, trigger: 'manual' }, new AbortController().signal);
    const steps: RunStep[] = runs.get(runId)!.steps;
    expect(result).toBe('ok');
    expect(during).toEqual({ app: 'exited', db: 'exited' });

    // Docker's own times: the app ended before the database, the database started before the app.
    const stopped = { app: await timeOf(app.id, 'FinishedAt'), db: await timeOf(database.id, 'FinishedAt') };
    const started = { app: await timeOf(app.id, 'StartedAt'), db: await timeOf(database.id, 'StartedAt') };
    expect(stopped.app < stopped.db).toBe(true);
    expect(started.db < started.app).toBe(true);
    // Started again, after both were off.
    expect(started.db > firstStart.db && started.app > firstStart.app).toBe(true);
    expect(started.db > stopped.app && started.db > stopped.db).toBe(true);

    // Both are saved, both run, the crash list is empty.
    expect(steps.filter((step) => step.code === 'container_stopped')).toHaveLength(2);
    expect(steps.filter((step) => step.code === 'container_started')).toHaveLength(2);
    expect(steps.filter((step) => step.code === 'backup_done')).toHaveLength(2);
    for (const one of [app, database]) {
      expect(await client.snapshots(repo, ['kind-docker', `item-${one.item.id}`])).toHaveLength(1);
      expect(await stateOf(one.id)).toBe('running');
    }
    expect(units.list()).toEqual([]);

    // The value of the variable is nowhere: not in a file of the config folder, not in a log line, not in the run.
    const stored = filesBelow(configDir);
    expect(stored.length).toBeGreaterThan(0);
    for (const bytes of stored) expect(bytes.includes(SECRET)).toBe(false);
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(JSON.stringify(runs.get(runId))).not.toContain(SECRET);
    expect(fs.readdirSync(path.join(metaRoot, 'container'))).toEqual([]);
  });
});
