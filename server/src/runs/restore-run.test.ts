import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { LiveRun, RunResult, RunStep, ServerEvent } from '../api-types.ts';
import { DockerError } from '../docker/types.ts';
import { FakeDocker } from '../docker/fake.ts';
import { runGroup, type DockerRunDeps } from '../docker/group-run.ts';
import { callOrder, expectNothingLeftStopped, noteRunning } from '../docker/group-run.test-helper.ts';
import { applyWhole, readJournal, REAL_DISK, WHOLE_JOURNAL_KEY, WholeRefused } from '../docker/whole-restore.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { SettingsStore } from '../store/settings.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { writeSkipMarker } from '../fs/paths.ts';
import { LIMITS, testLimits } from '../limits.ts';
import {
  ResticError, RestoreVerifyError, type DirEntry, type DirListing, type PreviewItem, type RepoAccess, type ResticClient,
  type RestoreOutcome, type TreeEntry,
} from '../restic/client.ts';
import { restorePlaces, type RestorePlaces } from '../restore/destination.ts';
import { makeFolderAt, makeRestoreFolder } from '../restore/new-folder.ts';
import { newFolderName } from '../restore/paths.ts';
import { ContainerStore } from '../store/containers.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { RunQueue } from './queue.ts';
import {
  runRestore, type AppRestoreRequest, type RestoreRequest, type RestoreRunDeps, type WholeRunRequest,
} from './restore-run.ts';
import { ABORT_BY_STOP } from './runner.ts';

// The cap of the files a preview keeps, small enough for a test (F1).
vi.mock('../restore/caps.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../restore/caps.ts')>();
  return { ...actual, PREVIEW_UPDATED_MAX: 2 };
});

// The real core of the whole restore, watched: a test can make it refuse.
vi.mock('../docker/whole-restore.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../docker/whole-restore.ts')>();
  return { ...actual, applyWhole: vi.fn(actual.applyWhole) };
});

// The real group layer, watched: a test can make it throw after the work.
vi.mock('../docker/group-run.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../docker/group-run.ts')>();
  return { ...actual, runGroup: vi.fn(actual.runGroup) };
});

// The real folder maker, watched: a test can hold it.
vi.mock('../restore/new-folder.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../restore/new-folder.ts')>();
  return { ...actual, makeRestoreFolder: vi.fn(actual.makeRestoreFolder), makeFolderAt: vi.fn(actual.makeFolderAt) };
});

const ID = 'f'.repeat(64);
const ROOT = '/mnt/user/Dokumente';
const TIME = '2026-11-30T08:15:00.000Z';
const BOX = { host: 'box.example', port: 23, user: 'sub1', path: 'unraid-backup', auth: 'key' } as const;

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
/** The reason of every test here that needs a symbolic link and is skipped without one. */
const NO_LINKS = 'symbolic links cannot be created on this machine (Windows without the right to); CI on Linux runs it';
/** A test with symbolic links: skipped, with the reason in its name, where fs.symlinkSync does not work. */
const linkIt = (name: string, fn: () => Promise<void>): void => {
  if (canLink) it(name, fn);
  else it.skip(`${name} (skipped: ${NO_LINKS})`, fn);
};

/** O_DIRECTORY and O_NOFOLLOW are there (Linux, macOS): owner and rights can be taken over through the handle. */
const HANDLE_FLAGS = fs.constants.O_DIRECTORY !== undefined && fs.constants.O_NOFOLLOW !== undefined;
const NO_HANDLE_FLAGS = 'owner and rights through a handle need O_DIRECTORY and O_NOFOLLOW (Linux); CI on Linux runs it';

/** The names in `dir`, sorted. */
const contentsOf = (dir: string): string[] => fs.readdirSync(dir).sort();

const item = (p: string, action: PreviewItem['action'], isDir = false): PreviewItem => ({ path: p, action, isDir, size: isDir ? 0 : 5 });
const entry = (name: string, type: DirEntry['type']): DirEntry => ({ name, type, size: type === 'file' ? 5 : null, mtime: null });
const done = (patch: Partial<RestoreOutcome> = {}): RestoreOutcome => ({ restored: 2, kept: 1, bytes: 10, failed: [], failedCount: 0, ...patch });

/** Creates `files` (relative path -> content) below `dir`, with their folders. */
function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

