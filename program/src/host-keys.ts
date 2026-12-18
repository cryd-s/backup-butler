import { createHash } from 'node:crypto';

// Lines for known_hosts: from the emergency file, or read by ssh-keyscan when there is none.

const KEY_TYPES = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];
/** `<host> <type> <base64>`: one space between, the host neither a comment (#) nor a marker (@). */
const LINE = /^([^\s#@]\S*) (\S+) ([A-Za-z0-9+/]+={0,2})$/;

/** The key type a key blob names in its first field, or null. */
function blobType(blob: Buffer): string | null {
  if (blob.length < 4) return null;
  const length = blob.readUInt32BE(0);
  if (length > blob.length - 4) return null;
  return blob.subarray(4, 4 + length).toString('latin1');
}

function isLine(line: unknown): line is string {
  if (typeof line !== 'string') return false;
  const match = LINE.exec(line);
  if (match === null || !KEY_TYPES.includes(match[2]!)) return false;
  // The key itself names the same type as the line.
  return blobType(Buffer.from(match[3]!, 'base64')) === match[2];
}

/** Nur Zeilen `<host> <ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|ssh-rsa> <base64>`; sonst null. */
export function knownHostsLines(lines: readonly string[]): string[] | null {
  if (!Array.isArray(lines)) return null;
  return lines.every(isLine) ? [...lines] : null;
}

/** 'SHA256:' + base64(sha256(blob)) ohne '=': as `ssh-keygen -lf` shows it. */
export function fingerprintOf(line: string): string {
  const blob = line.split(' ')[2] ?? '';
  return `SHA256:${createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`;
}
