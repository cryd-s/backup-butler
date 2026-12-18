import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppSettingsTooLargeError, ResticClient, type RepoAccess, type TreeEntry } from './client.ts';
import { makeTestRepo } from './damage.test-helper.ts';
import { runResticForTest, testResticBinary } from './test-binary.ts';

// Stage 7, task 3: the settings of the app as a state of their own in a target (Design 2.1, 2.3, 2.7), against the
// real restic in a folder below the temp folder. U2: where `backup --stdin` puts the file, and that dump finds it there.

/** Every file below `dir`, recursively. */
function filesBelow(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesBelow(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** A document like the app's (Design 2.1), with test values that must never show up anywhere but in the target. */
function documentText(extra: Record<string, unknown> = {}): string {
  return JSON.stringify(
    {
      format: 'unraid-backup-einstellungen',
      version: 1,
      serverName: 'Testserver „Keller“ äöü ß',
      secrets: { targets: { t1: { 'rclone.conf': '[ziel]\ntype = sftp\npass = test-zugang-4711\n' } }, notify: { haToken: 'test-token-0815' } },
      ...extra,
    },
    null,
    2,
  );
}

describe('the settings of the app in a target (stage 7, U2)', { timeout: 120_000 }, () => {
  let binary: string;
  let tmp: string;
  let cacheDir: string;
  let repo: RepoAccess;
  let backUp: (files: Record<string, string>) => Promise<string>;
  let client: ResticClient;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-app-settings-'));
    cacheDir = path.join(tmp, 'cache');
    ({ access: repo, backUp } = await makeTestRepo(tmp));
    client = new ResticClient({ binary, cacheDir });
  }, 60_000);

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('saveAppSettings stores /einstellungen.json, and readAppSettings of that id gives the same text', async () => {
    const content = documentText();
    const { snapshotId } = await client.saveAppSettings(repo, { content, host: 'testserver' });
    expect(snapshotId).toMatch(/^[0-9a-f]{64}$/);

    // U2: in the tree of the state the file lies at /einstellungen.json, alone.
    const tree: TreeEntry[] = [];
    await client.walkTree(repo, snapshotId, '/', (entry) => tree.push(entry) > 0);
    expect(tree).toEqual([
      { path: '/einstellungen.json', name: 'einstellungen.json', type: 'file', size: Buffer.byteLength(content), mtime: expect.any(String) },
    ]);
    // The list of the state names the path as restic's paths do: /einstellungen.json, on Windows with the drive.
    const [state] = await client.appSettingsStates(repo);
    expect(state).toMatchObject({ id: snapshotId, host: 'testserver', tags: ['kind-app', 'format-1'] });
    expect(state!.paths).toHaveLength(1);
    expect(state!.paths[0]).toMatch(process.platform === 'win32' ? /^[A-Za-z]:\\einstellungen\.json$/ : /^\/einstellungen\.json$/);

    expect(await client.readAppSettings(repo, snapshotId, { maxBytes: 1_000_000, silenceMs: 30_000 })).toBe(content);

    // Design 2.1: by hand, `restic dump latest --tag kind-app /einstellungen.json` reads the newest.
    const env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: repo.passwordFile, RESTIC_CACHE_DIR: cacheDir };
    const byHand = runResticForTest(binary, ['dump', '--no-lock', `--repo=${repo.location}`, 'latest', '--tag=kind-app', '/einstellungen.json'], env);
    expect(byHand.status, byHand.stderr).toBe(0);
    expect(byHand.stdout).toBe(content);
  });

  it('the document goes over stdin and no argument of the spawned restic holds any of its text', async () => {
    const starts: { args: string[]; env: Record<string, string>; stdio: unknown; child: ChildProcess }[] = [];
    const spawnProcess = ((bin: string, args: string[], opts: { env: Record<string, string>; stdio: unknown }) => {
      const child = spawn(bin, args, opts as Parameters<typeof spawn>[2]);
      starts.push({ args, env: opts.env, stdio: opts.stdio, child });
      return child;
    }) as unknown as typeof spawn;
    const lines: string[] = [];
    const spied = new ResticClient({ binary, cacheDir, spawnProcess, log: (line) => lines.push(line) });
    const content = documentText({ more: crypto.randomBytes(30_000).toString('base64') });
    const pieces = ['test-zugang-4711', 'test-token-0815', 'Keller', 'unraid-backup-einstellungen', content.slice(-40, -10)];

    const { snapshotId } = await spied.saveAppSettings(repo, { content, host: 'testserver' });
    expect(starts).toHaveLength(1);
    const [start] = starts;
    expect(start!.args[0]).toBe('backup');
    expect((start!.stdio as unknown[])[0]).toBe('pipe');
    for (const piece of pieces) {
      for (const arg of start!.args) expect(arg, piece).not.toContain(piece);
      for (const value of Object.values(start!.env)) expect(value, piece).not.toContain(piece);
      expect(lines.join('\n'), piece).not.toContain(piece);
    }
    // No file below the temp folder holds it in plain text (the target and the cache hold it encrypted).
    for (const file of filesBelow(tmp)) {
      const text = fs.readFileSync(file).toString('latin1');
      for (const piece of pieces.slice(0, 3)) expect(text, `${file}: ${piece}`).not.toContain(piece);
    }
    // It arrived all the same: over stdin.
    expect(await spied.readAppSettings(repo, snapshotId, { maxBytes: 1_000_000, silenceMs: 30_000 })).toBe(content);
  });

  it('appSettingsStates lists only kind-app states', async () => {
    const [folder, first] = await Promise.all([
      backUp({ 'a.txt': 'a' }),
      client.saveAppSettings(repo, { content: documentText({ n: 1 }), host: 'testserver' }),
    ]);
    const second = await client.saveAppSettings(repo, { content: documentText({ n: 2 }), host: 'anderer-server' });
    const states = await client.appSettingsStates(repo);
    expect(states.map((s) => s.id).sort()).toEqual([first.snapshotId, second.snapshotId].sort());
    expect(states.map((s) => s.id)).not.toContain(folder);
    for (const state of states) expect(state.tags).toEqual(['kind-app', 'format-1']);
    // Newest first.
    expect(Date.parse(states[0]!.time)).toBeGreaterThanOrEqual(Date.parse(states[1]!.time));
  });

  it('31 saves and forgetAppSettings 30 leave 30, and removed says 1', async () => {
    const [folder, oldest] = await Promise.all([
      backUp({ 'a.txt': 'a' }),
      client.saveAppSettings(repo, { content: documentText({ n: 0 }), host: 'testserver' }),
    ]);
    // The other 30 ten at a time (backup takes no exclusive lock): three rounds of restic instead of thirty. Each is
    // stamped after `oldest`, which so is the one to go.
    for (let round = 0; round < 3; round++) {
      await Promise.all(
        Array.from({ length: 10 }, (_, i) => client.saveAppSettings(repo, { content: documentText({ n: 1 + round * 10 + i }), host: 'testserver' })),
      );
    }
    expect(await client.appSettingsStates(repo)).toHaveLength(31);

    expect(await client.forgetAppSettings(repo, 30)).toEqual({ removed: 1, kept: 30 });
    const left = await client.appSettingsStates(repo);
    expect(left).toHaveLength(30);
    expect(left.map((s) => s.id)).not.toContain(oldest.snapshotId);
    // The state of an entry is untouched.
    expect((await client.listStates(repo, ['kind-folder'])).map((s) => s.id)).toEqual([folder]);
    // Nothing more to remove.
    expect(await client.forgetAppSettings(repo, 30)).toEqual({ removed: 0, kept: 30 });
  });

  it('a kind-app state is invisible to snapshots with kind-folder', async () => {
    const [folder, app] = await Promise.all([
      backUp({ 'a.txt': 'a' }),
      client.saveAppSettings(repo, { content: documentText(), host: 'testserver' }),
    ]);
    expect((await client.snapshots(repo, ['kind-folder'])).map((s) => s.id)).toEqual([folder]);
    expect((await client.listStates(repo, ['kind-folder', 'item-1'])).map((s) => s.id)).toEqual([folder]);
    // Removing every state of the entry leaves the settings.
    await client.forgetAll(repo, ['kind-folder', 'item-1']);
    expect((await client.listStates(repo, [])).map((s) => s.id)).toEqual([app.snapshotId]);
  });

  it('readAppSettings over maxBytes throws AppSettingsTooLargeError and ends restic', async () => {
    const starts: ChildProcess[] = [];
    const spawnProcess = ((bin: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
      const child = spawn(bin, args, opts);
      starts.push(child);
      return child;
    }) as unknown as typeof spawn;
    const spied = new ResticClient({ binary, cacheDir, spawnProcess });
    const content = documentText({ more: crypto.randomBytes(300_000).toString('base64') });
    const { snapshotId } = await client.saveAppSettings(repo, { content, host: 'testserver' });

    const error = await spied.readAppSettings(repo, snapshotId, { maxBytes: 1000, silenceMs: 30_000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppSettingsTooLargeError);
    expect(String((error as Error).message)).not.toContain('Keller');
    expect(starts).toHaveLength(1);
    // restic has ended by the time the call throws.
    expect(starts[0]!.exitCode !== null || starts[0]!.signalCode !== null).toBe(true);
    // At exactly its size it reads all of it; one byte less is too little.
    const size = Buffer.byteLength(content);
    expect(await spied.readAppSettings(repo, snapshotId, { maxBytes: size, silenceMs: 30_000 })).toBe(content);
    await expect(spied.readAppSettings(repo, snapshotId, { maxBytes: size - 1, silenceMs: 30_000 })).rejects.toBeInstanceOf(AppSettingsTooLargeError);
  });
});
