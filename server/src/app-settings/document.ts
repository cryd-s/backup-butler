import { DatabaseSync } from 'node:sqlite';
import type { TargetKind } from '../api-types.ts';
import type { GoogleClientStore } from '../google/client-store.ts';
import { CATCH_UP_SETTING } from '../schedule/scheduler.ts';
import { DEFAULT_SCHEDULE_SETTING } from '../schedule/target-schedule.ts';
import type { NotifySecretName, NotifySecrets } from '../secrets/notify.ts';
import type { TargetSecretFile, TargetSecrets } from '../secrets/targets.ts';
import { MIGRATIONS } from '../store/migrations.ts';
import { retentionOf } from '../store/retention.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { TargetStore } from '../store/targets.ts';
import type { AppSettingsDocument, AppSettingsDocumentSource } from './types.ts';

// The document of the app's own settings (Etappe 7, Design 2.1, 2.2): what of the database and of the secret files
// goes into every target, and how a document is read, checked and brought to this schema again (Design 3.3, 3.4).
// It exists only in memory: nothing here writes a file or a log line, and an error never quotes the document.

export type AppSettingsSecretLevel = 'all' | 'no_signin' | 'none';

/**
 * Design 2.2, Frage 1 a: which accesses go into the document. A constant, no switch: an answer b) or c) is a changed
 * constant (PD32). Older documents with more accesses are never cleaned up in this delivery (Design 2.10).
 */
export const APP_SETTINGS_SECRETS: AppSettingsSecretLevel = 'all';

/**
 * Tabelle → Spalten (Design 2.2); 'all' für „alle". In the order rows go into a database: a table before those that
 * refer to it. Every table of MIGRATIONS is here or in NEVER_EXPORTED (the test „jede Tabelle ist entschieden").
 */
export const EXPORT_TABLES: Readonly<Record<string, readonly string[] | 'all'>> = {
  // Only the keys of EXPORTED_SETTINGS.
  settings: ['key', 'value'],
  targets: [
    'id', 'name', 'kind', 'location', 'repo_id', 'created_at', 'settings', 'chunker_from', 'chunker_polynomial',
    'upload_limit_mbit', 'schedule', 'keep_daily', 'keep_weekly', 'keep_monthly', 'last_pruned_at', 'expected_states',
  ],
  // Etappe 9 (Design 9, E9-22): schedule and numbers per kind; no due time (as at targets, the connect sets them anew).
  // targets.missed_areas is not in the list of targets above and never goes with, like missed_at.
  target_kinds: ['target_id', 'kind', 'schedule', 'keep_daily', 'keep_weekly', 'keep_monthly'],
  target_checks: ['target_id', 'percent', 'next_group', 'created_at'],
  areas: 'all',
  items: ['id', 'kind', 'ref', 'name', 'enabled', 'excluded', 'created_at', 'target_ids', 'keep_daily', 'keep_weekly', 'keep_monthly'],
  item_state: ['item_id', 'last_size_bytes', 'hold_bytes'],
  item_target_state: [
    'item_id', 'target_id', 'last_success_at', 'last_duration_seconds', 'last_result', 'last_warning', 'last_snapshot_id',
    'first_complete', 'copied_from', 'copied_state_at',
  ],
  containers: ['item_id', 'stop_wait_seconds', 'path_choices'],
  container_needs: 'all',
  container_suggestions_refused: 'all',
  vms: ['item_id', 'shutdown_wait_seconds', 'force_off'],
  notify_channels: ['kind', 'enabled', 'on_errors', 'on_warnings', 'after_runs', 'weekly', 'settings', 'pinned_cert'],
};

/** N3: the overall schedule and „verpasste Läufe nachholen"; every other setting stays on this server. */
export const EXPORTED_SETTINGS: readonly string[] = [DEFAULT_SCHEDULE_SETTING, CATCH_UP_SETTING];

/** Design 2.2: tables that never go into a document, whole. */
export const NEVER_EXPORTED: readonly string[] = [
  'account', 'sessions', 'runs', 'run_steps', 'stopped_units', 'set_aside', 'notify_told', 'status_seen', 'notify_outbox',
  'notify_runs',
  // Etappe 11 (T7.2): history, no setting; after taking a target over the curve begins anew.
  'protected_days',
];

