import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailInput, HaInput, HaServicesResult, NotifyChannelKind, NotifyChoices, TelegramChatsResult, TelegramInput } from '../api-types.ts';
import type { ChannelConfig, Channels, OutgoingMessage, SendResult } from '../notify/channel.ts';
import { NotifySecrets } from '../secrets/notify.ts';
import { openDatabase } from '../store/db.ts';
import { DEFAULT_CHOICES, NotifyStore } from '../store/notify.ts';
import type { NotifyRouteDeps } from './notify-routes.ts';
import { type TestApp, del, get, makeApp, patch, post, put, signedIn } from './test-helpers.ts';

const PASSWORD = 'test-passwort-123';
const TOKEN = 'test-schluessel-abc';
const SHA = Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).toUpperCase().padStart(2, '0')).join(':');

const EMAIL: EmailInput = {
  provider: 'other', host: '127.0.0.1', port: 2525, security: 'starttls', user: 'backup@example.org',
  from: 'backup@example.org', to: 'owner@example.org', password: PASSWORD,
};
const HA: HaInput = { address: 'http://127.0.0.1:8123', service: 'mobile_app_testhandy', serviceLabel: 'Handy-App: testhandy', token: TOKEN };

/** The stand-in for the senders: records each call and answers from `answer`. */
class FakeChannels implements Channels {
  readonly sent: { channel: ChannelConfig; message: OutgoingMessage }[] = [];
  readonly asked: { address: string; token: string; pinnedCert: string | null }[] = [];
  answer: () => Promise<SendResult> = async () => ({ ok: true });
  services: () => Promise<HaServicesResult> = async () => ({ ok: true, services: [{ service: 'mobile_app_testhandy', label: 'Handy-App: testhandy' }] });
  send(channel: ChannelConfig, message: OutgoingMessage): Promise<SendResult> {
    this.sent.push({ channel, message });
    return this.answer();
  }
  haServices(access: { address: string; token: string; pinnedCert: string | null }): Promise<HaServicesResult> {
    this.asked.push(access);
    return this.services();
  }
  /** The tokens „Chat finden" was asked with. */
  readonly chatsAsked: string[] = [];
  chats: () => Promise<TelegramChatsResult> = async () => ({ ok: true, chats: [{ id: '4711', label: 'Testchat' }] });
  telegramChats(token: string): Promise<TelegramChatsResult> {
    this.chatsAsked.push(token);
    return this.chats();
  }
}

/** The stand-in for the notifier: records the changes of choices, gives a fixed test message. */
class FakeNotifier {
  readonly changes: { kind: NotifyChannelKind; before: NotifyChoices | null; after: NotifyChoices }[] = [];
  readonly tests: { kind: NotifyChannelKind; choices: NotifyChoices }[] = [];
  /** The choices the store held for the channel at each call of choicesChanged. */
  readonly storedAtCall: (NotifyChoices | null)[] = [];
  failTest: Error | null = null;
  /** As the notifier does when the ground state cannot be written: choicesChanged rejects. */
  failChoices: Error | null = null;
  async choicesChanged(kind: NotifyChannelKind, before: NotifyChoices | null, after: NotifyChoices): Promise<void> {
    this.changes.push({ kind, before, after });
    this.storedAtCall.push(store.channel(kind)?.choices ?? null);
    if (this.failChoices !== null) throw this.failChoices;
  }
  async testMessage(kind: NotifyChannelKind, choices: NotifyChoices): Promise<OutgoingMessage> {
    this.tests.push({ kind, choices });
    if (this.failTest !== null) throw this.failTest;
    return { subject: 'Backup auf unraid: Testnachricht', body: 'Text', shortBody: 'Kurz' };
  }
}

let t: TestApp;
let app: FastifyInstance;
let cookie: string;
let db: DatabaseSync;
let store: NotifyStore;
let secrets: NotifySecrets;
let channels: FakeChannels;
let notifier: FakeNotifier;
let deps: NotifyRouteDeps;
const answers: string[] = [];

/** Every answer is kept, so the last test can search them all. */
async function keep(res: Promise<LightMyRequestResponse>): Promise<LightMyRequestResponse> {
  const answer = await res;
  answers.push(answer.body);
  return answer;
}

async function start(demo = false): Promise<void> {
  channels = new FakeChannels();
  notifier = new FakeNotifier();
  // Filled once the app's database is open: the store reads the same file over a second connection.
  const notify = { channels, notifier, sendLimitMs: 60_000 } as unknown as NotifyRouteDeps;
  deps = notify;
  t = makeApp({ notify, demo });
  app = t.app;
  db = openDatabase(t.configDir);
  store = new NotifyStore(db);
  secrets = new NotifySecrets(t.configDir);
  Object.assign(notify, { store, secrets });
  cookie = await signedIn(app);
}

beforeEach(async () => {
  answers.length = 0;
  await start();
});
afterEach(async () => {
  db.close();
  await t.close();
});

const saveEmail = (body: object = EMAIL) => keep(put(app, '/api/notify/email', body, cookie));
const saveHa = (body: object = HA) => keep(put(app, '/api/notify/ha', body, cookie));

