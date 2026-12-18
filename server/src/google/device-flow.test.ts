import http from 'node:http';
import type net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GDRIVE_POLL_MIN_MS, GDRIVE_REQUEST_MS, GDRIVE_SLOW_DOWN_MS } from '../limits.ts';
import { type FakeGoogle, type FakeGoogleOptions, startFakeGoogle, TEST_CLIENT } from '../rclone/test-google.test-helper.ts';
import {
  checkClient,
  type DeviceCode,
  DeviceFlowError,
  type DeviceFlowErrorKind,
  DRIVE_FILE_SCOPE,
  GOOGLE_ENDPOINTS,
  type GoogleClient,
  pollToken,
  requestDeviceCode,
  waitForToken,
} from './device-flow.ts';

// The device flow against stood-in answers (every row of the table in the brief of task 5, with the statuses and bodies
// of probes P0 and P3 and the ones Google does not document) and against the stand-in for Google (startFakeGoogle,
// in this process, over plain http). No test reaches Google: the global fetch is replaced by one that throws, and every
// call hands its own fetchImpl in.

/** Node's own fetch, taken before any test replaces the global one. */
const nodeFetch = globalThis.fetch;
/** Every address any fetchImpl of this file was handed, and every request the stand-in got (F17). */
const seen: string[] = [];
const standInRequests: string[] = [];

/** The made-up secrets of this file: the device code, the access, the refresh token, the client secret, a body text. */
const SECRETS = ['DC', 'A1', 'R0', TEST_CLIENT.clientSecret, 'geheim-123'];
const OTHER_SECRET = 'GOCSPX-falsch-falsch-falsch-01';
const GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

const DEVICE_ANSWER = {
  device_code: 'DC1', user_code: 'WDJB-MJHT', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5,
};
const TOKEN_ANSWER = { access_token: 'A1', expires_in: 3599, refresh_token: 'R0', scope: DRIVE_FILE_SCOPE, token_type: 'Bearer' };
const CODE: DeviceCode = { deviceCode: 'DC1', userCode: 'WDJB-MJHT', verificationUrl: 'https://www.google.com/device', expiresInMs: 1_800_000, intervalMs: 5_000 };
const NOW = new Date('2026-12-03T10:00:00.000Z');

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

/** Node's fetch, writing down every address it is handed. */
const viaNode = ((input: string | URL | Request, init?: RequestInit) => {
  seen.push(urlOf(input));
  return nodeFetch(input, init);
}) as typeof fetch;

interface Call {
  url: string;
  init: RequestInit;
  form: URLSearchParams;
}

/** An answer of the stood-in fetch: a status with a body, a thrown error, one that waits for the signal, one that never ends. */
type Canned = { status: number; json?: unknown; text?: string; stream?: ReadableStream<Uint8Array> } | Error | 'hang' | 'deaf';

