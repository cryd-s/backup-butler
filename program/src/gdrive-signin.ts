import { randomBytes } from 'node:crypto';
import type { ApiErrorCode, GoogleSignInStartResponse, ProgramSignInState } from '../../server/src/api-types.ts';
import { GoogleClientInputError, parseGoogleClient } from '../../server/src/google/client-store.ts';
import {
  type DeviceCode, DeviceFlowError, type GoogleClient, type GoogleEndpoints, requestDeviceCode, waitForToken,
} from '../../server/src/google/device-flow.ts';
import { GDRIVE_POLL_MIN_MS, GDRIVE_SIGN_IN_MS, GDRIVE_SLOW_DOWN_MS } from '../../server/src/limits.ts';
import { REMOTE, renderConfig } from '../../server/src/rclone/config.ts';
import { OpenError } from './open-target.ts';
import type { SessionDir } from './session-dir.ts';
import { textsFor, type Texts } from './texts.ts';

// The sign-in at Google on the PC (Spec G17): the device flow of server/src/google/device-flow.ts, with the client from
// the owner's emergency file (G18; typed by him or filled in by the page). The page shows the code and Google's page;
// the owner signs in there, on any device, while the program asks Google's token address in the background. No program
// is started for it and no port is taken.
//
// What it keeps, and where: while a sign-in waits, its client (with the secret) and the device code are in memory only.
// Once Google hands out the access, the sign-in's folder of the session (its id) gets its rclone.conf: the client id, the
// client secret and the access, as the app writes the file of a target (renderConfig, Spec G7). That file and the copy each
// opened target makes of it (open-target.ts) are the only places of the access and the secret on the PC. Never in an
// argument, a line of the text window, an answer or an error; the device code never leaves this file.
//
// Which folder lives how long: a sign-in that waits has none. A finished one keeps its folder until drop or stop (the
// program ends; the session folder goes as well); a new start leaves it usable (F27 of part 2), and a new start ends only
// one that still waits. A failed one keeps nothing. After a crash the next start of the program removes the session folder
// (removeLeftovers in session-dir.ts).
//
// The text window: every failure except an end the program asked for (a new start, drop, stop: `cancelled`) writes one
// line, texts.googleSignInFailed with the kind of the device flow and, when Google gave one, its error name (F11, F30).

export interface ProgramGoogleSignInsDeps {
  session: SessionDir;
  /** null in the program (Google's own addresses); only a test gives the stand-in. */
  endpoints?: GoogleEndpoints | null;
  /** Only a test gives its own. */
  fetchImpl?: typeof fetch;
  /** A line of the text window. */
  log(line: string): void;
  /** Tests: smaller times. */
  times?: { signInMs: number; pollMinMs: number; slowDownMs: number };
  /** The sentences of the program's language (main.ts reads it once); German without it. */
  texts?: Texts;
}

/** Why a sign-in ended that nobody failed: the next one replaced it, it was dropped, or the program ends. */
type Ended = 'replaced' | 'dropped' | 'stopped';

interface SignIn {
  readonly id: string;
  phase: ProgramSignInState['phase'];
  code: ApiErrorCode | null;
  /** Ends the questions to Google. */
  readonly controller: AbortController;
  /** Set when the program ended it; then its end is no failure. */
  ended: Ended | null;
  /** While it waits: the client, for the token address. null once it has ended, one way or the other. */
  client: GoogleClient | null;
  configFile: string | null;
  /** Settles once nothing of it runs any more. */
  done: Promise<void>;
}

/** The code of a start that failed (as the app's sign-ins, task 8). */
function startCode(err: unknown): ApiErrorCode {
  if (!(err instanceof DeviceFlowError)) return 'internal_error';
  switch (err.kind) {
    case 'client_not_found':
      return 'gdrive_client_not_found';
    case 'client_wrong_type':
      return 'gdrive_client_wrong_type';
    case 'unreachable':
      return 'gdrive_unreachable';
    case 'timed_out':
      return 'timed_out';
    default:
      return 'gdrive_signin_failed';
  }
}

/**
 * The code of a waiting that failed, in the state the page reads. What is not Google's (no DeviceFlowError, a file
 * that cannot be written) is gdrive_signin_failed, as for the app's sign-ins; its line names only internal_error.
 */
