import type { Schedule } from '@api';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import {
  ScheduleFields, scheduleErrors, scheduleFromValues, scheduleValuesOf, type ScheduleValues,
} from './ScheduleFields.tsx';

const user = userEvent.setup();
const EVERY_2: Schedule = { kind: 'everyDays', days: 2, time: '02:00', from: '2026-11-20' };
/** 23:00 on the 30th: 22:00 has passed, 02:00 is tomorrow's. */
const NOW = new Date(2026, 10, 30, 23, 0);

/** The fields with the state of a parent; `seen` holds the values last given. */
function Harness(props: { stored: Schedule | null; now?: Date; shown?: boolean; seen?: { values: ScheduleValues } }) {
  const [values, setValues] = useState(() => scheduleValuesOf(props.stored));
  if (props.seen !== undefined) props.seen.values = values;
  return (
    <ScheduleFields
      values={values}
      errors={props.shown === false ? {} : scheduleErrors(values)}
      stored={props.stored}
      now={props.now ?? NOW}
      onChange={setValues}
      idPrefix="p"
    />
  );
}

describe('ScheduleFields', () => {
  it('offers „Alle paar Tage" between weekdays and monthly', () => {
    render(<Harness stored={null} />);
    const kinds = within(screen.getByRole('radiogroup', { name: 'Zeitplan' })).getAllByRole('radio');
    expect(kinds.map((kind) => kind.closest('label')?.textContent)).toEqual([
      'Nur von Hand', 'Täglich', 'An bestimmten Wochentagen', 'Alle paar Tage', 'Monatlich',
    ]);
  });

  it('offers only the kinds it is given', () => {
    render(
      <ScheduleFields
        values={scheduleValuesOf(null)} errors={{}} stored={null} now={NOW} onChange={() => {}} idPrefix="p" kinds={['manual', 'daily']}
      />,
    );
    expect(screen.getAllByRole('radio').map((kind) => kind.closest('label')?.textContent)).toEqual(['Nur von Hand', 'Täglich']);
  });

  it('shows „Alle [ 2 ] Tage um [ 02:00 ]." for the rhythm', async () => {
    render(<Harness stored={null} />);
    await user.click(screen.getByRole('radio', { name: 'Alle paar Tage' }));
    expect(screen.getByLabelText('Anzahl der Tage')).toHaveValue(2);
    expect(screen.getByLabelText('Uhrzeit')).toHaveValue('03:00');
    const sentence = screen.getByLabelText('Anzahl der Tage').parentElement!;
    expect(sentence.textContent).toBe('Alle' + 'Tage um' + '.');
    expect(screen.getByLabelText('Anzahl der Tage')).toHaveAttribute('min', '2');
    expect(screen.getByLabelText('Anzahl der Tage')).toHaveAttribute('max', '30');
  });

  describe('says when it runs first, only for a changed rhythm', () => {
    it('says nothing for the stored rhythm', () => {
      render(<Harness stored={EVERY_2} />);
      expect(screen.queryByText(/Das erste Mal/)).not.toBeInTheDocument();
    });

    it('says „morgen 02:00" for another number', async () => {
      render(<Harness stored={EVERY_2} />);
      fireEvent.change(screen.getByLabelText('Anzahl der Tage'), { target: { value: '3' } });
      expect(screen.getByText('Das erste Mal: morgen 02:00.')).toBeInTheDocument();
      // Back to the stored number: the sentence goes.
      fireEvent.change(screen.getByLabelText('Anzahl der Tage'), { target: { value: '2' } });
      expect(screen.queryByText(/Das erste Mal/)).not.toBeInTheDocument();
    });

    it('says „heute 23:30" for a time that is still ahead today, and „morgen 22:00" for one that is past', () => {
      render(<Harness stored={EVERY_2} />);
      fireEvent.change(screen.getByLabelText('Uhrzeit'), { target: { value: '23:30' } });
      expect(screen.getByText('Das erste Mal: heute 23:30.')).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Uhrzeit'), { target: { value: '22:00' } });
      expect(screen.getByText('Das erste Mal: morgen 22:00.')).toBeInTheDocument();
      // At the minute itself it is tomorrow's (the time must lie after now).
      fireEvent.change(screen.getByLabelText('Uhrzeit'), { target: { value: '23:00' } });
      expect(screen.getByText('Das erste Mal: morgen 23:00.')).toBeInTheDocument();
    });

    it('says it for a rhythm that was another kind before', async () => {
      render(<Harness stored={{ kind: 'daily', time: '02:00' }} />);
      expect(screen.queryByText(/Das erste Mal/)).not.toBeInTheDocument();
      await user.click(screen.getByRole('radio', { name: 'Alle paar Tage' }));
      expect(screen.getByText('Das erste Mal: morgen 02:00.')).toBeInTheDocument();
    });

    it('says nothing while the number or the time is wrong', () => {
      render(<Harness stored={EVERY_2} />);
      fireEvent.change(screen.getByLabelText('Anzahl der Tage'), { target: { value: '1' } });
      expect(screen.queryByText(/Das erste Mal/)).not.toBeInTheDocument();
    });
  });

  describe('refuses 1, 31 and 2.5 days with the text', () => {
    it.each(['1', '31', '2.5', '', '0'])('%j', (days) => {
      render(<Harness stored={EVERY_2} />);
      fireEvent.change(screen.getByLabelText('Anzahl der Tage'), { target: { value: days } });
      expect(screen.getByRole('alert')).toHaveTextContent('Bitte eine ganze Zahl von 2 bis 30 eintragen.');
      expect(screen.getByLabelText('Anzahl der Tage')).toBeInvalid();
    });

    it.each(['2', '30', '17'])('takes %s', (days) => {
      render(<Harness stored={EVERY_2} />);
      fireEvent.change(screen.getByLabelText('Anzahl der Tage'), { target: { value: days } });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('shows the reason for the time of the rhythm', () => {
    render(<Harness stored={EVERY_2} />);
    fireEvent.change(screen.getByLabelText('Uhrzeit'), { target: { value: '' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Gib eine Uhrzeit ein.');
  });

  it('keeps the fields of the other kinds as they were: weekdays, day, time and hints', async () => {
    render(<Harness stored={{ kind: 'weekdays', weekdays: [1, 4], time: '04:30' }} />);
    expect(screen.getByRole('checkbox', { name: 'Montag' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Donnerstag' })).toBeChecked();
    expect(screen.getByLabelText('Uhrzeit')).toHaveValue('04:30');
    expect(screen.getByText('Es gilt die Uhrzeit des Servers.')).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Monatlich' }));
    expect(screen.getByLabelText('Tag im Monat')).toHaveValue(1);
    await user.click(screen.getByRole('radio', { name: 'Nur von Hand' }));
    expect(screen.queryByLabelText('Uhrzeit')).not.toBeInTheDocument();
    expect(screen.getByText(/Gesichert wird nur, wenn du/)).toBeInTheDocument();
  });

  describe('values and schedules', () => {
    it('reads a stored schedule, and offers 03:00, day 1 and 2 days for none', () => {
      expect(scheduleValuesOf(null)).toEqual({ kind: 'manual', weekdays: [], time: '03:00', day: '1', days: '2' });
      expect(scheduleValuesOf(EVERY_2)).toEqual({ kind: 'everyDays', weekdays: [], time: '02:00', day: '1', days: '2' });
      expect(scheduleValuesOf({ kind: 'monthly', day: 15, time: '01:00' })).toMatchObject({ kind: 'monthly', day: '15', time: '01:00' });
    });

    it('makes the server form without `from`', () => {
      expect(scheduleFromValues({ kind: 'everyDays', weekdays: [], time: '02:00', day: '1', days: '3' })).toEqual({
        kind: 'everyDays', days: 3, time: '02:00',
      });
      expect(scheduleFromValues({ kind: 'weekdays', weekdays: [4, 1], time: '04:30', day: '1', days: '2' })).toEqual({
        kind: 'weekdays', weekdays: [1, 4], time: '04:30',
      });
      expect(scheduleFromValues(scheduleValuesOf(null))).toEqual({ kind: 'manual' });
    });

    it('checks each kind for its own fields only', () => {
      const base = scheduleValuesOf(null);
      expect(scheduleErrors({ ...base, kind: 'manual', time: '', days: '99' })).toEqual({});
      expect(scheduleErrors({ ...base, kind: 'daily', days: '99' })).toEqual({});
      expect(scheduleErrors({ ...base, kind: 'weekdays' })).toHaveProperty('weekdays');
      expect(scheduleErrors({ ...base, kind: 'monthly', day: '32' })).toHaveProperty('day');
      expect(scheduleErrors({ ...base, kind: 'everyDays', days: '31', time: '' })).toEqual({
        days: 'Bitte eine ganze Zahl von 2 bis 30 eintragen.', time: 'Gib eine Uhrzeit ein.',
      });
    });
  });
});
