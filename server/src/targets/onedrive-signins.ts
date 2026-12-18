import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ONEDRIVE_DRIVE_MS, SIGN_IN_EXCHANGE_MS, SIGN_IN_MS, SIGNED_IN_KEEP_MS, TimeLimitError } from '../limits.ts';
import { AuthorizeError, type AuthorizeHandle, startAuthorize } from '../rclone/authorize.ts';
import { type RcloneClient, RcloneError } from '../rclone/client.ts';
import { type OneDriveEndpoints, REMOTE, renderConfig } from '../rclone/config.ts';
import { driveFailureKind, findDrive, OneDriveDriveError } from '../rclone/onedrive-drive.ts';
import { parseReturnAddress } from '../rclone/return-address.ts';
import type { TargetSecrets } from '../secrets/targets.ts';
import { writePrivateFile } from '../store/private-files.ts';
import type { SignedIn } from './service.ts';

// The sign-ins of the app at Microsoft (Spec E2 to E6), from „Bei Microsoft anmelden“ to the moment a target is made
// from one. rclone authorize listens on the one port 53682, so there is at most one sign-in: a new start ends the
// running one and waits until its rclone has ended (Spec E4). The address the owner pastes is checked here (Spec E5);
// rclone gets only code and state, rebuilt, and only for this sign-in's own state. The access goes from rclone's
// stdout into secrets/tmp/<id>/rclone.conf (0600, folder 0700) and nowhere else; rclone's questions for the drive run
// on that file alone. The file stays where it is until the sign-in is dropped, replaced, forgotten or the app stops:
// addOneDrive copies it, testOneDrive and reSignIn read it there. Nothing of the access, the code or the pasted address
// goes into an argument, a log line or an error; the one log line names a kind from a fixed list. Every timer here is
// unref'd and cleared when its sign-in ends: none keeps the app's process alive.

export type SignInErrorCode = 'signin_not_found' | 'signin_wrong_address' | 'signin_other_state' | 'signin_cancelled'
  | 'signin_code_refused' | 'signin_port_busy' | 'signin_failed' | 'signin_timed_out' | 'onedrive_no_drive';

/** The message is the code. */
export class SignInError extends Error {
  readonly code: SignInErrorCode;

  constructor(code: SignInErrorCode) {
    super(code);
    this.name = 'SignInError';
    this.code = code;
  }
}

export interface OneDriveSignInsDeps {
  rclone: RcloneClient;
  binary: string;
  cacheDir: string;
  targetSecrets: TargetSecrets;
  /** null in the app; only a test gives the stand-in for Microsoft. */
  endpoints?: OneDriveEndpoints | null;
  log?: (line: string) => void;
  /** Tests: smaller times. */
  times?: { signInMs: number; exchangeMs: number; keepMs: number; driveMs: number };
  startAuthorize?: typeof startAuthorize;
}

/** waiting: for the pasted address; finishing: a finish is out; finished: ready for a target; ended: gone. */
type Phase = 'waiting' | 'finishing' | 'finished' | 'ended';

interface SignIn {
  readonly id: string;
  readonly handle: AuthorizeHandle;
  phase: Phase;
  /** The time a waiting sign-in has (signInMs), then the time a finished one is kept (keepMs). */
  timer: NodeJS.Timeout | null;
  /** secrets/tmp/<id>, once made. */
  dir: string | null;
  signedIn: SignedIn | null;
  /** Aborts rclone's questions for the drive. */
  drive: AbortController | null;
  /** The work of the finish that is out; it never rejects. */
  work: Promise<void>;
  /** Set once the end has begun; settles when rclone has ended and the folder is gone. */
  ending: Promise<void> | null;
}

const LOG_PREFIX = 'Anmeldung bei Microsoft gescheitert: ';

/** The code for the page and the kind for the log line of a failure; null for an error that is none of them. */
function failureOf(err: unknown): { code: SignInErrorCode; kind: string } | null {
  if (err instanceof AuthorizeError) {
    const code: SignInErrorCode = err.kind === 'port_busy' ? 'signin_port_busy'
      : err.kind === 'code_refused' ? 'signin_code_refused'
        : err.kind === 'timed_out' ? 'signin_timed_out'
          : 'signin_failed';
    return { code, kind: err.kind };
  }
  if (err instanceof OneDriveDriveError) return { code: 'onedrive_no_drive', kind: driveFailureKind(err) };
  if (err instanceof RcloneError) return { code: 'signin_failed', kind: `drive_${err.kind}` };
  return null;
}

