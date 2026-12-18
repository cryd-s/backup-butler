// The plan of a VM (design 2 „Platten nach Art“, 3, 6 step 2; VD10, VD11, VD21; VP14–VP16, VP19): which disks it
// has, which files of which chains go into its backup, and whether one of them keeps the VM from being shut down at
// all. Made before the shutdown from the description without passwords, and again after it (VP19). It only reads:
// the paths of the description and the names in the heads are checked with the rule for container paths
// (`classifyMount`, VP14) before a byte of a file is read. NVRAM and TPM state are task 8's: this plan only carries the
// facts of the description for them. No text of an error here holds a value of the description.
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { VmDisk, VmDiskStatus } from '../api-types.ts';
import { classifyMount } from '../docker/paths.ts';
import { fileCall } from '../fs/bounded.ts';
import { QCOW2_HEADER_READ_BYTES } from '../limits.ts';
import { DomainError, domainOf, type DomainDisk, type DomainFacts } from './domain.ts';
import { ChainError, chainOf, type ChainLink } from './qcow2.ts';
import { inPoolPlaces } from './small-files.ts';

export interface PlannedFile { path: string; format: 'raw' | 'qcow2'; sizeBytes: number; allocatedBytes: number | null; virtualBytes: number | null }
export interface PlannedDisk extends VmDisk { files: PlannedFile[]; reason: string | null }  // reason: ChainError.reason oder Zustand
/**
 * reason `not_allowed` (never a disk's status): an NVRAM or a TPM source of the description outside POOL_PLACE_ROOTS,
 * a place the app does not read through libvirt; the step `vm_file_problem` names the place.
 */
export type PlanProblem =
  | { code: 'vm_description_unreadable' }
  | { code: 'vm_file_problem'; path: string; reason: VmDiskStatus | 'not_allowed' };
export interface VmPlan {
  uuid: string; name: string; facts: DomainFacts;
  disks: PlannedDisk[];
  notSaved: { kind: 'iso' | 'passthrough' | 'elsewhere' | 'hostdev'; label: string; path: string | null }[];
  /** Alle Dateien aller readable Platten, oberstes Glied zuerst, ohne Doppelte. */
  files: PlannedFile[];
  chainLinks: number;      // Glieder über der Grundlage, alle Platten
  problems: PlanProblem[]; // leer: darf heruntergefahren werden (was die kleinen Dateien angeht, entscheidet Aufgabe 8)
  allocatedBytes: number | null; virtualBytes: number | null;
}
export interface PlanDeps {
  dataRoot: string; marked: () => readonly string[];
  /** Vorgaben: fsp.stat / fsp.open+read über fileCall. */
  stat?: (p: string) => Promise<{ size: number; blocks: number | null; isFile: boolean }>;
  readHead?: (p: string) => Promise<Uint8Array>;
  signal?: AbortSignal;
}

type NotSaved = VmPlan['notSaved'][number];

/** The first folders below dataRoot that are shfs, where `blocks` may be 0 for a file with content (U8, VP16). */
const SHFS_WAYS: readonly string[] = ['user', 'user0'];

/** A file of a chain that the rule of VP14 refuses; thrown from inside `chainOf` and caught per disk. */
class FileRefused extends Error {
  readonly status: Exclude<VmDiskStatus, 'readable'>;
  readonly path: string;
  constructor(status: Exclude<VmDiskStatus, 'readable'>, file: string) {
    super(`vm file: ${status}`);
    this.name = 'FileRefused';
    this.status = status;
    this.path = file;
  }
}

/**
 * Runs a read of `file`; an error of the file system (one with an errno code) means the file cannot be read now, which
 * counts as missing, as in `classifyMount`. A time limit, an abort and anything else without a code is thrown on.
 */
async function asRefusal<T>(file: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (typeof (err as NodeJS.ErrnoException | null)?.code === 'string') throw new FileRefused('missing', file);
    throw err;
  }
}

function defaultStat(signal?: AbortSignal): NonNullable<PlanDeps['stat']> {
  return async (p) => {
    const info = await fileCall(() => fsp.stat(p), signal);
    // VP16: Windows has no occupied size of its own to tell.
    const blocks = process.platform === 'win32' || typeof info.blocks !== 'number' ? null : info.blocks;
    return { size: info.size, blocks, isFile: info.isFile() };
  };
}

