import type { BrowseResponse, BulkPlan, Overview, OverviewItem, Schedule, StateResponse, TargetView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiFailure,
  addFolder,
  addTarget,
  browse,
  bulkEntries,
  finishSetupAssistant,
  getDefaultSchedule,
  getOverview,
  getState,
  getTargets,
  patchTarget,
} from '../api.ts';
import { Gate, SessionProvider } from '../session.tsx';
import { containerItem, dockerArea } from '../test/docker-fixture.ts';
import { emptyFixture, folderItem, targetExtras, vmArea, vmItem } from '../test/overview-fixture.ts';
import { SetupBackup } from './SetupBackup.tsx';

// The assistant of the first start (20.12.2026): after backup password and emergency key the steps 3 „Ziele anlegen",
// 4 „Was wird wohin gesichert?" and 5 „Zeitplan je Ziel". The page stands below Gate, as in the app, with the stand-ins
// of the server's calls: what a call changes on the server, it changes here.

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getState: vi.fn(),
  getTargets: vi.fn(),
  getOverview: vi.fn(),
  getDefaultSchedule: vi.fn(),
  addTarget: vi.fn(),
  browse: vi.fn(),
  addFolder: vi.fn(),
  bulkEntries: vi.fn(),
  patchTarget: vi.fn(),
  finishSetupAssistant: vi.fn(),
}));

const DAILY: Schedule = { kind: 'daily', time: '03:00' };
const NO_ANSWER = 'Der Server antwortet nicht. Läuft der Container?';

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
    ...targetExtras('/mnt/ziel'),
    effectiveSchedule: DAILY,
    ...partial,
  };
}
const disk = () => target();
const box = () => target({ id: 't2', name: 'Storage Box', kind: 'storagebox', place: 'u1.example.org:/backup' });

/** What the server holds: the session, the targets, the overview. */
let server: StateResponse;
let targets: TargetView[];
let overview: Overview;

function mockState(partial: Partial<StateResponse>) {
  server = {
    demo: false,
    username: 'chef',
    version: '0.1.0',
    setupDone: true,
    setupCodeNeeded: false,
    loggedIn: true,
    backupPasswordSet: true,
    emergencyKeyConfirmed: true,
    firstTargetAdded: false,
    connectAllowed: false,
    connectHint: false,
    assistantOpen: true,
    ...partial,
  };
}

/** The overview with these entries; a new folder, container or VM ticks `defaults` beforehand. */
function overviewOf(parts: { folders?: OverviewItem[]; containers?: OverviewItem[]; vms?: OverviewItem[]; defaults?: string[] }): Overview {
  const defaultTargetIds = parts.defaults ?? ['t1'];
  return {
    ...emptyFixture,
    areas: [
      { kind: 'folders', targets: [], sameTargets: true, defaultTargetIds, items: parts.folders ?? [] },
      dockerArea(parts.containers ?? [], {}, { defaultTargetIds }),
      vmArea({ items: parts.vms ?? [], defaultTargetIds }),
    ],
  };
}

/** A container the app found and does not back up yet: it would tick `targetIds`. */
const found = (name: string, targetIds: string[] = ['t1']) => containerItem(name, { targetIds }, { configured: false });

const dataRoot: BrowseResponse = { root: 'data', path: '/mnt', parent: null, entries: [{ name: 'ziel', path: '/mnt/ziel' }] };
const ziel: BrowseResponse = { root: 'data', path: '/mnt/ziel', parent: '/mnt', entries: [] };
const sharesRoot: BrowseResponse = {
  root: 'shares',
  path: '/mnt/user',
  parent: null,
  entries: [
    { name: 'Dokumente', path: '/mnt/user/Dokumente' },
    { name: 'Fotos', path: '/mnt/user/Fotos' },
  ],
};

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <SessionProvider>
      <Gate
        setup={<p>SETUP</p>}
        login={<p>LOGIN</p>}
        setupBackup={
          <QueryClientProvider client={client}>
            <SetupBackup />
          </QueryClientProvider>
        }
      >
        <p>APP</p>
      </Gate>
    </SessionProvider>,
  );
}

