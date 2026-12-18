import { Readable } from 'node:stream';
import zlib from 'node:zlib';

// A streaming ZIP writer of our own, only node:zlib (Spec E5; probes Z3, Z5, Z6, Z7, Z12 form F). Every record form
// below is one the tools of Windows (Explorer, Expand-Archive, tar.exe) were seen to read; the plan pins the bytes.

/** From this content size on a streamed entry carries ZIP64 in its local header: 0xFFFF_FFFF - 16 MiB (deflate grows 4 GiB by at most 1.3 MiB). */
export const ZIP64_FROM = 0xffff_ffff - 16 * 1024 * 1024;
/** The longest name a ZIP record holds (u16 field). Longer: RangeError, never cut (F10). */
export const ZIP_NAME_BYTES_MAX = 65_535;

export interface ZipWriterOptions {
  /** Files up to this size are read whole; above it, the sample. Default 65_536 (3b passes ZIP_BUFFER_MAX). */
  bufferMax?: number;
  /** From this content size on a streamed entry carries ZIP64 in its local header. Default ZIP64_FROM. Tests: smaller. */
  zip64From?: number;
  /** Every 32-bit field of the central directory and the end: a value >= u32Limit is written as 0xFFFFFFFF with ZIP64. Default 0xFFFF_FFFF. Tests: smaller (F6). */
  u32Limit?: number;
  /** From this many entries on, finish() writes the ZIP64 end. Default 0xFFFF. Tests: smaller. */
  zip64Entries?: number;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_END64 = 0x06064b50;
const SIG_LOCATOR = 0x07064b50;
const SIG_END = 0x06054b50;
const U32_MAX = 0xffff_ffff;
const U16_MAX = 0xffff;
/** "Version needed" and "made by" (high byte 3: Unix): 2.0 plain, 4.5 with ZIP64. */
const NEEDED = 20;
const NEEDED_ZIP64 = 45;
const MADE_BY = 0x0314;
const MADE_BY_ZIP64 = 0x032d;
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const STORED = 0;
const DEFLATED = 8;
/**
 * The zlib level of the sample and of every packed entry. Measured on the development PC on 1 GiB of German text
 * (Task 3b, Nachmessung): level 2 packs at 158 MiB/s to 228.5 MiB, level 6 at 48 MiB/s to 182 MiB; restic's own ZIP
 * of the same text is 226 MiB. So a ZIP for Windows is as small as restic's and nearly as fast.
 */
export const ZIP_LEVEL = 2;
/** The sample packs to at most this share (in percent) of its size: the file is packed, else stored. */
const SAMPLE_PACKED_PERCENT = 95;
/**
 * While a packed entry streams at ZIP_LEVEL, its input is watched in windows of this many bytes: a window whose
 * output is more than SAMPLE_PACKED_PERCENT of its input ends the stretch, and the entry goes on at level 0, where
 * zlib writes stored blocks itself (on 1 GiB of random bytes level 2 ran at 57 MiB/s, level 0 at 579 MiB/s; Task A7).
 * 4 MiB is long enough that what the measure misses (see #deflated) cannot tip the comparison, and short enough that
 * a file whose rest does not pack spends no more than a few MiB at level 2.
 */
export const ZIP_WATCH_WINDOW = 4 * 1024 * 1024;
/**
 * At level 0, every this many bytes of input the next piece (at most bufferMax bytes of it) is packed once on the
 * side, as the trial packs the first: if it shrinks to SAMPLE_PACKED_PERCENT or less, the entry packs again from that
 * piece on. So a file that packs again later (a disk image with empty regions) is not left unpacked to its end, and a
 * file that never packs again pays one small sample per 32 MiB.
 */
export const ZIP_RETRY_EVERY = 32 * 1024 * 1024;
/**
 * The empty final block that ends a packed entry after its last stretch (#deflated): what zlib's deflateRaw at
 * ZIP_LEVEL gives for nothing (a test pins it against zlib). The only deflate bytes not written by zlib in place.
 */
export const DEFLATE_FINAL_BLOCK_HEX = '0300';
/** The central directory grows in blocks of this many bytes (Z7). */
const DIRECTORY_BLOCK = 1024 * 1024;
const TYPE_DIR = 0o040000;
const TYPE_FILE = 0o100000;
const TYPE_LINK = 0o120000;
/** DOS time can hold 1980-01-01 00:00:00 to 2107-12-31 23:59:58. */
const DOS_MIN = { date: (1 << 5) | 1, time: 0 };
const DOS_MAX = { date: (127 << 9) | (12 << 5) | 31, time: (23 << 11) | (59 << 5) | 29 };

/** DOS date and time of `mtime` (seconds) in the local time of the process, clamped to what DOS time holds. */
function dosTimeOf(mtime: number): { date: number; time: number } {
  const d = new Date(mtime * 1000);
  const year = d.getFullYear();
  if (Number.isNaN(year)) return mtime > 0 ? DOS_MAX : DOS_MIN;
  if (year < 1980) return DOS_MIN;
  if (year > 2107) return DOS_MAX;
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  };
}

