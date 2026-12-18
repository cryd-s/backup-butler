import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccountStore } from '../store/account.ts';
import type { AppDeps } from './app.ts';
import { type TestApp, cookieOf, makeApp as makeTestApp, rawRequest, setup } from './test-helpers.ts';

const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";

const opened: TestApp[] = [];

function open(overrides?: Partial<AppDeps>): TestApp {
  const t = makeTestApp(overrides);
  opened.push(t);
  return t;
}

/** The brief's `makeApp(...)`: the app alone, closed after the test. */
function makeApp(overrides?: Partial<AppDeps>): FastifyInstance {
  return open(overrides).app;
}

let tmp: string;
let webDir: string;
let t: TestApp;
let app: FastifyInstance;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-web-'));
  // Right where a path that leaves the web folder would land.
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"workspaces":["geheim"]}');
  webDir = path.join(tmp, 'web', 'dist');
  fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<html>APP</html>');
  fs.writeFileSync(path.join(webDir, 'assets', 'app-abc.js'), 'console.log("app");');
  fs.writeFileSync(path.join(webDir, '.env'), 'GEHEIM=dotfile');
  fs.mkdirSync(path.join(webDir, '.git'));
  fs.writeFileSync(path.join(webDir, '.git', 'config'), 'GEHEIM=dotfolder');
  t = open({ webDir });
  app = t.app;
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map((x) => x.close()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('web ui', () => {
  it('serves the page at the root', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200); expect(res.body).toContain('APP');
    expect(res.headers['cache-control']).toBe('no-cache');
  });
  it.each(['/protokoll', '/wiederherstellen', '/einstellungen', '/irgendwas/tief'])('serves the page for %s', async (url) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200); expect(res.body).toContain('APP');
  });
  it('caches assets for a long time', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets/app-abc.js' });
    expect(res.statusCode).toBe(200); expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });
  it.each(['/assets/missing.js', '/favicon.ico', '/x.map'])('answers the missing file %s with 404', async (url) => {
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
  });
  it('never answers an api path with the page', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(401); expect(res.headers['content-type']).toContain('application/json');
  });
  it('does not leave the folder', async () => {
    const res = await app.inject({ method: 'GET', url: '/..%2f..%2fpackage.json' });
    expect(res.body).not.toContain('"workspaces"');
  });
  it('sets the security headers everywhere', async () => {
    for (const url of ['/', '/api/health', '/assets/app-abc.js']) {
      const h = (await app.inject({ method: 'GET', url })).headers;
      expect(h['x-content-type-options']).toBe('nosniff'); expect(h['x-frame-options']).toBe('DENY');
      expect(h['referrer-policy']).toBe('no-referrer');
      expect(h['content-security-policy']).toBe("default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    }
  });
  it('serves only the api without a web folder', async () => {
    const bare = makeApp({ webDir: null });
    expect((await bare.inject({ method: 'GET', url: '/' })).statusCode).toBe(404);
  });

  it('serves the page for a deep path as html that is checked again on every load', async () => {
    const res = await app.inject({ method: 'GET', url: '/protokoll' });
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('serves the page for a deep path with a query', async () => {
    const res = await app.inject({ method: 'GET', url: '/protokoll?seite=2' });
    expect(res.statusCode).toBe(200); expect(res.body).toContain('APP');
  });

  it.each(['/assets', '/assets/', '/assets/tief/weg'])('answers %s with 404, never with the page', async (url) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(404); expect(res.body).not.toContain('APP');
  });

  it.each(['POST', 'PUT', 'DELETE'] as const)('answers %s on a page path with 404, never with the page', async (method) => {
    const res = await app.inject({ method, url: '/protokoll' });
    expect(res.statusCode).toBe(404); expect(res.body).not.toContain('APP');
  });

  it.each([
    ['/', 'no-cache'],
    ['/protokoll', 'no-cache'],
    ['/assets/app-abc.js', 'public, max-age=31536000, immutable'],
  ])('answers HEAD %s like GET without a body', async (url, cacheControl) => {
    const get = await app.inject({ method: 'GET', url });
    const head = await app.inject({ method: 'HEAD', url });
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe('');
    expect(head.headers['content-type']).toBe(get.headers['content-type']);
    expect(head.headers['content-length']).toBe(get.headers['content-length']);
    expect(head.headers['cache-control']).toBe(cacheControl);
    expect(head.headers['content-security-policy']).toBe(CSP);
  });

  it('answers HEAD on a missing file with 404', async () => {
    const res = await app.inject({ method: 'HEAD', url: '/assets/missing.js' });
    expect(res.statusCode).toBe(404); expect(res.body).toBe('');
  });

  it.each(['/.env', '/%2eenv', '/%2Eenv', '/assets/../.env'])('never serves the dotfile %s', async (url) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('GEHEIM');
  });

  // Without a file extension the rule gives the page, but never the file.
  it.each(['/.git/config', '/.git/', '/%2egit/config'])('never serves the file in the hidden folder %s', async (url) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.body).not.toContain('GEHEIM');
  });

  // An encoded slash stays part of the file name (no such file: 404); an
  // encoded backslash or a dot segment is refused by the file handling (403).
  it.each([
    ['/..%2f..%2fpackage.json', 404],
    ['/assets/..%2f..%2f..%2fpackage.json', 404],
    ['/assets%2f..%2f..%2f..%2fpackage.json', 404],
    ['/%2e%2e%2f%2e%2e%2fpackage.json', 404],
    ['/assets/..%5c..%5c..%5cpackage.json', 403],
    ['/assets/..%5C..%5C..%5Cpackage.json', 403],
    ['/..%5c..%5cpackage.json', 403],
  ])('does not leave the folder through %s', async (url, status) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(status);
    expect(res.body).not.toContain('"workspaces"');
    expect(res.body).not.toContain('APP');
  });

  it.each([
    '/assets/..\\..\\..\\package.json',
    '/..\\..\\package.json',
    '/assets\\..\\..\\..\\package.json',
    '/assets/../../../package.json',
    '/../../package.json',
  ])('does not leave the folder through the raw path %s', async (target) => {
    const res = await rawRequest(app, 'GET', target);
    expect(res.status).toBe(403);
    expect(res.body).not.toContain('"workspaces"');
    expect(res.body).not.toContain('APP');
  });

  it('keeps the status of a refused range request', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets/app-abc.js', headers: { range: 'bytes=5000-6000' } });
    expect(res.statusCode).toBe(416);
  });

  it('answers a range request with the part', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets/app-abc.js', headers: { range: 'bytes=0-6' } });
    expect(res.statusCode).toBe(206); expect(res.body).toBe('console');
  });

  it('still answers a body that does not parse on an api path with invalid_input', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/account',
      headers: { 'x-ub-request': '1', 'content-type': 'application/json' },
      payload: '{"username":',
    });
    expect(res.statusCode).toBe(400); expect(res.json()).toEqual({ error: { code: 'invalid_input' } });
  });

  it('sets the security headers on errors and on addresses the router refuses', async () => {
    const requests = [
      ['GET', '/assets/missing.js', {}, 404],
      ['GET', '/api/overview', {}, 401],
      ['POST', '/api/login', {}, 403],
      ['GET', '/assets/..%5c..%5cpackage.json', {}, 403],
      ['GET', '/assets/app-abc.js', { range: 'bytes=5000-6000' }, 416],
      ['POST', '/protokoll', {}, 404],
      ['GET', '/%zz', {}, 400],
      ['GET', '/api/%zz', {}, 400],
    ] as const;
    for (const [method, url, headers, status] of requests) {
      const res = await app.inject({ method, url, headers });
      expect(res.statusCode, `${method} ${url}`).toBe(status);
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
      expect(res.headers['x-frame-options'], url).toBe('DENY');
      expect(res.headers['referrer-policy'], url).toBe('no-referrer');
      expect(res.headers['content-security-policy'], url).toBe(CSP);
    }
  });

  it('forbids storing every api answer and keeps the rules for the page and the assets', async () => {
    const cookie = cookieOf(await setup(app));
    const requests = [
      ['GET', '/api/health', {}, 200],
      ['HEAD', '/api/health', {}, 200],
      ['GET', '/api/state', {}, 200],
      ['GET', '/api/state', { cookie }, 200],
      ['GET', '/api/overview', { cookie }, 200],
      ['GET', '/%61pi/overview', { cookie }, 200],
      ['GET', '/api/overview', {}, 401],
      ['POST', '/api/login', {}, 403],
      ['GET', '/api/nope', { cookie }, 404],
      ['GET', '/api/%zz', {}, 400],
      ['POST', '/api/logout', { 'x-ub-request': '1', cookie }, 204],
    ] as const;
    for (const [method, url, headers, status] of requests) {
      const res = await app.inject({ method, url, headers });
      expect(res.statusCode, `${method} ${url}`).toBe(status);
      expect(res.headers['cache-control'], `${method} ${url}`).toBe('no-store');
    }
    const login = (password: string) =>
      app.inject({ method: 'POST', url: '/api/login', headers: { 'x-ub-request': '1' }, payload: { username: 'chef', password } });
    for (let i = 0; i < 5; i++) expect((await login('falsches-passwort')).headers['cache-control']).toBe('no-store');
    const waiting = await login('langes-passwort-1');
    expect(waiting.statusCode).toBe(429); expect(waiting.headers['cache-control']).toBe('no-store');
    const broken = open({ webDir, accounts: { get() { throw new Error('Platte voll'); } } as unknown as AccountStore });
    const failed = await broken.app.inject({ method: 'GET', url: '/api/state' });
    expect(failed.statusCode).toBe(500); expect(failed.headers['cache-control']).toBe('no-store');
    expect((await app.inject({ method: 'GET', url: '/' })).headers['cache-control']).toBe('no-cache');
    expect((await app.inject({ method: 'GET', url: '/protokoll' })).headers['cache-control']).toBe('no-cache');
    expect((await app.inject({ method: 'GET', url: '/assets/app-abc.js' })).headers['cache-control'])
      .toBe('public, max-age=31536000, immutable');
  });

  it('answers an address the router refuses with invalid_input', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/%zz' });
    expect(res.statusCode).toBe(400); expect(res.json()).toEqual({ error: { code: 'invalid_input' } });
  });

  it('serves the page when the web folder is given as a relative path', async () => {
    const cwd = process.cwd();
    let relative: FastifyInstance;
    process.chdir(tmp);
    try {
      relative = open({ webDir: path.join('web', 'dist') }).app;
    } finally {
      process.chdir(cwd);
    }
    const res = await relative.inject({ method: 'GET', url: '/protokoll' });
    expect(res.statusCode).toBe(200); expect(res.body).toContain('APP');
  });
});

