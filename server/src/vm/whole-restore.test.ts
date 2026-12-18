import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepCode, StepLevel } from '../api-types.ts';
import { SKIP_MARKER } from '../fs/paths.ts';
import { LIMITS } from '../limits.ts';
import { ResticError, type DumpCall, type RepoAccess, type ResticClient, type RestoreOutcome } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { VmStore } from '../store/vms.ts';
import { FakeVm } from './fake.ts';
import type { VmManifest } from './manifest.ts';
import type { VmHoldRecord } from './types.ts';
import {
  applyVmWhole, closeVmRestoreMemo, readVmRestoreMemo, REAL_VM_DISK, undoInterruptedVmRestore, VM_RESTORE_SETTING,
  type VmApplyDeps, type VmApplyEnd, type VmApplyPlan, type VmRestoreDisk, type VmRestoreMemo,
} from './whole-restore.ts';

// The disk is a test folder below the system's temp folder; restic is a stand-in that writes the state's files (or
// throws); libvirt is the FakeVm with its own server folder (VP32). Every test works only in folders it made.

const U = '0d6a3c1e-2b4f-4c5d-8e9f-1a2b3c4d5e6f';
const RUN = '7f3e9a10-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const HELPER = '.ub-zurueck-7f3e9a10';
const STATE_ID = 'a'.repeat(64);
const REPO: RepoAccess = { location: '/nicht/benutzt', passwordFile: '/nicht/benutzt' };
const SECRET = 'ub-test-geheim-1';
const NVRAM_BYTES = Buffer.from('UB-TEST-NVRAM-GEHEIM');
const TPM_BYTES = Buffer.from('UB-TEST-TPM-GEHEIM');
const SECRETS = [SECRET, NVRAM_BYTES.toString(), TPM_BYTES.toString()];
const NVRAM_AT = `/etc/libvirt/qemu/nvram/${U}_VARS-pure-efi.fd`;
const TPM_STATES = '/etc/libvirt/qemu/swtpm/tpm-states';
const TPM_DIR = `${TPM_STATES}/${U}/tpm2`;
const XML = `<domain type='kvm'><name>Windows 11</name><uuid>${U}</uuid><devices><graphics type='vnc' port='-1' passwd='${SECRET}'/></devices></domain>`;
const AT = new Date('2026-12-05T10:12:30.000Z');
/** The VM as the check found it: off. */
const OFF_TODAY = { uuid: U, name: 'Windows 11', state: 'shut off', persistent: true, autostart: false, managedSave: false } as const;
/** What restic says of a remote target; never stored, answered or logged. */
const REMOTE_TEXT = `Fatal: unable to open repository at sftp:ub-test@192.168.1.20: ${SECRET}`;

/** A link that needs no rights on Windows (a junction to a folder) where a link to a file cannot be made. */
function linkAt(target: string, at: string): void {
  try {
    fs.symlinkSync(target, at, 'file');
  } catch {
    const dir = `${target}.ordner`;
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(dir, at, 'junction');
  }
}

interface Step { level: StepLevel; code: StepCode; data: Record<string, string | number | null> | undefined; detail: string | null | undefined }

interface World {
  tmp: string;
  dataRoot: string;
  vmDir: string;
  disk1: string;
  disk2: string;
  metaRoot: string;
  db: DatabaseSync;
  settings: SettingsStore;
  vms: VmStore;
  items: ItemStore;
  runs: RunStore;
  units: StoppedUnitStore;
  itemId: string;
  fake: FakeVm;
  /** What the state holds, by its path in the tree. */
  state: Map<string, Buffer>;
  steps: Step[];
  lines: string[];
  /** Everything in order: memo writes, restic, disk and libvirt calls. */
  timeline: string[];
  restores: { treeRoot: string; includes: string[]; target: string; overwrite: string; sparse: boolean | undefined; finalsThen: string[] }[];
  renames: [string, string][];
  removed: string[];
  /** Called by the stand-in before it writes the file `name`; may throw. */
  beforeRestore: (name: string, signal: AbortSignal | undefined) => void;
  /** What the stand-in answers after it wrote the file `name` (default: one file restored, none failed). */
  outcomeOf: (name: string, outcome: RestoreOutcome) => RestoreOutcome;
  beforeRename: (from: string, to: string) => void;
  beforeRm: (p: string) => void;
  /** Called right after each memo write. */
  afterMemo: (memo: VmRestoreMemo) => void;
  record: VmHoldRecord;
  disk: VmRestoreDisk;
  restic: Pick<ResticClient, 'restore' | 'dump'>;
  manifest: VmManifest;
  deps(over?: Partial<VmApplyDeps>): VmApplyDeps;
  plan(over?: Partial<VmApplyPlan>): VmApplyPlan;
  close(): void;
}

