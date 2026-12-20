import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { GoogleSignInStartResponse, ProgramOpenResponse, ProgramSignInState, ProgramState } from '../../server/src/api-types.ts';
import { SECURITY_HEADERS } from '../../server/src/http/guards.ts';
import { PROGRAM_KEY_MS } from '../../server/src/limits.ts';
import type { ProgramCore } from './core.ts';
import { ProgramEvents } from './events.ts';
import { OpenError } from './open-target.ts';
import { startProgramServer, type ProgramServer } from './server.ts';
import { textsFor } from './texts.ts';

// The program's own lines in German: no test depends on the language of the machine.
const texts = textsFor('de');

// The program's server with a stand-in for its core, asked over real HTTP on 127.0.0.1.

const KEY = 'S3hr-geheimer_Schluessel-0123456789abcdefghi';
const PAGE = '<!doctype html><title>Programm</title>';
const STATE: ProgramState = { version: '1.2.3', open: null, restoring: null, lastRun: null };
const SIGN_IN_ID = '0123456789abcdef';
const LOGIN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=b15665d9-eda6-4092-8539-0eec376afd59&state=Zustand_1';
const OPENED: ProgramOpenResponse = { targetId: 'a1b2c3d4e5f60718', name: 'Fotos', kind: 'sftp', firstHostKeys: ['SHA256:abc'] };

interface FakeCore {
  events: ProgramEvents;
  state: Mock<() => ProgramState>;
  open: Mock<(input: unknown, signal?: AbortSignal) => Promise<ProgramOpenResponse>>;
  opened: Mock<() => null>;
  quit: Mock<() => boolean>;
  signIns: {
    start: Mock<() => Promise<{ signInId: string; loginUrl: string }>>;
    state: Mock<(id: string) => ProgramSignInState>;
    drop: Mock<(id: string) => Promise<void>>;
  };
  googleSignIns: {
    start: Mock<(client: unknown) => Promise<GoogleSignInStartResponse>>;
    state: Mock<(id: string) => ProgramSignInState>;
    drop: Mock<(id: string) => Promise<void>>;
  };
}

const GOOGLE_STARTED: GoogleSignInStartResponse = {
  signInId: SIGN_IN_ID, userCode: 'WDJB-MJHT', verificationUrl: 'https://www.google.com/device', expiresAt: '2026-12-03T10:15:00.000Z',
};
const GOOGLE_CLIENT = { clientId: '123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com', clientSecret: 'GOCSPX-MadeUp-Secret-0001' };

let webDir: string;
let core: FakeCore;
let servers: ProgramServer[];
let lines: string[];
let onQuit: Mock<() => void>;
let onConnected: Mock<(url: string) => void>;
let clock: number;

beforeEach(() => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-program-web-'));
  fs.writeFileSync(path.join(webDir, 'program.html'), PAGE);
  fs.mkdirSync(path.join(webDir, 'assets'));
  fs.writeFileSync(path.join(webDir, 'assets', 'app-1234.js'), 'console.log(1);');
  core = {
    events: new ProgramEvents(),
    state: vi.fn(() => STATE),
    open: vi.fn(async () => OPENED),
    opened: vi.fn(() => null),
    quit: vi.fn(() => true),
    signIns: {
      start: vi.fn(async () => ({ signInId: SIGN_IN_ID, loginUrl: LOGIN_URL })),
      state: vi.fn((): ProgramSignInState => ({ phase: 'waiting', code: null })),
      drop: vi.fn(async () => {}),
    },
    googleSignIns: {
      start: vi.fn(async () => GOOGLE_STARTED),
      state: vi.fn((): ProgramSignInState => ({ phase: 'waiting', code: null })),
      drop: vi.fn(async () => {}),
    },
  };
  servers = [];
  lines = [];
  onQuit = vi.fn();
  onConnected = vi.fn();
  clock = 1_000_000;
});

afterEach(async () => {
  for (const server of servers) await server.close();
  fs.rmSync(webDir, { recursive: true, force: true });
});

