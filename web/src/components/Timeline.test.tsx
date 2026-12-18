import { render, screen } from '@testing-library/react';
import type { TargetView } from '@api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { kindLikeTarget, targetExtras } from '../test/overview-fixture.ts';
import { Timeline, timelineOf } from './Timeline.tsx';

const NOW = new Date(2026, 11, 13, 17, 20);
const at = (days: number, h: number, m = 0) => new Date(2026, 11, 13 + days, h, m).toISOString();

type Kinds = Partial<Record<'folders' | 'docker' | 'vms', Partial<ReturnType<typeof kindLikeTarget>>>>;
function target(id: string, name: string, kinds: Kinds): TargetView {
  const base = targetExtras('/x');
  return {
    id, name, kind: 'local', ...base,
    kinds: {
      folders: { ...kindLikeTarget(), ...kinds.folders },
      docker: { ...kindLikeTarget(), ...kinds.docker },
      vms: { ...kindLikeTarget(), ...kinds.vms },
    },
  } as TargetView;
}
const ticked = (due: string | null) => ({ usedBy: ['a'], nextDueAt: due, effectiveSchedule: { kind: 'daily' as const, time: '03:00' } });

afterEach(() => vi.restoreAllMocks());

describe('timelineOf', () => {
  it('a pair counts only with usedBy', () => {
    const data = timelineOf([target('1', 'A', { folders: { nextDueAt: at(1, 3) } })], NOW);
    expect(data.ticked).toHaveLength(0);
    expect(data.dots).toHaveLength(0);
  });

  it('stacks pairs of one half-hour bin at the x of the earliest, folders, docker, vms, then target order', () => {
    const data = timelineOf([
      target('1', 'A', { docker: ticked(at(1, 3, 10)), vms: ticked(at(1, 3, 5)) }),
      target('2', 'B', { folders: ticked(at(1, 3, 15)), docker: ticked(at(1, 3, 0)) }),
    ], NOW);
    expect(data.stack).toBe(4);
    expect(data.dots.map((d) => `${d.kind}${d.targetName}${d.slot}`)).toEqual(['foldersB0', 'dockerA1', 'dockerB2', 'vmsA3']);
    const x = ((new Date(at(1, 3, 0)).getTime() - NOW.getTime()) / 86_400_000) * 100;
    expect(new Set(data.dots.map((d) => d.x))).toEqual(new Set([x]));
  });

  it('labels full hours divisible by 3, none near an edge, jetzt at 0', () => {
    const data = timelineOf([target('1', 'A', { folders: ticked(at(0, 20)) })], NOW);
    expect(data.labels[0]).toEqual({ text: 'jetzt', x: 0 });
    expect(data.labels.slice(1).map((l) => l.text)).toEqual(['21:00', '00:00', '03:00', '06:00', '09:00', '12:00', '15:00']);
    expect(data.labels.slice(1).every((l) => l.x >= 4 && l.x <= 96)).toBe(true);
  });

  it('a pair due later than 24 h is not on the axis but is the later one', () => {
    const data = timelineOf([target('1', 'A', { folders: ticked(at(3, 3)) })], NOW);
    expect(data.dots).toHaveLength(0);
    expect(data.later?.kind).toBe('folders');
  });

  it('a pair due already stands at jetzt', () => {
    const data = timelineOf([target('1', 'A', { folders: ticked(at(-1, 3)) })], NOW);
    expect(data.dots[0]?.x).toBe(0);
    expect(data.items[0]?.soon).toBe(true);
  });
});

describe('Timeline', () => {
  it('a kind without its own schedule and a kind with its own are two list items, joined targets', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { container } = render(
      <Timeline
        now={NOW}
        failed={false}
        targets={[
          target('1', 'Platte', { folders: ticked(at(1, 3)), docker: ticked(at(1, 3)) }),
          target('2', 'Cloud', { folders: ticked(at(1, 3)), vms: ticked(at(0, 22)) }),
        ]}
      />,
    );
    const items = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual(['heute 22:00 VMs → Cloud', 'morgen 03:00 Ordner → Platte und Cloud', 'morgen 03:00 Docker → Platte']);
    expect(container.querySelector('.tl')?.getAttribute('aria-hidden')).toBe('true');
    // Dots of 22 px (timeline.css), stacked 26 px apart, centred on their time: half a dot to the left.
    expect((container.querySelector('.tl-dots') as HTMLElement).style.height).toBe('78px');
    const dot = container.querySelector('.tl-dot') as HTMLElement;
    expect(dot.style.left).toContain('calc(');
    expect(dot.style.left).toContain('- 11px');
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('says soon for a due pair', () => {
    render(<Timeline now={NOW} failed={false} targets={[target('1', 'Platte', { folders: ticked(at(-1, 3)) })]} />);
    expect(screen.getByText('gleich Ordner → Platte')).toBeTruthy();
  });

  const cases: [string, Parameters<typeof Timeline>[0], string][] = [
    ['loading', { targets: undefined, failed: false, now: NOW }, 'Lädt …'],
    ['failed', { targets: undefined, failed: true, now: NOW }, 'Was geplant ist, lässt sich gerade nicht laden.'],
    ['no target', { targets: [], failed: false, now: NOW }, 'Noch kein Ziel, also ist noch nichts geplant.'],
    ['nothing ticked', { targets: [target('1', 'A', {})], failed: false, now: NOW }, 'Noch geht kein Eintrag in ein Ziel, also ist nichts geplant.'],
    ['none', { targets: [target('1', 'A', { folders: ticked(null) })], failed: false, now: NOW }, 'Es ist kein Backup geplant. Alles läuft nur von Hand.'],
    [
      'next',
      { targets: [target('1', 'A', { docker: ticked(at(3, 3, 30)) })], failed: false, now: NOW },
      'In den nächsten 24 Stunden ist kein Backup geplant. Das nächste: am 16.12. um 03:30, Docker → A.',
    ],
  ];
  it.each(cases)('state %s says its sentence word for word', (_name, props, sentence) => {
    render(<Timeline {...props} />);
    expect(screen.getByText(sentence)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: 'Die nächsten 24 Stunden' })).toBeTruthy();
  });

  it('an unreadable schedule adds a line with a warning under the list', () => {
    const { container } = render(
      <Timeline
        now={NOW}
        failed={false}
        targets={[target('1', 'A', { folders: ticked(at(1, 3)), vms: { usedBy: ['v'], nextDueAt: null, effectiveSchedule: null } })]}
      />,
    );
    const line = container.querySelector('.tl-unreadable li')!;
    expect(line.textContent).toContain('Der Zeitplan von VMs für A ist nicht lesbar.');
    expect(line.querySelector('svg')).not.toBeNull();
    expect(screen.getByText('morgen 03:00 Ordner → A')).toBeTruthy();
  });

  it('never says Alles läuft nur von Hand while a pair has a schedule it cannot read (M2)', () => {
    const unreadable = { usedBy: ['v'], nextDueAt: null, effectiveSchedule: null };
    for (const targets of [
      // Only unreadable pairs.
      [target('1', 'A', { vms: unreadable })],
      // An unreadable pair beside one by hand.
      [target('1', 'A', { folders: ticked(null), vms: unreadable })],
    ]) {
      const { container, unmount } = render(<Timeline now={NOW} failed={false} targets={targets} />);
      expect(screen.queryByText('Es ist kein Backup geplant. Alles läuft nur von Hand.')).toBeNull();
      expect(container.querySelector('.tl-unreadable li')?.textContent).toContain('Der Zeitplan von VMs für A ist nicht lesbar.');
      unmount();
    }
  });
});
