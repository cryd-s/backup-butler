import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VM_NVRAM_MAX_BYTES, VM_TPM_MAX_BYTES } from '../limits.ts';
import type { DomainFacts, DomainTpm } from './domain.ts';
import { FakeVm } from './fake.ts';
import type { ManifestSmallFile, VmManifest } from './manifest.ts';
import {
  SmallFileError, fetchSmallFiles, locateSmallFiles, putSmallFiles, snapshotDbDir, tpmCandidates, tpmDirFor,
  type LocatedSmallFiles, type SmallFilesDeps,
} from './small-files.ts';
import { VirshError } from './types.ts';
import type { TempPool, VmEngine, VolInfo } from './types.ts';

const U = '5c4a3e1f-2b7d-4e8a-9f60-1a2b3c4d5e6f';
const NVRAM = `/etc/libvirt/qemu/nvram/${U}_VARS-pure-efi-tpm.fd`;
const TPM_STATES = `/etc/libvirt/qemu/swtpm/tpm-states/${U}/tpm2`;
const VAR_LIB = `/var/lib/libvirt/swtpm/${U}/tpm2`;
const ETC_SWTPM = `/etc/libvirt/swtpm/${U}/tpm2`;
const NVRAM_SECRET = 'UB-TEST-NVRAM-GEHEIM';
const TPM_SECRET = 'UB-TEST-TPM-GEHEIM';
const NVRAM_BYTES = Buffer.from(`${NVRAM_SECRET}-nvram-bytes`);
const TPM_BYTES = Buffer.from(`${TPM_SECRET}-permall-bytes`);
const XML = `<domain type='kvm'><name>Windows 11</name><uuid>${U}</uuid><graphics type='vnc' passwd='ub-test-geheim-1'/></domain>`;
const MIB = 1_048_576;

function tpmOf(extra: Partial<DomainTpm> = {}): DomainTpm {
  return { backend: 'emulator', version: '2.0', source: null, ...extra };
}

function facts(extra: Partial<DomainFacts> = {}): DomainFacts {
  return {
    name: 'Windows 11', uuid: U, disks: [], nvram: { path: NVRAM }, tpm: tpmOf(), hostdevs: [],
    secrets: ['ub-test-geheim-1'], isos: [], ...extra,
  };
}

