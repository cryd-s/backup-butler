import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VM_DESCRIPTION_MAX_BYTES } from '../limits.ts';
import { DomainError, domainOf, scrub, type DomainDisk, type DomainFacts } from './domain.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/descriptions/${name}.xml`, import.meta.url), 'utf8');

const SECRET = 'ub-test-geheim-1';
const SECRETS_XML = ['ub-test-geheim-1', 'ub-test-geheim-2', 'ub-test-geheim-3', 'ub&geheim<5'];

const WIN_UUID = '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a';
const HA_UUID = '7a2c9e41-3b5d-4f68-9a1c-2d3e4f5a6b7c';
const UBUNTU_UUID = '2f8d6b3e-1c4a-4e7b-9d2f-3a4b5c6d7e8f';
const NVRAM_UUID = '9c3e5a7b-2d4f-4b6a-8c1e-5f6a7b8c9d0e';
const TPM_UUID = '6b4d2f8a-5e7c-4a9b-b1d3-7e8f9a0b1c2d';
const NETWORK_UUID = '3d5f7b9c-6a8e-4c0d-a2e4-9b0c1d2e3f4a';
const SECRETS_UUID = '8e6a4c2b-7f9d-4e1a-b3c5-0d1e2f3a4b5c';

function disk(target: string, device: string, type: string, format: string | null, source: string | null, readonly = false): DomainDisk {
  return { target, device, type, format, source, readonly };
}

/** The error domainOf throws; fails the test when it throws none or another. */
function rejection(xml: string, expectUuid?: string): DomainError {
  try {
    domainOf(xml, expectUuid);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    return err as DomainError;
  }
  throw new Error('domainOf accepted the description');
}

/** Replaces exactly one place of the text; fails when it is not there once. */
function changed(text: string, from: string, to: string): string {
  expect(text.split(from)).toHaveLength(2);
  return text.replace(from, () => to);
}

describe('domainOf on the fixtures', () => {
  it('windows11: raw disk, CD-ROM, NVRAM as text, TPM emulator without source, a PCI device', () => {
    const facts = domainOf(fixture('windows11'), WIN_UUID);
    expect(facts).toEqual<DomainFacts>({
      name: 'Windows 11',
      uuid: WIN_UUID,
      disks: [
        disk('hdc', 'disk', 'file', 'raw', '/mnt/user/domains/Windows 11/vdisk1.img'),
        disk('hda', 'cdrom', 'file', 'raw', '/mnt/user/isos/Win11.iso', true),
      ],
      nvram: { path: `/etc/libvirt/qemu/nvram/${WIN_UUID}_VARS-pure-efi-tpm.fd` },
      tpm: { backend: 'emulator', version: '2.0', source: null },
      hostdevs: [{ type: 'pci', label: 'PCI 0000:03:00.0' }],
      secrets: [SECRET],
      isos: ['/mnt/user/isos/Win11.iso'],
    });
  });

  it('home-assistant: qcow2, NVRAM, a USB device, declaration and comments', () => {
    const facts = domainOf(fixture('home-assistant'));
    expect(facts).toEqual<DomainFacts>({
      name: 'Home Assistant',
      uuid: HA_UUID,
      disks: [disk('hdc', 'disk', 'file', 'qcow2', '/mnt/user/domains/Home Assistant/haos.qcow2')],
      nvram: { path: `/etc/libvirt/qemu/nvram/${HA_UUID}_VARS-pure-efi.fd` },
      tpm: null,
      hostdevs: [{ type: 'usb', label: 'USB 1a2b:3c4d' }],
      secrets: [SECRET],
      isos: [],
    });
  });

  it('ubuntu: raw, ISO, a passed-through drive, no NVRAM', () => {
    const facts = domainOf(fixture('ubuntu'), UBUNTU_UUID);
    expect(facts).toEqual<DomainFacts>({
      name: 'Ubuntu Server',
      uuid: UBUNTU_UUID,
      disks: [
        disk('hdc', 'disk', 'file', 'raw', '/mnt/user/domains/Ubuntu Server/vdisk1.img'),
        disk('hda', 'cdrom', 'file', 'raw', '/mnt/user/isos/ubuntu-24.04-live-server-amd64.iso', true),
        disk('hdd', 'disk', 'block', 'raw', '/dev/disk/by-id/ata-EXAMPLE_DISK_1'),
      ],
      nvram: null,
      tpm: null,
      hostdevs: [],
      secrets: [SECRET],
      isos: ['/mnt/user/isos/ubuntu-24.04-live-server-amd64.iso'],
    });
  });

  it('nvram type file', () => {
    const facts = domainOf(fixture('nvram-file'), NVRAM_UUID);
    expect(facts.nvram).toEqual({ path: `/etc/libvirt/qemu/nvram/${NVRAM_UUID}_VARS-pure-efi.fd` });
    expect(facts.disks).toEqual([disk('vda', 'disk', 'file', 'qcow2', '/mnt/user/domains/ub-test-nvram/vdisk1.qcow2')]);
    expect(facts.tpm).toBeNull();
    expect(facts.isos).toEqual([]);
  });

  it('tpm source dir', () => {
    const facts = domainOf(fixture('tpm-source'), TPM_UUID);
    expect(facts.tpm).toEqual({ backend: 'emulator', version: '2.0', source: { type: 'dir', path: `/mnt/user/system/tpm/${TPM_UUID}` } });
    expect(facts.nvram).toEqual({ path: `/etc/libvirt/qemu/nvram/${TPM_UUID}_VARS-pure-efi-tpm.fd` });
    expect(facts.disks).toEqual([disk('hdc', 'disk', 'file', 'raw', '/mnt/user/domains/ub-test-tpm/vdisk1.img')]);
  });

  it('network-disk: protocol://name, never the host', () => {
    const facts = domainOf(fixture('network-disk'), NETWORK_UUID);
    expect(facts.disks).toEqual([
      disk('vda', 'disk', 'file', 'raw', '/mnt/user/domains/ub-test-network/vdisk1.img'),
      disk('vdb', 'disk', 'network', 'raw', 'nbd://disk1'),
    ]);
    expect(JSON.stringify(facts)).not.toContain('192.168.1.20');
    expect(facts.nvram).toBeNull();
    expect(facts.hostdevs).toEqual([]);
  });

  it('secrets collected from passwd, secret, passphrase', () => {
    const facts = domainOf(fixture('secrets'), SECRETS_UUID);
    expect([...facts.secrets].sort()).toEqual([...SECRETS_XML].sort());
    expect(facts.disks[1]).toEqual(disk('vdb', 'disk', 'network', 'raw', 'iscsi://iqn.2026-12.example:ub-test/1'));
    // Only `secrets` carries a value; nothing else of the facts does.
    const { secrets: _secrets, ...rest } = facts;
    for (const value of SECRETS_XML) expect(JSON.stringify(rest)).not.toContain(value);
  });
});

