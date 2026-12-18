import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Switch } from './Switch.tsx';

describe('Switch', () => {
  it('toggles by click, space and enter', async () => {
    const onChange = vi.fn();
    render(<Switch checked={false} onChange={onChange} label="Dokumente sichern" />);
    const sw = screen.getByRole('switch', { name: 'Dokumente sichern' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(sw);
    sw.focus();
    await userEvent.keyboard(' ');
    await userEvent.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('shows the checked state and switches off', async () => {
    const onChange = vi.fn();
    render(<Switch checked onChange={onChange} label="Fotos sichern" />);
    const sw = screen.getByRole('switch', { name: 'Fotos sichern' });
    expect(sw).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(sw);
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('does nothing when disabled', async () => {
    const onChange = vi.fn();
    render(<Switch checked={false} onChange={onChange} label="Medien sichern" disabled />);
    const sw = screen.getByRole('switch', { name: 'Medien sichern' });
    expect(sw).toBeDisabled();
    await userEvent.click(sw);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('Switch with its label', () => {
  it('with showLabel the label beside the switch names it', async () => {
    const onChange = vi.fn();
    const { container } = render(<Switch checked={false} onChange={onChange} label="Fotos sichern" showLabel describedBy="why" />);
    const sw = screen.getByRole('switch', { name: 'Fotos sichern' });
    // The name comes from the label, not from aria-label.
    expect(sw).not.toHaveAttribute('aria-label');
    expect(sw).toHaveAttribute('aria-describedby', 'why');
    const row = container.querySelector('div.sw-row')!;
    const label = row.querySelector('label.sw-label')!;
    expect(label).toHaveTextContent('Fotos sichern');
    expect(label).toHaveAttribute('for', sw.id);
    expect(sw.id).not.toBe('');
    expect(row.firstElementChild).toBe(sw);
    expect(sw).toHaveClass('ov-switch');
    // A click on the words switches it as well.
    await userEvent.click(label);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('without showLabel there is no label beside it', () => {
    const { container } = render(<Switch checked onChange={() => undefined} label="Fotos sichern" />);
    expect(container.querySelector('.sw-row')).toBeNull();
    expect(container.querySelector('label')).toBeNull();
    expect(screen.getByRole('switch', { name: 'Fotos sichern' })).toHaveAttribute('aria-label', 'Fotos sichern');
  });
});
