import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

// For tests only: reads a ZIP back record by record, and unpacks one with the tools of the system.

const run = promisify(execFile);

export interface ZipEntryInfo {
  name: string; flags: number; method: number; external: number;
  /** DOS date in the high 16 bits, DOS time in the low ones. */
  dosTime: number;
  /** The seconds of field 0x5455 in the central header; null without the field. */
  mtime: number | null;
  /** The local header carries field 0x0001 (F8). */
  zip64: boolean;
  /** The central header carries field 0x0001, and which values it holds. */
  central64: { usize: boolean; csize: boolean; offset: boolean };
  versionNeeded: number; madeBy: number; offset: number;
  /** Inflated when read (and checked against CRC and size), so that a huge entry costs nothing until asked for. */
  content: Buffer;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_END64 = 0x06064b50;
const SIG_LOCATOR = 0x07064b50;
const SIG_END = 0x06054b50;
const U32 = 0xffffffff;

interface Fields { [id: number]: Buffer }

function fieldsOf(extra: Buffer, where: string): Fields {
  const out: Fields = {};
  let p = 0;
  while (p < extra.length) {
    if (p + 4 > extra.length) throw new Error(`${where}: extra field cut off`);
    const id = extra.readUInt16LE(p);
    const length = extra.readUInt16LE(p + 2);
    if (p + 4 + length > extra.length) throw new Error(`${where}: extra field 0x${id.toString(16)} longer than the extra`);
    if (out[id] !== undefined) throw new Error(`${where}: extra field 0x${id.toString(16)} twice`);
    out[id] = extra.subarray(p + 4, p + 4 + length);
    p += 4 + length;
  }
  return out;
}

function timeOf(field: Buffer | undefined, where: string): number | null {
  if (field === undefined) return null;
  if (field.length !== 5 || field[0] !== 1) throw new Error(`${where}: field 0x5455 is not (1, u32)`);
  return field.readUInt32LE(1);
}

function bigToNumber(v: bigint, what: string): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${what} too large`);
  return Number(v);
}

/** The end records of a ZIP as fields (for byte-level tests, F11). */
export function zipEnd(zip: Buffer): {
  eocd: Record<string, number>; eocd64: Record<string, number | bigint> | null; locator: Record<string, number | bigint> | null;
} {
  let at = -1;
  for (let p = zip.length - 22; p >= Math.max(0, zip.length - 22 - 0xffff); p--) {
    if (zip.readUInt32LE(p) === SIG_END && p + 22 + zip.readUInt16LE(p + 20) === zip.length) {
      at = p;
      break;
    }
  }
  if (at === -1) throw new Error('no end of central directory');
  const eocd = {
    disk: zip.readUInt16LE(at + 4), cdDisk: zip.readUInt16LE(at + 6), entriesDisk: zip.readUInt16LE(at + 8),
    entries: zip.readUInt16LE(at + 10), cdSize: zip.readUInt32LE(at + 12), cdOffset: zip.readUInt32LE(at + 16),
    comment: zip.readUInt16LE(at + 20),
  };
  const loc = at - 20;
  if (loc < 0 || zip.readUInt32LE(loc) !== SIG_LOCATOR) return { eocd, eocd64: null, locator: null };
  const locator = { disk: zip.readUInt32LE(loc + 4), offset: zip.readBigUInt64LE(loc + 8), disks: zip.readUInt32LE(loc + 16) };
  const e64 = bigToNumber(locator.offset, 'ZIP64 end offset');
  if (zip.readUInt32LE(e64) !== SIG_END64) throw new Error('the locator points at no ZIP64 end');
  const eocd64 = {
    size: zip.readBigUInt64LE(e64 + 4), madeBy: zip.readUInt16LE(e64 + 12), needed: zip.readUInt16LE(e64 + 14),
    disk: zip.readUInt32LE(e64 + 16), cdDisk: zip.readUInt32LE(e64 + 20), entriesDisk: zip.readBigUInt64LE(e64 + 24),
    entries: zip.readBigUInt64LE(e64 + 32), cdSize: zip.readBigUInt64LE(e64 + 40), cdOffset: zip.readBigUInt64LE(e64 + 48),
  };
  return { eocd, eocd64, locator };
}

/**
 * The entries of a ZIP from its central directory (ZIP64 end and fields read), with local header facts and content.
 * Throws, naming the check, where the records disagree: local and central name, flags, method, DOS time and 0x5455;
 * sizes in the local header; the data descriptor; the local "version needed" and ZIP64 field; the end records against
 * each other; and contiguity (the first local header at 0, each entry where the one before ends, the last one ending
 * at the central directory, the directory as long as the end says, the end records right after it).
 */
export function zipEntries(zip: Buffer): ZipEntryInfo[] {
  const end = zipEnd(zip);
  const count = end.eocd64 === null ? end.eocd.entries! : bigToNumber(end.eocd64.entries as bigint, 'entries');
  const cdOffset = end.eocd64 === null ? end.eocd.cdOffset! : bigToNumber(end.eocd64.cdOffset as bigint, 'directory offset');
  const cdSize = end.eocd64 === null ? end.eocd.cdSize! : bigToNumber(end.eocd64.cdSize as bigint, 'directory size');
  const eocdAt = zip.length - 22 - end.eocd.comment!;
  if (end.eocd64 !== null) {
    // The classic end beside a ZIP64 end: each field the same value or its all-ones marker.
    const wide = end.eocd64;
    const pairs: [string, number, bigint | number, number][] = [
      ['disk', end.eocd.disk!, wide.disk!, 0xffff], ['cdDisk', end.eocd.cdDisk!, wide.cdDisk!, 0xffff],
      ['entriesDisk', end.eocd.entriesDisk!, wide.entriesDisk!, 0xffff], ['entries', end.eocd.entries!, wide.entries!, 0xffff],
      ['cdSize', end.eocd.cdSize!, wide.cdSize!, U32], ['cdOffset', end.eocd.cdOffset!, wide.cdOffset!, U32],
    ];
    for (const [field, classic, value, marker] of pairs) {
      if (classic !== marker && BigInt(classic) !== BigInt(value)) {
        throw new Error(`check "end records agree": ${field} is ${classic} in the end record, ${value} in the ZIP64 end`);
      }
    }
  }
  let p = cdOffset;
  /** Where the next local header must begin. */
  let next = 0;
  const out: ZipEntryInfo[] = [];
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(p) !== SIG_CENTRAL) throw new Error(`central header ${i}: no signature`);
    const madeBy = zip.readUInt16LE(p + 4);
    const versionNeeded = zip.readUInt16LE(p + 6);
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const dosTime = ((zip.readUInt16LE(p + 14) << 16) | zip.readUInt16LE(p + 12)) >>> 0;
    const crc = zip.readUInt32LE(p + 16);
    const csize32 = zip.readUInt32LE(p + 20);
    const usize32 = zip.readUInt32LE(p + 24);
    const nameLength = zip.readUInt16LE(p + 28);
    const extraLength = zip.readUInt16LE(p + 30);
    const commentLength = zip.readUInt16LE(p + 32);
    const external = zip.readUInt32LE(p + 38);
    const offset32 = zip.readUInt32LE(p + 42);
    const nameBytes = zip.subarray(p + 46, p + 46 + nameLength);
    const name = nameBytes.toString('utf8');
    const where = `entry ${i}`;
    const fields = fieldsOf(zip.subarray(p + 46 + nameLength, p + 46 + nameLength + extraLength), where);
    const central64 = { usize: false, csize: false, offset: false };
    let usize = usize32;
    let csize = csize32;
    let offset = offset32;
    const z64 = fields[0x0001];
    if (z64 !== undefined) {
      let q = 0;
      const take = (what: string): number => {
        if (q + 8 > z64.length) throw new Error(`${where}: ZIP64 field without ${what}`);
        const v = bigToNumber(z64.readBigUInt64LE(q), what);
        q += 8;
        return v;
      };
      if (usize32 === U32) { usize = take('unpacked size'); central64.usize = true; }
      if (csize32 === U32) { csize = take('packed size'); central64.csize = true; }
      if (offset32 === U32) { offset = take('offset'); central64.offset = true; }
      if (q !== z64.length) throw new Error(`${where}: ZIP64 field of ${z64.length} bytes holds ${q}`);
    }
    const mtime = timeOf(fields[0x5455], where);

    if (offset !== next) {
      throw new Error(i === 0
        ? `check "contiguity": the first local header lies at ${offset}, not at 0`
        : `check "contiguity": ${where} begins at ${offset}, the one before ends at ${next}`);
    }
    if (zip.readUInt32LE(offset) !== SIG_LOCAL) throw new Error(`${where}: no local header at ${offset}`);
    const localNeeded = zip.readUInt16LE(offset + 4);
    const localFlags = zip.readUInt16LE(offset + 6);
    const localNameLength = zip.readUInt16LE(offset + 26);
    const localExtraLength = zip.readUInt16LE(offset + 28);
    if (localFlags !== flags || zip.readUInt16LE(offset + 8) !== method) throw new Error(`${where}: local flags or method differ`);
    if (zip.readUInt16LE(offset + 10) !== (dosTime & 0xffff) || zip.readUInt16LE(offset + 12) !== dosTime >>> 16) {
      throw new Error(`check "local DOS time": ${where} has another DOS time or date in its local header`);
    }
    if (!zip.subarray(offset + 30, offset + 30 + localNameLength).equals(nameBytes)) throw new Error(`${where}: local name differs`);
    const localFields = fieldsOf(zip.subarray(offset + 30 + localNameLength, offset + 30 + localNameLength + localExtraLength), `${where} (local)`);
    if (timeOf(localFields[0x5455], `${where} (local)`) !== mtime) throw new Error(`${where}: local time differs`);
    const local64 = localFields[0x0001];
    const zip64 = local64 !== undefined;
    if (localNeeded !== (zip64 ? 45 : 20)) {
      throw new Error(`check "local version needed": ${where} needs ${localNeeded}, its form ${zip64 ? 45 : 20}`);
    }
    const local = { crc: zip.readUInt32LE(offset + 14), csize: zip.readUInt32LE(offset + 18), usize: zip.readUInt32LE(offset + 22) };
    if (zip64 && (local.csize !== U32 || local.usize !== U32 || local64.length !== 16)) {
      throw new Error(`${where}: local ZIP64 without 0xFFFFFFFF sizes and a field of 16 bytes`);
    }
    if (zip64 && (flags & 8) !== 0 && local64.some((b) => b !== 0)) {
      throw new Error(`check "local ZIP64 field zero": ${where} has bit 3 and values in its local ZIP64 field`);
    }
    const dataStart = offset + 30 + localNameLength + localExtraLength;
    let descriptorLength = 0;
    if ((flags & 8) !== 0) {
      const d = dataStart + csize;
      descriptorLength = zip64 ? 24 : 16;
      const descriptor = zip64
        ? { sig: zip.readUInt32LE(d), crc: zip.readUInt32LE(d + 4), csize: Number(zip.readBigUInt64LE(d + 8)), usize: Number(zip.readBigUInt64LE(d + 16)) }
        : { sig: zip.readUInt32LE(d), crc: zip.readUInt32LE(d + 4), csize: zip.readUInt32LE(d + 8), usize: zip.readUInt32LE(d + 12) };
      if (descriptor.sig !== SIG_DESCRIPTOR || descriptor.crc !== crc || descriptor.csize !== csize || descriptor.usize !== usize) {
        throw new Error(`${where}: data descriptor differs from the central header`);
      }
      if (local.crc !== 0 || (!zip64 && (local.csize !== 0 || local.usize !== 0))) throw new Error(`${where}: bit 3 with values in the local header`);
    } else if (zip64 || local.crc !== crc || local.csize !== csize || local.usize !== usize) {
      throw new Error(`${where}: local header without bit 3 differs from the central header`);
    }
    next = dataStart + csize + descriptorLength;
    const data = zip.subarray(dataStart, dataStart + csize);
    out.push({
      name, flags, method, external, dosTime, mtime, zip64, central64, versionNeeded, madeBy, offset,
      get content(): Buffer {
        if (method !== 0 && method !== 8) throw new Error(`${where}: method ${method}`);
        const content = method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
        if (content.length !== usize || (zlib.crc32(content) >>> 0) !== crc) throw new Error(`${where}: content differs from size or CRC`);
        return content;
      },
    });
    p += 46 + nameLength + extraLength + commentLength;
  }
  if (next !== cdOffset) throw new Error(`check "contiguity": the last entry ends at ${next}, the central directory begins at ${cdOffset}`);
  if (p - cdOffset !== cdSize) throw new Error(`check "directory size": the directory is ${p - cdOffset} bytes, the end says ${cdSize}`);
  const endAt = end.locator === null ? eocdAt : bigToNumber(end.locator.offset as bigint, 'ZIP64 end offset');
  const follows = end.locator === null || (end.eocd64!.size === 44n && endAt + 56 === eocdAt - 20);
  if (endAt !== p || !follows) throw new Error(`check "end follows directory": the directory ends at ${p}, the end records begin at ${endAt}`);
  return out;
}

const systemRoot = (): string => process.env.SystemRoot ?? 'C:\\Windows';
const quotePs = (s: string): string => `'${s.replaceAll("'", "''")}'`;

async function tool(name: string, file: string, args: string[]): Promise<void> {
  try {
    await run(file, args, { windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    const e = error as { code?: unknown; stderr?: unknown; stdout?: unknown };
    throw new Error(`${name} failed (exit ${String(e.code)}): ${String(e.stderr ?? '')}${String(e.stdout ?? '')}`, { cause: error });
  }
}

function powershell(): string {
  return path.join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Expand-Archive alone (Windows): unpacks `zipFile` into `dir`. */
export async function expandArchive(zipFile: string, dir: string): Promise<void> {
  await tool('expand', powershell(), [
    '-NoProfile', '-NonInteractive', '-Command',
    `$ProgressPreference = 'SilentlyContinue'; Expand-Archive -LiteralPath ${quotePs(path.resolve(zipFile))} -DestinationPath ${quotePs(path.resolve(dir))} -ErrorAction Stop`,
  ]);
}

/**
 * The Explorer's ZIP folder (Windows): Shell.Application CopyHere with 4+16+1024 (no progress, yes to all, no error
 * dialog), then waits in the same process until every file and folder of the ZIP is there with its size, twice in a
 * row, at most 20 s; else exits with 3. The copy runs in that process, so it must stay until the copy is done.
 */
async function explorer(zipFile: string, dir: string): Promise<void> {
  const entries = zipEntries(fs.readFileSync(zipFile));
  const dirs = new Set<string>();
  let files = 0;
  let bytes = 0;
  for (const e of entries) {
    const parts = e.name.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    if (!e.name.endsWith('/')) {
      files++;
      bytes += e.content.length;
    }
  }
  const items = files + dirs.size;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$shell = New-Object -ComObject Shell.Application',
    `$zip = $shell.NameSpace(${quotePs(path.resolve(zipFile))})`,
    `$dest = $shell.NameSpace(${quotePs(path.resolve(dir))})`,
    "if ($null -eq $zip -or $null -eq $dest) { [Console]::Error.WriteLine('explorer: no folder'); exit 2 }",
    '$dest.CopyHere($zip.Items(), 1044)',
    '$deadline = (Get-Date).AddSeconds(20)',
    '$same = 0',
    'while ($true) {',
    `  $found = @(Get-ChildItem -LiteralPath ${quotePs(path.resolve(dir))} -Recurse -Force)`,
    '  $sum = [int64](($found | Where-Object { -not $_.PSIsContainer } | Measure-Object -Property Length -Sum).Sum)',
    `  if ($found.Count -eq ${items} -and $sum -eq ${bytes}) { $same++; if ($same -ge 2) { exit 0 } } else { $same = 0 }`,
    `  if ((Get-Date) -gt $deadline) { [Console]::Error.WriteLine("explorer: $($found.Count) of ${items} items, $sum of ${bytes} bytes"); exit 3 }`,
    '  Start-Sleep -Milliseconds 250',
    '}',
  ].join('\n');
  await tool('explorer', powershell(), ['-NoProfile', '-NonInteractive', '-Sta', '-Command', script]);
}

/**
 * Unpacks `zipFile` with each tool of this system into its own new folder below `into`; returns { tool, dir }[].
 * win32: 'tar' (tar.exe -xf) and 'expand' (Expand-Archive); with `explorer: true` also 'explorer' (Shell.Application CopyHere
 * 4+16+1024, then waits until every file and folder of the ZIP is there, at most 20 s, else throws). linux: 'unzip' (unzip -q).
 * Elsewhere throws. A tool's exit code other than 0 throws. Tools are started with execFile, arguments as a list, no shell.
 */
export async function unpackWithSystemTools(zipFile: string, into: string, opts?: { explorer?: boolean }): Promise<{ tool: string; dir: string }[]> {
  const zip = path.resolve(zipFile);
  const out: { tool: string; dir: string }[] = [];
  const folder = (name: string): string => {
    const dir = path.join(into, name);
    fs.mkdirSync(dir);
    out.push({ tool: name, dir });
    return dir;
  };
  if (process.platform === 'win32') {
    await tool('tar', path.join(systemRoot(), 'System32', 'tar.exe'), ['-xf', zip, '-C', folder('tar')]);
    await expandArchive(zip, folder('expand'));
    if (opts?.explorer === true) await explorer(zip, folder('explorer'));
    return out;
  }
  if (process.platform === 'linux') {
    await tool('unzip', 'unzip', ['-q', zip, '-d', folder('unzip')]);
    return out;
  }
  throw new Error(`no tools to unpack a ZIP on ${process.platform}`);
}