describe('domainOf on changed descriptions', () => {
  const win = fixture('windows11');
  const nvramText = `<nvram>/etc/libvirt/qemu/nvram/${WIN_UUID}_VARS-pure-efi-tpm.fd</nvram>`;

  it('nvram type block is unreadable', () => {
    const xml = changed(win, nvramText, "<nvram type='block'><source dev='/dev/sdz'/></nvram>");
    expect(domainOf(xml).nvram).toEqual({ unreadable: true });
  });

  it('nvram of another type, without a path or without source/@file is unreadable', () => {
    for (const nvram of [
      "<nvram type='network'><source protocol='iscsi' name='x'/></nvram>",
      "<nvram type='file'/>",
      "<nvram type='file'><source/></nvram>",
      "<nvram template='/usr/share/qemu/ovmf-x64/OVMF_VARS-pure-efi.fd'/>",
      '<nvram>  </nvram>',
    ]) {
      expect({ nvram, facts: domainOf(changed(win, nvramText, nvram)).nvram }).toEqual({ nvram, facts: { unreadable: true } });
    }
  });

  it('nvram text is read without the white space around it', () => {
    const xml = changed(win, nvramText, '<nvram>\n  /etc/libvirt/qemu/nvram/x.fd\n</nvram>');
    expect(domainOf(xml).nvram).toEqual({ path: '/etc/libvirt/qemu/nvram/x.fd' });
  });

  it('tpm without version is 2.0', () => {
    const xml = changed(win, " version='2.0' persistent_state='yes'", '');
    expect(domainOf(xml).tpm).toEqual({ backend: 'emulator', version: '2.0', source: null });
  });

  it('tpm 1.2, tpm source file, a passthrough tpm', () => {
    expect(domainOf(changed(win, "version='2.0'", "version='1.2'")).tpm).toEqual({ backend: 'emulator', version: '1.2', source: null });
    const withFile = changed(win, " persistent_state='yes'/>", "><source type='file' path='/mnt/user/system/tpm/state.img'/></backend>");
    expect(domainOf(withFile).tpm).toEqual({ backend: 'emulator', version: '2.0', source: { type: 'file', path: '/mnt/user/system/tpm/state.img' } });
    const passthrough = changed(win, "<backend type='emulator' version='2.0' persistent_state='yes'/>", "<backend type='passthrough'><device path='/dev/tpm0'/></backend>");
    expect(domainOf(passthrough).tpm).toEqual({ backend: 'passthrough', version: '2.0', source: null });
  });

  it('a tpm the reader does not know is unreadable', () => {
    const backend = "<backend type='emulator' version='2.0' persistent_state='yes'/>";
    for (const other of [
      "<backend type='emulator' version='3.0'/>",
      "<backend version='2.0'/>",
      "<backend type='emulator'><source type='unix' path='/run/x.sock'/></backend>",
      "<backend type='emulator'><source type='dir'/></backend>",
      "<backend type='emulator'><source path='/mnt/user/system/tpm/x'/></backend>",
    ]) {
      expect({ other, reason: rejection(changed(win, backend, other)).reason }).toEqual({ other, reason: 'unreadable' });
    }
    expect(rejection(changed(win, `<tpm model='tpm-tis'>\n      ${backend}\n    </tpm>`, "<tpm model='tpm-tis'/>")).reason).toBe('unreadable');
    const two = changed(win, '</tpm>', `</tpm>\n    <tpm model='tpm-crb'>${backend}</tpm>`);
    expect(rejection(two).reason).toBe('unreadable');
  });

  it('uuid mismatch', () => {
    const err = rejection(win, NETWORK_UUID);
    expect(err.reason).toBe('uuid_mismatch');
    expect(err.at).toBeNull();
    expect(domainOf(win, WIN_UUID).uuid).toBe(WIN_UUID);
  });

  it('a description without domain, name or a valid uuid is unreadable', () => {
    for (const xml of [
      '<network><name>x</name></network>',
      changed(win, '<name>Windows 11</name>', ''),
      changed(win, '<name>Windows 11</name>', '<name> </name>'),
      changed(win, `<uuid>${WIN_UUID}</uuid>`, ''),
      changed(win, `<uuid>${WIN_UUID}</uuid>`, `<uuid>${WIN_UUID.toUpperCase()}</uuid>`),
      changed(win, `<uuid>${WIN_UUID}</uuid>`, '<uuid>Windows 11</uuid>'),
      changed(win, "<target dev='hdc' bus='virtio'/>", ''),
    ]) {
      const err = rejection(xml);
      expect(err.reason).toBe('unreadable');
      expect(err.at).toBeNull();
      expect(err.message).toBe('Beschreibung der VM nicht lesbar');
    }
  });

  it('an XML error is unreadable with its place', () => {
    const err = rejection(changed(win, '<on_crash>', '<![CDATA[x]]><on_crash>'));
    expect(err.reason).toBe('unreadable');
    expect(err.at).toBe(win.indexOf('<on_crash>'));
    expect(err.message).toBe(`Beschreibung der VM nicht lesbar an Stelle ${err.at}`);
    // More than 1 MiB.
    const big = changed(win, '<on_crash>', `<!-- ${'x'.repeat(VM_DESCRIPTION_MAX_BYTES)} --><on_crash>`);
    expect(rejection(big).at).toBe(VM_DESCRIPTION_MAX_BYTES);
  });

  it('disks: the source by type, without source, defaults of libvirt, readonly, a lun', () => {
    const base = "<disk type='file' device='disk'>\n      <driver name='qemu' type='raw' cache='writeback'/>\n      <source file='/mnt/user/domains/Windows 11/vdisk1.img'/>";
    const cases: [string, DomainDisk][] = [
      ["<disk type='file' device='disk'>\n      <driver name='qemu' type='raw' cache='writeback'/>", disk('hdc', 'disk', 'file', 'raw', null)],
      ["<disk>\n      <driver name='qemu' type='raw'/>\n      <source file='/mnt/user/a.img'/>", disk('hdc', 'disk', 'file', 'raw', '/mnt/user/a.img')],
      ["<disk type='file' device='disk'>\n      <source file='/mnt/user/a.img'/>", disk('hdc', 'disk', 'file', null, '/mnt/user/a.img')],
      ["<disk type='file' device='disk'>\n      <driver name='qemu' type='vmdk'/>\n      <source file='/mnt/user/a.vmdk'/><readonly/>", disk('hdc', 'disk', 'file', 'vmdk', '/mnt/user/a.vmdk', true)],
      ["<disk type='block' device='lun'>\n      <driver name='qemu' type='raw'/>\n      <source dev='/dev/sdz'/>", disk('hdc', 'lun', 'block', 'raw', '/dev/sdz')],
      ["<disk type='dir' device='disk'>\n      <driver name='qemu' type='fat'/>\n      <source dir='/mnt/user/share'/>", disk('hdc', 'disk', 'dir', 'fat', '/mnt/user/share')],
      ["<disk type='volume' device='disk'>\n      <driver name='qemu' type='raw'/>\n      <source pool='default' volume='a.img'/>", disk('hdc', 'disk', 'volume', 'raw', 'default/a.img')],
      ["<disk type='network' device='disk'>\n      <driver name='qemu' type='raw'/>\n      <source name='pool/image'/>", disk('hdc', 'disk', 'network', 'raw', 'pool/image')],
      ["<disk type='file' device='disk'>\n      <driver name='qemu' type='raw'/>\n      <source file=''/>", disk('hdc', 'disk', 'file', 'raw', null)],
      ["<disk type='nvme' device='disk'>\n      <driver name='qemu' type='raw'/>\n      <source type='pci' managed='yes' namespace='1'/>", disk('hdc', 'disk', 'nvme', 'raw', null)],
    ];
    for (const [text, expected] of cases) {
      const facts = domainOf(changed(win, base, text));
      expect(facts.disks[0]).toEqual(expected);
    }
  });

  it('isos are the files of CD-ROM and floppy drives only', () => {
    const empty = changed(win, "<source file='/mnt/user/isos/Win11.iso'/>", '');
    expect(domainOf(empty).isos).toEqual([]);
    const floppy = changed(win, "device='cdrom'", "device='floppy'");
    expect(domainOf(floppy).isos).toEqual(['/mnt/user/isos/Win11.iso']);
    const drive = changed(win, "<disk type='file' device='cdrom'>\n      <driver name='qemu' type='raw'/>\n      <source file='/mnt/user/isos/Win11.iso'/>", "<disk type='block' device='cdrom'>\n      <driver name='qemu' type='raw'/>\n      <source dev='/dev/sr0'/>");
    expect(domainOf(drive).isos).toEqual([]);
  });

  it('labels of devices: PCI, USB, SCSI and others', () => {
    const pci = "<hostdev mode='subsystem' type='pci' managed='yes'>\n      <driver name='vfio'/>\n      <source>\n        <address domain='0x0000' bus='0x03' slot='0x00' function='0x0'/>\n      </source>\n      <address type='pci' domain='0x0000' bus='0x05' slot='0x00' function='0x0'/>\n    </hostdev>";
    const cases: [string, { type: string; label: string }][] = [
      ["<hostdev mode='subsystem' type='pci'><source><address domain='0x1' bus='0xA' slot='0x1F' function='0x7'/></source></hostdev>", { type: 'pci', label: 'PCI 0001:0a:1f.7' }],
      ["<hostdev mode='subsystem' type='pci'><source><address bus='0x03' slot='0x00' function='0x0'/></source></hostdev>", { type: 'pci', label: 'PCI' }],
      ["<hostdev mode='subsystem' type='pci'><source><address domain='0' bus='3' slot='0' function='0'/></source></hostdev>", { type: 'pci', label: 'PCI' }],
      ["<hostdev mode='subsystem' type='usb'><source><vendor id='0x46d'/><product id='0xC52B'/></source></hostdev>", { type: 'usb', label: 'USB 046d:c52b' }],
      ["<hostdev mode='subsystem' type='usb'><source><address bus='1' device='3'/></source></hostdev>", { type: 'usb', label: 'USB' }],
      ["<hostdev mode='subsystem' type='scsi'><source><adapter name='scsi_host0'/><address bus='0' target='0' unit='0'/></source></hostdev>", { type: 'scsi', label: 'SCSI scsi_host0' }],
      ["<hostdev mode='subsystem' type='scsi'><source protocol='iscsi' name='iqn.2026-12.example:x/1'/></hostdev>", { type: 'scsi', label: 'SCSI' }],
      ["<hostdev mode='subsystem' type='mdev' model='vfio-pci'><source><address uuid='c2177883-f1bb-47f0-914d-32a22e3a8804'/></source></hostdev>", { type: 'other', label: 'mdev' }],
      ["<hostdev mode='capabilities' type='storage'><source><block>/dev/sdf1</block></source></hostdev>", { type: 'other', label: 'storage' }],
      ['<hostdev/>', { type: 'other', label: '' }],
    ];
    for (const [text, expected] of cases) {
      expect(domainOf(changed(win, pci, text)).hostdevs).toEqual([expected]);
    }
  });
});

