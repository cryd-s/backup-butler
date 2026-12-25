import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AreaKind, Retention, Schedule, TargetKind } from '../api-types.ts';
import { AREA_KINDS } from '../runs/scope-areas.ts';
import { DEFAULT_SCHEDULE_SETTING } from '../schedule/target-schedule.ts';
import { isPathKind } from '../targets/kinds.ts';
import { trialKey } from './trials.ts';

/** Where a target over SFTP lives; never a secret (Spec 2.7). */
export interface RemoteSettings { host: string; port: number; user: string; path: string; auth: 'key' | 'password' }
/** Where a OneDrive target lives; never a secret (Spec E7). */
export interface OneDriveSettings { path: string; driveId: string; driveType: 'personal' | 'business' }
/** Where a Google Drive target lives: its folder; never a secret. */
export interface GoogleDriveSettings { path: string }
/**
 * Where a target on a NAS or PC in the home network lives (targets/kinds/nas.ts); never the password. Etappe 10: a share
 * without login has `user: 'guest'` and `guest: true`; a target with a login has no key `guest`.
 */
export interface NasSettings { host: string; port: number; share: string; user: string; path: string; guest?: true }
/** Where a target in an S3 store lives (targets/kinds/s3.ts); never the access key. */
export interface S3Settings {
  provider: 'hetzner' | 'b2' | 'wasabi' | 'other';
  /** Always written out, also at Hetzner: a host name or IPv4, `:port` where one was given; no scheme. */
  endpoint: string;
  region: string;
  bucket: string;
  path: string;
  bucketLookup: 'dns' | 'auto';
}
/** `{}` for a target on a path. */
export type TargetSettings =
  RemoteSettings | OneDriveSettings | GoogleDriveSettings | NasSettings | S3Settings | Record<string, never>;

export interface Target {
  id: string;
  name: string;
  kind: TargetKind;
  /** local, usb: the path; every other kind: '<kind>:<id>', never a path. */
  location: string;
  repoId: string;
  createdAt: string;
  usedBytes: number | null;
  /** When the last successful clean-up began. */
  lastPrunedAt: string | null;
  /**
   * How many states the target should hold; null while not known. Kept in
   * step with what the app adds and removes, raised by a count, never lowered
   * by one (clean-up.ts).
   */
  expectedStates: number | null;
  settings: TargetSettings;
  /** The target whose chunker parameters it has; null: its own. */
  chunkerFrom: string | null;
  /** null: no limit. */
  uploadLimitMbit: number | null;
  /**
   * As stored; null: like the overall schedule. Stored text that is no JSON
   * comes back as that text, which scheduleOf refuses.
   */
  schedule: Schedule | string | null;
  nextDueAt: string | null;
  lastScheduledAt: string | null;
  retention: Retention;
  /** Column signin: null for kinds without a sign-in in the browser and before the first check. */
  signin: 'ok' | 'expired' | null;
  /** Column checked_at: when a check last read the space (setSpace). */
  checkedAt: string | null;
  /**
   * Column missed_at (schema 6), only a USB-Platte: when a run by schedule first found the disk missing; null while
   * nothing was missed. Emptied by a run that reaches the target (runner.ts).
   */
  missedAt: string | null;
  /** Spalten free_bytes, total_bytes: wie zuletzt gelesen (setSpace); null: unbekannt. */
  freeBytes: number | null;
  totalBytes: number | null;
  /** Spalten von Schema 10 (Design 5.2). */
  lastCheckAt: string | null;
  unreachableSince: string | null;
  unreachableChecks: number;
  reachProblem: 'unreachable' | 'auth' | 's3' | 'host_key' | null;
  /** Spalten von Schema 11 (Etappe 7, Design 2.5, 5): Sichern der Einstellungen, Übernehmen, Aufräumen. */
  appSettingsSavedAt: string | null;
  appSettingsFailures: number;
  appSettingsFailedSince: string | null;
  emergencyKeyPending: boolean;
  takenOverAt: string | null;
  takenOverBy: string | null;
  takenFrom: string | null;
  takenFromAt: string | null;
  takeBackPending: boolean;
  otherWriterAt: string | null;
  otherWriterAck: string | null;
  pruneFailures: number;
  pruneFailedSince: string | null;
}

