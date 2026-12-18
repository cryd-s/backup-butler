import { describe, expect, it } from 'vitest';
import type { DirListing } from '../restic/client.ts';
import { entriesPage } from './browse.ts';

function listing(count: number, truncated = false): DirListing {
  return {
    found: true,
    truncated,
    entries: Array.from({ length: count }, (_, i) => ({ name: `f${i}`, type: 'file' as const, size: i, mtime: '2026-11-02T03:00:00+01:00' })),
  };
}

describe('entriesPage', () => {
  it('gives pages of 500, the rest from offset 500, and the total', () => {
    const whole = listing(1203);
    const first = entriesPage(whole, '/Verträge', 0);
    expect(first.path).toBe('/Verträge');
    expect(first.total).toBe(1203);
    expect(first.truncated).toBe(false);
    expect(first.entries).toHaveLength(500);
    expect(first.entries[0]).toEqual({ name: 'f0', type: 'file', size: 0, mtime: '2026-11-02T03:00:00+01:00' });
    const second = entriesPage(whole, '/Verträge', 500);
    expect(second.entries.map((e) => e.name)).toEqual(whole.entries.slice(500, 1000).map((e) => e.name));
    const rest = entriesPage(whole, '/Verträge', 1000);
    expect(rest.entries.map((e) => e.name)).toEqual(whole.entries.slice(1000).map((e) => e.name));
    expect(entriesPage(whole, '/Verträge', 1500).entries).toEqual([]);
  });

  it('passes on that restic was ended at the cap', () => {
    expect(entriesPage(listing(3, true), '/', 0)).toMatchObject({ total: 3, truncated: true });
  });

  it('refuses an offset that is no whole number from 0 on', () => {
    for (const offset of [-1, 1.5, Number.NaN]) expect(() => entriesPage(listing(1), '/', offset)).toThrow(TypeError);
  });
});
