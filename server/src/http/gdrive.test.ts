import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkClient, DeviceFlowError, requestDeviceCode } from '../google/device-flow.ts';
import { RcloneError } from '../rclone/client.ts';
import { parseConfig, REMOTE } from '../rclone/config.ts';
import { googleDriveConfig, TEST_CLIENT } from '../rclone/test-google.test-helper.ts';
import { ResticError } from '../restic/client.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import type { Target } from '../store/targets.ts';
import { TargetError, type TargetHealth } from '../targets/service.ts';
import { del, get, makeApp, post, put, signedIn, STAND_IN_GOOGLE, type TestApp } from './test-helpers.ts';

// The routes of Google (Spec G3 to G6, G10; plan „Jeder Code jeder Route“): the owner's Google client in the settings,
// the sign-in with a short code, „Verbindung testen“, and the Google Drive target's routes where this delivery decides
// them. Google is the stand-in of test-helpers.ts (StandInGoogle, in place of fetch: no socket, no address of the
// network); rclone and restic are stand-ins where a route needs the service. The check of the client and the start of a
// sign-in are the real functions, seen through spies, so that a test can end one with a kind the stand-in cannot give
// in time (timed_out: the real limit is 15 s).

vi.mock('../google/device-flow.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../google/device-flow.ts')>();
  return { ...actual, checkClient: vi.fn(actual.checkClient), requestDeviceCode: vi.fn(actual.requestDeviceCode) };
});

