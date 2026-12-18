import type { Overview, OverviewAmount } from '@api';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { formatBytes } from '../format.ts';
import { statusNews } from '../test/overview-fixture.ts';
import { Amount, amountAlt, amountPaths } from './Amount.tsx';

const GB = 1_000_000_000;
const status: Overview['status'] = {
  ...statusNews, health: 'ok', lastBackupAt: '2026-12-13T03:12:00', nextBackupAt: null, protectedBytes: 400 * GB, targetCount: 2,
};
const history: OverviewAmount[] = [
  { day: '2026-11-14', bytes: 1_100 * GB },
  { day: '2026-11-20', bytes: 1_150 * GB },
  { day: '2026-12-13', bytes: 1_240 * GB },
];

const show = (props: Partial<{ status: Overview['status']; history: OverviewAmount[]; today: string | null }> = {}) =>
  render(<Amount status={status} history={history} today="2026-12-13" {...props} />);

describe('Amount', () => {
  it('fewer than two values: the sentence, no svg', () => {
    for (const few of [[], [history[0]!]]) {
      const view = show({ history: few });
      expect(screen.getByText(/^Hier entsteht die Kurve der gesicherten Menge\./)).toBeInTheDocument();
      expect(view.container.querySelector('svg')).toBeNull();
      expect(view.container.querySelector('figure')).toBeNull();
      view.unmount();
    }
  });

  it('the alternative sentence says more, less and the same (|Δ| < 1 % of the last value)', () => {
    show();
    expect(screen.getByRole('img')).toHaveAccessibleName(
      `Gesicherte Menge: ${formatBytes(1_240 * GB)} am 13.12., ${formatBytes(140 * GB)} mehr als am 14.11.`,
    );
    expect(amountAlt([{ day: '2026-11-14', bytes: 1_240 * GB }, { day: '2026-12-13', bytes: 1_100 * GB }])).toBe(
      `Gesicherte Menge: ${formatBytes(1_100 * GB)} am 13.12., ${formatBytes(140 * GB)} weniger als am 14.11.`,
    );
    // 9 GB of 1 TB are less than 1 %: the same.
    expect(amountAlt([{ day: '2026-11-14', bytes: 1_000 * GB }, { day: '2026-12-13', bytes: 1_009 * GB }])).toBe(
      `Gesicherte Menge: ${formatBytes(1_009 * GB)} am 13.12., so viel wie am 14.11.`,
    );
  });

  it('a staircase: horizontal to the next day with a value, then vertical; on to 600 only when the last value is today', () => {
    // 14.11. is 29 days before 13.12. (x 0), 20.11. 23 days (x 600·6/29), 13.12. today (x 600).
    const paths = amountPaths(history, '2026-12-13')!;
    // y: 1100 GB at 180, 1240 GB at 20, 1150 GB between (180 − 50/140 · 160).
    expect(paths.line).toBe('M0 180 H124.1 V122.9 H600 V20 H600');
    // The last value is not today's: the line ends at it.
    const before = amountPaths(history.slice(0, 2), '2026-12-13')!;
    expect(before.line).toBe('M0 180 H124.1 V20');
    // All equal: on the middle.
    expect(amountPaths([{ day: '2026-12-12', bytes: GB }, { day: '2026-12-13', bytes: GB }], '2026-12-13')!.line).toBe(
      'M579.3 100 H600 V100 H600',
    );
    expect(amountPaths(history.slice(0, 1), '2026-12-13')).toBeNull();
  });

  it('the area under it has the same points, closed at y 200, and no gradient (L14)', () => {
    const view = show();
    const paths = amountPaths(history, '2026-12-13')!;
    expect(paths.area).toBe(`${paths.line} V200 H0 Z`);
    const area = view.container.querySelector('.ov-amount-area')!;
    expect(area).toHaveAttribute('d', paths.area);
    expect(view.container.querySelector('.ov-amount-line')).toHaveAttribute('d', paths.line);
    expect(view.container.querySelector('linearGradient, radialGradient')).toBeNull();
    const svg = view.container.querySelector('svg')!;
    expect(svg).toHaveAttribute('viewBox', '0 0 600 200');
    expect(svg).toHaveAttribute('preserveAspectRatio', 'none');
  });

  it('the ends: a ring at the first value, a dot at the last, and end(date, value) under both', () => {
    const view = show();
    const first = view.container.querySelector<HTMLElement>('.ov-amount-first')!;
    const last = view.container.querySelector<HTMLElement>('.ov-amount-last')!;
    expect(first).toHaveAttribute('aria-hidden', 'true');
    expect(last).toHaveAttribute('aria-hidden', 'true');
    expect(first.style.left).toBe('0%');
    expect(first.style.top).toBe('90%');
    expect(last.style.left).toBe('100%');
    expect(last.style.top).toBe('10%');
    expect([...view.container.querySelectorAll('.ov-amount-ends > span')].map((end) => end.textContent)).toEqual([
      `14.11.: ${formatBytes(1_100 * GB)}`,
      `13.12.: ${formatBytes(1_240 * GB)}`,
    ]);
    // The scale beside it: the largest value above, the smallest below, each at the height of its line.
    const labels = [...view.container.querySelectorAll<HTMLElement>('.ov-amount-scale > span')];
    expect(labels.map((label) => label.textContent)).toEqual([formatBytes(1_240 * GB), formatBytes(1_100 * GB)]);
    expect(labels.map((label) => label.style.top)).toEqual(['10%', '90%']);
  });

  // M2 of review B1: all values equal, the line lies in the middle, and so does the one label that names it.
  it('all values equal: one label, at the middle, where the line is', () => {
    const view = show({ history: [{ day: '2026-12-12', bytes: 400 * GB }, { day: '2026-12-13', bytes: 400 * GB }] });
    const labels = [...view.container.querySelectorAll<HTMLElement>('.ov-amount-scale > span')];
    expect(labels.map((label) => label.textContent)).toEqual([formatBytes(400 * GB)]);
    expect(labels[0]!.style.top).toBe('50%');
    expect(view.container.querySelector<HTMLElement>('.ov-amount-last')!.style.top).toBe('50%');
  });

  it('the head shows Gesichert with protectedOn(formatBytes(protectedBytes), targetCount)', () => {
    show();
    expect(screen.getByRole('heading', { level: 2, name: 'Gesicherte Menge' })).toBeInTheDocument();
    expect(screen.getByText('Gesichert')).toHaveClass('ov-visually-hidden');
    expect(screen.getByText('Gesichert').closest('dl')).toHaveTextContent('400 GB auf 2 Zielen');
    expect(screen.getByText('400 GB')).toHaveClass('ov-amount-number');
  });

  // Lost in stage 11 (review B1, „Verlorene Prüfungen"): the head said it for ok, warning and error; the panel says it
  // in every state but idle.
  it.each(['ok', 'warning', 'error', 'waiting'] as const)('says „… auf N Zielen" when the state is %s', (health) => {
    const view = show({ status: { ...status, health } });
    expect(screen.getByText('Gesichert').closest('dl')).toHaveTextContent(/^Gesichert400 GB auf 2 Zielen$/);
    view.unmount();
  });

  it('names a single target in the singular, and only the amount without a target', () => {
    const one = show({ status: { ...status, protectedBytes: 48 * GB, targetCount: 1 } });
    expect(one.container.querySelector('dd')).toHaveTextContent(/^48 GB auf 1 Ziel$/);
    one.unmount();
    const none = show({ status: { ...status, health: 'warning', protectedBytes: 524_000_000, targetCount: 0 } });
    expect(none.container.querySelector('dd')).toHaveTextContent(/^524 MB$/);
    none.unmount();
  });

  it('says nothing protected before the first backup (idle), as the head did', () => {
    show({ status: { ...status, health: 'idle', protectedBytes: 0, targetCount: 0 }, history: [] });
    expect(screen.queryByText('Gesichert')).not.toBeInTheDocument();
  });
});
