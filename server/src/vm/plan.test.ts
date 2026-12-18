import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SKIP_MARKER } from '../fs/paths.ts';
import { planDiffers, planVm, type PlanDeps, type VmPlan } from './plan.ts';
import { qcow2Header } from './qcow2.test-helper.ts';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'qcow2');
const UUID = '7d3e9a1c-2b4f-4c6d-8e0a-1b2c3d4e5f60';
const SECRET = 'ub-test-geheim-1';

/** Paths in a description are written with `/`, as libvirt writes them (chainOf joins relative names with posix). */
const slash = (p: string): string => p.replaceAll('\\', '/');

function disk(options: { source?: string | null; format?: string | null; type?: string; device?: string; target?: string; readonly?: boolean }): string {
  const type = options.type ?? 'file';
  const device = options.device ?? 'disk';
  const driver = options.format === null ? '' : `<driver name='qemu' type='${options.format ?? 'raw'}'/>`;
  const attr = type === 'block' ? 'dev' : 'file';
  const source =
    options.source === null || options.source === undefined
      ? ''
      : type === 'network'
        ? `<source protocol='nbd' name='${options.source}'><host name='192.168.1.20' port='10809'/></source>`
        : type === 'volume'
          ? `<source pool='default' volume='${options.source}'/>`
          : `<source ${attr}='${options.source}'/>`;
  return `<disk type='${type}' device='${device}'>${driver}${source}<target dev='${options.target ?? 'hdc'}' bus='virtio'/>${options.readonly ? '<readonly/>' : ''}</disk>`;
}

function description(disks: string, extra = ''): string {
  return `<?xml version='1.0' encoding='UTF-8'?>
<domain type='kvm'>
  <name>Test VM</name>
  <uuid>${UUID}</uuid>
  <os><type arch='x86_64' machine='pc-q35-7.2'>hvm</type></os>
  <devices>
    ${disks}
    <graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/>
    ${extra}
  </devices>
</domain>`;
}

