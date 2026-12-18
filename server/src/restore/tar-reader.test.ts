import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { TAR_PAX_MAX } from './caps.ts';
import { readTar, TarFormatError, type TarEntry, type TarFormatWhat } from './tar-reader.ts';
import { tarCorrupt, tarOf, type TarOfEntry } from './tar-tools.test-helper.ts';

// The reader on tars that tarOf writes as Go's archive/tar (restic's writer) does. The tars of the real restic are read
// in tar-reader.int.test.ts (task 3a).

const BLOCK = 512;
const MTIME = 1_796_133_080;
const V = 'Vertr\u00e4ge';
const AE = '\u00e4';

/** The tar in pieces of `size` bytes (the last one shorter), as a stream delivers it. */
async function* source(tar: Buffer, size = 4096): AsyncGenerator<Buffer> {
  for (let at = 0; at < tar.length; at += size) yield tar.subarray(at, at + size);
}

interface Read {
  path: string;
  parts: { name: string; exact: boolean; bytes: string }[];
  kind: TarEntry['kind'];
  mode: number;
  mtime: number;
  size: number;
  linkTarget: string;
  body: string;
}

/** Every entry of the tar with its whole body (hex for parts' bytes, latin1 for the body). */
async function readAll(tar: Buffer, size?: number): Promise<Read[]> {
  const out: Read[] = [];
  for await (const entry of readTar(source(tar, size))) {
    const chunks: Buffer[] = [];
    for await (const chunk of entry.body) chunks.push(chunk);
    out.push({
      path: entry.parts.map((p) => p.name).join('/'),
      parts: entry.parts.map((p) => ({ name: p.name, exact: p.exact, bytes: p.bytes.toString('hex') })),
      kind: entry.kind, mode: entry.mode, mtime: entry.mtime, size: entry.size, linkTarget: entry.linkTarget,
      body: Buffer.concat(chunks).toString('latin1'),
    });
  }
  return out;
}

/** The error reading the whole tar ends with; fails when it ends without one. */
async function errorOf(tar: Buffer, size?: number): Promise<unknown> {
  try {
    await readAll(tar, size);
  } catch (err) {
    return err;
  }
  throw new Error('the tar was read without an error');
}

/** The error is a TarFormatError of `what` whose message names nothing of the tar. */
async function expectFormatError(tar: Buffer, what: TarFormatWhat, names: string[] = []): Promise<void> {
  const err = await errorOf(tar);
  expect(err).toBeInstanceOf(TarFormatError);
  const formatError = err as TarFormatError;
  expect({ what: formatError.what, name: formatError.name, message: formatError.message })
    .toEqual({ what, name: 'TarFormatError', message: `tar: ${what}` });
  for (const name of names) expect(formatError.message).not.toContain(name);
}

/** A PAX record `<len> <key>=<value>\n` of exactly `total` bytes. */
function paxRecordOfLength(key: string, total: number): Buffer {
  const value = 'a'.repeat(total - String(total).length - key.length - 3);
  return Buffer.from(`${total} ${key}=${value}\n`, 'ascii');
}

/** A PAX record `<len> <key>=<value>\n` whose length counts its bytes (as Go's formatPAXRecord). */
function paxRecord(key: string, value: string | Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(` ${key}=`), Buffer.from(value), Buffer.from('\n')]);
  let size = body.length + String(body.length).length;
  if (String(size).length + body.length !== size) size = String(size).length + body.length;
  return Buffer.concat([Buffer.from(String(size)), body]);
}

/** A hand-made PAX header entry for tarOf, holding exactly `records`. */
function paxHeader(...records: Buffer[]): TarOfEntry {
  return { name: 'PaxHeaders.0/a', kind: 'file', typeflag: 'x', content: Buffer.concat(records) };
}

