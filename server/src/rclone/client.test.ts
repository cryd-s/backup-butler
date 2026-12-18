import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KILL_AFTER_MS, limitSignal, RCLONE_OBSCURE_MS } from '../limits.ts';
import {
  googleAccessRefusedName, isHostKeyMismatch, isSignInRefused, RcloneClient, RcloneError, refusedClientName, SIGNIN_REFUSED_PHRASES,
} from './client.ts';
import type { RcloneNetwork } from './config.ts';

// Drives the client with a stand-in for the child process: exit codes and texts that a real rclone gives only
// against a real server, and limits without waiting for them.

afterEach(() => {
  vi.useRealTimers();
});

type Fake = EventEmitter & {
  pid: number | undefined;
  stdin: PassThrough | null;
  stdout: PassThrough | null;
  stderr: PassThrough | null;
  kills: string[];
  kill: (signal?: NodeJS.Signals | number) => boolean;
};

function fakeChild(opts: { started?: boolean } = {}): Fake {
  const started = opts.started ?? true;
  const kills: string[] = [];
  return Object.assign(new EventEmitter(), {
    pid: started ? 4242 : undefined,
    stdin: started ? new PassThrough() : null,
    stdout: started ? new PassThrough() : null,
    stderr: started ? new PassThrough() : null,
    kills,
    kill: (signal: NodeJS.Signals | number = 'SIGTERM') => {
      kills.push(String(signal));
      return true;
    },
  });
}

interface Start {
  binary: string;
  args: string[];
  env: Record<string, string>;
  shell: unknown;
  /** What the client wrote to stdin, once it ended stdin. */
  input: Promise<string>;
}

/**
 * A client whose every start is recorded; each start gets a stand-in process that `answer` ends (by default:
 * exit code 0 without output).
 */
function recording(answer: (child: Fake, start: Start) => void = (child) => end(child, 0), network?: RcloneNetwork | null) {
  const starts: Start[] = [];
  const children: Fake[] = [];
  const lines: string[] = [];
  const spawnProcess = ((binary: string, args: string[], opts: { env: Record<string, string>; shell: unknown }) => {
    const child = fakeChild();
    const chunks: Buffer[] = [];
    child.stdin!.on('data', (chunk: Buffer) => chunks.push(chunk));
    const input = new Promise<string>((resolve) => child.stdin!.on('finish', () => resolve(Buffer.concat(chunks).toString('utf8'))));
    const start = { binary, args, env: opts.env, shell: opts.shell, input };
    starts.push(start);
    children.push(child);
    process.nextTick(() => answer(child, start));
    return child;
  }) as unknown as typeof spawn;
  const client = new RcloneClient({
    binary: '/usr/local/bin/rclone', cacheDir: '/config/cache/rclone', spawnProcess, log: (line) => lines.push(line),
    ...(network === undefined ? {} : { network }),
  });
  return { client, starts, children, lines };
}

/** Ends the stand-in process with `code`, after it printed `stdout` and `stderr`. */
function end(child: Fake, code: number | null, stdout = '', stderr = '', signal: string | null = null): void {
  if (stdout !== '') child.stdout!.write(stdout);
  if (stderr !== '') child.stderr!.write(stderr);
  child.stdout!.end();
  child.stderr!.end();
  child.emit('close', code, signal);
}

const CONFIG = '/config/secrets/targets/t1/rclone.conf';

