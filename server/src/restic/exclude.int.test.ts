import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ResticClient, type RepoAccess } from './client.ts';
import { testResticBinary } from './test-binary.ts';
import { treePathOf } from './tree-path.ts';

// Excludes of a restore against the real restic 0.20.0: a folder with everything below it, brackets masked.

/** Every file below `dir` (relative, with /) with its content. */
function contents(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    // Only the separator of this system becomes a slash: on Linux a backslash is part of a name.
    result[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
  }
  return result;
}

describe('restoring with excludes and the real restic', { timeout: 60_000 }, () => {
  let binary: string;
  let tmp: string;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-exclude-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('excludes a folder with everything below it and masks brackets', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    const files: Record<string, string> = {
      'Unter/a.txt': 'a', 'Unter/tief/c.txt': 'c', 'Bild [1]/b.txt': 'b', 'Bild 1.txt': 'ohne klammer', 'x.txt': 'x',
    };
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(docs, name)), { recursive: true });
      fs.writeFileSync(path.join(docs, name), content);
    }
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    const client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    const repo: RepoAccess = { location: path.join(tmp, 'ziel'), passwordFile };
    await client.init(repo);
    const { snapshotId } = await client.backup(repo, { paths: [docs], excludes: [], tags: ['kind-folder', 'item-i1'], host: 'homeserver' });
    const dest = path.join(tmp, 'zurueck');
    fs.mkdirSync(dest);
    const outcome = await client.restore(repo, snapshotId, treePathOf(docs), [], dest, 'never', {
      silenceMs: 60_000, verifyMs: () => 60_000, excludes: ['/Unter', '/Bild [1]'],
    });
    expect(contents(dest)).toEqual({ 'Bild 1.txt': 'ohne klammer', 'x.txt': 'x' });
    expect(outcome.failed).toEqual([]);
  }, 60_000);
});

// * ? and a backslash are no characters of a name on Windows; only Linux can hold such files.
describe.skipIf(process.platform === 'win32')(
  'excluding names with * ? a backslash or a control character (Linux only: Windows has no such names)',
  { timeout: 60_000 },
  () => {
    let binary: string;
    let tmp: string;

    beforeAll(() => {
      binary = testResticBinary();
    }, 60_000);

    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-exclude-'));
    });

    afterEach(() => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    // Unmasked, a*b and a?b would also match aXb, and a\b would escape the b and match ab: each case fails without its mask.
    it.each(['a*b', 'a?b', 'a\\b'])('leaves out exactly the entry %j and nothing else', async (name) => {
      const docs = path.join(tmp, 'src', 'Dokumente');
      const files: Record<string, string> = { 'a*b': '1', 'a?b': '2', 'a\\b': '3', aXb: '4', ab: '5', 'x.txt': '6' };
      fs.mkdirSync(docs, { recursive: true });
      for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(docs, file), content);
      const passwordFile = path.join(tmp, 'passwort');
      fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
      const client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
      const repo: RepoAccess = { location: path.join(tmp, 'ziel'), passwordFile };
      await client.init(repo);
      const { snapshotId } = await client.backup(repo, { paths: [docs], excludes: [], tags: ['kind-folder', 'item-i1'], host: 'homeserver' });
      const dest = path.join(tmp, 'zurueck');
      fs.mkdirSync(dest);
      const outcome = await client.restore(repo, snapshotId, treePathOf(docs), [], dest, 'never', {
        silenceMs: 60_000, verifyMs: () => 60_000, excludes: [`/${name}`],
      });
      const expected = { ...files };
      delete expected[name];
      expect(contents(dest)).toEqual(expected);
      expect(outcome.failed).toEqual([]);
    }, 60_000);

    // The folder icon of macOS: a control character in a name, which only an exclude names (the program on Windows).
    it('leaves out exactly an entry whose name holds a control character', async () => {
      const docs = path.join(tmp, 'src', 'Dokumente');
      const files: Record<string, string> = { 'Icon\r': 'icon', Icon: 'ohne', 'x.txt': 'x' };
      fs.mkdirSync(docs, { recursive: true });
      for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(docs, file), content);
      const passwordFile = path.join(tmp, 'passwort');
      fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
      const client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
      const repo: RepoAccess = { location: path.join(tmp, 'ziel'), passwordFile };
      await client.init(repo);
      const { snapshotId } = await client.backup(repo, { paths: [docs], excludes: [], tags: ['kind-folder', 'item-i1'], host: 'homeserver' });
      const dest = path.join(tmp, 'zurueck');
      fs.mkdirSync(dest);
      const outcome = await client.restore(repo, snapshotId, treePathOf(docs), [], dest, 'never', {
        silenceMs: 60_000, verifyMs: () => 60_000, excludes: ['/Icon\r'],
      });
      expect(contents(dest)).toEqual({ Icon: 'ohne', 'x.txt': 'x' });
      expect(outcome).toMatchObject({ restored: 2, failed: [], failedCount: 0 });
    }, 60_000);
  },
);
