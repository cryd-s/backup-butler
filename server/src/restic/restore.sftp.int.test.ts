import { spawnSync } from 'node:child_process';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { limitSignal, SSH_KEYSCAN_MS } from '../limits.ts';
import { RcloneClient } from '../rclone/client.ts';
import { REMOTE, renderConfig } from '../rclone/config.ts';
import { scanHostKeys } from '../rclone/keyscan.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { testSftp } from '../rclone/test-sftp.ts';
import { ResticClient, type DumpCall, type RepoAccess } from './client.ts';
import { testResticBinary } from './test-binary.ts';
import { treePathOf } from './tree-path.ts';

// Only in CI (job `test`, with the SFTP server from ci/sftp); skipped where UB_TEST_SFTP_* are not set. The test works
// in a folder of its own on the server and removes it at the end. The files of the target are read with
// RcloneClient (lsjson for the list, cat for the content), never with an rclone started here.

const sftp = testSftp();

async function readAll(call: DumpCall): Promise<Buffer> {
  const chunks: Buffer[] = [];
  call.stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  await call.done;
  return Buffer.concat(chunks);
}

describe.skipIf(sftp === null)('restoring from a target over SFTP', { timeout: 120_000 }, () => {
  const server = sftp!;
  let restic: string;
  let rclone: RcloneClient;
  let tmp: string;
  let config: string;
  let folder: string;

  beforeAll(() => {
    restic = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-sftp-'));
    rclone = new RcloneClient({ binary: testRcloneBinary(), cacheDir: path.join(tmp, 'cache') });
    const knownHosts = path.join(tmp, 'known_hosts');
    fs.writeFileSync(knownHosts, await scanHostKeys('ssh-keyscan', server.host, server.port, limitSignal(SSH_KEYSCAN_MS)), { mode: 0o600 });
    const obscuredPass = await rclone.obscure(server.password);
    config = path.join(tmp, 'rclone.conf');
    fs.writeFileSync(config, renderConfig({
      [REMOTE]: { type: 'sftp', host: server.host, port: server.port, user: server.users[0], knownHostsFile: knownHosts, obscuredPass },
    }), { mode: 0o600 });
    folder = `ub-test-${randomUUID()}`;
  }, 60_000);

  afterEach(() => {
    // As far as it can: a folder left behind disturbs no other test, each has its own.
    spawnSync(testRcloneBinary(), ['purge', `${REMOTE}:${folder}`], {
      env: { PATH: process.env.PATH ?? '', RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(tmp, 'cache') },
      windowsHide: true,
      timeout: 60_000,
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 60_000);

  /**
   * Every file below `remotePath` with the SHA-256 of its content (lsjson carries neither a checksum nor a time).
   * RcloneClient.cat gives the content as text decoded as UTF-8, which loses bytes of the binary files of a target
   * (packs, index, keys): a rewrite in place that changes only bytes the decoding loses would go unseen. The list of
   * files still catches every new or missing file (a lock, a new pack or index), and a rewrite almost always changes
   * the decoded text too.
   */
  async function fingerprint(remotePath: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const entry of (await rclone.lsjson(config, remotePath)) ?? []) {
      const child = `${remotePath}/${entry.name}`;
      if (entry.isDir) {
        result[`${child}/`] = 'dir';
        Object.assign(result, await fingerprint(child));
      } else {
        result[child] = crypto.createHash('sha256').update((await rclone.cat(config, child)) ?? '').digest('hex');
      }
    }
    return result;
  }

  it('leaves a target bit-identical after snapshots, ls, restore and dump', async () => {
    const client = new ResticClient({ binary: restic, cacheDir: path.join(tmp, 'restic-cache') });
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    const repo: RepoAccess = {
      location: `rclone:${REMOTE}:${folder}/ziel`,
      passwordFile,
      env: { RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(tmp, 'cache') },
      options: [`rclone.program=${rclone.programPath()}`, 'rclone.args=serve restic --stdio --b2-hard-delete', 'rclone.connections=4'],
    };
    const docs = path.join(tmp, 'Dokumente');
    fs.mkdirSync(path.join(docs, 'Verträge'), { recursive: true });
    fs.writeFileSync(path.join(docs, 'Verträge', 'a.pdf'), 'a');
    fs.writeFileSync(path.join(docs, 'b.txt'), 'b');
    await client.init(repo);
    const request = { paths: [docs], excludes: [], tags: ['kind-folder', 'item-i1', 'name-dokumente'], host: 'homeserver' };
    await client.backup(repo, request);
    const { snapshotId: id } = await client.backup(repo, request);
    const root = treePathOf(docs);

    const before = await fingerprint(`${folder}/ziel`);
    expect(Object.keys(before).length).toBeGreaterThan(5);
    const dest = path.join(tmp, 'zurueck');
    fs.mkdirSync(dest);
    expect((await client.listStates(repo, ['kind-folder'])).map((s) => s.id)[0]).toBe(id);
    expect((await client.listDir(repo, id, root, 100)).entries.map((e) => e.name).sort()).toEqual(['Verträge', 'b.txt']);
    await client.walkTree(repo, id, root, () => true);
    await client.restorePreview(repo, id, root, [], dest, () => {});
    await client.restore(repo, id, root, [], dest, 'never', { silenceMs: 60_000, verifyMs: () => 60_000 });
    expect((await readAll(client.dump(repo, id, `${root}/b.txt`, 60_000))).toString('utf8')).toBe('b');
    expect((await readAll(client.dumpZip(repo, id, root, '/Verträge', 60_000))).length).toBeGreaterThan(0);
    expect(await fingerprint(`${folder}/ziel`)).toEqual(before);
    expect(fs.readFileSync(path.join(dest, 'Verträge', 'a.pdf'), 'utf8')).toBe('a');
  });
});
