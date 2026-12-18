// Numbers, sizes and times of the messages (Design 8): the same words as the page (web/src/format.ts, web/src/strings.ts),
// in the local time of the server. Loads nothing from node: and nothing but types, so the page's tests can load it and
// compare (web/src/notifyTexts.test.ts, ZD29).

import type { Lang } from '../api-types.ts';

/** A point in time as the stores keep it (ISO) or as a Date. */
export type When = string | Date;

const UNITS = ['KB', 'MB', 'GB', 'TB'] as const;
const MONTHS = [
  'Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember',
] as const;

const pad = (n: number) => String(n).padStart(2, '0');
const dateOf = (when: When): Date => (typeof when === 'string' ? new Date(when) : when);

/** A size: „1,2 TB", number and unit joined by a protected space (U+00A0); as formatBytes of the page. */
export function formatBytes(bytes: number): string {
  const last = UNITS.length - 1;
  let unit = 0;
  let value = bytes / 1000;
  while (unit < last && value >= 1000) {
    value /= 1000;
    unit += 1;
  }
  let rounded = Math.round(value * 10) / 10;
  if (rounded >= 1000 && unit < last) {
    rounded = 1;
    unit += 1;
  }
  const text = rounded >= 10 || Number.isInteger(rounded) ? String(Math.round(rounded)) : String(rounded).replace('.', ',');
  return `${text}\u00a0${UNITS[unit]}`;
}

/** The time of day without seconds: „03:12"; as formatTimeOfDay of the page (N10). */
export function formatTimeOfDay(when: When): string {
  const date = dateOf(when);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The calendar day in local time as a day count (safe across a change of the clock). */
function dayNumber(date: Date): number {
  return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
}

/** Whole calendar days in local time from `from` to `now`: 0 the same day, 1 the day before, and so on. */
export function calendarDays(from: When, now: When): number {
  return dayNumber(dateOf(now)) - dayNumber(dateOf(from));
}

/** „heute", „gestern", else „am 3.12."; as formatDayWord of the page. */
export function dayWord(when: When, now: When): string {
  const date = dateOf(when);
  const diff = calendarDays(date, now);
  if (diff === 0) return 'heute';
  if (diff === 1) return 'gestern';
  return `am ${date.getDate()}.${date.getMonth() + 1}.`;
}

/** The day after a preposition: „heute", „gestern", else „dem 3.12." („zwischen dem 3.12. um …"); as formatSinceDayWord of the page. */
export function sinceDayWord(when: When, now: When): string {
  const date = dateOf(when);
  const diff = calendarDays(date, now);
  if (diff === 0) return 'heute';
  if (diff === 1) return 'gestern';
  return `dem ${date.getDate()}.${date.getMonth() + 1}.`;
}

/** A day with the name of its month: „14. Dezember" (the weekly overview, Design 8.5). */
export function longDate(when: When): string {
  const date = dateOf(when);
  return `${date.getDate()}. ${MONTHS[date.getMonth()]}`;
}

/** „seit heute", „seit gestern", „seit 3 Tagen"; as sinceDay of the page. */
export const sinceDay = (days: number): string =>
  days === 0 ? 'seit heute' : days === 1 ? 'seit gestern' : `seit ${days} Tagen`;

/** „heute", „gestern", „vor 3 Tagen"; as dueDay of the page. */
export const dueDay = (days: number): string => (days === 0 ? 'heute' : days === 1 ? 'gestern' : `vor ${days} Tagen`);

/** The words and shapes of one language: what a message needs to say a size, a time, a day or a count of days. */
export interface Format {
  formatBytes(bytes: number): string;
  formatTimeOfDay(when: When): string;
  dayWord(when: When, now: When): string;
  sinceDayWord(when: When, now: When): string;
  longDate(when: When): string;
  sinceDay(days: number): string;
  dueDay(days: number): string;
}

export const formatDe: Format = { formatBytes, formatTimeOfDay, dayWord, sinceDayWord, longDate, sinceDay, dueDay };

const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** English: „today", „yesterday", else „on 3 Dec" (strings.en/base.ts `time.onDay`). */
function dayWordEn(when: When, now: When): string {
  const date = dateOf(when);
  const diff = calendarDays(date, now);
  if (diff === 0) return 'today';
  if (diff === 1) return 'yesterday';
  return `on ${date.getDate()} ${MONTHS_EN[date.getMonth()]}`;
}

/** English: the day after a preposition („between 3 Dec at …"): „today", „yesterday", else „3 Dec" (`time.sinceDate`). */
function sinceDayWordEn(when: When, now: When): string {
  const date = dateOf(when);
  const diff = calendarDays(date, now);
  if (diff === 0) return 'today';
  if (diff === 1) return 'yesterday';
  return `${date.getDate()} ${MONTHS_EN[date.getMonth()]}`;
}

/** The English shapes of R11 (the same as the page's strings.en/format.ts): „3 Dec", „14:05", „1.2 GB", „for 3 days". */
export const formatEn: Format = {
  // The decimal point of English; the unit stays joined by the protected space.
  formatBytes: (bytes) => formatBytes(bytes).replace(',', '.'),
  formatTimeOfDay,
  dayWord: dayWordEn,
  sinceDayWord: sinceDayWordEn,
  longDate: (when) => {
    const date = dateOf(when);
    return `${date.getDate()} ${MONTHS_EN[date.getMonth()]}`;
  },
  sinceDay: (days) => (days === 0 ? 'since today' : days === 1 ? 'since yesterday' : `for ${days} days`),
  dueDay: (days) => (days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`),
};

/** The shapes of the language of a message. */
export const formatFor = (lang: Lang): Format => (lang === 'en' ? formatEn : formatDe);
