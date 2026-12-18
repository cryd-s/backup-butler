import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LANGUAGE_SETTING } from '../language.ts';
import type { AppDeps } from './app.ts';
import { type TestApp, makeApp, post, rawRequest, setup } from './test-helpers.ts';

// GET /lang.js (Etappe 14, Design 4.1): one of three fixed lines, chosen by the stored language and by whether an
// account exists; never anything of the request.
const DE = 'document.documentElement.lang="de";document.documentElement.dataset.ubLang="de";';
const EN = 'document.documentElement.lang="en";document.documentElement.dataset.ubLang="en";';
const AUTO = 'document.documentElement.dataset.ubLang="auto";';

const opened: TestApp[] = [];
let tmp: string;
let webDir: string;

function open(overrides?: Partial<AppDeps>): TestApp {
  const t = makeApp({ hostName: 'homeserver', ...overrides });
  opened.push(t);
  return t;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-lang-'));
  webDir = path.join(tmp, 'dist');
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<html>APP</html>');
  // A file of the same name in the built page must not win over the route.
  fs.writeFileSync(path.join(webDir, 'lang.js'), 'alert("static");');
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map((x) => x.close()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('GET /lang.js', () => {
  it('tells the page to decide itself while there is no account and no stored language', async () => {
    const res = await open({ webDir }).app.inject({ method: 'GET', url: '/lang.js' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(AUTO);
  });

  it('tells German once an account exists without a stored language (an installation from before)', async () => {
    const t = open({ webDir });
    await setup(t.app);
    t.settings.delete(LANGUAGE_SETTING);
    const res = await t.app.inject({ method: 'GET', url: '/lang.js' });
    expect(res.body).toBe(DE);
  });

  it('tells the stored language, German or English, also before an account exists', async () => {
    const t = open({ webDir });
    t.settings.set(LANGUAGE_SETTING, 'en');
    expect((await t.app.inject({ method: 'GET', url: '/lang.js' })).body).toBe(EN);
    t.settings.set(LANGUAGE_SETTING, 'de');
    expect((await t.app.inject({ method: 'GET', url: '/lang.js' })).body).toBe(DE);
  });

  it('tells the language chosen with the account', async () => {
    const t = open({ webDir });
    await post(t.app, '/api/setup/account', { username: 'chef', password: 'langes-passwort-1', language: 'en' });
    expect((await t.app.inject({ method: 'GET', url: '/lang.js' })).body).toBe(EN);
  });

  it('is a script with the type the nosniff header needs, never cached, and carries the security headers', async () => {
    const res = await open({ webDir }).app.inject({ method: 'GET', url: '/lang.js' });
    expect(res.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
  });

  it('wins over a static file of the same name, and answers without the built page too', async () => {
    expect((await open({ webDir }).app.inject({ method: 'GET', url: '/lang.js' })).body).toBe(AUTO);
    expect((await open({ webDir: null }).app.inject({ method: 'GET', url: '/lang.js' })).body).toBe(AUTO);
  });

  it('answers the same body to a query string and to odd headers', async () => {
    const t = open({ webDir });
    t.settings.set(LANGUAGE_SETTING, 'en');
    const odd = await t.app.inject({
      method: 'GET', url: '/lang.js?lang=de&x=%3Cscript%3E',
      headers: { 'accept-language': 'de-DE,de;q=0.9', cookie: 'ub_session=abc; lang=de', 'user-agent': '"><b>', referer: 'http://evil.example/' },
    });
    expect(odd.statusCode).toBe(200);
    expect(odd.body).toBe(EN);
    expect(odd.headers['content-type']).toBe('text/javascript; charset=utf-8');
  });

  it('needs no session, and no request header', async () => {
    const t = open({ webDir });
    await setup(t.app);
    const res = await t.app.inject({ method: 'GET', url: '/lang.js' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(DE);
  });

  it('is refused for a host that is not allowed, with the 421 of every other answer', async () => {
    const t = open({ webDir });
    const res = await t.app.inject({ method: 'GET', url: '/lang.js', headers: { host: 'evil.example' } });
    expect(res.statusCode).toBe(421);
    expect(res.body).not.toContain('ubLang');
    const raw = await rawRequest(t.app, 'GET', '/lang.js', { host: 'evil.example' });
    expect(raw.status).toBe(421);
    expect(raw.headers['x-content-type-options']).toBe('nosniff');
  });
});
