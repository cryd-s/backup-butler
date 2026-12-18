import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { formatBytes } from '../format.ts';
import { t } from '../strings.ts';
import { SpaceBar, SpaceRing, spaceOf, type SpaceFacts } from './SpaceRing.tsx';

const local = (facts: Partial<SpaceFacts> = {}): SpaceFacts => ({
  kind: 'local',
  usedBytes: null,
  freeBytes: 340e9,
  totalBytes: 1.9e12,
  ...facts,
});

describe('spaceOf', () => {
  it('spaceOf: share and percent from total and free, the sentence full', () => {
    expect(spaceOf({ kind: 'local', usedBytes: null, freeBytes: 340e9, totalBytes: 1.9e12 })).toEqual({
      share: (1.9e12 - 340e9) / 1.9e12,
      percent: 82,
      text: t.space.full(82, formatBytes(340e9), formatBytes(1.9e12)),
    });
    // What it holds does not matter when total and free are known.
    expect(spaceOf(local({ usedBytes: 5e9 })).percent).toBe(82);
  });

  it('spaceOf: rounds, and stays within 0 and 100 (free 0 → 100, free above total → 0)', () => {
    expect(spaceOf(local({ freeBytes: 505, totalBytes: 1000 })).percent).toBe(50);
    expect(spaceOf(local({ freeBytes: 494, totalBytes: 1000 })).percent).toBe(51);
    expect(spaceOf(local({ freeBytes: 0, totalBytes: 1000 }))).toMatchObject({ share: 1, percent: 100 });
    expect(spaceOf(local({ freeBytes: 2000, totalBytes: 1000 }))).toMatchObject({ share: 0, percent: 0 });
    expect(spaceOf(local({ freeBytes: 2000, totalBytes: 1000 })).text).toBe(t.space.full(0, formatBytes(2000), formatBytes(1000)));
  });

  it('s3, a total of 0, an unknown free: no share, no percent, the sentence used or unknown', () => {
    // S3 tells a total that means nothing.
    expect(spaceOf({ kind: 's3', usedBytes: 12e9, freeBytes: 1e12, totalBytes: 2e12 })).toEqual({
      share: null,
      percent: null,
      text: t.space.used(formatBytes(12e9)),
    });
    expect(spaceOf({ kind: 's3', usedBytes: null, freeBytes: 1e12, totalBytes: 2e12 })).toEqual({
      share: null,
      percent: null,
      text: t.space.unknown,
    });
    expect(spaceOf(local({ totalBytes: 0, usedBytes: 3e9 }))).toEqual({ share: null, percent: null, text: t.space.used(formatBytes(3e9)) });
    expect(spaceOf(local({ totalBytes: null }))).toEqual({ share: null, percent: null, text: t.space.unknown });
    expect(spaceOf(local({ freeBytes: null, usedBytes: 7e9 }))).toEqual({ share: null, percent: null, text: t.space.used(formatBytes(7e9)) });
    expect(spaceOf(local({ freeBytes: null }))).toEqual({ share: null, percent: null, text: t.space.unknown });
  });
});

