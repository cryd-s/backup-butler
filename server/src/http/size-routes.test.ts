import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AreaKind } from '../api-types.ts';
import type { SnapshotInfo, TreeEntry } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { ReadGate } from '../restore/gate.ts';
import { FolderSizes } from '../sizes/service.ts';
import type { Item } from '../store/items.ts';
import type { Target } from '../store/targets.ts';
import { registerSizeRoutes } from './size-routes.ts';
import { get, makeApp, signedIn } from './test-helpers.ts';

// GET /api/sizes: what the route checks before the service, and what it answers. The session guard is the app's
// (guards.ts protects every path under /api/); its test with the whole app stands at the end.

const ID1 = '1'.repeat(64);
const ID2 = '2'.repeat(64);
const ROOT = path.resolve('/mnt/user/medien');
const APP1 = path.resolve('/mnt/user/appdata/plex');
const APP2 = path.resolve('/mnt/cache/appdata/plex-db');
const META_PREFIX = `${path.resolve('/dev/shm/unraid-backup/container')}${path.sep}`;
const META = `${META_PREFIX}plex`;
const TARGET = { id: 'ziel-1', name: 'Platte', kind: 'local', createdAt: '2026-01-01T00:00:00.000Z' } as Target;

const item = (id: string, kind: AreaKind, ref: string): Item => ({
  id, kind, ref, name: id, enabled: true, excluded: [], createdAt: '2026-01-01T00:00:00.000Z', targetIds: [TARGET.id], retention: null,
  tickedAt: {},
});
const dir = (p: string): TreeEntry => ({ path: p, name: p.slice(p.lastIndexOf('/') + 1), type: 'dir', size: null, mtime: null });
const file = (p: string, size: number): TreeEntry => ({ path: p, name: p.slice(p.lastIndexOf('/') + 1), type: 'file', size, mtime: null });

/** Each folder from the top of the tree down to every root, once, then what the root holds. */
function treeOf(parts: [root: string, below: TreeEntry[]][]): TreeEntry[] {
  const shown = new Set<string>();
  return parts.flatMap(([root, below]) => {
    const names = root.split('/').filter(Boolean);
    const above = names.map((_, at) => `/${names.slice(0, at + 1).join('/')}`).filter((one) => !shown.has(one) && shown.add(one) !== undefined);
    return [...above.map(dir), ...below];
  });
}

const one = treePathOf(APP1);
const two = treePathOf(APP2);
const meta = treePathOf(META);
const STATES: SnapshotInfo[] = [
  { id: ID1, time: '2026-12-16T03:00:00Z', host: 'unraid', tags: ['kind-folder', 'item-f1'], paths: [ROOT], summary: null },
  { id: ID2, time: '2026-12-16T04:00:00Z', host: 'unraid', tags: ['kind-docker', 'item-c1'], paths: [APP1, APP2, META], summary: null },
];
const TREES: Record<string, TreeEntry[]> = {
  [ID1]: treeOf([[treePathOf(ROOT), [dir(`${treePathOf(ROOT)}/plex`), file(`${treePathOf(ROOT)}/plex/a`, 5)]]]),
  [ID2]: treeOf([
    [one, [dir(`${one}/Cache`), file(`${one}/Cache/a`, 3)]],
    [two, [dir(`${two}/db`), file(`${two}/db/x`, 7)]],
    [meta, [file(`${meta}/container.json`, 1000)]],
  ]),
};

let tmp: string;
let app: FastifyInstance;
let sizes: FolderSizes;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-size-routes-'));
  const items = new Map([
    ['f1', item('f1', 'folders', ROOT)],
    ['c1', item('c1', 'docker', 'plex')],
    ['v1', item('v1', 'vms', 'abc')],
    ['leer', item('leer', 'folders', path.resolve('/mnt/user/leer'))],
  ]);
  sizes = new FolderSizes({
    items: { get: (id) => items.get(id) ?? null, list: () => [...items.values()] },
    pairs: {
      ofItem: (id) => (id === 'f1' || id === 'c1' || id === 'v1' ? [{
        itemId: id, targetId: TARGET.id, lastSnapshotId: id === 'c1' ? ID2 : ID1, lastSuccessAt: '2026-12-16T05:00:00.000Z',
        lastDurationSeconds: null, lastResult: 'ok', lastWarning: null, firstComplete: true, upload: null,
      }] : []),
    },
    targets: { get: (id) => (id === TARGET.id ? TARGET : null) },
    restic: {
      listStates: async (_repo, tags) => STATES.filter((state) => tags.every((tag) => state.tags.includes(tag))),
      walkState: async (_repo, id, onNode) => {
        for (const node of TREES[id] ?? []) onNode(node);
        return { stopped: false };
      },
    },
    gate: new ReadGate({ drainMs: 20, waitMs: 200, abortWaitMs: 1000, readsPerTarget: () => 2 }),
    targetService: {
      access: () => ({ location: '/ziele/ziel-1', passwordFile: '/geheim/passwort' }),
      checkShared: async () => ({ reachable: true, freeBytes: null, totalBytes: null }),
    },
    dir: path.join(tmp, 'sizes'),
    sharesRoot: path.resolve('/mnt/user'),
    metaPrefix: META_PREFIX,
    realOf: async () => null,
  });
  app = Fastify();
  registerSizeRoutes(app, { sizes });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const ask = (query: Record<string, string | string[]>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) for (const one of [value].flat()) search.append(key, one);
  return app.inject({ method: 'GET', url: `/api/sizes?${search.toString()}` });
};

