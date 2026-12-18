import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RcloneClient, RcloneError } from '../rclone/client.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { openDatabase } from '../store/db.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { TargetService } from './service.ts';

// Two targets in one call with real restic 0.20.0 and rclone 1.76.0 (K9): targets of kind sftp put straight into the
// store, whose rclone.conf holds [ziel] as an alias of a folder under the temp folder, so that rclone reaches them
// without a server.

const BACKUP_PASSWORD = 'ub-test-kopie-geheim';
const TAGS = ['kind-docker', 'item-x'];

describe('two targets in one call', { timeout: 30_000 }, () => {
  let restic: string;
  let rclone: string;
  let tmp: string;
  let configDir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let targetSecrets: TargetSecrets;
  let client: ResticClient;
  let service: TargetService;
  let docs: string;

  /** Folders under secrets/tmp: what a call left there. */
  const leftInTmp = (): string[] => {
    const dir = path.join(configDir, 'secrets', 'tmp');
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  };

  /**
   * A target of kind sftp whose [ziel] is an alias of the folder `cloud` under the temp folder, its repository at
   * `<cloud>/repo`, made with `init` as given (a plain init when left out).
   */
  async function aliasTarget(name: string, cloud: string, init?: (target: Target) => Promise<string>): Promise<Target> {
    const id = randomUUID();
    const remote = path.join(tmp, cloud).replaceAll('\\', '/');
    fs.mkdirSync(remote, { recursive: true });
    targetSecrets.write(id, 'rclone.conf', `[ziel]\ntype = alias\nremote = ${remote}\n`);
    const draft: Target = {
      id, name, kind: 'sftp', location: '', repoId: '', chunkerFrom: null, uploadLimitMbit: null,
      settings: { host: '192.168.1.20', port: 22, user: 'backup', path: 'repo', auth: 'key' },
    } as unknown as Target;
    const repoId = init === undefined ? await client.init(service.access(draft)) : await init(draft);
    return targets.add({
      id, name, kind: 'sftp', repoId, settings: { host: '192.168.1.20', port: 22, user: 'backup', path: 'repo', auth: 'key' },
    });
  }

  /** A target on a path in `folder` under the temp folder, made with a plain init. */
  async function pathTarget(name: string, folder: string): Promise<Target> {
    const location = path.join(tmp, folder);
    const repoId = await client.init({ location, passwordFile: new SecretStore(configDir).backupPasswordFile() });
    return targets.add({ name, kind: 'local', location, repoId });
  }

  /** A backup of a few small files into `target`, tagged as a container would be; its full id. */
  async function backUp(target: Target): Promise<string> {
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, 'a.txt'), 'erste Datei');
    fs.writeFileSync(path.join(docs, 'b.bin'), Buffer.alloc(200_000, 7));
    const out = await client.backup(service.access(target), { paths: [docs], excludes: [], tags: TAGS, host: 'homeserver' });
    expect(out.snapshotId).toMatch(/^[0-9a-f]{64}$/);
    return out.snapshotId;
  }

  /** What the call of withTwoTargets was given must hold no secret. */
  function expectNoSecret(...accesses: RepoAccess[]): void {
    for (const access of accesses) expect(JSON.stringify(access)).not.toContain(BACKUP_PASSWORD);
  }

  beforeAll(() => {
    restic = testResticBinary();
    rclone = testRcloneBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-two-targets-'));
    const dataRoot = path.join(tmp, 'mnt');
    configDir = path.join(dataRoot, 'user', 'appdata', 'app');
    fs.mkdirSync(configDir, { recursive: true });
    db = openDatabase(configDir);
    targets = new TargetStore(db);
    const secrets = new SecretStore(configDir);
    secrets.emergencyKey();
    secrets.setBackupPassword(BACKUP_PASSWORD);
    targetSecrets = new TargetSecrets(configDir);
    client = new ResticClient({ binary: restic, cacheDir: path.join(tmp, 'cache') });
    docs = path.join(tmp, 'src', 'appdata');
    service = new TargetService({
      targets, secrets, restic: client, dataRoot, configDir,
      rclone: new RcloneClient({ binary: rclone, cacheDir: path.join(configDir, 'cache', 'rclone') }),
      targetSecrets,
      scanHostKeys: async () => {
        throw new RcloneError('ssh-keyscan', 'not_installed', null, '');
      },
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('K9: init with the chunker of a source over rclone through withTwoTargets gives the same polynomial', async () => {
    const source = await aliasTarget('Quelle', 'wolke-q');
    let merged: string | null = null;
    const dest = await aliasTarget('Ziel', 'wolke-t', (draft) =>
      service.withTwoTargets(source, draft, (d, s) => {
        merged = fs.readFileSync(d.env!.RCLONE_CONFIG!, 'utf8');
        expect(s.location).toBe('rclone:quelle:repo');
        expect(d.location).toBe('rclone:ziel:repo');
        expectNoSecret(d, s);
        return client.init(d, undefined, { chunkerFrom: s });
      }));
    expect(merged).toMatch(/^\[quelle\][\s\S]*\[ziel\]/);
    // Each lies in its own folder: [quelle] reached the source, [ziel] the new target.
    expect(fs.readdirSync(path.join(tmp, 'wolke-t', 'repo'))).toContain('config');
    const ofSource = await client.repositoryConfig(service.access(source));
    const ofDest = await client.repositoryConfig(service.access(dest));
    expect(ofDest.id).toBe(dest.repoId);
    expect(ofDest.id).not.toBe(ofSource.id);
    expect(ofSource.chunkerPolynomial).toMatch(/^[0-9a-f]+$/);
    expect(ofDest.chunkerPolynomial).toBe(ofSource.chunkerPolynomial);
    expect(leftInTmp()).toEqual([]);
  });

  it('K9: a state of the source is copied through withTwoTargets, both over rclone', async () => {
    const source = await aliasTarget('Quelle', 'wolke-q');
    const dest = await aliasTarget('Ziel', 'wolke-t');
    const id = await backUp(source);

    let during: string[] = [];
    const outcome = await service.withTwoTargets(source, dest, (d, s) => {
      during = leftInTmp();
      expectNoSecret(d, s);
      return client.copy({ ...d, limitUploadKib: 500 }, s, [id]);
    });
    expect(during).toHaveLength(1);
    expect(outcome.saved).toEqual([{ id8: expect.stringMatching(/^[0-9a-f]{8}$/), sourceId8: id.slice(0, 8) }]);
    const states = await client.listStates(service.access(dest), TAGS);
    expect(states).toHaveLength(1);
    expect(states[0]!.original).toBe(id);
    expect(states[0]!.id.startsWith(outcome.saved[0]!.id8)).toBe(true);
    expect(leftInTmp()).toEqual([]);
  });

  it('a source on a path and a destination over rclone: copied without a merged file', async () => {
    const source = await pathTarget('Lokale Platte', 'platte');
    const dest = await aliasTarget('Ziel', 'wolke-t');
    const id = await backUp(source);

    let during: string[] | null = null;
    await service.withTwoTargets(source, dest, (d, s) => {
      during = leftInTmp();
      expect(s.location).toBe(source.location);
      expect(d.env!.RCLONE_CONFIG).toBe(targetSecrets.file(dest.id, 'rclone.conf'));
      return client.copy(d, s, [id]);
    });
    expect(during).toEqual([]);
    const states = await client.listStates(service.access(dest), TAGS);
    expect(states.map((s) => s.original)).toEqual([id]);
    expect(leftInTmp()).toEqual([]);
  });

  it('the check of a target stores its polynomial', async () => {
    const remote = await aliasTarget('Ziel', 'wolke-t');
    const local = await pathTarget('Lokale Platte', 'platte');
    for (const target of [remote, local]) {
      expect(targets.chunkerPolynomial(target.id)).toBeNull();
      expect(await service.check(target.id)).toMatchObject({ reachable: true });
      const { chunkerPolynomial } = await client.repositoryConfig(service.access(target));
      expect(chunkerPolynomial).toMatch(/^[0-9a-f]+$/);
      expect(targets.chunkerPolynomial(target.id)).toBe(chunkerPolynomial);
    }
  });
});
