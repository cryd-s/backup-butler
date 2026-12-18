import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VM_DESCRIPTION_MAX_BYTES, VM_META_MAX_BYTES } from '../limits.ts';
import type { VmManifest } from './manifest.ts';
import { parseManifest } from './manifest.ts';
import {
  VmMetaError, checkMetaSize, removeVmMeta, startVmMeta, vmMetaDir, writeManifest, writeSnapshots, type VmMetaPlace,
} from './meta.ts';

vi.mock('../docker/meta.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../docker/meta.ts')>();
  return { ...actual, isTmpfs: vi.fn(actual.isTmpfs) };
});
const { isTmpfs } = await import('../docker/meta.ts');

const U = '5c4a3e1f-2b7d-4e8a-9f60-1a2b3c4d5e6f';
const XML = `<domain type='kvm'><name>Windows 11</name><uuid>${U}</uuid><graphics type='vnc' passwd='ub-test-geheim-1'/></domain>`;
const posix = process.platform !== 'win32';

const MANIFEST: VmManifest = {
  version: 1, app: '1.3.0', createdAt: '2026-12-04T00:00:00Z', name: 'Windows 11', uuid: U, autostart: false, wasRunning: true,
  disks: [], smallFiles: [], tpm: null, snapshots: ['vor-update'],
};

describe('the folder of a VM below META_ROOT', () => {
  let tmp: string;
  let place: VmMetaPlace;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vm-meta-'));
    place = { root: path.join(tmp, 'meta', 'vm'), checkTmpfs: false };
  });
  afterEach(() => {
    vi.mocked(isTmpfs).mockReset();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('startVmMeta makes 0700/0600 and refuses a second writer (wx)', async () => {
    fs.mkdirSync(path.join(place.root, U), { recursive: true });
    fs.writeFileSync(path.join(place.root, U, 'left-over'), 'x');
    const dir = await startVmMeta(place, U, XML);
    expect(dir).toBe(path.join(place.root, U));
    expect(fs.readdirSync(dir)).toEqual(['vm.xml']);
    expect(fs.readFileSync(path.join(dir, 'vm.xml'), 'utf8')).toBe(XML);
    await writeSnapshots(dir, [{ name: 'vor-update', xml: '<domainsnapshot/>' }, { name: 'zwei', xml: '<domainsnapshot>2</domainsnapshot>' }]);
    expect(fs.readdirSync(path.join(dir, 'snapshots')).sort()).toEqual(['1.xml', '2.xml']);
    await writeSnapshots(dir, []);
    await writeManifest(dir, MANIFEST);
    expect(parseManifest(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))).toEqual(MANIFEST);
    if (posix) {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(dir, 'snapshots')).mode & 0o777).toBe(0o700);
      for (const file of ['vm.xml', 'manifest.json', 'snapshots/1.xml']) expect(fs.statSync(path.join(dir, file)).mode & 0o777).toBe(0o600);
    }
    // A second writer of the same file is refused, the first one's content stays.
    await expect(writeManifest(dir, { ...MANIFEST, name: 'Andere' })).rejects.toMatchObject({ reason: 'write' });
    await expect(writeSnapshots(dir, [{ name: 'x', xml: '<x/>' }])).rejects.toMatchObject({ reason: 'write' });
    expect(parseManifest(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).name).toBe('Windows 11');
    expect(fs.readFileSync(path.join(dir, 'snapshots', '1.xml'), 'utf8')).toBe('<domainsnapshot/>');
    // A description above 1 MiB is not written.
    await expect(startVmMeta(place, U, 'x'.repeat(VM_DESCRIPTION_MAX_BYTES + 1))).rejects.toMatchObject({ reason: 'too_big' });
  });

  it('not tmpfs → not_tmpfs', async () => {
    vi.mocked(isTmpfs).mockResolvedValueOnce(false);
    const err = await startVmMeta({ ...place, checkTmpfs: true }, U, XML).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VmMetaError);
    expect(err).toMatchObject({ reason: 'not_tmpfs' });
    expect(String(err)).not.toContain('ub-test-geheim-1');
    expect(fs.existsSync(path.join(place.root, U))).toBe(false);
    // The folder itself not in memory (a disk mounted below): removed again, nothing left.
    vi.mocked(isTmpfs).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(startVmMeta({ ...place, checkTmpfs: true }, U, XML)).rejects.toMatchObject({ reason: 'not_tmpfs' });
    expect(fs.existsSync(path.join(place.root, U))).toBe(false);
    // In memory: written.
    vi.mocked(isTmpfs).mockResolvedValue(true);
    expect(await startVmMeta({ ...place, checkTmpfs: true }, U, XML)).toBe(path.join(place.root, U));
  });

  it('checkMetaSize over 32 MiB is too_big', async () => {
    const dir = await startVmMeta(place, U, XML);
    expect(await checkMetaSize(dir)).toBe(Buffer.byteLength(XML));
    fs.mkdirSync(path.join(dir, 'tpm'));
    fs.writeFileSync(path.join(dir, 'tpm', 'tpm2-00.permall'), 'UB-TEST-TPM-GEHEIM');
    expect(await checkMetaSize(dir)).toBe(Buffer.byteLength(XML) + 18);
    const big = path.join(dir, 'nvram.fd');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, VM_META_MAX_BYTES - Buffer.byteLength(XML) - 18);
    expect(await checkMetaSize(dir)).toBe(VM_META_MAX_BYTES);
    fs.truncateSync(big, VM_META_MAX_BYTES);
    await expect(checkMetaSize(dir)).rejects.toMatchObject({ reason: 'too_big' });
  });

  it('removeVmMeta removes the folder; a uuid that is no uuid throws', async () => {
    const dir = await startVmMeta(place, U, XML);
    await removeVmMeta(place, U);
    expect(fs.existsSync(dir)).toBe(false);
    await removeVmMeta(place, U); // nothing there: fine
    for (const bad of ['..', '../vm', U.toUpperCase(), `${U}/x`, '']) {
      expect(() => vmMetaDir(place, bad)).toThrow();
      await expect(removeVmMeta(place, bad)).rejects.toThrow();
      await expect(startVmMeta(place, bad, XML)).rejects.toThrow();
    }
    expect(fs.existsSync(place.root)).toBe(true);
  });
});
