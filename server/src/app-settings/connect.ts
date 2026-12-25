import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ApiErrorBody, ApiErrorCode, ConnectFinished, ConnectFound, ConnectRequest, ConnectTargetState, Schedule, TargetKind,
} from '../api-types.ts';
import { LoginThrottle, PER_IP } from '../auth/throttle.ts';
import type { GoogleClientStore } from '../google/client-store.ts';
import { EMERGENCY_KEY_CONFIRMED, FIRST_TARGET_ADDED } from '../http/auth-routes.ts';
import { CONNECT_DOCUMENT_MAX_BYTES, CONNECT_IDLE_MS, LIMITS, limitSignal, TimeLimitError, type Limits } from '../limits.ts';
import { RcloneError } from '../rclone/client.ts';
import { keptConfig, type RcloneType } from '../rclone/config.ts';
import { APP_SETTINGS_TAGS, AppSettingsTooLargeError, ResticError, type RepoAccess, type ResticClient } from '../restic/client.ts';
import type { RunEvents } from '../runs/events.ts';
import { nextDue, scheduleOf } from '../schedule/next.ts';
import { defaultSchedule, effectiveSchedule } from '../schedule/target-schedule.ts';
import type { NotifySecrets } from '../secrets/notify.ts';
import {
  EmergencyKeyMissingError, generateEmergencyKey, InvalidBackupPasswordError, normalizeEmergencyKey, validateBackupPassword,
  type SecretStore,
} from '../secrets/store.ts';
import { TargetSecrets, type TargetSecretFile } from '../secrets/targets.ts';
import { CONNECT_HINT_SETTING, CONNECT_HINT_WITHOUT, hostName, STATES_HOST_SETTING } from '../store/app-identity.ts';
import type { AreaStore } from '../store/areas.ts';
import type { ItemStore } from '../store/items.ts';
import { openMemoryDatabase } from '../store/db.ts';
import { writePrivateFile } from '../store/private-files.ts';
import type { RunStore } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { TargetStore, type RemoteSettings, type Target } from '../store/targets.ts';
import { parseGoogleDriveInput } from '../targets/google-drive.ts';
import { GoogleSignInError, type GoogleSignInErrorCode, type GoogleSignIns } from '../targets/google-signins.ts';
import { handlerOf, isHandledKind } from '../targets/kind-handler.ts';
import { isInternetKind, isPathKind } from '../targets/kinds.ts';
import { parseOneDriveInput } from '../targets/onedrive.ts';
import { SignInError, type OneDriveSignIns, type SignInErrorCode } from '../targets/onedrive-signins.ts';
import { parseRemoteInput } from '../targets/remote.ts';
import {
  ConnectNoBackupError, stagedPasswordFile, TargetError, type StagedRequest, type StagedTarget, type TargetErrorCode,
  type TargetService,
} from '../targets/service.ts';
import {
  AppSettingsDocumentError, EXPORT_TABLES, migrateDocumentTables, parseAppSettingsDocument, PUSH_SECRETS,
} from './document.ts';
import type { AppSettingsDocument } from './types.ts';

// „Vorhandenes Backup verbinden" (Etappe 7, Design 3): a new, empty installation opens a target of an existing backup,
// reads the newest saved settings of the app there and takes them over. Every step works in the connect's own folder
// secrets/tmp/<connectId> (0700, files 0600) and in memory; nothing is made or written at a target except a new
// emergency key, and nothing lands in this app's database or secret files before „Übernehmen". The typed secret, the
// emergency key and the accesses of the document never reach a log line, an argument, an error or an answer.

/** The longest path taken, as Linux's PATH_MAX (as POST /api/targets, http/target-routes.ts). */
const PATH_MAX = 4096;

/**
 * Set before „Übernehmen" writes the backup password and the emergency key, cleared in the one transaction that writes
 * the database. Found at a start (undoCutOffConnect): the connect was cut off between the two, and the two files it
 * wrote go again, so that the installation is empty as before.
 */
export const CONNECT_RESTORING_SETTING = 'connect_restoring';

/** As POST /api/targets answers a TargetError: the rest 409. */
const TARGET_STATUS: Partial<Record<TargetErrorCode, number>> = {
  invalid_input: 400, path_not_allowed: 400, target_not_on_disk: 400, folder_not_here: 400, folder_in_target: 400,
  path_not_found: 404, not_found: 404,
};

/** As the routes of a sign-in at Microsoft answer it (http/target-routes.ts). */
const SIGN_IN_STATUS: Record<SignInErrorCode, number> = {
  signin_not_found: 404, signin_wrong_address: 400, signin_other_state: 400, signin_cancelled: 409, signin_code_refused: 409,
  signin_port_busy: 409, signin_failed: 500, signin_timed_out: 504, onedrive_no_drive: 409,
};

/** As the routes of a sign-in at Google answer it (http/gdrive-routes.ts). */
const GOOGLE_SIGN_IN_STATUS: Record<GoogleSignInErrorCode, number> = {
  gdrive_signin_not_found: 404, gdrive_client_missing: 409, gdrive_client_not_found: 409, gdrive_client_wrong_type: 409,
  gdrive_unreachable: 409, gdrive_signin_failed: 500, timed_out: 504,
};

const TARGET_FILES: readonly TargetSecretFile[] = ['rclone.conf', 'ssh-key', 'ssh-key.pub', 'known_hosts', 's3.json'];

