import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccountStore } from '../store/account.ts';
import type { AppDeps } from './app.ts';
import { type TestApp, cookieOf, makeApp as makeTestApp, rawRequest, setup } from './test-helpers.ts';

const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";
const REFUSED_TEXT =
  'Diese Adresse ist nicht freigegeben. Öffne die App über die IP-Adresse deines Servers oder trage den Namen in der Variable ALLOWED_HOSTS ein.\n' +
  'This address is not allowed. Open the app at the IP address of your server, or enter the name in the variable ALLOWED_HOSTS.';
const REFUSED_JSON = JSON.stringify({ error: { code: 'host_not_allowed' } });

const opened: TestApp[] = [];

function open(overrides?: Partial<AppDeps>): TestApp {
  const t = makeTestApp(overrides);
  opened.push(t);
  return t;
}

let tmp: string;
let webDir: string;
let t: TestApp;
let app: FastifyInstance;
let accounts: AccountStore;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-host-'));
  webDir = path.join(tmp, 'dist');
  fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<html>APP</html>');
  fs.writeFileSync(path.join(webDir, 'assets', 'app-abc.js'), 'console.log("app");');
  t = open({ hostName: 'homeserver' });
  app = t.app;
  accounts = t.accounts;
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map((x) => x.close()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The app with the built page, under the server name of the brief. */
function withPage(): FastifyInstance {
  return open({ hostName: 'homeserver', webDir }).app;
}

/** The line the app logs for a refused value. */
function logLine(value: string): string {
  return `Anfrage für "${value}" abgelehnt: Der Name ist nicht freigegeben. Gehört er zu deinem Server, trage ihn ohne Port in ALLOWED_HOSTS ein.`;
}

describe('allowed host names', () => {
  it('answers a foreign host on an api path with 421 as JSON', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/state', headers: { host: 'evil.example' } });
    expect(res.statusCode).toBe(421); expect(res.json()).toEqual({ error: { code: 'host_not_allowed' } });
  });

  it('answers a foreign host on a page with 421 and the German line, then the English one', async () => {
    const res = await withPage().inject({ method: 'GET', url: '/', headers: { host: 'evil.example' } });
    expect(res.statusCode).toBe(421);
    expect(res.body).toBe(REFUSED_TEXT);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
  });

  it('does not create the account for a foreign host', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/setup/account',
      headers: { host: 'evil.example', 'x-ub-request': '1' }, payload: { username: 'eve', password: 'langes-passwort-1' } });
    expect(res.statusCode).toBe(421); expect(accounts.get()).toBeNull();
  });

  it('accepts the address of the server', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/state', headers: { host: '192.168.1.10:8484' } });
    expect(res.statusCode).toBe(200);
  });

  it('accepts the server name, its .local form and the names from ALLOWED_HOSTS', async () => {
    const named = open({ hostName: 'homeserver', allowedHosts: ['backup.example.org'], webDir }).app;
    for (const host of ['Homeserver:8484', 'homeserver.local', 'backup.example.org', '[::1]:8484', 'localhost']) {
      expect((await named.inject({ method: 'GET', url: '/api/state', headers: { host } })).statusCode, host).toBe(200);
      const page = await named.inject({ method: 'GET', url: '/protokoll', headers: { host } });
      expect(page.statusCode, host).toBe(200); expect(page.body, host).toContain('APP');
    }
  });

  it('sets the security headers on both refusals and forbids storing them', async () => {
    const answers = [
      await app.inject({ method: 'GET', url: '/api/state', headers: { host: 'evil.example' } }),
      await withPage().inject({ method: 'GET', url: '/', headers: { host: 'evil.example' } }),
    ];
    for (const res of answers) {
      expect(res.statusCode).toBe(421);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['content-security-policy']).toBe(CSP);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('serves no file, no page and no route to a foreign host, however the path is spelled', async () => {
    const page = withPage();
    const textPaths = ['/', '/index.html', '/protokoll', '/protokoll?seite=2', '/assets/app-abc.js', '/assets/missing.js',
      '/favicon.ico', '/nope', '/%2561pi/state', '/..%2f..%2fpackage.json'];
    const apiPaths = ['/api/state', '/api/health', '/api/overview', '/api/nope', '/api', '/%61pi/state', '/API/state',
      '//api/state', '/api%2fstate', '/api/..%2fprotokoll', '/api/setup/account'];
    for (const target of [app, page]) {
      for (const url of textPaths) {
        for (const method of ['GET', 'HEAD', 'POST'] as const) {
          const res = await target.inject({ method, url, headers: { host: 'evil.example' } });
          expect.soft(res.statusCode, `${method} ${url}`).toBe(421);
          expect.soft(res.headers['content-type'], `${method} ${url}`).toBe('text/plain; charset=utf-8');
          expect.soft(res.body, `${method} ${url}`).toBe(method === 'HEAD' ? '' : REFUSED_TEXT);
        }
      }
      for (const url of apiPaths) {
        for (const method of ['GET', 'HEAD', 'POST'] as const) {
          const res = await target.inject({ method, url, headers: { host: 'evil.example' } });
          expect.soft(res.statusCode, `${method} ${url}`).toBe(421);
          expect.soft(res.headers['content-type'], `${method} ${url}`).toContain('application/json');
          expect.soft(res.body, `${method} ${url}`).toBe(method === 'HEAD' ? '' : REFUSED_JSON);
        }
      }
    }
  });

  it('checks the host before the session, the request header and the body', async () => {
    const cookie = cookieOf(await setup(app));
    const overview = await app.inject({ method: 'GET', url: '/api/overview', headers: { host: 'evil.example', cookie } });
    expect(overview.statusCode).toBe(421); expect(overview.body).toBe(REFUSED_JSON);
    const noHeader = await app.inject({ method: 'POST', url: '/api/login', headers: { host: 'evil.example' },
      payload: { username: 'chef', password: 'langes-passwort-1' } });
    expect(noHeader.statusCode).toBe(421); expect(noHeader.headers['set-cookie']).toBeUndefined();
    const broken = await app.inject({ method: 'POST', url: '/api/setup/account',
      headers: { host: 'evil.example', 'x-ub-request': '1', 'content-type': 'application/json' }, payload: '{"username":' });
    expect(broken.statusCode).toBe(421); expect(broken.body).toBe(REFUSED_JSON);
    const logout = await app.inject({ method: 'POST', url: '/api/logout', headers: { host: 'evil.example', 'x-ub-request': '1', cookie } });
    expect(logout.statusCode).toBe(421);
    // The session is still valid: the refused logout never reached its handler.
    const state = await app.inject({ method: 'GET', url: '/api/state', headers: { cookie } });
    expect(state.json()).toMatchObject({ loggedIn: true });
  });

  it('answers the health check only for a known host', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/health', headers: { host: 'evil.example' } })).statusCode).toBe(421);
    const res = await app.inject({ method: 'GET', url: '/api/health', headers: { host: '127.0.0.1:8484' } });
    expect(res.statusCode).toBe(200); expect(res.json()).toEqual({ ok: true, version: '0.1.0' });
  });

  it('refuses a foreign host over a real connection and accepts the address', async () => {
    const refused = await rawRequest(app, 'GET', '/api/state', { host: 'evil.example:8484' });
    expect(refused.status).toBe(421); expect(refused.body).toBe(REFUSED_JSON);
    const page = await rawRequest(withPage(), 'GET', '/', { host: 'evil.example' });
    expect(page.status).toBe(421); expect(page.body).toBe(REFUSED_TEXT);
    expect(page.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect((await rawRequest(app, 'GET', '/api/state', { host: '192.168.1.10:8484' })).status).toBe(200);
  });

  it('checks the forwarded host and the Host header behind a trusted proxy', async () => {
    const proxied = open({ hostName: 'homeserver', allowedHosts: ['backup.example.org'], trustProxy: true }).app;
    const ask = (headers: Record<string, string>) => proxied.inject({ method: 'GET', url: '/api/state', headers });
    // Allowed Host, foreign forwarded host.
    expect((await ask({ host: '192.168.1.10:8484', 'x-forwarded-host': 'evil.example' })).statusCode).toBe(421);
    // Foreign Host, allowed forwarded host: a page that reaches the port itself.
    expect((await ask({ host: 'evil.example:8484', 'x-forwarded-host': '192.168.1.10:8484' })).statusCode).toBe(421);
    expect((await ask({ host: 'evil.example', 'x-forwarded-host': 'backup.example.org' })).statusCode).toBe(421);
    // Both allowed, and the reverse proxy that passes the public name in both.
    expect((await ask({ host: '192.168.1.10:8484', 'x-forwarded-host': 'backup.example.org' })).statusCode).toBe(200);
    expect((await ask({ host: 'backup.example.org', 'x-forwarded-host': 'backup.example.org' })).statusCode).toBe(200);
    // The proxy's own entry is the last one.
    expect((await ask({ host: '192.168.1.10', 'x-forwarded-host': 'evil.example, backup.example.org' })).statusCode).toBe(200);
    expect((await ask({ host: '192.168.1.10', 'x-forwarded-host': 'backup.example.org, evil.example' })).statusCode).toBe(421);
    expect((await ask({ host: 'evil.example' })).statusCode).toBe(421);
  });

  it('cannot be talked past by a forwarded address behind a trusted proxy', async () => {
    const proxied = open({ hostName: 'homeserver', trustProxy: true });
    const forged = { host: 'evil.example:8484', 'x-forwarded-host': '192.168.1.10:8484' };
    const state = await rawRequest(proxied.app, 'GET', '/api/state', forged);
    expect(state.status).toBe(421); expect(state.body).toBe(REFUSED_JSON);
    const created = await proxied.app.inject({ method: 'POST', url: '/api/setup/account',
      headers: { ...forged, 'x-ub-request': '1' }, payload: { username: 'eve', password: 'langes-passwort-1' } });
    expect(created.statusCode).toBe(421); expect(proxied.accounts.get()).toBeNull();
    // The refused value is the Host header.
    expect(proxied.lines).toEqual([logLine('evil.example:8484'), logLine('evil.example:8484')]);
  });

  it('ignores a forwarded host without a trusted proxy', async () => {
    const direct = open({ hostName: 'homeserver', trustProxy: false }).app;
    const ask = (headers: Record<string, string>) => direct.inject({ method: 'GET', url: '/api/state', headers });
    expect((await ask({ host: 'evil.example', 'x-forwarded-host': '192.168.1.10' })).statusCode).toBe(421);
    expect((await ask({ host: '192.168.1.10', 'x-forwarded-host': 'evil.example' })).statusCode).toBe(200);
  });

  it('logs the refused name in one line and nothing else of the request', async () => {
    const cookie = 'ub_session=' + 'A'.repeat(43);
    await app.inject({ method: 'POST', url: '/api/login?geheim=1',
      headers: { host: 'evil.example:8484', cookie, 'x-ub-request': '1' }, payload: { username: 'chef', password: 'langes-passwort-1' } });
    expect(t.lines).toEqual([
      'Anfrage für "evil.example:8484" abgelehnt: Der Name ist nicht freigegeben. Gehört er zu deinem Server, trage ihn ohne Port in ALLOWED_HOSTS ein.',
    ]);
    expect(logLine('evil.example:8484')).toBe(t.lines[0]);
  });

  it('logs at most 100 characters of the refused name and no control characters', async () => {
    await app.inject({ method: 'GET', url: '/api/state', headers: { host: 'x'.repeat(300) } });
    await app.inject({ method: 'GET', url: '/api/state', headers: { host: 'evil\u0007.exa\u001b[31mmple\r\nNeue Zeile\u007f\u009b\u2028' } });
    expect(t.lines).toHaveLength(2);
    expect(t.lines[0]).toContain(`"${'x'.repeat(100)}"`);
    expect(t.lines[1]).toContain('"evil.exa[31mmpleNeue Zeile"');
    for (const line of t.lines) expect(line).not.toMatch(/[\p{Cc}\u2028\u2029]/u);
  });

  it('logs nothing for a known host', async () => {
    await setup(app);
    await app.inject({ method: 'GET', url: '/api/state', headers: { host: '192.168.1.10:8484' } });
    expect(t.lines).toEqual([]);
  });
});

