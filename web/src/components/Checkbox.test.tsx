import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Checkbox } from './Checkbox.tsx';

describe('Checkbox', () => {
  it('toggles with click and space and carries its label', async () => {
    const onChange = vi.fn();
    render(<Checkbox checked={false} onChange={onChange} label="Fotos" />);
    const box = screen.getByRole('checkbox', { name: 'Fotos' });
    expect(box).not.toBeChecked();
    await userEvent.click(box);
    expect(onChange).toHaveBeenLastCalledWith(true);
    box.focus();
    await userEvent.keyboard(' ');
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(true);
    // The label is part of the click area.
    await userEvent.click(screen.getByText('Fotos'));
    expect(onChange).toHaveBeenCalledTimes(3);
    // Controlled: it shows what it is given, not what was clicked.
    expect(box).not.toBeChecked();
  });

  it('shows the checked state and unchecks', async () => {
    const onChange = vi.fn();
    render(<Checkbox checked onChange={onChange} label="Dokumente" />);
    const box = screen.getByRole('checkbox', { name: 'Dokumente' });
    expect(box).toBeChecked();
    await userEvent.click(box);
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('does nothing when disabled', async () => {
    const onChange = vi.fn();
    render(<Checkbox checked={false} onChange={onChange} label="Medien" disabled />);
    const box = screen.getByRole('checkbox', { name: 'Medien' });
    expect(box).toBeDisabled();
    await userEvent.click(box);
    await userEvent.click(screen.getByText('Medien'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('reads the hint out after the label, with a space between them', () => {
    render(<Checkbox checked={false} onChange={() => undefined} label="Lokale Platte" hint="täglich 03:00" />);
    expect(screen.getByRole('checkbox', { name: 'Lokale Platte täglich 03:00' })).toBeInTheDocument();
  });

  it('is a real checkbox inside its label', () => {
    render(<Checkbox checked={false} onChange={() => undefined} label="Fotos" />);
    const box = screen.getByRole('checkbox', { name: 'Fotos' });
    expect(box.tagName).toBe('INPUT');
    expect(box).toHaveAttribute('type', 'checkbox');
    expect(box.closest('label')).toHaveTextContent('Fotos');
  });
});

describe('Checkbox with a hint', () => {
  it('the hint stands inside the label after the name', () => {
    const { container } = render(<Checkbox checked={false} onChange={() => undefined} label="Lokale Platte" hint="täglich 03:00" />);
    const label = container.querySelector('label.cb')!;
    const box = label.querySelector('input.cb-input')!;
    const text = label.querySelector('span.cb-text')!;
    expect(box.nextElementSibling).toBe(text);
    const name = text.querySelector('.cb-label')!;
    const hint = text.querySelector('.cb-hint')!;
    expect(name).toHaveTextContent('Lokale Platte');
    expect(hint).toHaveTextContent('täglich 03:00');
    expect(name.nextElementSibling).toBe(hint);
    expect(text).toHaveTextContent('Lokale Platte täglich 03:00');
  });

  it('without a hint holds only the name', () => {
    const { container } = render(<Checkbox checked={false} onChange={() => undefined} label="Fotos" />);
    expect(container.querySelector('.cb-text')).toHaveTextContent(/^Fotos$/);
    expect(container.querySelector('.cb-hint')).toBeNull();
  });
});
