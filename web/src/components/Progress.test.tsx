import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Progress } from './Progress.tsx';

const fillOf = (container: HTMLElement) => container.querySelector<HTMLElement>('.pr > .pr-fill')!;

describe('Progress', () => {
  it('fills done of total and never more than full', () => {
    const { container, rerender } = render(<Progress done={312} total={1200} />);
    expect(fillOf(container).style.width).toBe('26%');
    rerender(<Progress done={1200} total={1200} />);
    expect(fillOf(container).style.width).toBe('100%');
    rerender(<Progress done={1500} total={1200} />);
    expect(fillOf(container).style.width).toBe('100%');
    rerender(<Progress done={-5} total={1200} />);
    expect(fillOf(container).style.width).toBe('0%');
  });

  it('stays empty without a total', () => {
    const { container, rerender } = render(<Progress done={300} total={null} />);
    expect(fillOf(container).style.width).toBe('0%');
    rerender(<Progress done={300} total={0} />);
    expect(fillOf(container).style.width).toBe('0%');
  });

  it('striped puts pr-striped on the bar (P6)', () => {
    const { container, rerender } = render(<Progress done={1} total={2} striped />);
    expect(container.querySelector('.pr')!.className).toBe('pr pr-striped');
    expect(fillOf(container).style.width).toBe('50%');
    rerender(<Progress done={1} total={2} striped={false} />);
    expect(container.querySelector('.pr')!.className).toBe('pr');
    rerender(<Progress done={1} total={2} />);
    expect(container.querySelector('.pr')!.className).toBe('pr');
  });

  it('is hidden from screen readers', () => {
    const { container } = render(<Progress done={1} total={2} />);
    const bar = container.querySelector('.pr')!;
    expect(bar).toHaveAttribute('aria-hidden', 'true');
    expect(bar.getAttribute('role')).toBeNull();
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
  });
});
