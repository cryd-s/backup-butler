import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RCLONE_AUTH_PORT, startAuthorize } from '../rclone/authorize.ts';
import { RcloneClient } from '../rclone/client.ts';
import { parseConfig, REMOTE } from '../rclone/config.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { type FakeMicrosoft, startFakeMicrosoft } from '../rclone/test-microsoft.test-helper.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { OneDriveSignIns, type OneDriveSignInsDeps, SignInError } from './onedrive-signins.ts';

// OneDriveSignIns with the real `rclone authorize` 1.76.0 on its fixed port 127.0.0.1:53682 (Vitest project
// port-53682: one file after another, no other file takes the port) and the stand-in for Microsoft, which hands out
// the made-up access A1/R1 for the code GOOD. Every rclone goes through `track` and is ended in afterEach, also when a
// test failed; afterEach then checks that the port is free.

const HOOK_TIMEOUT = 60_000;

/** The status of a GET on rclone's port, or the error code (ECONNREFUSED once nothing listens). */
function portAnswer(): Promise<string> {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${RCLONE_AUTH_PORT}/favicon.ico`, { agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve(`HTTP ${res.statusCode ?? 0}`));
      res.on('error', () => resolve('response'));
    });
    req.on('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? 'error'));
  });
}

/** The port is free, within a short wait (the system may close the socket a moment after the process ended). */
async function expectPortFree(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if ((await portAnswer()) === 'ECONNREFUSED') return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(await portAnswer()).toBe('ECONNREFUSED');
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'resolved';
  } catch (err) {
    return err instanceof SignInError ? err.code : `not a SignInError: ${String(err)}`;
  }
}

describe('OneDriveSignIns with the real rclone on port 53682', { timeout: 30_000 }, () => {
  let binary: string;
  let configDir: string;
  let children: ChildProcess[];
  let fakes: FakeMicrosoft[];
  let signIns: OneDriveSignIns | null;

  /** Starts rclone through the real spawn and keeps it, so that afterEach ends whatever a test left running. */
  const track = ((command: string, args: readonly string[], options: object) => {
    const child = spawn(command, args, options);
    children.push(child);
    return child;
  }) as typeof spawn;

  function make(fake: FakeMicrosoft, times?: OneDriveSignInsDeps['times']): OneDriveSignIns {
    const cacheDir = path.join(configDir, 'cache', 'rclone');
    signIns = new OneDriveSignIns({
      rclone: new RcloneClient({ binary, cacheDir, spawnProcess: track }),
      binary,
      cacheDir,
      targetSecrets: new TargetSecrets(configDir),
      endpoints: fake.endpoints,
      startAuthorize: (opts) => startAuthorize({ ...opts, spawnProcess: track }),
      ...(times === undefined ? {} : { times }),
    });
    return signIns;
  }

  async function microsoft(): Promise<FakeMicrosoft> {
    const fake = await startFakeMicrosoft();
    fakes.push(fake);
    return fake;
  }

  /** Signs in with the code GOOD as the owner would paste it from the error page. */
  async function signIn(fake: FakeMicrosoft): Promise<{ signIns: OneDriveSignIns; id: string }> {
    const made = make(fake);
    const { id, loginUrl } = await made.start();
    expect(loginUrl.startsWith(`${fake.endpoints.authUrl}?`)).toBe(true);
    const state = new URL(loginUrl).searchParams.get('state');
    expect(state).toMatch(/^[A-Za-z0-9_-]{1,100}$/);
    await made.finish(id, `http://localhost:53682/?code=GOOD&state=${state}`);
    return { signIns: made, id };
  }

  beforeAll(() => {
    binary = testRcloneBinary();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-signins-int-'));
    children = [];
    fakes = [];
    signIns = null;
    // A port held by someone else would make every test here fail for the wrong reason.
    expect(await portAnswer()).toBe('ECONNREFUSED');
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    await signIns?.close();
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.allSettled(children.map((child) => (child.exitCode !== null || child.signalCode !== null || child.pid === undefined
      ? Promise.resolve()
      : new Promise((resolve) => child.once('close', resolve)))));
    await Promise.allSettled(fakes.map((fake) => fake.close()));
    fs.rmSync(configDir, { recursive: true, force: true });
    await expectPortFree();
  }, HOOK_TIMEOUT);

  it('signs in, finds the drive and keeps the file for the target', async () => {
    const fake = await microsoft();
    const { signIns: made, id } = await signIn(fake);

    const signedIn = made.signedIn(id);
    expect(signedIn).toEqual({
      configFile: path.join(configDir, 'secrets', 'tmp', id, 'rclone.conf'), driveId: 'abc123', driveType: 'personal',
    });
    const section = parseConfig(fs.readFileSync(signedIn.configFile, 'utf8'))[REMOTE]!;
    expect(section.type).toBe('onedrive');
    expect(section.drive_id).toBe('abc123');
    expect(section.drive_type).toBe('personal');
    const token = JSON.parse(section.token!) as Record<string, unknown>;
    expect(token.access_token).toBe('A1');
    expect(token.refresh_token).toBe('R1');
    // The code went to Microsoft once, from rclone; rclone asked for the drive with the sign-in's access.
    expect(fake.tokenRequests).toEqual([{ grant: 'authorization_code', refreshToken: null, code: 'GOOD' }]);
    expect(fake.requests).toContain('GET /_api/v2.0/me/drives');
    // rclone authorize has ended with the exchange: the port is free while the sign-in waits for its target.
    await expectPortFree();

    await made.drop(id);
    expect(fs.existsSync(path.dirname(signedIn.configFile))).toBe(false);
    expect(await codeOf(Promise.resolve().then(() => made.signedIn(id)))).toBe('signin_not_found');
  });

  it.skipIf(process.platform === 'win32')('keeps the sign-in\'s file for root alone, 0600 in a folder 0700 (Linux only: Windows has no such modes)', async () => {
    const fake = await microsoft();
    const { signIns: made, id } = await signIn(fake);
    const { configFile } = made.signedIn(id);
    // After rclone's questions for the drive, which write the file anew (rclone keeps the mode of the file it replaces).
    expect(fs.statSync(configFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(configFile)).mode & 0o777).toBe(0o700);
  });

  it('ends the sign-in at the time limit and frees the port', async () => {
    const fake = await microsoft();
    const made = make(fake, { signInMs: 1500, exchangeMs: 30_000, keepMs: 60_000, driveMs: 30_000 });
    const { id, loginUrl } = await made.start();
    const state = new URL(loginUrl).searchParams.get('state');
    // rclone waits for the code (a stray path: 404, it goes on waiting).
    expect(await portAnswer()).toBe('HTTP 404');

    await new Promise((resolve) => setTimeout(resolve, 1500));
    await expectPortFree();
    expect(await codeOf(made.finish(id, `http://localhost:53682/?code=GOOD&state=${state}`))).toBe('signin_not_found');
    expect(fake.tokenRequests).toEqual([]);
    expect(fs.existsSync(path.join(configDir, 'secrets', 'tmp', id))).toBe(false);
  });
});
