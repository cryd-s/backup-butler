import type { RunDetail, RunStep, RunSummary } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as renderDom, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, getRun, getRuns } from '../api.ts';
import { Log } from './Log.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getRuns: vi.fn(),
  getRun: vi.fn(),
}));

const EMPTY = 'Noch keine Läufe. Jedes Backup steht hier mit Ergebnis und Dauer.';
/** A value that is not known. */
const DASH = '\u2013';
/** The tests' now: the runs of 2026-12-01 are today. */
const NOW = new Date('2026-12-01T12:00:00');

let client: QueryClient;

/** The page as the app shows it: inside <main>, with a query client of its own. */
function render(ui: ReactElement) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderDom(
    <QueryClientProvider client={client}>
      <main>{ui}</main>
    </QueryClientProvider>,
  );
}

/** A finished backup; without `queuedAt` it was queued when it began. */
function run(partial: Partial<RunSummary> = {}): RunSummary {
  return {
    id: 'r1',
    kind: 'backup',
    trigger: 'manual',
    scope: { kind: 'all' },
    queuedAt: partial.startedAt ?? '2026-12-01T03:00:00',
    startedAt: '2026-12-01T03:00:00',
    finishedAt: '2026-12-01T03:01:40',
    result: 'ok',
    newBytes: 0,
    itemCount: 1,
    areas: ['folders'],
    scopeName: null,
    ...partial,
  };
}

function step(partial: Partial<RunStep> & Pick<RunStep, 'code'>): RunStep {
  return { at: '2026-12-01T03:00:01', itemName: 'Dokumente', level: 'info', data: {}, detail: null, ...partial };
}

function detail(summary: RunSummary, steps: RunStep[]): RunDetail {
  return { ...summary, steps };
}

const doneSteps = [
  step({ code: 'backup_started', at: '2026-12-01T03:00:01' }),
  step({
    code: 'backup_done',
    at: '2026-12-01T03:01:39',
    data: { newBytes: 1_200_000_000, files: 3412, durationSeconds: 98 },
  }),
];

const failedSteps = [
  step({ code: 'backup_started', itemName: 'Fotos' }),
  step({
    code: 'backup_failed',
    itemName: 'Fotos',
    level: 'error',
    data: { reason: 'repo_missing' },
    detail: 'Fatal: unable to open config file: <stat /mnt/ziel/config: no such file or directory>',
  }),
];

/** The row of a run, found by a text in it. */
async function rowWith(text: string): Promise<HTMLElement> {
  const row = (await screen.findByText(text)).closest('tr');
  if (row === null) throw new Error(`no row with ${text}`);
  return row;
}

/** The opened part of a run, found by the button that opens it. */
function detailsOf(toggle: HTMLElement): HTMLElement {
  const id = toggle.getAttribute('aria-controls');
  const details = id === null ? null : document.getElementById(id);
  if (details === null) throw new Error('run not open');
  return details;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.resetAllMocks();
  // Only the clock is fake, so today stays today.
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.mocked(getRuns).mockResolvedValue([]);
});

afterEach(() => {
  client.clear();
  vi.useRealTimers();
});