export interface DocumentDeps {
  db: DatabaseSync; targets: TargetStore; settings: SettingsStore;
  targetSecrets: Pick<TargetSecrets, 'ids' | 'read'>; googleClient: Pick<GoogleClientStore, 'get'>; notifySecrets: Pick<NotifySecrets, 'get'>;
  appVersion: string; serverName: string; statesHost: () => string; installId: () => string;
  /** Vorgabe APP_SETTINGS_SECRETS; nur Tests geben einen anderen. */
  level?: AppSettingsSecretLevel;
}

const FORMAT = 'unraid-backup-einstellungen';
/**
 * Etappe 21: the names in the document and the files of the secrets of ntfy, Gotify and Discord. The address of the sign
 * of life is left out on purpose: after a move two servers would send the same one, and it would hide that one is off.
 */
export const PUSH_SECRETS = { ntfyToken: 'ntfy-token', gotifyToken: 'gotify-token', discordWebhook: 'discord-webhook' } as const satisfies Record<string, NotifySecretName>;
const isPushSecret = (name: string): name is keyof typeof PUSH_SECRETS => Object.hasOwn(PUSH_SECRETS, name);
const SECRET_FILES: readonly TargetSecretFile[] = ['rclone.conf', 'ssh-key', 'ssh-key.pub', 'known_hosts', 's3.json'];
/** The kinds whose rclone.conf is a sign-in (Microsoft, Google): left out at the level 'no_signin'. */
const SIGNIN_KINDS: ReadonlySet<TargetKind> = new Set<TargetKind>(['onedrive', 'gdrive']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** What of a newer document's appVersion may reach the page: a short version text, nothing else. */
const VERSION_TEXT = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
/**
 * Columns a table needs that the document does not carry, filled only in the database in memory and never read out:
 * notify_channels.updated_at is set anew by the taking over (Design 2.2).
 */
const FILLED_IN_MEMORY: Readonly<Record<string, Readonly<Record<string, (document: AppSettingsDocument) => string>>>> = {
  notify_channels: { updated_at: (document) => document.savedAt },
};
const TOP_KEYS: ReadonlySet<string> = new Set([
  'format', 'version', 'schemaVersion', 'appVersion', 'savedAt', 'installId', 'takenOverFrom', 'serverName', 'statesHost',
  'tables', 'secrets',
]);

/** A document that cannot be taken over. Carries a code and, for a newer one, its short appVersion; never a piece of it. */
export class AppSettingsDocumentError extends Error {
  readonly code: 'connect_settings_damaged' | 'connect_settings_newer';
  readonly appVersion: string | null;

  constructor(code: 'connect_settings_damaged' | 'connect_settings_newer', appVersion: string | null = null) {
    super(code === 'connect_settings_newer' ? 'app settings document: written by a newer app' : 'app settings document: damaged');
    this.name = 'AppSettingsDocumentError';
    this.code = code;
    this.appVersion = appVersion;
  }
}

const damaged = (): AppSettingsDocumentError => new AppSettingsDocumentError('connect_settings_damaged');

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`pragma table_info(${quote(table)})`).all() as unknown as { name: string }[]).map((row) => row.name);
}

/** The exported columns of a table in this database: the list, or every column the table has. */
function exportedColumns(db: DatabaseSync, table: string): readonly string[] {
  const columns = EXPORT_TABLES[table]!;
  return columns === 'all' ? columnsOf(db, table) : columns;
}

/** The exported rows of every table of EXPORT_TABLES, in the order they were written. */
function readTables(db: DatabaseSync): Record<string, Record<string, unknown>[]> {
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const table of Object.keys(EXPORT_TABLES)) {
    const list = exportedColumns(db, table).map(quote).join(', ');
    let rows = db.prepare(`select ${list} from ${quote(table)} order by rowid`).all() as Record<string, unknown>[];
    if (table === 'settings') {
      rows = EXPORTED_SETTINGS.flatMap((key) => rows.filter((row) => row.key === key));
    }
    // Plain objects: node:sqlite gives rows without a prototype.
    tables[table] = rows.map((row) => ({ ...row }));
  }
  return tables;
}

