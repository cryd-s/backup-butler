import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ConnectTargetState, FolderEntry, GoogleDriveTargetInput, OneDriveTargetInput, TargetKind } from '../api-types.ts';
import { fileCall } from '../fs/bounded.ts';
import { readDirents } from '../fs/dirents.ts';
import { isInside, markedFolder, PathError, placeSkipMarker, realFolderInside, SKIP_MARKER } from '../fs/paths.ts';
import {
  AUTHORIZED_KEYS_MS, CONNECTION_TEST_MS, LIMITS, limitSignal, RCLONE_OBSCURE_MS, SSH_KEYSCAN_MS, TimeLimitError,
  uploadLimitKib, type Limits,
} from '../limits.ts';
import {
  googleAccessRefusedName, isHostKeyMismatch, RcloneError, refusedClientName, type RcloneClient, type RemoteEntry, type Space,
} from '../rclone/client.ts';
import {
  networkEnv, parseConfig, REMOTE, renderConfig, withClientSecret, type RcloneNetwork, type SftpSection,
} from '../rclone/config.ts';
import { formatBytes } from '../notify/format.ts';
import { ResticError, type RepoAccess, type ResticClient } from '../restic/client.ts';
import { DestinationError, notOnDisk, restoreDestination } from '../restore/destination.ts';
import type { RunEvents } from '../runs/events.ts';
import { almostFullOf, reachReasonOf } from '../status/reasons.ts';
import { keyOf } from '../status/view.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets, type TargetSecretFile } from '../secrets/targets.ts';
import { openMemoryDatabase } from '../store/db.ts';
import { readPrivateFile, writePrivateFile } from '../store/private-files.ts';
import {
  AlreadyAddedError, foldName, NameTakenError, TargetStore, type CheckOutcome, type GoogleDriveSettings, type NasSettings,
  type OneDriveSettings, type RemoteSettings, type Target, type TargetSettings,
} from '../store/targets.ts';
import { parseGoogleDrivePath } from './google-drive.ts';
import { handlerOf, isHandledKind, offeredHandler, type AccessChange, type CheckCall, type KindContext } from './kind-handler.ts';
import { forgetRefusal } from './kinds/nas.ts';
import { isPathKind, isSignInKind } from './kinds.ts';
import { s3KeyOk } from './s3-rules.ts';
import { parseOneDrivePath } from './onedrive.ts';
import { generateKeyPair, parseRemoteInput, rcloneOptions, withKey, type RemoteTargetInput } from './remote.ts';
import { changedTokens, chunkerSource, mergedConfig, SOURCE, sourceConfig, withToken } from './two-targets.ts';

// Sets up, takes over, checks and removes targets, and makes a new folder for
// one in the folder picker. A target is set up only
// here, only in an empty folder, and only after every check that can refuse
// the request has passed. A target counts as reachable only when its folder
// holds the target with the stored id. Each of these waits no longer than its
// time limit (limits.ts): a disk that hangs is reported, it holds nothing up.

export type TargetErrorCode =
  | 'invalid_input' | 'path_not_allowed' | 'path_not_found' | 'target_not_empty' | 'target_wrong_password'
  | 'target_not_on_disk' | 'name_taken' | 'already_added' | 'backup_password_required' | 'target_in_use' | 'not_found'
  | 'folder_not_here' | 'folder_in_target' | 'folder_exists'
  | 'remote_unreachable' | 'target_auth_failed' | 'target_host_key_changed' | 'target_not_writable'
  | 'signin_other_account' | 'onedrive_unreachable'
  | 'gdrive_unreachable' | 'gdrive_client_refused' | 'gdrive_folder_twice' | 'gdrive_other_account'
  | 'usb_not_on_disk' | 'nas_unreachable' | 'nas_logon_refused' | 'nas_share_missing' | 'nas_not_writable'
  | 'nas_guest_refused' | 'nas_guest_not_writable'
  | 's3_unreachable' | 's3_key_refused' | 's3_bucket_missing' | 's3_refused'
  /** Etappe 8 (Design 2.3): the new access logs in, but restic does not open the backup with target.repoId there. */
  | 'access_other_target';

/**
 * The field of the request a TargetError names. 'path' of a local folder is answered as 'location' (the request's
 * name); every other field is answered as it is named here. The fields from 'location' on are those of the kinds with
 * a handler (kind-handler.ts).
 */
export type TargetErrorField =
  | 'name' | 'path' | 'host' | 'port' | 'user' | 'password' | 'uploadLimitMbit' | 'kind'
  | 'location' | 'share' | 'provider' | 'endpoint' | 'region' | 'bucket' | 'accessKeyId' | 'secretAccessKey';

/** The message is the code: never a path of a secret file, never a secret. */
export class TargetError extends Error {
  readonly code: TargetErrorCode;
  readonly field?: TargetErrorField;

  constructor(code: TargetErrorCode, field?: TargetErrorField) {
    super(code);
    this.name = 'TargetError';
    this.code = code;
    this.field = field;
  }
}

/**
 * Making a new folder failed in the file system (EACCES, EROFS, ENOSPC,
 * ENAMETOOLONG …). The message is the code: never the path.
 */
export class FolderNotCreatedError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'FolderNotCreatedError';
    this.code = code;
  }
}

export interface TargetHealth {
  reachable: boolean;
  freeBytes: number | null;
  totalBytes: number | null;
  /** Set when the check reached its limit: the limit in ms. The target is then not reachable. */
  timedOutAfterMs?: number;
  /**
   * Warum ein Ziel über das Internet nicht erreichbar ist, soweit es sich sagen lässt. client_refused: only Google Drive,
   * from this check alone, never stored (Spec G11). usb_missing: only a USB-Platte that is not there (the run makes a
   * warning of it, never an error); s3_refused: only S3, the provider refuses the access key (the run's step
   * s3_access_refused).
   */
  problem?: 'host_key_changed' | 'auth_failed' | 'signin_expired' | 'client_refused' | 'usb_missing' | 's3_refused';
  /**
   * Etappe 7, Design 3.4 Schritt 5: the target was reachable and waited for the emergency key (emergency_key_pending);
   * this check added it (restic key add) and cleared the mark. The run writes the step emergency_key_added for it.
   */
  keyAdded?: true;
}

/**
 * Etappe 7, Design 3.3 Schritt A: the folder of the target a connect opens holds no target (it is new or empty).
 * Nothing was made there; the answer is connect_no_backup. The message names no path.
 */
export class ConnectNoBackupError extends Error {
  constructor() {
    super('connect: no backup in this folder');
    this.name = 'ConnectNoBackupError';
  }
}

/**
 * The first target of a connect, as POST /api/targets takes it (Design 3.3 Schritt A), each kind already parsed by the
 * caller with the parser of POST /api/targets; a sign-in is the finished one the caller looked up.
 */
export type StagedRequest =
  | { kind: 'local'; name: string; location: string }
  | { kind: 'remote'; input: RemoteTargetInput }
  | { kind: 'onedrive'; input: Omit<OneDriveTargetInput, 'kind' | 'signInId'>; signedIn: SignedIn }
  | { kind: 'gdrive'; input: Omit<GoogleDriveTargetInput, 'kind' | 'signInId'>; signedIn: GoogleSignedIn }
  | { kind: 'handled'; handled: TargetKind; body: unknown };

/** What a connect needs of a staged target: the target as it would be stored (in memory only) and how restic reaches it. */
export interface StagedTarget { target: Target; access: RepoAccess }

/** In the folder of one connect (secrets/tmp/<connectId>): the secret typed, and a key while one is tried. */
export function stagedPasswordFile(staging: string): string {
  return path.join(staging, 'secret');
}

/**
 * The secrets of a staged service: the backup password is the file `secret` of the connect's folder; the emergency key
 * is never made or read here (a staged set-up adds no key anywhere).
 */
class StagedSecretStore extends SecretStore {
  private readonly staging: string;

  constructor(staging: string) {
    super(staging);
    this.staging = staging;
  }

  override hasBackupPassword(): boolean {
    return true;
  }

  override backupPasswordFile(): string {
    return stagedPasswordFile(this.staging);
  }

  override emergencyKey(): string {
    throw new Error('connect: a staged set-up has no emergency key');
  }

  /** A name only: no staged step passes it to restic (repositoryIn and addLocalNow add no key while staged). */
  override emergencyKeyFile(): string {
    return path.join(this.staging, 'no-key');
  }

  override setBackupPassword(): void {
    throw new Error('connect: a staged set-up stores no backup password');
  }
}

/**
 * rclone for a staged service: every call as the given one, but a folder is never made (ConnectNoBackupError: a folder
 * that is not there holds no backup) and no file is written at a server. The guards of the set-ups stop before both;
 * this holds for a kind whose handler does not know of a connect (a NAS).
 */
