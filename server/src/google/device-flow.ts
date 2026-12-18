import { GDRIVE_POLL_MIN_MS, GDRIVE_REQUEST_MS, GDRIVE_SLOW_DOWN_MS } from '../limits.ts';

// The sign-in at Google with a short code (OAuth 2.0 for TV and limited-input devices; Spec G2, G4, G5, G7). The only
// code of the app and of the program that talks to Google's sign-in, with Node's fetch, never with a program.
//
// What it sends: two calls, each a POST with a form in its body (never a query string): device/code with the client id
// and the one scope drive.file; token with the client id, the client secret, the device code and the grant type. Never
// any other address, and never Google's revoke address (it would end every sign-in of the owner's project, also those
// of his targets; F17). A redirect is not followed (`redirect: 'manual'`): it is a bad answer, so the body with the
// secret never travels anywhere else.
//
// What it keeps of an answer: the fields it needs, after checking each, and of Google's field `error` only its name
// when it looks like one (/^[a-z_]{1,40}$/, F11). Google's `error_description` is read only to tell two kinds of
// invalid_client apart and never kept. No answer, no secret and no error of fetch or of JSON.parse (V8 quotes the
// text it could not parse) ever goes into an error of this module: every error is a DeviceFlowError whose message is
// `google device flow: <kind>`, without a cause. This module writes no log line.

export interface GoogleEndpoints {
  deviceCodeUrl: string;
  tokenUrl: string;
}

/** Google's own addresses: the only ones the app and the program use. Only a test hands in others. */
export const GOOGLE_ENDPOINTS: GoogleEndpoints = Object.freeze({
  deviceCodeUrl: 'https://oauth2.googleapis.com/device/code',
  tokenUrl: 'https://oauth2.googleapis.com/token',
});

/** The one right the app asks for: the files this client made (P0: allowed in the device flow). */
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

export type DeviceFlowErrorKind = 'client_not_found' | 'client_wrong_type' | 'client_refused' | 'denied' | 'expired'
  | 'unreachable' | 'timed_out' | 'bad_answer' | 'bad_page' | 'cancelled';

/**
 * The message is `google device flow: <kind>`; never Google's words, a code or a secret. `googleError`: Google's field
 * `error` of the answer, only when it matches /^[a-z_]{1,40}$/ (an OAuth error name, no secret), else null; never
 * `error_description` (F11). It goes into a log line, never to the page, never into the database.
 */
export class DeviceFlowError extends Error {
  readonly kind: DeviceFlowErrorKind;
  readonly googleError: string | null;

  constructor(kind: DeviceFlowErrorKind, googleError: string | null = null) {
    super(`google device flow: ${kind}`);
    this.name = 'DeviceFlowError';
    this.kind = kind;
    this.googleError = googleError;
  }
}

export interface DeviceCode {
  /** A secret: it goes to Google's token address in a body and nowhere else. */
  deviceCode: string;
  /** What the owner types at Google; shown on the page. */
  userCode: string;
  /** Google's page for the code, checked: https and google.com or a name under it. */
  verificationUrl: string;
  expiresInMs: number;
  intervalMs: number;
}

export interface FlowOptions {
  /** Only a test gives others than GOOGLE_ENDPOINTS. */
  endpoints?: GoogleEndpoints;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** The limit of one call, from the request to the end of its answer; GDRIVE_REQUEST_MS unless a test gives another. */
  requestMs?: number;
}

export type PollAnswer = { kind: 'pending' } | { kind: 'slow_down' } | { kind: 'token'; token: string };

/** The largest answer read: Google's answers are well under 4 KiB; whatever is longer is not read to its end. */
const ANSWER_BYTES_MAX = 65_536;
/** setTimeout takes no longer delay (a longer one would strike after 1 ms). */
const TIMER_MS_MAX = 2_147_483_647;
const GOOGLE_ERROR = /^[a-z_]{1,40}$/;
const USER_CODE = /^[A-Za-z0-9-]{4,32}$/;
/** A device code, an access, a refresh token: visible ASCII, no space, as Google hands them out (at most 2048 bytes). */
const OPAQUE = /^[\x21-\x7e]{1,4096}$/;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** The device code of checkClient: made up, so the code Google gave the check is never used (Spec G4). */
const INVENTED_DEVICE_CODE = 'AH-1Ng-check-of-the-client-by-unraid-backup';

type Json = Record<string, unknown>;

interface Answer {
  status: number;
  /** The body as a JSON object; null when it is none (empty, cut off, too long, not JSON, a list). */
  json: Json | null;
}

/** Ends a race with a signal: never carries anything of the work. */
const ABORTED = Symbol('aborted');

