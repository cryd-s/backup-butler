import { spawn, type ChildProcess } from 'node:child_process';
import { KILL_AFTER_MS, limitSignal, limitStruck, RCLONE_OBSCURE_MS } from '../limits.ts';
import { LineReader } from '../restic/parse.ts';
import { networkEnv, type RcloneNetwork, REMOTE } from './config.ts';
import { rcloneEnv } from './env.ts';

// The only place that starts rclone (and, in keyscan.ts, ssh-keyscan). Every call: no shell, arguments as a list,
// the environment only PATH, TZ and, through rcloneEnv, RCLONE_CONFIG and RCLONE_CACHE_DIR (and HTTPS_PROXY and
// RCLONE_CA_CERT of a test's network, never in the running app). A secret goes only over stdin or stands in the config
// file (the access of a OneDrive or Google Drive target, the client secret). Ended like restic: SIGTERM, KILL_AFTER_MS
// later SIGKILL.

/**
 * `not_found` only by rclone's exit code (3, "directory not found": rclone 1.76.0 gives it for `cat` of a missing
 * file and for `lsjson` of a missing folder, client.int.test.ts), never by its text. `signin_expired`: Microsoft
 * refused the sign-in of a OneDrive target or Google that of a Google Drive target (isSignInRefused); one refusal alone
 * does not make it expired (Spec E9, G11).
 */
export type RcloneErrorKind = 'not_installed' | 'cancelled' | 'timed_out' | 'auth_failed' | 'host_key_changed' | 'signin_expired'
  | 'not_found' | 'other';

export interface Space {
  totalBytes: number | null;
  usedBytes: number | null;
  freeBytes: number | null;
}

export interface RemoteEntry {
  name: string;
  isDir: boolean;
}

const DETAIL_LINES = 20;
/** rclone's exit code for a missing file or folder, as rclone 1.76.0 gives it (see RcloneErrorKind). */
const NOT_FOUND_EXIT = 3;

export class RcloneError extends Error {
  readonly kind: RcloneErrorKind;
  readonly exitCode: number | null;
  /** The last lines of stderr. */
  readonly detail: string;
  /** The limit that ended the call, for `timed_out`; null otherwise. */
  readonly limitMs: number | null;

  /** `command` as in the log: `rclone about`, `ssh-keyscan`. */
  constructor(command: string, kind: RcloneErrorKind, exitCode: number | null, detail: string, limitMs: number | null = null) {
    super(`${command}: ${kind}${exitCode === null ? '' : ` (exit code ${exitCode})`}`);
    this.name = 'RcloneError';
    this.kind = kind;
    this.exitCode = exitCode;
    this.detail = detail;
    this.limitMs = limitMs;
  }
}

/** "knownhosts: key mismatch": the host key of the server is not the stored one (also in restic's text over rclone). */
export function isHostKeyMismatch(detail: string): boolean {
  return detail.includes('knownhosts: key mismatch');
}

/**
 * The words with which rclone 1.76.0 reports that Microsoft refused the sign-in of a OneDrive target (Spec E9): a
 * renewal refused (`couldn't fetch token: <error>:`, lib/oauthutil), no token or no refresh token in the file, or an
 * access that Graph refuses before it expired (revoked; rclone then does not renew, F6). The seventh is Google's: Drive
 * refuses an access before it expired (revoked; probe P1, Spec G11). Google's refused renewal is `invalid_grant`, the
 * first.
 */
export const SIGNIN_REFUSED_PHRASES = [
  "couldn't fetch token: invalid_grant:",
  "couldn't fetch token: interaction_required:",
  "couldn't fetch token: consent_required:",
  // With rclone's own ' - please run "' and ':' after them (lib/oauthutil, backend/onedrive/api): a folder name can
  // carry neither '"' nor ':', so restic repeating the place of a target never matches.
  'empty token found - please run "',
  "token expired and there's no refresh token",
  'InvalidAuthenticationToken:',
  // With rclone's 'googleapi: ' before it and ':' after the number: OneDrive's text never carries it, nor a folder name.
  'googleapi: Error 401: Request had invalid authentication credentials',
] as const;

/** Spec E9, G11: one of the seven phrases; never anything else. */
export function isSignInRefused(detail: string): boolean {
  return SIGNIN_REFUSED_PHRASES.some((phrase) => detail.includes(phrase));
}

