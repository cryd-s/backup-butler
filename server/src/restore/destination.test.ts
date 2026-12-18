import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SKIP_MARKER } from '../fs/paths.ts';
import { DestinationError, originalPlace, originalPlaceInData, restoreDestination, restorePlaces } from './destination.ts';

/** Why symbolic links cannot be made here, or null when they can (on Linux always; on Windows only with the right to). */
function linksRefused(): string | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-link-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'f'), 'x');
    fs.symlinkSync(path.join(dir, 'f'), path.join(dir, 'l'), 'file');
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? 'unknown';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const refused = linksRefused();
/** A test with symbolic links: skipped, with the reason in its name, where fs.symlinkSync does not work. */
const linkIt = (name: string, fn: () => Promise<void>): void => {
  if (refused === null) it(name, fn);
  else it.skip(`${name} (übersprungen: fs.symlinkSync geht hier nicht, ${refused})`, fn);
};

const tmpfs = 0x01021994;

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-destination-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The code a call rejected with, when it is a DestinationError. */
async function codeOf(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(() => null, (e: unknown) => e);
  if (!(err instanceof DestinationError)) throw new Error(`expected a DestinationError, got ${String(err)}`);
  return err.code;
}

describe('restoreDestination', () => {
  let dataRoot: string;

  beforeEach(() => {
    dataRoot = path.join(tmp, 'mnt');
    fs.mkdirSync(path.join(dataRoot, 'user', 'Dokumente', 'Ablage'), { recursive: true });
    fs.mkdirSync(path.join(dataRoot, 'disk1', 'backup', 'innen'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'disk1', 'backup', SKIP_MARKER), 'x');
  });

  it('answers with the codes of makeFolder', async () => {
    const deep = path.join(dataRoot, 'user', 'Dokumente');
    expect(await restoreDestination(dataRoot, deep, {})).toBe(deep);
    expect(await restoreDestination(dataRoot, `${deep}${path.sep}Ablage${path.sep}..`, {})).toBe(deep);
    expect(await codeOf(restoreDestination(dataRoot, path.join(dataRoot, 'user'), {}))).toBe('folder_not_here');
    expect(await codeOf(restoreDestination(dataRoot, dataRoot, {}))).toBe('folder_not_here');
    expect(await codeOf(restoreDestination(dataRoot, path.join(dataRoot, 'disk1', 'backup'), {}))).toBe('folder_in_target');
    expect(await codeOf(restoreDestination(dataRoot, path.join(dataRoot, 'disk1', 'backup', 'innen'), {}))).toBe('folder_in_target');
    expect(await codeOf(restoreDestination(dataRoot, path.join(dataRoot, 'user', 'fehlt'), {}))).toBe('path_not_found');
    expect(await codeOf(restoreDestination(dataRoot, tmp, {}))).toBe('path_not_allowed');
    expect(await codeOf(restoreDestination(dataRoot, 'user/Dokumente', {}))).toBe('path_not_allowed');
    expect(await codeOf(restoreDestination(dataRoot, deep, { fileSystemType: async () => tmpfs }))).toBe('target_not_on_disk');
  });

  it('asks the file system about the real folder, and takes one it cannot ask as a disk', async () => {
    const deep = path.join(dataRoot, 'user', 'Dokumente');
    const asked: string[] = [];
    expect(await restoreDestination(dataRoot, deep, { fileSystemType: async (dir) => { asked.push(dir); return 0xef53; } })).toBe(deep);
    expect(asked).toEqual([fs.realpathSync(deep)]);
    expect(await restoreDestination(dataRoot, deep, { fileSystemType: async () => { throw new Error('statfs'); } })).toBe(deep);
  });
});