describe('/api/notify', () => {
  it('GET answers both channels with passwordSet and tokenSet and never a secret', async () => {
    expect((await keep(get(app, '/api/notify', cookie))).json()).toEqual({ email: null, ha: null, telegram: null, ntfy: null, gotify: null, discord: null, demo: false });
    expect((await saveEmail()).statusCode).toBe(200);
    expect((await saveHa()).statusCode).toBe(200);
    store.enqueue({ channel: 'ha', kind: 'state', subject: 's', body: 'b', shortBody: 'k' }, new Date().toISOString());
    const res = await keep(get(app, '/api/notify', cookie));
    expect(res.statusCode).toBe(200);
    const { password: _p, ...emailSettings } = EMAIL;
    const { token: _t, ...haSettings } = HA;
    expect(res.json()).toEqual({
      email: {
        ...DEFAULT_CHOICES.email, ...emailSettings, lastOkAt: null, failingSince: null, lastFailure: null, waiting: 0, pinnedCert: null,
        passwordSet: true,
      },
      ha: {
        ...DEFAULT_CHOICES.ha, ...haSettings, lastOkAt: null, failingSince: null, lastFailure: null, waiting: 1, pinnedCert: null,
        tokenSet: true,
      },
      telegram: null, ntfy: null, gotify: null, discord: null,
      demo: false,
    });
    expect(res.body).not.toContain(PASSWORD);
    expect(res.body).not.toContain(TOKEN);
    // Without a session: 401, as everywhere under /api.
    expect((await get(app, '/api/notify')).statusCode).toBe(401);
  });

  it("PUT keeps the password when it is missing, removes it with '' and replaces it otherwise", async () => {
    await saveEmail();
    expect(secrets.get('email-password')).toBe(PASSWORD);
    const { password: _p, ...withoutPassword } = EMAIL;
    // The same server (host and port): the stored password stays; another server is the next test's.
    expect((await saveEmail({ ...withoutPassword, to: 'zweiter@example.org' })).json()).toMatchObject({ to: 'zweiter@example.org', passwordSet: true });
    expect(secrets.get('email-password')).toBe(PASSWORD);
    expect((await saveEmail({ ...EMAIL, password: 'neues-passwort-456' })).json()).toMatchObject({ passwordSet: true });
    expect(secrets.get('email-password')).toBe('neues-passwort-456');
    expect((await saveEmail({ ...EMAIL, user: '', password: '' })).json()).toMatchObject({ user: '', passwordSet: false });
    expect(secrets.get('email-password')).toBeNull();
    // The token of Home Assistant the same way; it cannot be removed, since every call needs it.
    await saveHa();
    const { token: _t, ...withoutToken } = HA;
    expect((await saveHa(withoutToken)).json()).toMatchObject({ tokenSet: true });
    expect(secrets.get('ha-token')).toBe(TOKEN);
    await saveHa({ ...HA, token: 'neuer-schluessel' });
    expect(secrets.get('ha-token')).toBe('neuer-schluessel');
    expect((await saveHa({ ...HA, token: '' })).json()).toEqual({ error: { code: 'invalid_input', field: 'token' } });
    // A trusted certificate is kept when the body does not name one, and removed with null.
    await saveEmail({ ...EMAIL, pinnedCert: SHA });
    expect((await saveEmail(withoutPassword)).json()).toMatchObject({ pinnedCert: SHA });
    expect((await saveEmail({ ...withoutPassword, pinnedCert: null })).json()).toMatchObject({ pinnedCert: null });
    expect((await saveEmail({ ...withoutPassword, pinnedCert: 'kein Fingerabdruck' })).json())
      .toEqual({ error: { code: 'invalid_input', field: 'pinnedCert' } });
  });

  const refused = async (res: Promise<LightMyRequestResponse>, code: string, field: string) => {
    const answer = await keep(res);
    expect(answer.statusCode).toBe(400);
    expect(answer.json()).toEqual({ error: { code, field } });
  };

  it('refuses an empty server with notify_host_missing on host', async () => {
    await refused(saveEmail({ ...EMAIL, host: '  ' }), 'notify_host_missing', 'host');
    expect(store.channel('email')).toBeNull();
  });

  it('refuses a port outside 1 to 65535 with notify_port_invalid on port', async () => {
    for (const port of [0, 65536, 2.5, '587']) await refused(saveEmail({ ...EMAIL, port }), 'notify_port_invalid', 'port');
  });

  it('refuses an address the app does not take with notify_address_invalid on from and to', async () => {
    for (const bad of ['keine-adresse', 'a b@example.org', 'müller@example.org', '<a@example.org>', 'a@example.org,b@example.org', 'a@b@c']) {
      await refused(saveEmail({ ...EMAIL, from: bad }), 'notify_address_invalid', 'from');
      await refused(saveEmail({ ...EMAIL, to: bad }), 'notify_address_invalid', 'to');
    }
    await refused(saveEmail({ ...EMAIL, to: `${'a'.repeat(250)}@example.org` }), 'notify_address_invalid', 'to');
  });

  it('refuses a user or a password without encryption with notify_password_in_clear on password', async () => {
    await refused(saveEmail({ ...EMAIL, security: 'none' }), 'notify_password_in_clear', 'password');
    await refused(saveEmail({ ...EMAIL, security: 'none', user: '', password: PASSWORD }), 'notify_password_in_clear', 'password');
    expect((await saveEmail({ ...EMAIL, security: 'none', user: '', password: '' })).statusCode).toBe(200);
  });

  it('refuses a user without a password with notify_password_missing on password', async () => {
    const { password: _p, ...withoutPassword } = EMAIL;
    await refused(saveEmail(withoutPassword), 'notify_password_missing', 'password');
    await refused(saveEmail({ ...EMAIL, password: '' }), 'notify_password_missing', 'password');
  });

  it('refuses an address of Home Assistant with a path or a user with notify_ha_address_invalid on address', async () => {
    for (const address of ['127.0.0.1:8123', 'ftp://127.0.0.1', 'http://127.0.0.1:8123/lovelace', 'http://nutzer:pw@127.0.0.1:8123', 'http://127.0.0.1:8123/?a=1', 'kaputt']) {
      await refused(saveHa({ ...HA, address }), 'notify_ha_address_invalid', 'address');
    }
    expect((await saveHa({ ...HA, address: 'https://127.0.0.1:8123/' })).json()).toMatchObject({ address: 'https://127.0.0.1:8123' });
  });

  it('refuses an empty target of Home Assistant with notify_service_missing on service', async () => {
    await refused(saveHa({ ...HA, service: '' }), 'notify_service_missing', 'service');
    await refused(saveHa({ ...HA, service: '../states' }), 'notify_service_missing', 'service');
    expect((await saveHa({ ...HA, serviceLabel: '' })).json()).toMatchObject({ serviceLabel: 'Handy-App: testhandy' });
  });

  it('refuses a line break in any field with notify_line_break on that field', async () => {
    for (const field of ['host', 'user', 'from', 'to', 'password'] as const) {
      await refused(saveEmail({ ...EMAIL, [field]: `${EMAIL[field]}\r\nRCPT TO:<x@example.org>` }), 'notify_line_break', field);
    }
    for (const field of ['address', 'service', 'serviceLabel', 'token'] as const) {
      await refused(saveHa({ ...HA, [field]: `${HA[field]}\n` }), 'notify_line_break', field);
    }
    await refused(keep(post(app, '/api/notify/email/test', { ...EMAIL, to: 'a@example.org\nb' }, cookie)), 'notify_line_break', 'to');
  });

  it('refuses another address in the demo with notify_demo_local_only on host and address', async () => {
    db.close();
    await t.close();
    await start(true);
    await refused(saveEmail({ ...EMAIL, host: 'smtp.example.org' }), 'notify_demo_local_only', 'host');
    await refused(saveHa({ ...HA, address: 'http://homeassistant.example.org:8123' }), 'notify_demo_local_only', 'address');
  });

  it('a new channel gets the default choices and is switched on', async () => {
    expect((await saveEmail()).json()).toMatchObject(DEFAULT_CHOICES.email);
    expect((await saveHa()).json()).toMatchObject(DEFAULT_CHOICES.ha);
    expect(store.channel('email')!.choices).toEqual({ enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: true });
    expect(store.channel('ha')!.choices).toEqual({ enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false });
    // The ground state of the new channel (Design 7.6); a change of the settings later is none.
    expect(notifier.changes).toEqual([
      { kind: 'email', before: null, after: DEFAULT_CHOICES.email },
      { kind: 'ha', before: null, after: DEFAULT_CHOICES.ha },
    ]);
    await saveEmail();
    expect(notifier.changes).toHaveLength(2);
  });

  it('PATCH changes the choices, is 404 for a channel not set up, and calls the baseline when a level is ticked or the channel switched on', async () => {
    expect((await keep(patch(app, '/api/notify/email', { weekly: false }, cookie))).json()).toEqual({ error: { code: 'not_found' } });
    expect((await keep(patch(app, '/api/notify/fax', { weekly: false }, cookie))).statusCode).toBe(404);
    await saveEmail();
    notifier.changes.length = 0;
    const events: string[] = [];
    t.events.on((event) => { if (event.type === 'changed') events.push(event.what); });
    const res = await keep(patch(app, '/api/notify/email', { onWarnings: false, afterRuns: true }, cookie));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: true, onErrors: true, onWarnings: false, afterRuns: true, weekly: true, passwordSet: true });
    await keep(patch(app, '/api/notify/email', { onWarnings: true }, cookie));
    await keep(patch(app, '/api/notify/email', { enabled: false }, cookie));
    await keep(patch(app, '/api/notify/email', { enabled: true }, cookie));
    const choices = (patchOf: Partial<NotifyChoices>) => ({ ...DEFAULT_CHOICES.email, ...patchOf });
    expect(notifier.changes).toEqual([
      { kind: 'email', before: choices({}), after: choices({ onWarnings: false, afterRuns: true }) },
      { kind: 'email', before: choices({ onWarnings: false, afterRuns: true }), after: choices({ afterRuns: true }) },
      { kind: 'email', before: choices({ afterRuns: true }), after: choices({ afterRuns: true, enabled: false }) },
      { kind: 'email', before: choices({ afterRuns: true, enabled: false }), after: choices({ afterRuns: true }) },
    ]);
    expect(events).toEqual(['notify', 'notify', 'notify', 'notify']);
    await refused(keep(patch(app, '/api/notify/email', { weekly: 'ja' }, cookie)), 'invalid_input', 'weekly');
  });

  it('DELETE removes row, secret, told rows and outbox', async () => {
    await saveEmail();
    await saveHa();
    store.tell('email', [{ key: 'failed|a|b|-', level: 'error' }], new Date().toISOString());
    store.enqueue({ channel: 'email', kind: 'state', subject: 's', body: 'b', shortBody: 'k' }, new Date().toISOString());
    const res = await keep(del(app, '/api/notify/email', cookie));
    expect(res.statusCode).toBe(204);
    expect(store.channel('email')).toBeNull();
    expect(secrets.get('email-password')).toBeNull();
    expect(store.told('email')).toEqual([]);
    expect(store.outbox('email')).toEqual([]);
    expect(store.channel('ha')).not.toBeNull();
    expect(secrets.get('ha-token')).toBe(TOKEN);
    expect((await keep(del(app, '/api/notify/email', cookie))).statusCode).toBe(204);
    expect((await keep(del(app, '/api/notify/fax', cookie))).statusCode).toBe(404);
  });

  it('a second test while one runs is 409 notify_test_running', async () => {
    await saveEmail();
    let release!: () => void;
    channels.answer = () => new Promise((resolve) => { release = () => resolve({ ok: true }); });
    const first = keep(post(app, '/api/notify/email/test', undefined, cookie));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await keep(post(app, '/api/notify/email/test', EMAIL, cookie));
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: { code: 'notify_test_running' } });
    // The other channel is not held up.
    await saveHa();
    channels.answer = async () => ({ ok: true });
    expect((await keep(post(app, '/api/notify/ha/test', undefined, cookie))).json()).toEqual({ ok: true });
    release();
    expect((await first).json()).toEqual({ ok: true });
    expect((await keep(post(app, '/api/notify/email/test', undefined, cookie))).statusCode).toBe(200);
    // A send that never ends is answered at the limit as a timeout, and the next test may run.
    deps.sendLimitMs = 50;
    channels.answer = () => new Promise(() => {});
    expect((await keep(post(app, '/api/notify/email/test', undefined, cookie))).json()).toEqual({ ok: false, failure: { code: 'mail_timeout' } });
  });

  it('a test writes nothing into notify_channels', async () => {
    // Values from the dialog, not saved: nothing is written, the default choices are named.
    channels.answer = async () => ({ ok: false, failure: { code: 'mail_cert_untrusted', certificate: { sha256: SHA } } });
    const res = await keep(post(app, '/api/notify/email/test', EMAIL, cookie));
    expect(res.json()).toEqual({ ok: false, failure: { code: 'mail_cert_untrusted', certificate: { sha256: SHA } } });
    expect(store.channel('email')).toBeNull();
    expect(secrets.get('email-password')).toBeNull();
    expect(notifier.tests).toEqual([{ kind: 'email', choices: DEFAULT_CHOICES.email }]);
    expect(channels.sent[0]!.channel).toEqual({
      kind: 'email', settings: { provider: 'other', host: '127.0.0.1', port: 2525, security: 'starttls', user: 'backup@example.org', from: 'backup@example.org', to: 'owner@example.org' },
      password: PASSWORD, pinnedCert: null, serverName: 'unraid',
    });
    // The saved channel: a success counts neither for last_ok_at nor for failing_since.
    await saveEmail();
    const before = db.prepare('select * from notify_channels').all();
    channels.answer = async () => ({ ok: true });
    expect((await keep(post(app, '/api/notify/email/test', undefined, cookie))).json()).toEqual({ ok: true });
    channels.answer = async () => ({ ok: false, failure: { code: 'mail_auth_failed' } });
    expect((await keep(post(app, '/api/notify/email/test', undefined, cookie))).json()).toEqual({ ok: false, failure: { code: 'mail_auth_failed' } });
    expect(db.prepare('select * from notify_channels').all()).toEqual(before);
    expect(store.outbox()).toEqual([]);
    // The test of a channel with values in the body takes the stored password when none is given, but only for the
    // stored server: a new fingerprint for the same host and port keeps it, another server must bring its own.
    const { password: _p, ...withoutPassword } = EMAIL;
    await keep(post(app, '/api/notify/email/test', { ...withoutPassword, pinnedCert: SHA }, cookie));
    expect(channels.sent.at(-1)!.channel).toMatchObject({ password: PASSWORD, pinnedCert: SHA });
    const sentBefore = channels.sent.length;
    await refused(keep(post(app, '/api/notify/email/test', { ...withoutPassword, host: 'localhost', pinnedCert: SHA }, cookie)), 'notify_password_missing', 'password');
    expect(channels.sent).toHaveLength(sentBefore);
    // Home Assistant the same way; a test without a channel and without a body has nothing to test.
    expect((await keep(post(app, '/api/notify/ha/test', undefined, cookie))).json()).toEqual({ error: { code: 'not_found' } });
    channels.answer = async () => ({ ok: true });
    expect((await keep(post(app, '/api/notify/ha/test', HA, cookie))).json()).toEqual({ ok: true });
    expect(store.channel('ha')).toBeNull();
    expect(channels.sent.at(-1)!.channel).toEqual({
      kind: 'ha', settings: { address: 'http://127.0.0.1:8123', service: 'mobile_app_testhandy', serviceLabel: 'Handy-App: testhandy' },
      token: TOKEN, pinnedCert: null,
    });
  });

  it('in the demo only 127.0.0.1 and localhost are taken', async () => {
    db.close();
    await t.close();
    await start(true);
    expect((await keep(get(app, '/api/notify', cookie))).json()).toEqual({ email: null, ha: null, telegram: null, ntfy: null, gotify: null, discord: null, demo: true });
    expect((await saveEmail({ ...EMAIL, host: 'localhost' })).statusCode).toBe(200);
    expect((await saveEmail({ ...EMAIL, host: '127.0.0.1' })).statusCode).toBe(200);
    await refused(saveEmail({ ...EMAIL, host: '192.0.2.1' }), 'notify_demo_local_only', 'host');
    await refused(keep(post(app, '/api/notify/email/test', { ...EMAIL, host: 'smtp.example.org' }, cookie)), 'notify_demo_local_only', 'host');
    expect((await saveHa({ ...HA, address: 'http://localhost:8123' })).statusCode).toBe(200);
    await refused(saveHa({ ...HA, address: 'https://192.0.2.1:8123' }), 'notify_demo_local_only', 'address');
    await refused(keep(post(app, '/api/notify/ha/test', { ...HA, address: 'http://example.org:8123' }, cookie)), 'notify_demo_local_only', 'address');
    await refused(keep(post(app, '/api/notify/ha/services', { address: 'http://example.org:8123', token: TOKEN }, cookie)), 'notify_demo_local_only', 'address');
    expect(channels.sent).toEqual([]);
    expect(channels.asked).toEqual([]);
  });

  it('POST services answers the list or the failure code', async () => {
    const res = await keep(post(app, '/api/notify/ha/services', { address: 'http://127.0.0.1:8123/', token: TOKEN }, cookie));
    expect(res.json()).toEqual({ ok: true, services: [{ service: 'mobile_app_testhandy', label: 'Handy-App: testhandy' }] });
    expect(channels.asked).toEqual([{ address: 'http://127.0.0.1:8123', token: TOKEN, pinnedCert: null }]);
    channels.services = async () => ({ ok: false, failure: { code: 'ha_token_refused', message: 'Fremder Text' } as never });
    expect((await keep(post(app, '/api/notify/ha/services', { address: 'http://127.0.0.1:8123', token: TOKEN }, cookie))).json())
      .toEqual({ ok: false, failure: { code: 'ha_token_refused' } });
    channels.services = async () => ({ ok: false, failure: { code: 'ha_cert_untrusted', certificate: { sha256: SHA } } });
    expect((await keep(post(app, '/api/notify/ha/services', { address: 'https://127.0.0.1:8123', token: TOKEN, pinnedCert: null }, cookie))).json())
      .toEqual({ ok: false, failure: { code: 'ha_cert_untrusted', certificate: { sha256: SHA } } });
    // Without a token in the body the stored one is taken, but only for the stored address; without both, the field is
    // refused.
    await refused(keep(post(app, '/api/notify/ha/services', { address: 'http://127.0.0.1:8123' }, cookie)), 'invalid_input', 'token');
    await saveHa();
    channels.services = async () => ({ ok: true, services: [] });
    await keep(post(app, '/api/notify/ha/services', { address: 'http://127.0.0.1:8123' }, cookie));
    expect(channels.asked.at(-1)).toEqual({ address: 'http://127.0.0.1:8123', token: TOKEN, pinnedCert: null });
    const askedBefore = channels.asked.length;
    await refused(keep(post(app, '/api/notify/ha/services', { address: 'http://localhost:8123' }, cookie)), 'invalid_input', 'token');
    expect(channels.asked).toHaveLength(askedBefore);
    await refused(keep(post(app, '/api/notify/ha/services', { address: 'http://127.0.0.1:8123/pfad', token: TOKEN }, cookie)), 'notify_ha_address_invalid', 'address');
    // A list that never comes is answered at the limit.
    deps.sendLimitMs = 50;
    channels.services = () => new Promise(() => {});
    expect((await keep(post(app, '/api/notify/ha/services', { address: 'http://127.0.0.1:8123' }, cookie))).json())
      .toEqual({ ok: false, failure: { code: 'ha_timeout' } });
  });

  it('no answer, no log line and no row of the database holds the password or the token', async () => {
    await saveEmail();
    await saveHa();
    await keep(get(app, '/api/notify', cookie));
    await keep(patch(app, '/api/notify/email', { afterRuns: true }, cookie));
    await keep(patch(app, '/api/notify/ha', { weekly: true }, cookie));
    await keep(post(app, '/api/notify/email/test', undefined, cookie));
    await keep(post(app, '/api/notify/ha/test', HA, cookie));
    await keep(post(app, '/api/notify/ha/services', { address: HA.address, token: TOKEN }, cookie));
    await saveEmail({ ...EMAIL, host: '' });
    await saveHa({ ...HA, address: 'kaputt' });
    // An error inside a route whose text names both secrets: the log names the error only.
    notifier.failTest = new Error(`kaputt mit ${PASSWORD} und ${TOKEN}`);
    const failed = await keep(post(app, '/api/notify/email/test', EMAIL, cookie));
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines).toContain('Unerwarteter Fehler bei POST /api/notify/email/test: Error');

    const tables = (db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((row) => row.name);
    const dump = JSON.stringify(tables.map((name) => db.prepare(`select * from "${name}"`).all()));
    for (const secret of [PASSWORD, TOKEN]) {
      for (const answer of answers) expect(answer).not.toContain(secret);
      for (const line of t.lines) expect(line).not.toContain(secret);
      expect(dump).not.toContain(secret);
    }
    // They are where they belong: in their own files.
    expect(secrets.get('email-password')).toBe(PASSWORD);
    expect(secrets.get('ha-token')).toBe(TOKEN);
    expect(answers.length).toBeGreaterThan(10);
  });
});

