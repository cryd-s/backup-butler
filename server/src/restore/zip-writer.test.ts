import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import v8 from 'node:v8';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFLATE_FINAL_BLOCK_HEX, ZIP_LEVEL, ZIP_NAME_BYTES_MAX, ZIP_RETRY_EVERY, ZIP_WATCH_WINDOW, ZipWriter, type ZipWriterOptions } from './zip-writer.ts';
import { expandArchive, unpackWithSystemTools, zipEnd, zipEntries, type ZipEntryInfo } from './zip-tools.test-helper.ts';

// The streaming ZIP writer, read back by the test helper and unpacked by the tools of the system (tar.exe,
// Expand-Archive and the Explorer's ZIP folder on Windows, unzip on Linux).

const execFileAsync = promisify(execFile);
const M = 1796133080;
const KEEP = process.env.UB_KEEP_ZIP === '1';
const temps: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) {
    // Vitest shows console output only of failed tests; this line shows always.
    if (KEEP) process.stderr.write(`UB_KEEP_ZIP: ${dir}\n`);
    else fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-writer-'));
  temps.push(dir);
  return dir;
}

/** Deterministic bytes that deflate cannot pack (xorshift32). */
function seeded(length: number, seed: number): Buffer {
  const out = Buffer.alloc(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

function text(length: number): Buffer {
  const line = 'Zeile mit Text, der sich wiederholt.\n';
  return Buffer.from(line.repeat(Math.ceil(length / line.length))).subarray(0, length);
}

async function* chunks(data: Buffer, size = 16 * 1024): AsyncGenerator<Buffer> {
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
}

const sha = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

function dosOf(d: Date): number {
  return (((d.getFullYear() - 1980) << 25) | ((d.getMonth() + 1) << 21) | (d.getDate() << 16)
    | (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) >>> 0;
}

const DOS_MIN = ((1 << 21) | (1 << 16)) >>> 0;
const DOS_MAX = ((127 << 25) | (12 << 21) | (31 << 16) | (23 << 11) | (59 << 5) | 29) >>> 0;

/** What a writer is given, and what must come out: dirs without '/', files with content, links with target. */
type Item =
  | { kind: 'dir'; name: string }
  | { kind: 'file'; name: string; data: Buffer; mtime?: number }
  | { kind: 'link'; name: string; target: string };

async function add(writer: ZipWriter, item: Item): Promise<void> {
  if (item.kind === 'dir') return writer.addDir(item.name, 0o755, M);
  if (item.kind === 'link') return writer.addLink(item.name, 0o777, M, item.target);
  return writer.addFile(item.name, 0o644, item.mtime ?? M, item.data.length, chunks(item.data));
}

/** Writes `items` with a reader that reads all along; returns the ZIP. */
async function zipOf(items: Item[], opts?: ZipWriterOptions): Promise<{ zip: Buffer; writer: ZipWriter }> {
  const writer = new ZipWriter(opts);
  const bytes = buffer(writer.stream);
  for (const item of items) await add(writer, item);
  await writer.finish();
  return { zip: await bytes, writer };
}

function byName(entries: ZipEntryInfo[], name: string): ZipEntryInfo {
  const entry = entries.find((e) => e.name === name);
  if (entry === undefined) throw new Error(`no entry ${name}`);
  return entry;
}

/** The bytes that end the entry at `offset`: the data descriptor, if any, sits just before the next local header. */
function descriptorBefore(zip: Buffer, nextOffset: number, length: 16 | 24): { sig: number; crc: number; csize: number; usize: number } {
  const at = nextOffset - length;
  return length === 16
    ? { sig: zip.readUInt32LE(at), crc: zip.readUInt32LE(at + 4), csize: zip.readUInt32LE(at + 8), usize: zip.readUInt32LE(at + 12) }
    : { sig: zip.readUInt32LE(at), crc: zip.readUInt32LE(at + 4), csize: Number(zip.readBigUInt64LE(at + 8)), usize: Number(zip.readBigUInt64LE(at + 16)) };
}

/** Every file (relative path with '/', SHA-256) and folder below `dir`. */
function treeOf(dir: string): { files: Record<string, string>; dirs: string[] } {
  const files: Record<string, string> = {};
  const dirs: string[] = [];
  const walk = (abs: string, rel: string): void => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        dirs.push(childRel);
        walk(childAbs, childRel);
      } else {
        files[childRel] = sha(fs.readFileSync(childAbs));
      }
    }
  };
  walk(dir, '');
  return { files, dirs: dirs.sort() };
}

/** The tree the tools must make of `items`: every file with its hash, every folder (also those only implied). */
function expectedTree(items: Item[]): { files: Record<string, string>; dirs: string[] } {
  const files: Record<string, string> = {};
  const dirs = new Set<string>();
  const parents = (name: string): void => {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  };
  for (const item of items) {
    parents(item.name);
    if (item.kind === 'dir') dirs.add(item.name);
    else if (item.kind === 'file') files[item.name] = sha(item.data);
  }
  return { files, dirs: [...dirs].sort() };
}

async function expectToolsUnpack(zip: Buffer, items: Item[], opts?: { explorer?: boolean }): Promise<string[]> {
  const dir = tempDir();
  const file = path.join(dir, 'test.zip');
  fs.writeFileSync(file, zip);
  const into = path.join(dir, 'out');
  fs.mkdirSync(into);
  const results = await unpackWithSystemTools(file, into, opts);
  const want = expectedTree(items);
  for (const { tool, dir: unpacked } of results) {
    expect({ tool, ...treeOf(unpacked) }).toEqual({ tool, ...want });
  }
  return results.map((r) => r.tool);
}

const RAND_70K = seeded(70_000, 7);
const TEXT_70K = text(70_000);
const TEXT_4K = text(4000);
const GRUESSE = 'Gr\u00fc\u00dfe';

/** The seven entries of probe Z12: two folders, an empty file, a small packed one, two streamed ones, a UTF-8 name. */
const FORMS: Item[] = [
  { kind: 'dir', name: 'Formen' },
  { kind: 'dir', name: 'Formen/Leer' },
  { kind: 'file', name: 'Formen/leer.txt', data: Buffer.alloc(0) },
  { kind: 'file', name: 'Formen/klein.txt', data: TEXT_4K },
  { kind: 'file', name: 'Formen/zufall70k.bin', data: RAND_70K },
  { kind: 'file', name: 'Formen/text70k.txt', data: TEXT_70K },
  { kind: 'file', name: `Formen/${GRUESSE}.txt`, data: Buffer.from('gruss\n') },
];

/**
 * True when `promise` has not settled after five turns of the event loop. A flag, not a race against a resolved marker:
 * the marker would win the race also against a promise that has long settled.
 */
const isPending = async (promise: Promise<unknown>): Promise<boolean> => {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  return !settled;
};

