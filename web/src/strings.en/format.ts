// English: how a number, a date or a list is written (ruling R11): „3 Dec 2026“, „3 Dec“, „14:05“, a decimal point,
// „A, B and C“.
import type { Texts } from '../strings.de.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

export const formatPart: Pick<Texts, 'format'> = {
  format: {
    list: (names) => (names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`),
    decimal: (value) => String(value),
    thousands: (value) => value.toLocaleString('en-US'),
    percent: (whole) => `${whole}%`,
    clock: (hours, minutes) => `${pad(hours)}:${pad(minutes)}`,
    clockSeconds: (hours, minutes, seconds) => `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`,
    dayMonth: (day, month) => `${day} ${MONTHS[month - 1] ?? ''}`,
    date: (day, month, year) => `${day} ${MONTHS[month - 1] ?? ''} ${year}`,
  },
};