describe('planVm', () => {
  let tmp: string;
  let root: string;
  let domains: string;
  let marked: string[];

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vmplan-')));
    root = path.join(tmp, 'mnt');
    domains = path.join(root, 'user', 'domains');
    fs.mkdirSync(path.join(domains, 'Test VM'), { recursive: true });
    marked = [];
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const deps = (more: Partial<PlanDeps> = {}): PlanDeps => ({ dataRoot: root, marked: () => marked, ...more });
  /** A file below domains, with `/` as libvirt writes it. */
  const at = (...parts: string[]): string => slash(path.join(domains, ...parts));
  const put = (where: string, bytes: Uint8Array | string): string => {
    fs.mkdirSync(path.dirname(where), { recursive: true });
    fs.writeFileSync(where, bytes);
    return where;
  };
  const copy = (fixture: string, where: string): string => put(where, fs.readFileSync(path.join(FIXTURES, fixture)));

  /** Nothing of the description's password in what the plan tells others. */
  const noSecret = (plan: VmPlan): void => {
    const told = JSON.stringify({ disks: plan.disks, notSaved: plan.notSaved, files: plan.files, problems: plan.problems });
    expect(told).not.toContain(SECRET);
  };

  // Design 2, the table „Platten nach Art“, one row after the other.

  it('readable raw', async () => {
    const file = put(at('Test VM', 'vdisk1.img'), 'x'.repeat(4096));
    const plan = await planVm(deps(), description(disk({ source: file, readonly: true })), UUID);
    expect(plan.problems).toEqual([]);
    expect(plan.name).toBe('Test VM');
    expect(plan.uuid).toBe(UUID);
    expect(plan.disks).toHaveLength(1);
    const [d] = plan.disks;
    expect(d).toMatchObject({ target: 'hdc', path: file, format: 'raw', chain: [file], status: 'readable', reason: null, virtualBytes: 4096 });
    expect(d!.files).toEqual([expect.objectContaining({ path: file, format: 'raw', sizeBytes: 4096, virtualBytes: 4096 })]);
    expect(plan.files.map((f) => f.path)).toEqual([file]);
    expect(plan.chainLinks).toBe(0);
    expect(plan.notSaved).toEqual([]);
    noSecret(plan);
  });

  it('readable qcow2 with chain', async () => {
    const top = copy('over-rel.qcow2', at('Test VM', 'over-rel.qcow2'));
    const base = copy('base.raw', at('Test VM', 'base.raw'));
    const plan = await planVm(deps(), description(disk({ source: top, format: 'qcow2' })), UUID);
    expect(plan.problems).toEqual([]);
    const [d] = plan.disks;
    expect(d).toMatchObject({ format: 'qcow2', status: 'readable', reason: null, chain: [top, base], virtualBytes: 65_536 });
    expect(d!.files).toEqual([
      expect.objectContaining({ path: top, format: 'qcow2', sizeBytes: 12_800, virtualBytes: 65_536 }),
      expect.objectContaining({ path: base, format: 'raw', sizeBytes: 65_536, virtualBytes: 65_536 }),
    ]);
    expect(plan.files.map((f) => f.path)).toEqual([top, base]);
    expect(plan.chainLinks).toBe(1);
    expect(plan.virtualBytes).toBe(65_536);
  });

  it('a qcow2 base without a format extension and two disks on the same base: the base once in files', async () => {
    const base = copy('base.qcow2', at('Test VM', 'base.qcow2'));
    const one = put(at('Test VM', 'one.qcow2'), qcow2Header({ backing: 'base.qcow2', virtualBytes: 1_048_576 }));
    const two = put(at('Test VM', 'two.qcow2'), qcow2Header({ backing: 'base.qcow2', backingFormat: 'qcow2', virtualBytes: 1_048_576 }));
    const xml = description(disk({ source: one, format: 'qcow2', target: 'hdc' }) + disk({ source: two, format: 'qcow2', target: 'hdd' }));
    const plan = await planVm(deps(), xml, UUID);
    expect(plan.problems).toEqual([]);
    expect(plan.disks.map((d) => d.chain)).toEqual([[one, base], [two, base]]);
    expect(plan.files.map((f) => f.path)).toEqual([one, base, two]);
    expect(plan.chainLinks).toBe(2);
    expect(plan.virtualBytes).toBe(2 * 1_048_576);
  });

  it('cdrom is iso', async () => {
    const iso = put(slash(path.join(root, 'user', 'isos', 'Setup.iso')), 'iso');
    const plan = await planVm(deps(), description(disk({ source: iso, device: 'cdrom', target: 'hda', readonly: true }) + disk({ device: 'cdrom', target: 'hdb' })), UUID);
    expect(plan.disks).toEqual([]);
    expect(plan.notSaved).toEqual([{ kind: 'iso', label: iso, path: iso }]);
    expect(plan.problems).toEqual([]);
  });

  it('floppy is iso', async () => {
    const plan = await planVm(deps(), description(disk({ source: '/mnt/user/isos/boot.img', device: 'floppy', target: 'fda' })), UUID);
    expect(plan.notSaved).toEqual([{ kind: 'iso', label: '/mnt/user/isos/boot.img', path: '/mnt/user/isos/boot.img' }]);
    expect(plan.disks).toEqual([]);
  });

  it('block is passthrough', async () => {
    const plan = await planVm(deps(), description(disk({ type: 'block', source: '/dev/disk/by-id/nvme-Beispiel_SSD_1TB' })), UUID);
    expect(plan.notSaved).toEqual([{ kind: 'passthrough', label: '/dev/disk/by-id/nvme-Beispiel_SSD_1TB', path: '/dev/disk/by-id/nvme-Beispiel_SSD_1TB' }]);
    expect(plan.disks).toEqual([]);
    expect(plan.problems).toEqual([]);
  });

  it('lun is passthrough', async () => {
    const plan = await planVm(deps(), description(disk({ type: 'block', device: 'lun', source: '/dev/sdx', target: 'sda' })), UUID);
    expect(plan.notSaved).toEqual([{ kind: 'passthrough', label: '/dev/sdx', path: '/dev/sdx' }]);
    expect(plan.disks).toEqual([]);
  });

  it('network and volume are elsewhere', async () => {
    const xml = description(disk({ type: 'network', source: 'export1', target: 'vda' }) + disk({ type: 'volume', source: 'vm1.img', target: 'vdb' }));
    const plan = await planVm(deps(), xml, UUID);
    expect(plan.notSaved).toEqual([
      { kind: 'elsewhere', label: 'nbd://export1', path: 'nbd://export1' },
      { kind: 'elsewhere', label: 'default/vm1.img', path: 'default/vm1.img' },
    ]);
    expect(plan.disks).toEqual([]);
    expect(plan.problems).toEqual([]);
    expect(JSON.stringify(plan.notSaved)).not.toContain('192.168');
  });

  it('outside /mnt', async () => {
    const plan = await planVm(deps(), description(disk({ source: '/var/lib/libvirt/images/vdisk1.img' })), UUID);
    expect(plan.disks[0]).toMatchObject({ status: 'outside', reason: 'outside', files: [], path: '/var/lib/libvirt/images/vdisk1.img' });
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: '/var/lib/libvirt/images/vdisk1.img', reason: 'outside' }]);
    expect(plan.files).toEqual([]);
  });

  it('missing', async () => {
    const file = at('Test VM', 'gibtsnicht.img');
    const plan = await planVm(deps(), description(disk({ source: file })), UUID);
    expect(plan.disks[0]).toMatchObject({ status: 'missing', reason: 'missing', files: [] });
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: file, reason: 'missing' }]);
  });

  it('a disk without a source is missing, named by its target', async () => {
    const plan = await planVm(deps(), description(disk({ source: null, target: 'vdb' })), UUID);
    expect(plan.disks[0]).toMatchObject({ target: 'vdb', path: '', chain: [], status: 'missing', reason: 'missing' });
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: 'vdb', reason: 'missing' }]);
  });

  it('link on the way', async () => {
    const real = path.join(tmp, 'woanders');
    put(path.join(real, 'vdisk1.img'), 'x');
    fs.symlinkSync(real, path.join(domains, 'Verweis'), process.platform === 'win32' ? 'junction' : 'dir');
    const file = at('Verweis', 'vdisk1.img');
    const plan = await planVm(deps(), description(disk({ source: file })), UUID);
    expect(plan.disks[0]).toMatchObject({ status: 'link', reason: 'link' });
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: file, reason: 'link' }]);
  });

  it('marked (inside a target)', async () => {
    const target = path.join(root, 'user', 'backup');
    const file = put(slash(path.join(target, 'vdisk1.img')), 'x');
    marked = [target];
    const plan = await planVm(deps(), description(disk({ source: file })), UUID);
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: file, reason: 'marked' }]);

    marked = [];
    put(path.join(target, SKIP_MARKER), '');
    const again = await planVm(deps(), description(disk({ source: file })), UUID);
    expect(again.problems).toEqual([{ code: 'vm_file_problem', path: file, reason: 'marked' }]);
  });

  it('format vmdk is unsupported', async () => {
    const file = put(at('Test VM', 'vdisk1.vmdk'), 'x');
    const plan = await planVm(deps(), description(disk({ source: file, format: 'vmdk' })), UUID);
    expect(plan.disks[0]).toMatchObject({ format: 'other', status: 'unsupported', reason: 'unsupported', files: [] });
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: file, reason: 'unsupported' }]);
  });

  it('no driver type is unsupported', async () => {
    const file = put(at('Test VM', 'vdisk1.img'), 'x');
    const plan = await planVm(deps(), description(disk({ source: file, format: null })), UUID);
    expect(plan.disks[0]).toMatchObject({ format: 'other', status: 'unsupported' });
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: file, reason: 'unsupported' }]);
  });

  it('a directory at the disk path is unsupported', async () => {
    const dir = at('Test VM', 'vdisk1.img');
    fs.mkdirSync(dir);
    const plan = await planVm(deps(), description(disk({ source: dir })), UUID);
    expect(plan.disks[0]).toMatchObject({ status: 'unsupported', reason: 'unsupported' });
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: dir, reason: 'unsupported' }]);
  });

  it('a qcow2 disk whose file has no qcow2 head is unsupported with the reason of the chain', async () => {
    const file = put(at('Test VM', 'vdisk1.qcow2'), 'no head here');
    const plan = await planVm(deps(), description(disk({ source: file, format: 'qcow2' })), UUID);
    expect(plan.disks[0]).toMatchObject({ status: 'unsupported', reason: 'not_qcow2' });
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: file, reason: 'unsupported' }]);
  });

  it('a missing base of a chain fails the disk with its path', async () => {
    const top = copy('over-rel.qcow2', at('Test VM', 'over-rel.qcow2'));
    const plan = await planVm(deps(), description(disk({ source: top, format: 'qcow2' })), UUID);
    const base = at('Test VM', 'base.raw');
    expect(plan.disks[0]).toMatchObject({ status: 'missing', reason: 'missing', files: [] });
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: base, reason: 'missing' }]);
    expect(plan.files).toEqual([]);
    expect(plan.chainLinks).toBe(0);
  });

  it("a base outside /mnt fails the disk with the base's path", async () => {
    // The head of over-abs.qcow2 names /mnt/user/domains/Test VM/base.qcow2, which lies outside this test's dataRoot.
    const top = copy('over-abs.qcow2', at('Test VM', 'over-abs.qcow2'));
    const plan = await planVm(deps(), description(disk({ source: top, format: 'qcow2' })), UUID);
    expect(plan.disks[0]).toMatchObject({ status: 'outside', reason: 'outside' });
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: '/mnt/user/domains/Test VM/base.qcow2', reason: 'outside' }]);

    // The same with a relative name that climbs out of dataRoot.
    const climb = put(at('Test VM', 'climb.qcow2'), qcow2Header({ backing: '../../../../draussen.raw', backingFormat: 'raw' }));
    const again = await planVm(deps(), description(disk({ source: climb, format: 'qcow2' })), UUID);
    expect(again.problems).toEqual([{ code: 'vm_file_problem', path: slash(path.join(tmp, 'draussen.raw')), reason: 'outside' }]);
  });

  it('a base inside a target is marked, a loop is unsupported', async () => {
    const target = path.join(root, 'user', 'backup');
    copy('base.raw', path.join(target, 'base.raw'));
    marked = [target];
    const top = put(at('Test VM', 'top.qcow2'), qcow2Header({ backing: '../../backup/base.raw', backingFormat: 'raw' }));
    const plan = await planVm(deps(), description(disk({ source: top, format: 'qcow2' })), UUID);
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: slash(path.join(target, 'base.raw')), reason: 'marked' }]);

    const loop = put(at('Test VM', 'loop.qcow2'), qcow2Header({ backing: 'loop.qcow2', backingFormat: 'qcow2' }));
    const again = await planVm(deps(), description(disk({ source: loop, format: 'qcow2' })), UUID);
    expect(again.disks[0]).toMatchObject({ status: 'unsupported', reason: 'loop' });
    expect(again.problems).toEqual([{ code: 'vm_file_problem', path: loop, reason: 'unsupported' }]);
  });

  it('paths with spaces and umlauts', async () => {
    const top = copy('over-rel.qcow2', at('Größe Ä ö ü ß', 'über rel.qcow2'));
    const base = copy('base.raw', at('Größe Ä ö ü ß', 'base.raw'));
    const raw = put(at('Größe Ä ö ü ß', 'zweite Platte.img'), 'x');
    const xml = description(disk({ source: top, format: 'qcow2' }) + disk({ source: raw, target: 'hdd' }));
    const plan = await planVm(deps(), xml, UUID);
    expect(plan.problems).toEqual([]);
    expect(plan.files.map((f) => f.path)).toEqual([top, base, raw]);
  });

  it('hostdev becomes a note with its label', async () => {
    const hostdev = `<hostdev mode='subsystem' type='pci' managed='yes'><source><address domain='0x0000' bus='0x03' slot='0x00' function='0x0'/></source></hostdev>`;
    const plan = await planVm(deps(), description('', hostdev), UUID);
    expect(plan.notSaved).toEqual([{ kind: 'hostdev', label: 'PCI 0000:03:00.0', path: null }]);
    expect(plan.problems).toEqual([]);
  });

  it('no readable disk: no problem, files empty', async () => {
    const plan = await planVm(deps(), description(disk({ type: 'block', source: '/dev/nvme0n1' })), UUID);
    expect(plan.problems).toEqual([]);
    expect(plan.disks).toEqual([]);
    expect(plan.files).toEqual([]);
    expect(plan.chainLinks).toBe(0);
    expect(plan.allocatedBytes).toBe(0);
    expect(plan.virtualBytes).toBe(0);
  });

  it('unreadable description: one problem, nothing else read', async () => {
    const stat = vi.fn<NonNullable<PlanDeps['stat']>>();
    const readHead = vi.fn<NonNullable<PlanDeps['readHead']>>();
    const markedSpy = vi.fn(() => []);
    for (const xml of [`<domain><name>Test VM</name><uuid>${UUID}</uuid><devices><disk passwd='${SECRET}'`, '<!DOCTYPE domain><domain/>']) {
      const plan = await planVm({ dataRoot: root, marked: markedSpy, stat, readHead }, xml, UUID);
      expect(plan.problems).toEqual([{ code: 'vm_description_unreadable' }]);
      expect(plan).toMatchObject({ uuid: UUID, disks: [], notSaved: [], files: [], chainLinks: 0, allocatedBytes: null, virtualBytes: null });
      expect(JSON.stringify(plan)).not.toContain(SECRET);
    }
    // The description of another VM is unreadable as well (design 2: the UUID must be the one of dominfo).
    const other = await planVm({ dataRoot: root, marked: markedSpy, stat, readHead }, description(''), '00000000-0000-4000-8000-000000000000');
    expect(other.problems).toEqual([{ code: 'vm_description_unreadable' }]);
    expect(stat).not.toHaveBeenCalled();
    expect(readHead).not.toHaveBeenCalled();
    expect(markedSpy).not.toHaveBeenCalled();
  });

  it('allocated null when blocks are unknown; sums otherwise', async () => {
    const top = copy('over-rel.qcow2', at('Test VM', 'over-rel.qcow2'));
    const base = copy('base.raw', at('Test VM', 'base.raw'));
    const xml = description(disk({ source: top, format: 'qcow2' }));
    const sizes: Record<string, number> = { [top]: 12_800, [base]: 65_536 };

    const known = await planVm(deps({ stat: async (p) => ({ size: sizes[p]!, blocks: p === top ? 16 : 8, isFile: true }) }), xml, UUID);
    expect(known.disks[0]!.files.map((f) => f.allocatedBytes)).toEqual([16 * 512, 8 * 512]);
    expect(known.disks[0]!.allocatedBytes).toBe(24 * 512);
    expect(known.allocatedBytes).toBe(24 * 512);

    const unknown = await planVm(deps({ stat: async (p) => ({ size: sizes[p]!, blocks: p === top ? 16 : null, isFile: true }) }), xml, UUID);
    expect(unknown.disks[0]!.files.map((f) => f.allocatedBytes)).toEqual([16 * 512, null]);
    expect(unknown.disks[0]!.allocatedBytes).toBeNull();
    expect(unknown.allocatedBytes).toBeNull();
    expect(unknown.disks[0]!.files.map((f) => f.sizeBytes)).toEqual([12_800, 65_536]);

    // VP16: no blocks for a file with content on /mnt/user (shfs) is unknown, not 0.
    const zero = await planVm(deps({ stat: async (p) => ({ size: sizes[p]!, blocks: 0, isFile: true }) }), xml, UUID);
    expect(zero.allocatedBytes).toBeNull();

    // The default (fsp.stat): VP16, unknown under Windows; on Linux blocks × 512.
    const real = await planVm(deps(), xml, UUID);
    for (const f of real.files) {
      if (process.platform === 'win32') expect(f.allocatedBytes).toBeNull();
      else expect(Number.isInteger(f.allocatedBytes)).toBe(true);
    }
  });

  it('the stat and the head come from the deps, and a file the stat no longer finds is missing', async () => {
    const top = copy('over-rel.qcow2', at('Test VM', 'over-rel.qcow2'));
    copy('base.raw', at('Test VM', 'base.raw'));
    const readHead = vi.fn(async (p: string) => new Uint8Array(fs.readFileSync(p)));
    const gone = Object.assign(new Error('gone'), { code: 'ENOENT' });
    const stat = vi.fn(async () => {
      throw gone;
    });
    const plan = await planVm(deps({ readHead, stat }), description(disk({ source: top, format: 'qcow2' })), UUID);
    expect(readHead).toHaveBeenCalledWith(top);
    expect(plan.problems).toEqual([{ code: 'vm_file_problem', path: top, reason: 'missing' }]);
  });

  it('an NVRAM or a TPM source outside the places of libvirt refuses the VM, naming the place; one in each root does not', async () => {
    const file = put(at('Test VM', 'vdisk1.img'), 'x');
    const withOs = (os: string, extra = ''): string => description(disk({ source: file }), extra).replace('</os>', `${os}</os>`);
    const tpmAt = (p: string): string => `<tpm model='tpm-tis'><backend type='emulator' version='2.0'><source type='dir' path='${p}'/></backend></tpm>`;

    const shadow = await planVm(deps(), withOs('<nvram>/etc/shadow</nvram>'), UUID);
    expect(shadow.problems).toEqual([{ code: 'vm_file_problem', path: '/etc/shadow', reason: 'not_allowed' }]);
    const climbing = await planVm(deps(), withOs(`<nvram>/etc/libvirt/qemu/nvram/${UUID}_VARS-pure-efi.fd</nvram>`, tpmAt('/etc/libvirt/../shadow-tpm')), UUID);
    expect(climbing.problems).toEqual([{ code: 'vm_file_problem', path: '/etc/libvirt/../shadow-tpm', reason: 'not_allowed' }]);

    for (const [nvram, source] of [
      [`/etc/libvirt/qemu/nvram/${UUID}_VARS-pure-efi.fd`, `/var/lib/libvirt/swtpm/${UUID}`],
      [`/var/lib/libvirt/qemu/nvram/${UUID}_VARS.fd`, `/mnt/user/system/swtpm/${UUID}`],
      [`/mnt/user/system/nvram/${UUID}_VARS.fd`, `/etc/libvirt/swtpm/${UUID}`],
    ] as const) {
      expect((await planVm(deps(), withOs(`<nvram>${nvram}</nvram>`, tpmAt(source)), UUID)).problems).toEqual([]);
    }
  });

  it('an aborted signal stops the plan', async () => {
    const file = put(at('Test VM', 'vdisk1.img'), 'x');
    const controller = new AbortController();
    controller.abort(new Error('abgebrochen'));
    await expect(planVm(deps({ signal: controller.signal }), description(disk({ source: file })), UUID)).rejects.toThrow('abgebrochen');
  });

  it('planDiffers: new disk, other base, nvram path, tpm added; same plan is false', async () => {
    const top = copy('over-rel.qcow2', at('Test VM', 'over-rel.qcow2'));
    copy('base.raw', at('Test VM', 'base.raw'));
    copy('base.qcow2', at('Test VM', 'base.qcow2'));
    const raw = put(at('Test VM', 'vdisk2.img'), 'x');
    const nvram = `<nvram>/etc/libvirt/qemu/nvram/${UUID}_VARS-pure-efi.fd</nvram>`;
    const make = (disks: string, os = nvram, extra = ''): string =>
      description(disks, extra).replace('</os>', `${os}</os>`);
    const tpm = `<tpm model='tpm-tis'><backend type='emulator' version='2.0'/></tpm>`;
    const plan = (xml: string): Promise<VmPlan> => planVm(deps(), xml, UUID);

    const first = await plan(make(disk({ source: top, format: 'qcow2' })));
    expect(planDiffers(first, await plan(make(disk({ source: top, format: 'qcow2' }))))).toBe(false);

    // A new disk.
    expect(planDiffers(first, await plan(make(disk({ source: top, format: 'qcow2' }) + disk({ source: raw, target: 'hdd' }))))).toBe(true);

    // Another base: the head of the top file now names base.qcow2.
    fs.writeFileSync(top, qcow2Header({ backing: 'base.qcow2', backingFormat: 'qcow2', virtualBytes: 65_536 }));
    const rebased = await plan(make(disk({ source: top, format: 'qcow2' })));
    expect(rebased.problems).toEqual([]);
    expect(planDiffers(first, rebased)).toBe(true);
    expect(planDiffers(rebased, await plan(make(disk({ source: top, format: 'qcow2' }))))).toBe(false);

    // Another NVRAM path, and no NVRAM.
    expect(planDiffers(rebased, await plan(make(disk({ source: top, format: 'qcow2' }), nvram.replace('pure-efi', 'other'))))).toBe(true);
    expect(planDiffers(rebased, await plan(make(disk({ source: top, format: 'qcow2' }), '')))).toBe(true);

    // A TPM added, then its version and its source changed.
    const withTpm = await plan(make(disk({ source: top, format: 'qcow2' }), nvram, tpm));
    expect(planDiffers(rebased, withTpm)).toBe(true);
    expect(planDiffers(withTpm, await plan(make(disk({ source: top, format: 'qcow2' }), nvram, tpm.replace('2.0', '1.2'))))).toBe(true);
    const withSource = tpm.replace("version='2.0'/>", "version='2.0'><source type='dir' path='/var/lib/libvirt/swtpm/x'/></backend>");
    expect(planDiffers(withTpm, await plan(make(disk({ source: top, format: 'qcow2' }), nvram, withSource)))).toBe(true);

    // An unreadable description never counts as the same.
    const unreadable = await plan('<domain>');
    expect(planDiffers(withTpm, unreadable)).toBe(true);
    expect(planDiffers(unreadable, unreadable)).toBe(true);
  });
});
