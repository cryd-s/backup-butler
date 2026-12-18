import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LIMITS } from '../limits.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { SettingsStore } from '../store/settings.ts';
import { VmStore } from '../store/vms.ts';
import { FakeVm } from './fake.ts';
import type { VmManifest } from './manifest.ts';
import { applyVmWhole, readVmRestoreMemo, type VmApplyPlan } from './whole-restore.ts';

// The whole-VM restore with the real restic 0.20.0: a disk file with a large hole and a small one are restored from the
// state into the helper folder beside them (with --sparse) and renamed over today's files; the NVRAM goes back through
// the stand-in of libvirt. Windows cannot tell whether a file is sparse here: there only the bytes are compared.

const windows = process.platform === 'win32';
const U = '0d6a3c1e-2b4f-4c5d-8e9f-1a2b3c4d5e6f';
const RUN = '7f3e9a10-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const SECRET = 'ub-test-geheim-1';
const NVRAM_BYTES = Buffer.from('UB-TEST-NVRAM-GEHEIM');
const NVRAM_AT = `/etc/libvirt/qemu/nvram/${U}_VARS-pure-efi.fd`;
const XML = `<domain type='kvm'><name>Test VM</name><uuid>${U}</uuid><devices><graphics type='vnc' port='-1' passwd='${SECRET}'/></devices></domain>`;
/** The hole of the first disk: 8 MiB of nothing between two words. */
const HOLE = 8 * 1024 * 1024;

function isSparse(file: string): boolean {
  const stats = fs.statSync(file);
  return stats.blocks * 512 < stats.size;
}