/** A second fingerprint, for „another certificate". */
const OTHER_SHA = `FF${SHA.slice(2)}`;

const refusedWith = async (res: Promise<LightMyRequestResponse>, code: string, field: string) => {
  const answer = await keep(res);
  expect(answer.statusCode).toBe(400);
  expect(answer.json()).toEqual({ error: { code, field } });
};

describe('/api/notify: a stored secret goes only to the server it was stored for', () => {
  const { password: _p, ...withoutPassword } = EMAIL;
  const { token: _t, ...withoutToken } = HA;

  it('PUT email keeps the password only for the same host and port, and drops the trusted certificate for another', async () => {
    await saveEmail({ ...EMAIL, host: 'smtp.example.org', pinnedCert: SHA });
    // Another host or another port without a password: refused, nothing changes.
    await refusedWith(saveEmail({ ...withoutPassword, host: 'smtp2.example.org' }), 'notify_password_missing', 'password');
    await refusedWith(saveEmail({ ...withoutPassword, host: 'smtp.example.org', port: 2526 }), 'notify_password_missing', 'password');
    expect(store.channel('email')!.settings).toMatchObject({ host: 'smtp.example.org', port: 2525 });
    expect(secrets.get('email-password')).toBe(PASSWORD);
    // The same server written otherwise (case, blanks) keeps the password, and a new fingerprint for it too.
    expect((await saveEmail({ ...withoutPassword, host: ' SMTP.Example.ORG ', pinnedCert: OTHER_SHA })).json())
      .toMatchObject({ host: 'SMTP.Example.ORG', passwordSet: true, pinnedCert: OTHER_SHA });
    expect(secrets.get('email-password')).toBe(PASSWORD);
    // Another server with its own password: taken; the fingerprint of the old server goes.
    expect((await saveEmail({ ...EMAIL, host: 'smtp2.example.org', password: 'neues-passwort-456' })).json())
      .toMatchObject({ passwordSet: true, pinnedCert: null });
    expect(secrets.get('email-password')).toBe('neues-passwort-456');
    // Another server without a user: the old password is removed, it belonged to the other server.
    expect((await saveEmail({ ...withoutPassword, host: 'smtp3.example.org', user: '' })).json())
      .toMatchObject({ passwordSet: false, pinnedCert: null });
    expect(secrets.get('email-password')).toBeNull();
    // A fingerprint the body brings for a new server is taken.
    expect((await saveEmail({ ...EMAIL, host: 'smtp4.example.org', pinnedCert: SHA })).json()).toMatchObject({ pinnedCert: SHA });
  });

  it('PUT ha keeps the token only for the same address, and drops the trusted certificate for another', async () => {
    await saveHa({ ...HA, address: 'https://127.0.0.1:8123', pinnedCert: SHA });
    for (const address of ['http://127.0.0.1:8123', 'https://localhost:8123', 'https://127.0.0.1:8124', 'https://127.0.0.1']) {
      await refusedWith(saveHa({ ...withoutToken, address }), 'invalid_input', 'token');
    }
    expect(store.channel('ha')!.settings).toMatchObject({ address: 'https://127.0.0.1:8123' });
    // The same address written otherwise keeps the token, and a new fingerprint for it too.
    expect((await saveHa({ ...withoutToken, address: 'HTTPS://127.0.0.1:8123/', pinnedCert: OTHER_SHA })).json())
      .toMatchObject({ address: 'https://127.0.0.1:8123', tokenSet: true, pinnedCert: OTHER_SHA });
    // Another address with its own token: taken; the fingerprint of the old address goes.
    expect((await saveHa({ ...HA, address: 'https://localhost:8123', token: 'neuer-schluessel' })).json())
      .toMatchObject({ address: 'https://localhost:8123', tokenSet: true, pinnedCert: null });
    expect(secrets.get('ha-token')).toBe('neuer-schluessel');
  });

  it('POST email/test uses the stored password and fingerprint only for the stored host and port', async () => {
    await saveEmail({ ...EMAIL, pinnedCert: SHA });
    await refusedWith(keep(post(app, '/api/notify/email/test', { ...withoutPassword, host: 'localhost' }, cookie)), 'notify_password_missing', 'password');
    await refusedWith(keep(post(app, '/api/notify/email/test', { ...withoutPassword, port: 2526, pinnedCert: SHA }, cookie)), 'notify_password_missing', 'password');
    expect(channels.sent).toEqual([]);
    // Another server with its own password: the stored fingerprint is not used for it.
    await keep(post(app, '/api/notify/email/test', { ...EMAIL, host: 'localhost', password: 'anderes-passwort' }, cookie));
    expect(channels.sent.at(-1)!.channel).toMatchObject({ settings: { host: 'localhost' }, password: 'anderes-passwort', pinnedCert: null });
    // Another server without a user: no password at all.
    await keep(post(app, '/api/notify/email/test', { ...withoutPassword, host: 'localhost', user: '' }, cookie));
    expect(channels.sent.at(-1)!.channel).toMatchObject({ password: null, pinnedCert: null });
    // The stored server: its password and its fingerprint.
    await keep(post(app, '/api/notify/email/test', withoutPassword, cookie));
    expect(channels.sent.at(-1)!.channel).toMatchObject({ password: PASSWORD, pinnedCert: SHA });
  });

  it('POST ha/test uses the stored token and fingerprint only for the stored address', async () => {
    await saveHa({ ...HA, pinnedCert: SHA });
    await refusedWith(keep(post(app, '/api/notify/ha/test', { ...withoutToken, address: 'http://localhost:8123' }, cookie)), 'invalid_input', 'token');
    expect(channels.sent).toEqual([]);
    await keep(post(app, '/api/notify/ha/test', { ...HA, address: 'http://localhost:8123', token: 'anderer-schluessel' }, cookie));
    expect(channels.sent.at(-1)!.channel).toMatchObject({ token: 'anderer-schluessel', pinnedCert: null });
    await keep(post(app, '/api/notify/ha/test', { ...withoutToken, address: 'http://127.0.0.1:8123/' }, cookie));
    expect(channels.sent.at(-1)!.channel).toMatchObject({ token: TOKEN, pinnedCert: SHA });
  });

  it('POST ha/services uses the stored token and fingerprint only for the stored address', async () => {
    await saveHa({ ...HA, pinnedCert: SHA });
    await refusedWith(keep(post(app, '/api/notify/ha/services', { address: 'http://localhost:8123' }, cookie)), 'invalid_input', 'token');
    expect(channels.asked).toEqual([]);
    await keep(post(app, '/api/notify/ha/services', { address: 'http://localhost:8123', token: 'anderer-schluessel' }, cookie));
    expect(channels.asked.at(-1)).toEqual({ address: 'http://localhost:8123', token: 'anderer-schluessel', pinnedCert: null });
    await keep(post(app, '/api/notify/ha/services', { address: 'http://127.0.0.1:8123/' }, cookie));
    expect(channels.asked.at(-1)).toEqual({ address: 'http://127.0.0.1:8123', token: TOKEN, pinnedCert: SHA });
  });

  it('POST ha/services refuses a pinnedCert that is no fingerprint with invalid_input on pinnedCert', async () => {
    for (const pinnedCert of [5, true, {}, 'kein Fingerabdruck', SHA.toLowerCase(), `${SHA}:00`]) {
      await refusedWith(keep(post(app, '/api/notify/ha/services', { address: HA.address, token: TOKEN, pinnedCert }, cookie)), 'invalid_input', 'pinnedCert');
    }
    expect(channels.asked).toEqual([]);
  });

  it('a secret left without its channel is never taken as stored', async () => {
    secrets.set('email-password', PASSWORD);
    secrets.set('ha-token', TOKEN);
    await refusedWith(saveEmail(withoutPassword), 'notify_password_missing', 'password');
    await refusedWith(saveHa(withoutToken), 'invalid_input', 'token');
    expect((await saveEmail({ ...withoutPassword, user: '' })).json()).toMatchObject({ passwordSet: false });
    expect(secrets.get('email-password')).toBeNull();
  });
});

