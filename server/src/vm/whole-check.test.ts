import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMITS, VM_DESCRIPTION_MAX_BYTES, VM_RESTORE_SPACE_SPARE } from '../limits.ts';
import type { DirListing, DumpCall, RepoAccess } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { FakeVm, type FakeVmInit } from './fake.ts';
import { MANIFEST_FILE, serializeManifest, type VmManifest } from './manifest.ts';
import { qcow2Header } from './qcow2.test-helper.ts';
import { checkVmWhole, DESCRIPTION_FILE, type VmWholeCheckDeps, type VmWholeInput } from './whole-check.ts';

// Every test works in folders it made under the system temp folder: `mnt` stands for dataRoot (`/mnt` on the server)
// with `user/`, a pool `cache` and a disk `disk1`; `meta` for META_ROOT. The manifest names paths of the server
// (absolute, with `/`): on Windows a path below the temp folder without its drive letter, and `process.cwd` is pointed
// at the temp folder so that such a path resolves onto the same drive. On Linux the paths are the folders themselves.

const U1 = '6b1f3c2a-9d4e-4f8a-b2c1-7e5d4a3b2c10';
const U2 = '0c9a8b7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d';
const SECRET = 'ub-test-geheim-1';
const STATE = 'a1b2c3d4e5f6a7b8';
const T0 = new Date('2026-12-01T03:00:00Z');
const REPO: RepoAccess = { location: '/tmp/ub-test-repo', passwordFile: '/tmp/ub-test-pass' };

let tmp: string;
let mnt: string;
let meta: string;
let server: string;
/** Free bytes per drive folder for the statfs of the check; a folder not named here has plenty. */
let free: Map<string, number>;
let dumped: Map<string, string>;
let dumpCalls: string[];
/** Disk files of the manifest that the state's tree lacks (an incomplete snapshot keeps its paths). */
let notInTree: Set<string>;
let listCalls: string[];

/** The path of the server for a local path (see the head of this file). */
function srv(local: string): string {
  return process.platform === 'win32' ? local.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/') : local;
}