describe('the whole restore of a VM with the real restic', () => {
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let vmDir: string;
  let disk1: string;
  let disk2: string;
  let metaRoot: string;
  let client: ResticClient;
  let repo: RepoAccess;
  let db: DatabaseSync;
  let settings: SettingsStore;
  let vms: VmStore;
  let itemId: string;
  let fake: FakeVm;
  let stateId: string;
  let state1: Buffer;
  let state2: Buffer;
  let sparseBefore: boolean;
  let lines: string[];

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vm-whole-int-')));
    dataRoot = path.join(tmp, 'mnt');
    vmDir = path.join(dataRoot, 'cache', 'domains', 'Test VM');
    disk1 = path.join(vmDir, 'vdisk1.img');
    disk2 = path.join(vmDir, 'vdisk2.img');
    metaRoot = path.join(tmp, 'shm');
    fs.mkdirSync(vmDir, { recursive: true });
    const fd = fs.openSync(disk1, 'w');
    fs.writeSync(fd, 'ANFANG', 0);
    fs.writeSync(fd, 'ENDE', HOLE);
    fs.closeSync(fd);
    fs.writeFileSync(disk2, 'die zweite platte im stand');
    sparseBefore = isSparse(disk1);
    state1 = fs.readFileSync(disk1);
    state2 = fs.readFileSync(disk2);
    // The VM's folder below META_ROOT as the backup lays it ready (VP20).
    const metaDir = path.join(metaRoot, 'vm', U);
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(path.join(metaDir, 'vm.xml'), XML, { mode: 0o600 });
    fs.writeFileSync(path.join(metaDir, 'nvram.fd'), NVRAM_BYTES, { mode: 0o600 });

    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    repo = { location: path.join(tmp, 'ziel'), passwordFile };
    await client.init(repo);
    stateId = (await client.backup(repo, {
      paths: [disk1, disk2, metaDir], excludes: [], tags: ['kind-vm', 'item-vm1', 'name-Test-VM'], host: 'homeserver', ignoreInode: true,
    })).snapshotId;
    fs.rmSync(path.join(metaRoot, 'vm'), { recursive: true });
    // Today: other bytes in both disks.
    fs.writeFileSync(disk1, 'heute eine ganz andere erste platte');
    fs.writeFileSync(disk2, 'heute');

    db = openDatabase(path.join(tmp, 'config'));
    settings = new SettingsStore(db);
    const items = new ItemStore(db);
    vms = new VmStore(db, items, new AreaStore(db), settings);
    itemId = vms.ensureItem(U, 'Test VM').id;
    fake = new FakeVm({ vms: [{ uuid: U, name: 'Test VM', state: 'shut off', xml: XML }], serverRoot: path.join(tmp, 'server') });
    fs.mkdirSync(fake.serverPath(path.posix.dirname(NVRAM_AT)), { recursive: true });
    fs.writeFileSync(fake.serverPath(NVRAM_AT), 'altes nvram');
    lines = [];
  }, 60_000);

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  function plan(way: VmApplyPlan['way']): VmApplyPlan {
    const manifest: VmManifest = {
      version: 1, app: 'test', createdAt: '2026-12-01T03:00:00.000Z', name: 'Test VM', uuid: U, autostart: false, wasRunning: false,
      disks: [
        { target: 'hdc', path: disk1, format: 'raw', chain: [{ path: disk1, format: 'raw', sizeBytes: state1.length, allocatedBytes: null, virtualBytes: null }] },
        { target: 'hdd', path: disk2, format: 'raw', chain: [{ path: disk2, format: 'raw', sizeBytes: state2.length, allocatedBytes: null, virtualBytes: null }] },
      ],
      smallFiles: [{ kind: 'nvram', serverPath: NVRAM_AT, file: 'nvram.fd', sizeBytes: NVRAM_BYTES.length, owner: 0, group: 0, mode: '0600' }],
      tpm: null, snapshots: [],
    };
    return {
      uuid: U, name: 'Test VM', itemId, stateId, manifest, way, defineFromState: false,
      vmToday: { uuid: U, name: 'Test VM', state: 'shut off', persistent: true, autostart: false, managedSave: false },
      files: [disk1, disk2].map((file, i) => ({
        statePath: file, realPath: file, drive: path.join(dataRoot, 'cache'), existsNow: true,
        allocatedBytes: [state1, state2][i]!.length, sizeBytes: [state1, state2][i]!.length,
      })),
    };
  }

  async function run(way: VmApplyPlan['way']) {
    return applyVmWhole(
      { restic: client, repo, settings, vms, engine: fake, dataRoot, metaRoot, limits: LIMITS, log: (l) => void lines.push(l), targetKind: 'local', checkTmpfs: false },
      plan(way), { runId: RUN, record: { step: () => undefined, phase: () => undefined } }, new AbortController().signal,
    );
  }

  it('beside: bytes equal to the state, file sparse where the OS can tell', { timeout: 30_000 }, async () => {
    expect(await run('beside')).toEqual({ kind: 'done', defined: false });
    expect(fs.readFileSync(disk1).equals(state1)).toBe(true);
    expect(fs.readFileSync(disk2).equals(state2)).toBe(true);
    // Where the OS made the original sparse, the restored file is sparse as well (--sparse, Design 9).
    if (!windows && sparseBefore) expect(isSparse(disk1)).toBe(true);
    expect(fs.readFileSync(fake.serverPath(NVRAM_AT)).equals(NVRAM_BYTES)).toBe(true);
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('delete_first: bytes equal', { timeout: 30_000 }, async () => {
    expect(await run('delete_first')).toEqual({ kind: 'done', defined: false });
    expect(fs.readFileSync(disk1).equals(state1)).toBe(true);
    expect(fs.readFileSync(disk2).equals(state2)).toBe(true);
  });

  it('the helper folder is gone afterwards', { timeout: 30_000 }, async () => {
    expect((await run('beside')).kind).toBe('done');
    // Both helper folders (.ub-zurueck-7f3e9a10-1 and -2) are gone.
    expect(fs.readdirSync(vmDir).sort()).toEqual(['vdisk1.img', 'vdisk2.img']);
    expect(fs.existsSync(path.join(metaRoot, 'vm-restore', U))).toBe(false);
    expect(readVmRestoreMemo(settings)).toBeNull();
    expect(vms.settings(itemId).restoreIncompleteAt).toBeNull();
  });
});