/** Field 0x5455 (extended timestamp: flags 1, u32 mtime), or nothing outside 0..0x7FFFFFFF. */
function timeField(mtime: number): Buffer {
  const seconds = Math.floor(mtime);
  if (!(seconds >= 0 && seconds <= 0x7fff_ffff)) return Buffer.alloc(0);
  const b = Buffer.alloc(9);
  b.writeUInt16LE(0x5455, 0);
  b.writeUInt16LE(5, 2);
  b.writeUInt8(1, 4);
  b.writeUInt32LE(seconds, 5);
  return b;
}

/** What the central record of a finished entry needs. */
interface Entry {
  name: Buffer;
  flags: number;
  method: number;
  dos: { date: number; time: number };
  time: Buffer;
  crc: number;
  csize: number;
  usize: number;
  offset: number;
  external: number;
  /** ZIP64 in the local header. */
  local64: boolean;
}

/** One deflate stream of a packed entry, between two changes of the level (ZipWriter #stretch). */
interface Stretch {
  /** Hands `piece` to zlib; waits while zlib takes no more. Rejects once the stretch failed. */
  write(piece: Buffer): Promise<void>;
  /** What zlib has taken (input it consumed) and given (output pushed or still waiting in the stream). */
  progress(): { input: number; output: number };
  /** Ends the stream with its sync flush and resolves when all its output was pushed: its size. */
  end(): Promise<number>;
  destroy(): void;
}

/** A failure of the body: the writer breaks, nothing of this entry can be trusted. */
function bodyError(size: number, got: string): Error {
  // The message names no name of a state (Global Constraints).
  return new Error(`zip: the body of an entry gave ${got} than its size of ${size} bytes`);
}

export class ZipWriter {
  /** The bytes. Ends after finish(); destroy() destroys it without an end. Closing it from outside rejects every pending and later add. */
  readonly stream: Readable;
  readonly #bufferMax: number;
  readonly #zip64From: number;
  readonly #u32Limit: number;
  readonly #zip64Entries: number;
  #count = 0;
  /** Bytes handed to `stream` so far: the place of the next record. */
  #offset = 0;
  readonly #blocks: Buffer[] = [];
  #blockUsed = 0;
  #directoryBytes = 0;
  #wait = true;
  #waiter: { resolve: () => void; reject: (err: Error) => void } | null = null;
  #busy = false;
  #closing = false;
  #finished = false;
  #failed: Error | null = null;
  /** Rejects the add or finish() running now when the writer breaks; null between them (see #run). */
  #abortRunning: ((err: Error) => void) | null = null;

