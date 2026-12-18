import { TAR_PAX_MAX } from './caps.ts';

// A streaming reader for the tar that `restic dump --archive=tar` writes (Go's archive/tar): ustar headers with the
// prefix field, PAX headers whose record lengths count bytes and whose values may be any bytes, numbers in octal or
// base-256, data padded to blocks of 512 bytes, two zero blocks at the end. It holds one header, one PAX header and one
// piece of its source at a time; a file's data goes on as it comes, and nothing is read before the consumer asks.
// Whatever it cannot read for sure is a TarFormatError: a tar that is not whole never ends like one.

export type TarKind = 'file' | 'dir' | 'link' | 'special';

/** One part of a path: its raw bytes, the name read from them, `exact` false when the bytes were no valid UTF-8 (then `name` holds U+FFFD). (F3) */
export interface TarPart { name: string; exact: boolean; bytes: Buffer }

export interface TarEntry {
  /** The path split at '/', without the '/' of a folder at its end; never empty, no part '', '.' or '..'. */
  parts: TarPart[];
  kind: TarKind;
  /** Permission bits only (mode & 0o7777). */
  mode: number;
  /** Seconds since 1970, whole (PAX mtime floored). */
  mtime: number;
  /** Bytes of content: for 'file' the size; 0 for 'dir', 'link', 'special'. */
  size: number;
  /** Only 'link': the target (PAX linkpath before the header field), read as UTF-8 with U+FFFD. */
  linkTarget: string;
  /** Exactly `size` bytes. Read it to its end before asking for the next entry, or leave it: the reader skips the rest. */
  body: AsyncIterable<Buffer>;
}

export type TarFormatWhat = 'truncated' | 'checksum' | 'number' | 'pax' | 'type' | 'path' | 'trailing';

/** The tar is not one this reader can read whole. The message names only `what`, never a name of the tar (F16). */
export class TarFormatError extends Error {
  readonly what: TarFormatWhat;

  constructor(what: TarFormatWhat) {
    super(`tar: ${what}`);
    this.name = 'TarFormatError';
    this.what = what;
  }
}

const BLOCK = 512;
const EMPTY = Buffer.alloc(0);
const SLASH = 0x2f;
/** Types that are only a header: whatever their size field says, Go writes and reads no data after them. */
const HEADER_ONLY = new Set(['1', '2', '3', '4', '5', '6']);
const KIND_OF: Readonly<Record<string, TarKind>> = {
  '0': 'file', '\u0000': 'file', '7': 'file', '5': 'dir', '2': 'link', '3': 'special', '4': 'special', '6': 'special',
};
// ignoreBOM: a name that begins with U+FEFF keeps it (the decoder would drop it otherwise).
const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const LENIENT_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });

/** The pieces of the input, pulled one at a time; it reads only when asked for bytes. */
class ByteSource {
  private readonly iterator: AsyncIterator<Buffer | Uint8Array>;
  private chunk: Buffer = EMPTY;
  private at = 0;
  private ended = false;
  private pulling = false;

  constructor(input: AsyncIterable<Buffer | Uint8Array>) {
    this.iterator = input[Symbol.asyncIterator]();
  }

  /** The next bytes, at most `max` and at least one, without a copy; null at the end of the input. */
  async next(max: number): Promise<Buffer | null> {
    if (this.at >= this.chunk.length && !(await this.pull())) return null;
    const count = Math.min(max, this.chunk.length - this.at);
    const out = this.chunk.subarray(this.at, this.at + count);
    this.at += count;
    return out;
  }

  /** Exactly `count` bytes; a copy only when they lie in more than one piece. The input ending first is `truncated`. */
  async exact(count: number): Promise<Buffer> {
    if (this.chunk.length - this.at >= count) {
      const out = this.chunk.subarray(this.at, this.at + count);
      this.at += count;
      return out;
    }
    const out = Buffer.alloc(count);
    let filled = 0;
    while (filled < count) {
      const part = await this.next(count - filled);
      if (part === null) throw new TarFormatError('truncated');
      part.copy(out, filled);
      filled += part.length;
    }
    return out;
  }

  /** Passes over `count` bytes; the input ending first is `truncated`. */
  async skip(count: number): Promise<void> {
    let left = count;
    while (left > 0) {
      const part = await this.next(left);
      if (part === null) throw new TarFormatError('truncated');
      left -= part.length;
    }
  }

  /** Reads the input to its end; false at the first byte that is not zero. */
  async restIsZero(): Promise<boolean> {
    for (;;) {
      const part = await this.next(Number.POSITIVE_INFINITY);
      if (part === null) return true;
      if (!isZero(part)) return false;
    }
  }

  /** Lets go of the input (a stream's iterator destroys the stream) unless it has ended. */
  async close(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    try {
      await this.iterator.return?.();
    } catch {
      // The error the reader ends with is the one to tell; the input's own end changes nothing about it.
    }
  }

