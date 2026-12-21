import type { AreaKind, LiveRun, Overview, OverviewArea, OverviewItem, OverviewPair, OverviewTargetSpace, StatusReason } from '@api';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { containerItem } from '../test/docker-fixture.ts';
import { demoFixture, folderItem, reasonOf } from '../test/overview-fixture.ts';
import { FlowMap, flowGeometry, linkState, runningLink } from './FlowMap.tsx';
import { Section } from './Section.tsx';

const GB = 1_000_000_000;

/** A target with the space of its last measurement: 82 % full. */
const target = (id: string, name: string, kind: OverviewTargetSpace['kind'] = 'local'): OverviewTargetSpace => ({
  id, name, kind, usedBytes: 1_560 * GB, freeBytes: 340 * GB, totalBytes: 1_900 * GB,
});
const LOCAL = target('a', 'Lokale Platte');
const SECOND = target('b', 'Zweite Platte', 'usb');

const pair = (targetId: string, state: OverviewPair['state'] = 'ok'): OverviewPair => ({
  targetId, targetName: targetId, kind: 'local', state, lastSuccessAt: state === 'ok' ? '2026-12-13T03:00:00Z' : null, nextDueAt: null,
  overdueDays: null, upload: null, copiedFrom: null,
});
const entry = (id: string, pairs: OverviewPair[], enabled = true): OverviewItem =>
  folderItem({ id, name: id, enabled, targetIds: pairs.map((each) => each.targetId), pairs });
const area = (kind: AreaKind, items: OverviewItem[]): OverviewArea => ({ kind, targets: [], sameTargets: true, defaultTargetIds: [], items });

/** An overview with these targets and entries per kind; nothing else is wrong. */
function overviewOf(targets: OverviewTargetSpace[], items: Partial<Record<AreaKind, OverviewItem[]>>, reasons: StatusReason[] = []): Overview {
  return {
    ...demoFixture,
    status: { ...demoFixture.status, reasons },
    areas: (['folders', 'docker', 'vms'] as const).map((kind) => area(kind, items[kind] ?? [])),
    targets,
    running: null,
  };
}

const running: LiveRun = { id: 'r', itemName: 'Dokumente', itemIndex: 1, itemCount: 3, percent: 0.64, waiting: 0, targetName: 'Zweite Platte', targetId: 'b', area: 'folders' };

function show(overview: Overview, live: LiveRun | null = null) {
  return render(
    <MemoryRouter>
      <FlowMap overview={overview} live={live} />
    </MemoryRouter>,
  );
}

/** The map of the wide page (not the list). */
const mapOf = (container: HTMLElement) => container.querySelector<HTMLElement>('.ov-flow')!;
const listOf = (container: HTMLElement) => container.querySelector<HTMLElement>('.ov-flow-list')!;
const linesOf = (container: HTMLElement) => [...container.querySelectorAll<SVGGElement>('.ov-link')];

