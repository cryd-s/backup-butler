import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RcloneClient } from '../rclone/client.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { ResticClient, type RepoAccess } from './client.ts';
import { damagePack, makeTestRepo, packGroup, packsOf } from './damage.test-helper.ts';
import { leaveExclusiveLock, runResticForTest, testResticBinary } from './test-binary.ts';

// Stage 7, task 3: `check` in parts against the real restic, in folders below the temp folder; the test damages the
// target itself. U3 (the summary of a finding), U4 (the groups of --read-data-subset stay), U5 (where the fresh cache
// of the first part goes), U6 (--limit-download over rclone).

/** `kib` KiB of random bytes as text (base64: restic compresses it to about `kib` KiB and stores it once). */
function random(kib: number): string {
  return crypto.randomBytes(kib * 1024).toString('base64');
}

/** Every file below `dir` with its size, relative to `dir`, sorted; [] for a folder that is not there. */
function listing(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (sub: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
      const rel = path.join(sub, entry.name);
      if (entry.isDirectory()) walk(rel);
      else out.push(`${rel} ${fs.statSync(path.join(dir, rel)).size}`);
    }
  };
  walk('');
  return out.sort();
}

/** The names fs.watch reports in `dir` while `action` runs, and a late event after it. */
async function namesSeenIn(dir: string, action: () => Promise<unknown>): Promise<string[]> {
  const names = new Set<string>();
  const watcher = fs.watch(dir, (_type, name) => {
    if (name !== null) names.add(String(name).split(/[\\/]/)[0]!);
  });
  try {
    await action();
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally {
    watcher.close();
  }
  return [...names];
}

describe('check in parts (stage 7, U3 to U6)', { timeout: 120_000 }, () => {
  let binary: string;
  let tmp: string;
  let repoDir: string;
  let cacheDir: string;
  let checkDir: string;
  let repo: RepoAccess;
  let backUp: (files: Record<string, string>) => Promise<string>;
  let client: ResticClient;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-check-'));
    ({ access: repo, backUp } = await makeTestRepo(tmp));
    repoDir = repo.location;
    cacheDir = path.join(tmp, 'cache');
    // As the app's <configDir>/cache/check: a folder of its own, beside restic's cache.
    checkDir = path.join(tmp, 'check');
    fs.mkdirSync(checkDir);
    client = new ResticClient({ binary, cacheDir });
  }, 60_000);

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('a healthy repository checks ok, subset 1 and 100', async () => {
    await backUp({ 'a.txt': random(8), 'b.txt': 'b' });
    expect(await client.check(repo, { subset: 1, withCache: false, tmpDir: checkDir })).toEqual({ ok: true });
    expect(await client.check(repo, { subset: 100, withCache: true, tmpDir: checkDir })).toEqual({ ok: true });
  });

  it('a pack changed by one byte ends with a summary with num_errors above 0 (U3)', async () => {
    await backUp({ 'gross.txt': random(48), 'klein.txt': 'x' });
    const broken = damagePack(repoDir);
    const group = packGroup(broken);

    const result = await client.check(repo, { subset: group, withCache: false, tmpDir: checkDir });
    expect(result).toEqual({ ok: false, summary: { numErrors: expect.any(Number), brokenPacks: [broken], suggestRepairIndex: false, suggestPrune: false } });
    expect(result.ok === false && result.summary.numErrors).toBeGreaterThan(0);

    // What restic itself prints: the summary on stdout, the error lines on stderr, exit code 1.
    const env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: repo.passwordFile, RESTIC_CACHE_DIR: checkDir };
    const raw = runResticForTest(binary, ['check', '--json', `--repo=${repoDir}`, `--read-data-subset=${group}/100`], env);
    expect(raw.status).toBe(1);
    const stdout = raw.stdout.trim().split('\n');
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toEqual({
      message_type: 'summary', num_errors: expect.any(Number), broken_packs: [broken], suggest_repair_index: false, suggest_prune: false,
    });
    const stderr = raw.stderr.trim().split('\n').map((line) => JSON.parse(line) as { message_type: string; code?: number });
    expect(stderr.filter((m) => m.message_type === 'error').length).toBeGreaterThan(0);
    expect(stderr.at(-1)).toMatchObject({ message_type: 'exit_error', code: 1 });
  });

  it('a missing repository, a wrong password and a lock are no finding, though restic prints num_errors 1 (review A2, Important 1)', async () => {
    await backUp({ 'a.txt': random(8) });
    const missing: RepoAccess = { ...repo, location: path.join(tmp, 'fehlt') };
    const wrongFile = path.join(tmp, 'falsch.txt');
    fs.writeFileSync(wrongFile, 'falsches-test-passwort', { mode: 0o600 });
    const wrong: RepoAccess = { ...repo, passwordFile: wrongFile };

    for (const [access, code, kind] of [[missing, 10, 'repo_missing'], [wrong, 12, 'wrong_password']] as const) {
      // What restic itself prints: a summary that counts the failure as one error, and its own exit code.
      const env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: access.passwordFile, RESTIC_CACHE_DIR: checkDir };
      const raw = runResticForTest(binary, ['check', '--json', `--repo=${access.location}`, '--read-data-subset=1/100'], env);
      expect(raw.status, kind).toBe(code);
      expect(JSON.parse(raw.stdout.trim().split('\n').at(-1)!), kind).toMatchObject({ message_type: 'summary', num_errors: 1 });

      const error = await client.check(access, { subset: 1, withCache: false, tmpDir: checkDir }).catch((e: unknown) => e);
      expect(error, kind).toMatchObject({ name: 'ResticError', command: 'check', kind, exitCode: code });
    }

    // A lock of another restic (the old server in the two-server case): locked, not a finding.
    await leaveExclusiveLock(binary, repo.location, repo.passwordFile, cacheDir);
    const locked = await client.check(repo, { subset: 1, withCache: false, tmpDir: checkDir }).catch((e: unknown) => e);
    expect(locked).toMatchObject({ name: 'ResticError', command: 'check', kind: 'locked', exitCode: 11 });
  });

  it('a deleted index file is found', async () => {
    await backUp({ 'a.txt': random(8) });
    const indexDir = path.join(repoDir, 'index');
    const indexes = fs.readdirSync(indexDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
    expect(indexes).toHaveLength(1);
    fs.rmSync(path.join(indexes[0]!.parentPath, indexes[0]!.name));

    for (const withCache of [false, true]) {
      const result = await client.check(repo, { subset: 1, withCache, tmpDir: checkDir });
      expect(result.ok, `withCache ${withCache}`).toBe(false);
      expect(result.ok === false && result.summary.numErrors, `withCache ${withCache}`).toBeGreaterThan(0);
    }
  });

  it('the subset that finds a damaged pack finds it again after more backups', async () => {
    await backUp({ 'gross-1.txt': random(48) });
    const broken = damagePack(repoDir);
    const group = packGroup(broken);
    const before = packsOf(repoDir).length;

    const first = await client.check(repo, { subset: group, withCache: true, tmpDir: checkDir });
    expect(first.ok === false && first.summary.brokenPacks).toEqual([broken]);
    // The next group does not read it: the group is restic's, not a random choice.
    const other = (group % 100) + 1;
    expect(await client.check(repo, { subset: other, withCache: true, tmpDir: checkDir })).toEqual({ ok: true });

    await backUp({ 'gross-2.txt': random(48) });
    await backUp({ 'gross-3.txt': random(48) });
    expect(packsOf(repoDir).length).toBeGreaterThan(before);

    const again = await client.check(repo, { subset: group, withCache: true, tmpDir: checkDir });
    expect(again.ok === false && again.summary.brokenPacks).toEqual([broken]);
  });

  it('the first part without with-cache fills a fresh cache below TMPDIR and nothing in the normal cache', async () => {
    await backUp({ 'a.txt': random(16), 'b/c.txt': 'c' });
    const normalBefore = listing(cacheDir);
    expect(normalBefore.length).toBeGreaterThan(0);

    const seen = await namesSeenIn(checkDir, async () => {
      expect(await client.check(repo, { subset: 1, withCache: false, tmpDir: checkDir })).toEqual({ ok: true });
    });
    // restic made its fresh cache below the folder the client gave it, and removed it again at the end.
    expect(seen.some((name) => name.startsWith('restic-check-cache-')), seen.join(', ')).toBe(true);
    expect(fs.readdirSync(checkDir)).toEqual([]);
    // The normal cache is as it was.
    expect(listing(cacheDir)).toEqual(normalBefore);

    // The later parts (with --with-cache) take the normal cache and make nothing below the folder.
    const later = await namesSeenIn(checkDir, async () => {
      expect(await client.check(repo, { subset: 2, withCache: true, tmpDir: checkDir })).toEqual({ ok: true });
    });
    expect(later).toEqual([]);
  });

  describe('over rclone', () => {
    let rclone: string;
    let overRclone: RepoAccess;
    let starts: string[][];
    let spied: ResticClient;

    beforeAll(() => {
      rclone = testRcloneBinary();
    }, 60_000);

    beforeEach(() => {
      const configFile = path.join(tmp, 'rclone.conf');
      fs.writeFileSync(configFile, '', { mode: 0o600 });
      // The same target as `repo`, read by restic through rclone's local backend.
      overRclone = {
        location: `rclone::local:${repoDir.replaceAll('\\', '/')}`,
        passwordFile: repo.passwordFile,
        env: { RCLONE_CONFIG: configFile, RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache') },
        options: [`rclone.program=${new RcloneClient({ binary: rclone, cacheDir }).programPath()}`, 'rclone.args=serve restic --stdio --b2-hard-delete'],
      };
      starts = [];
      const spawnProcess = ((bin: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
        starts.push(args);
        return spawn(bin, args, opts);
      }) as unknown as typeof spawn;
      spied = new ResticClient({ binary, cacheDir, spawnProcess });
    });

    it('with limitDownloadKib 16 over an rclone :local: target, reading 64 KiB of packs takes at least 3 seconds', async () => {
      await backUp({ 'gross.txt': random(72) });
      const largest = packsOf(repoDir).reduce((a, b) => (b.size > a.size ? b : a));
      expect(largest.size).toBeGreaterThanOrEqual(64 * 1024);
      const group = packGroup(largest.name);

      const started = performance.now();
      expect(await spied.check(overRclone, { subset: group, withCache: true, limitDownloadKib: 16, tmpDir: checkDir })).toEqual({ ok: true });
      // Only a lower bound: at 16 KiB/s the pack alone takes about four seconds, less what restic may read at once.
      expect(performance.now() - started).toBeGreaterThanOrEqual(3000);
      expect(starts).toHaveLength(1);
      expect(starts[0]).toContain('--limit-download=16');
      expect(starts[0]).toContain(`--read-data-subset=${group}/100`);
    });

    it('without limitDownloadKib no --limit-download is passed', async () => {
      await backUp({ 'a.txt': random(8) });
      expect(await spied.check(overRclone, { subset: 1, withCache: true, tmpDir: checkDir })).toEqual({ ok: true });
      expect(starts).toHaveLength(1);
      expect(starts[0]!.some((arg) => arg.startsWith('--limit-download'))).toBe(false);
    });
  });
});
