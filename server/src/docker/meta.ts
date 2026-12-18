import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileCall } from '../fs/bounded.ts';
import { CONTAINER_NAME } from './types.ts';

// The description of a container and its Unraid template hold passwords (environment values). They live ONLY in the
// two files below the meta folder (in memory, /dev/shm) and go to restic from there. Nothing in this file puts their
// content into an error message, a log line or an argument: a MetaError carries only its reason.

export const META_FILE = 'container.json';
export const TEMPLATE_FILE = 'unraid-vorlage.xml';

const TMPFS_MAGIC = 0x01021994;

export type TemplateFound =
  | { kind: 'found'; bytes: Buffer }
  | { kind: 'none' }
  | { kind: 'not_mounted' }
  | { kind: 'unreadable' };

export class MetaError extends Error {
  readonly reason: 'not_tmpfs' | 'name' | 'write_failed';

  constructor(reason: MetaError['reason']) {
    super(reason);
    this.name = 'MetaError';
    this.reason = reason;
  }
}

/** root: <META_ROOT>/container */
export interface MetaPlace {
  root: string;
  checkTmpfs: boolean;
}

/** The folder of one container; throws MetaError('name') unless the name fits CONTAINER_NAME (no path is built from it). */
export function metaDirOf(place: MetaPlace, name: string): string {
  if (typeof name !== 'string' || !CONTAINER_NAME.test(name)) throw new MetaError('name');
  return path.join(place.root, name);
}

/** statfs says tmpfs; on Windows (no tmpfs) always true. */
export async function isTmpfs(dir: string): Promise<boolean> {
  if (process.platform === 'win32') return true;
  const stats = await fsp.statfs(dir);
  return Number(stats.type) === TMPFS_MAGIC;
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** An error of the file system (it has a code); a time limit or an abort has none and is never swallowed. */
function isFsError(err: unknown): boolean {
  return typeof (err as NodeJS.ErrnoException | null)?.code === 'string';
}

/** Every file access goes through fileCall; the cleaning up and the run's own checks are never refused. */
function fc<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return fileCall(work, signal, { refuse: false });
}

/** The file's bytes when it is a regular file of at most `maxBytes`; otherwise null. Reads at most maxBytes + 1. */
async function readSmallFile(file: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer | null> {
  return fc(async () => {
    const info = await fsp.stat(file);
    if (!info.isFile() || info.size > maxBytes) return null;
    const handle = await fsp.open(file, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0);
      return bytesRead > maxBytes ? null : Buffer.from(buffer.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  }, signal);
}

/** A file that cannot be read now counts as no candidate; a time limit or an abort goes on. */
async function readCandidate(file: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer | null> {
  try {
    return await readSmallFile(file, maxBytes, signal);
  } catch (err) {
    if (isFsError(err)) return null;
    throw err;
  }
}

/** The first <Name>…</Name> element (not an attribute named Name), by a fixed rule without an XML library (ED36). */
function firstNameOf(xml: string): string | null {
  const match = /<Name>([\s\S]*?)<\/Name>/.exec(xml);
  return match === null ? null : match[1]!.trim();
}

/**
 * my-<Name>.xml, else the first my-*.xml whose first <Name> is exactly `name`; a file above maxBytes or one that cannot
 * be read is skipped; no templatesDir: not_mounted; a folder that cannot be listed: unreadable.
 */
export async function findTemplate(
  templatesDir: string,
  name: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<TemplateFound> {
  let entries: string[];
  try {
    entries = await fc(() => fsp.readdir(templatesDir), signal);
  } catch (err) {
    if (isMissing(err)) return { kind: 'not_mounted' };
    if (isFsError(err)) return { kind: 'unreadable' };
    throw err;
  }
  if (!CONTAINER_NAME.test(name)) return { kind: 'none' };

  const exact = `my-${name}.xml`;
  if (entries.includes(exact)) {
    const bytes = await readCandidate(path.join(templatesDir, exact), maxBytes, signal);
    if (bytes !== null) return { kind: 'found', bytes };
  }
  const candidates = entries.filter((e) => e !== exact && /^my-.*\.xml$/.test(e)).sort();
  for (const entry of candidates) {
    const bytes = await readCandidate(path.join(templatesDir, entry), maxBytes, signal);
    if (bytes === null) continue;
    if (firstNameOf(bytes.toString('utf8')) === name) return { kind: 'found', bytes };
  }
  return { kind: 'none' };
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

/**
 * Folder 0700, files 0600; `raw` word for word into container.json; the template only when found. The container's
 * folder is removed and made anew first (nothing that lies there is reused), the files are opened with 'wx'.
 * Returns the folder.
 */
export async function writeMeta(place: MetaPlace, name: string, raw: string, template: TemplateFound): Promise<string> {
  const dir = metaDirOf(place, name);
  try {
    await fc(async () => {
      // Nothing is created on a disk: the nearest existing folder above the root must already be memory.
      if (place.checkTmpfs && !(await isTmpfs(await nearestExisting(place.root)))) throw new MetaError('not_tmpfs');
      await fsp.rm(dir, { recursive: true, force: true });
      await fsp.mkdir(place.root, { recursive: true, mode: 0o700 });
      await fsp.mkdir(dir, { mode: 0o700 });
      if (place.checkTmpfs && !(await isTmpfs(dir))) throw new MetaError('not_tmpfs');
      await fsp.chmod(dir, 0o700);
      await writeSecretFile(path.join(dir, META_FILE), raw);
      if (template.kind === 'found') await writeSecretFile(path.join(dir, TEMPLATE_FILE), template.bytes);
    });
    return dir;
  } catch (err) {
    // Whatever was written is removed again; the error carries only its reason, never a path's content.
    await fc(() => fsp.rm(dir, { recursive: true, force: true })).catch(() => undefined);
    throw err instanceof MetaError ? err : new MetaError('write_failed');
  }
}

async function writeSecretFile(file: string, data: string | Buffer): Promise<void> {
  const handle = await fsp.open(file, 'wx', 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
}

/** Never throws; one line to the log when it fails (no content). */
export async function removeMeta(place: MetaPlace, name: string, log?: (line: string) => void): Promise<void> {
  try {
    const dir = metaDirOf(place, name);
    await fc(() => fsp.rm(dir, { recursive: true, force: true }));
  } catch (err) {
    say(log, `container meta: could not remove the folder (${errorCode(err)})`);
  }
}

/** Empties <META_ROOT> at the start of the app (like clearTargetTmp). Never throws; one failing entry does not stop the others. */
export async function clearMetaRoot(metaRoot: string, log?: (line: string) => void): Promise<void> {
  let failed: unknown = null;
  try {
    await fc(async () => {
      let entries: string[];
      try {
        // A link in place of the root would empty what it points to.
        if ((await fsp.lstat(metaRoot)).isSymbolicLink()) throw Object.assign(new Error('link'), { code: 'ELINK' });
        entries = await fsp.readdir(metaRoot);
      } catch (err) {
        if (isMissing(err)) return;
        throw err;
      }
      for (const entry of entries) {
        try {
          await fsp.rm(path.join(metaRoot, entry), { recursive: true, force: true });
        } catch (err) {
          failed ??= err;
        }
      }
    });
  } catch (err) {
    failed ??= err;
  }
  if (failed !== null) say(log, `container meta: could not empty the meta folder (${errorCode(failed)})`);
}

function say(log: ((line: string) => void) | undefined, line: string): void {
  try {
    log?.(line);
  } catch {
    // a failing logger must not break the cleaning up
  }
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : 'error';
}
