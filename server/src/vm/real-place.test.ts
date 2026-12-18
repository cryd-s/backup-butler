import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VM_RESTORE_SPACE_SPARE } from '../limits.ts';
import { freeBytesAt, realPlaceOf, SKIP_UNDER_MNT, wayOf, type SpaceInput } from './real-place.ts';

// Every test works only in folders it made under the system temp folder: `mnt` stands for dataRoot (`/mnt` on the
// server) with `user/`, `user0/`, `disks/`, a pool `cache` and a disk `disk1`; `outside` lies beyond it.

/** Why file links cannot be made here, or null when they can (on Linux always; on Windows only with the right to). */
function fileLinksRefused(): string | null {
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
const refused = fileLinksRefused();
/** A test with a link to a file: skipped, with the reason in its name, where fs.symlinkSync does not work. */
const fileLinkIt = (name: string, fn: () => Promise<void>): void => {
  if (refused === null) it(name, fn);
  else it.skip(`${name} (übersprungen: fs.symlinkSync geht hier nicht, ${refused})`, fn);
};

let tmp: string;
let mnt: string;
let outside: string;
const share = 'domains';
const vm = 'Windows 11';
const disk = 'vdisk1.img';

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-real-place-'));
  mnt = path.join(tmp, 'mnt');
  outside = path.join(tmp, 'outside');
  for (const dir of ['user', 'user0', 'disks', path.join('disk1', share), outside]) {
    fs.mkdirSync(path.isAbsolute(dir) ? dir : path.join(mnt, dir), { recursive: true });
  }
  put('cache');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The disk file of the VM on `/mnt/<way>/domains/Windows 11/`. */
function put(way: string, name = disk): string {
  const dir = path.join(mnt, way, share, vm);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, 'platte');
  return file;
}

/** The path of the manifest: over /mnt/user. */
function userPath(name = disk, way = 'user'): string {
  return path.join(mnt, way, share, vm, name);
}