describe('/api/notify: a channel is switched on only after its ground state is written', () => {
  it('a new channel is stored switched off until the ground state is written, then switched on', async () => {
    await saveEmail();
    await saveHa();
    expect(notifier.storedAtCall).toEqual([{ ...DEFAULT_CHOICES.email, enabled: false }, { ...DEFAULT_CHOICES.ha, enabled: false }]);
    expect(store.channel('email')!.choices).toEqual(DEFAULT_CHOICES.email);
    expect(store.channel('ha')!.choices).toEqual(DEFAULT_CHOICES.ha);
  });

  it('a failing ground state leaves a new channel switched off and answers 500', async () => {
    notifier.failChoices = new Error(`kaputt mit ${PASSWORD} und ${TOKEN}`);
    for (const kind of ['email', 'ha'] as const) {
      const answer = await (kind === 'email' ? saveEmail() : saveHa());
      expect(answer.statusCode).toBe(500);
      expect(answer.json()).toEqual({ error: { code: 'internal_error' } });
      expect(store.channel(kind)!.choices).toEqual({ ...DEFAULT_CHOICES[kind], enabled: false });
    }
    expect(t.lines).toContain('Unerwarteter Fehler bei PUT /api/notify/email: Error');
    expect(t.lines).toContain('Unerwarteter Fehler bei PUT /api/notify/ha: Error');
    for (const line of t.lines) {
      expect(line).not.toContain(PASSWORD);
      expect(line).not.toContain(TOKEN);
    }
    // Switched on later, the ground state is written then.
    notifier.failChoices = null;
    expect((await keep(patch(app, '/api/notify/email', { enabled: true }, cookie))).json()).toMatchObject({ enabled: true });
  });

  it('PATCH switches on or ticks a level only after the ground state; a failure leaves the choices as they were', async () => {
    await saveEmail();
    await keep(patch(app, '/api/notify/email', { enabled: false }, cookie));
    notifier.storedAtCall.length = 0;
    // Switching on: still off while the ground state is written, on after it.
    expect((await keep(patch(app, '/api/notify/email', { enabled: true }, cookie))).json()).toMatchObject({ enabled: true });
    expect(notifier.storedAtCall).toEqual([{ ...DEFAULT_CHOICES.email, enabled: false }]);
    // Ticking a level: the old ticks while the ground state is written, the new ones after it.
    await keep(patch(app, '/api/notify/email', { onWarnings: false }, cookie));
    notifier.storedAtCall.length = 0;
    await keep(patch(app, '/api/notify/email', { onWarnings: true, afterRuns: true }, cookie));
    expect(notifier.storedAtCall).toEqual([{ ...DEFAULT_CHOICES.email, onWarnings: false }]);
    expect(store.channel('email')!.choices).toEqual({ ...DEFAULT_CHOICES.email, afterRuns: true });

    // A failing ground state: 500, and nothing of the change is stored.
    await keep(patch(app, '/api/notify/email', { onWarnings: false, afterRuns: false }, cookie));
    notifier.failChoices = new Error('kaputt');
    const ticked = await keep(patch(app, '/api/notify/email', { onWarnings: true, onErrors: false }, cookie));
    expect(ticked.statusCode).toBe(500);
    expect(ticked.json()).toEqual({ error: { code: 'internal_error' } });
    expect(store.channel('email')!.choices).toEqual({ ...DEFAULT_CHOICES.email, onWarnings: false });
    notifier.failChoices = null;
    await keep(patch(app, '/api/notify/email', { enabled: false }, cookie));
    notifier.failChoices = new Error('kaputt');
    const switched = await keep(patch(app, '/api/notify/email', { enabled: true, afterRuns: true }, cookie));
    expect(switched.statusCode).toBe(500);
    expect(store.channel('email')!.choices).toEqual({ ...DEFAULT_CHOICES.email, onWarnings: false, enabled: false });
    expect(t.lines).toContain('Unerwarteter Fehler bei PATCH /api/notify/:kind: Error');
  });

  it('PATCH switching off is stored before the notifier silences the channel, and stays off when that fails', async () => {
    await saveEmail();
    notifier.storedAtCall.length = 0;
    expect((await keep(patch(app, '/api/notify/email', { enabled: false }, cookie))).json()).toMatchObject({ enabled: false });
    expect(notifier.storedAtCall).toEqual([{ ...DEFAULT_CHOICES.email, enabled: false }]);
    await keep(patch(app, '/api/notify/email', { enabled: true }, cookie));
    notifier.failChoices = new Error('kaputt');
    const res = await keep(patch(app, '/api/notify/email', { enabled: false }, cookie));
    expect(res.statusCode).toBe(200);
    expect(store.channel('email')!.choices.enabled).toBe(false);
    expect(t.lines).toContain('Benachrichtigungen: interner Fehler Error');
  });
});

