import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VM_LIMITS, type VmLimits } from '../limits.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import { estimateSeconds, VmCatalog } from './catalog.ts';
import { FakeVm, type FakeVmInit } from './fake.ts';
import { VirshError, type VmRunState } from './types.ts';

const SECRET = 'ub-test-geheim-1';
const U1 = '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01';
const U2 = '7b2e9d14-0a6c-4f38-b5d1-2c8e4a6f3d02';
const U3 = 'c4d8e6a0-1b3f-4a79-8e5c-9d0b2f7a6e03';

let tmp: string;
let root: string;
let db: DatabaseSync;
let items: ItemStore;
let vms: VmStore;
let pairs: PairStore;
let targets: TargetStore;
let clock: number;
let logged: string[];
let release: (() => void)[];

const limits = (over: Partial<VmLimits> = {}): VmLimits => ({ ...VM_LIMITS, listWaitMs: 40, virshCallMs: 60, ...over });

/** A description as libvirt writes it, with a disk file below dataRoot and a password that must never leave. */
function xml(uuid: string, name: string, file: string, extra = ''): string {
  return `<domain type='kvm'>
  <name>${name}</name>
  <uuid>${uuid}</uuid>
  <os><type arch='x86_64' machine='pc-q35-9.2'>hvm</type></os>
  <devices>
    <disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='${file.replaceAll('\\', '/')}'/><target dev='vda' bus='virtio'/></disk>
    <graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/>
    ${extra}
  </devices>
</domain>`;
}

function disk(name: string): string {
  const file = path.join(root, 'user', 'domains', name, 'vdisk1.img');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(4096, 1));
  return file;
}

function vm(uuid: string, name: string, over: Partial<FakeVmInit> = {}): FakeVmInit {
  return { uuid, name, state: 'running', xml: xml(uuid, name, disk(name)), ...over };
}

function setup(inits: FakeVmInit[], over: { limits?: VmLimits; legacyMount?: boolean; access?: 'ok' | 'no_socket' } = {}): { fake: FakeVm; catalog: VmCatalog } {
  const fake = new FakeVm({ vms: inits, serverRoot: path.join(tmp, 'server'), access: over.access });
  const catalog = new VmCatalog({
    engine: fake, vms, items, pairs, targets, dataRoot: root, marked: () => [], limits: over.limits ?? limits(),
    legacyMount: over.legacyMount ?? false, now: () => new Date(clock), log: (line) => logged.push(line),
  });
  return { fake, catalog };
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vmcatalog-')));
  root = path.join(tmp, 'mnt');
  fs.mkdirSync(root, { recursive: true });
  db = openDatabase(path.join(tmp, 'config'));
  items = new ItemStore(db);
  const settings = new SettingsStore(db);
  vms = new VmStore(db, items, new AreaStore(db), settings);
  pairs = new PairStore(db);
  targets = new TargetStore(db);
  clock = Date.parse('2026-12-04T10:00:00.000Z');
  logged = [];
  release = [];
});
afterEach(() => {
  for (const fn of release) fn();
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('look: seen, new, intro', () => {
  it('first look marks all seen, intro until the first row', async () => {
    const { catalog } = setup([vm(U1, 'Windows 11'), vm(U2, 'Ubuntu Server')]);
    const look = await catalog.look();
    expect(vms.seenUuids().sort()).toEqual([U1, U2].sort());
    const area = catalog.area(look);
    expect(area.newNames).toEqual([]);
    expect(area.intro).toBe(true);
    expect(look.vms.map((entry) => catalog.facts(entry).isNew)).toEqual([false, false]);

    // The first row of a VM ends the introduction.
    vms.ensureItem(U1, 'Windows 11');
    const again = await catalog.look();
    expect(catalog.area(again).intro).toBe(false);
    expect(vms.introShown()).toBe(true);
  });

  it('a new VM later is new and named in newNames', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11')]);
    await catalog.look();
    const added = vm(U3, 'Home Assistant');
    // The fake has no way to add a VM: define one from a description.
    const file = path.join(tmp, 'new.xml');
    fs.writeFileSync(file, added.xml);
    await fake.define(file);
    clock += 10_000;
    const look = await catalog.look();
    expect(catalog.area(look).newNames).toEqual(['Home Assistant']);
    const entry = look.vms.find((candidate) => candidate.info.uuid === U3)!;
    expect(catalog.facts(entry).isNew).toBe(true);
    expect(catalog.facts(entry).configured).toBe(false);
  });

  it('a rename in libvirt renames the item', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11')]);
    const item = vms.ensureItem(U1, 'Windows 11');
    fake.set(U1, { name: 'Windows 12' });
    const look = await catalog.look();
    expect(look.vms[0]!.item?.name).toBe('Windows 12');
    expect(items.get(item.id)!.name).toBe('Windows 12');
    expect(items.get(item.id)!.ref).toBe(U1);
  });

  it('a row whose VM is gone is in gone', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11'), vm(U2, 'Ubuntu Server')]);
    const item = vms.ensureItem(U2, 'Ubuntu Server');
    fake.set(U2, 'gone');
    const look = await catalog.look();
    expect(look.vms.map((entry) => entry.info.uuid)).toEqual([U1]);
    expect(look.gone.map((row) => row.id)).toEqual([item.id]);
    const facts = catalog.facts({ gone: look.gone[0]! });
    expect(facts).toMatchObject({ uuid: U2, state: 'gone', configured: true, isNew: false, disks: [], estimateSeconds: {} });
  });

  it('legacyMount passed through', async () => {
    const on = setup([vm(U1, 'Windows 11')], { legacyMount: true });
    expect(on.catalog.area(await on.catalog.look()).legacyMount).toBe(true);
    const off = setup([vm(U1, 'Windows 11')], { legacyMount: false });
    expect(off.catalog.area(await off.catalog.look()).legacyMount).toBe(false);
  });
});