describe('originalPlaceInData', () => {
  let dataRoot: string;

  beforeEach(() => {
    dataRoot = path.join(tmp, 'mnt');
    fs.mkdirSync(path.join(dataRoot, 'user', 'appdata', 'nextcloud'), { recursive: true });
    fs.mkdirSync(path.join(dataRoot, 'disk1', 'backup'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'disk1', 'backup', SKIP_MARKER), 'x');
  });

  it('original place of a container path under dataRoot is allowed; /dev/shm is refused', async () => {
    const app = path.join(dataRoot, 'user', 'appdata', 'nextcloud');
    expect(await originalPlaceInData(dataRoot, app)).toEqual({ place: app, exists: true });
    const missing = path.join(app, 'neu');
    expect(await originalPlaceInData(dataRoot, missing)).toEqual({ place: missing, exists: false, realParent: fs.realpathSync(app) });
    // The folder rule of the shares does not take it; the rule for data does. (Etappe 8: exactly <data>/<pool>/<name>
    // is a whole exclusive share, 3.6 step 1; one level deeper, or below disks, stays outside the shares.)
    fs.mkdirSync(path.join(dataRoot, 'disk1', 'x', 'y'), { recursive: true });
    expect(await codeOf(originalPlace(path.join(dataRoot, 'user'), path.join(dataRoot, 'disk1', 'x', 'y')))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlace(path.join(dataRoot, 'user'), path.join(dataRoot, 'disks', 'x')))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlaceInData(dataRoot, '/dev/shm/unraid-backup/container/nextcloud'))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlaceInData(dataRoot, tmp))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlaceInData(dataRoot, dataRoot))).toBe('restore_place_not_allowed');
    // A target's folder, and a folder made directly in dataRoot (in memory on Unraid).
    expect(await codeOf(originalPlaceInData(dataRoot, path.join(dataRoot, 'disk1', 'backup')))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlaceInData(dataRoot, path.join(dataRoot, 'neu')))).toBe('restore_place_not_allowed');
    // A file is no place.
    fs.writeFileSync(path.join(app, 'f.conf'), 'x');
    expect(await codeOf(originalPlaceInData(dataRoot, path.join(app, 'f.conf')))).toBe('restore_place_not_allowed');
  });

  it('the marked list of the caller refuses a place, as the backup check does', async () => {
    const app = path.join(dataRoot, 'user', 'appdata', 'nextcloud');
    expect(await originalPlaceInData(dataRoot, app, [])).toEqual({ place: app, exists: true });
    expect(await codeOf(originalPlaceInData(dataRoot, app, [path.join(dataRoot, 'user', 'appdata')]))).toBe('restore_place_not_allowed');
    const places = restorePlaces({ sharesRoot: path.join(dataRoot, 'user'), dataRoot, refuse: false, marked: () => [app] });
    await expect(places.originalInData!(app, new AbortController().signal)).rejects.toMatchObject({ code: 'restore_place_not_allowed' });
  });

  it('restorePlaces gives both rules', async () => {
    const places = restorePlaces({ sharesRoot: path.join(dataRoot, 'user'), dataRoot, refuse: false });
    const app = path.join(dataRoot, 'user', 'appdata', 'nextcloud');
    expect(await places.originalInData!(app, new AbortController().signal)).toEqual({ place: app, exists: true });
  });
});

