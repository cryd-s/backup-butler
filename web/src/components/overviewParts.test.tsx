import type { OverviewArea, OverviewItem, OverviewPair } from '@api';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { formatProgress } from '../format.ts';
import { t } from '../strings.ts';
import { containerItem, dockerArea } from '../test/docker-fixture.ts';
import { fixtureNow, folderItem, vmArea, vmItem } from '../test/overview-fixture.ts';
import { areaCount, headText, PairLine, pairKind, pairReason, targetMarks, UploadStrip } from './overviewParts.tsx';

const GB = 1_000_000_000;
/** The sign that the shapes replace. */
const HALF_CIRCLE = String.fromCharCode(0x25d0);
const now = fixtureNow;
const nineHoursAgo = new Date(now.getTime() - 9 * 3_600_000).toISOString();
/** The two sizes as the line says them: the shared unit only once. */
const shown = formatProgress(120 * GB, 312 * GB);
const upload = { doneBytes: 120 * GB, totalBytes: 312 * GB, remainingSeconds: 75_600, uploadLimitMbit: 20 };

const pair = (state: OverviewPair['state'], partial: Partial<OverviewPair> = {}): OverviewPair => ({
  targetId: 't1', targetName: 'Lokale Platte', kind: 'local', state, lastSuccessAt: nineHoursAgo, nextDueAt: null,
  overdueDays: null, upload: null, copiedFrom: null, ...partial,
});

const fotos = (pairs: OverviewPair[]): OverviewItem =>
  folderItem({ id: 'f1', name: 'Fotos', lastBackupAt: nineHoursAgo, sizeBytes: 312 * GB, targetIds: ['t1'], pairs });

function renderLine(item: OverviewItem, one: OverviewPair, hasRhythm = true) {
  return render(
    <ul>
      <PairLine item={item} pair={one} now={now} hasRhythm={hasRhythm} />
    </ul>,
  );
}

describe('PairLine', () => {
  it('a pair never says neverRow, a pair warning warningRow, each with its shape', () => {
    const never = pair('never', { targetName: 'Hetzner', lastSuccessAt: null, overdueDays: 3 });
    const warned = pair('warning', { targetName: 'Hetzner' });
    expect(pairReason(never)).toBe(t.overview.neverRow('Hetzner'));
    expect(pairReason(warned)).toBe(t.overview.warningRow('Hetzner'));
    for (const [one, words] of [[never, 'Hetzner noch nie'], [warned, 'Hetzner mit Warnungen']] as const) {
      const { container, unmount } = renderLine(fotos([one]), one);
      const line = container.querySelector('li.ov-pair')!;
      expect(line.firstElementChild).toHaveAttribute('data-kind', 'warning');
      expect(line.querySelector('.ov-when-warning')).toHaveTextContent(words);
      unmount();
    }
    // The last success, when there is one, stays beside the words.
    const { container } = renderLine(fotos([warned]), warned);
    expect(container.querySelector('.ov-when-warning')).toHaveTextContent('Hetzner mit Warnungen, letzter Erfolg vor 9 Stunden');
  });

  it('PairLine starts each line with the shape of its state', () => {
    const cases: [OverviewPair['state'], string][] = [
      ['ok', 'ok'],
      ['overdue', 'warning'],
      ['usb_missing', 'warning'],
      ['unreadable', 'warning'],
      ['first_upload_stalled', 'warning'],
      ['never', 'warning'],
      ['warning', 'warning'],
      ['failed', 'error'],
      ['first_upload', 'run'],
      ['first_upload_paused', 'run'],
      ['waiting', 'off'],
    ];
    for (const [state, kind] of cases) {
      const one = pair(state, { overdueDays: state === 'overdue' ? 4 : null, upload: state.startsWith('first') ? upload : null });
      expect(pairKind(one), state).toBe(kind);
      const { container, unmount } = renderLine(fotos([one]), one);
      const line = container.querySelector('li.ov-pair')!;
      const first = line.firstElementChild!;
      expect(first.tagName.toLowerCase(), state).toBe('svg');
      expect(first, state).toHaveAttribute('data-kind', kind);
      expect(first, state).toHaveAttribute('aria-hidden', 'true');
      expect(line.textContent, state).not.toContain(HALF_CIRCLE);
      unmount();
    }
  });

  it('keeps the words of each line', () => {
    const one = pair('failed', { targetName: 'OneDrive' });
    const { container } = renderLine(fotos([one]), one);
    expect(container.querySelector('.ov-pair-whole.ov-when-error')).toHaveTextContent(
      `${t.overview.failedRow('OneDrive')}, ${t.overview.pairLast('vor 9 Stunden')}`,
    );
    expect(container.querySelector('.ov-pair-next')).toHaveTextContent(t.overview.pairManual);
  });

  it('a first upload shows the run shape and its words', () => {
    const one = pair('first_upload', { targetName: 'Google Drive', lastSuccessAt: null, upload });
    const { container } = renderLine(fotos([one]), one);
    const line = container.querySelector('li.ov-pair')!;
    expect(line.querySelector('svg')).toHaveAttribute('data-kind', 'run');
    expect(line.querySelector('.ov-pair-target')).toHaveTextContent('Google Drive');
    expect(line).toHaveTextContent(
      'Google Drive erstes Hochladen: 120 von 312 GB durchgesehen, noch etwa 21 Stunden bei höchstens 20 Mbit/s. Bis es fertig ist, ist Fotos dort noch nicht gesichert.',
    );
    expect(line.textContent).not.toContain(HALF_CIRCLE);
  });
});

