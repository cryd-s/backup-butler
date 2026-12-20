import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIGN_IN_MS } from '../limits.ts';
import { AuthorizeError, type AuthorizeErrorKind, type AuthorizeHandle, type startAuthorize } from '../rclone/authorize.ts';
import { abortedError, type ConfigQuestion, type RcloneClient, RcloneError } from '../rclone/client.ts';
import { parseConfig, REMOTE } from '../rclone/config.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { OneDriveSignIns, type OneDriveSignInsDeps, SignInError, type SignInErrorCode } from './onedrive-signins.ts';

// OneDriveSignIns with a stand-in for `rclone authorize` (the dep startAuthorize) and for rclone's questions for the
// drive (configUpdate); the folders under secrets/tmp are real. Times that strike run on fake timers (setTimeout and
// clearTimeout only); afterEach closes the sign-ins first, so no fake or real timer and no pending promise outlives a
// test. Made-up values: the stand-in hands out the access A1/R1 for the code GOOD and refuses every other code.

type StartOptions = Parameters<typeof startAuthorize>[0];

const TOKEN = '{"access_token":"A1","token_type":"Bearer","refresh_token":"R1","expiry":"2026-12-02T03:00:00Z"}';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SMALL = { signInMs: 1000, exchangeMs: 500, keepMs: 2000, driveMs: 400 };

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** Every microtask and every pending I/O callback before it (setImmediate is never faked here). */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** The address of the error page after the sign-in, as the owner pastes it. */
function back(state: string, code = 'GOOD'): string {
  return `http://localhost:53682/?code=${code}&state=${state}`;
}

/** A stand-in for the handle of `rclone authorize`, with rclone's rules: forward once, stop waits for the end. */
class FakeHandle implements AuthorizeHandle {
  readonly loginUrl: string;
  readonly state: string;
  readonly token: Promise<string>;
  readonly forwards: string[] = [];
  stops = 0;
  running = true;
  /** What a forward does: the token comes (code GOOD; any other is refused), it hangs, no token comes, or rclone ends so. */
  answer: 'token' | 'hang' | 'no-token' | AuthorizeErrorKind = 'token';
  /** stop() waits for it, as for an rclone that takes its time to end. */
  stopGate: Promise<void> = Promise.resolve();
  private readonly n: number;
  private readonly events: string[];
  private readonly end = deferred<string>();
  private forwarding: ReturnType<typeof deferred<void>> | null = null;

  constructor(n: number, events: string[]) {
    this.n = n;
    this.events = events;
    this.state = `STATE${n}`;
    this.loginUrl = `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=${this.state}`;
    this.token = this.end.promise;
    this.token.catch(() => {});
  }

  forward(code: string): Promise<void> {
    if (!this.running) return Promise.reject(new AuthorizeError('ended'));
    if (this.forwards.length > 0) return Promise.reject(new Error('rclone authorize: the code was forwarded already'));
    this.forwards.push(code);
    if (this.answer === 'hang') {
      this.forwarding = deferred();
      return this.forwarding.promise;
    }
    if (this.answer === 'token') this.exit(code === 'GOOD' ? TOKEN : new AuthorizeError('code_refused', 2));
    else if (this.answer !== 'no-token') this.exit(new AuthorizeError(this.answer));
    return Promise.resolve();
  }

  /** rclone ends: with the access, or with an error. */
  exit(result: string | AuthorizeError): void {
    if (!this.running) return;
    this.running = false;
    this.forwarding?.reject(new AuthorizeError('ended'));
    if (typeof result === 'string') this.end.resolve(result);
    else this.end.reject(result);
  }

  async stop(): Promise<void> {
    this.stops += 1;
    this.events.push(`stop ${this.n}`);
    await this.stopGate;
    if (this.running) this.events.push(`ended ${this.n}`);
    this.exit(new AuthorizeError('cancelled'));
  }
}