describe('RcloneClient with a stand-in process', () => {
  it('obscures over stdin only', async () => {
    const secret = 'Geheim-Passwort-42';
    const { client, starts } = recording((child) => end(child, 0, 'b2xkLW9ic2N1cmVk\n'));
    expect(await client.obscure(secret)).toBe('b2xkLW9ic2N1cmVk');
    const [start] = starts;
    expect(start!.args).toEqual(['obscure', '-']);
    expect(await start!.input).toBe(secret);
    expect(JSON.stringify(start!.env)).not.toContain(secret);
    expect(start!.args.join(' ')).not.toContain(secret);

    // A failure that repeats the secret: neither the detail nor the message carry it.
    const failing = recording((child) => end(child, 1, '', `ERROR: cannot obscure "${secret}"\n`));
    const error = await failing.client.obscure(secret).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RcloneError);
    expect((error as RcloneError).detail).not.toContain(secret);
    expect((error as RcloneError).message).not.toContain(secret);
    expect((error as RcloneError).detail).toContain('cannot obscure');
  });

  it.each(['', 'zwei\nZeilen', 'mit\rWagenruecklauf'])('refuses to obscure %j before starting anything', async (secret) => {
    const { client, starts } = recording();
    await expect(client.obscure(secret)).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });

  it('reads about as numbers or null', async () => {
    const full = recording((child) => end(child, 0, '{"total":1000,"used":400,"free":600}\n'));
    expect(await full.client.about(CONFIG)).toEqual({ totalBytes: 1000, usedBytes: 400, freeBytes: 600 });
    expect(full.starts[0]!.args).toEqual(['about', 'ziel:', '--json']);
    const withoutFree = recording((child) => end(child, 0, '{"total":1000,"used":400}\n'));
    expect(await withoutFree.client.about(CONFIG)).toEqual({ totalBytes: 1000, usedBytes: 400, freeBytes: null });
    const odd = recording((child) => end(child, 0, '{"total":"1000","used":-1,"free":null}\n'));
    expect(await odd.client.about(CONFIG)).toEqual({ totalBytes: null, usedBytes: null, freeBytes: null });
    const broken = recording((child) => end(child, 0, 'kein JSON\n'));
    await expect(broken.client.about(CONFIG)).rejects.toMatchObject({ name: 'RcloneError', kind: 'other' });
  });

  it('lists, reads, writes and makes folders with the target in the arguments and the file in the environment', async () => {
    const listing = '[{"Path":"a","Name":"a","Size":-1,"IsDir":true},{"Path":"b.txt","Name":"b.txt","Size":3,"IsDir":false}]\n';
    const { client, starts } = recording((child, start) => {
      if (start.args[0] === 'lsjson') end(child, 0, listing);
      else if (start.args[0] === 'cat') end(child, 0, 'ssh-ed25519 AAAA eins\nzwei\n');
      else end(child, 0);
    });
    expect(await client.lsjson(CONFIG, 'ub/ordner')).toEqual([{ name: 'a', isDir: true }, { name: 'b.txt', isDir: false }]);
    expect(await client.cat(CONFIG, '.ssh/authorized_keys')).toBe('ssh-ed25519 AAAA eins\nzwei\n');
    await client.rcat(CONFIG, '.ssh/authorized_keys', 'neuer Inhalt\n');
    await client.mkdir(CONFIG, 'ub/ordner');
    expect(starts.map((s) => s.args)).toEqual([
      ['lsjson', 'ziel:ub/ordner'],
      ['cat', 'ziel:.ssh/authorized_keys'],
      ['rcat', 'ziel:.ssh/authorized_keys'],
      ['mkdir', 'ziel:ub/ordner'],
    ]);
    expect(await starts[2]!.input).toBe('neuer Inhalt\n');
    for (const start of starts) {
      expect(start.binary).toBe('/usr/local/bin/rclone');
      expect(start.shell).toBe(false);
      expect(start.env).toMatchObject({ RCLONE_CONFIG: CONFIG, RCLONE_CACHE_DIR: '/config/cache/rclone' });
      expect(Object.keys(start.env).sort()).toEqual(
        ['PATH', 'RCLONE_CACHE_DIR', 'RCLONE_CONFIG', 'TZ'].filter((key) => key.startsWith('RCLONE_') || process.env[key] !== undefined),
      );
    }
  });

  it.each([
    ['exit code 3', 3, 'ERROR : error listing: directory not found', 'not_found'],
    ['unable to authenticate', 1, 'Failed to create file system: couldn\'t connect SSH: ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], no supported methods remain', 'auth_failed'],
    ['unable to authenticate with exit code 3', 3, 'ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password]', 'auth_failed'],
    ['a key mismatch', 1, 'couldn\'t connect SSH: ssh: handshake failed: knownhosts: key mismatch', 'host_key_changed'],
    ['a key mismatch with exit code 3', 3, 'ssh: handshake failed: knownhosts: key mismatch', 'host_key_changed'],
    ['an unknown key', 1, 'ssh: handshake failed: knownhosts: key is unknown', 'other'],
    ['exit code 4', 4, 'ERROR : file not found', 'other'],
    ['exit code 1 with not found in the text', 1, 'object not found', 'other'],
    ['exit code 2', 2, '', 'other'],
  ] as const)('tells the kinds of failure: %s', async (_name, code, text, kind) => {
    const { client } = recording((child) => end(child, code, '', `${text}\n`));
    const error = await client.mkdir(CONFIG, 'ub').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RcloneError);
    expect(error).toMatchObject({ kind, exitCode: code });
    expect((error as RcloneError).message).toBe(`rclone mkdir: ${kind} (exit code ${code})`);
  });

  it('tells a missing program as not_installed', async () => {
    const child = fakeChild({ started: false });
    const spawnProcess = (() => {
      process.nextTick(() => child.emit('error', Object.assign(new Error('spawn rclone ENOENT'), { code: 'ENOENT' })));
      return child;
    }) as unknown as typeof spawn;
    const client = new RcloneClient({ binary: 'rclone', cacheDir: '/c', spawnProcess });
    await expect(client.about(CONFIG)).rejects.toMatchObject({ name: 'RcloneError', kind: 'not_installed', exitCode: null });
  });

  it('keeps the last 20 lines of stderr as the detail', async () => {
    const text = Array.from({ length: 25 }, (_, i) => `Zeile ${i + 1}`).join('\n');
    const { client } = recording((child) => end(child, 1, 'stdout zählt nicht\n', `${text}\n`));
    const error = (await client.mkdir(CONFIG, 'ub').catch((e: unknown) => e)) as RcloneError;
    expect(error.detail.split('\n')).toEqual(Array.from({ length: 20 }, (_, i) => `Zeile ${i + 6}`));
  });

  it('answers null for a missing file only on the exit code, and throws for any other failure', async () => {
    const missing = recording((child) => end(child, 3, '', 'ERROR : error listing: directory not found\n'));
    expect(await missing.client.cat(CONFIG, '.ssh/authorized_keys')).toBeNull();
    expect(await missing.client.lsjson(CONFIG, 'ub')).toBeNull();
    const other = recording((child) => end(child, 1, '', 'bash: command not found\n'));
    await expect(other.client.cat(CONFIG, '.ssh/authorized_keys')).rejects.toMatchObject({ name: 'RcloneError', kind: 'other', exitCode: 1 });
    await expect(other.client.lsjson(CONFIG, 'ub')).rejects.toMatchObject({ name: 'RcloneError', kind: 'other', exitCode: 1 });
    const denied = recording((child) => end(child, 3, '', 'ssh: unable to authenticate\n'));
    await expect(denied.client.cat(CONFIG, '.ssh/authorized_keys')).rejects.toMatchObject({ kind: 'auth_failed' });
    const killed = recording((child) => end(child, null, '', '', 'SIGKILL'));
    await expect(killed.client.cat(CONFIG, '.ssh/authorized_keys')).rejects.toMatchObject({ kind: 'other', exitCode: null });
  });

  it('ends a call at its limit as timed_out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, children, lines } = recording(() => {});
    const failed = client.about(CONFIG, limitSignal(1000)).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(999);
    expect(children[0]!.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(children[0]!.kills).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(KILL_AFTER_MS);
    expect(children[0]!.kills).toEqual(['SIGTERM', 'SIGKILL']);
    end(children[0]!, null, '', '', 'SIGKILL');
    expect(await failed).toMatchObject({ name: 'RcloneError', kind: 'timed_out', limitMs: 1000, exitCode: null });
    expect(lines).toEqual(['rclone about: Zeitgrenze von 1 s erreicht']);
  });

  it('ends a call that the caller aborts as cancelled, and one that never ends after KILL_AFTER_MS more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, children, lines } = recording(() => {});
    const controller = new AbortController();
    const failed = client.lsjson(CONFIG, 'ub', controller.signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(2 * KILL_AFTER_MS);
    expect(children[0]!.kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect(await failed).toMatchObject({ name: 'RcloneError', kind: 'cancelled', limitMs: null });
    expect(lines).toEqual(['rclone lsjson: endet nicht, es wird nicht länger gewartet']);
  });

  it('starts nothing for a signal that is aborted already', async () => {
    const { client, starts } = recording();
    await expect(client.mkdir(CONFIG, 'ub', AbortSignal.abort())).rejects.toMatchObject({ kind: 'cancelled' });
    expect(starts).toEqual([]);
  });

  it('gives the program with forward slashes', () => {
    const client = new RcloneClient({ binary: 'C:\\x\\rclone.exe', cacheDir: 'c' });
    expect(client.programPath()).toBe('C:/x/rclone.exe');
    expect(new RcloneClient({ binary: '/usr/local/bin/rclone', cacheDir: 'c' }).programPath()).toBe('/usr/local/bin/rclone');
  });

  it('reads the version, with a limit of its own', async () => {
    const { client, starts } = recording((child) => end(child, 0, 'rclone v1.76.0\n- os/version: x\n'));
    expect(await client.version()).toBe('1.76.0');
    expect(starts[0]!.args).toEqual(['version']);
    expect(RCLONE_OBSCURE_MS).toBe(10_000);
  });

  describe('with RCLONE_ variables in the environment of the app', () => {
    const inherited = { RCLONE_VERSION: '1.76.0', RCLONE_CONFIG_X_TYPE: 'local' };
    const before: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const [key, value] of Object.entries(inherited)) {
        before[key] = process.env[key];
        process.env[key] = value;
      }
    });

    afterEach(() => {
      for (const key of Object.keys(inherited)) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
    });

    it('keeps inherited RCLONE_ variables away from rclone', async () => {
      const { client, starts } = recording((child, start) => end(child, 0, start.args[0] === 'about' ? '{}' : start.args[0] === 'lsjson' ? '[]' : 'x\n'));
      await client.about(CONFIG);
      await client.lsjson(CONFIG, 'ub');
      await client.obscure('geheim');
      for (const start of starts) {
        expect(Object.keys(start.env)).not.toContain('RCLONE_VERSION');
        expect(Object.keys(start.env)).not.toContain('RCLONE_CONFIG_X_TYPE');
        expect(start.env.RCLONE_CACHE_DIR).toBe('/config/cache/rclone');
        expect(start.env.RCLONE_CONFIG).toBe(start.args[0] === 'obscure' ? '' : CONFIG);
      }
    });
  });
});

