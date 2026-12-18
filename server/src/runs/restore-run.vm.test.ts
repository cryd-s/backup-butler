import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunResult, RunStep, ServerEvent } from '../api-types.ts';
import { LIMITS, VM_LIMITS } from '../limits.ts';
import { ResticError, type DumpCall, type RepoAccess, type ResticClient, type RestoreOutcome, type SnapshotInfo } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import type { TargetService } from '../targets/service.ts';
import { FakeVm } from '../vm/fake.ts';
import { settleVmWatchers, stopVmWatchers } from '../vm/hold.ts';
import { expectNoVmLeftOff, noteVms } from '../vm/hold.test-helper.ts';
import { MANIFEST_FILE, serializeManifest, type VmManifest } from '../vm/manifest.ts';
import { VirshError } from '../vm/types.ts';
import {
  readVmRestoreMemo, REAL_VM_DISK, undoInterruptedVmRestore, VM_RESTORE_SETTING, type VmApplyEnd, type VmRestoreDisk,
} from '../vm/whole-restore.ts';
import { RunEvents } from './events.ts';
import { runRestore, type QueuedRestoreDeps, type VmWholeRunDeps, type VmWholeRunRequest } from './restore-run.ts';
import { ABORT_BY_STOP } from './runner.ts';

// „Ganze VM zurückspielen" as a run of the queue (task 23): the target first, the check anew, the VM shut down (hard
// after its wait), the core replacing the files while it is off, and the start (or not) at the end. The disk is a test
// folder below the system's temp folder (`mnt` for dataRoot, `shm` for META_ROOT, `server` for the server's own files
// as libvirt sees them); restic is a stand-in that serves the state; libvirt is the FakeVm, which refuses a shutdown or
// destroy of a VM not on the crash list. Every failure path ends with expectNoVmLeftOff.
//
// The core is the real one; a test may put `core.around` around it (the run's id, and the real call): to make it throw
// with a memo open, or to change the memo after it ended.
const core = vi.hoisted(() => ({ around: null as null | ((runId: string, real: () => Promise<VmApplyEnd>) => Promise<VmApplyEnd>) }));
vi.mock('../vm/whole-restore.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../vm/whole-restore.ts')>();
  return {
    ...real,
    applyVmWhole: (...args: Parameters<typeof real.applyVmWhole>): Promise<VmApplyEnd> => {
      const around = core.around;
      return around === null ? real.applyVmWhole(...args) : around(args[2].runId, () => real.applyVmWhole(...args));
    },
  };
});
// The check is the real one; `checked.then` is called right after it answered (a cancel that comes just then).
const checked = vi.hoisted(() => ({ then: null as null | (() => void) }));
vi.mock('../vm/whole-check.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../vm/whole-check.ts')>();
  return {
    ...real,
    checkVmWhole: async (...args: Parameters<typeof real.checkVmWhole>) => {
      const answer = await real.checkVmWhole(...args);
      checked.then?.();
      return answer;
    },
  };
});

const U = '0d6a3c1e-2b4f-4c5d-8e9f-1a2b3c4d5e6f';
const NAME = 'Windows 11';
const STATE_ID = 'a'.repeat(64);
const STATE_TIME = '2026-12-01T03:00:00.000Z';
const SECRET = 'ub-test-geheim-1';
const NVRAM_BYTES = Buffer.from('UB-TEST-NVRAM-GEHEIM');
const TPM_BYTES = Buffer.from('UB-TEST-TPM-GEHEIM');
const NVRAM_AT = `/etc/libvirt/qemu/nvram/${U}_VARS-pure-efi.fd`;
const TPM_DIR = `/etc/libvirt/qemu/swtpm/tpm-states/${U}/tpm2`;
const T0 = Date.UTC(2026, 11, 4, 10);
/** What restic says of a remote target; never stored, answered or logged. */
const REMOTE_TEXT = `Fatal: unable to open repository at sftp:ub-test@192.168.1.20: ${SECRET}`;

/** The description as libvirt writes it, with the invented VNC password. */
function domainXml(disks: string[]): string {
  const disk = (source: string, i: number): string => `    <disk type='file' device='disk'>
      <driver name='qemu' type='raw' cache='writeback'/>
      <source file='${source}'/>
      <target dev='hd${String.fromCharCode(99 + i)}' bus='virtio'/>
    </disk>`;
  return `<domain type='kvm'>
  <name>${NAME}</name>
  <uuid>${U}</uuid>
  <memory unit='KiB'>4194304</memory>
  <os><type arch='x86_64' machine='pc-q35-7.2'>hvm</type><nvram>${NVRAM_AT}</nvram></os>
  <devices>
${disks.map(disk).join('\n')}
    <graphics type='vnc' port='-1' autoport='yes' websocket='-1' keymap='de' passwd='${SECRET}'/>
  </devices>
</domain>
`;
}