  constructor(opts: ZipWriterOptions = {}) {
    this.#bufferMax = opts.bufferMax ?? 65_536;
    this.#zip64From = opts.zip64From ?? ZIP64_FROM;
    this.#u32Limit = opts.u32Limit ?? U32_MAX;
    this.#zip64Entries = opts.zip64Entries ?? U16_MAX;
    if (!Number.isSafeInteger(this.#bufferMax) || this.#bufferMax < 1 || this.#bufferMax >= U32_MAX) throw new RangeError('zip: bufferMax');
    if (!(this.#zip64From <= ZIP64_FROM) || !(this.#u32Limit <= U32_MAX) || !(this.#zip64Entries <= U16_MAX)) {
      throw new RangeError('zip: a limit above what the format holds');
    }
    this.stream = new Readable({
      read: () => {
        const waiter = this.#waiter;
        this.#waiter = null;
        waiter?.resolve();
      },
      destroy: (err, callback) => {
        // Destroyed from outside (the reader went) or by destroy()/a failure: from now on every add rejects.
        if (!this.#finished) this.#fail(err ?? new Error('zip: the stream was closed before the ZIP was complete'));
        callback(err);
      },
    });
  }

  get count(): number {
    return this.#count;
  }

  /** Bytes of the central directory so far (F10). */
  get directoryBytes(): number {
    return this.#directoryBytes;
  }

  /** `name` without a '/' at the end; each add resolves when its bytes are handed to `stream` (waits while the reader lags). */
  async addDir(name: string, mode: number, mtime: number): Promise<void> {
    if (name.endsWith('/')) throw new RangeError('zip: a folder name ends with /');
    const nameBytes = this.#name(`${name}/`);
    await this.#run(async () => {
      await this.#whole(nameBytes, mtime, ((TYPE_DIR | (mode & 0o7777)) << 16 | 0x10) >>> 0, Buffer.alloc(0), false);
    });
  }

  async addLink(name: string, mode: number, mtime: number, target: string): Promise<void> {
    const nameBytes = this.#name(name);
    await this.#run(async () => {
      await this.#whole(nameBytes, mtime, ((TYPE_LINK | (mode & 0o7777)) << 16) >>> 0, Buffer.from(target, 'utf8'), false);
    });
  }