const NEW_SECRET = 'GOCSPX-neuerSchluessel-02';
const WRONG_SECRET = 'GOCSPX-falscherSchluessel';
/** A client id of the right form that the stand-in does not know. */
const OTHER_ID = '210987654321-zyxwvutsrqponmlkjihgfedcba.apps.googleusercontent.com';
/** Never in an answer, a log line or a row: the secrets, and every made-up value of the stand-in's access. */
const SECRETS = [TEST_CLIENT.clientSecret, NEW_SECRET, WRONG_SECRET, 'geheimer-geraetecode', STAND_IN_GOOGLE.access, STAND_IN_GOOGLE.refresh];
const REACHABLE: TargetHealth = { reachable: true, freeBytes: 500, totalBytes: 1000 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHECK_LINE = 'Prüfung des Google-Zugangs gescheitert: ';
/** The one line of ruling 1: targets in Google Drive, no client stored, and none of their files names one. */
const UNCOMPARED_LINE = 'Google-Zugang ohne Vergleich gespeichert: Es gibt Ziele in Google Drive, aber keine ihrer Dateien nennt eine lesbare Client-ID.';

let t: TestApp;
let app: FastifyInstance;
let cookie: string;

async function open(): Promise<void> {
  t = makeApp();
  app = t.app;
  cookie = await signedIn(app);
}

afterEach(async () => {
  vi.restoreAllMocks();
  // Back to the real functions, also when a test left a queued answer unused.
  vi.mocked(checkClient).mockReset();
  vi.mocked(requestDeviceCode).mockReset();
  await t.close();
});

/** A Google Drive target in the database, with the file the app writes for it unless `file` is null. */
function googleDrive(name = 'Google Drive', file: string | null = googleDriveConfig()): Target {
  // Each its own repository id: the store refuses a second target with the same one.
  const repoId = String(t.targets.list().length + 1).padStart(64, 'f');
  const target = t.targets.add({ name, kind: 'gdrive', repoId, settings: { path: 'Unraid-Backup' }, signin: 'ok' });
  if (file !== null) new TargetSecrets(t.configDir).write(target.id, 'rclone.conf', file);
  return target;
}

function fileOf(target: Target): string | null {
  return new TargetSecrets(t.configDir).read(target.id, 'rclone.conf');
}

function secretIn(file: string | null): string | undefined {
  return file === null ? undefined : parseConfig(file)[REMOTE]?.client_secret;
}

/** A sign-in at Google that is finished, over the routes (the stand-in grants at its first question, about 1 s on). */
async function finishedSignIn(): Promise<string> {
  const started = await post(app, '/api/gdrive/signin', undefined, cookie);
  expect(started.statusCode).toBe(201);
  const id = (started.json() as { signInId: string }).signInId;
  await vi.waitFor(async () => {
    expect((await get(app, `/api/gdrive/signin/${id}`, cookie)).json()).toEqual({ phase: 'signed_in', code: null });
  }, { timeout: 15_000, interval: 50 });
  return id;
}

/** What addGoogleDrive stores, without rclone or restic. */
function storing() {
  return vi.spyOn(t.targetService, 'addGoogleDrive').mockImplementation(async (input) =>
    t.targets.add({
      name: input.name, kind: 'gdrive', repoId: 'e'.repeat(64), uploadLimitMbit: input.uploadLimitMbit, signin: 'ok',
      settings: { path: input.path },
    }));
}

/**
 * Every row the database holds, as text. Without the tables of the login: their values are hashes of random tokens and
 * of the password, text that could hold anything by chance, and no route of Google writes there.
 */
function storedRows(): string {
  const db = new DatabaseSync(path.join(t.configDir, 'backup.db'), { readOnly: true });
  try {
    const tables = (db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[])
      .map(({ name }) => name)
      .filter((name) => name !== 'account' && name !== 'sessions');
    expect(tables).toContain('targets');
    expect(tables).toContain('settings');
    return JSON.stringify(tables.map((name) => [name, db.prepare(`select * from "${name}"`).all()]));
  } finally {
    db.close();
  }
}

function expectNoSecret(text: string, where: string): void {
  for (const secret of SECRETS) expect(text, `${where}: ${secret}`).not.toContain(secret);
}

describe('the Google client', () => {
  it('never answers the client secret', { timeout: 60_000 }, async () => {
    await open();
    const answers: LightMyRequestResponse[] = [];
    const ask = async (res: Promise<LightMyRequestResponse>): Promise<LightMyRequestResponse> => {
      const answered = await res;
      answers.push(answered);
      return answered;
    };

    expect((await ask(get(app, '/api/google-client', cookie))).json()).toEqual({ clientId: null });
    const saved = await ask(put(app, '/api/google-client', TEST_CLIENT, cookie));
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ clientId: TEST_CLIENT.clientId });
    expect((await ask(get(app, '/api/google-client', cookie))).json()).toEqual({ clientId: TEST_CLIENT.clientId });
    // Stored whole, in its own file, and only there.
    expect(t.googleClients.get()).toEqual(TEST_CLIENT);
    const stored = JSON.parse(fs.readFileSync(path.join(t.configDir, 'secrets', 'google-client.json'), 'utf8'));
    expect(stored).toEqual(TEST_CLIENT);
    // Spaces around what he pasted fall away; the answer is the client id alone.
    expect((await ask(put(app, '/api/google-client', { clientId: ` ${TEST_CLIENT.clientId} `, clientSecret: `${TEST_CLIENT.clientSecret}\n` }, cookie))).json())
      .toEqual({ clientId: TEST_CLIENT.clientId });

    // Refused input never echoes it: a secret of the wrong form, a body that is no JSON.
    const malformed = await ask(put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: `${NEW_SECRET} mit Leerzeichen` }, cookie));
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toEqual({ error: { code: 'invalid_input', field: 'clientSecret' } });
    const broken = await ask(app.inject({
      method: 'PUT', url: '/api/google-client', headers: { 'x-ub-request': '1', cookie, 'content-type': 'application/json' },
      payload: `{"clientId":"${TEST_CLIENT.clientId}","clientSecret":"${NEW_SECRET}"`,
    }));
    expect(broken.statusCode).toBe(400);
    expect(broken.json()).toEqual({ error: { code: 'invalid_input' } });
    // A secret Google refuses.
    const refused = await ask(put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: WRONG_SECRET }, cookie));
    expect(refused.json()).toEqual({ error: { code: 'gdrive_client_refused' } });

    // A sign-in, its test, a target made from it, its row, „Neu anmelden“.
    const started = await ask(post(app, '/api/gdrive/signin', undefined, cookie));
    const signInId = (started.json() as { signInId: string }).signInId;
    await vi.waitFor(async () => {
      expect((await ask(get(app, `/api/gdrive/signin/${signInId}`, cookie))).json()).toMatchObject({ phase: 'signed_in' });
    }, { timeout: 15_000, interval: 50 });
    vi.spyOn(t.targetService, 'testGoogleDrive').mockResolvedValue({ ok: true, folder: 'new', freeBytes: 500, totalBytes: 1000 });
    expect((await ask(post(app, `/api/gdrive/signin/${signInId}/test`, { path: 'Unraid-Backup' }, cookie))).statusCode).toBe(200);
    storing();
    vi.spyOn(t.targetService, 'check').mockResolvedValue(REACHABLE);
    vi.spyOn(t.targetService, 'checkShared').mockResolvedValue(REACHABLE);
    const added = await ask(post(app, '/api/targets', { kind: 'gdrive', name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: null, signInId }, cookie));
    expect(added.statusCode).toBe(201);
    const target = t.targets.list()[0]!;
    new TargetSecrets(t.configDir).write(target.id, 'rclone.conf', googleDriveConfig());
    expect((await ask(get(app, '/api/targets', cookie))).statusCode).toBe(200);
    const again = await finishedSignIn();
    vi.spyOn(t.targetService, 'reSignInGoogle').mockResolvedValue(REACHABLE);
    expect((await ask(post(app, `/api/targets/${target.id}/signin`, { signInId: again }, cookie))).statusCode).toBe(200);
    expect((await ask(del(app, `/api/gdrive/signin/${again}`, cookie))).statusCode).toBe(204);

    // A new secret of the same client id: into the target's file and the store, never into an answer.
    t.google.secrets.add(NEW_SECRET);
    const replaced = await ask(put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie));
    expect(replaced.json()).toEqual({ clientId: TEST_CLIENT.clientId });
    expect(secretIn(fileOf(target))).toBe(NEW_SECRET);
    // Removing it: refused while the target exists, then removed.
    expect((await ask(del(app, '/api/google-client', cookie))).json()).toEqual({ error: { code: 'gdrive_client_in_use' } });
    expect((await ask(del(app, `/api/targets/${target.id}`, cookie))).statusCode).toBe(204);
    const removed = await ask(del(app, '/api/google-client', cookie));
    expect(removed.statusCode).toBe(204);
    expect(removed.body).toBe('');
    expect((await ask(get(app, '/api/google-client', cookie))).json()).toEqual({ clientId: null });
    expect(fs.existsSync(path.join(t.configDir, 'secrets', 'google-client.json'))).toBe(false);

    for (const res of answers) expectNoSecret(res.body, `${res.statusCode} ${res.body.slice(0, 60)}`);
    expectNoSecret(t.lines.join('\n'), 'log');
    expectNoSecret(storedRows(), 'database');
    // The stand-in was asked only at its two addresses.
    expect(new Set(t.google.urls)).toEqual(new Set(['https://oauth2.googleapis.com/device/code', 'https://oauth2.googleapis.com/token']));
  });

  it('answers each code of the client with its status', async () => {
    await open();
    const check = vi.mocked(checkClient);
    const putClient = (body: object) => put(app, '/api/google-client', body, cookie);

    // The form first, before Google is asked; the field, never the value.
    for (const [body, field] of [
      [{}, 'clientId'], [{ clientId: 'nicht-von-google', clientSecret: TEST_CLIENT.clientSecret }, 'clientId'],
      [{ clientId: TEST_CLIENT.clientId }, 'clientSecret'], [{ clientId: TEST_CLIENT.clientId, clientSecret: 'kurz' }, 'clientSecret'],
    ] as const) {
      const res = await putClient(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field } });
    }
    expect(check).not.toHaveBeenCalled();
    expect(t.google.urls).toEqual([]);

    const codes: [string, () => void, object, number, string, string][] = [
      ['unknown id', () => {}, { clientId: OTHER_ID, clientSecret: TEST_CLIENT.clientSecret }, 409, 'gdrive_client_not_found', 'client_not_found (invalid_client)'],
      ['desktop', () => { t.google.clientType = 'desktop'; }, TEST_CLIENT, 409, 'gdrive_client_wrong_type', 'client_wrong_type (invalid_client)'],
      ['wrong secret', () => { t.google.clientType = 'tv'; }, { clientId: TEST_CLIENT.clientId, clientSecret: WRONG_SECRET }, 409, 'gdrive_client_refused', 'client_refused (invalid_client)'],
      ['no network', () => { t.google.next.push(new TypeError('fetch failed: getaddrinfo ENOTFOUND geheim-123')); }, TEST_CLIENT, 409, 'gdrive_unreachable', 'unreachable'],
      ['busy', () => { t.google.next.push({ status: 503, json: { error: 'backend_error' } }); }, TEST_CLIENT, 409, 'gdrive_unreachable', 'unreachable (backend_error)'],
      ['limit', () => { check.mockRejectedValueOnce(new DeviceFlowError('timed_out')); }, TEST_CLIENT, 504, 'timed_out', 'timed_out'],
      ['bad answer', () => {
        t.google.next.push({ status: 400, json: { error: 'invalid_scope', error_description: 'Beschreibung von Google geheim-123' } });
      }, TEST_CLIENT, 500, 'gdrive_signin_failed', 'bad_answer (invalid_scope)'],
      ['bad page', () => {
        t.google.next.push({ status: 200, json: { device_code: 'AH-1Dc-x', user_code: 'ABCD-EFGH', verification_url: 'https://evil.example/device', expires_in: 1800, interval: 5 } });
      }, TEST_CLIENT, 500, 'gdrive_signin_failed', 'bad_page'],
    ];
    for (const [what, arrange, body, status, code, logged] of codes) {
      t.lines.length = 0;
      arrange();
      const res = await putClient(body);
      expect(res.statusCode, what).toBe(status);
      expect(res.json(), what).toEqual({ error: { code } });
      // The kind, and Google's name of its error when it gave one: the line that the sentence points to (F11).
      expect(t.lines, what).toEqual([`${CHECK_LINE}${logged}`]);
      // Google's name and its description, and fetch's message, never reach the page.
      for (const word of ['invalid_scope', 'invalid_client', 'backend_error', 'geheim-123', 'Beschreibung', 'evil']) {
        expect(res.body, `${what}: ${word}`).not.toContain(word);
      }
      expect(t.lines.join('\n'), what).not.toContain('geheim-123');
      expect(t.lines.join('\n'), what).not.toContain('Beschreibung');
    }
    // Nothing of a refused client is stored; Google's name of its error is in no row (ruling 4).
    expect(t.googleClients.get()).toBeNull();
    const rows = storedRows();
    for (const word of ['invalid_scope', 'invalid_client', 'backend_error', TEST_CLIENT.clientId]) expect(rows, word).not.toContain(word);

    // An error that is no answer of Google: the general answer, its name in the log.
    check.mockRejectedValueOnce(new SyntaxError('Unexpected token in "geheim-123"'));
    t.lines.length = 0;
    const unexpected = await putClient(TEST_CLIENT);
    expect(unexpected.statusCode).toBe(500);
    expect(unexpected.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines).toEqual(['Unerwarteter Fehler bei PUT /api/google-client: SyntaxError']);
    expect(t.googleClients.get()).toBeNull();
  });

  it('takes the client id of a target when none is stored', async () => {
    await open();
    const target = googleDrive();
    const check = vi.mocked(checkClient);
    t.google.secrets.add(NEW_SECRET);

    // No google-client.json: the client id in the target's file counts as the stored one (F40).
    let res = await put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ clientId: TEST_CLIENT.clientId });
    expect(t.googleClients.get()).toEqual({ clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET });
    expect(secretIn(fileOf(target))).toBe(NEW_SECRET);

    // Another one: refused before Google is asked, as when it was stored.
    t.googleClients.remove();
    check.mockClear();
    res = await put(app, '/api/google-client', { clientId: OTHER_ID, clientSecret: NEW_SECRET }, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'gdrive_client_in_use' } });
    // A store that cannot be read is none: the same.
    fs.writeFileSync(path.join(t.configDir, 'secrets', 'google-client.json'), '{ kein json');
    res = await put(app, '/api/google-client', { clientId: OTHER_ID, clientSecret: NEW_SECRET }, cookie);
    expect(res.json()).toEqual({ error: { code: 'gdrive_client_in_use' } });
    expect(check).not.toHaveBeenCalled();
    expect(secretIn(fileOf(target))).toBe(NEW_SECRET);
    expect(t.lines).toEqual([]);
  });

  it('takes the typed client when the targets in Google Drive name none, and says so once in the log', async () => {
    await open();
    // Ruling 1: whether there are targets is the list's answer; their files name no client id (one missing, one without).
    const missing = googleDrive('Google Drive', null);
    const withoutId = googleDrive('Meine Bilder 2024', '[ziel]\ntype = drive\nclient_id =\nclient_secret = alt-0123456789\n');
    const replacing = vi.spyOn(t.targetService, 'replaceGoogleClientSecret');
    expect(t.targetService.googleClientIdOfTargets()).toBeNull();
    let res = await put(app, '/api/google-client', TEST_CLIENT, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ clientId: TEST_CLIENT.clientId });
    expect(t.googleClients.get()).toEqual(TEST_CLIENT);
    expect(replacing).toHaveBeenCalledExactlyOnceWith(TEST_CLIENT.clientSecret);
    // A missing file stays missing („Neu anmelden“ writes it anew); the other gets the secret, every other line as it was.
    expect(fileOf(missing)).toBeNull();
    expect(fileOf(withoutId)).toBe(`[ziel]\ntype = drive\nclient_id =\nclient_secret = ${TEST_CLIENT.clientSecret}\n`);
    // Exactly one line, naming no id and no path.
    expect(t.lines).toEqual([UNCOMPARED_LINE]);
    for (const word of [TEST_CLIENT.clientId, '123456789012', t.configDir, 'secrets', missing.id]) expect(t.lines[0], word).not.toContain(word);

    // From now on the stored client counts: another one is refused, and no second line comes.
    res = await put(app, '/api/google-client', { clientId: OTHER_ID, clientSecret: TEST_CLIENT.clientSecret }, cookie);
    expect(res.json()).toEqual({ error: { code: 'gdrive_client_in_use' } });
    expect(t.lines).toEqual([UNCOMPARED_LINE]);
  });

  it('refuses another client id while a Google Drive target exists', async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    // Its file is missing: the stored client decides, and the list says there is a target (ruling 1).
    const target = googleDrive('Google Drive', null);
    const check = vi.mocked(checkClient);
    const replacing = vi.spyOn(t.targetService, 'replaceGoogleClientSecret');

    let res = await put(app, '/api/google-client', { clientId: OTHER_ID, clientSecret: NEW_SECRET }, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'gdrive_client_in_use' } });
    // Before any call to Google.
    expect(check).not.toHaveBeenCalled();
    expect(t.google.urls).toEqual([]);
    expect(replacing).not.toHaveBeenCalled();
    expect(t.googleClients.get()).toEqual(TEST_CLIENT);

    res = await del(app, '/api/google-client', cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'gdrive_client_in_use' } });
    expect(t.googleClients.get()).toEqual(TEST_CLIENT);

    // The same client id with a new secret: checked at Google, into every target's file, then stored.
    new TargetSecrets(t.configDir).write(target.id, 'rclone.conf', googleDriveConfig());
    t.google.secrets.add(NEW_SECRET);
    res = await put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ clientId: TEST_CLIENT.clientId });
    expect(check).toHaveBeenCalledTimes(1);
    expect(replacing).toHaveBeenCalledExactlyOnceWith(NEW_SECRET);
    expect(secretIn(fileOf(target))).toBe(NEW_SECRET);
    expect(t.googleClients.get()).toEqual({ clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET });

    // Targets of other kinds keep nothing from removing it.
    t.targets.remove(target.id);
    t.targets.add({ name: 'OneDrive', kind: 'onedrive', repoId: 'e'.repeat(64), settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' }, signin: 'ok' });
    res = await del(app, '/api/google-client', cookie);
    expect(res.statusCode).toBe(204);
    expect(t.googleClients.get()).toBeNull();
    // Without a Google Drive target any client may come, and nothing is replaced.
    replacing.mockClear();
    res = await put(app, '/api/google-client', TEST_CLIENT, cookie);
    expect(res.statusCode).toBe(200);
    expect(replacing).not.toHaveBeenCalled();
  });

  it('keeps the old client when the new secret cannot go into every target, and saving again completes it', async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    const targets = [googleDrive('Google Drive'), googleDrive('Meine Bilder 2024'), googleDrive('a')];
    t.google.secrets.add(NEW_SECRET);
    // The second file of three (in the order of the list: rowid) cannot be written (ruling 2): the call is not all-or-none.
    const second = targets[1]!.id;
    const write = TargetSecrets.prototype.write;
    const writing = vi.spyOn(TargetSecrets.prototype, 'write').mockImplementation(function (this: TargetSecrets, ...args: Parameters<TargetSecrets['write']>) {
      if (args[0] === second) {
        throw Object.assign(new Error(`EACCES: permission denied, open '/geheimer/pfad/${second}'`), { code: 'EACCES', syscall: 'open' });
      }
      return write.apply(this, args);
    });

    let res = await put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error' } });
    // The store keeps the old client; the first file has the new secret, the second and third the old one.
    expect(t.googleClients.get()).toEqual(TEST_CLIENT);
    expect(targets.map((target) => secretIn(fileOf(target)))).toEqual([NEW_SECRET, TEST_CLIENT.clientSecret, TEST_CLIENT.clientSecret]);
    expect(t.lines).toEqual(['Google-Zugang nicht gespeichert: Der Clientschlüssel ließ sich nicht in jede Datei der Ziele schreiben (EACCES).']);
    expect(res.body).not.toContain('geheimer');
    expect(t.lines.join('\n')).not.toContain('geheimer');

    // The same PUT again, once the file can be written: every file and the store hold the new secret.
    writing.mockRestore();
    res = await put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ clientId: TEST_CLIENT.clientId });
    expect(targets.map((target) => secretIn(fileOf(target)))).toEqual([NEW_SECRET, NEW_SECRET, NEW_SECRET]);
    expect(t.googleClients.get()).toEqual({ clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET });
  });
});

