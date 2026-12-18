// NVRAM, TPM state and Unraid's snapshot file of a VM, read and written through libvirt (VD7, VD8; design 4 and 9):
// the app never looks below its own /etc/libvirt. Every path here is a path of the SERVER, reached only through
// short-lived storage pools `ub-<8 hex>` that libvirt sees with the eyes of the server.
//
// Rules this file keeps:
// - One pool at a time, on exactly the folder of the file; every pool is removed in `finally` (also after an error
//   or an abort: the removal never gets the signal). Never pool-delete (the engine has none).
// - vol-delete only while putting files back, only on a name the manifest gives, only on a plain file, only in the
//   folder the file is put into.
// - The bytes of NVRAM and TPM (keys) go only into the VM's folder below META_ROOT (files 0600). No error message and
//   no log line carries a file's content, a name of a file in a TPM folder, or a text of virsh: only op and kind.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileCall } from '../fs/bounded.ts';
import { VM_NVRAM_MAX_BYTES, VM_SNAPSHOTDB_MAX_BYTES, VM_TPM_MAX_BYTES } from '../limits.ts';
import type { DomainFacts, DomainTpm } from './domain.ts';
import type { ManifestSmallFile, VmManifest } from './manifest.ts';
import { UUID_PATTERN, VirshError } from './types.ts';
import type { TempPool, VmEngine, VolInfo } from './types.ts';

const posix = path.posix;

export interface SmallFilesDeps {
  engine: VmEngine;
  log?: (line: string) => void;
  /**
   * META_ROOT, the only place the real engine takes local files from. Given, fetch and put refuse a metaDir / fromDir
   * outside it before anything is touched.
   */
  metaRoot: string;
}

type Kind = ManifestSmallFile['kind'];

/** Where Unraid makes the TPM folders (rc.libvirt); looked at second, after a source of the description (ruling 2). */
const TPM_STATES = '/etc/libvirt/qemu/swtpm/tpm-states';
/** The fixed tops of the places of VD8: pool-build may make the folders below one, never the top itself. */
const TPM_TOPS = [TPM_STATES, '/var/lib/libvirt/swtpm', '/etc/libvirt/swtpm'] as const;
const SNAPSHOT_DB_ROOT = '/etc/libvirt/qemu/snapshotdb';
const SNAPSHOT_DB_NAME = 'snapshots.db';

/** Names of the files in the VM's folder (VP21). */
const NVRAM_FILE = 'nvram.fd';
const TPM_DIR = 'tpm';
const SNAPSHOT_DB_FILE = 'snapshots/unraid-snapshots.db';

const MAX_BYTES: Record<Kind, number> = { nvram: VM_NVRAM_MAX_BYTES, tpm: VM_TPM_MAX_BYTES, snapshotdb: VM_SNAPSHOTDB_MAX_BYTES };

function tpmSub(version: DomainTpm['version']): string {
  return version === '1.2' ? 'tpm1.2' : 'tpm2';
}

/** The file whose presence makes a TPM place the found one (VP7). */
function permallOf(version: DomainTpm['version']): string {
  return version === '1.2' ? 'tpm-00.permall' : 'tpm2-00.permall';
}

/** An absolute path of the server below `/`, without `.`, `..`, NUL or a back slash, without a slash at its end; else null. */
function serverPath(p: unknown): string | null {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0') || p.includes('\\')) return null;
  const parts = p.split('/').filter((part) => part !== '');
  // The root itself is never a place of a small file (nor of its folder).
  if (parts.length === 0 || parts.includes('.') || parts.includes('..')) return null;
  return `/${parts.join('/')}`;
}

/**
 * The fence of every place the app reads or writes through a libvirt pool (NVRAM, the TPM state folder, Unraid's
 * snapshot file): only below one of these folders of the server, never at one itself. libvirt runs as root and would
 * read or write any place a description names (an NVRAM of `/etc/shadow`).
 */
export const POOL_PLACE_ROOTS: readonly string[] = ['/etc/libvirt', '/var/lib/libvirt', '/mnt'];

