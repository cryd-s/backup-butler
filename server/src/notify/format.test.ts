import { describe, expect, it } from 'vitest';
import { calendarDays, dayWord, dueDay, formatBytes, formatTimeOfDay, longDate, sinceDay } from './format.ts';

// Local times through the local Date constructor: the calendar day of the server counts, not 24 hours.
describe('the words of time in the messages', () => {
  it('dayWord says heute, gestern and am 3.12. by local calendar days', () => {
    const now = new Date(2026, 11, 10, 0, 30);
    expect(dayWord(new Date(2026, 11, 10, 0, 5), now)).toBe('heute');
    expect(dayWord(new Date(2026, 11, 10, 23, 59), now)).toBe('heute');
    expect(dayWord(new Date(2026, 11, 9, 23, 55), now)).toBe('gestern');
    expect(dayWord(new Date(2026, 11, 9, 0, 1), now)).toBe('gestern');
    expect(dayWord(new Date(2026, 11, 8, 23, 59), now)).toBe('am 8.12.');
    expect(dayWord(new Date(2026, 11, 3, 3, 12).toISOString(), now.toISOString())).toBe('am 3.12.');
    expect(dayWord(new Date(2025, 11, 31, 12, 0), new Date(2026, 0, 2, 1, 0))).toBe('am 31.12.');
  });

  it('calendarDays counts local midnights', () => {
    const now = new Date(2026, 11, 10, 0, 1);
    expect(calendarDays(new Date(2026, 11, 10, 0, 0), now)).toBe(0);
    expect(calendarDays(new Date(2026, 11, 9, 23, 59), now)).toBe(1);
    expect(calendarDays(new Date(2026, 11, 9, 0, 0), now)).toBe(1);
    expect(calendarDays(new Date(2026, 11, 8, 23, 59), now)).toBe(2);
    // Across the change of the clock in spring and autumn: whole days all the same.
    expect(calendarDays(new Date(2026, 2, 28, 12, 0), new Date(2026, 2, 30, 12, 0))).toBe(2);
    expect(calendarDays(new Date(2026, 9, 24, 23, 30), new Date(2026, 9, 26, 0, 30))).toBe(2);
    expect(calendarDays(new Date(2025, 11, 31, 12, 0).toISOString(), new Date(2026, 0, 1, 0, 0).toISOString())).toBe(1);
  });

  it('longDate says 14. Dezember', () => {
    expect(longDate(new Date(2026, 11, 14, 8, 0))).toBe('14. Dezember');
    expect(longDate(new Date(2027, 0, 4, 8, 0))).toBe('4. Januar');
    expect(longDate(new Date(2027, 2, 1, 8, 0).toISOString())).toBe('1. März');
  });

  it('says sizes, the time of day and the days as the page does', () => {
    expect(formatBytes(380_000_000_000)).toBe('380\u00a0GB');
    expect(formatBytes(1_200_000_000)).toBe('1,2\u00a0GB');
    expect(formatBytes(4_000_000_000_000)).toBe('4\u00a0TB');
    expect(formatTimeOfDay(new Date(2026, 11, 10, 3, 12, 59))).toBe('03:12');
    expect([sinceDay(0), sinceDay(1), sinceDay(2)]).toEqual(['seit heute', 'seit gestern', 'seit 2 Tagen']);
    expect([dueDay(0), dueDay(1), dueDay(2)]).toEqual(['heute', 'gestern', 'vor 2 Tagen']);
  });
});
