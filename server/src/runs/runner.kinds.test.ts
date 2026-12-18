import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Retention, RunScope } from '../api-types.ts';
import { FakeDocker, type FakeContainerInit } from '../docker/fake.ts';
import { expectNothingLeftStopped, noteRunning } from '../docker/group-run.test-helper.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { DOCKER_LIMITS } from '../limits.ts';
import type { BackupOutcome, RepoAccess, ResticClient } from '../restic/client.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { runBackup, type RunnerDeps } from './runner.ts';

// Etappe 9 (Design 3, 6; Review Focus 5): the numbers restic forget keeps after a backup. Wrong numbers delete states the
// owner wanted to keep: the entry's own, else those of its kind in this target (target_kinds), else the target's; never
// those of another kind or of the same kind in another target. Runs as runner.docker.test.ts: restic and the target
// service are stand-ins (forget records what it is given), Docker is the stand-in, the stores are real.

const START = '2026-12-03T03:00:00.000Z';
const all: RunScope = { kind: 'all' };

const OWN_ENTRY: Retention = { daily: 30, weekly: 10, monthly: 24 };
const DISK_TARGET: Retention = { daily: 7, weekly: 4, monthly: 12 };
const DISK_FOLDERS: Retention = { daily: 3, weekly: 2, monthly: 1 };
const DISK_DOCKER: Retention = { daily: 4, weekly: 4, monthly: 6 };
const SECOND_TARGET: Retention = { daily: 5, weekly: 5, monthly: 5 };
const SECOND_DOCKER: Retention = { daily: 9, weekly: 9, monthly: 9 };

