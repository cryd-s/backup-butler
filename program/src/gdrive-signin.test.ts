import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_ENDPOINTS } from '../../server/src/google/device-flow.ts';
import { GDRIVE_REQUEST_MS } from '../../server/src/limits.ts';
import { parseConfig } from '../../server/src/rclone/config.ts';
import { type FakeGoogle, type FakeGoogleOptions, startFakeGoogle, TEST_CLIENT } from '../../server/src/rclone/test-google.test-helper.ts';
import { ProgramGoogleSignIns } from './gdrive-signin.ts';
import { OpenError } from './open-target.ts';
import { removeLeftovers, SessionDir } from './session-dir.ts';
import { textsFor } from './texts.ts';

// The program's own lines in German: no test depends on the language of the machine.
const texts = textsFor('de');

// The sign-in of the program at Google against the stand-in for Google (startFakeGoogle, in this process, over plain http
// through `endpoints`) and against stood-in answers. No test reaches Google: the global fetch throws, and every sign-in
// gets its own fetchImpl. Google's interval of 5 s is made 1 s on the way (the shortest Google can say), so a sign-in
// takes a second or two; the program's own minimum is 0 here (times).

/** Node's own fetch, taken before any test replaces the global one. */
const nodeFetch = globalThis.fetch;
const TIMES = { signInMs: 60_000, pollMinMs: 0, slowDownMs: 0 };
const GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const WRONG_SECRET = 'GOCSPX-falsch-falsch-falsch-01';
/** What a file, a line or an answer must never hold: the access and refresh token of the stand-in, its secret, the device code. */
const SECRET_MARKS = ['access_token', 'refresh_token', TEST_CLIENT.clientSecret];

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

/** Every address a fetchImpl of this file was handed. */
let seen: string[];
/** The device code of each question at the token address that went through `quick`, in order. */
let asked: string[];

/** Node's fetch to the stand-in; the interval of a device code becomes 1 s. */
const quick = (async (input: string | URL | Request, init?: RequestInit) => {
  seen.push(urlOf(input));
  if (urlOf(input).endsWith('/token') && typeof init?.body === 'string') asked.push(new URLSearchParams(init.body).get('device_code') ?? '');
  const res = await nodeFetch(input, init);
  if (!urlOf(input).endsWith('/device/code') || res.status !== 200) return res;
  const json = (await res.json()) as Record<string, unknown>;
  return new Response(JSON.stringify({ ...json, interval: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

/** A fetch that answers device/code with `device` and the token address with `token`, and writes down each address. */
function stub(device: { status: number; json: unknown } | Error | 'hang', token: { status: number; json: unknown } = { status: 428, json: { error: 'authorization_pending' } }) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    calls.push(url);
    seen.push(url);
    const answer = url.endsWith('/device/code') ? device : token;
    if (answer instanceof Error) throw answer;
    if (answer === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), { once: true });
      });
    }
    return new Response(JSON.stringify(answer.json), { status: answer.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const DEVICE_ANSWER = {
  device_code: 'DC-geheim-123', user_code: 'WDJB-MJHT', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 1,
};

let base: string;
let session: SessionDir;
let lines: string[];
let fakes: FakeGoogle[];
let made: ProgramGoogleSignIns[];

async function google(options: FakeGoogleOptions = {}): Promise<FakeGoogle> {
  const fake = await startFakeGoogle(options);
  fakes.push(fake);
  return fake;
}

function signIns(over: Partial<ConstructorParameters<typeof ProgramGoogleSignIns>[0]> = {}): ProgramGoogleSignIns {
  const signins = new ProgramGoogleSignIns({ session, fetchImpl: quick, log: (line) => lines.push(line), times: TIMES, ...over });
  made.push(signins);
  return signins;
}

/** Until the sign-in no longer waits. */
async function settled(signins: ProgramGoogleSignIns, id: string): Promise<void> {
  await vi.waitFor(() => expect(signins.state(id).phase).not.toBe('waiting'), { timeout: 15_000, interval: 25 });
}

async function openError(call: () => unknown): Promise<OpenError> {
  const error = await Promise.resolve().then(call).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(OpenError);
  return error as OpenError;
}

/** Every file under `dir` that holds anything of the access or the client secret, relative to `dir`. */
function secretFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(String)
    .filter((name) => fs.statSync(path.join(dir, name)).isFile())
    .filter((name) => {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      return SECRET_MARKS.some((mark) => text.includes(mark));
    })
    .sort();
}

function folders(): string[] {
  return fs.readdirSync(session.path).filter((name) => name !== 'pid').sort();
}

let consoleCalls: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-gsignin-'));
  session = SessionDir.create(base, process.pid);
  lines = [];
  fakes = [];
  made = [];
  seen = [];
  asked = [];
  vi.stubGlobal('fetch', () => {
    throw new Error('no test of this file may reach the network through the global fetch');
  });
  consoleCalls = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const signins of made) await signins.stop();
  for (const fake of fakes) await fake.close();
  vi.unstubAllGlobals();
  // The text window is the only place a line goes (log); nothing goes to the console.
  for (const spy of consoleCalls) expect(spy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  session.removeSync();
  fs.rmSync(base, { recursive: true, force: true });
});

