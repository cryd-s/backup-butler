import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailSettings, HaServicesResult, HaSettings, NotifyChannelKind, ServerEvent, TelegramChatsResult, TelegramSettings } from '../api-types.ts';
import { RunEvents } from '../runs/events.ts';
import { NotifySecrets } from '../secrets/notify.ts';
import { openDatabase } from '../store/db.ts';
import { NotifyStore } from '../store/notify.ts';
import { RunStore } from '../store/runs.ts';
import type { ChannelConfig, Channels, OutgoingMessage, SendResult } from './channel.ts';
import { HA_TOTAL_MS, TELEGRAM_TOTAL_MS } from '../limits.ts';
import { chatsLimitOf, listLimitOf, Outbox, sendLimitOf } from './outbox.ts';

const EMAIL: EmailSettings = {
  provider: 'other', host: '127.0.0.1', port: 2525, security: 'starttls', user: 'backup@example.org',
  from: 'backup@example.org', to: 'owner@example.org',
};
const HA: HaSettings = { address: 'http://127.0.0.1:8123', service: 'mobile_app_testhandy', serviceLabel: 'Handy-App: testhandy' };
const TELEGRAM: TelegramSettings = { chatId: '4711', chatLabel: 'Testchat' };
// Made up; as Telegram's Bot API has it, the token would be part of the address that is called.
const BOT_TOKEN = '000000:TEST-kein-echter-Schluessel';
const BOT_ADDRESS = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
const MIN = 60_000;
const T0 = new Date(2026, 11, 14, 3, 0);

interface Sent { channel: ChannelConfig; message: OutgoingMessage; at: Date }

/** A stand-in for the senders: answers from `answer`, records every send. */
class FakeChannels implements Channels {
  readonly sent: Sent[] = [];
  answer: (channel: ChannelConfig, message: OutgoingMessage) => Promise<SendResult> = async () => ({ ok: true });
  private readonly clock: () => Date;
  constructor(clock: () => Date) {
    this.clock = clock;
  }
  send(channel: ChannelConfig, message: OutgoingMessage): Promise<SendResult> {
    this.sent.push({ channel, message, at: this.clock() });
    return this.answer(channel, message);
  }
  haServices(): Promise<HaServicesResult> {
    return Promise.resolve({ ok: true, services: [] });
  }
  telegramChats(): Promise<TelegramChatsResult> {
    return Promise.resolve({ ok: true, chats: [] });
  }
}