/** Read anew after each await: drop, start, close and the timers end a sign-in at any time. */
function hasEnded(signIn: SignIn): boolean {
  return signIn.phase === 'ended';
}

function unref(timer: NodeJS.Timeout): NodeJS.Timeout {
  timer.unref?.();
  return timer;
}

export class OneDriveSignIns {
  private readonly deps: OneDriveSignInsDeps;
  private readonly times: { signInMs: number; exchangeMs: number; keepMs: number; driveMs: number };
  private readonly endpoints: OneDriveEndpoints | null;
  private readonly authorize: typeof startAuthorize;
  /** Aborted by close(): ends every rclone authorize, also one whose start is still out. */
  private readonly closing = new AbortController();
  private closed = false;
  private current: SignIn | null = null;
  /** Starts one after another: the next waits for the end of the one before. */
  private queue: Promise<void> = Promise.resolve();
  /** Every end that has not settled yet. */
  private readonly endings = new Set<Promise<void>>();

  constructor(deps: OneDriveSignInsDeps) {
    this.deps = deps;
    this.times = deps.times ?? { signInMs: SIGN_IN_MS, exchangeMs: SIGN_IN_EXCHANGE_MS, keepMs: SIGNED_IN_KEEP_MS, driveMs: ONEDRIVE_DRIVE_MS };
    this.endpoints = deps.endpoints ?? null;
    this.authorize = deps.startAuthorize ?? startAuthorize;
  }

