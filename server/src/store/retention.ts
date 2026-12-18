import type { Retention } from '../api-types.ts';
import type { Item } from './items.ts';
import type { TargetKindRow } from './target-kinds.ts';
import type { Target } from './targets.ts';

/**
 * The numbers an entry keeps in a target (Design 3): its own, else those of its kind in this target (the row of
 * target_kinds), else the target's. Never those of another kind.
 */
export function effectiveRetention(
  item: Pick<Item, 'retention'>, target: Pick<Target, 'retention'>, kindRow?: Pick<TargetKindRow, 'retention'> | null,
): Retention {
  return item.retention ?? kindRow?.retention ?? target.retention;
}

/** restic's time of a state (RFC 3339): the wall clock it was stamped with, and its offset. */
const STATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/i;

interface Stamp {
  id: string;
  /** Whole seconds since 1970 (UTC) and the nanoseconds after them: the instant, to restic's precision. */
  seconds: number;
  nanos: number;
  /** Buckets from the wall clock the time carries, as Go reads them from the parsed time. */
  day: string;
  week: string;
  month: string;
}

function stampOf(state: { id: string; time: string }): Stamp {
  const m = STATE_TIME.exec(state.time);
  if (m === null) throw new TypeError(`keepPreview: not a time of restic: ${JSON.stringify(state.time)}`);
  const [, y, mo, d, h, mi, sec, fraction, zone] = m as unknown as string[];
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec)) / 1000;
  const offset = zone!.toUpperCase() === 'Z' ? 0 : (zone!.startsWith('-') ? -1 : 1) * (Number(zone!.slice(1, 3)) * 3600 + Number(zone!.slice(4, 6)) * 60);
  return {
    id: state.id,
    seconds: wall - offset,
    nanos: Number((fraction ?? '').padEnd(9, '0')),
    day: `${y}-${mo}-${d}`,
    week: isoWeek(Number(y), Number(mo), Number(d)),
    month: `${y}-${mo}`,
  };
}

/** ISO year and week of a calendar date, as Go's ISOWeek: the week belongs to the year of its Thursday. */
function isoWeek(year: number, month: number, day: number): string {
  const DAY = 86_400_000;
  const date = Date.UTC(year, month - 1, day);
  const weekday = (new Date(date).getUTCDay() + 6) % 7; // Monday 0 to Sunday 6
  const thursday = new Date(date + (3 - weekday) * DAY);
  const isoYear = thursday.getUTCFullYear();
  const week = 1 + Math.floor((thursday.getTime() - Date.UTC(isoYear, 0, 1)) / (7 * DAY));
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

/**
 * Die Kennungen, die restics forget mit --group-by= und diesen Zahlen behält: je Tag, ISO-Woche, Monat in der Zeit
 * des Stands der neueste, die Arten nacheinander, zusätzlich der älteste, wenn eine Art nicht voll wird.
 *
 * As restic's ApplyPolicy (0.20.0): newest first; a state stays when, for a kind with a count left, its bucket differs
 * from the last one kept for that kind, or when it is the oldest state. Without any number restic keeps every state.
 * Order of equal instants: restic leaves it to the order in which it loads the states; here the smaller id comes first.
 */
export function keepPreview(states: readonly { id: string; time: string }[], keep: Retention): Set<string> {
  if (keep.daily <= 0 && keep.weekly <= 0 && keep.monthly <= 0) return new Set(states.map((state) => state.id));
  const sorted = states.map(stampOf).sort((a, b) =>
    b.seconds - a.seconds || b.nanos - a.nanos || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const kinds = [
    { count: keep.daily, bucket: (s: Stamp) => s.day, last: '' },
    { count: keep.weekly, bucket: (s: Stamp) => s.week, last: '' },
    { count: keep.monthly, bucket: (s: Stamp) => s.month, last: '' },
  ];
  const kept = new Set<string>();
  sorted.forEach((state, nr) => {
    const oldest = nr === sorted.length - 1;
    for (const kind of kinds) {
      if (kind.count <= 0) continue;
      const bucket = kind.bucket(state);
      if (bucket !== kind.last || oldest) {
        kept.add(state.id);
        kind.last = bucket;
        kind.count--;
      }
    }
  });
  return kept;
}

/** Three whole numbers from 0 to 999, not all 0, as the routes take them; null otherwise. */
export function retentionOf(value: unknown): Retention | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const parts = [v.daily, v.weekly, v.monthly];
  const valid = parts.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 999);
  if (!valid || parts.every((n) => n === 0)) return null;
  const [daily, weekly, monthly] = parts as [number, number, number];
  return { daily, weekly, monthly };
}
