import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePrivateFile } from '../../server/src/store/private-files.ts';

// The program's own folder under the user's temp folder: the only place where it keeps a secret (the password file,
// rclone.conf and known_hosts of each opened target, and the rclone.conf of a sign-in at Microsoft under the sign-in's
// id). Gone when the program ends, and at the next start if it could not clean up.

export const SESSION_PREFIX = 'ub-wiederherstellen-';

/** `<SESSION_PREFIX><pid>-<suffix>`: the pid of the program that made it. */
const SESSION_NAME = new RegExp(`^${SESSION_PREFIX}(\\d+)-[^\\\\/]+$`);
/** A folder per target in the session folder: a plain name, never a path. */
const TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function checkTargetId(targetId: string): void {
  if (typeof targetId !== 'string' || !TARGET_ID.test(targetId)) throw new TypeError('session: a target id is a plain name');
}

export class SessionDir {
  readonly path: string;

  private constructor(dir: string) {
    this.path = dir;
  }

  /**
   * mkdirSync(<base>/<SESSION_PREFIX><pid>-<suffix()>, { mode: 0o700 }) without recursive (F28): a folder that exists
   * is never taken (EEXIST is thrown). `suffix` is 8 hex characters from randomBytes unless given. In it the file `pid`
   * with the process number, on a second line when the session began (`now`, toISOString; only to read, nothing decides
   * by it) and on a third the system's uptime in seconds then (`uptime`, os.uptime), by which removeLeftovers tells a
   * session from before a new start of the system.
   */
  static create(
    base: string, pid: number, suffix: () => string = () => randomBytes(4).toString('hex'), now: () => number = Date.now,
    uptime: () => number = () => os.uptime(),
  ): SessionDir {
    const dir = path.join(base, `${SESSION_PREFIX}${pid}-${suffix()}`);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'pid'), `${pid}\n${new Date(now()).toISOString()}\n${uptime()}\n`, { mode: 0o600, flag: 'wx' });
    return new SessionDir(dir);
  }

  /**
   * writePrivateFile (0o600) to <path>/<targetId>/<name>; the folder of the target with 0o700. Returns the path. The
   * folder of a sign-in at Microsoft (its id) holds its rclone.conf and the page of the return (signin-page.html).
   */
  writeSecret(targetId: string, name: 'password' | 'rclone.conf' | 'known_hosts' | 'signin-page.html', content: string): string {
    checkTargetId(targetId);
    const dir = path.join(this.path, targetId);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const file = path.join(dir, name);
    writePrivateFile(file, content);
    return file;
  }

  /** Removes the files of one target; one that is gone already is no error. */
  dropTarget(targetId: string): void {
    checkTargetId(targetId);
    fs.rmSync(path.join(this.path, targetId), { recursive: true, force: true, maxRetries: 3 });
  }

  /** rmSync recursive, force; never throws. */
  removeSync(): void {
    try {
      fs.rmSync(this.path, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // What is left goes at the next start (removeLeftovers).
    }
  }
}

/** The longest `pid` file the program writes, with room to spare: a longer one is read as one of an older format. */
const PID_FILE_BYTES_MAX = 128;

/**
 * The system's uptime in seconds when the session in `dir` began, from the third line of its `pid` file; null for a
 * file of an older format (the pid alone, or with a time only), for one that is no plain file (a link is never
 * followed) and for anything that cannot be read.
 */
function sessionUptime(dir: string): number | null {
  const file = path.join(dir, 'pid');
  try {
    const stats = fs.lstatSync(file);
    if (!stats.isFile() || stats.size > PID_FILE_BYTES_MAX) return null;
    const recorded = fs.readFileSync(file, 'utf8').split('\n')[2] ?? '';
    if (!/^\d+(\.\d+)?$/.test(recorded)) return null;
    const seconds = Number(recorded);
    return Number.isFinite(seconds) ? seconds : null;
  } catch {
    return null;
  }
}

/**
 * Removes every folder <SESSION_PREFIX><pid>-… in `base` whose program no longer runs, never the own one, and (where
 * process.getuid exists) only folders whose lstat().uid equals process.getuid() (F28). A program no longer runs when the
 * system's uptime now (`uptime`, os.uptime) is smaller than the uptime its session recorded: the system was started anew
 * since, whatever its pid says (another process may carry the number then). No wall clock decides. Otherwise it no longer
 * runs when its pid no longer lives (`alive`). A `pid` file without an uptime (an older format) is judged by the pid
 * alone. Never throws.
 * `removed` and `notRemoved` hold names of folders in `base`; a folder of a running program is in neither.
 */
export function removeLeftovers(
  base: string,
  ownPath: string,
  alive: (pid: number) => boolean,
  uptime: () => number = () => os.uptime(),
): { removed: string[]; notRemoved: string[] } {
  const removed: string[] = [];
  const notRemoved: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(base);
  } catch {
    return { removed, notRemoved };
  }
  const own = path.resolve(ownPath);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const upNow = uptime();
  for (const name of names.sort()) {
    const match = SESSION_NAME.exec(name);
    if (match === null) continue;
    const dir = path.join(base, name);
    if (path.resolve(dir) === own) continue;
    try {
      const stats = fs.lstatSync(dir);
      // Only a real folder: a link is never followed, a file is none of the program's.
      if (!stats.isDirectory()) continue;
      if (uid !== null && stats.uid !== uid) {
        notRemoved.push(name);
        continue;
      }
      const recorded = sessionUptime(dir);
      const startedAnew = recorded !== null && upNow < recorded;
      if (!startedAnew && alive(Number(match[1]))) continue;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      removed.push(name);
    } catch {
      notRemoved.push(name);
    }
  }
  return { removed, notRemoved };
}

/** process.kill(pid, 0): ESRCH → false, EPERM → true (it lives, under another user). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