describe('ZipWriter', () => {
  it('writes the headers the plan pins', async () => {
    const items: Item[] = [
      { kind: 'dir', name: 'Ordner' },
      { kind: 'file', name: 'Ordner/leer.txt', data: Buffer.alloc(0) },
      { kind: 'file', name: 'Ordner/text.txt', data: Buffer.from('Text'.repeat(1000)) },
      { kind: 'file', name: 'Ordner/zufall.bin', data: RAND_70K },
      { kind: 'file', name: 'Ordner/text70k.txt', data: TEXT_70K },
      { kind: 'file', name: `Ordner/${GRUESSE}.txt`, data: Buffer.from('gruss\n') },
      { kind: 'link', name: 'Ordner/link', target: 'ziel.txt' },
      { kind: 'file', name: 'Ordner/vorher.txt', data: Buffer.from('alt'), mtime: -1 },
      { kind: 'file', name: 'Ordner/1970.txt', data: Buffer.from('null'), mtime: 0 },
      { kind: 'file', name: 'Ordner/2128.txt', data: Buffer.from('fern'), mtime: 5_000_000_000 },
    ];
    const { zip, writer } = await zipOf(items);
    const entries = zipEntries(zip);
    expect(entries.map((e) => e.name)).toEqual([
      'Ordner/', 'Ordner/leer.txt', 'Ordner/text.txt', 'Ordner/zufall.bin', 'Ordner/text70k.txt', `Ordner/${GRUESSE}.txt`,
      'Ordner/link', 'Ordner/vorher.txt', 'Ordner/1970.txt', 'Ordner/2128.txt',
    ]);
    expect(writer.count).toBe(10);

    const dir = byName(entries, 'Ordner/');
    expect(dir).toMatchObject({ method: 0, flags: 0, versionNeeded: 20, madeBy: 0x0314, external: ((0o040755 << 16) | 0x10) >>> 0 });
    expect(dir.content.length).toBe(0);
    expect(byName(entries, 'Ordner/leer.txt')).toMatchObject({ method: 0, flags: 0, versionNeeded: 20 });
    expect(byName(entries, 'Ordner/text.txt')).toMatchObject({ method: 8, flags: 0, external: (0o100644 << 16) >>> 0 });
    expect(byName(entries, 'Ordner/zufall.bin')).toMatchObject({ method: 0, flags: 8 });
    expect(byName(entries, 'Ordner/text70k.txt')).toMatchObject({ method: 8, flags: 8 });
    expect(byName(entries, `Ordner/${GRUESSE}.txt`).flags & 0x800).toBe(0x800);
    for (const e of entries.filter((x) => x.name !== `Ordner/${GRUESSE}.txt`)) expect(e.flags & 0x800).toBe(0);
    const link = byName(entries, 'Ordner/link');
    expect(link).toMatchObject({ method: 0, flags: 0, external: (0o120777 << 16) >>> 0 });
    expect(link.content.toString('utf8')).toBe('ziel.txt');

    // Time: 0x5455 with the seconds, DOS time in the local time of the process, clamped to 1980..2107.
    expect(byName(entries, 'Ordner/text.txt')).toMatchObject({ mtime: M, dosTime: dosOf(new Date(M * 1000)) });
    expect(byName(entries, 'Ordner/vorher.txt')).toMatchObject({ mtime: null, dosTime: DOS_MIN });
    expect(byName(entries, 'Ordner/1970.txt')).toMatchObject({ mtime: 0, dosTime: DOS_MIN });
    expect(byName(entries, 'Ordner/2128.txt')).toMatchObject({ mtime: null, dosTime: DOS_MAX });

    for (const item of items) {
      if (item.kind === 'file') expect(sha(byName(entries, item.name).content)).toBe(sha(item.data));
    }
    for (const e of entries) {
      expect({ name: e.name, zip64: e.zip64, central64: e.central64 })
        .toEqual({ name: e.name, zip64: false, central64: { usize: false, csize: false, offset: false } });
    }
    // The streamed entries end with a descriptor of 16 bytes: signature, CRC, packed and unpacked size as u32.
    const stored = byName(entries, 'Ordner/zufall.bin');
    const next = byName(entries, 'Ordner/text70k.txt');
    expect(descriptorBefore(zip, next.offset, 16)).toEqual({ sig: 0x08074b50, crc: crc32(RAND_70K), csize: 70_000, usize: 70_000 });
    expect(stored.offset).toBeLessThan(next.offset);

    const end = zipEnd(zip);
    expect(end.eocd64).toBeNull();
    expect(end.locator).toBeNull();
    const cdOffset = Math.min(...[...centralOffsets(zip)]);
    expect(end.eocd).toEqual({
      disk: 0, cdDisk: 0, entriesDisk: 10, entries: 10, cdSize: zip.length - 22 - cdOffset, cdOffset, comment: 0,
    });
    expect(writer.directoryBytes).toBe(zip.length - 22 - cdOffset);
  });

  it('stores what the sample cannot pack and packs what it can', async () => {
    const packable = Buffer.concat([text(65_536), seeded(1024 * 1024, 11)]);
    const random = seeded(1024 * 1024, 12);
    // Odd pieces, so that the sample ends inside a piece.
    const writer = new ZipWriter();
    const bytes = buffer(writer.stream);
    await writer.addFile('packbar.bin', 0o644, M, packable.length, chunks(packable, 10_000));
    await writer.addFile('zufall.bin', 0o644, M, random.length, chunks(random, 10_000));
    await writer.finish();
    const entries = zipEntries(await bytes);
    expect(byName(entries, 'packbar.bin')).toMatchObject({ method: 8, flags: 8 });
    expect(byName(entries, 'zufall.bin')).toMatchObject({ method: 0, flags: 8 });
    expect(sha(byName(entries, 'packbar.bin').content)).toBe(sha(packable));
    expect(sha(byName(entries, 'zufall.bin').content)).toBe(sha(random));
  });

  it('refuses a name longer than a ZIP holds', async () => {
    expect(ZIP_NAME_BYTES_MAX).toBe(65_535);
    const writer = new ZipWriter();
    const bytes = buffer(writer.stream);
    await expect(writer.addFile('a'.repeat(65_536), 0o644, M, 1, chunks(Buffer.from('x')))).rejects.toThrow(RangeError);
    await expect(writer.addFile('\u00e4'.repeat(32_768), 0o644, M, 1, chunks(Buffer.from('x')))).rejects.toThrow(RangeError);
    // A folder's name counts with its '/'.
    await expect(writer.addDir('d'.repeat(65_535), 0o755, M)).rejects.toThrow(RangeError);
    await expect(writer.addLink('l'.repeat(65_536), 0o777, M, 'ziel')).rejects.toThrow(RangeError);
    expect(writer.stream.readableLength).toBe(0);
    expect(writer.count).toBe(0);
    // Nothing was written and the writer goes on: the longest name a ZIP holds is taken.
    await writer.addFile('b'.repeat(65_535), 0o644, M, 1, chunks(Buffer.from('y')));
    await writer.finish();
    const zip = await bytes;
    const entries = zipEntries(zip);
    expect(entries.map((e) => e.name)).toEqual(['b'.repeat(65_535)]);
    expect(entries[0]!.offset).toBe(0);
  });

  it('writes a ZIP that the tools of the system unpack', async () => {
    const items: Item[] = [
      { kind: 'dir', name: 'Ordner' },
      { kind: 'dir', name: 'Ordner/Leer' },
      { kind: 'file', name: 'Ordner/leer.txt', data: Buffer.alloc(0) },
      { kind: 'file', name: 'Ordner/zufall3m.bin', data: seeded(3_000_000, 3) },
      { kind: 'file', name: 'Ordner/klein.txt', data: TEXT_4K },
      { kind: 'file', name: 'Ordner/zufall70k.bin', data: RAND_70K },
      { kind: 'file', name: `Ordner/${GRUESSE} \u00e4\u00f6\u00fc \u00df.txt`, data: Buffer.from('gr\u00fc\u00dfe\n') },
    ];
    const { zip } = await zipOf(items);
    const entries = zipEntries(zip);
    // The two forms F30 asks for: stored with bit 3 (16-byte descriptor) and small packed without bit 3.
    expect(byName(entries, 'Ordner/zufall70k.bin')).toMatchObject({ method: 0, flags: 8 });
    expect(byName(entries, 'Ordner/klein.txt')).toMatchObject({ method: 8, flags: 0 });
    const tools = await expectToolsUnpack(zip, items, { explorer: process.platform === 'win32' });
    expect(tools).toEqual(process.platform === 'win32' ? ['tar', 'expand', 'explorer'] : ['unzip']);
  }, 30_000);

  it.skipIf(process.platform !== 'linux')('writes a link that unzip makes a link (Linux; Windows legt Verknüpfungen nur mit Sonderrechten an)', async () => {
    const { zip } = await zipOf([
      { kind: 'dir', name: 'L' },
      { kind: 'file', name: 'L/ziel.txt', data: Buffer.from('ziel\n') },
      { kind: 'link', name: 'L/link.txt', target: 'ziel.txt' },
    ]);
    const dir = tempDir();
    const file = path.join(dir, 'link.zip');
    fs.writeFileSync(file, zip);
    const into = path.join(dir, 'out');
    fs.mkdirSync(into);
    const [unzip] = await unpackWithSystemTools(file, into);
    expect(unzip!.tool).toBe('unzip');
    const link = path.join(unzip!.dir, 'L', 'link.txt');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(link)).toBe('ziel.txt');
  }, 30_000);

  it.skipIf(process.platform !== 'win32')('writes a link that Expand-Archive makes a file with the target as text (Windows)', async () => {
    const { zip } = await zipOf([{ kind: 'dir', name: 'L' }, { kind: 'link', name: 'L/link.txt', target: 'ziel.txt' }]);
    const dir = tempDir();
    const file = path.join(dir, 'link.zip');
    fs.writeFileSync(file, zip);
    const out = path.join(dir, 'expand');
    await expandArchive(file, out);
    const link = path.join(out, 'L', 'link.txt');
    expect(fs.lstatSync(link).isFile()).toBe(true);
    expect(fs.readFileSync(link, 'utf8')).toBe('ziel.txt');
  }, 30_000);

  it('writes ZIP64 in the local header that the tools of the system read when forced small', async () => {
    const { zip } = await zipOf(FORMS, { zip64From: 0 });
    const entries = zipEntries(zip);
    for (const name of ['Formen/zufall70k.bin', 'Formen/text70k.txt']) {
      expect(byName(entries, name)).toMatchObject({
        flags: 8, zip64: true, versionNeeded: 45, madeBy: 0x032d, central64: { usize: true, csize: true, offset: false },
      });
    }
    for (const name of ['Formen/', 'Formen/Leer/', 'Formen/leer.txt', 'Formen/klein.txt', `Formen/${GRUESSE}.txt`]) {
      expect(byName(entries, name)).toMatchObject({
        zip64: false, versionNeeded: 20, madeBy: 0x0314, central64: { usize: false, csize: false, offset: false },
      });
    }
    // The descriptor after ZIP64 in the local header holds both sizes as u64 (24 bytes).
    const stored = byName(entries, 'Formen/zufall70k.bin');
    const next = byName(entries, 'Formen/text70k.txt');
    expect(descriptorBefore(zip, next.offset, 24)).toEqual({ sig: 0x08074b50, crc: crc32(RAND_70K), csize: 70_000, usize: 70_000 });
    expect(stored.content.equals(RAND_70K)).toBe(true);
    // The local header: both sizes 0xFFFFFFFF, CRC 0, field 0x0001 of 16 bytes holding two zeros, then 0x5455.
    const nameLength = zip.readUInt16LE(stored.offset + 26);
    const extra = stored.offset + 30 + nameLength;
    expect({
      needed: zip.readUInt16LE(stored.offset + 4), crc: zip.readUInt32LE(stored.offset + 14),
      csize: zip.readUInt32LE(stored.offset + 18), usize: zip.readUInt32LE(stored.offset + 22),
      extraLength: zip.readUInt16LE(stored.offset + 28), extra: zip.subarray(extra, extra + 29).toString('hex'),
    }).toEqual({
      needed: 45, crc: 0, csize: 0xffffffff, usize: 0xffffffff, extraLength: 29,
      extra: `01001000${'00'.repeat(16)}5554050001${u32hex(M)}`,
    });
    expect(zipEnd(zip).eocd64).toBeNull();
    await expectToolsUnpack(zip, FORMS, { explorer: process.platform === 'win32' });
  }, 30_000);

  it('writes ZIP64 offsets and the ZIP64 end that the tools of the system read when forced small', async () => {
    // Second run: ZIP64 in the local header too, so that one entry carries three values (sizes and offset).
    for (const local of [false, true]) {
      const { zip, writer } = await zipOf(FORMS, { u32Limit: 1000, zip64Entries: 3, ...(local ? { zip64From: 0 } : {}) });
      const entries = zipEntries(zip);
      const streamed = new Set(['Formen/zufall70k.bin', 'Formen/text70k.txt']);
      for (const e of entries) {
        // The offset read from the ZIP64 field is the real place of the local header of this entry.
        expect(zip.readUInt32LE(e.offset)).toBe(0x04034b50);
        expect(zip.subarray(e.offset + 30, e.offset + 30 + zip.readUInt16LE(e.offset + 26)).toString('utf8')).toBe(e.name);
        const zip64 = local && streamed.has(e.name);
        const sizes64 = zip64 || e.content.length >= 1000 || compressedSize(zip, e) >= 1000;
        expect({ name: e.name, central64: e.central64, zip64: e.zip64 })
          .toEqual({ name: e.name, central64: { usize: sizes64, csize: sizes64, offset: e.offset >= 1000 }, zip64 });
        const any64 = sizes64 || e.offset >= 1000;
        expect({ name: e.name, needed: e.versionNeeded, madeBy: e.madeBy })
          .toEqual({ name: e.name, needed: any64 ? 45 : 20, madeBy: any64 ? 0x032d : 0x0314 });
      }
      expect(entries.filter((e) => e.central64.offset).length).toBeGreaterThanOrEqual(2);
      expect(entries.filter((e) => !e.central64.offset).length).toBeGreaterThan(0);
      if (local) {
        const three = byName(entries, 'Formen/text70k.txt');
        expect(three).toMatchObject({ zip64: true, central64: { usize: true, csize: true, offset: true } });
        // The central ZIP64 field holds all three values: 4 + 3 * 8 bytes, then 0x5455.
        const record = [...centralOffsets(zip)].find((at) => zip.readUInt32LE(at + 42) === 0xffffffff && zip.subarray(at + 46, at + 46 + zip.readUInt16LE(at + 28)).toString() === three.name)!;
        const extra = record + 46 + zip.readUInt16LE(record + 28);
        expect([zip.readUInt16LE(extra), zip.readUInt16LE(extra + 2), zip.readBigUInt64LE(extra + 20)]).toEqual([1, 24, BigInt(three.offset)]);
      }

      const end = zipEnd(zip);
      const cdSize = writer.directoryBytes;
      const eocd64At = zip.length - 22 - 20 - 56;
      const cdOffset = eocd64At - cdSize;
      expect(zip.readUInt32LE(cdOffset)).toBe(0x02014b50);
      expect(end.eocd64).toEqual({
        size: 44n, madeBy: 0x032d, needed: 45, disk: 0, cdDisk: 0, entriesDisk: 7n, entries: 7n,
        cdSize: BigInt(cdSize), cdOffset: BigInt(cdOffset),
      });
      expect(end.locator).toEqual({ disk: 0, offset: BigInt(eocd64At), disks: 1 });
      expect(end.eocd).toEqual({
        disk: 0, cdDisk: 0, entriesDisk: 0xffff, entries: 0xffff, cdSize: cdSize >= 1000 ? 0xffffffff : cdSize, cdOffset: 0xffffffff, comment: 0,
      });
      // Byte for byte as the plan pins them (F11, Z12 form F).
      expect(zip.subarray(eocd64At).toString('hex')).toBe([
        '504b0606', u64hex(44), '2d03', '2d00', '00000000', '00000000', u64hex(7), u64hex(7), u64hex(cdSize), u64hex(cdOffset),
        '504b0607', '00000000', u64hex(eocd64At), '01000000',
        '504b0506', '0000', '0000', 'ffff', 'ffff', cdSize >= 1000 ? 'ffffffff' : u32hex(cdSize), 'ffffffff', '0000',
      ].join(''));
      await expectToolsUnpack(zip, FORMS, { explorer: process.platform === 'win32' });
    }
  }, 30_000);

  it('writes the ZIP64 end for many entries while each 32-bit field keeps its value', async () => {
    const { zip, writer } = await zipOf(FORMS, { zip64Entries: 7 });
    const end = zipEnd(zip);
    const cdSize = writer.directoryBytes;
    const cdOffset = zip.length - 22 - 20 - 56 - cdSize;
    expect(end.eocd64).toMatchObject({ entries: 7n, cdSize: BigInt(cdSize), cdOffset: BigInt(cdOffset) });
    expect(end.eocd).toEqual({ disk: 0, cdDisk: 0, entriesDisk: 0xffff, entries: 0xffff, cdSize, cdOffset, comment: 0 });
    expect(zipEntries(zip).every((e) => !e.zip64 && !e.central64.usize && !e.central64.offset)).toBe(true);
    // One entry fewer than the limit: no ZIP64 end.
    const below = await zipOf(FORMS.slice(0, 6), { zip64Entries: 7 });
    expect(zipEnd(below.zip)).toMatchObject({ eocd64: null, locator: null, eocd: { entries: 6 } });
    // The common real case (more than 65 535 files under 4 GiB): the tools read the ZIP64 end forced by the count alone.
    await expectToolsUnpack(zip, FORMS, { explorer: process.platform === 'win32' });
  }, 30_000);

  it('counts a value equal to the limit as beyond it', async () => {
    // Local header 30 + name 1 + data 969 (stored, no time field): the second entry lies at exactly 1000.
    const first = seeded(969, 5);
    const writer = new ZipWriter({ u32Limit: 1000 });
    const bytes = buffer(writer.stream);
    await writer.addFile('a', 0o644, -1, first.length, chunks(first));
    await writer.addFile('b', 0o644, -1, 999, chunks(seeded(999, 6)));
    await writer.addFile('c', 0o644, -1, 1000, chunks(seeded(1000, 8)));
    await writer.finish();
    const entries = zipEntries(await bytes);
    expect(byName(entries, 'a')).toMatchObject({ method: 0, offset: 0, central64: { usize: false, csize: false, offset: false } });
    expect(byName(entries, 'b')).toMatchObject({ method: 0, offset: 1000, central64: { usize: false, csize: false, offset: true } });
    expect(byName(entries, 'c')).toMatchObject({ method: 0, central64: { usize: true, csize: true, offset: true } });
  });

  it('carries ZIP64 in the local header from zip64From on', async () => {
    const { zip } = await zipOf([
      { kind: 'file', name: 'unter.bin', data: seeded(69_999, 1) },
      { kind: 'file', name: 'gleich.bin', data: seeded(70_000, 2) },
      { kind: 'file', name: 'klein.bin', data: seeded(60_000, 4) },
    ], { zip64From: 70_000 });
    const entries = zipEntries(zip);
    expect(byName(entries, 'unter.bin')).toMatchObject({ flags: 8, zip64: false, central64: { usize: false } });
    expect(byName(entries, 'gleich.bin')).toMatchObject({ flags: 8, zip64: true, central64: { usize: true, csize: true } });
    // Read whole (up to bufferMax): sizes in the local header, never ZIP64 there.
    expect(byName(entries, 'klein.bin')).toMatchObject({ flags: 0, zip64: false });
    const huge = await zipOf([{ kind: 'file', name: 'klein.bin', data: seeded(60_000, 4) }], { zip64From: 0 });
    expect(zipEntries(huge.zip)[0]).toMatchObject({ flags: 0, zip64: false });
  });

  it('keeps the central directory in blocks across their borders and counts its bytes', async () => {
    // 600 folders with names of 2000 bytes: about 1.2 MiB of directory, more than one block.
    const items: Item[] = Array.from({ length: 600 }, (_, i) => ({ kind: 'dir', name: `${String(i).padStart(4, '0')}${'n'.repeat(1996)}` }));
    const writer = new ZipWriter();
    const bytes = buffer(writer.stream);
    let before = 0;
    for (const item of items) {
      await add(writer, item);
      // 46 bytes, the name with its '/', and the time field of 9 bytes.
      expect(writer.directoryBytes - before).toBe(46 + 2001 + 9);
      before = writer.directoryBytes;
    }
    expect(writer.directoryBytes).toBeGreaterThan(1024 * 1024);
    await writer.finish();
    const zip = await bytes;
    expect(zipEntries(zip).map((e) => e.name)).toEqual(items.map((item) => `${item.name}/`));
    expect(zipEnd(zip).eocd.cdSize).toBe(writer.directoryBytes);
  });

  it('writes a file larger than 4 GiB that a second tool reads back', async () => {
    const size = 4_831_838_208; // 4.5 GiB
    const mib = Buffer.alloc(1024 * 1024);
    async function* zeros(): AsyncGenerator<Buffer> {
      for (let done = 0; done < size; done += mib.length) yield mib;
    }
    const dir = tempDir();
    const file = path.join(dir, 'gross.zip');
    const writer = new ZipWriter();
    const writing = pipeline(writer.stream, fs.createWriteStream(file));
    await writer.addDir('Gross', 0o755, M);
    await writer.addFile('Gross/null.bin', 0o644, M, size, zeros());
    await writer.addFile('Gross/klein.txt', 0o644, M, 6, chunks(Buffer.from('klein\n')));
    await writer.finish();
    await writing;
    // Zeros pack well: the ZIP itself stays small, nothing of 4 GiB lies on the disk.
    expect(fs.statSync(file).size).toBeLessThan(64 * 1024 * 1024);
    const entries = zipEntries(fs.readFileSync(file));
    expect(byName(entries, 'Gross/null.bin')).toMatchObject({ zip64: true, versionNeeded: 45, central64: { usize: true, csize: true } });
    expect(byName(entries, 'Gross/klein.txt').content.toString()).toBe('klein\n');

    const [command, args] = process.platform === 'win32'
      ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xOf', file, 'Gross/null.bin']]
      : ['unzip', ['-p', file, 'Gross/null.bin']];
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let count = 0;
    let nonZero = 0;
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (s: string) => { stderr += s; });
    child.stdout.on('data', (chunk: Buffer) => {
      if (!chunk.equals(mib.subarray(0, Math.min(chunk.length, mib.length))) && chunk.some((b) => b !== 0)) nonZero++;
      count += chunk.length;
    });
    const [code] = await once(child, 'close') as [number | null];
    expect(code, stderr).toBe(0);
    expect(count).toBe(size);
    expect(nonZero).toBe(0);
  }, 60_000);

  it('rejects every add once the reader closed the stream, and destroys without an end', async () => {
    const writer = new ZipWriter();
    let ended = false;
    writer.stream.on('end', () => { ended = true; });
    await writer.addFile('a.txt', 0o644, M, 3, chunks(Buffer.from('abc')));
    const big = seeded(1024 * 1024, 9);
    const pending = writer.addFile('gross.bin', 0o644, M, big.length, chunks(big, 64 * 1024));
    pending.catch(() => {});
    // Waiting on the reader, not only still packing: the stream holds up to its high-water mark.
    await vi.waitFor(() => expect(writer.stream.readableLength).toBeGreaterThanOrEqual(writer.stream.readableHighWaterMark));
    expect(await isPending(pending)).toBe(true);
    const push = vi.spyOn(writer.stream, 'push');
    const closed = once(writer.stream, 'close');
    writer.stream.destroy();
    await closed;
    const err = await pending.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    await expect(writer.addDir('b', 0o755, M)).rejects.toBe(err);
    await expect(writer.addLink('c', 0o777, M, 'a.txt')).rejects.toBe(err);
    await expect(writer.addFile('d', 0o644, M, 1, chunks(Buffer.from('d')))).rejects.toBe(err);
    await expect(writer.finish()).rejects.toBe(err);
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(push).not.toHaveBeenCalled();
    expect(ended).toBe(false);
  });

  it('destroys the stream at once while an add waits for the reader', async () => {
    const writer = new ZipWriter();
    let ended = false;
    let closed = false;
    writer.stream.on('end', () => { ended = true; });
    writer.stream.on('close', () => { closed = true; });
    const big = seeded(1024 * 1024, 10);
    const pending = writer.addFile('gross.bin', 0o644, M, big.length, chunks(big, 64 * 1024));
    pending.catch(() => {});
    await vi.waitFor(() => expect(writer.stream.readableLength).toBeGreaterThanOrEqual(writer.stream.readableHighWaterMark));
    expect(await isPending(pending)).toBe(true);
    // Buffered while waiting: at most one piece plus the sample (and the header).
    expect(writer.stream.readableLength).toBeLessThanOrEqual(writer.stream.readableHighWaterMark + 64 * 1024 + 65_536);
    const push = vi.spyOn(writer.stream, 'push');
    const err = new Error('restic gescheitert');
    writer.destroy(err);
    await new Promise((resolve) => process.nextTick(resolve));
    expect(closed).toBe(true);
    await expect(pending).rejects.toBe(err);
    await expect(writer.finish()).rejects.toBe(err);
    await expect(writer.addDir('x', 0o755, M)).rejects.toBe(err);
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(push).not.toHaveBeenCalled();
    expect(ended).toBe(false);
  });

  it('rejects an add at once on destroy while it waits for its body', async () => {
    for (const data of [seeded(70_000, 14), text(70_000), Buffer.from('klein')]) {
      const writer = new ZipWriter();
      writer.stream.on('data', () => {});
      let release = (): void => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      async function* stuck(): AsyncGenerator<Buffer> {
        yield data.subarray(0, data.length - 1);
        await held; // the next piece never comes while the test runs
        yield data.subarray(data.length - 1);
      }
      const pending = writer.addFile('x.bin', 0o644, M, data.length, stuck());
      pending.catch(() => {});
      expect(await isPending(pending)).toBe(true);
      const err = new Error('restic gescheitert');
      writer.destroy(err);
      await expect(pending).rejects.toBe(err);
      release();
    }
  });

  it('pushes the rest without waiting once told to stop waiting', async () => {
    const writer = new ZipWriter();
    const big = seeded(1024 * 1024, 13);
    const pending = writer.addFile('gross.bin', 0o644, M, big.length, chunks(big, 64 * 1024));
    pending.catch(() => {});
    await vi.waitFor(() => expect(writer.stream.readableLength).toBeGreaterThanOrEqual(writer.stream.readableHighWaterMark));
    expect(await isPending(pending)).toBe(true);
    writer.stopWaiting();
    await pending;
    await writer.addFile('mehr.bin', 0o644, M, RAND_70K.length, chunks(RAND_70K));
    await writer.addFile('text.txt', 0o644, M, TEXT_70K.length, chunks(TEXT_70K));
    await writer.finish();
    // Nobody read so far; now the whole ZIP is there, with its end.
    const zip = await buffer(writer.stream);
    const entries = zipEntries(zip);
    expect(entries.map((e) => [e.name, sha(e.content)])).toEqual([
      ['gross.bin', sha(big)], ['mehr.bin', sha(RAND_70K)], ['text.txt', sha(TEXT_70K)],
    ]);
  });

  it('fails an entry whose body gives fewer bytes than its size', async () => {
    const cases: { name: string; size: number; data: Buffer; piece?: number }[] = [
      { name: 'whole, fewer', size: 10, data: Buffer.from('abcde') },
      { name: 'whole, more', size: 5, data: Buffer.from('abcdefghij') },
      { name: 'sample, fewer', size: 100_000, data: seeded(1000, 1) },
      // Too many bytes, all inside the pieces read for the sample.
      { name: 'sample, more', size: 65_537, data: seeded(70_000, 1), piece: 70_000 },
      { name: 'sample, more by one', size: 65_537, data: seeded(65_538, 1), piece: 65_538 },
      { name: 'sample, more, packed', size: 65_537, data: text(70_000), piece: 70_000 },
      { name: 'streamed, fewer', size: 100_000, data: seeded(70_000, 1) },
      { name: 'streamed, more', size: 100_000, data: seeded(100_001, 1) },
      { name: 'packed, fewer', size: 100_000, data: text(90_000) },
      { name: 'packed, more', size: 100_000, data: text(100_001) },
    ];
    for (const c of cases) {
      const writer = new ZipWriter();
      let ended = false;
      writer.stream.on('end', () => { ended = true; });
      writer.stream.on('data', () => {});
      const closed = once(writer.stream, 'close');
      await writer.addFile('vorher.txt', 0o644, M, 3, chunks(Buffer.from('abc')));
      const failed = writer.addFile('x.bin', 0o644, M, c.size, chunks(c.data, c.piece ?? 7000));
      // The message is true for the entry: its own size, never the rest after the sample.
      await expect(failed, c.name).rejects.toThrow(`than its size of ${c.size} bytes`);
      await closed;
      const err = await failed.then(() => null, (e: unknown) => e);
      await expect(writer.finish(), c.name).rejects.toBe(err);
      await expect(writer.addDir('y', 0o755, M), c.name).rejects.toBe(err);
      expect(ended, c.name).toBe(false);
      expect(writer.count, c.name).toBe(1);
    }
  });

  it('packs a file whose sample packs to at most 95 percent and stores one just above', async () => {
    // Seeded random bytes, then text: the more random bytes, the worse the sample packs. Search the two neighbours
    // around 95 % with the same deflate (raw, ZIP_LEVEL) and assert that precondition, so that the test cannot rot.
    const sampleOf = (random: number): Buffer => Buffer.concat([seeded(random, 21), text(65_536 - random)]);
    const packs = (random: number): number => zlib.deflateRawSync(sampleOf(random), { level: ZIP_LEVEL }).length;
    const within = (random: number): boolean => packs(random) * 100 <= 65_536 * 95;
    let lo = 0;
    let hi = 65_536;
    expect([within(lo), within(hi)]).toEqual([true, false]);
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (within(mid)) lo = mid;
      else hi = mid;
    }
    const [under, over] = [packs(lo), packs(hi)];
    expect(under * 100).toBeLessThanOrEqual(65_536 * 95);
    expect(over * 100).toBeGreaterThan(65_536 * 95);
    // Both within a tenth of a percent of the boundary.
    expect(under * 1000).toBeGreaterThanOrEqual(65_536 * 949);
    expect(over * 1000).toBeLessThanOrEqual(65_536 * 951);
    const tail = text(1000);
    const { zip } = await zipOf([
      { kind: 'file', name: 'unter.bin', data: Buffer.concat([sampleOf(lo), tail]) },
      { kind: 'file', name: 'ueber.bin', data: Buffer.concat([sampleOf(hi), tail]) },
    ]);
    const entries = zipEntries(zip);
    expect(byName(entries, 'unter.bin')).toMatchObject({ method: 8, flags: 8 });
    expect(byName(entries, 'ueber.bin')).toMatchObject({ method: 0, flags: 8 });
  });

  it('writes the DOS time in the local time of the process', async () => {
    // A child node per time zone (TZ in its environment) writes the ZIP; the DOS times are encoded here by hand.
    const writer = pathToFileURL(fileURLToPath(new URL('./zip-writer.ts', import.meta.url))).href;
    const times = [Date.UTC(2026, 11, 1, 13, 51, 20) / 1000, Date.UTC(2026, 6, 1, 10, 0, 0) / 1000, Date.UTC(2026, 11, 31, 23, 30, 0) / 1000];
    const code = [
      `import { ZipWriter } from ${JSON.stringify(writer)};`,
      'const w = new ZipWriter(); const parts = []; w.stream.on("data", (c) => parts.push(c));',
      'const ended = new Promise((resolve) => w.stream.on("end", resolve));',
      `for (const [i, t] of ${JSON.stringify(times)}.entries()) await w.addDir("d" + i, 0o755, t);`,
      'await w.finish(); await ended; process.stdout.write(Buffer.concat(parts).toString("base64"));',
    ].join('\n');
    const dos = (y: number, mo: number, d: number, h: number, mi: number, s: number): number =>
      (((y - 1980) << 25) | (mo << 21) | (d << 16) | (h << 11) | (mi << 5) | (s >> 1)) >>> 0;
    const want: Record<string, number[]> = {
      UTC: [dos(2026, 12, 1, 13, 51, 20), dos(2026, 7, 1, 10, 0, 0), dos(2026, 12, 31, 23, 30, 0)],
      'Europe/Berlin': [dos(2026, 12, 1, 14, 51, 20), dos(2026, 7, 1, 12, 0, 0), dos(2027, 1, 1, 0, 30, 0)],
      'Asia/Tokyo': [dos(2026, 12, 1, 22, 51, 20), dos(2026, 7, 1, 19, 0, 0), dos(2027, 1, 1, 8, 30, 0)],
    };
    for (const [tz, dosTimes] of Object.entries(want)) {
      const { stdout } = await execFileAsync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], {
        env: { ...process.env, TZ: tz }, windowsHide: true, timeout: 20_000,
      });
      const entries = zipEntries(Buffer.from(stdout, 'base64'));
      expect({ tz, dos: entries.map((e) => e.dosTime), mtime: entries.map((e) => e.mtime) }).toEqual({ tz, dos: dosTimes, mtime: times });
    }
  }, 30_000);

  it('checks the local DOS time against the central one', async () => {
    const { zip } = await zipOf(FORMS);
    expect(() => zipEntries(zip)).not.toThrow();
    const e = zipEntries(zip)[3]!;
    expect(() => zipEntries(flipped(zip, e.offset + 10))).toThrow('check "local DOS time"');
    expect(() => zipEntries(flipped(zip, e.offset + 12))).toThrow('check "local DOS time"');
  });

  it('checks that the records lie one after another without a gap', async () => {
    const { zip } = await zipOf(FORMS);
    const entries = zipEntries(zip);
    const cdOffset = zipEnd(zip).eocd.cdOffset!;
    expect(() => zipEntries(insertAt(zip, 0))).toThrow('check "contiguity": the first local header');
    expect(() => zipEntries(insertAt(zip, entries[4]!.offset))).toThrow('check "contiguity": entry 4 begins');
    expect(() => zipEntries(insertAt(zip, cdOffset))).toThrow('check "contiguity": the last entry ends');
    expect(() => zipEntries(insertAt(zip, zip.length - 22))).toThrow('check "end follows directory"');
    const longer = Buffer.from(zip);
    longer.writeUInt32LE(longer.readUInt32LE(zip.length - 22 + 12) + 1, zip.length - 22 + 12);
    expect(() => zipEntries(longer)).toThrow('check "directory size"');
  });

  it('checks the end record against the ZIP64 end', async () => {
    const { zip } = await zipOf(FORMS, { zip64Entries: 3 });
    expect(() => zipEntries(zip)).not.toThrow();
    const at = zip.length - 22;
    for (const [field, offset, width] of [['entries', 10, 2], ['cdSize', 12, 4], ['cdOffset', 16, 4]] as const) {
      const bad = Buffer.from(zip);
      if (width === 2) bad.writeUInt16LE(6, at + offset);
      else bad.writeUInt32LE(bad.readUInt32LE(at + offset) - 1, at + offset);
      expect(() => zipEntries(bad), field).toThrow(`check "end records agree": ${field}`);
    }
  });

  it('checks the local version needed and the zeros of the local ZIP64 field', async () => {
    const plain = (await zipOf(FORMS)).zip;
    expect(() => zipEntries(flipped(plain, 4))).toThrow('check "local version needed"');
    const { zip } = await zipOf(FORMS, { zip64From: 0 });
    const streamed = byName(zipEntries(zip), 'Formen/zufall70k.bin');
    expect(() => zipEntries(flipped(zip, streamed.offset + 4))).toThrow('check "local version needed"');
    // The first value of the local ZIP64 field: header 30, the name, the field's id and length.
    const value = streamed.offset + 30 + zip.readUInt16LE(streamed.offset + 26) + 4;
    expect(() => zipEntries(flipped(zip, value))).toThrow('check "local ZIP64 field zero"');
    expect(() => zipEntries(flipped(zip, value + 8))).toThrow('check "local ZIP64 field zero"');
  });

  it('allows one add at a time', async () => {
    const writer = new ZipWriter();
    const bytes = buffer(writer.stream);
    const first = writer.addFile('a.bin', 0o644, M, RAND_70K.length, chunks(RAND_70K));
    await expect(writer.addDir('b', 0o755, M)).rejects.toThrow(Error);
    await expect(writer.finish()).rejects.toThrow(Error);
    await first;
    await writer.finish();
    expect(zipEntries(await bytes).map((e) => e.name)).toEqual(['a.bin']);
  });
});