export interface CheckDamage { errors: number; brokenPacks: number; repairIndex: boolean }
/** Eine Zeile von target_checks (Design 4.2). */
export interface TargetCheckRow {
  targetId: string; percent: 1 | 2 | 5 | 10 | 20; nextGroup: number; createdAt: string;
  roundStartedAt: string | null; partsDone: number; lastCompleteAt: string | null;
  result: 'ok' | 'damaged' | null; resultAt: string | null; damage: CheckDamage | null;
}

/** Was eine Prüfung oder ein Lauf über die Erreichbarkeit sagt (N4). */
export type CheckOutcome =
  | { kind: 'reachable'; freeBytes: number | null; totalBytes: number | null }
  | { kind: 'refused'; problem: 'auth' | 's3' | 'host_key' }
  | { kind: 'unreachable' }
  /** signin_expired, usb_missing: eigene Gründe; nur last_check_at. */
  | { kind: 'own_reason' };

export class NameTakenError extends Error {
  constructor() {
    super('A target with this name already exists');
    this.name = 'NameTakenError';
  }
}

export class AlreadyAddedError extends Error {
  constructor() {
    super('This is already added');
    this.name = 'AlreadyAddedError';
  }
}

interface TargetRow {
  id: string;
  name: string;
  kind: TargetKind;
  location: string;
  repo_id: string;
  created_at: string;
  used_bytes: number | null;
  last_pruned_at: string | null;
  expected_states: number | null;
  settings: string;
  chunker_from: string | null;
  upload_limit_mbit: number | null;
  schedule: string | null;
  next_due_at: string | null;
  last_scheduled_at: string | null;
  keep_daily: number;
  keep_weekly: number;
  keep_monthly: number;
  signin: 'ok' | 'expired' | null;
  checked_at: string | null;
  missed_at: string | null;
  free_bytes: number | null;
  total_bytes: number | null;
  last_check_at: string | null;
  unreachable_since: string | null;
  unreachable_checks: number;
  reach_problem: 'unreachable' | 'auth' | 's3' | 'host_key' | null;
  app_settings_saved_at: string | null;
  app_settings_failures: number;
  app_settings_failed_since: string | null;
  emergency_key_pending: number;
  taken_over_at: string | null;
  taken_over_by: string | null;
  taken_from: string | null;
  taken_from_at: string | null;
  take_back_pending: number;
  other_writer_at: string | null;
  other_writer_ack: string | null;
  prune_failures: number;
  prune_failed_since: string | null;
}

const COLUMNS = `id, name, kind, location, repo_id, created_at, used_bytes, last_pruned_at, expected_states, settings, chunker_from,
  upload_limit_mbit, schedule, next_due_at, last_scheduled_at, keep_daily, keep_weekly, keep_monthly,
  signin, checked_at, missed_at, free_bytes, total_bytes, last_check_at, unreachable_since, unreachable_checks, reach_problem,
  app_settings_saved_at, app_settings_failures, app_settings_failed_since, emergency_key_pending, taken_over_at, taken_over_by,
  taken_from, taken_from_at, take_back_pending, other_writer_at, other_writer_ack, prune_failures, prune_failed_since`;

interface TargetCheckDbRow {
  target_id: string;
  percent: 1 | 2 | 5 | 10 | 20;
  next_group: number;
  created_at: string;
  round_started_at: string | null;
  parts_done: number;
  last_complete_at: string | null;
  result: 'ok' | 'damaged' | null;
  result_at: string | null;
  damage: string | null;
}

/** The damage as stored: three numbers and a truth value of the right kinds, else null (never an error). */
function damageOf(text: string | null): CheckDamage | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { errors, brokenPacks, repairIndex } = value as Record<string, unknown>;
  if (typeof errors !== 'number' || typeof brokenPacks !== 'number' || typeof repairIndex !== 'boolean') return null;
  return { errors, brokenPacks, repairIndex };
}

/** A later time than `than`: both read as times; a stored text that is no time counts as older. */
function isLater(at: string, than: string | null): boolean {
  if (than === null) return true;
  const old = Date.parse(than);
  return Number.isNaN(old) || Date.parse(at) > old;
}

/**
 * Column missed_areas (schema 13): the kinds as a list in the order of AREA_KINDS; null for all three, for no value and
 * for anything that is not a list of kinds (damaged JSON counts as all three, the run of today).
 */
function areasOf(text: string | null): AreaKind[] | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every((kind) => (AREA_KINDS as readonly unknown[]).includes(kind))) return null;
  const kinds = AREA_KINDS.filter((kind) => value.includes(kind));
  return kinds.length === AREA_KINDS.length ? null : kinds;
}

