import fs from 'node:fs';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResticError, type RepoAccess } from '../restic/client.ts';
import { createEmergencyKeyPutBack, type EmergencyKeyPutBack } from '../secrets/put-back.ts';
import { generateEmergencyKey } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { SESSION_COOKIE } from './app.ts';
import { makeApp, post, signedIn, type TestApp, type TestAppOptions } from './test-helpers.ts';

// „Schlüssel vom Ausdruck zurücklegen" (Etappe 8, Design 4.2, N2, N3): POST /api/secrets/emergency-key/restore with the
// real stores and the real proof; restic is a stand-in that answers per place (the real restic: put-back.int.test.ts).

const URL = '/api/secrets/emergency-key/restore';
const ACCOUNT_PASSWORD = 'langes-passwort-1';
const BACKUP_PASSWORD = 'test-passwort-123';

const opened: TestApp[] = [];
afterEach(async () => {
  for (const t of opened.splice(0)) await t.close();
});

interface Setup {
  t: TestApp;
  cookie: string;
  /** The key the setup made and showed, before its file went. */
  key: string;
  repositoryId: ReturnType<typeof vi.fn<(repo: RepoAccess, signal?: AbortSignal) => Promise<string>>>;
  keyFile: string;
}

/**
 * An app with an account, a backup password and the key made at the setup, whose file is then gone; the proof with the
 * real stores and a stand-in for restic. `backupPassword: false`: no backup password, no key.
 */
async function setUp(opts: { backupPassword?: boolean; app?: TestAppOptions } = {}): Promise<Setup> {
  const repositoryId = vi.fn<(repo: RepoAccess, signal?: AbortSignal) => Promise<string>>();
  let real: EmergencyKeyPutBack | null = null;
  const t = makeApp({ emergencyKeyPutBack: { putBack: (key, now, signal) => real!.putBack(key, now, signal) }, ...opts.app });
  opened.push(t);
  real = createEmergencyKeyPutBack({
    targets: t.targets, secrets: t.secrets, restic: { repositoryId }, access: (target) => t.targetService.access(target),
    targetSecrets: new TargetSecrets(t.configDir), log: (line) => t.lines.push(line),
    // As main.ts gives it: the check of the target with its one try of the login.
    nasReachable: async (target, signal) => (await t.targetService.check(target.id, signal)).reachable,
  });
  const cookie = await signedIn(t.app);
  const keyFile = path.join(t.configDir, 'secrets', 'emergency-key');
  let key = '';
  if (opts.backupPassword !== false) {
    key = (await post(t.app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, cookie)).json().emergencyKey as string;
    fs.rmSync(keyFile);
  }
  return { t, cookie, key, repositoryId, keyFile };
}

/** A local target whose place the stand-in answers with its id when the key is right. */
function addTarget(s: Setup, n: number): { location: string; repoId: string } {
  const location = path.join(s.t.dataRoot, `ziel-${n}`);
  const repoId = `${n}`.repeat(64);
  s.t.targets.add({ name: `Ziel ${n}`, kind: 'local', location, repoId });
  return { location, repoId };
}

/** The stand-in for restic: per place an id or an error; the key file must hold `right` for the id to come back. */
function answer(s: Setup, byLocation: Record<string, string | Error>, right = s.key): void {
  s.repositoryId.mockImplementation(async (repo) => {
    const outcome = byLocation[repo.location];
    if (outcome === undefined || outcome instanceof Error) throw outcome ?? new ResticError('cat config', 'repo_missing', 10, '');
    if (fs.readFileSync(repo.passwordFile, 'utf8') !== right) throw new ResticError('cat config', 'wrong_password', 12, '');
    return outcome;
  });
}

function putBack(s: Setup, body: Record<string, unknown>): Promise<LightMyRequestResponse> {
  return post(s.t.app, URL, body, s.cookie);
}

/** The key as the owner types it from the printout: lower case, blanks for the hyphens. */
const typedOf = (key: string) => key.toLowerCase().replaceAll('-', ' ');