/** A fetch that answers `answers` in order (the last one again and again) and writes down every call. */
function stub(...answers: Canned[]): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  let next = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    seen.push(url);
    calls.push({ url, init: init ?? {}, form: new URLSearchParams(typeof init?.body === 'string' ? init.body : '') });
    const answer = answers[Math.min(next, answers.length - 1)]!;
    next += 1;
    if (answer instanceof Error) throw answer;
    if (answer === 'deaf') return new Promise<Response>(() => {});
    if (answer === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), { once: true });
      });
    }
    const body = answer.stream ?? answer.text ?? (answer.json === undefined ? null : JSON.stringify(answer.json));
    return new Response(body, { status: answer.status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** The error `work` ends with; fails the test if it ends without one. */
async function failure(work: Promise<unknown>): Promise<DeviceFlowError> {
  try {
    await work;
  } catch (err) {
    expect(err).toBeInstanceOf(DeviceFlowError);
    return err as DeviceFlowError;
  }
  throw new Error('expected a DeviceFlowError');
}

/** Its kind, its fixed message, and none of the made-up secrets in any text of it (never the stack: it holds paths). */
function expectClean(err: DeviceFlowError, kind: DeviceFlowErrorKind, googleError: string | null = null): void {
  expect(err.kind).toBe(kind);
  expect(err.googleError).toBe(googleError);
  expect(err.message).toBe(`google device flow: ${kind}`);
  expect(err.cause).toBeUndefined();
  const text = [err.message, String(err), JSON.stringify(err), err.name].join('\n');
  for (const secret of SECRETS) expect(text).not.toContain(secret);
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const instantly = (pauses: number[]) => async (ms: number): Promise<void> => {
  pauses.push(ms);
};

let fake: FakeGoogle | null = null;
async function google(options: FakeGoogleOptions = {}): Promise<FakeGoogle> {
  fake = await startFakeGoogle(options);
  return fake;
}

let consoleCalls: ReturnType<typeof vi.spyOn>[] = [];

/** F17: every address handed to a fetch, and every request the stand-in got, is device/code or token, never revoke. */
function expectOnlyDeviceCodeAndToken(addresses: string[], requests: string[]): void {
  for (const url of addresses) {
    expect(url, url).not.toContain('revoke');
    expect(['/device/code', '/token'], url).toContain(new URL(url).pathname);
  }
  for (const request of requests) {
    expect(request, request).not.toContain('revoke');
    expect(request, request).toMatch(/^POST 127\.0\.0\.1:\d+\/(device\/code|token)$/);
  }
}

beforeEach(() => {
  seen.length = 0;
  standInRequests.length = 0;
  vi.stubGlobal('fetch', () => {
    throw new Error('no test of this file may reach the network through the global fetch');
  });
  consoleCalls = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (fake !== null) {
    standInRequests.push(...fake.requests);
    await fake.close();
    fake = null;
  }
  // Every test checks itself: whatever it handed to fetch went to device/code or token only (F17).
  expectOnlyDeviceCodeAndToken(seen.splice(0), standInRequests.splice(0));
  // The module writes no log line of its own, on any path.
  for (const spy of consoleCalls) expect(spy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe('the device flow against the stand-in for Google', () => {
  it('gets a code and then rclone\'s token line', async () => {
    const g = await google();
    const before = Date.now();
    const code = await requestDeviceCode(TEST_CLIENT.clientId, { endpoints: g.endpoints, fetchImpl: viaNode });
    expect(code).toEqual({
      deviceCode: 'DC1', userCode: 'WDJB-MJHT', verificationUrl: 'https://www.google.com/device', expiresInMs: 1_800_000, intervalMs: 5_000,
    });
    const pauses: number[] = [];
    const line = await waitForToken(TEST_CLIENT, code, {
      endpoints: g.endpoints, fetchImpl: viaNode, limitMs: 60_000, pollMinMs: 0, slowDownMs: 0, sleep: instantly(pauses),
    });
    const after = Date.now();
    // Two answers authorization_pending, then the access: three questions, each after its pause.
    expect(pauses).toEqual([5_000, 5_000, 5_000]);
    expect(g.tokenRequests.map((r) => r.grant)).toEqual([GRANT, GRANT, GRANT]);
    const token = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(token)).toEqual(['access_token', 'token_type', 'refresh_token', 'expiry']);
    expect(token).toMatchObject({ access_token: 'A1', token_type: 'Bearer', refresh_token: 'R0' });
    const expiry = token.expiry as string;
    expect(expiry).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(expiry)).toBeGreaterThanOrEqual(before + 3_599_000);
    expect(Date.parse(expiry)).toBeLessThanOrEqual(after + 3_599_000);
  });

  it('answers every end of the device flow with its kind', async () => {
    const quick = { limitMs: 60_000, pollMinMs: 0, slowDownMs: 0, fetchImpl: viaNode };

    for (const [end, kind] of [['denied', 'denied'], ['expired', 'expired'], ['no_scope', 'denied']] as const) {
      const g = await google({ device: { end } });
      const code = await requestDeviceCode(TEST_CLIENT.clientId, { endpoints: g.endpoints, fetchImpl: viaNode });
      const err = await failure(waitForToken(TEST_CLIENT, code, { ...quick, endpoints: g.endpoints, sleep: instantly([]) }));
      expectClean(err, kind, end === 'no_scope' ? null : end === 'denied' ? 'access_denied' : 'expired_token');
      standInRequests.push(...g.requests);
      await g.close();
      fake = null;
    }

    // slow_down: every pause after it is longer by slowDownMs, and stays so.
    {
      const g = await google({ device: { end: 'slow_down_first' } });
      const code = await requestDeviceCode(TEST_CLIENT.clientId, { endpoints: g.endpoints, fetchImpl: viaNode });
      const pauses: number[] = [];
      const line = await waitForToken(TEST_CLIENT, code, { ...quick, slowDownMs: 1_000, endpoints: g.endpoints, sleep: instantly(pauses) });
      expect(pauses).toEqual([5_000, 5_000, 5_000, 6_000]);
      expect(JSON.parse(line)).toMatchObject({ access_token: 'A1', refresh_token: 'R0' });
      standInRequests.push(...g.requests);
      await g.close();
      fake = null;
    }

    // A wrong secret at the token: the client is refused.
    {
      const g = await google();
      const code = await requestDeviceCode(TEST_CLIENT.clientId, { endpoints: g.endpoints, fetchImpl: viaNode });
      const wrong: GoogleClient = { clientId: TEST_CLIENT.clientId, clientSecret: OTHER_SECRET };
      const err = await failure(waitForToken(wrong, code, { ...quick, endpoints: g.endpoints, sleep: instantly([]) }));
      expectClean(err, 'client_refused', 'invalid_client');
      expect(err.message).not.toContain(OTHER_SECRET);
      standInRequests.push(...g.requests);
      await g.close();
      fake = null;
    }

    // A client of the type "Desktop app" at device/code; an unknown client id.
    {
      const g = await google({ clientType: 'desktop' });
      expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { endpoints: g.endpoints, fetchImpl: viaNode })), 'client_wrong_type', 'invalid_client');
      const other = '210987654321-zyxwvutsrqponmlkjihgfedcba.apps.googleusercontent.com';
      expectClean(await failure(requestDeviceCode(other, { endpoints: g.endpoints, fetchImpl: viaNode })), 'client_not_found', 'invalid_client');
      standInRequests.push(...g.requests);
      await g.close();
      fake = null;
    }

    // fetch throws: unreachable; and waitForToken asks again at the next pause.
    {
      const g = await google();
      const throwing = (() => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch;
      expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { endpoints: g.endpoints, fetchImpl: throwing })), 'unreachable');
      const code = await requestDeviceCode(TEST_CLIENT.clientId, { endpoints: g.endpoints, fetchImpl: viaNode });
      let first = true;
      const onceFailing = ((input: string | URL | Request, init?: RequestInit) => {
        if (first) {
          first = false;
          seen.push(urlOf(input));
          return Promise.reject(new TypeError('fetch failed'));
        }
        return viaNode(input, init);
      }) as typeof fetch;
      const pauses: number[] = [];
      const line = await waitForToken(TEST_CLIENT, code, { ...quick, fetchImpl: onceFailing, endpoints: g.endpoints, sleep: instantly(pauses) });
      expect(JSON.parse(line)).toMatchObject({ access_token: 'A1' });
      expect(pauses).toHaveLength(4);
      standInRequests.push(...g.requests);
      await g.close();
      fake = null;
    }

    // limitMs: the code is never typed in.
    {
      const g = await google({ device: { pendingPolls: 1_000_000 } });
      const code = await requestDeviceCode(TEST_CLIENT.clientId, { endpoints: g.endpoints, fetchImpl: viaNode });
      const shortly = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5)));
      const err = await failure(waitForToken(TEST_CLIENT, code, { ...quick, limitMs: 60, endpoints: g.endpoints, sleep: shortly }));
      expectClean(err, 'expired');
      standInRequests.push(...g.requests);
      await g.close();
      fake = null;
    }

    // The signal: the app ends the waiting.
    {
      const g = await google({ device: { pendingPolls: 1_000_000 } });
      const code = await requestDeviceCode(TEST_CLIENT.clientId, { endpoints: g.endpoints, fetchImpl: viaNode });
      const controller = new AbortController();
      let pauses = 0;
      const sleep = async (): Promise<void> => {
        pauses += 1;
        if (pauses === 2) controller.abort();
      };
      const err = await failure(waitForToken(TEST_CLIENT, code, { ...quick, signal: controller.signal, endpoints: g.endpoints, sleep }));
      expectClean(err, 'cancelled');
      expect(g.tokenRequests).toHaveLength(1);
    }
  });

  it('asks no more after the end: a code that brought its access answers expired', async () => {
    const g = await google({ device: { pendingPolls: 0 } });
    const code = await requestDeviceCode(TEST_CLIENT.clientId, { endpoints: g.endpoints, fetchImpl: viaNode });
    const answer = await pollToken(TEST_CLIENT, code.deviceCode, { endpoints: g.endpoints, fetchImpl: viaNode });
    expect(answer.kind).toBe('token');
    expectClean(await failure(pollToken(TEST_CLIENT, code.deviceCode, { endpoints: g.endpoints, fetchImpl: viaNode })), 'expired', 'invalid_grant');
  });

  it('checks a client by its type and, where Google says so, its secret', async () => {
    const g = await google();
    await expect(checkClient(TEST_CLIENT, { endpoints: g.endpoints, fetchImpl: viaNode })).resolves.toBeUndefined();
    // The check asks device/code, then /token once with a code of its own, never the one it got.
    expect(g.tokenRequests).toHaveLength(1);
    expectClean(
      await failure(checkClient({ clientId: TEST_CLIENT.clientId, clientSecret: OTHER_SECRET }, { endpoints: g.endpoints, fetchImpl: viaNode })),
      'client_refused', 'invalid_client',
    );
    const other = '210987654321-zyxwvutsrqponmlkjihgfedcba.apps.googleusercontent.com';
    expectClean(
      await failure(checkClient({ clientId: other, clientSecret: TEST_CLIENT.clientSecret }, { endpoints: g.endpoints, fetchImpl: viaNode })),
      'client_not_found', 'invalid_client',
    );
    standInRequests.push(...g.requests);
    await g.close();
    fake = null;

    const desktop = await google({ clientType: 'desktop' });
    expectClean(await failure(checkClient(TEST_CLIENT, { endpoints: desktop.endpoints, fetchImpl: viaNode })), 'client_wrong_type', 'invalid_client');
    // The type is refused at device/code already: no question at /token.
    expect(desktop.tokenRequests).toHaveLength(0);
  });
});

