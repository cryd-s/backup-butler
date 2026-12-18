import path from 'node:path';

// Tests only (left out of the build): tars as restic writes them with Go's archive/tar, and the means to break one on
// purpose. The rules follow Go's writer (archive/tar, writer.go and format.go) where restic leaves the format open:
// ustar when it can hold the entry, a long path of only ASCII split into prefix and name; PAX otherwise, then without
// a split, with `path`/`linkpath` for a value ustar cannot hold and `size` above the 11 octal digits of the field.

/** One entry of `tarOf`. */
export interface TarOfEntry {
  /** A Buffer for bytes that are no UTF-8. A folder gets a '/' at its end, as restic writes it. */
  name: string | Buffer;
  kind: 'file' | 'dir' | 'link';
  content?: Buffer; target?: string; mode?: number; mtime?: number;
  /** Typeflag in the header instead of the one of `kind` ('1', 'L', '3', …). */
  typeflag?: string;
  /** More PAX records (a value may be bytes, also NUL and '\n'); before the records tarOf needs itself. */
  pax?: Record<string, string | Buffer>;
  /** Exactly these 12 bytes in the size field (for example base-256). */
  rawSizeField?: Buffer;
}

const BLOCK = 512;
const NAME_SIZE = 100;
const PREFIX_SIZE = 155;
/** The largest number 11 octal digits hold (the size and time fields): 8 GiB − 1. */
const OCTAL_11_MAX = 8 ** 11 - 1;
const DEFAULT_MTIME = 1_764_547_200;
const DEFAULT_MODE: Record<TarOfEntry['kind'], number> = { file: 0o644, dir: 0o755, link: 0o777 };
const TYPEFLAG: Record<TarOfEntry['kind'], string> = { file: '0', dir: '5', link: '2' };
/** Types after whose header Go writes no data, whatever the size field says. */
const HEADER_ONLY = new Set(['1', '2', '3', '4', '5', '6']);

/** True when every byte is ASCII and none is NUL (Go's isASCII). */
function isAscii(bytes: Buffer): boolean {
  return bytes.every((b) => b !== 0 && b < 0x80);
}

/** The bytes without anything that is not ASCII (Go's toASCII). */
function toAscii(bytes: Buffer): Buffer {
  return Buffer.from(bytes.filter((b) => b !== 0 && b < 0x80));
}

/** Go's splitUSTARPath: prefix and name of a path of only ASCII over 100 bytes, or null when no split fits. */
function splitUstarPath(name: Buffer): [Buffer, Buffer] | null {
  let length = name.length;
  if (length <= NAME_SIZE || !isAscii(name)) return null;
  if (length > PREFIX_SIZE + 1) length = PREFIX_SIZE + 1;
  else if (name[length - 1] === 0x2f) length--;
  const i = name.subarray(0, length).lastIndexOf(0x2f);
  const nlen = name.length - i - 1;
  if (i <= 0 || nlen > NAME_SIZE || nlen === 0 || i > PREFIX_SIZE) return null;
  return [name.subarray(0, i), name.subarray(i + 1)];
}

/** Go's formatPAXRecord, on bytes: `<len> <key>=<value>\n`, where len counts the bytes of the whole record. */
function paxRecord(key: string, value: string | Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(` ${key}=`, 'utf8'), Buffer.from(value), Buffer.from('\n')]);
  let size = body.length + String(body.length).length;
  if (String(size).length + body.length !== size) size = String(size).length + body.length;
  return Buffer.concat([Buffer.from(String(size), 'ascii'), body]);
}

function writeBytes(block: Buffer, at: number, width: number, bytes: Buffer): void {
  bytes.copy(block, at, 0, Math.min(width, bytes.length));
}

/** Go's formatOctal: zero-padded digits and a NUL at the end of the field. */
function writeOctal(block: Buffer, at: number, width: number, value: number): void {
  writeBytes(block, at, width, Buffer.from(value.toString(8).padStart(width - 1, '0'), 'ascii'));
}

interface HeaderFields {
  name: Buffer; prefix: Buffer; linkname: Buffer; typeflag: string;
  mode: number; size: number; mtime: number; rawSizeField?: Buffer | undefined;
}

/** One header block in the layout of ustar (Go's templateV7Plus and setFormat), with its checksum. */
function header(fields: HeaderFields): Buffer {
  const block = Buffer.alloc(BLOCK);
  writeBytes(block, 0, NAME_SIZE, fields.name);
  writeOctal(block, 100, 8, fields.mode);
  writeOctal(block, 108, 8, 0);
  writeOctal(block, 116, 8, 0);
  if (fields.rawSizeField) {
    if (fields.rawSizeField.length !== 12) throw new Error('rawSizeField needs exactly 12 bytes');
    fields.rawSizeField.copy(block, 124);
  } else {
    writeOctal(block, 124, 12, fields.size);
  }
  writeOctal(block, 136, 12, fields.mtime);
  block.write(fields.typeflag, 156, 1, 'latin1');
  writeBytes(block, 157, 100, fields.linkname);
  block.write('ustar\u000000', 257, 8, 'latin1');
  writeOctal(block, 329, 8, 0);
  writeOctal(block, 337, 8, 0);
  writeBytes(block, 345, PREFIX_SIZE, fields.prefix);
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of block) sum += b;
  // As Go: six octal digits, NUL, space.
  writeOctal(block, 148, 7, sum);
  block[154] = 0;
  block[155] = 0x20;
  return block;
}

