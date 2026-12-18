import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDocumentSource } from '../app-settings/document.ts';
import { emergencyFile } from '../emergency-file.ts';
import { GoogleClientStore } from '../google/client-store.ts';
import { limitSignal } from '../limits.ts';
import { RcloneClient } from '../rclone/client.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { serveS3ForTest, type ServedS3 } from '../rclone/test-serve-s3.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { NotifySecrets } from '../secrets/notify.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { openDatabase } from '../store/db.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { TargetService } from './service.ts';

// „Zugang ändern" (Etappe 8, Design 2.9) with the real restic 0.20.0 and rclone 1.76.0 against `rclone serve s3` on
// 127.0.0.1 with two access keys that see the same storage area (U4, serveS3ForTest with keys: 2), reached over http://
// (s3Http) with the provider „Anderer Anbieter", as in kinds/s3.int.test.ts.

type Key = { accessKeyId: string; secretAccessKey: string };

const run = promisify(execFile);

describe('„Zugang ändern" of an S3 store against rclone serve s3', { timeout: 120_000 }, () => {
  let resticBinary: string;
  let rcloneBinary: string;
  let tmp: string;
  let configDir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let secrets: SecretStore;
  let targetSecrets: TargetSecrets;
  let client: ResticClient;
  let service: TargetService;
  let served: ServedS3;
  /** Further servers a test starts; each is closed after it. */
  let others: ServedS3[];
  let lines: string[];

  const body = (key: Key): Record<string, unknown> => ({
    kind: 's3', name: 'S3', provider: 'other', endpoint: served.endpoint, bucket: served.bucket, ...key, path: 'unraid-backup',
  });
  const never = (): AbortSignal => new AbortController().signal;
  const keyOf = (target: Target): Key => JSON.parse(targetSecrets.read(target.id, 's3.json')!) as Key;

  /** rclone against the test's server on 127.0.0.1 with `key`, everything of the store in the environment. */
  async function viaServer(key: Key, args: string[]): Promise<void> {
    await run(rcloneBinary, args, {
      env: {
        ...process.env,
        RCLONE_CONFIG: path.join(tmp, 'keine.conf'),
        RCLONE_S3_PROVIDER: 'Other',
        RCLONE_S3_ENDPOINT: `http://${served.endpoint}`,
        RCLONE_S3_ACCESS_KEY_ID: key.accessKeyId,
        RCLONE_S3_SECRET_ACCESS_KEY: key.secretAccessKey,
      },
      timeout: 60_000,
    });
  }

  beforeAll(() => {
    resticBinary = testResticBinary();
    rcloneBinary = testRcloneBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-access-int-'));
    configDir = path.join(tmp, 'config');
    fs.mkdirSync(path.join(tmp, 'mnt'), { recursive: true });
    db = openDatabase(configDir);
    targets = new TargetStore(db);
    secrets = new SecretStore(configDir);
    secrets.emergencyKey();
    secrets.setBackupPassword('ub-test-backup-passwort');
    targetSecrets = new TargetSecrets(configDir);
    client = new ResticClient({ binary: resticBinary, cacheDir: path.join(tmp, 'restic-cache') });
    lines = [];
    others = [];
    service = new TargetService({
      targets, secrets, restic: client, dataRoot: path.join(tmp, 'mnt'), configDir,
      rclone: new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(configDir, 'cache', 'rclone'), log: (line) => lines.push(line) }),
      targetSecrets, scanHostKeys: async () => '', log: (line) => lines.push(line), s3Http: true,
    });
    served = await serveS3ForTest(path.join(tmp, 'server'), rcloneBinary, { keys: 2 });
  }, 60_000);

  afterEach(async () => {
    await served.close();
    for (const other of others) await other.close();
    // No key part goes into a log line, whatever the test did.
    for (const key of [...served.keys, ...others.flatMap((other) => other.keys)]) {
      expect(lines.join('\n')).not.toContain(key.accessKeyId);
      expect(lines.join('\n')).not.toContain(key.secretAccessKey);
    }
    // The folders of the calls are gone.
    const tmpDir = path.join(configDir, 'secrets', 'tmp');
    expect(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []).toEqual([]);
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 30_000);

  it('an S3 target moves to the second key, and check reaches it then', async () => {
    expect(served.keys).toHaveLength(2);
    const [first, second] = served.keys as [Key, Key];
    const target = await service.addKind('s3', body(first));
    expect(await service.check(target.id)).toMatchObject({ reachable: true });

    const done = await service.changeAccess(target.id, { kind: 's3', ...second }, never());
    expect(done).toMatchObject({ keyFallback: false, userChanged: false });
    expect(done.target.repoId).toBe(target.repoId);
    expect(keyOf(target)).toEqual(second);
    // Every later access takes the second key, and the check reaches the same target with it.
    expect(service.access(target).env).toMatchObject({ AWS_ACCESS_KEY_ID: second.accessKeyId, AWS_SECRET_ACCESS_KEY: second.secretAccessKey });
    expect(await service.check(target.id)).toEqual({ reachable: true, freeBytes: null, totalBytes: null });
    expect(targets.get(target.id)).toMatchObject({ reachProblem: null, settings: target.settings });
    // Nothing was made at the store: the one target, still in its folder.
    expect(fs.readdirSync(served.root)).toEqual([served.bucket]);
    expect(fs.readdirSync(path.join(served.root, served.bucket))).toEqual(['unraid-backup']);
  });

  it('a second S3 store with its own repository is access_other_target and the target keeps its old key', async () => {
    const [first, second] = served.keys as [Key, Key];
    const target = await service.addKind('s3', body(first));
    const place = path.join(served.root, served.bucket, 'unraid-backup');

    // A second store with a repository of its own, made with the same backup password: another id.
    const other = await serveS3ForTest(path.join(tmp, 'zweiter'), rcloneBinary);
    others.push(other);
    const otherRepo: RepoAccess = {
      location: `s3:http://${other.endpoint}/${other.bucket}/unraid-backup`, passwordFile: secrets.backupPasswordFile(),
      env: { AWS_ACCESS_KEY_ID: other.accessKeyId, AWS_SECRET_ACCESS_KEY: other.secretAccessKey, AWS_DEFAULT_REGION: 'us-east-1' },
    };
    const otherId = await client.init(otherRepo, limitSignal(60_000), {});
    expect(otherId).not.toBe(target.repoId);
    await other.close();
    // The storage area the new key leads to holds that repository at the target's place (the target's own is set aside).
    // Written through the server, not beside it: rclone serve s3 keeps what it listed, and files changed behind it
    // read as a broken object (restic retries), which is not the case this test is about.
    const setAside = path.join(tmp, 'beiseite');
    fs.cpSync(place, setAside, { recursive: true });
    const atPlace = `:s3:${served.bucket}/unraid-backup`;
    await viaServer(first, ['sync', path.join(other.root, other.bucket, 'unraid-backup'), atPlace]);

    const before = targetSecrets.read(target.id, 's3.json');
    await expect(service.changeAccess(target.id, { kind: 's3', ...second }, never()))
      .rejects.toMatchObject({ name: 'TargetError', code: 'access_other_target' });
    expect(targetSecrets.read(target.id, 's3.json')).toBe(before);
    expect(keyOf(target)).toEqual(first);

    // No repository there at all: access_other_target as well, and nothing is made.
    await viaServer(first, ['purge', atPlace]);
    await expect(service.changeAccess(target.id, { kind: 's3', ...second }, never()))
      .rejects.toMatchObject({ code: 'access_other_target' });
    expect(fs.existsSync(path.join(place, 'config'))).toBe(false);
    expect(keyOf(target)).toEqual(first);

    // Its own repository back: the target opens with its old key as before.
    await viaServer(first, ['copy', setAside, atPlace]);
    expect(await service.check(target.id)).toEqual({ reachable: true, freeBytes: null, totalBytes: null });
  });

  it('the next settings document holds the new s3.json, the emergency file holds neither key part', async () => {
    const [first, second] = served.keys as [Key, Key];
    const target = await service.addKind('s3', body(first));
    await service.changeAccess(target.id, { kind: 's3', ...second }, never());

    const now = new Date(2026, 11, 10, 22, 0);
    const document = createDocumentSource({
      db, targets, settings: new SettingsStore(db), targetSecrets,
      googleClient: new GoogleClientStore(path.join(configDir, 'secrets', 'google-client.json')), notifySecrets: new NotifySecrets(configDir),
      appVersion: '1.0.0', serverName: 'Test-Server', statesHost: () => 'test-staende', installId: () => 'install-a',
    }).build(target.id, now);
    expect(document.secrets.targets[target.id]).toEqual({ 's3.json': JSON.stringify(second) });
    expect(JSON.stringify(document)).not.toContain(first.secretAccessKey);

    const file = JSON.stringify(await emergencyFile([targets.get(target.id)!], async () => [], '1.0.0', now));
    expect(file).toContain(served.bucket);
    for (const part of [first.accessKeyId, first.secretAccessKey, second.accessKeyId, second.secretAccessKey]) expect(file).not.toContain(part);
  });
});
