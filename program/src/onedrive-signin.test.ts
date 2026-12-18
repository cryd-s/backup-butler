import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ONEDRIVE_DRIVE_MS, SIGN_IN_MS } from '../../server/src/limits.ts';
import { AuthorizeError, type AuthorizeErrorKind, type AuthorizeHandle, type startAuthorize } from '../../server/src/rclone/authorize.ts';
import { type ConfigQuestion, RcloneError } from '../../server/src/rclone/client.ts';
import { parseConfig } from '../../server/src/rclone/config.ts';
import { html, ProgramSignIns, signInPageTemplate } from './onedrive-signin.ts';
import { OpenError } from './open-target.ts';
import { SessionDir } from './session-dir.ts';
import { textsFor } from './texts.ts';

// The program's own lines in German: no test depends on the language of the machine.
const texts = textsFor('de');

// The sign-in of the program with a stand-in for `rclone authorize` (onedrive-signin.int.test.ts runs the real one) and
// for rclone's questions about the drive. The access is made up but has the form of a real one; a test asserts that it
// never leaves the session folder.

const ACCESS = 'made-up/OneDrive.EXAMPLE-ACCESS';
const RENEWAL = 'made-up.OneDrive!EXAMPLE-RENEWAL$$';
const TOKEN = JSON.stringify({ access_token: ACCESS, token_type: 'Bearer', refresh_token: RENEWAL, expiry: '2026-12-02T12:00:00Z' });
const PAGE = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=b15665d9-eda6-4092-8539-0eec376afd59&state=';

/** One start of the stand-in for `rclone authorize`, steered by the test. */
interface Started {
  opts: Parameters<typeof startAuthorize>[0];
  handle: AuthorizeHandle;
  /** rclone printed the access and ended. */
  give(token: string): void;
  /** rclone ended with `kind`. */
  end(kind: AuthorizeErrorKind): void;
  stopped: boolean;
}

let base: string;
let session: SessionDir;
let cacheDir: string;
let lines: string[];
let starts: Started[];
/** What the next start of the stand-in does instead of handing out a page. */
let refuseNext: AuthorizeError | null;

const fakeAuthorize = ((opts: Parameters<typeof startAuthorize>[0]): Promise<AuthorizeHandle> => {
  if (refuseNext !== null) {
    const refusal = refuseNext;
    refuseNext = null;
    return Promise.reject(refusal);
  }
  let give!: (token: string) => void;
  let fail!: (err: AuthorizeError) => void;
  const token = new Promise<string>((resolve, reject) => {
    give = resolve;
    fail = reject;
  });
  token.catch(() => {});
  const state = `s${starts.length}`;
  const started: Started = {
    opts,
    stopped: false,
    give,
    end: (kind) => fail(new AuthorizeError(kind, 1)),
    handle: {
      loginUrl: `${PAGE}${state}`,
      state,
      token,
      forward: vi.fn(async () => {}),
      stop: vi.fn(async () => {
        started.stopped = true;
        fail(new AuthorizeError('cancelled'));
        await token.catch(() => {});
      }),
    },
  };
  // As the real one: a cancel of the caller ends rclone.
  opts.signal?.addEventListener('abort', () => {
    started.stopped = true;
    fail(new AuthorizeError('cancelled'));
  }, { once: true });
  starts.push(started);
  return Promise.resolve(started.handle);
}) as typeof startAuthorize;

/** rclone's three questions about the drive (Spec E6); at the last answer it writes drive_id and drive_type, as rclone does. */
function fakeRclone(fail: Error | null = null) {
  const calls: { file: string; state: string; result: string }[] = [];
  return {
    calls,
    rclone: {
      configUpdate: vi.fn(async (file: string, state: string, result: string): Promise<ConfigQuestion> => {
        calls.push({ file, state, result });
        if (fail !== null) throw fail;
        if (state === 'choose_type_done') {
          return { state: 'driveid_final', option: { name: 'config_driveid', choices: [{ value: 'abc123', help: 'OneDrive (personal)' }] }, error: '' };
        }
        if (state === 'driveid_final') return { state: 'driveid_final_end', option: null, error: '' };
        fs.appendFileSync(file, 'drive_id = abc123\ndrive_type = personal\n');
        return { state: '', option: null, error: '' };
      }),
    },
  };
}

function signIns(rclone = fakeRclone().rclone): ProgramSignIns {
  return new ProgramSignIns({
    binary: 'rclone', cacheDir, session, rclone, log: (line) => lines.push(line), startAuthorize: fakeAuthorize,
  });
}

