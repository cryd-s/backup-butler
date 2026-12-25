import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  ApiErrorBody, AreaKind, BrowseResponse, ConnectionTestResponse, FolderEntry, Retention, RunResult, RunStep, Schedule,
  TargetAccessResponse, TargetKindView, TargetView,
} from '../api-types.ts';
import { fileCall } from '../fs/bounded.ts';
import { folderToList, isAppdataShare, isInside, PathError, readSubfolders, stickDirNow } from '../fs/paths.ts';
import { CHECK_PERCENTS, LIMITS, limitSignal, SLOW_FOLDER_LIST_MS, TARGET_LIST_FRESH_MS, TimeLimitError } from '../limits.ts';
import { dueOf } from '../overview/pairs.ts';
import { RcloneError } from '../rclone/client.ts';
import { ResticError } from '../restic/client.ts';
import { checkRule, targetCheckView } from '../runs/check.ts';
import { trialOf } from '../store/trials.ts';
import { cleanUp, cleanUpRule, noteStateCount, recordPruneEnd, type CleanUpEnd } from '../runs/clean-up.ts';
import { YieldTimeoutError } from '../runs/queue.ts';
import { cleanUpHeldBack, resticDetail } from '../runs/runner.ts';
import { AREA_KINDS } from '../runs/scope-areas.ts';
import { nextDue, scheduleOf, sentScheduleOf } from '../schedule/next.ts';
import { defaultSchedule, effectiveSchedule, kindPlan } from '../schedule/target-schedule.ts';
import { EmergencyKeyMissingError } from '../secrets/store.ts';
import type { Item } from '../store/items.ts';
import { retentionOf } from '../store/retention.ts';
import type { TargetKindRow } from '../store/target-kinds.ts';
import type { RemoteSettings, Target } from '../store/targets.ts';
import { parseGoogleDriveInput } from '../targets/google-drive.ts';
import { GoogleSignInError } from '../targets/google-signins.ts';
import { copyFitOf } from '../targets/copy-fit.ts';
import { handlerOf, isHandledKind } from '../targets/kind-handler.ts';
import { isInternetKind, isPathKind, isSignInKind } from '../targets/kinds.ts';
import { parseOneDriveInput } from '../targets/onedrive.ts';
import { SignInError, type SignInErrorCode } from '../targets/onedrive-signins.ts';
import { parseRemoteInput } from '../targets/remote.ts';
import {
  FolderNotCreatedError,
  TargetError,
  type TargetErrorCode,
  type TargetHealth,
} from '../targets/service.ts';
import type { AppDeps } from './app.ts';
import { FIRST_TARGET_ADDED, fieldOf } from './auth-routes.ts';
import { refuseGoogleSignIn, registerGoogleRoutes } from './gdrive-routes.ts';
import { registerOneDriveRoutes } from './onedrive-routes.ts';
import { refuseMissingEmergencyKey } from './setup-routes.ts';

// The session guard protects every route here, and the request header the
// changing ones. Every path from a request is checked against its root in
// fs/paths.ts and targets/service.ts; here only its shape and length.

/** Unexpected errors are logged by name: restic's output and the store's messages stay out of the log. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

/** The longest path taken, as Linux's PATH_MAX; a longer one is refused before it reaches the disk. */
export const PATH_MAX = 4096;

const UNREACHABLE: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null };

/** The rest answer 409. */
const STATUS: Partial<Record<TargetErrorCode, number>> = {
  invalid_input: 400,
  path_not_allowed: 400,
  target_not_on_disk: 400,
  folder_not_here: 400,
  folder_in_target: 400,
  path_not_found: 404,
  not_found: 404,
  folder_exists: 409,
};

/** The form of the id of a sign-in (a UUID), as parseOneDriveInput checks it. */
const SIGN_IN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The status of each code of a sign-in at Microsoft. */
const SIGN_IN_STATUS: Record<SignInErrorCode, number> = {
  signin_not_found: 404,
  signin_wrong_address: 400,
  signin_other_state: 400,
  signin_cancelled: 409,
  signin_code_refused: 409,
  signin_port_busy: 409,
  signin_failed: 500,
  signin_timed_out: 504,
  onedrive_no_drive: 409,
};

/** The longest part of restic's output the log takes. */
const LOGGED_DETAIL = 500;

/** The longest detail a step of the log takes. */
const DETAIL_MAX = 2000;

/** How a clean-up by hand ends in the log. */
interface CleanUpRecord {
  result: RunResult;
  step: Pick<RunStep, 'level' | 'code' | 'data' | 'detail'>;
}

/** What „Jetzt aufräumen" is answered with: the clean-up goes on, or why it does not. */
type CleanUpAnswer =
  | 'started' | 'unreachable' | 'states_missing' | 'target_timed_out' | 'upload_yielding' | 'check_yielding' | 'target_taken_over';

/** A limit in whole seconds, as the log and its entries name it. */
export function secondsOf(limitMs: number): number {
  return Math.round(limitMs / 1000);
}

/**
 * A file access of a request that did not answer in time, or that was refused while too many hang: 504, and one
 * line naming the route.
 */
export function fileAccessTimedOut(
  request: FastifyRequest, reply: FastifyReply, err: TimeLimitError, log: (line: string) => void,
): FastifyReply {
  const route = `${String(request.routeOptions.method)} ${request.routeOptions.url}`;
  log(`Zeitgrenze: Dateizugriff nach ${secondsOf(err.limitMs)} s aufgegeben (${route})`);
  return reply.code(504).send({ error: { code: 'timed_out' } } satisfies ApiErrorBody);
}

/**
 * The folder of a request was listed: one line when that took SLOW_FOLDER_LIST_MS or longer, with the time and how many
 * entries the folder has (`entries`), naming the route. Never a name or a path: what a slow disk is measured by.
 */
export function slowListing(request: FastifyRequest, tookMs: number, entries: number, log: (line: string) => void): void {
  if (tookMs < SLOW_FOLDER_LIST_MS) return;
  const route = `${String(request.routeOptions.method)} ${request.routeOptions.url}`;
  log(`Ordner lesen dauerte lange: ${secondsOf(tookMs)} s für ${entries === 1 ? '1 Eintrag' : `${entries} Einträge`} (${route})`);
}

/** The name, and the kind of a restic error: never a message, never restic's output. */
function errorName(err: unknown): string {
  if (err instanceof ResticError) return `${err.name} (${err.kind})`;
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : `kein Error-Objekt (${typeof err})`;
}

/** Something went wrong around the clean-up: the store, the log, the check's answer. */
function failedOutside(err: unknown, targetName: string): CleanUpRecord {
  return {
    result: 'error',
    step: { level: 'error', code: 'prune_failed', data: { reason: 'other', targetName }, detail: describeError(err).slice(0, DETAIL_MAX) },
  };
}

/**
 * The data as in a run (runner.ts), but a failure is an error here, not a
 * warning: there is no backup it could spoil, the clean-up is all that was asked for.
 */
