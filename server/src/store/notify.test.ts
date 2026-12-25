import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailSettings, HaSettings, StatusReason, TelegramSettings } from '../api-types.ts';
import { createDocumentSource, EXPORT_TABLES, NEVER_EXPORTED } from '../app-settings/document.ts';
import { openDatabase } from './db.ts';
import { DEFAULT_CHOICES, NotifyStore } from './notify.ts';
import { RunStore } from './runs.ts';
import { SettingsStore } from './settings.ts';
import { TargetStore } from './targets.ts';

const EMAIL: EmailSettings = {
  provider: 'other', host: 'mail.example.org', port: 587, security: 'starttls', user: 'backup@example.org',
  from: 'backup@example.org', to: 'owner@example.org',
};
const HA: HaSettings = { address: 'http://127.0.0.1:8123', service: 'mobile_app_testhandy', serviceLabel: 'Handy-App: testhandy' };
const TELEGRAM: TelegramSettings = { chatId: '4711', chatLabel: 'Testchat' };

function reason(key: string, code: 'overdue' | 'docker_unreachable' = 'docker_unreachable'): StatusReason {
  return code === 'overdue'
    ? { key, level: 'warning', notify: true, code, itemId: 'i1', item: 'Fotos', targetId: 't1', target: 'Lokale Platte', days: 2 }
    : { key, level: 'error', notify: true, code };
}

