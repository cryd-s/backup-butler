import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleClientStore } from '../google/client-store.ts';
import { CATCH_UP_SETTING } from '../schedule/scheduler.ts';
import { DEFAULT_SCHEDULE_SETTING } from '../schedule/target-schedule.ts';
import { NotifySecrets } from '../secrets/notify.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets, type TargetSecretFile } from '../secrets/targets.ts';
import { AccountStore } from '../store/account.ts';
import { INSTALL_ID_SETTING, STATES_HOST_SETTING } from '../store/app-identity.ts';
import { openDatabase } from '../store/db.ts';
import { MIGRATIONS } from '../store/migrations.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore, type Target, type TargetSettings } from '../store/targets.ts';
import type { TargetKind } from '../api-types.ts';
import type { AppSettingsDocument } from './types.ts';
import {
  APP_SETTINGS_SECRETS,
  AppSettingsDocumentError,
  createDocumentSource,
  EXPORT_TABLES,
  EXPORTED_SETTINGS,
  migrateDocumentTables,
  NEVER_EXPORTED,
  parseAppSettingsDocument,
  type AppSettingsSecretLevel,
} from './document.ts';

// Design 2.2, word for word: the columns of each table that go into the document. A new column or table must be
// decided here and in EXPORT_TABLES (or NEVER_EXPORTED), never slip in or out silently.
const DESIGN_COLUMNS: Record<string, string[]> = {
  settings: ['key', 'value'],
  targets: [
    'id', 'name', 'kind', 'location', 'repo_id', 'created_at', 'settings', 'chunker_from', 'chunker_polynomial',
    'upload_limit_mbit', 'schedule', 'keep_daily', 'keep_weekly', 'keep_monthly', 'last_pruned_at', 'expected_states',
  ],
  // Etappe 9 (Design 9, E9-22): schedule and numbers per kind, never a due time.
  target_kinds: ['target_id', 'kind', 'schedule', 'keep_daily', 'keep_weekly', 'keep_monthly'],
  target_checks: ['target_id', 'percent', 'next_group', 'created_at'],
  areas: ['kind', 'target_ids'],
  items: ['id', 'kind', 'ref', 'name', 'enabled', 'excluded', 'created_at', 'target_ids', 'keep_daily', 'keep_weekly', 'keep_monthly'],
  item_state: ['item_id', 'last_size_bytes', 'hold_bytes'],
  item_target_state: [
    'item_id', 'target_id', 'last_success_at', 'last_duration_seconds', 'last_result', 'last_warning', 'last_snapshot_id',
    'first_complete', 'copied_from', 'copied_state_at',
  ],
  containers: ['item_id', 'stop_wait_seconds', 'path_choices'],
  container_needs: ['item_id', 'needs_item_id', 'origin', 'created_at'],
  container_suggestions_refused: ['item_id', 'needs_name', 'refused_at'],
  vms: ['item_id', 'shutdown_wait_seconds', 'force_off'],
  notify_channels: ['kind', 'enabled', 'on_errors', 'on_warnings', 'after_runs', 'weekly', 'settings', 'pinned_cert'],
};

const DESIGN_NEVER = [
  'account', 'sessions', 'runs', 'run_steps', 'stopped_units', 'set_aside', 'notify_told', 'status_seen', 'notify_outbox',
  'notify_runs',
  // Etappe 11 (T7.2).
  'protected_days',
];

const PASSWORD = 'test-passwort-123';
const ACCOUNT_HASH = 'scrypt$test-hash-des-kontos-0123456789abcdef';
const SESSION = 'test-sitzung-0123456789abcdef';
const GOOGLE = { clientId: '123456-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com', clientSecret: 'test-google-geheimnis-xyz' };
const EMAIL_PASSWORD = 'test-mailpasswort-456';
const HA_TOKEN = 'test-ha-token-789';
// Made up, in the form of a bot token of Telegram.
const TELEGRAM_TOKEN = '000000:TEST-kein-echter-Schluessel';
const STALE_ID = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
const STALE_SECRET = 'test-zugang-entfernt-000';

/** The secret files each kind gets in the fixture; the content names kind and file, so a search finds each. */
const FILES_OF: Record<TargetKind, TargetSecretFile[]> = {
  local: [],
  usb: [],
  nas: ['rclone.conf'],
  storagebox: ['ssh-key', 'ssh-key.pub', 'known_hosts'],
  sftp: ['ssh-key', 'ssh-key.pub', 'known_hosts', 'rclone.conf'],
  onedrive: ['rclone.conf'],
  gdrive: ['rclone.conf'],
  s3: ['s3.json'],
};
const content = (kind: TargetKind, file: TargetSecretFile): string => `test-zugang-${kind}-${file}`;

const SETTINGS_OF: Record<TargetKind, { location?: string; settings?: TargetSettings }> = {
  local: { location: '/mnt/test/lokal' },
  usb: { location: '/mnt/disks/test-usb' },
  nas: { settings: { host: 'nas.test', port: 445, share: 'backup', user: 'test-nutzer', path: 'unraid' } },
  storagebox: { settings: { host: 'box.test', port: 23, user: 'u-test', path: 'unraid', auth: 'key' } },
  sftp: { settings: { host: 'sftp.test', port: 22, user: 'test-nutzer', path: '/backup', auth: 'key' } },
  onedrive: { settings: { path: 'Unraid-Backup', driveId: 'test-drive', driveType: 'personal' } },
  gdrive: { settings: { path: 'Unraid-Backup' } },
  s3: {
    settings: {
      provider: 'other', endpoint: 's3.test', region: 'eu', bucket: 'test-bucket', path: 'unraid', bucketLookup: 'dns',
    },
  },
};
const KINDS = Object.keys(SETTINGS_OF) as TargetKind[];

function tablesOf(db: DatabaseSync): string[] {
  const rows = db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").all();
  return (rows as unknown as { name: string }[]).map((row) => row.name);
}

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`pragma table_info("${table}")`).all() as unknown as { name: string }[]).map((row) => row.name);
}

function memoryDatabase(version = MIGRATIONS.length): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (let v = 0; v < version; v++) db.exec(MIGRATIONS[v]!);
  return db;
}