/** The assistant of an installation that has these targets, at step 3. */
function withTargets(list: TargetView[]) {
  targets = list;
  mockState({ firstTargetAdded: true });
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const press = (name: string | RegExp) => userEvent.click(button(name));
const heading = (name: string) => screen.findByRole('heading', { level: 1, name });
const part = (name: string) => screen.getByRole('region', { name });
/** The ticks of the targets of a kind: „Ordner sichern in", „Container sichern in", „VMs sichern in". */
const saveIn = (group: string, name: string) => within(screen.getByRole('group', { name: group })).getByRole('checkbox', { name });

async function toEntries() {
  renderPage();
  await heading('Ziele anlegen');
  await userEvent.click(await screen.findByRole('button', { name: 'Weiter' }));
  await heading('Was wird wohin gesichert?');
  await screen.findByRole('region', { name: 'Ordner' });
}

async function toSchedule() {
  await toEntries();
  await press('Weiter');
  await heading('Zeitplan je Ziel');
  await screen.findByRole('button', { name: 'Fertig' });
}

beforeEach(() => {
  vi.resetAllMocks();
  mockState({});
  targets = [];
  overview = overviewOf({});
  vi.mocked(getState).mockImplementation(async () => server);
  vi.mocked(getTargets).mockImplementation(async () => targets);
  vi.mocked(getOverview).mockImplementation(async () => overview);
  vi.mocked(getDefaultSchedule).mockResolvedValue({ schedule: DAILY });
  vi.mocked(addTarget).mockImplementation(async () => {
    const added = targets.length === 0 ? disk() : target({ id: 't2', name: 'Zweite Platte', place: '/mnt/ziel2' });
    targets = [...targets, added];
    server = { ...server, firstTargetAdded: true };
    return added;
  });
  vi.mocked(browse).mockImplementation(async (root, path) => {
    if (root === 'shares') return path === undefined ? sharesRoot : { root: 'shares', path, parent: '/mnt/user', entries: [] };
    return path === undefined ? dataRoot : ziel;
  });
  vi.mocked(bulkEntries).mockResolvedValue({ changed: 1, unchanged: 0, skipped: [], working: false });
  vi.mocked(patchTarget).mockResolvedValue({ cleanUpRunning: false });
  vi.mocked(finishSetupAssistant).mockImplementation(async () => {
    server = { ...server, assistantOpen: false };
  });
});

/** Takes „ziel" in the folder dialog of a form of a local target. */
async function chooseZiel(inside: HTMLElement = document.body) {
  await userEvent.click(await within(inside).findByRole('button', { name: 'Ordner wählen' }));
  const picker = screen.getByRole('dialog', { name: 'Ordner wählen' });
  await userEvent.click(await within(picker).findByRole('button', { name: 'ziel' }));
  await userEvent.click(within(picker).getByRole('button', { name: 'Diesen Ordner nehmen' }));
}

describe('the assistant, step 3 „Ziele anlegen"', () => {
  it('offers every kind of target with its form, and lists the first target once it is made, without leaving the assistant', async () => {
    renderPage();
    expect(await heading('Ziele anlegen')).toHaveAccessibleDescription('Schritt 3 von 5');
    expect(screen.getByRole('radio', { name: /^Lokaler Ordner/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /^Hetzner Storage Box/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^OneDrive/ })).toBeInTheDocument();
    // Nothing to go on with yet.
    expect(screen.queryByRole('button', { name: 'Weiter' })).not.toBeInTheDocument();
    expect(getTargets).not.toHaveBeenCalled();

    await chooseZiel();
    await press('Ziel anlegen');
    expect(addTarget).toHaveBeenCalledWith('Lokale Platte', '/mnt/ziel');
    const made = await screen.findByRole('region', { name: 'Angelegte Ziele' });
    expect(within(made).getByText('Lokale Platte')).toBeInTheDocument();
    expect(within(made).getByText('Lokaler Ordner · /mnt/ziel')).toBeInTheDocument();
    // No window „Was soll nach Lokale Platte?", and the app does not come yet.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('APP')).not.toBeInTheDocument();
    expect(screen.getByText('Schritt 3 von 5')).toBeInTheDocument();
    expect(button('Weiteres Ziel hinzufügen')).toBeInTheDocument();
    expect(button('Weiter')).toBeEnabled();
    // The first step of the assistant: no way back to the key.
    expect(screen.queryByRole('button', { name: 'Zurück' })).not.toBeInTheDocument();
  });

  it('adds another target in the dialog „Ziel hinzufügen", which closes and leaves both in the list', async () => {
    withTargets([disk()]);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Weiteres Ziel hinzufügen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    expect(within(dialog).getByRole('radio', { name: /^Lokaler Ordner/ })).toBeChecked();
    await chooseZiel(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const made = screen.getByRole('region', { name: 'Angelegte Ziele' });
    expect(within(made).getByText('Lokale Platte')).toBeInTheDocument();
    expect(await within(made).findByText('Zweite Platte')).toBeInTheDocument();
    expect(within(made).getByText('Lokaler Ordner · /mnt/ziel2')).toBeInTheDocument();
    expect(screen.queryByText('APP')).not.toBeInTheDocument();
  });

  it('after a reload it starts again at step 3 with the targets the server holds', async () => {
    withTargets([disk(), box()]);
    renderPage();
    expect(await heading('Ziele anlegen')).toBeInTheDocument();
    const made = await screen.findByRole('region', { name: 'Angelegte Ziele' });
    expect(within(made).getByText('Hetzner Storage Box · u1.example.org:/backup')).toBeInTheDocument();
    // The form is not open beside the list.
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });

  it('says when the targets cannot be loaded, and loads them again; the way on stays open, as the server holds a target', async () => {
    withTargets([disk()]);
    vi.mocked(getTargets).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    expect(button('Weiter')).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Weiteres Ziel hinzufügen' })).not.toBeInTheDocument();
    await press('Erneut versuchen');
    expect(await screen.findByRole('region', { name: 'Angelegte Ziele' })).toBeInTheDocument();
  });

  it('an installation that was at „Erstes Ziel anlegen" before the assistant existed leaves after its first target, as before', async () => {
    mockState({ assistantOpen: false });
    renderPage();
    expect(await heading('Ziele anlegen')).toBeInTheDocument();
    await chooseZiel();
    await press('Ziel anlegen');
    expect(await screen.findByText('APP')).toBeInTheDocument();
  });
});

describe('the assistant, step 4 „Was wird wohin gesichert?"', () => {
  it('has the three parts, each with one tick per target, set as the server would tick them', async () => {
    withTargets([disk(), box()]);
    overview = overviewOf({ containers: [found('plex'), found('kometa')] });
    await toEntries();
    expect(await heading('Was wird wohin gesichert?')).toHaveAccessibleDescription('Schritt 4 von 5');
    expect(within(part('Ordner')).getByText('Noch kein Ordner gewählt.')).toBeInTheDocument();
    expect(saveIn('Ordner sichern in', 'Lokale Platte')).toBeChecked();
    expect(saveIn('Ordner sichern in', 'Storage Box')).not.toBeChecked();
    // Every container found, none ticked; what a backup does to it.
    const docker = part('Docker');
    expect(within(docker).getByRole('checkbox', { name: 'plex' })).not.toBeChecked();
    expect(within(docker).getByRole('checkbox', { name: 'kometa' })).not.toBeChecked();
    expect(within(docker).getByText('Ein Container wird für sein Backup angehalten und danach wieder gestartet.')).toBeInTheDocument();
    expect(saveIn('Container sichern in', 'Lokale Platte')).toBeChecked();
    // No VM: one sentence, nothing to tick.
    expect(within(part('VMs')).getByText('Auf diesem Server wurde keine VM gefunden.')).toBeInTheDocument();
    expect(within(part('VMs')).queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('says so when Docker or the VMs cannot be reached, and offers nothing there', async () => {
    withTargets([disk()]);
    overview = {
      ...emptyFixture,
      areas: [
        { kind: 'folders', targets: [], sameTargets: true, defaultTargetIds: ['t1'], items: [] },
        dockerArea([], { access: 'no_socket' }),
        vmArea({ vms: { access: 'unreachable' } }),
      ],
    };
    await toEntries();
    expect(within(part('Docker')).getByText('Docker ist gerade nicht erreichbar. Container wählst du später in der Übersicht.')).toBeInTheDocument();
    expect(within(part('Docker')).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(within(part('VMs')).getByText('Die VMs sind gerade nicht erreichbar. Du wählst sie später in der Übersicht.')).toBeInTheDocument();
    expect(within(part('VMs')).queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('adds folders with the picker of the overview, into the targets ticked for folders', async () => {
    withTargets([disk(), box()]);
    vi.mocked(addFolder).mockImplementation(async (path) => {
      const item = folderItem({ id: 'f1', name: 'Fotos', path, targetIds: ['t1', 't2'] });
      overview = overviewOf({ folders: [item], defaults: ['t1', 't2'] });
      return item;
    });
    await toEntries();
    await userEvent.click(saveIn('Ordner sichern in', 'Storage Box'));
    await press('Ordner hinzufügen');
    const dialog = screen.getByRole('dialog', { name: 'Ordner hinzufügen' });
    // The targets stand beside the list of the step: the dialog does not ask for them again.
    expect(within(dialog).queryByText('Sichern in')).not.toBeInTheDocument();
    // The tick adds the folder; there is nothing to confirm, „Fertig“ only closes.
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: 'Fotos auswählen' }));
    expect(addFolder).toHaveBeenCalledWith('/mnt/user/Fotos', [], ['t1', 't2']);
    expect(await within(dialog).findByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Hinzufügen' })).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Fertig' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await within(part('Ordner')).findByRole('checkbox', { name: /^Fotos/ })).toBeChecked();
    expect(screen.queryByText('Noch kein Ordner gewählt.')).not.toBeInTheDocument();
    // Everything is stored as it stands: „Weiter" sends nothing more.
    await press('Weiter');
    expect(await heading('Zeitplan je Ziel')).toBeInTheDocument();
    expect(bulkEntries).not.toHaveBeenCalled();
  });

  it('opens no folder picker while no target is ticked for folders, and says why', async () => {
    withTargets([disk()]);
    await toEntries();
    await userEvent.click(saveIn('Ordner sichern in', 'Lokale Platte'));
    await press('Ordner hinzufügen');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Ordner sichern in' })).getByText('Wähle mindestens ein Ziel.')).toBeInTheDocument();
    // Ticking one takes the sentence away.
    await userEvent.click(saveIn('Ordner sichern in', 'Lokale Platte'));
    expect(screen.queryByText('Wähle mindestens ein Ziel.')).not.toBeInTheDocument();
  });

  it('„Weiter" sends what was ticked in one order: the containers switched on, with the targets of their kind', async () => {
    withTargets([disk(), box()]);
    overview = overviewOf({ containers: [found('plex'), found('kometa'), found('dritter')], vms: [vmItem({ name: 'Windows 11', enabled: false, targetIds: ['t1'], vm: { configured: false } })] });
    await toEntries();
    await press('Alle Container anhaken');
    await userEvent.click(within(part('Docker')).getByRole('checkbox', { name: 'dritter' }));
    await userEvent.click(saveIn('Container sichern in', 'Storage Box'));
    await userEvent.click(saveIn('Container sichern in', 'Lokale Platte'));
    await userEvent.click(within(part('VMs')).getByRole('checkbox', { name: 'Windows 11' }));
    await press('Weiter');
    expect(await heading('Zeitplan je Ziel')).toBeInTheDocument();
    const uuid = overview.areas[2]!.items[0]!.vm!.uuid;
    expect(vi.mocked(bulkEntries).mock.calls).toEqual([
      [
        {
          changes: [
            { entry: { kind: 'docker', name: 'plex' }, enabled: true, addTargetIds: ['t2'], removeTargetIds: ['t1'] },
            { entry: { kind: 'docker', name: 'kometa' }, enabled: true, addTargetIds: ['t2'], removeTargetIds: ['t1'] },
            { entry: { kind: 'vms', uuid }, enabled: true },
          ],
        },
      ],
    ]);
  });

  it('„Alle" and „Keine" tick every container or VM of the part, or none', async () => {
    withTargets([disk()]);
    overview = overviewOf({ containers: [found('plex'), found('kometa')] });
    await toEntries();
    const boxes = () => within(part('Docker')).getAllByRole('checkbox', { name: /^(plex|kometa)$/ });
    await press('Alle Container anhaken');
    for (const one of boxes()) expect(one).toBeChecked();
    await press('Keinen Container anhaken');
    for (const one of boxes()) expect(one).not.toBeChecked();
  });

  it('a kind with something chosen needs a target: it says so there and sends nothing', async () => {
    withTargets([disk()]);
    overview = overviewOf({ containers: [found('plex')] });
    await toEntries();
    await userEvent.click(within(part('Docker')).getByRole('checkbox', { name: 'plex' }));
    await userEvent.click(saveIn('Container sichern in', 'Lokale Platte'));
    await press('Weiter');
    expect(within(screen.getByRole('group', { name: 'Container sichern in' })).getByText('Wähle mindestens ein Ziel.')).toBeInTheDocument();
    expect(bulkEntries).not.toHaveBeenCalled();
    expect(screen.getByText('Schritt 4 von 5')).toBeInTheDocument();
    // A kind with nothing chosen needs none.
    expect(within(screen.getByRole('group', { name: 'Ordner sichern in' })).queryByText('Wähle mindestens ein Ziel.')).not.toBeInTheDocument();
  });

  it('choosing nothing is allowed: one sentence, and „Weiter" goes on without an order', async () => {
    withTargets([disk()]);
    overview = overviewOf({ containers: [found('plex')] });
    await toEntries();
    expect(screen.getByText('Du hast noch nichts zum Sichern gewählt. Das geht auch später in der Übersicht.')).toBeInTheDocument();
    await press('Weiter');
    expect(await heading('Zeitplan je Ziel')).toBeInTheDocument();
    expect(bulkEntries).not.toHaveBeenCalled();
  });

  it('a question of the server stands in front; Abbrechen leaves everything, the yes sends the fingerprint and goes on', async () => {
    withTargets([disk()]);
    overview = overviewOf({ containers: [found('plex')] });
    const plan: BulkPlan = {
      fingerprint: '9'.repeat(64), holds: [{ targetName: 'Lokale Platte', names: ['plex'], with: [] }], shutdowns: [], firstUploads: [],
      folderUploads: [], dropped: [], firstCopies: [], skipped: [], changed: 1, unchanged: 0,
    };
    const question = new ApiFailure(409, 'bulk_confirm');
    question.plan = plan;
    vi.mocked(bulkEntries).mockRejectedValueOnce(question).mockRejectedValueOnce(question).mockResolvedValueOnce({ changed: 1, unchanged: 0, skipped: [], working: false });
    await toEntries();
    await userEvent.click(within(part('Docker')).getByRole('checkbox', { name: 'plex' }));
    await press('Weiter');
    const asked = await screen.findByRole('dialog', { name: 'Was wird wohin gesichert?' });
    expect(asked).toHaveTextContent('plex');
    await userEvent.click(within(asked).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(part('Docker')).getByRole('checkbox', { name: 'plex' })).toBeChecked();
    expect(screen.getByText('Schritt 4 von 5')).toBeInTheDocument();
    await press('Weiter');
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Übernehmen' }));
    expect(await heading('Zeitplan je Ziel')).toBeInTheDocument();
    expect(bulkEntries).toHaveBeenLastCalledWith({ changes: [{ entry: { kind: 'docker', name: 'plex' }, enabled: true }], confirm: '9'.repeat(64) });
  });

  it('says what the server left as it was, and then „Weiter" goes on without sending it again', async () => {
    withTargets([disk()]);
    overview = overviewOf({ containers: [found('plex')] });
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 0, unchanged: 0, skipped: [{ name: 'plex', reason: 'docker_unreachable' }], working: false });
    await toEntries();
    await userEvent.click(within(part('Docker')).getByRole('checkbox', { name: 'plex' }));
    await press('Weiter');
    const said = await screen.findByRole('status');
    expect(said).toHaveTextContent(/^Nicht geändert: plex \(/);
    expect(said).toHaveTextContent('Mit „Weiter“ geht es trotzdem zum nächsten Schritt.');
    expect(screen.getByText('Schritt 4 von 5')).toBeInTheDocument();
    await press('Weiter');
    expect(await heading('Zeitplan je Ziel')).toBeInTheDocument();
    expect(bulkEntries).toHaveBeenCalledTimes(1);
  });

  it('keeps the step and the ticks when the order fails, and says why', async () => {
    withTargets([disk()]);
    overview = overviewOf({ containers: [found('plex')] });
    vi.mocked(bulkEntries).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await toEntries();
    await userEvent.click(within(part('Docker')).getByRole('checkbox', { name: 'plex' }));
    await press('Weiter');
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    expect(within(part('Docker')).getByRole('checkbox', { name: 'plex' })).toBeChecked();
    expect(screen.getByText('Schritt 4 von 5')).toBeInTheDocument();
    await press('Weiter');
    expect(await heading('Zeitplan je Ziel')).toBeInTheDocument();
  });

  it('a folder that is stored stands ticked with its targets; unticking it switches it off, changing a target moves it', async () => {
    withTargets([disk(), box()]);
    overview = overviewOf({
      folders: [folderItem({ id: 'f1', name: 'Fotos', targetIds: ['t1'] }), folderItem({ id: 'f2', name: 'Dokumente', targetIds: ['t1'] })],
    });
    await toEntries();
    expect(within(part('Ordner')).getByRole('checkbox', { name: /^Fotos/ })).toBeChecked();
    await userEvent.click(within(part('Ordner')).getByRole('checkbox', { name: /^Dokumente/ }));
    await userEvent.click(saveIn('Ordner sichern in', 'Storage Box'));
    await press('Weiter');
    expect(await heading('Zeitplan je Ziel')).toBeInTheDocument();
    expect(bulkEntries).toHaveBeenCalledWith({
      changes: [
        { entry: { kind: 'folders', id: 'f1' }, addTargetIds: ['t2'] },
        { entry: { kind: 'folders', id: 'f2' }, enabled: false },
      ],
    });
  });

  it('when the overview cannot be loaded it says why and loads it again; „Weiter" leads on without choosing, „Zurück" back', async () => {
    withTargets([disk()]);
    vi.mocked(getOverview).mockRejectedValue(new ApiFailure(0, 'network'));
    renderPage();
    await heading('Ziele anlegen');
    await userEvent.click(await screen.findByRole('button', { name: 'Weiter' }));
    await heading('Was wird wohin gesichert?');
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    const loads = vi.mocked(getOverview).mock.calls.length;
    await press('Erneut versuchen');
    await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(loads + 1));
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    expect(button('Zurück')).toBeEnabled();
    // Nobody is kept out of the app by a list that does not load: what goes where can be chosen in the overview.
    await press('Weiter');
    expect(await heading('Zeitplan je Ziel')).toBeInTheDocument();
    expect(bulkEntries).not.toHaveBeenCalled();
  });

  it('„Zurück" leads to the targets and keeps what was ticked', async () => {
    withTargets([disk()]);
    overview = overviewOf({ containers: [found('plex')] });
    await toEntries();
    await userEvent.click(within(part('Docker')).getByRole('checkbox', { name: 'plex' }));
    await press('Zurück');
    expect(await heading('Ziele anlegen')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Weiter' }));
    await heading('Was wird wohin gesichert?');
    expect(await within(await screen.findByRole('region', { name: 'Docker' })).findByRole('checkbox', { name: 'plex' })).toBeChecked();
    expect(bulkEntries).not.toHaveBeenCalled();
  });
});

describe('the assistant, step 5 „Zeitplan je Ziel"', () => {
  const blockOf = (name: string) => screen.getByRole('region', { name });
  const radio = (name: string, kind: string) => within(blockOf(name)).getByRole('radio', { name: kind });

  it('has one block per target with the overall schedule in it, and says how long each keeps its states and where to change that', async () => {
    withTargets([disk(), box()]);
    await toSchedule();
    expect(await heading('Zeitplan je Ziel')).toHaveAccessibleDescription('Schritt 5 von 5');
    expect(
      screen.getByText(
        'Lege fest, wann in jedes Ziel gesichert wird. Vorgeschlagen ist der Gesamtzeitplan (täglich 03:00); ein Ziel, bei dem du nichts änderst, folgt ihm weiter.',
      ),
    ).toBeInTheDocument();
    for (const name of ['Lokale Platte', 'Storage Box']) {
      expect(radio(name, 'Täglich')).toBeChecked();
      expect(within(blockOf(name)).getByLabelText('Uhrzeit')).toHaveValue('03:00');
    }
    expect(screen.getByText(/^Jedes Ziel behält 7 tägliche, 4 wöchentliche und 12 monatliche Stände\./)).toHaveTextContent(
      'Das änderst du später unter „Einstellungen“ › „Ziele“ › dein Ziel › „Aufbewahrung“.',
    );
  });

  it('names the numbers of each target when they differ', async () => {
    withTargets([disk(), { ...box(), retention: { daily: 14, weekly: 8, monthly: 6 } }]);
    await toSchedule();
    const said = screen.getByText(/^Lokale Platte behält 7 tägliche, 4 wöchentliche und 12 monatliche Stände\./);
    expect(said).toHaveTextContent('Storage Box behält 14 tägliche, 8 wöchentliche und 6 monatliche Stände.');
    expect(screen.queryByText(/^Jedes Ziel behält/)).not.toBeInTheDocument();
  });

  it('„Fertig" with nothing changed gives no target a schedule of its own, closes the assistant and brings the app', async () => {
    withTargets([disk(), box()]);
    await toSchedule();
    await press('Fertig');
    expect(await screen.findByText('APP')).toBeInTheDocument();
    expect(patchTarget).not.toHaveBeenCalled();
    expect(finishSetupAssistant).toHaveBeenCalledTimes(1);
  });

  it('a target whose values were changed gets a schedule of its own; the other keeps following the overall one', async () => {
    withTargets([disk(), box()]);
    await toSchedule();
    await userEvent.click(radio('Storage Box', 'An bestimmten Wochentagen'));
    await userEvent.click(within(blockOf('Storage Box')).getByRole('checkbox', { name: 'Sonntag' }));
    await press('Fertig');
    expect(await screen.findByText('APP')).toBeInTheDocument();
    expect(vi.mocked(patchTarget).mock.calls).toEqual([['t2', { schedule: { kind: 'weekdays', weekdays: [7], time: '03:00' } }]]);
    expect(finishSetupAssistant).toHaveBeenCalledTimes(1);
  });

  it('a field that is wrong is said there, and nothing is sent', async () => {
    withTargets([disk()]);
    await toSchedule();
    await userEvent.click(radio('Lokale Platte', 'An bestimmten Wochentagen'));
    await press('Fertig');
    expect(within(blockOf('Lokale Platte')).getByText('Wähle mindestens einen Wochentag.')).toBeInTheDocument();
    expect(patchTarget).not.toHaveBeenCalled();
    expect(finishSetupAssistant).not.toHaveBeenCalled();
    expect(screen.getByText('Schritt 5 von 5')).toBeInTheDocument();
  });

  it('stays when a schedule cannot be saved, and a new try does not send again what went through', async () => {
    withTargets([disk(), box()]);
    vi.mocked(patchTarget).mockResolvedValueOnce({ cleanUpRunning: false }).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await toSchedule();
    await userEvent.click(radio('Lokale Platte', 'Nur von Hand'));
    await userEvent.click(radio('Storage Box', 'Nur von Hand'));
    await press('Fertig');
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    expect(finishSetupAssistant).not.toHaveBeenCalled();
    expect(screen.queryByText('APP')).not.toBeInTheDocument();
    await press('Fertig');
    expect(await screen.findByText('APP')).toBeInTheDocument();
    expect(vi.mocked(patchTarget).mock.calls).toEqual([
      ['t1', { schedule: { kind: 'manual' } }],
      ['t2', { schedule: { kind: 'manual' } }],
      ['t2', { schedule: { kind: 'manual' } }],
    ]);
  });

  it('when the state cannot be loaded after „Fertig", the step stays locked and offers only a new try', async () => {
    withTargets([disk()]);
    await toSchedule();
    vi.mocked(getState).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await press('Fertig');
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    expect(button('Fertig')).toBeDisabled();
    expect(button('Zurück')).toBeDisabled();
    await press('Erneut versuchen');
    expect(await screen.findByText('APP')).toBeInTheDocument();
    expect(finishSetupAssistant).toHaveBeenCalledTimes(1);
  });

  it('when the overall schedule cannot be loaded it says why; „Fertig" still closes the assistant and gives no target a schedule', async () => {
    withTargets([disk()]);
    vi.mocked(getDefaultSchedule).mockRejectedValue(new ApiFailure(0, 'network'));
    await toEntries();
    await press('Weiter');
    await heading('Zeitplan je Ziel');
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    expect(button('Erneut versuchen')).toBeInTheDocument();
    expect(button('Zurück')).toBeEnabled();
    await press('Fertig');
    expect(await screen.findByText('APP')).toBeInTheDocument();
    expect(patchTarget).not.toHaveBeenCalled();
    expect(finishSetupAssistant).toHaveBeenCalledTimes(1);
  });

  it('shows the login page when the session has ended', async () => {
    withTargets([disk()]);
    await toSchedule();
    vi.mocked(finishSetupAssistant).mockImplementation(async () => {
      server = { ...server, loggedIn: false, assistantOpen: false };
      throw new ApiFailure(401, 'not_logged_in');
    });
    await press('Fertig');
    expect(await screen.findByText('LOGIN')).toBeInTheDocument();
  });

  it('„Zurück" leads to step 4 and keeps the schedule that was set', async () => {
    withTargets([disk()]);
    await toSchedule();
    await userEvent.click(radio('Lokale Platte', 'Nur von Hand'));
    await press('Zurück');
    expect(await heading('Was wird wohin gesichert?')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Weiter' }));
    await heading('Zeitplan je Ziel');
    await screen.findByRole('button', { name: 'Fertig' });
    expect(radio('Lokale Platte', 'Nur von Hand')).toBeChecked();
  });
});
