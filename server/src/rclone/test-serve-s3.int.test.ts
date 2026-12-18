import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { limitSignal } from '../limits.ts';
import { ResticClient, ResticRetryError, type RepoAccess } from '../restic/client.ts';
import { s3RefusalOf } from '../restic/s3-refusal.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { testRcloneBinary } from './test-binary.ts';
import { serveS3ForTest, type ServedS3 } from './test-serve-s3.ts';

// The helper of the S3 tests against the real rclone 1.76.0 and restic 0.20.0, only on 127.0.0.1.

/** Whether something takes a connection at 127.0.0.1:`port`. */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

describe('rclone serve s3 for the tests', { timeout: 120_000 }, () => {
  let rclone: string;
  let restic: ResticClient;
  let tmp: string;
  let served: ServedS3 | undefined;

  beforeAll(() => {
    rclone = testRcloneBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-serve-s3-'));
    restic = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(tmp, 'restic-cache') });
  });

  afterEach(async () => {
    await served?.close();
    served = undefined;
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 30_000);

  it('restic reaches the served bucket with the made-up key and is refused with another', async () => {
    served = await serveS3ForTest(path.join(tmp, 'root'), rclone);
    expect(served.host).toBe('127.0.0.1');
    expect(served.endpoint).toBe(`127.0.0.1:${served.port}`);
    expect(served.bucket).toBe('ub-test-bucket');
    expect(served.accessKeyId).toMatch(/^UBTEST[0-9A-F]{14}$/);
    expect(served.secretAccessKey).toMatch(/^ub-test-[0-9a-f]{32}$/);
    expect(fs.statSync(path.join(served.root, 'ub-test-bucket')).isDirectory()).toBe(true);

    const passwordFile = path.join(tmp, 'pw');
    fs.writeFileSync(passwordFile, 'ub-test-passwort', { mode: 0o600 });
    // Without a region, as in probe P1: restic first asks the bucket for its location (see the next test).
    const repo: RepoAccess = {
      location: `s3:http://${served.endpoint}/${served.bucket}/unraid-backup`,
      passwordFile,
      env: { AWS_ACCESS_KEY_ID: served.accessKeyId, AWS_SECRET_ACCESS_KEY: served.secretAccessKey },
    };
    // With the made-up key: no target there yet, at once exit code 10 (H14).
    await expect(restic.repositoryConfig(repo, limitSignal(30_000))).rejects.toMatchObject({ name: 'ResticError', exitCode: 10 });

    // With another secret part restic retries; endAtRetry ends it at the first retry, and the line is a refused key.
    const wrongSecret = { ...repo, env: { ...repo.env, AWS_SECRET_ACCESS_KEY: `ub-test-${'0'.repeat(32)}` } };
    const asked: string[] = [];
    const refused = await restic.repositoryConfig(wrongSecret, limitSignal(30_000), { endAtRetry: (line) => { asked.push(line); return true; } })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ResticRetryError);
    expect(asked).toHaveLength(1);
    expect(s3RefusalOf((refused as ResticRetryError).line)).toBe('s3_key_refused');

    // An access key id the server does not know: refused as well.
    const unknownId = { ...repo, env: { ...repo.env, AWS_ACCESS_KEY_ID: 'UBTEST00000000000000' } };
    const unknown = await restic.repositoryId(unknownId, limitSignal(30_000), { endAtRetry: () => true }).catch((e: unknown) => e);
    expect(unknown).toBeInstanceOf(ResticRetryError);
    expect(s3RefusalOf((unknown as ResticRetryError).line)).toBe('s3_key_refused');

    // A bucket the server does not have.
    const otherBucket = { ...repo, location: `s3:http://${served.endpoint}/ub-test-fehlt/unraid-backup` };
    const missing = await restic.repositoryId(otherBucket, limitSignal(30_000), { endAtRetry: () => true }).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(ResticRetryError);
    expect(s3RefusalOf((missing as ResticRetryError).line)).toBe('s3_bucket_missing');
    expect(fs.existsSync(path.join(served.root, 'ub-test-fehlt'))).toBe(false);
  });

  it('with AWS_DEFAULT_REGION restic neither retries a refused key nor sees a missing bucket (a fact for the handler)', async () => {
    // Found while building task 1 (4.12.2026): with a region given, restic 0.20.0 does not ask for the bucket's location
    // and reads the config with HEAD alone. A refused key then ends at once with exit code 1 („Access Denied."), and a
    // bucket that is not there looks like a folder without a target (exit code 10), so that init would make the bucket.
    served = await serveS3ForTest(path.join(tmp, 'root'), rclone);
    const passwordFile = path.join(tmp, 'pw');
    fs.writeFileSync(passwordFile, 'ub-test-passwort', { mode: 0o600 });
    const env = { AWS_ACCESS_KEY_ID: served.accessKeyId, AWS_SECRET_ACCESS_KEY: served.secretAccessKey, AWS_DEFAULT_REGION: 'us-east-1' };
    const asked: string[] = [];
    const endAtRetry = (line: string): boolean => {
      asked.push(line);
      return true;
    };

    const wrongSecret: RepoAccess = {
      location: `s3:http://${served.endpoint}/${served.bucket}/unraid-backup`, passwordFile, env: { ...env, AWS_SECRET_ACCESS_KEY: `ub-test-${'0'.repeat(32)}` },
    };
    const refused = await restic.repositoryConfig(wrongSecret, limitSignal(30_000), { endAtRetry }).catch((e: unknown) => e);
    expect(refused).not.toBeInstanceOf(ResticRetryError);
    expect(refused).toMatchObject({ name: 'ResticError', exitCode: 1 });
    expect((refused as { detail: string }).detail).toContain('Access Denied');

    const missingBucket: RepoAccess = { location: `s3:http://${served.endpoint}/ub-test-fehlt/unraid-backup`, passwordFile, env };
    await expect(restic.repositoryConfig(missingBucket, limitSignal(30_000), { endAtRetry })).rejects.toMatchObject({ name: 'ResticError', exitCode: 10 });
    expect(asked).toEqual([]);
    expect(fs.existsSync(path.join(served.root, 'ub-test-fehlt'))).toBe(false);
  });

  it('makes the buckets it is given, each with keys of its own server', async () => {
    served = await serveS3ForTest(path.join(tmp, 'root'), rclone, { buckets: ['ub-test-a', 'ub-test-b'] });
    expect(served.bucket).toBe('ub-test-a');
    for (const bucket of ['ub-test-a', 'ub-test-b']) expect(fs.statSync(path.join(served.root, bucket)).isDirectory()).toBe(true);
    const other = await serveS3ForTest(path.join(tmp, 'root-2'), rclone);
    try {
      expect(other.port).not.toBe(served.port);
      expect(other.accessKeyId).not.toBe(served.accessKeyId);
      expect(other.secretAccessKey).not.toBe(served.secretAccessKey);
    } finally {
      await other.close();
    }
  });

  it('U4 rclone serve s3 takes two keys that see the same storage area', async () => {
    // Etappe 8 (Design U4): „Zugang ändern" moves an S3 target to a second key of the same store.
    served = await serveS3ForTest(path.join(tmp, 'root'), rclone, { keys: 2 });
    expect(served.keys).toHaveLength(2);
    const [first, second] = served.keys as [{ accessKeyId: string; secretAccessKey: string }, { accessKeyId: string; secretAccessKey: string }];
    expect(first).toEqual({ accessKeyId: served.accessKeyId, secretAccessKey: served.secretAccessKey });
    expect(second.accessKeyId).toMatch(/^UBTEST[0-9A-F]{14}$/);
    expect(second.secretAccessKey).toMatch(/^ub-test-[0-9a-f]{32}$/);
    expect(second.accessKeyId).not.toBe(first.accessKeyId);
    expect(second.secretAccessKey).not.toBe(first.secretAccessKey);

    const passwordFile = path.join(tmp, 'pw');
    fs.writeFileSync(passwordFile, 'ub-test-passwort', { mode: 0o600 });
    const at = (key: { accessKeyId: string; secretAccessKey: string }): RepoAccess => ({
      location: `s3:http://${served!.endpoint}/${served!.bucket}/unraid-backup`,
      passwordFile,
      env: { AWS_ACCESS_KEY_ID: key.accessKeyId, AWS_SECRET_ACCESS_KEY: key.secretAccessKey, AWS_DEFAULT_REGION: 'us-east-1' },
    });
    // Made with the first key, read with the second: the same target, so both keys see the same storage area.
    const id = await restic.init(at(first), limitSignal(60_000), {});
    expect(await restic.repositoryId(at(second), limitSignal(30_000))).toBe(id);
    expect(await restic.repositoryId(at(first), limitSignal(30_000))).toBe(id);
    // A key the server was not given is still refused.
    const unknown = await restic.repositoryId(at({ accessKeyId: 'UBTEST00000000000000', secretAccessKey: second.secretAccessKey }), limitSignal(30_000))
      .catch((e: unknown) => e);
    expect(unknown).toMatchObject({ name: 'ResticError', exitCode: 1 });
  });

  it('without keys the server has one key, the first', async () => {
    served = await serveS3ForTest(path.join(tmp, 'root'), rclone);
    expect(served.keys).toEqual([{ accessKeyId: served.accessKeyId, secretAccessKey: served.secretAccessKey }]);
  });

  it('close ends the server and nothing listens on its port', async () => {
    served = await serveS3ForTest(path.join(tmp, 'root'), rclone);
    const { port } = served;
    expect(await listening(port)).toBe(true);
    await served.close();
    expect(await listening(port)).toBe(false);
    // A second close does nothing.
    await served.close();
    served = undefined;
  });
});