  /**
   * Reads exactly `size` bytes of `body`; fewer or more: Error, and the writer is broken. The pieces are handed on as
   * they are and stay referenced until the reader of `stream` or zlib has taken them: a piece must not be changed after
   * it was yielded (the tar reader's bodies hand on views into restic's chunks, which Node never reuses).
   */
  async addFile(name: string, mode: number, mtime: number, size: number, body: AsyncIterable<Buffer>): Promise<void> {
    const nameBytes = this.#name(name);
    if (!Number.isSafeInteger(size) || size < 0) throw new RangeError('zip: size');
    const external = ((TYPE_FILE | (mode & 0o7777)) << 16) >>> 0;
    await this.#run(async () => {
      const it = body[Symbol.asyncIterator]();
      let done = false;
      try {
        if (size <= this.#bufferMax) {
          const data = await readAll(it, size);
          done = true;
          await this.#whole(nameBytes, mtime, external, data, size > 0);
        } else {
          const { sample, carry } = await readSample(it, this.#bufferMax, size);
          const packed = await deflateRaw(sample);
          const deflate = packsWell(packed.length, sample.length);
          const rest = restOf(it, carry, sample.length, size, () => {
            done = true;
          });
          await this.#streamed(nameBytes, mtime, external, size, sample, rest, deflate);
        }
      } finally {
        if (!done) void Promise.resolve(it.return?.()).catch(() => {});
      }
    });
  }

  /** From now on every add and finish() hands its bytes to `stream` without waiting for the reader (F5). */
  stopWaiting(): void {
    this.#wait = false;
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter?.resolve();
  }

  /** The central directory and the end records. */
  async finish(): Promise<void> {
    await this.#run(async () => {
      const cdOffset = this.#offset;
      const cdSize = this.#directoryBytes;
      const blocks = this.#blocks.splice(0);
      for (let i = 0; i < blocks.length; i++) {
        await this.#push(i === blocks.length - 1 ? blocks[i]!.subarray(0, this.#blockUsed) : blocks[i]!);
      }
      await this.#push(this.#end(cdOffset, cdSize));
      this.#check();
      this.#finished = true;
      this.stream.push(null);
    }, true);
  }

  /** Destroys `stream` at once, also while an add waits for the reader; that add rejects with `err` (F4). */
  destroy(err: Error): void {
    this.#fail(err);
    this.stream.destroy();
  }

  /** The name as bytes; longer than a ZIP holds: RangeError before anything is written. */
  #name(name: string): Buffer {
    const bytes = Buffer.from(name, 'utf8');
    if (bytes.length > ZIP_NAME_BYTES_MAX) throw new RangeError(`zip: a name of ${bytes.length} bytes, at most ${ZIP_NAME_BYTES_MAX}`);
    return bytes;
  }

  /** Runs one add (or finish) alone; it rejects at once when the writer breaks, wherever the work waits. */
  async #run(work: () => Promise<void>, last = false): Promise<void> {
    this.#check();
    if (this.#closing) throw new Error('zip: the writer is finished');
    if (this.#busy) throw new Error('zip: one add at a time');
    this.#busy = true;
    if (last) this.#closing = true;
    // A signal of this add alone, dropped when it settles: a promise that lives as long as the writer would collect
    // one reaction per add (about 300 bytes each, measured; Task A7).
    const broken = new Promise<never>((_resolve, reject) => {
      this.#abortRunning = reject;
    });
    broken.catch(() => {});
    const working = work();
    working.catch(() => {});
    try {
      await Promise.race([working, broken]);
    } catch (err) {
      // The writer's own failure (a body that does not fit its size, a size past the descriptor): no end, ever.
      const error = err instanceof Error ? err : new Error(String(err));
      this.#fail(error);
      this.stream.destroy();
      throw this.#failed ?? error;
    } finally {
      this.#abortRunning = null;
      this.#busy = false;
    }
  }

  #check(): void {
    if (this.#failed !== null) throw this.#failed;
  }

  #fail(err: Error): void {
    if (this.#failed !== null) return;
    this.#failed = err;
    const abort = this.#abortRunning;
    this.#abortRunning = null;
    abort?.(err);
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter?.reject(err);
  }

  /** Hands `chunk` to `stream`; waits while the stream takes no more (push gave false), until stopWaiting(). */
  async #push(chunk: Buffer): Promise<void> {
    this.#check();
    if (chunk.length === 0) return;
    this.#offset += chunk.length;
    if (this.stream.push(chunk) || !this.#wait) return;
    await new Promise<void>((resolve, reject) => {
      this.#waiter = { resolve, reject };
    });
  }

  /** An entry whose bytes are all known: folder, link, a file up to bufferMax (packed when that is shorter). */
  async #whole(name: Buffer, mtime: number, external: number, data: Buffer, mayPack: boolean): Promise<void> {
    let method = STORED;
    let payload = data;
    if (mayPack) {
      const packed = await deflateRaw(data);
      if (packed.length < data.length) {
        method = DEFLATED;
        payload = packed;
      }
    }
    const entry: Entry = {
      name, flags: flagsOf(name, false), method, dos: dosTimeOf(mtime), time: timeField(mtime),
      crc: data.length === 0 ? 0 : zlib.crc32(data) >>> 0, csize: payload.length, usize: data.length,
      offset: this.#offset, external, local64: false,
    };
    await this.#push(Buffer.concat([this.#localHeader(entry), payload]));
    this.#central(entry);
  }

  /** A file above bufferMax: bit 3, the data streamed (packed or stored as the sample says), then the descriptor. */
  async #streamed(
    name: Buffer, mtime: number, external: number, size: number, sample: Buffer, rest: AsyncIterable<Buffer>, deflate: boolean,
  ): Promise<void> {
    const local64 = size >= this.#zip64From;
    const entry: Entry = {
      name, flags: flagsOf(name, true), method: deflate ? DEFLATED : STORED, dos: dosTimeOf(mtime), time: timeField(mtime),
      crc: 0, csize: 0, usize: 0, offset: this.#offset, external, local64,
    };
    await this.#push(this.#localHeader(entry));
    let crc = 0;
    let usize = 0;
    async function* counted(): AsyncGenerator<Buffer> {
      // The sample goes in as the first piece.
      crc = zlib.crc32(sample, crc);
      usize += sample.length;
      yield sample;
      for await (const piece of rest) {
        crc = zlib.crc32(piece, crc);
        usize += piece.length;
        yield piece;
      }
    }
    let csize = 0;
    if (deflate) {
      csize = await this.#deflated(counted());
    } else {
      for await (const piece of counted()) {
        await this.#push(piece);
        csize += piece.length;
      }
    }
    entry.crc = crc >>> 0;
    entry.csize = csize;
    entry.usize = usize;
    if (!local64 && (csize >= U32_MAX || usize >= U32_MAX)) throw new Error('zip: an entry without ZIP64 in its local header reached 4 GiB');
    const descriptor = Buffer.alloc(local64 ? 24 : 16);
    descriptor.writeUInt32LE(SIG_DESCRIPTOR, 0);
    descriptor.writeUInt32LE(entry.crc, 4);
    if (local64) {
      descriptor.writeBigUInt64LE(BigInt(csize), 8);
      descriptor.writeBigUInt64LE(BigInt(usize), 16);
    } else {
      descriptor.writeUInt32LE(csize, 8);
      descriptor.writeUInt32LE(usize, 12);
    }
    await this.#push(descriptor);
    this.#central(entry);
  }

  /**
   * Packs `pieces` and pushes what comes out; returns the packed size. The level follows the bytes: ZIP_LEVEL while
   * they pack, level 0 while they do not (ZIP_WATCH_WINDOW, ZIP_RETRY_EVERY). Each stretch between two changes of the
   * level is a deflate stream of its own (#stretch) that ends with a sync flush: its output stops on a byte boundary
   * after an empty stored block, without a final block, so the next stretch's blocks follow as more blocks of the same
   * deflate data; after the last stretch comes zlib's own empty final block (DEFLATE_FINAL_BLOCK_HEX). For a reader
   * the entry is one deflate stream, method 8. The level of a running stream is not changed with params(): a write,
   * end() or destroy() before its callback crashes Node (tried, Task A7). Costs: about 7 bytes per packed entry (the
   * sync flush and the final block), about 5 more per change of the level, one new zlib state per change, and the
   * 32 KiB of history the next stretch cannot refer back to.
   */
  async #deflated(pieces: AsyncIterable<Buffer>): Promise<number> {
    let csize = 0;
    let level = ZIP_LEVEL;
    /**
     * The stretch being written; made at the first piece after a change, so a change decided on the last piece leaves
     * no stretch behind. Only a body that yields empty pieces after a change makes an empty stretch: its sync flush
     * gives an empty stored block (00 00 00 ff ff), which is harmless.
     */
    let stretch: Stretch | null = null;
    /** Input handed to the stretch since the window (at ZIP_LEVEL) or the retry interval (at level 0) began. */
    let handed = 0;
    let windowStart = { input: 0, output: 0 };
    try {
      for await (const piece of pieces) {
        if (stretch !== null && level !== ZIP_LEVEL && handed >= ZIP_RETRY_EVERY) {
          handed = 0;
          const sample = piece.subarray(0, this.#bufferMax);
          if (packsWell((await deflateRaw(sample)).length, sample.length)) {
            // Every byte of this stretch is pushed before the next stretch begins.
            csize += await stretch.end();
            stretch = null;
            level = ZIP_LEVEL;
          }
        }
        if (stretch === null) {
          stretch = this.#stretch(level);
          handed = 0;
          windowStart = { input: 0, output: 0 };
        }
        await stretch.write(piece);
        handed += piece.length;
        if (level === ZIP_LEVEL && handed >= ZIP_WATCH_WINDOW) {
          // Output and input over the same stretch of zlib's work (what it consumed, what it gave), not the window's
          // pieces against the output read: the buffers between hold up to some 100 KiB, a few percent of a window.
          // What remains is the block zlib holds back and one chunk read but not yet counted: up to about 32 KiB on
          // Windows, 80 KiB on Linux, under 2 % of a window; random bytes come out at about 100.03 %, far above 95.
          const now = stretch.progress();
          if (!packsWell(now.output - windowStart.output, now.input - windowStart.input)) {
            csize += await stretch.end();
            stretch = null;
            level = zlib.constants.Z_NO_COMPRESSION;
          }
          handed = 0;
          windowStart = now;
        }
      }
      if (stretch !== null) csize += await stretch.end();
      const final = Buffer.from(DEFLATE_FINAL_BLOCK_HEX, 'hex');
      await this.#push(final);
      csize += final.length;
    } catch (err) {
      stretch?.destroy();
      throw err;
    }
    return csize;
  }

  /**
   * One stretch: a deflate stream at `level` whose output is pushed as it comes. One 'drain' listener and one reaction
   * on its pump for the whole stretch, none per piece: a reaction per piece on a promise that lives as long as the
   * stretch grew the heap by about 5 MiB per GiB (measured, Task A7).
   */
  #stretch(level: number): Stretch {
    const z = zlib.createDeflateRaw({ level, finishFlush: zlib.constants.Z_SYNC_FLUSH });
    let out = 0;
    let failure: { err: unknown } | null = null;
    let drained: { resolve: () => void; reject: (err: unknown) => void } | null = null;
    const pumped = (async () => {
      for await (const chunk of z as AsyncIterable<Buffer>) {
        out += chunk.length;
        await this.#push(chunk);
      }
    })();
    pumped.catch((err: unknown) => {
      failure = { err };
      const waiter = drained;
      drained = null;
      waiter?.reject(err);
    });
    z.on('drain', () => {
      const waiter = drained;
      drained = null;
      waiter?.resolve();
    });
    return {
      write: async (piece) => {
        if (failure !== null) throw failure.err;
        if (z.write(piece)) return;
        await new Promise<void>((resolve, reject) => {
          drained = { resolve, reject };
        });
      },
      progress: () => ({ input: z.bytesWritten, output: out + z.readableLength }),
      end: async () => {
        z.end();
        await pumped;
        return out;
      },
      destroy: () => {
        z.destroy();
      },
    };
  }

  #localHeader(e: Entry): Buffer {
    const z64 = e.local64 ? Buffer.alloc(20) : Buffer.alloc(0);
    if (e.local64) {
      // Both sizes follow in the descriptor; the field holds two zeros (Z12 form A/F).
      z64.writeUInt16LE(0x0001, 0);
      z64.writeUInt16LE(16, 2);
    }
    const extra = Buffer.concat([z64, e.time]);
    const streamed = (e.flags & FLAG_DESCRIPTOR) !== 0;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(SIG_LOCAL, 0);
    h.writeUInt16LE(e.local64 ? NEEDED_ZIP64 : NEEDED, 4);
    h.writeUInt16LE(e.flags, 6);
    h.writeUInt16LE(e.method, 8);
    h.writeUInt16LE(e.dos.time, 10);
    h.writeUInt16LE(e.dos.date, 12);
    h.writeUInt32LE(streamed ? 0 : e.crc, 14);
    h.writeUInt32LE(e.local64 ? U32_MAX : streamed ? 0 : e.csize, 18);
    h.writeUInt32LE(e.local64 ? U32_MAX : streamed ? 0 : e.usize, 22);
    h.writeUInt16LE(e.name.length, 26);
    h.writeUInt16LE(extra.length, 28);
    return Buffer.concat([h, e.name, extra]);
  }

  /** Appends the central record of a finished entry to the directory blocks. */
  #central(e: Entry): void {
    const sizes64 = e.local64 || e.usize >= this.#u32Limit || e.csize >= this.#u32Limit;
    const offset64 = e.offset >= this.#u32Limit;
    const values: number[] = [];
    if (sizes64) values.push(e.usize, e.csize);
    if (offset64) values.push(e.offset);
    const any64 = e.local64 || values.length > 0;
    const z64 = values.length === 0 ? Buffer.alloc(0) : Buffer.alloc(4 + 8 * values.length);
    if (values.length > 0) {
      z64.writeUInt16LE(0x0001, 0);
      z64.writeUInt16LE(8 * values.length, 2);
      values.forEach((v, i) => z64.writeBigUInt64LE(BigInt(v), 4 + 8 * i));
    }
    const extra = Buffer.concat([z64, e.time]);
    const h = Buffer.alloc(46);
    h.writeUInt32LE(SIG_CENTRAL, 0);
    h.writeUInt16LE(any64 ? MADE_BY_ZIP64 : MADE_BY, 4);
    h.writeUInt16LE(any64 ? NEEDED_ZIP64 : NEEDED, 6);
    h.writeUInt16LE(e.flags, 8);
    h.writeUInt16LE(e.method, 10);
    h.writeUInt16LE(e.dos.time, 12);
    h.writeUInt16LE(e.dos.date, 14);
    h.writeUInt32LE(e.crc, 16);
    h.writeUInt32LE(sizes64 ? U32_MAX : e.csize, 20);
    h.writeUInt32LE(sizes64 ? U32_MAX : e.usize, 24);
    h.writeUInt16LE(e.name.length, 28);
    h.writeUInt16LE(extra.length, 30);
    // 32 comment length, 34 disk, 36 internal attributes: 0.
    h.writeUInt32LE(e.external, 38);
    h.writeUInt32LE(offset64 ? U32_MAX : e.offset, 42);
    for (const part of [h, e.name, extra]) this.#appendDirectory(part);
    this.#count++;
  }

  #appendDirectory(bytes: Buffer): void {
    let from = 0;
    while (from < bytes.length) {
      if (this.#blocks.length === 0 || this.#blockUsed === DIRECTORY_BLOCK) {
        this.#blocks.push(Buffer.alloc(DIRECTORY_BLOCK));
        this.#blockUsed = 0;
      }
      const block = this.#blocks[this.#blocks.length - 1]!;
      const copied = bytes.copy(block, this.#blockUsed, from);
      this.#blockUsed += copied;
      from += copied;
    }
    this.#directoryBytes += bytes.length;
  }

  /** ZIP64 end and locator when needed (F11, Z12 form F), then always the end record, each field on its own. */
  #end(cdOffset: number, cdSize: number): Buffer {
    const n = this.#count;
    const manyEntries = n >= this.#zip64Entries;
    const bigOffset = cdOffset >= this.#u32Limit;
    const bigSize = cdSize >= this.#u32Limit;
    const parts: Buffer[] = [];
    if (manyEntries || bigOffset || bigSize) {
      const end64At = cdOffset + cdSize;
      const r = Buffer.alloc(56);
      r.writeUInt32LE(SIG_END64, 0);
      r.writeBigUInt64LE(44n, 4);
      r.writeUInt16LE(MADE_BY_ZIP64, 12);
      r.writeUInt16LE(NEEDED_ZIP64, 14);
      // 16 this disk, 20 disk of the directory: 0.
      r.writeBigUInt64LE(BigInt(n), 24);
      r.writeBigUInt64LE(BigInt(n), 32);
      r.writeBigUInt64LE(BigInt(cdSize), 40);
      r.writeBigUInt64LE(BigInt(cdOffset), 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(SIG_LOCATOR, 0);
      // 4 disk of the ZIP64 end: 0.
      locator.writeBigUInt64LE(BigInt(end64At), 8);
      locator.writeUInt32LE(1, 16);
      parts.push(r, locator);
    }
    const e = Buffer.alloc(22);
    e.writeUInt32LE(SIG_END, 0);
    // 4 this disk, 6 disk of the directory: 0.
    e.writeUInt16LE(manyEntries ? U16_MAX : n, 8);
    e.writeUInt16LE(manyEntries ? U16_MAX : n, 10);
    e.writeUInt32LE(bigSize ? U32_MAX : cdSize, 12);
    e.writeUInt32LE(bigOffset ? U32_MAX : cdOffset, 16);
    // 20 comment length: 0.
    parts.push(e);
    return Buffer.concat(parts);
  }
}