/** The dep startAuthorize: hands out FakeHandles and records every start with its options. */
class StandIn {
  readonly calls: StartOptions[] = [];
  readonly events: string[] = [];
  readonly handles: FakeHandle[] = [];
  /** The next start fails so. */
  failNext: AuthorizeError | null = null;
  /** The next start waits for this; `honourSignal` false: it hands out its handle even after the signal aborted. */
  gate: Promise<void> | null = null;
  honourSignal = true;

  readonly start = (async (opts: StartOptions): Promise<AuthorizeHandle> => {
    this.calls.push(opts);
    const n = this.calls.length;
    this.events.push(`start ${n}`);
    if (opts.signal?.aborted) throw new AuthorizeError('cancelled');
    const gate = this.gate;
    this.gate = null;
    if (gate !== null) {
      if (this.honourSignal) {
        await Promise.race([gate, new Promise<void>((_, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new AuthorizeError('cancelled')), { once: true });
        })]);
      } else {
        await gate;
      }
    }
    const failure = this.failNext;
    this.failNext = null;
    if (failure !== null) throw failure;
    const handle = new FakeHandle(n, this.events);
    this.handles.push(handle);
    return handle;
  }) as typeof startAuthorize;
}

/** rclone's three questions for the drive (findDrive), with the answers of rclone 1.76.0 for one personal drive. */
class FakeRclone {
  readonly calls: { file: string; state: string; result: string; signal: AbortSignal | undefined }[] = [];
  mode: 'one' | 'none' | 'several' | 'error' | 'hang' = 'one';
  /** For each hanging question that was aborted: whether the sign-in's folder was still there when rclone ended. */
  readonly folderAtEnd: boolean[] = [];

  readonly configUpdate = async (file: string, state: string, result: string, signal?: AbortSignal): Promise<ConfigQuestion> => {
    this.calls.push({ file, state, result, signal });
    if (this.mode === 'hang') {
      // Like rclone, it ends a moment after the abort, and until then it may still write into the folder.
      return new Promise<ConfigQuestion>((_, reject) => {
        signal?.addEventListener('abort', () => setImmediate(() => {
          this.folderAtEnd.push(fs.existsSync(path.dirname(file)));
          reject(abortedError('rclone config', signal, null));
        }), { once: true });
      });
    }
    if (this.mode === 'error') throw new RcloneError('rclone config', 'other', 0, '');
    if (this.mode === 'none') return { state: 'choose_type', option: null, error: 'No drives found' };
    if (this.mode === 'several') {
      // Drives the app cannot tell apart, one hidden store and a library of another kind.
      const choices = [
        { value: 'abc123', help: 'Dateien von Erika (personal)' }, { value: 'def456', help: 'Archiv (personal)' },
        { value: 'odc456', help: 'ODCMetadataArchive (personal)' }, { value: 'site789', help: 'Team (documentLibrary)' },
      ];
      return { state: 'driveid_final', option: { name: 'config_driveid', choices }, error: '' };
    }
    if (state === 'choose_type_done') {
      return { state: 'driveid_final', option: { name: 'config_driveid', choices: [{ value: 'abc123', help: 'OneDrive (personal)' }] }, error: '' };
    }
    if (state === 'driveid_final') return { state: 'driveid_final_end', option: null, error: '' };
    // rclone writes what it found into the file it was given.
    fs.appendFileSync(file, 'drive_id = abc123\ndrive_type = personal\n');
    return { state: '', option: null, error: '' };
  };
}

async function codeOf(promise: Promise<unknown>): Promise<SignInErrorCode | string> {
  try {
    await promise;
    return 'resolved';
  } catch (err) {
    if (!(err instanceof SignInError)) return `not a SignInError: ${String(err)}`;
    // The message is the code, and nothing else of the error carries text.
    expect(err.message).toBe(err.code);
    expect(String(err)).toBe(`SignInError: ${err.code}`);
    expect(err.cause).toBeUndefined();
    return err.code;
  }
}