/** A refusal of a step of connecting: its code, its status and what the answer carries besides; never a secret. */
export class ConnectError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly extra: Omit<ApiErrorBody['error'], 'code'>;

  constructor(code: ApiErrorCode, status: number, extra: Omit<ApiErrorBody['error'], 'code'> = {}) {
    super(code);
    this.name = 'ConnectError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

export interface ConnectDeps {
  db: DatabaseSync;
  targets: TargetStore;
  items: Pick<ItemStore, 'list'>;
  areas: Pick<AreaStore, 'setDefaultTargets'>;
  settings: SettingsStore;
  secrets: SecretStore;
  runs: RunStore;
  targetSecrets: TargetSecrets;
  targetService: Pick<TargetService, 'openStaged' | 'checkStaged' | 'check' | 'access'>;
  restic: Pick<ResticClient, 'repositoryId' | 'appSettingsStates' | 'readAppSettings' | 'listStates'>;
  googleClient: Pick<GoogleClientStore, 'get' | 'set'>;
  notifySecrets: Pick<NotifySecrets, 'set'>;
  oneDriveSignIns?: Pick<OneDriveSignIns, 'signedIn' | 'drop'>;
  googleSignIns?: Pick<GoogleSignIns, 'signedIn' | 'drop' | 'exclusive'>;
  /** config.serverName: what this installation calls itself (its own documents' serverName). */
  serverName: string;
  limits?: Limits;
  events?: Pick<RunEvents, 'emit'>;
  /** N5: the ground state of every switched-on channel of notifications, right after „Übernehmen". */
  notifyBaseline?: (now: Date) => void | Promise<void>;
  /** Names and codes only. */
  log?: (line: string) => void;
  /** The clock of open, key, newKey and the idle time; finish takes its own `now`. */
  now?: () => Date;
  /** The brake of wrong secrets and keys (Design 3.8); without it one like that of checkPassword (PER_IP). */
  throttle?: LoginThrottle;
}

export interface ConnectService {
  /** Design 3.1: a session, and no backup password, no target, no entry. */
  allowed(session: boolean): boolean;
  /** P10: after a connect, until an entry is switched on or „Verstanden" was chosen; 'without' after one without settings. */
  hint(): boolean | 'without';
  closeHint(): void;
  open(request: ConnectRequest, signal?: AbortSignal): Promise<ConnectFound>;
  key(connectId: string, emergencyKey: unknown): Promise<void>;
  newKey(connectId: string): Promise<{ emergencyKey: string }>;
  finish(connectId: string, options: { withoutSettings: boolean }, now: Date): Promise<ConnectFinished>;
  drop(connectId: string): void;
  /** At the start and every minute: an idle connect older than CONNECT_IDLE_MS goes with its folder. */
  sweep(now: Date): void;
}

/**
 * A target of the document, as it would be stored, how its check came out, and the files of the document that may be
 * written for it (documentFiles; the first target's come from the connect's folder instead).
 */
interface FoundTarget { target: Target; state: ConnectTargetState; first: boolean; files: Partial<Record<TargetSecretFile, string>> }

/** The type of the section [ziel] the app writes for each kind; null: the app keeps no rclone.conf for it. */
const RCLONE_TYPES: Readonly<Record<TargetKind, RcloneType | null>> = {
  local: null, usb: null, s3: null, nas: 'smb', storagebox: 'sftp', sftp: 'sftp', onedrive: 'onedrive', gdrive: 'drive',
};

interface Session {
  id: string;
  staging: string;
  lastAt: number;
  working: boolean;
  /** Which secret opened the first target, and the secret in the form it opened it. */
  secretKind: 'password' | 'emergency_key';
  secret: string;
  /** The emergency key of the installation after „Übernehmen": typed and proven, new, or the secret itself (PD4). */
  key: string | null;
  keyIsNew: boolean;
  staged: StagedTarget;
  /** found: with settings; no_settings / damaged: only „Ohne Einstellungen weiter". */
  phase: 'found' | 'no_settings' | 'damaged';
  document: AppSettingsDocument | null;
  tables: Record<string, Record<string, unknown>[]> | null;
  found: FoundTarget[];
  /** The host of the newest state that is no state of the settings (Design 3.7). */
  newestHost: string | null;
  /** „Übernehmen" has written: the session ends with this request. */
  finished: boolean;
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function nameOf(err: unknown): string {
  if (err instanceof ResticError) return `${err.name} (${err.kind})`;
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

/** The primary key of a table, in its order; none for a table without one. */
function primaryKey(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`pragma table_info(${quote(table)})`).all() as unknown as { name: string; pk: number }[])
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);
}

/** One row into `table`; a row with the same primary key there is updated (never a second one, Design 3.4). */
function upsert(db: DatabaseSync, table: string, row: Record<string, unknown>): void {
  const columns = Object.keys(row);
  const key = primaryKey(db, table);
  const rest = columns.filter((column) => !key.includes(column));
  let conflict = '';
  if (key.length > 0) {
    conflict = rest.length === 0
      ? ` on conflict (${key.map(quote).join(', ')}) do nothing`
      : ` on conflict (${key.map(quote).join(', ')}) do update set ${rest.map((c) => `${quote(c)} = excluded.${quote(c)}`).join(', ')}`;
  }
  db.prepare(`insert into ${quote(table)} (${columns.map(quote).join(', ')}) values (${columns.map(() => '?').join(', ')})${conflict}`)
    .run(...(columns.map((column) => row[column]) as (string | number | null)[]));
}

/** The targets of a document as the store would hold them, from a database in memory (never on the disk). */
function targetsOfTables(rows: Record<string, unknown>[]): Target[] {
  const db = openMemoryDatabase();
  try {
    for (const row of rows) upsert(db, 'targets', row);
    return new TargetStore(db).list();
  } finally {
    db.close();
  }
}

/**
 * An rclone.conf whose `key_file` and `known_hosts_file` point into the folder of `dir` (the files of an sftp target
 * lie next to it); every other line as it was. The paths in a document or in the connect's folder name another place.
 */
