import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ApiErrorCode, TargetKind } from '../../server/src/api-types.ts';
import { fileCall } from '../../server/src/fs/bounded.ts';
import {
  CONNECTION_TEST_MS, LIMITS, limitSignal, RCLONE_OBSCURE_MS, SSH_KEYSCAN_MS, TimeLimitError, type Limits,
} from '../../server/src/limits.ts';
import { googleAccessRefusedName, isHostKeyMismatch, RcloneError, type RcloneClient, type RemoteEntry } from '../../server/src/rclone/client.ts';
import { networkEnv, type RcloneNetwork, renderConfig, REMOTE } from '../../server/src/rclone/config.ts';
import { ResticError, ResticRetryError, type ConfigReadOptions, type RepoAccess } from '../../server/src/restic/client.ts';
import { readOnlyRcloneOptions } from '../../server/src/restic/read-only.ts';
import { s3RefusalOf } from '../../server/src/restic/s3-refusal.ts';
import { normalizeEmergencyKey } from '../../server/src/secrets/store.ts';
import { readPrivateFile } from '../../server/src/store/private-files.ts';
import { s3BucketOk, s3Defaults, s3EndpointOk, s3KeyOk, s3PathOk, s3RegionOk } from '../../server/src/targets/s3-rules.ts';
import { KNOWN_HOST_LINE_CHARS_MAX, KNOWN_HOSTS_LINES_MAX, SECRET_LINE_MAX } from './caps.ts';
import type { ProgramGoogleSignIns } from './gdrive-signin.ts';
import { fingerprintOf, knownHostsLines } from './host-keys.ts';
import type { ProgramSignIns } from './onedrive-signin.ts';
import type { SessionDir } from './session-dir.ts';

// Opening a target on the PC: a Storage Box or another SFTP server through rclone, OneDrive through rclone after a
// sign-in at Microsoft on the PC (onedrive-signin.ts), Google Drive through rclone after a sign-in at Google on the PC
// (gdrive-signin.ts), an S3 store through restic's own S3 access, or a folder the PC sees. Its secrets lie only in the
// session folder; the access key of an S3 store only in memory (the access's env, as AWS_*), never in a file, an
// argument, a log line or an error. No error and no log line carries text of rclone or restic, a password or a
// path: the page shows its own sentence, chosen by the code.

export interface OpenedTarget {
  id: string;
  name: string;
  kind: TargetKind;
  repoId: string;
  access: RepoAccess;
  /** Der echte Pfad des Ordners auf dem PC (Art local/nas), sonst null: Aufgabe 6b schreibt nie darunter. */
  localFolder: string | null;
  firstHostKeys: string[] | null;
}

export class OpenError extends Error {
  readonly code: ApiErrorCode;
  readonly field?: string;