describe('every answer of Google has one kind', () => {
  const deviceRows: [string, Canned, DeviceFlowErrorKind, string | null][] = [
    ['401 invalid_client, Invalid client type (P3)', { status: 401, json: { error: 'invalid_client', error_description: 'Invalid client type.' } }, 'client_wrong_type', 'invalid_client'],
    ['401 invalid_client, client not found (P3)', { status: 401, json: { error: 'invalid_client', error_description: 'The OAuth client was not found.' } }, 'client_not_found', 'invalid_client'],
    ['401 invalid_client without a description', { status: 401, json: { error: 'invalid_client' } }, 'client_not_found', 'invalid_client'],
    ['401 another error', { status: 401, json: { error: 'unauthorized_client' } }, 'bad_answer', 'unauthorized_client'],
    ['401 as HTML', { status: 401, text: '<html>Unauthorized</html>' }, 'bad_answer', null],
    ['400 invalid_request (P3)', { status: 400, json: { error: 'invalid_request' } }, 'bad_answer', 'invalid_request'],
    ['400 invalid_scope', { status: 400, json: { error: 'invalid_scope', error_description: 'geheim-123' } }, 'bad_answer', 'invalid_scope'],
    ['403 rate_limit_exceeded (P0)', { status: 403, json: { error: 'rate_limit_exceeded' } }, 'unreachable', 'rate_limit_exceeded'],
    ['403 without a body', { status: 403 }, 'unreachable', null],
    ['403 as HTML', { status: 403, text: '<html>Forbidden</html>' }, 'unreachable', null],
    ['403 with an error that is no name', { status: 403, json: { error: 'Rate Limit' } }, 'unreachable', null],
    ['403 restricted_client (G2)', { status: 403, json: { error: 'restricted_client', error_description: 'geheim-123' } }, 'bad_answer', 'restricted_client'],
    ['403 org_internal (G2)', { status: 403, json: { error: 'org_internal' } }, 'bad_answer', 'org_internal'],
    ['400 invalid_client, Invalid client type', { status: 400, json: { error: 'invalid_client', error_description: 'Invalid client type.' } }, 'client_wrong_type', 'invalid_client'],
    ['400 invalid_client, client not found', { status: 400, json: { error: 'invalid_client', error_description: 'The OAuth client was not found.' } }, 'client_not_found', 'invalid_client'],
    ['429', { status: 429, text: 'Too Many Requests' }, 'unreachable', null],
    ['500 as HTML', { status: 500, text: '<html><body>Error 500</body></html>' }, 'unreachable', null],
    ['502', { status: 502, text: '' }, 'unreachable', null],
    ['503 with an error name', { status: 503, json: { error: 'backend_error' } }, 'unreachable', 'backend_error'],
    ['404', { status: 404, json: { error: 'not_found' } }, 'bad_answer', 'not_found'],
    ['302, a redirect', { status: 302, text: '' }, 'bad_answer', null],
    ['200 as HTML', { status: 200, text: '<html>Sign in</html>' }, 'bad_answer', null],
    ['200 empty', { status: 200, text: '' }, 'bad_answer', null],
    ['200 a JSON list', { status: 200, json: [DEVICE_ANSWER] }, 'bad_answer', null],
    ['200 JSON cut off', { status: 200, text: '{"device_code":"DC1","user_code":"WDJB' }, 'bad_answer', null],
    ['200 without device_code', { status: 200, json: { ...DEVICE_ANSWER, device_code: undefined } }, 'bad_answer', null],
    ['200 with an empty device_code', { status: 200, json: { ...DEVICE_ANSWER, device_code: '' } }, 'bad_answer', null],
    ['200 with a device_code with a line break', { status: 200, json: { ...DEVICE_ANSWER, device_code: 'DC1\nx' } }, 'bad_answer', null],
    ['200 with a user_code with a space', { status: 200, json: { ...DEVICE_ANSWER, user_code: 'WDJB MJHT' } }, 'bad_answer', null],
    ['200 with a user_code of markup', { status: 200, json: { ...DEVICE_ANSWER, user_code: '<b>WDJB</b>' } }, 'bad_answer', null],
    ['200 with a user_code of three characters', { status: 200, json: { ...DEVICE_ANSWER, user_code: 'WDJ' } }, 'bad_answer', null],
    ['200 with expires_in 0', { status: 200, json: { ...DEVICE_ANSWER, expires_in: 0 } }, 'bad_answer', null],
    ['200 with expires_in as text', { status: 200, json: { ...DEVICE_ANSWER, expires_in: '1800' } }, 'bad_answer', null],
    ['200 with expires_in 1.5', { status: 200, json: { ...DEVICE_ANSWER, expires_in: 1.5 } }, 'bad_answer', null],
    ['200 with an enormous expires_in', { status: 200, json: { ...DEVICE_ANSWER, expires_in: 1e300 } }, 'bad_answer', null],
    ['200 with interval as text', { status: 200, json: { ...DEVICE_ANSWER, interval: 'x' } }, 'bad_answer', null],
    ['200 with interval null', { status: 200, json: { ...DEVICE_ANSWER, interval: null } }, 'bad_answer', null],
    ['200 with interval -5', { status: 200, json: { ...DEVICE_ANSWER, interval: -5 } }, 'bad_answer', null],
    ['200 without a verification address', { status: 200, json: { ...DEVICE_ANSWER, verification_url: undefined } }, 'bad_page', null],
    ['200 with a verification address that is no text', { status: 200, json: { ...DEVICE_ANSWER, verification_url: 42 } }, 'bad_page', null],
    ['200 with a verification address over http', { status: 200, json: { ...DEVICE_ANSWER, verification_url: 'http://www.google.com/device' } }, 'bad_page', null],
    ['200 with a verification address at google.com.evil.example', { status: 200, json: { ...DEVICE_ANSWER, verification_url: 'https://google.com.evil.example/device' } }, 'bad_page', null],
    ['200 with a verification address at evil.example', { status: 200, json: { ...DEVICE_ANSWER, verification_url: 'https://evil.example/' } }, 'bad_page', null],
    ['200 with a verification address at evilgoogle.com', { status: 200, json: { ...DEVICE_ANSWER, verification_url: 'https://evilgoogle.com/device' } }, 'bad_page', null],
    ['200 with a verification address with a user', { status: 200, json: { ...DEVICE_ANSWER, verification_url: 'https://evil.example@www.google.com/device' } }, 'bad_page', null],
    ['200 with a javascript address', { status: 200, json: { ...DEVICE_ANSWER, verification_url: 'javascript:alert(1)//google.com' } }, 'bad_page', null],
    ['200 with no address at all', { status: 200, json: { ...DEVICE_ANSWER, verification_url: 'google.com/device' } }, 'bad_page', null],
    ['fetch throws', new TypeError('fetch failed'), 'unreachable', null],
  ];

  it.each(deviceRows)('device/code: %s', async (_name, answer, kind, googleError) => {
    const { fetchImpl } = stub(answer);
    expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl })), kind, googleError);
  });

  it('device/code: 200 takes verification_uri when verification_url is missing, and Google\'s own host', async () => {
    const { verification_url: _dropped, ...rest } = DEVICE_ANSWER;
    const { fetchImpl } = stub(
      { status: 200, json: { ...rest, verification_uri: 'https://google.com/device' } },
      { status: 200, json: { ...DEVICE_ANSWER, interval: 1, user_code: 'abcd-1234-EFGH' } },
    );
    expect(await requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl })).toMatchObject({ verificationUrl: 'https://google.com/device' });
    expect(await requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl })).toEqual({
      deviceCode: 'DC1', userCode: 'abcd-1234-EFGH', verificationUrl: 'https://www.google.com/device', expiresInMs: 1_800_000, intervalMs: 1_000,
    });
  });

  it('device/code: 200 without interval waits RFC 8628\'s default of 5 s', async () => {
    const { interval: _dropped, ...rest } = DEVICE_ANSWER;
    const { fetchImpl } = stub({ status: 200, json: rest });
    expect(await requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl })).toEqual({
      deviceCode: 'DC1', userCode: 'WDJB-MJHT', verificationUrl: 'https://www.google.com/device', expiresInMs: 1_800_000, intervalMs: 5_000,
    });
  });

  it('refuses a verification address that is not Google\'s', async () => {
    for (const address of ['http://www.google.com/device', 'https://google.com.evil.example/device', 'https://evil.example/']) {
      const { fetchImpl } = stub({ status: 200, json: { ...DEVICE_ANSWER, verification_url: address } });
      expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl })), 'bad_page');
    }
    // verification_url counts first: a foreign one is not saved by a good verification_uri beside it.
    const { fetchImpl } = stub({ status: 200, json: { ...DEVICE_ANSWER, verification_url: 'https://evil.example/', verification_uri: 'https://www.google.com/device' } });
    expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl })), 'bad_page');
  });

  const tokenRows: [string, Canned, DeviceFlowErrorKind, string | null][] = [
    ['200 without drive.file in scope', { status: 200, json: { ...TOKEN_ANSWER, scope: 'openid' } }, 'denied', null],
    ['200 with a scope that only begins like drive.file', { status: 200, json: { ...TOKEN_ANSWER, scope: `${DRIVE_FILE_SCOPE}.more` } }, 'denied', null],
    ['200 with a scope that is no text', { status: 200, json: { ...TOKEN_ANSWER, scope: 5 } }, 'bad_answer', null],
    ['200 with scope null', { status: 200, json: { ...TOKEN_ANSWER, scope: null } }, 'bad_answer', null],
    ['200 without access_token', { status: 200, json: { ...TOKEN_ANSWER, access_token: undefined } }, 'bad_answer', null],
    ['200 with an empty access_token', { status: 200, json: { ...TOKEN_ANSWER, access_token: '' } }, 'bad_answer', null],
    ['200 without refresh_token', { status: 200, json: { ...TOKEN_ANSWER, refresh_token: undefined } }, 'bad_answer', null],
    ['200 with an empty refresh_token', { status: 200, json: { ...TOKEN_ANSWER, refresh_token: '' } }, 'bad_answer', null],
    ['200 with expires_in 0', { status: 200, json: { ...TOKEN_ANSWER, expires_in: 0 } }, 'bad_answer', null],
    ['200 with an enormous expires_in', { status: 200, json: { ...TOKEN_ANSWER, expires_in: 1e300 } }, 'bad_answer', null],
    ['200 as HTML', { status: 200, text: '<html>ok</html>' }, 'bad_answer', null],
    ['200 empty', { status: 200, text: '' }, 'bad_answer', null],
    ['428 another error', { status: 428, json: { error: 'precondition' } }, 'bad_answer', 'precondition'],
    ['403 access_denied (P0)', { status: 403, json: { error: 'access_denied', error_description: 'Forbidden' } }, 'denied', 'access_denied'],
    ['403 org_internal (P0)', { status: 403, json: { error: 'org_internal' } }, 'bad_answer', 'org_internal'],
    ['403 as HTML', { status: 403, text: '<html>Forbidden</html>' }, 'bad_answer', null],
    ['400 expired_token', { status: 400, json: { error: 'expired_token' } }, 'expired', 'expired_token'],
    ['400 invalid_grant (P0)', { status: 400, json: { error: 'invalid_grant', error_description: 'Bad Request' } }, 'expired', 'invalid_grant'],
    ['400 unsupported_grant_type (P0)', { status: 400, json: { error: 'unsupported_grant_type' } }, 'bad_answer', 'unsupported_grant_type'],
    ['400 admin_policy_enforced (P0)', { status: 400, json: { error: 'admin_policy_enforced' } }, 'bad_answer', 'admin_policy_enforced'],
    ['401 invalid_client, not allowed to use the device flow (P3)', { status: 401, json: { error: 'invalid_client', error_description: 'This client is not allowed to use the device flow.' } }, 'client_wrong_type', 'invalid_client'],
    ['401 invalid_client, client not found (P3)', { status: 401, json: { error: 'invalid_client', error_description: 'The OAuth client was not found.' } }, 'client_refused', 'invalid_client'],
    ['401 invalid_client, Unauthorized', { status: 401, json: { error: 'invalid_client', error_description: 'Unauthorized' } }, 'client_refused', 'invalid_client'],
    ['401 another error', { status: 401, json: { error: 'unauthorized_client' } }, 'bad_answer', 'unauthorized_client'],
    ['400 invalid_client, not allowed to use the device flow', { status: 400, json: { error: 'invalid_client', error_description: 'This client is not allowed to use the device flow.' } }, 'client_wrong_type', 'invalid_client'],
    ['400 invalid_client, Unauthorized', { status: 400, json: { error: 'invalid_client', error_description: 'Unauthorized' } }, 'client_refused', 'invalid_client'],
    ['401 authorization_pending', { status: 401, json: { error: 'authorization_pending' } }, 'bad_answer', 'authorization_pending'],
    ['403 authorization_pending', { status: 403, json: { error: 'authorization_pending' } }, 'bad_answer', 'authorization_pending'],
    ['401 slow_down', { status: 401, json: { error: 'slow_down' } }, 'bad_answer', 'slow_down'],
    ['429 slow_down', { status: 429, json: { error: 'slow_down' } }, 'unreachable', 'slow_down'],
    ['429', { status: 429, json: { error: 'rate_limit_exceeded' } }, 'unreachable', 'rate_limit_exceeded'],
    ['500', { status: 500, text: '<html>Error</html>' }, 'unreachable', null],
    ['503', { status: 503, text: '' }, 'unreachable', null],
    ['307, a redirect', { status: 307, text: '' }, 'bad_answer', null],
    ['400 with an error that is no name', { status: 400, json: { error: 'Kein Name!' } }, 'bad_answer', null],
    ['400 with an error of 41 letters', { status: 400, json: { error: 'a'.repeat(41) } }, 'bad_answer', null],
    ['400 with an error name and a line break', { status: 400, json: { error: 'invalid_grant\n' } }, 'bad_answer', null],
    ['400 with an error that is a number', { status: 400, json: { error: 42 } }, 'bad_answer', null],
    ['fetch throws', new TypeError('fetch failed'), 'unreachable', null],
  ];

  it.each(tokenRows)('token: %s', async (_name, answer, kind, googleError) => {
    const { fetchImpl } = stub(answer);
    expectClean(await failure(pollToken(TEST_CLIENT, 'DC1', { fetchImpl })), kind, googleError);
  });

  it('token: 428 authorization_pending, 403 slow_down and 200 with the access', async () => {
    const { fetchImpl } = stub(
      { status: 428, json: { error: 'authorization_pending', error_description: 'Precondition Required' } },
      { status: 403, json: { error: 'slow_down', error_description: 'Forbidden' } },
      { status: 200, json: { ...TOKEN_ANSWER, scope: `openid ${DRIVE_FILE_SCOPE}`, id_token: 'x' } },
    );
    expect(await pollToken(TEST_CLIENT, 'DC1', { fetchImpl })).toEqual({ kind: 'pending' });
    expect(await pollToken(TEST_CLIENT, 'DC1', { fetchImpl })).toEqual({ kind: 'slow_down' });
    expect(await pollToken(TEST_CLIENT, 'DC1', { fetchImpl, now: () => NOW })).toEqual({
      kind: 'token',
      token: '{"access_token":"A1","token_type":"Bearer","refresh_token":"R0","expiry":"2026-12-03T10:59:59.000Z"}',
    });
  });

  it('token: 200 without scope is the access for what was asked (RFC 6749)', async () => {
    const { scope: _dropped, ...rest } = TOKEN_ANSWER;
    const { fetchImpl } = stub({ status: 200, json: rest });
    expect(await pollToken(TEST_CLIENT, 'DC1', { fetchImpl, now: () => NOW })).toEqual({
      kind: 'token',
      token: '{"access_token":"A1","token_type":"Bearer","refresh_token":"R0","expiry":"2026-12-03T10:59:59.000Z"}',
    });
  });

  it('token: 400 authorization_pending and 400 slow_down, the form of RFC 8628, are pending and slow_down', async () => {
    const { fetchImpl } = stub(
      { status: 400, json: { error: 'authorization_pending', error_description: 'geheim-123' } },
      { status: 400, json: { error: 'slow_down' } },
    );
    expect(await pollToken(TEST_CLIENT, 'DC1', { fetchImpl })).toEqual({ kind: 'pending' });
    expect(await pollToken(TEST_CLIENT, 'DC1', { fetchImpl })).toEqual({ kind: 'slow_down' });
  });

  it('reads no more than a small answer: a body of megabytes is a bad answer', async () => {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 100) controller.close();
        else controller.enqueue(new Uint8Array(65_536).fill(0x20));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetchImpl } = stub({ status: 200, stream });
    expectClean(await failure(pollToken(TEST_CLIENT, 'DC1', { fetchImpl })), 'bad_answer');
    expect(pulled).toBeLessThan(10);
    expect(cancelled).toBe(true);
  });

  it('names Google\'s error, never its description', async () => {
    const { fetchImpl } = stub(
      { status: 400, json: { error: 'invalid_scope', error_description: 'geheim-123' } },
      { status: 400, json: { error: 'Kein Name!', error_description: 'geheim-123' } },
    );
    expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl })), 'bad_answer', 'invalid_scope');
    expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl })), 'bad_answer', null);
    const { fetchImpl: atToken } = stub({ status: 400, json: { error: 'invalid_scope', error_description: 'geheim-123' } });
    expectClean(await failure(pollToken(TEST_CLIENT, 'DC1', { fetchImpl: atToken })), 'bad_answer', 'invalid_scope');
  });
});

