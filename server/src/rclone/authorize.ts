import { type ChildProcess, spawn } from 'node:child_process';
import http from 'node:http';
import { KILL_AFTER_MS, limitStruck, SIGN_IN_START_MS } from '../limits.ts';
import { LineReader } from '../restic/parse.ts';
import type { OneDriveEndpoints } from './config.ts';
import { rcloneEnv } from './env.ts';

// The sign-in at Microsoft through `rclone authorize onedrive <blob> --auth-no-open-browser` (Spec E2 to E4). rclone
// listens on 127.0.0.1:53682 (fixed in its source), names its page on stderr, takes the code at / and, after the
// exchange at Microsoft, prints the access on stdout. What rclone prints is never logged, stored, answered or put in an
// error: of stderr the module keeps only the state of the link line and, per line, whether it names one of the ends
// below (a flag, not the line; the lines may carry Microsoft's text); of stdout only the access, read by
// tokenFromOutput. The access and the code live only in memory and in rclone's pipes, never in an argument.
// rclone waits for the code without end: the start limit, `limitMs`, `signal` and stop() end it (SIGTERM, KILL_AFTER_MS
// later SIGKILL). When this process exits while rclone runs, an exit hook kills it (under Linux a child does not end
// with its parent; Windows ends it anyway, probe O5). A parent killed hard leaves it behind under Linux (F25).

export const RCLONE_AUTH_PORT = 53682;
/** rclone's client id at Microsoft, as rclone 1.76.0 sends it. */
export const RCLONE_ONEDRIVE_CLIENT_ID = 'b15665d9-eda6-4092-8539-0eec376afd59';

export type AuthorizeErrorKind = 'port_busy' | 'code_refused' | 'client_refused' | 'no_page' | 'ended' | 'timed_out' | 'cancelled'
  | 'not_installed';

/** The message is `rclone authorize: <kind>`; never rclone's text. */
export class AuthorizeError extends Error {
  readonly kind: AuthorizeErrorKind;
  /**
   * The exit code rclone left with, also after an end the module asked for (cancelled, timed_out, no_page); null only
   * while there is none (never started, ended by a signal, or given up on). No kind is decided by it (exit 0 only lets
   * the module read the access).
   */
  readonly exitCode: number | null;

  constructor(kind: AuthorizeErrorKind, exitCode: number | null = null) {
    super(`rclone authorize: ${kind}`);
    this.name = 'AuthorizeError';
    this.kind = kind;
    this.exitCode = exitCode;
  }
}

const MICROSOFT_AUTH_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
const REDIRECT_URI = `http://localhost:${RCLONE_AUTH_PORT}/`;
const STATE = /^[A-Za-z0-9_-]{1,100}$/;
/** rclone's line on stderr (probe O1): the only line whose content the module reads. */
const LINK = /Please go to the following link: http:\/\/127\.0\.0\.1:53682\/auth\?state=([A-Za-z0-9_-]{1,100})\s*$/;
/** A second rclone, or another program, holds the port (probe O1). */
const PORT_BUSY = 'failed to start auth webserver';
/** Microsoft refused the code: expired, used or made up (probes O1, O4). */
const CODE_REFUSED = 'failed to get token: oauth2: "invalid_grant"';
/** Microsoft refused rclone's shared client id (F20). */
const CLIENT_REFUSED = /failed to get token: oauth2: "(invalid_client|unauthorized_client)"/;
/** rclone's stdout at success is a few hundred bytes; more is no access. */
const MAX_STDOUT_BYTES = 65_536;
const PASTE = /--->\n([^\n]*)\n<---End paste/;
const RAW_BASE64 = /^[A-Za-z0-9+/]+$/;
/** No space, no control character: the page's address goes into a link on the owner's page. */
const PLAIN_URL = /^[\x21-\x7e]+$/;

