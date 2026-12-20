import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StateResponse } from '../api-types.ts';
import { createConnectService, type ConnectService } from '../app-settings/connect.ts';
import type { AccountStore } from '../store/account.ts';
import { LANGUAGE_SETTING } from '../language.ts';
import { CONNECT_HINT_SETTING } from '../store/app-identity.ts';
import type { AppDeps } from './app.ts';
import { type TestApp, cookieOf, get, makeApp, post, setup } from './test-helpers.ts';

// Lets one test make the calculation itself fail; otherwise the real function runs.
const failing = vi.hoisted(() => ({ name: null as string | null }));
vi.mock('../auth/password.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../auth/password.ts')>();
  return {
    ...original,
    verifyPassword: (password: string, stored: string, onError?: (errorName: string) => void) => {
      if (failing.name === null) return original.verifyPassword(password, stored, onError);
      onError?.(failing.name);
      return Promise.resolve(false);
    },
  };
});

const opened: TestApp[] = [];

function open(overrides?: Partial<AppDeps>): TestApp {
  const t = makeApp(overrides);
  opened.push(t);
  return t;
}

let t: TestApp;
let app: FastifyInstance;
let lines: string[];

beforeEach(() => {
  t = open();
  app = t.app;
  lines = t.lines;
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map((x) => x.close()));
});

function loginFrom(remoteAddress: string, password: string) {
  return app.inject({
    method: 'POST',
    url: '/api/login',
    remoteAddress,
    headers: { 'x-ub-request': '1' },
    payload: { username: 'chef', password },
  });
}

