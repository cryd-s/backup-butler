import { describe, expect, it } from 'vitest';
import type { DirListing, EntryType, RepoAccess, TreeEntry } from '../../server/src/restic/client.ts';
import type { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { REL_PATH_MAX, RESTORE_PATHS_MAX, WALK_PARENTS_MAX } from '../../server/src/restore/caps.ts';
import { relPathOf } from '../../server/src/restore/paths.ts';
import type { RestoreJobDeps } from '../../server/src/restore/restore-job.ts';
import { INCLUDE_CHARS_MAX_WIN32 } from './caps.ts';
import { badName, foldedKey, includeChars, narrowForPc, pcFolderName } from './case-names.ts';

const TREE = '/mnt/user/Fotos';
const STATE = 'a'.repeat(64);
const REPO: RepoAccess = { location: '/ziel', passwordFile: '/passwort' };

type Answer = Awaited<ReturnType<NonNullable<RestoreJobDeps['narrow']>>>;
type Node = [path: string, type: EntryType];

/** The parts of a path in the state ('/a/b' → ['a', 'b']). */
function partsOf(rel: string): string[] {
  return rel.slice(1).split('/');
}

/** restic's order: folder by folder, each name by its bytes, a folder before what it holds. */
function treeOrder(a: string, b: string): number {
  const left = partsOf(a);
  const right = partsOf(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const order = Buffer.compare(Buffer.from(left[i]!, 'utf8'), Buffer.from(right[i]!, 'utf8'));
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

/**
 * The entries of a state below TREE, in restic's order: a path ending in '/' is a folder, every other a file; every
 * folder above a path is there too.
 */
function stateOf(paths: string[]): Node[] {
  const nodes = new Map<string, EntryType>();
  for (const given of paths) {
    const isDir = given.endsWith('/');
    const rel = isDir ? given.slice(0, -1) : given;
    const parts = partsOf(rel);
    for (let i = 1; i < parts.length; i++) nodes.set(`/${parts.slice(0, i).join('/')}`, 'dir');
    nodes.set(rel, isDir ? 'dir' : 'file');
  }
  return [...nodes.entries()].sort(([a], [b]) => treeOrder(a, b));
}

function relOf(treePath: string): string {
  if (treePath === TREE) return '/';
  if (!treePath.startsWith(`${TREE}/`)) throw new Error(`not below the folder: ${treePath}`);
  return treePath.slice(TREE.length);
}

function parentOf(rel: string): string {
  const cut = rel.lastIndexOf('/');
  return cut === 0 ? '/' : rel.slice(0, cut);
}

function nameOf(rel: string): string {
  return rel.slice(rel.lastIndexOf('/') + 1);
}

/** restic as a stand-in: it answers from `nodes` in their order, and counts its calls. */
function fakeRestic(nodes: Node[]) {
  const calls = { listDir: [] as string[], walkTree: [] as string[] };
  const restic: Pick<ReadOnlyRestic, 'listDir' | 'walkTree'> = {
    async listDir(repo, id, treePath, max): Promise<DirListing> {
      expect(repo).toBe(REPO);
      expect(id).toBe(STATE);
      calls.listDir.push(treePath);
      const rel = relOf(treePath);
      const children = nodes.filter(([p]) => parentOf(p) === rel);
      return {
        found: rel === '/' || nodes.some(([p, t]) => p === rel && t === 'dir'),
        entries: children.slice(0, max).map(([p, type]) => ({ name: nameOf(p), type, size: null, mtime: null })),
        truncated: children.length > max,
      };
    },
    async walkTree(repo, id, treeRoot, onEntry: (entry: TreeEntry) => boolean) {
      expect(repo).toBe(REPO);
      expect(id).toBe(STATE);
      calls.walkTree.push(treeRoot);
      const rel = relOf(treeRoot);
      const prefix = rel === '/' ? '/' : `${rel}/`;
      for (const [p, type] of nodes) {
        if (!p.startsWith(prefix)) continue;
        const entry = { path: rel === '/' ? p : p.slice(rel.length), name: nameOf(p), type, size: null, mtime: null };
        if (!onEntry(entry)) return { stopped: true };
      }
      return { stopped: false };
    },
  };
  return { restic, calls };
}

/**
 * What restoreJob takes from narrow, else it ends the run before any folder is made: excludes only for the whole
 * folder; every path one of the chosen or below one; [] only for the whole folder; 'nothing' only with a reason. And
 * what restic can take: at most RESTORE_PATHS_MAX paths, on Windows at most INCLUDE_CHARS_MAX_WIN32 characters.
 */
function expectValidAnswer(request: string[], answer: Answer, platform: NodeJS.Platform): void {
  if (answer.excludes.length > 0) expect(answer.paths).toEqual([]);
  if (answer.paths === 'nothing') {
    expect(answer.excludes).toEqual([]);
    expect(answer.skipped.length).toBeGreaterThan(0);
    return;
  }
  if (answer.paths.length === 0) expect(request).toEqual([]);
  if (request.length === 0) expect(answer.paths).toEqual([]);
  for (const p of answer.paths) {
    expect(request.some((chosen) => p === chosen || p.startsWith(`${chosen}/`)), p).toBe(true);
    // The job's check of every path to restore (and stricter than the client's checkIncludes).
    expect(relPathOf(p, { root: false }), JSON.stringify(p)).toBe(p);
  }
  // The client's rule for excludes (checkExcludes): below the folder, no NUL; other control characters are names.
  for (const p of answer.excludes) {
    expect(p.startsWith('/') && !p.includes('\u0000'), JSON.stringify(p)).toBe(true);
    expect(p.slice(1).split('/').every((part) => part !== '' && part !== '.' && part !== '..'), JSON.stringify(p)).toBe(true);
  }
  expect(answer.paths.length).toBeLessThanOrEqual(RESTORE_PATHS_MAX);
  expect(answer.excludes.length).toBeLessThanOrEqual(RESTORE_PATHS_MAX);
  if (platform === 'win32') {
    expect(includeChars(answer.paths, 'include') + includeChars(answer.excludes, 'exclude')).toBeLessThanOrEqual(INCLUDE_CHARS_MAX_WIN32);
  }
}

async function narrowed(nodes: Node[], platform: NodeJS.Platform, request: string[]) {
  const { restic, calls } = fakeRestic(nodes);
  const answer = await narrowForPc(restic, REPO, STATE, TREE, platform)(request, new AbortController().signal);
  expectValidAnswer(request, answer, platform);
  return { answer, calls };
}

/**
 * As `narrowed`, with at most `entriesMax` entries held; also how many entries the walks handed over and whether each
 * walk was ended early (`stopped`).
 */
async function narrowedWithCap(nodes: Node[], platform: NodeJS.Platform, request: string[], entriesMax: number) {
  const { restic, calls } = fakeRestic(nodes);
  let handed = 0;
  const stopped: boolean[] = [];
  const counting: typeof restic = {
    listDir: restic.listDir,
    async walkTree(repo, id, treeRoot, onEntry, signal) {
      const result = await restic.walkTree(repo, id, treeRoot, (entry) => {
        handed++;
        return onEntry(entry);
      }, signal);
      stopped.push(result.stopped);
      return result;
    },
  };
  const answer = await narrowForPc(counting, REPO, STATE, TREE, platform, entriesMax)(request, new AbortController().signal);
  expectValidAnswer(request, answer, platform);
  return { answer, calls, handed, stopped };
}

/** The names Windows does not take, or not as they are (F15), with the kind of entry each is in the tests. */
const BAD_NAMES: Array<[string, 'dir' | 'file']> = [
  ['Bericht: 2026?.txt', 'file'],
  ['CON .txt', 'file'],
  ['COM\u00b9', 'file'],
  ['CONIN$', 'file'],
  ['ende.', 'dir'],
  ['ende ', 'dir'],
  ['BERICH~1.TXT', 'file'],
  ['a\\b', 'file'],
];

function withType(name: string, type: 'dir' | 'file'): string {
  return type === 'dir' ? `${name}/` : name;
}

describe('narrowForPc', () => {
  it('leaves out the later of two names that differ only in case on Windows and macOS', async () => {
    const state = stateOf(['/Bilder/Foto.jpg', '/Bilder/foto.jpg', '/Bilder/x.txt', '/a.txt']);
    // The one that stays is decided by the bytes of the name, not by the order in which restic answers.
    for (const nodes of [state, [...state].reverse()]) {
      for (const platform of ['win32', 'darwin'] as const) {
        const { answer } = await narrowed(nodes, platform, ['/Bilder', '/a.txt']);
        expect(answer).toEqual({
          paths: ['/Bilder/Foto.jpg', '/Bilder/x.txt', '/a.txt'],
          excludes: [],
          skipped: [{ path: '/Bilder/foto.jpg', why: 'case' }],
        });
      }
    }
    // The same twins chosen one by one, in both orders: the later in restic's order falls out.
    for (const request of [['/Bilder/Foto.jpg', '/Bilder/foto.jpg'], ['/Bilder/foto.jpg', '/Bilder/Foto.jpg']]) {
      const { answer, calls } = await narrowed(state, 'win32', request);
      expect(answer).toEqual({ paths: ['/Bilder/Foto.jpg'], excludes: [], skipped: [{ path: '/Bilder/foto.jpg', why: 'case' }] });
      expect(calls.walkTree).toEqual([]);
    }
  });

  it('leaves out names Windows does not allow', async () => {
    const state = stateOf([
      '/Ordner/Bericht: 2026?.txt', '/Ordner/CON .txt', '/Ordner/a\\b', '/Ordner/ende./x.txt', '/Ordner/Foto.jpg',
      '/Ordner/foto.jpg', '/Ordner/ok.txt',
    ]);
    const win = await narrowed(state, 'win32', ['/Ordner']);
    expect(win.answer).toEqual({
      paths: ['/Ordner/Foto.jpg', '/Ordner/ok.txt'],
      excludes: [],
      skipped: [
        { path: '/Ordner/Bericht: 2026?.txt', why: 'name', type: 'file' },
        { path: '/Ordner/CON .txt', why: 'name', type: 'file' },
        { path: '/Ordner/a\\b', why: 'name', type: 'file' },
        { path: '/Ordner/ende.', why: 'name', type: 'dir' },
        { path: '/Ordner/foto.jpg', why: 'case' },
      ],
    });
    // macOS takes every one of these names; only the twin falls out.
    const mac = await narrowed(state, 'darwin', ['/Ordner']);
    expect(mac.answer).toEqual({
      paths: [
        '/Ordner/Bericht: 2026?.txt', '/Ordner/CON .txt', '/Ordner/Foto.jpg', '/Ordner/a\\b', '/Ordner/ende.', '/Ordner/ok.txt',
      ],
      excludes: [],
      skipped: [{ path: '/Ordner/foto.jpg', why: 'case' }],
    });
  });

  it.each(BAD_NAMES)('leaves out %j as a single pick, from the search and in the whole folder', async (name, type) => {
    const bad = `/2024/Reise/${name}`;
    const state = stateOf([withType(bad, type), ...(type === 'dir' ? [`${bad}/innen.txt`] : []), '/2024/Reise/ok.txt', '/2023/ok.txt']);
    const skip = { path: bad, why: 'name', type };

    const single = await narrowed(state, 'win32', [bad]);
    expect(single.answer).toEqual({ paths: 'nothing', excludes: [], skipped: [skip] });
    expect(single.calls.walkTree).toEqual([]);

    const search = await narrowed(state, 'win32', ['/2023/ok.txt', bad]);
    expect(search.answer).toEqual({ paths: ['/2023/ok.txt'], excludes: [], skipped: [skip] });

    const whole = await narrowed(state, 'win32', []);
    // A name with \ cannot be named to restic on Windows: restic reads `--exclude=/a\b` as the path /a/b and would leave
    // out that one instead (tried on 01.12.2026); restic refuses to write the name itself ("invalid child node name").
    expect(whole.answer).toEqual({ paths: [], excludes: name.includes('\\') ? [] : [bad], skipped: [skip] });

    // Neither as a pick nor in the whole folder does macOS leave it out.
    expect((await narrowed(state, 'darwin', [bad])).answer).toEqual({ paths: [bad], excludes: [], skipped: [] });
    expect((await narrowed(state, 'darwin', [])).answer).toEqual({ paths: [], excludes: [], skipped: [] });
  });

  it('leaves out a pick below a folder whose name Windows does not allow', async () => {
    const state = stateOf(['/Fotos: 2024/a.jpg', '/b.jpg']);
    const { answer, calls } = await narrowed(state, 'win32', ['/Fotos: 2024/a.jpg', '/b.jpg']);
    expect(answer).toEqual({ paths: ['/b.jpg'], excludes: [], skipped: [{ path: '/Fotos: 2024/a.jpg', why: 'name', type: 'file' }] });
    expect(calls.walkTree).toEqual([]);
    const alone = await narrowed(state, 'win32', ['/Fotos: 2024/a.jpg']);
    expect(alone.answer).toEqual({ paths: 'nothing', excludes: [], skipped: [{ path: '/Fotos: 2024/a.jpg', why: 'name', type: 'file' }] });
    // A folder chosen below it falls out as a folder, unwalked.
    const deeper = stateOf(['/Fotos: 2024/Juni/a.jpg']);
    const folder = await narrowed(deeper, 'win32', ['/Fotos: 2024/Juni']);
    expect(folder.answer).toEqual({ paths: 'nothing', excludes: [], skipped: [{ path: '/Fotos: 2024/Juni', why: 'name', type: 'dir' }] });
    expect(folder.calls.walkTree).toEqual([]);
  });

  it('leaves out picks below two folders that differ only in case', async () => {
    const state = stateOf(['/Bilder/a.txt', '/bilder/A.txt', '/bilder/b.txt']);
    for (const request of [['/Bilder/a.txt', '/bilder/A.txt'], ['/bilder/A.txt', '/Bilder/a.txt']]) {
      const { answer } = await narrowed(state, 'win32', request);
      expect(answer).toEqual({ paths: ['/Bilder/a.txt'], excludes: [], skipped: [{ path: '/bilder/A.txt', why: 'case' }] });
    }
    // Grouped by the folded whole parent: two different names below the twins both come back (into one folder).
    const both = await narrowed(state, 'win32', ['/bilder/b.txt', '/Bilder/a.txt']);
    expect(both.answer).toEqual({ paths: ['/Bilder/a.txt', '/bilder/b.txt'], excludes: [], skipped: [] });
    // A pick that would land on a file of a chosen folder's twin falls out too.
    const across = await narrowed(state, 'win32', ['/Bilder', '/bilder/A.txt']);
    expect(across.answer).toEqual({ paths: ['/Bilder'], excludes: [], skipped: [{ path: '/bilder/A.txt', why: 'case' }] });
    // A file where the other pick needs a folder of the same name.
    const fileAndFolder = stateOf(['/Bilder/a.txt', '/bilder']);
    const clash = await narrowed(fileAndFolder, 'win32', ['/bilder', '/Bilder/a.txt']);
    expect(clash.answer).toEqual({ paths: ['/Bilder/a.txt'], excludes: [], skipped: [{ path: '/bilder', why: 'case' }] });
  });

  it('leaves out the later of two folders that differ only in case with everything below it', async () => {
    const state = stateOf(['/Bilder/a.txt', '/bilder/a.txt', '/bilder/Juni/b.txt', '/bilder/Juni/B.txt', '/x.txt']);
    for (const nodes of [state, [...state].reverse()]) {
      const whole = await narrowed(nodes, 'win32', []);
      expect(whole.answer).toEqual({ paths: [], excludes: ['/bilder'], skipped: [{ path: '/bilder', why: 'case' }] });
      const chosen = await narrowed(nodes, 'darwin', ['/Bilder', '/bilder', '/x.txt']);
      expect(chosen.answer).toEqual({ paths: ['/Bilder', '/x.txt'], excludes: [], skipped: [{ path: '/bilder', why: 'case' }] });
      // Below a chosen folder: the later twin folder and all it holds fall out, the rest of the way is expanded.
      const nested = stateOf(['/Haus/Bilder/a.txt', '/Haus/bilder/a.txt', '/Haus/bilder/Juni/b.txt', '/Haus/x.txt']);
      const below = await narrowed(nodes === state ? nested : [...nested].reverse(), 'win32', ['/Haus']);
      expect(below.answer).toEqual({
        paths: ['/Haus/Bilder', '/Haus/x.txt'], excludes: [], skipped: [{ path: '/Haus/bilder', why: 'case' }],
      });
    }
  });

  it('walks only chosen folders and lists each parent once', async () => {
    const files = [
      ...Array.from({ length: 150 }, (_, i) => `/Juni/bild-${String(i).padStart(3, '0')}.jpg`),
      ...Array.from({ length: 150 }, (_, i) => `/Juli/bild-${String(i).padStart(3, '0')}.jpg`),
    ];
    const { answer, calls } = await narrowed(stateOf(files), 'win32', files);
    expect(calls.listDir.sort()).toEqual([`${TREE}/Juli`, `${TREE}/Juni`]);
    expect(calls.walkTree).toEqual([]);
    expect(answer).toEqual({ paths: [...files].sort(treeOrder), excludes: [], skipped: [] });
  });

  it('leaves out what the whole folder holds as excludes and expands nothing', async () => {
    const state = stateOf(['/Bilder/Foto.jpg', '/Bilder/foto.jpg', '/Bericht: 2026?.txt', '/ok.txt']);
    const { answer, calls } = await narrowed(state, 'win32', []);
    expect(calls.walkTree).toEqual([TREE]);
    expect(calls.listDir).toEqual([]);
    // In restic's order: "Bericht: 2026?.txt" comes before "Bilder".
    expect(answer).toEqual({
      paths: [],
      excludes: ['/Bericht: 2026?.txt', '/Bilder/foto.jpg'],
      skipped: [{ path: '/Bericht: 2026?.txt', why: 'name', type: 'file' }, { path: '/Bilder/foto.jpg', why: 'case' }],
    });
    // Nothing to leave out: nothing at all.
    expect((await narrowed(stateOf(['/a.txt', '/b/c.txt']), 'win32', [])).answer).toEqual({ paths: [], excludes: [], skipped: [] });
  });

  it('names the first name when a whole chosen entry falls out', async () => {
    const many = Array.from({ length: 1198 }, (_, i) => `/Fotos/c${String(i).padStart(4, '0')}.jpg`);
    const state = stateOf([...many, '/Fotos/B.jpg', '/Fotos/b.jpg', '/Rest.txt']);
    const { answer } = await narrowed(state, 'win32', ['/Fotos', '/Rest.txt']);
    expect(answer).toEqual({ paths: ['/Rest.txt'], excludes: [], skipped: [{ path: '/Fotos', why: 'too_many', first: '/Fotos/b.jpg' }] });
    const alone = await narrowed(state, 'win32', ['/Fotos']);
    expect(alone.answer).toEqual({ paths: 'nothing', excludes: [], skipped: [{ path: '/Fotos', why: 'too_many', first: '/Fotos/b.jpg' }] });

    const twins = Array.from({ length: RESTORE_PATHS_MAX + 1 }, (_, i) => String(i).padStart(4, '0'));
    const whole = stateOf(twins.flatMap((n) => [`/F${n}.jpg`, `/f${n}.jpg`]));
    const all = await narrowed(whole, 'win32', []);
    expect(all.answer).toEqual({ paths: 'nothing', excludes: [], skipped: [{ path: '/', why: 'too_many', first: '/f0000.jpg' }] });
    // RESTORE_PATHS_MAX leave-outs are still taken.
    const fits = stateOf(twins.slice(1).flatMap((n) => [`/F${n}.jpg`, `/f${n}.jpg`]));
    const taken = await narrowed(fits, 'darwin', []);
    expect(taken.answer.excludes).toHaveLength(RESTORE_PATHS_MAX);
    expect(taken.answer.skipped).toHaveLength(RESTORE_PATHS_MAX);
  });

  it('leaves a chosen path out when its expansion would exceed the command line of Windows', async () => {
    const long = 'L'.repeat(150);
    const names = Array.from({ length: 200 }, (_, i) => `/Lang/${long}-${String(i).padStart(3, '0')}.jpg`);
    const state = stateOf([...names, '/Lang/Zwilling.jpg', '/Lang/zwilling.jpg']);
    expect(includeChars(names, 'include')).toBeGreaterThan(INCLUDE_CHARS_MAX_WIN32);
    const win = await narrowed(state, 'win32', ['/Lang']);
    expect(win.answer).toEqual({ paths: 'nothing', excludes: [], skipped: [{ path: '/Lang', why: 'too_many', first: '/Lang/zwilling.jpg' }] });
    const mac = await narrowed(state, 'darwin', ['/Lang']);
    expect(mac.answer).toEqual({ paths: [...names, '/Lang/Zwilling.jpg'], excludes: [], skipped: [{ path: '/Lang/zwilling.jpg', why: 'case' }] });

    // The same for the leave-outs of the whole folder.
    const bad = Array.from({ length: 200 }, (_, i) => `/${long}-${String(i).padStart(3, '0')}?.jpg`);
    const whole = await narrowed(stateOf(bad), 'win32', []);
    expect(whole.answer).toEqual({ paths: 'nothing', excludes: [], skipped: [{ path: '/', why: 'too_many', first: bad[0] }] });
  });

  it('leaves out a name with a control character on Windows, as an exclude and in an expansion', async () => {
    // The folder icon of macOS, common on shares that Macs use.
    const icon = 'Icon\r';
    const state = stateOf([`/Bilder/${icon}`, '/Bilder/Foto.jpg', '/Bilder/foto.jpg', '/Bilder/x.txt', `/${icon}`, '/a.txt']);
    const whole = await narrowed(state, 'win32', []);
    expect(whole.answer).toEqual({
      paths: [],
      excludes: [`/Bilder/${icon}`, '/Bilder/foto.jpg', `/${icon}`],
      skipped: [
        { path: `/Bilder/${icon}`, why: 'name', type: 'file' }, { path: '/Bilder/foto.jpg', why: 'case' },
        { path: `/${icon}`, why: 'name', type: 'file' },
      ],
    });
    const chosen = await narrowed(state, 'win32', ['/Bilder']);
    expect(chosen.answer).toEqual({
      paths: ['/Bilder/Foto.jpg', '/Bilder/x.txt'],
      excludes: [],
      skipped: [{ path: `/Bilder/${icon}`, why: 'name', type: 'file' }, { path: '/Bilder/foto.jpg', why: 'case' }],
    });
    // A C1 control character (U+0080 to U+009F) too: the job refuses it as a path (relPathOf, \p{Cc}).
    const c1 = await narrowed(stateOf(['/Bilder/a\u0085b', '/Bilder/x.txt']), 'win32', []);
    expect(c1.answer.skipped).toEqual([{ path: '/Bilder/a\u0085b', why: 'name', type: 'file' }]);
  });

  it('leaves a chosen folder out whose expansion would name a control character on macOS', async () => {
    const icon = 'Icon\r';
    const state = stateOf([`/Bilder/${icon}`, '/Bilder/Foto.jpg', '/Bilder/foto.jpg', '/Bilder/x.txt', '/a.txt']);
    const { answer } = await narrowed(state, 'darwin', ['/Bilder', '/a.txt']);
    expect(answer).toEqual({
      paths: ['/a.txt'], excludes: [], skipped: [{ path: '/Bilder', why: 'too_many', first: '/Bilder/foto.jpg' }],
    });
    // Without a twin nothing is expanded, and the folder comes back whole, the icon with it.
    const plain = await narrowed(stateOf([`/Bilder/${icon}`, '/Bilder/x.txt']), 'darwin', ['/Bilder']);
    expect(plain.answer).toEqual({ paths: ['/Bilder'], excludes: [], skipped: [] });
    // For the whole folder a twin with a control character is a leave-out, which the client takes.
    const whole = await narrowed(stateOf([`/${icon}`, '/icon\r', '/x.txt']), 'darwin', []);
    expect(whole.answer).toEqual({ paths: [], excludes: ['/icon\r'], skipped: [{ path: '/icon\r', why: 'case' }] });
  });

  it('leaves a chosen folder out whose expansion would name a path longer than the longest path', async () => {
    const chain = Array.from({ length: 17 }, (_, i) => `${String(i).padStart(2, '0')}${'t'.repeat(248)}`).join('/');
    const deep = `/Tief/${chain}`;
    expect(`${deep}/x.txt`.length).toBeGreaterThan(REL_PATH_MAX);
    const state = stateOf([`${deep}/F.jpg`, `${deep}/f.jpg`, `${deep}/x.txt`, '/a.txt']);
    for (const platform of ['win32', 'darwin'] as const) {
      const { answer } = await narrowed(state, platform, ['/Tief', '/a.txt']);
      expect(answer).toEqual({ paths: ['/a.txt'], excludes: [], skipped: [{ path: '/Tief', why: 'too_many', first: `${deep}/f.jpg` }] });
    }
  });

  it('ends "Alles" of a folder with more entries than it can check with too_large, holding no more than the cap', async () => {
    const files = Array.from({ length: 30 }, (_, i) => `/Bilder/b${String(i).padStart(2, '0')}.jpg`);
    // 32 entries: the folder Bilder and its 31 files, two of which differ only in case.
    const state = stateOf([...files, '/Bilder/B00.jpg']);
    for (const platform of ['win32', 'darwin'] as const) {
      const over = await narrowedWithCap(state, platform, [], 30);
      expect(over.answer).toEqual({ paths: 'nothing', excludes: [], skipped: [{ path: '/', why: 'too_large' }] });
      // The walk was ended at the first entry above the cap: nothing more was handed over, nothing more held.
      expect(over.handed).toBe(31);
      expect(over.stopped).toEqual([true]);
      // Exactly at the cap: as before.
      const fits = await narrowedWithCap(state, platform, [], 32);
      expect(fits.answer).toEqual({ paths: [], excludes: ['/Bilder/b00.jpg'], skipped: [{ path: '/Bilder/b00.jpg', why: 'case' }] });
    }
  });

  it('leaves a chosen folder with more entries than it can check out with too_large, and what lies below it with it', async () => {
    const big = Array.from({ length: 30 }, (_, i) => `/Gross/b${String(i).padStart(2, '0')}.jpg`);
    const state = stateOf([...big, '/Gross/Unter/x.txt', '/Klein/a.txt', '/Klein/A.txt', '/gross.txt', '/z.txt']);
    for (const platform of ['win32', 'darwin'] as const) {
      // '/Gross/Unter' lies below the folder that falls out and falls out with it; '/gross.txt' alone is no twin then.
      const { answer, calls } = await narrowedWithCap(state, platform, ['/Gross', '/Gross/Unter', '/Klein', '/gross.txt', '/z.txt'], 10);
      expect(answer).toEqual({
        paths: ['/Klein/A.txt', '/gross.txt', '/z.txt'],
        excludes: [],
        skipped: [{ path: '/Gross', why: 'too_large' }, { path: '/Klein/a.txt', why: 'case' }],
      });
      expect(calls.walkTree).toEqual([`${TREE}/Gross`, `${TREE}/Klein`]);
      const alone = await narrowedWithCap(state, platform, ['/Gross'], 10);
      expect(alone.answer).toEqual({ paths: 'nothing', excludes: [], skipped: [{ path: '/Gross', why: 'too_large' }] });
    }
  });

  it('asks the kinds of picks in more than WALK_PARENTS_MAX folders with one walk and no listing', async () => {
    const files = Array.from({ length: 60 }, (_, i) => `/Ordner-${String(i).padStart(2, '0')}/bild.jpg`);
    const state = stateOf([...files, '/Ordner-00/Unter/x.txt']);
    for (const platform of ['win32', 'darwin'] as const) {
      const { answer, calls } = await narrowed(state, platform, [...files, '/Ordner-00/Unter']);
      expect(calls.listDir).toEqual([]);
      // One walk for the kinds, one for the chosen folder Unter.
      expect(calls.walkTree).toEqual([TREE, `${TREE}/Ordner-00/Unter`]);
      expect(answer).toEqual({ paths: [...files, '/Ordner-00/Unter'].sort(treeOrder), excludes: [], skipped: [] });
    }
    // At WALK_PARENTS_MAX folders: one listing each, as before.
    const fifty = files.slice(0, WALK_PARENTS_MAX);
    const { calls } = await narrowed(state, 'win32', fifty);
    expect(calls.listDir).toHaveLength(WALK_PARENTS_MAX);
    expect(calls.walkTree).toEqual([]);
  });

  it('changes nothing on Linux', async () => {
    const state = stateOf(['/Bilder/Foto.jpg', '/Bilder/foto.jpg', '/Bericht: 2026?.txt']);
    for (const request of [[], ['/Bilder', '/Bericht: 2026?.txt'], ['/Bilder/foto.jpg', '/Bilder/Foto.jpg']]) {
      const { answer, calls } = await narrowed(state, 'linux', request);
      expect(answer).toEqual({ paths: request, excludes: [], skipped: [] });
      expect(calls).toEqual({ listDir: [], walkTree: [] });
    }
  });
});

describe('names on the PC', () => {
  it('treats reserved stems, superscript ports and short names as names Windows cannot take', () => {
    for (const name of [
      'CON', 'con.txt', 'CON .txt', 'COM\u00b9', 'LPT\u00b3.log', 'CONIN$', 'BERICH~1.TXT', 'conout$.log', 'Nul.tar.gz', 'COM0',
      'lpt9', 'AUX', 'prn', 'COM\u00b2.x', 'ende.', 'ende ', 'a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b', 'a\\b', 'a\u0001b',
      'a\u007fb', 'FOTO~12', 'x~1.a',
    ]) {
      expect(badName(name, 'win32'), name).toBe(true);
    }
    for (const name of ['Concert.txt', 'COM10', 'a~b.txt', 'CONSOLE', 'LPT', '.hidden', 'Bild [1].jpg', 'a~1.html', 'BERICHT~1.TXT', 'stra\u00dfe']) {
      expect(badName(name, 'win32'), name).toBe(false);
    }
    for (const platform of ['darwin', 'linux'] as const) {
      expect(badName('Bericht: 2026?.txt', platform)).toBe(false);
      expect(badName('CON', platform)).toBe(false);
    }
  });

  it('folds one character to one, so straße and STRASSE stay two names', () => {
    expect(foldedKey('stra\u00dfe', 'win32')).not.toBe(foldedKey('STRASSE', 'win32'));
    expect(foldedKey('Foto', 'win32')).toBe(foldedKey('FOTO', 'win32'));
    expect(foldedKey('\u00e4rger', 'win32')).toBe(foldedKey('\u00c4RGER', 'win32'));
    expect(foldedKey('Foto', 'darwin')).toBe(foldedKey('FOTO', 'darwin'));
    // macOS takes a name in either normal form as the same.
    expect(foldedKey('Caf\u00e9', 'darwin')).toBe(foldedKey('CAFE\u0301', 'darwin'));
    expect(foldedKey('Caf\u00e9', 'win32')).not.toBe(foldedKey('Cafe\u0301', 'win32'));
    // NTFS takes a Greek letter with iota subscript and its capital as one name, though toUpperCase() makes two
    // characters of both: such a character folds by toLowerCase().
    expect(foldedKey('\u1fb3', 'win32')).toBe(foldedKey('\u1fbc', 'win32'));
    expect(foldedKey('\u1f80', 'win32')).toBe(foldedKey('\u1f88', 'win32'));
    expect(foldedKey('\u1ff3', 'win32')).toBe(foldedKey('\u1ffc', 'win32'));
    expect(foldedKey('\u00df', 'win32')).not.toBe(foldedKey('\u1e9e', 'win32'));
    expect(foldedKey('Foto', 'linux')).toBeNull();
  });

  it('names the new folder so that Windows takes it', () => {
    expect(pcFolderName('Fotos: 2024', 'win32')).toBe('Fotos_ 2024');
    expect(pcFolderName('ende.', 'win32')).toBe('ende_');
    expect(pcFolderName('ende. .', 'win32')).toBe('ende___');
    expect(pcFolderName('CON', 'win32')).toBe('CON_');
    expect(pcFolderName('con.txt', 'win32')).toBe('con_.txt');
    expect(pcFolderName('a<>"|?*\\b\u0007', 'win32')).toBe('a_______b_');
    expect(pcFolderName('Meine Bilder 2024', 'win32')).toBe('Meine Bilder 2024');
    for (const name of ['Fotos: 2024', 'ende.', 'CON']) {
      expect(badName(pcFolderName(name, 'win32'), 'win32'), name).toBe(false);
      expect(pcFolderName(name, 'darwin')).toBe(name);
      expect(pcFolderName(name, 'linux')).toBe(name);
    }
  });

  it('counts the characters of the arguments', () => {
    expect(includeChars(['/a'], 'include')).toBe('--include=/a'.length);
    expect(includeChars(['/a', '/bc'], 'exclude')).toBe('--exclude=/a'.length + '--exclude=/bc'.length);
    // Masked as restic gets it: [ becomes [[].
    expect(includeChars(['/Bild [1]'], 'include')).toBe('--include=/Bild [[]1]'.length);
    expect(includeChars([], 'include')).toBe(0);
  });
});
