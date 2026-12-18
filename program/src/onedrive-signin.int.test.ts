import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RCLONE_AUTH_PORT } from '../../server/src/rclone/authorize.ts';
import { RcloneClient } from '../../server/src/rclone/client.ts';
import { parseConfig } from '../../server/src/rclone/config.ts';
import { testRcloneBinary } from '../../server/src/rclone/test-binary.ts';
import { type FakeMicrosoft, type FakeMicrosoftOptions, startFakeMicrosoft } from '../../server/src/rclone/test-microsoft.test-helper.ts';
import { ResticError, type RepoAccess } from '../../server/src/restic/client.ts';
import type { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { ProgramCore } from './core.ts';
import { ProgramEvents } from './events.ts';
import { ProgramSignIns } from './onedrive-signin.ts';
import { openTarget } from './open-target.ts';
import { SessionDir } from './session-dir.ts';
import { textsFor } from './texts.ts';

// The program's own lines in German: no test depends on the language of the machine.
const texts = textsFor('de');

// The program's sign-in with the real `rclone authorize` 1.76.0 on its fixed port 127.0.0.1:53682 and the stand-in for
// Microsoft (server/src/rclone/test-microsoft.test-helper.ts): the test plays the owner's browser and comes back to
// rclone's own listener with the code the stand-in hands out (GOOD), as Microsoft sends the browser there. It is the only
// file of the program that starts `rclone authorize` (Global Constraints, port 53682); every sign-in a test starts ends
// in afterEach, which then checks that the port is free. restic is a stand-in (the stand-in for Microsoft cannot take an
// upload, Spec E18); rclone's look into the folder runs for real.
//
// What it cannot show: Microsoft's real page, the owner's account and consent, the real browser (only the owner's
// acceptance shows them, Abnahme Punkt 7).

const HOOK_TIMEOUT = 60_000;
const REPO_ID = 'c'.repeat(64);
/**
 * rclone answers the browser from its handler and closes its server as soon as the result is in (`defer server.Stop()`
 * in lib/oauthutil, before the exchange of the code): on a busy machine the answer can be cut off before it is out (seen
 * here once in seven runs of this file: ECONNRESET), for a real browser as well. The program's sign-in does not depend
 * on the page; a test of the flow takes a cut-off answer as given, and the page has its own test, which tries again.
 */
const CUT_OFF = ['ECONNRESET', 'response'];
const PAGE_ATTEMPTS = 5;

/** What a GET on rclone's port gives: the status, the type and the body as UTF-8, or the error code. */
function get(url: string): Promise<{ status: number; type: string; body: string } | { error: string }> {
  return new Promise((resolve) => {
    const req = http.get(url, { agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => resolve({ error: 'response' }));
    });
    req.on('error', (err: NodeJS.ErrnoException) => resolve({ error: err.code ?? 'error' }));
  });
}

/** Whether something listens on 127.0.0.1:53682. /favicon.ico: rclone answers 404 and goes on waiting (probe O1). */
async function portAnswer(): Promise<string> {
  const answer = await get(`http://127.0.0.1:${RCLONE_AUTH_PORT}/favicon.ico`);
  return 'error' in answer ? answer.error : `HTTP ${answer.status}`;
}

/** The port is free, within a short wait (the system may close the socket a moment after the process ended). */
async function expectPortFree(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if ((await portAnswer()) === 'ECONNREFUSED') return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(await portAnswer()).toBe('ECONNREFUSED');
}

/** Waits until the sign-in has left 'waiting' (at most 20 s; rclone and the stand-in answer in well under a second). */
async function settled(signIns: ProgramSignIns, id: string): Promise<ReturnType<ProgramSignIns['state']>> {
  for (let i = 0; i < 200; i++) {
    const state = signIns.state(id);
    if (state.phase !== 'waiting') return state;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return signIns.state(id);
}

/** Every file below `dir` (none if it is missing), with its content. */
function filesBelow(dir: string): Record<string, string> {
  if (!fs.existsSync(dir)) return {};
  const files: Record<string, string> = {};
  for (const name of fs.readdirSync(dir, { recursive: true }).map(String)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile()) files[name] = fs.readFileSync(full, 'utf8');
  }
  return files;
}

