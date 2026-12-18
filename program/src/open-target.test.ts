import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RcloneClient, RcloneError, type RemoteEntry } from '../../server/src/rclone/client.ts';
import { googleDriveConfig } from '../../server/src/rclone/test-google.test-helper.ts';
import { ResticError, ResticRetryError, type ConfigReadOptions, type RepoAccess } from '../../server/src/restic/client.ts';
import { readOnlyRcloneOptions, ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { KNOWN_HOST_LINE_CHARS_MAX, KNOWN_HOSTS_LINES_MAX } from './caps.ts';
import { ProgramCore } from './core.ts';
import { ProgramEvents } from './events.ts';
import type { ProgramGoogleSignIns } from './gdrive-signin.ts';
import { fingerprintOf } from './host-keys.ts';
import type { ProgramSignIns } from './onedrive-signin.ts';
import { OpenError, openTarget, type OpenDeps } from './open-target.ts';
import { SessionDir } from './session-dir.ts';

/** P-b7: a real host key line. */
const LINE = '[u1.example]:23 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxj4EpgfnS+2b3C4/I6RCmu3udIuJYDfOJ6BnJDMODh';
/** An emergency key in its canonical form (13 groups of 4). */
const KEY = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ-0123-4567-89AB-CDEF-GHJK';
const REPO_ID = 'a'.repeat(64);
const OTHER_ID = 'b'.repeat(64);
const OPTIONS = ['rclone.program=rclone', 'rclone.args=serve restic --stdio --append-only', 'rclone.connections=2'];
const SUB_PASSWORD = 'unterkonto-geheim';
const OBSCURED = 'verschleiert-1';

let base: string;
let session: SessionDir;
/** A folder on this PC for the targets of kind folder. */
let folder: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-open-test-'));
  session = SessionDir.create(base, process.pid);
  folder = path.join(base, 'Ziel');
  fs.mkdirSync(folder);
});

afterEach(() => {
  session.removeSync();
  fs.rmSync(base, { recursive: true, force: true });
});

interface Seen {
  password: string;
  repo: RepoAccess;
}

/** restic: `answer` gets what the password file holds when repositoryId reads it. */
function fakeRestic(answer: (password: string) => string | Error) {
  const seen: Seen[] = [];
  return {
    seen,
    restic: {
      repositoryId: async (repo: RepoAccess) => {
        const password = fs.readFileSync(repo.passwordFile, 'utf8');
        seen.push({ password, repo });
        const result = answer(password);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
}

function fakeRclone(lsjson: () => Promise<{ name: string; isDir: boolean }[] | null> = async () => []) {
  const obscured: string[] = [];
  const listed: { config: string; remotePath: string }[] = [];
  return {
    obscured,
    listed,
    rclone: {
      obscure: async (secret: string) => {
        obscured.push(secret);
        return OBSCURED;
      },
      lsjson: async (config: string, remotePath: string) => {
        listed.push({ config, remotePath });
        return lsjson();
      },
    },
  };
}

function deps(over: Partial<OpenDeps> = {}): OpenDeps {
  return {
    restic: fakeRestic((password) => (password === 'backup-passwort' ? REPO_ID : new ResticError('cat config', 'wrong_password', 12, ''))).restic,
    rclone: fakeRclone().rclone,
    scanHostKeys: vi.fn(async () => `${LINE}\n`),
    session,
    rcloneOptions: OPTIONS,
    cacheDir: path.join(base, 'cache'),
    ...over,
  };
}

function sftpRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'sftp', name: null, host: 'u1.example', port: 23, user: 'u1', path: 'backup/ziel', password: SUB_PASSWORD,
    secret: 'backup-passwort', knownHosts: [LINE], repoId: null, ...over,
  };
}

function folderRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: 'folder', name: null, path: folder, secret: 'backup-passwort', repoId: null, ...over };
}

