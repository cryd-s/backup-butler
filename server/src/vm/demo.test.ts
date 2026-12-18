import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { demoRoots, prepareDemo } from '../demo/sample.ts';
import { demoVms } from './demo.ts';

const T0 = new Date('2026-01-01T00:00:00Z');

describe('demoVms', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-demovm-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const make = () => {
    const { dataRoot, serverView } = demoRoots(dir);
    prepareDemo(dir);
    return { fake: demoVms({ dataRoot, serverRoot: serverView, now: () => T0 }), dataRoot, serverView };
  };

  it('four VMs with the design\'s states', async () => {
    const { fake } = make();
    const uuids = await fake.list();
    expect(uuids).toHaveLength(4);
    const infos = await Promise.all(uuids.map((u) => fake.info(u)));
    const byName = Object.fromEntries(infos.map((i) => [i.name, i.state]));
    expect(byName).toEqual({ 'Windows 11': 'running', 'Home Assistant': 'running', 'Ubuntu Server': 'shut off', Stur: 'running' });
    for (const i of infos) expect(i.uuid).toMatch(/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  });

  it('descriptions name the files of the design', async () => {
    const { fake, dataRoot } = make();
    const find = async (name: string): Promise<string> => {
      for (const u of await fake.list()) if ((await fake.info(u)).name === name) return fake.describe(u, { secure: true });
      throw new Error('missing');
    };
    const win = await find('Windows 11');
    // On a drive way, as many Unraid set-ups name them: the demo has no shfs that would show them below user.
    expect(win).toContain(path.join(dataRoot, 'cache', 'domains', 'Windows 11', 'vdisk1.img'));
    expect(win).not.toContain(path.join(dataRoot, 'user', 'domains'));
    expect(win).toContain("<target dev='hdc'");
    expect(win).toContain('_VARS-pure-efi-tpm.fd');
    expect(win).toContain("version='2.0'");
    const ha = await find('Home Assistant');
    expect(ha).toContain('haos.qcow2');
    expect(ha).toContain("type='qcow2'");
    const ubuntu = await find('Ubuntu Server');
    expect(ubuntu).toContain('/mnt/user/isos/ubuntu.iso');
    expect(ubuntu).toContain('/dev/disk/by-id/ata-EXAMPLE_DISK_1');
  });

  it('Stur ignores shutdown', async () => {
    const { fake } = make();
    const stur = (await fake.list()).find((u) => fake.vm(u).name === 'Stur')!;
    const windows = (await fake.list()).find((u) => fake.vm(u).name === 'Windows 11')!;
    await fake.shutdown(stur);
    await fake.shutdown(windows);
    fake.advance(1499);
    expect(await fake.state(windows)).toBe('running');
    fake.advance(10 ** 7);
    expect(await fake.state(windows)).toBe('shut off');
    expect(await fake.state(stur)).toBe('running');
    expect(await fake.destroy(stur)).toBe('done');
  });

  it('prepareDemo makes disks and the server view; the Windows 11 password is only in its xml', async () => {
    const { fake, dataRoot, serverView } = make();
    const disks = path.join(dataRoot, 'cache', 'domains', 'Windows 11');
    expect(fs.statSync(path.join(disks, 'vdisk1.img')).size).toBe(64 * 1024);
    const nvram = path.join(serverView, 'etc', 'libvirt', 'qemu', 'nvram');
    expect(fs.readdirSync(nvram).some((f) => f.endsWith('_VARS-pure-efi-tpm.fd'))).toBe(true);
    const pool = await fake.poolCreate('/etc/libvirt/qemu/nvram');
    expect((await fake.volList(pool)).length).toBeGreaterThan(0);
    await fake.poolRemove(pool, { undefine: false });
    let withPassword = 0;
    for (const u of await fake.list()) {
      const secure = await fake.describe(u, { secure: true });
      const plain = await fake.describe(u, { secure: false });
      expect(plain).not.toContain('demo-geheim-vnc');
      if (secure.includes('demo-geheim-vnc')) withPassword += 1;
      expect(secure.includes('demo-geheim-vnc')).toBe(fake.vm(u).name === 'Windows 11');
    }
    expect(withPassword).toBe(1);
    for (const file of fs.readdirSync(disks)) {
      expect(fs.readFileSync(path.join(disks, file)).includes('demo-geheim-vnc')).toBe(false);
    }
  });
});