  /** Ends a running sign-in first (and waits until its rclone has ended), then starts one: { id (UUID), loginUrl }. */
  start(): Promise<{ id: string; loginUrl: string }> {
    const result = this.queue.then(() => this.startNow());
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async startNow(): Promise<{ id: string; loginUrl: string }> {
    if (this.closed) throw new SignInError('signin_failed');
    if (this.current !== null) void this.end(this.current);
    // Every rclone of an earlier sign-in has ended before the next one takes the port, also one a timer ended.
    await Promise.all([...this.endings]);

    let handle: AuthorizeHandle;
    try {
      handle = await this.authorize({
        binary: this.deps.binary, cacheDir: this.deps.cacheDir, endpoints: this.endpoints, limitMs: this.times.signInMs,
        signal: this.closing.signal,
      });
    } catch (err) {
      throw this.failed(err, !this.closed);
    }
    if (this.closed) {
      await handle.stop();
      throw new SignInError('signin_failed');
    }

    const signIn: SignIn = {
      id: randomUUID(), handle, phase: 'waiting', timer: null, dir: null, signedIn: null, drive: null,
      work: Promise.resolve(), ending: null,
    };
    // rclone ends itself at the same limit (limitMs); this forgets the sign-in with it.
    signIn.timer = unref(setTimeout(() => {
      if (signIn.phase === 'waiting') void this.end(signIn);
    }, this.times.signInMs));
    this.current = signIn;
    return { id: signIn.id, loginUrl: handle.loginUrl };
  }

  /**
   * Spec E5: checks the address, forwards code and state and waits for the token, both within SIGN_IN_EXCHANGE_MS (F21),
   * writes secrets/tmp/<id>/rclone.conf, finds the drive (ONEDRIVE_DRIVE_MS). Then the sign-in is finished. A second
   * finish of the same id while one is out: SignInError('signin_not_found') at once (F21); nothing goes to rclone twice.
   */
  async finish(id: string, address: unknown): Promise<void> {
    const signIn = this.current;
    // Only a sign-in that waits for its address: not one whose finish is out, nor a finished one.
    if (signIn === null || signIn.id !== id || signIn.phase !== 'waiting') throw new SignInError('signin_not_found');
    const back = parseReturnAddress(address);
    if (back === null) throw new SignInError('signin_wrong_address');
    // Microsoft broke off: nothing goes to rclone, which goes on waiting; the page can be opened again.
    if (back.kind === 'cancelled') throw new SignInError('signin_cancelled');
    // rclone would end at a foreign state (probe O1): nothing goes to it.
    if (back.state !== signIn.handle.state) throw new SignInError('signin_other_state');

    signIn.phase = 'finishing';
    this.clearTimer(signIn);
    const work = this.complete(signIn, back.code);
    signIn.work = work.then(() => undefined, () => undefined);
    let signedIn: SignedIn;
    try {
      signedIn = await work;
    } catch (err) {
      // Dropped, replaced or closed meanwhile: the end that began removes everything; it is no failure.
      if (hasEnded(signIn)) throw new SignInError('signin_not_found');
      await this.end(signIn);
      throw this.failed(err, true);
    }
    if (hasEnded(signIn)) throw new SignInError('signin_not_found');
    signIn.signedIn = signedIn;
    signIn.phase = 'finished';
    signIn.timer = unref(setTimeout(() => void this.end(signIn), this.times.keepMs));
  }

  /** The exchange of the code, the file and the drive. Writes nothing once the sign-in has ended. */
  private async complete(signIn: SignIn, code: string): Promise<SignedIn> {
    const token = await this.withinExchange(this.tokenFor(signIn.handle, code));
    if (hasEnded(signIn)) throw new SignInError('signin_not_found');
    // Synchronous from the check to the write: an end cannot come in between, and once the folder is made, the end
    // waits for this work before it removes the folder.
    const dir = this.deps.targetSecrets.tmpDir(signIn.id);
    signIn.dir = dir;
    const configFile = path.join(dir, 'rclone.conf');
    writePrivateFile(configFile, renderConfig({ [REMOTE]: { type: 'onedrive', token, endpoints: this.endpoints } }));

    const drive = new AbortController();
    signIn.drive = drive;
    const limitMs = this.times.driveMs;
    const timer = unref(setTimeout(() => drive.abort(new TimeLimitError(limitMs)), limitMs));
    try {
      const found = await findDrive(this.deps.rclone, configFile, drive.signal);
      return { configFile, driveId: found.driveId, driveType: found.driveType };
    } finally {
      clearTimeout(timer);
      signIn.drive = null;
    }
  }

  /** forward, then the token. A forward that fails because rclone has ended leaves the answer to the token. */
  private async tokenFor(handle: AuthorizeHandle, code: string): Promise<string> {
    try {
      await handle.forward(code);
    } catch (err) {
      if (!(err instanceof AuthorizeError)) throw err;
    }
    return handle.token;
  }

  /** `work` within exchangeMs, else AuthorizeError('timed_out'); the caller then ends the sign-in, which ends `work`. */
  private withinExchange<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = unref(setTimeout(() => reject(new AuthorizeError('timed_out')), this.times.exchangeMs));
      work.then((value) => {
        clearTimeout(timer);
        resolve(value);
      }, (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /** A finished sign-in; SignInError('signin_not_found') otherwise. */
  signedIn(id: string): SignedIn {
    const signIn = this.current;
    if (signIn === null || signIn.id !== id || signIn.phase !== 'finished' || signIn.signedIn === null) {
      throw new SignInError('signin_not_found');
    }
    return { ...signIn.signedIn };
  }

  /** Ends it, removes its folder; unknown: nothing. */
  async drop(id: string): Promise<void> {
    const signIn = this.current;
    if (signIn === null || signIn.id !== id) return;
    await this.end(signIn);
  }

  /** At the stop of the app: every sign-in ends. */
  async close(): Promise<void> {
    this.closed = true;
    this.closing.abort();
    if (this.current !== null) void this.end(this.current);
    // A start that is out ends: its rclone was aborted with the signal, or it is stopped as soon as it is there.
    await this.queue;
    if (this.current !== null) void this.end(this.current);
    await Promise.all([...this.endings]);
  }

  /**
   * Ends a sign-in once: rclone is stopped (and has ended when this settles), a finish that is out has settled, and
   * the folder with the access is gone. Never rejects.
   */
  private end(signIn: SignIn): Promise<void> {
    if (signIn.ending !== null) return signIn.ending;
    signIn.phase = 'ended';
    if (this.current === signIn) this.current = null;
    this.clearTimer(signIn);
    signIn.drive?.abort();
    const ending = (async () => {
      try {
        await signIn.handle.stop();
      } catch {
        // stop() settles once rclone has ended; it has no error of its own to give.
      }
      // rclone's questions for the drive write into the folder: they end before it is removed.
      await signIn.work;
      if (signIn.dir !== null) {
        try {
          fs.rmSync(signIn.dir, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          // Left for the next start of the app, which clears secrets/tmp.
        }
      }
    })();
    signIn.ending = ending;
    this.endings.add(ending);
    void ending.then(() => this.endings.delete(ending));
    return ending;
  }

  private clearTimer(signIn: SignIn): void {
    if (signIn.timer !== null) clearTimeout(signIn.timer);
    signIn.timer = null;
  }

  /** The SignInError for a failure, with its one log line when `log`; an error that is none of them, as it is. */
  private failed(err: unknown, log: boolean): unknown {
    const failure = failureOf(err);
    if (failure === null) return err;
    if (log) {
      try {
        this.deps.log?.(`${LOG_PREFIX}${failure.kind}`);
      } catch {
        // A failing log changes no answer.
      }
    }
    return new SignInError(failure.code);
  }
}