describe('facts', () => {
  it('state mapping: running/idle/blocked → running, shut off → off, paused, pmsuspended → suspended, in shutdown → shutting_down, crashed, no state → unknown', async () => {
    const states: [VmRunState, string][] = [
      ['running', 'running'], ['idle', 'running'], ['blocked', 'running'], ['shut off', 'off'], ['paused', 'paused'],
      ['pmsuspended', 'suspended'], ['in shutdown', 'shutting_down'], ['crashed', 'crashed'], ['no state', 'unknown'],
    ];
    const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const { catalog } = setup(states.map(([state], n) => vm(uuid(n), `VM ${n}`, { state })));
    const look = await catalog.look();
    expect(look.vms.map((entry) => entry.info.uuid).sort()).toEqual(states.map((_, n) => uuid(n)));
    for (const [n, [, wanted]] of states.entries()) {
      const entry = look.vms.find((candidate) => candidate.info.uuid === uuid(n))!;
      expect(catalog.facts(entry).state).toBe(wanted);
    }
  });

  it('a transient VM has persistent false', async () => {
    const { catalog } = setup([vm(U1, 'Windows 11', { persistent: false }), vm(U2, 'Ubuntu Server')]);
    const look = await catalog.look();
    const byUuid = (uuid: string) => catalog.facts(look.vms.find((entry) => entry.info.uuid === uuid)!);
    expect(byUuid(U1).persistent).toBe(false);
    expect(byUuid(U2).persistent).toBe(true);
  });

  it('shows disks, size, notes, snapshots and the settings of the row', async () => {
    const { catalog } = setup([vm(U1, 'Windows 11', {
      managedSave: true, snapshots: { eins: '<domainsnapshot/>' },
      xml: xml(U1, 'Windows 11', disk('Windows 11'), "<disk type='file' device='cdrom'><source file='/mnt/user/isos/x.iso'/><target dev='sda' bus='sata'/></disk>"),
    })]);
    const item = vms.ensureItem(U1, 'Windows 11');
    vms.setShutdownWait(item.id, 120);
    vms.setForceOff(item.id, true);
    const facts = catalog.facts((await catalog.look()).vms[0]!);
    expect(facts).toMatchObject({
      uuid: U1, state: 'running', persistent: true, managedSave: true, configured: true, shutdownWaitSeconds: 120, forceOff: true,
      nvram: false, tpm: false, snapshots: 1, startFailedAt: null, restoreIncompleteAt: null,
    });
    expect(facts.disks).toHaveLength(1);
    expect(facts.disks[0]).toMatchObject({ target: 'vda', format: 'raw', status: 'readable', chain: [expect.any(String)] });
    expect(facts.notSaved).toEqual([{ kind: 'iso', label: '/mnt/user/isos/x.iso' }]);
    expect(Object.keys(facts.disks[0]!).sort()).toEqual(['allocatedBytes', 'chain', 'format', 'path', 'status', 'target', 'virtualBytes']);
  });

  it('no secret in facts', async () => {
    const { catalog } = setup([vm(U1, 'Windows 11')]);
    vms.ensureItem(U1, 'Windows 11');
    const look = await catalog.look();
    const told = JSON.stringify({ facts: look.vms.map((entry) => catalog.facts(entry)), area: catalog.area(look), logged });
    expect(told).not.toContain(SECRET);
    // The plan itself was read without passwords, too.
    expect(JSON.stringify(look.vms[0]!.plan?.facts.secrets)).not.toContain(SECRET);
  });

  it('describe is never called with secure', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11')]);
    const spy = vi.spyOn(fake, 'describe');
    await catalog.look();
    await catalog.fresh(U1);
    expect(spy).toHaveBeenCalled();
    for (const call of spy.mock.calls) expect(call[1]).toEqual({ secure: false });
  });

  it('start_failed_at cleared when seen running', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11', { state: 'shut off' })]);
    const item = vms.ensureItem(U1, 'Windows 11');
    vms.markStartFailed(item.id, '2026-12-04T09:00:00.000Z');
    await catalog.look();
    expect(vms.settings(item.id).startFailedAt).toBe('2026-12-04T09:00:00.000Z');
    fake.set(U1, { state: 'running' });
    clock += 10_000;
    await catalog.look();
    expect(vms.settings(item.id).startFailedAt).toBeNull();
  });
});

