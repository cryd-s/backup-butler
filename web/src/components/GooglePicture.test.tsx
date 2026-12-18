import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { googleWay } from '../strings.ts';
import { GooglePicture } from './GooglePicture.tsx';

const draw = (index: number) => render(<GooglePicture picture={googleWay[index]!.picture} />).container.querySelector('svg')!;

describe('GooglePicture', () => {
  it('draws the marks of the step with their numbers, the address in the bar, aria-hidden; step 4 the sheet', () => {
    for (const [index, step] of googleWay.entries()) {
      const svg = draw(index);
      expect(svg).toHaveAttribute('aria-hidden', 'true');
      expect(svg).toHaveAttribute('viewBox', '0 0 560 380');
      expect(svg).toHaveClass('gp');
      const marks = [...svg.querySelectorAll('[data-mark]')];
      // One mark per mark of the data, each with its number in the circle and its word of Google.
      expect(marks.map((mark) => mark.getAttribute('data-mark'))).toEqual(step.picture.marks.map((mark) => String(mark.n)));
      expect(marks.map((mark) => mark.getAttribute('data-shape'))).toEqual(step.picture.marks.map((mark) => mark.shape));
      for (const [at, mark] of marks.entries()) {
        const data = step.picture.marks[at]!;
        expect(mark.querySelector('.gp-num')?.textContent).toBe(String(data.n));
        expect(mark.textContent).toContain(data.label);
        // The frame in the colour of the action around the shape.
        expect(mark.querySelector('[data-frame]')).toHaveAttribute('stroke', 'var(--accent)');
      }
      const bar = svg.querySelector('.gp-address');
      if (step.picture.address === null) {
        expect(bar).toBeNull();
        // The sheet of the file instead of the window.
        expect(svg.querySelector('[data-sheet]')).not.toBeNull();
        expect(svg.querySelector('[data-window]')).toBeNull();
      } else {
        expect(bar?.textContent).toBe(step.picture.address);
        expect(svg.querySelector('[data-window]')).not.toBeNull();
        expect(svg.querySelector('[data-sheet]')).toBeNull();
      }
      // The marks stand below each other, inside the picture.
      const tops = marks.map((mark) => Number(mark.getAttribute('data-y')));
      expect(tops).toEqual([...tops].sort((a, b) => a - b));
      for (const top of tops) expect(top + 56).toBeLessThanOrEqual(380);
    }
    expect(googleWay[3]!.picture.address).toBeNull();
  });

  it('names no colour of Google: only var(--…) in fill and stroke', () => {
    for (const index of googleWay.keys()) {
      const svg = draw(index);
      const painted = [svg, ...svg.querySelectorAll('*')];
      for (const element of painted) {
        for (const name of ['fill', 'stroke', 'color', 'style']) {
          const value = element.getAttribute(name);
          if (value === null) continue;
          expect(name, element.outerHTML).not.toBe('style');
          expect(value, `${name} of ${element.tagName}`).toMatch(/^(none|var\(--[a-z0-9-]+\))$/);
        }
      }
    }
  });
});
