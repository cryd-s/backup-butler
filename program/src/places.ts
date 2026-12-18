import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Where the program finds its tools, its page and its cache. Node (libuv) looks for a program given by its bare name
// in the current folder first, and only then on PATH: the program changes into its own folder before it starts
// anything (main.ts), and starts restic, rclone and, on Windows, ssh-keyscan by their absolute paths wherever it can.

const CACHE_NAME = 'unraid-backup-programm';

/** The folder of program.mjs, or of program/src when started from the sources. */
export function programDir(moduleUrl: string): string {
  return path.dirname(fileURLToPath(moduleUrl));
}

/** An absolute path from the environment, else null: a relative one would be read against the current folder. */
function absoluteFrom(env: NodeJS.ProcessEnv, key: string): string | null {
  const value = env[key];
  return value !== undefined && value !== '' && path.isAbsolute(value) ? value : null;
}

/**
 * restic and rclone: <programDir>/restic(.exe) when it is there, else RESTIC_BIN/RCLONE_BIN when they are absolute
 * paths, else 'restic'/'rclone'.
 */
export function binaries(dir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): { restic: string; rclone: string } {
  const suffix = platform === 'win32' ? '.exe' : '';
  const find = (name: 'restic' | 'rclone', key: string): string => {
    const own = path.join(dir, `${name}${suffix}`);
    if (fs.existsSync(own)) return own;
    return absoluteFrom(env, key) ?? name;
  };
  return { restic: find('restic', 'RESTIC_BIN'), rclone: find('rclone', 'RCLONE_BIN') };
}

/**
 * Puts the folder of rclone first on PATH (P-b5): restic starts `rclone` by its name (rclone.program=rclone). On
 * Windows the key may be called `Path`. An rclone given by its bare name puts nothing there.
 */
export function putRcloneOnPath(rclone: string, env: NodeJS.ProcessEnv): void {
  if (!path.isAbsolute(rclone)) return;
  const folder = path.dirname(rclone);
  const keys = Object.keys(env).filter((key) => key.toUpperCase() === 'PATH');
  if (keys.length === 0) {
    env.PATH = folder;
    return;
  }
  for (const key of keys) {
    const before = env[key];
    env[key] = before === undefined || before === '' ? folder : `${folder}${path.delimiter}${before}`;
  }
}

/**
 * ssh-keyscan: on Windows <SystemRoot>\System32\OpenSSH\ssh-keyscan.exe when it is there (the OpenSSH that Windows
 * ships), else the bare name; on macOS and Linux the bare name.
 */
export function sshKeyscanOf(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, exists: (file: string) => boolean = fs.existsSync): string {
  if (platform !== 'win32') return 'ssh-keyscan';
  return windowsProgram(env, ['System32', 'OpenSSH', 'ssh-keyscan.exe'], exists) ?? 'ssh-keyscan';
}

/**
 * <SystemRoot>\<parts…> when SystemRoot is an absolute path and the file is there, else null. The names of the
 * environment know no letter case on Windows; a plain object (a test) does.
 */
export function windowsProgram(env: NodeJS.ProcessEnv, parts: string[], exists: (file: string) => boolean): string | null {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'SYSTEMROOT');
  const root = key === undefined ? undefined : env[key];
  if (root === undefined || !path.win32.isAbsolute(root)) return null;
  const file = path.win32.join(root, ...parts);
  return exists(file) ? file : null;
}

/** Windows %LOCALAPPDATA%, macOS ~/Library/Caches, else $XDG_CACHE_HOME or ~/.cache; in it unraid-backup-programm. */
export function cacheDirOf(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA;
    const base = local !== undefined && path.win32.isAbsolute(local) ? local : path.win32.join(home, 'AppData', 'Local');
    return path.win32.join(base, CACHE_NAME);
  }
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Caches', CACHE_NAME);
  const xdg = env.XDG_CACHE_HOME;
  const base = xdg !== undefined && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, '.cache');
  return path.posix.join(base, CACHE_NAME);
}

/** The name in program/package.json: only beside it does the program count as started from the repository. */
const WORKSPACE_NAME = '@unraid-backup/program';

/**
 * The repository layout: `dir` is program/src or program/dist, and program/package.json beside it names this
 * workspace. Read once at the start (sync, before the server listens).
 */
function inRepository(dir: string): boolean {
  if (!['src', 'dist'].includes(path.basename(dir))) return false;
  const workspace = path.dirname(dir);
  if (path.basename(workspace) !== 'program') return false;
  try {
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(workspace, 'package.json'), 'utf8'));
    return typeof manifest === 'object' && manifest !== null && (manifest as { name?: unknown }).name === WORKSPACE_NAME;
  } catch {
    return false;
  }
}

/**
 * The folder of the page: <dir>/web when there is a program.html; in the repository layout <repo>/web/dist-program
 * (also before it is built: the server then answers 404); else null. A packaged program never takes a page from
 * outside its own folder: one there would run on the program's address with its cookie and the whole API.
 */
export function webDirOf(dir: string): string | null {
  const beside = path.join(dir, 'web');
  if (fs.existsSync(path.join(beside, 'program.html'))) return beside;
  return inRepository(dir) ? path.resolve(dir, '..', '..', 'web', 'dist-program') : null;
}