// What rclone 1.76.0 printed against the stand-in for Microsoft (probe O2 and this task's own runs, 02.12.2026).
const REFUSED = {
  // Probe O2, "two-strict".
  invalidGrant: '2026/12/02 01:06:10 CRITICAL: Failed to create file system for "ziel:": failed to get root: Get "http://127.0.0.1:54908/_api/v2.0/drives/abc123/root": couldn\'t fetch token: invalid_grant: maybe token expired? - try refreshing with "rclone config reconnect ziel:"',
  interactionRequired: '2026/12/02 02:12:29 CRITICAL: Failed to create file system for "ziel:": failed to get root: Get "http://127.0.0.1:51369/_api/v2.0/drives/abc123/root": couldn\'t fetch token: interaction_required: maybe token expired? - try refreshing with "rclone config reconnect ziel:"',
  // Probe O2, "restic-refused": restic passes rclone's line on with "rclone: " before it.
  overRestic: 'rclone: 2026/12/02 01:11:25 CRITICAL: Failed to create file system for "ziel:unraid-backup": failed to get root: Get "http://127.0.0.1:55789/_api/v2.0/drives/abc123/root": couldn\'t fetch token: invalid_grant: maybe token expired? - try refreshing with "rclone config reconnect ziel:"\nFatal: unable to open repository at rclone:ziel:unraid-backup: error talking HTTP to rclone: exit status 1',
  // An access that Microsoft revoked before it expired (F6): rclone does not renew, Graph refuses.
  revoked: '2026/12/02 02:12:36 CRITICAL: Failed to create file system for "ziel:": failed to get root: InvalidAuthenticationToken: Access token has expired or is not yet valid.',
} as const;

