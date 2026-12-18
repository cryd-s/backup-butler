import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunScope } from '../api-types.ts';
import { FakeDocker } from '../docker/fake.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { DOCKER_LIMITS, LIMITS, testLimits, VM_LIMITS } from '../limits.ts';
import { escapeExclude, type BackupOutcome, type BackupRequest, type RepoAccess, type ResticClient } from '../restic/client.ts';
import { AreaStore } from '../store/areas.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import type { TargetService } from '../targets/service.ts';
import { FakeVm, type FakeVmInit } from '../vm/fake.ts';
import { settleVmWatchers, stopVmWatchers } from '../vm/hold.ts';
import { noteVms } from '../vm/hold.test-helper.ts';
import { RunEvents } from './events.ts';
import { GENERAL_EXCLUDES, runBackup, type RunnerDeps } from './runner.ts';

// Etappe 8 (Design 3.4, 3.5, B11): what the run hands to restic for exclusive shares of Unraid. The shares appdata,
// domains and exklusiv lie on the pool cache, each with Unraid's link mnt/user/<name> → ../cache/<name> (a relative
// symbolic link; a junction on Windows, which needs no rights there). The restic stand-in records each request.

type Backup = ResticClient['backup'];

const START = '2026-12-10T03:00:00.000Z';
const all: RunScope = { kind: 'all' };
const WIN = { uuid: '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a', name: 'Windows 11' } as const;

const slash = (p: string): string => p.replaceAll('\\', '/');

function outcome(): BackupOutcome {
  return { snapshotId: 'snap-1', newBytes: 1024, totalBytes: 4096, files: 3, durationSeconds: 2, unreadable: [], complete: true };
}

/** A VM description with one raw disk at `disk`, no NVRAM, no TPM. */
function description(disk: string): string {
  return `<domain type='kvm'><name>${WIN.name}</name><uuid>${WIN.uuid}</uuid>`
    + `<os><type arch='x86_64' machine='pc-q35-7.2'>hvm</type></os>`
    + `<devices><disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='${slash(disk)}'/>`
    + `<target dev='hdc' bus='virtio'/></disk></devices></domain>`;
}

