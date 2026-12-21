import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { Transform, type Readable, type Writable } from 'node:stream';
import type { AreaKind, Retention } from '../api-types.ts';
import { SKIP_MARKER } from '../fs/paths.ts';
import { KILL_AFTER_MS, limitSignal, limitStruck, RESTIC_VERSION_MS, SILENCE_MS, TimeLimitError } from '../limits.ts';
import { rcloneEnv } from '../rclone/env.ts';
import { newestFirst } from '../restore/former-name.ts';
import {
  backupEnd,
  checkResult,
  errorKindOf,
  GoogleRefusal,
  isFileLine,
  isResticMessage,
  ItemTally,
  LineReader,
  parseForget,
  parseLine,
  parseCheckSummary,
  parseCopyProgress,
  parseCopySaved,
  parseLsLine,
  parsePrune,
  parseRepositoryConfig,
  parseRestoreLine,
  parseRestoreSkipped,
  parseSnapshots,
  parseTotalSize,
  parseVersion,
  type BackupOutcome,
  type BackupProgress,
  type BackupSummary,
  type CopyProgress,
  type EntryType,
  type ForgetResult,
  type PruneResult,
  type RepositoryConfig,
  type ResticErrorKind,
  type RestoreAction,
  type RestoreSummary,
  type ResticCheckResult,
  type SnapshotInfo,
} from './parse.ts';
import { isRetryLine } from './s3-refusal.ts';
import { statesCheck } from './states-check.ts';

// The only place that starts restic. Every call: no shell, arguments as a list,
// every option value as --name=value, paths after "--", --json, and the
// password only as the path of a file in RESTIC_PASSWORD_FILE. A target over
// rclone gets rclone only through --option=rclone.* and RCLONE_CONFIG,
// RCLONE_CACHE_DIR, in an environment that rclone/env.ts builds.

export type {
  BackupOutcome, BackupProgress, CheckSummary, CopyProgress, EntryType, ForgetResult, PruneResult, RepositoryConfig,
  ResticCheckResult, ResticErrorKind, SnapshotInfo, SnapshotSummary,
} from './parse.ts';

export const RESTIC_VERSION = '0.20.0';

/**
 * The file of the app's settings in their own state (Design 2.1). restic 0.20.0 puts the file of `backup --stdin
 * --stdin-filename=einstellungen.json` at /einstellungen.json in the tree of the state, and `dump <id>
 * /einstellungen.json` reads it there (U2, app-settings.int.test.ts); the list of states names it with restic's path
 * rules (/einstellungen.json, on Windows with the drive of the working folder).
 */
export const APP_SETTINGS_FILE = 'einstellungen.json';
/** The tags of every state of the app's settings: its kind and its form. No way of the app that looks for an entry sees it. */
export const APP_SETTINGS_TAGS = ['kind-app', 'format-1'] as const;
/** The path of the file in the tree of the state (U2). */
const APP_SETTINGS_PATH = `/${APP_SETTINGS_FILE}`;
/** The most states of the settings that forgetAppSettings keeps. */
const APP_SETTINGS_KEEP_MAX = 1000;

/** readAppSettings: the file is larger than maxBytes; restic was ended. Names no part of the file. */
export class AppSettingsTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`restic dump: the settings are larger than ${maxBytes} bytes`);
    this.name = 'AppSettingsTooLargeError';
  }
}

export interface RepoAccess {
  location: string;
  passwordFile: string;
  /**
   * Nur RCLONE_CONFIG, RCLONE_CACHE_DIR, AWS_* und, nur von einem Test (Spec G20), RCLONE_CA_CERT und HTTPS_PROXY; sonst
   * TypeError vor dem Start.
   */
  env?: Readonly<Record<string, string>>;
  /** Je Eintrag `--option=<eintrag>` vor dem Befehl. */
  options?: readonly string[];
  /** `--limit-upload=<n>` bei jedem Aufruf mit diesem Zugang; ganze Zahl > 0. */
  limitUploadKib?: number;
}

/** What one call hands restic besides its arguments: the accesses of its targets, checked and put together. */
interface CallAccess {
  passwordFile: string;
  /** The password of the target given with --from-repo. */
  fromPasswordFile?: string;
  env: Readonly<Record<string, string>>;
  options: readonly string[];
}

const ENV_KEY = /^(RCLONE_CONFIG|RCLONE_CACHE_DIR|RCLONE_CA_CERT|HTTPS_PROXY|AWS_[A-Z0-9_]+)$/;
/**
 * `<key>=<value>`, the key as restic's extended options have it (`rclone.program`, `s3.region`). Without a comma
 * and a double quote: restic 0.20.0 reads every --option as a comma-separated list (a comma splits the value into two
 * options, a quote fails the call; tried on 30.11.2026).
 */
