import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RcloneClient } from '../rclone/client.ts';
import { parseConfig, REMOTE } from '../rclone/config.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { type FakeGoogle, type FakeGoogleOptions, googleDriveConfig, startFakeGoogle } from '../rclone/test-google.test-helper.ts';
import { ResticClient, ResticError } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { openDatabase } from '../store/db.ts';
import { writePrivateFile } from '../store/private-files.ts';
import { TargetStore } from '../store/targets.ts';
import { type GoogleSignedIn, TargetService } from './service.ts';

// TargetService with the real rclone 1.76.0 and the real restic 0.20.0 against the stand-in for Google, through its
// proxy with the test certificate (Spec G20): the network goes to the service's rclone and, through the target's access,
// to restic and the rclone restic starts. Every program starts asynchronously (spawn): the stand-in lives in this
// process (test-google.test-helper.ts), so never runResticForTest here. What this cannot show: that the real Google
// answers like the stand-in, and restic against the owner's Drive (acceptance).

const HOOK_TIMEOUT = 60_000;

describe('TargetService against the stand-in for Google', { timeout: 30_000 }, () => {
  let rcloneBinary: string;
  let resticBinary: string;
  let tmp: string;
  let configDir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let secrets: SecretStore;
  let targetSecrets: TargetSecrets;
  let lines: string[];
  let fake: FakeGoogle | null;
  /** Every rclone and restic started; afterEach ends any still running, so none outlives a test. */
  let children: ChildProcess[];

  beforeAll(() => {
    rcloneBinary = testRcloneBinary();
    resticBinary = testResticBinary();
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-target-gdrive-'));
    configDir = path.join(tmp, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    db = openDatabase(configDir);
    targets = new TargetStore(db);
    secrets = new SecretStore(configDir);
    secrets.emergencyKey();
    secrets.setBackupPassword('mein-backup-passwort');
    targetSecrets = new TargetSecrets(configDir);
    lines = [];
    fake = null;
    children = [];
  });

  afterEach(async () => {
    try {
      const running = children.filter((child) => child.exitCode === null && child.signalCode === null);
      for (const child of running) child.kill('SIGKILL');
      await Promise.all(running.map((child) => new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve(null);
        else child.once('close', resolve);
      })));
      await fake?.close();
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT);

  const spawnTracked = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    children.push(child);
    return child;
  }) as typeof spawn;

  /** The service with real programs, and the stand-in's network for its rclone and for restic. */
  function serviceFor(google: FakeGoogle): { service: TargetService; restic: ResticClient } {
    const rclone = new RcloneClient({
      binary: rcloneBinary, cacheDir: path.join(configDir, 'cache', 'rclone'), spawnProcess: spawnTracked, network: google.network,
    });
    const restic = new ResticClient({ binary: resticBinary, cacheDir: path.join(tmp, 'restic-cache'), spawnProcess: spawnTracked });
    const service = new TargetService({
      targets, secrets, restic, dataRoot: path.join(tmp, 'mnt'), configDir, rclone, targetSecrets,
      scanHostKeys: () => Promise.reject(new Error('no SSH for Google Drive')), log: (line) => lines.push(line), network: google.network,
    });
    return { service, restic };
  }

  /** A finished sign-in as GoogleSignIns leaves it: an expired access A0 with R0, in secrets/tmp. */
  function signIn(): GoogleSignedIn {
    const configFile = path.join(targetSecrets.tmpDir(randomUUID()), 'rclone.conf');
    writePrivateFile(configFile, googleDriveConfig());
    return { configFile };
  }

  function accessIn(file: string): { access_token: string; refresh_token: string } {
    return JSON.parse(parseConfig(fs.readFileSync(file, 'utf8'))[REMOTE]!.token!) as { access_token: string; refresh_token: string };
  }

  // About 11 s alone on the Windows PC (rclone, then restic init, key add, cat config, backup and snapshots, each with
  // its own rclone); a full suite on a busy machine took it past 30 s once.
  it('sets up, checks and backs up a Google Drive target against the stand-in for Google', { timeout: 60_000 }, async () => {
    fake = await startFakeGoogle();
    const { service, restic } = serviceFor(fake);
    const signedIn = signIn();

    const target = await service.addGoogleDrive({ name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: null }, signedIn);
    expect(target).toMatchObject({ kind: 'gdrive', location: `gdrive:${target.id}`, settings: { path: 'Unraid-Backup' }, signin: 'ok' });
    // The app made the folder (and restic its own folders in it), all through the proxy.
    expect(fake.requests.some((request) => request.startsWith('POST www.googleapis.com/drive/v3/files?'))).toBe(true);
    expect(fake.requests.filter((request) => request.startsWith('CONNECT ') && !/^CONNECT (www|oauth2)\.googleapis\.com:443$/.test(request))).toEqual([]);
    // rclone renewed once, into the target's file; restic's rclone took that access. The sign-in's file is as it was.
    const file = targetSecrets.file(target.id, 'rclone.conf');
    expect(accessIn(file)).toEqual(expect.objectContaining({ access_token: 'A1', refresh_token: 'R0' }));
    expect(accessIn(signedIn.configFile).access_token).toBe('A0');
    expect(fake.tokenRequests.map((request) => request.refreshToken)).toEqual(['R0']);
    expect(fs.readdirSync(targetSecrets.dir(target.id))).toEqual(['rclone.conf']);

    // The folder is there now, once: a test of it with a second sign-in finds the target in it (renewing in its own file).
    const second = signIn();
    expect(await service.testGoogleDrive(second, 'Unraid-Backup')).toMatchObject({ ok: true, folder: 'target' });
    expect(accessIn(second.configFile).access_token).toBe('A2');
    expect(fake.tokenRequests.map((request) => request.refreshToken)).toEqual(['R0', 'R0']);

    expect(await service.check(target.id)).toEqual({ reachable: true, freeBytes: 16_105_078_784, totalBytes: 16_106_127_360 });
    expect(targets.get(target.id)!.signin).toBe('ok');

    const source = path.join(tmp, 'quelle');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'hallo.txt'), 'hallo google');
    const outcome = await restic.backup(service.access(target), { paths: [source], excludes: [], tags: ['kind-folder', 'item-1'], host: 'homeserver' });
    expect(outcome).toMatchObject({ complete: true, files: 1 });
    expect(await restic.snapshots(service.access(target))).toHaveLength(1);
    expect(fake.requests.some((request) => request.startsWith('POST www.googleapis.com/upload/drive/v3/files?'))).toBe(true);
    // No renewal since: the check and restic's rclone took the target's access A1 from its file.
    expect(fake.tokenRequests).toHaveLength(2);
    expect(accessIn(file).access_token).toBe('A1');
    expect(lines).toEqual([]);
  });

  // F12: restic through its rclone (stop_on_upload_limit = true) at Google's daily limit and at a full Drive. The target
  // is set up while Google takes uploads; then the stand-in's options are switched (it reads them at each request).
  // SKIPPED because of its duration (Task 7 report, F12): rclone ends each upload at once, but `serve restic` answers
  // restic 500, and restic 0.20 retries the first upload (its lock) for about 15 minutes: measured alone on the Windows
  // PC, 884 s (daily limit) and 855 s (full Drive) until "unable to create lock in backend" (exit 1), the setup of the
  // target 8 s before. Neither restic's nor rclone's retries are changed to make it shorter. Turned on, it needs its own
  // limit: two cases of about 900 s and the setup.
  it.skip('ends a backup at Google\'s daily limit as upload_limit and a full Drive as target_full', { timeout: 2_000_000 }, async () => {
    const options: FakeGoogleOptions = {};
    fake = await startFakeGoogle(options);
    const { service, restic } = serviceFor(fake);
    const target = await service.addGoogleDrive({ name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: null }, signIn());
    const source = path.join(tmp, 'quelle');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'hallo.txt'), 'hallo google');
    const backUp = (): Promise<unknown> => restic.backup(
      service.access(target), { paths: [source], excludes: [], tags: ['kind-folder', 'item-1'], host: 'homeserver' },
    ).then(() => null, (err: unknown) => err);

    for (const [option, kind] of [['uploadLimit', 'upload_limit'], ['storageFull', 'target_full']] as const) {
      options.uploadLimit = option === 'uploadLimit';
      options.storageFull = option === 'storageFull';
      const uploadsBefore = fake.requests.filter((request) => request.startsWith('POST www.googleapis.com/upload/')).length;
      const err = await backUp();
      expect(err, option).toBeInstanceOf(ResticError);
      expect((err as ResticError).kind, option).toBe(kind);
      // Google was asked to take an upload, and refused it.
      expect(fake.requests.filter((request) => request.startsWith('POST www.googleapis.com/upload/')).length, option).toBeGreaterThan(uploadsBefore);
    }
    // Nothing was stored.
    options.uploadLimit = false;
    options.storageFull = false;
    expect(await restic.snapshots(service.access(target))).toEqual([]);
  });
});
