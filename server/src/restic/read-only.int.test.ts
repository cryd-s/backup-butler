import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { ResticClient, type DumpCall, type RepoAccess } from './client.ts';
import { ReadOnlyRestic, readOnlyRcloneOptions } from './read-only.ts';
import { testResticBinary } from './test-binary.ts';
import { treePathOf } from './tree-path.ts';

// A whole session through the facade against the real restic 0.20.0 leaves the target as it was, on a path and over
// rclone's `local` (with the program's own options: `rclone` is found on PATH, `serve restic --append-only`).

async function readAll(call: DumpCall): Promise<Buffer> {
  const chunks: Buffer[] = [];
  call.stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  await call.done;
  return Buffer.concat(chunks);
}

/** Every file and folder below `dir` with path, size, SHA-256 and mtimeMs. */
function fingerprint(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const stat = fs.lstatSync(full);
    const key = path.relative(dir, full).replaceAll('\\', '/');
    result[key] = stat.isDirectory()
      ? `dir ${stat.mtimeMs}`
      : `${stat.size} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stat.mtimeMs}`;
  }
  return result;
}

describe('a whole session through ReadOnlyRestic with the real restic', { timeout: 60_000 }, () => {
  let binary: string;
  let rclone: string;
  let tmp: string;
  let savedPath: string | undefined;

  beforeAll(() => {
    binary = testResticBinary();
    rclone = testRcloneBinary();
    // restic starts `rclone` (rclone.program=rclone) from the PATH it inherits: the folder of the test's rclone goes first.
    savedPath = process.env.PATH;
    if (path.isAbsolute(rclone)) process.env.PATH = `${path.dirname(rclone)}${path.delimiter}${process.env.PATH ?? ''}`;
  }, 60_000);

  afterAll(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-readonly-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.each(['local path', 'rclone local'])('leaves the target bit-identical after a whole session (%s)', async (kind) => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    fs.mkdirSync(path.join(docs, 'Verträge'), { recursive: true });
    fs.writeFileSync(path.join(docs, 'Verträge', 'a.pdf'), 'a');
    fs.writeFileSync(path.join(docs, 'b.txt'), 'b');
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    const targetDir = path.join(tmp, 'ziel');
    // The target is made by the app's client, as in life; the session then reads it through the facade only.
    const maker = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache-app') });
    const own: RepoAccess = { location: targetDir, passwordFile };
    const tags = ['kind-folder', 'item-i1', 'name-dokumente'];
    await maker.init(own);
    await maker.backup(own, { paths: [docs], excludes: [], tags, host: 'homeserver' });
    const { snapshotId: id } = await maker.backup(own, { paths: [docs], excludes: [], tags, host: 'homeserver' });

    let repo: RepoAccess = own;
    if (kind === 'rclone local') {
      const config = path.join(tmp, 'rclone.conf');
      fs.writeFileSync(config, '[ziel]\ntype = local\n', { mode: 0o600 });
      repo = {
        location: `rclone:ziel:${targetDir.replaceAll('\\', '/')}`,
        passwordFile,
        env: { RCLONE_CONFIG: config, RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache') },
        options: readOnlyRcloneOptions(),
      };
    }

    const before = fingerprint(targetDir);
    expect(Object.keys(before).length).toBeGreaterThan(5);
    const restic = new ReadOnlyRestic({ binary, cacheDir: path.join(tmp, 'cache') });
    const root = treePathOf(docs);
    const dest = path.join(tmp, 'zurueck');
    fs.mkdirSync(dest);
    expect(await restic.version()).toBe('0.20.0');
    expect(await restic.repositoryId(repo)).toMatch(/^[0-9a-f]{64}$/);
    expect((await restic.listStates(repo, ['kind-folder'])).map((s) => s.id)[0]).toBe(id);
    expect((await restic.listDir(repo, id, root, 100)).entries.map((e) => e.name).sort()).toEqual(['Verträge', 'b.txt']);
    expect((await restic.walkTree(repo, id, root, () => true)).stopped).toBe(false);
    await restic.restore(repo, id, root, [], dest, 'never', { silenceMs: 60_000, verifyMs: () => 60_000 });
    expect((await readAll(restic.dump(repo, id, `${root}/b.txt`, 60_000))).toString('utf8')).toBe('b');
    expect((await readAll(restic.dumpZip(repo, id, root, '/Verträge', 60_000))).length).toBeGreaterThan(0);
    expect(fingerprint(targetDir)).toEqual(before);
    expect(fs.readFileSync(path.join(dest, 'Verträge', 'a.pdf'), 'utf8')).toBe('a');
  }, 60_000);
});
