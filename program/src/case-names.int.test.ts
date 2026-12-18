import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RepoAccess } from '../../server/src/restic/client.ts';
import { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { runResticForTest, testResticBinary } from '../../server/src/restic/test-binary.ts';
import { treePathOf } from '../../server/src/restic/tree-path.ts';
import { foldedKey, narrowForPc } from './case-names.ts';

// Against the real restic 0.20.0 on Windows (P-b2, P-b4): after narrowForPc no restored file has another file's
// content, and nothing lies outside the new folder.

let binary: string;
let tmp: string;

beforeAll(() => {
  binary = testResticBinary();
}, 60_000);

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-case-names-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A new target with its password; restic gets exactly this environment. */
function makeTarget(): { repo: RepoAccess; env: Record<string, string> } {
  const passwordFile = path.join(tmp, 'passwort');
  fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
  const location = path.join(tmp, 'ziel');
  const env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(tmp, 'cache') };
  const init = runResticForTest(binary, ['init', '--json', `--repo=${location}`], env);
  expect(init.status, init.stderr).toBe(0);
  return { repo: { location, passwordFile }, env };
}

/** The id of the state a `backup --json` made, from its summary. */
function stateIdOf(stdout: string): string {
  const summary = stdout.trim().split('\n').map((line) => JSON.parse(line) as { message_type?: string; snapshot_id?: string })
    .find((message) => message.message_type === 'summary');
  expect(summary?.snapshot_id).toMatch(/^[0-9a-f]{64}$/);
  return summary!.snapshot_id!;
}

/** The new folder of the restore, alone in a folder of its own: what lies beside it afterwards came from restic. */
function newFolder(): { parent: string; folder: string } {
  const parent = path.join(tmp, 'zurueck');
  fs.mkdirSync(parent);
  const folder = path.join(parent, 'Bilder (Stand 2026-12-01 10-00)');
  fs.mkdirSync(folder);
  return { parent, folder };
}

const RESTORE_OPTS = { silenceMs: 60_000, verifyMs: () => 60_000 };

describe.skipIf(process.platform !== 'win32')(
  'Groß- und Kleinschreibung mit echtem restic nur unter Windows; macOS zeigt es der Rauchtest (F37)',
  () => {
    it('restores only one of two names that differ in case and says so', async (ctx) => {
      const source = path.join(tmp, 'Bilder');
      fs.mkdirSync(source);
      // Without admin rights (P-b2): the folder takes Foto.jpg and foto.jpg as two files.
      const fsutil = spawnSync('fsutil', ['file', 'setCaseSensitiveInfo', source, 'enable'], { encoding: 'utf8', windowsHide: true });
      if (fsutil.status !== 0) {
        ctx.skip(`fsutil setCaseSensitiveInfo gelang nicht (Ausgang ${fsutil.status}): ${fsutil.stdout}${fsutil.stderr}`);
      }
      fs.writeFileSync(path.join(source, 'Foto.jpg'), 'gross\n');
      fs.writeFileSync(path.join(source, 'foto.jpg'), 'klein\n');
      fs.writeFileSync(path.join(source, 'x.txt'), 'x\n');
      expect(fs.readdirSync(source).sort()).toEqual(['Foto.jpg', 'foto.jpg', 'x.txt']);

      const { repo, env } = makeTarget();
      const backup = runResticForTest(binary, ['backup', '--json', `--repo=${repo.location}`, source], env);
      expect(backup.status, backup.stderr).toBe(0);
      const id = stateIdOf(backup.stdout);
      const restic = new ReadOnlyRestic({ binary, cacheDir: path.join(tmp, 'cache-programm') });
      const root = treePathOf(source);
      // The state holds both.
      expect((await restic.listDir(repo, id, root, 100)).entries.map((entry) => entry.name)).toEqual(['Foto.jpg', 'foto.jpg', 'x.txt']);

      const answer = await narrowForPc(restic, repo, id, root, 'win32')([], new AbortController().signal);
      expect(answer).toEqual({ paths: [], excludes: ['/foto.jpg'], skipped: [{ path: '/foto.jpg', why: 'case' }] });

      const { parent, folder } = newFolder();
      const outcome = await restic.restore(repo, id, root, [], folder, 'never', { ...RESTORE_OPTS, excludes: answer.excludes });
      expect(outcome).toMatchObject({ restored: 2, failed: [], failedCount: 0 });
      expect(fs.readdirSync(folder).sort()).toEqual(['Foto.jpg', 'x.txt']);
      expect(fs.readFileSync(path.join(folder, 'Foto.jpg'), 'utf8')).toBe('gross\n');
      expect(fs.readFileSync(path.join(folder, 'x.txt'), 'utf8')).toBe('x\n');
      expect(fs.readdirSync(parent)).toEqual([path.basename(folder)]);
    }, 60_000);

    it('restores a chosen folder with twins through the paths it is expanded to', async (ctx) => {
      const source = path.join(tmp, 'Quelle');
      const pictures = path.join(source, 'Bilder');
      fs.mkdirSync(pictures, { recursive: true });
      const fsutil = spawnSync('fsutil', ['file', 'setCaseSensitiveInfo', pictures, 'enable'], { encoding: 'utf8', windowsHide: true });
      if (fsutil.status !== 0) {
        ctx.skip(`fsutil setCaseSensitiveInfo gelang nicht (Ausgang ${fsutil.status}): ${fsutil.stdout}${fsutil.stderr}`);
      }
      fs.writeFileSync(path.join(pictures, 'Foto.jpg'), 'gross\n');
      fs.writeFileSync(path.join(pictures, 'foto.jpg'), 'klein\n');
      fs.writeFileSync(path.join(pictures, 'x.txt'), 'x\n');
      fs.writeFileSync(path.join(source, 'nicht-gewaehlt.txt'), 'n\n');
      expect(fs.readdirSync(pictures).sort()).toEqual(['Foto.jpg', 'foto.jpg', 'x.txt']);

      const { repo, env } = makeTarget();
      const backup = runResticForTest(binary, ['backup', '--json', `--repo=${repo.location}`, source], env);
      expect(backup.status, backup.stderr).toBe(0);
      const id = stateIdOf(backup.stdout);
      const restic = new ReadOnlyRestic({ binary, cacheDir: path.join(tmp, 'cache-programm') });
      const root = treePathOf(source);

      const answer = await narrowForPc(restic, repo, id, root, 'win32')(['/Bilder'], new AbortController().signal);
      expect(answer).toEqual({
        paths: ['/Bilder/Foto.jpg', '/Bilder/x.txt'], excludes: [], skipped: [{ path: '/Bilder/foto.jpg', why: 'case' }],
      });

      const { parent, folder } = newFolder();
      const outcome = await restic.restore(repo, id, root, answer.paths as string[], folder, 'never', RESTORE_OPTS);
      expect(outcome).toMatchObject({ restored: 2, failed: [], failedCount: 0 });
      expect(fs.readdirSync(folder)).toEqual(['Bilder']);
      expect(fs.readdirSync(path.join(folder, 'Bilder')).sort()).toEqual(['Foto.jpg', 'x.txt']);
      expect(fs.readFileSync(path.join(folder, 'Bilder', 'Foto.jpg'), 'utf8')).toBe('gross\n');
      expect(fs.readFileSync(path.join(folder, 'Bilder', 'x.txt'), 'utf8')).toBe('x\n');
      expect(fs.readdirSync(parent)).toEqual([path.basename(folder)]);
    }, 60_000);
  },
);

