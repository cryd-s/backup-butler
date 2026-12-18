import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ICON_NAMES, Icon, iconOfTarget, type IconName } from './Icon.tsx';

/** The names of T2.6, in its order. */
const T26: IconName[] = [
  'folders', 'docker', 'vms', 'disk', 'usb', 'nas', 'server', 'cloud', 'bucket', 'targets', 'schedule', 'notify',
  'security', 'account', 'help', 'chevron', 'copy', 'external', 'back', 'next', 'check', 'plus', 'file',
];

describe('Icon', () => {
  it('every name draws an svg 0 0 24 24, fill none, stroke currentColor, aria-hidden, focusable false', () => {
    expect(ICON_NAMES).toEqual(T26);
    const drawings = T26.map((name) => {
      const { container, unmount } = render(<Icon name={name} />);
      const svg = container.querySelector('svg')!;
      expect(container.children).toHaveLength(1);
      expect(svg, name).toHaveAttribute('viewBox', '0 0 24 24');
      expect(svg, name).toHaveAttribute('fill', 'none');
      expect(svg, name).toHaveAttribute('stroke', 'currentColor');
      expect(svg, name).toHaveAttribute('stroke-width', '2');
      expect(svg, name).toHaveAttribute('stroke-linecap', 'round');
      expect(svg, name).toHaveAttribute('stroke-linejoin', 'round');
      expect(svg, name).toHaveAttribute('aria-hidden', 'true');
      expect(svg, name).toHaveAttribute('focusable', 'false');
      expect(svg, name).toHaveAttribute('data-icon', name);
      // No colour of its own, no text, no title: the word beside it says it.
      expect(svg.innerHTML, name).not.toMatch(/#[0-9a-f]{3,8}|rgb|<title|<text/i);
      expect(svg.children.length, name).toBeGreaterThan(0);
      const drawing = svg.innerHTML;
      unmount();
      return drawing;
    });
    // Each symbol is its own drawing.
    expect(new Set(drawings).size).toBe(T26.length);
  });

  it('size gives ic, ic ic-s or ic ic-l', () => {
    const classOf = (size?: 's' | 'm' | 'l', className?: string) => {
      const { container, unmount } = render(<Icon name="folders" size={size} className={className} />);
      const value = container.querySelector('svg')!.getAttribute('class');
      unmount();
      return value;
    };
    expect(classOf()).toBe('ic');
    expect(classOf('m')).toBe('ic');
    expect(classOf('s')).toBe('ic ic-s');
    expect(classOf('l')).toBe('ic ic-l');
    expect(classOf('l', 'fold-icon')).toBe('ic ic-l fold-icon');
  });

  it('iconOfTarget maps the eight kinds of targets as T2.6 (P5)', () => {
    expect(iconOfTarget('local')).toBe('disk');
    expect(iconOfTarget('usb')).toBe('usb');
    expect(iconOfTarget('nas')).toBe('nas');
    expect(iconOfTarget('storagebox')).toBe('server');
    expect(iconOfTarget('sftp')).toBe('server');
    expect(iconOfTarget('onedrive')).toBe('cloud');
    expect(iconOfTarget('gdrive')).toBe('cloud');
    expect(iconOfTarget('s3')).toBe('bucket');
  });
});
