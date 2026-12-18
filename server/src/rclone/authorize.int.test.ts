import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { KILL_AFTER_MS, limitSignal, SIGN_IN_START_MS } from '../limits.ts';
import {
  AuthorizeError, type AuthorizeErrorKind, type AuthorizeHandle, authorizeBlob, isMicrosoftPage, RCLONE_AUTH_PORT,
  RCLONE_ONEDRIVE_CLIENT_ID, startAuthorize, tokenFromOutput,
} from './authorize.ts';
import { testRcloneBinary } from './test-binary.ts';
import { type FakeMicrosoft, type FakeMicrosoftOptions, startFakeMicrosoft } from './test-microsoft.test-helper.ts';

// The real `rclone authorize` 1.76.0 on its fixed port 127.0.0.1:53682 (Vitest project port-53682: one file after
// another, and no other file takes the port). With endpoints null rclone builds the redirect to Microsoft itself and
// nothing leaves the PC; with the stand-in for Microsoft (endpoints) rclone also exchanges the code there. Every
// rclone a test starts goes through `track` and is ended in afterEach, also when the test failed; afterEach then
// checks that the port is free. Codes and tokens are made up (GOOD, OLD; the stand-in hands out A1/R1).

const HOOK_TIMEOUT = 60_000;
const LIMIT = 60_000;
const MICROSOFT = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?';

/** The form rclone printed on stdout at success in probe O4 (made-up tokens A1/R1 of the stand-in). */
const O4_STDOUT = 'Paste the following into your remote machine --->\n'
  + 'eyJ0b2tlbiI6IntcImFjY2Vzc190b2tlblwiOlwiQTFcIixcInRva2VuX3R5cGVcIjpcIkJlYXJlclwiLFwicmVmcmVzaF90b2tlblwiOlwiUjFcIixcImV4'
  + 'cGlyeVwiOlwiMjAyNi0xMi0wMlQwMjowODozOC41NTk0MTM0KzAxOjAwXCIsXCJleHBpcmVzX2luXCI6MzYwMH0ifQ\n<---End paste\n';
const O4_TOKEN = '{"access_token":"A1","token_type":"Bearer","refresh_token":"R1","expiry":"2026-12-02T02:08:38.5594134+01:00",'
  + '"expires_in":3600}';
/** rclone's real redirect with the blob of authorizeBlob(null), probe O4 (p4-scopes.txt). */
const O4_PAGE = `${MICROSOFT}access_type=offline&client_id=b15665d9-eda6-4092-8539-0eec376afd59`
  + '&redirect_uri=http%3A%2F%2Flocalhost%3A53682%2F&response_type=code'
  + '&scope=Files.Read+Files.ReadWrite+Files.Read.All+Files.ReadWrite.All+offline_access&state=_EjbDzsqNuV8NMWfvf2szg';
const O4_STATE = '_EjbDzsqNuV8NMWfvf2szg';