const KIB64 = 64 * 1024;
/** For vi.waitFor on the writer working through megabytes: its default of 1 s is too short on a busy machine. */
const SLOW = { timeout: 20_000, interval: 10 };
const MIB = 1024 * 1024;
const WORDS = ('der die das ein eine und oder nicht mit auf aus bei nach von zu im am Ordner Datei Sicherung Stand Ziel '
  + 'Platte Lauf Zeit heute gestern morgen neu alt klein gross wird wurde ist sind hat haben kommt geht bleibt alle keine jede')
  .split(' ').map((w) => Buffer.from(w));

/** Deterministic text-like bytes: words of a small vocabulary in a seeded order (packs to well under half). */
function prose(length: number, seed: number): Buffer {
  const out = Buffer.alloc(length);
  let x = seed >>> 0 || 1;
  let at = 0;
  while (at < length) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    at += WORDS[x % WORDS.length]!.copy(out, at);
    if (at < length) out[at++] = (x & 0xf00) === 0 ? 0x0a : 0x20;
  }
  return out;
}

/** How a disc image begins: 64 KiB of zeros (the sample packs), then seeded bytes that do not pack, `length` in all. */
function zerosThenRandom(length: number, seed: number): Buffer {
  return Buffer.concat([Buffer.alloc(KIB64), seeded(length - KIB64, seed)]);
}