/** Whether `p` is a place of the server inside the fence: posix-normalized, absolute, without `.` or `..`, below a root. */
export function inPoolPlaces(p: unknown): boolean {
  const at = serverPath(p);
  return at !== null && POOL_PLACE_ROOTS.some((root) => at.startsWith(`${root}/`));
}

/** A name of a file inside a folder: no slash, no back slash, no NUL, not `.` or `..`. */
function plainName(name: unknown): name is string {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);
}

/** Die Orte aus VD8 in ihrer Reihenfolge; bei 1.2 'tpm1.2'. A source of the description comes first (a folder, or for type file the file). */
export function tpmCandidates(uuid: string, tpm: DomainTpm): string[] {
  if (!UUID_PATTERN.test(uuid)) throw new Error('vm small files: not a uuid');
  const sub = tpmSub(tpm.version);
  const places = [`${TPM_STATES}/${uuid}/${sub}`, `/var/lib/libvirt/swtpm/${uuid}/${sub}`, `/etc/libvirt/swtpm/${uuid}/${sub}`];
  if (tpm.source !== null) places.unshift(serverPath(tpm.source.path) ?? tpm.source.path);
  return places;
}

/** /etc/libvirt/qemu/snapshotdb/<Name>; throws for a name that is no plain folder name. */
export function snapshotDbDir(name: string): string {
  if (!plainName(name)) throw new Error('vm small files: not a plain name');
  return `${SNAPSHOT_DB_ROOT}/${name}`;
}

export interface LocatedSmallFiles {
  nvram: { dir: string; name: string } | null;
  tpm: { dir: string; files: VolInfo[]; version: '2.0' | '1.2' } | null;
  snapshotDb: { dir: string; name: string } | null;
  /** vm_file_missing with path '' : the description names the NVRAM in a form the app cannot read. */
  problems: ({ code: 'vm_file_missing'; path: string } | { code: 'vm_tpm_missing'; places: string[] })[];
}

export class SmallFileError extends Error {
  readonly reason: 'too_big' | 'failed' | 'changed';
  readonly kind: Kind;

  /** cause: the VirshError, if any (its detail is scrubbed by the engine); never part of the message. */
  constructor(reason: SmallFileError['reason'], kind: Kind, options?: { cause?: unknown }) {
    super(`vm small file ${kind}: ${reason}`, options);
    this.name = 'SmallFileError';
    this.reason = reason;
    this.kind = kind;
  }
}

function say(deps: SmallFilesDeps, line: string): void {
  try {
    deps.log?.(line);
  } catch {
    // a failing logger must not break the work
  }
}

function kindOf(err: unknown): string {
  return err instanceof VirshError ? err.kind : 'error';
}

/** A pool that libvirt refuses to make on a folder: the folder is not there (or not a folder). */
function isMissingPlace(err: unknown, signal?: AbortSignal): boolean {
  return !signal?.aborted && err instanceof VirshError && (err.kind === 'failed' || err.kind === 'not_found');
}

/**
 * Whether a pool still stands, by looking (vol-list), not by the kind of an error: the real engine answers a missing
 * pool with `failed`. null: libvirt cannot say (no socket, no access, unreachable, time limit).
 */
async function poolStands(deps: SmallFilesDeps, pool: TempPool): Promise<boolean | null> {
  try {
    await deps.engine.volList(pool);
    return true;
  } catch (err) {
    return err instanceof VirshError && (err.kind === 'failed' || err.kind === 'not_found') ? false : null;
  }
}

/** pool-destroy (and pool-undefine), without the signal so that it runs after an abort too; tried twice, never throws. */
async function removePool(deps: SmallFilesDeps, pool: TempPool, undefine: boolean): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await deps.engine.poolRemove(pool, { undefine });
      return;
    } catch (err) {
      // A defined pool that is not active lists nothing either, so a pool to undefine is always tried again.
      if (!undefine && (await poolStands(deps, pool)) === false) return;
      if (attempt === 2) say(deps, `vm small files: pool-remove ${pool.name} failed (${kindOf(err)})`);
    }
  }
}

