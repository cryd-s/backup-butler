import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StateIcon, type StateKind } from './StateIcon.tsx';

const KINDS: StateKind[] = ['ok', 'warning', 'error', 'run', 'off', 'info'];

/** The drawing of an icon without its mask id, which differs from icon to icon anyway. */
function drawingOf(svg: SVGSVGElement): string {
  const id = svg.querySelector('mask')!.id;
  return svg.innerHTML.replaceAll(id, 'MASK');
}

describe('StateIcon', () => {
  it('draws a different shape for each kind', () => {
    const drawings = KINDS.map((kind) => {
      const { container, unmount } = render(<StateIcon kind={kind} />);
      const svg = container.querySelector('svg')!;
      expect(svg).toHaveClass('si', `si-${kind}`);
      expect(svg).toHaveAttribute('data-kind', kind);
      expect(svg).toHaveAttribute('viewBox', '0 0 16 16');
      expect(svg).toHaveAttribute('width', '1em');
      expect(svg).toHaveAttribute('height', '1em');
      const drawing = drawingOf(svg);
      unmount();
      return drawing;
    });
    expect(new Set(drawings).size).toBe(KINDS.length);
  });

  it('adds a class of the place it stands in', () => {
    const { container } = render(<StateIcon kind="error" className="todo-icon" />);
    expect(container.querySelector('svg')).toHaveClass('si', 'si-error', 'todo-icon');
  });

  it('is hidden from screen readers and not focusable', () => {
    const { container } = render(
      <p>
        <StateIcon kind="warning" /> Warnung
      </p>,
    );
    const svg = container.querySelector('svg')!;
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('focusable', 'false');
    expect(svg.querySelector('title')).toBeNull();
    expect(container.querySelector('p')).toHaveTextContent(/^Warnung$/);
  });

  it('two icons on one page have different mask ids', () => {
    const { container } = render(
      <>
        <StateIcon kind="ok" />
        <StateIcon kind="ok" />
      </>,
    );
    const masks = [...container.querySelectorAll('mask')].map((mask) => mask.id);
    expect(masks).toHaveLength(2);
    expect(masks[0]).not.toBe(masks[1]);
    for (const svg of container.querySelectorAll('svg')) {
      const id = svg.querySelector('mask')!.id;
      expect(id).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
      // The shape uses its own mask, not that of the other icon.
      expect(svg.querySelector('[mask]')).toHaveAttribute('mask', `url(#${id})`);
    }
  });
});