/** Like zipOf, but every file is fed in pieces of `piece` bytes. */
async function zipOfPieces(items: Item[], piece = KIB64): Promise<Buffer> {
  const writer = new ZipWriter();
  const bytes = buffer(writer.stream);
  for (const item of items) {
    if (item.kind === 'file') await writer.addFile(item.name, 0o644, M, item.data.length, chunks(item.data, piece));
    else await add(writer, item);
  }
  await writer.finish();
  return bytes;
}

interface DeflateWatch {
  /** Every deflate stream the writer made, in order. */
  made: zlib.DeflateRaw[];
  /** Each stream's level (the option it was made with: that is the level applied) and the input all earlier streams took. */
  streams: { level: number; input: number }[];
  /** Streams made while an earlier one had not ended and been read to its end. Must stay 0. */
  earlyStarts: number;
  /** Per stream, the bytes still queued in it (writableLength) when the writer called its end(). */
  queuedAtEnd: number[];
  /** With `hold`: lets the held end() of the first stream reach zlib. */
  release: () => void;
}

/**
 * Watches the deflate streams the writer makes (a spy on zlib.createDeflateRaw, no hook in the product). With `hold`,
 * the first stream's end() (the end of the first stretch) reaches zlib only after release(), so that the change of
 * the level stays pending as long as a test needs; `afterEnd` runs right after the first stream's end() was called.
 */