/** A pool on dir, or null when libvirt cannot make one there (the folder is missing). A place outside the fence throws. */
async function openPool(deps: SmallFilesDeps, dir: string, signal?: AbortSignal): Promise<TempPool | null> {
  // The last word before libvirt looks at a folder: never outside POOL_PLACE_ROOTS (the plan and the check refuse earlier).
  if (!inPoolPlaces(dir)) throw new Error('vm small files: place not allowed');
  try {
    return await deps.engine.poolCreate(dir, signal);
  } catch (err) {
    if (isMissingPlace(err, signal)) return null;
    throw err;
  }
}

/** Runs work on a pool on dir and removes the pool in every case; null when the folder is missing. */
async function withPool<T>(deps: SmallFilesDeps, dir: string, signal: AbortSignal | undefined,
  work: (pool: TempPool) => Promise<T>): Promise<{ value: T } | null> {
  const pool = await openPool(deps, dir, signal);
  if (pool === null) return null;
  try {
    return { value: await work(pool) };
  } finally {
    await removePool(deps, pool, false);
  }
}

/** The volumes of a folder of the server (vol-list only), or null when the folder is missing. */
async function listDir(deps: SmallFilesDeps, dir: string | null, signal?: AbortSignal): Promise<VolInfo[] | null> {
  if (dir === null) return null;
  const found = await withPool(deps, dir, signal, (pool) => deps.engine.volList(pool, signal));
  return found === null ? null : found.value;
}

/** Whether a folder of the server is there: a pool on it can be made (and is removed at once). */
async function placeExists(deps: SmallFilesDeps, dir: string, signal?: AbortSignal): Promise<boolean> {
  return (await withPool(deps, dir, signal, async () => true)) !== null;
}

/**
 * The `located.tpm` objects that locate found as a FOLDER place (a place of VD8 with permall). Only for these does
 * fetch take every file of the folder; any other (a source of type file, or an object the caller built itself) gives
 * exactly the files it names, never their neighbours (another VM's state may lie beside a file).
 */
const FOLDER_PLACES = new WeakSet<object>();

/** Nur vol-list; jeder Bereich in finally entfernt. Ein Bereich, der sich nicht anlegen lässt, heißt: Ort fehlt. */
export async function locateSmallFiles(deps: SmallFilesDeps, facts: DomainFacts, signal?: AbortSignal): Promise<LocatedSmallFiles> {
  const problems: LocatedSmallFiles['problems'] = [];

  let nvram: LocatedSmallFiles['nvram'] = null;
  if (facts.nvram !== null) {
    if ('unreadable' in facts.nvram) {
      problems.push({ code: 'vm_file_missing', path: '' });
    } else {
      const file = serverPath(facts.nvram.path);
      const name = file === null ? '' : posix.basename(file);
      const vols = file === null || !plainName(name) ? null : await listDir(deps, posix.dirname(file), signal);
      if (file !== null && vols?.some((v) => v.name === name && v.type === 'file')) nvram = { dir: posix.dirname(file), name };
      else problems.push({ code: 'vm_file_missing', path: facts.nvram.path });
    }
  }

  let tpm: LocatedSmallFiles['tpm'] = null;
  // Only an emulated TPM keeps a state on the server; a passed-through chip keeps its own.
  if (facts.tpm !== null && facts.tpm.backend === 'emulator') {
    const places = tpmCandidates(facts.uuid, facts.tpm);
    const sourceFile = facts.tpm.source?.type === 'file';
    for (const [i, place] of places.entries()) {
      const at = serverPath(place);
      if (i === 0 && sourceFile) {
        // Type file: the state is this one file (design 4).
        const name = at === null ? '' : posix.basename(at);
        const vols = at === null || !plainName(name) ? null : await listDir(deps, posix.dirname(at), signal);
        const vol = vols?.find((v) => v.name === name && v.type === 'file');
        if (at !== null && vol !== undefined) { tpm = { dir: posix.dirname(at), files: [vol], version: facts.tpm.version }; break; }
        continue;
      }
      const vols = await listDir(deps, at, signal);
      if (at !== null && vols?.some((v) => v.name === permallOf(facts.tpm!.version) && v.type === 'file')) {
        tpm = { dir: at, files: vols.filter((v) => v.type === 'file'), version: facts.tpm.version };
        FOLDER_PLACES.add(tpm);
        break;
      }
    }
    if (tpm === null) problems.push({ code: 'vm_tpm_missing', places });
  }

  // Unraid's snapshot file: looked for, never a problem (design 4).
  let snapshotDb: LocatedSmallFiles['snapshotDb'] = null;
  const dbDir = plainName(facts.name) ? snapshotDbDir(facts.name) : null;
  const dbVols = await listDir(deps, dbDir, signal);
  if (dbDir !== null && dbVols?.some((v) => v.name === SNAPSHOT_DB_NAME && v.type === 'file')) {
    snapshotDb = { dir: dbDir, name: SNAPSHOT_DB_NAME };
  }

  return { nvram, tpm, snapshotDb, problems };
}

