import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { limitSignal, SSH_KEYSCAN_MS } from '../limits.ts';
import { RcloneError } from './client.ts';
import { scanHostKeys } from './keyscan.ts';

afterEach(() => {
  vi.useRealTimers();
});

type Fake = EventEmitter & { pid: number | undefined; stdin: null; stdout: PassThrough; stderr: PassThrough; kills: string[]; kill: (s?: string) => boolean };

function fakeChild(): Fake {
  const kills: string[] = [];
  return Object.assign(new EventEmitter(), {
    pid: 4242, stdin: null, stdout: new PassThrough(), stderr: new PassThrough(), kills,
    kill: (signal = 'SIGTERM') => {
      kills.push(signal);
      return true;
    },
  });
}

function end(child: Fake, code: number | null, stdout = '', stderr = '', signal: string | null = null): void {
  if (stdout !== '') child.stdout.write(stdout);
  if (stderr !== '') child.stderr.write(stderr);
  child.stdout.end();
  child.stderr.end();
  child.emit('close', code, signal);
}

function recording(answer: (child: Fake) => void) {
  const starts: { binary: string; args: string[]; env: Record<string, string> }[] = [];
  const children: Fake[] = [];
  const spawnProcess = ((binary: string, args: string[], opts: { env: Record<string, string> }) => {
    const child = fakeChild();
    starts.push({ binary, args, env: opts.env });
    children.push(child);
    process.nextTick(() => answer(child));
    return child;
  }) as unknown as typeof spawn;
  return { spawnProcess, starts, children };
}

const KEYS = [
  '[box.example]:23 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
  '[box.example]:23 ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTY=',
];

describe('scanHostKeys', () => {
  it('asks for the given port and returns the lines', async () => {
    const { spawnProcess, starts } = recording((child) =>
      end(child, 0, `# box.example:23 SSH-2.0-OpenSSH_9.9\n${KEYS[0]}\n\n${KEYS[1]}\n`, '# box.example:23 SSH-2.0-OpenSSH_9.9\n'));
    const lines = await scanHostKeys('/usr/bin/ssh-keyscan', 'box.example', 23, limitSignal(SSH_KEYSCAN_MS), spawnProcess);
    expect(lines).toBe(`${KEYS[0]}\n${KEYS[1]}\n`);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.binary).toBe('/usr/bin/ssh-keyscan');
    expect(starts[0]!.args).toEqual(['-p', '23', '-t', 'ed25519,ecdsa,rsa', '--', 'box.example']);
    expect(Object.keys(starts[0]!.env).filter((key) => key.startsWith('RCLONE_'))).toEqual([]);
  });

  it('gives ssh-keyscan PATH and, on Windows, ProgramData and SystemRoot, nothing else of the environment', async () => {
    // F1: never the whole environment. A secret of the process and a variable of rclone must not reach it.
    const { spawnProcess, starts } = recording((child) => end(child, 0, `${KEYS[0]}
`));
    process.env.RESTIC_PASSWORD = 'geheim-fuer-den-test';
    process.env.RCLONE_CONFIG = '/nirgends/rclone.conf';
    try {
      await scanHostKeys('ssh-keyscan', 'box.example', 23, limitSignal(SSH_KEYSCAN_MS), spawnProcess);
    } finally {
      delete process.env.RESTIC_PASSWORD;
      delete process.env.RCLONE_CONFIG;
    }
    const env = starts[0]!.env;
    if (process.platform === 'win32') {
      expect(Object.keys(env).sort()).toEqual(['PATH', 'ProgramData', 'SystemRoot']);
      expect(env.ProgramData).toBe(process.env.ProgramData);
      expect(env.SystemRoot).toBe(process.env.SystemRoot);
    } else {
      expect(Object.keys(env)).toEqual(['PATH']);
    }
    expect(env.PATH).toBe(process.env.PATH);
  });

  it('tells a host without keys as not_found', async () => {
    const { spawnProcess } = recording((child) => end(child, 1, '', 'connect to box.example port 23: Connection refused\n'));
    const error = await scanHostKeys('ssh-keyscan', 'box.example', 23, limitSignal(SSH_KEYSCAN_MS), spawnProcess).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RcloneError);
    expect(error).toMatchObject({ kind: 'not_found', detail: 'connect to box.example port 23: Connection refused' });
  });

  it('tells a missing program as not_installed', async () => {
    const child = Object.assign(fakeChild(), { pid: undefined });
    const spawnProcess = (() => {
      process.nextTick(() => {
        child.emit('error', Object.assign(new Error('spawn ssh-keyscan ENOENT'), { code: 'ENOENT' }));
        child.emit('close', -2, null);
      });
      return child;
    }) as unknown as typeof spawn;
    await expect(scanHostKeys('ssh-keyscan', 'box.example', 23, limitSignal(SSH_KEYSCAN_MS), spawnProcess))
      .rejects.toMatchObject({ kind: 'not_installed' });
  });

  it.each([
    ['a host that begins with a dash', '-oProxyCommand=x', 22],
    ['an empty host', '', 22],
    ['a host with a space', 'a b', 22],
    ['port 0', 'box.example', 0],
    ['port 65536', 'box.example', 65_536],
    ['a port that is no whole number', 'box.example', 22.5],
  ] as const)('refuses %s before starting anything', async (_name, host, port) => {
    const { spawnProcess, starts } = recording((child) => end(child, 0));
    await expect(scanHostKeys('ssh-keyscan', host, port, limitSignal(SSH_KEYSCAN_MS), spawnProcess)).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });

  it('ends at its limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { spawnProcess, children } = recording(() => {});
    const failed = scanHostKeys('ssh-keyscan', 'box.example', 23, limitSignal(SSH_KEYSCAN_MS), spawnProcess).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(SSH_KEYSCAN_MS - 1);
    expect(children[0]!.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(children[0]!.kills).toEqual(['SIGTERM']);
    end(children[0]!, null, '', '', 'SIGTERM');
    expect(await failed).toMatchObject({ name: 'RcloneError', kind: 'timed_out', limitMs: SSH_KEYSCAN_MS });
  });
});