async function start(key = KEY): Promise<ProgramServer> {
  const server = await startProgramServer(core as unknown as ProgramCore, {
    key, webDir, log: (line) => lines.push(line), onQuit, onConnected, now: () => clock,
  });
  servers.push(server);
  return server;
}

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }

/** A request with exactly these headers (Host as given, else 127.0.0.1:<port>), the body as sent. */
function send(
  server: ProgramServer, method: string, target: string, headers: Record<string, string> = {}, body?: string,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: server.port, method, path: target, headers: { host: `127.0.0.1:${server.port}`, ...headers }, agent: false },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          text += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }));
      },
    );
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function json(answer: Answer): unknown {
  return JSON.parse(answer.body);
}

/** Trades the key for the cookie and returns the Cookie header to send. */
async function login(server: ProgramServer, key = KEY): Promise<string> {
  const answer = await send(server, 'GET', `/?k=${key}`);
  expect(answer.status).toBe(303);
  const cookie = answer.headers['set-cookie']?.[0];
  expect(cookie).toBeDefined();
  return cookie!.split(';')[0]!;
}

const CHANGING = { 'x-ub-request': '1', 'content-type': 'application/json' };
const OPEN_BODY = JSON.stringify({ kind: 'folder', name: null, path: '/x', secret: 'geheim', repoId: null });