/** A link to a folder elsewhere: a junction on Windows (works without rights there), else a symbolic link. */
function linkDir(target: string, at: string): boolean {
  try {
    fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

describe('SKIP_UNDER_MNT', () => {
  it('names the ways of shfs and the devices outside the array', () => {
    expect(SKIP_UNDER_MNT).toEqual(['user', 'user0', 'disks', 'remotes', 'rootshare', 'addons']);
  });
});

describe('realPlaceOf', () => {
  it('one drive holds the file: found on cache', async () => {
    expect(await realPlaceOf(mnt, userPath())).toEqual({
      kind: 'found',
      real: path.join(mnt, 'cache', share, vm, disk),
      drive: path.join(mnt, 'cache'),
    });
  });

  it('finds the file on a disk of the array the same way', async () => {
    fs.rmSync(path.join(mnt, 'cache'), { recursive: true });
    const real = put('disk1');
    expect(await realPlaceOf(mnt, userPath())).toEqual({ kind: 'found', real, drive: path.join(mnt, 'disk1') });
  });

  it('two drives hold the file: ambiguous', async () => {
    const second = put('disk1');
    expect(await realPlaceOf(mnt, userPath())).toEqual({
      kind: 'ambiguous',
      candidates: [path.join(mnt, 'cache', share, vm, disk), second],
    });
  });

  it('none holds it: missing, dir via user', async () => {
    expect(await realPlaceOf(mnt, userPath('vdisk2.img'))).toEqual({
      kind: 'missing',
      dir: path.join(mnt, 'user', share, vm),
      drive: null,
    });
  });

  it('a file seen over user but on no drive the app knows: refused no_drive, not missing (A10)', async () => {
    // shfs shows it (here: a file in the folder that stands for /mnt/user), but no drive below /mnt holds it.
    put('user', 'vdisk3.img');
    expect(await realPlaceOf(mnt, userPath('vdisk3.img'))).toEqual({ kind: 'refused', why: 'no_drive' });
    expect(await realPlaceOf(mnt, userPath('vdisk3.img', 'user0'))).toEqual({ kind: 'missing', dir: path.join(mnt, 'user0', share, vm), drive: null });
  });

  it('a path over user0 is looked up the same way and, when missing, keeps its way', async () => {
    expect(await realPlaceOf(mnt, userPath(disk, 'user0'))).toMatchObject({ kind: 'found', drive: path.join(mnt, 'cache') });
    expect(await realPlaceOf(mnt, userPath('vdisk2.img', 'user0'))).toEqual({
      kind: 'missing',
      dir: path.join(mnt, 'user0', share, vm),
      drive: null,
    });
  });

  it('user, user0, disks, remotes, rootshare, addons are skipped', async () => {
    for (const way of SKIP_UNDER_MNT) put(way);
    expect(await realPlaceOf(mnt, userPath())).toEqual({
      kind: 'found',
      real: path.join(mnt, 'cache', share, vm, disk),
      drive: path.join(mnt, 'cache'),
    });
  });

  it('a link at the top of /mnt is no drive and is not followed', async (ctx) => {
    if (!linkDir(path.join(mnt, 'cache'), path.join(mnt, 'spiegel'))) ctx.skip();
    expect(await realPlaceOf(mnt, userPath())).toMatchObject({ kind: 'found', drive: path.join(mnt, 'cache') });
  });

  it('a file at the top of /mnt is no drive', async () => {
    fs.writeFileSync(path.join(mnt, 'notiz.txt'), 'x');
    expect(await realPlaceOf(mnt, userPath())).toMatchObject({ kind: 'found', drive: path.join(mnt, 'cache') });
  });

  it('a path under /mnt/cache is already real', async () => {
    const real = path.join(mnt, 'cache', share, vm, disk);
    put('disk1'); // the same file on another drive does not matter for a real path
    expect(await realPlaceOf(mnt, real)).toEqual({ kind: 'found', real, drive: path.join(mnt, 'cache') });
    expect(await realPlaceOf(mnt, path.join(mnt, 'cache', share, vm, 'vdisk2.img'))).toEqual({
      kind: 'missing',
      dir: path.join(mnt, 'cache', share, vm),
      drive: path.join(mnt, 'cache'),
    });
    expect(await realPlaceOf(mnt, path.join(mnt, 'cache', share, 'Neu', 'vdisk1.img'))).toEqual({
      kind: 'missing',
      dir: path.join(mnt, 'cache', share, 'Neu'),
      drive: path.join(mnt, 'cache'),
    });
  });

  it('a path under /mnt/disks is already real', async () => {
    const dir = path.join(mnt, 'disks', 'Platte', 'vms');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ubuntu.qcow2'), 'platte');
    expect(await realPlaceOf(mnt, path.join(dir, 'ubuntu.qcow2'))).toEqual({
      kind: 'found',
      real: path.join(dir, 'ubuntu.qcow2'),
      drive: path.join(mnt, 'disks'),
    });
  });

  it('a link on the way under /mnt/cache is refused', async (ctx) => {
    const elsewhere = path.join(outside, 'domains');
    fs.mkdirSync(path.join(elsewhere, vm), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, vm, disk), 'fremd');
    if (!linkDir(elsewhere, path.join(mnt, 'cache', 'verweis'))) ctx.skip();
    expect(await realPlaceOf(mnt, path.join(mnt, 'cache', 'verweis', vm, disk))).toEqual({ kind: 'refused', why: 'link' });
    // Missing behind the link: refused all the same, nothing is written through it.
    expect(await realPlaceOf(mnt, path.join(mnt, 'cache', 'verweis', vm, 'vdisk2.img'))).toEqual({
      kind: 'refused',
      why: 'link',
    });
  });

  it('a link on the way of a drive is refused for a path over user', async (ctx) => {
    fs.rmSync(path.join(mnt, 'disk1', share), { recursive: true });
    const elsewhere = path.join(outside, 'domains');
    fs.mkdirSync(path.join(elsewhere, vm), { recursive: true });
    if (!linkDir(elsewhere, path.join(mnt, 'disk1', share))) ctx.skip();
    expect(await realPlaceOf(mnt, userPath())).toEqual({ kind: 'refused', why: 'link' });
    expect(await realPlaceOf(mnt, userPath('vdisk2.img'))).toEqual({ kind: 'refused', why: 'link' });
  });

  it('a link on the way over user itself is refused, unless it is the share link of Unraid', async (ctx) => {
    // Etappe 8: user/domains → cache/domains is the share link (next test); a link of user/domains out of dataRoot, or
    // to a pool folder of another name, stays refused.
    const elsewhere = path.join(outside, share);
    fs.mkdirSync(path.join(elsewhere, vm), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, vm, disk), 'fremd');
    if (!linkDir(elsewhere, path.join(mnt, 'user', share))) ctx.skip();
    expect(await realPlaceOf(mnt, userPath())).toEqual({ kind: 'refused', why: 'link' });
    fs.mkdirSync(path.join(mnt, 'cache', 'anders', vm), { recursive: true });
    fs.writeFileSync(path.join(mnt, 'cache', 'anders', vm, disk), 'platte');
    fs.rmSync(path.join(mnt, 'user', share));
    expect(linkDir(path.join(mnt, 'cache', 'anders'), path.join(mnt, 'user', share))).toBe(true);
    expect(await realPlaceOf(mnt, userPath())).toEqual({ kind: 'refused', why: 'link' });
  });

  it('a disk file below the share link is found on the pool, one drive', async (ctx) => {
    // Etappe 8 (Design 3.4): /mnt/user/domains is Unraid's link to /mnt/cache/domains. The same file on disk1 does not
    // count: an exclusive share lies on its pool only.
    put('disk1');
    if (!linkDir(path.join(mnt, 'cache', share), path.join(mnt, 'user', share))) ctx.skip();
    expect(await realPlaceOf(mnt, userPath())).toEqual({
      kind: 'found', real: path.join(mnt, 'cache', share, vm, disk), drive: path.join(mnt, 'cache'),
    });
    expect(await realPlaceOf(mnt, userPath('vdisk2.img'))).toEqual({
      kind: 'missing', dir: path.join(mnt, 'cache', share, vm), drive: path.join(mnt, 'cache'),
    });
    expect(await realPlaceOf(mnt, path.join(mnt, 'user', share, 'Neu', 'vdisk1.img'))).toEqual({
      kind: 'missing', dir: path.join(mnt, 'cache', share, 'Neu'), drive: path.join(mnt, 'cache'),
    });
    // Below the share link every link stays refused.
    const elsewhere = path.join(outside, 'woanders');
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, disk), 'fremd');
    expect(linkDir(elsewhere, path.join(mnt, 'cache', share, 'verweis'))).toBe(true);
    expect(await realPlaceOf(mnt, path.join(mnt, 'user', share, 'verweis', disk))).toEqual({ kind: 'refused', why: 'link' });
    // A folder at the file: not_file, as on any way.
    fs.mkdirSync(path.join(mnt, 'cache', share, vm, 'ordner.img'));
    expect(await realPlaceOf(mnt, userPath('ordner.img'))).toEqual({ kind: 'refused', why: 'not_file' });
  });

  it('a link at the file is refused (a link to a folder)', async (ctx) => {
    const file = path.join(mnt, 'cache', share, vm, disk);
    fs.rmSync(file);
    if (!linkDir(outside, file)) ctx.skip();
    expect(await realPlaceOf(mnt, file)).toEqual({ kind: 'refused', why: 'link' });
    expect(await realPlaceOf(mnt, userPath())).toEqual({ kind: 'refused', why: 'link' });
  });

  fileLinkIt('a link at the file is refused', async () => {
    const target = path.join(outside, 'fremd.img');
    fs.writeFileSync(target, 'fremd');
    const file = path.join(mnt, 'cache', share, vm, disk);
    fs.rmSync(file);
    fs.symlinkSync(target, file, 'file');
    expect(await realPlaceOf(mnt, file)).toEqual({ kind: 'refused', why: 'link' });
    expect(await realPlaceOf(mnt, userPath())).toEqual({ kind: 'refused', why: 'link' });
  });

  fileLinkIt('a link at the file to a file of another drive is refused', async () => {
    const other = put('disk1', 'anders.img');
    const file = path.join(mnt, 'cache', share, vm, disk);
    fs.rmSync(file);
    fs.symlinkSync(other, file, 'file');
    expect(await realPlaceOf(mnt, userPath())).toEqual({ kind: 'refused', why: 'link' });
  });

  it('a folder at the file is not_file', async () => {
    const file = path.join(mnt, 'cache', share, vm, disk);
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(await realPlaceOf(mnt, file)).toEqual({ kind: 'refused', why: 'not_file' });
    expect(await realPlaceOf(mnt, userPath())).toEqual({ kind: 'refused', why: 'not_file' });
  });

  it('a file on the way is not_file', async () => {
    fs.writeFileSync(path.join(mnt, 'disk1', share, vm), 'eine Datei statt eines Ordners');
    expect(await realPlaceOf(mnt, userPath())).toEqual({ kind: 'refused', why: 'not_file' });
    expect(await realPlaceOf(mnt, path.join(mnt, 'disk1', share, vm, disk))).toEqual({ kind: 'refused', why: 'not_file' });
  });

  it('a whole share is refused', async () => {
    for (const p of [
      path.join(mnt, 'user', share),
      path.join(mnt, 'user0', share),
      path.join(mnt, 'cache', share),
      path.join(mnt, 'user'),
      path.join(mnt, 'cache'),
    ]) {
      expect(await realPlaceOf(mnt, p)).toEqual({ kind: 'refused', why: 'share' });
    }
  });

  it('outside dataRoot is refused', async () => {
    fs.writeFileSync(path.join(outside, disk), 'fremd');
    for (const p of [
      path.join(outside, disk),
      mnt,
      path.join(mnt, '..', 'outside', disk),
      'mnt/user/domains/Windows 11/vdisk1.img',
      `${userPath()}\0`,
    ]) {
      expect(await realPlaceOf(mnt, p)).toEqual({ kind: 'refused', why: 'outside' });
    }
  });

  it('a file directly in a share is fine (three parts)', async () => {
    const file = path.join(mnt, 'cache', share, 'einzeln.img');
    fs.writeFileSync(file, 'platte');
    expect(await realPlaceOf(mnt, path.join(mnt, 'user', share, 'einzeln.img'))).toEqual({
      kind: 'found',
      real: file,
      drive: path.join(mnt, 'cache'),
    });
  });

  it('changes nothing on the disk', async () => {
    const before = fs.readdirSync(mnt, { recursive: true }).sort();
    await realPlaceOf(mnt, userPath());
    await realPlaceOf(mnt, userPath('vdisk2.img'));
    await realPlaceOf(mnt, path.join(mnt, 'cache', share, 'Neu', 'vdisk1.img'));
    expect(fs.readdirSync(mnt, { recursive: true }).sort()).toEqual(before);
  });

  it('an aborted signal ends the look with its reason', async () => {
    const controller = new AbortController();
    const reason = new Error('abgebrochen');
    controller.abort(reason);
    await expect(realPlaceOf(mnt, userPath(), controller.signal)).rejects.toBe(reason);
  });
});