describe('headText', () => {
  it('headText joins with a comma', () => {
    const area = {
      kind: 'folders',
      targets: [
        { id: 't1', name: 'Lokale Platte', kind: 'local', schedule: { kind: 'daily', time: '03:00' }, own: false, nextDueAt: null },
        { id: 't2', name: 'Storage Box', kind: 'sftp', schedule: { kind: 'manual' }, own: true, nextDueAt: null },
      ],
      sameTargets: true,
      defaultTargetIds: [],
      items: [],
    } as unknown as OverviewArea;
    expect(headText(area)).toBe('Lokale Platte täglich 03:00, Storage Box nur von Hand');
    expect(headText(area)).not.toContain(' · ');
  });
});

describe('UploadStrip', () => {
  it('UploadStrip says the sentence of the first upload and shows the bar', () => {
    const one = pair('first_upload', { targetName: 'Google Drive', lastSuccessAt: null, upload });
    const { container } = render(<UploadStrip item={fotos([one])} pair={one} hasRhythm />);
    const text = container.querySelector('p.it-extra-text')!;
    expect(text).toHaveTextContent(
      /^erstes Hochladen: 120 von 312 GB durchgesehen, noch etwa 21 Stunden bei höchstens 20 Mbit\/s\.$/,
    );
    // Without the hint that it is not safe yet.
    expect(container).not.toHaveTextContent('noch nicht gesichert');
    const bar = container.querySelector('.pr')!;
    expect(bar).toHaveAttribute('aria-hidden', 'true');
    expect(text.nextElementSibling).toBe(bar);
    expect(bar.querySelector<HTMLElement>('.pr-fill')!.style.width).toMatch(/^38\.46\d*%$/);
  });

  it('says a paused first upload as the line says it, by the rhythm', () => {
    const paused = pair('first_upload_paused', { targetName: 'OneDrive', lastSuccessAt: null, upload });
    const withRhythm = render(<UploadStrip item={fotos([paused])} pair={paused} hasRhythm />);
    // Exact text: the total holds a protected space, which toHaveTextContent would only find on one side.
    expect(withRhythm.container.querySelector('.it-extra-text')!.textContent).toBe(
      t.overview.firstUploadPaused(shown.done, shown.total),
    );
    withRhythm.unmount();
    const byHand = render(<UploadStrip item={fotos([paused])} pair={paused} hasRhythm={false} />);
    expect(byHand.container.querySelector('.it-extra-text')!.textContent).toBe(
      t.overview.firstUploadPausedManual(shown.done, shown.total),
    );
  });

  it('says a first copy of a container in the words of a copy', () => {
    const copy = pair('first_upload', { targetName: 'OneDrive', lastSuccessAt: null, upload: { ...upload, remainingSeconds: null } });
    const item = containerItem('Nextcloud', { pairs: [copy], sizeBytes: 312 * GB });
    const { container } = render(<UploadStrip item={item} pair={copy} hasRhythm />);
    expect(container.querySelector('.it-extra-text')!.textContent).toBe(
      t.copy.firstCopy('OneDrive', shown.done, shown.total, null),
    );
  });

  it('shows an empty bar when the total is not known', () => {
    const one = pair('first_upload', { lastSuccessAt: null, upload: { ...upload, totalBytes: null } });
    const item = folderItem({ id: 'f1', name: 'Fotos', sizeBytes: null, targetIds: ['t1'], pairs: [one] });
    const { container } = render(<UploadStrip item={item} pair={one} hasRhythm />);
    expect(container.querySelector<HTMLElement>('.pr-fill')!.style.width).toBe('0%');
  });
});