describe('/api/notify: secrets that cannot be read, and saving and removing in the safe order', () => {
  it('GET answers passwordSet and tokenSet false when a secret file cannot be read, with one log line each', async () => {
    await saveEmail();
    await saveHa();
    const unreadable = Object.assign(new Error('EACCES: permission denied, open /config/secrets/notify/email-password'), { code: 'EACCES' });
    Object.assign(deps, { secrets: { get: () => { throw unreadable; }, set: () => {}, remove: () => {} } });
    const res = await keep(get(app, '/api/notify', cookie));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ email: { passwordSet: false }, ha: { tokenSet: false } });
    expect(t.lines.filter((line) => line.startsWith('Benachrichtigungen:'))).toEqual([
      'Benachrichtigungen: interner Fehler Error', 'Benachrichtigungen: interner Fehler Error',
    ]);
    expect(t.lines.join('\n')).not.toContain('/config');
  });

  it('DELETE removes the secret before the row; PUT puts the old secret back when the row cannot be written', async () => {
    await saveEmail();
    const real = secrets;
    Object.assign(deps, {
      secrets: { get: (name: 'email-password' | 'ha-token' | 'telegram-token') => real.get(name), set: () => {}, remove: () => { throw new Error('EBUSY'); } },
    });
    expect((await keep(del(app, '/api/notify/email', cookie))).statusCode).toBe(500);
    // The secret could not go, so the row is still there: no channel is left whose secret looks like no one's.
    expect(store.channel('email')).not.toBeNull();
    Object.assign(deps, { secrets: real });

    const broken = Object.assign(Object.create(store) as NotifyStore, { saveChannel: () => { throw new Error('SQLITE_FULL'); } });
    Object.assign(deps, { store: broken });
    expect((await saveEmail({ ...EMAIL, host: 'localhost', password: 'neues-passwort-456' })).statusCode).toBe(500);
    expect(secrets.get('email-password')).toBe(PASSWORD);
    expect((await saveHa()).statusCode).toBe(500);
    expect(secrets.get('ha-token')).toBeNull();
    Object.assign(deps, { store });
    expect(store.channel('email')!.settings).toMatchObject({ host: '127.0.0.1' });
    expect(store.channel('ha')).toBeNull();
  });
});

// Telegram: the third channel. The token is made up; as the Bot API has it, it would be part of the address called.
const BOT_TOKEN = '000000:TEST-kein-echter-Schluessel';
const OTHER_BOT_TOKEN = '111111:TEST-ein-anderer-Schluessel';
const BOT_ADDRESS = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
const TELEGRAM: TelegramInput = { chatId: '4711', chatLabel: 'Testchat', token: BOT_TOKEN };
const saveTelegram = (body: object = TELEGRAM) => keep(put(app, '/api/notify/telegram', body, cookie));
const BOT_SECRETS = [BOT_TOKEN, OTHER_BOT_TOKEN, '000000', '111111', 'TEST-kein-echter', 'TEST-ein-anderer', 'api.telegram.org', '/bot'];

