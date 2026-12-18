import type { Dirent } from 'node:fs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as dirents from '../../server/src/fs/dirents.ts';
import { PathError } from '../../server/src/fs/paths.ts';
import { TimeLimitError, uniformLimits } from '../../server/src/limits.ts';
import { browsePc } from './pc-browse.ts';

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: C:\\Windows\\geheim`), { code });

/** A directory entry as readDirents gives it. */
const dir = (name: string): Dirent => ({ name, isDirectory: () => true }) as unknown as Dirent;

afterEach(() => {
  vi.restoreAllMocks();
});

/** A file system that has only these folders; other looks answer ENOENT. */
function fakeFileSystem(folders: Record<string, string[]>): void {
  vi.spyOn(fsp, 'stat').mockImplementation(async (p) => {
    if (String(p) in folders) return { isDirectory: () => true } as unknown as fs.Stats;
    throw errno('ENOENT');
  });
  vi.spyOn(dirents, 'readDirents').mockImplementation(async (p) => {
    const names = folders[p];
    if (names === undefined) throw errno('ENOENT');
    return names.map(dir);
  });
}

describe('browsePc', () => {
  it('lists the user folder and the drives at the top', async () => {
    fakeFileSystem({ 'C:\\': [], 'D:\\': [], 'Z:\\': [] });
    const listing = await browsePc(undefined, { home: 'C:\\Users\\Anna', user: 'Anna', platform: 'win32' });
    expect(listing.root).toBe('pc');
    expect(listing.parent).toBeNull();
    expect(listing.entries).toEqual([
      { name: 'Anna', path: 'C:\\Users\\Anna' },
      { name: 'C:\\', path: 'C:\\' },
      { name: 'D:\\', path: 'D:\\' },
      { name: 'Z:\\', path: 'Z:\\' },
    ]);
  });

  it('answers the top list for an empty path as for none, and refuses a path of only spaces', async () => {
    fakeFileSystem({ 'C:\\': [] });
    const env = { home: 'C:\\Users\\Anna', user: 'Anna', platform: 'win32' as const };
    expect(await browsePc('', env)).toEqual(await browsePc(undefined, env));
    await expect(browsePc('   ', env)).rejects.toMatchObject({ code: 'path_not_allowed' });
  });

  it('lists the mounted disks and the root on macOS and on Linux', async () => {
    fakeFileSystem({
      '/Volumes': ['Stick', 'Time Machine'],
      '/media/anna': ['USB'],
      '/run/media/anna': ['Karte'],
      '/mnt': ['daten'],
    });
    const mac = await browsePc(undefined, { home: '/Users/anna', user: 'anna', platform: 'darwin' });
    expect(mac.entries.map((e) => e.path)).toEqual(['/Users/anna', '/Volumes/Stick', '/Volumes/Time Machine', '/']);
    expect(mac.entries[0]!.name).toBe('anna');
    const linux = await browsePc(undefined, { home: '/home/anna', user: 'anna', platform: 'linux' });
    expect(linux.entries.map((e) => e.path)).toEqual(
      ['/home/anna', '/media/anna/USB', '/run/media/anna/Karte', '/mnt/daten', '/'],
    );
    // a user name that is a path leads to no folder
    const odd = await browsePc(undefined, { home: '/home/x', user: '../..', platform: 'linux' });
    expect(odd.entries.map((e) => e.path)).toEqual(['/home/x', '/mnt/daten', '/']);
  });

  it('leaves out a drive that does not answer in time and still lists the others', async () => {
    vi.spyOn(fsp, 'stat').mockImplementation((p) => {
      if (String(p) === 'E:\\') return new Promise(() => undefined);
      if (String(p) === 'C:\\') return Promise.resolve({ isDirectory: () => true } as unknown as fs.Stats);
      return Promise.reject(errno('ENOENT'));
    });
    const listing = await browsePc(undefined, { home: 'C:\\Users\\Anna', user: 'Anna', platform: 'win32' }, uniformLimits(40));
    expect(listing.entries.map((e) => e.path)).toEqual(['C:\\Users\\Anna', 'C:\\']);
  });

  it('answers path_not_allowed for a folder it may not read', async () => {
    const real = fs.realpathSync(os.tmpdir());
    for (const code of ['EPERM', 'EACCES']) {
      const spy = vi.spyOn(dirents, 'readDirents').mockRejectedValue(errno(code));
      let caught: unknown;
      try {
        await browsePc(real, { home: real, user: 'x', platform: process.platform });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PathError);
      expect((caught as PathError).code).toBe('path_not_allowed');
      expect((caught as PathError).message).toBe('path_not_allowed');
      spy.mockRestore();
    }
  });

  it('lists the real subfolders of a folder with the folder above, and null at a root', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-pc-browse-')));
    try {
      fs.mkdirSync(path.join(base, 'b'));
      fs.mkdirSync(path.join(base, 'a'));
      fs.writeFileSync(path.join(base, 'datei.txt'), 'x');
      const env = { home: base, user: 'x', platform: process.platform };
      const listing = await browsePc(base, env);
      expect(listing).toEqual({
        root: 'pc', path: base, parent: path.dirname(base),
        entries: [{ name: 'a', path: path.join(base, 'a') }, { name: 'b', path: path.join(base, 'b') }],
      });
      const top = path.parse(base).root;
      expect((await browsePc(top, env)).parent).toBeNull();
      await expect(browsePc(path.join(base, 'fehlt'), env)).rejects.toMatchObject({ code: 'path_not_found' });
      await expect(browsePc(path.join(base, 'datei.txt'), env)).rejects.toMatchObject({ code: 'path_not_found' });
      await expect(browsePc('relativ', env)).rejects.toMatchObject({ code: 'path_not_allowed' });
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('ends as the time limit when the disk does not answer', async () => {
    vi.spyOn(fsp, 'realpath').mockImplementation(() => new Promise(() => undefined));
    const env = { home: '/h', user: 'x', platform: 'linux' as const };
    await expect(browsePc('/mnt/usb', env, uniformLimits(30))).rejects.toBeInstanceOf(TimeLimitError);
  });

  // As in the app: the check of a folder has the limit of a file access, reading its entries a longer one of its own.
  // Since the kinds of the entries are asked in the background, a limit can strike there at all; with the short one a
  // big folder on a slow drive would end as an error where it only took long before.
  it('gives the entries of a folder their own, longer limit', async () => {
    const real = fs.realpathSync(os.tmpdir());
    vi.spyOn(dirents, 'readDirents').mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve([dir('a')]), 300)),
    );
    const limits = { ...uniformLimits(60), folderListMs: 5_000 };
    const listing = await browsePc(real, { home: real, user: 'x', platform: process.platform }, limits);
    expect(listing.entries).toEqual([{ name: 'a', path: path.join(real, 'a') }]);
  });

  it('gives up on the entries of a folder after their own limit, not after the limit of a file access', { timeout: 2_000 }, async () => {
    const real = fs.realpathSync(os.tmpdir());
    vi.spyOn(dirents, 'readDirents').mockImplementation(() => new Promise(() => undefined));
    const limits = { ...uniformLimits(30_000), folderListMs: 60 };
    await expect(browsePc(real, { home: real, user: 'x', platform: process.platform }, limits)).rejects.toBeInstanceOf(TimeLimitError);
  });

  it('gives up on the check of a folder after the limit of a file access', { timeout: 2_000 }, async () => {
    vi.spyOn(fsp, 'realpath').mockImplementation(() => new Promise(() => undefined));
    const env = { home: '/h', user: 'x', platform: 'linux' as const };
    const limits = { ...uniformLimits(60), folderListMs: 30_000 };
    await expect(browsePc('/mnt/usb', env, limits)).rejects.toBeInstanceOf(TimeLimitError);
  });
});