describe('readTar', () => {
  it('reads files, folders and links as restic writes them', async () => {
    const tar = tarOf([
      { name: 'Dokumente/Bilder', kind: 'dir', mode: 0o755, mtime: MTIME },
      { name: 'Dokumente/Bilder/Foto.jpg', kind: 'file', content: Buffer.from('gross\n'), mode: 0o640, mtime: MTIME + 1 },
      { name: 'Dokumente/link.txt', kind: 'link', target: 'leer.txt', mode: 0o777, mtime: MTIME + 2 },
      { name: 'Dokumente/p', kind: 'file', mode: 0o600, mtime: MTIME + 3 },
    ]);
    const part = (name: string) => ({ name, exact: true, bytes: Buffer.from(name).toString('hex') });
    expect(await readAll(tar)).toEqual([
      { path: 'Dokumente/Bilder', parts: [part('Dokumente'), part('Bilder')], kind: 'dir', mode: 0o755, mtime: MTIME,
        size: 0, linkTarget: '', body: '' },
      { path: 'Dokumente/Bilder/Foto.jpg', parts: [part('Dokumente'), part('Bilder'), part('Foto.jpg')], kind: 'file',
        mode: 0o640, mtime: MTIME + 1, size: 6, linkTarget: '', body: 'gross\n' },
      { path: 'Dokumente/link.txt', parts: [part('Dokumente'), part('link.txt')], kind: 'link', mode: 0o777,
        mtime: MTIME + 2, size: 0, linkTarget: 'leer.txt', body: '' },
      { path: 'Dokumente/p', parts: [part('Dokumente'), part('p')], kind: 'file', mode: 0o600, mtime: MTIME + 3,
        size: 0, linkTarget: '', body: '' },
    ]);
  });

  it('takes path, linkpath, size and mtime from PAX, skipping every other record', async () => {
    const long = `Dokumente/${V}/${AE.repeat(60)}.txt`;
    const skipped = {
      mtime: '1796133080.75', uid: '0', gid: '4294967295', uname: 'root',
      'SCHILY.xattr.user.DOSATTRIB': Buffer.from([0x30, 0x78, 0x00, 0x0a, 0xff]),
      'SCHILY.acl.access': 'user::rw-',
    };
    const tar = tarOf([
      { name: long, kind: 'file', content: Buffer.from('inhalt'), mtime: 5, pax: skipped },
      { name: 'Dokumente/Verweis', kind: 'link', target: V, mtime: 5, pax: skipped },
      { name: 'Dokumente/drei.txt', kind: 'file', content: Buffer.from('abc'), pax: { size: '3' },
        rawSizeField: Buffer.from('00000000000\u0000', 'latin1') },
    ]);
    // The path is not ASCII and over 100 bytes: a PAX header comes first, its records count bytes.
    expect(String.fromCharCode(tar[156]!)).toBe('x');
    const entries = await readAll(tar);
    expect(entries.map((e) => [e.path, e.kind, e.mtime, e.size, e.linkTarget, e.body])).toEqual([
      [long, 'file', MTIME, 6, '', 'inhalt'],
      ['Dokumente/Verweis', 'link', MTIME, 0, V, ''],
      ['Dokumente/drei.txt', 'file', expect.any(Number), 3, '', 'abc'],
    ]);
    expect(entries[0]!.parts.map((p) => [p.name, p.exact])).toEqual([['Dokumente', true], [V, true], [`${AE.repeat(60)}.txt`, true]]);
    expect(entries[0]!.parts[1]!.bytes).toBe(Buffer.from(V, 'utf8').toString('hex'));
  });

  it('reads path and linkpath when other records follow them, as Go sorts them', async () => {
    // Go sorts every record of a PAX header by key: restic's read SCHILY.xattr.*, gid, linkpath, mtime, path, size, uid, uname.
    const name = `Dokumente/${V}/Gr\u00fc\u00dfe.txt`;
    const zero = Buffer.from('00000000000\u0000', 'latin1');
    const tar = tarOf([
      paxHeader(
        paxRecord('SCHILY.xattr.user.DOSATTRIB', Buffer.from([0x30, 0x0a, 0x00, 0xff])), paxRecord('gid', '4294967295'),
        paxRecord('mtime', '1796133080.5'), paxRecord('path', name), paxRecord('size', '5'), paxRecord('uid', '0'),
        paxRecord('uname', 'root'),
      ),
      { name: 'falsch', kind: 'file', content: Buffer.from('hallo'), rawSizeField: zero, mtime: 7 },
      paxHeader(paxRecord('linkpath', V), paxRecord('mtime', '1796133081'), paxRecord('path', 'Dokumente/Verkn\u00fcpfung'),
        paxRecord('uid', '0')),
      { name: 'auch-falsch', kind: 'link', target: 'ziel-falsch', mtime: 7 },
      { name: 'Dokumente/danach.txt', kind: 'file', content: Buffer.from('da') },
    ]);
    expect((await readAll(tar)).map((e) => [e.path, e.kind, e.size, e.mtime, e.linkTarget, e.body])).toEqual([
      [name, 'file', 5, MTIME, '', 'hallo'],
      ['Dokumente/Verkn\u00fcpfung', 'link', 0, MTIME + 1, V, ''],
      ['Dokumente/danach.txt', 'file', 2, expect.any(Number), '', 'da'],
    ]);
  });

  it('reads a long path from the ustar prefix', async () => {
    const name = 'Dokumente/' + 'S'.repeat(70) + '/' + 'Z'.repeat(50) + '/datei.txt';
    const tar = tarOf([{ name, kind: 'file', content: Buffer.from('x') }]);
    // No PAX header: the first header is the file's, its prefix field holds the folders, its name field the file.
    expect(String.fromCharCode(tar[156]!)).toBe('0');
    expect(tar[345]).not.toBe(0);
    const prefix = 'Dokumente/' + 'S'.repeat(70) + '/' + 'Z'.repeat(50);
    expect(tar.subarray(345, 345 + prefix.length + 1).toString('latin1')).toBe(`${prefix}\u0000`);
    expect(tar.subarray(0, 10).toString('latin1')).toBe('datei.txt\u0000');
    // tarOf writes the checksum as Go does: six octal digits, NUL, space.
    expect(tar.subarray(148, 156).toString('latin1')).toMatch(/^[0-7]{6}\u0000 $/u);
    const entries = await readAll(tar);
    expect(entries.map((e) => e.parts.map((p) => p.name))).toEqual([['Dokumente', 'S'.repeat(70), 'Z'.repeat(50), 'datei.txt']]);
    expect(entries[0]!.body).toBe('x');
  });

  it('reads a base-256 number', async () => {
    const rawSizeField = Buffer.from([0x80, ...Array<number>(10).fill(0), 0x03]);
    const tar = tarOf([
      { name: 'a.txt', kind: 'file', content: Buffer.from('abc'), rawSizeField },
      { name: 'b.txt', kind: 'file', content: Buffer.from('de') },
    ]);
    expect((await readAll(tar)).map((e) => [e.path, e.size, e.body])).toEqual([['a.txt', 3, 'abc'], ['b.txt', 2, 'de']]);
  });

  it('reads a size above 8 GiB from PAX and refuses the stream that ends inside it', async () => {
    // As restic writes a file of 9 GiB (probe Z8): PAX size, 0 in the ustar field. Here without the data.
    const tar = tarOf([{ name: 'gross.bin', kind: 'file', pax: { size: '9663676416' }, rawSizeField: Buffer.from('00000000000\u0000', 'latin1') }])
      .subarray(0, 3 * BLOCK + 100);
    const iterator = readTar(source(tar));
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect((first.value as TarEntry).size).toBe(9_663_676_416);
    await expect((async () => { for await (const chunk of (first.value as TarEntry).body) void chunk; })())
      .rejects.toMatchObject({ name: 'TarFormatError', what: 'truncated' });
  });

  it('reads a special entry as one without content', async () => {
    const tar = tarOf([
      { name: 'pipe', kind: 'file', typeflag: '6' },
      { name: 'zeichen', kind: 'file', typeflag: '3' },
      { name: 'block', kind: 'file', typeflag: '4' },
      { name: 'danach.txt', kind: 'file', content: Buffer.from('da') },
      // The other types of a file: the old '\0' and '7' (contiguous); a mode with the type bits of a regular file.
      { name: 'alt.txt', kind: 'file', typeflag: '\u0000', content: Buffer.from('alt') },
      { name: 'zusammen.txt', kind: 'file', typeflag: '7', content: Buffer.from('z'), mode: 0o104755 },
    ]);
    expect((await readAll(tar)).map((e) => [e.path, e.kind, e.size, e.body, e.mode])).toEqual([
      ['pipe', 'special', 0, '', 0o644], ['zeichen', 'special', 0, '', 0o644], ['block', 'special', 0, '', 0o644],
      ['danach.txt', 'file', 2, 'da', 0o644], ['alt.txt', 'file', 3, 'alt', 0o644], ['zusammen.txt', 'file', 1, 'z', 0o4755],
    ]);
  });

  it('marks a part whose bytes are no UTF-8 and keeps its bytes', async () => {
    const name = Buffer.concat([Buffer.from('Dokumente/'), Buffer.from([0x66, 0xff, 0x6f]), Buffer.from('/a.txt')]);
    const tar = tarOf([{ name, kind: 'file', content: Buffer.from('a') }]);
    const entries = await readAll(tar);
    expect(entries[0]!.parts).toEqual([
      { name: 'Dokumente', exact: true, bytes: Buffer.from('Dokumente').toString('hex') },
      { name: 'f\ufffdo', exact: false, bytes: '66ff6f' },
      { name: 'a.txt', exact: true, bytes: Buffer.from('a.txt').toString('hex') },
    ]);
  });

  it('refuses a tar that ends early, a wrong checksum, a hard link and a path with ..', async () => {
    const secret = 'Geheim-Name';
    const two = tarOf([
      { name: `${secret}/eins.txt`, kind: 'file', content: Buffer.from('x'.repeat(1000)) },
      { name: `${secret}/zwei.txt`, kind: 'file', content: Buffer.from('zwei') },
    ]);
    // truncated: without end blocks; with only one end block; in the content; in a header; in the padding; empty.
    await expectFormatError(two.subarray(0, two.length - 2 * BLOCK), 'truncated', [secret]);
    await expectFormatError(two.subarray(0, two.length - BLOCK), 'truncated', [secret]);
    await expectFormatError(two.subarray(0, BLOCK + 600), 'truncated', [secret]);
    await expectFormatError(two.subarray(0, 3 * BLOCK + 100), 'truncated', [secret]);
    await expectFormatError(two.subarray(0, BLOCK + 1010), 'truncated', [secret]);
    await expectFormatError(Buffer.alloc(0), 'truncated');
    // checksum: one byte of the name changed.
    await expectFormatError(tarCorrupt(two, 3, 0x41), 'checksum', [secret]);
    // type: a hard link; a GNU long name.
    await expectFormatError(tarOf([{ name: `${secret}/hart`, kind: 'link', target: 'a', typeflag: '1' }]), 'type', [secret]);
    await expectFormatError(tarOf([{ name: `${secret}/lang`, kind: 'file', content: Buffer.from('x'), typeflag: 'L' }]), 'type', [secret]);
    // path: '..', a '/' at the start, an empty part, '.', a file with a '/' at its end, an empty name.
    for (const name of ['a/../b', '/a', 'a//b', 'a/./b', '..', 'a/', '']) {
      await expectFormatError(tarOf([{ name, kind: 'file' }]), 'path');
    }
    await expectFormatError(tarOf([{ name: 'a//', kind: 'dir' }]), 'path');
    // trailing: something after the two end blocks; something after a single zero block.
    await expectFormatError(Buffer.concat([two, Buffer.from('x')]), 'trailing', [secret]);
    await expectFormatError(Buffer.concat([two.subarray(0, two.length - BLOCK), tarOf([{ name: 'c', kind: 'file' }])]), 'trailing');
    // pax: a record length that reaches over the end; a PAX header of TAR_PAX_MAX + 1 bytes.
    const withPax = tarOf([{ name: `${secret}/${V}.txt`, kind: 'file', content: Buffer.from('a') }]);
    expect(withPax.subarray(BLOCK, BLOCK + 2).toString('latin1')).toMatch(/^[1-8][0-9]$/u);
    await expectFormatError(tarCorrupt(withPax, BLOCK, 0x39), 'pax', [secret]);
    const paxOf = (total: number) => tarOf([
      { name: 'PaxHeaders.0/a.txt', kind: 'file', typeflag: 'x', content: paxRecordOfLength('comment', total) },
      { name: 'a.txt', kind: 'file', content: Buffer.from('a') },
    ]);
    expect(parseInt(paxOf(TAR_PAX_MAX + 1).subarray(124, 135).toString('latin1'), 8)).toBe(TAR_PAX_MAX + 1);
    await expectFormatError(paxOf(TAR_PAX_MAX + 1), 'pax');
    // The largest PAX header still reads.
    expect((await readAll(paxOf(TAR_PAX_MAX))).map((e) => [e.path, e.body])).toEqual([['a.txt', 'a']]);
  });

  it('skips what a reader leaves of a body', async () => {
    const tar = tarOf([
      { name: 'eins.bin', kind: 'file', content: Buffer.alloc(5000, 0x31) },
      { name: 'zwei.txt', kind: 'file', content: Buffer.from('zwei') },
      { name: 'drei.txt', kind: 'file', content: Buffer.from('drei') },
    ]);
    const seen: [string, string][] = [];
    let index = 0;
    for await (const entry of readTar(source(tar, 1000))) {
      // The first body is not read at all, the second only one chunk of; the third whole.
      if (index === 1) {
        const it = entry.body[Symbol.asyncIterator]();
        await it.next();
      }
      if (index === 2) {
        const chunks: Buffer[] = [];
        for await (const chunk of entry.body) chunks.push(chunk);
        seen.push([entry.parts[0]!.name, Buffer.concat(chunks).toString('latin1')]);
      } else {
        seen.push([entry.parts[0]!.name, '']);
      }
      index++;
    }
    expect(seen).toEqual([['eins.bin', ''], ['zwei.txt', ''], ['drei.txt', 'drei']]);
  });

  it('refuses to hand on the rest of a body after the next entry was asked for', async () => {
    const tar = tarOf([
      { name: 'eins.bin', kind: 'file', content: Buffer.alloc(3000, 0x31) },
      { name: 'zwei.txt', kind: 'file', content: Buffer.from('zwei') },
    ]);
    const entries = readTar(source(tar, 1000));
    const first = (await entries.next()).value as TarEntry;
    const body = first.body[Symbol.asyncIterator]();
    expect((await body.next()).done).toBe(false);
    const second = (await entries.next()).value as TarEntry;
    expect(second.parts[0]!.name).toBe('zwei.txt');
    // A short file in a ZIP that looks whole is worse than an error.
    await expect(body.next()).rejects.toThrow();
    await entries.return(undefined);
  });

  it('reads the same entries whatever pieces the stream comes in', async () => {
    const tar = tarOf([
      { name: 'Dokumente/Bilder', kind: 'dir' },
      { name: `Dokumente/${V}/${AE.repeat(60)}.txt`, kind: 'file', content: Buffer.alloc(1300, 0x61),
        pax: { 'SCHILY.xattr.user.DOSATTRIB': Buffer.from([0x30, 0x0a, 0x00]) } },
      { name: 'Dokumente/' + 'S'.repeat(70) + '/' + 'Z'.repeat(50) + '/datei.txt', kind: 'file', content: Buffer.from('x') },
      { name: 'Dokumente/link', kind: 'link', target: V },
      { name: 'Dokumente/leer', kind: 'file' },
      { name: 'Dokumente/genau.bin', kind: 'file', content: Buffer.alloc(BLOCK, 0x62) },
    ]);
    const whole = await readAll(tar, tar.length);
    expect(whole.map((e) => e.size)).toEqual([0, 1300, 1, 0, 0, BLOCK]);
    for (const size of [1, 7, 511, 512, 513, 4096]) expect(await readAll(tar, size)).toEqual(whole);
  });

  it('reads no more of its source than the consumer of a body asks for', async () => {
    const tar = tarOf([
      { name: 'gross.bin', kind: 'file', content: Buffer.alloc(64 * 1024, 0x63) },
      { name: 'klein.txt', kind: 'file', content: Buffer.from('k') },
    ]);
    let pulled = 0;
    async function* counted(): AsyncGenerator<Buffer> {
      for await (const chunk of source(tar, BLOCK)) {
        pulled++;
        yield chunk;
      }
    }
    const entries = readTar(counted());
    const first = (await entries.next()).value as TarEntry;
    expect(pulled).toBe(1);
    const body = first.body[Symbol.asyncIterator]();
    const chunk = await body.next();
    expect(chunk.value).toHaveLength(BLOCK);
    await new Promise((resolve) => setImmediate(resolve));
    expect(pulled).toBe(2);
    let rest = (chunk.value as Buffer).length;
    for (let next = await body.next(); !next.done; next = await body.next()) rest += next.value.length;
    expect(rest).toBe(64 * 1024);
    expect(pulled).toBe(1 + 128);
    const second = (await entries.next()).value as TarEntry;
    expect(second.parts[0]!.name).toBe('klein.txt');
    await entries.return(undefined);
  });

  it('closes its source when the reader is left or fails', async () => {
    const tar = tarOf([{ name: 'a.txt', kind: 'file', content: Buffer.from('a') }, { name: 'b.txt', kind: 'file' }]);
    let closed = 0;
    async function* tracked(bytes: Buffer): AsyncGenerator<Buffer> {
      try {
        yield* source(bytes, BLOCK);
      } finally {
        closed++;
      }
    }
    const entries = readTar(tracked(tar));
    await entries.next();
    await entries.return(undefined);
    expect(closed).toBe(1);
    const failing = readTar(tracked(tarCorrupt(tar, 2 * BLOCK + 3, 0x41)));
    await expect((async () => { for await (const entry of failing) void entry; })()).rejects.toMatchObject({ what: 'checksum' });
    expect(closed).toBe(2);
  });

  it('keeps a byte order mark at the start of a name', async () => {
    const tar = tarOf([{ name: '\ufeffa.txt', kind: 'file' }]);
    const [entry] = await readAll(tar);
    expect(entry!.parts).toEqual([{ name: '\ufeffa.txt', exact: true, bytes: 'efbbbf612e747874' }]);
  });

  it('reads no data after the header of a folder, whatever its size field says', async () => {
    // Go writes no data for a type that is only a header (writer.go: isHeaderOnlyType) and keeps the size in its field.
    const tar = tarOf([
      { name: 'Ordner', kind: 'dir', rawSizeField: Buffer.from('00000001750\u0000', 'latin1') },
      { name: 'Ordner/a.txt', kind: 'file', content: Buffer.from('a') },
    ]);
    expect((await readAll(tar)).map((e) => [e.path, e.kind, e.size, e.body])).toEqual([
      ['Ordner', 'dir', 0, ''], ['Ordner/a.txt', 'file', 1, 'a'],
    ]);
  });

  it('skips a global PAX header and floors a PAX time before 1970', async () => {
    const tar = tarOf([
      { name: 'pax_global_header', kind: 'file', typeflag: 'g', content: Buffer.from('15 path=anders\n') },
      { name: 'a.txt', kind: 'file', pax: { mtime: '-1.5' } },
    ]);
    expect((await readAll(tar)).map((e) => [e.path, e.mtime])).toEqual([['a.txt', -2]]);
  });

  it('refuses PAX headers it cannot apply and numbers it cannot read', async () => {
    const record = paxRecord;
    const x = (content: Buffer): TarOfEntry => paxHeader(content);
    const file: TarOfEntry = { name: 'a', kind: 'file', content: Buffer.from('a') };
    // Go's lengths count bytes and themselves: '9 size=3\n' is 9 bytes, the umlaut is 2, and a record of 98 bytes plus two digits grows to 101 with three.
    expect(record('size', '3').toString('latin1')).toBe('9 size=3\n');
    expect(record('path', '\u00e4').toString('latin1')).toBe('11 path=\u00c3\u00a4\n');
    expect(record('comment', 'a'.repeat(88)).toString('latin1')).toBe(`101 comment=${'a'.repeat(88)}\n`);
    expect((await readAll(tarOf([x(record('size', '1')), file]))).map((e) => [e.path, e.size])).toEqual([['a', 1]]);
    // A PAX header without its entry: at the end, before another PAX header, before a global one.
    await expectFormatError(tarOf([x(record('size', '1'))]), 'pax');
    await expectFormatError(tarOf([x(record('size', '1')), x(record('size', '1')), file]), 'pax');
    await expectFormatError(tarOf([x(record('size', '1')), { name: 'g', kind: 'file', typeflag: 'g' }, file]), 'pax');
    // Records that are no records: no '=', no '\n' at the end, a length that is no number, an empty key.
    await expectFormatError(tarOf([x(Buffer.from('8 sizes\n')), file]), 'pax');
    await expectFormatError(tarOf([x(Buffer.from('9 size=1x')), file]), 'pax');
    await expectFormatError(tarOf([x(Buffer.from('a size=1\n')), file]), 'pax');
    await expectFormatError(tarOf([x(Buffer.from('5 =1\n')), file]), 'pax');
    // Values it reads and cannot: a size or time that is no number, a path with NUL.
    await expectFormatError(tarOf([x(record('size', '1e3')), file]), 'pax');
    await expectFormatError(tarOf([x(record('mtime', 'gestern')), file]), 'pax');
    await expectFormatError(tarOf([x(record('path', Buffer.from([0x61, 0x00, 0x62]))), file]), 'pax');
    // A sparse file of GNU tar: its data is a map, not the content; restic never writes one.
    await expectFormatError(tarOf([x(record('GNU.sparse.major', '1')), file]), 'pax');
    // number: a size field with a digit that is not octal; a base-256 number over 2^53.
    await expectFormatError(tarOf([{ ...file, rawSizeField: Buffer.from('0000000009a\u0000', 'latin1') }]), 'number');
    await expectFormatError(tarOf([{ ...file, rawSizeField: Buffer.from([0x80, 0, 0, 0, 0x40, 0, 0, 0, 0, 0, 0, 0]) }]), 'number');
  });
});

