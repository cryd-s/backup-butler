import type {
  BrowseResponse,
  LiveRun,
  Overview as OverviewData,
  OverviewArea,
  OverviewItem,
  OverviewPair,
  Schedule,
  StateResponse,
  TargetKind,
  TargetView,
} from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiFailure,
  addFolder,
  getStick,
  browse,
  bulkEntries,
  cancelRun,
  closeConnectHint,
  confirmSize,
  getFolderSizes,
  getOverview,
  getSubfolders,
  getTargets,
  markDockerSeen,
  markVmsSeen,
  patchContainer,
  patchVm,
  removeItem,
  removeItemWithBackups,
  saveItemSettings,
  startRun,
  updateItem,
} from '../api.ts';
import { formatBytes } from '../format.ts';
import { errorText, t } from '../strings.ts';
import { containerItem, dockerArea, okPair } from '../test/docker-fixture.ts';
import {
  daysUntil, demoFixture, emptyFixture, fixtureNow, folderItem, reasonOf, targetExtras, vmArea, vmItem,
} from '../test/overview-fixture.ts';
import { forgetSections, rememberSectionsOpen } from '../test/sections.ts';
import { Overview } from './Overview.tsx';

let sessionState: StateResponse;
const refresh = vi.fn();
/** What the live stream shows; by default none, as outside its provider. */
let streamRun: LiveRun | null = null;
let endedRunId: string | null = null;

vi.mock('../events.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../events.ts')>()),
  useLiveRun: () => streamRun,
  useEndedRunId: () => endedRunId,
}));

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getOverview: vi.fn(),
  addFolder: vi.fn(),
  getStick: vi.fn(),
  getSubfolders: vi.fn(),
  updateItem: vi.fn(),
  removeItem: vi.fn(),
  removeItemWithBackups: vi.fn(),
  saveItemSettings: vi.fn(),
  confirmSize: vi.fn(),
  patchContainer: vi.fn(),
  markDockerSeen: vi.fn(),
  markVmsSeen: vi.fn(),
  patchVm: vi.fn(),
  getTargets: vi.fn(),
  startRun: vi.fn(),
  cancelRun: vi.fn(),
  browse: vi.fn(),
  getFolderSizes: vi.fn(),
  closeConnectHint: vi.fn(),
  bulkEntries: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ state: sessionState, refresh }) }));

/** A value that is not known. */
const DASH = '\u2013';
const IDLE = 'Sobald Ziele und Ordner eingerichtet sind, steht hier, ob alles gesichert ist.';
const READY = 'Alles ist eingerichtet. Starte das erste Backup mit \u201eJetzt sichern\u201c.';
const NO_TARGET = 'Für die Ordner ist noch kein Ziel angelegt. Lege eines unter \u201eEinstellungen\u201c an.';
const SHRUNK_TEXT =
  'Der Ordner ist viel kleiner als zuvor. Bis du bestätigst oder der Ordner wieder mindestens halb so groß ist wie zuvor, entfernt die App keine alten Stände von ihm. Bestätigst du, entfernt sie ab dem nächsten Backup, das in Ordnung war, wieder alte Stände nach der Aufbewahrung; Speicherplatz gibt erst das Aufräumen frei. Bestätige nur, wenn der Ordner wirklich so klein sein soll, zum Beispiel weil du Dateien gelöscht oder Unterordner abgewählt hast; fehlt eine Platte, häng sie wieder ein.';
/** German quotation marks around a name. */
const quoted = (name: string) => `\u201e${name}\u201c`;

const GB = 1_000_000_000;

let client: QueryClient;

function renderOverview() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <main>
          <Overview />
        </main>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** A copy of the demo overview with the folders area changed. */
function withFolders(change: (folders: OverviewArea, overview: OverviewData) => void): OverviewData {
  const overview = structuredClone(demoFixture);
  const folders = overview.areas.find((area) => area.kind === 'folders');
  if (folders === undefined) throw new Error('fixture changed');
  change(folders, overview);
  return overview;
}

/** Takes the page away, and what it asked for. */
function unmountAll(): void {
  cleanup();
  client.clear();
}

function itemOf(folders: OverviewArea, name: string): OverviewItem {
  const item = folders.items.find((candidate) => candidate.name === name);
  if (item === undefined) throw new Error(`no item ${name}`);
  return item;
}

/** The entry of a name: its whole `li`, the head and, when open, the opened part. */
function rowOf(name: string): HTMLElement {
  const row = screen.getByText(name, { selector: '.it-name' }).closest<HTMLElement>('li.it');
  if (row === null) throw new Error(`no entry for ${name}`);
  return row;
}

/** The head of an entry: name, state, meta. */
const headOf = (name: string): HTMLElement => rowOf(name).querySelector<HTMLElement>('.it-head')!;

/** The opened part of an entry, found by the button that opens it. */
function detailsOf(toggle: HTMLElement): HTMLElement {
  const id = toggle.getAttribute('aria-controls');
  const details = id === null ? null : document.getElementById(id);
  if (details === null) throw new Error('entry not open');
  return details;
}

/** Opens an entry by the button with its name (unless it is open) and gives its opened part. */
async function openItem(name: string): Promise<HTMLElement> {
  const toggle = await screen.findByRole('button', { name });
  if (toggle.getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle);
  return detailsOf(toggle);
}

/**
 * The switch of an entry: it stands before its name, in the head (beta, 20.12.2026). The entry is opened as well: the
 * tests of the switching want to see that it stays open.
 */
async function switchOf(name: string): Promise<HTMLElement> {
  await openItem(name);
  return within(headOf(name)).getByRole('switch', { name: `${name} sichern` });
}

/** The heading of the group an entry stands in, without its count. */
function groupOf(name: string): string | null {
  const group = rowOf(name).closest('.it-group');
  return group?.querySelector('.it-group-title')?.firstChild?.textContent ?? null;
}

/** The group of the folders with this heading. */
function groupNamed(title: string): HTMLElement | null {
  const heading = screen
    .queryAllByRole('heading', { level: 3 })
    .find((candidate) => candidate.classList.contains('it-group-title') && candidate.firstChild?.textContent === title);
  return heading?.closest<HTMLElement>('.it-group') ?? null;
}

/** The names in a group, in their order. */
function namesIn(title: string): string[] {
  const group = groupNamed(title);
  if (group === null) throw new Error(`no group ${title}`);
  return [...group.querySelectorAll('.it-name')].map((name) => name.textContent ?? '');
}

/** The count behind the heading of a group. */
const countOf = (title: string): string | null | undefined => groupNamed(title)?.querySelector('.it-count')?.textContent;

/** The headings of the groups of the folders, in their order. */
const groupTitles = (): (string | null | undefined)[] =>
  [...document.querySelectorAll('.it-group-title')].map((heading) => heading.firstChild?.textContent);

/** The area of the folders: since stage 11 the group „Ordner", a Section like Docker and VMs (T4.9). */
const folderArea = (): HTMLElement => screen.getByRole('heading', { level: 2, name: /^Ordner/ }).closest<HTMLElement>('section')!;

/** The toggle in the head of a group, with its title, count and attention. */
const groupToggle = (kind: 'folders' | 'docker' | 'vms'): HTMLElement =>
  document.getElementById(`bereich-${kind}`)!.querySelector<HTMLElement>('.ov-section-toggle')!;

const dialog = () => screen.getByRole('dialog');

/** The innermost element whose whole text is `text`, also when it lies in several pieces. */
const wholeText = (text: string) => (_content: string, element: Element | null) =>
  element !== null && element.textContent === text && ![...element.children].some((child) => child.textContent === text);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function target(partial: Partial<TargetView> = {}): TargetView {
  return {
    id: 't1',
    name: 'Lokale Platte',
    lastPrunedAt: null,
    kind: 'local',
    usedBytes: null,
    freeBytes: null,
    totalBytes: null,
    reachable: true,
    inUse: false,
    ...targetExtras('/mnt/disk2/backup'),
    ...partial,
  };
}

const sharesRoot: BrowseResponse = {
  root: 'shares',
  path: '/mnt/user',
  parent: null,
  entries: [
    { name: 'Dokumente', path: '/mnt/user/Dokumente' },
    { name: 'Fotos', path: '/mnt/user/Fotos' },
  ],
};
const dokumente: BrowseResponse = {
  root: 'shares',
  path: '/mnt/user/Dokumente',
  parent: '/mnt/user',
  entries: ['Verträge', 'Steuer', 'Scans', 'Downloads'].map((name) => ({ name, path: `/mnt/user/Dokumente/${name}` })),
};
const fotos: BrowseResponse = { root: 'shares', path: '/mnt/user/Fotos', parent: '/mnt/user', entries: [] };

function browseShares(_root: 'shares' | 'data', path?: string): Promise<BrowseResponse> {
  if (path === undefined) return Promise.resolve(sharesRoot);
  if (path === dokumente.path) return Promise.resolve(dokumente);
  if (path === fotos.path) return Promise.resolve(fotos);
  return Promise.reject(new ApiFailure(404, 'path_not_found'));
}

beforeEach(() => {
  vi.resetAllMocks();
  // Only the clock is fake, so the relative dates of the fixture stay stable.
  vi.useFakeTimers({ now: fixtureNow, toFake: ['Date'] });
  localStorage.clear();
  // The tests look inside the groups: this browser remembers them open. The first visit has its own tests (stage 12).
  rememberSectionsOpen();
  streamRun = null;
  endedRunId = null;
  sessionState = {
    setupDone: true, loggedIn: true, demo: true, username: 'chef', version: '0.1.0',
    setupCodeNeeded: false,
    backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true, connectAllowed: false, connectHint: false, assistantOpen: false,
  };
  vi.mocked(getOverview).mockResolvedValue(demoFixture);
  vi.mocked(getSubfolders).mockResolvedValue([]);
  vi.mocked(getStick).mockResolvedValue({ state: 'off' });
  vi.mocked(getFolderSizes).mockResolvedValue({ status: 'none' });
  vi.mocked(getTargets).mockResolvedValue([target()]);
  vi.mocked(browse).mockImplementation(browseShares);
  vi.mocked(startRun).mockResolvedValue({ runId: 'r1' });
  vi.mocked(cancelRun).mockResolvedValue();
});

afterEach(() => {
  client.clear();
  vi.useRealTimers();
});

