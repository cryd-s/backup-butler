import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { GoogleSignInStartResponse, GoogleSignInState } from '../api-types.ts';
import type { GoogleClientStore } from '../google/client-store.ts';
import {
  type DeviceCode,
  DeviceFlowError,
  type DeviceFlowErrorKind,
  type GoogleClient,
  type GoogleEndpoints,
  requestDeviceCode,
  waitForToken,
} from '../google/device-flow.ts';
import { GDRIVE_SIGN_IN_MS, SIGNED_IN_KEEP_MS } from '../limits.ts';
import { REMOTE, renderConfig } from '../rclone/config.ts';
import type { TargetSecrets } from '../secrets/targets.ts';
import { writePrivateFile } from '../store/private-files.ts';
import type { GoogleSignedIn } from './service.ts';

// The sign-ins of the app at Google (Spec G5 to G7), from „Bei Google anmelden“ to the moment a target is made from one.
// start() asks Google for a short code (device/code) and hands the page the code and Google's page for it; the waiting
// for the owner then runs on its own (waitForToken asks Google in the background) until the access comes, an end comes,
// or its time is up: the smaller of Google's expires_in and signInMs. One sign-in at a time (Spec G6): a new start ends
// the running one, and waits until its waiting has ended, before it asks Google again. endAll() ends every one when the
// stored client changes; exclusive() keeps the routes that read or change the client, or make a target from a sign-in,
// one at a time, so that a target is only ever made while the stored client is the one its sign-in was started with.
//
// The access goes from Google's answer into secrets/tmp/<id>/rclone.conf (0600, folder 0700) and nowhere else; the file
// is renderConfig of the client this sign-in was started with and the token line exactly as device-flow.ts handed it
// over (Spec G7). It stays where it is until the sign-in is dropped, replaced, forgotten (keepMs after its end) or the
// app stops: addGoogleDrive copies it, testGoogleDrive and reSignInGoogle read it there (and rclone may renew into it).
// Whatever a hard stop leaves under secrets/tmp is removed at the next start of the app (clearTargetTmp in main.ts).
//
// Secrets: the device code, the access, the refresh token and the client secret stand in memory, in the bodies
// device-flow.ts sends and in that one file; never in a log line, an error, or what start(), state() and signedIn()
// hand to a route. Those three are built field by field: start() the user code and Google's page (no secrets) with the
// id and the time; state() the phase and a code of the page; signedIn() the path of the file. Google's error name
// (googleError) goes into the one log line of a failure only. The id of a sign-in (randomUUID: 122 random bits from
// the system's CSPRNG) is the only handle a route gets. Every timer is unref'd and cleared at the end of its sign-in.

export type GoogleSignInErrorCode = 'gdrive_signin_not_found' | 'gdrive_client_missing' | 'gdrive_client_not_found'
  | 'gdrive_client_wrong_type' | 'gdrive_unreachable' | 'gdrive_signin_failed' | 'timed_out';

/** The message is the code. */
export class GoogleSignInError extends Error {
  readonly code: GoogleSignInErrorCode;

  constructor(code: GoogleSignInErrorCode) {
    super(code);
    this.name = 'GoogleSignInError';
    this.code = code;
  }
}

export interface GoogleSignInsDeps {
  clients: Pick<GoogleClientStore, 'get'>;
  targetSecrets: TargetSecrets;
  /** null in the app; only a test gives the stand-in. */
  endpoints?: GoogleEndpoints | null;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** Tests: smaller times. Without them the device flow takes its own pauses (GDRIVE_POLL_MIN_MS, GDRIVE_SLOW_DOWN_MS). */
  times?: { signInMs: number; keepMs: number; pollMinMs: number; slowDownMs: number };
}

/** The code a failed sign-in shows on the page (its state). */
type FailedCode = 'gdrive_signin_denied' | 'gdrive_signin_timed_out' | 'gdrive_client_refused' | 'gdrive_signin_failed';

/** waiting: for the owner at Google; signed_in: the file is there; failed: with its code; ended: gone. */
type Phase = 'waiting' | 'signed_in' | 'failed' | 'ended';

interface SignIn {
  readonly id: string;
  phase: Phase;
  /** The code of a failed sign-in; null otherwise. */
  code: FailedCode | null;
  /** Ends the waiting (drop, a new start, close). */
  readonly abort: AbortController;
  /** keepMs from the end of the waiting; null while it waits. */
  timer: NodeJS.Timeout | null;
  /** secrets/tmp/<id>, once made. */
  dir: string | null;
  /** The waiting and the write of the file; it never rejects. */
  work: Promise<void>;
  /** Set once the end has begun; settles when the waiting has ended and the folder is gone. */
  ending: Promise<void> | null;
}

