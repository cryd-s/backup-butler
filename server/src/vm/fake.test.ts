import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeVm } from './fake.ts';
import type { FakeVmInit } from './fake.ts';
import { VirshError } from './types.ts';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const XML = `<domain type='kvm'>
  <name>Test</name>
  <uuid>${U1}</uuid>
  <graphics type='vnc' port='-1' passwd='ub-test-geheim-1' listen='0.0.0.0'/>
  <graphics type="spice" passwd="ub-test-geheim-1"/>
</domain>
`;
const T0 = new Date('2026-01-01T00:00:00Z');

function init(uuid: string, extra: Partial<FakeVmInit> = {}): FakeVmInit {
  return { uuid, name: `vm-${uuid.slice(0, 2)}`, state: 'running', xml: XML, ...extra };
}

describe('FakeVm', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-fakevm-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const make = (vms: FakeVmInit[], more: Partial<ConstructorParameters<typeof FakeVm>[0]> = {}): FakeVm =>
    new FakeVm({ vms, serverRoot: root, now: () => T0, ...more });

  it('shutdown goes off after shutdownAfterMs', async () => {
    const fake = make([init(U1, { shutdownAfterMs: 5000 }), init(U2)]);
    expect(await fake.shutdown(U1)).toBe('sent');
    expect(await fake.state(U1)).toBe('running');
    fake.advance(4999);
    expect(await fake.state(U1)).toBe('running');
    fake.advance(1);
    expect(await fake.state(U1)).toBe('shut off');
    expect(await fake.shutdown(U1)).toBe('not_running');
    expect(await fake.shutdown(U2)).toBe('sent');
    expect(await fake.state(U2)).toBe('shut off');
    expect(fake.calls).toEqual([`shutdown ${U1}`, `shutdown ${U1}`, `shutdown ${U2}`]);
  });

  it('never ignores shutdown, destroy turns it off', async () => {
    const fake = make([init(U1, { shutdownAfterMs: 'never' })]);
    expect(await fake.shutdown(U1)).toBe('sent');
    fake.advance(10 ** 9);
    expect(await fake.state(U1)).toBe('running');
    expect(await fake.destroy(U1)).toBe('done');
    expect(await fake.state(U1)).toBe('shut off');
    expect(await fake.destroy(U1)).toBe('not_running');
  });

  it('start fails as often as asked', async () => {
    const fake = make([init(U1, { state: 'shut off', startFails: 2, managedSave: true })]);
    await expect(fake.start(U1)).rejects.toMatchObject({ kind: 'failed' });
    await expect(fake.start(U1)).rejects.toBeInstanceOf(VirshError);
    expect(await fake.start(U1)).toBe('started');
    expect(await fake.start(U1)).toBe('already_running');
    expect(fake.vm(U1).managedSave).toBe(false);
  });

  it('describe without secure drops passwd', async () => {
    const fake = make([init(U1)]);
    const plain = await fake.describe(U1, { secure: false });
    expect(plain).not.toContain('passwd');
    expect(plain).not.toContain('ub-test-geheim-1');
    expect(plain).toContain("<graphics type='vnc' port='-1' listen='0.0.0.0'/>");
    expect(await fake.describe(U1, { secure: true })).toBe(XML);
  });

  it('shutdown and destroy throw without a crash-list entry when requireListed is set', async () => {
    const listed = new Set<string>();
    const fake = make([init(U1)], { requireListed: { has: (_kind, id) => listed.has(id) } });
    await expect(fake.shutdown(U1)).rejects.toThrow('not on the crash list');
    await expect(fake.destroy(U1)).rejects.toThrow('not on the crash list');
    expect(fake.calls).toEqual([]);
    listed.add(U1);
    expect(await fake.shutdown(U1)).toBe('sent');
    expect(await fake.destroy(U1)).toBe('not_running');
    await expect(fake.start(U1)).resolves.toBe('started');
  });

  it('failNext and hangNext', async () => {
    const fake = make([init(U1)]);
    fake.failNext('state', 'timeout', 'slow');
    await expect(fake.state(U1)).rejects.toMatchObject({ op: 'state', kind: 'timeout', detail: 'slow' });
    expect(await fake.state(U1)).toBe('running');
    fake.hangNext('start');
    const controller = new AbortController();
    const pending = fake.start(U1, controller.signal);
    let settled = false;
    pending.catch(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
    expect(await fake.start(U1)).toBe('already_running');
  });

  it('answers with the access error when libvirt is not reachable, and with not_found for unknown VMs', async () => {
    const fake = make([init(U1)], { access: 'no_socket' });
    expect(await fake.access()).toBe('no_socket');
    await expect(fake.list()).rejects.toMatchObject({ kind: 'no_socket' });
    fake.setAccess('ok');
    expect(await fake.list()).toEqual([U1]);
    fake.set(U1, 'gone');
    await expect(fake.info(U1)).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('set changes a VM; define reads a description file', async () => {
    const fake = make([init(U1)]);
    fake.set(U1, { state: 'paused', autostart: true });
    expect(await fake.info(U1)).toMatchObject({ state: 'paused', autostart: true, persistent: true });
    const file = path.join(root, 'new.xml');
    fs.writeFileSync(file, `<domain><name>Neu</name><uuid>${U2}</uuid></domain>`);
    await fake.define(file);
    expect(await fake.info(U2)).toMatchObject({ name: 'Neu', state: 'shut off' });
    expect(fake.calls).toEqual(['define']);
    await fake.setAutostart(U2, true);
    await fake.removeManagedSave(U2);
    expect(fake.vm(U2).autostart).toBe(true);
  });

  it('pools map paths below serverRoot; create on a missing dir fails; defineBuild makes the dirs', async () => {
    const fake = make([]);
    await expect(fake.poolCreate('/etc/libvirt/qemu/nvram')).rejects.toMatchObject({ kind: 'failed' });
    expect(fake.pools()).toEqual([]);
    const built = await fake.poolDefineBuild('/etc/libvirt/qemu/swtpm/x/tpm2');
    expect(fs.statSync(path.join(root, 'etc', 'libvirt', 'qemu', 'swtpm', 'x', 'tpm2')).isDirectory()).toBe(true);
    expect(built.name).toMatch(/^ub-[0-9a-f]{8}$/);
    const second = await fake.poolCreate('/etc/libvirt/qemu/swtpm/x/tpm2');
    expect(fake.pools().sort()).toEqual([built.name, second.name].sort());
    await fake.poolRemove(built, { undefine: true });
    await fake.poolRemove(second, { undefine: false });
    expect(fake.pools()).toEqual([]);
    await expect(fake.poolRemove(second, { undefine: false })).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('vol-create, upload, download, delete round trip', async () => {
    fs.mkdirSync(path.join(root, 'etc', 'nv', 'sub'), { recursive: true });
    const fake = make([]);
    const pool = await fake.poolCreate('/etc/nv');
    await fake.volCreate(pool, { name: 'a.fd', sizeBytes: 10, owner: 99, group: 100, mode: '0644' });
    await expect(fake.volCreate(pool, { name: 'a.fd', sizeBytes: 10, owner: null, group: null, mode: null })).rejects.toMatchObject({ kind: 'failed' });
    expect(await fake.volInfo(pool, 'a.fd')).toEqual({ name: 'a.fd', type: 'file', sizeBytes: 0, owner: 99, group: 100, mode: '0644' });
    const from = path.join(root, 'in.bin');
    fs.writeFileSync(from, 'UB-INHALT');
    await fake.volUpload(pool, 'a.fd', from);
    const to = path.join(root, 'out.bin');
    await fake.volDownload(pool, 'a.fd', to);
    expect(fs.readFileSync(to, 'utf8')).toBe('UB-INHALT');
    expect((await fake.volList(pool)).map((v) => [v.name, v.type])).toEqual([['a.fd', 'file'], ['sub', 'dir']]);
    await fake.volDelete(pool, 'a.fd');
    await expect(fake.volDownload(pool, 'a.fd', to)).rejects.toMatchObject({ kind: 'not_found' });
    await expect(fake.volInfo(pool, '../x')).rejects.toBeInstanceOf(VirshError);
    expect(fake.calls).toEqual([
      `pool-create /etc/nv`, `vol-create ${pool.name} a.fd`, `vol-create ${pool.name} a.fd`, `vol-info ${pool.name} a.fd`,
      `vol-upload ${pool.name} a.fd`, `vol-download ${pool.name} a.fd`, `vol-list ${pool.name}`, `vol-delete ${pool.name} a.fd`,
      `vol-download ${pool.name} a.fd`, `vol-info ${pool.name} ../x`,
    ]);
  });

  it('removeLeftoverPools removes only ub-<8 hex>', async () => {
    fs.mkdirSync(path.join(root, 'd'), { recursive: true });
    const fake = make([]);
    fake.addPool('ub-0a1b2c3d', '/d');
    fake.addPool('ub-0a1b2c3', '/d');
    fake.addPool('ub-0a1b2c3dd', '/d');
    fake.addPool('meine-platte', '/d');
    expect(await fake.removeLeftoverPools()).toBe(1);
    expect(fake.pools().sort()).toEqual(['meine-platte', 'ub-0a1b2c3', 'ub-0a1b2c3dd']);
  });

  it('with scratchRoot, define, vol-download and vol-upload refuse a local file outside it', async () => {
    fs.mkdirSync(path.join(root, 'etc', 'nv'), { recursive: true });
    fs.mkdirSync(path.join(root, 'meta'));
    fs.mkdirSync(path.join(root, 'elsewhere'));
    const fake = make([], { scratchRoot: path.join(root, 'meta') });
    const pool = await fake.poolCreate('/etc/nv');
    await fake.volCreate(pool, { name: 'a.fd', sizeBytes: 2, owner: null, group: null, mode: null });
    const inside = path.join(root, 'meta', 'a.fd');
    const outside = path.join(root, 'elsewhere', 'a.fd');
    fs.writeFileSync(inside, 'ok');
    fs.writeFileSync(outside, 'no');
    await expect(fake.volUpload(pool, 'a.fd', outside)).rejects.toMatchObject({ op: 'vol-upload', kind: 'failed' });
    await expect(fake.volUpload(pool, 'a.fd', path.join(root, 'meta', '..', 'elsewhere', 'a.fd'))).rejects.toMatchObject({ kind: 'failed' });
    await fake.volUpload(pool, 'a.fd', inside);
    await expect(fake.volDownload(pool, 'a.fd', path.join(root, 'elsewhere', 'b.fd'))).rejects.toMatchObject({ op: 'vol-download', kind: 'failed' });
    expect(fs.existsSync(path.join(root, 'elsewhere', 'b.fd'))).toBe(false);
    await fake.volDownload(pool, 'a.fd', path.join(root, 'meta', 'b.fd'));
    fs.writeFileSync(outside, `<domain><name>X</name><uuid>${U1}</uuid></domain>`);
    await expect(fake.define(outside)).rejects.toMatchObject({ op: 'define', kind: 'failed' });
    expect(await fake.list()).toEqual([]);
    // Without scratchRoot nothing changes.
    await make([]).define(outside);
  });
});
