import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROGRAM_STOP_WAIT_MS } from '../../server/src/limits.ts';
import type { RcloneClient } from '../../server/src/rclone/client.ts';
import { ResticError, type DirListing, type RepoAccess, type RestoreOutcome, type SnapshotInfo, type TreeEntry } from '../../server/src/restic/client.ts';
import type { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { TargetUnreachableError } from '../../server/src/restore/errors.ts';
import type { StateReader } from '../../server/src/restore/reader.ts';
import { ProgramCore } from './core.ts';
import { ProgramEvents } from './events.ts';
import { ProgramGoogleSignIns } from './gdrive-signin.ts';
import { ProgramSignIns } from './onedrive-signin.ts';
import type { OpenedTarget } from './open-target.ts';
import { SessionDir } from './session-dir.ts';

// The state of the program: one target at a time, its secrets only while it is open. restic is a stand-in here
// (open-target.int.test.ts opens with the real one).

const REPO_ID = 'a'.repeat(64);
/** A made-up client at Google, shaped like Google's but shorter on purpose. */
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-MadeUp-Secret-0001';

let base: string;
let session: SessionDir;
let core: ProgramCore;
let repositoryId: ReturnType<typeof vi.fn<(repo: RepoAccess, signal?: AbortSignal) => Promise<string>>>;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-core-'));
  session = SessionDir.create(base, process.pid);
  repositoryId = vi.fn(async () => REPO_ID);
  core = new ProgramCore({
    restic: { repositoryId } as unknown as ReadOnlyRestic,
    rclone: {} as RcloneClient,
    session,
    cacheDir: path.join(base, 'cache'),
    version: '1.2.3',
    log: () => {},
    events: new ProgramEvents(),
  });
});

afterEach(() => {
  session.removeSync();
  fs.rmSync(base, { recursive: true, force: true });
});

function folder(name: string): string {
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  return dir;
}

function request(dir: string): Record<string, unknown> {
  return { kind: 'folder', name: null, path: dir, secret: 'geheim-1', repoId: null };
}

/** The folders of targets in the session folder. */
function targetFolders(): string[] {
  return fs.readdirSync(session.path).filter((name) => name !== 'pid');
}

