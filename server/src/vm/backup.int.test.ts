import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunStep } from '../api-types.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { VM_LIMITS } from '../limits.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { RunEvents } from '../runs/events.ts';
import { runBackup, type RunnerDeps } from '../runs/runner.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import type { TargetService } from '../targets/service.ts';
import { FakeVm } from './fake.ts';
import { settleVmWatchers, stopVmWatchers } from './hold.ts';
import { parseManifest } from './manifest.ts';

// A VM backed up by the run with the real restic 0.20.0: the stand-in for libvirt (its server side below a test
// folder), the disk file named by its real path, a local target (Design 4, 6; VP20).

const SECRET = 'ub-test-geheim-1';
const NVRAM_SECRET = 'UB-TEST-NVRAM-GEHEIM';
const TPM_SECRET = 'UB-TEST-TPM-GEHEIM';
const HOST = 'homeserver';
const MIB = 1024 * 1024;
const UUID = '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a';
const NAME = 'Windows 11';
const NVRAM = `/etc/libvirt/qemu/nvram/${UUID}_VARS-pure-efi-tpm.fd`;
const TPM_DIR = `/etc/libvirt/qemu/swtpm/tpm-states/${UUID}/tpm2`;

/** Every file below `dir` (recursive), as bytes. */
function filesBelow(dir: string): Buffer[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name)));
}

