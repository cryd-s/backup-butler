import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RcloneClient } from '../../server/src/rclone/client.ts';
import { networkEnv, parseConfig, REMOTE } from '../../server/src/rclone/config.ts';
import { testRcloneBinary } from '../../server/src/rclone/test-binary.ts';
import { type FakeGoogle, googleDriveConfig, startFakeGoogle, TEST_CLIENT } from '../../server/src/rclone/test-google.test-helper.ts';
import { ResticClient, type RepoAccess } from '../../server/src/restic/client.ts';
import { ReadOnlyRestic, readOnlyRcloneOptions } from '../../server/src/restic/read-only.ts';
import { testResticBinary } from '../../server/src/restic/test-binary.ts';
import { writePrivateFile } from '../../server/src/store/private-files.ts';
import { ProgramCore } from './core.ts';
import { ProgramEvents } from './events.ts';
import { ProgramGoogleSignIns } from './gdrive-signin.ts';
import { openTarget, type OpenDeps } from './open-target.ts';
import { SessionDir } from './session-dir.ts';

// The program against the stand-in for Google (server/src/rclone/test-google.test-helper.ts), with the real rclone 1.76.0
// and the real restic 0.20.0: the program signs in with a code (its own fetch to the stand-in's device flow), then opens a
// Google Drive target that the app made, through the stand-in's proxy with the test certificate (the network a test hands
// in; the program never has one). The stand-in lives in this process, so every rclone and restic starts asynchronously
// (spawn): never runResticForTest, never program/build/smoke-target.ts, never the pattern of open-target.int.test.ts.
//
// What it cannot show (only the owner's account can): whether a NEW sign-in of his client sees the folder the app made
// (with drive.file Google shows a client only what it made; the stand-in shows every file), Google's real answers, and
// how long the real Drive takes.

const HOOK_TIMEOUT = 60_000;
const PASSWORD = 'backup-passwort-1';
const FOLDER = 'Unraid-Backup';
/** Node's own fetch: the global one is never replaced here, but the program's sign-in gets this one explicitly. */
const nodeFetch = globalThis.fetch;

