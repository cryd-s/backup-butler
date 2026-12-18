import { describe, expect, it, vi } from 'vitest';
import { PreviewStore, type StoredPreview } from './previews.ts';

// Small caps for the tests: 3 previews, 10 files together.
vi.mock('./caps.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./caps.ts')>();
  return { ...actual, PREVIEWS_MAX: 3, PREVIEW_ENTRIES_TOTAL_MAX: 10 };
});

const STATE = 'b'.repeat(64);

describe('PreviewStore', () => {
  it('keeps every updated file of a preview under its previewId until it expires', () => {
    let now = 5_000;
    const store = new PreviewStore(900_000, () => now);
    const updated = new Map<string, { sizeHere: number; mtimeHere: string }>();
    for (let i = 0; i < 150; i++) updated.set(`/Verträge/datei-${i}.pdf`, { sizeHere: 1000 + i, mtimeHere: `2026-11-0${1 + (i % 9)}T10:00:00.000Z` });
    const preview: StoredPreview = { targetId: 't1', stateId: STATE, paths: ['/Verträge', '/Scans'], place: '/mnt/user/Dokumente', updated };
    const id = store.put(preview);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const key = { targetId: 't1', stateId: STATE, paths: ['/Verträge', '/Scans'], place: '/mnt/user/Dokumente' };

    const got = store.get(id, key);
    expect(got).not.toBeNull();
    // Every file, not only the 20 the dialog lists, with its size and time here.
    expect(got!.updated!.size).toBe(150);
    for (let i = 0; i < 150; i++) {
      expect(got!.updated!.get(`/Verträge/datei-${i}.pdf`)).toEqual({ sizeHere: 1000 + i, mtimeHere: `2026-11-0${1 + (i % 9)}T10:00:00.000Z` });
    }
    // get does not take it out.
    expect(store.get(id, key)).not.toBeNull();
    // The same set of paths in another order is the same request.
    expect(store.get(id, { ...key, paths: ['/Scans', '/Verträge'] })).not.toBeNull();

    expect(store.get(id, { ...key, targetId: 't2' })).toBeNull();
    expect(store.get(id, { ...key, stateId: 'c'.repeat(64) })).toBeNull();
    expect(store.get(id, { ...key, paths: ['/Verträge'] })).toBeNull();
    expect(store.get(id, { ...key, paths: ['/Verträge', '/Scans', '/Fotos'] })).toBeNull();
    expect(store.get(id, { ...key, paths: [] })).toBeNull();
    expect(store.get(id, { ...key, place: '/mnt/user/Anderes' })).toBeNull();
    expect(store.get('nicht-da', key)).toBeNull();

    now += 899_999;
    expect(store.get(id, key)).not.toBeNull();
    now += 1;
    expect(store.get(id, key)).toBeNull();
  });

  it('keeps a preview over the cap with updated null', () => {
    const store = new PreviewStore(900_000, () => 0);
    const id = store.put({ targetId: 't1', stateId: STATE, paths: [], place: '/p', updated: null });
    expect(store.get(id, { targetId: 't1', stateId: STATE, paths: [], place: '/p' })).toMatchObject({ updated: null });
  });

  it('gives every preview an id of its own and drops the expired ones', () => {
    let now = 0;
    const store = new PreviewStore(1000, () => now);
    const key = { targetId: 't1', stateId: STATE, paths: [], place: '/p' };
    const first = store.put({ ...key, updated: new Map() });
    const second = store.put({ ...key, updated: new Map() });
    expect(first).not.toBe(second);
    expect(store.held()).toBe(1);
    now = 1000;
    // Another request: not a replacement. The expired one goes in put itself, before any get runs.
    const otherKey = { ...key, paths: ['/anders'] };
    const third = store.put({ ...otherKey, updated: new Map() });
    expect(store.held()).toBe(1);
    expect(store.get(second, key)).toBeNull();
    expect(store.get(third, otherKey)).not.toBeNull();
  });

  /** A preview of target t1 with `files` files to replace, for the request `paths`. */
  const sized = (paths: string[], files: number): StoredPreview => ({
    targetId: 't1', stateId: STATE, paths, place: '/p',
    updated: new Map(Array.from({ length: files }, (_, i) => [`/f${i}`, { sizeHere: i, mtimeHere: '2026-11-02T03:00:00.000Z' }] as const)),
  });
  const keyOf = (preview: StoredPreview) => ({ targetId: preview.targetId, stateId: preview.stateId, paths: preview.paths, place: preview.place });

  it('has the caps the ruling gives', async () => {
    const actual = await vi.importActual<typeof import('./caps.ts')>('./caps.ts');
    expect(actual.PREVIEWS_MAX).toBe(20);
    expect(actual.PREVIEW_ENTRIES_TOTAL_MAX).toBe(2 * actual.PREVIEW_UPDATED_MAX);
  });

  it('keeps at most PREVIEWS_MAX previews, the oldest goes first', () => {
    const store = new PreviewStore(900_000, () => 0);
    const previews = ['/a', '/b', '/c', '/d'].map((one) => sized([one], 1));
    const ids = previews.map((preview) => store.put(preview));
    expect(store.held()).toBe(3);
    expect(store.get(ids[0]!, keyOf(previews[0]!))).toBeNull();
    for (const i of [1, 2, 3]) expect(store.get(ids[i]!, keyOf(previews[i]!))).not.toBeNull();
  });

  it('drops the oldest until the files of all previews fit, and keeps the newest though it alone is over', () => {
    const store = new PreviewStore(900_000, () => 0);
    const a = sized(['/a'], 4);
    const b = sized(['/b'], 4);
    const c = sized(['/c'], 4);
    const ia = store.put(a);
    const ib = store.put(b);
    expect(store.held()).toBe(2);
    // 4 + 4 + 4 = 12 > 10: the oldest goes.
    const ic = store.put(c);
    expect(store.get(ia, keyOf(a))).toBeNull();
    expect(store.get(ib, keyOf(b))).not.toBeNull();
    expect(store.get(ic, keyOf(c))).not.toBeNull();
    // 15 alone is over the cap: every other goes, it stays.
    const d = sized(['/d'], 15);
    const id = store.put(d);
    expect(store.held()).toBe(1);
    expect(store.get(id, keyOf(d))!.updated!.size).toBe(15);
    expect(store.get(ib, keyOf(b))).toBeNull();
    expect(store.get(ic, keyOf(c))).toBeNull();
    // Room again once the large one is replaced by a small one of the same request.
    const small = sized(['/d'], 1);
    const is = store.put(small);
    const ie = store.put(sized(['/e'], 9));
    expect(store.held()).toBe(2);
    expect(store.get(is, keyOf(small))).not.toBeNull();
    expect(store.get(ie, keyOf(sized(['/e'], 0)))).not.toBeNull();
  });

  it('replaces the older preview of the same request', () => {
    const store = new PreviewStore(900_000, () => 0);
    const first = sized(['/a', '/b'], 1);
    const other = sized(['/c'], 1);
    const i1 = store.put(first);
    const io = store.put(other);
    // The same target, state, place and set of paths, in another order.
    const again = sized(['/b', '/a', '/a'], 2);
    const i2 = store.put(again);
    expect(store.get(i1, keyOf(first))).toBeNull();
    expect(store.get(i2, keyOf(first))!.updated!.size).toBe(2);
    expect(store.get(io, keyOf(other))).not.toBeNull();
    expect(store.held()).toBe(2);
  });

  it('purges every expired preview in get, not only the one asked for', () => {
    let now = 0;
    const store = new PreviewStore(1000, () => now);
    store.put(sized(['/a'], 1));
    now = 500;
    const b = sized(['/b'], 1);
    const ib = store.put(b);
    expect(store.held()).toBe(2);
    now = 1000;
    expect(store.get(ib, keyOf(b))).not.toBeNull();
    expect(store.held()).toBe(1);
    now = 1500;
    expect(store.get('nicht-da', keyOf(b))).toBeNull();
    expect(store.held()).toBe(0);
  });
});
