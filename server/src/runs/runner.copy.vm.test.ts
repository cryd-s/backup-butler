import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunScope, RunStep, RunTrigger, TargetKind } from '../api-types.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { VM_LIMITS } from '../limits.ts';
import {
  type BackupOutcome, type CopyOutcome, type RepoAccess, type ResticClient, type SnapshotInfo, ResticError,
} from '../restic/client.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import type { TargetHealth, TargetService } from '../targets/service.ts';
import { FakeVm, type FakeVmInit } from '../vm/fake.ts';
import { settleVmWatchers, stopVmWatchers } from '../vm/hold.ts';
import { expectNoVmLeftOff, noteVms } from '../vm/hold.test-helper.ts';
import { RunEvents } from './events.ts';
import { ABORT_BY_STOP, ABORT_BY_YIELD, runBackup, type RunnerDeps } from './runner.ts';

// Teil 5 in the run, VMs (Design 3, 4, 6; CL3, CP16, CP35): a VM is shut down only for a direct backup, once, and the
// other targets get copies after it runs again; an incomplete state fails at the entry. The stand-in of libvirt
// (FakeVm) refuses a shutdown without an entry on the crash list; the stand-in of restic keeps each target's states.

type Backup = ResticClient['backup'];
type Copy = ResticClient['copy'];
type ListStates = ResticClient['listStates'];

const START = '2026-12-04T03:00:00.000Z';
const HOUR = 3_600_000;
const MIN = 60_000;
const all: RunScope = { kind: 'all' };
const WIN = { uuid: '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a', name: 'Windows 11' } as const;

const slash = (p: string): string => p.replaceAll('\\', '/');