function recordOf(end: CleanUpEnd, target: Target): CleanUpRecord {
  const targetName = target.name;
  switch (end.kind) {
    case 'done':
      return {
        result: 'ok',
        step: { level: 'info', code: 'pruned', data: { freedBytes: end.freedBytes, durationSeconds: end.durationSeconds, targetName }, detail: null },
      };
    case 'failed': {
      // The unlock or the count ran out of time: its limit with it.
      const data: RunStep['data'] = end.limitMs === undefined
        ? { reason: end.reason, targetName }
        : { reason: end.reason, targetName, limitSeconds: secondsOf(end.limitMs) };
      // restic's words about a target that is not on a path can quote its address: only the code then.
      return { result: 'error', step: { level: 'error', code: 'prune_failed', data, detail: resticDetail(target.kind, end.detail) } };
    }
    case 'unreachable': {
      // The kind lets the log tell a target over the internet to check the connection, not a disk.
      const data: RunStep['data'] = end.limitMs === undefined
        ? { targetName, targetKind: target.kind }
        : { targetName, targetKind: target.kind, reason: 'timed_out', limitSeconds: secondsOf(end.limitMs) };
      return { result: 'error', step: { level: 'error', code: 'prune_unreachable', data, detail: null } };
    }
    case 'states_missing':
      return {
        result: 'error',
        step: { level: 'error', code: 'prune_states_missing', data: { expected: end.expected, found: end.found, targetName }, detail: null },
      };
    case 'stopped':
      // As in a run: what it freed already is gone, no amount is claimed.
      return { result: 'interrupted', step: { level: 'warning', code: 'interrupted', data: {}, detail: null } };
    case 'skipped':
      // The route always goes on after the check: only a stop during the check ends it so. Nothing was called at the target.
      return { result: 'interrupted', step: { level: 'warning', code: 'interrupted', data: {}, detail: null } };
    case 'timed_out':
      // prune may have freed a part: no amount is claimed.
      return {
        result: 'error',
        step: { level: 'error', code: 'prune_timed_out', data: { targetName, limitSeconds: secondsOf(end.limitMs) }, detail: null },
      };
  }
}

/**
 * restic's last line, as the log shows it: control characters and line
 * breaks become spaces, cut to LOGGED_DETAIL characters. restic gets the
 * passwords as files and never prints them; its lines name paths.
 */
function lastLineOf(detail: string): string {
  const lines = detail.split(/\r?\n/).filter((line) => line.trim() !== '');
  return Array.from((lines.at(-1) ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' '))
    .slice(0, LOGGED_DETAIL)
    .join('');
}

/** The service's name for a field, as the request names it. */
const FIELD: Record<NonNullable<TargetError['field']>, string> = {
  name: 'name', path: 'location', host: 'host', port: 'port', user: 'user', password: 'password',
  uploadLimitMbit: 'uploadLimitMbit', kind: 'kind',
  location: 'location', share: 'share', provider: 'provider', endpoint: 'endpoint', region: 'region', bucket: 'bucket',
  accessKeyId: 'accessKeyId', secretAccessKey: 'secretAccessKey',
};

/** The remote form names its folder `path`, as the service does. */
const REMOTE_FIELD = (field: NonNullable<TargetError['field']>): string => field;