/** Base64 without padding (rclone: RawStdEncoding) of {"disable_site_permission":"true"} and, with endpoints, auth_url and token_url. */
export function authorizeBlob(endpoints: OneDriveEndpoints | null): string {
  const blob: Record<string, string> = { disable_site_permission: 'true' };
  if (endpoints !== null) {
    blob.auth_url = endpoints.authUrl;
    blob.token_url = endpoints.tokenUrl;
  }
  return Buffer.from(JSON.stringify(blob), 'utf8').toString('base64').replace(/=+$/, '');
}

/** The one value of `name`; null when it is missing or given more than once. */
function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0]! : null;
}

/**
 * The page is Microsoft's (or, with endpoints, the stand-in's): it begins with
 * https://login.microsoftonline.com/common/oauth2/v2.0/authorize? (endpoints.authUrl + '?'), and its query has client_id
 * RCLONE_ONEDRIVE_CLIENT_ID, redirect_uri http://localhost:53682/, the state, and a scope without Sites.Read.All.
 */
export function isMicrosoftPage(url: string, state: string, endpoints: OneDriveEndpoints | null): boolean {
  if (typeof url !== 'string' || typeof state !== 'string' || !STATE.test(state) || !PLAIN_URL.test(url)) return false;
  const prefix = `${endpoints === null ? MICROSOFT_AUTH_URL : endpoints.authUrl}?`;
  if (!url.startsWith(prefix)) return false;
  const query = url.slice(prefix.length).split('#')[0]!;
  const params = new URLSearchParams(query);
  const scope = single(params, 'scope');
  return single(params, 'client_id') === RCLONE_ONEDRIVE_CLIENT_ID
    && single(params, 'redirect_uri') === REDIRECT_URI
    && single(params, 'state') === state
    && scope !== null && scope !== ''
    && !scope.split(' ').includes('Sites.Read.All');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The JSON object in `text`, or null. JSON.parse quotes a piece of its input in its message: nothing of it goes on. */
function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function utf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value !== '';
}

/**
 * The token line from rclone's stdout: between `--->\n` and `\n<---End paste`, Base64 (Node would skip what is none,
 * so it is checked first), JSON, the field `token`, a JSON object with non-empty access_token and refresh_token, as
 * one line. Anything it cannot read: AuthorizeError('ended') (F13), never a SyntaxError or a piece of the output.
 */
export function tokenFromOutput(stdout: string): string {
  const blob = typeof stdout === 'string' ? PASTE.exec(stdout)?.[1] : undefined;
  if (blob === undefined || !RAW_BASE64.test(blob) || blob.length % 4 === 1) throw new AuthorizeError('ended');
  const decoded = utf8(Buffer.from(blob, 'base64'));
  const outer = decoded === null ? null : jsonObject(decoded);
  const line = outer?.token;
  const token = typeof line === 'string' ? jsonObject(line) : null;
  if (token === null || !nonEmpty(token.access_token) || !nonEmpty(token.refresh_token)) throw new AuthorizeError('ended');
  return JSON.stringify(token);
}

export interface AuthorizeHandle {
  readonly loginUrl: string;
  readonly state: string;
  /** rclone's token (one line of JSON with access_token and refresh_token, both non-empty), or AuthorizeError. */
  readonly token: Promise<string>;
  /** GET http://127.0.0.1:53682/?code=<code>&state=<state>, built anew; once. Rejects AuthorizeError('ended') when rclone is gone. */
  forward(code: string): Promise<void>;
  /** SIGTERM, KILL_AFTER_MS later SIGKILL; resolves once rclone has ended (token rejects 'cancelled' unless settled). */
  stop(): Promise<void>;
}

/** How rclone ended: the access, or the error for it. */
type Outcome = { token: string; error: null } | { token: null; error: AuthorizeError };

/** An end the module asks for; it is the outcome whatever rclone's exit code then is. */
type RequestedEnd = 'no_page' | 'timed_out' | 'cancelled';

function abortKind(signal: AbortSignal): RequestedEnd {
  return limitStruck(signal) === null ? 'cancelled' : 'timed_out';
}

/** A GET to rclone's port with no agent (rclone keeps no connection alive); the answer is read and dropped. */
function getLocal(path: string, onResponse: (res: http.IncomingMessage) => void, onError: () => void): http.ClientRequest {
  const req = http.get({ host: '127.0.0.1', port: RCLONE_AUTH_PORT, path, agent: false }, (res) => {
    res.on('error', () => {});
    res.resume();
    onResponse(res);
  });
  req.on('error', onError);
  return req;
}