/** A VirshError becomes failed (with the error as cause); an abort and our own errors go on as they are. */
function asSmallFileError(err: unknown, kind: Kind, signal?: AbortSignal): unknown {
  if (signal?.aborted || err instanceof SmallFileError) return err;
  return new SmallFileError('failed', kind, { cause: err });
}

function fc<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return fileCall(work, signal, { refuse: false });
}

/**
 * vol-dumpxml of a name that must still be a plain file; changed otherwise. Whether it is gone is decided by the list
 * (VP6), not by the kind of the error: the real engine answers a missing volume with `failed`.
 */
async function freshInfo(deps: SmallFilesDeps, pool: TempPool, name: string, kind: Kind, signal?: AbortSignal): Promise<VolInfo> {
  let info: VolInfo;
  try {
    info = await deps.engine.volInfo(pool, name, signal);
  } catch (err) {
    if (signal?.aborted || !(err instanceof VirshError)) throw err;
    let listed: boolean;
    try {
      listed = (await deps.engine.volList(pool, signal)).some((v) => v.name === name && v.type === 'file');
    } catch {
      throw err;
    }
    if (!listed) throw new SmallFileError('changed', kind);
    throw err;
  }
  if (info.type !== 'file' || info.name !== name) throw new SmallFileError('changed', kind);
  return info;
}

/**
 * vol-download into a new file 0600 below metaDir; returns its size. The file is made with 'wx' first, so nothing that
 * lies there already (a link) is written through, and set to 0600 again after libvirt wrote it.
 */
async function download(deps: SmallFilesDeps, pool: TempPool, name: string, to: string, written: string[],
  signal?: AbortSignal): Promise<number> {
  await fc(async () => {
    const handle = await fsp.open(to, 'wx', 0o600);
    written.push(to);
    await handle.close();
  }, signal);
  await deps.engine.volDownload(pool, name, to, signal);
  return fc(async () => {
    await fsp.chmod(to, 0o600);
    const stat = await fsp.lstat(to);
    if (!stat.isFile()) throw new Error('vm small files: not a file');
    return stat.size;
  }, signal);
}

/** Removes the files, then the folders this call made (with what is in them: only files of this call). */
async function removeLocal(files: readonly string[], folders: readonly string[] = []): Promise<void> {
  for (const file of files) await fc(() => fsp.rm(file, { force: true })).catch(() => undefined);
  for (const folder of folders) await fc(() => fsp.rm(folder, { recursive: true, force: true })).catch(() => undefined);
}

function entryOf(kind: Kind, dir: string, info: VolInfo, file: string, sizeBytes: number): ManifestSmallFile {
  return { kind, serverPath: posix.join(dir, info.name), file, sizeBytes, owner: info.owner, group: info.group, mode: info.mode };
}

