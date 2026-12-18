// Reads the head of a qcow2 file (the first QCOW2_HEADER_READ_BYTES) and follows the chain of backing files
// (design 3, VD4). No qemu tool is needed: the chain stands in a few fields of fixed place. All numbers are big-endian.
import { posix } from 'node:path';
import { fileCall } from '../fs/bounded.ts';
import { QCOW2_CHAIN_MAX, QCOW2_HEADER_READ_BYTES } from '../limits.ts';

export interface Qcow2Head {
  version: 2 | 3;
  virtualBytes: number;
  backing: string | null;
  backingFormat: string | null;
  externalData: boolean;
}

export type ChainErrorReason = 'not_qcow2' | 'external_data' | 'remote_backing' | 'loop' | 'too_long' | 'bad_header';

/** Names the reason and the file; the message holds no value from the file. */
export class ChainError extends Error {
  readonly reason: ChainErrorReason;
  readonly path: string;
  constructor(reason: ChainErrorReason, path: string) {
    super(`qcow2 chain: ${reason}`);
    this.name = 'ChainError';
    this.reason = reason;
    this.path = path;
  }
}

const MAGIC = [0x51, 0x46, 0x49, 0xfb];
const EXT_END = 0;
const EXT_BACKING_FORMAT = 0xe2792aca;
const EXT_EXTERNAL_DATA = 0x44415441;
const BACKING_NAME_MAX = 1023;
const V2_HEADER_LENGTH = 72;
const V3_FIXED_LENGTH = 104;

function hasMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && MAGIC.every((b, i) => bytes[i] === b);
}

/** Reads at most QCOW2_HEADER_READ_BYTES of `bytes`; null without the magic. A damaged head throws `ChainError` (path ''). */
export function readQcow2Head(bytes: Uint8Array): Qcow2Head | null {
  if (!hasMagic(bytes)) return null;
  const data = bytes.subarray(0, QCOW2_HEADER_READ_BYTES);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const bad = (): never => {
    throw new ChainError('bad_header', '');
  };
  if (data.length < V2_HEADER_LENGTH) return bad();
  const version = view.getUint32(4);
  if (version !== 2 && version !== 3) return bad();

  const backingOffset = view.getBigUint64(8);
  const backingSize = view.getUint32(16);
  const virtual = view.getBigUint64(24);
  if (virtual > BigInt(Number.MAX_SAFE_INTEGER)) return bad();

  let externalData = false;
  let headerLength = V2_HEADER_LENGTH;
  if (version === 3) {
    if (data.length < V3_FIXED_LENGTH) return bad();
    const incompatible = view.getBigUint64(72);
    if ((incompatible & 4n) !== 0n) externalData = true;
    headerLength = view.getUint32(100);
    if (headerLength < V3_FIXED_LENGTH) return bad();
  }

  let backingFormat: string | null = null;
  let at = headerLength;
  while (at + 8 <= data.length) {
    const type = view.getUint32(at);
    const length = view.getUint32(at + 4);
    if (type === EXT_END) break;
    const start = at + 8;
    if (start + length > data.length) return bad();
    if (type === EXT_BACKING_FORMAT) {
      try {
        backingFormat = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(start, start + length));
      } catch {
        return bad();
      }
    } else if (type === EXT_EXTERNAL_DATA) {
      externalData = true;
    }
    at = start + Math.ceil(length / 8) * 8;
  }

  let backing: string | null = null;
  if (backingSize > 0) {
    if (backingSize > BACKING_NAME_MAX) return bad();
    if (backingOffset + BigInt(backingSize) > BigInt(data.length)) return bad();
    const from = Number(backingOffset);
    let name: string;
    try {
      name = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(from, from + backingSize));
    } catch {
      return bad();
    }
    if (name.includes('\0')) return bad();
    if (name.startsWith('json:') || name.includes('://')) throw new ChainError('remote_backing', '');
    backing = name;
  }

  return { version, virtualBytes: Number(virtual), backing, backingFormat, externalData };
}

export interface ChainLink {
  path: string;
  format: 'raw' | 'qcow2';
  virtualBytes: number | null;
}

/**
 * From the top link to the base; a relative name is relative to the folder of the file that names it (posix). `read`
 * returns the beginning of a file (tests: from the fixtures, paths through a map). A raw file has no head and no chain.
 */
export async function chainOf(
  top: string,
  format: 'raw' | 'qcow2',
  read: (path: string) => Promise<Uint8Array>,
  max: number = QCOW2_CHAIN_MAX,
): Promise<ChainLink[]> {
  const links: ChainLink[] = [];
  const seen = new Set<string>();
  let path = posix.normalize(top);
  let known: 'raw' | 'qcow2' | null = format;

  for (;;) {
    if (seen.has(path)) throw new ChainError('loop', path);
    if (links.length >= max) throw new ChainError('too_long', path);
    seen.add(path);

    if (known === 'raw') {
      links.push({ path, format: 'raw', virtualBytes: null });
      return links;
    }

    const bytes = await fileCall(() => read(path));
    if (known === null) {
      if (!hasMagic(bytes)) {
        links.push({ path, format: 'raw', virtualBytes: null });
        return links;
      }
      known = 'qcow2';
    }

    let head: Qcow2Head | null;
    try {
      head = readQcow2Head(bytes);
    } catch (err) {
      if (err instanceof ChainError) throw new ChainError(err.reason, path);
      throw err;
    }
    if (head === null) throw new ChainError('not_qcow2', path);
    if (head.externalData) throw new ChainError('external_data', path);
    links.push({ path, format: 'qcow2', virtualBytes: head.virtualBytes });
    if (head.backing === null) return links;

    if (head.backingFormat === null) known = null;
    else if (head.backingFormat === 'raw' || head.backingFormat === 'qcow2') known = head.backingFormat;
    else throw new ChainError('not_qcow2', path);
    path = posix.normalize(head.backing.startsWith('/') ? head.backing : posix.join(posix.dirname(path), head.backing));
  }
}
