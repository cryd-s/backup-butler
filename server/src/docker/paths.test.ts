import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SKIP_MARKER, PathError } from '../fs/paths.ts';
import {
  classifyMount,
  markedByWay,
  classifyWithoutDisk,
  containerPathToBackUp,
  isAppdata,
  isTicked,
  uniqueMounts,
} from './paths.ts';
import type { DockerMount } from './types.ts';

const bind = (source: string): DockerMount => ({ type: 'bind', source, destination: '/data', rw: true });

describe('docker paths', () => {
  let tmp: string;
  let root: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-dpaths-')));
    root = path.join(tmp, 'mnt');
    fs.mkdirSync(path.join(root, 'user', 'appdata', 'ordner'), { recursive: true });
    fs.writeFileSync(path.join(root, 'user', 'appdata', 'datei.txt'), 'x');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appdata = (...p: string[]) => path.join(root, 'user', 'appdata', ...p);

  it.each([
    ['volume', () => ({ type: 'volume', source: 'db-data', destination: '/d', rw: true }), 'volume'],
    ['tmpfs', () => ({ type: 'tmpfs', source: '', destination: '/d', rw: true }), 'not_a_path'],
    ['npipe', () => ({ type: 'npipe', source: '\\\\.\\pipe\\x', destination: '/d', rw: true }), 'not_a_path'],
    ['outside', () => bind('/boot/config'), 'outside'],
    ['outside (root itself)', () => bind(root), 'outside'],
    ['outside (relative)', () => bind('user/appdata'), 'outside'],
    ['missing', () => bind(`${root}/user/appdata/gibtsnicht`), 'missing'],
  ])('%s', async (_n, mount, status) => {
    const result = await classifyMount(root, mount(), []);
    expect(result).toEqual({ status, type: null, hasTargetInside: false });
  });

  it('link: a link on the way', async () => {
    fs.symlinkSync(appdata('ordner'), appdata('verweis'), process.platform === 'win32' ? 'junction' : 'dir');
    expect((await classifyMount(root, bind(appdata('verweis')), [])).status).toBe('link');
    expect((await classifyMount(root, bind(appdata('verweis', 'x')), [])).status).toBe('missing');
  });

  it('link in the middle of a path, and a link out of dataRoot', async () => {
    const link = (target: string, at: string) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
    fs.mkdirSync(appdata('ordner', 'sub'));
    link(appdata('ordner'), appdata('verweis'));
    expect((await classifyMount(root, bind(appdata('verweis', 'sub')), [])).status).toBe('link');
    const outer = path.join(tmp, 'ausserhalb');
    fs.mkdirSync(outer);
    link(outer, appdata('raus'));
    expect((await classifyMount(root, bind(appdata('raus')), [])).status).toBe('link');
  });

  it('a mount below a share link is no link; a mount that is exactly the link stays link (QD9)', async () => {
    // Unraid's share link user/<name> → <pool>/<name>: a junction on Windows, a relative symbolic link elsewhere.
    const link = (target: string, at: string) => process.platform === 'win32'
      ? fs.symlinkSync(path.resolve(path.dirname(at), target), at, 'junction')
      : fs.symlinkSync(target, at);
    const pool = path.join(root, 'cache', 'exklusiv');
    fs.mkdirSync(path.join(pool, 'nextcloud', 'tief'), { recursive: true });
    fs.writeFileSync(path.join(pool, 'nextcloud', 'config.php'), 'x');
    const share = path.join(root, 'user', 'exklusiv');
    link(path.join('..', 'cache', 'exklusiv'), share);
    expect(await classifyMount(root, bind(path.join(share, 'nextcloud')), [])).toEqual({ status: 'readable', type: 'dir', hasTargetInside: false });
    expect(await classifyMount(root, bind(path.join(share, 'nextcloud', 'config.php')), [])).toEqual({ status: 'readable', type: 'file', hasTargetInside: false });
    expect(await containerPathToBackUp(root, path.join(share, 'nextcloud'))).toEqual({ path: path.join(share, 'nextcloud'), type: 'dir' });
    // QD9: the whole share as a mount stays a link for the overview and the run; as the parent of a place it is taken.
    expect((await classifyMount(root, bind(share), [])).status).toBe('link');
    await expect(containerPathToBackUp(root, share, undefined, [], { exactLink: 'link' })).rejects.toMatchObject({ code: 'path_not_allowed' });
    expect(await containerPathToBackUp(root, share)).toEqual({ path: share, type: 'dir' });
    // A marker on the pool and a place the caller names on the pool way: marked by either way.
    fs.writeFileSync(path.join(pool, 'nextcloud', 'tief', SKIP_MARKER), '');
    expect((await classifyMount(root, bind(path.join(share, 'nextcloud', 'tief')), [])).status).toBe('marked');
    expect((await classifyMount(root, bind(path.join(share, 'nextcloud')), [path.join(pool, 'nextcloud')])).status).toBe('marked');
    // Every other link stays a link: a further link below the share link, a link of another name, one in a share.
    fs.mkdirSync(path.join(root, 'cache', 'anders'));
    link(path.join(root, 'cache', 'anders'), path.join(pool, 'weiter'));
    link(path.join('..', 'cache', 'anders'), path.join(root, 'user', 'falsch'));
    expect((await classifyMount(root, bind(path.join(share, 'weiter')), [])).status).toBe('link');
    expect((await classifyMount(root, bind(path.join(root, 'user', 'falsch')), [])).status).toBe('link');
    await expect(containerPathToBackUp(root, path.join(root, 'user', 'falsch'))).rejects.toMatchObject({ code: 'path_not_allowed' });
  });

  it('a link loop is a link, not a throw (Linux)', async (ctx) => {
    if (process.platform === 'win32') return ctx.skip();
    fs.symlinkSync(appdata('b'), appdata('a'));
    fs.symlinkSync(appdata('a'), appdata('b'));
    expect((await classifyMount(root, bind(appdata('a')), [])).status).toBe('link');
  });

  it('a path that cannot be read now is missing, not a throw (Linux, not root)', async (ctx) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return ctx.skip();
    fs.mkdirSync(appdata('zu', 'drin'), { recursive: true });
    fs.chmodSync(appdata('zu'), 0);
    try {
      expect((await classifyMount(root, bind(appdata('zu', 'drin')), [])).status).toBe('missing');
    } finally {
      fs.chmodSync(appdata('zu'), 0o700);
    }
  });

  it('marked: a folder with the marker, and a path below it', async () => {
    fs.mkdirSync(appdata('ziel', 'tief'), { recursive: true });
    fs.writeFileSync(appdata('ziel', SKIP_MARKER), '');
    expect((await classifyMount(root, bind(appdata('ziel')), [])).status).toBe('marked');
    expect((await classifyMount(root, bind(appdata('ziel', 'tief')), [])).status).toBe('marked');
  });

  it('marked: inside a place the caller names, even without a marker file', async () => {
    expect((await classifyMount(root, bind(appdata('ordner')), [appdata()])).status).toBe('marked');
  });

  it('readable dir', async () => {
    expect(await classifyMount(root, bind(appdata('ordner')), [])).toEqual({
      status: 'readable',
      type: 'dir',
      hasTargetInside: false,
    });
  });

  it('readable file', async () => {
    expect(await classifyMount(root, bind(appdata('datei.txt')), [])).toEqual({
      status: 'readable',
      type: 'file',
      hasTargetInside: false,
    });
  });

  it('a target inside a readable path keeps it tickable with hasTargetInside', async () => {
    // Not the appdata folder itself: that one is never a path to back up (Etappe 17).
    const result = await classifyMount(root, bind(appdata('ordner')), [appdata('ordner', 'ziel')]);
    expect(result).toEqual({ status: 'readable', type: 'dir', hasTargetInside: true });
  });

  it('classifyWithoutDisk gives only the answers that need no disk', () => {
    expect(classifyWithoutDisk(root, { type: 'volume', source: 'v', destination: '/d', rw: true })).toBe('volume');
    expect(classifyWithoutDisk(root, bind('/etc/localtime'))).toBe('outside');
    expect(classifyWithoutDisk(root, bind(appdata('nirgends')))).toBeNull();
  });

  it('ticks appdata in any case', () => {
    for (const s of ['/mnt/user/appdata/x', '/mnt/cache/AppData/x', '/mnt/user/APPDATA']) expect(isAppdata(s)).toBe(true);
    expect(isAppdata('/mnt/user/appdatax/y')).toBe(false);
  });

  it('keeps every mount that is no bind, even with the same (empty) source', () => {
    const t1 = { type: 'tmpfs', source: '', destination: '/t1', rw: true };
    const t2 = { type: 'tmpfs', source: '', destination: '/t2', rw: true };
    expect(uniqueMounts([t1, t2])).toEqual([t1, t2]);
  });

  it('counts a source mounted twice once, the first wins', () => {
    const a = { ...bind('/mnt/user/a'), destination: '/1' };
    const b = { ...bind('/mnt/user/a'), destination: '/2' };
    const c = bind('/mnt/user/c');
    expect(uniqueMounts([a, b, c])).toEqual([a, c]);
  });

  it('an owner choice wins over the rule; a path without choice follows it', () => {
    expect(isTicked('/mnt/user/appdata/a', 'readable', { '/mnt/user/appdata/a': false })).toBe(false);
    expect(isTicked('/mnt/user/Medien', 'readable', { '/mnt/user/Medien': true })).toBe(true);
    expect(isTicked('/mnt/user/appdata/a', 'readable', {})).toBe(true);
    expect(isTicked('/mnt/user/Medien', 'readable', {})).toBe(false);
    expect(isTicked('/mnt/user/Medien', 'missing', {})).toBe(false);
  });

  it('a missing path stays ticked by the rule or the owner (ED18)', () => {
    expect(isTicked('/mnt/user/appdata/a', 'missing', {})).toBe(true);
    expect(isTicked('/mnt/user/appdata/a', 'missing', { '/mnt/user/appdata/a': false })).toBe(false);
    expect(isTicked('/mnt/user/Medien', 'missing', { '/mnt/user/Medien': true })).toBe(true);
  });

  it('a wanted path stays ticked when it turned into a link or a marked place (I3)', () => {
    for (const status of ['link', 'marked'] as const) {
      expect(isTicked('/mnt/user/appdata/a', status, {})).toBe(true);
      expect(isTicked('/mnt/user/Medien', status, { '/mnt/user/Medien': true })).toBe(true);
      expect(isTicked('/mnt/user/appdata/a', status, { '/mnt/user/appdata/a': false })).toBe(false);
      expect(isTicked('/mnt/user/Medien', status, {})).toBe(false);
    }
  });

  describe('the appdata folder itself (Etappe 17)', () => {
    it('is never a path to back up: on every way, in any case of its name, with or without a separator at the end', async () => {
      fs.mkdirSync(path.join(root, 'pool1', 'appdata'), { recursive: true });
      fs.mkdirSync(path.join(root, 'cache', 'AppData'), { recursive: true });
      const sources = [appdata(), path.join(root, 'pool1', 'appdata'), path.join(root, 'cache', 'AppData'), `${appdata()}${path.sep}`];
      for (const source of sources) {
        expect(classifyWithoutDisk(root, bind(source))).toBe('appdata_root');
        expect(await classifyMount(root, bind(source), [])).toEqual({ status: 'appdata_root', type: null, hasTargetInside: false });
      }
    });

    it('the name decides, no disk is asked: also a folder that is missing, and one a marked place lies in', async () => {
      expect(classifyWithoutDisk(root, bind(path.join(root, 'pool9', 'appdata')))).toBe('appdata_root');
      expect((await classifyMount(root, bind(appdata()), [appdata('unraid-backup')])).status).toBe('appdata_root');
    });

    it('a folder in it and a folder of that name deeper down stay paths as before', () => {
      expect(classifyWithoutDisk(root, bind(appdata('ordner')))).toBeNull();
      expect(classifyWithoutDisk(root, bind(path.join(root, 'user', 'system', 'appdata')))).toBeNull();
      expect(classifyWithoutDisk(root, bind(path.join(root, 'user', 'appdata2')))).toBeNull();
    });

    it('is never ticked: not by the rule of appdata, and not by a tick the owner set before', () => {
      expect(isTicked(appdata(), 'appdata_root', {})).toBe(false);
      expect(isTicked(appdata(), 'appdata_root', { [appdata()]: true })).toBe(false);
    });
  });

  it('volume, not_a_path and outside are never ticked, even with a choice', () => {
    for (const status of ['outside', 'volume', 'not_a_path'] as const) {
      expect(isTicked('/mnt/user/appdata/a', status, { '/mnt/user/appdata/a': true })).toBe(false);
    }
  });

  it('refuses the root of dataRoot itself', async () => {
    await expect(containerPathToBackUp(root, root)).rejects.toMatchObject({ code: 'path_not_allowed' });
    await expect(containerPathToBackUp(root, root + path.sep)).rejects.toBeInstanceOf(PathError);
  });

  it('containerPathToBackUp: folder, file, missing, outside, marked', async () => {
    expect(await containerPathToBackUp(root, appdata('ordner'))).toEqual({ path: appdata('ordner'), type: 'dir' });
    expect(await containerPathToBackUp(root, appdata('datei.txt'))).toEqual({ path: appdata('datei.txt'), type: 'file' });
    await expect(containerPathToBackUp(root, appdata('nein'))).rejects.toMatchObject({ code: 'path_not_found' });
    await expect(containerPathToBackUp(root, '/boot')).rejects.toMatchObject({ code: 'path_not_allowed' });
    fs.writeFileSync(appdata('ordner', SKIP_MARKER), '');
    await expect(containerPathToBackUp(root, appdata('ordner'))).rejects.toMatchObject({ code: 'path_not_allowed' });
  });

  describe('the ways of one share (marked)', () => {
    const at = (...p: string[]) => path.join(root, ...p);
    beforeEach(() => {
      for (const d of [
        'user/backup',
        'disk2/backup/x',
        'cache/backup',
        'disk2',
        'user/appdata/nextcloud',
        'disks/usb1/Sicherung',
        'disks/usb2/Sicherung',
        'user/usb1/Sicherung',
      ]) fs.mkdirSync(at(...d.split('/')), { recursive: true });
    });
    const status = async (p: string, marked: string[]) => classifyMount(root, bind(p), marked);

    it('a target below user: the same data on another way is marked', async () => {
      const marked = [at('user', 'backup')];
      expect((await status(at('disk2', 'backup', 'x'), marked)).status).toBe('marked');
      expect((await status(at('cache', 'backup'), marked)).status).toBe('marked');
      expect((await status(at('disk2'), marked)).status).toBe('marked');
      expect(await status(at('user'), marked)).toEqual({ status: 'readable', type: 'dir', hasTargetInside: true });
      expect((await status(at('user', 'appdata', 'nextcloud'), marked)).status).toBe('readable');
    });

    it('disks, remotes and addons are no ways', async () => {
      const marked = [at('disks', 'usb1', 'Sicherung')];
      expect(await status(at('disks', 'usb1'), marked)).toEqual({ status: 'readable', type: 'dir', hasTargetInside: true });
      expect((await status(at('disks', 'usb2', 'Sicherung'), marked)).status).toBe('readable');
      expect((await status(at('user', 'usb1', 'Sicherung'), marked)).status).toBe('readable');
    });

    it('markedByWay is pure and ignores a marked whole way', () => {
      const m = [at('user', 'backup')];
      expect(markedByWay(root, at('disk2', 'backup'), m)).toBe(true);
      expect(markedByWay(root, at('user', 'backup', 'y'), m)).toBe(true);
      expect(markedByWay(root, at('user'), m)).toBe(false);
      expect(markedByWay(root, at('disk2', 'andere'), m)).toBe(false);
      expect(markedByWay(root, at('disk2'), [at('user')])).toBe(false);
      expect(markedByWay(root, root, m)).toBe(false);
      expect(markedByWay(root, '/woanders/backup', m)).toBe(false);
    });

    it('containerPathToBackUp refuses (a) and (b) with marked, and keeps the old behaviour without', async () => {
      const marked = [at('user', 'backup')];
      await expect(containerPathToBackUp(root, at('disk2', 'backup', 'x'), undefined, marked)).rejects.toMatchObject({ code: 'path_not_allowed' });
      await expect(containerPathToBackUp(root, at('disk2'), undefined, marked)).rejects.toMatchObject({ code: 'path_not_allowed' });
      expect((await containerPathToBackUp(root, at('user'), undefined, marked)).type).toBe('dir');
      expect((await containerPathToBackUp(root, at('disk2', 'backup', 'x'))).type).toBe('dir');
      expect((await containerPathToBackUp(root, at('disk2'), undefined, [])).type).toBe('dir');
    });
  });
});