describe('cache and waiting', () => {
  it('list cached for 5 s, description for 60 s', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11')], { limits: limits({ listCacheMs: 5_000, descriptionCacheMs: 60_000 }) });
    const list = vi.spyOn(fake, 'list');
    const info = vi.spyOn(fake, 'info');
    const describeSpy = vi.spyOn(fake, 'describe');
    await catalog.look();
    clock += 4_000;
    await catalog.look();
    expect([list.mock.calls.length, info.mock.calls.length, describeSpy.mock.calls.length]).toEqual([1, 1, 1]);
    clock += 2_000; // 6 s: the list is old, the description is not
    await catalog.look();
    expect([list.mock.calls.length, info.mock.calls.length, describeSpy.mock.calls.length]).toEqual([2, 2, 1]);
    clock += 60_000;
    await catalog.look();
    expect([list.mock.calls.length, describeSpy.mock.calls.length]).toEqual([3, 2]);
    expect(fake.calls).toEqual([]); // reads change nothing
  });

  it('libvirt slower than 3 s: stored rows with unknown', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11'), vm(U2, 'Ubuntu Server')]);
    const item = vms.ensureItem(U1, 'Windows 11');
    fake.hangNext('list');
    const look = await catalog.look();
    expect(look.access).toBe('unreachable');
    expect(look.gone).toEqual([]);
    expect(look.vms).toHaveLength(1);
    expect(look.vms[0]!.item?.id).toBe(item.id);
    const facts = catalog.facts(look.vms[0]!);
    expect(facts).toMatchObject({ uuid: U1, state: 'unknown', configured: true, isNew: false });
    expect(catalog.area(look).access).toBe('unreachable');
  });

  it('shows the access libvirt names, with the stored rows', async () => {
    const { catalog } = setup([vm(U1, 'Windows 11')], { access: 'no_socket' });
    vms.ensureItem(U1, 'Windows 11');
    const look = await catalog.look();
    expect(look.access).toBe('no_socket');
    expect(look.vms.map((entry) => catalog.facts(entry).state)).toEqual(['unknown']);
    expect(vms.seenUuids()).toEqual([U1]); // from ensureItem only; a look without a list marks nothing
  });

  it('a failing description leaves the VM without a plan and tells nothing of it', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11')]);
    fake.failNext('describe', 'failed', `detail ${SECRET}`);
    const look = await catalog.look();
    expect(look.vms[0]!.plan).toBeNull();
    expect(catalog.facts(look.vms[0]!).disks).toEqual([]);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('an abort of the caller rejects', async () => {
    const { catalog } = setup([vm(U1, 'Windows 11')]);
    const controller = new AbortController();
    controller.abort(new Error('weg'));
    await expect(catalog.look(controller.signal)).rejects.toThrow('weg');
  });
});

