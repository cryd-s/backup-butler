import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirEntry, DirListing, PreviewItem, RepoAccess, TreeEntry } from '../restic/client.ts';
import { includesAfter, previewChanged, previewPlace, type PlacePreview } from './preview.ts';

// The cap of the files a preview keeps, small enough for a test.
vi.mock('./caps.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./caps.ts')>();
  return { ...actual, PREVIEW_UPDATED_MAX: 2 };
});

const ID = 'd'.repeat(64);
const ROOT = '/mnt/user/Dokumente';
const REPO: RepoAccess = { location: '/ziel', passwordFile: '/pw' };

/** Whether this machine lets a test create symbolic links (Windows only with the right to, else EPERM). */
const canLink = ((): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-link-'));
  try {
    fs.mkdirSync(path.join(dir, 'd'));
    fs.symlinkSync(path.join(dir, 'd'), path.join(dir, 'l'), 'dir');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();
const NO_LINKS = 'symbolic links cannot be created on this machine (Windows without the right to); CI on Linux runs it';

const item = (p: string, action: PreviewItem['action'], isDir = false, size = isDir ? 0 : 5): PreviewItem => ({ path: p, action, isDir, size });
const entry = (name: string, type: DirEntry['type']): DirEntry => ({ name, type, size: type === 'file' ? 5 : null, mtime: null });

/**
 * A state as restic would list it: the folders of the tree (relative to ROOT) with their entries. restorePreview hands
 * `items` to onItem; listDir and walkTree answer from `tree`.
 */
function fakeRestic(items: PreviewItem[], tree: Record<string, DirEntry[]>) {
  const restorePreview = vi.fn(async (_repo: RepoAccess, _id: string, _root: string, _includes: string[], _target: string,
    onItem: (item: PreviewItem) => void) => {
    for (const one of items) onItem(one);
    return { restored: 0, updated: 0, unchanged: 0 };
  });
  const listDir = vi.fn(async (_repo: RepoAccess, _id: string, treePath: string): Promise<DirListing> => {
    const rel = treePath === ROOT ? '/' : treePath.slice(ROOT.length);
    const entries = tree[rel];
    return entries === undefined ? { found: false, entries: [], truncated: false } : { found: true, entries, truncated: false };
  });
  const walkTree = vi.fn(async (_repo: RepoAccess, _id: string, _root: string, onEntry: (e: TreeEntry) => boolean) => {
    for (const [dir, entries] of Object.entries(tree)) {
      for (const e of entries) {
        if (!onEntry({ ...e, path: dir === '/' ? `/${e.name}` : `${dir}/${e.name}` })) return { stopped: true };
      }
    }
    return { stopped: false };
  });
  return { restorePreview, listDir, walkTree };
}

/** Creates `files` (relative path -> content) below `dir`, with their folders. */
function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

describe('previewPlace', () => {
  let tmp: string;
  let place: string;
  const signal = new AbortController().signal;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-preview-')));
    place = path.join(tmp, 'Dokumente');
    fs.mkdirSync(place);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** The state of the tests with a link: Verträge/alt is a folder there, Scans holds a.pdf and b.pdf. */
  const linkTree = (): Record<string, DirEntry[]> => ({
    '/': [entry('Scans', 'dir'), entry('Verträge', 'dir')],
    '/Scans': [entry('a.pdf', 'file'), entry('b.pdf', 'file')],
    '/Verträge': [entry('alt', 'dir'), entry('neu.txt', 'file')],
    '/Verträge/alt': [entry('x.txt', 'file')],
  });
  const linkItems = (): PreviewItem[] => [
    item('/Scans/a.pdf', 'updated'), item('/Scans/b.pdf', 'restored'), item('/Scans', 'unchanged', true),
    item('/Verträge/alt/x.txt', 'restored'), item('/Verträge/alt', 'unchanged', true), item('/Verträge/neu.txt', 'updated'),
    item('/Verträge', 'unchanged', true),
  ];

  it.skipIf(!canLink)('skips the chosen path above a link or a type change and leaves it out of the counts', async () => {
    // Here: Verträge/alt is a link to a folder outside the place; Scans/a.pdf differs from the state.
    const outside = path.join(tmp, 'draussen');
    fs.mkdirSync(outside);
    writeFiles(place, { 'Scans/a.pdf': 'hier anders', 'Verträge/neu.txt': 'auch anders' });
    fs.symlinkSync(outside, path.join(place, 'Verträge', 'alt'), 'dir');

    const restic = fakeRestic(linkItems(), linkTree());
    const chosen = await previewPlace(restic, REPO, { stateId: ID, treeRoot: ROOT, chosen: ['/Verträge', '/Scans'], place }, signal);
    expect(restic.restorePreview).toHaveBeenCalledWith(REPO, ID, ROOT, ['/Verträge', '/Scans'], place, expect.any(Function), signal);
    expect(chosen.skipped).toEqual([{ path: '/Verträge', why: 'link' }]);
    // Nothing below /Verträge is counted or kept: only Scans.
    expect(chosen.counts).toEqual({ restored: 1, updated: 1, unchanged: 0 });
    expect([...chosen.updated!.keys()]).toEqual(['/Scans/a.pdf']);

    // The whole folder: the chosen paths are the entries at the top.
    const whole = await previewPlace(fakeRestic(linkItems(), linkTree()), REPO, { stateId: ID, treeRoot: ROOT, chosen: [], place }, signal);
    expect(whole.skipped).toEqual([{ path: '/Verträge', why: 'link' }]);
    expect(whole.counts).toEqual({ restored: 1, updated: 1, unchanged: 0 });
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('takes out a chosen path where a folder stands in place of a file of the state', async () => {
    // Here a.pdf is a folder; in the state a file.
    fs.mkdirSync(path.join(place, 'Scans', 'a.pdf'), { recursive: true });
    writeFiles(place, { 'Verträge/neu.txt': 'anders' });
    const items = [item('/Scans/a.pdf', 'updated'), item('/Scans', 'unchanged', true), item('/Verträge/neu.txt', 'updated'), item('/Verträge', 'unchanged', true)];
    const tree = { '/': [entry('Scans', 'dir'), entry('Verträge', 'dir')], '/Scans': [entry('a.pdf', 'file')], '/Verträge': [entry('neu.txt', 'file')] };
    const result = await previewPlace(fakeRestic(items, tree), REPO, { stateId: ID, treeRoot: ROOT, chosen: ['/Scans', '/Verträge'], place }, signal);
    expect(result.skipped).toEqual([{ path: '/Scans', why: 'type' }]);
    expect(result.counts).toEqual({ restored: 0, updated: 1, unchanged: 0 });
    expect([...result.updated!.keys()]).toEqual(['/Verträge/neu.txt']);
  });

  it('takes the kind in the state from its listing, not from the preview (an empty folder looks like a file there)', async () => {
    // In the state Leer is an empty folder (restic's line looks like an empty file); here it is a file.
    writeFiles(place, { 'Leer': '' });
    const items = [item('/Leer', 'restored', false, 0)];
    const tree = { '/': [entry('Leer', 'dir')] };
    const restic = fakeRestic(items, tree);
    const result = await previewPlace(restic, REPO, { stateId: ID, treeRoot: ROOT, chosen: [], place }, signal);
    expect(result.skipped).toEqual([{ path: '/Leer', why: 'type' }]);
    expect(result.counts).toEqual({ restored: 0, updated: 0, unchanged: 0 });
    expect(restic.listDir).toHaveBeenCalledWith(REPO, ID, ROOT, expect.any(Number), signal);
    expect(restic.walkTree).not.toHaveBeenCalled();
  });

  // C1, I4 (final review): restic says `restored` for every node that is no plain first-name file (a link, a device, a
  // further name of a hard link, a file it could not read) and with if-changed removes whatever stands there first. So
  // its word never means „is not there" for something that is here.
  describe('never takes restored for something that is here', () => {
    const run = (items: PreviewItem[], tree: Record<string, DirEntry[]>, chosen: string[] = []) =>
      previewPlace(fakeRestic(items, tree), REPO, { stateId: ID, treeRoot: ROOT, chosen, place }, signal);

    it('a link of the state where a regular file is here: the path is taken out, not counted as missing', async () => {
      writeFiles(place, { 'l.txt': 'MEINE NEUERE DATEI', 'f.txt': 'f' });
      const result = await run([item('/f.txt', 'unchanged'), item('/l.txt', 'restored', false, 0)],
        { '/': [entry('f.txt', 'file'), entry('l.txt', 'link')] });
      expect(result.skipped).toEqual([{ path: '/l.txt', why: 'type' }]);
      expect(result.counts).toEqual({ restored: 0, updated: 0, unchanged: 1 });
      expect([...result.updated!.keys()]).toEqual([]);
    });

    it('a link or a special file of the state where a folder is here: taken out', async () => {
      fs.mkdirSync(path.join(place, 'l'));
      fs.mkdirSync(path.join(place, 'p'));
      const result = await run([item('/l', 'restored', false, 0), item('/p', 'restored', false, 0)],
        { '/': [entry('l', 'link'), entry('p', 'other')] });
      expect(result.skipped).toEqual([{ path: '/l', why: 'type' }, { path: '/p', why: 'type' }]);
      expect(result.counts).toEqual({ restored: 0, updated: 0, unchanged: 0 });
    });

    it('a special file of the state (a device, a pipe, a socket) where a regular file is here: taken out', async () => {
      writeFiles(place, { 'Unter/pipe': 'eine datei' });
      const result = await run([item('/Unter/pipe', 'restored', false, 0), item('/Unter', 'unchanged', true)],
        { '/': [entry('Unter', 'dir')], '/Unter': [entry('pipe', 'other')] }, ['/Unter']);
      expect(result.skipped).toEqual([{ path: '/Unter', why: 'type' }]);
      expect(result.counts).toEqual({ restored: 0, updated: 0, unchanged: 0 });
    });

    it('a link of the state that is not here: missing, as restic says', async () => {
      const result = await run([item('/l.txt', 'restored', false, 0)], { '/': [entry('l.txt', 'link')] });
      expect(result).toEqual({ counts: { restored: 1, updated: 0, unchanged: 0 }, updated: new Map(), skipped: [] });
    });

    it('a file of the state that restic calls restored while a regular file is here: listed as differing', async () => {
      // As the second name of a hard link, or a file restic could not read in its dry run.
      writeFiles(place, { 'zweit.txt': 'sieben', 'erst.txt': 'sieben' });
      const time = new Date('2026-10-05T08:09:10.000Z');
      fs.utimesSync(path.join(place, 'zweit.txt'), time, time);
      const result = await run([item('/erst.txt', 'unchanged'), item('/zweit.txt', 'restored')],
        { '/': [entry('erst.txt', 'file'), entry('zweit.txt', 'file')] });
      expect(result.skipped).toEqual([]);
      expect(result.counts).toEqual({ restored: 0, updated: 1, unchanged: 1 });
      expect([...result.updated!.entries()]).toEqual([['/zweit.txt', { sizeHere: 6, mtimeHere: '2026-10-05T08:09:10.000Z' }]]);
      // Replacing it needs it in what the dialog showed.
      expect(previewChanged(new Map(), result)).toEqual(['/zweit.txt']);
    });

    it('keeps unchanged and updated as restic says for a file of the state that is a file here', async () => {
      writeFiles(place, { 'a.txt': 'a', 'b.txt': 'anders' });
      const result = await run([item('/a.txt', 'unchanged'), item('/b.txt', 'updated')],
        { '/': [entry('a.txt', 'file'), entry('b.txt', 'file')] });
      expect(result.counts).toEqual({ restored: 0, updated: 1, unchanged: 1 });
      expect([...result.updated!.keys()]).toEqual(['/b.txt']);
    });

    it('never counts a folder of the state that is a folder here as a file (I4: an untouched empty folder)', async () => {
      // An untouched place with an empty folder: restic's line for it looks like an empty file that is missing.
      writeFiles(place, { 'a.txt': 'a', 'Voll/b.txt': 'b' });
      fs.mkdirSync(path.join(place, 'Leer'));
      const items = [
        item('/a.txt', 'unchanged'), item('/Leer', 'restored', false, 0), item('/Voll/b.txt', 'unchanged'), item('/Voll', 'unchanged', true),
      ];
      const tree = { '/': [entry('a.txt', 'file'), entry('Leer', 'dir'), entry('Voll', 'dir')], '/Voll': [entry('b.txt', 'file')] };
      for (const action of ['restored', 'unchanged', 'updated'] as const) {
        items[1] = item('/Leer', action, false, 0);
        const result = await run(items, tree);
        expect(result.skipped).toEqual([]);
        expect(result.counts).toEqual({ restored: 0, updated: 0, unchanged: 2 });
        expect([...result.updated!.keys()]).toEqual([]);
      }
    });
  });

  it('takes a file on the way as a type change', async () => {
    // Here Verträge is a file; in the state a folder with a file in it.
    writeFiles(place, { 'Verträge': 'eine datei' });
    const items = [item('/Verträge/neu.txt', 'restored'), item('/Verträge', 'restored', true)];
    const tree = { '/': [entry('Verträge', 'dir')], '/Verträge': [entry('neu.txt', 'file')] };
    const result = await previewPlace(fakeRestic(items, tree), REPO, { stateId: ID, treeRoot: ROOT, chosen: ['/Verträge/neu.txt'], place }, signal);
    expect(result.skipped).toEqual([{ path: '/Verträge/neu.txt', why: 'type' }]);
    expect(result.counts).toEqual({ restored: 0, updated: 0, unchanged: 0 });
  });

  it('takes out the chosen paths below a folder on their way that the preview names', async () => {
    // restic names the folders above a chosen path too; one of them is a file here.
    writeFiles(place, { 'Verträge': 'eine datei' });
    const items = [item('/Verträge', 'restored', true)];
    const tree = { '/': [entry('Verträge', 'dir')], '/Verträge': [entry('neu.txt', 'file')] };
    const result = await previewPlace(fakeRestic(items, tree), REPO, { stateId: ID, treeRoot: ROOT, chosen: ['/Verträge/neu.txt'], place }, signal);
    expect(result.skipped).toEqual([{ path: '/Verträge/neu.txt', why: 'type' }]);
  });

  it('asks the state once with walkTree when more parent folders than WALK_PARENTS_MAX are there', async () => {
    const names = Array.from({ length: 51 }, (_, i) => `ordner-${i}`);
    for (const name of names) writeFiles(place, { [`${name}/a.txt`]: 'hier' });
    // ordner-7/a.txt is a folder in the state, a file here.
    const items = names.flatMap((name) => [item(`/${name}/a.txt`, name === 'ordner-7' ? 'restored' : 'unchanged', false, 4), item(`/${name}`, 'unchanged', true)]);
    const tree: Record<string, DirEntry[]> = { '/': names.map((name) => entry(name, 'dir')) };
    for (const name of names) tree[`/${name}`] = [entry('a.txt', name === 'ordner-7' ? 'dir' : 'file')];
    const restic = fakeRestic(items, tree);
    const result = await previewPlace(restic, REPO, { stateId: ID, treeRoot: ROOT, chosen: [], place }, signal);
    expect(restic.listDir).not.toHaveBeenCalled();
    expect(restic.walkTree).toHaveBeenCalledTimes(1);
    expect(restic.walkTree).toHaveBeenCalledWith(REPO, ID, ROOT, expect.any(Function), signal);
    expect(result.skipped).toEqual([{ path: '/ordner-7', why: 'type' }]);
    expect(result.counts).toEqual({ restored: 0, updated: 0, unchanged: 50 });
  });

  it('finds nothing where nothing of the way is there yet', async () => {
    const items = [item('/Neu/a.txt', 'restored'), item('/Neu', 'restored', true)];
    const restic = fakeRestic(items, { '/': [entry('Neu', 'dir')], '/Neu': [entry('a.txt', 'file')] });
    const result = await previewPlace(restic, REPO, { stateId: ID, treeRoot: ROOT, chosen: [], place }, signal);
    expect(result).toEqual({ counts: { restored: 1, updated: 0, unchanged: 0 }, updated: new Map(), skipped: [] });
    // Nothing there: the kind in the state is not needed.
    expect(restic.listDir).not.toHaveBeenCalled();
    expect(restic.walkTree).not.toHaveBeenCalled();
  });

  it('takes the chosen path out when the state does not name the kind of an entry that is here', async () => {
    // x.txt is here, but neither the listing nor the walk of the state names it: its kind is not proven.
    writeFiles(place, { 'x.txt': 'hier', 'y.txt': 'auch hier' });
    const items = [item('/x.txt', 'unchanged'), item('/y.txt', 'updated')];
    const restic = fakeRestic(items, { '/': [entry('y.txt', 'file')] });
    const result = await previewPlace(restic, REPO, { stateId: ID, treeRoot: ROOT, chosen: [], place }, signal);
    expect(restic.walkTree).toHaveBeenCalledTimes(1);
    expect(result.skipped).toEqual([{ path: '/x.txt', why: 'type' }]);
    expect(result.counts).toEqual({ restored: 0, updated: 1, unchanged: 0 });
    expect([...result.updated!.keys()]).toEqual(['/y.txt']);
  });

  it('goes through several thousand entries under a thousand chosen paths with findings', async () => {
    // Here: d7 is a file where the state has a folder; d42/sub is a file where the state has a folder. Nothing else.
    writeFiles(place, { 'd7': 'datei', 'd42/sub': 'datei' });
    const chosen = Array.from({ length: 1000 }, (_, i) => `/d${i}/sub`);
    const items: PreviewItem[] = [];
    const tree: Record<string, DirEntry[]> = { '/': [] };
    for (let i = 0; i < 1000; i++) {
      for (let j = 0; j < 5; j++) items.push(item(`/d${i}/sub/f${j}.txt`, 'restored'));
      // restic names the folders on the way too: the chosen one and the one above it.
      items.push(item(`/d${i}/sub`, 'restored', true), item(`/d${i}`, 'restored', true));
      tree['/']!.push(entry(`d${i}`, 'dir'));
      tree[`/d${i}`] = [entry('sub', 'dir')];
      tree[`/d${i}/sub`] = Array.from({ length: 5 }, (_, j) => entry(`f${j}.txt`, 'file'));
    }
    const result = await previewPlace(fakeRestic(items, tree), REPO, { stateId: ID, treeRoot: ROOT, chosen, place }, signal);
    expect(result.skipped).toEqual([{ path: '/d7/sub', why: 'type' }, { path: '/d42/sub', why: 'type' }]);
    expect(result.counts).toEqual({ restored: 998 * 5, updated: 0, unchanged: 0 });
  });

  it('collects every updated file with size and time here', async () => {
    writeFiles(place, { 'a.txt': 'zwölf bytes!', 'Unter/b.txt': 'drei' });
    const time = new Date('2026-10-05T08:09:10.000Z');
    fs.utimesSync(path.join(place, 'a.txt'), time, time);
    fs.utimesSync(path.join(place, 'Unter', 'b.txt'), time, time);
    const items = [item('/a.txt', 'updated'), item('/Unter/b.txt', 'updated'), item('/Unter', 'unchanged', true)];
    const tree = { '/': [entry('a.txt', 'file'), entry('Unter', 'dir')], '/Unter': [entry('b.txt', 'file')] };
    const result = await previewPlace(fakeRestic(items, tree), REPO, { stateId: ID, treeRoot: ROOT, chosen: [], place }, signal);
    expect(result.counts).toEqual({ restored: 0, updated: 2, unchanged: 0 });
    expect([...result.updated!.entries()]).toEqual([
      ['/a.txt', { sizeHere: Buffer.byteLength('zwölf bytes!'), mtimeHere: '2026-10-05T08:09:10.000Z' }],
      ['/Unter/b.txt', { sizeHere: 4, mtimeHere: '2026-10-05T08:09:10.000Z' }],
    ]);
  });

  it('gives up the list beyond the cap but keeps counting', async () => {
    writeFiles(place, { 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
    const items = [item('/a.txt', 'updated'), item('/b.txt', 'updated'), item('/c.txt', 'updated'), item('/d.txt', 'restored')];
    const tree = { '/': [entry('a.txt', 'file'), entry('b.txt', 'file'), entry('c.txt', 'file'), entry('d.txt', 'file')] };
    const result = await previewPlace(fakeRestic(items, tree), REPO, { stateId: ID, treeRoot: ROOT, chosen: [], place }, signal);
    expect(result.updated).toBeNull();
    expect(result.counts).toEqual({ restored: 1, updated: 3, unchanged: 0 });
  });

  it('goes through the given lstat for the files here', async () => {
    writeFiles(place, { 'a.txt': 'a' });
    const lstat = vi.fn(fs.promises.lstat);
    const items = [item('/a.txt', 'updated')];
    await previewPlace(fakeRestic(items, { '/': [entry('a.txt', 'file')] }), REPO, { stateId: ID, treeRoot: ROOT, chosen: [], place }, signal, lstat as unknown as typeof fs.promises.lstat);
    expect(lstat).toHaveBeenCalledWith(path.join(place, 'a.txt'));
  });

  it('throws when the preview fails', async () => {
    const restic = fakeRestic([], {});
    restic.restorePreview.mockRejectedValueOnce(new Error('kaputt'));
    await expect(previewPlace(restic, REPO, { stateId: ID, treeRoot: ROOT, chosen: [], place }, signal)).rejects.toThrow('kaputt');
  });
});

describe('includesAfter', () => {
  const top = (names: string[]) => vi.fn(async () => names);

  it('leaves out what the walk took out', async () => {
    expect(await includesAfter(['/a', '/b'], [{ path: '/a', why: 'link' }], top([]))).toEqual(['/b']);
    const unused = top(['/a']);
    expect(await includesAfter([], [], unused)).toEqual([]);
    expect(unused).not.toHaveBeenCalled();
    expect(await includesAfter([], [{ path: '/a', why: 'type' }], top(['/a', '/b']))).toEqual(['/b']);
    expect(await includesAfter(['/a'], [{ path: '/a', why: 'link' }], top([]))).toBe('nothing');
    expect(await includesAfter([], [{ path: '/a', why: 'link' }], top(['/a']))).toBe('nothing');
  });

  it('leaves out a chosen path that lies in a path taken out', async () => {
    expect(await includesAfter(['/a', '/a/b', '/ab'], [{ path: '/a', why: 'link' }], top([]))).toEqual(['/ab']);
  });

  it('keeps every chosen path without a finding', async () => {
    expect(await includesAfter(['/a', '/b'], [], top([]))).toEqual(['/a', '/b']);
  });
});

describe('previewChanged', () => {
  const at = (sizeHere: number, mtimeHere = '2026-10-05T08:09:10.000Z') => ({ sizeHere, mtimeHere });
  const fresh = (updated: PlacePreview['updated'], count = updated?.size ?? 0): PlacePreview =>
    ({ counts: { restored: 0, updated: count, unchanged: 0 }, updated, skipped: [] });

  it('finds nothing changed with the same data and with a file that went away', () => {
    const stored = new Map([['/a.txt', at(1)], ['/b.txt', at(2)]]);
    expect(previewChanged(stored, fresh(new Map([['/a.txt', at(1)], ['/b.txt', at(2)]])))).toBeNull();
    expect(previewChanged(stored, fresh(new Map([['/a.txt', at(1)]])))).toBeNull();
  });

  it('names a new file to replace and one with another size or time', () => {
    const stored = new Map([['/a.txt', at(1)], ['/b.txt', at(2)]]);
    expect(previewChanged(stored, fresh(new Map([['/a.txt', at(1)], ['/b.txt', at(2)], ['/c.txt', at(3)]])))).toEqual(['/c.txt']);
    expect(previewChanged(stored, fresh(new Map([['/a.txt', at(9)], ['/b.txt', at(2)]])))).toEqual(['/a.txt']);
    expect(previewChanged(stored, fresh(new Map([['/a.txt', at(1)], ['/b.txt', at(2, '2026-10-06T00:00:00.000Z')]])))).toEqual(['/b.txt']);
  });

  it('names at most PREVIEW_NAMES_MAX paths', () => {
    const many = new Map(Array.from({ length: 30 }, (_, i) => [`/f${i}`, at(i)] as const));
    expect(previewChanged(new Map(), fresh(many))).toHaveLength(20);
  });

  it('counts everything as changed when the fresh preview is over the cap', () => {
    const stored = new Map([['/a.txt', at(1)], ['/b.txt', at(2)]]);
    expect(previewChanged(stored, fresh(null, 3))).not.toBeNull();
    // More files to replace than the stored preview held, though the list shows only what it held.
    expect(previewChanged(stored, fresh(new Map([['/a.txt', at(1)], ['/b.txt', at(2)]]), 3))).not.toBeNull();
  });
});
