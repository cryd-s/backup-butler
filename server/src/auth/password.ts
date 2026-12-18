import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 256;
export const USERNAME_MAX = 64;

const N = 65536;
const R = 8;
const P = 1;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

// Bounds for parameters read from a stored value. They keep a damaged or
// planted value from making scrypt allocate huge memory or run for minutes.
// Worst case: 128 * 65536 * 16 = 128 MiB.
const N_MIN = 1024;
const N_MAX = 65536;
const R_MAX = 16;
const P_MAX = 4;
const SALT_MIN = 8;
const SALT_MAX = 64;
const HASH_MIN = 16;
const HASH_MAX = 64;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function derive(password: string, salt: Buffer, length: number, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFC'),
      salt,
      length,
      { N: n, r, p, maxmem: 128 * n * r * 2 + 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, HASH_BYTES, N, R, P);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function parseInteger(text: string): number | null {
  return /^[1-9][0-9]{0,9}$/.test(text) ? Number(text) : null;
}

function parseBase64(text: string, min: number, max: number): Buffer | null {
  if (!BASE64.test(text) || text.length % 4 !== 0) return null;
  const bytes = Buffer.from(text, 'base64');
  return bytes.length >= min && bytes.length <= max ? bytes : null;
}

/**
 * False for a wrong password and for a stored value that cannot be read. If
 * the calculation itself fails it is false too, but `onError` gets the error's
 * name, never its message.
 */
export async function verifyPassword(
  password: string,
  stored: string,
  onError?: (errorName: string) => void,
): Promise<boolean> {
  try {
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const n = parseInteger(parts[1]!);
    const r = parseInteger(parts[2]!);
    const p = parseInteger(parts[3]!);
    if (n === null || r === null || p === null) return false;
    if (n < N_MIN || n > N_MAX || (n & (n - 1)) !== 0) return false;
    if (r > R_MAX || p > P_MAX) return false;
    // OpenSSL refuses N >= 2^(16 r); that is an unusable stored value, not a failing calculation.
    if (n >= 2 ** (16 * r)) return false;
    const salt = parseBase64(parts[4]!, SALT_MIN, SALT_MAX);
    const expected = parseBase64(parts[5]!, HASH_MIN, HASH_MAX);
    if (!salt || !expected) return false;
    const actual = await derive(password, salt, expected.length, n, r, p);
    return timingSafeEqual(actual, expected);
  } catch (e) {
    onError?.(e instanceof Error && e.name ? e.name : 'Error');
    return false;
  }
}

export type CredentialsInput =
  | { ok: true; username: string; password: string }
  | { ok: false; field: 'username' | 'password' };

export function validateCredentialsInput(username: unknown, password: unknown): CredentialsInput {
  if (typeof username !== 'string') return { ok: false, field: 'username' };
  const name = username.trim();
  if (name.length < 1 || name.length > USERNAME_MAX) return { ok: false, field: 'username' };
  if (typeof password !== 'string') return { ok: false, field: 'password' };
  const normalized = password.normalize('NFC');
  if (normalized.length < PASSWORD_MIN || normalized.length > PASSWORD_MAX) {
    return { ok: false, field: 'password' };
  }
  return { ok: true, username: name, password: normalized };
}
