import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { get, makeApp, post, signedIn, type TestApp } from '../../http/test-helpers.ts';
import { RcloneClient, RcloneError } from '../../rclone/client.ts';
import { parseConfig } from '../../rclone/config.ts';
import { testRcloneBinary } from '../../rclone/test-binary.ts';
import { ResticClient } from '../../restic/client.ts';

// Review Focus 4 of the plan: a password of a NAS with spaces, quotes, #, =, a backslash and umlauts is obscured by the
// real rclone (over stdin) and stands in no file, no answer, no log line and not in the database, but obscured in the
// target's rclone.conf; and no text of rclone reaches the log, an answer or the database. The app runs through its
// routes; only the calls to the device (lsjson, mkdir, about) and restic are stand-ins, `rclone obscure` is real.

/** Long and invented, with every kind of character the plan names, and a space at either end. */
const PASSWORD = ' Ein "langes" erfundenes Pass#wort = \\ mit Ümläuten äöüß und \'Zitat\' 2026 ';
/** Pieces of it that no file but the obscured line may hold either. */
const PIECES = ['erfundenes Pass#wort', 'Ümläuten äöüß', '\'Zitat\'', '"langes"'];
const HOST = 'nas.heimnetz.test';
const USER = 'sicherungs-konto';
const REPO_ID = 'e'.repeat(64);
const BODY = { kind: 'nas', name: 'NAS', host: HOST, share: 'Backups', user: USER, password: PASSWORD, path: 'unraid-backup' };
/** rclone's text quotes the device, the share and the user (and here, to be sure, the password too). */
const quoting = (text: string): string => `CRITICAL: Failed to create file system for "ziel:Backups/unraid-backup" smb://${USER}@${HOST} ${PASSWORD}: ${text}`;

let binary: string;
let t: TestApp | undefined;
let app: FastifyInstance;
let cookie: string;

beforeAll(() => {
  binary = testRcloneBinary();
}, 60_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await t?.close();
  t = undefined;
});

/** The app with a backup password, the real `rclone obscure` and stand-ins for the device and restic. */
async function open(): Promise<TestApp> {
  t = makeApp();
  app = t.app;
  cookie = await signedIn(app);
  t.secrets.emergencyKey();
  t.secrets.setBackupPassword('mein-backup-passwort');
  const real = new RcloneClient({ binary, cacheDir: path.join(t.configDir, 'cache', 'rclone') });
  const obscure = RcloneClient.prototype.obscure;
  vi.spyOn(RcloneClient.prototype, 'obscure').mockImplementation((secret, signal) => obscure.call(real, secret, signal));
  vi.spyOn(RcloneClient.prototype, 'lsjson').mockResolvedValue(null);
  vi.spyOn(RcloneClient.prototype, 'mkdir').mockResolvedValue(undefined);
  vi.spyOn(RcloneClient.prototype, 'about').mockResolvedValue({ totalBytes: 4_000_000_000_000, usedBytes: 2_800_000_000_000, freeBytes: 1_200_000_000_000 });
  vi.spyOn(ResticClient.prototype, 'init').mockResolvedValue(REPO_ID);
  vi.spyOn(ResticClient.prototype, 'addKey').mockResolvedValue(undefined);
  vi.spyOn(ResticClient.prototype, 'repositoryId').mockResolvedValue(REPO_ID);
  return t;
}

/** Every file under the app's folder, but `except`, with its bytes. */
function filesOf(dir: string, except: string | null = null): { file: string; bytes: Buffer }[] {
  const found: { file: string; bytes: Buffer }[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (except !== null && path.resolve(file) === path.resolve(except)) continue;
    found.push({ file, bytes: fs.readFileSync(file) });
  }
  return found;
}

function expectNowhere(texts: string[], files: { file: string; bytes: Buffer }[], secrets: string[]): void {
  for (const secret of secrets) {
    for (const text of texts) expect(text).not.toContain(secret);
    const bytes = Buffer.from(secret, 'utf8');
    for (const { file, bytes: content } of files) expect(content.includes(bytes), `${file} holds ${JSON.stringify(secret)}`).toBe(false);
  }
}

describe('the password of a NAS', { timeout: 30_000 }, () => {
  it('stands only obscured in the five lines of the target\'s file, reveals as typed, and nowhere else', async () => {
    const t = await open();
    const added = await post(app, '/api/targets', BODY, cookie);
    expect(added.statusCode, added.body).toBe(201);
    const id = (added.json() as { id: string }).id;

    const conf = path.join(t.configDir, 'secrets', 'targets', id, 'rclone.conf');
    const text = fs.readFileSync(conf, 'utf8');
    const lines = text.split('\n');
    expect(lines).toHaveLength(7);
    expect(lines.slice(0, 5)).toEqual(['[ziel]', 'type = smb', `host = ${HOST}`, `user = ${USER}`, expect.stringMatching(/^pass = [A-Za-z0-9_-]+$/)]);
    expect(lines.slice(5)).toEqual(['port = 445', '']);
    const obscured = parseConfig(text).ziel!.pass!;
    // rclone takes back exactly what was typed, spaces at either end included. `--` because the obscured text begins
    // with a `-` in about one of 64 cases, and rclone would read it as a flag then.
    const revealed = spawnSync(binary, ['reveal', '--', obscured], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
    expect(revealed.status, revealed.stderr).toBe(0);
    expect(revealed.stdout.replace(/\r?\n$/, '')).toBe(PASSWORD);
    expectNowhere([text], [], [PASSWORD, ...PIECES]);
    if (process.platform !== 'win32') expect(fs.statSync(conf).mode & 0o777).toBe(0o600);

    // The answers of the list, of a test, of the page of the emergency key with the emergency file.
    const answers = [
      added.body,
      (await get(app, '/api/targets', cookie)).body,
      (await post(app, '/api/targets/test', BODY, cookie)).body,
      (await post(app, '/api/secrets/emergency-key', { password: 'langes-passwort-1' }, cookie)).body,
    ];
    expect(answers[3]).toContain('"share":"Backups"');
    expectNowhere([...answers, ...t.lines], filesOf(t.configDir, conf), [PASSWORD, ...PIECES]);
  });

  it.each([
    ['The attempted logon is invalid. This is either due to a bad username or authentication information.', 'nas_logon_refused'],
    ['{Network Name Not Found} The specified share name cannot be found on the remote server.', 'nas_share_missing'],
    ['dial tcp 192.168.178.20:445: connect: connection refused', 'nas_unreachable'],
    ['ganz etwas Neues', 'nas_unreachable'],
  ] as const)('and no text of rclone reaches an answer, the log or the database: %j gives %s', async (said, code) => {
    const t = await open();
    vi.spyOn(RcloneClient.prototype, 'lsjson').mockRejectedValue(new RcloneError('rclone lsjson', 'other', 1, quoting(said)));
    const tested = await post(app, '/api/targets/test', BODY, cookie);
    const added = await post(app, '/api/targets', BODY, cookie);
    expect(tested.statusCode).toBe(409);
    expect(tested.json()).toEqual({ error: { code } });
    expect(added.statusCode).toBe(409);
    expect(added.json()).toEqual({ error: { code } });
    expect(t.targets.list()).toEqual([]);
    expectNowhere([tested.body, added.body, ...t.lines], filesOf(t.configDir), [PASSWORD, ...PIECES, HOST, USER, said]);
  });
});
