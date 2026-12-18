import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RcloneClient } from '../rclone/client.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { ResticClient, type RepoAccess, type ResticClient as Client } from '../restic/client.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { restorePlaces } from '../restore/destination.ts';
import { newFolderName } from '../restore/paths.ts';
import { previewPlace } from '../restore/preview.ts';
import { openDatabase } from '../store/db.ts';
import { RunStore } from '../store/runs.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { runRestore, type RestoreRequest, type RestoreRunDeps } from './restore-run.ts';

// A restore as a run against the real restic 0.20.0, at a target on a path (and, slowed down, over rclone's `local`).

const TAGS = ['kind-folder', 'item-i1', 'name-dokumente'];
const HOST = 'homeserver';
const MIB = 1024 * 1024;

/** Whether this machine lets a test create symbolic links (Windows only with the right to, else EPERM). */
const canLink = ((): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-link-'));
  try {
    fs.writeFileSync(path.join(dir, 'f'), 'f');
    fs.symlinkSync('f', path.join(dir, 'l'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();
const NO_LINKS = 'symbolic links cannot be created on this machine (Windows without the right to); CI on Linux runs it';

/** Creates `files` (relative path -> content) below `dir`, with their folders. */
function writeFiles(dir: string, files: Record<string, string | Buffer>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/** The files below `dir` with their content (relative, with /). */
function contents(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    result[path.relative(dir, full).replaceAll('\\', '/')] = fs.readFileSync(full, 'utf8');
  }
  return result;
}

/** Rights back on every folder and file below `dir` (restic restores the rights of the state), so that it can go. */
function giveRightsBack(dir: string): void {
  if (!fs.existsSync(dir)) return;
  fs.chmodSync(dir, 0o700);
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    try {
      fs.chmodSync(full, entry.isDirectory() ? 0o700 : 0o600);
    } catch {
      // A file restic has just let go of; the removal below says whether it matters.
    }
  }
}

describe('a restore as a run with the real restic', { timeout: 60_000 }, () => {
  let binary: string;
  let rclone: string;
  let tmp: string;
  let shares: string;
  let docs: string;
  let passwordFile: string;
  let client: ResticClient;
  let db: DatabaseSync;
  let targets: TargetStore;
  let runs: RunStore;
  let target: Target;
  let repo: RepoAccess;
  let lines: string[];

  beforeAll(() => {
    binary = testResticBinary();
    rclone = testRcloneBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-run-int-')));
    const dataRoot = path.join(tmp, 'mnt');
    shares = path.join(dataRoot, 'user');
    docs = path.join(shares, 'Dokumente');
    fs.mkdirSync(docs, { recursive: true });
    passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    db = openDatabase(path.join(tmp, 'config'));
    targets = new TargetStore(db);
    runs = new RunStore(db);
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    repo = { location: target.location, passwordFile };
    lines = [];
  });

  afterEach(() => {
    db.close();
    giveRightsBack(tmp);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /** The target, initialised, with one state of the folder as a run writes it. */
  async function stage(): Promise<{ stateId: string; stateTime: string; treeRoot: string }> {
    await client.init(repo);
    const state = await client.backup(repo, { paths: [docs], excludes: [], tags: TAGS, host: HOST });
    const [info] = (await client.snapshots(repo, ['kind-folder', 'item-i1'])).filter((one) => one.id === state.snapshotId);
    return { stateId: state.snapshotId, stateTime: info!.time, treeRoot: treePathOf(docs) };
  }

  function deps(access: RepoAccess = repo, restic: RestoreRunDeps['restic'] = client): RestoreRunDeps {
    const dataRoot = path.dirname(shares);
    return {
      targets, runs, events: new RunEvents(),
      targetService: {
        access: vi.fn<TargetService['access']>(() => access),
        check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null })),
      },
      restic, places: restorePlaces({ sharesRoot: shares, dataRoot, refuse: false }), log: (line) => lines.push(line),
    };
  }

  async function run(
    request: RestoreRequest, given: RestoreRunDeps = deps(), controller = new AbortController(),
  ): Promise<{ id: string; result: string }> {
    const id = runs.add('manual', { kind: 'item', itemId: 'i1' }, 'restore');
    const result = await runRestore(given, id, request, controller.signal, new AbortController().signal);
    return { id, result };
  }

  const stepOf = (id: string, code: string) => runs.get(id)!.steps.find((step) => step.code === code);

  it('restores and verifies a folder into a new folder', async () => {
    const files = { 'Vertr\u00e4ge/a.pdf': 'a', 'Vertr\u00e4ge/2024/b.pdf': 'bb', 'c.txt': 'ccc', 'Bild [1].jpg': 'klammer' };
    writeFiles(docs, files);
    const state = await stage();
    const parent = path.join(shares, 'Zur\u00fcck');
    fs.mkdirSync(parent);
    const { id, result } = await run({
      targetId: target.id, itemId: 'i1', itemName: 'Dokumente', ...state, paths: [], to: { kind: 'folder', parent },
    });
    expect(result).toBe('ok');
    const made = path.join(parent, newFolderName('Dokumente', state.stateTime, 1));
    expect(fs.readdirSync(parent)).toEqual([path.basename(made)]);
    expect(contents(made)).toEqual(files);
    expect(stepOf(id, 'restore_done')!.data).toMatchObject({ files: Object.keys(files).length, destination: made });
    // The folder it was made from is as it was.
    expect(contents(docs)).toEqual(files);
  });

  it('keeps a newer file with keep and replaces it with replace', async () => {
    writeFiles(docs, { 'a.txt': 'aus dem stand', 'b.txt': 'b' });
    const state = await stage();
    writeFiles(docs, { 'a.txt': 'hier neuer und l\u00e4nger' });
    fs.rmSync(path.join(docs, 'b.txt'));
    const base = {
      targetId: target.id, itemId: 'i1', itemName: 'Dokumente', ...state, paths: [] as string[],
    };

    const kept = await run({ ...base, to: { kind: 'original', place: docs, replace: false, shown: null } });
    expect(kept.result).toBe('ok');
    expect(contents(docs)).toEqual({ 'a.txt': 'hier neuer und l\u00e4nger', 'b.txt': 'b' });

    // What the dialog showed: a.txt in another version here.
    const shown = await previewPlace(client, repo, { stateId: state.stateId, treeRoot: state.treeRoot, chosen: [], place: docs },
      new AbortController().signal);
    expect([...shown.updated!.keys()]).toEqual(['/a.txt']);
    const replaced = await run({ ...base, to: { kind: 'original', place: docs, replace: true, shown: shown.updated } });
    expect(replaced.result).toBe('ok');
    expect(contents(docs)).toEqual({ 'a.txt': 'aus dem stand', 'b.txt': 'b' });
    expect(stepOf(replaced.id, 'restore_done')!.data).toMatchObject({ files: 1, destination: docs });
  });

  // C1 (final review): restic says `restored` for a link of the state and, with if-changed, removes the file here first.
  const linkIt = canLink ? it : it.skip;
  linkIt(`never writes a link of the state over a regular file here, with keep or replace${canLink ? '' : ` (skipped: ${NO_LINKS})`}`, async () => {
    writeFiles(docs, { 'f.txt': 'f' });
    fs.symlinkSync('f.txt', path.join(docs, 'l.txt'), 'file');
    const state = await stage();
    fs.rmSync(path.join(docs, 'l.txt'));
    writeFiles(docs, { 'l.txt': 'MEINE NEUERE DATEI' });

    const preview = await previewPlace(client, repo, { stateId: state.stateId, treeRoot: state.treeRoot, chosen: [], place: docs },
      new AbortController().signal);
    expect(preview.skipped).toEqual([{ path: '/l.txt', why: 'type' }]);
    expect(preview.counts.restored).toBe(0);
    expect(preview.updated!.has('/l.txt')).toBe(false);

    const base = { targetId: target.id, itemId: 'i1', itemName: 'Dokumente', ...state, paths: [] as string[] };
    for (const replace of [true, false]) {
      const { id, result } = await run({ ...base, to: { kind: 'original', place: docs, replace, shown: replace ? preview.updated : null } });
      expect(result).toBe('warning');
      expect(stepOf(id, 'restore_path_skipped')!.data).toEqual({ path: '/l.txt', why: 'type' });
      expect(fs.lstatSync(path.join(docs, 'l.txt')).isFile()).toBe(true);
      expect(fs.readFileSync(path.join(docs, 'l.txt'), 'utf8')).toBe('MEINE NEUERE DATEI');
    }
  });

  // C1: restic links every further name of a hard-linked file anew (it removes what stands there first) and calls it
  // `restored`. restic records a link count only on Linux: CI runs it.
  const linuxIt = process.platform === 'linux' ? it : it.skip;
  linuxIt(`lists a changed second name of a hard link as differing and replaces nothing not shown${process.platform === 'linux' ? '' : ' (skipped: restic records hard links only on Linux; CI runs it)'}`, async () => {
    writeFiles(docs, { 'a.txt': 'aus dem stand' });
    fs.linkSync(path.join(docs, 'a.txt'), path.join(docs, 'b.txt'));
    const state = await stage();
    // The second name replaced at the place by a newer file of its own; the first name stays as it was.
    fs.rmSync(path.join(docs, 'b.txt'));
    writeFiles(docs, { 'b.txt': 'MEINE NEUERE DATEI' });

    // What restic itself says for the two names, before anything is asserted.
    const said = runResticForTest(binary, [
      'restore', '--json', '--no-lock', '--dry-run', '--verbose=2', '--overwrite=if-changed', `--repo=${repo.location}`,
      `--target=${docs}`, '--', `${state.stateId}:${state.treeRoot}`,
    ], { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(tmp, 'cache') });
    const actions: Record<string, string> = {};
    for (const line of said.stdout.split('\n')) {
      try {
        const msg = JSON.parse(line) as { message_type?: string; action?: string; item?: string };
        if (msg.message_type === 'verbose_status' && typeof msg.item === 'string' && /\/[ab]\.txt$/.test(msg.item)) {
          actions[msg.item.slice(msg.item.lastIndexOf('/') + 1)] = msg.action ?? '';
        }
      } catch {
        // Not a line of JSON.
      }
    }
    console.log(`PROBE18 ${JSON.stringify({ actions, exit: said.status })}`);

    const preview = await previewPlace(client, repo, { stateId: state.stateId, treeRoot: state.treeRoot, chosen: [], place: docs },
      new AbortController().signal);
    expect(preview.skipped).toEqual([]);
    expect(preview.updated!.has('/b.txt')).toBe(true);
    expect(preview.counts.restored).toBe(0);

    const base = { targetId: target.id, itemId: 'i1', itemName: 'Dokumente', ...state, paths: [] as string[] };
    const { id, result } = await run({ ...base, to: { kind: 'original', place: docs, replace: true, shown: new Map() } });
    expect(result).toBe('warning');
    expect(stepOf(id, 'restore_preview_changed')).toBeDefined();
    expect(fs.readFileSync(path.join(docs, 'b.txt'), 'utf8')).toBe('MEINE NEUERE DATEI');
    expect(fs.readFileSync(path.join(docs, 'a.txt'), 'utf8')).toBe('aus dem stand');
  });

  // Ruling Q7, pre-flight F8: slowed down by rclone's --bwlimit so that a cancel lands in the middle of the file; longer
  // than the 2 seconds of other tests on purpose, with a time limit of its own.
  it('shows a file cut off by a cancel as different in the next preview', { timeout: 60_000 }, async () => {
    writeFiles(docs, { 'gross.bin': crypto.randomBytes(64 * MIB), 'klein.txt': 'klein' });
    const state = await stage();
    fs.rmSync(path.join(docs, 'gross.bin'));
    // The same target, read over rclone's `local` at 8 MiB/s.
    const configFile = path.join(tmp, 'rclone.conf');
    fs.writeFileSync(configFile, '[ziel]\ntype = local\n', { mode: 0o600 });
    const slow: RepoAccess = {
      location: `rclone:ziel:${target.location.replaceAll('\\', '/')}`,
      passwordFile,
      env: { RCLONE_CONFIG: configFile, RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache') },
      options: [
        `rclone.program=${new RcloneClient({ binary: rclone, cacheDir: path.join(tmp, 'cache') }).programPath()}`,
        'rclone.args=serve restic --stdio --bwlimit=8M',
      ],
    };
    const controller = new AbortController();
    let midFile = false;
    const restore: Client['restore'] = (access, id, root, includes, destination, overwrite, opts, signal) =>
      client.restore(access, id, root, includes, destination, overwrite, {
        ...opts,
        onProgress: (p) => {
          if (!midFile && p.doneBytes > 0 && p.doneBytes < p.totalBytes) {
            midFile = true;
            controller.abort();
          }
          opts.onProgress?.(p);
        },
      }, signal);
    const restic = {
      restore, restorePreview: client.restorePreview.bind(client), listDir: client.listDir.bind(client),
      walkTree: client.walkTree.bind(client),
    };
    const { id, result } = await run({
      targetId: target.id, itemId: 'i1', itemName: 'Dokumente', ...state, paths: [],
      to: { kind: 'original', place: docs, replace: false, shown: null },
    }, deps(slow, restic), controller);
    expect(midFile, 'keine Statuszeile mitten in der Datei \u2014 Bremse pr\u00fcfen').toBe(true);
    expect(result).toBe('cancelled');
    expect(stepOf(id, 'cancelled')).toBeDefined();
    expect(stepOf(id, 'restore_done')).toBeUndefined();
    // What the cancel left is no copy of the state: the next preview offers to replace it.
    const after = await previewPlace(client, repo, { stateId: state.stateId, treeRoot: state.treeRoot, chosen: [], place: docs },
      new AbortController().signal);
    expect(after.updated!.has('/gross.bin')).toBe(true);
  });
});