const NOT_REFUSED = {
  invalidClient: ['invalid_client', '2026/12/02 02:12:29 CRITICAL: Failed to create file system for "ziel:": failed to get root: Get "http://127.0.0.1:51371/_api/v2.0/drives/abc123/root": couldn\'t fetch token: invalid_client: if you\'re using your own client id/secret, make sure they\'re properly set up following the docs'],
  unauthorizedClient: ['unauthorized_client', '2026/12/02 02:12:30 CRITICAL: Failed to create file system for "ziel:": failed to get root: Get "http://127.0.0.1:51373/_api/v2.0/drives/abc123/root": couldn\'t fetch token: unauthorized_client: if you\'re using your own client id/secret, make sure they\'re properly set up following the docs'],
  temporarilyUnavailable: ['temporarily_unavailable', '2026/12/02 02:12:30 CRITICAL: Failed to create file system for "ziel:": failed to get root: Get "http://127.0.0.1:51375/_api/v2.0/drives/abc123/root": couldn\'t fetch token: temporarily_unavailable: maybe token expired? - try refreshing with "rclone config reconnect ziel:"'],
  noNetwork: [null, '2026/12/02 02:13:38 CRITICAL: Failed to create file system for "ziel:": failed to get root: Get "http://127.0.0.1:65478/_api/v2.0/drives/abc123/root": couldn\'t fetch token: Post "http://127.0.0.1:65478/token": dial tcp 127.0.0.1:65478: connectex: Es konnte keine Verbindung hergestellt werden, da der Zielcomputer die Verbindung verweigerte.'],
  noGraph: [null, '2026/12/02 02:14:01 CRITICAL: Failed to create file system for "ziel:": failed to get root: Get "http://127.0.0.1:49306/_api/v2.0/drives/abc123/root": dial tcp 127.0.0.1:49306: connectex: Es konnte keine Verbindung hergestellt werden, da der Zielcomputer die Verbindung verweigerte.'],
  other: [null, 'ERROR : error listing: directory not found'],
} as const;

// Made up, and on purpose not in the form Microsoft hands them out: they must never reach a message or a log line.
const ACCESS = 'made-up/OneDrive.access_token-for-the-tests-0001';
const REFRESH = 'made-up.OneDrive!refresh*token-for-the-tests-0001';