/** The stored schedule; text that is no JSON stays text (scheduleOf refuses it, the scheduler logs it). */
export function storedSchedule(text: string): Schedule | string {
  try {
    return JSON.parse(text) as Schedule;
  } catch {
    return text;
  }
}

function toTarget(row: TargetRow): Target {
  return {
    id: row.id, name: row.name, kind: row.kind, location: row.location,
    repoId: row.repo_id, createdAt: row.created_at, usedBytes: row.used_bytes,
    lastPrunedAt: row.last_pruned_at, expectedStates: row.expected_states,
    settings: JSON.parse(row.settings) as TargetSettings, // damaged JSON throws, on purpose
    chunkerFrom: row.chunker_from, uploadLimitMbit: row.upload_limit_mbit,
    schedule: row.schedule === null ? null : storedSchedule(row.schedule),
    nextDueAt: row.next_due_at, lastScheduledAt: row.last_scheduled_at,
    retention: { daily: row.keep_daily, weekly: row.keep_weekly, monthly: row.keep_monthly },
    signin: row.signin, checkedAt: row.checked_at, missedAt: row.missed_at,
    freeBytes: row.free_bytes, totalBytes: row.total_bytes,
    lastCheckAt: row.last_check_at, unreachableSince: row.unreachable_since, unreachableChecks: row.unreachable_checks,
    reachProblem: row.reach_problem,
    appSettingsSavedAt: row.app_settings_saved_at, appSettingsFailures: row.app_settings_failures,
    appSettingsFailedSince: row.app_settings_failed_since, emergencyKeyPending: row.emergency_key_pending === 1,
    takenOverAt: row.taken_over_at, takenOverBy: row.taken_over_by, takenFrom: row.taken_from, takenFromAt: row.taken_from_at,
    takeBackPending: row.take_back_pending === 1, otherWriterAt: row.other_writer_at, otherWriterAck: row.other_writer_ack,
    pruneFailures: row.prune_failures, pruneFailedSince: row.prune_failed_since,
  };
}

/** Two target names are the same when their folded forms are equal. */
export const foldName = (name: string): string => name.normalize('NFC').toLocaleLowerCase('de').replaceAll('\u00df', 'ss');

