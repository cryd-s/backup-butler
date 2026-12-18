import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hangingFileCalls } from '../fs/bounded.ts';
import { LIMITS, VM_LIMITS } from '../limits.ts';
import { RcloneClient, RcloneError } from '../rclone/client.ts';
import { ResticClient, type RepoAccess, type SnapshotInfo } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import { TargetService } from '../targets/service.ts';
import { FakeVm } from '../vm/fake.ts';
import { settleVmWatchers, stopVmWatchers } from '../vm/hold.ts';
import { expectNoVmLeftOff } from '../vm/hold.test-helper.ts';
import { readVmRestoreMemo } from '../vm/whole-restore.ts';
import { RunEvents } from './events.ts';
import { runRestore, type QueuedRestoreDeps, type VmWholeRunRequest } from './restore-run.ts';
import { runBackup, type RunnerDeps } from './runner.ts';

// Teil 5 with the real restic 0.20.0 and two real local targets (Design 12), a VM of the stand-in of libvirt: it is shut
// down once, backed up into the source (A), and B gets a copy of the state while the VM runs again. Then the whole VM
// comes back from B, every byte compared. Never wait for a percent: the end of `runBackup` is the end.

const PASSWORD = 'ub-test-kopie-geheim';
const SECRET = 'ub-test-geheim-1';
const HOST = 'homeserver';
const UUID = '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a';
const NAME = 'Windows 11';
const MIB = 1024 * 1024;