function makeWorld(): World {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vm-whole-')));
  const dataRoot = path.join(tmp, 'mnt');
  // A pool path is the real place already (VP26): /mnt/cache/domains/Windows 11/vdisk1.img.
  const vmDir = path.join(dataRoot, 'cache', 'domains', 'Windows 11');
  const disk1 = path.join(vmDir, 'vdisk1.img');
  const disk2 = path.join(vmDir, 'vdisk2.img');
  const metaRoot = path.join(tmp, 'shm');
  fs.mkdirSync(vmDir, { recursive: true });
  fs.writeFileSync(disk1, 'heute eins');
  fs.writeFileSync(disk2, 'heute zwei');
  const serverRoot = path.join(tmp, 'server');
  const db = openDatabase(path.join(tmp, 'config'));
  const settings = new SettingsStore(db);
  const items = new ItemStore(db, () => AT);
  const vms = new VmStore(db, items, new AreaStore(db), settings, () => AT);
  const runs = new RunStore(db, () => AT);
  const units = new StoppedUnitStore(db, () => AT);
  const itemId = vms.ensureItem(U, 'Windows 11').id;
  const fake = new FakeVm({ vms: [{ uuid: U, name: 'Windows 11', state: 'shut off', xml: XML, autostart: false }], serverRoot });
  // The server today: the NVRAM file and the TPM folder are there.
  fs.mkdirSync(fake.serverPath(path.posix.dirname(NVRAM_AT)), { recursive: true });
  fs.writeFileSync(fake.serverPath(NVRAM_AT), 'altes nvram');
  fs.mkdirSync(fake.serverPath(TPM_DIR), { recursive: true });
  fs.writeFileSync(fake.serverPath(`${TPM_DIR}/tpm2-00.permall`), 'alter tpm');

  const stand1 = Buffer.from('stand eins aus dem Backup');
  const stand2 = Buffer.from('stand zwei aus dem Backup!');
  const metaInState = (rel: string) => treePathOf(path.join(metaRoot, 'vm', U, ...rel.split('/')));
  const state = new Map<string, Buffer>([
    [treePathOf(disk1), stand1], [treePathOf(disk2), stand2],
    [metaInState('vm.xml'), Buffer.from(XML)], [metaInState('nvram.fd'), NVRAM_BYTES], [metaInState('tpm/tpm2-00.permall'), TPM_BYTES],
  ]);
  const manifest: VmManifest = {
    version: 1, app: 'test', createdAt: '2026-12-01T03:00:00.000Z', name: 'Windows 11', uuid: U, autostart: true, wasRunning: true,
    disks: [
      { target: 'hdc', path: disk1, format: 'raw', chain: [{ path: disk1, format: 'raw', sizeBytes: stand1.length, allocatedBytes: null, virtualBytes: null }] },
      { target: 'hdd', path: disk2, format: 'raw', chain: [{ path: disk2, format: 'raw', sizeBytes: stand2.length, allocatedBytes: null, virtualBytes: null }] },
    ],
    smallFiles: [
      { kind: 'nvram', serverPath: NVRAM_AT, file: 'nvram.fd', sizeBytes: NVRAM_BYTES.length, owner: 0, group: 0, mode: '0600' },
      { kind: 'tpm', serverPath: `${TPM_DIR}/tpm2-00.permall`, file: 'tpm/tpm2-00.permall', sizeBytes: TPM_BYTES.length, owner: 59, group: 0, mode: '0600' },
    ],
    tpm: { version: '2.0', dir: TPM_DIR, source: null },
    snapshots: [],
  };

  const world: World = {
    tmp, dataRoot, vmDir, disk1, disk2, metaRoot, db, settings, vms, items, runs, units, itemId, fake, state, manifest,
    steps: [], lines: [], timeline: [], restores: [], renames: [], removed: [],
    beforeRestore: () => undefined, outcomeOf: (_name, outcome) => outcome, beforeRename: () => undefined, beforeRm: () => undefined, afterMemo: () => undefined,
    record: {
      step: (level, code, _name, data, detail) => void world.steps.push({ level, code, data, detail }),
      phase: () => undefined,
    },
    disk: {
      ...REAL_VM_DISK,
      rename: async (from, to) => {
        world.timeline.push(`rename ${path.basename(to)}`);
        world.renames.push([from, to]);
        world.beforeRename(from, to);
        await REAL_VM_DISK.rename(from, to);
      },
      rm: async (p) => {
        world.timeline.push(`rm ${path.basename(p)}`);
        world.removed.push(p);
        world.beforeRm(p);
        await REAL_VM_DISK.rm(p);
      },
    },
    restic: {
      restore: vi.fn(async (_repo, _id, treeRoot, includes, target, overwrite, opts, signal): Promise<RestoreOutcome> => {
        const name = includes[0]!.slice(1);
        world.timeline.push(`restore ${name}`);
        world.restores.push({
          treeRoot, includes, target, overwrite, sparse: opts.sparse,
          finalsThen: [disk1, disk2].map((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '(fehlt)')),
        });
        world.beforeRestore(name, signal);
        if (signal?.aborted) throw signal.reason;
        const bytes = world.state.get(`${treeRoot}${includes[0]}`);
        if (bytes === undefined) throw new ResticError('restore', 'other', 1, REMOTE_TEXT);
        fs.writeFileSync(path.join(target, name), bytes, { flag: 'wx' });
        return world.outcomeOf(name, { restored: 1, kept: 0, bytes: bytes.length, failed: [], failedCount: 0 });
      }) as ResticClient['restore'],
      dump: vi.fn((_repo, _id, treePath): DumpCall => {
        const bytes = world.state.get(treePath);
        if (bytes !== undefined) return { stream: Readable.from([bytes]), done: Promise.resolve() };
        const done = Promise.reject(new ResticError('dump', 'other', 1, REMOTE_TEXT));
        done.catch(() => undefined);
        return { stream: Readable.from([]), done };
      }) as ResticClient['dump'],
    },
    deps: (over = {}) => ({
      restic: world.restic, repo: REPO, settings, vms, engine: fake, dataRoot, metaRoot, limits: LIMITS,
      log: (line) => void world.lines.push(line), now: () => AT, disk: world.disk, targetKind: 'local', checkTmpfs: false, ...over,
    }),
    plan: (over = {}) => ({
      uuid: U, name: 'Windows 11', itemId, stateId: STATE_ID, manifest, vmToday: OFF_TODAY,
      files: [
        { statePath: disk1, realPath: disk1, drive: path.join(dataRoot, 'cache'), existsNow: true, allocatedBytes: stand1.length, sizeBytes: stand1.length },
        { statePath: disk2, realPath: disk2, drive: path.join(dataRoot, 'cache'), existsNow: true, allocatedBytes: stand2.length, sizeBytes: stand2.length },
      ],
      way: 'beside', defineFromState: false, ...over,
    }),
    close: () => {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
  // Every memo write in the timeline: its phase and the phases of its files.
  const set = settings.set.bind(settings);
  vi.spyOn(settings, 'set').mockImplementation((key, value) => {
    set(key, value);
    if (key === VM_RESTORE_SETTING) {
      let memo: VmRestoreMemo;
      try {
        memo = JSON.parse(value) as VmRestoreMemo;
      } catch {
        return;
      }
      if (!Array.isArray(memo.files)) return;
      world.timeline.push(`memo ${memo.phase} ${memo.files.map((f) => f.phase).join(',')}`);
      world.afterMemo(memo);
    }
  });
  for (const op of ['removeLeftoverPools', 'volUpload', 'define', 'setAutostart'] as const) {
    const real = (fake[op] as (...args: unknown[]) => Promise<unknown>).bind(fake);
    vi.spyOn(fake as unknown as Record<typeof op, (...args: unknown[]) => Promise<unknown>>, op).mockImplementation(async (...args: unknown[]) => {
      world.timeline.push(op);
      return real(...args);
    });
  }
  return world;
}

let w: World;

beforeEach(() => {
  w = makeWorld();
});
afterEach(() => {
  vi.restoreAllMocks();
  w.close();
});

function apply(over: Partial<VmApplyPlan> = {}, deps: Partial<VmApplyDeps> = {}, signal = new AbortController().signal): Promise<VmApplyEnd> {
  return applyVmWhole(w.deps(deps), w.plan(over), { runId: RUN, record: w.record }, signal);
}

/** The helper folder of a file of the plan: its own, named by its position (vdisk1 is the first file, vdisk2 the second). */
function helperOf(file: string, n = path.basename(file) === 'vdisk2.img' ? 2 : 1): string {
  return path.join(path.dirname(file), `${HELPER}-${n}`);
}

function serverFile(p: string): string {
  return fs.readFileSync(w.fake.serverPath(p), 'utf8');
}

/** The VM as it was before: old files, no helper folder, no memo, no restore folder, the server's small files. */
function expectUnchanged(): void {
  expect(fs.readFileSync(w.disk1, 'utf8')).toBe('heute eins');
  expect(fs.readFileSync(w.disk2, 'utf8')).toBe('heute zwei');
  expect(fs.existsSync(helperOf(w.disk1))).toBe(false);
  expect(w.renames).toEqual([]);
  expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
  expect(fs.existsSync(path.join(w.metaRoot, 'vm-restore', U))).toBe(false);
  expect(serverFile(NVRAM_AT)).toBe('altes nvram');
  expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBeNull();
}

function expectNoSecretAnywhere(end: unknown): void {
  const seen = [
    JSON.stringify(end), JSON.stringify(w.steps), w.lines.join('\n'), w.fake.calls.join('\n'),
    JSON.stringify(w.restores), w.settings.get(VM_RESTORE_SETTING) ?? '', JSON.stringify(w.runs.list(50)),
  ].join('\n');
  for (const secret of [...SECRETS, REMOTE_TEXT, '192.168.1.20']) expect(seen).not.toContain(secret);
}

describe('applyVmWhole: beside', () => {
  it('beside: all files restored into the helper first, then renamed; the old VM untouched until the first rename', async () => {
    const end = await apply();
    expect(end).toEqual({ kind: 'done', defined: false });
    // Both restored before any rename, each into the helper folder beside its place, sparse, never overwriting.
    expect(w.timeline.filter((t) => t.startsWith('restore') || t.startsWith('rename'))).toEqual([
      'restore vdisk1.img', 'restore vdisk2.img', 'rename vdisk1.img', 'rename vdisk2.img',
    ]);
    for (const r of w.restores) {
      expect(r.target).toBe(helperOf(r.includes[0] === '/vdisk1.img' ? w.disk1 : w.disk2));
      expect(r.overwrite).toBe('never');
      expect(r.sparse).toBe(true);
      expect(r.finalsThen).toEqual(['heute eins', 'heute zwei']);
    }
    expect(w.restores.map((r) => [r.treeRoot, r.includes])).toEqual([
      [treePathOf(w.vmDir), ['/vdisk1.img']], [treePathOf(w.vmDir), ['/vdisk2.img']],
    ]);
    expect(fs.readFileSync(w.disk1, 'utf8')).toBe('stand eins aus dem Backup');
    expect(fs.readFileSync(w.disk2, 'utf8')).toBe('stand zwei aus dem Backup!');
    expect(fs.readdirSync(w.vmDir).sort()).toEqual(['vdisk1.img', 'vdisk2.img']);
    expect(readVmRestoreMemo(w.settings)).toBeNull();
    expect(fs.existsSync(path.join(w.metaRoot, 'vm-restore', U))).toBe(false);
    expect(serverFile(NVRAM_AT)).toBe(NVRAM_BYTES.toString());
    expect(serverFile(`${TPM_DIR}/tpm2-00.permall`)).toBe(TPM_BYTES.toString());
    expect(w.fake.calls).not.toContain('define');
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBeNull();
  });

  it('clears restore_incomplete_at when it is done', async () => {
    w.vms.markRestoreIncomplete(w.itemId, '2026-12-01T00:00:00.000Z');
    expect(await apply()).toEqual({ kind: 'done', defined: false });
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBeNull();
  });

  it('swap renames only from the helper folder of the memo onto the checked real place', async () => {
    // Files of the same name elsewhere: another VM's folder and a folder above dataRoot.
    const otherDir = path.join(w.dataRoot, 'cache', 'domains', 'Ubuntu Server');
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, 'vdisk1.img'), 'andere vm');
    fs.writeFileSync(path.join(w.tmp, 'vdisk1.img'), 'oberhalb');
    let memoAtRename: VmRestoreMemo | null = null;
    w.beforeRename = () => {
      memoAtRename ??= readVmRestoreMemo(w.settings);
    };
    expect((await apply()).kind).toBe('done');
    expect(w.renames).toEqual([
      [path.join(helperOf(w.disk1), 'vdisk1.img'), w.disk1],
      [path.join(helperOf(w.disk2), 'vdisk2.img'), w.disk2],
    ]);
    const memo = memoAtRename as VmRestoreMemo | null;
    expect(memo?.files.map((f) => [f.temp, f.final])).toEqual(w.renames);
    expect(fs.readFileSync(path.join(otherDir, 'vdisk1.img'), 'utf8')).toBe('andere vm');
    expect(fs.readFileSync(path.join(w.tmp, 'vdisk1.img'), 'utf8')).toBe('oberhalb');
  });

  it('a link appearing at the place between check and swap: left untouched, untouched end', async () => {
    const elsewhere = path.join(w.tmp, 'fremd.img');
    fs.writeFileSync(elsewhere, 'fremde datei');
    w.beforeRestore = (name) => {
      if (name !== 'vdisk2.img') return;
      fs.rmSync(w.disk1);
      linkAt(elsewhere, w.disk1);
    };
    const end = await apply();
    expect(end).toEqual({ kind: 'untouched' });
    expect(w.renames).toEqual([]);
    expect(fs.lstatSync(w.disk1).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('fremde datei');
    expect(fs.readFileSync(w.disk2, 'utf8')).toBe('heute zwei');
    expect(fs.existsSync(helperOf(w.disk1))).toBe(false);
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
    expect(w.steps.map((s) => s.code)).toEqual(['whole_restore_changed']);
    // The log says why, never where.
    expect(w.lines.some((l) => l.includes('PlaceRefused a link'))).toBe(true);
    expect(w.lines.join('\n')).not.toContain(w.tmp);
  });

  it('restic names a failed file: it is never swapped in, untouched', async () => {
    w.outcomeOf = (name, outcome) => (name === 'vdisk2.img' ? { ...outcome, failedCount: 1 } : outcome);
    expect(await apply()).toEqual({ kind: 'untouched' });
    expectUnchanged();
    expect(w.steps.map((s) => s.code)).toEqual(['restore_failed']);
  });

  it('a restored file of another size than the manifest says is never swapped in', async () => {
    w.state.set(treePathOf(w.disk2), Buffer.from('kurz'));
    expect(await apply()).toEqual({ kind: 'untouched' });
    expectUnchanged();
  });

  it('the restored file is looked at again right before its rename: changed after the first rename, it is not swapped in', async () => {
    w.beforeRename = (_from, to) => {
      if (to === w.disk1) fs.writeFileSync(path.join(helperOf(w.disk2), 'vdisk2.img'), 'kurz');
    };
    const end = await apply();
    expect(end).toEqual({ kind: 'left_off', back: ['vdisk1.img'], notYet: ['vdisk2.img'], tpmFailed: false });
    expect(w.renames.map(([, to]) => to)).toEqual([w.disk1]);
    expect(fs.readFileSync(w.disk2, 'utf8')).toBe('heute zwei');
  });

  it('a failed first rename with nothing changed: untouched, helpers gone, memo cleared, no mark', async () => {
    w.beforeRename = (_from, to) => {
      if (to === w.disk1) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
    };
    expect(await apply()).toEqual({ kind: 'untouched' });
    expect(fs.readFileSync(w.disk1, 'utf8')).toBe('heute eins');
    expect(fs.readFileSync(w.disk2, 'utf8')).toBe('heute zwei');
    expect(fs.readdirSync(w.vmDir).sort()).toEqual(['vdisk1.img', 'vdisk2.img']);
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBeNull();
    expect(w.fake.calls).toEqual([]);
  });

  it('a rename that threw after it happened (its temp gone) counts: left_off', async () => {
    w.beforeRename = (from, to) => {
      if (to !== w.disk1) return;
      fs.renameSync(from, to);
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    };
    const end = await apply();
    expect(end).toEqual({ kind: 'left_off', back: ['vdisk1.img'], notYet: ['vdisk2.img'], tpmFailed: false });
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
  });

  it('a check in the swap that runs into its time limit is tried again before it counts as a failure', async () => {
    let slow = 0;
    w.beforeRename = (_from, to) => {
      if (to === w.disk1) slow = 3;
    };
    w.disk.lstat = async (p) => {
      if (slow > 0) {
        slow -= 1;
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      return REAL_VM_DISK.lstat(p);
    };
    expect(await apply({}, { limits: { ...LIMITS, fileAccessMs: 100 } })).toEqual({ kind: 'done', defined: false });
    expect(fs.readFileSync(w.disk2, 'utf8')).toBe('stand zwei aus dem Backup!');
  });

  it('a link on the way to the place before the swap: untouched, nothing deleted through it', async () => {
    const real = path.join(w.dataRoot, 'cache', 'domains', 'echt');
    w.beforeRestore = (name) => {
      if (name !== 'vdisk2.img') return;
      fs.renameSync(w.vmDir, real);
      fs.symlinkSync(real, w.vmDir, 'junction');
    };
    expect(await apply()).toEqual({ kind: 'untouched' });
    expect(w.renames).toEqual([]);
    expect(fs.readFileSync(path.join(real, 'vdisk1.img'), 'utf8')).toBe('heute eins');
    // The helper is reached only through the link now: it stays, with what restic wrote.
    expect(fs.readdirSync(path.join(real, `${HELPER}-1`))).toEqual(['vdisk1.img']);
    expect(fs.readdirSync(path.join(real, `${HELPER}-2`))).toEqual(['vdisk2.img']);
    expect(w.removed).toEqual([]);
    fs.rmSync(w.vmDir);
  });

  it('restic fails for the second file: helper removed, untouched', async () => {
    w.state.delete(treePathOf(w.disk2));
    const end = await apply();
    expect(end).toEqual({ kind: 'untouched' });
    expectUnchanged();
    expect(w.steps).toEqual([{ level: 'error', code: 'restore_failed', data: { reason: 'other' }, detail: null }]);
    expectNoSecretAnywhere(end);
  });

  it('cancel during restore: untouched', async () => {
    const cancel = new AbortController();
    w.beforeRestore = (name) => {
      if (name === 'vdisk2.img') cancel.abort(new Error('abgebrochen'));
    };
    expect(await apply({}, {}, cancel.signal)).toEqual({ kind: 'untouched' });
    expectUnchanged();
    expect(w.steps).toEqual([]);
  });

  it('cancel during swap: waits until all are swapped and goes on', async () => {
    const cancel = new AbortController();
    w.beforeRename = () => cancel.abort(new Error('abgebrochen'));
    const end = await apply({ defineFromState: true }, {}, cancel.signal);
    expect(end).toEqual({ kind: 'done', defined: true });
    expect(w.renames).toHaveLength(2);
    expect(fs.readFileSync(w.disk2, 'utf8')).toBe('stand zwei aus dem Backup!');
    expect(serverFile(NVRAM_AT)).toBe(NVRAM_BYTES.toString());
    expect(w.fake.calls).toContain('define');
    expect(readVmRestoreMemo(w.settings)).toBeNull();
  });

  it('a link at the second place after the first rename: left_off, the link and its target untouched', async () => {
    const elsewhere = path.join(w.tmp, 'fremd.img');
    fs.writeFileSync(elsewhere, 'fremde datei');
    w.beforeRename = (_from, to) => {
      if (to !== w.disk1) return;
      fs.rmSync(w.disk2);
      linkAt(elsewhere, w.disk2);
    };
    const end = await apply();
    expect(end).toEqual({ kind: 'left_off', back: ['vdisk1.img'], notYet: ['vdisk2.img'], tpmFailed: false });
    expect(w.renames.map(([, to]) => to)).toEqual([w.disk1]);
    expect(fs.lstatSync(w.disk2).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('fremde datei');
  });

  it('a failure of the second rename: left_off, the first back, the second not yet; the memo stays for the caller', async () => {
    w.beforeRename = (_from, to) => {
      if (to === w.disk2) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    };
    const end = await apply();
    expect(end).toEqual({ kind: 'left_off', back: ['vdisk1.img'], notYet: ['vdisk2.img'], tpmFailed: false });
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
    // The memo says what the disk said before the helper went: the second file is not back.
    expect(readVmRestoreMemo(w.settings)?.files.map((f) => f.phase)).toEqual(['swapped', 'planned']);
    // The helper folder and the restore folder go anyway.
    expect(fs.existsSync(helperOf(w.disk1))).toBe(false);
    expect(fs.existsSync(path.join(w.metaRoot, 'vm-restore', U))).toBe(false);
    // A second restore waits for the caller to close the memo (the log names the memo's VM); then it may run.
    expect(await apply()).toEqual({ kind: 'untouched' });
    expect(w.lines.some((l) => l.includes('„Windows 11“') && l.includes('nicht abgeschlossen'))).toBe(true);
    closeVmRestoreMemo(w.settings);
    w.beforeRename = () => undefined;
    expect((await apply()).kind).toBe('done');
  });
});

describe('applyVmWhole: a VM started while it runs (B1)', () => {
  it('started between restic and the swap (beside): untouched, started, every file as before, the VM left running', async () => {
    w.beforeRestore = (name) => {
      if (name === 'vdisk2.img') w.fake.set(U, { state: 'running' });
    };
    expect(await apply()).toEqual({ kind: 'untouched', started: true });
    expectUnchanged();
    expect(fs.readdirSync(w.vmDir).sort()).toEqual(['vdisk1.img', 'vdisk2.img']);
    expect(w.fake.vm(U).state).toBe('running');
    expect(w.fake.calls.filter((c) => /^(shutdown|destroy)/.test(c))).toEqual([]);
  });

  it('started between the swap and the small files: left_off, started, the small files not touched', async () => {
    w.beforeRename = (_from, to) => {
      if (to === w.disk2) w.fake.set(U, { state: 'running' });
    };
    const end = await apply();
    expect(end).toEqual({ kind: 'left_off', back: ['vdisk1.img', 'vdisk2.img'], notYet: [], tpmFailed: false, started: true });
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
    expect(serverFile(NVRAM_AT)).toBe('altes nvram');
    expect(w.timeline).not.toContain('volUpload');
  });

  it('delete_first, started during restic: left_off, started, the deleted files told as the undo needs them', async () => {
    w.beforeRestore = (name) => {
      if (name === 'vdisk1.img') w.fake.set(U, { state: 'running' });
    };
    const end = await apply({ way: 'delete_first' });
    expect(end).toEqual({ kind: 'left_off', back: [], notYet: ['vdisk1.img', 'vdisk2.img'], tpmFailed: false, started: true });
    expect(w.renames).toEqual([]);
    expect(readVmRestoreMemo(w.settings)?.files.map((f) => f.phase)).toEqual(['deleted', 'deleted']);
  });

  it('delete_first, started before the first delete: untouched, started, nothing deleted', async () => {
    w.afterMemo = (memo) => {
      if (memo.phase === 'deleting') w.fake.set(U, { state: 'running' });
    };
    expect(await apply({ way: 'delete_first' })).toEqual({ kind: 'untouched', started: true });
    expect(w.removed).toEqual([]);
    expectUnchanged();
  });

  it('started before the define: left_off, started, nothing defined', async () => {
    w.afterMemo = (memo) => {
      if (memo.phase === 'define') w.fake.set(U, { state: 'running' });
    };
    const end = await apply({ defineFromState: true });
    expect(end).toMatchObject({ kind: 'left_off', started: true });
    expect(w.timeline).not.toContain('define');
  });

  it('a VM the check found gone that is there again counts as started', async () => {
    expect(await apply({ vmToday: null, defineFromState: true })).toEqual({ kind: 'untouched', started: true });
    expect(w.renames).toEqual([]);
  });

  it('libvirt does not answer before anything changed: untouched without started', async () => {
    w.fake.failNext('state', 'timeout');
    expect(await apply()).toEqual({ kind: 'untouched' });
    expectUnchanged();
  });

  it('libvirt does not answer after the swap: left_off without started', async () => {
    w.beforeRename = (_from, to) => {
      if (to === w.disk2) w.fake.failNext('state', 'timeout');
    };
    expect(await apply()).toEqual({ kind: 'left_off', back: ['vdisk1.img', 'vdisk2.img'], notYet: [], tpmFailed: false });
  });
});

describe('applyVmWhole: delete_first', () => {
  it('delete_first: memo deleting before the first rm; a failure after rm is left_off with back/notYet', async () => {
    const memos: (VmRestoreMemo | null)[] = [];
    w.beforeRm = (p) => {
      if (p === w.disk1 || p === w.disk2) memos.push(readVmRestoreMemo(w.settings));
    };
    w.state.delete(treePathOf(w.disk2));
    const end = await apply({ way: 'delete_first' });
    expect(end).toEqual({ kind: 'left_off', back: [], notYet: ['vdisk1.img', 'vdisk2.img'], tpmFailed: false });
    expect(memos.map((m) => m?.phase)).toEqual(['deleting', 'deleting']);
    expect(memos[1]?.files.map((f) => f.phase)).toEqual(['deleted', 'planned']);
    expect(w.timeline.indexOf('memo deleting planned,planned')).toBeLessThan(w.timeline.indexOf('rm vdisk1.img'));
    // The two old files, then (at the end) the helper's own restored file.
    expect(w.removed).toEqual([w.disk1, w.disk2, path.join(helperOf(w.disk1), 'vdisk1.img')]);
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
    expect(fs.existsSync(helperOf(w.disk1))).toBe(false);
    expect(w.steps.map((s) => s.code)).toEqual(['restore_failed']);
  });

  it('delete_first: the old files deleted, the state restored beside them and renamed', async () => {
    expect(await apply({ way: 'delete_first' })).toEqual({ kind: 'done', defined: false });
    expect(w.timeline.filter((t) => /^(rm|restore|rename)/.test(t))).toEqual([
      'rm vdisk1.img', 'rm vdisk2.img', 'restore vdisk1.img', 'restore vdisk2.img', 'rename vdisk1.img', 'rename vdisk2.img',
    ]);
    expect(fs.readFileSync(w.disk1, 'utf8')).toBe('stand eins aus dem Backup');
    expect(fs.readdirSync(w.vmDir).sort()).toEqual(['vdisk1.img', 'vdisk2.img']);
  });

  it('delete_first: a link put at a place before the delete: nothing deleted, untouched', async () => {
    const elsewhere = path.join(w.tmp, 'fremd.img');
    fs.writeFileSync(elsewhere, 'fremde datei');
    // After the first look, before the delete: the memo write of „deleting“ is the moment.
    w.afterMemo = (memo) => {
      if (memo.phase !== 'deleting' || fs.lstatSync(w.disk1).isSymbolicLink()) return;
      fs.rmSync(w.disk1);
      linkAt(elsewhere, w.disk1);
    };
    expect(await apply({ way: 'delete_first' })).toEqual({ kind: 'untouched' });
    expect(w.removed).toEqual([]);
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('fremde datei');
    expect(fs.readFileSync(w.disk2, 'utf8')).toBe('heute zwei');
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
  });

  it('delete_first: every helper folder is made before the first delete; one that cannot be made deletes nothing', async () => {
    w.disk.mkdir = async (p, mode) => {
      w.timeline.push(`mkdir ${path.basename(p)}`);
      if (p === helperOf(w.disk2)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      await REAL_VM_DISK.mkdir(p, mode);
    };
    expect(await apply({ way: 'delete_first' })).toEqual({ kind: 'untouched' });
    expect(w.removed).toEqual([]);
    expectUnchanged();
    // And when they can be made, both come before the first rm.
    w.disk.mkdir = async (p, mode) => {
      w.timeline.push(`mkdir ${path.basename(p)}`);
      await REAL_VM_DISK.mkdir(p, mode);
    };
    w.timeline.length = 0;
    expect((await apply({ way: 'delete_first' })).kind).toBe('done');
    expect(w.timeline.filter((t) => /^(mkdir|rm)/.test(t))).toEqual([`mkdir ${HELPER}-1`, `mkdir ${HELPER}-2`, 'rm vdisk1.img', 'rm vdisk2.img']);
  });

  it('delete_first: a cancel before the first delete deletes nothing', async () => {
    const cancel = new AbortController();
    w.afterMemo = (memo) => {
      if (memo.phase === 'deleting') cancel.abort(new Error('abgebrochen'));
    };
    expect(await apply({ way: 'delete_first' }, {}, cancel.signal)).toEqual({ kind: 'untouched' });
    expectUnchanged();
    expect(w.removed).toEqual([]);
  });
});

describe('applyVmWhole: small files and the description', () => {
  it('small files: vol-create with the manifest\'s numbers; tpm folder built when missing', async () => {
    fs.rmSync(w.fake.serverPath(`${TPM_STATES}/${U}`), { recursive: true });
    expect(await apply()).toEqual({ kind: 'done', defined: false });
    expect(w.fake.calls).toContain(`pool-define-build ${TPM_DIR}`);
    const creates = w.fake.calls.filter((c) => c.startsWith('vol-create'));
    expect(creates.map((c) => c.split(' ')[2])).toEqual([path.posix.basename(NVRAM_AT), 'tpm2-00.permall']);
    expect(serverFile(`${TPM_DIR}/tpm2-00.permall`)).toBe(TPM_BYTES.toString());
    const tpmPool = await w.fake.poolCreate(TPM_DIR);
    expect(await w.fake.volInfo(tpmPool, 'tpm2-00.permall')).toMatchObject({ sizeBytes: TPM_BYTES.length, owner: 59, group: 0, mode: '0600' });
    const nvramPool = await w.fake.poolCreate(path.posix.dirname(NVRAM_AT));
    expect(await w.fake.volInfo(nvramPool, path.posix.basename(NVRAM_AT))).toMatchObject({ sizeBytes: NVRAM_BYTES.length, owner: 0, group: 0, mode: '0600' });
    // The leftover pools went right before the first use (task 8).
    expect(w.fake.calls[0]).toBe('pool-cleanup');
    expect(w.fake.calls.filter((c) => c === 'pool-cleanup')).toHaveLength(1);
  });

  it('a failure to remove leftover pools is only told', async () => {
    w.fake.failNext('pool-cleanup', 'failed', `detail ${SECRET}`);
    expect((await apply()).kind).toBe('done');
    expect(w.lines.some((l) => l.includes('pool-cleanup failed'))).toBe(true);
    expectNoSecretAnywhere(null);
  });

  it('tpm put fails: left_off with tpmFailed, restore_incomplete_at set', async () => {
    // Neither tpm-states nor the top of the manifest's place is on the server: the TPM folder cannot be built (VD8).
    fs.rmSync(w.fake.serverPath(TPM_STATES), { recursive: true });
    const end = await apply({ manifest: { ...w.manifest, tpm: { version: '2.0', dir: `/var/lib/libvirt/swtpm/${U}/tpm2`, source: null } } });
    expect(end).toEqual({ kind: 'left_off', back: ['vdisk1.img', 'vdisk2.img'], notYet: [], tpmFailed: true });
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
    expect(readVmRestoreMemo(w.settings)?.phase).toBe('small_files');
    expect(w.fake.calls).not.toContain('define');
    expect(fs.existsSync(path.join(w.metaRoot, 'vm-restore', U))).toBe(false);
  });

  it('nvram put fails after the disks are swapped: left_off, restore_incomplete_at set', async () => {
    w.fake.failNext('vol-upload', 'failed', SECRET);
    const end = await apply();
    // tpmFailed is only for the TPM; the NVRAM's failure is a left_off with every disk back.
    expect(end).toEqual({ kind: 'left_off', back: ['vdisk1.img', 'vdisk2.img'], notYet: [], tpmFailed: false });
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
    expect(w.fake.calls).not.toContain('define');
    expectNoSecretAnywhere(end);
  });

  it('a VM without a disk file: a failed nvram put is left_off too, never untouched', async () => {
    w.fake.failNext('vol-upload', 'failed');
    const end = await apply({ files: [], manifest: { ...w.manifest, disks: [] } });
    expect(end).toEqual({ kind: 'left_off', back: [], notYet: [], tpmFailed: false });
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
    expect(readVmRestoreMemo(w.settings)?.phase).toBe('small_files');
  });

  it('define only when the plan says so, autostart as in the manifest', async () => {
    const defined: string[] = [];
    vi.mocked(w.fake.define).mockImplementation(async (file) => {
      defined.push(file);
      w.timeline.push('define');
      return Object.getPrototypeOf(w.fake).define.call(w.fake, file);
    });
    expect(await apply()).toEqual({ kind: 'done', defined: false });
    expect(defined).toEqual([]);
    expect(w.fake.calls.some((c) => c.startsWith('autostart'))).toBe(false);

    closeVmRestoreMemo(w.settings);
    w.fake.remove(U);
    // The VM is gone, as the check found it: the core expects it absent.
    expect(await apply({ defineFromState: true, vmToday: null })).toEqual({ kind: 'done', defined: true });
    expect(defined).toEqual([path.join(w.metaRoot, 'vm-restore', U, 'vm.xml')]);
    expect(w.fake.calls).toContain(`autostart ${U} on`);
    expect(w.fake.vm(U)).toMatchObject({ name: 'Windows 11', autostart: true, state: 'shut off' });
    // The restore folder with the description is gone afterwards.
    expect(fs.existsSync(path.join(w.metaRoot, 'vm-restore', U))).toBe(false);
  });

  it('a define that fails: left_off, every file back', async () => {
    w.fake.failNext('define', 'failed', `error: ${SECRET}`);
    const end = await apply({ defineFromState: true });
    expect(end).toEqual({ kind: 'left_off', back: ['vdisk1.img', 'vdisk2.img'], notYet: [], tpmFailed: false });
    expectNoSecretAnywhere(end);
  });

  it('memo written before each step', async () => {
    expect((await apply({ defineFromState: true })).kind).toBe('done');
    expect(w.timeline).toEqual([
      'memo restoring planned,planned',
      'restore vdisk1.img', 'restore vdisk2.img',
      'memo swapping planned,planned',
      'memo swapping swapping,planned', 'rename vdisk1.img', 'memo swapping swapped,planned',
      'memo swapping swapped,swapping', 'rename vdisk2.img', 'memo swapping swapped,swapped',
      'memo small_files swapped,swapped', 'removeLeftoverPools', 'volUpload', 'volUpload',
      'memo define swapped,swapped', 'define', 'setAutostart',
    ]);
  });

  it('vm.xml content never in an argument of virsh or a log line', async () => {
    const files: string[] = [];
    vi.mocked(w.fake.define).mockImplementation(async (file) => {
      files.push(file);
      return Object.getPrototypeOf(w.fake).define.call(w.fake, file);
    });
    const done = await apply({ defineFromState: true });
    expect(done.kind).toBe('done');
    expect(files.every((f) => !f.includes('<') && !f.includes(SECRET))).toBe(true);
    expectNoSecretAnywhere(done);
    // And on a failing way: restic's remote text and the description stay out of everything.
    closeVmRestoreMemo(w.settings);
    w.state.delete(treePathOf(w.disk2));
    const failed = await apply({ defineFromState: true });
    expect(failed).toEqual({ kind: 'untouched' });
    expectNoSecretAnywhere(failed);
  });
});

describe('applyVmWhole: nothing touched when a rule says no', () => {
  type Case = [string, () => Partial<VmApplyPlan> | void, Partial<VmApplyDeps>?];
  const cases: Case[] = [
    ['another restore is open', () => void w.settings.set(VM_RESTORE_SETTING, '{"runId":"x"}')],
    ['a file that is not in the manifest', () => ({ files: [{ ...w.plan().files[0]!, statePath: path.join(w.dataRoot, 'cache', 'woanders', 'vdisk1.img') }, w.plan().files[1]!] })],
    ['a plan that leaves out a link of the state\'s chains', () => ({ files: [w.plan().files[0]!] })],
    ['a place with fewer than three parts below dataRoot (a whole share)', () => {
      const share = path.join(w.dataRoot, 'cache', 'vdisk1.img');
      fs.writeFileSync(share, 'auf der freigabe');
      return { files: [{ ...w.plan().files[0]!, realPath: share }, w.plan().files[1]!] };
    }],
    ['a place outside dataRoot', () => ({ files: [{ ...w.plan().files[0]!, realPath: path.join(w.tmp, 'vdisk1.img') }, w.plan().files[1]!] })],
    ['a place that is not a clean path', () => ({
      // A missing folder, so that nothing but the rule stops it (an existing one would fail at its mkdir by chance).
      files: [{ ...w.plan().files[0]!, realPath: [w.dataRoot, 'cache', 'domains', '.', 'neu', 'vdisk1.img'].join(path.sep), existsNow: false }, w.plan().files[1]!],
    })],
    ['a file of the state twice, at two places', () => ({
      files: [...w.plan().files, { ...w.plan().files[0]!, realPath: path.join(w.dataRoot, 'cache', 'domains', 'neu', 'vdisk1.img'), existsNow: false }],
    })],
    ['a real place with another name than the state\'s file', () => ({ files: [{ ...w.plan().files[0]!, realPath: path.join(w.vmDir, 'anders.img') }, w.plan().files[1]!] })],
    ['the same place twice', () => {
      // A third disk of the same name in another folder of the state, whose real place is said to be the first's.
      const other = path.join(w.dataRoot, 'cache', 'domains', 'Alt', 'vdisk1.img');
      w.state.set(treePathOf(other), Buffer.from('stand eins aus dem Backup'));
      const disks = [...w.manifest.disks, { ...w.manifest.disks[0]!, target: 'hde', path: other, chain: [{ ...w.manifest.disks[0]!.chain[0]!, path: other }] }];
      return { manifest: { ...w.manifest, disks }, files: [...w.plan().files, { ...w.plan().files[0]!, statePath: other }] };
    }],
    ['a missing file whose share is missing too (no folder is made at the top of a drive)', () => ({
      files: [{ ...w.plan().files[0]!, realPath: path.join(w.dataRoot, 'cache', 'neu', 'Windows 11', 'vdisk1.img'), existsNow: false }, w.plan().files[1]!],
    })],
    ['a file of the state named like the marker', () => {
      const marker = path.join(w.vmDir, SKIP_MARKER);
      w.state.set(treePathOf(marker), Buffer.from('x'));
      const disks = [...w.manifest.disks, { ...w.manifest.disks[0]!, target: 'hde', path: marker, chain: [{ ...w.manifest.disks[0]!.chain[0]!, path: marker, sizeBytes: 1 }] }];
      return {
        manifest: { ...w.manifest, disks },
        files: [...w.plan().files, { ...w.plan().files[0]!, statePath: marker, realPath: marker, existsNow: false, sizeBytes: 1, allocatedBytes: 1 }],
      };
    }],
    ['a place in a marked folder', () => void fs.writeFileSync(path.join(w.vmDir, SKIP_MARKER), '')],
    ['a link at the place', () => {
      const elsewhere = path.join(w.tmp, 'fremd.img');
      fs.writeFileSync(elsewhere, 'fremd');
      fs.renameSync(w.disk1, path.join(w.tmp, 'gerettet.img'));
      linkAt(elsewhere, w.disk1);
    }],
    ['a link on the way', () => {
      const real = path.join(w.dataRoot, 'cache', 'echt');
      fs.renameSync(path.join(w.dataRoot, 'cache', 'domains'), real);
      fs.symlinkSync(real, path.join(w.dataRoot, 'cache', 'domains'), 'junction');
    }],
    ['a file that was there at the check and is gone', () => void fs.renameSync(w.disk1, path.join(w.tmp, 'weg.img'))],
    ['a file that was not there at the check and is there now', () => ({ files: [{ ...w.plan().files[0]!, existsNow: false }, w.plan().files[1]!] })],
    ['a description of another VM to define', () => {
      w.state.set(treePathOf(path.join(w.metaRoot, 'vm', U, 'vm.xml')), Buffer.from(XML.replace(U, '1e7b4d2f-3c5a-4d6e-9f0a-2b3c4d5e6f70')));
      return { defineFromState: true };
    }],
    ['a small file of another size than the manifest says', () => ({
      manifest: { ...w.manifest, smallFiles: [{ ...w.manifest.smallFiles[0]!, sizeBytes: NVRAM_BYTES.length + 1 }, w.manifest.smallFiles[1]!] },
    })],
    ['an NVRAM outside the places of libvirt (/etc/shadow)', () => ({
      manifest: { ...w.manifest, smallFiles: [{ ...w.manifest.smallFiles[0]!, serverPath: '/etc/shadow' }, w.manifest.smallFiles[1]!] },
    })],
    ['a TPM source outside the places of libvirt', () => ({
      manifest: { ...w.manifest, tpm: { ...w.manifest.tpm!, source: { type: 'dir', path: '/opt/tpm' } } },
    })],
    ['no vm.xml in the state', () => void w.state.delete(treePathOf(path.join(w.metaRoot, 'vm', U, 'vm.xml')))],
    ['a helper folder of the same name that is not the app\'s', () => {
      fs.mkdirSync(helperOf(w.disk1));
      fs.writeFileSync(path.join(helperOf(w.disk1), 'vdisk1.img'), 'nicht von der app');
    }],
    ['a run id that cannot name a helper folder', () => undefined, {}],
  ];

  it.each(cases)('%s', async (name, arrange) => {
    const before = [fs.existsSync(w.disk1) && !fs.lstatSync(w.disk1).isSymbolicLink() ? fs.readFileSync(w.disk1, 'utf8') : null];
    const over = arrange() ?? {};
    const runId = name.startsWith('a run id') ? 'kurz' : RUN;
    const memoBefore = w.settings.get(VM_RESTORE_SETTING);
    const end = await applyVmWhole(w.deps(), w.plan(over), { runId, record: w.record }, new AbortController().signal);
    expect(end).toEqual({ kind: 'untouched' });
    expect(w.restores).toEqual([]);
    expect(w.renames).toEqual([]);
    expect(w.removed).toEqual([]);
    expect(w.fake.calls).toEqual([]);
    expect(fs.readFileSync(w.disk2, 'utf8')).toBe('heute zwei');
    if (before[0] !== null && fs.existsSync(w.disk1) && !fs.lstatSync(w.disk1).isSymbolicLink()) {
      expect(fs.readFileSync(w.disk1, 'utf8')).toBe(before[0]);
    }
    // Someone else's memo stays; ours is gone.
    expect(w.settings.get(VM_RESTORE_SETTING)).toBe(memoBefore);
    if (name.startsWith('a helper folder')) {
      expect(fs.readFileSync(path.join(helperOf(w.disk1), 'vdisk1.img'), 'utf8')).toBe('nicht von der app');
    }
    // No folder made where a share should be, no file named like the marker.
    expect(fs.existsSync(path.join(w.dataRoot, 'cache', 'neu'))).toBe(false);
    expect(fs.existsSync(path.join(w.dataRoot, 'cache', 'domains', 'neu'))).toBe(false);
    expect(fs.existsSync(path.join(w.vmDir, SKIP_MARKER))).toBe(name === 'a place in a marked folder');
    expect(fs.existsSync(path.join(w.metaRoot, 'vm-restore', U))).toBe(false);
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBeNull();
  });

  it('a missing folder of the file is made below its share, and goes again when nothing was replaced', async () => {
    fs.rmSync(w.vmDir, { recursive: true });
    const plan = w.plan();
    plan.files = plan.files.map((f) => ({ ...f, existsNow: false }));
    w.state.delete(treePathOf(w.disk2));
    expect(await applyVmWhole(w.deps(), plan, { runId: RUN, record: w.record }, new AbortController().signal)).toEqual({ kind: 'untouched' });
    expect(fs.existsSync(w.vmDir)).toBe(false);
    w.state.set(treePathOf(w.disk2), Buffer.from('stand zwei aus dem Backup!'));
    expect((await applyVmWhole(w.deps(), plan, { runId: RUN, record: w.record }, new AbortController().signal)).kind).toBe('done');
    expect(fs.readFileSync(w.disk2, 'utf8')).toBe('stand zwei aus dem Backup!');
  });

  it('a removed VM without an entry: no row is made, left_off still ends', async () => {
    w.fake.failNext('define', 'failed');
    const end = await apply({ itemId: 'entfernt', defineFromState: true });
    expect(end.kind).toBe('left_off');
    expect(w.items.get('entfernt')).toBeNull();
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBeNull();
  });
});

describe('undoInterruptedVmRestore', () => {
  function undoDeps(over: Partial<Parameters<typeof undoInterruptedVmRestore>[0]> = {}): Parameters<typeof undoInterruptedVmRestore>[0] {
    return { settings: w.settings, vms: w.vms, stoppedUnits: w.units, runs: w.runs, dataRoot: w.dataRoot, log: (l) => void w.lines.push(l), now: () => AT, ...over };
  }

  function memoOf(phase: VmRestoreMemo['phase'], phases: VmRestoreMemo['files'][number]['phase'][], way: VmRestoreMemo['way'] = 'beside'): VmRestoreMemo {
    return {
      runId: RUN, uuid: U, name: 'Windows 11', itemId: w.itemId, way, phase,
      files: [w.disk1, w.disk2].map((final, i) => ({ final, temp: path.join(helperOf(final), path.basename(final)), phase: phases[i]! })),
    };
  }

  function listed(): void {
    w.units.add({ kind: 'vm', unitId: U, name: 'Windows 11', itemId: w.itemId, runId: RUN, purpose: 'restore', waitSeconds: 300 });
  }

  it('no memo: returns at once', async () => {
    listed();
    await undoInterruptedVmRestore(undoDeps());
    expect(w.units.has('vm', U)).toBe(true);
    expect(w.runs.list(10)).toEqual([]);
  });

  it('nothing swapped: helper folders removed, memo cleared, entry stays for recovery', async () => {
    listed();
    fs.mkdirSync(helperOf(w.disk1));
    fs.writeFileSync(path.join(helperOf(w.disk1), 'vdisk1.img'), 'halb');
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memoOf('restoring', ['planned', 'planned'])));
    await undoInterruptedVmRestore(undoDeps());
    expect(fs.existsSync(helperOf(w.disk1))).toBe(false);
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
    expect(w.units.has('vm', U)).toBe(true);
    expect(w.runs.list(10)).toEqual([]);
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBeNull();
    expect(fs.readFileSync(w.disk1, 'utf8')).toBe('heute eins');
  });

  it('swapping before the first file: nothing renamed, the same', async () => {
    listed();
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memoOf('swapping', ['planned', 'planned'])));
    await undoInterruptedVmRestore(undoDeps());
    expect(w.units.has('vm', U)).toBe(true);
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
  });

  it('partly swapped: restore_incomplete_at, entry removed unstarted, recovery run with vm_restore_interrupted naming back and not yet', async () => {
    listed();
    fs.mkdirSync(helperOf(w.disk2));
    fs.writeFileSync(path.join(helperOf(w.disk2), 'vdisk2.img'), 'neu zwei');
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memoOf('swapping', ['swapped', 'planned'])));
    await undoInterruptedVmRestore(undoDeps());
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
    expect(w.units.has('vm', U)).toBe(false);
    expect(w.fake.calls).toEqual([]);
    const [run] = w.runs.list(10);
    expect(run).toMatchObject({ kind: 'recovery', trigger: 'resume', result: 'error' });
    expect(w.runs.get(run!.id)?.steps).toEqual([expect.objectContaining({
      itemName: 'Windows 11', level: 'error', code: 'vm_restore_interrupted', data: { back: 'vdisk1.img', notYet: 'vdisk2.img' },
    })]);
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
    expect(fs.existsSync(helperOf(w.disk2))).toBe(false);
  });

  it('a file in swapping whose temp is gone counts as back; one whose temp is there not yet', async () => {
    listed();
    fs.mkdirSync(helperOf(w.disk2));
    fs.writeFileSync(path.join(helperOf(w.disk2), 'vdisk2.img'), 'neu zwei');
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memoOf('swapping', ['swapping', 'swapping'])));
    await undoInterruptedVmRestore(undoDeps());
    const [run] = w.runs.list(10);
    expect(w.runs.get(run!.id)?.steps[0]?.data).toEqual({ back: 'vdisk1.img', notYet: 'vdisk2.img' });
  });

  it('deleted: same', async () => {
    listed();
    fs.rmSync(w.disk1);
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memoOf('deleting', ['deleted', 'planned'], 'delete_first')));
    await undoInterruptedVmRestore(undoDeps());
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
    expect(w.units.has('vm', U)).toBe(false);
    const [run] = w.runs.list(10);
    expect(w.runs.get(run!.id)?.steps[0]).toMatchObject({ code: 'vm_restore_interrupted', data: { back: '', notYet: 'vdisk1.img, vdisk2.img' } });
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
  });

  it('deleting before any file was deleted keeps the VM off as well (the delete may have begun)', async () => {
    listed();
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memoOf('deleting', ['planned', 'planned'], 'delete_first')));
    await undoInterruptedVmRestore(undoDeps());
    expect(w.units.has('vm', U)).toBe(false);
  });

  it('removes only helper folders the memo names, below dataRoot, never a share', async () => {
    listed();
    const share = path.join(w.dataRoot, 'cache');
    const nameOk = helperOf(w.disk1);
    const notNamed = path.join(w.vmDir, '.ub-zurueck-00000000-1');
    const otherRun = path.join(path.dirname(w.vmDir), '.ub-zurueck-11111111-2');
    const atShare = path.join(share, `${HELPER}-3`);
    const outside = path.join(w.tmp, `${HELPER}-4`);
    const foreign = path.join(w.dataRoot, 'cache', 'domains', 'Ubuntu Server', `${HELPER}-5`);
    for (const dir of [nameOk, notNamed, otherRun, atShare, outside, foreign]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'vdisk1.img'), 'x');
    }
    fs.writeFileSync(path.join(foreign, 'fremd.txt'), 'fremd');
    const memo: VmRestoreMemo = {
      runId: RUN, uuid: U, name: 'Windows 11', itemId: w.itemId, way: 'beside', phase: 'restoring',
      files: [
        { final: w.disk1, temp: path.join(nameOk, 'vdisk1.img'), phase: 'planned' },
        // A temp in another run's folder, one at a share's top, one outside dataRoot, one not beside its file.
        { final: path.join(path.dirname(w.vmDir), 'vdisk1.img'), temp: path.join(otherRun, 'vdisk1.img'), phase: 'planned' },
        { final: path.join(share, 'vdisk1.img'), temp: path.join(atShare, 'vdisk1.img'), phase: 'planned' },
        { final: path.join(w.tmp, 'vdisk1.img'), temp: path.join(outside, 'vdisk1.img'), phase: 'planned' },
        { final: w.disk2, temp: path.join(foreign, 'vdisk1.img'), phase: 'planned' },
      ],
    };
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memo));
    await undoInterruptedVmRestore(undoDeps());
    expect(fs.existsSync(nameOk)).toBe(false);
    for (const dir of [notNamed, otherRun, atShare, outside, foreign]) expect(fs.existsSync(path.join(dir, 'vdisk1.img'))).toBe(true);
    expect(fs.existsSync(share)).toBe(true);
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
  });

  it('a helper with a foreign file in it stays, with both files', async () => {
    fs.mkdirSync(helperOf(w.disk1));
    fs.writeFileSync(path.join(helperOf(w.disk1), 'vdisk1.img'), 'unser');
    fs.writeFileSync(path.join(helperOf(w.disk1), 'notiz.txt'), 'fremd');
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memoOf('restoring', ['planned', 'planned'])));
    await undoInterruptedVmRestore(undoDeps());
    expect(fs.readdirSync(helperOf(w.disk1)).sort()).toEqual(['notiz.txt', 'vdisk1.img']);
  });

  it('a helper reached through a link on the way is not touched', async () => {
    const real = path.join(w.dataRoot, 'cache', 'domains', 'echt');
    fs.renameSync(w.vmDir, real);
    fs.symlinkSync(real, w.vmDir, 'junction');
    fs.mkdirSync(path.join(real, `${HELPER}-1`));
    fs.writeFileSync(path.join(real, `${HELPER}-1`, 'vdisk1.img'), 'x');
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memoOf('restoring', ['planned', 'planned'])));
    await undoInterruptedVmRestore(undoDeps());
    expect(fs.existsSync(path.join(real, `${HELPER}-1`, 'vdisk1.img'))).toBe(true);
    fs.rmSync(w.vmDir);
  });

  it('a helper of the right name that is not in the parent of its file stays (no foreign file in it)', async () => {
    const otherVm = path.join(w.dataRoot, 'cache', 'domains', 'Ubuntu Server', `${HELPER}-1`);
    fs.mkdirSync(otherVm, { recursive: true });
    fs.writeFileSync(path.join(otherVm, 'vdisk1.img'), 'die andere vm');
    const memo = memoOf('restoring', ['planned', 'planned']);
    memo.files[0]!.temp = path.join(otherVm, 'vdisk1.img');
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memo));
    await undoInterruptedVmRestore(undoDeps());
    expect(fs.readFileSync(path.join(otherVm, 'vdisk1.img'), 'utf8')).toBe('die andere vm');
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
  });

  it('a helper of this run with the position of another file stays', async () => {
    // The first file's temp in the folder the second file would have: only `-1` belongs to the first file.
    fs.mkdirSync(helperOf(w.disk1, 2));
    fs.writeFileSync(path.join(helperOf(w.disk1, 2), 'vdisk1.img'), 'x');
    const memo = memoOf('restoring', ['planned', 'planned']);
    memo.files[0]!.temp = path.join(helperOf(w.disk1, 2), 'vdisk1.img');
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memo));
    await undoInterruptedVmRestore(undoDeps());
    expect(fs.existsSync(path.join(helperOf(w.disk1, 2), 'vdisk1.img'))).toBe(true);
  });

  it('a disk error on the way to a helper after the swap began: the VM is kept off all the same, the helper stays', async () => {
    listed();
    fs.mkdirSync(helperOf(w.disk2));
    fs.writeFileSync(path.join(helperOf(w.disk2), 'vdisk2.img'), 'neu zwei');
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memoOf('swapping', ['swapped', 'planned'])));
    const lstat = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, 'lstat').mockImplementation(async (p, ...rest) => {
      if (String(p) === w.vmDir) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return lstat(p, ...(rest as [])) as never;
    });
    await undoInterruptedVmRestore(undoDeps());
    expect(w.units.has('vm', U)).toBe(false);
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
    const [run] = w.runs.list(10);
    expect(w.runs.get(run!.id)?.steps[0]).toMatchObject({ code: 'vm_restore_interrupted', data: { back: 'vdisk1.img', notYet: 'vdisk2.img' } });
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
    // The helper could not be looked at: it stays, with what restic wrote.
    expect(fs.readFileSync(path.join(helperOf(w.disk2), 'vdisk2.img'), 'utf8')).toBe('neu zwei');
    expect(w.lines.some((l) => l.includes('EIO'))).toBe(true);
  });

  it('throws when the stores cannot be written, and goes through on the next call', async () => {
    listed();
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memoOf('swapping', ['swapped', 'planned'])));
    const add = vi.spyOn(w.runs, 'add').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    await expect(undoInterruptedVmRestore(undoDeps())).rejects.toThrow();
    expect(readVmRestoreMemo(w.settings)).not.toBeNull();
    add.mockRestore();
    await undoInterruptedVmRestore(undoDeps());
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
    expect(w.units.has('vm', U)).toBe(false);
    expect(w.runs.list(10)).toHaveLength(1);
  });

  it('a VM removed from the app (no entry): no row is made, the step still tells', async () => {
    listed();
    const memo = { ...memoOf('swapping', ['swapped', 'planned']), uuid: '1e7b4d2f-3c5a-4d6e-9f0a-2b3c4d5e6f70', itemId: null };
    w.units.add({ kind: 'vm', unitId: memo.uuid, name: 'Ubuntu Server', itemId: null, runId: RUN, purpose: 'restore', waitSeconds: 300 });
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify(memo));
    await undoInterruptedVmRestore(undoDeps());
    expect(w.vms.byUuid(memo.uuid)).toBeNull();
    expect(w.units.has('vm', memo.uuid)).toBe(false);
    expect(w.units.has('vm', U)).toBe(true);
    expect(w.runs.list(10)).toHaveLength(1);
  });

  it('an unreadable memo with a VM keeps that VM off; one without is removed', async () => {
    listed();
    w.settings.set(VM_RESTORE_SETTING, JSON.stringify({ uuid: U, name: 'Windows 11', phase: 'kaputt' }));
    await undoInterruptedVmRestore(undoDeps());
    expect(w.units.has('vm', U)).toBe(false);
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBe(AT.toISOString());
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
    w.settings.set(VM_RESTORE_SETTING, 'kein json');
    await undoInterruptedVmRestore(undoDeps());
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
  });

  it('delete_first, one disk, the rename fails, the memo not closed: the next start keeps the VM off and names it not yet back', async () => {
    listed();
    w.beforeRename = () => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    };
    const end = await apply({ way: 'delete_first', manifest: { ...w.manifest, disks: [w.manifest.disks[0]!] }, files: [w.plan().files[0]!] });
    expect(end).toEqual({ kind: 'left_off', back: [], notYet: ['vdisk1.img'], tpmFailed: false });
    // The memo keeps „deleted“: the old disk is gone, whatever the rename did not do.
    expect(readVmRestoreMemo(w.settings)?.files.map((f) => f.phase)).toEqual(['deleted']);
    await undoInterruptedVmRestore(undoDeps());
    expect(w.units.has('vm', U)).toBe(false);
    const [run] = w.runs.list(10);
    expect(w.runs.get(run!.id)?.steps[0]).toMatchObject({ code: 'vm_restore_interrupted', data: { back: '', notYet: 'vdisk1.img' } });
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
  });

  it('a left_off memo the caller did not close: the next start keeps the VM off and tells it once', async () => {
    w.beforeRename = (_from, to) => {
      if (to === w.disk2) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    };
    listed();
    expect((await apply()).kind).toBe('left_off');
    await undoInterruptedVmRestore(undoDeps());
    expect(w.units.has('vm', U)).toBe(false);
    const [run] = w.runs.list(10);
    expect(w.runs.get(run!.id)?.steps[0]?.data).toEqual({ back: 'vdisk1.img', notYet: 'vdisk2.img' });
    expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
  });
});