describe('secrets of the reader', () => {
  const xml = fixture('secrets');

  it('no value of a secret in any error of the reader', () => {
    const broken = [
      changed(xml, "passwd='ub-test-geheim-1'", "passwd='ub-test-geheim-1"),
      changed(xml, "passwd='ub-test-geheim-1'", "passwd='ub-test-geheim-1&ub-test-geheim-1;'"),
      changed(xml, "passwd='ub-test-geheim-1'", "passwd='ub-test-geheim-1' passwd='ub-test-geheim-1'"),
      changed(xml, "passwd='ub-test-geheim-1'", "passwd='<ub-test-geheim-1>'"),
      changed(xml, "passwd='ub-test-geheim-1'", "passwd=ub-test-geheim-1"),
      changed(xml, '>ub-test-geheim-2<', '><![CDATA[ub-test-geheim-2]]><'),
      changed(xml, '>ub-test-geheim-2</secret>', '>ub-test-geheim-2</ub-test-geheim-2>'),
      changed(xml, '>ub-test-geheim-2<', '>ub-test-geheim-2\u0001<'),
      changed(xml, '>ub-test-geheim-3<', '><?ub-test-geheim-3?><'),
      changed(xml, '>ub-test-geheim-3<', '>&ub-test-geheim-3;<'),
      changed(xml, '>ub-test-geheim-3<', '>&#xub-test-geheim-3;<'),
      changed(xml, '<domain', '<!DOCTYPE ub-test-geheim-1>\n<domain'),
      changed(xml, '</domain>', '</domain>ub-test-geheim-1'),
      changed(xml, '</domain>', ''),
      changed(xml, '<passphrase>', `${'<a>'.repeat(70)}<passphrase>`),
      changed(xml, '<passphrase>', `<!-- ${'x'.repeat(VM_DESCRIPTION_MAX_BYTES)} --><passphrase>`),
      changed(xml, "<domain type='kvm'>", "<ub-test-geheim-1 type='kvm'>").replace('</domain>', '</ub-test-geheim-1>'),
      changed(xml, '<name>ub-test-geheimnisse</name>', ''),
      changed(xml, `<uuid>${SECRETS_UUID}</uuid>`, '<uuid>ub-test-geheim-1</uuid>'),
      changed(xml, "<target dev='vda' bus='virtio'/>", ''),
      changed(xml, '</devices>', "<tpm><backend type='emulator' version='ub-test-geheim-1'/></tpm></devices>"),
      changed(xml, '</devices>', "<tpm><backend type='emulator'><source type='ub-test-geheim-1' path='ub-test-geheim-1'/></backend></tpm></devices>"),
    ];
    const errors = broken.map((text) => rejection(text));
    errors.push(rejection(xml, WIN_UUID));
    expect(errors.map((e) => e.reason)).toContain('uuid_mismatch');
    for (const err of errors) {
      expect(err.message).toMatch(/^Beschreibung (der VM nicht lesbar( an Stelle \d+)?|gehört zu einer anderen VM)$/);
      expect(Object.keys(err).sort()).toEqual(['at', 'name', 'reason']);
      expect(err.cause).toBeUndefined();
      for (const shown of [err.message, String(err), err.stack ?? '', JSON.stringify(err)]) {
        for (const value of SECRETS_XML) expect(shown).not.toContain(value);
        expect(shown).not.toContain('ub-test');
      }
    }
  });

  it('scrub replaces values of 4 and more', () => {
    const text = 'virsh: Fehler mit ub-test-geheim-1, abc und ub-test-geheim-12 in ub-test-geheim-1';
    expect(scrub(text, ['abc', 'ub-test-geheim-1', 'ub-test-geheim-12'])).toBe('virsh: Fehler mit ***, abc und *** in ***');
    expect(scrub('abcd und abc', ['abcd', 'abc'])).toBe('*** und abc');
    expect(scrub('nichts', [])).toBe('nichts');
    expect(scrub('leer', [''])).toBe('leer');
  });

  it('scrub also replaces a value as XML writes it', () => {
    const facts = domainOf(xml, SECRETS_UUID);
    const text = "passwd='ub&amp;geheim&lt;5' oder ub&geheim<5; ub-test-geheim-2 und ub-test-geheim-3";
    const clean = scrub(text, facts.secrets);
    expect(clean).toBe("passwd='***' oder ***; *** und ***");
    for (const value of SECRETS_XML) expect(clean).not.toContain(value);
  });

  it('scrub does not cut the text', () => {
    const long = 'x'.repeat(2000);
    expect(scrub(long, ['geheim'])).toBe(long);
  });
});
