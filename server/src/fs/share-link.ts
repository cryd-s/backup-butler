import fsp from 'node:fs/promises';
import path from 'node:path';
import { SKIP_UNDER_MNT } from '../vm/real-place.ts';
import { PathError } from './paths.ts';

// Exklusive Freigaben von Unraid (Etappe 8, Design 3.3): liegt eine Freigabe nur auf einem Pool, legt Unraid statt des
// Ordners in /mnt/user einen symbolischen Verweis /mnt/user/<Freigabe> an, der auf /mnt/<Pool>/<Freigabe> zeigt. Das ist
// die eine Ausnahme von „nie durch einen Verweis"; jeder andere Verweis bleibt verboten, auch einer unterhalb des Ziels.
// Only reads, never synchronously (the guard test in fs/paths.test.ts reads this file).

/** The shares of Unraid below dataRoot (`/mnt/user`): where Docker, the VMs and the whole restores meet a share link. */
export function sharesRootOf(dataRoot: string): string {
  return path.join(path.resolve(dataRoot), 'user');
}

/**
 * Der Freigabe-Verweis an `top`: ein symbolischer Verweis genau an `<sharesRoot>/<name>` (eine Ebene unter sharesRoot),
 * dessen Realpfad `<real(dataRoot)>/<pool>/<name>` ist; `<pool>` ist ein echter Ordner direkt unter dataRoot (kein
 * Verweis), nicht in SKIP_UNDER_MNT, nicht basename(sharesRoot); derselbe Name; das Ziel ein Ordner. Sonst null, auch
 * wenn an `top` nichts liegt oder die Platte einen Fehler mit Code meldet. An abort (and anything without a code) is
 * thrown.
 */
export async function shareLinkAt(
  sharesRoot: string, dataRoot: string, top: string, signal?: AbortSignal,
): Promise<{ real: string; pool: string } | null> {
  const shares = path.resolve(sharesRoot);
  const at = path.resolve(top);
  if (at === shares || path.dirname(at) !== shares) return null;
  const name = path.basename(at);
  try {
    signal?.throwIfAborted();
    if (!(await fsp.lstat(at)).isSymbolicLink()) return null;
    signal?.throwIfAborted();
    const real = await fsp.realpath(at);
    signal?.throwIfAborted();
    const realData = await fsp.realpath(dataRoot);
    const rel = path.relative(realData, real);
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    const parts = rel.split(path.sep);
    if (parts.length !== 2) return null;
    const [pool, linked] = parts as [string, string];
    if (linked !== name || SKIP_UNDER_MNT.includes(pool) || pool === path.basename(shares)) return null;
    signal?.throwIfAborted();
    const poolInfo = await fsp.lstat(path.join(realData, pool));
    if (poolInfo.isSymbolicLink() || !poolInfo.isDirectory()) return null;
    signal?.throwIfAborted();
    if (!(await fsp.stat(real)).isDirectory()) return null;
    return { real, pool };
  } catch (err) {
    if (typeof (err as NodeJS.ErrnoException | null)?.code === 'string') return null;
    throw err;
  }
}

/** Schreibweg → Realweg, wenn der erste Teil unter sharesRoot ein Freigabe-Verweis ist; sonst null. */
export async function throughShareLink(sharesRoot: string, dataRoot: string, p: string): Promise<string | null> {
  const shares = path.resolve(sharesRoot);
  const rel = path.relative(shares, path.resolve(p));
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  const [first, ...rest] = rel.split(path.sep) as [string, ...string[]];
  const link = await shareLinkAt(shares, dataRoot, path.join(shares, first));
  return link === null ? null : path.join(link.real, ...rest);
}

/**
 * B11, QD10: der Weg, den restic für eine Quelle bekommt (Ordner, Pfade eines Containers, Dateien einer VM). Genau ein
 * Freigabe-Verweis: sein Realweg (restic sichert einen Verweis als Verweis, Design 3.5); sonst `written`, auch unter dem
 * Verweis (U3: restic sichert den Unterordner dann ganz, unter dem geschriebenen Pfad). dataRoot = dirname(sharesRoot)
 * (P4). Should the run at GitHub show U3 false, this one function changes (and 3.6 step 1).
 * Review r2 M2, fail closed: restic never gets a link. A path directly below sharesRoot that is a link and cannot be
 * confirmed as a share link now (the pool went away, the disk answered with an error) is refused with
 * PathError('path_not_allowed'); a path the disk cannot look at is refused the same way, a path gone with
 * 'path_not_found'. An abort (and anything without a code) is thrown.
 */
export async function resticPathOf(sharesRoot: string, written: string, signal?: AbortSignal): Promise<string> {
  const shares = path.resolve(sharesRoot);
  if (path.dirname(path.resolve(written)) !== shares) return written;
  let isLink: boolean;
  try {
    signal?.throwIfAborted();
    isLink = (await fsp.lstat(written)).isSymbolicLink();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (typeof code !== 'string') throw err;
    throw new PathError(code === 'ENOENT' ? 'path_not_found' : 'path_not_allowed');
  }
  if (!isLink) return written;
  const link = await shareLinkAt(shares, path.dirname(shares), written, signal);
  if (link === null) throw new PathError('path_not_allowed');
  return link.real;
}
