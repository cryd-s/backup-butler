import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunStep } from '../api-types.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { DOCKER_LIMITS } from '../limits.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import { treePathOf } from '../restic/tree-path.ts';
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
import { FakeDocker } from './fake.ts';
import { META_FILE, TEMPLATE_FILE } from './meta.ts';

// A container backed up by the run with the real restic 0.20.0: the stand-in for Docker, its paths in a test folder,
// a local target (Design 11, „Integration mit echtem restic").

const SECRET = 'ub-test-geheim-1';
const HOST = 'homeserver';
const MIB = 1024 * 1024;

/** Every file below `dir` (recursive), as bytes. */
function filesBelow(dir: string): Buffer[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name)));
}

describe('a container backup with the real restic', () => {
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let appdata: string;
  let configDir: string;
  let metaRoot: string;
  let templatesDir: string;
  let passwordFile: string;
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
  let fake: FakeDocker;
  let nextcloud: Item;
  let lines: string[];

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-docker-backup-int-')));
    dataRoot = path.join(tmp, 'mnt');
    appdata = path.join(dataRoot, 'user', 'appdata', 'nextcloud');
    fs.mkdirSync(path.join(appdata, 'config'), { recursive: true });
    fs.writeFileSync(path.join(appdata, 'config', 'config.php'), '<?php $CONFIG = [];');
    fs.writeFileSync(path.join(appdata, 'daten.bin'), crypto.randomBytes(2 * MIB));
    configDir = path.join(tmp, 'config');
    metaRoot = path.join(tmp, 'shm');
    templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    fs.writeFileSync(path.join(templatesDir, 'my-nextcloud.xml'), `<Container><Name>nextcloud</Name><Config Name="DB_PASS">${SECRET}</Config></Container>`);
    passwordFile = path.join(tmp, 'passwort');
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
    fake = new FakeDocker({
      containers: [{
        name: 'nextcloud', env: [`DB_PASS=${SECRET}`, 'TZ=Europe/Berlin'],
        mounts: [{ type: 'bind', source: appdata, destination: '/config', rw: true }],
      }],
      ownName: 'unraid-backup', stoppedUnits: units,
    });
    nextcloud = items.update(containers.ensureItem('nextcloud').id, { enabled: true, targetIds: [target.id] });
    lines = [];
  }, 60_000);

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    expect(hangingFileCalls()).toBe(0);
  });

  function deps(): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: {
        access: vi.fn<TargetService['access']>(() => repo),
        check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null })),
      },
      restic: client, serverName: HOST, configDir, sharesRoot: path.join(dataRoot, 'user'), events: new RunEvents(),
      log: (line) => void lines.push(line),
      docker: {
        engine: fake, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
        limits: DOCKER_LIMITS, sleep: async () => {}, log: (line) => void lines.push(line),
      },
    };
  }

  async function run(): Promise<{ id: string; result: string; steps: RunStep[] }> {
    const id = runs.add('manual', { kind: 'item', itemId: nextcloud.id });
    const result = await runBackup(deps(), id, { scope: { kind: 'item', itemId: nextcloud.id }, trigger: 'manual' }, new AbortController().signal);
    return { id, result, steps: runs.get(id)!.steps };
  }

  /** A file of a state, as restic dumps it. */
  function dump(stateId: string, file: string): string {
    const result = runResticForTest(binary, ['dump', '--no-cache', `--repo=${repo.location}`, stateId, treePathOf(file)], {
      PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile,
    });
    if (result.status !== 0) throw new Error(`restic dump ended with ${result.status}: ${result.stderr}`);
    return result.stdout;
  }

  const metaDir = () => path.join(metaRoot, 'container', 'nextcloud');

  it('the state holds the paths and container.json with the content of raw', { timeout: 30_000 }, async () => {
    const { result } = await run();
    expect(result).toBe('ok');
    const states = await client.snapshots(repo, ['kind-docker', `item-${nextcloud.id}`]);
    expect(states).toHaveLength(1);
    const [state] = states;
    expect(state!.tags).toEqual(['kind-docker', `item-${nextcloud.id}`, 'name-nextcloud']);
    expect(state!.host).toBe(HOST);
    expect([...state!.paths].sort()).toEqual([appdata, metaDir()].sort());
    expect(dump(state!.id, path.join(appdata, 'config', 'config.php'))).toBe('<?php $CONFIG = [];');
    // The description as Docker delivered it after the stop, word for word, and the template.
    const description = dump(state!.id, path.join(metaDir(), META_FILE));
    const id = (await fake.list()).find((one) => one.name === 'nextcloud')!.id;
    const raw = JSON.parse((await fake.inspect(id))!.raw) as { State: { Status: string } };
    expect(JSON.parse(description)).toEqual({ ...raw, State: { ...raw.State, Status: 'exited' } });
    expect(dump(state!.id, path.join(metaDir(), TEMPLATE_FILE))).toContain(SECRET);
    expect(fake.stateOf('nextcloud')).toBe('running');
    expect(units.list()).toEqual([]);
  });

  it('a second backup stores only the changes', { timeout: 30_000 }, async () => {
    const first = await run();
    expect(first.result).toBe('ok');
    fs.writeFileSync(path.join(appdata, 'config', 'neu.txt'), 'eine kleine Änderung');
    const second = await run();
    expect(second.result).toBe('ok');
    const newBytes = (steps: RunStep[]) => Number(steps.find((step) => step.code === 'backup_done')!.data.newBytes);
    expect(newBytes(first.steps)).toBeGreaterThan(MIB);
    expect(newBytes(second.steps)).toBeLessThan(64 * 1024);
    expect(await client.snapshots(repo, ['kind-docker', `item-${nextcloud.id}`])).toHaveLength(2);
  });

  it('thinning with kind-docker leaves a folder state standing', { timeout: 30_000 }, async () => {
    // A folder's state at the same target, by the same host.
    const docs = path.join(dataRoot, 'user', 'Dokumente');
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, 'brief.txt'), 'Brief');
    await client.backup(repo, { paths: [docs], excludes: [], tags: ['kind-folder', 'item-ordner-1', 'name-dokumente'], host: HOST });
    items.update(nextcloud.id, { retention: { daily: 1, weekly: 0, monthly: 0 } });
    expect((await run()).result).toBe('ok');
    const second = await run();
    expect(second.result).toBe('ok');
    expect(second.steps.find((step) => step.code === 'states_removed')!.data).toMatchObject({ count: 1 });
    expect(await client.snapshots(repo, ['kind-docker', `item-${nextcloud.id}`])).toHaveLength(1);
    expect(await client.snapshots(repo, ['kind-folder', 'item-ordner-1'])).toHaveLength(1);
  });

  it('after the run the meta folder is empty, and the test value is nowhere in the database, the log or a step', { timeout: 30_000 }, async () => {
    const { id, result } = await run();
    expect(result).toBe('ok');
    expect(fs.readdirSync(path.join(metaRoot, 'container'))).toEqual([]);
    // The database (with its write-ahead log) as it lies on the disk.
    const stored = filesBelow(configDir);
    expect(stored.length).toBeGreaterThan(0);
    for (const bytes of stored) expect(bytes.includes(SECRET)).toBe(false);
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(JSON.stringify(runs.get(id))).not.toContain(SECRET);
  });
});
