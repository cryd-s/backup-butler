import { describe, expect, it } from 'vitest';
import { VM_DESCRIPTION_MAX_BYTES } from '../limits.ts';
import { ManifestError, MANIFEST_FILE, parseManifest, serializeManifest, type VmManifest } from './manifest.ts';

const UUID = '3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f';

function sample(): VmManifest {
  return {
    version: 1,
    app: '1.3.0',
    createdAt: '2026-12-04T10:00:00.000Z',
    name: 'Windows 11',
    uuid: UUID,
    autostart: true,
    wasRunning: true,
    disks: [
      {
        target: 'hdc',
        path: '/mnt/user/domains/Windows 11/vdisk1.img',
        format: 'raw',
        chain: [{ path: '/mnt/user/domains/Windows 11/vdisk1.img', format: 'raw', sizeBytes: 1000, allocatedBytes: 500, virtualBytes: null }],
      },
      {
        target: 'vda',
        path: '/mnt/user/domains/Windows 11/top.qcow2',
        format: 'qcow2',
        chain: [
          { path: '/mnt/user/domains/Windows 11/top.qcow2', format: 'qcow2', sizeBytes: 10, allocatedBytes: null, virtualBytes: 4096 },
          { path: '/mnt/user/domains/Windows 11/base.raw', format: 'raw', sizeBytes: 20, allocatedBytes: 20, virtualBytes: null },
        ],
      },
    ],
    smallFiles: [
      { kind: 'nvram', serverPath: '/etc/libvirt/qemu/nvram/x_VARS-pure-efi.fd', file: 'nvram.fd', sizeBytes: 131_072, owner: 0, group: 0, mode: '0644' },
      { kind: 'tpm', serverPath: '/etc/libvirt/qemu/swtpm/tpm-states/x/tpm2/tpm2-00.permall', file: 'tpm/tpm2-00.permall', sizeBytes: 1000, owner: null, group: null, mode: null },
      { kind: 'snapshotdb', serverPath: '/etc/libvirt/qemu/snapshotdb/Windows 11/snapshots.db', file: 'snapshots/unraid-snapshots.db', sizeBytes: 5, owner: 0, group: 0, mode: '0600' },
    ],
    tpm: { version: '2.0', dir: '/etc/libvirt/qemu/swtpm/tpm-states/x/tpm2', source: { type: 'dir', path: '/mnt/user/system/tpm/x' } },
    snapshots: ['Vor dem Update'],
  };
}

function mutated(change: (m: Record<string, any>) => void): string {
  const m = JSON.parse(serializeManifest(sample())) as Record<string, any>;
  change(m);
  return JSON.stringify(m);
}

function fieldOf(text: string): string {
  try {
    parseManifest(text);
  } catch (err) {
    expect(err).toBeInstanceOf(ManifestError);
    return (err as ManifestError).field;
  }
  throw new Error('accepted');
}