describe('Overview', () => {
  it('lists areas, the groups of the folders and the counts of docker and vms', async () => {
    renderOverview();
    expect(await screen.findByText('Dokumente')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Übersicht' })).toBeInTheDocument();
    // Since stage 11 the folders have a head like Docker and VMs, with the count of the whole area (T4.9, T4.10).
    expect(groupToggle('folders')).toHaveTextContent('2 von 3 gesichert');
    expect(namesIn('In Ordnung')).toEqual(['Dokumente', 'Fotos']);
    expect(countOf('In Ordnung')).toBe('2');
    expect(namesIn('Ausgeschaltet')).toEqual(['Medien']);
    expect(groupToggle('docker')).toHaveTextContent('3 von 4 gesichert');
    expect(groupToggle('vms')).toHaveTextContent('1 von 2 gesichert');
    // Only the folders have a plan of targets; the examples of docker and VMs have none.
    expect(screen.getByText('Lokale Platte nur von Hand')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'ändern' })).toHaveLength(1);
    // Behind the name, quiet: no line under the name (beta, 20.12.2026).
    expect(screen.getByText('3 von 4 Unterordnern')).toHaveClass('it-tags');
    expect(screen.getByText('alle 6 Unterordner')).toBeInTheDocument();
    // A folder without subfolders says nothing about them.
    expect(within(rowOf('Medien')).queryByText(/Unterordner/)).not.toBeInTheDocument();
    expect(screen.getAllByText('nicht gesichert')).toHaveLength(3);
  });

  it('shows the sections in the order of the data', async () => {
    vi.mocked(getOverview).mockResolvedValue({ ...demoFixture, areas: [...demoFixture.areas].reverse() });
    renderOverview();
    await screen.findByText('Dokumente');
    // The titles of the groups (the map has its own fixed order).
    const titles = [...document.querySelectorAll<HTMLElement>('.ov-section-title')];
    expect(titles.map((title) => title.textContent)).toEqual(['VMs', 'Docker', 'Ordner']);
    for (const title of titles) expect(title.closest('h2')).not.toBeNull();
  });

  it('shows the status of the whole server', async () => {
    renderOverview();
    expect(await screen.findByText('Alles gesichert')).toBeInTheDocument();
    expect(screen.getByText('heute 03:00')).toBeInTheDocument();
    expect(screen.getByText('Nicht geplant')).toBeInTheDocument();
    // „Gesichert" stands in the head of the panel „Gesicherte Menge" (T4.2, T4.8).
    expect(screen.getByText('Gesichert').closest('dl')).toHaveTextContent('360 GB auf 1 Ziel');
  });

  it('shows size, last backup and duration of each entry', async () => {
    renderOverview();
    await screen.findByText('Dokumente');
    // No table: no column heads (the one table of the page is the calendar).
    expect(within(folderArea()).queryByRole('columnheader')).not.toBeInTheDocument();
    const dokumente = within(headOf('Dokumente'));
    expect(dokumente.getByText('48 GB')).toHaveClass('it-size');
    // The words say the time already: the meta does not say it again.
    expect(dokumente.getByText('vor 9 Stunden')).toHaveClass('ov-when-ok');
    expect(dokumente.queryByText(/Letztes Backup/)).not.toBeInTheDocument();
    expect(await switchOf('Dokumente')).toHaveAttribute('aria-checked', 'true');
    expect(within(rowOf('Dokumente')).getByText('1 min 40')).toBeInTheDocument();
    const medien = within(headOf('Medien'));
    // Before the first backup the size is not known.
    expect(medien.getByText(DASH)).toHaveClass('it-size');
    expect(medien.getByText('nicht gesichert')).toBeInTheDocument();
    expect(await switchOf('Medien')).toHaveAttribute('aria-checked', 'false');
    expect(within(rowOf('Home Assistant')).getByText('vor 2 Tagen')).toBeInTheDocument();
    expect(within(rowOf('Vaultwarden')).getByText('80 MB')).toHaveClass('it-size');
  });

  // Warning and error are always told by a word, never by the colour of the dot alone.
  const pairOf = (state: OverviewPair['state'], over: Partial<OverviewPair> = {}): OverviewPair => ({
    targetId: 't1', targetName: 'Lokale Platte', kind: 'local', state, lastSuccessAt: '2026-12-01T03:00:00', nextDueAt: null, overdueDays: null,
    upload: null, copiedFrom: null, ...over,
  });
  // The words of the state and, when they do not say the time, the meta „Letztes Backup …": two checks, no joined text.
  it.each([
    ['backed up', {}, 'vor 9 Stunden', 'ov-when-ok', 'ok', null],
    ['never backed up', { lastBackupAt: null, pairs: [pairOf('waiting', { lastSuccessAt: null })] }, 'wartet auf das erste Backup', 'ov-when-run', 'run', null],
    [
      'first backup failed',
      { lastBackupAt: null, pairs: [pairOf('failed', { lastSuccessAt: null })] },
      'Lokale Platte fehlgeschlagen',
      'ov-when-error',
      'error',
      null,
    ],
    ['last attempt failed after a success', { pairs: [pairOf('failed')] }, 'Lokale Platte fehlgeschlagen', 'ov-when-error', 'error', 'Letztes Backup vor 9 Stunden'],
    ['incomplete', { pairs: [pairOf('unreadable')] }, 'Lokale Platte unvollständig', 'ov-when-warning', 'warning', 'Letztes Backup vor 9 Stunden'],
    [
      'overdue',
      { pairs: [pairOf('overdue', { overdueDays: 8 })] },
      'Lokale Platte seit 8 Tagen nicht',
      'ov-when-warning',
      'warning',
      'Letztes Backup vor 9 Stunden',
    ],
    ['shrunk', { lastWarning: 'shrunk' }, 'vor 9 Stunden, viel kleiner als zuvor', 'ov-when-warning', 'warning', null],
  ] as const)('tells the state of an entry: %s', async (_case, change, text, className, shape, meta) => {
    vi.mocked(getOverview).mockResolvedValue(
      withFolders((folders) => {
        Object.assign(itemOf(folders, 'Dokumente'), change);
      }),
    );
    renderOverview();
    await screen.findByText('Dokumente');
    const say = within(headOf('Dokumente')).getByText(text);
    expect(say).toHaveClass(className);
    // Beside the words, the shape of the state.
    expect(say.closest('.it-say')?.querySelector(`svg[data-kind="${shape}"]`)).not.toBeNull();
    const last = rowOf('Dokumente').querySelector('.it-last');
    if (meta === null) expect(last).toBeNull();
    else expect(last).toHaveTextContent(meta);
  });

  it('names the targets of a folder in its row, each with the shape of its state, without opening it (Etappe 17)', async () => {
    vi.mocked(getOverview).mockResolvedValue(
      withFolders((folders) => {
        itemOf(folders, 'Dokumente').pairs = [pairOf('ok'), pairOf('overdue', { targetId: 't2', targetName: 'Hetzner', overdueDays: 8 })];
        itemOf(folders, 'Medien').pairs = [pairOf('failed', { lastSuccessAt: null })];
      }),
    );
    renderOverview();
    await screen.findByText('Dokumente');
    const line = headOf('Dokumente').querySelector<HTMLElement>('.it-targets')!;
    expect(line).toHaveTextContent('Ziele: Lokale Platte: in Ordnung, Hetzner: überfällig');
    const marks = [...line.querySelectorAll('.it-target')];
    expect(marks.map((mark) => mark.querySelector('svg.si')?.getAttribute('data-kind'))).toEqual(['ok', 'warning']);
    expect(rowOf('Dokumente').querySelector('.it-more')).toBeNull();
    // A switched-off folder: where it would go, without a state.
    const off = headOf('Medien').querySelector<HTMLElement>('.it-targets')!;
    expect(off).toHaveTextContent('Ziele: Lokale Platte: ausgeschaltet');
    expect(off.querySelector('svg.si')).toHaveAttribute('data-kind', 'off');
  });

  it('keeps what a switched-off folder never backed up shows, also after a failure', async () => {
    vi.mocked(getOverview).mockResolvedValue(
      withFolders((folders) => {
        itemOf(folders, 'Medien').pairs = [pairOf('failed', { lastSuccessAt: null })];
      }),
    );
    renderOverview();
    await screen.findByText('Medien');
    expect(within(rowOf('Medien')).getByText('nicht gesichert')).toBeInTheDocument();
    expect(within(rowOf('Medien')).queryByText(/fehlgeschlagen/)).not.toBeInTheDocument();
  });

  it('counts the folders in their groups, and the entries of docker and vms that are switched on and backed up', async () => {
    const overview = withFolders((folders) => {
      for (const item of folders.items) Object.assign(item, { enabled: true, lastBackupAt: null, pairs: [] });
    });
    const [, docker, vms] = overview.areas;
    docker!.items[0]!.pairs = [];
    vms!.items[0]!.pairs = [];
    vi.mocked(getOverview).mockResolvedValue(overview);
    renderOverview();
    await screen.findByText('Dokumente');
    // Switched on and never backed up: all three wait for their first backup.
    expect(groupTitles()).toEqual(['Läuft noch']);
    expect(countOf('Läuft noch')).toBe('3');
    expect(screen.getByText('2 von 4 gesichert')).toBeInTheDocument();
    expect(screen.getByText('0 von 2 gesichert')).toBeInTheDocument();
  });

  it('shows the empty texts', async () => {
    vi.mocked(getOverview).mockResolvedValue(emptyFixture);
    sessionState = { ...sessionState, demo: false };
    renderOverview();
    expect(await screen.findByText('Noch keine Ordner ausgewählt.')).toBeInTheDocument();
    expect(screen.getByText('Docker meldet keine Container.')).toBeInTheDocument();
    expect(screen.getByText('Auf diesem Server gibt es keine VM.')).toBeInTheDocument();
    expect(screen.getByText('Noch nichts gesichert')).toBeInTheDocument();
    expect(screen.queryByText(/\d+ von \d+ gesichert/)).not.toBeInTheDocument();
    // No entry, no group.
    expect(groupTitles()).toEqual([]);
    // Without a target the plan says so.
    expect(screen.getByText('noch kein Ziel')).toBeInTheDocument();
    // Nothing switched on: nothing to start.
    expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ordner hinzufügen' })).toBeInTheDocument();
    // Only the folders area has targets to change.
    expect(screen.getAllByRole('link', { name: 'ändern' })).toHaveLength(1);
  });

  it('offers a retry when loading fails', async () => {
    vi.mocked(getOverview).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    renderOverview();
    expect(await screen.findByText('Der Server antwortet nicht. Läuft der Container?')).toBeInTheDocument();
    // A box of what to do: the shape of an error, the sentence, the button.
    const box = screen.getByRole('alert');
    expect(box).toHaveClass('todo', 'todo-error');
    expect(box.querySelector('svg[data-kind="error"]')).not.toBeNull();
    await userEvent.click(within(box).getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByText('Dokumente')).toBeInTheDocument();
  });

  it('says that a new folder waits for its first backup', async () => {
    const waiting = withFolders((folders) => {
      folders.items.push(folderItem({
        id: 'i4', name: 'Projekte', subfolders: { selected: 2, total: 2 }, targetIds: ['t1'], pairs: [pairOf('waiting', { lastSuccessAt: null })],
      }));
    });
    vi.mocked(getOverview).mockResolvedValue(waiting);
    const { unmount } = renderOverview();
    expect(await screen.findByText('wartet auf das erste Backup')).toBeInTheDocument();
    expect(within(headOf('Projekte')).getByText('wartet auf das erste Backup')).toHaveClass('ov-when-run');
    expect(groupOf('Projekte')).toBe('Läuft noch');
    expect(within(headOf('Projekte')).getByText(DASH)).toBeInTheDocument();
    unmount();
    client.clear();

    vi.mocked(getOverview).mockResolvedValue(
      withFolders((folders) => {
        folders.items.push(folderItem({ id: 'i4', name: 'Projekte', enabled: false }));
      }),
    );
    renderOverview();
    await screen.findByText('Projekte');
    expect(screen.queryByText('wartet auf das erste Backup')).not.toBeInTheDocument();
    expect(within(rowOf('Projekte')).getByText('nicht gesichert')).toBeInTheDocument();
    expect(groupOf('Projekte')).toBe('Ausgeschaltet');
  });

  it('Ordner nicht gefunden is said once, in the state', async () => {
    vi.mocked(getOverview).mockResolvedValue(
      withFolders((folders) => {
        Object.assign(itemOf(folders, 'Dokumente'), { sourceMissing: true, subfolders: null });
      }),
    );
    renderOverview();
    await screen.findByText('Dokumente');
    const said = within(rowOf('Dokumente')).getAllByText('Ordner nicht gefunden');
    expect(said).toHaveLength(1);
    expect(said[0]).toHaveClass('ov-when-warning');
    expect(said[0]!.closest('.it-say')).not.toBeNull();
    expect(groupOf('Dokumente')).toBe('Bitte ansehen');
    expect(within(rowOf('Dokumente')).queryByText(/Unterordner/)).not.toBeInTheDocument();
    expect(within(rowOf('Fotos')).queryByText('Ordner nicht gefunden')).not.toBeInTheDocument();
  });

  it('still says a folder is gone when it is switched off', async () => {
    vi.mocked(getOverview).mockResolvedValue(
      withFolders((folders) => {
        Object.assign(itemOf(folders, 'Medien'), { sourceMissing: true, subfolders: null });
      }),
    );
    renderOverview();
    await screen.findByText('Medien');
    // The state says „nicht gesichert"; the warning sign behind the name says the folder is gone, once.
    const said = within(rowOf('Medien')).getAllByText('Ordner nicht gefunden');
    expect(said).toHaveLength(1);
    expect(said[0]!.closest('button')).toHaveAttribute('data-hint', 'warn');
  });

  it('shows the demo examples for docker and vms with their state, without a switch and without a button', async () => {
    renderOverview();
    await screen.findByText('Nextcloud');
    expect(within(headOf('Nextcloud')).getByText('vor 9 Stunden')).toHaveClass('ov-when-ok');
    expect(within(headOf('Plex')).getByText('nicht gesichert')).toHaveClass('ov-never');
    for (const name of ['Nextcloud', 'Plex', 'Windows 11']) {
      expect(screen.queryByRole('switch', { name: `${name} sichern` })).not.toBeInTheDocument();
      // The examples open nothing.
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
    // The folders are real, also in the demo.
    expect(await switchOf('Medien')).toBeEnabled();
    expect(updateItem).not.toHaveBeenCalled();
  });

  describe('switching', () => {
    it('switches an item off on the server', async () => {
      const off = withFolders((folders) => {
        itemOf(folders, 'Dokumente').enabled = false;
      });
      vi.mocked(getOverview).mockResolvedValueOnce(demoFixture).mockResolvedValue(off);
      vi.mocked(updateItem).mockResolvedValue(itemOf(off.areas[0]!, 'Dokumente'));
      renderOverview();
      await userEvent.click(await switchOf('Dokumente'));
      expect(updateItem).toHaveBeenCalledWith('i1', { enabled: false });
      await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(groupOf('Dokumente')).toBe('Ausgeschaltet'));
      expect(screen.getByRole('switch', { name: 'Dokumente sichern' })).toHaveAttribute('aria-checked', 'false');
    });

    it('a switched entry wanders to its new group, stays open and keeps the focus on its switch', async () => {
      const off = withFolders((folders) => {
        itemOf(folders, 'Dokumente').enabled = false;
      });
      const answer = deferred<OverviewItem>();
      vi.mocked(getOverview).mockResolvedValueOnce(demoFixture).mockResolvedValue(off);
      vi.mocked(updateItem).mockReturnValue(answer.promise);
      renderOverview();
      const before = await switchOf('Dokumente');
      expect(groupOf('Dokumente')).toBe('In Ordnung');
      await userEvent.click(before);
      // It wanders when the server has answered, not at the click.
      expect(groupOf('Dokumente')).toBe('In Ordnung');
      answer.resolve(itemOf(off.areas[0]!, 'Dokumente'));
      await waitFor(() => expect(groupOf('Dokumente')).toBe('Ausgeschaltet'));
      await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(2));
      expect(namesIn('Ausgeschaltet')).toEqual(['Dokumente', 'Medien']);
      expect(namesIn('In Ordnung')).toEqual(['Fotos']);
      // Still open, and the focus stands on its switch.
      const toggle = screen.getByRole('button', { name: 'Dokumente' });
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      const after = within(headOf('Dokumente')).getByRole('switch', { name: 'Dokumente sichern' });
      expect(after).toHaveAttribute('aria-checked', 'false');
      await waitFor(() => expect(after).toHaveFocus());
      // The other entries kept their state: Fotos is still closed.
      expect(screen.getByRole('button', { name: 'Fotos' })).toHaveAttribute('aria-expanded', 'false');
    });

    it('puts the focus on the moved switch once: Tab onward while the overview still loads keeps it where it went', async () => {
      const off = withFolders((folders) => {
        itemOf(folders, 'Dokumente').enabled = false;
      });
      const reload = deferred<OverviewData>();
      vi.mocked(getOverview).mockResolvedValueOnce(demoFixture).mockReturnValueOnce(reload.promise).mockResolvedValue(off);
      vi.mocked(updateItem).mockResolvedValue(itemOf(off.areas[0]!, 'Dokumente'));
      renderOverview();
      await userEvent.click(await switchOf('Dokumente'));
      await waitFor(() => expect(groupOf('Dokumente')).toBe('Ausgeschaltet'));
      const after = within(headOf('Dokumente')).getByRole('switch', { name: 'Dokumente sichern' });
      await waitFor(() => expect(after).toHaveFocus());
      // On with Tab, inside the same entry, while the overview is still loaded again.
      await userEvent.tab();
      const onward = document.activeElement;
      expect(onward).not.toBe(after);
      expect(rowOf('Dokumente').contains(onward)).toBe(true);
      reload.resolve(off);
      await waitFor(() => expect(client.isFetching({ queryKey: ['overview'] })).toBe(0));
      expect(document.activeElement).toBe(onward);
    });

    it('gives up the focus on the switch when its entry was closed before the overview came again', async () => {
      const off = withFolders((folders) => {
        itemOf(folders, 'Dokumente').enabled = false;
      });
      const reload = deferred<OverviewData>();
      vi.mocked(getOverview).mockResolvedValueOnce(demoFixture).mockReturnValueOnce(reload.promise).mockResolvedValue(off);
      vi.mocked(updateItem).mockResolvedValue(itemOf(off.areas[0]!, 'Dokumente'));
      renderOverview();
      await userEvent.click(await switchOf('Dokumente'));
      await waitFor(() => expect(groupOf('Dokumente')).toBe('Ausgeschaltet'));
      // Closed before the reload ends: the focus went to the name, and the wish ends with the reload.
      const entryButton = screen.getByRole('button', { name: 'Dokumente' });
      await userEvent.click(entryButton);
      expect(entryButton).toHaveAttribute('aria-expanded', 'false');
      reload.resolve(off);
      await waitFor(() => expect(client.isFetching({ queryKey: ['overview'] })).toBe(0));
      // Later: open again, go to „Wohin und wie lange", and the overview comes again (timer, event, window focus).
      await userEvent.click(entryButton);
      const where = within(detailsOf(entryButton)).getByRole('button', { name: t.overview.whereAndHowLong });
      where.focus();
      const later = deferred<OverviewData>();
      vi.mocked(getOverview).mockReturnValueOnce(later.promise);
      // The query tells its watchers after a timeout of 0: the page draws itself while it loads.
      await act(async () => {
        void client.refetchQueries({ queryKey: ['overview'] });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(client.isFetching({ queryKey: ['overview'] })).toBe(1);
      expect(where).toHaveFocus();
      later.resolve(off);
      await waitFor(() => expect(client.isFetching({ queryKey: ['overview'] })).toBe(0));
      expect(where).toHaveFocus();
    });

    it('works outside the demo as well', async () => {
      sessionState = { ...sessionState, demo: false };
      vi.mocked(updateItem).mockResolvedValue(itemOf(demoFixture.areas[0]!, 'Medien'));
      renderOverview();
      await userEvent.click(await switchOf('Medien'));
      expect(updateItem).toHaveBeenCalledWith('i3', { enabled: true });
    });

    it('locks the switch while the change is sent and puts it back after a failure', async () => {
      const answer = deferred<OverviewItem>();
      vi.mocked(updateItem).mockReturnValue(answer.promise);
      renderOverview();
      const medien = await switchOf('Medien');
      await userEvent.click(medien);
      expect(medien).toBeDisabled();
      expect(medien).toHaveAttribute('aria-checked', 'true');
      answer.reject(new ApiFailure(500, 'internal_error'));
      expect(await within(rowOf('Medien')).findByRole('alert')).toHaveTextContent(
        'Das hat nicht geklappt. Im Log des Containers steht mehr.',
      );
      expect(medien).toBeEnabled();
      expect(medien).toHaveAttribute('aria-checked', 'false');
      expect(getOverview).toHaveBeenCalledTimes(1);
    });

    it('asks for the login again when the session has ended', async () => {
      vi.mocked(updateItem).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
      renderOverview();
      await userEvent.click(await switchOf('Medien'));
      await waitFor(() => expect(refresh).toHaveBeenCalled());
    });

    it('loads the overview again when the entry was removed elsewhere', async () => {
      vi.mocked(updateItem).mockRejectedValue(new ApiFailure(404, 'not_found'));
      renderOverview();
      await userEvent.click(await switchOf('Medien'));
      expect(await within(rowOf('Medien')).findByRole('alert')).toHaveTextContent('Das gibt es nicht mehr.');
      await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(2));
    });
  });

  describe('an entry opened', () => {
    const subfolders = [
      { name: 'Verträge', selected: true },
      { name: 'Steuer', selected: true },
      { name: 'Downloads', selected: false },
      { name: 'Scans', selected: true },
    ];

    it('opens an entry and deselects a subfolder', async () => {
      vi.mocked(getSubfolders).mockResolvedValue(subfolders);
      vi.mocked(updateItem).mockImplementation((id, patch) =>
        Promise.resolve({ ...itemOf(demoFixture.areas[0]!, 'Dokumente'), id, ...patch }),
      );
      renderOverview();
      const toggle = await screen.findByRole('button', { name: 'Dokumente' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(getSubfolders).not.toHaveBeenCalled();
      await userEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(getSubfolders).toHaveBeenCalledWith('i1');
      const details = within(detailsOf(toggle));
      const scans = await details.findByRole('checkbox', { name: 'Scans' });
      expect(scans).toBeChecked();
      expect(details.getByRole('checkbox', { name: 'Downloads' })).not.toBeChecked();
      expect(
        details.getByText(`Dateien direkt in ${quoted('Dokumente')} und neue Unterordner werden mitgesichert.`),
      ).toBeInTheDocument();
      // Which folder the entry stands for.
      expect(details.getByText(wholeText('/mnt/user/Dokumente'))).toBeInTheDocument();

      await userEvent.click(scans);
      expect(updateItem).toHaveBeenCalledWith('i1', { excluded: ['Downloads', 'Scans'] });
      await waitFor(() => expect(scans).toBeEnabled());
      expect(scans).not.toBeChecked();
      // The whole new list each time.
      await userEvent.click(details.getByRole('checkbox', { name: 'Downloads' }));
      expect(updateItem).toHaveBeenLastCalledWith('i1', { excluded: ['Scans'] });
      await waitFor(() => expect(vi.mocked(getOverview).mock.calls.length).toBeGreaterThan(1));
    });

    it('locks the subfolders while a change is sent and puts them back after a failure', async () => {
      vi.mocked(getSubfolders).mockResolvedValue(subfolders);
      const answer = deferred<OverviewItem>();
      vi.mocked(updateItem).mockReturnValue(answer.promise);
      renderOverview();
      const details = within(await openItem('Dokumente'));
      const steuer = await details.findByRole('checkbox', { name: 'Steuer' });
      await userEvent.click(steuer);
      expect(steuer).not.toBeChecked();
      expect(steuer).toBeDisabled();
      expect(details.getByRole('checkbox', { name: 'Scans' })).toBeDisabled();
      answer.reject(new ApiFailure(0, 'network'));
      expect(await details.findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
      expect(steuer).toBeChecked();
      expect(steuer).toBeEnabled();
    });

    it('shows a subfolder as stored when ticking it was answered with 504', async () => {
      vi.mocked(getSubfolders).mockResolvedValue(subfolders);
      vi.mocked(updateItem).mockRejectedValue(new ApiFailure(504, 'timed_out'));
      renderOverview();
      const details = within(await openItem('Dokumente'));
      const downloads = await details.findByRole('checkbox', { name: 'Downloads' });
      expect(downloads).not.toBeChecked();
      await userEvent.click(downloads);
      expect(updateItem).toHaveBeenCalledWith('i1', { excluded: [] });
      expect(await details.findByRole('alert')).toHaveTextContent(errorText('timed_out'));
      expect(downloads).toBeEnabled();
      expect(downloads).not.toBeChecked();
      expect(client.getQueryData(['subfolders', 'i1'])).toEqual(subfolders);
    });

    describe('Ordner auslassen', () => {
      const texts = t.excludeFolders;
      const withDeeper = (excludedPaths?: string[], path?: string | null) =>
        withFolders((folders) => {
          const item = itemOf(folders, 'Dokumente');
          if (excludedPaths !== undefined) item.excludedPaths = excludedPaths;
          if (path !== undefined) item.path = path;
        });

      it('opens the dialog at the folder with the deselected subfolders and the deeper ones chosen, and sends both lists', async () => {
        vi.mocked(getSubfolders).mockResolvedValue(subfolders);
        vi.mocked(getOverview).mockResolvedValue(withDeeper(['Scans/2025']));
        vi.mocked(updateItem).mockImplementation((id, patch) =>
          Promise.resolve({ ...itemOf(demoFixture.areas[0]!, 'Dokumente'), id, ...patch }),
        );
        renderOverview();
        const details = within(await openItem('Dokumente'));
        await details.findByRole('checkbox', { name: 'Scans' });
        await userEvent.click(details.getByRole('button', { name: texts.open }));
        expect(browse).toHaveBeenCalledWith('shares', '/mnt/user/Dokumente');
        await waitFor(() => expect(getFolderSizes).toHaveBeenCalledWith('i1', '/mnt/user/Dokumente'));
        const dlg = within(screen.getByRole('dialog', { name: texts.title }));
        expect(await dlg.findByText('2 Ordner werden ausgelassen.')).toBeInTheDocument();
        expect(dlg.getByRole('button', { name: 'Downloads wieder sichern' })).toBeInTheDocument();
        expect(dlg.getByRole('button', { name: 'Scans/2025 wieder sichern' })).toBeInTheDocument();
        await userEvent.click(await dlg.findByRole('checkbox', { name: 'Steuer auswählen' }));
        await userEvent.click(dlg.getByRole('button', { name: texts.apply }));
        await waitFor(() =>
          expect(updateItem).toHaveBeenCalledWith('i1', { excluded: ['Downloads', 'Steuer'], excludedPaths: ['Scans/2025'] }),
        );
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        // The list of subfolders and the overview show the new state.
        await waitFor(() => expect(details.getByRole('checkbox', { name: 'Steuer' })).not.toBeChecked());
        expect(details.getByRole('checkbox', { name: 'Downloads' })).not.toBeChecked();
        expect(details.getByRole('checkbox', { name: 'Scans' })).toBeChecked();
        await waitFor(() => expect(vi.mocked(getOverview).mock.calls.length).toBeGreaterThan(1));
      });

      it('sends a folder two levels down as a path with slashes, and a first-level one as a name', async () => {
        vi.mocked(getSubfolders).mockResolvedValue(subfolders);
        vi.mocked(browse).mockImplementation(async (_root, path) => {
          if (path === '/mnt/user/Dokumente/Steuer') {
            return { root: 'shares', path, parent: null, entries: [{ name: '2025', path: `${path}/2025` }] };
          }
          return browseShares('shares', path);
        });
        vi.mocked(updateItem).mockResolvedValue(itemOf(demoFixture.areas[0]!, 'Dokumente'));
        renderOverview();
        const details = within(await openItem('Dokumente'));
        await details.findByRole('checkbox', { name: 'Scans' });
        await userEvent.click(details.getByRole('button', { name: texts.open }));
        const dlg = within(screen.getByRole('dialog', { name: texts.title }));
        await userEvent.click(await dlg.findByRole('button', { name: 'Steuer' }));
        await userEvent.click(await dlg.findByRole('checkbox', { name: '2025 auswählen' }));
        await userEvent.click(dlg.getByRole('button', { name: texts.apply }));
        await waitFor(() =>
          expect(updateItem).toHaveBeenCalledWith('i1', { excluded: ['Downloads'], excludedPaths: ['Steuer/2025'] }),
        );
      });

      it('lists the deeper folders left out, and puts one back with the rest of the list', async () => {
        vi.mocked(getSubfolders).mockResolvedValue(subfolders);
        vi.mocked(getOverview).mockResolvedValue(withDeeper(['Scans/2025', 'Steuer/2024/Belege']));
        vi.mocked(updateItem).mockResolvedValue(itemOf(demoFixture.areas[0]!, 'Dokumente'));
        renderOverview();
        const details = within(await openItem('Dokumente'));
        expect(await details.findByText(texts.leftOutDeeper)).toBeInTheDocument();
        expect(details.getByText('Scans/2025')).toBeInTheDocument();
        expect(details.getByText('Steuer/2024/Belege')).toBeInTheDocument();
        await userEvent.click(details.getByRole('button', { name: 'Scans/2025 wieder sichern' }));
        expect(updateItem).toHaveBeenCalledWith('i1', { excludedPaths: ['Steuer/2024/Belege'] });
      });

      it('says nothing of deeper folders while there are none, and shows why a refusal came', async () => {
        vi.mocked(getSubfolders).mockResolvedValue(subfolders);
        renderOverview();
        const details = within(await openItem('Dokumente'));
        await details.findByRole('checkbox', { name: 'Scans' });
        expect(details.queryByText(texts.leftOutDeeper)).not.toBeInTheDocument();
      });

      it('shows the refusal under the list when a folder cannot be put back', async () => {
        vi.mocked(getSubfolders).mockResolvedValue(subfolders);
        vi.mocked(getOverview).mockResolvedValue(withDeeper(['Scans/2025']));
        vi.mocked(updateItem).mockRejectedValue(new ApiFailure(0, 'network'));
        renderOverview();
        const details = within(await openItem('Dokumente'));
        await userEvent.click(await details.findByRole('button', { name: 'Scans/2025 wieder sichern' }));
        expect(await details.findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
        expect(details.getByRole('button', { name: 'Scans/2025 wieder sichern' })).toBeEnabled();
      });

      it('offers no button for an entry that has no folder', async () => {
        vi.mocked(getOverview).mockResolvedValue(withDeeper(undefined, null));
        renderOverview();
        const details = within(await openItem('Dokumente'));
        await details.findByRole('button', { name: 'Entfernen' });
        expect(details.queryByRole('button', { name: texts.open })).not.toBeInTheDocument();
      });
    });

    it('says the folder is not found when its subfolders cannot be read', async () => {
      vi.mocked(getSubfolders).mockRejectedValue(new ApiFailure(404, 'path_not_found'));
      renderOverview();
      const details = within(await openItem('Fotos'));
      expect(await details.findByText('Ordner nicht gefunden')).toBeInTheDocument();
      expect(details.queryByRole('checkbox')).not.toBeInTheDocument();
      // It can still be removed.
      expect(details.getByRole('button', { name: 'Entfernen' })).toBeInTheDocument();
    });

    it('says when a folder has no subfolders', async () => {
      renderOverview();
      const details = within(await openItem('Fotos'));
      expect(await details.findByText('Keine Unterordner.')).toBeInTheDocument();
    });

    it('removes a folder after asking', async () => {
      vi.mocked(removeItem).mockResolvedValue();
      const removed = withFolders((folders) => {
        folders.items = folders.items.filter((item) => item.id !== 'i1');
      });
      vi.mocked(getOverview).mockResolvedValueOnce(demoFixture).mockResolvedValue(removed);
      renderOverview();
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Entfernen' }));
      expect(screen.getByRole('dialog', { name: `${quoted('Dokumente')} entfernen?` })).toBeInTheDocument();
      expect(within(dialog()).getByText('Der Ordner wird nicht mehr gesichert.')).toBeInTheDocument();
      expect(within(dialog()).getByRole('radio', { name: 'Backups behalten' })).toBeChecked();
      expect(removeItem).not.toHaveBeenCalled();
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Entfernen' }));
      expect(removeItem).toHaveBeenCalledWith('i1');
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(screen.queryByText('Dokumente')).not.toBeInTheDocument();
      await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(2));
    });

    it('deletes the backups only after the name was typed', async () => {
      vi.mocked(removeItemWithBackups).mockResolvedValue({ removedStates: 3 });
      renderOverview();
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Entfernen' }));
      await userEvent.click(within(dialog()).getByRole('radio', { name: 'Backups löschen' }));
      expect(
        within(dialog()).getByText(
          `Alle Stände dieses Ordners in Lokale Platte werden gelöscht. Das lässt sich nicht rückgängig machen. Den Speicherplatz gibt das Aufräumen frei; sofort geht es mit ${quoted('Jetzt aufräumen')} unter ${quoted('Einstellungen')}.`,
        ),
      ).toBeInTheDocument();
      const submit = within(dialog()).getByRole('button', { name: 'Entfernen und Backups löschen' });
      expect(submit).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(submit);
      expect(removeItemWithBackups).not.toHaveBeenCalled();
      await userEvent.type(within(dialog()).getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente');
      await userEvent.click(submit);
      expect(removeItemWithBackups).toHaveBeenCalledWith('i1', 'Dokumente');
      expect(removeItem).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(screen.queryByRole('button', { name: 'Dokumente' })).not.toBeInTheDocument();
    });

    it('keeps the question open when the target cannot be reached', async () => {
      vi.mocked(removeItemWithBackups).mockRejectedValue(new ApiFailure(409, 'target_unreachable'));
      renderOverview();
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Entfernen' }));
      await userEvent.click(within(dialog()).getByRole('radio', { name: 'Backups löschen' }));
      await userEvent.type(within(dialog()).getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente');
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Entfernen und Backups löschen' }));
      expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
        'Das Ziel ist nicht erreichbar. Ist die Platte eingehängt? Der Ordner wurde nicht entfernt.',
      );
      expect(screen.getByRole('button', { name: 'Dokumente' })).toBeInTheDocument();
    });

    it('offers no deletion of the backups while the folder has no states in a target', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders) => {
          itemOf(folders, 'Dokumente').pairs = [pairOf('waiting', { lastSuccessAt: null })];
        }),
      );
      renderOverview();
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Entfernen' }));
      expect(within(dialog()).getByRole('radio', { name: 'Backups löschen' })).toBeDisabled();
      expect(
        within(dialog()).getByText('Von diesem Ordner liegen noch keine Stände in einem Ziel. Es gibt nichts zu löschen.'),
      ).toBeInTheDocument();
    });

    it('keeps the folder when the question is cancelled', async () => {
      renderOverview();
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Entfernen' }));
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Abbrechen' }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(removeItem).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Dokumente' })).toBeInTheDocument();
    });

    it('confirms a folder that is meant to be smaller', async () => {
      const shrunk = withFolders((folders) => {
        Object.assign(itemOf(folders, 'Dokumente'), { lastWarning: 'shrunk' });
      });
      vi.mocked(getOverview).mockResolvedValueOnce(shrunk).mockResolvedValue(demoFixture);
      const answer = deferred<void>();
      vi.mocked(confirmSize).mockReturnValue(answer.promise);
      renderOverview();
      const details = within(await openItem('Dokumente'));
      expect(details.getByText(SHRUNK_TEXT)).toBeInTheDocument();
      const confirm = details.getByRole('button', { name: 'Der Ordner soll so klein sein' });
      await userEvent.click(confirm);
      expect(confirmSize).toHaveBeenCalledWith('i1');
      // Locked while it is sent, yet it keeps the focus.
      expect(confirm).toHaveAttribute('aria-disabled', 'true');
      expect(confirm).toHaveFocus();
      await userEvent.click(confirm);
      expect(confirmSize).toHaveBeenCalledTimes(1);
      answer.resolve();
      await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(2));
      // The hold has ended: sentence and button go with the warning, and the entry, still open, wanders to „In Ordnung".
      await waitFor(() => expect(groupOf('Dokumente')).toBe('In Ordnung'));
      expect(screen.getByRole('button', { name: 'Dokumente' })).toHaveAttribute('aria-expanded', 'true');
      const after = within(await openItem('Dokumente'));
      expect(after.queryByText(SHRUNK_TEXT)).not.toBeInTheDocument();
      expect(after.queryByRole('button', { name: 'Der Ordner soll so klein sein' })).not.toBeInTheDocument();
    });

    it('says why a folder could not be confirmed', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders) => {
          Object.assign(itemOf(folders, 'Dokumente'), { lastWarning: 'shrunk' });
        }),
      );
      vi.mocked(confirmSize).mockRejectedValue(new ApiFailure(0, 'network'));
      renderOverview();
      const details = within(await openItem('Dokumente'));
      const confirm = details.getByRole('button', { name: 'Der Ordner soll so klein sein' });
      await userEvent.click(confirm);
      expect(await details.findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
      expect(confirm).not.toHaveAttribute('aria-disabled');
      expect(details.getByText(SHRUNK_TEXT)).toBeInTheDocument();
    });

    it.each([
      ['no warning', null],
      ['files it could not read', 'unreadable'],
    ] as const)('offers no confirmation with %s', async (_what, warning) => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders) => {
          Object.assign(itemOf(folders, 'Dokumente'), { lastWarning: warning });
        }),
      );
      renderOverview();
      const details = within(await openItem('Dokumente'));
      expect(await details.findByRole('button', { name: 'Entfernen' })).toBeInTheDocument();
      expect(details.queryByRole('button', { name: 'Der Ordner soll so klein sein' })).not.toBeInTheDocument();
      expect(details.queryByText(SHRUNK_TEXT)).not.toBeInTheDocument();
    });

    it('shows in the question why a folder could not be removed', async () => {
      vi.mocked(removeItem).mockRejectedValue(new ApiFailure(500, 'internal_error'));
      renderOverview();
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Entfernen' }));
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Entfernen' }));
      expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
        'Das hat nicht geklappt. Im Log des Containers steht mehr.',
      );
    });
  });

  describe('backing up', () => {
    it('starts a backup of everything and of one folder', async () => {
      renderOverview();
      await userEvent.click(await screen.findByRole('button', { name: 'Jetzt sichern' }));
      expect(startRun).toHaveBeenCalledWith({ kind: 'all' });
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Jetzt sichern' }));
      expect(startRun).toHaveBeenLastCalledWith({ kind: 'item', itemId: 'i1' });
      // A switched-off folder has nothing to back up.
      const medien = within(await openItem('Medien'));
      expect(medien.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
      expect(medien.getByRole('button', { name: 'Entfernen' })).toBeInTheDocument();
    });

    /** The demo, in which the server says no target is set up any more. */
    const noTargetSetUp = () => withFolders((_folders, overview) => {
      overview.status.hasTargets = false;
    });

    it('explains why nothing can be backed up', async () => {
      vi.mocked(startRun).mockRejectedValue(new ApiFailure(409, 'no_target'));
      vi.mocked(getOverview).mockResolvedValue(noTargetSetUp());
      renderOverview();
      // The overview still names a target the server has just lost: the server's answer counts.
      await userEvent.click(await screen.findByRole('button', { name: 'Jetzt sichern' }));
      expect(await screen.findByText(NO_TARGET)).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(NO_TARGET);
    });

    it('explains beside a row why its folder cannot be backed up', async () => {
      vi.mocked(startRun).mockRejectedValue(new ApiFailure(409, 'no_target'));
      vi.mocked(getOverview).mockResolvedValue(noTargetSetUp());
      renderOverview();
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Jetzt sichern' }));
      expect(await details.findByRole('alert')).toHaveTextContent(NO_TARGET);
    });

    it('says beside a row that its folder ticks no target while targets are set up', async () => {
      vi.mocked(startRun).mockRejectedValue(new ApiFailure(409, 'no_target'));
      renderOverview();
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Jetzt sichern' }));
      expect(await details.findByRole('alert')).toHaveTextContent(
        'Dieser Ordner hat kein Ziel angehakt. Wähle \u201eWohin und wie lange\u201c.',
      );
    });

    it('starts when nothing was backed up yet but something is switched on', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders, overview) => {
          overview.status = { ...emptyFixture.status, idleNote: 'ready' };
          for (const item of folders.items) Object.assign(item, { lastBackupAt: null, pairs: [], sizeBytes: null });
        }),
      );
      renderOverview();
      expect(await screen.findByText('Noch nichts gesichert')).toBeInTheDocument();
      // Folders switched on and a target chosen: all is set up.
      expect(screen.getByText(READY)).toBeInTheDocument();
      expect(screen.queryByText(IDLE)).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Jetzt sichern' }));
      expect(startRun).toHaveBeenCalledWith({ kind: 'all' });
    });

    it('says where to add a target while there is none, and offers no button that cannot work', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders, overview) => {
          overview.status = {
            ...emptyFixture.status,
            idleNote: 'setup',
            reasons: [{ key: 'setup_no_target|-|-|-', level: 'note', notify: false, code: 'setup_no_target', areas: ['folders', 'docker', 'vms'] }],
          };
          Object.assign(folders, { targets: [] });
          for (const item of folders.items) Object.assign(item, { lastBackupAt: null, pairs: [] });
        }),
      );
      renderOverview();
      // The demo has containers switched on, so the sentence names them too.
      expect(await screen.findByText('Für die Ordner, Container und VMs ist noch kein Ziel angelegt. Lege eines unter „Einstellungen“ an.')).toHaveClass('ov-reason-idle');
      expect(screen.queryByText(IDLE)).not.toBeInTheDocument();
      expect(screen.queryByText(READY)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
      // „ändern" of the plan leads to the band „Zeitplan" of the settings (B2-M7), next to the targets.
      expect(screen.getByRole('link', { name: 'ändern' })).toHaveAttribute('href', '/einstellungen#zeitplan-je-art');
    });

    it('offers no main button after backups once nothing is switched on, and says so', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders, overview) => {
          overview.status.health = 'warning';
          overview.status.reasons = [{ key: 'nothing_on|-|-|-', level: 'warning', notify: false, code: 'nothing_on' }];
          for (const item of folders.items) item.enabled = false;
          for (const area of overview.areas) if (area.kind === 'docker' || area.kind === 'vms') for (const item of area.items) item.enabled = false;
        }),
      );
      renderOverview();
      expect(await screen.findByText('Kein Ordner, kein Container und keine VM ist zum Sichern eingeschaltet.')).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2, name: 'Achtung' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
    });

    it('says before the first backup, by the reason of the server, that a folder switched on is not found', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders, overview) => {
          // The server calls it a warning, with the folder named: the box says the reason it sends.
          overview.status = {
            ...emptyFixture.status,
            health: 'warning',
            targetCount: 1,
            reasons: [{ key: 'source_missing|i1|-|-', level: 'warning', notify: true, code: 'source_missing', itemId: 'i1', item: 'Dokumente' }],
          };
          for (const item of folders.items) Object.assign(item, { lastBackupAt: null, pairs: [] });
          Object.assign(itemOf(folders, 'Dokumente'), { sourceMissing: true, subfolders: null });
        }),
      );
      renderOverview();
      expect(await screen.findByText('Den Ordner Dokumente findet die App nicht. Ist die Platte da? Solange wird er nicht gesichert; seine Backups bleiben.')).toHaveClass('ov-reason');
      expect(screen.queryByText(READY)).not.toBeInTheDocument();
      // Fotos is there and has a target: it can be backed up.
      expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toBeInTheDocument();
    });

    it('loads the overview again when a row has nothing to back up any more', async () => {
      vi.mocked(startRun).mockRejectedValue(new ApiFailure(409, 'nothing_to_back_up'));
      renderOverview();
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Jetzt sichern' }));
      expect(await details.findByRole('alert')).toHaveTextContent(
        'Es ist nichts eingeschaltet, das gesichert werden kann.',
      );
      await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(2));
    });

    it('keeps the sentence of a failed start when the same reload moves the entry to another group', async () => {
      const gone = withFolders((folders) => {
        Object.assign(itemOf(folders, 'Dokumente'), { sourceMissing: true, subfolders: null });
      });
      vi.mocked(getOverview).mockResolvedValueOnce(demoFixture).mockResolvedValue(gone);
      vi.mocked(startRun).mockRejectedValue(new ApiFailure(409, 'nothing_to_back_up'));
      renderOverview();
      const details = within(await openItem('Dokumente'));
      expect(groupOf('Dokumente')).toBe('In Ordnung');
      await userEvent.click(details.getByRole('button', { name: 'Jetzt sichern' }));
      await waitFor(() => expect(groupOf('Dokumente')).toBe('Bitte ansehen'));
      // A new entry in the other group, still open, and the sentence still stands in it.
      const toggle = screen.getByRole('button', { name: 'Dokumente' });
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(within(detailsOf(toggle)).getByRole('alert')).toHaveTextContent('Es ist nichts eingeschaltet, das gesichert werden kann.');
    });

    it('shows a run the overview names, and the buttons again after it', async () => {
      const running = structuredClone(demoFixture);
      running.running = { id: 'r1', itemName: 'Fotos', itemIndex: 2, itemCount: 2, percent: null, waiting: 0 };
      vi.mocked(getOverview).mockResolvedValueOnce(running).mockResolvedValue(demoFixture);
      renderOverview();
      // No live stream here: the overview's own run is shown.
      expect(await screen.findByRole('heading', { level: 2, name: 'Backup läuft' })).toBeInTheDocument();
      expect(screen.getByText('Fotos, 2 von 2')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
      expect(screen.queryByText('Nächstes Backup')).not.toBeInTheDocument();
      await client.refetchQueries({ queryKey: ['overview'] });
      expect(await screen.findByRole('heading', { level: 2, name: 'Alles gesichert' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Abbrechen' })).not.toBeInTheDocument();
    });

    describe('while the overview names a run', () => {
      const fotos: LiveRun = { id: 'r1', itemName: 'Fotos', itemIndex: 2, itemCount: 2, percent: null, waiting: 0 };
      const withRun = (run: LiveRun = fotos): OverviewData => ({ ...structuredClone(demoFixture), running: run });
      /** The interval of the overview's reload is faked, besides the clock; the rest runs as usual. */
      const fakeIntervals = () => vi.useFakeTimers({ now: fixtureNow, toFake: ['Date', 'setInterval', 'clearInterval'] });
      const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

      it('loads the overview again every 5 s while the stream shows no run, and stops once the run is over', async () => {
        fakeIntervals();
        vi.mocked(getOverview).mockResolvedValueOnce(withRun()).mockResolvedValueOnce(withRun()).mockResolvedValue(demoFixture);
        renderOverview();
        expect(await screen.findByRole('heading', { level: 2, name: 'Backup läuft' })).toBeInTheDocument();
        expect(getOverview).toHaveBeenCalledTimes(1);
        await advance(4_999);
        expect(getOverview).toHaveBeenCalledTimes(1);
        await advance(1);
        expect(getOverview).toHaveBeenCalledTimes(2);
        await advance(5_000);
        expect(getOverview).toHaveBeenCalledTimes(3);
        expect(await screen.findByRole('heading', { level: 2, name: 'Alles gesichert' })).toBeInTheDocument();
        // The overview names no run any more: no more reloads.
        await advance(20_000);
        expect(getOverview).toHaveBeenCalledTimes(3);
      });

      it('does not load it again while the stream shows the run', async () => {
        fakeIntervals();
        streamRun = { ...fotos, percent: 0.5 };
        vi.mocked(getOverview).mockResolvedValue(withRun());
        renderOverview();
        expect(await screen.findByText('50 %')).toBeInTheDocument();
        await advance(20_000);
        expect(getOverview).toHaveBeenCalledTimes(1);
      });

      it('shows no run the stream has told is over, and loads the overview again until it says so too', async () => {
        fakeIntervals();
        endedRunId = 'r1';
        vi.mocked(getOverview).mockResolvedValueOnce(withRun()).mockResolvedValue(demoFixture);
        renderOverview();
        expect(await screen.findByRole('heading', { level: 2, name: 'Alles gesichert' })).toBeInTheDocument();
        expect(screen.queryByText('Fotos, 2 von 2')).not.toBeInTheDocument();
        await advance(5_000);
        expect(getOverview).toHaveBeenCalledTimes(2);
        await advance(20_000);
        expect(getOverview).toHaveBeenCalledTimes(2);
      });

      it('shows the run the overview names when another one ended last', async () => {
        endedRunId = 'r0';
        vi.mocked(getOverview).mockResolvedValue(withRun());
        renderOverview();
        expect(await screen.findByRole('heading', { level: 2, name: 'Backup läuft' })).toBeInTheDocument();
        expect(screen.getByText('Fotos, 2 von 2')).toBeInTheDocument();
      });

      it('cancels the run it shows by its id', async () => {
        vi.mocked(getOverview).mockResolvedValue(withRun({ ...fotos, id: 'r7' }));
        renderOverview();
        await userEvent.click(await screen.findByRole('button', { name: 'Abbrechen' }));
        expect(cancelRun).toHaveBeenCalledExactlyOnceWith('r7');
      });
    });
  });

  describe('the reason under the state', () => {
    const failed = reasonOf({ code: 'failed', level: 'error', item: 'Fotos', target: 'Lokale Platte', copy: false });
    const stale = reasonOf({ code: 'overdue', item: 'Dokumente', target: 'Lokale Platte', days: 8 });
    const stalled = reasonOf({ code: 'upload_stalled', item: 'Medien', target: 'Lokale Platte', days: 3, copy: false, vm: false });
    const FAILED = 'Fotos wurde nicht zu Lokale Platte gesichert. Im Protokoll steht, was passiert ist.';
    const STALE = 'Dokumente ist seit 8 Tagen nicht in Lokale Platte gesichert.';
    const STALLED = 'Das erste Hochladen von Medien zu Lokale Platte kommt seit 3 Tagen nicht voran. Drück bei Medien \u201eJetzt sichern\u201c, damit es weitergeht.';
    const withStatus = (change: Partial<OverviewData['status']>) => {
      vi.mocked(getOverview).mockResolvedValue(withFolders((_folders, overview) => Object.assign(overview.status, change)));
    };

    it('the box shows the first reason of the server and opens the others', async () => {
      withStatus({ health: 'error', reasons: [failed, stale, stalled] });
      renderOverview();
      expect(await screen.findByText(FAILED)).toHaveClass('ov-reason');
      expect(screen.getByRole('heading', { level: 2, name: 'Fehler' })).toBeInTheDocument();
      // The others stand behind a button, closed at first.
      expect(screen.queryByText(STALE)).not.toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'und 2 weitere' }));
      expect(screen.getByText(STALE)).toBeVisible();
      expect(screen.getByText(STALLED)).toBeVisible();
      expect(screen.getAllByText(FAILED)).toHaveLength(1);
      await userEvent.click(screen.getByRole('button', { name: 'weniger zeigen' }));
      expect(screen.queryByText(STALE)).not.toBeVisible();
    });

    it('the box says nothing of its own where the server names no reason', async () => {
      withStatus({ health: 'error', reasons: [] });
      renderOverview();
      expect(await screen.findByRole('heading', { level: 2, name: 'Fehler' })).toBeInTheDocument();
      expect(document.querySelector('.ov-status .ov-reason')).toBeNull();
    });

    it('waiting says its sentence from the counts of the server', async () => {
      withStatus({ health: 'waiting', pending: { folders: 2, containers: 0, vms: 0 } });
      renderOverview();
      expect(await screen.findByRole('heading', { level: 2, name: 'Noch nicht alles gesichert' })).toBeInTheDocument();
      expect(screen.getByText('2 Ordner warten auf das erste Backup.')).toBeInTheDocument();
    });

    it('idle says what comes next by the note of the server', async () => {
      withStatus({ health: 'idle', idleNote: 'nothing_on' });
      renderOverview();
      expect(await screen.findByText('Kein Ordner, kein Container und keine VM ist zum Sichern eingeschaltet.')).toHaveClass('ov-reason-idle');
    });

    it('a pair never backed up and a pair with warnings stand in Bitte ansehen with their words', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders, overview) => {
          overview.status.health = 'warning';
          Object.assign(itemOf(folders, 'Dokumente'), { lastBackupAt: null, pairs: [pairOf('never', { lastSuccessAt: null, overdueDays: 3 })] });
          itemOf(folders, 'Fotos').pairs = [pairOf('warning')];
        }),
      );
      renderOverview();
      await screen.findByText('Dokumente');
      expect(groupOf('Dokumente')).toBe('Bitte ansehen');
      expect(groupOf('Fotos')).toBe('Bitte ansehen');
      expect(within(headOf('Dokumente')).getByText('Lokale Platte noch nie')).toHaveClass('ov-when-warning');
      expect(within(headOf('Fotos')).getByText('Lokale Platte mit Warnungen')).toHaveClass('ov-when-warning');
    });

    it('names no cause when all is well', async () => {
      renderOverview();
      await screen.findByText('Alles gesichert');
      expect(document.querySelector('.ov-status .ov-reason')).toBeNull();
    });
  });

  describe('adding a folder', () => {
    /** The part of the dialog that lists the folders added in this opening. */
    const addedPart = (): HTMLElement => dialog().querySelector<HTMLElement>('.ov-chosen-part')!;
    /** The row of a folder added here, found by its button „Entfernen". */
    const addedRow = (name: string): HTMLElement =>
      within(addedPart()).getByRole('button', { name: `${name} entfernen` }).closest<HTMLElement>('li')!;
    /** The paths of the folders added here, in their order. */
    const addedPaths = (): (string | null | undefined)[] =>
      [...addedPart().querySelectorAll('.ov-chosen-path')].map((path) => path.textContent);
    const pick = (name: string) => within(dialog()).getByRole('checkbox', { name: `${name} auswählen` });
    const NONE_YET =
      'Hake die Ordner an, die gesichert werden sollen; der Haken fügt sie gleich hinzu. Ein Klick auf den Namen zeigt, was darin liegt.';

    /** Opens the dialog on an overview without folders and waits for the shares. */
    async function openAdding(): Promise<void> {
      vi.mocked(getOverview).mockResolvedValue(emptyFixture);
      renderOverview();
      await userEvent.click(await screen.findByRole('button', { name: 'Ordner hinzufügen' }));
      await within(dialog()).findByRole('button', { name: 'Dokumente' });
    }

    /** The server stores every folder sent, as an entry with the id `i-<name>`. */
    function storesEach(): void {
      vi.mocked(addFolder).mockImplementation(async (path) => {
        const name = path.split('/').at(-1)!;
        return folderItem({ id: `i-${name}`, name, path });
      });
    }

    it('offers the stick of Unraid when the server sees it, and adds it like a folder (Etappe 21)', async () => {
      vi.mocked(getStick).mockResolvedValue({ state: 'ready', path: '/boot', name: 'Unraid-Stick' });
      vi.mocked(addFolder).mockResolvedValue(folderItem({ id: 's1', name: 'Unraid-Stick', path: '/boot' }));
      await openAdding();
      expect(within(dialog()).getByRole('heading', { name: 'Unraid-Stick' })).toBeInTheDocument();
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Stick sichern' }));
      expect(addFolder).toHaveBeenCalledWith('/boot', [], ['t1']);
      await waitFor(() => expect(addedPaths()).toEqual(['/boot']));
      expect(within(dialog()).queryByRole('button', { name: 'Stick sichern' })).not.toBeInTheDocument();
    });

    it('says how to mount the stick when the server does not see it, and nothing where there is none', async () => {
      vi.mocked(getStick).mockResolvedValue({ state: 'missing' });
      await openAdding();
      expect(within(dialog()).getByText(t.overview.addFolder.stick.missing)).toBeInTheDocument();
      expect(within(dialog()).queryByRole('button', { name: 'Stick sichern' })).not.toBeInTheDocument();
      cleanup();
      vi.mocked(getStick).mockResolvedValue({ state: 'added' });
      await openAdding();
      expect(within(dialog()).queryByText(t.overview.addFolder.stick.title)).not.toBeInTheDocument();
    });

    it('adds a folder at its tick; there is no button to confirm, only „Fertig“', async () => {
      const answer = deferred<OverviewItem>();
      vi.mocked(addFolder).mockReturnValueOnce(answer.promise);
      await openAdding();
      expect(within(dialog()).queryByRole('button', { name: 'Hinzufügen' })).not.toBeInTheDocument();
      expect(within(dialog()).getByText(NONE_YET)).toBeInTheDocument();
      await userEvent.click(pick('Fotos'));
      expect(addFolder).toHaveBeenCalledWith('/mnt/user/Fotos', [], ['t1']);
      // While it is sent the tick stands, locked, and keeps the focus.
      expect(pick('Fotos')).toBeChecked();
      expect(pick('Fotos')).toHaveAttribute('aria-disabled', 'true');
      expect(pick('Fotos')).toHaveFocus();
      await act(async () => {
        answer.resolve(folderItem({ id: 'i9', name: 'Fotos' }));
        await answer.promise;
      });
      expect(pick('Fotos')).toBeChecked();
      expect(pick('Fotos')).not.toHaveAttribute('aria-disabled');
      // Read out politely.
      expect(dialog().querySelector('[aria-live="polite"]')).toHaveTextContent('1 Ordner hinzugefügt');
      expect(within(dialog()).getByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeInTheDocument();
      expect(addedPaths()).toEqual(['/mnt/user/Fotos']);
      // The list behind the dialog is loaded again.
      await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(2));
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Fertig' }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(addFolder).toHaveBeenCalledTimes(1);
      expect(removeItem).not.toHaveBeenCalled();
    });

    it('„Diesen Ordner nehmen“ adds the folder shown and goes up; a subfolder deselected in the list is sent at once', async () => {
      vi.mocked(addFolder).mockResolvedValue(folderItem({ id: 'i9', name: 'Dokumente' }));
      vi.mocked(updateItem).mockResolvedValue(folderItem({ id: 'i9', name: 'Dokumente', subfolders: { selected: 3, total: 4 } }));
      vi.mocked(getOverview).mockResolvedValue(emptyFixture);
      renderOverview();
      await userEvent.click(await screen.findByRole('button', { name: 'Ordner hinzufügen' }));
      expect(screen.getByRole('dialog', { name: 'Ordner hinzufügen' })).toBeInTheDocument();
      expect(within(dialog()).getByRole('heading', { name: 'Ordner wählen' })).toBeInTheDocument();
      // The first focus is where the person is in the picker.
      await waitFor(() => expect(document.activeElement).toHaveTextContent('Freigaben'));
      expect(document.activeElement).toHaveAttribute('aria-current', 'location');
      await userEvent.click(await within(dialog()).findByRole('button', { name: 'Dokumente' }));
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Diesen Ordner nehmen' }));
      expect(addFolder).toHaveBeenCalledWith('/mnt/user/Dokumente', [], ['t1']);
      // The picker goes up, where the folder stands ticked; it is listed as added.
      expect(within(dialog()).getByText('Freigaben')).toHaveAttribute('aria-current', 'location');
      expect(pick('Dokumente')).toBeChecked();
      expect(await within(dialog()).findByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeInTheDocument();
      expect(within(addedRow('Dokumente')).getByText(wholeText('/mnt/user/Dokumente'))).toBeInTheDocument();
      expect(within(addedRow('Dokumente')).getByText('alle Unterordner')).toBeInTheDocument();
      const deselect = within(addedRow('Dokumente')).getByRole('button', { name: 'Unterordner abwählen' });
      expect(deselect).toHaveAttribute('aria-expanded', 'false');
      // Its subfolders are asked for only when wanted.
      const before = vi.mocked(browse).mock.calls.length;
      await userEvent.click(deselect);
      expect(deselect).toHaveAttribute('aria-expanded', 'true');
      expect(
        await within(addedRow('Dokumente')).findByRole('heading', { name: `Unterordner von ${quoted('Dokumente')}` }),
      ).toBeInTheDocument();
      const downloads = await within(addedRow('Dokumente')).findByRole('checkbox', { name: 'Downloads' });
      expect(vi.mocked(browse).mock.calls.slice(before)).toEqual([['shares', '/mnt/user/Dokumente']]);
      expect(within(addedRow('Dokumente')).getAllByRole('checkbox')).toHaveLength(4);
      for (const box of within(addedRow('Dokumente')).getAllByRole('checkbox')) expect(box).toBeChecked();
      expect(
        within(dialog()).getByText('Was du abwählst, wird nicht gesichert. Neue Unterordner kommen automatisch dazu.'),
      ).toBeInTheDocument();
      await userEvent.click(downloads);
      expect(updateItem).toHaveBeenCalledWith('i9', { excluded: ['Downloads'] });
      await waitFor(() => expect(downloads).not.toBeChecked());
      expect(within(addedRow('Dokumente')).getByText('1 Unterordner abgewählt')).toBeInTheDocument();
      await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(3));
      // Ticked again: sent at once as well.
      await userEvent.click(downloads);
      expect(updateItem).toHaveBeenLastCalledWith('i9', { excluded: [] });
      await waitFor(() => expect(downloads).toBeChecked());
      expect(within(addedRow('Dokumente')).getByText('alle Unterordner')).toBeInTheDocument();
      expect(addFolder).toHaveBeenCalledTimes(1);
    });

    it('locks the subfolders of a folder added here while a change is sent, and puts them back after a failure', async () => {
      vi.mocked(addFolder).mockResolvedValue(folderItem({ id: 'i9', name: 'Dokumente' }));
      const answer = deferred<OverviewItem>();
      vi.mocked(updateItem).mockReturnValue(answer.promise);
      await openAdding();
      await userEvent.click(pick('Dokumente'));
      await within(dialog()).findByRole('heading', { name: '1 Ordner hinzugefügt' });
      await userEvent.click(within(addedRow('Dokumente')).getByRole('button', { name: 'Unterordner abwählen' }));
      const downloads = await within(addedRow('Dokumente')).findByRole('checkbox', { name: 'Downloads' });
      await userEvent.click(downloads);
      for (const box of within(addedRow('Dokumente')).getAllByRole('checkbox')) expect(box).toBeDisabled();
      await act(async () => {
        answer.reject(new ApiFailure(0, 'network'));
        await answer.promise.catch(() => undefined);
      });
      expect(within(addedRow('Dokumente')).getByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
      expect(downloads).toBeChecked();
      expect(downloads).toBeEnabled();
      expect(within(addedRow('Dokumente')).getByText('alle Unterordner')).toBeInTheDocument();
    });

    it('adds each folder ticked in the list, in the order ticked, without opening it', async () => {
      storesEach();
      await openAdding();
      await userEvent.click(pick('Fotos'));
      await userEvent.click(pick('Dokumente'));
      expect(await within(dialog()).findByRole('heading', { name: '2 Ordner hinzugefügt' })).toBeInTheDocument();
      // Ticking opens nothing: the picker stays where it is.
      expect(within(dialog()).getByText('Freigaben')).toHaveAttribute('aria-current', 'location');
      expect(addedPaths()).toEqual(['/mnt/user/Fotos', '/mnt/user/Dokumente']);
      expect(vi.mocked(addFolder).mock.calls).toEqual([
        ['/mnt/user/Fotos', [], ['t1']],
        ['/mnt/user/Dokumente', [], ['t1']],
      ]);
      // Never opened, so the subfolders of neither were asked for.
      expect(vi.mocked(browse).mock.calls.filter(([, path]) => path !== undefined)).toEqual([]);
    });

    it('unticking a folder added here takes it away again', async () => {
      storesEach();
      vi.mocked(removeItem).mockResolvedValue();
      await openAdding();
      await userEvent.click(pick('Fotos'));
      await within(dialog()).findByRole('heading', { name: '1 Ordner hinzugefügt' });
      await userEvent.click(pick('Fotos'));
      expect(removeItem).toHaveBeenCalledWith('i-Fotos');
      await waitFor(() => expect(pick('Fotos')).not.toBeChecked());
      expect(within(dialog()).getByText(NONE_YET)).toBeInTheDocument();
      // Ticked again, it is added anew.
      await userEvent.click(pick('Fotos'));
      expect(addFolder).toHaveBeenCalledTimes(2);
      expect(await within(dialog()).findByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeInTheDocument();
    });

    it('„Entfernen“ in the list does what unticking does', async () => {
      storesEach();
      vi.mocked(removeItem).mockResolvedValue();
      await openAdding();
      await userEvent.click(pick('Dokumente'));
      await userEvent.click(pick('Fotos'));
      await within(dialog()).findByRole('heading', { name: '2 Ordner hinzugefügt' });
      // The visible word is „Entfernen".
      expect(within(addedRow('Fotos')).getByRole('button', { name: 'Fotos entfernen' })).toHaveTextContent(/^Entfernen$/);
      await userEvent.click(within(addedRow('Dokumente')).getByRole('button', { name: 'Dokumente entfernen' }));
      expect(removeItem).toHaveBeenCalledWith('i-Dokumente');
      await waitFor(() => expect(pick('Dokumente')).not.toBeChecked());
      expect(pick('Fotos')).toBeChecked();
      expect(within(dialog()).getByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeInTheDocument();
    });

    it('a tick that fails springs back, and the reason stands with the name of the folder', async () => {
      vi.mocked(addFolder).mockRejectedValueOnce(new ApiFailure(409, 'already_added'));
      await openAdding();
      await userEvent.click(pick('Fotos'));
      const alert = await within(dialog()).findByRole('alert');
      expect(alert.textContent).toBe(`${quoted('Fotos')}: Das ist schon eingetragen.`);
      expect(pick('Fotos')).not.toBeChecked();
      expect(pick('Fotos')).not.toHaveAttribute('aria-disabled');
      expect(within(dialog()).getByText(NONE_YET)).toBeInTheDocument();
      // The next tick takes the sentence away.
      vi.mocked(addFolder).mockResolvedValue(folderItem({ id: 'i9', name: 'Dokumente' }));
      await userEvent.click(pick('Dokumente'));
      await within(dialog()).findByRole('heading', { name: '1 Ordner hinzugefügt' });
      expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
    });

    it('an untick that fails keeps the folder and says why', async () => {
      storesEach();
      vi.mocked(removeItem).mockRejectedValue(new ApiFailure(0, 'network'));
      await openAdding();
      await userEvent.click(pick('Fotos'));
      await within(dialog()).findByRole('heading', { name: '1 Ordner hinzugefügt' });
      await userEvent.click(pick('Fotos'));
      expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
        `${quoted('Fotos')}: Der Server antwortet nicht. Läuft der Container?`,
      );
      expect(pick('Fotos')).toBeChecked();
      expect(addedPaths()).toEqual(['/mnt/user/Fotos']);
    });

    it('closing with the X keeps what was added', async () => {
      storesEach();
      await openAdding();
      await userEvent.click(pick('Fotos'));
      await within(dialog()).findByRole('heading', { name: '1 Ordner hinzugefügt' });
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Schließen' }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(removeItem).not.toHaveBeenCalled();
    });

    it('a folder added here stays free to untick when the overview behind holds it', async () => {
      storesEach();
      const withFotos = structuredClone(emptyFixture);
      withFotos.areas[0]!.items = [folderItem({ id: 'i-Fotos', name: 'Fotos' })];
      vi.mocked(getOverview).mockResolvedValueOnce(emptyFixture).mockResolvedValue(withFotos);
      renderOverview();
      await userEvent.click(await screen.findByRole('button', { name: 'Ordner hinzufügen' }));
      await within(dialog()).findByRole('button', { name: 'Dokumente' });
      await userEvent.click(pick('Fotos'));
      await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(2));
      expect(await screen.findByText('Fotos', { selector: '.it-name' })).toBeInTheDocument();
      expect(pick('Fotos')).toBeChecked();
      expect(pick('Fotos')).toBeEnabled();
      expect(pick('Fotos')).not.toHaveAccessibleDescription();
    });

    it('shows the folders stored already ticked and locked', async () => {
      // The demo holds Dokumente and Fotos.
      renderOverview();
      await userEvent.click(await screen.findByRole('button', { name: 'Ordner hinzufügen' }));
      await within(dialog()).findByRole('button', { name: 'Dokumente' });
      for (const name of ['Dokumente', 'Fotos']) {
        expect(pick(name)).toBeChecked();
        expect(pick(name)).toBeDisabled();
        expect(pick(name)).toHaveAccessibleDescription('schon hinzugefügt');
      }
      expect(within(dialog()).getByText(/^Hake die Ordner an/)).toBeInTheDocument();
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Dokumente' }));
      await within(dialog()).findByRole('checkbox', { name: 'Steuer auswählen' });
      expect(within(dialog()).getByRole('button', { name: 'Diesen Ordner nehmen' })).toBeDisabled();
    });

    it('locks the appdata folder itself and says why; a folder in it can be chosen (Etappe 17)', async () => {
      const appdata = '/mnt/user/appdata';
      vi.mocked(browse).mockImplementation(async (root, path) => {
        if (path === appdata) return { root: 'shares', path: appdata, parent: '/mnt/user', entries: [{ name: 'plex', path: `${appdata}/plex` }] };
        const answer = await browseShares(root, path);
        return path === undefined ? { ...answer, entries: [...answer.entries, { name: 'appdata', path: appdata, appdataRoot: true }] } : answer;
      });
      await openAdding();
      expect(pick('appdata')).not.toBeChecked();
      expect(pick('appdata')).toBeDisabled();
      expect(pick('appdata')).toHaveAccessibleDescription('wird nie als Ganzes gesichert');
      await userEvent.click(within(dialog()).getByRole('button', { name: 'appdata' }));
      await within(dialog()).findByRole('checkbox', { name: 'plex auswählen' });
      const take = within(dialog()).getByRole('button', { name: 'Diesen Ordner nehmen' });
      expect(take).toBeDisabled();
      expect(take).toHaveAccessibleDescription(
        'Das ganze appdata-Verzeichnis sichert die App nie. Wähle die Ordner darin, die du sichern willst; die Daten eines Containers sichert die App unter „Docker“ mit dem Container.',
      );
      vi.mocked(addFolder).mockResolvedValue(folderItem({ id: 'i9', name: 'plex', path: '/mnt/user/appdata/plex' }));
      await userEvent.click(pick('plex'));
      expect(addFolder).toHaveBeenCalledWith('/mnt/user/appdata/plex', [], ['t1']);
    });

    it('offers to try again when the subfolders of a folder added here cannot be loaded', async () => {
      const answer = deferred<BrowseResponse>();
      vi.mocked(browse).mockImplementation((root, path) => (path === dokumente.path ? answer.promise : browseShares(root, path)));
      vi.mocked(addFolder).mockResolvedValue(folderItem({ id: 'i9', name: 'Dokumente' }));
      vi.mocked(updateItem).mockResolvedValue(folderItem({ id: 'i9', name: 'Dokumente' }));
      await openAdding();
      await userEvent.click(pick('Dokumente'));
      await within(dialog()).findByRole('heading', { name: '1 Ordner hinzugefügt' });
      await userEvent.click(within(addedRow('Dokumente')).getByRole('button', { name: 'Unterordner abwählen' }));
      expect(within(addedRow('Dokumente')).getByText('Lädt …')).toBeInTheDocument();
      answer.reject(new ApiFailure(0, 'network'));
      expect(await within(addedRow('Dokumente')).findByRole('alert')).toHaveTextContent(
        'Der Server antwortet nicht. Läuft der Container?',
      );
      vi.mocked(browse).mockImplementation(browseShares);
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Erneut versuchen' }));
      await userEvent.click(await within(addedRow('Dokumente')).findByRole('checkbox', { name: 'Downloads' }));
      expect(updateItem).toHaveBeenCalledWith('i9', { excluded: ['Downloads'] });
    });
  });

  // Three targets as in the pictures of the spec: the disk by the overall schedule, a box on Sundays, a drive every two days.
  const DISK = { id: 't1', name: 'Lokale Platte', kind: 'local' } as const;
  const BOX = { id: 't2', name: 'Storage Box', kind: 'storagebox' } as const;
  const DRIVE = { id: 't3', name: 'Google Drive', kind: 'gdrive' } as const;
  const USB = { id: 't1', name: 'Meine Platte', kind: 'usb' } as const;
  const DAILY: Schedule = { kind: 'daily', time: '03:00' };
  const SUNDAYS: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
  const EVERY_2: Schedule = { kind: 'everyDays', days: 2, time: '02:00', from: '2026-12-01' };
  const HOUR_MS = 3_600_000;
  const hoursAgo = (hours: number) => new Date(fixtureNow.getTime() - hours * HOUR_MS).toISOString();

  /** A pair as the server sends it; without `state` and `ago` one that is in order, backed up 9 hours ago. */
  function pair(t: { id: string; name: string; kind: TargetKind }, change: Partial<OverviewPair> & { ago?: number | null } = {}): OverviewPair {
    const { ago = 9, ...rest } = change;
    return {
      targetId: t.id, targetName: t.name, kind: t.kind, state: 'ok', lastSuccessAt: ago === null ? null : hoursAgo(ago), nextDueAt: null,
      overdueDays: null, upload: null, copiedFrom: null, ...rest,
    };
  }

  /** The folders as in the spec: Dokumente in disk and box with own numbers, Fotos in all three, Rechnungen only on the disk. */
  function threeTargets(change: (folders: OverviewArea) => void = () => undefined): OverviewData {
    return withFolders((folders, overview) => {
      folders.sameTargets = false;
      folders.defaultTargetIds = ['t1', 't2'];
      folders.targets = [
        { ...DISK, schedule: DAILY, own: false, nextDueAt: hoursAgo(-15) },
        { ...BOX, schedule: SUNDAYS, own: true, nextDueAt: hoursAgo(-70) },
        { ...DRIVE, schedule: EVERY_2, own: true, nextDueAt: hoursAgo(-14) },
      ];
      folders.items = [
        folderItem({
          id: 'i1', name: 'Dokumente', sizeBytes: 48 * GB, lastBackupAt: hoursAgo(9), lastDurationSeconds: 100, subfolders: { selected: 4, total: 4 },
          targetIds: ['t1', 't2'], pairs: [pair(DISK), pair(BOX)], retention: { daily: 14, weekly: 8, monthly: 24 },
        }),
        folderItem({
          id: 'i2', name: 'Fotos', sizeBytes: 312 * GB, lastBackupAt: hoursAgo(9), lastDurationSeconds: 372, subfolders: { selected: 6, total: 6 },
          targetIds: ['t1', 't2', 't3'], pairs: [pair(DISK), pair(BOX), pair(DRIVE, { state: 'first_upload_paused', ago: null })],
        }),
        folderItem({
          id: 'i3', name: 'Rechnungen', sizeBytes: 2 * GB, lastBackupAt: hoursAgo(9), lastDurationSeconds: 12, subfolders: { selected: 0, total: 0 },
          targetIds: ['t1'], pairs: [pair(DISK)],
        }),
      ];
      overview.status.targetCount = 3;
      change(folders);
    });
  }

  const upload = { doneBytes: 120 * GB, totalBytes: 312 * GB, remainingSeconds: 75_600, uploadLimitMbit: 20 };

  describe('the plan in the head of the folders', () => {
    it('the plan in the head of the group is joined with a comma', async () => {
      vi.mocked(getOverview).mockResolvedValue(threeTargets());
      renderOverview();
      await screen.findByText('Dokumente');
      const plan = screen.getByText('Lokale Platte täglich 03:00, Storage Box sonntags 04:00, Google Drive alle 2 Tage um 02:00');
      expect(plan.textContent).not.toContain('·');
      // Since stage 11 in the head of the group, beside its toggle, with „ändern" (T4.9, as Docker has it); „Ordner
      // hinzufügen" stays below the last group.
      const head = folderArea().querySelector<HTMLElement>('.ov-section-head')!;
      expect(head).toContainElement(plan);
      expect(groupToggle('folders')).not.toContainElement(plan);
      expect(within(head).getByRole('link', { name: 'ändern' })).toHaveAttribute('href', '/einstellungen#zeitplan-je-art');
      const groups = folderArea().querySelectorAll('.it-group');
      const add = within(folderArea()).getByRole('button', { name: 'Ordner hinzufügen' });
      expect(groups[groups.length - 1]!.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('the folder area is a group with a toggle and a count, closed without a stored value (stage 12)', async () => {
      forgetSections();
      renderOverview();
      const heading = await screen.findByRole('heading', { level: 2, name: /^Ordner/ });
      expect(heading).not.toHaveClass('ov-visually-hidden');
      const toggle = within(heading).getByRole('button');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).toHaveTextContent('2 von 3 gesichert');
      expect(folderArea()).toHaveAttribute('id', 'bereich-folders');
      // The link is no part of a button.
      expect(screen.getByRole('link', { name: 'ändern' }).closest('button')).toBeNull();
      // Closed by default: no entry and no way to add one until it is opened; looking stores nothing.
      expect(screen.queryByText('Dokumente')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Ordner hinzufügen' })).not.toBeInTheDocument();
      expect(localStorage.getItem('ub.section.folders')).toBeNull();
      await userEvent.click(toggle);
      expect(localStorage.getItem('ub.section.folders')).toBe('open');
      expect(screen.getByText('Dokumente')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Ordner hinzufügen' })).toBeInTheDocument();
      await userEvent.click(toggle);
      expect(localStorage.getItem('ub.section.folders')).toBe('closed');
      expect(screen.queryByRole('button', { name: 'Ordner hinzufügen' })).not.toBeInTheDocument();
    });

    it('on a first visit all three groups are closed; the heads keep their counts (stage 12)', async () => {
      forgetSections();
      renderOverview();
      await screen.findByRole('heading', { level: 2, name: /^Ordner/ });
      for (const name of [/^Ordner/, /^Docker/, /^VMs/]) {
        const toggle = within(screen.getByRole('heading', { level: 2, name })).getByRole('button');
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(toggle).toHaveTextContent(/\d+ von \d+ gesichert/);
      }
      expect(document.querySelectorAll('.ov-section-body')).toHaveLength(0);
      expect(localStorage.getItem('ub.section.folders')).toBeNull();
      expect(localStorage.getItem('ub.section.docker')).toBeNull();
      expect(localStorage.getItem('ub.section.vms')).toBeNull();
    });

    it('on a first visit with no folder chosen the folder group is open, so „Ordner hinzufügen“ shows; Docker and VMs stay closed (stage 12)', async () => {
      forgetSections();
      vi.mocked(getOverview).mockResolvedValue(emptyFixture);
      renderOverview();
      expect(await screen.findByText('Noch keine Ordner ausgewählt.')).toBeInTheDocument();
      const toggleOf = (name: RegExp) => within(screen.getByRole('heading', { level: 2, name })).getByRole('button');
      expect(toggleOf(/^Ordner/)).toHaveAttribute('aria-expanded', 'true');
      expect(within(folderArea()).getByRole('button', { name: 'Ordner hinzufügen' })).toBeInTheDocument();
      expect(toggleOf(/^Docker/)).toHaveAttribute('aria-expanded', 'false');
      expect(toggleOf(/^VMs/)).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByText('Docker meldet keine Container.')).not.toBeInTheDocument();
      expect(screen.queryByText('Auf diesem Server gibt es keine VM.')).not.toBeInTheDocument();
      // Nothing is stored for it: once a folder is chosen, the next visit shows the group closed like the others.
      expect(localStorage.getItem('ub.section.folders')).toBeNull();
    });

    it('with no folder chosen the folder group stays closed where this browser remembers it closed (stage 12)', async () => {
      forgetSections();
      localStorage.setItem('ub.section.folders', 'closed');
      vi.mocked(getOverview).mockResolvedValue(emptyFixture);
      renderOverview();
      const toggle = within(await screen.findByRole('heading', { level: 2, name: /^Ordner/ })).getByRole('button');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByRole('button', { name: 'Ordner hinzufügen' })).not.toBeInTheDocument();
    });

    it('names a single target with its rhythm', async () => {
      renderOverview();
      expect(await screen.findByText('Lokale Platte nur von Hand')).toBeInTheDocument();
    });

    it('says \u201enoch kein Ziel\u201c without targets', async () => {
      vi.mocked(getOverview).mockResolvedValue(emptyFixture);
      renderOverview();
      expect(await screen.findByText('noch kein Ziel')).toBeInTheDocument();
      expect(screen.queryByText(/nur von Hand/)).not.toBeInTheDocument();
    });

    it('shows \u201enur von Hand\u201c for a target with a damaged schedule', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders) => {
          folders.targets = [{ ...BOX, schedule: null, own: false, nextDueAt: null }];
        }),
      );
      renderOverview();
      expect(await screen.findByText('Storage Box nur von Hand')).toBeInTheDocument();
    });

    it('links \u201eändern\u201c to the settings', async () => {
      renderOverview();
      expect(await screen.findByRole('link', { name: 'ändern' })).toHaveAttribute('href', '/einstellungen#zeitplan-je-art');
    });
  });

  describe('where a folder goes', () => {
    it('names a target in the head only in the line of its targets (Etappe 17); own retention stands in the opened part', async () => {
      renderOverview();
      await screen.findByText('Dokumente');
      expect(headOf('Fotos').querySelector('.it-targets')).toHaveTextContent(/Lokale Platte/);
      expect(headOf('Fotos').querySelector('.it-say')).not.toHaveTextContent(/Lokale Platte/);
      expect(screen.queryByText('eigene Aufbewahrung')).not.toBeInTheDocument();
      unmountAll();
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders) => {
          itemOf(folders, 'Dokumente').retention = { daily: 14, weekly: 8, monthly: 24 };
        }),
      );
      renderOverview();
      const details = within(await openItem('Dokumente'));
      expect(details.getByText(/^Aufbewahrung: eigene, 14 tägliche/)).toHaveClass('ov-retention');
      expect(within(headOf('Dokumente')).queryByText(/Aufbewahrung/)).not.toBeInTheDocument();
    });

    it('names the targets of each folder on the lines of its opened part, and its own retention', async () => {
      vi.mocked(getOverview).mockResolvedValue(threeTargets());
      renderOverview();
      const pairLines = (details: HTMLElement) =>
        within(details).getAllByRole('listitem').filter((line) => line.classList.contains('ov-pair')).map((line) => line.querySelector('.ov-pair-target')?.textContent);
      const dokumente = await openItem('Dokumente');
      expect(pairLines(dokumente)).toEqual(['Lokale Platte', 'Storage Box']);
      expect(within(dokumente).getByText(/^Aufbewahrung: eigene/)).toBeInTheDocument();
      expect(pairLines(await openItem('Fotos'))).toEqual(['Lokale Platte', 'Storage Box', 'Google Drive']);
      expect(pairLines(await openItem('Rechnungen'))).toEqual(['Lokale Platte']);
    });

    it('marks an unfinished first upload as Läuft noch, with its shape and words, never as a warning', async () => {
      vi.mocked(getOverview).mockResolvedValue(threeTargets());
      renderOverview();
      await screen.findByText('Dokumente');
      // Backed up elsewhere, its first upload to Google Drive is paused: Läuft noch.
      expect(groupOf('Fotos')).toBe('Läuft noch');
      const head = within(headOf('Fotos'));
      const say = head.getByText('erstes Hochladen: Google Drive');
      expect(say).toHaveClass('ov-when-run');
      expect(say).not.toHaveClass('ov-when-warning');
      expect(say.closest('.it-say')?.querySelector('svg[data-kind="run"]')).toHaveAttribute('aria-hidden', 'true');
      // The words do not say the time: the meta does.
      expect(head.getByText('Letztes Backup vor 9 Stunden')).toHaveClass('it-last');
      // Under the head, its sentence and the bar.
      const strip = rowOf('Fotos').querySelector<HTMLElement>('.it-extra')!;
      expect(within(strip).getByText(/^erstes Hochladen angehalten: .* Geht nach dem nächsten geplanten Backup weiter\.$/)).toHaveClass('it-extra-text');
      expect(strip.querySelector('.pr')).toHaveAttribute('aria-hidden', 'true');
    });

    it('marks a first upload also while every folder ticks the same targets', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders) => {
          itemOf(folders, 'Fotos').pairs = [pair(DISK, { ago: null, state: 'first_upload', upload })];
          itemOf(folders, 'Fotos').lastBackupAt = null;
        }),
      );
      renderOverview();
      await screen.findByText('Dokumente');
      expect(within(headOf('Fotos')).getByText('erstes Hochladen: Lokale Platte')).not.toHaveClass('ov-when-warning');
      expect(groupOf('Fotos')).toBe('Läuft noch');
      const strip = rowOf('Fotos').querySelector<HTMLElement>('.it-extra')!;
      expect(within(strip).getByText('erstes Hochladen: 120 von 312 GB durchgesehen, noch etwa 21 Stunden bei höchstens 20 Mbit/s.')).not.toHaveClass('ov-when-warning');
      expect(strip.querySelector('.pr-fill')).toHaveStyle({ width: `${(120 / 312) * 100}%` });
    });
  });

  describe('the state of an entry', () => {
    it('says why it is not fine, with the target', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Fotos').pairs[1] = pair(BOX, { state: 'overdue', overdueDays: 8, ago: 8 * 24 });
        }),
      );
      renderOverview();
      await screen.findByText('Dokumente');
      expect(within(headOf('Fotos')).getByText('Storage Box seit 8 Tagen nicht')).toHaveClass('ov-when-warning');
      expect(within(headOf('Fotos')).getByText('Letztes Backup vor 9 Stunden')).toBeInTheDocument();
    });

    it('names the worst reason: a failure before an overdue pair before unreadable files', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Fotos').pairs = [
            pair(DISK, { state: 'unreadable' }),
            pair(BOX, { state: 'overdue', overdueDays: 8, ago: 8 * 24 }),
            pair(DRIVE, { state: 'failed' }),
          ];
        }),
      );
      renderOverview();
      await screen.findByText('Dokumente');
      expect(within(headOf('Fotos')).getByText('Google Drive fehlgeschlagen')).toHaveClass('ov-when-error');
      expect(within(headOf('Fotos')).getByText('Letztes Backup vor 9 Stunden')).toBeInTheDocument();
    });

    it('names the pair that is overdue longest', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Fotos').pairs = [
            pair(DISK, { state: 'overdue', overdueDays: 3, ago: 3 * 24 }),
            pair(BOX, { state: 'overdue', overdueDays: 8, ago: 8 * 24 }),
          ];
        }),
      );
      renderOverview();
      await screen.findByText('Dokumente');
      expect(within(headOf('Fotos')).getByText('Storage Box seit 8 Tagen nicht')).toBeInTheDocument();
    });

    it('names a first upload that does not progress, and unreadable files, with the target', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Fotos').pairs = [pair(DISK), pair(BOX), pair(DRIVE, { state: 'first_upload_stalled', ago: null, upload })];
          itemOf(folders, 'Dokumente').pairs = [pair(DISK, { state: 'unreadable' }), pair(BOX)];
        }),
      );
      renderOverview();
      await screen.findByText('Dokumente');
      expect(within(headOf('Fotos')).getByText('Google Drive kommt nicht voran')).toHaveClass('ov-when-warning');
      expect(within(headOf('Dokumente')).getByText('Lokale Platte unvollständig')).toHaveClass('ov-when-warning');
      // A stalled first upload asks for a look: no strip of a run under its head.
      expect(groupOf('Fotos')).toBe('Bitte ansehen');
      expect(rowOf('Fotos').querySelector('.it-extra')).toBeNull();
    });

    it('says a USB-Platte that is missing, in yellow, after a failure and before an overdue pair', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Fotos').pairs = [
            pair(BOX, { state: 'overdue', overdueDays: 8, ago: 8 * 24 }),
            pair(USB, { state: 'usb_missing', ago: 4 * 24 }),
          ];
          itemOf(folders, 'Dokumente').pairs = [pair(USB, { state: 'usb_missing' }), pair(BOX, { state: 'failed' })];
        }),
      );
      renderOverview();
      await screen.findByText('Dokumente');
      expect(within(headOf('Fotos')).getByText('USB-Platte fehlt')).toHaveClass('ov-when-warning');
      expect(within(headOf('Dokumente')).getByText('Storage Box fehlgeschlagen')).toHaveClass('ov-when-error');
    });

    it('puts a folder with a USB-Platte that is missing under Bitte ansehen, as an overdue one', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Dokumente').pairs[0] = pair(USB, { state: 'usb_missing' });
        }),
      );
      renderOverview();
      await screen.findByText('Dokumente');
      expect(namesIn('Bitte ansehen')).toEqual(['Dokumente']);
      expect(countOf('Bitte ansehen')).toBe('1');
    });

    it('puts a folder with a failed or overdue pair under Bitte ansehen', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Fotos').pairs[1] = pair(BOX, { state: 'overdue', overdueDays: 8, ago: 8 * 24 });
          itemOf(folders, 'Dokumente').pairs[0] = pair(DISK, { state: 'failed' });
        }),
      );
      renderOverview();
      await screen.findByText('Dokumente');
      expect(namesIn('Bitte ansehen')).toEqual(['Dokumente', 'Fotos']);
      expect(namesIn('In Ordnung')).toEqual(['Rechnungen']);
    });

    it('puts a folder whose first upload waits, and that is backed up elsewhere, under Läuft noch, not under Bitte ansehen', async () => {
      vi.mocked(getOverview).mockResolvedValue(threeTargets());
      renderOverview();
      await screen.findByText('Dokumente');
      // Fotos has a first upload that is not complete.
      expect(groupTitles()).toEqual(['Läuft noch', 'In Ordnung']);
      expect(namesIn('Läuft noch')).toEqual(['Fotos']);
      expect(namesIn('In Ordnung')).toEqual(['Dokumente', 'Rechnungen']);
    });

    it('groups stand in the order Bitte ansehen, Läuft noch, In Ordnung, Ausgeschaltet', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders) => {
          folders.items = [
            folderItem({ id: 'a', name: 'Aus', enabled: false, targetIds: ['t1'] }),
            folderItem({ id: 'b', name: 'Gut', targetIds: ['t1'], lastBackupAt: hoursAgo(9), pairs: [pair(DISK)] }),
            folderItem({ id: 'c', name: 'Neu', targetIds: ['t1'], pairs: [pair(DISK, { state: 'waiting', ago: null })] }),
            folderItem({ id: 'd', name: 'Kaputt', targetIds: ['t1'], lastBackupAt: hoursAgo(9), pairs: [pair(DISK, { state: 'failed' })] }),
          ];
        }),
      );
      renderOverview();
      await screen.findByText('Kaputt');
      expect(groupTitles()).toEqual(['Bitte ansehen', 'Läuft noch', 'In Ordnung', 'Ausgeschaltet']);
      expect(['Kaputt', 'Neu', 'Gut', 'Aus'].map(groupOf)).toEqual(['Bitte ansehen', 'Läuft noch', 'In Ordnung', 'Ausgeschaltet']);
      // Each a section named by its heading, with its count and a list.
      for (const title of ['Bitte ansehen', 'Läuft noch', 'In Ordnung', 'Ausgeschaltet']) {
        const group = groupNamed(title)!;
        expect(group.tagName).toBe('SECTION');
        expect(countOf(title)).toBe('1');
        expect(within(group).getByRole('list')).toHaveClass('it-list');
      }
    });

    it('an empty group is not shown', async () => {
      renderOverview();
      await screen.findByText('Dokumente');
      expect(groupTitles()).toEqual(['In Ordnung', 'Ausgeschaltet']);
      expect(screen.queryByRole('heading', { name: /^Bitte ansehen/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: /^Läuft noch/ })).not.toBeInTheDocument();
    });

    it('in Bitte ansehen errors stand before warnings', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders) => {
          folders.items = [
            folderItem({ id: 'a', name: 'Spät', targetIds: ['t1'], lastBackupAt: hoursAgo(9), pairs: [pair(DISK, { state: 'overdue', overdueDays: 3 })] }),
            folderItem({ id: 'b', name: 'Kaputt', targetIds: ['t1'], lastBackupAt: hoursAgo(9), pairs: [pair(DISK, { state: 'failed' })] }),
            folderItem({ id: 'c', name: 'Weg', targetIds: ['t1'], sourceMissing: true, subfolders: null }),
            folderItem({ id: 'd', name: 'Auch kaputt', targetIds: ['t1'], pairs: [pair(DISK, { state: 'failed', ago: null })] }),
          ];
        }),
      );
      renderOverview();
      await screen.findByText('Kaputt');
      expect(namesIn('Bitte ansehen')).toEqual(['Kaputt', 'Auch kaputt', 'Spät', 'Weg']);
      expect(countOf('Bitte ansehen')).toBe('4');
    });
  });

  describe('an opened entry with several targets', () => {
    it('the duration is a fact in the opened part', async () => {
      vi.mocked(getOverview).mockResolvedValue(threeTargets());
      renderOverview();
      await screen.findByText('Dokumente');
      // Not in the head.
      expect(within(headOf('Fotos')).queryByText('6 min 12')).not.toBeInTheDocument();
      const details = await openItem('Fotos');
      const term = within(details).getByText('Dauer');
      expect(term.tagName).toBe('DT');
      expect(term.closest('dl')).toHaveClass('facts');
      expect(term.nextElementSibling).toHaveTextContent('6 min 12');
      // Never backed up: no duration to name.
      unmountAll();
      vi.mocked(getOverview).mockResolvedValue(
        withFolders((folders) => {
          itemOf(folders, 'Fotos').lastDurationSeconds = null;
        }),
      );
      renderOverview();
      expect(within(await openItem('Fotos')).queryByText('Dauer')).not.toBeInTheDocument();
    });

    it('shows a line per target, the retention and the three buttons', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          const [disk, box] = itemOf(folders, 'Fotos').pairs;
          Object.assign(disk!, { nextDueAt: new Date('2026-12-02T03:00:00').toISOString() });
          Object.assign(box!, { nextDueAt: new Date('2026-12-06T04:00:00').toISOString(), lastSuccessAt: hoursAgo(6 * 24) });
          Object.assign(itemOf(folders, 'Fotos').pairs[2]!, { state: 'first_upload', upload });
        }),
      );
      renderOverview();
      const details = within(await openItem('Fotos'));
      const lines = details.getAllByRole('listitem').filter((line) => line.classList.contains('ov-pair'));
      expect(lines).toHaveLength(3);
      expect(lines[0]).toHaveTextContent('Lokale Platte vor 9 Stunden als Nächstes morgen 03:00');
      expect(lines[1]).toHaveTextContent('Storage Box vor 6 Tagen als Nächstes 06.12. 04:00');
      expect(lines[2]).toHaveTextContent(
        'Google Drive erstes Hochladen: 120 von 312 GB durchgesehen, noch etwa 21 Stunden bei höchstens 20 Mbit/s. Bis es fertig ist, ist Fotos dort noch nicht gesichert.',
      );
      expect(details.getByText('Aufbewahrung: wie das Ziel')).toBeInTheDocument();
      expect(details.getByRole('button', { name: 'Wohin und wie lange' })).toBeInTheDocument();
      expect(details.getByRole('button', { name: 'Jetzt sichern' })).toBeInTheDocument();
      expect(details.getByRole('button', { name: 'Entfernen' })).toBeInTheDocument();
    });

    it('says \u201eNur von Hand\u201c for a target without a due time', async () => {
      vi.mocked(getOverview).mockResolvedValue(threeTargets());
      renderOverview();
      const details = within(await openItem('Rechnungen'));
      expect(details.getByText('Nur von Hand')).toBeInTheDocument();
    });

    it('tells the own numbers of a folder, in all targets', async () => {
      vi.mocked(getOverview).mockResolvedValue(threeTargets());
      renderOverview();
      const details = within(await openItem('Dokumente'));
      expect(
        details.getByText('Aufbewahrung: eigene, 14 tägliche, 8 wöchentliche, 24 monatliche Stände, in allen Zielen'),
      ).toBeInTheDocument();
    });

    it('says in words why a pair is not in order, with the target', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Fotos').pairs = [
            pair(DISK, { state: 'overdue', overdueDays: 8, ago: 8 * 24 }),
            pair(BOX, { state: 'failed', ago: 30 }),
            pair(DRIVE, { state: 'waiting', ago: null }),
          ];
        }),
      );
      renderOverview();
      const details = within(await openItem('Fotos'));
      expect(details.getByText('Lokale Platte: seit 8 Tagen nicht gesichert')).toHaveClass('ov-when-warning');
      expect(details.getByText('Storage Box fehlgeschlagen, letzter Erfolg vor 1 Tag')).toHaveClass('ov-when-error');
      expect(details.getByText('wartet auf das erste Backup')).toBeInTheDocument();
    });

    it('says on its line that a USB-Platte is missing, in yellow, with the last success and the next time', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Fotos').pairs = [
            pair(USB, { state: 'usb_missing', ago: 30, nextDueAt: new Date('2026-12-06T04:00:00').toISOString() }),
            pair(BOX, { state: 'usb_missing', ago: null }),
          ];
        }),
      );
      renderOverview();
      const details = within(await openItem('Fotos'));
      const lines = details.getAllByRole('listitem').filter((line) => line.classList.contains('ov-pair'));
      expect(lines[0]).toHaveTextContent('Meine Platte USB-Platte fehlt, letzter Erfolg vor 1 Tag als Nächstes 06.12. 04:00');
      expect(lines[1]).toHaveTextContent('Storage Box USB-Platte fehlt Nur von Hand');
      expect(within(lines[0]!).getByText(/^USB-Platte fehlt/)).toHaveClass('ov-when-warning');
    });

    it('names the next time on the line of a failed pair too', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Fotos').pairs = [
            pair(DISK, { state: 'failed', ago: 30, nextDueAt: new Date('2026-12-06T04:00:00').toISOString() }),
            pair(BOX, { state: 'failed', ago: null }),
          ];
        }),
      );
      renderOverview();
      const details = within(await openItem('Fotos'));
      const lines = details.getAllByRole('listitem').filter((line) => line.classList.contains('ov-pair'));
      expect(lines[0]).toHaveTextContent('Lokale Platte fehlgeschlagen, letzter Erfolg vor 1 Tag als Nächstes 06.12. 04:00');
      expect(lines[1]).toHaveTextContent('Storage Box fehlgeschlagen Nur von Hand');
    });

    it('says that a stopped first upload goes on after the next planned backup, or with\u201eJetzt sichern\u201c when none has a rhythm', async () => {
      const paused = (folders: OverviewArea) => {
        itemOf(folders, 'Fotos').pairs = [pair(DISK), pair(DRIVE, { state: 'first_upload_paused', ago: null, upload })];
      };
      vi.mocked(getOverview).mockResolvedValue(threeTargets(paused));
      renderOverview();
      const details = within(await openItem('Fotos'));
      expect(details.getByText(/erstes Hochladen angehalten: 120 von 312 GB durchgesehen\. Geht nach dem nächsten geplanten Backup weiter\./)).toBeInTheDocument();
      unmountAll();
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          paused(folders);
          folders.targets = folders.targets.map((entry) => ({ ...entry, schedule: { kind: 'manual' as const } }));
        }),
      );
      renderOverview();
      const manual = within(await openItem('Fotos'));
      expect(manual.getByText(/Geht mit \u201eJetzt sichern\u201c weiter\./)).toBeInTheDocument();
    });

    it('says in words that a first upload does not progress', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Fotos').pairs = [pair(DISK), pair(DRIVE, { state: 'first_upload_stalled', ago: null, upload })];
        }),
      );
      renderOverview();
      const details = within(await openItem('Fotos'));
      expect(details.getByText('erstes Hochladen kommt nicht voran: 120 von 312 GB durchgesehen. Drück \u201eJetzt sichern\u201c, damit es weitergeht.')).toHaveClass('ov-when-warning');
    });

    it('shows a target that held states before muted, with what the app does there', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          itemOf(folders, 'Rechnungen').formerTargets = [{ targetId: 't2', name: 'Storage Box' }];
        }),
      );
      renderOverview();
      const details = within(await openItem('Rechnungen'));
      expect(details.getByText('Ältere Stände in Storage Box. Die App entfernt dort nichts mehr.')).toHaveClass('ov-former');
    });

    it('shows no line of a target for a folder that ticks none, only the retention and the buttons', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        threeTargets((folders) => {
          Object.assign(itemOf(folders, 'Rechnungen'), { pairs: [], targetIds: [] });
        }),
      );
      renderOverview();
      const details = within(await openItem('Rechnungen'));
      expect(details.queryAllByRole('listitem').filter((line) => line.classList.contains('ov-pair'))).toHaveLength(0);
      expect(details.getByText('Aufbewahrung: wie das Ziel')).toBeInTheDocument();
      expect(details.getByRole('button', { name: 'Wohin und wie lange' })).toBeInTheDocument();
    });

    it('offers \u201eWohin und wie lange\u201c also with a single target, and opens the dialog of the folder', async () => {
      vi.mocked(getTargets).mockResolvedValue([target()]);
      renderOverview();
      const details = within(await openItem('Dokumente'));
      await userEvent.click(details.getByRole('button', { name: 'Wohin und wie lange' }));
      expect(await screen.findByRole('dialog', { name: 'Dokumente: wohin und wie lange' })).toBeInTheDocument();
      expect(within(dialog()).getByRole('heading', { name: 'Ziele' })).toBeInTheDocument();
    });

    it('saves from the dialog, loads the overview and the targets again, and gives the focus back to its button', async () => {
      vi.mocked(getTargets).mockResolvedValue([target()]);
      vi.mocked(saveItemSettings).mockResolvedValue();
      renderOverview();
      const invalidate = vi.spyOn(client, 'invalidateQueries');
      const details = within(await openItem('Dokumente'));
      const opener = details.getByRole('button', { name: 'Wohin und wie lange' });
      await userEvent.click(opener);
      await within(await screen.findByRole('dialog')).findByRole('heading', { name: 'Ziele' });
      await userEvent.click(within(dialog()).getByRole('radio', { name: 'Eigene' }));
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
      expect(saveItemSettings).toHaveBeenCalledWith('i1', { targetIds: ['t1'], retention: { daily: 7, weekly: 4, monthly: 12 } });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['overview'] });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['targets'] });
      expect(opener).toHaveFocus();
    });

    it('closes the dialog with Escape and gives the focus back', async () => {
      vi.mocked(getTargets).mockResolvedValue([target()]);
      renderOverview();
      const details = within(await openItem('Dokumente'));
      const opener = details.getByRole('button', { name: 'Wohin und wie lange' });
      await userEvent.click(opener);
      await screen.findByRole('dialog');
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(opener).toHaveFocus();
    });
  });

  describe('the reason in the status box', () => {
    it.each([
      [
        'error',
        { key: 'failed|f|t|-', level: 'error', notify: true, code: 'failed', itemId: 'f', item: 'Fotos', targetId: 't', target: 'Google Drive', copy: false },
        'Fotos wurde nicht zu Google Drive gesichert. Im Protokoll steht, was passiert ist.',
      ],
      [
        'warning',
        { key: 'overdue|f|t|-', level: 'warning', notify: true, code: 'overdue', itemId: 'f', item: 'Fotos', targetId: 't', target: 'Storage Box', days: 8 },
        'Fotos ist seit 8 Tagen nicht in Storage Box gesichert.',
      ],
      [
        'warning',
        {
          key: 'upload_stalled|f|t|-', level: 'warning', notify: true, code: 'upload_stalled', itemId: 'f', item: 'Fotos', targetId: 't',
          target: 'Google Drive', days: 2, copy: false, vm: false,
        },
        'Das erste Hochladen von Fotos zu Google Drive kommt seit 2 Tagen nicht voran. Drück bei Fotos \u201eJetzt sichern\u201c, damit es weitergeht.',
      ],
    ] as const)('names folder and target of a %s: %j', async (health, reason, line) => {
      const overview = threeTargets();
      overview.status = { ...overview.status, health, reasons: [reason] };
      vi.mocked(getOverview).mockResolvedValue(overview);
      renderOverview();
      expect(await screen.findByText(line)).toBeInTheDocument();
    });
  });

  describe('adding a folder to targets', () => {
    const box = () => target({ id: 't2', name: 'Storage Box', kind: 'storagebox', effectiveSchedule: SUNDAYS, schedule: SUNDAYS });
    const drive = () => target({ id: 't3', name: 'Google Drive', kind: 'gdrive', effectiveSchedule: EVERY_2, schedule: EVERY_2 });
    const disk = () => target({ effectiveSchedule: DAILY });

    /** Opens the dialog and goes into "Dokumente" (the fixtures hold Dokumente and Fotos already). */
    async function openDokumente(): Promise<void> {
      await userEvent.click(await screen.findByRole('button', { name: 'Ordner hinzufügen' }));
      await userEvent.click(await within(dialog()).findByRole('button', { name: 'Dokumente' }));
      await within(dialog()).findByRole('checkbox', { name: 'Scans auswählen' });
    }

    /** Ticks a folder shown and waits until it is added. */
    async function tickAdded(name: string, count = 1): Promise<void> {
      await userEvent.click(within(dialog()).getByRole('checkbox', { name: `${name} auswählen` }));
      await within(dialog()).findByRole('heading', { name: `${count} Ordner hinzugefügt` });
    }

    const saveIn = (name: string) => within(dialog()).getByRole('checkbox', { name });

    beforeEach(() => {
      vi.mocked(addFolder).mockImplementation(async (path) => {
        const name = path.split('/').at(-1)!;
        return folderItem({ id: `i-${name}`, name, path });
      });
    });

    it('stands above the folders, ticks the targets of the last new folder, and goes with each tick from then on', async () => {
      vi.mocked(getOverview).mockResolvedValue(threeTargets());
      vi.mocked(getTargets).mockResolvedValue([disk(), box(), drive()]);
      renderOverview();
      await openDokumente();
      const heading = await within(dialog()).findByRole('heading', { name: 'Sichern in' });
      const choose = within(dialog()).getByRole('heading', { name: 'Ordner wählen' });
      expect(heading.compareDocumentPosition(choose) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(await within(dialog()).findByRole('checkbox', { name: 'Lokale Platte' })).toBeChecked();
      expect(saveIn('Storage Box')).toBeChecked();
      expect(saveIn('Google Drive')).not.toBeChecked();
      await userEvent.click(saveIn('Google Drive'));
      await tickAdded('Scans');
      expect(addFolder).toHaveBeenCalledWith('/mnt/user/Dokumente/Scans', [], ['t1', 't2', 't3']);
      // A folder added keeps its targets: a change now goes with the next tick only.
      await userEvent.click(saveIn('Storage Box'));
      await tickAdded('Steuer', 2);
      expect(addFolder).toHaveBeenLastCalledWith('/mnt/user/Dokumente/Steuer', [], ['t1', 't3']);
      expect(addFolder).toHaveBeenCalledTimes(2);
      expect(saveItemSettings).not.toHaveBeenCalled();
    });

    it('sends what the last folder ticked when nothing is changed', async () => {
      vi.mocked(getOverview).mockResolvedValue(threeTargets());
      vi.mocked(getTargets).mockResolvedValue([disk(), box(), drive()]);
      renderOverview();
      await openDokumente();
      await within(dialog()).findByRole('checkbox', { name: 'Lokale Platte' });
      await tickAdded('Scans');
      expect(addFolder).toHaveBeenCalledWith('/mnt/user/Dokumente/Scans', [], ['t1', 't2']);
    });

    it('says one sentence with a single target, and sends it', async () => {
      vi.mocked(getTargets).mockResolvedValue([disk()]);
      renderOverview();
      await openDokumente();
      expect(await within(dialog()).findByText('Wird in Lokale Platte gesichert, täglich 03:00.')).toBeInTheDocument();
      const part = within(dialog()).getByRole('heading', { name: 'Sichern in' }).closest('section')!;
      expect(within(part).queryByRole('checkbox')).not.toBeInTheDocument();
      await tickAdded('Scans');
      expect(addFolder).toHaveBeenCalledWith('/mnt/user/Dokumente/Scans', [], ['t1']);
    });

    it('locks the ticks of the folders while no target is ticked, and says why', async () => {
      vi.mocked(getOverview).mockResolvedValue(threeTargets());
      vi.mocked(getTargets).mockResolvedValue([disk(), box(), drive()]);
      renderOverview();
      await openDokumente();
      await userEvent.click(await within(dialog()).findByRole('checkbox', { name: 'Lokale Platte' }));
      await userEvent.click(saveIn('Storage Box'));
      expect(within(dialog()).getByText('Wähle mindestens ein Ziel.')).toBeInTheDocument();
      const scans = within(dialog()).getByRole('checkbox', { name: 'Scans auswählen' });
      expect(scans).toBeDisabled();
      expect(scans).toHaveAccessibleDescription('Wähle mindestens ein Ziel.');
      expect(within(dialog()).getByRole('button', { name: 'Diesen Ordner nehmen' })).toBeDisabled();
      expect(addFolder).not.toHaveBeenCalled();
      await userEvent.click(saveIn('Google Drive'));
      expect(within(dialog()).queryByText('Wähle mindestens ein Ziel.')).not.toBeInTheDocument();
      expect(scans).toBeEnabled();
      await tickAdded('Scans');
      expect(addFolder).toHaveBeenCalledWith('/mnt/user/Dokumente/Scans', [], ['t3']);
    });

    it('sends the person to the settings without a target, and adds the folder all the same', async () => {
      vi.mocked(getOverview).mockResolvedValue(emptyFixture);
      vi.mocked(getTargets).mockResolvedValue([]);
      renderOverview();
      await openDokumente();
      expect(await within(dialog()).findByText(wholeText('Lege zuerst unter Einstellungen ein Ziel an.'))).toBeInTheDocument();
      expect(within(dialog()).getByRole('link', { name: 'Einstellungen' })).toHaveAttribute('href', '/einstellungen');
      await tickAdded('Scans');
      expect(addFolder).toHaveBeenCalledWith('/mnt/user/Dokumente/Scans', [], []);
    });

    it('locks the ticks of the folders until the list of targets is known, and says when it cannot be loaded', async () => {
      const answer = deferred<TargetView[]>();
      vi.mocked(getTargets).mockReturnValue(answer.promise);
      renderOverview();
      await openDokumente();
      const scans = within(dialog()).getByRole('checkbox', { name: 'Scans auswählen' });
      expect(scans).toBeDisabled();
      expect(within(dialog()).getByRole('button', { name: 'Diesen Ordner nehmen' })).toBeDisabled();
      answer.reject(new ApiFailure(0, 'network'));
      expect(await within(dialog()).findByText('Der Server antwortet nicht. Läuft der Container?')).toBeInTheDocument();
      expect(scans).toBeDisabled();
      expect(addFolder).not.toHaveBeenCalled();
    });
  });
});

