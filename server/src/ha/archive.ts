import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// The integration for Home Assistant as a download (Etappe 20): a ZIP and a tar.gz written here, so that no
// dependency is needed. Both are deterministic (same files, same bytes): fixed time stamp, sorted paths.

export interface ArchiveFile {
  /** With forward slashes, no leading slash. */
  path: string;
  data: Buffer;
}

/** Every path in both archives lies under this folder, so that unpacking in custom_components/ gives the integration. */
export const ARCHIVE_ROOT = 'backup_butler';

// 2026-01-01 00:00:00 UTC. Fixed, so that the same files make the same archive.
const STAMP_SECONDS = Date.UTC(2026, 0, 1) / 1000;
// The same moment as MS-DOS date and time (the ZIP format has nothing else).
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME = 0;

function sorted(files: ArchiveFile[]): ArchiveFile[] {
  return [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function rooted(file: ArchiveFile): string {
  return `${ARCHIVE_ROOT}/${file.path}`;
}

export function writeZip(files: ArchiveFile[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const file of sorted(files)) {
    const name = Buffer.from(rooted(file), 'utf8');
    const crc = zlib.crc32(file.data);
    // An empty file is stored; for the rest deflate is what every reader knows.
    const method = file.data.length === 0 ? 0 : 8;
    const body = method === 0 ? file.data : zlib.deflateRawSync(file.data, { level: 9 });
    // Bit 11: the name is UTF-8.
    const flags = 0x0800;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4); // made by
    entry.writeUInt16LE(20, 6); // needed
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(file.data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    // extra, comment, disk, internal attributes: 0
    entry.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attributes: a regular file, rw-r--r--
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);

    parts.push(local, name, body);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** ustar keeps a name in 100 characters, or in a prefix of 155 and a name of 100, split at a slash. */
function splitTarName(name: string): { prefix: string; name: string } {
  if (Buffer.byteLength(name) <= 100) return { prefix: '', name };
  for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
    const prefix = name.slice(0, i);
    const rest = name.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) return { prefix, name: rest };
  }
  throw new Error('A path is too long for a tar archive');
}

function tarHeader(file: ArchiveFile): Buffer {
  const header = Buffer.alloc(512);
  const { prefix, name } = splitTarName(rooted(file));
  const put = (text: string, at: number): void => void header.write(text, at, 'utf8');
  const octal = (value: number, at: number, width: number): void => put(value.toString(8).padStart(width - 1, '0') + '\0', at);
  put(name, 0);
  octal(0o644, 100, 8);
  octal(0, 108, 8); // uid
  octal(0, 116, 8); // gid
  octal(file.data.length, 124, 12);
  octal(STAMP_SECONDS, 136, 12);
  header.fill(0x20, 148, 156); // the checksum is counted with blanks in its place
  put('0', 156); // a regular file
  put('ustar\0', 257);
  put('00', 263);
  put(prefix, 345);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return header;
}

export function writeTarGz(files: ArchiveFile[]): Buffer {
  const parts: Buffer[] = [];
  for (const file of sorted(files)) {
    parts.push(tarHeader(file), file.data);
    const pad = (512 - (file.data.length % 512)) % 512;
    if (pad > 0) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024)); // the end: two empty blocks
  // Node writes 0 as the time in the gzip header, so the bytes do not change from one call to the next.
  return zlib.gzipSync(Buffer.concat(parts), { level: 9 });
}

export interface IntegrationFolder {
  files: ArchiveFile[];
  version: string;
}

function collect(root: string, dir: string, into: ArchiveFile[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(root, full, into);
    else if (entry.isFile()) into.push({ path: path.relative(root, full).split(path.sep).join('/'), data: fs.readFileSync(full) });
  }
}

/**
 * The integration's folder with its version from manifest.json; null when the folder is missing, holds no readable
 * manifest.json or the manifest names no version.
 */
export function readIntegrationFolder(dir: string): IntegrationFolder | null {
  try {
    const files: ArchiveFile[] = [];
    collect(dir, dir, files);
    const manifest = files.find((file) => file.path === 'manifest.json');
    if (manifest === undefined) return null;
    const version = (JSON.parse(manifest.data.toString('utf8')) as { version?: unknown }).version;
    return typeof version === 'string' && version !== '' ? { files: sorted(files), version } : null;
  } catch {
    return null;
  }
}