interface World {
  tmp: string; dataRoot: string; metaRoot: string; vmDir: string; disk1: string; disk2: string;
  db: DatabaseSync; settings: SettingsStore; vms: VmStore; runs: RunStore; units: StoppedUnitStore; targets: TargetStore;
  target: Target; itemId: string; fake: FakeVm; clock: { ms: number };
  stand1: Buffer; stand2: Buffer; manifest: VmManifest; states: SnapshotInfo[];
  events: ServerEvent[]; lines: string[]; timeline: string[];
  check: Mock<TargetService['check']>; access: Mock<TargetService['access']>;
  restic: {
    restore: Mock<ResticClient['restore']>; dump: Mock<ResticClient['dump']>; listStates: Mock<ResticClient['listStates']>;
    listDir: Mock<ResticClient['listDir']>;
  };
  /** Called by the stand-in of restic before it writes a file; may abort or throw. */
  beforeRestore: (name: string, signal: AbortSignal | undefined) => void;
  /** Called by the disk before each rename (its count from 1). */
  beforeRename: (count: number) => void;
  /** Called by every wait of the hold layer, with its count from 1. */
  onSleep: (count: number, signal: AbortSignal | undefined) => void | Promise<void>;
  cancel: AbortController; stop: AbortController;
  vmWhole(): VmWholeRunDeps;
  deps(over?: Partial<QueuedRestoreDeps>): QueuedRestoreDeps;
  request(over?: Partial<VmWholeRunRequest>): VmWholeRunRequest;
  /** What the dialog showed: by default the running VM, beside, both files there today, the description kept. */
  shown(over?: Partial<VmWholeRunRequest['expect']>): VmWholeRunRequest['expect'];
  close(): void;
}

function makeWorld(): World {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-vm-run-')));
  const dataRoot = path.join(tmp, 'mnt');
  const metaRoot = path.join(tmp, 'shm');
  // A pool path is the real place already (VP26).
  const vmDir = path.join(dataRoot, 'cache', 'domains', NAME);
  const disk1 = path.join(vmDir, 'vdisk1.img');
  const disk2 = path.join(vmDir, 'vdisk2.img');
  fs.mkdirSync(vmDir, { recursive: true });
  fs.writeFileSync(disk1, 'heute eins');
  fs.writeFileSync(disk2, 'heute zwei');
  const clock = { ms: T0 };
  const now = (): Date => new Date(clock.ms);
  const db = openDatabase(path.join(tmp, 'config'));
  const settings = new SettingsStore(db);
  const items = new ItemStore(db, now);
  const vms = new VmStore(db, items, new AreaStore(db), settings, now);
  const runs = new RunStore(db, now);
  const units = new StoppedUnitStore(db, now);
  const targets = new TargetStore(db, now);
  const target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'b'.repeat(64) });
  const itemId = vms.ensureItem(U, NAME).id;
  const xml = domainXml([disk1, disk2]);
  const fake = new FakeVm({
    vms: [{ uuid: U, name: NAME, state: 'running', xml, autostart: true, shutdownAfterMs: 4_000 }],
    serverRoot: path.join(tmp, 'server'), now, requireListed: units,
  });
  // The server today: the NVRAM file and the TPM folder are there.
  fs.mkdirSync(fake.serverPath(path.posix.dirname(NVRAM_AT)), { recursive: true });
  fs.writeFileSync(fake.serverPath(NVRAM_AT), 'altes nvram');
  fs.mkdirSync(fake.serverPath(TPM_DIR), { recursive: true });
  fs.writeFileSync(fake.serverPath(`${TPM_DIR}/tpm2-00.permall`), 'alter tpm');

  const stand1 = Buffer.from('stand eins aus dem Backup');
  const stand2 = Buffer.from('stand zwei aus dem Backup!');
  const manifest: VmManifest = {
    version: 1, app: 'test', createdAt: STATE_TIME, name: NAME, uuid: U, autostart: true, wasRunning: true,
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
  const metaFolder = path.join(metaRoot, 'vm', U);
  const inMeta = (rel: string): string => treePathOf(path.join(metaFolder, ...rel.split('/')));
  const state = new Map<string, Buffer>([
    [treePathOf(disk1), stand1], [treePathOf(disk2), stand2],
    [inMeta(MANIFEST_FILE), Buffer.from(serializeManifest(manifest))], [inMeta('vm.xml'), Buffer.from(xml)],
    [inMeta('nvram.fd'), NVRAM_BYTES], [inMeta('tpm/tpm2-00.permall'), TPM_BYTES],
  ]);
  const states: SnapshotInfo[] = [{
    id: STATE_ID, time: STATE_TIME, tags: ['kind-vm', `item-${itemId}`], paths: [disk1, disk2, metaFolder], host: 'homeserver', summary: null,
  }];

  const sleeps = { count: 0 };
  const w: World = {
    tmp, dataRoot, metaRoot, vmDir, disk1, disk2, db, settings, vms, runs, units, targets, target, itemId, fake, clock,
    stand1, stand2, manifest, states, events: [], lines: [], timeline: [],
    check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null })),
    access: vi.fn<TargetService['access']>((where) => ({ location: where.location, passwordFile: path.join(tmp, 'pw') })),
    restic: {
      restore: vi.fn<ResticClient['restore']>(async (_repo, _id, treeRoot, includes, target, _overwrite, _opts, signal): Promise<RestoreOutcome> => {
        const name = includes[0]!.slice(1);
        w.timeline.push(`restore ${name}`);
        w.beforeRestore(name, signal);
        if (signal?.aborted) throw signal.reason;
        const bytes = state.get(`${treeRoot}${includes[0]}`);
        if (bytes === undefined) throw new ResticError('restore', 'other', 1, REMOTE_TEXT);
        fs.writeFileSync(path.join(target, name), bytes, { flag: 'wx' });
        return { restored: 1, kept: 0, bytes: bytes.length, failed: [], failedCount: 0 };
      }),
      dump: vi.fn<ResticClient['dump']>((_repo, id, treePath): DumpCall => {
        const bytes = id === STATE_ID ? state.get(treePath) : undefined;
        if (bytes !== undefined) return { stream: Readable.from([bytes]), done: Promise.resolve() };
        const done = Promise.reject(new ResticError('dump', 'other', 1, REMOTE_TEXT));
        done.catch(() => undefined);
        return { stream: Readable.from([]), done };
      }),
      listStates: vi.fn<ResticClient['listStates']>(async (_repo, tags) => w.states.filter((one) => tags.every((tag) => one.tags.includes(tag)))),
      // The state's tree as the check looks into it (A1): the files of a folder.
      listDir: vi.fn<ResticClient['listDir']>(async (_repo, id, treePath) => {
        const prefix = `${treePath.replace(/\/+$/, '')}/`;
        const entries = id !== STATE_ID ? [] : [...state.entries()]
          .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
          .map(([key, bytes]) => ({ name: key.slice(prefix.length), type: 'file' as const, size: bytes.length, mtime: null }));
        return { found: entries.length > 0, entries, truncated: false };
      }),
    },
    beforeRestore: () => undefined,
    beforeRename: () => undefined,
    onSleep: () => undefined,
    cancel: new AbortController(),
    stop: new AbortController(),
    vmWhole: () => {
      let renames = 0;
      const disk: VmRestoreDisk = {
        ...REAL_VM_DISK,
        rename: async (from, to) => {
          renames++;
          w.timeline.push(`rename ${path.basename(to)}`);
          w.beforeRename(renames);
          await REAL_VM_DISK.rename(from, to);
        },
      };
      const log = (line: string): void => void w.lines.push(line);
      return {
        engine: fake, stoppedUnits: units, vms, dataRoot, metaRoot, checkTmpfs: false, limits: VM_LIMITS, now, log,
        sleep: async (ms, signal) => {
          sleeps.count++;
          if (signal?.aborted) return;
          clock.ms += ms;
          await w.onSleep(sleeps.count, signal);
        },
        check: { engine: fake, dataRoot, metaRoot, limits: LIMITS, statfs: async () => ({ bavail: 10 * 1024 ** 4, bsize: 1 }) },
        apply: { settings, vms, engine: fake, dataRoot, metaRoot, limits: LIMITS, log, now, disk },
        restic: w.restic,
      };
    },
    deps: (over = {}) => ({
      targets, runs, events: hub, targetService: { access: w.access, check: w.check }, log: (line) => void w.lines.push(line),
      now, vmWhole: w.vmWhole(), ...over,
    }),
    request: (over = {}) => ({
      wholeVm: true, targetId: target.id, itemId, itemName: NAME, uuid: U, stateId: STATE_ID, stateTime: STATE_TIME,
      startAfter: true, expect: w.shown(), ...over,
    }),
    shown: (over = {}) => ({ vm: 'running', way: 'beside', files: [disk1, disk2], present: [disk1, disk2], description: 'kept', ...over }),
    close: () => {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
  const hub = new RunEvents();
  hub.on((event) => void w.events.push(event));
  // The order of the libvirt calls that matter here, beside restic's and the disk's.
  for (const op of ['removeManagedSave', 'define', 'start', 'destroy'] as const) {
    const real = (fake[op] as (...args: unknown[]) => Promise<unknown>).bind(fake);
    vi.spyOn(fake as unknown as Record<typeof op, (...args: unknown[]) => Promise<unknown>>, op).mockImplementation(async (...args: unknown[]) => {
      w.timeline.push(op);
      return real(...args);
    });
  }
  return w;
}