export function createDocumentSource(deps: DocumentDeps): AppSettingsDocumentSource {
  const level = deps.level ?? APP_SETTINGS_SECRETS;

  function targetSecrets(): AppSettingsDocument['secrets']['targets'] {
    if (level === 'none') return {};
    // Only the folders of targets this installation has: a folder left from a removed target stays here.
    const kinds = new Map(deps.targets.list().map((target) => [target.id, target.kind]));
    const result: AppSettingsDocument['secrets']['targets'] = {};
    for (const id of deps.targetSecrets.ids()) {
      const kind = kinds.get(id);
      if (kind === undefined) continue;
      const files: Partial<Record<TargetSecretFile, string>> = {};
      for (const file of SECRET_FILES) {
        if (level === 'no_signin' && file === 'rclone.conf' && SIGNIN_KINDS.has(kind)) continue;
        const text = deps.targetSecrets.read(id, file);
        if (text !== null) files[file] = text;
      }
      if (Object.keys(files).length > 0) result[id] = files;
    }
    return result;
  }

  function notify(): AppSettingsDocument['secrets']['notify'] {
    if (level === 'none') return {};
    const result: AppSettingsDocument['secrets']['notify'] = {};
    const emailPassword = deps.notifySecrets.get('email-password');
    if (emailPassword !== null) result.emailPassword = emailPassword;
    const haToken = deps.notifySecrets.get('ha-token');
    if (haToken !== null) result.haToken = haToken;
    // The bot token of Telegram: exactly as the access key of Home Assistant, at the same level and nowhere else.
    const telegramToken = deps.notifySecrets.get('telegram-token');
    if (telegramToken !== null) result.telegramToken = telegramToken;
    for (const [name, file] of Object.entries(PUSH_SECRETS) as [keyof typeof PUSH_SECRETS, NotifySecretName][]) {
      const secret = deps.notifySecrets.get(file);
      if (secret !== null) result[name] = secret;
    }
    return result;
  }

  function googleClient(): AppSettingsDocument['secrets']['googleClient'] {
    if (level === 'none') return null;
    const client = deps.googleClient.get();
    return client === null ? null : { clientId: client.clientId, clientSecret: client.clientSecret };
  }

  return {
    build(targetId: string, now: Date): AppSettingsDocument {
      const tables = readTables(deps.db);
      // Settings through the store, so a later change of how a setting is kept reaches the document too.
      tables.settings = EXPORTED_SETTINGS.flatMap((key) => {
        const value = deps.settings.get(key);
        return value === null ? [] : [{ key, value }];
      });
      return {
        format: FORMAT,
        version: 1,
        schemaVersion: MIGRATIONS.length,
        appVersion: deps.appVersion,
        savedAt: now.toISOString(),
        installId: deps.installId(),
        takenOverFrom: deps.targets.get(targetId)?.takenFrom ?? null,
        serverName: deps.serverName,
        statesHost: deps.statesHost(),
        tables,
        secrets: { targets: targetSecrets(), googleClient: googleClient(), notify: notify() },
      };
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/** A database at `version`: MIGRATIONS[0 .. version-1], foreign keys on as in openDatabase. The caller closes it. */
function databaseAt(version: number): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  try {
    // The rows of a document hold no secret, but they too stay in memory: no temporary file of SQLite either.
    db.exec('pragma temp_store = memory');
    db.exec('pragma foreign_keys = on');
    for (let v = 0; v < version; v++) db.exec(MIGRATIONS[v]!);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/**
 * Design 3.3 Schritt 5: every table of the document is one of EXPORT_TABLES that the schema of the document has, every
 * row an object of SQLite values, every column one the table had at that schema and one that is exported.
 */
function checkTables(db: DatabaseSync, tables: Record<string, unknown>): void {
  const known = new Set(
    (db.prepare("select name from sqlite_master where type = 'table'").all() as unknown as { name: string }[]).map((row) => row.name),
  );
  for (const [table, rows] of Object.entries(tables)) {
    if (!Object.hasOwn(EXPORT_TABLES, table) || !known.has(table) || !Array.isArray(rows)) throw damaged();
    const has = new Set(columnsOf(db, table));
    const exported = EXPORT_TABLES[table]!;
    for (const row of rows as unknown[]) {
      if (!isObject(row)) throw damaged();
      const columns = Object.keys(row);
      if (columns.length === 0) throw damaged();
      for (const column of columns) {
        if (!has.has(column) || (exported !== 'all' && !exported.includes(column))) throw damaged();
        const value = row[column];
        if (!(value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))) throw damaged();
      }
    }
  }
}

function parseSecrets(value: unknown): AppSettingsDocument['secrets'] {
  if (!isObject(value)) throw damaged();
  const { targets, googleClient, notify, ...rest } = value;
  if (Object.keys(rest).length > 0 || !isObject(targets) || !isObject(notify)) throw damaged();
  const files: AppSettingsDocument['secrets']['targets'] = {};
  for (const [id, entry] of Object.entries(targets)) {
    // Only a UUID names a folder of secrets (TargetSecrets): nothing here can lead out of it.
    if (!UUID.test(id) || !isObject(entry)) throw damaged();
    const own: Partial<Record<TargetSecretFile, string>> = {};
    for (const [file, text] of Object.entries(entry)) {
      if (!SECRET_FILES.includes(file as TargetSecretFile) || typeof text !== 'string') throw damaged();
      own[file as TargetSecretFile] = text;
    }
    files[id] = own;
  }
  let client: AppSettingsDocument['secrets']['googleClient'] = null;
  if (googleClient !== null) {
    if (!isObject(googleClient) || Object.keys(googleClient).length !== 2) throw damaged();
    const { clientId, clientSecret } = googleClient;
    if (typeof clientId !== 'string' || typeof clientSecret !== 'string') throw damaged();
    client = { clientId, clientSecret };
  }
  const told: AppSettingsDocument['secrets']['notify'] = {};
  for (const [name, text] of Object.entries(notify)) {
    if ((name !== 'emailPassword' && name !== 'haToken' && name !== 'telegramToken' && !isPushSecret(name)) || typeof text !== 'string') throw damaged();
    told[name] = text;
  }
  return { targets: files, googleClient: client, notify: told };
}

/**
 * Form, Version, Tabellen, keine fremden Spalten (Design 3.3 Schritte 5, 6). A document of a newer form or schema is
 * connect_settings_newer with its appVersion (a short version text, else null) and is not read further; everything
 * else that is not right is connect_settings_damaged. Settings are not checked by key here: migrateDocumentTables
 * takes only those of EXPORTED_SETTINGS.
 */
export function parseAppSettingsDocument(json: string): AppSettingsDocument {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw damaged();
  }
  if (!isObject(value) || value.format !== FORMAT) throw damaged();
  const versionText = typeof value.appVersion === 'string' && VERSION_TEXT.test(value.appVersion) ? value.appVersion : null;
  const { version, schemaVersion } = value;
  if (typeof version !== 'number' || !Number.isInteger(version)) throw damaged();
  if (version > 1) throw new AppSettingsDocumentError('connect_settings_newer', versionText);
  if (version !== 1) throw damaged();
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) throw damaged();
  if (schemaVersion > MIGRATIONS.length) throw new AppSettingsDocumentError('connect_settings_newer', versionText);

  for (const key of Object.keys(value)) if (!TOP_KEYS.has(key)) throw damaged();
  const { appVersion, savedAt, installId, takenOverFrom, serverName, statesHost, tables } = value;
  if (typeof appVersion !== 'string' || !isTime(savedAt) || typeof installId !== 'string' || installId === '') throw damaged();
  if (takenOverFrom !== null && typeof takenOverFrom !== 'string') throw damaged();
  if (typeof serverName !== 'string' || typeof statesHost !== 'string' || statesHost === '') throw damaged();
  if (!isObject(tables)) throw damaged();
  const secrets = parseSecrets(value.secrets);

  let db: DatabaseSync;
  try {
    db = databaseAt(schemaVersion);
  } catch {
    throw damaged();
  }
  try {
    checkTables(db, tables);
  } catch (err) {
    if (err instanceof AppSettingsDocumentError) throw err;
    throw damaged();
  } finally {
    db.close();
  }
  return {
    format: FORMAT, version: 1, schemaVersion, appVersion, savedAt, installId, takenOverFrom, serverName, statesHost,
    tables: Object.fromEntries(Object.entries(tables as Record<string, Record<string, unknown>[]>)
      .map(([table, rows]) => [table, rows.map((row) => ({ ...row }))])),
    secrets,
  };
}

/** JSON as a column of the stores holds it: an object, or a list of texts. */
type JsonShape = 'object' | 'texts';

/**
 * Minor 3 of the review: the columns the stores read with JSON.parse (a damaged one throws there, on purpose), each
 * with its shape. SQLite takes any text in them; a document not written by this app could hold anything.
 */
const JSON_COLUMNS: Readonly<Record<string, Readonly<Record<string, JsonShape>>>> = {
  targets: { settings: 'object' },
  items: { target_ids: 'texts', excluded: 'texts' },
  areas: { target_ids: 'texts' },
  containers: { path_choices: 'object' },
  notify_channels: { settings: 'object' },
};

function hasShape(text: unknown, shape: JsonShape): boolean {
  if (typeof text !== 'string') return false;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return shape === 'object' ? isObject(value) : Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * The rows as the stores will read them, after the migrations: every JSON column of JSON_COLUMNS in its shape, every
 * target id a UUID (it names the target's folder of secrets, TargetSecrets). Etappe 9: every row of target_kinds belongs
 * to a target of the document, and its numbers, when it has them, are ones retentionOf takes (numbers the app never
 * writes must never reach restic forget). Otherwise connect_settings_damaged.
 */
function checkColumns(tables: Record<string, Record<string, unknown>[]>): void {
  for (const [table, columns] of Object.entries(JSON_COLUMNS)) {
    for (const row of tables[table] ?? []) {
      for (const [column, shape] of Object.entries(columns)) if (!hasShape(row[column], shape)) throw damaged();
    }
  }
  for (const row of tables.targets ?? []) if (typeof row.id !== 'string' || !UUID.test(row.id)) throw damaged();
  const targetIds = new Set((tables.targets ?? []).map((row) => row.id));
  for (const row of tables.target_kinds ?? []) {
    if (!targetIds.has(row.target_id)) throw damaged();
    if (row.keep_daily === null) continue;
    if (retentionOf({ daily: row.keep_daily, weekly: row.keep_weekly, monthly: row.keep_monthly }) === null) throw damaged();
  }
}

/**
 * Design 3.4 Schritt 1: Datenbank im Speicher, MIGRATIONS bis schemaVersion, Zeilen hinein, übrige Migrationen, die
 * Tabellen aus EXPORT_TABLES heraus (PD6: the same steps as an update). A row the database refuses (a broken rule, a
 * reference to nothing) makes the document connect_settings_damaged, without the database's message.
 */
export function migrateDocumentTables(document: AppSettingsDocument): Record<string, Record<string, unknown>[]> {
  const version = document.schemaVersion;
  if (!Number.isInteger(version) || version < 1) throw damaged();
  if (version > MIGRATIONS.length) {
    const versionText = VERSION_TEXT.test(document.appVersion) ? document.appVersion : null;
    throw new AppSettingsDocumentError('connect_settings_newer', versionText);
  }
  let db: DatabaseSync;
  try {
    db = databaseAt(version);
  } catch {
    throw damaged();
  }
  try {
    checkTables(db, document.tables);
    // A table before the tables that refer to it: the order of EXPORT_TABLES.
    for (const table of Object.keys(EXPORT_TABLES)) {
      const rows = document.tables[table];
      if (rows === undefined) continue;
      const fill = FILLED_IN_MEMORY[table] ?? {};
      for (const given of rows) {
        if (table === 'settings' && !EXPORTED_SETTINGS.includes(given.key as string)) continue;
        const row: Record<string, unknown> = { ...given };
        for (const [column, value] of Object.entries(fill)) if (!(column in row)) row[column] = value(document);
        const columns = Object.keys(row);
        db.prepare(`insert into ${quote(table)} (${columns.map(quote).join(', ')}) values (${columns.map(() => '?').join(', ')})`)
          .run(...(columns.map((column) => row[column]) as (string | number | null)[]));
      }
    }
    for (let v = version; v < MIGRATIONS.length; v++) db.exec(MIGRATIONS[v]!);
    const tables = readTables(db);
    checkColumns(tables);
    return tables;
  } catch (err) {
    if (err instanceof AppSettingsDocumentError) throw err;
    throw damaged();
  } finally {
    db.close();
  }
}