describe('ProgramCore', () => {
  it('replaces an open target, whose files go', async () => {
    expect(core.state()).toEqual({ version: '1.2.3', open: null, restoring: null, lastRun: null });
    const first = await core.open(request(folder('Fotos')));
    expect(first).toMatchObject({ name: 'Fotos', kind: 'local', firstHostKeys: null });
    expect(core.state().open).toEqual({ targetId: first.targetId, name: 'Fotos', kind: 'local' });
    expect(core.opened()).toMatchObject({ id: first.targetId, repoId: REPO_ID });
    expect(targetFolders()).toEqual([first.targetId]);

    const second = await core.open(request(folder('Meine Bilder 2024')));
    expect(second.targetId).not.toBe(first.targetId);
    expect(core.state().open).toEqual({ targetId: second.targetId, name: 'Meine Bilder 2024', kind: 'local' });
    expect(targetFolders()).toEqual([second.targetId]);
  });

  it('keeps the open target when another does not open', async () => {
    const first = await core.open(request(folder('a')));
    await expect(core.open(request(path.join(base, 'fehlt')))).rejects.toMatchObject({ code: 'path_not_found' });
    repositoryId.mockRejectedValueOnce(new Error('restic ist weg'));
    await expect(core.open(request(folder('b')))).rejects.toMatchObject({ code: 'internal_error' });
    expect(core.state().open?.targetId).toBe(first.targetId);
    expect(targetFolders()).toEqual([first.targetId]);
  });

  it('opens a target over rclone only with the options of the program', async () => {
    // The stand-in for rclone: the folder is there; restic is asked with the access it gets.
    const rclone = { obscure: vi.fn(async () => 'verschleiert'), lsjson: vi.fn(async () => []) };
    const scanned = new ProgramCore({
      restic: { repositoryId } as unknown as ReadOnlyRestic,
      rclone: rclone as unknown as RcloneClient,
      session,
      cacheDir: path.join(base, 'cache'),
      version: '1.2.3',
      log: () => {},
      events: new ProgramEvents(),
    });
    const knownHosts = ['[box.example]:23 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxj4EpgfnS+2b3C4/I6RCmu3udIuJYDfOJ6BnJDMODh'];
    await scanned.open({
      kind: 'storagebox', name: null, host: 'box.example', port: 23, user: 'u1', path: 'ziel', password: 'p', secret: 's', knownHosts, repoId: null,
    });
    expect(repositoryId.mock.calls[0]![0].options).toEqual([
      'rclone.program=rclone', 'rclone.args=serve restic --stdio --append-only', 'rclone.connections=2',
    ]);
    expect(repositoryId.mock.calls[0]![0].env).toMatchObject({ RCLONE_CACHE_DIR: path.join(base, 'cache', 'rclone') });
  });

  it('ends the sign-ins at Microsoft when it quits or stops, and before the session folder goes', async () => {
    const order: string[] = [];
    let ended!: () => void;
    const signIns = {
      stop: vi.fn(() => {
        // The session folder is still there when the sign-ins are told to end.
        order.push(`stop ${fs.existsSync(session.path)}`);
        return new Promise<void>((resolve) => {
          ended = resolve;
        });
      }),
      configFileOf: vi.fn(),
    };
    const make = () => new ProgramCore({
      restic: { repositoryId } as unknown as ReadOnlyRestic, rclone: {} as RcloneClient, session, cacheDir: path.join(base, 'cache'),
      version: '1.2.3', log: () => {}, events: new ProgramEvents(), signIns: signIns as unknown as ProgramSignIns,
    });
    const quitting = make();
    expect(quitting.signIns).toBe(signIns);
    expect(quitting.quit()).toBe(true);
    expect(order).toEqual(['stop true']);
    expect(fs.existsSync(session.path)).toBe(false);
    // stop waits until the sign-ins have ended (main.ts calls it after quit).
    let stopped = false;
    const stopping = quitting.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    ended();
    await stopping;
    expect(signIns.stop).toHaveBeenCalledTimes(2);

    // Without its own: a core makes its sign-ins with the program's rclone.
    const own = new ProgramCore({
      restic: { repositoryId } as unknown as ReadOnlyRestic, rclone: {} as RcloneClient, session, cacheDir: path.join(base, 'cache'),
      version: '1.2.3', log: () => {}, events: new ProgramEvents(),
    });
    expect(own.signIns).toBeInstanceOf(ProgramSignIns);
    expect(await own.stop()).toBe(true);
  });

  it('ends the sign-ins at Google when it quits or stops, and before the session folder goes', async () => {
    const order: string[] = [];
    let ended!: () => void;
    const googleSignIns = {
      stop: vi.fn(() => {
        order.push(`stop ${fs.existsSync(session.path)}`);
        return new Promise<void>((resolve) => {
          ended = resolve;
        });
      }),
      configFileOf: vi.fn(),
    };
    const quitting = new ProgramCore({
      restic: { repositoryId } as unknown as ReadOnlyRestic, rclone: {} as RcloneClient, session, cacheDir: path.join(base, 'cache'),
      version: '1.2.3', log: () => {}, events: new ProgramEvents(), googleSignIns: googleSignIns as unknown as ProgramGoogleSignIns,
    });
    expect(quitting.googleSignIns).toBe(googleSignIns);
    expect(quitting.quit()).toBe(true);
    expect(order).toEqual(['stop true']);
    expect(fs.existsSync(session.path)).toBe(false);
    // stop waits until the sign-ins at Google have ended too (main.ts calls it after quit).
    let stopped = false;
    const stopping = quitting.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    ended();
    await stopping;
    expect(googleSignIns.stop).toHaveBeenCalledTimes(2);

    // Without its own: a core makes its sign-ins at Google itself, with Google's own addresses (gdrive-signin.test.ts).
    const own = new ProgramCore({
      restic: { repositoryId } as unknown as ReadOnlyRestic, rclone: {} as RcloneClient, session, cacheDir: path.join(base, 'cache'),
      version: '1.2.3', log: () => {}, events: new ProgramEvents(),
    });
    expect(own.googleSignIns).toBeInstanceOf(ProgramGoogleSignIns);
    expect(await own.stop()).toBe(true);
  });

  it('leaves nothing of a sign-in at Google once it quits', async () => {
    // A sign-in that Google grants at the first question (a stood-in answer: no network), then the program quits.
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      const json = url.endsWith('/device/code')
        ? { device_code: 'DC1', user_code: 'WDJB-MJHT', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 1 }
        : { access_token: 'A1', expires_in: 3599, refresh_token: 'R0', scope: 'https://www.googleapis.com/auth/drive.file', token_type: 'Bearer' };
      return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const lines: string[] = [];
    const googleSignIns = new ProgramGoogleSignIns({
      session, fetchImpl, log: (line) => lines.push(line), times: { signInMs: 60_000, pollMinMs: 0, slowDownMs: 0 },
    });
    const quitting = new ProgramCore({
      restic: { repositoryId } as unknown as ReadOnlyRestic, rclone: {} as RcloneClient, session, cacheDir: path.join(base, 'cache'),
      version: '1.2.3', log: (line) => lines.push(line), events: new ProgramEvents(), googleSignIns,
    });
    const { signInId } = await quitting.googleSignIns.start({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    await vi.waitFor(() => expect(quitting.googleSignIns.state(signInId).phase).toBe('signed_in'), { timeout: 10_000, interval: 25 });
    const file = quitting.googleSignIns.configFileOf(signInId);
    expect(fs.readFileSync(file, 'utf8')).toContain(CLIENT_SECRET);

    expect(quitting.quit()).toBe(true);
    await quitting.stop();
    // The session folder is gone, and nothing under the test's folder holds the access or the client secret.
    expect(fs.existsSync(session.path)).toBe(false);
    const left = fs.readdirSync(base, { recursive: true }).map(String).filter((name) => fs.statSync(path.join(base, name)).isFile())
      .filter((name) => /access_token|refresh_token|GOCSPX-/.test(fs.readFileSync(path.join(base, name), 'utf8')));
    expect(left).toEqual([]);
    expect(quitting.googleSignIns.state(signInId)).toEqual({ phase: 'failed', code: 'gdrive_signin_not_found' });
    expect(lines).toEqual([]);
  });

  it('quits: the files of the session go', async () => {
    await core.open(request(folder('a')));
    expect(core.quit()).toBe(true);
    expect(fs.existsSync(session.path)).toBe(false);
    expect(core.state().open).toBeNull();
    expect(core.opened()).toBeNull();
  });
});

describe('ProgramCore.stop', () => {
  /** A core with a folder open whose restore has begun to write; `restore` decides how it ends. */
  async function restoring(
    restore: (signal: AbortSignal) => Promise<RestoreOutcome>,
  ): Promise<{ core: ProgramCore; started: Promise<void> }> {
    let began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const stopping = new ProgramCore({
      restic: {
        repositoryId: async () => REPO_ID,
        listDir: async () => ({ found: true, entries: [], truncated: false }),
        walkTree: async () => ({ stopped: false }),
        restore: (_repo: RepoAccess, _id: string, _root: string, _includes: string[], _into: string, _overwrite: string, _opts: unknown,
          signal: AbortSignal) => {
          began();
          return restore(signal);
        },
      } as unknown as ReadOnlyRestic,
      rclone: {} as RcloneClient,
      session,
      cacheDir: path.join(base, 'cache'),
      version: '1.2.3',
      log: () => {},
      events: new ProgramEvents(),
    });
    await stopping.open(request(folder('Ziel')));
    const parent = folder('Zur\u00fcck');
    await stopping.reading()!.restorer.start(stopping.opened()!, {
      targetId: stopping.opened()!.id, itemId: 'f1', itemName: 'Fotos', stateId: 'c'.repeat(64), stateTime: '2026-11-30T09:15:00.000Z',
      treeRoot: '/srv/Fotos', paths: [], to: { kind: 'folder', parent },
    });
    return { core: stopping, started };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('names the run started last for the opened target, running or ended, and none after another target was opened', async () => {
    const { core: last, started } = await restoring(async () => ({ restored: 1, kept: 0, bytes: 1, failed: [], failedCount: 0 }));
    // Right after the start the run runs.
    const runId = last.state().restoring;
    expect(runId).not.toBeNull();
    expect(last.state().lastRun).toBe(runId);
    await started;
    for (let i = 0; i < 200 && last.state().restoring !== null; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(last.state()).toMatchObject({ restoring: null, lastRun: runId });
    expect(last.reading()!.restorer.get(runId!)?.result).toBe('ok');
    await last.open(request(folder('Anderes')));
    expect(last.state().lastRun).toBeNull();
  });

  it('ends at once when the restore ends on the stop', async () => {
    const { core: stopping, started } = await restoring((signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('beendet')), { once: true });
    }));
    await started;
    expect(await stopping.stop(PROGRAM_STOP_WAIT_MS)).toBe(true);
    expect(stopping.state().restoring).toBeNull();
  });

  it('waits for a restore that does not end until PROGRAM_STOP_WAIT_MS, and says so', async () => {
    let end!: () => void;
    const { core: stopping, started } = await restoring(() => new Promise((resolve) => {
      end = () => resolve({ restored: 0, kept: 0, bytes: 0, failed: [], failedCount: 0 });
    }));
    await started;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answer: boolean | null = null;
    const stopped = stopping.stop(PROGRAM_STOP_WAIT_MS).then((ended) => {
      answer = ended;
    });
    await vi.advanceTimersByTimeAsync(PROGRAM_STOP_WAIT_MS - 1);
    expect(answer).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await stopped;
    expect(answer).toBe(false);
    expect(stopping.state().restoring).not.toBeNull();
    vi.useRealTimers();
    // Once it has ended after all, a stop without a bound finds it ended.
    end();
    expect(await stopping.stop()).toBe(true);
    expect(stopping.state().restoring).toBeNull();
  });
});

describe('ProgramCore reading (Etappe 18)', () => {
  const MINUTE = 60_000;
  const STATE_ID = 'c'.repeat(64);
  const TREE_ROOT = '/srv/Fotos';
  const ALL_STATES = { tags: [] as string[], shown: (states: SnapshotInfo[]): SnapshotInfo[] => states };
  const FOTOS: SnapshotInfo = {
    id: STATE_ID, time: '2026-11-30T09:15:00.000Z', tags: ['kind-folder', 'item-f1'], paths: [TREE_ROOT], host: 'rechner-a', summary: null,
  };
  /** The whole state as restic's `ls --recursive` prints it: depth first, each folder before what it holds. */
  const NODES: TreeEntry[] = [
    { path: '/srv', name: 'srv', type: 'dir', size: null, mtime: null },
    { path: TREE_ROOT, name: 'Fotos', type: 'dir', size: null, mtime: null },
    { path: `${TREE_ROOT}/a.txt`, name: 'a.txt', type: 'file', size: 1, mtime: null },
    { path: `${TREE_ROOT}/sub`, name: 'sub', type: 'dir', size: null, mtime: null },
    { path: `${TREE_ROOT}/sub/b.txt`, name: 'b.txt', type: 'file', size: 2, mtime: null },
  ];

  const clock = { at: 1_000_000 };
  let folders = 0;
  let listStates: ReturnType<typeof vi.fn<(repo: RepoAccess, tags: string[], signal?: AbortSignal) => Promise<SnapshotInfo[]>>>;
  let listDir: ReturnType<typeof vi.fn<(repo: RepoAccess, id: string, treePath: string) => Promise<DirListing>>>;
  let walkState: ReturnType<typeof vi.fn<(repo: RepoAccess, id: string, onNode: (node: TreeEntry) => boolean, signal?: AbortSignal) => Promise<{ stopped: boolean }>>>;

  /** A core over a stand-in restic that counts; the times of the gate are small and the clock is the test's own. */
  async function reading(): Promise<{ core: ProgramCore; reader: StateReader<OpenedTarget>; target: OpenedTarget }> {
    clock.at = 1_000_000;
    listStates = vi.fn(async () => [FOTOS]);
    listDir = vi.fn(async () => ({ found: true, entries: [{ name: 'a.txt', type: 'file' as const, size: 1, mtime: null }], truncated: false }));
    walkState = vi.fn(async (_repo, _id, onNode) => {
      for (const node of NODES) onNode(node);
      return { stopped: false };
    });
    return open({ repositoryId, listStates, listDir, walkState });
  }

  async function open(restic: Record<string, unknown>): Promise<{ core: ProgramCore; reader: StateReader<OpenedTarget>; target: OpenedTarget }> {
    const made = new ProgramCore({
      restic: restic as unknown as ReadOnlyRestic, rclone: {} as RcloneClient, session, cacheDir: path.join(base, 'cache'), version: '1.2.3',
      log: () => {}, events: new ProgramEvents(), gate: { drainMs: 20, waitMs: 20, abortWaitMs: 20 }, now: () => clock.at,
    });
    await made.open(request(folder(`Ziel-${++folders}`)));
    const { reader, target } = made.reading()!;
    return { core: made, reader, target };
  }

  it('keeps the list of the states for ten minutes', async () => {
    const { reader, target } = await reading();
    await reader.list(target, '*', ALL_STATES, { fresh: false });
    expect(listStates).toHaveBeenCalledTimes(1);
    clock.at += 9 * MINUTE;
    await reader.list(target, '*', ALL_STATES, { fresh: false });
    expect(listStates).toHaveBeenCalledTimes(1);
    clock.at += MINUTE;
    await reader.list(target, '*', ALL_STATES, { fresh: false });
    expect(listStates).toHaveBeenCalledTimes(2);
  });

  it('does not check the destination a second time right after it was opened, only once that read is ten minutes old', async () => {
    const { reader, target } = await reading();
    // Opening read the id of the destination once; the first read after it must not ask for it again.
    const opened = repositoryId.mock.calls.length;
    await reader.list(target, '*', ALL_STATES, { fresh: false });
    expect(listStates).toHaveBeenCalledTimes(1);
    expect(repositoryId.mock.calls.length).toBe(opened);
    clock.at += 10 * MINUTE;
    await reader.list(target, '*', ALL_STATES, { fresh: false });
    expect(listStates).toHaveBeenCalledTimes(2);
    expect(repositoryId.mock.calls.length).toBe(opened + 1);
  });

  it('asks the destination again when a read fails, and tells a destination that went away', async () => {
    const { reader, target } = await reading();
    await reader.list(target, '*', ALL_STATES, { fresh: false });
    const before = repositoryId.mock.calls.length;
    listStates.mockRejectedValueOnce(new ResticError('snapshots', 'other', 1, 'irgendetwas'));
    repositoryId.mockRejectedValue(new Error('weg'));
    await expect(reader.list(target, 'f1', { tags: ['item-f1'], shown: (states) => states }, { fresh: false })).rejects.toBeInstanceOf(
      TargetUnreachableError,
    );
    expect(repositoryId.mock.calls.length).toBe(before + 1);
  });

  it('answers a folder of a state from its walk in the background, which is made once', async () => {
    const { reader, target } = await reading();
    const first = await reader.entries(target, STATE_ID, TREE_ROOT, '/', 0);
    expect(first.entries.map((entry) => entry.name)).toEqual(['a.txt']);
    expect(listDir.mock.calls.map((call) => call[2])).toEqual([TREE_ROOT]);
    await vi.waitFor(() => expect(walkState).toHaveBeenCalledTimes(1));
    await walkState.mock.results[0]!.value;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const sub = await reader.entries(target, STATE_ID, TREE_ROOT, '/sub', 0);
    expect(sub.entries.map((entry) => entry.name)).toEqual(['b.txt']);
    expect(listDir.mock.calls.map((call) => call[2])).toEqual([TREE_ROOT]);
    expect(walkState).toHaveBeenCalledTimes(1);
  });

  describe('a walk in the background', () => {
    let release: () => void;
    let signals: AbortSignal[];

    /** A walk that holds until the test releases it, and keeps its signal. */
    async function walking(): Promise<ProgramCore> {
      signals = [];
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const made = await reading();
      walkState.mockImplementation(async (_repo, _id, _onNode, signal) => {
        signals.push(signal!);
        await held;
        return { stopped: true };
      });
      await made.reader.entries(made.target, STATE_ID, TREE_ROOT, '/', 0);
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      expect(signals[0]!.aborted).toBe(false);
      return made.core;
    }

    afterEach(() => release());

    it('ends when another destination is opened', async () => {
      const walker = await walking();
      await walker.open(request(folder('Anderes')));
      expect(signals[0]!.aborted).toBe(true);
    });

    it('ends when the program quits', async () => {
      const walker = await walking();
      expect(walker.quit()).toBe(true);
      expect(signals[0]!.aborted).toBe(true);
    });

    it('ends when the program stops, and the stop does not wait for it', async () => {
      const walker = await walking();
      const began = Date.now();
      expect(await walker.stop(500)).toBe(true);
      expect(Date.now() - began).toBeLessThan(500);
      expect(signals[0]!.aborted).toBe(true);
    });
  });
});