describe('what goes to Google, and where', () => {
  it('uses Google\'s own addresses unless a test gives others', async () => {
    expect(GOOGLE_ENDPOINTS).toEqual({ deviceCodeUrl: 'https://oauth2.googleapis.com/device/code', tokenUrl: 'https://oauth2.googleapis.com/token' });
    expect(Object.isFrozen(GOOGLE_ENDPOINTS)).toBe(true);
    expect(DRIVE_FILE_SCOPE).toBe('https://www.googleapis.com/auth/drive.file');
    const { fetchImpl, calls } = stub(
      { status: 200, json: DEVICE_ANSWER },
      { status: 400, json: { error: 'invalid_grant' } },
      { status: 200, json: DEVICE_ANSWER },
      { status: 400, json: { error: 'invalid_grant' } },
      { status: 200, json: TOKEN_ANSWER },
    );
    await requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl });
    await failure(pollToken(TEST_CLIENT, 'DC1', { fetchImpl }));
    await checkClient(TEST_CLIENT, { fetchImpl });
    await waitForToken(TEST_CLIENT, CODE, { fetchImpl, limitMs: 60_000, sleep: instantly([]) });
    expect(calls.map((c) => c.url)).toEqual([
      'https://oauth2.googleapis.com/device/code',
      'https://oauth2.googleapis.com/token',
      'https://oauth2.googleapis.com/device/code',
      'https://oauth2.googleapis.com/token',
      'https://oauth2.googleapis.com/token',
    ]);
  });

  it('sends every secret in the body of a POST, never in the address, and follows no redirect', async () => {
    const { fetchImpl, calls } = stub({ status: 200, json: DEVICE_ANSWER }, { status: 428, json: { error: 'authorization_pending' } });
    await requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl });
    await pollToken(TEST_CLIENT, 'DC1', { fetchImpl });
    for (const call of calls) {
      expect(call.init.method).toBe('POST');
      expect(call.init.redirect).toBe('manual');
      expect(new Headers(call.init.headers).get('content-type')).toBe('application/x-www-form-urlencoded');
      expect(call.url).not.toContain('?');
      for (const secret of SECRETS) expect(call.url).not.toContain(secret);
    }
    // device/code: the client id and the one scope, no secret.
    expect([...calls[0]!.form.entries()]).toEqual([['client_id', TEST_CLIENT.clientId], ['scope', DRIVE_FILE_SCOPE]]);
    expect([...calls[1]!.form.entries()]).toEqual([
      ['client_id', TEST_CLIENT.clientId], ['client_secret', TEST_CLIENT.clientSecret], ['device_code', 'DC1'], ['grant_type', GRANT],
    ]);
  });

  it('keeps the secrets of the device flow out of every error and log line', async () => {
    // fetch rejects with an error that quotes its request.
    const quoting = new TypeError(`fetch failed: POST client_secret=${TEST_CLIENT.clientSecret}&device_code=DC1`);
    const { fetchImpl: quotingFetch } = stub(quoting);
    expectClean(await failure(pollToken(TEST_CLIENT, 'DC1', { fetchImpl: quotingFetch })), 'unreachable');
    // Google's answer cannot be read to its end: JSON cut off after the tokens.
    const { fetchImpl: cut } = stub({ status: 200, text: '{"access_token":"A1","refresh_token":"R0","x":"geheim-123' });
    expectClean(await failure(pollToken(TEST_CLIENT, 'DC1', { fetchImpl: cut })), 'bad_answer');
    // An answer that is no JSON at all, with the text in it.
    const { fetchImpl: noJson } = stub({ status: 400, text: 'geheim-123 A1 R0' });
    expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl: noJson })), 'bad_answer');
    // The text as the error's name of a JSON answer.
    const { fetchImpl: named } = stub({ status: 400, json: { error: `geheim-123 ${TEST_CLIENT.clientSecret}` } });
    expectClean(await failure(pollToken(TEST_CLIENT, 'DC1', { fetchImpl: named })), 'bad_answer', null);
    // Every other kind the file meets, built from its own answers.
    for (const answer of [
      { status: 401, json: { error: 'invalid_client', error_description: TEST_CLIENT.clientSecret } },
      { status: 403, json: { error: 'access_denied', error_description: 'A1 R0 DC1 geheim-123' } },
      { status: 400, json: { error: 'invalid_grant', error_description: 'geheim-123' } },
      { status: 503, text: 'geheim-123' },
    ] as Canned[]) {
      const { fetchImpl } = stub(answer);
      const err = await failure(pollToken(TEST_CLIENT, 'DC1', { fetchImpl }));
      expectClean(err, err.kind, err.googleError);
    }
    const g = await google();
    const err = await failure(checkClient({ clientId: TEST_CLIENT.clientId, clientSecret: OTHER_SECRET }, { endpoints: g.endpoints, fetchImpl: viaNode }));
    expectClean(err, 'client_refused', 'invalid_client');
    expect(String(err)).not.toContain(OTHER_SECRET);
  });
});

