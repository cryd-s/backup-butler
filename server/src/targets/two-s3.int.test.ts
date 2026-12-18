import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RcloneClient } from '../rclone/client.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { serveS3ForTest, type ServedS3 } from '../rclone/test-serve-s3.ts';
import { ResticClient, type SnapshotInfo } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { openDatabase } from '../store/db.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { TargetService } from './service.ts';

// Two S3 targets with different keys in one call (SD3), with the real restic 0.20.0 and rclone 1.76.0 against two
// `rclone serve s3` on 127.0.0.1: restic reads the source over rclone's s3 with its key in [quelle] of a file of the call,
// the destination over AWS_* with its own key. Both made by the real TargetService, as the form makes them.

const TAGS = ['kind-docker', 'item-x'];

describe('two S3 targets with different keys', { timeout: 120_000 }, () => {
  let resticBinary: string;
  let rcloneBinary: string;
  let tmp: string;
  let configDir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let client: ResticClient;
  let service: TargetService;
  let serverA: ServedS3;
  let serverB: ServedS3;
  let a: Target;
  let b: Target;
  let lines: string[];

  const leftInTmp = (): string[] => {
    const dir = path.join(configDir, 'secrets', 'tmp');
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  };
  const keysOf = (served: ServedS3): string[] => [served.accessKeyId, served.secretAccessKey];
  const statesIn = (target: Target): Promise<SnapshotInfo[]> => client.snapshots(service.access(target), TAGS);

  async function addS3(name: string, served: ServedS3): Promise<Target> {
    return service.addKind('s3', {
      kind: 's3', name, provider: 'other', endpoint: served.endpoint, bucket: served.bucket,
      accessKeyId: served.accessKeyId, secretAccessKey: served.secretAccessKey, path: 'unraid-backup',
    });
  }

  /** A backup of a few small files into `target`, tagged as a container would be; its full id. */
  async function backUp(target: Target): Promise<string> {
    const docs = path.join(tmp, 'daten');
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, 'a.txt'), 'erste Datei');
    fs.writeFileSync(path.join(docs, 'b.bin'), Buffer.alloc(200_000, 7));
    return (await client.backup(service.access(target), { paths: [docs], excludes: [], tags: TAGS, host: 'homeserver' })).snapshotId;
  }

  function copy(id: string): ReturnType<ResticClient['copy']> {
    return service.withTwoTargets(a, b, (dest, source) => client.copy(dest, source, [id]));
  }

  beforeAll(() => {
    resticBinary = testResticBinary();
    rcloneBinary = testRcloneBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-two-s3-'));
    configDir = path.join(tmp, 'config');
    fs.mkdirSync(path.join(tmp, 'mnt'), { recursive: true });
    db = openDatabase(configDir);
    targets = new TargetStore(db);
    const secrets = new SecretStore(configDir);
    secrets.emergencyKey();
    secrets.setBackupPassword('ub-test-backup-passwort');
    client = new ResticClient({ binary: resticBinary, cacheDir: path.join(tmp, 'restic-cache') });
    lines = [];
    service = new TargetService({
      targets, secrets, restic: client, dataRoot: path.join(tmp, 'mnt'), configDir,
      rclone: new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(configDir, 'cache', 'rclone') }),
      targetSecrets: new TargetSecrets(configDir), scanHostKeys: async () => '', log: (line) => lines.push(line), s3Http: true,
    });
    serverA = await serveS3ForTest(path.join(tmp, 'server-a'), rcloneBinary, { buckets: ['ub-test-a'] });
    serverB = await serveS3ForTest(path.join(tmp, 'server-b'), rcloneBinary, { buckets: ['ub-test-b'] });
    a = await addS3('S3 A', serverA);
    b = await addS3('S3 B', serverB);
  }, 120_000);

  afterEach(async () => {
    await serverA.close();
    await serverB.close();
    for (const key of [...keysOf(serverA), ...keysOf(serverB)]) expect(lines.join('\n')).not.toContain(key);
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 30_000);

  it('a second S3 target with another key takes the chunker of the first', async () => {
    expect(serverA.secretAccessKey).not.toBe(serverB.secretAccessKey);
    expect(a.chunkerFrom).toBeNull();
    expect(b.chunkerFrom).toBe(a.id);
    const ofA = await client.repositoryConfig(service.access(a));
    const ofB = await client.repositoryConfig(service.access(b));
    expect(ofA.id).toBe(a.repoId);
    expect(ofB.id).toBe(b.repoId);
    expect(ofA.chunkerPolynomial).toMatch(/^[0-9a-f]+$/);
    expect(ofB.chunkerPolynomial).toBe(ofA.chunkerPolynomial);
    // The source was only read: rclone made no bucket at either server, and nothing is left of the call.
    expect(fs.readdirSync(serverA.root)).toEqual(['ub-test-a']);
    expect(fs.readdirSync(serverB.root)).toEqual(['ub-test-b']);
    expect(leftInTmp()).toEqual([]);
  });

  it('a copy from one S3 target into another saves a state with original', async () => {
    const id = await backUp(a);
    const outcome = await copy(id);
    expect(outcome.saved).toEqual([{ id8: expect.stringMatching(/^[0-9a-f]{8}$/), sourceId8: id.slice(0, 8) }]);
    const [inA] = await statesIn(a);
    const inB = await statesIn(b);
    expect(inB).toHaveLength(1);
    expect(inB[0]!.original).toBe(id);
    expect(inB[0]!.tags).toEqual(inA!.tags);
    expect(inB[0]!.paths).toEqual(inA!.paths);
    expect(leftInTmp()).toEqual([]);
  });

  it('a second copy of the same state saves nothing', async () => {
    const id = await backUp(a);
    expect((await copy(id)).saved).toHaveLength(1);
    expect((await copy(id)).saved).toEqual([]);
    expect(await statesIn(b)).toHaveLength(1);
    expect(leftInTmp()).toEqual([]);
  });

  it('a source server that is gone ends the copy within 90 s', async () => {
    const id = await backUp(a);
    await serverA.close();
    const started = performance.now();
    const error = await copy(id).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ResticError' });
    expect(performance.now() - started).toBeLessThan(90_000);
    expect(await statesIn(b)).toEqual([]);
    expect(leftInTmp()).toEqual([]);
  });
});
