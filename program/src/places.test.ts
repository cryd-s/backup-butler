import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { binaries, cacheDirOf, programDir, putRcloneOnPath, sshKeyscanOf, webDirOf } from './places.ts';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-places-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('putRcloneOnPath', () => {
  it('puts the folder of rclone first in PATH, also when Windows calls it Path', () => {
    const rclone = path.join(dir, 'Mein Programm', process.platform === 'win32' ? 'rclone.exe' : 'rclone');
    const folder = path.dirname(rclone);

    const upper: NodeJS.ProcessEnv = { PATH: 'eins' };
    putRcloneOnPath(rclone, upper);
    expect(upper).toEqual({ PATH: `${folder}${path.delimiter}eins` });

    const windows: NodeJS.ProcessEnv = { Path: 'eins', TEMP: 'x' };
    putRcloneOnPath(rclone, windows);
    expect(windows).toEqual({ Path: `${folder}${path.delimiter}eins`, TEMP: 'x' });

    const none: NodeJS.ProcessEnv = {};
    putRcloneOnPath(rclone, none);
    expect(none).toEqual({ PATH: folder });
  });

  it('puts nothing on PATH for an rclone found by its bare name', () => {
    // path.dirname('rclone') is '.': the folder the program was started from must never come first.
    const env: NodeJS.ProcessEnv = { PATH: 'eins' };
    putRcloneOnPath('rclone', env);
    expect(env).toEqual({ PATH: 'eins' });
  });
});

describe('binaries', () => {
  it('takes restic and rclone from the folder of the program first, by their absolute paths', () => {
    fs.writeFileSync(path.join(dir, 'restic.exe'), '');
    fs.writeFileSync(path.join(dir, 'rclone.exe'), '');
    fs.writeFileSync(path.join(dir, 'restic'), '');
    const env = { RESTIC_BIN: path.join(dir, 'anders', 'restic'), RCLONE_BIN: path.join(dir, 'anders', 'rclone') };
    expect(binaries(dir, env, 'win32')).toEqual({ restic: path.join(dir, 'restic.exe'), rclone: path.join(dir, 'rclone.exe') });
    // Without .exe on any other system; an rclone that is not there comes from RCLONE_BIN.
    expect(binaries(dir, env, 'linux')).toEqual({ restic: path.join(dir, 'restic'), rclone: env.RCLONE_BIN });
  });

  it('takes RESTIC_BIN and RCLONE_BIN only as absolute paths, else the bare names', () => {
    const absolute = { RESTIC_BIN: path.join(dir, 'a', 'restic'), RCLONE_BIN: path.join(dir, 'a', 'rclone') };
    expect(binaries(dir, absolute, 'linux')).toEqual({ restic: absolute.RESTIC_BIN, rclone: absolute.RCLONE_BIN });
    expect(binaries(dir, { RESTIC_BIN: 'restic.exe', RCLONE_BIN: '.\\rclone.exe' }, 'win32')).toEqual({ restic: 'restic', rclone: 'rclone' });
    expect(binaries(dir, {}, 'darwin')).toEqual({ restic: 'restic', rclone: 'rclone' });
  });
});

describe('sshKeyscanOf', () => {
  it('starts the ssh-keyscan of Windows by its absolute path when it is there, else by its name', () => {
    const exists = vi.fn((file: string) => file === 'C:\\Windows\\System32\\OpenSSH\\ssh-keyscan.exe');
    expect(sshKeyscanOf({ SystemRoot: 'C:\\Windows' }, 'win32', exists)).toBe('C:\\Windows\\System32\\OpenSSH\\ssh-keyscan.exe');
    expect(sshKeyscanOf({ SYSTEMROOT: 'C:\\Windows' }, 'win32', exists)).toBe('C:\\Windows\\System32\\OpenSSH\\ssh-keyscan.exe');
    expect(sshKeyscanOf({ SystemRoot: 'D:\\Win' }, 'win32', exists)).toBe('ssh-keyscan');
    expect(sshKeyscanOf({}, 'win32', exists)).toBe('ssh-keyscan');
    // A SystemRoot that is no absolute path is not taken.
    expect(sshKeyscanOf({ SystemRoot: 'Windows' }, 'win32', () => true)).toBe('ssh-keyscan');
    exists.mockClear();
    expect(sshKeyscanOf({ SystemRoot: 'C:\\Windows' }, 'darwin', exists)).toBe('ssh-keyscan');
    expect(sshKeyscanOf({ SystemRoot: 'C:\\Windows' }, 'linux', exists)).toBe('ssh-keyscan');
    expect(exists).not.toHaveBeenCalled();
  });
});