describe('the time limit of one request', () => {
  it('ends a request that never answers with timed_out, and leaves no timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const answer of ['hang', 'deaf'] as const) {
      const { fetchImpl } = stub(answer);
      let ended = false;
      const work = failure(requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl }));
      void work.then(() => { ended = true; }, () => { ended = true; });
      await vi.advanceTimersByTimeAsync(GDRIVE_REQUEST_MS - 1);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expectClean(await work, 'timed_out');
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('ends a body that stops halfway with timed_out, without a word of it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes('{"access_token":"A1","refresh_token":"R0","x":"geheim-123'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetchImpl } = stub({ status: 200, stream });
    const work = failure(pollToken(TEST_CLIENT, 'DC1', { fetchImpl, requestMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(1_000);
    expectClean(await work, 'timed_out');
    expect(cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends a request at once when the signal comes, with cancelled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const answer of ['hang', 'deaf'] as const) {
      const { fetchImpl } = stub(answer);
      const controller = new AbortController();
      const work = failure(pollToken(TEST_CLIENT, 'DC1', { fetchImpl, signal: controller.signal }));
      controller.abort();
      // No timer moves: the signal alone ends it.
      expectClean(await work, 'cancelled');
      expect(vi.getTimerCount()).toBe(0);
    }
    const { fetchImpl, calls } = stub({ status: 200, json: DEVICE_ANSWER });
    expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl, signal: AbortSignal.abort() })), 'cancelled');
    expect(calls).toHaveLength(0);
  });
});