describe('OneDriveSignIns', () => {
  let configDir: string;
  let targetSecrets: TargetSecrets;
  let standIn: StandIn;
  let rclone: FakeRclone;
  let lines: string[];
  let signIns: OneDriveSignIns;

  function make(over: Partial<OneDriveSignInsDeps> = {}): OneDriveSignIns {
    return new OneDriveSignIns({
      rclone: rclone as unknown as RcloneClient,
      binary: 'rclone',
      cacheDir: path.join(configDir, 'cache', 'rclone'),
      targetSecrets,
      log: (line) => lines.push(line),
      startAuthorize: standIn.start,
      ...over,
    });
  }

  /** Where the sign-in `id` keeps its file; checked without making the folder (tmpDir would make it). */
  function tmpFolder(id: string): string {
    return path.join(configDir, 'secrets', 'tmp', id);
  }

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-signins-'));
    targetSecrets = new TargetSecrets(configDir);
    standIn = new StandIn();
    rclone = new FakeRclone();
    lines = [];
    signIns = make();
  });

  afterEach(async () => {
    // Under fake timers too: close needs no timer, and it clears every timer of the sign-ins.
    await signIns.close();
    vi.useRealTimers();
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('ends the running sign-in before it starts a new one', async () => {
    const first = await signIns.start();
    expect(first.id).toMatch(UUID);
    expect(first.loginUrl).toBe(standIn.handles[0]!.loginUrl);
    const firstHandle = standIn.handles[0]!;
    const gate = deferred();
    firstHandle.stopGate = gate.promise;

    const second = signIns.start();
    await flush();
    // The first rclone is asked to end; the second is not started while the first still holds the port.
    expect(standIn.events).toEqual(['start 1', 'stop 1']);
    gate.resolve();
    const started = await second;
    expect(standIn.events).toEqual(['start 1', 'stop 1', 'ended 1', 'start 2']);
    expect(started.id).toMatch(UUID);
    expect(started.id).not.toBe(first.id);

    expect(await codeOf(signIns.finish(first.id, back(firstHandle.state)))).toBe('signin_not_found');
    expect(firstHandle.forwards).toEqual([]);
    expect(() => signIns.signedIn(first.id)).toThrow(SignInError);

    // A finished sign-in goes too, with its folder.
    const secondHandle = standIn.handles[1]!;
    await signIns.finish(started.id, back(secondHandle.state));
    expect(fs.existsSync(signIns.signedIn(started.id).configFile)).toBe(true);
    const third = await signIns.start();
    expect(fs.existsSync(tmpFolder(started.id))).toBe(false);
    expect(await codeOf(Promise.resolve().then(() => signIns.signedIn(started.id)))).toBe('signin_not_found');
    expect(standIn.events.slice(-2)).toEqual(['stop 2', 'start 3']);
    expect(third.id).not.toBe(started.id);
  });

  it('forgets a sign-in after SIGN_IN_MS and a finished one after SIGNED_IN_KEEP_MS', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    signIns = make({ times: SMALL });

    const waiting = await signIns.start();
    const waitingHandle = standIn.handles[0]!;
    await vi.advanceTimersByTimeAsync(SMALL.signInMs - 1);
    expect(waitingHandle.stops).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(waitingHandle.stops).toBe(1);
    expect(waitingHandle.running).toBe(false);
    // A finish after the limit: nothing goes to rclone.
    expect(await codeOf(signIns.finish(waiting.id, back(waitingHandle.state)))).toBe('signin_not_found');
    expect(waitingHandle.forwards).toEqual([]);
    expect(fs.existsSync(tmpFolder(waiting.id))).toBe(false);

    const done = await signIns.start();
    const doneHandle = standIn.handles[1]!;
    await signIns.finish(done.id, back(doneHandle.state));
    const file = signIns.signedIn(done.id).configFile;
    expect(path.dirname(file)).toBe(tmpFolder(done.id));
    // SIGN_IN_MS no longer counts for a finished sign-in; SIGNED_IN_KEEP_MS from the finish does.
    await vi.advanceTimersByTimeAsync(SMALL.keepMs - 1);
    await flush();
    expect(signIns.signedIn(done.id).configFile).toBe(file);
    expect(fs.existsSync(file)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(await codeOf(Promise.resolve().then(() => signIns.signedIn(done.id)))).toBe('signin_not_found');
    expect(fs.existsSync(tmpFolder(done.id))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends nothing to rclone for another state, an error or another host', async () => {
    const { id } = await signIns.start();
    const handle = standIn.handles[0]!;

    expect(await codeOf(signIns.finish(id, back('ANDERER')))).toBe('signin_other_state');
    expect(await codeOf(signIns.finish(id, `http://localhost:53682/?error=access_denied&state=${handle.state}`))).toBe('signin_cancelled');
    expect(await codeOf(signIns.finish(id, `https://login.microsoftonline.com/common/oauth2/nativeclient?code=GOOD&state=${handle.state}`)))
      .toBe('signin_wrong_address');
    expect(await codeOf(signIns.finish(id, `http://localhost:53683/?code=GOOD&state=${handle.state}`))).toBe('signin_wrong_address');
    expect(handle.forwards).toEqual([]);
    expect(handle.stops).toBe(0);
    expect(lines).toEqual([]);

    // The sign-in goes on: the right address finishes it.
    await signIns.finish(id, back(handle.state));
    expect(handle.forwards).toEqual(['GOOD']);
    expect(signIns.signedIn(id).driveId).toBe('abc123');
  });

  it('takes any value as the pasted address and answers signin_wrong_address', async () => {
    const { id } = await signIns.start();
    const handle = standIn.handles[0]!;
    const values: unknown[] = [
      undefined, null, 42, true, {}, [back(handle.state)], { toString: () => back(handle.state) }, '', '   ', 'GOOD',
      'x'.repeat(1_000_000), `${back(handle.state)}&x=${'y'.repeat(9000)}`, back(handle.state, 'G'.repeat(5000)),
    ];
    for (const value of values) expect(await codeOf(signIns.finish(id, value))).toBe('signin_wrong_address');
    expect(handle.forwards).toEqual([]);
    expect(lines).toEqual([]);
    await signIns.finish(id, `  ${back(handle.state)}\n`);
    expect(handle.forwards).toEqual(['GOOD']);
  });

  it('maps every end of rclone to the code the page shows', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    signIns = make({ times: SMALL });

    // At the start.
    const atStart: [AuthorizeErrorKind, SignInErrorCode][] = [
      ['port_busy', 'signin_port_busy'], ['no_page', 'signin_failed'], ['not_installed', 'signin_failed'],
      ['ended', 'signin_failed'], ['timed_out', 'signin_timed_out'],
    ];
    for (const [kind, code] of atStart) {
      standIn.failNext = new AuthorizeError(kind);
      expect(await codeOf(signIns.start()), kind).toBe(code);
    }

    // At the finish: the sign-in has ended (rclone stopped, no folder, its id unknown).
    async function finishWith(answer: FakeHandle['answer'], mode: FakeRclone['mode'] = 'one'): Promise<string> {
      rclone.mode = mode;
      const { id } = await signIns.start();
      const handle = standIn.handles.at(-1)!;
      handle.answer = answer;
      const code = codeOf(signIns.finish(id, back(handle.state)));
      await vi.advanceTimersByTimeAsync(SMALL.exchangeMs);
      await flush();
      const result = await code;
      expect(handle.running, `${answer} ${mode}`).toBe(false);
      expect(fs.existsSync(tmpFolder(id)), `${answer} ${mode}`).toBe(false);
      expect(await codeOf(signIns.finish(id, back(handle.state))), `${answer} ${mode}`).toBe('signin_not_found');
      expect(handle.forwards).toEqual(['GOOD']);
      return result;
    }
    expect(await finishWith('code_refused')).toBe('signin_code_refused');
    expect(await finishWith('timed_out')).toBe('signin_timed_out');
    // The token does not come within times.exchangeMs: timed out, and rclone is stopped.
    expect(await finishWith('no-token')).toBe('signin_timed_out');
    expect(standIn.handles.at(-1)!.stops).toBe(1);
    for (const kind of ['client_refused', 'no_page', 'ended', 'cancelled', 'not_installed'] as const) {
      expect(await finishWith(kind), kind).toBe('signin_failed');
    }
    expect(await finishWith('token', 'none')).toBe('onedrive_no_drive');
    expect(await finishWith('token', 'error')).toBe('signin_failed');
    // The drive's own limit: an RcloneError timed_out, so signin_failed.
    expect(await finishWith('token', 'hang')).toBe('signin_failed');
  });

  it('runs forward under the exchange limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    signIns = make({ times: SMALL });
    const { id } = await signIns.start();
    const handle = standIn.handles[0]!;
    handle.answer = 'hang';

    let settled = false;
    const code = codeOf(signIns.finish(id, back(handle.state))).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(SMALL.exchangeMs - 1);
    expect(settled).toBe(false);
    expect(handle.stops).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await code).toBe('signin_timed_out');
    expect(handle.stops).toBe(1);
    expect(handle.forwards).toEqual(['GOOD']);
    expect(lines).toEqual(['Anmeldung bei Microsoft gescheitert: timed_out']);
    expect(await codeOf(signIns.finish(id, back(handle.state)))).toBe('signin_not_found');
  });

  it('answers a second finish of the same sign-in at once', async () => {
    const { id } = await signIns.start();
    const handle = standIn.handles[0]!;
    handle.answer = 'hang';

    let firstSettled = false;
    const first = signIns.finish(id, back(handle.state)).finally(() => { firstSettled = true; });
    expect(await codeOf(signIns.finish(id, back(handle.state)))).toBe('signin_not_found');
    expect(firstSettled).toBe(false);
    expect(handle.forwards).toEqual(['GOOD']);

    // rclone hands out the access: the first finish ends well.
    handle.exit(TOKEN);
    await first;
    expect(signIns.signedIn(id)).toMatchObject({ driveId: 'abc123', driveType: 'personal' });
    expect(handle.forwards).toEqual(['GOOD']);
    // And a finish of a finished sign-in sends nothing either, and leaves it as it is.
    expect(await codeOf(signIns.finish(id, back(handle.state)))).toBe('signin_not_found');
    expect(fs.existsSync(signIns.signedIn(id).configFile)).toBe(true);
    expect(handle.forwards).toEqual(['GOOD']);
  });

  it('has no endpoints unless a test gives them', async () => {
    const { id } = await signIns.start();
    expect(standIn.calls).toEqual([{
      binary: 'rclone', cacheDir: path.join(configDir, 'cache', 'rclone'), endpoints: null, limitMs: SIGN_IN_MS,
      signal: expect.any(AbortSignal),
    }]);
    await signIns.finish(id, back(standIn.handles[0]!.state));
    const text = fs.readFileSync(signIns.signedIn(id).configFile, 'utf8');
    for (const key of ['auth_url', 'token_url', 'tenant_url', 'tenant_api_version']) expect(text).not.toContain(key);

    const endpoints = { authUrl: 'http://127.0.0.1:1/authorize', tokenUrl: 'http://127.0.0.1:1/token', apiUrl: 'http://127.0.0.1:1/_api' };
    await signIns.close();
    signIns = make({ endpoints });
    const other = await signIns.start();
    expect(standIn.calls[1]!.endpoints).toEqual(endpoints);
    await signIns.finish(other.id, back(standIn.handles[1]!.state));
    expect(parseConfig(fs.readFileSync(signIns.signedIn(other.id).configFile, 'utf8'))[REMOTE]).toMatchObject({
      auth_url: endpoints.authUrl, token_url: endpoints.tokenUrl, tenant_url: endpoints.apiUrl,
    });
  });

  it('logs the numbers of the drives and none of their names when it can choose none of several', async () => {
    rclone.mode = 'several';
    const several = await signIns.start();
    expect(await codeOf(signIns.finish(several.id, back(standIn.handles[0]!.state)))).toBe('onedrive_no_drive');
    expect(lines).toEqual(['Anmeldung bei Microsoft gescheitert: onedrive_no_drive (drives 4, own 3, onedrive 0, hidden 1)']);
    expect(rclone.calls.map((call) => call.state)).toEqual(['choose_type_done']);
  });

  it('logs only the kind of a failed sign-in', async () => {
    const refused = await signIns.start();
    expect(await codeOf(signIns.finish(refused.id, back(standIn.handles[0]!.state, 'OLD')))).toBe('signin_code_refused');
    expect(lines).toEqual(['Anmeldung bei Microsoft gescheitert: code_refused']);

    lines.length = 0;
    const client = await signIns.start();
    standIn.handles[1]!.answer = 'client_refused';
    expect(await codeOf(signIns.finish(client.id, back(standIn.handles[1]!.state)))).toBe('signin_failed');
    expect(lines).toEqual(['Anmeldung bei Microsoft gescheitert: client_refused']);

    lines.length = 0;
    rclone.mode = 'error';
    const drive = await signIns.start();
    expect(await codeOf(signIns.finish(drive.id, back(standIn.handles[2]!.state)))).toBe('signin_failed');
    expect(lines).toEqual(['Anmeldung bei Microsoft gescheitert: drive_other']);

    lines.length = 0;
    rclone.mode = 'none';
    const none = await signIns.start();
    expect(await codeOf(signIns.finish(none.id, back(standIn.handles[3]!.state)))).toBe('onedrive_no_drive');
    expect(lines).toEqual(['Anmeldung bei Microsoft gescheitert: onedrive_no_drive']);

    lines.length = 0;
    standIn.failNext = new AuthorizeError('port_busy');
    expect(await codeOf(signIns.start())).toBe('signin_port_busy');
    expect(lines).toEqual(['Anmeldung bei Microsoft gescheitert: port_busy']);

    // A sign-in that succeeds, a wrong address, a foreign state, a cancel and a drop: no line.
    lines.length = 0;
    rclone.mode = 'one';
    const good = await signIns.start();
    const handle = standIn.handles[4]!;
    await codeOf(signIns.finish(good.id, 'https://example.org/'));
    await codeOf(signIns.finish(good.id, back('ANDERER')));
    await codeOf(signIns.finish(good.id, `http://localhost:53682/?error=access_denied&state=${handle.state}`));
    await signIns.finish(good.id, back(handle.state));
    await signIns.drop(good.id);
    expect(lines).toEqual([]);
    // The code went to rclone and nowhere else: not into the options of a start. Compared as whole values, not searched
    // (the cache folder's random name could hold "OLD" by chance): each start got exactly these, and a signal.
    expect(standIn.calls.map(({ signal, ...rest }) => [rest, signal instanceof AbortSignal])).toEqual(standIn.calls.map(() => [
      { binary: 'rclone', cacheDir: path.join(configDir, 'cache', 'rclone'), endpoints: null, limitMs: SIGN_IN_MS }, true,
    ]));
  });

  it('writes the access into a private file of the sign-in and keeps it there until it is dropped', async () => {
    const { id } = await signIns.start();
    await signIns.finish(id, back(standIn.handles[0]!.state));
    const signedIn = signIns.signedIn(id);
    const file = path.join(tmpFolder(id), 'rclone.conf');
    expect(signedIn).toEqual({ configFile: file, driveId: 'abc123', driveType: 'personal' });
    const section = parseConfig(fs.readFileSync(file, 'utf8'))[REMOTE]!;
    expect(section).toMatchObject({ type: 'onedrive', drive_id: 'abc123', drive_type: 'personal' });
    expect(section.token).toBe(TOKEN);
    // rclone's questions went to this file only, the sign-in's own.
    expect(rclone.calls.map((call) => [call.file, call.state, call.result])).toEqual([
      [file, 'choose_type_done', 'onedrive'], [file, 'driveid_final', 'abc123'], [file, 'driveid_final_end', 'true'],
    ]);
    // The file stays as it is while a target is made from it (addOneDrive and testOneDrive read it there).
    expect(signIns.signedIn(id)).toEqual(signedIn);
    expect(fs.readFileSync(file, 'utf8')).toContain(TOKEN);

    await signIns.drop(id);
    expect(fs.existsSync(tmpFolder(id))).toBe(false);
    expect(await codeOf(Promise.resolve().then(() => signIns.signedIn(id)))).toBe('signin_not_found');
    // Unknown or dropped already: nothing.
    await signIns.drop(id);
    await signIns.drop('00000000-0000-4000-8000-000000000000');
    await signIns.drop('../../etc');
  });

  it('drops a sign-in during its finish: rclone ends, the folder goes, the finish answers signin_not_found', async () => {
    // During the exchange of the code.
    const exchanging = await signIns.start();
    const first = standIn.handles[0]!;
    first.answer = 'hang';
    const during = codeOf(signIns.finish(exchanging.id, back(first.state)));
    await flush();
    await signIns.drop(exchanging.id);
    expect(await during).toBe('signin_not_found');
    expect(first.running).toBe(false);
    expect(fs.existsSync(tmpFolder(exchanging.id))).toBe(false);

    // During rclone's questions for the drive: the folder with the access is there, then it goes.
    rclone.mode = 'hang';
    const asking = await signIns.start();
    const second = standIn.handles[1]!;
    const duringDrive = codeOf(signIns.finish(asking.id, back(second.state)));
    await flush();
    expect(rclone.calls).toHaveLength(1);
    expect(fs.existsSync(path.join(tmpFolder(asking.id), 'rclone.conf'))).toBe(true);
    await signIns.drop(asking.id);
    expect(rclone.calls[0]!.signal?.aborted).toBe(true);
    // rclone's questions ended before the folder went.
    expect(rclone.folderAtEnd).toEqual([true]);
    expect(await duringDrive).toBe('signin_not_found');
    expect(fs.existsSync(tmpFolder(asking.id))).toBe(false);
    // A drop is no failure: no line.
    expect(lines).toEqual([]);
  });

  describe('a finish that is out', () => {
    let unhandled: unknown[];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };

    beforeEach(() => {
      unhandled = [];
      process.on('unhandledRejection', onUnhandled);
    });

    afterEach(() => {
      process.removeListener('unhandledRejection', onUnhandled);
    });

    /** Starts a sign-in and its finish, held in the exchange or in rclone's questions for the drive. */
    async function heldFinish(phase: 'exchange' | 'drive'): Promise<{ id: string; handle: FakeHandle; code: Promise<string> }> {
      const { id } = await signIns.start();
      const handle = standIn.handles.at(-1)!;
      if (phase === 'exchange') handle.answer = 'hang';
      else rclone.mode = 'hang';
      const code = codeOf(signIns.finish(id, back(handle.state)));
      await flush();
      if (phase === 'drive') {
        expect(fs.existsSync(path.join(tmpFolder(id), 'rclone.conf'))).toBe(true);
        // The next sign-in finds its drive again.
        rclone.mode = 'one';
      }
      return { id, handle, code };
    }

    for (const phase of ['exchange', 'drive'] as const) {
      it(`is ended by a new start, which then works (during the ${phase})`, async () => {
        const old = await heldFinish(phase);
        const started = await signIns.start();
        expect(await old.code).toBe('signin_not_found');
        expect(old.handle.stops).toBe(1);
        expect(old.handle.running).toBe(false);
        expect(fs.existsSync(tmpFolder(old.id))).toBe(false);
        expect(rclone.folderAtEnd).toEqual(phase === 'drive' ? [true] : []);
        // The old rclone ended before the new one was started.
        expect(standIn.events).toEqual(phase === 'exchange'
          ? ['start 1', 'stop 1', 'ended 1', 'start 2']
          // After the exchange rclone had ended already.
          : ['start 1', 'stop 1', 'start 2']);
        expect(await codeOf(signIns.finish(old.id, back(old.handle.state)))).toBe('signin_not_found');
        expect(await codeOf(Promise.resolve().then(() => signIns.signedIn(old.id)))).toBe('signin_not_found');

        const handle = standIn.handles[1]!;
        await signIns.finish(started.id, back(handle.state));
        expect(signIns.signedIn(started.id)).toEqual({
          configFile: path.join(tmpFolder(started.id), 'rclone.conf'), driveId: 'abc123', driveType: 'personal',
        });
        await flush();
        expect(lines).toEqual([]);
        expect(unhandled).toEqual([]);
      });

      it(`is ended by close (during the ${phase})`, async () => {
        const old = await heldFinish(phase);
        await signIns.close();
        expect(await old.code).toBe('signin_not_found');
        expect(old.handle.stops).toBe(1);
        expect(old.handle.running).toBe(false);
        expect(fs.existsSync(tmpFolder(old.id))).toBe(false);
        expect(rclone.folderAtEnd).toEqual(phase === 'drive' ? [true] : []);
        expect(await codeOf(signIns.finish(old.id, back(old.handle.state)))).toBe('signin_not_found');
        expect(await codeOf(signIns.start())).toBe('signin_failed');
        expect(standIn.calls).toHaveLength(1);
        await flush();
        expect(lines).toEqual([]);
        expect(unhandled).toEqual([]);
      });
    }
  });

  it('ends a sign-in whose start is still out when the app stops', async () => {
    // rclone honours the signal: the start ends as cancelled.
    const gate = deferred();
    standIn.gate = gate.promise;
    const starting = codeOf(signIns.start());
    await flush();
    await signIns.close();
    expect(await starting).toBe('signin_failed');
    expect(standIn.handles).toEqual([]);

    // rclone hands out its page all the same, after close began: it is stopped before close ends.
    signIns = make();
    const late = deferred();
    standIn.gate = late.promise;
    standIn.honourSignal = false;
    const lateStart = codeOf(signIns.start());
    await flush();
    const closing = signIns.close();
    late.resolve();
    await closing;
    expect(await lateStart).toBe('signin_failed');
    expect(standIn.handles).toHaveLength(1);
    expect(standIn.handles[0]!.running).toBe(false);
    expect(standIn.handles[0]!.stops).toBe(1);

    // After close: nothing starts any more.
    const before = standIn.calls.length;
    expect(await codeOf(signIns.start())).toBe('signin_failed');
    expect(standIn.calls).toHaveLength(before);
    expect(lines).toEqual([]);
  });

  it('ends every sign-in at close and leaves no timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    signIns = make({ times: SMALL });
    const { id } = await signIns.start();
    await signIns.finish(id, back(standIn.handles[0]!.state));
    expect(vi.getTimerCount()).toBe(1);
    await signIns.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(fs.existsSync(tmpFolder(id))).toBe(false);
    expect(await codeOf(Promise.resolve().then(() => signIns.signedIn(id)))).toBe('signin_not_found');

    signIns = make({ times: SMALL });
    const waiting = await signIns.start();
    expect(vi.getTimerCount()).toBe(1);
    await signIns.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(standIn.handles[1]!.running).toBe(false);
    expect(await codeOf(signIns.finish(waiting.id, back(standIn.handles[1]!.state)))).toBe('signin_not_found');
  });

  it('keeps no timer that holds the app\'s process', async () => {
    // The count takes in every timer of the test process, the test runner's own among them. One of those may run out
    // between two counts (seen in a whole run under load), so the test asks that the sign-in adds none: never more.
    const held = (): number => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
    const before = held();
    const { id } = await signIns.start();
    expect(held()).toBeLessThanOrEqual(before);
    const handle = standIn.handles[0]!;
    handle.answer = 'hang';
    const finishing = signIns.finish(id, back(handle.state));
    await flush();
    // The exchange limit runs now; it holds nothing.
    expect(held()).toBeLessThanOrEqual(before);
    handle.exit(TOKEN);
    await finishing;
    // The time a finished sign-in is kept.
    expect(held()).toBeLessThanOrEqual(before);
  });
});