describe('origin of changing requests', () => {
  const eve = { username: 'eve', password: 'langes-passwort-1' };

  /** The account setup from an allowed Host, with the given Origin or none. */
  function setupFrom(target: TestApp, origin: string | undefined): Promise<LightMyRequestResponse> {
    const headers: Record<string, string> = { host: '192.168.1.10:8484', 'x-ub-request': '1' };
    if (origin !== undefined) headers['origin'] = origin;
    return target.app.inject({ method: 'POST', url: '/api/setup/account', headers, payload: eve });
  }

  it.each([false, true])('refuses a foreign, null, empty or broken origin (trustProxy %s)', async (trustProxy) => {
    for (const origin of ['http://evil.example:8484', 'null', 'http://192.168.1.10.evil.example', 'garbage', '']) {
      const x = open({ hostName: 'homeserver', trustProxy });
      const res = await setupFrom(x, origin);
      expect.soft(res.statusCode, origin).toBe(421);
      expect.soft(res.body, origin).toBe(REFUSED_JSON);
      expect.soft(res.headers['cache-control'], origin).toBe('no-store');
      expect.soft(res.headers['content-security-policy'], origin).toBe(CSP);
      expect.soft(x.accounts.get(), origin).toBeNull();
      expect.soft(x.lines, origin).toEqual([logLine(origin)]);
    }
  });

  it.each([false, true])('lets an allowed origin through (trustProxy %s)', async (trustProxy) => {
    for (const origin of ['http://192.168.1.10:8484', 'https://backup.example.org', 'http://localhost:5173', 'http://[::1]:8484']) {
      const x = open({ hostName: 'homeserver', allowedHosts: ['backup.example.org'], trustProxy });
      expect.soft((await setupFrom(x, origin)).statusCode, origin).toBe(201);
      expect.soft(x.accounts.get()?.username, origin).toBe('eve');
      expect.soft(x.lines, origin).toEqual([]);
    }
  });

  it('lets a changing request without an origin through', async () => {
    expect((await setupFrom(t, undefined)).statusCode).toBe(201);
    expect(accounts.get()?.username).toBe('eve');
  });

  it('does not check the origin of GET and HEAD', async () => {
    for (const method of ['GET', 'HEAD'] as const) {
      const res = await app.inject({ method, url: '/api/state', headers: { host: '192.168.1.10:8484', origin: 'http://evil.example' } });
      expect(res.statusCode, method).toBe(200);
    }
    const page = await withPage().inject({ method: 'GET', url: '/', headers: { origin: 'http://evil.example' } });
    expect(page.statusCode).toBe(200); expect(page.body).toContain('APP');
    expect(t.lines).toEqual([]);
  });

  it('checks the origin of every other method, on api paths and pages', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const) {
      const res = await app.inject({ method, url: '/api/state', headers: { origin: 'http://evil.example' } });
      expect.soft(res.statusCode, method).toBe(421);
      expect.soft(res.body, method).toBe(REFUSED_JSON);
    }
    const page = await withPage().inject({ method: 'POST', url: '/protokoll', headers: { origin: 'http://evil.example' } });
    expect(page.statusCode).toBe(421); expect(page.body).toBe(REFUSED_TEXT);
    expect(page.headers['content-type']).toBe('text/plain; charset=utf-8');
  });

  it('refuses a foreign origin over a real connection, and two origins even if both are allowed', async () => {
    const logout = (origin: string) =>
      rawRequest(app, 'POST', '/api/logout', { 'x-ub-request': '1', 'content-length': '0', origin });
    expect((await logout('http://127.0.0.1:8499')).status).toBe(204);
    const foreign = await logout('http://evil.example');
    expect(foreign.status).toBe(421); expect(foreign.body).toBe(REFUSED_JSON);
    // rawRequest takes one value per name; the line break adds a second Origin line.
    const twice = await logout('http://127.0.0.1:8499\r\norigin: http://127.0.0.1:8499');
    expect(twice.status).toBe(421); expect(twice.body).toBe(REFUSED_JSON);
    expect(t.lines).toEqual([logLine('http://evil.example'), logLine('http://127.0.0.1:8499, http://127.0.0.1:8499')]);
  });

  it('checks the origin before the session, the request header and the body', async () => {
    const cookie = cookieOf(await setup(app));
    const origin = 'http://evil.example';
    const noHeader = await app.inject({ method: 'POST', url: '/api/login', headers: { origin },
      payload: { username: 'chef', password: 'langes-passwort-1' } });
    expect(noHeader.statusCode).toBe(421); expect(noHeader.headers['set-cookie']).toBeUndefined();
    const broken = await app.inject({ method: 'POST', url: '/api/setup/account',
      headers: { origin, 'x-ub-request': '1', 'content-type': 'application/json' }, payload: '{"username":' });
    expect(broken.statusCode).toBe(421); expect(broken.body).toBe(REFUSED_JSON);
    const logout = await app.inject({ method: 'POST', url: '/api/logout', headers: { origin, 'x-ub-request': '1', cookie } });
    expect(logout.statusCode).toBe(421);
    // The refused logout never reached its handler: the session still holds.
    const state = await app.inject({ method: 'GET', url: '/api/state', headers: { cookie } });
    expect(state.json()).toMatchObject({ loggedIn: true });
  });
});