  /** The message names the code and the field, nothing of the request. */
  constructor(code: ApiErrorCode, field?: string) {
    super(field === undefined ? `open: ${code}` : `open: ${code} (${field})`);
    this.name = 'OpenError';
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

export interface OpenDeps {
  /** `opts` only for S3: endAtRetry ends restic at its first retry (ResticRetryError). */
  restic: { repositoryId(repo: RepoAccess, signal?: AbortSignal, opts?: ConfigReadOptions): Promise<string> };
  rclone: Pick<RcloneClient, 'obscure' | 'lsjson'>;
  scanHostKeys(host: string, port: number, signal: AbortSignal): Promise<string>;
  session: SessionDir;
  rcloneOptions: string[];
  cacheDir: string;
  limits?: Limits;
  /** The program's sign-ins at Microsoft; without them OneDrive opens never (signin_not_found). */
  signIns?: Pick<ProgramSignIns, 'configFileOf'>;
  /** Ohne sie öffnet Google Drive nie: gdrive_signin_not_found. */
  googleSignIns?: Pick<ProgramGoogleSignIns, 'configFileOf'>;
  /**
   * Nur Tests; geht nur als networkEnv in access.env (das rclone, das restic startet). Das eigene rclone des Programms
   * (lsjson) nimmt sein Netz allein über den Konstruktor von RcloneClient: ein Test, der den Proxy will, gibt ihn beiden.
   */
  network?: RcloneNetwork | null;
  /** Nur Tests (rclone serve s3 ohne TLS): ein S3-Speicher über http://. Sonst immer https://. */
  s3Http?: boolean;
}

interface SftpRequest {
  kind: 'storagebox' | 'sftp';
  name: string | null;
  host: string;
  port: number;
  user: string;
  path: string;
  password: string;
  secret: string;
  knownHosts: string[] | null;
  repoId: string | null;
}

interface OneDriveRequest {
  kind: 'onedrive';
  name: string | null;
  signInId: string;
  path: string;
  secret: string;
  repoId: string | null;
}

interface GoogleDriveRequest {
  kind: 'gdrive';
  name: string | null;
  signInId: string;
  /** The folder in "Meine Ablage", one level (Spec G9): found by its name in the root. */
  path: string;
  secret: string;
  repoId: string | null;
}

interface S3Request {
  kind: 's3';
  name: string | null;
  /** Host name or IPv4 with an optional :port, lower case (s3EndpointOk). */
  endpoint: string;
  region: string;
  bucketLookup: 'dns' | 'auto';
  bucket: string;
  path: string;
  /** The access key as typed: only in memory, never trimmed. */
  accessKeyId: string;
  secretAccessKey: string;
  secret: string;
  repoId: string | null;
}

interface FolderRequest {
  kind: 'folder';
  name: string | null;
  path: string;
  secret: string;
  repoId: string | null;
}

/** As in scanHostKeys; and not beginning with a dash. */
const HOST = /^[A-Za-z0-9._:[\]-]+$/;
/**
 * Not beginning with " or a backtick: rclone's config parser reads such a value as quoted (rclone 1.76.0: `"""a"""`
 * is the user `a`; `"a` or a backtick at the start makes the file fail to load).
 */
const USER = /^(?!["`])[^\s\p{Cc}]{1,64}$/u;
const REPO_ID = /^[0-9a-f]{64}$/;
/** The id of a sign-in of the program (onedrive-signin.ts): randomBytes(8) as hex. */
const SIGN_IN_ID = /^[0-9a-f]{16}$/;
const NAME = /^[^\p{Cc}]{1,100}$/u;
const LINE_BREAK = /[\r\n\0]/;
/** The folder of a Google Drive target: one line of 1 to 100 characters (the app's folder is one part of at most 100). */
const GDRIVE_PATH_MAX = 100;
const S3_ACCESS_KEY_ID_MAX = 128;
const S3_SECRET_ACCESS_KEY_MAX = 256;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 1 to SECRET_LINE_MAX characters, one line, without \0. */
function line(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.length < 1 || value.length > SECRET_LINE_MAX || LINE_BREAK.test(value) || !value.isWellFormed()) {
    throw new OpenError('invalid_input', field);
  }
  return value;
}

function nameOf(body: Record<string, unknown>): string | null {
  const value = body.name;
  if (value === null) return null;
  if (typeof value !== 'string' || !NAME.test(value)) throw new OpenError('invalid_input', 'name');
  return value;
}

function repoIdOf(body: Record<string, unknown>): string | null {
  const value = body.repoId;
  if (value === null) return null;
  if (typeof value !== 'string' || !REPO_ID.test(value)) throw new OpenError('invalid_input', 'repoId');
  return value;
}

/**
 * An S3 store, field by field in this order, with the app's rules (s3-rules.ts; the page keeps their twin, emergency.ts):
 * endpoint (not trimmed), region ('' → s3Defaults of the endpoint), bucketLookup ('dns' | 'auto'; an address of Hetzner
 * is always 'dns'), bucket (lower case only with 'dns'), path (one / at either end dropped; s3PathOk: no empty, . or ..
 * part, no backslash, control character, #, ? or %, at most 1024), the access key as typed (s3KeyOk, 128 and 256),
 * secret, repoId, name.
 * The refusal names the field, never its value.
 */
function parseS3(input: Record<string, unknown>): S3Request {
  const rawEndpoint = input.endpoint;
  if (typeof rawEndpoint !== 'string' || !s3EndpointOk(rawEndpoint)) throw new OpenError('invalid_input', 'endpoint');
  const endpoint = rawEndpoint.toLowerCase();
  const defaults = s3Defaults(endpoint);
  const typedRegion = input.region;
  if (typeof typedRegion !== 'string' || (typedRegion !== '' && !s3RegionOk(typedRegion))) throw new OpenError('invalid_input', 'region');
  const region = typedRegion === '' ? defaults.region : typedRegion;
  const lookup = input.bucketLookup;
  if (lookup !== 'dns' && lookup !== 'auto') throw new OpenError('invalid_input', 'bucketLookup');
  const bucketLookup = defaults.bucketLookup === 'dns' ? 'dns' : lookup;
  const bucket = input.bucket;
  if (typeof bucket !== 'string' || !s3BucketOk(bucket, bucketLookup === 'dns')) throw new OpenError('invalid_input', 'bucket');
  const folder = line(input, 'path').replace(/^\//, '').replace(/\/$/, '');
  if (!s3PathOk(folder)) throw new OpenError('invalid_input', 'path');
  const accessKeyId = input.accessKeyId;
  if (typeof accessKeyId !== 'string' || !s3KeyOk(accessKeyId, S3_ACCESS_KEY_ID_MAX)) throw new OpenError('invalid_input', 'accessKeyId');
  const secretAccessKey = input.secretAccessKey;
  if (typeof secretAccessKey !== 'string' || !s3KeyOk(secretAccessKey, S3_SECRET_ACCESS_KEY_MAX)) throw new OpenError('invalid_input', 'secretAccessKey');
  return {
    kind: 's3', endpoint, region, bucketLookup, bucket, path: folder, accessKeyId, secretAccessKey,
    secret: line(input, 'secret'), repoId: repoIdOf(input), name: nameOf(input),
  };
}

/** Step 1: the form of the request. */
function parse(input: unknown): SftpRequest | FolderRequest | OneDriveRequest | GoogleDriveRequest | S3Request {
  if (!isObject(input)) throw new OpenError('invalid_input');
  const kind = input.kind;
  if (kind === 's3') return parseS3(input);
  if (kind === 'onedrive' || kind === 'gdrive') {
    const signInId = input.signInId;
    if (typeof signInId !== 'string' || !SIGN_IN_ID.test(signInId)) throw new OpenError('invalid_input', 'signInId');
    const remotePath = line(input, 'path');
    if (kind === 'gdrive' && [...remotePath].length > GDRIVE_PATH_MAX) throw new OpenError('invalid_input', 'path');
    return { kind, signInId, path: remotePath, secret: line(input, 'secret'), repoId: repoIdOf(input), name: nameOf(input) };
  }
  if (kind === 'folder') {
    const folder = line(input, 'path');
    if (!path.isAbsolute(folder)) throw new OpenError('invalid_input', 'path');
    return { kind, path: folder, secret: line(input, 'secret'), repoId: repoIdOf(input), name: nameOf(input) };
  }
  if (kind !== 'storagebox' && kind !== 'sftp') throw new OpenError('invalid_input', 'kind');
  const host = input.host;
  if (typeof host !== 'string' || !HOST.test(host) || host.startsWith('-')) throw new OpenError('invalid_input', 'host');
  const port = input.port;
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new OpenError('invalid_input', 'port');
  const user = input.user;
  if (typeof user !== 'string' || !USER.test(user)) throw new OpenError('invalid_input', 'user');
  const remotePath = line(input, 'path');
  const password = line(input, 'password');
  const secret = line(input, 'secret');
  let knownHosts: string[] | null = null;
  if (input.knownHosts !== null) {
    // An emergency file always names at least one key, and never more than the caps allow (it is input from outside).
    const given = input.knownHosts;
    const fits = Array.isArray(given) && given.length <= KNOWN_HOSTS_LINES_MAX
      && given.every((text) => typeof text !== 'string' || text.length <= KNOWN_HOST_LINE_CHARS_MAX);
    const lines = fits ? knownHostsLines(given as string[]) : null;
    if (lines === null || lines.length === 0) throw new OpenError('invalid_input', 'knownHosts');
    knownHosts = lines;
  }
  return { kind, host, port, user, path: remotePath, password, secret, knownHosts, repoId: repoIdOf(input), name: nameOf(input) };
}

/** What rclone's look at the folder of the target ended with. */
function connectionCode(err: unknown): ApiErrorCode {
  if (!(err instanceof RcloneError)) return 'remote_unreachable';
  switch (err.kind) {
    case 'auth_failed':
      return 'target_auth_failed';
    case 'host_key_changed':
      return 'target_host_key_changed';
    case 'timed_out':
      return 'timed_out';
    default:
      return 'remote_unreachable';
  }
}

/**
 * What rclone's look into a OneDrive folder ended with (F8: a OneDrive target never speaks of a server, its address,
 * port, user or access from outside). Decided by the kind of the client's error only, never by its text: an access
 * Microsoft refused (signin_expired) is the sign-in, whose sentence tells him to sign in again; a limit stays a limit;
 * everything else is the target (target_unreachable: "Das Ziel ist gerade nicht erreichbar. Prüf die Verbindung …").
 */
function oneDriveConnectionCode(err: unknown): ApiErrorCode {
  if (!(err instanceof RcloneError)) return 'target_unreachable';
  if (err.kind === 'signin_expired') return 'signin_not_found';
  if (err.kind === 'timed_out') return 'timed_out';
  return 'target_unreachable';
}

/**
 * What rclone's look at the root of a Google Drive ended with (Spec G11, G22: never a code of a server, of Microsoft or
 * OneDrive). A refused sign-in (signin_expired) is the sign-in: gdrive_signin_not_found, whose sentence tells him to sign
 * in again; a limit stays a limit; Google refusing the client or its Drive API (googleAccessRefusedName, as the app judges
 * it, F9) is gdrive_client_refused; everything else is the target (target_unreachable, as OneDrive). The look at the root
 * names no folder, so nothing in its text can come from the folder's name (the program takes any name of one line).
 */
function googleRootCode(err: unknown): ApiErrorCode {
  if (!(err instanceof RcloneError)) return 'target_unreachable';
  if (err.kind === 'signin_expired') return 'gdrive_signin_not_found';
  if (err.kind === 'timed_out') return 'timed_out';
  if (googleAccessRefusedName(err.detail) !== null) return 'gdrive_client_refused';
  return 'target_unreachable';
}

/**
 * What rclone's look into the folder ended with, right after the root answered with the same access. Its text can carry
 * the folder's name (rclone names "Google drive root '<folder>'"), and the program takes any name of one line: only the
 * limit (no text) is read; everything else is target_unreachable.
 */
function googleFolderCode(err: unknown): ApiErrorCode {
  return err instanceof RcloneError && err.kind === 'timed_out' ? 'timed_out' : 'target_unreachable';
}

/**
 * What restic's `cat config` ended with, other than a wrong password. "Dort liegt kein Backup." only when restic says
 * so (repo_missing); a limit is timed_out; over SFTP any other answer of restic is the connection; everything else
 * (restic missing or killed, an I/O error, a failure of the program) says nothing about the place: internal_error.
 * For OneDrive and Google Drive the same, but never a code of a server: no host key (restic's text is not read for it),
 * and any other answer of restic is target_unreachable. A refused sign-in that restic's rclone meets cannot be told
 * without reading rclone's text in restic's (ResticError has no kind for it); rclone's own look just before (lsjson)
 * names it.
 */
function resticCode(err: unknown, over: 'folder' | 'sftp' | 'onedrive' | 'gdrive'): ApiErrorCode {
  if (!(err instanceof ResticError)) return 'internal_error';
  if (err.kind === 'repo_missing') return 'program_not_a_target';
  if (err.kind === 'timed_out' || err.kind === 'stalled') return 'timed_out';
  if (over === 'onedrive' || over === 'gdrive') return err.kind === 'other' ? 'target_unreachable' : 'internal_error';
  if (isHostKeyMismatch(err.detail)) return 'target_host_key_changed';
  return over === 'sftp' && err.kind === 'other' ? 'remote_unreachable' : 'internal_error';
}

/**
 * What restic's `cat config` of an S3 store ended with, other than a wrong password (Entscheidung S10). A retry, which
 * the program ends at once (endAtRetry), and a final failure of restic: s3RefusalOf of its text (with a region a refused
 * key ends at once with „Access Denied." → s3_refused). A missing bucket or folder (exit 10, repo_missing) is what a folder
 * without a target says: program_not_a_target. A limit is timed_out; anything else internal_error. The text is only
 * sorted here: it goes into no error and no log line.
 */
function s3Code(err: unknown): ApiErrorCode {
  // Before the general checks: a ResticRetryError is a ResticError of the kind 'other' with an empty detail.
  if (err instanceof ResticRetryError) return s3RefusalOf(err.line);
  if (!(err instanceof ResticError)) return 'internal_error';
  if (err.kind === 'repo_missing') return 'program_not_a_target';
  if (err.kind === 'timed_out' || err.kind === 'stalled') return 'timed_out';
  return err.kind === 'other' ? s3RefusalOf(err.detail) : 'internal_error';
}

/**
 * Step 2 for S3: nothing is asked and nothing is written (S10: the region is typed, from the file or from s3Defaults;
 * the program does not ask rclone). restic reaches the store itself: `s3:https://<endpoint>/<bucket>/<path>`, the key and
 * the region only in its environment, the addressing of Hetzner as restic's option (no key in it).
 */
function s3Access(request: S3Request, deps: OpenDeps): Omit<RepoAccess, 'passwordFile'> {
  const scheme = deps.s3Http === true ? 'http' : 'https';
  return {
    location: `s3:${scheme}://${request.endpoint}/${request.bucket}/${request.path}`,
    env: { AWS_ACCESS_KEY_ID: request.accessKeyId, AWS_SECRET_ACCESS_KEY: request.secretAccessKey, AWS_DEFAULT_REGION: request.region },
    options: request.bucketLookup === 'dns' ? ['s3.bucket-lookup=dns'] : [],
  };
}

/** Step 2 for SFTP: known_hosts, rclone.conf and a look at the folder. The access without its password file. */
async function sftpAccess(
  request: SftpRequest, id: string, deps: OpenDeps, signal: AbortSignal | undefined,
): Promise<{ access: Omit<RepoAccess, 'passwordFile'>; firstHostKeys: string[] | null }> {
  const { session } = deps;
  let knownHosts = request.knownHosts;
  let firstHostKeys: string[] | null = null;
  if (knownHosts === null) {
    let scanned: string;
    try {
      scanned = await deps.scanHostKeys(request.host, request.port, limitSignal(SSH_KEYSCAN_MS, signal));
    } catch (err) {
      throw new OpenError(err instanceof RcloneError && err.kind === 'not_installed' ? 'program_no_keyscan' : 'remote_unreachable');
    }
    knownHosts = knownHostsLines(scanned.split(/\r?\n/).filter((text) => text !== ''));
    if (knownHosts === null || knownHosts.length === 0) throw new OpenError('remote_unreachable');
    firstHostKeys = knownHosts.map(fingerprintOf);
  }
  const knownHostsFile = session.writeSecret(id, 'known_hosts', `${knownHosts.join('\n')}\n`);
  let obscuredPass: string;
  try {
    obscuredPass = await deps.rclone.obscure(request.password, limitSignal(RCLONE_OBSCURE_MS, signal));
  } catch (err) {
    throw new OpenError(err instanceof RcloneError && err.kind === 'timed_out' ? 'timed_out' : 'internal_error');
  }
  const { host, port, user } = request;
  const config = session.writeSecret(id, 'rclone.conf', renderConfig({ [REMOTE]: { type: 'sftp', host, port, user, knownHostsFile, obscuredPass } }));
  let entries: unknown[] | null;
  try {
    entries = await deps.rclone.lsjson(config, request.path, limitSignal(CONNECTION_TEST_MS, signal));
  } catch (err) {
    throw new OpenError(connectionCode(err));
  }
  if (entries === null) throw new OpenError('path_not_found');
  return {
    access: {
      location: `rclone:${REMOTE}:${request.path}`,
      env: { RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(deps.cacheDir, 'rclone') },
      options: [...deps.rcloneOptions],
    },
    firstHostKeys,
  };
}

/**
 * Step 2 for OneDrive (F1): a copy of the finished sign-in's rclone.conf in the target's own folder (its own id), and a
 * look at the folder with that copy. The sign-in's file is only read: a refusal, and the drop of the target, remove the
 * target's folder only. rclone may write a renewed access into the copy; it goes with the target's folder. Always the
 * program's read-only options (readOnlyRcloneOptions: `serve restic --stdio --append-only`), whatever the caller has.
 */
async function oneDriveAccess(
  request: OneDriveRequest, id: string, deps: OpenDeps, signal: AbortSignal | undefined,
): Promise<Omit<RepoAccess, 'passwordFile'>> {
  if (deps.signIns === undefined) throw new OpenError('signin_not_found');
  const source = deps.signIns.configFileOf(request.signInId);
  let content: string | null;
  try {
    content = readPrivateFile(source);
  } catch {
    content = null;
  }
  if (content === null) throw new OpenError('signin_not_found');
  const config = deps.session.writeSecret(id, 'rclone.conf', content);
  let entries: unknown[] | null;
  try {
    entries = await deps.rclone.lsjson(config, request.path, limitSignal(CONNECTION_TEST_MS, signal));
  } catch (err) {
    throw new OpenError(oneDriveConnectionCode(err));
  }
  if (entries === null) throw new OpenError('path_not_found');
  return {
    location: `rclone:${REMOTE}:${request.path}`,
    env: { RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(deps.cacheDir, 'rclone') },
    options: readOnlyRcloneOptions(),
  };
}

/**
 * Step 2 for Google Drive (Spec G17, G19), read only: a copy of the finished sign-in's rclone.conf in the target's own
 * folder (its own id), as for OneDrive; the sign-in's file is only read, so a refusal, a wrong password and the drop of
 * the target never touch the sign-in. Then rclone's two looks with that copy, within one CONNECTION_TEST_MS: the root
 * (only folders of exactly the name count: two → gdrive_folder_twice, since rclone would take the first Google lists;
 * none → path_not_found; the program never makes one), then the folder. The program's own rclone only lists (lsjson);
 * restic's rclone gets the program's read-only options (readOnlyRcloneOptions: `serve restic --stdio --append-only`),
 * whatever the caller has. rclone may write a renewed access into the copy; it goes with the target's folder.
 */
async function googleDriveAccess(
  request: GoogleDriveRequest, id: string, deps: OpenDeps, signal: AbortSignal | undefined,
): Promise<Omit<RepoAccess, 'passwordFile'>> {
  if (deps.googleSignIns === undefined) throw new OpenError('gdrive_signin_not_found');
  const source = deps.googleSignIns.configFileOf(request.signInId);
  let content: string | null;
  try {
    content = readPrivateFile(source);
  } catch {
    content = null;
  }
  if (content === null) throw new OpenError('gdrive_signin_not_found');
  const config = deps.session.writeSecret(id, 'rclone.conf', content);
  const look = limitSignal(CONNECTION_TEST_MS, signal);
  let root: RemoteEntry[] | null;
  try {
    root = await deps.rclone.lsjson(config, '', look);
  } catch (err) {
    throw new OpenError(googleRootCode(err));
  }
  const found = (root ?? []).filter((entry) => entry.isDir && entry.name === request.path).length;
  if (found > 1) throw new OpenError('gdrive_folder_twice');
  if (found === 0) throw new OpenError('path_not_found');
  let entries: RemoteEntry[] | null;
  try {
    entries = await deps.rclone.lsjson(config, request.path, look);
  } catch (err) {
    throw new OpenError(googleFolderCode(err));
  }
  if (entries === null) throw new OpenError('path_not_found');
  return {
    location: `rclone:${REMOTE}:${request.path}`,
    env: { RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(deps.cacheDir, 'rclone'), ...networkEnv(deps.network) },
    options: readOnlyRcloneOptions(),
  };
}

/** Step 2 for a folder: its real path, which must be a folder. */
async function realFolder(folder: string, limits: Limits, signal: AbortSignal | undefined): Promise<string> {
  try {
    return await fileCall(async () => {
      const real = await fsp.realpath(folder);
      if (!(await fsp.stat(real)).isDirectory()) throw new OpenError('path_not_found');
      return real;
    }, limitSignal(limits.fileAccessMs, signal));
  } catch (err) {
    throw new OpenError(err instanceof TimeLimitError ? 'timed_out' : 'path_not_found');
  }
}

/**
 * Step 5: the name of the request, else OneDrive, Google Drive, the Speicherbereich of an S3 store, the host, or the
 * last part of the folder's path (a root as a whole).
 */
function targetName(request: SftpRequest | FolderRequest | OneDriveRequest | GoogleDriveRequest | S3Request): string {
  if (request.name !== null) return request.name;
  if (request.kind === 'onedrive') return 'OneDrive';
  if (request.kind === 'gdrive') return 'Google Drive';
  if (request.kind === 's3') return request.bucket;
  if (request.kind !== 'folder') return request.host;
  return path.basename(request.path) || request.path;
}

/**
 * Opens a target in the order of the plan (task 4): the form, the access, the password (the emergency key first, then
 * the text as typed), the expected target, the name. Every refusal is an OpenError; after a refusal nothing of the
 * target stays in the session folder.
 */
export async function openTarget(input: unknown, deps: OpenDeps, signal?: AbortSignal): Promise<OpenedTarget> {
  const request = parse(input);
  const limits = deps.limits ?? LIMITS;
  const id = randomBytes(8).toString('hex');
  try {
    let base: Omit<RepoAccess, 'passwordFile'>;
    let kind: TargetKind;
    let localFolder: string | null = null;
    let firstHostKeys: string[] | null = null;
    if (request.kind === 'folder') {
      localFolder = await realFolder(request.path, limits, signal);
      kind = /^(\\\\|\/\/)/.test(request.path) ? 'nas' : 'local';
      base = { location: localFolder };
    } else if (request.kind === 'onedrive') {
      base = await oneDriveAccess(request, id, deps, signal);
      kind = 'onedrive';
    } else if (request.kind === 'gdrive') {
      base = await googleDriveAccess(request, id, deps, signal);
      kind = 'gdrive';
    } else if (request.kind === 's3') {
      base = s3Access(request, deps);
      kind = 's3';
    } else {
      ({ access: base, firstHostKeys } = await sftpAccess(request, id, deps, signal));
      kind = request.kind;
    }

    const candidates = [...new Set([normalizeEmergencyKey(request.secret), request.secret.normalize('NFC')])]
      .filter((candidate): candidate is string => candidate !== null);
    let opened: { repoId: string; access: RepoAccess } | null = null;
    for (const candidate of candidates) {
      const access: RepoAccess = { ...base, passwordFile: deps.session.writeSecret(id, 'password', candidate) };
      const limit = limitSignal(limits.of('repositoryId', kind), signal);
      try {
        // S3 only: restic retries a refusal with growing pauses; the program ends it at the first retry (S10). The other
        // kinds are read as before, with two arguments.
        const repoId = request.kind === 's3'
          ? await deps.restic.repositoryId(access, limit, { endAtRetry: () => true })
          : await deps.restic.repositoryId(access, limit);
        opened = { repoId, access };
        break;
      } catch (err) {
        if (err instanceof ResticError && !(err instanceof ResticRetryError) && err.kind === 'wrong_password') continue;
        if (request.kind === 's3') throw new OpenError(s3Code(err));
        const over = request.kind === 'folder' || request.kind === 'onedrive' || request.kind === 'gdrive' ? request.kind : 'sftp';
        throw new OpenError(resticCode(err, over));
      }
    }
    if (opened === null) throw new OpenError('target_wrong_password');
    if (request.repoId !== null && request.repoId !== opened.repoId) throw new OpenError('program_other_target');
    return { id, name: targetName(request), kind, repoId: opened.repoId, access: opened.access, localFolder, firstHostKeys };
  } catch (err) {
    try {
      deps.session.dropTarget(id);
    } catch {
      // What is left goes when the program ends.
    }
    // A cancel of the caller is passed on as it came, never as a code with a sentence.
    if (signal?.aborted) throw signal.reason;
    throw err instanceof OpenError ? err : new OpenError('internal_error');
  }
}