/**
 * `work`, or the rejection ABORTED as soon as `signal` aborts, whichever comes first. A late failure of the work is
 * swallowed (no unhandled rejection); a late answer has its body cancelled.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal, onLate?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const onAbort = (): void => {
      if (done) return;
      done = true;
      reject(ABORTED);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (done) {
          try {
            onLate?.(value);
          } catch {
            // Nothing of a late answer matters any more.
          }
          return;
        }
        done = true;
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (done) return;
        done = true;
        reject(err);
      },
    );
  });
}

/** The body, at most ANSWER_BYTES_MAX bytes; null when it is longer. The stream is always ended. */
async function readCapped(res: Response, signal: AbortSignal): Promise<Buffer | null> {
  if (res.body === null) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) break;
      total += value.byteLength;
      if (total > ANSWER_BYTES_MAX) return null;
      chunks.push(value);
    }
  } finally {
    // After the end a no-op; after a limit, a signal or too many bytes it stops the stream (and its connection).
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

/** The body as a JSON object, or null. JSON.parse's error quotes the text: it is dropped here, never passed on. */
function jsonOf(body: Buffer | null): Json | null {
  if (body === null || body.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Json) : null;
  } catch {
    return null;
  }
}

/**
 * One POST with a form, within its limit. Ends with an Answer, or a DeviceFlowError: `cancelled` (the caller's signal,
 * also when it was aborted already: then nothing is sent), `timed_out` (the limit, also while the body is read),
 * `unreachable` (fetch failed, also while the body is read). The timer of the limit is always cleared.
 */
async function post(url: string, form: Record<string, string>, options: FlowOptions): Promise<Answer> {
  const outer = options.signal;
  if (outer?.aborted === true) throw new DeviceFlowError('cancelled');
  const fetchImpl = options.fetchImpl ?? fetch;
  const requestMs = Math.min(options.requestMs ?? GDRIVE_REQUEST_MS, TIMER_MS_MAX);
  const limit = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    limit.abort();
  }, requestMs);
  // A limit alone keeps the process from nothing.
  timer.unref?.();
  const signal = outer === undefined ? limit.signal : AbortSignal.any([limit.signal, outer]);
  const failed = (): DeviceFlowError => {
    if (timedOut) return new DeviceFlowError('timed_out');
    if (outer?.aborted === true) return new DeviceFlowError('cancelled');
    return new DeviceFlowError('unreachable');
  };
  try {
    let res: Response;
    try {
      const sent = Promise.resolve().then(() => fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
        redirect: 'manual',
        signal,
      }));
      res = await untilAborted(sent, signal, (late) => {
        late.body?.cancel().catch(() => {});
      });
    } catch {
      // Whatever fetch threw (it may quote its request) is dropped.
      throw failed();
    }
    let body: Buffer | null;
    try {
      body = await readCapped(res, signal);
    } catch {
      throw failed();
    }
    return { status: res.status, json: jsonOf(body) };
  } finally {
    clearTimeout(timer);
  }
}

/** Google's error name of an answer, when it is one (F11); never its description. */
function googleErrorOf(json: Json | null): string | null {
  const error = json?.error;
  return typeof error === 'string' && GOOGLE_ERROR.test(error) ? error : null;
}

function descriptionHas(json: Json | null, words: string): boolean {
  const description = json?.error_description;
  return typeof description === 'string' && description.includes(words);
}

/** A whole number of seconds > 0, as milliseconds; null otherwise. */
function secondsAsMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null;
  const ms = value * 1000;
  return Number.isSafeInteger(ms) ? ms : null;
}

/** Google's page for the code as the app hands it on, or null: https, no user in it, google.com or a name under it. */
function googlePage(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  if (url.hostname !== 'google.com' && !url.hostname.endsWith('.google.com')) return null;
  return url.href;
}