describe('fresh and present', () => {
  it('fresh reads afresh, without the cache, and follows the name', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11')]);
    const item = vms.ensureItem(U1, 'Windows 11');
    const describeSpy = vi.spyOn(fake, 'describe');
    await catalog.look();
    fake.set(U1, { name: 'Windows 12' });
    const got = await catalog.fresh(U1);
    expect(describeSpy).toHaveBeenCalledTimes(2);
    expect(got?.info.name).toBe('Windows 12');
    expect(got?.plan.disks).toHaveLength(1);
    expect(items.get(item.id)!.name).toBe('Windows 12');
  });

  it('fresh: null for a VM libvirt does not list, a throw when libvirt does not answer', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11')]);
    expect(await catalog.fresh(U2)).toBeNull();
    expect(await catalog.fresh('kein-uuid')).toBeNull();
    fake.setAccess('unreachable');
    await expect(catalog.fresh(U1)).rejects.toBeInstanceOf(VirshError);
  });

  it('present tells whether libvirt lists it, and throws when the access is not ok', async () => {
    const { fake, catalog } = setup([vm(U1, 'Windows 11')]);
    expect(await catalog.present(U1)).toBe(true);
    expect(await catalog.present(U1.toUpperCase())).toBe(true);
    expect(await catalog.present(U2)).toBe(false);
    fake.setAccess('no_access');
    await expect(catalog.present(U1)).rejects.toMatchObject({ kind: 'no_access' });
  });
});

describe('estimates', () => {
  it('estimates: 42 GB of 100 GB at home ≈ 10 min; over the internet without limit ≈ 9 h 20 min; with a state: last × 1.2', () => {
    const base = { allocatedBytes: 42e9, virtualBytes: 100e9, sizeBytes: 100e9, lastDurationSeconds: null, remote: false, uploadLimitMbit: null };
    expect(estimateSeconds(base)).toBe(600);
    // 536 s of reading and 33 600 s of upload (42 GB at 10 Mbit/s = 9 h 20 min), together rounded up to 5 minutes.
    expect(estimateSeconds({ ...base, remote: true })).toBe(34_200);
    expect(estimateSeconds({ ...base, remote: true, uploadLimitMbit: 100 })).toBe(3_900); // 536 + 3 360 = 3 896
    expect(estimateSeconds({ ...base, lastDurationSeconds: 1_000 })).toBe(1_200);
    expect(estimateSeconds({ ...base, remote: true, lastDurationSeconds: 100 })).toBe(120);
  });

  it('rounds up to 5 minutes, at least 5 minutes, and takes the size of the file when the occupied size is unknown', () => {
    const small = { allocatedBytes: 1e6, virtualBytes: 1e6, sizeBytes: 1e6, lastDurationSeconds: null, remote: false, uploadLimitMbit: null };
    expect(estimateSeconds(small)).toBe(300);
    expect(estimateSeconds({ ...small, allocatedBytes: null, virtualBytes: null, sizeBytes: 42e9 })).toBe(600);
    expect(estimateSeconds({ ...small, allocatedBytes: 0, virtualBytes: 0, sizeBytes: 0 })).toBe(300);
  });

  it('estimates per target: in the house or over the internet, and the measured time of a state', async () => {
    const { catalog } = setup([vm(U1, 'Windows 11')]);
    const home = targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/backup', repoId: 'r1' });
    const far = targets.add({ name: 'Storage', kind: 'sftp', repoId: 'r2', uploadLimitMbit: 50 });
    const item = vms.ensureItem(U1, 'Windows 11');
    await catalog.look();
    const first = catalog.estimates(U1, [home.id, far.id, 'unknown-target']);
    expect(first).toEqual([
      { targetId: home.id, seconds: 300, remote: false, sizeBytes: 4096, uploadLimitMbit: null },
      { targetId: far.id, seconds: 300, remote: true, sizeBytes: 4096, uploadLimitMbit: 50 },
    ]);
    pairs.ensure(item.id, home.id);
    pairs.update(item.id, home.id, { lastSuccessAt: '2026-12-04T03:00:00.000Z', lastDurationSeconds: 1_000, lastResult: 'ok' });
    expect(catalog.estimates(U1, [home.id])[0]!.seconds).toBe(1_200);
    // The row shows the same, per target of the VM.
    vms.rename(item.id, 'Windows 11');
    items.update(item.id, { targetIds: [home.id, far.id] });
    const facts = catalog.facts((await catalog.look()).vms[0]!);
    expect(facts.estimateSeconds).toEqual({ [home.id]: 1_200, [far.id]: 300 });
  });
});
