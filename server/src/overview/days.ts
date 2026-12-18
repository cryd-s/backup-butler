import type { OverviewDay, RunResult } from '../api-types.ts';

// Neues Aussehen (Etappe 11, T7.3): the days of the overview's calendar, in the server's time zone (TZ of the container).
// Days are counted as calendar days (setDate), never as 24 hours, so that the switch to summer or winter time moves
// no day.

/** How many days the overview's calendar shows (T7.1). */
export const DAYS_SHOWN = 28;

/** 'YYYY-MM-DD' of `date` in the server's time zone. */
export function localDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${String(date.getFullYear()).padStart(4, '0')}-${month}-${day}`;
}

/** The local midnight `back` calendar days before the day of `now`. */
export function midnightBefore(now: Date, back: number): Date {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  midnight.setDate(midnight.getDate() - back);
  return midnight;
}

/** The last `n` calendar days up to today, oldest first. */
export function lastDays(now: Date, n: number): string[] {
  const days: string[] = [];
  for (let back = n - 1; back >= 0; back--) days.push(localDay(midnightBefore(now, back)));
  return days;
}

/** L1: error > warning > ok > interrupted > cancelled; a good backup covers an interrupted or cancelled one. */
const WEIGHT: Record<RunResult, number> = { error: 5, warning: 4, ok: 3, interrupted: 2, cancelled: 1 };

/** The worst result by L1; null without any. */
export function worstOfDay(results: readonly RunResult[]): RunResult | null {
  let worst: RunResult | null = null;
  for (const result of results) if (worst === null || WEIGHT[result] > WEIGHT[worst]) worst = result;
  return worst;
}

/**
 * Exactly DAYS_SHOWN days, the last one today: each with the worst result of the finished backup runs that started (or,
 * never started, were queued) on it; null for a day without one. Rows before the first of these days fall away.
 */
export function dayResults(rows: readonly { result: RunResult; at: string }[], now: Date): OverviewDay[] {
  const byDay = new Map<string, RunResult[]>();
  for (const row of rows) {
    const day = localDay(new Date(row.at));
    const list = byDay.get(day);
    if (list === undefined) byDay.set(day, [row.result]);
    else list.push(row.result);
  }
  return lastDays(now, DAYS_SHOWN).map((day) => ({ day, result: worstOfDay(byDay.get(day) ?? []) }));
}