describe('SpaceRing', () => {
  it('SpaceRing with share: the arc by share and „82 %“ in the middle; without share: only the track and the icon of the target kind', () => {
    const { container, unmount } = render(<SpaceRing facts={local()} size={64} />);
    const ring = container.querySelector('.ring')!;
    expect(ring).toHaveAttribute('data-size', '64');
    const svg = ring.querySelector('svg')!;
    expect(svg).toHaveAttribute('viewBox', '0 0 64 64');
    const track = svg.querySelector('circle.ring-track')!;
    expect(track).toHaveAttribute('r', '26');
    expect(track).toHaveAttribute('stroke-width', '7');
    const arc = svg.querySelector('circle.ring-arc')!;
    const round = 2 * Math.PI * 26;
    const [drawn, gap] = arc.getAttribute('stroke-dasharray')!.split(' ').map(Number);
    expect(drawn).toBeCloseTo(((1.9e12 - 340e9) / 1.9e12) * round, 1);
    expect(gap).toBeCloseTo(round, 1);
    // From the top, clockwise.
    expect(arc).toHaveAttribute('transform', 'rotate(-90 32 32)');
    expect(ring.querySelector('.ring-label')).toHaveTextContent(/^82 %$/);
    expect(ring.querySelector('.ring-label')!.textContent).toBe(t.space.percent(82));
    unmount();

    const small = render(<SpaceRing facts={local()} size={48} />).container;
    expect(small.querySelector('circle.ring-track')).toHaveAttribute('r', '19');
    expect(small.querySelector('circle.ring-track')).toHaveAttribute('stroke-width', '5');
    expect(small.querySelector('svg')).toHaveAttribute('viewBox', '0 0 48 48');
    // The small ring has no room for „82 %“ in 15 px (the number lay on the arc): it draws the arc and puts the icon
    // of the target kind in the middle; the sentence beside it says the percent.
    expect(small.querySelector('circle.ring-arc')).not.toBeNull();
    const smallLabel = small.querySelector('.ring-label')!;
    expect(smallLabel.textContent).toBe('');
    expect(smallLabel.querySelector('svg')).toHaveAttribute('data-icon', 'disk');
    expect(smallLabel.querySelector('svg')).toHaveClass('ic', 'ic-s');

    const none = render(<SpaceRing facts={{ kind: 's3', usedBytes: 4e9, freeBytes: null, totalBytes: null }} size={48} />).container;
    expect(none.querySelector('circle.ring-track')).not.toBeNull();
    expect(none.querySelector('circle.ring-arc')).toBeNull();
    const label = none.querySelector('.ring-label')!;
    expect(label.textContent).toBe('');
    expect(label.querySelector('svg')).toHaveAttribute('data-icon', 'bucket');
    expect(label.querySelector('svg')).toHaveClass('ic', 'ic-s');
  });

  it('the ring of the map (28): r 12, stroke 3, the arc by share, no label at all, with or without a share', () => {
    const tiny = render(<SpaceRing facts={local()} size={28} />).container;
    const ring = tiny.querySelector('.ring')!;
    expect(ring).toHaveAttribute('data-size', '28');
    expect(ring.querySelector('svg')).toHaveAttribute('viewBox', '0 0 28 28');
    expect(ring.querySelector('circle.ring-track')).toHaveAttribute('r', '12');
    expect(ring.querySelector('circle.ring-track')).toHaveAttribute('stroke-width', '3');
    expect(ring.querySelector('circle.ring-arc')).toHaveAttribute('transform', 'rotate(-90 14 14)');
    expect(ring.querySelector('.ring-label')).toBeNull();
    const none = render(<SpaceRing facts={{ kind: 's3', usedBytes: 4e9, freeBytes: null, totalBytes: null }} size={28} />).container;
    expect(none.querySelector('circle.ring-arc')).toBeNull();
    expect(none.querySelector('.ring-label')).toBeNull();
  });

  it('draws no arc for a share of 0 and a full circle for 100', () => {
    const empty = render(<SpaceRing facts={local({ freeBytes: 1000, totalBytes: 1000 })} size={64} />).container;
    expect(empty.querySelector('circle.ring-arc')).toBeNull();
    expect(empty.querySelector('.ring-label')).toHaveTextContent('0 %');
    const full = render(<SpaceRing facts={local({ freeBytes: 0, totalBytes: 1000 })} size={64} />).container;
    const [drawn, gap] = full.querySelector('circle.ring-arc')!.getAttribute('stroke-dasharray')!.split(' ').map(Number);
    expect(drawn).toBeCloseTo(gap!, 1);
  });

  it('SpaceRing and SpaceBar are aria-hidden; SpaceBar is null without share', () => {
    const ring = render(<SpaceRing facts={local()} size={64} />).container.querySelector('.ring')!;
    expect(ring).toHaveAttribute('aria-hidden', 'true');
    const bar = render(<SpaceBar facts={local({ freeBytes: 250, totalBytes: 1000 })} />).container.querySelector('.space-bar')!;
    expect(bar).toHaveAttribute('aria-hidden', 'true');
    expect(bar.querySelector<HTMLElement>('.space-bar-fill')!.style.width).toBe('75%');
    const { container } = render(<SpaceBar facts={{ kind: 's3', usedBytes: 1, freeBytes: 1, totalBytes: 2 }} />);
    expect(container.innerHTML).toBe('');
    expect(render(<SpaceBar facts={local({ freeBytes: null })} />).container.innerHTML).toBe('');
  });
});