describe('cacheDirOf', () => {
  it('keeps the cache where each system keeps caches', () => {
    expect(cacheDirOf({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32', 'C:\\Users\\a'))
      .toBe('C:\\Users\\a\\AppData\\Local\\unraid-backup-programm');
    expect(cacheDirOf({}, 'win32', 'C:\\Users\\a')).toBe('C:\\Users\\a\\AppData\\Local\\unraid-backup-programm');
    expect(cacheDirOf({ XDG_CACHE_HOME: '/x' }, 'darwin', '/Users/a')).toBe('/Users/a/Library/Caches/unraid-backup-programm');
    expect(cacheDirOf({ XDG_CACHE_HOME: '/home/a/.c' }, 'linux', '/home/a')).toBe('/home/a/.c/unraid-backup-programm');
    expect(cacheDirOf({}, 'linux', '/home/a')).toBe('/home/a/.cache/unraid-backup-programm');
    // A relative XDG_CACHE_HOME is to be ignored (XDG Base Directory Specification).
    expect(cacheDirOf({ XDG_CACHE_HOME: 'c' }, 'linux', '/home/a')).toBe('/home/a/.cache/unraid-backup-programm');
  });
});

describe('programDir and webDirOf', () => {
  it('finds the folder of the program', () => {
    expect(programDir(pathToFileURL(path.join(dir, 'program.mjs')).href)).toBe(dir);
  });

  it('serves the page of the packaged program only from its own folder', () => {
    // The ZIP unpacked to <dir>/a/b/Wiederherstellen; a program.html planted two levels above is never taken.
    const unpacked = path.join(dir, 'a', 'b', 'Wiederherstellen');
    fs.mkdirSync(unpacked, { recursive: true });
    fs.mkdirSync(path.join(dir, 'a', 'web', 'dist-program'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a', 'web', 'dist-program', 'program.html'), '<script>fremd</script>');
    expect(webDirOf(unpacked)).toBeNull();
    fs.mkdirSync(path.join(unpacked, 'web'));
    expect(webDirOf(unpacked)).toBeNull();
    fs.writeFileSync(path.join(unpacked, 'web', 'program.html'), '<!doctype html>');
    expect(webDirOf(unpacked)).toBe(path.join(unpacked, 'web'));

    // Folders named like the repository's, without the workspace's package.json: still the packaged layout.
    const lookalike = path.join(dir, 'x', 'program', 'dist');
    fs.mkdirSync(lookalike, { recursive: true });
    expect(webDirOf(lookalike)).toBeNull();
    fs.writeFileSync(path.join(dir, 'x', 'program', 'package.json'), JSON.stringify({ name: 'anderes-paket' }));
    expect(webDirOf(lookalike)).toBeNull();
    fs.writeFileSync(path.join(dir, 'x', 'program', 'package.json'), '{ kaputt');
    expect(webDirOf(lookalike)).toBeNull();
  });

  it('takes the page of the repository only in the repository layout', () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, 'program', 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'program', 'dist'));
    fs.mkdirSync(path.join(repo, 'program', 'other'));
    fs.writeFileSync(path.join(repo, 'program', 'package.json'), JSON.stringify({ name: '@unraid-backup/program' }));
    const page = path.join(repo, 'web', 'dist-program');
    // Before task 8 has built the page, too: the server answers 404 there.
    expect(webDirOf(path.join(repo, 'program', 'src'))).toBe(page);
    expect(webDirOf(path.join(repo, 'program', 'dist'))).toBe(page);
    expect(webDirOf(path.join(repo, 'program', 'other'))).toBeNull();
    // The real repository.
    expect(webDirOf(import.meta.dirname)).toBe(path.resolve(import.meta.dirname, '..', '..', 'web', 'dist-program'));
  });
});
