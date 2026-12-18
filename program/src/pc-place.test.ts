import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SKIP_MARKER } from '../../server/src/fs/paths.ts';
import { limitSignal, TimeLimitError } from '../../server/src/limits.ts';
import { DestinationError } from '../../server/src/restore/destination.ts';
import { isInsidePc, pcPlaces } from './pc-place.ts';

let base: string;
/** The opened target's folder, the folder of a restore, a marked folder. */
let target: string;
let free: string;

const signal = (): AbortSignal => new AbortController().signal;

function mark(dir: string): void {
  fs.writeFileSync(path.join(dir, SKIP_MARKER), 'x');
}

/** What a rejected promise carried: the code of a DestinationError. */
async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(DestinationError);
    return (err as DestinationError).code;
  }
  throw new Error('did not reject');
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-pc-place-')));
  target = path.join(base, 'Ziel');
  free = path.join(base, 'Frei');
  fs.mkdirSync(path.join(target, 'unten'), { recursive: true });
  fs.mkdirSync(free);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('pcPlaces', () => {
  it('takes a folder anywhere on the PC but not inside the opened target or a marked folder', async () => {
    const places = pcPlaces({ localFolder: target, refuse: true });
    // anywhere else: the real path comes back
    expect(await places.folderParent(free, signal())).toBe(free);
    // the target itself and below it, also written with a trailing separator or a detour
    expect(await codeOf(places.folderParent(target, signal()))).toBe('folder_in_target');
    expect(await codeOf(places.folderParent(path.join(target, 'unten'), signal()))).toBe('folder_in_target');
    const detour = free + path.sep + '..' + path.sep + 'Ziel' + path.sep + 'unten';
    expect(await codeOf(places.folderParent(detour, signal()))).toBe('folder_in_target');
    expect(await codeOf(places.folderParent(target + path.sep, signal()))).toBe('folder_in_target');
    expect(await codeOf(places.folderParent(path.join(target, 'unten') + path.sep, signal()))).toBe('folder_in_target');
    expect(await places.folderParent(free + path.sep, signal())).toBe(free);
    // a marked folder and below one
    const marked = path.join(base, 'Markiert');
    fs.mkdirSync(path.join(marked, 'kind'), { recursive: true });
    mark(marked);
    expect(await codeOf(places.folderParent(marked, signal()))).toBe('folder_in_target');
    expect(await codeOf(places.folderParent(path.join(marked, 'kind'), signal()))).toBe('folder_in_target');
    // a target that is no folder: only the marker counts
    const noFolder = pcPlaces({ localFolder: null, refuse: true });
    expect(await noFolder.folderParent(target, signal())).toBe(target);
  });

  it('refuses a folder that holds what a restic target holds, and every folder below it, under any name', async () => {
    // A target reached under another name (another spelling of the server, a share mounted as a drive, a copy without
    // the marker): the program does not know it as the opened one, but it holds config, keys, snapshots and data.
    const other = path.join(base, 'Andere Freigabe', 'backup');
    for (const name of ['keys', 'snapshots', 'data', path.join('data', '00')]) fs.mkdirSync(path.join(other, name), { recursive: true });
    fs.writeFileSync(path.join(other, 'config'), 'x');
    const places = pcPlaces({ localFolder: target, refuse: true });
    expect(await codeOf(places.folderParent(other, signal()))).toBe('folder_in_target');
    expect(await codeOf(places.folderParent(path.join(other, 'data', '00'), signal()))).toBe('folder_in_target');
    // Without an opened folder target too.
    expect(await codeOf(pcPlaces({ localFolder: null, refuse: true }).folderParent(path.join(other, 'keys'), signal()))).toBe('folder_in_target');
    // Only some of the four names: an ordinary folder.
    const some = path.join(base, 'Projekt');
    for (const name of ['data', 'keys']) fs.mkdirSync(path.join(some, name), { recursive: true });
    fs.writeFileSync(path.join(some, 'config'), 'x');
    expect(await places.folderParent(some, signal())).toBe(some);
    expect(await places.folderParent(path.join(some, 'data'), signal())).toBe(path.join(some, 'data'));
  });

  it('refuses a file, a missing folder, a relative path and the old place', async () => {
    const places = pcPlaces({ localFolder: null, refuse: true });
    fs.writeFileSync(path.join(free, 'datei.txt'), 'x');
    expect(await codeOf(places.folderParent(path.join(free, 'datei.txt'), signal()))).toBe('path_not_found');
    expect(await codeOf(places.folderParent(path.join(free, 'gibt-es-nicht'), signal()))).toBe('path_not_found');
    expect(await codeOf(places.folderParent(path.join(free, 'datei.txt', 'x'), signal()))).toBe('path_not_found');
    expect(await codeOf(places.folderParent('Frei', signal()))).toBe('path_not_allowed');
    expect(await codeOf(places.folderParent(free + '\0', signal()))).toBe('path_not_allowed');
    expect(await codeOf(places.original(free, signal()))).toBe('restore_place_not_allowed');
  });

  it('answers path_not_allowed when the system refuses to look, and no message carries the path', async () => {
    const places = pcPlaces({ localFolder: null, refuse: true });
    for (const code of ['EPERM', 'EACCES']) {
      const spy = vi.spyOn(fsp, 'stat').mockRejectedValue(Object.assign(new Error(`${code}: ${free}`), { code }));
      let caught: unknown;
      try {
        await places.folderParent(free, signal());
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DestinationError);
      expect((caught as DestinationError).code).toBe('path_not_allowed');
      expect((caught as DestinationError).message).toBe('path_not_allowed');
      spy.mockRestore();
    }
  });

  it('refuses the place when the target folder cannot be resolved, but compares by text when it is gone', async () => {
    const original = fsp.realpath.bind(fsp);
    const failing = (code: string) => vi.spyOn(fsp, 'realpath').mockImplementation((async (p: string) => {
      if (p === target) throw Object.assign(new Error(code), { code });
      return original(p);
    }) as never);
    const places = pcPlaces({ localFolder: target, refuse: true });
    for (const code of ['EACCES', 'EPERM', 'EIO']) {
      const spy = failing(code);
      expect(await codeOf(places.folderParent(free, signal()))).toBe('path_not_allowed');
      spy.mockRestore();
    }
    for (const code of ['ENOENT', 'ENOTDIR']) {
      const spy = failing(code);
      expect(await places.folderParent(free, signal())).toBe(free);
      expect(await codeOf(places.folderParent(path.join(target, 'unten'), signal()))).toBe('folder_in_target');
      spy.mockRestore();
    }
  });

  it('ends as the limit of its signal when the disk does not answer', async () => {
    vi.spyOn(fsp, 'realpath').mockImplementation(() => new Promise(() => undefined));
    const places = pcPlaces({ localFolder: null, refuse: true });
    await expect(places.folderParent(free, limitSignal(30))).rejects.toBeInstanceOf(TimeLimitError);
  });

  it('checks the folder on the PC again right before restic and writes nothing when it became a link or a target', async () => {
    const places = pcPlaces({ localFolder: target, refuse: false });
    const parent = path.join(base, 'Wahl');
    fs.mkdirSync(parent);
    expect(await places.folderParent(parent, signal())).toBe(parent);

    // 1. the folder became marked (a target made there meanwhile)
    mark(parent);
    expect(await codeOf(places.folderParent(parent, signal()))).toBe('folder_in_target');
    fs.rmSync(path.join(parent, SKIP_MARKER));
    expect(await places.folderParent(parent, signal())).toBe(parent);

    // 2. the folder was replaced by a junction (a link on Linux) to the target: the real path leads into it
    fs.rmSync(parent, { recursive: true });
    await fsp.symlink(target, parent, 'junction');
    const before = fs.readdirSync(target).sort();
    expect(await codeOf(places.folderParent(parent, signal()))).toBe('folder_in_target');
    expect(fs.readdirSync(target).sort()).toEqual(before);

    // 3. a junction below a folder that is fine leads into the target as well
    const outer = path.join(base, 'Aussen');
    fs.mkdirSync(outer);
    await fsp.symlink(path.join(target, 'unten'), path.join(outer, 'tuer'), 'junction');
    expect(await codeOf(places.folderParent(path.join(outer, 'tuer'), signal()))).toBe('folder_in_target');

    // 4. a junction to a free folder is fine, and the answer is the real path
    const harmless = path.join(base, 'Harmlos');
    await fsp.symlink(free, harmless, 'junction');
    expect(await places.folderParent(harmless, signal())).toBe(free);

    // 5. a junction to a marked folder
    const marked = path.join(base, 'Markiert');
    fs.mkdirSync(marked);
    mark(marked);
    const viaLink = path.join(base, 'ZumMarkierten');
    await fsp.symlink(marked, viaLink, 'junction');
    expect(await codeOf(places.folderParent(viaLink, signal()))).toBe('folder_in_target');
  });

  describe.skipIf(process.platform !== 'linux')('symbolic links (Verknüpfungen ohne Adminrechte nur unter Linux)', () => {
    it('resolves a relative link and a link in the middle of the path before it compares', async () => {
      const places = pcPlaces({ localFolder: target, refuse: true });
      await fsp.symlink(path.join('Ziel', 'unten'), path.join(base, 'kurz'), 'dir');
      expect(await codeOf(places.folderParent(path.join(base, 'kurz'), signal()))).toBe('folder_in_target');
      // a relative link counts from the link's own folder: Frei/mitte → ../Ziel
      await fsp.symlink(path.join('..', 'Ziel'), path.join(free, 'mitte'), 'dir');
      fs.mkdirSync(path.join(target, 'x'));
      // a link in the middle of the path: .../Frei/mitte/x is really .../Ziel/x
      expect(await codeOf(places.folderParent(path.join(free, 'mitte', 'x'), signal()))).toBe('folder_in_target');
      // a link as the target's folder itself
      const linked = pcPlaces({ localFolder: path.join(free, 'mitte'), refuse: true });
      expect(await codeOf(linked.folderParent(path.join(target, 'x'), signal()))).toBe('folder_in_target');
    });

    it('compares paths exactly: a folder that differs only in case is another folder', async () => {
      const places = pcPlaces({ localFolder: target, refuse: true });
      fs.mkdirSync(path.join(base, 'ziel'));
      expect(await places.folderParent(path.join(base, 'ziel'), signal())).toBe(path.join(base, 'ziel'));
    });
  });
});