function waitCode(err: unknown): ApiErrorCode {
  if (!(err instanceof DeviceFlowError)) return 'gdrive_signin_failed';
  switch (err.kind) {
    case 'denied':
      return 'gdrive_signin_denied';
    case 'expired':
      return 'gdrive_signin_timed_out';
    case 'client_refused':
    case 'client_wrong_type':
      return 'gdrive_client_refused';
    default:
      return 'gdrive_signin_failed';
  }
}

/** For the line of the text window: the kind, with Google's error name (checked by device-flow.ts, F11); never a message. */
function kindOf(err: unknown): string {
  if (!(err instanceof DeviceFlowError)) return 'internal_error';
  return err.googleError === null ? err.kind : `${err.kind} (${err.googleError})`;
}

function isCancel(err: unknown): boolean {
  return err instanceof DeviceFlowError && err.kind === 'cancelled';
}

export class ProgramGoogleSignIns {
  readonly #deps: ProgramGoogleSignInsDeps;
  readonly #texts: Texts;
  readonly #times: { signInMs: number; pollMinMs: number; slowDownMs: number };
  readonly #all = new Map<string, SignIn>();
  /** The one that may still wait. */
  #current: SignIn | null = null;
  #stopped = false;
  /** The waitings not settled yet (stop waits for them). */
  readonly #lives = new Set<Promise<void>>();

  constructor(deps: ProgramGoogleSignInsDeps) {
    this.#deps = deps;
    this.#texts = deps.texts ?? textsFor('de');
    this.#times = deps.times ?? { signInMs: GDRIVE_SIGN_IN_MS, pollMinMs: GDRIVE_POLL_MIN_MS, slowDownMs: GDRIVE_SLOW_DOWN_MS };
  }