/** The section of an area by the heading of its head (it holds the count and „Bitte ansehen" too). */
function areaOf(title: 'Docker' | 'VMs'): HTMLElement {
  const heading = screen.getAllByRole('heading', { level: 2 }).find((candidate) => candidate.textContent?.startsWith(title));
  const area = heading?.closest<HTMLElement>('section') ?? null;
  if (area === null) throw new Error(`no area ${title}`);
  return area;
}

/** The entry of a name in an area: its list item. */
function entryIn(area: HTMLElement, name: string): HTMLElement {
  const entry = within(area).getAllByRole('listitem').find((item) => item.querySelector('.it-name')?.textContent === name);
  if (entry === undefined) throw new Error(`no entry ${name}`);
  return entry;
}

// These two parts show the areas of task 7 (DockerArea, VmArea) in the structure of the click-throughs: a section with
// its heading, the entries as list items, the size in .it-size, the switch after opening, „Bitte ansehen" in the head.
describe('Overview, the area Docker', () => {
  /** The demo overview with the facts of Docker: the area Docker is the real one. */
  function withDocker(items = [containerItem('Nextcloud'), containerItem('Plex', { enabled: false })], docker = {}): OverviewData {
    const overview = structuredClone(demoFixture);
    overview.areas = overview.areas.map((area) => (area.kind === 'docker' ? dockerArea(items, docker) : area));
    return overview;
  }

  it('shows the containers of the server in place of the examples', async () => {
    vi.mocked(getOverview).mockResolvedValue(withDocker());
    renderOverview();
    await screen.findByRole('button', { name: 'Nextcloud' });
    const area = areaOf('Docker');
    expect(within(area).getByText('1 von 2 gesichert')).toBeInTheDocument();
    expect(entryIn(area, 'Nextcloud').querySelector('.it-size')).toHaveTextContent('2 GB');
    // The switch stands in the opened part.
    await userEvent.click(within(entryIn(area, 'Plex')).getByRole('button', { name: 'Plex' }));
    expect(within(entryIn(area, 'Plex')).getByRole('switch', { name: 'Plex sichern' })).toHaveAttribute('aria-checked', 'false');
    // The demo's examples are gone.
    expect(screen.queryByText('Vaultwarden')).not.toBeInTheDocument();
    // Nothing asks for a look: the head does not say „Bitte ansehen".
    expect(within(area).queryByText('Bitte ansehen')).not.toBeInTheDocument();
  });

  it('says „Bitte ansehen" in its head when a container asks for a look', async () => {
    vi.mocked(getOverview).mockResolvedValue(
      withDocker([containerItem('Nextcloud', { pairs: [okPair('Lokale Platte', { state: 'failed' })] }), containerItem('Plex', { enabled: false })]),
    );
    renderOverview();
    await screen.findByRole('button', { name: 'Nextcloud' });
    const heading = within(areaOf('Docker')).getAllByRole('heading', { level: 2 })[0]!;
    const attention = within(heading).getByText('Bitte ansehen');
    expect(attention.closest('.sec-attention')).toHaveClass('ov-when-error');
  });

  it('keeps the example as it is today when the answer has no facts of Docker', async () => {
    renderOverview();
    expect(await screen.findByText('Vaultwarden')).toBeInTheDocument();
    // An example: no switch, no button.
    expect(screen.queryByRole('switch', { name: 'Vaultwarden sichern' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Vaultwarden' })).not.toBeInTheDocument();
    expect(screen.queryByText('Ausblenden')).not.toBeInTheDocument();
  });

  it('shows the introduction under the box of the status, and „Ausblenden“ hides it', async () => {
    vi.mocked(getOverview).mockResolvedValue(withDocker(undefined, { intro: true }));
    vi.mocked(markDockerSeen).mockResolvedValue();
    renderOverview();
    expect(
      await screen.findByText(
        'Die App kann jetzt auch Docker-Container sichern. Unter „Docker“ stehen alle Container deines Servers, ausgeschaltet. Schalte ein, was gesichert werden soll.',
      ),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ausblenden' }));
    expect(markDockerSeen).toHaveBeenCalledWith({ names: [], intro: true });
    // The overview is loaded again.
    await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(2));
  });

  it('names the new containers, and „Ausblenden“ sends their names', async () => {
    vi.mocked(getOverview).mockResolvedValue(withDocker(undefined, { newNames: ['A', 'B'] }));
    vi.mocked(markDockerSeen).mockResolvedValue();
    renderOverview();
    expect(await screen.findByText('Neu in Docker: A, B. Schalte unter „Docker“ ein, was gesichert werden soll.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ausblenden' }));
    expect(markDockerSeen).toHaveBeenCalledWith({ names: ['A', 'B'] });
  });

  it('shows no hint when there is none', async () => {
    vi.mocked(getOverview).mockResolvedValue(withDocker());
    renderOverview();
    await screen.findByRole('button', { name: 'Nextcloud' });
    expect(screen.queryByRole('button', { name: 'Ausblenden' })).not.toBeInTheDocument();
  });

  it('switches a container on by its name', async () => {
    vi.mocked(getOverview).mockResolvedValue(withDocker());
    vi.mocked(patchContainer).mockResolvedValue(containerItem('Plex'));
    renderOverview();
    // The area is there once the overview has loaded: wait for the entry before looking for its section.
    await screen.findByRole('button', { name: 'Plex' });
    const area = areaOf('Docker');
    await userEvent.click(within(area).getByRole('button', { name: 'Plex' }));
    await userEvent.click(within(entryIn(area, 'Plex')).getByRole('switch', { name: 'Plex sichern' }));
    expect(patchContainer).toHaveBeenCalledWith('Plex', { enabled: true });
  });

  it('is usable by keyboard: the name opens the entry, and Tab leads into its opened part', async () => {
    vi.mocked(getOverview).mockResolvedValue(withDocker([containerItem('Nextcloud')]));
    renderOverview();
    const toggle = await screen.findByRole('button', { name: 'Nextcloud' });
    toggle.focus();
    await userEvent.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await userEvent.tab();
    expect(detailsOf(toggle)).toContainElement(document.activeElement as HTMLElement);
  });
});

describe('Overview, the area VMs', () => {
  /** The demo overview with the facts of the VMs: the area VMs is the real one. */
  function withVms(items = [vmItem({ name: 'Windows 11' }), vmItem({ name: 'Ubuntu Server', enabled: false, vm: { state: 'off' } })], vms = {}): OverviewData {
    const overview = structuredClone(demoFixture);
    overview.areas = overview.areas.map((area) => (area.kind === 'vms' ? vmArea({ items, vms }) : area));
    return overview;
  }

  it('the vms area replaces the examples', async () => {
    vi.mocked(getOverview).mockResolvedValue(withVms());
    renderOverview();
    await screen.findByRole('button', { name: 'Windows 11' });
    const area = areaOf('VMs');
    expect(within(area).getByText('1 von 2 gesichert')).toBeInTheDocument();
    expect(entryIn(area, 'Windows 11').querySelector('.it-size')).toHaveTextContent('42 GB');
    await userEvent.click(within(entryIn(area, 'Ubuntu Server')).getByRole('button', { name: 'Ubuntu Server' }));
    expect(within(entryIn(area, 'Ubuntu Server')).getByRole('switch', { name: 'Ubuntu Server sichern' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByText('Home Assistant')).not.toBeInTheDocument();
    // A VM whose last backup failed: the head asks for a look.
    unmountAll();
    vi.mocked(getOverview).mockResolvedValue(withVms([vmItem({ name: 'Windows 11', pairs: [{ ...vmItem().pairs[0]!, state: 'failed' }] })]));
    renderOverview();
    await screen.findByRole('button', { name: 'Windows 11' });
    expect(within(areaOf('VMs').querySelector('h2')!).getByText('Bitte ansehen').closest('.sec-attention')).toHaveClass('ov-when-error');
  });

  it('keeps the examples when the answer has no facts of the VMs', async () => {
    renderOverview();
    expect(await screen.findByText('Home Assistant')).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Home Assistant sichern' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Home Assistant' })).not.toBeInTheDocument();
  });

  it('intro and new names under the status box with Ausblenden', async () => {
    const items = [vmItem({ name: 'Windows 11' }), vmItem({ name: 'Neue', enabled: false, vm: { isNew: true, configured: false, state: 'off' } })];
    vi.mocked(getOverview).mockResolvedValue(withVms(items, { intro: true, newNames: ['Neue'] }));
    vi.mocked(markVmsSeen).mockResolvedValue();
    renderOverview();
    expect(await screen.findByText(t.vms.intro)).toBeInTheDocument();
    expect(screen.getByText('Neu unter VMs: Neue.')).toBeInTheDocument();
    const [introHide, newHide] = screen.getAllByRole('button', { name: 'Ausblenden' });
    await userEvent.click(introHide!);
    expect(markVmsSeen).toHaveBeenLastCalledWith({ uuids: [], intro: true });
    await userEvent.click(newHide!);
    expect(markVmsSeen).toHaveBeenLastCalledWith({ uuids: [items[1]!.vm!.uuid] });
    await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(3));
  });

  it('shows no hint when there is none', async () => {
    vi.mocked(getOverview).mockResolvedValue(withVms());
    renderOverview();
    await screen.findByRole('button', { name: 'Windows 11' });
    expect(screen.queryByRole('button', { name: 'Ausblenden' })).not.toBeInTheDocument();
  });

  it('switches a VM on by its UUID, asks first and sends confirmed only after Einschalten', async () => {
    const items = [vmItem({ name: 'Ubuntu Server', enabled: false, vm: { state: 'off' } })];
    vi.mocked(getOverview).mockResolvedValue(withVms(items));
    const refusal = new ApiFailure(409, 'vm_confirm');
    refusal.estimates = [{ targetId: 'Lokale Platte', seconds: 720, remote: false, sizeBytes: null, uploadLimitMbit: null }];
    vi.mocked(patchVm).mockRejectedValueOnce(refusal).mockResolvedValue(items[0]!);
    renderOverview();
    // The area is there once the overview has loaded: wait for the entry before looking for its section.
    await screen.findByRole('button', { name: 'Ubuntu Server' });
    await userEvent.click(within(areaOf('VMs')).getByRole('button', { name: 'Ubuntu Server' }));
    await userEvent.click(within(entryIn(areaOf('VMs'), 'Ubuntu Server')).getByRole('switch', { name: 'Ubuntu Server sichern' }));
    expect(patchVm).toHaveBeenCalledWith(items[0]!.vm!.uuid, { enabled: true });
    await userEvent.click(await screen.findByRole('button', { name: 'Einschalten' }));
    expect(patchVm).toHaveBeenLastCalledWith(items[0]!.vm!.uuid, { enabled: true, confirmed: true });
  });
});

