import { randomBytes } from 'node:crypto';
import type { ApiErrorCode, ProgramSignInState } from '../../server/src/api-types.ts';
import { limitSignal, ONEDRIVE_DRIVE_MS, SIGN_IN_MS } from '../../server/src/limits.ts';
import { AuthorizeError, type AuthorizeHandle, startAuthorize } from '../../server/src/rclone/authorize.ts';
import { type RcloneClient, RcloneError } from '../../server/src/rclone/client.ts';
import { type OneDriveEndpoints, REMOTE, renderConfig } from '../../server/src/rclone/config.ts';
import { driveFailureKind, findDrive, OneDriveDriveError } from '../../server/src/rclone/onedrive-drive.ts';
import { OpenError } from './open-target.ts';
import type { SessionDir } from './session-dir.ts';
import { textsFor, type Texts } from './texts.ts';

// The sign-in at Microsoft on the PC (Spec E16). The program starts `rclone authorize` (server/src/rclone/authorize.ts)
// with the page of the return as a template; the owner's browser on this PC comes back to rclone's own listener on
// 127.0.0.1:53682, so nothing is pasted. Once rclone has printed the access and ended, the access goes into the
// sign-in's own folder of the session (its id), and rclone's own questions find the drive in that file (findDrive).
// The access lives only there and in memory: never in an argument, a line of the text window, an answer or an error.
//
// Which folder holds what (F1): the sign-in's folder holds the page of the return and, once it is signed in, its
// rclone.conf. Every opened target copies that file into a folder of its own (open-target.ts), so a refused opening and
// the drop of an opened target never touch the sign-in. A new sign-in ends the rclone of the one before; that one's
// folder stays until the program ends (the session folder goes) or drop is called. A failed sign-in keeps no folder.

/** The page rclone shows in the owner's tab after the return; the name in the sign-in's folder (session-dir.ts). */
export const SIGN_IN_PAGE = 'signin-page.html';