describe('waiting for the code', () => {
  it('never asks faster than the minimum, and slow_down makes every later pause longer', async () => {
    const pending = { status: 428, json: { error: 'authorization_pending' } };
    const slow = { status: 403, json: { error: 'slow_down' } };
    const { fetchImpl, calls } = stub(slow, pending, slow, pending, { status: 200, json: TOKEN_ANSWER });
    const pauses: number[] = [];
    // Google's interval of 1 s is shorter than the app's minimum.
    await waitForToken(TEST_CLIENT, { ...CODE, intervalMs: 1_000 }, { fetchImpl, limitMs: 900_000, sleep: instantly(pauses) });
    expect(pauses).toEqual([
      GDRIVE_POLL_MIN_MS,
      GDRIVE_POLL_MIN_MS + GDRIVE_SLOW_DOWN_MS,
      GDRIVE_POLL_MIN_MS + GDRIVE_SLOW_DOWN_MS,
      GDRIVE_POLL_MIN_MS + 2 * GDRIVE_SLOW_DOWN_MS,
      GDRIVE_POLL_MIN_MS + 2 * GDRIVE_SLOW_DOWN_MS,
    ]);
    expect(calls).toHaveLength(5);
    // A longer interval of Google counts.
    const longer: number[] = [];
    const { fetchImpl: again } = stub({ status: 200, json: TOKEN_ANSWER });
    await waitForToken(TEST_CLIENT, { ...CODE, intervalMs: 7_000 }, { fetchImpl: again, limitMs: 900_000, sleep: instantly(longer) });
    expect(longer).toEqual([7_000]);
  });

  it('waits the pause in time, asks no more after the end and leaves no timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fetchImpl, calls } = stub({ status: 428, json: { error: 'authorization_pending' } }, { status: 403, json: { error: 'access_denied' } });
    const work = failure(waitForToken(TEST_CLIENT, CODE, { fetchImpl, limitMs: 900_000 }));
    await vi.advanceTimersByTimeAsync(GDRIVE_POLL_MIN_MS - 1);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(GDRIVE_POLL_MIN_MS);
    expectClean(await work, 'denied', 'access_denied');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * GDRIVE_POLL_MIN_MS);
    expect(calls).toHaveLength(2);
  });

  it('ends at limitMs with expired, also in the middle of a question, and asks no more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fetchImpl, calls } = stub({ status: 428, json: { error: 'authorization_pending' } });
    const work = failure(waitForToken(TEST_CLIENT, CODE, { fetchImpl, limitMs: 12_000 }));
    await vi.advanceTimersByTimeAsync(12_000);
    expectClean(await work, 'expired');
    expect(calls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);

    const { fetchImpl: hanging } = stub('hang');
    const inQuestion = failure(waitForToken(TEST_CLIENT, CODE, { fetchImpl: hanging, limitMs: 6_000 }));
    await vi.advanceTimersByTimeAsync(6_000);
    expectClean(await inQuestion, 'expired');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends with expired when the code\'s lifetime runs out before limitMs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fetchImpl, calls } = stub({ status: 428, json: { error: 'authorization_pending' } });
    let ended = false;
    const work = failure(waitForToken(TEST_CLIENT, { ...CODE, expiresInMs: 8_000 }, { fetchImpl, limitMs: 900_000 }));
    void work.then(() => { ended = true; }, () => { ended = true; });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expectClean(await work, 'expired');
    // One question at 5 s; the second pause was cut short at 8 s.
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends at once at the signal with cancelled, in a pause and before the first question', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fetchImpl, calls } = stub({ status: 428, json: { error: 'authorization_pending' } });
    const controller = new AbortController();
    const work = failure(waitForToken(TEST_CLIENT, CODE, { fetchImpl, limitMs: 900_000, signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(GDRIVE_POLL_MIN_MS + 1);
    expect(calls).toHaveLength(1);
    controller.abort();
    expectClean(await work, 'cancelled');
    expect(vi.getTimerCount()).toBe(0);
    expect(calls).toHaveLength(1);

    const { fetchImpl: unused, calls: none } = stub({ status: 200, json: TOKEN_ANSWER });
    expectClean(await failure(waitForToken(TEST_CLIENT, CODE, { fetchImpl: unused, limitMs: 900_000, signal: AbortSignal.abort() })), 'cancelled');
    expect(none).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps asking after a busy or failing Google', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fetchImpl, calls } = stub(
      { status: 503, text: '<html>Service Unavailable</html>' },
      { status: 429, json: { error: 'rate_limit_exceeded' } },
      new TypeError('fetch failed'),
      'hang',
      { status: 200, json: TOKEN_ANSWER },
    );
    const work = waitForToken(TEST_CLIENT, CODE, { fetchImpl, limitMs: 900_000 });
    // Four pauses, the hanging question to its request limit, and the fifth question.
    await vi.advanceTimersByTimeAsync(4 * GDRIVE_POLL_MIN_MS + GDRIVE_REQUEST_MS + GDRIVE_POLL_MIN_MS);
    expect(JSON.parse(await work)).toMatchObject({ access_token: 'A1', refresh_token: 'R0' });
    expect(calls).toHaveLength(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends at every other end of Google at once', async () => {
    for (const [answer, kind] of [
      [{ status: 403, json: { error: 'access_denied' } }, 'denied'],
      [{ status: 400, json: { error: 'expired_token' } }, 'expired'],
      [{ status: 401, json: { error: 'invalid_client', error_description: 'Unauthorized' } }, 'client_refused'],
      [{ status: 401, json: { error: 'invalid_client', error_description: 'This client is not allowed to use the device flow.' } }, 'client_wrong_type'],
      [{ status: 200, text: 'nonsense' }, 'bad_answer'],
    ] as [Canned, DeviceFlowErrorKind][]) {
      const { fetchImpl, calls } = stub(answer, { status: 200, json: TOKEN_ANSWER });
      const err = await failure(waitForToken(TEST_CLIENT, CODE, { fetchImpl, limitMs: 900_000, sleep: instantly([]) }));
      expect(err.kind).toBe(kind);
      expect(calls).toHaveLength(1);
    }
  });
});