describe('targetMarks (Etappe 17)', () => {
  it('names every target of an entry with the shape and the short words of its state, in the order of the pairs', () => {
    const states: [OverviewPair['state'], string, string][] = [
      ['ok', 'ok', 'in Ordnung'],
      ['waiting', 'off', 'noch kein Backup'],
      ['unreadable', 'warning', 'unvollständig'],
      ['overdue', 'warning', 'überfällig'],
      ['failed', 'error', 'fehlgeschlagen'],
      ['first_upload', 'run', 'läuft noch'],
      ['first_upload_paused', 'run', 'angehalten'],
      ['first_upload_stalled', 'warning', 'kommt nicht voran'],
      ['usb_missing', 'warning', 'USB-Platte fehlt'],
      ['never', 'warning', 'noch nie gesichert'],
      ['warning', 'warning', 'mit Warnungen'],
    ];
    const pairs = states.map(([state], index) => pair(state, { targetId: `t${index}`, targetName: `Ziel ${index}` }));
    const marks = targetMarks(fotos(pairs));
    expect(marks.label).toBe('Ziele');
    expect(marks.list).toEqual(
      states.map(([, kind, say], index) => ({ id: `t${index}`, name: `Ziel ${index}`, kind, say })),
    );
  });

  it('a switched-off entry names its targets without their states: an empty ring and „ausgeschaltet“', () => {
    const off = { ...fotos([pair('failed'), pair('ok', { targetId: 't2', targetName: 'Hetzner' })]), enabled: false };
    expect(targetMarks(off).list).toEqual([
      { id: 't1', name: 'Lokale Platte', kind: 'off', say: 'ausgeschaltet' },
      { id: 't2', name: 'Hetzner', kind: 'off', say: 'ausgeschaltet' },
    ]);
  });

  it('an entry without targets has an empty list', () => {
    expect(targetMarks(fotos([])).list).toEqual([]);
  });
});

describe('areaCount and hidden entries', () => {
  const off = (name: string, container: Parameters<typeof containerItem>[2] = {}) =>
    containerItem(name, { enabled: false, pairs: [] }, container);
  const dockerOf = (items: OverviewItem[]): OverviewArea => dockerArea(items);

  it('Docker: a hidden container is no part of the total, a switched-on one that is not hidden still is', () => {
    const count = areaCount(dockerOf([containerItem('A'), off('B'), off('C', { hidden: true }), off('D', { hidden: true })]));
    expect([count.backedUp, count.total, count.text]).toEqual([1, 2, t.overview.summary(1, 2)]);
  });

  it('Docker: with everything hidden there is nothing to count', () => {
    expect(areaCount(dockerOf([off('C', { hidden: true })]))).toEqual({ backedUp: 0, total: 0, text: '' });
  });

  it('VMs: a hidden VM is no part of the total', () => {
    const count = areaCount(vmArea({
      items: [vmItem({ name: 'A' }), vmItem({ name: 'B', enabled: false, pairs: [], vm: { state: 'off' } }),
        vmItem({ name: 'C', enabled: false, pairs: [], vm: { state: 'off', hidden: true } })],
    }));
    expect([count.backedUp, count.total, count.text]).toEqual([1, 2, t.vms.head(1, 2)]);
  });
});