describe('a refused sign-in', () => {
  it("takes OneDrive's six phrases and Google's seventh of a refused sign-in, as rclone 1.76.0 prints them", () => {
    expect(SIGNIN_REFUSED_PHRASES).toEqual([
      "couldn't fetch token: invalid_grant:",
      "couldn't fetch token: interaction_required:",
      "couldn't fetch token: consent_required:",
      'empty token found - please run "',
      "token expired and there's no refresh token",
      'InvalidAuthenticationToken:',
      'googleapi: Error 401: Request had invalid authentication credentials',
    ]);
    for (const line of Object.values(REFUSED)) {
      expect(isSignInRefused(line), line).toBe(true);
      expect(refusedClientName(line), line).toBeNull();
    }
    expect(isSignInRefused('empty token found - please run "rclone config reconnect ziel:"')).toBe(true);
    expect(isSignInRefused('InvalidAuthenticationToken: Access token has expired or is not yet valid.')).toBe(true);
    expect(isSignInRefused('couldn\'t fetch token: consent_required: maybe token expired? - try refreshing with "rclone config reconnect ziel:"')).toBe(true);
    expect(isSignInRefused('token expired and there\'s no refresh token - manually refresh with "rclone config reconnect ziel:"')).toBe(true);
    for (const [name, line] of Object.values(NOT_REFUSED)) {
      expect(isSignInRefused(line), line).toBe(false);
      expect(refusedClientName(line), line).toBe(name);
    }
    // Over restic, too: the name of a refused client stands in rclone's line.
    expect(refusedClientName(`rclone: ${NOT_REFUSED.invalidClient[1]}\nFatal: unable to open repository`)).toBe('invalid_client');
    // A folder may carry such a name (but neither ":" nor '"'): restic repeats the target's place in its text.
    for (const folder of ['InvalidAuthenticationToken', 'empty token found']) {
      const missing = `Fatal: repository does not exist: unable to open config file: <config/> does not exist\nIs there a repository at the following location?\nrclone:ziel:${folder}`;
      expect(isSignInRefused(missing), folder).toBe(false);
      expect(isSignInRefused(`rclone: 2026/12/02 02:00:00 ERROR : ${folder}/config: not found`), folder).toBe(false);
    }
    // Only the exact words: a name alone, or in another place, is nothing.
    expect(isSignInRefused('invalid_grant')).toBe(false);
    expect(refusedClientName('invalid_client')).toBeNull();
    expect(refusedClientName("couldn't fetch token: invalid_clients: x")).toBeNull();
    expect(isSignInRefused('')).toBe(false);
  });

  it.each([
    ['a refused renewal', 1, REFUSED.invalidGrant, 'signin_expired'],
    ['a revoked access', 1, REFUSED.revoked, 'signin_expired'],
    ['a refused renewal with exit code 3', 3, REFUSED.interactionRequired, 'signin_expired'],
    ['a refused client', 1, NOT_REFUSED.invalidClient[1], 'other'],
    ['a busy service', 1, NOT_REFUSED.temporarilyUnavailable[1], 'other'],
    ['no network', 1, NOT_REFUSED.noNetwork[1], 'other'],
    ['unable to authenticate before a refused sign-in', 1, `ssh: unable to authenticate\n${REFUSED.invalidGrant}`, 'auth_failed'],
    ['a key mismatch before a refused sign-in', 1, `knownhosts: key mismatch\n${REFUSED.invalidGrant}`, 'host_key_changed'],
  ] as const)('tells %s', async (_name, code, text, kind) => {
    const { client, lines } = recording((child) => end(child, code, '', `${ACCESS} ${REFRESH}\n${text}\n`));
    const error = await client.about(CONFIG).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RcloneError);
    expect(error).toMatchObject({ kind, exitCode: code });
    expect((error as RcloneError).message).toBe(`rclone about: ${kind} (exit code ${code})`);
    for (const secret of [ACCESS, REFRESH]) {
      expect((error as RcloneError).message).not.toContain(secret);
      expect(lines.join('\n')).not.toContain(secret);
    }
  });

  it('gives signin_expired to lsjson, mkdir and cat as to about', async () => {
    const { client } = recording((child) => end(child, 1, '', `${REFUSED.revoked}\n`));
    await expect(client.lsjson(CONFIG, 'Unraid-Backup')).rejects.toMatchObject({ kind: 'signin_expired' });
    await expect(client.mkdir(CONFIG, 'Unraid-Backup')).rejects.toMatchObject({ kind: 'signin_expired' });
    await expect(client.cat(CONFIG, 'Unraid-Backup/config')).rejects.toMatchObject({ kind: 'signin_expired' });
  });
});

// What rclone 1.76.0 printed against the stand-in for Google (probe P1, 03.12.2026), word for word.
const GOOGLE_ROOT = 'Get "https://www.googleapis.com/drive/v3/files/root?alt=json&fields=id&prettyPrint=false&supportsAllDrives=true"';
const GOOGLE_REFUSED = {
  invalidGrant: `2026/12/03 08:49:12 CRITICAL: Failed to create file system for "ziel:": couldn't find root directory ID: ${GOOGLE_ROOT}: couldn't fetch token: invalid_grant: maybe token expired? - try refreshing with "rclone config reconnect ziel:"`,
  // An access that Google revoked before it expired: rclone does not renew, Drive answers 401.
  revoked: '2026/12/03 08:49:13 CRITICAL: Failed to create file system for "ziel:": couldn\'t find root directory ID: googleapi: Error 401: Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential., authError',
} as const;

const GOOGLE_CLIENT_REFUSED = {
  invalidClient: ['invalid_client', `2026/12/03 08:49:12 CRITICAL: Failed to create file system for "ziel:": couldn't find root directory ID: ${GOOGLE_ROOT}: couldn't fetch token: invalid_client: if you're using your own client id/secret, make sure they're properly set up following the docs`],
  unauthorizedClient: ['unauthorized_client', `2026/12/03 08:49:13 CRITICAL: Failed to create file system for "ziel:": couldn't find root directory ID: ${GOOGLE_ROOT}: couldn't fetch token: unauthorized_client: if you're using your own client id/secret, make sure they're properly set up following the docs`],
  deletedClient: ['deleted_client', `2026/12/03 08:49:12 CRITICAL: Failed to create file system for "ziel:": couldn't find root directory ID: ${GOOGLE_ROOT}: couldn't fetch token: deleted_client: maybe token expired? - try refreshing with "rclone config reconnect ziel:"`],
  apiDisabled: ['accessNotConfigured', '2026/12/03 08:49:13 CRITICAL: Failed to create file system for "ziel:": couldn\'t find root directory ID: googleapi: Error 403: Google Drive API has not been used in project 123456789012 before or it is disabled., accessNotConfigured'],
} as const;