describe('the sign-in at Google', () => {
  it('starts, reports, tests and drops a sign-in at Google over the routes', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    // The stand-in keeps the code waiting until the test lets it go.
    t.google.pendingPolls = Number.POSITIVE_INFINITY;
    const started = await post(app, '/api/gdrive/signin', undefined, cookie);
    expect(started.statusCode).toBe(201);
    const body = started.json() as { signInId: string; userCode: string; verificationUrl: string; expiresAt: string };
    // Exactly the four fields of the table: no device code, no interval, nothing else of Google's answer.
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'signInId', 'userCode', 'verificationUrl']);
    expect(body.signInId).toMatch(UUID);
    expect(body.userCode).toBe('WDJB-MJHT');
    expect(body.verificationUrl).toBe('https://www.google.com/device');
    expect(new Date(body.expiresAt).toISOString()).toBe(body.expiresAt);
    const id = body.signInId;

    let state = await get(app, `/api/gdrive/signin/${id}`, cookie);
    expect(state.statusCode).toBe(200);
    expect(state.json()).toEqual({ phase: 'waiting', code: null });
    // Still waiting after a question to Google.
    await vi.waitFor(() => expect(t.google.urls.filter((url) => url.endsWith('/token')).length).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
    expect((await get(app, `/api/gdrive/signin/${id}`, cookie)).json()).toEqual({ phase: 'waiting', code: null });
    t.google.pendingPolls = 0;
    await vi.waitFor(async () => {
      state = await get(app, `/api/gdrive/signin/${id}`, cookie);
      expect(state.json()).toEqual({ phase: 'signed_in', code: null });
    }, { timeout: 10_000, interval: 50 });
    expect(Object.keys(state.json() as object).sort()).toEqual(['code', 'phase']);

    // „Verbindung testen“ with the sign-in's own file.
    const testing = vi.spyOn(t.targetService, 'testGoogleDrive').mockResolvedValue({ ok: true, folder: 'new', freeBytes: 500, totalBytes: 1000 });
    const tested = await post(app, `/api/gdrive/signin/${id}/test`, { path: 'Meine Bilder 2024' }, cookie);
    expect(tested.statusCode).toBe(200);
    expect(tested.json()).toEqual({ folder: 'new', freeBytes: 500, totalBytes: 1000 });
    expect(testing).toHaveBeenCalledExactlyOnceWith({ configFile: path.join(t.configDir, 'secrets', 'tmp', id, 'rclone.conf') }, 'Meine Bilder 2024');

    const dropped = await del(app, `/api/gdrive/signin/${id}`, cookie);
    expect(dropped.statusCode).toBe(204);
    expect(fs.existsSync(path.join(t.configDir, 'secrets', 'tmp', id))).toBe(false);
    state = await get(app, `/api/gdrive/signin/${id}`, cookie);
    expect(state.statusCode).toBe(404);
    expect(state.json()).toEqual({ error: { code: 'gdrive_signin_not_found' } });
    // Unknown ones too: 204.
    expect((await del(app, `/api/gdrive/signin/${id}`, cookie)).statusCode).toBe(204);
    expect((await del(app, '/api/gdrive/signin/gibt-es-nicht', cookie)).statusCode).toBe(204);
  });

  it('answers each code of a sign-in at Google with its status', { timeout: 30_000 }, async () => {
    await open();
    const start = () => post(app, '/api/gdrive/signin', undefined, cookie);

    // No client: asked before Google.
    let res = await start();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'gdrive_client_missing' } });
    expect(t.google.urls).toEqual([]);

    t.googleClients.set({ clientId: OTHER_ID, clientSecret: TEST_CLIENT.clientSecret });
    res = await start();
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'gdrive_client_not_found' } }]);
    t.googleClients.set(TEST_CLIENT);
    t.google.clientType = 'desktop';
    res = await start();
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'gdrive_client_wrong_type' } }]);
    t.google.clientType = 'tv';
    t.google.next.push(new TypeError('fetch failed'));
    res = await start();
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'gdrive_unreachable' } }]);
    vi.mocked(requestDeviceCode).mockRejectedValueOnce(new DeviceFlowError('timed_out'));
    res = await start();
    expect([res.statusCode, res.json()]).toEqual([504, { error: { code: 'timed_out' } }]);
    t.google.next.push({ status: 400, json: { error: 'invalid_scope' } });
    res = await start();
    expect([res.statusCode, res.json()]).toEqual([500, { error: { code: 'gdrive_signin_failed' } }]);
    expect(res.body).not.toContain('invalid_scope');

    // A sign-in nobody knows.
    const unknown = '00000000-0000-4000-8000-000000000000';
    for (const asked of [get(app, `/api/gdrive/signin/${unknown}`, cookie), post(app, `/api/gdrive/signin/${unknown}/test`, { path: 'Unraid-Backup' }, cookie)]) {
      res = await asked;
      expect([res.statusCode, res.json()]).toEqual([404, { error: { code: 'gdrive_signin_not_found' } }]);
    }

    // A sign-in Google did not finish: its code in the state, with 200.
    const denied = (await start()).json() as { signInId: string };
    // Google's answer to the first question for the access, about a second after the start.
    t.google.next.push({ status: 403, json: { error: 'access_denied' } });
    await vi.waitFor(async () => {
      expect((await get(app, `/api/gdrive/signin/${denied.signInId}`, cookie)).json()).toEqual({ phase: 'failed', code: 'gdrive_signin_denied' });
    }, { timeout: 10_000, interval: 50 });
    res = await post(app, `/api/gdrive/signin/${denied.signInId}/test`, { path: 'Unraid-Backup' }, cookie);
    expect([res.statusCode, res.json()]).toEqual([404, { error: { code: 'gdrive_signin_not_found' } }]);

    // „Verbindung testen“: each code of the service with its status.
    const id = await finishedSignIn();
    const test = (body: object = { path: 'Unraid-Backup' }) => post(app, `/api/gdrive/signin/${id}/test`, body, cookie);
    // A folder that may not be one: refused before rclone (the real service).
    res = await test({ path: 'Backups/Server' });
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'path' } }]);
    const testing = vi.spyOn(t.targetService, 'testGoogleDrive');
    for (const code of ['gdrive_folder_twice', 'target_not_empty', 'gdrive_client_refused', 'gdrive_unreachable'] as const) {
      testing.mockResolvedValueOnce({ ok: false, code });
      res = await test();
      expect([res.statusCode, res.json()], code).toEqual([409, { error: { code } }]);
    }
    testing.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'timed_out', null, 'geheim-123'));
    res = await test();
    expect([res.statusCode, res.json()]).toEqual([504, { error: { code: 'timed_out' } }]);
    testing.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'not_installed', null, 'geheim-123'));
    res = await test();
    expect([res.statusCode, res.json()]).toEqual([500, { error: { code: 'internal_error' } }]);
    expect(t.lines.join('\n')).not.toContain('geheim-123');
    // None of these ended the sign-in.
    expect(t.googleSignIns.signedIn(id)).toEqual({ configFile: path.join(t.configDir, 'secrets', 'tmp', id, 'rclone.conf') });
  });
});

