import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SKIP_MARKER } from '../fs/paths.ts';
import { FILE_ACCESS_MS, TimeLimitError } from '../limits.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { SetAsideDeleter, SetAsideDeleteRefused, type SetAsideDeleteError } from './set-aside.ts';

// Every test works only in folders it made under the system temp folder: `mnt` stands for dataRoot, `outside` for
// what lies beyond it and must never be touched.

let tmp: string;
let dataRoot: string;
let appdata: string;
let outside: string;
let db: DatabaseSync;
let containers: ContainerStore;
let items: ItemStore;
let lines: string[];
let changed: ReturnType<typeof vi.fn>;
let ended: Promise<void>;
let marked: string[];
let journal: Set<string>;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-set-aside-'));
  dataRoot = path.join(tmp, 'mnt');
  appdata = path.join(dataRoot, 'user', 'appdata');
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(appdata, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'kostbar.txt'), 'bleibt');
  db = openDatabase(path.join(tmp, 'config'));
  containers = new ContainerStore(db);
  items = new ItemStore(db);
  lines = [];
  marked = [];
  journal = new Set();
  let resolveEnded!: () => void;
  ended = new Promise((resolve) => (resolveEnded = resolve));
  changed = vi.fn(() => resolveEnded());
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function deleter(): SetAsideDeleter {
  return new SetAsideDeleter({
    containers, items, dataRoot,
    marked: () => marked,
    inJournal: (id) => journal.has(id),
    log: (line) => lines.push(line),
    changed: changed as unknown as () => void,
  });
}