describe('originalPlace', () => {
  let sharesRoot: string;
  let docs: string;

  beforeEach(() => {
    sharesRoot = path.join(tmp, 'user');
    docs = path.join(sharesRoot, 'Dokumente');
    fs.mkdirSync(path.join(docs, 'Ablage'), { recursive: true });
    fs.mkdirSync(path.join(sharesRoot, 'Backups', 'innen'), { recursive: true });
    fs.writeFileSync(path.join(sharesRoot, 'Backups', SKIP_MARKER), 'x');
    fs.mkdirSync(path.join(sharesRoot, 'Anders', 'Dokumente'), { recursive: true });
  });

  it('takes a place that is there, and a missing one whose parent passes the rule', async () => {
    expect(await originalPlace(sharesRoot, docs)).toEqual({ place: docs, exists: true });
    expect(await originalPlace(sharesRoot, path.join(docs, 'Ablage'))).toEqual({ place: path.join(docs, 'Ablage'), exists: true });
    expect(await originalPlace(sharesRoot, path.join(docs, 'Neu'))).toEqual({ place: path.join(docs, 'Neu'), exists: false, realParent: fs.realpathSync(docs) });
    // Right below the root: the run makes the share's folder again.
    expect(await originalPlace(sharesRoot, path.join(sharesRoot, 'Weg'))).toEqual({ place: path.join(sharesRoot, 'Weg'), exists: false, realParent: fs.realpathSync(sharesRoot) });
  });

  it('refuses the root itself, a place outside it, a marked one and one whose parent is missing', async () => {
    expect(await codeOf(originalPlace(sharesRoot, sharesRoot))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlace(sharesRoot, tmp))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlace(sharesRoot, path.join(tmp, 'anderswo', 'Dokumente')))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlace(sharesRoot, 'Dokumente'))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlace(sharesRoot, path.join(sharesRoot, 'Backups')))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlace(sharesRoot, path.join(sharesRoot, 'Backups', 'innen')))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlace(sharesRoot, path.join(sharesRoot, 'Backups', 'neu')))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlace(sharesRoot, path.join(docs, 'fehlt', 'tiefer')))).toBe('restore_place_not_allowed');
  });

  it('passes on an error of lstat at the place and never reads it as missing', async () => {
    for (const code of ['EIO', 'EACCES']) {
      for (const place of [path.join(docs, 'Neu'), docs]) {
        const failure = Object.assign(new Error(code), { code });
        const lstat = vi.spyOn(fsp, 'lstat').mockRejectedValueOnce(failure);
        await expect(originalPlace(sharesRoot, place)).rejects.toBe(failure);
        expect(lstat).toHaveBeenCalledWith(place);
        lstat.mockRestore();
      }
    }
    // Without the failure the missing place counts as missing.
    expect(await originalPlace(sharesRoot, path.join(docs, 'Neu'))).toEqual({ place: path.join(docs, 'Neu'), exists: false, realParent: fs.realpathSync(docs) });
  });

  it('refuses a file at the place', async () => {
    fs.writeFileSync(path.join(sharesRoot, 'Datei'), 'x');
    expect(await codeOf(originalPlace(sharesRoot, path.join(sharesRoot, 'Datei')))).toBe('restore_place_not_allowed');
    // Below a file nothing can be missing in the sense of the rule.
    expect(await codeOf(originalPlace(sharesRoot, path.join(sharesRoot, 'Datei', 'x')))).toBe('restore_place_not_allowed');
  });

  linkIt('refuses a place with a link on its way, there or missing', async () => {
    fs.symlinkSync(path.join(sharesRoot, 'Anders'), path.join(sharesRoot, 'Ebene'), 'dir');
    expect(await codeOf(originalPlace(sharesRoot, path.join(sharesRoot, 'Ebene', 'Dokumente')))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlace(sharesRoot, path.join(sharesRoot, 'Ebene', 'Neu')))).toBe('restore_place_not_allowed');
    // A link at the place to a folder that would pass.
    fs.symlinkSync(docs, path.join(sharesRoot, 'Verweis'), 'dir');
    expect(await codeOf(originalPlace(sharesRoot, path.join(sharesRoot, 'Verweis')))).toBe('restore_place_not_allowed');
  });

  linkIt('refuses a dangling link at the place', async () => {
    const link = path.join(sharesRoot, 'Weg');
    fs.symlinkSync(path.join(sharesRoot, 'gibt-es-nicht'), link, 'dir');
    expect(fs.existsSync(link)).toBe(false);
    expect(await codeOf(originalPlace(sharesRoot, link))).toBe('restore_place_not_allowed');
    // And one to a file.
    fs.writeFileSync(path.join(tmp, 'datei'), 'x');
    fs.symlinkSync(path.join(tmp, 'datei'), path.join(sharesRoot, 'Zur Datei'), 'file');
    expect(await codeOf(originalPlace(sharesRoot, path.join(sharesRoot, 'Zur Datei')))).toBe('restore_place_not_allowed');
  });
});