/** Until the promise queue is empty: the work after the token is a few awaits. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

function folders(): string[] {
  return fs.readdirSync(session.path).filter((name) => name !== 'pid').sort();
}

async function openError(call: () => unknown): Promise<OpenError> {
  const error = await Promise.resolve().then(call).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(OpenError);
  return error as OpenError;
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-signin-'));
  session = SessionDir.create(base, process.pid);
  cacheDir = path.join(base, 'cache');
  lines = [];
  starts = [];
  refuseNext = null;
});

afterEach(() => {
  session.removeSync();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('ProgramSignIns', () => {
  it('reports waiting, then signed_in once the token and the drive are there', async () => {
    const { rclone, calls } = fakeRclone();
    const signins = signIns(rclone);
    const { signInId, loginUrl } = await signins.start();
    expect(signInId).toMatch(/^[0-9a-f]{16}$/);
    expect(loginUrl).toBe(`${PAGE}s0`);
    // The page of the return lies in the sign-in's folder; the limit of the whole sign-in is SIGN_IN_MS.
    expect(starts[0]!.opts).toMatchObject({
      binary: 'rclone', endpoints: null, limitMs: SIGN_IN_MS, templateFile: path.join(session.path, signInId, 'signin-page.html'),
    });
    expect(fs.readFileSync(starts[0]!.opts.templateFile!, 'utf8')).toBe(signInPageTemplate());
    expect(signins.state(signInId)).toEqual({ phase: 'waiting', code: null });
    expect((await openError(() => signins.configFileOf(signInId))).code).toBe('signin_not_found');

    starts[0]!.give(TOKEN);
    await settle();
    expect(signins.state(signInId)).toEqual({ phase: 'signed_in', code: null });
    const file = signins.configFileOf(signInId);
    expect(file).toBe(path.join(session.path, signInId, 'rclone.conf'));
    expect(parseConfig(fs.readFileSync(file, 'utf8')).ziel).toEqual({
      type: 'onedrive', token: TOKEN, disable_site_permission: 'true', hard_delete: 'true', drive_id: 'abc123', drive_type: 'personal',
    });
    // rclone's own three questions, on the sign-in's file.
    expect(calls).toEqual([
      { file, state: 'choose_type_done', result: 'onedrive' },
      { file, state: 'driveid_final', result: 'abc123' },
      { file, state: 'driveid_final_end', result: 'true' },
    ]);
    expect(lines).toEqual([]);
    // An id nobody gave out.
    expect(signins.state('0123456789abcdef')).toEqual({ phase: 'failed', code: 'signin_not_found' });
  });

  it('reports failed with the code of rclone\'s end', async () => {
    const cases: [AuthorizeErrorKind, string][] = [
      ['port_busy', 'signin_port_busy'],
      ['code_refused', 'signin_code_refused'],
      ['timed_out', 'signin_timed_out'],
      ['client_refused', 'signin_failed'],
      ['ended', 'signin_failed'],
      ['no_page', 'signin_failed'],
      ['not_installed', 'signin_failed'],
    ];
    const signins = signIns();
    for (const [kind, code] of cases) {
      lines.length = 0;
      const { signInId } = await signins.start();
      starts.at(-1)!.end(kind);
      await settle();
      expect(signins.state(signInId), kind).toEqual({ phase: 'failed', code });
      expect(lines, kind).toEqual([texts.signInFailed(kind)]);
      // Nothing of a failed sign-in is kept.
      expect((await openError(() => signins.configFileOf(signInId))).code).toBe('signin_not_found');
      expect(fs.existsSync(path.join(session.path, signInId))).toBe(false);
    }

    // The questions about the drive: rclone fails, or the account has no drive the app can use.
    const failing: [Error, string, string][] = [
      [new RcloneError('rclone config', 'other', 1, `failed: ${ACCESS}`), 'signin_failed', 'drive_other'],
      [new RcloneError('rclone config', 'timed_out', null, '', ONEDRIVE_DRIVE_MS), 'signin_failed', 'drive_timed_out'],
    ];
    for (const [thrown, code, kind] of failing) {
      lines.length = 0;
      const drives = signIns(fakeRclone(thrown).rclone);
      const { signInId } = await drives.start();
      starts.at(-1)!.give(TOKEN);
      await settle();
      expect(drives.state(signInId), kind).toEqual({ phase: 'failed', code });
      expect(lines, kind).toEqual([texts.signInFailed(kind)]);
      expect(fs.existsSync(path.join(session.path, signInId)), kind).toBe(false);
      await drives.stop();
    }
    lines.length = 0;
    const none = signIns({
      configUpdate: vi.fn(async (): Promise<ConfigQuestion> => ({ state: 'choose_type', option: null, error: 'No drives found' })),
    });
    const noDrive = await none.start();
    starts.at(-1)!.give(TOKEN);
    await settle();
    expect(none.state(noDrive.signInId)).toEqual({ phase: 'failed', code: 'onedrive_no_drive' });
    expect(lines).toEqual([texts.signInFailed('onedrive_no_drive')]);

    // Several drives it cannot tell apart: the numbers of the list stand behind the code, and no name.
    lines.length = 0;
    const several = signIns({
      configUpdate: vi.fn(async (): Promise<ConfigQuestion> => ({
        state: 'driveid_final',
        option: {
          name: 'config_driveid',
          choices: [
            { value: 'abc123', help: 'Dateien von Erika (personal)' }, { value: 'def456', help: 'Archiv (personal)' },
            { value: 'odc456', help: 'ODCMetadataArchive (personal)' },
          ],
        },
        error: '',
      })),
    });
    const unclear = await several.start();
    starts.at(-1)!.give(TOKEN);
    await settle();
    expect(several.state(unclear.signInId)).toEqual({ phase: 'failed', code: 'onedrive_no_drive' });
    expect(lines).toEqual([texts.signInFailed('onedrive_no_drive (drives 3, own 3, onedrive 0, hidden 1)')]);
    await several.stop();

    // A sign-in that does not even start answers its code at once, with its line.
    lines.length = 0;
    refuseNext = new AuthorizeError('port_busy', 1);
    const refused = await openError(() => signins.start());
    expect(refused.code).toBe('signin_port_busy');
    expect(lines).toEqual([texts.signInFailed('port_busy')]);
    expect(folders().filter((name) => fs.existsSync(path.join(session.path, name, 'signin-page.html')))).toEqual([]);
  });

  it('keeps the sign-in of the program in its session folder only', async () => {
    const signins = signIns();
    const { signInId } = await signins.start();
    starts[0]!.give(TOKEN);
    await settle();
    const file = signins.configFileOf(signInId);
    expect(path.dirname(file)).toBe(path.join(session.path, signInId));
    expect(fs.readFileSync(file, 'utf8')).toContain(ACCESS);
    // rclone's cache is no place for it, and nothing of it is in an argument, a line or an answer.
    expect(starts[0]!.opts.cacheDir.startsWith(cacheDir)).toBe(true);
    const cached = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir, { recursive: true }) : [];
    expect(cached).toEqual([]);
    const said = JSON.stringify([starts[0]!.opts, lines, signins.state(signInId)]);
    for (const secret of [ACCESS, RENEWAL]) expect(said).not.toContain(secret);
    // Everything of the sign-in lies under its id in the session folder, nowhere else in it.
    const everywhere = fs.readdirSync(session.path, { recursive: true }).map(String)
      .filter((name) => fs.statSync(path.join(session.path, name)).isFile() && fs.readFileSync(path.join(session.path, name), 'utf8').includes(ACCESS));
    expect(everywhere).toEqual([path.join(signInId, 'rclone.conf')]);
    // A failed one leaves no access behind.
    const failing = signIns(fakeRclone(new RcloneError('rclone config', 'other', 1, '')).rclone);
    const second = await failing.start();
    starts[1]!.give(TOKEN);
    await settle();
    expect(failing.state(second.signInId).phase).toBe('failed');
    expect(fs.existsSync(path.join(session.path, second.signInId))).toBe(false);
  });

  it('ends the old rclone at a new sign-in and keeps the old folder', async () => {
    const signins = signIns();
    const first = await signins.start();
    const firstFolder = path.join(session.path, first.signInId);
    expect(fs.existsSync(firstFolder)).toBe(true);
    const second = await signins.start();
    // The first rclone ended before the second started; the first id says so, and nothing is logged for it.
    expect(starts[0]!.stopped).toBe(true);
    expect(starts[1]!.stopped).toBe(false);
    expect(second.signInId).not.toBe(first.signInId);
    expect(signins.state(first.signInId)).toEqual({ phase: 'failed', code: 'signin_not_found' });
    expect(signins.state(second.signInId)).toEqual({ phase: 'waiting', code: null });
    expect(lines).toEqual([]);
    // F1: the folder of the old one stays until drop (or the end of the program).
    expect(fs.existsSync(firstFolder)).toBe(true);
    await signins.drop(first.signInId);
    expect(fs.existsSync(firstFolder)).toBe(false);
    expect(starts[1]!.stopped).toBe(false);

    // A finished sign-in has no rclone left: a new start leaves it usable, with its file.
    starts[1]!.give(TOKEN);
    await settle();
    const file = signins.configFileOf(second.signInId);
    const third = await signins.start();
    expect(signins.state(second.signInId)).toEqual({ phase: 'signed_in', code: null });
    expect(signins.configFileOf(second.signInId)).toBe(file);
    expect(fs.existsSync(file)).toBe(true);

    // drop ends a waiting one and removes its folder; stop ends every rclone and starts no new one.
    await signins.drop(third.signInId);
    expect(starts[2]!.stopped).toBe(true);
    expect(fs.existsSync(path.join(session.path, third.signInId))).toBe(false);
    expect(signins.state(third.signInId)).toEqual({ phase: 'failed', code: 'signin_not_found' });
    const fourth = await signins.start();
    await signins.stop();
    expect(starts[3]!.stopped).toBe(true);
    expect(signins.state(fourth.signInId)).toEqual({ phase: 'failed', code: 'signin_not_found' });
    expect((await openError(() => signins.start())).code).toBe('signin_failed');
    expect(starts).toHaveLength(4);
    expect(lines).toEqual([]);
  });

  it('ends the first rclone even while it is still starting', async () => {
    let calls = 0;
    // The first rclone has not named its page yet; a cancel ends it as the real one does.
    const slowFirst = ((opts: Parameters<typeof startAuthorize>[0]) => {
      calls += 1;
      if (calls > 1) return fakeAuthorize(opts);
      return new Promise<AuthorizeHandle>((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => reject(new AuthorizeError('cancelled')), { once: true });
      });
    }) as typeof startAuthorize;
    const signins = new ProgramSignIns({
      binary: 'rclone', cacheDir, session, rclone: fakeRclone().rclone, log: (line) => lines.push(line), startAuthorize: slowFirst,
    });
    const first = signins.start().then(() => null, (e: unknown) => e);
    await settle();
    const second = await signins.start();
    expect(((await first) as OpenError).code).toBe('signin_not_found');
    expect(calls).toBe(2);
    expect(signins.state(second.signInId)).toEqual({ phase: 'waiting', code: null });
    expect(lines).toEqual([]);
    await signins.stop();
  });

  /**
   * A stand-in whose rclone ends a while after it is told to (as the real one: SIGTERM, then the process goes, then the
   * port is free). `running` counts the rclone that have not ended yet; `most` the most at any time.
   */
  function lateEnding(endMs = 30) {
    const seen = { calls: 0, running: 0, most: 0 };
    const start = ((opts: Parameters<typeof startAuthorize>[0]): Promise<AuthorizeHandle> => {
      seen.calls += 1;
      seen.running += 1;
      seen.most = Math.max(seen.most, seen.running);
      let fail!: (err: AuthorizeError) => void;
      const token = new Promise<string>((_resolve, reject) => {
        fail = reject;
      });
      token.catch(() => {});
      let ending = false;
      const end = (): void => {
        if (ending) return;
        ending = true;
        setTimeout(() => {
          seen.running -= 1;
          fail(new AuthorizeError('cancelled'));
        }, endMs);
      };
      opts.signal?.addEventListener('abort', end, { once: true });
      const state = `late${seen.calls}`;
      return Promise.resolve({
        loginUrl: `${PAGE}${state}`, state, token, forward: vi.fn(async () => {}),
        stop: vi.fn(async () => {
          end();
          await token.catch(() => {});
        }),
      });
    }) as typeof startAuthorize;
    const signins = new ProgramSignIns({
      binary: 'rclone', cacheDir, session, rclone: fakeRclone().rclone, log: (line) => lines.push(line), startAuthorize: start,
    });
    return { seen, signins };
  }

  it('waits until the old rclone has ended before it starts the next', async () => {
    const { seen, signins } = lateEnding();
    const first = await signins.start();
    const second = await signins.start();
    // The port 53682 exists once: the second rclone starts only once the first is gone.
    expect(seen).toEqual({ calls: 2, running: 1, most: 1 });
    expect(signins.state(first.signInId)).toEqual({ phase: 'failed', code: 'signin_not_found' });
    expect(signins.state(second.signInId)).toEqual({ phase: 'waiting', code: null });
    await signins.stop();
    expect(seen.running).toBe(0);
    expect(lines).toEqual([]);
  });

  it('starts one after the other when starts come at the same moment', async () => {
    // Two at once: the first is ended, the second works.
    const two = lateEnding();
    const [a, b] = await Promise.all([two.signins.start(), two.signins.start()]);
    expect(two.seen.most).toBe(1);
    expect(two.signins.state(a.signInId)).toEqual({ phase: 'failed', code: 'signin_not_found' });
    expect(two.signins.state(b.signInId)).toEqual({ phase: 'waiting', code: null });
    await two.signins.stop();

    // Three at once: never two rclone at a time, and the last one works.
    const three = lateEnding();
    const answers = await Promise.all([three.signins.start(), three.signins.start(), three.signins.start()]);
    expect(three.seen.most).toBe(1);
    expect(answers.map((answer) => three.signins.state(answer.signInId))).toEqual([
      { phase: 'failed', code: 'signin_not_found' }, { phase: 'failed', code: 'signin_not_found' }, { phase: 'waiting', code: null },
    ]);
    await three.signins.stop();
    expect(three.seen.running).toBe(0);

    // stop while a start waits: everything ends, and the waiting start starts no rclone.
    const stopped = lateEnding();
    const running = await stopped.signins.start();
    const waiting = stopped.signins.start().then(() => 'started', (e: unknown) => (e as OpenError).code);
    await stopped.signins.stop();
    expect(await waiting).toBe('signin_failed');
    expect(stopped.seen).toMatchObject({ calls: 1, running: 0 });
    expect(stopped.signins.state(running.signInId)).toEqual({ phase: 'failed', code: 'signin_not_found' });

    // drop of the running one while the next waits: the next starts once it is gone.
    const dropped = lateEnding();
    const old = await dropped.signins.start();
    const next = dropped.signins.start();
    await dropped.signins.drop(old.signInId);
    const started = await next;
    expect(dropped.seen).toMatchObject({ calls: 2, running: 1, most: 1 });
    expect(dropped.signins.state(started.signInId)).toEqual({ phase: 'waiting', code: null });
    await dropped.signins.stop();
    expect(lines).toEqual([]);
  });

  it('writes a line into the text window when a sign-in cannot write its page, and answers as before', async () => {
    // The page says „Im Textfenster des Programms steht …": there must be a line, naming the kind only.
    const write = vi.spyOn(session, 'writeSecret').mockImplementation(() => {
      throw new Error(`EACCES: permission denied, open '${path.join(session.path, 'geheim-123')}'`);
    });
    const signins = signIns();
    const refused = await openError(() => signins.start());
    expect(refused.code).toBe('internal_error');
    expect(write).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([texts.signInFailed('ended')]);
    expect(lines.join('\n')).not.toContain('geheim-123');
    // No rclone was started, and nothing of the sign-in is left.
    expect(starts).toEqual([]);
    expect(folders()).toEqual([]);
    await signins.stop();
  });

  it('waits at stop also for the rclone of a sign-in that was dropped a moment before', async () => {
    const { seen, signins } = lateEnding();
    const { signInId } = await signins.start();
    const dropping = signins.drop(signInId);
    // The program ends right after the drop: the rclone dropped is still ending.
    await signins.stop();
    expect(seen.running).toBe(0);
    await dropping;
    expect(seen).toMatchObject({ calls: 1, running: 0 });
    expect(lines).toEqual([]);
  });

  it('writes the sentences into the page as text, never as markup', () => {
    expect(html('a & <b>')).toBe('a &amp; &lt;b&gt;');
    expect(html('&amp;')).toBe('&amp;amp;');
  });

  it('writes the page after the return with the sentences of texts.ts', () => {
    const page = signInPageTemplate();
    expect(page).toBe(
      `<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><title>${texts.signInPage.title}</title></head>`
        + `<body><p>{{ if .OK }}${texts.signInPage.ok}{{ else }}${texts.signInPage.failed}{{ end }}</p></body></html>`,
    );
    // The page never shows what rclone gives it besides OK (the code, Microsoft's words).
    expect(page.match(/\{\{[^}]*\}\}/g)).toEqual(['{{ if .OK }}', '{{ else }}', '{{ end }}']);
  });

  it('carries the language of its sentences in the page, in English too', () => {
    const en = textsFor('en');
    const page = signInPageTemplate(en);
    expect(page).toContain('<html lang="en">');
    expect(page).toContain(`<title>${en.signInPage.title}</title>`);
    expect(page).toContain(html(en.signInPage.ok));
    expect(page).toContain(html(en.signInPage.failed));
    expect(page).not.toContain('lang="de"');
    expect(page.match(/\{\{[^}]*\}\}/g)).toEqual(['{{ if .OK }}', '{{ else }}', '{{ end }}']);
  });
});
