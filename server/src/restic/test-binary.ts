import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Test support only (left out of the build): finds the restic that the tests
// run against, and leaves locks behind in a target the way a killed restic does.

function runs(binary: string): boolean {
  const result = spawnSync(binary, ['version'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return result.status === 0 && result.stdout.startsWith('restic ');
}

/** RESTIC_BIN, else restic on PATH, else the WinGet link; throws with instructions if none runs. */
export function testResticBinary(): string {
  const candidates: string[] = [];
  if (process.env.RESTIC_BIN) candidates.push(process.env.RESTIC_BIN);
  candidates.push('restic');
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'restic.exe'));
  }
  for (const candidate of candidates) if (runs(candidate)) return candidate;
  throw new Error(
    [
      'Die Tests brauchen restic 0.20.0, es wurde nicht gefunden.',
      `Gesucht: ${candidates.join(', ')}.`,
      'Windows: winget install --exact --id restic.restic --version 0.20.0',
      'Linux: restic_0.20.0_linux_amd64.bz2 von https://github.com/restic/restic/releases/tag/v0.20.0 laden,',
      '  mit bunzip2 entpacken und als /usr/local/bin/restic ausführbar ablegen.',
      'Liegt restic woanders, setze RESTIC_BIN auf den Pfad des Programms.',
    ].join('\n'),
  );
}

/**
 * restic without ResticClient, for an unchanged restic and `restic copy`: `args` as given, `env` and nothing else
 * as its environment (no PATH unless `env` has it). `opts.input` goes to restic's stdin (`backup --stdin`).
 */
export function runResticForTest(
  binary: string,
  args: string[],
  env: Record<string, string>,
  opts: { input?: string | Buffer } = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(binary, args, { env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, input: opts.input });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const LOCK_NAME = /^[0-9a-f]{64}$/;

/**
 * Waits until restic's lock lies in `locksDir` under its final name (the local
 * backend writes `<id>-tmp-…` first and renames it once it is complete).
 */
export async function waitForLock(locksDir: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const names = fs.existsSync(locksDir) ? fs.readdirSync(locksDir) : [];
    if (names.some((n) => LOCK_NAME.test(n))) return;
    if (Date.now() > deadline) throw new Error(`Nach ${timeoutMs} ms liegt keine Sperre in ${locksDir}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Leaves an exclusive lock of a killed process in the target at `location`:
 * `restic key passwd` holds an exclusive lock while it derives the new key
 * (about three seconds on the Windows PC, 28.11.2026) and is killed as soon as
 * the lock lies in `locks`. The new password is the old one, so `passwordFile`
 * opens the target whether the kill comes before or after the change.
 */
export async function leaveExclusiveLock(
  binary: string,
  location: string,
  passwordFile: string,
  cacheDir: string,
): Promise<void> {
  const locksDir = path.join(location, 'locks');
  const args = ['key', 'passwd', '--json', `--repo=${location}`, `--new-password-file=${passwordFile}`];
  const child = spawn(binary, args, {
    env: { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: cacheDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.resume();
  child.stderr.resume();
  const closed = new Promise<NodeJS.Signals | null>((resolve) => child.on('close', (_code, sig) => resolve(sig)));
  try {
    await waitForLock(locksDir, 30_000);
  } finally {
    child.kill('SIGKILL');
  }
  const signal = await closed;
  const locks = fs.readdirSync(locksDir).filter((n) => LOCK_NAME.test(n));
  if (signal !== 'SIGKILL' || locks.length !== 1) {
    throw new Error(`restic key passwd hat keine Sperre hinterlassen (Signal ${signal}, Sperren ${locks.length})`);
  }
}