function readingOnly(rclone: RcloneClient): RcloneClient {
  return new Proxy(rclone, {
    get(target, property) {
      if (property === 'mkdir') return () => Promise.reject(new ConnectNoBackupError());
      if (property === 'rcat') return () => Promise.reject(new Error('connect: a staged set-up writes nothing at a server'));
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** What a finished sign-in hands over (OneDriveSignIns, task 7a). */
export interface SignedIn { configFile: string; driveId: string; driveType: 'personal' | 'business' }

/** What a finished sign-in at Google hands over (GoogleSignIns, task 8). */
export interface GoogleSignedIn { configFile: string }

/** "Verbindung testen": what the folder at the server holds, and its space; or why not. */
export type ConnectionTest =
  | { ok: true; folder: 'new' | 'empty' | 'target'; freeBytes: number | null; totalBytes: number | null }
  | { ok: false; code: TargetErrorCode };

export interface TargetServiceDeps {
  targets: TargetStore;
  secrets: SecretStore;
  restic: ResticClient;
  dataRoot: string;
  configDir: string;
  /**
   * The type of the file system a folder lies on, as statfs names it. Given,
   * a place in memory or in the container's own layer is refused; left out
   * (the demo, most tests), the file system is not asked.
   */
  fileSystemType?: (dir: string) => Promise<number>;
  /** Without it, LIMITS. */
  limits?: Limits;
  rclone: RcloneClient;
  targetSecrets: TargetSecrets;
  /** The lines for known_hosts (rclone/keyscan.ts); throws when it finds none. */
  scanHostKeys: (host: string, port: number, signal: AbortSignal) => Promise<string>;
  /** Receives the lines the service logs, the name of an error and never its message; without it nothing is logged. */
  log?: (line: string) => void;
  /**
   * Only a test gives it (a stand-in for Google, Spec G20): it goes into the environment of restic for every target over
   * rclone (networkEnv). The running app never sets it.
   */
  network?: RcloneNetwork | null;
  /** Only a test or DEMO_S3_HTTP gives it: an S3 target is reached over http:// (KindContext.s3Http, SD5). */
  s3Http?: boolean;
  /** Where the service says `changed: 'overview'` after each check it wrote (Design 5.2, 15); main.ts sets it. */
  events?: Pick<RunEvents, 'emit'>;
  /** The clock a written check is dated with; without it the clock of the machine. Only a test gives it. */
  now?: () => Date;
}

/**
 * What a check says about reaching the target, as TargetStore.recordCheck notes it (Design 5.2): a refused login, key
 * of S3 or host key at once; an expired sign-in and a missing USB disk are reasons of their own; anything else that
 * did not reach it (also a refused client and the end at the limit) counts as not reachable.
 */
export function checkOutcomeOf(health: TargetHealth): CheckOutcome {
  if (health.reachable) return { kind: 'reachable', freeBytes: health.freeBytes, totalBytes: health.totalBytes };
  switch (health.problem) {
    case 'auth_failed':
      return { kind: 'refused', problem: 'auth' };
    case 's3_refused':
      return { kind: 'refused', problem: 's3' };
    case 'host_key_changed':
      return { kind: 'refused', problem: 'host_key' };
    case 'signin_expired':
    case 'usb_missing':
      return { kind: 'own_reason' };
    default:
      return { kind: 'unreachable' };
  }
}

/** What a check found and when (ms of the service's clock): TargetService.knownHealth. */
export interface KnownHealth { health: TargetHealth; at: number }

/** The problems a check stores (reach_problem) as the check named them. */
const STORED_PROBLEM = { auth: 'auth_failed', host_key: 'host_key_changed', s3: 's3_refused' } as const;

/**
 * Etappe 13 (A1): what the last check found, as the stored row of a target tells it; null for a target never checked.
 * Not reached while the row names a problem or a time since when it is not reached, or an expired sign-in (a refused
 * login has no such time, but is no more reachable for that). The space as stored. Never what is not stored:
 * client_refused, usb_missing, timedOutAfterMs, keyAdded. Always null for a USB-Platte and a NAS or PC: the store never
 * notes that such a target was not reached (recordCheck leaves its row as it is for unreachable and own_reason), so its
 * row cannot say „reached“ either.
 */
function healthOfRow(target: Target): KnownHealth | null {
  if (target.lastCheckAt === null || target.kind === 'usb' || target.kind === 'nas') return null;
  const at = Date.parse(target.lastCheckAt);
  if (Number.isNaN(at)) return null;
  const refused = target.reachProblem === null || target.reachProblem === 'unreachable' ? undefined : STORED_PROBLEM[target.reachProblem];
  const problem = refused ?? (target.signin === 'expired' ? 'signin_expired' : undefined);
  const reachable = target.unreachableSince === null && target.reachProblem === null && target.signin !== 'expired';
  const health: TargetHealth = { reachable, freeBytes: target.freeBytes, totalBytes: target.totalBytes };
  return { health: problem === undefined ? health : { ...health, problem }, at };
}

/**
 * Etappe 13 (A2): everything of a target that GET /api/overview shows and a check can change, at `now`, as one text to
 * compare. The status box: the problem of reaching it and whether a time of not reaching it is set, the reason
 * target_refused or target_unreachable exactly as reachReasonOf gives it (so the count of misses only where the box
 * counts it: from two, half an hour apart), the sign-in, almost_full with and without its stand (11 % and 10 %). The
 * map of the targets: the share in whole percent and the free and whole space in the words of the page (formatBytes,
 * which the page shares), as spaceOf of the page writes them; the almost_full sentence says the same two sizes.
 * lastCheckAt and checkedAt are not shown and count only where a reason reads them.
 */
function overviewShownOf(target: Target, now: Date): string {
  const { freeBytes, totalBytes } = target;
  const space = target.kind !== 's3' && totalBytes !== null && totalBytes > 0 && freeBytes !== null
    ? [Math.round(Math.min(1, Math.max(0, (totalBytes - freeBytes) / totalBytes)) * 100), formatBytes(freeBytes), formatBytes(totalBytes)]
    : null;
  const stood = new Set([keyOf('almost_full', { targetId: target.id })]);
  return JSON.stringify([
    target.reachProblem, target.unreachableSince === null, reachReasonOf(target, now), target.signin,
    almostFullOf(target, null, now) !== null, almostFullOf(target, stood, now) !== null, space,
  ]);
}

const NAME_MAX = 40;
const UNREACHABLE: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null };

/** Etappe 8 (Design 2.2): the kinds whose access „Zugang ändern" changes; every other kind is invalid_input at `kind`. */
const ACCESS_KINDS: ReadonlySet<TargetKind> = new Set<TargetKind>(['storagebox', 'sftp', 'nas', 's3']);

/** What „Zugang ändern" takes over once the proof holds: the files of secrets/targets/<id>, the settings (null: as they are). */
interface AccessTakeOver {
  files: { name: TargetSecretFile; content: string }[];
  settings: TargetSettings | null;
  keyFallback: boolean;
}

/** The type of the file system `dir` lies on, as statfs names it. */
export async function fileSystemTypeOf(dir: string): Promise<number> {
  return (await fsp.statfs(dir)).type;
}

/** The longest name of a new folder, in characters. */
const FOLDER_NAME_MAX = 100;

/** The longest name a Linux file system takes, in UTF-8 bytes (NAME_MAX). */
const FOLDER_NAME_BYTES_MAX = 255;

/**
 * Only for a folder the app made itself, for a target: no one else may enter
 * it. Given to mkdir alone: a umask can only take bits away, and 0700 keeps
 * them under any usual one.
 */
const FOLDER_MODE = 0o700;

/**
 * The name of a new folder in NFC, or null when it may not be one: 1 to 100
 * characters and at most 255 bytes in UTF-8, no `/`, `\` or control character, no white space at either
 * end, well formed, not `.` or `..` and not hidden (the folder picker does
 * not show a folder whose name begins with a dot).
 */
function folderName(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.isWellFormed()) return null;
  const name = raw.normalize('NFC');
  const length = [...name].length;
  if (length < 1 || length > FOLDER_NAME_MAX || Buffer.byteLength(name, 'utf8') > FOLDER_NAME_BYTES_MAX) return null;
  if (name.startsWith('.') || name.trim() !== name || /[/\\\p{Cc}]/u.test(name)) return null;
  return name;
}

function notCreated(err: unknown): unknown {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? new FolderNotCreatedError(code) : err;
}

type FolderContent = 'empty' | 'target' | 'other';

/** A folder that holds nothing but the marker is empty; one with a file `config` and a folder `keys` holds a target. */
async function folderContent(dir: string): Promise<FolderContent> {
  const entries = (await readDirents(dir)).filter((e) => e.name !== SKIP_MARKER);
  if (entries.length === 0) return 'empty';
  const has = (name: string, kind: (e: Dirent) => boolean): boolean => entries.some((e) => e.name === name && kind(e));
  return has('config', (e) => e.isFile()) && has('keys', (e) => e.isDirectory()) ? 'target' : 'other';
}

/** One folder lies in the other, or they are the same. */
function overlaps(a: string, b: string): boolean {
  return isInside(a, b) || isInside(b, a);
}

/**
 * Settles with the call `start` begins, or rejects with `signal.reason` as soon as `signal` aborts before; if it is
 * aborted already, nothing begins. What the call delivers after that is dropped, and no listener stays on `signal`.
 */
function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let running: Promise<T>;
  try {
    running = start();
  } catch (err) {
    return Promise.reject(err);
  }
  return new Promise<T>((resolve, reject) => {
    const giveUp = (): void => reject(signal.reason);
    signal.addEventListener('abort', giveUp, { once: true });
    running.then(
      (value) => {
        signal.removeEventListener('abort', giveUp);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', giveUp);
        reject(err);
      },
    );
  });
}

/**
 * A token rclone renewed in a merged file, back into the config file of its target (withToken), every other line as
 * the file holds it at this moment; but only while that file still holds the token it held when the call started
 * (`known`). A file whose token changed meanwhile (a new sign-in, a check or another call renewed it) or that is gone
 * is left alone: an older token never replaces a newer one. A write that fails is left as well: the token is renewed
 * again at the next call.
 */
function writeTokenBack(file: string, known: string, token: string): void {
  try {
    const current = readPrivateFile(file);
    if (current === null) return;
    if (parseConfig(current)[REMOTE]?.token !== parseConfig(known)[REMOTE]?.token) return;
    writePrivateFile(file, withToken(current, token));
  } catch {
    // The file keeps the token it had.
  }
}

/** Where the app puts its key at a server, relative to the login folder of the account. */
const SSH_DIR = '.ssh';
const AUTHORIZED_KEYS = `${SSH_DIR}/authorized_keys`;

/**
 * rclone's text when the server ends the connection during the SSH handshake, before any login (rclone 1.76.0 in CI,
 * 30.11.2026: "couldn't connect SSH: ssh: handshake failed: EOF"; recent OpenSSH servers do it for a while after failed
 * logins from the same address). Read only for an RcloneError of kind `other`, for this one case: a failed login or
 * another host key have kinds of their own.
 */
const HANDSHAKE_FAILED = 'handshake failed';

/** The folder at the server: missing, empty but for the marker, holding a target, or holding something else. */
function remoteFolder(entries: RemoteEntry[] | null): 'new' | 'empty' | 'target' | 'other' {
  if (entries === null) return 'new';
  const rest = entries.filter((e) => e.name !== SKIP_MARKER);
  if (rest.length === 0) return 'empty';
  const has = (name: string, isDir: boolean): boolean => rest.some((e) => e.name === name && e.isDir === isDir);
  return has('config', false) && has('keys', true) ? 'target' : 'other';
}

/** The answer of a set-up to an error of rclone; null when it is none of them. Judged by rclone's kind. */
function remoteCode(err: unknown): TargetErrorCode | null {
  if (!(err instanceof RcloneError)) return null;
  switch (err.kind) {
    case 'auth_failed':
      return 'target_auth_failed';
    case 'host_key_changed':
      return 'target_host_key_changed';
    case 'timed_out':
      return 'remote_unreachable';
    case 'other':
      return err.detail.includes(HANDSHAKE_FAILED) ? 'remote_unreachable' : null;
    default:
      return null;
  }
}

/**
 * The error as it leaves a set-up over the internet: an error of rclone or restic without the text the program
 * printed, which can quote a config file, an address or a user name (it is never stored, answered or logged).
 */
function withoutDetail(err: unknown): unknown {
  let clean: RcloneError | ResticError;
  if (err instanceof RcloneError) clean = new RcloneError('', err.kind, err.exitCode, '', err.limitMs);
  else if (err instanceof ResticError) clean = new ResticError('', err.kind, err.exitCode, '', err.limitMs);
  else return err;
  // The message names the command and the kind only.
  clean.message = err.message;
  return clean;
}

/** An error of rclone during a set-up: its answer, else the error without its text. */
function remoteFailure(err: unknown): unknown {
  const code = remoteCode(err);
  return code === null ? withoutDetail(err) : new TargetError(code);
}

/** ssh-keyscan found no key, ran out of time or could not reach the server: not reachable. */
function keyscanFailure(err: unknown): unknown {
  if (err instanceof RcloneError && (err.kind === 'not_found' || err.kind === 'timed_out' || err.kind === 'other')) {
    return new TargetError('remote_unreachable');
  }
  return withoutDetail(err);
}

/** Why a check of a target over the internet failed, as far as rclone's kind or restic's text tell. */
function problemOf(err: unknown): TargetHealth['problem'] {
  const detail = err instanceof ResticError || err instanceof RcloneError ? err.detail : '';
  if ((err instanceof RcloneError && err.kind === 'host_key_changed') || isHostKeyMismatch(detail)) return 'host_key_changed';
  if ((err instanceof RcloneError && err.kind === 'auth_failed') || detail.includes('unable to authenticate')) return 'auth_failed';
  return undefined;
}

/** The settings of a target over SFTP, as stored; TypeError when they are not. */
function remoteSettingsOf(target: Target): RemoteSettings {
  const s = target.settings as Partial<RemoteSettings>;
  if (
    typeof s.host !== 'string' || typeof s.port !== 'number' || typeof s.user !== 'string' || typeof s.path !== 'string' ||
    (s.auth !== 'key' && s.auth !== 'password')
  ) {
    throw new TypeError(`The settings of target ${target.id} are not those of SFTP`);
  }
  return { host: s.host, port: s.port, user: s.user, path: s.path, auth: s.auth };
}

/** The settings of a OneDrive target, as stored; TypeError when they are not. */
function oneDriveSettingsOf(target: Target): OneDriveSettings {
  const s = target.settings as Partial<OneDriveSettings>;
  if (typeof s.path !== 'string' || typeof s.driveId !== 'string' || (s.driveType !== 'personal' && s.driveType !== 'business')) {
    throw new TypeError(`The settings of target ${target.id} are not those of OneDrive`);
  }
  return { path: s.path, driveId: s.driveId, driveType: s.driveType };
}

/** The settings of a Google Drive target, as stored; TypeError when they are not. */
function googleDriveSettingsOf(target: Target): GoogleDriveSettings {
  const s = target.settings as Partial<GoogleDriveSettings>;
  if (typeof s.path !== 'string' || s.path === '') throw new TypeError(`The settings of target ${target.id} are not those of Google Drive`);
  return { path: s.path };
}

/** A duration as a line of the log says it: seconds with one decimal, with a comma. */
function inSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
}

/**
 * An error of rclone while a OneDrive target is set up or tested (Spec E19): never an answer of the Storage Box, whose
 * sentences speak of a server. A limit that struck stays a limit (the answer timed_out); a missing rclone says nothing
 * about OneDrive and goes on as it is; every other kind is onedrive_unreachable. Never rclone's text.
 * not_installed is not onedrive_unreachable: a missing program says nothing about OneDrive, and the sentence about the
 * internet connection would be untrue; the route answers it as a general error, as for the Storage Box.
 */
function oneDriveFailure(err: unknown): unknown {
  if (!(err instanceof RcloneError) || err.kind === 'timed_out' || err.kind === 'not_installed') return withoutDetail(err);
  return new TargetError('onedrive_unreachable');
}

/**
 * An error of rclone while a Google Drive target is set up, tested or signed in anew (Spec G22): never an answer of the
 * Storage Box or of OneDrive. A limit that struck stays a limit, a missing rclone goes on as it is, both without
 * rclone's text. Google refusing the app's client or its API (googleAccessRefusedName, judged by the client):
 * gdrive_client_refused, whose sentence names the Google Drive API (F9), never "not reachable"; every other kind
 * gdrive_unreachable. Anything that is no error of rclone (a TargetError above all) goes on as withoutDetail leaves it.
 */
function googleDriveFailure(err: unknown): unknown {
  if (!(err instanceof RcloneError) || err.kind === 'timed_out' || err.kind === 'not_installed') return withoutDetail(err);
  if (googleAccessRefusedName(err.detail) !== null) return new TargetError('gdrive_client_refused');
  return new TargetError('gdrive_unreachable');
}

/** How many folders of exactly the name `folder` a listing of the root holds; files and other names do not count. */
function foldersNamed(entries: RemoteEntry[] | null, folder: string): number {
  return (entries ?? []).filter((entry) => entry.isDir && entry.name === folder).length;
}

/** Microsoft or Google refused the sign-in, as rclone/client.ts judged rclone's text (isSignInRefused): one refusal. */
function isRefusedSignIn(err: unknown): boolean {
  return err instanceof RcloneError && err.kind === 'signin_expired';
}

/** The section without the password. */
function withoutPass(section: SftpSection): SftpSection {
  const { obscuredPass: _dropped, ...rest } = section;
  return rest;
}

export class TargetService {
  private readonly targets: TargetStore;
  private readonly secrets: SecretStore;
  private readonly restic: ResticClient;
  private readonly dataRoot: string;
  private readonly configDir: string;
  private readonly fileSystemType: ((dir: string) => Promise<number>) | undefined;
  private readonly limits: Limits;
  private readonly rclone: RcloneClient;
  private readonly targetSecrets: TargetSecrets;
  private readonly scanHostKeys: TargetServiceDeps['scanHostKeys'];
  private readonly log: ((line: string) => void) | undefined;
  private readonly network: RcloneNetwork | null;
  /** TargetServiceDeps.s3Http; false in the running app. */
  private readonly s3Http: boolean;
  /** addLocal, addRemote, addOneDrive and addGoogleDrive calls run one after another, so no folder is set up twice. */
  private adding: Promise<unknown> = Promise.resolve();
  /** The checks of checkShared still out, by the target's id. */
  private readonly sharedChecks = new Map<string, Promise<TargetHealth>>();
  /**
   * Etappe 13 (A1): by the target's id, what the last check that answered about the target found, and when; in memory
   * only. Dropped when the target is removed or its access changes otherwise than by a check.
   */
  private readonly lastChecks = new Map<string, KnownHealth>();
  /**
   * By the id of a target with a sign-in: the name of the refusal of rclone by Microsoft (F18), or of the app's client
   * by Google (Spec G11), last logged, so that each change of the name is logged once. Forgotten when rclone reaches the
   * provider again; in memory only.
   */
  private readonly loggedRefusals = new Map<string, string>();
  private readonly events: Pick<RunEvents, 'emit'> | undefined;
  private readonly now: () => Date;
  /** What it was made with: a staged service of a connect is made from it. */
  private readonly deps: TargetServiceDeps;
  /**
   * Etappe 7, Design 3.3: a service of one connect (checkStaged, openStaged), whose secrets lie in the connect's folder
   * and whose targets live in memory. It makes nothing at a target: no folder, no target, no key, no marker, no key
   * at a server; a folder that holds no target is ConnectNoBackupError.
   */
  private readonly staged: boolean;

  constructor(deps: TargetServiceDeps, staged = false) {
    this.deps = deps;
    this.staged = staged;
    this.targets = deps.targets;
    this.log = deps.log;
    this.events = deps.events;
    this.now = deps.now ?? (() => new Date());
    this.secrets = deps.secrets;
    this.restic = deps.restic;
    this.dataRoot = deps.dataRoot;
    this.configDir = deps.configDir;
    this.fileSystemType = deps.fileSystemType;
    this.limits = deps.limits ?? LIMITS;
    this.rclone = deps.rclone;
    this.targetSecrets = deps.targetSecrets;
    this.scanHostKeys = deps.scanHostKeys;
    this.network = deps.network ?? null;
    this.s3Http = deps.s3Http === true;
    this.ctx = this.kindContext();
  }

  /** What this service lends the handlers of usb, nas and s3 (kind-handler.ts). */
  private readonly ctx: KindContext;