describe('manifest', () => {
  it('names the file', () => {
    expect(MANIFEST_FILE).toBe('manifest.json');
  });

  it('round trip', () => {
    const text = serializeManifest(sample());
    expect(text).toContain('\n  "version": 1');
    expect(parseManifest(text)).toEqual(sample());
    const bare: VmManifest = { ...sample(), disks: [], smallFiles: [], tpm: null, snapshots: [] };
    expect(parseManifest(serializeManifest(bare))).toEqual(bare);
  });

  it('refuses version 2', () => {
    expect(fieldOf(mutated((m) => { m.version = 2; }))).toBe('version');
    expect(fieldOf(mutated((m) => { delete m.version; }))).toBe('version');
  });

  it('refuses a missing uuid and one that is no uuid', () => {
    expect(fieldOf(mutated((m) => { delete m.uuid; }))).toBe('uuid');
    expect(fieldOf(mutated((m) => { m.uuid = 'Windows 11'; }))).toBe('uuid');
  });

  it('refuses a relative path', () => {
    expect(fieldOf(mutated((m) => { m.disks[0].path = 'domains/vdisk1.img'; }))).toBe('disks[0].path');
    expect(fieldOf(mutated((m) => { m.disks[1].chain[1].path = 'base.raw'; }))).toBe('disks[1].chain[1].path');
    expect(fieldOf(mutated((m) => { m.smallFiles[0].serverPath = 'nvram/x.fd'; }))).toBe('smallFiles[0].serverPath');
    expect(fieldOf(mutated((m) => { m.tpm.source.path = 'tpm/x'; }))).toBe('tpm.source.path');
  });

  describe('a path of a drive', () => {
    const real = process.platform;
    const on = (platform: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    const drive = (m: Record<string, any>) => {
      m.disks[0].path = 'C:\\demo\\mnt\\user\\domains\\Windows 11\\vdisk1.img';
      m.disks[0].chain[0].path = 'C:/demo/mnt/user/domains/Windows 11/vdisk1.img';
    };

    it('is refused on the server', () => {
      try {
        on('linux');
        expect(fieldOf(mutated(drive))).toBe('disks[0].path');
        expect(fieldOf(mutated((m) => { m.disks[1].chain[1].path = 'D:\\base.raw'; }))).toBe('disks[1].chain[1].path');
      } finally {
        on(real);
      }
    });

    it('names a disk file where the app itself runs on Windows, and nothing but a disk file', () => {
      try {
        on('win32');
        const parsed = parseManifest(mutated(drive));
        expect(parsed.disks[0]!.path).toBe('C:\\demo\\mnt\\user\\domains\\Windows 11\\vdisk1.img');
        expect(parsed.disks[0]!.chain[0]!.path).toBe('C:/demo/mnt/user/domains/Windows 11/vdisk1.img');
        expect(fieldOf(mutated((m) => { m.disks[0].path = 'C:\\demo\\..\\x.img'; }))).toBe('disks[0].path');
        expect(fieldOf(mutated((m) => { m.disks[0].path = 'C:vdisk1.img'; }))).toBe('disks[0].path');
        expect(fieldOf(mutated((m) => { m.smallFiles[0].serverPath = 'C:\\nvram\\x.fd'; }))).toBe('smallFiles[0].serverPath');
        expect(fieldOf(mutated((m) => { m.tpm.dir = 'C:\\tpm'; }))).toBe('tpm.dir');
        expect(fieldOf(mutated((m) => { m.tpm.source.path = 'C:\\tpm\\x'; }))).toBe('tpm.source.path');
      } finally {
        on(real);
      }
    });
  });

  it('refuses .. in a path', () => {
    expect(fieldOf(mutated((m) => { m.disks[0].path = '/mnt/user/../etc/x.img'; }))).toBe('disks[0].path');
    expect(fieldOf(mutated((m) => { m.smallFiles[1].file = 'tpm/../../x'; }))).toBe('smallFiles[1].file');
    expect(fieldOf(mutated((m) => { m.smallFiles[0].file = '/nvram.fd'; }))).toBe('smallFiles[0].file');
    expect(fieldOf(mutated((m) => { m.smallFiles[0].file = '..'; }))).toBe('smallFiles[0].file');
  });

  it('keeps a file name that only contains two dots', () => {
    const m = sample();
    m.smallFiles[1]!.file = 'tpm/a..b';
    expect(parseManifest(serializeManifest(m)).smallFiles[1]!.file).toBe('tpm/a..b');
  });

  it('refuses a negative size', () => {
    expect(fieldOf(mutated((m) => { m.smallFiles[0].sizeBytes = -1; }))).toBe('smallFiles[0].sizeBytes');
    expect(fieldOf(mutated((m) => { m.disks[0].chain[0].sizeBytes = -5; }))).toBe('disks[0].chain[0].sizeBytes');
    expect(fieldOf(mutated((m) => { m.disks[0].chain[0].allocatedBytes = -5; }))).toBe('disks[0].chain[0].allocatedBytes');
    expect(fieldOf(mutated((m) => { m.disks[0].chain[0].sizeBytes = 1.5; }))).toBe('disks[0].chain[0].sizeBytes');
  });

  it('refuses wrong types and unknown values', () => {
    expect(fieldOf(mutated((m) => { m.autostart = 'yes'; }))).toBe('autostart');
    expect(fieldOf(mutated((m) => { m.disks[0].format = 'vmdk'; }))).toBe('disks[0].format');
    expect(fieldOf(mutated((m) => { m.smallFiles[0].kind = 'disk'; }))).toBe('smallFiles[0].kind');
    expect(fieldOf(mutated((m) => { m.tpm.version = '3.0'; }))).toBe('tpm.version');
    expect(fieldOf(mutated((m) => { m.snapshots = 'none'; }))).toBe('snapshots');
    expect(fieldOf('[]')).toBe('manifest');
    expect(fieldOf('{not json')).toBe('manifest');
  });

  it('ManifestError names the field, never the value', () => {
    const secret = 'ub-test-geheim-1';
    try {
      parseManifest(mutated((m) => { m.disks[0].path = `${secret}/relative`; }));
      throw new Error('accepted');
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestError);
      expect((err as ManifestError).message).toContain('disks[0].path');
      expect((err as ManifestError).message).not.toContain(secret);
      expect(String(err)).not.toContain(secret);
    }
    try {
      parseManifest(`{"version":1,"uuid":"${secret}"}`);
      throw new Error('accepted');
    } catch (err) {
      expect(String(err)).not.toContain(secret);
    }
  });

  it('more than 1 MiB is refused', () => {
    const m = sample();
    m.name = 'x'.repeat(VM_DESCRIPTION_MAX_BYTES);
    const text = serializeManifest(m);
    expect(Buffer.byteLength(text)).toBeGreaterThan(VM_DESCRIPTION_MAX_BYTES);
    expect(fieldOf(text)).toBe('manifest');
  });
});