describe('setup and login', () => {
  it('reports a fresh install', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/state' });
    expect(res.json()).toEqual({
      setupDone: false, loggedIn: false, demo: false, username: null, version: '0.1.0',
      backupPasswordSet: false, emergencyKeyConfirmed: false, firstTargetAdded: false, connectAllowed: false, connectHint: false, assistantOpen: false,
      setupCodeNeeded: false,
    });
  });
  it('creates the account and signs in', async () => {
    const res = await post(app, '/api/setup/account', { username: 'chef', password: 'langes-passwort-1' });
    expect(res.statusCode).toBe(201);
    const c = res.headers['set-cookie'] as string;
    expect(c).toMatch(/^ub_session=[A-Za-z0-9_-]{43};/);
    expect(c).toContain('HttpOnly'); expect(c).toContain('SameSite=Lax');
    expect(c).toContain('Path=/'); expect(c).toContain('Max-Age=2592000');
    expect(c).not.toContain('Secure');
    const state = await app.inject({ method: 'GET', url: '/api/state', headers: { cookie: cookieOf(res) } });
    expect(state.json()).toMatchObject({ setupDone: true, loggedIn: true, username: 'chef' });
  });
  it('stores German with the account when no language is sent, and the language that is sent', async () => {
    await setup(app);
    expect(t.settings.get(LANGUAGE_SETTING)).toBe('de');
    const other = open();
    const res = await post(other.app, '/api/setup/account', { username: 'chef', password: 'langes-passwort-1', language: 'en' });
    expect(res.statusCode).toBe(201);
    expect(other.settings.get(LANGUAGE_SETTING)).toBe('en');
  });
  it.each(['fr', 'EN', '', null, 5, ['en']])('refuses the language %j and makes no account', async (language) => {
    const res = await post(app, '/api/setup/account', { username: 'chef', password: 'langes-passwort-1', language });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'language' } });
    expect(t.accounts.get()).toBeNull();
    expect(t.settings.get(LANGUAGE_SETTING)).toBeNull();
  });
  it('refuses a second setup', async () => {
    await post(app, '/api/setup/account', { username: 'chef', password: 'langes-passwort-1' });
    const res = await post(app, '/api/setup/account', { username: 'eve', password: 'anderes-passwort-1' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'setup_already_done' } });
  });
  it('names the field of an invalid input', async () => {
    const res = await post(app, '/api/setup/account', { username: 'chef', password: '123456789' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'password' } });
  });
  it('refuses changing requests without the request header', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'a', password: 'b' } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: { code: 'missing_request_header' } });
  });
  it('refuses login before setup', async () => {
    const res = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
    expect(res.statusCode).toBe(409); expect(res.json()).toEqual({ error: { code: 'setup_required' } });
  });
  it('answers a wrong password and a wrong user name alike', async () => {
    await setup(app);
    const a = await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' });
    const b = await post(app, '/api/login', { username: 'nobody', password: 'langes-passwort-1' });
    expect(a.statusCode).toBe(401); expect(b.statusCode).toBe(401);
    expect(a.json()).toEqual({ error: { code: 'bad_credentials' } }); expect(b.json()).toEqual(a.json());
  });
  it('makes the sixth attempt wait even with the right password', async () => {
    await setup(app);
    for (let i = 0; i < 5; i++) await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' });
    const res = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 30 } });
    expect(res.headers['retry-after']).toBe('30');
  });
  it('signs in and out', async () => {
    await setup(app);
    const login = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
    expect(login.statusCode).toBe(200);
    const out = await post(app, '/api/logout', undefined, cookieOf(login));
    expect(out.statusCode).toBe(204);
    const state = await app.inject({ method: 'GET', url: '/api/state', headers: { cookie: cookieOf(login) } });
    expect(state.json()).toMatchObject({ loggedIn: false, username: null });
  });
  it.each(['ub_session=%%%', 'ub_session=', 'ub_session=' + 'x'.repeat(5000), 'other=1'])
  ('treats the cookie %j as signed out', async (cookie) => {
    await setup(app);
    const state = await app.inject({ method: 'GET', url: '/api/state', headers: { cookie } });
    expect(state.statusCode).toBe(200); expect(state.json()).toMatchObject({ loggedIn: false });
    const guarded = await app.inject({ method: 'GET', url: '/api/anything', headers: { cookie } });
    expect(guarded.statusCode).toBe(401); expect(guarded.json()).toEqual({ error: { code: 'not_logged_in' } });
  });
  it('answers unknown paths with 401 without and 404 with a session', async () => {
    const done = await setup(app);
    const without = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(without.statusCode).toBe(401);
    const withSession = await app.inject({ method: 'GET', url: '/api/nope', headers: { cookie: cookieOf(done) } });
    expect(withSession.statusCode).toBe(404); expect(withSession.json()).toEqual({ error: { code: 'not_found' } });
  });
  it('marks the cookie secure only behind a trusted https proxy', async () => {
    const trusted = open({ trustProxy: true }).app;
    const a = await trusted.inject({ method: 'POST', url: '/api/setup/account',
      headers: { 'x-ub-request': '1', 'x-forwarded-proto': 'https' },
      payload: { username: 'chef', password: 'langes-passwort-1' } });
    expect(a.headers['set-cookie']).toContain('Secure');
    const untrusted = open({ trustProxy: false }).app;
    const b = await untrusted.inject({ method: 'POST', url: '/api/setup/account',
      headers: { 'x-ub-request': '1', 'x-forwarded-proto': 'https' },
      payload: { username: 'chef', password: 'langes-passwort-1' } });
    expect(b.headers['set-cookie']).not.toContain('Secure');
  });
  it('never logs a password', async () => {
    // makeApp captures every logged line in `lines`.
    await setup(app); await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' });
    expect(lines.join('\n')).not.toContain('falsches-passwort');
    expect(lines.join('\n')).not.toContain('langes-passwort-1');
  });
});