/** What a GET on rclone's port gives: the status, or the error code (ECONNREFUSED once nothing listens). */
function get(url: string): Promise<{ status: number; body: string } | { error: string }> {
  return new Promise((resolve) => {
    const req = http.get(url, { agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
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
  for (let i = 0; i < 20; i++) {
    if ((await portAnswer()) === 'ECONNREFUSED') return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(await portAnswer()).toBe('ECONNREFUSED');
}

async function kindOf(promise: Promise<unknown>): Promise<AuthorizeErrorKind | string> {
  try {
    await promise;
    return 'resolved';
  } catch (err) {
    return err instanceof AuthorizeError ? err.kind : `not an AuthorizeError: ${String(err)}`;
  }
}

/**
 * Hands the code to rclone as the app does (OneDriveSignIns.tokenFor): rclone may end before its answer to the request
 * is read; the request then fails with 'ended', and the token tells how it went. Seen on a Windows PC under load
 * (14.12.2026, 2 of 9 runs of this file): rclone refused by Microsoft ends at once, and Windows drops the connection
 * with it.
 */
async function forwarded(handle: AuthorizeHandle, code: string): Promise<void> {
  try {
    await handle.forward(code);
  } catch (err) {
    if (!(err instanceof AuthorizeError) || err.kind !== 'ended') throw err;
  }
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected a rejection');
}

describe('rclone authorize, the real program on port 53682', { timeout: 30_000 }, () => {
  let binary: string;
  let tmp: string;
  let cacheDir: string;
  let children: ChildProcess[];
  let handles: AuthorizeHandle[];
  let fakes: FakeMicrosoft[];
  let pending: Promise<unknown>[];

  /** Starts rclone through the real spawn and keeps it, so that afterEach ends whatever a test left running. */
  const track = ((command: string, args: readonly string[], options: object) => {
    const child = spawn(command, args, options);
    children.push(child);
    return child;
  }) as typeof spawn;

  async function fake(options: FakeMicrosoftOptions = {}): Promise<FakeMicrosoft> {
    const started = await startFakeMicrosoft(options);
    fakes.push(started);
    return started;
  }

  async function start(opts: Partial<Parameters<typeof startAuthorize>[0]> = {}): Promise<AuthorizeHandle> {
    const promise = startAuthorize({ binary, cacheDir, endpoints: null, limitMs: LIMIT, spawnProcess: track, ...opts });
    pending.push(promise);
    const handle = await promise;
    handles.push(handle);
    pending.push(handle.token);
    return handle;
  }

  beforeAll(() => {
    binary = testRcloneBinary();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-authorize-'));
    cacheDir = path.join(tmp, 'cache');
    children = [];
    handles = [];
    fakes = [];
    pending = [];
    // A port held by someone else would make every test here fail for the wrong reason.
    expect(await portAnswer()).toBe('ECONNREFUSED');
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    await Promise.allSettled(handles.map((handle) => handle.stop()));
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.allSettled(children.map((child) => (child.exitCode !== null || child.signalCode !== null || child.pid === undefined
      ? Promise.resolve()
      : new Promise((resolve) => child.once('close', resolve)))));
    await Promise.allSettled(pending);
    await Promise.allSettled(fakes.map((f) => f.close()));
    fs.rmSync(tmp, { recursive: true, force: true });
    await expectPortFree();
  }, HOOK_TIMEOUT);

  it('starts a sign-in and hands out Microsoft\'s page with rclone\'s client and without SharePoint', async () => {
    const handle = await start();
    expect(handle.state).toMatch(/^[A-Za-z0-9_-]{1,100}$/);
    expect(handle.loginUrl.startsWith(MICROSOFT)).toBe(true);
    expect(handle.loginUrl).toContain('client_id=b15665d9-eda6-4092-8539-0eec376afd59');
    expect(handle.loginUrl).toContain('redirect_uri=http%3A%2F%2Flocalhost%3A53682%2F');
    expect(handle.loginUrl).toContain('scope=Files.Read+Files.ReadWrite+Files.Read.All+Files.ReadWrite.All+offline_access');
    expect(handle.loginUrl).not.toContain('Sites.Read.All');
    expect(handle.loginUrl).toContain(`state=${handle.state}`);
    // rclone still waits for the code; a stray request for another path does not end it (probe O1).
    expect(await portAnswer()).toBe('HTTP 404');

    await handle.stop();
    expect(await get(`http://127.0.0.1:${RCLONE_AUTH_PORT}/`)).toEqual({ error: 'ECONNREFUSED' });
    expect(await kindOf(handle.token)).toBe('cancelled');
  });

  it('forwards only code and state, rebuilt, to rclone\'s port', async () => {
    const microsoft = await fake();
    const handle = await start({ endpoints: microsoft.endpoints });
    expect(handle.loginUrl.startsWith(`${microsoft.endpoints.authUrl}?`)).toBe(true);

    await forwarded(handle, 'GOOD');
    const token = await handle.token;
    const parsed = JSON.parse(token) as Record<string, unknown>;
    expect(parsed.access_token).toBe('A1');
    expect(parsed.refresh_token).toBe('R1');
    expect(token).not.toMatch(/[\r\n]/);
    expect(microsoft.tokenRequests).toEqual([{ grant: 'authorization_code', refreshToken: null, code: 'GOOD' }]);
    // rclone has ended: nothing goes to the port a second time.
    expect(await kindOf(handle.forward('GOOD'))).toBe('ended');
    expect(microsoft.tokenRequests).toHaveLength(1);
    await expectPortFree();

    // Built anew from the two values: a code with & = # reaches Microsoft as one value, and no state slips in with it.
    const other = await fake();
    const second = await start({ endpoints: other.endpoints });
    await forwarded(second, 'GOOD&state=x#y');
    expect(await kindOf(second.token)).toBe('code_refused');
    expect(other.tokenRequests.map((request) => request.code)).toContain('GOOD&state=x#y');
  });

  it('answers a refused code without rclone\'s words', async () => {
    const microsoft = await fake();
    const handle = await start({ endpoints: microsoft.endpoints });
    await forwarded(handle, 'OLD');
    const err = await errorOf(handle.token);
    expect(err).toBeInstanceOf(AuthorizeError);
    expect((err as AuthorizeError).kind).toBe('code_refused');
    expect((err as AuthorizeError).message).toBe('rclone authorize: code_refused');
    expect((err as AuthorizeError).exitCode).toBe(2);
    expect((err as Error).cause).toBeUndefined();
    expect(`${String(err)} ${JSON.stringify(err)}`).not.toMatch(/AADSTS|invalid_grant|OLD/);
    expect(microsoft.tokenRequests.map((request) => request.code)).toContain('OLD');
  });

  it('names a refused client of rclone as client_refused', async () => {
    for (const refuse of ['invalid_client', 'unauthorized_client'] as const) {
      const microsoft = await fake({ refuse });
      const handle = await start({ endpoints: microsoft.endpoints });
      await forwarded(handle, 'GOOD');
      const err = await errorOf(handle.token);
      expect((err as AuthorizeError).kind, refuse).toBe('client_refused');
      expect((err as AuthorizeError).message).toBe('rclone authorize: client_refused');
      await expectPortFree();
    }
  });

  it('turns output it cannot read into ended, without a piece of it', () => {
    const wrapped = (inner: string): string => 'Paste the following into your remote machine --->\n'
      + `${Buffer.from(inner, 'utf8').toString('base64').replace(/=+$/, '')}\n<---End paste\n`;
    const unreadable = [
      'Paste the following into your remote machine --->\n%%%kein-base64%%%\n<---End paste\n',
      wrapped('{"token":"kein json"}'),
      wrapped('{"token":"{\\"access_token\\":\\"\\"}"}'),
      '',
      // More of the same kind: no token field, a token without refresh_token, no JSON at all, no markers.
      wrapped('{"tok":"x"}'),
      wrapped('{"token":"{\\"access_token\\":\\"A1\\",\\"refresh_token\\":\\"\\"}"}'),
      wrapped('kein json'),
      O4_STDOUT.replace('--->\n', '--->'),
    ];
    for (const stdout of unreadable) {
      let thrown: unknown = null;
      try {
        tokenFromOutput(stdout);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AuthorizeError);
      expect((thrown as AuthorizeError).kind).toBe('ended');
      expect((thrown as AuthorizeError).message).toBe('rclone authorize: ended');
      // Not the stack: its file paths (a checkout, a chunk's hash) could hold "A1" by chance. The error's own text:
      expect((thrown as Error).cause).toBeUndefined();
      expect(`${String(thrown)} ${JSON.stringify(thrown)}`).not.toMatch(/kein|%%%|Unexpected|position|A1/);
    }
    const line = tokenFromOutput(O4_STDOUT);
    expect(line).toBe(O4_TOKEN);
    expect((JSON.parse(line) as Record<string, unknown>).access_token).toBe('A1');
  });

  it('reports port_busy when another sign-in holds the port', async () => {
    const first = await start();
    const second = startAuthorize({ binary, cacheDir, endpoints: null, limitMs: LIMIT, spawnProcess: track });
    pending.push(second);
    const err = await errorOf(second);
    expect((err as AuthorizeError).kind).toBe('port_busy');
    expect((err as AuthorizeError).message).toBe('rclone authorize: port_busy');
    // The first one goes on waiting.
    expect(await portAnswer()).toBe('HTTP 404');
    await first.stop();
  });

  it('gives the port to at most one of two sign-ins started at the same moment, and tells the other port_busy', async () => {
    // Linux lets two programs bind the address while neither listens (SO_REUSEADDR) and refuses both when their
    // listen() calls meet: 5 of 400 pairs in the probe of 14.12.2026 (run 49273189815, both rclone said "listen:
    // address already in use"), and once in run 49258459402, where this test asked for exactly one winner. The app
    // never starts two at once (OneDriveSignIns ends the sign-in before). So: never two winners, every refusal says
    // port_busy, and of a few pairs one has a winner.
    let winners = 0;
    for (let pair = 0; pair < 5 && winners === 0; pair++) {
      const both = [
        startAuthorize({ binary, cacheDir, endpoints: null, limitMs: LIMIT, spawnProcess: track }),
        startAuthorize({ binary, cacheDir, endpoints: null, limitMs: LIMIT, spawnProcess: track }),
      ];
      pending.push(...both);
      const settled = await Promise.allSettled(both);
      for (const result of settled) {
        if (result.status === 'fulfilled') {
          handles.push(result.value);
          winners += 1;
        } else {
          expect(result.reason).toBeInstanceOf(AuthorizeError);
          expect((result.reason as AuthorizeError).kind).toBe('port_busy');
        }
      }
      expect(winners).toBeLessThanOrEqual(1);
      if (winners === 0) await expectPortFree();
    }
    expect(winners).toBe(1);
  });

  it('reports port_busy when another program holds the port', async () => {
    const holder = net.createServer();
    await new Promise<void>((resolve, reject) => {
      holder.once('error', reject);
      holder.listen(RCLONE_AUTH_PORT, '127.0.0.1', () => resolve());
    });
    try {
      expect(await kindOf(start())).toBe('port_busy');
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });

  it('ends rclone at the time limit and frees the port', async () => {
    const handle = await start({ limitMs: 1500 });
    expect(await kindOf(handle.token)).toBe('timed_out');
    expect(await get(`http://127.0.0.1:${RCLONE_AUTH_PORT}/`)).toEqual({ error: 'ECONNREFUSED' });
    expect(await kindOf(handle.forward('GOOD'))).toBe('ended');
  });

  it('ends rclone with cancelled or timed_out when the caller\'s signal aborts', async () => {
    const controller = new AbortController();
    const handle = await start({ signal: controller.signal });
    controller.abort();
    expect(await kindOf(handle.token)).toBe('cancelled');
    await expectPortFree();

    const limited = await start({ signal: limitSignal(1500) });
    expect(await kindOf(limited.token)).toBe('timed_out');
    await expectPortFree();

    // Aborted before the start: nothing is started.
    const before = children.length;
    expect(await kindOf(startAuthorize({ binary, cacheDir, endpoints: null, limitMs: LIMIT, signal: AbortSignal.abort(), spawnProcess: track })))
      .toBe('cancelled');
    expect(children).toHaveLength(before);
  });

  it('cancels a sign-in stopped during the exchange of the code', async () => {
    const microsoft = await fake({ delayMs: 3000 });
    const handle = await start({ endpoints: microsoft.endpoints });
    await handle.forward('GOOD');
    while (microsoft.tokenRequests.length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    // Once: a second forward while rclone exchanges the first code sends nothing.
    const twice = await errorOf(handle.forward('GOOD'));
    expect(twice).toBeInstanceOf(Error);
    expect(twice).not.toBeInstanceOf(AuthorizeError);
    await handle.stop();
    expect(await kindOf(handle.token)).toBe('cancelled');
    expect(await get(`http://127.0.0.1:${RCLONE_AUTH_PORT}/`)).toEqual({ error: 'ECONNREFUSED' });
    expect(microsoft.tokenRequests).toHaveLength(1);
  });

  it('reports ended when rclone ends by itself without a token', async () => {
    const handle = await start();
    // What a stray browser request without a code does: rclone ends with 2 (probe O1).
    const stray = await get(`http://127.0.0.1:${RCLONE_AUTH_PORT}/?state=${handle.state}`);
    // rclone answers 400 and ends. On Windows the connection can go with the program before the answer is read
    // (ECONNRESET, 1 of 20 runs of this file under load on 14.12.2026); what counts here is how the sign-in ends.
    if ('error' in stray) expect(stray.error).toBe('ECONNRESET');
    else expect(stray.status).toBe(400);
    const err = await errorOf(handle.token);
    expect((err as AuthorizeError).kind).toBe('ended');
    expect((err as AuthorizeError).exitCode).toBe(2);
    expect(await kindOf(handle.forward('GOOD'))).toBe('ended');
  });

  it('refuses a sign-in whose page asks for SharePoint as no_page', async () => {
    // rclone started without the blob asks for Sites.Read.All (probe O1): the page check must refuse it.
    const withoutBlob = ((command: string, args: readonly string[], options: object) =>
      track(command, args.filter((arg) => arg !== authorizeBlob(null)), options)) as typeof spawn;
    expect(await kindOf(start({ spawnProcess: withoutBlob }))).toBe('no_page');
    expect(children).toHaveLength(1);
    await expectPortFree();
  });

  it('reports not_installed when rclone is missing', async () => {
    expect(await kindOf(start({ binary: path.join(tmp, 'no-such-rclone') }))).toBe('not_installed');
  });

  it('keeps the token out of every argument, log line and error of a sign-in', async () => {
    const secrets = ['A1', 'R1', 'GOOD', 'OLD'];
    const calls: { args: readonly string[]; env: Record<string, string> }[] = [];
    const recording = ((command: string, args: readonly string[], options: { env: Record<string, string> }) => {
      calls.push({ args: [...args], env: { ...options.env } });
      return track(command, args, options);
    }) as unknown as typeof spawn;
    const printed: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(' ')); }));
    const errors: string[] = [];
    try {
      const good = await fake();
      const success = await start({ endpoints: good.endpoints, spawnProcess: recording });
      await forwarded(success, 'GOOD');
      expect(JSON.parse(await success.token)).toMatchObject({ access_token: 'A1', refresh_token: 'R1' });

      const old = await fake();
      const refused = await start({ endpoints: old.endpoints, spawnProcess: recording });
      await forwarded(refused, 'OLD');
      const err = await errorOf(refused.token);
      expect((err as AuthorizeError).kind).toBe('code_refused');
      errors.push((err as Error).message, String(err), JSON.stringify(err));
      errors.push(String(await errorOf(refused.forward('OLD'))));

      expect(calls.map((call) => call.args)).toEqual([
        ['authorize', 'onedrive', authorizeBlob(good.endpoints), '--auth-no-open-browser'],
        ['authorize', 'onedrive', authorizeBlob(old.endpoints), '--auth-no-open-browser'],
      ]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(printed).toEqual([]);
    for (const call of calls) {
      expect(call.env.RCLONE_CONFIG).toBe('');
      expect(call.env.RCLONE_CACHE_DIR).toBe(cacheDir);
      expect(Object.keys(call.env).filter((key) => key.toUpperCase().startsWith('RCLONE_')).sort())
        .toEqual(['RCLONE_CACHE_DIR', 'RCLONE_CONFIG']);
    }
    // Searched: every argument, the blob decoded (a secret put into it would be Base64 there, and its Base64 text can
    // hold "A1" by chance: port 50050 gives ...MTo1MDA1MC...), and every error. Only text that cannot hold a secret by
    // chance: the decoded blob is lowercase JSON with 127.0.0.1 and port digits, every secret has a capital letter,
    // and the errors are the module's fixed words. rclone's variables are pinned above (the cache folder's random name
    // could hold "A1" by chance, so it is not searched).
    const decoded = (args: readonly string[]): string[] =>
      args.map((arg, index) => (index === 2 ? Buffer.from(arg, 'base64').toString('utf8') : arg));
    const seen = JSON.stringify(calls.map((call) => decoded(call.args))) + errors.join('\n');
    // The blob was searched decoded, not as Base64 text.
    expect(seen).toContain('disable_site_permission');
    for (const secret of secrets) expect(seen.includes(secret), secret).toBe(false);
  });

  it('shows rclone the page of a template after the return', async () => {
    const templateFile = path.join(tmp, 'page.html');
    fs.writeFileSync(templateFile, '{{ if .OK }}geklappt-OK{{ else }}nicht-OK{{ end }}');
    const args: string[][] = [];
    const recording = ((command: string, given: readonly string[], options: object) => {
      args.push([...given]);
      return track(command, given, options);
    }) as typeof spawn;
    const microsoft = await fake();
    const handle = await start({ endpoints: microsoft.endpoints, templateFile, spawnProcess: recording });
    expect(args).toEqual([['authorize', 'onedrive', authorizeBlob(microsoft.endpoints), '--auth-no-open-browser', '--template', templateFile]]);
    // As the browser on the same PC does it (the program, Spec E16): the code reaches rclone directly.
    const page = await get(`http://127.0.0.1:${RCLONE_AUTH_PORT}/?code=GOOD&state=${handle.state}`);
    expect(page).toMatchObject({ status: 200 });
    expect((page as { body: string }).body).toContain('geklappt-OK');
    expect(JSON.parse(await handle.token)).toMatchObject({ access_token: 'A1' });
  });

  it('refuses a sign-in whose page is not Microsoft\'s', async () => {
    const swap = (from: string, to: string): string => {
      expect(O4_PAGE).toContain(from);
      return O4_PAGE.replace(from, to);
    };
    const refused: [string, string][] = [
      ['another host', swap('https://login.microsoftonline.com/', 'https://login.microsoftonline.com.example.org/')],
      ['another host, same start', swap('https://login.microsoftonline.com/', 'https://login.example.org/')],
      ['http instead of https', swap('https://', 'http://')],
      ['another path', swap('/common/oauth2/v2.0/authorize?', '/consumers/oauth2/v2.0/authorize?')],
      ['a foreign client_id', swap(RCLONE_ONEDRIVE_CLIENT_ID, '00000000-0000-0000-0000-000000000000')],
      ['no client_id', swap(`client_id=${RCLONE_ONEDRIVE_CLIENT_ID}&`, '')],
      ['two client_ids', swap(`client_id=${RCLONE_ONEDRIVE_CLIENT_ID}`, `client_id=${RCLONE_ONEDRIVE_CLIENT_ID}&client_id=x`)],
      ['a foreign redirect_uri', swap('localhost%3A53682', 'localhost%3A53683')],
      ['a redirect_uri elsewhere', swap('http%3A%2F%2Flocalhost%3A53682%2F', 'https%3A%2F%2Fexample.org%2F')],
      ['a foreign state', swap(`state=${O4_STATE}`, 'state=AAAAAAAAAAAAAAAAAAAAAA')],
      ['no scope', swap('&scope=Files.Read+Files.ReadWrite+Files.Read.All+Files.ReadWrite.All+offline_access', '')],
      ['a scope with Sites.Read.All', swap('Files.ReadWrite.All+offline_access', 'Files.ReadWrite.All+Sites.Read.All+offline_access')],
      ['a space in it', swap('response_type=code', 'response_type=co de')],
    ];
    for (const [what, url] of refused) expect(isMicrosoftPage(url, O4_STATE, null), what).toBe(false);
    expect(isMicrosoftPage(O4_PAGE, O4_STATE, null)).toBe(true);
    expect(isMicrosoftPage(O4_PAGE, 'AAAAAAAAAAAAAAAAAAAAAA', null)).toBe(false);

    // With the stand-in: its address, and only with endpoints given.
    const endpoints = { authUrl: 'http://127.0.0.1:50123/authorize', tokenUrl: 'http://127.0.0.1:50123/token', apiUrl: 'http://127.0.0.1:50123/_api' };
    const standIn = O4_PAGE.replace(MICROSOFT, `${endpoints.authUrl}?`);
    expect(isMicrosoftPage(standIn, O4_STATE, endpoints)).toBe(true);
    expect(isMicrosoftPage(standIn, O4_STATE, null)).toBe(false);
    expect(isMicrosoftPage(O4_PAGE, O4_STATE, endpoints)).toBe(false);
  });

  it('ends rclone when the process that started it exits', async () => {
    // A Node process of its own starts a sign-in and exits as the app would on a crash. Under Windows the system
    // ends the child with it anyway (probe O5); under Linux only the module's exit hook does.
    const moduleUrl = pathToFileURL(path.join(import.meta.dirname, 'authorize.ts')).href;
    const script = [
      `const { startAuthorize } = await import(${JSON.stringify(moduleUrl)});`,
      "const { spawn } = await import('node:child_process');",
      'let pid = null;',
      'const spawnProcess = (...args) => { const child = spawn(...args); pid = child.pid; return child; };',
      `await startAuthorize({ binary: ${JSON.stringify(binary)}, cacheDir: ${JSON.stringify(cacheDir)}, endpoints: null, limitMs: 60000, spawnProcess });`,
      "process.stdout.write('ready ' + pid + '\\n');",
      'process.exit(3);',
    ].join('\n');
    const parent = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.push(parent);
    let out = '';
    let err = '';
    parent.stdout!.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
    parent.stderr!.on('data', (chunk: Buffer) => { err += chunk.toString('utf8'); });
    const code = await new Promise((resolve) => parent.once('close', resolve));
    const pid = Number(/^ready (\d+)$/m.exec(out)?.[1]);
    let freed = false;
    try {
      // Node may print a warning on stderr (type stripping of the imported .ts); its exit code is what counts.
      expect(code, err).toBe(3);
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
      await expectPortFree();
      freed = true;
    } finally {
      // Should it have stayed (the hook failed), it must not outlive the test. Only then: a pid of an ended process
      // may already belong to another one.
      if (!freed && Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Gone, as it should be.
        }
      }
    }
  });
});

/** A stand-in for a child process that never prints the link and, as asked, ignores SIGTERM. */
class SilentChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = null;
  readonly pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly signals: string[] = [];
  private readonly ignore: readonly string[];

  constructor(ignore: readonly string[]) {
    super();
    this.ignore = ignore;
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal);
    if (!this.ignore.includes(signal)) {
      this.signalCode = signal;
      setImmediate(() => {
        this.stdout.end();
        this.stderr.end();
        this.emit('exit', null, signal);
        this.emit('close', null, signal);
      });
    }
    return true;
  }
}

describe('rclone authorize, its limits without rclone', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function startSilent(child: SilentChild): Promise<AuthorizeHandle> {
    const spawnProcess = (() => child) as unknown as typeof spawn;
    return startAuthorize({ binary: 'rclone', cacheDir: os.tmpdir(), endpoints: null, limitMs: 900_000, spawnProcess });
  }

  it('gives up a sign-in whose page does not come within SIGN_IN_START_MS', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const child = new SilentChild([]);
    const started = startSilent(child);
    const kind = kindOf(started);
    await vi.advanceTimersByTimeAsync(SIGN_IN_START_MS - 1);
    expect(child.signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.signals).toEqual(['SIGTERM']);
    vi.useRealTimers();
    expect(await kind).toBe('no_page');
  });

  it('kills rclone KILL_AFTER_MS after a SIGTERM it ignores', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const child = new SilentChild(['SIGTERM']);
    const kind = kindOf(startSilent(child));
    await vi.advanceTimersByTimeAsync(SIGN_IN_START_MS);
    expect(child.signals).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(KILL_AFTER_MS - 1);
    expect(child.signals).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    vi.useRealTimers();
    expect(await kind).toBe('no_page');
  });

  it('settles a sign-in whose rclone outlives SIGKILL, KILL_AFTER_MS later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const child = new SilentChild(['SIGTERM', 'SIGKILL']);
    let settled = false;
    const kind = kindOf(startSilent(child)).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(SIGN_IN_START_MS + KILL_AFTER_MS);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    await vi.advanceTimersByTimeAsync(KILL_AFTER_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    expect(await kind).toBe('no_page');
  });
});