export function repointedConfig(conf: string, dir: string): string {
  return conf.replace(/^([ \t]*)(key_file|known_hosts_file)([ \t]*=[ \t]*)[^\r\n]*/gmu, (_all, indent: string, key: string, eq: string) =>
    `${indent}${key}${eq}${path.join(dir, key === 'key_file' ? 'ssh-key' : 'known_hosts')}`);
}

/** Where a target is, as the settings show it (http/target-routes.ts placeOf): no secret, no path of the app. */
export function placeOf(target: Target): string {
  if (isHandledKind(target.kind)) return handlerOf(target.kind).place(target);
  if (isPathKind(target.kind)) return target.location;
  if (target.kind === 'onedrive') {
    const folder = (target.settings as { path?: unknown }).path;
    return typeof folder === 'string' ? `OneDrive/${folder}` : target.location;
  }
  if (target.kind === 'gdrive') {
    const folder = (target.settings as { path?: unknown }).path;
    return typeof folder === 'string' ? `Google Drive/${folder}` : target.location;
  }
  const s = target.settings as Partial<RemoteSettings>;
  if (typeof s.host !== 'string' || typeof s.path !== 'string') return target.location;
  if (target.kind === 'sftp') return `${s.host}${typeof s.port === 'number' && s.port !== 22 ? `:${s.port}` : ''}/${s.path}`;
  return `${s.host}/${s.path}`;
}

/**
 * The column `location` of the first target, typed now and stored under the id `id` of the document: its folder for a
 * kind on a path, else `<kind>:<id>` as the rule of the table asks (migrations.ts), whatever kind the document held.
 */
function placeOfKind(typed: Pick<Target, 'kind' | 'location'>, id: string): string {
  return isPathKind(typed.kind) ? typed.location : `${typed.kind}:${id}`;
}

/** The files of a target in a folder of TargetSecrets, read as they are; a missing one is left out. */
function filesOf(secrets: Pick<TargetSecrets, 'read'>, id: string): Partial<Record<TargetSecretFile, string>> {
  const files: Partial<Record<TargetSecretFile, string>> = {};
  for (const file of TARGET_FILES) {
    const text = secrets.read(id, file);
    if (text !== null) files[file] = text;
  }
  return files;
}

/**
 * I2 of the review: the files of a target of a document as they may be written, at its check while opening and at
 * „Übernehmen". Its rclone.conf only as keptConfig cuts it for the type the app writes for its kind (key_file and
 * known_hosts_file are pointed at the target's own folder by writeFiles); null when that is not possible (no section
 * [ziel] of that type, or an rclone.conf for a kind the app keeps none for): the target is then not reachable and none
 * of its files is taken over. The log names the target and how many lines went, never a line.
 */
export function documentFiles(
  target: Pick<Target, 'name' | 'kind'>, files: Partial<Record<TargetSecretFile, string>>, log: (line: string) => void,
): Partial<Record<TargetSecretFile, string>> | null {
  const conf = files['rclone.conf'];
  if (conf === undefined) return files;
  const type = RCLONE_TYPES[target.kind] ?? null;
  const kept = type === null ? null : keptConfig(conf, type);
  if (kept === null) {
    log(`Verbinden: der Zugang des Ziels ${target.name} passt nicht zu seiner Art; das Ziel wird nicht geprüft, seine Dateien werden nicht übernommen`);
    return null;
  }
  if (kept.dropped > 0) log(`Verbinden: aus dem Zugang des Ziels ${target.name} wurden ${kept.dropped} Zeilen weggelassen`);
  return { ...files, 'rclone.conf': kept.text };
}

/** The files into `secrets` as the folder of `id`, an rclone.conf pointed at that folder. */
function writeFiles(secrets: TargetSecrets, id: string, files: Partial<Record<TargetSecretFile, string>>): void {
  for (const [file, text] of Object.entries(files) as [TargetSecretFile, string][]) {
    secrets.write(id, file, file === 'rclone.conf' ? repointedConfig(text, secrets.dir(id)) : text);
  }
}

/**
 * Etappe 7, Design 3.4: a start after „Übernehmen" was cut off between writing the two secrets and the database. The two
 * files that connect wrote go again (no target was taken over); the mark goes in any case. Never throws; logs names.
 */
export function undoCutOffConnect(
  deps: { settings: SettingsStore; targets: Pick<TargetStore, 'list'>; configDir: string }, log: (line: string) => void,
): void {
  try {
    if (deps.settings.get(CONNECT_RESTORING_SETTING) === null) return;
    if (deps.targets.list().length === 0) {
      for (const name of ['backup-password', 'emergency-key']) fs.rmSync(path.join(deps.configDir, 'secrets', name), { force: true });
      log('Verbinden: ein abgebrochenes Übernehmen wurde rückgängig gemacht');
    }
    deps.settings.delete(CONNECT_RESTORING_SETTING);
  } catch (err) {
    log(`Verbinden: ein abgebrochenes Übernehmen ließ sich nicht rückgängig machen: ${nameOf(err)}`);
  }
}