describe('runBackup with exclusive shares of Unraid', () => {
  let tmp: string;
  let dataRoot: string;
  let shares: string;
  let pool: string;
  let configDir: string;
  let metaRoot: string;
  let serverRoot: string;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let units: StoppedUnitStore;
  let target: Target;
  let requests: BackupRequest[];
  let backup: Mock<Backup>;
  let controller: AbortController;
  let runId: string;

  const now = (): Date => new Date(START);
  const repoOf = (where: Target): RepoAccess => ({ location: where.location, passwordFile: path.join(configDir, 'pw') });

  /** Unraid's share link of `name`: user/<name> → ../cache/<name>, with the folder on the pool made. */
  function exclusive(name: string): string {
    fs.mkdirSync(path.join(pool, name), { recursive: true });
    const at = path.join(shares, name);
    if (process.platform === 'win32') fs.symlinkSync(path.join(pool, name), at, 'junction');
    else fs.symlinkSync(path.join('..', 'cache', name), at);
    return at;
  }

  /** A local target at `location`, cleaned up just now (no clean-up is due). */
  function localTarget(name: string, location: string): Target {
    const made = targets.add({ name, kind: 'local', location, repoId: createHash('sha256').update(location).digest('hex') });
    targets.setLastPrunedAt(made.id, START);
    return targets.get(made.id)!;
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: {
        access: vi.fn<TargetService['access']>((where) => repoOf(where)),
        check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: 1000, totalBytes: 2000 })),
      },
      restic: {
        backup, unlock: vi.fn(async () => {}), usedBytes: vi.fn(async () => 5000), forget: vi.fn(async () => ({ removed: 0, kept: 1 })),
        prune: vi.fn(async () => ({ freedBytes: 0 })), snapshots: vi.fn(async () => []),
      },
      serverName: 'homeserver', configDir, sharesRoot: shares, events: new RunEvents(), now, log: () => {},
      ...patch,
    };
  }

  async function run(patch: Partial<RunnerDeps> = {}): Promise<string> {
    runId = runs.add('manual', all);
    return runBackup(deps(patch), runId, { scope: all, trigger: 'manual' }, controller.signal);
  }

  const codes = (): string[] => runs.get(runId)!.steps.map((step) => `${step.itemName ?? '-'}:${step.code}`);

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-share-')));
    dataRoot = path.join(tmp, 'mnt');
    shares = path.join(dataRoot, 'user');
    pool = path.join(dataRoot, 'cache');
    fs.mkdirSync(shares, { recursive: true });
    fs.mkdirSync(pool, { recursive: true });
    configDir = path.join(tmp, 'config');
    metaRoot = path.join(tmp, 'shm');
    serverRoot = path.join(tmp, 'server');
    fs.mkdirSync(serverRoot);
    db = openDatabase(configDir);
    items = new ItemStore(db, now);
    targets = new TargetStore(db, now);
    pairs = new PairStore(db);
    runs = new RunStore(db, now);
    units = new StoppedUnitStore(db, now);
    target = localTarget('Lokale Platte', path.join(tmp, 'ziel'));
    controller = new AbortController();
    requests = [];
    backup = vi.fn<Backup>(async (_repo, request) => {
      requests.push(request);
      return outcome();
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stopVmWatchers();
    await settleVmWatchers();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(hangingFileCalls()).toBe(0);
  });

  it('a folder entry that is exactly a share link goes to restic as its real path, its excludes made with it', async () => {
    const share = exclusive('exklusiv');
    const real = path.join(pool, 'exklusiv');
    fs.mkdirSync(path.join(real, 'Cache [alt]'));
    // A target inside the share, written through the link; the app's data folder inside it, written as the real path.
    const inner = localTarget('Innen', path.join(share, 'ziel'));
    const ownData = path.join(real, 'unraid-backup');
    const item = items.addFolder(share, ['Cache [alt]'], [inner.id]);
    expect(await run({ configDir: ownData })).toBe('ok');
    expect(requests).toEqual([{
      paths: [real],
      host: 'homeserver',
      tags: ['kind-folder', `item-${item.id}`, 'name-exklusiv'],
      excludes: [
        escapeExclude(path.join(real, 'Cache [alt]')), escapeExclude(path.join(real, 'ziel')), escapeExclude(ownData), ...GENERAL_EXCLUDES,
      ],
    }]);
    // The entry keeps its written path; only restic gets the real one.
    expect(items.get(item.id)!.ref).toBe(share);
    expect(codes()).toEqual(['exklusiv:backup_started', 'exklusiv:backup_done']);
  });

  it('a folder entry below the link, a container path and a VM disk below it go as written', async () => {
    const sub = path.join(exclusive('exklusiv'), 'Ordner');
    fs.mkdirSync(path.join(pool, 'exklusiv', 'Ordner'));
    const folder = items.addFolder(sub, [], [target.id]);
    // The container's data below the share link appdata.
    const appdata = path.join(exclusive('appdata'), 'nextcloud');
    fs.mkdirSync(path.join(pool, 'appdata', 'nextcloud'));
    fs.writeFileSync(path.join(appdata, 'config.php'), 'x');
    const containers = new ContainerStore(db, now);
    const nextcloud = containers.ensureItem('nextcloud');
    // Etappe 16: a folder it leaves out goes as written too, below the path as restic gets it.
    const cache = path.join(appdata, 'Cache');
    items.update(nextcloud.id, { enabled: true, targetIds: [target.id], excluded: [cache] });
    const docker = new FakeDocker({
      containers: [{
        name: 'nextcloud', state: 'running', env: [], healthcheck: false,
        mounts: [{ type: 'bind', source: appdata, destination: '/data', rw: true }],
      }],
      ownName: 'unraid-backup', stoppedUnits: units,
    });
    const templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    // The VM's disk below the share link domains.
    const disk = path.join(exclusive('domains'), WIN.name, 'vdisk1.img');
    fs.mkdirSync(path.join(pool, 'domains', WIN.name));
    fs.writeFileSync(disk, 'x'.repeat(4096));
    const vms = new VmStore(db, items, new AreaStore(db), new SettingsStore(db), now);
    const init: FakeVmInit = { uuid: WIN.uuid, name: WIN.name, state: 'shut off', xml: description(disk) };
    const engine = new FakeVm({ vms: [init], serverRoot, now, requireListed: units });
    const windows = vms.ensureItem(WIN.uuid, WIN.name);
    items.update(windows.id, { enabled: true, targetIds: [target.id] });
    await noteVms(engine, units);

    const result = await run({
      docker: {
        engine: docker, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
        limits: DOCKER_LIMITS, sleep: async () => {}, now, log: () => {},
      },
      vm: {
        engine, stoppedUnits: units, vms, dataRoot, metaRoot, checkTmpfs: false, limits: VM_LIMITS, now,
        sleep: async () => {}, log: () => {},
      },
    });
    // No path is told as not saved, missing or over a link: every one is read below the share link as written.
    expect(codes().filter((code) => /path_not_saved|path_missing|file_problem|not_allowed|_failed/.test(code))).toEqual([]);
    expect(codes()).toEqual(expect.arrayContaining(['Ordner:backup_done', 'nextcloud:backup_done', 'Windows 11:backup_done']));
    expect(result).not.toBe('error');
    expect(requests.map((request) => request.tags.slice(0, 2))).toEqual([
      ['kind-folder', `item-${folder.id}`], ['kind-docker', `item-${nextcloud.id}`], ['kind-vm', `item-${windows.id}`],
    ]);
    expect(requests[0]!.paths).toEqual([sub]);
    expect(requests[1]!.paths).toEqual([appdata, path.join(metaRoot, 'container', 'nextcloud')]);
    expect(requests[1]!.excludes).toEqual([escapeExclude(cache), ...GENERAL_EXCLUDES]);
    expect(requests[2]!.paths).toEqual([slash(disk), path.join(metaRoot, 'vm', WIN.uuid)]);
  });

  /** nextcloud, switched on, with the share link `source` as its one path: its id and the docker part of a run. */
  function withShareLink(source: string): { id: string; containers: ContainerStore; patch: Partial<RunnerDeps> } {
    const containers = new ContainerStore(db, now);
    const nextcloud = containers.ensureItem('nextcloud');
    items.update(nextcloud.id, { enabled: true, targetIds: [target.id] });
    const docker = new FakeDocker({
      containers: [{
        name: 'nextcloud', state: 'running', env: [], healthcheck: false,
        mounts: [{ type: 'bind', source, destination: '/data', rw: true }],
      }],
      ownName: 'unraid-backup', stoppedUnits: units,
    });
    const templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    return {
      id: nextcloud.id,
      containers,
      patch: {
        docker: {
          engine: docker, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
          limits: DOCKER_LIMITS, sleep: async () => {}, now, log: () => {},
        },
      },
    };
  }

  it('a container path that is exactly the share link stays a link and is not backed up (QD9)', async () => {
    // Not the link of appdata: that one is the appdata folder itself, which is never wanted (Etappe 17, the test below).
    const daten = exclusive('daten');
    const { id, containers, patch } = withShareLink(daten);
    // No part of it is named appdata, so the owner ticks it (the temp folder of Linux has no such part either).
    containers.setPathChoice(id, daten, true);
    expect(await run(patch)).toBe('error');
    expect(codes()).toContain('nextcloud:container_path_missing');
    expect(requests).toEqual([]);
  });

  it('the share link of appdata is the appdata folder itself: never wanted, the container is backed up without it (Etappe 17)', async () => {
    // Before, the rule of appdata ticked it, a link is never read, and so the backup of the container failed.
    const appdata = exclusive('appdata');
    const { patch } = withShareLink(appdata);
    expect(await run(patch)).toBe('ok');
    expect(codes()).not.toContain('nextcloud:container_path_missing');
    const notSaved = runs.get(runId)!.steps.filter((step) => step.code === 'path_not_saved');
    expect(notSaved.map((step) => [step.data.path, step.data.reason])).toEqual([[appdata, 'appdata_root']]);
    expect(codes()).toContain('nextcloud:backup_done');
    expect(requests.map((request) => request.paths)).toEqual([[path.join(metaRoot, 'container', 'nextcloud')]]);
  });

  it('inside a target or the config folder counts by either way', async () => {
    const share = exclusive('exklusiv');
    const real = path.join(pool, 'exklusiv');
    const item = items.addFolder(share, [], [target.id]);
    // A target that holds the share, named by the pool way: the share is refused, nothing goes to restic.
    const holding = localTarget('Auf dem Pool', real);
    expect(await run()).toBe('error');
    expect(codes()).toContain('exklusiv:source_not_allowed');
    expect(requests).toEqual([]);
    targets.remove(holding.id);
    // The app's data folder that holds the share, named by the pool way and by the written way.
    for (const configAt of [pool, shares]) {
      expect(await run({ configDir: configAt }), configAt).toBe('error');
      expect(codes()).toContain('exklusiv:source_not_allowed');
    }
    expect(requests).toEqual([]);
    // Nothing of the kind: backed up from the real path.
    expect(await run()).toBe('ok');
    expect(requests.map((request) => request.paths)).toEqual([[real]]);
    expect(items.get(item.id)!.ref).toBe(share);
  });

  // Review r2 M2: the look of resticPathOf fails after the check of the folder accepted the share link. restic never gets
  // the link itself (one symlink node, an empty state told as good): the entry is refused as a path not allowed.
  it.each([
    ['the pool went away (ENOENT)', 'realpath', 'ENOENT'],
    ['the disk answers EIO at the link', 'lstat', 'EIO'],
  ] as const)('a share link whose second look fails is refused, restic is not started: %s', async (_label, call, code) => {
    const share = exclusive('exklusiv');
    items.addFolder(share, [], [target.id]);
    const real = fsp[call] as (...args: unknown[]) => Promise<unknown>;
    // Only the look of resticPathOf fails (its frame is on the stack); the check of the folder before it sees the disk.
    vi.spyOn(fsp, call).mockImplementation((async (...args: unknown[]) => {
      if (args[0] === share && (new Error().stack ?? '').includes('resticPathOf')) throw Object.assign(new Error(`${code} (Test)`), { code });
      return real.apply(fsp, args);
    }) as never);
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['exklusiv:backup_started', 'exklusiv:source_not_allowed']);
    expect(requests).toEqual([]);
  });

  describe('review r2 M1: the look of resticPaths at a whole share runs under the limit of a folder check and the run\'s signal', () => {
    /** nextcloud with its data in the whole share Medien (a plain folder directly below the shares). */
    function medienContainer(): { medien: string; patch: Partial<RunnerDeps> } {
      const medien = path.join(shares, 'Medien');
      fs.mkdirSync(medien);
      fs.writeFileSync(path.join(medien, 'film.txt'), 'x');
      const containers = new ContainerStore(db, now);
      const nextcloud = containers.ensureItem('nextcloud');
      items.update(nextcloud.id, { enabled: true, targetIds: [target.id] });
      // Medien is not appdata, so the owner ticks it. Without this the tests hang on the machine's temp folder: the one
      // of Windows has a part `AppData` (isAppdata ticks every path below it), the one of Linux has none.
      containers.setPathChoice(nextcloud.id, medien, true);
      const docker = new FakeDocker({
        containers: [{
          name: 'nextcloud', state: 'running', env: [], healthcheck: false,
          mounts: [{ type: 'bind', source: medien, destination: '/media', rw: true }],
        }],
        ownName: 'unraid-backup', stoppedUnits: units,
      });
      const templatesDir = path.join(tmp, 'templates-user');
      fs.mkdirSync(templatesDir);
      return {
        medien,
        patch: {
          docker: {
            engine: docker, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
            limits: DOCKER_LIMITS, sleep: async () => {}, now, log: () => {},
          },
        },
      };
    }

    /**
     * From the step backup_started on, lstat of `held` answers only after release (a share whose shfs hangs after the
     * check). `asked` turns true once such a call waits.
     */
    function holdAfterStart(held: string): { release: () => void; asked: () => boolean } {
      let armed = false;
      let waiting = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const addStep = runs.addStep.bind(runs);
      vi.spyOn(runs, 'addStep').mockImplementation((id, step) => {
        if (step.code === 'backup_started') armed = true;
        return addStep(id, step);
      });
      const real = fsp.lstat as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fsp, 'lstat').mockImplementation((async (...args: unknown[]) => {
        if (armed && args[0] === held) {
          waiting = true;
          await gate;
        }
        return real.apply(fsp, args);
      }) as never);
      return { release, asked: () => waiting };
    }

    /** The run's end, or 'hängt' when it has not ended 8 s after the call waits (far beyond the limit of 1 s). */
    async function endOrHang(ended: Promise<string>): Promise<string> {
      let timer: NodeJS.Timeout | undefined;
      const hang = new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve('hängt'), 8_000);
      });
      try {
        return await Promise.race([ended, hang]);
      } finally {
        clearTimeout(timer);
      }
    }

    it('a disk call that never returns ends with the limit; restic is not started', async () => {
      const { medien, patch } = medienContainer();
      const hold = holdAfterStart(medien);
      const limits = testLimits({ of: (c, k) => (c === 'folderCheck' ? 1_000 : LIMITS.of(c, k)), fileAccessMs: 1_000 });
      try {
        expect(await endOrHang(run({ ...patch, limits }))).toBe('error');
      } finally {
        hold.release();
      }
      expect(hold.asked()).toBe(true);
      expect(runs.get(runId)!.steps.find((step) => step.code === 'backup_failed')?.data).toMatchObject({ reason: 'timed_out', limitSeconds: 1 });
      expect(requests).toEqual([]);
      await vi.waitFor(() => expect(hangingFileCalls()).toBe(0));
    });

    it('an abort ends the wait', async () => {
      const { medien, patch } = medienContainer();
      const hold = holdAfterStart(medien);
      try {
        const ended = run(patch);
        await vi.waitFor(() => expect(hold.asked()).toBe(true));
        controller.abort();
        expect(await endOrHang(ended)).toBe('cancelled');
      } finally {
        hold.release();
      }
      expect(codes()).toContain('nextcloud:cancelled');
      expect(requests).toEqual([]);
      await vi.waitFor(() => expect(hangingFileCalls()).toBe(0));
    });
  });
});