/**
 * A state that holds one file named `name` (a name Windows refuses comes only from another system; restic takes it from
 * stdin, P-b4). Such a state holds nothing else: what lies beside such a name is shown by the Linux test of excludes.
 */
async function stdinState(name: string): Promise<{ repo: RepoAccess; id: string; restic: ReadOnlyRestic }> {
  const { repo, env } = makeTarget();
  const backup = runResticForTest(binary, [
    'backup', '--json', `--repo=${repo.location}`, '--stdin-from-command', `--stdin-filename=${name}`, '--',
    process.execPath, '-e', "process.stdout.write('inhalt\\n')",
  ], env);
  expect(backup.status, backup.stderr).toBe(0);
  const id = stateIdOf(backup.stdout);
  const restic = new ReadOnlyRestic({ binary, cacheDir: path.join(tmp, 'cache-programm') });
  expect((await restic.listDir(repo, id, '/', 100)).entries.map((entry) => entry.name)).toEqual([name]);
  return { repo, id, restic };
}

describe.skipIf(process.platform !== 'win32')('Namen, die Windows nicht nimmt, mit echtem restic nur unter Windows', () => {
  it.each([
    // Without the leave-out restic writes an empty file "Bericht" and the content into a hidden stream of NTFS (P-b4).
    ['Bericht: 2026?.txt'],
    // The folder icon of macOS: without the leave-out restic writes nothing for it and ends with exit code 1.
    ['Icon\r'],
  ])('writes nothing for the name %j Windows does not allow, and the restore ends without an error', async (name) => {
    const { repo, id, restic } = await stdinState(name);
    const answer = await narrowForPc(restic, repo, id, '/', 'win32')([], new AbortController().signal);
    expect(answer).toEqual({ paths: [], excludes: [`/${name}`], skipped: [{ path: `/${name}`, why: 'name', type: 'file' }] });

    const { parent, folder } = newFolder();
    // restic ends with exit code 0 (a failed path or another exit code would be in the outcome or thrown).
    const outcome = await restic.restore(repo, id, '/', [], folder, 'never', { ...RESTORE_OPTS, excludes: answer.excludes });
    expect(outcome).toMatchObject({ restored: 0, failed: [], failedCount: 0 });
    expect(fs.readdirSync(folder)).toEqual([]);
    expect(fs.readdirSync(parent)).toEqual([path.basename(folder)]);
  }, 60_000);
});

describe.skipIf(process.platform !== 'win32')('Schreibweisen, die NTFS gleich nimmt, nur unter Windows', () => {
  // The dangerous direction: NTFS takes two names as one, but foldedKey keeps them apart. Where foldedKey is stricter
  // than NTFS, a name is only left out that could have come back. What NTFS answered on the development PC (01.12.2026):
  it.each([
    ['\u1fb3', '\u1fbc'], // NTFS: one name; foldedKey: one (by toLowerCase, Fix-Runde 1)
    ['\u00e4', '\u00c4'], // NTFS: one name; foldedKey: one
    ['Foto', 'FOTO'], // NTFS: one name; foldedKey: one
    ['stra\u00dfe', 'STRASSE'], // NTFS: two names; foldedKey: two
    ['\u0131', 'I'], // NTFS: two names; foldedKey: one (stricter than NTFS: the later is left out)
  ])('folds %j and %j at least as NTFS does', (first, second) => {
    const dir = path.join(tmp, 'paar');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, first), '1');
    let ntfsSame = false;
    try {
      fs.writeFileSync(path.join(dir, second), '2', { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      ntfsSame = true;
    }
    if (ntfsSame) expect(foldedKey(first, 'win32')).toBe(foldedKey(second, 'win32'));
  });
});