describe('isInsidePc', () => {
  it('compares Windows paths without regard to case and to the kind of slash, with drives', () => {
    expect(isInsidePc('C:\\Ziel', 'c:/ziel/Unten', 'win32')).toBe(true);
    expect(isInsidePc('C:\\Ziel', 'C:\\ZIEL', 'win32')).toBe(true);
    expect(isInsidePc('C:\\Ziel', 'C:\\Ziel2', 'win32')).toBe(false);
    expect(isInsidePc('C:\\Ziel', 'D:\\Ziel', 'win32')).toBe(false);
    expect(isInsidePc('C:\\Ziel\\Unten', 'C:\\Ziel', 'win32')).toBe(false);
    expect(isInsidePc('C:\\Ziel', 'C:\\Ziel\\..\\Anders', 'win32')).toBe(false);
  });

  it('compares UNC paths by server and share', () => {
    expect(isInsidePc('\\\\Server\\Share\\Ziel', '//server/share/ziel/a', 'win32')).toBe(true);
    expect(isInsidePc('\\\\server\\share', '\\\\server\\share\\a\\b', 'win32')).toBe(true);
    expect(isInsidePc('\\\\server\\share\\Ziel', '\\\\server\\other\\Ziel', 'win32')).toBe(false);
    expect(isInsidePc('\\\\server\\share\\Ziel', '\\\\server2\\share\\Ziel', 'win32')).toBe(false);
  });

  it('is case-blind on macOS and exact on Linux', () => {
    expect(isInsidePc('/Users/a/Ziel', '/users/A/ziel/x', 'darwin')).toBe(true);
    expect(isInsidePc('/mnt/Ziel', '/mnt/ziel/x', 'linux')).toBe(false);
    expect(isInsidePc('/mnt/Ziel', '/mnt/Ziel/x', 'linux')).toBe(true);
    expect(isInsidePc('/mnt/Ziel', '/mnt/Ziel2', 'linux')).toBe(false);
    expect(isInsidePc('/', '/mnt', 'linux')).toBe(true);
  });
});
