import type { EntriesResponse, EntryView, FormerFolder, LiveRun, RestoreFolder, SearchResponse, StateRoot, StateView, TargetView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, getDefaultNormalizer, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatBytes } from '../format.ts';
import { programHost } from '../program/host.ts';
import { errorText, t } from '../strings.ts';
import { downloadUrl } from './api.ts';
import { APP_HOST, type RestoreHost, RestoreHostContext } from './host.tsx';
import { FORMER_ENTRIES, type PickContext, RestoreView } from './RestoreView.tsx';

// The server as the page meets it: fetch answers by method and path (with its query), as MSW would. Every read goes
// through the real client of the restore (api.ts), so the URLs are the ones the server serves.

vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));
/** What the live stream shows; none by default. */
let streamRun: LiveRun | null = null;
vi.mock('../events.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../events.ts')>()),
  useLiveRun: () => streamRun,
}));

type Answer = { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
/** Answers by "METHOD /path?query"; a function gets the URL. */
let answers: Map<string, Answer | (() => Answer)>;
const calls: string[] = [];
/** The signal each request was sent with, by its key. */
const signals = new Map<string, AbortSignal | undefined>();
const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
  const key = `${init?.method ?? 'GET'} ${input}`;
  calls.push(key);
  signals.set(key, init?.signal ?? undefined);
  const found = answers.get(key);
  if (found === undefined) return new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 });
  const answer = await (typeof found === 'function' ? found() : found);
  return new Response(JSON.stringify(answer.body), { status: answer.status });
});

const ok = (body: unknown): Answer => ({ status: 200, body });
const refused = (status: number, code: string): Answer => ({ status, body: { error: { code } } });

function later() {
  let resolve!: (answer: { status: number; body: unknown }) => void;
  const promise = new Promise<{ status: number; body: unknown }>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const S1 = '1'.repeat(64);
const S2 = '2'.repeat(64);
const GB = 1_000_000_000;

/** Today 03:12 in local time. */
function today(hours: number, minutes: number): string {
  const day = new Date();
  day.setHours(hours, minutes, 0, 0);
  return day.toISOString();
}

const folders: RestoreFolder[] = [
  {
    itemId: 'i1', name: 'Dokumente', path: '/mnt/user/Dokumente', enabled: true,
    targets: [
      { id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true },
      { id: 't2', name: 'Storage Box', kind: 'storagebox', ticked: true },
    ],
  },
  { itemId: 'i2', name: 'Fotos', path: '/mnt/user/Fotos', enabled: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }] },
];

function stateView(id: string, time: string, partial: Partial<StateView> = {}): StateView {
  return { id, time, sizeBytes: 48.2 * GB, addedBytes: 120_000_000, files: 100, newest: false, leavesSoon: false, ...partial };
}

/** 23 states, the newest of today; sent oldest first, as the page must not rely on the order. */
const states: StateView[] = [
  ...Array.from({ length: 21 }, (_, index) => stateView(String(index + 3).padStart(64, 'a'), `2026-10-${String(index + 1).padStart(2, '0')}T03:12:00`)),
  stateView(S2, '2026-11-28T03:12:00', { sizeBytes: 47.9 * GB }),
  stateView(S1, today(3, 12), { newest: true }),
];

const file = (name: string, partial: Partial<EntryView> = {}): EntryView => ({ name, type: 'file', size: 1_200_000, mtime: '2026-03-12T10:00:00', ...partial });
const dirEntry = (name: string): EntryView => ({ name, type: 'dir', size: null, mtime: '2026-03-12T10:00:00' });

const BASE = (target: string, item: string) => `/api/restore/targets/${target}/folders/${item}`;
const entriesKey = (state: string, path: string, offset = 0) =>
  `GET ${BASE('t1', 'i1')}/states/${state}/entries?path=${encodeURIComponent(path)}&offset=${offset}`;
const page = (entries: EntryView[], total = entries.length, truncated = false, path = '/'): EntriesResponse => ({ path, entries, total, truncated });

const root = page([dirEntry('Verträge'), file('Mietvertrag.pdf'), file('Stromvertrag-2026.pdf', { size: 340_000 })]);

let client: QueryClient;
let picks: PickContext[];