describe('startProgramServer', () => {
  it('refuses requests without the cookie, the header or the host 127.0.0.1', async () => {
    const server = await start();
    // The key under another name uses nothing up: it still trades afterwards.
    for (const host of ['localhost:' + server.port, 'evil.example:' + server.port]) {
      const refused = await send(server, 'GET', `/?k=${KEY}`, { host });
      expect([refused.status, refused.headers['set-cookie']], host).toEqual([421, undefined]);
    }
    expect(onConnected).not.toHaveBeenCalled();
    const cookie = await login(server);

    expect(await send(server, 'GET', '/api/program/state').then(json)).toEqual({ error: { code: 'not_logged_in' } });
    expect((await send(server, 'GET', '/api/program/state')).status).toBe(401);
    const noHeader = await send(server, 'POST', '/api/program/open', { cookie, 'content-type': 'application/json' }, OPEN_BODY);
    expect([noHeader.status, json(noHeader)]).toEqual([403, { error: { code: 'missing_request_header' } }]);
    // Without the cookie, a changing request without the header is refused for the header first.
    const neither = await send(server, 'POST', '/api/program/open', { 'content-type': 'application/json' }, OPEN_BODY);
    expect(neither.status).toBe(403);

    // DNS rebinding: a page of another site under a name that points to 127.0.0.1, or another port.
    for (const host of ['localhost:' + server.port, 'evil.example:' + server.port, '127.0.0.1:1', '127.0.0.1', `127.0.0.1:${server.port}.evil.example`]) {
      for (const [method, target, body] of [['POST', '/api/program/open', OPEN_BODY], ['GET', '/api/program/state', undefined], ['GET', `/?k=${KEY}`, undefined]] as const) {
        const refused = await send(server, method, target, { ...CHANGING, cookie, host }, body);
        expect([refused.status, json(refused)], `${host} ${method} ${target}`).toEqual([421, { error: { code: 'host_not_allowed' } }]);
        expect(refused.headers['set-cookie'], host).toBeUndefined();
      }
    }
    // A page of another site that sends the header after the browser asked first (it never does here).
    for (const origin of ['http://evil.example', `http://localhost:${server.port}`, 'null', `https://127.0.0.1:${server.port}`]) {
      const refused = await send(server, 'POST', '/api/program/open', { ...CHANGING, cookie, origin }, OPEN_BODY);
      expect([refused.status, json(refused)], origin).toEqual([421, { error: { code: 'host_not_allowed' } }]);
    }
    expect(core.open).not.toHaveBeenCalled();

    const opened = await send(server, 'POST', '/api/program/open', { ...CHANGING, cookie, origin: `http://127.0.0.1:${server.port}` }, OPEN_BODY);
    expect([opened.status, json(opened)]).toEqual([200, OPENED]);
    expect(core.open).toHaveBeenCalledTimes(1);
    expect(core.open.mock.calls[0]![0]).toEqual(JSON.parse(OPEN_BODY));
  });

  it('trades the one-time key for a cookie once', async () => {
    const server = await start();
    // A wrong key, of the same length and of another, gives the page and no cookie.
    for (const key of [`${KEY.slice(0, -1)}X`, 'kurz', '', `${KEY}x`]) {
      const wrong = await send(server, 'GET', `/?k=${encodeURIComponent(key)}`);
      expect([wrong.status, wrong.body], key).toEqual([200, PAGE]);
      expect(wrong.headers['set-cookie'], key).toBeUndefined();
    }
    expect(onConnected).not.toHaveBeenCalled();

    const traded = await send(server, 'GET', `/?k=${KEY}`);
    expect(traded.status).toBe(303);
    expect(traded.headers.location).toBe('/');
    expect(traded.headers['set-cookie']).toHaveLength(1);
    expect(traded.headers['set-cookie']![0]).toMatch(new RegExp(`^ub_program_${server.port}=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=/$`));
    expect(onConnected).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:${server.port}/`);
    const cookie = traded.headers['set-cookie']![0]!.split(';')[0]!;
    expect((await send(server, 'GET', '/api/program/state', { cookie })).status).toBe(200);

    // Used once: the second time the page, no cookie, no second call.
    const again = await send(server, 'GET', `/?k=${KEY}`);
    expect([again.status, again.body]).toEqual([200, PAGE]);
    expect(again.headers['set-cookie']).toBeUndefined();
    // Also not on another page of the program.
    expect((await send(server, 'GET', `/andere/seite?k=${KEY}`)).headers['set-cookie']).toBeUndefined();
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it('refuses the key after ten minutes', async () => {
    const late = await start();
    clock += PROGRAM_KEY_MS;
    const refused = await send(late, 'GET', `/?k=${KEY}`);
    expect([refused.status, refused.body]).toEqual([200, PAGE]);
    expect(refused.headers['set-cookie']).toBeUndefined();
    expect(onConnected).not.toHaveBeenCalled();

    // A millisecond before, it still counts.
    const inTime = await start();
    clock += PROGRAM_KEY_MS - 1;
    expect((await send(inTime, 'GET', `/?k=${KEY}`)).status).toBe(303);
  });

  it('names its cookie after its port', async () => {
    const one = await start();
    const two = await start();
    expect(two.port).not.toBe(one.port);
    const cookie = await login(one);
    expect(cookie.startsWith(`ub_program_${one.port}=`)).toBe(true);
    const value = cookie.slice(cookie.indexOf('=') + 1);

    // The same value under the name of another port; the cookie of the other program.
    for (const other of [`ub_program_${one.port + 1}=${value}`, `ub_program_${two.port}=${value}`, `ub_program_${one.port}=${value}x`]) {
      const refused = await send(one, 'GET', '/api/program/state', { cookie: other });
      expect([refused.status, json(refused)], other).toEqual([401, { error: { code: 'not_logged_in' } }]);
    }
    expect((await send(two, 'GET', '/api/program/state', { cookie })).status).toBe(401);
    expect((await send(one, 'GET', '/api/program/state', { cookie: `andere=1; ${cookie}` })).status).toBe(200);
  });

  it('listens on 127.0.0.1 only, at a port of its own', async () => {
    const one = await start();
    const two = await start();
    for (const server of [one, two]) {
      const address = server.app.server.address();
      expect(address).toMatchObject({ address: '127.0.0.1', family: 'IPv4', port: server.port });
      expect(server.port).toBeGreaterThan(0);
      expect(server.url).toBe(`http://127.0.0.1:${server.port}/`);
    }
    expect(one.port).not.toBe(two.port);
  });

  it('sends the security headers of the app', async () => {
    const server = await start();
    const cookie = await login(server);
    const answers = {
      page: await send(server, 'GET', '/'),
      asset: await send(server, 'GET', '/assets/app-1234.js'),
      state: await send(server, 'GET', '/api/program/state', { cookie }),
      refusedHost: await send(server, 'GET', '/api/program/state', { cookie, host: 'evil.example' }),
      refusedCookie: await send(server, 'GET', '/api/program/state'),
      missing: await send(server, 'GET', '/api/program/nichts', { cookie }),
    };
    for (const [name, answer] of Object.entries(answers)) {
      for (const [header, value] of Object.entries(SECURITY_HEADERS)) expect(answer.headers[header], `${name} ${header}`).toBe(value);
    }
    expect(answers.page.body).toBe(PAGE);
    expect(answers.asset.body).toBe('console.log(1);');
    for (const name of ['state', 'refusedHost', 'refusedCookie', 'missing'] as const) {
      expect(answers[name].headers['cache-control'], name).toBe('no-store');
    }
    expect(answers.page.headers['cache-control']).not.toBe('no-store');
    expect([answers.missing.status, json(answers.missing)]).toEqual([404, { error: { code: 'not_found' } }]);
  });

  it('answers internal_error without the message of the error', async () => {
    const server = await start();
    const cookie = await login(server);
    core.state.mockImplementation(() => {
      throw new Error('C:\\Users\\x\\geheim');
    });
    const failed = await send(server, 'GET', '/api/program/state', { cookie });
    expect([failed.status, json(failed)]).toEqual([500, { error: { code: 'internal_error' } }]);
    expect(failed.body).not.toContain('Users');
    expect(lines).toEqual([texts.error('GET /api/program/state', 'Error')]);

    // A body the parser refuses: invalid_input, nothing logged, nothing of the body in the answer.
    const malformed = await send(server, 'POST', '/api/program/open', { ...CHANGING, cookie }, '{"secret": "geheim-1"');
    expect([malformed.status, json(malformed)]).toEqual([400, { error: { code: 'invalid_input' } }]);
    expect(lines).toHaveLength(1);
    expect(core.open).not.toHaveBeenCalled();
  });

  it('answers the state the page needs only with the cookie', async () => {
    const server = await start();
    for (const target of ['/api/state', '/api/program/state', '/api/events']) {
      expect((await send(server, 'GET', target)).status, target).toBe(401);
    }
    const cookie = await login(server);
    expect(json(await send(server, 'GET', '/api/state', { cookie }))).toEqual({
      setupDone: true, setupCodeNeeded: false, loggedIn: true, demo: false, username: null, version: '1.2.3',
      backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true, connectAllowed: false, connectHint: false, assistantOpen: false,
    });
    expect(json(await send(server, 'GET', '/api/program/state', { cookie }))).toEqual(STATE);
  });

  it('opens a target and answers its name, kind and first host keys', async () => {
    const server = await start();
    const cookie = await login(server);
    const opened = await send(server, 'POST', '/api/program/open', { ...CHANGING, cookie }, OPEN_BODY);
    expect([opened.status, json(opened)]).toEqual([200, OPENED]);
    expect(core.open.mock.calls[0]![1]).toBeInstanceOf(AbortSignal);

    for (const [error, status, body] of [
      [new OpenError('invalid_input', 'host'), 400, { error: { code: 'invalid_input', field: 'host' } }],
      [new OpenError('path_not_found'), 404, { error: { code: 'path_not_found' } }],
      [new OpenError('timed_out'), 504, { error: { code: 'timed_out' } }],
      [new OpenError('target_wrong_password'), 409, { error: { code: 'target_wrong_password' } }],
      [new OpenError('program_busy'), 409, { error: { code: 'program_busy' } }],
      [new OpenError('internal_error'), 409, { error: { code: 'internal_error' } }],
    ] as const) {
      core.open.mockRejectedValueOnce(error);
      const refused = await send(server, 'POST', '/api/program/open', { ...CHANGING, cookie }, OPEN_BODY);
      expect([refused.status, json(refused)], error.code).toEqual([status, body]);
    }
    expect(lines).toEqual([]);
  });

  it('starts, reports and drops a sign-in over the routes of the program', async () => {
    const server = await start();
    const base = '/api/program/onedrive/signin';
    // Behind the guard like every route.
    expect((await send(server, 'POST', base, { 'x-ub-request': '1', 'content-type': 'application/json' }, '{}')).status).toBe(401);
    expect((await send(server, 'GET', `${base}/${SIGN_IN_ID}`)).status).toBe(401);
    expect((await send(server, 'DELETE', `${base}/${SIGN_IN_ID}`, { 'x-ub-request': '1' })).status).toBe(401);
    const cookie = await login(server);
    expect((await send(server, 'POST', base, { cookie, 'content-type': 'application/json' }, '{}')).status).toBe(403);
    expect(core.signIns.start).not.toHaveBeenCalled();

    const started = await send(server, 'POST', base, { ...CHANGING, cookie }, '{}');
    expect([started.status, json(started)]).toEqual([200, { signInId: SIGN_IN_ID, loginUrl: LOGIN_URL }]);

    const waiting = await send(server, 'GET', `${base}/${SIGN_IN_ID}`, { cookie });
    expect([waiting.status, json(waiting)]).toEqual([200, { phase: 'waiting', code: null }]);
    expect(core.signIns.state).toHaveBeenLastCalledWith(SIGN_IN_ID);
    core.signIns.state.mockReturnValueOnce({ phase: 'signed_in', code: null });
    expect(json(await send(server, 'GET', `${base}/${SIGN_IN_ID}`, { cookie }))).toEqual({ phase: 'signed_in', code: null });
    core.signIns.state.mockReturnValueOnce({ phase: 'failed', code: 'signin_port_busy' });
    expect(json(await send(server, 'GET', `${base}/${SIGN_IN_ID}`, { cookie }))).toEqual({ phase: 'failed', code: 'signin_port_busy' });

    const dropped = await send(server, 'DELETE', `${base}/${SIGN_IN_ID}`, { 'x-ub-request': '1', cookie });
    expect([dropped.status, dropped.body]).toEqual([204, '']);
    expect(core.signIns.drop).toHaveBeenCalledWith(SIGN_IN_ID);

    // A sign-in that does not start: its code, with the status of the plan.
    for (const [code, status] of [
      ['signin_port_busy', 409], ['signin_code_refused', 409], ['signin_timed_out', 504], ['signin_failed', 500],
      ['signin_not_found', 404], ['onedrive_no_drive', 409],
    ] as const) {
      core.signIns.start.mockRejectedValueOnce(new OpenError(code));
      const refused = await send(server, 'POST', base, { ...CHANGING, cookie }, '{}');
      expect([refused.status, json(refused)], code).toEqual([status, { error: { code } }]);
    }
    // Opening OneDrive before the sign-in is finished (or after Microsoft refused it), and OneDrive not reachable.
    core.open.mockRejectedValueOnce(new OpenError('signin_not_found'));
    const early = await send(server, 'POST', '/api/program/open', { ...CHANGING, cookie }, OPEN_BODY);
    expect([early.status, json(early)]).toEqual([404, { error: { code: 'signin_not_found' } }]);
    core.open.mockRejectedValueOnce(new OpenError('target_unreachable'));
    const away = await send(server, 'POST', '/api/program/open', { ...CHANGING, cookie }, OPEN_BODY);
    expect([away.status, json(away)]).toEqual([409, { error: { code: 'target_unreachable' } }]);
    // Nothing of a sign-in in the text window.
    expect(lines).toEqual([]);
  });

  it('starts, reports and drops a Google sign-in over the routes of the program', async () => {
    const server = await start();
    const base = '/api/program/gdrive/signin';
    const body = JSON.stringify(GOOGLE_CLIENT);
    // Behind the guard like every route: the cookie, the request header, the origin.
    expect((await send(server, 'POST', base, CHANGING, body)).status).toBe(401);
    expect((await send(server, 'GET', `${base}/${SIGN_IN_ID}`)).status).toBe(401);
    expect((await send(server, 'DELETE', `${base}/${SIGN_IN_ID}`, { 'x-ub-request': '1' })).status).toBe(401);
    const cookie = await login(server);
    expect((await send(server, 'POST', base, { cookie, 'content-type': 'application/json' }, body)).status).toBe(403);
    expect((await send(server, 'POST', base, { ...CHANGING, cookie, origin: 'http://evil.example' }, body)).status).toBe(421);
    expect(core.googleSignIns.start).not.toHaveBeenCalled();

    // The client goes to the sign-ins as it came; the answer is the code to type and Google's page.
    const started = await send(server, 'POST', base, { ...CHANGING, cookie }, body);
    expect([started.status, json(started)]).toEqual([201, GOOGLE_STARTED]);
    expect(core.googleSignIns.start).toHaveBeenCalledExactlyOnceWith(GOOGLE_CLIENT);

    const waiting = await send(server, 'GET', `${base}/${SIGN_IN_ID}`, { cookie });
    expect([waiting.status, json(waiting)]).toEqual([200, { phase: 'waiting', code: null }]);
    expect(core.googleSignIns.state).toHaveBeenLastCalledWith(SIGN_IN_ID);
    for (const state of [
      { phase: 'signed_in', code: null }, { phase: 'failed', code: 'gdrive_signin_denied' }, { phase: 'failed', code: 'gdrive_signin_timed_out' },
      { phase: 'failed', code: 'gdrive_client_refused' }, { phase: 'failed', code: 'gdrive_signin_failed' },
      { phase: 'failed', code: 'gdrive_signin_not_found' },
    ] as ProgramSignInState[]) {
      core.googleSignIns.state.mockReturnValueOnce(state);
      const answer = await send(server, 'GET', `${base}/${SIGN_IN_ID}`, { cookie });
      expect([answer.status, json(answer)], JSON.stringify(state)).toEqual([200, state]);
    }

    const dropped = await send(server, 'DELETE', `${base}/${SIGN_IN_ID}`, { 'x-ub-request': '1', cookie });
    expect([dropped.status, dropped.body]).toEqual([204, '']);
    expect(core.googleSignIns.drop).toHaveBeenCalledWith(SIGN_IN_ID);
    // The sign-ins at Microsoft were not touched.
    expect(core.signIns.start).not.toHaveBeenCalled();
    expect(core.signIns.drop).not.toHaveBeenCalled();

    // A sign-in that does not start: its code, with the status of the plan.
    for (const [error, status] of [
      [new OpenError('invalid_input', 'clientId'), 400], [new OpenError('invalid_input', 'clientSecret'), 400],
      [new OpenError('gdrive_client_not_found'), 409], [new OpenError('gdrive_client_wrong_type'), 409], [new OpenError('gdrive_unreachable'), 409],
      [new OpenError('timed_out'), 504], [new OpenError('gdrive_signin_failed'), 500], [new OpenError('gdrive_signin_not_found'), 404],
      [new OpenError('internal_error'), 409],
    ] as const) {
      core.googleSignIns.start.mockRejectedValueOnce(error);
      const refused = await send(server, 'POST', base, { ...CHANGING, cookie }, body);
      const expected = error.field === undefined ? { code: error.code } : { code: error.code, field: error.field };
      expect([refused.status, json(refused)], error.message).toEqual([status, { error: expected }]);
    }
    // A body the parser refuses: invalid_input, nothing logged.
    const malformed = await send(server, 'POST', base, { ...CHANGING, cookie }, `{"clientSecret": "${GOOGLE_CLIENT.clientSecret}"`);
    expect([malformed.status, json(malformed)]).toEqual([400, { error: { code: 'invalid_input' } }]);
    // Opening Google Drive: the codes of the plan with their status.
    for (const [code, status] of [
      ['gdrive_signin_not_found', 404], ['path_not_found', 404], ['gdrive_folder_twice', 409], ['gdrive_client_refused', 409],
      ['target_unreachable', 409], ['timed_out', 504],
    ] as const) {
      core.open.mockRejectedValueOnce(new OpenError(code));
      const refused = await send(server, 'POST', '/api/program/open', { ...CHANGING, cookie }, OPEN_BODY);
      expect([refused.status, json(refused)], code).toEqual([status, { error: { code } }]);
    }
    // A failure of the program itself names the route and the error's name, never the client secret it was given.
    core.googleSignIns.start.mockRejectedValueOnce(new Error(`kaputt ${GOOGLE_CLIENT.clientSecret}`));
    const failed = await send(server, 'POST', base, { ...CHANGING, cookie }, body);
    expect([failed.status, json(failed)]).toEqual([500, { error: { code: 'internal_error' } }]);
    expect(lines).toEqual([texts.error(`POST ${base}`, 'Error')]);
    expect(lines.join('\n')).not.toContain(GOOGLE_CLIENT.clientSecret);
  });

  it('stops an opening that runs when the server closes, without a line in the window', async () => {
    const server = await start();
    const cookie = await login(server);
    let signal: AbortSignal | undefined;
    core.open.mockImplementationOnce((_input, given) => {
      signal = given;
      return new Promise((_resolve, reject) => given!.addEventListener('abort', () => reject(given!.reason)));
    });
    const answer = send(server, 'POST', '/api/program/open', { ...CHANGING, cookie }, OPEN_BODY).catch((err: unknown) => err);
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(signal!.aborted).toBe(false);
    await server.close();
    servers = servers.filter((other) => other !== server);
    expect(signal!.aborted).toBe(true);
    await answer;
    expect(lines).toEqual([]);
  });

  it('refuses to quit while a restore runs', async () => {
    const server = await start();
    const cookie = await login(server);
    core.quit.mockReturnValueOnce(false);
    const refused = await send(server, 'POST', '/api/program/quit', { 'x-ub-request': '1', cookie });
    expect([refused.status, json(refused)]).toEqual([409, { error: { code: 'program_busy' } }]);
    expect(onQuit).not.toHaveBeenCalled();

    const quit = await send(server, 'POST', '/api/program/quit', { 'x-ub-request': '1', cookie });
    expect([quit.status, quit.body]).toEqual([204, '']);
    await vi.waitFor(() => expect(onQuit).toHaveBeenCalledTimes(1));
  });

  it('streams the events as the app does and closes while a stream is open', async () => {
    const server = await start();
    const cookie = await login(server);
    const received: string[] = [];
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port: server.port, path: '/api/events', headers: { cookie }, agent: false },
        resolve,
      );
      request.on('error', reject);
      request.end();
    });
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => received.push(chunk));
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    await vi.waitFor(() => expect(received.join('')).toBe('event: run\ndata: null\n\n'));
    core.events.emit({ type: 'changed', what: 'runs' });
    await vi.waitFor(() => expect(received.join('')).toBe('event: run\ndata: null\n\nevent: changed\ndata: {"what":"runs"}\n\n'));

    const ended = new Promise<void>((resolve) => response.on('end', resolve));
    await server.close();
    servers = servers.filter((other) => other !== server);
    await ended;
  });

  it('answers the page for every path outside /api and nothing else for missing files', async () => {
    const server = await start();
    const cookie = await login(server);
    for (const target of ['/', '/ziel/ordner', '/%C3%A4']) {
      const page = await send(server, 'GET', target);
      expect([page.status, page.body], target).toEqual([200, PAGE]);
    }
    expect((await send(server, 'GET', '/assets/fehlt.js')).status).toBe(404);
    expect((await send(server, 'GET', '/fehlt.png')).status).toBe(404);
    for (const target of ['/api/fehlt', '/API/program/state/x', '/%61pi/fehlt']) {
      const missing = await send(server, 'GET', target, { cookie });
      expect([missing.status, json(missing)], target).toEqual([404, { error: { code: 'not_found' } }]);
      expect((await send(server, 'GET', target)).status, target).toBe(401);
    }
  });
});