describe('the program signs in at Microsoft on the PC, real rclone on port 53682', { timeout: 30_000 }, () => {
  let binary: string;
  let base: string;
  let session: SessionDir;
  let cacheDir: string;
  let lines: string[];
  let fakes: FakeMicrosoft[];
  /** Whatever a test made that can run rclone: ended in afterEach, also when the test failed. */
  let enders: (() => Promise<unknown>)[];

  beforeAll(() => {
    binary = testRcloneBinary();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    expect(await portAnswer()).toBe('ECONNREFUSED');
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-signin-int-'));
    session = SessionDir.create(base, process.pid);
    cacheDir = path.join(base, 'cache');
    lines = [];
    fakes = [];
    enders = [];
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    for (const end of enders) await end().catch(() => {});
    for (const fake of fakes) await fake.close();
    await expectPortFree();
    session.removeSync();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }, HOOK_TIMEOUT);

  async function fake(options: FakeMicrosoftOptions = {}): Promise<FakeMicrosoft> {
    const started = await startFakeMicrosoft(options);
    fakes.push(started);
    return started;
  }

  function rclone(): RcloneClient {
    return new RcloneClient({ binary, cacheDir: path.join(cacheDir, 'rclone') });
  }

  function signInsAt(microsoft: FakeMicrosoft): ProgramSignIns {
    const signIns = new ProgramSignIns({
      binary, cacheDir: path.join(cacheDir, 'rclone'), session, rclone: rclone(), endpoints: microsoft.endpoints, log: (line) => lines.push(line),
    });
    enders.push(() => signIns.stop());
    return signIns;
  }

  /** The browser of the PC: back from Microsoft to rclone's own listener, with what Microsoft puts there. */
  function comeBack(query: string): ReturnType<typeof get> {
    return get(`http://127.0.0.1:${RCLONE_AUTH_PORT}/?${query}`);
  }

  it('signs in on the PC without a pasted address and finds the drive', async () => {
    const microsoft = await fake({ folders: { 'Unraid-Backup': [{ name: 'config', isDir: false }] } });
    const signIns = signInsAt(microsoft);
    const { signInId, loginUrl } = await signIns.start();
    expect(loginUrl.startsWith(`${microsoft.endpoints.authUrl}?`)).toBe(true);
    const state = new URL(loginUrl).searchParams.get('state')!;
    expect(signIns.state(signInId)).toEqual({ phase: 'waiting', code: null });
    expect(await portAnswer()).toBe('HTTP 404');

    // The browser comes back: rclone shows the program's page in German (from the template in the sign-in's folder),
    // unless rclone cut its own answer off (CUT_OFF; the page is checked strictly in its own test below).
    const page = await comeBack(`code=GOOD&state=${encodeURIComponent(state)}`);
    if ('error' in page) {
      expect(CUT_OFF).toContain(page.error);
    } else {
      expect(page.status).toBe(200);
      expect(page.body).toContain(`<p>${texts.signInPage.ok}</p>`);
      expect(page.body).not.toContain('GOOD');
    }

    expect(await settled(signIns, signInId)).toEqual({ phase: 'signed_in', code: null });
    await expectPortFree();
    const file = signIns.configFileOf(signInId);
    expect(file).toBe(path.join(session.path, signInId, 'rclone.conf'));
    const section = parseConfig(fs.readFileSync(file, 'utf8')).ziel!;
    expect(section).toMatchObject({ type: 'onedrive', drive_id: 'abc123', drive_type: 'personal', disable_site_permission: 'true' });
    expect(JSON.parse(section.token!)).toMatchObject({ access_token: 'A1', refresh_token: 'R1' });
    expect(microsoft.tokenRequests.map((request) => request.grant)).toEqual(['authorization_code']);
    expect(lines).toEqual([]);
    // The access lies only in the sign-in's folder: nothing in rclone's cache folder, nothing elsewhere in the session.
    expect(Object.values(filesBelow(cacheDir)).filter((text) => text.includes('refresh_token'))).toEqual([]);
    expect(Object.entries(filesBelow(session.path)).filter(([, text]) => text.includes('refresh_token')).map(([name]) => name))
      .toEqual([path.join(signInId, 'rclone.conf')]);

    // The program opens it read-only through a copy in the target's own folder; rclone reads the folder with the copy.
    const seen: RepoAccess[] = [];
    const restic = { repositoryId: async (repo: RepoAccess) => { seen.push(repo); return REPO_ID; } };
    const opened = await openTarget(
      { kind: 'onedrive', name: null, signInId, path: 'Unraid-Backup', secret: 'backup-passwort', repoId: null },
      { restic, rclone: rclone(), scanHostKeys: async () => '', session, rcloneOptions: [], cacheDir, signIns },
    );
    expect(opened.access.env?.RCLONE_CONFIG).toBe(path.join(session.path, opened.id, 'rclone.conf'));
    expect(opened.access.options).toEqual(['rclone.program=rclone', 'rclone.args=serve restic --stdio --append-only', 'rclone.connections=2']);
    expect(microsoft.requests.some((request) => /^GET \/_api\/v2\.0\/drives\/abc123\/.*Unraid-Backup/.test(request))).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('shows the page after the return: handed over with a code, not completed without one', async () => {
    const microsoft = await fake();
    const cases = [
      // A code Microsoft then refuses: rclone shows the page (.OK true) before it exchanges the code, so the page says
      // "übergeben", never that it worked (Spec E16); the sign-in then fails with code_refused.
      {
        query: 'code=MADEUP', status: 200, sentence: texts.signInPage.ok, other: texts.signInPage.failed,
        state: { phase: 'failed', code: 'signin_code_refused' }, line: texts.signInFailed('code_refused'),
      },
      // Microsoft after "Nein": error= and no code; rclone shows the page with .OK false and ends.
      {
        query: `error=access_denied&error_description=${encodeURIComponent('AADSTS65004: made up')}`, status: 400,
        sentence: texts.signInPage.failed, other: texts.signInPage.ok, state: { phase: 'failed', code: 'signin_failed' },
        line: texts.signInFailed('ended'),
      },
    ];
    for (const wanted of cases) {
      let page: { status: number; type: string; body: string } | null = null;
      const cut: string[] = [];
      // rclone may cut its own answer off (CUT_OFF): then once more with a new sign-in, at most PAGE_ATTEMPTS times.
      for (let attempt = 0; attempt < PAGE_ATTEMPTS && page === null; attempt++) {
        lines.length = 0;
        const signIns = signInsAt(microsoft);
        const { signInId, loginUrl } = await signIns.start();
        const answer = await comeBack(`${wanted.query}&state=${new URL(loginUrl).searchParams.get('state')!}`);
        // Whatever the browser got: the sign-in failed with its code and one line, and nothing of it is kept.
        expect(await settled(signIns, signInId), wanted.query).toEqual(wanted.state);
        expect(lines, wanted.query).toEqual([wanted.line]);
        expect(fs.existsSync(path.join(session.path, signInId))).toBe(false);
        await expectPortFree();
        if ('error' in answer) cut.push(answer.error);
        else page = answer;
      }
      expect(cut.filter((error) => !CUT_OFF.includes(error)), wanted.query).toEqual([]);
      expect(page, `${wanted.query}: cut off ${cut.length} times`).not.toBeNull();
      expect(page!.status).toBe(wanted.status);
      expect(page!.type).toMatch(/^text\/html/);
      expect(page!.body).toBe(
        `<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><title>${texts.signInPage.title}</title></head>`
          + `<body><p>${wanted.sentence}</p></body></html>`,
      );
      expect(page!.body).not.toContain(wanted.other);
      // Nothing of the code or of Microsoft's words on the page.
      expect(page!.body).not.toMatch(/MADEUP|access_denied|AADSTS|made up/);
    }
    // No code reached the stand-in but the made-up one, which it refused.
    expect(microsoft.tokenRequests.every((request) => request.grant === 'authorization_code' && request.code === 'MADEUP')).toBe(true);
  });

  it('ends the sign-in when the program quits', async () => {
    // As the program has it: Microsoft's real page, built by rclone itself; nothing leaves the PC before the browser does.
    const core = new ProgramCore({
      restic: { repositoryId: async () => { throw new ResticError('cat config', 'other', 1, ''); } } as unknown as ReadOnlyRestic,
      rclone: rclone(),
      session,
      cacheDir,
      version: '1.2.3',
      log: (line) => lines.push(line),
      events: new ProgramEvents(),
      rcloneBinary: binary,
    });
    enders.push(() => core.stop());
    const { loginUrl } = await core.signIns.start();
    expect(loginUrl.startsWith('https://login.microsoftonline.com/common/oauth2/v2.0/authorize?')).toBe(true);
    expect(await portAnswer()).toBe('HTTP 404');
    expect(core.quit()).toBe(true);
    // rclone is told to end at once; the port is free within a moment, and the session folder is gone.
    await expectPortFree();
    expect(fs.existsSync(session.path)).toBe(false);
    expect(await core.stop()).toBe(true);
    expect(await portAnswer()).toBe('ECONNREFUSED');
    expect(lines).toEqual([]);
  });

  it('renews from the sign-in\'s own key at each opening, as Microsoft allows it', async () => {
    // An access that rclone takes as expired at once (expires_in 1): every call of rclone renews it, as after an hour.
    const microsoft = await fake({ expiresIn: 1, folders: { 'Unraid-Backup': [] } });
    const signIns = signInsAt(microsoft);
    const { signInId, loginUrl } = await signIns.start();
    // The page of the return is the test above; here only what follows it (a cut-off answer changes nothing).
    await comeBack(`code=GOOD&state=${encodeURIComponent(new URL(loginUrl).searchParams.get('state')!)}`);
    expect(await settled(signIns, signInId)).toEqual({ phase: 'signed_in', code: null });
    const file = signIns.configFileOf(signInId);
    const keyOf = (config: string): string => JSON.parse(parseConfig(fs.readFileSync(config, 'utf8')).ziel!.token!).refresh_token as string;
    const signInKey = keyOf(file);

    const restic = { repositoryId: async () => REPO_ID };
    const open = () => openTarget(
      { kind: 'onedrive', name: null, signInId, path: 'Unraid-Backup', secret: 'backup-passwort', repoId: null },
      { restic, rclone: rclone(), scanHostKeys: async () => '', session, rcloneOptions: [], cacheDir, signIns },
    );
    // The renewals of one opening: with expires_in 1 each new access is expired at once as well, so rclone may renew
    // more than once within one call; the first of them starts from the file it was given.
    const renewalsOf = async (opening: () => ReturnType<typeof open>) => {
      const before = microsoft.tokenRequests.length;
      const opened = await opening();
      return { opened, renewals: microsoft.tokenRequests.slice(before).filter((request) => request.grant === 'refresh_token') };
    };
    const { opened: first, renewals: firstRenewals } = await renewalsOf(open);
    const { opened: second, renewals: secondRenewals } = await renewalsOf(open);
    // Each opening renewed into its own copy, starting from the key of the sign-in's file, which it never wrote: the
    // second opening presents the same key as the first (Microsoft keeps an old key valid; Spec E8).
    expect(firstRenewals.length).toBeGreaterThanOrEqual(1);
    expect(secondRenewals.length).toBeGreaterThanOrEqual(1);
    expect(firstRenewals[0]!.refreshToken).toBe(signInKey);
    expect(secondRenewals[0]!.refreshToken).toBe(signInKey);
    expect(keyOf(file)).toBe(signInKey);
    expect(keyOf(path.join(session.path, first.id, 'rclone.conf'))).not.toBe(signInKey);
    expect(keyOf(path.join(session.path, second.id, 'rclone.conf'))).not.toBe(signInKey);
  });

  it('cannot open a second time after a renewal if Microsoft took only the newest key (a limit, not the documented way)', async () => {
    // Microsoft documents that an old key stays valid (Spec E8); were it not so, the copy of the first opening holds the
    // only valid key once rclone renewed, and a second opening from the sign-in's file is refused. Then the owner signs
    // in once more. The sign-in itself is never harmed.
    const microsoft = await fake({ mode: 'strict', expiresIn: 1, folders: { 'Unraid-Backup': [] } });
    const signIns = signInsAt(microsoft);
    const { signInId, loginUrl } = await signIns.start();
    // The page of the return is the test above; here only what follows it (a cut-off answer changes nothing).
    await comeBack(`code=GOOD&state=${encodeURIComponent(new URL(loginUrl).searchParams.get('state')!)}`);
    expect(await settled(signIns, signInId)).toEqual({ phase: 'signed_in', code: null });
    const open = () => openTarget(
      { kind: 'onedrive', name: null, signInId, path: 'Unraid-Backup', secret: 'backup-passwort', repoId: null },
      { restic: { repositoryId: async () => REPO_ID }, rclone: rclone(), scanHostKeys: async () => '', session, rcloneOptions: [], cacheDir, signIns },
    );
    await open();
    // rclone's own kind for the refusal (signin_expired) names it: the page asks him to sign in at Microsoft again.
    await expect(open()).rejects.toMatchObject({ code: 'signin_not_found' });
    expect(fs.existsSync(signIns.configFileOf(signInId))).toBe(true);
  });
});
