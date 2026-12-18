import path from 'node:path';
import { isInside, PathError } from '../fs/paths.ts';
import type { Lang } from '../language.ts';
import { REL_PATH_MAX } from './caps.ts';

// Paths in a state, relative to its folder, as the browser sends them: never trusted. Only what relPathOf takes goes
// on to restic (masked by escapeInclude) or to the disk (placePath).

/** Longest name a Linux file system takes, in UTF-8 bytes (NAME_MAX). */
const NAME_BYTES_MAX = 255;

/**
 * Ein Pfad im Stand relativ zum Ordner: '/', '/a', '/a/b'. null bei allem anderen: kein String, nicht wohlgeformt
 * (isWellFormed), länger als REL_PATH_MAX, ohne führendes '/', leere Teile, '.', '..', '\0' oder \p{Cc}; '/' nur mit root.
 */
export function relPathOf(value: unknown, options: { root: boolean }): string | null {
  if (typeof value !== 'string' || !value.isWellFormed() || value.length > REL_PATH_MAX) return null;
  if (value === '/') return options.root ? '/' : null;
  if (!value.startsWith('/')) return null;
  for (const part of value.slice(1).split('/')) {
    if (part === '' || part === '.' || part === '..' || /\p{Cc}/u.test(part)) return null;
  }
  return value;
}

/** treeRoot + rel als Pfad im Baum ('/mnt/user/Dokumente' + '/a' → '/mnt/user/Dokumente/a'; rel '/' → treeRoot). */
export function joinTree(treeRoot: string, rel: string): string {
  if (rel === '/') return treeRoot;
  return `${treeRoot.endsWith('/') ? treeRoot.slice(0, -1) : treeRoot}${rel}`;
}

/**
 * Ort auf der Platte für rel unter place (path.join mit den Teilen; unter Windows mit \).
 * relPathOf takes a `\` inside a name (Linux allows it); on Windows path.join reads it as a separator and resolves `..`.
 * A result that is not strictly below the place: PathError('path_not_allowed'), nothing touched.
 */
export function placePath(place: string, rel: string): string {
  if (rel === '/') return place;
  const result = path.join(place, ...rel.slice(1).split('/'));
  if (!isInside(place, result) || path.resolve(result) === path.resolve(place)) throw new PathError('path_not_allowed');
  return result;
}

const two = (n: number): string => String(n).padStart(2, '0');

/**
 * `${name} (Stand JJJJ-MM-TT HH-MM)` (English: `(version …)`, R9) in Ortszeit, ab n = 2 mit ` ${n}`; der Name wird so gekürzt (nach Codepoints),
 * dass das Ganze höchstens 255 Bytes UTF-8 hat. No colon: Windows shares refuse it. A time that is none: TypeError.
 */
export function newFolderName(name: string, stateTime: string, n: number, lang: Lang = 'de'): string {
  const time = new Date(stateTime);
  if (Number.isNaN(time.getTime())) throw new TypeError('The time of the state is not a time');
  const stamp = `${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())} ${two(time.getHours())}-${two(time.getMinutes())}`;
  const suffix = ` (${lang === 'en' ? 'version' : 'Stand'} ${stamp})${n >= 2 ? ` ${n}` : ''}`;
  const room = NAME_BYTES_MAX - Buffer.byteLength(suffix, 'utf8');
  let kept = '';
  let bytes = 0;
  for (const char of name) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > room) break;
    kept += char;
    bytes += size;
  }
  return `${kept}${suffix}`;
}