/** The error of a call at the target, answered as POST /api/targets answers it; anything else goes on unchanged. */
function asConnectError(err: unknown, local: boolean, log: (line: string) => void): unknown {
  if (err instanceof ConnectError) return err;
  if (err instanceof ConnectNoBackupError) return new ConnectError('connect_no_backup', 409);
  if (err instanceof TargetError) {
    const field = err.field === undefined ? undefined : (local && err.field === 'path' ? 'location' : err.field);
    return new ConnectError(err.code, TARGET_STATUS[err.code] ?? 409, field === undefined ? {} : { field });
  }
  if (err instanceof SignInError) return new ConnectError(err.code, SIGN_IN_STATUS[err.code]);
  if (err instanceof GoogleSignInError) return new ConnectError(err.code, GOOGLE_SIGN_IN_STATUS[err.code]);
  if (
    err instanceof TimeLimitError || ((err instanceof ResticError || err instanceof RcloneError) && err.kind === 'timed_out')
    || (err instanceof ResticError && err.kind === 'stalled')
  ) {
    log('Verbinden: das Ziel antwortete nicht in der Zeit (timed_out)');
    return new ConnectError('timed_out', 504);
  }
  if (err instanceof ResticError || err instanceof RcloneError) {
    // Never the words of restic or rclone: they can quote an address, a user or a configuration.
    log(`Verbinden: das Ziel ließ sich nicht öffnen: ${err.name} (${err.kind})`);
    return new ConnectError(err.kind === 'not_installed' || err.kind === 'not_found' ? 'internal_error' : 'target_setup_failed', 500);
  }
  if (err instanceof EmergencyKeyMissingError) return new ConnectError('internal_error', 500);
  return err;
}

const expired = (): ConnectError => new ConnectError('connect_expired', 409);
const notAllowed = (): ConnectError => new ConnectError('connect_not_allowed', 409);
const invalid = (field?: string): ConnectError => new ConnectError('invalid_input', 400, field === undefined ? {} : { field });