/** The bytes and the zeros up to the next whole block. */
function padded(data: Buffer): Buffer {
  const rest = data.length % BLOCK;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(BLOCK - rest)]);
}

/** Go's name of a PAX header: `<dir>/PaxHeaders.0/<file>`, only ASCII, at most 100 bytes, no '/' at its end. */
function paxHeaderName(name: Buffer): Buffer {
  const text = name.toString('latin1');
  const slash = text.lastIndexOf('/');
  const joined = path.posix.join(text.slice(0, slash + 1), 'PaxHeaders.0', text.slice(slash + 1));
  const ascii = toAscii(Buffer.from(joined, 'latin1')).subarray(0, NAME_SIZE).toString('latin1');
  return Buffer.from(ascii.replace(/\/+$/u, ''), 'latin1');
}

/**
 * A tar as restic (Go) writes it: ustar; a path of only ASCII over 100 bytes split at a '/' into prefix (≤ 155) and name
 * (≤ 100) as Go's splitUSTARPath does; PAX `path`/`linkpath` only where that cannot hold it (not ASCII, or no split fits);
 * PAX `size` above 8 GiB − 1; two end blocks. Entries in the order given.
 */
export function tarOf(entries: readonly TarOfEntry[]): Buffer {
  const out: Buffer[] = [];
  for (const entry of entries) {
    let name = typeof entry.name === 'string' ? Buffer.from(entry.name, 'utf8') : Buffer.from(entry.name);
    if (entry.kind === 'dir' && name[name.length - 1] !== 0x2f) name = Buffer.concat([name, Buffer.from('/')]);
    const target = Buffer.from(entry.target ?? '', 'utf8');
    const content = entry.content ?? Buffer.alloc(0);
    const typeflag = entry.typeflag ?? TYPEFLAG[entry.kind];
    const mode = entry.mode ?? DEFAULT_MODE[entry.kind];
    const mtime = entry.mtime ?? DEFAULT_MTIME;
    const size = content.length;

    const nameNeedsPax = !isAscii(name) || name.length > NAME_SIZE;
    const targetNeedsPax = !isAscii(target) || target.length > NAME_SIZE;
    const sizeFits = size <= OCTAL_11_MAX;
    const mtimeFits = Number.isInteger(mtime) && mtime >= 0 && mtime <= OCTAL_11_MAX;
    const extra = Object.entries(entry.pax ?? {});
    const split = splitUstarPath(name);
    const ustar = extra.length === 0 && (!nameNeedsPax || split !== null) && !targetNeedsPax && sizeFits && mtimeFits;

    const fields: HeaderFields = {
      name, prefix: Buffer.alloc(0), linkname: target, typeflag, mode,
      size: sizeFits ? size : 0, mtime: mtimeFits ? mtime : 0, rawSizeField: entry.rawSizeField,
    };
    if (ustar) {
      if (nameNeedsPax && split) [fields.prefix, fields.name] = split;
    } else {
      // Go sorts the records it writes itself by key; the extra ones come first here, so a test can place them.
      const own: [string, string | Buffer][] = [];
      if (targetNeedsPax) own.push(['linkpath', target]);
      if (!mtimeFits) own.push(['mtime', String(mtime)]);
      if (nameNeedsPax) own.push(['path', name]);
      if (!sizeFits) own.push(['size', String(size)]);
      const data = Buffer.concat([...extra, ...own].map(([key, value]) => paxRecord(key, value)));
      out.push(header({
        name: paxHeaderName(name), prefix: Buffer.alloc(0), linkname: Buffer.alloc(0), typeflag: 'x',
        mode: 0, size: data.length, mtime: 0,
      }));
      out.push(padded(data));
      fields.name = toAscii(name);
      fields.linkname = toAscii(target);
    }
    out.push(header(fields));
    if (!HEADER_ONLY.has(typeflag)) out.push(padded(content));
  }
  out.push(Buffer.alloc(2 * BLOCK));
  return Buffer.concat(out);
}

/** A copy of `tar` with byte `at` set to `byte` (a wrong checksum, a broken PAX length). */
export function tarCorrupt(tar: Buffer, at: number, byte: number): Buffer {
  if (at < 0 || at >= tar.length) throw new Error('tarCorrupt: position outside the tar');
  const copy = Buffer.from(tar);
  copy[at] = byte;
  return copy;
}
