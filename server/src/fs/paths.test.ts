import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  folderToBackUp,
  folderToList,
  isAppdataShare,
  isInside,
  isStick,
  listSubfolders,
  markedFolder,
  PathError,
  placeSkipMarker,
  readSubfolders,
  realFolderInside,
  resolveInside,
  setStickDir,
  SKIP_MARKER,
  writeSkipMarker,
} from './paths.ts';

const posix = process.platform !== 'win32';

describe('paths', () => {
  let tmp: string;
  let root: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-paths-'));
    root = path.join(tmp, 'root');
    fs.mkdirSync(root);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe('the stick of Unraid (Etappe 21)', () => {
    let stick: string;
    beforeEach(() => {
      stick = path.join(tmp, 'boot');
      fs.mkdirSync(path.join(stick, 'config'), { recursive: true });
      setStickDir(stick);
    });
    afterEach(() => setStickDir(null));
    const refused = (code: string) => expect.objectContaining({ code });

    it('is the one folder outside the shares, only as a whole and only when it is really mounted', async () => {
      // The mount of the templates alone makes the folder, not the stick.
      await expect(folderToBackUp(root, stick)).rejects.toEqual(refused('path_not_found'));
      fs.writeFileSync(path.join(stick, 'config', 'ident.cfg'), 'NAME="Tower"');
      await expect(folderToBackUp(root, stick)).resolves.toBe(stick);
      await expect(folderToBackUp(root, `${stick}/`)).resolves.toBe(stick);
      await expect(folderToBackUp(root, path.join(stick, 'config'))).rejects.toEqual(refused('path_not_allowed'));
      await expect(folderToBackUp(root, tmp)).rejects.toEqual(refused('path_not_allowed'));
      // A place to restore to, or a folder to list, it is not.
      await expect(folderToList(root, stick)).rejects.toEqual(refused('path_not_allowed'));
      expect(() => resolveInside(root, stick)).toThrow(PathError);
    });

    it('is refused as any folder outside while no stick is named', async () => {
      fs.writeFileSync(path.join(stick, 'bzimage'), 'x');
      setStickDir(null);
      expect(isStick(stick)).toBe(false);
      await expect(folderToBackUp(root, stick)).rejects.toEqual(refused('path_not_allowed'));
    });
  });

  it('has a PathError with code and name', () => {
    const e = new PathError('path_not_found');
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('path_not_found');
    expect(e.name).toBe('PathError');
  });

  it.each(['', 'Dokumente', '..', 'Dokumente/../..'])('stays inside for the relative part %j', (rest) => {
    const input = rest === '' ? root : path.join(root, rest);
    if (isInside(root, path.resolve(input))) expect(resolveInside(root, input)).toBe(path.resolve(input));
    else expect(() => resolveInside(root, input)).toThrow(PathError);
  });

  it('cleans a raw .. that stays inside and returns the cleaned path', () => {
    expect(resolveInside(root, [root, 'a', '..', 'b'].join(path.sep))).toBe(path.join(root, 'b'));
  });

  it('refuses a raw .. that leaves the root', () => {
    expect(() => resolveInside(root, [root, '..', 'x'].join(path.sep))).toThrow(
      expect.objectContaining({ code: 'path_not_allowed' }),
    );
  });

  it('cleans a doubled and a trailing separator', () => {
    expect(resolveInside(root, root + path.sep + path.sep + 'a')).toBe(path.join(root, 'a'));
    expect(resolveInside(root, path.join(root, 'a') + path.sep)).toBe(path.join(root, 'a'));
  });

  it.runIf(posix)('handles a raw .. in POSIX paths', () => {
    expect(() => resolveInside('/mnt/user', '/mnt/user/../user0/x')).toThrow(
      expect.objectContaining({ code: 'path_not_allowed' }),
    );
    expect(resolveInside('/mnt/user', '/mnt/user/a/../b')).toBe('/mnt/user/b');
  });

  it('refuses a sibling with the same prefix', () => {
    expect(() => resolveInside(root, root + 'x')).toThrow(expect.objectContaining({ code: 'path_not_allowed' }));
  });

  it.each(['relativ/pfad', 'a\0b', 42, null, undefined])('refuses %j', (input) => {
    expect(() => resolveInside(root, input as string)).toThrow(expect.objectContaining({ code: 'path_not_allowed' }));
  });

  it('refuses a NUL character in an otherwise good absolute path', () => {
    expect(() => resolveInside(root, path.join(root, 'a\0b'))).toThrow(
      expect.objectContaining({ code: 'path_not_allowed' }),
    );
  });

  it('lists only real direct subfolders, sorted for German', async () => {
    const made = ['Zebra', 'Äpfel', 'apfel 2', 'Fotos [alt]', '-strich'];
    if (process.platform !== 'win32') made.push('50% *neu*'); // Windows erlaubt keinen Stern im Namen
    for (const d of made) fs.mkdirSync(path.join(root, d));
    fs.writeFileSync(path.join(root, 'datei.txt'), 'x');
    fs.mkdirSync(path.join(root, 'Zebra', 'tief'));
    const names = (await listSubfolders(root, root)).map((e) => e.name);
    expect(names).not.toContain('datei.txt');
    expect(names).not.toContain('tief');
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'de')));
    expect([...names].sort()).toEqual([...made].sort());
  });

  it('includes dot folders and returns name and joined path', async () => {
    fs.mkdirSync(path.join(root, '.versteckt'));
    const list = await listSubfolders(root, root);
    expect(list).toEqual([{ name: '.versteckt', path: path.join(root, '.versteckt') }]);
  });

  it.runIf(posix)('does not list a link that leaves the root', async () => {
    fs.symlinkSync(os.tmpdir(), path.join(root, 'raus'));
    expect((await listSubfolders(root, root)).map((e) => e.name)).not.toContain('raus');
  });

  it.runIf(posix)('refuses to list through a link that leaves the root', async () => {
    fs.symlinkSync(tmp, path.join(root, 'raus'));
    await expect(listSubfolders(root, path.join(root, 'raus'))).rejects.toMatchObject({
      code: 'path_not_allowed',
    });
  });

  it('refuses to list a folder outside the root', async () => {
    await expect(listSubfolders(root, tmp)).rejects.toMatchObject({ code: 'path_not_allowed' });
  });

  it('reports a missing folder and a file', async () => {
    await expect(listSubfolders(root, path.join(root, 'fehlt'))).rejects.toMatchObject({ code: 'path_not_found' });
    fs.writeFileSync(path.join(root, 'f'), 'x');
    await expect(listSubfolders(root, path.join(root, 'f'))).rejects.toMatchObject({ code: 'path_not_found' });
  });

  // Etappe 15: the two halves of listSubfolders, each with a time limit of its own in the routes.
  it('checks a folder to list and hands back its cleaned path', async () => {
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
    expect(await folderToList(root, [root, 'a', 'b', '..'].join(path.sep))).toBe(path.join(root, 'a'));
    await expect(folderToList(root, tmp)).rejects.toMatchObject({ code: 'path_not_allowed' });
    await expect(folderToList(root, path.join(root, 'fehlt'))).rejects.toMatchObject({ code: 'path_not_found' });
  });

  it('tells how many entries a folder has when it reads the subfolders: files count too', async () => {
    for (const name of ['a', 'b']) fs.mkdirSync(path.join(root, name));
    for (const name of ['x.txt', 'y.txt', 'z.txt']) fs.writeFileSync(path.join(root, name), 'x');
    const read = vi.fn();
    expect((await readSubfolders(root, undefined, read)).map((e) => e.name)).toEqual(['a', 'b']);
    expect(read.mock.calls).toEqual([[5]]);
  });

  it('knows nested from sibling', () => {
    expect(isInside('/a/b', '/a/b')).toBe(true);
    expect(isInside('/a/b', '/a/b/c')).toBe(true);
    expect(isInside('/a/b', '/a/bc')).toBe(false);
    expect(isInside('/a/b', '/a')).toBe(false);
  });

  it('does not mistake a folder starting with two dots for a parent step', () => {
    expect(isInside('/a/b', '/a/b/..x')).toBe(true);
  });

  it.runIf(posix)('keeps Backups and backup apart', () => {
    expect(isInside('/mnt/user/Backups', '/mnt/user/backup/x')).toBe(false);
    expect(() => resolveInside('/mnt/user', '/mnt/User/x')).toThrow(PathError);
  });

  it('finds the marked folder from below', async () => {
    const a = path.join(root, 'a');
    const deep = path.join(a, 'b', 'c');
    fs.mkdirSync(deep, { recursive: true });
    expect(await markedFolder(root, deep)).toBeNull();
    writeSkipMarker(a);
    const first = fs.readFileSync(path.join(a, SKIP_MARKER), 'utf8');
    writeSkipMarker(a);
    expect(fs.readFileSync(path.join(a, SKIP_MARKER), 'utf8')).toBe(first);
    expect(await markedFolder(root, deep)).toBe(a);
    expect(await markedFolder(root, a)).toBe(a);
    expect(await markedFolder(root, path.join(a, 'gibt', 'es', 'nicht'))).toBe(a);
    expect(await markedFolder(a, root)).toBeNull();
  });

  it('finds a marker in the root itself', async () => {
    writeSkipMarker(root);
    expect(await markedFolder(root, root)).toBe(root);
  });

  it('does not look above the root', async () => {
    writeSkipMarker(tmp);
    expect(await markedFolder(root, path.join(root, 'x'))).toBeNull();
  });

  it('returns the nearest marked folder', async () => {
    const a = path.join(root, 'a');
    const b = path.join(a, 'b');
    fs.mkdirSync(b, { recursive: true });
    writeSkipMarker(a);
    writeSkipMarker(b);
    expect(await markedFolder(root, path.join(b, 'c'))).toBe(b);
  });

  it('looks for the marker without holding up the server', async () => {
    const lstatSync = vi.spyOn(fs, 'lstatSync');
    const found = markedFolder(root, path.join(root, 'x'));
    expect(found).toBeInstanceOf(Promise);
    expect(await found).toBeNull();
    expect(lstatSync).not.toHaveBeenCalled();
  });

  it('keeps synchronous file access off the request paths and out of the run', () => {
    // writeSkipMarker stays synchronous on purpose; everything else in these files must not block.
    const source = (file: string) => fs.readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
    const own = source('./paths.ts');
    const start = own.indexOf('export function writeSkipMarker');
    const end = own.indexOf('\n}\n', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const files: Record<string, string> = {
      'fs/paths.ts without writeSkipMarker': own.slice(0, start) + own.slice(end + 3),
      'overview/real.ts': source('../overview/real.ts'),
      'http/item-routes.ts': source('../http/item-routes.ts'),
      'runs/runner.ts': source('../runs/runner.ts'),
      'targets/service.ts': source('../targets/service.ts'),
      'fs/share-link.ts': source('./share-link.ts'),
    };
    // writeSkipMarker blocks as well: only the start-up in main.ts may call it.
    for (const [name, text] of Object.entries(files)) {
      expect(text.match(/\w*Sync\(|\bwriteSkipMarker\(/g) ?? [], name).toEqual([]);
    }
  });

  it('places the marker without holding up the server, and keeps an existing one', async () => {
    const writeFileSync = vi.spyOn(fs, 'writeFileSync');
    const placed = placeSkipMarker(root);
    expect(placed).toBeInstanceOf(Promise);
    await placed;
    expect(writeFileSync).not.toHaveBeenCalled();
    const file = path.join(root, SKIP_MARKER);
    expect(fs.readFileSync(file, 'utf8')).toBe(
      'Dieser Ordner gehört zu Backup Butler und wird nie mitgesichert. Bitte nicht löschen.\n' +
      'This folder belongs to Backup Butler and is never backed up. Please do not delete it.\n',
    );
    fs.writeFileSync(file, 'eigener Text');
    await placeSkipMarker(root);
    expect(fs.readFileSync(file, 'utf8')).toBe('eigener Text');
    await expect(placeSkipMarker(path.join(root, 'gibt', 'es', 'nicht'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('isAppdataShare (Etappe 17)', () => {
    it('is the folder appdata directly below the shares, in any case of its name, and nothing else', () => {
      const shares = path.resolve('irgendwo', 'user');
      expect(isAppdataShare(shares, path.join(shares, 'appdata'))).toBe(true);
      expect(isAppdataShare(shares, `${path.join(shares, 'AppData')}${path.sep}`)).toBe(true);
      expect(isAppdataShare(shares, path.join(shares, 'Fotos', '..', 'APPDATA'))).toBe(true);
      expect(isAppdataShare(shares, path.join(shares, 'appdata', 'plex'))).toBe(false);
      expect(isAppdataShare(shares, path.join(shares, 'Dokumente', 'appdata'))).toBe(false);
      expect(isAppdataShare(shares, path.join(shares, 'appdata2'))).toBe(false);
      expect(isAppdataShare(shares, shares)).toBe(false);
      expect(isAppdataShare(shares, path.resolve('irgendwo', 'appdata'))).toBe(false);
    });
  });

  describe('folderToBackUp', () => {
    /** A folder below the root, made with its parents. */
    const made = (...parts: string[]): string => {
      const dir = path.join(root, ...parts);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };

    it('takes an existing folder below the root and returns the cleaned path', async () => {
      const docs = made('Dokumente', 'Steuer');
      expect(await folderToBackUp(root, docs)).toBe(docs);
      expect(await folderToBackUp(root, docs + path.sep)).toBe(docs);
      expect(await folderToBackUp(root, [root, 'Dokumente', 'x', '..', 'Steuer'].join(path.sep))).toBe(docs);
      expect(await folderToBackUp(root, path.join(root, 'Dokumente'))).toBe(path.join(root, 'Dokumente'));
    });

    it('refuses the root itself, however it is written', async () => {
      made('a');
      for (const input of [root, root + path.sep, [root, 'a', '..'].join(path.sep)]) {
        await expect(folderToBackUp(root, input), input).rejects.toMatchObject({ code: 'path_not_allowed' });
      }
    });

    it('reports a missing folder and a file as not found', async () => {
      await expect(folderToBackUp(root, path.join(root, 'fehlt'))).rejects.toMatchObject({ code: 'path_not_found' });
      fs.writeFileSync(path.join(root, 'datei'), 'x');
      await expect(folderToBackUp(root, path.join(root, 'datei'))).rejects.toMatchObject({ code: 'path_not_found' });
    });

    it('refuses a folder outside the root, a relative path and a NUL character', async () => {
      for (const input of [tmp, path.join(root, '..', 'x'), 'Dokumente', path.join(root, 'a\0b')]) {
        await expect(folderToBackUp(root, input), input).rejects.toMatchObject({ code: 'path_not_allowed' });
      }
    });

    // Junctions on Windows (no admin rights needed), symbolic links elsewhere: the type is ignored there.
    it('refuses a linked folder, also when the link leads to an allowed folder', async () => {
      const real = made('Echt');
      fs.symlinkSync(real, path.join(root, 'Verweis'), 'junction');
      await expect(folderToBackUp(root, path.join(root, 'Verweis'))).rejects.toMatchObject({ code: 'path_not_allowed' });
      expect(await folderToBackUp(root, real)).toBe(real);
    });

    it('refuses a folder reached through a link in a folder above it', async () => {
      made('Anders', 'Dokumente');
      made('Ebene');
      fs.symlinkSync(path.join(root, 'Anders'), path.join(root, 'Ebene', 'weiter'), 'junction');
      fs.symlinkSync(root, path.join(root, 'Ebene', 'zurueck'), 'junction');
      for (const input of [
        path.join(root, 'Ebene', 'weiter', 'Dokumente'),
        path.join(root, 'Ebene', 'zurueck', 'Anders', 'Dokumente'),
        path.join(root, 'Ebene', 'zurueck'),
      ]) {
        await expect(folderToBackUp(root, input), input).rejects.toMatchObject({ code: 'path_not_allowed' });
      }
    });

    it('refuses a marked folder and a folder below one', async () => {
      const target = made('Backups', 'ziel');
      const below = made('Backups', 'ziel', 'innen', 'tief');
      writeSkipMarker(target);
      await expect(folderToBackUp(root, target)).rejects.toMatchObject({ code: 'path_not_allowed' });
      await expect(folderToBackUp(root, below)).rejects.toMatchObject({ code: 'path_not_allowed' });
      expect(await folderToBackUp(root, path.join(root, 'Backups'))).toBe(path.join(root, 'Backups'));
    });

    it('refuses a folder below a marked one that a link above it hides', async () => {
      const hidden = made('Backups', 'innen', 'tief');
      writeSkipMarker(path.join(root, 'Backups'));
      made('Ebene');
      fs.symlinkSync(path.join(root, 'Backups', 'innen'), path.join(root, 'Ebene', 'y'), 'junction');
      await expect(folderToBackUp(root, path.join(root, 'Ebene', 'y', 'tief'))).rejects.toMatchObject({ code: 'path_not_allowed' });
      await expect(folderToBackUp(root, hidden)).rejects.toMatchObject({ code: 'path_not_allowed' });
    });

    it('takes the real path of the root when the caller has it', async () => {
      const docs = made('Dokumente');
      const realpath = vi.spyOn(fsp, 'realpath');
      expect(await folderToBackUp(root, docs, Promise.resolve(fs.realpathSync(root)))).toBe(docs);
      expect(realpath.mock.calls.map(([p]) => p)).toEqual([docs]);
    });
  });

  // Etappe 8 (Design 3.3, 3.4): the share link of Unraid, <data>/user/<name> → <data>/<pool>/<name>. A junction on
  // Windows (no rights needed there), a symbolic link with a relative target elsewhere, as Unraid may write it.
  describe('share links of Unraid', () => {
    let mnt: string;
    let user: string;

    const link = (target: string, at: string): void => {
      if (process.platform === 'win32') fs.symlinkSync(path.resolve(path.dirname(at), target), at, 'junction');
      else fs.symlinkSync(target, at);
    };
    const under = (...parts: string[]): string => {
      const dir = path.join(mnt, ...parts);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };

    beforeEach(() => {
      mnt = path.join(fs.realpathSync(tmp), 'mnt');
      user = under('user');
      under('user', 'Dokumente');
      under('cache', 'exklusiv', 'Ordner', 'tief');
      fs.writeFileSync(path.join(mnt, 'cache', 'exklusiv', 'Notiz.txt'), 'x');
      link(path.join('..', 'cache', 'exklusiv'), path.join(user, 'exklusiv'));
    });

    it('listSubfolders with sharesRoot lists a share link like a folder; in the data root user stays a folder', async () => {
      under('cache', 'anderes');
      link(path.join('..', 'cache', 'anderes'), path.join(user, 'fremd'));
      const shares = await listSubfolders(user, user, user);
      expect(shares).toEqual([
        { name: 'Dokumente', path: path.join(user, 'Dokumente') },
        { name: 'exklusiv', path: path.join(user, 'exklusiv') },
      ]);
      // Without sharesRoot, as before: no link at all.
      expect((await listSubfolders(user, user)).map((e) => e.name)).toEqual(['Dokumente']);
      // In the data root (the dialog of the targets) user is a folder, and below it the same list.
      expect((await listSubfolders(mnt, mnt, user)).map((e) => e.name)).toEqual(['cache', 'user']);
      expect(await listSubfolders(mnt, user, user)).toEqual(shares);
      // Behind the link: its real subfolders, under the written path.
      expect(await listSubfolders(user, path.join(user, 'exklusiv'), user)).toEqual([
        { name: 'Ordner', path: path.join(user, 'exklusiv', 'Ordner') },
      ]);
      expect(await listSubfolders(user, path.join(user, 'exklusiv', 'Ordner'), user)).toEqual([
        { name: 'tief', path: path.join(user, 'exklusiv', 'Ordner', 'tief') },
      ]);
      // Without sharesRoot the folder behind the link lies outside the root, as before.
      await expect(listSubfolders(user, path.join(user, 'exklusiv'))).rejects.toMatchObject({ code: 'path_not_allowed' });
      // Another link behind the share link, and a link that is no share link: refused as before.
      link(path.join(mnt, 'cache', 'anderes'), path.join(mnt, 'cache', 'exklusiv', 'weiter'));
      await expect(listSubfolders(user, path.join(user, 'exklusiv', 'weiter'), user)).rejects.toMatchObject({ code: 'path_not_allowed' });
      await expect(listSubfolders(user, path.join(user, 'fremd'), user)).rejects.toMatchObject({ code: 'path_not_allowed' });
      expect((await listSubfolders(user, path.join(user, 'exklusiv'), user)).map((e) => e.name)).toEqual(['Ordner']);
    });

    it('folderToBackUp takes the share link and a folder below it and returns the written path', async () => {
      expect(await folderToBackUp(user, path.join(user, 'exklusiv'))).toBe(path.join(user, 'exklusiv'));
      expect(await folderToBackUp(user, path.join(user, 'exklusiv') + path.sep)).toBe(path.join(user, 'exklusiv'));
      expect(await folderToBackUp(user, path.join(user, 'exklusiv', 'Ordner', 'tief'))).toBe(path.join(user, 'exklusiv', 'Ordner', 'tief'));
      await expect(folderToBackUp(user, path.join(user, 'exklusiv', 'fehlt'))).rejects.toMatchObject({ code: 'path_not_found' });
      await expect(folderToBackUp(user, path.join(user, 'exklusiv', 'Notiz.txt'))).rejects.toMatchObject({ code: 'path_not_found' });
      // A marker on the pool, above or at the folder: refused by either way.
      writeSkipMarker(path.join(mnt, 'cache', 'exklusiv', 'Ordner'));
      await expect(folderToBackUp(user, path.join(user, 'exklusiv', 'Ordner', 'tief'))).rejects.toMatchObject({ code: 'path_not_allowed' });
      expect(await folderToBackUp(user, path.join(user, 'exklusiv'))).toBe(path.join(user, 'exklusiv'));
      writeSkipMarker(path.join(mnt, 'cache'));
      await expect(folderToBackUp(user, path.join(user, 'exklusiv'))).rejects.toMatchObject({ code: 'path_not_allowed' });
    });

    it('folderToBackUp refuses every other link as before', async () => {
      under('cache', 'anderes');
      under('disks', 'fremd');
      const outside = path.join(tmp, 'aussen', 'raus');
      fs.mkdirSync(outside, { recursive: true });
      link(path.join('..', 'cache', 'anderes'), path.join(user, 'falscher-name'));
      link(path.join('..', 'disks', 'fremd'), path.join(user, 'fremd'));
      link(outside, path.join(user, 'raus'));
      link(path.join(mnt, 'cache', 'anderes'), path.join(user, 'Dokumente', 'anderes'));
      link(path.join(mnt, 'cache', 'anderes'), path.join(mnt, 'cache', 'exklusiv', 'weiter'));
      for (const input of [
        path.join(user, 'falscher-name'),
        path.join(user, 'fremd'),
        path.join(user, 'raus'),
        path.join(user, 'Dokumente', 'anderes'),
        path.join(user, 'exklusiv', 'weiter'),
      ]) {
        await expect(folderToBackUp(user, input), input).rejects.toMatchObject({ code: 'path_not_allowed' });
      }
    });
  });

  it('writes one German line with a line break and keeps an existing file', () => {
    writeSkipMarker(root);
    const file = path.join(root, SKIP_MARKER);
    expect(fs.readFileSync(file, 'utf8')).toBe(
      'Dieser Ordner gehört zu Backup Butler und wird nie mitgesichert. Bitte nicht löschen.\n' +
      'This folder belongs to Backup Butler and is never backed up. Please do not delete it.\n',
    );
    fs.writeFileSync(file, 'eigener Text');
    writeSkipMarker(root);
    expect(fs.readFileSync(file, 'utf8')).toBe('eigener Text');
  });

  it('throws when the marker cannot be created', () => {
    expect(() => writeSkipMarker(path.join(root, 'gibt', 'es', 'nicht'))).toThrow();
  });

  describe('realFolderInside', () => {
    it('returns the cleaned text path of an existing folder', async () => {
      fs.mkdirSync(path.join(root, 'a'));
      expect(await realFolderInside(root, path.join(root, 'a'))).toBe(path.join(root, 'a'));
      expect(await realFolderInside(root, [root, 'a', '..', 'a'].join(path.sep))).toBe(path.join(root, 'a'));
    });

    it('reports a missing folder and a file', async () => {
      await expect(realFolderInside(root, path.join(root, 'fehlt'))).rejects.toMatchObject({ code: 'path_not_found' });
      fs.writeFileSync(path.join(root, 'f'), 'x');
      await expect(realFolderInside(root, path.join(root, 'f'))).rejects.toMatchObject({ code: 'path_not_found' });
    });

    it.each(['outside', 'relativ/pfad', 42])('refuses %j', async (kind) => {
      const input = kind === 'outside' ? tmp : (kind as string);
      await expect(realFolderInside(root, input)).rejects.toMatchObject({ code: 'path_not_allowed' });
    });

    it.runIf(posix)('refuses a link that leaves the root and a folder below it', async () => {
      const outside = path.join(tmp, 'aussen');
      fs.mkdirSync(path.join(outside, 'x'), { recursive: true });
      fs.symlinkSync(outside, path.join(root, 'raus'));
      await expect(realFolderInside(root, path.join(root, 'raus'))).rejects.toMatchObject({ code: 'path_not_allowed' });
      await expect(realFolderInside(root, path.join(root, 'raus', 'x'))).rejects.toMatchObject({ code: 'path_not_allowed' });
    });

    it.runIf(posix)('accepts a link to a folder inside the root and returns the text path', async () => {
      fs.mkdirSync(path.join(root, 'ziel'));
      fs.symlinkSync(path.join(root, 'ziel'), path.join(root, 'innen'));
      expect(await realFolderInside(root, path.join(root, 'innen'))).toBe(path.join(root, 'innen'));
    });
  });
});