describe('checking a client with stood-in answers', () => {
  const ok = { status: 200, json: DEVICE_ANSWER };

  it('proves the client at device/code and refutes the secret only with invalid_client at /token', async () => {
    for (const [answer, kind, googleError] of [
      [{ status: 400, json: { error: 'invalid_grant', error_description: 'Malformed auth code.' } }, null, null],
      [{ status: 428, json: { error: 'authorization_pending' } }, null, null],
      [{ status: 403, json: { error: 'slow_down' } }, null, null],
      [{ status: 403, json: { error: 'access_denied' } }, null, null],
      [{ status: 400, json: { error: 'invalid_request' } }, null, null],
      [{ status: 200, text: '<html></html>' }, null, null],
      [{ status: 401, json: { error: 'invalid_client', error_description: 'Unauthorized' } }, 'client_refused', 'invalid_client'],
      [{ status: 401, json: { error: 'invalid_client', error_description: 'This client is not allowed to use the device flow.' } }, 'client_refused', 'invalid_client'],
      [{ status: 400, json: { error: 'invalid_client', error_description: 'Unauthorized' } }, 'client_refused', 'invalid_client'],
      [{ status: 400, json: { error: 'invalid_client', error_description: 'This client is not allowed to use the device flow.' } }, 'client_refused', 'invalid_client'],
      [{ status: 400, json: { error: 'authorization_pending' } }, null, null],
      [{ status: 503, text: '' }, 'unreachable', null],
      [{ status: 429, json: { error: 'rate_limit_exceeded' } }, 'unreachable', 'rate_limit_exceeded'],
      [new TypeError('fetch failed'), 'unreachable', null],
    ] as [Canned, DeviceFlowErrorKind | null, string | null][]) {
      const { fetchImpl, calls } = stub(ok, answer);
      if (kind === null) await expect(checkClient(TEST_CLIENT, { fetchImpl })).resolves.toBeUndefined();
      else expectClean(await failure(checkClient(TEST_CLIENT, { fetchImpl })), kind, googleError);
      expect(calls.map((c) => c.url)).toEqual([GOOGLE_ENDPOINTS.deviceCodeUrl, GOOGLE_ENDPOINTS.tokenUrl]);
      // The code of the check is neither shown nor used: /token gets an invented one.
      expect(calls[1]!.form.get('device_code')).not.toBe('DC1');
      expect(calls[1]!.form.get('client_secret')).toBe(TEST_CLIENT.clientSecret);
    }
  });

  it('asks /token not at all when device/code refuses the client', async () => {
    for (const [answer, kind] of [
      [{ status: 401, json: { error: 'invalid_client', error_description: 'The OAuth client was not found.' } }, 'client_not_found'],
      [{ status: 401, json: { error: 'invalid_client', error_description: 'Invalid client type.' } }, 'client_wrong_type'],
      [{ status: 400, json: { error: 'invalid_scope' } }, 'bad_answer'],
      [{ status: 200, json: { ...DEVICE_ANSWER, verification_url: 'https://evil.example/' } }, 'bad_page'],
      [{ status: 503, text: '' }, 'unreachable'],
    ] as [Canned, DeviceFlowErrorKind][]) {
      const { fetchImpl, calls } = stub(answer);
      expect((await failure(checkClient(TEST_CLIENT, { fetchImpl }))).kind).toBe(kind);
      expect(calls).toHaveLength(1);
    }
  });

  it('ends a check at its request limit with timed_out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fetchImpl } = stub(ok, 'hang');
    const work = failure(checkClient(TEST_CLIENT, { fetchImpl }));
    await vi.advanceTimersByTimeAsync(GDRIVE_REQUEST_MS);
    expectClean(await work, 'timed_out');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('against a real HTTP server on 127.0.0.1', () => {
  let server: http.Server | null = null;
  let paths: string[] = [];

  async function serve(handler: http.RequestListener): Promise<string> {
    paths = [];
    server = http.createServer((req, res) => {
      paths.push(req.url ?? '');
      handler(req, res);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  }

  afterEach(async () => {
    if (server !== null) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it('follows no redirect: a 307 to revoke is a bad answer and nothing more is asked', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(307, { location: '/revoke' });
      res.end();
    });
    const endpoints = { deviceCodeUrl: `${base}/device/code`, tokenUrl: `${base}/token` };
    expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { endpoints, fetchImpl: viaNode })), 'bad_answer');
    expectClean(await failure(pollToken(TEST_CLIENT, 'DC1', { endpoints, fetchImpl: viaNode })), 'bad_answer');
    expect(paths).toEqual(['/device/code', '/token']);
  });

  it('ends an answer that stops halfway at the request limit, without a word of it', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"access_token":"A1","refresh_token":"R0","x":"geheim-123');
    });
    const endpoints = { deviceCodeUrl: `${base}/device/code`, tokenUrl: `${base}/token` };
    expectClean(await failure(pollToken(TEST_CLIENT, 'DC1', { endpoints, fetchImpl: viaNode, requestMs: 300 })), 'timed_out');
  });

  it('answers unreachable when nothing listens', async () => {
    const base = await serve(() => {});
    server!.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    const endpoints = { deviceCodeUrl: `${base}/device/code`, tokenUrl: `${base}/token` };
    expectClean(await failure(requestDeviceCode(TEST_CLIENT.clientId, { endpoints, fetchImpl: viaNode })), 'unreachable');
  });
});