let w: World;
let runId: string;

beforeEach(async () => {
  core.around = null;
  checked.then = null;
  w = makeWorld();
  await noteVms(w.fake, w.units);
});

afterEach(async () => {
  stopVmWatchers();
  await settleVmWatchers();
  vi.restoreAllMocks();
  w.close();
});

function run(request: VmWholeRunRequest = w.request(), over: Partial<QueuedRestoreDeps> = {}): Promise<RunResult> {
  runId = w.runs.add('manual', { kind: 'item', itemId: request.itemId }, 'restore');
  return runRestore(w.deps(over), runId, request, w.cancel.signal, w.stop.signal);
}

const steps = (id = runId): RunStep[] => w.runs.get(id)!.steps;
const codes = (id = runId): string[] => steps(id).map((step) => `${step.level} ${step.code}`);
const stepOf = (code: string, id = runId): RunStep | undefined => steps(id).find((step) => step.code === code);
const vmState = (): string => w.fake.vm(U).state;
const calls = (op: string): number => w.fake.calls.filter((call) => call.startsWith(`${op} `)).length;

/** As the queue stops: the run's signal with ABORT_BY_STOP, then the stop signal. */
function appStop(): void {
  w.cancel.abort(ABORT_BY_STOP);
  w.stop.abort(ABORT_BY_STOP);
}

/** The disk files as before, no helper folder, no memo, no restore folder below META_ROOT. */
function expectFilesUntouched(): void {
  expect(fs.readFileSync(w.disk1, 'utf8')).toBe('heute eins');
  expect(fs.readFileSync(w.disk2, 'utf8')).toBe('heute zwei');
  expect(fs.readdirSync(w.vmDir).sort()).toEqual(['vdisk1.img', 'vdisk2.img']);
  expect(w.settings.get(VM_RESTORE_SETTING)).toBeNull();
  expect(fs.existsSync(path.join(w.metaRoot, 'vm-restore', U))).toBe(false);
  expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBeNull();
}