describe('state', () => {
  it('reports a finished setup to a visitor without a session', async () => {
    await setup(app);
    const res = await app.inject({ method: 'GET', url: '/api/state' });
    expect(res.json()).toEqual({
      setupDone: true, loggedIn: false, demo: false, username: null, version: '0.1.0',
      backupPasswordSet: false, emergencyKeyConfirmed: false, firstTargetAdded: false, connectAllowed: false, connectHint: false, assistantOpen: false,
      setupCodeNeeded: false,
    });
  });

  it('reports the demo mode', async () => {
    const demo = open({ demo: true });
    const res = await demo.app.inject({ method: 'GET', url: '/api/state' });
    expect(res.json()).toMatchObject({ demo: true });
  });

  it('sends the session cookie again with a fresh lifetime when the session is valid', async () => {
    const cookie = cookieOf(await setup(app));
    const res = await app.inject({ method: 'GET', url: '/api/state', headers: { cookie } });
    expect(res.json()).toMatchObject({ loggedIn: true });
    const c = res.headers['set-cookie'] as string;
    expect(c).toMatch(new RegExp(`^${cookie};`));
    expect(c).toContain('HttpOnly'); expect(c).toContain('SameSite=Lax');
    expect(c).toContain('Path=/'); expect(c).toContain('Max-Age=2592000');
    expect(c).not.toContain('Secure');
  });

  it('keeps the Secure mark when it sends the cookie again behind an https proxy', async () => {
    const x = open({ trustProxy: true });
    const cookie = cookieOf(await setup(x.app));
    const res = await x.app.inject({
      method: 'GET', url: '/api/state', headers: { cookie, 'x-forwarded-proto': 'https' },
    });
    expect(res.headers['set-cookie']).toContain('Secure');
  });

  it('state says connectAllowed only with a session on an empty installation, and connectHint after a connect until an entry is on', async () => {
    // The service of connecting, made with the stores of this app once they are there (Etappe 7, Design 3.1, P10).
    let real: ConnectService | null = null;
    const connect = {
      allowed: (session: boolean) => real!.allowed(session),
      hint: () => real!.hint(),
      closeHint: () => real!.closeHint(),
    } as unknown as ConnectService;
    const x = open({ connect });
    real = createConnectService({
      db: undefined as never, targets: x.targets, items: x.items, areas: undefined as never, settings: x.settings, secrets: x.secrets,
      runs: x.runs, targetSecrets: undefined as never, targetService: undefined as never, restic: undefined as never,
      googleClient: x.googleClients, notifySecrets: undefined as never, serverName: 'unraid',
    });
    const state = async (cookie?: string) =>
      (await x.app.inject({ method: 'GET', url: '/api/state', headers: cookie === undefined ? {} : { cookie } })).json() as StateResponse;
    const cookie = cookieOf(await setup(x.app));
    expect(await state()).toMatchObject({ connectAllowed: false, connectHint: false });
    expect(await state(cookie)).toMatchObject({ connectAllowed: true, connectHint: false });

    // An entry, a target or a backup password: no longer empty.
    const item = x.items.addFolder('/mnt/user/Fotos', []);
    expect(await state(cookie)).toMatchObject({ connectAllowed: false });
    x.items.remove(item.id);
    const target = x.targets.add({ name: 'Platte', kind: 'local', location: `${x.dataRoot}/ziel`, repoId: 'p'.repeat(64) });
    expect(await state(cookie)).toMatchObject({ connectAllowed: false });
    x.targets.remove(target.id);
    expect(await state(cookie)).toMatchObject({ connectAllowed: true });
    x.secrets.setBackupPassword('test-passwort-123');
    expect(await state(cookie)).toMatchObject({ connectAllowed: false });

    // After a connect (the setting it writes) the hint stands, only with a session, until an entry is switched on.
    x.settings.set(CONNECT_HINT_SETTING, '0');
    const off = x.items.addFolder('/mnt/user/Fotos', []);
    x.items.update(off.id, { enabled: false });
    expect(await state(cookie)).toMatchObject({ connectHint: true });
    expect(await state()).toMatchObject({ connectHint: false });
    x.items.update(off.id, { enabled: true });
    expect(await state(cookie)).toMatchObject({ connectHint: false });

    // After a connect without settings the state says so, with the same rules.
    x.items.update(off.id, { enabled: false });
    x.settings.set(CONNECT_HINT_SETTING, '2');
    expect(await state(cookie)).toMatchObject({ connectHint: 'without' });
    expect(await state()).toMatchObject({ connectHint: false });
    x.items.update(off.id, { enabled: true });
    expect(await state(cookie)).toMatchObject({ connectHint: false });
  });

  it('sends no cookie without a valid session and on other calls', async () => {
    const cookie = cookieOf(await setup(app));
    for (const headers of [{}, { cookie: 'ub_session=' + 'A'.repeat(43) }]) {
      const res = await app.inject({ method: 'GET', url: '/api/state', headers });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    const overview = await app.inject({ method: 'GET', url: '/api/overview', headers: { cookie } });
    expect(overview.statusCode).toBe(200);
    expect(overview.headers['set-cookie']).toBeUndefined();
  });
});

describe('setup', () => {
  it('names the user name as the invalid field', async () => {
    const res = await post(app, '/api/setup/account', { username: '   ', password: 'langes-passwort-1' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'username' } });
  });

  it.each(['{"username":', ''])('answers a body that does not parse (%j) with invalid_input', async (payload) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/account',
      headers: { 'x-ub-request': '1', 'content-type': 'application/json' },
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input' } });
    expect(t.accounts.get()).toBeNull();
  });

  it('asks for no code when the app has none', async () => {
    expect((await get(app, '/api/state')).json()).toMatchObject({ setupDone: false, setupCodeNeeded: false });
    const res = await post(app, '/api/setup/account', { username: 'chef', password: 'langes-passwort-1', code: 'falsch' });
    expect(res.statusCode).toBe(201);
    expect(lines).toEqual([]);
  });
});

