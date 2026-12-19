import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { type ArchiveFile, readIntegrationFolder, writeTarGz, writeZip } from './archive.ts';

const FILES: ArchiveFile[] = [
  { path: 'translations/de.json', data: Buffer.from('{"a":"Prüfung"}') },
  { path: 'manifest.json', data: Buffer.from('{"version":"1.2.3"}') },
  { path: 'empty.txt', data: Buffer.alloc(0) },
  { path: 'big.txt', data: Buffer.from('x'.repeat(5000)) },
];

/** Reads the central directory and the data of every entry back, as a reader would. */
function readZip(zip: Buffer): { name: string; crc: number; data: Buffer }[] {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const compressed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + compressed);
    const data = method === 0 ? body : zlib.inflateRawSync(body);
    expect(data.length).toBe(size);
    out.push({ name, crc, data });
    at += 46 + nameLength;
  }
  return out;
}

function readTar(tarGz: Buffer): { name: string; data: Buffer; mtime: number }[] {
  const tar = zlib.gunzipSync(tarGz);
  const out = [];
  let at = 0;
  while (tar.subarray(at, at + 512).some((byte) => byte !== 0)) {
    const header = tar.subarray(at, at + 512);
    const text = (from: number, to: number) => header.subarray(from, to).toString('utf8').replace(/\0.*$/s, '');
    expect(text(257, 262)).toBe('ustar');
    const size = Number.parseInt(text(124, 136), 8);
    // The checksum counts the header with blanks in its place.
    const blank = Buffer.from(header);
    blank.fill(0x20, 148, 156);
    expect(Number.parseInt(text(148, 154), 8)).toBe(blank.reduce((a, b) => a + b, 0));
    const prefix = text(345, 500);
    out.push({ name: (prefix === '' ? '' : prefix + '/') + text(0, 100), data: tar.subarray(at + 512, at + 512 + size), mtime: Number.parseInt(text(136, 148), 8) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  expect(tar.length - at).toBe(1024);
  return out;
}

describe('writeZip', () => {
  it('writes every file under backup_butler/, sorted, with a correct CRC and the data intact', () => {
    const entries = readZip(writeZip(FILES));
    expect(entries.map((e) => e.name)).toEqual([
      'backup_butler/big.txt', 'backup_butler/empty.txt', 'backup_butler/manifest.json', 'backup_butler/translations/de.json',
    ]);
    for (const entry of entries) {
      const source = FILES.find((f) => `backup_butler/${f.path}` === entry.name)!;
      expect(entry.data.equals(source.data)).toBe(true);
      expect(entry.crc).toBe(zlib.crc32(source.data));
    }
    // 0xCBF43926 is the CRC-32 everybody knows: of "123456789".
    expect(zlib.crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('is the same bytes every time, whatever the order of the files', () => {
    expect(writeZip(FILES).equals(writeZip([...FILES].reverse()))).toBe(true);
  });
});

describe('writeTarGz', () => {
  it('lists every file under backup_butler/, sorted, with the data and a fixed time', () => {
    const entries = readTar(writeTarGz(FILES));
    expect(entries.map((e) => e.name)).toEqual([
      'backup_butler/big.txt', 'backup_butler/empty.txt', 'backup_butler/manifest.json', 'backup_butler/translations/de.json',
    ]);
    expect(entries[0]!.data.equals(FILES[3]!.data)).toBe(true);
    expect(new Set(entries.map((e) => e.mtime)).size).toBe(1);
  });

  it('is the same bytes every time and splits a long path into prefix and name', () => {
    expect(writeTarGz(FILES).equals(writeTarGz([...FILES].reverse()))).toBe(true);
    const long = `${'d'.repeat(60)}/${'e'.repeat(60)}/file.txt`;
    expect(readTar(writeTarGz([{ path: long, data: Buffer.from('1') }]))[0]!.name).toBe(`backup_butler/${long}`);
  });
});

describe('readIntegrationFolder', () => {
  const dirs: string[] = [];
  const folder = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-ha-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

  it('reads files recursively without __pycache__ and *.pyc, and the version', () => {
    const dir = folder();
    fs.mkdirSync(path.join(dir, 'sub', '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{"version":"0.4.2"}');
    fs.writeFileSync(path.join(dir, '__init__.py'), 'x');
    fs.writeFileSync(path.join(dir, 'stray.pyc'), 'x');
    fs.writeFileSync(path.join(dir, 'sub', 'a.js'), 'y');
    fs.writeFileSync(path.join(dir, 'sub', '__pycache__', 'a.cpython.pyc'), 'z');
    const read = readIntegrationFolder(dir)!;
    expect(read.version).toBe('0.4.2');
    expect(read.files.map((f) => f.path)).toEqual(['__init__.py', 'manifest.json', 'sub/a.js']);
  });

  it('answers null for a missing folder, a missing or broken manifest and a manifest without a version', () => {
    expect(readIntegrationFolder(path.join(folder(), 'gibt-es-nicht'))).toBeNull();
    const none = folder();
    expect(readIntegrationFolder(none)).toBeNull();
    fs.writeFileSync(path.join(none, 'manifest.json'), '{kaputt');
    expect(readIntegrationFolder(none)).toBeNull();
    fs.writeFileSync(path.join(none, 'manifest.json'), '{"name":"x"}');
    expect(readIntegrationFolder(none)).toBeNull();
  });
});