/** `text` as text in HTML: & < > as entities (the sentences go into rclone's template as they are). */
export function html(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * rclone's Go template (html/template) for the page after the return. It reads only `.OK`: never the code, Microsoft's
 * words or anything else rclone hands it. It says "übergeben", not "geklappt": rclone shows it before the exchange.
 */
export function signInPageTemplate(texts: Texts = textsFor('de')): string {
  const { title, ok, failed } = texts.signInPage;
  return `<!DOCTYPE html><html lang="${texts.lang}"><head><meta charset="utf-8"><title>${html(title)}</title></head>`
    + `<body><p>{{ if .OK }}${html(ok)}{{ else }}${html(failed)}{{ end }}</p></body></html>`;
}

export interface ProgramSignInsDeps {
  /** The rclone to start (places.ts). */
  binary: string;
  /** RCLONE_CACHE_DIR of `rclone authorize`. */
  cacheDir: string;
  session: SessionDir;
  rclone: Pick<RcloneClient, 'configUpdate'>;
  /** null in the program; only a test gives the stand-in for Microsoft. */
  endpoints?: OneDriveEndpoints | null;
  /** A line of the text window. */
  log(line: string): void;
  /** Tests: smaller times. */
  times?: { signInMs: number; driveMs: number };
  startAuthorize?: typeof startAuthorize;
  /** The sentences of the program's language (main.ts reads it once); German without it. */
  texts?: Texts;
}

/** Why a sign-in ended that nobody failed: the next one replaced it, it was dropped, or the program ends. */
type Ended = 'replaced' | 'dropped' | 'stopped';

interface SignIn {
  readonly id: string;
  phase: ProgramSignInState['phase'];
  code: ApiErrorCode | null;
  /** Ends `rclone authorize` and the questions for the drive. */
  readonly controller: AbortController;
  handle: AuthorizeHandle | null;
  /** Set when the program ended it; then its end is no failure. */
  ended: Ended | null;
  configFile: string | null;
  /** Settles once nothing of it runs any more (rclone ended, the drive found or not). */
  done: Promise<void>;
}

/** The code the page shows for an end of rclone or of the questions for the drive (F7). */
function codeOf(err: unknown): ApiErrorCode {
  if (err instanceof AuthorizeError) {
    switch (err.kind) {
      case 'port_busy':
        return 'signin_port_busy';
      case 'code_refused':
        return 'signin_code_refused';
      case 'timed_out':
        return 'signin_timed_out';
      default:
        return 'signin_failed';
    }
  }
  if (err instanceof OneDriveDriveError) return 'onedrive_no_drive';
  return 'signin_failed';
}

/**
 * The kind for the line of the text window (F10): an AuthorizeErrorKind, driveFailureKind or drive_<kind of the
 * RcloneError>; nothing of rclone's or Microsoft's text. A failure of the program itself after the access came (the
 * file could not be written) is drive_other, one before rclone ran is ended.
 */
function kindOf(err: unknown, afterToken: boolean): string {
  if (err instanceof AuthorizeError) return err.kind;
  if (err instanceof OneDriveDriveError) return driveFailureKind(err);
  if (err instanceof RcloneError) return `drive_${err.kind}`;
  return afterToken ? 'drive_other' : 'ended';
}

export class ProgramSignIns {
  readonly #deps: ProgramSignInsDeps;
  readonly #texts: Texts;
  readonly #start: typeof startAuthorize;
  readonly #times: { signInMs: number; driveMs: number };
  readonly #all = new Map<string, SignIn>();
  /** The one whose rclone may still run. */
  #current: SignIn | null = null;
  #stopped = false;
  /** The start that runs; the next one begins once it has settled (start). */
  #starting: Promise<void> = Promise.resolve();
  /** The lives (#live) not settled yet: while one is in this set, its rclone may still hold the port. */
  readonly #lives = new Set<Promise<void>>();

  constructor(deps: ProgramSignInsDeps) {
    this.#deps = deps;
    this.#start = deps.startAuthorize ?? startAuthorize;
    this.#texts = deps.texts ?? textsFor('de');
    this.#times = deps.times ?? { signInMs: SIGN_IN_MS, driveMs: ONEDRIVE_DRIVE_MS };
  }

  /**
   * One at a time: a new one ends the old one's rclone (and waits until it is gone, so the port is free); the old one's
   * folder stays until the program ends or drop (F1). The page of the return from texts.signInPage, in the sign-in's
   * folder. Ids: randomBytes(8).toString('hex'). A sign-in that does not start: OpenError with its code, and its line.
   */
  start(): Promise<{ signInId: string; loginUrl: string }> {
    // One start after the other: each waits until the one before has its page (or failed), then ends that one's rclone
    // and waits for its end before it starts its own. So never two rclone hold the port at once, however many starts
    // come at the same moment; the last one is the one that runs.
    // The one that runs is told to end at once, also while it still starts (it would hold the queue until its limit).
    if (this.#current !== null) void this.#end(this.#current, 'replaced');
    const run = this.#starting.then(() => this.#startNow());
    this.#starting = run.then(() => {}, () => {});
    return run;
  }

  async #startNow(): Promise<{ signInId: string; loginUrl: string }> {
    while (this.#current !== null) await this.#end(this.#current, 'replaced');
    // Also one that drop or stop ended a moment ago may not be gone yet: the port is free once all have ended.
    await Promise.all(this.#lives);
    // stop() may have come while this one waited: it starts nothing then.
    if (this.#stopped) throw new OpenError('signin_failed');

    const signIn: SignIn = {
      id: randomBytes(8).toString('hex'), phase: 'waiting', code: null, controller: new AbortController(), handle: null, ended: null,
      configFile: null, done: Promise.resolve(),
    };
    let templateFile: string;
    try {
      templateFile = this.#deps.session.writeSecret(signIn.id, SIGN_IN_PAGE, signInPageTemplate(this.#texts));
    } catch {
      this.#dropFolder(signIn.id);
      // The page points to the text window: one line there, by the kind of the fixed list; nothing of the error's text.
      this.#deps.log(this.#texts.signInFailed('ended'));
      throw new OpenError('internal_error');
    }
    this.#all.set(signIn.id, signIn);
    this.#current = signIn;

    let page!: (handle: AuthorizeHandle) => void;
    let refused!: (err: unknown) => void;
    const started = new Promise<AuthorizeHandle>((resolve, reject) => {
      page = resolve;
      refused = reject;
    });
    const life = this.#live(signIn, templateFile, page, refused);
    signIn.done = life;
    this.#lives.add(life);
    void life.then(() => this.#lives.delete(life));
    let handle: AuthorizeHandle;
    try {
      handle = await started;
    } catch (err) {
      // Replaced or ended while it started: its id is no longer valid; else the code of its end.
      throw new OpenError(signIn.ended !== null ? 'signin_not_found' : codeOf(err));
    }
    return { signInId: signIn.id, loginUrl: handle.loginUrl };
  }

  /** waiting while rclone waits; signed_in once the token is in the session folder and the drive is found; failed with its code. */
  state(id: string): ProgramSignInState {
    const signIn = this.#all.get(id);
    if (signIn === undefined || signIn.ended !== null && signIn.phase !== 'signed_in') return { phase: 'failed', code: 'signin_not_found' };
    return { phase: signIn.phase, code: signIn.code };
  }

  /** The file of a finished sign-in (session folder, under the sign-in's id), else OpenError('signin_not_found'). */
  configFileOf(id: string): string {
    const signIn = this.#all.get(id);
    if (signIn === undefined || signIn.phase !== 'signed_in' || signIn.configFile === null) throw new OpenError('signin_not_found');
    return signIn.configFile;
  }

  /** Ends it and removes its folder; an id it does not know: nothing. */
  async drop(id: string): Promise<void> {
    const signIn = this.#all.get(id);
    if (signIn === undefined) return;
    this.#all.delete(id);
    await this.#end(signIn, 'dropped');
    this.#dropFolder(id);
  }

  /**
   * The program ends: every rclone ends, and nothing starts any more; it waits also for a sign-in that drop took away
   * and whose rclone is still ending (#lives). The folders go with the session folder. Never rejects.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    await Promise.all([...this.#all.values()].map((signIn) => this.#end(signIn, 'stopped')));
    await Promise.all(this.#lives);
  }

  /** Ends whatever of it still runs and waits for that; a finished one has nothing left to end. */
  async #end(signIn: SignIn, why: Ended): Promise<void> {
    if (this.#current === signIn) this.#current = null;
    if (signIn.phase === 'waiting' && signIn.ended === null) {
      signIn.ended = why;
      signIn.controller.abort();
      signIn.handle?.stop().catch(() => {});
    }
    await signIn.done;
  }

  /** The life of a sign-in: rclone until it ends, then the access into its folder and the drive. Never rejects. */
  async #live(signIn: SignIn, templateFile: string, page: (handle: AuthorizeHandle) => void, refused: (err: unknown) => void): Promise<void> {
    const { binary, cacheDir, endpoints = null } = this.#deps;
    let token: string;
    try {
      const handle = await this.#start({
        binary, cacheDir, endpoints, templateFile, limitMs: this.#times.signInMs, signal: signIn.controller.signal,
      });
      signIn.handle = handle;
      page(handle);
      token = await handle.token;
    } catch (err) {
      refused(err);
      this.#fail(signIn, err, false);
      return;
    }
    // rclone has ended; what is ended from here on are the questions for the drive.
    if (signIn.ended !== null) {
      this.#fail(signIn, new AuthorizeError('cancelled'), true);
      return;
    }
    try {
      const file = this.#deps.session.writeSecret(signIn.id, 'rclone.conf', renderConfig({ [REMOTE]: { type: 'onedrive', token, endpoints } }));
      await findDrive(this.#deps.rclone, file, limitSignal(this.#times.driveMs, signIn.controller.signal));
      if (signIn.ended !== null) throw new AuthorizeError('cancelled');
      signIn.configFile = file;
      signIn.phase = 'signed_in';
      if (this.#current === signIn) this.#current = null;
    } catch (err) {
      this.#fail(signIn, err, true);
    }
  }

  /** failed with its code and one line naming its kind; nothing of it is kept. An end the program asked for is no failure. */
  #fail(signIn: SignIn, err: unknown, afterToken: boolean): void {
    if (this.#current === signIn) this.#current = null;
    signIn.phase = 'failed';
    signIn.code = signIn.ended !== null ? 'signin_not_found' : codeOf(err);
    if (signIn.ended === null) {
      this.#deps.log(this.#texts.signInFailed(kindOf(err, afterToken)));
      // A failed sign-in has nothing to keep; one that was replaced keeps its folder until drop or the end (F1).
      this.#dropFolder(signIn.id);
    }
  }

  #dropFolder(id: string): void {
    try {
      this.#deps.session.dropTarget(id);
    } catch {
      // What is left goes when the program ends.
    }
  }
}