// F17. Besides this test, afterEach checks the same for every test of the file; this one stands alone (no order, -t).
describe('revoke', () => {
  it('never calls Google\'s revoke', async () => {
    // All four functions against the stand-in, through every end they reach there.
    const g = await google({ device: { pendingPolls: 1 } });
    const asked: string[] = [];
    const recording = ((input: string | URL | Request, init?: RequestInit) => {
      asked.push(urlOf(input));
      return viaNode(input, init);
    }) as typeof fetch;
    const flow = { endpoints: g.endpoints, fetchImpl: recording };
    const code = await requestDeviceCode(TEST_CLIENT.clientId, flow);
    expect(await pollToken(TEST_CLIENT, code.deviceCode, flow)).toEqual({ kind: 'pending' });
    expect(JSON.parse(await waitForToken(TEST_CLIENT, code, { ...flow, limitMs: 60_000, sleep: instantly([]) }))).toMatchObject({ access_token: 'A1' });
    await checkClient(TEST_CLIENT, flow);
    expect((await failure(checkClient({ clientId: TEST_CLIENT.clientId, clientSecret: OTHER_SECRET }, flow))).kind).toBe('client_refused');
    expect(asked.map((url) => new URL(url).pathname)).toEqual(['/device/code', '/token', '/token', '/device/code', '/token', '/device/code', '/token']);
    expectOnlyDeviceCodeAndToken(asked, g.requests);

    // And with Google's own addresses (a stood-in fetch): only oauth2.googleapis.com/device/code and /token.
    const { fetchImpl, calls } = stub(
      { status: 200, json: DEVICE_ANSWER },
      { status: 428, json: { error: 'authorization_pending' } },
      { status: 200, json: TOKEN_ANSWER },
      { status: 200, json: DEVICE_ANSWER },
      { status: 400, json: { error: 'invalid_grant' } },
    );
    const own = await requestDeviceCode(TEST_CLIENT.clientId, { fetchImpl });
    await pollToken(TEST_CLIENT, own.deviceCode, { fetchImpl });
    await waitForToken(TEST_CLIENT, own, { fetchImpl, limitMs: 60_000, sleep: instantly([]) });
    await checkClient(TEST_CLIENT, { fetchImpl });
    expect(calls.map((call) => call.url)).toEqual([
      GOOGLE_ENDPOINTS.deviceCodeUrl, GOOGLE_ENDPOINTS.tokenUrl, GOOGLE_ENDPOINTS.tokenUrl, GOOGLE_ENDPOINTS.deviceCodeUrl, GOOGLE_ENDPOINTS.tokenUrl,
    ]);
    expectOnlyDeviceCodeAndToken(calls.map((call) => call.url), []);
  });
});