// Etappe 8 (Design 3.6): exclusive shares. Unraid's link user/<name> → <pool>/<name>: a junction on Windows (no rights
// needed), a relative symbolic link elsewhere.
describe('the old place of an exclusive share', () => {
  let dataRoot: string;
  let sharesRoot: string;
  let pool: string;

  const link = (target: string, at: string): void => {
    if (process.platform === 'win32') fs.symlinkSync(path.resolve(path.dirname(at), target), at, 'junction');
    else fs.symlinkSync(target, at);
  };

  beforeEach(() => {
    dataRoot = path.join(fs.realpathSync(tmp), 'mnt');
    sharesRoot = path.join(dataRoot, 'user');
    pool = path.join(dataRoot, 'cache', 'exklusiv');
    fs.mkdirSync(path.join(pool, 'Ordner'), { recursive: true });
    fs.mkdirSync(path.join(sharesRoot, 'Dokumente'), { recursive: true });
    fs.mkdirSync(path.join(dataRoot, 'disks', 'exklusiv'), { recursive: true });
    link(path.join('..', 'cache', 'exklusiv'), path.join(sharesRoot, 'exklusiv'));
  });

  it('a pool path of a whole share becomes the share below sharesRoot (3.6 step 1)', async () => {
    const share = path.join(sharesRoot, 'exklusiv');
    expect(await originalPlace(sharesRoot, pool)).toEqual({ place: share, exists: true, real: pool });
    // No longer exclusive (a folder of shfs now): the share below sharesRoot, without real.
    fs.rmSync(share);
    fs.mkdirSync(share);
    expect(await originalPlace(sharesRoot, pool)).toEqual({ place: share, exists: true });
    // Gone meanwhile: made again below sharesRoot.
    fs.rmSync(share, { recursive: true });
    expect(await originalPlace(sharesRoot, pool)).toEqual({ place: share, exists: false, realParent: sharesRoot });
    // Not a pool by 3.3, or not exactly two levels: no mapping, refused as outside the shares.
    for (const place of [
      path.join(dataRoot, 'disks', 'exklusiv'), path.join(pool, 'Ordner'), path.join(dataRoot, 'cache'), path.join(dataRoot, 'user0', 'x'),
    ]) {
      expect(await codeOf(originalPlace(sharesRoot, place)), place).toBe('restore_place_not_allowed');
    }
    // The rule of a container's path never maps.
    expect(await originalPlaceInData(dataRoot, pool)).toEqual({ place: pool, exists: true });
  });

  it('a share link gives real beside place', async () => {
    const share = path.join(sharesRoot, 'exklusiv');
    expect(await originalPlace(sharesRoot, share)).toEqual({ place: share, exists: true, real: pool });
    expect(await originalPlace(sharesRoot, path.join(share, 'Ordner'))).toEqual({
      place: path.join(share, 'Ordner'), exists: true, real: path.join(pool, 'Ordner'),
    });
    expect(await originalPlace(sharesRoot, path.join(share, 'Neu'))).toEqual({
      place: path.join(share, 'Neu'), exists: false, realParent: pool, real: path.join(pool, 'Neu'),
    });
    expect(await originalPlace(sharesRoot, path.join(share, 'Ordner', 'Neu'))).toEqual({
      place: path.join(share, 'Ordner', 'Neu'), exists: false, realParent: path.join(pool, 'Ordner'), real: path.join(pool, 'Ordner', 'Neu'),
    });
    // The same for a container's path below the link, under dataRoot.
    expect(await originalPlaceInData(dataRoot, path.join(share, 'Ordner'))).toEqual({
      place: path.join(share, 'Ordner'), exists: true, real: path.join(pool, 'Ordner'),
    });
    // A plain share has no real.
    expect(await originalPlace(sharesRoot, path.join(sharesRoot, 'Dokumente'))).toEqual({ place: path.join(sharesRoot, 'Dokumente'), exists: true });
    // A marker on the pool refuses it.
    fs.writeFileSync(path.join(pool, 'Ordner', SKIP_MARKER), 'x');
    expect(await codeOf(originalPlace(sharesRoot, path.join(share, 'Ordner')))).toBe('restore_place_not_allowed');
  });

  it('other links are refused as before', async () => {
    const outside = path.join(tmp, 'aussen', 'raus');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.join(dataRoot, 'cache', 'anderes'));
    link(outside, path.join(sharesRoot, 'raus'));
    link(path.join('..', 'cache', 'anderes'), path.join(sharesRoot, 'falsch'));
    link(path.join('..', 'disks', 'exklusiv'), path.join(sharesRoot, 'disks-link'));
    link(path.join(dataRoot, 'cache', 'anderes'), path.join(pool, 'weiter'));
    link(path.join(dataRoot, 'cache', 'anderes'), path.join(sharesRoot, 'Dokumente', 'innen'));
    for (const place of [
      path.join(sharesRoot, 'raus'), path.join(sharesRoot, 'raus', 'Neu'),
      path.join(sharesRoot, 'falsch'), path.join(sharesRoot, 'falsch', 'Neu'),
      path.join(sharesRoot, 'disks-link'),
      path.join(sharesRoot, 'exklusiv', 'weiter'), path.join(sharesRoot, 'exklusiv', 'weiter', 'Neu'),
      path.join(sharesRoot, 'Dokumente', 'innen'), path.join(sharesRoot, 'Dokumente', 'innen', 'Neu'),
    ]) {
      expect(await codeOf(originalPlace(sharesRoot, place)), place).toBe('restore_place_not_allowed');
    }
    expect(await codeOf(originalPlaceInData(dataRoot, path.join(sharesRoot, 'falsch')))).toBe('restore_place_not_allowed');
    expect(await codeOf(originalPlaceInData(dataRoot, path.join(sharesRoot, 'exklusiv', 'weiter')))).toBe('restore_place_not_allowed');
  });
});

describe('restorePlaces', () => {
  it("checks through fileCall with the caller's signal", async () => {
    const dataRoot = path.join(tmp, 'mnt');
    const sharesRoot = path.join(dataRoot, 'user');
    const docs = path.join(sharesRoot, 'Dokumente');
    fs.mkdirSync(docs, { recursive: true });
    const places = restorePlaces({ sharesRoot, dataRoot, refuse: false, fileSystemType: async () => tmpfs });

    expect(await places.original(docs, new AbortController().signal)).toEqual({ place: docs, exists: true });
    expect(await codeOf(places.folderParent(docs, new AbortController().signal))).toBe('target_not_on_disk');
    expect(await codeOf(places.folderParent(sharesRoot, new AbortController().signal))).toBe('folder_not_here');

    const stopped = new AbortController();
    const reason = new Error('angehalten');
    stopped.abort(reason);
    await expect(places.original(docs, stopped.signal)).rejects.toBe(reason);
    await expect(places.folderParent(docs, stopped.signal)).rejects.toBe(reason);
  });
});
