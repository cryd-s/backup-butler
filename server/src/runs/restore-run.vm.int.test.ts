import fs, { type PathLike, type StatOptions, type Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMITS, VM_LIMITS } from '../limits.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import type { TargetService } from '../targets/service.ts';
import { FakeVm } from '../vm/fake.ts';
import { settleVmWatchers, stopVmWatchers } from '../vm/hold.ts';
import { expectNoVmLeftOff } from '../vm/hold.test-helper.ts';
import { MANIFEST_FILE, serializeManifest, type VmManifest } from '../vm/manifest.ts';
import { readVmRestoreMemo } from '../vm/whole-restore.ts';
import { RunEvents } from './events.ts';
import { runRestore, type QueuedRestoreDeps, type VmWholeRunRequest } from './restore-run.ts';

// The whole VM as a run with the real restic 0.20.0: a state of two disk files and the VM's folder below META_ROOT
// (manifest, description, NVRAM) is backed up, today's files differ, and the run reads the state's paths, checks
// anew, shuts the VM down (the stand-in of libvirt), replaces the files and starts it again. On Windows the manifest
// takes the drive paths of the disk files (process.platform win32); small files and the TPM stay paths of the server.

const U = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
const NAME = 'Test VM';
const SECRET = 'ub-test-geheim-1';
const NVRAM_BYTES = Buffer.from('UB-TEST-NVRAM-GEHEIM');
const NVRAM_AT = `/etc/libvirt/qemu/nvram/${U}_VARS-pure-efi.fd`;
const T0 = Date.UTC(2026, 11, 4, 10);

function domainXml(disks: string[]): string {
  const disk = (source: string, i: number): string => `    <disk type='file' device='disk'>
      <driver name='qemu' type='raw'/>
      <source file='${source}'/>
      <target dev='hd${String.fromCharCode(99 + i)}' bus='virtio'/>
    </disk>`;
  return `<domain type='kvm'>
  <name>${NAME}</name>
  <uuid>${U}</uuid>
  <os><type arch='x86_64' machine='pc-q35-7.2'>hvm</type><nvram>${NVRAM_AT}</nvram></os>
  <devices>
${disks.map(disk).join('\n')}
    <graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/>
  </devices>
</domain>
`;
}