function watchDeflate(opts: { hold?: boolean; afterEnd?: () => void } = {}): DeflateWatch {
  const real = zlib.createDeflateRaw;
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  const watch: DeflateWatch = { made: [], streams: [], earlyStarts: 0, queuedAtEnd: [], release: () => open() };
  vi.spyOn(zlib, 'createDeflateRaw').mockImplementation((options) => {
    if (watch.made.some((earlier) => !earlier.readableEnded && !earlier.destroyed)) watch.earlyStarts++;
    const input = watch.made.reduce((n, earlier) => n + earlier.bytesWritten, 0);
    const z = real(options);
    const index = watch.made.push(z) - 1;
    watch.streams.push({ level: options?.level ?? -1, input });
    const end = (z.end as unknown as (...args: unknown[]) => unknown).bind(z);
    (z as unknown as Record<string, unknown>).end = (...args: unknown[]): unknown => {
      watch.queuedAtEnd[index] = z.writableLength;
      return end(...args);
    };
    if (index === 0) {
      (z as unknown as Record<string, unknown>).end = (...args: unknown[]): unknown => {
        watch.queuedAtEnd[index] = z.writableLength;
        if (opts.hold === true) {
          void opened.then(() => { if (!z.destroyed) end(...args); });
          return z;
        }
        const result = end(...args);
        opts.afterEnd?.();
        return result;
      };
    }
    return z;
  });
  return watch;
}

