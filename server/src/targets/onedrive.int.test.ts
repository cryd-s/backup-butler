import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { RcloneClient } from '../rclone/client.ts';
import { parseConfig, REMOTE } from '../rclone/config.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { expiredOneDriveConfig, type FakeMicrosoft, type FakeMicrosoftOptions, startFakeMicrosoft } from '../rclone/test-microsoft.test-helper.ts';
import type { ResticClient } from '../restic/client.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { openDatabase } from '../store/db.ts';
import { writePrivateFile } from '../store/private-files.ts';
import { TargetStore } from '../store/targets.ts';
import { TargetService, type SignedIn } from './service.ts';

// TargetService with the real rclone 1.76.0 against the stand-in for Microsoft on 127.0.0.1 (Spec E18); restic is
// stood in for, because the stand-in does not take restic's uploads. What this cannot show: that the real Microsoft
// answers like the stand-in, and restic against the real OneDrive (acceptance).

const HOOK_TIMEOUT = 60_000;
const NEW_REPO_ID = 'b'.repeat(64);
/** The space the stand-in reports for every drive. */
const FREE = 5_367_660_544;
const TOTAL = 5_368_709_120;

describe('TargetService against the stand-in for Microsoft', { timeout: 30_000 }, () => {
  let binary: string;
  let tmp: string;
  let configDir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let secrets: SecretStore;
  let targetSecrets: TargetSecrets;
  let restic: { init: Mock<ResticClient['init']>; repositoryId: Mock<ResticClient['repositoryId']>; addKey: Mock<ResticClient['addKey']> };
  let lines: string[];
  let fakes: FakeMicrosoft[];
  /** Every rclone the client started; afterEach ends any still running, so none outlives a test. */
  let children: ChildProcess[];
  let service: TargetService;

  beforeAll(() => {
    binary = testRcloneBinary();
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-target-onedrive-'));
    configDir = path.join(tmp, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    db = openDatabase(configDir);
    targets = new TargetStore(db);
    secrets = new SecretStore(configDir);
    secrets.emergencyKey();
    secrets.setBackupPassword('mein-backup-passwort');
    targetSecrets = new TargetSecrets(configDir);
    restic = {
      init: vi.fn<ResticClient['init']>().mockResolvedValue(NEW_REPO_ID),
      repositoryId: vi.fn<ResticClient['repositoryId']>().mockResolvedValue(NEW_REPO_ID),
      addKey: vi.fn<ResticClient['addKey']>().mockResolvedValue(undefined),
    };
    lines = [];
    fakes = [];
    children = [];
    const spawnTracked = ((...args: Parameters<typeof spawn>) => {
      const child = spawn(...args);
      children.push(child);
      return child;
    }) as typeof spawn;
    const rclone = new RcloneClient({ binary, cacheDir: path.join(configDir, 'cache', 'rclone'), spawnProcess: spawnTracked });
    service = new TargetService({
      targets, secrets, restic: restic as unknown as ResticClient, dataRoot: path.join(tmp, 'mnt'), configDir, rclone, targetSecrets,
      scanHostKeys: () => Promise.reject(new Error('no SSH for OneDrive')), log: (line) => lines.push(line),
    });
  });

  afterEach(async () => {
    try {
      const running = children.filter((child) => child.exitCode === null && child.signalCode === null);
      for (const child of running) child.kill('SIGKILL');
      await Promise.all(running.map((child) => new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve(null);
        else child.once('close', resolve);
      })));
      for (const fake of fakes) await fake.close();
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT);

  async function microsoft(options?: FakeMicrosoftOptions): Promise<FakeMicrosoft> {
    const fake = await startFakeMicrosoft(options);
    fakes.push(fake);
    return fake;
  }

  /** A finished sign-in against `fake`, as OneDriveSignIns leaves it: an expired access A0 with R0, in secrets/tmp. */
  function signIn(fake: FakeMicrosoft): SignedIn {
    const configFile = path.join(targetSecrets.tmpDir(randomUUID()), 'rclone.conf');
    writePrivateFile(configFile, expiredOneDriveConfig(fake));
    return { configFile, driveId: 'abc123', driveType: 'personal' };
  }

  function accessIn(file: string): string {
    return (JSON.parse(parseConfig(fs.readFileSync(file, 'utf8'))[REMOTE]!.token!) as { access_token: string }).access_token;
  }

  it('answers the test of a folder against the stand-in for Microsoft', async () => {
    const cases: [FakeMicrosoftOptions['folders'], unknown][] = [
      [{}, { ok: true, folder: 'new', freeBytes: FREE, totalBytes: TOTAL }],
      [{ 'Unraid-Backup': [] }, { ok: true, folder: 'empty', freeBytes: FREE, totalBytes: TOTAL }],
      [
        { 'Unraid-Backup': [{ name: 'config', isDir: false }, { name: 'keys', isDir: true }] },
        { ok: true, folder: 'target', freeBytes: FREE, totalBytes: TOTAL },
      ],
      [{ 'Unraid-Backup': [{ name: 'x.txt', isDir: false }] }, { ok: false, code: 'target_not_empty' }],
    ];
    for (const [folders, answer] of cases) {
      const fake = await microsoft({ folders });
      const signedIn = signIn(fake);
      expect(await service.testOneDrive(signedIn, 'Unraid-Backup'), JSON.stringify(folders)).toEqual(answer);
      // rclone renewed the access into the file it was given: the sign-in's.
      expect(accessIn(signedIn.configFile)).toBe('A1');
      expect(fake.requests.some((request) => request.startsWith('POST ') && request.endsWith('/children'))).toBe(false);
    }
    expect(targets.list()).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('creates the folder at OneDrive when it is new', async () => {
    const fake = await microsoft();
    const signedIn = signIn(fake);
    const target = await service.addOneDrive({ name: 'OneDrive', path: 'Unraid-Backup', uploadLimitMbit: null }, signedIn);

    expect(fake.requests.filter((request) => request.startsWith('POST ') && request.endsWith('/children'))).toHaveLength(1);
    expect(target).toMatchObject({
      kind: 'onedrive', repoId: NEW_REPO_ID, settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' }, signin: 'ok',
    });
    expect(restic.init.mock.calls[0]![0]).toMatchObject({
      location: 'rclone:ziel:Unraid-Backup', env: { RCLONE_CONFIG: targetSecrets.file(target.id, 'rclone.conf') },
    });
    // rclone renewed the access into the target's file; the sign-in's file is as it was.
    expect(accessIn(targetSecrets.file(target.id, 'rclone.conf'))).toBe('A1');
    expect(accessIn(signedIn.configFile)).toBe('A0');
    expect(fs.readdirSync(targetSecrets.dir(target.id))).toEqual(['rclone.conf']);

    // The folder is there now: a test of the same folder finds it, and the target is reachable.
    expect(await service.testOneDrive(signIn(fake), 'Unraid-Backup')).toMatchObject({ ok: true, folder: 'empty' });
    expect(await service.check(target.id)).toEqual({ reachable: true, freeBytes: FREE, totalBytes: TOTAL });
    expect(lines).toEqual([]);
  });

  it('marks the sign-in expired after two refusals of the stand-in, and names a refused client', async () => {
    const fake = await microsoft();
    const target = await service.addOneDrive({ name: 'OneDrive', path: 'Unraid-Backup', uploadLimitMbit: null }, signIn(fake));
    const file = targetSecrets.file(target.id, 'rclone.conf');

    // Microsoft refuses every renewal: rclone's words become signin_expired, twice, and nothing reaches restic.
    const refusing = await microsoft({ refuse: 'invalid_grant' });
    writePrivateFile(file, expiredOneDriveConfig(refusing));
    restic.repositoryId.mockClear();
    let started = children.length;
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null, problem: 'signin_expired' });
    // Two rclone, one after the other.
    expect(children.slice(started).map((child) => child.spawnargs[1])).toEqual(['about', 'about']);
    // rclone 1.76.0 asks /token more than once per call before it gives up; both calls asked with the old key only.
    expect(refusing.tokenRequests.length).toBeGreaterThanOrEqual(2);
    expect(refusing.tokenRequests.every((request) => request.refreshToken === 'R0')).toBe(true);
    expect(restic.repositoryId).not.toHaveBeenCalled();
    expect(targets.get(target.id)!.signin).toBe('expired');

    // Microsoft refuses rclone itself: not reachable, not expired, and the log names the error only.
    const client = await microsoft({ refuse: 'invalid_client' });
    writePrivateFile(file, expiredOneDriveConfig(client));
    targets.setSignin(target.id, 'ok');
    started = children.length;
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
    expect(children.slice(started).map((child) => child.spawnargs[1])).toEqual(['about']);
    expect(client.tokenRequests.length).toBeGreaterThan(0);
    expect(targets.get(target.id)!.signin).toBe('ok');
    expect(lines).toEqual(['Pr\u00fcfung von \u201eOneDrive\u201c: Microsoft lehnt den Zugang von rclone ab (invalid_client)']);
  });
});