/** Node's fetch to the stand-in; the interval of a device code (5 s at the stand-in) becomes 1 s, the shortest Google says. */
const quick = (async (input: string | URL | Request, init?: RequestInit) => {
  const res = await nodeFetch(input, init);
  if (!String(input).endsWith('/device/code') || res.status !== 200) return res;
  const json = (await res.json()) as Record<string, unknown>;
  return new Response(JSON.stringify({ ...json, interval: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

describe('the program against the stand-in for Google', { timeout: 30_000 }, () => {
  let rcloneBinary: string;
  let resticBinary: string;
  let formerPath: string | undefined;
  let tmp: string;
  let session: SessionDir;
  let lines: string[];
  let fake: FakeGoogle | null;
  let signIns: ProgramGoogleSignIns[];
  /** Every rclone and restic started; afterEach ends any still running, so none outlives a test. */
  let children: ChildProcess[];

  beforeAll(() => {
    rcloneBinary = testRcloneBinary();
    resticBinary = testResticBinary();
    // restic starts `rclone` by name (rclone.program=rclone, the program's read-only options): the folder of the rclone
    // of the tests goes first on PATH, for as long as these tests run.
    formerPath = process.env.PATH;
    if (path.isAbsolute(rcloneBinary)) process.env.PATH = `${path.dirname(rcloneBinary)}${path.delimiter}${formerPath ?? ''}`;
  }, HOOK_TIMEOUT);

  afterAll(() => {
    process.env.PATH = formerPath;
  });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-program-gdrive-'));
    session = SessionDir.create(tmp, process.pid);
    lines = [];
    fake = null;
    signIns = [];
    children = [];
  });

  afterEach(async () => {
    try {
      for (const signins of signIns) await signins.stop();
      const running = children.filter((child) => child.exitCode === null && child.signalCode === null);
      for (const child of running) child.kill('SIGKILL');
      await Promise.all(running.map((child) => new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve(null);
        else child.once('close', resolve);
      })));
      await fake?.close();
    } finally {
      session.removeSync();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }, HOOK_TIMEOUT);

  const spawnTracked = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    children.push(child);
    return child;
  }) as typeof spawn;

  function programSignIns(google: FakeGoogle): ProgramGoogleSignIns {
    const signins = new ProgramGoogleSignIns({
      session, endpoints: google.endpoints, fetchImpl: quick, log: (line) => lines.push(line),
      times: { signInMs: 60_000, pollMinMs: 0, slowDownMs: 0 },
    });
    signIns.push(signins);
    return signins;
  }

  /**
   * A Google Drive target as the app makes it (TargetService.setUpGoogleDrive): its own file with A0/R0, the folder made
   * by rclone, restic init and one backup through the folder, all with the full (writing) restic of the app. Its repo id.
   */
  async function appTarget(google: FakeGoogle): Promise<string> {
    const conf = path.join(tmp, 'app', 'rclone.conf');
    fs.mkdirSync(path.dirname(conf), { recursive: true });
    writePrivateFile(conf, googleDriveConfig());
    const appRclone = new RcloneClient({
      binary: rcloneBinary, cacheDir: path.join(tmp, 'app', 'rclone-cache'), spawnProcess: spawnTracked, network: google.network,
    });
    await appRclone.mkdir(conf, FOLDER);
    const passwordFile = path.join(tmp, 'app', 'password');
    writePrivateFile(passwordFile, PASSWORD);
    const access: RepoAccess = {
      location: `rclone:${REMOTE}:${FOLDER}`, passwordFile,
      env: { RCLONE_CONFIG: conf, RCLONE_CACHE_DIR: path.join(tmp, 'app', 'rclone-cache'), ...networkEnv(google.network) },
      options: ['rclone.program=rclone', 'rclone.args=serve restic --stdio --b2-hard-delete', 'rclone.connections=4'],
    };
    const app = new ResticClient({ binary: resticBinary, cacheDir: path.join(tmp, 'app', 'restic-cache'), spawnProcess: spawnTracked });
    const repoId = await app.init(access);
    const source = path.join(tmp, 'quelle');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'Miete.txt'), 'miete\n');
    const outcome = await app.backup(access, { paths: [source], excludes: [], tags: ['kind-folder', 'item-1'], host: 'homeserver' });
    expect(outcome).toMatchObject({ complete: true, files: 1 });
    return repoId;
  }

  // About 10 s alone on the Windows PC (rclone mkdir, restic init and backup of the app, the sign-in of about 1 s, then
  // two looks of rclone and restic's cat config and snapshots, each with its own rclone).
  it('signs in and opens a target that the app made at the stand-in for Google', { timeout: 60_000 }, async () => {
    fake = await startFakeGoogle({ device: { pendingPolls: 1 } });
    const repoId = await appTarget(fake);
    const before = fake.requests.length;
    const renewals = fake.tokenRequests.length;

    // The program: a sign-in with the code, at the stand-in's device flow.
    const signins = programSignIns(fake);
    const { signInId, userCode } = await signins.start({ ...TEST_CLIENT });
    expect(userCode).toBe('WDJB-MJHT');
    expect(signins.state(signInId)).toEqual({ phase: 'waiting', code: null });
    await vi.waitFor(() => expect(signins.state(signInId).phase).not.toBe('waiting'), { timeout: 15_000, interval: 50 });
    expect(signins.state(signInId)).toEqual({ phase: 'signed_in', code: null });
    const signInFile = signins.configFileOf(signInId);
    const signedIn = fs.readFileSync(signInFile, 'utf8');

    // Then the opening, with the program's own rclone and restic only through the read-only facade.
    const restic = new ReadOnlyRestic({ binary: resticBinary, cacheDir: path.join(tmp, 'cache', 'restic'), spawnProcess: spawnTracked });
    const deps: OpenDeps = {
      restic,
      rclone: new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(tmp, 'cache', 'rclone-own'), spawnProcess: spawnTracked, network: fake.network }),
      scanHostKeys: () => Promise.reject(new Error('no SSH for Google Drive')),
      session,
      rcloneOptions: [],
      cacheDir: path.join(tmp, 'cache'),
      googleSignIns: signins,
      network: fake.network,
    };
    const opened = await openTarget({ kind: 'gdrive', name: null, signInId, path: FOLDER, secret: PASSWORD, repoId }, deps);
    expect(opened).toMatchObject({ name: 'Google Drive', kind: 'gdrive', repoId, localFolder: null, firstHostKeys: null });
    expect(opened.access.options).toEqual(readOnlyRcloneOptions());
    expect(opened.access.env!.RCLONE_CONFIG).toBe(path.join(session.path, opened.id, 'rclone.conf'));
    const states = await restic.listStates(opened.access, []);
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ tags: ['kind-folder', 'item-1'], host: 'homeserver' });

    // Read-only: since the program began, nothing reached Google's Drive but questions (no upload, no folder made, nothing
    // changed or deleted), and every way out went through the proxy to Google's two names.
    const since = fake.requests.slice(before);
    expect(since.filter((request) => /^(POST|PUT|PATCH|DELETE) www\.googleapis\.com/.test(request))).toEqual([]);
    expect(since.some((request) => request.startsWith('GET www.googleapis.com/drive/v3/files'))).toBe(true);
    expect(since.filter((request) => request.startsWith('CONNECT ') && !/^CONNECT (www|oauth2)\.googleapis\.com:443$/.test(request))).toEqual([]);
    // The access of the sign-in was fresh: no renewal, and the sign-in's file is as it was written.
    expect(fake.tokenRequests.slice(renewals).map((request) => request.grant)).toEqual([
      'urn:ietf:params:oauth:grant-type:device_code', 'urn:ietf:params:oauth:grant-type:device_code',
    ]);
    expect(fs.readFileSync(signInFile, 'utf8')).toBe(signedIn);
    expect(parseConfig(signedIn)[REMOTE]).toMatchObject({ client_id: TEST_CLIENT.clientId, scope: 'drive.file' });
    expect(lines).toEqual([]);
  });

  it('ends the waiting when the program quits', async () => {
    fake = await startFakeGoogle({ device: { pendingPolls: 1000 } });
    const googleSignIns = programSignIns(fake);
    const core = new ProgramCore({
      restic: new ReadOnlyRestic({ binary: resticBinary, cacheDir: path.join(tmp, 'cache', 'restic') }),
      rclone: new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(tmp, 'cache', 'rclone') }),
      session, cacheDir: path.join(tmp, 'cache'), version: '1.2.3', log: (line) => lines.push(line), events: new ProgramEvents(), googleSignIns,
    });
    const { signInId } = await core.googleSignIns.start(TEST_CLIENT);
    // It asks the token address while it waits.
    await vi.waitFor(() => expect(fake!.tokenRequests.length).toBeGreaterThanOrEqual(2), { timeout: 10_000, interval: 25 });

    expect(core.quit()).toBe(true);
    await core.stop();
    expect(core.googleSignIns.state(signInId)).toEqual({ phase: 'failed', code: 'gdrive_signin_not_found' });
    expect(fs.existsSync(session.path)).toBe(false);
    // From the quit on, Google is asked nothing more: three pauses of the sign-in later, still the same questions.
    const asked = fake.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(fake.requests.length).toBe(asked);
    // Ended by the program: no failure, no line.
    expect(lines).toEqual([]);
  });
});