describe('/api/notify: Telegram', () => {
  it('PUT stores chat and name in the row and the token in its file; the answer says only that one is set', async () => {
    const res = await saveTelegram();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ...DEFAULT_CHOICES.telegram, chatId: '4711', chatLabel: 'Testchat', lastOkAt: null, failingSince: null, lastFailure: null,
      waiting: 0, pinnedCert: null, tokenSet: true,
    });
    expect(secrets.get('telegram-token')).toBe(BOT_TOKEN);
    expect(db.prepare("select settings, pinned_cert from notify_channels where kind = 'telegram'").get())
      .toEqual({ settings: '{"chatId":"4711","chatLabel":"Testchat"}', pinned_cert: null });
    expect((await keep(get(app, '/api/notify', cookie))).json()).toMatchObject({ email: null, ha: null, telegram: { chatId: '4711', tokenSet: true } });
    // The ground state was written before it was switched on, as for the two other channels.
    expect(notifier.changes).toEqual([{ kind: 'telegram', before: null, after: DEFAULT_CHOICES.telegram }]);
    expect(notifier.storedAtCall).toEqual([{ ...DEFAULT_CHOICES.telegram, enabled: false }]);
  });

  it('PUT keeps the stored token when none is sent, replaces it otherwise, and trims what was pasted', async () => {
    await saveTelegram();
    expect((await saveTelegram({ chatId: ' -1001234567890 ', chatLabel: '  Familie Beispiel  ' })).json())
      .toMatchObject({ chatId: '-1001234567890', chatLabel: 'Familie Beispiel', tokenSet: true });
    expect(secrets.get('telegram-token')).toBe(BOT_TOKEN);
    await saveTelegram({ ...TELEGRAM, token: `  ${OTHER_BOT_TOKEN} ` });
    expect(secrets.get('telegram-token')).toBe(OTHER_BOT_TOKEN);
    // A name is optional (the ID typed by hand has none), a public channel is a chat too, a long name is cut.
    expect((await saveTelegram({ chatId: '@testkanal' })).json()).toMatchObject({ chatId: '@testkanal', chatLabel: '' });
    expect((await saveTelegram({ chatId: '4711', chatLabel: 'x'.repeat(300) })).json()).toMatchObject({ chatLabel: 'x'.repeat(80) });
    // A fingerprint has no meaning here: nothing is pinned for Telegram.
    expect((await saveTelegram({ ...TELEGRAM, pinnedCert: SHA })).json()).toMatchObject({ pinnedCert: null });
  });

  it('refuses a token or a chat that has not the form of Telegram, before anything is stored or called', async () => {
    for (const token of ['', 'kein-schluessel', '000000:kurz', '000000:mit/schraegstrich-darin', '000000:mit?frage=zeichen1', `${BOT_TOKEN}#x`, 'bot000000:TEST-kein-echter-Schluessel']) {
      await refusedWith(saveTelegram({ ...TELEGRAM, token }), 'notify_telegram_token_invalid', 'token');
      await refusedWith(post(app, '/api/notify/telegram/test', { ...TELEGRAM, token }, cookie), 'notify_telegram_token_invalid', 'token');
      await refusedWith(post(app, '/api/notify/telegram/chats', { token }, cookie), 'notify_telegram_token_invalid', 'token');
    }
    // No token at all and none stored.
    await refusedWith(saveTelegram({ chatId: '4711', chatLabel: '' }), 'notify_telegram_token_invalid', 'token');
    await refusedWith(post(app, '/api/notify/telegram/chats', {}, cookie), 'notify_telegram_token_invalid', 'token');
    for (const chatId of ['', 'abc', '12 34', '4711/../x', '@a', '1'.repeat(21)]) {
      await refusedWith(saveTelegram({ ...TELEGRAM, chatId }), 'notify_telegram_chat_invalid', 'chatId');
    }
    await refusedWith(saveTelegram({ ...TELEGRAM, chatId: 4711 }), 'invalid_input', 'chatId');
    await refusedWith(saveTelegram({ ...TELEGRAM, token: 7 }), 'invalid_input', 'token');
    await refusedWith(saveTelegram({ ...TELEGRAM, chatLabel: 7 }), 'invalid_input', 'chatLabel');
    await refusedWith(saveTelegram([]), 'invalid_input', 'token');
    await refusedWith(saveTelegram({ ...TELEGRAM, token: `${BOT_TOKEN}\n` }), 'notify_line_break', 'token');
    await refusedWith(saveTelegram({ ...TELEGRAM, chatId: '47\n11' }), 'notify_line_break', 'chatId');
    await refusedWith(saveTelegram({ ...TELEGRAM, chatLabel: 'Zeile\r\nzwei' }), 'notify_line_break', 'chatLabel');
    expect(store.channel('telegram')).toBeNull();
    expect(secrets.get('telegram-token')).toBeNull();
    expect(channels.sent).toEqual([]);
    expect(channels.chatsAsked).toEqual([]);
  });

  it('a token left without its channel is never taken as stored', async () => {
    secrets.set('telegram-token', BOT_TOKEN);
    await refusedWith(saveTelegram({ chatId: '4711', chatLabel: '' }), 'notify_telegram_token_invalid', 'token');
    await refusedWith(post(app, '/api/notify/telegram/test', { chatId: '4711', chatLabel: '' }, cookie), 'notify_telegram_token_invalid', 'token');
    await refusedWith(post(app, '/api/notify/telegram/chats', {}, cookie), 'notify_telegram_token_invalid', 'token');
    expect((await keep(post(app, '/api/notify/telegram/test', undefined, cookie))).statusCode).toBe(404);
    expect(channels.sent).toEqual([]);
    expect(channels.chatsAsked).toEqual([]);
  });

  it('PATCH changes the choices and DELETE removes row, token, told rows and outbox, and nothing of the others', async () => {
    await saveEmail();
    await saveTelegram();
    expect((await keep(patch(app, '/api/notify/telegram', { weekly: true, onWarnings: false }, cookie))).json())
      .toMatchObject({ weekly: true, onWarnings: false, enabled: true, tokenSet: true });
    store.tell('telegram', [{ key: 'failed|a|b|-', level: 'error' }], new Date().toISOString());
    store.enqueue({ channel: 'telegram', kind: 'state', subject: 's', body: 'b', shortBody: 'k' }, new Date().toISOString());
    expect((await keep(get(app, '/api/notify', cookie))).json()).toMatchObject({ telegram: { waiting: 1 } });
    expect((await keep(del(app, '/api/notify/telegram', cookie))).statusCode).toBe(204);
    expect(store.channel('telegram')).toBeNull();
    expect(secrets.get('telegram-token')).toBeNull();
    expect(store.told('telegram')).toEqual([]);
    expect(store.outbox('telegram')).toEqual([]);
    expect(store.channel('email')).not.toBeNull();
    expect(secrets.get('email-password')).toBe(PASSWORD);
    expect((await keep(patch(app, '/api/notify/telegram', { weekly: true }, cookie))).statusCode).toBe(404);
    expect((await keep(del(app, '/api/notify/telegram', cookie))).statusCode).toBe(204);
  });

  it('POST test sends with the typed values, or with the stored ones, and writes nothing', async () => {
    // Before anything is saved: the typed values, the choices a new channel would get.
    expect((await keep(post(app, '/api/notify/telegram/test', TELEGRAM, cookie))).json()).toEqual({ ok: true });
    expect(channels.sent.at(-1)!.channel).toEqual({ kind: 'telegram', settings: { chatId: '4711', chatLabel: 'Testchat' }, token: BOT_TOKEN });
    expect(notifier.tests.at(-1)).toEqual({ kind: 'telegram', choices: DEFAULT_CHOICES.telegram });
    expect(store.channel('telegram')).toBeNull();
    expect(secrets.get('telegram-token')).toBeNull();
    expect((await keep(post(app, '/api/notify/telegram/test', undefined, cookie))).statusCode).toBe(404);
    // Saved: without a body the stored values; with a body and no token the stored token; a typed token goes before it.
    await saveTelegram();
    await keep(patch(app, '/api/notify/telegram', { afterRuns: true }, cookie));
    expect((await keep(post(app, '/api/notify/telegram/test', undefined, cookie))).json()).toEqual({ ok: true });
    expect(channels.sent.at(-1)!.channel).toEqual({ kind: 'telegram', settings: { chatId: '4711', chatLabel: 'Testchat' }, token: BOT_TOKEN });
    expect(notifier.tests.at(-1)).toEqual({ kind: 'telegram', choices: { ...DEFAULT_CHOICES.telegram, afterRuns: true } });
    await keep(post(app, '/api/notify/telegram/test', { chatId: '815', chatLabel: '' }, cookie));
    expect(channels.sent.at(-1)!.channel).toEqual({ kind: 'telegram', settings: { chatId: '815', chatLabel: '' }, token: BOT_TOKEN });
    await keep(post(app, '/api/notify/telegram/test', { ...TELEGRAM, token: OTHER_BOT_TOKEN }, cookie));
    expect(channels.sent.at(-1)!.channel).toMatchObject({ token: OTHER_BOT_TOKEN });
    expect(secrets.get('telegram-token')).toBe(BOT_TOKEN);
    expect(store.channel('telegram')).toMatchObject({ settings: { chatId: '4711', chatLabel: 'Testchat' }, lastOkAt: null, failingSince: null });
  });

  it('a failed test answers the code alone, a second test while one runs is 409, a send that never ends is telegram_timeout', async () => {
    await saveTelegram();
    for (const code of ['telegram_token_refused', 'telegram_chat_not_found', 'telegram_blocked', 'telegram_busy', 'telegram_unreachable',
      'telegram_address_unknown', 'telegram_tls_failed', 'telegram_timeout', 'telegram_error'] as const) {
      // A failure that carries more than its code: the address with the token, Telegram's own words.
      channels.answer = async () => ({ ok: false, failure: { code, description: `Unauthorized (${BOT_ADDRESS})`, url: BOT_ADDRESS } as never });
      const res = await keep(post(app, '/api/notify/telegram/test', undefined, cookie));
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(`{"ok":false,"failure":{"code":"${code}"}}`);
    }
    let release!: () => void;
    channels.answer = () => new Promise((resolve) => { release = () => resolve({ ok: true }); });
    const first = keep(post(app, '/api/notify/telegram/test', undefined, cookie));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await keep(post(app, '/api/notify/telegram/test', TELEGRAM, cookie));
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: { code: 'notify_test_running' } });
    release();
    expect((await first).json()).toEqual({ ok: true });
    deps.sendLimitMs = 50;
    channels.answer = () => new Promise(() => {});
    expect((await keep(post(app, '/api/notify/telegram/test', undefined, cookie))).json()).toEqual({ ok: false, failure: { code: 'telegram_timeout' } });
  });

  it('POST chats answers the chats that wrote to the bot, with the typed token or the stored one', async () => {
    channels.chats = async () => ({
      ok: true,
      chats: [{ id: '4711', label: 'Erika Beispiel', username: 'erika', description: BOT_ADDRESS } as never, { id: '-100815', label: '' }],
    });
    const res = await keep(post(app, '/api/notify/telegram/chats', { token: ` ${BOT_TOKEN} ` }, cookie));
    expect(res.statusCode).toBe(200);
    // Only the ID and the name of each chat, whatever else the sender handed over.
    expect(res.body).toBe('{"ok":true,"chats":[{"id":"4711","label":"Erika Beispiel"},{"id":"-100815","label":""}]}');
    expect(channels.chatsAsked).toEqual([BOT_TOKEN]);
    // Stored: the field may stay empty; a typed token goes before the stored one. Nothing is written by looking.
    await saveTelegram();
    await keep(post(app, '/api/notify/telegram/chats', {}, cookie));
    await keep(post(app, '/api/notify/telegram/chats', undefined, cookie));
    await keep(post(app, '/api/notify/telegram/chats', { token: OTHER_BOT_TOKEN }, cookie));
    expect(channels.chatsAsked).toEqual([BOT_TOKEN, BOT_TOKEN, BOT_TOKEN, OTHER_BOT_TOKEN]);
    expect(secrets.get('telegram-token')).toBe(BOT_TOKEN);
    expect(store.channel('telegram')!.settings).toEqual({ chatId: '4711', chatLabel: 'Testchat' });
    await refusedWith(post(app, '/api/notify/telegram/chats', { token: 7 }, cookie), 'invalid_input', 'token');
    await refusedWith(post(app, '/api/notify/telegram/chats', { token: `${BOT_TOKEN}\r\n` }, cookie), 'notify_line_break', 'token');
  });

  it('POST chats answers the code of a failure alone, and telegram_timeout when no answer comes', async () => {
    for (const code of ['telegram_no_chats', 'telegram_in_use', 'telegram_token_refused', 'telegram_busy', 'telegram_unreachable', 'telegram_error'] as const) {
      channels.chats = async () => ({ ok: false, failure: { code, description: `Conflict (${BOT_ADDRESS})`, url: BOT_ADDRESS } as never });
      const res = await keep(post(app, '/api/notify/telegram/chats', { token: BOT_TOKEN }, cookie));
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(`{"ok":false,"failure":{"code":"${code}"}}`);
    }
    deps.sendLimitMs = 50;
    channels.chats = () => new Promise(() => {});
    expect((await keep(post(app, '/api/notify/telegram/chats', { token: BOT_TOKEN }, cookie))).json())
      .toEqual({ ok: false, failure: { code: 'telegram_timeout' } });
  });

  it('in the demo nothing goes to Telegram: saving, testing and looking for chats are refused', async () => {
    db.close();
    await t.close();
    await start(true);
    await refusedWith(saveTelegram(), 'notify_demo_no_telegram', 'token');
    await refusedWith(post(app, '/api/notify/telegram/test', TELEGRAM, cookie), 'notify_demo_no_telegram', 'token');
    await refusedWith(post(app, '/api/notify/telegram/chats', { token: BOT_TOKEN }, cookie), 'notify_demo_no_telegram', 'token');
    // Even a channel that is there already (a database brought along) is not tested in the demo.
    secrets.set('telegram-token', BOT_TOKEN);
    store.saveChannel('telegram', { chatId: '4711', chatLabel: 'Testchat' });
    await refusedWith(post(app, '/api/notify/telegram/test', undefined, cookie), 'notify_demo_no_telegram', 'token');
    await refusedWith(post(app, '/api/notify/telegram/chats', {}, cookie), 'notify_demo_no_telegram', 'token');
    expect(channels.sent).toEqual([]);
    expect(channels.chatsAsked).toEqual([]);
  });

  it('a new channel stays switched off when the ground state cannot be written, and the old token comes back when the row cannot', async () => {
    notifier.failChoices = new Error(`kaputt mit ${BOT_ADDRESS}`);
    expect((await saveTelegram()).statusCode).toBe(500);
    expect(store.channel('telegram')).toMatchObject({ choices: { enabled: false } });
    notifier.failChoices = null;
    await keep(del(app, '/api/notify/telegram', cookie));

    await saveTelegram();
    const broken = Object.assign(Object.create(store) as NotifyStore, { saveChannel: () => { throw new Error(`SQLITE_FULL ${BOT_ADDRESS}`); } });
    Object.assign(deps, { store: broken });
    expect((await saveTelegram({ ...TELEGRAM, token: OTHER_BOT_TOKEN })).statusCode).toBe(500);
    Object.assign(deps, { store });
    expect(secrets.get('telegram-token')).toBe(BOT_TOKEN);
    // DELETE: the token first; when it cannot go, the row stays.
    const real = secrets;
    Object.assign(deps, { secrets: { get: (name: 'telegram-token') => real.get(name), set: () => {}, remove: () => { throw new Error('EBUSY'); } } });
    expect((await keep(del(app, '/api/notify/telegram', cookie))).statusCode).toBe(500);
    expect(store.channel('telegram')).not.toBeNull();
    Object.assign(deps, { secrets: real });
    for (const line of t.lines) for (const secret of BOT_SECRETS) expect(line).not.toContain(secret);
  });

  it('GET answers tokenSet false when the token file cannot be read, with one log line of the name only', async () => {
    await saveTelegram();
    const unreadable = Object.assign(new Error('EACCES: permission denied, open /config/secrets/notify/telegram-token'), { code: 'EACCES' });
    Object.assign(deps, { secrets: { get: () => { throw unreadable; }, set: () => {}, remove: () => {} } });
    const res = await keep(get(app, '/api/notify', cookie));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ telegram: { chatId: '4711', tokenSet: false } });
    expect(t.lines.filter((line) => line.startsWith('Benachrichtigungen:'))).toEqual(['Benachrichtigungen: interner Fehler Error']);
    expect(t.lines.join('\n')).not.toContain('/config');
  });

  it('no answer, no log line and no row of the database holds the token or the address of Telegram, on any path', async () => {
    await saveTelegram();
    await keep(get(app, '/api/notify', cookie));
    await keep(patch(app, '/api/notify/telegram', { afterRuns: true }, cookie));
    await keep(post(app, '/api/notify/telegram/test', undefined, cookie));
    await keep(post(app, '/api/notify/telegram/test', { ...TELEGRAM, token: OTHER_BOT_TOKEN }, cookie));
    await keep(post(app, '/api/notify/telegram/chats', { token: BOT_TOKEN }, cookie));
    await saveTelegram({ ...TELEGRAM, token: OTHER_BOT_TOKEN });
    await saveTelegram({ ...TELEGRAM, token: BOT_TOKEN });
    // Refusals: the answer names the code and the field, never the value.
    await saveTelegram({ ...TELEGRAM, token: `${BOT_TOKEN}/x` });
    await saveTelegram({ ...TELEGRAM, chatId: BOT_TOKEN });
    await saveTelegram({ ...TELEGRAM, token: `${BOT_TOKEN}\n` });
    await keep(post(app, '/api/notify/telegram/chats', { token: `${BOT_TOKEN} x` }, cookie));
    // Every failure of a send and of the search, each carrying the address and words of Telegram beside its code.
    for (const code of ['telegram_token_refused', 'telegram_chat_not_found', 'telegram_blocked', 'telegram_busy', 'telegram_unreachable',
      'telegram_address_unknown', 'telegram_tls_failed', 'telegram_timeout', 'telegram_in_use', 'telegram_no_chats', 'telegram_error'] as const) {
      const failure = { code, description: `Bad Request (${BOT_ADDRESS})`, url: BOT_ADDRESS, cause: new Error(BOT_ADDRESS) } as never;
      channels.answer = async () => ({ ok: false, failure });
      channels.chats = async () => ({ ok: false, failure });
      await keep(post(app, '/api/notify/telegram/test', undefined, cookie));
      await keep(post(app, '/api/notify/telegram/chats', {}, cookie));
    }
    // A network failure whose message is the address itself, thrown past the door of the senders: 500, the name only.
    const network = () => Object.assign(new TypeError(`fetch failed: request to ${BOT_ADDRESS} failed`), { cause: new Error(`connect ECONNRESET ${BOT_ADDRESS}`) });
    channels.answer = async () => { throw network(); };
    channels.chats = async () => { throw network(); };
    const sent = await keep(post(app, '/api/notify/telegram/test', undefined, cookie));
    expect(sent.statusCode).toBe(500);
    expect(sent.json()).toEqual({ error: { code: 'internal_error' } });
    const searched = await keep(post(app, '/api/notify/telegram/chats', {}, cookie));
    expect(searched.statusCode).toBe(500);
    expect(searched.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines).toContain('Unerwarteter Fehler bei POST /api/notify/telegram/test: TypeError');
    expect(t.lines).toContain('Unerwarteter Fehler bei POST /api/notify/telegram/chats: TypeError');
    // The same from inside a route, and from the notifier.
    notifier.failTest = new Error(`kaputt mit ${BOT_ADDRESS}`);
    expect((await keep(post(app, '/api/notify/telegram/test', TELEGRAM, cookie))).statusCode).toBe(500);
    notifier.failTest = null;
    await keep(del(app, '/api/notify/telegram', cookie));
    await saveTelegram();

    const tables = (db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((row) => row.name);
    const dump = JSON.stringify(tables.map((name) => db.prepare(`select * from "${name}"`).all()));
    for (const secret of BOT_SECRETS) {
      for (const answer of answers) expect(answer).not.toContain(secret);
      for (const line of t.lines) expect(line).not.toContain(secret);
      expect(dump).not.toContain(secret);
    }
    expect(answers.length).toBeGreaterThan(35);
    // It is where it belongs: in its own file, and nowhere else in the data folder.
    expect(secrets.get('telegram-token')).toBe(BOT_TOKEN);
  });
});