/** One file (NVRAM or snapshot file): limit before and after the download. */
async function fetchOne(deps: SmallFilesDeps, kind: 'nvram' | 'snapshotdb', place: { dir: string; name: string },
  metaDir: string, file: string, signal?: AbortSignal): Promise<ManifestSmallFile> {
  const local = path.join(metaDir, ...file.split('/'));
  const written: string[] = [];
  const made: string[] = [];
  try {
    const done = await withPool(deps, place.dir, signal, async (pool) => {
      const info = await freshInfo(deps, pool, place.name, kind, signal);
      if (info.sizeBytes > MAX_BYTES[kind]) throw new SmallFileError('too_big', kind);
      await fc(async () => {
        // mkdir names the first folder it made; that one (and what is below it) is this call's.
        const first = await fsp.mkdir(path.dirname(local), { recursive: true, mode: 0o700 });
        if (first !== undefined) made.push(first);
      }, signal);
      const size = await download(deps, pool, place.name, local, written, signal);
      if (size > MAX_BYTES[kind]) throw new SmallFileError('too_big', kind);
      return entryOf(kind, place.dir, info, file, size);
    });
    if (done === null) throw new SmallFileError('changed', kind);
    return done.value;
  } catch (err) {
    // Only what this call made goes again; a file that lay there before is not ours to remove.
    await removeLocal(written, made);
    throw asSmallFileError(err, kind, signal);
  }
}

/** The TPM folder: every plain file (VP7), the sum within VM_TPM_MAX_BYTES before and after. */
async function fetchTpm(deps: SmallFilesDeps, located: NonNullable<LocatedSmallFiles['tpm']>, metaDir: string,
  signal?: AbortSignal): Promise<ManifestSmallFile[]> {
  const permall = permallOf(located.version);
  // The whole folder only for a folder place locate found (FOLDER_PLACES), never by a file's name.
  const wholeFolder = FOLDER_PLACES.has(located);
  const written: string[] = [];
  const made: string[] = [];
  try {
    const done = await withPool(deps, located.dir, signal, async (pool) => {
      const vols = await deps.engine.volList(pool, signal);
      let names: string[];
      if (wholeFolder) {
        const others = vols.filter((v) => v.type !== 'file').length;
        if (others > 0) say(deps, `vm small files: the TPM folder holds ${others} ${others === 1 ? 'entry' : 'entries'} that is no file; not saved`);
        names = vols.filter((v) => v.type === 'file').map((v) => v.name);
        if (!names.includes(permall)) throw new SmallFileError('changed', 'tpm');
      } else {
        names = located.files.map((f) => f.name);
      }
      if (!names.every(plainName)) throw new SmallFileError('failed', 'tpm');
      const infos: VolInfo[] = [];
      for (const name of names) infos.push(await freshInfo(deps, pool, name, 'tpm', signal));
      if (infos.reduce((sum, i) => sum + i.sizeBytes, 0) > VM_TPM_MAX_BYTES) throw new SmallFileError('too_big', 'tpm');
      const folder = path.join(metaDir, TPM_DIR);
      await fc(async () => {
        await fsp.mkdir(folder, { mode: 0o700 });
        made.push(folder);
        await fsp.chmod(folder, 0o700);
      }, signal);
      const entries: ManifestSmallFile[] = [];
      let total = 0;
      for (const info of infos) {
        const size = await download(deps, pool, info.name, path.join(folder, info.name), written, signal);
        total += size;
        if (total > VM_TPM_MAX_BYTES) throw new SmallFileError('too_big', 'tpm');
        entries.push(entryOf('tpm', located.dir, info, `${TPM_DIR}/${info.name}`, size));
      }
      return entries;
    });
    if (done === null) throw new SmallFileError('changed', 'tpm');
    return done.value;
  } catch (err) {
    await removeLocal(written, made);
    throw asSmallFileError(err, 'tpm', signal);
  }
}

/** Whether dir (resolved) lies below deps.metaRoot. */
function belowMetaRoot(deps: SmallFilesDeps, dir: string): boolean {
  const root = path.resolve(deps.metaRoot);
  return path.resolve(dir).startsWith(root + path.sep);
}

