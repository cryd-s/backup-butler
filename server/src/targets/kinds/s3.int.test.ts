import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RcloneClient } from '../../rclone/client.ts';
import { testRcloneBinary } from '../../rclone/test-binary.ts';
import { serveS3ForTest, type ServedS3 } from '../../rclone/test-serve-s3.ts';
import { ResticClient } from '../../restic/client.ts';
import { testResticBinary } from '../../restic/test-binary.ts';
import { SecretStore } from '../../secrets/store.ts';
import { TargetSecrets } from '../../secrets/targets.ts';
import { openDatabase } from '../../store/db.ts';
import { TargetStore } from '../../store/targets.ts';
import { TargetService } from '../service.ts';

// The handler of an S3 store with the real restic 0.20.0 and rclone 1.76.0 against `rclone serve s3` on 127.0.0.1
// (serveS3ForTest), reached over http:// (s3Http, SD5), with the provider „Anderer Anbieter": its region us-east-1 goes to
// restic as AWS_DEFAULT_REGION, as for every store. Hetzner's addressing cannot be tried here (P4).

const MIB = 1024 * 1024;

describe('an S3 store against rclone serve s3', { timeout: 120_000 }, () => {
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

  /** What the form sends for the served store. */
  const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind: 's3', name: 'S3', provider: 'other', endpoint: served.endpoint, bucket: served.bucket,
    accessKeyId: served.accessKeyId, secretAccessKey: served.secretAccessKey, path: 'unraid-backup', ...over,
  });
  /** The folders of the server: one per bucket. */
  const buckets = (): string[] => fs.readdirSync(served.root).sort();

  beforeAll(() => {
    resticBinary = testResticBinary();
    rcloneBinary = testRcloneBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-s3-int-'));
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
    served = await serveS3ForTest(path.join(tmp, 'server'), rcloneBinary);
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await served.close();
    for (const other of others) await other.close();
    // The key goes into no log line, whatever the test did.
    for (const key of [served.accessKeyId, served.secretAccessKey]) expect(lines.join('\n')).not.toContain(key);
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 30_000);

  it('test of an empty bucket says new, of a bucket with a target says target', async () => {
    expect(await service.testKind('s3', body())).toEqual({ ok: true, folder: 'new', freeBytes: null, totalBytes: null });
    // The test made nothing at the store.
    expect(fs.readdirSync(path.join(served.root, served.bucket))).toEqual([]);
    expect(buckets()).toEqual([served.bucket]);

    await service.addKind('s3', body());
    expect(await service.testKind('s3', body({ name: 'Verbindungstest' }))).toEqual({ ok: true, folder: 'target', freeBytes: null, totalBytes: null });
    expect(await service.testKind('s3', body({ path: 'woanders' }))).toEqual({ ok: true, folder: 'new', freeBytes: null, totalBytes: null });
    expect(fs.readdirSync(path.join(configDir, 'secrets', 'tmp'))).toEqual([]);
  });

  it('add makes the target with the emergency key and takes over an existing one with the backup password', async () => {
    const init = vi.spyOn(client, 'init');
    const target = await service.addKind('s3', body({ uploadLimitMbit: 50 }));
    expect(target).toMatchObject({
      kind: 's3', name: 'S3', chunkerFrom: null, uploadLimitMbit: 50,
      settings: { provider: 'other', endpoint: served.endpoint, region: 'us-east-1', bucket: served.bucket, path: 'unraid-backup', bucketLookup: 'auto' },
    });
    expect(init).toHaveBeenCalledOnce();
    // The target lies in the folder of the bucket, and both passwords open it.
    expect(fs.existsSync(path.join(served.root, served.bucket, 'unraid-backup', 'config'))).toBe(true);
    const access = service.access(target);
    expect(await client.repositoryId(access)).toBe(target.repoId);
    expect(await client.repositoryId({ ...access, passwordFile: secrets.emergencyKeyFile() })).toBe(target.repoId);
    expect(await service.check(target.id)).toEqual({ reachable: true, freeBytes: null, totalBytes: null });

    // Removed from the app and added again: taken over with the backup password, not made anew.
    service.remove(target.id);
    const again = await service.addKind('s3', body({ name: 'S3 wieder' }));
    expect(again.repoId).toBe(target.repoId);
    expect(init).toHaveBeenCalledOnce();
    // The app has it: a third add is refused.
    await expect(service.addKind('s3', body({ name: 'S3 dritt' }))).rejects.toMatchObject({ code: 'already_added' });
    expect(targetSecrets.ids()).toEqual([again.id]);
  });

  it('add with a missing bucket answers s3_bucket_missing and makes no bucket', async () => {
    const init = vi.spyOn(client, 'init');
    expect(await service.testKind('s3', body({ bucket: 'ub-test-tippfehler' }))).toEqual({ ok: false, code: 's3_bucket_missing' });
    await expect(service.addKind('s3', body({ bucket: 'ub-test-tippfehler' }))).rejects.toMatchObject({ name: 'TargetError', code: 's3_bucket_missing' });
    expect(init).not.toHaveBeenCalled();
    expect(buckets()).toEqual([served.bucket]);
    expect(targets.list()).toEqual([]);
    expect(targetSecrets.ids()).toEqual([]);
    expect(fs.readdirSync(path.join(configDir, 'secrets', 'tmp'))).toEqual([]);
  });

  it('a wrong secret part answers s3_key_refused within 10 s', async () => {
    const wrong = body({ secretAccessKey: `ub-test-${'0'.repeat(32)}` });
    let started = performance.now();
    expect(await service.testKind('s3', wrong)).toEqual({ ok: false, code: 's3_key_refused' });
    expect(performance.now() - started).toBeLessThan(10_000);
    started = performance.now();
    await expect(service.addKind('s3', wrong)).rejects.toMatchObject({ name: 'TargetError', code: 's3_key_refused' });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(targetSecrets.ids()).toEqual([]);
    expect(fs.readdirSync(path.join(served.root, served.bucket))).toEqual([]);
  });

  it('an unknown key id answers s3_key_refused, a stopped server s3_unreachable', async () => {
    expect(await service.testKind('s3', body({ accessKeyId: 'UBTEST00000000000000' }))).toEqual({ ok: false, code: 's3_key_refused' });
    const gone = await serveS3ForTest(path.join(tmp, 'server-weg'), rcloneBinary);
    others.push(gone);
    await gone.close();
    const started = performance.now();
    expect(await service.testKind('s3', body({ endpoint: gone.endpoint }))).toEqual({ ok: false, code: 's3_unreachable' });
    await expect(service.addKind('s3', body({ endpoint: gone.endpoint }))).rejects.toMatchObject({ code: 's3_unreachable' });
    expect(performance.now() - started).toBeLessThan(60_000);
    expect(targetSecrets.ids()).toEqual([]);
  });

  it('the upload limit holds: 8 MiB at 2 Mbit/s take at least 30 s', async () => {
    const target = await service.addKind('s3', body({ uploadLimitMbit: 2 }));
    const data = path.join(tmp, 'daten');
    fs.mkdirSync(data);
    for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(data, `zufall-${i}.bin`), crypto.randomBytes(MIB));
    const access = service.access(target);
    expect(access.limitUploadKib).toBe(244);
    const started = performance.now();
    const out = await client.backup(access, { paths: [data], excludes: [], tags: ['kind-folder', 'item-x'], host: 'homeserver' });
    const seconds = (performance.now() - started) / 1000;
    expect(out.snapshotId).toMatch(/^[0-9a-f]{64}$/);
    // 8 MiB at 244 KiB/s: 33.6 s.
    expect(seconds).toBeGreaterThanOrEqual(30);
  });
});