describe('small files through libvirt', () => {
  let root: string;
  let serverRoot: string;
  let metaDir: string;
  let fake: FakeVm;
  let lines: string[];
  let deps: SmallFilesDeps;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-small-files-'));
    serverRoot = path.join(root, 'server');
    metaDir = path.join(root, 'meta', U);
    fs.mkdirSync(serverRoot);
    fs.mkdirSync(metaDir, { recursive: true });
    // The local files live below `root` as below META_ROOT; the fake refuses others as the real engine does.
    fake = new FakeVm({ vms: [{ uuid: U, name: 'Windows 11', state: 'shut off', xml: XML }], serverRoot, scratchRoot: root });
    lines = [];
    deps = { engine: fake, log: (line) => lines.push(line), metaRoot: root };
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  /** A folder of the server. */
  function dirOnServer(p: string): void { fs.mkdirSync(fake.serverPath(p), { recursive: true }); }

  /** A file of the server, with owner, group and mode as libvirt would name them (set through vol-create). */
  async function plant(p: string, bytes: Buffer | string, meta?: { owner: number; group: number; mode: string }): Promise<void> {
    const dir = path.posix.dirname(p);
    dirOnServer(dir);
    if (meta) {
      const pool = await fake.poolCreate(dir);
      await fake.volCreate(pool, { name: path.posix.basename(p), sizeBytes: Buffer.byteLength(bytes), ...meta });
      await fake.poolRemove(pool, { undefine: false });
    }
    fs.writeFileSync(fake.serverPath(p), bytes);
    fake.calls.length = 0;
  }

  async function volOnServer(p: string): Promise<VolInfo> {
    const pool = await fake.poolCreate(path.posix.dirname(p));
    try { return await fake.volInfo(pool, path.posix.basename(p)); } finally { await fake.poolRemove(pool, { undefine: false }); }
  }

  /** The fake with other answers for some calls (the rest goes to the fake). */
  function engineWith(over: Partial<VmEngine>): VmEngine {
    return Object.assign(Object.create(fake) as VmEngine, over);
  }

  it('tpmCandidates in the order of VD8, 1.2 uses tpm1.2', () => {
    expect(tpmCandidates(U, tpmOf())).toEqual([TPM_STATES, VAR_LIB, ETC_SWTPM]);
    expect(tpmCandidates(U, tpmOf({ version: '1.2' }))).toEqual([
      `/etc/libvirt/qemu/swtpm/tpm-states/${U}/tpm1.2`, `/var/lib/libvirt/swtpm/${U}/tpm1.2`, `/etc/libvirt/swtpm/${U}/tpm1.2`,
    ]);
    expect(tpmCandidates(U, tpmOf({ source: { type: 'dir', path: '/mnt/user/system/tpm/win11/' } }))[0]).toBe('/mnt/user/system/tpm/win11');
    expect(() => tpmCandidates('not-a-uuid', tpmOf())).toThrow();
    expect(snapshotDbDir('Windows 11')).toBe('/etc/libvirt/qemu/snapshotdb/Windows 11');
    expect(() => snapshotDbDir('../x')).toThrow();
  });

  it('tpm found under tpm-states first', async () => {
    await plant(NVRAM, NVRAM_BYTES);
    await plant(`${TPM_STATES}/tpm2-00.permall`, TPM_BYTES);
    await plant(`${VAR_LIB}/tpm2-00.permall`, 'other');
    const located = await locateSmallFiles(deps, facts());
    expect(located.problems).toEqual([]);
    expect(located.nvram).toEqual({ dir: '/etc/libvirt/qemu/nvram', name: `${U}_VARS-pure-efi-tpm.fd` });
    expect(located.tpm).toMatchObject({ dir: TPM_STATES, version: '2.0' });
    expect(located.tpm!.files.map((f) => f.name)).toEqual(['tpm2-00.permall']);
    expect(fake.pools()).toEqual([]);
  });

  it('then /var/lib/libvirt/swtpm', async () => {
    await plant(NVRAM, NVRAM_BYTES);
    await plant(`${VAR_LIB}/tpm2-00.permall`, TPM_BYTES);
    await plant(`${ETC_SWTPM}/tpm2-00.permall`, 'other');
    const located = await locateSmallFiles(deps, facts());
    expect(located.tpm?.dir).toBe(VAR_LIB);
    expect(located.problems).toEqual([]);
  });

  it('source dir wins over all', async () => {
    const source = '/mnt/user/system/tpm/win11';
    await plant(`${source}/tpm2-00.permall`, TPM_BYTES);
    await plant(`${TPM_STATES}/tpm2-00.permall`, 'other');
    const located = await locateSmallFiles(deps, facts({ nvram: null, tpm: tpmOf({ source: { type: 'dir', path: source } }) }));
    expect(located.tpm?.dir).toBe(source);
  });

  it('a source of type file is that one file', async () => {
    const source = '/mnt/user/system/tpm/win11.state';
    await plant(source, TPM_BYTES);
    await plant('/mnt/user/system/tpm/other-vm.state', 'other');
    const located = await locateSmallFiles(deps, facts({ nvram: null, tpm: tpmOf({ source: { type: 'file', path: source } }) }));
    expect(located.tpm?.dir).toBe('/mnt/user/system/tpm');
    expect(located.tpm?.files.map((f) => f.name)).toEqual(['win11.state']);
    const files = await fetchSmallFiles(deps, located, metaDir);
    expect(files.map((f) => f.file)).toEqual(['tpm/win11.state']);
    expect(fs.readdirSync(path.join(metaDir, 'tpm'))).toEqual(['win11.state']);
  });

  it('a TPM folder without permall is not found', async () => {
    await plant(NVRAM, NVRAM_BYTES);
    await plant(`${TPM_STATES}/tpm2-00.volatilestate`, TPM_BYTES);
    const located = await locateSmallFiles(deps, facts());
    expect(located.tpm).toBeNull();
    expect(located.problems).toEqual([{ code: 'vm_tpm_missing', places: [TPM_STATES, VAR_LIB, ETC_SWTPM] }]);
    // With a source, all four places are named.
    const withSource = await locateSmallFiles(deps, facts({ tpm: tpmOf({ source: { type: 'dir', path: '/mnt/user/tpm' } }) }));
    expect(withSource.problems).toEqual([{ code: 'vm_tpm_missing', places: ['/mnt/user/tpm', TPM_STATES, VAR_LIB, ETC_SWTPM] }]);
    // A TPM 1.2 is looked for under tpm1.2 only.
    await plant(`${TPM_STATES}/tpm2-00.permall`, TPM_BYTES);
    const old = await locateSmallFiles(deps, facts({ tpm: tpmOf({ version: '1.2' }) }));
    expect(old.problems).toEqual([{ code: 'vm_tpm_missing', places: tpmCandidates(U, tpmOf({ version: '1.2' })) }]);
    // A passed-through chip has no state on the server.
    expect((await locateSmallFiles(deps, facts({ tpm: tpmOf({ backend: 'passthrough' }) }))).problems).toEqual([]);
    expect(fake.pools()).toEqual([]);
  });

  it('nvram missing → vm_file_missing with its path', async () => {
    await plant(`${TPM_STATES}/tpm2-00.permall`, TPM_BYTES);
    const located = await locateSmallFiles(deps, facts());
    expect(located.nvram).toBeNull();
    expect(located.problems).toEqual([{ code: 'vm_file_missing', path: NVRAM }]);
    dirOnServer(NVRAM); // a folder of that name is no NVRAM file
    expect((await locateSmallFiles(deps, facts())).problems).toEqual([{ code: 'vm_file_missing', path: NVRAM }]);
    const unreadable = await locateSmallFiles(deps, facts({ nvram: { unreadable: true } }));
    expect(unreadable.problems).toEqual([{ code: 'vm_file_missing', path: '' }]);
    expect((await locateSmallFiles(deps, facts({ nvram: null }))).problems).toEqual([]);
  });

  it('snapshot db only looked for, never a problem', async () => {
    const none = await locateSmallFiles(deps, facts({ nvram: null, tpm: null }));
    expect(none).toEqual({ nvram: null, tpm: null, snapshotDb: null, problems: [] });
    expect(fake.calls).toEqual(['pool-create /etc/libvirt/qemu/snapshotdb/Windows 11']);
    await plant('/etc/libvirt/qemu/snapshotdb/Windows 11/snapshots.db', 'db');
    const found = await locateSmallFiles(deps, facts({ nvram: null, tpm: null }));
    expect(found.snapshotDb).toEqual({ dir: '/etc/libvirt/qemu/snapshotdb/Windows 11', name: 'snapshots.db' });
    expect(found.problems).toEqual([]);
    // A name that is no plain folder name is not looked for at all.
    fake.calls.length = 0;
    expect((await locateSmallFiles(deps, facts({ name: '../x', nvram: null, tpm: null }))).snapshotDb).toBeNull();
    expect(fake.calls).toEqual([]);
  });

  it('every pool is removed, also after a failed vol-list', async () => {
    await plant(NVRAM, NVRAM_BYTES);
    await plant(`${TPM_STATES}/tpm2-00.permall`, TPM_BYTES);
    fake.failNext('vol-list', 'failed');
    await expect(locateSmallFiles(deps, facts())).rejects.toMatchObject({ kind: 'failed' });
    expect(fake.pools()).toEqual([]);
    expect(fake.calls.filter((c) => c.startsWith('pool-remove'))).toHaveLength(1);

    // An abort while libvirt lists: the pool goes all the same.
    const abort = new AbortController();
    fake.hangNext('vol-list');
    const pending = locateSmallFiles(deps, facts(), abort.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    abort.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
    expect(fake.pools()).toEqual([]);

    // libvirt unreachable is no missing place: the error goes on, no problem is made up.
    fake.failNext('pool-create', 'unreachable');
    await expect(locateSmallFiles(deps, facts())).rejects.toMatchObject({ kind: 'unreachable' });

    // After a whole run of locate and fetch, no pool stands either.
    const located = await locateSmallFiles(deps, facts());
    await fetchSmallFiles(deps, located, metaDir);
    expect(fake.pools()).toEqual([]);
    // And a failing download leaves no pool.
    fs.rmSync(path.join(metaDir, 'nvram.fd'));
    fs.rmSync(path.join(metaDir, 'tpm'), { recursive: true });
    fake.failNext('vol-download', 'failed');
    await expect(fetchSmallFiles(deps, located, metaDir)).rejects.toMatchObject({ reason: 'failed', kind: 'nvram' });
    expect(fake.pools()).toEqual([]);
    expect(fs.readdirSync(metaDir)).toEqual([]);
  });

  it('fetch: the limit is checked before the download', async () => {
    await plant(NVRAM, NVRAM_BYTES);
    const engine = engineWith({
      volInfo: async (pool: TempPool, name: string, signal?: AbortSignal) => ({ ...(await fake.volInfo(pool, name, signal)), sizeBytes: 17 * MIB }),
    });
    const located: LocatedSmallFiles = { nvram: { dir: '/etc/libvirt/qemu/nvram', name: path.posix.basename(NVRAM) }, tpm: null, snapshotDb: null, problems: [] };
    await expect(fetchSmallFiles({ engine, metaRoot: root }, located, metaDir)).rejects.toMatchObject({ reason: 'too_big', kind: 'nvram' });
    expect(fake.calls.some((c) => c.startsWith('vol-download'))).toBe(false);
    expect(fake.pools()).toEqual([]);
    expect(17 * MIB).toBeGreaterThan(VM_NVRAM_MAX_BYTES);
  });

  it('after the download a bigger file is too_big', async () => {
    await plant(`${TPM_STATES}/tpm2-00.permall`, Buffer.alloc(VM_TPM_MAX_BYTES + 1, 7));
    const engine = engineWith({
      volInfo: async (pool: TempPool, name: string, signal?: AbortSignal) => ({ ...(await fake.volInfo(pool, name, signal)), sizeBytes: 10 }),
    });
    const located = await locateSmallFiles({ engine, metaRoot: root }, facts({ nvram: null }));
    await expect(fetchSmallFiles({ engine, metaRoot: root }, located, metaDir)).rejects.toMatchObject({ reason: 'too_big', kind: 'tpm' });
    expect(fake.calls.some((c) => c.startsWith('vol-download'))).toBe(true);
    // The file and the folder tpm/ this call made are gone again.
    expect(fs.readdirSync(metaDir)).toEqual([]);
    expect(fake.pools()).toEqual([]);
  });

  it('fetch writes into metaDir with mode 0600 and returns owner, group, mode', async () => {
    await plant(NVRAM, NVRAM_BYTES, { owner: 0, group: 0, mode: '0600' });
    await plant(`${TPM_STATES}/tpm2-00.permall`, TPM_BYTES, { owner: 59, group: 59, mode: '0600' });
    await plant('/etc/libvirt/qemu/snapshotdb/Windows 11/snapshots.db', 'db', { owner: 0, group: 0, mode: '0644' });
    const located = await locateSmallFiles(deps, facts());
    const files = await fetchSmallFiles(deps, located, metaDir);
    expect(files).toEqual<ManifestSmallFile[]>([
      { kind: 'nvram', serverPath: NVRAM, file: 'nvram.fd', sizeBytes: NVRAM_BYTES.length, owner: 0, group: 0, mode: '0600' },
      { kind: 'tpm', serverPath: `${TPM_STATES}/tpm2-00.permall`, file: 'tpm/tpm2-00.permall', sizeBytes: TPM_BYTES.length, owner: 59, group: 59, mode: '0600' },
      { kind: 'snapshotdb', serverPath: '/etc/libvirt/qemu/snapshotdb/Windows 11/snapshots.db', file: 'snapshots/unraid-snapshots.db', sizeBytes: 2, owner: 0, group: 0, mode: '0644' },
    ]);
    expect(fs.readFileSync(path.join(metaDir, 'nvram.fd'))).toEqual(NVRAM_BYTES);
    expect(fs.readFileSync(path.join(metaDir, 'tpm', 'tpm2-00.permall'))).toEqual(TPM_BYTES);
    expect(fs.readFileSync(path.join(metaDir, 'snapshots', 'unraid-snapshots.db'), 'utf8')).toBe('db');
    if (process.platform !== 'win32') {
      for (const file of ['nvram.fd', 'tpm/tpm2-00.permall', 'snapshots/unraid-snapshots.db']) {
        expect(fs.statSync(path.join(metaDir, file)).mode & 0o777).toBe(0o600);
      }
      expect(fs.statSync(path.join(metaDir, 'tpm')).mode & 0o777).toBe(0o700);
    }
    expect(fake.pools()).toEqual([]);
    // A file that lies in the folder already is never written through (wx).
    await expect(fetchSmallFiles(deps, { ...located, tpm: null, snapshotDb: null }, metaDir)).rejects.toBeInstanceOf(SmallFileError);
    expect(fs.readFileSync(path.join(metaDir, 'tpm', 'tpm2-00.permall'))).toEqual(TPM_BYTES);
    expect(fs.readFileSync(path.join(metaDir, 'nvram.fd'))).toEqual(NVRAM_BYTES);
    expect(fake.pools()).toEqual([]);
  });

  it('a file that went away since locate is changed; a gone snapshot file is left out', async () => {
    await plant(NVRAM, NVRAM_BYTES);
    await plant('/etc/libvirt/qemu/snapshotdb/Windows 11/snapshots.db', 'db');
    const located = await locateSmallFiles(deps, facts({ tpm: null }));
    fs.rmSync(fake.serverPath('/etc/libvirt/qemu/snapshotdb/Windows 11/snapshots.db'));
    const files = await fetchSmallFiles(deps, located, metaDir);
    expect(files.map((f) => f.kind)).toEqual(['nvram']);
    fs.rmSync(path.join(metaDir, 'nvram.fd'));
    fs.rmSync(fake.serverPath(NVRAM));
    await expect(fetchSmallFiles(deps, located, metaDir)).rejects.toMatchObject({ reason: 'changed', kind: 'nvram' });
    expect(fake.pools()).toEqual([]);
  });

  it('a subfolder in the TPM folder is not saved, one log line without its name', async () => {
    await plant(`${TPM_STATES}/tpm2-00.permall`, TPM_BYTES);
    dirOnServer(`${TPM_STATES}/unterordner-ub-test`);
    const located = await locateSmallFiles(deps, facts({ nvram: null }));
    const files = await fetchSmallFiles(deps, located, metaDir);
    expect(files.map((f) => f.file)).toEqual(['tpm/tpm2-00.permall']);
    expect(fs.readdirSync(path.join(metaDir, 'tpm'))).toEqual(['tpm2-00.permall']);
    const about = lines.filter((line) => line.includes('TPM folder'));
    expect(about).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('unterordner-ub-test');
  });

  /** The state's folder as a restore puts it below META_ROOT. */
  function stateFolder(nvram: Buffer, tpm: Buffer): string {
    const from = path.join(root, 'restore', U);
    fs.mkdirSync(path.join(from, 'tpm'), { recursive: true });
    fs.writeFileSync(path.join(from, 'nvram.fd'), nvram);
    fs.writeFileSync(path.join(from, 'tpm', 'tpm2-00.permall'), tpm);
    return from;
  }

  const nvramEntry = (size: number): ManifestSmallFile =>
    ({ kind: 'nvram', serverPath: NVRAM, file: 'nvram.fd', sizeBytes: size, owner: 0, group: 100, mode: '0640' });
  const tpmEntry = (size: number, at = TPM_STATES): ManifestSmallFile =>
    ({ kind: 'tpm', serverPath: `${at}/tpm2-00.permall`, file: 'tpm/tpm2-00.permall', sizeBytes: size, owner: 59, group: 59, mode: '0600' });

  it('put: vol-delete, vol-create with the manifest\'s numbers, vol-upload; bytes equal', async () => {
    await plant(NVRAM, 'old nvram', { owner: 1, group: 1, mode: '0666' });
    dirOnServer(TPM_STATES);
    const from = stateFolder(NVRAM_BYTES, TPM_BYTES);
    await putSmallFiles(deps, [nvramEntry(NVRAM_BYTES.length), tpmEntry(TPM_BYTES.length)], from, { targetDir: TPM_STATES });
    expect(fs.readFileSync(fake.serverPath(NVRAM))).toEqual(NVRAM_BYTES);
    expect(fs.readFileSync(fake.serverPath(`${TPM_STATES}/tpm2-00.permall`))).toEqual(TPM_BYTES);
    const name = path.posix.basename(NVRAM);
    const calls = fake.calls.map((c) => c.replace(/ub-[0-9a-f]{8}/, 'ub-x'));
    expect(calls).toEqual([
      'pool-create /etc/libvirt/qemu/nvram', 'vol-list ub-x', `vol-delete ub-x ${name}`, `vol-create ub-x ${name}`, `vol-upload ub-x ${name}`, 'pool-remove ub-x',
      `pool-create ${TPM_STATES}`, 'vol-list ub-x', 'vol-create ub-x tpm2-00.permall', 'vol-upload ub-x tpm2-00.permall', 'pool-remove ub-x',
    ]);
    fake.calls.length = 0;
    expect(await volOnServer(NVRAM)).toMatchObject({ owner: 0, group: 100, mode: '0640', sizeBytes: NVRAM_BYTES.length });
    expect(await volOnServer(`${TPM_STATES}/tpm2-00.permall`)).toMatchObject({ owner: 59, group: 59, mode: '0600' });
    expect(fake.pools()).toEqual([]);
  });

  it('put checks every file before it touches one, never deletes a folder, never puts snapshot details back', async () => {
    await plant(NVRAM, 'old nvram');
    dirOnServer(TPM_STATES);
    const from = stateFolder(NVRAM_BYTES, TPM_BYTES);
    // The TPM file of the state is not the manifest's size: nothing on the server is touched.
    await expect(putSmallFiles(deps, [nvramEntry(NVRAM_BYTES.length), tpmEntry(3)], from, { targetDir: TPM_STATES }))
      .rejects.toMatchObject({ reason: 'changed', kind: 'tpm' });
    expect(fake.calls).toEqual([]);
    expect(fs.readFileSync(fake.serverPath(NVRAM), 'utf8')).toBe('old nvram');
    // A file of the manifest outside the state's folder is refused.
    await expect(putSmallFiles(deps, [{ ...nvramEntry(1), file: '../x' }], from, null)).rejects.toMatchObject({ reason: 'failed' });
    // A folder where the file goes: refused, nothing deleted.
    dirOnServer(`${TPM_STATES}/tpm2-00.permall`);
    await expect(putSmallFiles(deps, [tpmEntry(TPM_BYTES.length)], from, { targetDir: TPM_STATES }))
      .rejects.toMatchObject({ reason: 'failed', kind: 'tpm' });
    expect(fake.calls.some((c) => c.startsWith('vol-delete'))).toBe(false);
    expect(fs.statSync(fake.serverPath(`${TPM_STATES}/tpm2-00.permall`)).isDirectory()).toBe(true);
    // Snapshot details are never put back.
    fake.calls.length = 0;
    await putSmallFiles(deps, [{ kind: 'snapshotdb', serverPath: '/etc/libvirt/qemu/snapshotdb/Windows 11/snapshots.db', file: 'snapshots/unraid-snapshots.db', sizeBytes: 2, owner: 0, group: 0, mode: '0644' }], from, null);
    expect(fake.calls).toEqual([]);
    expect(fake.pools()).toEqual([]);
  });

  it('put: a missing TPM folder is built with poolDefineBuild and the pool is removed with undefine', async () => {
    dirOnServer('/etc/libvirt/qemu/swtpm/tpm-states');
    const from = stateFolder(NVRAM_BYTES, TPM_BYTES);
    await putSmallFiles(deps, [tpmEntry(TPM_BYTES.length, VAR_LIB)], from, { targetDir: TPM_STATES });
    expect(fs.readFileSync(fake.serverPath(`${TPM_STATES}/tpm2-00.permall`))).toEqual(TPM_BYTES);
    const calls = fake.calls.map((c) => c.replace(/ub-[0-9a-f]{8}/, 'ub-x'));
    expect(calls).toEqual([
      `pool-create ${TPM_STATES}`,
      'pool-create /etc/libvirt/qemu/swtpm/tpm-states', 'pool-remove ub-x',
      `pool-define-build ${TPM_STATES}`, 'vol-list ub-x', 'vol-create ub-x tpm2-00.permall', 'vol-upload ub-x tpm2-00.permall',
      'pool-remove ub-x undefine',
    ]);
    expect(fake.pools()).toEqual([]);

    // Without the top of the place (/var/lib/libvirt/swtpm), nothing is built.
    fake.calls.length = 0;
    await expect(putSmallFiles(deps, [tpmEntry(TPM_BYTES.length)], from, { targetDir: VAR_LIB }))
      .rejects.toMatchObject({ reason: 'failed', kind: 'tpm' });
    expect(fake.calls.some((c) => c.startsWith('pool-define-build'))).toBe(false);
    // A failing upload into a built folder still removes and undefines its pool.
    dirOnServer('/etc/libvirt/swtpm');
    fake.failNext('vol-upload', 'failed', `${TPM_SECRET} in a text of virsh`);
    const err = await putSmallFiles(deps, [tpmEntry(TPM_BYTES.length)], from, { targetDir: ETC_SWTPM }).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: 'failed', kind: 'tpm' });
    expect(String(err)).not.toContain(TPM_SECRET);
    expect(fake.calls.at(-1)).toMatch(/^pool-remove ub-[0-9a-f]{8} undefine$/);
    expect(fake.pools()).toEqual([]);
  });

  it('tpmDirFor: source, then tpm-states when it exists, then the manifest\'s dir; none → null', async () => {
    const manifest = (tpm: VmManifest['tpm']): VmManifest => ({
      version: 1, app: '1.3.0', createdAt: '2026-12-04T00:00:00Z', name: 'Windows 11', uuid: U, autostart: false,
      wasRunning: true, disks: [], smallFiles: [], tpm, snapshots: [],
    });
    expect(await tpmDirFor(deps, manifest(null), U)).toBeNull();
    const source = { type: 'dir' as const, path: '/mnt/user/system/tpm/win11' };
    expect(await tpmDirFor(deps, manifest({ version: '2.0', dir: source.path, source }), U)).toBe(source.path);
    expect(await tpmDirFor(deps, manifest({ version: '2.0', dir: VAR_LIB, source: { type: 'file', path: '/mnt/user/tpm/w.state' } }), U))
      .toBe('/mnt/user/tpm');
    expect(await tpmDirFor(deps, manifest({ version: '2.0', dir: VAR_LIB, source: null }), U)).toBe(VAR_LIB);
    dirOnServer('/etc/libvirt/qemu/swtpm/tpm-states');
    expect(await tpmDirFor(deps, manifest({ version: '2.0', dir: VAR_LIB, source: null }), U)).toBe(TPM_STATES);
    expect(await tpmDirFor(deps, manifest({ version: '1.2', dir: VAR_LIB, source: null }), U))
      .toBe(`/etc/libvirt/qemu/swtpm/tpm-states/${U}/tpm1.2`);
    await expect(tpmDirFor(deps, manifest(null), 'x')).rejects.toThrow();
    expect(fake.pools()).toEqual([]);
  });

  it('no secret in logs or errors', async () => {
    await plant(NVRAM, NVRAM_BYTES);
    await plant(`${TPM_STATES}/tpm2-00.permall`, TPM_BYTES);
    dirOnServer(`${TPM_STATES}/sub`);
    const errors: unknown[] = [];
    const located = await locateSmallFiles(deps, facts());
    fake.failNext('vol-download', 'failed', `${NVRAM_SECRET} ${TPM_SECRET}`);
    errors.push(await fetchSmallFiles(deps, located, metaDir).catch((e: unknown) => e));
    fake.failNext('pool-remove', 'failed', NVRAM_SECRET);
    fake.failNext('pool-remove', 'failed', NVRAM_SECRET);
    fs.rmSync(metaDir, { recursive: true, force: true });
    fs.mkdirSync(metaDir);
    const files = await fetchSmallFiles(deps, located, metaDir);
    fake.failNext('vol-create', 'failed', TPM_SECRET);
    errors.push(await putSmallFiles(deps, files, metaDir, { targetDir: TPM_STATES }).catch((e: unknown) => e));
    fake.failNext('vol-list', 'failed', TPM_SECRET);
    errors.push(await locateSmallFiles(deps, facts()).catch((e: unknown) => e));
    expect(errors.every((e) => e instanceof Error)).toBe(true);
    expect(lines.some((line) => line.includes('pool-remove'))).toBe(true);
    const all = [...lines, ...errors.map((e) => `${String(e)} ${(e as Error).message}`)].join('\n');
    expect(all).not.toContain(NVRAM_SECRET);
    expect(all).not.toContain(TPM_SECRET);
    expect(all).not.toContain('ub-test-geheim-1');
    // The pool that could not be removed twice is the one leftover the next removeLeftoverPools takes.
    expect(fake.pools()).toHaveLength(1);
    expect(await fake.removeLeftoverPools()).toBe(1);
  });

  // --- after the review ---

  it('a source file called tpm2-00.permall beside another VM\'s file: only that file is saved and put back', async () => {
    const source = '/mnt/user/tpm/tpm2-00.permall';
    const other = '/mnt/user/tpm/other-vm.state';
    await plant(source, TPM_BYTES);
    await plant(other, 'OTHER-OLD');
    const tpm = tpmOf({ source: { type: 'file', path: source } });
    const located = await locateSmallFiles(deps, facts({ nvram: null, tpm }));
    const files = await fetchSmallFiles(deps, located, metaDir);
    expect(files.map((f) => f.serverPath)).toEqual([source]);
    expect(fs.readdirSync(path.join(metaDir, 'tpm'))).toEqual(['tpm2-00.permall']);
    // The other VM goes on with its state; restoring this VM must not touch it.
    fs.writeFileSync(fake.serverPath(other), 'OTHER-NEW');
    const targetDir = await tpmDirFor(deps, manifestWith({ version: '2.0', dir: '/mnt/user/tpm', source: tpm.source }), U);
    expect(targetDir).toBe('/mnt/user/tpm');
    fake.calls.length = 0;
    await putSmallFiles(deps, files, metaDir, { targetDir: targetDir! });
    expect(fake.calls.filter((c) => c.includes('other-vm.state'))).toEqual([]);
    expect(fake.calls.some((c) => /^vol-delete ub-[0-9a-f]{8} tpm2-00\.permall$/.test(c))).toBe(true);
    expect(fs.readFileSync(fake.serverPath(other), 'utf8')).toBe('OTHER-NEW');
    expect(fs.readFileSync(fake.serverPath(source))).toEqual(TPM_BYTES);
    // A located.tpm the caller built itself is never taken as a whole folder either.
    fs.rmSync(path.join(metaDir, 'tpm'), { recursive: true });
    const rebuilt: LocatedSmallFiles = { ...located, tpm: { ...located.tpm!, files: [...located.tpm!.files] } };
    expect((await fetchSmallFiles(deps, rebuilt, metaDir)).map((f) => f.serverPath)).toEqual([source]);
    expect(fake.pools()).toEqual([]);
  });

  it('tpmDirFor keeps the manifest\'s folder when it is there, even with tpm-states', async () => {
    await plant(`${VAR_LIB}/tpm2-00.permall`, 'LIVE');
    dirOnServer('/etc/libvirt/qemu/swtpm/tpm-states');
    const targetDir = await tpmDirFor(deps, manifestWith({ version: '2.0', dir: VAR_LIB, source: null }), U);
    expect(targetDir).toBe(VAR_LIB);
    const from = stateFolder(NVRAM_BYTES, TPM_BYTES);
    await putSmallFiles(deps, [tpmEntry(TPM_BYTES.length, VAR_LIB)], from, { targetDir: targetDir! });
    expect(fs.readFileSync(fake.serverPath(`${VAR_LIB}/tpm2-00.permall`))).toEqual(TPM_BYTES);
    expect(fs.existsSync(fake.serverPath(`/etc/libvirt/qemu/swtpm/tpm-states/${U}`))).toBe(false);
    // The next backup reads the state from where it was put back.
    expect((await locateSmallFiles(deps, facts({ nvram: null }))).tpm?.dir).toBe(VAR_LIB);
    expect(fake.pools()).toEqual([]);
  });

  it('a volume gone since locate is changed by the list, not by the kind of the error', async () => {
    await plant(NVRAM, NVRAM_BYTES);
    const located = await locateSmallFiles(deps, facts({ tpm: null }));
    // Still there: the failed of vol-info (the real engine's answer) goes on as failed.
    fake.failNext('vol-info', 'failed');
    const err = await fetchSmallFiles(deps, located, metaDir).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: 'failed', kind: 'nvram' });
    expect((err as Error).cause).toMatchObject({ kind: 'failed' });
    // Really gone, and libvirt says only failed: changed.
    fs.rmSync(fake.serverPath(NVRAM));
    fake.failNext('vol-info', 'failed');
    await expect(fetchSmallFiles(deps, located, metaDir)).rejects.toMatchObject({ reason: 'changed', kind: 'nvram' });
    expect(fs.readdirSync(metaDir)).toEqual([]);
    expect(fake.pools()).toEqual([]);
  });

  it('a pool already gone when pool-remove fails is not tried again and not logged', async () => {
    await plant(NVRAM, NVRAM_BYTES);
    let removes = 0;
    const engine = engineWith({
      poolRemove: async (pool: TempPool, options: { undefine: boolean }) => {
        removes += 1;
        await fake.poolRemove(pool, options);
        throw new VirshError('pool-remove', 'failed');
      },
    });
    await locateSmallFiles({ engine, log: (line) => lines.push(line), metaRoot: root }, facts({ tpm: null }));
    expect(removes).toBe(1);
    expect(lines).toEqual([]);
    expect(fake.pools()).toEqual([]);
  });

  it('fetch and put refuse a folder outside META_ROOT before anything is touched', async () => {
    await plant(NVRAM, 'old nvram');
    dirOnServer(TPM_STATES);
    const located = await locateSmallFiles(deps, facts({ tpm: null }));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-small-outside-'));
    try {
      fake.calls.length = 0;
      await expect(fetchSmallFiles(deps, located, outside)).rejects.toMatchObject({ reason: 'failed', kind: 'nvram' });
      expect(fake.calls).toEqual([]);
      expect(fs.readdirSync(outside)).toEqual([]);
      fs.mkdirSync(path.join(outside, 'tpm'));
      fs.writeFileSync(path.join(outside, 'nvram.fd'), NVRAM_BYTES);
      fs.writeFileSync(path.join(outside, 'tpm', 'tpm2-00.permall'), TPM_BYTES);
      const entries = [nvramEntry(NVRAM_BYTES.length), tpmEntry(TPM_BYTES.length)];
      for (const fromDir of [outside, path.join(root, '..', path.basename(outside))]) {
        await expect(putSmallFiles(deps, entries, fromDir, { targetDir: TPM_STATES })).rejects.toMatchObject({ reason: 'failed', kind: 'nvram' });
      }
      expect(fake.calls).toEqual([]);
      expect(fs.readFileSync(fake.serverPath(NVRAM), 'utf8')).toBe('old nvram');
      expect(fake.pools()).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('Unraid\'s snapshot file never fails a VM', async () => {
    const db = '/etc/libvirt/qemu/snapshotdb/Windows 11/snapshots.db';
    await plant(NVRAM, NVRAM_BYTES);
    await plant(`${TPM_STATES}/tpm2-00.permall`, TPM_BYTES);
    await plant(db, 'db');
    const located = await locateSmallFiles(deps, facts());
    const tooBig = engineWith({
      volInfo: async (pool: TempPool, name: string, signal?: AbortSignal) => {
        const info = await fake.volInfo(pool, name, signal);
        return name === 'snapshots.db' ? { ...info, sizeBytes: 9 * MIB } : info;
      },
    });
    const kept = await fetchSmallFiles({ ...deps, engine: tooBig }, located, metaDir);
    expect(kept.map((f) => f.kind)).toEqual(['nvram', 'tpm']);
    expect(fs.readdirSync(metaDir).sort()).toEqual(['nvram.fd', 'tpm']);
    expect(lines).toEqual(['vm small files: the snapshot file of Unraid is not saved (too_big)']);

    fs.rmSync(metaDir, { recursive: true });
    fs.mkdirSync(metaDir);
    const failing = engineWith({
      volDownload: async (pool: TempPool, name: string, to: string, signal?: AbortSignal) => {
        if (name === 'snapshots.db') throw new VirshError('vol-download', 'failed', 'Windows 11 UB-TEST-NVRAM-GEHEIM');
        await fake.volDownload(pool, name, to, signal);
      },
    });
    const kept2 = await fetchSmallFiles({ ...deps, engine: failing }, located, metaDir);
    expect(kept2.map((f) => f.kind)).toEqual(['nvram', 'tpm']);
    // The folder snapshots/ that this call made is gone again.
    expect(fs.readdirSync(metaDir).sort()).toEqual(['nvram.fd', 'tpm']);
    expect(lines.at(-1)).toBe('vm small files: the snapshot file of Unraid is not saved (failed)');

    // An abort still goes on.
    fs.rmSync(metaDir, { recursive: true });
    fs.mkdirSync(metaDir);
    const abort = new AbortController();
    const aborting = engineWith({
      volDownload: async (pool: TempPool, name: string, to: string, signal?: AbortSignal) => {
        if (name === 'snapshots.db') { abort.abort(new Error('stopped')); throw new VirshError('vol-download', 'failed'); }
        await fake.volDownload(pool, name, to, signal);
      },
    });
    await expect(fetchSmallFiles({ ...deps, engine: aborting }, located, metaDir, abort.signal)).rejects.toThrow();
    expect(fake.pools()).toEqual([]);
  });

  it('a TPM folder outside the known places must exist; nothing is built from its parent', async () => {
    const dir = '/mnt/user/system/tpm/win11';
    dirOnServer('/mnt/user/system/tpm');
    const from = stateFolder(NVRAM_BYTES, TPM_BYTES);
    await expect(putSmallFiles(deps, [tpmEntry(TPM_BYTES.length, dir)], from, { targetDir: dir }))
      .rejects.toMatchObject({ reason: 'failed', kind: 'tpm' });
    expect(fake.calls.some((c) => c.startsWith('pool-define-build'))).toBe(false);
    expect(fs.existsSync(fake.serverPath(dir))).toBe(false);
    expect(fake.pools()).toEqual([]);
  });

  it('a failed fetch removes the folders it made, so a second fetch works', async () => {
    await plant(`${TPM_STATES}/tpm2-00.permall`, TPM_BYTES);
    await plant('/etc/libvirt/qemu/snapshotdb/Windows 11/snapshots.db', 'db');
    const located = await locateSmallFiles(deps, facts({ nvram: null }));
    fake.failNext('vol-download', 'failed');
    await expect(fetchSmallFiles(deps, located, metaDir)).rejects.toMatchObject({ reason: 'failed', kind: 'tpm' });
    expect(fs.readdirSync(metaDir)).toEqual([]);
    expect((await fetchSmallFiles(deps, located, metaDir)).map((f) => f.kind)).toEqual(['tpm', 'snapshotdb']);
    // A folder snapshots/ that was there before (writeSnapshots) stays with its files.
    fs.rmSync(metaDir, { recursive: true });
    fs.mkdirSync(path.join(metaDir, 'snapshots'), { recursive: true });
    fs.writeFileSync(path.join(metaDir, 'snapshots', '1.xml'), '<domainsnapshot/>');
    fake.failNext('vol-download', 'failed');
    expect(await fetchSmallFiles(deps, { ...located, tpm: null }, metaDir)).toEqual([]);
    expect(fs.readdirSync(path.join(metaDir, 'snapshots'))).toEqual(['1.xml']);
  });

  it('put refuses a bad serverPath or targetDir and touches nothing', async () => {
    await plant(NVRAM, 'old nvram');
    dirOnServer(TPM_STATES);
    const from = stateFolder(NVRAM_BYTES, TPM_BYTES);
    const badPaths = [
      'etc/libvirt/qemu/nvram/x.fd', '/etc/libvirt/qemu/../nvram/x.fd', '/etc/libvirt/qemu/nvram/x.fd/',
      '/etc/libvirt/qemu/nvram/', '/', '//etc/libvirt/qemu/nvram/x.fd', '/etc/libvirt/qemu/nvram/./x.fd', '',
    ];
    for (const serverPath of badPaths) {
      await expect(putSmallFiles(deps, [{ ...nvramEntry(NVRAM_BYTES.length), serverPath }], from, null))
        .rejects.toMatchObject({ reason: 'failed', kind: 'nvram' });
    }
    for (const targetDir of ['relative/tpm2', `/etc/libvirt/qemu/swtpm/tpm-states/${U}/../x`, `${TPM_STATES}/`, '', '/']) {
      await expect(putSmallFiles(deps, [nvramEntry(NVRAM_BYTES.length), tpmEntry(TPM_BYTES.length)], from, { targetDir }))
        .rejects.toMatchObject({ reason: 'failed', kind: 'tpm' });
    }
    expect(fake.calls).toEqual([]);
    expect(fs.readFileSync(fake.serverPath(NVRAM), 'utf8')).toBe('old nvram');
    expect(fake.pools()).toEqual([]);
  });

  it('an abort during vol-download, vol-create or vol-upload leaves no pool and no half-written local file', async () => {
    await plant(NVRAM, 'old nvram');
    await plant(`${TPM_STATES}/tpm2-00.permall`, TPM_BYTES);
    const located = await locateSmallFiles(deps, facts());
    const abortDuring = async (op: string, run: (signal: AbortSignal) => Promise<unknown>): Promise<void> => {
      const abort = new AbortController();
      const reached = (): number => fake.calls.filter((call) => call.startsWith(`${op} `)).length;
      const before = reached();
      fake.hangNext(op);
      const pending = run(abort.signal);
      // Until the call hangs, not after a fixed time: on a slow disk an abort after 10 ms came before the call, while
      // the local file was still being made, and that is another moment than the one this test is about.
      await vi.waitFor(() => expect(reached()).toBe(before + 1));
      abort.abort(new Error('stopped'));
      await expect(pending).rejects.toThrow('stopped');
      expect(fake.pools()).toEqual([]);
    };
    // vol-download of the NVRAM, then of the TPM file (the NVRAM is fetched whole by then).
    await abortDuring('vol-download', (signal) => fetchSmallFiles(deps, located, metaDir, signal));
    expect(fs.readdirSync(metaDir)).toEqual([]);
    await abortDuring('vol-download', (signal) => fetchSmallFiles(deps, { ...located, nvram: null }, metaDir, signal));
    expect(fs.readdirSync(metaDir)).toEqual([]);

    // Put: after an abort in vol-create the old NVRAM is deleted and no new one made; after an abort in vol-upload
    // the new volume stands empty (with real libvirt: zeros of the manifest's size). The caller keeps the VM off.
    const from = stateFolder(NVRAM_BYTES, TPM_BYTES);
    await abortDuring('vol-create', (signal) => putSmallFiles(deps, [nvramEntry(NVRAM_BYTES.length)], from, null, signal));
    expect(fs.existsSync(fake.serverPath(NVRAM))).toBe(false);
    await abortDuring('vol-upload', (signal) => putSmallFiles(deps, [nvramEntry(NVRAM_BYTES.length)], from, null, signal));
    expect(fs.readFileSync(fake.serverPath(NVRAM)).length).toBe(0);
    // The state's own files are untouched; a put without an abort then succeeds.
    await putSmallFiles(deps, [nvramEntry(NVRAM_BYTES.length)], from, null);
    expect(fs.readFileSync(fake.serverPath(NVRAM))).toEqual(NVRAM_BYTES);
    expect(fake.pools()).toEqual([]);
  });
});

function manifestWith(tpm: VmManifest['tpm']): VmManifest {
  return {
    version: 1, app: '1.3.0', createdAt: '2026-12-04T00:00:00Z', name: 'Windows 11', uuid: U, autostart: false,
    wasRunning: true, disks: [], smallFiles: [], tpm, snapshots: [],
  };
}