const GOOGLE_OTHER = {
  noNetwork: `2026/12/03 08:50:53 CRITICAL: Failed to create file system for "ziel:": couldn't find root directory ID: ${GOOGLE_ROOT}: couldn't fetch token: Post "https://oauth2.googleapis.com/token": proxyconnect tcp: dial tcp 127.0.0.1:61366: connectex: Es konnte keine Verbindung hergestellt werden, da der Zielcomputer die Verbindung verweigerte.`,
  uploadLimit: "2026/12/03 08:49:13 ERROR : Google drive root '': Received upload limit error: googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded",
  missing: '2026/12/03 08:49:10 ERROR : error listing: directory not found',
} as const;

// Made up, and on purpose not in the form Google hands them out: they must never reach a message or a log line.
const GOOGLE_ACCESS = 'made-up.access_token/for-the-tests-0001';
const GOOGLE_REFRESH = 'made-up/refresh_token.for-the-tests-0001';

describe('Google Drive', () => {
  it('takes Google\'s refused access as a refused sign-in and its refused client by name', async () => {
    for (const line of Object.values(GOOGLE_REFUSED)) {
      expect(isSignInRefused(line), line).toBe(true);
      expect(googleAccessRefusedName(line), line).toBeNull();
    }
    for (const [name, line] of Object.values(GOOGLE_CLIENT_REFUSED)) {
      expect(isSignInRefused(line), line).toBe(false);
      expect(googleAccessRefusedName(line), line).toBe(name);
      // Over restic: rclone's line with "rclone: " before it.
      expect(googleAccessRefusedName(`rclone: ${line}\nFatal: unable to open repository at rclone:ziel:Unraid-Backup: error talking HTTP to rclone: exit status 1`)).toBe(name);
    }
    for (const line of Object.values(GOOGLE_OTHER)) {
      expect(isSignInRefused(line), line).toBe(false);
      expect(googleAccessRefusedName(line), line).toBeNull();
    }
    // OneDrive as it was: its six phrases still hold, its refused client keeps its own names.
    for (const line of Object.values(REFUSED)) {
      expect(isSignInRefused(line), line).toBe(true);
      expect(googleAccessRefusedName(line), line).toBeNull();
    }
    for (const [name, line] of Object.values(NOT_REFUSED)) expect(refusedClientName(line), line).toBe(name);
    expect(refusedClientName(GOOGLE_CLIENT_REFUSED.invalidClient[1])).toBe('invalid_client');
    expect(refusedClientName(GOOGLE_CLIENT_REFUSED.unauthorizedClient[1])).toBe('unauthorized_client');
    expect(refusedClientName(GOOGLE_CLIENT_REFUSED.deletedClient[1])).toBeNull();
    // Only the exact words: a name alone, or in another place, is nothing.
    expect(googleAccessRefusedName('accessNotConfigured')).toBeNull();
    expect(googleAccessRefusedName('deleted_client')).toBeNull();
    expect(googleAccessRefusedName("couldn't fetch token: deleted_clients: x")).toBeNull();
    expect(googleAccessRefusedName('')).toBeNull();
    expect(isSignInRefused('Request had invalid authentication credentials')).toBe(false);

    // The kind of each, as the client gives it, without a secret in the message or the log.
    const kinds = [
      ...Object.values(GOOGLE_REFUSED).map((line) => [line, 'signin_expired'] as const),
      ...Object.values(GOOGLE_CLIENT_REFUSED).map(([, line]) => [line, 'other'] as const),
      [GOOGLE_OTHER.noNetwork, 'other'] as const,
    ];
    for (const [line, kind] of kinds) {
      const { client, lines } = recording((child) => end(child, 1, '', `${GOOGLE_ACCESS} ${GOOGLE_REFRESH}\n${line}\n`));
      const error = await client.about(CONFIG, undefined, { quick: true }).catch((e: unknown) => e);
      expect(error, line).toBeInstanceOf(RcloneError);
      expect((error as RcloneError).kind, line).toBe(kind);
      expect((error as RcloneError).message).toBe(`rclone about: ${kind} (exit code 1)`);
      expect(lines).toEqual([]);
    }
  });

  describe('with a proxy in the environment of the app', () => {
    const inherited = { HTTPS_PROXY: 'http://127.0.0.1:9', RCLONE_CA_CERT: '/fremd/ca.pem' };
    const before: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const [key, value] of Object.entries(inherited)) {
        before[key] = process.env[key];
        process.env[key] = value;
      }
    });

    afterEach(() => {
      for (const key of Object.keys(inherited)) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
    });

    /** Each call of the client once; every start is recorded. */
    async function everyCall(client: RcloneClient): Promise<void> {
      await client.about(CONFIG);
      await client.about(CONFIG, undefined, { quick: true });
      await client.lsjson(CONFIG, 'Unraid-Backup');
      await client.cat(CONFIG, 'Unraid-Backup/config');
      await client.rcat(CONFIG, 'Unraid-Backup/x', 'x');
      await client.mkdir(CONFIG, 'Unraid-Backup');
      await client.obscure('geheim');
      await client.version();
      await client.configUpdate(CONFIG, 'choose_type_done', 'onedrive');
    }

    function answer(child: Fake, start: Start): void {
      const out: Record<string, string> = { about: '{}', lsjson: '[]', obscure: 'x\n', version: 'rclone v1.76.0\n', config: '{"State":""}' };
      end(child, 0, out[start.args[0]!] ?? '');
    }

    it('has no network unless a test gives it', async () => {
      for (const network of [undefined, null]) {
        const { client, starts } = recording(answer, network);
        await everyCall(client);
        expect(starts).toHaveLength(9);
        for (const start of starts) {
          const keys = Object.keys(start.env).map((key) => key.toUpperCase());
          expect(keys, start.args[0]).not.toContain('HTTPS_PROXY');
          expect(keys, start.args[0]).not.toContain('RCLONE_CA_CERT');
          expect(JSON.stringify(start.env)).not.toContain('127.0.0.1:9');
        }
      }

      // A test's network goes to every call, and nothing else of it.
      const network = { httpsProxy: 'http://127.0.0.1:50002', caFile: '/k/test-google-certs/ca.pem' };
      const { client, starts } = recording(answer, network);
      await everyCall(client);
      for (const start of starts) {
        expect(start.env, start.args[0]).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:50002', RCLONE_CA_CERT: '/k/test-google-certs/ca.pem' });
        expect(Object.keys(start.env).sort()).toEqual(
          ['HTTPS_PROXY', 'PATH', 'RCLONE_CACHE_DIR', 'RCLONE_CA_CERT', 'RCLONE_CONFIG', 'TZ']
            .filter((key) => key === 'HTTPS_PROXY' || key.startsWith('RCLONE_') || process.env[key] !== undefined),
        );
        expect(start.args.join(' ')).not.toContain('127.0.0.1');
      }
    });
  });

  it('asks quickly when told to', async () => {
    const { client, starts } = recording((child) => end(child, 0, '{"total":1000,"used":400,"free":600}\n'));
    expect(await client.about(CONFIG, undefined, { quick: true })).toEqual({ totalBytes: 1000, usedBytes: 400, freeBytes: 600 });
    await client.about(CONFIG, undefined, { quick: false });
    await client.about(CONFIG, undefined, {});
    await client.about(CONFIG);
    expect(starts.map((start) => start.args)).toEqual([
      ['about', 'ziel:', '--json', '--low-level-retries=1'],
      ['about', 'ziel:', '--json'],
      ['about', 'ziel:', '--json'],
      ['about', 'ziel:', '--json'],
    ]);
  });
});