export function createConnectService(deps: ConnectDeps): ConnectService {
  const limits = deps.limits ?? LIMITS;
  const clock = deps.now ?? (() => new Date());
  const throttle = deps.throttle ?? new LoginThrottle(PER_IP);
  const THROTTLE_KEY = 'connect';
  let session: Session | null = null;
  /** A request of a connect is under way (also one before its session exists): every other one is busy. */
  let working = false;

  function log(line: string): void {
    try {
      deps.log?.(line);
    } catch {
      // A failing log changes no answer.
    }
  }

  function empty(): boolean {
    return !deps.secrets.hasBackupPassword() && deps.targets.list().length === 0 && deps.items.list().length === 0;
  }

  function removeFolder(dir: string): void {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      log(`Verbinden: der vorläufige Ordner ließ sich nicht entfernen: ${nameOf(err)}`);
    }
  }

  function end(): void {
    if (session === null) return;
    removeFolder(session.staging);
    session = null;
  }

  /** The session of `connectId` if it is alive; an expired one goes now. */
  function alive(connectId: unknown): Session | null {
    if (session === null || session.id !== connectId) return null;
    if (!session.working && clock().getTime() - session.lastAt >= CONNECT_IDLE_MS) {
      end();
      return null;
    }
    return session;
  }

  /** One request at a time; the session it works on stays alive while it runs. */
  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (working) throw new ConnectError('busy', 409);
    working = true;
    try {
      return await work();
    } finally {
      working = false;
    }
  }

  async function withSession<T>(connectId: unknown, work: (current: Session) => Promise<T>): Promise<T> {
    if (!empty()) throw notAllowed();
    return exclusive(async () => {
      const current = alive(connectId);
      if (current === null) throw expired();
      current.working = true;
      current.lastAt = clock().getTime();
      try {
        return await work(current);
      } finally {
        current.working = false;
        current.lastAt = clock().getTime();
      }
    });
  }

  function throttled(): void {
    const result = throttle.check(THROTTLE_KEY);
    if (!result.allowed) throw new ConnectError('too_many_attempts', 429, { retryAfterSeconds: result.retryAfterSeconds });
  }

  /** The body of a target as POST /api/targets takes it, parsed by the same parsers. */
  function stagedRequestOf(target: unknown): { request: StagedRequest; signIn: { kind: 'onedrive' | 'gdrive'; id: string } | null } {
    const body = typeof target === 'object' && target !== null && !Array.isArray(target) ? (target as Record<string, unknown>) : null;
    if (body === null) throw invalid('target');
    const kind = body.kind;
    if (kind === 'storagebox' || kind === 'sftp') return { request: { kind: 'remote', input: parseRemoteInput(body) }, signIn: null };
    if (kind === 'onedrive') {
      if (deps.oneDriveSignIns === undefined) throw new TargetError('invalid_input', 'kind');
      const { signInId, ...input } = parseOneDriveInput(body);
      return { request: { kind: 'onedrive', input, signedIn: deps.oneDriveSignIns.signedIn(signInId) }, signIn: { kind, id: signInId } };
    }
    if (kind === 'gdrive') {
      if (deps.googleSignIns === undefined) throw new TargetError('invalid_input', 'kind');
      const { signInId, ...input } = parseGoogleDriveInput(body);
      return { request: { kind: 'gdrive', input, signedIn: deps.googleSignIns.signedIn(signInId) }, signIn: { kind, id: signInId } };
    }
    if (isHandledKind(kind)) return { request: { kind: 'handled', handled: kind, body }, signIn: null };
    if (kind !== undefined && kind !== 'local') throw new TargetError('invalid_input', 'kind');
    const { name, location } = body;
    if (typeof name !== 'string') throw new TargetError('invalid_input', 'name');
    if (typeof location !== 'string' || location.length > PATH_MAX) throw new TargetError('invalid_input', 'path');
    return { request: { kind: 'local', name, location }, signIn: null };
  }

  /** Design 3.3 Schritt 2: the key first when the secret has its form, then as a password. */
  function candidatesOf(secret: string): { kind: 'password' | 'emergency_key'; text: string }[] {
    const candidates: { kind: 'password' | 'emergency_key'; text: string }[] = [];
    const key = normalizeEmergencyKey(secret);
    if (key !== null) candidates.push({ kind: 'emergency_key', text: key });
    try {
      candidates.push({ kind: 'password', text: validateBackupPassword(secret) });
    } catch (err) {
      if (!(err instanceof InvalidBackupPasswordError)) throw err;
    }
    return candidates;
  }

  /** Opens the first target with the candidates in turn (Design 3.3 Schritte 1 to 3), in the connect's folder. */
  async function openFirst(request: StagedRequest, secret: string, staging: string): Promise<{ staged: StagedTarget; kind: Session['secretKind']; text: string }> {
    for (const candidate of candidatesOf(secret)) {
      writePrivateFile(stagedPasswordFile(staging), candidate.text);
      try {
        return { staged: await deps.targetService.openStaged(request, staging), kind: candidate.kind, text: candidate.text };
      } catch (err) {
        if (err instanceof TargetError && err.code === 'target_wrong_password') continue;
        throw err;
      }
    }
    throttle.recordFailure(THROTTLE_KEY);
    log('Verbinden: das Geheimnis öffnet das Ziel nicht');
    throw new ConnectError('connect_wrong_secret', 409);
  }

  /** The newest host of the states that are not the app's settings, and how many there are. */
  async function otherStates(access: RepoAccess, signal: AbortSignal): Promise<{ stateCount: number; newestHost: string | null }> {
    const states = (await deps.restic.listStates(access, [], signal)).filter((state) => !state.tags.includes(APP_SETTINGS_TAGS[0]));
    return { stateCount: states.length, newestHost: states[0]?.host ?? null };
  }

  async function readDocument(
    access: RepoAccess, id: string, kind: Target['kind'], signal: AbortSignal,
  ): Promise<{ document: AppSettingsDocument; tables: Record<string, Record<string, unknown>[]> }> {
    let text: string;
    try {
      text = await deps.restic.readAppSettings(access, id, { maxBytes: CONNECT_DOCUMENT_MAX_BYTES, silenceMs: limits.of('appSettings', kind), signal });
    } catch (err) {
      if (err instanceof AppSettingsTooLargeError) throw new AppSettingsDocumentError('connect_settings_damaged');
      // A reading that went silent (stalled) is a slow line, not a damaged document: 504 timed_out (Minor 6).
      if (
        err instanceof ResticError && err.kind !== 'timed_out' && err.kind !== 'stalled' && err.kind !== 'cancelled'
        && err.kind !== 'not_installed'
      ) {
        // A state without the file, or one restic cannot read: no settings to take.
        log(`Verbinden: die gesicherten Einstellungen ließen sich nicht lesen: ${nameOf(err)}`);
        throw new AppSettingsDocumentError('connect_settings_damaged');
      }
      throw err;
    }
    // Both in one try (names wave 2): a row the database refuses is damage too.
    const document = parseAppSettingsDocument(text);
    const tables = migrateDocumentTables(document);
    return { document, tables };
  }

  /** Design 3.3 Schritt 8: every other target of the document with its stored accesses, one after another. */
  async function checkOthers(current: Session, first: Target, others: Target[], signal: AbortSignal | undefined): Promise<FoundTarget[]> {
    const found: FoundTarget[] = [];
    // The files of the connect's folder: secrets/targets/<id> below secrets/tmp/<connectId>.
    const staged = new TargetSecrets(current.staging);
    const docSecrets = current.document?.secrets.targets ?? {};
    for (const target of others) {
      const files = documentFiles(target, docSecrets[target.id] ?? {}, log);
      if (files === null) {
        found.push({ target, state: 'unreachable', first: false, files: {} });
        continue;
      }
      let state: ConnectTargetState = 'unreachable';
      try {
        writeFiles(staged, target.id, files);
        state = await deps.targetService.checkStaged(target, current.staging, signal);
      } catch (err) {
        log(`Verbinden: ein Ziel der Einstellungen ließ sich nicht prüfen: ${nameOf(err)}`);
      }
      found.push({ target, state, first: false, files });
    }
    return [{ target: first, state: 'reachable', first: true, files: {} }, ...found];
  }

  async function open(request: ConnectRequest, signal?: AbortSignal): Promise<ConnectFound> {
    if (!empty()) throw notAllowed();
    return exclusive(async () => {
      throttled();
      const secret = (request as { secret?: unknown } | null)?.secret;
      const target = (request as { target?: unknown } | null)?.target;
      const local = typeof target === 'object' && target !== null && ((target as { kind?: unknown }).kind ?? 'local') === 'local';
      // A connect before this one, idle, gives way: one connect at a time (Design 3.8).
      end();
      const id = randomUUID();
      const staging = deps.targetSecrets.tmpDir(id);
      let keep = false;
      let signIn: { kind: 'onedrive' | 'gdrive'; id: string } | null = null;
      try {
        if (typeof secret !== 'string' || secret.length > 1024) throw invalid('secret');
        const run = async (): Promise<ConnectFound> => {
          const parsed = stagedRequestOf(target);
          signIn = parsed.signIn;
          const opened = await openFirst(parsed.request, secret, staging);
          throttle.recordSuccess(THROTTLE_KEY);
          return found(id, staging, opened, signal, () => { keep = true; });
        };
        const isGoogle = (parsed: unknown): boolean => typeof parsed === 'object' && parsed !== null && (parsed as { kind?: unknown }).kind === 'gdrive';
        const result = isGoogle(target) && deps.googleSignIns !== undefined ? await deps.googleSignIns.exclusive(run) : await run();
        keep = true;
        // The sign-in is the target's now (its file was copied into the connect's folder): it goes, as after „Ziel anlegen".
        await dropSignIn(signIn);
        return result;
      } catch (err) {
        throw asConnectError(err, local, log);
      } finally {
        if (!keep) {
          if (session?.id === id) session = null;
          removeFolder(staging);
        }
      }
    });
  }

  async function dropSignIn(signIn: { kind: 'onedrive' | 'gdrive'; id: string } | null): Promise<void> {
    if (signIn === null) return;
    try {
      if (signIn.kind === 'onedrive') await deps.oneDriveSignIns?.drop(signIn.id);
      else await deps.googleSignIns?.drop(signIn.id);
    } catch (err) {
      log(`Verbinden: die Anmeldung ließ sich nicht verwerfen: ${nameOf(err)}`);
    }
  }

  /** Steps 4 to 8 after the first target opened; keeps the session for „Ohne Einstellungen" (no settings, damaged). */
  async function found(
    id: string, staging: string, opened: { staged: StagedTarget; kind: Session['secretKind']; text: string },
    signal: AbortSignal | undefined, keepSession: () => void,
  ): Promise<ConnectFound> {
    const { staged } = opened;
    const kind = staged.target.kind;
    const work = limitSignal(limits.of('createTarget', kind), signal);
    const current: Session = {
      id, staging, lastAt: clock().getTime(), working: true, secretKind: opened.kind, secret: opened.text,
      key: opened.kind === 'emergency_key' ? opened.text : null, keyIsNew: false, staged, phase: 'found',
      document: null, tables: null, found: [], newestHost: null, finished: false,
    };
    const settingsStates = await deps.restic.appSettingsStates(staged.access, work);
    if (settingsStates.length === 0) {
      const states = await otherStates(staged.access, work);
      current.phase = 'no_settings';
      current.newestHost = states.newestHost;
      current.working = false;
      session = current;
      keepSession();
      throw new ConnectError('connect_no_settings', 409, { connectId: id, found: states });
    }
    try {
      const read = await readDocument(staged.access, settingsStates[0]!.id, kind, work);
      current.document = read.document;
      current.tables = read.tables;
    } catch (err) {
      if (!(err instanceof AppSettingsDocumentError)) throw err;
      if (err.code === 'connect_settings_newer') {
        throw new ConnectError('connect_settings_newer', 409, err.appVersion === null ? {} : { version: err.appVersion });
      }
      await damaged(current, work, keepSession);
    }
    const document = current.document!;
    const tables = current.tables!;
    const docTargets = targetsOfTables(tables.targets ?? []);
    const first = docTargets.find((target) => target.repoId === staged.target.repoId);
    if (first === undefined) {
      log('Verbinden: das geöffnete Ziel steht nicht in den gesicherten Einstellungen');
      await damaged(current, work, keepSession);
    }
    // The first target as typed (its kind, its place, its settings), under its id and name of the document; typed as
    // another kind than the document holds, its place is the one of the typed kind (Minor 2 of the review).
    const firstTarget: Target = {
      ...first!, kind: staged.target.kind, location: placeOfKind(staged.target, first!.id), settings: staged.target.settings,
    };
    current.found = await checkOthers(current, firstTarget, docTargets.filter((target) => target.id !== first!.id), signal);
    session = current;
    keepSession();
    current.working = false;
    const items = tables.items ?? [];
    const count = (kind: string): number => items.filter((row) => row.kind === kind).length;
    return {
      connectId: id,
      secretKind: current.secretKind,
      savedAt: document.savedAt,
      serverName: document.serverName,
      appVersion: document.appVersion,
      counts: { folders: count('folders'), containers: count('docker'), vms: count('vms'), targets: docTargets.length },
      targets: current.found.map((entry) => ({
        name: entry.target.name, kind: entry.target.kind, place: placeOf(entry.target), first: entry.first, state: entry.state,
      })),
      hostDiffers: document.statesHost !== hostName(deps.serverName),
      newServerName: deps.serverName,
    };
  }

  /** connect_settings_damaged: the session stays for „Ohne Einstellungen weiter", with the host of the newest state. */
  async function damaged(current: Session, signal: AbortSignal, keepSession: () => void): Promise<never> {
    try {
      current.newestHost = (await otherStates(current.staged.access, signal)).newestHost;
    } catch (err) {
      log(`Verbinden: die Stände ließen sich nicht zählen: ${nameOf(err)}`);
    }
    current.phase = 'damaged';
    current.document = null;
    current.tables = null;
    current.working = false;
    session = current;
    keepSession();
    throw new ConnectError('connect_settings_damaged', 409, { connectId: current.id });
  }

  async function key(connectId: string, emergencyKey: unknown): Promise<void> {
    return withSession(connectId, async (current) => {
      if (current.secretKind !== 'password') throw invalid('emergencyKey');
      const normalized = typeof emergencyKey === 'string' ? normalizeEmergencyKey(emergencyKey) : null;
      if (normalized === null) throw invalid('emergencyKey');
      throttled();
      const keyFile = path.join(current.staging, 'key');
      writePrivateFile(keyFile, normalized);
      try {
        const limit = limitSignal(limits.of('repositoryId', current.staged.target.kind));
        await deps.restic.repositoryId({ ...current.staged.access, passwordFile: keyFile }, limit);
      } catch (err) {
        if (err instanceof ResticError && err.kind === 'wrong_password') {
          throttle.recordFailure(THROTTLE_KEY);
          log('Verbinden: der Notfallschlüssel öffnet das Ziel nicht');
          throw new ConnectError('connect_key_wrong', 409);
        }
        throw asConnectError(err, false, log);
      } finally {
        fs.rmSync(keyFile, { force: true });
      }
      throttle.recordSuccess(THROTTLE_KEY);
      current.key = normalized;
      current.keyIsNew = false;
    });
  }

  async function newKey(connectId: string): Promise<{ emergencyKey: string }> {
    return withSession(connectId, async (current) => {
      if (current.secretKind !== 'password') throw invalid('newKey');
      // The same new key on a second ask (a reload of the page), so that what was printed stays the key.
      if (current.key === null || !current.keyIsNew) {
        current.key = generateEmergencyKey();
        current.keyIsNew = true;
      }
      return { emergencyKey: current.key };
    });
  }

  /** Writes the files of every target taken over; gives back the folders it made, to remove them should it fail. */
  function writeTargetFiles(current: Session, firstId: string): string[] {
    const made: string[] = [];
    const staging = new TargetSecrets(current.staging);
    const write = (id: string, files: Partial<Record<TargetSecretFile, string>>): void => {
      if (Object.keys(files).length === 0) return;
      made.push(deps.targetSecrets.dir(id));
      writeFiles(deps.targetSecrets, id, files);
    };
    // The first target: what was typed now (its sign-in, its access), not what the document kept.
    write(firstId, filesOf(staging, current.staged.target.id));
    if (current.phase === 'found') {
      for (const entry of current.found) {
        if (entry.first) continue;
        // As checked at the open: cut to the app's own lines, nothing of a target whose access did not fit (I2).
        write(entry.target.id, entry.files);
      }
    }
    return made;
  }

  /** Design 3.4 Schritte 1, 2, 6, 7: the database in one transaction. */
  function writeDatabase(current: Session, firstId: string, now: Date): void {
    const at = now.toISOString();
    const db = deps.db;
    const staged = current.staged.target;
    db.exec('begin');
    try {
      if (current.phase === 'found') {
        const tables = current.tables!;
        const document = current.document!;
        const firstDoc = current.found.find((entry) => entry.first)!.target;
        for (const table of Object.keys(EXPORT_TABLES)) {
          for (const given of tables[table] ?? []) {
            const row: Record<string, unknown> = { ...given };
            if (table === 'targets') {
              if (row.id === firstDoc.id) {
                row.kind = staged.kind;
                row.settings = JSON.stringify(staged.settings);
                row.location = placeOfKind(staged, firstDoc.id);
              }
              Object.assign(row, {
                next_due_at: null, last_scheduled_at: null, taken_from: document.installId, taken_from_at: at,
                emergency_key_pending: current.keyIsNew ? 1 : 0,
              });
            }
            // Etappe 9 (Design 4 „Verbinden"): as at targets, the due times of a kind are set anew below.
            if (table === 'target_kinds') Object.assign(row, { next_due_at: null, last_scheduled_at: null });
            if (table === 'target_checks') row.created_at = at;
            if (table === 'items') row.enabled = 0;
            if (table === 'notify_channels') row.updated_at = at;
            upsert(db, table, row);
          }
        }
        // Every target has its row of checks (a document always has them; one that lacks it gets the plain one).
        db.prepare('insert into target_checks (target_id, created_at) select id, ? from targets where id not in (select target_id from target_checks)')
          .run(at);
        // The next run of each target anew from its schedule (Design 3.4 Schritt 2), and of each kind with a schedule of
        // its own from that one (Etappe 9, Design 4 „Verbinden"); a damaged one gets none.
        const overall = defaultSchedule(deps.settings);
        const dueOf = (schedule: Schedule | null): string | null =>
          (schedule === null ? null : (nextDue(schedule, now)?.toISOString() ?? null));
        const kinds = new TargetKindStore(db);
        for (const target of deps.targets.list()) {
          deps.targets.setDue(target.id, { nextDueAt: dueOf(effectiveSchedule(target, overall)), lastScheduledAt: null });
          for (const row of kinds.list(target.id)) {
            if (row.schedule === null) continue;
            kinds.setDue(target.id, row.kind, { nextDueAt: dueOf(scheduleOf(row.schedule)), lastScheduledAt: null });
          }
        }
        deps.settings.set(STATES_HOST_SETTING, document.statesHost);
      } else {
        // Design 3.7: the target as „Ziel anlegen" takes over an existing one, nothing else.
        deps.targets.add({
          id: firstId, name: staged.name, kind: staged.kind, ...(isPathKind(staged.kind) ? { location: staged.location } : {}),
          repoId: staged.repoId, settings: staged.settings, uploadLimitMbit: staged.uploadLimitMbit,
        });
        if (current.keyIsNew) deps.targets.setEmergencyKeyPending(firstId, true);
        deps.areas.setDefaultTargets('folders', [firstId]);
        if (!isInternetKind(staged.kind)) {
          deps.areas.setDefaultTargets('docker', [firstId]);
          deps.areas.setDefaultTargets('vms', [firstId]);
        }
        if (current.newestHost !== null) deps.settings.set(STATES_HOST_SETTING, current.newestHost);
      }
      deps.settings.set(EMERGENCY_KEY_CONFIRMED, '1');
      deps.settings.set(FIRST_TARGET_ADDED, '1');
      // Which of the two paths it was: the box after it says different things (and it survives a restart).
      deps.settings.set(CONNECT_HINT_SETTING, current.phase === 'found' ? '0' : CONNECT_HINT_WITHOUT);
      deps.settings.delete(CONNECT_RESTORING_SETTING);
      const items = current.tables?.items ?? [];
      const count = (kind: string): number => items.filter((row) => row.kind === kind).length;
      const runId = deps.runs.add('manual', { kind: 'target', targetId: firstId }, 'connect');
      deps.runs.begin(runId, { itemCount: 0, areas: [] });
      deps.runs.addStep(runId, {
        itemName: null, level: 'info', code: 'connected', detail: null,
        data: {
          savedAt: current.document?.savedAt ?? '', serverName: current.document?.serverName ?? '',
          folders: count('folders'), containers: count('docker'), vms: count('vms'),
          targets: current.phase === 'found' ? current.found.length : 1,
        },
      });
      deps.runs.finish(runId, 'ok', { newBytes: 0, itemCount: 0, areas: [] });
      db.exec('commit');
    } catch (err) {
      db.exec('rollback');
      throw err;
    }
  }

  /** After the database: the Google client and the secrets of the notifications (Design 3.4 Schritt 3). */
  function writeOtherSecrets(document: AppSettingsDocument): void {
    try {
      // A client typed here for the sign-in of the first target stays; otherwise the document's.
      if (document.secrets.googleClient !== null && deps.googleClient.get() === null) deps.googleClient.set(document.secrets.googleClient);
    } catch (err) {
      log(`Verbinden: der Zugang zu Google ließ sich nicht übernehmen: ${nameOf(err)}`);
    }
    try {
      if (document.secrets.notify.emailPassword !== undefined) deps.notifySecrets.set('email-password', document.secrets.notify.emailPassword);
      if (document.secrets.notify.haToken !== undefined) deps.notifySecrets.set('ha-token', document.secrets.notify.haToken);
      if (document.secrets.notify.telegramToken !== undefined) deps.notifySecrets.set('telegram-token', document.secrets.notify.telegramToken);
      for (const name of Object.keys(PUSH_SECRETS) as (keyof typeof PUSH_SECRETS)[]) {
        const secret = document.secrets.notify[name];
        if (secret !== undefined) deps.notifySecrets.set(PUSH_SECRETS[name], secret);
      }
    } catch (err) {
      log(`Verbinden: die Zugänge der Benachrichtigungen ließen sich nicht übernehmen: ${nameOf(err)}`);
    }
  }

  async function finish(connectId: string, options: { withoutSettings: boolean }, now: Date): Promise<ConnectFinished> {
    return withSession(connectId, async (current) => {
      if (options.withoutSettings === (current.phase === 'found')) throw invalid('withoutSettings');
      if (current.key === null) throw invalid('emergencyKey');
      // PD4: connected with the key, the key is the password too.
      const password = current.secretKind === 'password' ? current.secret : current.key;
      const firstId = current.phase === 'found' ? current.found.find((entry) => entry.first)!.target.id : current.staged.target.id;
      // Checked once more right before writing: still empty (another tab may have set up meanwhile).
      if (!empty()) throw notAllowed();
      let made: string[] = [];
      let restored = false;
      try {
        made = writeTargetFiles(current, firstId);
        deps.settings.set(CONNECT_RESTORING_SETTING, now.toISOString());
        deps.secrets.restore(password, current.key);
        restored = true;
        writeDatabase(current, firstId, now);
        current.finished = true;
      } catch (err) {
        for (const dir of made) removeFolder(dir);
        if (restored) {
          for (const file of [deps.secrets.backupPasswordFile(), path.join(path.dirname(deps.secrets.backupPasswordFile()), 'emergency-key')]) {
            fs.rmSync(file, { force: true });
          }
        }
        try {
          deps.settings.delete(CONNECT_RESTORING_SETTING);
        } catch {
          // The next start clears it.
        }
        log(`Verbinden: Übernehmen fehlgeschlagen: ${nameOf(err)}`);
        throw err;
      }
      if (current.document !== null) writeOtherSecrets(current.document);

      // Design 3.4 Schritt 5: a new key into every target reachable now; the others wait (emergency_key_pending).
      const reachableAtOpen = new Map(
        current.phase === 'found' ? current.found.map((entry) => [entry.target.id, entry.state === 'reachable'] as const) : [[firstId, true] as const],
      );
      const answer: ConnectFinished['targets'] = [];
      for (const target of deps.targets.list()) {
        let reachable = reachableAtOpen.get(target.id) ?? false;
        if (current.keyIsNew && reachable) {
          try {
            // The check lays the pending key into a reachable target and clears the mark (TargetService.check).
            reachable = (await deps.targetService.check(target.id)).reachable;
          } catch (err) {
            log(`Verbinden: ein Ziel ließ sich nach dem Übernehmen nicht prüfen: ${nameOf(err)}`);
          }
        }
        answer.push({ id: target.id, name: target.name, reachable });
      }
      try {
        await deps.notifyBaseline?.(now);
      } catch (err) {
        log(`Verbinden: der Grundstand der Benachrichtigungen ließ sich nicht setzen: ${nameOf(err)}`);
      }
      for (const what of ['overview', 'targets', 'runs'] as const) {
        try {
          deps.events?.emit({ type: 'changed', what });
        } catch {
          // The page reads the state again anyway.
        }
      }
      return { targets: answer };
    }).finally(() => {
      // The session ends with its folder once „Übernehmen" has written (also when a later step failed).
      if (session !== null && session.id === connectId && session.finished) end();
    });
  }

  return {
    allowed: (hasSession) => hasSession && empty(),
    hint: () => {
      const value = deps.settings.get(CONNECT_HINT_SETTING);
      if ((value !== '0' && value !== CONNECT_HINT_WITHOUT) || deps.items.list().some((item) => item.enabled)) return false;
      return value === CONNECT_HINT_WITHOUT ? 'without' : true;
    },
    closeHint: () => deps.settings.set(CONNECT_HINT_SETTING, '1'),
    open,
    key,
    newKey,
    finish,
    drop(connectId) {
      if (session !== null && session.id === connectId && !session.working) end();
    },
    sweep(now) {
      if (session !== null && !session.working && now.getTime() - session.lastAt >= CONNECT_IDLE_MS) end();
    },
  };
}