const LOG_PREFIX = 'Anmeldung bei Google gescheitert: ';
const GOOGLE_ERROR = /^[a-z_]{1,40}$/;

/** At the start (device/code): the code start() throws. */
const START_CODES: Record<DeviceFlowErrorKind, GoogleSignInErrorCode> = {
  client_not_found: 'gdrive_client_not_found',
  client_wrong_type: 'gdrive_client_wrong_type',
  unreachable: 'gdrive_unreachable',
  timed_out: 'timed_out',
  client_refused: 'gdrive_signin_failed',
  denied: 'gdrive_signin_failed',
  expired: 'gdrive_signin_failed',
  bad_answer: 'gdrive_signin_failed',
  bad_page: 'gdrive_signin_failed',
  cancelled: 'gdrive_signin_failed',
};

/** While it waits (token): the code of the failed sign-in. */
const WAIT_CODES: Record<DeviceFlowErrorKind, FailedCode> = {
  denied: 'gdrive_signin_denied',
  expired: 'gdrive_signin_timed_out',
  client_refused: 'gdrive_client_refused',
  client_wrong_type: 'gdrive_client_refused',
  client_not_found: 'gdrive_signin_failed',
  unreachable: 'gdrive_signin_failed',
  timed_out: 'gdrive_signin_failed',
  bad_answer: 'gdrive_signin_failed',
  bad_page: 'gdrive_signin_failed',
  cancelled: 'gdrive_signin_failed',
};

/**
 * The kind a log line names: a kind of DeviceFlowErrorKind, or one of two words of this module for what is no answer of
 * Google: `write_failed` (the file could not be written) and `unexpected` (an error that is no DeviceFlowError).
 */
type LoggedKind = DeviceFlowErrorKind | 'write_failed' | 'unexpected';

function unref(timer: NodeJS.Timeout): NodeJS.Timeout {
  timer.unref?.();
  return timer;
}

export class GoogleSignIns {
  private readonly deps: GoogleSignInsDeps;
  private readonly times: { signInMs: number; keepMs: number };
  /** Only with deps.times: the pauses of the device flow; in the app the device flow takes its own. */
  private readonly pauses: { pollMinMs: number; slowDownMs: number } | null;
  /** Only a test gives them: in the app the device flow takes Google's own addresses. */
  private readonly endpoints: GoogleEndpoints | undefined;
  /** Aborted by close(): ends a device/code that is out. */
  private readonly closing = new AbortController();
  private closed = false;
  private current: SignIn | null = null;
  /** Starts one after another: the next waits for the end of the one before. */
  private queue: Promise<void> = Promise.resolve();
  /** Every end that has not settled yet. */
  private readonly endings = new Set<Promise<void>>();
  /** The work of exclusive(), one after another; never rejects. */
  private exclusiveTail: Promise<void> = Promise.resolve();

  constructor(deps: GoogleSignInsDeps) {
    this.deps = deps;
    this.times = deps.times === undefined
      ? { signInMs: GDRIVE_SIGN_IN_MS, keepMs: SIGNED_IN_KEEP_MS }
      : { signInMs: deps.times.signInMs, keepMs: deps.times.keepMs };
    this.pauses = deps.times === undefined ? null : { pollMinMs: deps.times.pollMinMs, slowDownMs: deps.times.slowDownMs };
    this.endpoints = deps.endpoints ?? undefined;
  }