describe('api paths beside the web ui', () => {
  // Spellings that inject() sends as written.
  const spellings = [
    '/api/nope',
    '/api/nope?x=1',
    '/api',
    '/%61pi/nope',
    '/%61%70%69/nope',
    '/ap%69/nope',
    '/api%2fnope',
    '/api%2Fnope',
    '/api%5cnope',
    '/API/nope',
    '/Api/nope',
    '//api/nope',
    '/api/nope.js',
    // An encoded slash after ".." must not erase the /api prefix.
    '/api/..%2fprotokoll',
    '/api/..%2Fprotokoll',
    '/api/%2e%2e%2fprotokoll',
    '/api/..%2f',
    '/API/..%2fx',
    '/%61pi/..%2fx',
    '/api/x/..%2f..%2fprotokoll',
    '/api%2f..%2fprotokoll',
    '/api/..%5cprotokoll',
    '/api%5c..%5cprotokoll',
    '/api/..%252fprotokoll',
  ];
  // Spellings that need a real socket: inject() would rewrite them.
  const rawSpellings = [
    'http://127.0.0.1/api/nope',
    'HTTP://127.0.0.1/%61pi/nope',
    'https://irgendwo.example/api/nope?x=1',
    '/./api/nope',
    '/x/../api/nope',
    '/%2e/api/nope',
    '/api\\nope',
    '/api/../protokoll',
    '/api/x/../../protokoll',
    '/API/../x',
    '/api/..',
    '/api\\..\\protokoll',
    'http://127.0.0.1/api/..%2fprotokoll',
    'http://127.0.0.1/api/../protokoll',
  ];

  interface Answer {
    method: string;
    status: number;
    contentType: string | undefined;
    body: string;
  }

  /** Soft, so that one run names every spelling that fails. */
  function expectApiAnswer(res: Answer, status: number, code: string, label: string) {
    expect.soft(res.status, label).toBe(status);
    if (res.method === 'HEAD') {
      expect.soft(res.body, label).toBe('');
      return;
    }
    expect.soft(res.contentType, label).toContain('application/json');
    expect.soft(res.body, label).toBe(JSON.stringify({ error: { code } }));
  }

  async function injected(target: FastifyInstance, method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE', url: string, cookie?: string): Promise<Answer> {
    const headers = cookie === undefined ? {} : { cookie };
    const payload = method === 'POST' || method === 'PUT' ? { username: 'chef', password: 'langes-passwort-1' } : undefined;
    const res = await target.inject({ method, url, headers, payload });
    return { method, status: res.statusCode, contentType: res.headers['content-type'], body: res.body };
  }

  async function raw(target: FastifyInstance, method: string, url: string, headers?: Record<string, string>): Promise<Answer> {
    const res = await rawRequest(target, method, url, headers);
    return { method, status: res.status, contentType: res.headers['content-type'], body: res.body };
  }

  it('answers every spelling without a session with not_logged_in, never with the page', async () => {
    for (const url of spellings) {
      for (const method of ['GET', 'HEAD'] as const) {
        expectApiAnswer(await injected(app, method, url), 401, 'not_logged_in', `${method} ${url}`);
      }
    }
    for (const target of rawSpellings) {
      for (const method of ['GET', 'HEAD']) {
        expectApiAnswer(await raw(app, method, target), 401, 'not_logged_in', `raw ${method} ${target}`);
      }
    }
  });

  it('answers every spelling with a session with not_found, never with the page', async () => {
    const cookie = cookieOf(await setup(app));
    for (const url of spellings) {
      expectApiAnswer(await injected(app, 'GET', url, cookie), 404, 'not_found', url);
    }
    for (const target of rawSpellings) {
      expectApiAnswer(await raw(app, 'GET', target, { cookie }), 404, 'not_found', `raw ${target}`);
    }
  });

  it('still serves an api route under its own spellings', async () => {
    const cookie = cookieOf(await setup(app));
    for (const url of ['/api/overview', '/%61pi/overview', '/api/%6fverview']) {
      const res = await app.inject({ method: 'GET', url, headers: { cookie } });
      expect(res.statusCode, url).toBe(200);
      expect(res.json(), url).toHaveProperty('areas');
    }
    const res = await rawRequest(app, 'GET', 'http://127.0.0.1/api/overview', { cookie });
    expect(res.status).toBe(200); expect(JSON.parse(res.body)).toHaveProperty('areas');
  });

  it('refuses changing requests to every spelling without the request header', async () => {
    for (const url of [...spellings, '/%61pi/setup/account', '/api%2fsetup/account']) {
      for (const method of ['POST', 'PUT', 'DELETE'] as const) {
        expectApiAnswer(await injected(app, method, url), 403, 'missing_request_header', `${method} ${url}`);
      }
    }
    for (const target of [...rawSpellings, 'http://127.0.0.1/api/setup/account']) {
      expectApiAnswer(await raw(app, 'POST', target, { 'content-length': '0' }), 403, 'missing_request_header', `raw ${target}`);
    }
    expect(t.accounts.get()).toBeNull();
  });

  it('treats the same spellings alike without a web folder', async () => {
    const bare = makeApp({ webDir: null });
    for (const url of spellings) {
      expectApiAnswer(await injected(bare, 'GET', url), 401, 'not_logged_in', url);
    }
    for (const target of rawSpellings) {
      expectApiAnswer(await raw(bare, 'GET', target), 401, 'not_logged_in', `raw ${target}`);
    }
  });

  // The server decodes once. Decoded once, these lie outside /api under every
  // reading, so they get the page; they never reach an API handler.
  it.each(['/%2561pi/overview', '/api%252foverview'])(
    'serves the page for the double-encoded %s, never the api',
    async (url) => {
      const cookie = cookieOf(await setup(app));
      const res = await app.inject({ method: 'GET', url, headers: { cookie } });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('APP');
      expect(res.body).not.toContain('areas');
    },
  );
});

describe('the icon files', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  beforeEach(() => {
    fs.writeFileSync(path.join(webDir, 'icon.png'), PNG);
    fs.writeFileSync(path.join(webDir, 'favicon.png'), PNG);
  });

  it.each(['/icon.png', '/favicon.png'])('serves %s as image/png without a session, before an account exists', async (url) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.rawPayload.equals(PNG)).toBe(true);
  });

  it.each(['/icon.png', '/favicon.png'])('serves %s over a real connection with an IP address as host', async (url) => {
    const res = await rawRequest(app, 'GET', url, { host: '127.0.0.1:8484' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
  });

  it('still refuses a foreign host name for the icon', async () => {
    const res = await rawRequest(app, 'GET', '/icon.png', { host: 'fremd.example' });
    expect(res.status).toBe(421);
  });
});