// Each test runs real restic many times (check, backup, list, copy, and a whole restore): 46 s seen
// in the whole suite on the development machine. The limit only stops a test that hangs; it is not what is tested.
describe('runBackup with two real targets: a VM', { timeout: 120_000 }, () => {
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let configDir: string;
  let metaRoot: string;
  let serverRoot: string;
  let disk: string;
  let diskContent: string;
  let client: ResticClient;
  let service: TargetService;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let settings: SettingsStore;
  let units: StoppedUnitStore;
  let vms: VmStore;
  let a: Target;
  let b: Target;
  let fake: FakeVm;
  let windows: Item;
  let lines: string[];
  /** What the VM was doing while each backup and copy ran. */
  let seen: string[];

  const tagsOf = (): string[] => ['kind-vm', `item-${windows.id}`];
  const accessOf = (where: Target): RepoAccess => service.access(where);
  const statesIn = (where: Target): Promise<SnapshotInfo[]> => client.snapshots(accessOf(where), tagsOf());
  const nameOf = (location: string): string => targets.list().find((one) => one.location === location)?.name ?? location;
  const calls = (op: string): string[] => fake.calls.filter((call) => call.startsWith(`${op} `));

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-runner-copy-vm-int-')));
    dataRoot = path.join(tmp, 'mnt');
    configDir = path.join(dataRoot, 'user', 'appdata', 'app');
    disk = path.join(dataRoot, 'cache', 'domains', NAME, 'vdisk1.img');
    fs.mkdirSync(path.dirname(disk), { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    // Text of 1 MiB of random bytes as hex: 2 MiB that do not compress.
    diskContent = crypto.randomBytes(MIB).toString('hex');
    fs.writeFileSync(disk, diskContent);
    metaRoot = path.join(tmp, 'shm');
    serverRoot = path.join(tmp, 'server');
    fs.mkdirSync(serverRoot);
    db = openDatabase(configDir);
    items = new ItemStore(db);
    targets = new TargetStore(db);
    pairs = new PairStore(db);
    runs = new RunStore(db);
    settings = new SettingsStore(db);
    units = new StoppedUnitStore(db);
    vms = new VmStore(db, items, new AreaStore(db), settings);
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
    for (const [name, folder] of [['Lokale Platte', 'disk1'], ['Zweite Platte', 'disk2']] as const) {
      const place = path.join(dataRoot, folder, 'backup');
      fs.mkdirSync(place, { recursive: true });
      const made = await service.addLocal(name, place);
      targets.setLastPrunedAt(made.id, new Date().toISOString());
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    a = targets.list().find((one) => one.name === 'Lokale Platte')!;
    b = targets.list().find((one) => one.name === 'Zweite Platte')!;
    expect(b.chunkerFrom).toBe(a.id);
    const xml = `<domain type='kvm'><name>${NAME}</name><uuid>${UUID}</uuid><os><type arch='x86_64' machine='pc-q35-7.2'>hvm</type></os>`
      + `<devices><disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='${disk.replaceAll('\\', '/')}'/>`
      + `<target dev='hdc' bus='virtio'/></disk><graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/></devices></domain>`;
    fake = new FakeVm({ vms: [{ uuid: UUID, name: NAME, state: 'running', xml }], serverRoot, requireListed: units });
    windows = items.update(vms.ensureItem(UUID, NAME).id, { enabled: true, targetIds: [a.id, b.id] });
    lines = [];
    seen = [];
    const realBackup = client.backup.bind(client);
    vi.spyOn(client, 'backup').mockImplementation(async (repo, request, ...rest) => {
      seen.push(`backup ${nameOf(repo.location)}: ${fake.vm(UUID).state}`);
      return realBackup(repo, request, ...rest);
    });
    const realCopy = client.copy.bind(client);
    vi.spyOn(client, 'copy').mockImplementation(async (dest, source, ...rest) => {
      seen.push(`copy ${nameOf(source.location)}>${nameOf(dest.location)}: ${fake.vm(UUID).state}`);
      return realCopy(dest, source, ...rest);
    });
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    stopVmWatchers();
    await settleVmWatchers();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    expect(hangingFileCalls()).toBe(0);
  });

  function deps(): RunnerDeps {
    return {
      items, targets, pairs, runs, targetService: service, restic: client, serverName: HOST, configDir,
      sharesRoot: path.join(dataRoot, 'user'), events: new RunEvents(), log: (line) => void lines.push(line),
      vm: {
        engine: fake, stoppedUnits: units, vms, dataRoot, metaRoot, checkTmpfs: false, limits: VM_LIMITS,
        sleep: async () => {}, log: (line) => void lines.push(line),
      },
    };
  }

  async function run(): Promise<{ result: string; id: string }> {
    const scope = { kind: 'item', itemId: windows.id } as const;
    const id = runs.add('manual', scope);
    const result = await runBackup(deps(), id, { scope, trigger: 'manual' }, new AbortController().signal);
    return { result, id };
  }

  it('a VM of the fake: shut down once, copied state in B', async () => {
    const { result, id } = await run();
    expect(result).toBe('ok');
    expect(seen).toEqual(['backup Lokale Platte: shut off', 'copy Lokale Platte>Zweite Platte: running']);
    expect(calls('shutdown')).toEqual([`shutdown ${UUID}`]);
    expect(calls('start')).toEqual([`start ${UUID}`]);
    expect(fake.vm(UUID).state).toBe('running');

    const inA = await statesIn(a);
    const inB = await statesIn(b);
    expect(inA).toHaveLength(1);
    expect(inB).toHaveLength(1);
    expect(inB[0]!.original).toBe(inA[0]!.id);
    expect(inB[0]!.tags).toEqual(inA[0]!.tags);
    expect(inB[0]!.paths).toEqual(inA[0]!.paths);
    expect(pairs.get(windows.id, a.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: inA[0]!.id, firstComplete: true });
    expect(pairs.get(windows.id, b.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: inB[0]!.id, firstComplete: true });
    expect(pairs.copied(windows.id, b.id)).toEqual({ targetId: a.id, stateAt: inB[0]!.time });
    expect(runs.get(id)!.steps.filter((step) => step.code === 'copy_done')).toMatchObject([
      { itemName: NAME, data: { sourceName: 'Lokale Platte', targetName: 'Zweite Platte' } },
    ]);
    expect(JSON.stringify(runs.get(id))).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain(PASSWORD);
    expectNoVmLeftOff(fake, units);
  });

  it('the whole VM back from B, every byte compared', async () => {
    expect((await run()).result).toBe('ok');
    const [state] = await statesIn(b);
    expect(state!.original).toBeDefined();
    // Today: other bytes in the disk.
    fs.writeFileSync(disk, 'heute '.repeat(40));
    const restoreDeps = (): QueuedRestoreDeps => {
      const log = (line: string): void => void lines.push(line);
      return {
        targets, runs, events: new RunEvents(), log, targetService: service,
        vmWhole: {
          engine: fake, stoppedUnits: units, vms, dataRoot, metaRoot, checkTmpfs: false, limits: VM_LIMITS, log,
          sleep: async () => {},
          check: { engine: fake, dataRoot, metaRoot, limits: LIMITS, statfs: async () => ({ bavail: 10 * 1024 ** 4, bsize: 1 }) },
          apply: { settings, vms, engine: fake, dataRoot, metaRoot, limits: LIMITS, log },
          restic: client,
        },
      };
    };
    // The manifest names the disk with forward slashes (on Windows too), and the check shows it so.
    const slashed = disk.replaceAll('\\', '/');
    const request: VmWholeRunRequest = {
      wholeVm: true, targetId: b.id, itemId: windows.id, itemName: NAME, uuid: UUID, stateId: state!.id, stateTime: state!.time,
      startAfter: true, expect: { vm: 'running', way: 'beside', files: [slashed], present: [slashed], description: 'kept' },
    };
    const runId = runs.add('manual', { kind: 'item', itemId: windows.id }, 'restore');
    const result = await runRestore(restoreDeps(), runId, request, new AbortController().signal, new AbortController().signal);

    expect(result).toBe('ok');
    expect(runs.get(runId)!.steps.map((step) => step.code)).toEqual(['vm_shut_down', 'vm_restored', 'vm_started']);
    expect(fs.readFileSync(disk).equals(Buffer.from(diskContent))).toBe(true);
    expect(fs.readdirSync(path.dirname(disk)).sort()).toEqual(['vdisk1.img']);
    expect(fake.vm(UUID).state).toBe('running');
    expect(readVmRestoreMemo(settings)).toBeNull();
    expect(JSON.stringify(runs.get(runId))).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain(PASSWORD);
    expectNoVmLeftOff(fake, units);
  });
});
