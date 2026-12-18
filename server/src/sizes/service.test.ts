import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AreaKind, FolderSizesResponse } from '../api-types.ts';
import { StateIndex } from '../app-restore/state-index.ts';
import { ResticError, type ResticClient, type SnapshotInfo, type TreeEntry } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { ReadGate } from '../restore/gate.ts';
import type { Item } from '../store/items.ts';
import type { PairState } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import { FolderSizes, SIZES_VERSION, type FolderSizesDeps, type SizesAsk } from './service.ts';

// The service alone: an imitation of restic and of the stores, a real gate, the cache in a folder of its own.

const ID1 = '1'.repeat(64);
const ID2 = '2'.repeat(64);
const ID3 = '3'.repeat(64);
/** Paths as this platform writes them; in the tree of a state they are treePathOf of them. */
const ROOT = path.resolve('/mnt/user/medien');
const REAL = path.resolve('/mnt/cache/medien');
const APP1 = path.resolve('/mnt/user/appdata/plex');
const APP2 = path.resolve('/mnt/cache/appdata/plex-db');
const META = `${path.resolve('/dev/shm/unraid-backup/container')}${path.sep}plex`;
const META_PREFIX = `${path.resolve('/dev/shm/unraid-backup/container')}${path.sep}`;

const T1 = { id: 'ziel-1', name: 'Platte', kind: 'local', createdAt: '2026-01-01T00:00:00.000Z' } as Target;
const T2 = { id: 'ziel-2', name: 'Draußen', kind: 'sftp', createdAt: '2025-01-01T00:00:00.000Z' } as Target;

function item(id: string, kind: AreaKind, ref: string): Item {
  return {
    id, kind, ref, name: id, enabled: true, excluded: [], createdAt: '2026-01-01T00:00:00.000Z', targetIds: [T1.id, T2.id],
    retention: null, tickedAt: {},
  };
}

function pair(itemId: string, targetId: string, lastSnapshotId: string | null, lastSuccessAt: string | null): PairState {
  return {
    itemId, targetId, lastSnapshotId, lastSuccessAt, lastDurationSeconds: null, lastResult: 'ok', lastWarning: null,
    firstComplete: true, upload: null,
  };
}

const dir = (p: string): TreeEntry => ({ path: p, name: p.slice(p.lastIndexOf('/') + 1), type: 'dir', size: null, mtime: null });
const file = (p: string, size: number): TreeEntry => ({ path: p, name: p.slice(p.lastIndexOf('/') + 1), type: 'file', size, mtime: null });

/** The folders above the tree path `root` and `root` itself, as a walk of the whole state prints them. */
function down(root: string): TreeEntry[] {
  const parts = root.split('/').filter(Boolean);
  return parts.map((_, at) => dir(`/${parts.slice(0, at + 1).join('/')}`));
}

const R = treePathOf(ROOT);
/** The folder entry: plex (Cache 30 bytes in 2 files, Metadata 5 in 1) and a file at the top. */
const MEDIEN: TreeEntry[] = [
  ...down(R),
  dir(`${R}/plex`),
  dir(`${R}/plex/Cache`),
  file(`${R}/plex/Cache/a.jpg`, 10),
  file(`${R}/plex/Cache/b.jpg`, 20),
  dir(`${R}/plex/Metadata`),
  file(`${R}/plex/Metadata/c.xml`, 5),
  file(`${R}/top.txt`, 1),
];

function snapshot(id: string, paths: string[], time = '2026-12-16T03:00:00Z', tags = ['kind-folder', 'item-f1']): SnapshotInfo {
  return { id, time, host: 'unraid', tags, paths, summary: null };
}

let tmp: string;
let lines: string[];
let clock: number;
let items: Map<string, Item>;
let pairs: Map<string, PairState[]>;
let states: SnapshotInfo[];
let trees: Map<string, TreeEntry[]>;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-sizes-'));
  lines = [];
  clock = 1_000_000;
  items = new Map([
    ['f1', item('f1', 'folders', ROOT)],
    ['f2', item('f2', 'folders', path.resolve('/mnt/user/fotos'))],
    ['c1', item('c1', 'docker', 'plex')],
    ['v1', item('v1', 'vms', 'abc')],
  ]);
  pairs = new Map([['f1', [pair('f1', T1.id, ID1, '2026-12-16T03:10:00.000Z')]]]);
  states = [snapshot(ID1, [ROOT])];
  trees = new Map([[ID1, MEDIEN]]);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** restic over `states` and `trees`; `held` keeps every walk open after its nodes until it is resolved. */
