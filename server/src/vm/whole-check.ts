import fsp from 'node:fs/promises';
import path from 'node:path';
import type { VmAccessState, VmWholeCheck, VmWholeFile, VmWholeRefusal } from '../api-types.ts';
import { fileCall } from '../fs/bounded.ts';
import { PathError, resolveInside } from '../fs/paths.ts';
import {
  limitSignal, QCOW2_HEADER_READ_BYTES, TimeLimitError, VM_DESCRIPTION_MAX_BYTES, VM_RESTORE_SPACE_FACTOR, VM_RESTORE_SPACE_SPARE,
  VM_STATE_FOLDER_LIST_MAX, type Limits,
} from '../limits.ts';
import type { DumpCall, RepoAccess, ResticClient } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { DomainError, domainOf, type DomainFacts } from './domain.ts';
import { MANIFEST_FILE, ManifestError, parseManifest, type VmManifest } from './manifest.ts';
import { chainOf } from './qcow2.ts';
import { freeBytesAt, realPlaceOf, wayOf, type SpaceInput } from './real-place.ts';
import { inPoolPlaces } from './small-files.ts';
import { UUID_PATTERN, VirshError, type VmEngine, type VmInfo, type VmRunState } from './types.ts';

// The check before a whole VM is played back (design 9 „Prüfen" 1 to 6, „Zwei Wege"; VD28 to VD31, VD40, VD41; VP21,
// VP24, VP26, VP29). It only reads: the manifest and the description of the state (restic dump into memory, never to a
// file), libvirt without --security-info (list, dominfo, dumpxml, snapshot-list), the heads of disk files, lstat and
// statfs. It decides which files a later step replaces and whether it may: every refusal comes before anything is
// touched. The description of the state holds passwords: it is parsed in memory (domainOf) and only its disk targets,
// disk paths and ISO paths are looked at; none of it goes into an error, a log line or the answer.

/** The file of the description in the folder of a state (design 4). */
export const DESCRIPTION_FILE = 'vm.xml';

export interface VmWholePlan {
  uuid: string; name: string; itemId: string; stateId: string; manifest: VmManifest;
  vmToday: VmInfo | null;
  files: { statePath: string; realPath: string; drive: string | null; existsNow: boolean; allocatedBytes: number; sizeBytes: number }[];
  way: 'beside' | 'delete_first';
  defineFromState: boolean;
}

export interface VmWholeCheckDeps {
  /** listDir: the folders of the disk files in the state's tree (A1); required, so that no caller skips that look. */
  engine: VmEngine; restic: Pick<ResticClient, 'dump' | 'listDir'>; repo: RepoAccess; dataRoot: string; metaRoot: string;
  limits: Limits; statfs?: (dir: string) => Promise<{ bavail: number; bsize: number }>;
}

export interface VmWholeInput {
  itemId: string; itemName: string; stateId: string; stateTime: string;
  /**
   * The paths of the state as restic keeps them (SnapshotInfo.paths): the folder `<metaRoot>/vm/<uuid>` among them
   * names the UUID and where manifest and description lie; every disk file of the manifest must be one of them.
   */
  statePaths: readonly string[];
  /** The wait of the VM (VmStore.settings), told by the dialog; for a removed VM the default. */
  shutdownWaitSeconds: number;
}

/**
 * States in which the VM is off (nothing to shut down). Not `crashed`: libvirt keeps the qemu process of a crashed VM,
 * its files are not free (B4); the check refuses it.
 */
const OFF: ReadonlySet<VmRunState> = new Set(['shut off']);
/** States in which the VM is paused or asleep: no whole restore (design 9 Ablauf 2). */
const PAUSED: ReadonlySet<VmRunState> = new Set(['paused', 'pmsuspended']);
/** Kinds of a VirshError that tell why libvirt cannot be reached at all. */
const ACCESS_KINDS: readonly VmAccessState[] = ['no_socket', 'no_access', 'unreachable', 'no_client'];
/** Disks that are no disk of the VM's own (design 2: ISO files). */
const NO_DISK: ReadonlySet<string> = new Set(['cdrom', 'floppy']);

