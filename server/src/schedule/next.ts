import type { Schedule } from '../api-types.ts';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Far enough for every schedule: a monthly one needs at most 31 days, a yearly gap changes nothing. */
const DAYS_TO_LOOK = 400;

const isTime = (value: unknown): value is string => typeof value === 'string' && TIME.test(value);
const isInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/** Dieser Kalendertag zur verlangten Uhrzeit; bei einer Lücke die nächste Minute, die es gibt. */
function candidate(year: number, month: number, day: number, hour: number, minute: number): Date {
  let result = new Date(year, month, day, hour, minute);
  if (result.getHours() === hour && result.getMinutes() === minute) return result;
  // The time does not exist: step back while the minute is still on this day and not before the requested time.
  const wanted = hour * 60 + minute;
  for (;;) {
    const previous = new Date(result.getTime() - 60_000);
    const onDay = previous.getFullYear() === year && previous.getMonth() === month && previous.getDate() === day;
    if (!onDay || previous.getHours() * 60 + previous.getMinutes() < wanted) return result;
    result = previous;
  }
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The calendar day as a running number, independent of the zone and of daylight saving. */
export const dayNumber = (year: number, month: number, date: number): number => Math.round(Date.UTC(year, month, date) / 86_400_000);

/** The day number of a valid 'YYYY-MM-DD'. */
function dayNumberOf(day: string): number {
  const [, year, month, date] = DATE.exec(day)!;
  return dayNumber(Number(year), Number(month) - 1, Number(date));
}

/** A real calendar date written 'YYYY-MM-DD'. */
function isDay(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATE.exec(value);
  if (match === null) return false;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(year, month - 1, date));
  // Date.UTC reads years 0..99 as 1900..1999.
  return year >= 100 && check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === date;
}

/** Die erste Fälligkeit echt nach `after`, in der Ortszeit des Prozesses (TZ); null bei 'manual'. */
export function nextDue(schedule: Schedule, after: Date): Date | null {
  if (schedule.kind === 'manual') return null;
  const [hour, minute] = schedule.time.split(':').map(Number) as [number, number];
  for (let offset = 0; offset < DAYS_TO_LOOK; offset++) {
    // Calendar arithmetic through the Date constructor (day overflow rolls into the next month).
    const day = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset);
    const year = day.getFullYear();
    const month = day.getMonth();
    const date = day.getDate();
    if (schedule.kind === 'weekdays' && !schedule.weekdays.includes(day.getDay() === 0 ? 7 : day.getDay())) continue;
    if (schedule.kind === 'everyDays') {
      const since = dayNumber(year, month, date) - dayNumberOf(schedule.from);
      if (since < 0 || since % schedule.days !== 0) continue;
    }
    if (schedule.kind === 'monthly') {
      const lastDay = new Date(year, month + 1, 0).getDate();
      if (date !== Math.min(schedule.day, lastDay)) continue;
    }
    const due = candidate(year, month, date, hour, minute);
    if (due.getTime() > after.getTime()) return due;
  }
  return null;
}

/** Der Zeitplan mit nur seinen eigenen Feldern, Wochentage sortiert und je einmal; null, wenn der Wert keiner ist. */
export function scheduleOf(value: unknown): Schedule | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  switch (v.kind) {
    case 'manual':
      return { kind: 'manual' };
    case 'daily':
      return isTime(v.time) ? { kind: 'daily', time: v.time } : null;
    case 'weekdays': {
      if (!isTime(v.time) || !Array.isArray(v.weekdays)) return null;
      const days = v.weekdays;
      if (days.length === 0 || !days.every((d) => isInt(d, 1, 7))) return null;
      return { kind: 'weekdays', weekdays: [...new Set(days as number[])].sort((a, b) => a - b), time: v.time };
    }
    case 'monthly':
      return isTime(v.time) && isInt(v.day, 1, 31) ? { kind: 'monthly', day: v.day, time: v.time } : null;
    case 'everyDays':
      return isInt(v.days, 2, 30) && isTime(v.time) && isDay(v.from)
        ? { kind: 'everyDays', days: v.days, time: v.time, from: v.from }
        : null;
    default:
      return null;
  }
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** Heute, wenn `time` heute noch echt nach `now` liegt, sonst morgen; als 'YYYY-MM-DD' in Ortszeit. */
export function firstDay(time: string, now: Date): string {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const today = candidate(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute);
  const day = today.getTime() > now.getTime() ? today : new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

type EveryDays = Extract<Schedule, { kind: 'everyDays' }>;

/** Setzt from nur bei echter Änderung (andere Art, Zahl oder Uhrzeit), sonst das gespeicherte from. Die Oberfläche schickt from nicht. */
export function settleSchedule(sent: Schedule | Omit<EveryDays, 'from'>, stored: Schedule | null, now: Date): Schedule {
  if (sent.kind !== 'everyDays') return sent;
  if (stored !== null && stored.kind === 'everyDays' && stored.days === sent.days && stored.time === sent.time) return stored;
  return { kind: 'everyDays', days: sent.days, time: sent.time, from: firstDay(sent.time, now) };
}

/**
 * Für die Routen: prüft einen gesendeten Zeitplan; bei everyDays wird ein gesendetes from übergangen und zur Prüfung
 * firstDay(time, now) eingesetzt; dann settleSchedule. null: kein gültiger Zeitplan.
 */
export function sentScheduleOf(value: unknown, stored: Schedule | null, now: Date): Schedule | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const checked = v.kind === 'everyDays' && isTime(v.time) ? scheduleOf({ ...v, from: firstDay(v.time, now) }) : scheduleOf(value);
  return checked === null ? null : settleSchedule(checked, stored, now);
}