function fakeRestic(held?: Promise<void>) {
  return {
    listStates: vi.fn<ResticClient['listStates']>(async (_repo, tags) => states.filter((one) => tags.every((tag) => one.tags.includes(tag)))),
    walkState: vi.fn<ResticClient['walkState']>(async (_repo, id, onNode) => {
      for (const node of trees.get(id) ?? []) if (!onNode(node)) return { stopped: true };
      await held;
      return { stopped: false };
    }),
  };
}

function gateOf(): ReadGate {
  return new ReadGate({ drainMs: 20, waitMs: 200, abortWaitMs: 15_000, readsPerTarget: () => 2 });
}

function serviceOf(over: Partial<FolderSizesDeps> = {}): FolderSizes {
  return new FolderSizes({
    items: { get: (id) => items.get(id) ?? null, list: () => [...items.values()] },
    pairs: { ofItem: (id) => pairs.get(id) ?? [] },
    targets: { get: (id) => [T1, T2].find((one) => one.id === id) ?? null },
    restic: fakeRestic(),
    gate: gateOf(),
    targetService: {
      access: (target) => ({ location: `/ziele/${target.id}`, passwordFile: '/geheim/passwort' }),
      checkShared: async () => ({ reachable: true, freeBytes: null, totalBytes: null }),
    },
    dir: path.join(tmp, 'sizes'),
    sharesRoot: path.resolve('/mnt/user'),
    metaPrefix: META_PREFIX,
    now: () => clock,
    log: (line) => lines.push(line),
    ...over,
  });
}

function answerOf(asked: SizesAsk): FolderSizesResponse {
  if (asked.kind !== 'answer') throw new Error(`no answer: ${asked.kind}`);
  return asked.answer;
}

const ready = (over: Partial<Extract<FolderSizesResponse, { status: 'ready' }>>): FolderSizesResponse =>
  ({ status: 'ready', stateTime: '2026-12-16T03:00:00Z', totalBytes: null, entries: [], tooDeep: false, ...over });

const AT_TOP = ready({ totalBytes: 36, entries: [{ name: 'plex', bytes: 35, files: 3 }] });
const IN_PLEX = ready({ totalBytes: 35, entries: [{ name: 'Cache', bytes: 30, files: 2 }, { name: 'Metadata', bytes: 5, files: 1 }] });