describe('configUpdate', () => {
  // What rclone 1.76.0 answered to the first and the last question (this task's runs against the stand-in).
  const FIRST = '{\n\t"State": "driveid_final",\n\t"Option": {\n\t\t"Name": "config_driveid",\n\t\t"FieldName": "",\n\t\t"Help": "Select drive you want to use",\n\t\t"Default": "p1",\n\t\t"Value": null,\n\t\t"Examples": [\n\t\t\t{\n\t\t\t\t"Value": "p1",\n\t\t\t\t"Help": "OneDrive (personal)"\n\t\t\t},\n\t\t\t{\n\t\t\t\t"Value": "lib2",\n\t\t\t\t"Help": "Dokumente (documentLibrary)"\n\t\t\t}\n\t\t],\n\t\t"Hide": 0,\n\t\t"Required": true,\n\t\t"IsPassword": false,\n\t\t"NoPrefix": false,\n\t\t"Advanced": false,\n\t\t"Exclusive": false,\n\t\t"Sensitive": false,\n\t\t"DefaultStr": "p1",\n\t\t"ValueStr": "p1",\n\t\t"Type": "string"\n\t},\n\t"Error": "",\n\t"Result": ""\n}\n';
  const LAST = '{\n\t"State": "",\n\t"Option": null,\n\t"Error": "",\n\t"Result": ""\n}\n';

  it('asks rclone its own question with the config file in the environment, never in an argument', async () => {
    const { client, starts } = recording((child, start) => end(child, 0, start.args.includes('choose_type_done') ? FIRST : LAST));
    expect(await client.configUpdate(CONFIG, 'choose_type_done', 'onedrive')).toEqual({
      state: 'driveid_final',
      option: { name: 'config_driveid', choices: [{ value: 'p1', help: 'OneDrive (personal)' }, { value: 'lib2', help: 'Dokumente (documentLibrary)' }] },
      error: '',
    });
    expect(await client.configUpdate(CONFIG, 'driveid_final_end', 'true')).toEqual({ state: '', option: null, error: '' });
    expect(starts[0]!.args).toEqual(['config', 'update', 'ziel', '--non-interactive', '--continue', '--state', 'choose_type_done', '--result', 'onedrive']);
    for (const start of starts) {
      expect(start.shell).toBe(false);
      expect(start.env).toMatchObject({ RCLONE_CONFIG: CONFIG, RCLONE_CACHE_DIR: '/config/cache/rclone' });
    }
  });

  it('throws for an answer it cannot read, and as any call for a failure', async () => {
    for (const answer of ['kein JSON', '[]', '{"State": 3}', '{"State": "x", "Option": {"Name": 1}, "Error": ""}']) {
      const { client } = recording((child) => end(child, 0, answer));
      await expect(client.configUpdate(CONFIG, 'choose_type_done', 'onedrive')).rejects.toMatchObject({ name: 'RcloneError', kind: 'other' });
    }
    const refused = recording((child) => end(child, 1, '', `${REFUSED.invalidGrant}\n`));
    await expect(refused.client.configUpdate(CONFIG, 'choose_type_done', 'onedrive')).rejects.toMatchObject({ name: 'RcloneError', kind: 'signin_expired' });
  });

  it('refuses state and result of a config question that could carry a secret', async () => {
    const { client, starts } = recording();
    const bad: [string, string][] = [
      ['choose_type_done', '{"access_token":"A"}'],
      ['choose_type_done', ACCESS],
      ['choose_type_done', REFRESH],
      ['choose_type_done', ''],
      ['choose_type_done', 'x'.repeat(201)],
      ['choose_type_done', 'one drive'],
      ['choose_type_done', 'a\nb'],
      ['', 'onedrive'],
      ['Choose', 'onedrive'],
      ['choose type', 'onedrive'],
      ['a'.repeat(41), 'onedrive'],
      ['--config', 'onedrive'],
    ];
    for (const [state, result] of bad) {
      let thrown: unknown = null;
      try {
        await client.configUpdate(CONFIG, state, result);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, `${state} ${result}`).toBeInstanceOf(TypeError);
      if (result.length > 3) expect((thrown as Error).message).not.toContain(result);
    }
    expect(starts).toEqual([]);
    // What findDrive sends passes: a drive id of a personal and of a business account.
    const good = recording((child) => end(child, 0, LAST));
    await good.client.configUpdate(CONFIG, 'driveid_final', 'b!t3Kx-9aZ_0Qw.1');
    await good.client.configUpdate(CONFIG, 'driveid_final', 'abc123');
    expect(good.starts).toHaveLength(2);
  });
});

