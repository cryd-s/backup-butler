import type { Overview, OverviewAmount } from '@api';
import { useId } from 'react';
import { formatBytes } from '../format.ts';
import { t } from '../strings.ts';
import { shortDate } from './Weeks.tsx';

const DAY_MS = 86_400_000;
/** The SVG of the curve: 600 wide for 30 days, 200 high. */
const WIDTH = 600;
const HEIGHT = 200;

/** The milliseconds of a `YYYY-MM-DD` at midnight UTC. */
function msOf(day: string): number {
  const [year, month, date] = day.split('-').map(Number);
  return Date.UTC(year!, month! - 1, date!);
}

/** A number of the path, at most one decimal. */
const num = (value: number): string => String(Math.round(value * 10) / 10);

/** The curve of the protected amount (T4.8): its points, the staircase and the area under it. */
export interface AmountPaths {
  points: { x: number; y: number }[];
  line: string;
  area: string;
  min: number;
  max: number;
}

/**
 * The staircase of the protected amount over the last 30 days (T4.8): x by the day (today 600, 29 days before 0), y
 * between the smallest and the largest value with 10 % room above and below (all equal: 100). From each value across to
 * the next day with a value, then up or down; after the last value on to 600 only when it is today's. null with fewer
 * than two values.
 */
export function amountPaths(history: readonly OverviewAmount[], today: string): AmountPaths | null {
  if (history.length < 2) return null;
  const end = msOf(today);
  const values = history.map((entry) => entry.bytes);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const points = history.map((entry) => ({
    x: (WIDTH * (29 - Math.round((end - msOf(entry.day)) / DAY_MS))) / 29,
    y: max === min ? HEIGHT / 2 : HEIGHT * 0.9 - ((entry.bytes - min) / (max - min)) * HEIGHT * 0.8,
  }));
  const first = points[0]!;
  let line = `M${num(first.x)} ${num(first.y)}`;
  for (const point of points.slice(1)) line += ` H${num(point.x)} V${num(point.y)}`;
  if (history.at(-1)!.day === today) line += ` H${WIDTH}`;
  const area = `${line} V${HEIGHT} H${num(first.x)} Z`;
  return { points, line, area, min, max };
}

/** The sentence that says the curve (its alternative): the last value, and how much more or less than the first. */
export function amountAlt(history: readonly OverviewAmount[]): string {
  const first = history[0]!;
  const last = history.at(-1)!;
  const change = last.bytes - first.bytes;
  const direction = Math.abs(change) < last.bytes * 0.01 ? 'same' : change > 0 ? 'more' : 'less';
  // The sentence ends with its own full stop: the date of the first day leaves its last one out (no „14.11..").
  return t.amount.alt(formatBytes(last.bytes), shortDate(last.day), formatBytes(Math.abs(change)), shortDate(first.day).slice(0, -1), direction);
}

/**
 * „Gesicherte Menge" (T4.8): the protected amount as the head said it before stage 11, and under it the staircase of the
 * last 30 days, with a ring at the first value, a dot at the last, and both written under it. With fewer than two values
 * the sentence that the curve comes.
 */
export function Amount(props: { status: Overview['status']; history: readonly OverviewAmount[]; today: string | null }) {
  const { status, history } = props;
  const titleId = useId();
  const today = props.today ?? history.at(-1)?.day ?? null;
  const paths = today === null ? null : amountPaths(history, today);
  const size = formatBytes(status.protectedBytes);
  const fact = t.overview.protectedOn(size, status.targetCount);
  const first = history[0];
  const last = history.at(-1);
  return (
    <section className="ov-panel ov-amount card" aria-labelledby={titleId}>
      <div className="ov-amount-head">
        <h2 className="ov-panel-title" id={titleId}>
          {t.amount.title}
        </h2>
        {status.health !== 'idle' && (
          <dl className="ov-amount-fact">
            <dt className="ov-visually-hidden">{t.overview.protected}</dt>
            <dd>
              <span className="ov-amount-number">{size}</span>
              {fact.slice(size.length)}
            </dd>
          </dl>
        )}
      </div>
      {paths === null || first === undefined || last === undefined ? (
        <p className="ov-amount-empty">{t.amount.empty}</p>
      ) : (
        <figure className="ov-amount-figure">
          <div className="ov-amount-chart">
            {/* Each label at the height of the line it names: 10 % and 90 %, or 50 % when all values are equal (M2). */}
            <span className="ov-amount-scale" aria-hidden="true">
              <span style={{ top: paths.max === paths.min ? '50%' : '10%' }}>{formatBytes(paths.max)}</span>
              {paths.max !== paths.min && <span style={{ top: '90%' }}>{formatBytes(paths.min)}</span>}
            </span>
            <div className="ov-amount-plot">
              <svg className="ov-amount-svg" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={amountAlt(history)}>
                <path className="ov-amount-guide" d={`M0 ${num(Math.min(...paths.points.map((point) => point.y)))} H${WIDTH}`} />
                <path className="ov-amount-guide" d={`M0 ${num(Math.max(...paths.points.map((point) => point.y)))} H${WIDTH}`} />
                <path className="ov-amount-area" d={paths.area} />
                <path className="ov-amount-line" d={paths.line} />
              </svg>
              <span
                className="ov-amount-end ov-amount-first"
                aria-hidden="true"
                style={{ left: `${num((paths.points[0]!.x / WIDTH) * 100)}%`, top: `${num((paths.points[0]!.y / HEIGHT) * 100)}%` }}
              />
              <span
                className="ov-amount-end ov-amount-last"
                aria-hidden="true"
                style={{ left: `${num((paths.points.at(-1)!.x / WIDTH) * 100)}%`, top: `${num((paths.points.at(-1)!.y / HEIGHT) * 100)}%` }}
              />
            </div>
          </div>
          <figcaption className="ov-amount-ends">
            <span>{t.amount.end(shortDate(first.day), formatBytes(first.bytes))}</span>
            <span>{t.amount.end(shortDate(last.day), formatBytes(last.bytes))}</span>
          </figcaption>
        </figure>
      )}
    </section>
  );
}