/** libvirt did not answer, or not as it should (VP29): the check refuses with `libvirt`. */
class LibvirtDown {
  readonly access: Exclude<VmAccessState, 'ok'>;
  constructor(access: Exclude<VmAccessState, 'ok'>) {
    this.access = access;
  }
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** The bytes of a dump, at most `max`; null above it or when the dump fails. Never throws. */
async function readAtMost(call: DumpCall, max: number): Promise<Buffer | null> {
  const ended = call.done.then(() => true, () => false);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of call.stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > max) {
        call.stream.destroy();
        await ended;
        return null;
      }
      chunks.push(bytes);
    }
  } catch {
    await ended;
    return null;
  }
  return (await ended) ? Buffer.concat(chunks) : null;
}

/** A path as the check compares it (the same file under two spellings is one key). */
function keyOf(p: string): string {
  return path.resolve(p);
}

/** The disks of a description that are the VM's own: target → the top file, as it names them. */
function disksOf(facts: DomainFacts): Map<string, string | null> {
  const disks = new Map<string, string | null>();
  for (const disk of facts.disks) {
    if (NO_DISK.has(disk.device)) continue;
    disks.set(disk.target, disk.source === null ? null : path.posix.normalize(disk.source));
  }
  return disks;
}

function sameDisks(a: Map<string, string | null>, b: Map<string, string | null>): boolean {
  if (a.size !== b.size) return false;
  for (const [target, source] of a) {
    if (!b.has(target) || b.get(target) !== source) return false;
  }
  return true;
}

