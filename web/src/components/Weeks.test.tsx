import type { OverviewDay, RunResult } from '@api';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { daysUntil } from '../test/overview-fixture.ts';
import { Weeks, weeksOf } from './Weeks.tsx';

/** 28 days up to `last`, with the results given by day (`YYYY-MM-DD`). */
function daysWith(last: string, results: Record<string, RunResult> = {}): OverviewDay[] {
  return daysUntil(last).map((entry) => ({ day: entry.day, result: results[entry.day] ?? null }));
}

const show = (days: OverviewDay[]) =>
  render(
    <MemoryRouter>
      <Weeks days={days} />
    </MemoryRouter>,
  );

/** The fields of the calendar (not of the legend). */
const fieldsOf = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('table .ov-day')];

describe('Weeks', () => {
  const zone = process.env['TZ'];
  afterEach(() => {
    if (zone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = zone;
  });

  it('always four rows Monday to Sunday', () => {
    for (const last of ['2026-12-13', '2026-12-14', '2026-12-16']) {
      const view = show(daysWith(last));
      const table = screen.getByRole('table');
      const rows = within(table).getAllByRole('row');
      // The head and four weeks.
      expect(rows).toHaveLength(5);
      const heads = within(rows[0]!).getAllByRole('columnheader');
      expect(heads.map((head) => head.querySelector('[aria-hidden="true"]')!.textContent)).toEqual(['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So']);
      expect(heads[0]).toHaveAccessibleName('Montag');
      expect(heads[6]).toHaveAccessibleName('Sonntag');
      for (const row of rows.slice(1)) expect(row.querySelectorAll('td')).toHaveLength(7);
      view.unmount();
    }
  });

  it('on a Monday 22 fields, on a Sunday 28, on a Wednesday 24', () => {
    expect(weeksOf(daysWith('2026-12-14')).shown).toHaveLength(22);
    expect(weeksOf(daysWith('2026-12-13')).shown).toHaveLength(28);
    expect(weeksOf(daysWith('2026-12-16')).shown).toHaveLength(24);
    const view = show(daysWith('2026-12-16'));
    expect(fieldsOf(view.container)).toHaveLength(24);
    // The weeks begin on the Monday three weeks before: 23.11., 30.11., 7.12., 14.12.
    const marks = within(screen.getByRole('table')).getAllByRole('rowheader');
    expect(marks.map((mark) => mark.querySelector('[aria-hidden="true"]')!.textContent)).toEqual(['23.11.', '30.11.', '7.12.', '14.12.']);
    expect(marks[3]).toHaveAccessibleName('Woche ab 14.12.');
  });

  it('a day without a run is dashed and named kein Backup; a day after today has no field and no name', () => {
    const view = show(daysWith('2026-12-16'));
    const tuesday = screen.getByText('Di., 15.12.: kein Backup').parentElement!;
    expect(tuesday).toHaveClass('ov-day', 'ov-day-none');
    expect(tuesday.querySelector('svg')).toBeNull();
    // Thursday to Sunday of this week: empty cells.
    const thisWeek = within(screen.getByRole('table')).getAllByRole('row')[4]!;
    const cells = [...thisWeek.querySelectorAll('td')];
    for (const cell of cells.slice(3)) {
      expect(cell).toBeEmptyDOMElement();
    }
    expect(view.container.textContent).not.toMatch(/17\.12\./);
  });

  it('names like „Di., 8.12.: Warnung“ and „So., 13.12., heute: In Ordnung“; today has its frame', () => {
    show(daysWith('2026-12-13', { '2026-12-08': 'warning', '2026-12-13': 'ok', '2026-12-09': 'error', '2026-12-10': 'cancelled', '2026-12-11': 'interrupted' }));
    // The same words stand under the calendar as a problem line; here the field.
    const field = (name: string) => within(screen.getByRole('table')).getByText(name).parentElement!;
    const warning = field('Di., 8.12.: Warnung');
    expect(warning).toHaveClass('ov-day-warning');
    expect(warning.querySelector('svg')).toHaveAttribute('data-kind', 'warning');
    const today = field('So., 13.12., heute: In Ordnung');
    expect(today).toHaveClass('ov-day-ok', 'ov-day-today');
    expect(today.querySelector('svg')).toHaveAttribute('data-kind', 'ok');
    expect(field('Mi., 9.12.: Fehler').querySelector('svg')).toHaveAttribute('data-kind', 'error');
    expect(field('Do., 10.12.: Abgebrochen').querySelector('svg')).toHaveAttribute('data-kind', 'off');
    expect(field('Fr., 11.12.: Unterbrochen').querySelector('svg')).toHaveAttribute('data-kind', 'off');
    // Only today has the frame.
    expect(document.querySelectorAll('.ov-day-today')).toHaveLength(1);
  });

  it('the caption counts only the shown days: summary(n, parts) in the order ok, warning, error, interrupted, cancelled, none', () => {
    // A Monday: 22 days shown; the six days before them are not counted, whatever their result.
    const results: Record<string, RunResult> = { '2026-11-17': 'error', '2026-11-22': 'error', '2026-11-23': 'cancelled', '2026-11-24': 'interrupted', '2026-11-25': 'warning' };
    for (let day = 1; day <= 14; day++) results[`2026-12-${String(day).padStart(2, '0')}`] = 'ok';
    show(daysWith('2026-12-14', results));
    expect(screen.getByRole('table')).toHaveAccessibleName('22 Tage: 14 in Ordnung, 1 mit Warnung, 1 unterbrochen, 1 abgebrochen, 5 ohne Backup.');
  });

  it('at most three problem lines, the newest shown days whose result is error, warning or interrupted, then the link to /protokoll', () => {
    show(daysWith('2026-12-13', {
      '2026-11-17': 'error', '2026-11-24': 'warning', '2026-12-01': 'interrupted', '2026-12-03': 'cancelled', '2026-12-08': 'warning', '2026-12-12': 'error', '2026-12-13': 'ok',
    }));
    const lines = screen.getAllByRole('listitem').filter((item) => item.classList.contains('ov-weeks-problem'));
    expect(lines.map((line) => line.textContent)).toEqual(['Sa., 12.12.: Fehler', 'Di., 8.12.: Warnung', 'Di., 1.12.: Unterbrochen']);
    expect(lines[0]!.querySelector('svg')).toHaveAttribute('data-kind', 'error');
    expect(screen.getByRole('link', { name: 'Diese Läufe ansehen' })).toHaveAttribute('href', '/protokoll');
    expect(screen.queryByText(/lief jedes Backup/)).not.toBeInTheDocument();
  });

  it('allGood with runs and no problem; noRuns without any run among the shown days', () => {
    const good = show(daysWith('2026-12-13', { '2026-12-03': 'cancelled', '2026-12-12': 'ok' }));
    expect(screen.getByText('In den letzten 4 Wochen lief jedes Backup ohne Warnung und ohne Fehler.')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    good.unmount();
    // A run before the shown days does not count.
    show(daysWith('2026-12-14', { '2026-11-17': 'ok' }));
    expect(screen.getByText('In den letzten 4 Wochen lief noch kein Backup.')).toBeInTheDocument();
  });

  it('the legend names the five fields in words', () => {
    show(daysWith('2026-12-13'));
    const legend = screen.getAllByRole('listitem').filter((item) => item.classList.contains('ov-legend-item'));
    expect(legend.map((item) => item.textContent)).toEqual(['In Ordnung', 'Warnung', 'Fehler', 'Abgebrochen oder unterbrochen', 'kein Backup']);
  });

  it('the weekday and the date come from the parts of day, whatever process.env.TZ', () => {
    for (const tz of ['Pacific/Kiritimati', 'America/Los_Angeles', 'UTC']) {
      process.env['TZ'] = tz;
      const view = show(daysWith('2026-12-16', { '2026-12-16': 'ok' }));
      expect(screen.getByText('Mi., 16.12., heute: In Ordnung')).toBeInTheDocument();
      expect(fieldsOf(view.container)).toHaveLength(24);
      view.unmount();
    }
  });
});
