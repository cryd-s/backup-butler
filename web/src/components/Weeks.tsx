import type { OverviewDay, RunResult } from '@api';
import { useId } from 'react';
import type { JSX } from 'react';
import { Link } from 'react-router';
import { t } from '../strings.ts';
import { StateIcon } from './StateIcon.tsx';
import type { StateKind } from './StateIcon.tsx';

const DAY_MS = 86_400_000;

/** One day of the calendar: its date from the parts of `day`, never through a time zone. */
export interface WeekDay {
  day: string;
  /** 0 Monday … 6 Sunday. */
  weekday: number;
  /** „8.12." */
  date: string;
  result: RunResult | null;
  today: boolean;
}

/** The calendar (L2): four rows Monday to Sunday; a day after today is null (an empty cell). `shown`: the days in it. */
export interface Weeks {
  rows: (WeekDay | null)[][];
  shown: WeekDay[];
}

/** The milliseconds of a `YYYY-MM-DD` at midnight UTC. */
function msOf(day: string): number {
  const [year, month, date] = day.split('-').map(Number);
  return Date.UTC(year!, month! - 1, date!);
}

/** `YYYY-MM-DD` of the UTC milliseconds. */
function dayOf(ms: number): string {
  const at = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
}

/** „8.12." from `YYYY-MM-DD`. */
export function shortDate(day: string): string {
  const [, month, date] = day.split('-').map(Number);
  return `${date}.${month}.`;
}

/**
 * The calendar of the last four weeks (T4.7, L2): from the Monday three weeks before the week of today (the last of
 * `days`) to Sunday of this week. Days after today stay empty; days the server did not send count as without a run.
 */
export function weeksOf(days: readonly OverviewDay[]): Weeks {
  const last = days.at(-1);
  if (last === undefined) return { rows: [], shown: [] };
  const today = msOf(last.day);
  const weekday = (new Date(today).getUTCDay() + 6) % 7;
  const start = today - (weekday + 21) * DAY_MS;
  const results = new Map(days.map((entry) => [entry.day, entry.result]));
  const shown: WeekDay[] = [];
  const rows = [0, 1, 2, 3].map((row) =>
    [0, 1, 2, 3, 4, 5, 6].map((column): WeekDay | null => {
      const ms = start + (row * 7 + column) * DAY_MS;
      if (ms > today) return null;
      const day = dayOf(ms);
      const entry: WeekDay = { day, weekday: column, date: shortDate(day), result: results.get(day) ?? null, today: ms === today };
      shown.push(entry);
      return entry;
    }),
  );
  return { rows, shown };
}

/** The word of a day's result, as the log says it. */
const wordOf = (result: RunResult | null): string => (result === null ? t.weeks.none : t.log.result[result]);

/** The shape of a day's result: off for a run stopped or interrupted. */
const SHAPE: Record<RunResult, StateKind> = { ok: 'ok', warning: 'warning', error: 'error', cancelled: 'off', interrupted: 'off' };

/** The order of the parts of the caption. */
const ORDER = ['ok', 'warning', 'error', 'interrupted', 'cancelled', 'none'] as const;

/** The caption of the calendar: how many days it shows, and how many of each result. */
export function summaryOf(shown: readonly WeekDay[]): string {
  const parts = ORDER.flatMap((part) => {
    const count = shown.filter((day) => (day.result ?? 'none') === part).length;
    return count === 0 ? [] : [t.weeks.count[part](count)];
  });
  return t.weeks.summary(shown.length, parts);
}

/** The field of a day: its colour and shape; its name hidden. */
function Field(props: { day: WeekDay }): JSX.Element {
  const { day } = props;
  const name = t.weeks.field(t.weeks.weekdayShort[day.weekday]!, day.date, wordOf(day.result), day.today);
  const result = day.result ?? 'none';
  return (
    <span className={day.today ? `ov-day ov-day-${result} ov-day-today` : `ov-day ov-day-${result}`}>
      {day.result !== null && <StateIcon kind={SHAPE[day.result]} />}
      <span className="ov-visually-hidden">{name}</span>
    </span>
  );
}

/** The problems the calendar names under it (L1): a day whose result is an error, a warning or an interruption. */
const isProblem = (day: WeekDay): boolean => day.result === 'error' || day.result === 'warning' || day.result === 'interrupted';

/**
 * „Die letzten 4 Wochen" (T4.7): a table of four weeks Monday to Sunday, a field per day in the colour and shape of its
 * worst run (L1), a legend in words, and under it the newest problems with a link to the log, or that all went well.
 */
export function Weeks(props: { days: readonly OverviewDay[] }) {
  const titleId = useId();
  const { rows, shown } = weeksOf(props.days);
  const problems = shown.filter(isProblem).reverse().slice(0, 3);
  const anyRun = shown.some((day) => day.result !== null);
  const legend: [string, string, StateKind | null][] = [
    ['ok', t.weeks.legend.ok, 'ok'],
    ['warning', t.weeks.legend.warning, 'warning'],
    ['error', t.weeks.legend.error, 'error'],
    ['cancelled', t.weeks.legend.off, 'off'],
    ['none', t.weeks.legend.none, null],
  ];
  return (
    <section className="ov-panel ov-weeks card" aria-labelledby={titleId}>
      <h2 className="ov-panel-title" id={titleId}>
        {t.weeks.title}
      </h2>
      {rows.length > 0 && (
        <table className="ov-weeks-table">
          <caption className="ov-visually-hidden">{summaryOf(shown)}</caption>
          <thead>
            <tr>
              <td />
              {t.weeks.weekdayHead.map((head, index) => (
                <th key={head} scope="col">
                  <span aria-hidden="true">{head}</span>
                  <span className="ov-visually-hidden">{t.scheduleFields.weekdays[index]}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              // The Monday of every row is today or before it, so it is never empty.
              const monday = row[0]!.date;
              return (
                <tr key={monday}>
                  <th scope="row">
                    <span aria-hidden="true">{monday}</span>
                    <span className="ov-visually-hidden">{t.weeks.weekOf(monday)}</span>
                  </th>
                  {row.map((day, column) => (
                    <td key={column}>{day !== null && <Field day={day} />}</td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <ul className="ov-legend">
        {legend.map(([result, word, shape]) => (
          <li key={result} className="ov-legend-item">
            <span className={`ov-day ov-day-${result} ov-legend-field`}>{shape !== null && <StateIcon kind={shape} />}</span>
            {word}
          </li>
        ))}
      </ul>
      <div className="ov-weeks-foot">
        {problems.length > 0 ? (
          <>
            <ul className="ov-weeks-problems">
              {problems.map((day) => (
                <li key={day.day} className="ov-weeks-problem">
                  <StateIcon kind={SHAPE[day.result!]} />
                  {t.weeks.problem(t.weeks.weekdayShort[day.weekday]!, day.date, wordOf(day.result))}
                </li>
              ))}
            </ul>
            <Link className="ov-weeks-log" to="/protokoll">
              {t.weeks.toLog}
            </Link>
          </>
        ) : (
          <p className="ov-weeks-say">{anyRun ? t.weeks.allGood : t.weeks.noRuns}</p>
        )}
      </div>
    </section>
  );
}