function defaultReadHead(signal?: AbortSignal): NonNullable<PlanDeps['readHead']> {
  return (p) =>
    fileCall(async () => {
      const handle = await fsp.open(p, 'r');
      try {
        const buffer = new Uint8Array(QCOW2_HEADER_READ_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    }, signal);
}

function isOnShfs(dataRoot: string, file: string): boolean {
  const rel = path.relative(path.resolve(dataRoot), path.resolve(file));
  const first = rel.split(/[\\/]/)[0] ?? '';
  return SHFS_WAYS.includes(first);
}

/** Where a disk goes when it is no file of the server's to back up; null: it is a disk the plan must check. */
function noteOf(disk: DomainDisk): NotSaved | 'skip' | null {
  const label = disk.source ?? disk.target;
  if (disk.device === 'cdrom' || disk.device === 'floppy') {
    // An empty drive is nothing; a file is an ISO; anything else is passed through or lies elsewhere.
    if (disk.source === null) return 'skip';
    if (disk.type === 'file') return { kind: 'iso', label, path: disk.source };
  }
  if (disk.type === 'block' || disk.type === 'nvme' || disk.device === 'lun') return { kind: 'passthrough', label, path: disk.source };
  if (disk.type === 'network' || disk.type === 'volume' || disk.type === 'vhostuser' || disk.type === 'vhostvdpa') {
    return { kind: 'elsewhere', label, path: disk.source };
  }
  if (disk.device === 'cdrom' || disk.device === 'floppy') return { kind: 'passthrough', label, path: disk.source };
  return null;
}

/** The plan of one disk of device `disk` whose data lies in files (or should). */
async function planDisk(
  deps: PlanDeps,
  disk: DomainDisk,
  check: (file: string) => Promise<void>,
  stat: NonNullable<PlanDeps['stat']>,
  readHead: NonNullable<PlanDeps['readHead']>,
): Promise<{ disk: PlannedDisk; problem: PlanProblem | null }> {
  const format: VmDisk['format'] = disk.format === 'raw' || disk.format === 'qcow2' ? disk.format : 'other';
  const top = disk.source;
  const failed = (status: Exclude<VmDiskStatus, 'readable'>, reason: string, at: string): { disk: PlannedDisk; problem: PlanProblem } => ({
    disk: { target: disk.target, path: top ?? '', format, chain: top === null ? [] : [top], virtualBytes: null, allocatedBytes: null, status, files: [], reason },
    problem: { code: 'vm_file_problem', path: at, reason: status },
  });

  // No file named: the file of the disk is missing (design 2); the step names the disk by its target.
  if (top === null) return failed('missing', 'missing', disk.target);
  // VP15: only raw and qcow2, and a disk without a format is red too (libvirt would take raw).
  if (disk.type !== 'file' || format === 'other') return failed('unsupported', 'unsupported', top);

  const files: PlannedFile[] = [];
  try {
    const links: ChainLink[] = await chainOf(top, format, async (file) => {
      await check(file);
      return asRefusal(file, () => readHead(file));
    });
    for (const link of links) {
      // chainOf reads only the qcow2 links; a raw one is checked here (a cached check costs nothing).
      await check(link.path);
      const info = await asRefusal(link.path, () => stat(link.path));
      if (!info.isFile) throw new FileRefused('missing', link.path);
      const unknown = info.blocks === null || (info.blocks === 0 && info.size > 0 && isOnShfs(deps.dataRoot, link.path));
      files.push({
        path: link.path,
        format: link.format,
        sizeBytes: info.size,
        allocatedBytes: unknown ? null : info.blocks! * 512,
        // Design 3: of a raw file its size, of a qcow2 file what its head says.
        virtualBytes: link.format === 'raw' ? info.size : link.virtualBytes,
      });
    }
  } catch (err) {
    if (err instanceof FileRefused) return failed(err.status, err.status, err.path);
    if (err instanceof ChainError) return failed('unsupported', err.reason, err.path === '' ? top : err.path);
    throw err;
  }

  return {
    disk: {
      target: disk.target,
      path: top,
      format,
      chain: files.map((f) => f.path),
      virtualBytes: files[0]!.virtualBytes,
      allocatedBytes: sumOrNull(files.map((f) => f.allocatedBytes)),
      status: 'readable',
      files,
      reason: null,
    },
    problem: null,
  };
}

function sumOrNull(values: readonly (number | null)[]): number | null {
  let sum = 0;
  for (const value of values) {
    if (value === null) return null;
    sum += value;
  }
  return sum;
}

function unreadablePlan(uuid: string): VmPlan {
  return {
    uuid,
    name: '',
    facts: { name: '', uuid, disks: [], nvram: null, tpm: null, hostdevs: [], secrets: [], isos: [] },
    disks: [],
    notSaved: [],
    files: [],
    chainLinks: 0,
    problems: [{ code: 'vm_description_unreadable' }],
    allocatedBytes: null,
    virtualBytes: null,
  };
}

/**
 * Plans the backup of a VM from its description: one PlannedDisk per disk whose data lies (or should lie) in a file,
 * a note for every ISO file, passed-through drive, disk elsewhere and passed-through device, and a problem for every
 * disk that keeps the VM from being shut down and backed up. A description that cannot be read (or is another VM's)
 * gives one problem and nothing else is looked at. Throws only what is no answer about a file (an abort, a time limit).
 */
export async function planVm(deps: PlanDeps, xml: string, uuid: string): Promise<VmPlan> {
  deps.signal?.throwIfAborted();
  let facts: DomainFacts;
  try {
    facts = domainOf(xml, uuid);
  } catch (err) {
    if (err instanceof DomainError) return unreadablePlan(uuid);
    throw err;
  }

  const marked = deps.marked();
  const stat = deps.stat ?? defaultStat(deps.signal);
  const readHead = deps.readHead ?? defaultReadHead(deps.signal);
  // One look per path, for every disk of this plan (two disks may share a base).
  const checked = new Map<string, Exclude<VmDiskStatus, 'readable'> | null>();
  const check = async (file: string): Promise<void> => {
    deps.signal?.throwIfAborted();
    let status = checked.get(file);
    if (status === undefined) {
      const found = await classifyMount(deps.dataRoot, { type: 'bind', source: file, destination: file, rw: false }, marked);
      status =
        found.status === 'readable'
          ? found.type === 'dir' ? 'unsupported' : null
          : found.status === 'outside' || found.status === 'missing' || found.status === 'link' || found.status === 'marked'
            ? found.status
            : 'unsupported';
      checked.set(file, status);
    }
    if (status !== null) throw new FileRefused(status, file);
  };

  const disks: PlannedDisk[] = [];
  const notSaved: NotSaved[] = [];
  const problems: PlanProblem[] = [];
  for (const disk of facts.disks) {
    deps.signal?.throwIfAborted();
    const note = noteOf(disk);
    if (note === 'skip') continue;
    if (note !== null) {
      notSaved.push(note);
      continue;
    }
    const planned = await planDisk(deps, disk, check, stat, readHead);
    disks.push(planned.disk);
    if (planned.problem !== null) problems.push(planned.problem);
  }
  for (const hostdev of facts.hostdevs) notSaved.push({ kind: 'hostdev', label: hostdev.label, path: null });
  // NVRAM and an emulated TPM's source are read through a libvirt pool: only inside the fence (A11). A form the app
  // cannot read is the small files' problem (vm_file_missing), not this one.
  if (facts.nvram !== null && 'path' in facts.nvram && !inPoolPlaces(facts.nvram.path)) {
    problems.push({ code: 'vm_file_problem', path: facts.nvram.path, reason: 'not_allowed' });
  }
  const tpmSource = facts.tpm?.backend === 'emulator' ? facts.tpm.source : null;
  if (tpmSource != null && !inPoolPlaces(tpmSource.path)) {
    problems.push({ code: 'vm_file_problem', path: tpmSource.path, reason: 'not_allowed' });
  }

  const readable = disks.filter((d) => d.status === 'readable');
  const files: PlannedFile[] = [];
  const seen = new Set<string>();
  for (const file of readable.flatMap((d) => d.files)) {
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    files.push(file);
  }

  return {
    uuid: facts.uuid,
    name: facts.name,
    facts,
    disks,
    notSaved,
    files,
    chainLinks: readable.reduce((n, d) => n + d.files.length - 1, 0),
    problems,
    allocatedBytes: sumOrNull(files.map((f) => f.allocatedBytes)),
    virtualBytes: sumOrNull(readable.map((d) => d.virtualBytes)),
  };
}

/** What VP19 compares of a plan: target → files of the chain, the NVRAM path, the TPM. */
function shapeOf(plan: VmPlan): string {
  const disks = plan.disks
    .map((d) => [d.target, d.format, ...d.chain])
    .sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
  const nvram = plan.facts.nvram === null ? null : 'path' in plan.facts.nvram ? plan.facts.nvram.path : 'unreadable';
  const tpm = plan.facts.tpm === null ? null : [plan.facts.tpm.backend, plan.facts.tpm.version, plan.facts.tpm.source?.type ?? null, plan.facts.tpm.source?.path ?? null];
  return JSON.stringify({ disks, nvram, tpm });
}

/** VP19: true, wenn target→oberstes Glied, NVRAM-Pfad oder TPM (Version, source) abweichen. */
export function planDiffers(a: VmPlan, b: VmPlan): boolean {
  const unreadable = (p: VmPlan) => p.problems.some((x) => x.code === 'vm_description_unreadable');
  if (unreadable(a) || unreadable(b)) return true;
  return shapeOf(a) !== shapeOf(b);
}