/** An SSH string: its length as four bytes, then the bytes. */
function sshString(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

/** A known_hosts line of type ssh-rsa that is exactly `chars` long (its key 1500 bytes, the host fills up). */
function rsaLine(chars: number): string {
  const blob = Buffer.concat([sshString(Buffer.from('ssh-rsa')), sshString(Buffer.from([1])), sshString(Buffer.alloc(1480, 7))]);
  const key = blob.toString('base64');
  return `${'h'.repeat(chars - key.length - ' ssh-rsa '.length)} ssh-rsa ${key}`;
}

/** What lies in the session folder besides the file pid. */
function targetsInSession(): string[] {
  return fs.readdirSync(session.path).filter((name) => name !== 'pid').sort();
}

async function refusal(promise: Promise<unknown>): Promise<OpenError> {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(OpenError);
  return error as OpenError;
}

describe('openTarget', () => {
  it('opens with the emergency key typed in lower case with spaces', async () => {
    const { restic, seen } = fakeRestic((password) => (password === KEY ? REPO_ID : new ResticError('cat config', 'wrong_password', 12, '')));
    const typed = KEY.toLowerCase().replaceAll('-', ' ');
    expect(typed).toHaveLength(64);
    expect(typed.replaceAll(' ', '')).toHaveLength(52);
    const opened = await openTarget(folderRequest({ secret: typed, repoId: REPO_ID }), deps({ restic }));
    expect(opened).toMatchObject({ name: 'Ziel', kind: 'local', repoId: REPO_ID, firstHostKeys: null });
    expect(opened.id).toMatch(/^[0-9a-f]{16}$/);
    expect(seen.map((s) => s.password)).toEqual([KEY]);
    expect(fs.readFileSync(opened.access.passwordFile, 'utf8')).toBe(KEY);
    expect(opened.access.passwordFile).toBe(path.join(session.path, opened.id, 'password'));
    expect(opened.localFolder).toBe(await fs.promises.realpath(folder));
    expect(opened.access.location).toBe(opened.localFolder);
  });

  it('tries the key first and the password second and keeps only the one that opens', async () => {
    // A backup password that reads as an emergency key as well: both are tried, the key first.
    const secret = KEY.toLowerCase();
    const { restic, seen } = fakeRestic((password) => (password === secret ? REPO_ID : new ResticError('cat config', 'wrong_password', 12, '')));
    const opened = await openTarget(folderRequest({ secret }), deps({ restic }));
    expect(seen.map((s) => s.password)).toEqual([KEY, secret]);
    expect(fs.readFileSync(opened.access.passwordFile, 'utf8')).toBe(secret);
    expect(fs.readdirSync(path.join(session.path, opened.id))).toEqual(['password']);

    // A password that is no key is tried once, in NFC.
    const nfd = 'Passwort mit A\u0308';
    const second = fakeRestic((password) => (password === nfd.normalize('NFC') ? REPO_ID : new ResticError('cat config', 'wrong_password', 12, '')));
    const again = await openTarget(folderRequest({ secret: nfd }), deps({ restic: second.restic }));
    expect(second.seen.map((s) => s.password)).toEqual(['Passwort mit \u00c4']);
    expect(fs.readFileSync(again.access.passwordFile, 'utf8')).toBe('Passwort mit \u00c4');

    // None opens: target_wrong_password, and nothing of the target stays.
    const none = fakeRestic(() => new ResticError('cat config', 'wrong_password', 12, ''));
    const error = await refusal(openTarget(folderRequest({ secret }), deps({ restic: none.restic })));
    expect(error.code).toBe('target_wrong_password');
    expect(none.seen.map((s) => s.password)).toEqual([KEY, secret]);
    expect(targetsInSession()).toEqual([again.id, opened.id].sort());
  });

  it('refuses another target than the emergency file names', async () => {
    const error = await refusal(openTarget(folderRequest({ repoId: OTHER_ID }), deps()));
    expect(error.code).toBe('program_other_target');
    expect(targetsInSession()).toEqual([]);
    const sftp = await refusal(openTarget(sftpRequest({ repoId: OTHER_ID }), deps()));
    expect(sftp.code).toBe('program_other_target');
    expect(targetsInSession()).toEqual([]);
    // The same id opens.
    const opened = await openTarget(folderRequest({ repoId: REPO_ID }), deps());
    expect(opened.repoId).toBe(REPO_ID);
  });

  it('refuses a folder without a backup as program_not_a_target', async () => {
    const missing = fakeRestic(() => new ResticError('cat config', 'repo_missing', 10, `Fatal: repository does not exist at ${folder}`));
    expect((await refusal(openTarget(folderRequest(), deps({ restic: missing.restic })))).code).toBe('program_not_a_target');
    const other = fakeRestic(() => new ResticError('cat config', 'other', 1, 'Fatal: unable to open config file'));
    // Fix-Runde 1, Punkt 3: a failure that says nothing about what lies in the folder is no "Dort liegt kein Backup."
    expect((await refusal(openTarget(folderRequest(), deps({ restic: other.restic })))).code).toBe('internal_error');
    // Over SFTP a missing target is the same, any other failure the connection.
    expect((await refusal(openTarget(sftpRequest(), deps({ restic: missing.restic })))).code).toBe('program_not_a_target');
    expect((await refusal(openTarget(sftpRequest(), deps({ restic: other.restic })))).code).toBe('remote_unreachable');
    // A folder that is not there, or a file.
    expect((await refusal(openTarget(folderRequest({ path: path.join(base, 'fehlt') }), deps()))).code).toBe('path_not_found');
    fs.writeFileSync(path.join(base, 'datei'), 'x');
    expect((await refusal(openTarget(folderRequest({ path: path.join(base, 'datei') }), deps()))).code).toBe('path_not_found');
    expect(targetsInSession()).toEqual([]);
  });

  it('answers program_not_a_target only when restic finds no backup there', async () => {
    const cases: [ResticError | Error, string, string][] = [
      // restic itself says there is no target at that place.
      [new ResticError('cat config', 'repo_missing', 10, 'Fatal: repository does not exist'), 'program_not_a_target', 'program_not_a_target'],
      // A limit stays a limit.
      [new ResticError('cat config', 'timed_out', null, '', 120_000), 'timed_out', 'timed_out'],
      [new ResticError('cat config', 'stalled', null, '', 120_000), 'timed_out', 'timed_out'],
      // Nothing said about the folder: restic missing, killed, an I/O error, anything else.
      [new ResticError('cat config', 'not_installed', null, 'spawn restic ENOENT'), 'internal_error', 'internal_error'],
      [new ResticError('cat config', 'killed', null, ''), 'internal_error', 'internal_error'],
      [new ResticError('cat config', 'other', 1, 'Fatal: read config: input/output error'), 'internal_error', 'remote_unreachable'],
      [new ResticError('cat config', 'cancelled', 130, ''), 'internal_error', 'internal_error'],
      [new TypeError('kaputt'), 'internal_error', 'internal_error'],
    ];
    for (const [thrown, inFolder, overSftp] of cases) {
      const { restic } = fakeRestic(() => thrown);
      expect((await refusal(openTarget(folderRequest(), deps({ restic })))).code, `folder ${thrown.message}`).toBe(inFolder);
      expect((await refusal(openTarget(sftpRequest(), deps({ restic })))).code, `sftp ${thrown.message}`).toBe(overSftp);
    }
    expect(targetsInSession()).toEqual([]);
  });

  it('passes a cancel of the caller on and answers no sentence for it', async () => {
    const reason = new Error('abgebrochen');
    // During the check of the folder (the signal is aborted before it begins).
    const early = new AbortController();
    early.abort(reason);
    await expect(openTarget(folderRequest(), deps(), early.signal)).rejects.toBe(reason);
    // A folder that is not there: the cancel still wins over path_not_found.
    await expect(openTarget(folderRequest({ path: path.join(base, 'fehlt') }), deps(), early.signal)).rejects.toBe(reason);
    // While restic reads the target.
    for (const request of [folderRequest(), sftpRequest()]) {
      const controller = new AbortController();
      const { restic } = fakeRestic(() => {
        controller.abort(reason);
        return new ResticError('cat config', 'cancelled', null, '');
      });
      await expect(openTarget(request, deps({ restic }), controller.signal)).rejects.toBe(reason);
    }
    // While ssh-keyscan reads the host key.
    const scanning = new AbortController();
    const scan = async (): Promise<string> => {
      scanning.abort(reason);
      throw new RcloneError('ssh-keyscan', 'cancelled', null, '');
    };
    await expect(openTarget(sftpRequest({ knownHosts: null }), deps({ scanHostKeys: scan }), scanning.signal)).rejects.toBe(reason);
    expect(targetsInSession()).toEqual([]);
  });

  it('refuses a user name that the config of rclone would misread', async () => {
    const scan = vi.fn(async () => `${LINE}\n`);
    for (const user of ['"""a"""', '"a', '`a', '```a```']) {
      const { rclone, obscured, listed } = fakeRclone();
      const { restic, seen } = fakeRestic(() => REPO_ID);
      for (const knownHosts of [[LINE], null]) {
        const error = await refusal(openTarget(sftpRequest({ user, knownHosts }), deps({ rclone, restic, scanHostKeys: scan })));
        expect(error.code, user).toBe('invalid_input');
        expect(error.field, user).toBe('user');
      }
      expect(obscured).toEqual([]);
      expect(listed).toEqual([]);
      expect(seen).toEqual([]);
    }
    expect(scan).not.toHaveBeenCalled();
    expect(targetsInSession()).toEqual([]);
    // A quotation mark or a backtick within the name is no beginning.
    const opened = await openTarget(sftpRequest({ user: 'u1"x`y' }), deps());
    expect(fs.readFileSync(path.join(session.path, opened.id, 'rclone.conf'), 'utf8')).toContain('\nuser = u1"x`y\n');
  });

  it('refuses an emergency file with too many or too long host key lines', async () => {
    expect(KNOWN_HOSTS_LINES_MAX).toBe(16);
    expect(KNOWN_HOST_LINE_CHARS_MAX).toBe(2048);
    const scan = vi.fn(async () => `${LINE}\n`);
    const { rclone, obscured } = fakeRclone();
    for (const knownHosts of [Array.from({ length: 17 }, () => LINE), [rsaLine(2049)], [LINE, rsaLine(2049)]]) {
      const error = await refusal(openTarget(sftpRequest({ knownHosts }), deps({ rclone, scanHostKeys: scan })));
      expect(error.code).toBe('invalid_input');
      expect(error.field).toBe('knownHosts');
    }
    expect(scan).not.toHaveBeenCalled();
    expect(obscured).toEqual([]);
    expect(targetsInSession()).toEqual([]);
    // At the bounds it opens.
    expect(rsaLine(2048)).toHaveLength(2048);
    const sixteen = await openTarget(sftpRequest({ knownHosts: Array.from({ length: 16 }, () => LINE) }), deps());
    expect(sixteen.repoId).toBe(REPO_ID);
    const long = await openTarget(sftpRequest({ knownHosts: [rsaLine(2048)] }), deps());
    expect(fs.readFileSync(path.join(session.path, long.id, 'known_hosts'), 'utf8')).toBe(`${rsaLine(2048)}\n`);
  });

  it('checks the host key against the emergency file and never scans then', async () => {
    const scan = vi.fn(async () => `${LINE}\n`);
    const { rclone, listed } = fakeRclone();
    const second = '[u1.example]:23 ssh-rsa AAAAB3NzaC1yc2EAAAABAQAAAAEH';
    const opened = await openTarget(sftpRequest({ knownHosts: [LINE, second] }), deps({ scanHostKeys: scan, rclone }));
    expect(scan).not.toHaveBeenCalled();
    expect(opened.firstHostKeys).toBeNull();
    const knownHosts = path.join(session.path, opened.id, 'known_hosts');
    expect(fs.readFileSync(knownHosts, 'utf8')).toBe(`${LINE}\n${second}\n`);
    const config = path.join(session.path, opened.id, 'rclone.conf');
    expect(fs.readFileSync(config, 'utf8')).toContain(`known_hosts_file = ${knownHosts}\n`);
    expect(listed).toEqual([{ config, remotePath: 'backup/ziel' }]);
    expect(opened).toMatchObject({ name: 'u1.example', kind: 'sftp', localFolder: null, repoId: REPO_ID });
    expect(opened.access).toEqual({
      location: 'rclone:ziel:backup/ziel',
      passwordFile: path.join(session.path, opened.id, 'password'),
      env: { RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(base, 'cache', 'rclone') },
      options: OPTIONS,
    });
    const box = await openTarget(sftpRequest({ kind: 'storagebox', name: 'Meine Box' }), deps());
    expect(box).toMatchObject({ kind: 'storagebox', name: 'Meine Box' });
  });

  it('scans and names the fingerprints when there is no emergency file', async () => {
    const other = '[u1.example]:23 ssh-rsa AAAAB3NzaC1yc2EAAAABAQAAAAEH';
    const scan = vi.fn(async (_host: string, _port: number, _signal: AbortSignal) => `${LINE}\n${other}\n`);
    const opened = await openTarget(sftpRequest({ knownHosts: null }), deps({ scanHostKeys: scan }));
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan.mock.calls[0]!.slice(0, 2)).toEqual(['u1.example', 23]);
    expect(scan.mock.calls[0]![2]).toBeInstanceOf(AbortSignal);
    expect(opened.firstHostKeys).toEqual([fingerprintOf(LINE), fingerprintOf(other)]);
    expect(opened.firstHostKeys![0]).toBe('SHA256:rEpRVTRZtwPCJfB9+IFnOdbwmg2eHynQq0Zhv11yMOw');
    expect(fs.readFileSync(path.join(session.path, opened.id, 'known_hosts'), 'utf8')).toBe(`${LINE}\n${other}\n`);
  });

  it('refuses without the file when ssh-keyscan is missing', async () => {
    const missing = vi.fn(async () => {
      throw new RcloneError('ssh-keyscan', 'not_installed', null, 'spawn ssh-keyscan ENOENT');
    });
    const error = await refusal(openTarget(sftpRequest({ knownHosts: null }), deps({ scanHostKeys: missing })));
    expect(error.code).toBe('program_no_keyscan');
    const silent = vi.fn(async () => {
      throw new RcloneError('ssh-keyscan', 'not_found', 1, 'connect to u1.example port 23: Connection refused');
    });
    expect((await refusal(openTarget(sftpRequest({ knownHosts: null }), deps({ scanHostKeys: silent })))).code).toBe('remote_unreachable');
    expect(targetsInSession()).toEqual([]);
  });

  it('maps a refused login, a changed key, no answer and a missing folder to their codes', async () => {
    const cases: [RcloneError | null, string][] = [
      [new RcloneError('rclone lsjson', 'auth_failed', 1, 'ssh: unable to authenticate'), 'target_auth_failed'],
      [new RcloneError('rclone lsjson', 'host_key_changed', 1, 'knownhosts: key mismatch'), 'target_host_key_changed'],
      [new RcloneError('rclone lsjson', 'timed_out', null, '', 120_000), 'timed_out'],
      [new RcloneError('rclone lsjson', 'other', 1, 'dial tcp: i/o timeout'), 'remote_unreachable'],
      [new RcloneError('rclone lsjson', 'cancelled', null, ''), 'remote_unreachable'],
      [null, 'path_not_found'],
    ];
    for (const [thrown, code] of cases) {
      const { rclone } = fakeRclone(async () => {
        if (thrown === null) return null;
        throw thrown;
      });
      const error = await refusal(openTarget(sftpRequest(), deps({ rclone })));
      expect(error.code, code).toBe(code);
    }
    // What restic says after rclone let it in.
    const restics: [ResticError, string][] = [
      [new ResticError('cat config', 'other', 1, 'ssh: handshake failed: knownhosts: key mismatch'), 'target_host_key_changed'],
      [new ResticError('cat config', 'timed_out', null, '', 180_000), 'timed_out'],
    ];
    for (const [thrown, code] of restics) {
      const { restic } = fakeRestic(() => thrown);
      expect((await refusal(openTarget(sftpRequest(), deps({ restic })))).code, code).toBe(code);
      expect((await refusal(openTarget(folderRequest(), deps({ restic })))).code, code).toBe(code);
    }
    expect(targetsInSession()).toEqual([]);
  });

  it('passes the password to rclone only over stdin', async () => {
    const starts: { args: string[]; env: Record<string, string>; stdin: string }[] = [];
    const spawnProcess = ((_binary: string, args: string[], opts: { env: Record<string, string> }) => {
      const stdin = new PassThrough();
      const start = { args, env: opts.env, stdin: '' };
      starts.push(start);
      stdin.on('data', (chunk: Buffer) => {
        start.stdin += chunk.toString('utf8');
      });
      const child = Object.assign(new EventEmitter(), { pid: 4242, stdin, stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
      stdin.on('finish', () => {
        child.stdout.end(args[0] === 'obscure' ? `${OBSCURED}\n` : '[]');
        child.stderr.end();
        setImmediate(() => child.emit('close', 0, null));
      });
      return child;
    }) as unknown as typeof spawn;
    const rclone = new RcloneClient({ binary: 'rclone', cacheDir: path.join(base, 'rc'), spawnProcess });
    const { restic, seen } = fakeRestic(() => REPO_ID);
    const opened = await openTarget(sftpRequest(), deps({ rclone, restic }));
    expect(starts.map((s) => s.args[0])).toEqual(['obscure', 'lsjson']);
    expect(starts[0]!.stdin).toBe(SUB_PASSWORD);
    for (const start of starts) {
      expect(start.args.join(' ')).not.toContain(SUB_PASSWORD);
      expect(Object.values(start.env).join(' ')).not.toContain(SUB_PASSWORD);
    }
    expect(starts[1]!.stdin).toBe('');
    const config = fs.readFileSync(path.join(session.path, opened.id, 'rclone.conf'), 'utf8');
    expect(config).toContain(`\npass = ${OBSCURED}\n`);
    expect(config).not.toContain(SUB_PASSWORD);
    expect(config.split('\n').filter((line) => line.startsWith('pass'))).toEqual([`pass = ${OBSCURED}`]);
    // Nor does restic get it, in its access or in any file of the target.
    expect(JSON.stringify(seen[0]!.repo)).not.toContain(SUB_PASSWORD);
    for (const name of fs.readdirSync(path.join(session.path, opened.id))) {
      expect(fs.readFileSync(path.join(session.path, opened.id, name), 'utf8')).not.toContain(SUB_PASSWORD);
    }
  });

  it('removes the files of a target that did not open', async () => {
    const { restic, seen } = fakeRestic(() => new ResticError('cat config', 'wrong_password', 12, ''));
    const error = await refusal(openTarget(sftpRequest({ knownHosts: null }), deps({ restic })));
    expect(error.code).toBe('target_wrong_password');
    // It had written all three.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.repo.passwordFile.startsWith(session.path + path.sep)).toBe(true);
    expect(fs.existsSync(path.dirname(seen[0]!.repo.passwordFile))).toBe(false);
    expect(targetsInSession()).toEqual([]);
    // A failure that is no refusal of the target goes the same way.
    const { rclone } = fakeRclone(async () => {
      throw new Error('unerwartet');
    });
    const unexpected = await refusal(openTarget(sftpRequest(), deps({ rclone })));
    expect(unexpected.code).toBe('remote_unreachable');
    const broken = { repositoryId: async () => Promise.reject(new TypeError('kaputt')) };
    expect((await refusal(openTarget(folderRequest(), deps({ restic: broken })))).code).toBe('internal_error');
    expect(targetsInSession()).toEqual([]);
  });

  it('keeps no rclone or restic text in an error', async () => {
    const texts: Error[] = [];
    const { rclone } = fakeRclone(async () => {
      throw new RcloneError('rclone lsjson', 'other', 1, 'host u1.example refused');
    });
    texts.push(await refusal(openTarget(sftpRequest(), deps({ rclone }))));
    texts.push(await refusal(openTarget(sftpRequest({ knownHosts: null }), deps({
      scanHostKeys: async () => {
        throw new RcloneError('ssh-keyscan', 'not_found', 1, 'connect to u1.example port 23: Connection refused');
      },
    }))));
    const { restic } = fakeRestic(() => new ResticError('cat config', 'other', 1, `Fatal: unable to open repository at u1.example ${folder}`));
    texts.push(await refusal(openTarget(sftpRequest(), deps({ restic }))));
    texts.push(await refusal(openTarget(folderRequest(), deps({ restic }))));
    texts.push(await refusal(openTarget(sftpRequest({ repoId: OTHER_ID }), deps())));
    for (const error of texts) {
      for (const secret of ['u1.example', 'refused', 'Fatal', folder, 'backup/ziel', SUB_PASSWORD, 'backup-passwort', base]) {
        expect(error.message).not.toContain(secret);
        expect(String(error.stack)).not.toContain(secret);
      }
      expect(error.cause).toBeUndefined();
    }
  });

  it('refuses a request of the wrong form and names the field', async () => {
    const scan = vi.fn(async () => `${LINE}\n`);
    const cases: [Record<string, unknown> | null, string | undefined][] = [
      [null, undefined],
      // A kind the program does not know (since S3 the program opens every kind of the app; s3 opens below).
      [{ ...sftpRequest(), kind: 'ftp' }, 'kind'],
      [{ ...sftpRequest(), kind: undefined }, 'kind'],
      [sftpRequest({ host: '-oProxyCommand=x' }), 'host'],
      [sftpRequest({ host: 'u1 example' }), 'host'],
      [sftpRequest({ port: 0 }), 'port'],
      [sftpRequest({ port: 22.5 }), 'port'],
      [sftpRequest({ port: '23' }), 'port'],
      [sftpRequest({ user: 'u 1' }), 'user'],
      [sftpRequest({ user: 'u'.repeat(65) }), 'user'],
      [sftpRequest({ path: '' }), 'path'],
      [sftpRequest({ path: 'a\nb' }), 'path'],
      [sftpRequest({ password: 'x'.repeat(1025) }), 'password'],
      [sftpRequest({ password: 'a\u0000b' }), 'password'],
      [sftpRequest({ secret: 'a\rb' }), 'secret'],
      [sftpRequest({ secret: 42 }), 'secret'],
      [sftpRequest({ knownHosts: [`# ${LINE}`] }), 'knownHosts'],
      [sftpRequest({ knownHosts: [] }), 'knownHosts'],
      [sftpRequest({ knownHosts: LINE }), 'knownHosts'],
      [sftpRequest({ repoId: 'A'.repeat(64) }), 'repoId'],
      [sftpRequest({ name: '' }), 'name'],
      [sftpRequest({ name: 'x'.repeat(101) }), 'name'],
      [sftpRequest({ name: 'a\u0007b' }), 'name'],
      [folderRequest({ path: 'relativ/ziel' }), 'path'],
    ];
    for (const [input, field] of cases) {
      const error = await refusal(openTarget(input, deps({ scanHostKeys: scan })));
      expect(error.code, JSON.stringify(input)).toBe('invalid_input');
      expect(error.field, JSON.stringify(input)).toBe(field);
    }
    expect(scan).not.toHaveBeenCalled();
    expect(targetsInSession()).toEqual([]);
    // The longest allowed values pass the form.
    const longest = await openTarget(sftpRequest({ password: 'x'.repeat(1024), name: 'n'.repeat(100), user: 'u'.repeat(64) }), deps());
    expect(longest.name).toBe('n'.repeat(100));
    // The case that was refused at kind before S3 now opens (as an S3 store, with the fields of one).
    const s3 = await openTarget({
      kind: 's3', name: null, endpoint: 's3.example.test', region: '', bucket: 'mein-speicher', bucketLookup: 'auto', path: 'unraid-backup',
      accessKeyId: 'UBTESTKENNUNG0000001', secretAccessKey: 'ub-test-s3-geheim-0123456789abcdefghijklmnop', secret: 'backup-passwort', repoId: null,
    }, deps());
    expect(s3.kind).toBe('s3');
  });

  it('names the target after the request, the host or the folder', async () => {
    expect((await openTarget(folderRequest({ name: 'Meine Bilder 2024' }), deps())).name).toBe('Meine Bilder 2024');
    expect((await openTarget(folderRequest(), deps())).name).toBe('Ziel');
    expect((await openTarget(sftpRequest(), deps())).name).toBe('u1.example');
    const root = path.parse(folder).root;
    const restic = fakeRestic(() => REPO_ID).restic;
    const opened = await openTarget(folderRequest({ path: root }), deps({ restic }));
    expect(opened.name).toBe(root);
  });
});

describe('openTarget, OneDrive (F1)', () => {
  const SIGN_IN_ID = '0123456789abcdef';
  /** A made-up access in the form of a real one. */
  const ACCESS = 'made-up/OneDrive.EXAMPLE-ACCESS';
  const CONF = `[ziel]\ntype = onedrive\ntoken = {"access_token":"${ACCESS}","token_type":"Bearer","refresh_token":"M.R3_BAY.-EXAMPLE",`
    + '"expiry":"2026-12-02T12:00:00Z"}\ndrive_id = abc123\ndrive_type = personal\ndisable_site_permission = true\nhard_delete = true\n';

  /** A finished sign-in of the program: its file under its own id in the session folder (onedrive-signin.ts writes it). */
  function finished() {
    const file = session.writeSecret(SIGN_IN_ID, 'rclone.conf', CONF);
    return {
      file,
      signIns: {
        configFileOf: (id: string) => {
          if (id !== SIGN_IN_ID || !fs.existsSync(file)) throw new OpenError('signin_not_found');
          return file;
        },
        stop: async () => {},
      },
    };
  }

  function oneDriveRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
    return { kind: 'onedrive', name: null, signInId: SIGN_IN_ID, path: 'Unraid-Backup', secret: 'backup-passwort', repoId: null, ...over };
  }

  it('opens OneDrive only with the read-only options', async () => {
    const { file, signIns } = finished();
    const { rclone, listed, obscured } = fakeRclone();
    const { restic, seen } = fakeRestic((password) => (password === 'backup-passwort' ? REPO_ID : new ResticError('cat config', 'wrong_password', 12, '')));
    // Whatever options the caller has: OneDrive is read through the program's own, append-only ones.
    const opened = await openTarget(oneDriveRequest({ name: 'Meine Bilder 2024' }), deps({ rclone, restic, signIns, rcloneOptions: ['rclone.args=serve restic --stdio'] }));
    expect(opened).toMatchObject({ name: 'Meine Bilder 2024', kind: 'onedrive', repoId: REPO_ID, localFolder: null, firstHostKeys: null });
    // The target has an id of its own and a copy of the sign-in's file in its own folder.
    expect(opened.id).toMatch(/^[0-9a-f]{16}$/);
    expect(opened.id).not.toBe(SIGN_IN_ID);
    const own = path.join(session.path, opened.id, 'rclone.conf');
    expect(own).not.toBe(file);
    expect(fs.readFileSync(own, 'utf8')).toBe(CONF);
    expect(opened.access).toEqual({
      location: 'rclone:ziel:Unraid-Backup',
      passwordFile: path.join(session.path, opened.id, 'password'),
      env: { RCLONE_CONFIG: own, RCLONE_CACHE_DIR: path.join(base, 'cache', 'rclone') },
      options: readOnlyRcloneOptions(),
    });
    expect(seen.map((s) => s.repo.options)).toEqual([readOnlyRcloneOptions()]);
    // rclone looks into the folder with the target's file, never with the sign-in's; nothing to obscure.
    expect(listed).toEqual([{ config: own, remotePath: 'Unraid-Backup' }]);
    expect(obscured).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe(CONF);
    // Without a name the target is called OneDrive.
    expect((await openTarget(oneDriveRequest(), deps({ signIns }))).name).toBe('OneDrive');
    // A folder that is not there.
    const missing = fakeRclone(async () => null);
    expect((await refusal(openTarget(oneDriveRequest(), deps({ rclone: missing.rclone, signIns })))).code).toBe('path_not_found');
    expect(fs.existsSync(file)).toBe(true);
  });

  it('never answers OneDrive with a sentence of a server, and names an expired sign-in', async () => {
    const { file, signIns } = finished();
    // rclone's look into the folder: decided by the kind of the client's error only, never by its text.
    const looks: [RcloneError | Error | null, string][] = [
      [new RcloneError('rclone lsjson', 'signin_expired', 1, 'couldn\'t fetch token: invalid_grant: maybe token expired?'), 'signin_not_found'],
      [new RcloneError('rclone lsjson', 'timed_out', null, '', 120_000), 'timed_out'],
      [new RcloneError('rclone lsjson', 'other', 1, 'dial tcp: lookup graph.microsoft.com: no such host'), 'target_unreachable'],
      [new RcloneError('rclone lsjson', 'auth_failed', 1, ''), 'target_unreachable'],
      [new RcloneError('rclone lsjson', 'host_key_changed', 1, ''), 'target_unreachable'],
      [new RcloneError('rclone lsjson', 'not_installed', null, ''), 'target_unreachable'],
      [new RcloneError('rclone lsjson', 'cancelled', null, ''), 'target_unreachable'],
      [new Error('unerwartet'), 'target_unreachable'],
      [null, 'path_not_found'],
    ];
    for (const [thrown, code] of looks) {
      const { rclone } = fakeRclone(async () => {
        if (thrown === null) return null;
        throw thrown;
      });
      expect((await refusal(openTarget(oneDriveRequest(), deps({ rclone, signIns })))).code, `lsjson ${thrown?.message}`).toBe(code);
    }
    // What restic says after rclone let it in: never the server's codes, also when its text reads like a host key.
    const restics: [ResticError | Error, string][] = [
      [new ResticError('cat config', 'other', 1, 'rclone: couldn\'t fetch token: invalid_grant: maybe token expired?'), 'target_unreachable'],
      [new ResticError('cat config', 'other', 1, 'ssh: handshake failed: knownhosts: key mismatch'), 'target_unreachable'],
      [new ResticError('cat config', 'timed_out', null, '', 240_000), 'timed_out'],
      [new ResticError('cat config', 'stalled', null, '', 240_000), 'timed_out'],
      [new ResticError('cat config', 'repo_missing', 10, ''), 'program_not_a_target'],
      [new ResticError('cat config', 'not_installed', null, ''), 'internal_error'],
      [new TypeError('kaputt'), 'internal_error'],
    ];
    for (const [thrown, code] of restics) {
      const { restic } = fakeRestic(() => thrown);
      expect((await refusal(openTarget(oneDriveRequest(), deps({ restic, signIns })))).code, `restic ${thrown.message}`).toBe(code);
    }
    // The sign-in survives every one of them.
    expect(targetsInSession()).toEqual([SIGN_IN_ID]);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('refuses OneDrive before the sign-in is finished', async () => {
    const { rclone, listed } = fakeRclone();
    const { restic, seen } = fakeRestic(() => REPO_ID);
    const unknown = { configFileOf: () => { throw new OpenError('signin_not_found'); }, stop: async () => {} };
    for (const signIns of [unknown, undefined]) {
      const error = await refusal(openTarget(oneDriveRequest(), deps({ rclone, restic, signIns })));
      expect(error.code).toBe('signin_not_found');
    }
    expect(listed).toEqual([]);
    expect(seen).toEqual([]);
    expect(targetsInSession()).toEqual([]);
    // The form of the request comes first.
    const { signIns } = finished();
    const cases: [Record<string, unknown>, string][] = [
      [oneDriveRequest({ signInId: 'ABCDEF0123456789' }), 'signInId'],
      [oneDriveRequest({ signInId: '../0123456789abc' }), 'signInId'],
      [oneDriveRequest({ signInId: null }), 'signInId'],
      [oneDriveRequest({ path: '' }), 'path'],
      [oneDriveRequest({ path: 'x'.repeat(1025) }), 'path'],
      [oneDriveRequest({ path: 'a\nb' }), 'path'],
      [oneDriveRequest({ secret: '' }), 'secret'],
      [oneDriveRequest({ repoId: 'x' }), 'repoId'],
      [oneDriveRequest({ name: '' }), 'name'],
    ];
    for (const [input, field] of cases) {
      const error = await refusal(openTarget(input, deps({ rclone, signIns })));
      expect([error.code, error.field], JSON.stringify(input)).toEqual(['invalid_input', field]);
    }
    expect(listed).toEqual([]);
    const longest = await openTarget(oneDriveRequest({ path: 'p'.repeat(1024) }), deps({ signIns }));
    expect(longest.access.location).toBe(`rclone:ziel:${'p'.repeat(1024)}`);
  });

  it('keeps the sign-in after a wrong password', async () => {
    const { file, signIns } = finished();
    const { restic, seen } = fakeRestic((password) => (password === 'backup-passwort' ? REPO_ID : new ResticError('cat config', 'wrong_password', 12, '')));
    const error = await refusal(openTarget(oneDriveRequest({ secret: 'falsch' }), deps({ restic, signIns })));
    expect(error.code).toBe('target_wrong_password');
    // The refused target's folder went, the sign-in's file did not.
    const refusedFolder = path.dirname(seen[0]!.repo.passwordFile);
    expect(path.basename(refusedFolder)).not.toBe(SIGN_IN_ID);
    expect(fs.existsSync(refusedFolder)).toBe(false);
    expect(fs.readFileSync(signIns.configFileOf(SIGN_IN_ID), 'utf8')).toBe(CONF);
    expect(targetsInSession()).toEqual([SIGN_IN_ID]);
    // Every other refusal leaves it as well.
    for (const thrown of [new ResticError('cat config', 'repo_missing', 10, ''), new ResticError('cat config', 'other', 1, '')]) {
      await refusal(openTarget(oneDriveRequest(), deps({ restic: fakeRestic(() => thrown).restic, signIns })));
      expect(fs.existsSync(file)).toBe(true);
    }
    await refusal(openTarget(oneDriveRequest({ repoId: OTHER_ID }), deps({ signIns })));
    expect(targetsInSession()).toEqual([SIGN_IN_ID]);
    // The right password opens with the same sign-in.
    const opened = await openTarget(oneDriveRequest(), deps({ restic, signIns }));
    expect(opened.repoId).toBe(REPO_ID);
    expect(targetsInSession()).toEqual([SIGN_IN_ID, opened.id].sort());
  });

  it('opens the same sign-in twice', async () => {
    const { file, signIns } = finished();
    const repositoryId = vi.fn(async () => REPO_ID);
    const { rclone } = fakeRclone();
    const core = new ProgramCore({
      restic: { repositoryId } as unknown as ReadOnlyRestic,
      rclone: rclone as unknown as RcloneClient,
      session,
      cacheDir: path.join(base, 'cache'),
      version: '1.2.3',
      log: () => {},
      events: new ProgramEvents(),
      signIns: signIns as unknown as ProgramSignIns,
    });
    const first = await core.open(oneDriveRequest());
    expect(first).toMatchObject({ kind: 'onedrive', name: 'OneDrive' });
    const second = await core.open(oneDriveRequest({ name: 'Meine Bilder 2024' }));
    // The second replaced the first (whose folder went), and both came from the one sign-in, which is still there.
    expect(second.targetId).not.toBe(first.targetId);
    expect(core.state().open).toEqual({ targetId: second.targetId, name: 'Meine Bilder 2024', kind: 'onedrive' });
    const own = core.opened()!.access.env!.RCLONE_CONFIG!;
    expect(own).toBe(path.join(session.path, second.targetId, 'rclone.conf'));
    expect(fs.readFileSync(own, 'utf8')).toBe(CONF);
    expect(fs.readFileSync(file, 'utf8')).toBe(CONF);
    expect(targetsInSession()).toEqual([SIGN_IN_ID, second.targetId].sort());
    // A third open after a wrong password still finds it.
    repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'wrong_password', 12, ''));
    await expect(core.open(oneDriveRequest({ secret: 'falsch' }))).rejects.toMatchObject({ code: 'target_wrong_password' });
    expect(core.state().open?.targetId).toBe(second.targetId);
    const third = await core.open(oneDriveRequest());
    expect(targetsInSession()).toEqual([SIGN_IN_ID, third.targetId].sort());
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe('openTarget, Google Drive', () => {
  const SIGN_IN_ID = 'fedcba9876543210';
  /** A sign-in's file as gdrive-signin.ts writes it: the client, its secret and an access. */
  const CONF = googleDriveConfig();
  const FOLDER = { name: 'Unraid-Backup', isDir: true };
  const DISABLED_API = 'googleapi: Error 403: Google Drive API has not been used in project 123456789012 before or it is disabled., accessNotConfigured';

  /** A finished sign-in of the program at Google: its file under its own id in the session folder. */
  function finished() {
    const file = session.writeSecret(SIGN_IN_ID, 'rclone.conf', CONF);
    return {
      file,
      googleSignIns: {
        configFileOf: (id: string) => {
          if (id !== SIGN_IN_ID || !fs.existsSync(file)) throw new OpenError('gdrive_signin_not_found');
          return file;
        },
        stop: async () => {},
      },
    };
  }

  function gdriveRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
    return { kind: 'gdrive', name: null, signInId: SIGN_IN_ID, path: 'Unraid-Backup', secret: 'backup-passwort', repoId: null, ...over };
  }

  type Answer = RemoteEntry[] | null | Error;

  /**
   * The program's own rclone: the root lists `root`, a folder lists `inside`. Every method the opening touches is written
   * down in `used`: a call that could write (mkdir, rcat, a config update) would show there.
   */
  function driveRclone(root: Answer = [FOLDER], inside: Answer = [{ name: 'config', isDir: false }]) {
    const used: string[] = [];
    const listed: { config: string; remotePath: string }[] = [];
    const own = {
      lsjson: async (config: string, remotePath: string) => {
        listed.push({ config, remotePath });
        const answer = remotePath === '' ? root : inside;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    };
    const rclone = new Proxy(own, {
      get(target, name, receiver) {
        used.push(String(name));
        return Reflect.get(target, name, receiver);
      },
    }) as unknown as OpenDeps['rclone'];
    return { rclone, used, listed };
  }

  it('opens Google Drive only with the read-only options', async () => {
    const { file, googleSignIns } = finished();
    // A file of the same name and another folder in the root count for nothing.
    const { rclone, used, listed } = driveRclone([{ name: 'Unraid-Backup', isDir: false }, FOLDER, { name: 'Andere', isDir: true }]);
    const { restic, seen } = fakeRestic((password) => (password === 'backup-passwort' ? REPO_ID : new ResticError('cat config', 'wrong_password', 12, '')));
    // Whatever options the caller has: Google Drive is read through the program's own, append-only ones.
    const opened = await openTarget(gdriveRequest(), deps({ rclone, restic, googleSignIns, rcloneOptions: ['rclone.args=serve restic --stdio'] }));
    expect(opened).toMatchObject({ name: 'Google Drive', kind: 'gdrive', repoId: REPO_ID, localFolder: null, firstHostKeys: null });
    // The target has an id of its own and a copy of the sign-in's file in its own folder.
    expect(opened.id).toMatch(/^[0-9a-f]{16}$/);
    expect(opened.id).not.toBe(SIGN_IN_ID);
    const own = path.join(session.path, opened.id, 'rclone.conf');
    expect(fs.readFileSync(own, 'utf8')).toBe(CONF);
    expect(opened.access).toEqual({
      location: 'rclone:ziel:Unraid-Backup',
      passwordFile: path.join(session.path, opened.id, 'password'),
      env: { RCLONE_CONFIG: own, RCLONE_CACHE_DIR: path.join(base, 'cache', 'rclone') },
      options: readOnlyRcloneOptions(),
    });
    // restic's rclone: the read-only options at every call. The program's own rclone: two looks, and nothing else; both
    // with the target's copy, never with the sign-in's file.
    expect(seen.map((s) => s.repo.options)).toEqual([readOnlyRcloneOptions()]);
    expect(used).toEqual(['lsjson', 'lsjson']);
    expect(listed).toEqual([{ config: own, remotePath: '' }, { config: own, remotePath: 'Unraid-Backup' }]);
    expect(fs.readFileSync(file, 'utf8')).toBe(CONF);

    // Its name, when the request gives one; the network of a test goes to restic's rclone (and only a test gives it).
    const network = { httpsProxy: 'http://127.0.0.1:9', caFile: path.join(base, 'ca.pem') };
    const named = await openTarget(gdriveRequest({ name: 'Meine Bilder 2024' }), deps({ rclone: driveRclone().rclone, googleSignIns, network }));
    expect(named.name).toBe('Meine Bilder 2024');
    expect(named.access.env).toEqual({
      RCLONE_CONFIG: path.join(session.path, named.id, 'rclone.conf'), RCLONE_CACHE_DIR: path.join(base, 'cache', 'rclone'),
      HTTPS_PROXY: network.httpsProxy, RCLONE_CA_CERT: network.caFile,
    });
    expect(named.access.options).toEqual(readOnlyRcloneOptions());

    // No folder of that name in the root, or rclone finds none at the path: path_not_found; the program makes none.
    for (const [root, inside] of [[[{ name: 'Andere', isDir: true }], []], [[], []], [null, []], [[FOLDER], null]] as const) {
      const missing = driveRclone(root as Answer, inside as Answer);
      const error = await refusal(openTarget(gdriveRequest(), deps({ rclone: missing.rclone, googleSignIns })));
      expect(error.code, JSON.stringify(root)).toBe('path_not_found');
      expect(missing.used.every((name) => name === 'lsjson')).toBe(true);
    }
    expect(fs.existsSync(file)).toBe(true);
  });

  it('refuses two folders of the same name in the program', async () => {
    const { file, googleSignIns } = finished();
    const { rclone, used, listed } = driveRclone([FOLDER, { name: 'Andere', isDir: true }, FOLDER]);
    const { restic, seen } = fakeRestic(() => REPO_ID);
    const error = await refusal(openTarget(gdriveRequest(), deps({ rclone, restic, googleSignIns })));
    expect(error.code).toBe('gdrive_folder_twice');
    // It looks into neither (rclone would take the first Google lists), restic is not asked, nothing is renamed or deleted.
    expect(used).toEqual(['lsjson']);
    expect(listed.map((call) => call.remotePath)).toEqual(['']);
    expect(seen).toEqual([]);
    expect(targetsInSession()).toEqual([SIGN_IN_ID]);
    expect(fs.readFileSync(file, 'utf8')).toBe(CONF);
  });

  it('answers gdrive_client_refused when Google refuses the client of the program', async () => {
    const { file, googleSignIns } = finished();
    // The look at the root: Google refused the client, or its Drive API is switched off.
    const refusals = [
      DISABLED_API,
      'couldn\'t fetch token: invalid_client: if you\'re using your own client id/secret, make sure they\'re properly set up following the docs',
      'couldn\'t fetch token: unauthorized_client: if you\'re using your own client id/secret, make sure they\'re properly set up following the docs',
      'couldn\'t fetch token: deleted_client: maybe token expired? - try refreshing with "rclone config reconnect ziel:"',
    ];
    for (const detail of refusals) {
      const { rclone } = driveRclone(new RcloneError('rclone lsjson', 'other', 1, detail));
      expect((await refusal(openTarget(gdriveRequest(), deps({ rclone, googleSignIns })))).code, detail).toBe('gdrive_client_refused');
    }
    // The three answers are never mixed up: a refused sign-in, a refused client, a limit, and everything else.
    const looks: [Answer, Answer, string][] = [
      [new RcloneError('rclone lsjson', 'signin_expired', 1, 'couldn\'t fetch token: invalid_grant: maybe token expired?'), [], 'gdrive_signin_not_found'],
      [new RcloneError('rclone lsjson', 'signin_expired', 1, 'googleapi: Error 401: Request had invalid authentication credentials.'), [], 'gdrive_signin_not_found'],
      [new RcloneError('rclone lsjson', 'timed_out', null, '', 120_000), [], 'timed_out'],
      [new RcloneError('rclone lsjson', 'other', 1, 'dial tcp: lookup www.googleapis.com: no such host'), [], 'target_unreachable'],
      [new RcloneError('rclone lsjson', 'auth_failed', 1, ''), [], 'target_unreachable'],
      [new RcloneError('rclone lsjson', 'host_key_changed', 1, ''), [], 'target_unreachable'],
      [new RcloneError('rclone lsjson', 'not_installed', null, ''), [], 'target_unreachable'],
      [new Error('unerwartet'), [], 'target_unreachable'],
      // The look into the folder: its text can carry the folder's name, so only the limit is read from it.
      [[FOLDER], new RcloneError('rclone lsjson', 'timed_out', null, '', 120_000), 'timed_out'],
      [[FOLDER], new RcloneError('rclone lsjson', 'other', 1, DISABLED_API), 'target_unreachable'],
      [[FOLDER], new RcloneError('rclone lsjson', 'signin_expired', 1, 'couldn\'t fetch token: invalid_grant: maybe token expired?'), 'target_unreachable'],
    ];
    for (const [root, inside, code] of looks) {
      const { rclone } = driveRclone(root, inside);
      const what = root instanceof Error ? `root ${root.message}` : `folder ${(inside as Error).message}`;
      expect((await refusal(openTarget(gdriveRequest(), deps({ rclone, googleSignIns })))).code, what).toBe(code);
    }
    // What restic says after rclone let it in: as for OneDrive, never the server's codes.
    const restics: [ResticError | Error, string][] = [
      [new ResticError('cat config', 'other', 1, `rclone: ${DISABLED_API}`), 'target_unreachable'],
      [new ResticError('cat config', 'other', 1, 'ssh: handshake failed: knownhosts: key mismatch'), 'target_unreachable'],
      [new ResticError('cat config', 'timed_out', null, '', 240_000), 'timed_out'],
      [new ResticError('cat config', 'stalled', null, '', 240_000), 'timed_out'],
      [new ResticError('cat config', 'repo_missing', 10, ''), 'program_not_a_target'],
      [new ResticError('cat config', 'not_installed', null, ''), 'internal_error'],
      [new TypeError('kaputt'), 'internal_error'],
    ];
    for (const [thrown, code] of restics) {
      const { restic } = fakeRestic(() => thrown);
      expect((await refusal(openTarget(gdriveRequest(), deps({ rclone: driveRclone().rclone, restic, googleSignIns })))).code, `restic ${thrown.message}`).toBe(code);
    }
    // The sign-in stays through every one of them: he tries again without a new code.
    expect(targetsInSession()).toEqual([SIGN_IN_ID]);
    expect(fs.readFileSync(googleSignIns.configFileOf(SIGN_IN_ID), 'utf8')).toBe(CONF);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps the Google sign-in after a wrong password', async () => {
    const { file, googleSignIns } = finished();
    const { restic, seen } = fakeRestic((password) => (password === 'backup-passwort' ? REPO_ID : new ResticError('cat config', 'wrong_password', 12, '')));
    const error = await refusal(openTarget(gdriveRequest({ secret: 'falsch' }), deps({ rclone: driveRclone().rclone, restic, googleSignIns })));
    expect(error.code).toBe('target_wrong_password');
    // The refused target's folder went, the sign-in's file did not.
    const refusedFolder = path.dirname(seen[0]!.repo.passwordFile);
    expect(path.basename(refusedFolder)).not.toBe(SIGN_IN_ID);
    expect(fs.existsSync(refusedFolder)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(CONF);
    expect(targetsInSession()).toEqual([SIGN_IN_ID]);
    // Another target than the emergency file names leaves it as well.
    await refusal(openTarget(gdriveRequest({ repoId: OTHER_ID }), deps({ rclone: driveRclone().rclone, googleSignIns })));
    expect(targetsInSession()).toEqual([SIGN_IN_ID]);
    // The right password opens with the same sign-in.
    const opened = await openTarget(gdriveRequest(), deps({ rclone: driveRclone().rclone, restic, googleSignIns }));
    expect(opened.repoId).toBe(REPO_ID);
    expect(targetsInSession()).toEqual([SIGN_IN_ID, opened.id].sort());
  });

  it('opens the same Google sign-in twice', async () => {
    const { file, googleSignIns } = finished();
    const repositoryId = vi.fn(async (_repo: RepoAccess) => REPO_ID);
    const core = new ProgramCore({
      restic: { repositoryId } as unknown as ReadOnlyRestic,
      rclone: driveRclone().rclone as unknown as RcloneClient,
      session,
      cacheDir: path.join(base, 'cache'),
      version: '1.2.3',
      log: () => {},
      events: new ProgramEvents(),
      googleSignIns: googleSignIns as unknown as ProgramGoogleSignIns,
    });
    const first = await core.open(gdriveRequest());
    expect(first).toMatchObject({ kind: 'gdrive', name: 'Google Drive', firstHostKeys: null });
    const second = await core.open(gdriveRequest({ name: 'Meine Bilder 2024' }));
    // The second replaced the first (whose folder went), and both came from the one sign-in, which is still there.
    expect(second.targetId).not.toBe(first.targetId);
    expect(core.state().open).toEqual({ targetId: second.targetId, name: 'Meine Bilder 2024', kind: 'gdrive' });
    const own = core.opened()!.access.env!.RCLONE_CONFIG!;
    expect(own).toBe(path.join(session.path, second.targetId, 'rclone.conf'));
    expect(fs.readFileSync(own, 'utf8')).toBe(CONF);
    expect(targetsInSession()).toEqual([SIGN_IN_ID, second.targetId].sort());
    // Through the core as well: restic with the read-only options only.
    expect(repositoryId.mock.calls.map(([repo]) => repo.options)).toEqual([readOnlyRcloneOptions(), readOnlyRcloneOptions()]);
    // A third open after a wrong password still finds it.
    repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'wrong_password', 12, ''));
    await expect(core.open(gdriveRequest({ secret: 'falsch' }))).rejects.toMatchObject({ code: 'target_wrong_password' });
    expect(core.state().open?.targetId).toBe(second.targetId);
    const third = await core.open(gdriveRequest());
    expect(targetsInSession()).toEqual([SIGN_IN_ID, third.targetId].sort());
    expect(fs.readFileSync(file, 'utf8')).toBe(CONF);
  });

  it('refuses Google Drive before the sign-in is finished, and a request of the wrong form', async () => {
    const { rclone, listed } = driveRclone();
    const { restic, seen } = fakeRestic(() => REPO_ID);
    const unknown = { configFileOf: () => { throw new OpenError('gdrive_signin_not_found'); }, stop: async () => {} };
    for (const googleSignIns of [unknown, undefined]) {
      expect((await refusal(openTarget(gdriveRequest(), deps({ rclone, restic, googleSignIns })))).code).toBe('gdrive_signin_not_found');
    }
    // A sign-in at Microsoft is no sign-in at Google.
    const microsoft = { configFileOf: () => path.join(base, 'onedrive.conf'), stop: async () => {} };
    expect((await refusal(openTarget(gdriveRequest(), deps({ rclone, restic, signIns: microsoft })))).code).toBe('gdrive_signin_not_found');
    expect(listed).toEqual([]);
    expect(seen).toEqual([]);
    expect(targetsInSession()).toEqual([]);

    const { googleSignIns } = finished();
    const cases: [Record<string, unknown>, string][] = [
      [gdriveRequest({ signInId: 'ABCDEF0123456789' }), 'signInId'],
      [gdriveRequest({ signInId: '../0123456789abc' }), 'signInId'],
      [gdriveRequest({ signInId: null }), 'signInId'],
      [gdriveRequest({ path: '' }), 'path'],
      [gdriveRequest({ path: 'p'.repeat(101) }), 'path'],
      [gdriveRequest({ path: 'a\nb' }), 'path'],
      [gdriveRequest({ path: 42 }), 'path'],
      [gdriveRequest({ secret: '' }), 'secret'],
      [gdriveRequest({ repoId: 'x' }), 'repoId'],
      [gdriveRequest({ name: '' }), 'name'],
    ];
    for (const [input, field] of cases) {
      const error = await refusal(openTarget(input, deps({ rclone, googleSignIns })));
      expect([error.code, error.field], JSON.stringify(input)).toEqual(['invalid_input', field]);
    }
    expect(listed).toEqual([]);
    const longest = await openTarget(gdriveRequest({ path: 'p'.repeat(100) }), deps({ rclone: driveRclone([{ name: 'p'.repeat(100), isDir: true }]).rclone, googleSignIns }));
    expect(longest.access.location).toBe(`rclone:ziel:${'p'.repeat(100)}`);
  });
});

describe('openTarget, S3', () => {
  const KEY_ID = 'UBTESTKENNUNG0000001';
  const KEY_SECRET = 'ub-test-s3-geheim-0123456789abcdefghijklmnop';
  /** The words of a key wherever they must not stand. */
  const KEY_WORDS = /UBTESTKENNUNG|ub-test-s3-geheim/;

  function s3Request(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      kind: 's3', name: null, endpoint: 's3.example.test:9000', region: 'eu-central-1', bucket: 'mein-speicher', bucketLookup: 'auto',
      path: 'unraid-backup', accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET, secret: 'backup-passwort', repoId: null, ...over,
    };
  }

  /** restic: what repositoryId gets, its options among it; `answer` as fakeRestic's. */
  function s3Restic(answer: (password: string, opts: ConfigReadOptions | undefined) => string | Error = (password) =>
    password === 'backup-passwort' ? REPO_ID : new ResticError('cat config', 'wrong_password', 12, '')) {
    const seen: { password: string; repo: RepoAccess; opts: ConfigReadOptions | undefined }[] = [];
    return {
      seen,
      restic: {
        repositoryId: async (repo: RepoAccess, _signal?: AbortSignal, opts?: ConfigReadOptions) => {
          const password = fs.readFileSync(repo.passwordFile, 'utf8');
          seen.push({ password, repo, opts });
          const result = answer(password, opts);
          if (result instanceof Error) throw result;
          return result;
        },
      },
    };
  }

  /** Everything the session folder holds, every file's text. */
  function sessionTexts(): string {
    const texts: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        texts.push(full);
        if (entry.isDirectory()) walk(full);
        else texts.push(fs.readFileSync(full, 'utf8'));
      }
    };
    walk(session.path);
    return texts.join('\n');
  }

  it('s3 opens s3:https://<endpoint>/<bucket>/<path> with AWS_* only in the environment', async () => {
    const { rclone, listed, obscured } = fakeRclone();
    const scan = vi.fn(async () => `${LINE}\n`);
    const { restic, seen } = s3Restic();
    const opened = await openTarget(s3Request({ name: 'Mein Speicher', repoId: REPO_ID }), deps({ restic, rclone, scanHostKeys: scan }));
    expect(opened).toMatchObject({ name: 'Mein Speicher', kind: 's3', repoId: REPO_ID, localFolder: null, firstHostKeys: null });
    expect(opened.access).toEqual({
      location: 's3:https://s3.example.test:9000/mein-speicher/unraid-backup',
      passwordFile: path.join(session.path, opened.id, 'password'),
      env: { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: KEY_SECRET, AWS_DEFAULT_REGION: 'eu-central-1' },
      options: [],
    });
    // restic gets just that; neither rclone nor ssh-keyscan is asked: the program does not ask rclone (S10).
    expect(seen.map((s) => s.repo)).toEqual([opened.access]);
    expect(listed).toEqual([]);
    expect(obscured).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
    // Only the password file of the target lies in the session folder.
    expect(fs.readdirSync(path.join(session.path, opened.id))).toEqual(['password']);
    // Hetzner's addressing: the bucket in the host name (an option of restic, no key in it); a folder in folders.
    const dns = await openTarget(s3Request({ endpoint: 'nbg1.your-objectstorage.com', region: 'nbg1', bucketLookup: 'dns', path: 'server/unraid' }), deps({ restic }));
    expect(dns.access.location).toBe('s3:https://nbg1.your-objectstorage.com/mein-speicher/server/unraid');
    expect(dns.access.options).toEqual(['s3.bucket-lookup=dns']);
    // Without a name: the bucket.
    expect(dns.name).toBe('mein-speicher');
    // http:// only for a test that asks for it (OpenDeps.s3Http).
    const http = await openTarget(s3Request(), deps({ restic, s3Http: true }));
    expect(http.access.location).toBe('s3:http://s3.example.test:9000/mein-speicher/unraid-backup');
    expect((await openTarget(s3Request(), deps({ restic, s3Http: false }))).access.location.startsWith('s3:https://')).toBe(true);
    // A wrong password and another target, as for every kind; nothing of either stays.
    const before = targetsInSession();
    expect((await refusal(openTarget(s3Request({ secret: 'falsch' }), deps({ restic })))).code).toBe('target_wrong_password');
    expect((await refusal(openTarget(s3Request({ repoId: OTHER_ID }), deps({ restic })))).code).toBe('program_other_target');
    expect(targetsInSession()).toEqual(before);
  });

  it('an empty region and the addressing come from s3Defaults; a hetzner address is dns', async () => {
    const { restic } = s3Restic();
    const cases: [Record<string, unknown>, string, string[]][] = [
      // [request, region, options]
      [{ endpoint: 'fsn1.your-objectstorage.com', region: '', bucketLookup: 'auto' }, 'fsn1', ['s3.bucket-lookup=dns']],
      // A Hetzner address is always dns, whatever the page sent; a region typed stays.
      [{ endpoint: 'HEL1.your-objectstorage.com', region: 'hel1', bucketLookup: 'auto' }, 'hel1', ['s3.bucket-lookup=dns']],
      [{ endpoint: 's3.eu-central-003.backblazeb2.com', region: '', bucketLookup: 'auto' }, 'eu-central-003', []],
      [{ endpoint: 's3.wasabisys.com', region: '', bucketLookup: 'auto' }, 'us-east-1', []],
      [{ endpoint: 's3.eu-central-2.wasabisys.com', region: '', bucketLookup: 'auto' }, 'eu-central-2', []],
      [{ endpoint: 's3.example.test:9000', region: '', bucketLookup: 'auto' }, 'us-east-1', []],
      [{ endpoint: 's3.example.test:9000', region: 'garage', bucketLookup: 'auto' }, 'garage', []],
      // The file's addressing stays as the file says it.
      [{ endpoint: 's3.example.test', region: '', bucketLookup: 'dns' }, 'us-east-1', ['s3.bucket-lookup=dns']],
    ];
    for (const [over, region, options] of cases) {
      const opened = await openTarget(s3Request(over), deps({ restic }));
      expect(opened.access.env?.AWS_DEFAULT_REGION, JSON.stringify(over)).toBe(region);
      expect(opened.access.options, JSON.stringify(over)).toEqual(options);
    }
  });

  it('a retry is ended at once and gives its s3 code', async () => {
    const lines: [string, string][] = [
      ['Stat(<config/>) returned error, retrying after 720.505ms: Stat: The specified bucket does not exist', 's3_bucket_missing'],
      ['Stat(<config/>) returned error, retrying after 552ms: Stat: The request signature we calculated does not match the signature you provided.', 's3_key_refused'],
      ['Stat(<config/>) returned error, retrying after 1.1s: Stat: The Access Key Id you provided does not exist in our records.', 's3_key_refused'],
      ['Stat(<config/>) returned error, retrying after 600ms: Stat: Get "https://s3.example.test:9000/": dial tcp 192.168.178.20:9000: connect: connection refused', 's3_unreachable'],
      ['Stat(<config/>) returned error, retrying after 600ms: Stat: Something the program does not know', 's3_refused'],
    ];
    for (const [line, code] of lines) {
      const asked: boolean[] = [];
      const { restic, seen } = s3Restic((_password, opts) => {
        // The program ends restic at the first retry, whatever its text (restic's client throws ResticRetryError then).
        const end = opts?.endAtRetry?.(line) === true;
        asked.push(end);
        return end ? new ResticRetryError(line) : REPO_ID;
      });
      const error = await refusal(openTarget(s3Request(), deps({ restic })));
      expect(error.code, line).toBe(code);
      expect(asked).toEqual([true]);
      // Only once: the line is no wrong password, the next candidate is not tried.
      expect(seen).toHaveLength(1);
      // The text goes nowhere.
      expect(error.message).not.toContain('Stat');
      expect(String(error.stack)).not.toMatch(/Stat|specified bucket|signature|dial tcp|192\.168/);
    }
    // The other kinds are read as before: no endAtRetry.
    const others = fakeRestic(() => REPO_ID);
    const plain = vi.fn(others.restic.repositoryId);
    await openTarget(folderRequest(), deps({ restic: { repositoryId: plain } }));
    expect(plain.mock.calls[0]).toHaveLength(2);
    expect(targetsInSession().length).toBe(1);
  });

  it('a final failure of restic without a retry gets its code from its text, and the text goes nowhere', async () => {
    const cases: [ResticError | Error, string][] = [
      // S10: with a region restic ends at once for a refused key: „Access Denied." is s3_refused.
      [new ResticError('cat config', 'other', 1, 'Fatal: unable to open config file: Stat: Access Denied.\nIs there a repository at the following location?\ns3:https://s3.example.test:9000/mein-speicher/unraid-backup'), 's3_refused'],
      [new ResticError('cat config', 'other', 1, 'Fatal: unable to open repository: InvalidAccessKeyId'), 's3_key_refused'],
      [new ResticError('cat config', 'other', 1, 'Fatal: dial tcp: lookup s3.example.test: no such host'), 's3_unreachable'],
      [new ResticError('cat config', 'other', 1, 'Fatal: NoSuchBucket'), 's3_bucket_missing'],
      // S10: a missing bucket ends with exit 10, as a folder without a target: the program says what it says there.
      [new ResticError('cat config', 'repo_missing', 10, 'Fatal: repository does not exist: unable to open config file: Stat: The specified key does not exist.'), 'program_not_a_target'],
      [new ResticError('cat config', 'timed_out', null, '', 180_000), 'timed_out'],
      [new ResticError('cat config', 'stalled', null, '', 180_000), 'timed_out'],
      [new ResticError('cat config', 'not_installed', null, 'spawn restic ENOENT'), 'internal_error'],
      [new ResticError('cat config', 'killed', null, ''), 'internal_error'],
      [new TypeError('kaputt'), 'internal_error'],
    ];
    const log = vi.spyOn(console, 'log');
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    for (const [thrown, code] of cases) {
      const { restic } = s3Restic(() => thrown);
      const refused = await refusal(openTarget(s3Request(), deps({ restic })));
      expect(refused.code, thrown.message).toBe(code);
      for (const text of ['Access Denied', 'Fatal', 's3.example.test', 'mein-speicher', 'InvalidAccessKeyId', 'specified key']) {
        expect(refused.message).not.toContain(text);
        expect(String(refused.stack)).not.toContain(text);
      }
      expect(refused.cause).toBeUndefined();
      expect(refused.message).not.toMatch(KEY_WORDS);
    }
    const printed = JSON.stringify([log.mock.calls, warn.mock.calls, error.mock.calls]);
    expect(printed).not.toContain('Access Denied');
    expect(printed).not.toMatch(KEY_WORDS);
    for (const spy of [log, warn, error]) spy.mockRestore();
    expect(targetsInSession()).toEqual([]);
  });

  it('the s3 fields are checked with the rules of the app, each refused at its field', async () => {
    const { restic, seen } = s3Restic();
    const cases: [Record<string, unknown>, string][] = [
      [s3Request({ endpoint: 'https://s3.example.test' }), 'endpoint'],
      [s3Request({ endpoint: 's3.example.test/pfad' }), 'endpoint'],
      [s3Request({ endpoint: '-s3.example.test' }), 'endpoint'],
      [s3Request({ endpoint: 's3.example.test:0' }), 'endpoint'],
      [s3Request({ endpoint: 's3.example.test:65536' }), 'endpoint'],
      [s3Request({ endpoint: ' s3.example.test' }), 'endpoint'],
      [s3Request({ endpoint: '' }), 'endpoint'],
      [s3Request({ endpoint: 42 }), 'endpoint'],
      [s3Request({ region: 'EU-CENTRAL-1' }), 'region'],
      [s3Request({ region: 'eu central' }), 'region'],
      [s3Request({ region: 'a'.repeat(41) }), 'region'],
      [s3Request({ region: null }), 'region'],
      [s3Request({ bucketLookup: 'path' }), 'bucketLookup'],
      [s3Request({ bucketLookup: undefined }), 'bucketLookup'],
      [s3Request({ bucket: 'ab' }), 'bucket'],
      [s3Request({ bucket: 'back_up' }), 'bucket'],
      [s3Request({ bucket: '-backup' }), 'bucket'],
      [s3Request({ bucket: 'a'.repeat(64) }), 'bucket'],
      // The bucket in the host name: lower case only (as at Hetzner in the app), also for an address of Hetzner.
      [s3Request({ bucket: 'Backup', bucketLookup: 'dns' }), 'bucket'],
      [s3Request({ bucket: 'Backup', endpoint: 'fsn1.your-objectstorage.com' }), 'bucket'],
      [s3Request({ path: '' }), 'path'],
      [s3Request({ path: 'a/../b' }), 'path'],
      [s3Request({ path: 'a//b' }), 'path'],
      [s3Request({ path: 'a\\b' }), 'path'],
      [s3Request({ path: 'a\nb' }), 'path'],
      [s3Request({ path: 'p'.repeat(1025) }), 'path'],
      // As the app (review M2): restic reads the location as a URL, so # ? % would name another folder.
      [s3Request({ path: 'backup#2' }), 'path'],
      [s3Request({ path: 'a?b' }), 'path'],
      [s3Request({ path: 'a%41' }), 'path'],
      [s3Request({ path: 'a%zz' }), 'path'],
      // The key as the app takes it: visible ASCII without a space, not beginning with " ' `; never trimmed.
      [s3Request({ accessKeyId: '' }), 'accessKeyId'],
      [s3Request({ accessKeyId: `${KEY_ID} ` }), 'accessKeyId'],
      [s3Request({ accessKeyId: '"UBTEST' }), 'accessKeyId'],
      [s3Request({ accessKeyId: 'k'.repeat(129) }), 'accessKeyId'],
      [s3Request({ accessKeyId: 42 }), 'accessKeyId'],
      [s3Request({ secretAccessKey: ' ub-test' }), 'secretAccessKey'],
      [s3Request({ secretAccessKey: '`ub-test' }), 'secretAccessKey'],
      [s3Request({ secretAccessKey: "'ub-test" }), 'secretAccessKey'],
      [s3Request({ secretAccessKey: 'geheim-ä' }), 'secretAccessKey'],
      [s3Request({ secretAccessKey: 's'.repeat(257) }), 'secretAccessKey'],
      [s3Request({ secret: '' }), 'secret'],
      [s3Request({ repoId: 'x' }), 'repoId'],
      [s3Request({ name: '' }), 'name'],
    ];
    for (const [input, field] of cases) {
      const error = await refusal(openTarget(input, deps({ restic })));
      expect([error.code, error.field], JSON.stringify(input)).toEqual(['invalid_input', field]);
      // A refusal names the field, never the value.
      expect(error.message).not.toMatch(KEY_WORDS);
    }
    expect(seen).toEqual([]);
    expect(targetsInSession()).toEqual([]);
    // At the bounds it opens: an IPv4 with a port, a bucket of 3 and of 63, keys of 128 and 256, a folder of 1024.
    const longest = await openTarget(s3Request({
      endpoint: '127.0.0.1:65535', bucket: 'a'.repeat(63), accessKeyId: 'k'.repeat(128), secretAccessKey: 's'.repeat(256), path: 'p'.repeat(1024),
    }), deps({ restic }));
    expect(longest.access.location).toBe(`s3:https://127.0.0.1:65535/${'a'.repeat(63)}/${'p'.repeat(1024)}`);
    expect((await openTarget(s3Request({ bucket: 'abc', region: '' }), deps({ restic }))).kind).toBe('s3');
    // One slash at either end of the folder falls away, as in the app.
    expect((await openTarget(s3Request({ path: '/server/unraid/' }), deps({ restic }))).access.location).toBe('s3:https://s3.example.test:9000/mein-speicher/server/unraid');
    expect((await openTarget(s3Request({ path: 'a/b-c_d.e' }), deps({ restic }))).access.location).toBe('s3:https://s3.example.test:9000/mein-speicher/a/b-c_d.e');
  });

  it('an S3 key is in no file of the session and in no argument', async () => {
    // The real client behind the program's facade, with a made-up restic: what it is started with is written down.
    const starts: { args: string[]; env: Record<string, string> }[] = [];
    const answers: (() => { stdout: string; stderr: string; code: number })[] = [];
    const spawnProcess = ((_binary: string, args: string[], opts: { env: Record<string, string> }) => {
      starts.push({ args, env: opts.env });
      const child = Object.assign(new EventEmitter(), { pid: 4243, stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
      const answer = (answers.shift() ?? (() => ({ stdout: JSON.stringify({ version: 2, id: REPO_ID }), stderr: '', code: 0 })))();
      setImmediate(() => {
        child.stdout.end(answer.stdout);
        child.stderr.end(answer.stderr);
        setImmediate(() => child.emit('close', answer.code, null));
      });
      return child;
    }) as unknown as typeof spawn;
    const logged: string[] = [];
    const restic = new ReadOnlyRestic({ binary: 'restic', cacheDir: path.join(base, 'restic-cache'), spawnProcess, log: (line) => logged.push(line) });

    const opened = await openTarget(s3Request(), deps({ restic }));
    expect(opened.repoId).toBe(REPO_ID);
    // Refusals too: a refused key, a missing bucket.
    answers.push(() => ({ stdout: '', stderr: 'Fatal: unable to open config file: Stat: Access Denied.', code: 1 }));
    expect((await refusal(openTarget(s3Request(), deps({ restic })))).code).toBe('s3_refused');
    answers.push(() => ({ stdout: '', stderr: 'Fatal: repository does not exist: unable to open config file', code: 10 }));
    expect((await refusal(openTarget(s3Request(), deps({ restic })))).code).toBe('program_not_a_target');

    expect(starts.length).toBe(3);
    for (const start of starts) {
      // In no argument of restic; only in its environment, as AWS_*.
      expect(start.args.join(' ')).not.toMatch(KEY_WORDS);
      expect(start.args).toContain('--repo=s3:https://s3.example.test:9000/mein-speicher/unraid-backup');
      expect(start.env.AWS_ACCESS_KEY_ID).toBe(KEY_ID);
      expect(start.env.AWS_SECRET_ACCESS_KEY).toBe(KEY_SECRET);
      expect(start.env.AWS_DEFAULT_REGION).toBe('eu-central-1');
      for (const [name, value] of Object.entries(start.env)) {
        if (!name.startsWith('AWS_')) expect(`${name}=${value}`).not.toMatch(KEY_WORDS);
      }
      expect(start.env.RCLONE_CONFIG).toBeUndefined();
    }
    // In no file of the session folder, under no name; in no log line of restic's client.
    expect(sessionTexts()).not.toMatch(KEY_WORDS);
    expect(logged.join('\n')).not.toMatch(KEY_WORDS);
    // Only in the memory of the program: the opened target's access.
    expect(opened.access.env).toMatchObject({ AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: KEY_SECRET });
    expect(fs.readdirSync(path.join(session.path, opened.id))).toEqual(['password']);
    expect(fs.readFileSync(opened.access.passwordFile, 'utf8')).toBe('backup-passwort');
  });
});

describe.skipIf(process.platform === 'win32')('a folder given as // (auf Windows ist // ein Netzpfad)', () => {
  it('takes a path that begins with // as a NAS', async () => {
    const opened = await openTarget(folderRequest({ path: `/${folder}` }), deps());
    expect(opened.kind).toBe('nas');
    expect(opened.localFolder).toBe(await fs.promises.realpath(folder));
  });
});
