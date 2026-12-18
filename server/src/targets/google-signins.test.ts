import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceFlowError, DRIVE_FILE_SCOPE, GOOGLE_ENDPOINTS, type GoogleClient, waitForToken } from '../google/device-flow.ts';
import { GDRIVE_POLL_MIN_MS, GDRIVE_REQUEST_MS, GDRIVE_SIGN_IN_MS, GDRIVE_SLOW_DOWN_MS } from '../limits.ts';
import { parseConfig, REMOTE, renderConfig } from '../rclone/config.ts';
import { type FakeGoogle, type FakeGoogleOptions, startFakeGoogle, TEST_CLIENT } from '../rclone/test-google.test-helper.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { GoogleSignInError, type GoogleSignInErrorCode, GoogleSignIns, type GoogleSignInsDeps } from './google-signins.ts';

// GoogleSignIns against the stand-in for Google (startFakeGoogle, in this process, over plain http through Node's own
// fetch) and, where the stand-in cannot answer so, against answers given in place of it. No rclone. The folders under
// secrets/tmp are real. The stand-in says interval 5 (PAUSE): every question to Google comes after a pause, so a test
// that waits for Google's answers runs on fake timers (setTimeout and clearTimeout only); its HTTP is real, and
// `advance` lets the fake time run, then waits until every question that is out has its whole answer and the sign-in
// has taken it. afterEach closes every sign-in first, so no fake or real timer and no pending promise outlives a test.
// Made-up values: the device code DC<n>, the access A<n>, the refresh token R0, the user code WDJB-MJHT, TEST_CLIENT.
//
// waitForToken is the real one, seen through a spy: the tests read what the sign-ins hand it, and three tests put a
// waiting in its place that ends only when the test says so, or whose access comes as the sign-in ends.

vi.mock('../google/device-flow.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../google/device-flow.ts')>();
  return { ...actual, waitForToken: vi.fn(actual.waitForToken) };
});

/** Node's own fetch, taken before any test replaces the global one. */
const nodeFetch = globalThis.fetch;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The interval of the stand-in's codes (5 s): the pause before each question. */
const PAUSE = 5_000;
const SMALL = { signInMs: 60_000, keepMs: 30_000, pollMinMs: 1_000, slowDownMs: 5_000 };
const WRONG_SECRET = 'GOCSPX-falsch-falsch-falsch-01';
/** Nothing of these may stand in a log line, an error or what the page gets (the user code is for the page alone). */
const SECRETS = ['DC', 'A1', 'R0', TEST_CLIENT.clientSecret, WRONG_SECRET, 'geheim-123'];
const LINE = 'Anmeldung bei Google gescheitert: ';
const ACCESS = { access_token: 'A1', expires_in: 3599, refresh_token: 'R0', scope: DRIVE_FILE_SCOPE, token_type: 'Bearer' };

/**
 * An answer given in place of the stand-in: a status with a body, a thrown error, one that waits for the signal, or one
 * that comes when the test lets it (and does not heed the signal).
 */
type Canned = { status: number; json: unknown } | Error | 'hang' | (() => Promise<Response>);
type Which = 'device/code' | 'token';

interface Net {
  fetchImpl: typeof fetch;
  /** Every address fetchImpl was handed. */
  urls: string[];
  /** `ask <which>` for each question, `aborted <which>` when one that is out is aborted. */
  events: string[];
  /** Answers given in place of the stand-in, in order, for the next questions of that kind. */
  answers: Record<Which, Canned[]>;
  /** Until every question that is out (and not held by 'hang') has its whole answer and the sign-in has taken it. */
  idle(): Promise<void>;
}

/** Every microtask and every pending I/O callback before it (setImmediate is never faked here). */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function net(): Net {
  const inFlight = new Set<Promise<unknown>>();
  const n: Net = {
    urls: [],
    events: [],
    answers: { 'device/code': [], token: [] },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = urlOf(input);
      n.urls.push(url);
      const which: Which = url.endsWith('/device/code') ? 'device/code' : 'token';
      n.events.push(`ask ${which}`);
      const signal = init?.signal ?? undefined;
      const onAbort = (): void => {
        n.events.push(`aborted ${which}`);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const canned = n.answers[which].shift();
      if (canned === 'hang') {
        return new Promise<Response>((_resolve, reject) => {
          const stop = (): void => reject(new DOMException('This operation was aborted', 'AbortError'));
          if (signal?.aborted === true) stop();
          else signal?.addEventListener('abort', stop, { once: true });
        });
      }
      // Not waited for by idle(): the test lets it come.
      if (typeof canned === 'function') return canned();
      const work = (async (): Promise<Response> => {
        try {
          if (canned instanceof Error) throw canned;
          if (canned !== undefined) {
            return new Response(JSON.stringify(canned.json), { status: canned.status, headers: { 'content-type': 'application/json' } });
          }
          // The stand-in, with the whole answer read here: once this settles, only the sign-in's own work is left.
          const res = await nodeFetch(input, init);
          const body = await res.arrayBuffer();
          return new Response(body, { status: res.status, headers: { 'content-type': 'application/json' } });
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
      })();
      inFlight.add(work);
      void work.then(() => inFlight.delete(work), () => inFlight.delete(work));
      return work;
    }) as typeof fetch,
    async idle(): Promise<void> {
      for (let round = 0; round < 3; round++) {
        await flush();
        while (inFlight.size > 0) {
          await Promise.allSettled([...inFlight]);
          await flush();
        }
      }
    },
  };
  return n;
}

async function codeOf(work: Promise<unknown> | (() => unknown)): Promise<GoogleSignInErrorCode | string> {
  try {
    await (typeof work === 'function' ? Promise.resolve().then(work) : work);
    return 'resolved';
  } catch (err) {
    if (!(err instanceof GoogleSignInError)) return `not a GoogleSignInError: ${err instanceof Error ? err.name : typeof err}`;
    // The message is the code, and nothing else of the error carries text.
    expect(err.message).toBe(err.code);
    expect(String(err)).toBe(`GoogleSignInError: ${err.code}`);
    expect(err.cause).toBeUndefined();
    return err.code;
  }
}

