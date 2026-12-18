import { afterEach, describe, expect, it, vi } from 'vitest';
import { cookieOf, get, makeApp, setup, signedIn, type TestApp } from './test-helpers.ts';

let t: TestApp;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

describe('GET /api/overview', () => {
  it('needs a session', async () => {
    t = makeApp();
    expect((await t.app.inject({ method: 'GET', url: '/api/overview' })).statusCode).toBe(401);
  });

  it('returns the overview', async () => {
    t = makeApp();
    const done = await setup(t.app);
    const res = await t.app.inject({ method: 'GET', url: '/api/overview', headers: { cookie: cookieOf(done) } });
    expect(res.statusCode).toBe(200);
    expect(res.json().areas).toHaveLength(3);
  });

  it('answers an unexpected error with internal_error and logs only the route and the name', async () => {
    t = makeApp();
    const cookie = await signedIn(t.app);
    // A damaged row: the message quotes the stored text.
    vi.spyOn(t.areas, 'defaultTargets').mockImplementation(() => {
      throw new SyntaxError('Unexpected token in JSON at "/mnt/user/Privat"');
    });
    const res = await get(t.app, '/api/overview', cookie);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines).toEqual(['Unerwarteter Fehler bei GET /api/overview: SyntaxError']);
  });
});