export class TargetStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  list(): Target[] {
    const rows = this.db.prepare(`select ${COLUMNS} from targets order by rowid`).all() as unknown as TargetRow[];
    return rows.map(toTarget);
  }

  get(id: string): Target | null {
    const row = this.db.prepare(`select ${COLUMNS} from targets where id = ?`).get(id) as TargetRow | undefined;
    return row ? toTarget(row) : null;
  }

  /**
   * A new target keeps 7/4/12 and follows the overall schedule. `location`:
   * required for local and usb (TypeError without it); for every other kind
   * it is made from the id, and one given that breaks the rule is refused by
   * the database.
   */
  add(t: {
    id?: string; name: string; kind: TargetKind; location?: string; repoId: string; settings?: TargetSettings;
    chunkerFrom?: string | null; uploadLimitMbit?: number | null; signin?: 'ok' | null;
  }): Target {
    if (isPathKind(t.kind) && (typeof t.location !== 'string' || t.location === '')) {
      throw new TypeError(`A target of kind ${t.kind} needs a path`);
    }
    const id = t.id ?? randomUUID();
    const location = t.location ?? `${t.kind}:${id}`;
    // The database compares names exactly; the case-blind comparison is done here.
    const wanted = foldName(t.name);
    const names = this.db.prepare('select name from targets').all() as unknown as { name: string }[];
    if (names.some((row) => foldName(row.name) === wanted)) throw new NameTakenError();
    const same = this.db
      .prepare('select 1 as found from targets where location = ? or repo_id = ?')
      .get(location, t.repoId);
    if (same) throw new AlreadyAddedError();
    const createdAt = this.createdAt();
    // In one step with its row of target_checks (P3): a check is first due 30 days after the target was made.
    this.db.exec('savepoint add_target');
    try {
      this.db
        .prepare(
          `insert into targets (id, name, kind, location, repo_id, settings, chunker_from, upload_limit_mbit, signin, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id, t.name, t.kind, location, t.repoId, JSON.stringify(t.settings ?? {}), t.chunkerFrom ?? null,
          t.uploadLimitMbit ?? null, t.signin ?? null, createdAt,
        );
      this.db.prepare('insert into target_checks (target_id, created_at) values (?, ?)').run(id, createdAt);
      this.db.exec('release add_target');
    } catch (err) {
      this.db.exec('rollback to add_target');
      this.db.exec('release add_target');
      throw err;
    }
    return this.get(id)!;
  }

  /**
   * The creation time of a new target: the clock's, but always later than the newest one stored. The order of the runs
   * (compareRunOrder) and the rules that pick the oldest or newest target go by it; equal times would leave it to the id.
   */
  private createdAt(): string {
    const now = this.now();
    const newest = this.db.prepare('select max(created_at) as newest from targets').get() as { newest: string | null };
    const latest = newest.newest === null ? NaN : Date.parse(newest.newest); // text that is no time never holds the clock back
    return new Date(latest >= now.getTime() ? latest + 1 : now.getTime()).toISOString();
  }

  /** null: unbekannt (vor der ersten Prüfung nach dem Update) oder kein solches Ziel. */
  chunkerPolynomial(id: string): string | null {
    const row = this.db.prepare('select chunker_polynomial from targets where id = ?').get(id) as
      { chunker_polynomial: string | null } | undefined;
    return row?.chunker_polynomial ?? null;
  }

  /** polynomial: /^[0-9a-f]{1,64}$/, sonst TypeError; ein unbekanntes Ziel: nichts geschieht. */
  setChunkerPolynomial(id: string, polynomial: string): void {
    if (!/^[0-9a-f]{1,64}$/.test(polynomial)) throw new TypeError('A chunker polynomial is 1 to 64 lower-case hex digits');
    this.db.prepare('update targets set chunker_polynomial = ? where id = ?').run(polynomial, id);
  }

  setUsedBytes(id: string, bytes: number): void {
    this.db.prepare('update targets set used_bytes = ? where id = ?').run(bytes, id);
  }

  setLastPrunedAt(id: string, at: string): void {
    this.db.prepare('update targets set last_pruned_at = ? where id = ?').run(at, id);
  }

  setExpectedStates(id: string, count: number): void {
    this.db.prepare('update targets set expected_states = ? where id = ?').run(count, id);
  }

  /** Does nothing while the number is not known; never stores less than 0. */
  addExpectedStates(id: string, delta: number): void {
    this.db
      .prepare('update targets set expected_states = max(0, expected_states + ?) where id = ? and expected_states is not null')
      .run(delta, id);
  }

  /** Changes only what `due` names. */
  setDue(id: string, due: { nextDueAt?: string | null; lastScheduledAt?: string | null }): void {
    if (due.nextDueAt !== undefined) this.db.prepare('update targets set next_due_at = ? where id = ?').run(due.nextDueAt, id);
    if (due.lastScheduledAt !== undefined) {
      this.db.prepare('update targets set last_scheduled_at = ? where id = ?').run(due.lastScheduledAt, id);
    }
  }

  /** `schedule` null: like the overall schedule. */
  setSchedule(id: string, schedule: Schedule | null, nextDueAt: string | null): void {
    this.db
      .prepare('update targets set schedule = ?, next_due_at = ? where id = ?')
      .run(schedule === null ? null : JSON.stringify(schedule), nextDueAt, id);
  }

  /**
   * In one step: the overall schedule, and `nextDueAt` of every target that follows it (the same for each, because they
   * share the one rhythm).
   */
  setDefaultSchedule(schedule: Schedule, nextDueAt: string | null): void {
    this.db.exec('savepoint set_default_schedule');
    try {
      this.db
        .prepare('insert into settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value')
        .run(DEFAULT_SCHEDULE_SETTING, JSON.stringify(schedule));
      this.db.prepare('update targets set next_due_at = ? where schedule is null').run(nextDueAt);
      this.db.exec('release set_default_schedule');
    } catch (err) {
      this.db.exec('rollback to set_default_schedule');
      this.db.exec('release set_default_schedule');
      throw err;
    }
  }

  /** A folder, a container or a VM ticks the target. */
  isTicked(id: string): boolean {
    const row = this.db
      .prepare("select 1 as found from items i, json_each(i.target_ids) j where i.kind in ('folders', 'docker', 'vms') and j.value = ? limit 1")
      .get(id);
    return row !== undefined;
  }

  setRetention(id: string, retention: Retention): void {
    this.db
      .prepare('update targets set keep_daily = ?, keep_weekly = ?, keep_monthly = ? where id = ?')
      .run(retention.daily, retention.weekly, retention.monthly, id);
  }

  /** null: no limit. */
  setUploadLimit(id: string, mbit: number | null): void {
    this.db.prepare('update targets set upload_limit_mbit = ? where id = ?').run(mbit, id);
  }

  setSettings(id: string, settings: TargetSettings): void {
    this.db.prepare('update targets set settings = ? where id = ?').run(JSON.stringify(settings), id);
  }

  setSignin(id: string, signin: 'ok' | 'expired'): void {
    this.db.prepare('update targets set signin = ? where id = ?').run(signin, id);
  }

  /** The free and the whole space as last checked, and when. */
  setSpace(id: string, space: { freeBytes: number | null; totalBytes: number | null }, at: string): void {
    this.db
      .prepare('update targets set free_bytes = ?, total_bytes = ?, checked_at = ? where id = ?')
      .run(space.freeBytes, space.totalBytes, at, id);
  }

  /**
   * Notes what a check or a run said about reaching the target (Design 5.2 with N4); always last_check_at = at.
   * reachable: the problem cleared, and the space written when both numbers are known. refused: the problem at once.
   * unreachable: at a USB-Platte or a NAS or PC nothing more (5.2a); otherwise counted, keeping the first time.
   * own_reason (sign-in expired, USB disk missing): nothing more. An unknown target: nothing, no error.
   */
  recordCheck(id: string, outcome: CheckOutcome, at: string): void {
    const row = this.db.prepare('select kind from targets where id = ?').get(id) as { kind: TargetKind } | undefined;
    if (row === undefined) return;
    this.db.exec('savepoint record_check');
    try {
      this.db.prepare('update targets set last_check_at = ? where id = ?').run(at, id);
      if (outcome.kind === 'reachable') {
        this.db
          .prepare('update targets set unreachable_since = null, reach_problem = null, unreachable_checks = 0 where id = ?')
          .run(id);
        if (outcome.freeBytes !== null && outcome.totalBytes !== null) {
          this.setSpace(id, { freeBytes: outcome.freeBytes, totalBytes: outcome.totalBytes }, at);
        }
      } else if (outcome.kind === 'refused') {
        this.db
          .prepare('update targets set reach_problem = ?, unreachable_checks = 0, unreachable_since = null where id = ?')
          .run(outcome.problem, id);
      } else if (outcome.kind === 'unreachable' && row.kind !== 'usb' && row.kind !== 'nas') {
        this.db
          .prepare(
            `update targets set unreachable_since = coalesce(unreachable_since, ?), unreachable_checks = unreachable_checks + 1,
             reach_problem = 'unreachable' where id = ?`,
          )
          .run(at, id);
      }
      this.db.exec('release record_check');
    } catch (err) {
      this.db.exec('rollback to record_check');
      this.db.exec('release record_check');
      throw err;
    }
  }

  /**
   * When a run by schedule found a USB-Platte missing: a time is written only while none is stored, so the first miss
   * stays (the overview counts the days from it).
   *
   * Etappe 9 (Design 4, E9-6, R5): at: missed_at nur, solange keines gespeichert ist (wie heute); missed_areas = areas,
   * wenn missed_at leer war, sonst Vereinigung mit dem Gespeicherten (null = alle drei). at null: areas aus missed_areas
   * nehmen; bleibt keine, sind missed_at und missed_areas null (R5). Alle drei gespeichert → null.
   * Without `areas`: all three, the run of today (every caller of the plan names them). An unknown target: nothing.
   */
  setMissedAt(id: string, at: string | null, areas: readonly AreaKind[] = AREA_KINDS): void {
    const row = this.db.prepare('select missed_at, missed_areas from targets where id = ?').get(id) as
      { missed_at: string | null; missed_areas: string | null } | undefined;
    if (row === undefined) return;
    const missed = row.missed_at === null ? null : (areasOf(row.missed_areas) ?? AREA_KINDS);
    let next: { at: string | null; areas: readonly AreaKind[] };
    if (at !== null) {
      const added = AREA_KINDS.filter((kind) => areas.includes(kind));
      if (added.length === 0) return;
      next = missed === null
        ? { at, areas: added }
        : { at: row.missed_at, areas: AREA_KINDS.filter((kind) => missed.includes(kind) || added.includes(kind)) };
    } else {
      if (missed === null) {
        if (row.missed_areas !== null) this.db.prepare('update targets set missed_areas = null where id = ?').run(id);
        return;
      }
      const left = missed.filter((kind) => !areas.includes(kind));
      next = left.length === 0 ? { at: null, areas: [] } : { at: row.missed_at, areas: left };
    }
    const text = next.at === null || next.areas.length === AREA_KINDS.length ? null : JSON.stringify(next.areas);
    this.db.prepare('update targets set missed_at = ?, missed_areas = ? where id = ?').run(next.at, text, id);
  }

  /** null: alle drei (auch für eine Platte, die vor dem Update fehlte, und für beschädigte JSON). */
  missedAreas(id: string): AreaKind[] | null {
    const row = this.db.prepare('select missed_areas from targets where id = ?').get(id) as { missed_areas: string | null } | undefined;
    return row === undefined ? null : areasOf(row.missed_areas);
  }

  // Schema 11 (Etappe 7). An unknown target: nothing, no error; a boolean says whether something changed.

  /** Design 2.3: saved; the count of failures and the first of them start anew. */
  appSettingsSaved(id: string, savedAt: string): void {
    this.db
      .prepare('update targets set app_settings_saved_at = ?, app_settings_failures = 0, app_settings_failed_since = null where id = ?')
      .run(savedAt, id);
  }

  /** Design 2.4: one more failure in a row; the first of the row keeps its time. */
  appSettingsFailed(id: string, at: string): void {
    this.db
      .prepare(
        `update targets set app_settings_failures = app_settings_failures + 1,
         app_settings_failed_since = coalesce(app_settings_failed_since, ?) where id = ?`,
      )
      .run(at, id);
  }

  setEmergencyKeyPending(id: string, pending: boolean): void {
    this.db.prepare('update targets set emergency_key_pending = ? where id = ?').run(pending ? 1 : 0, id);
  }

  /** Design 2.7: another installation took this target over with its state of `at`. */
  takenOver(id: string, at: string, by: string): void {
    this.db.prepare('update targets set taken_over_at = ?, taken_over_by = ? where id = ?').run(at, by, id);
  }

  /**
   * Design 2.7, „Hier weiter sichern": nur mit taken_over_at. The other installation becomes taken_from; taken_over_*
   * and other_writer_* are emptied; the first save after it writes without the check (take_back_pending).
   */
  takeBack(id: string): boolean {
    const changed = this.db
      .prepare(
        `update targets set taken_from = taken_over_by, taken_over_at = null, taken_over_by = null, other_writer_at = null,
         other_writer_ack = null, take_back_pending = 1 where id = ? and taken_over_at is not null`,
      )
      .run(id);
    return Number(changed.changes) > 0;
  }

  /** The first save after „Hier weiter sichern": from its state on this server writes again (Design 2.7). */
  takenBack(id: string, savedAt: string): void {
    this.db.prepare('update targets set take_back_pending = 0, taken_from_at = ? where id = ?').run(savedAt, id);
  }

  /** Design 2.7: from which installation this server took the target over, and since when; both null: none. */
  setTakenFrom(id: string, installId: string | null, at: string | null): void {
    this.db.prepare('update targets set taken_from = ?, taken_from_at = ? where id = ?').run(installId, at, id);
  }

  /** Design 2.7: a state of the installation taken_from after taken_from_at; only a newer one than the stored is kept. */
  otherWriter(id: string, savedAt: string): void {
    const row = this.db.prepare('select other_writer_at from targets where id = ?').get(id) as
      { other_writer_at: string | null } | undefined;
    if (row === undefined || !isLater(savedAt, row.other_writer_at)) return;
    this.db.prepare('update targets set other_writer_at = ? where id = ?').run(savedAt, id);
  }

  /** „Der alte Server ist aus": nur unbestätigt (other_writer_ack leer oder älter als other_writer_at). */
  ackOtherWriter(id: string): boolean {
    const row = this.db.prepare('select other_writer_at, other_writer_ack from targets where id = ?').get(id) as
      { other_writer_at: string | null; other_writer_ack: string | null } | undefined;
    if (row === undefined || row.other_writer_at === null || !isLater(row.other_writer_at, row.other_writer_ack)) return false;
    this.db.prepare('update targets set other_writer_ack = other_writer_at where id = ?').run(id);
    return true;
  }

  /** Design 5: one more failed clean-up in a row; the first of the row keeps its time. */
  pruneFailed(id: string, at: string): void {
    this.db
      .prepare('update targets set prune_failures = prune_failures + 1, prune_failed_since = coalesce(prune_failed_since, ?) where id = ?')
      .run(at, id);
  }

  pruneSucceeded(id: string): void {
    this.db.prepare('update targets set prune_failures = 0, prune_failed_since = null where id = ?').run(id);
  }

  /** The row of target_checks; null for a target without one. Damage that cannot be read is null. */
  check(id: string): TargetCheckRow | null {
    const row = this.db.prepare('select * from target_checks where target_id = ?').get(id) as TargetCheckDbRow | undefined;
    if (row === undefined) return null;
    return {
      targetId: row.target_id, percent: row.percent, nextGroup: row.next_group, createdAt: row.created_at,
      roundStartedAt: row.round_started_at, partsDone: row.parts_done, lastCompleteAt: row.last_complete_at,
      result: row.result, resultAt: row.result_at, damage: damageOf(row.damage),
    };
  }

  /** A percent outside 1, 2, 5, 10, 20 is refused by the database. */
  setCheckPercent(id: string, percent: 1 | 2 | 5 | 10 | 20): boolean {
    const changed = this.db.prepare('update target_checks set percent = ? where target_id = ?').run(percent, id);
    return Number(changed.changes) > 0;
  }

  /** Design 4.4 Punkt 2: nur ohne offene Runde. */
  beginCheckRound(id: string, at: string): void {
    this.db
      .prepare('update target_checks set round_started_at = ?, parts_done = 0 where target_id = ? and round_started_at is null')
      .run(at, id);
  }

  checkPartDone(id: string): void {
    this.db.prepare('update target_checks set parts_done = parts_done + 1 where target_id = ?').run(id);
  }

  /** Design 4.4 Punkt 4: the result and the damage; the round ends, next_group stays (the same group finds it again). */
  checkDamaged(id: string, at: string, damage: CheckDamage): void {
    const stored = JSON.stringify({ errors: damage.errors, brokenPacks: damage.brokenPacks, repairIndex: damage.repairIndex });
    this.db
      .prepare(
        `update target_checks set result = 'damaged', result_at = ?, damage = ?, round_started_at = null, parts_done = 0
         where target_id = ?`,
      )
      .run(at, stored, id);
  }

  /**
   * Design 4.4 Punkt 5: last_complete_at = the start of the round (without an open round: `at`), result ok, the next
   * groups, the round closed; an earlier damage goes with the new result.
   */
  checkCompleted(id: string, at: string): void {
    this.db
      .prepare(
        `update target_checks set last_complete_at = coalesce(round_started_at, ?), result = 'ok', result_at = ?, damage = null,
         next_group = (next_group + percent) % 100, round_started_at = null, parts_done = 0 where target_id = ?`,
      )
      .run(at, at, id);
  }

  /**
   * In one step: the target's pairs, its id in the default lists of the areas, the target, its schedules and numbers per
   * kind (target_kinds, schema 13) and its row of checks.
   */
  remove(id: string): void {
    this.db.exec('savepoint remove_target');
    try {
      this.db.prepare('delete from item_target_state where target_id = ?').run(id);
      // Etappe 21: what was usual for its entries (usualKey ends with the target).
      this.db.prepare("delete from settings where key like 'usual:%' and substr(key, -length(?1)) = ?1").run(`:${id}`);
      this.db.prepare('delete from settings where key = ?').run(trialKey(id));
      const areas = this.db.prepare('select kind, target_ids from areas').all() as unknown as { kind: string; target_ids: string }[];
      for (const area of areas) {
        const ids = JSON.parse(area.target_ids) as string[];
        if (!ids.includes(id)) continue;
        this.db
          .prepare('update areas set target_ids = ? where kind = ?')
          .run(JSON.stringify(ids.filter((other) => other !== id)), area.kind);
      }
      this.db.prepare('delete from targets where id = ?').run(id);
      this.db.prepare('delete from target_kinds where target_id = ?').run(id);
      this.db.prepare('delete from target_checks where target_id = ?').run(id);
      this.db.exec('release remove_target');
    } catch (err) {
      this.db.exec('rollback to remove_target');
      this.db.exec('release remove_target');
      throw err;
    }
  }
}
