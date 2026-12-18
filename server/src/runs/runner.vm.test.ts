import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunScope, RunStep, ServerEvent } from '../api-types.ts';
import { FakeDocker } from '../docker/fake.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { DOCKER_LIMITS, VM_LIMITS } from '../limits.ts';
import { ResticError, type BackupOutcome, type BackupRequest, type RepoAccess, type ResticClient } from '../restic/client.ts';
import { AreaStore } from '../store/areas.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import type { TargetService } from '../targets/service.ts';
import { FakeVm, type FakeVmInit } from '../vm/fake.ts';
import { settleVmWatchers, stopVmWatchers } from '../vm/hold.ts';
import { expectNoVmLeftOff, noteVms } from '../vm/hold.test-helper.ts';
import * as manifestModule from '../vm/manifest.ts';
import { ManifestError } from '../vm/manifest.ts';
import { RunEvents } from './events.ts';
import { runBackup, type RunnerDeps } from './runner.ts';

// The run backs up VMs (Design 6, 4): after the folders and the containers, each switched-on VM in turn through the
// hold layer, with the stand-in for libvirt (FakeVm, which refuses a shutdown without an entry on the crash list) and
// the restic stand-in of the runner; the targets are local.

vi.mock('../vm/manifest.ts', async (original) => {
  const real = await original<typeof import('../vm/manifest.ts')>();
  return { ...real, parseManifest: vi.fn(real.parseManifest) };
});

type Backup = ResticClient['backup'];

const SECRET = 'ub-test-geheim-1';
const NVRAM_SECRET = 'UB-TEST-NVRAM-GEHEIM';
const TPM_SECRET = 'UB-TEST-TPM-GEHEIM';
const START = '2026-12-04T03:00:00.000Z';
const MIN = 60_000;
const all: RunScope = { kind: 'all' };
const QCOW2 = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vm', 'fixtures', 'qcow2');

const WIN = { uuid: '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a', name: 'Windows 11' } as const;
const HA = { uuid: '5f2c8d3b-0e4a-4b7f-9c6d-2a3b4c5d6e7f', name: 'Home Assistant' } as const;

const slash = (p: string): string => p.replaceAll('\\', '/');
const nvramPath = (uuid: string): string => `/etc/libvirt/qemu/nvram/${uuid}_VARS-pure-efi-tpm.fd`;
const tpmPath = (uuid: string): string => `/etc/libvirt/qemu/swtpm/tpm-states/${uuid}/tpm2/tpm2-00.permall`;

function outcome(patch: Partial<BackupOutcome> = {}): BackupOutcome {
  return { snapshotId: 'snap-1', newBytes: 1024, totalBytes: 4096, files: 3, durationSeconds: 2, unreadable: [], complete: true, ...patch };
}

function fileDisk(file: string, target = 'hdc', format = 'raw'): string {
  return `<disk type='file' device='disk'><driver name='qemu' type='${format}'/><source file='${slash(file)}'/><target dev='${target}' bus='virtio'/></disk>`;
}

interface DescriptionOptions {
  disks?: string; nvram?: 'path' | 'unreadable' | 'none'; tpm?: boolean;
  /** Another NVRAM path than the usual one. */
  nvramAt?: string;
  /** A folder of the TPM state of its own (backend/source type dir). */
  tpmSource?: string;
}

/** A description with the invented VNC password, an NVRAM path and an emulated TPM (unless told otherwise). */
function description(vm: { uuid: string; name: string }, options: DescriptionOptions = {}): string {
  const nvram = options.nvram ?? 'path';
  const nvramXml = nvram === 'none' ? '' : nvram === 'unreadable'
    ? `<nvram type='network'><source protocol='iscsi' name='nvram'/></nvram>`
    : `<nvram>${options.nvramAt ?? nvramPath(vm.uuid)}</nvram>`;
  const tpmBackend = options.tpmSource === undefined
    ? `<backend type='emulator' version='2.0'/>`
    : `<backend type='emulator' version='2.0'><source type='dir' path='${options.tpmSource}'/></backend>`;
  const tpm = options.tpm === false ? '' : `<tpm model='tpm-tis'>${tpmBackend}</tpm>`;
  return `<domain type='kvm'><name>${vm.name}</name><uuid>${vm.uuid}</uuid>`
    + `<os><type arch='x86_64' machine='pc-q35-7.2'>hvm</type><loader readonly='yes' type='pflash'>/usr/share/qemu/ovmf-x64/OVMF_CODE-pure-efi-tpm.fd</loader>${nvramXml}</os>`
    + `<devices>${options.disks ?? ''}${tpm}<graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/></devices></domain>`;
}

interface Call {
  repo: RepoAccess;
  request: BackupRequest;
  /** The state of every VM while restic worked. */
  states: Record<string, string>;
  /** For a VM: the files of its folder below META_ROOT while restic worked (path inside → content). */
  meta: Record<string, string> | null;
}

/** Every file below dir, by its path inside (with `/`), with its content. */
function readTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string, prefix: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full, `${prefix}${entry.name}/`);
      else out[`${prefix}${entry.name}`] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir, '');
  return out;
}

