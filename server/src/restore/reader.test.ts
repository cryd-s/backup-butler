import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirListing, DumpCall, RepoAccess, ResticClient, SnapshotInfo, TreeEntry } from '../restic/client.ts';
import { LIMITS, STATES_CACHE_MS, testLimits, type Limits } from '../limits.ts';
import { ResticError } from '../restic/client.ts';
import { entriesPage } from './browse.ts';
import { STATE_INDEX_RETRY_MS } from './caps.ts';
import { StateIndex } from '../app-restore/state-index.ts';
import { StateNotFoundError, StateRootError, StateUnsupportedError, TargetUnreachableError } from './errors.ts';
import { ReadGate, TargetBusyError } from './gate.ts';
import { stateOf, stateRootOf, StateReader, type ReadTarget, type StateReaderDeps } from './reader.ts';
import { tarOf, type TarOfEntry } from './tar-tools.test-helper.ts';
import { CHANGED_NAMES_FILE } from './windows-zip.ts';
import { zipEntries } from './zip-tools.test-helper.ts';

// The reader alone: an imitation of restic, a real gate, no database.

const TARGET: ReadTarget = { id: 'ziel-1', kind: 'local' };
const ID1 = '1'.repeat(64);
const ID2 = '2'.repeat(64);
const ID3 = '3'.repeat(64);
const ROOT = '/mnt/user/Dokumente';
const V = 'Vertr\u00e4ge';
const TAGS = ['kind-folder', 'item-f1'];

const state = (id: string, host: string, time: string, tags = [...TAGS, 'name-x'], paths = [ROOT]): SnapshotInfo =>
  ({ id, time, host, tags, paths, summary: null });

const LISTINGS: Record<string, DirListing> = {
  [ROOT]: {
    found: true, truncated: false,
    entries: [
      { name: V, type: 'dir', size: null, mtime: '2026-11-01T03:00:00Z' },
      { name: 'a.txt', type: 'file', size: 3, mtime: '2026-11-01T03:00:00Z' },
    ],
  },
  [`${ROOT}/${V}`]: { found: true, truncated: false, entries: [{ name: 'Miete.pdf', type: 'file', size: 5, mtime: '2026-11-01T03:00:00Z' }] },
};

const TREE: TreeEntry[] = [
  { path: `/${V}`, name: V, type: 'dir', size: null, mtime: '2026-11-01T03:00:00Z' },
  { path: `/${V}/Miete.pdf`, name: 'Miete.pdf', type: 'file', size: 5, mtime: '2026-11-01T03:00:00Z' },
  { path: '/a.txt', name: 'a.txt', type: 'file', size: 3, mtime: '2026-11-01T03:00:00Z' },
];

/** A download whose end the test decides. */
function heldDump(): DumpCall & { end(how: 'ok' | Error): void } {
  const stream = new PassThrough();
  const ended = Promise.withResolvers<'ok' | Error>();
  const done = ended.promise.then((how) => {
    if (how !== 'ok') throw how;
    stream.end();
  });
  done.catch(() => stream.destroy());
  return { stream, done, end: (how) => ended.resolve(how) };
}

/** restic's tar of `entries`: the stream ends with the tar, restic ends once its last byte was read (restic's order). */
function tarDump(entries: readonly TarOfEntry[]): DumpCall {
  const stream = new PassThrough();
  const done = new Promise<void>((resolve, reject) => {
    stream.once('end', () => resolve());
    stream.once('close', () => reject(new ResticError('dump', 'cancelled', null, '')));
  });
  done.catch(() => {});
  stream.end(tarOf(entries));
  return { stream, done };
}

/** restic as the reader needs it: two states of the folder f1 (by two hosts) and one of another folder. */
function fakeRestic() {
  const dumps: ReturnType<typeof heldDump>[] = [];
  const restic = {
    listStates: vi.fn<ResticClient['listStates']>(async () => [
      state(ID1, 'pc', '2026-11-02T03:00:00Z'),
      state(ID2, 'server', '2026-11-01T03:00:00Z'),
      state(ID3, 'server', '2026-11-01T03:00:00Z', ['kind-folder', 'item-f2']),
    ]),
    listDir: vi.fn<ResticClient['listDir']>(async (_repo, _id, treePath) => LISTINGS[treePath] ?? { found: false, entries: [], truncated: false }),
    walkTree: vi.fn<ResticClient['walkTree']>(async (_repo, _id, _root, onEntry) => {
      for (const entry of TREE) if (!onEntry(entry)) return { stopped: true };
      return { stopped: false };
    }),
    dump: vi.fn<ResticClient['dump']>(() => {
      const call = heldDump();
      dumps.push(call);
      return call;
    }),
    dumpZip: vi.fn<ResticClient['dumpZip']>(() => {
      const call = heldDump();
      dumps.push(call);
      return call;
    }),
    dumpTar: vi.fn<ResticClient['dumpTar']>(() => tarDump([{ name: `${V}/Miete.pdf`, kind: 'file', content: Buffer.from('miete') }])),
  };
  return { restic, dumps };
}

function gateOf(readsPerTarget = 2, waitMs = 200): ReadGate {
  return new ReadGate({ drainMs: 20, waitMs, abortWaitMs: 15_000, readsPerTarget: () => readsPerTarget });
}

const access = (target: ReadTarget): RepoAccess => ({ location: `/ziele/${target.id}`, passwordFile: '/geheim/passwort' });

function readerOf(over: Partial<StateReaderDeps> & Pick<StateReaderDeps, 'restic'>): StateReader {
  return new StateReader({ gate: gateOf(), access, reachable: async () => ({ reachable: true }), ...over });
}