describe('runRestore', () => {
  let tmp: string;
  let dataRoot: string;
  let shares: string;
  let docs: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let runs: RunStore;
  let hub: RunEvents;
  let events: ServerEvent[];
  let lines: string[];
  let target: Target;
  let controller: AbortController;
  let stopController: AbortController;
  let runId: string;
  let check: Mock<TargetService['check']>;
  let access: Mock<TargetService['access']>;
  let places: RestorePlaces;
  /** What restic's preview names, and the folders of the state as `ls` lists them (relative to ROOT). */
  let stateItems: PreviewItem[];
  let tree: Record<string, DirEntry[]>;
  let restore: Mock<ResticClient['restore']>;
  let restorePreview: Mock<ResticClient['restorePreview']>;
  let listDir: Mock<ResticClient['listDir']>;
  let walkTree: Mock<ResticClient['walkTree']>;

  const steps = (id: string = runId): RunStep[] => runs.get(id)!.steps;
  const codes = (id: string = runId): string[] => steps(id).map((step) => step.code);
  const stepOf = (code: string, id: string = runId): RunStep | undefined => steps(id).find((step) => step.code === code);
  const repoOf = (where: Target): RepoAccess => ({ location: where.location, passwordFile: path.join(tmp, 'pw') });
  const liveRuns = (): LiveRun[] =>
    events.flatMap((event) => (event.type === 'run' && event.run !== null ? [event.run] : []));

  function deps(patch: Partial<RestoreRunDeps> = {}): RestoreRunDeps {
    return {
      targets, runs, events: hub, targetService: { access, check },
      restic: { restore, restorePreview, listDir, walkTree }, places, log: (line) => lines.push(line),
      now: () => new Date(TIME), ...patch,
    };
  }

  function request(patch: Partial<AppRestoreRequest> = {}): AppRestoreRequest {
    return {
      targetId: target.id, itemId: 'i1', itemName: 'Dokumente', stateId: ID, stateTime: TIME, treeRoot: ROOT, paths: [],
      to: { kind: 'original', place: docs, replace: false, shown: null }, ...patch,
    };
  }

  /** The request's run, as the queue starts it. */
  function run(req: AppRestoreRequest = request(), patch: Partial<RestoreRunDeps> = {}) {
    runId = runs.add('manual', { kind: 'item', itemId: req.itemId }, 'restore');
    return runRestore(deps(patch), runId, req, controller.signal, stopController.signal);
  }

  /** What the folder holds here, with size and time, as a dialog's preview showed it. */
  function shownOf(...rels: string[]): Map<string, { sizeHere: number; mtimeHere: string }> {
    return new Map(rels.map((rel) => {
      const stats = fs.statSync(path.join(docs, ...rel.slice(1).split('/')));
      return [rel, { sizeHere: stats.size, mtimeHere: stats.mtime.toISOString() }];
    }));
  }

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-run-')));
    dataRoot = path.join(tmp, 'mnt');
    shares = path.join(dataRoot, 'user');
    docs = path.join(shares, 'Dokumente');
    fs.mkdirSync(docs, { recursive: true });
    db = openDatabase(path.join(tmp, 'config'));
    targets = new TargetStore(db);
    runs = new RunStore(db);
    hub = new RunEvents();
    events = [];
    hub.on((event) => events.push(event));
    lines = [];
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    controller = new AbortController();
    stopController = new AbortController();
    check = vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null }));
    access = vi.fn<TargetService['access']>((where) => repoOf(where));
    places = restorePlaces({ sharesRoot: shares, dataRoot, refuse: false });
    stateItems = [];
    tree = { '/': [] };
    restore = vi.fn<ResticClient['restore']>(async () => done());
    restorePreview = vi.fn<ResticClient['restorePreview']>(async (_repo, _id, _root, includes, _target, onItem) => {
      const wanted = (rel: string): boolean => includes.length === 0
        || includes.some((one) => rel === one || rel.startsWith(`${one}/`) || one.startsWith(`${rel}/`));
      for (const one of stateItems) if (wanted(one.path)) onItem(one);
      return { restored: 0, updated: 0, unchanged: 0 };
    });
    listDir = vi.fn<ResticClient['listDir']>(async (_repo, _id, treePath): Promise<DirListing> => {
      const rel = treePath === ROOT ? '/' : treePath.slice(ROOT.length);
      const entries = tree[rel];
      return entries === undefined ? { found: false, entries: [], truncated: false } : { found: true, entries, truncated: false };
    });
    walkTree = vi.fn<ResticClient['walkTree']>(async (_repo, _id, _root, onEntry: (e: TreeEntry) => boolean) => {
      for (const [dir, entries] of Object.entries(tree)) {
        for (const e of entries) {
          if (!onEntry({ ...e, path: dir === '/' ? `/${e.name}` : `${dir}/${e.name}` })) return { stopped: true };
        }
      }
      return { stopped: false };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(makeRestoreFolder).mockClear();
    vi.mocked(makeFolderAt).mockClear();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(hangingFileCalls()).toBe(0);
  });

  it('ends without restic when the restore is not wired', async () => {
    for (const unwired of [{ places: undefined }, { restic: undefined }]) {
      lines = [];
      expect(await run(request(), unwired as unknown as Partial<RestoreRunDeps>)).toBe('error');
      expect(stepOf('restore_failed')).toMatchObject({ itemName: 'Dokumente', level: 'error', data: { reason: 'other' } });
      expect(lines).toEqual(['Zur\u00fcckholen nicht eingerichtet']);
      expect(runs.get(runId)!.result).toBe('error');
    }
    expect(check).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });

  describe('a place check that never answers ends as restore_failed timed_out', () => {
    /** A queue whose restores take `restorePlaces`, with `folderCheck` 1000 ms. */
    function queueWith(given: RestorePlaces): RunQueue {
      const unused = vi.fn(async () => {
        throw new Error('not for a restore');
      });
      return new RunQueue({
        items: new ItemStore(db), pairs: new PairStore(db), targets, runs,
        targetService: { access, check },
        restic: { backup: unused, unlock: unused, usedBytes: unused, forget: unused, prune: unused, snapshots: unused },
        serverName: 'homeserver', configDir: path.join(tmp, 'config'), sharesRoot: shares, events: hub,
        log: (line) => lines.push(line),
        limits: testLimits({ of: (call, kind) => (call === 'folderCheck' ? 1000 : LIMITS.of(call, kind)) }),
        places: given, restoreRestic: { restore, restorePreview, listDir, walkTree },
      });
    }

    async function hangs(queue: RunQueue, req: RestoreRequest): Promise<void> {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const id = queue.enqueueRestore(req);
      await vi.advanceTimersByTimeAsync(999);
      expect(runs.get(id)!.result).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await queue.idle();
      vi.useRealTimers();
      expect(runs.get(id)!.result).toBe('error');
      expect(stepOf('restore_failed', id)).toMatchObject({
        level: 'error', data: { reason: 'timed_out', limitSeconds: 1, targetName: 'Lokale Platte' },
      });
      expect(lines).toContain('Zeitgrenze: Pr\u00fcfung des Orts eines Zur\u00fcckholens nach 1 s aufgegeben');
      expect(lines.join('\n')).not.toContain(tmp);
      expect(restore).not.toHaveBeenCalled();
      // The queue is free again.
      expect(await queue.exclusive(async () => 'frei')).toBe('frei');
      await queue.stop();
    }

    it('at the old place', async () => {
      const never = { original: () => new Promise<never>(() => {}), folderParent: async (parent: string) => parent };
      await hangs(queueWith(never), request());
    });

    it('while the new folder is made', async () => {
      vi.mocked(makeRestoreFolder).mockImplementationOnce(() => new Promise<never>(() => {}));
      const parent = path.join(shares, 'Ziel');
      const given = { original: () => new Promise<never>(() => {}), folderParent: async () => parent };
      await hangs(queueWith(given), request({ to: { kind: 'folder', parent } }));
    });
  });

  it('names the place in restore_owner_not_set', async () => {
    const parent = path.join(shares, 'Ziel');
    fs.mkdirSync(parent);
    const made = path.join(parent, newFolderName('Dokumente', TIME, 1));
    vi.mocked(makeRestoreFolder).mockImplementationOnce(async () => {
      fs.mkdirSync(made);
      return { path: made, name: path.basename(made), ownerCopied: false };
    });
    const result = await run(request({ to: { kind: 'folder', parent } }));
    // Windows has no owner to hand over: nothing to warn about there.
    if (process.platform === 'win32') {
      expect(result).toBe('ok');
      expect(codes()).not.toContain('restore_owner_not_set');
    } else {
      expect(result).toBe('warning');
      expect(stepOf('restore_owner_not_set')).toMatchObject({ level: 'warning', data: { destination: made } });
    }
    expect(restore.mock.calls[0]![4]).toBe(made);
  });

  it('restores the old place with never unless replace was asked', async () => {
    writeFiles(docs, { 'a.txt': 'hier anders' });
    stateItems = [item('/a.txt', 'updated')];
    tree = { '/': [entry('a.txt', 'file')] };
    expect(await run()).toBe('ok');
    expect(restore.mock.calls[0]![5]).toBe('never');
    expect(stepOf('restore_started')!.data).toMatchObject({ mode: 'keep', count: 0, whole: 1, destination: docs });
    expect(await run(request({ to: { kind: 'original', place: docs, replace: true, shown: shownOf('/a.txt') } }))).toBe('ok');
    expect(restore.mock.calls[1]![5]).toBe('if-changed');
    expect(stepOf('restore_started')!.data).toMatchObject({ mode: 'replace' });
  });

  it('restore of a disk file to another folder passes --sparse; a folder or a container does not', async () => {
    const parent = path.join(shares, 'Ziel');
    fs.mkdirSync(parent);
    expect(await run({ ...request({ to: { kind: 'folder', parent } }), area: 'vms' })).not.toBe('error');
    expect(restore.mock.lastCall![6]).toMatchObject({ sparse: true });
    restore.mockClear();
    expect(await run({ ...request({ to: { kind: 'folder', parent } }), area: 'docker' })).not.toBe('error');
    expect(restore.mock.lastCall![6]).not.toHaveProperty('sparse');
    expect(await run(request({ to: { kind: 'folder', parent } }))).not.toBe('error');
    expect(restore.mock.lastCall![6]).not.toHaveProperty('sparse');
  });

  it('writes into the new folder it just made and nowhere else', async () => {
    const parent = path.join(shares, 'Ziel');
    fs.mkdirSync(parent);
    const first = path.join(parent, newFolderName('Dokumente', TIME, 1));
    expect(await run(request({ to: { kind: 'folder', parent } }))).not.toBe('error');
    expect(fs.statSync(first).isDirectory()).toBe(true);
    expect(restore).toHaveBeenLastCalledWith(
      repoOf(target), ID, ROOT, [], first, 'never', expect.anything(), controller.signal,
    );
    expect(stepOf('restore_started')!.data).toMatchObject({ mode: 'new_folder', destination: parent });
    expect(stepOf('restore_done')!.data).toMatchObject({ destination: first });
    expect(restorePreview).not.toHaveBeenCalled();

    // A second time: a folder of its own, beside the first.
    expect(await run(request({ to: { kind: 'folder', parent } }))).not.toBe('error');
    expect(restore.mock.lastCall![4]).toBe(path.join(parent, newFolderName('Dokumente', TIME, 2)));
    expect(fs.readdirSync(parent)).toHaveLength(2);

    // Every name taken: nothing is made, nothing written.
    const full = path.join(shares, 'Voll');
    for (let n = 1; n <= 99; n++) fs.mkdirSync(path.join(full, newFolderName('Dokumente', TIME, n)), { recursive: true });
    restore.mockClear();
    expect(await run(request({ to: { kind: 'folder', parent: full } }))).toBe('error');
    expect(stepOf('restore_folder_exists')).toMatchObject({ level: 'error', data: { destination: full } });
    expect(restore).not.toHaveBeenCalled();
    expect(fs.readdirSync(full)).toHaveLength(99);
  });

  describe('checks the destination again in the run and writes nothing when a link or a marker appeared meanwhile', () => {
    it('a marker', async () => {
      writeSkipMarker(docs);
      expect(await run()).toBe('error');
      expect(stepOf('restore_place_refused')).toMatchObject({ level: 'error', data: { destination: docs } });
      expect(restore).not.toHaveBeenCalled();
      expect(restorePreview).not.toHaveBeenCalled();
    });

    linkIt('a link', async () => {
      const elsewhere = path.join(tmp, 'woanders');
      fs.mkdirSync(elsewhere);
      fs.rmSync(docs, { recursive: true });
      fs.symlinkSync(elsewhere, docs, 'dir');
      expect(await run()).toBe('error');
      expect(stepOf('restore_place_refused')).toMatchObject({ level: 'error', data: { destination: docs } });
      expect(restore).not.toHaveBeenCalled();
      expect(fs.readdirSync(elsewhere)).toEqual([]);
    });

  });

  // The parent follows the rule of „Neuer Ordner" (Spec 3.3): a link that leads out of the data root, or into a target,
  // is refused in the run as at the request.
  linkIt('refuses a new folder whose parent became a link', async () => {
    const outside = path.join(tmp, 'draussen');
    const target = path.join(shares, 'Ziel-Ordner');
    fs.mkdirSync(outside);
    fs.mkdirSync(target);
    writeSkipMarker(target);
    for (const [name, to] of [['Ziel', outside], ['Zum Ziel', target]] as const) {
      const parent = path.join(shares, name);
      fs.symlinkSync(to, parent, 'dir');
      expect(await run(request({ to: { kind: 'folder', parent } }))).toBe('error');
      expect(stepOf('restore_place_refused')).toMatchObject({ level: 'error', data: { destination: parent } });
    }
    expect(makeRestoreFolder).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readdirSync(target)).toHaveLength(1);
  });

  describe('makes the new folder at the real path of its parent', () => {
    linkIt('a parent that is a link to an allowed folder inside the data root', async () => {
      const real = path.join(shares, 'Echt');
      fs.mkdirSync(real);
      const parent = path.join(shares, 'Verweis');
      fs.symlinkSync(real, parent, 'dir');
      expect(await run(request({ to: { kind: 'folder', parent } }))).toBe('ok');
      const made = path.join(real, newFolderName('Dokumente', TIME, 1));
      expect(fs.readdirSync(real)).toEqual([path.basename(made)]);
      expect(restore.mock.calls[0]![4]).toBe(made);
      // The request's parent in the first step; the real folder from then on.
      expect(stepOf('restore_started')!.data).toMatchObject({ destination: parent });
      expect(stepOf('restore_done')!.data).toMatchObject({ destination: made });
    });

    linkIt('refuses when the made folder lies elsewhere', async () => {
      const parent = path.join(shares, 'Ziel');
      const elsewhere = path.join(shares, 'Woanders');
      fs.mkdirSync(parent);
      fs.mkdirSync(elsewhere);
      // A folder on the way swapped for a link between the check and mkdir: the new folder resolves elsewhere.
      vi.mocked(makeRestoreFolder).mockImplementationOnce(async (dir, name, time) => {
        const folderName = newFolderName(name, time, 1);
        fs.mkdirSync(path.join(elsewhere, folderName));
        fs.symlinkSync(path.join(elsewhere, folderName), path.join(dir, folderName), 'dir');
        return { path: path.join(dir, folderName), name: folderName, ownerCopied: true };
      });
      expect(await run(request({ to: { kind: 'folder', parent } }))).toBe('error');
      expect(stepOf('restore_place_refused')).toMatchObject({ level: 'error', data: { destination: parent } });
      expect(restore).not.toHaveBeenCalled();
    });
  });

  describe('takes a chosen path out when a link or a type mismatch lies on its way at the old place', () => {
    beforeEach(() => {
      stateItems = [
        item('/Vertr\u00e4ge', 'restored', true), item('/Vertr\u00e4ge/alt', 'restored', true), item('/Vertr\u00e4ge/alt/x.pdf', 'restored'),
        item('/Scans', 'restored', true), item('/Scans/s.pdf', 'restored'), item('/c.txt', 'restored'),
      ];
      tree = {
        '/': [entry('Vertr\u00e4ge', 'dir'), entry('Scans', 'dir'), entry('c.txt', 'file')],
        '/Vertr\u00e4ge': [entry('alt', 'dir')], '/Vertr\u00e4ge/alt': [entry('x.pdf', 'file')], '/Scans': [entry('s.pdf', 'file')],
      };
    });

    /** Verträge/alt here is a link to a folder outside. */
    function linkOnTheWay(): string {
      const elsewhere = path.join(tmp, 'woanders');
      fs.mkdirSync(elsewhere);
      fs.mkdirSync(path.join(docs, 'Vertr\u00e4ge'));
      fs.symlinkSync(elsewhere, path.join(docs, 'Vertr\u00e4ge', 'alt'), 'dir');
      return elsewhere;
    }

    linkIt('a link under a chosen path', async () => {
      linkOnTheWay();
      // The dialog found nothing: the request asks to keep, without a list.
      expect(await run(request({ paths: ['/Vertr\u00e4ge', '/Scans'] }))).toBe('warning');
      expect(restore.mock.calls[0]![3]).toEqual(['/Scans']);
      expect(stepOf('restore_path_skipped')).toMatchObject({ level: 'warning', data: { path: '/Vertr\u00e4ge', why: 'link' } });
      expect(stepOf('restore_done')).toBeDefined();
    });

    linkIt('a link under the whole folder: the harmless top entries', async () => {
      linkOnTheWay();
      expect(await run()).toBe('warning');
      expect(restore.mock.calls[0]![3]).toEqual(['/Scans', '/c.txt']);
      expect(steps().filter((step) => step.code === 'restore_path_skipped').map((step) => step.data))
        .toEqual([{ path: '/Vertr\u00e4ge', why: 'link' }]);
    });

    linkIt('a link under every chosen path: nothing is written', async () => {
      linkOnTheWay();
      expect(await run(request({ paths: ['/Vertr\u00e4ge/alt/x.pdf', '/Vertr\u00e4ge'] }))).toBe('warning');
      expect(restore).not.toHaveBeenCalled();
      expect(codes()).not.toContain('restore_done');
    });

    it('a folder here where the state has a file', async () => {
      fs.mkdirSync(path.join(docs, 'c.txt'));
      expect(await run(request({ paths: ['/c.txt', '/Scans'] }))).toBe('warning');
      expect(restore.mock.calls[0]![3]).toEqual(['/Scans']);
      expect(stepOf('restore_path_skipped')).toMatchObject({ data: { path: '/c.txt', why: 'type' } });
    });

    it('more than 20 paths taken out: one step counts the rest', async () => {
      const many = Array.from({ length: 23 }, (_, i) => `d${String(i).padStart(2, '0')}`);
      stateItems = many.map((name) => item(`/${name}`, 'restored'));
      tree = { '/': many.map((name) => entry(name, 'file')) };
      for (const name of many) fs.mkdirSync(path.join(docs, name));
      expect(await run(request({ paths: many.map((name) => `/${name}`) }))).toBe('warning');
      const skipped = steps().filter((step) => step.code === 'restore_path_skipped');
      expect(skipped).toHaveLength(21);
      expect(skipped.at(-1)!.data).toEqual({ count: 3 });
      expect(restore).not.toHaveBeenCalled();
    });
  });

  describe('ends before restic writes when a file would be replaced that the preview did not show, or changed since', () => {
    beforeEach(() => {
      writeFiles(docs, { 'a.txt': 'hier a', 'b.txt': 'hier b' });
      stateItems = [item('/a.txt', 'updated'), item('/b.txt', 'updated')];
      tree = { '/': [entry('a.txt', 'file'), entry('b.txt', 'file')] };
    });
    const replacing = (shown: ReadonlyMap<string, { sizeHere: number; mtimeHere: string }> | null): RestoreRequest =>
      request({ to: { kind: 'original', place: docs, replace: true, shown } });

    it('a file the preview did not show', async () => {
      expect(await run(replacing(shownOf('/a.txt')))).toBe('warning');
      expect(stepOf('restore_preview_changed')).toMatchObject({ level: 'warning', data: { count: 1 } });
      expect(restore).not.toHaveBeenCalled();
    });

    it('a shown file with another size or time', async () => {
      const shown = shownOf('/a.txt', '/b.txt');
      const other = new Map(shown);
      other.set('/b.txt', { ...shown.get('/b.txt')!, sizeHere: 99 });
      expect(await run(replacing(other))).toBe('warning');
      expect(restore).not.toHaveBeenCalled();
      other.set('/b.txt', { ...shown.get('/b.txt')!, mtimeHere: '2020-01-01T00:00:00.000Z' });
      expect(await run(replacing(other))).toBe('warning');
      expect(stepOf('restore_preview_changed')).toMatchObject({ data: { count: 1 } });
      expect(restore).not.toHaveBeenCalled();
    });

    it('the same data: restic is called', async () => {
      expect(await run(replacing(shownOf('/a.txt', '/b.txt')))).toBe('ok');
      expect(restore).toHaveBeenCalledTimes(1);
      expect(restore.mock.calls[0]![5]).toBe('if-changed');
    });

    it('a shown file that has gone meanwhile: restic is called', async () => {
      const shown = shownOf('/a.txt', '/b.txt');
      fs.rmSync(path.join(docs, 'b.txt'));
      stateItems = [item('/a.txt', 'updated'), item('/b.txt', 'restored')];
      expect(await run(replacing(shown))).toBe('ok');
      expect(restore).toHaveBeenCalledTimes(1);
    });

    it('no list with replace: never', async () => {
      expect(await run(replacing(null))).toBe('warning');
      expect(stepOf('restore_preview_changed')).toMatchObject({ data: { count: 2 } });
      expect(restore).not.toHaveBeenCalled();
    });

    it('a fresh preview over the cap (F1)', async () => {
      writeFiles(docs, { 'c.txt': 'hier c' });
      stateItems.push(item('/c.txt', 'updated'));
      tree['/']!.push(entry('c.txt', 'file'));
      expect(await run(replacing(shownOf('/a.txt', '/b.txt', '/c.txt')))).toBe('warning');
      expect(stepOf('restore_preview_changed')).toMatchObject({ data: { count: 3 } });
      expect(restore).not.toHaveBeenCalled();
    });

    it('a fresh preview that fails, also with keep', async () => {
      restorePreview.mockRejectedValue(new ResticError('restore', 'other', 1, 'kaputt'));
      for (const req of [replacing(shownOf('/a.txt', '/b.txt')), request()]) {
        expect(await run(req)).toBe('warning');
        expect(stepOf('restore_failed')).toMatchObject({ level: 'warning', data: { reason: 'other', targetName: 'Lokale Platte' } });
      }
      expect(restore).not.toHaveBeenCalled();
    });
  });

  it("uses the access of the request's target", async () => {
    const other = targets.add({ name: 'Zweite Platte', kind: 'local', location: path.join(tmp, 'ziel2'), repoId: 'b'.repeat(64) });
    writeFiles(docs, { 'a.txt': 'hier' });
    stateItems = [item('/a.txt', 'unchanged')];
    tree = { '/': [entry('a.txt', 'file')] };
    expect(await run(request({ targetId: other.id }))).toBe('ok');
    expect(access.mock.calls.map(([where]) => where.id)).toEqual(Array(access.mock.calls.length).fill(other.id));
    expect(check.mock.calls.map(([id]) => id)).toEqual([other.id]);
    expect(restorePreview.mock.calls.map(([repo]) => repo)).toEqual([repoOf(other)]);
    expect(restore.mock.calls.map(([repo]) => repo)).toEqual([repoOf(other)]);
    expect(stepOf('restore_started')!.data).toMatchObject({ targetName: 'Zweite Platte' });
  });

  it('gives the check after a restore a limit of its own', async () => {
    const verifyMs = (): number => 7;
    await run(request(), { limits: testLimits({ verifyMs }) });
    const opts = restore.mock.calls[0]![6];
    expect(opts.verifyMs).toBe(verifyMs);
    expect(opts.silenceMs).toBe(LIMITS.of('restoreSilence', 'local'));
  });

  it('reports a non-zero exit after writing as an error, never as done', async () => {
    restore.mockRejectedValue(new RestoreVerifyError(1));
    expect(await run()).toBe('error');
    expect(stepOf('restore_verify_failed')).toMatchObject({ level: 'error' });
    expect(codes()).not.toContain('restore_done');
  });

  it('ends as a warning with the files restic could not write', async () => {
    const failed = Array.from({ length: 25 }, (_, i) => `/f${i}.txt`);
    restore.mockResolvedValue(done({ failed, failedCount: 25 }));
    expect(await run()).toBe('warning');
    const files = steps().filter((step) => step.code === 'restore_file_failed');
    expect(files.map((step) => step.data)).toEqual(failed.slice(0, 20).map((p) => ({ path: p })));
    expect(files.every((step) => step.level === 'warning')).toBe(true);
    expect(stepOf('restore_more_failed')).toMatchObject({ level: 'warning', data: { count: 5 } });
    // Never checked after writing: nothing claims it was done. Where they went and how many came back, last.
    expect(codes()).not.toContain('restore_done');
    expect(steps().at(-1)).toMatchObject({
      code: 'restore_incomplete', level: 'warning', itemName: 'Dokumente',
    });
    expect(steps().at(-1)!.data).toEqual({ files: 2, skipped: 1, destination: docs, failed: 25 });

    // The client keeps only the first 20 paths: the count tells the rest.
    restore.mockResolvedValue(done({ failed: failed.slice(0, 20), failedCount: 25 }));
    expect(await run()).toBe('warning');
    expect(steps().filter((step) => step.code === 'restore_file_failed')).toHaveLength(20);
    expect(stepOf('restore_more_failed')!.data).toEqual({ count: 5 });
  });

  it("names neither restic's text nor a secret for a target over the internet", async () => {
    const box = targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'c'.repeat(64), settings: BOX });
    restore.mockRejectedValue(new ResticError('restore', 'other', 1, 'ssh: pass=geheim'));
    const parent = path.join(shares, 'Ziel');
    fs.mkdirSync(parent);
    expect(await run(request({ targetId: box.id, to: { kind: 'folder', parent } }))).toBe('error');
    expect(stepOf('restore_failed')).toMatchObject({ level: 'error', data: { reason: 'other', targetName: 'Storage Box' }, detail: null });
    expect(JSON.stringify(steps())).not.toContain('geheim');
    expect(lines.join('\n')).not.toContain('geheim');
    expect(lines.some((line) => line.includes('ResticError'))).toBe(true);

    // On a path the words of restic stay.
    restore.mockRejectedValue(new ResticError('restore', 'other', 1, 'kaputt auf der Platte'));
    expect(await run(request({ to: { kind: 'folder', parent } }))).toBe('error');
    expect(stepOf('restore_failed')!.detail).toBe('kaputt auf der Platte');
  });

  it('never looks like a backup of the pair', async () => {
    let at = 0;
    restore.mockImplementation(async (_repo, _id, _root, _includes, _target, _mode, opts) => {
      for (const doneBytes of [0, 50, 100]) {
        at += 1500;
        opts.onProgress?.({ percent: doneBytes / 100, doneBytes, totalBytes: 100, filesDone: 0, totalFiles: 1 });
      }
      return done();
    });
    expect(await run(request(), { now: () => new Date(Date.parse(TIME) + at) })).toBe('ok');
    const live = liveRuns();
    expect(live.length).toBeGreaterThan(1);
    for (const one of live) {
      expect(one.itemName).toBeNull();
      expect(one).not.toHaveProperty('targetName');
      expect(one.restore).toMatchObject({ itemName: 'Dokumente', targetName: 'Lokale Platte' });
      expect(one).toMatchObject({ itemIndex: 1, itemCount: 1 });
    }
    expect(live.at(-1)!.restore).toEqual({ itemName: 'Dokumente', targetName: 'Lokale Platte', doneBytes: 100, totalBytes: 100 });
    expect(live.at(-1)!.percent).toBe(1);
  });

  it('announces its progress at most once a second', async () => {
    restore.mockImplementation(async (_repo, _id, _root, _includes, _target, _mode, opts) => {
      for (const doneBytes of [10, 20, 30]) opts.onProgress?.({ percent: null, doneBytes, totalBytes: 100, filesDone: 0, totalFiles: 1 });
      return done();
    });
    await run();
    expect(liveRuns().filter((one) => (one.restore?.doneBytes ?? 0) > 0)).toHaveLength(0);
  });

  describe('checks the target first and calls nothing more when it is unreachable', () => {
    it('not found', async () => {
      const original = vi.fn(places.original);
      check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
      expect(await run(request(), { places: { ...places, original } })).toBe('error');
      expect(stepOf('target_unreachable')).toMatchObject({
        level: 'error', data: { targetName: 'Lokale Platte', targetKind: 'local' },
      });
      expect(check).toHaveBeenCalledWith(target.id, controller.signal, { limit: 'runCheck' });
      expect(check.mock.invocationCallOrder[0]!).toBeLessThan(Math.min(...access.mock.invocationCallOrder, Infinity));
      for (const call of [original, restorePreview, listDir, walkTree, restore]) expect(call).not.toHaveBeenCalled();
      expect(codes()).toEqual(['restore_started', 'target_unreachable']);
    });

    it('at its limit', async () => {
      check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 120_000 });
      expect(await run()).toBe('error');
      expect(stepOf('target_unreachable')!.data).toEqual({
        targetName: 'Lokale Platte', targetKind: 'local', reason: 'timed_out', limitSeconds: 120,
      });
      expect(restore).not.toHaveBeenCalled();
    });

    it('a changed host key: as a backup says it', async () => {
      check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null, problem: 'host_key_changed' });
      expect(await run()).toBe('error');
      expect(codes()).toEqual(['restore_started', 'host_key_changed']);
      expect(stepOf('host_key_changed')).toMatchObject({
        level: 'error', data: { targetName: 'Lokale Platte', targetKind: 'local' },
      });
      expect(restorePreview).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
    });

    it('no longer stored', async () => {
      expect(await run(request({ targetId: 'weg' }))).toBe('error');
      expect(stepOf('restore_failed')).toMatchObject({ level: 'error', data: { reason: 'other' } });
      expect(check).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
    });
  });

  describe('its end', () => {
    it('records restore_done with what the client counted', async () => {
      restore.mockResolvedValue(done({ restored: 4, kept: 2, bytes: 1234 }));
      expect(await run()).toBe('ok');
      expect(codes()).toEqual(['restore_started', 'restore_done']);
      expect(stepOf('restore_started')).toMatchObject({
        itemName: 'Dokumente', level: 'info',
        data: { targetName: 'Lokale Platte', stateTime: TIME, destination: docs, mode: 'keep', count: 0, whole: 1 },
      });
      expect(stepOf('restore_done')).toMatchObject({
        itemName: 'Dokumente', level: 'info', data: { files: 4, skipped: 2, bytes: 1234, destination: docs },
      });
      expect(runs.get(runId)).toMatchObject({ kind: 'restore', result: 'ok', itemCount: 1, areas: ['folders'] });
      expect(events.slice(-3)).toEqual([
        { type: 'run', run: null }, { type: 'changed', what: 'runs' }, { type: 'changed', what: 'overview' },
      ]);
    });

    it('a container restore run has areas [docker] and takes an old place under dataRoot', async () => {
      const app = path.join(dataRoot, 'disk1', 'appdata', 'nextcloud');
      fs.mkdirSync(app, { recursive: true });
      const container: AppRestoreRequest = request({ itemName: 'nextcloud', to: { kind: 'original', place: app, replace: false, shown: null } });
      // As a folder, the place is outside the shares: refused. As a container's, it is under dataRoot.
      expect(await run(container)).toBe('error');
      expect(stepOf('restore_place_refused')).toBeDefined();
      expect(runs.get(runId)).toMatchObject({ areas: ['folders'] });
      expect(restore).not.toHaveBeenCalled();
      expect(await run({ ...container, area: 'docker', hold: { itemId: 'c1', name: 'nextcloud' } })).toBe('ok');
      expect(codes()).toEqual(['restore_started', 'restore_done']);
      expect(stepOf('restore_started')).toMatchObject({ data: { destination: app } });
      expect(runs.get(runId)).toMatchObject({ kind: 'restore', result: 'ok', itemCount: 1, areas: ['docker'] });
    });

    it('counts the chosen paths', async () => {
      writeFiles(docs, { 'a.txt': 'hier' });
      stateItems = [item('/a.txt', 'unchanged'), item('/b.txt', 'restored')];
      tree = { '/': [entry('a.txt', 'file'), entry('b.txt', 'file')] };
      await run(request({ paths: ['/a.txt', '/b.txt'] }));
      expect(stepOf('restore_started')!.data).toMatchObject({ count: 2, whole: 0 });
      expect(restore.mock.calls[0]![3]).toEqual(['/a.txt', '/b.txt']);
    });

    it('restores into a missing old place without a preview, and never replaces there', async () => {
      fs.rmSync(docs, { recursive: true });
      expect(await run(request({ to: { kind: 'original', place: docs, replace: true, shown: new Map() } }))).toBe('ok');
      expect(restorePreview).not.toHaveBeenCalled();
      expect(restore.mock.calls[0]![4]).toBe(docs);
      expect(restore.mock.calls[0]![5]).toBe('never');
    });

    // I1 (final review): restic would make a missing target itself, for root alone (0700), and never give it the
    // state's owner or rights. The run makes it as it makes the new folder of „In einen anderen Ordner".
    describe('makes a missing old place itself before restic', () => {
      beforeEach(() => {
        fs.rmSync(docs, { recursive: true });
      });

      it('one folder at the real path below the checked parent, empty when restic starts, the end names it', async () => {
        let atStart: string[] | null = null;
        restore.mockImplementation(async () => {
          atStart = fs.readdirSync(docs);
          return done();
        });
        expect(await run()).toBe('ok');
        expect(makeFolderAt).toHaveBeenCalledTimes(1);
        expect(vi.mocked(makeFolderAt).mock.calls[0]!.slice(0, 2)).toEqual([shares, 'Dokumente']);
        expect(atStart).toEqual([]);
        expect(vi.mocked(makeFolderAt).mock.invocationCallOrder[0]!).toBeLessThan(restore.mock.invocationCallOrder[0]!);
        expect(restore.mock.calls[0]![4]).toBe(docs);
        expect(restore.mock.calls[0]![5]).toBe('never');
        expect(stepOf('restore_done')!.data).toMatchObject({ destination: docs });
        expect(makeRestoreFolder).not.toHaveBeenCalled();
      });

      it.skipIf(!HANDLE_FLAGS)(`gives it the owner and the rights of the folder above through its handle${HANDLE_FLAGS ? '' : ` (skipped: ${NO_HANDLE_FLAGS})`}`, async () => {
        fs.chmodSync(shares, 0o750);
        expect(await run()).toBe('ok');
        const above = fs.statSync(shares);
        const made = fs.statSync(docs);
        expect(made.mode & 0o7777).toBe(0o750);
        expect([made.uid, made.gid]).toEqual([above.uid, above.gid]);
        expect(codes()).not.toContain('restore_owner_not_set');
      });

      it('warns with restore_owner_not_set when owner and rights could not be taken over, and still restores', async () => {
        vi.mocked(makeFolderAt).mockImplementationOnce(async (parent, name) => {
          fs.mkdirSync(path.join(parent, name));
          return { path: path.join(parent, name), name, ownerCopied: false };
        });
        const result = await run();
        // Windows has no owner to hand over: nothing to warn about there.
        if (process.platform === 'win32') {
          expect(result).toBe('ok');
          expect(codes()).not.toContain('restore_owner_not_set');
        } else {
          expect(result).toBe('warning');
          expect(stepOf('restore_owner_not_set')).toMatchObject({ level: 'warning', data: { destination: docs } });
        }
        expect(restore.mock.calls[0]![4]).toBe(docs);
      });

      it('refuses when the folder appeared meanwhile, and touches nothing in it', async () => {
        const original: RestorePlaces['original'] = async (place, signal) => {
          const found = await places.original(place, signal);
          writeFiles(docs, { 'neu.txt': 'inzwischen da' });
          return found;
        };
        expect(await run(request(), { places: { ...places, original } })).toBe('error');
        expect(stepOf('restore_place_refused')).toMatchObject({ level: 'error', data: { destination: docs } });
        expect(restore).not.toHaveBeenCalled();
        expect(restorePreview).not.toHaveBeenCalled();
        expect(contentsOf(docs)).toEqual(['neu.txt']);
      });

      linkIt('refuses when the made folder lies elsewhere', async () => {
        const elsewhere = path.join(shares, 'Woanders');
        fs.mkdirSync(elsewhere);
        // A folder on the way swapped for a link between the check and mkdir: the folder resolves elsewhere.
        vi.mocked(makeFolderAt).mockImplementationOnce(async (parent, name) => {
          fs.mkdirSync(path.join(elsewhere, name));
          fs.symlinkSync(path.join(elsewhere, name), path.join(parent, name), 'dir');
          return { path: path.join(parent, name), name, ownerCopied: true };
        });
        expect(await run()).toBe('error');
        expect(stepOf('restore_place_refused')).toMatchObject({ level: 'error', data: { destination: docs } });
        expect(restore).not.toHaveBeenCalled();
      });
    });

    it('ends as cancelled on \u201eAbbrechen\u201c and as interrupted on a stop', async () => {
      restore.mockImplementation((_repo, _id, _root, _includes, _target, _mode, _opts, signal) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(new ResticError('restore', 'cancelled', null, '')), { once: true });
        }));
      const cancelled = run();
      await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
      controller.abort();
      expect(await cancelled).toBe('cancelled');
      // Once restic has started, the end names where it wrote.
      expect(stepOf('cancelled')).toMatchObject({ level: 'warning', itemName: 'Dokumente', data: { destination: docs } });
      expect(codes()).not.toContain('restore_failed');

      controller = new AbortController();
      const stopped = run();
      await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
      controller.abort(ABORT_BY_STOP);
      stopController.abort(ABORT_BY_STOP);
      expect(await stopped).toBe('interrupted');
      expect(stepOf('interrupted')).toMatchObject({ level: 'warning', data: { destination: docs } });
    });

    it('ends as cancelled when the cancel comes during the check of the target', async () => {
      check.mockImplementation(async () => {
        controller.abort();
        return { reachable: false, freeBytes: null, totalBytes: null };
      });
      expect(await run()).toBe('cancelled');
      expect(codes()).toEqual(['restore_started', 'cancelled']);
      // Nothing made, nothing written: no place named.
      expect(stepOf('cancelled')!.data).toEqual({});
    });

    it('starts no restic when the cancel comes while the place answers, or right after', async () => {
      const original: RestorePlaces['original'] = async (place) => {
        controller.abort();
        return { place, exists: false, realParent: path.dirname(place) };
      };
      expect(await run(request(), { places: { ...places, original } })).toBe('cancelled');
      expect(codes()).toEqual(['restore_started', 'cancelled']);
      // After the last check, before restic starts.
      controller = new AbortController();
      access.mockImplementation((where) => {
        controller.abort();
        return repoOf(where);
      });
      // A missing old place: the run has made it (I1), empty, and the end names it.
      fs.rmSync(docs, { recursive: true });
      expect(await run()).toBe('cancelled');
      expect(codes()).toEqual(['restore_started', 'cancelled']);
      expect(stepOf('cancelled')!.data).toEqual({ destination: docs });
      expect(fs.readdirSync(docs)).toEqual([]);
      // A new folder made before the cancel: it is there (empty), and the end names it.
      const parent = path.join(shares, 'Ziel');
      fs.mkdirSync(parent);
      controller = new AbortController();
      expect(await run(request({ to: { kind: 'folder', parent } }))).toBe('cancelled');
      const made = path.join(parent, newFolderName('Dokumente', TIME, 1));
      expect(stepOf('cancelled')!.data).toEqual({ destination: made });
      expect(fs.readdirSync(made)).toEqual([]);
      expect(restore).not.toHaveBeenCalled();
    });

    it('names the new folder when the run fails after it was made, and no place when it fails before', async () => {
      const parent = path.join(shares, 'Ziel');
      fs.mkdirSync(parent);
      access.mockImplementationOnce(() => {
        throw new Error('kaputt');
      });
      expect(await run(request({ to: { kind: 'folder', parent } }))).toBe('error');
      expect(stepOf('restore_failed')!.data).toEqual({
        reason: 'other', targetName: 'Lokale Platte', destination: path.join(parent, newFolderName('Dokumente', TIME, 1)),
      });
      // The fresh preview fails before anything was made or written.
      restorePreview.mockRejectedValueOnce(new ResticError('restore', 'other', 1, 'kaputt'));
      expect(await run()).toBe('warning');
      expect(stepOf('restore_failed')!.data).toEqual({ reason: 'other', targetName: 'Lokale Platte' });
    });

    it('names the limit of a restore gone silent', async () => {
      restore.mockRejectedValue(new ResticError('restore', 'stalled', null, '', 1_800_000));
      expect(await run()).toBe('error');
      expect(stepOf('restore_failed')!.data).toEqual({
        reason: 'stalled', limitSeconds: 1800, targetName: 'Lokale Platte', destination: docs,
      });
      for (const kind of ['timed_out', 'killed', 'other'] as const) {
        restore.mockRejectedValueOnce(new ResticError('restore', kind, null, ''));
        expect(await run()).toBe('error');
        expect(stepOf('restore_failed')!.data).toMatchObject({ reason: kind, destination: docs });
      }
      restore.mockRejectedValueOnce(new RestoreVerifyError(1));
      expect(await run()).toBe('error');
      expect(stepOf('restore_verify_failed')!.data).toEqual({ destination: docs });
    });
  });

  // Nach der Prüfung (3b, Aufgabe 2): the run as an adapter of restoreJob.
  it('reads its target from the store once', async () => {
    const get = vi.spyOn(targets, 'get');
    expect(await run()).toBe('ok');
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(target.id);
    // The LiveRun names it all the same.
    expect(liveRuns().at(-1)!.restore).toMatchObject({ targetName: 'Lokale Platte' });
  });

  it('keeps its result, step, detail and log for a new folder it may not make; the step only gains noWrite and the place', async () => {
    const parent = path.join(shares, 'Ziel');
    fs.mkdirSync(parent);
    vi.mocked(makeRestoreFolder).mockRejectedValueOnce(Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' }));
    expect(await run(request({ to: { kind: 'folder', parent } }))).toBe('error');
    expect(runs.get(runId)!.result).toBe('error');
    expect(stepOf('restore_failed')).toMatchObject({
      level: 'error', code: 'restore_failed', data: { reason: 'other', targetName: 'Lokale Platte', noWrite: 1, parent },
      detail: 'Error: EACCES: permission denied, mkdir',
    });
    expect(Object.keys(stepOf('restore_failed')!.data).sort()).toEqual(['noWrite', 'parent', 'reason', 'targetName']);
    // The app's log has no line for an error outside the steps, as before.
    expect(lines).toEqual([]);
    expect(restore).not.toHaveBeenCalled();
  });

  it('writes no line to the log for an error outside the steps, as before 3b', async () => {
    const parent = path.join(shares, 'Ziel');
    fs.mkdirSync(parent);
    access.mockImplementationOnce(() => {
      throw new TypeError('kaputt');
    });
    expect(await run(request({ to: { kind: 'folder', parent } }))).toBe('error');
    expect(stepOf('restore_failed')).toMatchObject({ level: 'error', detail: 'TypeError: kaputt' });
    expect(lines).toEqual([]);
  });

  describe('with a hold on a container (Design 10, ED24)', () => {
    let units: StoppedUnitStore;
    let fake: FakeDocker;
    let itemId: string;
    let dockerDeps: DockerRunDeps;
    /** The state of the container and the crash list, seen at the moment restic runs. */
    let seen: { state: string | undefined; units: { name: string; purpose: string; runId: string | null }[] } | null;

    beforeEach(async () => {
      units = new StoppedUnitStore(db);
      const containers = new ContainerStore(db);
      itemId = containers.ensureItem('nextcloud').id;
      fake = new FakeDocker({ containers: [{ name: 'nextcloud' }, { name: 'mariadb' }, { name: 'paperless', state: 'exited' }], ownName: 'unraid-backup', stoppedUnits: units });
      dockerDeps = {
        engine: fake, stoppedUnits: units, containers, dataRoot, metaRoot: path.join(tmp, 'shm'),
        templatesDir: path.join(tmp, 'templates'), checkTmpfs: false, sleep: async () => undefined, now: () => new Date(TIME),
        log: (line) => lines.push(line),
      };
      seen = null;
      restore.mockImplementation(async () => {
        seen = {
          state: fake.stateOf('nextcloud'),
          units: units.list().map((unit) => ({ name: unit.name, purpose: unit.purpose, runId: unit.runId })),
        };
        return done();
      });
      await noteRunning(fake);
    });

    const held = (patch: Partial<AppRestoreRequest> = {}): AppRestoreRequest =>
      request({ area: 'docker', hold: { itemId, name: 'nextcloud' }, ...patch });

    it('restore with hold stops, restores, starts; steps in this run; purpose restore on the crash list', async () => {
      expect(await run(held(), { docker: dockerDeps })).toBe('ok');
      expect(restore).toHaveBeenCalledTimes(1);
      expect(seen).toEqual({ state: 'exited', units: [{ name: 'nextcloud', purpose: 'restore', runId }] });
      expect(codes()).toEqual(['container_stopped', 'restore_started', 'restore_done', 'container_started', 'container_downtime']);
      expect(fake.stateOf('nextcloud')).toBe('running');
      expect(fake.stateOf('mariadb')).toBe('running');
      expect(runs.get(runId)).toMatchObject({ result: 'ok', areas: ['docker'] });
      expect(liveRuns().some((live) => live.phase === 'stopping')).toBe(true);
      // The phase events name the target, as the others of the restore do.
      expect(liveRuns().filter((live) => live.phase !== undefined).every((live) => live.restore?.targetName === 'Lokale Platte')).toBe(true);
      await expectNothingLeftStopped(fake, units);
    });

    it('restore without hold never stops', async () => {
      expect(await run(request({ area: 'docker' }), { docker: dockerDeps })).toBe('ok');
      expect(fake.calls.filter((call) => call.op === 'stop')).toEqual([]);
      expect(seen!.state).toBe('running');
      expect(codes()).not.toContain('container_stopped');
    });

    it('restore into another folder with hold never stops', async () => {
      const parent = path.join(shares, 'Ziel');
      fs.mkdirSync(parent);
      expect(await run(held({ to: { kind: 'folder', parent } }), { docker: dockerDeps })).toBe('ok');
      expect(fake.calls.filter((call) => call.op === 'stop')).toEqual([]);
      expect(units.list()).toEqual([]);
    });

    it('restore fails: started anyway', async () => {
      restore.mockImplementation(async () => {
        throw new ResticError('restore', 'other', 1, 'kaputt');
      });
      expect(await run(held(), { docker: dockerDeps })).toBe('error');
      expect(codes()).toContain('restore_failed');
      expect(codes()).toContain('container_started');
      await expectNothingLeftStopped(fake, units);
    });

    it('cancel during the restore: started', async () => {
      restore.mockImplementation(async (_repo, _id, _root, _includes, _target, _mode, _opts, signal) => {
        controller.abort();
        throw new ResticError('restore', 'cancelled', null, signal?.aborted ? 'x' : '');
      });
      expect(await run(held(), { docker: dockerDeps })).toBe('cancelled');
      expect(codes()).toContain('cancelled');
      expect(fake.stateOf('nextcloud')).toBe('running');
      await expectNothingLeftStopped(fake, units);
    });

    it('app stop during the restore: one start, interrupted', async () => {
      restore.mockImplementation(async () => {
        controller.abort(ABORT_BY_STOP);
        stopController.abort();
        throw new ResticError('restore', 'cancelled', null, '');
      });
      expect(await run(held(), { docker: dockerDeps })).toBe('interrupted');
      expect(codes()).toContain('interrupted');
      expect(fake.calls.filter((call) => call.op === 'start')).toHaveLength(1);
      await expectNothingLeftStopped(fake, units);
    });

    it('stop fails: nothing restored, restore_failed is not written, container_stop_failed is', async () => {
      fake.failNext('stop', new DockerError('stop', 'refused', 500, 'nein'));
      // A refused stop is no proof that the container keeps running: its entry stays until it was seen running after
      // the stop window. The clock of this test moves with every wait, so that the window passes.
      let ms = Date.parse(TIME);
      const moving: DockerRunDeps = {
        ...dockerDeps, now: () => new Date(ms),
        sleep: async (wait) => {
          ms += wait;
        },
      };
      expect(await run(held(), { docker: moving })).toBe('error');
      expect(restore).not.toHaveBeenCalled();
      expect(codes()).toContain('container_stop_failed');
      expect(codes()).not.toContain('restore_failed');
      expect(runs.get(runId)!.result).toBe('error');
      expect(fake.stateOf('nextcloud')).toBe('running');
      await vi.waitFor(() => expect(units.list()).toEqual([]));
      await expectNothingLeftStopped(fake, units);
    });

    it('a container that is off is not stopped and not started, the files go back (P13)', async () => {
      const off = dockerDeps.containers.ensureItem('paperless').id;
      expect(await run(held({ hold: { itemId: off, name: 'paperless' } }), { docker: dockerDeps })).toBe('ok');
      expect(restore).toHaveBeenCalledTimes(1);
      expect(fake.calls.filter((call) => call.op === 'stop' || call.op === 'start')).toEqual([]);
      expect(codes()).toContain('container_was_off');
    });

    it('a container that is gone is no reason to refuse: restored without a stop', async () => {
      fake.remove('nextcloud');
      expect(await run(held(), { docker: dockerDeps })).toBe('ok');
      expect(restore).toHaveBeenCalledTimes(1);
      expect(codes()).toContain('container_gone');
      expect(fake.calls.filter((call) => call.op === 'stop')).toEqual([]);
    });

    it('without the group layer wired the restore goes back as before', async () => {
      expect(await run(held())).toBe('ok');
      expect(restore).toHaveBeenCalledTimes(1);
    });

    it('queue hands docker to runRestore', async () => {
      const unused = vi.fn(async () => {
        throw new Error('not for a restore');
      });
      const queue = new RunQueue({
        items: new ItemStore(db), pairs: new PairStore(db), targets, runs,
        targetService: { access, check },
        restic: { backup: unused, unlock: unused, usedBytes: unused, forget: unused, prune: unused, snapshots: unused },
        serverName: 'homeserver', configDir: path.join(tmp, 'config'), sharesRoot: shares, events: hub,
        log: (line) => lines.push(line), places, restoreRestic: { restore, restorePreview, listDir, walkTree }, docker: dockerDeps,
      });
      const id = queue.enqueueRestore(held());
      await queue.idle();
      await queue.stop();
      expect(seen).toEqual({ state: 'exited', units: [{ name: 'nextcloud', purpose: 'restore', runId: id }] });
      expect(runs.get(id)!.result).toBe('ok');
      expect(fake.stateOf('nextcloud')).toBe('running');
    });
  });

  describe('the whole container as a run (Design 10, 4d)', () => {
    const SECRET = 'ub-test-geheim-1';
    const TEMPLATE = Buffer.from(`<Container><Name>nextcloud</Name><Config Name="DB_PASS">${SECRET}</Config></Container>`);
    let units: StoppedUnitStore;
    let containers: ContainerStore;
    let items: ItemStore;
    let settings: SettingsStore;
    let fake: FakeDocker;
    let dockerDeps: DockerRunDeps;
    let whole: NonNullable<RestoreRunDeps['whole']>;
    let dump: Mock<ResticClient['dump']>;
    let appdata: string;
    let ncDir: string;
    let dbDir: string;
    let templatesDir: string;
    let ncId: string;
    let dbId: string;
    /** The size of every path in the state (walkTree), and the free space at every place (statfs). */
    let stateSize: number;
    let free: number;
    /** The containers and the crash list as restic saw them at its first call. */
    let seen: { states: Record<string, string | undefined>; units: { name: string; purpose: string }[] } | null;

    const stateOfAll = (): Record<string, string | undefined> =>
      Object.fromEntries(['nextcloud', 'mariadb', 'paperless'].map((name) => [name, fake.stateOf(name)]));
    const asidesIn = (dir: string, name: string): string[] => contentsOf(dir).filter((one) => one.startsWith(`${name}.alt-`));

    beforeEach(async () => {
      units = new StoppedUnitStore(db);
      containers = new ContainerStore(db);
      items = new ItemStore(db);
      settings = new SettingsStore(db);
      // MariaDB is the older entry; Nextcloud needs it. Paperless stands apart.
      dbId = containers.ensureItem('mariadb').id;
      ncId = containers.ensureItem('nextcloud').id;
      containers.ensureItem('paperless');
      containers.setNeedsByName('nextcloud', ['mariadb']);
      fake = new FakeDocker({
        containers: [{ name: 'nextcloud' }, { name: 'mariadb' }, { name: 'paperless' }], ownName: 'unraid-backup', stoppedUnits: units,
      });
      appdata = path.join(dataRoot, 'user', 'appdata');
      ncDir = path.join(appdata, 'nextcloud');
      dbDir = path.join(appdata, 'mariadb');
      writeFiles(ncDir, { 'config.php': 'heute' });
      writeFiles(dbDir, { 'ibdata': 'heutige daten' });
      templatesDir = path.join(tmp, 'templates');
      dockerDeps = {
        engine: fake, stoppedUnits: units, containers, dataRoot, metaRoot: path.join(tmp, 'shm'), templatesDir,
        checkTmpfs: false, sleep: async () => undefined, now: () => new Date(TIME), log: (line) => lines.push(line),
      };
      stateSize = 100;
      free = 1_000_000;
      dump = vi.fn<ResticClient['dump']>(() => ({ stream: Readable.from([TEMPLATE]), done: Promise.resolve() }));
      whole = {
        settings, containers, items, dataRoot, marked: () => [], templatesDir, restic: { dump },
        statfs: async () => ({ bavail: free, bsize: 1 }),
      };
      seen = null;
      // restic writes the state's folder into the parent, as `restore … <parent> --include /<name>` does.
      restore.mockImplementation(async (_repo, _id, _root, includes, into) => {
        seen ??= { states: stateOfAll(), units: units.list().map((unit) => ({ name: unit.name, purpose: unit.purpose })) };
        for (const include of includes) writeFiles(path.join(into, include.slice(1)), { 'stand.txt': 'aus dem stand' });
        return done();
      });
      walkTree.mockImplementation(async (_repo, _id, _root, onEntry: (e: TreeEntry) => boolean) => {
        onEntry({ path: '/stand.txt', name: 'stand.txt', type: 'file', size: stateSize, mtime: null });
        return { stopped: false };
      });
      await noteRunning(fake);
    });

    function wholeRequest(patch: Partial<WholeRunRequest> = {}): WholeRunRequest {
      return {
        whole: true, targetId: target.id, itemId: ncId, itemName: 'nextcloud', stateId: ID, stateTime: TIME,
        paths: [{ path: ncDir, type: 'dir' }], expect: [{ path: ncDir, now: 'dir' }], noCopy: false, ...patch,
      };
    }

    /** MariaDB as a whole, without a copy: its place is short for the state. */
    function mariadbWithoutCopy(): WholeRunRequest {
      stateSize = 10_000_000;
      return wholeRequest({
        itemId: dbId, itemName: 'mariadb', paths: [{ path: dbDir, type: 'dir' }], expect: [{ path: dbDir, now: 'dir' }], noCopy: true,
      });
    }

    function runWhole(req: WholeRunRequest = wholeRequest(), patch: Partial<RestoreRunDeps> = {}): Promise<RunResult> {
      runId = runs.add('manual', { kind: 'item', itemId: req.itemId }, 'restore');
      return runRestore(deps({ docker: dockerDeps, whole, items, ...patch }), runId, req, controller.signal, stopController.signal);
    }

    const stopsAndStarts = () => fake.calls.filter((call) => call.op === 'stop' || call.op === 'start');

    it('whole: target unreachable → nothing stopped, nothing renamed', async () => {
      check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
      expect(await runWhole()).toBe('error');
      expect(codes()).toEqual(['target_unreachable']);
      expect(stopsAndStarts()).toEqual([]);
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(containers.setAsideOf(ncId)).toEqual([]);
      expect(restore).not.toHaveBeenCalled();
      expect(dump).not.toHaveBeenCalled();
      expect(runs.get(runId)).toMatchObject({ result: 'error', areas: ['docker'] });
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: a place changed since the check → whole_restore_changed, nothing stopped', async () => {
      // The dialog saw no folder there; one is there now.
      expect(await runWhole(wholeRequest({ expect: [{ path: ncDir, now: 'missing' }] }))).toBe('error');
      expect(stepOf('whole_restore_changed')).toMatchObject({ itemName: 'nextcloud', level: 'error', data: {} });
      expect(codes()).toEqual(['whole_restore_changed']);
      expect(stopsAndStarts()).toEqual([]);
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      expect(restore).not.toHaveBeenCalled();
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: the group is stopped, paths set aside and restored, the group started, needed first', async () => {
      expect(await runWhole()).toBe('ok');
      expect(await callOrder(fake, 'stop')).toEqual(['nextcloud', 'mariadb']);
      expect(await callOrder(fake, 'start')).toEqual(['mariadb', 'nextcloud']);
      // While restic wrote, the group was off and on the crash list for a restore; Paperless ran on.
      expect(seen).toEqual({
        states: { nextcloud: 'exited', mariadb: 'exited', paperless: 'running' },
        units: [{ name: 'nextcloud', purpose: 'restore' }, { name: 'mariadb', purpose: 'restore' }],
      });
      expect(restore).toHaveBeenCalledWith(
        expect.anything(), ID, treePathOf(appdata), ['/nextcloud'], appdata, 'never', expect.anything(), expect.anything(),
      );
      expect(contentsOf(ncDir)).toEqual(['stand.txt']);
      const [aside] = asidesIn(appdata, 'nextcloud');
      expect(fs.readFileSync(path.join(appdata, aside!, 'config.php'), 'utf8')).toBe('heute');
      expect(containers.setAsideOf(ncId).map((row) => row.path)).toEqual([path.join(appdata, aside!)]);
      expect(codes()).toEqual([
        'container_stopped', 'container_stopped', 'whole_restore_set_aside', 'whole_restore_done',
        'container_started', 'container_downtime', 'container_started', 'container_downtime',
      ]);
      expect(codes().some((code) => code.startsWith('restore_'))).toBe(false);
      expect(runs.get(runId)).toMatchObject({ result: 'ok', areas: ['docker'] });
      expect(liveRuns().some((live) => live.phase === 'stopping' && live.restore?.itemName === 'nextcloud')).toBe(true);
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: noCopy but space is enough now → kept copy, nothing deleted', async () => {
      // The check said short; the run finds enough space now.
      expect(await runWhole(wholeRequest({ noCopy: true }))).toBe('ok');
      expect(stepOf('whole_restore_kept_copy')).toMatchObject({ level: 'info', data: {} });
      expect(codes()).not.toContain('whole_restore_deleted');
      const [aside] = asidesIn(appdata, 'nextcloud');
      expect(fs.readFileSync(path.join(appdata, aside!, 'config.php'), 'utf8')).toBe('heute');
      expect(contentsOf(ncDir)).toEqual(['stand.txt']);
      // The decision falls before anything is stopped.
      expect(codes().indexOf('whole_restore_kept_copy')).toBeLessThan(codes().indexOf('container_stopped'));
      await expectNothingLeftStopped(fake, units);
    });

    // M7 of the review of task 15: without a copy is not possible while a path missing today is short of space (no
    // deletion is known to free room for it); the run ends before anything is touched.
    it('whole: noCopy and a path missing today is short now → whole_restore_changed, nothing touched (M7)', async () => {
      const extra = path.join(appdata, 'mariadb-extra');
      const request = mariadbWithoutCopy();
      expect(await runWhole({
        ...request, paths: [...request.paths, { path: extra, type: 'dir' }], expect: [...request.expect, { path: extra, now: 'missing' }],
      })).toBe('error');
      expect(stepOf('whole_restore_changed')).toMatchObject({ itemName: 'mariadb', level: 'error', data: {} });
      expect(codes()).toEqual(['whole_restore_changed']);
      expect(stopsAndStarts()).toEqual([]);
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(fs.readFileSync(path.join(dbDir, 'ibdata'), 'utf8')).toBe('heutige daten');
      expect(restore).not.toHaveBeenCalled();
      expect(dump).not.toHaveBeenCalled();
      expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: noCopy and restore fails → container and its dependents stay off, left_off names them, the crash list is empty', async () => {
      restore.mockImplementation(async () => {
        seen ??= { states: stateOfAll(), units: units.list().map((unit) => ({ name: unit.name, purpose: unit.purpose })) };
        throw new ResticError('restore', 'other', 1, 'kaputt');
      });
      expect(await runWhole(mariadbWithoutCopy())).toBe('error');
      expect(codes()).toContain('whole_restore_deleted');
      expect(stepOf('whole_restore_failed')).toMatchObject({ itemName: 'mariadb', data: { path: dbDir, phase: 'restore' } });
      expect(stepOf('whole_restore_left_off')).toMatchObject({ itemName: 'mariadb', level: 'error', data: { names: 'mariadb, nextcloud' } });
      expect(asidesIn(appdata, 'mariadb')).toEqual([]);
      // Stopped as a group, never started again; off the crash list, so the next start of the app starts neither.
      expect(await callOrder(fake, 'stop')).toEqual(['nextcloud', 'mariadb']);
      expect(await callOrder(fake, 'start')).toEqual([]);
      expect(units.list()).toEqual([]);
      expect(stateOfAll()).toEqual({ nextcloud: 'exited', mariadb: 'exited', paperless: 'running' });
      expect(codes()).not.toContain('container_started');
      expect(runs.get(runId)!.result).toBe('error');
      // M6: the entries have left the crash list, so the run closes the journal the core left open.
      expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
      await expectNothingLeftStopped(fake, units, { off: ['mariadb', 'nextcloud'] });
    });

    it('whole: lost in a chain → the played-back one and all that need it stay off; what it needs runs again', async () => {
      // collabora braucht nextcloud braucht mariadb braucht redis; MariaDB is played back without a copy and lost.
      containers.setNeedsByName('collabora', ['nextcloud']);
      containers.setNeedsByName('mariadb', ['redis']);
      fake = new FakeDocker({
        containers: [{ name: 'nextcloud' }, { name: 'mariadb' }, { name: 'paperless' }, { name: 'collabora' }, { name: 'redis' }],
        ownName: 'unraid-backup', stoppedUnits: units,
      });
      dockerDeps.engine = fake;
      await noteRunning(fake);
      restore.mockImplementation(async () => {
        throw new ResticError('restore', 'other', 1, 'kaputt');
      });
      expect(await runWhole(mariadbWithoutCopy())).toBe('error');
      expect(stepOf('whole_restore_left_off')).toMatchObject({ data: { names: 'mariadb, nextcloud, collabora' } });
      expect(await callOrder(fake, 'stop')).toEqual(['collabora', 'nextcloud', 'mariadb', 'redis']);
      expect(await callOrder(fake, 'start')).toEqual(['redis']);
      expect(units.list()).toEqual([]);
      await expectNothingLeftStopped(fake, units, { off: ['mariadb', 'nextcloud', 'collabora'] });
    });

    it('whole: lost because an aside could not be renamed back → kept off as after a delete', async () => {
      // Copy mode: restic fails, and the aside is gone by then, so the old data cannot go back.
      restore.mockImplementation(async () => {
        for (const name of asidesIn(appdata, 'nextcloud')) fs.rmSync(path.join(appdata, name), { recursive: true });
        throw new ResticError('restore', 'other', 1, 'kaputt');
      });
      expect(await runWhole()).toBe('error');
      expect(codes()).toContain('whole_restore_undo_failed');
      expect(stepOf('whole_restore_left_off')).toMatchObject({ data: { names: 'nextcloud' } });
      // Nextcloud stays off; MariaDB, which it needs, runs again.
      expect(await callOrder(fake, 'start')).toEqual(['mariadb']);
      expect(units.list()).toEqual([]);
      await expectNothingLeftStopped(fake, units, { off: ['nextcloud'] });
    });

    it('whole: another container outside the group uses a place → whole_restore_changed, nothing stopped', async () => {
      fake = new FakeDocker({
        containers: [
          { name: 'nextcloud' }, { name: 'mariadb' }, { name: 'paperless' },
          // Inside the place: refuses. A source that holds the place (a file manager) would not.
          { name: 'sync', mounts: [{ type: 'bind', source: path.join(ncDir, 'data'), destination: '/data', rw: true }] },
          { name: 'files', mounts: [{ type: 'bind', source: dataRoot, destination: '/mnt', rw: true }] },
        ],
        ownName: 'unraid-backup', stoppedUnits: units,
      });
      dockerDeps.engine = fake;
      await noteRunning(fake);
      expect(await runWhole()).toBe('error');
      expect(codes()).toEqual(['whole_restore_changed']);
      expect(stopsAndStarts()).toEqual([]);
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(restore).not.toHaveBeenCalled();
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: a container that holds a place only from above does not refuse', async () => {
      fake = new FakeDocker({
        containers: [
          { name: 'nextcloud' }, { name: 'mariadb' }, { name: 'paperless' },
          { name: 'files', mounts: [{ type: 'bind', source: dataRoot, destination: '/mnt', rw: true }] },
        ],
        ownName: 'unraid-backup', stoppedUnits: units,
      });
      dockerDeps.engine = fake;
      await noteRunning(fake);
      expect(await runWhole()).toBe('ok');
      expect(fake.stateOf('files')).toBe('running');
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: the core refuses before any write → whole_restore_changed, the group runs again, nothing kept off', async () => {
      vi.mocked(applyWhole).mockRejectedValueOnce(new WholeRefused({ reason: 'place', path: ncDir }));
      expect(await runWhole()).toBe('error');
      expect(codes()).toContain('whole_restore_changed');
      expect(codes()).not.toContain('whole_restore_left_off');
      expect(await callOrder(fake, 'start')).toEqual(['mariadb', 'nextcloud']);
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: copy mode and restore fails → undone, the group runs with the old data', async () => {
      restore.mockImplementation(async () => {
        throw new ResticError('restore', 'other', 1, 'kaputt');
      });
      expect(await runWhole()).toBe('error');
      expect(stepOf('whole_restore_failed')).toMatchObject({ data: { path: ncDir, phase: 'restore' } });
      expect(codes()).toContain('whole_restore_undone');
      expect(codes()).not.toContain('whole_restore_left_off');
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      expect(containers.setAsideOf(ncId)).toEqual([]);
      expect(await callOrder(fake, 'start')).toEqual(['mariadb', 'nextcloud']);
      // restic's text is neither a step's detail nor a log line.
      expect(steps().every((step) => step.detail === null || !step.detail.includes('kaputt'))).toBe(true);
      expect(lines.join('\n')).not.toContain('kaputt');
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: cancel during restore → undone, cancelled, all started', async () => {
      restore.mockImplementation(async () => {
        controller.abort();
        throw new ResticError('restore', 'cancelled', null, '');
      });
      expect(await runWhole()).toBe('cancelled');
      expect(codes()).toContain('whole_restore_undone');
      expect(codes()).toContain('cancelled');
      expect(codes()).not.toContain('whole_restore_failed');
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      expect(await callOrder(fake, 'start')).toEqual(['mariadb', 'nextcloud']);
      expect(runs.get(runId)!.result).toBe('cancelled');
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: app stop during restore → undone before the start, interrupted', async () => {
      restore.mockImplementation(async () => {
        controller.abort(ABORT_BY_STOP);
        stopController.abort();
        throw new ResticError('restore', 'cancelled', null, '');
      });
      expect(await runWhole()).toBe('interrupted');
      expect(codes()).toContain('interrupted');
      expect(codes().indexOf('whole_restore_undone')).toBeLessThan(codes().indexOf('container_started'));
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      expect(await callOrder(fake, 'start')).toEqual(['mariadb', 'nextcloud']);
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: container gone → no stop, data back, whole_restore_container_gone', async () => {
      fake.remove('nextcloud');
      expect(await runWhole()).toBe('ok');
      expect(stopsAndStarts()).toEqual([]);
      expect(contentsOf(ncDir)).toEqual(['stand.txt']);
      expect(stepOf('whole_restore_container_gone')).toMatchObject({ itemName: 'nextcloud', level: 'info', data: {} });
      expect(codes()).not.toContain('container_gone');
      expect(codes().at(-1)).toBe('whole_restore_container_gone');
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: paused at run time → refused before anything', async () => {
      fake.pause('mariadb');
      await noteRunning(fake);
      expect(await runWhole()).toBe('error');
      // P35: the paused member its own step, the worked one why it was not worked.
      expect(codes()).toEqual(['container_paused', 'container_group_refused']);
      expect(stepOf('container_group_refused')).toMatchObject({ itemName: 'nextcloud', data: { cause: 'paused', by: 'mariadb' } });
      expect(stopsAndStarts()).toEqual([]);
      expect(restore).not.toHaveBeenCalled();
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(containers.setAsideOf(ncId)).toEqual([]);
      expect(fake.stateOf('mariadb')).toBe('paused');
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: the container is this app → nothing stopped, nothing renamed, the end says why', async () => {
      const own = containers.ensureItem('unraid-backup').id;
      const ownDir = path.join(appdata, 'unraid-backup');
      writeFiles(ownDir, { 'app.db': 'heute' });
      const req = wholeRequest({ itemId: own, itemName: 'unraid-backup', paths: [{ path: ownDir, type: 'dir' }], expect: [{ path: ownDir, now: 'dir' }] });
      expect(await runWhole(req)).toBe('error');
      // M7: the check refuses the app itself; reaching the run means it was passed by. No „Umbenennen scheiterte".
      expect(codes()).toEqual(['whole_restore_changed']);
      expect(stepOf('whole_restore_changed')).toMatchObject({ level: 'error', data: {} });
      expect(stopsAndStarts()).toEqual([]);
      expect(contentsOf(ownDir)).toEqual(['app.db']);
      expect(restore).not.toHaveBeenCalled();
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: template dumped before the stop; its content in no step and no log', async () => {
      fs.mkdirSync(templatesDir);
      let stopsAtDump: number | null = null;
      dump.mockImplementation(() => {
        stopsAtDump = fake.calls.filter((call) => call.op === 'stop').length;
        return { stream: Readable.from([TEMPLATE]), done: Promise.resolve() };
      });
      expect(await runWhole()).toBe('ok');
      expect(dump).toHaveBeenCalledTimes(1);
      expect(dump.mock.calls[0]![2]).toBe(treePathOf(path.join(tmp, 'shm', 'container', 'nextcloud', 'unraid-vorlage.xml')));
      expect(stopsAtDump).toBe(0);
      expect(fs.readFileSync(path.join(templatesDir, 'my-nextcloud.xml'))).toEqual(TEMPLATE);
      expect(codes()).toContain('template_written');
      expect(JSON.stringify(steps())).not.toContain(SECRET);
      expect(lines.join('\n')).not.toContain(SECRET);
      expect(JSON.stringify(events)).not.toContain(SECRET);
      await expectNothingLeftStopped(fake, units);
    });

    describe('only the template („nur Docker“, 21.12.2026)', () => {
      const onlyTemplate = (patch: Partial<WholeRunRequest> = {}): WholeRunRequest =>
        wholeRequest({ only: 'template', paths: [], expect: [], ...patch });
      const templateFile = (): string => path.join(templatesDir, 'my-nextcloud.xml');

      it('writes the missing template and touches nothing else: no stop, no rename, no restore', async () => {
        fs.mkdirSync(templatesDir);
        expect(await runWhole(onlyTemplate())).toBe('ok');
        expect(fs.readFileSync(templateFile())).toEqual(TEMPLATE);
        expect(codes()).toEqual(['template_written']);
        expect(stepOf('template_written')).toMatchObject({ itemName: 'nextcloud', level: 'info' });
        expect(stopsAndStarts()).toEqual([]);
        expect(restore).not.toHaveBeenCalled();
        expect(contentsOf(ncDir)).toEqual(['config.php']);
        expect(asidesIn(appdata, 'nextcloud')).toEqual([]);
        expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
        expect(JSON.stringify(steps())).not.toContain(SECRET);
        expect(lines.join('\n')).not.toContain(SECRET);
        expect(JSON.stringify(events)).not.toContain(SECRET);
      });

      it('keeps a template that is there, byte for byte, and says so', async () => {
        fs.mkdirSync(templatesDir);
        fs.writeFileSync(templateFile(), '<Container><Name>nextcloud</Name></Container>');
        expect(await runWhole(onlyTemplate())).toBe('ok');
        expect(fs.readFileSync(templateFile(), 'utf8')).toBe('<Container><Name>nextcloud</Name></Container>');
        expect(codes()).toEqual(['template_kept']);
        expect(stepOf('template_kept')).toMatchObject({ itemName: 'nextcloud', level: 'info' });
      });

      it('a container Docker no longer has: the template comes back and the last step says to install it in Unraid', async () => {
        fs.mkdirSync(templatesDir);
        fake.remove('nextcloud');
        expect(await runWhole(onlyTemplate())).toBe('ok');
        expect(fs.readFileSync(templateFile())).toEqual(TEMPLATE);
        expect(codes()).toEqual(['template_written', 'template_install_next']);
        expect(stepOf('template_install_next')).toMatchObject({ itemName: 'nextcloud', level: 'info' });
      });

      it('a container Docker no longer has, its template already there: only the step that says to install it', async () => {
        fs.mkdirSync(templatesDir);
        fs.writeFileSync(templateFile(), '<Container><Name>nextcloud</Name></Container>');
        fake.remove('nextcloud');
        expect(await runWhole(onlyTemplate())).toBe('ok');
        expect(codes()).toEqual(['template_kept', 'template_install_next']);
      });

      it('the templates are not mounted: a warning, and the state is never read', async () => {
        expect(await runWhole(onlyTemplate())).toBe('warning');
        expect(codes()).toEqual(['template_not_mounted']);
        expect(stepOf('template_not_mounted')).toMatchObject({ itemName: 'nextcloud', level: 'warning' });
        expect(dump).not.toHaveBeenCalled();
      });

      it('no template in the state: a warning, nothing written', async () => {
        fs.mkdirSync(templatesDir);
        dump.mockImplementation(() => ({ stream: Readable.from([]), done: Promise.reject(new Error('no such file')) }));
        expect(await runWhole(onlyTemplate())).toBe('warning');
        expect(codes()).toEqual(['template_not_in_state']);
        expect(stepOf('template_not_in_state')).toMatchObject({ itemName: 'nextcloud', level: 'warning' });
        expect(contentsOf(templatesDir)).toEqual([]);
      });

      it('the file cannot be written: a warning that names no data, and no content in a step or a log', async () => {
        fs.mkdirSync(templatesDir);
        const failing = { ...REAL_DISK, writeNew: async () => { throw Object.assign(new Error(SECRET), { code: 'EACCES' }); } };
        expect(await runWhole(onlyTemplate(), { whole: { ...whole, disk: failing } })).toBe('warning');
        expect(codes()).toEqual(['template_write_failed']);
        expect(stepOf('template_write_failed')).toMatchObject({ level: 'warning', data: { alone: 1 } });
        expect(contentsOf(templatesDir)).toEqual([]);
        expect(JSON.stringify(steps())).not.toContain(SECRET);
        expect(lines.join('\n')).not.toContain(SECRET);
      });

      it('the target does not answer: an error before the state is read', async () => {
        fs.mkdirSync(templatesDir);
        check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
        expect(await runWhole(onlyTemplate())).toBe('error');
        expect(codes()).toEqual(['target_unreachable']);
        expect(dump).not.toHaveBeenCalled();
        expect(contentsOf(templatesDir)).toEqual([]);
      });

      it('the entry was removed since the order: whole_restore_changed, nothing written', async () => {
        fs.mkdirSync(templatesDir);
        // Removed while the run checks the target: after the order, before the run looks for the entry.
        check.mockImplementation(async () => {
          items.remove(ncId);
          return { reachable: true, freeBytes: null, totalBytes: null };
        });
        expect(await runWhole(onlyTemplate())).toBe('error');
        expect(codes()).toEqual(['whole_restore_changed']);
        expect(contentsOf(templatesDir)).toEqual([]);
      });

      it('an open journal of another whole restore does not hold it up, and stays as it is', async () => {
        fs.mkdirSync(templatesDir);
        settings.set(WHOLE_JOURNAL_KEY, JSON.stringify({ runId: 'r0', itemId: dbId, name: 'mariadb', noCopy: false, entries: [] }));
        const before = settings.get(WHOLE_JOURNAL_KEY);
        expect(await runWhole(onlyTemplate())).toBe('ok');
        expect(codes()).toEqual(['template_written']);
        expect(settings.get(WHOLE_JOURNAL_KEY)).toBe(before);
      });

      it('Docker does not answer: the template is written all the same, without the step about Unraid', async () => {
        fs.mkdirSync(templatesDir);
        fake.failNext('list', new DockerError('list', 'refused', 500, 'nein'));
        expect(await runWhole(onlyTemplate())).toBe('ok');
        expect(codes()).toEqual(['template_written']);
      });
    });

    it('whole: set aside sizes measured after the start', async () => {
      const measured: { size: number | null; running: string | undefined; starts: number }[] = [];
      const setAsideSize = containers.setAsideSize.bind(containers);
      vi.spyOn(containers, 'setAsideSize').mockImplementation((id, size) => {
        measured.push({ size, running: fake.stateOf('nextcloud'), starts: fake.calls.filter((call) => call.op === 'start').length });
        setAsideSize(id, size);
      });
      expect(await runWhole()).toBe('ok');
      expect(measured).toEqual([{ size: 'heute'.length, running: 'running', starts: 2 }]);
      expect(containers.setAsideOf(ncId).map((row) => row.sizeBytes)).toEqual(['heute'.length]);
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: an open journal → nothing stopped, whole_restore_changed with open', async () => {
      settings.set(WHOLE_JOURNAL_KEY, JSON.stringify({ runId: 'alt', itemId: dbId, name: 'mariadb', noCopy: false, entries: [] }));
      expect(await runWhole()).toBe('error');
      expect(codes()).toEqual(['whole_restore_changed']);
      // M5 (b): not „Prüf noch einmal": an earlier whole restore is not finished; a restart of the app cleans it up.
      expect(stepOf('whole_restore_changed')).toMatchObject({ level: 'error', data: { open: 1 } });
      expect(stopsAndStarts()).toEqual([]);
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(settings.get(WHOLE_JOURNAL_KEY)).not.toBeNull();
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: a lost journal whose kept-off containers left the crash list is closed, and the run goes on', async () => {
      // A close after `lost` that failed before (M6/task 7): only its retry (M5 a of the review).
      settings.set(WHOLE_JOURNAL_KEY, JSON.stringify({ runId: 'alt', itemId: dbId, name: 'mariadb', noCopy: true, lost: true, entries: [] }));
      expect(await runWhole()).toBe('ok');
      expect(codes()).not.toContain('whole_restore_changed');
      expect(codes()).toContain('whole_restore_done');
      expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
      expect(contentsOf(ncDir)).toEqual(['stand.txt']);
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: a lost journal whose kept-off container is still on the crash list stays, open, nothing stopped', async () => {
      const lost = JSON.stringify({ runId: 'alt', itemId: dbId, name: 'mariadb', noCopy: true, lost: true, entries: [] });
      settings.set(WHOLE_JOURNAL_KEY, lost);
      // Nextcloud (needs MariaDB) was kept off by that run and could not leave the list.
      units.add({ kind: 'container', unitId: 'alt-nc', name: 'nextcloud', itemId: ncId, runId: 'alt', purpose: 'restore' });
      expect(await runWhole()).toBe('error');
      expect(codes()).toEqual(['whole_restore_changed']);
      expect(stepOf('whole_restore_changed')).toMatchObject({ data: { open: 1 } });
      expect(settings.get(WHOLE_JOURNAL_KEY)).toBe(lost);
      expect(stopsAndStarts()).toEqual([]);
      expect(restore).not.toHaveBeenCalled();
    });

    it('whole: another journal opened before the core answers → whole_restore_changed, nothing touched, the group runs', async () => {
      // A journal that appears after the run's own look (here while the template is read): the core touches nothing.
      fs.mkdirSync(templatesDir);
      const other = JSON.stringify({ runId: 'alt', itemId: dbId, name: 'mariadb', noCopy: true, lost: true, entries: [] });
      dump.mockImplementation(() => {
        settings.set(WHOLE_JOURNAL_KEY, other);
        return { stream: Readable.from([TEMPLATE]), done: Promise.resolve() };
      });
      expect(await runWhole()).toBe('error');
      expect(codes()).toEqual([
        'container_stopped', 'container_stopped', 'whole_restore_changed',
        'container_started', 'container_downtime', 'container_started', 'container_downtime',
      ]);
      expect(stepOf('whole_restore_changed')).toMatchObject({ data: { open: 1 } });
      expect(restore).not.toHaveBeenCalled();
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      expect(fs.readdirSync(templatesDir)).toEqual([]);
      // The other journal is not this run's to close.
      expect(settings.get(WHOLE_JOURNAL_KEY)).toBe(other);
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: after a lost run the journal is closed and the next whole restore of the container runs', async () => {
      restore.mockImplementationOnce(async () => {
        throw new ResticError('restore', 'other', 1, 'kaputt');
      });
      expect(await runWhole(mariadbWithoutCopy())).toBe('error');
      expect(codes()).toContain('whole_restore_left_off');
      expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
      await expectNothingLeftStopped(fake, units, { off: ['mariadb', 'nextcloud'] });
      // Played back again: the data comes back. Both were off before this run, so it neither stops nor starts them
      // (only what ran is started); the owner starts them.
      const calls = fake.calls.length;
      const second = mariadbWithoutCopy();
      expect(await runWhole({ ...second, expect: [{ path: dbDir, now: 'missing' }], noCopy: false })).toBe('ok');
      expect(contentsOf(dbDir)).toEqual(['stand.txt']);
      expect(codes()).toContain('whole_restore_done');
      expect(fake.calls.slice(calls).filter((call) => call.op === 'stop' || call.op === 'start')).toEqual([]);
      expect(stateOfAll()).toEqual({ nextcloud: 'exited', mariadb: 'exited', paperless: 'running' });
      expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
      expect(units.list()).toEqual([]);
      await expectNothingLeftStopped(fake, units, { off: ['mariadb', 'nextcloud'] });
    });

    it('whole: runGroup throws after lost → the journal stays open', async () => {
      restore.mockImplementation(async () => {
        throw new ResticError('restore', 'other', 1, 'kaputt');
      });
      // The group layer throws once the work is done (after keepOff): the catch of the run, which never closes.
      const { runGroup: realRunGroup } = await vi.importActual<typeof import('../docker/group-run.ts')>('../docker/group-run.ts');
      vi.mocked(runGroup).mockImplementationOnce((d, id, purpose, members, work, record, signal, stopSignal) => realRunGroup(d, id, purpose, members, {
        ...work,
        work: async (member, held, workSignal) => {
          await work.work(member, held, workSignal);
          throw new Error('database locked');
        },
      }, record, signal, stopSignal));
      expect(await runWhole(mariadbWithoutCopy())).toBe('error');
      expect(lines).toContain(`Ganzer Container ${runId}: Gruppe unerwartet beendet (Error)`);
      const journal = readJournal(settings);
      expect(journal).toMatchObject({ itemId: dbId, lost: true });
      // keepOff was asked before the throw: both stay off and off the list; the next start keeps the entry off.
      expect(await callOrder(fake, 'start')).toEqual([]);
      expect(units.list()).toEqual([]);
      await expectNothingLeftStopped(fake, units, { off: ['mariadb', 'nextcloud'] });
    });

    it('whole: the dependents cannot be read after lost → the whole group stays off, nothing started (I1)', async () => {
      let failed = false;
      restore.mockImplementation(async () => {
        failed = true;
        throw new ResticError('restore', 'other', 1, 'kaputt');
      });
      // „database locked" once the core has answered: before the fix the work threw before keepOff and the group started.
      const neededBy = containers.neededBy.bind(containers);
      vi.spyOn(containers, 'neededBy').mockImplementation((id) => {
        if (failed) throw new Error('database locked');
        return neededBy(id);
      });
      const get = items.get.bind(items);
      vi.spyOn(items, 'get').mockImplementation((id) => {
        if (failed) throw new Error('database locked');
        return get(id);
      });
      expect(await runWhole(mariadbWithoutCopy())).toBe('error');
      expect(await callOrder(fake, 'start')).toEqual([]);
      expect(codes()).not.toContain('container_started');
      expect(stateOfAll()).toEqual({ nextcloud: 'exited', mariadb: 'exited', paperless: 'running' });
      // The deleted folder is not made anew by a start (Docker would create an empty one).
      expect(fs.existsSync(dbDir)).toBe(false);
      expect(stepOf('whole_restore_left_off')).toMatchObject({ itemName: 'mariadb', data: { names: 'mariadb, nextcloud' } });
      expect(lines).toContain(`Ganzer Container ${runId}: abhängige Container nicht gelesen (Error); die ganze Gruppe bleibt aus`);
      expect(units.list()).toEqual([]);
      await expectNothingLeftStopped(fake, units, { off: ['mariadb', 'nextcloud'] });
    });

    it('whole: the core throws after its journal was written → kept off like lost, the journal stays (M4)', async () => {
      vi.mocked(applyWhole).mockImplementationOnce(async (core, input) => {
        core.settings.set(WHOLE_JOURNAL_KEY, JSON.stringify({ runId: input.runId, itemId: input.itemId, name: input.name, noCopy: false, entries: [] }));
        throw new Error('unexpected');
      });
      expect(await runWhole()).toBe('error');
      expect(stepOf('whole_restore_failed')).toMatchObject({ level: 'error' });
      expect(stepOf('whole_restore_left_off')).toMatchObject({ data: { names: 'nextcloud' } });
      // Nextcloud stays off; MariaDB, which it needs, runs again.
      expect(await callOrder(fake, 'start')).toEqual(['mariadb']);
      expect(readJournal(settings)).toMatchObject({ runId, itemId: ncId });
      expect(units.list()).toEqual([]);
      await expectNothingLeftStopped(fake, units, { off: ['nextcloud'] });
    });

    it('whole: the core throws without a journal → nothing kept off, the group runs again', async () => {
      vi.mocked(applyWhole).mockRejectedValueOnce(new Error('unexpected'));
      expect(await runWhole()).toBe('error');
      expect(codes()).not.toContain('whole_restore_left_off');
      expect(await callOrder(fake, 'start')).toEqual(['mariadb', 'nextcloud']);
      expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
      await expectNothingLeftStopped(fake, units);
    });

    // M6 and M8 of the final review: a whole restore that did not begin says so, with phase start, not „Umbenennen …
    // scheiterte" nor „Seit der Prüfung hat sich etwas geändert".
    it('whole: the core\'s first journal write fails → whole_restore_failed with phase start, no changed, the group runs again', async () => {
      vi.spyOn(settings, 'set').mockImplementationOnce(() => {
        throw new Error('database is locked');
      });
      expect(await runWhole()).toBe('error');
      expect(codes()).toEqual([
        'container_stopped', 'container_stopped', 'whole_restore_failed',
        'container_started', 'container_downtime', 'container_started', 'container_downtime',
      ]);
      expect(stepOf('whole_restore_failed')).toMatchObject({ itemName: 'nextcloud', level: 'error', data: { path: ncDir, phase: 'start' } });
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      expect(restore).not.toHaveBeenCalled();
      expect(settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: not wired → whole_restore_failed with phase start, nothing touched', async () => {
      expect(await runWhole(wholeRequest(), { whole: undefined })).toBe('error');
      expect(codes()).toEqual(['whole_restore_failed']);
      expect(stepOf('whole_restore_failed')).toMatchObject({ level: 'error', data: { path: ncDir, phase: 'start' } });
      expect(lines).toContain(`Ganzer Container ${runId}: nicht eingerichtet`);
      expect(stopsAndStarts()).toEqual([]);
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
    });

    it('whole: the group layer throws before the work → whole_restore_failed with phase start, nothing touched', async () => {
      vi.mocked(runGroup).mockRejectedValueOnce(new Error('database locked'));
      expect(await runWhole()).toBe('error');
      expect(codes()).toEqual(['whole_restore_failed']);
      expect(stepOf('whole_restore_failed')).toMatchObject({ level: 'error', data: { path: ncDir, phase: 'start' } });
      expect(lines).toContain(`Ganzer Container ${runId}: Gruppe unerwartet beendet (Error)`);
      expect(restore).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      await expectNothingLeftStopped(fake, units);
    });

    // M2 of the final review: the container disappears between the run's list and the group layer's (an update of
    // Unraid makes it anew); the run's guard counted its group as stopped, so it is asked again with a fresh list.
    async function goneBeforeTheGroup(): Promise<void> {
      const { runGroup: realRunGroup } = await vi.importActual<typeof import('../docker/group-run.ts')>('../docker/group-run.ts');
      vi.mocked(runGroup).mockImplementationOnce(async (...args) => {
        fake.remove('nextcloud');
        return realRunGroup(...args);
      });
    }

    it('whole: the container gone before the group layer looks → the data go back without a stop', async () => {
      await goneBeforeTheGroup();
      // The result (error by the group layer's container_gone) is open point (5) of the final review, accepted.
      await runWhole();
      expect(contentsOf(ncDir)).toEqual(['stand.txt']);
      expect(codes()).toContain('whole_restore_container_gone');
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: the container gone before the group layer looks and a running member of its group at a place → refused, nothing touched', async () => {
      // MariaDB (Nextcloud needs it) binds a folder inside Nextcloud's place and runs. With Nextcloud running at the run's
      // look the group counted as stopped; once Nextcloud is gone, nothing is stopped.
      fake = new FakeDocker({
        containers: [
          { name: 'nextcloud' }, { name: 'paperless' },
          { name: 'mariadb', mounts: [{ type: 'bind', source: path.join(ncDir, 'db'), destination: '/db', rw: true }] },
        ],
        ownName: 'unraid-backup', stoppedUnits: units,
      });
      dockerDeps.engine = fake;
      await noteRunning(fake);
      await goneBeforeTheGroup();
      expect(await runWhole()).toBe('error');
      expect(codes()).toContain('whole_restore_changed');
      expect(stepOf('whole_restore_changed')).toMatchObject({ level: 'error', data: {} });
      expect(restore).not.toHaveBeenCalled();
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      expect(containers.setAsideOf(ncId)).toEqual([]);
      expect(fake.stateOf('mariadb')).toBe('running');
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: the container off before the run and a running member of its group at a place → refused, nothing touched (I2)', async () => {
      // MariaDB is off; Nextcloud (needs it) runs with a bind inside MariaDB's folder. The group would not be stopped.
      fake = new FakeDocker({
        containers: [
          { name: 'nextcloud', mounts: [{ type: 'bind', source: path.join(dbDir, 'shared'), destination: '/db', rw: true }] },
          { name: 'mariadb', state: 'exited' }, { name: 'paperless' },
        ],
        ownName: 'unraid-backup', stoppedUnits: units,
      });
      dockerDeps.engine = fake;
      await noteRunning(fake);
      expect(await runWhole(wholeRequest({ itemId: dbId, itemName: 'mariadb', paths: [{ path: dbDir, type: 'dir' }], expect: [{ path: dbDir, now: 'dir' }] }))).toBe('error');
      expect(codes()).toEqual(['whole_restore_changed']);
      expect(stopsAndStarts()).toEqual([]);
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(fs.readFileSync(path.join(dbDir, 'ibdata'), 'utf8')).toBe('heutige daten');
      expect(restore).not.toHaveBeenCalled();
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: the container running and a member of its group at a place → the group is stopped, no refusal', async () => {
      fake = new FakeDocker({
        containers: [
          { name: 'nextcloud', mounts: [{ type: 'bind', source: path.join(dbDir, 'shared'), destination: '/db', rw: true }] },
          { name: 'mariadb' }, { name: 'paperless' },
        ],
        ownName: 'unraid-backup', stoppedUnits: units,
      });
      dockerDeps.engine = fake;
      await noteRunning(fake);
      expect(await runWhole(wholeRequest({ itemId: dbId, itemName: 'mariadb', paths: [{ path: dbDir, type: 'dir' }], expect: [{ path: dbDir, now: 'dir' }] }))).toBe('ok');
      expect(await callOrder(fake, 'stop')).toEqual(['nextcloud', 'mariadb']);
      expect(contentsOf(dbDir)).toEqual(['stand.txt']);
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: the container not listed and another running container at a place → refused, nothing touched (I2)', async () => {
      fake = new FakeDocker({
        containers: [
          { name: 'nextcloud', mounts: [{ type: 'bind', source: path.join(dbDir, 'shared'), destination: '/db', rw: true }] },
          { name: 'paperless' },
        ],
        ownName: 'unraid-backup', stoppedUnits: units,
      });
      dockerDeps.engine = fake;
      await noteRunning(fake);
      expect(await runWhole(wholeRequest({ itemId: dbId, itemName: 'mariadb', paths: [{ path: dbDir, type: 'dir' }], expect: [{ path: dbDir, now: 'dir' }] }))).toBe('error');
      expect(codes()).toEqual(['whole_restore_changed']);
      expect(fs.readFileSync(path.join(dbDir, 'ibdata'), 'utf8')).toBe('heutige daten');
      expect(restore).not.toHaveBeenCalled();
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: an off container outside the group at a place → refused, nothing stopped, nothing renamed', async () => {
      // Its data inside the place would go back to the state without a word: it counts in any state.
      fake = new FakeDocker({
        containers: [
          { name: 'nextcloud' }, { name: 'mariadb' }, { name: 'paperless' },
          { name: 'sync', state: 'exited', mounts: [{ type: 'bind', source: path.join(ncDir, 'data'), destination: '/data', rw: true }] },
        ],
        ownName: 'unraid-backup', stoppedUnits: units,
      });
      dockerDeps.engine = fake;
      await noteRunning(fake);
      expect(await runWhole()).toBe('error');
      expect(codes()).toEqual(['whole_restore_changed']);
      expect(stopsAndStarts()).toEqual([]);
      expect(contentsOf(appdata)).toEqual(['mariadb', 'nextcloud']);
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      expect(restore).not.toHaveBeenCalled();
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: a container outside the group on another way to the share → refused, nothing stopped (I3)', async () => {
      fake = new FakeDocker({
        containers: [
          { name: 'nextcloud' }, { name: 'mariadb' }, { name: 'paperless' },
          // The place is <root>/user/appdata/nextcloud; this one reaches it through the cache pool.
          { name: 'sync', mounts: [{ type: 'bind', source: path.join(dataRoot, 'cache', 'appdata', 'nextcloud', 'data'), destination: '/data', rw: true }] },
        ],
        ownName: 'unraid-backup', stoppedUnits: units,
      });
      dockerDeps.engine = fake;
      await noteRunning(fake);
      expect(await runWhole()).toBe('error');
      expect(codes()).toEqual(['whole_restore_changed']);
      expect(stopsAndStarts()).toEqual([]);
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      expect(restore).not.toHaveBeenCalled();
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: noCopy and the size in the state cannot be told → kept copy with unknown, nothing deleted (M1)', async () => {
      walkTree.mockRejectedValue(new ResticError('ls', 'other', 1, 'kaputt'));
      expect(await runWhole(wholeRequest({ noCopy: true }))).toBe('ok');
      expect(stepOf('whole_restore_kept_copy')).toMatchObject({ level: 'info', data: { unknown: 1 } });
      expect(codes()).not.toContain('whole_restore_deleted');
      const [aside] = asidesIn(appdata, 'nextcloud');
      expect(fs.readFileSync(path.join(appdata, aside!, 'config.php'), 'utf8')).toBe('heute');
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: Docker unreachable at run time → docker_unreachable, nothing touched', async () => {
      fake.setAccess('unreachable');
      expect(await runWhole()).toBe('error');
      expect(codes()).toEqual(['docker_unreachable']);
      expect(stepOf('docker_unreachable')).toMatchObject({ level: 'error', data: { access: 'unreachable' } });
      expect(stopsAndStarts()).toEqual([]);
      expect(fs.readFileSync(path.join(ncDir, 'config.php'), 'utf8')).toBe('heute');
      expect(restore).not.toHaveBeenCalled();
      fake.setAccess('ok');
      await expectNothingLeftStopped(fake, units);
    });

    it('whole: container gone with the template written → whole_restore_container_gone with template (M2)', async () => {
      fs.mkdirSync(templatesDir);
      fake.remove('nextcloud');
      expect(await runWhole()).toBe('ok');
      expect(codes()).toContain('template_written');
      expect(stepOf('whole_restore_container_gone')).toMatchObject({ data: { template: 1 } });
    });

    it('whole: a kept-off entry that cannot leave the crash list is named in the log; the journal stays open', async () => {
      restore.mockImplementation(async () => {
        throw new ResticError('restore', 'other', 1, 'kaputt');
      });
      vi.spyOn(units, 'remove').mockImplementation(() => {
        throw new Error('database locked');
      });
      expect(await runWhole(mariadbWithoutCopy())).toBe('error');
      expect(await callOrder(fake, 'start')).toEqual([]);
      expect(units.list().map((unit) => unit.name).sort()).toEqual(['mariadb', 'nextcloud']);
      expect(lines).toContain(
        `Ganzer Container ${runId}: mariadb, nextcloud bleiben auf der Absturzliste; das Journal bleibt offen, damit der nächste Start der App sie aus lässt`,
      );
      expect(readJournal(settings)).toMatchObject({ itemId: dbId, lost: true });
      await expectNothingLeftStopped(fake, units, { listed: ['mariadb', 'nextcloud'] });
    });

    it('restore with hold stops the group (4b with 4c)', async () => {
      const req = request({ area: 'docker', hold: { itemId: ncId, name: 'nextcloud' }, treeRoot: ncDir, to: { kind: 'original', place: ncDir, replace: false, shown: null } });
      restore.mockImplementation(async () => {
        seen ??= { states: stateOfAll(), units: units.list().map((unit) => ({ name: unit.name, purpose: unit.purpose })) };
        return done();
      });
      expect(await run(req, { docker: dockerDeps, items })).toBe('ok');
      expect(seen!.states).toEqual({ nextcloud: 'exited', mariadb: 'exited', paperless: 'running' });
      expect(await callOrder(fake, 'stop')).toEqual(['nextcloud', 'mariadb']);
      expect(await callOrder(fake, 'start')).toEqual(['mariadb', 'nextcloud']);
      expect(codes()).toEqual([
        'container_stopped', 'container_stopped', 'restore_started', 'restore_done',
        'container_started', 'container_downtime', 'container_started', 'container_downtime',
      ]);
      await expectNothingLeftStopped(fake, units);
    });
  });
});
