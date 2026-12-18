import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testResticBinary } from '../restic/test-binary.ts';
import { ensurePrivateDir, writePrivateFile } from '../store/private-files.ts';
import { googleAccessRefusedName, isSignInRefused, RcloneClient, RcloneError } from './client.ts';
import { networkEnv, parseConfig, type RcloneNetwork, REMOTE } from './config.ts';
import { rcloneEnv } from './env.ts';
import { testRcloneBinary } from './test-binary.ts';
import { type FakeGoogle, type FakeGoogleOptions, googleDriveConfig, startFakeGoogle, TEST_CLIENT } from './test-google.test-helper.ts';

// The real rclone 1.76.0 (and restic 0.20.0 with its own rclone) against the stand-in for Google, through its proxy
// with the test certificate, with the config file of the running app (Spec G20): where rclone writes a renewed access,
// how it reports a refused sign-in, a refused client and no network, and what it does with folders. Runs wherever
// rclone lies, CI and the Windows PC alike. rclone and restic start only asynchronously here: the stand-in lives in
// this process (see test-google.test-helper.ts). What it cannot show: that the real Google answers like the stand-in
// (acceptance).

const HOOK_TIMEOUT = 60_000;

describe('rclone against the stand-in for Google', { timeout: 30_000 }, () => {
  let binary: string;
  let resticBinary: string;
  let tmp: string;
  /** The folder of the target's secrets (0700), with nothing but its rclone.conf. */
  let secrets: string;
  let configFile: string;
  /** What the client hands to its log. */
  let lines: string[];
  /** The arguments of every rclone the client started. */
  let started: string[][];
  let fakes: FakeGoogle[];
  /** Every call of a test ends with it at the latest: afterEach aborts and waits, so no rclone outlives a test. */
  let controller: AbortController;
  let pending: Promise<unknown>[];
  let children: ChildProcess[];

  beforeAll(() => {
    binary = testRcloneBinary();
    resticBinary = testResticBinary();
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-gdrive-'));
    secrets = path.join(tmp, 'secrets');
    ensurePrivateDir(secrets);
    configFile = path.join(secrets, 'rclone.conf');
    lines = [];
    started = [];
    fakes = [];
    controller = new AbortController();
    pending = [];
    children = [];
  });

  afterEach(async () => {
    controller.abort();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.allSettled([
      ...pending,
      ...children.map((child) => (child.exitCode !== null || child.signalCode !== null ? null : new Promise((resolve) => child.once('close', resolve)))),
    ]);
    for (const fake of fakes) await fake.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }, HOOK_TIMEOUT);

  async function google(options?: FakeGoogleOptions): Promise<FakeGoogle> {
    const fake = await startFakeGoogle(options);
    fakes.push(fake);
    return fake;
  }

  /** The app's client with the network of `fake` (or another), recording the arguments of every start. */
  function clientFor(network: RcloneNetwork): RcloneClient {
    const spawnProcess = ((command: string, args: string[], opts: object) => {
      started.push([...args]);
      return spawn(command, args, opts);
    }) as typeof spawn;
    return new RcloneClient({ binary, cacheDir: path.join(tmp, 'cache'), log: (line) => lines.push(line), spawnProcess, network });
  }

  /** A call of the client, ended by afterEach at the latest. */
  function track<T>(call: Promise<T>): Promise<T> {
    pending.push(call.catch(() => undefined));
    return call;
  }

  async function failure(call: Promise<unknown>): Promise<RcloneError> {
    const error = await call.then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(RcloneError);
    return error as RcloneError;
  }

  /** The token in the section [ziel] of `file`. */
  function tokenIn(file = configFile): { access_token: string; refresh_token: string; expiry: string } {
    return JSON.parse(parseConfig(fs.readFileSync(file, 'utf8'))[REMOTE]!.token!) as { access_token: string; refresh_token: string; expiry: string };
  }

  /** The environment the app gives restic for a target over rclone, with the network of a test. */
  function resticEnv(network: RcloneNetwork, passwordFile: string): Record<string, string> {
    return rcloneEnv(
      { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(tmp, 'restic-cache') },
      { RCLONE_CONFIG: configFile, RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache'), ...networkEnv(network) },
    );
  }

  /** A program with this environment only, started without waiting synchronously: the stand-in lives in this process. */
  function run(program: string, args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(program, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      children.push(child);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  }

  /** A port on 127.0.0.1 where nothing listens: taken from the system, then closed again. */
  async function closedPort(): Promise<number> {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  it("writes the renewed access into the target's file and keeps the refresh token", async () => {
    const fake = await google();
    const client = clientFor(fake.network);
    writePrivateFile(configFile, googleDriveConfig());
    const before = parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]!;

    expect(await track(client.about(configFile, controller.signal))).toEqual({
      totalBytes: 16_106_127_360, usedBytes: 1_048_576, freeBytes: 16_105_078_784,
    });

    expect(tokenIn()).toMatchObject({ access_token: 'A1', refresh_token: 'R0' });
    expect(new Date(tokenIn().expiry).getTime()).toBeGreaterThan(Date.now());
    // rclone changed the token line only, and renamed its new file into place: nothing of it is left beside the file.
    const after = parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]!;
    expect({ ...after, token: '' }).toEqual({ ...before, token: '' });
    expect(fs.readdirSync(secrets)).toEqual(['rclone.conf']);
    // One renewal, with R0, the client by HTTP Basic (probe P1); then the Drive API with the new access, all through the
    // proxy.
    expect(fake.tokenRequests).toEqual([{ grant: 'refresh_token', refreshToken: 'R0', clientId: TEST_CLIENT.clientId, basic: true }]);
    expect(fake.requests).toEqual([
      'CONNECT oauth2.googleapis.com:443', 'POST oauth2.googleapis.com/token',
      'CONNECT www.googleapis.com:443', 'GET www.googleapis.com/drive/v3/files/root?alt=json&fields=id&prettyPrint=false&supportsAllDrives=true',
      'GET www.googleapis.com/drive/v3/about?alt=json&fields=storageQuota&prettyPrint=false',
    ]);

    // A second call takes the renewed access from the file and does not renew.
    const written = fs.readFileSync(configFile, 'utf8');
    expect(await track(client.about(configFile, controller.signal))).toMatchObject({ freeBytes: 16_105_078_784 });
    expect(fake.tokenRequests).toHaveLength(1);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(written);
    expect(lines).toEqual([]);
  });

  it("lets restic's own rclone renew in the target's file", { timeout: 90_000 }, async () => {
    const fake = await google();
    const client = clientFor(fake.network);
    writePrivateFile(configFile, googleDriveConfig());
    const passwordFile = path.join(tmp, 'password');
    fs.writeFileSync(passwordFile, 'Backup-Passwort-42', { mode: 0o600 });
    const source = path.join(tmp, 'quelle');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'hallo.txt'), 'hallo google');
    const env = resticEnv(fake.network, passwordFile);
    const restic = (args: string[]) => run(resticBinary, [
      ...args, `--repo=rclone:${REMOTE}:Unraid-Backup`,
      `--option=rclone.program=${client.programPath()}`, '--option=rclone.args=serve restic --stdio --b2-hard-delete',
    ], env);

    const init = await restic(['init']);
    expect(init.code, init.stderr).toBe(0);
    // The first rclone of restic renewed and wrote into the target's file; every later one took that access.
    expect(tokenIn()).toMatchObject({ access_token: 'A1', refresh_token: 'R0' });
    const backup = await restic(['backup', source, '--json', '-q']);
    expect(backup.code, backup.stderr).toBe(0);
    const snapshots = await restic(['snapshots', '--json']);
    expect(snapshots.code, snapshots.stderr).toBe(0);
    expect(JSON.parse(snapshots.stdout) as unknown[]).toHaveLength(1);
    const back = path.join(tmp, 'zurueck');
    const restore = await restic(['restore', 'latest', `--target=${back}`]);
    expect(restore.code, restore.stderr).toBe(0);
    const restored = (fs.readdirSync(back, { recursive: true }) as string[]).filter((name) => path.basename(name) === 'hallo.txt');
    expect(restored).toHaveLength(1);
    expect(fs.readFileSync(path.join(back, restored[0]!), 'utf8')).toBe('hallo google');

    expect(tokenIn()).toMatchObject({ access_token: 'A1', refresh_token: 'R0' });
    expect(fake.tokenRequests).toEqual([{ grant: 'refresh_token', refreshToken: 'R0', clientId: TEST_CLIENT.clientId, basic: true }]);
    expect(fs.readdirSync(secrets)).toEqual(['rclone.conf']);
    // restic's rclone uploaded through the proxy.
    expect(fake.requests.some((request) => request.startsWith('POST www.googleapis.com/upload/drive/v3/files?'))).toBe(true);
  });

  it('tells an expired sign-in, a refused client, a disabled API and no network apart at Google', async () => {
    const cases = [
      [{ refuse: 'invalid_grant' }, true, 'signin_expired', null],
      [{ revoked: true }, false, 'signin_expired', null],
      [{ refuse: 'invalid_client' }, true, 'other', 'invalid_client'],
      [{ refuse: 'unauthorized_client' }, true, 'other', 'unauthorized_client'],
      [{ refuse: 'deleted_client' }, true, 'other', 'deleted_client'],
      // With an access that has not expired: a renewal would succeed (OAuth needs no Drive API) and change the file.
      [{ apiDisabled: true }, false, 'other', 'accessNotConfigured'],
    ] as const;
    for (const [options, expired, kind, name] of cases) {
      const label = JSON.stringify(options);
      const fake = await google(options);
      const file = path.join(secrets, `${Object.keys(options)[0]}-${String(Object.values(options)[0])}.conf`);
      writePrivateFile(file, googleDriveConfig({ expired }));
      const before = fs.readFileSync(file);

      const error = await failure(track(clientFor(fake.network).about(file, controller.signal, { quick: true })));

      expect(error.kind, label).toBe(kind);
      expect(error.message, label).toBe(`rclone about: ${kind} (exit code 1)`);
      expect(googleAccessRefusedName(error.detail), label).toBe(name);
      // rclone got no new access: the file is the same, byte for byte.
      expect(fs.readFileSync(file).equals(before), label).toBe(true);
      // A refused renewal was asked for with R0 only (rclone 1.76.0 asks a second time with the client in the form instead
      // of HTTP Basic, also with one low-level retry); a revoked access that had not expired is never renewed.
      if (expired) {
        expect(fake.tokenRequests.length, label).toBeGreaterThan(0);
        expect(fake.tokenRequests.every((request) => request.refreshToken === 'R0' && request.clientId === TEST_CLIENT.clientId), label).toBe(true);
        // Pinned once: two requests, first by HTTP Basic, then with the client in the form (Go's oauth2 tries both ways).
        if (options.refuse === 'invalid_grant') expect(fake.tokenRequests.map((request) => request.basic), label).toEqual([true, false]);
      } else {
        expect(fake.tokenRequests, label).toEqual([]);
      }
    }

    // The Drive API switched off, with an expired access: the renewal succeeds (OAuth needs no Drive API), rclone writes
    // A1 into the file, and only then Drive refuses. The file is NOT unchanged here.
    const disabled = await google({ apiDisabled: true });
    const disabledFile = path.join(secrets, 'apiDisabled-expired.conf');
    writePrivateFile(disabledFile, googleDriveConfig());
    const disabledError = await failure(track(clientFor(disabled.network).about(disabledFile, controller.signal, { quick: true })));
    expect(disabledError.kind).toBe('other');
    expect(googleAccessRefusedName(disabledError.detail)).toBe('accessNotConfigured');
    expect(tokenIn(disabledFile).access_token).toBe('A1');
    expect(tokenIn(disabledFile).refresh_token).toBe('R0');

    // No network, with an access that has not expired: rclone does not renew and does not reach the Drive API.
    const port = await closedPort();
    writePrivateFile(configFile, googleDriveConfig({ expired: false }));
    const before = fs.readFileSync(configFile);
    const offline = clientFor({ httpsProxy: `http://127.0.0.1:${port}`, caFile: (await google()).network.caFile });
    const error = await failure(track(offline.about(configFile, controller.signal, { quick: true })));
    expect(error.kind).toBe('other');
    expect(isSignInRefused(error.detail)).toBe(false);
    expect(googleAccessRefusedName(error.detail)).toBeNull();
    expect(fs.readFileSync(configFile).equals(before)).toBe(true);
    expect(lines).toEqual([]);
  });

  it('gives up quickly without a network at Google', { timeout: 60_000 }, async () => {
    // Probe P2: with an expired access rclone tries the renewal for 100 s by its defaults, 5 s with one low-level retry.
    const port = await closedPort();
    writePrivateFile(configFile, googleDriveConfig());
    const before = fs.readFileSync(configFile);
    const client = clientFor({ httpsProxy: `http://127.0.0.1:${port}`, caFile: (await google()).network.caFile });

    const startedAt = Date.now();
    const error = await failure(track(client.about(configFile, controller.signal, { quick: true })));
    const took = Date.now() - startedAt;

    expect(error.kind).toBe('other');
    expect(error.message).toBe('rclone about: other (exit code 1)');
    expect(googleAccessRefusedName(error.detail)).toBeNull();
    expect(isSignInRefused(error.detail)).toBe(false);
    expect(took).toBeLessThan(30_000);
    expect(fs.readFileSync(configFile).equals(before)).toBe(true);
    expect(started).toEqual([['about', 'ziel:', '--json', '--low-level-retries=1']]);
  });

  it('finds, makes and lists a folder at Google and deletes for good', async () => {
    const fake = await google();
    const client = clientFor(fake.network);
    writePrivateFile(configFile, googleDriveConfig());
    const call = <T>(promise: Promise<T>): Promise<T> => track(promise);

    expect(await call(client.lsjson(configFile, 'Fehlt', controller.signal))).toBeNull();
    await call(client.mkdir(configFile, 'Unraid-Backup', controller.signal));
    expect(fake.requests.some((request) => request.startsWith('POST www.googleapis.com/drive/v3/files?'))).toBe(true);
    expect(await call(client.lsjson(configFile, '', controller.signal))).toEqual([{ name: 'Unraid-Backup', isDir: true }]);

    // Two folders of the same name (Drive allows it): rclone lists both.
    fake.folder('Doppelt');
    fake.folder('Doppelt');
    const root = await call(client.lsjson(configFile, '', controller.signal));
    expect(root!.filter((entry) => entry.name === 'Doppelt')).toEqual([{ name: 'Doppelt', isDir: true }, { name: 'Doppelt', isDir: true }]);
    expect(root).toHaveLength(3);

    await call(client.rcat(configFile, 'Unraid-Backup/hallo.txt', 'hallo google\n', controller.signal));
    expect(await call(client.cat(configFile, 'Unraid-Backup/hallo.txt', controller.signal))).toBe('hallo google\n');
    expect(await call(client.lsjson(configFile, 'Unraid-Backup', controller.signal))).toEqual([{ name: 'hallo.txt', isDir: false }]);

    // Deleted for good, not into the bin (use_trash = false, Spec G16): rclone as restic's rclone deletes.
    const deleted = await run(binary, ['deletefile', `${REMOTE}:Unraid-Backup/hallo.txt`], rcloneEnv(
      { PATH: process.env.PATH ?? '' },
      { RCLONE_CONFIG: configFile, RCLONE_CACHE_DIR: path.join(tmp, 'cache'), ...networkEnv(fake.network) },
    ));
    expect(deleted.code, deleted.stderr).toBe(0);
    expect(fake.requests.filter((request) => request.startsWith('DELETE '))).toHaveLength(1);
    expect(fake.requests.find((request) => request.startsWith('DELETE '))).toMatch(/^DELETE www\.googleapis\.com\/drive\/v3\/files\/F\d+\?/);
    // No move into the bin (a PATCH with trashed) and no emptying of it.
    expect(fake.requests.filter((request) => request.startsWith('PATCH ') || request.includes('/drive/v3/files/trash'))).toEqual([]);
    expect(await call(client.cat(configFile, 'Unraid-Backup/hallo.txt', controller.signal))).toBeNull();
    expect(lines).toEqual([]);
  });

  it('keeps the token out of every argument of rclone for Google Drive', async () => {
    const fake = await google();
    const client = clientFor(fake.network);
    writePrivateFile(configFile, googleDriveConfig());

    await track(client.about(configFile, controller.signal));
    await track(client.about(configFile, controller.signal, { quick: true }));
    await track(client.mkdir(configFile, 'Unraid-Backup', controller.signal));
    await track(client.lsjson(configFile, 'Unraid-Backup', controller.signal));
    await track(client.rcat(configFile, 'Unraid-Backup/a.txt', 'a', controller.signal));
    await track(client.cat(configFile, 'Unraid-Backup/a.txt', controller.signal));

    // rclone renewed (A1) and used it; none of it, nor the client secret, ever stood in an argument.
    expect(tokenIn().access_token).toBe('A1');
    expect(started).toHaveLength(6);
    for (const args of started) {
      for (const arg of args) {
        for (const secret of ['A0', 'A1', 'R0', TEST_CLIENT.clientSecret]) expect(arg, arg).not.toContain(secret);
      }
    }
  });

  it.skipIf(process.platform === 'win32')('keeps the mode 0600 of the config file after a renewal at Google (Linux)', async () => {
    const fake = await google();
    writePrivateFile(configFile, googleDriveConfig());
    expect(fs.statSync(configFile).mode & 0o777).toBe(0o600);

    await track(clientFor(fake.network).about(configFile, controller.signal));

    expect(tokenIn()).toMatchObject({ access_token: 'A1', refresh_token: 'R0' });
    expect(fs.statSync(configFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(secrets).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(secrets)).toEqual(['rclone.conf']);
  });
});
