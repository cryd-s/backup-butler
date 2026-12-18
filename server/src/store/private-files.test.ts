import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensurePrivateDir, readPrivateFile, writePrivateFile } from './private-files.ts';

const posix = process.platform !== 'win32';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-private-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('private files', () => {
  it('writes, replaces and reads a private file', () => {
    const file = path.join(dir, 'geheim', 'wert');
    ensurePrivateDir(path.dirname(file));
    writePrivateFile(file, 'eins'); writePrivateFile(file, 'zwei');
    expect(readPrivateFile(file)).toBe('zwei');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['wert']); // keine Nachbardatei bleibt liegen
    expect(readPrivateFile(path.join(dir, 'fehlt'))).toBeNull();
  });
  it('returns the content exactly as stored', () => {
    const file = path.join(dir, 'wert');
    writePrivateFile(file, '  mit Leerzeichen\n');
    expect(readPrivateFile(file)).toBe('  mit Leerzeichen\n');
  });
  it('throws on a read error other than a missing file', () => {
    expect(() => readPrivateFile(dir)).toThrow();
  });
  it('leaves no neighbour file behind when writing fails', () => {
    const target = path.join(dir, 'ziel');
    fs.mkdirSync(target); // a folder cannot be replaced by a file
    expect(() => writePrivateFile(target, 'x')).toThrow();
    expect(fs.readdirSync(dir)).toEqual(['ziel']);
  });
  it('forces the content to disk before the rename', () => {
    const file = path.join(dir, 'wert');
    const events: string[] = [];
    let neighbourFd = -1;
    const realOpen = fs.openSync;
    const realFsync = fs.fsyncSync;
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      const fd = realOpen(...args);
      if (String(args[0]).endsWith('.tmp')) neighbourFd = fd;
      return fd;
    }) as typeof fs.openSync);
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
      events.push(fd === neighbourFd ? 'fsync-file' : 'fsync-other');
      realFsync(fd);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      events.push('rename');
      realRename(from, to);
    });
    try {
      writePrivateFile(file, 'eins');
    } finally { vi.restoreAllMocks(); }
    expect(events.indexOf('fsync-file')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('fsync-file')).toBeLessThan(events.indexOf('rename'));
    expect(readPrivateFile(file)).toBe('eins');
  });
  it('writes nothing over the target and leaves no neighbour when fsync fails', () => {
    const file = path.join(dir, 'wert');
    writePrivateFile(file, 'alt');
    vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw new Error('EIO'); });
    try {
      expect(() => writePrivateFile(file, 'neu')).toThrow('EIO');
    } finally { vi.restoreAllMocks(); }
    expect(readPrivateFile(file)).toBe('alt');
    expect(fs.readdirSync(dir)).toEqual(['wert']);
  });
  it.runIf(posix)('creates private files with mode 600 in a folder with mode 700', () => {
    const folder = path.join(dir, 'geheim');
    ensurePrivateDir(folder);
    const file = path.join(folder, 'wert');
    writePrivateFile(file, 'eins');
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    writePrivateFile(file, 'zwei');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
  it.runIf(posix)('tightens an existing folder with looser rights and leaves the parent alone', () => {
    const folder = path.join(dir, 'a', 'b');
    fs.mkdirSync(folder, { recursive: true, mode: 0o755 });
    fs.chmodSync(folder, 0o755);
    fs.chmodSync(path.join(dir, 'a'), 0o755);
    ensurePrivateDir(folder);
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, 'a')).mode & 0o777).toBe(0o755);
  });
});
