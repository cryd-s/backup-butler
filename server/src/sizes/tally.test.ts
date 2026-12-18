import { describe, expect, it } from 'vitest';
import type { TreeEntry } from '../restic/client.ts';
import { SIZE_DEPTH, SizeTally, SizeTree, sizeTreeOf } from './tally.ts';

// The sizes of the folders of one state, added up in one walk in restic's order.

const ROOT = '/mnt/user/medien';

const dir = (p: string): TreeEntry => ({ path: p, name: p.slice(p.lastIndexOf('/') + 1), type: 'dir', size: null, mtime: null });
const file = (p: string, size: number): TreeEntry => ({ path: p, name: p.slice(p.lastIndexOf('/') + 1), type: 'file', size, mtime: null });

/** The folders above `root`, as a walk of the whole state prints them before it. */
function above(root: string): TreeEntry[] {
  const parts = root.split('/').filter(Boolean);
  return parts.slice(0, -1).map((_, at) => dir(`/${parts.slice(0, at + 1).join('/')}`));
}

function tallied(roots: string[], nodes: TreeEntry[], opts: { depth?: number; dirsMax?: number } = {}): SizeTree {
  const tally = new SizeTally(roots, opts);
  for (const node of nodes) tally.add(node);
  return sizeTreeOf(tally.finish(), opts.depth ?? SIZE_DEPTH)!;
}