/** A junction on Windows (works without rights there), a link to a folder elsewhere. */
function linkTo(target: string, at: string): void {
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

/** A folder set aside for `nextcloud` with one file, and its row. */
function aside(name = 'nextcloud.alt-2026-12-05-1012', opts: { original?: string; make?: boolean } = {}): { id: string; place: string } {
  const item = containers.ensureItem('nextcloud');
  const place = path.join(appdata, name);
  if (opts.make !== false) {
    fs.mkdirSync(path.join(place, 'data'), { recursive: true });
    fs.writeFileSync(path.join(place, 'data', 'alt.txt'), 'alt');
  }
  const id = containers.addSetAside({ itemId: item.id, path: place, originalPath: opts.original ?? path.join(appdata, 'nextcloud') });
  return { id, place };
}

async function refusal(work: Promise<void>): Promise<SetAsideDeleteError> {
  try {
    await work;
  } catch (err) {
    if (err instanceof SetAsideDeleteRefused) return err.code;
    throw err;
  }
  throw new Error('no refusal');
}

function outsideIsWhole(): void {
  expect(fs.readFileSync(path.join(outside, 'kostbar.txt'), 'utf8')).toBe('bleibt');
}

describe('SetAsideDeleter', () => {
  it('deletes the folder and the row', async () => {
    const { id, place } = aside();
    const work = deleter();
    await work.start(id, 'nextcloud');
    await ended;
    expect(fs.existsSync(place)).toBe(false);
    expect(containers.setAsideById(id)).toBeNull();
    expect(fs.existsSync(appdata)).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([`Zur Seite gelegt ${id}: gelöscht`]);
  });

  it('deletes a file the app set aside', async () => {
    const { id, place } = aside('nextcloud.unvollstaendig-2026-12-05-1012', { make: false });
    fs.writeFileSync(place, 'teilweise');
    await deleter().start(id, 'nextcloud');
    await ended;
    expect(fs.existsSync(place)).toBe(false);
    expect(containers.setAsideById(id)).toBeNull();
  });

  it('missing folder: only the row goes', async () => {
    const { id } = aside('nextcloud.alt-2026-12-05-1012', { make: false });
    const rm = vi.spyOn(fsp, 'rm');
    const work = deleter();
    await work.start(id, 'nextcloud');
    expect(containers.setAsideById(id)).toBeNull();
    expect(work.deleting(id)).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(rm).not.toHaveBeenCalled();
    expect(fs.readdirSync(appdata)).toEqual([]);
  });

  it('a link at the path is refused and left', async () => {
    const { id, place } = aside('nextcloud.alt-2026-12-05-1012', { make: false });
    linkTo(outside, place);
    const rm = vi.spyOn(fsp, 'rm');
    expect(await refusal(deleter().start(id, 'nextcloud'))).toBe('not_allowed');
    expect(fs.lstatSync(place).isSymbolicLink()).toBe(true);
    expect(containers.setAsideById(id)).not.toBeNull();
    expect(rm).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    outsideIsWhole();
  });

  it('a link on the way is refused', async () => {
    // appdata is a link to a folder outside dataRoot that holds a folder of the right name.
    fs.rmSync(appdata, { recursive: true });
    const realAppdata = path.join(outside, 'appdata');
    fs.mkdirSync(path.join(realAppdata, 'nextcloud.alt-2026-12-05-1012'), { recursive: true });
    fs.writeFileSync(path.join(realAppdata, 'nextcloud.alt-2026-12-05-1012', 'alt.txt'), 'alt');
    linkTo(realAppdata, appdata);
    const { id } = aside('nextcloud.alt-2026-12-05-1012', { make: false });
    const rm = vi.spyOn(fsp, 'rm');
    expect(await refusal(deleter().start(id, 'nextcloud'))).toBe('not_allowed');
    expect(fs.readFileSync(path.join(realAppdata, 'nextcloud.alt-2026-12-05-1012', 'alt.txt'), 'utf8')).toBe('alt');
    expect(containers.setAsideById(id)).not.toBeNull();
    expect(rm).not.toHaveBeenCalled();
    outsideIsWhole();
  });

  it('the folder at a share link is checked at its real path', async () => {
    // Etappe 8: appdata is an exclusive share, Unraid's link user/appdata → ../cache/appdata (a junction on Windows).
    fs.rmSync(appdata, { recursive: true });
    const pool = path.join(dataRoot, 'cache', 'appdata');
    fs.mkdirSync(pool, { recursive: true });
    if (process.platform === 'win32') fs.symlinkSync(pool, appdata, 'junction');
    else fs.symlinkSync(path.join('..', 'cache', 'appdata'), appdata);
    const { id } = aside();
    const real = path.join(fs.realpathSync(pool), 'nextcloud.alt-2026-12-05-1012');
    expect(fs.readFileSync(path.join(real, 'data', 'alt.txt'), 'utf8')).toBe('alt');
    // A marker on the pool above it is seen on the real way, which the written way does not pass.
    fs.writeFileSync(path.join(dataRoot, 'cache', SKIP_MARKER), '');
    const rm = vi.spyOn(fsp, 'rm');
    expect(await refusal(deleter().start(id, 'nextcloud'))).toBe('not_allowed');
    expect(rm).not.toHaveBeenCalled();
    fs.rmSync(path.join(dataRoot, 'cache', SKIP_MARKER));
    await deleter().start(id, 'nextcloud');
    await ended;
    expect(rm).toHaveBeenCalledExactlyOnceWith(real, { recursive: true });
    expect(fs.existsSync(real)).toBe(false);
    expect(containers.setAsideById(id)).toBeNull();
    // The share link and its pool folder stay.
    expect(fs.lstatSync(appdata).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(pool)).toEqual([]);
    outsideIsWhole();
  });

  it('a name that is not .alt- or .unvollstaendig- of its original is refused', async () => {
    const original = path.join(appdata, 'nextcloud');
    const otherParent = path.join(dataRoot, 'user', 'andere', 'nextcloud.alt-2026-12-05-1012');
    fs.mkdirSync(otherParent, { recursive: true });
    const cases: { path: string; original: string }[] = [
      { path: path.join(appdata, 'nextcloud-alt-2026'), original },
      { path: path.join(appdata, 'mariadb.alt-2026-12-05-1012'), original },
      { path: path.join(appdata, 'nextcloud.alt-'), original },
      { path: path.join(appdata, 'nextcloud'), original },
      { path: otherParent, original },
      { path: path.join(appdata, 'Nextcloud.alt-2026-12-05-1012'), original },
      // Not clean as written (path.join would clean it).
      { path: [appdata, 'x', '..', 'nextcloud.alt-2026-12-05-1012'].join(path.sep), original },
      { path: path.join(outside, 'nextcloud.alt-2026-12-05-1012'), original: path.join(outside, 'nextcloud') },
      { path: path.join(appdata, 'nextcloud.alt-2026-12-05-1012'), original: path.join(outside, 'appdata', 'nextcloud') },
    ];
    const item = containers.ensureItem('nextcloud');
    const rm = vi.spyOn(fsp, 'rm');
    for (const one of cases) {
      if (!fs.existsSync(one.path)) fs.mkdirSync(one.path, { recursive: true });
      const id = containers.addSetAside({ itemId: item.id, path: one.path, originalPath: one.original });
      expect(await refusal(deleter().start(id, 'nextcloud')), one.path).toBe('not_allowed');
      expect(fs.existsSync(one.path), one.path).toBe(true);
      expect(containers.setAsideById(id)).not.toBeNull();
    }
    expect(rm).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it('a target inside is refused', async () => {
    const { id, place } = aside();
    const work = deleter();
    for (const list of [
      [path.join(place, 'data')], // a target inside
      [place], // the place itself
      [appdata], // the place lies in a marked folder
      [path.join(dataRoot, 'disk1', 'appdata', 'nextcloud.alt-2026-12-05-1012', 'data')], // inside, on another way
    ]) {
      marked = list;
      expect(await refusal(work.start(id, 'nextcloud')), list[0]).toBe('not_allowed');
      expect(work.deleting(id)).toBe(false);
    }
    marked = [];
    fs.writeFileSync(path.join(place, SKIP_MARKER), '');
    expect(await refusal(work.start(id, 'nextcloud'))).toBe('not_allowed');
    expect(fs.readFileSync(path.join(place, 'data', 'alt.txt'), 'utf8')).toBe('alt');
    expect(containers.setAsideById(id)).not.toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  // Open point (3) of the final review: a folder that holds a target (or the app's data folder) deeper inside is never
  // deleted with the laid-aside folder, even when the app no longer knows it by path.
  it('a marker deeper inside: nothing deleted in the background, the row stays, not_allowed in the log', async () => {
    const { id, place } = aside();
    const deep = path.join(place, 'data', 'tief', 'ziel');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, SKIP_MARKER), '');
    fs.writeFileSync(path.join(deep, 'daten'), 'eines Ziels');
    const rm = vi.spyOn(fsp, 'rm');
    const work = deleter();
    await work.start(id, 'nextcloud');
    await ended;
    expect(rm).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(deep, 'daten'), 'utf8')).toBe('eines Ziels');
    expect(fs.readFileSync(path.join(place, 'data', 'alt.txt'), 'utf8')).toBe('alt');
    expect(containers.setAsideById(id)).not.toBeNull();
    expect(work.deleting(id)).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([`Zur Seite gelegt ${id}: nicht gelöscht (not_allowed)`]);
  });

  it('a link inside to a folder with the marker is not followed by the walk: the delete goes on, the folder outside stays', async () => {
    const { id, place } = aside();
    fs.writeFileSync(path.join(outside, SKIP_MARKER), '');
    linkTo(outside, path.join(place, 'data', 'ziel'));
    await deleter().start(id, 'nextcloud');
    await ended;
    expect(fs.existsSync(place)).toBe(false);
    expect(containers.setAsideById(id)).toBeNull();
    outsideIsWhole();
    expect(fs.existsSync(path.join(outside, SKIP_MARKER))).toBe(true);
  });

  it('a row in the open journal is not_found', async () => {
    const { id, place } = aside();
    journal.add(id);
    expect(await refusal(deleter().start(id, 'nextcloud'))).toBe('not_found');
    expect(await refusal(deleter().start('keine-zeile', 'nextcloud'))).toBe('not_found');
    expect(fs.existsSync(place)).toBe(true);
    expect(containers.setAsideById(id)).not.toBeNull();
  });

  it('wrong name is confirm_name, nothing touched', async () => {
    const { id, place } = aside();
    const rm = vi.spyOn(fsp, 'rm');
    const work = deleter();
    for (const name of ['Nextcloud', 'nextcloud ', '', 'nextcloud.alt-2026-12-05-1012']) {
      expect(await refusal(work.start(id, name)), name).toBe('confirm_name');
    }
    expect(work.deleting(id)).toBe(false);
    expect(fs.readFileSync(path.join(place, 'data', 'alt.txt'), 'utf8')).toBe('alt');
    expect(containers.setAsideById(id)).not.toBeNull();
    expect(rm).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it('a row whose entry was removed is confirmed with the last part of original_path', async () => {
    const { id, place } = aside();
    items.remove(containers.byName('nextcloud')!.id);
    expect(containers.setAsideById(id)?.itemId).toBeNull();
    expect(await refusal(deleter().start(id, 'Nextcloud'))).toBe('confirm_name');
    await deleter().start(id, 'nextcloud');
    await ended;
    expect(fs.existsSync(place)).toBe(false);
    expect(containers.setAsideById(id)).toBeNull();
  });

  it('a link inside to a folder outside leaves that folder whole', async () => {
    const { id, place } = aside();
    linkTo(outside, path.join(place, 'verweis'));
    linkTo(outside, path.join(place, 'data', 'tiefer'));
    await deleter().start(id, 'nextcloud');
    await ended;
    expect(fs.existsSync(place)).toBe(false);
    expect(containers.setAsideById(id)).toBeNull();
    outsideIsWhole();
    expect(fs.readdirSync(outside)).toEqual(['kostbar.txt']);
  });

  it('a place swapped for a link after the check is not followed in the background', async () => {
    const { id, place } = aside();
    let calls = 0;
    const work = new SetAsideDeleter({
      containers, items, dataRoot, inJournal: () => false,
      log: (line) => lines.push(line), changed: changed as unknown as () => void,
      // The second call is the check right before the delete: the place is now a link to a folder outside.
      marked: () => {
        if (++calls === 2) {
          fs.rmSync(place, { recursive: true });
          linkTo(outside, place);
        }
        return [];
      },
    });
    await work.start(id, 'nextcloud');
    await ended;
    expect(calls).toBe(2);
    expect(fs.lstatSync(place).isSymbolicLink()).toBe(true);
    outsideIsWhole();
    expect(containers.setAsideById(id)).not.toBeNull();
    expect(lines).toEqual([`Zur Seite gelegt ${id}: nicht gelöscht (not_allowed)`]);
  });

  it('the check at the disk has a time limit: start rejects with TimeLimitError, nothing touched', async () => {
    const { id, place } = aside();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answer!: (err: Error) => void;
    const hanging = new Promise<string>((_resolve, reject) => (answer = reject));
    vi.spyOn(fsp, 'realpath').mockImplementation(() => hanging);
    const rm = vi.spyOn(fsp, 'rm');
    const work = deleter();
    const refused = expect(work.start(id, 'nextcloud')).rejects.toBeInstanceOf(TimeLimitError);
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_MS);
    await refused;
    expect(work.deleting(id)).toBe(false);
    expect(rm).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(containers.setAsideById(id)).not.toBeNull();
    expect(fs.readFileSync(path.join(place, 'data', 'alt.txt'), 'utf8')).toBe('alt');
    // The disk answers late: the work ends and no longer counts as hanging; its answer is dropped.
    answer(Object.assign(new Error('spät'), { code: 'EIO' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(lines).toEqual([]);
  });

  it('a row that comes into the open journal before the delete is left', async () => {
    const { id, place } = aside();
    let calls = 0;
    const rm = vi.spyOn(fsp, 'rm');
    const work = new SetAsideDeleter({
      containers, items, dataRoot, marked: () => [],
      log: (line) => lines.push(line), changed: changed as unknown as () => void,
      // Called once at start and once right before the delete: the second time a whole restore holds the row.
      inJournal: () => ++calls >= 2,
    });
    await work.start(id, 'nextcloud');
    await ended;
    expect(calls).toBe(2);
    expect(rm).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(place, 'data', 'alt.txt'), 'utf8')).toBe('alt');
    expect(containers.setAsideById(id)).not.toBeNull();
    expect(work.deleting(id)).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([`Zur Seite gelegt ${id}: gehört jetzt zu einem laufenden Zurückspielen; nicht gelöscht`]);
  });

  it('a place gone by the background check: only the row goes, logged as gone', async () => {
    const { id, place } = aside();
    let calls = 0;
    const rm = vi.spyOn(fsp, 'rm');
    const work = new SetAsideDeleter({
      containers, items, dataRoot, inJournal: () => false,
      log: (line) => lines.push(line), changed: changed as unknown as () => void,
      marked: () => {
        if (++calls === 2) fs.rmSync(place, { recursive: true });
        return [];
      },
    });
    await work.start(id, 'nextcloud');
    await ended;
    expect(rm).not.toHaveBeenCalled();
    expect(containers.setAsideById(id)).toBeNull();
    expect(work.deleting(id)).toBe(false);
    expect(lines).toEqual([`Zur Seite gelegt ${id}: nicht mehr da; Zeile entfernt`]);
  });

  it('rm fails: the row stays, one log line without the path', async () => {
    const { id, place } = aside();
    // Fails midway: one file is gone, then an error whose message names the path, as Node's do.
    vi.spyOn(fsp, 'rm').mockImplementation(async () => {
      fs.rmSync(path.join(place, 'data', 'alt.txt'));
      throw Object.assign(new Error(`EACCES: permission denied, rmdir '${place}'`), { code: 'EACCES' });
    });
    const work = deleter();
    await work.start(id, 'nextcloud');
    await ended;
    expect(containers.setAsideById(id)).not.toBeNull();
    expect(work.deleting(id)).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([`Zur Seite gelegt ${id}: nicht gelöscht (EACCES)`]);
    expect(lines.join('\n')).not.toContain('nextcloud');
    expect(lines.join('\n')).not.toContain(tmp);
    // Asked again, it deletes the rest.
    let resolveAgain!: () => void;
    const again = new Promise<void>((resolve) => (resolveAgain = resolve));
    changed.mockImplementation(() => resolveAgain());
    vi.mocked(fsp.rm).mockRestore();
    await work.start(id, 'nextcloud');
    await again;
    expect(fs.existsSync(place)).toBe(false);
    expect(containers.setAsideById(id)).toBeNull();
  });

  it('deleting() is true until done, changed() called once', async () => {
    const { id, place } = aside();
    const real = fsp.rm.bind(fsp);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const rm = vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      await gate;
      return real(p, o);
    });
    const work = deleter();
    expect(work.deleting(id)).toBe(false);
    await work.start(id, 'nextcloud');
    expect(work.deleting(id)).toBe(true);
    // A second request meanwhile starts nothing more.
    await work.start(id, 'nextcloud');
    await new Promise((resolve) => setImmediate(resolve));
    expect(work.deleting(id)).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    expect(containers.setAsideById(id)).not.toBeNull();
    release();
    await ended;
    expect(work.deleting(id)).toBe(false);
    expect(rm).toHaveBeenCalledTimes(1);
    expect(rm).toHaveBeenCalledWith(place, { recursive: true });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(place)).toBe(false);
  });
});