/** vol-dumpxml, Grenze vor dem Lesen, vol-download nach <metaDir>/<file>, Grenze danach; Ergebnis für das Manifest. */
export async function fetchSmallFiles(deps: SmallFilesDeps, located: LocatedSmallFiles, metaDir: string,
  signal?: AbortSignal): Promise<ManifestSmallFile[]> {
  const first: Kind = located.nvram !== null ? 'nvram' : located.tpm !== null ? 'tpm' : 'snapshotdb';
  if (!belowMetaRoot(deps, metaDir)) throw new SmallFileError('failed', first);
  const out: ManifestSmallFile[] = [];
  if (located.nvram !== null) {
    if (!plainName(located.nvram.name)) throw new SmallFileError('failed', 'nvram');
    out.push(await fetchOne(deps, 'nvram', located.nvram, metaDir, NVRAM_FILE, signal));
  }
  if (located.tpm !== null) out.push(...await fetchTpm(deps, located.tpm, metaDir, signal));
  if (located.snapshotDb !== null && plainName(located.snapshotDb.name)) {
    try {
      out.push(await fetchOne(deps, 'snapshotdb', located.snapshotDb, metaDir, SNAPSHOT_DB_FILE, signal));
    } catch (err) {
      // Unraid's snapshot file never fails a VM (design 4): whatever went wrong, it is left out; an abort goes on.
      if (signal?.aborted) throw err;
      const reason = err instanceof SmallFileError ? err.reason : 'failed';
      say(deps, `vm small files: the snapshot file of Unraid is not saved (${reason})`);
    }
  }
  return out;
}

interface PutFile { kind: Kind; dir: string; name: string; from: string; entry: ManifestSmallFile }

/**
 * The top below which pool-build may make folders for a TPM folder (VD8): one of the three fixed tops. Any other
 * folder (from a source, or a manifest's place elsewhere) is its own top: it must exist, nothing is built.
 */
function tpmTopOf(dir: string): string | null {
  return TPM_TOPS.find((top) => dir.startsWith(`${top}/`)) ?? null;
}

/** A path of the server exactly as serverPath would write it (no trailing slash, no double slash); else null. */
function exactServerPath(p: unknown): string | null {
  const at = serverPath(p);
  return at !== null && at === p ? at : null;
}

/** The file of the state below fromDir; it must be a plain file of exactly the manifest's size. */
async function checkSource(fromDir: string, entry: ManifestSmallFile, signal?: AbortSignal): Promise<string> {
  const parts = entry.file.split('/');
  if (parts.some((part) => !plainName(part))) throw new SmallFileError('failed', entry.kind);
  const base = path.resolve(fromDir);
  const from = path.resolve(base, ...parts);
  if (!from.startsWith(base + path.sep)) throw new SmallFileError('failed', entry.kind);
  const ok = await fc(async () => {
    try {
      const stat = await fsp.lstat(from);
      return stat.isFile() && stat.size === entry.sizeBytes;
    } catch {
      return false;
    }
  }, signal);
  if (!ok) throw new SmallFileError('changed', entry.kind);
  return from;
}

/** A pool on the TPM folder; a missing folder is made with pool-build (VD8), only when its top is there. */
async function openTpmPool(deps: SmallFilesDeps, dir: string, signal?: AbortSignal): Promise<{ pool: TempPool; built: boolean }> {
  const pool = await openPool(deps, dir, signal);
  if (pool !== null) return { pool, built: false };
  const top = tpmTopOf(dir);
  if (top === null || !(await placeExists(deps, top, signal))) throw new SmallFileError('failed', 'tpm');
  return { pool: await deps.engine.poolDefineBuild(dir, signal), built: true };
}