describe('SizeTally', () => {
  it('adds every file to each folder above it, and counts the files', () => {
    const tree = tallied([ROOT], [
      ...above(ROOT),
      dir(ROOT),
      dir(`${ROOT}/plex`),
      dir(`${ROOT}/plex/Cache`),
      file(`${ROOT}/plex/Cache/a.jpg`, 10),
      file(`${ROOT}/plex/Cache/b.jpg`, 20),
      dir(`${ROOT}/plex/Metadata`),
      dir(`${ROOT}/plex/Metadata/tief`),
      file(`${ROOT}/plex/Metadata/tief/c.xml`, 5),
      file(`${ROOT}/plex/top.db`, 100),
      dir(`${ROOT}/leer`),
      file(`${ROOT}/liesmich.txt`, 1),
      // A link is no file: it counts nowhere.
      { path: `${ROOT}/verweis`, name: 'verweis', type: 'link', size: 7, mtime: null },
      // Outside the root: counts nowhere.
      file('/mnt/user/anders.txt', 1000),
    ]);
    expect(tree.folder(ROOT, [])).toEqual({
      totalBytes: 136, tooDeep: false,
      entries: [{ name: 'leer', bytes: 0, files: 0 }, { name: 'plex', bytes: 135, files: 4 }],
    });
    expect(tree.folder(ROOT, ['plex'])).toEqual({
      totalBytes: 135, tooDeep: false,
      entries: [{ name: 'Cache', bytes: 30, files: 2 }, { name: 'Metadata', bytes: 5, files: 1 }],
    });
    expect(tree.folder(ROOT, ['plex', 'Metadata', 'tief'])).toEqual({ totalBytes: 5, tooDeep: false, entries: [] });
    // A folder the state does not hold.
    expect(tree.folder(ROOT, ['fehlt'])).toEqual({ totalBytes: null, tooDeep: false, entries: [] });
    expect(tree.folder(ROOT, ['plex', 'fehlt', 'auch'])).toEqual({ totalBytes: null, tooDeep: false, entries: [] });
    // A root the state does not hold.
    expect(tree.folder('/mnt/user/anders', [])).toEqual({ totalBytes: null, tooDeep: false, entries: [] });
  });

  it('keeps several roots apart', () => {
    const one = '/mnt/user/appdata/plex';
    const two = '/mnt/cache/appdata/plex-db';
    const tree = tallied([one, two], [
      ...above(two),
      dir(two),
      file(`${two}/x.db`, 7),
      ...above(one).slice(1),
      dir(one),
      dir(`${one}/Cache`),
      file(`${one}/Cache/a`, 3),
    ]);
    expect(tree.folder(one, [])).toEqual({ totalBytes: 3, tooDeep: false, entries: [{ name: 'Cache', bytes: 3, files: 1 }] });
    expect(tree.folder(two, [])).toEqual({ totalBytes: 7, tooDeep: false, entries: [] });
  });

  it('keeps folders down to SIZE_DEPTH levels below a root; deeper ones count in their parents', () => {
    expect(SIZE_DEPTH).toBe(8);
    const parts = Array.from({ length: 11 }, (_, at) => `e${at + 1}`);
    const nodes = [...above(ROOT), dir(ROOT)];
    for (let at = 1; at <= parts.length; at++) nodes.push(dir(`${ROOT}/${parts.slice(0, at).join('/')}`));
    nodes.push(file(`${ROOT}/${parts.join('/')}/tief.bin`, 42));
    const tree = tallied([ROOT], nodes);
    expect(tree.folder(ROOT, [])).toEqual({ totalBytes: 42, tooDeep: false, entries: [{ name: 'e1', bytes: 42, files: 1 }] });
    expect(tree.folder(ROOT, parts.slice(0, 7))).toEqual({ totalBytes: 42, tooDeep: false, entries: [{ name: 'e8', bytes: 42, files: 1 }] });
    // Level 8 is kept, its folders are not.
    expect(tree.folder(ROOT, parts.slice(0, 8))).toEqual({ totalBytes: 42, tooDeep: true, entries: [] });
    expect(tree.folder(ROOT, parts.slice(0, 9))).toEqual({ totalBytes: null, tooDeep: true, entries: [] });
    expect(tree.folder(ROOT, parts.slice(0, 11))).toEqual({ totalBytes: null, tooDeep: true, entries: [] });
    // A smaller depth (as a test or a file of its own gives it).
    const shallow = tallied([ROOT], nodes, { depth: 2 });
    expect(shallow.folder(ROOT, ['e1'])).toEqual({ totalBytes: 42, tooDeep: false, entries: [{ name: 'e2', bytes: 42, files: 1 }] });
    expect(shallow.folder(ROOT, ['e1', 'e2'])).toEqual({ totalBytes: 42, tooDeep: true, entries: [] });
  });

  it('stops giving folders from level 4 an entry once the cap is reached; levels 1 to 3 always get one', () => {
    const nodes = [...above(ROOT), dir(ROOT)];
    // Six folders of the first levels, then the cap (6) is reached.
    nodes.push(dir(`${ROOT}/a`), dir(`${ROOT}/a/b`), dir(`${ROOT}/a/b/c`), dir(`${ROOT}/a/b/c/d`), dir(`${ROOT}/a/b/c/d/e`));
    nodes.push(file(`${ROOT}/a/b/c/d/e/f.bin`, 4));
    nodes.push(dir(`${ROOT}/a/b/c/d2`), file(`${ROOT}/a/b/c/d2/g.bin`, 6));
    nodes.push(dir(`${ROOT}/z`), dir(`${ROOT}/z/y`), dir(`${ROOT}/z/y/x`), file(`${ROOT}/z/y/x/h.bin`, 1));
    const tree = tallied([ROOT], nodes, { dirsMax: 6 });
    expect(tree.size).toBe(9);
    expect(tree.folder(ROOT, [])).toEqual({
      totalBytes: 11, tooDeep: false, entries: [{ name: 'a', bytes: 10, files: 2 }, { name: 'z', bytes: 1, files: 1 }],
    });
    expect(tree.folder(ROOT, ['a', 'b', 'c'])).toEqual({ totalBytes: 10, tooDeep: true, entries: [{ name: 'd', bytes: 4, files: 1 }] });
    expect(tree.folder(ROOT, ['a', 'b', 'c', 'd'])).toEqual({ totalBytes: 4, tooDeep: false, entries: [{ name: 'e', bytes: 4, files: 1 }] });
    expect(tree.folder(ROOT, ['a', 'b', 'c', 'd2'])).toEqual({ totalBytes: null, tooDeep: true, entries: [] });
    expect(tree.folder(ROOT, ['z', 'y', 'x'])).toEqual({ totalBytes: 1, tooDeep: false, entries: [] });
  });

  it('refuses a walk out of restic\'s order', () => {
    const tally = new SizeTally([ROOT]);
    tally.add(dir('/mnt'));
    expect(() => tally.add(file('/srv/x', 1))).toThrow();
  });

  it('counts what it saw', () => {
    const tally = new SizeTally([ROOT]);
    for (const node of [...above(ROOT), dir(ROOT), file(`${ROOT}/a`, 1)]) tally.add(node);
    // /mnt, /mnt/user, the root and its file.
    expect(tally.seen).toBe(4);
  });

  it('reads back only well-formed folders', () => {
    expect(sizeTreeOf([[-1, ROOT, 3, 1, 0], [0, 'a', 3, 1, 0]], SIZE_DEPTH)).not.toBeNull();
    for (const bad of [
      [[0, ROOT, 3, 1, 0]],
      [[-1, ROOT, 3, 1, 0], [5, 'a', 3, 1, 0]],
      [[-1, ROOT, -3, 1, 0]],
      [[-1, ROOT, 3, 1.5, 0]],
      [[-1, ROOT, 3, 1, 0], [0, 'a/b', 3, 1, 0]],
      [[-1, ROOT, 3, 1, 0, 'mehr']],
      [['x']],
      'kein Feld',
    ]) {
      expect(sizeTreeOf(bad as never, SIZE_DEPTH)).toBeNull();
    }
  });
});