  /**
   * One at a time: a new one ends the old one's waiting (a finished one stays as it is, F27 of part 2). The client is
   * checked first (parseGoogleClient; a wrong form is OpenError('invalid_input', field), Google is not asked and nothing
   * ends). Then Google's device code; the answer names only what the page shows: the id, the code to type, Google's page
   * and when the waiting ends (min(Google's lifetime of the code, times.signInMs)). A start that fails: OpenError with its
   * code and one line in the text window; a start that a newer one, drop or stop ended: gdrive_signin_not_found.
   */
  async start(client: unknown): Promise<GoogleSignInStartResponse> {
    let given: GoogleClient;
    try {
      given = parseGoogleClient(client);
    } catch (err) {
      throw new OpenError('invalid_input', err instanceof GoogleClientInputError ? err.field : 'clientId');
    }
    // The program ends: nothing starts any more.
    if (this.#stopped) throw new OpenError('gdrive_signin_not_found');
    if (this.#current !== null) void this.#end(this.#current, 'replaced');

    const signIn: SignIn = {
      id: randomBytes(8).toString('hex'), phase: 'waiting', code: null, controller: new AbortController(), ended: null, client: given,
      configFile: null, done: Promise.resolve(),
    };
    this.#all.set(signIn.id, signIn);
    this.#current = signIn;

    let code: DeviceCode;
    try {
      code = await requestDeviceCode(given.clientId, { ...this.#flow(), signal: signIn.controller.signal });
    } catch (err) {
      // A start that fails or was ended keeps nothing: its id was never given out.
      this.#all.delete(signIn.id);
      if (this.#current === signIn) this.#current = null;
      signIn.client = null;
      if (signIn.ended !== null || isCancel(err)) throw new OpenError('gdrive_signin_not_found');
      this.#deps.log(this.#texts.googleSignInFailed(kindOf(err)));
      throw new OpenError(startCode(err));
    }
    if (signIn.ended !== null) {
      this.#all.delete(signIn.id);
      signIn.client = null;
      throw new OpenError('gdrive_signin_not_found');
    }

    const limitMs = Math.min(code.expiresInMs, this.#times.signInMs);
    const expiresAt = new Date(Date.now() + limitMs).toISOString();
    const life = this.#live(signIn, code, limitMs);
    signIn.done = life;
    this.#lives.add(life);
    void life.then(() => this.#lives.delete(life));
    // Field by field: the device code (and whatever else Google's answer held) stays here.
    return { signInId: signIn.id, userCode: code.userCode, verificationUrl: code.verificationUrl, expiresAt };
  }

  /** waiting while Google is asked; signed_in once the file is in the session folder; failed with its code. */
  state(id: string): ProgramSignInState {
    const signIn = this.#all.get(id);
    if (signIn === undefined || (signIn.ended !== null && signIn.phase !== 'signed_in')) return { phase: 'failed', code: 'gdrive_signin_not_found' };
    return { phase: signIn.phase, code: signIn.code };
  }

  /** The file of a finished sign-in (session folder, under the sign-in's id), else OpenError('gdrive_signin_not_found'). */
  configFileOf(id: string): string {
    const signIn = this.#all.get(id);
    if (signIn === undefined || signIn.phase !== 'signed_in' || signIn.configFile === null) throw new OpenError('gdrive_signin_not_found');
    return signIn.configFile;
  }

  /** Ends its waiting and removes its folder; an id it does not know: nothing. */
  async drop(id: string): Promise<void> {
    const signIn = this.#all.get(id);
    if (signIn === undefined) return;
    this.#all.delete(id);
    await this.#end(signIn, 'dropped');
    this.#dropFolder(id);
  }

  /**
   * The program ends: every waiting ends (no question to Google after it), nothing starts any more, and the folder of
   * every sign-in goes, a finished one's too. Never rejects.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    const all = [...this.#all.values()];
    await Promise.all(all.map((signIn) => this.#end(signIn, 'stopped')));
    await Promise.all(this.#lives);
    for (const signIn of all) this.#dropFolder(signIn.id);
    this.#all.clear();
  }

  /** The addresses and the fetch of the device flow: Google's own unless a test gave others. */
  #flow(): { endpoints?: GoogleEndpoints; fetchImpl?: typeof fetch } {
    const { endpoints, fetchImpl } = this.#deps;
    return {
      ...(endpoints === null || endpoints === undefined ? {} : { endpoints }),
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    };
  }

  /** Ends whatever of it still waits and waits for that; a finished or failed one has nothing left to end. */
  async #end(signIn: SignIn, why: Ended): Promise<void> {
    if (this.#current === signIn) this.#current = null;
    if (signIn.phase === 'waiting' && signIn.ended === null) {
      signIn.ended = why;
      signIn.controller.abort();
    }
    await signIn.done;
  }

  /** The waiting of a sign-in, then its file. Never rejects. */
  async #live(signIn: SignIn, code: DeviceCode, limitMs: number): Promise<void> {
    const { pollMinMs, slowDownMs } = this.#times;
    let token: string;
    try {
      token = await waitForToken(signIn.client!, code, { ...this.#flow(), signal: signIn.controller.signal, limitMs, pollMinMs, slowDownMs });
    } catch (err) {
      this.#fail(signIn, err);
      return;
    }
    const client = signIn.client!;
    signIn.client = null;
    // Ended while the last answer came: nothing is written.
    if (signIn.ended !== null) {
      this.#fail(signIn, new DeviceFlowError('cancelled'));
      return;
    }
    try {
      signIn.configFile = this.#deps.session.writeSecret(signIn.id, 'rclone.conf', renderConfig({
        [REMOTE]: { type: 'drive', clientId: client.clientId, clientSecret: client.clientSecret, token },
      }));
    } catch (err) {
      // Not Google's: the program could not write its own file (gdrive_signin_failed; the line says internal_error).
      this.#fail(signIn, err instanceof DeviceFlowError ? err : new Error('not written'));
      return;
    }
    signIn.phase = 'signed_in';
    if (this.#current === signIn) this.#current = null;
  }

  /** failed with its code and one line naming its kind; nothing of it is kept. An end the program asked for is no failure. */
  #fail(signIn: SignIn, err: unknown): void {
    if (this.#current === signIn) this.#current = null;
    signIn.client = null;
    signIn.phase = 'failed';
    signIn.configFile = null;
    if (signIn.ended !== null || isCancel(err)) {
      signIn.code = 'gdrive_signin_not_found';
      return;
    }
    signIn.code = waitCode(err);
    this.#deps.log(this.#texts.googleSignInFailed(kindOf(err)));
    this.#dropFolder(signIn.id);
  }

  #dropFolder(id: string): void {
    try {
      this.#deps.session.dropTarget(id);
    } catch {
      // What is left goes when the program ends.
    }
  }
}
