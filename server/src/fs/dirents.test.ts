import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readDirents } from './dirents.ts';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-dirents-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('readDirents', () => {
  it('names every entry of a folder with its kind: folder, file, link', async () => {
    fs.mkdirSync(path.join(root, 'Ordner'));
    fs.writeFileSync(path.join(root, 'datei.txt'), 'x');
    // A junction on Windows, a symbolic link elsewhere (the type is ignored there).
    fs.symlinkSync(path.join(root, 'Ordner'), path.join(root, 'Verweis'), 'junction');
    const entries = await readDirents(root);
    const kinds = entries
      .map((e) => [e.name, e.isDirectory() ? 'folder' : e.isSymbolicLink() ? 'link' : e.isFile() ? 'file' : 'other'])
      .sort((a, b) => a[0]!.localeCompare(b[0]!));
    expect(kinds).toEqual([['datei.txt', 'file'], ['Ordner', 'folder'], ['Verweis', 'link']]);
  });

  it('answers an empty folder with no entries', async () => {
    expect(await readDirents(root)).toEqual([]);
  });

  it('rejects with the error of the system when the folder is not there', async () => {
    await expect(readDirents(path.join(root, 'fehlt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

// Unraid's user shares (/mnt/user, a FUSE file system) do not name the kind of an entry. Node then looks every entry
// up by itself: with the promise form of readdir, and with opendir, one after another ON THE MAIN THREAD (lstatSync),
// so the whole server stands still while a big folder is read. Only the callback form looks them up off the main
// thread; readDirents wraps it. No file system of the development PC or of the test runners leaves the kind out, so no
// test can show the standstill itself. What a test can hold: nothing in the server uses the forms that block.
describe('reading the entries of a folder in the server', () => {
  const sources = (fs.readdirSync(path.resolve(import.meta.dirname, '..'), { recursive: true }) as string[])
    .map((file) => file.split(path.sep).join('/'))
    .filter((file) => file.endsWith('.ts') && !/\.test\.ts$|\.test-helper\.ts$/.test(file));

  it('finds the sources of the server', () => {
    expect(sources).toContain('fs/dirents.ts');
    expect(sources).toContain('fs/paths.ts');
    expect(sources.length).toBeGreaterThan(100);
  });

  it('asks for the kinds of the entries only through readDirents (or, for the start-up only, with readdirSync)', () => {
    const blocking: string[] = [];
    for (const file of sources) {
      if (file === 'fs/dirents.ts') continue;
      const lines = fs.readFileSync(path.resolve(import.meta.dirname, '..', file), 'utf8').split(/\r?\n/);
      lines.forEach((line, index) => {
        if (/\bopendir(Sync)?\s*\(/.test(line)) blocking.push(`${file}:${index + 1} opendir`);
        if (line.includes('withFileTypes') && !/\breaddirSync\s*\(/.test(line)) blocking.push(`${file}:${index + 1} readdir with withFileTypes`);
      });
    }
    expect(blocking).toEqual([]);
  });
});
