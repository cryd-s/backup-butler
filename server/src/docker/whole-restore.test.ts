import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepCode, StepLevel } from '../api-types.ts';
import * as dirents from '../fs/dirents.ts';
import { SKIP_MARKER } from '../fs/paths.ts';
import { DOCKER_LIMITS, LIMITS } from '../limits.ts';
import type { RepoAccess, ResticClient, RestoreOutcome } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { SettingsStore } from '../store/settings.ts';
import {
  applyWhole, asideNameFor, AsideNamesTaken, closeJournal, measureSetAside, placesOfWhole, readJournal, REAL_DISK, spaceOf,
  undoInterruptedWhole, WHOLE_JOURNAL_KEY, WholeRefused, type WholeApplyDeps, type WholeDisk, type WholeJournal,
  type WholeOutcome, type WholePlace,
} from './whole-restore.ts';

// The disk is a test folder; restic is a stand-in that writes the state's files (or throws). Every test works only in
// folders it made below the system's temp folder.

const STATE_ID = 'a'.repeat(64);
const REPO: RepoAccess = { location: '/nicht/benutzt', passwordFile: '/nicht/benutzt' };
const SECRET = 'ub-test-geheim-1';
/** 5.12.2026 10:12 local time: the names end in 2026-12-05-1012. */
const AT = new Date(2026, 11, 5, 10, 12, 30);
const STAMP = '2026-12-05-1012';
/** The calls of fsp before any spy (the crash model fails them while the app is „dead"). */
const REAL_FSP = {
  lstat: fsp.lstat, stat: fsp.stat, realpath: fsp.realpath, readdir: fsp.readdir, statfs: fsp.statfs, open: fsp.open,
};