describe('GoogleSignIns', () => {
  let configDir: string;
  let targetSecrets: TargetSecrets;
  let n: Net;
  let lines: string[];
  let client: GoogleClient | null;
  let fakes: FakeGoogle[];
  let fake: FakeGoogle;
  let made: GoogleSignIns[];
  let signIns: GoogleSignIns;
  let unhandled: unknown[];
  let consoleCalls: ReturnType<typeof vi.spyOn>[];
  /** Under fakeTime(): the timers of the sign-ins and of the device flow that are still set. */
  let open: Set<unknown>;
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  function make(over: Partial<GoogleSignInsDeps> = {}): GoogleSignIns {
    const made_ = new GoogleSignIns({
      clients: { get: () => client },
      targetSecrets,
      endpoints: fake.endpoints,
      fetchImpl: n.fetchImpl,
      log: (line) => lines.push(line),
      times: SMALL,
      ...over,
    });
    made.push(made_);
    return made_;
  }

  /** A stand-in for Google of its own, and the sign-ins with it. */
  async function setUp(options: FakeGoogleOptions = {}, over: Partial<GoogleSignInsDeps> = {}): Promise<void> {
    fake = await startFakeGoogle(options);
    fakes.push(fake);
    signIns = make(over);
  }

  /**
   * Fake time (setTimeout and clearTimeout only), and the timers of the sign-ins and of the device flow that are still
   * set in `open`. Node's fetch keeps timers of its own for its connections (they end only when the fake time runs on),
   * so vi.getTimerCount() would count those too; `open` holds only timers made from google-signins.ts or device-flow.ts.
   */
  function fakeTime(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fakeSet = globalThis.setTimeout;
    const fakeClear = globalThis.clearTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 50;
      const stack = new Error('where').stack ?? '';
      Error.stackTraceLimit = limit;
      const timer = fakeSet((...given: unknown[]) => {
        open.delete(timer);
        callback(...given);
      }, ms, ...args);
      if (/google-signins\.ts|device-flow\.ts/.test(stack)) open.add(timer);
      return timer;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((timer?: NodeJS.Timeout) => {
      open.delete(timer);
      fakeClear(timer);
    }) as typeof clearTimeout);
  }

  /** Fake time runs `ms` on; then every question that went out has its answer and the sign-in has taken it. */
  async function advance(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await n.idle();
  }

  /** Where the sign-in `id` keeps its file; checked without making the folder (tmpDir would make it). */
  function tmpFolder(id: string): string {
    return path.join(configDir, 'secrets', 'tmp', id);
  }

  /** The folders under secrets/tmp. */
  function tmpFolders(): string[] {
    const root = path.join(configDir, 'secrets', 'tmp');
    return fs.existsSync(root) ? fs.readdirSync(root) : [];
  }

  /** What a request of the stand-in was, without its port. */
  function asked(): string[] {
    return fake.requests.map((request) => request.replace(/127\.0\.0\.1:\d+/, 'google'));
  }

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-gsignins-'));
    targetSecrets = new TargetSecrets(configDir);
    n = net();
    lines = [];
    client = TEST_CLIENT;
    fakes = [];
    made = [];
    unhandled = [];
    open = new Set();
    vi.mocked(waitForToken).mockClear();
    process.on('unhandledRejection', onUnhandled);
    // No test reaches the network through the global fetch: each sign-in gets fetchImpl.
    vi.stubGlobal('fetch', () => {
      throw new Error('no test of this file may reach the network through the global fetch');
    });
    consoleCalls = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name));
  });

  afterEach(async () => {
    // Under fake timers too: close needs no timer, and it clears every timer of the sign-ins.
    for (const one of made) await one.close();
    expect([...open]).toEqual([]);
    // The class writes nothing to the console, on any path.
    for (const spy of consoleCalls) expect(spy).not.toHaveBeenCalled();
    // The spies first (those of fakeTime lie over the fake timers), then the real timers.
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const one of fakes) await one.close();
    await flush();
    process.removeListener('unhandledRejection', onUnhandled);
    vi.unstubAllGlobals();
    // Nothing it does rejects unhandled.
    expect(unhandled).toEqual([]);
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('waits for the code and keeps the file for the target', async () => {
    fakeTime();
    await setUp();
    const before = Date.now();
    const started = await signIns.start();
    const after = Date.now();
    expect(started).toStrictEqual({
      signInId: expect.stringMatching(UUID), userCode: 'WDJB-MJHT', verificationUrl: 'https://www.google.com/device', expiresAt: expect.any(String),
    });
    // The waiting time: the smaller of Google's 1800 s and signInMs, from the start.
    const expiresAt = Date.parse(started.expiresAt);
    expect(new Date(expiresAt).toISOString()).toBe(started.expiresAt);
    expect(expiresAt).toBeGreaterThanOrEqual(before + SMALL.signInMs);
    expect(expiresAt).toBeLessThanOrEqual(after + SMALL.signInMs);
    const id = started.signInId;
    expect(signIns.state(id)).toStrictEqual({ phase: 'waiting', code: null });

    // Two answers authorization_pending: it waits on, one question after each pause, and writes nothing.
    await advance(PAUSE - 1);
    expect(fake.tokenRequests).toHaveLength(0);
    await advance(1);
    expect(fake.tokenRequests).toHaveLength(1);
    expect(signIns.state(id)).toStrictEqual({ phase: 'waiting', code: null });
    expect(await codeOf(() => signIns.signedIn(id))).toBe('gdrive_signin_not_found');
    await advance(PAUSE);
    expect(signIns.state(id)).toStrictEqual({ phase: 'waiting', code: null });
    expect(fs.existsSync(tmpFolder(id))).toBe(false);
    await advance(PAUSE);
    expect(signIns.state(id)).toStrictEqual({ phase: 'signed_in', code: null });

    const signedIn = signIns.signedIn(id);
    expect(signedIn).toStrictEqual({ configFile: path.join(tmpFolder(id), 'rclone.conf') });
    const text = fs.readFileSync(signedIn.configFile, 'utf8');
    const token = parseConfig(text)[REMOTE]!.token!;
    // The token line as the device flow hands it over: the access, Bearer, the refresh token, now + expires_in.
    expect(token).toMatch(/^\{"access_token":"A1","token_type":"Bearer","refresh_token":"R0","expiry":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"\}$/);
    const left = Date.parse((JSON.parse(token) as { expiry: string }).expiry) - Date.now();
    expect(left).toBeGreaterThan(3_599_000 - 60_000);
    expect(left).toBeLessThanOrEqual(3_599_000);
    // The file is exactly renderConfig of the client of this sign-in and that token.
    expect(text).toBe(renderConfig({ [REMOTE]: { type: 'drive', clientId: TEST_CLIENT.clientId, clientSecret: TEST_CLIENT.clientSecret, token } }));
    expect(fs.readdirSync(tmpFolder(id))).toEqual(['rclone.conf']);

    // It asks no more after the access, and the file stays as it is while a target is made from it (within keepMs).
    await advance(5 * PAUSE);
    expect(asked()).toEqual(['POST google/device/code', 'POST google/token', 'POST google/token', 'POST google/token']);
    expect(signIns.signedIn(id)).toStrictEqual(signedIn);
    expect(fs.readFileSync(signedIn.configFile, 'utf8')).toBe(text);
    expect(lines).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('keeps the file of a sign-in 0600 in folders 0700 (Linux)', async () => {
    fakeTime();
    await setUp({ device: { pendingPolls: 0 } });
    const { signInId } = await signIns.start();
    await advance(PAUSE);
    const { configFile } = signIns.signedIn(signInId);
    expect(fs.statSync(configFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(configFile)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(configDir, 'secrets', 'tmp')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(configDir, 'secrets')).mode & 0o777).toBe(0o700);
  });

  it('ends the running sign-in before it starts a new one', async () => {
    fakeTime();
    await setUp({ device: { pendingPolls: 0 } });

    // The first one's question is out when the next start comes.
    const first = await signIns.start();
    n.answers.token.push('hang');
    await advance(PAUSE);
    expect(n.events).toEqual(['ask device/code', 'ask token']);
    const second = await signIns.start();
    // Its waiting was ended (the question aborted) before Google was asked for the next code.
    expect(n.events).toEqual(['ask device/code', 'ask token', 'aborted token', 'ask device/code']);
    expect(second.signInId).toMatch(UUID);
    expect(second.signInId).not.toBe(first.signInId);
    expect(await codeOf(() => signIns.state(first.signInId))).toBe('gdrive_signin_not_found');
    expect(await codeOf(() => signIns.signedIn(first.signInId))).toBe('gdrive_signin_not_found');
    expect(signIns.state(second.signInId)).toStrictEqual({ phase: 'waiting', code: null });

    // Two tabs, or a double click: both get an id; the first is ended before the second asks Google, only the last waits.
    const [one, two] = await Promise.all([signIns.start(), signIns.start()]);
    expect(one.signInId).not.toBe(two.signInId);
    expect(n.events.slice(4)).toEqual(['ask device/code', 'ask device/code']);
    for (const ended of [second.signInId, one.signInId]) expect(await codeOf(() => signIns.state(ended))).toBe('gdrive_signin_not_found');
    expect(signIns.state(two.signInId)).toStrictEqual({ phase: 'waiting', code: null });
    // Only the last one asks Google: one question after the pause, and the access comes.
    await advance(PAUSE);
    expect(n.events.slice(6)).toEqual(['ask token']);
    expect(signIns.state(two.signInId)).toStrictEqual({ phase: 'signed_in', code: null });
    expect(fs.existsSync(signIns.signedIn(two.signInId).configFile)).toBe(true);

    // A finished one goes too, with its folder.
    const third = await signIns.start();
    expect(fs.existsSync(tmpFolder(two.signInId))).toBe(false);
    expect(await codeOf(() => signIns.signedIn(two.signInId))).toBe('gdrive_signin_not_found');
    expect(await codeOf(() => signIns.state(two.signInId))).toBe('gdrive_signin_not_found');

    // And a failed one.
    n.answers.token.push({ status: 403, json: { error: 'access_denied' } });
    await advance(PAUSE);
    expect(signIns.state(third.signInId)).toStrictEqual({ phase: 'failed', code: 'gdrive_signin_denied' });
    const fourth = await signIns.start();
    expect(await codeOf(() => signIns.state(third.signInId))).toBe('gdrive_signin_not_found');
    expect(signIns.state(fourth.signInId)).toStrictEqual({ phase: 'waiting', code: null });
    expect(tmpFolders()).toEqual([]);
    // Only the denial was a failure; the starts that ended a sign-in wrote no line.
    expect(lines).toEqual([`${LINE}denied (access_denied)`]);
  });

  it('asks for the client first', async () => {
    await setUp();
    client = null;
    expect(await codeOf(signIns.start())).toBe('gdrive_client_missing');
    expect(n.urls).toEqual([]);
    expect(fake.requests).toEqual([]);
    expect(lines).toEqual([]);

    // A store that throws: no question to Google either, and the one line names nothing of the error.
    const throwing = make({ clients: { get: () => { throw new Error(`kaputt ${TEST_CLIENT.clientSecret}`); } } });
    expect(await codeOf(throwing.start())).toBe('gdrive_signin_failed');
    expect(n.urls).toEqual([]);
    expect(lines).toEqual([`${LINE}unexpected`]);

    // A running sign-in ends first, also when then there is no client.
    lines.length = 0;
    client = TEST_CLIENT;
    const running = await signIns.start();
    client = null;
    expect(await codeOf(signIns.start())).toBe('gdrive_client_missing');
    expect(await codeOf(() => signIns.state(running.signInId))).toBe('gdrive_signin_not_found');
    expect(n.events).toEqual(['ask device/code']);
    expect(lines).toEqual([]);
  });

  it('maps every end of the device flow to the code the page shows', async () => {
    fakeTime();

    /** A sign-in whose waiting ends so; it has no file, and is no signed-in one. */
    async function waitingEnds(options: FakeGoogleOptions, answers: Canned[] = [], own: GoogleClient = TEST_CLIENT): Promise<unknown> {
      await setUp({ ...options, device: { pendingPolls: 0, ...options.device } });
      client = own;
      const { signInId } = await signIns.start();
      n.answers.token.push(...answers);
      for (let i = 0; i < 4 && signIns.state(signInId).phase === 'waiting'; i++) await advance(PAUSE);
      const state = signIns.state(signInId);
      if (state.phase !== 'signed_in') {
        expect(await codeOf(() => signIns.signedIn(signInId))).toBe('gdrive_signin_not_found');
        expect(fs.existsSync(tmpFolder(signInId))).toBe(false);
      }
      return state;
    }
    const failed = (code: string): unknown => ({ phase: 'failed', code });

    expect(await waitingEnds({ device: { end: 'denied' } })).toStrictEqual(failed('gdrive_signin_denied'));
    // A access without drive.file: he took the right away on Google's page.
    expect(await waitingEnds({ device: { end: 'no_scope' } })).toStrictEqual(failed('gdrive_signin_denied'));
    expect(await waitingEnds({ device: { end: 'expired' } })).toStrictEqual(failed('gdrive_signin_timed_out'));
    // The wrong client secret: Google refuses the client at /token.
    expect(await waitingEnds({}, [], { ...TEST_CLIENT, clientSecret: WRONG_SECRET })).toStrictEqual(failed('gdrive_client_refused'));
    expect(await waitingEnds({}, [{ status: 401, json: { error: 'invalid_client', error_description: 'This client is not allowed to use the device flow.' } }]))
      .toStrictEqual(failed('gdrive_client_refused'));
    expect(await waitingEnds({}, [{ status: 400, json: { error: 'invalid_request' } }])).toStrictEqual(failed('gdrive_signin_failed'));
    expect(await waitingEnds({}, [{ status: 200, json: {} }])).toStrictEqual(failed('gdrive_signin_failed'));
    // No end: slow_down, no network, a busy Google; it asks again and the access comes (F31).
    expect(await waitingEnds({ device: { end: 'slow_down_first' } })).toStrictEqual({ phase: 'signed_in', code: null });
    expect(await waitingEnds({}, [new TypeError('fetch failed'), { status: 503, json: {} }])).toStrictEqual({ phase: 'signed_in', code: null });

    // At the start: start throws, and there is no sign-in (no folder more than the two signed-in ones above have).
    const folders = tmpFolders();
    expect(folders).toHaveLength(2);
    async function startEnds(options: FakeGoogleOptions, answers: Canned[] = [], own: GoogleClient = TEST_CLIENT): Promise<string> {
      await setUp(options);
      client = own;
      n.answers['device/code'].push(...answers);
      return codeOf(signIns.start());
    }
    expect(await startEnds({ clientType: 'desktop' })).toBe('gdrive_client_wrong_type');
    expect(await startEnds({}, [], { ...TEST_CLIENT, clientId: '999999999999-zyxwvutsrqponmlkjihgfedcba.apps.googleusercontent.com' }))
      .toBe('gdrive_client_not_found');
    expect(await startEnds({}, [new TypeError('fetch failed')])).toBe('gdrive_unreachable');
    expect(await startEnds({}, [{ status: 503, json: {} }])).toBe('gdrive_unreachable');
    expect(await startEnds({}, [{ status: 400, json: { error: 'invalid_scope' } }])).toBe('gdrive_signin_failed');
    expect(await startEnds({}, [{
      status: 200, json: { device_code: 'DC9', user_code: 'WDJB-MJHT', verification_url: 'https://evil.example/device', expires_in: 1800, interval: 5 },
    }])).toBe('gdrive_signin_failed');
    // Google does not answer within the limit of one request.
    await setUp();
    n.answers['device/code'].push('hang');
    const hanging = codeOf(signIns.start());
    await flush();
    await vi.advanceTimersByTimeAsync(GDRIVE_REQUEST_MS);
    expect(await hanging).toBe('timed_out');
    // No new folder (one of the two may have been forgotten meanwhile: the fake time ran on past its keepMs).
    expect(folders).toEqual(expect.arrayContaining(tmpFolders()));
  });

  it('forgets a sign-in after its time and a finished one after keepMs', async () => {
    fakeTime();
    const times = { ...SMALL, signInMs: 3 * PAUSE, keepMs: 4 * PAUSE };
    await setUp({ device: { pendingPolls: 1_000 } }, { times });

    // signInMs is smaller than Google's 1800 s: it waits 15 s, asks twice, and the time strikes before the third.
    const before = Date.now();
    const waiting = await signIns.start();
    expect(Date.parse(waiting.expiresAt) - before).toBeGreaterThanOrEqual(times.signInMs);
    await advance(PAUSE);
    await advance(PAUSE);
    await advance(PAUSE - 1);
    expect(signIns.state(waiting.signInId)).toStrictEqual({ phase: 'waiting', code: null });
    await advance(1);
    expect(signIns.state(waiting.signInId)).toStrictEqual({ phase: 'failed', code: 'gdrive_signin_timed_out' });
    expect(fake.tokenRequests).toHaveLength(2);
    expect(lines).toEqual([`${LINE}expired`]);
    // Kept as failed for keepMs, so that the page reads why; then forgotten.
    await advance(times.keepMs - 1);
    expect(signIns.state(waiting.signInId)).toStrictEqual({ phase: 'failed', code: 'gdrive_signin_timed_out' });
    await advance(1);
    expect(await codeOf(() => signIns.state(waiting.signInId))).toBe('gdrive_signin_not_found');
    expect(fake.tokenRequests).toHaveLength(2);

    // Google's expires_in is smaller than signInMs: that is the time, in the answer and in the waiting.
    n.answers['device/code'].push({
      status: 200, json: { device_code: 'DC9', user_code: 'ABCD-EFGH', verification_url: 'https://www.google.com/device', expires_in: 7, interval: 5 },
    });
    // One question in 7 s (after 5 s), answered authorization_pending.
    n.answers.token.push({ status: 428, json: { error: 'authorization_pending' } });
    const startedAt = Date.now();
    const short = await signIns.start();
    expect(short.userCode).toBe('ABCD-EFGH');
    expect(Date.parse(short.expiresAt) - startedAt).toBeGreaterThanOrEqual(7_000);
    expect(Date.parse(short.expiresAt) - startedAt).toBeLessThan(times.signInMs);
    await advance(7_000 - 1);
    expect(signIns.state(short.signInId)).toStrictEqual({ phase: 'waiting', code: null });
    await advance(1);
    expect(signIns.state(short.signInId)).toStrictEqual({ phase: 'failed', code: 'gdrive_signin_timed_out' });
    expect(n.answers.token).toEqual([]);

    // A finished one: signInMs no longer counts, keepMs from the end of the waiting does.
    n.answers.token.push({ status: 200, json: ACCESS });
    const done = await signIns.start();
    await advance(PAUSE);
    const file = signIns.signedIn(done.signInId).configFile;
    await advance(times.keepMs - 1);
    expect(signIns.signedIn(done.signInId).configFile).toBe(file);
    expect(fs.existsSync(file)).toBe(true);
    await advance(1);
    expect(await codeOf(() => signIns.signedIn(done.signInId))).toBe('gdrive_signin_not_found');
    expect(await codeOf(() => signIns.state(done.signInId))).toBe('gdrive_signin_not_found');
    expect(fs.existsSync(tmpFolder(done.signInId))).toBe(false);
    expect([...open]).toEqual([]);
    // The device flow got the smaller time each time, although it keeps to Google's expires_in itself too.
    expect(vi.mocked(waitForToken).mock.calls.map((call) => call[2].limitMs)).toEqual([times.signInMs, 7_000, times.signInMs]);
  });

  it('logs only the kind of a failed sign-in at Google', async () => {
    fakeTime();
    /** Every line of this test. */
    const all: string[] = [];

    /** The lines of one sign-in whose waiting ends so. */
    async function linesOf(options: FakeGoogleOptions, answers: Canned[] = []): Promise<string[]> {
      await setUp({ ...options, device: { pendingPolls: 0, ...options.device } });
      lines.length = 0;
      const { signInId } = await signIns.start();
      n.answers.token.push(...answers);
      await advance(PAUSE);
      // Google's error name is for the log alone: never in what the page reads.
      expect(JSON.stringify(signIns.state(signInId))).not.toMatch(/access_denied|expired_token|invalid_request|Forbidden/);
      all.push(...lines);
      return [...lines];
    }
    // A denial without a name of Google (an access without drive.file), and one with it.
    expect(await linesOf({ device: { end: 'no_scope' } })).toEqual([`${LINE}denied`]);
    expect(await linesOf({ device: { end: 'denied' } })).toEqual([`${LINE}denied (access_denied)`]);
    expect(await linesOf({ device: { end: 'expired' } })).toEqual([`${LINE}expired (expired_token)`]);
    expect(await linesOf({}, [{ status: 400, json: { error: 'invalid_request', error_description: 'geheim-123 DC1' } }]))
      .toEqual([`${LINE}bad_answer (invalid_request)`]);
    // A field error that is no name is not named.
    expect(await linesOf({}, [{ status: 400, json: { error: 'Invalid Request geheim-123' } }])).toEqual([`${LINE}bad_answer`]);

    // At the start (F11).
    await setUp({ device: { pendingPolls: 0 } });
    lines.length = 0;
    n.answers['device/code'].push({ status: 400, json: { error: 'invalid_scope', error_description: 'geheim-123' } });
    expect(await codeOf(signIns.start())).toBe('gdrive_signin_failed');
    expect(lines).toEqual([`${LINE}bad_answer (invalid_scope)`]);
    all.push(...lines);
    lines.length = 0;
    n.answers['device/code'].push(new TypeError('fetch failed geheim-123'));
    expect(await codeOf(signIns.start())).toBe('gdrive_unreachable');
    expect(lines).toEqual([`${LINE}unreachable`]);
    all.push(...lines);

    // A sign-in that succeeds, a new start, a drop and close: no line (F30).
    lines.length = 0;
    const replaced = await signIns.start();
    const good = await signIns.start();
    expect(await codeOf(() => signIns.state(replaced.signInId))).toBe('gdrive_signin_not_found');
    await advance(PAUSE);
    expect(signIns.state(good.signInId).phase).toBe('signed_in');
    await signIns.drop(good.signInId);
    const waiting = await signIns.start();
    n.answers.token.push('hang');
    await advance(PAUSE);
    await signIns.close();
    expect(await codeOf(() => signIns.state(waiting.signInId))).toBe('gdrive_signin_not_found');
    expect(lines).toEqual([]);

    // No line holds the device code, the access, the refresh token, the user code or the client secret.
    expect(all).toHaveLength(7);
    for (const line of all) {
      for (const secret of [...SECRETS, 'WDJB']) expect(line).not.toContain(secret);
    }
  });

  it('fails a sign-in whose file cannot be written, with one line and nothing left', async () => {
    fakeTime();
    await setUp({ device: { pendingPolls: 0 } });
    // The folder it is handed is not there (as after a full or broken disk): the write fails.
    const missing = path.join(configDir, 'nicht-da', 'auch-nicht');
    vi.spyOn(targetSecrets, 'tmpDir').mockReturnValue(missing);
    const { signInId } = await signIns.start();
    await advance(PAUSE);
    expect(signIns.state(signInId)).toStrictEqual({ phase: 'failed', code: 'gdrive_signin_failed' });
    expect(await codeOf(() => signIns.signedIn(signInId))).toBe('gdrive_signin_not_found');
    expect(lines).toEqual([`${LINE}write_failed`]);
    expect(fs.existsSync(path.join(configDir, 'nicht-da'))).toBe(false);
    expect(tmpFolders()).toEqual([]);
  });

  it('hands a route nothing but the id, the code, Google\'s page, the time and the path', async () => {
    fakeTime();
    await setUp({ device: { pendingPolls: 1 } });
    const started = await signIns.start();
    // Built field by field: a field that DeviceCode gains does not travel on (deviceCode, intervalMs, expiresInMs).
    expect(Object.keys(started)).toEqual(['signInId', 'userCode', 'verificationUrl', 'expiresAt']);
    const waiting = signIns.state(started.signInId);
    expect(Object.keys(waiting)).toEqual(['phase', 'code']);
    await advance(PAUSE);
    await advance(PAUSE);
    const done = signIns.state(started.signInId);
    const signedIn = signIns.signedIn(started.signInId);
    expect(Object.keys(signedIn)).toEqual(['configFile']);
    // Each copy is new: what a route does with it changes nothing here.
    (signedIn as { configFile: string }).configFile = 'anders';
    expect(signIns.signedIn(started.signInId).configFile).toBe(path.join(tmpFolder(started.signInId), 'rclone.conf'));
    // Searched without the random id, which could hold a made-up value by chance.
    for (const value of [{ ...started, signInId: 'ID' }, waiting, done]) {
      const text = JSON.stringify(value);
      for (const secret of SECRETS) expect(text).not.toContain(secret);
    }
  });

  it('has no endpoints unless a test gives them', async () => {
    fakeTime();
    // No stand-in: the answers are given in place of Google, and fetchImpl sees every address.
    signIns = new GoogleSignIns({ clients: { get: () => client }, targetSecrets, fetchImpl: n.fetchImpl, log: (line) => lines.push(line) });
    made.push(signIns);
    n.answers['device/code'].push({
      status: 200, json: { device_code: 'DC1', user_code: 'WDJB-MJHT', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 1 },
    });
    n.answers.token.push({ status: 403, json: { error: 'slow_down' } }, { status: 200, json: ACCESS });
    const before = Date.now();
    const started = await signIns.start();
    // What the app hands the device flow: the waiting time, its signal and fetchImpl; no addresses, no pauses, no sleep.
    expect(vi.mocked(waitForToken).mock.calls).toHaveLength(1);
    expect(vi.mocked(waitForToken).mock.calls[0]![2]).toStrictEqual({
      limitMs: GDRIVE_SIGN_IN_MS, signal: expect.any(AbortSignal), fetchImpl: n.fetchImpl,
    });
    // The waiting time is GDRIVE_SIGN_IN_MS (900 s < Google's 1800 s).
    expect(Date.parse(started.expiresAt) - before).toBeGreaterThanOrEqual(GDRIVE_SIGN_IN_MS);
    expect(Date.parse(started.expiresAt) - before).toBeLessThan(1_800_000);
    // The device flow's own pauses: GDRIVE_POLL_MIN_MS (Google said 1 s), then GDRIVE_SLOW_DOWN_MS more after slow_down.
    await advance(GDRIVE_POLL_MIN_MS - 1);
    expect(n.urls).toHaveLength(1);
    await advance(1);
    expect(n.urls).toHaveLength(2);
    await advance(GDRIVE_POLL_MIN_MS + GDRIVE_SLOW_DOWN_MS - 1);
    expect(n.urls).toHaveLength(2);
    await advance(1);
    expect(n.urls).toEqual(['https://oauth2.googleapis.com/device/code', 'https://oauth2.googleapis.com/token', 'https://oauth2.googleapis.com/token']);
    expect(n.urls).toEqual([GOOGLE_ENDPOINTS.deviceCodeUrl, GOOGLE_ENDPOINTS.tokenUrl, GOOGLE_ENDPOINTS.tokenUrl]);
    // The file of the running app: no other address for Google.
    const section = parseConfig(fs.readFileSync(signIns.signedIn(started.signInId).configFile, 'utf8'))[REMOTE]!;
    expect(Object.keys(section)).toEqual(['type', 'client_id', 'client_secret', 'scope', 'token', 'use_trash', 'stop_on_upload_limit']);
    expect(lines).toEqual([]);
  });

  it('ends every waiting at close', async () => {
    fakeTime();
    await setUp({ device: { pendingPolls: 1_000 } });

    // While it waits for the pause.
    const waiting = await signIns.start();
    await advance(PAUSE);
    expect(n.events).toEqual(['ask device/code', 'ask token']);
    await signIns.close();
    expect(await codeOf(() => signIns.state(waiting.signInId))).toBe('gdrive_signin_not_found');
    await advance(10 * PAUSE);
    expect(n.events).toEqual(['ask device/code', 'ask token']);
    // Nothing starts after close, nothing is asked.
    expect(await codeOf(signIns.start())).toBe('gdrive_signin_failed');
    expect(n.events).toHaveLength(2);
    expect([...open]).toEqual([]);

    // While a question is out: it is aborted, and close waits for the end.
    signIns = make();
    const asking = await signIns.start();
    n.answers.token.push('hang');
    await advance(PAUSE);
    expect(n.events.slice(2)).toEqual(['ask device/code', 'ask token']);
    await signIns.close();
    expect(n.events.slice(4)).toEqual(['aborted token']);
    expect(await codeOf(() => signIns.state(asking.signInId))).toBe('gdrive_signin_not_found');

    // After the access: the folder goes.
    signIns = make();
    n.answers.token.push({ status: 200, json: ACCESS });
    const done = await signIns.start();
    await advance(PAUSE);
    expect(fs.existsSync(signIns.signedIn(done.signInId).configFile)).toBe(true);
    await signIns.close();
    expect(fs.existsSync(tmpFolder(done.signInId))).toBe(false);
    expect(await codeOf(() => signIns.signedIn(done.signInId))).toBe('gdrive_signin_not_found');

    // While a start is out: it ends without a sign-in.
    signIns = make();
    n.answers['device/code'].push('hang');
    const starting = codeOf(signIns.start());
    await flush();
    await signIns.close();
    expect(await starting).toBe('gdrive_signin_failed');
    expect(n.events.at(-1)).toBe('aborted device/code');

    // The access comes after close has begun (from a fetch that does not heed the signal): nothing is written.
    signIns = make();
    const late = await signIns.start();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    n.answers.token.push(async () => {
      await gate;
      return new Response(JSON.stringify(ACCESS), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    await advance(PAUSE);
    const closing = signIns.close();
    release();
    await closing;
    await flush();
    expect(await codeOf(() => signIns.state(late.signInId))).toBe('gdrive_signin_not_found');
    expect(tmpFolders()).toEqual([]);
    expect([...open]).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('drops a sign-in while it waits, after its access and after its failure', async () => {
    fakeTime();
    await setUp({ device: { pendingPolls: 1_000 } });

    // While a question is out: it is aborted, and the drop settles after the end.
    const waiting = await signIns.start();
    n.answers.token.push('hang');
    await advance(PAUSE);
    await signIns.drop(waiting.signInId);
    expect(n.events).toEqual(['ask device/code', 'ask token', 'aborted token']);
    expect(await codeOf(() => signIns.state(waiting.signInId))).toBe('gdrive_signin_not_found');
    await advance(10 * PAUSE);
    expect(n.events).toHaveLength(3);

    n.answers.token.push({ status: 200, json: ACCESS });
    const done = await signIns.start();
    await advance(PAUSE);
    const file = signIns.signedIn(done.signInId).configFile;
    expect(fs.existsSync(file)).toBe(true);
    await signIns.drop(done.signInId);
    expect(fs.existsSync(tmpFolder(done.signInId))).toBe(false);
    expect(await codeOf(() => signIns.signedIn(done.signInId))).toBe('gdrive_signin_not_found');

    n.answers.token.push({ status: 403, json: { error: 'access_denied' } });
    const denied = await signIns.start();
    await advance(PAUSE);
    expect(signIns.state(denied.signInId).phase).toBe('failed');
    await signIns.drop(denied.signInId);
    expect(await codeOf(() => signIns.state(denied.signInId))).toBe('gdrive_signin_not_found');

    // Unknown or dropped already: nothing.
    await signIns.drop(done.signInId);
    await signIns.drop('00000000-0000-4000-8000-000000000000');
    await signIns.drop('../../etc');
    expect(tmpFolders()).toEqual([]);
    expect([...open]).toEqual([]);
    // Only the denial wrote a line; the drops none.
    expect(lines).toEqual([`${LINE}denied (access_denied)`]);
  });

  it('asks Google again and closes only after the old waiting has ended', async () => {
    await setUp({ device: { pendingPolls: 1_000 } });
    /** A waiting that ends (cancelled) only when the test releases it after its signal. */
    function slowToEnd(): () => void {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(waitForToken).mockImplementationOnce(async (_client, _code, options) => {
        await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }));
        await gate;
        throw new DeviceFlowError('cancelled');
      });
      return release;
    }

    const release = slowToEnd();
    const first = await signIns.start();
    let settled = false;
    const second = signIns.start().finally(() => {
      settled = true;
    });
    await flush();
    // The page forgets the old one at once, but Google is not asked again while its waiting is still ending.
    expect(await codeOf(() => signIns.state(first.signInId))).toBe('gdrive_signin_not_found');
    expect(n.events).toEqual(['ask device/code']);
    expect(settled).toBe(false);
    release();
    const started = await second;
    expect(n.events).toEqual(['ask device/code', 'ask device/code']);
    expect(signIns.state(started.signInId)).toStrictEqual({ phase: 'waiting', code: null });

    // close ends every waiting and waits for it.
    const other = make();
    const releaseOther = slowToEnd();
    await other.start();
    let closed = false;
    const closing = other.close().then(() => {
      closed = true;
    });
    await flush();
    expect(closed).toBe(false);
    releaseOther();
    await closing;
    expect(closed).toBe(true);
    expect(lines).toEqual([]);
  });

  it('ends every sign-in, waiting or finished, at endAll, and starts again after it', async () => {
    fakeTime();
    await setUp({ device: { pendingPolls: 1_000 } });

    // A finished one: ended, its folder gone.
    n.answers.token.push({ status: 200, json: ACCESS });
    const done = await signIns.start();
    await advance(PAUSE);
    expect(fs.existsSync(signIns.signedIn(done.signInId).configFile)).toBe(true);
    await signIns.endAll();
    expect(await codeOf(() => signIns.signedIn(done.signInId))).toBe('gdrive_signin_not_found');
    expect(await codeOf(() => signIns.state(done.signInId))).toBe('gdrive_signin_not_found');
    expect(tmpFolders()).toEqual([]);

    // A waiting one with a question out: the question is aborted, and nothing is asked or written afterwards.
    const waiting = await signIns.start();
    n.answers.token.push('hang');
    await advance(PAUSE);
    const asked_ = n.events.length;
    await signIns.endAll();
    expect(n.events.slice(asked_ - 1)).toEqual(['ask token', 'aborted token']);
    expect(await codeOf(() => signIns.state(waiting.signInId))).toBe('gdrive_signin_not_found');
    await advance(10 * PAUSE);
    expect(n.events).toHaveLength(asked_ + 1);
    expect(tmpFolders()).toEqual([]);

    // Again, and with no sign-in at all: harmless, it never rejects.
    await expect(signIns.endAll()).resolves.toBeUndefined();
    await expect(signIns.endAll()).resolves.toBeUndefined();

    // A start after it works as ever.
    n.answers.token.push({ status: 200, json: ACCESS });
    const again = await signIns.start();
    await advance(PAUSE);
    expect(signIns.state(again.signInId)).toStrictEqual({ phase: 'signed_in', code: null });
    expect(tmpFolders()).toEqual([again.signInId]);
    expect(lines).toEqual([]);
  });

  it('ends at endAll also the sign-in of a start that is out', async () => {
    await setUp();
    let deliver!: () => void;
    const gate = new Promise<void>((resolve) => {
      deliver = resolve;
    });
    n.answers['device/code'].push(async () => {
      await gate;
      return new Response(JSON.stringify({
        device_code: 'DC1', user_code: 'WDJB-MJHT', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const starting = signIns.start();
    await flush();
    let ended = false;
    const ending = signIns.endAll().then(() => {
      ended = true;
    });
    await flush();
    // It waits for the start that is out, then ends what that start made.
    expect(ended).toBe(false);
    deliver();
    const started = await starting;
    await ending;
    expect(await codeOf(() => signIns.state(started.signInId))).toBe('gdrive_signin_not_found');
    expect(tmpFolders()).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('runs exclusive work one after another, also after a failed one, and close does not wait for it', async () => {
    await setUp();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = signIns.exclusive(async () => {
      order.push('first in');
      await gate;
      order.push('first out');
      throw new Error('bare');
    });
    const second = signIns.exclusive(async () => {
      order.push('second');
      return 2;
    });
    await flush();
    expect(order).toEqual(['first in']);
    release();
    await expect(first).rejects.toThrow('bare');
    await expect(second).resolves.toBe(2);
    expect(order).toEqual(['first in', 'first out', 'second']);
    // A work that throws at once breaks the order of the next no more than one that rejects.
    await expect(signIns.exclusive(() => {
      throw new TypeError('at once');
    })).rejects.toBeInstanceOf(TypeError);
    await expect(signIns.exclusive(async () => 3)).resolves.toBe(3);

    // The stop of the app does not wait for a work that runs: close settles while it still runs.
    let releaseHeld!: () => void;
    const held = signIns.exclusive(() => new Promise<string>((resolve) => {
      releaseHeld = () => resolve('held');
    }));
    await flush();
    await signIns.close();
    releaseHeld();
    await expect(held).resolves.toBe('held');
  });

  it('writes nothing when the sign-in ends as the access comes', async () => {
    fakeTime();
    await setUp();
    const tmpDir = vi.spyOn(targetSecrets, 'tmpDir');
    const TOKEN = '{"access_token":"A1","token_type":"Bearer","refresh_token":"R0","expiry":"2026-12-03T11:00:00.000Z"}';

    // (A new start ends the running one only after the starts before it: never in the same moment.)
    for (const end of ['drop', 'close'] as const) {
      let id = '';
      let deliver!: () => void;
      const gate = new Promise<void>((resolve) => {
        deliver = resolve;
      });
      // The access comes, and in the same moment the sign-in is dropped or the app stops.
      vi.mocked(waitForToken).mockImplementationOnce(async () => {
        await gate;
        if (end === 'drop') void signIns.drop(id);
        else void signIns.close();
        return TOKEN;
      });
      ({ signInId: id } = await signIns.start());
      deliver();
      await n.idle();
      expect(await codeOf(() => signIns.state(id)), end).toBe('gdrive_signin_not_found');
      expect(tmpDir, end).not.toHaveBeenCalled();
    }
    // No time of a sign-in is left: a keep timer would be.
    expect([...open]).toEqual([]);
    expect(tmpFolders()).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('keeps no timer that holds the app\'s process', async () => {
    // Real timers: a pause of 1 s (Google says interval 1, pollMinMs 0).
    signIns = new GoogleSignIns({
      clients: { get: () => client }, targetSecrets, fetchImpl: n.fetchImpl, log: (line) => lines.push(line),
      times: { signInMs: 60_000, keepMs: 60_000, pollMinMs: 0, slowDownMs: 0 },
    });
    made.push(signIns);
    n.answers['device/code'].push({
      status: 200, json: { device_code: 'DC1', user_code: 'WDJB-MJHT', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 1 },
    });
    n.answers.token.push({ status: 200, json: ACCESS });
    // Every timer made through the global setTimeout from here on (vi.waitFor keeps its own, untouched by the spy).
    const timers: NodeJS.Timeout[] = [];
    const original = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const timer = original(callback, ms, ...args);
      timers.push(timer);
      return timer;
    }) as typeof setTimeout);
    const { signInId } = await signIns.start();
    // The limit of the request, the time of the waiting and the pause: none holds the process.
    expect(timers.length).toBeGreaterThanOrEqual(3);
    expect(timers.filter((timer) => timer.hasRef())).toEqual([]);
    await vi.waitFor(() => expect(signIns.state(signInId).phase).toBe('signed_in'), { timeout: 10_000, interval: 50 });
    // And the time a finished sign-in is kept.
    const kept = timers.length;
    expect(kept).toBeGreaterThan(3);
    expect(timers.filter((timer) => timer.hasRef())).toEqual([]);
  });
});