describe('tarOf', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir !== null) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  /** The files and folders under `root` as 'a/b' (folders with '/'), each file with its content. */
  function tree(root: string, rel = ''): Map<string, string | null> {
    const out = new Map<string, string | null>();
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const name = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        out.set(`${name}/`, null);
        for (const [k, v] of tree(root, name)) out.set(k, v);
      } else {
        out.set(name, fs.readFileSync(path.join(root, name)).toString('latin1'));
      }
    }
    return out;
  }

  // A second implementation reads what tarOf writes: bsdtar (libarchive) as tar.exe on Windows, GNU tar on Linux.
  it.skipIf(process.platform !== 'win32' && process.platform !== 'linux')(
    'writes what the system tar lists and unpacks with the same names, sizes and types (Windows and Linux only)',
    async () => {
      const long = 'Dokumente/' + 'S'.repeat(70) + '/' + 'Z'.repeat(50) + '/datei.txt';
      const longPax = 'Dokumente/' + 'L'.repeat(120) + '.txt';
      const umlaut = `Dokumente/${V}/${AE.repeat(60)}.txt`;
      const entries: TarOfEntry[] = [
        { name: 'Dokumente/Bilder', kind: 'dir' },
        { name: 'Dokumente/Bilder/Foto.jpg', kind: 'file', content: Buffer.from('gross\n') },
        // ustar prefix and name.
        { name: long, kind: 'file', content: Buffer.alloc(700, 0x61) },
        // PAX path with umlauts (the length counts bytes) after a record with a binary value.
        { name: umlaut, kind: 'file', content: Buffer.from('abc'),
          pax: { 'SCHILY.xattr.user.DOSATTRIB': Buffer.from([0x30, 0x78, 0x00, 0x0a, 0xff]) } },
        // A long ASCII path in PAX, because the entry needs PAX anyway (as Go does: no split then).
        { name: longPax, kind: 'file', content: Buffer.from('lang'), pax: { mtime: '1796133080.75' } },
        { name: 'Dokumente/link.txt', kind: 'link', target: 'leer.txt' },
        { name: 'Dokumente/p', kind: 'file' },
      ];
      const tar = tarOf(entries);
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-of-'));
      const file = path.join(dir, 'probe.tar');
      fs.writeFileSync(file, tar);
      const tarExe = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
      const run = promisify(execFile);

      // The listing: type, size and (for names of only ASCII; the console's code page changes the others) the name.
      const { stdout } = await run(tarExe, ['-tvf', file]);
      const lines = stdout.split(/\r?\n/u).filter((line) => line !== '');
      const listed = lines.map((line) => {
        const gnu = /^(\S)\S*\s+\S+\/\S+\s+(\d+)\s+\d{4}-\d\d-\d\d\s+\d\d:\d\d(?::\d\d)?\s(.*)$/u.exec(line);
        const bsd = /^(\S)\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s(.*)$/u.exec(line);
        const match = gnu ?? bsd;
        if (match === null) throw new Error(`unexpected listing line: ${line}`);
        return { type: match[1], size: Number(match[2]), name: match[3] };
      });
      expect(listed.map((l) => [l.type, l.size])).toEqual([
        ['d', 0], ['-', 6], ['-', 700], ['-', 3], ['-', 4], ['l', 0], ['-', 0],
      ]);
      expect(listed.map((l) => l.name)).toEqual([
        'Dokumente/Bilder/', 'Dokumente/Bilder/Foto.jpg', long, expect.any(String), longPax,
        'Dokumente/link.txt -> leer.txt', 'Dokumente/p',
      ]);

      // Unpacked without the link (tar.exe needs rights for one): every name, every content.
      const out = path.join(dir, 'aus');
      fs.mkdirSync(out);
      await run(tarExe, ['-xf', file, '-C', out, '--exclude=Dokumente/link.txt']);
      expect(Object.fromEntries(tree(out))).toEqual({
        'Dokumente/': null,
        'Dokumente/Bilder/': null,
        'Dokumente/Bilder/Foto.jpg': 'gross\n',
        [`Dokumente/${'S'.repeat(70)}/`]: null,
        [`Dokumente/${'S'.repeat(70)}/${'Z'.repeat(50)}/`]: null,
        [long]: 'a'.repeat(700),
        [`Dokumente/${V}/`]: null,
        [umlaut]: 'abc',
        [longPax]: 'lang',
        'Dokumente/p': '',
      });
      // And the reader reads the same.
      expect((await readAll(tar)).map((e) => [e.path, e.kind, e.size])).toEqual([
        ['Dokumente/Bilder', 'dir', 0], ['Dokumente/Bilder/Foto.jpg', 'file', 6], [long, 'file', 700], [umlaut, 'file', 3],
        [longPax, 'file', 4], ['Dokumente/link.txt', 'link', 0], ['Dokumente/p', 'file', 0],
      ]);
    },
  );
});