const share = 'domains';
const vmName = 'Windows 11';
/** The disk over /mnt/user, as the description and the manifest name it. */
const diskOf = (name = 'vdisk1.img', vm = vmName): string => srv(path.join(mnt, 'user', share, vm, name));
/** A file of the VM on a drive (cache, disk1), with `bytes` bytes. */
function put(drive: string, name = 'vdisk1.img', bytes: string | Uint8Array = 'x'.repeat(600), vm = vmName): string {
  const dir = path.join(mnt, drive, share, vm);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

interface DiskSpec { target: string; source: string; format?: 'raw' | 'qcow2'; device?: string }

/** A description as libvirt writes it, with the invented VNC password. */
function domainXml(name: string, uuid: string, disks: DiskSpec[], isos: string[] = []): string {
  const disk = (d: DiskSpec): string => `    <disk type='file' device='${d.device ?? 'disk'}'>
      <driver name='qemu' type='${d.format ?? 'raw'}' cache='writeback'/>
      <source file='${d.source}'/>
      <target dev='${d.target}' bus='virtio'/>
    </disk>`;
  const iso = (file: string, i: number): string => `    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <source file='${file}'/>
      <target dev='hd${String.fromCharCode(97 + i)}' bus='sata'/>
      <readonly/>
    </disk>`;
  return `<domain type='kvm'>
  <name>${name}</name>
  <uuid>${uuid}</uuid>
  <memory unit='KiB'>4194304</memory>
  <os><type arch='x86_64' machine='pc-q35-7.2'>hvm</type></os>
  <devices>
${disks.map(disk).join('\n')}
${isos.map(iso).join('\n')}
    <graphics type='vnc' port='-1' autoport='yes' websocket='-1' keymap='de' passwd='${SECRET}'/>
  </devices>
</domain>
`;
}

function manifestOf(over: Partial<VmManifest> = {}): VmManifest {
  const disk = diskOf();
  return {
    version: 1, app: '1.3.0', createdAt: T0.toISOString(), name: vmName, uuid: U1, autostart: false, wasRunning: true,
    disks: [{ target: 'hdc', path: disk, format: 'raw', chain: [{ path: disk, format: 'raw', sizeBytes: 1000, allocatedBytes: 600, virtualBytes: null }] }],
    smallFiles: [{
      kind: 'nvram', serverPath: `/etc/libvirt/qemu/nvram/${U1}_VARS-pure-efi-tpm.fd`, file: 'nvram.fd',
      sizeBytes: 540_672, owner: 0, group: 0, mode: '0600',
    }],
    tpm: null, snapshots: [], ...over,
  };
}

/** The meta folder of the state, as restic keeps it among the paths. */
const metaFolder = (uuid = U1): string => path.join(meta, 'vm', uuid);
const treeOf = (name: string, uuid = U1): string => `${treePathOf(metaFolder(uuid))}/${name}`;

/** Puts manifest and description into the state (the dump stand-in). */
function inState(manifest: VmManifest | string | null, xml: string | null = domainXml(vmName, U1, [{ target: 'hdc', source: diskOf() }])): void {
  dumped.clear();
  if (manifest !== null) dumped.set(treeOf(MANIFEST_FILE), typeof manifest === 'string' ? manifest : serializeManifest(manifest));
  if (xml !== null) dumped.set(treeOf(DESCRIPTION_FILE), xml);
}

function dumpStandIn(_repo: RepoAccess, id: string, treePath: string): DumpCall {
  dumpCalls.push(`dump ${id} ${treePath}`);
  const text = id === STATE ? dumped.get(treePath) : undefined;
  if (text === undefined) {
    return { stream: Readable.from([]), done: Promise.reject(new Error('restic dump: not found')) };
  }
  return { stream: Readable.from([Buffer.from(text, 'utf8')]), done: Promise.resolve() };
}

/** restic ls of a folder of the state: the disk files of the manifest in it, without those of notInTree. */
async function listDirStandIn(_repo: RepoAccess, id: string, treePath: string): Promise<DirListing> {
  listCalls.push(`ls ${id} ${treePath}`);
  let files: string[] = [];
  try {
    files = (JSON.parse(dumped.get(treeOf(MANIFEST_FILE)) ?? '') as VmManifest).disks.flatMap((disk) => disk.chain.map((link) => link.path));
  } catch {
    files = [];
  }
  const entries = files
    .filter((file) => !notInTree.has(file) && treePathOf(path.dirname(file)).replace(/\/+$/, '') === treePath)
    .map((file) => ({ name: path.basename(file), type: 'file' as const, size: 1, mtime: null }));
  return { found: true, entries, truncated: false };
}

function vmInit(over: Partial<FakeVmInit> = {}): FakeVmInit {
  return { uuid: U1, name: vmName, state: 'running', xml: domainXml(vmName, U1, [{ target: 'hdc', source: diskOf() }]), ...over };
}

function depsOf(fake: FakeVm): VmWholeCheckDeps {
  return {
    engine: fake, restic: { dump: dumpStandIn, listDir: listDirStandIn }, repo: REPO, dataRoot: mnt, metaRoot: meta, limits: LIMITS,
    statfs: async (dir) => {
      const hit = [...free.entries()].find(([drive]) => dir === drive || dir.startsWith(drive + path.sep));
      return { bavail: hit === undefined ? 10 * 1024 ** 4 : hit[1], bsize: 1 };
    },
  };
}

function inputOf(over: Partial<VmWholeInput> = {}): VmWholeInput {
  return {
    itemId: 'item-1', itemName: vmName, stateId: STATE, stateTime: T0.toISOString(),
    statePaths: [diskOf(), metaFolder()], shutdownWaitSeconds: 300, ...over,
  };
}

const fakeOf = (vms: FakeVmInit[]): FakeVm => new FakeVm({ vms, serverRoot: server, now: () => T0 });

/** Every file and folder below `dir` with its size and time of change. */
function treeOfDisk(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      const info = fs.lstatSync(full);
      out.push(`${path.relative(dir, full)} ${entry.isDirectory() ? 'dir' : info.size} ${info.mtimeMs}`);
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full);
    }
  };
  walk(dir);
  return out.sort();
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-whole-check-')));
  mnt = path.join(tmp, 'mnt');
  meta = path.join(tmp, 'meta');
  server = path.join(tmp, 'server');
  for (const dir of [path.join(mnt, 'user', share), path.join(mnt, 'disk1'), path.join(mnt, 'cache'), meta, server]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (process.platform === 'win32') vi.spyOn(process, 'cwd').mockReturnValue(tmp);
  free = new Map();
  dumped = new Map();
  dumpCalls = [];
  notInTree = new Set();
  listCalls = [];
  inState(manifestOf());
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('checkVmWhole', () => {
  it('running VM, files on cache, room: beside, description kept', async () => {
    const real = put('cache');
    const fake = fakeOf([vmInit()]);
    const { check, plan } = await checkVmWhole(depsOf(fake), inputOf());
    expect(check).toEqual({
      name: vmName, uuid: U1, stateTime: T0.toISOString(), vm: 'running', managedSave: false, shutdownWaitSeconds: 300,
      files: [{ path: diskOf(), realPath: real, existsNow: true, sizeBytes: 1000, allocatedBytes: 600 }],
      nvram: true, tpm: false, description: 'kept', missingIsos: [], way: 'beside',
      freeBytes: 10 * 1024 ** 4, neededBytes: 660 + VM_RESTORE_SPACE_SPARE, refusal: null,
    });
    expect(plan).toMatchObject({
      uuid: U1, name: vmName, itemId: 'item-1', stateId: STATE, way: 'beside', defineFromState: false,
      vmToday: { uuid: U1, name: vmName, state: 'running' },
      files: [{ statePath: diskOf(), realPath: real, drive: path.join(mnt, 'cache'), existsNow: true, allocatedBytes: 600, sizeBytes: 1000 }],
    });
    expect(plan!.manifest.uuid).toBe(U1);
  });

  it('gone VM: vm gone, description restored, files missing go via user', async () => {
    const fake = fakeOf([]);
    const { check, plan } = await checkVmWhole(depsOf(fake), inputOf());
    expect(check).toMatchObject({
      vm: 'gone', managedSave: false, description: 'restored', way: 'beside', freeBytes: null, refusal: null,
      files: [{ path: diskOf(), realPath: path.join(mnt, 'user', share, vmName, 'vdisk1.img'), existsNow: false }],
    });
    expect(plan).toMatchObject({ vmToday: null, defineFromState: true, files: [{ drive: null, existsNow: false }] });
  });

  it('an off VM is off', async () => {
    put('cache');
    const { check } = await checkVmWhole(depsOf(fakeOf([vmInit({ state: 'shut off' })])), inputOf());
    expect(check).toMatchObject({ vm: 'off', refusal: null });
  });

  it('no manifest', async () => {
    put('cache');
    inState(null);
    const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf());
    expect(check.refusal).toEqual({ reason: 'no_manifest' });
    expect(check).toMatchObject({ files: [], way: null });
    expect(plan).toBeNull();
  });

  it('no folder of a VM among the paths of the state: no_manifest', async () => {
    const { check } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf({ statePaths: [diskOf()] }));
    expect(check.refusal).toEqual({ reason: 'no_manifest' });
    expect(dumpCalls).toEqual([]);
  });

  it('bad manifest', async () => {
    put('cache');
    for (const bad of ['{"version": 2}', 'kein json', serializeManifest({ ...manifestOf(), uuid: U2 })]) {
      inState(bad);
      const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf());
      expect(check.refusal).toEqual({ reason: 'no_manifest' });
      expect(plan).toBeNull();
    }
  });

  it('a disk file of the manifest that is not in the state, or no description: no_manifest', async () => {
    put('cache');
    const { check } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf({ statePaths: [metaFolder()] }));
    expect(check.refusal).toEqual({ reason: 'no_manifest' });
    inState(manifestOf(), null);
    expect((await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf())).check.refusal).toEqual({ reason: 'no_manifest' });
  });

  it('libvirt not ok', async () => {
    put('cache');
    const fake = fakeOf([vmInit()]);
    fake.setAccess('no_socket');
    const { check, plan } = await checkVmWhole(depsOf(fake), inputOf());
    expect(check.refusal).toEqual({ reason: 'libvirt', access: 'no_socket' });
    expect(plan).toBeNull();
  });

  it('libvirt not answering a call: libvirt unreachable', async () => {
    put('cache');
    const fake = fakeOf([vmInit()]);
    fake.failNext('list', 'timeout');
    expect((await checkVmWhole(depsOf(fake), inputOf())).check.refusal).toEqual({ reason: 'libvirt', access: 'unreachable' });
  });

  it('paused', async () => {
    put('cache');
    for (const state of ['paused', 'pmsuspended'] as const) {
      const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit({ state })])), inputOf());
      expect(check.refusal).toEqual({ reason: 'paused' });
      expect(plan).toBeNull();
    }
  });

  it('name taken by another VM', async () => {
    const other = vmInit({ uuid: U2, xml: domainXml(vmName, U2, [{ target: 'hdc', source: diskOf('vdisk1.img', 'Neu') }]) });
    const { check } = await checkVmWhole(depsOf(fakeOf([other])), inputOf());
    expect(check.refusal).toEqual({ reason: 'name_taken', otherName: vmName });
    expect(check.vm).toBe('gone');
  });

  it('snapshots today', async () => {
    put('cache');
    const fake = fakeOf([vmInit({ snapshots: { 'vor-dem-update': `<domainsnapshot><name>vor-dem-update</name></domainsnapshot>` } })]);
    const { check, plan } = await checkVmWhole(depsOf(fake), inputOf());
    expect(check.refusal).toEqual({ reason: 'has_snapshots' });
    expect(plan).toBeNull();
  });

  it('a chain of a disk today longer than one link: has_snapshots', async () => {
    put('cache');
    const base = put('cache', 'base.qcow2', qcow2Header());
    put('cache', 'overlay.qcow2', qcow2Header({ backing: srv(base), backingFormat: 'qcow2' }));
    const overlay = srv(path.join(mnt, 'cache', share, vmName, 'overlay.qcow2'));
    const fake = fakeOf([vmInit({ xml: domainXml(vmName, U1, [{ target: 'hdc', source: overlay, format: 'qcow2' }]) })]);
    expect((await checkVmWhole(depsOf(fake), inputOf())).check.refusal).toEqual({ reason: 'has_snapshots' });
  });

  it('a file another VM uses today: used_by_other with its name', async () => {
    const real = put('cache');
    // Home Assistant names the very file by its real place on the pool, not over /mnt/user.
    const byPlace = vmInit({ uuid: U2, name: 'Home Assistant', xml: domainXml('Home Assistant', U2, [{ target: 'hdc', source: srv(real) }]) });
    let result = await checkVmWhole(depsOf(fakeOf([vmInit(), byPlace])), inputOf());
    expect(result.check.refusal).toEqual({ reason: 'used_by_other', path: diskOf(), otherName: 'Home Assistant' });
    expect(result.plan).toBeNull();

    // … and by the same path, also when the VM itself is gone today.
    const byPath = vmInit({ uuid: U2, name: 'Home Assistant', xml: domainXml('Home Assistant', U2, [{ target: 'hdd', source: diskOf() }]) });
    result = await checkVmWhole(depsOf(fakeOf([byPath])), inputOf());
    expect(result.check.refusal).toEqual({ reason: 'used_by_other', path: diskOf(), otherName: 'Home Assistant' });
  });

  it('a base file of the state another VM builds on today: used_by_other', async () => {
    const base = diskOf('base.qcow2');
    const top = diskOf('vdisk1.qcow2');
    put('cache', 'base.qcow2', qcow2Header());
    put('cache', 'vdisk1.qcow2', qcow2Header({ backing: base, backingFormat: 'qcow2' }));
    // The head names the base over /mnt/user; shfs shows it there (here: a copy in the folder that stands for it).
    put('user', 'base.qcow2', qcow2Header());
    const otherTop = put('cache', 'vdisk1.qcow2', qcow2Header({ backing: base, backingFormat: 'qcow2' }), 'Home Assistant');
    const manifest = manifestOf({
      disks: [{
        target: 'hdc', path: top, format: 'qcow2', chain: [
          { path: top, format: 'qcow2', sizeBytes: 4096, allocatedBytes: 4096, virtualBytes: 1_048_576 },
          { path: base, format: 'qcow2', sizeBytes: 4096, allocatedBytes: 4096, virtualBytes: 1_048_576 },
        ],
      }],
    });
    inState(manifest, domainXml(vmName, U1, [{ target: 'hdc', source: top, format: 'qcow2' }]));
    const other = vmInit({
      uuid: U2, name: 'Home Assistant', xml: domainXml('Home Assistant', U2, [{ target: 'hdc', source: srv(otherTop), format: 'qcow2' }]),
    });
    const { check } = await checkVmWhole(depsOf(fakeOf([other])), inputOf({ statePaths: [top, base, metaFolder()] }));
    expect(check.refusal).toEqual({ reason: 'used_by_other', path: base, otherName: 'Home Assistant' });
  });

  it('two drives hold a file: place_ambiguous', async () => {
    put('cache');
    put('disk1');
    const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf());
    expect(check.refusal).toEqual({ reason: 'place_ambiguous', path: diskOf() });
    expect(plan).toBeNull();
  });

  it('a link: place', async (ctx) => {
    const elsewhere = path.join(tmp, 'elsewhere', vmName);
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'vdisk1.img'), 'x');
    try {
      fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(mnt, 'cache', share), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      ctx.skip();
    }
    const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf());
    expect(check.refusal).toEqual({ reason: 'place', path: diskOf() });
    expect(plan).toBeNull();
  });

  /** The state's disk takes 70 000 bytes; today's file on the pool 64 KiB (written, so every block is taken). */
  function bigDisk(): void {
    put('cache', 'vdisk1.img', 'x'.repeat(65_536));
    const manifest = manifestOf();
    manifest.disks[0]!.chain[0]!.allocatedBytes = 70_000;
    inState(manifest);
  }

  it('room only after deleting: delete_first', async () => {
    bigDisk();
    free.set(path.join(mnt, 'cache'), 20_000);
    const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf());
    // beside needs 77 000 + 1 GiB; deleting first frees 65 536, and 20 000 + 65 536 >= 77 000.
    expect(check).toMatchObject({ way: 'delete_first', freeBytes: 20_000, neededBytes: 77_000 - 65_536, refusal: null });
    expect(plan!.way).toBe('delete_first');
  });

  it('not even then: no_space with numbers', async () => {
    bigDisk();
    free.set(path.join(mnt, 'cache'), 10);
    const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf());
    // 77 000 are needed, 65 536 come free by deleting: 11 464 must be free, 10 are.
    expect(check.refusal).toEqual({ reason: 'no_space', neededBytes: 77_000 - 65_536, freeBytes: 10 });
    expect(check.way).toBeNull();
    expect(plan).toBeNull();
  });

  it('managed save today is shown', async () => {
    put('cache');
    const { check } = await checkVmWhole(depsOf(fakeOf([vmInit({ state: 'shut off', managedSave: true })])), inputOf());
    expect(check).toMatchObject({ vm: 'off', managedSave: true, refusal: null });
  });

  it('missing iso is named', async () => {
    put('cache');
    const isos = path.join(mnt, 'user', 'isos');
    fs.mkdirSync(isos, { recursive: true });
    fs.writeFileSync(path.join(isos, 'virtio-win.iso'), 'iso');
    const gone = srv(path.join(isos, 'Win11.iso'));
    inState(manifestOf(), domainXml(vmName, U1, [{ target: 'hdc', source: diskOf() }], [gone, srv(path.join(isos, 'virtio-win.iso')), '/boot/outside.iso']));
    const { check } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf());
    expect(check.missingIsos).toEqual([gone]);
    expect(check.refusal).toBeNull();
  });

  it('different disks today: description restored', async () => {
    put('cache');
    const today = domainXml(vmName, U1, [{ target: 'hdc', source: diskOf() }, { target: 'hdd', source: diskOf('vdisk2.img') }]);
    const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit({ xml: today })])), inputOf());
    expect(check).toMatchObject({ vm: 'running', description: 'restored', refusal: null });
    expect(plan!.defineFromState).toBe(true);
  });

  it('the check writes nothing', async () => {
    put('cache');
    const other = vmInit({ uuid: U2, name: 'Home Assistant', xml: domainXml('Home Assistant', U2, [{ target: 'hdc', source: diskOf('haos.img', 'Home Assistant') }]) });
    const fake = fakeOf([vmInit({ managedSave: true }), other]);
    const before = treeOfDisk(tmp);
    const { check } = await checkVmWhole(depsOf(fake), inputOf());
    expect(check.refusal).toBeNull();
    expect(treeOfDisk(tmp)).toEqual(before);
    expect(fake.calls).toEqual([]);
    expect(fake.pools()).toEqual([]);
    expect(dumpCalls).toEqual([`dump ${STATE} ${treeOf(MANIFEST_FILE)}`, `dump ${STATE} ${treeOf(DESCRIPTION_FILE)}`]);
    expect(fake.vm(U1)).toMatchObject({ state: 'running', managedSave: true });
  });

  it('no secret in the check', async () => {
    put('cache');
    const results = [
      await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf()),
      await checkVmWhole(depsOf(fakeOf([])), inputOf()),
      await checkVmWhole(depsOf(fakeOf([vmInit({ state: 'paused' })])), inputOf()),
    ];
    for (const { check, plan } of results) {
      expect(JSON.stringify(check)).not.toContain(SECRET);
      expect(JSON.stringify(plan)).not.toContain(SECRET);
    }
  });

  it('an abort of the caller is thrown, not answered', async () => {
    put('cache');
    const controller = new AbortController();
    controller.abort(new Error('abgebrochen'));
    await expect(checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf(), controller.signal)).rejects.toThrow('abgebrochen');
  });

  it('a crashed VM is refused, not taken for off (B4)', async () => {
    put('cache');
    const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit({ state: 'crashed' })])), inputOf());
    expect(check.refusal).toEqual({ reason: 'crashed' });
    expect(plan).toBeNull();
  });

  it('a state whose tree lacks one of two disks is refused (no_manifest); nothing is written (A1)', async () => {
    put('cache');
    put('cache', 'vdisk2.img');
    const second = diskOf('vdisk2.img');
    const manifest = manifestOf();
    manifest.disks.push({ target: 'hdd', path: second, format: 'raw', chain: [{ path: second, format: 'raw', sizeBytes: 1000, allocatedBytes: 600, virtualBytes: null }] });
    inState(manifest, domainXml(vmName, U1, [{ target: 'hdc', source: diskOf() }, { target: 'hdd', source: second }]));
    const input = inputOf({ statePaths: [diskOf(), second, metaFolder()] });
    // Both in the tree: fine, one listing for the one folder of the disk files.
    expect((await checkVmWhole(depsOf(fakeOf([vmInit()])), input)).check.refusal).toBeNull();
    expect(listCalls).toEqual([`ls ${STATE} ${treePathOf(path.dirname(diskOf()))}`]);

    notInTree.add(second);
    const fake = fakeOf([vmInit()]);
    const before = treeOfDisk(tmp);
    const { check, plan } = await checkVmWhole(depsOf(fake), input);
    expect(check.refusal).toEqual({ reason: 'no_manifest' });
    expect(plan).toBeNull();
    expect(treeOfDisk(tmp)).toEqual(before);
    expect(fake.calls).toEqual([]);
  });

  it('a listing of the tree that fails refuses the state', async () => {
    put('cache');
    const deps = depsOf(fakeOf([vmInit()]));
    deps.restic = { dump: dumpStandIn, listDir: async () => Promise.reject(new Error('restic ls: failed')) };
    expect((await checkVmWhole(deps, inputOf())).check.refusal).toEqual({ reason: 'no_manifest' });
  });

  it('a small file or the TPM folder of the state outside the places of libvirt: place (A11); one in each root is fine', async () => {
    put('cache');
    const nvram = manifestOf().smallFiles[0]!;
    inState(manifestOf({ smallFiles: [{ ...nvram, serverPath: '/etc/shadow' }] }));
    const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf());
    expect(check.refusal).toEqual({ reason: 'place', path: '/etc/shadow' });
    expect(plan).toBeNull();
    for (const bad of ['/etc/libvirt', '/var/lib/libvirtx/swtpm', '/opt/swtpm']) {
      inState(manifestOf({ tpm: { version: '2.0', dir: bad, source: null } }));
      expect((await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf())).check.refusal).toEqual({ reason: 'place', path: bad });
    }
    // A way up is refused as well (the manifest's own reader already takes it for no manifest).
    inState(manifestOf({ tpm: { version: '2.0', dir: '/etc/libvirt/../shadow', source: null } }));
    expect((await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf())).check.refusal).not.toBeNull();

    inState(manifestOf({
      smallFiles: [nvram, { kind: 'tpm', serverPath: `/var/lib/libvirt/swtpm/${U1}/tpm2/tpm2-00.permall`, file: 'tpm/tpm2-00.permall', sizeBytes: 10, owner: 59, group: 0, mode: '0600' }],
      tpm: { version: '2.0', dir: `/var/lib/libvirt/swtpm/${U1}/tpm2`, source: { type: 'dir', path: `/mnt/user/system/swtpm/${U1}` } },
    }));
    expect((await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf())).check.refusal).toBeNull();
  });

  it('a file seen over /mnt/user on no drive: place (A10)', async () => {
    put('user');
    expect((await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf())).check.refusal).toEqual({ reason: 'place', path: diskOf() });
  });

  it('nothing to delete on a drive and room only without the 1 GiB: beside, not delete_first (B8)', async () => {
    // The file is missing today; its folder is on disk1 (the state names it there).
    const onDisk1 = srv(path.join(mnt, 'disk1', share, vmName, 'vdisk1.img'));
    fs.mkdirSync(path.join(mnt, 'disk1', share, vmName), { recursive: true });
    inState(manifestOf({ disks: [{ target: 'hdc', path: onDisk1, format: 'raw', chain: [{ path: onDisk1, format: 'raw', sizeBytes: 1000, allocatedBytes: 600, virtualBytes: null }] }] }),
      domainXml(vmName, U1, [{ target: 'hdc', source: onDisk1 }]));
    free.set(path.join(mnt, 'disk1'), 700);
    const { check, plan } = await checkVmWhole(depsOf(fakeOf([])), inputOf({ statePaths: [onDisk1, metaFolder()] }));
    expect(check).toMatchObject({ way: 'beside', neededBytes: 660, freeBytes: 700, refusal: null });
    expect(plan!.way).toBe('beside');
    free.set(path.join(mnt, 'disk1'), 659);
    expect((await checkVmWhole(depsOf(fakeOf([])), inputOf({ statePaths: [onDisk1, metaFolder()] }))).check.refusal)
      .toEqual({ reason: 'no_space', neededBytes: 660, freeBytes: 659 });
  });

  // B5: safeguards of the check, one test each.

  it('used_by_other by real place: another VM names the file over /mnt/user, this one over the drive', async () => {
    const real = put('disk1');
    const onDisk1 = srv(real);
    inState(manifestOf({ disks: [{ target: 'hdc', path: onDisk1, format: 'raw', chain: [{ path: onDisk1, format: 'raw', sizeBytes: 1000, allocatedBytes: 600, virtualBytes: null }] }] }),
      domainXml(vmName, U1, [{ target: 'hdc', source: onDisk1 }]));
    const other = vmInit({ uuid: U2, name: 'Home Assistant', xml: domainXml('Home Assistant', U2, [{ target: 'hdc', source: diskOf() }]) });
    const { check } = await checkVmWhole(depsOf(fakeOf([other])), inputOf({ statePaths: [onDisk1, metaFolder()] }));
    expect(check.refusal).toEqual({ reason: 'used_by_other', path: onDisk1, otherName: 'Home Assistant' });
  });

  it('a place that cannot be looked at is refused, never skipped', async () => {
    put('cache');
    const lstat = fsp.lstat.bind(fsp);
    const way = path.join(mnt, 'user', share);
    vi.spyOn(fsp, 'lstat').mockImplementation(async (p, ...rest) => {
      if (String(p) === way) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return lstat(p, ...(rest as [])) as never;
    });
    const { check, plan } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf());
    expect(check.refusal).toEqual({ reason: 'place', path: diskOf() });
    expect(plan).toBeNull();
  });

  it('a description of the state with another name than the manifest: no_manifest', async () => {
    put('cache');
    inState(manifestOf(), domainXml('Anders', U1, [{ target: 'hdc', source: diskOf() }]));
    expect((await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf())).check.refusal).toEqual({ reason: 'no_manifest' });
  });

  it('two folders of VMs in the state: no_manifest', async () => {
    put('cache');
    const { check } = await checkVmWhole(depsOf(fakeOf([vmInit()])), inputOf({ statePaths: [diskOf(), metaFolder(), metaFolder(U2)] }));
    expect(check.refusal).toEqual({ reason: 'no_manifest' });
    expect(dumpCalls).toEqual([]);
  });

  it('a manifest above the size cap of a dump: no_manifest, and the dump is not read further than the cap', async () => {
    put('cache');
    // 4 MiB in chunks of 64 KiB: the check stops reading after the cap (1 MiB), whatever the parser would say later.
    const chunk = 64 * 1024;
    let read = 0;
    async function* big(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 64; i++) {
        read += chunk;
        yield Buffer.alloc(chunk, 0x20);
      }
    }
    const deps = depsOf(fakeOf([vmInit()]));
    deps.restic = {
      ...deps.restic,
      dump: (repo, id, treePath, silence, signal) =>
        treePath === treeOf(MANIFEST_FILE) ? { stream: Readable.from(big()), done: Promise.resolve() } : dumpStandIn(repo, id, treePath),
    };
    expect((await checkVmWhole(deps, inputOf())).check.refusal).toEqual({ reason: 'no_manifest' });
    expect(read).toBeLessThanOrEqual(VM_DESCRIPTION_MAX_BYTES + 2 * chunk);
  });

  it('the free space of a missing file is that of the nearest folder there', async () => {
    // The VM's folder is gone on disk1; the drive itself has 10 bytes free. statfs of a missing folder fails, as on Linux.
    const onDisk1 = srv(path.join(mnt, 'disk1', share, 'Weg', 'vdisk1.img'));
    inState(manifestOf({ disks: [{ target: 'hdc', path: onDisk1, format: 'raw', chain: [{ path: onDisk1, format: 'raw', sizeBytes: 1000, allocatedBytes: 600, virtualBytes: null }] }] }),
      domainXml(vmName, U1, [{ target: 'hdc', source: onDisk1 }]));
    free.set(path.join(mnt, 'disk1'), 10);
    const deps = depsOf(fakeOf([]));
    const asked: string[] = [];
    const given = deps.statfs!;
    deps.statfs = async (dir) => {
      asked.push(dir);
      if (!fs.existsSync(dir)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return given(dir);
    };
    const { check } = await checkVmWhole(deps, inputOf({ statePaths: [onDisk1, metaFolder()] }));
    expect(check.refusal).toEqual({ reason: 'no_space', neededBytes: 660, freeBytes: 10 });
    expect(asked).toEqual([path.join(mnt, 'disk1')]);
  });
});