describe('Log', () => {
  it('keeps the empty text', async () => {
    render(<Log />);
    expect(screen.getByRole('heading', { level: 1, name: 'Protokoll' })).toBeInTheDocument();
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(getRuns).toHaveBeenCalledWith(undefined);
  });

  it('says that it loads until the runs are there', async () => {
    const answer = deferred<RunSummary[]>();
    vi.mocked(getRuns).mockReturnValue(answer.promise);
    render(<Log />);
    expect(screen.getByText('Lädt …')).toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
    answer.resolve([run()]);
    expect(await screen.findByText('In Ordnung')).toBeInTheDocument();
    expect(screen.queryByText('Lädt …')).not.toBeInTheDocument();
  });

  it('lists the runs with result, duration and new data', async () => {
    vi.mocked(getRuns).mockResolvedValue([
      run({ result: 'ok', startedAt: '2026-12-01T03:00:00', finishedAt: '2026-12-01T03:01:40', newBytes: 1_200_000_000 }),
    ]);
    render(<Log />);
    const row = (await screen.findByText('In Ordnung')).closest('tr')!;
    expect(row).toHaveTextContent('Von Hand');
    expect(row).toHaveTextContent('Ordner');
    expect(row).toHaveTextContent('1 min 40');
    expect(row).toHaveTextContent('1,2 GB');
    expect(row).toHaveTextContent('heute 03:00');
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
  });

  it('names the columns', async () => {
    vi.mocked(getRuns).mockResolvedValue([run()]);
    render(<Log />);
    await screen.findByText('In Ordnung');
    const headers = screen.getAllByRole('columnheader').map((header) => header.textContent);
    expect(headers).toEqual(['Zeitpunkt', 'Auslöser', 'Bereiche', 'Ergebnis', 'Dauer', 'Neu gesichert']);
  });

  it('the table states its roles on its elements', async () => {
    vi.mocked(getRuns).mockResolvedValue([run({ id: 'a' }), run({ id: 'b', startedAt: '2026-11-30T03:00:00' })]);
    vi.mocked(getRun).mockResolvedValue(detail(run({ id: 'a' }), [step({ code: 'backup_started' })]));
    render(<Log />);
    await screen.findAllByText('In Ordnung');
    await userEvent.click(screen.getAllByRole('button', { name: /03:00/ })[0]!);
    await screen.findByText('Dokumente: Backup begonnen');
    const table = screen.getByRole('table');
    // Not only the roles the browser gives them: the attribute stands on each element.
    expect(table).toHaveAttribute('role', 'table');
    for (const element of table.querySelectorAll('tr')) expect(element).toHaveAttribute('role', 'row');
    for (const element of table.querySelectorAll('th')) expect(element).toHaveAttribute('role', 'columnheader');
    for (const element of table.querySelectorAll('td')) expect(element).toHaveAttribute('role', 'cell');
    for (const element of table.querySelectorAll('thead, tbody')) expect(element).toHaveAttribute('role', 'rowgroup');
    expect(table.querySelectorAll('th')).toHaveLength(6);
    expect(screen.getAllByRole('row').length).toBe(1 + 2 + 1);
  });

  it('the result shows its shape before the word', async () => {
    const results: Array<[Partial<RunSummary>, string, string]> = [
      [{ result: 'ok' }, 'In Ordnung', 'ok'],
      [{ result: 'warning' }, 'Warnung', 'warning'],
      [{ result: 'error' }, 'Fehler', 'error'],
      [{ result: 'cancelled' }, 'Abgebrochen', 'off'],
      [{ result: 'interrupted' }, 'Unterbrochen', 'off'],
      [{ result: null, finishedAt: null }, 'läuft', 'run'],
      [{ result: null, startedAt: null, finishedAt: null }, 'wartet', 'off'],
    ];
    vi.mocked(getRuns).mockResolvedValue(results.map(([partial], index) => run({ id: `r${index}`, ...partial })));
    render(<Log />);
    for (const [, word, kind] of results) {
      const label = (await screen.findByText(word)).closest('.lg-result')!;
      const shape = label.querySelector('svg')!;
      expect(shape, word).toHaveAttribute('data-kind', kind);
      expect(shape).toHaveAttribute('aria-hidden', 'true');
      // The shape comes first, the word follows in the same element.
      expect(label.firstElementChild).toBe(shape);
      expect(label).toHaveTextContent(word);
    }
  });

  it('lists the newest first, as the server sends them', async () => {
    vi.mocked(getRuns).mockResolvedValue([
      run({ id: 'r2', startedAt: '2026-12-01T09:00:00', finishedAt: '2026-12-01T09:00:04' }),
      run({ id: 'r1', startedAt: '2026-11-30T03:00:00', finishedAt: '2026-11-30T03:00:04' }),
      run({ id: 'r0', startedAt: '2026-11-20T03:00:00', finishedAt: '2026-11-20T03:00:04' }),
    ]);
    render(<Log />);
    await screen.findByText('heute 09:00');
    const times = screen.getAllByRole('button', { expanded: false }).map((button) => button.textContent);
    expect(times).toEqual(['heute 09:00', 'gestern 03:00', '20.11. 03:00']);
  });

  it.each([
    ['ok', 'In Ordnung'],
    ['warning', 'Warnung'],
    ['error', 'Fehler'],
    ['cancelled', 'Abgebrochen'],
    ['interrupted', 'Unterbrochen'],
  ] as const)('says the result %s in words beside its dot', async (result, word) => {
    vi.mocked(getRuns).mockResolvedValue([run({ result })]);
    render(<Log />);
    const label = await screen.findByText(word);
    expect(label).toHaveClass(`lg-result-${result}`);
  });

  it('names who started a run and the areas it covered', async () => {
    vi.mocked(getRuns).mockResolvedValue([
      run({ id: 'r2', trigger: 'schedule', areas: ['folders', 'docker'], result: 'warning' }),
      run({ id: 'r1', trigger: 'manual', areas: [], result: 'ok' }),
    ]);
    render(<Log />);
    const scheduled = await rowWith('Warnung');
    expect(within(scheduled).getByText('Zeitplan')).toBeInTheDocument();
    expect(within(scheduled).getByText('Ordner, Docker')).toBeInTheDocument();
    const manual = await rowWith('In Ordnung');
    // By hand, for everything: the scope is part of the title.
    expect(within(manual).getByText('Von Hand · alles')).toBeInTheDocument();
    // A run without entries covered no area.
    expect(within(manual).getAllByText(DASH)).toHaveLength(1);
  });

  it('titles a run by trigger and scope', async () => {
    vi.mocked(getRuns).mockResolvedValue([
      run({ id: 'r5', trigger: 'schedule', scope: { kind: 'target', targetId: 't2' }, scopeName: 'Storage Box', startedAt: '2026-12-01T05:00:00' }),
      run({ id: 'r4', trigger: 'manual', scope: { kind: 'item', itemId: 'i1' }, scopeName: 'Fotos', startedAt: '2026-12-01T04:00:00' }),
      run({ id: 'r3', trigger: 'resume', scope: { kind: 'uploads' }, startedAt: '2026-12-01T03:30:00' }),
      // The folder is gone: only who started it, as before.
      run({ id: 'r2', trigger: 'manual', scope: { kind: 'item', itemId: 'weg' }, scopeName: null, startedAt: '2026-12-01T03:20:00' }),
      run({ id: 'r1', trigger: 'schedule', scope: { kind: 'all' }, startedAt: '2026-12-01T03:10:00' }),
    ]);
    render(<Log />);
    await screen.findByText('Zeitplan · Storage Box');
    expect(screen.getByText('Von Hand · Fotos')).toBeInTheDocument();
    expect(screen.getByText('Hochladen fortgesetzt')).toBeInTheDocument();
    expect(screen.getByText('Von Hand')).toBeInTheDocument();
    expect(screen.getByText('Zeitplan')).toBeInTheDocument();
  });

  // „Nur Ordner", „Nur Docker", „Nur VMs" beside „Jetzt sichern" (21.12.2026): the title names the kind.
  it('titles a run of one kind alone with that kind', async () => {
    vi.mocked(getRuns).mockResolvedValue([
      run({ id: 'r5', trigger: 'manual', scope: { kind: 'area', area: 'folders' }, startedAt: '2026-12-01T05:00:00' }),
      run({ id: 'r4', trigger: 'manual', scope: { kind: 'area', area: 'docker' }, startedAt: '2026-12-01T04:00:00' }),
      run({ id: 'r3', trigger: 'manual', scope: { kind: 'area', area: 'vms' }, startedAt: '2026-12-01T03:00:00' }),
      run({ id: 'r2', trigger: 'schedule', scope: { kind: 'area', area: 'folders' }, startedAt: '2026-12-01T02:00:00' }),
      // A kind only a newer server knows: only who started it.
      run({ id: 'r1', trigger: 'manual', scope: { kind: 'area', area: 'neu' } as never, startedAt: '2026-12-01T01:00:00' }),
    ]);
    render(<Log />);
    await screen.findByText('Von Hand · Ordner');
    expect(screen.getByText('Von Hand · Docker')).toBeInTheDocument();
    expect(screen.getByText('Von Hand · VMs')).toBeInTheDocument();
    expect(screen.getByText('Zeitplan · Ordner')).toBeInTheDocument();
    expect(screen.getByText('Von Hand')).toBeInTheDocument();
  });

  it('shows a running backup as running', async () => {
    vi.mocked(getRuns).mockResolvedValue([run({ result: null, finishedAt: null, areas: [] })]);
    render(<Log />);
    const row = await rowWith('läuft');
    expect(row).toHaveTextContent('heute 03:00');
    // No duration, no amount and no area yet.
    expect(within(row).getAllByText(DASH)).toHaveLength(3);
    expect(within(row).getByText('läuft')).toHaveClass('lg-result-running');
  });

  it('shows a run that waits for its turn as waiting', async () => {
    vi.mocked(getRuns).mockResolvedValue([
      run({ queuedAt: '2026-12-01T03:00:00', startedAt: null, finishedAt: null, result: null, areas: [] }),
    ]);
    render(<Log />);
    const row = await rowWith('wartet');
    expect(row).toHaveTextContent('heute 03:00');
    expect(within(row).getAllByText(DASH)).toHaveLength(3);
    expect(within(row).getByText('wartet')).toHaveClass('lg-result-waiting');
    expect(within(row).queryByText('läuft')).not.toBeInTheDocument();
  });

  it('shows an interrupted run at its start, without a duration', async () => {
    vi.mocked(getRuns).mockResolvedValue([
      run({
        queuedAt: '2026-12-01T02:00:00',
        startedAt: '2026-12-01T02:10:00',
        finishedAt: '2026-12-01T02:11:40',
        result: 'interrupted',
        newBytes: 1_200_000_000,
      }),
    ]);
    render(<Log />);
    const row = await rowWith('Unterbrochen');
    expect(row).toHaveTextContent('heute 02:10');
    expect(row).not.toHaveTextContent('heute 02:00');
    // Its end is only its last step: how long it really worked is not known.
    expect(row).not.toHaveTextContent('1 min 40');
    expect(within(row).getAllByText(DASH)).toHaveLength(1);
    expect(row).toHaveTextContent('1,2 GB');
  });

  it('names a deletion of backups in place of who started it', async () => {
    vi.mocked(getRuns).mockResolvedValue([run({ kind: 'delete', trigger: 'manual' })]);
    render(<Log />);
    const row = await rowWith('In Ordnung');
    expect(within(row).getByText('Backups löschen')).toBeInTheDocument();
    expect(within(row).queryByText('Von Hand')).not.toBeInTheDocument();
  });

  it('names a clean-up of a target in place of who started it', async () => {
    vi.mocked(getRuns).mockResolvedValue([run({ kind: 'prune', trigger: 'manual', areas: [] })]);
    render(<Log />);
    const row = await rowWith('In Ordnung');
    expect(row.querySelector('.lg-trigger')).toHaveTextContent(/^Aufräumen$/);
    expect(within(row).queryByText('Von Hand')).not.toBeInTheDocument();
  });

  it('titles restores and downloads with the folder', async () => {
    vi.mocked(getRuns).mockResolvedValue([
      run({ id: 'r4', kind: 'restore', scope: { kind: 'item', itemId: 'i1' }, scopeName: 'Dokumente', startedAt: '2026-12-01T05:00:00' }),
      run({ id: 'r3', kind: 'restore', scope: { kind: 'item', itemId: 'weg' }, scopeName: null, startedAt: '2026-12-01T04:00:00' }),
      run({ id: 'r2', kind: 'download', scope: { kind: 'item', itemId: 'i1' }, scopeName: 'Meine Bilder 2024', startedAt: '2026-12-01T03:30:00' }),
      run({ id: 'r1', kind: 'download', scope: { kind: 'item', itemId: 'weg' }, scopeName: null, startedAt: '2026-12-01T03:20:00' }),
    ]);
    render(<Log />);
    await screen.findByText('Wiederherstellen · Dokumente');
    const titles = [...document.querySelectorAll('.lg-trigger')].map((cell) => cell.textContent);
    expect(titles).toEqual(['Wiederherstellen · Dokumente', 'Wiederherstellen', 'Herunterladen · Meine Bilder 2024', 'Herunterladen']);
  });

  it('titles a state deletion \u201eStände löschen", never \u201eBackups löschen"', async () => {
    vi.mocked(getRuns).mockResolvedValue([
      run({ id: 'r2', kind: 'delete_states', scope: { kind: 'item', itemId: 'i1' }, scopeName: 'Meine Bilder 2024', startedAt: '2026-12-01T05:00:00' }),
      run({ id: 'r1', kind: 'delete_states', scope: { kind: 'item', itemId: 'weg' }, scopeName: null, startedAt: '2026-12-01T04:00:00' }),
    ]);
    render(<Log />);
    await screen.findByText('Stände löschen · Meine Bilder 2024');
    const titles = [...document.querySelectorAll('.lg-trigger')].map((cell) => cell.textContent);
    expect(titles).toEqual(['Stände löschen · Meine Bilder 2024', 'Stände löschen']);
    expect(screen.queryByText(/Backups löschen/)).not.toBeInTheDocument();
  });

  it('a recovery run is titled Wiederanlauf with area Docker', async () => {
    vi.mocked(getRuns).mockResolvedValue([run({ kind: 'recovery', trigger: 'schedule', areas: ['docker'] })]);
    render(<Log />);
    await screen.findByText('Wiederanlauf');
    expect(document.querySelector('.lg-trigger')?.textContent).toBe('Wiederanlauf');
    expect(document.querySelector('.lg-areas')?.textContent).toBe('Docker');
  });

  it('tells the steps of a restore by the kind of the run', async () => {
    const restore = run({ kind: 'restore', scope: { kind: 'item', itemId: 'i1' }, scopeName: 'Dokumente', result: 'cancelled' });
    vi.mocked(getRuns).mockResolvedValue([restore]);
    vi.mocked(getRun).mockResolvedValue(
      detail(restore, [step({ code: 'cancelled', level: 'warning', data: { destination: '/mnt/user/Dokumente' } })]),
    );
    render(<Log />);
    await userEvent.click(await screen.findByRole('button', { name: 'heute 03:00' }));
    expect(
      await screen.findByText(
        'Dokumente: Abgebrochen. Was schon zurückgeholt war, liegt in /mnt/user/Dokumente. Die Datei, an der die App gerade schrieb, kann unvollständig sein.',
      ),
    ).toBeInTheDocument();
  });

  // M10 (final review).
  it('says that nothing came back for a restore interrupted before it began, and points to its first line otherwise', async () => {
    const restore = run({ kind: 'restore', scope: { kind: 'item', itemId: 'i1' }, scopeName: 'Dokumente', result: 'interrupted' });
    vi.mocked(getRuns).mockResolvedValue([restore]);
    const stopped = step({ code: 'interrupted', itemName: null, level: 'warning', data: {} });
    vi.mocked(getRun).mockResolvedValue(detail(restore, [stopped]));
    const first = render(<Log />);
    await userEvent.click(await screen.findByRole('button', { name: 'heute 03:00' }));
    expect(await screen.findByText('Unterbrochen, weil die App angehalten oder neu gestartet wurde. Es wurde nichts zurückgeholt.')).toBeInTheDocument();
    first.unmount();

    const started = step({
      code: 'restore_started', itemName: 'Dokumente', level: 'info',
      data: { targetName: 'Lokale Platte', stateTime: '2026-11-28T03:12:00', destination: '/mnt/user/Dokumente', mode: 'keep', count: 0, whole: 1 },
    });
    vi.mocked(getRun).mockResolvedValue(detail(restore, [started, stopped]));
    render(<Log />);
    await userEvent.click(await screen.findByRole('button', { name: 'heute 03:00' }));
    expect(await screen.findByText(/den die Zeile zum Beginn nennt/)).toBeInTheDocument();
    expect(screen.queryByText(/nichts zurückgeholt/)).not.toBeInTheDocument();
  });

  it('says what an interrupted clean-up leaves', async () => {
    const cleanUp = run({ kind: 'prune', trigger: 'manual', result: 'interrupted', areas: [] });
    vi.mocked(getRuns).mockResolvedValue([cleanUp]);
    vi.mocked(getRun).mockResolvedValue(
      detail(cleanUp, [{ at: '2026-12-01T03:00:05', itemName: null, level: 'warning', code: 'interrupted', data: {}, detail: null }]),
    );
    render(<Log />);
    await userEvent.click(await screen.findByRole('button', { name: 'heute 03:00' }));
    expect(
      await screen.findByText(
        'Das Aufräumen wurde unterbrochen, weil die App angehalten oder neu gestartet wurde. Die Backups sind vollständig; das nächste Aufräumen holt es nach.',
      ),
    ).toBeInTheDocument();
  });

  it('says what an interrupted deletion leaves', async () => {
    const deletion = run({ kind: 'delete', trigger: 'manual', result: 'interrupted' });
    vi.mocked(getRuns).mockResolvedValue([deletion]);
    vi.mocked(getRun).mockResolvedValue(
      detail(deletion, [{ at: '2026-12-01T03:00:05', itemName: null, level: 'warning', code: 'interrupted', data: {}, detail: null }]),
    );
    render(<Log />);
    await userEvent.click(await screen.findByRole('button', { name: 'heute 03:00' }));
    expect(
      await screen.findByText(
        'Das Löschen wurde unterbrochen, weil die App angehalten oder neu gestartet wurde. Ein Teil der Stände kann schon gelöscht sein. Der Ordner wurde nicht entfernt.',
      ),
    ).toBeInTheDocument();
  });

  it('opens a run and shows its steps', async () => {
    vi.mocked(getRuns).mockResolvedValue([run({ newBytes: 1_200_000_000 })]);
    vi.mocked(getRun).mockResolvedValue(detail(run({ newBytes: 1_200_000_000 }), doneSteps));
    render(<Log />);
    const toggle = await screen.findByRole('button', { name: 'heute 03:00' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveAttribute('aria-controls');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(getRun).toHaveBeenCalledWith('r1');
    const details = detailsOf(toggle);
    expect(await within(details).findByText('Dokumente: Backup begonnen')).toBeInTheDocument();
    expect(within(details).getByText('Dokumente: 1,2 GB neu gesichert, 3412 Dateien, 1 min 38')).toBeInTheDocument();
    expect(within(details).getByText('03:00:01')).toBeInTheDocument();
    expect(within(details).getByText('03:01:39')).toBeInTheDocument();
    // Nothing technical to show here.
    expect(within(details).queryByRole('button', { name: 'Technische Details' })).not.toBeInTheDocument();

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Dokumente: Backup begonnen')).not.toBeInTheDocument();
  });

  it('keeps several runs open at once', async () => {
    const good = run({ id: 'r2', startedAt: '2026-12-01T09:00:00', finishedAt: '2026-12-01T09:01:40' });
    const bad = run({ id: 'r1', result: 'error' });
    vi.mocked(getRuns).mockResolvedValue([good, bad]);
    vi.mocked(getRun).mockImplementation((id) =>
      Promise.resolve(id === 'r2' ? detail(good, doneSteps) : detail(bad, failedSteps)),
    );
    render(<Log />);
    const first = await screen.findByRole('button', { name: 'heute 09:00' });
    const second = screen.getByRole('button', { name: 'heute 03:00' });
    await userEvent.click(first);
    await userEvent.click(second);
    expect(await within(detailsOf(first)).findByText('Dokumente: Backup begonnen')).toBeInTheDocument();
    expect(
      await within(detailsOf(second)).findByText('Fotos: Backup fehlgeschlagen. Am Ziel liegt kein Backup mehr.'),
    ).toBeInTheDocument();
    expect(detailsOf(first).id).not.toBe(detailsOf(second).id);
  });

  it('gives a step the class of its level', async () => {
    vi.mocked(getRuns).mockResolvedValue([run({ result: 'warning' })]);
    vi.mocked(getRun).mockResolvedValue(
      detail(run({ result: 'warning' }), [
        step({ code: 'backup_started' }),
        step({ code: 'file_unreadable', level: 'warning', data: { path: '/mnt/user/Dokumente/a.pdf' } }),
        step({ code: 'backup_failed', level: 'error', data: { reason: 'locked' } }),
      ]),
    );
    render(<Log />);
    await userEvent.click(await screen.findByRole('button', { name: 'heute 03:00' }));
    const started = (await screen.findByText('Dokumente: Backup begonnen')).closest('li')!;
    const unreadable = screen.getByText('Dokumente: Datei nicht lesbar: /mnt/user/Dokumente/a.pdf').closest('li')!;
    const failed = screen.getByText('Dokumente: Backup fehlgeschlagen. Das Ziel ist gesperrt.').closest('li')!;
    expect(started).toHaveClass('lg-step-info');
    expect(unreadable).toHaveClass('lg-step-warning');
    expect(failed).toHaveClass('lg-step-error');
  });

  it('each step shows the info, warning or error shape', async () => {
    vi.mocked(getRuns).mockResolvedValue([run({ result: 'warning' })]);
    vi.mocked(getRun).mockResolvedValue(
      detail(run({ result: 'warning' }), [
        step({ code: 'backup_started' }),
        step({ code: 'file_unreadable', level: 'warning', data: { path: '/mnt/user/Dokumente/a.pdf' } }),
        step({ code: 'backup_failed', level: 'error', data: { reason: 'locked' } }),
      ]),
    );
    render(<Log />);
    await userEvent.click(await screen.findByRole('button', { name: 'heute 03:00' }));
    const started = (await screen.findByText('Dokumente: Backup begonnen')).closest('li')!;
    const unreadable = screen.getByText('Dokumente: Datei nicht lesbar: /mnt/user/Dokumente/a.pdf').closest('li')!;
    const failed = screen.getByText('Dokumente: Backup fehlgeschlagen. Das Ziel ist gesperrt.').closest('li')!;
    expect(started.querySelector('svg')).toHaveAttribute('data-kind', 'info');
    expect(unreadable.querySelector('svg')).toHaveAttribute('data-kind', 'warning');
    expect(failed.querySelector('svg')).toHaveAttribute('data-kind', 'error');
    for (const item of [started, unreadable, failed]) expect(item.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('hides the technical details until asked', async () => {
    const failed = run({ result: 'error' });
    vi.mocked(getRuns).mockResolvedValue([failed]);
    vi.mocked(getRun).mockResolvedValue(detail(failed, failedSteps));
    render(<Log />);
    await userEvent.click(await screen.findByRole('button', { name: 'heute 03:00' }));
    const button = await screen.findByRole('button', { name: 'Technische Details' });
    expect(screen.queryByText(/Fatal/)).not.toBeInTheDocument();
    expect(button).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(screen.getByRole('button', { name: 'Technische Details' }));
    expect(screen.getByText(/Fatal/)).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const box = document.getElementById(button.getAttribute('aria-controls') ?? '');
    expect(box).toHaveTextContent('Fatal: unable to open config file');

    await userEvent.click(button);
    expect(screen.queryByText(/Fatal/)).not.toBeInTheDocument();
  });

  it('shows the technical details as plain text, never as markup', async () => {
    const failed = run({ result: 'error' });
    const text = 'Fatal: <b>kaputt</b> & <img src=x onerror=alert(1)>\n  zweite Zeile';
    vi.mocked(getRuns).mockResolvedValue([failed]);
    vi.mocked(getRun).mockResolvedValue(
      detail(failed, [step({ code: 'backup_failed', level: 'error', data: { reason: 'other' }, detail: text })]),
    );
    render(<Log />);
    await userEvent.click(await screen.findByRole('button', { name: 'heute 03:00' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Technische Details' }));
    const box = screen.getByText(/Fatal/);
    expect(box.textContent).toBe(text);
    expect(box.querySelector('b, img')).toBeNull();
  });

  it('says that the steps load, and offers to try again when they do not', async () => {
    const answer = deferred<RunDetail>();
    vi.mocked(getRuns).mockResolvedValue([run()]);
    vi.mocked(getRun).mockReturnValueOnce(answer.promise);
    render(<Log />);
    const toggle = await screen.findByRole('button', { name: 'heute 03:00' });
    await userEvent.click(toggle);
    expect(within(detailsOf(toggle)).getByText('Lädt …')).toBeInTheDocument();

    answer.reject(new ApiFailure(500, 'internal_error'));
    const alert = await within(detailsOf(toggle)).findByRole('alert');
    expect(within(detailsOf(toggle)).queryByText('Lädt …')).not.toBeInTheDocument();
    expect(alert).toHaveTextContent('Das hat nicht geklappt. Im Log des Containers steht mehr.');

    vi.mocked(getRun).mockResolvedValue(detail(run(), doneSteps));
    await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));
    expect(await within(detailsOf(toggle)).findByText('Dokumente: Backup begonnen')).toBeInTheDocument();
  });

  it('offers to try again when the list does not load', async () => {
    vi.mocked(getRuns).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    render(<Log />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    vi.mocked(getRuns).mockResolvedValue([run()]);
    await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByText('In Ordnung')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('loads older runs', async () => {
    const page = Array.from({ length: 50 }, (_, index) => {
      const queuedAt = Date.UTC(2026, 11, 1, 10, 0) - index * 3_600_000;
      return run({
        id: `n${index}`,
        queuedAt: new Date(queuedAt).toISOString(),
        // Began later than it was queued: the page goes on from the queue time.
        startedAt: new Date(queuedAt + 600_000).toISOString(),
        finishedAt: null,
        result: 'ok',
      });
    });
    const older = run({ id: 'o1', startedAt: '2026-11-01T03:00:00', finishedAt: '2026-11-01T03:00:04', result: 'error' });
    vi.mocked(getRuns).mockResolvedValueOnce(page).mockResolvedValueOnce([older]);
    render(<Log />);
    const more = await screen.findByRole('button', { name: 'Ältere anzeigen' });
    expect(screen.getAllByText('In Ordnung')).toHaveLength(50);

    await userEvent.click(more);
    expect(getRuns).toHaveBeenLastCalledWith(page[49]!.queuedAt);
    const olderRow = await rowWith('Fehler');
    const lastOfFirstPage = screen.getAllByText('In Ordnung').at(-1)!.closest('tr')!;
    expect(lastOfFirstPage.compareDocumentPosition(olderRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Fewer than 50 came: there is nothing older.
    expect(screen.queryByRole('button', { name: 'Ältere anzeigen' })).not.toBeInTheDocument();
  });

  it('offers no older runs when fewer than 50 came', async () => {
    vi.mocked(getRuns).mockResolvedValue(Array.from({ length: 49 }, (_, index) => run({ id: `n${index}` })));
    render(<Log />);
    await screen.findAllByText('In Ordnung');
    expect(screen.queryByRole('button', { name: 'Ältere anzeigen' })).not.toBeInTheDocument();
  });

  it('loads everything again when the server says the runs changed', async () => {
    vi.mocked(getRuns).mockResolvedValue([run({ result: null, finishedAt: null })]);
    vi.mocked(getRun).mockResolvedValue(detail(run({ result: null, finishedAt: null }), doneSteps.slice(0, 1)));
    render(<Log />);
    await userEvent.click(await screen.findByRole('button', { name: 'heute 03:00' }));
    await screen.findByText('Dokumente: Backup begonnen');

    vi.mocked(getRuns).mockResolvedValue([run()]);
    vi.mocked(getRun).mockResolvedValue(detail(run(), doneSteps));
    // What the live stream does on a change of the runs.
    await act(() => client.invalidateQueries({ queryKey: ['runs'] }));
    expect(await screen.findByText('In Ordnung')).toBeInTheDocument();
    expect(await screen.findByText('Dokumente: 1,2 GB neu gesichert, 3412 Dateien, 1 min 38')).toBeInTheDocument();
  });

  it('asks for the steps of an open running backup every 5 seconds until it ends', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const running = run({ result: null, finishedAt: null });
    vi.mocked(getRuns).mockResolvedValue([running]);
    vi.mocked(getRun).mockResolvedValue(detail(running, doneSteps.slice(0, 1)));
    render(<Log />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole('button', { name: 'heute 03:00' }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText('Dokumente: Backup begonnen')).toBeInTheDocument();
    expect(getRun).toHaveBeenCalledTimes(1);

    vi.mocked(getRun).mockResolvedValue(detail(run(), doneSteps));
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(getRun).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    // The answer and the render it brings need a few more turns of the fake clock.
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(getRun).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Dokumente: 1,2 GB neu gesichert, 3412 Dateien, 1 min 38')).toBeInTheDocument();

    // Ended: no more asking.
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(getRun).toHaveBeenCalledTimes(2);
  });

  it('does not ask again for the steps of a finished run', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.mocked(getRuns).mockResolvedValue([run()]);
    vi.mocked(getRun).mockResolvedValue(detail(run(), doneSteps));
    render(<Log />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole('button', { name: 'heute 03:00' }));
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(getRun).toHaveBeenCalledTimes(1);
  });

  it('can be used with the keyboard', async () => {
    const failed = run({ result: 'error' });
    vi.mocked(getRuns).mockResolvedValue([failed]);
    vi.mocked(getRun).mockResolvedValue(detail(failed, failedSteps));
    render(<Log />);
    const toggle = await screen.findByRole('button', { name: 'heute 03:00' });
    await userEvent.tab();
    expect(toggle).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    const details = await screen.findByRole('button', { name: 'Technische Details' });
    await userEvent.tab();
    expect(details).toHaveFocus();
    await userEvent.keyboard(' ');
    await waitFor(() => expect(details).toHaveAttribute('aria-expanded', 'true'));
  });
});

describe('Log: the steps of a copy', () => {
  it('a run with copy steps shows their sentences and the detail only when given', async () => {
    const names = { sourceName: 'Platte', targetName: 'Google Drive', targetKind: 'gdrive' };
    const copyRun = run({ result: 'error', areas: ['docker'] });
    vi.mocked(getRuns).mockResolvedValue([copyRun]);
    vi.mocked(getRun).mockResolvedValue(detail(copyRun, [
      step({ code: 'copy_done', itemName: 'Home Assistant', data: { ...names, stateTime: '2026-12-01T02:00:00', durationSeconds: 90 } }),
      step({
        code: 'copy_failed', itemName: 'Nextcloud', level: 'error', data: { ...names, reason: 'locked', stateTime: null },
        detail: 'Fatal: repository is already locked',
      }),
    ]));
    render(<Log />);
    fireEvent.click(await screen.findByRole('button', { name: /03:00/ }));
    expect(await screen.findByText(/Home Assistant: Stand vom .* von Platte nach Google Drive kopiert \(1 min 30\)\./)).toBeInTheDocument();
    expect(screen.getByText(/Nextcloud: Kopie von Platte nach Google Drive gescheitert: ein Ziel ist gesperrt\. Google Drive hat noch keinen Stand\./)).toBeInTheDocument();
    // Only the failed step has a detail, so only one button for it.
    expect(screen.getAllByRole('button', { name: 'Technische Details' })).toHaveLength(1);
    expect(screen.queryByText(/undefined|NaN/)).toBeNull();
  });
});