function flagsOf(name: Buffer, streamed: boolean): number {
  return (name.some((b) => b > 0x7f) ? FLAG_UTF8 : 0) | (streamed ? FLAG_DESCRIPTOR : 0);
}

/** `packed` bytes of `length` are at most SAMPLE_PACKED_PERCENT of it (integers, no rounding). */
function packsWell(packed: number, length: number): boolean {
  return packed * 100 <= length * SAMPLE_PACKED_PERCENT;
}

function deflateRaw(data: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.deflateRaw(data, { level: ZIP_LEVEL }, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

/** All of `it`, which must be exactly `size` bytes. */
async function readAll(it: AsyncIterator<Buffer>, size: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let have = 0;
  for (;;) {
    const r = await it.next();
    if (r.done === true) break;
    have += r.value.length;
    if (have > size) throw bodyError(size, 'more bytes');
    parts.push(r.value);
  }
  if (have < size) throw bodyError(size, 'fewer bytes');
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts, have);
}

/** The first `length` bytes of `it`, and what its last piece held beyond them. */
async function readSample(it: AsyncIterator<Buffer>, length: number, size: number): Promise<{ sample: Buffer; carry: Buffer }> {
  const parts: Buffer[] = [];
  let have = 0;
  while (have < length) {
    const r = await it.next();
    if (r.done === true) throw bodyError(size, 'fewer bytes');
    parts.push(r.value);
    have += r.value.length;
  }
  if (have > size) throw bodyError(size, 'more bytes');
  const joined = parts.length === 1 ? parts[0]! : Buffer.concat(parts, have);
  return { sample: joined.subarray(0, length), carry: joined.subarray(length) };
}

/**
 * The rest of the body after the sample of `sampled` bytes: `carry`, then `it` to its end. The whole body must be
 * exactly `size` bytes; this checks it on its own, also for a carry that already holds too many.
 */
async function* restOf(
  it: AsyncIterator<Buffer>, carry: Buffer, sampled: number, size: number, ended: () => void,
): AsyncGenerator<Buffer> {
  let have = sampled + carry.length;
  if (have > size) throw bodyError(size, 'more bytes');
  if (carry.length > 0) yield carry;
  for (;;) {
    const r = await it.next();
    if (r.done === true) break;
    have += r.value.length;
    if (have > size) throw bodyError(size, 'more bytes');
    yield r.value;
  }
  ended();
  if (have !== size) throw bodyError(size, have < size ? 'fewer bytes' : 'more bytes');
}