/** POST device/code with client_id and DRIVE_FILE_SCOPE, within GDRIVE_REQUEST_MS. */
export async function requestDeviceCode(clientId: string, options: FlowOptions = {}): Promise<DeviceCode> {
  const endpoints = options.endpoints ?? GOOGLE_ENDPOINTS;
  const { status, json } = await post(endpoints.deviceCodeUrl, { client_id: clientId, scope: DRIVE_FILE_SCOPE }, options);
  const googleError = googleErrorOf(json);
  if (status === 200) {
    if (json === null) throw new DeviceFlowError('bad_answer');
    const deviceCode = json.device_code;
    const userCode = json.user_code;
    const expiresInMs = secondsAsMs(json.expires_in);
    // RFC 8628: interval may be left out, then it is 5 s. Present, it must be a whole number of seconds.
    const intervalMs = json.interval === undefined ? 5_000 : secondsAsMs(json.interval);
    if (typeof deviceCode !== 'string' || !OPAQUE.test(deviceCode)) throw new DeviceFlowError('bad_answer', googleError);
    if (typeof userCode !== 'string' || !USER_CODE.test(userCode)) throw new DeviceFlowError('bad_answer', googleError);
    if (expiresInMs === null || intervalMs === null) throw new DeviceFlowError('bad_answer', googleError);
    // Google names it verification_url; RFC 8628 verification_uri. The first one present counts.
    const verificationUrl = googlePage(json.verification_url !== undefined ? json.verification_url : json.verification_uri);
    if (verificationUrl === null) throw new DeviceFlowError('bad_page', googleError);
    return { deviceCode, userCode, verificationUrl, expiresInMs, intervalMs };
  }
  // 401 as Google answers (P3); 400 as RFC 6749 allows it: judged by the name alike.
  if ((status === 401 || status === 400) && googleError === 'invalid_client') {
    // P3: "Invalid client type." for a client that is not "TVs and Limited Input devices".
    throw new DeviceFlowError(descriptionHas(json, 'Invalid client type') ? 'client_wrong_type' : 'client_not_found', googleError);
  }
  // Google's quota (403 rate_limit_exceeded, P0) or a 403 without a readable name. A 403 with another name is Google
  // refusing the device flow for this client (restricted_client, org_internal; G2): a bad answer with its name in the
  // log, never "not reachable" (F11).
  if (status === 403 && (googleError === null || googleError === 'rate_limit_exceeded')) throw new DeviceFlowError('unreachable', googleError);
  // Too many requests, an outage.
  if (status === 429 || (status >= 500 && status <= 599)) throw new DeviceFlowError('unreachable', googleError);
  throw new DeviceFlowError('bad_answer', googleError);
}

/** POST token with the device code; `token` is rclone's token line (Spec G7). */
export async function pollToken(
  client: GoogleClient,
  deviceCode: string,
  options: FlowOptions & { now?: () => Date } = {},
): Promise<PollAnswer> {
  const endpoints = options.endpoints ?? GOOGLE_ENDPOINTS;
  const { status, json } = await post(endpoints.tokenUrl, {
    client_id: client.clientId, client_secret: client.clientSecret, device_code: deviceCode, grant_type: DEVICE_GRANT,
  }, options);
  const googleError = googleErrorOf(json);
  if (status === 200) {
    if (json === null) throw new DeviceFlowError('bad_answer');
    const { access_token: accessToken, refresh_token: refreshToken } = json;
    // RFC 6749: scope may be left out when it is what was asked for, here DRIVE_FILE_SCOPE.
    const scope = json.scope === undefined ? DRIVE_FILE_SCOPE : json.scope;
    const expiresInMs = secondsAsMs(json.expires_in);
    if (typeof accessToken !== 'string' || !OPAQUE.test(accessToken)) throw new DeviceFlowError('bad_answer', googleError);
    if (typeof refreshToken !== 'string' || !OPAQUE.test(refreshToken)) throw new DeviceFlowError('bad_answer', googleError);
    if (expiresInMs === null || typeof scope !== 'string') throw new DeviceFlowError('bad_answer', googleError);
    // He took the right away on Google's page (granular consent): without drive.file the access is worth nothing.
    if (!scope.split(/\s+/).includes(DRIVE_FILE_SCOPE)) throw new DeviceFlowError('denied', googleError);
    const expiry = new Date((options.now?.() ?? new Date()).getTime() + expiresInMs);
    if (!Number.isFinite(expiry.getTime())) throw new DeviceFlowError('bad_answer', googleError);
    const token = JSON.stringify({ access_token: accessToken, token_type: 'Bearer', refresh_token: refreshToken, expiry: expiry.toISOString() });
    return { kind: 'token', token };
  }
  // Google answers 428 and 403 (P0); RFC 8628 answers 400. A false "pending" only waits until the limit.
  if ((status === 428 || status === 400) && googleError === 'authorization_pending') return { kind: 'pending' };
  if ((status === 403 || status === 400) && googleError === 'slow_down') return { kind: 'slow_down' };
  if (status === 403 && googleError === 'access_denied') throw new DeviceFlowError('denied', googleError);
  if (status === 400 && (googleError === 'expired_token' || googleError === 'invalid_grant')) throw new DeviceFlowError('expired', googleError);
  // 401 as Google answers (P3); 400 as RFC 6749 allows it: by the name alone a right secret is never refused.
  if ((status === 401 || status === 400) && googleError === 'invalid_client') {
    // P3: "This client is not allowed to use the device flow." for a client of another type.
    throw new DeviceFlowError(descriptionHas(json, 'not allowed to use the device flow') ? 'client_wrong_type' : 'client_refused', googleError);
  }
  // Busy or down: the sign-in asks again, as after a network error (F31).
  if (status === 429 || (status >= 500 && status <= 599)) throw new DeviceFlowError('unreachable', googleError);
  throw new DeviceFlowError('bad_answer', googleError);
}