describe('runBackup with VMs', () => {
  let tmp: string;
  let dataRoot: string;
  let shares: string;
  let domains: string;
  let configDir: string;
  let metaRoot: string;
  let serverRoot: string;
  let db: DatabaseSync;
  let dbOpen: boolean;
  let t: Date;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let units: StoppedUnitStore;
  let vms: VmStore;
  let hub: RunEvents;
  let events: ServerEvent[];
  let target: Target;
  let controller: AbortController;
  let stopController: AbortController;
  let calls: Call[];
  let backup: Mock<Backup>;
  let check: Mock<TargetService['check']>;
  let forget: Mock<ResticClient['forget']>;
  let logs: string[];
  let inits: FakeVmInit[];
  let vmFake: FakeVm | null;
  let sleepHook: ((ms: number) => void) | null;
  let runId: string;

  const now = (): Date => t;
  const advance = (ms: number): void => {
    t = new Date(t.getTime() + ms);
  };
  const steps = (id = runId): RunStep[] => runs.get(id)!.steps;
  const codes = (id = runId): string[] => steps(id).map((s) => `${s.itemName ?? '-'}:${s.code}`);
  const stepsOf = (code: string, id = runId): RunStep[] => steps(id).filter((s) => s.code === code);
  const repoOf = (where: Target): RepoAccess => ({ location: where.location, passwordFile: path.join(configDir, 'pw') });
  const vmCalls = (): Call[] => calls.filter((c) => c.request.tags[0] === 'kind-vm');
  const fakeCalls = (op: string): string[] => fake().calls.filter((c) => c.startsWith(`${op} `));
  const metaDirOf = (uuid: string): string => path.join(metaRoot, 'vm', uuid);

  /** The stand-in, made once from the VMs declared so far; it refuses a shutdown without an entry in the crash list. */
  function fake(): FakeVm {
    vmFake ??= new FakeVm({ vms: inits, serverRoot, now, requireListed: units });
    return vmFake;
  }

  /** A file of the server's side (below serverRoot), as libvirt sees it. */
  function serverFile(serverPath: string, content: string): void {
    const at = path.join(serverRoot, ...serverPath.split('/').filter((part) => part !== ''));
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, content);
  }

  /** A disk file below domains/<vm>. */
  function diskFile(vm: { name: string }, name: string, content: string | Buffer = 'x'.repeat(4096)): string {
    const file = path.join(domains, vm.name, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }

  /**
   * A VM of the stand-in, switched on and ticking `on`: one raw disk vdisk1.img (unless `disks` is given), its NVRAM
   * and TPM state on the server's side (unless left out).
   */
  function vm(
    which: { uuid: string; name: string },
    options: { on?: Target[]; state?: FakeVmInit['state']; disks?: string; init?: Partial<FakeVmInit>; serverFiles?: boolean } & DescriptionOptions = {},
  ): Item {
    const disks = options.disks ?? fileDisk(diskFile(which, 'vdisk1.img'));
    if (options.serverFiles !== false) {
      if ((options.nvram ?? 'path') === 'path') serverFile(nvramPath(which.uuid), NVRAM_SECRET);
      if (options.tpm !== false) serverFile(tpmPath(which.uuid), TPM_SECRET);
    }
    inits.push({
      uuid: which.uuid, name: which.name, state: options.state ?? 'running',
      xml: description(which, { ...options, disks }), ...options.init,
    });
    const made = vms.ensureItem(which.uuid, which.name);
    return items.update(made.id, { enabled: true, targetIds: (options.on ?? [target]).map((where) => where.id) });
  }

  function vmDeps(): NonNullable<RunnerDeps['vm']> {
    return {
      engine: fake(), stoppedUnits: units, vms, dataRoot, metaRoot, checkTmpfs: false, limits: VM_LIMITS, now,
      sleep: async (ms, signal) => {
        if (signal?.aborted) return;
        advance(ms);
        sleepHook?.(ms);
      },
      log: (line) => void logs.push(line),
    };
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: { access: vi.fn<TargetService['access']>((where) => repoOf(where)), check },
      restic: {
        backup, unlock: vi.fn(async () => {}), usedBytes: vi.fn(async () => 5000), forget,
        prune: vi.fn(async () => ({ freedBytes: 0 })), snapshots: vi.fn(async () => []),
      },
      serverName: 'homeserver', configDir, sharesRoot: shares, events: hub, now, log: (line) => void logs.push(line),
      vm: vmDeps(),
      ...patch,
    };
  }

  async function run(scope: RunScope = all, patch: Partial<RunnerDeps> = {}) {
    // A stand-in without access cannot be noted; the test that cuts it notes before.
    await noteVms(fake(), units).catch(() => undefined);
    runId = runs.add('manual', scope);
    return runBackup(deps(patch), runId, { scope, trigger: 'manual' }, controller.signal, stopController.signal);
  }

  /** A local target, cleaned up just now (no clean-up is due). */
  function localTarget(name: string, dir: string): Target {
    const made = targets.add({ name, kind: 'local', location: path.join(tmp, dir), repoId: createHash('sha256').update(dir).digest('hex') });
    targets.setLastPrunedAt(made.id, START);
    return targets.get(made.id)!;
  }

  function folder(name: string, on: Target[] = [target]): Item {
    const dir = path.join(shares, name);
    fs.mkdirSync(dir, { recursive: true });
    return items.addFolder(dir, [], on.map((where) => where.id));
  }

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-vm-')));
    dataRoot = path.join(tmp, 'mnt');
    shares = path.join(dataRoot, 'user');
    domains = path.join(shares, 'domains');
    fs.mkdirSync(domains, { recursive: true });
    configDir = path.join(tmp, 'config');
    metaRoot = path.join(tmp, 'shm');
    serverRoot = path.join(tmp, 'server');
    fs.mkdirSync(serverRoot);
    db = openDatabase(configDir);
    dbOpen = true;
    t = new Date(START);
    items = new ItemStore(db, now);
    targets = new TargetStore(db, now);
    pairs = new PairStore(db);
    runs = new RunStore(db, now);
    units = new StoppedUnitStore(db, now);
    vms = new VmStore(db, items, new AreaStore(db), new SettingsStore(db), now);
    hub = new RunEvents();
    events = [];
    hub.on((e) => events.push(e));
    target = localTarget('Lokale Platte', 'ziel');
    controller = new AbortController();
    stopController = new AbortController();
    calls = [];
    logs = [];
    inits = [];
    vmFake = null;
    sleepHook = null;
    backup = vi.fn<Backup>(async (repo, request) => {
      const states: Record<string, string> = {};
      for (const init of inits) {
        try {
          states[init.name] = fake().vm(init.uuid).state;
        } catch {
          // gone from the stand-in
        }
      }
      const meta = request.tags[0] === 'kind-vm' ? readTree(request.paths.at(-1)!) : null;
      calls.push({ repo, request, states, meta });
      return outcome();
    });
    check = vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: 1000, totalBytes: 2000 }));
    forget = vi.fn<ResticClient['forget']>(async () => ({ removed: 0, kept: 1 }));
    vi.mocked(manifestModule.parseManifest).mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stopVmWatchers();
    await settleVmWatchers();
    if (dbOpen) db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(hangingFileCalls()).toBe(0);
  });

  // --- order and targets ---

  it('order: folders, docker, vms', async () => {
    const docs = folder('Dokumente');
    const appdata = path.join(shares, 'appdata', 'nextcloud');
    fs.mkdirSync(appdata, { recursive: true });
    const containers = new ContainerStore(db, now);
    const nextcloud = containers.ensureItem('nextcloud');
    items.update(nextcloud.id, { enabled: true, targetIds: [target.id] });
    const docker = new FakeDocker({
      containers: [{ name: 'nextcloud', state: 'running', env: [], mounts: [{ type: 'bind', source: appdata, destination: '/data', rw: true }], healthcheck: false }],
      ownName: 'unraid-backup', stoppedUnits: units,
    });
    const templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    const windows = vm(WIN);
    const result = await run(all, {
      docker: {
        engine: docker, stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
        limits: DOCKER_LIMITS, sleep: async () => {}, now, log: (line) => void logs.push(line),
      },
    });
    expect(result).toBe('ok');
    expect(calls.map((c) => c.request.tags.slice(0, 2))).toEqual([
      ['kind-folder', `item-${docs.id}`], ['kind-docker', `item-${nextcloud.id}`], ['kind-vm', `item-${windows.id}`],
    ]);
    // The folder and the container while the VM ran; the VM while it was off.
    expect(calls.map((c) => c.states[WIN.name])).toEqual(['running', 'running', 'shut off']);
    expect(runs.get(runId)).toMatchObject({ areas: ['folders', 'docker', 'vms'], itemCount: 3 });
    expectNoVmLeftOff(fake(), units);
  });

  it('two VMs one after the other, never both off', async () => {
    vm(WIN);
    vm(HA);
    expect(await run()).toBe('ok');
    // From the calls of the stand-in: the second is shut down only after the first was started again.
    const order = fake().calls.filter((c) => /^(shutdown|start|destroy) /.test(c));
    expect(order).toEqual([`shutdown ${WIN.uuid}`, `start ${WIN.uuid}`, `shutdown ${HA.uuid}`, `start ${HA.uuid}`]);
    // While each was backed up, the other ran.
    expect(vmCalls().map((c) => c.states)).toEqual([
      { [WIN.name]: 'shut off', [HA.name]: 'running' },
      { [WIN.name]: 'running', [HA.name]: 'shut off' },
    ]);
    expectNoVmLeftOff(fake(), units);
  });

  it('two targets in one run: one shutdown, two backups, home first', async () => {
    const box = targets.add({
      name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64),
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
    });
    // Made after the box: the house comes first all the same.
    const second = localTarget('Zweite Platte', 'ziel2');
    const windows = vm(WIN, { on: [box, target, second] });
    expect(await run({ kind: 'item', itemId: windows.id })).toBe('ok');
    expect(fakeCalls('shutdown')).toHaveLength(1);
    expect(fakeCalls('start')).toHaveLength(1);
    expect(vmCalls().map((c) => c.repo.location)).toEqual([target.location, second.location, box.location]);
    expect(vmCalls().every((c) => c.states[WIN.name] === 'shut off')).toBe(true);
    for (const where of [target, second, box]) expect(pairs.get(windows.id, where.id)).toMatchObject({ lastResult: 'ok' });
    expectNoVmLeftOff(fake(), units);
  });

  it('target unreachable: nothing touched', async () => {
    const windows = vm(WIN);
    check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
    expect(await run()).toBe('error');
    expect(stepsOf('target_unreachable')).toMatchObject([{ itemName: WIN.name, level: 'error' }]);
    expect(fake().calls).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
    expectNoVmLeftOff(fake(), units);
  });

  it('a target check older than 10 minutes is redone before the shutdown', async () => {
    folder('Dokumente');
    vm(WIN);
    const shutdownsAtCheck: number[] = [];
    check.mockImplementation(async () => {
      shutdownsAtCheck.push(vmFake === null ? 0 : fakeCalls('shutdown').length);
      return { reachable: true, freeBytes: 1000, totalBytes: 2000 };
    });
    // The folder backs up for eleven minutes.
    backup.mockImplementationOnce(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      advance(11 * MIN);
      return outcome();
    });
    expect(await run()).toBe('ok');
    expect(check).toHaveBeenCalledTimes(2);
    expect(check.mock.calls[1]).toEqual([target.id, expect.any(AbortSignal), { limit: 'runCheck' }]);
    // The second check came before the shutdown.
    expect(shutdownsAtCheck).toEqual([0, 0]);
    expect(vmCalls()).toHaveLength(1);
    expectNoVmLeftOff(fake(), units);
  });

  it('a target that does not answer the check again: its step, no shutdown', async () => {
    folder('Dokumente');
    const windows = vm(WIN);
    backup.mockImplementationOnce(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      advance(11 * MIN);
      check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
      return outcome();
    });
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['Dokumente:backup_started', 'Dokumente:backup_done', `${WIN.name}:target_unreachable`]);
    expect(fakeCalls('shutdown')).toEqual([]);
    expect(vmCalls()).toHaveLength(0);
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
    expectNoVmLeftOff(fake(), units);
  });

  it('one of two targets does not answer the check again: backed up into the other one only', async () => {
    folder('Dokumente');
    const second = localTarget('Zweite Platte', 'ziel2');
    const windows = vm(WIN, { on: [target, second] });
    backup.mockImplementationOnce(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      advance(11 * MIN);
      check.mockImplementation(async (id) => ({ reachable: id !== second.id, freeBytes: null, totalBytes: null }));
      return outcome();
    });
    expect(await run()).toBe('error');
    expect(stepsOf('target_unreachable')).toMatchObject([{ itemName: WIN.name, data: { targetName: 'Zweite Platte' } }]);
    expect(vmCalls().map((c) => c.repo.location)).toEqual([target.location]);
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'ok' });
    expect(pairs.get(windows.id, second.id)).toMatchObject({ lastResult: 'error' });
    expectNoVmLeftOff(fake(), units);
  });

  it('a paused VM whose other target does not answer: the pair of the reachable target stays as it was', async () => {
    folder('Dokumente');
    const second = localTarget('Zweite Platte', 'ziel2');
    const windows = vm(WIN, { on: [target, second], state: 'paused' });
    backup.mockImplementationOnce(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      advance(11 * MIN);
      check.mockImplementation(async (id) => ({ reachable: id !== second.id, freeBytes: null, totalBytes: null }));
      return outcome();
    });
    expect(await run()).toBe('error');
    expect(stepsOf('vm_paused')).toHaveLength(1);
    expect(pairs.get(windows.id, target.id)).toBeNull();
    expect(pairs.get(windows.id, second.id)).toMatchObject({ lastResult: 'error' });
    expect(fake().calls).toEqual([]);
  });

  // --- the table of Design 6 step 1 ---

  describe('the state of the VM (Design 6, step 1)', () => {
    it('running: shut down, backed up, started', async () => {
      vm(WIN);
      expect(await run()).toBe('ok');
      expect(codes()).toEqual([
        `${WIN.name}:vm_shut_down`, `${WIN.name}:backup_started`, `${WIN.name}:backup_done`, `${WIN.name}:vm_started`,
      ]);
      expect(stepsOf('vm_shut_down')[0]).toMatchObject({ level: 'info', data: { seconds: expect.any(Number) } });
      expect(vmCalls()[0]!.states[WIN.name]).toBe('shut off');
      expect(fake().vm(WIN.uuid).state).toBe('running');
      expectNoVmLeftOff(fake(), units);
    });

    for (const state of ['idle', 'blocked'] as const) {
      it(`${state}: shut down, backed up, started`, async () => {
        vm(WIN, { state });
        expect(await run()).toBe('ok');
        expect(fakeCalls('shutdown')).toHaveLength(1);
        expect(vmCalls()).toHaveLength(1);
        expect(stepsOf('vm_started')).toHaveLength(1);
        expect(fake().vm(WIN.uuid).state).toBe('running');
        expectNoVmLeftOff(fake(), units);
      });
    }

    it('shut off: backed up without touching it, stays off', async () => {
      vm(WIN, { state: 'shut off' });
      expect(await run()).toBe('ok');
      expect(codes()).toEqual([`${WIN.name}:vm_was_off`, `${WIN.name}:backup_started`, `${WIN.name}:backup_done`]);
      expect(stepsOf('vm_was_off')[0]!.level).toBe('info');
      expect(fake().calls.filter((c) => /^(shutdown|destroy|start) /.test(c))).toEqual([]);
      expect(JSON.parse(vmCalls()[0]!.meta!['manifest.json']!)).toMatchObject({ wasRunning: false });
      expect(fake().vm(WIN.uuid).state).toBe('shut off');
      expectNoVmLeftOff(fake(), units);
    });

    it('shut off but on the crash list („lief vorher"): the manifest says wasRunning, the VM is started at the end', async () => {
      const windows = vm(WIN, { state: 'shut off' });
      // A crash left it off during an earlier backup run.
      units.add({ kind: 'vm', unitId: WIN.uuid, name: WIN.name, itemId: windows.id, runId: 'r-alt', purpose: 'backup', waitSeconds: 300 });
      expect(await run()).toBe('ok');
      expect(fakeCalls('shutdown')).toEqual([]);
      expect(JSON.parse(vmCalls()[0]!.meta!['manifest.json']!)).toMatchObject({ wasRunning: true });
      expect(codes().at(-1)).toBe(`${WIN.name}:vm_started`);
      expect(fake().vm(WIN.uuid).state).toBe('running');
      expect(units.list('vm')).toEqual([]);
    });

    it('running, but off by itself before the shutdown and not on the list: wasRunning false, it stays off', async () => {
      vm(WIN);
      const original = fake().shutdown.bind(fake());
      vi.spyOn(fake(), 'shutdown').mockImplementation(async (uuid, signal) => {
        fake().set(uuid, { state: 'shut off' });
        return original(uuid, signal);
      });
      expect(await run()).toBe('ok');
      expect(stepsOf('vm_was_off')).toHaveLength(1);
      expect(JSON.parse(vmCalls()[0]!.meta!['manifest.json']!)).toMatchObject({ wasRunning: false });
      expect(fake().vm(WIN.uuid).state).toBe('shut off');
      expect(units.list('vm')).toEqual([]);
    });

    it('shut off with managed save: vm_managed_save, nothing backed up', async () => {
      const windows = vm(WIN, { state: 'shut off', init: { managedSave: true } });
      expect(await run()).toBe('error');
      expect(stepsOf('vm_managed_save')).toMatchObject([{ itemName: WIN.name, level: 'error' }]);
      expect(fake().calls).toEqual([]);
      expect(backup).not.toHaveBeenCalled();
      expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
      expectNoVmLeftOff(fake(), units);
    });

    it('paused: vm_paused warning, not touched, the pair as it was', async () => {
      const windows = vm(WIN, { state: 'paused' });
      expect(await run()).toBe('warning');
      expect(stepsOf('vm_paused')).toMatchObject([{ itemName: WIN.name, level: 'warning' }]);
      expect(fake().calls).toEqual([]);
      expect(backup).not.toHaveBeenCalled();
      expect(pairs.get(windows.id, target.id)).toBeNull();
      expectNoVmLeftOff(fake(), units);
    });

    it('pmsuspended: vm_suspended warning, not touched', async () => {
      vm(WIN, { state: 'pmsuspended' });
      expect(await run()).toBe('warning');
      expect(stepsOf('vm_suspended')).toMatchObject([{ itemName: WIN.name, level: 'warning' }]);
      expect(fake().calls).toEqual([]);
      expect(backup).not.toHaveBeenCalled();
      expectNoVmLeftOff(fake(), units);
    });

    it('in shutdown: waited for, backed up once off, stays off', async () => {
      vm(WIN, { state: 'in shutdown' });
      sleepHook = () => {
        if (fake().vm(WIN.uuid).state === 'in shutdown') fake().set(WIN.uuid, { state: 'shut off' });
      };
      expect(await run()).toBe('ok');
      expect(fakeCalls('shutdown')).toEqual([]);
      expect(codes()).toEqual([`${WIN.name}:vm_was_off`, `${WIN.name}:backup_started`, `${WIN.name}:backup_done`]);
      expect(fakeCalls('start')).toEqual([]);
      expect(fake().vm(WIN.uuid).state).toBe('shut off');
      expectNoVmLeftOff(fake(), units);
    });

    it('crashed: vm_crashed, not touched', async () => {
      vm(WIN, { state: 'crashed' });
      expect(await run()).toBe('error');
      expect(stepsOf('vm_crashed')).toMatchObject([{ itemName: WIN.name, level: 'error' }]);
      expect(fake().calls).toEqual([]);
      expect(backup).not.toHaveBeenCalled();
      expectNoVmLeftOff(fake(), units);
    });

    it('no state: vm_state_unknown, not touched', async () => {
      vm(WIN, { state: 'no state' });
      expect(await run()).toBe('error');
      expect(stepsOf('vm_state_unknown')).toMatchObject([{ itemName: WIN.name, level: 'error' }]);
      expect(fake().calls).toEqual([]);
      expect(backup).not.toHaveBeenCalled();
      expectNoVmLeftOff(fake(), units);
    });

    it('made only for a while (not persistent), running: vm_transient, no shutdown, the pair red', async () => {
      const windows = vm(WIN, { init: { persistent: false } });
      expect(await run()).toBe('error');
      expect(codes()).toEqual([`${WIN.name}:vm_transient`]);
      expect(stepsOf('vm_transient')).toMatchObject([{ itemName: WIN.name, level: 'error', data: {} }]);
      // A shutdown would end it for good: nothing is sent, nothing is written to the crash list.
      expect(fake().calls).toEqual([]);
      expect(units.list('vm')).toEqual([]);
      expect(backup).not.toHaveBeenCalled();
      expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
      expect(fake().vm(WIN.uuid).state).toBe('running');
      expectNoVmLeftOff(fake(), units);
    });

    it('gone from libvirt: vm_gone, nothing backed up', async () => {
      vm(WIN);
      fake().remove(WIN.uuid);
      expect(await run()).toBe('error');
      expect(stepsOf('vm_gone')).toMatchObject([{ itemName: WIN.name, level: 'error' }]);
      expect(backup).not.toHaveBeenCalled();
    });

    it('libvirt not reachable: libvirt_unreachable, nothing touched', async () => {
      const windows = vm(WIN);
      await noteVms(fake(), units);
      fake().setAccess('no_socket');
      expect(await run()).toBe('error');
      expect(stepsOf('libvirt_unreachable')).toMatchObject([{ itemName: WIN.name, level: 'error', data: {} }]);
      expect(fake().calls).toEqual([]);
      expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
      fake().setAccess('ok');
      expectNoVmLeftOff(fake(), units);
    });
  });

  // --- what is backed up (Design 4) ---

  it('the backup paths are every chain file plus the meta folder', async () => {
    const top = diskFile(WIN, 'over-rel.qcow2', fs.readFileSync(path.join(QCOW2, 'over-rel.qcow2')));
    const base = diskFile(WIN, 'base.raw', fs.readFileSync(path.join(QCOW2, 'base.raw')));
    const data = diskFile(WIN, 'vdisk2.img');
    vm(WIN, { disks: fileDisk(top, 'hdc', 'qcow2') + fileDisk(data, 'hdd') });
    // A chain of more than one file makes the state yellow (VD11).
    expect(await run()).toBe('warning');
    const [call] = vmCalls();
    expect(call!.request.paths).toEqual([slash(top), slash(base), slash(data), metaDirOf(WIN.uuid)]);
    expect(Object.keys(call!.meta!).sort()).toEqual(['manifest.json', 'nvram.fd', 'tpm/tpm2-00.permall', 'vm.xml']);
    const manifest = JSON.parse(call!.meta!['manifest.json']!) as manifestModule.VmManifest;
    expect(manifest.disks.map((d) => [d.target, d.chain.map((l) => l.path)])).toEqual([
      ['hdc', [slash(top), slash(base)]], ['hdd', [slash(data)]],
    ]);
    expect(manifest).toMatchObject({ uuid: WIN.uuid, name: WIN.name, wasRunning: true, version: 1 });
    expect(manifest.smallFiles.map((f) => [f.kind, f.serverPath, f.file])).toEqual([
      ['nvram', nvramPath(WIN.uuid), 'nvram.fd'], ['tpm', tpmPath(WIN.uuid), 'tpm/tpm2-00.permall'],
    ]);
    // The description with the password, the NVRAM and the TPM state only in the folder, which is gone afterwards.
    expect(call!.meta!['vm.xml']).toContain(SECRET);
    expect(call!.meta!['nvram.fd']).toBe(NVRAM_SECRET);
    expect(call!.meta!['tpm/tpm2-00.permall']).toBe(TPM_SECRET);
    expect(call!.meta!['manifest.json']).not.toContain(SECRET);
    expect(fs.readdirSync(path.join(metaRoot, 'vm'))).toEqual([]);
    expect(stepsOf('vm_has_snapshots')).toMatchObject([{ itemName: WIN.name, level: 'warning' }]);
    expectNoVmLeftOff(fake(), units);
  });

  it('tags kind-vm, item-<id>, name-windows-11; --ignore-inode', async () => {
    const windows = vm(WIN);
    expect(await run()).toBe('ok');
    expect(vmCalls()[0]!.request).toEqual({
      paths: [slash(path.join(domains, WIN.name, 'vdisk1.img')), metaDirOf(WIN.uuid)],
      host: 'homeserver',
      tags: ['kind-vm', `item-${windows.id}`, 'name-windows-11'],
      excludes: [],
      ignoreInode: true,
    });
  });

  it('a new name in Unraid is taken over before the backup', async () => {
    const windows = vm(WIN);
    fake().set(WIN.uuid, { name: 'Windows 11 Pro' });
    expect(await run()).toBe('ok');
    expect(items.get(windows.id)!.name).toBe('Windows 11 Pro');
    expect(vmCalls()[0]!.request.tags[2]).toBe('name-windows-11-pro');
  });

  // --- checks before the shutdown: nothing touched ---

  it('a missing chain file: vm_file_problem, no shutdown', async () => {
    const top = diskFile(WIN, 'over-rel.qcow2', fs.readFileSync(path.join(QCOW2, 'over-rel.qcow2')));
    const windows = vm(WIN, { disks: fileDisk(top, 'hdc', 'qcow2') });
    expect(await run()).toBe('error');
    expect(stepsOf('vm_file_problem')).toMatchObject([
      { itemName: WIN.name, level: 'error', data: { path: slash(path.join(domains, WIN.name, 'base.raw')), reason: 'missing' } },
    ]);
    expect(fakeCalls('shutdown')).toEqual([]);
    expect(units.list('vm')).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
    expectNoVmLeftOff(fake(), units);
  });

  it('tpm missing: vm_tpm_missing, no shutdown', async () => {
    vm(WIN, { serverFiles: false });
    serverFile(nvramPath(WIN.uuid), NVRAM_SECRET);
    expect(await run()).toBe('error');
    const [step] = stepsOf('vm_tpm_missing');
    expect(step).toMatchObject({ itemName: WIN.name, level: 'error' });
    expect(String(step!.data['places'])).toContain(`/etc/libvirt/qemu/swtpm/tpm-states/${WIN.uuid}/tpm2`);
    expect(fakeCalls('shutdown')).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expectNoVmLeftOff(fake(), units);
  });

  it('nvram missing: vm_file_missing with its path, no shutdown', async () => {
    vm(WIN, { serverFiles: false });
    serverFile(tpmPath(WIN.uuid), TPM_SECRET);
    expect(await run()).toBe('error');
    expect(stepsOf('vm_file_missing')).toMatchObject([{ itemName: WIN.name, level: 'error', data: { path: nvramPath(WIN.uuid) } }]);
    expect(fakeCalls('shutdown')).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expectNoVmLeftOff(fake(), units);
  });

  it('an nvram the app cannot read (no path): vm_meta_failed before the shutdown, nothing touched', async () => {
    vm(WIN, { nvram: 'unreadable' });
    expect(await run()).toBe('error');
    expect(stepsOf('vm_meta_failed')).toMatchObject([{ itemName: WIN.name, level: 'error', data: {} }]);
    expect(stepsOf('vm_file_missing')).toEqual([]);
    expect(fakeCalls('shutdown')).toEqual([]);
    expect(units.list('vm')).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expectNoVmLeftOff(fake(), units);
  });

  it('leftover pools are removed before the small files are looked for; a failure there does not stop the turn', async () => {
    vm(WIN);
    fake().failNext('pool-cleanup', 'failed', `internal error ${SECRET}`);
    expect(await run()).toBe('ok');
    const cleanups = fake().calls.map((c, i) => [c, i] as const).filter(([c]) => c === 'pool-cleanup').map(([, i]) => i);
    const firstCreate = fake().calls.findIndex((c) => c.startsWith('pool-create '));
    expect(cleanups.length).toBeGreaterThanOrEqual(1);
    expect(cleanups[0]!).toBeLessThan(firstCreate);
    expect(logs.join('\n')).not.toContain(SECRET);
    expect(logs.some((line) => line.includes('virsh pool-cleanup: failed'))).toBe(true);
  });

  it('restore incomplete: vm_restore_incomplete, nothing touched', async () => {
    const windows = vm(WIN);
    vms.markRestoreIncomplete(windows.id, START);
    expect(await run()).toBe('error');
    expect(codes()).toEqual([`${WIN.name}:vm_restore_incomplete`]);
    expect(stepsOf('vm_restore_incomplete')[0]!.level).toBe('error');
    expect(fake().calls).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
    expectNoVmLeftOff(fake(), units);
  });

  it('a restore of the VM whose memo is still open: vm_restore_incomplete, nothing touched; another VM is backed up', async () => {
    const windows = vm(WIN);
    expect(await run(all, { vm: { ...vmDeps(), restoreOpen: (uuid: string) => uuid === WIN.uuid } })).toBe('error');
    expect(codes()).toEqual([`${WIN.name}:vm_restore_incomplete`]);
    expect(fake().calls).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
    expectNoVmLeftOff(fake(), units);
    // The memo names another VM: this one is backed up.
    expect(await run(all, { vm: { ...vmDeps(), restoreOpen: (uuid: string) => uuid !== WIN.uuid } })).not.toBe('error');
    expect(codes()).not.toContain(`${WIN.name}:vm_restore_incomplete`);
    expect(backup).toHaveBeenCalled();
  });

  // F24-4: a memo the app cannot read may name any VM; the VM is not backed up, with a sentence that does not claim it
  // was restored half way.
  it('a memo that cannot be read: vm_restore_memo_unreadable, no shutdown, nothing touched', async () => {
    const windows = vm(WIN);
    for (const open of [() => 'unreadable' as const, () => { throw new Error('settings'); }]) {
      expect(await run(all, { vm: { ...vmDeps(), restoreOpen: open } })).toBe('error');
      expect(codes()).toEqual([`${WIN.name}:vm_restore_memo_unreadable`]);
      expect(stepsOf('vm_restore_memo_unreadable')[0]!.level).toBe('error');
      // No call at libvirt that changes anything: no shutdown, no destroy, no start.
      expect(fake().calls).toEqual([]);
      expect(backup).not.toHaveBeenCalled();
      expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
      expectNoVmLeftOff(fake(), units);
    }
  });

  // --- after the shutdown: the VM runs again in every case ---

  it('a new disk after the shutdown is checked again; a failing check starts the VM without backup', async () => {
    const disk = diskFile(WIN, 'vdisk1.img');
    const windows = vm(WIN, { disks: fileDisk(disk) });
    const missing = path.join(domains, WIN.name, 'vdisk2.img');
    const original = fake().describe.bind(fake());
    vi.spyOn(fake(), 'describe').mockImplementation(async (uuid, options, signal) => {
      const xml = await original(uuid, options, signal);
      return options.secure ? xml.replace('<devices>', `<devices>${fileDisk(missing, 'hdd')}`) : xml;
    });
    expect(await run()).toBe('error');
    expect(stepsOf('vm_file_problem')).toMatchObject([{ level: 'error', data: { path: slash(missing), reason: 'missing' } }]);
    expect(fakeCalls('shutdown')).toHaveLength(1);
    expect(backup).not.toHaveBeenCalled();
    expect(codes().at(-1)).toBe(`${WIN.name}:vm_started`);
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
    // Nothing was laid ready: the check came before the folder.
    expect(fs.existsSync(metaDirOf(WIN.uuid))).toBe(false);
    expectNoVmLeftOff(fake(), units);
  });

  it('a new disk after the shutdown that passes the check is backed up too', async () => {
    const disk = diskFile(WIN, 'vdisk1.img');
    const added = diskFile(WIN, 'vdisk2.img');
    vm(WIN, { disks: fileDisk(disk) });
    const original = fake().describe.bind(fake());
    vi.spyOn(fake(), 'describe').mockImplementation(async (uuid, options, signal) => {
      const xml = await original(uuid, options, signal);
      return options.secure ? xml.replace('<devices>', `<devices>${fileDisk(added, 'hdd')}`) : xml;
    });
    expect(await run()).toBe('ok');
    expect(vmCalls()[0]!.request.paths).toEqual([slash(added), slash(disk), metaDirOf(WIN.uuid)]);
    expectNoVmLeftOff(fake(), units);
  });

  it('another NVRAM file after the shutdown: the folder and the manifest hold the new place', async () => {
    const disks = fileDisk(diskFile(WIN, 'vdisk1.img'));
    vm(WIN, { disks });
    const moved = `/etc/libvirt/qemu/nvram/${WIN.uuid}_VARS-neu.fd`;
    serverFile(moved, 'UB-TEST-NVRAM-NEU');
    const original = fake().shutdown.bind(fake());
    vi.spyOn(fake(), 'shutdown').mockImplementation(async (uuid, signal) => {
      const answer = await original(uuid, signal);
      // Changed in the Unraid VM editor while the VM went down.
      fake().set(uuid, { xml: description(WIN, { disks, nvramAt: moved }) });
      return answer;
    });
    expect(await run()).toBe('ok');
    const [call] = vmCalls();
    expect(call!.meta!['nvram.fd']).toBe('UB-TEST-NVRAM-NEU');
    const manifest = JSON.parse(call!.meta!['manifest.json']!) as manifestModule.VmManifest;
    expect(manifest.smallFiles.filter((f) => f.kind === 'nvram').map((f) => f.serverPath)).toEqual([moved]);
    expect(call!.meta!['vm.xml']).toContain(moved);
    expectNoVmLeftOff(fake(), units);
  });

  it('a TPM folder of its own: manifest.tpm.source holds it', async () => {
    const source = '/mnt/user/system/tpm/win11';
    serverFile(`${source}/tpm2-00.permall`, 'UB-TEST-TPM-EIGEN');
    vm(WIN, { tpmSource: source });
    expect(await run()).toBe('ok');
    const meta = vmCalls()[0]!.meta!;
    expect(meta['tpm/tpm2-00.permall']).toBe('UB-TEST-TPM-EIGEN');
    expect(JSON.parse(meta['manifest.json']!)).toMatchObject({ tpm: { version: '2.0', dir: source, source: { type: 'dir', path: source } } });
    expectNoVmLeftOff(fake(), units);
  });

  it('a CD added during the shutdown is told as not saved too, the notes of the first look once', async () => {
    const passthrough = `<disk type='block' device='disk'><driver name='qemu' type='raw'/><source dev='/dev/nvme0n1'/><target dev='hdd' bus='virtio'/></disk>`;
    const cd = `<disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='/mnt/user/isos/virtio.iso'/><target dev='hda' bus='sata'/><readonly/></disk>`;
    vm(WIN, { disks: fileDisk(diskFile(WIN, 'vdisk1.img')) + passthrough });
    const original = fake().describe.bind(fake());
    vi.spyOn(fake(), 'describe').mockImplementation(async (uuid, options, signal) => {
      const xml = await original(uuid, options, signal);
      return options.secure ? xml.replace('<devices>', `<devices>${cd}`) : xml;
    });
    expect(await run()).toBe('ok');
    expect(stepsOf('vm_disk_not_saved')).toMatchObject([
      { level: 'info', data: { path: '/dev/nvme0n1', reason: 'passthrough' } },
      { level: 'info', data: { path: '/mnt/user/isos/virtio.iso', reason: 'iso' } },
    ]);
    // The new note comes after the shutdown.
    const order = codes();
    expect(order.lastIndexOf(`${WIN.name}:vm_disk_not_saved`)).toBeGreaterThan(order.indexOf(`${WIN.name}:vm_shut_down`));
    expectNoVmLeftOff(fake(), units);
  });

  it('a pool left behind during the shutdown is removed before the small files are fetched', async () => {
    vm(WIN);
    const original = fake().shutdown.bind(fake());
    vi.spyOn(fake(), 'shutdown').mockImplementation(async (uuid, signal) => {
      const answer = await original(uuid, signal);
      // A hard end of another process left a pool of the app's.
      fake().addPool('ub-0a1b2c3d', '/etc/libvirt/qemu/nvram');
      return answer;
    });
    expect(await run()).toBe('ok');
    const calls = fake().calls;
    const shutdownAt = calls.indexOf(`shutdown ${WIN.uuid}`);
    const firstDownload = calls.findIndex((c) => c.startsWith('vol-download '));
    const cleanups = calls.map((c, i) => [c, i] as const).filter(([c]) => c === 'pool-cleanup').map(([, i]) => i);
    expect(cleanups.some((i) => i > shutdownAt && i < firstDownload)).toBe(true);
    expect(fake().pools()).not.toContain('ub-0a1b2c3d');
    expectNoVmLeftOff(fake(), units);
  });

  it('the crash list cannot be written: a red line, the pairs red, the run not green, no shutdown', async () => {
    const second = localTarget('Zweite Platte', 'ziel2');
    const windows = vm(WIN, { on: [target, second] });
    const add = units.add.bind(units);
    vi.spyOn(units, 'add').mockImplementation((unit) => {
      if (unit.kind === 'vm') throw new Error('disk I/O error');
      return add(unit);
    });
    expect(await run()).toBe('error');
    expect(steps().filter((s) => s.itemName === WIN.name && s.level === 'error')).not.toEqual([]);
    expect(fakeCalls('shutdown')).toEqual([]);
    expect(fakeCalls('destroy')).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
    expect(pairs.get(windows.id, second.id)).toMatchObject({ lastResult: 'error' });
    expect(fake().vm(WIN.uuid).state).toBe('running');
  });

  describe('a file restic could not read (A1)', () => {
    it('a chain file: vm_disk_unreadable, the pair red without a success, not thinned, the VM runs again', async () => {
      const windows = vm(WIN);
      const disk = slash(path.join(domains, WIN.name, 'vdisk1.img'));
      backup.mockImplementationOnce(async (repo, request) => {
        calls.push({ repo, request, states: {}, meta: null });
        return outcome({ complete: false, unreadable: [disk] });
      });
      expect(await run()).toBe('error');
      expect(stepsOf('vm_disk_unreadable')).toMatchObject([
        { itemName: WIN.name, level: 'error', data: { path: disk, targetName: target.name } },
      ]);
      expect(stepsOf('backup_done')).toEqual([]);
      expect(stepsOf('file_unreadable')).toEqual([]);
      expect(pairs.get(windows.id, target.id)).toMatchObject({
        lastResult: 'error', lastSuccessAt: null, lastSnapshotId: null, firstComplete: false,
      });
      expect(forget.mock.calls.filter((c) => c[1].tags[0] === 'kind-vm')).toEqual([]);
      expect(codes().at(-1)).toBe(`${WIN.name}:vm_started`);
      expect(fake().vm(WIN.uuid).state).toBe('running');
      expectNoVmLeftOff(fake(), units);
    });

    it('after a good state: incomplete without a file named, the last success and state stay', async () => {
      const windows = vm(WIN);
      expect(await run()).toBe('ok');
      const good = pairs.get(windows.id, target.id)!;
      expect(good).toMatchObject({ lastResult: 'ok', lastSnapshotId: 'snap-1', firstComplete: true });
      advance(24 * 60 * MIN);
      backup.mockImplementationOnce(async (repo, request) => {
        calls.push({ repo, request, states: {}, meta: null });
        return outcome({ snapshotId: 'snap-2', complete: false, unreadable: [] });
      });
      expect(await run()).toBe('error');
      expect(stepsOf('vm_disk_unreadable')).toMatchObject([{ level: 'error', data: { path: '' } }]);
      expect(pairs.get(windows.id, target.id)).toMatchObject({
        lastResult: 'error', lastSuccessAt: good.lastSuccessAt, lastSnapshotId: 'snap-1', firstComplete: true,
      });
      expect(fake().vm(WIN.uuid).state).toBe('running');
      expectNoVmLeftOff(fake(), units);
    });

    it('folders keep their yellow partial success', async () => {
      const docs = folder('Dokumente');
      backup.mockImplementationOnce(async () => outcome({ complete: false, unreadable: ['/x/a.pdf'] }));
      expect(await run({ kind: 'item', itemId: docs.id })).toBe('warning');
      expect(stepsOf('file_unreadable')).toMatchObject([{ level: 'warning' }]);
      expect(pairs.get(docs.id, target.id)).toMatchObject({ lastResult: 'warning', firstComplete: true });
    });
  });

  it('vol-download fails after the shutdown: vm_meta_failed, the VM runs again', async () => {
    const windows = vm(WIN);
    fake().failNext('vol-download', 'failed', `error: ${SECRET}`);
    expect(await run()).toBe('error');
    expect(stepsOf('vm_meta_failed')).toMatchObject([{ itemName: WIN.name, level: 'error', data: {} }]);
    expect(fakeCalls('shutdown')).toHaveLength(1);
    expect(backup).not.toHaveBeenCalled();
    expect(fake().vm(WIN.uuid).state).toBe('running');
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
    expect(fs.readdirSync(path.join(metaRoot, 'vm'))).toEqual([]);
    expect(JSON.stringify(steps())).not.toContain(SECRET);
    expect(logs.join('\n')).not.toContain(SECRET);
    expectNoVmLeftOff(fake(), units);
  });

  it('meta over 32 MiB: vm_meta_failed, started', async () => {
    const big = 'x'.repeat(11 * 1024 * 1024);
    vm(WIN, { init: { snapshots: { eins: big, zwei: big, drei: big } } });
    expect(await run()).toBe('error');
    expect(stepsOf('vm_meta_failed')).toMatchObject([{ itemName: WIN.name, level: 'error' }]);
    expect(backup).not.toHaveBeenCalled();
    expect(fake().vm(WIN.uuid).state).toBe('running');
    expect(fs.readdirSync(path.join(metaRoot, 'vm'))).toEqual([]);
    expectNoVmLeftOff(fake(), units);
  });

  it('a manifest that cannot be read back: vm_meta_failed, nothing backed up, the VM runs again', async () => {
    vm(WIN);
    vi.mocked(manifestModule.parseManifest).mockImplementationOnce(() => {
      throw new ManifestError('disks[0].path');
    });
    expect(await run()).toBe('error');
    expect(manifestModule.parseManifest).toHaveBeenCalledTimes(1);
    expect(stepsOf('vm_meta_failed')).toMatchObject([{ itemName: WIN.name, level: 'error' }]);
    expect(backup).not.toHaveBeenCalled();
    expect(fake().vm(WIN.uuid).state).toBe('running');
    expectNoVmLeftOff(fake(), units);
  });

  it('a failed backup into a target over the internet: backup_failed without restic\'s text, the VM runs again', async () => {
    const box = targets.add({
      name: 'Storage Box', kind: 'storagebox', repoId: 'c'.repeat(64),
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
    });
    const windows = vm(WIN, { on: [box] });
    backup.mockRejectedValueOnce(new ResticError('backup', 'other', 1,'Fatal: unable to open repository at sftp:u123456@host'));
    expect(await run()).toBe('error');
    expect(stepsOf('backup_failed')).toMatchObject([{ itemName: WIN.name, level: 'error', detail: null }]);
    expect(logs.join('\n')).not.toContain('unable to open');
    expect(pairs.get(windows.id, box.id)).toMatchObject({ lastResult: 'error' });
    expect(fake().vm(WIN.uuid).state).toBe('running');
    expectNoVmLeftOff(fake(), units);
  });

  it('a cancel during the backup: the VM runs again, the run cancelled, no further VM', async () => {
    vm(WIN);
    vm(HA);
    backup.mockImplementationOnce(async () => {
      controller.abort('cancel');
      throw new ResticError('backup', 'cancelled', null, '');
    });
    expect(await run()).toBe('cancelled');
    expect(fakeCalls('shutdown')).toEqual([`shutdown ${WIN.uuid}`]);
    expect(stepsOf('cancelled')).toMatchObject([{ itemName: WIN.name }]);
    expect(fake().vm(WIN.uuid).state).toBe('running');
    expect(fake().vm(HA.uuid).state).toBe('running');
    expect(fs.readdirSync(path.join(metaRoot, 'vm'))).toEqual([]);
    expectNoVmLeftOff(fake(), units);
  });

  it('started meanwhile: warning, no further target', async () => {
    const second = localTarget('Zweite Platte', 'ziel2');
    const windows = vm(WIN, { on: [target, second] });
    backup.mockImplementationOnce(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      fake().set(WIN.uuid, { state: 'running' });
      return outcome();
    });
    expect(await run()).toBe('warning');
    expect(vmCalls()).toHaveLength(1);
    expect(stepsOf('vm_started_meanwhile')).toMatchObject([{ itemName: WIN.name, level: 'warning' }]);
    // Started by someone else: the app does not start it.
    expect(fakeCalls('start')).toEqual([]);
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'warning' });
    expect(pairs.get(windows.id, second.id)).toBeNull();
    expectNoVmLeftOff(fake(), units);
  });

  it('„Abbrechen" after the backup into the first of two targets: no backup into the second, the VM runs again', async () => {
    const second = localTarget('Zweite Platte', 'ziel2');
    const windows = vm(WIN, { on: [target, second] });
    backup.mockImplementationOnce(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      controller.abort('cancel');
      return outcome();
    });
    expect(await run()).toBe('cancelled');
    expect(vmCalls().map((c) => c.repo.location)).toEqual([target.location]);
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'ok' });
    expect(pairs.get(windows.id, second.id)).toBeNull();
    expect(stepsOf('cancelled')).toHaveLength(1);
    expect(fake().vm(WIN.uuid).state).toBe('running');
    expect(fs.readdirSync(path.join(metaRoot, 'vm'))).toEqual([]);
    expectNoVmLeftOff(fake(), units);
  });

  it('a cancel during the backup into the first of two targets: nothing further is asked or backed up', async () => {
    const second = localTarget('Zweite Platte', 'ziel2');
    const windows = vm(WIN, { on: [target, second] });
    const looks = vi.spyOn(fake(), 'state');
    let looksAtCancel = -1;
    backup.mockImplementationOnce(async () => {
      looksAtCancel = looks.mock.calls.length;
      controller.abort('cancel');
      throw new ResticError('backup', 'cancelled', null, '');
    });
    let looksAtStart = -1;
    const start = fake().start.bind(fake());
    vi.spyOn(fake(), 'start').mockImplementation(async (uuid, signal) => {
      looksAtStart = looks.mock.calls.length;
      return start(uuid, signal);
    });
    expect(await run()).toBe('cancelled');
    expect(backup).toHaveBeenCalledTimes(1);
    // The turn ends at the cancel: no look „started meanwhile?" between the cancelled backup and the start.
    expect(looksAtCancel).toBeGreaterThanOrEqual(0);
    expect(looksAtStart).toBe(looksAtCancel);
    expect(pairs.get(windows.id, second.id)).toBeNull();
    expect(fake().vm(WIN.uuid).state).toBe('running');
    expectNoVmLeftOff(fake(), units);
  });

  it('backed up into the first target, failed for the second: only the second pair is red', async () => {
    const second = localTarget('Zweite Platte', 'ziel2');
    const windows = vm(WIN, { on: [target, second] });
    backup.mockImplementationOnce(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      return outcome();
    });
    backup.mockRejectedValueOnce(new ResticError('backup', 'other', 1, 'Fatal: something'));
    expect(await run()).toBe('error');
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: 'snap-1' });
    expect(pairs.get(windows.id, second.id)).toMatchObject({ lastResult: 'error' });
    expect(fake().vm(WIN.uuid).state).toBe('running');
    expectNoVmLeftOff(fake(), units);
  });

  // --- warnings of the state ---

  it('snapshots: warning vm_has_snapshots and the snapshot xml in the folder', async () => {
    const windows = vm(WIN, { init: { snapshots: { 'vor-update': `<domainsnapshot><name>vor-update</name></domainsnapshot>` } } });
    expect(await run()).toBe('warning');
    expect(stepsOf('vm_has_snapshots')).toMatchObject([{ itemName: WIN.name, level: 'warning' }]);
    expect(stepsOf('vm_snapshot_info_missing')).toMatchObject([{ itemName: WIN.name, level: 'info' }]);
    const meta = vmCalls()[0]!.meta!;
    expect(meta['snapshots/1.xml']).toContain('vor-update');
    expect(JSON.parse(meta['manifest.json']!)).toMatchObject({ snapshots: ['vor-update'] });
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'warning' });
    expectNoVmLeftOff(fake(), units);
  });

  it('no readable disk: vm_no_disk warning, meta only', async () => {
    const disks = `<disk type='block' device='disk'><driver name='qemu' type='raw'/><source dev='/dev/nvme0n1'/><target dev='hdc' bus='virtio'/></disk>`
      + `<disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='/mnt/user/isos/Win11.iso'/><target dev='hda' bus='sata'/><readonly/></disk>`;
    vm(WIN, { disks });
    expect(await run()).toBe('warning');
    expect(stepsOf('vm_disk_not_saved')).toMatchObject([
      { level: 'info', data: { path: '/dev/nvme0n1', reason: 'passthrough' } },
      { level: 'info', data: { path: '/mnt/user/isos/Win11.iso', reason: 'iso' } },
    ]);
    expect(stepsOf('vm_no_disk')).toMatchObject([{ itemName: WIN.name, level: 'warning' }]);
    expect(vmCalls()[0]!.request.paths).toEqual([metaDirOf(WIN.uuid)]);
    expectNoVmLeftOff(fake(), units);
  });

  // --- the run ---

  it('result and areas name vms', async () => {
    const windows = vm(WIN);
    expect(await run({ kind: 'area', area: 'vms' })).toBe('ok');
    expect(runs.get(runId)).toMatchObject({ result: 'ok', areas: ['vms'], itemCount: 1, newBytes: 1024 });
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: 'snap-1', firstComplete: true });
    const phases = events.flatMap((e) => (e.type === 'run' && e.run?.phase !== undefined ? [[e.run.phase, e.run.itemName]] : []));
    expect(phases).toContainEqual(['shutting_down', WIN.name]);
    expect(phases).toContainEqual(['starting', WIN.name]);
  });

  it('retention with kind-vm', async () => {
    const docs = folder('Dokumente');
    const windows = vm(WIN);
    expect(await run()).toBe('ok');
    expect(forget.mock.calls.map((c) => c[1].tags)).toEqual([['kind-folder', `item-${docs.id}`], ['kind-vm', `item-${windows.id}`]]);
  });

  it('no secret in steps, log lines or the database after a run', async () => {
    // The first VM's small files fail after its shutdown, with a text of virsh that holds every secret; the second is
    // backed up with the password, the NVRAM and the TPM state in its folder.
    vm(WIN);
    vm(HA);
    fake().failNext('vol-download', 'failed', `passwd='${SECRET}' ${NVRAM_SECRET} ${TPM_SECRET}`);
    expect(await run()).toBe('error');
    expect(stepsOf('vm_meta_failed')).toMatchObject([{ itemName: WIN.name }]);
    expect(vmCalls().map((c) => c.request.tags[2])).toEqual(['name-home-assistant']);
    expect(vmCalls()[0]!.meta!['vm.xml']).toContain(SECRET);
    const told = JSON.stringify({ steps: steps(), events, logs, runs: runs.list(10) });
    for (const secret of [SECRET, NVRAM_SECRET, TPM_SECRET]) expect(told).not.toContain(secret);
    expectNoVmLeftOff(fake(), units);
    db.close();
    dbOpen = false;
    for (const file of fs.readdirSync(configDir)) {
      if (!file.startsWith('backup.db')) continue;
      const bytes = fs.readFileSync(path.join(configDir, file));
      for (const secret of [SECRET, NVRAM_SECRET, TPM_SECRET]) expect(bytes.includes(Buffer.from(secret)), `${file} ${secret}`).toBe(false);
    }
  });

  it('without deps.vm: libvirt_unreachable per switched-on VM, folders and containers unchanged', async () => {
    const docs = folder('Dokumente');
    const windows = vm(WIN);
    const off = vm(HA);
    items.update(off.id, { enabled: false });
    expect(await run(all, { vm: undefined })).toBe('error');
    expect(codes()).toEqual(['Dokumente:backup_started', 'Dokumente:backup_done', `${WIN.name}:libvirt_unreachable`]);
    expect(stepsOf('libvirt_unreachable')[0]!.level).toBe('error');
    expect(calls.map((c) => c.request.tags[0])).toEqual(['kind-folder']);
    expect(pairs.get(docs.id, target.id)).toMatchObject({ lastResult: 'ok' });
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'error' });
    expect(fake().calls).toEqual([]);
    expect(runs.get(runId)).toMatchObject({ areas: ['folders', 'vms'] });
  });

  it('K1 without copying: a Google Drive a folder closed is left out, the VM is shut down only for the local target', async () => {
    const drive = targets.add({ name: 'Google Drive', kind: 'gdrive', repoId: createHash('sha256').update('drive').digest('hex') });
    folder('Fotos', [drive]);
    const windows = vm(WIN, { on: [target, drive] });
    const home = vm(HA, { on: [drive] });
    const through = backup.getMockImplementation()!;
    backup.mockImplementation(async (repo, ...rest) => {
      if (repo.location !== drive.location) return through(repo, ...rest);
      calls.push({ repo, request: rest[0], states: {}, meta: null });
      throw new ResticError('backup', 'target_full', 1, '');
    });
    expect(await run()).toBe('error');
    expect(calls.filter((c) => c.repo.location === drive.location)).toHaveLength(1);
    expect(vmCalls().map((c) => [c.request.tags[1], c.repo.location])).toEqual([[`item-${windows.id}`, target.location]]);
    expect(fakeCalls('shutdown')).toEqual([`shutdown ${WIN.uuid}`]);
    expect(fake().calls.filter((call) => call.includes(HA.uuid))).toEqual([]);
    expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data])).toEqual([
      ['Fotos', { reason: 'target_full', targetName: 'Google Drive' }],
      [WIN.name, { reason: 'target_full', targetName: 'Google Drive' }],
      [HA.name, { reason: 'target_full', targetName: 'Google Drive' }],
    ]);
    expect(pairs.get(windows.id, target.id)).toMatchObject({ lastResult: 'ok' });
    for (const item of [windows, home]) expect(pairs.get(item.id, drive.id)).toMatchObject({ lastResult: 'error' });
    expectNoVmLeftOff(fake(), units);
  });
});