  /**
   * Ends a running sign-in first (and waits until its waiting has ended and its folder is gone); no client →
   * gdrive_client_missing; requestDeviceCode; then the waiting runs on its own. Throws only GoogleSignInError.
   */
  start(): Promise<GoogleSignInStartResponse> {
    const result = this.queue.then(() => this.startNow());
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async startNow(): Promise<GoogleSignInStartResponse> {
    if (this.closed) throw new GoogleSignInError('gdrive_signin_failed');
    if (this.current !== null) void this.end(this.current);
    // Every earlier waiting has ended before Google is asked again.
    await Promise.all([...this.endings]);
    if (this.closed) throw new GoogleSignInError('gdrive_signin_failed');

    let client: GoogleClient | null;
    try {
      client = this.deps.clients.get();
    } catch {
      // The store answers null for whatever it cannot read; a throw is none of its answers.
      throw this.failedAtStart('unexpected');
    }
    if (client === null) throw new GoogleSignInError('gdrive_client_missing');
    // A copy: the waiting and the file use the client of this start, whatever the store holds later.
    const own: GoogleClient = { clientId: client.clientId, clientSecret: client.clientSecret };

    let code: DeviceCode;
    try {
      code = await requestDeviceCode(own.clientId, {
        ...(this.endpoints === undefined ? {} : { endpoints: this.endpoints }),
        fetchImpl: this.deps.fetchImpl,
        signal: this.closing.signal,
      });
    } catch (err) {
      if (!(err instanceof DeviceFlowError)) throw this.failedAtStart('unexpected');
      // Ended by close: no failure, no line; the app is stopping.
      if (err.kind === 'cancelled' || this.closed) throw new GoogleSignInError('gdrive_signin_failed');
      throw this.failedAtStart(err.kind, err.googleError);
    }
    // The code runs out at Google unused.
    if (this.closed) throw new GoogleSignInError('gdrive_signin_failed');

    // The waiting time: never longer than Google says, never longer than signInMs (Spec G5, G19).
    const limitMs = Math.min(code.expiresInMs, this.times.signInMs);
    const startedAt = Date.now();
    const signIn: SignIn = {
      id: randomUUID(), phase: 'waiting', code: null, abort: new AbortController(), timer: null, dir: null,
      work: Promise.resolve(), ending: null,
    };
    this.current = signIn;
    // wait() catches whatever it meets itself; the catch only keeps a bug of it from becoming an unhandled rejection.
    signIn.work = this.wait(signIn, own, code, limitMs).catch(() => {});
    // Field by field: the device code stays here.
    return {
      signInId: signIn.id,
      userCode: code.userCode,
      verificationUrl: code.verificationUrl,
      expiresAt: new Date(startedAt + limitMs).toISOString(),
    };
  }

  /**
   * The waiting in the background, then the file. Writes nothing once the sign-in has ended; never rejects (whatever it
   * meets ends the sign-in as failed).
   */
  private async wait(signIn: SignIn, client: GoogleClient, code: DeviceCode, limitMs: number): Promise<void> {
    let token: string;
    try {
      token = await waitForToken(client, code, {
        limitMs,
        signal: signIn.abort.signal,
        ...(this.endpoints === undefined ? {} : { endpoints: this.endpoints }),
        fetchImpl: this.deps.fetchImpl,
        ...(this.pauses === null ? {} : { pollMinMs: this.pauses.pollMinMs, slowDownMs: this.pauses.slowDownMs }),
      });
    } catch (err) {
      // Dropped, replaced or closed meanwhile: the end that began is no failure.
      if (signIn.phase !== 'waiting') return;
      if (err instanceof DeviceFlowError) {
        // A cancel comes only with an end, which changed the phase first; should it come alone, it is no line either.
        this.fail(signIn, WAIT_CODES[err.kind], err.kind === 'cancelled' ? null : err.kind, err.googleError);
      } else {
        this.fail(signIn, 'gdrive_signin_failed', 'unexpected', null);
      }
      return;
    }
    if (signIn.phase !== 'waiting') return;
    // Synchronous from the check to the write: an end cannot come in between, and once the folder is made, the end
    // waits for this work before it removes the folder.
    try {
      const dir = this.deps.targetSecrets.tmpDir(signIn.id);
      signIn.dir = dir;
      writePrivateFile(path.join(dir, 'rclone.conf'), renderConfig({
        [REMOTE]: { type: 'drive', clientId: client.clientId, clientSecret: client.clientSecret, token },
      }));
    } catch {
      // The error may name the path, never the access; neither goes on. What was written goes at once.
      this.removeDir(signIn);
      this.fail(signIn, 'gdrive_signin_failed', 'write_failed', null);
      return;
    }
    signIn.phase = 'signed_in';
    this.keep(signIn);
  }

  /** A sign-in that failed: its code for the page, its one log line (unless `kind` is null), kept for keepMs. */
  private fail(signIn: SignIn, code: FailedCode, kind: LoggedKind | null, googleError: string | null): void {
    signIn.phase = 'failed';
    signIn.code = code;
    if (kind !== null) this.logFailure(kind, googleError);
    this.keep(signIn);
  }

  /** A finished or failed sign-in is kept keepMs (the page reads its state, a target is made from it), then forgotten. */
  private keep(signIn: SignIn): void {
    signIn.timer = unref(setTimeout(() => void this.end(signIn), this.times.keepMs));
  }

  /** waiting | signed_in | failed with its code; unknown → GoogleSignInError('gdrive_signin_not_found'). */
  state(id: string): GoogleSignInState {
    const { phase, code } = this.find(id);
    // Field by field: nothing else of the sign-in goes to the page.
    return { phase, code: phase === 'failed' ? code : null };
  }

  /** A signed-in one: the path of its file; else GoogleSignInError('gdrive_signin_not_found'). */
  signedIn(id: string): GoogleSignedIn {
    const signIn = this.find(id);
    if (signIn.phase !== 'signed_in' || signIn.dir === null) throw new GoogleSignInError('gdrive_signin_not_found');
    return { configFile: path.join(signIn.dir, 'rclone.conf') };
  }

  /** Ends it (its waiting has ended when this settles) and removes its folder; unknown: nothing. */
  async drop(id: string): Promise<void> {
    const signIn = this.current;
    if (signIn === null || signIn.id !== id) return;
    await this.end(signIn);
  }

  /**
   * Ends every sign-in, waiting or finished, also the one of a start that is out (after it): the client they were started
   * with is no longer the stored one. Settles once their waiting has ended and their folders are gone; never rejects. A
   * start after it begins anew.
   */
  endAll(): Promise<void> {
    const done = this.queue.then(async () => {
      if (this.current !== null) void this.end(this.current);
      await Promise.all([...this.endings]);
    });
    this.queue = done.then(() => undefined, () => undefined);
    return done.then(() => undefined, () => undefined);
  }

  /**
   * Runs `work` after every work given here before it has settled, one at a time: the routes that save or remove the
   * client, start a sign-in, or make a target or sign one in again from a sign-in (none of them enters this again from
   * inside). A work that rejects or throws keeps the next from nothing. close() does not wait for it: a work that runs
   * ends on its own (the app's stop waits for the open requests a bounded time).
   */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.exclusiveTail.then(() => work());
    this.exclusiveTail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** At the stop of the app: every waiting ends, and this waits for it; nothing is written after it. */
  async close(): Promise<void> {
    this.closed = true;
    this.closing.abort();
    if (this.current !== null) void this.end(this.current);
    // A start that is out ends: its device/code was aborted with the signal, and it makes no sign-in after close.
    await this.queue;
    if (this.current !== null) void this.end(this.current);
    await Promise.all([...this.endings]);
  }

  /** The current sign-in of this id, unless it has ended; else GoogleSignInError('gdrive_signin_not_found'). */
  private find(id: string): SignIn & { phase: Exclude<Phase, 'ended'> } {
    const signIn = this.current;
    if (signIn === null || signIn.id !== id || signIn.phase === 'ended') throw new GoogleSignInError('gdrive_signin_not_found');
    return signIn as SignIn & { phase: Exclude<Phase, 'ended'> };
  }

  /** Ends a sign-in once: the waiting is aborted and has ended, and the folder with the access is gone. Never rejects. */
  private end(signIn: SignIn): Promise<void> {
    if (signIn.ending !== null) return signIn.ending;
    signIn.phase = 'ended';
    if (this.current === signIn) this.current = null;
    if (signIn.timer !== null) clearTimeout(signIn.timer);
    signIn.timer = null;
    signIn.abort.abort();
    const ending = (async () => {
      await signIn.work;
      this.removeDir(signIn);
    })();
    signIn.ending = ending;
    this.endings.add(ending);
    void ending.then(() => this.endings.delete(ending));
    return ending;
  }

  private removeDir(signIn: SignIn): void {
    if (signIn.dir === null) return;
    try {
      fs.rmSync(signIn.dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Left for the next start of the app, which clears secrets/tmp.
    }
  }

  /** The GoogleSignInError of a failure at the start, with its one log line. */
  private failedAtStart(kind: LoggedKind, googleError: string | null = null): GoogleSignInError {
    this.logFailure(kind, googleError);
    return new GoogleSignInError(kind === 'write_failed' || kind === 'unexpected' ? 'gdrive_signin_failed' : START_CODES[kind]);
  }

  /** `Anmeldung bei Google gescheitert: <kind>`, or with ` (<googleError>)` when Google named its error (F11). */
  private logFailure(kind: LoggedKind, googleError: string | null): void {
    const named = googleError !== null && GOOGLE_ERROR.test(googleError) ? ` (${googleError})` : '';
    try {
      this.deps.log?.(`${LOG_PREFIX}${kind}${named}`);
    } catch {
      // A failing log changes no answer.
    }
  }
}