describe('the one-time code', () => {
  beforeEach(() => { t = open({ setupCode: 'ABCD-EFGH' }); app = t.app; lines = t.lines; });
  const body = (code?: string) => ({ username: 'chef', password: 'langes-passwort-1', ...(code === undefined ? {} : { code }) });
  const fromAddress = (remoteAddress: string, code: string) =>
    app.inject({ method: 'POST', url: '/api/setup/account', remoteAddress, headers: { 'x-ub-request': '1' }, payload: body(code) });

  it('creates the account only with the code from the log', async () => {
    expect((await get(app, '/api/state')).json()).toMatchObject({ setupDone: false, setupCodeNeeded: true });
    for (const code of [undefined, '', 'ABCD-EFGX', 'ABCD-EFG']) {
      const res = await post(app, '/api/setup/account', body(code));
      expect(res.statusCode).toBe(403); expect(res.json()).toEqual({ error: { code: 'setup_code_wrong' } });
    }   // vier Fehlversuche: der fünfte Versuch ist noch frei (PER_IP), wie beim Anmelden
    expect(t.accounts.get()).toBeNull();
    const res = await post(app, '/api/setup/account', body('abcdefgh'));
    expect(res.statusCode).toBe(201); expect(res.body).not.toMatch(/ABCD/i);
    expect((await get(app, '/api/state')).json()).toMatchObject({ setupDone: true, setupCodeNeeded: false });
    expect((await post(app, '/api/setup/account', body('ABCD-EFGH'))).statusCode).toBe(409);
  });

  it('checks the code before the name and the password', async () => {
    const wrong = await post(app, '/api/setup/account', { username: '   ', password: 'kurz', code: 'ABCD-EFGX' });
    expect(wrong.statusCode).toBe(403);
    const right = await post(app, '/api/setup/account', { username: '   ', password: 'langes-passwort-1', code: 'ABCD-EFGH' });
    expect(right.statusCode).toBe(400);
    expect(right.json()).toEqual({ error: { code: 'invalid_input', field: 'username' } });
    expect(t.accounts.get()).toBeNull();
  });

  it('makes the sixth attempt wait, even with the right code', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await post(app, '/api/setup/account', body(`WRNG-000${i}`));
      expect(res.statusCode).toBe(403);
    }
    const res = await post(app, '/api/setup/account', body('ABCD-EFGH'));
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 30 } });
    expect(res.headers['retry-after']).toBe('30');
    expect(t.accounts.get()).toBeNull();
    expect(lines).toEqual(Array(5).fill('Falscher Code beim Anlegen des Kontos von 127.0.0.1'));
    expect(lines.join('\n')).not.toMatch(/ABCD|EFGH|WRNG/);
    // The same throttle as the login: it waits as well.
    const login = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
    expect(login.statusCode).toBe(429);
    expect(t.ipThrottle.check('ip:127.0.0.1')).toEqual({ allowed: false, retryAfterSeconds: 30 });
  });

  it('counts wrong codes from all addresses together', async () => {
    for (let i = 1; i <= 20; i++) expect((await fromAddress(`10.0.0.${i}`, 'ABCD-EFGX')).statusCode).toBe(403);
    const res = await fromAddress('10.0.1.1', 'ABCD-EFGH');
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 30 } });
    expect(t.accounts.get()).toBeNull();
  });

  it('starts counting afresh once the account is made', async () => {
    for (let i = 0; i < 4; i++) await post(app, '/api/setup/account', body('ABCD-EFGX'));
    expect((await post(app, '/api/setup/account', body('ABCD-EFGH'))).statusCode).toBe(201);
    // Without the fresh start the second wrong login would already wait.
    for (let i = 0; i < 5; i++) {
      expect((await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' })).statusCode).toBe(401);
    }
  });

  it('keeps the code out of the database', async () => {
    await post(app, '/api/setup/account', body('ABCD-EFG'));
    expect((await post(app, '/api/setup/account', body('ABCD-EFGH'))).statusCode).toBe(201);
    const db = new DatabaseSync(path.join(t.configDir, 'backup.db'), { readOnly: true });
    try {
      const tables = db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[];
      expect(tables.length).toBeGreaterThan(0);
      for (const { name } of tables) {
        for (const row of db.prepare(`select * from "${name}"`).all()) {
          const text = Object.values(row)
            .map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value)))
            .join('\n');
          expect(text, name).not.toContain('ABCDEFGH');
          expect(text, name).not.toContain('ABCD-EFGH');
        }
      }
    } finally {
      db.close();
    }
  });
});