// A sign-in at the stand-in waits Google's interval of 1 s per question: the tests that run several take a few seconds.
describe('ProgramGoogleSignIns', { timeout: 30_000 }, () => {
  it('reports waiting, then signed_in once the token is there', async () => {
    const g = await google({ device: { pendingPolls: 1 } });
    const signins = signIns({ endpoints: g.endpoints });
    const before = Date.now();
    const started = await signins.start({ ...TEST_CLIENT });
    const after = Date.now();
    expect(Object.keys(started)).toEqual(['signInId', 'userCode', 'verificationUrl', 'expiresAt']);
    expect(started).toMatchObject({ userCode: 'WDJB-MJHT', verificationUrl: 'https://www.google.com/device' });
    const id = started.signInId;
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    // The waiting ends at min(Google's 1800 s, the program's limit of 60 s); the page reads when.
    expect(started.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(started.expiresAt)).toBeGreaterThanOrEqual(before + 60_000);
    expect(Date.parse(started.expiresAt)).toBeLessThanOrEqual(after + 60_000);
    expect(signins.state(id)).toEqual({ phase: 'waiting', code: null });
    expect((await openError(() => signins.configFileOf(id))).code).toBe('gdrive_signin_not_found');
    // Nothing is in the session folder while it waits.
    expect(folders()).toEqual([]);

    await settled(signins, id);
    expect(signins.state(id)).toEqual({ phase: 'signed_in', code: null });
    const file = signins.configFileOf(id);
    expect(file).toBe(path.join(session.path, id, 'rclone.conf'));
    const section = parseConfig(fs.readFileSync(file, 'utf8')).ziel!;
    expect(Object.keys(section)).toEqual(['type', 'client_id', 'client_secret', 'scope', 'token', 'use_trash', 'stop_on_upload_limit']);
    expect(section).toMatchObject({
      type: 'drive', client_id: TEST_CLIENT.clientId, client_secret: TEST_CLIENT.clientSecret, scope: 'drive.file', use_trash: 'false',
      stop_on_upload_limit: 'true',
    });
    expect(JSON.parse(section.token!)).toMatchObject({ access_token: 'A1', token_type: 'Bearer', refresh_token: 'R0' });
    // One answer authorization_pending, then the access: the device flow, never anything else of Google's.
    expect(g.tokenRequests.map((request) => request.grant)).toEqual([GRANT, GRANT]);
    expect(new Set(seen)).toEqual(new Set([g.endpoints.deviceCodeUrl, g.endpoints.tokenUrl]));
    expect(lines).toEqual([]);
    // An id nobody gave out.
    expect(signins.state('0123456789abcdef')).toEqual({ phase: 'failed', code: 'gdrive_signin_not_found' });
  });

  it('hands the page the code to type and Google\'s page, never the device code', async () => {
    // A device code of its own, and fields Google might add one day: none of them reaches the answer or the state.
    const { fetchImpl } = stub({ status: 200, json: { ...DEVICE_ANSWER, qr_code: 'DC-geheim-123', extra: 'x' } });
    const signins = signIns({ fetchImpl });
    const started = await signins.start(TEST_CLIENT);
    expect(Object.keys(started)).toEqual(['signInId', 'userCode', 'verificationUrl', 'expiresAt']);
    expect(started).toMatchObject({ userCode: 'WDJB-MJHT', verificationUrl: 'https://www.google.com/device' });
    const said = JSON.stringify([started, signins.state(started.signInId), lines]);
    expect(said).not.toContain('DC-geheim');
    expect(said).not.toContain(TEST_CLIENT.clientSecret);
    expect(Object.keys(signins.state(started.signInId))).toEqual(['phase', 'code']);
  });

  it('reports failed with the code of the device flow', async () => {
    // While it waits: each end of Google, its code in the state, one line with its kind (and Google's name, F11).
    const waiting: [string, FakeGoogleOptions, Record<string, string>, string, string][] = [
      ['denied', { device: { pendingPolls: 0, end: 'denied' } }, TEST_CLIENT, 'gdrive_signin_denied', 'denied (access_denied)'],
      ['expired', { device: { pendingPolls: 0, end: 'expired' } }, TEST_CLIENT, 'gdrive_signin_timed_out', 'expired (expired_token)'],
      ['wrong secret', { device: { pendingPolls: 0 } }, { clientId: TEST_CLIENT.clientId, clientSecret: WRONG_SECRET }, 'gdrive_client_refused',
        'client_refused (invalid_client)'],
    ];
    for (const [name, options, client, code, kind] of waiting) {
      lines.length = 0;
      const g = await google(options);
      const signins = signIns({ endpoints: g.endpoints });
      const { signInId } = await signins.start(client);
      await settled(signins, signInId);
      expect(signins.state(signInId), name).toEqual({ phase: 'failed', code });
      expect(lines, name).toEqual([texts.googleSignInFailed(kind)]);
      expect((await openError(() => signins.configFileOf(signInId))).code, name).toBe('gdrive_signin_not_found');
      expect(folders(), name).toEqual([]);
    }

    // The program's own limit (shorter than Google's): expired, without a name of Google.
    lines.length = 0;
    const slow = await google({ device: { pendingPolls: 1000 } });
    const limited = signIns({ endpoints: slow.endpoints, times: { ...TIMES, signInMs: 1500 } });
    const late = await limited.start(TEST_CLIENT);
    await settled(limited, late.signInId);
    expect(limited.state(late.signInId)).toEqual({ phase: 'failed', code: 'gdrive_signin_timed_out' });
    expect(lines).toEqual([texts.googleSignInFailed('expired')]);

    // An answer of Google the program cannot read: bad_answer, with Google's name when it gave one.
    for (const [token, kind] of [
      [{ status: 200, json: { access_token: 'A1' } }, 'bad_answer'],
      [{ status: 400, json: { error: 'invalid_scope', error_description: 'geheim-123' } }, 'bad_answer (invalid_scope)'],
    ] as const) {
      lines.length = 0;
      const signins = signIns({ fetchImpl: stub({ status: 200, json: DEVICE_ANSWER }, token).fetchImpl });
      const { signInId } = await signins.start(TEST_CLIENT);
      await settled(signins, signInId);
      expect(signins.state(signInId), kind).toEqual({ phase: 'failed', code: 'gdrive_signin_failed' });
      expect(lines, kind).toEqual([texts.googleSignInFailed(kind)]);
    }

    // At the start: the start itself answers the code, with its line; nothing of it is kept.
    const desktop = await google({ clientType: 'desktop' });
    const starts: [string, Partial<ConstructorParameters<typeof ProgramGoogleSignIns>[0]>, Record<string, string>, string, string][] = [
      ['desktop', { endpoints: desktop.endpoints }, TEST_CLIENT, 'gdrive_client_wrong_type', 'client_wrong_type (invalid_client)'],
      ['unknown', { endpoints: desktop.endpoints }, { clientId: '999999999999-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com', clientSecret: TEST_CLIENT.clientSecret },
        'gdrive_client_not_found', 'client_not_found (invalid_client)'],
      ['no network', { fetchImpl: stub(new TypeError('fetch failed: geheim-123')).fetchImpl }, TEST_CLIENT, 'gdrive_unreachable', 'unreachable'],
      ['busy', { fetchImpl: stub({ status: 403, json: { error: 'rate_limit_exceeded' } }).fetchImpl }, TEST_CLIENT, 'gdrive_unreachable',
        'unreachable (rate_limit_exceeded)'],
      ['bad answer', { fetchImpl: stub({ status: 200, json: { user_code: 'WDJB-MJHT' } }).fetchImpl }, TEST_CLIENT, 'gdrive_signin_failed', 'bad_answer'],
      ['bad page', { fetchImpl: stub({ status: 200, json: { ...DEVICE_ANSWER, verification_url: 'https://example.com/device' } }).fetchImpl }, TEST_CLIENT,
        'gdrive_signin_failed', 'bad_page'],
    ];
    for (const [name, over, client, code, kind] of starts) {
      lines.length = 0;
      const signins = signIns(over);
      const refused = await openError(() => signins.start(client));
      expect([refused.code, refused.field], name).toEqual([code, undefined]);
      expect(lines, name).toEqual([texts.googleSignInFailed(kind)]);
      expect(folders(), name).toEqual([]);
    }
    expect(lines.join('\n')).not.toContain('geheim-123');
  });

  it('reports gdrive_signin_failed when the program cannot write the file of the sign-in', async () => {
    // Not Google's: an error that is no DeviceFlowError ends the state as the app's sign-ins do; the line names only its
    // fixed word, never the text of the error.
    const g = await google({ device: { pendingPolls: 0 } });
    const signins = signIns({ endpoints: g.endpoints });
    vi.spyOn(session, 'writeSecret').mockImplementation(() => {
      throw new Error('EACCES geheim-123');
    });
    const { signInId } = await signins.start(TEST_CLIENT);
    await settled(signins, signInId);
    expect(signins.state(signInId)).toEqual({ phase: 'failed', code: 'gdrive_signin_failed' });
    expect(lines).toEqual([texts.googleSignInFailed('internal_error')]);
    expect(lines.join('\n')).not.toContain('geheim-123');
    expect((await openError(() => signins.configFileOf(signInId))).code).toBe('gdrive_signin_not_found');
    expect(folders()).toEqual([]);
  });

  it('answers timed_out when Google does not answer the start in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fetchImpl, calls } = stub('hang');
    const signins = signIns({ fetchImpl });
    const refused = openError(() => signins.start(TEST_CLIENT));
    await vi.advanceTimersByTimeAsync(GDRIVE_REQUEST_MS);
    expect((await refused).code).toBe('timed_out');
    expect(calls).toEqual([GOOGLE_ENDPOINTS.deviceCodeUrl]);
    expect(lines).toEqual([texts.googleSignInFailed('timed_out')]);
  });

  it('keeps the Google sign-in in its session folder only', async () => {
    const g = await google({ device: { pendingPolls: 0 } });
    const signins = signIns({ endpoints: g.endpoints });
    const { signInId } = await signins.start(TEST_CLIENT);
    await settled(signins, signInId);
    const file = signins.configFileOf(signInId);
    // The access and the client secret lie in the sign-in's file under its id, and in no other file of the session folder,
    // nor anywhere else under the test's folder.
    expect(secretFiles(session.path)).toEqual([path.join(signInId, 'rclone.conf')]);
    expect(secretFiles(base)).toEqual([path.relative(base, file)]);
    expect(fs.readdirSync(path.join(session.path, signInId))).toEqual(['rclone.conf']);
    // Nothing of them in a line, a state or an error.
    const said = JSON.stringify([lines, signins.state(signInId)]);
    for (const secret of [TEST_CLIENT.clientSecret, 'A1', 'R0', 'DC1']) expect(said).not.toContain(secret);

    // drop: its folder goes.
    await signins.drop(signInId);
    expect(secretFiles(session.path)).toEqual([]);
    expect(folders()).toEqual([]);
    expect((await openError(() => signins.configFileOf(signInId))).code).toBe('gdrive_signin_not_found');

    // stop, the program's end: every folder of a sign-in goes, a finished one too, and one that waits ends.
    const kept = await signins.start(TEST_CLIENT);
    await settled(signins, kept.signInId);
    const waits = await google({ device: { pendingPolls: 1000 } });
    const other = signIns({ endpoints: waits.endpoints });
    const waiting = await other.start(TEST_CLIENT);
    expect(secretFiles(session.path)).toEqual([path.join(kept.signInId, 'rclone.conf')]);
    await Promise.all([signins.stop(), other.stop()]);
    expect(secretFiles(session.path)).toEqual([]);
    expect(folders()).toEqual([]);
    expect(signins.state(kept.signInId)).toEqual({ phase: 'failed', code: 'gdrive_signin_not_found' });
    expect(other.state(waiting.signInId)).toEqual({ phase: 'failed', code: 'gdrive_signin_not_found' });
    expect((await openError(() => signins.configFileOf(kept.signInId))).code).toBe('gdrive_signin_not_found');
    // After stop nothing starts any more.
    expect((await openError(() => signins.start(TEST_CLIENT))).code).toBe('gdrive_signin_not_found');

    // A crash: the program never stopped; the next start of the program removes the folder of the session it left.
    const crashed = SessionDir.create(base, 4_000_001);
    const leftBehind = signIns({ session: crashed, endpoints: g.endpoints });
    const lost = await leftBehind.start(TEST_CLIENT);
    await settled(leftBehind, lost.signInId);
    expect(secretFiles(crashed.path)).toEqual([path.join(lost.signInId, 'rclone.conf')]);
    const next = SessionDir.create(base, process.pid);
    expect(removeLeftovers(base, next.path, (pid) => pid !== 4_000_001).removed).toContain(path.basename(crashed.path));
    expect(secretFiles(base)).toEqual([]);
    next.removeSync();
    expect(lines).toEqual([]);
  });

  it('refuses a client of the wrong form before it asks Google', async () => {
    const { fetchImpl, calls } = stub({ status: 200, json: DEVICE_ANSWER });
    const signins = signIns({ fetchImpl });
    const running = await signins.start(TEST_CLIENT);
    expect(calls).toHaveLength(1);
    const cases: [unknown, string][] = [
      ['abc', 'clientId'],
      [null, 'clientId'],
      [{ clientId: 'abc', clientSecret: TEST_CLIENT.clientSecret }, 'clientId'],
      [{ clientSecret: TEST_CLIENT.clientSecret }, 'clientId'],
      [{ clientId: TEST_CLIENT.clientId, clientSecret: 'kurz' }, 'clientSecret'],
      [{ clientId: TEST_CLIENT.clientId }, 'clientSecret'],
      [{ clientId: TEST_CLIENT.clientId, clientSecret: 'GOCSPX-mit leerzeichen-0123' }, 'clientSecret'],
    ];
    for (const [client, field] of cases) {
      const refused = await openError(() => signins.start(client));
      expect([refused.code, refused.field], JSON.stringify(client)).toEqual(['invalid_input', field]);
      // The message names the field, never what was typed.
      expect(refused.message).toBe(`open: invalid_input (${field})`);
    }
    // Google was not asked, nothing was logged, and the sign-in that waits goes on waiting.
    expect(calls).toHaveLength(1);
    expect(lines).toEqual([]);
    expect(signins.state(running.signInId)).toEqual({ phase: 'waiting', code: null });
  });

  it('ends a waiting sign-in at a new start and keeps a finished one', async () => {
    const g = await google({ device: { pendingPolls: 0 } });
    const signins = signIns({ endpoints: g.endpoints });
    const done = await signins.start(TEST_CLIENT);
    await settled(signins, done.signInId);
    const file = signins.configFileOf(done.signInId);

    const waits = await google({ device: { pendingPolls: 1000 } });
    const other = signIns({ endpoints: waits.endpoints });
    const first = await other.start(TEST_CLIENT);
    const second = await other.start(TEST_CLIENT);
    expect(second.signInId).not.toBe(first.signInId);
    expect(other.state(first.signInId)).toEqual({ phase: 'failed', code: 'gdrive_signin_not_found' });
    expect(other.state(second.signInId)).toEqual({ phase: 'waiting', code: null });
    // The one before asks Google no more: from the second start on, only the second one's device code (DC2 of the stand-in)
    // reaches the token address.
    const from = asked.length;
    await vi.waitFor(() => expect(asked.slice(from).filter((code) => code === 'DC2').length).toBeGreaterThanOrEqual(2), { timeout: 10_000, interval: 25 });
    expect(asked.slice(from)).not.toContain('DC1');
    expect(waits.requests.filter((request) => request.endsWith('/device/code'))).toHaveLength(2);

    // A finished sign-in has nothing left to end: a new start leaves it usable, with its file.
    await signins.start(TEST_CLIENT);
    expect(signins.state(done.signInId)).toEqual({ phase: 'signed_in', code: null });
    expect(signins.configFileOf(done.signInId)).toBe(file);

    // drop of a waiting one ends it; an id it does not know is nothing.
    await other.drop(second.signInId);
    expect(other.state(second.signInId)).toEqual({ phase: 'failed', code: 'gdrive_signin_not_found' });
    await other.drop('0123456789abcdef');
    expect(lines).toEqual([]);
  });

  it('has no endpoints unless a test gives them', async () => {
    const { fetchImpl, calls } = stub(new TypeError('fetch failed'));
    const signins = new ProgramGoogleSignIns({ session, fetchImpl, log: (line) => lines.push(line) });
    made.push(signins);
    await openError(() => signins.start(TEST_CLIENT));
    expect(calls).toEqual([GOOGLE_ENDPOINTS.deviceCodeUrl]);
    // The program makes its sign-ins without addresses and without a network of a test (main.ts, core.ts).
    for (const file of ['main.ts', 'core.ts']) {
      const text = fs.readFileSync(path.join(import.meta.dirname, file), 'utf8');
      expect(text, file).not.toMatch(/\bendpoints\b|\bnetwork\b|fetchImpl/);
    }
  });
});

describe.skipIf(process.platform === 'win32')('ProgramGoogleSignIns on Linux and macOS (Windows: the user\'s temp folder is private)', { timeout: 30_000 }, () => {
  it('writes the file of a Google sign-in 0600 in a folder 0700', async () => {
    const g = await google({ device: { pendingPolls: 0 } });
    const signins = signIns({ endpoints: g.endpoints });
    const { signInId } = await signins.start(TEST_CLIENT);
    await settled(signins, signInId);
    const file = signins.configFileOf(signInId);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });
});