describe('freeBytesAt', () => {
  it('freeBytesAt: null via user, statfs elsewhere', async () => {
    const statfs = vi.fn(async () => ({ bavail: 1000, bsize: 4096 }));
    expect(await freeBytesAt(mnt, path.join(mnt, 'user', share, vm), statfs)).toBeNull();
    expect(await freeBytesAt(mnt, path.join(mnt, 'user0', share, vm), statfs)).toBeNull();
    expect(statfs).not.toHaveBeenCalled();
    const dir = path.join(mnt, 'cache', share, vm);
    expect(await freeBytesAt(mnt, dir, statfs)).toBe(4_096_000);
    expect(statfs).toHaveBeenCalledWith(dir);
  });

  it('is null outside dataRoot and on an error', async () => {
    const statfs = vi.fn(async () => ({ bavail: 1, bsize: 1 }));
    expect(await freeBytesAt(mnt, outside, statfs)).toBeNull();
    expect(await freeBytesAt(mnt, mnt, statfs)).toBeNull();
    expect(statfs).not.toHaveBeenCalled();
    const failing = async (): Promise<{ bavail: number; bsize: number }> => {
      throw Object.assign(new Error('weg'), { code: 'ENOENT' });
    };
    expect(await freeBytesAt(mnt, path.join(mnt, 'cache', share), failing)).toBeNull();
  });

  it('asks the file system when no statfs is given', async () => {
    const free = await freeBytesAt(mnt, path.join(mnt, 'cache', share, vm));
    expect(typeof free).toBe('number');
    expect(free).toBeGreaterThan(0);
    expect(await freeBytesAt(mnt, path.join(mnt, 'cache', 'gibt-es-nicht'))).toBeNull();
  });
});

