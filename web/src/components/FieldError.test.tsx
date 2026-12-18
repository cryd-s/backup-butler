import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { describedBy, FieldError } from './FieldError.tsx';

describe('FieldError', () => {
  it('shows the error shape before the sentence, as an alert', () => {
    render(
      <>
        <input aria-describedby="name-error" aria-label="Name" />
        <FieldError id="name-error" text="Gib dem Ziel einen Namen." />
      </>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('id', 'name-error');
    expect(alert).toHaveClass('ov-error', 'ov-field-error');
    expect(alert.firstElementChild).toHaveAttribute('data-kind', 'error');
    expect(alert.firstElementChild).toHaveAttribute('aria-hidden', 'true');
    expect(alert).toHaveTextContent(/^Gib dem Ziel einen Namen\.$/);
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveAccessibleDescription('Gib dem Ziel einen Namen.');
  });

  it('shows nothing without a text', () => {
    const { container } = render(<FieldError id="name-error" text={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('joins the ids a field is described by', () => {
    expect(describedBy('a-error', false, 'a-hint')).toBe('a-error a-hint');
    expect(describedBy(false, false)).toBeUndefined();
  });
});