describe('Overview, the box after connecting (Etappe 7)', () => {
  it('with connectHint the box after stands until Verstanden', async () => {
    sessionState = { ...sessionState, connectHint: true };
    vi.mocked(closeConnectHint).mockResolvedValue(undefined);
    refresh.mockImplementation(async () => {
      // The server stops sending the hint once it is closed; the page takes what the state says.
      sessionState = { ...sessionState, connectHint: false };
      return null;
    });
    const view = renderOverview();
    expect(await screen.findByText(t.connect.after)).toBeInTheDocument();
    expect(screen.queryByText(t.connect.afterWithout)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: t.connect.afterClose }));
    await waitFor(() => expect(closeConnectHint).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    view.unmount();
    renderOverview();
    await screen.findByText('Dokumente');
    expect(screen.queryByText(t.connect.after)).not.toBeInTheDocument();
  });

  it('after a connect without settings the box says its own sentence, and Verstanden closes it as well', async () => {
    sessionState = { ...sessionState, connectHint: 'without' };
    vi.mocked(closeConnectHint).mockResolvedValue(undefined);
    refresh.mockImplementation(async () => {
      sessionState = { ...sessionState, connectHint: false };
      return null;
    });
    const view = renderOverview();
    expect(
      await screen.findByText(
        'Das Ziel ist verbunden, ohne Einstellungen. Deine früheren Einträge findest du unter „Wiederherstellen“ bei den entfernten Einträgen. Leg neu an, was die App sichern soll; erst dann sichert sie.',
      ),
    ).toBeInTheDocument();
    // Nothing was taken over: the sentence of the path with settings does not stand.
    expect(screen.queryByText(t.connect.after)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: t.connect.afterClose }));
    await waitFor(() => expect(closeConnectHint).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    view.unmount();
    renderOverview();
    await screen.findByText('Dokumente');
    expect(screen.queryByText(t.connect.afterWithout)).not.toBeInTheDocument();
  });

  it('shows no box without connectHint', async () => {
    renderOverview();
    await screen.findByText('Dokumente');
    expect(screen.queryByText(t.connect.after)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t.connect.afterClose })).not.toBeInTheDocument();
  });

  it('keeps the box and says why when closing fails', async () => {
    sessionState = { ...sessionState, connectHint: true };
    vi.mocked(closeConnectHint).mockRejectedValue(new ApiFailure(500, 'internal_error'));
    renderOverview();
    await userEvent.click(await screen.findByRole('button', { name: t.connect.afterClose }));
    expect(await screen.findByRole('alert')).toHaveTextContent(errorText('internal_error'));
    expect(screen.getByText(t.connect.after)).toBeInTheDocument();
  });
});

