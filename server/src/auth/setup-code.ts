import { randomBytes as cryptoRandomBytes, timingSafeEqual } from 'node:crypto';
import { ALPHABET, normalizeGroups } from '../secrets/store.ts';

/**
 * The one-time code that creating the account asks for while there is no
 * account. The app writes it to the container's log at the start, so only
 * someone who can read that log, who runs Unraid, can create the account.
 * It lives in memory only.
 */

const CODE_BYTES = 5;
const CODE_CHARS = 8;

/** 5 random bytes as 8 characters of ALPHABET, in two groups: 'XXXX-XXXX'. */
export function generateSetupCode(randomBytes: (n: number) => Buffer = cryptoRandomBytes): string {
  const bytes = randomBytes(CODE_BYTES);
  if (!Buffer.isBuffer(bytes) || bytes.length !== CODE_BYTES) {
    throw new Error(`Für den Code werden genau ${CODE_BYTES} Zufallsbyte gebraucht.`);
  }
  // 40 bits, exactly 8 * 5.
  let value = BigInt(`0x${bytes.toString('hex')}`);
  let chars = '';
  for (let i = 0; i < CODE_CHARS; i++) {
    chars = ALPHABET[Number(value & 31n)]! + chars;
    value >>= 5n;
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/**
 * Whether `typed` is the code, as a person would type it (see normalizeGroups).
 * False for anything that cannot be a code. The comparison takes the same
 * time wherever the two differ.
 */
export function setupCodeMatches(typed: unknown, code: string): boolean {
  const cleaned = normalizeGroups(typed, CODE_CHARS);
  if (cleaned === null) return false;
  const a = Buffer.from(cleaned, 'utf8');
  const b = Buffer.from(code, 'utf8');
  // Both have the code's fixed length; this only guards a malformed `code`.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