describe('a Google Drive target', () => {
  it('answers each code of adding a Google Drive target with its status', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    const signInId = await finishedSignIn();
    const adding = vi.spyOn(t.targetService, 'addGoogleDrive');
    const add = (body: object = {}) => post(app, '/api/targets', { kind: 'gdrive', name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: null, signInId, ...body }, cookie);

    // The form, before the service is asked: the field, never the value.
    for (const [over, field] of [
      [{ name: '' }, 'name'], [{ path: 'Backups/Server' }, 'path'], [{ path: '../nein' }, 'path'], [{ uploadLimitMbit: 0 }, 'uploadLimitMbit'],
    ] as const) {
      const res = await add(over);
      expect([res.statusCode, res.json()], field).toEqual([400, { error: { code: 'invalid_input', field } }]);
    }
    let res = await add({ signInId: 'GEHEIM-keine-uuid' });
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input' } }]);
    expect(res.body).not.toContain('GEHEIM');
    res = await add({ signInId: '00000000-0000-4000-8000-000000000000' });
    expect([res.statusCode, res.json()]).toEqual([404, { error: { code: 'gdrive_signin_not_found' } }]);
    expect(adding).not.toHaveBeenCalled();

    for (const code of [
      'backup_password_required', 'name_taken', 'already_added', 'target_not_empty', 'target_wrong_password', 'gdrive_folder_twice',
      'gdrive_client_refused', 'gdrive_unreachable',
    ] as const) {
      adding.mockRejectedValueOnce(new TargetError(code));
      res = await add();
      expect([res.statusCode, res.json()], code).toEqual([409, { error: { code } }]);
    }
    adding.mockRejectedValueOnce(new RcloneError('rclone mkdir', 'timed_out', null, 'geheim-123'));
    res = await add();
    expect([res.statusCode, res.json()]).toEqual([504, { error: { code: 'timed_out' } }]);
    adding.mockRejectedValueOnce(new ResticError('init', 'other', 1, 'geheim-123'));
    res = await add();
    expect([res.statusCode, res.json()]).toEqual([500, { error: { code: 'target_setup_failed' } }]);
    adding.mockRejectedValueOnce(new RcloneError('rclone', 'not_installed', null, 'geheim-123'));
    res = await add();
    expect([res.statusCode, res.json()]).toEqual([500, { error: { code: 'internal_error' } }]);
    expect(t.lines.join('\n')).not.toContain('geheim-123');
    // A failed add keeps the sign-in for the next try, and stores nothing.
    expect(t.googleSignIns.signedIn(signInId)).toMatchObject({ configFile: expect.any(String) });
    expect(t.targets.list()).toEqual([]);
  });

  it('answers each code of signing a Google Drive target in again with its status', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    const target = googleDrive();
    const signInId = await finishedSignIn();
    const again = vi.spyOn(t.targetService, 'reSignInGoogle');
    const signIn = (body: object = { signInId }, id = target.id) => post(app, `/api/targets/${id}/signin`, body, cookie);

    let res = await signIn({ signInId }, 'gibt-es-nicht');
    expect([res.statusCode, res.json()]).toEqual([404, { error: { code: 'not_found' } }]);
    for (const bad of [42, '', 'keine-uuid', null]) {
      res = await signIn({ signInId: bad });
      expect([res.statusCode, res.json()], String(bad)).toEqual([400, { error: { code: 'invalid_input' } }]);
    }
    res = await signIn({ signInId: '00000000-0000-4000-8000-000000000000' });
    expect([res.statusCode, res.json()]).toEqual([404, { error: { code: 'gdrive_signin_not_found' } }]);
    expect(again).not.toHaveBeenCalled();
    for (const code of ['gdrive_other_account', 'gdrive_folder_twice', 'gdrive_client_refused', 'gdrive_unreachable'] as const) {
      again.mockRejectedValueOnce(new TargetError(code));
      res = await signIn();
      expect([res.statusCode, res.json()], code).toEqual([409, { error: { code } }]);
    }
    again.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'timed_out', null, 'geheim-123'));
    res = await signIn();
    expect([res.statusCode, res.json()]).toEqual([504, { error: { code: 'timed_out' } }]);
    again.mockRejectedValueOnce(new SyntaxError('Unexpected token in "geheim-123"'));
    res = await signIn();
    expect([res.statusCode, res.json()]).toEqual([500, { error: { code: 'internal_error' } }]);
    expect(t.lines.join('\n')).not.toContain('geheim-123');
    // A refused new sign-in is not dropped: the owner tries again with it.
    expect(t.googleSignIns.signedIn(signInId)).toMatchObject({ configFile: expect.any(String) });
  });

  it('answers gdrive_signin_not_found when the sign-in went away meanwhile', { timeout: 60_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    const addBody = (signInId: string) => ({ kind: 'gdrive', name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: null, signInId });
    const gone = { error: { code: 'gdrive_signin_not_found' } };

    // Adding: the sign-in ends while the add waits (another tab drops it; a new start waits for the add); the folder
    // looked unreachable.
    let signInId = await finishedSignIn();
    const adding = vi.spyOn(t.targetService, 'addGoogleDrive').mockImplementationOnce(async () => {
      expect((await del(app, `/api/gdrive/signin/${signInId}`, cookie)).statusCode).toBe(204);
      throw new TargetError('gdrive_unreachable');
    });
    let res = await post(app, '/api/targets', addBody(signInId), cookie);
    expect([res.statusCode, res.json()]).toEqual([404, gone]);
    // The bare Error of the service when the file is gone (it reads it only after its queue).
    signInId = await finishedSignIn();
    adding.mockImplementationOnce(async () => {
      await t.googleSignIns.drop(signInId);
      throw new Error('The sign-in has no config file');
    });
    t.lines.length = 0;
    res = await post(app, '/api/targets', addBody(signInId), cookie);
    expect([res.statusCode, res.json()]).toEqual([404, gone]);
    // The error stays traceable: its name in the log, nothing of its message.
    expect(t.lines).toEqual(['Ziel ließ sich nicht anlegen: Error']);
    expect(t.targets.list()).toEqual([]);

    // „Verbindung testen“: an answer that the folder is unreachable, a bare Error, a limit.
    const testing = vi.spyOn(t.targetService, 'testGoogleDrive');
    for (const end of [
      async () => ({ ok: false as const, code: 'gdrive_unreachable' as const }),
      async () => { throw new Error('ENOENT: no such file, open geheim-123'); },
      async () => { throw new RcloneError('rclone lsjson', 'timed_out', null, ''); },
    ]) {
      signInId = await finishedSignIn();
      const id = signInId;
      testing.mockImplementationOnce(async () => {
        await t.googleSignIns.drop(id);
        return end();
      });
      res = await post(app, `/api/gdrive/signin/${signInId}/test`, { path: 'Unraid-Backup' }, cookie);
      expect([res.statusCode, res.json()]).toEqual([404, gone]);
    }

    // „Neu anmelden“: the same.
    const target = googleDrive();
    const again = vi.spyOn(t.targetService, 'reSignInGoogle');
    for (const end of [new TargetError('gdrive_unreachable'), new Error('The sign-in has no access')]) {
      signInId = await finishedSignIn();
      const id = signInId;
      again.mockImplementationOnce(async () => {
        await t.googleSignIns.drop(id);
        throw end;
      });
      res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
      expect([res.statusCode, res.json()], end.message).toEqual([404, gone]);
    }
    expect(t.lines.join('\n')).not.toContain('geheim-123');
    expect(t.lines.join('\n')).not.toContain('has no');

    // The sign-in is still there: the answers are those of the error.
    signInId = await finishedSignIn();
    again.mockRejectedValueOnce(new TargetError('gdrive_unreachable'));
    res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'gdrive_unreachable' } }]);
    again.mockRejectedValueOnce(new Error('The sign-in has no access'));
    res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect([res.statusCode, res.json()]).toEqual([500, { error: { code: 'internal_error' } }]);
    expect(t.googleSignIns.signedIn(signInId)).toMatchObject({ configFile: expect.any(String) });
  });
});