describe('FolderSizes', () => {
  it('answers not_found for an unknown entry and a VM, none without a stored state', async () => {
    const sizes = serviceOf();
    expect(await sizes.ask('gibt-es-nicht', ROOT)).toEqual({ kind: 'not_found' });
    expect(await sizes.ask('v1', '/')).toEqual({ kind: 'not_found' });
    expect(await sizes.ask('f2', path.resolve('/mnt/user/fotos'))).toEqual({ kind: 'answer', answer: { status: 'none' } });
    pairs.set('f2', [pair('f2', T1.id, null, null), pair('f2', 'ziel-weg', ID3, '2026-12-16T03:00:00.000Z')]);
    expect(await sizes.ask('f2', path.resolve('/mnt/user/fotos'))).toEqual({ kind: 'answer', answer: { status: 'none' } });
    // A path outside the folder of the entry, also without a state.
    expect(await sizes.ask('f2', ROOT)).toEqual({ kind: 'invalid_path' });
    expect(await sizes.ask('f1', path.resolve('/mnt/user/medien-anders'))).toEqual({ kind: 'invalid_path' });
  });

  it('reads a state once in the background, then answers its sizes', async () => {
    const release = Promise.withResolvers<void>();
    const restic = fakeRestic(release.promise);
    const sizes = serviceOf({ restic });
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'reading', read: 0 });
    await vi.waitFor(() => expect(restic.walkState).toHaveBeenCalledTimes(1));
    // Asked again while it reads: nothing new starts, and it says how far it got.
    expect(answerOf(await sizes.ask('f1', path.join(ROOT, 'plex')))).toEqual({ status: 'reading', read: MEDIEN.length });
    expect(restic.walkState).toHaveBeenCalledTimes(1);
    expect(restic.listStates).toHaveBeenCalledTimes(1);
    expect(restic.listStates.mock.calls[0]![1]).toEqual(['kind-folder', 'item-f1']);
    expect(restic.walkState.mock.calls[0]![1]).toBe(ID1);
    release.resolve();
    await sizes.settled();
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual(AT_TOP);
    expect(answerOf(await sizes.ask('f1', path.join(ROOT, 'plex')))).toEqual(IN_PLEX);
    expect(answerOf(await sizes.ask('f1', path.join(ROOT, 'plex', 'Cache')))).toEqual(ready({ totalBytes: 30 }));
    // A folder the state does not hold.
    expect(answerOf(await sizes.ask('f1', path.join(ROOT, 'neu')))).toEqual(ready({}));
    expect(restic.walkState).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
  });

  it('answers from its file without restic, also as a new service; a newer state or a damaged file is read anew', async () => {
    const first = serviceOf();
    await first.ask('f1', ROOT);
    await first.settled();
    const where = path.join(tmp, 'sizes', 'f1.json');
    const kept = JSON.parse(fs.readFileSync(where, 'utf8')) as Record<string, unknown>;
    expect(kept).toMatchObject({ version: SIZES_VERSION, targetId: T1.id, stateId: ID1, stateTime: '2026-12-16T03:00:00Z' });
    expect(fs.readdirSync(path.join(tmp, 'sizes'))).toEqual(['f1.json']);

    const restic = fakeRestic();
    const again = serviceOf({ restic });
    expect(answerOf(await again.ask('f1', path.join(ROOT, 'plex')))).toEqual(IN_PLEX);
    expect(restic.listStates).not.toHaveBeenCalled();
    expect(restic.walkState).not.toHaveBeenCalled();

    // A newer state in another target: the old sizes go, the new state is read.
    pairs.set('f1', [pair('f1', T1.id, ID1, '2026-12-16T03:10:00.000Z'), pair('f1', T2.id, ID2, '2026-12-17T03:10:00.000Z')]);
    states.push(snapshot(ID2, [ROOT], '2026-12-17T03:00:00Z'));
    trees.set(ID2, [...down(R), dir(`${R}/neu`), file(`${R}/neu/x`, 9)]);
    expect(answerOf(await again.ask('f1', ROOT))).toEqual({ status: 'reading', read: 0 });
    await again.settled();
    expect(restic.walkState.mock.calls.map((call) => call[1])).toEqual([ID2]);
    expect(answerOf(await again.ask('f1', ROOT))).toEqual(
      ready({ stateTime: '2026-12-17T03:00:00Z', totalBytes: 9, entries: [{ name: 'neu', bytes: 9, files: 1 }] }),
    );

    // A damaged file, and one of another version, count as none.
    for (const damaged of ['{"version":', JSON.stringify({ ...kept, version: SIZES_VERSION + 1 }), JSON.stringify({ ...kept, dirs: [['x']] })]) {
      fs.writeFileSync(where, damaged);
      const other = fakeRestic();
      pairs.set('f1', [pair('f1', T1.id, ID1, '2026-12-16T03:10:00.000Z')]);
      const fresh = serviceOf({ restic: other });
      expect(answerOf(await fresh.ask('f1', ROOT))).toEqual({ status: 'reading', read: 0 });
      await fresh.settled();
      expect(other.walkState).toHaveBeenCalledTimes(1);
      expect(answerOf(await fresh.ask('f1', ROOT))).toEqual(AT_TOP);
    }
  });

  it('takes the newest stored state over all targets; on a tie the target first in the order of the runs', async () => {
    states.push(snapshot(ID2, [ROOT]));
    trees.set(ID2, [...down(R), file(`${R}/nur-draussen`, 4)]);
    // The same time: the local target comes first (an internet target runs after it, whenever it was made).
    pairs.set('f1', [pair('f1', T2.id, ID2, '2026-12-16T03:10:00.000Z'), pair('f1', T1.id, ID1, '2026-12-16T03:10:00.000Z')]);
    const restic = fakeRestic();
    const sizes = serviceOf({ restic });
    await sizes.ask('f1', ROOT);
    await sizes.settled();
    expect(restic.walkState.mock.calls[0]![0]).toMatchObject({ location: `/ziele/${T1.id}` });
    expect(restic.walkState.mock.calls[0]![1]).toBe(ID1);
  });

  it('reads one state at a time; a second waits until the first is done', async () => {
    const release = Promise.withResolvers<void>();
    const restic = fakeRestic(release.promise);
    const fotos = path.resolve('/mnt/user/fotos');
    pairs.set('f2', [pair('f2', T2.id, ID2, '2026-12-16T03:10:00.000Z')]);
    states.push(snapshot(ID2, [fotos], '2026-12-16T03:00:00Z', ['kind-folder', 'item-f2']));
    trees.set(ID2, [...down(treePathOf(fotos)), file(`${treePathOf(fotos)}/bild.jpg`, 8)]);
    const sizes = serviceOf({ restic });
    await sizes.ask('f1', ROOT);
    expect(answerOf(await sizes.ask('f2', fotos))).toEqual({ status: 'reading', read: 0 });
    await vi.waitFor(() => expect(restic.walkState).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(restic.walkState).toHaveBeenCalledTimes(1);
    expect(answerOf(await sizes.ask('f2', fotos))).toEqual({ status: 'reading', read: 0 });
    release.resolve();
    await sizes.settled();
    expect(restic.walkState.mock.calls.map((call) => call[1])).toEqual([ID1, ID2]);
    expect(answerOf(await sizes.ask('f2', fotos))).toMatchObject({ status: 'ready', totalBytes: 8 });
  });

  it('answers busy when the gate gives no place, and waits a while before it tries again', async () => {
    const gate = gateOf();
    const restic = fakeRestic();
    const sizes = serviceOf({ gate, restic, retryMs: 60_000 });
    await gate.close(T1.id);
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'unavailable', reason: 'busy' });
    gate.open(T1.id);
    clock += 59_999;
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'unavailable', reason: 'busy' });
    expect(restic.walkState).not.toHaveBeenCalled();
    clock += 1;
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'reading', read: 0 });
    await sizes.settled();
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual(AT_TOP);
    expect(lines).toEqual(['Größen eines Stands nicht gelesen: target_busy']);
  });

  it('answers busy when the gate ends the read (a backup begins), and keeps nothing of it', async () => {
    const gate = gateOf();
    const restic = fakeRestic();
    // As restic: a walk the signal aborts ends as cancelled.
    restic.walkState.mockImplementation((_repo, _id, onNode, signal) => new Promise((_resolve, reject) => {
      for (const node of MEDIEN.slice(0, 4)) onNode(node);
      signal!.addEventListener('abort', () => reject(new ResticError('ls', 'cancelled', null, '')), { once: true });
    }));
    const sizes = serviceOf({ gate, restic });
    await sizes.ask('f1', ROOT);
    await vi.waitFor(() => expect(restic.walkState).toHaveBeenCalledTimes(1));
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'reading', read: 4 });
    await gate.close(T1.id);
    gate.open(T1.id);
    await sizes.settled();
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'unavailable', reason: 'busy' });
    expect(fs.existsSync(path.join(tmp, 'sizes', 'f1.json'))).toBe(false);
    expect(lines).toEqual(['Größen eines Stands nicht gelesen: target_busy']);
  });

  it('answers unreachable and failed by their code only: no text of restic in the answer, a file or the log', async () => {
    const checkShared = vi.fn<FolderSizesDeps['targetService']['checkShared']>(async () => ({ reachable: false, freeBytes: null, totalBytes: null }));
    const restic = fakeRestic();
    const targetService = { access: () => ({ location: '/ziele/x', passwordFile: '/geheim/passwort' }), checkShared };
    const sizes = serviceOf({ restic, targetService, retryMs: 1000 });
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'reading', read: 0 });
    await sizes.settled();
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'unavailable', reason: 'unreachable' });
    expect(restic.listStates).not.toHaveBeenCalled();

    // restic fails, and the target, asked again, is there: failed.
    clock += 1000;
    checkShared.mockResolvedValue({ reachable: true, freeBytes: null, totalBytes: null });
    restic.walkState.mockRejectedValue(new ResticError('ls', 'other', 1, 'Fatal: geheimer Text von restic'));
    await sizes.ask('f1', ROOT);
    await sizes.settled();
    const failed = await sizes.ask('f1', ROOT);
    expect(answerOf(failed)).toEqual({ status: 'unavailable', reason: 'failed' });
    expect(checkShared).toHaveBeenCalledTimes(3);

    // restic fails, and the target, asked again, is gone: unreachable.
    clock += 1000;
    checkShared.mockResolvedValueOnce({ reachable: true, freeBytes: null, totalBytes: null });
    checkShared.mockResolvedValueOnce({ reachable: false, freeBytes: null, totalBytes: null });
    await sizes.ask('f1', ROOT);
    await sizes.settled();
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'unavailable', reason: 'unreachable' });

    // A wrong password or a missing repository: the target cannot be opened.
    clock += 1000;
    restic.walkState.mockRejectedValue(new ResticError('ls', 'wrong_password', 1, 'Fatal: geheimer Text von restic'));
    await sizes.ask('f1', ROOT);
    await sizes.settled();
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'unavailable', reason: 'unreachable' });

    // The state is no longer in the target, or anything else.
    clock += 1000;
    states = [];
    await sizes.ask('f1', ROOT);
    await sizes.settled();
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual({ status: 'unavailable', reason: 'failed' });

    expect(lines).toEqual([
      'Größen eines Stands nicht gelesen: target_unreachable',
      'Größen eines Stands nicht gelesen: other',
      'Größen eines Stands nicht gelesen: other',
      'Größen eines Stands nicht gelesen: wrong_password',
      'Größen eines Stands nicht gelesen: StateNotFoundError',
    ]);
    expect(JSON.stringify(failed)).not.toContain('geheim');
    expect(fs.existsSync(path.join(tmp, 'sizes'))).toBe(false);
  });

  it('takes the sizes from the index of states when it holds the state complete, without walking with restic', async () => {
    const index = StateIndex.open(path.join(tmp, 'index.db'));
    try {
      const writer = index.begin(T1.id, ID1)!;
      for (const node of MEDIEN) writer.add(node);
      writer.finish();
      const restic = fakeRestic();
      const sizes = serviceOf({ restic, index });
      await sizes.ask('f1', ROOT);
      await sizes.settled();
      expect(answerOf(await sizes.ask('f1', path.join(ROOT, 'plex')))).toEqual(IN_PLEX);
      expect(restic.walkState).not.toHaveBeenCalled();
      // Not complete there (here: unknown): walked with restic.
      pairs.set('f1', [pair('f1', T1.id, ID2, '2026-12-17T03:10:00.000Z')]);
      states.push(snapshot(ID2, [ROOT]));
      trees.set(ID2, MEDIEN);
      await sizes.ask('f1', ROOT);
      await sizes.settled();
      expect(restic.walkState).toHaveBeenCalledTimes(1);
      expect(answerOf(await sizes.ask('f1', ROOT))).toEqual(AT_TOP);
    } finally {
      index.close();
    }
  });

  it('keeps the cap and the depth it is given', async () => {
    trees.set(ID1, [
      ...down(R), dir(`${R}/a`), dir(`${R}/a/b`), dir(`${R}/a/b/c`), dir(`${R}/a/b/c/d`), file(`${R}/a/b/c/d/x`, 2),
      dir(`${R}/a/b/c/e`), file(`${R}/a/b/c/e/y`, 3),
    ]);
    const sizes = serviceOf({ dirsMax: 5 });
    await sizes.ask('f1', ROOT);
    await sizes.settled();
    expect(answerOf(await sizes.ask('f1', path.join(ROOT, 'a', 'b', 'c')))).toEqual(
      ready({ totalBytes: 5, entries: [{ name: 'd', bytes: 2, files: 1 }], tooDeep: true }),
    );
    const shallow = serviceOf({ depth: 1, dir: path.join(tmp, 'flach') });
    await shallow.ask('f1', ROOT);
    await shallow.settled();
    expect(answerOf(await shallow.ask('f1', path.join(ROOT, 'a')))).toEqual(ready({ totalBytes: 5, tooDeep: true }));
    expect(answerOf(await shallow.ask('f1', path.join(ROOT, 'a', 'b')))).toEqual(ready({ tooDeep: true }));
  });

  it('leads both forms of a folder that is a share link to the same folder of the state', async () => {
    // restic got the real path of the share; the page names it as written.
    const real = treePathOf(REAL);
    states = [snapshot(ID1, [REAL])];
    trees.set(ID1, [...down(real), dir(`${real}/plex`), file(`${real}/plex/a`, 6)]);
    const sizes = serviceOf();
    await sizes.ask('f1', ROOT);
    await sizes.settled();
    const top = ready({ totalBytes: 6, entries: [{ name: 'plex', bytes: 6, files: 1 }] });
    expect(answerOf(await sizes.ask('f1', ROOT))).toEqual(top);
    expect(answerOf(await sizes.ask('f1', REAL))).toEqual(top);
    expect(answerOf(await sizes.ask('f1', path.join(REAL, 'plex')))).toEqual(ready({ totalBytes: 6 }));
    expect(await sizes.ask('f1', path.resolve('/mnt/cache/anders'))).toEqual({ kind: 'invalid_path' });
  });

  it('answers a container by the folders of its state: each root, never the meta folder; a share link as written too', async () => {
    const one = treePathOf(APP1);
    const two = treePathOf(APP2);
    pairs.set('c1', [pair('c1', T1.id, ID3, '2026-12-16T03:10:00.000Z')]);
    states.push(snapshot(ID3, [APP1, APP2, META], '2026-12-16T03:00:00Z', ['kind-docker', 'item-c1']));
    // Each folder above a root once, as restic prints the tree.
    const shown = new Set<string>();
    const fresh = (root: string): TreeEntry[] => down(root).filter((node) => !shown.has(node.path) && shown.add(node.path) !== undefined);
    trees.set(ID3, [
      ...fresh(two), dir(`${two}/db`), file(`${two}/db/x`, 7),
      ...fresh(one), dir(`${one}/Cache`), file(`${one}/Cache/a`, 3),
      ...fresh(treePathOf(META)), file(`${treePathOf(META)}/container.json`, 1000),
    ]);
    // The page names the second path through the share link it has on the server.
    const written = path.resolve('/mnt/user/appdata/plex-db');
    const realOf = vi.fn(async (p: string) => (p.startsWith(path.resolve('/mnt/user/appdata')) ? p.replace(path.resolve('/mnt/user'), path.resolve('/mnt/cache')) : null));
    const restic = fakeRestic();
    const sizes = serviceOf({ restic, realOf });
    // Before the state is read its roots are not known: any path is read.
    expect(answerOf(await sizes.ask('c1', APP1))).toEqual({ status: 'reading', read: 0 });
    await sizes.settled();
    expect(restic.listStates.mock.calls[0]![1]).toEqual(['kind-docker', 'item-c1']);
    expect(answerOf(await sizes.ask('c1', APP1))).toEqual(ready({ totalBytes: 3, entries: [{ name: 'Cache', bytes: 3, files: 1 }] }));
    expect(answerOf(await sizes.ask('c1', APP2))).toEqual(ready({ totalBytes: 7, entries: [{ name: 'db', bytes: 7, files: 1 }] }));
    expect(answerOf(await sizes.ask('c1', path.join(written, 'db')))).toEqual(ready({ totalBytes: 7 }));
    expect(await sizes.ask('c1', META)).toEqual({ kind: 'invalid_path' });
    expect(await sizes.ask('c1', path.resolve('/mnt/user/appdata'))).toEqual({ kind: 'invalid_path' });
    expect(await sizes.ask('c1', path.resolve('/mnt/user/medien'))).toEqual({ kind: 'invalid_path' });
    const kept = fs.readFileSync(path.join(tmp, 'sizes', 'c1.json'), 'utf8');
    expect(kept).not.toContain('unraid-backup');
    expect(kept).not.toContain('container.json');
  });

  it('removes the files of entries that are gone, and nothing else', async () => {
    const dirOf = path.join(tmp, 'sizes');
    fs.mkdirSync(dirOf, { recursive: true });
    for (const name of ['f1.json', 'weg.json', 'v1.json', 'f1.json.tmp', 'fremd.txt']) fs.writeFileSync(path.join(dirOf, name), '{}');
    await serviceOf().removeGone();
    expect(fs.readdirSync(dirOf).sort()).toEqual(['f1.json', 'fremd.txt']);
    // No folder: nothing to do.
    await serviceOf({ dir: path.join(tmp, 'gibt-es-nicht') }).removeGone();
  });

  describe('a state of 200 000 entries', () => {
    // 102 220 folders in four levels below the root, each of the deepest with one file: about 200 000 entries.
    const nodes: TreeEntry[] = [...down(R)];
    for (let a = 0; a < 20; a++) {
      nodes.push(dir(`${R}/a${a}`));
      for (let b = 0; b < 10; b++) {
        nodes.push(dir(`${R}/a${a}/b${b}`));
        for (let c = 0; c < 10; c++) {
          nodes.push(dir(`${R}/a${a}/b${b}/c${c}`));
          for (let d = 0; d < 50; d++) {
            const at = `${R}/a${a}/b${b}/c${c}/Metadata-${d}`;
            nodes.push(dir(at), file(`${at}/f`, 3));
          }
        }
      }
    }
    const IN_B = ready({ totalBytes: 1500, entries: Array.from({ length: 10 }, (_, c) => ({ name: `c${c}`, bytes: 150, files: 50 })) });

    /** The longest pause of the event loop while `work` runs, measured by beats of 5 ms. */
    async function longestPause(work: () => Promise<void>): Promise<number> {
      let longest = 0;
      let last = performance.now();
      const beat = setInterval(() => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        last = now;
      }, 5);
      try {
        await work();
      } finally {
        clearInterval(beat);
      }
      return longest;
    }

    it('is walked with restic without holding up the server', async () => {
      expect(nodes.length).toBeGreaterThan(200_000);
      const restic = fakeRestic();
      restic.walkState.mockImplementation(async (_repo, _id, onNode) => {
        for (let at = 0; at < nodes.length; at++) {
          onNode(nodes[at]!);
          // restic's output comes in pieces of some hundred lines.
          if (at % 500 === 499) await new Promise((resolve) => setImmediate(resolve));
        }
        return { stopped: false };
      });
      const longest = await longestPause(async () => {
        const sizes = serviceOf({ restic });
        await sizes.ask('f1', ROOT);
        await sizes.settled();
        expect(answerOf(await sizes.ask('f1', path.join(ROOT, 'a3', 'b4')))).toEqual(IN_B);
        // A new service reads the file.
        expect(answerOf(await serviceOf({ restic }).ask('f1', path.join(ROOT, 'a3', 'b4')))).toEqual(IN_B);
      });
      expect(restic.walkState).toHaveBeenCalledTimes(1);
      expect(longest).toBeLessThan(400);
    });

    it('is taken from the index of states without holding up the server', async () => {
      const index = StateIndex.open(path.join(tmp, 'index.db'));
      try {
        const writer = index.begin(T1.id, ID1)!;
        for (const node of nodes) writer.add(node);
        writer.finish();
        expect(index.status(T1.id, ID1)).toBe('complete');
        const restic = fakeRestic();
        const longest = await longestPause(async () => {
          const sizes = serviceOf({ restic, index });
          await sizes.ask('f1', ROOT);
          await sizes.settled();
          expect(answerOf(await sizes.ask('f1', path.join(ROOT, 'a3', 'b4')))).toEqual(IN_B);
        });
        expect(restic.walkState).not.toHaveBeenCalled();
        expect(longest).toBeLessThan(400);
      } finally {
        index.close();
      }
    });
  });
});