describe('Overview, Mehrere auswählen in the folders', () => {
  it('stands above the folders only; Alle auswählen picks the entries of every group, a second click none', async () => {
    renderOverview();
    await screen.findByText('Dokumente');
    // The examples of Docker and VMs have no entry to pick.
    expect(screen.getAllByRole('button', { name: 'Mehrere auswählen' })).toHaveLength(1);
    const entriesBefore = within(folderArea()).getAllByRole('listitem').length;
    await userEvent.click(screen.getByRole('button', { name: 'Mehrere auswählen' }));
    expect(screen.getAllByRole('checkbox', { name: /^(?!Alle).* auswählen$/ })).toHaveLength(3);
    // Still one list item per entry, and each tick stands inside the item of its entry.
    expect(entriesBefore).toBe(3);
    expect(within(folderArea()).getAllByRole('listitem')).toHaveLength(3);
    for (const name of ['Dokumente', 'Fotos', 'Medien']) {
      expect(within(rowOf(name)).getByRole('checkbox', { name: `${name} auswählen` })).toBeInTheDocument();
    }
    // The tick of an entry stands in front of it in the list, and the name still opens it.
    expect(screen.getByRole('checkbox', { name: 'Dokumente auswählen' })).not.toBeChecked();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    expect(screen.getByText('3 ausgewählt')).toBeInTheDocument();
    for (const name of ['Dokumente', 'Fotos', 'Medien']) expect(screen.getByRole('checkbox', { name: `${name} auswählen` })).toBeChecked();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    expect(screen.getByText('0 ausgewählt')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Dokumente' }));
    expect(screen.getByRole('button', { name: 'Dokumente' })).toHaveAttribute('aria-expanded', 'true');
    // While several are picked the tick stands where the switch stood: no entry shows a switch.
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Fertig' }));
    expect(screen.getByRole('switch', { name: 'Dokumente sichern' })).toBeInTheDocument();
  });

  it('Ausschalten of the picked folders sends them at once with their ids, and the status says so', async () => {
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 2, unchanged: 0, skipped: [], working: false });
    const overview = structuredClone(demoFixture);
    const folders = overview.areas.find((area) => area.kind === 'folders')!;
    vi.mocked(getOverview).mockResolvedValue(overview);
    renderOverview();
    await screen.findByText('Dokumente');
    await userEvent.click(screen.getByRole('button', { name: 'Mehrere auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Dokumente auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Fotos auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ausschalten' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('2 Einträge geändert.'));
    expect(bulkEntries).toHaveBeenCalledWith({
      changes: [
        { entry: { kind: 'folders', id: itemOf(folders, 'Dokumente').id }, enabled: false },
        { entry: { kind: 'folders', id: itemOf(folders, 'Fotos').id }, enabled: false },
      ],
    });
    // The overview is asked for again, and the selection stays for the next step.
    await waitFor(() => expect(vi.mocked(getOverview).mock.calls.length).toBeGreaterThan(1));
    expect(screen.getByText('2 ausgewählt')).toBeInTheDocument();
  });

  describe('Entfernen …', () => {
    const removeButton = () => screen.getByRole('button', { name: 'Entfernen …' });
    const KEEP_TEXT =
      'Die vorhandenen Backups bleiben im Ziel liegen. Du findest sie danach auf der Seite \u201eWiederherstellen\u201c im Reiter \u201eOrdner\u201c unter \u201eEntfernte Einträge \u2026\u201c und kannst dort Dateien zurückholen oder einzelne Stände löschen.';

    async function pickFolders(...names: string[]): Promise<void> {
      renderOverview();
      await screen.findByText('Dokumente');
      await userEvent.click(screen.getByRole('button', { name: 'Mehrere auswählen' }));
      for (const name of names) await userEvent.click(screen.getByRole('checkbox', { name: `${name} auswählen` }));
    }

    it('stands after „Ziele …“, locked while nothing is picked', async () => {
      await pickFolders();
      const buttons = within(folderArea().querySelector<HTMLElement>('.bulk-actions')!).getAllByRole('button').map((b) => b.textContent);
      expect(buttons).toEqual(['Einschalten', 'Ausschalten', 'Ziele \u2026', 'Entfernen \u2026', 'Fertig']);
      expect(removeButton()).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(removeButton());
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('checkbox', { name: 'Fotos auswählen' }));
      expect(removeButton()).not.toHaveAttribute('aria-disabled');
    });

    it('asks first, names the folders, keeps their backups, removes one after the other and empties the selection', async () => {
      vi.mocked(removeItem).mockResolvedValue();
      await pickFolders('Dokumente', 'Fotos');
      await userEvent.click(removeButton());
      const asking = screen.getByRole('dialog', { name: '2 Ordner entfernen?' });
      expect([...within(asking).getAllByRole('listitem')].map((item) => item.textContent)).toEqual(['Dokumente', 'Fotos']);
      expect(within(asking).getByText('Die Ordner werden nicht mehr gesichert.')).toBeInTheDocument();
      expect(within(asking).getByText(KEEP_TEXT)).toBeInTheDocument();
      expect(
        within(asking).getByText('Backups löschen geht nur für einen Ordner auf einmal: in seinem Eintrag unter \u201eEntfernen\u201c.'),
      ).toBeInTheDocument();
      expect(within(asking).getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument();
      await userEvent.click(within(asking).getByRole('button', { name: '2 Ordner entfernen' }));
      expect(vi.mocked(removeItem).mock.calls).toEqual([['i1'], ['i2']]);
      expect(removeItemWithBackups).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(screen.getByText('0 ausgewählt')).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent('2 Ordner entfernt.');
      expect(screen.queryByText('Dokumente', { selector: '.it-name' })).not.toBeInTheDocument();
      expect(screen.queryByText('Fotos', { selector: '.it-name' })).not.toBeInTheDocument();
      expect(screen.getByText('Medien', { selector: '.it-name' })).toBeInTheDocument();
      await waitFor(() => expect(vi.mocked(getOverview).mock.calls.length).toBeGreaterThan(1));
    });

    it('says a single folder by its name', async () => {
      vi.mocked(removeItem).mockResolvedValue();
      await pickFolders('Medien');
      await userEvent.click(removeButton());
      const asking = screen.getByRole('dialog', { name: `${quoted('Medien')} entfernen?` });
      expect(within(asking).getByText('Der Ordner wird nicht mehr gesichert.')).toBeInTheDocument();
      await userEvent.click(within(asking).getByRole('button', { name: 'Ordner entfernen' }));
      expect(removeItem).toHaveBeenCalledWith('i3');
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 Ordner entfernt.'));
    });

    it('„Abbrechen“ removes nothing and keeps the selection', async () => {
      await pickFolders('Dokumente');
      await userEvent.click(removeButton());
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Abbrechen' }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(removeItem).not.toHaveBeenCalled();
      expect(screen.getByText('1 ausgewählt')).toBeInTheDocument();
    });

    it('stops at the folder that fails, says how many are removed and names it; the removed leave the selection', async () => {
      vi.mocked(removeItem).mockResolvedValueOnce().mockRejectedValueOnce(new ApiFailure(0, 'network'));
      await pickFolders('Dokumente', 'Fotos', 'Medien');
      await userEvent.click(removeButton());
      await userEvent.click(within(dialog()).getByRole('button', { name: '3 Ordner entfernen' }));
      expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
        `1 von 3 Ordnern sind entfernt. ${quoted('Fotos')}: Der Server antwortet nicht. Läuft der Container?`,
      );
      expect(removeItem).toHaveBeenCalledTimes(2);
      // Still asked: the rest, which are still picked.
      expect(screen.getByRole('dialog', { name: '2 Ordner entfernen?' })).toBeInTheDocument();
      expect(within(dialog()).getByRole('button', { name: '2 Ordner entfernen' })).toBeEnabled();
      expect(screen.getByText('2 ausgewählt')).toBeInTheDocument();
      expect(screen.queryByText('Dokumente', { selector: '.it-name' })).not.toBeInTheDocument();
    });
  });
});