const OPTION = /^[A-Za-z0-9][A-Za-z0-9._-]*=[^,"]*$/;

function checkRepo(repo: RepoAccess): void {
  for (const [key, value] of Object.entries(repo.env ?? {})) {
    if (!ENV_KEY.test(key) || typeof value !== 'string') {
      throw new TypeError(`restic: the variable ${JSON.stringify(key)} is not allowed for a target`);
    }
  }
  for (const option of repo.options ?? []) {
    if (typeof option !== 'string' || !OPTION.test(option)) {
      throw new TypeError(`restic: the option ${JSON.stringify(option)} is not <key>=<value>`);
    }
  }
  const limit = repo.limitUploadKib;
  if (limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) {
    throw new TypeError(`restic: limitUploadKib ${limit} is not a positive whole number`);
  }
}

/**
 * The access of a call with `repo` and, for init, the target its chunker comes from: env and options of both
 * together, each entry once. The same variable (RCLONE_CONFIG above all: the caller must give the file that holds
 * both) or the same option key with two values: TypeError.
 */
function callAccess(repo: RepoAccess, from?: RepoAccess): CallAccess {
  const env: Record<string, string> = {};
  const options = new Map<string, string>();
  for (const one of from === undefined ? [repo] : [repo, from]) {
    checkRepo(one);
    for (const [key, value] of Object.entries(one.env ?? {})) {
      if (env[key] !== undefined && env[key] !== value) throw new TypeError(`restic: two values for ${key} in one call`);
      env[key] = value;
    }
    for (const option of one.options ?? []) {
      const key = option.slice(0, option.indexOf('='));
      const known = options.get(key);
      if (known !== undefined && known !== option) throw new TypeError(`restic: two values for the option ${key} in one call`);
      options.set(key, option);
    }
  }
  return { passwordFile: repo.passwordFile, fromPasswordFile: from?.passwordFile, env, options: [...options.values()] };
}

/** Over rclone: a variable of rclone or an option of rclone. */
function overRclone(access: CallAccess): boolean {
  return Object.keys(access.env).some((key) => key.startsWith('RCLONE_')) || access.options.some((option) => option.startsWith('rclone.'));
}

export interface BackupRequest {
  paths: string[];
  excludes: string[];
  tags: string[];
  host: string;
  /**
   * `--ignore-inode` (VD20): a file counts as unchanged by its size and time alone. On /mnt/user (FUSE) the inode
   * numbers are not fixed across a restart; without it restic would read an unchanged disk of a VM in full every time.
   */
  ignoreInode?: boolean;
  /**
   * Count what the call really adds to the target (BackupProgress.addedBytes): restic is asked for one line per
   * finished file (`--verbose=2`). Only a first upload asks for it, where the display names bytes; the lines carry
   * paths, so none of them is kept, logged or put into the detail of an error.
   */
  countAdded?: boolean;
}

const DETAIL_LINES = 20;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The first tag of every state: what kind of entry it belongs to. */
export type KindTag = 'kind-folder' | 'kind-docker' | 'kind-vm';
export type EntryTags = [KindTag, `item-${string}`];
const KIND_TAGS: readonly string[] = ['kind-folder', 'kind-docker', 'kind-vm'];

/** The kind tag of the entries of an area. */
export function kindTagOf(area: AreaKind): KindTag {
  if (area === 'docker') return 'kind-docker';
  if (area === 'vms') return 'kind-vm';
  return 'kind-folder';
}

const ITEM_TAG = /^item-[A-Za-z0-9-]+$/;
/**
 * 50 GiB to read and write take roughly half an hour on an Unraid array with
 * parity: the most one clean-up repacks (clean-up.ts takes it from here).
 */
export const MAX_REPACK_MIB = 51_200;

export class ResticError extends Error {
  /** The command that failed ('snapshots', 'forget', 'restore', …). */
  readonly command: string;
  readonly kind: ResticErrorKind;
  readonly exitCode: number | null;
  /** The last lines restic printed (stdout and stderr together). */
  readonly detail: string;
  /** The limit that ended the call, for `timed_out` and `stalled`; null otherwise. */
  readonly limitMs: number | null;

  constructor(command: string, kind: ResticErrorKind, exitCode: number | null, detail: string, limitMs: number | null = null) {
    super(`restic ${command}: ${kind}${exitCode === null ? '' : ` (exit code ${exitCode})`}`);
    this.name = 'ResticError';
    this.command = command;
    this.kind = kind;
    this.exitCode = exitCode;
    this.detail = detail;
    this.limitMs = limitMs;
  }
}

export interface ConfigReadOptions {
  /**
   * Asked with every line of restic (stdout or stderr) for which isRetryLine is true; true ends restic at once (as an
   * abort: SIGTERM, then KILL_AFTER_MS) and the call rejects with a ResticRetryError carrying that line. false or a
   * throw: restic goes on.
   */
  endAtRetry?: (line: string) => boolean;
}

/** kind 'other', command 'cat config', exitCode null, no detail (''); message `restic cat config: other (retry)`. */
export class ResticRetryError extends ResticError {
  /** The line of the retry; only s3RefusalOf reads it. Never logged, never answered. */
  declare readonly line: string;

  constructor(line: string) {
    // `detail` is a string in ResticError: empty here, so that no text of restic stands where details are read.
    super('cat config', 'other', null, '');
    this.name = 'ResticRetryError';
    this.message = 'restic cat config: other (retry)';
    // Not enumerable: a spread or JSON.stringify of the error never carries restic's text.
    Object.defineProperty(this, 'line', { value: line, enumerable: false, writable: false });
  }
}

/** Spec 3.4, step 9: thrown before any forget; the message names the rule and the id, never a path. */
export class StatesCheckError extends Error {
  readonly rule: 'missing' | 'tags' | 'host' | 'name';
  readonly id: string;

  constructor(rule: 'missing' | 'tags' | 'host' | 'name', id: string) {
    super(`restic forget: the state ${id} fails the check ${rule}, nothing was deleted`);
    this.name = 'StatesCheckError';
    this.rule = rule;
    this.id = id;
  }
}

/**
 * restic ended with an exit code other than 0 after it had written everything and without an error line of a single
 * file: the check after writing (--verify) failed, the restore is not done.
 */
export class RestoreVerifyError extends Error {
  readonly exitCode: number | null;

  constructor(exitCode: number | null) {
    super(`restic restore: the check after writing failed${exitCode === null ? '' : ` (exit code ${exitCode})`}`);
    this.name = 'RestoreVerifyError';
    this.exitCode = exitCode;
  }
}

/** The entries of one folder of a state; `found` is false when the state has no folder at that path. */
export interface DirListing {
  found: boolean;
  entries: DirEntry[];
  /** More entries than the cap: restic was ended after the cap. */
  truncated: boolean;
}

export interface DirEntry {
  name: string;
  type: EntryType;
  size: number | null;
  mtime: string | null;
}

/** An entry below the root of a walk, `path` relative to the root ('/Verträge/a.pdf'). */
export interface TreeEntry extends DirEntry {
  path: string;
}

/** One entry of a preview, `path` relative to the target. */
export interface PreviewItem {
  path: string;
  action: RestoreAction;
  isDir: boolean;
  size: number;
}

export interface RestoreProgress {
  percent: number | null;
  doneBytes: number;
  totalBytes: number;
  filesDone: number;
  totalFiles: number;
}

/**
 * Files: `restored` (restored or updated) and `kept` (unchanged) never include a path with an error line, whatever its
 * entry line said (Probe 15), as far as the window of RESOLVED_WINDOW recent entries reaches: an error line that comes
 * for a file counted longer ago than that is not taken off, so the counts can be high by at most the failed paths that
 * fell out of the window. `failed` and `failedCount` are the truth about what failed: `failed` the first
 * FAILED_PATHS_KEPT different paths in the order of their first error line, `failedCount` all different paths with an
 * error line (two lines for one path, chmod and lchown, are one). The paths are as restic names the item: relative to
 * the destination in every case the probes showed. `bytes` is restic's number from the summary (bytes_restored) and
 * includes the bytes of files that failed afterwards.
 */
export interface RestoreOutcome {
  restored: number;
  kept: number;
  bytes: number;
  failed: string[];
  failedCount: number;
}

/**
 * The most failed paths a restore keeps; the twin of RESTORE_FAILED_STEPS_MAX in server/src/restore/caps.ts (the
 * steps the run writes), which lives outside the client.
 */
const FAILED_PATHS_KEPT = 20;
/**
 * The most different failed paths a restore remembers to count each once; beyond it a path counts per line. Bounds the
 * memory of a restore in which every file fails (100 000 paths are some 10 MB).
 */
const FAILED_PATHS_TRACKED = 100_000;
/**
 * The most recently counted files a restore remembers with the number they were counted under, so that an error line
 * after the entry line takes the file off that number. restic writes the error lines of a file on stderr close to its
 * entry line on stdout (Probe 15).
 */
const RESOLVED_WINDOW = 5000;

/**
 * A download. `stream` ends only after restic ended with exit code 0; otherwise it is destroyed without an end, so
 * that no reader takes a part for the whole. `done` rejects with a ResticError, also after an abort.
 */
export interface DumpCall {
  stream: Readable;
  done: Promise<void>;
}

/** The reason with which a backup's silence watchdog aborts: neither a cancel nor the caller's limit. */
class SilenceStruck {
  readonly ms: number;

  constructor(ms: number) {
    this.ms = ms;
  }
}

/**
 * How a call ends that `signal` aborted, whichever reason came first: the caller's time limit is `timed_out`, the
 * silence of a backup `stalled`, anything else (the button, a stop of the app) `cancelled`.
 */
function abortedError(command: string, signal: AbortSignal | undefined, exitCode: number | null, detail: string): ResticError {
  const reason: unknown = signal?.reason;
  if (reason instanceof SilenceStruck) return new ResticError(command, 'stalled', exitCode, detail, reason.ms);
  const limit = limitStruck(signal);
  if (limit !== null) return new ResticError(command, 'timed_out', exitCode, detail, limit);
  return new ResticError(command, 'cancelled', exitCode, detail);
}

function limitLine(command: string, limitMs: number): string {
  return `restic ${command}: Zeitgrenze von ${limitMs / 1000} s erreicht`;
}

interface Totals {
  bytesDone: number;
  filesDone: number;
  totalBytes: number;
  totalFiles: number;
}

/**
 * Whether one of the four numbers is larger than ever before in this call; raises `highest` to `now`. restic prints
 * a status line about every half second even when nothing moves, so a line alone is no progress.
 */
function outgrows(highest: Totals, now: Totals): boolean {
  let grew = false;
  for (const key of ['bytesDone', 'filesDone', 'totalBytes', 'totalFiles'] as const) {
    if (now[key] > highest[key]) {
      highest[key] = now[key];
      grew = true;
    }
  }
  return grew;
}

/** Takes away the special meaning of * ? [ in a restic exclude pattern. */
export function escapeExclude(absolutePath: string): string {
  // Outside Windows a backslash escapes the next character in restic's patterns;
  // on Windows it separates folders and restic has no escaping with it.
  const plain = process.platform === 'win32' ? absolutePath : absolutePath.replaceAll('\\', '\\\\');
  return plain.replace(/[*?[]/g, (c) => `[${c}]`);
}

/**
 * Takes away the special meaning of * ? [ in a restic include pattern: the same rule as escapeExclude. restic reads
 * --include as a pattern (Probe 9: `/Bild [1].jpg` brought back `Bild 1.jpg`).
 */
export function escapeInclude(relative: string): string {
  return escapeExclude(relative);
}

const STATE_ID = /^[0-9a-f]{64}$/;
/** What one restore or preview takes at most; equal to RESTORE_PATHS_MAX (restore/caps.ts), pinned in restore-job.test.ts. */
export const MAX_INCLUDES = 1000;
/** What one forgetStates deletes at most. */
const MAX_FORGET_IDS = 100;
/** What one copy takes at most (CP2): the ids of the states after `--`. */
export const COPY_IDS_MAX = 20;

export interface CopyOutcome {
  /** The lines `snapshot <id> saved, copied from source snapshot <id>`; empty when there was nothing new to copy. */
  saved: { id8: string; sourceId8: string }[];
}
const CONTROL = /[\u0000-\u001f\u007f]/;
const NUL = /\u0000/;

function checkId(id: string): void {
  if (typeof id !== 'string' || !STATE_ID.test(id)) throw new TypeError('restic: the id of a state must be 64 hex characters');
}

/** A path in the tree of a state: begins with / and holds no NUL. */
function checkTreePath(what: string, value: string): void {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0')) {
    throw new TypeError(`restic: ${what} must begin with / and hold no NUL`);
  }
}

/**
 * A path below the root of a folder: begins with /, no empty part, no . or .., none of the characters `refused` (by
 * default NUL and every other control character).
 */
function checkRelative(what: string, value: string, refused: RegExp = CONTROL): void {
  if (typeof value !== 'string' || !value.startsWith('/') || refused.test(value)
    || value.slice(1).split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw new TypeError(`restic: ${what} must lie below the folder`);
  }
}

function checkIncludes(includes: string[]): void {
  if (!Array.isArray(includes) || includes.length > MAX_INCLUDES) {
    throw new TypeError(`restic: at most ${MAX_INCLUDES} paths to restore`);
  }
  for (const include of includes) checkRelative('a path to restore', include);
}

function checkExcludes(excludes: string[]): void {
  if (!Array.isArray(excludes) || excludes.length > MAX_INCLUDES) {
    throw new TypeError(`restic: at most ${MAX_INCLUDES} paths to leave out`);
  }
  // A name with a control character other than NUL (the folder icon of macOS, "Icon\r") is named only by an exclude:
  // the program leaves it out on Windows (3b). Includes keep the whole rule; the app passes no excludes.
  for (const exclude of excludes) checkRelative('a path to leave out', exclude, NUL);
}

function checkTarget(target: string): void {
  if (typeof target !== 'string' || !path.isAbsolute(target) || target.includes('\0')) {
    throw new TypeError('restic: the target of a restore must be an absolute path');
  }
}

function checkSilence(silenceMs: number): void {
  if (!(Number.isSafeInteger(silenceMs) && silenceMs > 0)) {
    throw new TypeError(`restic: silenceMs ${silenceMs} is not a positive whole number`);
  }
}

function checkName(what: string, value: string): void {
  if (typeof value !== 'string' || !NAME.test(value)) {
    throw new TypeError(`restic: ${what} ${JSON.stringify(value)} is not allowed`);
  }
}

function checkRequest(request: BackupRequest): void {
  if (request.paths.length === 0) throw new TypeError('restic: backup needs at least one path');
  for (const p of request.paths) {
    if (typeof p !== 'string' || !path.isAbsolute(p)) {
      throw new TypeError(`restic: path ${JSON.stringify(p)} is not absolute`);
    }
  }
  checkName('host', request.host);
  for (const tag of request.tags) checkName('tag', tag);
}

/**
 * forget removes states, so it must never reach more than one entry: exactly
 * the tag of the kind and the tag of one entry, nothing else.
 */
function checkEntryTags(tags: string[]): void {
  if (!Array.isArray(tags) || tags.length !== 2 || !KIND_TAGS.includes(tags[0]!) || typeof tags[1] !== 'string' || !ITEM_TAG.test(tags[1])) {
    throw new TypeError(`restic: forget needs exactly the tags kind-folder, kind-docker or kind-vm, and item-<id>, got ${JSON.stringify(tags)}`);
  }
  for (const tag of tags) checkName('tag', tag);
}

function checkKeep(keep: Retention): void {
  const rules = [keep?.daily, keep?.weekly, keep?.monthly];
  if (!rules.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) {
    throw new TypeError('restic: the keep rules must be whole numbers from 0 on');
  }
  // restic refuses to run without a rule; fail here, before anything starts.
  if (rules.every((n) => n === 0)) throw new TypeError('restic: at least one keep rule must not be 0');
}

interface RunOptions {
  /** Keep stdout for commands that print one JSON document. */
  keepStdout?: boolean;
  /** stdout goes here as bytes, not as lines (dump); the caller ends it. */
  pipeStdout?: Writable;
  /** Each line of stdout and stderr as it arrives, also after an abort (a late summary counts). */
  onLine?: (line: string) => void;
  /**
   * Lines that never enter the detail (the last lines kept for an error): the lines per file of a backup, which carry
   * paths and would push out what restic said. They still go to onLine.
   */
  quietLine?: (line: string) => boolean;
  signal?: AbortSignal;
  /** Written to restic's stdin, which is closed after it (`backup --stdin`); without it stdin is not open. Never logged. */
  input?: string;
  /** Variables over the environment of env() for this call only (TMPDIR and the fresh cache of check). */
  env?: Readonly<Record<string, string>>;
}

interface RunResult {
  /** null when the process was ended by a signal. */
  code: number | null;
  /** The signal that ended the process, if any. */
  signal: string | null;
  /** An abort was requested while restic ran. */
  aborted: boolean;
  stdout: string;
  detail: string;
}

type Log = (line: string) => void;

function writeLog(log: Log | undefined, line: string): void {
  try {
    log?.(line);
  } catch {
    // A failing log must not end a backup either.
  }
}

/**
 * Reporting progress never affects the backup: the first throw from
 * `onProgress` ends the reports for this run and is logged once.
 */
function progressReporter<P>(onProgress: ((p: P) => void) | undefined, log: Log | undefined) {
  let failed = false;
  return (p: P): void => {
    if (failed || onProgress === undefined) return;
    try {
      onProgress(p);
    } catch (err) {
      failed = true;
      writeLog(log, `Fortschrittsmeldung fehlgeschlagen: ${err instanceof Error ? err.name : typeof err}`);
    }
  };
}

export class ResticClient {
  private readonly binary: string;
  private readonly cacheDir: string;
  private readonly log: Log | undefined;
  private readonly spawnProcess: typeof spawn;

  constructor(opts: { binary: string; cacheDir: string; log?: Log; spawnProcess?: typeof spawn }) {
    this.binary = opts.binary;
    this.cacheDir = opts.cacheDir;
    this.log = opts.log;
    this.spawnProcess = opts.spawnProcess ?? spawn;
  }

  /** With a limit of its own (RESTIC_VERSION_MS). */
  async version(): Promise<string> {
    const signal = limitSignal(RESTIC_VERSION_MS);
    const result = await this.exec('version', ['version', '--json'], null, { keepStdout: true, signal });
    return parseVersion(result.stdout) ?? unexpected('version', result);
  }

  /**
   * Creates the target and returns its id (64 hex characters). With `chunkerFrom` the new target splits files as
   * that one does (--from-repo, --copy-chunker-params), so that `restic copy` between them stores nothing twice.
   * env and options of both go into the call: a new target on a path gets rclone's options from a source over
   * rclone. A TypeError before anything starts when the two disagree (callAccess).
   */
  async init(repo: RepoAccess, signal?: AbortSignal, options: { chunkerFrom?: RepoAccess } = {}): Promise<string> {
    const from = options.chunkerFrom;
    const access = callAccess(repo, from);
    const args = ['init', '--json', ...repoArgs(repo), ...(from === undefined ? [] : [`--from-repo=${from.location}`, '--copy-chunker-params'])];
    let id = null as string | null;
    const result = await this.exec('init', args, access, {
      onLine: (line) => {
        const msg = parseLine(line);
        if (msg?.type === 'initialized') id = msg.id;
      },
      signal,
    });
    return id ?? unexpected('init', result);
  }

  /**
   * Reads the id without a lock: finding out whether a folder holds the
   * expected target writes nothing into it, and no lock, live or stale, hides it.
   * `opts` as repositoryConfig.
   */
  async repositoryId(repo: RepoAccess, signal?: AbortSignal, opts?: ConfigReadOptions): Promise<string> {
    return (await this.repositoryConfig(repo, signal, opts)).id;
  }

  /**
   * `cat config --json --no-lock`: the id and the chunker polynomial of the target. With `opts.endAtRetry` restic is
   * ended at a retry line for which it says true (ResticRetryError); the caller's abort over `signal` wins over it.
   * Without `opts` as always.
   */
  async repositoryConfig(repo: RepoAccess, signal?: AbortSignal, opts?: ConfigReadOptions): Promise<RepositoryConfig> {
    const endAtRetry = opts?.endAtRetry;
    if (endAtRetry !== undefined && typeof endAtRetry !== 'function') throw new TypeError('restic: endAtRetry must be a function');
    const access = callAccess(repo);
    const args = ['cat', 'config', '--json', '--no-lock', ...repoArgs(repo)];
    if (endAtRetry === undefined) {
      const result = await this.exec('cat config', args, access, { keepStdout: true, signal });
      return parseRepositoryConfig(result.stdout) ?? unexpected('cat config', result);
    }

    // The pattern of #readUntil: a controller of the client's own ends restic at the line, and that end is no cancel.
    const own = new AbortController();
    const watched = signal === undefined ? own.signal : AbortSignal.any([signal, own.signal]);
    let retryLine = null as string | null;
    const result = await this.run('cat config', args, access, {
      keepStdout: true,
      signal: watched,
      onLine: (line) => {
        if (retryLine !== null || watched.aborted || !isRetryLine(line)) return;
        let end = false;
        try {
          end = endAtRetry(line) === true;
        } catch {
          // A throw lets restic go on, as false does.
        }
        if (end) {
          retryLine = line;
          own.abort();
        }
      },
    });
    // The caller's abort (its cancel or its limit) wins: it is named by its reason, as without endAtRetry.
    if (retryLine !== null && signal?.aborted !== true) throw new ResticRetryError(retryLine);
    if (result.code !== 0) {
      if (result.aborted) throw abortedError('cat config', signal, result.code, result.detail);
      throw new ResticError('cat config', errorKindOf(result), result.code, withSignal(result));
    }
    return parseRepositoryConfig(result.stdout) ?? unexpected('cat config', result);
  }

  /**
   * Copies the states `ids` of `source` into `dest`: `copy --json --repo=<dest> [--limit-upload=<dest>]
   * --from-repo=<source> -- <id>…`. The passwords go only as RESTIC_PASSWORD_FILE and RESTIC_FROM_PASSWORD_FILE. restic
   * writes an index by age while it copies (about every ten minutes, like backup); a call that ends early loses what it
   * uploaded since the last index, and the next copy takes up the rest. The watchdog starts with restic and is reset
   * only by a line in which packsDone is larger than ever before in this call, or by a line `… saved, copied from …`
   * (CP22). Google's refusal counts since the last such progress. TypeError before anything starts for other than 1 to
   * COPY_IDS_MAX different full ids, a silenceMs that is not a positive whole number, or two values for one variable or
   * option of the two accesses.
   */
  async copy(
    dest: RepoAccess,
    source: RepoAccess,
    ids: string[],
    onProgress?: (p: CopyProgress) => void,
    signal?: AbortSignal,
    silenceMs: number = SILENCE_MS.local,
  ): Promise<CopyOutcome> {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > COPY_IDS_MAX || new Set(ids).size !== ids.length) {
      throw new TypeError(`restic: copy needs 1 to ${COPY_IDS_MAX} different ids`);
    }
    for (const id of ids) checkId(id);
    checkSilence(silenceMs);
    const access = callAccess(dest, source);
    const args = ['copy', '--json', ...repoArgs(dest), `--from-repo=${source.location}`, '--', ...ids];
    const report = progressReporter(onProgress, this.log);
    const saved: { id8: string; sourceId8: string }[] = [];

    const silence = new AbortController();
    const watched = signal === undefined ? silence.signal : AbortSignal.any([signal, silence.signal]);
    let packsHighest = -1;
    let silenceTimer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(silenceTimer);
      if (watched.aborted) return;
      silenceTimer = setTimeout(() => {
        if (watched.aborted) return;
        writeLog(this.log, `restic copy: Zeitgrenze der Stille, ${silenceMs / 1000} s ohne Fortschritt`);
        silence.abort(new SilenceStruck(silenceMs));
      }, silenceMs);
    };
    // Google's refusal since the last progress (as in backup): only its kind is kept.
    const refusal = new GoogleRefusal();

    let result: RunResult;
    try {
      arm();
      result = await this.run('copy', args, access, {
        signal: watched,
        onLine: (line) => {
          if (!isResticMessage(line) && line.includes('operation successful after')) refusal.clear();
          else refusal.push(line);
          // With a progress rate of its own restic may end several reports with \r instead of \n.
          for (const part of line.split('\r')) {
            const progress = parseCopyProgress(part);
            if (progress !== null) {
              report(progress);
              if (progress.packsDone > packsHighest) {
                packsHighest = progress.packsDone;
                refusal.clear();
                arm();
              }
              continue;
            }
            const done = parseCopySaved(part);
            if (done !== null) {
              saved.push(done);
              refusal.clear();
              arm();
            }
          }
        },
      });
    } finally {
      clearTimeout(silenceTimer);
    }
    if (result.code !== 0) {
      const refused = refusal.kind;
      if (result.aborted) {
        if (refused !== null && watched.reason instanceof SilenceStruck) throw new ResticError('copy', refused, result.code, result.detail);
        throw abortedError('copy', watched, result.code, result.detail);
      }
      const kind = errorKindOf(result);
      const named = kind === 'target_full' || (kind === 'upload_limit' && refused !== 'target_full') ? kind : (refused ?? kind);
      throw new ResticError('copy', named, result.code, withSignal(result));
    }
    return { saved };
  }

  /**
   * Bytes restic has stored for the state `id`: `stats --json --mode=raw-data --no-lock <repo> -- <id>` (CP21).
   * TypeError for an id that is not a full id.
   */
  async stateSize(repo: RepoAccess, id: string, signal?: AbortSignal): Promise<number> {
    checkId(id);
    const access = callAccess(repo);
    const args = ['stats', '--json', '--mode=raw-data', '--no-lock', ...repoArgs(repo), '--', id];
    const result = await this.exec('stats', args, access, { keepStdout: true, signal });
    return parseTotalSize(result.stdout) ?? unexpected('stats', result);
  }

  async addKey(repo: RepoAccess, newPasswordFile: string, signal?: AbortSignal): Promise<void> {
    const access = callAccess(repo);
    const args = ['key', 'add', '--json', ...repoArgs(repo), `--new-password-file=${newPasswordFile}`];
    await this.exec('key add', args, access, { signal });
  }

  /**
   * Besides `signal`, a watchdog ends restic after `silenceMs` without progress (`stalled`, unless a summary still
   * comes). Progress is a status line in which bytes_done, files_done, total_bytes or total_files is larger than
   * ever before in this call, or the summary; nothing else counts. The watchdog starts with restic. A TypeError
   * before anything starts if `silenceMs` is not a positive whole number.
   */
  async backup(
    repo: RepoAccess,
    request: BackupRequest,
    onProgress?: (p: BackupProgress) => void,
    signal?: AbortSignal,
    silenceMs: number = SILENCE_MS.local,
  ): Promise<BackupOutcome> {
    checkRequest(request);
    if (!(Number.isSafeInteger(silenceMs) && silenceMs > 0)) {
      throw new TypeError(`restic: silenceMs ${silenceMs} is not a positive whole number`);
    }
    const access = callAccess(repo);
    const counting = request.countAdded === true;
    const args = [
      'backup',
      '--json',
      ...(counting ? ['--verbose=2'] : []),
      ...repoArgs(repo),
      `--host=${request.host}`,
      ...request.tags.map((tag) => `--tag=${tag}`),
      `--exclude-if-present=${SKIP_MARKER}`,
      ...request.excludes.map((pattern) => `--exclude=${pattern}`),
      ...(request.ignoreInode === true ? ['--ignore-inode'] : []),
      '--',
      ...request.paths,
    ];
    const report = progressReporter(onProgress, this.log);
    let summary = null as BackupSummary | null;
    const unreadable: string[] = [];
    /** What the finished files added to the target so far; only counted when asked for. */
    let added = 0;

    // The caller's signal and the silence end restic alike; the reason of whichever came first decides the kind.
    const silence = new AbortController();
    const watched = signal === undefined ? silence.signal : AbortSignal.any([signal, silence.signal]);
    const highest: Totals = { bytesDone: 0, filesDone: 0, totalBytes: 0, totalFiles: 0 };
    let silenceTimer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(silenceTimer);
      // Once restic is being ended, for whatever reason, the silence has nothing left to end.
      if (watched.aborted) return;
      silenceTimer = setTimeout(() => {
        if (watched.aborted) return;
        writeLog(this.log, `restic backup: Zeitgrenze der Stille, ${silenceMs / 1000} s ohne Fortschritt`);
        silence.abort(new SilenceStruck(silenceMs));
      }, silenceMs);
    };

    // Google's refusal (a full Drive or the daily limit) that rclone printed since the last progress or since restic's
    // line that a retried operation got through: only its kind. restic retries a refused upload for about 15 minutes
    // (Task 7, F12), so the line can leave the last 20 lines of `detail`, or the silence can end restic first; the kind
    // still names that end. Only Google's two refusals: every other end stays as released.
    const refusal = new GoogleRefusal();

    let result: RunResult;
    try {
      // run() starts restic synchronously, so the watchdog starts with it.
      arm();
      result = await this.run('backup', args, access, {
        signal: watched,
        quietLine: counting ? isFileLine : undefined,
        onLine: (line) => {
          // restic's "<operation> operation successful after <n> retries": the refusal is over (the watchdog is not re-armed).
          if (!isResticMessage(line) && line.includes('operation successful after')) refusal.clear();
          else refusal.push(line);
          const msg = parseLine(line);
          if (msg?.type === 'file') {
            // No progress for the watchdog: only a status line that grew is.
            if (counting) added += msg.addedBytes;
          } else if (msg?.type === 'status') {
            report(counting ? { ...msg.progress, addedBytes: added } : msg.progress);
            const now = { ...msg.progress, totalBytes: msg.totalBytes, totalFiles: msg.totalFiles };
            if (outgrows(highest, now)) {
              // restic got past it: the refusal is over.
              refusal.clear();
              arm();
            }
          } else if (msg?.type === 'summary') {
            summary = msg.summary;
            arm();
          } else if (msg?.type === 'error' && msg.item !== '' && !unreadable.includes(msg.item)) unreadable.push(msg.item);
        },
      });
    } finally {
      clearTimeout(silenceTimer);
    }
    const end = backupEnd(summary, result.code, result.aborted);
    if (!end.stored) {
      const refused = refusal.kind;
      // An end the app caused is named by its reason, never by the code or signal it left behind; the silence after a
      // refusal of the target by that refusal (the caller's cancel or limit stays what it is).
      if (result.aborted || end.kind === 'cancelled') {
        if (refused !== null && watched.reason instanceof SilenceStruck) throw new ResticError('backup', refused, result.code, result.detail);
        throw abortedError('backup', watched, result.code, result.detail);
      }
      // restic's own end: its last lines first, then the refusal it printed earlier (the full target winning, as there).
      const kind = errorKindOf(result);
      const named = kind === 'target_full' || (kind === 'upload_limit' && refused !== 'target_full') ? kind : (refused ?? kind);
      throw new ResticError('backup', named, result.code, withSignal(result));
    }
    report({
      percent: 1, filesDone: end.summary.files, bytesDone: end.summary.totalBytes, totalBytes: end.summary.totalBytes,
      ...(counting ? { addedBytes: added } : {}),
    });
    return { ...end.summary, unreadable, complete: end.complete };
  }

  /** The stored states that carry all of `tags` (all states without tags). */
  async snapshots(repo: RepoAccess, tags: string[] = [], signal?: AbortSignal): Promise<SnapshotInfo[]> {
    for (const tag of tags) checkName('tag', tag);
    const access = callAccess(repo);
    const args = ['snapshots', '--json', ...repoArgs(repo)];
    // restic combines the tags inside one --tag with "and", several --tag with "or".
    if (tags.length > 0) args.push(`--tag=${tags.join(',')}`);
    const result = await this.exec('snapshots', args, access, { keepStdout: true, signal });
    return parseSnapshots(result.stdout) ?? unexpected('snapshots', result);
  }

  /** Bytes the stored data takes up in the target. */
  async usedBytes(repo: RepoAccess, signal?: AbortSignal): Promise<number> {
    const access = callAccess(repo);
    const args = ['stats', '--json', '--mode=raw-data', ...repoArgs(repo)];
    const result = await this.exec('stats', args, access, { keepStdout: true, signal });
    return parseTotalSize(result.stdout) ?? unexpected('stats', result);
  }

  /**
   * Removes the states of one entry that the keep rules no longer keep, and
   * only its: `tags` must be kind-folder, kind-docker or kind-vm and item-<id>, and --group-by= puts
   * all hosts and paths into one group. Frees no space at the target (no prune).
   * A call that ends as `cancelled` or `timed_out` may already have removed
   * states: the caller gets no count and must not claim that nothing was
   * removed; a repeat removes the rest.
   */
  async forget(repo: RepoAccess, request: { tags: string[]; keep: Retention }, signal?: AbortSignal): Promise<ForgetResult> {
    return this.#forgetRun(repo, request.tags, request.keep, signal);
  }

  /**
   * Removes every state of one entry (same tag rule as forget). Frees no space
   * at the target. A call that ends as `cancelled` or `timed_out` may already
   * have removed states: the caller gets no count and must not claim that
   * nothing was removed; a repeat removes the rest.
   */
  async forgetAll(repo: RepoAccess, tags: string[], signal?: AbortSignal): Promise<ForgetResult> {
    return this.#forgetRun(repo, tags, null, signal);
  }

  /**
   * One of the two places that build a forget call (the other is forgetStates, which removes by id), so no path
   * skips the checks.
   */
  async #forgetRun(repo: RepoAccess, tags: string[], keep: Retention | null, signal?: AbortSignal): Promise<ForgetResult> {
    checkEntryTags(tags);
    let rule = ['--unsafe-allow-remove-all'];
    if (keep !== null) {
      checkKeep(keep);
      rule = [`--keep-daily=${keep.daily}`, `--keep-weekly=${keep.weekly}`, `--keep-monthly=${keep.monthly}`];
    }
    const access = callAccess(repo);
    const args = ['forget', '--json', ...repoArgs(repo), `--tag=${tags.join(',')}`, '--group-by=', ...rule];
    const result = await this.exec('forget', args, access, { keepStdout: true, signal });
    return parseForget(result.stdout) ?? unexpected('forget', result);
  }

  /**
   * Removes exactly the states `ids` of one entry, all in one call of this method (Spec 3.4, step 9): reads the
   * states with both tags (`snapshots`, with a lock as snapshots(): deleting runs exclusively), checks every id with
   * statesCheck, and only then `forget -- <id>…`, never with --tag (Probe 11) and never with --prune. The first
   * refusal throws a StatesCheckError and forget does not start. Exit code 0: removedIds are the ids, remaining the
   * other states of this host, newest first. A failed read is a ResticError with command 'snapshots' (nothing was
   * removed), a failed forget one with command 'forget' (part of it may be gone). TypeError before anything starts
   * for tags other than kind-folder, kind-docker or kind-vm and item-<id>, or other than 1 to 100 different full ids.
   */
  async forgetStates(
    repo: RepoAccess, tags: EntryTags, ids: string[], expect: { host: string; name?: string },
    signal?: AbortSignal,
  ): Promise<{ removedIds: string[]; remaining: SnapshotInfo[] }> {
    checkEntryTags(tags);
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_FORGET_IDS || new Set(ids).size !== ids.length) {
      throw new TypeError(`restic: forget needs 1 to ${MAX_FORGET_IDS} different ids`);
    }
    for (const id of ids) checkId(id);
    checkName('host', expect?.host);
    if (expect.name !== undefined && typeof expect.name !== 'string') throw new TypeError('restic: the expected name must be a string');
    const access = callAccess(repo);
    const states = await this.snapshots(repo, tags, signal);
    const check = statesCheck(states, [tags[0], tags[1]], ids, expect);
    if (!check.ok) throw new StatesCheckError(check.rule, check.id);
    const args = ['forget', '--json', ...repoArgs(repo), '--', ...ids];
    // Without output (Probe 11): exit code 0 is the answer.
    await this.exec('forget', args, access, { signal });
    return { removedIds: [...ids], remaining: check.remaining };
  }

  /** The stored states that carry all of `tags` (all without tags), newest first (newestFirst), without a lock. */
  async listStates(repo: RepoAccess, tags: string[], signal?: AbortSignal): Promise<SnapshotInfo[]> {
    for (const tag of tags) checkName('tag', tag);
    const access = callAccess(repo);
    const args = ['snapshots', '--json', '--no-lock', ...repoArgs(repo)];
    if (tags.length > 0) args.push(`--tag=${tags.join(',')}`);
    const result = await this.exec('snapshots', args, access, { keepStdout: true, signal });
    const states = parseSnapshots(result.stdout) ?? unexpected('snapshots', result);
    return states.sort(newestFirst);
  }

  /**
   * The direct entries of the folder `treePath` of state `id`, without a lock. A path the state does not have, or
   * that is no folder there, is `found: false` (Probe 2). After `max` entries the client ends restic (SIGTERM over a
   * controller of its own, no error) and answers `truncated: true`.
   */
  async listDir(repo: RepoAccess, id: string, treePath: string, max: number, signal?: AbortSignal): Promise<DirListing> {
    checkId(id);
    checkTreePath('treePath', treePath);
    if (!(Number.isSafeInteger(max) && max >= 1)) throw new TypeError(`restic: max ${max} is not a whole number from 1 on`);
    const access = callAccess(repo);
    const args = ['ls', '--json', '--no-lock', ...repoArgs(repo), id, '--', treePath];
    const prefix = treePath.endsWith('/') ? treePath : `${treePath}/`;
    const listing: DirListing = { found: false, entries: [], truncated: false };
    await this.#readUntil('ls', args, access, signal, (line) => {
      const node = parseLsLine(line);
      if (node?.kind !== 'node') return true;
      if (node.path === treePath) {
        listing.found = node.type === 'dir';
        return true;
      }
      const rest = node.path.startsWith(prefix) ? node.path.slice(prefix.length) : '';
      if (rest === '' || rest.includes('/')) return true;
      if (listing.entries.length >= max) {
        listing.truncated = true;
        return false;
      }
      listing.entries.push({ name: node.name, type: node.type, size: node.size, mtime: node.mtime });
      return true;
    });
    return listing;
  }

  /**
   * Every entry below `treeRoot` of state `id` (`ls --recursive`, without a lock), with its path relative to the root.
   * `onEntry` returning false ends restic as listDir does at its cap: `{ stopped: true }`. A throw from `onEntry` ends
   * restic too and is thrown on.
   */
  async walkTree(
    repo: RepoAccess, id: string, treeRoot: string, onEntry: (entry: TreeEntry) => boolean, signal?: AbortSignal,
  ): Promise<{ stopped: boolean }> {
    checkId(id);
    checkTreePath('treeRoot', treeRoot);
    const access = callAccess(repo);
    const args = ['ls', '--json', '--no-lock', '--recursive', ...repoArgs(repo), id, '--', treeRoot];
    const prefix = treeRoot.endsWith('/') ? treeRoot : `${treeRoot}/`;
    return this.#readUntil('ls', args, access, signal, (line) => {
      const node = parseLsLine(line);
      if (node?.kind !== 'node' || !node.path.startsWith(prefix) || node.path.length === prefix.length) return true;
      const entry = { path: `/${node.path.slice(prefix.length)}`, name: node.name, type: node.type, size: node.size, mtime: node.mtime };
      return onEntry(entry) !== false;
    });
  }

  /**
   * Every node of the WHOLE state `id` (`ls --recursive` without a path, without a lock) in restic's order (depth first,
   * each folder before what it holds), `path` absolute ('/mnt/user/…'). Ends as walkTree: `onNode` returning false ends
   * restic (`{ stopped: true }`); a throw from `onNode` ends restic too and is thrown on (Etappe 13, B5).
   */
  async walkState(repo: RepoAccess, id: string, onNode: (node: TreeEntry) => boolean, signal?: AbortSignal): Promise<{ stopped: boolean }> {
    checkId(id);
    const access = callAccess(repo);
    const args = ['ls', '--json', '--no-lock', '--recursive', ...repoArgs(repo), id];
    return this.#readUntil('ls', args, access, signal, (line) => {
      const node = parseLsLine(line);
      if (node?.kind !== 'node') return true;
      return onNode({ path: node.path, name: node.name, type: node.type, size: node.size, mtime: node.mtime }) !== false;
    });
  }

  /**
   * What a restore of `includes` (all of `treeRoot` without any) into `target` with --overwrite=if-changed would do,
   * without writing anything (`--dry-run`, without a lock). `onItem` gets every entry once its kind is known (ItemTally);
   * the counts are files only. Paths in `includes` lie below `treeRoot` and are masked with escapeInclude.
   */
  async restorePreview(
    repo: RepoAccess, id: string, treeRoot: string, includes: string[], target: string, onItem: (item: PreviewItem) => void,
    signal?: AbortSignal,
  ): Promise<{ restored: number; updated: number; unchanged: number }> {
    checkId(id);
    checkTreePath('treeRoot', treeRoot);
    checkIncludes(includes);
    checkTarget(target);
    const access = callAccess(repo);
    const args = [
      'restore', '--json', '--no-lock', '--dry-run', '--verbose=2', '--overwrite=if-changed', ...repoArgs(repo),
      `--target=${target}`, ...includes.map((include) => `--include=${escapeInclude(include)}`), '--', `${id}:${treeRoot}`,
    ];
    const tally = new ItemTally();
    tally.onResolved = (item) => onItem({ path: item.item, action: item.action, isDir: item.isDir, size: item.size });
    await this.#readUntil('restore', args, access, signal, (line) => {
      const msg = parseRestoreLine(line);
      if (msg?.kind === 'item') tally.push(msg);
      return true;
    });
    tally.end();
    return { ...tally.counts };
  }

  /**
   * Restores `includes` (all of `treeRoot` without any) of state `id` into `target`, without a lock and with
   * `--verify`. `overwrite` is only 'never' (keep) or 'if-changed' (replace); there is no way to --delete or to another
   * --overwrite. A watchdog as in backup ends restic after `opts.silenceMs` without progress (`stalled`): progress is
   * the growth of a number of the status line (also of the skipped files and bytes), or an entry. At the summary
   * (Probe 17: it comes before --verify, and nothing is printed during the check), or earlier at a status line that
   * shows everything written (bytes and files, both totals above 0), the watchdog switches to
   * `opts.verifyMs(bytes, files)` (written so far, from that line) for the check (`timed_out` with that limit). The end: an abort → its ResticError; exit code
   * 0 with a summary → the outcome; another exit code with an error line of a file and a summary → the outcome with
   * `failed` (without a summary or ended by a signal → ResticError); another exit code without one after the switch →
   * RestoreVerifyError; anything else → ResticError.
   */
  async restore(
    repo: RepoAccess, id: string, treeRoot: string, includes: string[], target: string, overwrite: 'never' | 'if-changed',
    opts: {
      onProgress?(p: RestoreProgress): void; silenceMs: number; verifyMs(bytes: number, files: number): number;
      /** Paths below `treeRoot` that are left out; never together with `includes` (restic refuses). The app passes none. */
      excludes?: string[];
      /** `--sparse` (Design 9): empty parts of a file take no space, for the disk files of a VM; `--verify` stays. */
      sparse?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<RestoreOutcome> {
    checkId(id);
    checkTreePath('treeRoot', treeRoot);
    checkIncludes(includes);
    const excludes = opts?.excludes ?? [];
    checkExcludes(excludes);
    if (includes.length > 0 && excludes.length > 0) throw new TypeError('restic: includes and excludes of a restore are mutually exclusive');
    checkTarget(target);
    const mode: unknown = overwrite;
    if (mode !== 'never' && mode !== 'if-changed') throw new TypeError(`restic: overwrite ${String(mode)} is neither never nor if-changed`);
    checkSilence(opts?.silenceMs);
    if (typeof opts.verifyMs !== 'function') throw new TypeError('restic: verifyMs must be a function');
    const access = callAccess(repo);
    const args = [
      'restore', '--json', '--no-lock', '--verify', ...(opts.sparse === true ? ['--sparse'] : []), '--verbose=2',
      `--overwrite=${overwrite}`, ...repoArgs(repo),
      `--target=${target}`, ...includes.map((include) => `--include=${escapeInclude(include)}`),
      ...excludes.map((exclude) => `--exclude=${escapeInclude(exclude)}`), '--', `${id}:${treeRoot}`,
    ];
    const report = progressReporter(opts.onProgress, this.log);
    // Probe 15: restic writes `restored` for a file it then reports an error for (chmod, lchown), and counts it in its
    // summary. A path with an error line is never counted as restored or kept, whatever its entry line says.
    const failedPaths = new Set<string>();
    let failedBeyond = 0;
    const counts = { restored: 0, kept: 0 };
    /** The files counted last, oldest first, with the number each was counted under. */
    const recent = new Map<string, 'restored' | 'kept'>();
    const tally = new ItemTally();
    tally.onResolved = (item) => {
      // A folder is no file; a file with an error line before its entry line is not counted at all.
      if (item.isDir || failedPaths.has(item.item)) return;
      const counted = item.action === 'unchanged' ? 'kept' : 'restored';
      counts[counted]++;
      recent.delete(item.item);
      recent.set(item.item, counted);
      if (recent.size > RESOLVED_WINDOW) recent.delete(recent.keys().next().value!);
    };
    /** An error line after the entry line: off the number the file was counted under, once. */
    const uncount = (item: string): void => {
      const counted = recent.get(item);
      if (counted === undefined) return;
      recent.delete(item);
      counts[counted]--;
    };
    let summary = null as RestoreSummary | null;
    let checking = false;

    const watchdog = new AbortController();
    const watched = signal === undefined ? watchdog.signal : AbortSignal.any([signal, watchdog.signal]);
    const highest: Totals = { bytesDone: 0, filesDone: 0, totalBytes: 0, totalFiles: 0 };
    /** The skipped files and bytes: hashing what is already there (if-changed) is progress too, without an entry line. */
    const highestSkipped: Totals = { bytesDone: 0, filesDone: 0, totalBytes: 0, totalFiles: 0 };
    let timer: NodeJS.Timeout | undefined;
    const arm = (ms: number, reason: () => unknown, line: string | null): void => {
      clearTimeout(timer);
      if (watched.aborted) return;
      timer = setTimeout(() => {
        if (watched.aborted) return;
        if (line !== null) writeLog(this.log, line);
        watchdog.abort(reason());
      }, ms);
    };
    const armSilence = (): void =>
      arm(opts.silenceMs, () => new SilenceStruck(opts.silenceMs), `restic restore: Zeitgrenze der Stille, ${opts.silenceMs / 1000} s ohne Fortschritt`);
    /** From here on the check's own limit, no longer the silence. run() logs it when it strikes, as every limit. */
    const startCheck = (doneBytes: number, doneFiles: number): void => {
      let ms = Number.NaN;
      try {
        ms = opts.verifyMs(doneBytes, doneFiles);
      } catch {
        // Below: a limit that cannot be had leaves the silence in charge.
      }
      if (!(Number.isSafeInteger(ms) && ms > 0)) return;
      checking = true;
      arm(ms, () => new TimeLimitError(ms), null);
    };

    let result: RunResult;
    try {
      armSilence();
      result = await this.run('restore', args, access, {
        signal: watched,
        onLine: (line) => {
          const msg = parseRestoreLine(line);
          if (msg === null) return;
          if (msg.kind === 'status') {
            const { percent, doneBytes, totalBytes, filesDone, totalFiles } = msg;
            report({ percent, doneBytes, totalBytes, filesDone, totalFiles });
            if (checking) return;
            const skipped = parseRestoreSkipped(line) ?? { files: 0, bytes: 0 };
            const grew = outgrows(highest, { bytesDone: doneBytes, filesDone, totalBytes, totalFiles });
            const grewSkipped = outgrows(highestSkipped, { bytesDone: skipped.bytes, filesDone: skipped.files, totalBytes: 0, totalFiles: 0 });
            if (grew || grewSkipped) armSilence();
            if (totalBytes > 0 && totalFiles > 0 && doneBytes >= totalBytes && filesDone >= totalFiles) startCheck(doneBytes, filesDone);
          } else if (msg.kind === 'item') {
            tally.push(msg);
            if (!checking) armSilence();
          } else if (msg.kind === 'error') {
            if (msg.item === '' || failedPaths.has(msg.item)) return;
            if (failedPaths.size < FAILED_PATHS_TRACKED) failedPaths.add(msg.item);
            else failedBeyond++;
            uncount(msg.item);
          } else {
            summary = msg.summary;
            // Probe 17 (Linux) and the probe on Windows: the summary comes before --verify, and restic prints nothing
            // while it checks. From the summary on, the check's own limit holds in every case.
            if (!checking) startCheck(msg.summary.bytesRestored, msg.summary.filesRestored);
          }
        },
      });
    } finally {
      clearTimeout(timer);
    }
    tally.end();
    if (result.aborted) throw abortedError('restore', watched, result.code, result.detail);
    const failedCount = failedPaths.size + failedBeyond;
    const outcome = (): RestoreOutcome => {
      // A failed path without an entry line was never counted: nothing to take off for it.
      return {
        restored: counts.restored,
        kept: counts.kept,
        bytes: summary?.bytesRestored ?? highest.bytesDone,
        failed: [...failedPaths].slice(0, FAILED_PATHS_KEPT),
        failedCount,
      };
    };
    if (result.code === 0) return summary === null ? unexpected('restore', result) : outcome();
    if (failedCount > 0) {
      // Errors of single files and then an end of its own (exit code, summary): done, with warnings. Ended by a
      // signal or without a summary, restic failed as a whole, whatever it reported before.
      if (result.code !== null && summary !== null) return outcome();
      throw new ResticError('restore', errorKindOf(result), result.code, withSignal(result));
    }
    if (checking && result.code !== null) throw new RestoreVerifyError(result.code);
    throw new ResticError('restore', errorKindOf(result), result.code, withSignal(result));
  }

  /** One file of state `id` as a stream (`dump`, without a lock); see DumpCall. Silence: `silenceMs` without a byte. */
  dump(repo: RepoAccess, id: string, treePath: string, silenceMs: number, signal?: AbortSignal): DumpCall {
    checkId(id);
    checkTreePath('treePath', treePath);
    checkSilence(silenceMs);
    const access = callAccess(repo);
    return this.#stream(['dump', '--no-lock', ...repoArgs(repo), id, '--', treePath], access, silenceMs, signal);
  }

  /** The folder `relative` below `treeRoot` of state `id` as a ZIP (Probe 12: entries `Verträge/…`); see dump. */
  dumpZip(repo: RepoAccess, id: string, treeRoot: string, relative: string, silenceMs: number, signal?: AbortSignal): DumpCall {
    checkId(id);
    checkTreePath('treeRoot', treeRoot);
    checkRelative('the folder to download', relative);
    checkSilence(silenceMs);
    const access = callAccess(repo);
    return this.#stream(['dump', '--no-lock', '--archive=zip', ...repoArgs(repo), `${id}:${treeRoot}`, '--', relative], access, silenceMs, signal);
  }

  /** The folder `relative` below `treeRoot` of state `id` as a tar (`dump --archive=tar`, without a lock); see dump. */
  dumpTar(repo: RepoAccess, id: string, treeRoot: string, relative: string, silenceMs: number, signal?: AbortSignal): DumpCall {
    checkId(id);
    checkTreePath('treeRoot', treeRoot);
    checkRelative('the folder to download', relative);
    checkSilence(silenceMs);
    const access = callAccess(repo);
    return this.#stream(['dump', '--no-lock', '--archive=tar', ...repoArgs(repo), `${id}:${treeRoot}`, '--', relative], access, silenceMs, signal);
  }

  /**
   * dump with stdout as the stream and a watchdog on its bytes. When the reader closes the stream before restic has
   * ended (the browser ends the download), restic is ended at once and `done` rejects as `cancelled`, as on the
   * caller's abort: a paused pipe would otherwise hold restic until the silence strikes.
   */
  #stream(args: string[], access: CallAccess, silenceMs: number, signal: AbortSignal | undefined): DumpCall {
    const watchdog = new AbortController();
    const readerGone = new AbortController();
    const own = [watchdog.signal, readerGone.signal];
    const watched = AbortSignal.any(signal === undefined ? own : [signal, ...own]);
    let timer: NodeJS.Timeout | undefined;
    /** Set once `done` has its answer: chunks still in the stream after that arm nothing. */
    let settled = false;
    const arm = (): void => {
      clearTimeout(timer);
      if (settled || watched.aborted) return;
      timer = setTimeout(() => {
        if (watched.aborted) return;
        writeLog(this.log, `restic dump: Zeitgrenze der Stille, ${silenceMs / 1000} s ohne ein Byte`);
        watchdog.abort(new SilenceStruck(silenceMs));
      }, silenceMs);
    };
    const stream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        arm();
        callback(null, chunk);
      },
    });
    stream.on('close', () => {
      if (!settled) readerGone.abort();
    });
    arm();
    const done = this.run('dump', args, access, { signal: watched, pipeStdout: stream }).then(
      (result) => {
        settled = true;
        clearTimeout(timer);
        if (result.aborted) throw abortedError('dump', watched, result.code, result.detail);
        if (result.code !== 0) throw new ResticError('dump', errorKindOf(result), result.code, withSignal(result));
        stream.end();
      },
      (err: unknown) => {
        settled = true;
        clearTimeout(timer);
        throw err;
      },
    );
    // A failure destroys the stream without an end; a caller that never awaits done gets no unhandled rejection.
    done.catch(() => stream.destroy());
    return { stream, done };
  }

  /**
   * run() for reading commands that may be ended early: `onLine` returns false (or throws) and restic is ended over a
   * controller of the client's own, without an error (a throw is thrown on). Otherwise exit code 0 or a ResticError.
   */
  async #readUntil(
    command: string, args: string[], access: CallAccess, signal: AbortSignal | undefined, onLine: (line: string) => boolean,
  ): Promise<{ stopped: boolean }> {
    const own = new AbortController();
    const watched = signal === undefined ? own.signal : AbortSignal.any([signal, own.signal]);
    let stopped = false;
    let thrown: { error: unknown } | null = null;
    const result = await this.run(command, args, access, {
      signal: watched,
      onLine: (line) => {
        if (stopped || watched.aborted) return;
        let more: boolean;
        try {
          more = onLine(line);
        } catch (error) {
          thrown = { error };
          more = false;
        }
        if (!more) {
          stopped = true;
          own.abort();
        }
      },
    });
    if (thrown !== null) throw (thrown as { error: unknown }).error;
    if (stopped) return { stopped: true };
    // Ended from outside (the gate, a limit, a request that left): the lines after that were not given on, so the answer
    // may lack its end, also when restic itself had already ended with code 0. A read that was ended never counts as read.
    if (result.aborted) throw abortedError(command, watched, result.code, result.detail);
    if (result.code !== 0) throw new ResticError(command, errorKindOf(result), result.code, withSignal(result));
    return { stopped: false };
  }

  /**
   * Removes stale locks; locks of running restic processes stay. With
   * `all` every lock goes, also one that is not stale: only for a target
   * that no run of this app uses.
   */
  async unlock(repo: RepoAccess, opts: { all?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    const access = callAccess(repo);
    const args = ['unlock', '--json', ...repoArgs(repo), ...(opts.all === true ? ['--remove-all'] : [])];
    await this.exec('unlock', args, access, { signal: opts.signal });
  }

  /**
   * Frees what no state needs any more. Throws a TypeError before anything
   * starts if maxRepackMiB is not a whole number from 0 to 51200, or
   * maxUnusedPercent is neither 5 nor 10.
   * --max-unused=5% is restic's default, given so that a later restic does not
   * change it silently: unused packs always go, partly used ones are repacked
   * only once more than 5 % of the target is unused (with 10 % less is
   * repacked: for a target over the internet). Repacking writes the new
   * packs first and deletes the old ones at the end, so the space taken grows by
   * up to the repacked amount: --max-repack-size bounds it, the rest is left to
   * the next clean-up. The summary comes before the work and is read only after
   * exit code 0; a call that ends as `cancelled` or `timed_out` may have freed
   * part of it (a `timed_out` never means that nothing happened).
   */
  async prune(
    repo: RepoAccess, opts: { maxRepackMiB: number; maxUnusedPercent: 5 | 10 }, signal?: AbortSignal,
  ): Promise<PruneResult> {
    const limit = opts?.maxRepackMiB;
    if (!(Number.isSafeInteger(limit) && limit >= 0 && limit <= MAX_REPACK_MIB)) {
      throw new TypeError(`restic: maxRepackMiB ${limit} is not a whole number from 0 to ${MAX_REPACK_MIB}`);
    }
    const unused: unknown = opts.maxUnusedPercent;
    if (unused !== 5 && unused !== 10) throw new TypeError(`restic: maxUnusedPercent ${String(unused)} is neither 5 nor 10`);
    const access = callAccess(repo);
    const args = ['prune', '--json', ...repoArgs(repo), `--max-unused=${unused}%`, `--max-repack-size=${limit}M`];
    const result = await this.exec('prune', args, access, { keepStdout: true, signal });
    return parsePrune(result.stdout) ?? unexpected('prune', result);
  }

  /**
   * Stores the app's settings as a state of their own (Design 2.1): `backup --json --stdin
   * --stdin-filename=einstellungen.json --host=<host> --tag=kind-app --tag=format-1`, `content` only over stdin (never
   * in an argument, the environment, a file or the log). Exit code 0 with a summary: the id of the new state; anything
   * else a ResticError (3, a state that restic stored without all of the content, too). TypeError before the start for
   * an empty `content` (restic would store an empty state and end with 3) or a `host` that checkName refuses.
   */
  async saveAppSettings(repo: RepoAccess, request: { content: string; host: string }, signal?: AbortSignal): Promise<{ snapshotId: string }> {
    const content: unknown = request?.content;
    if (typeof content !== 'string' || content === '') throw new TypeError('restic: the settings to save must be a text that is not empty');
    checkName('host', request.host);
    const access = callAccess(repo);
    const args = [
      'backup', '--json', ...repoArgs(repo), '--stdin', `--stdin-filename=${APP_SETTINGS_FILE}`, `--host=${request.host}`,
      ...APP_SETTINGS_TAGS.map((tag) => `--tag=${tag}`),
    ];
    let snapshotId = null as string | null;
    const result = await this.exec('backup', args, access, {
      input: content,
      signal,
      onLine: (line) => {
        const msg = parseLine(line);
        if (msg?.type === 'summary') snapshotId = msg.summary.snapshotId;
      },
    });
    return snapshotId === null ? unexpected('backup', result) : { snapshotId };
  }

  /** The states of the app's settings (`snapshots --json --no-lock --tag=kind-app`), newest first, of every host. */
  async appSettingsStates(repo: RepoAccess, signal?: AbortSignal): Promise<SnapshotInfo[]> {
    return this.listStates(repo, [APP_SETTINGS_TAGS[0]], signal);
  }

  /**
   * The settings of the state `id` as text (`dump --no-lock <id> /einstellungen.json`, U2). More than
   * `options.maxBytes`: restic is ended (as when a reader leaves a download) and the call throws an
   * AppSettingsTooLargeError once restic has ended. `options.silenceMs` without a byte ends restic as `stalled`. Other
   * failures as dump (ResticError). TypeError before the start for an id that is not 64 hex characters, or a maxBytes
   * or silenceMs that is not a positive whole number.
   */
  async readAppSettings(
    repo: RepoAccess, id: string, options: { maxBytes: number; silenceMs: number; signal?: AbortSignal },
  ): Promise<string> {
    checkId(id);
    const maxBytes = options?.maxBytes;
    if (!(Number.isSafeInteger(maxBytes) && maxBytes > 0)) throw new TypeError(`restic: maxBytes ${maxBytes} is not a positive whole number`);
    checkSilence(options.silenceMs);
    const access = callAccess(repo);
    const call = this.#stream(['dump', '--no-lock', ...repoArgs(repo), id, '--', APP_SETTINGS_PATH], access, options.silenceMs, options.signal);
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    try {
      for await (const chunk of call.stream as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > maxBytes) {
          // Leaving the loop closes the stream, and that ends restic (#stream).
          tooLarge = true;
          break;
        }
        chunks.push(chunk);
      }
    } catch {
      // The stream is destroyed when restic failed: `done` says why.
    }
    if (tooLarge) {
      await call.done.catch(() => {});
      throw new AppSettingsTooLargeError(maxBytes);
    }
    await call.done;
    return Buffer.concat(chunks).toString('utf8');
  }

  /**
   * Removes the states of the app's settings beyond the newest `keepLast`, of every host and path (Design 2.3): `forget
   * --json --tag=kind-app --keep-last=<keepLast> --group-by=`. No other state carries kind-app, so no state of an entry
   * is touched. Frees no space (no prune). As forget, a call that ends as `cancelled` or `timed_out` may already have
   * removed states. TypeError before the start for a keepLast that is not a whole number from 1 to 1000.
   */
  async forgetAppSettings(repo: RepoAccess, keepLast: number, signal?: AbortSignal): Promise<ForgetResult> {
    if (!(Number.isSafeInteger(keepLast) && keepLast >= 1 && keepLast <= APP_SETTINGS_KEEP_MAX)) {
      throw new TypeError(`restic: keepLast ${keepLast} is not a whole number from 1 to ${APP_SETTINGS_KEEP_MAX}`);
    }
    const access = callAccess(repo);
    const args = ['forget', '--json', ...repoArgs(repo), `--tag=${APP_SETTINGS_TAGS[0]}`, `--keep-last=${keepLast}`, '--group-by='];
    const result = await this.exec('forget', args, access, { keepStdout: true, signal });
    return parseForget(result.stdout) ?? unexpected('forget', result);
  }

  /**
   * One part of a check (Design 4.4): `check --json --read-data-subset=<subset>/100 [--with-cache]
   * [--limit-download=<kib>]` with TMPDIR = `tmpDir`. restic 0.20.0 puts the fresh cache of a check without
   * --with-cache below RESTIC_CACHE_DIR, never below TMPDIR, once RESTIC_CACHE_DIR is set (U5, check.int.test.ts); so
   * without `withCache` RESTIC_CACHE_DIR is `tmpDir` too, and restic makes its cache there
   * (`restic-check-cache-<n>`) and removes it at the end; with `withCache` it takes the normal cache. A group n of
   * --read-data-subset=n/100 holds the packs whose id begins with a byte b where b mod 100 = n − 1 (U4).
   *
   * The end: an abort first → its ResticError (by its reason, as every call), whatever restic printed; exit code 1
   * with a summary of num_errors above 0 and the last exit_error line „repository contains errors" → `{ ok: false,
   * summary }` (checkResult; restic counts any failure as one error); exit code 0 → `{ ok: true }`; otherwise a
   * ResticError by its kind (locked, repo_missing, wrong_password, …). check takes an exclusive lock. TypeError
   * before the start for a subset that is not a whole number from 1 to 100, a withCache that is no boolean, a
   * limitDownloadKib that is not a positive whole number, or a tmpDir that is not absolute.
   */
  async check(
    repo: RepoAccess, request: { subset: number; withCache: boolean; limitDownloadKib?: number; tmpDir: string }, signal?: AbortSignal,
  ): Promise<ResticCheckResult> {
    const subset = request?.subset;
    if (!(Number.isSafeInteger(subset) && subset >= 1 && subset <= 100)) throw new TypeError(`restic: subset ${subset} is not a whole number from 1 to 100`);
    const withCache: unknown = request.withCache;
    if (typeof withCache !== 'boolean') throw new TypeError('restic: withCache must be true or false');
    const limit = request.limitDownloadKib;
    if (limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) {
      throw new TypeError(`restic: limitDownloadKib ${limit} is not a positive whole number`);
    }
    const tmpDir: unknown = request.tmpDir;
    if (typeof tmpDir !== 'string' || !path.isAbsolute(tmpDir) || tmpDir.includes('\0')) {
      throw new TypeError('restic: the temporary folder of a check must be an absolute path');
    }
    const access = callAccess(repo);
    const args = [
      'check', '--json', ...repoArgs(repo), `--read-data-subset=${subset}/100`,
      ...(withCache ? ['--with-cache'] : []), ...(limit === undefined ? [] : [`--limit-download=${limit}`]),
    ];
    const env: Record<string, string> = { TMPDIR: tmpDir };
    if (!withCache) env.RESTIC_CACHE_DIR = tmpDir;
    const result = await this.run('check', args, access, { keepStdout: true, signal, env });
    // An abort first (a time limit, a cancel, room for another job): restic may still print its summary then.
    if (result.aborted) throw abortedError('check', signal, result.code, result.detail);
    // restic's last lines (its exit_error line comes last) are only compared, never kept beyond the error.
    const outcome = checkResult(parseCheckSummary(result.stdout), result.code, result.detail);
    if (outcome !== null) return outcome;
    throw new ResticError('check', errorKindOf(result), result.code, withSignal(result));
  }

  /**
   * Only what restic needs; the parent's RESTIC_*, RCLONE_* and cloud variables stay out. A target over rclone gets
   * its environment from rcloneEnv (the rclone that restic starts inherits it); AWS_* of the access come last.
   */
  private env(access: CallAccess | null): Record<string, string> {
    // Two status lines a second, once restic has started scanning (with --json
    // its default is ten; a run shorter than that interval prints only its summary).
    let env: Record<string, string> = { RESTIC_CACHE_DIR: this.cacheDir, RESTIC_PROGRESS_FPS: '2' };
    if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
    // The zone the container was given, so restic stamps stored states in it.
    if (process.env.TZ !== undefined) env.TZ = process.env.TZ;
    if (access === null) return env;
    env.RESTIC_PASSWORD_FILE = access.passwordFile;
    if (access.fromPasswordFile !== undefined) env.RESTIC_FROM_PASSWORD_FILE = access.fromPasswordFile;
    if (overRclone(access)) {
      const own: { RCLONE_CONFIG?: string; RCLONE_CACHE_DIR?: string; RCLONE_CA_CERT?: string; HTTPS_PROXY?: string } = {};
      if (access.env.RCLONE_CONFIG !== undefined) own.RCLONE_CONFIG = access.env.RCLONE_CONFIG;
      if (access.env.RCLONE_CACHE_DIR !== undefined) own.RCLONE_CACHE_DIR = access.env.RCLONE_CACHE_DIR;
      if (access.env.RCLONE_CA_CERT !== undefined) own.RCLONE_CA_CERT = access.env.RCLONE_CA_CERT;
      if (access.env.HTTPS_PROXY !== undefined) own.HTTPS_PROXY = access.env.HTTPS_PROXY;
      env = rcloneEnv(env, own);
    }
    for (const [key, value] of Object.entries(access.env)) if (key.startsWith('AWS_')) env[key] = value;
    return env;
  }

  /** run() for commands that must end with exit code 0. */
  private async exec(command: string, args: string[], access: CallAccess | null, opts: RunOptions = {}) {
    const result = await this.run(command, args, access, opts);
    if (result.code !== 0) {
      // Whatever code or signal ended restic after an abort, the caller asked for it (or its limit did).
      if (result.aborted) throw abortedError(command, opts.signal, result.code, result.detail);
      throw new ResticError(command, errorKindOf(result), result.code, withSignal(result));
    }
    return result;
  }

  /**
   * Starts restic and settles once the process has exited and its output is
   * read, also after an abort, so no process and no open file is left. One
   * exception: a restic that is still there KILL_AFTER_MS after SIGKILL (stuck
   * in a disk access that never returns) is given up, and run() settles without
   * it; its listeners stay until 'close'. Rejects only if the signal was already
   * aborted or restic could not be started; the caller judges the exit code. No
   * listener lets an exception escape.
   */
  private run(command: string, args: string[], access: CallAccess | null, opts: RunOptions = {}): Promise<RunResult> {
    const { keepStdout = false, onLine, signal } = opts;
    if (signal?.aborted) {
      const limit = limitStruck(signal);
      if (limit !== null) writeLog(this.log, limitLine(command, limit));
      return Promise.reject(abortedError(command, signal, null, ''));
    }

    return new Promise((resolve, reject) => {
      const tail: string[] = [];
      const stdout: string[] = [];
      let startError: NodeJS.ErrnoException | null = null;
      let aborted = false;
      /** Set when the call ended without restic: what it prints afterwards reaches no one. */
      let givenUp = false;
      let killTimer: NodeJS.Timeout | undefined;

      let child: ChildProcess;
      try {
        // The options of the targets before the command: restic reads them for every target of the call.
        const options = (access?.options ?? []).map((option) => `--option=${option}`);
        child = this.spawnProcess(this.binary, [...options, ...args], {
          env: { ...this.env(access), ...opts.env },
          stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
      } catch (err) {
        reject(startFailure(command, err));
        return;
      }
      // First of all, so that no error event of the child is ever left uncaught.
      child.on('error', (err) => {
        if (child.pid === undefined) startError = err;
      });
      const { stdin: inPipe, stdout: out, stderr: errOut } = child;
      if (out === null || errOut === null || (opts.input !== undefined && inPipe === null)) {
        // Node gives up before it creates the pipes (EMFILE, ENFILE) and reports why
        // as an error event of the child, possibly a moment later.
        if (startError !== null) reject(startFailure(command, startError));
        else child.once('error', (err) => reject(startFailure(command, err)));
        return;
      }

      const take = (line: string, fromStdout: boolean): void => {
        if (givenUp) return;
        if (fromStdout && keepStdout) stdout.push(line);
        if (line.trim() !== '' && opts.quietLine?.(line) !== true) {
          tail.push(line);
          if (tail.length > DETAIL_LINES) tail.shift();
        }
        onLine?.(line);
      };
      if (opts.pipeStdout !== undefined) {
        out.pipe(opts.pipeStdout, { end: false });
        out.on('error', () => {});
      }
      for (const [stream, fromStdout] of [
        [out, true],
        [errOut, false],
      ] as const) {
        if (fromStdout && opts.pipeStdout !== undefined) continue;
        const reader = new LineReader();
        stream.on('data', (chunk: Buffer) => {
          for (const line of reader.push(chunk)) take(line, fromStdout);
        });
        stream.on('end', () => {
          for (const line of reader.end()) take(line, fromStdout);
        });
        // A broken pipe only ends the stream; 'close' of the child still follows.
        stream.on('error', () => {});
      }
      if (opts.input !== undefined && inPipe !== null) {
        // restic may end before it has read all of it (a wrong password): the broken pipe only ends the stream.
        inPipe.on('error', () => {});
        inPipe.end(opts.input, 'utf8');
      }

      const stop = (signalName: NodeJS.Signals): void => {
        try {
          child.kill(signalName);
        } catch {
          // The process is gone already; 'close' follows.
        }
      };
      const onAbort = (): void => {
        if (aborted) return;
        aborted = true;
        // Not started: the start error and 'close' follow, there is nothing to end.
        if (child.pid === undefined) return;
        const limit = limitStruck(signal);
        if (limit !== null) writeLog(this.log, limitLine(command, limit));
        // Outside Windows restic handles SIGTERM, cleans up and exits with 130.
        // On Windows kill() ends the process at once; its lock stays behind
        // as a stale lock that unlock() can remove.
        stop('SIGTERM');
        killTimer = setTimeout(() => {
          stop('SIGKILL');
          killTimer = setTimeout(() => {
            // A process in uninterruptible sleep outlives SIGKILL until its disk access
            // returns. The call ends without it; a late 'close' cannot settle twice.
            writeLog(this.log, `restic ${command}: endet nicht, es wird nicht länger gewartet`);
            givenUp = true;
            resolve({ code: null, signal: 'SIGKILL', aborted, stdout: stdout.join('\n'), detail: tail.join('\n') });
          }, KILL_AFTER_MS);
        }, KILL_AFTER_MS);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      child.on('close', (code, closeSignal) => {
        clearTimeout(killTimer);
        signal?.removeEventListener('abort', onAbort);
        if (startError !== null) {
          // Reported even after an abort: nothing ran, and a missing program
          // must not look like a cancel.
          reject(startFailure(command, startError));
          return;
        }
        resolve({ code, signal: closeSignal, aborted, stdout: stdout.join('\n'), detail: tail.join('\n') });
      });
    });
  }
}

/** What a process that was ended by a signal says in its detail. */
function withSignal(result: RunResult): string {
  return errorKindOf(result) === 'killed' && result.signal !== null
    ? `Beendet durch Signal ${result.signal}${result.detail === '' ? '' : `
${result.detail}`}`
    : result.detail;
}

function startFailure(command: string, err: unknown): ResticError {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  return new ResticError(command, code === 'ENOENT' ? 'not_installed' : 'other', null, message);
}

/** The target and, if it has one, its upload limit: in every call with this access. */
function repoArgs(repo: RepoAccess): string[] {
  return [`--repo=${repo.location}`, ...(repo.limitUploadKib === undefined ? [] : [`--limit-upload=${repo.limitUploadKib}`])];
}

/** restic ended well but printed something the client cannot read. */
function unexpected(command: string, result: RunResult): never {
  throw new ResticError(command, 'other', result.code, result.detail);
}