describe('Outbox', () => {
  let dir: string;
  let db: DatabaseSync;
  let clock: Date;
  let store: NotifyStore;
  let runs: RunStore;
  let events: RunEvents;
  let seen: ServerEvent[];
  let channels: FakeChannels;
  let secrets: NotifySecrets;
  let lines: string[];
  let outbox: Outbox;

  const now = () => clock;
  const at = (minutes: number) => new Date(T0.getTime() + minutes * MIN);
  const message = (channel: NotifyChannelKind, subject = 'Backup auf tower: Fotos wurde nicht zu NAS gesichert') => ({
    channel, kind: 'state' as const, subject, body: `${subject}\n\nStand jetzt: 1 Fehler offen.\nBackup auf tower`, shortBody: subject,
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'));
    db = openDatabase(path.join(dir, 'config'));
    clock = T0;
    store = new NotifyStore(db, now);
    runs = new RunStore(db, now);
    events = new RunEvents();
    seen = [];
    events.on((event) => seen.push(event));
    channels = new FakeChannels(now);
    secrets = new NotifySecrets(path.join(dir, 'config'));
    secrets.set('email-password', 'test-passwort-123');
    secrets.set('ha-token', 'test-schluessel-abc');
    lines = [];
    store.saveChannel('email', EMAIL, null);
    store.saveChannel('ha', HA, null);
    outbox = new Outbox({
      store, secrets, channels, runs, events, serverName: 'tower', log: (line) => lines.push(line), now,
      setTicker: () => () => {},
    });
  });
  afterEach(() => {
    outbox.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The notify runs in the log, oldest first, with their steps. */
  const notifyRuns = () => runs.list(100).filter((run) => run.kind === 'notify').reverse().map((run) => runs.get(run.id)!);

  it('retries at 1, 3, 7, 15 and 30 minutes after creation, then gives up', async () => {
    channels.answer = async () => ({ ok: false, failure: { code: 'mail_timeout' } });
    store.enqueue(message('email'), T0.toISOString());
    // A pass every 30 seconds for 40 minutes.
    for (let half = 0; half <= 80; half++) {
      clock = new Date(T0.getTime() + half * 30_000);
      await outbox.pass();
    }
    expect(channels.sent.map((one) => (one.at.getTime() - T0.getTime()) / MIN)).toEqual([0, 1, 3, 7, 15, 30]);
    expect(store.outbox()).toEqual([]);
    expect(notifyRuns()).toHaveLength(1);
    expect(store.channel('email')).toMatchObject({ failingSince: at(30).toISOString(), lastFailure: 'mail_timeout' });
  });

  it('a permanent failure gives up at once', async () => {
    channels.answer = async () => ({ ok: false, failure: { code: 'mail_auth_failed' } });
    store.enqueue(message('email'), T0.toISOString());
    await outbox.pass();
    clock = at(1);
    await outbox.pass();
    expect(channels.sent).toHaveLength(1);
    expect(store.outbox()).toEqual([]);
    expect(notifyRuns()[0]!.steps[0]!.data).toMatchObject({ reason: 'mail_auth_failed' });
  });

  it('at start every row older than 30 minutes is given up as expired, the others go on', async () => {
    store.enqueue(message('email', 'Backup auf tower: alt'), at(-31).toISOString());
    store.enqueue(message('email', 'Backup auf tower: neu'), at(-10).toISOString());
    let ticks = 0;
    outbox = new Outbox({
      store, secrets, channels, runs, events, serverName: 'tower', log: (line) => lines.push(line), now,
      setTicker: () => { ticks += 1; return () => {}; },
    });
    outbox.start();
    await outbox.pass();
    expect(ticks).toBe(1);
    expect(channels.sent.map((one) => one.message.subject)).toEqual(['Backup auf tower: neu']);
    const [expired] = notifyRuns();
    expect(expired!.steps[0]!.data).toEqual({ channel: 'email', reason: 'expired', subject: 'Backup auf tower: alt' });
    expect(store.outbox()).toEqual([]);
  });

  it('a message given up as expired writes its log entry but does not make the channel failing', async () => {
    store.enqueue(message('email', 'Backup auf tower: alt'), at(-31).toISOString());
    outbox.start();
    await outbox.pass();
    expect(notifyRuns().map((run) => run.steps[0]!.data)).toEqual([{ channel: 'email', reason: 'expired', subject: 'Backup auf tower: alt' }]);
    expect(store.channel('email')).toMatchObject({ failingSince: null, lastFailure: null });
    expect(store.outbox()).toEqual([]);
    // A real failed delivery after its retries still sets it.
    channels.answer = async () => ({ ok: false, failure: { code: 'mail_timeout' } });
    store.enqueue(message('email'), T0.toISOString());
    for (let half = 0; half <= 62; half++) {
      clock = new Date(T0.getTime() + half * 30_000);
      await outbox.pass();
    }
    expect(store.channel('email')).toMatchObject({ failingSince: at(30).toISOString(), lastFailure: 'mail_timeout' });
  });

  it('a given-up message becomes a notify run with the step notify_not_delivered and sets failing_since', async () => {
    channels.answer = async () => ({ ok: false, failure: { code: 'ha_token_refused' } });
    store.enqueue(message('ha'), T0.toISOString());
    clock = at(0.5);
    await outbox.pass();
    const [run] = notifyRuns();
    expect(run).toMatchObject({
      kind: 'notify', trigger: 'schedule', scope: { kind: 'all' }, result: 'warning', newBytes: 0, itemCount: 0,
      finishedAt: at(0.5).toISOString(),
    });
    expect(run!.steps).toEqual([{
      at: at(0.5).toISOString(), itemName: null, level: 'warning', code: 'notify_not_delivered',
      data: { channel: 'ha', reason: 'ha_token_refused', subject: 'Backup auf tower: Fotos wurde nicht zu NAS gesichert' }, detail: null,
    }]);
    expect(store.channel('ha')).toMatchObject({ failingSince: at(0.5).toISOString(), lastFailure: 'ha_token_refused' });
    expect(seen).toContainEqual({ type: 'changed', what: 'runs' });
    expect(seen).toContainEqual({ type: 'changed', what: 'notify' });
    // A second one keeps the first time.
    store.enqueue(message('ha'), at(5).toISOString());
    clock = at(5);
    await outbox.pass();
    expect(store.channel('ha')!.failingSince).toBe(at(0.5).toISOString());
  });

  it('a delivery clears failing_since and last_failure and emits changed notify', async () => {
    store.gaveUp('email', at(-60).toISOString(), 'mail_timeout');
    store.enqueue(message('email'), T0.toISOString());
    await outbox.pass();
    expect(store.channel('email')).toMatchObject({ lastOkAt: T0.toISOString(), failingSince: null, lastFailure: null });
    expect(store.outbox()).toEqual([]);
    expect(seen).toEqual([{ type: 'changed', what: 'notify' }]);
    // The sender got the stored settings and the secret from its own file.
    expect(channels.sent[0]!.channel).toEqual({
      kind: 'email', settings: EMAIL, password: 'test-passwort-123', pinnedCert: null, serverName: 'tower',
    });
  });

  it('the first message after given-up ones carries the paragraph of the outage', async () => {
    channels.answer = async () => ({ ok: false, failure: { code: 'mail_auth_failed' } });
    store.enqueue(message('email'), T0.toISOString());
    await outbox.pass();
    clock = at(20);
    store.enqueue(message('email'), clock.toISOString());
    await outbox.pass();
    channels.answer = async () => ({ ok: true });
    clock = at(60);
    store.enqueue(message('email'), clock.toISOString());
    await outbox.pass();
    const paragraph = 'Zwischen heute um 03:00 und heute um 03:20 konnte die App 2 Nachrichten auf diesem Weg nicht zustellen. Im Protokoll steht, welche.';
    expect(channels.sent[2]!.message.body).toContain(`\n\n${paragraph}\n\nStand jetzt: `);
    store.enqueue(message('email'), at(61).toISOString());
    clock = at(61);
    await outbox.pass();
    expect(channels.sent[3]!.message.body).not.toContain('Zwischen');
  });

  it('messages of one channel go one after another, oldest first', async () => {
    const waiting: (() => void)[] = [];
    channels.answer = () => new Promise((resolve) => waiting.push(() => resolve({ ok: true })));
    store.enqueue(message('email', 'eins'), T0.toISOString());
    store.enqueue(message('ha', 'drei'), T0.toISOString());
    store.enqueue(message('email', 'zwei'), T0.toISOString());
    const pass = outbox.pass();
    await new Promise((resolve) => setImmediate(resolve));
    // The first of each channel is under way; the second e-mail waits for the first.
    expect(channels.sent.map((one) => one.message.subject)).toEqual(['eins', 'drei']);
    // A kick meanwhile starts nothing new for a channel that is sending.
    outbox.kick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(channels.sent).toHaveLength(2);
    waiting.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(channels.sent.map((one) => one.message.subject)).toEqual(['eins', 'drei', 'zwei']);
    while (waiting.length > 0) {
      waiting.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await pass;
    expect(store.outbox()).toEqual([]);
  });

  it('a send that never settles ends at the hard limit as a timeout and frees the channel', async () => {
    outbox = new Outbox({
      store, secrets, channels, runs, events, serverName: 'tower', log: (line) => lines.push(line), now,
      setTicker: () => () => {}, sendLimitMs: { email: 20, ha: 20 },
    });
    channels.answer = () => new Promise(() => {});
    store.enqueue(message('email'), T0.toISOString());
    await outbox.pass();
    expect(store.outbox('email')[0]).toMatchObject({ tries: 1, lastFailure: 'mail_timeout' });
  });

  it('stores only the code of a failure', async () => {
    const foreign = 'Mailserver sagt: 535 5.7.8 Benutzer backup-benutzer falsch';
    channels.answer = async () => ({ ok: false, failure: { code: 'mail_busy', message: foreign, certificate: { sha256: 'AB:CD' } } as never });
    store.enqueue(message('email'), T0.toISOString());
    await outbox.pass();
    expect(store.outbox('email')[0]).toMatchObject({ lastFailure: 'mail_busy' });
    channels.answer = async () => ({ ok: false, failure: { code: 'mail_refused', message: foreign } as never });
    clock = at(1);
    await outbox.pass();
    expect(notifyRuns()[0]!.steps[0]!.data).toEqual({ channel: 'email', reason: 'mail_refused', subject: 'Backup auf tower: Fotos wurde nicht zu NAS gesichert' });
    // A sender that throws is caught as well: one line with the name only.
    channels.answer = async () => { throw new Error(foreign); };
    store.enqueue(message('ha'), at(1).toISOString());
    await outbox.pass();
    const dump = JSON.stringify([
      db.prepare('select * from notify_outbox').all(), db.prepare('select * from notify_channels').all(),
      db.prepare('select * from run_steps').all(), db.prepare('select * from runs').all(),
    ]);
    expect(dump).not.toContain('535');
    expect(dump).not.toContain('backup-benutzer');
    expect(dump).not.toContain('test-passwort-123');
    expect(dump).not.toContain('test-schluessel-abc');
    expect(lines.join('\n')).not.toContain('535');
    expect(lines).toEqual(['Benachrichtigungen: interner Fehler Error']);
  });

  it('an unreadable secret file or damaged settings give the row up once with a code, not a retry every 30 seconds', async () => {
    const unreadable = Object.assign(new Error('EACCES: permission denied, open /config/secrets/notify/email-password'), { code: 'EACCES' });
    outbox = new Outbox({
      store, secrets: { get: () => { throw unreadable; } }, channels, runs, events, serverName: 'tower',
      log: (line) => lines.push(line), now, setTicker: () => () => {},
    });
    store.enqueue(message('email'), T0.toISOString());
    await outbox.pass();
    expect(store.outbox()).toEqual([]);
    expect(channels.sent).toEqual([]);
    expect(store.channel('email')).toMatchObject({ failingSince: T0.toISOString(), lastFailure: 'mail_protocol' });
    expect(notifyRuns()[0]!.steps[0]!.data).toEqual({ channel: 'email', reason: 'mail_protocol', subject: 'Backup auf tower: Fotos wurde nicht zu NAS gesichert' });
    expect(lines).toEqual(['Benachrichtigungen: interner Fehler Error']);
    // Damaged settings of Home Assistant: the same, with the code of Home Assistant.
    db.prepare("update notify_channels set settings = '{kaputt' where kind = 'ha'").run();
    store.enqueue(message('ha'), T0.toISOString());
    clock = at(0.5);
    await outbox.pass();
    clock = at(1);
    await outbox.pass();
    expect(store.outbox()).toEqual([]);
    expect(channels.sent).toEqual([]);
    expect(notifyRuns().map((run) => run.steps[0]!.data.reason)).toEqual(['mail_protocol', 'ha_error']);
    expect(db.prepare("select failing_since, last_failure from notify_channels where kind = 'ha'").get())
      .toEqual({ failing_since: at(0.5).toISOString(), last_failure: 'ha_error' });
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toContain('/config');
  });

  it('the list of Home Assistant gets the limit of two calls plus the margin', () => {
    expect(listLimitOf()).toBe(2 * HA_TOTAL_MS + 5_000);
    expect(sendLimitOf('ha')).toBe(HA_TOTAL_MS + 5_000);
  });

  describe('Telegram', () => {
    beforeEach(() => {
      secrets.set('telegram-token', BOT_TOKEN);
      store.saveChannel('telegram', TELEGRAM);
    });

    /** Everything the outbox keeps or says: the tables it writes and the lines of the log. */
    const kept = () => JSON.stringify([
      db.prepare('select * from notify_outbox').all(), db.prepare('select * from notify_channels').all(),
      db.prepare('select * from run_steps').all(), db.prepare('select * from runs').all(), lines,
    ]);
    const noSecretIn = (text: string) => {
      for (const secret of [BOT_TOKEN, '000000', 'TEST-kein-echter', 'api.telegram.org', '/bot']) expect(text).not.toContain(secret);
    };

    it('sends with the stored token and chat, and the token goes to the sender alone', async () => {
      store.enqueue(message('telegram'), T0.toISOString());
      await outbox.pass();
      expect(channels.sent).toHaveLength(1);
      expect(channels.sent[0]!.channel).toEqual({ kind: 'telegram', settings: TELEGRAM, token: BOT_TOKEN });
      expect(channels.sent[0]!.message.subject).toBe('Backup auf tower: Fotos wurde nicht zu NAS gesichert');
      expect(store.outbox()).toEqual([]);
      expect(store.channel('telegram')).toMatchObject({ lastOkAt: T0.toISOString(), failingSince: null, lastFailure: null });
      noSecretIn(kept());
    });

    it('gets the limits of Home Assistant: one call plus the margin, for a send and for „Chat finden“', () => {
      expect(sendLimitOf('telegram')).toBe(TELEGRAM_TOTAL_MS + 5_000);
      expect(chatsLimitOf()).toBe(TELEGRAM_TOTAL_MS + 5_000);
      expect(TELEGRAM_TOTAL_MS).toBe(HA_TOTAL_MS);
    });

    it('a passing failure is tried again at 1, 3, 7, 15 and 30 minutes, then given up', async () => {
      channels.answer = async () => ({ ok: false, failure: { code: 'telegram_unreachable' } });
      store.enqueue(message('telegram'), T0.toISOString());
      for (let half = 0; half <= 80; half++) {
        clock = new Date(T0.getTime() + half * 30_000);
        await outbox.pass();
      }
      expect(channels.sent.map((one) => (one.at.getTime() - T0.getTime()) / MIN)).toEqual([0, 1, 3, 7, 15, 30]);
      expect(store.channel('telegram')).toMatchObject({ failingSince: at(30).toISOString(), lastFailure: 'telegram_unreachable' });
      expect(notifyRuns()[0]!.steps[0]!.data)
        .toEqual({ channel: 'telegram', reason: 'telegram_unreachable', subject: 'Backup auf tower: Fotos wurde nicht zu NAS gesichert' });
    });

    it('a refused token, an unknown chat and a blocked bot give up at once', async () => {
      for (const [index, code] of (['telegram_token_refused', 'telegram_chat_not_found', 'telegram_blocked'] as const).entries()) {
        channels.answer = async () => ({ ok: false, failure: { code } });
        store.enqueue(message('telegram'), at(index).toISOString());
        clock = at(index);
        await outbox.pass();
        expect(store.outbox()).toEqual([]);
        expect(store.channel('telegram')!.lastFailure).toBe(code);
      }
      expect(channels.sent).toHaveLength(3);
      expect(notifyRuns().map((run) => run.steps[0]!.data.reason)).toEqual(['telegram_token_refused', 'telegram_chat_not_found', 'telegram_blocked']);
    });

    it('a send that never settles ends at the hard limit as telegram_timeout', async () => {
      outbox = new Outbox({
        store, secrets, channels, runs, events, serverName: 'tower', log: (line) => lines.push(line), now,
        setTicker: () => () => {}, sendLimitMs: { telegram: 20 },
      });
      channels.answer = () => new Promise(() => {});
      store.enqueue(message('telegram'), T0.toISOString());
      await outbox.pass();
      expect(store.outbox('telegram')[0]).toMatchObject({ tries: 1, lastFailure: 'telegram_timeout' });
    });

    it('keeps only the code of a failure: never the address with the token, never a word of Telegram', async () => {
      // A failure that carries more than a code: the address, Telegram's own text, the error it came from.
      channels.answer = async () => ({
        ok: false,
        failure: {
          code: 'telegram_busy', description: `Too Many Requests: retry later (${BOT_ADDRESS})`, url: BOT_ADDRESS,
          cause: new Error(`request to ${BOT_ADDRESS} failed`),
        } as never,
      });
      store.enqueue(message('telegram'), T0.toISOString());
      await outbox.pass();
      expect(store.outbox('telegram')[0]).toMatchObject({ tries: 1, lastFailure: 'telegram_busy' });
      noSecretIn(kept());
      // Given up: the step of the log holds the channel, the code and the subject, nothing else.
      channels.answer = async () => ({ ok: false, failure: { code: 'telegram_blocked', description: `Forbidden (${BOT_ADDRESS})` } as never });
      clock = at(1);
      await outbox.pass();
      expect(notifyRuns()[0]!.steps[0]!.data)
        .toEqual({ channel: 'telegram', reason: 'telegram_blocked', subject: 'Backup auf tower: Fotos wurde nicht zu NAS gesichert' });
      noSecretIn(kept());
      // A sender that throws an error of the network, worded with the whole address: one line with its name only.
      channels.answer = async () => { throw Object.assign(new TypeError(`fetch failed: ${BOT_ADDRESS}`), { cause: new Error(BOT_ADDRESS) }); };
      store.enqueue(message('telegram'), at(1).toISOString());
      await outbox.pass();
      expect(lines).toEqual(['Benachrichtigungen: interner Fehler TypeError']);
      expect(store.outbox('telegram')[0]).toMatchObject({ tries: 1, lastFailure: 'telegram_error' });
      noSecretIn(kept());
    });

    it('an unreadable token file or damaged settings give the row up once as telegram_error, without a word of the error', async () => {
      const unreadable = Object.assign(new Error('EACCES: permission denied, open /config/secrets/notify/telegram-token'), { code: 'EACCES' });
      outbox = new Outbox({
        store, secrets: { get: () => { throw unreadable; } }, channels, runs, events, serverName: 'tower',
        log: (line) => lines.push(line), now, setTicker: () => () => {},
      });
      store.enqueue(message('telegram'), T0.toISOString());
      await outbox.pass();
      expect(store.outbox()).toEqual([]);
      expect(channels.sent).toEqual([]);
      expect(store.channel('telegram')).toMatchObject({ failingSince: T0.toISOString(), lastFailure: 'telegram_error' });
      expect(lines).toEqual(['Benachrichtigungen: interner Fehler Error']);
      expect(lines.join('\n')).not.toContain('/config');
    });

    it('without a stored token the sender is asked with an empty one (it refuses without a call)', async () => {
      secrets.remove('telegram-token');
      store.enqueue(message('telegram'), T0.toISOString());
      await outbox.pass();
      expect(channels.sent[0]!.channel).toEqual({ kind: 'telegram', settings: TELEGRAM, token: '' });
    });
  });
});