  private async pull(): Promise<boolean> {
    if (this.pulling) throw new Error('tar: the input is read twice at the same time');
    this.pulling = true;
    try {
      while (!this.ended) {
        const result = await this.iterator.next();
        if (result.done === true) {
          this.ended = true;
          break;
        }
        const value = result.value;
        if (value.length === 0) continue;
        this.chunk = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        this.at = 0;
        return true;
      }
      this.chunk = EMPTY;
      this.at = 0;
      return false;
    } finally {
      this.pulling = false;
    }
  }
}

function isZero(bytes: Buffer): boolean {
  for (const b of bytes) if (b !== 0) return false;
  return true;
}

/** Zeros up to the next whole block after `size` bytes of data. */
function paddingOf(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

/** A text field: its bytes up to the first NUL. */
function field(block: Buffer, at: number, width: number): Buffer {
  const bytes = block.subarray(at, at + width);
  const nul = bytes.indexOf(0);
  return nul < 0 ? bytes : bytes.subarray(0, nul);
}

/** A number field: octal between spaces and NULs, or base-256 when its first byte has the top bit (Go's parseNumeric). */
function numberField(block: Buffer, at: number, width: number): number {
  const bytes = block.subarray(at, at + width);
  if ((bytes[0]! & 0x80) !== 0) {
    // Two's complement, big-endian; the second bit of the first byte gives the sign.
    const invert = (bytes[0]! & 0x40) !== 0 ? 0xff : 0;
    let value = 0n;
    for (let i = 0; i < bytes.length; i++) {
      let byte = bytes[i]! ^ invert;
      if (i === 0) byte &= 0x7f;
      value = (value << 8n) | BigInt(byte);
    }
    if (invert !== 0) value = -value - 1n;
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new TarFormatError('number');
    }
    return Number(value);
  }
  const text = bytes.toString('latin1').replace(/^[ \u0000]+|[ \u0000]+$/gu, '');
  if (text === '') return 0;
  if (!/^[0-7]+$/u.test(text)) throw new TarFormatError('number');
  return parseInt(text, 8);
}

/** The header's checksum: the sum of its bytes with the checksum field (148 to 155) counted as spaces. */
function checksumOk(block: Buffer): boolean {
  const text = block.subarray(148, 156).toString('latin1').replace(/^[ \u0000]+|[ \u0000]+$/gu, '');
  if (!/^[0-7]+$/u.test(text)) return false;
  let sum = 8 * 0x20;
  for (let i = 0; i < BLOCK; i++) if (i < 148 || i >= 156) sum += block[i]!;
  return parseInt(text, 8) === sum;
}

/** What a PAX header says about the entry after it; every other record is passed over. */
interface Pax { path?: Buffer; linkpath?: Buffer; size?: number; mtime?: number }

/** PAX records `<len> <key>=<value>\n` on the bytes: len counts bytes, a value is bytes (F1). */
function parsePax(data: Buffer): Pax {
  const pax: Pax = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space < 0) throw new TarFormatError('pax');
    const lengthText = data.toString('latin1', at, space);
    if (!/^[0-9]+$/u.test(lengthText)) throw new TarFormatError('pax');
    const end = at + parseInt(lengthText, 10);
    if (end <= space + 1 || end > data.length || data[end - 1] !== 0x0a) throw new TarFormatError('pax');
    const equals = data.indexOf(0x3d, space + 1);
    if (equals < 0 || equals >= end - 1 || equals === space + 1) throw new TarFormatError('pax');
    const key = data.toString('latin1', space + 1, equals);
    const value = data.subarray(equals + 1, end - 1);
    if (key.includes('\u0000')) throw new TarFormatError('pax');
    if (key === 'path' || key === 'linkpath') {
      if (value.includes(0)) throw new TarFormatError('pax');
      pax[key] = value;
    } else if (key === 'size') {
      pax.size = paxNumber(value, false);
    } else if (key === 'mtime') {
      pax.mtime = paxNumber(value, true);
    } else if (key.startsWith('GNU.sparse.')) {
      // A sparse file: its data would be a map and pieces, not the content. Go's writer never makes one.
      throw new TarFormatError('pax');
    }
    at = end;
  }
  return pax;
}

/** A decimal number of a PAX record; a time may have a sign and a fraction and is floored. */
function paxNumber(value: Buffer, time: boolean): number {
  const match = (time ? /^(-?)([0-9]+)(?:\.([0-9]*))?$/u : /^()([0-9]+)()$/u).exec(value.toString('latin1'));
  if (match === null) throw new TarFormatError('pax');
  let whole = Number(match[2]);
  if (!Number.isSafeInteger(whole)) throw new TarFormatError('pax');
  if (match[1] === '-') whole = /[1-9]/u.test(match[3] ?? '') ? -whole - 1 : -whole;
  return whole === 0 ? 0 : whole;
}

