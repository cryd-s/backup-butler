import { describe, expect, it } from 'vitest';
import type { DirListing } from '../restic/client.ts';
import { BrowseCache, TtlCache } from './cache.ts';

/** A found folder with `count` files. */
function listing(count: number): DirListing {
  return {
    found: true,
    truncated: false,
    entries: Array.from({ length: count }, (_, i) => ({ name: `f${i}`, type: 'file' as const, size: i, mtime: null })),
  };
}

describe('BrowseCache', () => {
  it('evicts by folders and by entries', () => {
    const cache = new BrowseCache({ folders: 3, entries: 10 });
    cache.set('a', listing(1));
    cache.set('b', listing(1));
    cache.set('c', listing(1));
    cache.set('d', listing(1));
    // Four folders: the oldest goes.
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toEqual(listing(1));
    expect(cache.get('c')).toEqual(listing(1));
    expect(cache.get('d')).toEqual(listing(1));

    const byEntries = new BrowseCache({ folders: 3, entries: 10 });
    byEntries.set('x', listing(4));
    byEntries.set('y', listing(4));
    byEntries.set('z', listing(8));
    // 4 + 4 + 8 = 16: the older ones go until at most 10 are left.
    expect(byEntries.get('x')).toBeUndefined();
    expect(byEntries.get('y')).toBeUndefined();
    expect(byEntries.get('z')).toEqual(listing(8));
  });

  it('keeps one key once and counts its entries anew when it is set again', () => {
    const cache = new BrowseCache({ folders: 3, entries: 10 });
    cache.set('a', listing(4));
    cache.set('a', listing(4));
    cache.set('b', listing(4));
    expect(cache.get('a')).toEqual(listing(4));
    expect(cache.get('b')).toEqual(listing(4));
  });
});

describe('TtlCache', () => {
  it('forgets a value after ttlMs', () => {
    let now = 1_000;
    const cache = new TtlCache<string, number>(60_000, () => now);
    cache.set('k', 1);
    now += 59_999;
    expect(cache.get('k')).toBe(1);
    now += 1;
    expect(cache.get('k')).toBeUndefined();
  });

  it('deletes one key and clears all', () => {
    const cache = new TtlCache<string, number>(60_000, () => 0);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.delete('a');
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    cache.clear();
    expect(cache.get('b')).toBeUndefined();
  });
});