describe('Overview, the main folder of subfolder entries', () => {
  const ago9 = new Date(fixtureNow.getTime() - 9 * 3_600_000).toISOString();
  /** A pair in the one target, backed up 9 hours ago. */
  const ok = (partial: Partial<OverviewPair> = {}): OverviewPair =>
    okPair('Lokale Platte', { targetId: 't1', lastSuccessAt: ago9, ...partial });
  /** An entry inside a share: named by its last folder, its parent the share. */
  function inside(id: string, share: string, rest: string, change: Partial<OverviewItem> = {}): OverviewItem {
    return folderItem({
      id, name: rest.split('/').at(-1)!, path: `/mnt/user/${share}/${rest}`, parent: { name: share, path: `/mnt/user/${share}`, rest },
      sizeBytes: 10 * GB, lastBackupAt: ago9, targetIds: ['t1'], pairs: [ok()], ...change,
    });
  }

  /** Dokumente is a share; Fotos holds two entries (one failed), Archiv one that is off. */
  function withSubfolders(change: (items: OverviewItem[]) => void = () => undefined): OverviewData {
    return withFolders((folders) => {
      folders.items = [
        folderItem({ id: 'i1', name: 'Dokumente', sizeBytes: 48 * GB, lastBackupAt: ago9, targetIds: ['t1'], pairs: [ok()] }),
        inside('f23', 'Fotos', '2023'),
        inside('f24', 'Fotos', 'Reisen/2024', { sizeBytes: 5 * GB, pairs: [ok({ state: 'failed' })] }),
        inside('a1', 'Archiv', 'Steuer', { enabled: false, sizeBytes: null, lastBackupAt: null, pairs: [] }),
      ];
      change(folders.items);
    });
  }

  it('shows the entries inside a share under one row of the share, in the group of their worst state', async () => {
    vi.mocked(getOverview).mockResolvedValue(withSubfolders());
    renderOverview();
    await screen.findByText('Dokumente');
    expect(namesIn('Bitte ansehen')).toEqual(['Fotos']);
    expect(namesIn('In Ordnung')).toEqual(['Dokumente']);
    expect(namesIn('Ausgeschaltet')).toEqual(['Archiv']);
    // The group counts the entries in it.
    expect(countOf('Bitte ansehen')).toBe('2');
    expect(countOf('Ausgeschaltet')).toBe('1');
    expect(within(headOf('Fotos')).getByText('nur 2 Unterordner')).toBeInTheDocument();
    expect(within(headOf('Archiv')).getByText('nur 1 Unterordner')).toBeInTheDocument();
    // The worst state of its entries, and their size together.
    expect(headOf('Fotos').querySelector('.it-say')!.textContent).toBe('Lokale Platte fehlgeschlagen');
    expect(headOf('Fotos').querySelector('.it-size')!.textContent).toContain(formatBytes(15 * GB));
    // A share that is an entry stays a row as before.
    expect(headOf('Dokumente').textContent).not.toContain('nur ');
    // Closed: the entries inside are not shown; the area still counts entries.
    expect(screen.queryByText('2023', { selector: '.it-name' })).not.toBeInTheDocument();
    expect(within(groupToggle('folders')).getByText(/von 4 gesichert/)).toBeInTheDocument();
  });

  it('opens the row of the share: its entries are rows of their own, named by the path below it, each with its switch and its opened part', async () => {
    vi.mocked(getOverview).mockResolvedValue(withSubfolders());
    renderOverview();
    await screen.findByText('Dokumente');
    const open = screen.getByRole('button', { name: 'Fotos' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(open);
    expect(open).toHaveAttribute('aria-expanded', 'true');
    const main = rowOf('Fotos');
    expect(rowOf('2023').parentElement!.closest('li.it')).toBe(main);
    expect(rowOf('Reisen/2024').parentElement!.closest('li.it')).toBe(main);
    expect(within(main).getByRole('list', { name: `Unterordner von ${quoted('Fotos')}` })).toBeInTheDocument();
    expect(within(headOf('2023')).getByRole('switch', { name: '2023 sichern' })).toBeChecked();
    expect(headOf('Reisen/2024').querySelector('.it-say')!.textContent).toBe('Lokale Platte fehlgeschlagen');
    const details = await openItem('2023');
    expect(within(details).getByText(`Unterordner von ${quoted('2023')}`)).toBeInTheDocument();
  });

  it('the switch of the share is on while one entry in it is on, and switches all of them through the bulk call', async () => {
    vi.mocked(getOverview).mockResolvedValue(withSubfolders());
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 2, unchanged: 0, skipped: [], working: false });
    renderOverview();
    await screen.findByText('Dokumente');
    const fotos = within(headOf('Fotos')).getByRole('switch', { name: 'Fotos sichern' });
    expect(fotos).toBeChecked();
    expect(within(headOf('Archiv')).getByRole('switch', { name: 'Archiv sichern' })).not.toBeChecked();
    await userEvent.click(fotos);
    expect(bulkEntries).toHaveBeenCalledWith({
      changes: [
        { entry: { kind: 'folders', id: 'f24' }, enabled: false },
        { entry: { kind: 'folders', id: 'f23' }, enabled: false },
      ],
    });
    await waitFor(() => expect(vi.mocked(getOverview).mock.calls.length).toBeGreaterThan(1));
  });

  it('asks the one question of the server before it switches them on, and changes nothing on „Abbrechen“', async () => {
    vi.mocked(getOverview).mockResolvedValue(withSubfolders());
    const failure = new ApiFailure(409, 'bulk_confirm');
    failure.plan = {
      fingerprint: 'a'.repeat(64), holds: [], shutdowns: [], firstUploads: [], folderUploads: [], dropped: [], firstCopies: [], skipped: [],
      changed: 1, unchanged: 0,
    };
    vi.mocked(bulkEntries).mockRejectedValueOnce(failure);
    renderOverview();
    await screen.findByText('Dokumente');
    await userEvent.click(within(headOf('Archiv')).getByRole('switch', { name: 'Archiv sichern' }));
    expect(bulkEntries).toHaveBeenCalledWith({ changes: [{ entry: { kind: 'folders', id: 'a1' }, enabled: true }] });
    const asking = await screen.findByRole('dialog', { name: '1 Ordner einschalten' });
    await userEvent.click(within(asking).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(bulkEntries).toHaveBeenCalledTimes(1);
    expect(within(headOf('Archiv')).getByRole('switch', { name: 'Archiv sichern' })).not.toBeChecked();
  });

  it('says beside the switch of the share why it could not be switched', async () => {
    vi.mocked(getOverview).mockResolvedValue(withSubfolders());
    vi.mocked(bulkEntries).mockRejectedValue(new ApiFailure(0, 'network'));
    renderOverview();
    await screen.findByText('Dokumente');
    await userEvent.click(within(headOf('Fotos')).getByRole('switch', { name: 'Fotos sichern' }));
    expect(await within(rowOf('Fotos')).findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    expect(within(headOf('Fotos')).getByRole('switch', { name: 'Fotos sichern' })).toBeChecked();
  });

  it('in „Mehrere auswählen“ the row of the share ticks all its entries, mixed while only some are picked', async () => {
    vi.mocked(getOverview).mockResolvedValue(withSubfolders());
    renderOverview();
    await screen.findByText('Dokumente');
    await userEvent.click(screen.getByRole('button', { name: 'Mehrere auswählen' }));
    const fotos = within(headOf('Fotos')).getByRole('checkbox', { name: 'Fotos auswählen' });
    expect(fotos).not.toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Fotos' }));
    await userEvent.click(within(headOf('2023')).getByRole('checkbox', { name: '2023 auswählen' }));
    expect(fotos).toBePartiallyChecked();
    expect(screen.getByText('1 ausgewählt')).toBeInTheDocument();
    await userEvent.click(fotos);
    expect(fotos).toBeChecked();
    expect(within(headOf('Reisen/2024')).getByRole('checkbox', { name: 'Reisen/2024 auswählen' })).toBeChecked();
    expect(screen.getByText('2 ausgewählt')).toBeInTheDocument();
    await userEvent.click(fotos);
    expect(fotos).not.toBeChecked();
    expect(screen.getByText('0 ausgewählt')).toBeInTheDocument();
    // „Alle auswählen“ picks every entry.
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    expect(screen.getByText('4 ausgewählt')).toBeInTheDocument();
    expect(within(headOf('Archiv')).getByRole('checkbox', { name: 'Archiv auswählen' })).toBeChecked();
  });
});

describe('Overview, stage 11: the map, the two panels and the groups', () => {
  /** A first upload of Fotos into the demo's target, as the stream tells it. */
  const firstUpload: LiveRun = {
    id: 'r', itemName: 'Fotos', itemIndex: 1, itemCount: 1, percent: null, waiting: 0, targetName: 'Lokale Platte', targetId: 't1',
    area: 'folders', firstUpload: true, doneBytes: 120 * GB, totalBytes: 312 * GB, remainingSeconds: 75_600,
  };

  /** The demo with the facts of Docker and of the VMs, each with its first hint. */
  function withHints(): OverviewData {
    const overview = structuredClone(demoFixture);
    overview.areas = overview.areas.map((area) => {
      if (area.kind === 'docker') return dockerArea([containerItem('Nextcloud')], { intro: true });
      if (area.kind === 'vms') return vmArea({ items: [vmItem()], vms: { intro: true } });
      return area;
    });
    return overview;
  }

  /** `later` follows `earlier` in the document. */
  const follows = (earlier: Element, later: Element): boolean => (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  it('exactly one section holds the button Ordner hinzufügen (L10)', async () => {
    renderOverview();
    await screen.findByText('Dokumente');
    expect([...document.querySelectorAll('section')].filter((s) => within(s).queryByRole('button', { name: 'Ordner hinzufügen' }))).toHaveLength(1);
    // The group itself, with no section around it: the groups stand right in main.
    const folders = folderArea();
    expect(folders).toHaveClass('ov-section');
    expect(folders.parentElement!.closest('section')).toBeNull();
    expect(folders.parentElement!.tagName).toBe('MAIN');
    expect(folders.querySelector('div.ov-folders')).not.toBeNull();
  });

  it('every row of T4.10 is found at its new place', async () => {
    sessionState = { ...sessionState, connectHint: true };
    vi.mocked(startRun).mockRejectedValue(new ApiFailure(0, 'network'));
    vi.mocked(getOverview).mockResolvedValue(withHints());
    const view = renderOverview();
    await screen.findByText('Dokumente');
    await screen.findByText('Nextcloud');
    const head = document.querySelector<HTMLElement>('.ov-status')!;
    const map = document.querySelector<HTMLElement>('section.ov-map')!;
    // Hidden h1 „Übersicht": the same.
    expect(screen.getByRole('heading', { level: 1, name: 'Übersicht' })).toHaveClass('ov-visually-hidden');
    // ConnectHint: the same, above the head.
    expect(follows(screen.getByText(t.connect.after), head)).toBe(true);
    // StatusBox: h2.ov-state, reason, „more", button: the head, the same.
    expect(within(head).getByRole('heading', { level: 2, name: 'Alles gesichert' })).toHaveClass('ov-state');
    // Facts „Letztes Backup", „Nächstes Backup": the head, on the right.
    const side = head.querySelector<HTMLElement>('.ov-status-side')!;
    expect(within(side).getByText('Letztes Backup')).toBeInTheDocument();
    expect(within(side).getByText('Nächstes Backup')).toBeInTheDocument();
    // Fact „Gesichert … auf N Zielen": the head of the panel „Gesicherte Menge".
    const amount = document.querySelector<HTMLElement>('.ov-amount')!;
    expect(within(amount).getByText('Gesichert').closest('dl')).toHaveTextContent('360 GB auf 1 Ziel');
    expect(within(head).queryByText('Gesichert')).not.toBeInTheDocument();
    // The failure box of a run: the head.
    await userEvent.click(within(side).getByRole('button', { name: 'Jetzt sichern' }));
    expect(head).toContainElement(await screen.findByRole('alert'));
    // DockerHints, VmHints: the same, under the head and above the map.
    for (const hint of [t.docker.hints.intro, t.vms.intro]) {
      const box = screen.getByText(hint);
      expect(follows(head, box)).toBe(true);
      expect(follows(box, map)).toBe(true);
    }
    // FoldersArea: the Section „Ordner" with a visible h2, open.
    expect(within(folderArea()).getByRole('heading', { level: 2, name: /^Ordner/ })).toBeVisible();
    expect(groupToggle('folders')).toHaveAttribute('aria-expanded', 'true');
    // DockerArea, VmArea in Section: the same, with the new head (the tile of the kind).
    for (const kind of ['docker', 'vms'] as const) expect(groupToggle(kind).querySelector('.ov-section-icon')).not.toBeNull();
    // „x von y gesichert" and the sign of attention: the head of the group and the left node of the map.
    expect(groupToggle('folders')).toHaveTextContent('2 von 3 gesichert');
    expect(map.querySelector('.ov-flow .ov-node-kind[href="#bereich-folders"]')).toHaveTextContent('2 von 3 gesichert');
    // UploadStrip, PairLine in the entries: the same.
    expect(within(await openItem('Dokumente')).getByText('Lokale Platte')).toHaveClass('ov-pair-target');
    // New: the map „Was wohin geht", the panels „Die letzten 4 Wochen" and „Gesicherte Menge".
    expect(within(map).getByRole('heading', { level: 2, name: 'Was wohin geht' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Die letzten 4 Wochen' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Gesicherte Menge' })).toBeInTheDocument();
    view.unmount();
    client.clear();

    // RunDetails, Progress, the notes of a first upload, yieldNote: the strip of the run.
    streamRun = firstUpload;
    vi.mocked(getOverview).mockResolvedValue({ ...demoFixture, status: { ...demoFixture.status, yieldNote: { at: '2026-12-01T03:00:00', targetName: 'Lokale Platte' } } });
    renderOverview();
    await screen.findByText('Dokumente');
    const strip = document.querySelector<HTMLElement>('.ov-map .ov-strip')!;
    expect(within(strip).getByText('Fotos zu Lokale Platte, erstes Hochladen')).toBeInTheDocument();
    expect(within(strip).getByText(/^Um 03:00 macht es Platz/)).toBeInTheDocument();
    expect(strip.querySelector('.pr')).not.toBeNull();
    // The last backup during a first upload: the strip too (M6 of review B1).
    expect(within(strip).getByText(/^Letztes Backup /)).toHaveClass('ov-run-last');
    // „Gesichert" stays in „Gesicherte Menge" while a backup runs (before stage 11 the head hid it during a run).
    expect(within(document.querySelector<HTMLElement>('.ov-amount')!).getByText('Gesichert').closest('dl')).toHaveTextContent('360 GB auf 1 Ziel');
    unmountAll();

    // M6 of review B1. StatusBox: the first reason under the headline and „more" behind it, in the head; the sign of
    // attention in the head of the group and on the left node of the map; UploadStrip in an entry.
    streamRun = null;
    vi.mocked(getOverview).mockResolvedValue(withFolders((folders, overview) => {
      const failed = reasonOf({ code: 'failed', level: 'error', item: 'Dokumente', target: 'Lokale Platte', copy: false });
      const stale = reasonOf({ code: 'overdue', item: 'Fotos', target: 'Lokale Platte', days: 8 });
      Object.assign(overview.status, { health: 'error', reasons: [failed, stale] });
      const dokumente = itemOf(folders, 'Dokumente');
      dokumente.pairs = [{ ...dokumente.pairs[0]!, state: 'failed' }];
      const fotos = itemOf(folders, 'Fotos');
      fotos.pairs = [{ ...fotos.pairs[0]!, state: 'first_upload_paused', lastSuccessAt: null, upload: { doneBytes: 120 * GB, totalBytes: 312 * GB, remainingSeconds: null, uploadLimitMbit: null } }];
    }));
    renderOverview();
    await screen.findByText('Dokumente');
    const troubled = document.querySelector<HTMLElement>('.ov-status')!;
    expect(within(troubled).getByText('Dokumente wurde nicht zu Lokale Platte gesichert. Im Protokoll steht, was passiert ist.')).toHaveClass('ov-reason');
    expect(within(troubled).getByRole('button', { name: t.overview.reasons.more(1) })).toHaveAttribute('aria-expanded', 'false');
    expect(groupToggle('folders').querySelector('.sec-attention .si')).toHaveAttribute('data-kind', 'error');
    expect(document.querySelector('.ov-flow .ov-node-kind[href="#bereich-folders"] .ov-node-sign')).toHaveAttribute('data-kind', 'error');
    expect(rowOf('Fotos').querySelector('.it-extra .it-extra-text')).toHaveTextContent(/^erstes Hochladen angehalten/);
    unmountAll();

    // ExampleArea (the demo): the same, at the end.
    streamRun = null;
    vi.mocked(getOverview).mockResolvedValue(demoFixture);
    renderOverview();
    await screen.findByText('Dokumente');
    const groups = [...document.querySelectorAll('section.ov-section')];
    expect(groups.at(-1)).toHaveAttribute('id', 'bereich-vms');
    expect(within(groups.at(-1) as HTMLElement).getByText('Home Assistant')).toBeInTheDocument();
    unmountAll();

    // Loading ov-loading and the failure ov-failure with „Erneut versuchen": the same, in place of the map, the panels
    // and the groups.
    vi.mocked(getOverview).mockReturnValue(new Promise(() => {}));
    renderOverview();
    expect(screen.getByText('Lädt …')).toHaveClass('ov-loading');
    expect(document.querySelector('.ov-map, .ov-panels, .ov-section')).toBeNull();
    unmountAll();
    vi.mocked(getOverview).mockRejectedValue(new ApiFailure(0, 'network'));
    renderOverview();
    const failure = await screen.findByRole('alert');
    expect(failure).toHaveClass('ov-failure');
    expect(within(failure).getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
    expect(document.querySelector('.ov-map, .ov-panels, .ov-section')).toBeNull();
  });

  it('the order in the DOM is h1, ConnectHint, head, DockerHints, VmHints, map, the two panels, the three groups', async () => {
    sessionState = { ...sessionState, connectHint: true };
    vi.mocked(getOverview).mockResolvedValue(withHints());
    renderOverview();
    await screen.findByText('Nextcloud');
    const order = [
      screen.getByRole('heading', { level: 1, name: 'Übersicht' }),
      screen.getByText(t.connect.after),
      document.querySelector('.ov-status')!,
      screen.getByText(t.docker.hints.intro),
      screen.getByText(t.vms.intro),
      document.querySelector('section.ov-map')!,
      screen.getByRole('heading', { level: 2, name: 'Die letzten 4 Wochen' }),
      screen.getByRole('heading', { level: 2, name: 'Gesicherte Menge' }),
      document.getElementById('bereich-folders')!,
      document.getElementById('bereich-docker')!,
      document.getElementById('bereich-vms')!,
    ];
    for (let index = 1; index < order.length; index++) expect(follows(order[index - 1]!, order[index]!), String(index)).toBe(true);
    // The two panels side by side in one row.
    expect(document.querySelector('.ov-panels')!.children).toHaveLength(2);
  });

  it('the run strip stands first in the map only while a run works, with RunDetails and Progress (striped during a first upload); it is not aria-live', async () => {
    const view = renderOverview();
    await screen.findByText('Dokumente');
    const map = document.querySelector<HTMLElement>('section.ov-map')!;
    expect(map.querySelector('.ov-strip')).toBeNull();
    view.unmount();
    client.clear();

    streamRun = firstUpload;
    renderOverview();
    await screen.findByText('Dokumente');
    const running = document.querySelector<HTMLElement>('section.ov-map')!;
    // Right under the heading of the map, before the map itself.
    expect([...running.children].map((child) => child.className)).toEqual(['ov-map-title', 'ov-strip tile', 'ov-flow', 'ov-flow-list']);
    const strip = running.querySelector<HTMLElement>('.ov-strip')!;
    expect(within(strip).getByText('Fotos zu Lokale Platte, erstes Hochladen')).toBeInTheDocument();
    expect(strip.querySelector('.pr')).toHaveClass('pr-striped');
    expect(strip.querySelector('[aria-live]')).toBeNull();
    expect(strip.closest('[aria-live]')).toBeNull();
    // The head announces the run; the line into the target flows.
    expect(screen.getByRole('heading', { level: 2, name: 'Backup läuft' })).toHaveAttribute('aria-live', 'polite');
    expect(running.querySelector('.ov-link-running')).not.toBeNull();
    unmountAll();

    // An ordinary backup: its share as a bar, not striped.
    streamRun = { id: 'r', itemName: 'Dokumente', itemIndex: 1, itemCount: 2, percent: 0.4, waiting: 0, targetName: 'Lokale Platte', targetId: 't1', area: 'folders' };
    renderOverview();
    await screen.findByText('Dokumente');
    const bar = document.querySelector('.ov-map .ov-strip .pr')!;
    expect(bar).not.toHaveClass('pr-striped');
  });

  it('28 days of null and no history: noRuns, the empty sentence, no curve, no error', async () => {
    vi.mocked(getOverview).mockResolvedValue({ ...demoFixture, days: daysUntil('2026-12-01'), history: [] });
    renderOverview();
    await screen.findByText('Dokumente');
    expect(screen.getByText('In den letzten 4 Wochen lief noch kein Backup.')).toBeInTheDocument();
    expect(screen.getByText(/^Hier entsteht die Kurve der gesicherten Menge\./)).toBeInTheDocument();
    expect(document.querySelector('.ov-amount svg')).toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // 2026-12-01 is a Tuesday: 23 days, none with a run.
    expect(screen.getByRole('table')).toHaveAccessibleName('23 Tage: 23 ohne Backup.');
  });

  it('rendering the overview asks for no /api/targets (getTargets is not called)', async () => {
    const fetched = vi.fn(() => Promise.reject(new Error('no request expected')));
    vi.stubGlobal('fetch', fetched);
    try {
      renderOverview();
      await screen.findByText('Dokumente');
      expect(document.querySelectorAll('.ov-flow .ov-node-target')).toHaveLength(1);
      expect(getTargets).not.toHaveBeenCalled();
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