describe('runBackup removes old states by the numbers of the entry, its kind in the target, the target', () => {
  let tmp: string;
  let dataRoot: string;
  let shares: string;
  let appdata: string;
  let configDir: string;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let kinds: TargetKindStore;
  let pairs: PairStore;
  let runs: RunStore;
  let containers: ContainerStore;
  let units: StoppedUnitStore;
  let disk: Target;
  let second: Target;
  let inits: FakeContainerInit[];
  let fake: FakeDocker | null;
  let forget: Mock<ResticClient['forget']>;
  const now = (): Date => new Date(START);
  const outcome: BackupOutcome = {
    snapshotId: 'snap-1', newBytes: 1024, totalBytes: 4096, files: 12, durationSeconds: 3, unreadable: [], complete: true,
  };
  const repoOf = (where: Target): RepoAccess => ({ location: where.location, passwordFile: path.join(configDir, 'pw') });

  function docker(): FakeDocker {
    fake ??= new FakeDocker({ containers: inits, ownName: 'unraid-backup', stoppedUnits: units });
    return fake;
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: { access: (where) => repoOf(where), check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: 1000, totalBytes: 2000 })) },
      restic: {
        backup: vi.fn<ResticClient['backup']>(async () => outcome), unlock: async () => {}, usedBytes: async () => 5000, forget,
        prune: async () => ({ freedBytes: 0 }), snapshots: async () => [],
      },
      serverName: 'homeserver', configDir, sharesRoot: shares, events: new RunEvents(), now,
      docker: {
        engine: docker(), stoppedUnits: units, containers, dataRoot, metaRoot: path.join(tmp, 'shm'),
        templatesDir: path.join(tmp, 'templates-user'), checkTmpfs: false, limits: DOCKER_LIMITS, sleep: async () => {}, now,
      },
      targetKinds: kinds,
      ...patch,
    };
  }

  async function run(patch: Partial<RunnerDeps> = {}): Promise<unknown> {
    const runId = runs.add('manual', all);
    return runBackup(deps(patch), runId, { scope: all, trigger: 'manual' }, new AbortController().signal, new AbortController().signal);
  }

  /** A local target, cleaned up just now (no clean-up is due), with its numbers. */
  function localTarget(name: string, dir: string, retention: Retention): Target {
    const made = targets.add({ name, kind: 'local', location: path.join(tmp, dir), repoId: createHash('sha256').update(dir).digest('hex') });
    targets.setLastPrunedAt(made.id, START);
    targets.setRetention(made.id, retention);
    return targets.get(made.id)!;
  }

  function folder(name: string): Item {
    const dir = path.join(shares, name);
    fs.mkdirSync(dir, { recursive: true });
    return items.addFolder(dir, [], [disk.id, second.id]);
  }

  /** A container of the stand-in with one path below appdata, ticked by hand (never by the default, Linux differs). */
  function container(name: string): Item {
    const dir = path.join(appdata, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'daten.txt'), name);
    inits.push({ name, state: 'running', mounts: [{ type: 'bind', source: dir, destination: '/config', rw: true }] });
    const made = containers.ensureItem(name);
    containers.setPathChoice(made.id, dir, true);
    return items.update(made.id, { enabled: true, targetIds: [disk.id, second.id] });
  }

  /** What each forget kept, by the target's place and the entry's tag. */
  function kept(): Map<string, Retention> {
    return new Map(forget.mock.calls.map(([repo, { tags, keep }]) => [`${repo.location}|${tags.join(',')}`, keep]));
  }
  const keyOf = (target: Target, item: Item): string =>
    `${target.location}|${item.kind === 'docker' ? 'kind-docker' : 'kind-folder'},item-${item.id}`;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-kinds-'));
    dataRoot = path.join(tmp, 'mnt');
    shares = path.join(dataRoot, 'user');
    appdata = path.join(shares, 'appdata');
    fs.mkdirSync(appdata, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'templates-user'));
    configDir = path.join(tmp, 'config');
    db = openDatabase(configDir);
    items = new ItemStore(db, now);
    targets = new TargetStore(db, now);
    kinds = new TargetKindStore(db);
    pairs = new PairStore(db);
    runs = new RunStore(db, now);
    containers = new ContainerStore(db, now);
    units = new StoppedUnitStore(db, now);
    inits = [];
    fake = null;
    forget = vi.fn<ResticClient['forget']>(async () => ({ removed: 0, kept: 1 }));
    disk = localTarget('Lokale Platte', 'ziel', DISK_TARGET);
    second = localTarget('Zweite Platte', 'ziel2', SECOND_TARGET);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(hangingFileCalls()).toBe(0);
  });

  it("forget keeps the entry's own numbers, else the kind's in this target, else the target's; a folder never gets docker's numbers", async () => {
    const dokumente = folder('Dokumente');
    items.update(dokumente.id, { retention: OWN_ENTRY });
    const fotos = folder('Fotos');
    const nextcloud = container('nextcloud');
    // The local disk: numbers for its folders and for Docker. The second disk: numbers for Docker only.
    kinds.set(disk.id, 'folders', { retention: DISK_FOLDERS });
    kinds.set(disk.id, 'docker', { retention: DISK_DOCKER });
    kinds.set(second.id, 'docker', { retention: SECOND_DOCKER });
    await noteRunning(docker());
    expect(await run()).toBe('ok');

    expect(kept()).toEqual(new Map([
      // Own numbers go before everything, in every target.
      [keyOf(disk, dokumente), OWN_ENTRY], [keyOf(second, dokumente), OWN_ENTRY],
      // A folder without own numbers: the folders' numbers of the local disk; in the second disk the target's, never
      // Docker's numbers there.
      [keyOf(disk, fotos), DISK_FOLDERS], [keyOf(second, fotos), SECOND_TARGET],
      // The container: Docker's numbers of each target, never the folders' of the local disk.
      [keyOf(disk, nextcloud), DISK_DOCKER], [keyOf(second, nextcloud), SECOND_DOCKER],
    ]));
    await expectNothingLeftStopped(docker(), units);
  });

  it('a container with own numbers keeps them, and a kind back to „wie das Ziel" keeps the target\'s again', async () => {
    const nextcloud = container('nextcloud');
    items.update(nextcloud.id, { retention: OWN_ENTRY });
    kinds.set(disk.id, 'docker', { retention: DISK_DOCKER });
    expect(await run()).toBe('ok');
    expect(kept().get(keyOf(disk, nextcloud))).toEqual(OWN_ENTRY);

    // Without own numbers and the kind back to the target: the target's numbers.
    forget.mockClear();
    items.update(nextcloud.id, { retention: null });
    kinds.set(disk.id, 'docker', { retention: null });
    expect(kinds.get(disk.id, 'docker')).toBeNull();
    expect(await run()).toBe('ok');
    expect(kept().get(keyOf(disk, nextcloud))).toEqual(DISK_TARGET);
    expect(kept().get(keyOf(second, nextcloud))).toEqual(SECOND_TARGET);
  });

  it('the numbers are read when the states are removed, after the backups', async () => {
    const fotos = folder('Fotos');
    kinds.set(disk.id, 'folders', { retention: DISK_FOLDERS });
    // The owner changes the numbers of the folders while the run backs up: the forget takes the new ones.
    const changed: Retention = { daily: 6, weekly: 6, monthly: 6 };
    const backup = vi.fn<ResticClient['backup']>(async () => {
      kinds.set(disk.id, 'folders', { retention: changed });
      return outcome;
    });
    const base = deps();
    expect(await run({ restic: { ...base.restic, backup } })).toBe('ok');
    expect(kept().get(keyOf(disk, fotos))).toEqual(changed);
  });

  it('without the store of the kinds (R16) every entry keeps the target\'s numbers, as before Etappe 9', async () => {
    const fotos = folder('Fotos');
    kinds.set(disk.id, 'folders', { retention: DISK_FOLDERS });
    expect(await run({ targetKinds: undefined })).toBe('ok');
    expect(kept().get(keyOf(disk, fotos))).toEqual(DISK_TARGET);
  });
});