function show(extra: { pickAction?: boolean } = {}) {
  client = new QueryClient();
  picks = [];
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <main>
          <RestoreView
            formerFolders
            pickAction={extra.pickAction === true ? (ctx) => {
              picks.push(ctx);
              return <span>pick-action</span>;
            } : undefined}
          />
        </main>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const select = (name: string) => screen.getByRole('combobox', { name });
const selected = (name: string) => (select(name) as HTMLSelectElement).selectedOptions[0]?.textContent;

beforeEach(() => {
  calls.length = 0;
  signals.clear();
  streamRun = null;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  answers = new Map<string, Answer | (() => Answer)>([
    ['GET /api/restore/folders', ok(folders)],
    [`GET ${BASE('t1', 'i1')}/states`, ok({ states })],
    [entriesKey(S1, '/'), ok(root)],
    [entriesKey(S2, '/'), ok(root)],
  ]);
});

afterEach(() => {
  client.clear();
  vi.unstubAllGlobals();
});

describe('RestoreView', () => {
  it('lists the folders, the targets in the house first and the states newest first', async () => {
    show();
    expect(await screen.findByRole('combobox', { name: 'Stand' })).toBeInTheDocument();
    expect([...(select('Was') as HTMLSelectElement).options].map((one) => one.textContent)).toEqual(['Dokumente', 'Fotos', 'Entfernte Einträge \u2026']);
    expect(selected('Was')).toBe('Dokumente');
    expect([...(select('Von') as HTMLSelectElement).options].map((one) => one.textContent)).toEqual(['Lokale Platte', 'Storage Box']);
    expect(selected('Von')).toBe('Lokale Platte');
    const options = [...(select('Stand') as HTMLSelectElement).options].map((one) => one.textContent);
    expect(options[0]).toBe('Heute 03:12 · 48,2 GB');
    expect(options[1]).toBe('Sa 28.11.2026 03:12 · 47,9 GB');
    expect(options).toHaveLength(23);
    expect(selected('Stand')).toBe('Heute 03:12 · 48,2 GB');
  });

  it('shows the line under the state', async () => {
    show();
    expect(await screen.findByText('48,2 GB · 120 MB neu dazu · einer von 23 Ständen in Lokale Platte')).toBeInTheDocument();
  });

  it('says that a folder has no state in a target, and that a folder has no backup yet', async () => {
    answers.set(`GET ${BASE('t1', 'i1')}/states`, ok({ states: [] }));
    answers.set('GET /api/restore/folders', ok([{ ...folders[0]!, targets: [folders[0]!.targets[0]!] }, { ...folders[1]!, targets: [] }]));
    show();
    expect(await screen.findByText('Davon gibt es in diesem Ziel noch keinen Stand.')).toBeInTheDocument();
    await userEvent.selectOptions(select('Was'), 'Fotos');
    expect(await screen.findByText('Davon gibt es noch kein Backup.')).toBeInTheDocument();
  });

  it('opens a folder, shows the trail and pages by 500', async () => {
    const many = Array.from({ length: 500 }, (_, index) => file(`v${String(index).padStart(4, '0')}.pdf`));
    const rest = Array.from({ length: 500 }, (_, index) => file(`w${String(index).padStart(4, '0')}.pdf`));
    answers.set(entriesKey(S1, '/Verträge'), ok(page(many, 1200, false, '/Verträge')));
    answers.set(entriesKey(S1, '/Verträge', 500), ok(page(rest, 1200, false, '/Verträge')));
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Verträge' }));
    expect(await screen.findByText('v0000.pdf')).toBeInTheDocument();
    const trail = screen.getByText('Verträge', { selector: '[aria-current="location"]' }).closest('ol');
    expect(trail).toHaveTextContent('Dokumente\u203aVerträge');
    expect(within(trail!).getByRole('button', { name: 'Dokumente' })).toBeInTheDocument();
    expect(screen.queryByText('w0000.pdf')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Weitere 500 zeigen' }));
    expect(await screen.findByText('w0000.pdf')).toBeInTheDocument();
    expect(calls).toContain(entriesKey(S1, '/Verträge', 500));
    // Back up through the trail.
    await userEvent.click(within(trail!).getByRole('button', { name: 'Dokumente' }));
    expect(await screen.findByText('Mietvertrag.pdf')).toBeInTheDocument();
  });

  // Etappe 13 (B3): a state never changes; a folder the page left ends its read.
  it('reads a folder once and sends its read with the signal of the query', async () => {
    answers.set(entriesKey(S1, '/Verträge'), ok(page([file('x.pdf')], 1, false, '/Verträge')));
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Verträge' }));
    expect(await screen.findByText('x.pdf')).toBeInTheDocument();
    expect(signals.get(entriesKey(S1, '/Verträge'))).toBeInstanceOf(AbortSignal);
    const trail = screen.getByText('Verträge', { selector: '[aria-current="location"]' }).closest('ol');
    await userEvent.click(within(trail!).getByRole('button', { name: 'Dokumente' }));
    expect(await screen.findByText('Mietvertrag.pdf')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Verträge' }));
    expect(await screen.findByText('x.pdf')).toBeInTheDocument();
    await userEvent.click(within(screen.getByText('Verträge', { selector: '[aria-current="location"]' }).closest('ol')!).getByRole('button', { name: 'Dokumente' }));
    expect(await screen.findByText('Mietvertrag.pdf')).toBeInTheDocument();
    expect(calls.filter((call) => call === entriesKey(S1, '/'))).toHaveLength(1);
    expect(calls.filter((call) => call === entriesKey(S1, '/Verträge'))).toHaveLength(1);
  });

  it('says when a folder has very many entries', async () => {
    answers.set(entriesKey(S1, '/'), ok(page([file('a.pdf')], 20_000, true)));
    show();
    expect(await screen.findByText('Dieser Ordner hat sehr viele Einträge. Die Liste zeigt die ersten 20 000; nutze die Suche.')).toBeInTheDocument();
  });

  it('shows a folder, a file with its size and day, and a link in words', async () => {
    answers.set(entriesKey(S1, '/'), ok(page([dirEntry('Versicherungen'), file('Mietvertrag.pdf'), { name: 'kurz', type: 'link', size: null, mtime: null }])));
    show();
    const row = (await screen.findByText('Mietvertrag.pdf')).closest('li')!;
    expect(row).toHaveTextContent('1,2 MB');
    expect(row).toHaveTextContent('geändert 12.03.2026');
    expect(screen.getByRole('button', { name: 'Versicherungen' }).closest('li')).toHaveTextContent('Ordner');
    expect(screen.getByText('kurz').closest('li')).toHaveTextContent('Verknüpfung');
  });

  it('searches from three characters only, and once after typing stops', async () => {
    const hits: SearchResponse = {
      matches: [
        { path: '/Verträge/Mietvertrag.pdf', type: 'file', size: 1_200_000, mtime: '2026-03-12T10:00:00' },
        { path: '/Verträge/alt/Mietvertrag-2019.pdf', type: 'file', size: 900_000, mtime: '2019-05-01T10:00:00' },
        { path: '/Scans/Mietkaution.jpg', type: 'file', size: 2_400_000, mtime: '2021-06-03T10:00:00' },
      ],
      truncated: false,
    };
    answers.set(`GET ${BASE('t1', 'i1')}/states/${S2}/search?q=miet`, ok(hits));
    answers.set(`GET ${BASE('t1', 'i1')}/states/${S2}/search?q=Vertrag`, ok({ matches: hits.matches.slice(0, 1), truncated: true }));
    show();
    await screen.findByRole('combobox', { name: 'Stand' });
    await userEvent.selectOptions(select('Stand'), S2);
    const field = screen.getByRole('searchbox', { name: 'Suchen in diesem Stand' });
    expect(field).toHaveAttribute('maxLength', '200');
    await userEvent.type(field, 'mi');
    expect(screen.getByText(errorText('search_too_short'))).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(calls.filter((call) => call.includes('/search'))).toEqual([]);
    await userEvent.type(field, 'et');
    expect(await screen.findByText('3 Treffer in \u201eDokumente\u201c, Stand vom Sa 28.11.2026 03:12', {}, { timeout: 1500 })).toBeInTheDocument();
    expect(calls.filter((call) => call.includes('/search'))).toEqual([`GET ${BASE('t1', 'i1')}/states/${S2}/search?q=miet`]);
    expect(screen.getByText('Verträge/alt/Mietvertrag-2019.pdf')).toBeInTheDocument();
    expect(screen.queryByText(errorText('search_too_short'))).not.toBeInTheDocument();
    // Enter searches at once.
    await userEvent.clear(field);
    await userEvent.type(field, 'Vertrag{Enter}');
    expect(await screen.findByText('Mehr als 500 Treffer. Such genauer.')).toBeInTheDocument();
    expect(calls.filter((call) => call.includes('q=Vertrag'))).toHaveLength(1);
  });

  it('picks from the search and sends the paths it found', async () => {
    answers.set(`GET ${BASE('t1', 'i1')}/states/${S1}/search?q=miet`, ok({
      matches: [{ path: '/Verträge/Mietvertrag.pdf', type: 'file', size: 1, mtime: null }], truncated: false,
    }));
    show({ pickAction: true });
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Suchen in diesem Stand' }), 'miet{Enter}');
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Verträge/Mietvertrag.pdf' }));
    expect(screen.getByText('1 ausgewählt')).toBeInTheDocument();
    expect(picks.at(-1)?.paths).toEqual(['/Verträge/Mietvertrag.pdf']);
  });

  it('the entries are a list with a checkbox, the name, the size and the time', async () => {
    show({ pickAction: true });
    const box = await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' });
    const row = box.closest('li')!;
    expect(row.parentElement).toHaveClass('it-list');
    expect(row.parentElement?.tagName).toBe('UL');
    expect(within(row).getAllByRole('checkbox')).toHaveLength(1);
    expect(row.querySelector('.rs-name')).toHaveTextContent('Mietvertrag.pdf');
    expect(row.querySelector('.rs-size')).toHaveTextContent('1,2 MB');
    expect(row.querySelector('.rs-when')).toHaveTextContent(/12\.03\.2026|12\. März 2026|März 2026/);
    // A folder opens by its name, shown as a button; it has no size.
    const folder = screen.getByRole('button', { name: 'Verträge' });
    expect(folder).toHaveClass('rs-name');
    expect(folder.closest('li')?.querySelector('.rs-size')).toHaveTextContent('Ordner');
    // The bar of the picked entries: „In einen anderen Ordner …" is the main button, downloading the quiet one.
    await userEvent.click(box);
    expect(screen.getByRole('button', { name: 'In einen anderen Ordner …' })).toHaveClass('sb-btn-main');
    expect(screen.getByRole('link', { name: 'Herunterladen' })).toHaveClass('sb-btn-quiet');
  });

  it('locks downloading unless exactly one file or folder is picked, and says why', async () => {
    show();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    const link = screen.getByRole('link', { name: 'Herunterladen' });
    expect(link).toHaveAttribute('href', downloadUrl('t1', 'i1', S1, '/Mietvertrag.pdf'));
    // A refusal answered in place of the file opens beside the app, never in its place, and is never saved as the file.
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).not.toHaveAttribute('download');
    expect(screen.queryByText('Herunterladen geht für genau eine Datei oder einen Ordner.')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Stromvertrag-2026.pdf' }));
    const locked = screen.getByRole('link', { name: 'Herunterladen' });
    expect(locked).toHaveAttribute('aria-disabled', 'true');
    expect(locked).not.toHaveAttribute('href');
    expect(screen.getByText('Herunterladen geht für genau eine Datei oder einen Ordner.')).toBeInTheDocument();
    expect(screen.getByText('2 ausgewählt')).toBeInTheDocument();
  });

  it('downloads a folder', async () => {
    show();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Verträge' }));
    expect(screen.getByRole('link', { name: 'Herunterladen' })).toHaveAttribute('href', downloadUrl('t1', 'i1', S1, '/Verträge'));
  });

  it('says an unreachable, a busy and an opening target in words', async () => {
    const pending = later();
    answers.set(`GET ${BASE('t2', 'i1')}/states`, () => pending.promise);
    show();
    await screen.findByRole('combobox', { name: 'Stand' });
    await userEvent.selectOptions(select('Von'), 't2');
    expect(
      await screen.findByText('Storage Box wird geöffnet \u2026 Beim ersten Mal lädt die App das Verzeichnis deiner Backups, das kann ein paar Minuten dauern.'),
    ).toBeInTheDocument();
    await act(async () => {
      pending.resolve(refused(409, 'target_unreachable') as { status: number; body: unknown });
      await pending.promise;
    });
    expect(
      await screen.findByText('Storage Box ist gerade nicht erreichbar. Die Stände dort zeigt die App, sobald das Ziel wieder erreichbar ist. Wähle so lange ein anderes Ziel.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(errorText('target_unreachable'))).not.toBeInTheDocument();
    // „Von" stays open: another target can be chosen.
    expect(select('Von')).toBeEnabled();

    answers.set(`GET ${BASE('t2', 'i1')}/states`, refused(409, 'target_busy'));
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(
      await screen.findByText('In Storage Box läuft gerade ein anderer Zugriff (etwa ein Herunterladen), ein Aufräumen oder ein Löschen. Versuch es noch einmal, wenn das fertig ist.'),
    ).toBeInTheDocument();

    answers.set(`GET ${BASE('t2', 'i1')}/states`, refused(409, 'target_timed_out'));
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByText('Storage Box hat nicht rechtzeitig geantwortet. Versuch es gleich noch einmal.')).toBeInTheDocument();
    expect(screen.queryByText(errorText('target_timed_out'))).not.toBeInTheDocument();

    answers.set(`GET ${BASE('t2', 'i1')}/states`, ok({ states: [stateView(S1, today(3, 12))] }));
    answers.set(`GET ${BASE('t2', 'i1')}/states/${S1}/entries?path=%2F&offset=0`, refused(409, 'target_busy'));
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(
      await screen.findByText('In Storage Box läuft gerade ein anderer Zugriff (etwa ein Herunterladen), ein Aufräumen oder ein Löschen. Versuch es noch einmal, wenn das fertig ist.'),
    ).toBeInTheDocument();
    answers.set(`GET ${BASE('t2', 'i1')}/states/${S1}/entries?path=%2F&offset=0`, ok(root));
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByText('Mietvertrag.pdf')).toBeInTheDocument();
  });

  it('says that a target in the house loads, without the words of the first opening', async () => {
    const pending = later();
    answers.set(`GET ${BASE('t1', 'i1')}/states`, () => pending.promise);
    show();
    expect(await screen.findByText('Lädt \u2026')).toBeInTheDocument();
    expect(screen.queryByText(/wird geöffnet/)).not.toBeInTheDocument();
    await act(async () => {
      pending.resolve({ status: 200, body: { states } });
      await pending.promise;
    });
  });

  it('ignores the late answer of a folder no longer shown', async () => {
    const pending = later();
    answers.set(`GET ${BASE('t1', 'i1')}/states`, () => pending.promise);
    answers.set(`GET ${BASE('t2', 'i1')}/states`, ok({ states: [stateView(S2, '2026-11-29T04:00:00', { sizeBytes: 3 * GB })] }));
    answers.set(`GET ${BASE('t2', 'i1')}/states/${S2}/entries?path=%2F&offset=0`, ok(page([file('nur-in-der-box.pdf')])));
    show();
    await screen.findByRole('combobox', { name: 'Von' });
    await userEvent.selectOptions(select('Von'), 't2');
    expect(await screen.findByText('nur-in-der-box.pdf')).toBeInTheDocument();
    await act(async () => {
      pending.resolve({ status: 200, body: { states } });
      await pending.promise;
    });
    expect(selected('Stand')).toBe('So 29.11.2026 04:00 · 3 GB');
    expect(screen.queryByText(/Heute 03:12/)).not.toBeInTheDocument();
    expect(screen.queryByText(/einer von 23/)).not.toBeInTheDocument();
    expect(screen.getByText('nur-in-der-box.pdf')).toBeInTheDocument();
  });

  it('sends the whole folder as no paths when everything at the top is picked', async () => {
    show({ pickAction: true });
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Alles auswählen' }));
    expect(screen.getByText('3 ausgewählt')).toBeInTheDocument();
    expect(picks.at(-1)?.paths).toEqual([]);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    expect(picks.at(-1)?.paths).toEqual(['/Stromvertrag-2026.pdf', '/Verträge']);
    // Inside a folder the top of it stays known.
    await userEvent.click(screen.getByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    answers.set(entriesKey(S1, '/Verträge'), ok(page([file('x.pdf')], 1, false, '/Verträge')));
    await userEvent.click(screen.getByRole('button', { name: 'Verträge' }));
    await screen.findByText('x.pdf');
    expect(picks.at(-1)?.paths).toEqual([]);
  });

  it('never sends the whole folder while not every entry of the top is loaded', async () => {
    const first = Array.from({ length: 500 }, (_, index) => file(`f${String(index).padStart(4, '0')}`));
    answers.set(entriesKey(S1, '/'), ok(page(first, 700)));
    show({ pickAction: true });
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Alles auswählen' }));
    expect(picks.at(-1)?.paths).toHaveLength(500);
  });

  it('gives an entry whose name holds a control character no tick box, and says how it comes back', async () => {
    answers.set(entriesKey(S1, '/'), ok(page([file('a\nb.txt'), file('gut.pdf')])));
    show({ pickAction: true });
    const row = (await screen.findByText('gut.pdf')).closest('ul')!;
    expect(within(row).getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByText('Diesen Namen kann die App nicht einzeln zurückholen, nur mit dem Ordner darüber.')).toBeInTheDocument();
    // With everything else ticked, the whole folder brings it back too.
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alles auswählen' }));
    expect(picks.at(-1)?.paths).toEqual([]);
  });

  it('says how many it takes at most, and locks restoring above it', async () => {
    const many = Array.from({ length: 500 }, (_, index) => file(`f${String(index).padStart(4, '0')}`));
    const more = Array.from({ length: 500 }, (_, index) => file(`g${String(index).padStart(4, '0')}`));
    const last = Array.from({ length: 2 }, (_, index) => file(`h${index}`));
    answers.set(entriesKey(S1, '/'), ok(page([dirEntry('Ordner'), ...many.slice(1)], 1003)));
    answers.set(entriesKey(S1, '/', 500), ok(page(more, 1003)));
    answers.set(entriesKey(S1, '/', 1000), ok(page([...last, file('h9')], 1003)));
    answers.set(entriesKey(S1, '/Ordner'), ok(page([...many, ...more.slice(0, 1)], 501, false, '/Ordner')));
    show({ pickAction: true });
    await userEvent.click(await screen.findByRole('button', { name: 'Weitere 500 zeigen' }));
    await screen.findByText('g0000');
    await userEvent.click(screen.getByRole('button', { name: 'Weitere 500 zeigen' }));
    await screen.findByText('h9');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alles auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'h9' }));
    expect(screen.getByText('1002 ausgewählt')).toBeInTheDocument();
    expect(screen.getByText('Wähle höchstens 1000 Einträge oder den Ordner darüber.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'In einen anderen Ordner \u2026' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('finds the removed folders only in the target named', async () => {
    const targets = [{ id: 't1', name: 'Lokale Platte', kind: 'local' }, { id: 't2', name: 'Storage Box', kind: 'storagebox' }] as TargetView[];
    const former: FormerFolder[] = [{ itemId: 'old1', name: 'ub-test', path: '/mnt/user/ub-test', states: 2 }];
    answers.set('GET /api/targets', ok(targets));
    answers.set('GET /api/restore/targets/t2/former', ok(former));
    answers.set(`GET ${BASE('t2', 'old1')}/states`, ok({ states: [stateView(S2, '2026-11-28T03:12:00')] }));
    answers.set(`GET ${BASE('t2', 'old1')}/states/${S2}/entries?path=%2F&offset=0`, ok(page([file('rest.txt')])));
    show();
    await screen.findByRole('combobox', { name: 'Stand' });
    await userEvent.selectOptions(select('Was'), 'Entfernte Einträge \u2026');
    expect(await screen.findByRole('combobox', { name: 'In welchem Ziel?' })).toBeInTheDocument();
    expect(calls.filter((call) => call.includes('/former'))).toEqual([]);
    await userEvent.selectOptions(select('In welchem Ziel?'), 't2');
    expect(await screen.findByRole('combobox', { name: 'Eintrag' })).toBeInTheDocument();
    expect(selected('Eintrag')).toBe('ub-test · früher /mnt/user/ub-test');
    expect(await screen.findByText('rest.txt')).toBeInTheDocument();
    expect(screen.getByText('48,2 GB · 120 MB neu dazu · der einzige Stand in Storage Box')).toBeInTheDocument();
  });

  it('former containers listed with (Container) and called with area=docker', async () => {
    const APPDATA = '/mnt/user/appdata/nextcloud';
    const former: FormerFolder[] = [
      { itemId: 'old1', name: 'ub-test', path: '/mnt/user/ub-test', states: 2 },
      { itemId: 'oc1', name: 'Nextcloud', path: APPDATA, states: 1, container: true },
    ];
    const oc = BASE('t1', 'oc1');
    answers.set('GET /api/targets', ok([{ id: 't1', name: 'Lokale Platte', kind: 'local' }]));
    answers.set('GET /api/restore/targets/t1/former', ok(former));
    answers.set(`GET ${BASE('t1', 'old1')}/states`, ok({ states: [stateView(S1, '2026-11-28T03:12:00')] }));
    answers.set(`GET ${BASE('t1', 'old1')}/states/${S1}/entries?path=%2F&offset=0`, ok(page([file('rest.txt')])));
    answers.set(`GET ${oc}/states?area=docker`, ok({ states: [stateView(S2, '2026-11-28T03:12:00')] }));
    answers.set(`GET /api/restore/folders/oc1/states/${S2}/roots?targetId=t1&area=docker`, ok({ roots: [{ path: APPDATA, kind: 'path', type: 'dir' }] }));
    answers.set(`GET ${oc}/states/${S2}/entries?path=%2F&offset=0&root=${encodeURIComponent(APPDATA)}&area=docker`, ok(root));
    answers.set(`GET ${oc}/states/${S2}/search?q=miet&root=${encodeURIComponent(APPDATA)}&area=docker`, ok({ matches: [], truncated: false }));
    const stateCtxs: Parameters<NonNullable<Parameters<typeof RestoreView>[0]['stateAction']>>[0][] = [];
    client = new QueryClient();
    picks = [];
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <RestoreView
            formerFolders
            stateAction={(ctx) => {
              stateCtxs.push(ctx);
              return null;
            }}
            pickAction={(ctx) => {
              picks.push(ctx);
              return null;
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole('combobox', { name: 'Stand' });
    await userEvent.selectOptions(select('Was'), 'Entfernte Einträge …');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 't1');
    const list = await screen.findByRole('combobox', { name: 'Eintrag' });
    expect([...(list as HTMLSelectElement).options].map((one) => one.textContent)).toEqual([
      'ub-test · früher /mnt/user/ub-test', 'Nextcloud (Container)',
    ]);
    // A removed folder: as before, without area.
    expect(await screen.findByText('rest.txt')).toBeInTheDocument();
    expect(stateCtxs.at(-1)).not.toHaveProperty('area');

    await userEvent.selectOptions(list, 'oc1');
    // A container's state: its saved paths first, then its tree, every call with area=docker.
    await userEvent.click(await screen.findByRole('button', { name: APPDATA }));
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    expect(screen.getByRole('link', { name: 'Herunterladen' })).toHaveAttribute(
      'href', `${oc}/states/${S2}/download?path=%2FMietvertrag.pdf&root=${encodeURIComponent(APPDATA)}&area=docker`,
    );
    await userEvent.type(screen.getByRole('searchbox'), 'miet');
    await waitFor(() => expect(calls).toContain(`GET ${oc}/states/${S2}/search?q=miet&root=${encodeURIComponent(APPDATA)}&area=docker`));
    const ofContainer = calls.filter((call) => call.includes('oc1'));
    expect(ofContainer.length).toBeGreaterThanOrEqual(4);
    expect(ofContainer.filter((call) => !call.includes('area=docker'))).toEqual([]);
    // The dialogs get the area too; no whole-container restore for a removed entry (P45).
    expect(stateCtxs.at(-1)).toMatchObject({ itemId: 'oc1', itemName: 'Nextcloud', area: 'docker' });
    expect(stateCtxs.at(-1)).not.toHaveProperty('whole');
    expect(picks.at(-1)).toMatchObject({ itemId: 'oc1', area: 'docker', root: APPDATA, container: true });
  });

  it('a container with its row offers the whole restore of the state shown, a folder does not', async () => {
    const stateCtxs: Parameters<NonNullable<Parameters<typeof RestoreView>[0]['stateAction']>>[0][] = [];
    answers.set('GET /api/restore/folders', ok([
      ...folders,
      { itemId: 'c1', name: 'Nextcloud', path: '', enabled: true, container: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }] },
    ]));
    answers.set(`GET ${BASE('t1', 'c1')}/states`, ok({ states }));
    answers.set(`GET /api/restore/folders/c1/states/${S1}/roots?targetId=t1`, ok({ roots: [] }));
    client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <RestoreView
            formerFolders
            stateAction={(ctx) => {
              stateCtxs.push(ctx);
              return null;
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText('Mietvertrag.pdf');
    expect(stateCtxs.at(-1)).not.toHaveProperty('whole');
    await userEvent.selectOptions(select('Was'), 'c1');
    await waitFor(() => expect(stateCtxs.at(-1)).toMatchObject({ itemId: 'c1', whole: { stateId: S1, stateTime: states.at(-1)!.time } }));
    expect(stateCtxs.at(-1)).not.toHaveProperty('area');
    await userEvent.selectOptions(select('Stand'), S2);
    await waitFor(() => expect(stateCtxs.at(-1)).toMatchObject({ whole: { stateId: S2, stateTime: '2026-11-28T03:12:00' } }));
  });

  describe('with one kind of entry only (the tabs of the app, 21.12.2026)', () => {
    const container: RestoreFolder = {
      itemId: 'c1', name: 'Nextcloud', path: '', enabled: true, container: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }],
    };
    const other: RestoreFolder = { ...container, itemId: 'c2', name: 'MariaDB' };
    const vm: RestoreFolder = {
      itemId: 'v1', name: 'Windows 11', path: '', enabled: true, vm: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }],
    };

    function showOnly(only: 'folders' | 'docker' | 'vms', startWith?: string) {
      answers.set('GET /api/restore/folders', ok([...folders, container, other, vm]));
      for (const id of ['c1', 'c2', 'v1']) {
        answers.set(`GET ${BASE('t1', id)}/states`, ok({ states }));
        answers.set(`GET /api/restore/folders/${id}/states/${S1}/roots?targetId=t1`, ok({ roots: [] }));
      }
      client = new QueryClient();
      return render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <RestoreView formerFolders only={only} startWith={startWith} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    }
    const offered = () => Array.from((select('Was') as HTMLSelectElement).options).map((one) => one.textContent);

    it('folders: only the folders are offered, and the removed entries', async () => {
      showOnly('folders');
      await screen.findByText('Mietvertrag.pdf');
      expect(offered()).toEqual(['Dokumente', 'Fotos', 'Entfernte Einträge …']);
    });

    it('docker: only the containers, by their plain names, the first one shown', async () => {
      showOnly('docker');
      await waitFor(() => expect(selected('Was')).toBe('Nextcloud'));
      expect(offered()).toEqual(['Nextcloud', 'MariaDB', 'Entfernte Einträge …']);
      expect(calls.some((call) => call.includes(BASE('t1', 'i1')))).toBe(false);
    });

    it('docker: opens with the container the page names', async () => {
      showOnly('docker', 'c2');
      await waitFor(() => expect(selected('Was')).toBe('MariaDB'));
      expect(calls.some((call) => call.includes(`${BASE('t1', 'c1')}/states`))).toBe(false);
    });

    it('vms: only the VMs', async () => {
      showOnly('vms');
      await waitFor(() => expect(selected('Was')).toBe('Windows 11'));
      expect(offered()).toEqual(['Windows 11', 'Entfernte Einträge …']);
    });

    it('docker: of the removed entries of a target only the containers', async () => {
      const former: FormerFolder[] = [
        { itemId: 'old1', name: 'ub-test', path: '/mnt/user/ub-test', states: 2 },
        { itemId: 'oc1', name: 'Paperless', path: '/mnt/user/appdata/paperless', states: 1, container: true },
        { itemId: 'ov1', name: 'Debian', path: '', states: 1, vm: true },
      ];
      answers.set('GET /api/targets', ok([{ id: 't1', name: 'Lokale Platte', kind: 'local' }]));
      answers.set('GET /api/restore/targets/t1/former', ok(former));
      answers.set(`GET ${BASE('t1', 'oc1')}/states?area=docker`, ok({ states: [stateView(S2, '2026-11-28T03:12:00')] }));
      answers.set(`GET /api/restore/folders/oc1/states/${S2}/roots?targetId=t1&area=docker`, ok({ roots: [] }));
      showOnly('docker', FORMER_ENTRIES);
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 't1');
      const entry = await screen.findByRole('combobox', { name: 'Eintrag' });
      expect(Array.from((entry as HTMLSelectElement).options).map((one) => one.textContent)).toEqual(['Paperless']);
    });
  });

  it('says when a target holds no removed folder', async () => {
    answers.set('GET /api/targets', ok([{ id: 't1', name: 'Lokale Platte', kind: 'local' }]));
    answers.set('GET /api/restore/targets/t1/former', ok([]));
    show();
    await screen.findByRole('combobox', { name: 'Was' });
    await userEvent.selectOptions(select('Was'), 'Entfernte Einträge \u2026');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 't1');
    expect(await screen.findByText('In diesem Ziel liegen keine Stände entfernter Einträge.')).toBeInTheDocument();
  });

  it('opens \u201eIn einen anderen Ordner" with what is picked', async () => {
    answers.set('GET /api/browse?root=data', ok({ root: 'data', path: '/mnt', parent: null, entries: [] }));
    show();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    await userEvent.click(screen.getByRole('button', { name: 'In einen anderen Ordner \u2026' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Dokumente \(Stand /)).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
  it('keeps the shown state and its ticks when a reload brings a newer state', async () => {
    show({ pickAction: true });
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    const newer = stateView('f'.repeat(64), new Date(Date.now() + 60_000).toISOString(), { sizeBytes: 50 * GB });
    answers.set(`GET ${BASE('t1', 'i1')}/states`, ok({ states: [...states, newer] }));
    answers.set(entriesKey('f'.repeat(64), '/'), ok(page([file('neu.pdf')])));
    await act(async () => client.invalidateQueries({ queryKey: ['restore', 'states'] }));
    await waitFor(() => expect((select('Stand') as HTMLSelectElement).options).toHaveLength(24));
    expect(selected('Stand')).toBe('Heute 03:12 · 48,2 GB');
    expect(screen.getByRole('checkbox', { name: 'Mietvertrag.pdf' })).toBeChecked();
    expect(screen.getByText('1 ausgewählt')).toBeInTheDocument();
    expect(picks.at(-1)?.stateId).toBe(S1);
    expect(screen.queryByText('neu.pdf')).not.toBeInTheDocument();
  });

  it('says so when the shown state is gone from a reloaded list, and shows nothing of it until another is chosen', async () => {
    show({ pickAction: true });
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    answers.set(`GET ${BASE('t1', 'i1')}/states`, ok({ states: states.filter((one) => one.id !== S1) }));
    await act(async () => client.invalidateQueries({ queryKey: ['restore', 'states'] }));
    expect(await screen.findByText('Den gewählten Stand gibt es nicht mehr. Wähle einen anderen Stand.')).toBeInTheDocument();
    expect(screen.queryByText('Mietvertrag.pdf')).not.toBeInTheDocument();
    expect(screen.queryByText('1 ausgewählt')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Herunterladen' })).not.toBeInTheDocument();
    expect(selected('Stand')).toBe(t.log.none);
    const before = picks.length;
    await userEvent.selectOptions(select('Stand'), S2);
    expect(await screen.findByText('Mietvertrag.pdf')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Mietvertrag.pdf' })).not.toBeChecked();
    expect(picks.length).toBe(before);
  });

  it('forgets the ticks of one state when another is chosen', async () => {
    show({ pickAction: true });
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    expect(picks.at(-1)?.paths).toEqual(['/Mietvertrag.pdf']);
    await userEvent.selectOptions(select('Stand'), S2);
    await screen.findByText('Mietvertrag.pdf');
    expect(screen.getByRole('checkbox', { name: 'Mietvertrag.pdf' })).not.toBeChecked();
    expect(screen.queryByText('1 ausgewählt')).not.toBeInTheDocument();
    // Back to the first state: its ticks are gone too.
    await userEvent.selectOptions(select('Stand'), S1);
    await screen.findByText('Mietvertrag.pdf');
    expect(screen.getByRole('checkbox', { name: 'Mietvertrag.pdf' })).not.toBeChecked();
  });

  it('does not send the whole folder for as many ticks as the top has that are not its entries', async () => {
    // Three ticks at the top level, the top lists three entries: but not these (as ticks of an older listing would be).
    answers.set(`GET ${BASE('t1', 'i1')}/states/${S1}/search?q=alt`, ok({
      matches: ['/alt1.pdf', '/alt2.pdf', '/alt3.pdf'].map((path) => ({ path, type: 'file', size: 1, mtime: null })), truncated: false,
    }));
    show({ pickAction: true });
    await screen.findByText('Mietvertrag.pdf');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Suchen in diesem Stand' }), 'alt{Enter}');
    for (const name of ['alt1.pdf', 'alt2.pdf', 'alt3.pdf']) await userEvent.click(await screen.findByRole('checkbox', { name }));
    expect(picks.at(-1)?.paths).toEqual(['/alt1.pdf', '/alt2.pdf', '/alt3.pdf']);
  });

  it('shows \u201eAlles auswählen" as mixed while more entries can be loaded, and how many of how many are ticked', async () => {
    const first = Array.from({ length: 500 }, (_, index) => file(`f${String(index).padStart(4, '0')}`));
    answers.set(entriesKey(S1, '/'), ok(page(first, 1200)));
    show();
    const all = await screen.findByRole('checkbox', { name: 'Alles auswählen' });
    await userEvent.click(all);
    expect(all).toBePartiallyChecked();
    expect(screen.getByText('500 von 1200 ausgewählt')).toBeInTheDocument();
    // Pressed again: the loaded ones are unticked.
    await userEvent.click(all);
    expect(all).not.toBeChecked();
    expect(all).not.toBePartiallyChecked();
    expect(screen.queryByText(/von 1200 ausgewählt/)).not.toBeInTheDocument();
  });

  it('names a failed read of the folders by its code, never with an empty name', async () => {
    answers.set('GET /api/restore/folders', refused(504, 'timed_out'));
    show();
    expect(await screen.findByText(errorText('timed_out'))).toBeInTheDocument();
    expect(screen.queryByText(/^ hat nicht/)).not.toBeInTheDocument();
  });

  it('ends a search another replaced, and searches without control characters', async () => {
    const first = later();
    answers.set(`GET ${BASE('t1', 'i1')}/states/${S1}/search?q=miet`, () => first.promise);
    answers.set(`GET ${BASE('t1', 'i1')}/states/${S1}/search?q=mietv`, ok({ matches: [], truncated: false }));
    show();
    const field = await screen.findByRole('searchbox', { name: 'Suchen in diesem Stand' });
    await userEvent.type(field, 'miet{Enter}');
    await waitFor(() => expect(signals.get(`GET ${BASE('t1', 'i1')}/states/${S1}/search?q=miet`)).toBeDefined());
    await userEvent.type(field, 'v{Enter}');
    await screen.findByText(/^Keine Treffer in/);
    expect(signals.get(`GET ${BASE('t1', 'i1')}/states/${S1}/search?q=miet`)?.aborted).toBe(true);
    first.resolve({ status: 200, body: { matches: [], truncated: false } });

    // A pasted line break is no character of the search.
    await userEvent.clear(field);
    await userEvent.click(field);
    await userEvent.paste('mi\net');
    expect(field).toHaveValue('miet');
    expect(screen.queryByText(errorText('search_too_short'))).not.toBeInTheDocument();
  });

  it('follows a restore that runs, also one it did not start itself', async () => {
    streamRun = {
      id: 'w9', itemName: null, itemIndex: 1, itemCount: 1, percent: 0.25, waiting: 0,
      restore: { itemName: 'Fotos', targetName: 'Lokale Platte', doneBytes: 1, totalBytes: 4 },
    };
    answers.set('GET /api/runs/w9', ok({
      id: 'w9', kind: 'restore', trigger: 'manual', scope: { kind: 'item', itemId: 'i2' }, queuedAt: '2026-12-01T10:00:00',
      startedAt: '2026-12-01T10:00:00', finishedAt: null, result: null, newBytes: 0, itemCount: 1, areas: ['folders'],
      scopeName: 'Fotos', steps: [],
    }));
    show();
    expect(await screen.findByText(/^Wiederherstellen läuft: .Fotos. aus Lokale Platte, 25 %$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument();
  });
  it('reads the list once while it is read again after a failed reload, however often it is pressed', async () => {
    show();
    await screen.findByText('Mietvertrag.pdf');
    const key = `GET ${BASE('t1', 'i1')}/states`;
    answers.set(key, refused(409, 'target_busy'));
    await act(async () => client.invalidateQueries({ queryKey: ['restore', 'states'] }));
    expect(await screen.findByText(t.restore.statesStale)).toBeInTheDocument();
    // The list and its entries stay.
    expect(screen.getByText('Mietvertrag.pdf')).toBeInTheDocument();
    const pending = later();
    answers.set(key, () => pending.promise);
    const before = calls.filter((call) => call === key).length;
    const retry = screen.getByRole('button', { name: 'Erneut versuchen' });
    await userEvent.click(retry);
    await waitFor(() => expect(retry).toHaveAttribute('aria-disabled', 'true'));
    await userEvent.click(retry);
    expect(calls.filter((call) => call === key).length).toBe(before + 1);
    await act(async () => {
      pending.resolve({ status: 200, body: { states } });
      await pending.promise;
    });
    await waitFor(() => expect(screen.queryByText(t.restore.statesStale)).not.toBeInTheDocument());
  });

  describe('a container', () => {
    const APPDATA = '/mnt/user/appdata/nextcloud';
    const MEDIA = '/mnt/user/media/nextcloud.conf';
    const containerFolders: RestoreFolder[] = [
      { itemId: 'c1', name: 'Nextcloud', path: '', enabled: true, container: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }] },
    ];
    const roots: StateRoot[] = [
      { path: APPDATA, kind: 'path', type: 'dir' },
      { path: MEDIA, kind: 'path', type: 'file' },
      { path: '/dev/shm/ub-meta-nextcloud', kind: 'meta', type: 'dir' },
    ];
    const rootsKey = `GET /api/restore/folders/c1/states/${S1}/roots?targetId=t1`;
    const cEntries = (root: string, path = '/') =>
      `GET ${BASE('t1', 'c1')}/states/${S1}/entries?path=${encodeURIComponent(path)}&offset=0&root=${encodeURIComponent(root)}`;

    beforeEach(() => {
      answers.set('GET /api/restore/folders', ok(containerFolders));
      answers.set(`GET ${BASE('t1', 'c1')}/states`, ok({ states }));
      answers.set(rootsKey, ok({ roots }));
      answers.set(cEntries(APPDATA), ok(root));
    });

    it('a container state opens on one row per saved path and „Beschreibung und Vorlage"', async () => {
      show();
      expect(await screen.findByRole('button', { name: APPDATA })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: MEDIA })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Beschreibung und Vorlage' })).toBeInTheDocument();
      expect(selected('Was')).toBe('Nextcloud (Container)');
      expect(screen.queryByText('Mietvertrag.pdf')).not.toBeInTheDocument();
    });

    it('choosing a path shows its tree; going back with a selection asks „Deine Auswahl in /mnt/user/appdata/nextcloud verfällt. Weiter?"', async () => {
      show();
      await userEvent.click(await screen.findByRole('button', { name: APPDATA }));
      expect(await screen.findByText('Mietvertrag.pdf')).toBeInTheDocument();
      // Nothing ticked: back at once.
      await userEvent.click(screen.getByRole('button', { name: 'Zurück' }));
      expect(await screen.findByRole('button', { name: APPDATA })).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: APPDATA }));
      await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
      await userEvent.click(screen.getByRole('button', { name: 'Zurück' }));
      expect(screen.getByText('Deine Auswahl in /mnt/user/appdata/nextcloud verfällt. Weiter?')).toBeInTheDocument();
      // Not allowed to lapse: the tree and the tick stay.
      await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
      expect(screen.queryByText(/verfällt/)).not.toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Mietvertrag.pdf' })).toBeChecked();
      await userEvent.click(screen.getByRole('button', { name: 'Zurück' }));
      await userEvent.click(screen.getByRole('button', { name: 'Weiter' }));
      expect(await screen.findByRole('button', { name: MEDIA })).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: APPDATA }));
      expect(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' })).not.toBeChecked();
    });

    it('„Beschreibung und Vorlage" offers download and another folder only, with the warning sentence', async () => {
      show({ pickAction: true });
      await userEvent.click(await screen.findByRole('button', { name: 'Beschreibung und Vorlage' }));
      expect(await screen.findByText('Die Beschreibung enthält die Einstellungen des Containers, auch Passwörter. Heb sie gut auf.')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Herunterladen' })).toHaveAttribute('href', downloadUrl('t1', 'c1', S1, '/', '/dev/shm/ub-meta-nextcloud'));
      expect(screen.getByRole('button', { name: 'In einen anderen Ordner …' })).toBeInTheDocument();
      expect(screen.queryByText('pick-action')).not.toBeInTheDocument();
      expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
      expect(calls.some((call) => call.includes('/entries'))).toBe(false);
    });

    it('a path that is a file offers download and another folder only', async () => {
      show({ pickAction: true });
      await userEvent.click(await screen.findByRole('button', { name: MEDIA }));
      expect(await screen.findByRole('link', { name: 'Herunterladen' })).toHaveAttribute('href', downloadUrl('t1', 'c1', S1, '/', MEDIA));
      expect(screen.getByRole('button', { name: 'In einen anderen Ordner …' })).toBeInTheDocument();
      expect(screen.queryByText('pick-action')).not.toBeInTheDocument();
      expect(screen.queryByText(/Passwörter/)).not.toBeInTheDocument();
      expect(calls.some((call) => call.includes('/entries'))).toBe(false);
    });

    it('sends root with entries, search, preview, restore and download', async () => {
      const search: SearchResponse = { matches: [{ path: '/Verträge/Mietvertrag.pdf', type: 'file', size: 1, mtime: null }], truncated: false };
      answers.set(`GET ${BASE('t1', 'c1')}/states/${S1}/search?q=miet&root=${encodeURIComponent(APPDATA)}`, ok(search));
      show({ pickAction: true });
      await userEvent.click(await screen.findByRole('button', { name: APPDATA }));
      await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
      expect(screen.getByRole('link', { name: 'Herunterladen' })).toHaveAttribute('href', downloadUrl('t1', 'c1', S1, '/Mietvertrag.pdf', APPDATA));
      expect(downloadUrl('t1', 'c1', S1, '/a', APPDATA)).toBe(`${BASE('t1', 'c1')}/states/${S1}/download?path=%2Fa&root=${encodeURIComponent(APPDATA)}`);
      // The context of the dialogs: the path is the root and the old place.
      const ctx = picks.at(-1)!;
      expect(ctx).toMatchObject({ root: APPDATA, place: APPDATA, container: true, paths: ['/Mietvertrag.pdf'] });
      await userEvent.type(screen.getByRole('searchbox'), 'miet');
      await waitFor(() => expect(calls).toContain(`GET ${BASE('t1', 'c1')}/states/${S1}/search?q=miet&root=${encodeURIComponent(APPDATA)}`));
      expect(await screen.findByText(/Mietvertrag\.pdf/)).toBeInTheDocument();
    });

    it('a folder state looks as before (no roots call)', async () => {
      answers.set('GET /api/restore/folders', ok(folders));
      show();
      expect(await screen.findByText('Mietvertrag.pdf')).toBeInTheDocument();
      expect(calls.some((call) => call.includes('/roots'))).toBe(false);
      expect(calls.some((call) => call.includes('root='))).toBe(false);
      expect(screen.queryByRole('button', { name: 'Zurück' })).not.toBeInTheDocument();
    });
  });

  // Etappe 5, Design 9 „Wo", VP22, VD34: the top level of a VM's state.
  describe('a VM', () => {
    const DISK = '/mnt/user/domains/Windows 11/vdisk1.img';
    const META = '/dev/shm/unraid-backup/vm/5f1c3a4e-0b7d-4c2a-9e61-7d3b2f8a1c90';
    const vmFolders: RestoreFolder[] = [
      { itemId: 'v1', name: 'Windows 11', path: '', enabled: true, vm: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }] },
    ];
    const roots: StateRoot[] = [
      { path: DISK, kind: 'vm_disk', type: 'file' },
      { path: `${META}/vm.xml`, kind: 'vm_description', type: 'file' },
      { path: `${META}/nvram.fd`, kind: 'vm_nvram', type: 'file' },
      { path: `${META}/tpm`, kind: 'vm_tpm', type: 'dir' },
    ];
    const SMALL: [string, string][] = [
      ['Beschreibung', `${META}/vm.xml`], ['Start-Einstellungen (NVRAM)', `${META}/nvram.fd`], ['TPM-Zustand', `${META}/tpm`],
    ];
    type StateCtx = Parameters<NonNullable<Parameters<typeof RestoreView>[0]['stateAction']>>[0];
    let stateCtxs: StateCtx[];

    function showVm() {
      client = new QueryClient();
      picks = [];
      stateCtxs = [];
      return render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <main>
              <RestoreView
                formerFolders
                stateAction={(ctx) => {
                  stateCtxs.push(ctx);
                  return null;
                }}
                pickAction={(ctx) => {
                  picks.push(ctx);
                  return <span>pick-action</span>;
                }}
              />
            </main>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    }

    beforeEach(() => {
      answers.set('GET /api/restore/folders', ok(vmFolders));
      answers.set(`GET ${BASE('t1', 'v1')}/states`, ok({ states }));
      answers.set(`GET /api/restore/folders/v1/states/${S1}/roots?targetId=t1`, ok({ roots }));
    });

    it('a VM state opens on one row per disk file and its three small files', async () => {
      showVm();
      expect(await screen.findByRole('button', { name: DISK })).toBeInTheDocument();
      for (const [name] of SMALL) expect(screen.getByRole('button', { name })).toBeInTheDocument();
      expect(selected('Was')).toBe('Windows 11 (VM)');
      expect(screen.queryByText(t.restore.folder)).not.toBeInTheDocument();
      expect(calls.some((call) => call.includes('/entries'))).toBe(false);
    });

    it('a disk file offers only another folder', async () => {
      showVm();
      await userEvent.click(await screen.findByRole('button', { name: DISK }));
      expect(await screen.findByText(t.restore.vm.diskOnlyOther)).toBeInTheDocument();
      const bar = screen.getByRole('group', { name: DISK });
      expect(within(bar).getAllByRole('button').map((one) => one.textContent)).toEqual(['In einen anderen Ordner …']);
      expect(screen.queryByText('pick-action')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'An den alten Platz …' })).not.toBeInTheDocument();
      expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
      expect(screen.queryByText(t.restore.vm.secretsNote)).not.toBeInTheDocument();
      await userEvent.click(within(bar).getByRole('button', { name: 'In einen anderen Ordner …' }));
      expect(await screen.findByRole('dialog', { name: 'In einen anderen Ordner' })).toBeInTheDocument();
      expect(calls.some((call) => call.includes('/entries'))).toBe(false);
    });

    it('no download of a disk file', async () => {
      showVm();
      await userEvent.click(await screen.findByRole('button', { name: DISK }));
      await screen.findByText(t.restore.vm.diskOnlyOther);
      expect(screen.queryByRole('link', { name: 'Herunterladen' })).not.toBeInTheDocument();
      expect(screen.queryByText('Herunterladen')).not.toBeInTheDocument();
    });

    it('description, nvram, tpm offer download and another folder, never the old place', async () => {
      showVm();
      for (const [name, path] of SMALL) {
        await userEvent.click(await screen.findByRole('button', { name }));
        const bar = await screen.findByRole('group', { name });
        expect(within(bar).getByRole('link', { name: 'Herunterladen' })).toHaveAttribute('href', downloadUrl('t1', 'v1', S1, '/', path));
        expect(within(bar).getAllByRole('button').map((one) => one.textContent)).toEqual(['In einen anderen Ordner …']);
        expect(screen.getByText(t.restore.vm.secretsNote)).toBeInTheDocument();
        expect(screen.queryByText(t.restore.vm.diskOnlyOther)).not.toBeInTheDocument();
        expect(screen.queryByText('pick-action')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'An den alten Platz …' })).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Zurück' }));
      }
      expect(picks).toEqual([]);
      expect(calls.some((call) => call.includes('/entries'))).toBe(false);
    });

    it('the secrets note stands above them', async () => {
      showVm();
      const disk = await screen.findByRole('button', { name: DISK });
      const note = screen.getByText(t.restore.vm.secretsNote);
      // Below the disk files, above „Beschreibung", „Start-Einstellungen (NVRAM)" and „TPM-Zustand".
      expect(disk.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      for (const [name] of SMALL) {
        expect(note.compareDocumentPosition(screen.getByRole('button', { name })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
    });

    it('the whole button', async () => {
      showVm();
      // A VM with its row: „Ganze VM zurückspielen …" for the state shown, no container's, no area.
      await waitFor(() => expect(stateCtxs.at(-1)).toMatchObject({ itemId: 'v1', wholeVm: { stateId: S1, stateTime: states.at(-1)!.time } }));
      expect(stateCtxs.at(-1)).not.toHaveProperty('whole');
      expect(stateCtxs.at(-1)).not.toHaveProperty('area');
      await userEvent.selectOptions(select('Stand'), S2);
      await waitFor(() => expect(stateCtxs.at(-1)).toMatchObject({ wholeVm: { stateId: S2, stateTime: '2026-11-28T03:12:00' } }));

      // A removed VM too (VD33): listed by its name and kind, every call with area=vms.
      const ov = BASE('t1', 'ov1');
      answers.set('GET /api/targets', ok([{ id: 't1', name: 'Lokale Platte', kind: 'local' }]));
      answers.set('GET /api/restore/targets/t1/former', ok([
        { itemId: 'old1', name: 'ub-test', path: '/mnt/user/ub-test', states: 1 },
        { itemId: 'ov1', name: 'Ubuntu Server', path: '', states: 1, vm: true },
      ] satisfies FormerFolder[]));
      answers.set(`GET ${BASE('t1', 'old1')}/states`, ok({ states: [stateView(S1, '2026-11-28T03:12:00')] }));
      answers.set(`GET ${BASE('t1', 'old1')}/states/${S1}/entries?path=%2F&offset=0`, ok(page([file('rest.txt')])));
      answers.set(`GET ${ov}/states?area=vms`, ok({ states: [stateView(S2, '2026-11-28T03:12:00')] }));
      answers.set(`GET /api/restore/folders/ov1/states/${S2}/roots?targetId=t1&area=vms`, ok({ roots }));
      await userEvent.selectOptions(select('Was'), 'Entfernte Einträge …');
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 't1');
      const list = await screen.findByRole('combobox', { name: 'Eintrag' });
      expect([...(list as HTMLSelectElement).options].map((one) => one.textContent)).toEqual([
        'ub-test · früher /mnt/user/ub-test', 'Ubuntu Server (VM)',
      ]);
      // A removed folder: none.
      expect(await screen.findByText('rest.txt')).toBeInTheDocument();
      expect(stateCtxs.at(-1)).not.toHaveProperty('wholeVm');
      await userEvent.selectOptions(list, 'ov1');
      await waitFor(() => expect(stateCtxs.at(-1)).toMatchObject({ itemId: 'ov1', area: 'vms', wholeVm: { stateId: S2 } }));
      await userEvent.click(await screen.findByRole('button', { name: 'TPM-Zustand' }));
      expect(await screen.findByRole('link', { name: 'Herunterladen' })).toHaveAttribute(
        'href', `${ov}/states/${S2}/download?path=%2F&root=${encodeURIComponent(`${META}/tpm`)}&area=vms`,
      );
      expect(calls.filter((call) => call.includes('ov1') && !call.includes('area=vms'))).toEqual([]);
    });

    it('a folder and a container offer no whole VM restore', async () => {
      answers.set('GET /api/restore/folders', ok([
        ...folders,
        { itemId: 'c1', name: 'Nextcloud', path: '', enabled: true, container: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }] },
      ]));
      answers.set(`GET ${BASE('t1', 'c1')}/states`, ok({ states }));
      answers.set(`GET /api/restore/folders/c1/states/${S1}/roots?targetId=t1`, ok({ roots: [] }));
      showVm();
      await screen.findByText('Mietvertrag.pdf');
      expect(stateCtxs.at(-1)).not.toHaveProperty('wholeVm');
      await userEvent.selectOptions(select('Was'), 'c1');
      await waitFor(() => expect(stateCtxs.at(-1)).toMatchObject({ itemId: 'c1', whole: { stateId: S1 } }));
      expect(stateCtxs.at(-1)).not.toHaveProperty('wholeVm');
    });
  });

  // Etappe 8 (Design 5): the program for the PC lists containers and VMs too, reads their top level from its own route
  // (host.roots), offers no whole container and no whole VM, and fetches a disk file only into a new folder.
  describe('the program for the PC', () => {
    const DISK = '/mnt/user/domains/Windows 11/vdisk1.img';
    const META = '/dev/shm/unraid-backup/vm/5f1c3a4e-0b7d-4c2a-9e61-7d3b2f8a1c90';
    const APPDATA = '/mnt/user/appdata/nextcloud';
    const PC: RestoreFolder['targets'] = [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }];
    const listed: RestoreFolder[] = [
      { itemId: 'i1', name: 'Dokumente', path: '/mnt/user/Dokumente', enabled: false, targets: PC },
      { itemId: 'c1', name: 'nextcloud', path: '', enabled: false, container: true, targets: PC },
      { itemId: 'v1', name: 'Windows 11', path: '', enabled: false, vm: true, targets: PC },
    ];
    const containerRoots: StateRoot[] = [
      { path: APPDATA, kind: 'path', type: 'dir' },
      { path: '/dev/shm/unraid-backup/container/nextcloud', kind: 'meta', type: 'dir' },
    ];
    /** The program names the size of a disk file in the state besides (sizeBytes). */
    const vmRoots = [
      { path: DISK, kind: 'vm_disk', type: 'file', sizeBytes: 100 * GB },
      { path: `${META}/vm.xml`, kind: 'vm_description', type: 'file' },
    ];
    /** The program's own route of the top level, under the opened target. */
    const rootsOf = (itemId: string) => `GET ${BASE('t1', itemId)}/states/${S1}/roots`;
    type StateCtx = Parameters<NonNullable<Parameters<typeof RestoreView>[0]['stateAction']>>[0];
    let stateCtxs: StateCtx[];

    /** As the program shows it (ProgramApp), with the buttons the app puts beside a state when it may (pages/Restore.tsx). */
    function showProgram(host: RestoreHost = programHost({ name: 'Lokale Platte', kind: 'local' })) {
      client = new QueryClient();
      stateCtxs = [];
      return render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <RestoreHostContext.Provider value={host}>
              <main>
                <RestoreView
                  formerFolders={false}
                  stateAction={(ctx) => {
                    stateCtxs.push(ctx);
                    return (
                      <>
                        {ctx.whole !== undefined && <button type="button">{t.docker.whole.button}</button>}
                        {ctx.wholeVm !== undefined && <button type="button">{t.restore.vm.wholeButton}</button>}
                      </>
                    );
                  }}
                />
              </main>
            </RestoreHostContext.Provider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    }

    beforeEach(() => {
      answers.set('GET /api/restore/folders', ok(listed));
      for (const itemId of ['c1', 'v1']) answers.set(`GET ${BASE('t1', itemId)}/states`, ok({ states }));
      answers.set(rootsOf('c1'), ok({ roots: containerRoots }));
      answers.set(rootsOf('v1'), ok({ roots: vmRoots }));
    });

    it('with whole false there is no Ganzen Container zurückspielen and no Ganze VM zurückspielen', async () => {
      // The same list with the app's host offers both: the buttons stand where the app's page puts them.
      answers.set(`GET /api/restore/folders/c1/states/${S1}/roots?targetId=t1`, ok({ roots: containerRoots }));
      answers.set(`GET /api/restore/folders/v1/states/${S1}/roots?targetId=t1`, ok({ roots: vmRoots }));
      const app = showProgram({ ...APP_HOST });
      await screen.findByText('Mietvertrag.pdf');
      await userEvent.selectOptions(select('Was'), 'c1');
      expect(await screen.findByRole('button', { name: t.docker.whole.button })).toBeInTheDocument();
      await userEvent.selectOptions(select('Was'), 'v1');
      expect(await screen.findByRole('button', { name: t.restore.vm.wholeButton })).toBeInTheDocument();
      app.unmount();

      showProgram();
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Was' }), 'c1');
      expect(await screen.findByRole('button', { name: APPDATA })).toBeInTheDocument();
      await userEvent.selectOptions(select('Was'), 'v1');
      expect(await screen.findByRole('button', { name: DISK })).toBeInTheDocument();
      expect(stateCtxs.some((ctx) => ctx.itemId === 'c1')).toBe(true);
      expect(stateCtxs.some((ctx) => ctx.itemId === 'v1')).toBe(true);
      for (const ctx of stateCtxs) {
        expect(ctx).not.toHaveProperty('whole');
        expect(ctx).not.toHaveProperty('wholeVm');
      }
      expect(screen.queryByText(t.docker.whole.button)).not.toBeInTheDocument();
      expect(screen.queryByText(t.restore.vm.wholeButton)).not.toBeInTheDocument();
    });

    it('the program lists folders, containers and VMs and asks host.roots', async () => {
      showProgram();
      const what = await screen.findByRole('combobox', { name: 'Was' });
      expect([...(what as HTMLSelectElement).options].map((one) => one.textContent)).toEqual([
        'Dokumente', t.docker.row.nameWithKind('nextcloud'), t.restore.vm.label('Windows 11'),
      ]);
      await userEvent.selectOptions(what, 'c1');
      expect(await screen.findByRole('button', { name: APPDATA })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: t.docker.restore.meta })).toBeInTheDocument();
      await userEvent.selectOptions(select('Was'), 'v1');
      expect(await screen.findByRole('button', { name: DISK })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: t.restore.vm.roots.description })).toBeInTheDocument();
      // Only the program's own route, never the app's.
      expect(calls.filter((call) => call.includes('/roots'))).toEqual([rootsOf('c1'), rootsOf('v1')]);
      // A path of the container: its tree with the root, at the program's paths.
      answers.set(`GET ${BASE('t1', 'c1')}/states/${S1}/entries?path=%2F&offset=0&root=${encodeURIComponent(APPDATA)}`, ok(page([file('config.php')])));
      await userEvent.selectOptions(select('Was'), 'c1');
      await userEvent.click(await screen.findByRole('button', { name: APPDATA }));
      expect(await screen.findByText('config.php')).toBeInTheDocument();
    });

    it('a disk file says diskSize and diskNoDownload and offers only the new folder', async () => {
      showProgram();
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Was' }), 'v1');
      await userEvent.click(await screen.findByRole('button', { name: DISK }));
      // formatBytes joins number and unit with a no-break space: compared as it is.
      const asItIs = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };
      expect(await screen.findByText(t.program.restore.diskSize(formatBytes(100 * GB)), asItIs)).toBeInTheDocument();
      expect(screen.getByText(t.program.restore.diskNoDownload)).toBeInTheDocument();
      // The app's sentence names the app: not in the program.
      expect(screen.queryByText(t.restore.vm.diskOnlyOther)).not.toBeInTheDocument();
      const bar = screen.getByRole('group', { name: DISK });
      expect(within(bar).getAllByRole('button').map((one) => one.textContent)).toEqual(['In einen anderen Ordner …']);
      expect(screen.queryByRole('link', { name: 'Herunterladen' })).not.toBeInTheDocument();
      expect(screen.queryByText('Herunterladen')).not.toBeInTheDocument();
      // Without a size the program says only that it cannot be downloaded.
      await userEvent.click(screen.getByRole('button', { name: 'Zurück' }));
      answers.set(rootsOf('v1'), ok({ roots: [{ path: DISK, kind: 'vm_disk', type: 'file', sizeBytes: null }] }));
      await act(async () => {
        await client.invalidateQueries({ queryKey: ['restore', 'roots'] });
      });
      await userEvent.click(await screen.findByRole('button', { name: DISK }));
      expect(await screen.findByText(t.program.restore.diskNoDownload)).toBeInTheDocument();
      expect(screen.queryByText(/Diese Plattendatei ist/)).not.toBeInTheDocument();
    });

    it('the app says its own sentence for a disk file, as before', async () => {
      answers.set(`GET /api/restore/folders/v1/states/${S1}/roots?targetId=t1`, ok({ roots: vmRoots }));
      showProgram({ ...APP_HOST });
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Was' }), 'v1');
      await userEvent.click(await screen.findByRole('button', { name: DISK }));
      expect(await screen.findByText(t.restore.vm.diskOnlyOther)).toBeInTheDocument();
      expect(screen.queryByText(t.program.restore.diskNoDownload)).not.toBeInTheDocument();
      expect(screen.queryByText(/Diese Plattendatei ist/)).not.toBeInTheDocument();
    });
  });
});