describe.skipIf(process.platform !== 'win32')('ssh-keyscan on Windows (nur Windows braucht ProgramData)', () => {
  // The ssh-keyscan of Windows (OpenSSH in System32) ends with 255 and connects to nothing when its environment has
  // only PATH (P-b8).
  const binary = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keyscan.exe');
  let server: net.Server | null = null;

  afterEach(async () => {
    const open = server;
    server = null;
    if (open !== null) await new Promise<void>((resolve) => open.close(() => resolve()));
  });

  it('scans a host on Windows with the environment ssh-keyscan needs', async () => {
    let connections = 0;
    const sockets: net.Socket[] = [];
    server = net.createServer((socket) => {
      connections++;
      sockets.push(socket);
      socket.on('error', () => {});
      socket.write('SSH-2.0-test\r\n');
      // The server knows no key: it ends the connection once ssh-keyscan has spoken.
      socket.once('data', () => socket.destroy());
    });
    const open = server;
    await new Promise<void>((resolve) => open.listen(0, '127.0.0.1', () => resolve()));
    const port = (open.address() as net.AddressInfo).port;
    // A result without a key is fine (not_found): this server can show none.
    await scanHostKeys(binary, '127.0.0.1', port, limitSignal(SSH_KEYSCAN_MS)).catch((e: unknown) => {
      expect(e).toMatchObject({ name: 'RcloneError', kind: 'not_found' });
    });
    for (const socket of sockets) socket.destroy();
    // Without ProgramData not a single connection. With it ssh-keyscan connects once per key type it asks for
    // (ed25519, ecdsa, rsa: three here, as in P-b8), so the test asks only that it connected at all.
    expect(connections).toBeGreaterThan(0);
  });
});
