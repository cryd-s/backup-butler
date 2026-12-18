import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { RetentionFields, retentionErrors, type RetentionValues } from './RetentionFields.tsx';

/** The fields with the state of a parent, which shows the reasons at once. */
function Harness(props: { start?: RetentionValues; onValues?(values: RetentionValues): void }) {
  const [values, setValues] = useState<RetentionValues>(props.start ?? { daily: '7', weekly: '4', monthly: '12' });
  return (
    <RetentionFields
      values={values}
      errors={retentionErrors(values)}
      onChange={(next) => {
        setValues(next);
        props.onValues?.(next);
      }}
      idPrefix="r"
    />
  );
}

const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('RetentionFields', () => {
  it('shows the three numbers and says how they work and that the clean-up frees the space', () => {
    render(<Harness />);
    expect(screen.getByLabelText('Tägliche Stände')).toHaveValue(7);
    expect(screen.getByLabelText('Wöchentliche Stände')).toHaveValue(4);
    expect(screen.getByLabelText('Monatliche Stände')).toHaveValue(12);
    expect(screen.getByText(/Von jedem Ordner bleiben bis zu so viele Stände erhalten/)).toBeInTheDocument();
    expect(screen.getByText(/Beispiel: 7 tägliche Stände/)).toBeInTheDocument();
    expect(screen.getByText(/Den Speicherplatz entfernter Stände gibt das Aufräumen frei/)).toBeInTheDocument();
  });

  it('shows the sentence it is given in place of the one about folders', () => {
    const values = { daily: '7', weekly: '4', monthly: '12' };
    render(<RetentionFields values={values} errors={{}} onChange={() => {}} idPrefix="r" intro={t.retentionFields.introVms} />);
    expect(screen.getByText(t.retentionFields.introVms)).toBeInTheDocument();
    expect(screen.queryByText(/Von jedem Ordner/)).toBeNull();
  });

  it('says when the app cleans up by itself, for both kinds of target', () => {
    render(<Harness />);
    expect(
      screen.getByText(
        'Den Speicherplatz entfernter Stände gibt das Aufräumen frei. Die App räumt von selbst auf, wenn das letzte Aufräumen etwa eine Woche her ist: ein Ziel im Haus nach einem Backup, ein Ziel über das Internet in seinem eigenen geplanten Backup. Unter \u201eEinstellungen\u201c kannst du ein Ziel auch sofort aufräumen.',
      ),
    ).toBeInTheDocument();
  });

  it('hands every change on with the other two kept', () => {
    const seen: RetentionValues[] = [];
    render(<Harness onValues={(values) => seen.push(values)} />);
    set('Wöchentliche Stände', '9');
    expect(seen).toEqual([{ daily: '7', weekly: '9', monthly: '12' }]);
  });

  it('refuses an empty number field with the text', () => {
    render(<Harness />);
    set('Wöchentliche Stände', '');
    expect(screen.getByRole('alert')).toHaveTextContent('Trag ganze Zahlen von 0 bis 999 ein.');
    expect(screen.getByLabelText('Wöchentliche Stände')).toBeInvalid();
    expect(screen.getByLabelText('Tägliche Stände')).toBeValid();
  });

  it.each(['-1', '1000', '2.5', 'abc'])('refuses %j', (value) => {
    render(<Harness />);
    set('Tägliche Stände', value);
    // A number input may drop what is no number; what stays empty or wrong is refused.
    expect(retentionErrors({ daily: value, weekly: '4', monthly: '12' })).toHaveProperty('daily');
  });

  it('refuses 0, 0 and 0 under the numbers', () => {
    render(<Harness />);
    for (const label of ['Tägliche Stände', 'Wöchentliche Stände', 'Monatliche Stände']) set(label, '0');
    expect(screen.getByRole('alert')).toHaveTextContent('Mindestens eine der drei Zahlen muss größer als 0 sein.');
    for (const label of ['Tägliche Stände', 'Wöchentliche Stände', 'Monatliche Stände']) expect(screen.getByLabelText(label)).toBeInvalid();
  });

  it('takes 0 for two of the three', () => {
    expect(retentionErrors({ daily: '0', weekly: '0', monthly: '1' })).toEqual({});
    expect(retentionErrors({ daily: '0', weekly: '', monthly: '0' })).toEqual({ weekly: 'Trag ganze Zahlen von 0 bis 999 ein.' });
  });
});
