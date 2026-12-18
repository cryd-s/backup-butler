import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthorizeError } from '../rclone/authorize.ts';
import { SignInError, type SignInErrorCode } from '../targets/onedrive-signins.ts';
import { TargetError } from '../targets/service.ts';
import { REQUEST_HEADER } from './app.ts';
import { type TestApp, del, makeApp, post, signedIn } from './test-helpers.ts';

// The routes of the sign-in at Microsoft over the app of test-helpers.ts: its sign-ins run on the stand-in for
// rclone authorize (no program, never port 53682). The made-up code CODE-GEHEIM-1 is as good as the real thing: it
// must stand in no answer and no log line.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET = 'CODE-GEHEIM-1';

let t: TestApp;
let app: FastifyInstance;
let cookie: string;

async function open(): Promise<void> {
  t = makeApp();
  app = t.app;
  cookie = await signedIn(app);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

async function start(): Promise<{ signInId: string; loginUrl: string; state: string }> {
  const res = await post(app, '/api/onedrive/signin', undefined, cookie);
  expect(res.statusCode).toBe(201);
  const body = res.json() as { signInId: string; loginUrl: string };
  return { ...body, state: t.standIn.handles.at(-1)!.state };
}

const addressOf = (state: string, code = 'GOOD') => `http://localhost:53682/?code=${code}&state=${state}`;

function finish(id: string, address: unknown) {
  return post(app, `/api/onedrive/signin/${id}/finish`, { address }, cookie);
}

describe('the routes of the sign-in at Microsoft', () => {
  it('starts, finishes, tests and drops a sign-in over the routes', async () => {
    await open();
    const started = await post(app, '/api/onedrive/signin', undefined, cookie);
    expect(started.statusCode).toBe(201);
    const { signInId, loginUrl } = started.json() as { signInId: string; loginUrl: string };
    expect(Object.keys(started.json() as object).sort()).toEqual(['loginUrl', 'signInId']);
    expect(signInId).toMatch(UUID);
    expect(loginUrl).toBe(t.standIn.handles[0]!.loginUrl);

    const done = await finish(signInId, addressOf('STATE1'));
    expect(done.statusCode).toBe(200);
    expect(done.json()).toEqual({ signedIn: true });
    // The stand-in got only the code.
    expect(t.standIn.handles[0]!.forwards).toEqual(['GOOD']);

    const tested = vi.spyOn(t.targetService, 'testOneDrive').mockResolvedValue({ ok: true, folder: 'new', freeBytes: 5, totalBytes: 10 });
    const test = await post(app, `/api/onedrive/signin/${signInId}/test`, { path: 'Mein/Ordner' }, cookie);
    expect(test.statusCode).toBe(200);
    expect(test.json()).toEqual({ folder: 'new', freeBytes: 5, totalBytes: 10 });
    expect(tested).toHaveBeenCalledTimes(1);
    expect(tested.mock.calls[0]![0]).toMatchObject({ driveId: 'abc123', driveType: 'personal' });
    expect(tested.mock.calls[0]![1]).toBe('Mein/Ordner');

    // The service says why not: its code with its status.
    tested.mockResolvedValue({ ok: false, code: 'target_not_empty' });
    const notEmpty = await post(app, `/api/onedrive/signin/${signInId}/test`, { path: 'Mein/Ordner' }, cookie);
    expect(notEmpty.statusCode).toBe(409);
    expect(notEmpty.json()).toEqual({ error: { code: 'target_not_empty' } });
    // A folder that may not be one: invalid_input at the path.
    tested.mockRejectedValue(new TargetError('invalid_input', 'path'));
    const badPath = await post(app, `/api/onedrive/signin/${signInId}/test`, { path: '..' }, cookie);
    expect(badPath.statusCode).toBe(400);
    expect(badPath.json()).toEqual({ error: { code: 'invalid_input', field: 'path' } });

    const dropped = await del(app, `/api/onedrive/signin/${signInId}`, cookie);
    expect(dropped.statusCode).toBe(204);
    expect(dropped.body).toBe('');
    // Gone: nothing to test, and dropping it again, or an unknown one, still answers 204.
    const after = await post(app, `/api/onedrive/signin/${signInId}/test`, { path: 'x' }, cookie);
    expect(after.statusCode).toBe(404);
    expect(after.json()).toEqual({ error: { code: 'signin_not_found' } });
    expect((await del(app, `/api/onedrive/signin/${signInId}`, cookie)).statusCode).toBe(204);
    expect((await del(app, '/api/onedrive/signin/gibt-es-nicht', cookie)).statusCode).toBe(204);
  });

  it('answers signin_not_found when the sign-in went away while the folder was tested', async () => {
    await open();
    const { signInId, state } = await start();
    expect((await finish(signInId, addressOf(state))).statusCode).toBe(200);
    const testing = vi.spyOn(t.targetService, 'testOneDrive');
    const test = () => post(app, `/api/onedrive/signin/${signInId}/test`, { path: 'x' }, cookie);
    // Its file went with it, so rclone fails: not a sentence about the connection.
    testing.mockImplementationOnce(async () => {
      await t.signIns.drop(signInId);
      return { ok: false, code: 'onedrive_unreachable' };
    });
    let res = await test();
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'signin_not_found' } });

    // An unnamed error of that moment: the same, and its name (not its message) in the log.
    const second = await start();
    expect((await finish(second.signInId, addressOf(second.state))).statusCode).toBe(200);
    testing.mockImplementationOnce(async () => {
      await t.signIns.drop(second.signInId);
      throw new Error('ENOENT geheim-123');
    });
    res = await post(app, `/api/onedrive/signin/${second.signInId}/test`, { path: 'x' }, cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'signin_not_found' } });
    expect(t.lines).toContain('Ziel ließ sich nicht prüfen: Error');
    expect(t.lines.join('\n')).not.toContain('geheim-123');

    // The sign-in is there: the connection is what is wrong.
    const third = await start();
    expect((await finish(third.signInId, addressOf(third.state))).statusCode).toBe(200);
    testing.mockResolvedValueOnce({ ok: false, code: 'onedrive_unreachable' });
    res = await post(app, `/api/onedrive/signin/${third.signInId}/test`, { path: 'x' }, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'onedrive_unreachable' } });
  });

  it('never answers or logs the pasted address', async () => {
    await open();
    const { signInId, state } = await start();
    const cases: { address: unknown; status: number; code: string }[] = [
      // A foreign state, as it is, and with the code in other forms of the address.
      { address: addressOf('fremd', SECRET), status: 400, code: 'signin_other_state' },
      { address: `localhost:53682/?state=fremd&code=${SECRET}`, status: 400, code: 'signin_other_state' },
      { address: `http://anderer-host.example:53682/?code=${SECRET}&state=${state}`, status: 400, code: 'signin_wrong_address' },
      { address: `${addressOf(state, SECRET)}&code=zwei`, status: 400, code: 'signin_wrong_address' },
      { address: { code: SECRET }, status: 400, code: 'signin_wrong_address' },
      { address: `http://localhost:53682/?error=access_denied&code=${SECRET}&state=${state}`, status: 409, code: 'signin_cancelled' },
    ];
    for (const c of cases) {
      const res = await finish(signInId, c.address);
      expect(res.statusCode, JSON.stringify(c.address)).toBe(c.status);
      expect(res.json()).toEqual({ error: { code: c.code } });
      expect(res.body).not.toContain(SECRET);
    }
    // Nothing of the address went to rclone, and the sign-in still waits for it.
    expect(t.standIn.handles[0]!.forwards).toEqual([]);

    // A body that is no JSON, quoting the address: refused without echoing it.
    const broken = await app.inject({
      method: 'POST', url: `/api/onedrive/signin/${signInId}/finish`,
      headers: { [REQUEST_HEADER]: '1', cookie, 'content-type': 'application/json' },
      payload: `{"address": "http://localhost:53682/?code=${SECRET}&state=x`,
    });
    expect(broken.statusCode).toBe(400);
    expect(broken.body).not.toContain(SECRET);

    // The code reaches rclone and is refused: nothing of it comes back.
    const refused = await finish(signInId, addressOf(state, SECRET));
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: { code: 'signin_code_refused' } });
    expect(refused.body).not.toContain(SECRET);

    expect(t.lines.filter((line) => line.includes(SECRET))).toEqual([]);
    // The one line of the failed sign-in names a kind, nothing of the address.
    expect(t.lines.some((line) => line.includes('code_refused'))).toBe(true);
  });

  it('answers each code of a sign-in with its status', async () => {
    await open();
    const table: [SignInErrorCode, number][] = [
      ['signin_not_found', 404], ['signin_wrong_address', 400], ['signin_other_state', 400], ['signin_cancelled', 409],
      ['signin_code_refused', 409], ['signin_port_busy', 409], ['signin_failed', 500], ['signin_timed_out', 504],
      ['onedrive_no_drive', 409],
    ];
    const finishing = vi.spyOn(t.signIns, 'finish');
    const starting = vi.spyOn(t.signIns, 'start');
    for (const [code, status] of table) {
      finishing.mockRejectedValueOnce(new SignInError(code));
      const res = await finish('00000000-0000-4000-8000-000000000000', 'egal');
      expect(res.statusCode, code).toBe(status);
      expect(res.json()).toEqual({ error: { code } });
      starting.mockRejectedValueOnce(new SignInError(code));
      const begun = await post(app, '/api/onedrive/signin', undefined, cookie);
      expect(begun.statusCode, code).toBe(status);
      expect(begun.json()).toEqual({ error: { code } });
    }
    starting.mockRestore();
    finishing.mockRestore();

    // Through the real sign-ins: an unknown one, a wrong address, a start that fails in rclone.
    expect((await finish('00000000-0000-4000-8000-000000000000', 'egal')).json()).toEqual({ error: { code: 'signin_not_found' } });
    const { signInId } = await start();
    expect((await finish(signInId, 'quatsch')).json()).toEqual({ error: { code: 'signin_wrong_address' } });
    t.standIn.failNext = new AuthorizeError('port_busy');
    const busy = await post(app, '/api/onedrive/signin', undefined, cookie);
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toEqual({ error: { code: 'signin_port_busy' } });
    t.standIn.failNext = new AuthorizeError('timed_out');
    expect((await post(app, '/api/onedrive/signin', undefined, cookie)).statusCode).toBe(504);
  });

  it('logs an unexpected error of a sign-in route by its name only', async () => {
    await open();
    const boom = () => new SyntaxError('Unexpected token x in "geheim-123"');
    vi.spyOn(t.signIns, 'start').mockRejectedValue(boom());
    vi.spyOn(t.signIns, 'finish').mockRejectedValue(boom());
    vi.spyOn(t.targetService, 'testOneDrive').mockRejectedValue(boom());
    vi.spyOn(t.signIns, 'drop').mockRejectedValue(boom());
    const id = '00000000-0000-4000-8000-000000000000';
    const answers = [
      await post(app, '/api/onedrive/signin', undefined, cookie),
      await finish(id, 'egal'),
      await post(app, `/api/onedrive/signin/${id}/test`, { path: 'x' }, cookie),
      await del(app, `/api/onedrive/signin/${id}`, cookie),
    ];
    // The test route needs a finished sign-in before the service is asked: the stand-in's own answer is not found.
    expect(answers.map((res) => res.statusCode)).toEqual([500, 500, 404, 500]);
    for (const res of answers) expect(res.body).not.toContain('geheim-123');
    expect(answers[0]!.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines.filter((line) => line.includes('SyntaxError')).length).toBeGreaterThanOrEqual(3);
    expect(t.lines.filter((line) => line.includes('geheim-123'))).toEqual([]);
    expect(t.lines.some((line) => line.includes('POST /api/onedrive/signin/:id/finish'))).toBe(true);

    // The test route as well, with a sign-in that is finished.
    vi.restoreAllMocks();
    const { signInId, state } = await start();
    expect((await finish(signInId, addressOf(state))).statusCode).toBe(200);
    vi.spyOn(t.targetService, 'testOneDrive').mockRejectedValue(boom());
    const test = await post(app, `/api/onedrive/signin/${signInId}/test`, { path: 'x' }, cookie);
    expect(test.statusCode).toBe(500);
    expect(test.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines.filter((line) => line.includes('geheim-123'))).toEqual([]);
  });

  it('refuses every route of a sign-in without a session or the request header', async () => {
    await open();
    const id = '00000000-0000-4000-8000-000000000000';
    const routes: { method: 'POST' | 'DELETE'; url: string; payload?: object }[] = [
      { method: 'POST', url: '/api/onedrive/signin' },
      { method: 'POST', url: `/api/onedrive/signin/${id}/finish`, payload: { address: 'x' } },
      { method: 'POST', url: `/api/onedrive/signin/${id}/test`, payload: { path: 'x' } },
      { method: 'DELETE', url: `/api/onedrive/signin/${id}` },
      { method: 'POST', url: `/api/targets/${id}/signin`, payload: { signInId: id } },
    ];
    const starting = vi.spyOn(t.signIns, 'start');
    const finishing = vi.spyOn(t.signIns, 'finish');
    const dropping = vi.spyOn(t.signIns, 'drop');
    for (const r of routes) {
      const noSession = await app.inject({ method: r.method, url: r.url, headers: { [REQUEST_HEADER]: '1' }, payload: r.payload });
      expect(noSession.statusCode, r.url).toBe(401);
      expect(noSession.json()).toEqual({ error: { code: 'not_logged_in' } });
      const noHeader = await app.inject({ method: r.method, url: r.url, headers: { cookie }, payload: r.payload });
      expect(noHeader.statusCode, r.url).toBe(403);
      expect(noHeader.json()).toEqual({ error: { code: 'missing_request_header' } });
    }
    expect(starting).not.toHaveBeenCalled();
    expect(finishing).not.toHaveBeenCalled();
    expect(dropping).not.toHaveBeenCalled();
    expect(t.standIn.handles).toHaveLength(0);
  });
});