describe('login', () => {
  it('sets the session cookie like the setup does', async () => {
    await setup(app);
    const res = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
    expect(res.json()).toEqual({ ok: true });
    const c = res.headers['set-cookie'] as string;
    expect(c).toMatch(/^ub_session=[A-Za-z0-9_-]{43};/);
    expect(c).toContain('HttpOnly'); expect(c).toContain('SameSite=Lax');
    expect(c).toContain('Path=/'); expect(c).toContain('Max-Age=2592000');
    expect(c).not.toContain('Secure');
  });

  it('matches the user name regardless of case and Unicode form and keeps it as typed', async () => {
    await post(app, '/api/setup/account', { username: 'Jörg', password: 'langes-passwort-1' });
    let last;
    for (const username of ['jörg', ' JÖRG ', 'Jörg']) {
      last = await post(app, '/api/login', { username, password: 'langes-passwort-1' });
      expect(last.statusCode, username).toBe(200);
    }
    const state = await app.inject({ method: 'GET', url: '/api/state', headers: { cookie: cookieOf(last!) } });
    expect(state.json()).toMatchObject({ loggedIn: true, username: 'Jörg' });
    const other = await post(app, '/api/login', { username: 'joerg', password: 'langes-passwort-1' });
    expect(other.statusCode).toBe(401);
  });

  it.each([
    ['no body', undefined],
    ['no fields', {}],
    ['no password', { username: 'chef' }],
    ['a number as name', { username: 7, password: 'langes-passwort-1' }],
    ['a password of 9 characters', { username: 'chef', password: '123456789' }],
    ['a password of 257 characters', { username: 'chef', password: 'x'.repeat(257) }],
  ])('answers a login with %s like a wrong password and counts it', async (_, body) => {
    await setup(app);
    for (let i = 0; i < 5; i++) {
      const res = await post(app, '/api/login', body);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: { code: 'bad_credentials' } });
    }
    const res = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
    expect(res.statusCode).toBe(429);
  });

  it.each(['{"username":"chef","password":', ''])(
    'answers a body that does not parse (%j) like a wrong password and counts it',
    async (payload) => {
      await setup(app);
      for (let i = 0; i < 5; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/login',
          headers: { 'x-ub-request': '1', 'content-type': 'application/json' },
          payload,
        });
        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual({ error: { code: 'bad_credentials' } });
      }
      const res = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
      expect(res.statusCode).toBe(429);
    },
  );

  it('does not count attempts refused during the wait', async () => {
    await setup(app);
    for (let i = 0; i < 5; i++) await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' });
    for (let i = 0; i < 3; i++) {
      const res = await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' });
      expect(res.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 30 } });
    }
  });

  it.each([
    ['the address', 6, 20],
    ['all addresses together', 5, 21],
  ])('waits for the longer wait when %s must wait longer', async (_, ipFailures, globalFailures) => {
    await setup(app);
    for (let i = 0; i < ipFailures; i++) t.ipThrottle.recordFailure('ip:127.0.0.1');
    for (let i = 0; i < globalFailures; i++) t.globalThrottle.recordFailure('all');
    const res = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 60 } });
    expect(res.headers['retry-after']).toBe('60');
  });

  it('keeps the wait to the address that failed', async () => {
    await setup(app);
    for (let i = 0; i < 5; i++) await loginFrom('10.0.0.1', 'falsches-passwort');
    expect((await loginFrom('10.0.0.1', 'langes-passwort-1')).statusCode).toBe(429);
    expect((await loginFrom('10.0.0.2', 'langes-passwort-1')).statusCode).toBe(200);
  });

  it('makes every address wait after twenty failures in total', async () => {
    await setup(app);
    // Too short to reach scrypt, so the loop stays fast; it counts like a wrong password.
    for (let i = 1; i <= 20; i++) expect((await loginFrom(`10.0.0.${i}`, 'kurz')).statusCode).toBe(401);
    const res = await loginFrom('10.0.1.1', 'langes-passwort-1');
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 30 } });
  });

  it('starts counting afresh after a successful login', async () => {
    await setup(app);
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 4; i++) await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' });
      const res = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
      expect(res.statusCode).toBe(200);
    }
  });

  it('lets only the free attempts through when they arrive at once', async () => {
    await setup(app);
    const all = await Promise.all(
      Array.from({ length: 10 }, () => post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' })),
    );
    const codes = all.map((r) => r.statusCode).sort();
    expect(codes).toEqual([401, 401, 401, 401, 401, 429, 429, 429, 429, 429]);
  });

  it('takes the address from x-forwarded-for only behind a trusted proxy', async () => {
    for (const [trustProxy, address] of [[true, '203.0.113.9'], [false, '127.0.0.1']] as const) {
      const x = open({ trustProxy });
      await setup(x.app);
      await x.app.inject({
        method: 'POST',
        url: '/api/login',
        headers: { 'x-ub-request': '1', 'x-forwarded-for': '203.0.113.9' },
        payload: { username: 'chef', password: 'falsches-passwort' },
      });
      expect(x.lines).toEqual([`Fehlgeschlagene Anmeldung von ${address}`]);
    }
  });

  it('behind a proxy takes the address the proxy appended, however the client forges the rest', async () => {
    const x = open({ trustProxy: true });
    await setup(x.app);
    const fromProxy = (forged: string, password: string) =>
      x.app.inject({
        method: 'POST',
        url: '/api/login',
        headers: { 'x-ub-request': '1', 'x-forwarded-for': `${forged}, 203.0.113.9` },
        payload: { username: 'chef', password },
      });
    for (let i = 1; i <= 5; i++) {
      expect((await fromProxy(`198.51.100.${i}`, 'falsches-passwort')).statusCode).toBe(401);
    }
    expect(x.lines).toEqual(Array(5).fill('Fehlgeschlagene Anmeldung von 203.0.113.9'));
    const sixth = await fromProxy('198.51.100.6', 'langes-passwort-1');
    expect(sixth.statusCode).toBe(429);
    expect(x.ipThrottle.check('ip:203.0.113.9')).toEqual({ allowed: false, retryAfterSeconds: 30 });
  });

  it('behind a proxy uses the connected address when the header holds no address', async () => {
    const x = open({ trustProxy: true });
    await setup(x.app);
    for (const forged of ['Unerwarteter Fehler: gefaelscht', 'unknown', '203.0.113.9 x']) {
      const res = await x.app.inject({
        method: 'POST',
        url: '/api/login',
        remoteAddress: '10.0.0.7',
        headers: { 'x-ub-request': '1', 'x-forwarded-for': forged },
        payload: { username: 'chef', password: 'falsches-passwort' },
      });
      expect(res.statusCode, forged).toBe(401);
    }
    expect(x.lines).toEqual(Array(3).fill('Fehlgeschlagene Anmeldung von 10.0.0.7'));
    for (let i = 0; i < 2; i++) x.ipThrottle.recordFailure('ip:10.0.0.7');
    expect(x.ipThrottle.check('ip:10.0.0.7')).toEqual({ allowed: false, retryAfterSeconds: 30 });
  });

  it('without a trusted proxy ignores an appended header as well', async () => {
    const x = open({ trustProxy: false });
    await setup(x.app);
    await x.app.inject({
      method: 'POST',
      url: '/api/login',
      remoteAddress: '10.0.0.7',
      headers: { 'x-ub-request': '1', 'x-forwarded-for': '198.51.100.1, 203.0.113.9' },
      payload: { username: 'chef', password: 'falsches-passwort' },
    });
    expect(x.lines).toEqual(['Fehlgeschlagene Anmeldung von 10.0.0.7']);
  });
});