describe('wayOf', () => {
  const GB = 1_000_000_000;
  const cache = (freeBytes: number | null, newBytes: number, oldBytes: number): SpaceInput => ({
    drive: '/mnt/cache',
    freeBytes,
    newBytes,
    oldBytes,
  });

  it('wayOf: beside with room, delete_first when only old + free reach, null without; unknown free is beside; per drive', () => {
    // beside: free ≥ new × 1.1 + 1 GiB
    expect(wayOf([cache(110 * GB + VM_RESTORE_SPACE_SPARE, 100 * GB, 100 * GB)])).toBe('beside');
    expect(wayOf([cache(110 * GB + VM_RESTORE_SPACE_SPARE - 1, 100 * GB, 100 * GB)])).toBe('delete_first');
    // delete_first: free + old ≥ new × 1.1
    expect(wayOf([cache(10 * GB, 100 * GB, 100 * GB)])).toBe('delete_first');
    expect(wayOf([cache(10 * GB - 1, 100 * GB, 100 * GB)])).toBeNull();
    expect(wayOf([cache(5 * GB, 100 * GB, 0)])).toBeNull();
    // unknown free (over /mnt/user) is beside, never delete_first
    expect(wayOf([{ drive: null, freeBytes: null, newBytes: 100 * GB, oldBytes: 100 * GB }])).toBe('beside');
    expect(wayOf([cache(null, 100 * GB, 0)])).toBe('beside');
    // per drive: the files of one drive are added up
    expect(wayOf([cache(60 * GB, 40 * GB, 0)])).toBe('beside');
    expect(wayOf([cache(60 * GB, 40 * GB, 40 * GB), cache(60 * GB, 40 * GB, 40 * GB)])).toBe('delete_first');
    expect(wayOf([cache(60 * GB, 40 * GB, 0), cache(60 * GB, 40 * GB, 0)])).toBeNull();
    expect(wayOf([cache(60 * GB, 40 * GB, 40 * GB), cache(60 * GB, 10 * GB, 10 * GB)])).toBe('beside');
    // per drive: every drive must have room
    const disk1 = (freeBytes: number, newBytes: number, oldBytes: number): SpaceInput => ({
      drive: '/mnt/disk1',
      freeBytes,
      newBytes,
      oldBytes,
    });
    expect(wayOf([cache(500 * GB, 100 * GB, 100 * GB), disk1(500 * GB, 100 * GB, 100 * GB)])).toBe('beside');
    expect(wayOf([cache(500 * GB, 100 * GB, 100 * GB), disk1(50 * GB, 100 * GB, 100 * GB)])).toBe('delete_first');
    expect(wayOf([cache(500 * GB, 100 * GB, 100 * GB), disk1(5 * GB, 100 * GB, 100 * GB)])).toBeNull();
    // the space of one drive does not help another
    expect(wayOf([cache(1000 * GB, 1 * GB, 0), disk1(5 * GB, 100 * GB, 0)])).toBeNull();
  });

  it('a drive with nothing to delete: beside from new × 1.1 on, else no_space; never delete_first (B8)', () => {
    const needed = Math.round(100 * GB * 1.1);
    // Nothing old: between new × 1.1 and new × 1.1 + 1 GiB it is beside, not delete_first.
    expect(wayOf([cache(needed, 100 * GB, 0)])).toBe('beside');
    expect(wayOf([cache(needed + VM_RESTORE_SPACE_SPARE - 1, 100 * GB, 0)])).toBe('beside');
    // Below new × 1.1 there is nothing to delete that could help: no_space.
    expect(wayOf([cache(needed - 1, 100 * GB, 0)])).toBeNull();
    // Something to delete: the same space is delete_first, as before.
    expect(wayOf([cache(needed, 100 * GB, 1)])).toBe('delete_first');
    // Mixed: the drive with nothing to delete fits beside, the other needs its delete.
    const disk1 = (freeBytes: number, newBytes: number, oldBytes: number): SpaceInput => ({ drive: '/mnt/disk1', freeBytes, newBytes, oldBytes });
    expect(wayOf([cache(needed, 100 * GB, 0), disk1(50 * GB, 100 * GB, 100 * GB)])).toBe('delete_first');
    expect(wayOf([cache(needed - 1, 100 * GB, 0), disk1(50 * GB, 100 * GB, 100 * GB)])).toBeNull();
  });

  it('nothing to write is beside', () => {
    expect(wayOf([])).toBe('beside');
  });

  it('an unknown drive never decides delete_first on its own, nor stands in the way of a known one', () => {
    const unknown: SpaceInput = { drive: null, freeBytes: null, newBytes: 100 * GB, oldBytes: 0 };
    expect(wayOf([unknown, cache(500 * GB, 100 * GB, 100 * GB)])).toBe('beside');
    expect(wayOf([unknown, cache(50 * GB, 100 * GB, 100 * GB)])).toBe('delete_first');
    expect(wayOf([unknown, cache(5 * GB, 100 * GB, 100 * GB)])).toBeNull();
  });
});