/** A gate the test opens: `entered` settles when the work reached it, `open()` lets it go on. */
function gate(): { entered: Promise<void>; reached: () => void; passed: Promise<void>; open: () => void } {
  let reached!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { entered, reached, passed, open };
}

/** A request that is out, and whether it has been answered yet. */
function sent(request: PromiseLike<LightMyRequestResponse>): { answered: () => boolean; response: Promise<LightMyRequestResponse> } {
  let answered = false;
  const response = Promise.resolve(request).then((res) => {
    answered = true;
    return res;
  });
  return { answered: () => answered, response };
}

/** Time for a request that does not wait to be answered (the app answers these within milliseconds). */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 300));

const addBodyOf = (signInId: string) => ({ kind: 'gdrive', name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: null, signInId });
const GONE = { error: { code: 'gdrive_signin_not_found' } };

function tmpFolders(): string[] {
  const root = path.join(t.configDir, 'secrets', 'tmp');
  return fs.existsSync(root) ? fs.readdirSync(root) : [];
}

describe('the client and the sign-ins at Google', () => {
  it('ends a finished sign-in when the client is saved', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    const signInId = await finishedSignIn();
    const adding = storing();
    // Another client, no target yet: allowed (its check at Google stands in here; the stand-in knows only TEST_CLIENT).
    vi.mocked(checkClient).mockResolvedValueOnce(undefined);
    let res = await put(app, '/api/google-client', { clientId: OTHER_ID, clientSecret: NEW_SECRET }, cookie);
    expect([res.statusCode, res.json()]).toEqual([200, { clientId: OTHER_ID }]);

    // The sign-in of the old client is gone: no target from it, and its file is gone.
    res = await post(app, '/api/targets', addBodyOf(signInId), cookie);
    expect([res.statusCode, res.json()]).toEqual([404, GONE]);
    expect(adding).not.toHaveBeenCalled();
    expect(t.targets.list()).toEqual([]);
    expect(tmpFolders()).toEqual([]);
  });

  it('ends a waiting sign-in when the client is saved, and nothing is written afterwards', { timeout: 30_000 }, async () => {
    await open();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      t.googleClients.set(TEST_CLIENT);
      t.google.secrets.add(NEW_SECRET);
      const late = gate();
      t.google.heldTokens = late.passed;
      const started = await post(app, '/api/gdrive/signin', undefined, cookie);
      const id = (started.json() as { signInId: string }).signInId;
      // Its question for the access is out at Google.
      await vi.waitFor(() => expect(t.google.urls.filter((url) => url.endsWith('/token'))).toHaveLength(1), { timeout: 10_000, interval: 20 });

      // The same client with a new secret.
      const res = await put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie);
      expect([res.statusCode, res.json()]).toEqual([200, { clientId: TEST_CLIENT.clientId }]);
      const state = await get(app, `/api/gdrive/signin/${id}`, cookie);
      expect([state.statusCode, state.json()]).toEqual([404, GONE]);

      // Google's answer with the access comes now: nothing takes it.
      late.open();
      await settle();
      expect(fs.existsSync(path.join(t.configDir, 'secrets', 'tmp', id))).toBe(false);
      expect(tmpFolders()).toEqual([]);
      expect((await get(app, `/api/gdrive/signin/${id}`, cookie)).statusCode).toBe(404);
      expect(unhandled).toEqual([]);
      expect(t.lines).toEqual([]);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  it('ends every sign-in when the client is removed', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    // A waiting one.
    t.google.pendingPolls = Number.POSITIVE_INFINITY;
    const waiting = (await post(app, '/api/gdrive/signin', undefined, cookie)).json() as { signInId: string };
    expect((await del(app, '/api/google-client', cookie)).statusCode).toBe(204);
    let state = await get(app, `/api/gdrive/signin/${waiting.signInId}`, cookie);
    expect([state.statusCode, state.json()]).toEqual([404, GONE]);

    // A finished one.
    t.google.pendingPolls = 0;
    t.googleClients.set(TEST_CLIENT);
    const signInId = await finishedSignIn();
    expect(tmpFolders()).toEqual([signInId]);
    expect((await del(app, '/api/google-client', cookie)).statusCode).toBe(204);
    state = await get(app, `/api/gdrive/signin/${signInId}`, cookie);
    expect([state.statusCode, state.json()]).toEqual([404, GONE]);
    const adding = storing();
    const res = await post(app, '/api/targets', addBodyOf(signInId), cookie);
    expect([res.statusCode, res.json()]).toEqual([404, GONE]);
    expect(adding).not.toHaveBeenCalled();
    expect(tmpFolders()).toEqual([]);
  });

  it('keeps a sign-in when saving the client fails', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    const target = googleDrive();
    const signInId = await finishedSignIn();
    const usable = async (what: string) => {
      const state = await get(app, `/api/gdrive/signin/${signInId}`, cookie);
      expect([state.statusCode, state.json()], what).toEqual([200, { phase: 'signed_in', code: null }]);
      expect(tmpFolders(), what).toEqual([signInId]);
    };

    // At the form.
    let res = await put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId }, cookie);
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'clientSecret' } }]);
    await usable('form');
    // At the rule of the targets.
    res = await put(app, '/api/google-client', { clientId: OTHER_ID, clientSecret: NEW_SECRET }, cookie);
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'gdrive_client_in_use' } }]);
    await usable('in use');
    // At Google: the stand-in does not know the client.
    t.targets.remove(target.id);
    res = await put(app, '/api/google-client', { clientId: OTHER_ID, clientSecret: NEW_SECRET }, cookie);
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'gdrive_client_not_found' } }]);
    await usable('Google');
    // The new secret does not go into every target's file.
    const again = googleDrive();
    t.google.secrets.add(NEW_SECRET);
    const writing = vi.spyOn(TargetSecrets.prototype, 'write').mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', syscall: 'open' });
    });
    res = await put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie);
    expect([res.statusCode, res.json()]).toEqual([500, { error: { code: 'internal_error' } }]);
    writing.mockRestore();
    await usable('internal_error');
    expect(t.googleClients.get()).toEqual(TEST_CLIENT);

    // A target is made from it.
    t.targets.remove(again.id);
    const adding = storing();
    res = await post(app, '/api/targets', addBodyOf(signInId), cookie);
    expect(res.statusCode).toBe(201);
    expect(adding).toHaveBeenCalledOnce();
  });

  it('lets a client change wait for a target that is being made', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    const signInId = await finishedSignIn();
    const held = gate();
    vi.spyOn(t.targetService, 'addGoogleDrive').mockImplementationOnce(async (input) => {
      held.reached();
      await held.passed;
      return t.targets.add({ name: input.name, kind: 'gdrive', repoId: 'e'.repeat(64), signin: 'ok', settings: { path: input.path } });
    });
    const adding = sent(post(app, '/api/targets', addBodyOf(signInId), cookie));
    await held.entered;
    const askedBefore = t.google.urls.length;
    const check = vi.mocked(checkClient);
    check.mockClear();

    const changing = sent(put(app, '/api/google-client', { clientId: OTHER_ID, clientSecret: NEW_SECRET }, cookie));
    await settle();
    expect(changing.answered()).toBe(false);
    held.open();
    expect((await adding.response).statusCode).toBe(201);
    const res = await changing.response;
    // The target stands now: another client is refused, before Google is asked.
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'gdrive_client_in_use' } }]);
    expect(t.googleClients.get()).toEqual(TEST_CLIENT);
    expect(check).not.toHaveBeenCalled();
    expect(t.google.urls).toHaveLength(askedBefore);
  });

  it('gives a target that is being made the new secret of the same client', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    t.google.secrets.add(NEW_SECRET);
    const signInId = await finishedSignIn();
    const order: string[] = [];
    const held = gate();
    let made: Target | null = null;
    vi.spyOn(t.targetService, 'addGoogleDrive').mockImplementationOnce(async (input, signedIn_) => {
      held.reached();
      await held.passed;
      // As the service: the target with a copy of the sign-in's file (the old secret).
      made = t.targets.add({ name: input.name, kind: 'gdrive', repoId: 'e'.repeat(64), signin: 'ok', settings: { path: input.path } });
      new TargetSecrets(t.configDir).write(made.id, 'rclone.conf', fs.readFileSync(signedIn_.configFile, 'utf8'));
      order.push('target in the list');
      return made;
    });
    const replace = t.targetService.replaceGoogleClientSecret.bind(t.targetService);
    const replacing = vi.spyOn(t.targetService, 'replaceGoogleClientSecret').mockImplementation((secret) => {
      order.push(`replace with ${t.targets.list().length} target`);
      replace(secret);
    });
    const adding = sent(post(app, '/api/targets', addBodyOf(signInId), cookie));
    await held.entered;
    const changing = sent(put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie));
    await settle();
    expect(changing.answered()).toBe(false);
    held.open();
    expect((await adding.response).statusCode).toBe(201);
    const res = await changing.response;
    expect([res.statusCode, res.json()]).toEqual([200, { clientId: TEST_CLIENT.clientId }]);
    expect(order).toEqual(['target in the list', 'replace with 1 target']);
    expect(replacing).toHaveBeenCalledExactlyOnceWith(NEW_SECRET);
    expect(secretIn(fileOf(made!))).toBe(NEW_SECRET);
    expect(t.googleClients.get()).toEqual({ clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET });
  });

  it('starts a sign-in with the client that is stored after a save that was running', { timeout: 30_000 }, async () => {
    await open();
    // Stored before: a client the stand-in does not know.
    t.googleClients.set({ clientId: OTHER_ID, clientSecret: WRONG_SECRET });
    const held = gate();
    vi.mocked(checkClient).mockImplementationOnce(async () => {
      held.reached();
      await held.passed;
    });
    const saving = sent(put(app, '/api/google-client', TEST_CLIENT, cookie));
    await held.entered;
    const starting = sent(post(app, '/api/gdrive/signin', undefined, cookie));
    await settle();
    expect(starting.answered()).toBe(false);
    expect(vi.mocked(requestDeviceCode)).not.toHaveBeenCalled();
    held.open();
    expect((await saving.response).statusCode).toBe(200);
    const started = await starting.response;
    expect(started.statusCode).toBe(201);
    // Google was asked for the code with the client that was saved, not the one stored before.
    expect(vi.mocked(requestDeviceCode).mock.calls.map(([clientId]) => clientId)).toEqual([TEST_CLIENT.clientId]);
  });

  it('goes on after an operation in the queue failed', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    t.google.secrets.add(NEW_SECRET);
    const signInId = await finishedSignIn();
    const held = gate();
    vi.spyOn(t.targetService, 'addGoogleDrive').mockImplementationOnce(async () => {
      held.reached();
      await held.passed;
      throw new Error('bare');
    });
    const adding = sent(post(app, '/api/targets', addBodyOf(signInId), cookie));
    await held.entered;
    const changing = sent(put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie));
    await settle();
    expect(changing.answered()).toBe(false);
    held.open();
    const failed = await adding.response;
    expect([failed.statusCode, failed.json()]).toEqual([500, { error: { code: 'internal_error' } }]);
    // The next ones are served.
    expect((await changing.response).statusCode).toBe(200);
    expect((await post(app, '/api/gdrive/signin', undefined, cookie)).statusCode).toBe(201);
  });

  it('lets a removal of the client wait for a target that is being made', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    const signInId = await finishedSignIn();
    const held = gate();
    vi.spyOn(t.targetService, 'addGoogleDrive').mockImplementationOnce(async (input) => {
      held.reached();
      await held.passed;
      return t.targets.add({ name: input.name, kind: 'gdrive', repoId: 'e'.repeat(64), signin: 'ok', settings: { path: input.path } });
    });
    const adding = sent(post(app, '/api/targets', addBodyOf(signInId), cookie));
    await held.entered;

    const removing = sent(del(app, '/api/google-client', cookie));
    await settle();
    expect(removing.answered()).toBe(false);
    held.open();
    expect((await adding.response).statusCode).toBe(201);
    const res = await removing.response;
    // The target stands now: the client stays, as with every Google Drive target.
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'gdrive_client_in_use' } }]);
    expect(t.googleClients.get()).toEqual(TEST_CLIENT);
  });

  it('gives a target that is signed in again meanwhile the new secret of the same client', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    t.google.secrets.add(NEW_SECRET);
    const target = googleDrive();
    const signInId = await finishedSignIn();
    const order: string[] = [];
    const held = gate();
    vi.spyOn(t.targetService, 'reSignInGoogle').mockImplementationOnce(async (id, signedIn_) => {
      held.reached();
      await held.passed;
      // As the service: the sign-in's file (the secret it was started with) becomes the target's file.
      new TargetSecrets(t.configDir).write(id, 'rclone.conf', fs.readFileSync(signedIn_.configFile, 'utf8'));
      order.push('the re-sign-in finished');
      return REACHABLE;
    });
    const replace = t.targetService.replaceGoogleClientSecret.bind(t.targetService);
    vi.spyOn(t.targetService, 'replaceGoogleClientSecret').mockImplementation((secret) => {
      replace(secret);
      order.push('the secret replaced');
    });
    const signingIn = sent(post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie));
    await held.entered;

    const changing = sent(put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie));
    await settle();
    expect(changing.answered()).toBe(false);
    held.open();
    expect((await signingIn.response).statusCode).toBe(200);
    const res = await changing.response;
    expect([res.statusCode, res.json()]).toEqual([200, { clientId: TEST_CLIENT.clientId }]);
    expect(order).toEqual(['the re-sign-in finished', 'the secret replaced']);
    expect(secretIn(fileOf(target))).toBe(NEW_SECRET);
    expect(t.googleClients.get()).toEqual({ clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET });
  });

  it('ends no sign-in when exactly the stored client is saved again, and every one with a new secret', { timeout: 30_000 }, async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    t.google.secrets.add(NEW_SECRET);
    const state = async (id: string) => {
      const res = await get(app, `/api/gdrive/signin/${id}`, cookie);
      return [res.statusCode, res.json()];
    };

    // A waiting one stays waiting.
    t.google.pendingPolls = Number.POSITIVE_INFINITY;
    const waiting = (await post(app, '/api/gdrive/signin', undefined, cookie)).json() as { signInId: string };
    let res = await put(app, '/api/google-client', TEST_CLIENT, cookie);
    expect([res.statusCode, res.json()]).toEqual([200, { clientId: TEST_CLIENT.clientId }]);
    expect(await state(waiting.signInId)).toEqual([200, { phase: 'waiting', code: null }]);
    // It still finishes.
    t.google.pendingPolls = 0;
    await vi.waitFor(async () => expect(await state(waiting.signInId)).toEqual([200, { phase: 'signed_in', code: null }]), { timeout: 10_000, interval: 50 });

    // A finished one still makes a target.
    res = await put(app, '/api/google-client', TEST_CLIENT, cookie);
    expect(res.statusCode).toBe(200);
    expect(await state(waiting.signInId)).toEqual([200, { phase: 'signed_in', code: null }]);
    const adding = storing();
    res = await post(app, '/api/targets', addBodyOf(waiting.signInId), cookie);
    expect(res.statusCode).toBe(201);
    expect(adding).toHaveBeenCalledOnce();

    // The same id with a new secret: a waiting one and a finished one end.
    const finished = await finishedSignIn();
    res = await put(app, '/api/google-client', { clientId: TEST_CLIENT.clientId, clientSecret: NEW_SECRET }, cookie);
    expect(res.statusCode).toBe(200);
    expect(await state(finished)).toEqual([404, GONE]);
    t.google.pendingPolls = Number.POSITIVE_INFINITY;
    const another = (await post(app, '/api/gdrive/signin', undefined, cookie)).json() as { signInId: string };
    expect(await state(another.signInId)).toEqual([200, { phase: 'waiting', code: null }]);
    res = await put(app, '/api/google-client', TEST_CLIENT, cookie);
    expect(res.statusCode).toBe(200);
    expect(await state(another.signInId)).toEqual([404, GONE]);
    expect(tmpFolders()).toEqual([]);
  });
});

