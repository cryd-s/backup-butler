import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RcloneClient } from '../../server/src/rclone/client.ts';
import { scanHostKeys } from '../../server/src/rclone/keyscan.ts';
import { testRcloneBinary } from '../../server/src/rclone/test-binary.ts';
import { serveSftpForTest, type ServedSftp } from '../../server/src/rclone/test-serve-sftp.ts';
import { ReadOnlyRestic, readOnlyRcloneOptions } from '../../server/src/restic/read-only.ts';
import { runResticForTest, testResticBinary } from '../../server/src/restic/test-binary.ts';
import { openTarget, type OpenDeps } from './open-target.ts';
import { sshKeyscanOf } from './places.ts';
import { SessionDir } from './session-dir.ts';

// On every system, Windows too (R-SFTP): a real SFTP server from `rclone serve sftp` on this PC, a target `ziel` in it
// with one state, and openTarget with the real rclone, the real restic and the real ssh-keyscan.

const PASSWORD = 'backup-passwort-1';
/** An emergency key in its canonical form; the target gets it as a second password. */
const KEY = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ-0123-4567-89AB-CDEF-GHJK';
/** P-b7: a host key that the server of the test does not have. */
const STRANGE_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxj4EpgfnS+2b3C4/I6RCmu3udIuJYDfOJ6BnJDMODh';

let rcloneBinary: string;
let resticBinary: string;
let formerPath: string | undefined;
let root: string;
let served: ServedSftp;
let repoId: string;
let base: string;
let session: SessionDir;

beforeAll(async () => {
  rcloneBinary = testRcloneBinary();
  resticBinary = testResticBinary();
  // restic starts `rclone` by name (rclone.program=rclone): the folder of the rclone of the tests goes first on PATH,
  // for as long as these tests run.
  formerPath = process.env.PATH;
  if (path.isAbsolute(rcloneBinary)) process.env.PATH = `${path.dirname(rcloneBinary)}${path.delimiter}${formerPath ?? ''}`;

  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-open-sftp-'));
  const source = path.join(root, 'quelle', 'Dokumente');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'Miete.txt'), 'miete\n');
  const passwordFile = path.join(root, 'pw');
  fs.writeFileSync(passwordFile, PASSWORD);
  const keyFile = path.join(root, 'key');
  fs.writeFileSync(keyFile, KEY);
  const target = path.join(root, 'served', 'ziel');
  const env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(root, 'cache') };
  for (const args of [
    ['init', '--json', `--repo=${target}`],
    ['key', 'add', '--json', `--repo=${target}`, `--new-password-file=${keyFile}`],
    ['backup', '--json', `--repo=${target}`, '--tag=kind-folder,item-p1', '--host=test', '--', source],
  ]) {
    const result = runResticForTest(resticBinary, args, env);
    expect(result.status, result.stderr).toBe(0);
  }
  const config = runResticForTest(resticBinary, ['cat', 'config', '--json', '--no-lock', `--repo=${target}`], env);
  repoId = (JSON.parse(config.stdout) as { id: string }).id;
  served = await serveSftpForTest(path.join(root, 'served'), rcloneBinary);
}, 60_000);

afterAll(async () => {
  await served?.close();
  process.env.PATH = formerPath;
  if (root !== undefined) fs.rmSync(root, { recursive: true, force: true });
}, 60_000);

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-open-sftp-session-'));
  session = SessionDir.create(base, process.pid);
});

afterEach(() => {
  session.removeSync();
  fs.rmSync(base, { recursive: true, force: true });
});

function deps(): OpenDeps {
  return {
    // As the program does it (core.ts): restic through the read-only facade, rclone with the program's options.
    restic: new ReadOnlyRestic({ binary: resticBinary, cacheDir: path.join(base, 'cache', 'restic') }),
    rclone: new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(base, 'cache', 'rclone-own') }),
    // The ssh-keyscan the program starts: on Windows by its absolute path in System32\OpenSSH.
    scanHostKeys: (host, port, signal) => scanHostKeys(sshKeyscanOf(process.env, process.platform), host, port, signal),
    session,
    rcloneOptions: readOnlyRcloneOptions(),
    cacheDir: path.join(base, 'cache'),
  };
}

function request(over: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: 'sftp', name: null, host: served.host, port: served.port, user: served.user, path: 'ziel', password: served.password,
    secret: PASSWORD, knownHosts: [served.knownHostsLine], repoId: null, ...over,
  };
}

describe('openTarget against an SFTP server on this PC', () => {
  it('opens an SFTP target served on this PC with the password', async () => {
    const opened = await openTarget(request({}), deps());
    expect(opened).toMatchObject({ kind: 'sftp', name: '127.0.0.1', repoId, firstHostKeys: null, localFolder: null });
    expect(opened.access.location).toBe('rclone:ziel:ziel');
    expect(fs.readFileSync(opened.access.passwordFile, 'utf8')).toBe(PASSWORD);
  }, 60_000);

  it('opens an SFTP target served on this PC with the emergency file', async () => {
    const typed = KEY.toLowerCase().replaceAll('-', ' ');
    const opened = await openTarget(request({ kind: 'storagebox', name: 'Meine Box', secret: typed, repoId }), deps());
    expect(opened).toMatchObject({ kind: 'storagebox', name: 'Meine Box', repoId, firstHostKeys: null });
    expect(fs.readFileSync(opened.access.passwordFile, 'utf8')).toBe(KEY);
  }, 60_000);

  it('opens an SFTP target served on this PC without it, showing the fingerprint', async () => {
    const opened = await openTarget(request({ knownHosts: null }), deps());
    expect(opened.repoId).toBe(repoId);
    expect(opened.firstHostKeys).toEqual([served.fingerprint]);
  }, 60_000);

  it('refuses a wrong host key in the emergency file as target_host_key_changed', async () => {
    const line = `[${served.host}]:${served.port} ${STRANGE_KEY}`;
    await expect(openTarget(request({ knownHosts: [line], repoId }), deps())).rejects.toMatchObject({ code: 'target_host_key_changed' });
    expect(fs.readdirSync(session.path)).toEqual(['pid']);
  }, 60_000);
});