const REFUSED_CLIENT = /couldn't fetch token: (invalid_client|unauthorized_client|temporarily_unavailable):/;

/**
 * 'invalid_client' | 'unauthorized_client' | 'temporarily_unavailable' when rclone's text says
 * `couldn't fetch token: <name>:`; else null. Microsoft refused rclone or is busy: "not reachable", not "expired".
 */
export function refusedClientName(detail: string): 'invalid_client' | 'unauthorized_client' | 'temporarily_unavailable' | null {
  const name = REFUSED_CLIENT.exec(detail)?.[1];
  return name === 'invalid_client' || name === 'unauthorized_client' || name === 'temporarily_unavailable' ? name : null;
}

const GOOGLE_REFUSED_CLIENT = /couldn't fetch token: (invalid_client|unauthorized_client|deleted_client):/;

/**
 * Google refused the app's client or its API (Spec G11); the name for the log, else null. Judged on the text of about:
 * `couldn't fetch token: <name>:` for a client Google does not take (any more), `, accessNotConfigured` (rclone's
 * end of Drive's 403) for the Google Drive API switched off. A folder's name can carry neither ':' nor ','.
 */
export function googleAccessRefusedName(detail: string): 'invalid_client' | 'unauthorized_client' | 'deleted_client' | 'accessNotConfigured' | null {
  const name = GOOGLE_REFUSED_CLIENT.exec(detail)?.[1];
  if (name === 'invalid_client' || name === 'unauthorized_client' || name === 'deleted_client') return name;
  return detail.includes(', accessNotConfigured') ? 'accessNotConfigured' : null;
}

/**
 * The kind of a call that ended by itself without success: the text for SSH and for a refused sign-in at Microsoft,
 * the exit code for a missing path.
 */
function kindOf(code: number | null, detail: string): RcloneErrorKind {
  if (detail.includes('unable to authenticate')) return 'auth_failed';
  if (isHostKeyMismatch(detail)) return 'host_key_changed';
  if (isSignInRefused(detail)) return 'signin_expired';
  if (code === NOT_FOUND_EXIT) return 'not_found';
  return 'other';
}

/** One of rclone's questions for a program (`config update … --non-interactive`): the next state, its choices. */
export interface ConfigQuestion {
  state: string;
  option: { name: string; choices: { value: string; help: string }[] } | null;
  error: string;
}

/** A state of rclone's questions: its own names only, so nothing else can end up in the argument. */
const CONFIG_STATE = /^[a-z_]{1,40}$/;
/** An answer to rclone's questions: a word, a drive id; never a token (JSON) and never a path. */
const CONFIG_RESULT = /^[A-Za-z0-9!._-]{1,200}$/;

/** Whether configUpdate takes `value` as an answer (else it throws a TypeError before it starts anything). */
export function isConfigResult(value: string): boolean {
  return typeof value === 'string' && CONFIG_RESULT.test(value);
}

/** rclone's JSON answer to `config update --non-interactive`, or null if it is not one. */
function configQuestion(parsed: unknown): ConfigQuestion | null {
  if (!isObject(parsed) || typeof parsed.State !== 'string') return null;
  const error = parsed.Error ?? '';
  if (typeof error !== 'string') return null;
  const option = parsed.Option ?? null;
  if (option === null) return { state: parsed.State, option: null, error };
  if (!isObject(option) || typeof option.Name !== 'string') return null;
  const examples = option.Examples ?? [];
  if (!Array.isArray(examples)) return null;
  const choices: { value: string; help: string }[] = [];
  for (const example of examples) {
    if (!isObject(example) || typeof example.Value !== 'string' || typeof example.Help !== 'string') return null;
    choices.push({ value: example.Value, help: example.Help });
  }
  return { state: parsed.State, option: { name: option.Name, choices }, error };
}

/** What a run of a program gave back. */
export interface ProgramEnd {
  /** null when the process was ended by a signal. */
  code: number | null;
  /** An abort was requested while the program ran. */
  aborted: boolean;
  stdout: string;
  /** The last lines of stderr. */
  detail: string;
}