const INVALID_PATH = { error: { code: 'invalid_input', field: 'path' } };

describe('GET /api/sizes', () => {
  it('answers 404 for an entry that is unknown, malformed, missing or a VM', async () => {
    const queries: Record<string, string | string[]>[] = [
      { item: 'gibt-es-nicht', path: ROOT }, { item: 'v1', path: ROOT }, { item: '../f1', path: ROOT }, { path: ROOT }, { item: ['f1', 'c1'], path: ROOT },
      // The entry is checked before the path.
      { item: 'v1', path: 'kein/pfad' }, { item: 'gibt-es-nicht' },
    ];
    for (const query of queries) {
      const res = await ask(query);
      expect(res.statusCode, JSON.stringify(query)).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'not_found' } });
    }
  });

  it('answers 400 for a path that is missing, relative, not cleaned, too long or outside the roots', async () => {
    for (const p of [
      undefined, '', 'mnt/user/medien', `${ROOT}${path.sep}`, `${ROOT}${path.sep}plex${path.sep}..${path.sep}plex`, `${ROOT}${path.sep}.`,
      `${ROOT}${path.sep}${'x'.repeat(4097 - ROOT.length)}`, `${ROOT}\u0000`, path.resolve('/mnt/user'), path.resolve('/mnt/user/medien2'),
    ]) {
      const res = await ask(p === undefined ? { item: 'f1' } : { item: 'f1', path: p });
      expect(res.statusCode, String(p)).toBe(400);
      expect(res.json()).toEqual(INVALID_PATH);
    }
    expect((await ask({ item: 'f1', path: [ROOT, ROOT] })).statusCode).toBe(400);
    // The longest path taken: 4096 characters.
    const longest = `${ROOT}${path.sep}${'x'.repeat(4095 - ROOT.length)}`;
    expect(longest).toHaveLength(4096);
    expect((await ask({ item: 'f1', path: longest })).statusCode).toBe(200);
  });

  it('answers none, reading and then the sizes', async () => {
    expect((await ask({ item: 'leer', path: path.resolve('/mnt/user/leer') })).json()).toEqual({ status: 'none' });
    const first = await ask({ item: 'f1', path: ROOT });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ status: 'reading', read: 0 });
    await sizes.settled();
    expect((await ask({ item: 'f1', path: ROOT })).json()).toEqual({
      status: 'ready', stateTime: '2026-12-16T03:00:00Z', totalBytes: 5, entries: [{ name: 'plex', bytes: 5, files: 1 }], tooDeep: false,
    });
  });

  it('answers a container by its two roots; the meta folder counts not, a path outside them is refused', async () => {
    await ask({ item: 'c1', path: APP1 });
    await sizes.settled();
    expect((await ask({ item: 'c1', path: APP1 })).json()).toEqual({
      status: 'ready', stateTime: '2026-12-16T04:00:00Z', totalBytes: 3, entries: [{ name: 'Cache', bytes: 3, files: 1 }], tooDeep: false,
    });
    expect((await ask({ item: 'c1', path: APP2 })).json()).toMatchObject({ status: 'ready', totalBytes: 7, entries: [{ name: 'db', bytes: 7, files: 1 }] });
    for (const p of [META, META_PREFIX.slice(0, -1), path.resolve('/mnt/user/appdata'), ROOT]) {
      const res = await ask({ item: 'c1', path: p });
      expect(res.statusCode, p).toBe(400);
      expect(res.json()).toEqual(INVALID_PATH);
    }
  });

  it('answers 404 without the service', async () => {
    const bare = Fastify();
    registerSizeRoutes(bare, {});
    const res = await bare.inject({ method: 'GET', url: `/api/sizes?item=f1&path=${encodeURIComponent(ROOT)}` });
    expect(res.statusCode).toBe(404);
    await bare.close();
  });
});

describe('GET /api/sizes in the app', () => {
  it('needs a session, and answers an unexpected error without its text, logged by its name only', async () => {
    const failing = {
      has: () => true,
      ask: async (): Promise<never> => {
        throw new Error('geheimer Text');
      },
    };
    const t = makeApp({ sizes: failing as unknown as FolderSizes });
    try {
      const url = `/api/sizes?item=f1&path=${encodeURIComponent(ROOT)}`;
      expect((await get(t.app, url)).statusCode).toBe(401);
      const cookie = await signedIn(t.app);
      const res = await get(t.app, url, cookie);
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'internal_error' } });
      expect(t.lines.filter((line) => line.includes('/api/sizes'))).toEqual(['Unerwarteter Fehler bei GET /api/sizes: Error']);
      expect(t.lines.join('\n')).not.toContain('geheim');
    } finally {
      await t.close();
    }
  });
});