describe('the guards', () => {
  it('refuses every route of Google without a session or the request header', async () => {
    await open();
    t.googleClients.set(TEST_CLIENT);
    const target = googleDrive();
    const id = '00000000-0000-4000-8000-000000000000';
    const routes: [string, string, object | undefined][] = [
      ['GET', '/api/google-client', undefined],
      ['PUT', '/api/google-client', { clientId: OTHER_ID, clientSecret: NEW_SECRET }],
      ['DELETE', '/api/google-client', undefined],
      ['POST', '/api/gdrive/signin', undefined],
      ['GET', `/api/gdrive/signin/${id}`, undefined],
      ['POST', `/api/gdrive/signin/${id}/test`, { path: 'Unraid-Backup' }],
      ['DELETE', `/api/gdrive/signin/${id}`, undefined],
      ['POST', '/api/targets', { kind: 'gdrive', name: 'Neu', path: 'Unraid-Backup', uploadLimitMbit: null, signInId: id }],
      ['POST', `/api/targets/${target.id}/signin`, { signInId: id }],
    ];
    for (const [method, url, payload] of routes) {
      const res = await app.inject({ method: method as 'GET', url, headers: { 'x-ub-request': '1' }, ...(payload === undefined ? {} : { payload }) });
      expect([res.statusCode, res.json()], `${method} ${url}`).toEqual([401, { error: { code: 'not_logged_in' } }]);
    }
    for (const [method, url, payload] of routes.filter(([method]) => method !== 'GET')) {
      const res = await app.inject({ method: method as 'POST', url, headers: { cookie }, ...(payload === undefined ? {} : { payload }) });
      expect([res.statusCode, res.json()], `${method} ${url}`).toEqual([403, { error: { code: 'missing_request_header' } }]);
    }
    // Nothing happened: the client stands, Google was never asked, no target was added.
    expect(t.googleClients.get()).toEqual(TEST_CLIENT);
    expect(t.google.urls).toEqual([]);
    expect(t.targets.list().map((x) => x.id)).toEqual([target.id]);
  });
});