  private kindContext(): KindContext {
    return {
      targets: this.targets,
      secrets: this.secrets,
      targetSecrets: this.targetSecrets,
      restic: this.restic,
      rclone: this.rclone,
      limits: this.limits,
      dataRoot: this.dataRoot,
      configDir: this.configDir,
      s3Http: this.s3Http,
      staged: this.staged,
      fileLimit: () => this.fileLimit(),
      notOnDisk: (realDir) => this.isNotOnDisk(realDir),
      untilAborted: (start, signal) => untilAborted(start, signal),
      withoutDetail: (err) => withoutDetail(err),
      log: (line) => {
        try {
          this.log?.(line);
        } catch {
          // A failing log changes no answer.
        }
      },
      addPath: async (name, location, kind) => {
        try {
          return await this.addLocalNow(name, location, kind);
        } catch (err) {
          // The request names the folder `location`, as POST /api/targets with kind local does.
          if (err instanceof TargetError && err.field === 'path') throw new TargetError(err.code, 'location');
          throw err;
        }
      },
      checkPath: (target, limit, call: CheckCall) => this.checkPathWithin(target, limit, call.refuse),
      rcloneAccess: (id, folder, uploadLimitMbit) => this.remoteAccess(id, folder, uploadLimitMbit),
      chunkerSourceNow: () => this.chunkerSourceNow(),
      initFrom: (repo, source, signal) => this.initFrom(repo, source, signal),
      openExisting: (repo, create, kind) => this.openExisting(repo, create, kind),
      opens: (repo, create, kind) => this.opens(repo, create, kind),
      addKey: (repo, keyFile, signal) => this.restic.addKey(repo, keyFile, signal),
      repositoryIn: (repo, folder, kind, keyFile) => this.repositoryIn(repo, folder, kind, keyFile),
    };
  }

  /**
   * POST /api/targets with a kind that has a handler (usb, nas, s3): its handler takes the body (parse), then sets the
   * target up in the turn of the adds (one after another with every other add). A kind that is not offered:
   * TargetError invalid_input at `kind`, as before the handlers. Throws what KindHandler.parse and KindHandler.add throw.
   */
  async addKind(kind: unknown, body: unknown): Promise<Target> {
    const handler = offeredHandler(kind);
    if (handler === null) throw new TargetError('invalid_input', 'kind');
    const input = handler.parse(body);
    const result = this.adding.then(() => handler.add(input, this.ctx));
    this.adding = result.catch(() => undefined);
    return result;
  }

  /**
   * POST /api/targets/test with a kind that has a handler: its handler takes the body, then tests (KindHandler.test).
   * A kind that is not offered or has no test: TargetError invalid_input at `kind`. Not in the turn of the adds: a test
   * makes nothing.
   */
  async testKind(kind: unknown, body: unknown): Promise<ConnectionTest> {
    const handler = offeredHandler(kind);
    if (handler === null || handler.test === undefined) throw new TargetError('invalid_input', 'kind');
    return handler.test(handler.parse(body), this.ctx);
  }

  /** A new limit for one file access of a request. */
  private fileLimit(): AbortSignal {
    return limitSignal(this.limits.fileAccessMs);
  }

  /** „Lokaler Ordner"; `kind` 'usb' only through a handler's ctx.addPath, which has its turn already. */
  addLocal(name: string, location: string, kind: 'local' | 'usb' = 'local'): Promise<Target> {
    const result = this.adding.then(() => this.addLocalNow(name, location, kind));
    this.adding = result.catch(() => undefined);
    return result;
  }

