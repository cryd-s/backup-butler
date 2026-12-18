// The folder of one VM below <META_ROOT>/vm (on the server /dev/shm/unraid-backup/vm/<uuid>/, VP13): the description
// with passwords (vm.xml), the NVRAM, the TPM state, the descriptions of the snapshots and manifest.json. It lives in
// memory only and goes to restic from there (VD12). Nothing in this file puts a file's content into an error message,
// a log line or an argument: a VmMetaError carries only its reason.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isTmpfs } from '../docker/meta.ts';
import { fileCall } from '../fs/bounded.ts';
import { readDirents } from '../fs/dirents.ts';
import { VM_DESCRIPTION_MAX_BYTES, VM_META_MAX_BYTES } from '../limits.ts';
import { MANIFEST_FILE, serializeManifest, type VmManifest } from './manifest.ts';
import { UUID_PATTERN } from './types.ts';

export const VM_XML_FILE = 'vm.xml';
export const SNAPSHOTS_DIR = 'snapshots';

/** root: <META_ROOT>/vm */
export interface VmMetaPlace { root: string; checkTmpfs: boolean }

export class VmMetaError extends Error {
  readonly reason: 'not_tmpfs' | 'too_big' | 'write';

  constructor(reason: VmMetaError['reason']) {
    super(`vm meta: ${reason}`);
    this.name = 'VmMetaError';
    this.reason = reason;
  }
}

/** The folder of one VM; throws unless uuid fits UUID_PATTERN (no path is built from anything else). */
export function vmMetaDir(place: VmMetaPlace, uuid: string): string {
  if (typeof uuid !== 'string' || !UUID_PATTERN.test(uuid)) throw new Error('vm meta: not a uuid');
  return path.join(place.root, uuid);
}

/** Every file access goes through fileCall; the run's own work is never refused. */
function fc<T>(work: () => Promise<T>): Promise<T> {
  return fileCall(work, undefined, { refuse: false });
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function nearestExisting(dir: string): Promise<string> {
  let current = path.resolve(dir);
  for (;;) {
    try {
      await fsp.stat(current);
      return current;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

/** A new file 0600, opened with 'wx': a file (or a link) that lies there already is never written through. */
async function writeSecretFile(file: string, data: string | Buffer): Promise<void> {
  const handle = await fsp.open(file, 'wx', 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
}

/** Leert und legt <root>/<uuid> an (0700); schreibt vm.xml (0600, wx); gibt den Ordner. */
export async function startVmMeta(place: VmMetaPlace, uuid: string, secureXml: string): Promise<string> {
  const dir = vmMetaDir(place, uuid);
  if (Buffer.byteLength(secureXml, 'utf8') > VM_DESCRIPTION_MAX_BYTES) throw new VmMetaError('too_big');
  let made = false;
  try {
    await fc(async () => {
      // Nothing is created on a disk: the nearest existing folder above the root must already be memory.
      if (place.checkTmpfs && !(await isTmpfs(await nearestExisting(place.root)))) throw new VmMetaError('not_tmpfs');
      await fsp.rm(dir, { recursive: true, force: true });
      await fsp.mkdir(place.root, { recursive: true, mode: 0o700 });
      // Not recursive: a folder that another writer made in between is not taken over.
      await fsp.mkdir(dir, { mode: 0o700 });
      made = true;
      if (place.checkTmpfs && !(await isTmpfs(dir))) throw new VmMetaError('not_tmpfs');
      await fsp.chmod(dir, 0o700);
      await writeSecretFile(path.join(dir, VM_XML_FILE), secureXml);
    });
    return dir;
  } catch (err) {
    // Whatever this call wrote is removed again; the error carries only its reason.
    if (made) await fc(() => fsp.rm(dir, { recursive: true, force: true })).catch(() => undefined);
    throw err instanceof VmMetaError ? err : new VmMetaError('write');
  }
}

/** snapshots/<n>.xml, n = 1, 2, … (0700, files 0600, wx); nothing without snapshots. */
export async function writeSnapshots(dir: string, snapshots: readonly { name: string; xml: string }[]): Promise<void> {
  if (snapshots.length === 0) return;
  try {
    await fc(async () => {
      const folder = path.join(dir, SNAPSHOTS_DIR);
      await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
      await fsp.chmod(folder, 0o700);
      for (const [i, snapshot] of snapshots.entries()) {
        await writeSecretFile(path.join(folder, `${i + 1}.xml`), snapshot.xml);
      }
    });
  } catch {
    throw new VmMetaError('write');
  }
}

/** manifest.json (0600, wx); above VM_DESCRIPTION_MAX_BYTES it could not be read back (parseManifest), so too_big. */
export async function writeManifest(dir: string, manifest: VmManifest): Promise<void> {
  const text = serializeManifest(manifest);
  if (Buffer.byteLength(text, 'utf8') > VM_DESCRIPTION_MAX_BYTES) throw new VmMetaError('too_big');
  try {
    await fc(() => writeSecretFile(path.join(dir, MANIFEST_FILE), text));
  } catch {
    throw new VmMetaError('write');
  }
}

/** Summe aller Dateien ≤ VM_META_MAX_BYTES, sonst VmMetaError too_big. Links are counted by their own size, never followed. */
export async function checkMetaSize(dir: string): Promise<number> {
  let total: number;
  try {
    total = await fc(async () => {
      let sum = 0;
      const todo = [dir];
      for (let current = todo.pop(); current !== undefined; current = todo.pop()) {
        for (const entry of await readDirents(current)) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) todo.push(full);
          else sum += (await fsp.lstat(full)).size;
        }
      }
      return sum;
    });
  } catch {
    throw new VmMetaError('write');
  }
  if (total > VM_META_MAX_BYTES) throw new VmMetaError('too_big');
  return total;
}

/** Throws only for a uuid that is no uuid; otherwise never, one line to the log when it fails (no content). */
export async function removeVmMeta(place: VmMetaPlace, uuid: string, log?: (line: string) => void): Promise<void> {
  const dir = vmMetaDir(place, uuid);
  try {
    await fc(() => fsp.rm(dir, { recursive: true, force: true }));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    try {
      log?.(`vm meta: could not remove the folder (${typeof code === 'string' ? code : 'error'})`);
    } catch {
      // a failing logger must not break the cleaning up
    }
  }
}