describe('a VM backup with the real restic', () => {
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let disk: string;
  let diskContent: string;
  let configDir: string;
  let metaRoot: string;
  let serverRoot: string;
  let passwordFile: string;
  let client: ResticClient;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let units: StoppedUnitStore;
  let vms: VmStore;
  let target: Target;
  let repo: RepoAccess;
  let fake: FakeVm;
  let windows: Item;
  let lines: string[];

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vm-backup-int-')));
    dataRoot = path.join(tmp, 'mnt');
    disk = path.join(dataRoot, 'user', 'domains', NAME, 'vdisk1.img');
    fs.mkdirSync(path.dirname(disk), { recursive: true });
    // Text, so that restic dump can be compared as it comes; 4 MiB that do not compress below 1 MiB.
    diskContent = crypto.randomBytes(2 * MIB).toString('hex');
    fs.writeFileSync(disk, diskContent);
    configDir = path.join(tmp, 'config');
    metaRoot = path.join(tmp, 'shm');
    serverRoot = path.join(tmp, 'server');
    const onServer = (p: string): string => path.join(serverRoot, ...p.split('/').filter((part) => part !== ''));
    fs.mkdirSync(path.dirname(onServer(NVRAM)), { recursive: true });
    fs.writeFileSync(onServer(NVRAM), NVRAM_SECRET);
    fs.mkdirSync(onServer(TPM_DIR), { recursive: true });
    fs.writeFileSync(path.join(onServer(TPM_DIR), 'tpm2-00.permall'), TPM_SECRET);
    passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    db = openDatabase(configDir);
    items = new ItemStore(db);
    targets = new TargetStore(db);
    pairs = new PairStore(db);
    runs = new RunStore(db);
    units = new StoppedUnitStore(db);
    vms = new VmStore(db, items, new AreaStore(db), new SettingsStore(db));
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    // Cleaned up just now: no clean-up is due.
    targets.setLastPrunedAt(target.id, new Date().toISOString());
    repo = { location: target.location, passwordFile };
    await client.init(repo);
    const xml = `<domain type='kvm'><name>${NAME}</name><uuid>${UUID}</uuid>`
      + `<os><type arch='x86_64' machine='pc-q35-7.2'>hvm</type><nvram>${NVRAM}</nvram></os>`
      + `<devices><disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='${disk.replaceAll('\\', '/')}'/><target dev='hdc' bus='virtio'/></disk>`
      + `<tpm model='tpm-tis'><backend type='emulator' version='2.0'/></tpm>`
      + `<graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/></devices></domain>`;
    fake = new FakeVm({ vms: [{ uuid: UUID, name: NAME, state: 'running', xml }], serverRoot, requireListed: units });
    windows = items.update(vms.ensureItem(UUID, NAME).id, { enabled: true, targetIds: [target.id] });
    lines = [];
  }, 60_000);

  afterEach(async () => {
    stopVmWatchers();
    await settleVmWatchers();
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
      vm: {
        engine: fake, stoppedUnits: units, vms, dataRoot, metaRoot, checkTmpfs: false, limits: VM_LIMITS,
        sleep: async () => {}, log: (line) => void lines.push(line),
      },
    };
  }

  async function run(): Promise<{ id: string; result: string; steps: RunStep[] }> {
    const id = runs.add('manual', { kind: 'item', itemId: windows.id });
    const result = await runBackup(deps(), id, { scope: { kind: 'item', itemId: windows.id }, trigger: 'manual' }, new AbortController().signal);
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

  /** The summary restic stored with a state (restic 0.17 on). */
  function summaryOf(stateId: string): { files_new: number; files_changed: number; files_unmodified: number; data_added: number } {
    const result = runResticForTest(binary, ['snapshots', '--no-cache', '--json', `--repo=${repo.location}`, stateId], {
      PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile,
    });
    if (result.status !== 0) throw new Error(`restic snapshots ended with ${result.status}: ${result.stderr}`);
    return (JSON.parse(result.stdout) as { summary: ReturnType<typeof summaryOf> }[])[0]!.summary;
  }

  const metaDir = () => path.join(metaRoot, 'vm', UUID);

  it('the state holds disks, vm.xml, manifest.json, nvram.fd, tpm/', { timeout: 30_000 }, async () => {
    const { result } = await run();
    expect(result).toBe('ok');
    const states = await client.snapshots(repo, ['kind-vm', `item-${windows.id}`]);
    expect(states).toHaveLength(1);
    const [state] = states;
    expect(state!.tags).toEqual(['kind-vm', `item-${windows.id}`, 'name-windows-11']);
    expect(state!.host).toBe(HOST);
    expect([...state!.paths].map((p) => p.replaceAll('\\', '/')).sort()).toEqual([disk, metaDir()].map((p) => p.replaceAll('\\', '/')).sort());
    expect(dump(state!.id, disk) === diskContent).toBe(true);
    expect(dump(state!.id, path.join(metaDir(), 'vm.xml'))).toContain(SECRET);
    expect(dump(state!.id, path.join(metaDir(), 'nvram.fd'))).toBe(NVRAM_SECRET);
    expect(dump(state!.id, path.join(metaDir(), 'tpm', 'tpm2-00.permall'))).toBe(TPM_SECRET);
    // The manifest as the restore reads it: the disk by its real path, the small files by their place on the server.
    const manifest = parseManifest(dump(state!.id, path.join(metaDir(), 'manifest.json')));
    expect(manifest).toMatchObject({ uuid: UUID, name: NAME, wasRunning: true, snapshots: [] });
    expect(manifest.disks).toEqual([{
      target: 'hdc', path: disk.replaceAll('\\', '/'), format: 'raw',
      chain: [expect.objectContaining({ path: disk.replaceAll('\\', '/'), format: 'raw', sizeBytes: 4 * MIB })],
    }]);
    expect(manifest.smallFiles.map((f) => [f.kind, f.serverPath, f.file])).toEqual([
      ['nvram', NVRAM, 'nvram.fd'], ['tpm', `${TPM_DIR}/tpm2-00.permall`, 'tpm/tpm2-00.permall'],
    ]);
    expect(manifest.tpm).toEqual({ version: '2.0', dir: TPM_DIR, source: null });
    expect(fake.vm(UUID).state).toBe('running');
    expect(units.list('vm')).toEqual([]);
    expect(fs.readdirSync(path.join(metaRoot, 'vm'))).toEqual([]);
  });

  it('a second backup without change reads nothing new', { timeout: 30_000 }, async () => {
    const first = await run();
    expect(first.result).toBe('ok');
    const second = await run();
    expect(second.result).toBe('ok');
    const newBytes = (steps: RunStep[]) => Number(steps.find((step) => step.code === 'backup_done')!.data.newBytes);
    expect(newBytes(first.steps)).toBeGreaterThan(MIB);
    expect(newBytes(second.steps)).toBeLessThan(64 * 1024);
    const states = await client.snapshots(repo, ['kind-vm', `item-${windows.id}`]);
    expect(states).toHaveLength(2);
    const newest = [...states].sort((a, b) => a.time.localeCompare(b.time)).at(-1)!;
    // The disk is taken as unchanged by size and time (--ignore-inode, VD20); only the small files are laid anew.
    const summary = summaryOf(newest.id);
    expect(summary.files_unmodified).toBeGreaterThanOrEqual(1);
    expect(summary.data_added).toBeLessThan(64 * 1024);
  });

  it('prune with kind-vm keeps the newest', { timeout: 30_000 }, async () => {
    // A folder's state at the same target, by the same host.
    const docs = path.join(dataRoot, 'user', 'Dokumente');
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, 'brief.txt'), 'Brief');
    await client.backup(repo, { paths: [docs], excludes: [], tags: ['kind-folder', 'item-ordner-1', 'name-dokumente'], host: HOST });
    items.update(windows.id, { retention: { daily: 1, weekly: 0, monthly: 0 } });
    expect((await run()).result).toBe('ok');
    const second = await run();
    expect(second.result).toBe('ok');
    expect(second.steps.find((step) => step.code === 'states_removed')!.data).toMatchObject({ count: 1 });
    const left = await client.snapshots(repo, ['kind-vm', `item-${windows.id}`]);
    expect(left.map((state) => state.id)).toEqual([pairs.get(windows.id, target.id)!.lastSnapshotId]);
    expect(await client.snapshots(repo, ['kind-folder', 'item-ordner-1'])).toHaveLength(1);
  });

  it('after the run the folder is gone, and no secret is in the database, the log or a step', { timeout: 30_000 }, async () => {
    const { id, result } = await run();
    expect(result).toBe('ok');
    expect(fs.readdirSync(path.join(metaRoot, 'vm'))).toEqual([]);
    const stored = filesBelow(configDir);
    expect(stored.length).toBeGreaterThan(0);
    for (const bytes of stored) {
      for (const secret of [SECRET, NVRAM_SECRET, TPM_SECRET]) expect(bytes.includes(secret)).toBe(false);
    }
    for (const secret of [SECRET, NVRAM_SECRET, TPM_SECRET]) {
      expect(lines.join('\n')).not.toContain(secret);
      expect(JSON.stringify(runs.get(id))).not.toContain(secret);
    }
  });
});