/** The parts of a path, split at '/' on the bytes (0x2F never stands inside a character of UTF-8). */
function partsOf(path: Buffer, kind: TarKind): TarPart[] {
  let end = path.length;
  if (kind === 'dir' && end > 0 && path[end - 1] === SLASH) end--;
  const parts: TarPart[] = [];
  let start = 0;
  for (;;) {
    const slash = path.indexOf(SLASH, start);
    const stop = slash < 0 || slash >= end ? end : slash;
    const bytes = Buffer.from(path.subarray(start, stop));
    if (bytes.length === 0 || (bytes.length === 1 && bytes[0] === 0x2e) || (bytes.length === 2 && bytes[0] === 0x2e && bytes[1] === 0x2e)) {
      throw new TarFormatError('path');
    }
    parts.push(partOf(bytes));
    if (stop === end) return parts;
    start = stop + 1;
  }
}

function partOf(bytes: Buffer): TarPart {
  try {
    return { name: EXACT_UTF8.decode(bytes), exact: true, bytes };
  } catch {
    return { name: LENIENT_UTF8.decode(bytes), exact: false, bytes };
  }
}

/** Where the reader is in the data of the entry it handed out last. */
interface Body { left: number; padding: number; stale: boolean }

async function* bodyOf(source: ByteSource, body: Body): AsyncGenerator<Buffer, void, void> {
  for (;;) {
    if (body.left === 0) return;
    // The reader has gone on to the next entry: what is left here is gone, and a short file must not look whole.
    if (body.stale) throw new Error('tar: the data of an entry is read after the next entry');
    const part = await source.next(body.left);
    if (part === null) throw new TarFormatError('truncated');
    body.left -= part.length;
    yield part;
  }
}

/**
 * The entries of the tar on `input`, in its order. Ends after the two end blocks; anything else is a TarFormatError.
 *
 * Leaving the reader (`return()`) closes `input` at once when no read is waiting on it. While a read of a body waits on an
 * input that does not move, `return()` does not come back until the input moves: Node queues the iterator's `return()`
 * behind the pending `next()`. So `return()` alone is no cancel; whoever owns the input ends it (restic's stdout destroyed,
 * restic ended).
 */
export async function* readTar(input: AsyncIterable<Buffer>): AsyncGenerator<TarEntry, void, void> {
  const source = new ByteSource(input);
  let current: Body | null = null;
  try {
    let pax: Pax | null = null;
    for (;;) {
      if (current !== null) {
        current.stale = true;
        await source.skip(current.left + current.padding);
        current = null;
      }
      const block = await source.exact(BLOCK);
      if (isZero(block)) {
        // A PAX header needs the entry it belongs to.
        if (pax !== null) throw new TarFormatError('pax');
        const second = await source.exact(BLOCK);
        if (!isZero(second) || !(await source.restIsZero())) throw new TarFormatError('trailing');
        return;
      }
      if (!checksumOk(block)) throw new TarFormatError('checksum');
      const typeflag = String.fromCharCode(block[156]!);
      const mode = numberField(block, 100, 8);
      numberField(block, 108, 8);
      numberField(block, 116, 8);
      const sizeField = numberField(block, 124, 12);
      const mtimeField = numberField(block, 136, 12);
      if (sizeField < 0) throw new TarFormatError('number');

      if (typeflag === 'x') {
        if (pax !== null || sizeField > TAR_PAX_MAX) throw new TarFormatError('pax');
        const data = await source.exact(sizeField);
        pax = parsePax(data);
        await source.skip(paddingOf(sizeField));
        continue;
      }
      if (typeflag === 'g') {
        if (pax !== null) throw new TarFormatError('pax');
        await source.skip(sizeField + paddingOf(sizeField));
        continue;
      }
      const kind = KIND_OF[typeflag];
      if (kind === undefined) throw new TarFormatError('type');

      let path = pax?.path;
      if (path === undefined) {
        const name = field(block, 0, 100);
        // The prefix field exists only in a ustar header ("ustar\0"); GNU and v7 headers hold other things there.
        const ustar = block.toString('latin1', 257, 263) === 'ustar\u0000';
        const prefix = ustar ? field(block, 345, 155) : EMPTY;
        path = prefix.length > 0 ? Buffer.concat([prefix, Buffer.from('/'), name]) : name;
      }
      const parts = partsOf(path, kind);
      const linkTarget = kind === 'link' ? LENIENT_UTF8.decode(pax?.linkpath ?? field(block, 157, 100)) : '';
      const dataSize = HEADER_ONLY.has(typeflag) ? 0 : (pax?.size ?? sizeField);
      const mtime = pax?.mtime ?? mtimeField;
      pax = null;

      current = { left: dataSize, padding: paddingOf(dataSize), stale: false };
      yield {
        parts, kind, mode: mode & 0o7777, mtime, size: kind === 'file' ? dataSize : 0, linkTarget,
        body: bodyOf(source, current),
      };
    }
  } finally {
    if (current !== null) current.stale = true;
    await source.close();
  }
}