  /**
   * Makes the folder `rawName` in the existing folder `parent` below the data
   * root, for a target, and returns it as the folder picker lists it. Refused
   * with a TargetError, in this order: a name that may not be one
   * (`invalid_input` at the name); a parent that is not an existing folder
   * inside the root, checked as the folder picker checks it; a parent less
   * than two levels below the root (`folder_not_here`); a parent that is
   * marked or lies in a marked folder (`folder_in_target`), both on the given
   * and on the real path; a parent in memory or in the container's layer
   * (`target_not_on_disk`); a name taken already, by a folder or anything else
   * (`folder_exists`). The folder is made with mode 0700; its owner stays as
   * the system makes it. When the file system refuses to make it,
   * FolderNotCreatedError. The checks and mkdir each have the limit of a file
   * access: a TimeLimitError when one of them does not answer in time. mkdir
   * begins only once the checks have answered; one that succeeds after its
   * limit leaves the folder, and a second try is told `folder_exists`.
   */
  async makeFolder(parent: string, rawName: unknown): Promise<FolderEntry> {
    const name = folderName(rawName);
    if (name === null) throw new TargetError('invalid_input', 'name');
    // A work given up on goes on with its own later steps: the checks only read, mkdir is a call of its own.
    // The rule of a parent is the one a restore into another folder keeps (restore/destination.ts).
    let checked: string;
    try {
      checked = await fileCall(
        () => restoreDestination(this.dataRoot, parent, { fileSystemType: this.fileSystemType }), this.fileLimit(),
      );
    } catch (err) {
      if (err instanceof DestinationError && err.code !== 'restore_place_not_allowed') throw new TargetError(err.code);
      throw err;
    }

    const made = path.join(checked, name);
    try {
      // Not recursive: the parent is there, and only this one folder is made.
      // No chmod after it: chmod by path follows a link someone could put in
      // its place meanwhile, and root would then lock up whatever it points to.
      // What stays possible, and is accepted: a link swapped in above the
      // parent between the checks and mkdir (Node has no mkdirat) can at worst
      // lead to an empty folder for root alone in a place the swapper chose.
      await fileCall(() => fsp.mkdir(made, { mode: FOLDER_MODE }), this.fileLimit());
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'EEXIST') throw new TargetError('folder_exists');
      throw notCreated(err);
    }
    return { name, path: made };
  }

  /**
   * Never throws for a known target: anything that goes wrong means not reachable. Ends at the latest at the limit
   * of the check, or when `signal` aborts; then not reachable, and only at the limit with `timedOutAfterMs` (the
   * caller knows its own signal). Once either has struck, the check waits for no call that is still out. Its file
   * accesses are never refused, however many accesses of requests hang. `limit`: 'runCheck' only for the check at
   * the start of a run.
   */
  check(id: string, signal?: AbortSignal, options?: { limit?: 'check' | 'runCheck' }): Promise<TargetHealth> {
    return this.checkNow(id, signal, options?.limit ?? 'check', false);
  }

  /**
   * The check for a request that only shows the target's state: while one started so is still out, every further
   * request for the same target gets the same answer, and nothing new begins. Takes no signal, so no request can
   * end it for the others; it ends at the limit of a check at the latest. Its file accesses are refused while too
   * many hang: then it answers at once as not reachable with `timedOutAfterMs`. A request that acts on the answer
   * (a run, a clean-up, a removal, a new target) calls check, which is never shared.
   */
  checkShared(id: string): Promise<TargetHealth> {
    const out = this.sharedChecks.get(id);
    if (out !== undefined) return out;
    const started = this.checkNow(id, undefined, 'check', true);
    this.sharedChecks.set(id, started);
    // Dropped once it has settled, either way; a later check of the same target, started meanwhile, stays.
    const drop = (): void => {
      if (this.sharedChecks.get(id) === started) this.sharedChecks.delete(id);
    };
    started.then(drop, drop);
    return started;
  }

  /**
   * Etappe 13 (A1): what the last check of the target found and when (the service's clock, in ms), without a check.
   * The newer of the one this service remembers and what the stored row tells (healthOfRow): a run and the take-over
   * of a new access write a check straight into the store, later than what was remembered. At the same time (noteCheck
   * writes both with one `now`) the remembered one, which knows more (usb_missing, client_refused, timedOutAfterMs).
   * null for a target never checked, for one the store does not hold, and for a USB-Platte or a NAS or PC this service
   * has not checked yet (its row tells nothing: healthOfRow).
   */
  knownHealth(id: string): KnownHealth | null {
    const target = this.targets.get(id);
    if (target === null) return null;
    const remembered = this.lastChecks.get(id);
    const row = healthOfRow(target);
    if (row !== null && (remembered === undefined || row.at > remembered.at)) return row;
    return remembered ?? null;
  }

  /** Etappe 13 (A1): a shared check of the target (checkShared) is out. */
  checkingNow(id: string): boolean {
    return this.sharedChecks.has(id);
  }

  private async checkNow(
    id: string, signal: AbortSignal | undefined, call: 'check' | 'runCheck', refuse: boolean,
  ): Promise<TargetHealth> {
    const target = this.targets.get(id);
    if (target === null) throw new TargetError('not_found');
    const limitMs = this.limits.of(call, target.kind);
    const limit = limitSignal(limitMs, signal);
    const started = performance.now();
    let health: TargetHealth;
    try {
      health = await this.checkWithin(target, limit, refuse, call);
    } catch (err) {
      // Only an end at the limit or at the caller's signal comes here, or a file call refused because too many hang;
      // the check is still out, so reading the signals is sound. Whichever aborted first gave `limit` its reason. The
      // caller's own end tells nothing of the target: not noted.
      if (signal?.aborted === true && limit.aborted && limit.reason === signal.reason) return { ...UNREACHABLE };
      health = { ...UNREACHABLE, timedOutAfterMs: limitMs };
      // Refused by the gate of hanging file calls (only with `refuse`): that says nothing of the target either.
      if (refuse && !limit.aborted && err instanceof TimeLimitError) return health;
      this.noteCheck(target, health, signal !== undefined);
      return health;
    }
    // Ended by the caller while the answer came: no answer about the target either.
    if (signal?.aborted !== true) this.noteCheck(target, health, signal !== undefined);
    // Design 3.4 Schritt 5: a key made by a connect goes into a target that was not reachable then, once it is.
    if (health.reachable && target.emergencyKeyPending && !this.staged && signal?.aborted !== true) {
      if (await this.addPendingKey(target, limit)) health = { ...health, keyAdded: true };
    }
    if (health.reachable && performance.now() - started <= limitMs / 2) await this.learnPolynomial(target, limit);
    return health;
  }

  /**
   * The emergency key into a reachable target that waits for it (emergency_key_pending), within the check's `limit`:
   * restic key add unless the key opens the target already; then the mark is cleared. True only when a key was added.
   * Whatever fails leaves the mark for the next check; the log names the error, never restic's text.
   */
  private async addPendingKey(target: Target, limit: AbortSignal): Promise<boolean> {
    try {
      if (limit.aborted || !this.secrets.hasBackupPassword()) return false;
      const keyFile = this.secrets.emergencyKeyFile();
      const repo = this.access(target);
      let added = false;
      if (!(await this.opens({ ...repo, passwordFile: keyFile }, limit, target.kind))) {
        await untilAborted(() => this.restic.addKey(repo, keyFile, limit), limit);
        added = true;
      }
      this.targets.setEmergencyKeyPending(target.id, false);
      return added;
    } catch (err) {
      try {
        this.log?.(`Notfallschlüssel nicht ins Ziel ${target.id} gelegt: ${err instanceof ResticError ? `${err.name} (${err.kind})` : err instanceof Error ? err.name : typeof err}`);
      } catch {
        // A failing log changes no answer.
      }
      return false;
    }
  }

  /**
   * A service of one connect (Design 3.3): the same kinds and steps as this one, with the secrets of the connect's
   * folder `staging` (secrets/tmp/<connectId>: the typed secret as `secret`, the files of each target below
   * `secrets/targets/<id>/`), its targets in a database in memory, no events. The caller closes the database.
   */
  private stagedService(staging: string): { service: TargetService; targets: TargetStore; close(): void } {
    const db = openMemoryDatabase();
    const targets = new TargetStore(db, this.now);
    const service = new TargetService({
      ...this.deps,
      targets,
      secrets: new StagedSecretStore(staging),
      targetSecrets: new TargetSecrets(staging),
      rclone: readingOnly(this.rclone),
      events: undefined,
    }, true);
    return { service, targets, close: () => db.close() };
  }

  /**
   * Design 3.3 Schritt 8: a target of the saved settings, checked with the accesses of the document, which the caller
   * wrote below `<staging>/secrets/targets/<id>/`, and with the typed secret (`<staging>/secret`) for restic alone.
   * Creates nothing and writes nothing at the target (not even the marker); within the limit `check` of its kind or
   * when `signal` aborts. Never throws: anything that goes wrong is 'unreachable'. A target that answers but does not
   * open with the secret is 'wrong_secret'; an expired sign-in 'signin_needed'.
   */
  async checkStaged(target: Target, staging: string, signal?: AbortSignal): Promise<ConnectTargetState> {
    let staged: ReturnType<TargetService['stagedService']> | null = null;
    try {
      staged = this.stagedService(staging);
      const stored = staged.targets.add({
        id: target.id, name: target.name, kind: target.kind, ...(isPathKind(target.kind) ? { location: target.location } : {}),
        repoId: target.repoId, settings: target.settings, chunkerFrom: null, uploadLimitMbit: target.uploadLimitMbit,
      });
      const health = await staged.service.check(stored.id, signal);
      if (health.reachable) return 'reachable';
      if (health.problem === 'signin_expired') return 'signin_needed';
      if (health.timedOutAfterMs !== undefined || signal?.aborted === true) return 'unreachable';
      // Answered quickly but not reachable: a wrong secret is told apart by one more reading of the id.
      const limit = limitSignal(this.limits.of('repositoryId', target.kind), signal);
      try {
        await untilAborted(() => this.restic.repositoryId(staged!.service.access(stored), limit), limit);
      } catch (err) {
        if (err instanceof ResticError && err.kind === 'wrong_password') return 'wrong_secret';
      }
      return 'unreachable';
    } catch {
      return 'unreachable';
    } finally {
      staged?.close();
    }
  }

  /**
   * Design 3.3 Schritt A: the first target of a connect, set up as POST /api/targets sets one up with the same checks
   * and the same errors, but only in the connect's folder `staging` and in memory: nothing is made or written at the
   * target or in this app's store. The folder must hold a target (else ConnectNoBackupError; another content is
   * target_not_empty as always), opened with `<staging>/secret` (else TargetError target_wrong_password). A Storage Box
   * gets no key at the server (its login stays the password typed). Gives the target as it would be stored, with a
   * new id whose files lie below `<staging>/secrets/targets/<id>/`, and how restic reaches it.
   */
  async openStaged(request: StagedRequest, staging: string): Promise<StagedTarget> {
    const staged = this.stagedService(staging);
    try {
      let target: Target;
      switch (request.kind) {
        case 'local':
          target = await staged.service.addLocal(request.name, request.location);
          break;
        case 'remote':
          target = (await staged.service.addRemote(request.input)).target;
          break;
        case 'onedrive':
          target = await staged.service.addOneDrive(request.input, request.signedIn);
          break;
        case 'gdrive':
          target = await staged.service.addGoogleDrive(request.input, request.signedIn);
          break;
        case 'handled':
          target = await staged.service.addKind(request.handled, request.body);
          break;
      }
      return { target, access: staged.service.access(target) };
    } finally {
      staged.close();
    }
  }

  /**
   * Notes the answer of a check: in memory (Etappe 13, A1: knownHealth), and in the store (Design 5.2: reachability and
   * space at one place); then says `changed: 'overview'` (Design 15), but only when the check changed what the overview
   * shows of the target (Etappe 13, A2: overviewShownOf of `before`, the row as the check began, and of the row after
   * it; the check itself may have set the sign-in). Failing to store leaves the answer as it is; the next check notes it
   * again. `inWork`: the check of a work, which brings its signal (a run, deleting states, a clean-up): written, but not
   * told, since the work tells its own end, and a page that reads the target at a change would meet its gate closed.
   */
  private noteCheck(before: Target, health: TargetHealth, inWork: boolean): void {
    const id = before.id;
    const now = this.now();
    this.lastChecks.set(id, { health, at: now.getTime() });
    try {
      this.targets.recordCheck(id, checkOutcomeOf(health), now.toISOString());
    } catch (err) {
      this.log?.(`Das Ergebnis der Verbindungsprüfung wurde nicht gespeichert: ${err instanceof Error ? err.name : 'Fehler'}`);
      return;
    }
    if (inWork) return;
    try {
      const after = this.targets.get(id);
      // Removed meanwhile: its removal told the pages.
      if (after === null || overviewShownOf(after, now) === overviewShownOf(before, now)) return;
      this.events?.emit({ type: 'changed', what: 'overview' });
    } catch {
      // Only the overview is told later.
    }
  }

  /** Etappe 13 (A1): forgets what the last check of the target found; the next knownHealth reads the store. */
  private forgetCheck(id: string): void {
    this.lastChecks.delete(id);
  }

  /**
   * CP4: the chunker polynomial of a target that the check just reached, read once (an existing target's polynomial
   * never changes) and within the same limit: `cat config`, stored only when its id is the target's. Whatever fails
   * here changes neither the answer of the check nor the store; the next check tries again. checkNow calls it only
   * while at least half of the check's limit is left (measured with performance.now()), so that a slow target does not
   * make every check wait for the whole limit. The cost: a target whose check always needs more than half its limit
   * never tells its polynomial, and „Passt zu …“ stays unknown for it.
   */
  private async learnPolynomial(target: Target, limit: AbortSignal): Promise<void> {
    try {
      if (limit.aborted || this.targets.chunkerPolynomial(target.id) !== null) return;
      const config = await untilAborted(() => this.restic.repositoryConfig(this.access(target), limit), limit);
      if (config.id !== target.repoId || config.chunkerPolynomial === null) return;
      this.targets.setChunkerPolynomial(target.id, config.chunkerPolynomial);
    } catch {
      // Unknown until the next check.
    }
  }

  /**
   * Forgets the target while no folder ticks it: its pairs and its place in the default lists, then its row, then the
   * secrets of the target (the row first: a failure to delete the files must not leave a target without them). That
   * failing does not fail the removal; it is logged by the name of its error, and the next start removes the folder of
   * a target the store no longer holds. The data in the target's folder stays as it is. A shared check still out ends
   * at its limit, unshared.
   */
  remove(id: string): void {
    if (this.targets.get(id) === null) throw new TargetError('not_found');
    if (this.targets.isTicked(id)) throw new TargetError('target_in_use');
    this.targets.remove(id);
    this.sharedChecks.delete(id);
    this.loggedRefusals.delete(id);
    this.forgetCheck(id);
    try {
      this.targetSecrets.remove(id);
    } catch (err) {
      try {
        this.log?.(`Die Zugangsdaten eines entfernten Ziels ließen sich nicht löschen: ${err instanceof Error ? err.name : typeof err}`);
      } catch {
        // Nothing is left to tell.
      }
    }
  }

  /**
   * How restic reaches the target. usb, nas, s3: as their handler says (kind-handler.ts). local: the path. storagebox,
   * sftp, onedrive, gdrive: over rclone, only by options and the environment (RCLONE_CONFIG of the target,
   * RCLONE_CACHE_DIR, and the network of a test), with the upload limit when the target has one. Settings that do not
   * fit the kind: TypeError.
   */
  access(target: Target): RepoAccess {
    if (isHandledKind(target.kind)) return handlerOf(target.kind).access(target, this.ctx);
    if (isPathKind(target.kind)) return { location: target.location, passwordFile: this.secrets.backupPasswordFile() };
    if (target.kind === 'storagebox' || target.kind === 'sftp') {
      return this.remoteAccess(target.id, remoteSettingsOf(target).path, target.uploadLimitMbit);
    }
    if (target.kind === 'onedrive') return this.remoteAccess(target.id, oneDriveSettingsOf(target).path, target.uploadLimitMbit);
    if (target.kind === 'gdrive') return this.remoteAccess(target.id, googleDriveSettingsOf(target).path, target.uploadLimitMbit);
    throw new TypeError(`No access for a target of kind ${target.kind}`);
  }

  /** ssh-key.pub without its line break; null without a key. */
  publicKey(id: string): string | null {
    const target = this.targets.get(id);
    if (target === null) throw new TargetError('not_found');
    if (isPathKind(target.kind)) return null;
    return this.targetSecrets.read(id, 'ssh-key.pub')?.trim() ?? null;
  }

  /**
   * The lines of the target's known_hosts (public host keys, no secret), without empty lines and comments, read as one
   * file access of a request (fileCall, limits.fileAccessMs). A target on a path and an unknown id: none. A target over
   * the internet must have the file: a read that hits the limit, a file that is missing or cannot be read rejects (the
   * caller must not answer a file with host keys missing).
   */
  async knownHostLines(id: string): Promise<string[]> {
    const target = this.targets.get(id);
    if (target === null || isPathKind(target.kind)) return [];
    const file = this.targetSecrets.file(id, 'known_hosts');
    const text = await fileCall(() => fsp.readFile(file, 'utf8'), this.fileLimit());
    return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
  }

  private rcloneCacheDir(): string {
    return path.join(this.configDir, 'cache', 'rclone');
  }

  /** The environment of restic over rclone with the config file `configFile`: without a test's network as it always was. */
  private rcloneEnvFor(configFile: string): Record<string, string> {
    return { RCLONE_CONFIG: configFile, RCLONE_CACHE_DIR: this.rcloneCacheDir(), ...networkEnv(this.network) };
  }

  private remoteAccess(id: string, folder: string, uploadLimitMbit: number | null): RepoAccess {
    const repo: RepoAccess = {
      location: `rclone:${REMOTE}:${folder}`,
      passwordFile: this.secrets.backupPasswordFile(),
      env: this.rcloneEnvFor(this.targetSecrets.file(id, 'rclone.conf')),
      options: rcloneOptions(this.rclone.programPath()),
    };
    return uploadLimitMbit === null ? repo : { ...repo, limitUploadKib: uploadLimitKib(uploadLimitMbit) };
  }

  /**
   * "Verbindung testen", all of it within CONNECTION_TEST_MS: the host key, the login with the password, the folder and
   * the space. The files lie in a folder of their own under secrets/tmp, removed at the end whatever happened. Stops
   * at the first answer of the server that refuses the login: no second login with that password. An input that does
   * not fit: TargetError invalid_input. An error that is none of the answers (rclone missing, say) is thrown on,
   * without rclone's text.
   */
  async testConnection(raw: RemoteTargetInput): Promise<ConnectionTest> {
    const input = parseRemoteInput(raw);
    const limit = limitSignal(CONNECTION_TEST_MS);
    const dir = this.targetSecrets.tmpDir(randomUUID());
    try {
      const put = (name: TargetSecretFile, content: string): string => {
        const file = path.join(dir, name);
        writePrivateFile(file, content);
        return file;
      };
      const { conf } = await this.connect(input, put, limit);
      let entries: RemoteEntry[] | null;
      try {
        entries = await this.rclone.lsjson(conf, input.path, limit);
      } catch (err) {
        throw remoteFailure(err);
      }
      const folder = remoteFolder(entries);
      if (folder === 'other') return { ok: false, code: 'target_not_empty' };
      try {
        const space = await this.rclone.about(conf, limit);
        return { ok: true, folder, freeBytes: space.freeBytes, totalBytes: space.totalBytes };
      } catch {
        return { ok: true, folder, freeBytes: null, totalBytes: null };
      }
    } catch (err) {
      if (err instanceof TargetError) return { ok: false, code: err.code };
      throw err;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * The host keys and the password of the account into known_hosts and a config file, both written by `put`, which
   * gives back where it wrote. ssh-keyscan that finds nothing or no server: TargetError remote_unreachable.
   */
  private async connect(
    input: RemoteTargetInput, put: (name: TargetSecretFile, content: string) => string, limit?: AbortSignal,
  ): Promise<{ conf: string; section: SftpSection }> {
    let scanned: string;
    try {
      scanned = await this.scanHostKeys(input.host, input.port, limitSignal(SSH_KEYSCAN_MS, limit));
    } catch (err) {
      throw keyscanFailure(err);
    }
    const knownHostsFile = put('known_hosts', scanned);
    let obscuredPass: string;
    try {
      obscuredPass = await this.rclone.obscure(input.password, limitSignal(RCLONE_OBSCURE_MS, limit));
    } catch (err) {
      throw withoutDetail(err);
    }
    const section: SftpSection = { type: 'sftp', host: input.host, port: input.port, user: input.user, knownHostsFile, obscuredPass };
    return { conf: put('rclone.conf', renderConfig({ [REMOTE]: section })), section };
  }

  addRemote(input: RemoteTargetInput): Promise<{ target: Target; keyFallback: boolean }> {
    const result = this.adding.then(() => this.addRemoteNow(input));
    this.adding = result.catch(() => undefined);
    return result;
  }

  /**
   * Spec 2.5, 2.6, 2.15. Everything that can refuse the request without the server first; then the host key, the
   * password, the folder, the key (with the password as fall-back), the restic part, and the target in the database
   * last. Whatever fails before that removes the secrets of the target; nothing is stored. A key already appended to
   * authorized_keys stays there.
   */
  private async addRemoteNow(raw: RemoteTargetInput): Promise<{ target: Target; keyFallback: boolean }> {
    if (!this.secrets.hasBackupPassword()) throw new TargetError('backup_password_required');
    const input = parseRemoteInput(raw);
    if (this.targets.list().some((t) => foldName(t.name) === foldName(input.name))) throw new TargetError('name_taken');
    // The key file before the server is asked: a missing or damaged one must not leave a half-made target.
    const keyFile = this.secrets.emergencyKeyFile();
    const id = randomUUID();
    try {
      return await this.setUpRemote(id, input, keyFile);
    } catch (err) {
      try {
        this.targetSecrets.remove(id);
      } catch {
        // The error of the set-up counts; secrets/targets holds only folders of targets, none is read by name alone.
      }
      throw err;
    }
  }

  private async setUpRemote(id: string, input: RemoteTargetInput, keyFile: string): Promise<{ target: Target; keyFallback: boolean }> {
    const put = (name: TargetSecretFile, content: string): string => {
      this.targetSecrets.write(id, name, content);
      return this.targetSecrets.file(id, name);
    };
    const { conf, section } = await this.connect(input, put);

    // The first login with the password. Refused: nothing more is tried with it.
    const look = limitSignal(this.limits.of('check', input.kind));
    let entries: RemoteEntry[] | null;
    try {
      entries = await this.rclone.lsjson(conf, input.path, look);
    } catch (err) {
      throw remoteFailure(err);
    }
    const folder = remoteFolder(entries);
    if (folder === 'other') throw new TargetError('target_not_empty');
    if (this.staged && folder !== 'target') throw new ConnectNoBackupError();
    if (folder === 'new') {
      try {
        await this.rclone.mkdir(conf, input.path, look);
      } catch (err) {
        const code = remoteCode(err);
        if (code !== null) throw new TargetError(code);
        // The server took the login and refused the folder.
        if (err instanceof RcloneError && err.kind === 'other') throw new TargetError('target_not_writable');
        throw withoutDetail(err);
      }
    }

    let auth = input.auth;
    // A connect deposits no key at the server: its login stays the password typed (Design 3.4 Schritt 8).
    if (this.staged) auth = 'password';
    else if (auth === 'key' && !(await this.depositKey(id, input, conf, section))) auth = 'password';
    const keyFallback = input.auth === 'key' && auth === 'password';

    const settings: RemoteSettings = { host: input.host, port: input.port, user: input.user, path: input.path, auth };
    const repo = this.remoteAccess(id, input.path, input.uploadLimitMbit);
    let made: { repoId: string; chunkerFrom: string | null };
    try {
      made = await this.repositoryIn(repo, folder, input.kind, keyFile);
    } catch (err) {
      throw err instanceof TargetError ? err : withoutDetail(err);
    }

    try {
      const target = this.targets.add({
        id, name: input.name, kind: input.kind, repoId: made.repoId, settings, chunkerFrom: made.chunkerFrom,
        uploadLimitMbit: input.uploadLimitMbit,
      });
      return { target, keyFallback };
    } catch (err) {
      if (err instanceof NameTakenError) throw new TargetError('name_taken');
      if (err instanceof AlreadyAddedError) throw new TargetError('already_added');
      throw err;
    }
  }

  /**
   * The restic part of a set-up over rclone. A folder that holds a target: it is taken over (opened with the backup
   * password, refused when the app has it already), with the emergency key added when that does not open it. Otherwise
   * a new target, with the chunker of the oldest reachable one, and the emergency key. Its own limit for all of it,
   * after the checks of the other targets, which have limits of their own.
   */
  private async repositoryIn(
    repo: RepoAccess, folder: 'new' | 'empty' | 'target', kind: TargetKind, keyFile: string,
  ): Promise<{ repoId: string; chunkerFrom: string | null }> {
    if (this.staged) {
      // A connect (Design 3.3): the target is only opened with the typed secret; no target and no key is made.
      if (folder !== 'target') throw new ConnectNoBackupError();
      return { repoId: await this.openExisting(repo, limitSignal(this.limits.of('createTarget', kind)), kind), chunkerFrom: null };
    }
    if (folder === 'target') {
      const create = limitSignal(this.limits.of('createTarget', kind));
      const repoId = await this.openExisting(repo, create, kind);
      if (this.targets.list().some((t) => t.repoId === repoId)) throw new TargetError('already_added');
      if (!(await this.opens({ ...repo, passwordFile: keyFile }, create, kind))) await this.restic.addKey(repo, keyFile, create);
      return { repoId, chunkerFrom: null };
    }
    const source = await this.chunkerSourceNow();
    const create = limitSignal(this.limits.of('createTarget', kind));
    const repoId = await this.initFrom(repo, source, create);
    await this.restic.addKey(repo, keyFile, create);
    return { repoId, chunkerFrom: source?.id ?? null };
  }

  addOneDrive(input: Omit<OneDriveTargetInput, 'kind' | 'signInId'>, signedIn: SignedIn): Promise<Target> {
    const result = this.adding.then(() => this.addOneDriveNow(input, signedIn));
    this.adding = result.catch(() => undefined);
    return result;
  }

  /**
   * Like addRemoteNow: the backup password, the folder, the name and the key file before anything is called. The folder
   * passes the rule again (parseOneDrivePath), which keeps every write inside one folder of the owner's whole OneDrive;
   * an empty one is refused here, because only a caller that skipped parseOneDriveInput (which fills in the default) can
   * give it, and it would be the root of the drive. Only the cleaned folder is used after that. Whatever fails after
   * that removes the target's folder; nothing is stored. The sign-in's file stays: the caller drops the sign-in.
   */
  private async addOneDriveNow(raw: Omit<OneDriveTargetInput, 'kind' | 'signInId'>, signedIn: SignedIn): Promise<Target> {
    if (!this.secrets.hasBackupPassword()) throw new TargetError('backup_password_required');
    if (typeof raw.path !== 'string' || raw.path === '') throw new TargetError('invalid_input', 'path');
    const input = { ...raw, path: parseOneDrivePath(raw.path) };
    if (this.targets.list().some((t) => foldName(t.name) === foldName(input.name))) throw new TargetError('name_taken');
    const keyFile = this.secrets.emergencyKeyFile();
    const id = randomUUID();
    try {
      return await this.setUpOneDrive(id, input, signedIn, keyFile);
    } catch (err) {
      try {
        this.targetSecrets.remove(id);
      } catch {
        // The error of the set-up counts; secrets/targets holds only folders of targets, none is read by name alone.
      }
      throw err;
    }
  }

  /**
   * The sign-in's file becomes the target's file: the one write of it here. From then on every call goes with the
   * target's file, and only rclone writes it (a renewed access, Spec E8). Then the folder at OneDrive (new: made; empty;
   * a target: taken over; anything else: target_not_empty), restic, and the target in the database last, with
   * settings { path, driveId, driveType } and the sign-in 'ok'. rclone's errors answer as OneDrive (Spec E19).
   */
  private async setUpOneDrive(
    id: string, input: Omit<OneDriveTargetInput, 'kind' | 'signInId'>, signedIn: SignedIn, keyFile: string,
  ): Promise<Target> {
    const signInFile = readPrivateFile(signedIn.configFile);
    if (signInFile === null) throw new Error('The sign-in has no config file');
    this.targetSecrets.write(id, 'rclone.conf', signInFile);
    const conf = this.targetSecrets.file(id, 'rclone.conf');

    const look = limitSignal(this.limits.of('check', 'onedrive'));
    let entries: RemoteEntry[] | null;
    try {
      entries = await this.rclone.lsjson(conf, input.path, look);
    } catch (err) {
      throw oneDriveFailure(err);
    }
    const folder = remoteFolder(entries);
    if (folder === 'other') throw new TargetError('target_not_empty');
    if (this.staged && folder !== 'target') throw new ConnectNoBackupError();
    if (folder === 'new') {
      try {
        await this.rclone.mkdir(conf, input.path, look);
      } catch (err) {
        throw oneDriveFailure(err);
      }
    }

    const repo = this.remoteAccess(id, input.path, input.uploadLimitMbit);
    let made: { repoId: string; chunkerFrom: string | null };
    try {
      made = await this.repositoryIn(repo, folder, 'onedrive', keyFile);
    } catch (err) {
      throw err instanceof TargetError ? err : withoutDetail(err);
    }

    const settings: OneDriveSettings = { path: input.path, driveId: signedIn.driveId, driveType: signedIn.driveType };
    try {
      return this.targets.add({
        id, name: input.name, kind: 'onedrive', repoId: made.repoId, settings, chunkerFrom: made.chunkerFrom,
        uploadLimitMbit: input.uploadLimitMbit, signin: 'ok',
      });
    } catch (err) {
      if (err instanceof NameTakenError) throw new TargetError('name_taken');
      if (err instanceof AlreadyAddedError) throw new TargetError('already_added');
      throw err;
    }
  }

  /**
   * "Verbindung testen" in the form of a OneDrive target, all of it within CONNECTION_TEST_MS: the folder (lsjson), then
   * the space (about), with the sign-in's own file (rclone may renew the access in it). Nothing is made, nothing stored.
   * A folder that may not be one: TargetError invalid_input at the path, thrown before rclone is asked. An error of
   * rclone answers onedrive_unreachable, never an answer of the Storage Box (Spec E19); a limit that struck, or a missing
   * rclone, is thrown on as it is, without rclone's text. Only the space failing: the folder, without space.
   */
  async testOneDrive(signedIn: SignedIn, rawPath: unknown): Promise<ConnectionTest> {
    const folderPath = parseOneDrivePath(rawPath);
    const limit = limitSignal(CONNECTION_TEST_MS);
    let entries: RemoteEntry[] | null;
    try {
      entries = await this.rclone.lsjson(signedIn.configFile, folderPath, limit);
    } catch (err) {
      const failure = oneDriveFailure(err);
      if (failure instanceof TargetError) return { ok: false, code: failure.code };
      throw failure;
    }
    const folder = remoteFolder(entries);
    if (folder === 'other') return { ok: false, code: 'target_not_empty' };
    try {
      const space = await this.rclone.about(signedIn.configFile, limit);
      return { ok: true, folder, freeBytes: space.freeBytes, totalBytes: space.totalBytes };
    } catch {
      return { ok: true, folder, freeBytes: null, totalBytes: null };
    }
  }

  /**
   * "Neu anmelden" (Spec E12) for a OneDrive target. The drive of the sign-in must be the stored one, else
   * TargetError('signin_other_account') and nothing is written. Then only the line token of the target's file is
   * replaced by the sign-in's (withToken), every other line as the file holds it at this moment; a file that is missing
   * (an rclone ended between its two renames, F19) is written anew from the sign-in's token and the stored drive, never
   * from an old copy. Then the sign-in counts as 'ok' and the target is checked at once: only two refusals in that
   * check set it expired again.
   */
  async reSignIn(id: string, signedIn: SignedIn): Promise<TargetHealth> {
    const target = this.targets.get(id);
    if (target === null) throw new TargetError('not_found');
    if (target.kind !== 'onedrive') throw new TargetError('invalid_input', 'kind');
    const settings = oneDriveSettingsOf(target);
    if (signedIn.driveId !== settings.driveId) throw new TargetError('signin_other_account');

    const signInFile = readPrivateFile(signedIn.configFile);
    const token = signInFile === null ? undefined : parseConfig(signInFile)[REMOTE]?.token;
    // The message names no file and nothing of the access.
    if (token === undefined || token === '') throw new Error('The sign-in has no access');
    const current = this.targetSecrets.read(id, 'rclone.conf');
    this.targetSecrets.write(id, 'rclone.conf', current === null
      ? renderConfig({ [REMOTE]: { type: 'onedrive', token, driveId: settings.driveId, driveType: settings.driveType } })
      : withToken(current, token));
    this.forgetCheck(id);
    // Nobody has refused the new access yet: a check after it that cannot reach Microsoft leaves no stale 'expired';
    // two refusals in that check set it back.
    try {
      this.targets.setSignin(id, 'ok');
    } catch {
      // The check after it stores it again when it reaches Microsoft.
    }
    return this.check(id);
  }

  addGoogleDrive(input: Omit<GoogleDriveTargetInput, 'kind' | 'signInId'>, signedIn: GoogleSignedIn): Promise<Target> {
    const result = this.adding.then(() => this.addGoogleDriveNow(input, signedIn));
    this.adding = result.catch(() => undefined);
    return result;
  }

  /**
   * Like addOneDriveNow: the backup password, the folder, the name and the key file before anything is called. The folder
   * passes the rule again (parseGoogleDrivePath: one level in "Meine Ablage"), which keeps every write inside one folder
   * of the owner's Drive; an empty one is refused here (it would be the root). Whatever fails after that removes the
   * target's folder; nothing is stored. The sign-in's file stays: the caller drops the sign-in.
   */
  private async addGoogleDriveNow(raw: Omit<GoogleDriveTargetInput, 'kind' | 'signInId'>, signedIn: GoogleSignedIn): Promise<Target> {
    if (!this.secrets.hasBackupPassword()) throw new TargetError('backup_password_required');
    if (typeof raw.path !== 'string' || raw.path === '') throw new TargetError('invalid_input', 'path');
    const input = { ...raw, path: parseGoogleDrivePath(raw.path) };
    if (this.targets.list().some((t) => foldName(t.name) === foldName(input.name))) throw new TargetError('name_taken');
    const keyFile = this.secrets.emergencyKeyFile();
    const id = randomUUID();
    try {
      return await this.setUpGoogleDrive(id, input, signedIn, keyFile);
    } catch (err) {
      try {
        this.targetSecrets.remove(id);
      } catch {
        // The error of the set-up counts; secrets/targets holds only folders of targets, none is read by name alone.
      }
      throw err;
    }
  }

  /**
   * Spec G7, G9. The sign-in's file becomes the target's file: the one write of it here. From then on every call goes
   * with the target's file, and only rclone writes it (a renewed access, Spec G8). Then the folder, found by its name in
   * the root (googleFolder: twice → gdrive_folder_twice; none: made; empty; a target: taken over; anything else:
   * target_not_empty), restic, and the target in the database last, with settings { path } and the sign-in 'ok'.
   * rclone's errors answer as Google Drive (googleDriveFailure).
   */
  private async setUpGoogleDrive(
    id: string, input: Omit<GoogleDriveTargetInput, 'kind' | 'signInId'>, signedIn: GoogleSignedIn, keyFile: string,
  ): Promise<Target> {
    const signInFile = readPrivateFile(signedIn.configFile);
    if (signInFile === null) throw new Error('The sign-in has no config file');
    this.targetSecrets.write(id, 'rclone.conf', signInFile);
    const conf = this.targetSecrets.file(id, 'rclone.conf');

    const look = limitSignal(this.limits.of('check', 'gdrive'));
    let folder: 'new' | 'empty' | 'target' | 'other';
    try {
      folder = await this.googleFolder(conf, input.path, look);
    } catch (err) {
      throw googleDriveFailure(err);
    }
    if (folder === 'other') throw new TargetError('target_not_empty');
    if (this.staged && folder !== 'target') throw new ConnectNoBackupError();
    if (folder === 'new') {
      try {
        // The one folder this set-up makes in the owner's Drive, one level below "Meine Ablage".
        await this.rclone.mkdir(conf, input.path, look);
      } catch (err) {
        throw googleDriveFailure(err);
      }
    }

    const repo = this.remoteAccess(id, input.path, input.uploadLimitMbit);
    let made: { repoId: string; chunkerFrom: string | null };
    try {
      made = await this.repositoryIn(repo, folder, 'gdrive', keyFile);
    } catch (err) {
      throw err instanceof TargetError ? err : withoutDetail(err);
    }

    const settings: GoogleDriveSettings = { path: input.path };
    try {
      return this.targets.add({
        id, name: input.name, kind: 'gdrive', repoId: made.repoId, settings, chunkerFrom: made.chunkerFrom,
        uploadLimitMbit: input.uploadLimitMbit, signin: 'ok',
      });
    } catch (err) {
      if (err instanceof NameTakenError) throw new TargetError('name_taken');
      if (err instanceof AlreadyAddedError) throw new TargetError('already_added');
      throw err;
    }
  }

  /**
   * Spec G9: the folder `folder` in "Meine Ablage", found by its name. The root first (lsjson without a path); only
   * folders of exactly that name count. Two or more: TargetError gdrive_folder_twice (rclone would take the first Google
   * lists). None: 'new'. One: what it holds, as at OneDrive. Writes nothing; rclone's errors go on as they are.
   */
  private async googleFolder(conf: string, folder: string, limit: AbortSignal): Promise<'new' | 'empty' | 'target' | 'other'> {
    const found = foldersNamed(await this.rclone.lsjson(conf, '', limit), folder);
    if (found > 1) throw new TargetError('gdrive_folder_twice');
    if (found === 0) return 'new';
    return remoteFolder(await this.rclone.lsjson(conf, folder, limit));
  }

  /**
   * "Verbindung testen" in the form of a Google Drive target, all of it within CONNECTION_TEST_MS: the folder (the root,
   * then the folder: googleFolder), then the space (about, with rclone's own retries), with the sign-in's own file
   * (rclone may renew the access in it). Nothing is made, nothing stored. A folder that may not be one: TargetError
   * invalid_input at the path, thrown before rclone is asked. rclone's errors answer as Google Drive
   * (googleDriveFailure); a limit that struck, or a missing rclone, is thrown on without rclone's text. Only the space
   * failing: the folder, without space.
   */
  async testGoogleDrive(signedIn: GoogleSignedIn, rawPath: unknown): Promise<ConnectionTest> {
    const folderPath = parseGoogleDrivePath(rawPath);
    const limit = limitSignal(CONNECTION_TEST_MS);
    let folder: 'new' | 'empty' | 'target' | 'other';
    try {
      folder = await this.googleFolder(signedIn.configFile, folderPath, limit);
    } catch (err) {
      const failure = googleDriveFailure(err);
      if (failure instanceof TargetError) return { ok: false, code: failure.code };
      throw failure;
    }
    if (folder === 'other') return { ok: false, code: 'target_not_empty' };
    try {
      const space = await this.rclone.about(signedIn.configFile, limit);
      return { ok: true, folder, freeBytes: space.freeBytes, totalBytes: space.totalBytes };
    } catch {
      return { ok: true, folder, freeBytes: null, totalBytes: null };
    }
  }

  /**
   * "Neu anmelden" for a Google Drive target (Spec G10). With the sign-in's file the root must hold exactly one folder of
   * the target's name: none (another account, another client, or a folder Google no longer shows) is
   * TargetError('gdrive_other_account'), two gdrive_folder_twice, and nothing is written. Then the sign-in's file is read
   * (after the look: rclone may have renewed its access meanwhile) and only the line token of the target's file is
   * replaced by its token (withToken), every other line as the file holds it at this moment; a missing file is written
   * anew from the sign-in's client and token, never from an old copy. Then the sign-in counts as 'ok' and the target is
   * checked at once: only two refusals in that check set it expired again.
   */
  async reSignInGoogle(id: string, signedIn: GoogleSignedIn): Promise<TargetHealth> {
    const target = this.targets.get(id);
    if (target === null) throw new TargetError('not_found');
    if (target.kind !== 'gdrive') throw new TargetError('invalid_input', 'kind');
    const settings = googleDriveSettingsOf(target);

    let found: number;
    try {
      found = foldersNamed(await this.rclone.lsjson(signedIn.configFile, '', limitSignal(this.limits.of('check', 'gdrive'))), settings.path);
    } catch (err) {
      throw googleDriveFailure(err);
    }
    if (found === 0) throw new TargetError('gdrive_other_account');
    if (found > 1) throw new TargetError('gdrive_folder_twice');

    const signInFile = readPrivateFile(signedIn.configFile);
    const section = signInFile === null ? undefined : parseConfig(signInFile)[REMOTE];
    const token = section?.token;
    // The messages name no file and nothing of the access or the client.
    if (token === undefined || token === '') throw new Error('The sign-in has no access');
    const current = this.targetSecrets.read(id, 'rclone.conf');
    let next: string;
    if (current === null) {
      const clientId = section?.client_id;
      const clientSecret = section?.client_secret;
      if (clientId === undefined || clientId === '' || clientSecret === undefined || clientSecret === '') {
        throw new Error('The sign-in has no client');
      }
      next = renderConfig({ [REMOTE]: { type: 'drive', clientId, clientSecret, token } });
    } else {
      next = withToken(current, token);
    }
    this.targetSecrets.write(id, 'rclone.conf', next);
    this.forgetCheck(id);
    // Nobody has refused the new access yet: a check after it that cannot reach Google leaves no stale 'expired'; two
    // refusals in that check set it back.
    try {
      this.targets.setSignin(id, 'ok');
    } catch {
      // The check after it stores it again when it reaches Google.
    }
    return this.check(id);
  }

  /**
   * Spec G4, G12: in the file of every Google Drive target only the line client_secret (withClientSecret), every other
   * line as the file holds it at this moment, with its own line ending; a missing file stays missing (a new sign-in
   * writes it anew). Every file is read and checked first: when one cannot be read or cannot take the line (TypeError,
   * which never carries the secret), no file is written. That a write succeeds is not checked beforehand, so the call
   * is not all-or-none: when a read or write in the second pass fails, the error ends the call, the files before it in
   * the order of the list hold the new secret, that file and the ones after it the old one (each file whole, never half:
   * writePrivateFile replaces it by rename), and the caller has not written google-client.json yet. The call is safe to
   * repeat: calling it again with the same secret completes it, since a file that holds the new secret already gets the
   * same line again and every other line stays as the file holds it then. A target being set up at that moment is not
   * in the list yet and keeps the secret its sign-in was made with. The caller writes google-client.json after it.
   */
  replaceGoogleClientSecret(clientSecret: string): void {
    const ids = this.targets.list().filter((t) => t.kind === 'gdrive').map((t) => t.id);
    for (const id of ids) {
      const current = this.targetSecrets.read(id, 'rclone.conf');
      if (current !== null) withClientSecret(current, clientSecret);
    }
    // Read again right before each write: rclone may have renewed an access in a file meanwhile.
    for (const id of ids) {
      const current = this.targetSecrets.read(id, 'rclone.conf');
      if (current !== null) this.targetSecrets.write(id, 'rclone.conf', withClientSecret(current, clientSecret));
      this.forgetCheck(id);
    }
  }

  /**
   * F40: client_id from the file of the first gdrive target (order of the list) that has one; null without such a
   * target. A file that is missing, cannot be read or holds no client_id is passed over, so one broken file never keeps
   * the owner from entering his client again; nothing is logged (the file system's error could carry a path).
   */
  googleClientIdOfTargets(): string | null {
    for (const target of this.targets.list()) {
      if (target.kind !== 'gdrive') continue;
      let clientId: string | undefined;
      try {
        const conf = this.targetSecrets.read(target.id, 'rclone.conf');
        clientId = conf === null ? undefined : parseConfig(conf)[REMOTE]?.client_id;
      } catch {
        continue;
      }
      if (clientId !== undefined && clientId !== '') return clientId;
    }
    return null;
  }

  /**
   * Puts a new key of the app into ~/.ssh/authorized_keys of the account and logs in with it alone, all within
   * AUTHORIZED_KEYS_MS; then the config file of the target holds the key and no password. Other keys there are never
   * overwritten: authorized_keys counts as missing only when reading it finds none and a listing of .ssh does not show
   * it either; whatever else happens (reading or listing fails, the listing shows it, writing or the login fails),
   * nothing more is written, the key files go, and the config file holds the password again: false. Except that a server
   * which stops answering or shows another host key (remoteCode: remote_unreachable, target_host_key_changed) ends the
   * whole set-up with that error.
   */
  private async depositKey(id: string, input: RemoteTargetInput, conf: string, section: SftpSection): Promise<boolean> {
    const limit = limitSignal(AUTHORIZED_KEYS_MS);
    const { privatePem, publicLine } = generateKeyPair();
    /** Set once the calls go with the key alone: a refused login before that refused the password. */
    let keyOnly = false;
    try {
      this.targetSecrets.write(id, 'ssh-key', privatePem);
      this.targetSecrets.write(id, 'ssh-key.pub', `${publicLine}\n`);
      await this.rclone.mkdir(conf, SSH_DIR, limit);
      const existing = await this.rclone.cat(conf, AUTHORIZED_KEYS, limit);
      if (existing === null) {
        const listed = await this.rclone.lsjson(conf, SSH_DIR, limit);
        if (listed !== null && listed.some((e) => e.name === 'authorized_keys')) throw new Error('authorized_keys is there but cannot be read');
      }
      await this.rclone.rcat(conf, AUTHORIZED_KEYS, withKey(existing, publicLine), limit);
      // The login with the key alone, in the file the target keeps.
      this.targetSecrets.write(id, 'rclone.conf', renderConfig({
        [REMOTE]: { ...withoutPass(section), keyFile: this.targetSecrets.file(id, 'ssh-key') },
      }));
      keyOnly = true;
      await this.rclone.lsjson(conf, input.path, limit);
      return true;
    } catch (err) {
      for (const name of ['ssh-key', 'ssh-key.pub'] as const) await fsp.rm(this.targetSecrets.file(id, name), { force: true });
      // The password, taken a moment ago, was refused now: no further login with it (the set-up removes the files).
      if (!keyOnly && err instanceof RcloneError && err.kind === 'auth_failed') throw new TargetError('target_auth_failed');
      // The server stopped answering (a connection dropped in the handshake, a call out of time) or shows another host
      // key than the one scanned: the server is the problem, not the key, and a password target would be permanent.
      // The set-up ends as it would have before.
      const code = remoteCode(err);
      if (code === 'remote_unreachable' || code === 'target_host_key_changed') throw new TargetError(code);
      this.targetSecrets.write(id, 'rclone.conf', renderConfig({ [REMOTE]: section }));
      return false;
    }
  }

  /**
   * Etappe 8 (Design 2.3): the request of „Zugang ändern" checked as far as it can be without calling anything, in the
   * order of the route: not_found; invalid_input at `kind` (not the kind of the target, or a kind without it: local,
   * usb, onedrive, gdrive) and at the first field that does not fit, by the rules of the set-up (the user and the
   * password through parseRemoteInput or the handler's parse with the stored settings, the S3 key by s3KeyOk);
   * backup_password_required. Throws TargetError; never anything with a value in it.
   */
  accessChangeOf(id: string, raw: unknown): { target: Target; change: AccessChange } {
    const target = this.targets.get(id);
    if (target === null) throw new TargetError('not_found');
    const body = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    if (!ACCESS_KINDS.has(target.kind) || body.kind !== target.kind) throw new TargetError('invalid_input', 'kind');
    let change: AccessChange;
    if (target.kind === 's3') {
      const { accessKeyId, secretAccessKey } = body;
      // The rules of parseS3Input: as it is, never trimmed.
      if (typeof accessKeyId !== 'string' || !s3KeyOk(accessKeyId, 128)) throw new TargetError('invalid_input', 'accessKeyId');
      if (typeof secretAccessKey !== 'string' || !s3KeyOk(secretAccessKey, 256)) throw new TargetError('invalid_input', 'secretAccessKey');
      change = { accessKeyId, secretAccessKey };
    } else if (target.kind === 'nas') {
      const s = target.settings as Partial<NasSettings>;
      // Etappe 10 (Design 1.5): with guest: true the user and the password of the body are not read (parseNasInput).
      const input = handlerOf('nas').parse({
        kind: 'nas', name: target.name, host: s.host, port: s.port, share: s.share, guest: body.guest, user: body.user,
        password: body.password, path: s.path,
      }) as { guest: boolean; user: string; password: string };
      change = input.guest ? { user: input.user, password: '', guest: true } : { user: input.user, password: input.password };
    } else {
      const s = remoteSettingsOf(target);
      const input = parseRemoteInput({
        kind: target.kind, name: target.name, host: s.host, port: s.port, user: body.user, path: s.path, auth: s.auth,
        password: body.password, uploadLimitMbit: target.uploadLimitMbit,
      });
      change = { user: input.user, password: input.password };
    }
    if (!this.secrets.hasBackupPassword()) throw new TargetError('backup_password_required');
    return { target, change };
  }

  /**
   * Etappe 8, „Zugang ändern" (Design 2.4, 2.5): the caller runs it in the exclusive work of the target (queue.exclusive
   * with its id); `signal` is that work's. The request as accessChangeOf checks it; then, under the limit `createTarget`
   * of the kind for all of it: the new files in a folder of this call under secrets/tmp (0600, known_hosts copied from
   * the target, never scanned), one login with them under the limit `check` (SFTP: the folder; NAS: lookAt; S3:
   * askRclone), the proof under the limit `repositoryId` (restic opens the backup with the backup password and reads
   * target.repoId, else access_other_target), for SFTP with a key 2.5; only then the take-over: the one file that
   * changes (rclone.conf or s3.json) by TargetSecrets.write (atomic), the user and the login in the settings (SFTP,
   * NAS), recordCheck reachable, and at a NAS forgetRefusal. Whatever fails before the take-over leaves every file in
   * secrets/targets/<id> as it was; the folder of the call goes at the end, whatever happened. A target taken over by
   * another server changes its access as well, and nothing is written at its server. Throws TargetError with the codes
   * of Design 2.3, an error of restic or rclone without its text (a limit as timed_out), never a secret.
   */
  async changeAccess(id: string, raw: unknown, signal: AbortSignal): Promise<{ target: Target; keyFallback: boolean; userChanged: boolean }> {
    const { target, change } = this.accessChangeOf(id, raw);
    const whole = limitSignal(this.limits.of('createTarget', target.kind), signal);
    const login = limitSignal(this.limits.of('check', target.kind), whole);
    const dir = this.targetSecrets.tmpDir(randomUUID());
    try {
      let takeOver: AccessTakeOver;
      if (isHandledKind(target.kind)) {
        const handler = handlerOf(target.kind);
        if (handler.stageAccess === undefined) throw new TargetError('invalid_input', 'kind');
        const staged = await handler.stageAccess(target, change, dir, login, this.ctx);
        await this.provesSameTarget(target, staged.access, whole, staged.endAtRetry === true);
        const files = staged.files.map((name) => {
          const content = readPrivateFile(path.join(dir, name));
          if (content === null) throw new Error('A staged file of the new access is missing');
          return { name, content };
        });
        const user = 'user' in change ? change.user : null;
        let settings: NasSettings | null = null;
        if (user !== null) {
          // Etappe 10 (Design 1.5): the old settings without the key guest, the new user, guest: true only for a guest.
          const { guest: _guest, ...kept } = target.settings as NasSettings;
          settings = { ...kept, user, ...('guest' in change && change.guest === true ? { guest: true as const } : {}) };
        }
        takeOver = { files, settings, keyFallback: false };
      } else {
        if (!('user' in change)) throw new TargetError('invalid_input', 'kind');
        takeOver = await this.stageRemoteAccess(target, change, dir, whole, login);
      }

      // Removed while the proof ran (DELETE is not in the exclusive gate): nothing is written, no secrets folder is made
      // again. No await from here to the writes (Prüfung R1 M6).
      if (this.targets.get(target.id) === null) throw new TargetError('not_found');
      // Übernehmen: rclone.conf last (it alone tells restic and rclone how to log in), then the settings.
      const files = [...takeOver.files].sort((a, b) => Number(a.name === 'rclone.conf') - Number(b.name === 'rclone.conf'));
      for (const file of files) this.targetSecrets.write(target.id, file.name, file.content);
      if (takeOver.settings !== null) this.targets.setSettings(target.id, takeOver.settings);
      this.forgetCheck(target.id);
      try {
        this.targets.recordCheck(target.id, { kind: 'reachable', freeBytes: null, totalBytes: null }, this.now().toISOString());
      } catch (err) {
        this.log?.(`Das Ergebnis der Verbindungsprüfung wurde nicht gespeichert: ${err instanceof Error ? err.name : 'Fehler'}`);
      }
      if (target.kind === 'nas') forgetRefusal(target.id);
      this.loggedRefusals.delete(target.id);
      const before = (target.settings as { user?: unknown }).user;
      const after = 'user' in change ? change.user : before;
      // Etappe 10 (Design 1.5): a switch between a login and none changes the emergency file too.
      const guestBefore = (target.settings as { guest?: unknown }).guest === true;
      const guestAfter = 'user' in change ? change.guest === true : guestBefore;
      return {
        target: this.targets.get(target.id) ?? target, keyFallback: takeOver.keyFallback,
        userChanged: before !== after || guestBefore !== guestAfter,
      };
    } finally {
      // Whatever happened: the new secrets of this call do not stay. clearTargetTmp removes a folder a hard stop left.
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Design 2.4 Schritt 4: restic opens the target at its place with the new access and the backup password and reads
   * the id the app knows. Another id, a wrong password or no repository: access_other_target. A limit, a cancel or a
   * missing restic is thrown on without its text. Any other refusal of restic (also the end at the first retry of S3)
   * is a passing fault after a login that worked: the kind's „nicht erreichbar" (Prüfung R1 M1).
   */
  private async provesSameTarget(target: Target, access: RepoAccess, whole: AbortSignal, endAtRetry: boolean): Promise<void> {
    const limit = limitSignal(this.limits.of('repositoryId', target.kind), whole);
    let repoId: string;
    try {
      repoId = await (endAtRetry
        ? this.restic.repositoryId(access, limit, { endAtRetry: () => true })
        : this.restic.repositoryId(access, limit));
    } catch (err) {
      if (err instanceof ResticError && (err.kind === 'wrong_password' || err.kind === 'repo_missing')) {
        throw new TargetError('access_other_target');
      }
      if (err instanceof ResticError && err.kind !== 'timed_out' && err.kind !== 'cancelled' && err.kind !== 'not_installed') {
        throw new TargetError(target.kind === 'nas' ? 'nas_unreachable' : target.kind === 's3' ? 's3_unreachable' : 'remote_unreachable');
      }
      throw withoutDetail(err);
    }
    if (repoId !== target.repoId) throw new TargetError('access_other_target');
  }

  /**
   * Design 2.4 and 2.5 for a Storage Box or an SFTP server: known_hosts of the target copied into `dir`, the new user and
   * the password (obscured) into `dir`/rclone.conf, one login with it (the folder must hold a target, else
   * access_other_target), the proof. Then, only with the login by key: the target's own key with the new user; refused,
   * the existing public key goes into .ssh/authorized_keys with the password (only appended when it is missing, never
   * overwritten; not at a target taken over by another server) and the key is tried alone once more; failing that, the
   * login by password (keyFallback). Gives the rclone.conf to take over, naming the target's own files.
   */
  private async stageRemoteAccess(
    target: Target, change: { user: string; password: string }, dir: string, whole: AbortSignal, login: AbortSignal,
  ): Promise<AccessTakeOver> {
    const s = remoteSettingsOf(target);
    const knownHosts = this.targetSecrets.read(target.id, 'known_hosts');
    // The message names no file.
    if (knownHosts === null) throw new Error('The target has no known host keys');
    const stagedHosts = path.join(dir, 'known_hosts');
    writePrivateFile(stagedHosts, knownHosts);
    let obscuredPass: string;
    try {
      obscuredPass = await this.rclone.obscure(change.password, limitSignal(RCLONE_OBSCURE_MS, whole));
    } catch (err) {
      throw withoutDetail(err);
    }
    const staged: SftpSection = { type: 'sftp', host: s.host, port: s.port, user: change.user, knownHostsFile: stagedHosts, obscuredPass };
    const conf = path.join(dir, 'rclone.conf');
    writePrivateFile(conf, renderConfig({ [REMOTE]: staged }));

    // The one login with the new access. Refused: nothing more is tried with it.
    let entries: RemoteEntry[] | null;
    try {
      entries = await this.rclone.lsjson(conf, s.path, login);
    } catch (err) {
      // No ssh-keyscan before this login (known_hosts is copied): what it would have screened, a server that refuses
      // the connection or a name that does not resolve, is not reachable here (Prüfung R1 I1).
      const failure = remoteFailure(err);
      throw failure instanceof RcloneError && failure.kind === 'other' ? new TargetError('remote_unreachable') : failure;
    }
    if (remoteFolder(entries) !== 'target') throw new TargetError('access_other_target');
    await this.provesSameTarget(target, {
      location: `rclone:${REMOTE}:${s.path}`, passwordFile: this.secrets.backupPasswordFile(), env: this.rcloneEnvFor(conf),
      options: rcloneOptions(this.rclone.programPath()),
    }, whole, false);

    const final: SftpSection = { ...staged, knownHostsFile: this.targetSecrets.file(target.id, 'known_hosts') };
    const byPassword = (keyFallback: boolean): AccessTakeOver => ({
      files: [{ name: 'rclone.conf', content: renderConfig({ [REMOTE]: final }) }],
      settings: { ...s, user: change.user, auth: 'password' }, keyFallback,
    });
    if (s.auth !== 'key') return byPassword(false);
    const keyFile = this.targetSecrets.file(target.id, 'ssh-key');
    const publicLine = this.targetSecrets.read(target.id, 'ssh-key.pub')?.trim() ?? '';
    // A target whose key files are gone keeps no login by key.
    if (publicLine === '' || this.targetSecrets.read(target.id, 'ssh-key') === null) return byPassword(true);
    const keyConf = path.join(dir, 'rclone-schluessel.conf');
    writePrivateFile(keyConf, renderConfig({ [REMOTE]: { ...withoutPass(staged), keyFile } }));
    const byKey: AccessTakeOver = {
      files: [{ name: 'rclone.conf', content: renderConfig({ [REMOTE]: { ...withoutPass(final), keyFile } }) }],
      settings: { ...s, user: change.user, auth: 'key' }, keyFallback: false,
    };
    const limit = limitSignal(AUTHORIZED_KEYS_MS, whole);
    try {
      await this.rclone.lsjson(keyConf, s.path, limit);
      return byKey;
    } catch (err) {
      const code = remoteCode(err);
      if (code === 'remote_unreachable' || code === 'target_host_key_changed') throw new TargetError(code);
    }
    // Another server took the target over: nothing is written at its server.
    if (target.takenOverAt !== null) return byPassword(true);
    return (await this.depositExistingKey(conf, keyConf, publicLine, s.path, limit)) ? byKey : byPassword(true);
  }

  /**
   * Design 2.5: the existing public key into ~/.ssh/authorized_keys of the account, with the password of `conf`, by the
   * rules of depositKey (authorized_keys counts as missing only when reading finds none and a listing of .ssh does not
   * show it; other keys are never overwritten; a line that is there already is not written again), then one login with
   * the key alone (`keyConf`). Whatever fails: false, nothing more written; except a server that stops answering or
   * shows another host key, and a refused password, which end the change with their code.
   */
  private async depositExistingKey(conf: string, keyConf: string, publicLine: string, folder: string, limit: AbortSignal): Promise<boolean> {
    let keyOnly = false;
    try {
      await this.rclone.mkdir(conf, SSH_DIR, limit);
      const existing = await this.rclone.cat(conf, AUTHORIZED_KEYS, limit);
      if (existing === null) {
        const listed = await this.rclone.lsjson(conf, SSH_DIR, limit);
        if (listed !== null && listed.some((e) => e.name === 'authorized_keys')) throw new Error('authorized_keys is there but cannot be read');
      }
      const next = withKey(existing, publicLine);
      if (next !== (existing ?? '')) await this.rclone.rcat(conf, AUTHORIZED_KEYS, next, limit);
      keyOnly = true;
      await this.rclone.lsjson(keyConf, folder, limit);
      return true;
    } catch (err) {
      if (!keyOnly && err instanceof RcloneError && err.kind === 'auth_failed') throw new TargetError('target_auth_failed');
      const code = remoteCode(err);
      if (code === 'remote_unreachable' || code === 'target_host_key_changed') throw new TargetError(code);
      return false;
    }
  }

  /** The oldest reachable target for the chunker of a new one (two-targets.ts), each asked with check. */
  private chunkerSourceNow(): Promise<Target | null> {
    return chunkerSource(this.targets.list(), async (t) => (await this.check(t.id)).reachable);
  }

  /**
   * init of `repo`, with the chunker of `source` when there is one (Spec 2.6), through the same core as withTwoTargets:
   * a source or a new target on a path gets one call with both accesses; both over rclone, the merged file.
   */
  private async initFrom(repo: RepoAccess, source: Target | null, signal: AbortSignal): Promise<string> {
    if (source === null) return this.restic.init(repo, signal, {});
    return this.withTwoAccesses(source, this.access(source), repo, (dest, from) => this.restic.init(dest, signal, { chunkerFrom: from }));
  }

  /**
   * Ruft `call` so, dass restic Quelle und Ziel in einem Aufruf erreicht (Vorschlag 2.6, CD10). Ist die Quelle ein
   * S3-Ziel und geht das Ziel ebenfalls über AWS_* (zwei S3-Ziele, SD3): die Quelle über rclones s3, das Ziel unverändert
   * (siehe withS3Source). Sonst: Ist eines von beiden nicht über rclone (keine RCLONE_CONFIG in seinem Zugang: Pfad, S3):
   * call(access(dest), access(source)) unverändert. Beide über rclone: eine zusammengeführte Datei
   * secrets/tmp/<uuid>/rclone.conf mit [quelle] (aus der Datei der Quelle) und [ziel] (aus der des Ziels); beide Zugänge
   * nennen sie (RCLONE_CONFIG, RCLONE_CACHE_DIR, Netz eines Tests), die Quelle liegt an rclone:quelle:<Ordner>, das Ziel an
   * rclone:ziel:<Ordner>. Danach, was auch geschah: ein erneuertes token aus [quelle] in die Datei der Quelle, aus [ziel]
   * in die des Ziels (withToken), dann der Ordner weg. Wirft, was call wirft. Nur wenn beide über rclone gehen: TypeError,
   * wenn eines keine Datei hat oder nicht an [ziel] liegt (vor jedem Schreiben); ist eines ein Pfad oder S3, läuft call
   * wie oben unverändert, ohne diese Prüfung.
   */
  async withTwoTargets<T>(source: Target, dest: Target, call: (dest: RepoAccess, source: RepoAccess) => Promise<T>): Promise<T> {
    return this.withTwoAccesses(source, this.access(source), this.access(dest), call);
  }

  /**
   * The core of withTwoTargets and initFrom: `sourceTarget` is the target read (null: none known), `from` its access, `repo`
   * the access of the target restic writes to. The file of a target is the RCLONE_CONFIG of its access. Everything that
   * can refuse (no file, not at [ziel], a file without [ziel] or with a line break in a value, an S3 source whose key
   * file does not fit) is checked before anything is written.
   */
  private async withTwoAccesses<T>(
    sourceTarget: Target | null, from: RepoAccess, repo: RepoAccess, call: (dest: RepoAccess, source: RepoAccess) => Promise<T>,
  ): Promise<T> {
    // Two S3 targets: restic reads the keys of both from the same variables (SD3).
    if (sourceTarget !== null && sourceTarget.kind === 's3' && repo.env?.AWS_ACCESS_KEY_ID !== undefined) {
      return this.withS3Source(sourceTarget, repo, call);
    }
    const sourceFile = from.env?.RCLONE_CONFIG;
    const targetFile = repo.env?.RCLONE_CONFIG;
    // One of them does not reach restic over rclone (a path, S3): one call with both accesses as they are.
    if (sourceFile === undefined || targetFile === undefined) return call(repo, from);

    // In the merged file the source is [quelle]: its folder as its own access names it at [ziel].
    const atTarget = `rclone:${REMOTE}:`;
    if (!from.location.startsWith(atTarget) || !repo.location.startsWith(atTarget)) {
      throw new TypeError('A target over rclone is not at [ziel]');
    }
    const sourceFolder = from.location.slice(atTarget.length);
    const source = readPrivateFile(sourceFile);
    const target = readPrivateFile(targetFile);
    if (source === null || target === null) throw new TypeError('A target over rclone has no config file');
    const known = { source, target };
    const content = mergedConfig(known.source, known.target);

    const dir = this.targetSecrets.tmpDir(randomUUID());
    const merged = path.join(dir, 'rclone.conf');
    try {
      writePrivateFile(merged, content);
      const env = this.rcloneEnvFor(merged);
      return await call({ ...repo, env }, { ...from, location: `rclone:${SOURCE}:${sourceFolder}`, env });
    } finally {
      try {
        const now = readPrivateFile(merged);
        const tokens = now === null ? {} : changedTokens(now, known);
        // Each file on its own: a source that cannot be written keeps no renewed token of the target from its file.
        if (tokens.source !== undefined) writeTokenBack(sourceFile, known.source, tokens.source);
        if (tokens.target !== undefined) writeTokenBack(targetFile, known.target, tokens.target);
      } catch {
        // The merged file goes all the same; a token not written back is renewed again at the next call.
      } finally {
        // What the removal throws never takes the place of what call returned or threw; clearTargetTmp removes a
        // folder left here at the next start.
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  /**
   * SD3: the S3 target `source` read over rclone's s3, the destination `repo` as it is (AWS_* with its own key, its
   * options, its limit). The section [quelle] of the handler (rcloneSource, from the source's s3.json and settings) goes
   * into a file of this call, secrets/tmp/<uuid>/rclone.conf (folder 0700, file 0600), and the source is
   * rclone:quelle:<bucket>/<path> with that file, the backup password and rclone's options. Afterwards, whatever happened,
   * the folder is gone (clearTargetTmp removes one left by a hard stop); nothing is written back. A key file that is
   * missing or does not fit: TypeError (naming no value) before anything is written.
   */
  private async withS3Source<T>(source: Target, repo: RepoAccess, call: (dest: RepoAccess, source: RepoAccess) => Promise<T>): Promise<T> {
    const { section, folder } = handlerOf('s3').rcloneSource!(source, this.ctx);
    const content = sourceConfig(section);
    const dir = this.targetSecrets.tmpDir(randomUUID());
    try {
      const file = path.join(dir, 'rclone.conf');
      writePrivateFile(file, content);
      const from: RepoAccess = {
        location: `rclone:${SOURCE}:${folder}`,
        passwordFile: this.secrets.backupPasswordFile(),
        env: this.rcloneEnvFor(file),
        options: rcloneOptions(this.rclone.programPath()),
      };
      return await call(repo, from);
    } finally {
      // As above: the removal never takes the place of what call returned or threw.
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Everything that can refuse the request is checked before the folder is
   * touched. A setup that stopped half way (target there, emergency key or
   * entry missing) is a target made with the backup password: the next call
   * takes it over and completes it. Each file access has the limit of one
   * (TimeLimitError), the restic part one limit for all of it (ResticError
   * `timed_out`); when one strikes, nothing is stored.
   */
  private async addLocalNow(rawName: string, location: string, kind: 'local' | 'usb'): Promise<Target> {
    if (!this.secrets.hasBackupPassword()) throw new TargetError('backup_password_required');
    if (typeof rawName !== 'string') throw new TargetError('invalid_input', 'name');
    const name = rawName.trim();
    if (name.length < 1 || name.length > NAME_MAX) throw new TargetError('invalid_input', 'name');
    if (typeof location !== 'string') throw new TargetError('invalid_input', 'path');
    const began = performance.now();
    const place = await fileCall(() => this.allowedPlace(location), this.fileLimit());

    const stored = this.targets.list();
    if (stored.some((t) => foldName(t.name) === foldName(name))) throw new TargetError('name_taken');
    if (stored.some((t) => t.location === place)) throw new TargetError('already_added');

    // Both secret files before the folder is touched: a damaged key file must not leave a half-made target.
    const repo: RepoAccess = { location: place, passwordFile: this.secrets.backupPasswordFile() };
    const keyFile = this.secrets.emergencyKeyFile();

    const content = await fileCall(() => folderContent(place), this.fileLimit());
    if (this.staged) {
      // A connect (Design 3.3): only a folder that holds a target, opened with the typed secret; nothing is written.
      if (content === 'other') throw new TargetError('target_not_empty');
      if (content === 'empty') throw new ConnectNoBackupError();
      const repoId = await this.openExisting(repo, limitSignal(this.limits.of('createTarget', kind)), kind);
      return this.targets.add({ name, kind, location: place, repoId, chunkerFrom: null });
    }
    if (content === 'other') throw new TargetError('target_not_empty');
    // From here the person at the form waits for the disk and for restic. How long each step took goes to the log in
    // one line, also when a step fails: on a slow server it says where the time went. Only numbers and fixed words,
    // never the place or the name.
    const steps: string[] = [`Ordner prüfen ${inSeconds(performance.now() - began)}`];
    const step = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
      const from = performance.now();
      try {
        return await run();
      } finally {
        steps.push(`${label} ${inSeconds(performance.now() - from)}`);
      }
    };
    let made = false;
    try {
      // A new target splits files as the oldest reachable one does (Spec 2.6); the checks have limits of their own.
      const source = content === 'empty' ? await step('Vorlage', () => this.chunkerSourceNow()) : null;
      // One limit for the whole restic part: init, the key and every reading of the id. A limit that strikes leaves
      // nothing stored; what restic made by then stays in the folder for the next try to take over or refuse.
      const create = limitSignal(this.limits.of('createTarget', kind));
      let repoId: string;
      let chunkerFrom: string | null = null;
      if (content === 'empty') {
        try {
          repoId = await step('einrichten', () => this.initFrom(repo, source, create));
        } catch (err) {
          // With a source over rclone restic's text can quote its config, its address or its user.
          throw source !== null && !isPathKind(source.kind) ? withoutDetail(err) : err;
        }
        chunkerFrom = source?.id ?? null;
        await step('Notfallschlüssel', () => this.restic.addKey(repo, keyFile, create));
      } else {
        repoId = await step('öffnen', () => this.openExisting(repo, create, kind));
        if (this.targets.list().some((t) => t.repoId === repoId)) throw new TargetError('already_added');
        await step('Notfallschlüssel', async () => {
          if (!(await this.opens({ location: place, passwordFile: keyFile }, create, kind))) {
            await this.restic.addKey(repo, keyFile, create);
          }
        });
      }

      const target = await step('Abschluss', async () => {
        await fileCall(() => placeSkipMarker(place), this.fileLimit());
        let added: Target;
        try {
          added = this.targets.add({ name, kind, location: place, repoId, chunkerFrom });
        } catch (err) {
          if (err instanceof NameTakenError) throw new TargetError('name_taken');
          if (err instanceof AlreadyAddedError) throw new TargetError('already_added');
          throw err;
        }
        // A USB-Platte is checked through its handler (whether the disk is plugged in), not here.
        if (kind !== 'local') return added;
        await this.noteSetUp(added);
        // The row as it stands now, with what was noted.
        return this.targets.get(added.id) ?? added;
      });
      made = true;
      return target;
    } finally {
      this.log?.(
        `Ziel anlegen (${kind === 'usb' ? 'USB' : 'lokal'}): ${made ? 'fertig' : 'abgebrochen'} nach ` +
        `${inSeconds(performance.now() - began)} (${steps.join(', ')})`,
      );
    }
  }

  /**
   * A target on a path that was just set up counts as checked: restic opened it with this very access moments ago
   * (init and the key, or the readings of a take-over), and each further opening hashes a password for about a
   * second, which the person at the form waits for. Only the space is read here, unknown when the disk does not tell
   * it in time; what a check learns besides (the chunker's polynomial) comes with the next check.
   */
  private async noteSetUp(target: Target): Promise<void> {
    let health: TargetHealth = { reachable: true, freeBytes: null, totalBytes: null };
    try {
      const s = await fileCall(() => fsp.statfs(target.location), this.fileLimit());
      health = { reachable: true, freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
    } catch {
      // The target stands all the same; the next check asks for the space again.
    }
    this.noteCheck(target, health, false);
  }

  /** The cleaned place, if a target may live there. Checked on the given and on the real path. */
  private async allowedPlace(location: string): Promise<string> {
    let place: string;
    try {
      place = await realFolderInside(this.dataRoot, location);
    } catch (err) {
      if (err instanceof PathError) throw new TargetError(err.code);
      throw err;
    }
    const realPlace = await fsp.realpath(place);
    const realRoot = await fsp.realpath(this.dataRoot);
    const configDir = path.resolve(this.configDir);
    // A data folder that does not exist yet has no real path; its given path is compared all the same.
    const realConfigDir = await fsp.realpath(configDir).catch(() => configDir);
    if (overlaps(configDir, place) || overlaps(realConfigDir, realPlace)) throw new TargetError('path_not_allowed');
    // A marker above the place: by another way, the place lies in the data folder of the app or in a target.
    if (
      (await markedFolder(this.dataRoot, path.dirname(place))) !== null ||
      (await markedFolder(realRoot, path.dirname(realPlace))) !== null
    ) {
      throw new TargetError('path_not_allowed');
    }
    if (await this.isNotOnDisk(realPlace)) throw new TargetError('target_not_on_disk');
    return place;
  }

  /** Only a file system that says it is memory or the container's layer counts; one that cannot be asked does not. */
  private isNotOnDisk(realPlace: string): Promise<boolean> {
    return notOnDisk(this.fileSystemType, realPlace);
  }

  /** The limit of one reading of the id while a target is taken over, inside the limit of the whole set-up. */
  private idLimit(create: AbortSignal, kind: TargetKind): AbortSignal {
    return limitSignal(this.limits.of('repositoryId', kind), create);
  }

  /** The id of the target in the folder, opened with the backup password. */
  private async openExisting(repo: RepoAccess, create: AbortSignal, kind: TargetKind): Promise<string> {
    try {
      return await this.restic.repositoryId(repo, this.idLimit(create, kind));
    } catch (err) {
      if (!(err instanceof ResticError)) throw err;
      if (err.kind === 'wrong_password') throw new TargetError('target_wrong_password');
      // Says nothing about the folder: the program could not be started, or the disk did not answer in time.
      if (err.kind === 'not_installed' || err.kind === 'timed_out') throw err;
      // The folder holds something that looks like a target but cannot be used.
      throw new TargetError('target_not_empty');
    }
  }

  /** Whether `repo.passwordFile` opens the target already; only a wrong password means no. */
  private async opens(repo: RepoAccess, create: AbortSignal, kind: TargetKind): Promise<boolean> {
    try {
      await this.restic.repositoryId(repo, this.idLimit(create, kind));
      return true;
    } catch (err) {
      if (err instanceof ResticError && err.kind === 'wrong_password') return false;
      throw err;
    }
  }

  /**
   * The steps of check, all under the one `limit`. Without `refuse` no file call is refused, however many file
   * accesses of requests hang: a hung share in the folder picker must not stop the check of a healthy target. With
   * it a file call is refused while too many hang, and the check ends at once. Throws only when the check is to end
   * at once: `limit` aborted, or a file call ended with a TimeLimitError all the same. Anything else that goes wrong
   * means not reachable. `call`: the limit the check runs under ('runCheck' at the start of a run or a restore).
   */
  private async checkWithin(target: Target, limit: AbortSignal, refuse: boolean, call: 'check' | 'runCheck'): Promise<TargetHealth> {
    if (isHandledKind(target.kind)) {
      try {
        return await handlerOf(target.kind).check(target, limit, { name: call, refuse }, this.ctx);
      } catch (err) {
        // Only the end of the check comes through; whatever else a handler throws means not reachable.
        if (limit.aborted || err instanceof TimeLimitError) throw err;
        return { ...UNREACHABLE };
      }
    }
    if (!isPathKind(target.kind)) return this.checkRemoteWithin(target, limit, call);
    return this.checkPathWithin(target, limit, refuse);
  }

  /** The check of a target on a path (local, and a USB-Platte through ctx.checkPath): see checkWithin. */
  private async checkPathWithin(target: Target, limit: AbortSignal, refuse: boolean): Promise<TargetHealth> {
    const ends = (err: unknown): boolean => limit.aborted || err instanceof TimeLimitError;
    const step = <T>(work: () => Promise<T>): Promise<T> => fileCall(work, limit, { refuse });

    // The folder is there and holds the target with the stored id. Until then nothing is written to it.
    try {
      if (!(await step(() => fsp.stat(target.location))).isDirectory()) return { ...UNREACHABLE };
      // restic ends its process at the limit, but that can take a while: the check does not wait for it.
      const repoId = await untilAborted(() => this.restic.repositoryId(this.access(target), limit), limit);
      if (repoId !== target.repoId) return { ...UNREACHABLE };
    } catch (err) {
      if (ends(err)) throw err;
      return { ...UNREACHABLE };
    }

    // One write of its own, begun only once the folder is known to hold the target: if it lands after the limit,
    // it lands there. A connect writes nothing at a target (Design 3.4 Schritt 8).
    try {
      if (!this.staged) await step(() => placeSkipMarker(target.location));
    } catch (err) {
      if (ends(err)) throw err;
      // The target is there all the same; the next check tries again.
    }

    try {
      const s = await step(() => fsp.statfs(target.location));
      return { reachable: true, freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
    } catch (err) {
      if (ends(err)) throw err;
      return { reachable: true, freeBytes: null, totalBytes: null };
    }
  }

  /**
   * check for a target over the internet, under the same `limit`: the target with the stored id at its place, then
   * its space from rclone (only that failing: reachable, space null), which checkNow stores. Nothing is written at the
   * target, no marker. Not reachable with `problem` when rclone's kind or restic's text tell a changed host key or a
   * refused login. Throws only when `limit` aborted.
   */
  private async checkRemoteWithin(target: Target, limit: AbortSignal, call: 'check' | 'runCheck'): Promise<TargetHealth> {
    if (isSignInKind(target.kind)) return this.checkSignInWithin(target, limit, call);
    try {
      const repoId = await untilAborted(() => this.restic.repositoryId(this.access(target), limit), limit);
      if (repoId !== target.repoId) return { ...UNREACHABLE };
    } catch (err) {
      if (limit.aborted) throw err;
      const problem = problemOf(err);
      return problem === undefined ? { ...UNREACHABLE } : { ...UNREACHABLE, problem };
    }
    try {
      const space = await untilAborted(() => this.rclone.about(this.targetSecrets.file(target.id, 'rclone.conf'), limit), limit);
      // Stored with the answer, by checkNow (recordCheck).
      return { reachable: true, freeBytes: space.freeBytes, totalBytes: space.totalBytes };
    } catch (err) {
      if (limit.aborted) throw err;
      return { reachable: true, freeBytes: null, totalBytes: null };
    }
  }

  /**
   * check for a target with a sign-in (isSignInKind: OneDrive, Google Drive), under the same `limit` (Spec E9, G13):
   * rclone first (about, with the target's file), then restic. An about that the provider's sign-in refuses is asked once
   * more, with a new rclone; refused again, the sign-in is expired (stored) and restic is not asked. An about that fails
   * in any other way ends the check as not reachable, with nothing after it: at Google a refused client or a switched-off
   * API (googleAccessRefusedName) is `client_refused`, not stored, and logged by its name, once per change; at Microsoft
   * a refused client is logged by its name, once per change, as it always was. An about that answers: its space goes
   * with the answer (checkNow stores it), the sign-in is 'ok', and the target with the stored id must be at its place.
   * Throws only when `limit` aborted: a limit that strikes is a check out of time, never an expired sign-in. Only Google
   * Drive, and only under the limit `check` (the list of targets, "Verbindung testen", the daily check), asks with --low-level-retries=1 (Spec
   * G21); under `runCheck` (the start of a run or a restore) rclone keeps its retries, so that one request lost at night
   * skips no backup (F2). OneDrive's about is called with exactly two arguments, as before (F25).
   */
  private async checkSignInWithin(target: Target, limit: AbortSignal, call: 'check' | 'runCheck'): Promise<TargetHealth> {
    const conf = this.targetSecrets.file(target.id, 'rclone.conf');
    const quick = target.kind === 'gdrive' && call === 'check';
    const about = (): Promise<Space> => untilAborted(
      () => (quick ? this.rclone.about(conf, limit, { quick: true }) : this.rclone.about(conf, limit)), limit,
    );
    let space: Space;
    try {
      try {
        space = await about();
      } catch (first) {
        // One refusal alone is no expiry: two rclone renewing at once can meet one (Spec E8).
        if (limit.aborted || !isRefusedSignIn(first)) throw first;
        space = await about();
      }
    } catch (err) {
      if (limit.aborted) throw err;
      // Only the second of two refusals in a row arrives here as one: the first was asked again.
      if (isRefusedSignIn(err)) {
        try {
          this.targets.setSignin(target.id, 'expired');
        } catch {
          // The answer stands; the next check stores it again.
        }
        return { ...UNREACHABLE, problem: 'signin_expired' };
      }
      if (target.kind === 'gdrive') {
        // Judged by the client on the text of about, which names no folder; a new sign-in would not help (Spec G11).
        const name = err instanceof RcloneError ? googleAccessRefusedName(err.detail) : null;
        if (name === null) return { ...UNREACHABLE };
        this.logRefusedGoogleClient(target, name);
        return { ...UNREACHABLE, problem: 'client_refused' };
      }
      this.logRefusedClient(target, err);
      return { ...UNREACHABLE };
    }

    this.loggedRefusals.delete(target.id);
    // The space is stored with the answer, by checkNow (recordCheck).
    const known = { freeBytes: space.freeBytes, totalBytes: space.totalBytes };
    try {
      this.targets.setSignin(target.id, 'ok');
    } catch {
      // The answer stands; the next check stores it again.
    }
    try {
      const repoId = await untilAborted(() => this.restic.repositoryId(this.access(target), limit), limit);
      if (repoId !== target.repoId) return { ...UNREACHABLE };
    } catch (err) {
      if (limit.aborted) throw err;
      // restic's text can name the folder: it is not read.
      return { ...UNREACHABLE };
    }
    return { reachable: true, ...known };
  }

  /**
   * Microsoft refused rclone itself or is busy (F18, Spec E9): a log line with the name of the error, judged by the
   * client (refusedClientName) on the text of `about`, which names no folder; once per change of the name.
   */
  private logRefusedClient(target: Target, err: unknown): void {
    const name = err instanceof RcloneError ? refusedClientName(err.detail) : null;
    if (name === null || this.loggedRefusals.get(target.id) === name) return;
    this.loggedRefusals.set(target.id, name);
    try {
      this.log?.(`Pr\u00fcfung von \u201e${target.name}\u201c: Microsoft lehnt den Zugang von rclone ab (${name})`);
    } catch {
      // A failing log ends no check.
    }
  }

  /**
   * Google refused the app's client or its API (Spec G11): a log line with the name only (one of the four names
   * googleAccessRefusedName gives), once per change of the name, in the same map as Microsoft's.
   */
  private logRefusedGoogleClient(target: Target, name: string): void {
    if (this.loggedRefusals.get(target.id) === name) return;
    this.loggedRefusals.set(target.id, name);
    try {
      this.log?.(`Pr\u00fcfung von \u201e${target.name}\u201c: Google lehnt den Zugang der App ab (${name})`);
    } catch {
      // A failing log ends no check.
    }
  }
}