/** The stretches a packed entry is expected to have: each one's level and where it begins (input so far). */
const stretches = (...steps: [number, number][]): { level: number; input: number }[] =>
  steps.map(([level, input]) => ({ level, input }));

/** Odd small pieces (600 to 8000 bytes, seeded), as restic's chunks often are on Linux. */
async function* oddPieces(data: Buffer, seed: number): AsyncGenerator<Buffer> {
  let x = seed >>> 0 || 1;
  for (let at = 0; at < data.length;) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    const length = 600 + (x % 7401);
    yield data.subarray(at, at + length);
    at += length;
  }
}

/** The most reactions (then, await, race) that any one promise collected while `run` ran (V8's promise hooks). */
async function mostReactionsOnOnePromise(run: () => Promise<void>): Promise<number> {
  const reactions = new WeakMap<object, number>();
  let most = 0;
  const stop = v8.promiseHooks.onInit((_promise: Promise<unknown>, parent: Promise<unknown> | undefined) => {
    if (parent === undefined) return;
    const n = (reactions.get(parent) ?? 0) + 1;
    reactions.set(parent, n);
    if (n > most) most = n;
  });
  try {
    await run();
  } finally {
    stop();
  }
  return most;
}

describe('zlib, as the writer uses it', () => {
  it('ends a stream with a sync flush byte-aligned without a final block, and such streams plus the final block inflate to their input', async () => {
    // What the writer pushes after the last stretch is what zlib gives for nothing at ZIP_LEVEL.
    expect(zlib.deflateRawSync(Buffer.alloc(0), { level: ZIP_LEVEL }).toString('hex')).toBe(DEFLATE_FINAL_BLOCK_HEX);
    const stretch = async (level: number, data: Buffer): Promise<Buffer> => {
      const z = zlib.createDeflateRaw({ level, finishFlush: zlib.constants.Z_SYNC_FLUSH });
      const out = buffer(z);
      z.end(data);
      return out;
    };
    const zeros = Buffer.alloc(MIB);
    const random = seeded(MIB, 41);
    const packed = await stretch(ZIP_LEVEL, zeros);
    const stored = await stretch(zlib.constants.Z_NO_COMPRESSION, random);
    for (const out of [packed, stored]) {
      // Ends on the empty stored block of a sync flush; without a final block a full inflate finds no end.
      expect(out.subarray(-4).toString('hex')).toBe('0000ffff');
      expect(() => zlib.inflateRawSync(out)).toThrow();
    }
    expect(packed.length).toBeLessThan(64 * 1024);
    expect(stored.length).toBeGreaterThan(MIB);
    const final = Buffer.from(DEFLATE_FINAL_BLOCK_HEX, 'hex');
    expect(zlib.inflateRawSync(Buffer.concat([packed, stored, packed, final])).equals(Buffer.concat([zeros, random, zeros]))).toBe(true);
  });
});