describe('NotifyStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let clock: Date;
  let store: NotifyStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-'));
    db = openDatabase(dir);
    clock = new Date('2026-12-10T08:00:00.000Z');
    store = new NotifyStore(db, () => clock);
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('saveChannel gives a new channel the default choices and keeps them on a change', () => {
    expect(store.channel('email')).toBeNull();
    expect(store.channels()).toEqual([]);
    const email = store.saveChannel('email', EMAIL, null);
    expect(email).toEqual({
      kind: 'email', settings: EMAIL, choices: DEFAULT_CHOICES.email, pinnedCert: null,
      lastOkAt: null, failingSince: null, lastFailure: null, updatedAt: '2026-12-10T08:00:00.000Z',
    });
    expect(DEFAULT_CHOICES).toEqual({
      email: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: true },
      ha: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false },
      telegram: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false },
      ntfy: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false },
      gotify: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false },
      discord: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false },
    });
    expect(store.saveChannel('ha', HA, 'AB:CD').choices).toEqual(DEFAULT_CHOICES.ha);

    store.setChoices('email', { weekly: false, afterRuns: true });
    store.delivered('email', '2026-12-10T08:30:00.000Z');
    clock = new Date('2026-12-10T09:00:00.000Z');
    const changed = store.saveChannel('email', { ...EMAIL, host: 'smtp.example.org' }, 'EF:01');
    expect(changed).toEqual({
      kind: 'email', settings: { ...EMAIL, host: 'smtp.example.org' }, pinnedCert: 'EF:01',
      choices: { enabled: true, onErrors: true, onWarnings: true, afterRuns: true, weekly: false },
      lastOkAt: '2026-12-10T08:30:00.000Z', failingSince: null, lastFailure: null, updatedAt: '2026-12-10T09:00:00.000Z',
    });
    expect(store.channel('email')).toEqual(changed);
    expect(store.channels().map((c) => c.kind)).toEqual(['email', 'ha']);
    expect(store.channel('ha')).toMatchObject({ kind: 'ha', settings: HA, pinnedCert: 'AB:CD' });
  });

  it('saveChannel takes Telegram as a third channel, after the two others, never with a pinned certificate', () => {
    expect(store.channel('telegram')).toBeNull();
    const saved = store.saveChannel('telegram', TELEGRAM);
    expect(saved).toEqual({
      kind: 'telegram', settings: TELEGRAM, choices: DEFAULT_CHOICES.telegram, pinnedCert: null,
      lastOkAt: null, failingSince: null, lastFailure: null, updatedAt: '2026-12-10T08:00:00.000Z',
    });
    store.saveChannel('ha', HA, null);
    store.saveChannel('email', EMAIL, null);
    expect(store.channels().map((c) => c.kind)).toEqual(['email', 'ha', 'telegram']);
    store.setChoices('telegram', { weekly: true });
    store.gaveUp('telegram', '2026-12-10T08:30:00.000Z', 'telegram_blocked');
    clock = new Date('2026-12-10T09:00:00.000Z');
    expect(store.saveChannel('telegram', { chatId: '-100815', chatLabel: '' })).toEqual({
      kind: 'telegram', settings: { chatId: '-100815', chatLabel: '' }, pinnedCert: null,
      choices: { ...DEFAULT_CHOICES.telegram, weekly: true },
      lastOkAt: null, failingSince: '2026-12-10T08:30:00.000Z', lastFailure: 'telegram_blocked', updatedAt: '2026-12-10T09:00:00.000Z',
    });
    store.removeChannel('telegram');
    expect(store.channels().map((c) => c.kind)).toEqual(['email', 'ha']);
  });

  it('setChoices changes only what is given and is null for a channel not set up', () => {
    expect(store.setChoices('ha', { enabled: false })).toBeNull();
    expect(store.channel('ha')).toBeNull();
    store.saveChannel('ha', HA, null);
    expect(store.setChoices('ha', { enabled: false })!.choices)
      .toEqual({ ...DEFAULT_CHOICES.ha, enabled: false });
    expect(store.setChoices('ha', { onWarnings: false, weekly: true })!.choices)
      .toEqual({ enabled: false, onErrors: true, onWarnings: false, afterRuns: false, weekly: true });
    expect(store.setChoices('ha', {})!.choices)
      .toEqual({ enabled: false, onErrors: true, onWarnings: false, afterRuns: false, weekly: true });
  });

  it('removeChannel and silence drop told rows and the outbox of that channel only', () => {
    store.saveChannel('email', EMAIL, null);
    store.saveChannel('ha', HA, null);
    const fill = (): void => {
      for (const channel of ['email', 'ha'] as const) {
        store.tell(channel, [{ key: 'a', level: 'error' }, { key: 'b', level: 'warning' }], '2026-12-10T08:00:00.000Z');
        store.enqueue({ channel, kind: 'state', subject: 'S', body: 'B', shortBody: 'K' }, '2026-12-10T08:00:00.000Z');
      }
    };
    fill();
    store.silence('email');
    expect(store.told('email')).toEqual([]);
    expect(store.outbox('email')).toEqual([]);
    expect(store.told('ha')).toHaveLength(2);
    expect(store.outbox('ha')).toHaveLength(1);
    expect(store.channel('email')).not.toBeNull();

    fill();
    store.removeChannel('ha');
    expect(store.channel('ha')).toBeNull();
    expect(store.told('ha')).toEqual([]);
    expect(store.outbox('ha')).toEqual([]);
    expect(store.told('email')).toHaveLength(2);
    expect(store.outbox('email')).toHaveLength(1);
    expect(store.outbox()).toHaveLength(1);
    expect(() => store.removeChannel('ha')).not.toThrow();
  });

  it('delivered and gaveUp keep failing_since from the first give-up', () => {
    store.saveChannel('email', EMAIL, null);
    store.gaveUp('email', '2026-12-10T08:00:00.000Z', 'mail_timeout');
    store.gaveUp('email', '2026-12-10T09:00:00.000Z', 'mail_auth_failed');
    expect(store.channel('email')).toMatchObject({
      lastOkAt: null, failingSince: '2026-12-10T08:00:00.000Z', lastFailure: 'mail_auth_failed',
    });
    store.delivered('email', '2026-12-10T10:00:00.000Z');
    expect(store.channel('email')).toMatchObject({ lastOkAt: '2026-12-10T10:00:00.000Z', failingSince: null, lastFailure: null });
    store.gaveUp('email', '2026-12-10T11:00:00.000Z', 'expired');
    expect(store.channel('email')).toMatchObject({
      lastOkAt: '2026-12-10T10:00:00.000Z', failingSince: '2026-12-10T11:00:00.000Z', lastFailure: 'expired',
    });
  });

  it('tell, told and forget keep one row per channel and key', () => {
    store.tell('email', [{ key: 'a', level: 'warning' }], '2026-12-10T08:00:00.000Z');
    store.tell('email', [{ key: 'a', level: 'error' }, { key: 'b', level: 'warning' }], '2026-12-10T09:00:00.000Z');
    expect(store.told('email')).toEqual([
      { key: 'a', level: 'error', toldAt: '2026-12-10T09:00:00.000Z', silent: false },
      { key: 'b', level: 'warning', toldAt: '2026-12-10T09:00:00.000Z', silent: false },
    ]);
    store.forget('email', ['a', 'z']);
    expect(store.told('email').map((row) => row.key)).toEqual(['b']);
    store.forget('email', []);
    expect(store.told('ha')).toEqual([]);
  });

  // Etappe 8, Design 1.3: a reason told without a message of its own is kept as told, but silent.
  it('tell with silent stores it and told reads it back', () => {
    store.tell('email', [{ key: 'target_unreachable|-|t1|-', level: 'error' }], '2026-12-10T08:00:00.000Z', { silent: true });
    store.tell('email', [{ key: 'failed|i1|t1|-', level: 'error' }], '2026-12-10T08:00:00.000Z', { silent: false });
    store.tell('email', [{ key: 'overdue|i1|t1|-', level: 'warning' }], '2026-12-10T08:00:00.000Z');
    store.tell('ha', [{ key: 'target_unreachable|-|t1|-', level: 'error' }], '2026-12-10T08:00:00.000Z', {});
    expect(store.told('email')).toEqual([
      { key: 'failed|i1|t1|-', level: 'error', toldAt: '2026-12-10T08:00:00.000Z', silent: false },
      { key: 'overdue|i1|t1|-', level: 'warning', toldAt: '2026-12-10T08:00:00.000Z', silent: false },
      { key: 'target_unreachable|-|t1|-', level: 'error', toldAt: '2026-12-10T08:00:00.000Z', silent: true },
    ]);
    // Per channel: the same key told aloud on the other channel is not silent there.
    expect(store.told('ha')).toEqual([
      { key: 'target_unreachable|-|t1|-', level: 'error', toldAt: '2026-12-10T08:00:00.000Z', silent: false },
    ]);
    expect(db.prepare(`select silent from notify_told where channel = 'email' and key = 'target_unreachable|-|t1|-'`).get())
      .toEqual({ silent: 1 });
  });

  // Review R3 (I1, M3, ruling 4 of the fix round): a quiet row said aloud later becomes loud with the time it was said.
  it('a loud tell makes a silent row loud with its new time; a silent tell never makes a loud row silent', () => {
    store.tell('email', [{ key: 'q', level: 'warning' }, { key: 's', level: 'warning' }], '2026-12-10T08:00:00.000Z', { silent: true });
    store.tell('email', [{ key: 'l', level: 'warning' }], '2026-12-10T08:00:00.000Z');
    // Said aloud: q becomes loud, with the new time and level.
    store.tell('email', [{ key: 'q', level: 'error' }], '2026-12-10T09:00:00.000Z');
    // Told quietly: the loud l stays loud and keeps its time; the silent s stays silent and keeps its time.
    store.tell('email', [{ key: 'l', level: 'error' }, { key: 's', level: 'error' }], '2026-12-10T09:30:00.000Z', { silent: true });
    expect(store.told('email')).toEqual([
      { key: 'l', level: 'error', toldAt: '2026-12-10T08:00:00.000Z', silent: false },
      { key: 'q', level: 'error', toldAt: '2026-12-10T09:00:00.000Z', silent: false },
      { key: 's', level: 'error', toldAt: '2026-12-10T08:00:00.000Z', silent: true },
    ]);
    // Forgotten and told anew, a key gets what the new telling says.
    store.forget('email', ['q']);
    store.tell('email', [{ key: 'q', level: 'error' }], '2026-12-10T10:00:00.000Z');
    expect(store.told('email').find((row) => row.key === 'q')).toEqual(
      { key: 'q', level: 'error', toldAt: '2026-12-10T10:00:00.000Z', silent: false },
    );
  });

  it('notify_told is never exported with the settings (U6)', () => {
    expect(NEVER_EXPORTED).toContain('notify_told');
    expect(Object.keys(EXPORT_TABLES)).not.toContain('notify_told');
    store.saveChannel('email', EMAIL, null);
    store.tell('email', [{ key: 'target_unreachable|-|t-geheim|-', level: 'error' }], '2026-12-10T08:00:00.000Z', { silent: true });
    const source = createDocumentSource({
      db, targets: new TargetStore(db, () => clock), settings: new SettingsStore(db),
      targetSecrets: { ids: () => [], read: () => null }, googleClient: { get: () => null }, notifySecrets: { get: () => null },
      appVersion: '0.0.0-test', serverName: 'tower', statesHost: () => 'tower', installId: () => 'test-installation',
    });
    const document = source.build('t-geheim', clock);
    expect(Object.keys(document.tables)).not.toContain('notify_told');
    expect(document.tables.notify_channels).toHaveLength(1);
    const text = JSON.stringify(document);
    expect(text).not.toContain('target_unreachable');
    expect(text).not.toContain('silent');
  });

  it('see counts sightings and keeps first_seen_at', () => {
    const first = reason('docker_unreachable|-|-|-');
    const second = reason('overdue|i1|t1|-', 'overdue');
    store.see([first], '2026-12-10T08:00:00.000Z');
    store.see([first, second], '2026-12-10T08:10:00.000Z');
    const later = { ...second, days: 3 } as StatusReason;
    store.see([later], '2026-12-10T08:20:00.000Z');
    expect(store.seen()).toEqual([
      { key: 'docker_unreachable|-|-|-', firstSeenAt: '2026-12-10T08:00:00.000Z', lastSeenAt: '2026-12-10T08:10:00.000Z', sightings: 2, reason: first },
      { key: 'overdue|i1|t1|-', firstSeenAt: '2026-12-10T08:10:00.000Z', lastSeenAt: '2026-12-10T08:20:00.000Z', sightings: 2, reason: later },
    ]);
    expect(store.seenKeys()).toEqual(new Set(['docker_unreachable|-|-|-', 'overdue|i1|t1|-']));
    store.unsee(['docker_unreachable|-|-|-']);
    expect(store.seenKeys()).toEqual(new Set(['overdue|i1|t1|-']));
    store.unsee([]);
    expect(store.seen()).toHaveLength(1);
  });

  it('due takes rows whose next try has come, by id', () => {
    const a = store.enqueue({ channel: 'email', kind: 'state', subject: 'A', body: 'a', shortBody: 'ka' }, '2026-12-10T08:00:00.000Z');
    const b = store.enqueue({ channel: 'ha', kind: 'weekly', subject: 'B', body: 'b', shortBody: 'kb' }, '2026-12-10T08:01:00.000Z');
    const c = store.enqueue({ channel: 'email', kind: 'state', subject: 'C', body: 'c', shortBody: 'kc' }, '2026-12-10T08:02:00.000Z');
    expect(b).toBeGreaterThan(a);
    expect(store.outbox('email')).toEqual([
      { id: a, channel: 'email', createdAt: '2026-12-10T08:00:00.000Z', nextTryAt: '2026-12-10T08:00:00.000Z', tries: 0,
        subject: 'A', body: 'a', shortBody: 'ka', kind: 'state', lastFailure: null },
      expect.objectContaining({ id: c }),
    ]);
    store.retryAt(a, 1, '2026-12-10T08:05:00.000Z', 'mail_busy');
    expect(store.due('2026-12-10T08:01:59.999Z').map((row) => row.id)).toEqual([b]);
    expect(store.due('2026-12-10T08:05:00.000Z').map((row) => row.id)).toEqual([a, b, c]);
    expect(store.due('2026-12-10T08:05:00.000Z')[0]).toMatchObject({ tries: 1, lastFailure: 'mail_busy', nextTryAt: '2026-12-10T08:05:00.000Z' });
    store.dropOutbox(b);
    expect(store.outbox().map((row) => row.id)).toEqual([a, c]);
  });

  it('unnotifiedRuns lists finished runs not yet marked, oldest first', () => {
    let runClock = new Date('2026-12-10T08:00:00.000Z');
    const runs = new RunStore(db, () => runClock);
    const run = (minutes: number): string => {
      const id = runs.add('schedule', { kind: 'all' });
      runs.begin(id, { itemCount: 1, areas: ['folders'] });
      runClock = new Date(runClock.getTime() + minutes * 60_000);
      runs.finish(id, 'ok', { newBytes: 0, itemCount: 1, areas: ['folders'] });
      return id;
    };
    const a = run(30);
    const b = run(1);
    runs.add('schedule', { kind: 'all' }); // not finished
    expect(store.unnotifiedRuns()).toEqual([a, b]);
    store.markRunsNotified([a], '2026-12-10T09:00:00.000Z');
    expect(store.unnotifiedRuns()).toEqual([b]);
    store.markRunsNotified([a, b], '2026-12-10T09:10:00.000Z');
    expect(store.unnotifiedRuns()).toEqual([]);
    expect(db.prepare('select run_id, at from notify_runs order by at').all()).toEqual([
      { run_id: a, at: '2026-12-10T09:00:00.000Z' }, { run_id: b, at: '2026-12-10T09:10:00.000Z' },
    ]);
    // A run that goes (purgeOlderThan) takes its mark along.
    db.prepare('delete from runs where id = ?').run(a);
    expect(db.prepare('select count(*) as n from notify_runs').get()).toEqual({ n: 1 });
  });

  it('settings never hold a password or a token', () => {
    const withSecret = { ...EMAIL, password: 'test-passwort-123' } as EmailSettings;
    const withToken = { ...HA, token: 'test-schluessel-abc' } as HaSettings;
    const withBotToken = { ...TELEGRAM, token: '000000:TEST-kein-echter-Schluessel' } as TelegramSettings;
    store.saveChannel('email', withSecret, null);
    store.saveChannel('ha', withToken, null);
    store.saveChannel('telegram', withBotToken);
    const rows = JSON.stringify(db.prepare('select * from notify_channels').all());
    expect(rows).not.toContain('test-passwort-123');
    expect(rows).not.toContain('test-schluessel-abc');
    expect(rows).not.toContain('000000');
    expect(rows).not.toContain('TEST-kein-echter');
    expect(store.channel('telegram')!.settings).toEqual(TELEGRAM);
    expect(store.channel('email')!.settings).toEqual(EMAIL);
    expect(store.channel('ha')!.settings).toEqual(HA);
  });
});
