import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Creates the folder (with parents) and sets mode 0700 on the folder itself, also if it existed. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o700);
}

/** Makes the rename itself durable. POSIX only, best effort: the file is in place already. */
function syncFolder(dir: string): void {
  if (process.platform === 'win32') return;
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch { /* ignored on purpose */ } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignored on purpose */ }
    }
  }
}

/**
 * Writes a file that only its owner can read. The content goes into a
 * neighbour file that is created with mode 0600 from the start, then the
 * neighbour replaces the target, so the content is never readable for others,
 * not even for a moment.
 */
export function writePrivateFile(file: string, content: string): void {
  const neighbour = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(neighbour, 'wx', 0o600);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd); // the data must be on disk before the name points to it
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(neighbour, file);
    syncFolder(path.dirname(file));
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* the original error counts */ }
    }
    fs.rmSync(neighbour, { force: true });
    throw e;
  }
}

/** The content exactly as stored, or null if there is no such file. */
export function readPrivateFile(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}