/** Zurückspielen: je Datei vol-delete (falls da), vol-create mit Größe, Besitzer, Gruppe, Rechten, vol-upload aus fromDir. Fehlt der TPM-Ordner: tpmDirFor() und poolDefineBuild (VD8). */
export async function putSmallFiles(deps: SmallFilesDeps, files: readonly ManifestSmallFile[], fromDir: string,
  tpm: { targetDir: string } | null, signal?: AbortSignal): Promise<void> {
  // Everything is checked before anything is touched: a file that cannot be put back never costs the one there.
  const plan: PutFile[] = [];
  const sums: Record<Kind, number> = { nvram: 0, tpm: 0, snapshotdb: 0 };
  const firstKind = files.find((f) => f.kind !== 'snapshotdb')?.kind ?? 'nvram';
  if (!belowMetaRoot(deps, fromDir)) throw new SmallFileError('failed', firstKind);
  const tpmDir = tpm === null ? null : exactServerPath(tpm.targetDir);
  if (tpm !== null && tpmDir === null) throw new SmallFileError('failed', 'tpm');
  for (const entry of files) {
    // Snapshot details are never put back (design 4, VD11): only the chain is.
    if (entry.kind === 'snapshotdb') continue;
    const at = exactServerPath(entry.serverPath);
    const name = at === null ? '' : posix.basename(at);
    if (at === null || !plainName(name)) throw new SmallFileError('failed', entry.kind);
    const dir = entry.kind === 'tpm' && tpmDir !== null ? tpmDir : posix.dirname(at);
    if (plan.some((p) => p.dir === dir && p.name === name)) throw new SmallFileError('failed', entry.kind);
    sums[entry.kind] += entry.sizeBytes;
    if (sums[entry.kind] > MAX_BYTES[entry.kind]) throw new SmallFileError('too_big', entry.kind);
    plan.push({ kind: entry.kind, dir, name, from: await checkSource(fromDir, entry, signal), entry });
  }

  const dirs = [...new Set(plan.map((p) => p.dir))];
  for (const dir of dirs) {
    const group = plan.filter((p) => p.dir === dir);
    const kind = group[0]!.kind;
    let opened: { pool: TempPool; built: boolean } | null = null;
    try {
      if (kind === 'tpm') {
        opened = await openTpmPool(deps, dir, signal);
      } else {
        const pool = await openPool(deps, dir, signal);
        if (pool === null) throw new SmallFileError('failed', kind);
        opened = { pool, built: false };
      }
      const { pool } = opened;
      const there = new Map((await deps.engine.volList(pool, signal)).map((v) => [v.name, v.type] as const));
      for (const file of group) {
        const type = there.get(file.name);
        // Only a plain file of exactly this name is deleted; a folder or anything else there stops the work.
        if (type !== undefined && type !== 'file') throw new SmallFileError('failed', file.kind);
        if (type === 'file') await deps.engine.volDelete(pool, file.name, signal);
        const { sizeBytes, owner, group: grp, mode } = file.entry;
        await deps.engine.volCreate(pool, { name: file.name, sizeBytes, owner, group: grp, mode }, signal);
        await deps.engine.volUpload(pool, file.name, file.from, signal);
      }
    } catch (err) {
      throw asSmallFileError(err, kind, signal);
    } finally {
      if (opened !== null) await removePool(deps, opened.pool, opened.built);
    }
  }
}

/**
 * VD8 beim Zurückspielen: source der Beschreibung; sonst der Ort aus dem Manifest, wenn er da ist (dort liest libvirt
 * den Zustand heute); fehlt er: tpm-states (wenn /etc/libvirt/qemu/swtpm/tpm-states da ist), sonst der Ort aus dem Manifest.
 */
export async function tpmDirFor(deps: SmallFilesDeps, manifest: VmManifest, uuid: string, signal?: AbortSignal): Promise<string | null> {
  if (!UUID_PATTERN.test(uuid)) throw new Error('vm small files: not a uuid');
  const tpm = manifest.tpm;
  if (tpm === null) return null;
  if (tpm.source !== null) {
    const source = serverPath(tpm.source.path);
    if (source !== null) return tpm.source.type === 'file' ? posix.dirname(source) : source;
  }
  const dir = serverPath(tpm.dir);
  if (dir !== null && (await placeExists(deps, dir, signal))) return dir;
  if (await placeExists(deps, TPM_STATES, signal)) return `${TPM_STATES}/${uuid}/${tpmSub(tpm.version)}`;
  return dir;
}