describe('/api/notify: ntfy, Gotify and Discord (Etappe 21)', () => {
  const GOTIFY = { address: 'https://gotify.example.org', topic: '', token: 'Ageheim' };
  const HOOK = `123456789/${'aB3_-'.repeat(10)}`;

  it('saves each, keeps the secret in its file only, and never answers it', async () => {
    const all = [
      await put(app, '/api/notify/ntfy', { address: 'https://ntfy.sh/', topic: 'mein-thema' }, cookie),
      await put(app, '/api/notify/gotify', GOTIFY, cookie),
      await put(app, '/api/notify/discord', { address: 'egal', topic: 'egal', token: `https://discord.com/api/webhooks/${HOOK}` }, cookie),
    ];
    expect(all.map((one) => one.statusCode)).toEqual([200, 200, 200]);
    expect(all[0]!.json()).toMatchObject({ address: 'https://ntfy.sh', topic: 'mein-thema', tokenSet: false, enabled: true });
    expect(all[1]!.json()).toMatchObject({ address: GOTIFY.address, topic: '', tokenSet: true });
    expect(all[2]!.json()).toMatchObject({ address: '', topic: '', tokenSet: true });
    expect([secrets.get('gotify-token'), secrets.get('discord-webhook'), secrets.get('ntfy-token')]).toEqual(['Ageheim', HOOK, null]);
    const read = await get(app, '/api/notify', cookie);
    const rows = JSON.stringify(db.prepare('select * from notify_channels').all());
    for (const text of [...all.map((one) => one.body), read.body, rows]) {
      expect(text).not.toContain('Ageheim');
      expect(text).not.toContain(HOOK);
    }
  });

  it('a stored key goes only to the address it was typed for', async () => {
    await put(app, '/api/notify/gotify', GOTIFY, cookie);
    const { token: _token, ...without } = GOTIFY;
    expect((await put(app, '/api/notify/gotify', without, cookie)).statusCode).toBe(200);
    expect(secrets.get('gotify-token')).toBe('Ageheim');
    const elsewhere = { ...without, address: 'https://anders.example.org' };
    for (const answer of [await put(app, '/api/notify/gotify', elsewhere, cookie), await post(app, '/api/notify/gotify/test', elsewhere, cookie)]) {
      expect([answer.statusCode, answer.json()]).toEqual([400, { error: { code: 'notify_push_token_invalid', field: 'token' } }]);
    }
    expect(channels.sent).toEqual([]);
    await put(app, '/api/notify/ntfy', { address: 'https://ntfy.sh', topic: 'a', token: 'tk_geheim' }, cookie);
    await post(app, '/api/notify/ntfy/test', { address: 'https://anders.example.org', topic: 'a' }, cookie);
    expect(channels.sent.at(-1)!.channel).toEqual({ kind: 'ntfy', settings: { address: 'https://anders.example.org', topic: 'a' }, token: null });
    await put(app, '/api/notify/ntfy', { address: 'https://anders.example.org', topic: 'a' }, cookie);
    expect(secrets.get('ntfy-token')).toBeNull();
  });

  it('refuses the first field that is wrong', async () => {
    const codeOf = async (kind: string, body: object) => (await put(app, `/api/notify/${kind}`, body, cookie)).json().error;
    expect(await codeOf('ntfy', { address: 'ntfy.sh', topic: 'a' })).toEqual({ code: 'notify_push_address_invalid', field: 'address' });
    expect(await codeOf('ntfy', { address: 'https://ntfy.sh', topic: 'mein thema' })).toEqual({ code: 'notify_push_topic_invalid', field: 'topic' });
    expect(await codeOf('gotify', { address: 'https://a.example.org', topic: '' })).toEqual({ code: 'notify_push_token_invalid', field: 'token' });
    expect(await codeOf('discord', { address: '', topic: '', token: 'https://example.org/api/webhooks/1/x' })).toEqual({ code: 'notify_push_webhook_invalid', field: 'token' });
  });

  it('tests with the stored values, changes the choices, and removes row and secret', async () => {
    expect((await post(app, '/api/notify/gotify/test', undefined, cookie)).statusCode).toBe(404);
    await put(app, '/api/notify/gotify', GOTIFY, cookie);
    expect((await post(app, '/api/notify/gotify/test', undefined, cookie)).json()).toEqual({ ok: true });
    expect(channels.sent.at(-1)!.channel).toEqual({ kind: 'gotify', settings: { address: GOTIFY.address, topic: '' }, token: 'Ageheim' });
    expect((await patch(app, '/api/notify/gotify', { weekly: true }, cookie)).json()).toMatchObject({ weekly: true });
    expect((await del(app, '/api/notify/gotify', cookie)).statusCode).toBe(204);
    expect([store.channel('gotify'), secrets.get('gotify-token')]).toEqual([null, null]);
  });
});