describe('POST /api/secrets/emergency-key/restore', () => {
  it('the refusals of the plan in their order', async () => {
    const refusal = (res: LightMyRequestResponse) => ({ status: res.statusCode, body: res.json() as unknown });
    const wrongKey = generateEmergencyKey();

    // Without the service the route is not there, whatever is sent.
    const none = await setUp({ app: { emergencyKeyPutBack: undefined } });
    expect(refusal(await putBack(none, { password: 'falsch-falsch-1', emergencyKey: 'x' })))
      .toEqual({ status: 404, body: { error: { code: 'not_found' } } });

    // 429 before everything else, counting nothing: also with a wrong password.
    const s = await setUp();
    const target = addTarget(s, 0);
    for (let i = 0; i < 5; i++) s.t.ipThrottle.recordFailure('ip:127.0.0.1');
    const throttled = await putBack(s, { password: 'falsch-falsch-1', emergencyKey: 'x' });
    expect(throttled.statusCode).toBe(429);
    expect(throttled.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 30 } });
    expect(throttled.headers['retry-after']).toBe('30');
    s.t.ipThrottle.recordSuccess('ip:127.0.0.1');

    // 409 setup_required: a session, but no account.
    const empty = await setUp({ backupPassword: false });
    const bare = makeApp();
    opened.push(bare);
    const sessionOnly = `${SESSION_COOKIE}=${bare.sessions.create()}`;
    expect(refusal(await post(bare.app, URL, { password: ACCOUNT_PASSWORD, emergencyKey: 'x' }, sessionOnly)))
      .toEqual({ status: 409, body: { error: { code: 'setup_required' } } });

    // 401 bad_credentials, with its line, before every check of the key.
    const lines = s.t.lines.length;
    expect(refusal(await putBack(s, { password: 'falsch-falsch-1', emergencyKey: 'x' })))
      .toEqual({ status: 401, body: { error: { code: 'bad_credentials' } } });
    expect(s.t.lines.slice(lines)).toEqual(['Fehlgeschlagenes Zurücklegen des Notfallschlüssels von 127.0.0.1']);
    expect(refusal(await putBack(s, { emergencyKey: s.key })).status).toBe(401);

    // 409 backup_password_required: an account without a backup password, with a key of the wrong form.
    expect(refusal(await putBack(empty, { password: ACCOUNT_PASSWORD, emergencyKey: 'x' })))
      .toEqual({ status: 409, body: { error: { code: 'backup_password_required' } } });

    // 409 emergency_key_present: the file in order, with a key of the wrong form; nothing is changed.
    fs.writeFileSync(s.keyFile, `${s.key}\n`);
    expect(refusal(await putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: 'x' })))
      .toEqual({ status: 409, body: { error: { code: 'emergency_key_present' } } });
    expect(fs.readFileSync(s.keyFile, 'utf8')).toBe(`${s.key}\n`);
    fs.rmSync(s.keyFile);

    // 400 invalid_input at emergencyKey: of the wrong form, or no text; restic is never asked.
    answer(s, { [target.location]: target.repoId });
    for (const typed of ['zu kurz', `${s.key}0`, 42, null, undefined]) {
      expect(refusal(await putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: typed })))
        .toEqual({ status: 400, body: { error: { code: 'invalid_input', field: 'emergencyKey' } } });
    }
    expect(s.repositoryId).not.toHaveBeenCalled();

    // 409 emergency_key_wrong: the target refuses it.
    expect(refusal(await putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: wrongKey })))
      .toEqual({ status: 409, body: { error: { code: 'emergency_key_wrong' } } });

    // 409 emergency_key_unproven: the target does not answer.
    answer(s, { [target.location]: new ResticError('cat config', 'timed_out', null, '', 60_000) });
    expect(refusal(await putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: s.key })))
      .toEqual({ status: 409, body: { error: { code: 'emergency_key_unproven' } } });

    // After every refusal the file is still missing.
    expect(fs.existsSync(s.keyFile)).toBe(false);
    expect(fs.existsSync(path.join(s.t.configDir, 'secrets', 'emergency-key'))).toBe(false);
  });

  it('bad_credentials and emergency_key_wrong count in the throttle (N3)', async () => {
    // Guessing the password: four free tries, the fifth wrong one closes the door for 30 seconds.
    const byPassword = await setUp();
    const t0 = addTarget(byPassword, 0);
    answer(byPassword, { [t0.location]: t0.repoId });
    for (let i = 0; i < 5; i++) {
      expect((await putBack(byPassword, { password: 'falsch-falsch-1', emergencyKey: byPassword.key })).statusCode).toBe(401);
    }
    const afterPasswords = await putBack(byPassword, { password: ACCOUNT_PASSWORD, emergencyKey: byPassword.key });
    expect(afterPasswords.statusCode).toBe(429);

    // Guessing the key with the right password: slowed down exactly the same.
    const byKey = await setUp();
    const t1 = addTarget(byKey, 1);
    answer(byKey, { [t1.location]: t1.repoId });
    for (let i = 0; i < 3; i++) {
      expect((await putBack(byKey, { password: ACCOUNT_PASSWORD, emergencyKey: generateEmergencyKey() })).statusCode).toBe(409);
    }
    // Neither a key of the wrong form nor a right login in between clears what was counted.
    expect((await putBack(byKey, { password: ACCOUNT_PASSWORD, emergencyKey: 'zu kurz' })).statusCode).toBe(400);
    expect((await post(byKey.t.app, '/api/login', { username: 'chef', password: ACCOUNT_PASSWORD })).statusCode).toBe(200);
    for (let i = 0; i < 2; i++) {
      expect((await putBack(byKey, { password: ACCOUNT_PASSWORD, emergencyKey: generateEmergencyKey() })).json())
        .toEqual({ error: { code: 'emergency_key_wrong' } });
    }
    const asked = byKey.repositoryId.mock.calls.length;
    const afterKeys = await putBack(byKey, { password: ACCOUNT_PASSWORD, emergencyKey: byKey.key });
    expect(afterKeys.statusCode).toBe(429);
    expect(afterKeys.json()).toEqual(afterPasswords.json());
    expect(afterKeys.headers['retry-after']).toBe(afterPasswords.headers['retry-after']);
    // Refused without asking a target and without counting: the wait stays as it was.
    expect(byKey.repositoryId).toHaveBeenCalledTimes(asked);
    expect((await putBack(byKey, { password: ACCOUNT_PASSWORD, emergencyKey: byKey.key })).json()).toEqual(afterPasswords.json());
    expect(fs.existsSync(byKey.keyFile)).toBe(false);

    // A key put back clears what wrong keys counted.
    const cleared = await setUp();
    const t2 = addTarget(cleared, 2);
    answer(cleared, { [t2.location]: t2.repoId });
    for (let i = 0; i < 4; i++) {
      expect((await putBack(cleared, { password: ACCOUNT_PASSWORD, emergencyKey: generateEmergencyKey() })).statusCode).toBe(409);
    }
    expect((await putBack(cleared, { password: ACCOUNT_PASSWORD, emergencyKey: cleared.key })).statusCode).toBe(200);
    fs.rmSync(cleared.keyFile);
    for (let i = 0; i < 4; i++) {
      expect((await putBack(cleared, { password: ACCOUNT_PASSWORD, emergencyKey: generateEmergencyKey() })).statusCode).toBe(409);
    }
    expect((await putBack(cleared, { password: ACCOUNT_PASSWORD, emergencyKey: cleared.key })).statusCode).toBe(200);
  });

  it('the key stands only in the 200 answer: never in a log line, an error answer or an error message', async () => {
    const s = await setUp();
    const t0 = addTarget(s, 0);
    const t1 = addTarget(s, 1);
    const forms = (key: string) => [key, key.replaceAll('-', ''), typedOf(key), key.toLowerCase(), key.slice(0, 19)];
    const secrets = [...forms(s.key), BACKUP_PASSWORD];
    const answers: LightMyRequestResponse[] = [];
    const send = async (body: Record<string, unknown>) => {
      const res = await putBack(s, body);
      answers.push(res);
      return res;
    };

    // Every refusal with the right key typed: a wrong password, a target that refuses, none reachable, a key present.
    answer(s, { [t0.location]: t0.repoId, [t1.location]: t1.repoId });
    await send({ password: 'falsch-falsch-1', emergencyKey: typedOf(s.key) });
    answer(s, { [t0.location]: t0.repoId, [t1.location]: t1.repoId }, generateEmergencyKey());
    await send({ password: ACCOUNT_PASSWORD, emergencyKey: typedOf(s.key) });
    answer(s, { [t0.location]: new ResticError('cat config', 'other', 1, `Fatal: ${s.key}`), [t1.location]: new Error(s.key) });
    await send({ password: ACCOUNT_PASSWORD, emergencyKey: typedOf(s.key) });
    await send({ password: ACCOUNT_PASSWORD, emergencyKey: `${typedOf(s.key)} 0` });
    // An error nobody expected: its message never reaches the log or the answer (the route logs names only).
    const unexpected = makeApp({ emergencyKeyPutBack: { putBack: async (key) => { throw new Error(`kaputt bei ${key}`); } } });
    opened.push(unexpected);
    const unexpectedCookie = await signedIn(unexpected.app);
    const unexpectedKey = (await post(unexpected.app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, unexpectedCookie)).json().emergencyKey as string;
    fs.rmSync(path.join(unexpected.configDir, 'secrets', 'emergency-key'));
    const failed = await post(unexpected.app, URL, { password: ACCOUNT_PASSWORD, emergencyKey: typedOf(unexpectedKey) }, unexpectedCookie);
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ error: { code: 'internal_error' } });
    expect(unexpected.lines).toContain(`Unerwarteter Fehler bei POST ${URL}: Error`);

    // The right one; then the file is there and a second try is refused.
    answer(s, { [t0.location]: t0.repoId, [t1.location]: t1.repoId });
    const right = await putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: typedOf(s.key) });
    expect(right.statusCode).toBe(200);
    expect(right.json().emergencyKey).toBe(s.key);
    await send({ password: ACCOUNT_PASSWORD, emergencyKey: typedOf(s.key) });

    expect(answers.map((res) => res.statusCode)).toEqual([401, 409, 409, 400, 409]);
    for (const res of [...answers, failed]) {
      for (const secret of [...secrets, ...forms(unexpectedKey)]) expect(res.body).not.toContain(secret);
    }
    for (const line of [...s.t.lines, ...unexpected.lines]) {
      for (const secret of [...secrets, ...forms(unexpectedKey)]) expect(line).not.toContain(secret);
    }
  });

  // Prüfung M4: one put-back at a time; a second one while the first is proven is the throttle's 429, counting nothing.
  it('a second put-back while one is proven answers 429 at once; the proof runs once and nothing is counted', async () => {
    const s = await setUp();
    const t0 = addTarget(s, 0);
    const wrong = () => putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: generateEmergencyKey() });
    answer(s, { [t0.location]: t0.repoId });
    for (let i = 0; i < 3; i++) expect((await wrong()).statusCode).toBe(409);

    // The fourth wrong key is held in its proof.
    let release!: () => void;
    s.repositoryId.mockImplementationOnce(() => new Promise<string>((_resolve, reject) => {
      release = () => reject(new ResticError('cat config', 'wrong_password', 12, ''));
    }));
    const first = wrong();
    await vi.waitFor(() => expect(s.repositoryId).toHaveBeenCalledTimes(4));
    for (const body of [
      { password: ACCOUNT_PASSWORD, emergencyKey: s.key },
      { password: ACCOUNT_PASSWORD, emergencyKey: generateEmergencyKey() },
      { password: 'falsch-falsch-1', emergencyKey: s.key },
    ]) {
      const busy = await putBack(s, body);
      expect(busy.statusCode).toBe(429);
      expect(busy.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 1 } });
      expect(busy.headers['retry-after']).toBe('1');
    }
    // No second proof began, no password was checked (no line of a wrong one), nothing was stored.
    expect(s.repositoryId).toHaveBeenCalledTimes(4);
    expect(s.t.lines.filter((line) => line.startsWith('Fehlgeschlagenes'))).toEqual([]);
    expect(fs.existsSync(s.keyFile)).toBe(false);

    release();
    expect((await first).json()).toEqual({ error: { code: 'emergency_key_wrong' } });
    // After the first one ended a new one is taken: the fifth wrong key counts …
    expect((await wrong()).json()).toEqual({ error: { code: 'emergency_key_wrong' } });
    // … and the wait is the one of five wrong keys (30 s), not of six: the busy answers counted nothing.
    const after = await putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: s.key });
    expect(after.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 30 } });
  });

  // Prüfung M5: a NAS is asked with the key only once its check (one try of the login) got through.
  it('a NAS that does not get through its check is unreachable and never asked with the key', async () => {
    const s = await setUp();
    const t0 = addTarget(s, 0);
    // No rclone in the tests: its check never gets through. A second one whose stored state says the login is refused.
    const settings = { host: '127.0.0.1', port: 445, share: 'backup', user: 'nas-benutzer', path: 'unraid-backup' };
    const nas = s.t.targets.add({ name: 'NAS', kind: 'nas', repoId: '7'.repeat(64), settings });
    const refused = s.t.targets.add({ name: 'NAS abgelehnt', kind: 'nas', repoId: '8'.repeat(64), settings: { ...settings, path: 'anders' } });
    s.t.targets.recordCheck(refused.id, { kind: 'refused', problem: 'auth' }, new Date().toISOString());
    answer(s, { [t0.location]: t0.repoId });
    const res = await putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: s.key });
    expect(res.statusCode).toBe(200);
    expect(res.json().putBack).toEqual({ proven: 1, unreachable: 2 });
    expect(s.repositoryId.mock.calls.map(([repo]) => repo.location)).toEqual([t0.location]);

    // The NAS targets alone: emergency_key_unproven, restic never started.
    fs.rmSync(s.keyFile);
    s.t.targets.remove(s.t.targets.list().find((target) => target.location === t0.location)!.id);
    s.repositoryId.mockClear();
    expect((await putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: s.key })).json())
      .toEqual({ error: { code: 'emergency_key_unproven' } });
    expect(s.repositoryId).not.toHaveBeenCalled();
    expect(s.t.lines).toContain(`Notfallschlüssel zurücklegen: Ziel ${refused.id} nicht geprüft (Anmeldung am NAS abgelehnt)`);
    expect(s.t.lines).toContain(`Notfallschlüssel zurücklegen: Ziel ${nas.id} nicht geprüft (NAS nicht erreichbar)`);
  });

  // Runde 1: a damaged file must lead to „Schlüssel vom Ausdruck zurücklegen" as a missing one does. Etappe 10
  // (Design 3): with a code of its own, emergency_key_damaged; a missing file still answers emergency_key_missing.
  it('showing the key with a damaged file answers 409 emergency_key_damaged, not 500; a missing one emergency_key_missing', async () => {
    const s = await setUp();
    const show = () => post(s.t.app, '/api/secrets/emergency-key', { password: ACCOUNT_PASSWORD }, s.cookie);
    // The missing file first: the answer the page knows.
    const missing = await show();
    expect(missing.statusCode).toBe(409);
    expect(missing.json()).toEqual({ error: { code: 'emergency_key_missing' } });
    const before = s.t.lines.length;
    for (const content of ['kaputt', '', `${s.key}-kaputt`]) {
      fs.writeFileSync(s.keyFile, content);
      const res = await show();
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'emergency_key_damaged' } });
      expect(res.body).not.toContain(s.key);
      // The file stays as it is.
      expect(fs.readFileSync(s.keyFile, 'utf8')).toBe(content);
    }
    // One line each, by the state only: no path, no content.
    const lines = s.t.lines.slice(before);
    expect(lines).toEqual(Array(3).fill('POST /api/secrets/emergency-key abgelehnt: Die Datei mit dem Notfallschlüssel ist beschädigt.'));
    for (const line of lines) {
      expect(line).not.toContain(s.t.configDir);
      expect(line).not.toContain('kaputt');
      expect(line).not.toContain(s.key);
    }
  });

  it('a damaged file: showing says damaged, the key put back sets it aside, then showing answers 200', async () => {
    const s = await setUp();
    const t0 = addTarget(s, 0);
    answer(s, { [t0.location]: t0.repoId });
    const show = () => post(s.t.app, '/api/secrets/emergency-key', { password: ACCOUNT_PASSWORD }, s.cookie);
    fs.writeFileSync(s.keyFile, 'kaputt');

    const refused = await show();
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: { code: 'emergency_key_damaged' } });

    const res = await putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: typedOf(s.key) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ emergencyKey: s.key, putBack: { proven: 1, unreachable: 0 } });
    const secretsDir = path.dirname(s.keyFile);
    const aside = fs.readdirSync(secretsDir).filter((name) => name.startsWith('emergency-key.damaged-'));
    expect(aside).toHaveLength(1);
    expect(aside[0]).toMatch(/^emergency-key\.damaged-\d{8}-\d{6}$/);
    expect(fs.readFileSync(path.join(secretsDir, aside[0]!), 'utf8')).toBe('kaputt');
    expect(fs.readFileSync(s.keyFile, 'utf8')).toBe(s.key);

    const shown = await show();
    expect(shown.statusCode).toBe(200);
    expect(shown.json().emergencyKey).toBe(s.key);
  });

  it('the 200 answer is the one of showing the key, with putBack, and the log line names the number of targets', async () => {
    const s = await setUp();
    const t0 = addTarget(s, 0);
    const t1 = addTarget(s, 1);
    const t2 = addTarget(s, 2);
    // A target that does not have the key yet is not asked.
    const pending = s.t.targets.list().find((target) => target.location === t2.location)!;
    s.t.targets.setEmergencyKeyPending(pending.id, true);
    answer(s, { [t0.location]: t0.repoId, [t1.location]: new ResticError('cat config', 'repo_missing', 10, '') });

    const res = await putBack(s, { password: ACCOUNT_PASSWORD, emergencyKey: typedOf(s.key) });
    expect(res.statusCode).toBe(200);
    expect(fs.readFileSync(s.keyFile, 'utf8')).toBe(s.key);
    expect(s.repositoryId).toHaveBeenCalledTimes(2);
    expect(s.t.lines).toContain('Notfallschlüssel zurückgelegt, an 1 Zielen geprüft');

    const shown = await post(s.t.app, '/api/secrets/emergency-key', { password: ACCOUNT_PASSWORD }, s.cookie);
    expect(shown.statusCode).toBe(200);
    const shownBody = shown.json() as Record<string, unknown> & { emergencyFile: Record<string, unknown> };
    expect(shownBody.emergencyKey).toBe(s.key);
    expect((shownBody.targets as unknown[]).length).toBe(3);
    // The same answer, with putBack; only the time the file was made may differ.
    expect(res.json()).toEqual({
      ...shownBody,
      emergencyFile: { ...shownBody.emergencyFile, createdAt: expect.any(String) },
      putBack: { proven: 1, unreachable: 1 },
    });

    // No target at all (QD12): taken without proof, proven 0.
    const bare = await setUp();
    const none = await putBack(bare, { password: ACCOUNT_PASSWORD, emergencyKey: bare.key });
    expect(none.statusCode).toBe(200);
    expect(none.json()).toEqual({
      emergencyKey: bare.key, targets: [], emergencyFile: expect.objectContaining({ targets: [] }), putBack: { proven: 0, unreachable: 0 },
    });
    expect(bare.repositoryId).not.toHaveBeenCalled();
    expect(bare.t.lines).toContain('Notfallschlüssel zurückgelegt, an 0 Zielen geprüft');
  });
});