export interface ProgramRun {
  binary: string;
  args: string[];
  env: Record<string, string>;
  /** Written to stdin, which is closed afterwards; without it stdin is closed at once. */
  input?: string;
  signal?: AbortSignal;
  /** As in log lines and errors: `rclone about`, `ssh-keyscan`. */
  command: string;
  log?: (line: string) => void;
  spawnProcess: typeof spawn;
}

function writeLog(log: ((line: string) => void) | undefined, line: string): void {
  try {
    log?.(line);
  } catch {
    // A failing log ends no call.
  }
}

/** How a call ends that its signal aborted: the caller's limit is `timed_out`, anything else `cancelled`. */
export function abortedError(command: string, signal: AbortSignal | undefined, end: ProgramEnd | null): RcloneError {
  const limit = limitStruck(signal);
  const code = end?.code ?? null;
  const detail = end?.detail ?? '';
  return limit === null ? new RcloneError(command, 'cancelled', code, detail) : new RcloneError(command, 'timed_out', code, detail, limit);
}

function startFailure(command: string, err: unknown): RcloneError {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  return new RcloneError(command, code === 'ENOENT' ? 'not_installed' : 'other', null, message);
}

/**
 * Starts a program of this folder and settles once it has exited and its output is read, also after an abort. A
 * program still there KILL_AFTER_MS after SIGKILL is given up on. Rejects only if the signal was aborted already or
 * the program could not be started; the caller judges the exit code.
 */