const all = { tags: TAGS, shown: (states: SnapshotInfo[]) => states };

describe('StateReader', () => {
  it('lists, pages, searches and opens a download without a database', async () => {
    const { restic, dumps } = fakeRestic();
    const gate = gateOf(1, 50);
    const reachable = vi.fn<StateReaderDeps['reachable']>(async () => ({ reachable: true }));
    const reader = readerOf({ restic, gate, reachable });

    const list = await reader.list(TARGET, 'f1', all, { fresh: false });
    expect(list.map((s) => s.id)).toEqual([ID1, ID2]);
    expect(restic.listStates).toHaveBeenCalledTimes(1);
    expect(restic.listStates).toHaveBeenCalledWith(access(TARGET), TAGS, expect.any(AbortSignal));
    expect((await reader.list(TARGET, 'f1', all, { fresh: false })).map((s) => s.id)).toEqual([ID1, ID2]);
    expect(restic.listStates).toHaveBeenCalledTimes(1);
    expect(reader.cached(TARGET.id, 'f1')?.map((s) => s.id)).toEqual([ID1, ID2]);
    expect(reader.cached(TARGET.id, 'f2')).toBeUndefined();
    expect(reader.cached('anderes-ziel', 'f1')).toBeUndefined();

    const { treeRoot } = stateOf(list, ID1);
    expect(treeRoot).toBe(ROOT);
    const page = await reader.entries(TARGET, ID1, treeRoot, '/', 0);
    expect(page).toEqual(entriesPage(LISTINGS[ROOT]!, '/', 0));
    expect(page.total).toBe(2);
    expect((await reader.entries(TARGET, ID1, treeRoot, `/${V}`, 0)).entries.map((e) => e.name)).toEqual(['Miete.pdf']);

    expect(await reader.search(TARGET, ID1, treeRoot, 'ver')).toEqual({
      matches: [{ path: `/${V}`, type: 'dir', size: null, mtime: '2026-11-01T03:00:00Z' }], truncated: false,
    });

    const signal = new AbortController().signal;
    const opened = await reader.openDownload(TARGET, ID1, treeRoot, `/${V}`, 'Dokumente', signal);
    expect(opened).toMatchObject({ zip: true, name: `${V}.zip` });
    expect(restic.dumpZip).toHaveBeenCalledWith(access(TARGET), ID1, ROOT, `/${V}`, LIMITS.downloadSilenceMs, opened.lease.signal);
    // The download holds the one place of the gate until the caller leaves it, once restic ended.
    await expect(reader.list(TARGET, 'f1', all, { fresh: true })).rejects.toBeInstanceOf(TargetBusyError);
    dumps[0]!.end('ok');
    await opened.call.done;
    opened.lease.leave();
    expect(await reader.list(TARGET, 'f1', all, { fresh: true })).toHaveLength(2);

    // A file goes to dump, the root of the folder as a ZIP with its name, from the folder above it.
    const file = await reader.openDownload(TARGET, ID1, treeRoot, '/a.txt', 'Dokumente', signal);
    expect(file).toMatchObject({ zip: false, name: 'a.txt' });
    expect(restic.dump).toHaveBeenCalledWith(access(TARGET), ID1, `${ROOT}/a.txt`, LIMITS.downloadSilenceMs, file.lease.signal);
    file.lease.leave();
    const whole = await reader.openDownload(TARGET, ID1, treeRoot, '/', 'Dokumente', signal);
    expect(whole).toMatchObject({ zip: true, name: 'Dokumente.zip' });
    expect(restic.dumpZip).toHaveBeenLastCalledWith(access(TARGET), ID1, '/mnt/user', '/Dokumente', LIMITS.downloadSilenceMs, whole.lease.signal);
    whole.lease.leave();
    // Every read asked the target first.
    expect(reachable).toHaveBeenCalled();
    for (const [given] of reachable.mock.calls) expect(given).toBe(TARGET);
  });

  it('takes a state from the list by its id', () => {
    const list = [state(ID1, 'pc', '2026-11-02T03:00:00Z'), state(ID2, 'pc', '2026-11-01T03:00:00Z', TAGS, [ROOT, '/mnt/user/Mehr'])];
    expect(stateOf(list, ID1)).toEqual({ ...list[0], treeRoot: ROOT });
    expect(() => stateOf(list, ID2)).toThrow(StateUnsupportedError);
    expect(() => stateOf(list, ID3)).toThrow(StateNotFoundError);
  });

  it('stateOf for a folder is unchanged; stateRootOf takes a multi-path state at the root\'s full path', () => {
    const multi = state(ID2, 'pc', '2026-11-01T03:00:00Z', ['kind-docker', 'item-c1'], [ROOT, '/mnt/user/appdata/x.conf', '/dev/shm/unraid-backup/container/n']);
    expect(stateRootOf(multi, '/mnt/user/appdata/x.conf')).toEqual({ treeRoot: '/mnt/user/appdata/x.conf' });
    expect(stateRootOf(multi, ROOT)).toEqual({ treeRoot: ROOT });
    expect(() => stateRootOf(multi, '/mnt/user/anderswo')).toThrow(StateRootError);
    expect(() => stateRootOf(multi, '/mnt/user/anderswo')).toThrow(StateUnsupportedError);
    expect(() => stateOf([multi], ID2)).toThrow(StateUnsupportedError);
  });

  it('answers a fresh list unfiltered and keeps the shown one', async () => {
    const { restic } = fakeRestic();
    const reader = readerOf({ restic });
    const ofServer = { tags: TAGS, shown: (states: SnapshotInfo[]) => states.filter((s) => s.host === 'server') };
    // Only states with every tag; fresh: of every host.
    const fresh = await reader.list(TARGET, 'f1', ofServer, { fresh: true });
    expect(fresh.map((s) => s.id)).toEqual([ID1, ID2]);
    expect(reader.cached(TARGET.id, 'f1')?.map((s) => s.id)).toEqual([ID2]);
    // The cache keeps its own list: what the caller does with the fresh one changes nothing there.
    fresh.length = 0;
    expect((await reader.list(TARGET, 'f1', ofServer, { fresh: false })).map((s) => s.id)).toEqual([ID2]);
    expect(restic.listStates).toHaveBeenCalledTimes(1);
    // A fresh list reads again, even with a list in the cache.
    expect(await reader.list(TARGET, 'f1', ofServer, { fresh: true })).toHaveLength(2);
    expect(restic.listStates).toHaveBeenCalledTimes(2);
  });

  it('keeps no list that was read across dropLists', async () => {
    const { restic } = fakeRestic();
    const real = restic.listStates.getMockImplementation()!;
    const release = Promise.withResolvers<void>();
    restic.listStates.mockImplementationOnce(async (...args) => {
      const states = await real(...args);
      await release.promise;
      return states;
    });
    const reader = readerOf({ restic });
    const reading = reader.list(TARGET, 'f1', all, { fresh: false });
    await vi.waitFor(() => expect(restic.listStates).toHaveBeenCalledTimes(1));
    reader.dropLists();
    release.resolve();
    expect(await reading).toHaveLength(2);
    expect(reader.cached(TARGET.id, 'f1')).toBeUndefined();
    await reader.list(TARGET, 'f1', all, { fresh: false });
    expect(restic.listStates).toHaveBeenCalledTimes(2);
    // A list read after it is kept again, until the next dropLists.
    expect(reader.cached(TARGET.id, 'f1')).toHaveLength(2);
    reader.dropLists();
    expect(reader.cached(TARGET.id, 'f1')).toBeUndefined();
  });

  it('reads several lists under one lease, so that a closing gate waits for the request as a whole', async () => {
    const { restic } = fakeRestic();
    // One place at the gate: a second lease of the same request would wait for the first one.
    const gate = gateOf(1, 200);
    const enter = vi.spyOn(gate, 'enter');
    const reader = readerOf({ restic, gate });
    const ofServer = { tags: TAGS, shown: (states: SnapshotInfo[]) => states.filter((s) => s.host === 'server') };
    const [first, second] = await reader.lists(TARGET, [{ key: 'f1', ...all }, { key: 'f2', ...ofServer }], { fresh: false });
    expect(first!.map((s) => s.id)).toEqual([ID1, ID2]);
    expect(second!.map((s) => s.id)).toEqual([ID2]);
    expect(enter).toHaveBeenCalledTimes(1);
    expect(restic.listStates).toHaveBeenCalledTimes(2);
    // Each is kept under its own key, as list() keeps it, and is answered from there.
    expect(reader.cached(TARGET.id, 'f1')).toHaveLength(2);
    expect(reader.cached(TARGET.id, 'f2')).toHaveLength(1);
    expect((await reader.list(TARGET, 'f2', ofServer, { fresh: false })).map((s) => s.id)).toEqual([ID2]);
    await reader.lists(TARGET, [{ key: 'f1', ...all }, { key: 'f2', ...ofServer }], { fresh: false });
    expect(restic.listStates).toHaveBeenCalledTimes(2);
    // Etappe 13 (B3): lists that are all kept take no place at the gate.
    expect(enter).toHaveBeenCalledTimes(1);
    // One of them must be read: the request takes its one place for all of them.
    reader.dropLists();
    await reader.list(TARGET, 'f1', all, { fresh: false });
    expect(enter).toHaveBeenCalledTimes(2);
    await reader.lists(TARGET, [{ key: 'f1', ...all }, { key: 'f2', ...ofServer }], { fresh: false });
    expect(enter).toHaveBeenCalledTimes(3);
    expect(restic.listStates).toHaveBeenCalledTimes(4);
  });

  // Etappe 13 (B3): what is kept needs no place at the target.
  it('answers a kept list and a kept folder without the gate, while it is full and while it is closed', async () => {
    const { restic } = fakeRestic();
    const gate = gateOf(1, 50);
    const reachable = vi.fn<StateReaderDeps['reachable']>(async () => ({ reachable: true }));
    const reader = readerOf({ restic, gate, reachable });
    await reader.list(TARGET, 'f1', all, { fresh: false });
    await reader.entries(TARGET, ID1, ROOT, '/', 0);
    const enter = vi.spyOn(gate, 'enter');
    reachable.mockClear();
    const kept = async (): Promise<void> => {
      expect((await reader.list(TARGET, 'f1', all, { fresh: false })).map((s) => s.id)).toEqual([ID1, ID2]);
      expect((await reader.lists(TARGET, [{ key: 'f1', ...all }], { fresh: false }))[0]).toHaveLength(2);
      expect(await reader.entries(TARGET, ID1, ROOT, '/', 0)).toEqual(entriesPage(LISTINGS[ROOT]!, '/', 0));
      expect(await reader.typeAt(TARGET, ID1, ROOT)).toBe('dir');
    };

    // Every place taken: what is kept answers at once, a read at the target waits and is turned away.
    const held = await gate.enter(TARGET.id);
    enter.mockClear();
    await kept();
    expect(enter).not.toHaveBeenCalled();
    await expect(reader.entries(TARGET, ID1, ROOT, `/${V}`, 0)).rejects.toBeInstanceOf(TargetBusyError);
    await expect(reader.list(TARGET, 'f1', all, { fresh: true })).rejects.toBeInstanceOf(TargetBusyError);
    held.leave();

    // The gate closed: the same.
    await gate.close(TARGET.id);
    try {
      enter.mockClear();
      await kept();
      expect(enter).not.toHaveBeenCalled();
      await expect(reader.entries(TARGET, ID1, ROOT, `/${V}`, 0)).rejects.toBeInstanceOf(TargetBusyError);
    } finally {
      gate.open(TARGET.id);
    }
    expect(reachable).not.toHaveBeenCalled();
    expect(restic.listStates).toHaveBeenCalledTimes(1);
    expect(restic.listDir).toHaveBeenCalledTimes(1);
  });

  it('keeps a list for listsTtlMs, else for STATES_CACHE_MS', async () => {
    let clock = 0;
    const { restic } = fakeRestic();
    const reader = readerOf({ restic, now: () => clock });
    await reader.list(TARGET, 'f1', all, { fresh: false });
    clock += STATES_CACHE_MS;
    await reader.list(TARGET, 'f1', all, { fresh: false });
    expect(restic.listStates).toHaveBeenCalledTimes(2);

    const longer = readerOf({ restic, now: () => clock, listsTtlMs: 600_000 });
    await longer.list(TARGET, 'f1', all, { fresh: false });
    clock += 599_999;
    await longer.list(TARGET, 'f1', all, { fresh: false });
    expect(restic.listStates).toHaveBeenCalledTimes(3);
    clock += 1;
    await longer.list(TARGET, 'f1', all, { fresh: false });
    expect(restic.listStates).toHaveBeenCalledTimes(4);
  });

  it('answers target_busy to a read whose lease the gate aborted', async () => {
    const { restic } = fakeRestic();
    // As restic: runs until it is aborted, then ends as cancelled.
    restic.walkTree.mockImplementation((_repo, _id, _root, _onEntry, signal) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(new ResticError('ls', 'cancelled', null, '')), { once: true });
    }));
    const gate = gateOf();
    const reader = readerOf({ restic, gate });
    const reading = reader.search(TARGET, ID1, ROOT, 'miete').then((answer) => ({ answer }), (err: unknown) => err);
    await vi.waitFor(() => expect(restic.walkTree).toHaveBeenCalled());
    await gate.close(TARGET.id);
    gate.open(TARGET.id);
    const error = await reading;
    expect(error).toBeInstanceOf(TargetBusyError);
    expect(error).not.toBeInstanceOf(ResticError);
  });

  it('holds one lease per request when it opens a download', async () => {
    const { restic, dumps } = fakeRestic();
    const gate = gateOf(1, 200);
    const enter = vi.spyOn(gate, 'enter');
    const reader = readerOf({ restic, gate });
    // The listing of the folder above takes the one place and leaves it; only then the download takes it.
    const opened = await reader.openDownload(TARGET, ID1, ROOT, `/${V}/Miete.pdf`, 'Dokumente', new AbortController().signal);
    expect(opened).toMatchObject({ zip: false, name: 'Miete.pdf' });
    expect(restic.listDir).toHaveBeenCalledWith(access(TARGET), ID1, `${ROOT}/${V}`, expect.any(Number), expect.any(AbortSignal));
    expect(enter).toHaveBeenCalledTimes(2);
    dumps[0]!.end('ok');
    await opened.call.done;
    opened.lease.leave();
    // A missing entry: no download, and no place kept.
    const before = restic.dump.mock.calls.length;
    await expect(reader.openDownload(TARGET, ID1, ROOT, '/fehlt.txt', 'Dokumente', new AbortController().signal))
      .rejects.toMatchObject({ name: 'StatePathNotFoundError' });
    expect(restic.dump).toHaveBeenCalledTimes(before);
    expect(await reader.entries(TARGET, ID1, ROOT, '/', 0)).toMatchObject({ total: 2 });
  });

  it('throws TargetUnreachableError from reachable when the target does not answer', async () => {
    const { restic } = fakeRestic();
    const reachable = vi.fn<StateReaderDeps['reachable']>(async () => ({ reachable: false }));
    const reader = readerOf({ restic, reachable });
    const error = await reader.list(TARGET, 'f1', all, { fresh: false }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TargetUnreachableError);
    expect(error).toMatchObject({ message: 'target_unreachable' });
    expect(reachable).toHaveBeenCalledWith(TARGET, expect.any(AbortSignal));

    // Its limit struck: target_timed_out with the time.
    reachable.mockResolvedValue({ reachable: false, timedOutAfterMs: 60_000 });
    const timed = await reader.atGate(TARGET, undefined, (lease) => reader.reachable(TARGET, lease)).catch((err: unknown) => err);
    expect(timed).toBeInstanceOf(TargetUnreachableError);
    expect(timed).toMatchObject({ message: 'target_timed_out', timedOutAfterMs: 60_000 });

    // An error of the check itself is passed on as it is.
    class OtherTarget extends Error {}
    reachable.mockRejectedValue(new OtherTarget('other_target'));
    await expect(reader.search(TARGET, ID1, ROOT, 'miete')).rejects.toBeInstanceOf(OtherTarget);

    // A check that does not answer is given up when the lease aborts: the gate's reason, target_busy.
    reachable.mockImplementation(() => new Promise(() => {}));
    const gate = gateOf();
    const hanging = readerOf({ restic, gate, reachable });
    const reading = hanging.entries(TARGET, ID1, ROOT, '/', 0).catch((err: unknown) => err);
    await vi.waitFor(() => expect(reachable).toHaveBeenCalledTimes(4));
    await gate.close(TARGET.id);
    gate.open(TARGET.id);
    expect(await reading).toBeInstanceOf(TargetBusyError);
    for (const call of [restic.listStates, restic.listDir, restic.walkTree, restic.dump, restic.dumpZip, restic.dumpTar]) {
      expect(call).not.toHaveBeenCalled();
    }
  });

  // A rejection nobody handles ends the process (Node's default): vitest fails the run on one.
  it('answers the reason, and leaves no rejection unhandled, when reachable is called on a lease already aborted', async () => {
    const { restic } = fakeRestic();
    // As the app's check: given up at once on an aborted signal, with a rejection of its own.
    // A plain function, no vi.fn: a mock attaches its own handler to the promise it returns (settledResults).
    let checks = 0;
    const reachable: StateReaderDeps['reachable'] = () => {
      checks++;
      return Promise.reject(new Error('aufgegeben'));
    };
    const reader = readerOf({ restic, reachable });
    const reason = new TargetBusyError(TARGET.id);
    const lease = { signal: AbortSignal.abort(reason), leave: () => {} };
    await expect(reader.reachable(TARGET, lease)).rejects.toBe(reason);
    await expect(reader.call(TARGET, lease, 'listDir', async () => 'nie')).rejects.toBe(reason);
    expect(checks).toBe(2);
    // Time for an unhandled rejection to be reported.
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('leaves no rejection unhandled when the check fails after the lease aborted', async () => {
    const { restic } = fakeRestic();
    const check = Promise.withResolvers<{ reachable: boolean }>();
    const reachable: StateReaderDeps['reachable'] = () => check.promise;
    const reader = readerOf({ restic, reachable });
    const abort = new AbortController();
    const lease = { signal: abort.signal, leave: () => {} };
    const reading = reader.reachable(TARGET, lease).catch((err: unknown) => err);
    const reason = new TargetBusyError(TARGET.id);
    abort.abort(reason);
    expect(await reading).toBe(reason);
    // The check given up on fails afterwards.
    check.reject(new Error('zu spät'));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
});

/** State ID1 as `ls --recursive` prints the whole of it: what LISTINGS and TREE show, below its parents. */
const NODES: TreeEntry[] = [
  { path: '/mnt', name: 'mnt', type: 'dir', size: null, mtime: '2026-11-01T03:00:00Z' },
  { path: '/mnt/user', name: 'user', type: 'dir', size: null, mtime: '2026-11-01T03:00:00Z' },
  { path: ROOT, name: 'Dokumente', type: 'dir', size: null, mtime: '2026-11-01T03:00:00Z' },
  ...TREE.map((entry) => ({ ...entry, path: `${ROOT}${entry.path}` })),
];

describe('StateReader with the index of states (Etappe 13, B5 and B6)', () => {
  let tmp: string;
  let index: StateIndex;
  let clock: number;
  let lines: string[];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-reader-index-'));
    clock = 1_000_000;
    lines = [];
    index = StateIndex.open(path.join(tmp, 'index.db'), { now: () => clock });
  });

  afterEach(() => {
    index.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** fakeRestic with walkState over NODES; `held` keeps the walk open until it is resolved. */
  function walking(held?: Promise<void>) {
    const fake = fakeRestic();
    const walkState = vi.fn<ResticClient['walkState']>(async (_repo, _id, onNode) => {
      for (const node of NODES) if (!onNode(node)) return { stopped: true };
      await held;
      return { stopped: false };
    });
    return { ...fake, restic: { ...fake.restic, walkState } };
  }

  function indexed(over: Partial<StateReaderDeps> & Pick<StateReaderDeps, 'restic'>): StateReader {
    return readerOf({ index, now: () => clock, log: (line) => lines.push(line), ...over });
  }

  it('answers a folder from the index without restic, without the gate and without a check', async () => {
    const writer = index.begin(TARGET.id, ID1)!;
    for (const node of NODES) writer.add(node);
    writer.finish();
    const { restic } = walking();
    const gate = gateOf(1, 50);
    const enter = vi.spyOn(gate, 'enter');
    const reachable = vi.fn<StateReaderDeps['reachable']>(async () => ({ reachable: true }));
    const reader = indexed({ restic, gate, reachable });
    await gate.close(TARGET.id);
    try {
      expect(await reader.entries(TARGET, ID1, ROOT, '/', 0)).toEqual(entriesPage(LISTINGS[ROOT]!, '/', 0));
      expect(await reader.entries(TARGET, ID1, ROOT, `/${V}`, 0)).toEqual(entriesPage(LISTINGS[`${ROOT}/${V}`]!, `/${V}`, 0));
      // The state is complete: a folder it does not have is not found, without restic.
      await expect(reader.entries(TARGET, ID1, ROOT, '/fehlt', 0)).rejects.toMatchObject({ name: 'StatePathNotFoundError' });
      expect(await reader.typeAt(TARGET, ID1, `${ROOT}/a.txt`)).toBe('file');
      // The search too: what searchState answers over restic's walk.
      expect(await reader.search(TARGET, ID1, ROOT, 'ver')).toEqual({
        matches: [{ path: `/${V}`, type: 'dir', size: null, mtime: '2026-11-01T03:00:00Z' }], truncated: false,
      });
    } finally {
      gate.open(TARGET.id);
    }
    expect(enter).not.toHaveBeenCalled();
    expect(reachable).not.toHaveBeenCalled();
    for (const call of [restic.listDir, restic.walkTree, restic.walkState]) expect(call).not.toHaveBeenCalled();
  });

  it('starts one walk for an unknown state beside the direct read, and none for a second folder or request', async () => {
    const release = Promise.withResolvers<void>();
    const { restic } = walking(release.promise);
    const gate = gateOf(1, 200);
    const enter = vi.spyOn(gate, 'enter');
    const background = vi.spyOn(gate, 'enterBackground');
    const of = vi.fn((call: Parameters<Limits['of']>[0], kind: Parameters<Limits['of']>[1]) => LIMITS.of(call, kind));
    const reachable = vi.fn<StateReaderDeps['reachable']>(async () => ({ reachable: true }));
    const reader = indexed({ restic, gate, reachable, limits: testLimits({ of }) });
    // Two browsers open the same state at once.
    const [one, two] = await Promise.all([reader.entries(TARGET, ID1, ROOT, '/', 0), reader.entries(TARGET, ID1, ROOT, '/', 0)]);
    expect(one).toEqual(entriesPage(LISTINGS[ROOT]!, '/', 0));
    expect(two).toEqual(one);
    await vi.waitFor(() => expect(restic.walkState).toHaveBeenCalledTimes(1));
    expect(restic.walkState).toHaveBeenCalledWith(access(TARGET), ID1, expect.any(Function), expect.any(AbortSignal));
    expect(of).toHaveBeenCalledWith('search', 'local');
    expect(index.status(TARGET.id, ID1)).toBe('building');
    // The walk holds the place in the background, not a place of a read: the reads came in one after another, and the
    // second found the folder the first had read.
    expect(enter).toHaveBeenCalledTimes(2);
    expect(restic.listDir).toHaveBeenCalledTimes(1);
    expect(await reader.entries(TARGET, ID1, ROOT, '/gibt-es-nicht', 0).catch((err: unknown) => err)).toMatchObject({ name: 'StatePathNotFoundError' });
    expect(restic.walkState).toHaveBeenCalledTimes(1);
    expect(restic.listDir).toHaveBeenCalledTimes(2);
    // A folder the walk has left is answered from the index already.
    expect(await reader.entries(TARGET, ID1, ROOT, `/${V}`, 0)).toEqual(entriesPage(LISTINGS[`${ROOT}/${V}`]!, `/${V}`, 0));
    expect(restic.listDir).toHaveBeenCalledTimes(2);
    release.resolve();
    await vi.waitFor(() => expect(index.status(TARGET.id, ID1)).toBe('complete'));
    // The walk checked the target once (besides the two direct reads), and left its place.
    expect(reachable).toHaveBeenCalledTimes(3);
    const free = gate.enterBackground(TARGET.id);
    expect(free).not.toBeNull();
    free!.leave();
    expect(background).toHaveBeenCalledTimes(2);
    await expect(reader.entries(TARGET, ID1, ROOT, '/fehlt', 0)).rejects.toMatchObject({ name: 'StatePathNotFoundError' });
    expect(restic.listDir).toHaveBeenCalledTimes(2);
    expect(restic.walkState).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
  });

  it('tries a failed walk again only after STATE_INDEX_RETRY_MS; no error of it reaches a request', async () => {
    const { restic } = walking();
    restic.walkState.mockRejectedValue(new ResticError('ls', 'other', 1, 'Fatal: geheimer Text von restic'));
    const reader = indexed({ restic });
    const unknown = (): Promise<unknown> => reader.entries(TARGET, ID1, ROOT, '/fehlt', 0).catch((err: unknown) => err);
    expect(await unknown()).toMatchObject({ name: 'StatePathNotFoundError' });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toBe('Liste der Dateien eines Stands nicht gelesen: other');
    expect(index.status(TARGET.id, ID1)).toBeNull();
    clock += STATE_INDEX_RETRY_MS - 1;
    await unknown();
    expect(restic.walkState).toHaveBeenCalledTimes(1);
    clock += 1;
    await unknown();
    expect(restic.walkState).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    // A walk the gate cannot take (closed) is not tried, and so not held back for a minute.
    const gate = gateOf();
    const closedReader = indexed({ restic, gate });
    restic.walkState.mockClear();
    await gate.close(TARGET.id);
    await expect(closedReader.entries(TARGET, ID1, ROOT, '/', 0)).rejects.toBeInstanceOf(TargetBusyError);
    gate.open(TARGET.id);
    expect(restic.walkState).not.toHaveBeenCalled();
    await closedReader.entries(TARGET, ID1, ROOT, '/', 0);
    expect(restic.walkState).toHaveBeenCalledTimes(1);
    for (const line of lines) expect(line).not.toContain('geheim');
  });

  it('abandons a walk the gate ends, and keeps a too big state from being walked again', async () => {
    const release = Promise.withResolvers<void>();
    const { restic } = walking(release.promise);
    // As restic: a walk the signal aborts ends as cancelled.
    restic.walkState.mockImplementation((_repo, _id, onNode, signal) => new Promise((_resolve, reject) => {
      for (const node of NODES.slice(0, 4)) onNode(node);
      signal!.addEventListener('abort', () => reject(new ResticError('ls', 'cancelled', null, '')), { once: true });
    }));
    const gate = gateOf();
    const reader = indexed({ restic, gate });
    await reader.entries(TARGET, ID1, ROOT, '/', 0);
    await vi.waitFor(() => expect(restic.walkState).toHaveBeenCalledTimes(1));
    expect(index.status(TARGET.id, ID1)).toBe('building');
    await gate.close(TARGET.id);
    gate.open(TARGET.id);
    await vi.waitFor(() => expect(index.status(TARGET.id, ID1)).toBeNull());
    expect(lines).toEqual(['Liste der Dateien eines Stands nicht gelesen: cancelled']);

    const small = StateIndex.open(path.join(tmp, 'klein.db'), { now: () => clock, entriesMax: 2 });
    try {
      const big = walking();
      const bigReader = indexed({ restic: big.restic, index: small });
      await bigReader.entries(TARGET, ID1, ROOT, '/', 0);
      await vi.waitFor(() => expect(small.status(TARGET.id, ID1)).toBe('too_big'));
      clock += STATE_INDEX_RETRY_MS;
      await bigReader.entries(TARGET, ID1, ROOT, `/${V}`, 0);
      expect(big.restic.walkState).toHaveBeenCalledTimes(1);
      expect(big.restic.listDir).toHaveBeenCalledTimes(2);
    } finally {
      small.close();
    }
  });

  // Found by the review of stage 13: a list written as complete stays for good, so a walk ended from outside is never
  // complete, whatever its restic answered.
  it('does not finish a walk the gate ended, also when the walk answers as read', async () => {
    const { restic } = walking();
    restic.walkState.mockImplementation((_repo, _id, onNode, signal) => new Promise((resolve) => {
      for (const node of NODES.slice(0, 4)) onNode(node);
      signal!.addEventListener('abort', () => resolve({ stopped: false }), { once: true });
    }));
    const gate = gateOf();
    const reader = indexed({ restic, gate });
    await reader.entries(TARGET, ID1, ROOT, '/', 0);
    await vi.waitFor(() => expect(restic.walkState).toHaveBeenCalledTimes(1));
    expect(index.status(TARGET.id, ID1)).toBe('building');
    await gate.close(TARGET.id);
    gate.open(TARGET.id);
    await vi.waitFor(() => expect(index.status(TARGET.id, ID1)).not.toBe('building'));
    expect(index.status(TARGET.id, ID1)).toBeNull();
    expect(lines).toEqual(['Liste der Dateien eines Stands nicht gelesen: cancelled']);
  });

  // Found by the review of stage 13: B1 trusts a check for a while. A read that fails in that while asks the target
  // itself, so that a target that went away answers as not reachable and not with restic's error.
  it('asks the target itself after a failed read: gone is not reachable, there is restic\'s error', async () => {
    const fake = fakeRestic();
    fake.restic.listDir.mockRejectedValue(new ResticError('ls', 'other', 1, ''));
    const recheck = vi.fn<NonNullable<StateReaderDeps['recheck']>>(async () => ({ reachable: false, timedOutAfterMs: 4000 }));
    const reader = readerOf({ restic: fake.restic, recheck });
    const gone = await reader.entries(TARGET, ID1, ROOT, '/', 0).catch((err: unknown) => err);
    expect(gone).toBeInstanceOf(TargetUnreachableError);
    expect(gone).toMatchObject({ timedOutAfterMs: 4000 });
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(recheck.mock.calls[0]![0]).toBe(TARGET);

    recheck.mockResolvedValue({ reachable: true });
    await expect(reader.entries(TARGET, ID1, ROOT, '/', 0)).rejects.toMatchObject({ name: 'ResticError', kind: 'other' });
    expect(recheck).toHaveBeenCalledTimes(2);

    // A limit that struck and a read the gate ended say what they are, without asking the target.
    fake.restic.listDir.mockRejectedValue(new ResticError('ls', 'timed_out', null, '', 5000));
    await expect(reader.entries(TARGET, ID1, ROOT, '/', 0)).rejects.toMatchObject({ kind: 'timed_out' });
    expect(recheck).toHaveBeenCalledTimes(2);

    // Without it (the program) nothing changes.
    const plain = readerOf({ restic: fake.restic });
    fake.restic.listDir.mockRejectedValue(new ResticError('ls', 'other', 1, ''));
    await expect(plain.entries(TARGET, ID1, ROOT, '/', 0)).rejects.toMatchObject({ name: 'ResticError', kind: 'other' });
  });

  it('searches over restic and starts the walk while the state is not complete', async () => {
    const release = Promise.withResolvers<void>();
    const { restic } = walking(release.promise);
    const reader = indexed({ restic });
    expect(await reader.search(TARGET, ID1, ROOT, 'miete')).toEqual({
      matches: [{ path: `/${V}/Miete.pdf`, type: 'file', size: 5, mtime: '2026-11-01T03:00:00Z' }], truncated: false,
    });
    expect(restic.walkTree).toHaveBeenCalledTimes(1);
    expect(restic.walkState).toHaveBeenCalledTimes(1);
    release.resolve();
    await vi.waitFor(() => expect(index.status(TARGET.id, ID1)).toBe('complete'));
    expect(await reader.search(TARGET, ID1, ROOT, 'miete')).toEqual({
      matches: [{ path: `/${V}/Miete.pdf`, type: 'file', size: 5, mtime: '2026-11-01T03:00:00Z' }], truncated: false,
    });
    expect(restic.walkTree).toHaveBeenCalledTimes(1);
  });

  it('changes nothing without an index, also with a restic that could walk', async () => {
    const { restic } = walking();
    const reader = readerOf({ restic });
    await reader.entries(TARGET, ID1, ROOT, '/', 0);
    await reader.search(TARGET, ID1, ROOT, 'miete');
    expect(restic.walkState).not.toHaveBeenCalled();
    expect(restic.walkTree).toHaveBeenCalledTimes(1);
  });
});

describe('StateReader, a download with names for Windows (Spec E2)', () => {
  const signal = new AbortController().signal;

  it('opens a folder as a ZIP with Windows names from the tar of restic', async () => {
    const { restic } = fakeRestic();
    const reader = readerOf({ restic });
    const opened = await reader.openDownload(TARGET, ID1, ROOT, `/${V}`, 'Dokumente', signal, 'windows');
    expect(restic.dumpTar).toHaveBeenCalledTimes(1);
    expect(restic.dumpTar).toHaveBeenCalledWith(access(TARGET), ID1, ROOT, `/${V}`, LIMITS.downloadSilenceMs, opened.lease.signal);
    expect(restic.dumpZip).not.toHaveBeenCalled();
    expect(opened).toMatchObject({ zip: true, name: `${V}.zip` });
    const zip = await buffer(opened.call.stream);
    expect(zip.subarray(0, 4).toString('latin1')).toBe('PK\u0003\u0004');
    expect(zipEntries(zip).map((entry) => [entry.name, entry.content.toString('utf8')])).toEqual([[`${V}/Miete.pdf`, 'miete']]);
    await opened.call.done;
    opened.lease.leave();
  });

  it('keeps the ZIP of restic for any other system', async () => {
    const { restic, dumps } = fakeRestic();
    const reader = readerOf({ restic });
    for (const names of [undefined, 'as-is'] as const) {
      const opened = await reader.openDownload(TARGET, ID1, ROOT, `/${V}`, 'Dokumente', signal, names);
      expect(restic.dumpZip).toHaveBeenLastCalledWith(access(TARGET), ID1, ROOT, `/${V}`, LIMITS.downloadSilenceMs, opened.lease.signal);
      // Exactly restic's call, untouched.
      expect(opened.call).toBe(dumps.at(-1));
      expect(opened).toMatchObject({ zip: true, name: `${V}.zip` });
      dumps.at(-1)!.end('ok');
      await opened.call.done;
      opened.lease.leave();
    }
    expect(restic.dumpZip).toHaveBeenCalledTimes(2);
    expect(restic.dumpTar).not.toHaveBeenCalled();
  });

  it('opens a single file as it is, also for Windows', async () => {
    const { restic, dumps } = fakeRestic();
    const reader = readerOf({ restic });
    const opened = await reader.openDownload(TARGET, ID1, ROOT, '/a.txt', 'Dokumente', signal, 'windows');
    expect(opened).toMatchObject({ zip: false, name: 'a.txt' });
    expect(restic.dump).toHaveBeenCalledWith(access(TARGET), ID1, `${ROOT}/a.txt`, LIMITS.downloadSilenceMs, opened.lease.signal);
    expect(opened.call).toBe(dumps.at(-1));
    expect(restic.dumpTar).not.toHaveBeenCalled();
    expect(restic.dumpZip).not.toHaveBeenCalled();
    opened.lease.leave();
  });

  it('renames the folder itself when its name needs it', async () => {
    const { restic } = fakeRestic();
    restic.dumpTar.mockImplementation(() => tarDump([{ name: 'Fotos: 2024/a.txt', kind: 'file', content: Buffer.from('a') }]));
    const reader = readerOf({ restic });
    const opened = await reader.openDownload(TARGET, ID1, '/mnt/user/Fotos: 2024', '/', 'Fotos: 2024', signal, 'windows');
    expect(restic.dumpTar).toHaveBeenCalledWith(access(TARGET), ID1, '/mnt/user', '/Fotos: 2024', LIMITS.downloadSilenceMs, opened.lease.signal);
    // The name of the download as before; the browser makes it one Windows takes.
    expect(opened).toMatchObject({ zip: true, name: 'Fotos: 2024.zip' });
    const zip = await buffer(opened.call.stream);
    expect(zipEntries(zip).map((entry) => entry.name)).toEqual(['Fotos_ 2024/a.txt', CHANGED_NAMES_FILE]);
    await opened.call.done;
    opened.lease.leave();
  });

  it('gives the lease back when restic ended, before the browser took the tail', async () => {
    const { restic } = fakeRestic();
    // A changed name: the tail holds the list besides the directory.
    restic.dumpTar.mockImplementation(() => tarDump([{ name: `${V}/Miete: 2024.pdf`, kind: 'file', content: Buffer.from('miete') }]));
    // One place at the gate: the lease of the download holds it until it leaves.
    const gate = gateOf(1, 50);
    const enter = gate.enter.bind(gate);
    const leaves: ReturnType<typeof vi.fn<() => void>>[] = [];
    vi.spyOn(gate, 'enter').mockImplementation(async (targetId, given) => {
      const lease = await enter(targetId, given);
      const leave = vi.fn(() => lease.leave());
      leaves.push(leave);
      return { signal: lease.signal, leave };
    });
    const reader = readerOf({ restic, gate });
    const opened = await reader.openDownload(TARGET, ID1, ROOT, `/${V}`, 'Dokumente', signal, 'windows');
    // As streamDownload: the lease leaves once restic has ended (call.done), whatever is still on its way.
    opened.call.done.then(() => opened.lease.leave(), () => opened.lease.leave());
    const download = leaves.at(-1)!;
    // Nobody reads the ZIP: restic has ended, so done settles and the lease leaves all the same.
    await opened.call.done;
    expect(download).toHaveBeenCalledTimes(1);
    expect(opened.call.stream.readableEnded).toBe(false);
    expect(opened.call.stream.readableLength).toBeGreaterThan(0);
    // The place is free for the next read.
    expect(await reader.list(TARGET, 'f1', all, { fresh: true })).toHaveLength(2);
    // The tail is there for a browser that reads it later: list and directory, the ZIP whole.
    const zip = await buffer(opened.call.stream);
    expect(zipEntries(zip).map((entry) => entry.name)).toEqual([`${V}/Miete_ 2024.pdf`, CHANGED_NAMES_FILE]);
  });
});