/** Where a target is, as the settings show it. */
function placeOf(target: Target): string {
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
 * Design 2.7: another server still writes into the target, and the owner has not confirmed it yet (other_writer_ack
 * empty or older than other_writer_at, compared as times as TargetStore.ackOtherWriter does); null otherwise.
 */
function otherWriterOf(target: Target): { at: string } | null {
  const at = target.otherWriterAt;
  if (at === null) return null;
  const ack = target.otherWriterAck;
  if (ack !== null) {
    const acked = Date.parse(ack);
    if (!Number.isNaN(acked) && !(Date.parse(at) > acked)) return null;
  }
  return { at };
}

/** When a run by schedule first found a USB-Platte missing; null while it was not missed (the store's column, Schema 6). */
function missedAtOf(target: Target): string | null {
  const at = (target as { missedAt?: unknown }).missedAt;
  return typeof at === 'string' ? at : null;
}

/**
 * Etappe 8 (Design 2.7): the user a Storage Box, an SFTP server or a NAS logs in with, as text; every other kind: null.
 * Etappe 10 (Design 1.6): a NAS without login (settings.guest === true) has none either.
 */
function userOf(target: Target): string | null {
  if (target.kind !== 'storagebox' && target.kind !== 'sftp' && target.kind !== 'nas') return null;
  if (isGuestNas(target)) return null;
  const user = (target.settings as { user?: unknown }).user;
  return typeof user === 'string' ? user : null;
}

/** Etappe 10: a NAS or PC without login. */
function isGuestNas(target: Target): boolean {
  return target.kind === 'nas' && (target.settings as { guest?: unknown }).guest === true;
}

function refuse(reply: FastifyReply, code: TargetErrorCode, field?: string): FastifyReply {
  const error: ApiErrorBody['error'] = field === undefined ? { code } : { code, field };
  return reply.code(STATUS[code] ?? 409).send({ error } satisfies ApiErrorBody);
}

/** A sign-in at Microsoft that failed: its code with its status, nothing else. */
function refuseSignIn(reply: FastifyReply, err: SignInError): FastifyReply {
  return reply.code(SIGN_IN_STATUS[err.code]).send({ error: { code: err.code } } satisfies ApiErrorBody);
}

function invalidInput(reply: FastifyReply, field?: string): FastifyReply {
  return refuse(reply, 'invalid_input', field);
}

/** An error of the operating system, such as EACCES, ENAMETOOLONG or ELOOP. */
export function systemErrorCode(err: unknown): string | null {
  const { code, syscall } = (err ?? {}) as { code?: unknown; syscall?: unknown };
  return typeof code === 'string' && typeof syscall === 'string' ? code : null;
}

/**
 * Stands for an own schedule of a kind that cannot be read (stored text that is no schedule): the kind does not follow
 * its target, and nothing runs by plan for it. The page shows „nicht lesbar, bitte neu einstellen" (effectiveSchedule
 * null); its window offers „Eigener" with „Nur von Hand", which keeps exactly that until the owner sets a new one.
 */
const UNREADABLE_OWN: Schedule = { kind: 'manual' };

/**
 * Etappe 9 (Design 5): each kind as it stands in the target, from kindPlan over its row of target_kinds: its own
 * schedule and numbers (null: as the target), what takes effect, its due time, and its entries ticking the target.
 */
function kindsOf(
  target: Target, rows: readonly TargetKindRow[], overall: Schedule | null, ticking: readonly Item[], now: Date,
): Record<AreaKind, TargetKindView> {
  const of = (kind: AreaKind): TargetKindView => {
    const row = rows.find((one) => one.kind === kind) ?? null;
    const plan = kindPlan(target, kind, row, overall);
    const mine = ticking.filter((item) => item.kind === kind);
    return {
      schedule: plan.ownSchedule ? (plan.schedule ?? UNREADABLE_OWN) : null,
      effectiveSchedule: plan.schedule,
      nextDueAt: dueOf({ nextDueAt: plan.nextDueAt }, plan.schedule, now),
      retention: row?.retention ?? null,
      effectiveRetention: plan.retention,
      usedBy: mine.map((item) => item.name),
      ownRetentionItems: mine.filter((item) => item.retention !== null).map((item) => item.name),
    };
  };
  return { folders: of('folders'), docker: of('docker'), vms: of('vms') };
}

/** The earliest of some due times (ISO texts); null when none is set. */
function earliestOf(times: readonly (string | null)[]): string | null {
  let first: string | null = null;
  for (const at of times) if (at !== null && (first === null || Date.parse(at) < Date.parse(first))) first = at;
  return first;
}

/** What PATCH /api/targets/:id changes of a kind: undefined stays, null = as the target (Design 4 „Ändern"). */
type KindChange = { schedule?: Schedule | null; retention?: Retention | null };

/**
 * Checks `kinds` of PATCH /api/targets/:id before anything is written: an object of folders, docker and vms (each
 * optional), each an object of schedule and retention (each optional, null: as the target). A schedule is checked as a
 * person sends it; everyDays keeps the `from` of the kind's own schedule (its own grid). The field of the first fault.
 */
function kindChangesOf(
  sent: unknown, stored: (kind: AreaKind) => TargetKindRow | null, now: Date,
): { changes: Partial<Record<AreaKind, KindChange>> } | { field: string } {
  if (typeof sent !== 'object' || sent === null || Array.isArray(sent)) return { field: 'kinds' };
  const given = sent as Record<string, unknown>;
  if (Object.keys(given).some((key) => !(AREA_KINDS as readonly string[]).includes(key))) return { field: 'kinds' };
  const changes: Partial<Record<AreaKind, KindChange>> = {};
  for (const kind of AREA_KINDS) {
    const part = given[kind];
    if (part === undefined) continue;
    if (typeof part !== 'object' || part === null || Array.isArray(part)) return { field: 'kinds' };
    const fields = part as Record<string, unknown>;
    if (Object.keys(fields).some((key) => key !== 'schedule' && key !== 'retention')) return { field: 'kinds' };
    const change: KindChange = {};
    if (fields.schedule !== undefined) {
      if (fields.schedule === null) change.schedule = null;
      else {
        const own = stored(kind)?.schedule ?? null;
        const schedule = sentScheduleOf(fields.schedule, own === null ? null : scheduleOf(own), now);
        if (schedule === null) return { field: `kinds.${kind}.schedule` };
        change.schedule = schedule;
      }
    }
    if (fields.retention !== undefined) {
      if (fields.retention === null) change.retention = null;
      else {
        const retention = retentionOf(fields.retention);
        if (retention === null) return { field: `kinds.${kind}.retention` };
        change.retention = retention;
      }
    }
    changes[kind] = change;
  }
  return { changes };
}

export function registerTargetRoutes(app: FastifyInstance, deps: AppDeps, log: (line: string) => void): void {
  const limits = deps.limits ?? LIMITS;

  /** The line of a check that threw: only its name (check never throws for a known target). */
  const checkFailed = (err: unknown): void => log(`Ziel ließ sich nicht prüfen: ${err instanceof Error ? err.name : typeof err}`);

  /**
   * The target as the settings show it, after a check: shared with the other requests while one is out, and refused
   * while too many file accesses hang; `fresh`: a check of its own, for a target just set up; `known`: the result of a
   * check this request has made already, which is not made again. Its time is now, and no check is out for the view.
   */
  async function viewOf(target: Target, fresh = false, known?: TargetHealth): Promise<TargetView> {
    let health: TargetHealth;
    try {
      health = known ?? await (fresh ? deps.targetService.check(target.id) : deps.targetService.checkShared(target.id));
    } catch (err) {
      // check never throws for a known target; should it all the same, only this one is shown as not reachable.
      checkFailed(err);
      health = UNREACHABLE;
    }
    return viewFrom(target, health, new Date().toISOString(), false);
  }

  /**
   * Etappe 13 (A3): the target as GET /api/targets shows it, at once from what the last check found (knownHealth); one
   * older than TARGET_LIST_FRESH_MS (or dated after now: a clock set back) starts a shared check, which the answer does
   * not wait for, unless one is out already. A target never checked waits for its shared check, as before. `checking`:
   * a shared check of the target is out after that.
   */
  async function listViewOf(target: Target): Promise<TargetView> {
    const service = deps.targetService;
    const known = service.knownHealth(target.id);
    if (known === null) {
      let health: TargetHealth;
      try {
        health = await service.checkShared(target.id);
      } catch (err) {
        checkFailed(err);
        health = UNREACHABLE;
      }
      // The time of the check just made; none when it was refused before it reached the target (not noted).
      const at = service.knownHealth(target.id)?.at;
      return viewFrom(target, health, at === undefined ? null : new Date(at).toISOString(), service.checkingNow(target.id));
    }
    const age = Date.now() - known.at;
    if ((age > TARGET_LIST_FRESH_MS || age < 0) && !service.checkingNow(target.id)) {
      try {
        service.checkShared(target.id).catch(checkFailed);
      } catch (err) {
        checkFailed(err);
      }
    }
    return viewFrom(target, known.health, new Date(known.at).toISOString(), service.checkingNow(target.id));
  }

  /** The view of `target` with `health`, found by the check made at `checkedAt`; `checking`: a check of it is out. */
  function viewFrom(target: Target, health: TargetHealth, checkedAt: string | null, checking: boolean): TargetView {
    const now = new Date();
    const overall = defaultSchedule(deps.settings);
    // Stored text that is no schedule gives null for both (the text stays in the database).
    const own = target.schedule === null ? null : scheduleOf(target.schedule);
    const effective = effectiveSchedule(target, overall);
    // Folders, containers and VMs all tick targets.
    const folders = deps.items.list().filter((item) => item.kind === 'folders' || item.kind === 'docker' || item.kind === 'vms');
    const ticking = folders.filter((item) => item.targetIds.includes(target.id));
    const rows = deps.pairs.ofTarget(target.id);
    // The measurement of the pair that made progress last.
    let measured: number | null = null;
    let measuredAt = Number.NEGATIVE_INFINITY;
    for (const row of rows) {
      const at = row.upload?.progressAt == null ? Number.NaN : Date.parse(row.upload.progressAt);
      if (!Number.isNaN(at) && at > measuredAt) {
        measuredAt = at;
        measured = row.upload?.rateBytesPerSecond ?? null;
      }
    }
    const auth = (target.settings as Partial<RemoteSettings>).auth;
    // F2: the sign-in is what the check of the view found (this request's, or the last one: Etappe 13), then what the
    // target says now (the list was read before the check, which may have set it); a target never checked counts as
    // signed in. Spec G11: a client Google refuses, from that check alone and only at Google Drive (never stored); it is
    // never 'ok', and a new sign-in would not help.
    const signin: TargetView['signin'] = !isSignInKind(target.kind) ? undefined
      : target.kind === 'gdrive' && health.problem === 'client_refused' ? 'client_refused'
        : health.problem === 'signin_expired' || deps.targets.get(target.id)?.signin === 'expired' ? 'expired' : 'ok';
    // Etappe 9 (Design 5): each kind with its own and its effective schedule and numbers in this target.
    const kinds = kindsOf(target, deps.targetKinds.list(target.id), overall, ticking, now);
    // The next run of the target is the earliest of its kinds: with an own schedule a kind runs in its own takt, and the
    // target's own due time (which the scheduler keeps moving even when every kind has its own) belongs to no run then.
    const nextDueAt = earliestOf(AREA_KINDS.map((kind) => kinds[kind].nextDueAt));
    return {
      id: target.id,
      name: target.name,
      kind: target.kind,
      ...(signin === undefined ? {} : { signin }),
      place: placeOf(target),
      createdAt: target.createdAt,
      usedBytes: target.usedBytes,
      lastPrunedAt: target.lastPrunedAt,
      freeBytes: health.freeBytes,
      totalBytes: health.totalBytes,
      reachable: health.reachable,
      checkedAt,
      checking,
      inUse: ticking.length > 0,
      auth: auth === 'key' || auth === 'password' ? auth : null,
      schedule: own,
      effectiveSchedule: effective,
      nextDueAt,
      retention: target.retention,
      uploadLimitMbit: target.uploadLimitMbit,
      takesUploadLimit: isInternetKind(target.kind),
      measuredBytesPerSecond: measured,
      usedBy: ticking.map((item) => item.name),
      ownRetentionItems: ticking.filter((item) => item.retention !== null).map((item) => item.name),
      olderStatesOf: folders
        .filter((item) => !item.targetIds.includes(target.id) && rows.some((row) => row.itemId === item.id && row.lastSuccessAt !== null))
        .map((item) => item.name),
      ...(target.kind === 'usb' ? { missedAt: missedAtOf(target) } : {}),
      copyFit: copyFitOf(target, deps.items.list(), deps.targets.list(), (id) => deps.targets.chunkerPolynomial(id)),
      // Etappe 7 (Design 2.9, 4.8, N6): as the store holds them; another writer only while it is not confirmed.
      appSettingsSavedAt: target.appSettingsSavedAt,
      takenOverAt: target.takenOverAt,
      takeBackPending: target.takeBackPending,
      otherWriter: otherWriterOf(target),
      check: targetCheckView(target, deps.targets.check(target.id), trialOf(deps.settings, target.id)),
      // Etappe 8 (Design 2.7): fills „Zugang ändern" beforehand; never a password, never the S3 key.
      user: userOf(target),
      // Etappe 10 (Design 1.6): only a NAS without login has the key.
      ...(isGuestNas(target) ? { guest: true as const } : {}),
      kinds,
    };
  }

  // Side by side: a target never checked waits for a slow disk or for restic; every other one answers at once.
  app.get('/api/targets', NAMED_ERRORS, async (): Promise<TargetView[]> =>
    Promise.all(deps.targets.list().map((target) => listViewOf(target))));

  /**
   * The first target there is: every folder, container and VM without one ticks it, and it is what the next entry ticks
   * beforehand. A container or a VM does not tick a target over the internet by itself: that needs the owner's word on how long
   * the first upload keeps it stopped (ED7).
   */
  function tickFirstTarget(target: Target): void {
    if (deps.targets.list().length !== 1) return;
    const containersToo = !isInternetKind(target.kind);
    for (const item of deps.items.list()) {
      if ((item.kind === 'folders' || ((item.kind === 'docker' || item.kind === 'vms') && containersToo)) && item.targetIds.length === 0) {
        deps.items.update(item.id, { targetIds: [target.id] });
      }
    }
    deps.areas.setDefaultTargets('folders', [target.id]);
    if (containersToo) {
      deps.areas.setDefaultTargets('docker', [target.id]);
      deps.areas.setDefaultTargets('vms', [target.id]);
    }
  }

  /**
   * The answer to an error of a call to a target over the internet. What restic or rclone printed can quote an address, a
   * user name or a configuration: it is never logged and never answered; the log names the error and its kind only.
   * Only with `resticLine` (a USB-Platte: a folder on a disk, as a local folder) restic's last line goes into the log, as
   * the route of a local folder logs it; it names paths and no secret.
   */
  function answerRemoteFailure(
    reply: FastifyReply, request: FastifyRequest, err: unknown, doing: string, resticLine = false,
  ): FastifyReply {
    if (err instanceof SignInError) return refuseSignIn(reply, err);
    if (err instanceof EmergencyKeyMissingError) return refuseMissingEmergencyKey(request, reply, err, log);
    if (err instanceof TargetError) return refuse(reply, err.code, err.field === undefined ? undefined : REMOTE_FIELD(err.field));
    if (err instanceof TimeLimitError || ((err instanceof ResticError || err instanceof RcloneError) && err.kind === 'timed_out')) {
      logLine(`Ziel ließ sich nicht ${doing}: timed_out`);
      return reply.code(504).send({ error: { code: 'timed_out' } } satisfies ApiErrorBody);
    }
    if (err instanceof ResticError || err instanceof RcloneError) {
      logLine(resticLine && err instanceof ResticError
        ? `Ziel ließ sich nicht ${doing}: ${err.kind}, ${lastLineOf(err.detail)}`
        : `Ziel ließ sich nicht ${doing}: ${err.name} (${err.kind})`);
      // A program that is missing says nothing about the target: the general answer, the log says what.
      const code = err.kind === 'not_installed' || err.kind === 'not_found' ? 'internal_error' : 'target_setup_failed';
      return reply.code(500).send({ error: { code } } satisfies ApiErrorBody);
    }
    throw err;
  }

  /**
   * The answer to a failure of a route of OneDrive. A sign-in can end between `signedIn` and the moment the service reads
   * its file (the add waits behind another, the 15 minutes run out, another tab starts a sign-in): the service then fails
   * with a plain Error. When `signInId` is gone now, the owner is told so; any other unexpected error goes on to NAMED_ERRORS.
   */
  function answerOneDriveFailure(
    reply: FastifyReply, request: FastifyRequest, err: unknown, doing: string, signInId?: string,
  ): FastifyReply {
    try {
      // The folder looked unreachable because the sign-in's file went with the sign-in, not because of the connection.
      if (signInId !== undefined && err instanceof TargetError && err.code === 'onedrive_unreachable' && signInGone(signInId)) {
        return refuseSignIn(reply, new SignInError('signin_not_found'));
      }
      return answerRemoteFailure(reply, request, err, doing);
    } catch (unexpected) {
      if (signInId !== undefined && signInGone(signInId)) {
        // The error is hidden behind the answer: its name stays in the log, never its message.
        logLine(`Ziel ließ sich nicht ${doing}: ${errorName(unexpected)}`);
        return refuseSignIn(reply, new SignInError('signin_not_found'));
      }
      throw unexpected;
    }
  }

  /** The target stands: a sign-in that cannot be dropped changes no answer (it is forgotten after its keep time). */
  async function dropSignIn(signInId: string): Promise<void> {
    try {
      await deps.oneDriveSignIns.drop(signInId);
    } catch (err) {
      logLine(`Anmeldung bei Microsoft ließ sich nicht verwerfen: ${errorName(err)}`);
    }
  }

  function signInGone(signInId: string): boolean {
    try {
      deps.oneDriveSignIns.signedIn(signInId);
      return false;
    } catch (err) {
      return err instanceof SignInError && err.code === 'signin_not_found';
    }
  }

  /** True when the sign-in at Google `signInId` is no longer there (dropped, replaced, its time ran out). */
  function googleSignInGone(signInId: string): boolean {
    try {
      deps.googleSignIns.signedIn(signInId);
      return false;
    } catch (err) {
      return err instanceof GoogleSignInError && err.code === 'gdrive_signin_not_found';
    }
  }

  /**
   * The answer to a failure of a route that uses a sign-in at Google (F35). The sign-in can end while it is used: another
   * tab starts a new one, or its time runs out; GoogleSignIns then removes its folder, and rclone or the service fail on
   * the file that went with it (a folder that looks unreachable, a plain Error of the service, a limit). So after ANY
   * failure: when `signInId` is gone now, that is the answer. An error that has no answer of its own keeps its name in
   * the log; nothing of its message. Otherwise a sign-in's code with its status, then as every target over the internet.
   */
  function answerGoogleFailure(
    reply: FastifyReply, request: FastifyRequest, err: unknown, doing: string, signInId?: string,
  ): FastifyReply {
    if (signInId !== undefined && googleSignInGone(signInId)) {
      if (!(err instanceof GoogleSignInError) && !(err instanceof TargetError)) logLine(`Ziel ließ sich nicht ${doing}: ${errorName(err)}`);
      return refuseGoogleSignIn(reply, 'gdrive_signin_not_found');
    }
    if (err instanceof GoogleSignInError) return refuseGoogleSignIn(reply, err.code);
    return answerRemoteFailure(reply, request, err, doing);
  }

  /** The target stands: a sign-in that cannot be dropped changes no answer (it is forgotten after its keep time). */
  async function dropGoogleSignIn(signInId: string): Promise<void> {
    try {
      await deps.googleSignIns.drop(signInId);
    } catch (err) {
      logLine(`Anmeldung bei Google ließ sich nicht verwerfen: ${errorName(err)}`);
    }
  }

  /**
   * A target in Google Drive, from a finished sign-in; the sign-in is dropped only once the target is made. From the
   * sign-in's file to the drop one at a time with saving the client (exclusive): the target is made while the stored
   * client is the one its sign-in was started with, and a save that comes meanwhile sees it in the list.
   */
  async function addGoogleDriveTarget(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const made = await deps.googleSignIns.exclusive(async (): Promise<{ target: Target } | { refused: FastifyReply }> => {
      let target: Target;
      let signInId: string | undefined;
      try {
        const { signInId: id, ...input } = parseGoogleDriveInput(request.body);
        signInId = id;
        target = await deps.targetService.addGoogleDrive(input, deps.googleSignIns.signedIn(id));
      } catch (err) {
        return { refused: answerGoogleFailure(reply, request, err, 'anlegen', signInId) };
      }
      await dropGoogleSignIn(signInId);
      return { target };
    });
    if ('refused' in made) return made.refused;
    const { target } = made;
    deps.settings.set(FIRST_TARGET_ADDED, '1');
    tickFirstTarget(target);
    return reply.code(201).send(await viewOf(target, true));
  }

  /** A target in OneDrive, from a finished sign-in; the sign-in is dropped only once the target is made. */
  async function addOneDriveTarget(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    let target: Target;
    let signInId: string | undefined;
    try {
      const { signInId: id, ...input } = parseOneDriveInput(request.body);
      signInId = id;
      target = await deps.targetService.addOneDrive(input, deps.oneDriveSignIns.signedIn(id));
    } catch (err) {
      return answerOneDriveFailure(reply, request, err, 'anlegen', signInId);
    }
    await dropSignIn(signInId);
    deps.settings.set(FIRST_TARGET_ADDED, '1');
    tickFirstTarget(target);
    return reply.code(201).send(await viewOf(target, true));
  }

  /**
   * A target of a kind with a handler (usb, nas, s3; kind-handler.ts). Not offered: invalid_input at `kind`, as before.
   * Its failures are answered as those of every target over the internet: codes only, never a text of restic or rclone.
   * The log of a USB-Platte alone takes restic's last line, as a local folder's does (a disk Unraid mounted read-only);
   * never that of a NAS or S3, whose text can name the device, a user or a configuration.
   */
  async function addKindTarget(kind: unknown, request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    let target: Target;
    try {
      target = await deps.targetService.addKind(kind, request.body);
    } catch (err) {
      return answerRemoteFailure(reply, request, err, 'anlegen', kind === 'usb');
    }
    deps.settings.set(FIRST_TARGET_ADDED, '1');
    tickFirstTarget(target);
    return reply.code(201).send(await viewOf(target, true));
  }

  /** A target over SFTP: the Storage Box or any SFTP server. */
  async function addRemoteTarget(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    let added: { target: Target; keyFallback: boolean };
    try {
      added = await deps.targetService.addRemote(parseRemoteInput(request.body));
    } catch (err) {
      return answerRemoteFailure(reply, request, err, 'anlegen');
    }
    deps.settings.set(FIRST_TARGET_ADDED, '1');
    tickFirstTarget(added.target);
    return reply.code(201).send({ ...(await viewOf(added.target, true)), keyFallback: added.keyFallback });
  }

  // „Verbindung testen" before the target is made: the same form. It can be pressed before a name is typed; the name is
  // filled in for the service, and nothing is stored.
  app.post('/api/targets/test', NAMED_ERRORS, async (request, reply) => {
    const typed = fieldOf(request.body, 'name');
    const unnamed = typed === undefined || typed === null || (typeof typed === 'string' && typed.trim() === '');
    const form = typeof request.body === 'object' && request.body !== null ? request.body : {};
    const body = unnamed ? { ...form, name: 'Verbindungstest' } : request.body;
    const kind = fieldOf(request.body, 'kind');
    try {
      const result = isHandledKind(kind)
        ? await deps.targetService.testKind(kind, body)
        : await deps.targetService.testConnection(parseRemoteInput(body));
      if (!result.ok) return refuse(reply, result.code);
      return reply.send({ folder: result.folder, freeBytes: result.freeBytes, totalBytes: result.totalBytes } satisfies ConnectionTestResponse);
    } catch (err) {
      return answerRemoteFailure(reply, request, err, 'prüfen');
    }
  });

  // The public key the app placed for a target, for the person who wants to see it. Never the private one.
  app.get('/api/targets/:id/public-key', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    let publicKey: string | null;
    try {
      publicKey = deps.targetService.publicKey(id);
    } catch (err) {
      if (!(err instanceof TargetError)) throw err;
      return refuse(reply, err.code);
    }
    if (publicKey === null) return refuse(reply, 'not_found');
    return { publicKey };
  });

  app.post('/api/targets', NAMED_ERRORS, async (request, reply) => {
    const kind = fieldOf(request.body, 'kind');
    if (kind === 'storagebox' || kind === 'sftp') return addRemoteTarget(request, reply);
    if (kind === 'onedrive') return addOneDriveTarget(request, reply);
    if (kind === 'gdrive') return addGoogleDriveTarget(request, reply);
    if (isHandledKind(kind)) return addKindTarget(kind, request, reply);
    if (kind !== undefined && kind !== 'local') return invalidInput(reply, 'kind');
    const name = fieldOf(request.body, 'name');
    const location = fieldOf(request.body, 'location');
    if (typeof name !== 'string') return invalidInput(reply, 'name');
    if (typeof location !== 'string' || location.length > PATH_MAX) return invalidInput(reply, 'location');
    let target: Target;
    try {
      target = await deps.targetService.addLocal(name, location);
    } catch (err) {
      // The service asks for the key file before it looks into the folder or writes anything: nothing was made.
      if (err instanceof EmergencyKeyMissingError) return refuseMissingEmergencyKey(request, reply, err, log);
      // A file access or the restic part ran out of time: nothing was stored; what restic made by then stays in the
      // folder for the next try to take over or refuse.
      if (err instanceof TimeLimitError || (err instanceof ResticError && err.kind === 'timed_out')) {
        log('Ziel ließ sich nicht anlegen: timed_out');
        return reply.code(504).send({ error: { code: 'timed_out' } } satisfies ApiErrorBody);
      }
      if (err instanceof ResticError) {
        log(`Ziel ließ sich nicht anlegen: ${err.kind}, ${lastLineOf(err.detail)}`);
        // A missing program says nothing about the folder: the general answer, the log says what.
        // Otherwise setting up or taking over failed in restic: a full disk, no permission, a lock.
        const code = err.kind === 'not_installed' ? 'internal_error' : 'target_setup_failed';
        return reply.code(500).send({ error: { code } } satisfies ApiErrorBody);
      }
      if (!(err instanceof TargetError)) throw err;
      return refuse(reply, err.code, err.field === undefined ? undefined : FIELD[err.field]);
    }
    deps.settings.set(FIRST_TARGET_ADDED, '1');
    tickFirstTarget(target);
    // The set-up has just opened the target and noted what it found (noteSetUp): a check of its own would have restic
    // open it twice more, a second or two the person at the form waits for. Without a note, the check as before.
    return reply.code(201).send(await viewOf(target, true, deps.targetService.knownHealth(target.id)?.health));
  });

  // „Neu anmelden": a finished sign-in for a target in OneDrive or in Google Drive, each at its own service. Only the
  // same drive (OneDrive) or a sign-in that sees the target's folder once (Google Drive) is taken (the service says so);
  // the answer is the target's view from the check the service made, not from a second one.
  app.post('/api/targets/:id/signin', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    const target = deps.targets.get(id);
    if (target === null) return refuse(reply, 'not_found');
    if (!isSignInKind(target.kind)) return invalidInput(reply);
    const sent = fieldOf(request.body, 'signInId');
    // As the add: an id that is none is a wrong input, not a sign-in that is gone.
    if (typeof sent !== 'string' || !SIGN_IN_ID.test(sent)) return invalidInput(reply);
    const signInId = sent;
    let health: TargetHealth;
    if (target.kind === 'gdrive') {
      // As the add: one at a time with saving the client, from the sign-in's file to the drop.
      const signedInAgain = await deps.googleSignIns.exclusive(async (): Promise<{ health: TargetHealth } | { refused: FastifyReply }> => {
        let checked: TargetHealth;
        try {
          checked = await deps.targetService.reSignInGoogle(id, deps.googleSignIns.signedIn(signInId));
        } catch (err) {
          return { refused: answerGoogleFailure(reply, request, err, 'anmelden', signInId) };
        }
        await dropGoogleSignIn(signInId);
        return { health: checked };
      });
      if ('refused' in signedInAgain) return signedInAgain.refused;
      return reply.send(await viewOf(target, true, signedInAgain.health));
    }
    try {
      health = await deps.targetService.reSignIn(id, deps.oneDriveSignIns.signedIn(signInId));
    } catch (err) {
      return answerOneDriveFailure(reply, request, err, 'anmelden', signInId);
    }
    await dropSignIn(signInId);
    return reply.send(await viewOf(target, true, health));
  });

  registerOneDriveRoutes(app, deps, NAMED_ERRORS, answerOneDriveFailure);
  registerGoogleRoutes(app, deps, NAMED_ERRORS, answerGoogleFailure, log);

  // What of a target can be changed: its upload limit (over the internet only), its own rhythm or the overall one, and its
  // numbers of states to keep. Everything sent is checked before anything is stored. The limit is stored at once and a
  // backup under way to it starts anew with the new value once the queue has had its quiet time (no check of the target;
  // a clean-up under way keeps the limit it began with). A real change of the effective rhythm sets the due time anew.
  app.patch('/api/targets/:id', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    const target = deps.targets.get(id);
    if (target === null) return refuse(reply, 'not_found');
    const mbit = fieldOf(request.body, 'uploadLimitMbit');
    const sentSchedule = fieldOf(request.body, 'schedule');
    const sentRetention = fieldOf(request.body, 'retention');
    const checkPercent = fieldOf(request.body, 'checkPercent');
    const sentKinds = fieldOf(request.body, 'kinds');
    if (mbit === undefined && sentSchedule === undefined && sentRetention === undefined && checkPercent === undefined && sentKinds === undefined) {
      return invalidInput(reply, 'uploadLimitMbit');
    }
    // Design 4.7, PD25: only 1, 2, 5, 10 or 20 (the store throws for any other).
    if (checkPercent !== undefined && !(CHECK_PERCENTS as readonly unknown[]).includes(checkPercent)) return invalidInput(reply, 'checkPercent');

    if (mbit !== undefined) {
      const valid = mbit === null || (typeof mbit === 'number' && Number.isInteger(mbit) && mbit >= 1 && mbit <= 10_000);
      if (!valid || !isInternetKind(target.kind)) return invalidInput(reply, 'uploadLimitMbit');
    }
    const now = new Date();
    // null follows the overall schedule; a schedule is checked as a person sends it (everyDays without `from`).
    let schedule: Schedule | null | undefined;
    if (sentSchedule !== undefined) {
      const stored = target.schedule === null ? null : scheduleOf(target.schedule);
      schedule = sentSchedule === null ? null : sentScheduleOf(sentSchedule, stored, now);
      if (sentSchedule !== null && schedule === null) return invalidInput(reply, 'schedule');
    }
    const retention = sentRetention === undefined ? undefined : retentionOf(sentRetention);
    if (retention === null) return invalidInput(reply, 'retention');
    // Etappe 9 (Design 4 „Ändern"): the kinds are checked too before anything is written.
    let kinds: Partial<Record<AreaKind, KindChange>> = {};
    if (sentKinds !== undefined) {
      const checked = kindChangesOf(sentKinds, (kind) => deps.targetKinds.get(id, kind), now);
      if ('field' in checked) return invalidInput(reply, checked.field);
      kinds = checked.changes;
    }

    // One savepoint (R15): a write that throws leaves the target and every kind as before.
    deps.targetKinds.inSavepoint('patch_target', () => {
      if (mbit !== undefined) deps.targets.setUploadLimit(id, mbit as number | null);
      if (retention !== undefined) deps.targets.setRetention(id, retention);
      if (checkPercent !== undefined) deps.targets.setCheckPercent(id, checkPercent as (typeof CHECK_PERCENTS)[number]);
      if (schedule !== undefined) {
        const overall = defaultSchedule(deps.settings);
        const before = effectiveSchedule(target, overall);
        const after = effectiveSchedule({ schedule }, overall);
        const changed = JSON.stringify(before) !== JSON.stringify(after);
        const due = changed ? (after === null ? null : (nextDue(after, now)?.toISOString() ?? null)) : target.nextDueAt;
        deps.targets.setSchedule(id, schedule, due);
      }
      // A kind with a schedule of its own afterwards gets a due time of its own when that schedule changed or the row had
      // none (its takt, Design 4); a changed target or overall schedule leaves it alone (only the target's due time moves).
      for (const kind of AREA_KINDS) {
        const change = kinds[kind];
        if (change === undefined) continue;
        const row = deps.targetKinds.get(id, kind);
        const own = row?.schedule ?? null;
        const before = own === null ? null : scheduleOf(own);
        const after = change.schedule === undefined ? before : change.schedule;
        let due: string | null | undefined;
        if (after !== null && (JSON.stringify(before) !== JSON.stringify(after) || row?.nextDueAt == null)) {
          due = nextDue(after, now)?.toISOString() ?? null;
        }
        deps.targetKinds.set(id, kind, change, due);
      }
    });
    if (mbit !== undefined) deps.queue.limitChanged(id);
    deps.events.emit({ type: 'changed', what: 'targets' });
    if (schedule !== undefined || Object.keys(kinds).length > 0) deps.events.emit({ type: 'changed', what: 'overview' });
    return reply.send({ cleanUpRunning: deps.events.current()?.cleanUpTarget?.id === id });
  });

  /**
   * The code a failure of „Zugang ändern" is answered with, as answerRemoteFailure answers it; null for an error that has
   * no answer of its own (it goes on to NAMED_ERRORS).
   */
  function accessFailureCode(err: unknown): string | null {
    if (err instanceof TargetError) return err.code;
    if (err instanceof TimeLimitError || ((err instanceof ResticError || err instanceof RcloneError) && err.kind === 'timed_out')) return 'timed_out';
    if (err instanceof ResticError || err instanceof RcloneError) {
      return err.kind === 'not_installed' || err.kind === 'not_found' ? 'internal_error' : 'target_setup_failed';
    }
    return null;
  }

  // „Zugang ändern" (Etappe 8, Design 2.3): new user and password of a Storage Box, an SFTP server or a NAS, a new access
  // key of an S3 store; stored only once restic opens the same backup with them (TargetService.changeAccess). Checked in
  // this order: not_found, invalid_input at its field, backup_password_required, then the exclusive work of the target
  // (busy, upload_yielding, check_yielding), then the answers of the service. The log names the id and the code only.
  app.put('/api/targets/:id/access', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      deps.targetService.accessChangeOf(id, request.body);
    } catch (err) {
      if (!(err instanceof TargetError)) throw err;
      // An id that is none is not repeated in the log.
      if (err.code !== 'not_found') logLine(`Zugang des Ziels ${id} nicht geändert: ${err.code}`);
      return refuse(reply, err.code, err.field === undefined ? undefined : REMOTE_FIELD(err.field));
    }
    // Design 2.4, QD8: no backup, restore or check at the target while its access changes.
    const work = deps.queue.exclusive((signal) => deps.targetService.changeAccess(id, request.body, signal), { targetIds: [id] });
    if (work === null) {
      logLine(`Zugang des Ziels ${id} nicht geändert: busy`);
      return reply.code(409).send({ error: { code: 'busy' } } satisfies ApiErrorBody);
    }
    let done: { target: Target; keyFallback: boolean; userChanged: boolean };
    try {
      done = await work;
    } catch (err) {
      // A first upload, or a part of a check, that did not make room in time (S5, Design 4.6): the work never ran.
      if (err instanceof YieldTimeoutError) {
        const code = err.by === 'check' ? 'check_yielding' : 'upload_yielding';
        logLine(`Zugang des Ziels ${id} nicht geändert: ${code}`);
        return reply.code(409).send({ error: { code } } satisfies ApiErrorBody);
      }
      logLine(`Zugang des Ziels ${id} nicht geändert: ${accessFailureCode(err) ?? 'internal_error'}`);
      return answerRemoteFailure(reply, request, err, 'ändern');
    }
    logLine(`Zugang des Ziels ${id} geändert`);
    for (const what of ['targets', 'overview'] as const) deps.events.emit({ type: 'changed', what });
    // The service proved the target reachable a moment ago: no second login for the answer; the space as last stored.
    const known: TargetHealth = { reachable: true, freeBytes: done.target.freeBytes, totalBytes: done.target.totalBytes };
    return reply.send({
      target: await viewOf(done.target, false, known), keyFallback: done.keyFallback, userChanged: done.userChanged,
    } satisfies TargetAccessResponse);
  });

  app.delete('/api/targets/:id', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      deps.targetService.remove(id);
    } catch (err) {
      if (!(err instanceof TargetError)) throw err;
      return refuse(reply, err.code);
    }
    // Who keeps something of the target lets it go now (Etappe 13: the file lists of its states and a walk at work).
    deps.events.emit({ type: 'changed', what: 'targets' });
    return reply.code(204).send();
  });

  /** One line; never throws. */
  function logLine(line: string): void {
    try {
      log(line.replace(/\s+/g, ' '));
    } catch {
      // Nothing is left to tell.
    }
  }

  /**
   * Measures the space the target takes now, the old value stays when that
   * fails; and counts its states, which only raises the number it should hold.
   * Each within its limit; `stop` ends both.
   */
  async function storeUsedBytes(target: Target, stop: AbortSignal): Promise<void> {
    const repo = deps.targetService.access(target);
    try {
      const used = await deps.resticClient.usedBytes(repo, limitSignal(limits.of('measureUsed', target.kind), stop));
      deps.targets.setUsedBytes(target.id, used);
    } catch (err) {
      // The next run measures again. A target that did not answer in time would not answer the count either.
      if ((err instanceof ResticError && err.kind === 'timed_out') || stop.aborted) return;
    }
    await noteStateCount(
      { restic: deps.resticClient, targets: deps.targets }, target.id, repo,
      limitSignal(limits.of('countStates', target.kind), stop),
    );
  }

  /**
   * The exclusive work of „Jetzt aufräumen": recorded in the log from its
   * start, ended and announced whatever is thrown after the entry is added.
   * `answer` learns that the target is not reachable, that states are
   * missing, or that the count passed and prune begins; and, when the
   * clean-up ends at the unlock or the count, that it has ended (`started`:
   * the entry tells how). `stop` aborts only when the app stops.
   */
  async function cleanUpByHand(
    target: Target, stop: AbortSignal, acceptMissing: boolean, answer: (answered: CleanUpAnswer) => void,
  ): Promise<void> {
    // Read again: a run that made room for this work may have found the target taken over by another server (it saves
    // the settings last). Nothing is called there then, and nothing recorded.
    const fresh = deps.targets.get(target.id);
    if (fresh !== null && fresh.takenOverAt !== null) {
      answer('target_taken_over');
      return;
    }
    const targetName = target.name;
    const runId = deps.runs.add('manual', { kind: 'target', targetId: target.id }, 'prune');
    let ended: CleanUpRecord;
    let done = false;
    try {
      deps.runs.begin(runId, { itemCount: 0, areas: [] });
      deps.events.emit({ type: 'changed', what: 'runs' });
      deps.events.emit({
        type: 'run',
        run: {
          id: runId, itemName: null, itemIndex: 0, itemCount: 0, percent: null, waiting: 0,
          cleanUpTarget: { id: target.id, name: targetName, startedAt: new Date().toISOString() },
        },
      });
      // No removeAllLocks: a clean-up never removes every lock, a live one of someone else would go
      // and prune would work beside the command holding it. A lock that stays makes it fail as locked.
      const end = await cleanUp(
        { targetService: deps.targetService, restic: deps.resticClient, targets: deps.targets, limits },
        target,
        stop,
        {
          onChecked: (reachable, timedOutAfterMs) => {
            if (!reachable) answer(timedOutAfterMs === undefined ? 'unreachable' : 'target_timed_out');
            return true;
          },
          onCounted: (missing) => answer(missing === null ? 'started' : 'states_missing'),
          acceptMissing,
        },
      );
      // Ended at the unlock or the count, before the count could tell: the entry says how. A target that did not
      // answer in time there is told as such; after the count the answer has gone already, and the first counts.
      if (end.kind === 'failed' && end.reason === 'timed_out') answer('target_timed_out');
      if (end.kind === 'failed' || end.kind === 'stopped') answer('started');
      ended = recordOf(end, target);
      done = end.kind === 'done';
      try {
        recordPruneEnd(deps.targets, target.id, end, new Date().toISOString());
      } catch (err) {
        logLine(`Aufräumen ${runId}: nicht gezählt: ${errorName(err)}`);
      }
    } catch (err) {
      logLine(`Aufräumen unerwartet beendet: ${errorName(err)}`);
      ended = failedOutside(err, targetName);
    }

    try {
      deps.runs.addStep(runId, { itemName: null, ...ended.step });
    } catch (err) {
      logLine(`Aufräumen ${runId}: Schritt nicht aufgezeichnet: ${errorName(err)}`);
    }
    try {
      deps.runs.finish(runId, ended.result, { newBytes: 0, itemCount: 0, areas: [] });
    } catch (err) {
      logLine(`Aufräumen ${runId} konnte nicht abgeschlossen werden: ${errorName(err)}`);
    }
    deps.events.emit({ type: 'run', run: null });
    for (const what of ['runs', 'targets', 'overview'] as const) deps.events.emit({ type: 'changed', what });
    // Only now, with prune ended and the entry finished: measuring may take a while on a large target (up to its
    // limit; a stop ends it), and it changes nothing in the entry. Still inside the exclusive work, so no run calls
    // restic beside it. After a stop before this point it does not begin: the end shows at once.
    if (done && !stop.aborted) {
      await storeUsedBytes(target, stop);
      deps.events.emit({ type: 'changed', what: 'targets' });
    }
  }

  // „Jetzt aufräumen": removes for good what no state needs any more. Only the
  // id from the path, looked up in the store, reaches the work; of the body
  // only `acceptMissing: true`, the owner's „Trotzdem aufräumen".
  app.post('/api/targets/:id/prune', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    const acceptMissing = fieldOf(request.body, 'acceptMissing') === true;
    const target = deps.targets.get(id);
    if (target === null) return refuse(reply, 'not_found');
    // Design 2.7 (review B1 I6): another server took the target over and writes there; this one removes nothing there,
    // not even a lock. Refused before anything else, as „Jetzt prüfen" is.
    if (target.takenOverAt !== null) return reply.code(409).send({ error: { code: 'target_taken_over' } } satisfies ApiErrorBody);
    // Design 4.11: after a damaged check nothing is removed for good there, until a check is ok again.
    if (deps.targets.check(id)?.result === 'damaged') {
      return reply.code(409).send({ error: { code: 'clean_up_damaged' } } satisfies ApiErrorBody);
    }
    // Regel A by hand: any target, but not while the app may have removed a live lock of someone else after an
    // interrupted run (who works on without it), and not at a target over the internet while a first upload is begun
    // there (prune would take its uploaded packs for unused). Nothing is recorded then.
    const now = new Date();
    const rule = cleanUpRule(target, 'by_hand', { pairs: deps.pairs, now, heldBack: cleanUpHeldBack(deps.settings, now), checks: deps.targets });
    if (rule === 'held') return reply.code(409).send({ error: { code: 'clean_up_held' } } satisfies ApiErrorBody);
    if (rule === 'deferred') {
      return reply.code(409).send({ error: { code: 'prune_deferred', targetName: target.name } } satisfies ApiErrorBody);
    }
    // Once the states are counted, or the target found not reachable; null when the work ended before either.
    const answered = Promise.withResolvers<CleanUpAnswer | null>();
    // Q5: no read at the target while prune may remove what it reads.
    const work = deps.queue.exclusive(
      (signal) => cleanUpByHand(target, signal, acceptMissing, answered.resolve), { targetIds: [target.id] },
    );
    if (work === null) return reply.code(409).send({ error: { code: 'busy' } } satisfies ApiErrorBody);
    // The work goes on after the answer. What leaves it is logged by its name only; the first answer counts.
    work.then(
      () => answered.resolve(null),
      (err: unknown) => {
        // A first upload, or a part of a check, that did not make room in time (S5, Design 4.6): the work never ran.
        if (err instanceof YieldTimeoutError) {
          answered.resolve(err.by === 'check' ? 'check_yielding' : 'upload_yielding');
          return;
        }
        logLine(`Aufräumen unerwartet beendet: ${errorName(err)}`);
        answered.resolve(null);
      },
    );
    const answer = await answered.promise;
    if (answer === null) return reply.code(500).send({ error: { code: 'internal_error' } } satisfies ApiErrorBody);
    if (answer === 'unreachable') return reply.code(409).send({ error: { code: 'target_unreachable' } } satisfies ApiErrorBody);
    if (answer === 'target_timed_out') return reply.code(409).send({ error: { code: 'target_timed_out' } } satisfies ApiErrorBody);
    if (answer === 'states_missing') return reply.code(409).send({ error: { code: 'states_missing' } } satisfies ApiErrorBody);
    if (answer === 'upload_yielding' || answer === 'check_yielding' || answer === 'target_taken_over') {
      return reply.code(409).send({ error: { code: answer } } satisfies ApiErrorBody);
    }
    return reply.code(202).send();
  });

  // „Jetzt prüfen" (Design 4.5): a run `check` of the target through the queue; one that waits or works for the same
  // target gives its id. Refused before anything is queued: a target taken over by another server, the window after an
  // interrupted run, a first upload begun there over the internet.
  app.post('/api/targets/:id/check', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    const target = deps.targets.get(id);
    const row = target === null ? null : deps.targets.check(id);
    if (target === null || row === null) return refuse(reply, 'not_found');
    if (target.takenOverAt !== null) return reply.code(409).send({ error: { code: 'target_taken_over' } } satisfies ApiErrorBody);
    const now = new Date();
    const rule = checkRule(target, row, 'by_hand', { pairs: deps.pairs, now, heldBack: cleanUpHeldBack(deps.settings, now) });
    if (rule === 'held') return reply.code(409).send({ error: { code: 'check_held' } } satisfies ApiErrorBody);
    if (rule === 'deferred') return reply.code(409).send({ error: { code: 'check_deferred' } } satisfies ApiErrorBody);
    return reply.code(202).send(deps.queue.enqueueCheck(id));
  });

  app.get('/api/browse', NAMED_ERRORS, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const root = query.root;
    if (root !== 'shares' && root !== 'data') return invalidInput(reply);
    const given = query.path;
    if (given !== undefined && (typeof given !== 'string' || given.length > PATH_MAX)) return invalidInput(reply);
    // Etappe 21: the stick of Unraid lies outside both roots; asked for by its path it is a root of its own.
    const stick = stickDirNow();
    const onStick = stick !== null && given !== undefined && path.isAbsolute(given) && isInside(stick, given);
    const rootDir = onStick ? stick : path.resolve(root === 'shares' ? deps.sharesRoot : deps.dataRoot);
    const dir = given ?? rootDir;
    let entries: BrowseResponse['entries'];
    const began = performance.now();
    let read = 0;
    try {
      // Only reads: a work given up on may go on with its own later steps.
      // Etappe 8 (P3): with the shares root, so the folder choice can show exclusive shares there (Design 3.4).
      // Etappe 15: the check within a file access (a disk that is gone shows here), the entries within their own,
      // longer limit (a folder with many entries on a slow disk).
      const checked = await fileCall(() => folderToList(rootDir, dir, deps.sharesRoot), limitSignal(limits.fileAccessMs));
      entries = await fileCall(
        () => readSubfolders(checked, deps.sharesRoot, (count) => { read = count; }), limitSignal(limits.folderListMs),
      );
    } catch (err) {
      if (err instanceof TimeLimitError) return fileAccessTimedOut(request, reply, err, log);
      if (err instanceof PathError) return refuse(reply, err.code);
      const code = systemErrorCode(err);
      if (code === null) throw err;
      // No permission, a name too long, a link loop: to the person the folder is not there.
      log(`Ordner ließ sich nicht lesen: ${code}`);
      return refuse(reply, 'path_not_found');
    }
    slowListing(request, performance.now() - began, read, log);
    // Etappe 17: among the shares the appdata folder itself is marked; the picker of „Ordner hinzufügen" locks it.
    if (root === 'shares') {
      entries = entries.map((entry) => (isAppdataShare(deps.sharesRoot, entry.path) ? { ...entry, appdataRoot: true } : entry));
    }
    // folderToList checked it: the cleaned path lies in the root, so the folder above never leaves it.
    const cleaned = path.resolve(dir);
    const parent = path.relative(rootDir, cleaned) === '' ? null : path.dirname(cleaned);
    return { root, path: cleaned, parent, entries } satisfies BrowseResponse;
  });

  // „Neuer Ordner" in the folder picker of a target. Only below the data
  // root: the folders to back up are never made by the app.
  app.post('/api/folders', NAMED_ERRORS, async (request, reply) => {
    const root = fieldOf(request.body, 'root');
    if (root !== 'shares' && root !== 'data') return invalidInput(reply, 'root');
    const dir = fieldOf(request.body, 'path');
    if (typeof dir !== 'string' || dir.length > PATH_MAX) return invalidInput(reply, 'path');
    if (root === 'shares') return refuse(reply, 'path_not_allowed');
    let made: FolderEntry;
    try {
      made = await deps.targetService.makeFolder(dir, fieldOf(request.body, 'name'));
    } catch (err) {
      // A check or mkdir did not answer in time. A mkdir that succeeds after its limit leaves the folder, and a second
      // try is told folder_exists.
      if (err instanceof TimeLimitError) return fileAccessTimedOut(request, reply, err, log);
      if (err instanceof TargetError) return refuse(reply, err.code, err.field);
      if (err instanceof FolderNotCreatedError) {
        log(`Ordner ließ sich nicht anlegen (${String(request.routeOptions.method)} ${request.routeOptions.url}): ${err.code}`);
        return reply.code(500).send({ error: { code: 'folder_not_created' } } satisfies ApiErrorBody);
      }
      const code = systemErrorCode(err);
      if (code === null) throw err;
      // As the listing: a folder that cannot be looked into is, to the person, not there.
      log(`Ordner ließ sich nicht lesen: ${code}`);
      return refuse(reply, 'path_not_found');
    }
    return reply.code(201).send(made);
  });
}
