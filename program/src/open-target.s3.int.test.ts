import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testRcloneBinary } from '../../server/src/rclone/test-binary.ts';
import { serveS3ForTest, type ServedS3 } from '../../server/src/rclone/test-serve-s3.ts';
import { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { testResticBinary } from '../../server/src/restic/test-binary.ts';
import { OpenError, openTarget, type OpenDeps } from './open-target.ts';
import { SessionDir } from './session-dir.ts';

// With the real restic 0.20.0 against `rclone serve s3` 1.76.0 on 127.0.0.1 (serveS3ForTest), over http:// as only a
// test may (OpenDeps.s3Http). The program sets the region as the app does and never asks rclone (S10).

const PASSWORD = 'backup-passwort-s3';
const REGION = 'us-east-1';
const FOLDER = 'unraid-backup';

/** restic, without blocking the event loop (rclone's server is a child of this process too). */
function restic(binary: string, args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(binary, args, { env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : -1;
      resolve({ code, stdout, stderr });
    });
  });
}

describe('openTarget with an S3 store', { timeout: 120_000 }, () => {
  let resticBinary: string;
  let rcloneBinary: string;
  let base: string;
  let session: SessionDir;
  let served: ServedS3 | undefined;

  beforeAll(() => {
    resticBinary = testResticBinary();
    rcloneBinary = testRcloneBinary();
  }, 60_000);

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-open-s3-'));
    session = SessionDir.create(base, process.pid);
    served = await serveS3ForTest(path.join(base, 'speicher'), rcloneBinary);
  });

  afterEach(async () => {
    await served?.close();
    served = undefined;
    session.removeSync();
    fs.rmSync(base, { recursive: true, force: true });
  }, 30_000);

  function deps(): OpenDeps {
    const refuse = async (): Promise<never> => {
      throw new Error('S3 needs no rclone and no ssh-keyscan in the program');
    };
    return {
      // As the program does it (core.ts): restic through the read-only facade.
      restic: new ReadOnlyRestic({ binary: resticBinary, cacheDir: path.join(base, 'cache', 'restic') }),
      rclone: { obscure: refuse, lsjson: refuse },
      scanHostKeys: refuse,
      session,
      rcloneOptions: [],
      cacheDir: path.join(base, 'cache'),
      s3Http: true,
    };
  }

  function request(s3: ServedS3, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      kind: 's3', name: null, endpoint: s3.endpoint, region: '', bucket: s3.bucket, bucketLookup: 'auto', path: FOLDER,
      accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey, secret: PASSWORD, repoId: null, ...over,
    };
  }

  /** A target made by restic in the served bucket, as the app makes one, with one state of a small folder. */
  async function madeTarget(s3: ServedS3): Promise<string> {
    const passwordFile = path.join(base, 'pw');
    fs.writeFileSync(passwordFile, PASSWORD, { mode: 0o600 });
    const env = {
      PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(base, 'cache', 'init'),
      AWS_ACCESS_KEY_ID: s3.accessKeyId, AWS_SECRET_ACCESS_KEY: s3.secretAccessKey, AWS_DEFAULT_REGION: REGION,
    };
    const repo = `--repo=s3:http://${s3.endpoint}/${s3.bucket}/${FOLDER}`;
    const init = await restic(resticBinary, ['init', '--json', repo], env);
    expect(init.code, init.stderr).toBe(0);
    const source = path.join(base, 'Fotos');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'bild.txt'), 'ein kleines Bild');
    const backup = await restic(resticBinary, ['backup', '--json', '--tag=ub-test', repo, source], env);
    expect(backup.code, backup.stderr).toBe(0);
    const config = await restic(resticBinary, ['cat', 'config', '--json', '--no-lock', repo], env);
    expect(config.code, config.stderr).toBe(0);
    return (JSON.parse(config.stdout) as { id: string }).id;
  }

  it('the program opens an S3 target made by restic and lists its states', async () => {
    const s3 = served!;
    const repoId = await madeTarget(s3);
    const own = deps();
    const opened = await openTarget(request(s3, { repoId }), own);
    expect(opened).toMatchObject({ kind: 's3', name: s3.bucket, repoId, localFolder: null, firstHostKeys: null });
    expect(opened.access.location).toBe(`s3:http://${s3.endpoint}/${s3.bucket}/${FOLDER}`);
    // The region from the address (s3Defaults: restic's default), the key only in the environment.
    expect(opened.access.env).toEqual({ AWS_ACCESS_KEY_ID: s3.accessKeyId, AWS_SECRET_ACCESS_KEY: s3.secretAccessKey, AWS_DEFAULT_REGION: REGION });
    const states = await (own.restic as ReadOnlyRestic).listStates(opened.access, []);
    expect(states).toHaveLength(1);
    expect(states[0]!.tags).toContain('ub-test');
    // Nothing of the key in the session folder.
    const files = fs.readdirSync(path.join(session.path, opened.id));
    expect(files).toEqual(['password']);
    for (const name of files) {
      const text = fs.readFileSync(path.join(session.path, opened.id, name), 'utf8');
      expect(text).not.toContain(s3.accessKeyId);
      expect(text).not.toContain(s3.secretAccessKey);
    }
  });

  it('a wrong secret part is refused within 10 s with s3_refused', async () => {
    const s3 = served!;
    await madeTarget(s3);
    const started = Date.now();
    const error = await openTarget(request(s3, { secretAccessKey: `ub-test-${'0'.repeat(32)}` }), deps()).catch((e: unknown) => e);
    const took = Date.now() - started;
    // S10: with the region restic ends at once with „Access Denied.", without a retry; the program does not ask rclone.
    expect(error).toBeInstanceOf(OpenError);
    expect((error as OpenError).code).toBe('s3_refused');
    expect(took).toBeLessThan(10_000);
    // An access key id the server does not know, the same way.
    const unknown = await openTarget(request(s3, { accessKeyId: 'UBTEST00000000000000' }), deps()).catch((e: unknown) => e);
    expect((unknown as OpenError).code).toBe('s3_refused');
    expect((error as Error).message).not.toContain('Access Denied');
    expect(fs.readdirSync(session.path).filter((name) => name !== 'pid')).toEqual([]);
  });

  it('a missing bucket answers as a folder without a target does, and nothing is made at the server', async () => {
    const s3 = served!;
    const before = fs.readdirSync(s3.root).sort();
    const error = await openTarget(request(s3, { bucket: 'ub-test-tippfehler' }), deps()).catch((e: unknown) => e);
    // S10: with the region restic ends with exit 10, as for a folder without a target.
    expect(error).toBeInstanceOf(OpenError);
    expect((error as OpenError).code).toBe('program_not_a_target');
    // No bucket, no folder, nothing new at the server.
    expect(fs.existsSync(path.join(s3.root, 'ub-test-tippfehler'))).toBe(false);
    expect(fs.readdirSync(s3.root).sort()).toEqual(before);
    expect(fs.readdirSync(path.join(s3.root, s3.bucket))).toEqual([]);
    // A folder without a target in a bucket that is there: the same answer, and nothing made either.
    const empty = await openTarget(request(s3, { path: 'leer' }), deps()).catch((e: unknown) => e);
    expect((empty as OpenError).code).toBe('program_not_a_target');
    expect(fs.readdirSync(path.join(s3.root, s3.bucket))).toEqual([]);
  });
});