describe('runBackup with copies (Teil 5): VMs', () => {
  let tmp: string;
  let shares: string;
  let domains: string;
  let configDir: string;
  let metaRoot: string;
  let serverRoot: string;
  let db: DatabaseSync;
  let t: Date;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let units: StoppedUnitStore;
  let vms: VmStore;
  let hub: RunEvents;
  let controller: AbortController;
  let stopController: AbortController;
  let logs: string[];
  let inits: FakeVmInit[];
  let vmFake: FakeVm | null;
  let runId: string;
  let repos: Map<string, SnapshotInfo[]>;
  let seq: number;
  let order: string[];
  /** For each backup and copy: the state of the VM while it ran. */
  let seen: { what: string; state: string }[];
  let unreachable: Map<string, TargetHealth['problem'] | undefined>;
  let backup: Mock<Backup>;
  let copy: Mock<Copy>;
  let listStates: Mock<ListStates>;
  let check: Mock<TargetService['check']>;
  let withTwoTargets: Mock<TargetService['withTwoTargets']>;
  let lokal: Target;
  let zweite: Target;

  const now = (): Date => t;
  const advance = (ms: number): void => {
    t = new Date(t.getTime() + ms);
  };
  const ago = (ms: number): string => new Date(t.getTime() - ms).toISOString();
  const steps = (id = runId): RunStep[] => runs.get(id)!.steps;
  const stepsOf = (code: string, id = runId): RunStep[] => steps(id).filter((s) => s.code === code);
  const repoOf = (where: Target): RepoAccess => ({ location: where.location, passwordFile: path.join(configDir, 'pw') });
  const fakeCalls = (op: string): string[] => fake().calls.filter((c) => c.startsWith(`${op} `));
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
  const vmState = (): string => fake().vm(WIN.uuid).state;
  const of = (method: string): string[] => order.filter((line) => line.startsWith(`${method} `));

  function fake(): FakeVm {
    vmFake ??= new FakeVm({ vms: inits, serverRoot, now, requireListed: units });
    return vmFake;
  }

  /** A target cleaned up just now; without `dir` one over the internet gets its own address. */
  function addTarget(name: string, kind: TargetKind, dir?: string): Target {
    const made = targets.add({
      name, kind, ...(dir === undefined ? {} : { location: path.join(tmp, dir) }), repoId: createHash('sha256').update(name).digest('hex'),
    });
    targets.setLastPrunedAt(made.id, START);
    return targets.get(made.id)!;
  }

  function folder(name: string, on: Target[]): Item {
    const dir = path.join(shares, name);
    fs.mkdirSync(dir, { recursive: true });
    return items.addFolder(dir, [], on.map((where) => where.id));
  }

  /** Windows 11 with one raw disk, without NVRAM and TPM; switched on, ticking `on`. */
  function vm(on: Target[]): Item {
    const disk = path.join(domains, WIN.name, 'vdisk1.img');
    fs.mkdirSync(path.dirname(disk), { recursive: true });
    fs.writeFileSync(disk, 'x'.repeat(4096));
    inits.push({
      uuid: WIN.uuid, name: WIN.name, state: 'running',
      xml: `<domain type='kvm'><name>${WIN.name}</name><uuid>${WIN.uuid}</uuid><os><type arch='x86_64'>hvm</type></os>`
        + `<devices><disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='${slash(disk)}'/>`
        + `<target dev='hdc' bus='virtio'/></disk><graphics type='vnc' port='-1' passwd='ub-test-geheim-1'/></devices></domain>`,
    });
    const made = vms.ensureItem(WIN.uuid, WIN.name);
    return items.update(made.id, { enabled: true, targetIds: on.map((where) => where.id) });
  }

  /** A state of the VM in the target, counted by its pair; its id. */
  function counted(item: Item, where: Target, time: string): string {
    const id = newId();
    statesAt(repoOf(where)).push({ id, time, tags: ['kind-vm', `item-${item.id}`], paths: ['/x'], host: 'homeserver', summary: null });
    pairs.ensure(item.id, where.id);
    pairs.update(item.id, where.id, { lastResult: 'ok', lastSuccessAt: time, lastSnapshotId: id, firstComplete: true });
    return id;
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: { access: (where) => repoOf(where), check, withTwoTargets: withTwoTargets as TargetService['withTwoTargets'] },
      restic: {
        backup, copy, listStates,
        unlock: vi.fn(async () => {}),
        usedBytes: vi.fn(async (repo: RepoAccess) => {
          order.push(`usedBytes ${nameAt(repo)}`);
          return 5000;
        }),
        forget: vi.fn(async (repo: RepoAccess) => {
          order.push(`forget ${nameAt(repo)}`);
          return { removed: 0, kept: 1 };
        }),
        prune: vi.fn(async () => ({ freedBytes: 0 })),
        snapshots: vi.fn(async (repo: RepoAccess) => statesAt(repo)),
      },
      serverName: 'homeserver', configDir, sharesRoot: shares, events: hub, now, log: (line) => void logs.push(line),
      vm: {
        engine: fake(), stoppedUnits: units, vms, dataRoot: path.join(tmp, 'mnt'), metaRoot, checkTmpfs: false, limits: VM_LIMITS, now,
        sleep: async (ms, signal) => {
          if (!signal?.aborted) advance(ms);
        },
        log: (line) => void logs.push(line),
      },
      ...patch,
    };
  }

  async function run(scope: RunScope = all, trigger: RunTrigger = 'manual', patch: Partial<RunnerDeps> = {}) {
    await noteVms(fake(), units);
    runId = runs.add(trigger, scope);
    return runBackup(deps(patch), runId, { scope, trigger }, controller.signal, stopController.signal);
  }

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-copy-vm-')));
    shares = path.join(tmp, 'mnt', 'user');
    domains = path.join(shares, 'domains');
    fs.mkdirSync(domains, { recursive: true });
    configDir = path.join(tmp, 'config');
    metaRoot = path.join(tmp, 'shm');
    serverRoot = path.join(tmp, 'server');
    fs.mkdirSync(serverRoot);
    db = openDatabase(configDir);
    t = new Date(START);
    items = new ItemStore(db, now);
    targets = new TargetStore(db, now);
    pairs = new PairStore(db);
    runs = new RunStore(db, now);
    units = new StoppedUnitStore(db, now);
    vms = new VmStore(db, items, new AreaStore(db), new SettingsStore(db), now);
    hub = new RunEvents();
    controller = new AbortController();
    stopController = new AbortController();
    logs = [];
    inits = [];
    vmFake = null;
    repos = new Map();
    seq = 0;
    order = [];
    seen = [];
    unreachable = new Map();
    lokal = addTarget('Lokale Platte', 'local', 'lokal');
    zweite = addTarget('Zweite Platte', 'local', 'zweite');
    backup = vi.fn<Backup>(async (repo, request) => {
      const id = newId();
      order.push(`backup ${nameAt(repo)}`);
      seen.push({ what: `backup ${nameAt(repo)}`, state: request.tags[0] === 'kind-vm' ? vmState() : 'running' });
      statesAt(repo).push({ id, time: t.toISOString(), tags: request.tags, paths: request.paths, host: request.host, summary: null });
      const outcome: BackupOutcome = {
        snapshotId: id, newBytes: 1024, totalBytes: 4096, files: 3, durationSeconds: 2, unreadable: [], complete: true,
      };
      return outcome;
    });
    copy = vi.fn<Copy>(async (dest, source, ids): Promise<CopyOutcome> => {
      order.push(`copy ${nameAt(source)}>${nameAt(dest)}`);
      seen.push({ what: `copy ${nameAt(source)}>${nameAt(dest)}`, state: vmState() });
      const saved: CopyOutcome['saved'] = [];
      for (const id of ids) {
        const from = statesAt(source).find((state) => state.id === id);
        if (from === undefined) throw new ResticError('copy', 'other', 1, '');
        if (statesAt(dest).some((state) => state.original === id)) continue;
        const made = newId();
        statesAt(dest).push({ ...from, id: made, original: id });
        saved.push({ id8: made.slice(0, 8), sourceId8: id.slice(0, 8) });
      }
      return { saved };
    });
    listStates = vi.fn<ListStates>(async (repo, tags) => statesAt(repo).filter((state) => tags.every((tag) => state.tags.includes(tag))));
    check = vi.fn<TargetService['check']>(async (id) => {
      if (!unreachable.has(id)) return { reachable: true, freeBytes: 1000, totalBytes: 2000 };
      const problem = unreachable.get(id);
      return { reachable: false, freeBytes: null, totalBytes: null, ...(problem === undefined ? {} : { problem }) };
    });
    withTwoTargets = vi.fn(async (source: Target, dest: Target, call: (dest: RepoAccess, source: RepoAccess) => Promise<unknown>) =>
      call(repoOf(dest), repoOf(source))) as unknown as Mock<TargetService['withTwoTargets']>;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stopVmWatchers();
    await settleVmWatchers();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(hangingFileCalls()).toBe(0);
  });

  it('a VM with two targets is shut down once and copied after the start', async () => {
    const windows = vm([lokal, zweite]);
    expect(await run({ kind: 'item', itemId: windows.id })).toBe('ok');
    expect(seen).toEqual([
      { what: 'backup Lokale Platte', state: 'shut off' },
      { what: 'copy Lokale Platte>Zweite Platte', state: 'running' },
    ]);
    expect(fakeCalls('shutdown')).toEqual([`shutdown ${WIN.uuid}`]);
    expect(fakeCalls('start')).toEqual([`start ${WIN.uuid}`]);
    const inSource = pairs.get(windows.id, lokal.id)!.lastSnapshotId!;
    const copied = statesAt(repoOf(zweite)).find((state) => state.original === inSource)!;
    expect(pairs.get(windows.id, zweite.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: copied.id, firstComplete: true });
    expect(pairs.copied(windows.id, zweite.id)).toEqual({ targetId: lokal.id, stateAt: copied.time });
    expect(stepsOf('copy_done')).toMatchObject([{ itemName: WIN.name, data: { sourceName: 'Lokale Platte', targetName: 'Zweite Platte' } }]);
    expectNoVmLeftOff(fake(), units);
  });

  it('an incomplete state of the VM: no further target, nothing copied, every pair red', async () => {
    const windows = vm([lokal, zweite]);
    counted(windows, zweite, ago(48 * HOUR));
    backup.mockImplementationOnce(async (repo) => {
      order.push(`backup ${nameAt(repo)}`);
      return {
        snapshotId: newId(), newBytes: 1, totalBytes: 1, files: 1, durationSeconds: 1,
        unreadable: [slash(path.join(domains, WIN.name, 'vdisk1.img'))], complete: false,
      };
    });
    expect(await run({ kind: 'item', itemId: windows.id })).toBe('error');
    expect(of('backup')).toEqual(['backup Lokale Platte']);
    expect(copy).not.toHaveBeenCalled();
    expect(stepsOf('vm_disk_unreadable')).toHaveLength(1);
    // CP35: also the pair that kept an older state of its own is red; no step of copying names it.
    expect(pairs.get(windows.id, lokal.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: null });
    expect(pairs.get(windows.id, zweite.id)).toMatchObject({ lastResult: 'error', firstComplete: true });
    expect(stepsOf('copy_direct')).toEqual([]);
    expect(fakeCalls('shutdown')).toHaveLength(1);
    expectNoVmLeftOff(fake(), units);
  });

  it('a VM that does not shut down: not backed up, its pair red, the VM runs on', async () => {
    const windows = vm([lokal]);
    inits.at(-1)!.shutdownAfterMs = 'never';
    expect(await run({ kind: 'item', itemId: windows.id })).toBe('error');
    expect(backup).not.toHaveBeenCalled();
    expect(stepsOf('vm_shutdown_timeout')).toHaveLength(1);
    // CP35: the pair never tried is red, so the overview says „Backup fehlgeschlagen“, not „wartet auf das erste Backup“.
    expect(pairs.get(windows.id, lokal.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: null });
    expect(vmState()).toBe('running');
  });

  it('the VM started meanwhile and nothing stored: no further direct backup, the target never begun is red too', async () => {
    const windows = vm([lokal, zweite]);
    backup.mockImplementationOnce(async (repo) => {
      order.push(`backup ${nameAt(repo)}`);
      fake().set(WIN.uuid, { state: 'running' });
      throw new ResticError('backup', 'locked', 11, '');
    });
    expect(await run({ kind: 'item', itemId: windows.id })).toBe('error');
    expect(stepsOf('vm_started_meanwhile')).toHaveLength(1);
    // The failure at the source turned Zweite Platte direct, but a VM that runs is not backed up: failed at the entry.
    expect(of('backup')).toEqual(['backup Lokale Platte']);
    expect(copy).not.toHaveBeenCalled();
    expect(stepsOf('copy_direct')).toEqual([]);
    expect(pairs.get(windows.id, lokal.id)).toMatchObject({ lastResult: 'error' });
    expect(pairs.get(windows.id, zweite.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: null });
    expectNoVmLeftOff(fake(), units);
  });

  it('the run of the second target never shuts the VM down', async () => {
    const windows = vm([lokal, zweite]);
    const fresh = counted(windows, lokal, ago(HOUR));
    expect(await run({ kind: 'target', targetId: zweite.id }, 'schedule')).toBe('ok');
    expect(fakeCalls('shutdown')).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expect(copy.mock.calls.map((call) => call[2])).toEqual([[fresh]]);
    expect(seen).toEqual([{ what: 'copy Lokale Platte>Zweite Platte', state: 'running' }]);
    expectNoVmLeftOff(fake(), units);
  });

  it('the VM started meanwhile: the state counts, the other targets get copies (CP16)', async () => {
    const windows = vm([lokal, zweite]);
    backup.mockImplementationOnce(async (repo, request) => {
      fake().set(WIN.uuid, { state: 'running' });
      const id = newId();
      order.push(`backup ${nameAt(repo)}`);
      statesAt(repo).push({ id, time: t.toISOString(), tags: request.tags, paths: request.paths, host: request.host, summary: null });
      return { snapshotId: id, newBytes: 1, totalBytes: 1, files: 1, durationSeconds: 1, unreadable: [], complete: true };
    });
    expect(await run({ kind: 'item', itemId: windows.id })).toBe('warning');
    expect(stepsOf('vm_started_meanwhile')).toMatchObject([{ itemName: WIN.name, level: 'warning' }]);
    // Started by someone else: the app does not start it; the state counts (yellow) and is copied, yellow too.
    expect(fakeCalls('start')).toEqual([]);
    expect(of('backup')).toEqual(['backup Lokale Platte']);
    expect(of('copy')).toEqual(['copy Lokale Platte>Zweite Platte']);
    expect(pairs.get(windows.id, lokal.id)).toMatchObject({ lastResult: 'warning' });
    expect(pairs.get(windows.id, zweite.id)).toMatchObject({ lastResult: 'warning', firstComplete: true });
    expectNoVmLeftOff(fake(), units);
  });

  it('a VM without a direct pair is not touched: libvirt is not asked to shut it down', async () => {
    const windows = vm([lokal, zweite]);
    counted(windows, lokal, ago(HOUR));
    expect(await run({ kind: 'target', targetId: zweite.id }, 'schedule')).toBe('ok');
    // Not even looked at: no call of libvirt names the VM.
    expect(fake().calls.filter((call) => call.includes(WIN.uuid))).toEqual([]);
    expect(units.list('vm')).toEqual([]);
    expect(of('copy')).toEqual(['copy Lokale Platte>Zweite Platte']);
    expectNoVmLeftOff(fake(), units);
  });

  it('the source drops out in the recheck: the waiting target in the house is backed up directly with copy_direct, one stop', async () => {
    folder('Dokumente', [lokal]);
    const windows = vm([lokal, zweite]);
    // The folder backs up for eleven minutes; then the Lokale Platte does not answer the check before the shutdown (ED17).
    backup.mockImplementationOnce(async (repo, request) => {
      order.push(`backup ${nameAt(repo)}`);
      advance(11 * MIN);
      unreachable.set(lokal.id, undefined);
      const id = newId();
      statesAt(repo).push({ id, time: t.toISOString(), tags: request.tags, paths: request.paths, host: request.host, summary: null });
      return { snapshotId: id, newBytes: 1, totalBytes: 1, files: 1, durationSeconds: 1, unreadable: [], complete: true };
    });
    expect(await run()).toBe('error');
    expect(stepsOf('target_unreachable')).toMatchObject([{ itemName: WIN.name, data: { targetName: 'Lokale Platte' } }]);
    expect(stepsOf('copy_direct')).toMatchObject([{
      itemName: WIN.name, data: { sourceName: 'Lokale Platte', targetName: 'Zweite Platte', reason: 'source_unreachable', vm: 1 },
    }]);
    expect(fakeCalls('shutdown')).toEqual([`shutdown ${WIN.uuid}`]);
    expect(seen).toEqual([{ what: 'backup Zweite Platte', state: 'shut off' }]);
    expect(pairs.get(windows.id, zweite.id)).toMatchObject({ lastResult: 'ok' });
    expect(copy).not.toHaveBeenCalled();
    expectNoVmLeftOff(fake(), units);
  });

  it('the copies come after the VMs, before the end of each target', async () => {
    folder('Dokumente', [lokal]);
    vm([lokal, zweite]);
    expect(await run()).toBe('ok');
    expect(order).toEqual([
      'backup Lokale Platte', 'backup Lokale Platte', 'copy Lokale Platte>Zweite Platte',
      // The end of each target (finishTarget): thinning and measuring after the copy.
      'forget Lokale Platte', 'forget Lokale Platte', 'usedBytes Lokale Platte',
      'forget Zweite Platte', 'usedBytes Zweite Platte',
    ]);
    expect(seen.map((one) => one.state)).toEqual(['running', 'shut off', 'running']);
    expectNoVmLeftOff(fake(), units);
  });

  it('the store throws while planning: nothing is stopped, the failure is written, the pairs are red', async () => {
    const windows = vm([lokal, zweite]);
    counted(windows, lokal, ago(HOUR));
    const own = counted(windows, zweite, ago(2 * HOUR));
    // CL14: the pair of the VM in its source cannot be read; only the plan reads it in the run of the Zweite Platte.
    const broken = Object.create(pairs) as PairStore;
    broken.get = (itemId, targetId) => {
      if (itemId === windows.id && targetId === lokal.id) throw new Error('database is locked');
      return pairs.get(itemId, targetId);
    };
    expect(await run({ kind: 'target', targetId: zweite.id }, 'schedule', { pairs: broken })).toBe('error');
    expect(stepsOf('backup_failed')).toMatchObject([{ itemName: WIN.name, level: 'error', data: { reason: 'other' } }]);
    expect(pairs.get(windows.id, zweite.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: own });
    // libvirt is not asked; nothing is backed up or copied.
    expect(fake().calls.filter((call) => call.includes(WIN.uuid))).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
    expect(stepsOf('copy_direct')).toEqual([]);
    expectNoVmLeftOff(fake(), units);
  });

  it('a throw between shutdown and start of a VM: it runs again', async () => {
    const windows = vm([lokal, zweite]);
    backup.mockImplementationOnce(async () => {
      throw new ResticError('backup', 'locked', 11, '');
    });
    // The step the course asks for after the failure cannot be written: the work throws while the VM is shut off.
    const throwing = Object.create(runs) as RunStore;
    throwing.addStep = (id, step) => {
      if (step.code === 'copy_direct') throw new Error('Speicher voll');
      return runs.addStep(id, step);
    };
    expect(await run({ kind: 'item', itemId: windows.id }, 'manual', { runs: throwing })).toBe('error');
    expect(fakeCalls('shutdown')).toEqual([`shutdown ${WIN.uuid}`]);
    expect(fakeCalls('start')).toEqual([`start ${WIN.uuid}`]);
    expect(vmState()).toBe('running');
    expect(copy).not.toHaveBeenCalled();
    expectNoVmLeftOff(fake(), units);
  });

  for (const how of ['cancel', 'stop'] as const) {
    it(`a ${how === 'cancel' ? 'cancel' : 'stop of the app'} during the direct backup while the VM is off: it runs again, no copy, the waiting copy untouched`, async () => {
      const windows = vm([lokal, zweite]);
      const own = counted(windows, zweite, ago(48 * HOUR));
      const before = pairs.get(windows.id, zweite.id);
      backup.mockImplementationOnce(async (repo) => {
        order.push(`backup ${nameAt(repo)}`);
        seen.push({ what: `backup ${nameAt(repo)}`, state: vmState() });
        if (how === 'stop') stopController.abort(ABORT_BY_STOP);
        controller.abort(how === 'stop' ? ABORT_BY_STOP : undefined);
        throw new ResticError('backup', 'cancelled', 130, '');
      });
      expect(await run({ kind: 'item', itemId: windows.id })).toBe(how === 'cancel' ? 'cancelled' : 'interrupted');
      expect(seen).toEqual([{ what: 'backup Lokale Platte', state: 'shut off' }]);
      expect(fakeCalls('shutdown')).toEqual([`shutdown ${WIN.uuid}`]);
      expect(fakeCalls('start')).toEqual([`start ${WIN.uuid}`]);
      expect(vmState()).toBe('running');
      expect(copy).not.toHaveBeenCalled();
      expect(stepsOf('copy_direct')).toEqual([]);
      expect(pairs.get(windows.id, zweite.id)).toEqual(before);
      expect(pairs.get(windows.id, zweite.id)!.lastSnapshotId).toBe(own);
      expectNoVmLeftOff(fake(), units);
    });
  }

  it('CL13: the USB-Platte as source is missing in the recheck: the waiting target is backed up directly with source_usb_missing', async () => {
    // A USB-Platte older than the Zweite Platte: the source of the VM.
    const usb = addTarget('USB-Platte', 'usb', 'usb');
    db.prepare('update targets set created_at = ? where id = ?').run('2026-01-01T00:00:00.000Z', usb.id);
    folder('Dokumente', [usb]);
    const windows = vm([usb, zweite]);
    // The folder backs up for eleven minutes; then the USB-Platte is gone before the shutdown (ED17).
    backup.mockImplementationOnce(async (repo, request) => {
      order.push(`backup ${nameAt(repo)}`);
      advance(11 * MIN);
      unreachable.set(usb.id, 'usb_missing');
      const id = newId();
      statesAt(repo).push({ id, time: t.toISOString(), tags: request.tags, paths: request.paths, host: request.host, summary: null });
      return { snapshotId: id, newBytes: 1, totalBytes: 1, files: 1, durationSeconds: 1, unreadable: [], complete: true };
    });
    await run();
    expect(stepsOf('copy_direct')).toMatchObject([{
      itemName: WIN.name, data: { sourceName: 'USB-Platte', targetName: 'Zweite Platte', reason: 'source_usb_missing', vm: 1 },
    }]);
    expect(stepsOf('copy_first_refused')).toEqual([]);
    expect(fakeCalls('shutdown')).toEqual([`shutdown ${WIN.uuid}`]);
    expect(seen).toEqual([{ what: 'backup Zweite Platte', state: 'shut off' }]);
    expect(pairs.get(windows.id, zweite.id)).toMatchObject({ lastResult: 'ok' });
    expect(copy).not.toHaveBeenCalled();
    expectNoVmLeftOff(fake(), units);
  });

  it('the run uploads goes on with a begun first copy of a VM, makes room, goes on: libvirt is never asked', async () => {
    const box = addTarget('Storage Box', 'storagebox');
    const windows = vm([lokal, box]);
    const state = counted(windows, lokal, ago(HOUR));
    pairs.ensure(windows.id, box.id);
    pairs.setUpload(windows.id, box.id, { doneBytes: 300, totalBytes: 1000, progressAt: ago(HOUR) });
    let yieldController: AbortController | null = null;
    const uploading = vi.fn<NonNullable<RunnerDeps['uploading']>>((_id, on) => {
      yieldController = on ? new AbortController() : null;
      return yieldController?.signal ?? null;
    });
    const copySizes = { size: vi.fn(async () => 1000) };
    // The first attempt makes room after 3 of 10 packs.
    copy.mockImplementationOnce(async (dest, source, _ids, onProgress, signal) => {
      order.push(`copy ${nameAt(source)}>${nameAt(dest)}`);
      seen.push({ what: `copy ${nameAt(source)}>${nameAt(dest)}`, state: vmState() });
      onProgress?.({ percent: 0.3, packsDone: 3, packsTotal: 10 });
      yieldController!.abort(ABORT_BY_YIELD);
      expect(signal!.aborted).toBe(true);
      throw new ResticError('copy', 'cancelled', 130, '');
    });
    expect(await run({ kind: 'uploads' }, 'schedule', { uploading, copySizes })).toBe('ok');
    expect(stepsOf('upload_paused')).toMatchObject([{ itemName: WIN.name, data: { targetName: 'Storage Box', reason: 'yield', copy: 1 } }]);
    expect(pairs.resumable()).toEqual([{ itemId: windows.id, targetId: box.id }]);

    advance(24 * HOUR);
    expect(await run({ kind: 'uploads' }, 'schedule', { uploading, copySizes })).toBe('ok');
    expect(copy.mock.calls.map((call) => call[2])).toEqual([[state], [state]]);
    expect(pairs.get(windows.id, box.id)).toMatchObject({ lastResult: 'ok', firstComplete: true });
    expect(pairs.resumable()).toEqual([]);
    // Never held: no call of libvirt names the VM, nothing is shut down, nothing backed up.
    expect(fake().calls.filter((call) => call.includes(WIN.uuid))).toEqual([]);
    expect(units.list('vm')).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expect(seen.map((one) => one.state)).toEqual(['running', 'running']);
    expectNoVmLeftOff(fake(), units);
  });

  it('M9: a target the VM unticks during the run gets no step of the plan and is not made red', async () => {
    const box = addTarget('Storage Box', 'storagebox');
    folder('Dokumente', [box]);
    const windows = vm([lokal, box]);
    counted(windows, lokal, ago(HOUR));
    // The source does not answer: the Box (no complete state) would be refused, its pair red.
    unreachable.set(lokal.id, undefined);
    backup.mockImplementationOnce(async (repo, request) => {
      order.push(`backup ${nameAt(repo)}`);
      // While the folder is backed up, the owner unticks the Box for the VM.
      items.update(windows.id, { targetIds: [lokal.id] });
      const id = newId();
      statesAt(repo).push({ id, time: t.toISOString(), tags: request.tags, paths: request.paths, host: request.host, summary: null });
      return { snapshotId: id, newBytes: 1, totalBytes: 1, files: 1, durationSeconds: 1, unreadable: [], complete: true };
    });
    await run();
    expect(stepsOf('copy_first_refused')).toEqual([]);
    expect(stepsOf('copy_direct')).toEqual([]);
    expect(pairs.get(windows.id, box.id)).toBeNull();
    expect(fake().calls.filter((call) => call.includes(WIN.uuid))).toEqual([]);
    expectNoVmLeftOff(fake(), units);
  });

  describe('K1: a Google Drive that a folder\'s backup closed earlier in the run (Google\'s daily limit or full)', () => {
    let drive: Target;

    /** Google Drive refuses every backup with `kind`, after restic's retries. */
    function driveRefuses(kind: 'upload_limit' | 'target_full'): void {
      const through = backup.getMockImplementation()!;
      backup.mockImplementation(async (repo, ...rest) => {
        if (repo.location !== drive.location) return through(repo, ...rest);
        order.push(`backup ${nameAt(repo)}`);
        throw new ResticError('backup', kind, 1, 'Fatal: unable to save snapshot');
      });
    }

    beforeEach(() => {
      drive = addTarget('Google Drive', 'gdrive');
    });

    it('a VM whose only target is the closed Google Drive: not shut down, libvirt not asked, its pair red with the reason', async () => {
      folder('Fotos', [drive]);
      const windows = vm([drive]);
      counted(windows, drive, ago(48 * HOUR));
      driveRefuses('upload_limit');
      expect(await run()).toBe('error');
      expect(of('backup')).toEqual(['backup Google Drive']);
      expect(fake().calls.filter((call) => call.includes(WIN.uuid))).toEqual([]);
      expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data, s.detail])).toEqual([
        ['Fotos', { reason: 'upload_limit', targetName: 'Google Drive' }, null],
        [WIN.name, { reason: 'upload_limit', targetName: 'Google Drive' }, null],
      ]);
      expect(pairs.get(windows.id, drive.id)).toMatchObject({ lastResult: 'error', lastSnapshotId: expect.any(String) });
      expect(of('usedBytes')).toEqual([]);
      expectNoVmLeftOff(fake(), units);
    });

    it('the closed Google Drive as the source of a VM: shut down once, backed up directly into the next target Regel E allows', async () => {
      // Both over the internet: Google Drive (older) is the source; the Storage Box has a complete state (Regel E).
      const box = addTarget('Storage Box', 'storagebox');
      folder('Fotos', [drive]);
      const windows = vm([drive, box]);
      counted(windows, drive, ago(48 * HOUR));
      counted(windows, box, ago(48 * HOUR));
      driveRefuses('target_full');
      expect(await run()).toBe('error');
      expect(of('backup')).toEqual(['backup Google Drive', 'backup Storage Box']);
      expect(seen.filter((one) => one.what === 'backup Storage Box')).toEqual([{ what: 'backup Storage Box', state: 'shut off' }]);
      expect(fakeCalls('shutdown')).toEqual([`shutdown ${WIN.uuid}`]);
      expect(fakeCalls('start')).toEqual([`start ${WIN.uuid}`]);
      expect(copy).not.toHaveBeenCalled();
      expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data])).toEqual([
        ['Fotos', { reason: 'target_full', targetName: 'Google Drive' }],
        [WIN.name, { reason: 'target_full', targetName: 'Google Drive' }],
      ]);
      expect(stepsOf('copy_direct')).toMatchObject([
        { itemName: WIN.name, data: { sourceName: 'Google Drive', targetName: 'Storage Box', reason: 'source_failed' } },
      ]);
      expect(pairs.get(windows.id, drive.id)).toMatchObject({ lastResult: 'error' });
      const ofBox = pairs.get(windows.id, box.id)!;
      expect(ofBox.lastResult).toBe('ok');
      expect(ofBox.lastSnapshotId).toBe(statesAt(repoOf(box)).at(-1)!.id);
      expect(of('usedBytes')).toEqual(['usedBytes Storage Box']);
      expectNoVmLeftOff(fake(), units);
    });

    it('a VM with the local source and the closed Google Drive: shut down once for the local target, the copy into Google Drive not started', async () => {
      folder('Fotos', [drive]);
      const windows = vm([lokal, drive]);
      counted(windows, drive, ago(48 * HOUR));
      driveRefuses('upload_limit');
      expect(await run()).toBe('error');
      expect(of('backup')).toEqual(['backup Google Drive', 'backup Lokale Platte']);
      expect(fakeCalls('shutdown')).toEqual([`shutdown ${WIN.uuid}`]);
      expect(copy).not.toHaveBeenCalled();
      expect(stepsOf('copy_failed').map((s) => [s.itemName, s.data])).toEqual([[
        WIN.name, { sourceName: 'Lokale Platte', targetKind: 'gdrive', reason: 'upload_limit', stateTime: null, targetName: 'Google Drive' },
      ]]);
      expect(pairs.get(windows.id, lokal.id)).toMatchObject({ lastResult: 'ok' });
      expect(pairs.get(windows.id, drive.id)).toMatchObject({ lastResult: 'error' });
      expectNoVmLeftOff(fake(), units);
    });
  });
});
