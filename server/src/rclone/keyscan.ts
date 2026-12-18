import { spawn } from 'node:child_process';
import { abortedError, RcloneError, runProgram } from './client.ts';

// The host keys of a server for its known_hosts, read once when a target is set up; rclone then accepts only them.

const HOST = /^[A-Za-z0-9._:[\]-]+$/;

/**
 * `ssh-keyscan -p <port> -t ed25519,ecdsa,rsa -- <host>`; die Zeilen für known_hosts (each ending with a line
 * break). No key at all: RcloneError `not_found` with what ssh-keyscan said; the program missing: `not_installed`;
 * `signal` (with the caller's SSH_KEYSCAN_MS) ends it as `timed_out` or `cancelled`. A TypeError before anything
 * starts for a host or a port that is none.
 */
export async function scanHostKeys(
  binary: string,
  host: string,
  port: number,
  signal: AbortSignal,
  spawnProcess: typeof spawn = spawn,
): Promise<string> {
  if (typeof host !== 'string' || !HOST.test(host) || host.startsWith('-')) {
    throw new TypeError(`ssh-keyscan: host ${JSON.stringify(host)} is not allowed`);
  }
  if (!(Number.isSafeInteger(port) && port >= 1 && port <= 65_535)) throw new TypeError(`ssh-keyscan: port ${port} is no port`);
  const env: Record<string, string> = {};
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  // F1: the ssh-keyscan of Windows ends with 255 and connects to nothing without ProgramData (P-b8). Nothing else of
  // the environment, and nothing more on any other system.
  if (process.platform === 'win32') {
    for (const key of ['ProgramData', 'SystemRoot'] as const) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
  }
  const command = 'ssh-keyscan';
  const end = await runProgram({
    binary, args: ['-p', String(port), '-t', 'ed25519,ecdsa,rsa', '--', host], env, signal, command, spawnProcess,
  });
  if (end.aborted) throw abortedError(command, signal, end);
  // ssh-keyscan writes its comments ("# host:port SSH-2.0-...") to stderr; keys are lines "<host> <type> <key>".
  const lines = end.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
  if (lines.length === 0) throw new RcloneError(command, 'not_found', end.code, end.detail);
  return `${lines.join('\n')}\n`;
}