export function runProgram(run: ProgramRun): Promise<ProgramEnd> {
  const { command, signal, log } = run;
  if (signal?.aborted) {
    const limit = limitStruck(signal);
    if (limit !== null) writeLog(log, `${command}: Zeitgrenze von ${limit / 1000} s erreicht`);
    return Promise.reject(abortedError(command, signal, null));
  }
  return new Promise((resolve, reject) => {
    const tail: string[] = [];
    const stdout: Buffer[] = [];
    let startError: NodeJS.ErrnoException | null = null;
    let aborted = false;
    let givenUp = false;
    let killTimer: NodeJS.Timeout | undefined;

    let child: ChildProcess;
    try {
      child = run.spawnProcess(run.binary, run.args, {
        env: run.env,
        stdio: [run.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      reject(startFailure(command, err));
      return;
    }
    child.on('error', (err) => {
      if (child.pid === undefined) startError = err;
    });
    const { stdout: out, stderr: errOut, stdin } = child;
    if (out === null || errOut === null) {
      if (startError !== null) reject(startFailure(command, startError));
      else child.once('error', (err) => reject(startFailure(command, err)));
      return;
    }
    if (stdin !== null) {
      // A program that ends before it read everything closes the pipe: that is no error of the app.
      stdin.on('error', () => {});
      stdin.end(run.input ?? '');
    }
    out.on('data', (chunk: Buffer) => {
      if (!givenUp) stdout.push(chunk);
    });
    out.on('error', () => {});
    const reader = new LineReader();
    const take = (line: string): void => {
      if (givenUp || line.trim() === '') return;
      tail.push(line);
      if (tail.length > DETAIL_LINES) tail.shift();
    };
    errOut.on('data', (chunk: Buffer) => {
      for (const line of reader.push(chunk)) take(line);
    });
    errOut.on('end', () => {
      for (const line of reader.end()) take(line);
    });
    errOut.on('error', () => {});

    const end = (code: number | null): ProgramEnd => ({
      code, aborted, stdout: Buffer.concat(stdout).toString('utf8'), detail: tail.join('\n'),
    });
    const stop = (name: NodeJS.Signals): void => {
      try {
        child.kill(name);
      } catch {
        // Gone already; 'close' follows.
      }
    };
    const onAbort = (): void => {
      if (aborted) return;
      aborted = true;
      if (child.pid === undefined) return;
      const limit = limitStruck(signal);
      if (limit !== null) writeLog(log, `${command}: Zeitgrenze von ${limit / 1000} s erreicht`);
      stop('SIGTERM');
      killTimer = setTimeout(() => {
        stop('SIGKILL');
        killTimer = setTimeout(() => {
          writeLog(log, `${command}: endet nicht, es wird nicht länger gewartet`);
          const ended = end(null);
          givenUp = true;
          resolve(ended);
        }, KILL_AFTER_MS);
      }, KILL_AFTER_MS);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('close', (code) => {
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      if (startError !== null) {
        reject(startFailure(command, startError));
        return;
      }
      resolve(end(code));
    });
  });
}

/** A number of bytes from rclone's JSON, or null. */
function bytes(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function checkText(what: string, text: string): void {
  if (typeof text !== 'string') throw new TypeError(`rclone: ${what} is no text`);
}

export class RcloneClient {
  private readonly binary: string;
  private readonly cacheDir: string;
  private readonly log: ((line: string) => void) | undefined;
  private readonly spawnProcess: typeof spawn;
  private readonly network: RcloneNetwork | null;

  /** `network`: only a test gives it (a stand-in for Google, Spec G20); it goes to every call. */
  constructor(opts: {
    binary: string; cacheDir: string; log?: (line: string) => void; spawnProcess?: typeof spawn; network?: RcloneNetwork | null;
  }) {
    this.binary = opts.binary;
    this.cacheDir = opts.cacheDir;
    this.log = opts.log;
    this.spawnProcess = opts.spawnProcess ?? spawn;
    this.network = opts.network ?? null;
  }

  /** Für restics rclone.program: der Pfad mit / statt \ (restic zerlegt den Wert sonst unter Windows). */
  programPath(): string {
    return this.binary.replaceAll('\\', '/');
  }

  /** `obscure -`: the secret only over stdin, never in an argument, the environment, a log or an error. */
  async obscure(secret: string, signal?: AbortSignal): Promise<string> {
    // rclone reads one line from stdin: a secret with a line break would be cut there.
    if (typeof secret !== 'string' || secret === '' || /[\r\n]/.test(secret)) {
      throw new TypeError('rclone: the secret to obscure must be one line, not empty');
    }
    let end: ProgramEnd;
    try {
      // An empty RCLONE_CONFIG: no config file at all, obscure needs none.
      end = await this.call('obscure', ['obscure', '-'], '', signal, secret);
    } catch (err) {
      throw err instanceof RcloneError ? withoutSecret(err, secret) : err;
    }
    const obscured = end.stdout.trim();
    if (obscured === '' || /\s/.test(obscured)) throw new RcloneError('rclone obscure', 'other', end.code, '');
    return obscured;
  }

  /**
   * `about ziel:<path> --json` (without `path` `ziel:`; a NAS or PC names its share, Design 3, H9; at `ziel:` alone
   * rclone's smb answers `{}`); with `quick` also `--low-level-retries=1`: without a network rclone gives up in seconds
   * instead of minutes (Spec G21, probe P2), and a refused login at a NAS is tried once, not ten times.
   */
  async about(configFile: string, signal?: AbortSignal, options?: { quick?: boolean; path?: string }): Promise<Space> {
    if (options?.path !== undefined) checkText('the path', options.path);
    const args = ['about', `${REMOTE}:${options?.path ?? ''}`, '--json'];
    if (options?.quick === true) args.push('--low-level-retries=1');
    const end = await this.call('about', args, configFile, signal);
    const parsed = parseJson(end.stdout);
    if (!isObject(parsed)) throw new RcloneError('rclone about', 'other', end.code, end.detail);
    return { totalBytes: bytes(parsed.total), usedBytes: bytes(parsed.used), freeBytes: bytes(parsed.free) };
  }

  /**
   * null only for rclone's exit code of a missing folder; every other failure throws. With `quick` also
   * `--low-level-retries=1`: rclone's smb tries a refused login ten times otherwise, which can lock the account at a
   * Windows PC (probe of the slice NAS, 3.12.2026).
   */
  async lsjson(configFile: string, remotePath: string, signal?: AbortSignal, options?: { quick?: boolean }): Promise<RemoteEntry[] | null> {
    checkText('the path', remotePath);
    const args = ['lsjson', `${REMOTE}:${remotePath}`];
    if (options?.quick === true) args.push('--low-level-retries=1');
    const end = await this.orMissing(this.call('lsjson', args, configFile, signal));
    if (end === null) return null;
    const parsed = parseJson(end.stdout);
    if (!Array.isArray(parsed)) throw new RcloneError('rclone lsjson', 'other', end.code, end.detail);
    const entries: RemoteEntry[] = [];
    for (const entry of parsed) {
      if (!isObject(entry) || typeof entry.Name !== 'string' || typeof entry.IsDir !== 'boolean') {
        throw new RcloneError('rclone lsjson', 'other', end.code, end.detail);
      }
      entries.push({ name: entry.Name, isDir: entry.IsDir });
    }
    return entries;
  }

  /** null only for rclone's exit code of a missing file; every other failure throws. */
  async cat(configFile: string, remotePath: string, signal?: AbortSignal): Promise<string | null> {
    checkText('the path', remotePath);
    const end = await this.orMissing(this.call('cat', ['cat', `${REMOTE}:${remotePath}`], configFile, signal));
    return end === null ? null : end.stdout;
  }

  /** Writes `content` to the file; the content goes over stdin. */
  async rcat(configFile: string, remotePath: string, content: string, signal?: AbortSignal): Promise<void> {
    checkText('the path', remotePath);
    checkText('the content', content);
    await this.call('rcat', ['rcat', `${REMOTE}:${remotePath}`], configFile, signal, content);
  }

  async mkdir(configFile: string, remotePath: string, signal?: AbortSignal): Promise<void> {
    checkText('the path', remotePath);
    await this.call('mkdir', ['mkdir', `${REMOTE}:${remotePath}`], configFile, signal);
  }

  /**
   * `config update ziel --non-interactive --continue --state <state> --result <result>` with RCLONE_CONFIG =
   * configFile; its JSON. rclone writes what the answer sets (and a renewed token) into that file. `state` and
   * `result` are checked before anything starts (TypeError), so no token can slip into an argument.
   */
  async configUpdate(configFile: string, state: string, result: string, signal?: AbortSignal): Promise<ConfigQuestion> {
    if (typeof state !== 'string' || !CONFIG_STATE.test(state)) throw new TypeError('rclone config: the state is not one of its names');
    if (!isConfigResult(result)) throw new TypeError('rclone config: the answer is not a plain word');
    const args = ['config', 'update', REMOTE, '--non-interactive', '--continue', '--state', state, '--result', result];
    const end = await this.call('config', args, configFile, signal);
    const question = configQuestion(parseJson(end.stdout));
    if (question === null) throw new RcloneError('rclone config', 'other', end.code, end.detail);
    return question;
  }

  /** "1.76.0"; with a limit of its own (RCLONE_OBSCURE_MS: a call without network, as obscure). */
  async version(): Promise<string> {
    const end = await this.call('version', ['version'], '', limitSignal(RCLONE_OBSCURE_MS));
    const version = /^rclone v(\S+)/.exec(end.stdout)?.[1];
    if (version === undefined) throw new RcloneError('rclone version', 'other', end.code, end.detail);
    return version;
  }

  /** The end of a call that ended well; null for `not_found`. */
  private async orMissing(call: Promise<ProgramEnd>): Promise<ProgramEnd | null> {
    try {
      return await call;
    } catch (err) {
      if (err instanceof RcloneError && err.kind === 'not_found') return null;
      throw err;
    }
  }

  /** Runs rclone with the config file `configFile` ('' for none) and throws unless it ends with exit code 0. */
  private async call(command: string, args: string[], configFile: string, signal?: AbortSignal, input?: string): Promise<ProgramEnd> {
    const base: Record<string, string> = {};
    if (process.env.PATH !== undefined) base.PATH = process.env.PATH;
    if (process.env.TZ !== undefined) base.TZ = process.env.TZ;
    const env = rcloneEnv(base, { RCLONE_CONFIG: configFile, RCLONE_CACHE_DIR: this.cacheDir, ...networkEnv(this.network) });
    const name = `rclone ${command}`;
    const end = await runProgram({
      binary: this.binary, args, env, input, signal, command: name, log: this.log, spawnProcess: this.spawnProcess,
    });
    if (end.code === 0) return end;
    // Whatever code or signal ended rclone after an abort, the caller asked for it (or its limit did).
    if (end.aborted) throw abortedError(name, signal, end);
    throw new RcloneError(name, kindOf(end.code, end.detail), end.code, end.detail);
  }
}

/** The same error, with every occurrence of `secret` taken out of its detail. */
function withoutSecret(err: RcloneError, secret: string): RcloneError {
  if (!err.detail.includes(secret)) return err;
  return new RcloneError('rclone obscure', err.kind, err.exitCode, err.detail.replaceAll(secret, '***'), err.limitMs);
}
