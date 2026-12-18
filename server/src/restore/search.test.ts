import { describe, expect, it, vi } from 'vitest';
import type { RepoAccess, TreeEntry } from '../restic/client.ts';
import { normalizeQuery, searchState } from './search.ts';

const ID = 'a'.repeat(64);
const REPO: RepoAccess = { location: '/ziel', passwordFile: '/pw' };

/** A walkTree over `entries` that stops where onEntry says so; records how often onEntry answered false. */
function fakeWalk(entries: TreeEntry[]) {
  const answers: boolean[] = [];
  const walkTree = vi.fn(async (_repo: RepoAccess, _id: string, _root: string, onEntry: (e: TreeEntry) => boolean) => {
    for (const entry of entries) {
      const more = onEntry(entry);
      answers.push(more);
      if (!more) return { stopped: true };
    }
    return { stopped: false };
  });
  return { walkTree, answers };
}

const file = (p: string): TreeEntry => ({ path: p, name: p.slice(p.lastIndexOf('/') + 1), type: 'file', size: 1, mtime: '2026-11-02T03:00:00+01:00' });

describe('normalizeQuery', () => {
  it('normalizes and refuses what is too short, too long or holds a control character', () => {
    expect(normalizeQuery(' Mi')).toBeNull();
    expect(normalizeQuery('MIET')).toBe('miet');
    expect(normalizeQuery('Ma\u0308r')).toBe('m\u00e4r');
    expect(normalizeQuery('x'.repeat(201))).toBeNull();
    expect(normalizeQuery('x'.repeat(200))).toBe('x'.repeat(200));
    expect(normalizeQuery('ab\nc')).toBeNull();
    expect(normalizeQuery(42)).toBeNull();
    expect(normalizeQuery('  abc  ')).toBe('abc');
  });
});

describe('searchState', () => {
  it('finds names regardless of case and of NFC or NFD', async () => {
    const { walkTree } = fakeWalk([
      file('/Vertr\u00e4ge/MIETVERTRAG.pdf'), file('/Ma\u0308rz/notiz.txt'), file('/M\u00e4rz-Mietzins.txt'), file('/anderes.txt'),
      { path: '/Miete', name: 'Miete', type: 'dir', size: null, mtime: null }, file('/Ma\u0308rz-Bericht.txt'),
    ]);
    const signal = new AbortController().signal;
    const result = await searchState({ walkTree }, REPO, ID, '/mnt/user/Dokumente', 'miet', signal);
    expect(result.truncated).toBe(false);
    expect(result.matches.map((m) => m.path)).toEqual(['/Vertr\u00e4ge/MIETVERTRAG.pdf', '/M\u00e4rz-Mietzins.txt', '/Miete']);
    expect(result.matches[2]).toEqual({ path: '/Miete', type: 'dir', size: null, mtime: null });
    const nfd = await searchState({ walkTree }, REPO, ID, '/mnt/user/Dokumente', 'm\u00e4rz', signal);
    expect(nfd.matches.map((m) => m.path)).toEqual(['/M\u00e4rz-Mietzins.txt', '/Ma\u0308rz-Bericht.txt']);
    // The folder itself is no hit: only names are compared, never the path above them.
    expect(nfd.matches.map((m) => m.path)).not.toContain('/Ma\u0308rz/notiz.txt');
    expect(walkTree).toHaveBeenCalledWith(REPO, ID, '/mnt/user/Dokumente', expect.any(Function), signal);
  });

  it('ends the walk after 500 hits and says so', async () => {
    const { walkTree, answers } = fakeWalk(Array.from({ length: 600 }, (_, i) => file(`/miete-${i}.txt`)));
    const result = await searchState({ walkTree }, REPO, ID, '/r', 'miete', new AbortController().signal);
    expect(result.matches).toHaveLength(500);
    expect(result.truncated).toBe(true);
    expect(answers.at(-1)).toBe(false);
    expect(answers.filter((a) => !a)).toHaveLength(1);
  });

  it('is not truncated with exactly 500 hits', async () => {
    const { walkTree } = fakeWalk(Array.from({ length: 500 }, (_, i) => file(`/miete-${i}.txt`)));
    const result = await searchState({ walkTree }, REPO, ID, '/r', 'miete', new AbortController().signal);
    expect(result).toMatchObject({ truncated: false });
    expect(result.matches).toHaveLength(500);
  });
});