describe('logout', () => {
  it('revokes the session and clears the cookie with the attributes it was set with', async () => {
    const done = await setup(app);
    const out = await post(app, '/api/logout', undefined, cookieOf(done));
    expect(out.statusCode).toBe(204);
    const c = out.headers['set-cookie'] as string;
    expect(c).toMatch(/^ub_session=;/);
    expect(c).toContain('Max-Age=0'); expect(c).toContain('Path=/');
    expect(c).toContain('HttpOnly'); expect(c).toContain('SameSite=Lax');
    const guarded = await app.inject({ method: 'GET', url: '/api/anything', headers: { cookie: cookieOf(done) } });
    expect(guarded.statusCode).toBe(401);
  });

  it('answers without a session', async () => {
    const res = await post(app, '/api/logout');
    expect(res.statusCode).toBe(204);
  });
});

describe('guards', () => {
  it.each([
    ['POST', '/api/setup/account'],
    ['POST', '/api/logout'],
    ['POST', '/api/nope'],
    ['PUT', '/api/state'],
    ['DELETE', '/api/state'],
    ['PATCH', '/api/nope'],
  ] as const)('refuses %s %s without the request header', async (method, url) => {
    const res = await app.inject({ method, url, payload: { username: 'chef', password: 'langes-passwort-1' } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: { code: 'missing_request_header' } });
    expect(t.accounts.get()).toBeNull();
  });

  it('accepts only the value 1 in the request header', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/account',
      headers: { 'x-ub-request': 'true' },
      payload: { username: 'chef', password: 'langes-passwort-1' },
    });
    expect(res.statusCode).toBe(403);
    expect(t.accounts.get()).toBeNull();
  });

  it('guards an api route however its path is spelled', async () => {
    app.get('/api/private', async () => ({ secret: 'geheim' }));
    const done = await setup(app);
    for (const url of ['/api/private', '/%61pi/private', '/api/%70rivate', '/api/private?x=1']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(401);
    }
    const spelled = await app.inject({
      method: 'POST',
      url: '/%61pi/setup/account',
      payload: { username: 'eve', password: 'anderes-passwort-1' },
    });
    expect(spelled.statusCode).toBe(403);
    const res = await app.inject({ method: 'GET', url: '/%61pi/private', headers: { cookie: cookieOf(done) } });
    expect(res.json()).toEqual({ secret: 'geheim' });
  });

  it('answers HEAD on a public read like GET', async () => {
    const res = await app.inject({ method: 'HEAD', url: '/api/health' });
    expect(res.statusCode).toBe(200);
  });

  it('answers unknown paths outside the api with not_found', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found' } });
  });
});

