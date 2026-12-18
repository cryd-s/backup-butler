// manifest.json of a VM backup (version 1): what the app needs to bring the VM back, without a secret (design 4, 9).
import { VM_DESCRIPTION_MAX_BYTES } from '../limits.ts';
import { UUID_PATTERN } from './types.ts';

export const MANIFEST_FILE = 'manifest.json';

export interface ManifestSmallFile {
  kind: 'nvram' | 'tpm' | 'snapshotdb';
  /** Ort auf dem Server, absolut. */
  serverPath: string;
  /** Im Ordner des Stands: 'nvram.fd', 'tpm/<Datei>', 'snapshots/unraid-snapshots.db'. */
  file: string;
  sizeBytes: number;
  owner: number | null;
  group: number | null;
  mode: string | null;
}

export interface VmManifest {
  version: 1;
  app: string;
  createdAt: string;
  name: string;
  uuid: string;
  autostart: boolean;
  wasRunning: boolean;
  disks: {
    target: string;
    path: string;
    format: 'raw' | 'qcow2';
    chain: { path: string; format: 'raw' | 'qcow2'; sizeBytes: number; allocatedBytes: number | null; virtualBytes: number | null }[];
  }[];
  smallFiles: ManifestSmallFile[];
  tpm: { version: '2.0' | '1.2'; dir: string; source: { type: 'dir' | 'file'; path: string } | null } | null;
  snapshots: string[];
}

/** The message names the field, never a value. */
export class ManifestError extends Error {
  readonly field: string;
  constructor(field: string) {
    super(`manifest.json: invalid field ${field}`);
    this.name = 'ManifestError';
    this.field = field;
  }
}

export function serializeManifest(manifest: VmManifest): string {
  return JSON.stringify(manifest, null, 2);
}

type Obj = Record<string, unknown>;

function fail(field: string): never {
  throw new ManifestError(field);
}

function obj(value: unknown, field: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail(field);
  return value as Obj;
}

function arr(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) return fail(field);
  return value;
}

function str(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') return fail(field);
  return value;
}

function bool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') return fail(field);
  return value;
}

function count(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return fail(field);
  return value;
}

function countOrNull(value: unknown, field: string): number | null {
  return value === null ? null : count(value, field);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) return fail(field);
  return value as T;
}

function hasDotDot(path: string): boolean {
  return path.split(/[\\/]/).includes('..');
}

/** An absolute path of the server, without '..' and without a NUL. */
function absolute(value: unknown, field: string): string {
  const path = str(value, field);
  if (!path.startsWith('/') || hasDotDot(path) || path.includes('\0')) return fail(field);
  return path;
}

/**
 * The path of a disk file: absolute like every path of the server. Where the app itself runs on Windows (the tests
 * and the demo of a development machine, whose disk files lie on a drive and are named by their real path), a path
 * of a drive counts as absolute too. On the server (Linux) it is refused like every path without a leading '/'.
 */
function diskPath(value: unknown, field: string): string {
  if (process.platform === 'win32' && typeof value === 'string' && /^[A-Za-z]:[\\/]/.test(value)) {
    if (hasDotDot(value) || value.includes('\0')) return fail(field);
    return value;
  }
  return absolute(value, field);
}

/** A path inside the folder of a Stand: relative, without '..'. */
function inside(value: unknown, field: string): string {
  const path = str(value, field);
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path) || hasDotDot(path) || path.includes('\0')) {
    return fail(field);
  }
  return path;
}

const FORMATS = ['raw', 'qcow2'] as const;

export function parseManifest(text: string): VmManifest {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > VM_DESCRIPTION_MAX_BYTES) return fail('manifest');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail('manifest');
  }
  const m = obj(parsed, 'manifest');
  if (m.version !== 1) return fail('version');

  const uuid = str(m.uuid, 'uuid');
  if (!UUID_PATTERN.test(uuid)) return fail('uuid');

  const disks = arr(m.disks, 'disks').map((d, i) => {
    const at = `disks[${i}]`;
    const disk = obj(d, at);
    return {
      target: str(disk.target, `${at}.target`),
      path: diskPath(disk.path, `${at}.path`),
      format: oneOf(disk.format, FORMATS, `${at}.format`),
      chain: arr(disk.chain, `${at}.chain`).map((l, j) => {
        const lat = `${at}.chain[${j}]`;
        const link = obj(l, lat);
        return {
          path: diskPath(link.path, `${lat}.path`),
          format: oneOf(link.format, FORMATS, `${lat}.format`),
          sizeBytes: count(link.sizeBytes, `${lat}.sizeBytes`),
          allocatedBytes: countOrNull(link.allocatedBytes, `${lat}.allocatedBytes`),
          virtualBytes: countOrNull(link.virtualBytes, `${lat}.virtualBytes`),
        };
      }),
    };
  });

  const smallFiles = arr(m.smallFiles, 'smallFiles').map((f, i): ManifestSmallFile => {
    const at = `smallFiles[${i}]`;
    const file = obj(f, at);
    const mode = file.mode === null ? null : str(file.mode, `${at}.mode`);
    return {
      kind: oneOf(file.kind, ['nvram', 'tpm', 'snapshotdb'] as const, `${at}.kind`),
      serverPath: absolute(file.serverPath, `${at}.serverPath`),
      file: inside(file.file, `${at}.file`),
      sizeBytes: count(file.sizeBytes, `${at}.sizeBytes`),
      owner: countOrNull(file.owner, `${at}.owner`),
      group: countOrNull(file.group, `${at}.group`),
      mode,
    };
  });

  let tpm: VmManifest['tpm'] = null;
  if (m.tpm !== null) {
    const t = obj(m.tpm, 'tpm');
    let source: NonNullable<VmManifest['tpm']>['source'] = null;
    if (t.source !== null) {
      const s = obj(t.source, 'tpm.source');
      source = { type: oneOf(s.type, ['dir', 'file'] as const, 'tpm.source.type'), path: absolute(s.path, 'tpm.source.path') };
    }
    tpm = { version: oneOf(t.version, ['2.0', '1.2'] as const, 'tpm.version'), dir: absolute(t.dir, 'tpm.dir'), source };
  }

  const snapshots = arr(m.snapshots, 'snapshots').map((s, i) => str(s, `snapshots[${i}]`));

  return {
    version: 1,
    app: str(m.app, 'app'),
    createdAt: str(m.createdAt, 'createdAt'),
    name: str(m.name, 'name'),
    uuid,
    autostart: bool(m.autostart, 'autostart'),
    wasRunning: bool(m.wasRunning, 'wasRunning'),
    disks,
    smallFiles,
    tpm,
    snapshots,
  };
}