/** A pause that ends early when `signal` aborts; its timer keeps the process from nothing and is cleared at the end. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Asks until a token, an end, `limitMs` (→ 'expired') or `signal` (→ 'cancelled'): pause max(intervalMs, GDRIVE_POLL_MIN_MS),
 * plus GDRIVE_SLOW_DOWN_MS after each slow_down; an 'unreachable' or 'timed_out' answer is asked again at the next pause.
 * The first question comes after the first pause; none comes after the end. No timer outlives it.
 */
export async function waitForToken(
  client: GoogleClient,
  code: DeviceCode,
  options: FlowOptions & { limitMs: number; pollMinMs?: number; slowDownMs?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> },
): Promise<string> {
  const outer = options.signal;
  if (outer?.aborted === true) throw new DeviceFlowError('cancelled');
  const sleep = options.sleep ?? pause;
  const slowDownMs = options.slowDownMs ?? GDRIVE_SLOW_DOWN_MS;
  // The code's lifetime ends the waiting too, whatever limit the caller gives (G5); it ends as the limit does: expired.
  const lifetimeMs = Number.isFinite(code.expiresInMs) ? Math.max(0, code.expiresInMs) : options.limitMs;
  const limitMs = Math.min(options.limitMs, lifetimeMs, TIMER_MS_MAX);
  // Never below the minimum, whatever Google says (a NaN would make setTimeout strike at once).
  const interval = Number.isFinite(code.intervalMs) ? code.intervalMs : 0;
  let pauseMs = Math.max(interval, options.pollMinMs ?? GDRIVE_POLL_MIN_MS);

  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), limitMs);
  timer.unref?.();
  const signal = outer === undefined ? limit.signal : AbortSignal.any([limit.signal, outer]);
  /** The end the waiting has come to by a signal: the caller's first, then the limit. */
  const ended = (): DeviceFlowError | null => {
    if (outer?.aborted === true) return new DeviceFlowError('cancelled');
    if (limit.signal.aborted) return new DeviceFlowError('expired');
    return null;
  };
  try {
    for (;;) {
      await sleep(Math.min(pauseMs, limitMs), signal);
      const before = ended();
      if (before !== null) throw before;
      let answer: PollAnswer;
      try {
        answer = await pollToken(client, code.deviceCode, {
          endpoints: options.endpoints, fetchImpl: options.fetchImpl, requestMs: options.requestMs, signal,
        });
      } catch (err) {
        const by = ended();
        if (by !== null) throw by;
        if (err instanceof DeviceFlowError && (err.kind === 'unreachable' || err.kind === 'timed_out')) continue;
        throw err;
      }
      if (answer.kind === 'token') return answer.token;
      if (answer.kind === 'slow_down') pauseMs += slowDownMs;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Spec G4: device/code (type), then token with an invented device code; only invalid_client there is 'client_refused'.
 * What it proves: a good answer of device/code shows that Google knows the client id, that the client may use the
 * device flow (type "TVs and Limited Input devices") and may ask for drive.file. What it does not prove: the secret.
 * Google answers invalid_client at /token for a client it does not take; any other answer there only fails to refute
 * the secret (with an invented code Google may look at the code first). Errors of device/code end the check as they
 * are; at /token unreachable, timed_out and cancelled end it too (the secret was not asked), everything else passes.
 */
export async function checkClient(client: GoogleClient, options: FlowOptions = {}): Promise<void> {
  // The code it hands out is neither shown nor used: it runs out at Google unused.
  await requestDeviceCode(client.clientId, options);
  try {
    await pollToken(client, INVENTED_DEVICE_CODE, options);
  } catch (err) {
    if (!(err instanceof DeviceFlowError)) throw err;
    // Both kinds are a 401 invalid_client at /token. The type was proven at device/code just before.
    if (err.kind === 'client_refused' || err.kind === 'client_wrong_type') throw new DeviceFlowError('client_refused', err.googleError);
    if (err.kind === 'unreachable' || err.kind === 'timed_out' || err.kind === 'cancelled') throw err;
  }
}