describe('ZipWriter, packing only while it pays', () => {
  it('packs the start and stops packing where the bytes stop shrinking', async () => {
    const watch = watchDeflate();
    const data = zerosThenRandom(KIB64 + 24 * MIB, 31);
    const zip = await zipOfPieces([{ kind: 'file', name: 'abbild.iso', data }]);
    const entry = byName(zipEntries(zip), 'abbild.iso');
    expect(entry).toMatchObject({ method: 8, flags: 8 });
    expect(entry.content.equals(data)).toBe(true);
    // Deflate makes bytes that do not pack at most a few hundredths of a percent larger, at level 2 as at level 0
    // (5 bytes per stored block of 64 KiB; zlib's own bound for level 2 is about 0.03 %), and the stretches cost
    // 7 bytes per entry and 5 per change of the level: the bound is the size and 0.1 %.
    expect(compressedSize(zip, entry)).toBeLessThanOrEqual(data.length + data.length / 1000);
    // The first window (the zeros and 4 MiB less 64 KiB of random bytes) packs to about 98.5 %: changed at its end.
    expect(watch.streams).toEqual(stretches([ZIP_LEVEL, 0], [0, ZIP_WATCH_WINDOW]));
    expect(watch.earlyStarts).toBe(0);
  }, 30_000);

  it('starts packing again when the bytes shrink again', async () => {
    const watch = watchDeflate();
    const random = 40 * MIB;
    const data = Buffer.concat([zerosThenRandom(KIB64 + random, 32), Buffer.alloc(40 * MIB)]);
    const zip = await zipOfPieces([{ kind: 'file', name: 'platte.img', data }]);
    const entry = byName(zipEntries(zip), 'platte.img');
    expect(entry.method).toBe(8);
    expect(entry.content.equals(data)).toBe(true);
    // Level 0 from the first window's end; a sample every 32 MiB: at 36 MiB (random, stays), at 68 MiB (zeros, packs).
    expect(watch.streams).toEqual(stretches([ZIP_LEVEL, 0], [0, ZIP_WATCH_WINDOW], [ZIP_LEVEL, ZIP_WATCH_WINDOW + 2 * ZIP_RETRY_EVERY]));
    // At most: the random part as it is, the zeros of one retry interval as they are (stored until the sample
    // finds them), and 1 MiB for every block header, the stretches' 7 + 2 * 5 bytes and the zeros packed.
    expect(compressedSize(zip, entry)).toBeLessThanOrEqual(random + ZIP_RETRY_EVERY + MIB);
    expect(watch.earlyStarts).toBe(0);
  }, 30_000);

  it('keeps packing a file that shrinks to its end', async () => {
    const watch = watchDeflate();
    const data = prose(24 * MIB, 33);
    const zip = await zipOfPieces([{ kind: 'file', name: 'text.txt', data }]);
    const entry = byName(zipEntries(zip), 'text.txt');
    expect(entry.method).toBe(8);
    expect(entry.content.equals(data)).toBe(true);
    expect(compressedSize(zip, entry)).toBeLessThan(data.length / 2);
    // One stretch: no change of the level.
    expect(watch.streams).toEqual(stretches([ZIP_LEVEL, 0]));
  }, 30_000);

  it('leaves a stored entry alone', async () => {
    const watch = watchDeflate();
    const data = seeded(8 * MIB, 34);
    const zip = await zipOfPieces([{ kind: 'file', name: 'zufall.bin', data }]);
    const entry = byName(zipEntries(zip), 'zufall.bin');
    expect(entry.method).toBe(0);
    expect(entry.content.equals(data)).toBe(true);
    // No deflate stream at all.
    expect(watch.streams).toEqual([]);
  });

  it('switches right at the boundaries of a window', async () => {
    const W = ZIP_WATCH_WINDOW;
    const cases: { name: string; data: Buffer; switchAt: number | null }[] = [
      { name: 'one byte short of a window', data: zerosThenRandom(W - 1, 35), switchAt: null },
      { name: 'ends at the end of a window that packs', data: prose(W, 36), switchAt: null },
      // The change is decided as the body ends: the first stretch ends, no empty second one follows.
      { name: 'ends at the end of the window that switches', data: zerosThenRandom(W, 37), switchAt: W },
      { name: 'one byte into the next window', data: zerosThenRandom(W + 1, 38), switchAt: W },
      { name: 'a switch decided on the last window', data: Buffer.concat([prose(2 * W, 39), seeded(W, 40)]), switchAt: 3 * W },
    ];
    for (const c of cases) {
      vi.restoreAllMocks();
      const watch = watchDeflate();
      const zip = await zipOfPieces([{ kind: 'file', name: 'x.bin', data: c.data }, { kind: 'file', name: 'danach.txt', data: TEXT_4K }]);
      const entries = zipEntries(zip);
      expect(byName(entries, 'x.bin').method, c.name).toBe(8);
      expect(byName(entries, 'x.bin').content.equals(c.data), c.name).toBe(true);
      expect(byName(entries, 'danach.txt').content.equals(TEXT_4K), c.name).toBe(true);
      const second: [number, number][] = c.switchAt !== null && c.switchAt < c.data.length ? [[0, c.switchAt]] : [];
      expect({ name: c.name, streams: watch.streams }).toEqual({ name: c.name, streams: stretches([ZIP_LEVEL, 0], ...second) });
      expect(watch.earlyStarts, c.name).toBe(0);
    }
  }, 30_000);

  it('finishes an entry whose body ends while a switch is pending', async () => {
    const watch = watchDeflate({ hold: true });
    // The change is decided after the last piece: the body has nothing more to give while the stretch ends.
    const data = zerosThenRandom(ZIP_WATCH_WINDOW, 43);
    const writer = new ZipWriter();
    const bytes = buffer(writer.stream);
    const adding = writer.addFile('x.bin', 0o644, M, data.length, chunks(data, KIB64));
    await vi.waitFor(() => expect(watch.made[0]?.bytesWritten).toBe(ZIP_WATCH_WINDOW), SLOW);
    expect(await isPending(adding)).toBe(true);
    watch.release();
    await adding;
    await writer.finish();
    // zipEntries checks the descriptor against the central header and the content against CRC and size.
    const entry = byName(zipEntries(await bytes), 'x.bin');
    expect(entry.method).toBe(8);
    expect(entry.content.equals(data)).toBe(true);
    expect(watch.streams).toEqual(stretches([ZIP_LEVEL, 0]));
  }, 30_000);

  it('fails a body that turns out too short or too long while a switch is pending', async () => {
    const W = ZIP_WATCH_WINDOW;
    for (const c of [
      { name: 'fewer', size: W + 1000, data: zerosThenRandom(W, 44) },
      { name: 'more', size: W, data: zerosThenRandom(W + 1, 45) },
    ]) {
      vi.restoreAllMocks();
      const watch = watchDeflate({ hold: true });
      const writer = new ZipWriter();
      let ended = false;
      writer.stream.on('end', () => { ended = true; });
      writer.stream.on('data', () => {});
      const closed = once(writer.stream, 'close');
      const adding = writer.addFile('x.bin', 0o644, M, c.size, chunks(c.data, KIB64));
      adding.catch(() => {});
      await vi.waitFor(() => expect(watch.made[0]?.bytesWritten, c.name).toBe(W), SLOW);
      expect(await isPending(adding), c.name).toBe(true);
      watch.release();
      await expect(adding, c.name).rejects.toThrow(`than its size of ${c.size} bytes`);
      await closed;
      expect(ended, c.name).toBe(false);
      expect(watch.made.length, c.name).toBe(1);
    }
  }, 30_000);

  it('rejects the add at once on destroy while a switch is pending, and pushes nothing more', async () => {
    // held: the first stretch's end() has not reached zlib yet. in flight: it has, its output is still coming.
    for (const variant of ['held', 'in flight'] as const) {
      vi.restoreAllMocks();
      const err = new Error(`restic gescheitert (${variant})`);
      const writer = new ZipWriter();
      const push = vi.spyOn(writer.stream, 'push');
      let pushedBefore = -1;
      const destroy = (): void => {
        pushedBefore = push.mock.calls.length;
        writer.destroy(err);
      };
      const watch = watchDeflate(variant === 'held' ? { hold: true } : { afterEnd: destroy });
      let ended = false;
      writer.stream.on('end', () => { ended = true; });
      writer.stream.on('data', () => {});
      const data = zerosThenRandom(2 * ZIP_WATCH_WINDOW, 46);
      const adding = writer.addFile('x.bin', 0o644, M, data.length, chunks(data, KIB64));
      adding.catch(() => {});
      if (variant === 'held') {
        await vi.waitFor(() => expect(watch.made[0]?.bytesWritten).toBe(ZIP_WATCH_WINDOW), SLOW);
        destroy();
      }
      await expect(adding, variant).rejects.toBe(err);
      expect(pushedBefore, variant).toBeGreaterThan(0);
      watch.release();
      await vi.waitFor(() => expect(watch.made[0]!.destroyed, variant).toBe(true), SLOW);
      await expect(writer.finish(), variant).rejects.toBe(err);
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      expect(push.mock.calls.length, variant).toBe(pushedBefore);
      expect(ended, variant).toBe(false);
      // No stretch after the destroy.
      expect(watch.made.length, variant).toBe(1);
    }
  }, 30_000);

  it('fails a body shorter or longer than its size while at level 0', async () => {
    const W = ZIP_WATCH_WINDOW;
    for (const c of [
      { name: 'fewer', size: 2 * W + 1000, data: zerosThenRandom(2 * W, 47) },
      { name: 'more', size: 2 * W, data: zerosThenRandom(2 * W + 1, 48) },
    ]) {
      vi.restoreAllMocks();
      const watch = watchDeflate();
      const writer = new ZipWriter();
      let ended = false;
      writer.stream.on('end', () => { ended = true; });
      writer.stream.on('data', () => {});
      const closed = once(writer.stream, 'close');
      await writer.addFile('vorher.txt', 0o644, M, 3, chunks(Buffer.from('abc')));
      const failed = writer.addFile('x.bin', 0o644, M, c.size, chunks(c.data, KIB64));
      await expect(failed, c.name).rejects.toThrow(`than its size of ${c.size} bytes`);
      await closed;
      const error = await failed.then(() => null, (e: unknown) => e);
      await expect(writer.finish(), c.name).rejects.toBe(error);
      expect(ended, c.name).toBe(false);
      expect(writer.count, c.name).toBe(1);
      expect(watch.streams, c.name).toEqual(stretches([ZIP_LEVEL, 0], [0, W]));
      await vi.waitFor(() => expect(watch.made[1]!.destroyed, c.name).toBe(true), SLOW);
    }
  }, 30_000);

  it('changes the level in both directions with odd small pieces, also while the last write is in flight', async () => {
    // Pieces of 600 to 8000 bytes stay below the stream's high-water mark: a stretch ends while writes are still
    // queued in it, the usual case with restic's chunks on Linux. Seed 53 puts bytes in the queue at both changes
    // and at the destroy, with buffers of 16 KiB (Windows) as of 64 KiB (asserted below, not hoped for).
    const data = Buffer.concat([zerosThenRandom(KIB64 + 6 * MIB, 51), Buffer.alloc(34 * MIB)]);
    const watch = watchDeflate();
    const writer = new ZipWriter();
    const bytes = buffer(writer.stream);
    await writer.addFile('klein.img', 0o644, M, data.length, oddPieces(data, 53));
    await writer.finish();
    const entry = byName(zipEntries(await bytes), 'klein.img');
    expect(entry.method).toBe(8);
    expect(entry.content.equals(data)).toBe(true);
    expect(watch.streams.map((s) => s.level)).toEqual([ZIP_LEVEL, 0, ZIP_LEVEL]);
    // Each change at the first piece boundary at or past its mark.
    expect(watch.streams[1]!.input).toBeGreaterThanOrEqual(ZIP_WATCH_WINDOW);
    expect(watch.streams[1]!.input).toBeLessThan(ZIP_WATCH_WINDOW + 8000);
    expect(watch.streams[2]!.input - watch.streams[1]!.input).toBeGreaterThanOrEqual(ZIP_RETRY_EVERY);
    expect(watch.streams[2]!.input - watch.streams[1]!.input).toBeLessThan(ZIP_RETRY_EVERY + 8000);
    expect(watch.earlyStarts).toBe(0);
    // The first stretch ended while bytes of it were still queued in its stream (13 391 on the development PC). Only
    // the first change is asserted: no timer runs between its writes and its end(), so the queue is the same on every
    // machine; before the second change the sample's deflateRaw lets zlib work on the queue (4 095 bytes here).
    expect(watch.queuedAtEnd[0]).toBeGreaterThan(0);

    // A destroy right after the first stretch's end(), its last small write still in zlib: rejects at once, no hang.
    vi.restoreAllMocks();
    const err = new Error('restic gescheitert');
    const second = new ZipWriter();
    let ended = false;
    second.stream.on('end', () => { ended = true; });
    second.stream.on('data', () => {});
    const push = vi.spyOn(second.stream, 'push');
    let pushedBefore = -1;
    const watchSecond = watchDeflate({
      afterEnd: () => {
        pushedBefore = push.mock.calls.length;
        second.destroy(err);
      },
    });
    await expect(second.addFile('klein.img', 0o644, M, data.length, oddPieces(data, 53))).rejects.toBe(err);
    expect(watchSecond.queuedAtEnd[0]).toBeGreaterThan(0);
    await vi.waitFor(() => expect(watchSecond.made[0]!.destroyed).toBe(true), SLOW);
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(push.mock.calls.length).toBe(pushedBefore);
    expect(ended).toBe(false);
    expect(watchSecond.made.length).toBe(1);
  }, 30_000);

  it('ends its work and returns the body on destroy while a piece waits for zlib to take more', async () => {
    const watch = watchDeflate();
    const writer = new ZipWriter();
    // Nobody reads: the ZIP stream fills, the stretch's output fills, and the next piece waits for 'drain'.
    let returned = false;
    const piece = Buffer.alloc(KIB64);
    async function* zeros(): AsyncGenerator<Buffer> {
      try {
        for (let i = 0; i < 1024; i++) yield piece;
      } finally {
        returned = true;
      }
    }
    const adding = writer.addFile('null.bin', 0o644, M, 1024 * KIB64, zeros());
    adding.catch(() => {});
    await vi.waitFor(() => expect(watch.made[0]?.writableNeedDrain).toBe(true), SLOW);
    expect(await isPending(adding)).toBe(true);
    const err = new Error('restic gescheitert');
    writer.destroy(err);
    await expect(adding).rejects.toBe(err);
    // The work behind the add ends too: the waiting piece is woken by the stretch's failure, the body returned.
    await vi.waitFor(() => expect(returned).toBe(true), { timeout: 10_000, interval: 10 });
    expect(watch.made[0]!.destroyed).toBe(true);
  }, 30_000);

  it('ends a packed entry with exactly one final block', async () => {
    // tar.exe would notice a doubled block, unzip and zipEntries would not: the inflater must take every packed byte.
    const W = ZIP_WATCH_WINDOW;
    const items: Item[] = [
      { kind: 'file', name: 'ohne-wechsel.txt', data: prose(MIB, 54) },
      { kind: 'file', name: 'mit-wechsel.iso', data: zerosThenRandom(W + MIB, 55) },
      { kind: 'file', name: 'danach.txt', data: TEXT_4K },
    ];
    const watch = watchDeflate();
    const zip = await zipOfPieces(items);
    expect(watch.streams.map((s) => s.level)).toEqual([ZIP_LEVEL, ZIP_LEVEL, 0]);
    const entries = zipEntries(zip);
    for (const [name, nextName] of [['ohne-wechsel.txt', 'mit-wechsel.iso'], ['mit-wechsel.iso', 'danach.txt']] as const) {
      const e = byName(entries, name);
      expect(e).toMatchObject({ method: 8, flags: 8, zip64: false });
      const { csize } = descriptorBefore(zip, byName(entries, nextName).offset, 16);
      const dataStart = e.offset + 30 + zip.readUInt16LE(e.offset + 26) + zip.readUInt16LE(e.offset + 28);
      const inflated = zlib.inflateRawSync(zip.subarray(dataStart, dataStart + csize), { info: true }) as unknown as
        { buffer: Buffer; engine: zlib.InflateRaw };
      expect({ name, taken: inflated.engine.bytesWritten }).toEqual({ name, taken: csize });
      expect(inflated.buffer.equals(e.content), name).toBe(true);
    }
  }, 30_000);

  it('collects no reaction per piece on a promise that lives as long as the entry', async () => {
    // 10 000 pieces of 16 KiB: with a high-water mark of 16 KiB (Windows) each fills the deflate stream's queue and
    // waits for 'drain'; with 64 KiB every fourth does. Either way thousands of waits.
    const piece = Buffer.alloc(16 * 1024);
    async function* zeros(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 10_000; i++) yield piece;
    }
    const writer = new ZipWriter();
    writer.stream.on('data', () => {});
    const most = await mostReactionsOnOnePromise(async () => {
      await writer.addFile('null.bin', 0o644, M, 10_000 * piece.length, zeros());
    });
    expect(most).toBeLessThan(100);
  }, 30_000);

  it('collects no reaction per add on a promise that lives as long as the ZIP', async () => {
    const writer = new ZipWriter();
    writer.stream.on('data', () => {});
    const most = await mostReactionsOnOnePromise(async () => {
      for (let i = 0; i < 5000; i++) {
        await writer.addDir(`d${i}`, 0o755, M);
        await writer.addFile(`f${i}.txt`, 0o644, M, 0, chunks(Buffer.alloc(0)));
      }
    });
    expect(most).toBeLessThan(100);
    // Every ending as before: a destroy rejects the next add and finish() with its error.
    const err = new Error('restic gescheitert');
    writer.destroy(err);
    await expect(writer.addDir('x', 0o755, M)).rejects.toBe(err);
    await expect(writer.finish()).rejects.toBe(err);
  }, 30_000);

  it('writes deflate streams that change their level, which the tools of the system unpack', async () => {
    const watch = watchDeflate();
    const first = zerosThenRandom(KIB64 + 6 * MIB, 49);
    const items: Item[] = [
      { kind: 'dir', name: 'Gemischt' },
      { kind: 'file', name: 'Gemischt/abbild.iso', data: first },
      // Random to 6 MiB, then zeros: level 0 from 4 MiB on, back to level 2 at the sample after 32 MiB at level 0.
      { kind: 'file', name: 'Gemischt/platte.img', data: Buffer.concat([zerosThenRandom(KIB64 + 6 * MIB, 50), Buffer.alloc(34 * MIB)]) },
    ];
    const zip = await zipOfPieces(items);
    // The input counts on across both entries: the second begins where the first ended.
    const A = first.length;
    expect(watch.streams).toEqual(stretches(
      [ZIP_LEVEL, 0], [0, ZIP_WATCH_WINDOW],
      [ZIP_LEVEL, A], [0, A + ZIP_WATCH_WINDOW], [ZIP_LEVEL, A + ZIP_WATCH_WINDOW + ZIP_RETRY_EVERY],
    ));
    const entries = zipEntries(zip);
    expect(entries.filter((e) => e.name.endsWith('.iso') || e.name.endsWith('.img')).map((e) => e.method)).toEqual([8, 8]);
    const tools = await expectToolsUnpack(zip, items, { explorer: process.platform === 'win32' });
    expect(tools).toEqual(process.platform === 'win32' ? ['tar', 'expand', 'explorer'] : ['unzip']);
  }, 60_000);
});

