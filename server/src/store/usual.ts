import type { SettingsStore } from './settings.ts';

// Etappe 21: what is usual for one entry in one target. The amount of new data and the time of its last backups are
// kept, and a backup far beyond all of them is told: files that were all encrypted look like nothing but new data, and a
// dying disk or line makes everything slow. It lives in the settings like the marks beside it (no new column: an older
// image must still open the database). Nothing is held back or stopped by it; it only tells.

/** So many backups are remembered, the newest last. */
export const USUAL_KEPT = 10;
/** With fewer earlier backups than this nothing is usual yet, so nothing is judged. */
export const USUAL_MIN = 5;
/** Grown: so many times the most new data of the remembered backups … */
export const GROWN_TIMES = 5;
/** … and at least this much … */
export const GROWN_MIN_BYTES = 100_000_000;
/** … which is either a lot by itself, or a good part of the whole entry. */
export const GROWN_LARGE_BYTES = 5_000_000_000;
export const GROWN_SHARE = 0.25;
/** Slow: so many times the longest of the remembered backups, and at least so many seconds longer. */
export const SLOW_TIMES = 3;
export const SLOW_MIN_EXTRA_SECONDS = 1800;

export type Odd =
  | { kind: 'grown'; newBytes: number; usualBytes: number }
  /** `times`: how many times the longest before, a whole number. */
  | { kind: 'slow'; times: number };

interface One { bytes: number; seconds: number }
interface Usual { recent: One[]; odd: Odd | null }

const NONE: Usual = { recent: [], odd: null };

/** The key of what is usual for entry `itemId` in target `targetId`. */
export function usualKey(itemId: string, targetId: string): string {
  return `usual:${itemId}:${targetId}`;
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function oddOf(value: unknown): Odd | null {
  const odd = value as Partial<Record<'kind' | 'newBytes' | 'usualBytes' | 'times', unknown>> | null | undefined;
  if (odd?.kind === 'grown' && isCount(odd.newBytes) && isCount(odd.usualBytes)) {
    return { kind: 'grown', newBytes: odd.newBytes, usualBytes: odd.usualBytes };
  }
  return odd?.kind === 'slow' && isCount(odd.times) ? { kind: 'slow', times: odd.times } : null;
}

/** What is stored; a value that cannot be read counts as none. */
function read(settings: Pick<SettingsStore, 'get'>, key: string): Usual {
  try {
    const stored = JSON.parse(settings.get(key) ?? 'null') as { recent?: unknown; odd?: unknown } | null;
    if (stored === null || !Array.isArray(stored.recent)) return NONE;
    const recent = (stored.recent as Partial<One>[]).filter((one): one is One => isCount(one?.bytes) && isCount(one?.seconds));
    return { recent: recent.slice(-USUAL_KEPT), odd: oddOf(stored.odd) };
  } catch {
    return NONE;
  }
}

/** What stands out about a backup beside the ones before it; growing goes before taking long, which it explains. */
export function judge(recent: readonly One[], now: One & { totalBytes: number }): Odd | null {
  if (recent.length < USUAL_MIN) return null;
  const usualBytes = Math.max(...recent.map((one) => one.bytes));
  const much = now.bytes >= GROWN_LARGE_BYTES || now.bytes >= now.totalBytes * GROWN_SHARE;
  if (now.bytes >= GROWN_MIN_BYTES && much && now.bytes >= usualBytes * GROWN_TIMES) {
    return { kind: 'grown', newBytes: now.bytes, usualBytes };
  }
  const longest = Math.max(...recent.map((one) => one.seconds), 1);
  if (now.seconds >= longest * SLOW_TIMES && now.seconds - longest >= SLOW_MIN_EXTRA_SECONDS) {
    return { kind: 'slow', times: Math.floor(now.seconds / longest) };
  }
  return null;
}

/**
 * Remembers a stored backup and what stood out about it. `expected`: the person just chose other subfolders, so growing
 * is what they asked for: it is remembered but not told. The next backup is judged anew, so a finding stands until then;
 * and as the odd one is remembered too, a lasting change is told once and is usual from then on.
 */
export function noteUsual(
  settings: Pick<SettingsStore, 'get' | 'set'>, itemId: string, targetId: string,
  now: One & { totalBytes: number }, expected: boolean,
): Odd | null {
  const key = usualKey(itemId, targetId);
  const { recent } = read(settings, key);
  const odd = expected ? null : judge(recent, now);
  const kept = [...recent, { bytes: now.bytes, seconds: now.seconds }].slice(-USUAL_KEPT);
  settings.set(key, JSON.stringify({ recent: kept, odd }));
  return odd;
}

/** What stood out about the last backup of the entry into the target; null when nothing did. */
export function oddOfPair(settings: Pick<SettingsStore, 'get'>, itemId: string, targetId: string): Odd | null {
  return read(settings, usualKey(itemId, targetId)).odd;
}