function expectFilesOfState(): void {
  expect(fs.readFileSync(w.disk1).equals(w.stand1)).toBe(true);
  expect(fs.readFileSync(w.disk2).equals(w.stand2)).toBe(true);
}

function expectNoSecretAnywhere(): void {
  const seen = [
    JSON.stringify(w.runs.list(50)), JSON.stringify(w.runs.get(runId)), w.lines.join('\n'), w.fake.calls.join('\n'),
    JSON.stringify(w.events), w.settings.get(VM_RESTORE_SETTING) ?? '',
  ].join('\n');
  for (const secret of [SECRET, NVRAM_BYTES.toString(), TPM_BYTES.toString(), REMOTE_TEXT, '192.168.1.20']) expect(seen).not.toContain(secret);
}

describe('a whole VM as a run: before anything is touched', () => {
  it('target unreachable: nothing touched', async () => {
    w.check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['error target_unreachable']);
    // VD40: neither restic nor libvirt nor the disk was asked.
    expect(w.restic.listStates).not.toHaveBeenCalled();
    expect(w.restic.dump).not.toHaveBeenCalled();
    expect(w.fake.calls).toEqual([]);
    expect(vmState()).toBe('running');
    expectFilesUntouched();
    expect(w.runs.get(runId)).toMatchObject({ kind: 'restore', result: 'error', areas: ['vms'] });
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('the check changed since the dialog (a file there now that was not, the description …): whole_restore_changed, nothing touched', async () => {
    const changed: Partial<VmWholeRunRequest>[] = [
      { expect: w.shown({ vm: 'off' }) },
      { expect: w.shown({ way: 'delete_first' }) },
      { expect: w.shown({ files: [w.disk1] }) },
      { expect: w.shown({ files: [w.disk1, w.disk1] }) },
      // B9: which files lie there today, and whether the description is laid anew, as the dialog showed them.
      { expect: w.shown({ present: [w.disk1] }) },
      { expect: w.shown({ present: [w.disk1, w.disk2, w.disk2] }) },
      { expect: w.shown({ description: 'restored' }) },
      { uuid: '6b1f3c2a-9d4e-4f8a-b2c1-7e5d4a3b2c10' },
      // The state was deleted since the dialog.
      { stateId: 'c'.repeat(64) },
    ];
    for (const over of changed) {
      expect(await run(w.request(over))).toBe('error');
      expect(codes()).toEqual(['error whole_restore_changed']);
    }
    // A refusal of the check now (the VM was paused meanwhile, VP: before everything else).
    w.fake.set(U, { state: 'paused' });
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['error whole_restore_changed']);
    w.fake.set(U, { state: 'running' });
    expect(w.fake.calls).toEqual([]);
    expect(w.restic.restore).not.toHaveBeenCalled();
    expectFilesUntouched();
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('not wired: whole_restore_failed with phase start and the VM\'s name, nothing touched', async () => {
    // B10: nothing of the browser in the step's data, even when the order carried odd paths.
    expect(await run(w.request({ expect: w.shown({ files: ['/mnt/user/vom Browser'] }) }), { vmWhole: undefined })).toBe('error');
    expect(steps()).toEqual([expect.objectContaining({ code: 'whole_restore_failed', data: { path: NAME, phase: 'start' } })]);
    expect(w.check).not.toHaveBeenCalled();
    expect(w.fake.calls).toEqual([]);
    expectFilesUntouched();
  });
});

describe('a whole VM as a run: restored', () => {
  it('running VM: shut down, restored, started; steps vm_shut_down_restore, vm_restored', async () => {
    w.vms.setShutdownWait(w.itemId, 120);
    const listed: unknown[] = [];
    const shutdown = w.fake.shutdown.bind(w.fake);
    vi.spyOn(w.fake, 'shutdown').mockImplementation(async (uuid, signal) => {
      listed.push(w.units.list('vm').map((unit) => ({ purpose: unit.purpose, waitSeconds: unit.waitSeconds, runId: unit.runId })));
      return shutdown(uuid, signal);
    });
    let stateWhileRestoring: string | null = null;
    w.beforeRestore = () => {
      stateWhileRestoring ??= vmState();
    };
    expect(await run()).toBe('ok');
    // Aufschreiben vor dem Anfassen: purpose restore, the wait from the store.
    expect(listed).toEqual([[{ purpose: 'restore', waitSeconds: 120, runId }]]);
    expect(stateWhileRestoring).toBe('shut off');
    expect(codes()).toEqual(['info vm_shut_down', 'info vm_restored', 'info vm_started']);
    // format.ts words vm_shut_down of a run of the kind restore as vm_shut_down_restore.
    expect(w.runs.get(runId)).toMatchObject({ kind: 'restore', result: 'ok', areas: ['vms'] });
    expect(stepOf('vm_restored')).toMatchObject({ itemName: NAME, data: { stateTime: STATE_TIME } });
    expect(w.timeline).toEqual(['restore vdisk1.img', 'restore vdisk2.img', 'rename vdisk1.img', 'rename vdisk2.img', 'start']);
    expectFilesOfState();
    expect(fs.readFileSync(w.fake.serverPath(NVRAM_AT)).equals(NVRAM_BYTES)).toBe(true);
    expect(vmState()).toBe('running');
    expect(readVmRestoreMemo(w.settings)).toBeNull();
    expect(fs.existsSync(path.join(w.metaRoot, 'vm-restore', U))).toBe(false);
    // The live view names the VM as a restore, with the phase of the shutdown.
    const live = w.events.flatMap((event) => (event.type === 'run' && event.run !== null ? [event.run] : []));
    expect(live.some((one) => one.phase === 'shutting_down' && one.shutdown?.waitSeconds === 120 && one.restore?.itemName === NAME)).toBe(true);
    expect(live.every((one) => one.itemName === null && one.restore?.targetName === 'Lokale Platte')).toBe(true);
    // The paths of the state were read again by its id, with both tags.
    expect(w.restic.listStates.mock.calls[0]![1]).toEqual(['kind-vm', `item-${w.itemId}`]);
    expectNoSecretAnywhere();
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('does not shut down in time: destroyed although force is off', async () => {
    w.fake.set(U, { shutdownAfterMs: 'never' });
    expect(w.vms.settings(w.itemId).forceOff).toBe(false);
    expect(await run()).toBe('warning');
    expect(codes()).toEqual(['warning vm_forced_off', 'info vm_restored', 'info vm_started']);
    expect(calls('destroy')).toBe(1);
    expect(w.timeline.indexOf('destroy')).toBeLessThan(w.timeline.indexOf('restore vdisk1.img'));
    expectFilesOfState();
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('managed save is removed before the files', async () => {
    w.fake.set(U, { state: 'shut off', managedSave: true });
    await noteVms(w.fake, w.units);
    expect(await run(w.request({ startAfter: false, expect: w.shown({ vm: 'off' }) }))).toBe('ok');
    expect(w.timeline[0]).toBe('removeManagedSave');
    expect(w.timeline.indexOf('removeManagedSave')).toBeLessThan(w.timeline.indexOf('restore vdisk1.img'));
    expect(w.fake.vm(U).managedSave).toBe(false);
    expectFilesOfState();
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('off VM with startAfter false stays off', async () => {
    w.fake.set(U, { state: 'shut off' });
    await noteVms(w.fake, w.units);
    expect(await run(w.request({ startAfter: false, expect: w.shown({ vm: 'off' }) }))).toBe('ok');
    // The hold's sentence for a VM found off speaks of a backup: not in a restore.
    expect(codes()).toEqual(['info vm_restored']);
    expect(calls('shutdown') + calls('start')).toBe(0);
    expect(vmState()).toBe('shut off');
    expectFilesOfState();
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('off VM with startAfter true starts', async () => {
    w.fake.set(U, { state: 'shut off' });
    await noteVms(w.fake, w.units);
    expect(await run(w.request({ startAfter: true, expect: w.shown({ vm: 'off' }) }))).toBe('ok');
    expect(codes()).toEqual(['info vm_restored', 'info vm_started']);
    expect(calls('shutdown')).toBe(0);
    expect(vmState()).toBe('running');
    expectNoVmLeftOff(w.fake, w.units, { startedOnPurpose: [NAME] });
  });

  it('gone VM: defined from the state, started only with startAfter', async () => {
    for (const startAfter of [false, true]) {
      w.fake.remove(U);
      fs.writeFileSync(w.disk1, 'heute eins');
      fs.writeFileSync(w.disk2, 'heute zwei');
      w.timeline.length = 0;
      expect(await run(w.request({ startAfter, expect: w.shown({ vm: 'gone', description: 'restored' }) }))).toBe('ok');
      expect(codes()).toEqual(startAfter ? ['info vm_restored', 'info vm_defined', 'info vm_started'] : ['info vm_restored', 'info vm_defined']);
      expect(w.timeline.filter((t) => t === 'define' || t === 'start')).toEqual(startAfter ? ['define', 'start'] : ['define']);
      expect(w.fake.vm(U)).toMatchObject({ name: NAME, state: startAfter ? 'running' : 'shut off', autostart: true });
      expectFilesOfState();
      expect(w.units.list('vm')).toEqual([]);
      expect(readVmRestoreMemo(w.settings)).toBeNull();
    }
    expectNoSecretAnywhere();
  });
});

describe('a whole VM as a run: cancel, failure, stop of the app', () => {
  it('cancel during the wait: no destroy, nothing restored, the VM runs (VP27)', async () => {
    w.fake.set(U, { shutdownAfterMs: 'never' });
    let cancelled = false;
    w.onSleep = async (count, signal) => {
      if (count === 3) {
        cancelled = true;
        w.cancel.abort();
        return;
      }
      // After the cancel the watcher waits until the app stops it (afterEach).
      if (cancelled && signal !== undefined) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    };
    expect(await run()).toBe('cancelled');
    expect(calls('destroy')).toBe(0);
    expect(w.restic.restore).not.toHaveBeenCalled();
    expect(w.restic.dump).not.toHaveBeenCalledWith(expect.anything(), STATE_ID, treePathOf(path.join(w.metaRoot, 'vm', U, 'nvram.fd')), expect.anything(), expect.anything());
    expect(vmState()).toBe('running');
    expect(codes()).toEqual(['warning cancelled']);
    expectFilesUntouched();
    // The watcher looks after it: its entry stays until it is off (then started) or the window has ended.
    expectNoVmLeftOff(w.fake, w.units, { watching: [NAME] });
  });

  it('cancel during restore of files: untouched, the VM runs again', async () => {
    w.beforeRestore = (name) => {
      if (name === 'vdisk2.img') w.cancel.abort();
    };
    expect(await run()).toBe('cancelled');
    expect(codes()).toEqual(['info vm_shut_down', 'info vm_restore_left_untouched', 'info vm_started', 'warning cancelled']);
    expectFilesUntouched();
    expect(vmState()).toBe('running');
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('failure after the first rename: stays off, off the crash list, restore_incomplete_at, vm_restore_interrupted', async () => {
    w.beforeRename = (count) => {
      if (count === 2) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    };
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['info vm_shut_down', 'error vm_restore_interrupted']);
    expect(stepOf('vm_restore_interrupted')!.data).toEqual({ back: 'vdisk1.img', notYet: 'vdisk2.img' });
    expect(vmState()).toBe('shut off');
    expect(calls('start')).toBe(0);
    expect(w.units.list('vm')).toEqual([]);
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).not.toBeNull();
    // The memo is closed once the VM has left the crash list: a second order of the same VM is not refused by it.
    expect(readVmRestoreMemo(w.settings)).toBeNull();
    expectNoVmLeftOff(w.fake, w.units, { keptOff: [NAME] });

    w.beforeRename = () => undefined;
    const first = runId;
    expect(await run(w.request({ expect: w.shown({ vm: 'off' }) }))).toBe('ok');
    expect(runId).not.toBe(first);
    expect(codes()).toEqual(['info vm_restored', 'info vm_started']);
    expectFilesOfState();
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBeNull();
    expect(vmState()).toBe('running');
  });

  it('an entry that cannot leave the crash list keeps the memo open; the next start keeps the VM off', async () => {
    w.beforeRename = (count) => {
      if (count === 2) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    };
    const remove = vi.spyOn(w.units, 'remove').mockImplementation(() => {
      throw new Error('database is locked');
    });
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['info vm_shut_down', 'error vm_restore_interrupted']);
    expect(vmState()).toBe('shut off');
    expect(w.units.list('vm').map((unit) => unit.name)).toEqual([NAME]);
    expect(readVmRestoreMemo(w.settings)).toMatchObject({ runId, uuid: U });
    remove.mockRestore();
    // The next start of the app: the way back takes it off the list without a start, before the recovery starts it.
    await undoInterruptedVmRestore({ settings: w.settings, vms: w.vms, stoppedUnits: w.units, runs: w.runs, dataRoot: w.dataRoot, log: () => undefined });
    expect(readVmRestoreMemo(w.settings)).toBeNull();
    expectNoVmLeftOff(w.fake, w.units, { keptOff: [NAME] });
  });

  it('tpm put fails: stays off, vm_restore_tpm_failed', async () => {
    const upload = w.fake.volUpload.bind(w.fake);
    vi.spyOn(w.fake, 'volUpload').mockImplementation(async (pool, name, fromFile, signal) => {
      if (name === 'tpm2-00.permall') throw new VirshError('vol-upload', 'failed', 'the fake was told to fail');
      return upload(pool, name, fromFile, signal);
    });
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['info vm_shut_down', 'error vm_restore_tpm_failed']);
    expectFilesOfState();
    expect(vmState()).toBe('shut off');
    expect(w.units.list('vm')).toEqual([]);
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).not.toBeNull();
    expect(readVmRestoreMemo(w.settings)).toBeNull();
    expectNoVmLeftOff(w.fake, w.units, { keptOff: [NAME] });
  });

  it('app stop during restore of files: started at once', async () => {
    w.beforeRestore = (name) => {
      if (name === 'vdisk1.img') appStop();
    };
    const sleepsBefore: number[] = [];
    w.onSleep = (count) => void sleepsBefore.push(count);
    expect(await run()).toBe('interrupted');
    expect(codes()).toEqual(['info vm_shut_down', 'info vm_restore_left_untouched', 'info vm_started', 'warning interrupted']);
    expect(calls('start')).toBe(1);
    expect(vmState()).toBe('running');
    expectFilesUntouched();
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('app stop during swap: the swap ends, then as after a crash', async () => {
    w.beforeRename = (count) => {
      if (count === 1) appStop();
    };
    expect(await run()).toBe('error');
    // Every rename ended; nothing after them began on libvirt (no pool for the small files, no define).
    expectFilesOfState();
    expect(w.timeline.filter((t) => t.startsWith('rename'))).toEqual(['rename vdisk1.img', 'rename vdisk2.img']);
    expect(w.fake.calls.some((call) => call.startsWith('pool-create') || call.startsWith('vol-'))).toBe(false);
    expect(fs.readFileSync(w.fake.serverPath(NVRAM_AT), 'utf8')).toBe('altes nvram');
    expect(codes()).toEqual(['info vm_shut_down', 'warning interrupted']);
    expect(vmState()).toBe('shut off');
    expect(calls('start')).toBe(0);
    // The memo stays for the next start (VP25), the VM off the crash list.
    expect(readVmRestoreMemo(w.settings)).toMatchObject({ runId, phase: 'small_files' });
    expect(w.units.list('vm')).toEqual([]);
    await undoInterruptedVmRestore({ settings: w.settings, vms: w.vms, stoppedUnits: w.units, runs: w.runs, dataRoot: w.dataRoot, log: () => undefined });
    const recovery = w.runs.list(10).find((one) => one.kind === 'recovery')!;
    expect(w.runs.get(recovery.id)!.steps).toEqual([expect.objectContaining({
      code: 'vm_restore_interrupted', itemName: NAME, data: { back: 'vdisk1.img, vdisk2.img', notYet: '' },
    })]);
    expect(readVmRestoreMemo(w.settings)).toBeNull();
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).not.toBeNull();
    expectNoVmLeftOff(w.fake, w.units, { keptOff: [NAME] });
  });
});

/** The libvirt calls that change a VM, from position `from` of fake.calls on. */
const changingCalls = (from: number): string[] =>
  w.fake.calls.slice(from).filter((call) => /^(?:shutdown|destroy|start|define) /.test(call));

/** A memo as the core writes it; `runId` decides whose it is. */
function memoOf(runIdOf: string, over: { uuid?: string; name?: string } = {}): string {
  return JSON.stringify({ runId: runIdOf, uuid: over.uuid ?? U, name: over.name ?? NAME, itemId: null, way: 'beside', phase: 'swapping', files: [] });
}

describe('a whole VM as a run: started meanwhile, the tick, an open memo, the first replace (fix go)', () => {
  it('B1: started between restic and the swap: nothing replaced, the VM let be, red, not „ganz zurückgespielt"', async () => {
    let callsAtStart = 0;
    w.beforeRestore = (name) => {
      if (name !== 'vdisk2.img') return;
      // Someone starts it in Unraid while restic writes.
      w.fake.set(U, { state: 'running' });
      callsAtStart = w.fake.calls.length;
    };
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['info vm_shut_down', 'error vm_restore_not_off']);
    expect(stepOf('vm_restore_not_off')).toMatchObject({ itemName: NAME, data: { untouched: 1 } });
    expect(stepOf('vm_restored')).toBeUndefined();
    // After that end: no start, no shutdown, no destroy, no define; it runs as someone started it.
    expect(changingCalls(callsAtStart)).toEqual([]);
    expect(vmState()).toBe('running');
    expect(w.timeline.filter((t) => t.startsWith('rename'))).toEqual([]);
    expectFilesUntouched();
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('B1: started between the swap and the small files: interrupted, red, the VM not touched again', async () => {
    let callsAtStart = 0;
    w.beforeRename = (count) => {
      if (count !== 2) return;
      w.fake.set(U, { state: 'running' });
      callsAtStart = w.fake.calls.length;
    };
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['info vm_shut_down', 'error vm_restore_not_off', 'error vm_restore_interrupted']);
    expect(stepOf('vm_restore_not_off')!.data).toEqual({});
    expect(changingCalls(callsAtStart)).toEqual([]);
    expect(vmState()).toBe('running');
    expect(fs.readFileSync(w.fake.serverPath(NVRAM_AT), 'utf8')).toBe('altes nvram');
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).not.toBeNull();
    // Off the crash list, the memo closed (a second order is not refused by it).
    expect(w.units.list('vm')).toEqual([]);
    expect(readVmRestoreMemo(w.settings)).toBeNull();
  });

  it('B7: started by someone after the core\'s last look: vm_started_meanwhile is told, the result a warning', async () => {
    const upload = w.fake.volUpload.bind(w.fake);
    vi.spyOn(w.fake, 'volUpload').mockImplementation(async (pool, name, fromFile, signal) => {
      await upload(pool, name, fromFile, signal);
      if (name === 'tpm2-00.permall') w.fake.set(U, { state: 'running' });
    });
    expect(await run()).toBe('warning');
    expect(codes()).toEqual(['info vm_shut_down', 'info vm_restored', 'warning vm_started_meanwhile']);
    expect(vmState()).toBe('running');
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('B3: a running VM restored without „danach starten" stays off, leaves the crash list, nothing incomplete', async () => {
    expect(await run(w.request({ startAfter: false }))).toBe('ok');
    expect(codes()).toEqual(['info vm_shut_down', 'info vm_restored']);
    expect(calls('start')).toBe(0);
    expect(vmState()).toBe('shut off');
    expect(w.units.list('vm')).toEqual([]);
    expect(w.vms.settings(w.itemId).restoreIncompleteAt).toBeNull();
    expect(readVmRestoreMemo(w.settings)).toBeNull();
    expectFilesOfState();
    expectNoVmLeftOff(w.fake, w.units, { keptOff: [NAME] });
  });

  it('B6: another VM\'s memo open: the end before the shutdown, naming it; unreadable: without a name', async () => {
    const other = '7b2e9d14-1c3a-4e5f-8a9b-2c8e4a6f3d02';
    for (const [memo, data] of [[memoOf('lauf-eines-anderen', { uuid: other, name: 'Ubuntu Server' }), { name: 'Ubuntu Server' }], ['{kaputt', {}]] as const) {
      w.settings.set(VM_RESTORE_SETTING, memo);
      expect(await run()).toBe('error');
      expect(codes()).toEqual(['error vm_restore_other_open']);
      expect(stepOf('vm_restore_other_open')).toMatchObject({ itemName: NAME, data });
      expect(w.settings.get(VM_RESTORE_SETTING)).toBe(memo);
    }
    // Nothing touched: no shutdown, no destroy; restic wrote nothing.
    expect(changingCalls(0)).toEqual([]);
    expect(w.restic.restore).not.toHaveBeenCalled();
    expect(vmState()).toBe('running');
    expect(w.units.list('vm')).toEqual([]);
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('B11: the first replace fails with nothing changed: phase swap, unchanged, the VM runs again', async () => {
    w.beforeRename = (count) => {
      if (count === 1) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    };
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['info vm_shut_down', 'error whole_restore_failed', 'info vm_restore_left_untouched', 'info vm_started']);
    expect(stepOf('whole_restore_failed')!.data).toEqual({ path: NAME, phase: 'swap' });
    expect(w.restic.restore).toHaveBeenCalledTimes(2);
    expectFilesUntouched();
    expect(vmState()).toBe('running');
    expectNoVmLeftOff(w.fake, w.units);
  });
});

describe('a whole VM as a run: safeguards (B5)', () => {
  it('A: managedsave-remove fails: nothing replaced, the saved memory stays', async () => {
    w.fake.set(U, { state: 'shut off', managedSave: true });
    await noteVms(w.fake, w.units);
    w.fake.failNext('managedsave-remove', 'failed');
    expect(await run(w.request({ startAfter: false, expect: w.shown({ vm: 'off' }) }))).toBe('error');
    expect(codes()).toEqual(['error whole_restore_failed', 'info vm_restore_left_untouched']);
    expect(stepOf('whole_restore_failed')!.data).toEqual({ path: NAME, phase: 'start' });
    expect(w.restic.restore).not.toHaveBeenCalled();
    expect(w.fake.vm(U).managedSave).toBe(true);
    expectFilesUntouched();
    expectNoVmLeftOff(w.fake, w.units);
  });

  it('F: the core throws with this run\'s memo open: the VM is kept off, red, the memo stays for the next start', async () => {
    core.around = async (id) => {
      w.settings.set(VM_RESTORE_SETTING, memoOf(id));
      throw new Error('unerwartet');
    };
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['info vm_shut_down', 'error whole_restore_failed']);
    expect(stepOf('whole_restore_failed')!.data).toEqual({ path: NAME, phase: 'restore' });
    expect(calls('start')).toBe(0);
    expect(vmState()).toBe('shut off');
    expect(w.units.list('vm')).toEqual([]);
    expect(readVmRestoreMemo(w.settings)).toMatchObject({ runId });
    expectNoVmLeftOff(w.fake, w.units, { keptOff: [NAME] });
  });

  it('G: the core throws and its memo cannot be read: counts as open, the VM is kept off', async () => {
    core.around = async () => {
      w.settings.set(VM_RESTORE_SETTING, '{kaputt');
      throw new Error('unerwartet');
    };
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['info vm_shut_down', 'error whole_restore_failed']);
    expect(calls('start')).toBe(0);
    expect(vmState()).toBe('shut off');
    expect(w.settings.get(VM_RESTORE_SETTING)).toBe('{kaputt');
    expectNoVmLeftOff(w.fake, w.units, { keptOff: [NAME] });
  });

  it('C: after left_off the memo of another run is never closed', async () => {
    w.beforeRename = (count) => {
      if (count === 2) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    };
    const others = memoOf('lauf-eines-anderen', { uuid: '7b2e9d14-1c3a-4e5f-8a9b-2c8e4a6f3d02', name: 'Ubuntu Server' });
    core.around = async (_id, real) => {
      const end = await real();
      // Between the end of the core and the close: the memo is no longer this run's.
      w.settings.set(VM_RESTORE_SETTING, others);
      return end;
    };
    expect(await run()).toBe('error');
    expect(codes()).toEqual(['info vm_shut_down', 'error vm_restore_interrupted']);
    expect(w.settings.get(VM_RESTORE_SETTING)).toBe(others);
    expectNoVmLeftOff(w.fake, w.units, { keptOff: [NAME] });
  });

  it('B: a cancel at the end of the check: the end there, libvirt not asked again', async () => {
    // Every look at libvirt, reads included.
    const looks: string[] = [];
    for (const op of ['access', 'list', 'info', 'state', 'describe', 'snapshotNames'] as const) {
      const real = (w.fake[op] as (...args: unknown[]) => Promise<unknown>).bind(w.fake);
      vi.spyOn(w.fake as unknown as Record<typeof op, (...args: unknown[]) => Promise<unknown>>, op).mockImplementation(async (...args: unknown[]) => {
        looks.push(op);
        return real(...args);
      });
    }
    let looksAfterCheck = -1;
    checked.then = () => {
      w.cancel.abort();
      looksAfterCheck = looks.length;
    };
    expect(await run()).toBe('cancelled');
    expect(codes()).toEqual(['warning cancelled']);
    expect(looksAfterCheck).toBeGreaterThan(0);
    expect(looks.length).toBe(looksAfterCheck);
    expect(w.fake.calls).toEqual([]);
    expect(w.units.list('vm')).toEqual([]);
    expect(vmState()).toBe('running');
    expectFilesUntouched();

    // A VM gone today has no hold that would look at the cancel: the core is not begun either.
    w.fake.remove(U);
    w.cancel = new AbortController();
    expect(await run(w.request({ expect: w.shown({ vm: 'gone', description: 'restored' }) }))).toBe('cancelled');
    expect(codes()).toEqual(['warning cancelled']);
    expect(w.restic.restore).not.toHaveBeenCalled();
    expectFilesUntouched();
  });
});