/** Every file below dir with its size, to show that building leaves the folder as it was. */
function filesBelow(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => `${path.relative(dir, file)}:${fs.statSync(file).isFile() ? fs.statSync(file).size : 'dir'}`)
    .sort();
}

function expectError(json: string, code: 'connect_settings_damaged' | 'connect_settings_newer'): AppSettingsDocumentError {
  let caught: unknown;
  try {
    parseAppSettingsDocument(json);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AppSettingsDocumentError);
  const err = caught as AppSettingsDocumentError;
  expect(err.code).toBe(code);
  // A code, never a piece of the document.
  expect(err.cause).toBeUndefined();
  expect(err.message.length).toBeLessThan(80);
  for (const piece of ['test-', 'Lokal', 'Unraid', 'scrypt']) expect(err.message).not.toContain(piece);
  return err;
}

describe('the document of the settings', () => {
  let dir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let settings: SettingsStore;
  let targetSecrets: TargetSecrets;
  let googleClient: GoogleClientStore;
  let notifySecrets: NotifySecrets;
  let emergencyKey: string;
  let byKind: Record<TargetKind, Target>;
  const now = new Date('2026-12-10T08:00:00.000Z');

  function source(level?: AppSettingsSecretLevel) {
    return createDocumentSource({
      db, targets, settings, targetSecrets, googleClient, notifySecrets,
      appVersion: '1.4.0', serverName: 'Test-Server', statesHost: () => 'test-staende', installId: () => 'install-a',
      ...(level === undefined ? {} : { level }),
    });
  }

  function build(level?: AppSettingsSecretLevel, targetId = byKind.local.id): AppSettingsDocument {
    return source(level).build(targetId, now);
  }

  /** Every secret value of the fixture, with a name for a readable failure. */
  function allSecretFileContents(): [string, string][] {
    const list: [string, string][] = [];
    for (const kind of KINDS) for (const file of FILES_OF[kind]) list.push([`${kind}/${file}`, content(kind, file)]);
    list.push(['stale target', STALE_SECRET], ['google id', GOOGLE.clientId], ['google secret', GOOGLE.clientSecret]);
    list.push(['mail password', EMAIL_PASSWORD], ['ha token', HA_TOKEN], ['telegram token', TELEGRAM_TOKEN]);
    return list;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'document-'));
    db = openDatabase(dir);
    let tick = 0;
    targets = new TargetStore(db, () => new Date(Date.UTC(2026, 11, 1, 10, 0, tick++)));
    settings = new SettingsStore(db);
    targetSecrets = new TargetSecrets(dir);
    googleClient = new GoogleClientStore(path.join(dir, 'secrets', 'google-client.json'));
    notifySecrets = new NotifySecrets(dir);

    const secrets = new SecretStore(dir);
    secrets.setBackupPassword(PASSWORD);
    emergencyKey = secrets.emergencyKey();
    new AccountStore(db).create('test-konto', ACCOUNT_HASH);
    db.prepare('insert into sessions (token_hash, created_at, last_seen_at, expires_at) values (?, ?, ?, ?)')
      .run(SESSION, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z');

    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '03:00' }));
    settings.set(CATCH_UP_SETTING, '0');
    settings.set(INSTALL_ID_SETTING, 'install-a');
    settings.set(STATES_HOST_SETTING, 'test-staende');
    settings.set('notify_weekly_last', '2026-12-07T08:00:00.000Z');
    settings.set('emergency_key_confirmed', '1');
    settings.set('first_target_added', '1');

    byKind = {} as Record<TargetKind, Target>;
    for (const kind of KINDS) {
      byKind[kind] = targets.add({ name: `Ziel ${kind}`, kind, repoId: `repo-${kind}`, ...SETTINGS_OF[kind] });
      for (const file of FILES_OF[kind]) targetSecrets.write(byKind[kind].id, file, content(kind, file));
    }
    // A folder of secrets whose target is gone: none of it goes into the document.
    targetSecrets.write(STALE_ID, 'rclone.conf', STALE_SECRET);
    const local = byKind.local.id;
    targets.setSpace(local, { freeBytes: 10, totalBytes: 20 }, '2026-12-09T00:00:00.000Z');
    targets.setUsedBytes(local, 5);
    targets.setChunkerPolynomial(local, 'abc123');
    targets.setLastPrunedAt(local, '2026-12-08T00:00:00.000Z');
    targets.setExpectedStates(local, 7);
    targets.appSettingsFailed(local, '2026-12-09T00:00:00.000Z');
    targets.takenOver(byKind.nas.id, '2026-12-09T00:00:00.000Z', 'install-b');
    targets.setTakenFrom(byKind.s3.id, 'install-c', '2026-12-05T00:00:00.000Z');
    targets.setCheckPercent(local, 10);
    targets.beginCheckRound(local, '2026-12-09T00:00:00.000Z');
    targets.checkDamaged(byKind.usb.id, '2026-12-09T00:00:00.000Z', { errors: 1, brokenPacks: 1, repairIndex: false });
    // Etappe 9: Docker in the local target on Sundays with its due times, the VMs of the USB-Platte with their own
    // numbers, and the kinds the USB-Platte missed.
    db.prepare(
      `insert into target_kinds (target_id, kind, schedule, next_due_at, last_scheduled_at, keep_daily, keep_weekly, keep_monthly)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(local, 'docker', '{"kind":"weekdays","weekdays":[7],"time":"04:00"}', '2026-12-13T03:00:00.000Z', '2026-12-06T03:00:00.000Z',
      null, null, null);
    db.prepare('insert into target_kinds (target_id, kind, keep_daily, keep_weekly, keep_monthly) values (?, ?, ?, ?, ?)')
      .run(byKind.usb.id, 'vms', 2, 1, 3);
    targets.setMissedAt(byKind.usb.id, '2026-12-08T02:00:00.000Z', ['vms']);

    db.prepare("insert into areas (kind, target_ids) values ('folders', ?)").run(JSON.stringify([local]));
    const item = db.prepare(
      `insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids, keep_daily, ticked_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    item.run('item-f', 'folders', '/mnt/user/test', 'Test-Ordner', 1, '[]', '2026-12-01T00:00:00.000Z', JSON.stringify([local]), 3,
      JSON.stringify({ [local]: '2026-12-02T00:00:00.000Z' }));
    item.run('item-c', 'docker', 'test-container', 'test-container', 0, '[]', '2026-12-01T00:00:00.000Z', '[]', null, '{}');
    item.run('item-d', 'docker', 'test-datenbank', 'test-datenbank', 1, '[]', '2026-12-01T00:00:00.000Z', '[]', null, '{}');
    item.run('item-v', 'vms', 'aaaaaaaa-0000-4000-8000-000000000001', 'Test-VM', 0, '[]', '2026-12-01T00:00:00.000Z', '[]', null, '{}');
    db.prepare('insert into item_state (item_id, last_size_bytes, hold_bytes) values (?, ?, ?)').run('item-f', 100, 50);
    db.prepare(
      `insert into item_target_state (item_id, target_id, last_success_at, last_duration_seconds, last_result, last_snapshot_id,
       first_complete, upload_done_bytes, upload_total_bytes, upload_rate, upload_progress_at, copied_from, copied_state_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('item-f', local, '2026-12-09T03:00:00.000Z', 12, 'ok', 'snap-1', 1, 5, 10, 1, '2026-12-09T03:00:00.000Z', null, null);
    db.prepare('insert into containers (item_id, stop_wait_seconds, path_choices, last_container_id, start_failed_at) values (?, ?, ?, ?, ?)')
      .run('item-c', 30, '{}', 'test-container-id', '2026-12-09T00:00:00.000Z');
    db.prepare('insert into container_needs (item_id, needs_item_id, origin, created_at) values (?, ?, ?, ?)')
      .run('item-c', 'item-d', 'owner', '2026-12-01T00:00:00.000Z');
    db.prepare('insert into container_suggestions_refused (item_id, needs_name, refused_at) values (?, ?, ?)')
      .run('item-c', 'test-cache', '2026-12-01T00:00:00.000Z');
    db.prepare('insert into vms (item_id, shutdown_wait_seconds, force_off, start_failed_at, restore_incomplete_at) values (?, ?, ?, ?, ?)')
      .run('item-v', 120, 1, '2026-12-09T00:00:00.000Z', null);
    db.prepare(
      `insert into notify_channels (kind, enabled, on_errors, on_warnings, after_runs, weekly, settings, pinned_cert, last_ok_at,
       failing_since, last_failure, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('email', 1, 1, 0, 1, 1, JSON.stringify({ host: 'mail.test', port: 587 }), 'AB:CD', '2026-12-09T00:00:00.000Z', null,
      'timeout', '2026-12-01T00:00:00.000Z');
    db.prepare("insert into runs (id, trigger, scope, queued_at, finished_at) values ('run-1', 'manual', '{}', ?, ?)")
      .run('2026-12-09T00:00:00.000Z', '2026-12-09T00:01:00.000Z');
    db.prepare("insert into run_steps (run_id, at, level, code, data) values ('run-1', ?, 'info', 'test-step', '{}')")
      .run('2026-12-09T00:00:00.000Z');
    db.prepare("insert into notify_runs (run_id, at) values ('run-1', ?)").run('2026-12-09T00:02:00.000Z');
    db.prepare("insert into notify_told (channel, key, level, told_at) values ('email', 'test-key', 'error', ?)").run('2026-12-09T00:00:00.000Z');
    db.prepare("insert into status_seen (key, first_seen_at, last_seen_at, sightings, reason) values ('test-key', ?, ?, 1, '{}')")
      .run('2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z');
    db.prepare(
      `insert into notify_outbox (channel, created_at, next_try_at, subject, body, short_body, kind)
       values ('email', ?, ?, 'test-betreff', 'test-text', 'test-kurz', 'state')`,
    ).run('2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z');
    db.prepare(
      `insert into stopped_units (kind, unit_id, name, purpose, stopped_at) values ('container', 'test-unit', 'test-container', 'backup', ?)`,
    ).run('2026-12-09T00:00:00.000Z');
    db.prepare("insert into set_aside (id, path, original_path, created_at) values ('aside-1', '/mnt/test/a', '/mnt/test/b', ?)")
      .run('2026-12-09T00:00:00.000Z');

    googleClient.set(GOOGLE);
    notifySecrets.set('email-password', EMAIL_PASSWORD);
    notifySecrets.set('ha-token', HA_TOKEN);
    notifySecrets.set('telegram-token', TELEGRAM_TOKEN);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('every table of MIGRATIONS is either exported or in NEVER_EXPORTED', () => {
    const memory = memoryDatabase();
    const tables = tablesOf(memory);
    memory.close();
    // Schema 10 (Etappe 6), 11 and 13 are on this branch: their tables must be decided too.
    expect(tables).toEqual(expect.arrayContaining(['notify_channels', 'notify_told', 'notify_runs', 'target_checks', 'target_kinds']));
    for (const table of tables) {
      const exported = Object.hasOwn(EXPORT_TABLES, table);
      const never = NEVER_EXPORTED.includes(table);
      expect({ table, decided: exported !== never }).toEqual({ table, decided: true });
    }
    // No name in either list that the schema does not have.
    for (const table of [...Object.keys(EXPORT_TABLES), ...NEVER_EXPORTED]) expect(tables).toContain(table);
    expect([...NEVER_EXPORTED].sort()).toEqual([...DESIGN_NEVER].sort());
  });

  it('protected_days is in NEVER_EXPORTED', () => {
    expect(NEVER_EXPORTED).toContain('protected_days');
    expect(Object.hasOwn(EXPORT_TABLES, 'protected_days')).toBe(false);
    // A row of it never goes into a document, and a document that carries the table is damaged.
    db.prepare("insert into protected_days (day, bytes, at) values ('2026-12-08', 987654321, '2026-12-08T02:10:00.000Z')").run();
    const document = build('all');
    expect(Object.keys(document.tables)).not.toContain('protected_days');
    expect(JSON.stringify(document)).not.toContain('987654321');
    const carrying = structuredClone(document) as AppSettingsDocument & { tables: Record<string, unknown> };
    carrying.tables.protected_days = [{ day: '2026-12-08', bytes: 1, at: '2026-12-08T02:10:00.000Z' }];
    expectError(JSON.stringify(carrying), 'connect_settings_damaged');
  });

  it('the columns of each table are exactly those of Design 2.2', () => {
    const memory = memoryDatabase();
    const resolved = Object.fromEntries(Object.entries(EXPORT_TABLES).map(([table, columns]) =>
      [table, [...(columns === 'all' ? columnsOf(memory, table) : columns)].sort()]));
    for (const [table, columns] of Object.entries(EXPORT_TABLES)) {
      if (columns === 'all') continue;
      for (const column of columns) expect(columnsOf(memory, table)).toContain(column);
    }
    memory.close();
    const design = Object.fromEntries(Object.entries(DESIGN_COLUMNS).map(([table, columns]) => [table, [...columns].sort()]));
    expect(resolved).toEqual(design);

    const document = build();
    expect(Object.keys(document.tables).sort()).toEqual(Object.keys(DESIGN_COLUMNS).sort());
    for (const [table, rows] of Object.entries(document.tables)) {
      expect(rows.length, table).toBeGreaterThan(0);
      for (const row of rows) expect([table, Object.keys(row).sort()]).toEqual([table, design[table]]);
    }
    expect(document.tables.targets).toHaveLength(KINDS.length);
    expect(document.tables.target_checks).toHaveLength(KINDS.length);
    expect(document.tables.targets!.find((row) => row.id === byKind.local.id)).toEqual({
      id: byKind.local.id, name: 'Ziel local', kind: 'local', location: '/mnt/test/lokal', repo_id: 'repo-local',
      created_at: byKind.local.createdAt, settings: '{}', chunker_from: null, chunker_polynomial: 'abc123',
      upload_limit_mbit: null, schedule: null, keep_daily: 7, keep_weekly: 4, keep_monthly: 12,
      last_pruned_at: '2026-12-08T00:00:00.000Z', expected_states: 7,
    });
    expect(document.tables.target_checks!.find((row) => row.target_id === byKind.local.id)).toEqual({
      target_id: byKind.local.id, percent: 10, next_group: 0, created_at: byKind.local.createdAt,
    });
    expect(document.tables.notify_channels).toEqual([{
      kind: 'email', enabled: 1, on_errors: 1, on_warnings: 0, after_runs: 1, weekly: 1,
      settings: JSON.stringify({ host: 'mail.test', port: 587 }), pinned_cert: 'AB:CD',
    }]);
    expect(document.tables.containers).toEqual([{ item_id: 'item-c', stop_wait_seconds: 30, path_choices: '{}' }]);
    expect(document.tables.vms).toEqual([{ item_id: 'item-v', shutdown_wait_seconds: 120, force_off: 1 }]);
  });

  it('target_kinds is exported after targets with target_id, kind, schedule and the numbers, never a due time; missed_areas never', () => {
    // The order of writing: the table right after targets.
    const order = Object.keys(EXPORT_TABLES);
    expect(order.indexOf('target_kinds')).toBe(order.indexOf('targets') + 1);
    const document = build();
    expect(Object.keys(document.tables).indexOf('target_kinds')).toBe(Object.keys(document.tables).indexOf('targets') + 1);
    expect(document.tables.target_kinds).toEqual([
      {
        target_id: byKind.local.id, kind: 'docker', schedule: '{"kind":"weekdays","weekdays":[7],"time":"04:00"}',
        keep_daily: null, keep_weekly: null, keep_monthly: null,
      },
      { target_id: byKind.usb.id, kind: 'vms', schedule: null, keep_daily: 2, keep_weekly: 1, keep_monthly: 3 },
    ]);
    const text = JSON.stringify(document);
    for (const piece of ['next_due_at', 'last_scheduled_at', '2026-12-13T03:00:00.000Z', '2026-12-06T03:00:00.000Z', 'missed_areas', 'missed_at']) {
      expect(text, piece).not.toContain(piece);
    }
    expect(document.tables.targets!.find((row) => row.id === byKind.usb.id)).not.toHaveProperty('missed_areas');
    // A due time or missed_areas in a document is a foreign column.
    const withDue = structuredClone(document);
    withDue.tables.target_kinds![0]!.next_due_at = '2026-12-13T03:00:00.000Z';
    expectError(JSON.stringify(withDue), 'connect_settings_damaged');
    const withMissed = structuredClone(document);
    withMissed.tables.targets![0]!.missed_areas = '["vms"]';
    expectError(JSON.stringify(withMissed), 'connect_settings_damaged');
  });

  it('a document of schema 12 comes through migration 13 with no row in target_kinds', () => {
    const doc = structuredClone(build('all'));
    doc.schemaVersion = 12;
    delete doc.tables.target_kinds;
    const tables = migrateDocumentTables(parseAppSettingsDocument(JSON.stringify(doc)));
    expect(tables.target_kinds).toEqual([]);
    // Everything else as written.
    const { target_kinds: _kinds, ...rest } = tables;
    expect(rest).toEqual(doc.tables);
    // A document of schema 12 cannot carry the table yet.
    const early = structuredClone(build('all'));
    early.schemaVersion = 12;
    expectError(JSON.stringify(early), 'connect_settings_damaged');
  });

  it('a document of schema 13 on an app of schema 12 is connect_settings_newer', async () => {
    const document = build('all');
    // Etappe 11: schema 14 (protected_days), then 15 (Telegram); still newer than an app of schema 12.
    expect(document.schemaVersion).toBe(15);
    // The app of Etappe 8: the same code over a copy of MIGRATIONS without migration 13.
    vi.resetModules();
    vi.doMock('../store/migrations.ts', () => ({ MIGRATIONS: MIGRATIONS.slice(0, 12) }));
    try {
      const older = await import('./document.ts');
      let caught: unknown;
      try {
        older.parseAppSettingsDocument(JSON.stringify({ ...document, appVersion: '1.4.0' }));
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ name: 'AppSettingsDocumentError', code: 'connect_settings_newer', appVersion: '1.4.0' });
      expect(() => older.migrateDocumentTables(document)).toThrow(expect.objectContaining({ code: 'connect_settings_newer' }));
      // Its own documents still go through.
      const own = structuredClone(document);
      own.schemaVersion = 12;
      delete own.tables.target_kinds;
      expect(older.parseAppSettingsDocument(JSON.stringify(own)).schemaVersion).toBe(12);
    } finally {
      vi.doUnmock('../store/migrations.ts');
      vi.resetModules();
    }
  });

  it('a row of target_kinds of a target not in the document, or with numbers the app never takes, makes the document damaged', () => {
    const variants: ((doc: AppSettingsDocument) => void)[] = [
      (doc) => { doc.tables.target_kinds![0]!.target_id = 'aaaaaaaa-0000-4000-8000-0000000000ff'; },
      (doc) => { Object.assign(doc.tables.target_kinds![1]!, { keep_daily: 0, keep_weekly: 0, keep_monthly: 0 }); },
      (doc) => { Object.assign(doc.tables.target_kinds![1]!, { keep_daily: 1000 }); },
      (doc) => { Object.assign(doc.tables.target_kinds![1]!, { keep_daily: 1.5 }); },
      // Only some numbers: the rule of the table.
      (doc) => { Object.assign(doc.tables.target_kinds![1]!, { keep_weekly: null }); },
      (doc) => { doc.tables.target_kinds![0]!.kind = 'container'; },
    ];
    for (const [i, change] of variants.entries()) {
      const doc = structuredClone(build('all'));
      change(doc);
      let caught: unknown;
      try {
        migrateDocumentTables(parseAppSettingsDocument(JSON.stringify(doc)));
      } catch (err) {
        caught = err;
      }
      expect([i, (caught as AppSettingsDocumentError | undefined)?.code]).toEqual([i, 'connect_settings_damaged']);
    }
    // A schedule that is no JSON stays text, as at a target: the scheduler logs it and the card says to set it anew.
    const doc = structuredClone(build('all'));
    doc.tables.target_kinds![0]!.schedule = 'x{';
    expect(migrateDocumentTables(parseAppSettingsDocument(JSON.stringify(doc))).target_kinds![0]!.schedule).toBe('x{');
  });

  it('only default_schedule and catch_up_missed come from settings', () => {
    expect(EXPORTED_SETTINGS).toEqual([DEFAULT_SCHEDULE_SETTING, CATCH_UP_SETTING]);
    expect(build().tables.settings).toEqual([
      { key: 'default_schedule', value: JSON.stringify({ kind: 'daily', time: '03:00' }) },
      { key: 'catch_up_missed', value: '0' },
    ]);
    settings.delete(CATCH_UP_SETTING);
    expect(build().tables.settings).toEqual([{ key: 'default_schedule', value: JSON.stringify({ kind: 'daily', time: '03:00' }) }]);
  });

  it('items come with enabled as stored and without ticked_at', () => {
    const items = build().tables.items!;
    expect(items.map((row) => [row.id, row.enabled])).toEqual([['item-f', 1], ['item-c', 0], ['item-d', 1], ['item-v', 0]]);
    for (const row of items) expect(row).not.toHaveProperty('ticked_at');
    expect(items[0]).toMatchObject({ target_ids: JSON.stringify([byKind.local.id]), keep_daily: 3, keep_weekly: null });
  });

  it('takenOverFrom is taken_from of the target the document is for', () => {
    const forS3 = build('all', byKind.s3.id);
    expect(forS3.takenOverFrom).toBe('install-c');
    expect(build('all', byKind.local.id).takenOverFrom).toBeNull();
    // Taken over BY another (taken_over_by) is not taken_from.
    expect(build('all', byKind.nas.id).takenOverFrom).toBeNull();
    expect(forS3).toMatchObject({
      format: 'unraid-backup-einstellungen', version: 1, schemaVersion: MIGRATIONS.length, appVersion: '1.4.0',
      savedAt: '2026-12-10T08:00:00.000Z', installId: 'install-a', serverName: 'Test-Server', statesHost: 'test-staende',
    });
  });

  it('level all: every file of secrets/targets/<id>, the Google client and the three notify secrets', () => {
    expect(APP_SETTINGS_SECRETS).toBe('all');
    const before = filesBelow(dir);
    const document = build('all');
    // The document exists only in memory: building writes nothing.
    expect(filesBelow(dir)).toEqual(before);
    const expected: Record<string, Record<string, string>> = {};
    for (const kind of KINDS) {
      if (FILES_OF[kind].length === 0) continue;
      expected[byKind[kind].id] = Object.fromEntries(FILES_OF[kind].map((file) => [file, content(kind, file)]));
    }
    expect(document.secrets).toEqual({
      targets: expected, googleClient: GOOGLE, notify: { emailPassword: EMAIL_PASSWORD, haToken: HA_TOKEN, telegramToken: TELEGRAM_TOKEN },
    });
    // Without a level the constant holds.
    expect(build().secrets).toEqual(document.secrets);
    expect(JSON.stringify(document)).not.toContain(STALE_SECRET);
  });

  it('level all without a Google client and notify secrets: null and {}', () => {
    googleClient.remove();
    notifySecrets.remove('email-password');
    expect(build('all').secrets).toMatchObject({ googleClient: null, notify: { haToken: HA_TOKEN } });
    expect(build('all').secrets.notify).not.toHaveProperty('emailPassword');
    notifySecrets.remove('ha-token');
    // The bot token of Telegram goes with exactly as the access key of Home Assistant does, and is left out without one.
    expect(build('all').secrets.notify).toEqual({ telegramToken: TELEGRAM_TOKEN });
    notifySecrets.remove('telegram-token');
    expect(build('all').secrets.notify).toEqual({});
  });

  it('level no_signin: no rclone.conf of onedrive and gdrive anywhere in the document, the rest as all', () => {
    const all = build('all');
    const document = build('no_signin');
    const text = JSON.stringify(document);
    expect(text).not.toContain(content('onedrive', 'rclone.conf'));
    expect(text).not.toContain(content('gdrive', 'rclone.conf'));
    const expected = structuredClone(all.secrets);
    delete expected.targets[byKind.onedrive.id];
    delete expected.targets[byKind.gdrive.id];
    expect(document.secrets).toEqual(expected);
    // The rclone.conf of the other kinds stays.
    expect(document.secrets.targets[byKind.nas.id]).toEqual({ 'rclone.conf': content('nas', 'rclone.conf') });
    expect(document.secrets.targets[byKind.sftp.id]!['rclone.conf']).toBe(content('sftp', 'rclone.conf'));
    expect(document.tables).toEqual(all.tables);
  });

  it('level none: targets {}, googleClient null, notify {}, and no content of a secret file anywhere', () => {
    const document = build('none');
    expect(document.secrets).toEqual({ targets: {}, googleClient: null, notify: {} });
    const text = JSON.stringify(document);
    for (const [name, value] of allSecretFileContents()) expect([name, text.includes(value)]).toEqual([name, false]);
    expect(document.tables).toEqual(build('all').tables);
  });

  it('in every level the document never holds the backup password, the emergency key or the account hash', () => {
    expect(emergencyKey.length).toBeGreaterThan(20);
    const forbidden: [string, string][] = [
      ['backup password', PASSWORD], ['emergency key', emergencyKey], ['emergency key without dashes', emergencyKey.replaceAll('-', '')],
      ['account hash', ACCOUNT_HASH], ['account name', 'test-konto'], ['session', SESSION],
    ];
    for (const level of ['all', 'no_signin', 'none'] as const) {
      for (const targetId of [byKind.local.id, byKind.s3.id]) {
        const text = JSON.stringify(build(level, targetId));
        for (const [name, value] of forbidden) expect([level, name, text.includes(value)]).toEqual([level, name, false]);
        expect(text).not.toContain('password_hash');
      }
    }
  });

  it('parse reads back what build wrote', () => {
    const document = build('all', byKind.s3.id);
    expect(parseAppSettingsDocument(JSON.stringify(document))).toEqual(document);
  });

  it('parse refuses wrong form, wrong version, an unknown table and a foreign column as connect_settings_damaged', () => {
    const good = build('all');
    const variant = (change: (doc: Record<string, unknown>) => void): string => {
      const doc = structuredClone(good) as unknown as Record<string, unknown>;
      change(doc);
      return JSON.stringify(doc);
    };
    const tables = (doc: Record<string, unknown>) => doc.tables as Record<string, Record<string, unknown>[]>;
    const secretsOf = (doc: Record<string, unknown>) => doc.secrets as Record<string, unknown>;

    expectError('', 'connect_settings_damaged');
    expectError('{"format":', 'connect_settings_damaged');
    expectError('[]', 'connect_settings_damaged');
    expectError('null', 'connect_settings_damaged');
    // Wrong form.
    expectError(variant((doc) => { doc.format = 'unraid-backup-notfall'; }), 'connect_settings_damaged');
    expectError(variant((doc) => { delete doc.installId; }), 'connect_settings_damaged');
    expectError(variant((doc) => { doc.savedAt = 'gestern'; }), 'connect_settings_damaged');
    expectError(variant((doc) => { doc.takenOverFrom = 5; }), 'connect_settings_damaged');
    expectError(variant((doc) => { doc.extra = 'test-mehr'; }), 'connect_settings_damaged');
    expectError(variant((doc) => { doc.tables = []; }), 'connect_settings_damaged');
    expectError(variant((doc) => { tables(doc).items = [['item-f']] as never; }), 'connect_settings_damaged');
    expectError(variant((doc) => { tables(doc).items![0]!.name = { test: 1 }; }), 'connect_settings_damaged');
    expectError(variant((doc) => { tables(doc).items![0] = {}; }), 'connect_settings_damaged');
    expectError(variant((doc) => { delete doc.secrets; }), 'connect_settings_damaged');
    expectError(variant((doc) => { secretsOf(doc).googleClient = { clientId: 'x' }; }), 'connect_settings_damaged');
    expectError(variant((doc) => { secretsOf(doc).notify = { backupPassword: 'test-x' }; }), 'connect_settings_damaged');
    expectError(variant((doc) => { secretsOf(doc).notify = { telegramToken: 7 }; }), 'connect_settings_damaged');
    expectError(variant((doc) => { secretsOf(doc).notify = { 'telegram-token': 'test-x' }; }), 'connect_settings_damaged');
    expectError(variant((doc) => {
      (secretsOf(doc).targets as Record<string, Record<string, string>>)[byKind.nas.id]!['backup-password'] = 'test-x';
    }), 'connect_settings_damaged');
    expectError(variant((doc) => {
      (secretsOf(doc).targets as Record<string, unknown>)['../../secrets'] = { 'rclone.conf': 'test-x' };
    }), 'connect_settings_damaged');
    // Wrong version.
    expectError(variant((doc) => { doc.version = '1'; }), 'connect_settings_damaged');
    expectError(variant((doc) => { doc.version = 0; }), 'connect_settings_damaged');
    expectError(variant((doc) => { doc.version = 1.5; }), 'connect_settings_damaged');
    expectError(variant((doc) => { doc.schemaVersion = 0; }), 'connect_settings_damaged');
    expectError(variant((doc) => { doc.schemaVersion = '11'; }), 'connect_settings_damaged');
    // An unknown table, also one that is never exported.
    expectError(variant((doc) => { tables(doc).test_tabelle = [{ a: 1 }]; }), 'connect_settings_damaged');
    expectError(variant((doc) => {
      tables(doc).account = [{ id: 1, username: 'test-konto', password_hash: ACCOUNT_HASH, created_at: '2026-12-01T00:00:00.000Z' }];
    }), 'connect_settings_damaged');
    expectError(variant((doc) => { tables(doc).runs = []; }), 'connect_settings_damaged');
    // A foreign column: one the table does not have, and one it has but that never goes into a document.
    expectError(variant((doc) => { tables(doc).targets![0]!.test_spalte = 1; }), 'connect_settings_damaged');
    expectError(variant((doc) => { tables(doc).targets![0]!.used_bytes = 1; }), 'connect_settings_damaged');
    expectError(variant((doc) => { tables(doc).items![0]!.ticked_at = '{}'; }), 'connect_settings_damaged');
    expectError(variant((doc) => { tables(doc).target_checks![0]!.result = 'ok'; }), 'connect_settings_damaged');
    // A table and a column the schema of the document had not yet (target_checks came with 11, chunker_polynomial with 9).
    const atSchema8 = (doc: Record<string, unknown>) => {
      doc.schemaVersion = 8;
      delete tables(doc).notify_channels;
      for (const row of tables(doc).item_target_state!) {
        delete row.copied_from;
        delete row.copied_state_at;
      }
    };
    expectError(variant((doc) => { atSchema8(doc); }), 'connect_settings_damaged');
    expectError(variant((doc) => { atSchema8(doc); delete tables(doc).target_checks; }), 'connect_settings_damaged');
    const fits8 = variant((doc) => {
      atSchema8(doc);
      delete tables(doc).target_checks;
      delete tables(doc).target_kinds; // came with 13
      for (const row of tables(doc).targets!) delete row.chunker_polynomial;
    });
    expect(parseAppSettingsDocument(fits8).schemaVersion).toBe(8);
  });

  it('parse gives connect_settings_newer with appVersion for version 2 or a newer schemaVersion', () => {
    const good = build('all') as unknown as Record<string, unknown>;
    expect(expectError(JSON.stringify({ ...good, version: 2, appVersion: '9.0.0' }), 'connect_settings_newer').appVersion).toBe('9.0.0');
    // A newer form is not read further: its tables may look different.
    expect(expectError(JSON.stringify({ format: 'unraid-backup-einstellungen', version: 2, appVersion: '9.1.0', tables: 'neu' }),
      'connect_settings_newer').appVersion).toBe('9.1.0');
    const newer = { ...good, schemaVersion: MIGRATIONS.length + 1, appVersion: '8.0.0', tables: { neue_tabelle: [{ a: 1 }] } };
    expect(expectError(JSON.stringify(newer), 'connect_settings_newer').appVersion).toBe('8.0.0');
    // Without a readable version text: null, never whatever stood there.
    expect(expectError(JSON.stringify({ ...good, version: 2, appVersion: 7 }), 'connect_settings_newer').appVersion).toBeNull();
    expect(expectError(JSON.stringify({ ...good, version: 2, appVersion: 'test- <b>' }), 'connect_settings_newer').appVersion).toBeNull();
    expect(new AppSettingsDocumentError('connect_settings_damaged').appVersion).toBeNull();
  });

  it('a channel of Telegram goes out and comes back as written, without its token in any table; schema 14 comes through migration 15', () => {
    const row = {
      kind: 'telegram', enabled: 1, on_errors: 1, on_warnings: 1, after_runs: 0, weekly: 0,
      settings: JSON.stringify({ chatId: '4711', chatLabel: 'Testchat' }), pinned_cert: null,
    };
    db.prepare(
      `insert into notify_channels (kind, enabled, on_errors, on_warnings, after_runs, weekly, settings, pinned_cert, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.kind, row.enabled, row.on_errors, row.on_warnings, row.after_runs, row.weekly, row.settings, row.pinned_cert, '2026-12-20T10:00:00.000Z');
    const document = build('all');
    expect(document.tables.notify_channels!.map((one) => one.kind)).toEqual(['email', 'telegram']);
    expect(document.tables.notify_channels![1]).toEqual(row);
    // The token is in the document once: among the secrets, as the two others are.
    expect(JSON.stringify(document.tables)).not.toContain(TELEGRAM_TOKEN);
    expect(JSON.stringify(document).split(TELEGRAM_TOKEN)).toHaveLength(2);
    expect(JSON.stringify(build('none'))).not.toContain(TELEGRAM_TOKEN);
    const read = parseAppSettingsDocument(JSON.stringify(document));
    expect(migrateDocumentTables(read)).toEqual(document.tables);

    // A document of the schema before: both channels of before come through the new table as they were.
    const older = structuredClone(build('all'));
    older.schemaVersion = 14;
    older.tables.notify_channels = older.tables.notify_channels!.filter((one) => one.kind !== 'telegram');
    older.tables.notify_channels.push({
      kind: 'ha', enabled: 0, on_errors: 1, on_warnings: 1, after_runs: 0, weekly: 0,
      settings: JSON.stringify({ address: 'http://127.0.0.1:8123', service: 'mobile_app_testhandy', serviceLabel: 'Handy-App: testhandy' }),
      pinned_cert: null,
    });
    delete older.secrets.notify.telegramToken;
    expect(migrateDocumentTables(parseAppSettingsDocument(JSON.stringify(older)))).toEqual(older.tables);
    // The schema before knew no kind telegram: such a document is damaged, not taken.
    const early = structuredClone(document);
    early.schemaVersion = 14;
    expect(() => migrateDocumentTables(parseAppSettingsDocument(JSON.stringify(early)))).toThrow(AppSettingsDocumentError);
  });

  it('a document of schema 11 comes through migrateDocumentTables as it was built', () => {
    const document = parseAppSettingsDocument(JSON.stringify(build('all')));
    expect(migrateDocumentTables(document)).toEqual(document.tables);
  });

  it('the folders left out go out and come back unchanged: deeper ones of a folder, absolute ones of a container (Etappe 16)', () => {
    const folder = ['Cache', 'Filme/Metadata', 'Musik/alt/b'];
    const container = ['/mnt/user/appdata/plex/Cache', '/mnt/user/appdata/plex/Library/Metadata'];
    db.prepare('update items set excluded = ? where id = ?').run(JSON.stringify(folder), 'item-f');
    db.prepare('update items set excluded = ? where id = ?').run(JSON.stringify(container), 'item-c');
    // The mark of an expected shrink belongs to this server only.
    settings.set('shrink-expected:item-f', '1');
    const document = parseAppSettingsDocument(JSON.stringify(build('all')));
    const excludedOf = (tables: Record<string, Record<string, unknown>[]>, id: string): unknown =>
      JSON.parse(tables.items!.find((row) => row.id === id)!.excluded as string);
    expect(excludedOf(document.tables, 'item-f')).toEqual(folder);
    expect(excludedOf(document.tables, 'item-c')).toEqual(container);
    expect(JSON.stringify(document)).not.toContain('shrink-expected');
    const back = migrateDocumentTables(document);
    expect(excludedOf(back, 'item-f')).toEqual(folder);
    expect(excludedOf(back, 'item-c')).toEqual(container);
  });

  it('a document of schema 5 comes through the migrations to this version', () => {
    const t1 = 'aaaaaaaa-0000-4000-8000-00000000000a';
    const t2 = 'aaaaaaaa-0000-4000-8000-00000000000b';
    const target = (id: string, name: string, kind: string, location: string) => ({
      id, name, kind, location, repo_id: `repo-${name}`, created_at: '2026-01-01T00:00:00.000Z', settings: '{}', chunker_from: null,
      upload_limit_mbit: null, schedule: null, keep_daily: 7, keep_weekly: 4, keep_monthly: 12, last_pruned_at: null,
      expected_states: 3,
    });
    const old = {
      format: 'unraid-backup-einstellungen', version: 1, schemaVersion: 5, appVersion: '0.5.0',
      savedAt: '2026-01-02T00:00:00.000Z', installId: 'install-alt', takenOverFrom: null, serverName: 'Alter-Server',
      statesHost: 'alter-server',
      tables: {
        settings: [
          { key: 'default_schedule', value: '{"kind":"manual"}' },
          // A setting that is not exported is not taken over (no error: settings are not tied to the schema).
          { key: 'install_id', value: 'install-alt' },
        ],
        targets: [target(t1, 'alt-lokal', 'local', '/mnt/test/alt'), target(t2, 'alt-box', 'storagebox', `storagebox:${t2}`)],
        areas: [{ kind: 'folders', target_ids: JSON.stringify([t1]) }],
        items: [{
          id: 'item-alt', kind: 'folders', ref: '/mnt/user/alt', name: 'Alt', enabled: 1, excluded: '[]',
          created_at: '2026-01-01T00:00:00.000Z', target_ids: JSON.stringify([t1]), keep_daily: null, keep_weekly: null,
          keep_monthly: null,
        }],
        item_state: [{ item_id: 'item-alt', last_size_bytes: 10, hold_bytes: null }],
        item_target_state: [{
          item_id: 'item-alt', target_id: t1, last_success_at: '2026-01-01T03:00:00.000Z', last_duration_seconds: 5,
          last_result: 'ok', last_warning: null, last_snapshot_id: 'snap-alt', first_complete: 1,
        }],
      },
      secrets: { targets: { [t2]: { 'ssh-key': 'test-alter-schluessel' } }, googleClient: null, notify: {} },
    };
    const document = parseAppSettingsDocument(JSON.stringify(old));
    expect(document.secrets).toEqual(old.secrets);
    const tables = migrateDocumentTables(document);

    expect(Object.keys(tables).sort()).toEqual(Object.keys(DESIGN_COLUMNS).sort());
    for (const [table, rows] of Object.entries(tables)) {
      for (const row of rows) expect([table, Object.keys(row).sort()]).toEqual([table, [...DESIGN_COLUMNS[table]!].sort()]);
    }
    expect(tables.settings).toEqual([{ key: 'default_schedule', value: '{"kind":"manual"}' }]);
    // Schema 9: chunker_polynomial, copied_from, copied_state_at; schema 11: a row of target_checks per target.
    expect(tables.targets).toEqual([
      { ...target(t1, 'alt-lokal', 'local', '/mnt/test/alt'), chunker_polynomial: null },
      { ...target(t2, 'alt-box', 'storagebox', `storagebox:${t2}`), chunker_polynomial: null },
    ]);
    expect(tables.target_checks!.map((row) => [row.target_id, row.percent, row.next_group])).toEqual([[t1, 5, 0], [t2, 5, 0]]);
    expect(tables.item_target_state).toEqual([{ ...old.tables.item_target_state[0], copied_from: null, copied_state_at: null }]);
    expect(tables.items).toEqual(old.tables.items);
    expect(tables.item_state).toEqual(old.tables.item_state);
    expect(tables.areas).toEqual(old.tables.areas);
    for (const table of ['containers', 'container_needs', 'container_suggestions_refused', 'vms', 'notify_channels']) {
      expect([table, tables[table]]).toEqual([table, []]);
    }
  });

  it('rows the database refuses make the document damaged, without a piece of it in the error', () => {
    const doc = structuredClone(build('all'));
    doc.tables.targets!.push({ ...doc.tables.targets![0]!, id: 'test-zweites-ziel' }); // the same name and repo_id
    let caught: unknown;
    try {
      migrateDocumentTables(parseAppSettingsDocument(JSON.stringify(doc)));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppSettingsDocumentError);
    expect((caught as AppSettingsDocumentError).code).toBe('connect_settings_damaged');
    expect((caught as AppSettingsDocumentError).cause).toBeUndefined();
    expect((caught as Error).message).not.toContain('Ziel');

    const dangling = structuredClone(build('all'));
    dangling.tables.vms = [{ item_id: 'test-fehlt', shutdown_wait_seconds: 120, force_off: 0 }];
    expect(() => migrateDocumentTables(parseAppSettingsDocument(JSON.stringify(dangling)))).toThrow(AppSettingsDocumentError);
  });

  it('a document with more secrets than the level allows is read as it is', () => {
    // Written with every access; whatever the constant says when it is read, parse keeps all of them (Design 2.10).
    const document = build('all');
    expect(document.secrets.targets[byKind.onedrive.id]).toEqual({ 'rclone.conf': content('onedrive', 'rclone.conf') });
    const read = parseAppSettingsDocument(JSON.stringify(document));
    expect(read.secrets).toEqual(document.secrets);
    expect(read.secrets.googleClient).toEqual(GOOGLE);
    expect(read.secrets.notify).toEqual({ emailPassword: EMAIL_PASSWORD, haToken: HA_TOKEN, telegramToken: TELEGRAM_TOKEN });
    // The tables come through the migrations without a look at the secrets.
    expect(migrateDocumentTables(read)).toEqual(document.tables);
  });
});