/**
 * Starts `rclone authorize onedrive <blob> --auth-no-open-browser [--template <file>]` with RCLONE_CONFIG '' and
 * RCLONE_CACHE_DIR, reads the link from stderr and the redirect of /auth?state=… within SIGN_IN_START_MS, checks it with
 * isMicrosoftPage. `limitMs` (SIGN_IN_MS) ends rclone with 'timed_out'. Nothing rclone prints is logged.
 */
export function startAuthorize(opts: {
  binary: string; cacheDir: string; endpoints: OneDriveEndpoints | null; templateFile?: string; limitMs: number;
  signal?: AbortSignal; spawnProcess?: typeof spawn;
}): Promise<AuthorizeHandle> {
  const { signal, endpoints } = opts;
  if (!(typeof opts.limitMs === 'number' && Number.isFinite(opts.limitMs) && opts.limitMs > 0)) {
    return Promise.reject(new TypeError('rclone authorize: limitMs must be a positive number'));
  }
  if (signal?.aborted) return Promise.reject(new AuthorizeError(abortKind(signal)));

  const args = ['authorize', 'onedrive', authorizeBlob(endpoints), '--auth-no-open-browser'];
  if (opts.templateFile !== undefined) args.push('--template', opts.templateFile);
  const base: Record<string, string> = {};
  if (process.env.PATH !== undefined) base.PATH = process.env.PATH;
  if (process.env.TZ !== undefined) base.TZ = process.env.TZ;
  const env = rcloneEnv(base, { RCLONE_CONFIG: '', RCLONE_CACHE_DIR: opts.cacheDir });

  return new Promise<AuthorizeHandle>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = (opts.spawnProcess ?? spawn)(opts.binary, args, {
        env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true,
      });
    } catch (err) {
      reject(new AuthorizeError((err as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'not_installed' : 'ended'));
      return;
    }

    let spawnError: NodeJS.ErrnoException | null = null;
    let requested: RequestedEnd | null = null;
    let outcome: Outcome | null = null;
    let handedOut = false;
    let forwarded = false;
    let exitCode: number | null = null;
    let state: string | null = null;
    let page: http.ClientRequest | null = null;
    let forwarding: http.ClientRequest | null = null;
    const seen = { portBusy: false, codeRefused: false, clientRefused: false };
    let stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutOverflow = false;
    let startTimer: NodeJS.Timeout | undefined;
    let limitTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    let settleEnd!: (outcome: Outcome) => void;
    const ended = new Promise<Outcome>((done) => { settleEnd = done; });
    const token = ended.then((end) => {
      if (end.error !== null) throw end.error;
      return end.token;
    });
    // Nobody may be listening yet (or ever, when the start fails): a rejection without a handler ends Node.
    token.catch(() => {});

    const send = (name: NodeJS.Signals): void => {
      try {
        child.kill(name);
      } catch {
        // Gone already; 'close' follows.
      }
    };
    const onExit = (): void => send('SIGKILL');
    const onAbort = (): void => {
      if (signal !== undefined) requestEnd(abortKind(signal));
    };

    function finish(code: number | null): void {
      if (outcome !== null) return;
      clearTimeout(startTimer);
      clearTimeout(limitTimer);
      clearTimeout(killTimer);
      process.removeListener('exit', onExit);
      signal?.removeEventListener('abort', onAbort);
      page?.destroy();
      forwarding?.destroy();
      exitCode = code;
      outcome = outcomeOf(code);
      stdout = [];
      settleEnd(outcome);
      if (!handedOut) reject(outcome.error ?? new AuthorizeError('ended', code));
    }

    function outcomeOf(code: number | null): Outcome {
      const fail = (kind: AuthorizeErrorKind, at: number | null = code): Outcome => ({ token: null, error: new AuthorizeError(kind, at) });
      if (spawnError !== null) return fail(spawnError.code === 'ENOENT' ? 'not_installed' : 'ended', null);
      if (requested !== null) return fail(requested);
      if (code === 0) {
        if (stdoutOverflow || !handedOut) return fail('ended');
        try {
          return { token: tokenFromOutput(Buffer.concat(stdout).toString('utf8')), error: null };
        } catch {
          return fail('ended');
        }
      }
      if (seen.portBusy) return fail('port_busy');
      if (seen.codeRefused) return fail('code_refused');
      if (seen.clientRefused) return fail('client_refused');
      return fail('ended');
    }

    /** Ends rclone for `why`: SIGTERM, KILL_AFTER_MS later SIGKILL, and KILL_AFTER_MS after that it is given up on. */
    function requestEnd(why: RequestedEnd): void {
      if (outcome !== null || requested !== null) return;
      requested = why;
      if (child.pid === undefined) return;
      send('SIGTERM');
      killTimer = setTimeout(() => {
        send('SIGKILL');
        killTimer = setTimeout(() => finish(null), KILL_AFTER_MS);
      }, KILL_AFTER_MS);
    }

    function readPage(): void {
      page = getLocal(`/auth?state=${state}`, (res) => {
        const location = res.headers.location;
        if (outcome !== null || requested !== null) return;
        if (res.statusCode !== 307 || typeof location !== 'string' || !isMicrosoftPage(location, state!, endpoints)) {
          requestEnd('no_page');
          return;
        }
        clearTimeout(startTimer);
        handedOut = true;
        resolve(handle(location, state!));
      }, () => requestEnd('no_page'));
    }

    function handle(loginUrl: string, linkState: string): AuthorizeHandle {
      return {
        loginUrl,
        state: linkState,
        token,
        forward(code: string): Promise<void> {
          if (typeof code !== 'string' || code === '') return Promise.reject(new TypeError('rclone authorize: the code is no text'));
          if (outcome !== null || requested !== null) return Promise.reject(new AuthorizeError('ended', exitCode));
          if (forwarded) return Promise.reject(new Error('rclone authorize: the code was forwarded already'));
          forwarded = true;
          return new Promise<void>((done, fail) => {
            const path = `/?code=${encodeURIComponent(code)}&state=${encodeURIComponent(linkState)}`;
            forwarding = getLocal(path, (res) => {
              res.on('end', () => done());
              res.on('close', () => done());
            }, () => fail(new AuthorizeError('ended', exitCode)));
          });
        },
        stop(): Promise<void> {
          requestEnd('cancelled');
          return ended.then(() => undefined);
        },
      };
    }

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return;
      spawnError = err;
      // Without a process there may be no 'close'.
      finish(null);
    });
    child.on('close', (code: number | null) => finish(code));
    if (child.pid !== undefined) process.once('exit', onExit);

    const { stdout: out, stderr: errOut } = child;
    if (out === null || errOut === null) {
      requestEnd('cancelled');
      return;
    }
    out.on('error', () => {});
    out.on('data', (chunk: Buffer) => {
      if (stdoutOverflow || outcome !== null) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        stdoutOverflow = true;
        stdout = [];
      } else {
        stdout.push(chunk);
      }
    });
    const lines = new LineReader();
    const take = (line: string): void => {
      if (state === null) {
        const link = LINK.exec(line);
        if (link !== null) {
          state = link[1]!;
          readPage();
          return;
        }
      }
      if (line.includes(PORT_BUSY)) seen.portBusy = true;
      if (line.includes(CODE_REFUSED)) seen.codeRefused = true;
      if (CLIENT_REFUSED.test(line)) seen.clientRefused = true;
    };
    errOut.on('error', () => {});
    errOut.on('data', (chunk: Buffer) => {
      for (const line of lines.push(chunk)) take(line);
    });
    errOut.on('end', () => {
      for (const line of lines.end()) take(line);
    });

    startTimer = setTimeout(() => {
      if (!handedOut) requestEnd('no_page');
    }, SIGN_IN_START_MS);
    limitTimer = setTimeout(() => requestEnd('timed_out'), opts.limitMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
