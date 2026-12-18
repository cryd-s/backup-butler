import { createPublicKey, generateKeyPairSync } from 'node:crypto';
// service.ts imports this file too: TargetError is only used when a function here is called, never while the modules load.
import { TargetError } from './service.ts';

// What a person types for a target over SFTP (a Hetzner Storage Box or any SFTP server), checked and cleaned before
// anything is called; and the key the app deposits at the server so that it need not keep the password.

export interface RemoteTargetInput {
  kind: 'storagebox' | 'sftp'; name: string; host: string; port: number; user: string; path: string;
  auth: 'key' | 'password'; password: string; uploadLimitMbit: number | null;
}

export const DEFAULT_PORT: Readonly<Record<'storagebox' | 'sftp', number>> = { storagebox: 23, sftp: 22 };

/** The folder at the server when none is given. */
const DEFAULT_PATH = 'unraid-backup';
const NAME_MAX = 40;
const PATH_MAX = 1024;
const PASSWORD_MAX = 1024;
const UPLOAD_LIMIT_MAX = 10_000;
const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const USER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A name of a host has at most 253 characters (RFC 1035). */
const HOST_MAX = 253;

function field(name: NonNullable<TargetError['field']>): TargetError {
  return new TargetError('invalid_input', name);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Trimmed, lower case, without a leading sftp:// or ssh:// and without / at the end; a name of a host or IPv4. */
function hostOf(raw: unknown): string {
  if (typeof raw !== 'string') throw field('host');
  const host = raw.trim().toLowerCase().replace(/^(sftp|ssh):\/\//, '').replace(/\/+$/, '');
  if (host.length > HOST_MAX || !(HOST_NAME.test(host) || IPV4.test(host))) throw field('host');
  return host;
}

/** Trimmed, one / at either end dropped; every part not empty, not . or .., without \ and control characters. */
function pathOf(raw: unknown): string {
  if (raw === undefined || raw === null) return DEFAULT_PATH;
  if (typeof raw !== 'string') throw field('path');
  const trimmed = raw.trim();
  if (trimmed === '') return DEFAULT_PATH;
  const folder = trimmed.replace(/^\//, '').replace(/\/$/, '');
  if (folder.length > PATH_MAX || !folder.isWellFormed() || /[\\\p{Cc}]/u.test(folder)) throw field('path');
  if (folder.split('/').some((part) => part === '' || part === '.' || part === '..')) throw field('path');
  return folder;
}

/**
 * The input as the app uses it, or TargetError('invalid_input', <feld>) with feld one of name | host | port | user | path |
 * password | uploadLimitMbit | kind, checked in this order after kind; an `auth` that is neither 'key' nor 'password':
 * invalid_input without a field. A cleaned input passes again unchanged. The error never carries a value.
 */
export function parseRemoteInput(body: unknown): RemoteTargetInput {
  const input = isObject(body) ? body : {};
  const kind = input.kind;
  if (kind !== 'storagebox' && kind !== 'sftp') throw field('kind');

  if (typeof input.name !== 'string') throw field('name');
  const name = input.name.trim();
  if (name.length < 1 || name.length > NAME_MAX) throw field('name');

  const host = hostOf(input.host);

  let port = DEFAULT_PORT[kind];
  if (input.port !== undefined && input.port !== null) {
    if (typeof input.port !== 'number' || !Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) throw field('port');
    port = input.port;
  }

  if (typeof input.user !== 'string' || !USER.test(input.user)) throw field('user');
  const user = input.user;

  const folder = pathOf(input.path);

  const password = input.password;
  if (typeof password !== 'string' || password.length < 1 || password.length > PASSWORD_MAX || /[\r\n]/.test(password)) {
    throw field('password');
  }

  let uploadLimitMbit: number | null = null;
  if (input.uploadLimitMbit !== undefined && input.uploadLimitMbit !== null) {
    const limit = input.uploadLimitMbit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > UPLOAD_LIMIT_MAX) throw field('uploadLimitMbit');
    uploadLimitMbit = limit;
  }

  const auth = input.auth ?? 'key';
  if (auth !== 'key' && auth !== 'password') throw new TargetError('invalid_input');

  return { kind, name, host, port, user, path: folder, auth, password, uploadLimitMbit };
}

/** One field of SSH's wire format: its length as 4 bytes, then the bytes. */
function wireField(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

/** ed25519, PKCS8-PEM, 'ssh-ed25519 <b64> unraid-backup'. */
export function generateKeyPair(): { privatePem: string; publicLine: string } {
  const { privateKey } = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  // The SPKI of an ed25519 key ends with the 32 bytes of the key itself.
  const raw = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  const blob = Buffer.concat([wireField(Buffer.from('ssh-ed25519')), wireField(raw)]);
  return { privatePem, publicLine: `ssh-ed25519 ${blob.toString('base64')} unraid-backup` };
}

/** authorized_keys with `publicLine` as a line of its own; unchanged if it is there already. Nothing else changes. */
export function withKey(authorizedKeys: string | null, publicLine: string): string {
  const existing = authorizedKeys ?? '';
  if (existing.split(/\r?\n/).some((line) => line.trim() === publicLine)) return existing;
  if (existing === '') return `${publicLine}\n`;
  return `${existing}${existing.endsWith('\n') ? '' : '\n'}${publicLine}\n`;
}

/**
 * What restic gets for rclone: the program, its arguments, four connections. restic splits the value of
 * rclone.program at spaces, and quoting does not help: a path with a space is refused (TypeError naming the setting,
 * never the path).
 */
export function rcloneOptions(programPath: string): string[] {
  if (typeof programPath !== 'string' || programPath === '' || /\s/.test(programPath)) {
    throw new TypeError('rclone.program: the path of rclone must not contain a space');
  }
  return [`rclone.program=${programPath}`, 'rclone.args=serve restic --stdio --b2-hard-delete', 'rclone.connections=4'];
}