describe('the whole VM as a run with the real restic', () => {
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let metaRoot: string;
  let vmDir: string;
  let disk1: string;
  let disk2: string;
  let state1: Buffer;
  let state2: Buffer;
  let db: DatabaseSync;
  let settings: SettingsStore;
  let vms: VmStore;
  let runs: RunStore;
  let units: StoppedUnitStore;
  let target: Target;
  let itemId: string;
  let fake: FakeVm;
  let client: ResticClient;
  let stateId: string;
  let lines: string[];
  /** The free bytes the check sees on the drive. */
  let freeBytes: number;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vm-run-int-')));
    dataRoot = path.join(tmp, 'mnt');
    metaRoot = path.join(tmp, 'shm');
    vmDir = path.join(dataRoot, 'cache', 'domains', NAME);
    disk1 = path.join(vmDir, 'vdisk1.img');
    disk2 = path.join(vmDir, 'vdisk2.img');
    fs.mkdirSync(vmDir, { recursive: true });
    state1 = Buffer.from('die erste platte im stand');
    state2 = Buffer.from('die zweite platte im stand, etwas laenger');
    fs.writeFileSync(disk1, state1);
    fs.writeFileSync(disk2, state2);

    const clock = { ms: T0 };
    const now = (): Date => new Date(clock.ms);
    db = openDatabase(path.join(tmp, 'config'));
    settings = new SettingsStore(db);
    const items = new ItemStore(db, now);
    vms = new VmStore(db, items, new AreaStore(db), settings, now);
    runs = new RunStore(db, now);
    units = new StoppedUnitStore(db, now);
    const targets = new TargetStore(db, now);
    itemId = vms.ensureItem(U, NAME).id;

    // The VM's folder below META_ROOT as the backup lays it ready (VP20).
    const xml = domainXml([disk1, disk2]);
    const manifest: VmManifest = {
      version: 1, app: 'test', createdAt: new Date(T0).toISOString(), name: NAME, uuid: U, autostart: false, wasRunning: true,
      disks: [
        { target: 'hdc', path: disk1, format: 'raw', chain: [{ path: disk1, format: 'raw', sizeBytes: state1.length, allocatedBytes: null, virtualBytes: null }] },
        { target: 'hdd', path: disk2, format: 'raw', chain: [{ path: disk2, format: 'raw', sizeBytes: state2.length, allocatedBytes: null, virtualBytes: null }] },
      ],
      smallFiles: [{ kind: 'nvram', serverPath: NVRAM_AT, file: 'nvram.fd', sizeBytes: NVRAM_BYTES.length, owner: 0, group: 0, mode: '0600' }],
      tpm: null, snapshots: [],
    };
    const metaDir = path.join(metaRoot, 'vm', U);
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(path.join(metaDir, MANIFEST_FILE), serializeManifest(manifest), { mode: 0o600 });
    fs.writeFileSync(path.join(metaDir, 'vm.xml'), xml, { mode: 0o600 });
    fs.writeFileSync(path.join(metaDir, 'nvram.fd'), NVRAM_BYTES, { mode: 0o600 });

    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    const repo: RepoAccess = { location: path.join(tmp, 'ziel'), passwordFile };
    await client.init(repo);
    stateId = (await client.backup(repo, {
      paths: [disk1, disk2, metaDir], excludes: [], tags: ['kind-vm', `item-${itemId}`, 'name-Test-VM'], host: 'homeserver', ignoreInode: true,
    })).snapshotId;
    fs.rmSync(path.join(metaRoot, 'vm'), { recursive: true });
    // Today: other bytes in both disks.
    fs.writeFileSync(disk1, 'heute '.repeat(40));
    fs.writeFileSync(disk2, 'auch heute '.repeat(40));
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: repo.location, repoId: 'b'.repeat(64) });

    fake = new FakeVm({ vms: [{ uuid: U, name: NAME, state: 'running', xml, shutdownAfterMs: 3_000 }], serverRoot: path.join(tmp, 'server'), now, requireListed: units });
    fs.mkdirSync(fake.serverPath(path.posix.dirname(NVRAM_AT)), { recursive: true });
    fs.writeFileSync(fake.serverPath(NVRAM_AT), 'altes nvram');
    lines = [];
    freeBytes = 10 * 1024 ** 4;
    runDeps = (): QueuedRestoreDeps => {
      const log = (line: string): void => void lines.push(line);
      return {
        targets, runs, events: new RunEvents(), log, now,
        targetService: {
          access: vi.fn<TargetService['access']>(() => repo),
          check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null })),
        },
        vmWhole: {
          engine: fake, stoppedUnits: units, vms, dataRoot, metaRoot, checkTmpfs: false, limits: VM_LIMITS, now, log,
          sleep: async (ms, signal) => {
            if (!signal?.aborted) clock.ms += ms;
          },
          check: { engine: fake, dataRoot, metaRoot, limits: LIMITS, statfs: async () => ({ bavail: freeBytes, bsize: 1 }) },
          apply: { settings, vms, engine: fake, dataRoot, metaRoot, limits: LIMITS, log, now },
          restic: client,
        },
      };
    };
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    stopVmWatchers();
    await settleVmWatchers();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  let runDeps: () => QueuedRestoreDeps;

  async function run(way: 'beside' | 'delete_first'): Promise<{ result: string; runId: string }> {
    const request: VmWholeRunRequest = {
      wholeVm: true, targetId: target.id, itemId, itemName: NAME, uuid: U, stateId, stateTime: new Date(T0).toISOString(),
      startAfter: true, expect: { vm: 'running', way, files: [disk1, disk2], present: [disk1, disk2], description: 'kept' },
    };
    const runId = runs.add('manual', { kind: 'item', itemId }, 'restore');
    const result = await runRestore(runDeps(), runId, request, new AbortController().signal, new AbortController().signal);
    return { result, runId };
  }

  it('beside with real restic: bytes equal, VM runs', { timeout: 30_000 }, async () => {
    const { result, runId } = await run('beside');
    expect(runs.get(runId)!.steps.map((step) => step.code)).toEqual(['vm_shut_down', 'vm_restored', 'vm_started']);
    expect(result).toBe('ok');
    expect(fs.readFileSync(disk1).equals(state1)).toBe(true);
    expect(fs.readFileSync(disk2).equals(state2)).toBe(true);
    expect(fs.readdirSync(vmDir).sort()).toEqual(['vdisk1.img', 'vdisk2.img']);
    expect(fs.readFileSync(fake.serverPath(NVRAM_AT)).equals(NVRAM_BYTES)).toBe(true);
    expect(fake.vm(U).state).toBe('running');
    expect(readVmRestoreMemo(settings)).toBeNull();
    expect(fs.existsSync(path.join(metaRoot, 'vm-restore', U))).toBe(false);
    for (const secret of [SECRET, NVRAM_BYTES.toString()]) {
      expect(lines.join('\n')).not.toContain(secret);
      expect(JSON.stringify(runs.get(runId))).not.toContain(secret);
    }
    expectNoVmLeftOff(fake, units);
  });

  it('delete_first with real restic: bytes equal', { timeout: 30_000 }, async () => {
    // The bytes today's files take on their drive come from stat's blocks. Windows tells none (0), and a drive with no
    // old bytes never deletes first (B8): the stand-in of the disk facts gives today's two files the blocks of their size
    // where stat tells none, so that both platforms count 240 + 440 old bytes. The state's files need 66 × 1.1 = 73;
    // with nothing free „daneben" has no room, „erst löschen" has (0 + 680 ≥ 73).
    const realLstat = fsp.lstat.bind(fsp);
    const today = new Set([path.resolve(disk1), path.resolve(disk2)]);
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: PathLike, options?: StatOptions) => {
      const info = await realLstat(p, options as StatOptions & { bigint?: false });
      if (!today.has(path.resolve(String(p))) || info.blocks > 0) return info;
      return Object.assign(Object.create(Object.getPrototypeOf(info) as object) as Stats, info, { blocks: Math.ceil(info.size / 512) });
    }) as typeof fsp.lstat);
    freeBytes = 0;
    const { result, runId } = await run('delete_first');
    expect(runs.get(runId)!.steps.map((step) => step.code)).toEqual(['vm_shut_down', 'vm_restored', 'vm_started']);
    expect(result).toBe('ok');
    expect(fs.readFileSync(disk1).equals(state1)).toBe(true);
    expect(fs.readFileSync(disk2).equals(state2)).toBe(true);
    expect(fs.readdirSync(vmDir).sort()).toEqual(['vdisk1.img', 'vdisk2.img']);
    expect(fake.vm(U).state).toBe('running');
    expect(readVmRestoreMemo(settings)).toBeNull();
    expectNoVmLeftOff(fake, units);
  });
});