/** A link to a folder that needs no rights on Windows. */
function linkDir(target: string, at: string): void {
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * The exclusive way of POSIX (P49) also on Windows: a folder is renamed over an empty folder as Linux does (Windows'
 * rename cannot), a file over a file as both do.
 */
const POSIX_LIKE: WholeDisk = {
  ...REAL_DISK,
  exclusive: true,
  rename: async (from, to) => {
    if (process.platform === 'win32') {
      let isDir = false;
      try {
        isDir = (await fsp.lstat(to)).isDirectory();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      // ENOTEMPTY for a folder that is not empty, as on Linux.
      if (isDir && (await fsp.lstat(from)).isDirectory()) await fsp.rmdir(to);
    }
    await fsp.rename(from, to);
  },
};
const LOOK_THEN_RENAME: WholeDisk = { ...REAL_DISK, exclusive: false };
const DISKS: [string, WholeDisk][] = [['exclusive (POSIX)', POSIX_LIKE], ['lstat and rename (Windows)', LOOK_THEN_RENAME]];

type StateContent = { type: 'dir'; files: Record<string, string> } | { type: 'file'; content: string };

interface Step { level: StepLevel; code: StepCode; data: Record<string, string | number | string[]> }

interface World {
  tmp: string;
  dataRoot: string;
  appdata: string;
  templatesDir: string;
  db: DatabaseSync;
  settings: SettingsStore;
  containers: ContainerStore;
  itemId: string;
  steps: Step[];
  lines: string[];
  /** What the state holds at each path. */
  state: Map<string, StateContent>;
  /** The restore calls of the stand-in: [treeRoot, includes, target, overwrite]. */
  restores: [string, string[], string, string][];
  /** Called by the stand-in before it writes a path; may throw, or return 'partial' to write half and throw. */
  beforeRestore: (place: string, signal: AbortSignal | undefined) => void | 'partial';
  /** The path of the state for the place restic writes (an exclusive share: the pool path back to the written one). */
  seenAs: (place: string) => string;
  restic: Pick<ResticClient, 'restore'>;
  deps(over?: Partial<WholeApplyDeps>): WholeApplyDeps;
  close(): void;
}

const worlds: World[] = [];

function makeWorld(): World {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-whole-')));
  const dataRoot = path.join(tmp, 'mnt');
  const appdata = path.join(dataRoot, 'user', 'appdata');
  const templatesDir = path.join(tmp, 'templates');
  fs.mkdirSync(appdata, { recursive: true });
  fs.mkdirSync(templatesDir);
  const db = openDatabase(path.join(tmp, 'config'));
  const settings = new SettingsStore(db);
  const containers = new ContainerStore(db, () => AT);
  const itemId = containers.ensureItem('nextcloud').id;
  const world: World = {
    tmp, dataRoot, appdata, templatesDir, db, settings, containers, itemId,
    steps: [], lines: [], state: new Map(), restores: [], beforeRestore: () => undefined, seenAs: (place) => place,
    restic: {
      restore: vi.fn(async (_repo, _id, treeRoot, includes, target, overwrite, _opts, signal): Promise<RestoreOutcome> => {
        world.restores.push([treeRoot, includes, target, overwrite]);
        const place = path.join(target, includes[0]!.slice(1));
        const how = world.beforeRestore(place, signal);
        if (signal?.aborted) throw signal.reason;
        const content = world.state.get(world.seenAs(place));
        if (content === undefined) throw new Error('not in the state');
        let files = 0;
        if (content.type === 'file') {
          fs.writeFileSync(place, content.content, { flag: 'wx' });
          files = 1;
        } else {
          fs.mkdirSync(place);
          for (const [name, text] of Object.entries(content.files)) {
            fs.writeFileSync(path.join(place, name), text, { flag: 'wx' });
            files++;
            if (how === 'partial') throw new Error('restic stopped');
          }
        }
        if (how === 'partial') throw new Error('restic stopped');
        return { restored: files, kept: 0, bytes: 1, failed: [], failedCount: 0 };
      }) as ResticClient['restore'],
    },
    deps: (over = {}) => ({
      restic: world.restic, repo: REPO, settings, containers, dataRoot, marked: () => [], templatesDir, limits: LIMITS,
      log: (line) => world.lines.push(line), now: () => AT,
      record: (level, code, data) => world.steps.push({ level, code, data }),
      ...over,
    }),
    close: () => {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
  worlds.push(world);
  return world;
}

let w: World;

beforeEach(() => {
  w = makeWorld();
});
afterEach(() => {
  for (const one of worlds.splice(0)) one.close();
  vi.restoreAllMocks();
});

/** nc (a folder with two files) and nc.conf (a file) today, and in the state with other content. */
function standard(world: World = w): { nc: string; conf: string } {
  const nc = path.join(world.appdata, 'nc');
  const conf = path.join(world.appdata, 'nc.conf');
  fs.mkdirSync(nc);
  fs.writeFileSync(path.join(nc, 'a.txt'), 'alt a');
  fs.writeFileSync(path.join(nc, 'b.txt'), 'alt b');
  fs.writeFileSync(conf, 'alt conf');
  world.state.set(nc, { type: 'dir', files: { 'a.txt': 'neu a', 'b.txt': 'neu b' } });
  world.state.set(conf, { type: 'file', content: 'neu conf' });
  return { nc, conf };
}

function placesFor(world: World, paths: { path: string; type: 'dir' | 'file' }[], marked: string[] = []): Promise<WholePlace[]> {
  return placesOfWhole({ dataRoot: world.dataRoot, marked: () => marked, signal: new AbortController().signal }, paths);
}

async function run(
  world: World, over: Partial<WholeApplyDeps> = {}, opts: { noCopy?: boolean; template?: Buffer | null; mounted?: boolean; signal?: AbortSignal } = {},
): Promise<WholeOutcome> {
  const places = await placesFor(world, [...world.state.entries()].map(([p, c]) => ({ path: p, type: c.type })));
  return applyWhole(world.deps(over), {
    runId: 'r1', itemId: world.itemId, name: 'nextcloud', stateId: STATE_ID, places, noCopy: opts.noCopy ?? false,
    template: opts.template ?? null, templatesMounted: opts.mounted ?? false,
  }, opts.signal ?? new AbortController().signal);
}

/** Every file below `dir` with its content, relative ('nc/a.txt': 'alt a'); a folder as '<name>/'. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string, rel: string): void => {
    for (const name of fs.readdirSync(at).sort()) {
      const full = path.join(at, name);
      const key = rel === '' ? name : `${rel}/${name}`;
      const stats = fs.lstatSync(full);
      if (stats.isSymbolicLink()) out[key] = '<link>';
      else if (stats.isDirectory()) {
        out[`${key}/`] = '';
        walk(full, key);
      } else out[key] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir, '');
  return out;
}

const BEFORE = { 'nc/': '', 'nc/a.txt': 'alt a', 'nc/b.txt': 'alt b', 'nc.conf': 'alt conf' };

function codes(world: World = w): string[] {
  return world.steps.map((step) => step.code);
}

describe('placesOfWhole', () => {
  it('names what lies at each place today, with the free space of its parent', async () => {
    const { nc, conf } = standard();
    const missing = path.join(w.appdata, 'neu');
    const statfs = vi.fn(async () => ({ bavail: 1000, bsize: 4096 }));
    const places = await placesOfWhole(
      { dataRoot: w.dataRoot, marked: () => [], signal: new AbortController().signal, statfs },
      [{ path: nc, type: 'dir' }, { path: conf, type: 'file' }, { path: missing, type: 'dir' }],
    );
    expect(places).toEqual([
      { path: nc, type: 'dir', now: 'dir', freeBytes: 4_096_000 },
      { path: conf, type: 'file', now: 'file', freeBytes: 4_096_000 },
      { path: missing, type: 'dir', now: 'missing', freeBytes: 4_096_000 },
    ]);
    expect(statfs).toHaveBeenCalledWith(w.appdata);
  });

  it('gives no free space when it cannot be had', async () => {
    const { nc } = standard();
    const places = await placesOfWhole(
      { dataRoot: w.dataRoot, marked: () => [], signal: new AbortController().signal, statfs: async () => { throw Object.assign(new Error('x'), { code: 'ENOSYS' }); } },
      [{ path: nc, type: 'dir' }],
    );
    expect(places[0]!.freeBytes).toBeNull();
  });

  it('places: a link at the place refuses before anything', async () => {
    const { conf } = standard();
    const elsewhere = path.join(w.dataRoot, 'disk2', 'nextcloud');
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'x.txt'), 'x');
    const linked = path.join(w.appdata, 'linked');
    linkDir(elsewhere, linked);
    const before = tree(w.dataRoot);
    await expect(placesFor(w, [{ path: conf, type: 'file' }, { path: linked, type: 'dir' }]))
      .rejects.toEqual(new WholeRefused({ reason: 'place', path: linked }));
    try {
      await placesFor(w, [{ path: conf, type: 'file' }, { path: linked, type: 'dir' }]);
    } catch (err) {
      expect((err as WholeRefused).refusal).toEqual({ reason: 'place', path: linked });
      expect((err as Error).message).not.toContain(linked);
    }
    // A link into nothing as well.
    const dangling = path.join(w.appdata, 'ins-leere');
    linkDir(path.join(w.tmp, 'gibt-es-nicht'), dangling);
    await expect(placesFor(w, [{ path: dangling, type: 'dir' }])).rejects.toBeInstanceOf(WholeRefused);
    expect(tree(w.dataRoot)).toEqual({ ...before, 'user/appdata/ins-leere': '<link>' });
  });

  it('a link on the way refuses', async () => {
    standard();
    const way = path.join(w.dataRoot, 'user', 'umweg');
    linkDir(w.appdata, way);
    const viaLink = path.join(way, 'nc');
    await expect(placesFor(w, [{ path: viaLink, type: 'dir' }])).rejects.toEqual(new WholeRefused({ reason: 'place', path: viaLink }));
    // Also for a place that is missing below the link.
    await expect(placesFor(w, [{ path: path.join(way, 'neu'), type: 'dir' }])).rejects.toBeInstanceOf(WholeRefused);
  });

  it('outside dataRoot refuses', async () => {
    const outside = path.join(w.tmp, 'draussen', 'nc');
    fs.mkdirSync(outside, { recursive: true });
    for (const bad of [outside, w.dataRoot, path.join(w.dataRoot, 'user'), 'relativ/nc', path.join(w.appdata, 'fehlt', 'nc')]) {
      await expect(placesFor(w, [{ path: bad, type: 'dir' }])).rejects.toBeInstanceOf(WholeRefused);
    }
  });

  it('a marked place refuses: marked, inside a marked one, holding one, with the marker file', async () => {
    const { nc } = standard();
    await expect(placesFor(w, [{ path: nc, type: 'dir' }], [nc])).rejects.toBeInstanceOf(WholeRefused);
    await expect(placesFor(w, [{ path: path.join(nc, 'a.txt'), type: 'file' }], [nc])).rejects.toBeInstanceOf(WholeRefused);
    await expect(placesFor(w, [{ path: nc, type: 'dir' }], [path.join(nc, 'ziel')])).rejects.toBeInstanceOf(WholeRefused);
    // The same place on another way to the share (Unraid: /mnt/disk1/appdata/nc is /mnt/user/appdata/nc).
    await expect(placesFor(w, [{ path: nc, type: 'dir' }], [path.join(w.dataRoot, 'disk1', 'appdata', 'nc')])).rejects.toBeInstanceOf(WholeRefused);
    fs.writeFileSync(path.join(nc, SKIP_MARKER), '');
    await expect(placesFor(w, [{ path: nc, type: 'dir' }])).rejects.toEqual(new WholeRefused({ reason: 'place', path: nc }));
    fs.rmSync(path.join(nc, SKIP_MARKER));
    fs.writeFileSync(path.join(w.appdata, SKIP_MARKER), '');
    await expect(placesFor(w, [{ path: nc, type: 'dir' }])).rejects.toBeInstanceOf(WholeRefused);
  });

  it('refuses a path inside another path of the state, and the same path twice', async () => {
    const { nc } = standard();
    await expect(placesFor(w, [{ path: nc, type: 'dir' }, { path: path.join(nc, 'a.txt'), type: 'file' }]))
      .rejects.toEqual(new WholeRefused({ reason: 'place', path: path.join(nc, 'a.txt') }));
    await expect(placesFor(w, [{ path: nc, type: 'dir' }, { path: nc, type: 'dir' }])).rejects.toBeInstanceOf(WholeRefused);
  });

  it('C1: a whole share or device (fewer than three parts below the data root) is refused', async () => {
    standard();
    const media = path.join(w.dataRoot, 'user', 'Medien');
    const usb = path.join(w.dataRoot, 'disks', 'usb');
    fs.mkdirSync(media);
    fs.mkdirSync(usb, { recursive: true });
    for (const top of [w.appdata, media, usb]) {
      await expect(placesFor(w, [{ path: top, type: 'dir' }])).rejects.toEqual(new WholeRefused({ reason: 'place', path: top }));
    }
    // Three parts are a place.
    expect((await placesFor(w, [{ path: path.join(usb, 'nc'), type: 'dir' }]))[0]!.now).toBe('missing');
  });

  it('M4: a target on another way inside the parent does not refuse the place; one inside the place still does', async () => {
    const cacheNc = path.join(w.dataRoot, 'cache', 'appdata', 'nc');
    fs.mkdirSync(cacheNc, { recursive: true });
    const target = path.join(w.appdata, 'backup');
    fs.mkdirSync(target);
    expect((await placesFor(w, [{ path: cacheNc, type: 'dir' }], [target]))[0]!.now).toBe('dir');
    await expect(placesFor(w, [{ path: cacheNc, type: 'dir' }], [path.join(w.appdata, 'nc', 'ziel')])).rejects.toBeInstanceOf(WholeRefused);
    // The parent inside a marked place, on any way: refused.
    await expect(placesFor(w, [{ path: cacheNc, type: 'dir' }], [path.join(w.dataRoot, 'user', 'appdata')])).rejects.toBeInstanceOf(WholeRefused);
  });

  it('spaceOf: enough from size × 1.1, unknown without size or space', () => {
    expect(spaceOf(1000, 1100)).toBe('enough');
    expect(spaceOf(1000, 1099)).toBe('short');
    expect(spaceOf(null, 1100)).toBe('unknown');
    expect(spaceOf(1000, null)).toBe('unknown');
    expect(spaceOf(0, 0)).toBe('enough');
  });
});

describe('asideNameFor', () => {
  it('an aside name that exists gets " 2"', async () => {
    const taken = new Set([`/a/nc.alt-${STAMP}`]);
    expect(await asideNameFor('/a/nc', AT, async (p) => taken.has(p))).toBe(`/a/nc.alt-${STAMP} 2`);
    expect(await asideNameFor('/a/nc', AT, async () => false)).toBe(`/a/nc.alt-${STAMP}`);
    await expect(asideNameFor('/a/nc', AT, async () => true)).rejects.toBeInstanceOf(AsideNamesTaken);
  });
});

describe.each(DISKS)('applyWhole on the disk %s', (_label, disk) => {
  it('sets both paths aside and restores the state in their places', async () => {
    const { nc, conf } = standard();
    const outcome = await run(w, { disk });
    const ncAside = `${nc}.alt-${STAMP}`;
    const confAside = `${conf}.alt-${STAMP}`;
    expect(outcome.kind).toBe('done');
    expect(tree(w.appdata)).toEqual({
      'nc/': '', 'nc/a.txt': 'neu a', 'nc/b.txt': 'neu b', 'nc.conf': 'neu conf',
      [`nc.alt-${STAMP}/`]: '', [`nc.alt-${STAMP}/a.txt`]: 'alt a', [`nc.alt-${STAMP}/b.txt`]: 'alt b',
      [`nc.conf.alt-${STAMP}`]: 'alt conf',
    });
    const rows = w.containers.setAsideOf(w.itemId);
    expect(rows.map((row) => [row.path, row.originalPath])).toEqual([[ncAside, nc], [confAside, conf]]);
    expect(outcome).toEqual({ kind: 'done', aside: rows.map((row) => ({ id: row.id, path: row.path })) });
    expect(w.restores).toEqual([
      [treePathOf(w.appdata), ['/nc'], w.appdata, 'never'],
      [treePathOf(w.appdata), ['/nc.conf'], w.appdata, 'never'],
    ]);
    expect(codes()).toEqual(['whole_restore_set_aside', 'whole_restore_set_aside', 'whole_restore_done']);
    expect(w.steps[0]!.data).toEqual({ path: nc, aside: ncAside });
    expect(readJournal(w.settings)).toBeNull();
    expect(w.settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
  });

  it('a file where the state has a folder is set aside', async () => {
    const nc = path.join(w.appdata, 'nc');
    fs.writeFileSync(nc, 'eine Datei des Besitzers');
    w.state.set(nc, { type: 'dir', files: { 'a.txt': 'neu a' } });
    const places = await placesFor(w, [{ path: nc, type: 'dir' }]);
    expect(places[0]).toMatchObject({ type: 'dir', now: 'file' });
    expect((await run(w, { disk })).kind).toBe('done');
    expect(tree(w.appdata)).toEqual({ 'nc/': '', 'nc/a.txt': 'neu a', [`nc.alt-${STAMP}`]: 'eine Datei des Besitzers' });
  });

  it('a path missing today is restored without an aside', async () => {
    const nc = path.join(w.appdata, 'nc');
    w.state.set(nc, { type: 'dir', files: { 'a.txt': 'neu a' } });
    const outcome = await run(w, { disk });
    expect(outcome).toEqual({ kind: 'done', aside: [] });
    expect(tree(w.appdata)).toEqual({ 'nc/': '', 'nc/a.txt': 'neu a' });
  });

  it('an aside name that exists gets " 2"', async () => {
    const { nc } = standard();
    fs.mkdirSync(`${nc}.alt-${STAMP}`);
    fs.writeFileSync(path.join(`${nc}.alt-${STAMP}`, 'eigen.txt'), 'gehört dem Besitzer');
    expect((await run(w, { disk })).kind).toBe('done');
    expect(fs.readFileSync(path.join(`${nc}.alt-${STAMP}`, 'eigen.txt'), 'utf8')).toBe('gehört dem Besitzer');
    expect(fs.readdirSync(`${nc}.alt-${STAMP}`)).toEqual(['eigen.txt']);
    expect(tree(`${nc}.alt-${STAMP} 2`)).toEqual({ 'a.txt': 'alt a', 'b.txt': 'alt b' });
  });

  it('a name made between check and rename is not replaced', async () => {
    const { nc, conf } = standard();
    const shown = await asideNameFor(conf, AT, async (p) => fs.existsSync(p));
    expect(shown).toBe(`${conf}.alt-${STAMP}`);
    // The owner's file appears under that name right before the app first touches it (to take it or to look at it).
    let made = false;
    const before = (p: string): void => {
      if (p === shown && !made) {
        made = true;
        fs.writeFileSync(shown, 'eben angelegt');
      }
    };
    const watching: WholeDisk = {
      ...disk,
      lstat: async (p) => { before(p); return disk.lstat(p); },
      createFile: async (p) => { before(p); return disk.createFile(p); },
      mkdir: async (p) => { before(p); return disk.mkdir(p); },
    };
    expect((await run(w, { disk: watching })).kind).toBe('done');
    expect(made).toBe(true);
    expect(fs.readFileSync(shown, 'utf8')).toBe('eben angelegt');
    expect(fs.readFileSync(`${shown} 2`, 'utf8')).toBe('alt conf');
    expect(tree(`${nc}.alt-${STAMP}`)).toEqual({ 'a.txt': 'alt a', 'b.txt': 'alt b' });
  });

  it('after " 99" the rename fails and everything is renamed back', async () => {
    const { conf } = standard();
    const base = `${conf}.alt-${STAMP}`;
    fs.writeFileSync(base, 'eigen');
    for (let n = 2; n <= 99; n++) fs.writeFileSync(`${base} ${n}`, 'eigen');
    const outcome = await run(w, { disk });
    expect(outcome).toEqual({ kind: 'undone' });
    const after = tree(w.appdata);
    for (const [key, value] of Object.entries(BEFORE)) expect(after[key]).toBe(value);
    expect(Object.keys(after).filter((key) => key.startsWith('nc.alt-'))).toEqual([]);
    expect(Object.keys(after).filter((key) => key.startsWith('nc.conf.alt-'))).toHaveLength(99);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
    expect(codes()).toEqual(['whole_restore_set_aside', 'whole_restore_failed', 'whole_restore_undone']);
    expect(w.steps[1]!.data).toEqual({ path: conf, phase: 'rename' });
    expect(w.restores).toEqual([]);
    expect(readJournal(w.settings)).toBeNull();
  });

  it('rename of the second path fails: the first is renamed back, rows removed, outcome undone', async () => {
    const { nc, conf } = standard();
    const failing: WholeDisk = {
      ...disk,
      rename: async (from, to) => {
        if (from === conf) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return disk.rename(from, to);
      },
    };
    expect(await run(w, { disk: failing })).toEqual({ kind: 'undone' });
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
    expect(w.steps).toEqual([
      { level: 'info', code: 'whole_restore_set_aside', data: { path: nc, aside: `${nc}.alt-${STAMP}` } },
      { level: 'error', code: 'whole_restore_failed', data: { path: conf, phase: 'rename' } },
      { level: 'info', code: 'whole_restore_undone', data: { path: nc } },
    ]);
    expect(w.lines.join('\n')).toContain('EBUSY');
    expect(w.restores).toEqual([]);
  });

  it('restore of the second path fails: both new places become .unvollstaendig, both asides go back', async () => {
    const { nc, conf } = standard();
    w.state.set(nc, { type: 'dir', files: { 'a.txt': 'neu a', 'b.txt': 'neu b' } });
    // The state's order: conf first, then nc, so the folder is the one half written.
    w.state.delete(conf);
    w.state.set(conf, { type: 'file', content: 'neu conf' });
    w.state.delete(nc);
    w.state.set(nc, { type: 'dir', files: { 'a.txt': 'neu a', 'b.txt': 'neu b' } });
    w.beforeRestore = (place) => (place === nc ? 'partial' : undefined);
    expect(await run(w, { disk })).toEqual({ kind: 'undone' });
    expect(tree(w.appdata)).toEqual({
      ...BEFORE,
      [`nc.unvollstaendig-${STAMP}/`]: '', [`nc.unvollstaendig-${STAMP}/a.txt`]: 'neu a',
      [`nc.conf.unvollstaendig-${STAMP}`]: 'neu conf',
    });
    expect(w.containers.setAsideOf(w.itemId).map((row) => row.path).sort()).toEqual(
      [`${conf}.unvollstaendig-${STAMP}`, `${nc}.unvollstaendig-${STAMP}`].sort(),
    );
    expect(codes()).toEqual([
      'whole_restore_set_aside', 'whole_restore_set_aside', 'whole_restore_failed',
      'whole_restore_partial_aside', 'whole_restore_undone', 'whole_restore_partial_aside', 'whole_restore_undone',
    ]);
    expect(w.steps[2]!.data).toEqual({ path: nc, phase: 'restore' });
    expect(readJournal(w.settings)).toBeNull();
  });

  it('cancel during restore: undone', async () => {
    standard();
    const cancel = new AbortController();
    w.beforeRestore = () => cancel.abort(new Error('abgebrochen'));
    expect(await run(w, { disk }, { signal: cancel.signal })).toEqual({ kind: 'undone' });
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(codes()).not.toContain('whole_restore_failed');
    expect(codes().filter((code) => code === 'whole_restore_undone')).toHaveLength(2);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
  });

  it('cancel before the restore: nothing renamed', async () => {
    standard();
    const cancel = new AbortController();
    cancel.abort();
    expect(await run(w, { disk }, { signal: cancel.signal })).toEqual({ kind: 'undone' });
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(w.steps).toEqual([]);
  });

  it('the place changed since the check: nothing touched, undone', async () => {
    const { nc } = standard();
    const places = await placesFor(w, [{ path: nc, type: 'dir' }]);
    fs.rmSync(nc, { recursive: true });
    fs.writeFileSync(nc, 'jetzt eine Datei');
    const outcome = await applyWhole(w.deps({ disk }), {
      runId: 'r1', itemId: w.itemId, name: 'nextcloud', stateId: STATE_ID, places, noCopy: false, template: null, templatesMounted: false,
    }, new AbortController().signal);
    expect(outcome).toEqual({ kind: 'undone' });
    expect(fs.readFileSync(nc, 'utf8')).toBe('jetzt eine Datei');
    expect(codes()).toEqual(['whole_restore_failed']);
  });

  it('a link swapped in at the place after the check: refused before the rename', async () => {
    const { nc } = standard();
    const places = await placesFor(w, [{ path: nc, type: 'dir' }]);
    const elsewhere = path.join(w.dataRoot, 'disk2', 'nc');
    fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
    fs.renameSync(nc, elsewhere);
    linkDir(elsewhere, nc);
    const outcome = await applyWhole(w.deps({ disk }), {
      runId: 'r1', itemId: w.itemId, name: 'nextcloud', stateId: STATE_ID, places, noCopy: false, template: null, templatesMounted: false,
    }, new AbortController().signal);
    expect(outcome).toEqual({ kind: 'undone' });
    expect(fs.lstatSync(nc).isSymbolicLink()).toBe(true);
    expect(tree(elsewhere)).toEqual({ 'a.txt': 'alt a', 'b.txt': 'alt b' });
  });

  it('noCopy: asides deleted after all renames; restore fails → outcome lost, no rename back', async () => {
    const { nc, conf } = standard();
    const ops: string[] = [];
    const watching: WholeDisk = {
      ...disk,
      rename: async (from, to) => { ops.push(`rename ${path.basename(from)}`); return disk.rename(from, to); },
      rm: async (p) => { ops.push(`rm ${path.basename(p)}`); return disk.rm(p); },
    };
    w.beforeRestore = (place) => {
      ops.push(`restore ${path.basename(place)}`);
      if (place === conf) throw new Error('restic failed');
    };
    expect(await run(w, { disk: watching }, { noCopy: true })).toEqual({ kind: 'lost' });
    expect(ops).toEqual([
      'rename nc', 'rename nc.conf', `rm nc.alt-${STAMP}`, `rm nc.conf.alt-${STAMP}`, 'restore nc', 'restore nc.conf',
      // the way back: what was restored goes aside; there is nothing to rename back
      'rename nc',
    ]);
    expect(tree(w.appdata)).toEqual({
      [`nc.unvollstaendig-${STAMP}/`]: '', [`nc.unvollstaendig-${STAMP}/a.txt`]: 'neu a', [`nc.unvollstaendig-${STAMP}/b.txt`]: 'neu b',
    });
    expect(codes()).toEqual([
      'whole_restore_set_aside', 'whole_restore_set_aside', 'whole_restore_deleted', 'whole_restore_deleted',
      'whole_restore_failed', 'whole_restore_partial_aside',
    ]);
    expect(w.steps.find((s) => s.code === 'whole_restore_deleted')).toEqual({ level: 'warning', code: 'whole_restore_deleted', data: { path: nc } });
    expect(w.containers.setAsideOf(w.itemId).map((row) => row.path)).toEqual([`${nc}.unvollstaendig-${STAMP}`]);
    // M6: the journal stays open, marked lost, for the caller to close.
    expect(readJournal(w.settings)).toMatchObject({ lost: true, itemId: w.itemId });
  });

  it('noCopy: done, nothing set aside left', async () => {
    standard();
    expect(await run(w, { disk }, { noCopy: true })).toEqual({ kind: 'done', aside: [] });
    expect(tree(w.appdata)).toEqual({ 'nc/': '', 'nc/a.txt': 'neu a', 'nc/b.txt': 'neu b', 'nc.conf': 'neu conf' });
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
  });

  it('noCopy: the first delete is refused (a link swapped in): nothing deleted, everything back', async () => {
    const { nc } = standard();
    const outside = path.join(w.tmp, 'draussen');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'wichtig.txt'), 'bleibt');
    const swapping: WholeDisk = {
      ...disk,
      rm: async () => { throw new Error('never reached'); },
      rename: async (from, to) => {
        await disk.rename(from, to);
        // After the second rename, the aside of nc is swapped for a link to a folder outside.
        if (from.endsWith('nc.conf')) {
          fs.renameSync(`${nc}.alt-${STAMP}`, path.join(w.tmp, 'versteckt'));
          linkDir(outside, `${nc}.alt-${STAMP}`);
        }
      },
    };
    const outcome = await run(w, { disk: swapping }, { noCopy: true });
    expect(outcome).toEqual({ kind: 'lost' });
    expect(fs.readFileSync(path.join(outside, 'wichtig.txt'), 'utf8')).toBe('bleibt');
    expect(codes()).toContain('whole_restore_failed');
    expect(w.steps.find((s) => s.code === 'whole_restore_failed')!.data).toEqual({ path: nc, phase: 'delete' });
    // nc.conf is back; the link was never followed, nor renamed back onto nc.
    expect(fs.readFileSync(path.join(w.appdata, 'nc.conf'), 'utf8')).toBe('alt conf');
    expect(fs.existsSync(nc)).toBe(false);
  });

  it('rm follows no link: a link inside the aside to a folder outside leaves that folder whole', async () => {
    const { nc } = standard();
    const outside = path.join(w.tmp, 'draussen');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'wichtig.txt'), 'bleibt');
    linkDir(outside, path.join(nc, 'verweis'));
    expect((await run(w, { disk }, { noCopy: true })).kind).toBe('done');
    expect(fs.existsSync(`${nc}.alt-${STAMP}`)).toBe(false);
    expect(tree(outside)).toEqual({ 'wichtig.txt': 'bleibt' });
  });

  it('C1: a whole share as a place: nothing is touched in the run', async () => {
    standard();
    const before = tree(w.dataRoot);
    const places: WholePlace[] = [{ path: w.appdata, type: 'dir', now: 'dir', freeBytes: null }];
    const outcome = await applyWhole(w.deps({ disk }), {
      runId: 'r1', itemId: w.itemId, name: 'nextcloud', stateId: STATE_ID, places, noCopy: true, template: null, templatesMounted: false,
    }, new AbortController().signal);
    expect(outcome).toEqual({ kind: 'undone' });
    expect(tree(w.dataRoot)).toEqual(before);
    expect(w.restores).toEqual([]);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
  });

  it('C1: a place that holds a folder with the marker deeper inside: noCopy deletes nothing and everything is put back', async () => {
    const { nc } = standard();
    fs.mkdirSync(path.join(nc, 'tief', 'ziel'), { recursive: true });
    fs.writeFileSync(path.join(nc, 'tief', 'ziel', SKIP_MARKER), '');
    fs.writeFileSync(path.join(nc, 'tief', 'ziel', 'daten'), 'eines Ziels');
    const before = tree(w.appdata);
    const rm = vi.fn(disk.rm);
    expect(await run(w, { disk: { ...disk, rm } }, { noCopy: true })).toEqual({ kind: 'undone' });
    expect(rm).not.toHaveBeenCalled();
    expect(tree(w.appdata)).toEqual(before);
    expect(w.steps.find((s) => s.code === 'whole_restore_failed')).toEqual({ level: 'error', code: 'whole_restore_failed', data: { path: nc, phase: 'delete' } });
    expect(w.restores).toEqual([]);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
    expect(readJournal(w.settings)).toBeNull();
  });

  it('C1: two paths, the marker deeper inside the SECOND aside: noCopy deletes nothing at all, both back, undone', async () => {
    const { nc, conf } = standard();
    // The state's order: conf first (a file, would be deleted first), then nc (holds the marker deeper inside).
    w.state.delete(nc);
    w.state.set(nc, { type: 'dir', files: { 'a.txt': 'neu a' } });
    fs.mkdirSync(path.join(nc, 'tief', 'ziel'), { recursive: true });
    fs.writeFileSync(path.join(nc, 'tief', 'ziel', SKIP_MARKER), '');
    const before = tree(w.appdata);
    const rm = vi.fn(disk.rm);
    expect(await run(w, { disk: { ...disk, rm } }, { noCopy: true })).toEqual({ kind: 'undone' });
    expect(rm).not.toHaveBeenCalled();
    expect(tree(w.appdata)).toEqual(before);
    expect(fs.readFileSync(conf, 'utf8')).toBe('alt conf');
    expect(w.steps.find((s) => s.code === 'whole_restore_failed')).toEqual({ level: 'error', code: 'whole_restore_failed', data: { path: nc, phase: 'delete' } });
    expect(w.steps.some((s) => s.code === 'whole_restore_deleted')).toBe(false);
    expect(w.restores).toEqual([]);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
    expect(readJournal(w.settings)).toBeNull();
  });

  it('C1: the walk for the marker does not finish in time: nothing deleted, everything back', async () => {
    const { nc } = standard();
    // The walk reads the entries of each folder through readDirents (fs/dirents.ts).
    const real = dirents.readDirents;
    vi.spyOn(dirents, 'readDirents').mockImplementation(async (dir) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return real(dir);
    });
    const rm = vi.fn(disk.rm);
    const limits = { ...LIMITS, docker: { ...DOCKER_LIMITS, wholeSizeMs: 20 } };
    expect(await run(w, { disk: { ...disk, rm }, limits }, { noCopy: true })).toEqual({ kind: 'undone' });
    expect(rm).not.toHaveBeenCalled();
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(w.steps.find((s) => s.code === 'whole_restore_failed')!.data).toEqual({ path: nc, phase: 'delete' });
  });

  it('C1 (probe 1): the app\'s data folder with its marker and app.db inside a place is never deleted', async () => {
    // As the review found it: the whole share appdata as a place, `marked` only with /config (the path in the app's container).
    const appDir = path.join(w.appdata, 'unraid-backup');
    fs.mkdirSync(appDir);
    fs.writeFileSync(path.join(appDir, SKIP_MARKER), '');
    fs.writeFileSync(path.join(appDir, 'app.db'), 'die Datenbank');
    fs.mkdirSync(path.join(w.appdata, 'mariadb'));
    fs.writeFileSync(path.join(w.appdata, 'mariadb', 'ibdata1'), 'daten');
    const marked = (): string[] => ['/config'];
    await expect(placesOfWhole({ dataRoot: w.dataRoot, marked, signal: new AbortController().signal }, [{ path: w.appdata, type: 'dir' }]))
      .rejects.toBeInstanceOf(WholeRefused);
    const share: WholePlace[] = [{ path: w.appdata, type: 'dir', now: 'dir', freeBytes: null }];
    w.beforeRestore = () => { throw new Error('restic failed'); };
    expect(await applyWhole(w.deps({ disk, marked }), {
      runId: 'r1', itemId: w.itemId, name: 'tools', stateId: STATE_ID, places: share, noCopy: true, template: null, templatesMounted: false,
    }, new AbortController().signal)).toEqual({ kind: 'undone' });
    expect(fs.readFileSync(path.join(appDir, 'app.db'), 'utf8')).toBe('die Datenbank');

    // One level down (a container with /mnt/user/appdata/tools that holds the app's folder): the check lets it through,
    // the delete never happens.
    const tools = path.join(w.appdata, 'tools');
    fs.mkdirSync(tools);
    fs.renameSync(appDir, path.join(tools, 'unraid-backup'));
    w.state.set(tools, { type: 'dir', files: { 'neu.txt': 'neu' } });
    const places = await placesOfWhole({ dataRoot: w.dataRoot, marked, signal: new AbortController().signal }, [{ path: tools, type: 'dir' }]);
    expect(places[0]!.now).toBe('dir');
    const rm = vi.fn(disk.rm);
    expect(await applyWhole(w.deps({ disk: { ...disk, rm }, marked }), {
      runId: 'r2', itemId: w.itemId, name: 'tools', stateId: STATE_ID, places, noCopy: true, template: null, templatesMounted: false,
    }, new AbortController().signal)).toEqual({ kind: 'undone' });
    expect(rm).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(tools, 'unraid-backup', 'app.db'), 'utf8')).toBe('die Datenbank');
    expect(fs.readFileSync(path.join(w.appdata, 'mariadb', 'ibdata1'), 'utf8')).toBe('daten');
  });

  it('I1: a rename that moves the data and then throws: the data is renamed back, its row goes only then, undone', async () => {
    const { nc, conf } = standard();
    const confAside = `${conf}.alt-${STAMP}`;
    let rowWhenBack: boolean | null = null;
    const lying: WholeDisk = {
      ...disk,
      rename: async (from, to) => {
        if (from === confAside) rowWhenBack = w.containers.setAsideOf(w.itemId).some((row) => row.path === confAside);
        await disk.rename(from, to);
        if (from === conf) throw Object.assign(new Error('reply lost'), { code: 'EIO' });
      },
    };
    expect(await run(w, { disk: lying })).toEqual({ kind: 'undone' });
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(rowWhenBack).toBe(true);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
    expect(w.steps.filter((s) => s.code === 'whole_restore_undone').map((s) => s.data.path)).toEqual([conf, nc]);
    expect(readJournal(w.settings)).toBeNull();
  });

  it('M1: the journal cannot say „deleted": nothing deleted, everything back, undone', async () => {
    standard();
    class NoDeleted extends SettingsStore {
      override set(key: string, value: string): void {
        if (value.includes('"phase":"deleted"')) throw new Error('database is locked');
        super.set(key, value);
      }
    }
    const rm = vi.fn(disk.rm);
    expect(await run(w, { disk: { ...disk, rm }, settings: new NoDeleted(w.db) }, { noCopy: true })).toEqual({ kind: 'undone' });
    expect(rm).not.toHaveBeenCalled();
    expect(tree(w.appdata)).toEqual(BEFORE);
  });

  it('M3: a cancel between two deletes: the second is not deleted and goes back; lost', async () => {
    const { conf } = standard();
    const cancel = new AbortController();
    const rm = vi.fn(async (p: string) => {
      await disk.rm(p);
      cancel.abort(new Error('abgebrochen'));
    });
    expect(await run(w, { disk: { ...disk, rm } }, { noCopy: true, signal: cancel.signal })).toEqual({ kind: 'lost' });
    expect(rm).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(conf, 'utf8')).toBe('alt conf');
    expect(codes()).not.toContain('whole_restore_failed');
  });

  it('M5: a template folder that does not answer in time: template_write_failed, the run is done', async () => {
    standard();
    const real = REAL_FSP.readdir as (...args: unknown[]) => Promise<unknown>;
    (vi.spyOn(fsp, 'readdir') as unknown as { mockImplementation(f: (...args: unknown[]) => Promise<unknown>): void })
      .mockImplementation(async (...args) => {
        if (args[0] === w.templatesDir) await new Promise((resolve) => setTimeout(resolve, 300));
        return real(...args);
      });
    const outcome = await run(w, { disk, limits: { ...LIMITS, fileAccessMs: 100 } }, { template: Buffer.from('<Container/>'), mounted: true });
    expect(outcome.kind).toBe('done');
    expect(codes()).toContain('template_write_failed');
  });
});

// Etappe 8 (Design 3.6, review r2 I1): appdata as an exclusive share of Unraid, mnt/user/appdata → mnt/cache/appdata.
// restic writes at the real path; set aside, journal, steps and the deleted aside keep the written path (the disk follows
// the link); the link itself stays a link. A whole restore whose parent is an ordinary folder keeps the written parent as
// restic's target („sets both paths aside and restores the state in their places" above).
describe.each(DISKS)('a whole restore at an exclusive share of Unraid on the disk %s', (_label, disk) => {
  const isInsideOf = (dir: string, p: string): boolean => {
    const rel = path.relative(dir, p);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  };

  /** Unraid's link mnt/user/appdata → mnt/cache/appdata; null with the reason when this machine makes no link. */
  function exclusiveAppdata(): { pool: string } | { refused: string } {
    const pool = path.join(w.dataRoot, 'cache', 'appdata');
    fs.mkdirSync(pool, { recursive: true });
    fs.rmdirSync(w.appdata);
    try {
      linkDir(pool, w.appdata);
    } catch (err) {
      return { refused: (err as NodeJS.ErrnoException).code ?? String(err) };
    }
    // The stand-in finds the state's content by the written path.
    w.seenAs = (place) => (isInsideOf(pool, place) ? path.join(w.appdata, path.relative(pool, place)) : place);
    return { pool };
  }

  it('the parent is the share link: set aside, restored by restic at the pool path, the aside deleted; the link stays a link', async (ctx) => {
    const made = exclusiveAppdata();
    if ('refused' in made) return ctx.skip(`dieser Rechner legt keinen Verweis an: ${made.refused}`);
    const { nc, conf } = standard();
    expect(await run(w, { disk }, { noCopy: true })).toEqual({ kind: 'done', aside: [] });
    expect(w.restores).toEqual([
      [treePathOf(w.appdata), ['/nc'], made.pool, 'never'],
      [treePathOf(w.appdata), ['/nc.conf'], made.pool, 'never'],
    ]);
    expect(fs.lstatSync(w.appdata).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(w.appdata)).toBe(fs.realpathSync(made.pool));
    expect(tree(made.pool)).toEqual({ 'nc/': '', 'nc/a.txt': 'neu a', 'nc/b.txt': 'neu b', 'nc.conf': 'neu conf' });
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
    // Every step names the written path.
    expect(w.steps.filter((step) => 'path' in step.data).map((step) => step.data.path)).toEqual(expect.arrayContaining([nc, conf]));
    expect(JSON.stringify(w.steps)).not.toContain(JSON.stringify(made.pool).slice(1, -1));
    expect(readJournal(w.settings)).toBeNull();
  });

  it('the parent lies below the share link: restic writes at the pool path of the parent', async (ctx) => {
    const made = exclusiveAppdata();
    if ('refused' in made) return ctx.skip(`dieser Rechner legt keinen Verweis an: ${made.refused}`);
    const parent = path.join(w.appdata, 'nextcloud');
    fs.mkdirSync(parent);
    const nc = path.join(parent, 'nc');
    fs.mkdirSync(nc);
    fs.writeFileSync(path.join(nc, 'a.txt'), 'alt a');
    w.state.set(nc, { type: 'dir', files: { 'a.txt': 'neu a' } });
    expect(await run(w, { disk }, { noCopy: true })).toEqual({ kind: 'done', aside: [] });
    expect(w.restores).toEqual([[treePathOf(parent), ['/nc'], path.join(made.pool, 'nextcloud'), 'never']]);
    expect(fs.lstatSync(w.appdata).isSymbolicLink()).toBe(true);
    expect(tree(made.pool)).toEqual({ 'nextcloud/': '', 'nextcloud/nc/': '', 'nextcloud/nc/a.txt': 'neu a' });
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
  });
});

describe('the journal', () => {
  it('the journal is written before each step', async () => {
    const { nc, conf } = standard();
    const seen: { op: string; journal: WholeJournal | null }[] = [];
    const note = (op: string): void => {
      seen.push({ op, journal: readJournal(w.settings) });
    };
    const disk: WholeDisk = {
      ...POSIX_LIKE,
      mkdir: async (p) => { note(`take ${path.basename(p)}`); return POSIX_LIKE.mkdir(p); },
      createFile: async (p) => { note(`take ${path.basename(p)}`); return POSIX_LIKE.createFile(p); },
      rename: async (a, b) => { note(`rename ${path.basename(a)}`); return POSIX_LIKE.rename(a, b); },
      rm: async (p) => { note(`rm ${path.basename(p)}`); return POSIX_LIKE.rm(p); },
      writeNew: async (f, d, l) => { note('template'); return POSIX_LIKE.writeNew(f, d, l); },
    };
    w.beforeRestore = (place) => note(`restore ${path.basename(place)}`);
    expect((await run(w, { disk }, { noCopy: true, template: Buffer.from('<Container/>'), mounted: true })).kind).toBe('done');
    const phases = (j: WholeJournal | null): string[] => j!.entries.map((e) => `${e.phase}${e.aside === null ? '' : ' aside'}`);
    expect(seen.map((s) => [s.op, phases(s.journal)])).toEqual([
      [`take nc.alt-${STAMP}`, ['planned', 'planned']],
      ['rename nc', ['planned aside', 'planned']],
      [`take nc.conf.alt-${STAMP}`, ['aside aside', 'planned']],
      ['rename nc.conf', ['aside aside', 'planned aside']],
      [`rm nc.alt-${STAMP}`, ['deleted aside', 'aside aside']],
      [`rm nc.conf.alt-${STAMP}`, ['deleted aside', 'deleted aside']],
      ['restore nc', ['restoring aside', 'deleted aside']],
      ['restore nc.conf', ['restored aside', 'restoring aside']],
      ['template', ['restored aside', 'restored aside']],
    ]);
    // The name in the journal is the one renamed to.
    expect(seen[1]!.journal!.entries[0]!.aside).toBe(`${nc}.alt-${STAMP}`);
    expect(seen[3]!.journal!.entries[1]!.aside).toBe(`${conf}.alt-${STAMP}`);
    expect(seen[0]!.journal).toMatchObject({ runId: 'r1', itemId: w.itemId, name: 'nextcloud', noCopy: true });
    expect(readJournal(w.settings)).toBeNull();
  });

  /**
   * M9: the app dies right after the k-th write: at the disk (rename, take a name, rmdir/unlink, delete, restic,
   * template), of the journal (set, delete) or of a `set_aside` row (add, remove). From there on every write, every
   * look at the disk (also lookAt's own, through fsp), the journal and the rows fail, as for a process that is gone.
   * Then the app starts again: undoInterruptedWhole with a sound disk and database.
   */
  async function dieAfter(
    k: number, noCopy: boolean, disk: WholeDisk, death: { dead: boolean },
  ): Promise<{ world: World; writes: number; deletedStored: boolean; undo: { undone: boolean; keepOff: string[] } }> {
    const world = makeWorld();
    standard(world);
    const places = await placesFor(world, [...world.state.entries()].map(([p, c]) => ({ path: p, type: c.type })));
    let writes = 0;
    let deletedStored = false;
    const gone = (): Error => new Error('dead');
    const counted = <T>(work: () => T): T => {
      if (death.dead) throw gone();
      const value = work();
      writes++;
      if (writes === k) {
        death.dead = true;
        throw gone();
      }
      return value;
    };
    const step = async <T>(work: () => Promise<T>): Promise<T> => {
      if (death.dead) throw gone();
      const value = await work();
      return counted(() => value);
    };
    const look = <T>(work: () => Promise<T>): Promise<T> => (death.dead ? Promise.reject(gone()) : work());
    const dying: WholeDisk = {
      exclusive: disk.exclusive,
      lstat: (p) => look(() => disk.lstat(p)),
      readdir: (p) => look(() => disk.readdir(p)),
      rename: (a, b) => step(() => disk.rename(a, b)),
      mkdir: (p) => step(() => disk.mkdir(p)),
      createFile: (p) => step(() => disk.createFile(p)),
      rmdir: (p) => step(() => disk.rmdir(p)),
      unlink: (p) => step(() => disk.unlink(p)),
      rm: (p) => step(() => disk.rm(p)),
      writeNew: (f, d, l) => step(() => disk.writeNew(f, d, l)),
    };
    class DyingSettings extends SettingsStore {
      override get(key: string): string | null {
        if (death.dead) throw gone();
        return super.get(key);
      }
      override set(key: string, value: string): void {
        counted(() => {
          super.set(key, value);
          if (value.includes('"phase":"deleted"')) deletedStored = true;
        });
      }
      override delete(key: string): void {
        counted(() => super.delete(key));
      }
    }
    const rows: WholeApplyDeps['containers'] = {
      addSetAside: (row) => counted(() => world.containers.addSetAside(row)),
      removeSetAside: (id) => counted(() => world.containers.removeSetAside(id)),
    };
    const restore = world.restic.restore;
    const restic: Pick<ResticClient, 'restore'> = {
      restore: (...args) => step(() => restore(...args)),
    };
    await applyWhole(world.deps({ disk: dying, restic, settings: new DyingSettings(world.db), containers: rows }), {
      runId: 'r1', itemId: world.itemId, name: 'nextcloud', stateId: STATE_ID, places, noCopy,
      template: Buffer.from('<Container/>'), templatesMounted: true,
    }, new AbortController().signal).catch(() => undefined);
    // The start of the app: everything works again.
    death.dead = false;
    world.steps.length = 0;
    const undo = await undoInterruptedWhole({ ...world.deps({ disk }), settings: world.settings });
    return { world, writes, deletedStored, undo };
  }

  /** While `dead`, every look of the module at the disk through fsp fails too (lookAt, the marker walk, findTemplate). */
  function deathOfLooks(): { dead: boolean } {
    const death = { dead: false };
    for (const name of ['lstat', 'stat', 'realpath', 'readdir', 'statfs', 'open'] as const) {
      const real = REAL_FSP[name] as (...args: unknown[]) => Promise<unknown>;
      (vi.spyOn(fsp, name) as unknown as { mockImplementation(f: (...args: unknown[]) => Promise<unknown>): void })
        .mockImplementation((...args) => (death.dead ? Promise.reject(new Error('dead')) : real(...args)));
    }
    return death;
  }

  /**
   * The rows: each points at something that exists. Only a name the app took and had not renamed onto yet may be
   * missing (Windows takes no name on the disk) or empty (M8).
   */
  function expectRowsTrue(world: World, k: number, exclusive: boolean): void {
    for (const row of world.containers.setAsideOf(world.itemId)) {
      if (!exclusive && !fs.existsSync(row.path)) continue;
      expect(fs.existsSync(row.path), `k=${k} ${row.path}`).toBe(true);
    }
  }

  for (const [label, disk] of DISKS) {
    it(`a crash after any write, then the start of the app: as before, or done (${label})`, async () => {
      const death = deathOfLooks();
      let k = 1;
      for (;;) {
        const { world, writes, undo } = await dieAfter(k, false, disk, death);
        expect(readJournal(world.settings), `k=${k}`).toBeNull();
        expect(undo.keepOff, `k=${k}`).toEqual([]);
        const after = tree(world.appdata);
        const finished = after['nc/a.txt'] === 'neu a' && after['nc.conf'] === 'neu conf';
        if (!finished) {
          for (const [key, value] of Object.entries(BEFORE)) expect(after[key], `k=${k} ${key}`).toBe(value);
        }
        // Whatever else lies there is told by a row, or is an empty name the app took and had not noted yet.
        const rows = new Set(world.containers.setAsideOf(world.itemId).map((row) => path.basename(row.path)));
        for (const name of fs.readdirSync(world.appdata)) {
          if (name === 'nc' || name === 'nc.conf' || rows.has(name)) continue;
          const full = path.join(world.appdata, name);
          const stats = fs.lstatSync(full);
          expect(stats.isDirectory() ? fs.readdirSync(full) : stats.size, `k=${k} ${name}`).toEqual(stats.isDirectory() ? [] : 0);
        }
        expectRowsTrue(world, k, disk.exclusive);
        if (writes < k) break;
        k++;
      }
      expect(k).toBeGreaterThan(15);
    }, 60_000);

    it(`a crash after any write without a copy: off exactly when a delete may have begun (${label})`, async () => {
      const death = deathOfLooks();
      let k = 1;
      let lostSeen = false;
      for (;;) {
        const { world, writes, deletedStored, undo } = await dieAfter(k, true, disk, death);
        const after = tree(world.appdata);
        const finished = after['nc/a.txt'] === 'neu a' && after['nc.conf'] === 'neu conf' && after['nc/b.txt'] === 'neu b';
        if (undo.keepOff.length > 0) {
          lostSeen = true;
          expect(deletedStored, `k=${k}`).toBe(true);
          expect(undo.keepOff, `k=${k}`).toEqual([world.itemId]);
          // M6: the journal stays for the caller, marked lost.
          expect(readJournal(world.settings), `k=${k}`).toMatchObject({ lost: true });
          // Nothing half restored at the old places: each is the old data or gone.
          expect(after['nc/'] === undefined || after['nc/b.txt'] === 'alt b', `k=${k}`).toBe(true);
          expect(after['nc.conf'] === undefined || after['nc.conf'] === 'alt conf', `k=${k}`).toBe(true);
        } else {
          expect(readJournal(world.settings), `k=${k}`).toBeNull();
          if (!finished) {
            expect(deletedStored, `k=${k}`).toBe(false);
            for (const [key, value] of Object.entries(BEFORE)) expect(after[key], `k=${k} ${key}`).toBe(value);
          }
        }
        expectRowsTrue(world, k, disk.exclusive);
        if (writes < k) break;
        k++;
      }
      expect(lostSeen).toBe(true);
    }, 60_000);
  }

  /** A store whose writes (set, delete) throw while `refusing()` says so; reads work. */
  function refusingStore(world: World, refusing: (value: string | null) => boolean): SettingsStore {
    return new (class extends SettingsStore {
      override set(key: string, value: string): void {
        if (refusing(value)) throw new Error('database or disk is full');
        super.set(key, value);
      }
      override delete(key: string): void {
        if (refusing(null)) throw new Error('database or disk is full');
        super.delete(key);
      }
    })(world.db);
  }

  it('I1: the journal cannot say „planned" before the rename back: nothing renamed back, lost; the next start puts it back', async () => {
    const { nc, conf } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    const confAside = `${conf}.alt-${STAMP}`;
    // The database fails from the first write of the way back on (SQLITE_FULL on the pool), the disk keeps working.
    let down = false;
    const settings = refusingStore(w, () => down);
    w.beforeRestore = (place) => {
      if (place === nc) {
        down = true;
        throw new Error('restic failed');
      }
    };
    expect(await run(w, { disk: POSIX_LIKE, settings })).toEqual({ kind: 'lost' });
    // Nothing went back: both asides lie there with their rows, the places are empty.
    expect(tree(ncAside)).toEqual({ 'a.txt': 'alt a', 'b.txt': 'alt b' });
    expect(fs.readFileSync(confAside, 'utf8')).toBe('alt conf');
    expect(fs.existsSync(nc)).toBe(false);
    expect(fs.existsSync(conf)).toBe(false);
    expect(w.containers.setAsideOf(w.itemId).map((row) => row.path).sort()).toEqual([confAside, ncAside].sort());
    expect(w.steps.filter((s) => s.code === 'whole_restore_undo_failed')).toEqual([
      { level: 'error', code: 'whole_restore_undo_failed', data: { path: conf, aside: confAside } },
      { level: 'error', code: 'whole_restore_undo_failed', data: { path: nc, aside: ncAside } },
    ]);
    expect(codes()).not.toContain('whole_restore_undone');
    // The journal on the disk still names both asides, as they are.
    expect(readJournal(w.settings)!.entries.map((e) => [e.phase, e.aside])).toEqual([['restoring', ncAside], ['aside', confAside]]);
    // The next start, with the database working again: everything back.
    w.steps.length = 0;
    expect(await undoInterruptedWhole(w.deps({ disk: POSIX_LIKE }))).toEqual({ undone: true, keepOff: [] });
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(codes()).toEqual(['whole_restore_undone', 'whole_restore_undone']);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
    expect(readJournal(w.settings)).toBeNull();
  });

  it('I1: only the write of „planned" fails, the mark lost is written: the aside stays with its row, the start touches nothing', async () => {
    const { nc } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    let wayBack = false;
    let refused = 0;
    const settings = refusingStore(w, (value) => {
      if (!wayBack || value === null || refused > 0) return false;
      refused++;
      return true;
    });
    w.beforeRestore = (place) => {
      if (place === path.join(w.appdata, 'nc.conf')) {
        wayBack = true;
        throw new Error('restic failed');
      }
    };
    expect(await run(w, { disk: POSIX_LIKE, settings })).toEqual({ kind: 'lost' });
    expect(refused).toBe(1);
    // nc.conf (last first) was not renamed back; nc was, after its own „planned" was written.
    expect(fs.readFileSync(`${path.join(w.appdata, 'nc.conf')}.alt-${STAMP}`, 'utf8')).toBe('alt conf');
    expect(tree(nc)).toEqual({ 'a.txt': 'alt a', 'b.txt': 'alt b' });
    expect(fs.existsSync(ncAside)).toBe(false);
    expect(w.steps.find((s) => s.code === 'whole_restore_undo_failed')!.data).not.toHaveProperty('gone');
    expect(readJournal(w.settings)).toMatchObject({ lost: true });
    const after = tree(w.appdata);
    w.steps.length = 0;
    expect(await undoInterruptedWhole(w.deps({ disk: POSIX_LIKE }))).toEqual({ undone: true, keepOff: [w.itemId] });
    expect(tree(w.appdata)).toEqual(after);
    expect(w.steps).toEqual([]);
  });

  /** The places of the state, set up three ways: both there today, the file missing, none there. */
  const SETUPS: [string, (world: World) => void][] = [
    ['both there', (world) => void standard(world)],
    ['the file missing today', (world) => {
      const { conf } = standard(world);
      fs.rmSync(conf);
    }],
    ['none there today', (world) => {
      const { nc, conf } = standard(world);
      fs.rmSync(nc, { recursive: true });
      fs.rmSync(conf);
    }],
  ];

  /**
   * I1 (b): the database fails from its k-th write on (set and delete of the journal), the disk and the rows keep
   * working: the run goes on to its end with a journal that may be stale. When it ends with the group started (done or
   * undone), the owner works: a file `live.txt` in each folder of the state (Docker makes a missing bind source anew).
   * Then the app starts again with a sound database: undoInterruptedWhole.
   */
  async function storeFailsFrom(
    k: number, noCopy: boolean, disk: WholeDisk, setup: (world: World) => void,
  ): Promise<{ world: World; writes: number; deletedStored: boolean; outcome: WholeOutcome; before: Record<string, string>; steps: Step[]; undo: { undone: boolean; keepOff: string[] } }> {
    const world = makeWorld();
    setup(world);
    const before = tree(world.appdata);
    const places = await placesFor(world, [...world.state.entries()].map(([p, c]) => ({ path: p, type: c.type })));
    let writes = 0;
    let deletedStored = false;
    const settings = refusingStore(world, (value) => {
      writes++;
      if (writes >= k) return true;
      if (value?.includes('"phase":"deleted"') === true) deletedStored = true;
      return false;
    });
    const outcome = await applyWhole(world.deps({ disk, settings }), {
      runId: 'r1', itemId: world.itemId, name: 'nextcloud', stateId: STATE_ID, places, noCopy,
      template: Buffer.from('<Container/>'), templatesMounted: true,
    }, new AbortController().signal);
    if (outcome.kind !== 'lost') {
      for (const [place, content] of world.state) {
        if (content.type !== 'dir') continue;
        fs.mkdirSync(place, { recursive: true });
        fs.writeFileSync(path.join(place, 'live.txt'), 'live');
      }
    }
    const steps = [...world.steps];
    world.steps.length = 0;
    const undo = await undoInterruptedWhole(world.deps({ disk }));
    return { world, writes, deletedStored, outcome, before, steps: [...steps, ...world.steps], undo };
  }

  /** Whether `after` holds the state at every place (the owner's live.txt left out). */
  function finishedIn(world: World, after: Record<string, string>): boolean {
    return [...world.state].every(([place, content]) => {
      const rel = path.relative(world.appdata, place).split(path.sep).join('/');
      return content.type === 'file' ? after[rel] === content.content : Object.entries(content.files).every(([name, text]) => after[`${rel}/${name}`] === text);
    });
  }

  for (const [label, disk] of DISKS) {
    for (const [setupLabel, setup] of SETUPS) {
      for (const noCopy of [false, true]) {
        it(`I1 (b): the database fails from any write on, the disk works (${label}, ${setupLabel}${noCopy ? ', without a copy' : ''})`, async () => {
          let k = 1;
          for (;;) {
            const { world, writes, deletedStored, outcome, before, steps, undo } = await storeFailsFrom(k, noCopy, disk, setup);
            const at = `k=${k} ${outcome.kind}`;
            const after = tree(world.appdata);
            // Never a step that calls old data that is there lost.
            expect(steps.filter((s) => s.code === 'whole_restore_undo_failed' && s.data.gone !== undefined), at).toEqual([]);
            // The owner's live data stays where he left it; nothing of it is laid aside.
            const liveAt = Object.keys(after).filter((key) => key.endsWith('/live.txt'));
            if (outcome.kind === 'lost') expect(liveAt, at).toEqual([]);
            else expect(liveAt.sort(), at).toEqual([...world.state].filter(([, c]) => c.type === 'dir').map(([p]) => `${path.basename(p)}/live.txt`).sort());
            for (const key of liveAt) delete after[key];
            for (const [place] of world.state) {
              const rel = `${path.basename(place)}/`;
              if (after[rel] === '' && before[rel] === undefined && !Object.keys(after).some((key) => key.startsWith(rel) && key !== rel)) delete after[rel];
            }
            if (undo.keepOff.length > 0) {
              expect(noCopy, at).toBe(true);
              expect(deletedStored, at).toBe(true);
              expect(readJournal(world.settings), at).toMatchObject({ lost: true });
            } else {
              expect(readJournal(world.settings), at).toBeNull();
              if (!finishedIn(world, after)) {
                expect(deletedStored, at).toBe(false);
                for (const [key, value] of Object.entries(before)) expect(after[key], `${at} ${key}`).toBe(value);
                // Nothing of the state at a place that was missing before.
                for (const [place] of world.state) {
                  const rel = path.basename(place);
                  if (before[rel] === undefined && before[`${rel}/`] === undefined) expect(after[rel] ?? after[`${rel}/`], `${at} ${rel}`).toBeUndefined();
                }
              }
            }
            // Whatever else lies there is told by a row, or is an empty name the app took and had not noted yet.
            const rows = new Set(world.containers.setAsideOf(world.itemId).map((row) => path.basename(row.path)));
            for (const name of fs.readdirSync(world.appdata)) {
              if (name === 'nc' || name === 'nc.conf' || rows.has(name)) continue;
              const full = path.join(world.appdata, name);
              const stats = fs.lstatSync(full);
              expect(stats.isDirectory() ? fs.readdirSync(full) : stats.size, `${at} ${name}`).toEqual(stats.isDirectory() ? [] : 0);
            }
            expectRowsTrue(world, k, disk.exclusive);
            if (writes < k) break;
            k++;
          }
          expect(k).toBeGreaterThan(3);
        }, 60_000);
      }
    }
  }
});

describe('undoInterruptedWhole after each phase', () => {
  function journalOf(entries: WholeJournal['entries'], noCopy = false): void {
    w.settings.set(WHOLE_JOURNAL_KEY, JSON.stringify({ runId: 'r1', itemId: w.itemId, name: 'nextcloud', noCopy, entries }));
  }
  const undo = () => undoInterruptedWhole(w.deps());

  it('no journal: nothing', async () => {
    expect(await undo()).toEqual({ undone: false, keepOff: [] });
  });

  it('planned: nothing renamed, nothing changes', async () => {
    const { nc, conf } = standard();
    journalOf([
      { original: nc, type: 'dir', aside: null, setAsideId: null, phase: 'planned' },
      { original: conf, type: 'file', aside: null, setAsideId: null, phase: 'planned' },
    ]);
    expect(await undo()).toEqual({ undone: true, keepOff: [] });
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(w.steps).toEqual([]);
    expect(w.settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
  });

  it('planned with a name: the rename happened, it goes back; it did not, the empty name goes', async () => {
    const { nc, conf } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    const confAside = `${conf}.alt-${STAMP}`;
    fs.renameSync(nc, ncAside);
    fs.writeFileSync(confAside, '');
    const ncRow = w.containers.addSetAside({ itemId: w.itemId, path: ncAside, originalPath: nc });
    const confRow = w.containers.addSetAside({ itemId: w.itemId, path: confAside, originalPath: conf });
    journalOf([
      { original: nc, type: 'dir', aside: ncAside, setAsideId: ncRow, phase: 'planned' },
      { original: conf, type: 'file', aside: confAside, setAsideId: confRow, phase: 'planned' },
    ]);
    expect(await undoInterruptedWhole(w.deps({ disk: POSIX_LIKE }))).toEqual({ undone: true, keepOff: [] });
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
  });

  it('planned with a name: renamed, and the old place made anew since (an empty folder) → that goes aside, the old data back', async () => {
    const { nc } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    fs.renameSync(nc, ncAside);
    fs.mkdirSync(nc);
    const row = w.containers.addSetAside({ itemId: w.itemId, path: ncAside, originalPath: nc });
    journalOf([{ original: nc, type: 'dir', aside: ncAside, setAsideId: row, phase: 'planned' }]);
    expect(await undoInterruptedWhole(w.deps({ disk: POSIX_LIKE }))).toEqual({ undone: true, keepOff: [] });
    expect(tree(nc)).toEqual({ 'a.txt': 'alt a', 'b.txt': 'alt b' });
    expect(fs.existsSync(`${nc}.unvollstaendig-${STAMP}`)).toBe(true);
    expect(codes()).toEqual(['whole_restore_partial_aside', 'whole_restore_undone']);
  });

  it('planned with a name on Windows: a file under the name that the app did not make stays', async () => {
    const { conf } = standard();
    const confAside = `${conf}.alt-${STAMP}`;
    fs.writeFileSync(confAside, '');
    journalOf([{ original: conf, type: 'file', aside: confAside, setAsideId: null, phase: 'planned' }]);
    await undoInterruptedWhole(w.deps({ disk: LOOK_THEN_RENAME }));
    expect(fs.existsSync(confAside)).toBe(true);
    expect(fs.readFileSync(conf, 'utf8')).toBe('alt conf');
  });

  it('aside: renamed back', async () => {
    const { nc, conf } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    fs.renameSync(nc, ncAside);
    const row = w.containers.addSetAside({ itemId: w.itemId, path: ncAside, originalPath: nc });
    journalOf([
      { original: nc, type: 'dir', aside: ncAside, setAsideId: row, phase: 'aside' },
      { original: conf, type: 'file', aside: null, setAsideId: null, phase: 'planned' },
    ]);
    expect(await undo()).toEqual({ undone: true, keepOff: [] });
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(w.steps).toEqual([{ level: 'info', code: 'whole_restore_undone', data: { path: nc } }]);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
  });

  it('restoring: what is half restored becomes .unvollstaendig-, the aside goes back', async () => {
    const { nc, conf } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    const confAside = `${conf}.alt-${STAMP}`;
    fs.renameSync(nc, ncAside);
    fs.renameSync(conf, confAside);
    fs.mkdirSync(nc);
    fs.writeFileSync(path.join(nc, 'a.txt'), 'neu a');
    const r1 = w.containers.addSetAside({ itemId: w.itemId, path: ncAside, originalPath: nc });
    const r2 = w.containers.addSetAside({ itemId: w.itemId, path: confAside, originalPath: conf });
    journalOf([
      { original: nc, type: 'dir', aside: ncAside, setAsideId: r1, phase: 'restoring' },
      { original: conf, type: 'file', aside: confAside, setAsideId: r2, phase: 'aside' },
    ]);
    expect(await undo()).toEqual({ undone: true, keepOff: [] });
    expect(tree(w.appdata)).toEqual({ ...BEFORE, [`nc.unvollstaendig-${STAMP}/`]: '', [`nc.unvollstaendig-${STAMP}/a.txt`]: 'neu a' });
    expect(w.containers.setAsideOf(w.itemId).map((row) => row.path)).toEqual([`${nc}.unvollstaendig-${STAMP}`]);
    expect(codes()).toEqual(['whole_restore_undone', 'whole_restore_partial_aside', 'whole_restore_undone']);
  });

  it('all restored: done, the asides stay, the journal is empty', async () => {
    const { nc } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    fs.renameSync(nc, ncAside);
    fs.mkdirSync(nc);
    fs.writeFileSync(path.join(nc, 'a.txt'), 'neu a');
    const row = w.containers.addSetAside({ itemId: w.itemId, path: ncAside, originalPath: nc });
    journalOf([{ original: nc, type: 'dir', aside: ncAside, setAsideId: row, phase: 'restored' }]);
    expect(await undo()).toEqual({ undone: true, keepOff: [] });
    expect(tree(ncAside)).toEqual({ 'a.txt': 'alt a', 'b.txt': 'alt b' });
    expect(tree(nc)).toEqual({ 'a.txt': 'neu a' });
    expect(w.containers.setAsideOf(w.itemId).map((r) => r.id)).toEqual([row]);
    expect(codes()).toEqual(['whole_restore_done']);
    expect(w.settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
  });

  it('deleted: keepOff names the entry', async () => {
    const { nc, conf } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    const confAside = `${conf}.alt-${STAMP}`;
    fs.rmSync(nc, { recursive: true });
    fs.renameSync(conf, confAside);
    const r2 = w.containers.addSetAside({ itemId: w.itemId, path: confAside, originalPath: conf });
    journalOf([
      { original: nc, type: 'dir', aside: ncAside, setAsideId: null, phase: 'deleted' },
      { original: conf, type: 'file', aside: confAside, setAsideId: r2, phase: 'aside' },
    ], true);
    expect(await undo()).toEqual({ undone: true, keepOff: [w.itemId] });
    // What was not deleted yet is back.
    expect(fs.readFileSync(conf, 'utf8')).toBe('alt conf');
    expect(fs.existsSync(nc)).toBe(false);
    expect(readJournal(w.settings)).toMatchObject({ lost: true });
  });

  it('an aside that is gone: undo_failed with gone, and off', async () => {
    const { nc } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    fs.rmSync(nc, { recursive: true });
    journalOf([{ original: nc, type: 'dir', aside: ncAside, setAsideId: null, phase: 'aside' }]);
    expect(await undo()).toEqual({ undone: true, keepOff: [w.itemId] });
    expect(w.steps).toEqual([{ level: 'error', code: 'whole_restore_undo_failed', data: { path: nc, aside: ncAside, gone: 1 } }]);
    expect(readJournal(w.settings)).toMatchObject({ lost: true });
  });

  it('M2: restoring with the aside gone and the old place there: the half restore goes aside, undo_failed with gone, off', async () => {
    const { nc } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    fs.rmSync(nc, { recursive: true });
    fs.mkdirSync(nc);
    fs.writeFileSync(path.join(nc, 'a.txt'), 'neu a');
    journalOf([{ original: nc, type: 'dir', aside: ncAside, setAsideId: null, phase: 'restoring' }]);
    expect(await undo()).toEqual({ undone: true, keepOff: [w.itemId] });
    expect(fs.existsSync(nc)).toBe(false);
    expect(tree(`${nc}.unvollstaendig-${STAMP}`)).toEqual({ 'a.txt': 'neu a' });
    expect(w.steps).toEqual([
      { level: 'warning', code: 'whole_restore_partial_aside', data: { path: nc, aside: `${nc}.unvollstaendig-${STAMP}` } },
      { level: 'error', code: 'whole_restore_undo_failed', data: { path: nc, aside: ncAside, gone: 1 } },
    ]);
  });

  it('I2: planned with a name, the placeholder cannot be removed (EACCES): the owner\'s data stays at its place', async () => {
    const { nc } = standard();
    const ncAside = `${nc}.alt-${STAMP}`;
    fs.mkdirSync(ncAside);
    const row = w.containers.addSetAside({ itemId: w.itemId, path: ncAside, originalPath: nc });
    journalOf([{ original: nc, type: 'dir', aside: ncAside, setAsideId: row, phase: 'planned' }]);
    const stubborn: WholeDisk = { ...POSIX_LIKE, rmdir: async () => { throw Object.assign(new Error('nein'), { code: 'EACCES' }); } };
    expect(await undoInterruptedWhole(w.deps({ disk: stubborn }))).toEqual({ undone: true, keepOff: [] });
    expect(tree(nc)).toEqual({ 'a.txt': 'alt a', 'b.txt': 'alt b' });
    expect(fs.readdirSync(ncAside)).toEqual([]);
    expect(fs.readdirSync(w.appdata).filter((name) => name.includes('unvollstaendig'))).toEqual([]);
    // The empty name the app took keeps its row, for the owner to see and delete.
    expect(w.containers.setAsideOf(w.itemId).map((r) => r.id)).toEqual([row]);
    expect(w.steps).toEqual([]);
  });

  it('a journal that cannot be read is removed with a line', async () => {
    w.settings.set(WHOLE_JOURNAL_KEY, '{kaputt');
    expect(await undo()).toEqual({ undone: false, keepOff: [] });
    expect(w.settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
    expect(w.lines).toHaveLength(1);
  });

  it('M7: a journal that cannot be read but names its entry keeps that entry off and stays open', async () => {
    w.settings.set(WHOLE_JOURNAL_KEY, JSON.stringify({ itemId: 'eintrag-1', entries: 'kaputt' }));
    expect(await undo()).toEqual({ undone: true, keepOff: ['eintrag-1'] });
    expect(w.settings.get(WHOLE_JOURNAL_KEY)).not.toBeNull();
    closeJournal(w.settings);
    expect(w.settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
  });

  it('M6: the very first journal write fails: whole_restore_failed with phase start, nothing touched, undone', async () => {
    const { nc } = standard();
    const settings = new (class extends SettingsStore {
      override set(): void {
        throw new Error('database is locked');
      }
    })(w.db);
    expect(await run(w, { settings })).toEqual({ kind: 'undone' });
    expect(w.steps).toEqual([{ level: 'error', code: 'whole_restore_failed', data: { path: nc, phase: 'start' } }]);
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(w.restores).toEqual([]);
    expect(w.containers.setAsideOf(w.itemId)).toEqual([]);
    expect(w.settings.get(WHOLE_JOURNAL_KEY)).toBeNull();
  });

  it('an open journal: applyWhole touches nothing', async () => {
    standard();
    w.settings.set(WHOLE_JOURNAL_KEY, '{}');
    expect(await run(w)).toEqual({ kind: 'undone' });
    expect(tree(w.appdata)).toEqual(BEFORE);
    expect(w.restores).toEqual([]);
  });

  it('M6: a lost journal stays; the start touches nothing and keeps the entry off; applyWhole too; closeJournal ends it', async () => {
    const { conf } = standard();
    w.beforeRestore = (place) => {
      if (place === conf) throw new Error('restic failed');
    };
    expect(await run(w, {}, { noCopy: true })).toEqual({ kind: 'lost' });
    const after = tree(w.appdata);
    const journal = readJournal(w.settings);
    expect(journal).toMatchObject({ lost: true, itemId: w.itemId });
    w.steps.length = 0;
    expect(await undo()).toEqual({ undone: true, keepOff: [w.itemId] });
    expect(w.steps).toEqual([]);
    expect(tree(w.appdata)).toEqual(after);
    expect(readJournal(w.settings)).toEqual(journal);
    // A second whole restore waits for the caller to close it.
    const restores = w.restores.length;
    expect(await run(w)).toEqual({ kind: 'undone' });
    expect(w.restores).toHaveLength(restores);
    expect(tree(w.appdata)).toEqual(after);
    closeJournal(w.settings);
    expect(readJournal(w.settings)).toBeNull();
  });
});

describe('the template', () => {
  const XML = Buffer.from(`<Container><Name>nextcloud</Name><Config Name="Pass" Mask="true">${SECRET}</Config></Container>`);

  it('template only when missing; never overwrites; not mounted: nothing', async () => {
    standard();
    expect((await run(w, {}, { template: XML, mounted: false })).kind).toBe('done');
    expect(fs.readdirSync(w.templatesDir)).toEqual([]);
    expect(codes()).not.toContain('template_written');

    const w2 = makeWorld();
    standard(w2);
    expect((await run(w2, {}, { template: XML, mounted: true })).kind).toBe('done');
    expect(fs.readFileSync(path.join(w2.templatesDir, 'my-nextcloud.xml'))).toEqual(XML);
    expect(w2.steps.at(-2)).toEqual({ level: 'info', code: 'template_written', data: {} });

    const w3 = makeWorld();
    standard(w3);
    fs.writeFileSync(path.join(w3.templatesDir, 'my-nextcloud.xml'), 'die heutige');
    expect((await run(w3, {}, { template: XML, mounted: true })).kind).toBe('done');
    expect(fs.readFileSync(path.join(w3.templatesDir, 'my-nextcloud.xml'), 'utf8')).toBe('die heutige');
    expect(codes(w3)).not.toContain('template_written');

    // Under another file name, with the same <Name>: found, nothing written.
    const w4 = makeWorld();
    standard(w4);
    fs.writeFileSync(path.join(w4.templatesDir, 'my-cloud.xml'), '<Container><Name>nextcloud</Name></Container>');
    expect((await run(w4, {}, { template: XML, mounted: true })).kind).toBe('done');
    expect(fs.readdirSync(w4.templatesDir)).toEqual(['my-cloud.xml']);

    // The state had none.
    const w5 = makeWorld();
    standard(w5);
    expect((await run(w5, {}, { template: null, mounted: true })).kind).toBe('done');
    expect(fs.readdirSync(w5.templatesDir)).toEqual([]);
  });

  it('a template made between the look and the write is not replaced', async () => {
    standard();
    const racing: WholeDisk = {
      ...REAL_DISK,
      writeNew: async (file, data, like) => {
        fs.writeFileSync(file, 'eben angelegt');
        return REAL_DISK.writeNew(file, data, like);
      },
    };
    expect((await run(w, { disk: racing }, { template: XML, mounted: true })).kind).toBe('done');
    expect(fs.readFileSync(path.join(w.templatesDir, 'my-nextcloud.xml'), 'utf8')).toBe('eben angelegt');
    expect(codes()).not.toContain('template_write_failed');
  });

  it('template write fails: template_write_failed, outcome done', async () => {
    standard();
    const failing: WholeDisk = { ...REAL_DISK, writeNew: async () => { throw Object.assign(new Error(`kaputt ${SECRET}`), { code: 'EACCES' }); } };
    const outcome = await run(w, { disk: failing }, { template: XML, mounted: true });
    expect(outcome.kind).toBe('done');
    expect(w.steps.find((s) => s.code === 'template_write_failed')).toEqual({ level: 'warning', code: 'template_write_failed', data: {} });
    expect(codes().at(-1)).toBe('whole_restore_done');
    expect(tree(w.appdata)['nc/a.txt']).toBe('neu a');
  });

  it('takes the mode of the other templates', async () => {
    standard();
    fs.writeFileSync(path.join(w.templatesDir, 'my-mariadb.xml'), 'x', { mode: 0o644 });
    fs.chmodSync(path.join(w.templatesDir, 'my-mariadb.xml'), 0o644);
    expect((await run(w, {}, { template: XML, mounted: true })).kind).toBe('done');
    const mode = fs.statSync(path.join(w.templatesDir, 'my-nextcloud.xml')).mode & 0o777;
    expect(mode).toBe(fs.statSync(path.join(w.templatesDir, 'my-mariadb.xml')).mode & 0o777);
  });

  it('no template content in any log line or step', async () => {
    standard();
    const failing: WholeDisk = { ...REAL_DISK, writeNew: async () => { throw new Error(`kaputt ${SECRET}`); } };
    await run(w, { disk: failing }, { template: XML, mounted: true });
    await run(makeWorld(), {}, { template: XML, mounted: true });
    for (const world of worlds) {
      const all = JSON.stringify([world.steps, world.lines, world.settings.get(WHOLE_JOURNAL_KEY)]);
      expect(all).not.toContain(SECRET);
    }
    expect(JSON.stringify(w.db.prepare('select * from settings').all())).not.toContain(SECRET);
    expect(JSON.stringify(w.db.prepare('select * from set_aside').all())).not.toContain(SECRET);
  });
});

describe('measureSetAside', () => {
  it('measureSetAside sums file sizes without following links; null after the limit', async () => {
    const dir = path.join(w.appdata, `nc.alt-${STAMP}`);
    fs.mkdirSync(path.join(dir, 'unter'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a'), Buffer.alloc(100));
    fs.writeFileSync(path.join(dir, 'unter', 'b'), Buffer.alloc(23));
    const outside = path.join(w.tmp, 'gross');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'riesig'), Buffer.alloc(10_000));
    linkDir(outside, path.join(dir, 'verweis'));
    expect(await measureSetAside(dir, 60_000)).toBe(123);
    expect(await measureSetAside(path.join(dir, 'a'), 60_000)).toBe(100);
    expect(await measureSetAside(path.join(w.tmp, 'gibt-es-nicht'), 60_000)).toBeNull();

    const real = fsp.lstat;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (...args: Parameters<typeof fsp.lstat>) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return real(...args);
    });
    expect(await measureSetAside(dir, 10)).toBeNull();
  });
});