function crc32(data: Buffer): number {
  // A small table CRC-32, independent of the writer's zlib.crc32.
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u32hex(v: number): string {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b.toString('hex');
}

function u64hex(v: number): string {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(v));
  return b.toString('hex');
}

/** The offsets at which a central header begins (scan for the signature where an entry's record sits). */
function centralOffsets(zip: Buffer): Set<number> {
  const out = new Set<number>();
  const end = zipEnd(zip);
  let p = Number(end.eocd64?.cdOffset ?? end.eocd.cdOffset);
  const n = Number(end.eocd64?.entries ?? end.eocd.entries);
  for (let i = 0; i < n; i++) {
    out.add(p);
    p += 46 + zip.readUInt16LE(p + 28) + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  return out;
}

/** A copy of `zip` with one bit of the byte at `at` flipped. */
function flipped(zip: Buffer, at: number): Buffer {
  const out = Buffer.from(zip);
  out[at] = out[at]! ^ 0x01;
  return out;
}

/**
 * A copy of a ZIP without ZIP64 with four junk bytes inserted at `at`; every central offset and the directory offset
 * of the end that lie at or after `at` move with them, so that only the gap is wrong.
 */
function insertAt(zip: Buffer, at: number): Buffer {
  const junk = Buffer.from('JUNK');
  const out = Buffer.concat([zip.subarray(0, at), junk, zip.subarray(at)]);
  const moved = (v: number): number => (v >= at ? v + junk.length : v);
  for (const central of centralOffsets(zip)) {
    const c = moved(central);
    out.writeUInt32LE(moved(out.readUInt32LE(c + 42)), c + 42);
  }
  const eocd = out.length - 22;
  out.writeUInt32LE(moved(out.readUInt32LE(eocd + 16)), eocd + 16);
  return out;
}

/** The packed size of an entry: from its local header to the next record, less header and descriptor. */
function compressedSize(zip: Buffer, e: ZipEntryInfo): number {
  const local = 30 + zip.readUInt16LE(e.offset + 26) + zip.readUInt16LE(e.offset + 28);
  const offsets = [...centralOffsets(zip)];
  const entries = zipEntries(zip).map((x) => x.offset).filter((o) => o > e.offset);
  const next = entries.length > 0 ? Math.min(...entries) : Math.min(...offsets);
  const descriptor = (e.flags & 8) !== 0 ? (e.zip64 ? 24 : 16) : 0;
  return next - e.offset - local - descriptor;
}