describe('errors and logging', () => {
  it('answers an unexpected failure with internal_error and logs only name and message', async () => {
    const broken = {
      get() {
        throw new Error('Platte voll');
      },
    } as unknown as AccountStore;
    const b = open({ accounts: broken });
    const cookie = 'ub_session=' + 'A'.repeat(43);
    const state = await b.app.inject({ method: 'GET', url: '/api/state', headers: { cookie } });
    const login = await post(b.app, '/api/login', { username: 'chef', password: 'langes-passwort-1' }, cookie);
    for (const res of [state, login]) {
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'internal_error' } });
    }
    expect(b.lines).toEqual(['Unerwarteter Fehler: Error: Platte voll', 'Unerwarteter Fehler: Error: Platte voll']);
  });

  it('logs a failed login with the address only', async () => {
    await setup(app);
    await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' });
    expect(lines).toEqual(['Fehlgeschlagene Anmeldung von 127.0.0.1']);
  });

  it('logs a failing password calculation by name, answers as for a wrong password and counts the attempt', async () => {
    await setup(app);
    failing.name = 'RangeError';
    try {
      const res = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: { code: 'bad_credentials' } });
    } finally { failing.name = null; }
    expect(lines).toEqual(['Passwortprüfung nicht möglich: RangeError', 'Fehlgeschlagene Anmeldung von 127.0.0.1']);
    for (let i = 0; i < 4; i++) t.ipThrottle.recordFailure('ip:127.0.0.1');
    expect(t.ipThrottle.check('ip:127.0.0.1').allowed).toBe(false);
  });

  it('never logs a password or a session token, whatever the request looks like', async () => {
    const done = await setup(app);
    const cookie = cookieOf(done);
    await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' }, cookie);
    for (const url of ['/api/login', '/api/setup/account']) {
      await app.inject({
        method: 'POST',
        url,
        headers: { 'x-ub-request': '1', 'content-type': 'application/json', cookie },
        payload: '{"username":"chef","password":"kaputtes-passwort-1"',
      });
    }
    await app.inject({ method: 'GET', url: '/api/nope', headers: { cookie } });
    await post(app, '/api/logout', undefined, cookie);
    const all = lines.join('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of ['langes-passwort-1', 'falsches-passwort', 'kaputtes-passwort-1', cookie.split('=')[1]!]) {
      expect(all).not.toContain(secret);
    }
  });
});