/** The first QCOW2_HEADER_READ_BYTES of a file (the head of a qcow2 file). */
async function readHead(file: string, signal?: AbortSignal): Promise<Uint8Array> {
  return fileCall(async () => {
    const handle = await fsp.open(path.resolve(file), 'r');
    try {
      const buffer = Buffer.alloc(QCOW2_HEADER_READ_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }, signal);
}

/** How many bytes a file takes on its drive (stat blocks; the size where they are not told); null when it is not there. */
async function allocatedNow(file: string, signal?: AbortSignal): Promise<number | null> {
  try {
    const info = await fileCall(() => fsp.lstat(file), signal);
    return Number.isSafeInteger(info.blocks) && info.blocks >= 0 ? Math.min(info.size, info.blocks * 512) : info.size;
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}

/** The nearest folder at or above `dir` that is there, not above `drive`; null when there is none. */
async function nearestFolder(dir: string, drive: string, signal?: AbortSignal): Promise<string | null> {
  let at = path.resolve(dir);
  const top = path.resolve(drive);
  for (;;) {
    try {
      const info = await fileCall(() => fsp.lstat(at), signal);
      if (info.isDirectory() && !info.isSymbolicLink()) return at;
    } catch (err) {
      if (signal?.aborted) throw err;
      if (!isMissing(err)) return null;
    }
    if (at === top) return null;
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
}

/** One group of wayOf: a drive (the inputs of one drive added up), or one file over /mnt/user on its own. */
function groupsOf(inputs: readonly SpaceInput[]): SpaceInput[] {
  const byDrive = new Map<string, SpaceInput>();
  const groups: SpaceInput[] = [];
  for (const input of inputs) {
    const sum = input.drive === null ? undefined : byDrive.get(input.drive);
    if (sum === undefined) {
      const copy = { ...input };
      if (input.drive !== null) byDrive.set(input.drive, copy);
      groups.push(copy);
      continue;
    }
    sum.newBytes += input.newBytes;
    sum.oldBytes += input.oldBytes;
    if (input.freeBytes !== null) sum.freeBytes = sum.freeBytes === null ? input.freeBytes : Math.min(sum.freeBytes, input.freeBytes);
  }
  return groups;
}

/** The 1 GiB on top beside, except on a drive with nothing to delete that fits without it (wayOf). */
function spareOf(g: SpaceInput): number {
  return g.oldBytes === 0 && g.freeBytes !== null && g.freeBytes < neededFor(g.newBytes) + VM_RESTORE_SPACE_SPARE ? 0 : VM_RESTORE_SPACE_SPARE;
}

/** new × 1.1 in whole bytes, as wayOf counts it. */
function neededFor(newBytes: number): number {
  return Math.round(newBytes * VM_RESTORE_SPACE_FACTOR);
}

/**
 * Only reads. The target is checked by the caller (VD40). plan is null when refusal is set. Refusals, the first that
 * holds: no_manifest (manifest or description of the state missing or invalid, or a disk file missing in its tree),
 * place (a small file or the TPM folder of the manifest outside POOL_PLACE_ROOTS), libvirt (access not ok, or libvirt
 * not answering), paused, crashed, name_taken, has_snapshots (snapshot-list or a chain of today's disks longer than one), place
 * and place_ambiguous (realPlaceOf of each file), used_by_other (the descriptions of all other VMs without passwords,
 * compared by real place and by path, chains followed), no_space (wayOf).
 */
export async function checkVmWhole(
  deps: VmWholeCheckDeps,
  input: VmWholeInput,
  signal?: AbortSignal,
): Promise<{ check: VmWholeCheck; plan: VmWholePlan | null }> {
  const check: VmWholeCheck = {
    name: input.itemName, uuid: '', stateTime: input.stateTime,
    vm: 'gone', managedSave: false, shutdownWaitSeconds: input.shutdownWaitSeconds,
    files: [], nvram: false, tpm: false, description: 'kept', missingIsos: [],
    way: null, freeBytes: null, neededBytes: 0, refusal: null,
  };
  const refuse = (refusal: VmWholeRefusal): { check: VmWholeCheck; plan: null } => ({
    check: { ...check, files: [], missingIsos: [], way: null, freeBytes: null, neededBytes: 0, refusal }, plan: null,
  });

  // 1. The state: manifest and description, read into memory only.
  const state = await stateOf(deps, input, signal);
  if (state === null) return refuse({ reason: 'no_manifest' });
  const { manifest, described } = state;
  const { uuid } = manifest;
  check.uuid = uuid;
  check.nvram = manifest.smallFiles.some((file) => file.kind === 'nvram');
  check.tpm = manifest.smallFiles.some((file) => file.kind === 'tpm');
  // Every place a later step writes through a libvirt pool: only inside the fence (A11).
  const poolPlaces = [
    ...manifest.smallFiles.map((file) => file.serverPath),
    ...(manifest.tpm === null ? [] : [manifest.tpm.dir, ...(manifest.tpm.source === null ? [] : [manifest.tpm.source.path])]),
  ];
  const outside = poolPlaces.find((place) => !inPoolPlaces(place));
  if (outside !== undefined) return refuse({ reason: 'place', path: outside });

  try {
    return await checkToday(deps, input, check, manifest, described, refuse, signal);
  } catch (err) {
    if (err instanceof LibvirtDown) return refuse({ reason: 'libvirt', access: err.access });
    throw err;
  }
}

async function checkToday(
  deps: VmWholeCheckDeps,
  input: VmWholeInput,
  check: VmWholeCheck,
  manifest: VmManifest,
  described: DomainFacts,
  refuse: (refusal: VmWholeRefusal) => { check: VmWholeCheck; plan: null },
  signal: AbortSignal | undefined,
): Promise<{ check: VmWholeCheck; plan: VmWholePlan | null }> {
  const { engine, limits, dataRoot } = deps;
  const { uuid } = manifest;

  /** A read of libvirt within VIRSH_CALL_MS; libvirt failing is LibvirtDown, `not_found` is null. */
  const ask = async <T>(work: (limited: AbortSignal) => Promise<T>): Promise<T | null> => {
    try {
      return await work(limitSignal(limits.vm.virshCallMs, signal));
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      if (err instanceof VirshError) {
        if (err.kind === 'not_found') return null;
        throw new LibvirtDown((ACCESS_KINDS as readonly string[]).includes(err.kind) ? (err.kind as LibvirtDown['access']) : 'unreachable');
      }
      if (err instanceof TimeLimitError) throw new LibvirtDown('unreachable');
      throw err;
    }
  };
  const must = async <T>(work: (limited: AbortSignal) => Promise<T>): Promise<T> => {
    const value = await ask(work);
    if (value === null) throw new LibvirtDown('unreachable');
    return value;
  };
  /** Each look at the disk within FILE_ACCESS_MS. */
  const fileSignal = (): AbortSignal => limitSignal(limits.fileAccessMs, signal);
  /** The chain of a disk (top first), or only the top when it cannot be read. */
  const chainPaths = async (source: string, format: string | null): Promise<string[]> => {
    if (format !== 'qcow2') return [source];
    try {
      const links = await chainOf(source, 'qcow2', (p) => readHead(p, fileSignal()));
      return links.map((link) => link.path);
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      return [source];
    }
  };

  // 2. libvirt reachable.
  const access = await must((s) => engine.access(s));
  if (access !== 'ok') throw new LibvirtDown(access);

  // 3. The VM today.
  const vmToday = await ask((s) => engine.info(uuid, s));
  check.vm = vmToday === null ? 'gone' : OFF.has(vmToday.state) ? 'off' : 'running';
  check.managedSave = vmToday?.managedSave ?? false;
  if (vmToday !== null && PAUSED.has(vmToday.state)) return refuse({ reason: 'paused' });
  if (vmToday?.state === 'crashed') return refuse({ reason: 'crashed' });

  // Another VM with the name of the state.
  const others: { uuid: string; name: string }[] = [];
  for (const other of await must((s) => engine.list(s))) {
    if (other === uuid) continue;
    const info = await ask((s) => engine.info(other, s));
    if (info === null) continue;
    if (info.name === manifest.name) return refuse({ reason: 'name_taken', otherName: info.name });
    others.push({ uuid: other, name: info.name });
  }

  // Snapshots today: libvirt's list, or a chain of today's disks longer than one link.
  let today: DomainFacts | null = null;
  if (vmToday !== null) {
    // A VM gone since dominfo has no snapshots; its description is then null as well, and the one of the state is laid.
    const names = (await ask((s) => engine.snapshotNames(uuid, s))) ?? [];
    if (names.length > 0) return refuse({ reason: 'has_snapshots' });
    const xml = await ask((s) => engine.describe(uuid, { secure: false }, s));
    today = xml === null ? null : factsOf(xml, uuid);
    for (const disk of today?.disks ?? []) {
      if (NO_DISK.has(disk.device) || disk.type !== 'file' || disk.source === null) continue;
      if ((await chainPaths(disk.source, disk.format)).length > 1) return refuse({ reason: 'has_snapshots' });
    }
  }

  // 4. Where each file of the chains of the state lies today.
  const seen = new Set<string>();
  const links = manifest.disks.flatMap((disk) => disk.chain).filter((link) => {
    const key = keyOf(link.path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const files: VmWholePlan['files'] = [];
  const shown: VmWholeFile[] = [];
  for (const link of links) {
    let place;
    try {
      place = await realPlaceOf(dataRoot, link.path, fileSignal());
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      return refuse({ reason: 'place', path: link.path });
    }
    if (place.kind === 'refused') return refuse({ reason: 'place', path: link.path });
    if (place.kind === 'ambiguous') return refuse({ reason: 'place_ambiguous', path: link.path });
    const existsNow = place.kind === 'found';
    const realPath = place.kind === 'found' ? place.real : path.join(place.dir, path.basename(keyOf(link.path)));
    files.push({
      statePath: link.path, realPath, drive: place.drive, existsNow,
      allocatedBytes: link.allocatedBytes ?? link.sizeBytes, sizeBytes: link.sizeBytes,
    });
    shown.push({ path: link.path, realPath, existsNow, sizeBytes: link.sizeBytes, allocatedBytes: link.allocatedBytes });
  }

  // A file another VM names today (its disks and their chains), by path and by real place.
  const ours = new Map<string, string>();
  for (const file of files) {
    ours.set(keyOf(file.statePath), file.statePath);
    ours.set(keyOf(file.realPath), file.statePath);
  }
  for (const other of others) {
    const xml = await ask((s) => engine.describe(other.uuid, { secure: false }, s));
    const facts = xml === null ? null : factsOf(xml, other.uuid);
    if (facts === null) continue;
    for (const disk of facts.disks) {
      if (disk.type !== 'file' || disk.source === null) continue;
      for (const used of await chainPaths(disk.source, disk.format)) {
        const keys = [keyOf(used)];
        try {
          const place = await realPlaceOf(dataRoot, used, fileSignal());
          if (place.kind === 'found') keys.push(keyOf(place.real));
        } catch (err) {
          if (signal?.aborted) throw signal.reason;
        }
        const hit = keys.map((key) => ours.get(key)).find((statePath) => statePath !== undefined);
        if (hit !== undefined) return refuse({ reason: 'used_by_other', path: hit, otherName: other.name });
      }
    }
  }

  // Free space per drive (VP24): the real folder of a file there, the nearest folder there of a missing one.
  const inputs: SpaceInput[] = [];
  for (const file of files) {
    let freeBytes: number | null = null;
    if (file.drive !== null) {
      const dir = file.existsNow ? path.dirname(file.realPath) : await nearestFolder(path.dirname(file.realPath), file.drive, fileSignal());
      if (dir !== null) freeBytes = await freeBytesAt(dataRoot, dir, deps.statfs);
    }
    const oldBytes = file.existsNow ? (await allocatedNow(file.realPath, fileSignal())) ?? 0 : 0;
    inputs.push({ drive: file.drive, freeBytes, newBytes: file.allocatedBytes, oldBytes });
  }
  const way = wayOf(inputs);
  const groups = groupsOf(inputs);
  if (way === null) {
    const short = groups.find((g) => g.freeBytes !== null && g.freeBytes + g.oldBytes < neededFor(g.newBytes))!;
    return refuse({ reason: 'no_space', neededBytes: Math.max(0, neededFor(short.newBytes) - short.oldBytes), freeBytes: short.freeBytes });
  }
  check.way = way;
  check.neededBytes = groups.reduce(
    (sum, g) => sum + (way === 'beside' ? neededFor(g.newBytes) + spareOf(g) : Math.max(0, neededFor(g.newBytes) - g.oldBytes)),
    0,
  );
  check.freeBytes = groups.some((g) => g.freeBytes === null) ? null : groups.reduce((sum, g) => sum + g.freeBytes!, 0);
  check.files = shown;

  // 5. The description: from the state when the VM is gone or its disks differ today (VD30).
  const defineFromState = vmToday === null || today === null || !sameDisks(disksOf(today), disksOf(described));
  check.description = defineFromState ? 'restored' : 'kept';

  // 6. ISO files of the state's description that are missing today (only those the app can see below dataRoot).
  check.missingIsos = await missingIsos(dataRoot, described.isos, fileSignal, signal);

  return {
    check,
    plan: {
      uuid, name: input.itemName, itemId: input.itemId, stateId: input.stateId, manifest,
      vmToday, files, way, defineFromState,
    },
  };
}

/** A description of libvirt read in memory; null when the reader does not know it (it is then not looked at). */
function factsOf(xml: string, uuid: string): DomainFacts | null {
  try {
    return domainOf(xml, uuid);
  } catch (err) {
    if (err instanceof DomainError) return null;
    throw err;
  }
}

async function missingIsos(
  dataRoot: string,
  isos: readonly string[],
  fileSignal: () => AbortSignal,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  const missing: string[] = [];
  for (const iso of new Set(isos)) {
    let at: string;
    try {
      at = resolveInside(dataRoot, iso);
    } catch (err) {
      if (err instanceof PathError) continue;
      throw err;
    }
    try {
      await fileCall(() => fsp.stat(at), fileSignal());
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      if (isMissing(err)) missing.push(iso);
    }
  }
  return missing;
}

/** Whether every disk file of the manifest is a file in the state's tree; false when a listing fails or is cut off. */
async function chainInTree(deps: VmWholeCheckDeps, input: VmWholeInput, manifest: VmManifest, signal: AbortSignal | undefined): Promise<boolean> {
  const listDir = deps.restic.listDir.bind(deps.restic);
  const byFolder = new Map<string, Set<string>>();
  for (const link of manifest.disks.flatMap((disk) => disk.chain)) {
    const folder = treePathOf(path.dirname(link.path)).replace(/\/+$/, '');
    const names = byFolder.get(folder) ?? new Set<string>();
    names.add(path.basename(link.path));
    byFolder.set(folder, names);
  }
  for (const [folder, names] of byFolder) {
    let listing;
    try {
      listing = await listDir(deps.repo, input.stateId, folder, VM_STATE_FOLDER_LIST_MAX, limitSignal(deps.limits.downloadSilenceMs, signal));
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      return false;
    }
    if (!listing.found) return false;
    for (const name of names) {
      if (!listing.entries.some((entry) => entry.name === name && entry.type === 'file')) return false;
    }
  }
  return true;
}

/**
 * Manifest and description of the state (restic dump into memory, at most 1 MiB each), or null when the state has
 * no folder of a VM, either is missing or invalid, the UUIDs differ, or a disk file of the manifest is not in the
 * state. Only the caller's abort is thrown.
 */
async function stateOf(
  deps: VmWholeCheckDeps,
  input: VmWholeInput,
  signal: AbortSignal | undefined,
): Promise<{ manifest: VmManifest; described: DomainFacts } | null> {
  const vmRoot = keyOf(path.join(deps.metaRoot, 'vm'));
  const folders = input.statePaths.filter((p) => keyOf(path.dirname(p)) === vmRoot && UUID_PATTERN.test(path.basename(p)));
  if (folders.length !== 1) return null;
  const folder = folders[0]!;
  const uuid = path.basename(folder);
  const tree = treePathOf(folder).replace(/\/+$/, '');

  const read = async (name: string): Promise<string | null> => {
    const call = deps.restic.dump(deps.repo, input.stateId, `${tree}/${name}`, deps.limits.downloadSilenceMs, signal);
    const bytes = await readAtMost(call, VM_DESCRIPTION_MAX_BYTES);
    if (signal?.aborted) throw signal.reason;
    return bytes === null ? null : bytes.toString('utf8');
  };

  const manifestText = await read(MANIFEST_FILE);
  if (manifestText === null) return null;
  let manifest: VmManifest;
  try {
    manifest = parseManifest(manifestText);
  } catch (err) {
    if (err instanceof ManifestError) return null;
    throw err;
  }
  if (manifest.uuid !== uuid) return null;
  const inState = new Set(input.statePaths.map(keyOf));
  if (manifest.disks.some((disk) => disk.chain.length === 0 || disk.chain.some((link) => !inState.has(keyOf(link.path))))) return null;
  // The paths of a snapshot stay even when restic could not read a file (an incomplete state): the tree must hold each
  // disk file as a file (A1). One listing per folder of disk files, bounded like the dumps.
  if (!(await chainInTree(deps, input, manifest, signal))) return null;

  const xml = await read(DESCRIPTION_FILE);
  if (xml === null) return null;
  const described = factsOf(xml, uuid);
  if (described === null || described.name !== manifest.name) return null;
  return { manifest, described };
}