describe('isHostKeyMismatch', () => {
  it.each([
    ['rclone', 'Failed to create file system for "ziel:": couldn\'t connect SSH: ssh: handshake failed: knownhosts: key mismatch', true],
    ['restic over rclone', 'rclone: 2026/12/01 02:00:00 CRITICAL: Failed to create file system: ssh: handshake failed: knownhosts: key mismatch\nFatal: unable to open repository', true],
    ['an unknown key', 'ssh: handshake failed: knownhosts: key is unknown', false],
    ['nothing', '', false],
  ] as const)('%s', (_name, detail, mismatch) => {
    expect(isHostKeyMismatch(detail)).toBe(mismatch);
  });
});

describe('about with a path (a NAS or PC: the space of its share)', () => {
  it('asks rclone for the space at ziel:<path>, and without a path at ziel: as before', async () => {
    const { client, starts } = recording((child) => end(child, 0, '{"total":4000,"used":2800,"free":1200}\n'));
    expect(await client.about(CONFIG, undefined, { path: 'Öffentliche Daten' })).toEqual({ totalBytes: 4000, usedBytes: 2800, freeBytes: 1200 });
    expect(starts[0]!.args).toEqual(['about', 'ziel:Öffentliche Daten', '--json']);
    await client.about(CONFIG, undefined, { path: 'backup', quick: true });
    expect(starts[1]!.args).toEqual(['about', 'ziel:backup', '--json', '--low-level-retries=1']);
    await client.about(CONFIG);
    expect(starts[2]!.args).toEqual(['about', 'ziel:', '--json']);
  });

  it('refuses a path that is no text before starting anything', async () => {
    const { client, starts } = recording();
    await expect(client.about(CONFIG, undefined, { path: 7 as unknown as string })).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });
});

describe('lsjson with quick (a NAS or PC: one login, never ten)', () => {
  it('adds --low-level-retries=1 only with quick', async () => {
    const { client, starts } = recording((child) => end(child, 0, '[]\n'));
    await client.lsjson(CONFIG, 'backup/unraid-backup', undefined, { quick: true });
    expect(starts[0]!.args).toEqual(['lsjson', 'ziel:backup/unraid-backup', '--low-level-retries=1']);
    await client.lsjson(CONFIG, 'backup/unraid-backup');
    expect(starts[1]!.args).toEqual(['lsjson', 'ziel:backup/unraid-backup']);
  });
});