describe('FlowMap', () => {
  afterEach(() => localStorage.clear());

  it('one target: T 192, ends 32/96/160 left and 96 right, as numbers in the path', () => {
    const geometry = flowGeometry(1);
    expect(geometry.T).toBe(192);
    expect([0, 1, 2].map(geometry.yL)).toEqual([32, 96, 160]);
    expect(geometry.yR(0)).toBe(96);
    const view = show(overviewOf([LOCAL], { folders: [entry('Dokumente', [pair('a')])] }));
    const svg = mapOf(view.container).querySelector('.ov-flow-svg')!;
    expect(svg).toHaveAttribute('viewBox', '0 0 400 192');
    expect(svg).toHaveAttribute('preserveAspectRatio', 'none');
    const path = view.container.querySelector('.ov-link-path')!;
    expect(path.getAttribute('d')).toBe('M0 32 C200 32 200 96 400 96');
    // The Unraid look (stage 12): a quiet line is 1.5 px.
    expect(path).toHaveAttribute('stroke-width', '1.5');
    // A small ring of 28 beside the target, without a label: the sentence beside it says the share.
    const ring = mapOf(view.container).querySelector('.ring')!;
    expect(ring).toHaveAttribute('data-size', '28');
    expect(ring.querySelector('.ring-label')).toBeNull();
  });

  // I1 of review B1: a row is one number. Room for the node (three lines of one line each, at most 68 px, the Unraid
  // look of stage 12) and a gap of about 8: 75 for every count (a multiple of 3: the rows of the kinds are whole px), the
  // map at least 192 (three kinds of 56 with 8 between). The map grows with the targets, never the nodes into their
  // neighbours.
  it.each([
    [1, { T: 192, row: 192, kindRow: 64, compact: false }, [96]],
    [2, { T: 192, row: 96, kindRow: 64, compact: false }, [48, 144]],
    [3, { T: 225, row: 75, kindRow: 75, compact: false }, [37.5, 112.5, 187.5]],
    [4, { T: 300, row: 75, kindRow: 100, compact: true }, [37.5, 112.5, 187.5, 262.5]],
    [8, { T: 600, row: 75, kindRow: 200, compact: true }, Array.from({ length: 8 }, (_, j) => 37.5 + 75 * j)],
    [12, { T: 900, row: 75, kindRow: 300, compact: true }, Array.from({ length: 12 }, (_, j) => 37.5 + 75 * j)],
  ])('%i target(s): the numbers of flowGeometry', (n, numbers, ends) => {
    const geometry = flowGeometry(n);
    expect(geometry).toMatchObject(numbers);
    expect(Array.from({ length: n }, (_, j) => geometry.yR(j))).toEqual(ends);
    // The rows fill the map exactly, on both sides, and every end is the middle of its row.
    expect(geometry.row * n).toBe(geometry.T);
    expect(geometry.kindRow * 3).toBe(geometry.T);
    expect([0, 1, 2].map(geometry.yL)).toEqual([0.5, 1.5, 2.5].map((part) => part * geometry.kindRow));
  });

  it.each([1, 3, 4, 8, 12])('%i target(s): the map puts the rows of flowGeometry on both columns, as fixed px', (n) => {
    const geometry = flowGeometry(n);
    const targets = Array.from({ length: n }, (_, j) => target(`t${j}`, `Platte ${j + 1}`));
    const view = show(overviewOf(targets, { folders: [entry('Dokumente', targets.map((each) => pair(each.id)))] }));
    const map = mapOf(view.container);
    const right = map.querySelector<HTMLElement>('.ov-flow-targets')!;
    const left = map.querySelector<HTMLElement>('.ov-flow-kinds')!;
    expect(right.style.gridTemplateRows).toBe(`repeat(${n}, ${geometry.row}px)`);
    expect(right.style.height).toBe(`${geometry.T}px`);
    expect(left.style.gridTemplateRows).toBe(`repeat(3, ${geometry.kindRow}px)`);
    expect(left.style.height).toBe(`${geometry.T}px`);
    expect(map.querySelector('.ov-flow-lines')).toHaveStyle({ height: `${geometry.T}px` });
    expect(map.querySelector('.ov-flow-svg')).toHaveAttribute('viewBox', `0 0 400 ${geometry.T}`);
    // Every line ends in the middle of the row of its target.
    const ends = [...map.querySelectorAll('.ov-link-path')].map((path) => Number(path.getAttribute('d')!.split(' ').at(-1)));
    expect(ends).toEqual(Array.from({ length: n }, (_, j) => geometry.yR(j)));
  });

  it('eight targets: the column named compact, every ring 28, the line to the last target ends in its row', () => {
    const targets = Array.from({ length: 8 }, (_, j) => target(`t${j}`, `Platte ${j + 1}`));
    const view = show(overviewOf(targets, { folders: [entry('Dokumente', [pair('t7')])] }));
    const map = mapOf(view.container);
    expect(map.querySelector('.ov-flow-svg')).toHaveAttribute('viewBox', '0 0 400 600');
    expect(map.querySelector('.ov-flow-targets')).toHaveClass('ov-flow-compact');
    expect([...map.querySelectorAll('.ring')].map((ring) => ring.getAttribute('data-size'))).toEqual(Array(8).fill('28'));
    expect(view.container.querySelector('.ov-link-path')!.getAttribute('d')).toBe('M0 100 C200 100 200 562.5 400 562.5');
    // Three are not compact.
    expect(flowGeometry(3).compact).toBe(false);
    expect(flowGeometry(4).compact).toBe(true);
  });

  it('a quiet line is solid 1.5, a running one dashed 12 12 at 3 with a halo, a problem line dotted 1 6 width 3', () => {
    const overview = overviewOf([LOCAL, SECOND], {
      folders: [entry('Dokumente', [pair('a'), pair('b')])],
      docker: [entry('Nextcloud', [pair('a', 'failed')])],
      vms: [entry('Windows 11', [pair('b', 'overdue')])],
    });
    const view = show(overview, running);
    const byKey = new Map(linesOf(view.container).map((line) => [line.getAttribute('class')!, line]));
    const quiet = byKey.get('ov-link ov-kind-folders ov-link-quiet')!;
    expect(quiet.querySelector('.ov-link-path')).not.toHaveAttribute('stroke-dasharray');
    expect(quiet.querySelector('.ov-link-path')).toHaveAttribute('stroke-width', '1.5');
    expect(quiet.querySelector('.ov-link-halo')).toBeNull();
    const run = byKey.get('ov-link ov-kind-folders ov-link-running')!;
    expect(run.querySelector('.ov-link-path')).toHaveAttribute('stroke-dasharray', '12 12');
    expect(run.querySelector('.ov-link-path')).toHaveAttribute('stroke-width', '3');
    expect(run.querySelector('.ov-link-halo')).toHaveAttribute('stroke-width', '10');
    for (const name of ['ov-link ov-kind-docker ov-link-error', 'ov-link ov-kind-vms ov-link-warning']) {
      const path = byKey.get(name)!.querySelector('.ov-link-path')!;
      expect(path).toHaveAttribute('stroke-dasharray', '1 6');
      expect(path).toHaveAttribute('stroke-width', '3');
      expect(path).toHaveAttribute('stroke-linecap', 'round');
    }
    expect(linesOf(view.container)).toHaveLength(4);
  });

  it('the running line comes from running.targetId and running.area, not during restore, clean-up or check, and is drawn even without a pair', () => {
    expect(runningLink(running)).toEqual({ area: 'folders', targetId: 'b' });
    expect(runningLink({ ...running, restore: { itemName: 'Dokumente', targetName: 'Zweite Platte' } } as LiveRun)).toBeNull();
    expect(runningLink({ ...running, cleanUpTarget: { id: 'b', name: 'Zweite Platte', startedAt: '2026-12-13T03:00:00' } })).toBeNull();
    expect(runningLink({ ...running, checkTarget: { id: 'b', name: 'Zweite Platte', part: 1, parts: 2, startedAt: '2026-12-13T03:00:00' } })).toBeNull();
    expect(runningLink({ ...running, area: undefined } as LiveRun)).toBeNull();
    expect(runningLink(null)).toBeNull();
    // Folders tick only the first target, yet the run goes into the second: its line stands for the time of the run.
    const overview = overviewOf([LOCAL, SECOND], { folders: [entry('Dokumente', [pair('a')])] });
    const view = show(overview, running);
    const lines = linesOf(view.container);
    expect(lines.map((line) => line.getAttribute('class'))).toEqual(['ov-link ov-kind-folders ov-link-quiet', 'ov-link ov-kind-folders ov-link-running']);
    expect(lines[1]!.querySelector('.ov-link-path')!.getAttribute('d')).toBe('M0 32 C200 32 200 144 400 144');
    view.unmount();
    const cleaning = show(overview, { ...running, cleanUpTarget: { id: 'b', name: 'Zweite Platte', startedAt: '2026-12-13T03:00:00' } });
    expect(linesOf(cleaning.container)).toHaveLength(1);
  });

  it('the sign without percent names only the entry, and there is none without itemName', () => {
    const overview = overviewOf([LOCAL, SECOND], { folders: [entry('Dokumente', [pair('a'), pair('b')])] });
    const withPercent = show(overview, running);
    const sign = withPercent.container.querySelector<HTMLElement>('.ov-flow-sign')!;
    expect(sign).toHaveTextContent(/^Dokumente, 64 %$/);
    expect(sign.closest('[aria-hidden="true"]')).not.toBeNull();
    // Half way between 32 on the left and 144 on the right.
    expect(sign.style.top).toBe('88px');
    withPercent.unmount();
    const without = show(overview, { ...running, percent: null });
    expect(without.container.querySelector('.ov-flow-sign')).toHaveTextContent(/^Dokumente$/);
    without.unmount();
    const nameless = show(overview, { ...running, itemName: null });
    expect(nameless.container.querySelector('.ov-flow-sign')).toBeNull();
    expect(nameless.container.querySelector('.ov-link-running')).not.toBeNull();
  });

  it('a left node without anything on is dimmed, shows 0 and nothingOn; with something on but no pair it says noTicks', () => {
    const view = show(overviewOf([LOCAL], {
      folders: [entry('Dokumente', [pair('a')]), entry('Fotos', [pair('a')]), entry('Medien', [], false)],
      docker: [entry('Nextcloud', [])],
      vms: [entry('Windows 11', [pair('a')], false)],
    }));
    const nodes = [...mapOf(view.container).querySelectorAll<HTMLElement>('.ov-node-kind')];
    expect(nodes.map((node) => node.querySelector('.ov-node-count')!.textContent)).toEqual(['2', '1', '0']);
    expect(nodes[0]).not.toHaveClass('ov-node-off');
    expect(nodes[0]!.querySelector('.ov-node-line')).toHaveTextContent('2 von 3 gesichert');
    expect(nodes[1]!.querySelector('.ov-node-line')).toHaveTextContent('Docker: noch kein Ziel angehakt');
    expect(nodes[2]).toHaveClass('ov-node-off');
    expect(nodes[2]!.querySelector('.ov-node-line')).toHaveTextContent('Noch keine VM eingeschaltet.');
    // Neither has a line.
    expect(linesOf(view.container).map((line) => line.getAttribute('class'))).toEqual(['ov-link ov-kind-folders ov-link-quiet']);
  });

  it('a target without a link says usedByNone and draws no line', () => {
    const view = show(overviewOf([LOCAL, SECOND], { folders: [entry('Dokumente', [pair('a')])] }));
    const second = within(mapOf(view.container)).getByRole('link', { name: /^Zweite Platte/ });
    expect(second).toHaveTextContent('Genutzt von: noch nichts');
    expect(second.querySelector('.si')).toHaveAttribute('data-kind', 'off');
    expect(linesOf(view.container)).toHaveLength(1);
    expect(linkState(undefined, 'b')).toBeNull();
  });

  // M1 of review B1 (ruling of F1, deviates from T4.4): a target that never got a backup is not „in Ordnung".
  it('a target whose pairs all wait or upload for the first time waits for its first backup: the hollow ring, or run while a first upload is under way; in the map and in the list', () => {
    const third = target('c', 'Dritte Platte');
    const view = show(overviewOf([LOCAL, SECOND, third], {
      folders: [entry('Dokumente', [pair('a', 'waiting'), pair('b', 'first_upload'), pair('c', 'waiting')]), entry('Fotos', [pair('a', 'waiting'), pair('b', 'waiting'), pair('c', 'ok')])],
    }));
    const map = mapOf(view.container);
    const node = (name: string) => within(map).getByRole('link', { name: new RegExp(`^${name}`) });
    expect(node('Lokale Platte').querySelector('.ov-node-state')).toHaveTextContent(/^wartet auf das erste Backup$/);
    expect(node('Lokale Platte').querySelector('.ov-node-state .si')).toHaveAttribute('data-kind', 'off');
    expect(node('Lokale Platte')).toHaveAccessibleName('Lokale Platte, Lokaler Ordner: wartet auf das erste Backup. 82 % voll, frei 340 GB von 1,9 TB');
    expect(node('Zweite Platte').querySelector('.ov-node-state')).toHaveTextContent(/^wartet auf das erste Backup$/);
    expect(node('Zweite Platte').querySelector('.ov-node-state .si')).toHaveAttribute('data-kind', 'run');
    // One finished backup into it: the usual rule.
    expect(node('Dritte Platte').querySelector('.ov-node-state')).toHaveTextContent(/^in Ordnung$/);
    expect(node('Dritte Platte').querySelector('.ov-node-state .si')).toHaveAttribute('data-kind', 'ok');
    // The list under 700 px says the same.
    const targets = within(listOf(view.container)).getByRole('list', { name: 'Ziele' });
    const items = within(targets).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Lokaler Ordner · wartet auf das erste Backup');
    expect(items[1]).toHaveTextContent('USB-Platte · wartet auf das erste Backup');
    expect(items[2]).toHaveTextContent('Lokaler Ordner · in Ordnung');
    // A problem still wins over the waiting.
    view.unmount();
    const failing = show(overviewOf([LOCAL], { folders: [entry('Dokumente', [pair('a', 'waiting')]), entry('Fotos', [pair('a', 'failed')])] }));
    expect(within(mapOf(failing.container)).getByRole('link', { name: /^Lokale Platte/ }).querySelector('.ov-node-state')).toHaveTextContent(/^Fehler bei Ordner$/);
  });

  // M5 of review B1: T4.10 puts the sign of attention on the left node of the map too.
  it('a left node carries the shape of its worst link before its count; a quiet kind none', () => {
    const view = show(overviewOf([LOCAL, SECOND], {
      folders: [entry('Dokumente', [pair('a', 'overdue'), pair('b', 'failed')])],
      docker: [entry('Nextcloud', [pair('a', 'overdue'), pair('b')])],
      vms: [entry('Windows 11', [pair('a')])],
    }));
    const nodes = [...mapOf(view.container).querySelectorAll<HTMLElement>('.ov-node-kind')];
    const signOf = (node: HTMLElement) => node.querySelector('.ov-node-top > .si');
    expect(signOf(nodes[0]!)).toHaveAttribute('data-kind', 'error');
    expect(signOf(nodes[1]!)).toHaveAttribute('data-kind', 'warning');
    expect(signOf(nodes[2]!)).toBeNull();
    // Before the count, hidden with the rest of what is seen.
    expect(signOf(nodes[0]!)!.nextElementSibling).toHaveClass('ov-node-count');
    expect(signOf(nodes[0]!)!.closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it('the state line of a target: error with the kinds of its problem lines, error without kinds from reasons only, pruning, checking, ok', () => {
    const third = target('c', 'Dritte Platte');
    const fourth = target('d', 'Vierte Platte');
    const fifth = target('e', 'Fünfte Platte');
    const overview = overviewOf([LOCAL, SECOND, third, fourth, fifth], {
      folders: [entry('Dokumente', [pair('a', 'failed'), pair('b'), pair('c'), pair('d'), pair('e', 'overdue')])],
      docker: [entry('Nextcloud', [pair('a', 'failed'), pair('b'), pair('c'), pair('d'), pair('e')])],
    }, [reasonOf({ code: 'target_unreachable', targetId: 'b', target: 'Zweite Platte', days: 2, level: 'error' })]);
    const stateOf = (container: HTMLElement, name: string) =>
      within(mapOf(container)).getByRole('link', { name: new RegExp(`^${name}`) }).querySelector('.ov-node-state')!.textContent;
    const view = show(overview, { ...running, area: undefined, targetId: undefined, checkTarget: { id: 'd', name: 'Vierte Platte', part: 1, parts: 3, startedAt: '2026-12-13T03:00:00' } });
    expect(stateOf(view.container, 'Lokale Platte')).toBe('Fehler bei Ordner und Docker');
    expect(stateOf(view.container, 'Zweite Platte')).toBe('Fehler');
    expect(stateOf(view.container, 'Dritte Platte')).toBe('in Ordnung');
    expect(stateOf(view.container, 'Vierte Platte')).toBe('wird geprüft …');
    expect(stateOf(view.container, 'Fünfte Platte')).toBe('Warnung bei Ordner');
    view.unmount();
    const pruning = show(overview, { ...running, area: undefined, targetId: undefined, cleanUpTarget: { id: 'c', name: 'Dritte Platte', startedAt: '2026-12-13T03:00:00' } });
    expect(stateOf(pruning.container, 'Dritte Platte')).toBe('wird aufgeräumt …');
  });

  it('without a target: the tile noTarget and the link addTarget to /einstellungen#ziele with state { addTarget: true }', async () => {
    function Settings() {
      const location = useLocation();
      return <p>{`${location.pathname}${location.hash} ${JSON.stringify(location.state)}`}</p>;
    }
    const view = render(
      <MemoryRouter>
        <Routes>
          <Route path="/" element={<FlowMap overview={overviewOf([], { folders: [entry('Dokumente', [])] })} live={null} />} />
          <Route path="/einstellungen" element={<Settings />} />
        </Routes>
      </MemoryRouter>,
    );
    const map = mapOf(view.container);
    expect(map.querySelector('.ov-flow-svg')).toBeNull();
    expect(map.querySelector('.ov-node-target')).toBeNull();
    expect(within(map).getByText(/^Noch kein Ziel\. Leg unter/)).toBeInTheDocument();
    const add = within(map).getByRole('link', { name: 'Ziel hinzufügen' });
    expect(add).toHaveAttribute('href', '/einstellungen#ziele');
    expect(add).toHaveClass('sb-btn-main');
    await userEvent.click(add);
    expect(screen.getByText('/einstellungen#ziele {"addTarget":true}')).toBeInTheDocument();
  });

  it('accessible names: goesTo with formatList, nothingOnName, noTicks, targetName', () => {
    const view = show(overviewOf([LOCAL, SECOND], {
      folders: [entry('Dokumente', [pair('a'), pair('b')])],
      docker: [entry('Nextcloud', [])],
    }));
    const map = mapOf(view.container);
    const kinds = [...map.querySelectorAll<HTMLElement>('.ov-node-kind')];
    expect(kinds[0]).toHaveAccessibleName('Ordner: gesichert nach Lokale Platte und Zweite Platte');
    expect(kinds[1]).toHaveAccessibleName('Docker: noch kein Ziel angehakt');
    expect(kinds[2]).toHaveAccessibleName('VMs: noch nichts eingeschaltet');
    expect(kinds[0]).toHaveAttribute('href', '#bereich-folders');
    const local = within(map).getAllByRole('link')[3]!;
    // Number and unit of a size are joined by a protected space (formatBytes).
    expect(local).toHaveAccessibleName('Lokale Platte, Lokaler Ordner: in Ordnung. 82 % voll, frei 340 GB von 1,9 TB');
    expect(local).toHaveAttribute('href', '/einstellungen#ziel-a');
    // The list names them the same.
    const list = listOf(view.container);
    expect(within(within(list).getByRole('list', { name: 'Arten' })).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '#bereich-folders', '#bereich-docker', '#bereich-vms',
    ]);
    expect(within(list).getByRole('list', { name: 'Ziele' })).toBeInTheDocument();
    expect(within(list).getByRole('link', { name: 'Ordner: gesichert nach Lokale Platte und Zweite Platte' })).toBeInTheDocument();
  });

  it('the list names the problem lines of a kind and the run in it', () => {
    const view = show(overviewOf([LOCAL, SECOND], { folders: [entry('Dokumente', [pair('a'), pair('b', 'failed')])] }), { ...running, targetId: 'a' });
    const kinds = within(listOf(view.container)).getByRole('list', { name: 'Arten' });
    const folders = within(kinds).getAllByRole('listitem')[0]!;
    expect(within(folders).getByText('Zweite Platte: Fehler')).toBeInTheDocument();
    expect(within(folders).getByText('läuft: Dokumente, 64 %')).toBeInTheDocument();
    const targets = within(listOf(view.container)).getByRole('list', { name: 'Ziele' });
    expect(within(targets).getAllByRole('listitem')[0]!.querySelector('.space-bar')).not.toBeNull();
    // Both targets are as full; each says it under its bar.
    expect(within(targets).getAllByText('82 % voll, frei 340 GB von 1,9 TB', { selector: 'p' })).toHaveLength(2);
  });

  it('Tab reaches the three left nodes, then the targets from top to bottom; map and list are both in the DOM; svg and sign are aria-hidden', async () => {
    const view = show(overviewOf([LOCAL, SECOND], { folders: [entry('Dokumente', [pair('a'), pair('b')])] }), running);
    const map = mapOf(view.container);
    const order = within(map).getAllByRole('link');
    expect(order).toHaveLength(5);
    for (const link of order) {
      await userEvent.tab();
      expect(link).toHaveFocus();
    }
    expect(order.slice(3).map((link) => link.getAttribute('href'))).toEqual(['/einstellungen#ziel-a', '/einstellungen#ziel-b']);
    expect(listOf(view.container)).toBeInTheDocument();
    expect(map.querySelector('.ov-flow-svg')!.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(map.querySelector('.ov-flow-sign')!.closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it('a click on a left node sends ub:open-section with its kind and puts the focus on the toggle of the group', async () => {
    localStorage.setItem('ub.section.docker', 'closed');
    const sent: AreaKind[] = [];
    const listen = (event: Event) => sent.push((event as CustomEvent<AreaKind>).detail);
    window.addEventListener('ub:open-section', listen);
    try {
      render(
        <MemoryRouter>
          <FlowMap overview={overviewOf([LOCAL], { docker: [entry('Nextcloud', [pair('a')])] })} live={null} />
          <Section id="docker" title="Docker" summary="">
            <p>Inhalt</p>
          </Section>
        </MemoryRouter>,
      );
      const toggle = screen.getByRole('button', { name: 'Docker' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      const node = document.querySelector<HTMLElement>('.ov-flow .ov-node-kind[href="#bereich-docker"]')!;
      await userEvent.click(node);
      expect(sent).toEqual(['docker']);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(toggle).toHaveFocus();
      expect(screen.getByText('Inhalt')).toBeInTheDocument();
      expect(localStorage.getItem('ub.section.docker')).toBe('open');
    } finally {
      window.removeEventListener('ub:open-section', listen);
    }
  });
});

describe('FlowMap and hidden entries', () => {
  it('says the count of Docker and of the VMs without what the owner hid', () => {
    const container = (name: string, hidden: boolean, enabled: boolean) =>
      containerItem(name, { enabled, pairs: enabled ? [pair('a')] : [], targetIds: enabled ? ['a'] : [] }, { hidden });
    const dockerHere: OverviewArea = {
      kind: 'docker', targets: [], sameTargets: true, defaultTargetIds: [],
      items: [container('Nextcloud', false, true), container('Plex', false, false), container('Paperless', true, false)],
      docker: { access: 'ok', apiVersion: '1.47', templates: 'ok', intro: false, newNames: [], suggestions: 0, setAside: [] },
    };
    const view = show({ ...overviewOf([LOCAL], {}), areas: [area('folders', []), dockerHere, area('vms', [])] });
    const nodes = [...mapOf(view.container).querySelectorAll<HTMLElement>('.ov-node-kind')];
    // Two entries count (one hidden), one of them is backed up.
    expect(nodes[1]!.querySelector('.ov-node-line')).toHaveTextContent('1 von 2 gesichert');
  });
});
