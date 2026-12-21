import type { RestoreFolder, StateView, TargetView } from '@api';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, getOverview, getTargets } from '../api.ts';
import {
  checkDelete, deleteStates, getEntries, getFormerFolders, getRestoreFolders, getStateRoots, getStates, getVmWholeCheck, getWholeCheck, previewRestore,
  startVmWhole, startWhole,
} from '../restore/api.ts';
import { t } from '../strings.ts';
import { Restore } from './Restore.tsx';

vi.mock('../restore/api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../restore/api.ts')>()),
  getRestoreFolders: vi.fn(),
  getFormerFolders: vi.fn(),
  getStates: vi.fn(),
  getEntries: vi.fn(),
  getStateRoots: vi.fn(),
  previewRestore: vi.fn(),
  checkDelete: vi.fn(),
  deleteStates: vi.fn(),
  getWholeCheck: vi.fn(),
  startWhole: vi.fn(),
  getVmWholeCheck: vi.fn(),
  startVmWhole: vi.fn(),
}));
vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getOverview: vi.fn(),
  getTargets: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ state: { username: 'besitzer' }, refresh: vi.fn() }) }));

const S = 'c'.repeat(64);
const S2 = 'd'.repeat(64);
const PASSWORD = 'Pw-geheim-4711';
const folders: RestoreFolder[] = [
  { itemId: 'i1', name: 'Dokumente', path: '/mnt/user/Dokumente', enabled: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }] },
];
const state = (id: string, time: string, newest: boolean): StateView => ({
  id, time, sizeBytes: 1000, addedBytes: 10, files: 1, newest, leavesSoon: false,
});
const NEWER = state(S, '2026-11-28T03:12:00', true);
const OLDER = state(S2, '2026-11-21T03:12:00', false);

let client: QueryClient;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getRestoreFolders).mockResolvedValue(folders);
  vi.mocked(getStates).mockResolvedValue({ states: [NEWER] });
  vi.mocked(getEntries).mockResolvedValue({ path: '/', entries: [{ name: 'Mietvertrag.pdf', type: 'file', size: 1, mtime: null }, { name: 'b.pdf', type: 'file', size: 1, mtime: null }], total: 2, truncated: false });
  vi.mocked(previewRestore).mockReturnValue(new Promise(() => undefined));
  vi.mocked(getOverview).mockReturnValue(new Promise(() => undefined));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  client.clear();
});

function renderPage() {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <main>
          <Restore />
        </main>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** A tab of the page (21.12.2026): „Ordner“, „Docker“ or „VMs“. */
const openTab = async (name: string): Promise<void> => userEvent.click(screen.getByRole('tab', { name }));
/** On the tab „Docker“: „Dateien …“ of a container of the list, which shows its states and files. */
async function openContainerFiles(name: string): Promise<void> {
  await openTab('Docker');
  await userEvent.click(await screen.findByRole('button', { name: t.restorePage.containers.filesOf(name) }));
}
/** On the tab „Docker“: the files of a removed container. */
async function openFormerContainers(): Promise<void> {
  await openTab('Docker');
  await userEvent.click(await screen.findByRole('button', { name: t.restorePage.containers.formerLink }));
}

const DIALOG = 'Stände löschen: \u201eDokumente\u201c in Lokale Platte';
const dialog = (name = DIALOG) => within(screen.getByRole('dialog', { name }));

async function openDeleteStates(name = DIALOG): Promise<void> {
  await userEvent.click(await screen.findByRole('button', { name: 'Stände löschen \u2026' }));
  await screen.findByRole('dialog', { name });
}

describe('Restore', () => {
  it('shows \u201eAn den alten Platz \u2026" and \u201eEntfernte Einträge \u2026"', async () => {
    renderPage();
    expect(screen.getByRole('heading', { level: 1, name: 'Wiederherstellen' })).toBeInTheDocument();
    const what = await screen.findByRole('combobox', { name: 'Was' });
    expect(within(what).getByRole('option', { name: 'Entfernte Einträge \u2026' })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    await userEvent.click(screen.getByRole('button', { name: 'An den alten Platz \u2026' }));
    expect(await screen.findByRole('dialog', { name: 'Zurück an den alten Platz' })).toBeInTheDocument();
    expect(previewRestore).toHaveBeenCalledExactlyOnceWith('t1', 'i1', S, ['/Mietvertrag.pdf']);
  });

  it('opens \u201eStände löschen" for the shown folder and target and reloads after deleting', async () => {
    vi.mocked(getStates).mockResolvedValue({ states: [OLDER, NEWER] });
    vi.mocked(checkDelete).mockResolvedValueOnce({
      remaining: 1, emptiesTarget: false, uploadWillYield: false, others: [], noneLeftAnywhere: false, times: [OLDER.time],
    });
    vi.mocked(deleteStates).mockResolvedValueOnce({ deleted: 1, remaining: 1, spaceFreedBy: 'next_run' });
    renderPage();
    await openDeleteStates();
    // The states of exactly this folder and target, newest first, with their full ids.
    const boxes = dialog().getAllByRole('checkbox');
    expect(boxes).toHaveLength(2);
    expect(boxes[0]?.closest('label')?.textContent).toContain('Sa 28.11.2026 03:12');
    await userEvent.click(boxes[1] as HTMLElement);
    await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
    expect(checkDelete).toHaveBeenCalledExactlyOnceWith('t1', 'i1', [S2]);
    await dialog().findByText('Wirklich löschen?');

    vi.mocked(getStates).mockResolvedValue({ states: [NEWER] });
    const before = vi.mocked(getStates).mock.calls.length;
    await userEvent.type(dialog().getByRole('textbox', { name: 'Tippe zur Bestätigung den Namen ein:' }), 'Dokumente');
    await userEvent.type(dialog().getByLabelText('Dein Passwort für die App:'), PASSWORD);
    await userEvent.click(dialog().getByRole('button', { name: 'Endgültig löschen' }));
    expect(await dialog().findByText(/^1 Stand gelöscht\./)).toBeInTheDocument();
    expect(deleteStates).toHaveBeenCalledExactlyOnceWith('t1', 'i1', { stateIds: [S2], name: 'Dokumente', password: PASSWORD, emptyConfirmed: false });
    await waitFor(() => expect(vi.mocked(getStates).mock.calls.length).toBe(before + 1));
    expect(getStates).toHaveBeenLastCalledWith('t1', 'i1');
    await waitFor(() => expect(screen.getByText(/der einzige Stand in Lokale Platte/)).toBeInTheDocument());
  });

  it('requests the list again after the dialog closes without a deletion', async () => {
    renderPage();
    await openDeleteStates();
    const before = vi.mocked(getStates).mock.calls.length;
    await userEvent.click(dialog().getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(vi.mocked(getStates).mock.calls.length).toBe(before + 1));

    // Esc too.
    await openDeleteStates();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(vi.mocked(getStates).mock.calls.length).toBe(before + 2));
  });

  it('keeps the dialog open after states_changed and shows the reloaded states', async () => {
    vi.mocked(getStates).mockResolvedValue({ states: [OLDER, NEWER] });
    vi.mocked(checkDelete).mockRejectedValueOnce(new ApiFailure(409, 'states_changed'));
    renderPage();
    await openDeleteStates();
    await userEvent.click(dialog().getAllByRole('checkbox')[1] as HTMLElement);
    vi.mocked(getStates).mockResolvedValue({ states: [NEWER] });
    await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
    await waitFor(() => expect(dialog().getAllByRole('checkbox')).toHaveLength(1));
    expect(dialog().getByText('0 von 1 ausgewählt. Danach bleibt 1 Stand in Lokale Platte.')).toBeInTheDocument();
    expect(dialog().getAllByRole('checkbox')[0]?.closest('label')?.textContent).toContain('Sa 28.11.2026 03:12');

    // A reload that fails: the page keeps the list it had and says why above it; the dialog stays and lists nothing it
    // no longer has.
    vi.mocked(checkDelete).mockRejectedValueOnce(new ApiFailure(409, 'states_changed'));
    vi.mocked(getStates).mockRejectedValue(new ApiFailure(409, 'target_busy'));
    await userEvent.click(dialog().getAllByRole('checkbox')[0] as HTMLElement);
    await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
    await waitFor(() => expect(dialog().queryAllByRole('checkbox')).toHaveLength(0));
    expect(screen.getByRole('dialog', { name: DIALOG })).toBeInTheDocument();
    expect(screen.getByText(t.restore.busy('Lokale Platte'))).toBeInTheDocument();
    expect(screen.getByText(t.restore.statesStale)).toBeInTheDocument();
  });

  it('locks \u201eStände löschen\u201c while the list shown is stale, and opens it again after a reload', async () => {
    vi.mocked(getOverview).mockResolvedValue({} as Awaited<ReturnType<typeof getOverview>>);
    renderPage();
    const action = await screen.findByRole('button', { name: 'Stände löschen \u2026' });
    await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(1));
    vi.mocked(getStates).mockRejectedValue(new ApiFailure(409, 'target_busy'));
    await act(async () => client.invalidateQueries({ queryKey: ['overview'] }));
    expect(await screen.findByText(t.restore.statesStale)).toBeInTheDocument();
    expect(action).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Stände löschen geht erst, wenn die Liste neu geladen ist.')).toBeInTheDocument();
    await userEvent.click(action);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    vi.mocked(getStates).mockResolvedValue({ states: [OLDER, NEWER] });
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    await waitFor(() => expect(screen.queryByText(t.restore.statesStale)).not.toBeInTheDocument());
    expect(screen.queryByText('Stände löschen geht erst, wenn die Liste neu geladen ist.')).not.toBeInTheDocument();
    expect(action).not.toHaveAttribute('aria-disabled');
    await openDeleteStates();
    expect(dialog().getAllByRole('checkbox')).toHaveLength(2);
  });

  it('keeps the list, the bar and an open dialog when a reload of the states fails', async () => {
    vi.mocked(getOverview).mockResolvedValue({} as Awaited<ReturnType<typeof getOverview>>);
    renderPage();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    await userEvent.click(screen.getByRole('button', { name: 'An den alten Platz \u2026' }));
    expect(await screen.findByRole('dialog', { name: 'Zurück an den alten Platz' })).toBeInTheDocument();
    await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(1));

    vi.mocked(getStates).mockRejectedValue(new ApiFailure(409, 'target_busy'));
    const before = vi.mocked(getStates).mock.calls.length;
    // A change the server reports.
    await act(async () => client.invalidateQueries({ queryKey: ['overview'] }));
    await waitFor(() => expect(vi.mocked(getStates).mock.calls.length).toBe(before + 1));
    expect(await screen.findByText(t.restore.statesStale)).toBeInTheDocument();
    expect(screen.getByText(t.restore.busy('Lokale Platte'))).toBeInTheDocument();
    // The dialog stays open and usable; the list and the bar stay behind it.
    const open = screen.getByRole('dialog', { name: 'Zurück an den alten Platz' });
    expect(within(open).getByRole('button', { name: 'Abbrechen' })).toBeEnabled();
    expect(screen.getByText('Mietvertrag.pdf')).toBeInTheDocument();
    expect(screen.getByText('1 ausgewählt')).toBeInTheDocument();
    expect(screen.getByText(/der einzige Stand in Lokale Platte/)).toBeInTheDocument();
  });

  it('reads the states again on a change the server reports, never on the focus of the window', async () => {
    vi.mocked(getOverview).mockResolvedValue({} as Awaited<ReturnType<typeof getOverview>>);
    renderPage();
    await screen.findByText('Mietvertrag.pdf');
    await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(1));
    const before = vi.mocked(getStates).mock.calls.length;
    const entriesBefore = vi.mocked(getEntries).mock.calls.length;
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(getOverview).toHaveBeenCalledTimes(1);
    expect(vi.mocked(getStates).mock.calls.length).toBe(before);
    expect(vi.mocked(getEntries).mock.calls.length).toBe(entriesBefore);
    focusManager.setFocused(undefined);
  });

  it('starts afresh when opened again', async () => {
    renderPage();
    await openDeleteStates();
    await userEvent.click(dialog().getAllByRole('checkbox')[0] as HTMLElement);
    expect(dialog().getAllByRole('checkbox')[0]).toBeChecked();
    await userEvent.click(dialog().getByRole('button', { name: 'Abbrechen' }));
    await openDeleteStates();
    expect(dialog().getAllByRole('checkbox')[0]).not.toBeChecked();
    expect(dialog().queryByLabelText('Dein Passwort für die App:')).not.toBeInTheDocument();
  });

  it('reloads the states when the server reports a change', async () => {
    vi.mocked(getOverview).mockResolvedValue({} as Awaited<ReturnType<typeof getOverview>>);
    renderPage();
    await screen.findByRole('button', { name: 'Stände löschen \u2026' });
    await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(1));
    const before = vi.mocked(getStates).mock.calls.length;
    // What ServerEventsProvider does on a `changed` event.
    await act(async () => client.invalidateQueries({ queryKey: ['overview'] }));
    await waitFor(() => expect(vi.mocked(getStates).mock.calls.length).toBe(before + 1));
  });

  it('offers „An den alten Platz …" for a removed folder, never for a removed container', async () => {
    vi.mocked(getTargets).mockResolvedValue([{ id: 't1', name: 'Lokale Platte', kind: 'local' } as TargetView]);
    vi.mocked(getFormerFolders).mockResolvedValue([
      { itemId: 'old1', name: 'Alte Fotos', path: '/mnt/user/Fotos', states: 1 },
      { itemId: 'oc1', name: 'Gitea', path: '/mnt/user/appdata/gitea', states: 1, container: true },
    ]);
    vi.mocked(getStateRoots).mockResolvedValue({ roots: [{ path: '/mnt/user/appdata/gitea', kind: 'path', type: 'dir' }] });
    renderPage();
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Was' }), 'Entfernte Einträge …');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 'Lokale Platte');
    // A removed folder: as before.
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    expect(screen.getByRole('button', { name: 'An den alten Platz …' })).toBeInTheDocument();
    // Among the removed entries of „Ordner“ stands no container.
    expect(within(screen.getByRole('combobox', { name: 'Eintrag' })).getAllByRole('option').map((one) => (one as HTMLOptionElement).value)).toEqual(['old1']);
    // A removed container, on the tab „Docker“: another folder and the download only (P45).
    await openFormerContainers();
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 'Lokale Platte');
    expect(await screen.findByRole('combobox', { name: 'Eintrag' })).toHaveDisplayValue('Gitea');
    await userEvent.click(await screen.findByRole('button', { name: '/mnt/user/appdata/gitea' }));
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
    expect(screen.getByRole('button', { name: 'In einen anderen Ordner …' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Herunterladen' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'An den alten Platz …' })).not.toBeInTheDocument();
    // Etappe 13 (B3): with the signal of the query.
    expect(getEntries).toHaveBeenLastCalledWith('t1', 'oc1', S, '/', 0, '/mnt/user/appdata/gitea', 'docker', expect.any(AbortSignal));
    expect(previewRestore).not.toHaveBeenCalled();
  });

  it('asks for the name the server derives for a removed folder', async () => {
    vi.mocked(getTargets).mockResolvedValue([{ id: 't1', name: 'Lokale Platte', kind: 'local' } as TargetView]);
    vi.mocked(getFormerFolders).mockResolvedValue([{ itemId: 'old1', name: 'Alte Fotos', path: '/mnt/user/Fotos', states: 1 }]);
    vi.mocked(checkDelete).mockResolvedValueOnce({
      remaining: 0, emptiesTarget: true, uploadWillYield: false, others: [], noneLeftAnywhere: true, times: [NEWER.time],
    });
    vi.mocked(deleteStates).mockResolvedValueOnce({ deleted: 1, remaining: 0, spaceFreedBy: 'next_run' });
    renderPage();
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Was' }), 'Entfernte Einträge \u2026');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 'Lokale Platte');
    const title = 'Stände löschen: \u201eAlte Fotos\u201c in Lokale Platte';
    await openDeleteStates(title);
    expect(getStates).toHaveBeenCalledWith('t1', 'old1');
    await userEvent.click(dialog(title).getAllByRole('checkbox')[0] as HTMLElement);
    await userEvent.click(dialog(title).getByRole('button', { name: 'Weiter' }));
    await dialog(title).findByText('Wirklich löschen?');
    const name = dialog(title).getByRole('textbox', { name: 'Tippe zur Bestätigung den Namen ein:' });
    const submit = dialog(title).getByRole('button', { name: 'Endgültig löschen' });
    await userEvent.type(dialog(title).getByLabelText('Dein Passwort für die App:'), PASSWORD);
    await userEvent.type(name, 'Fotos');
    expect(submit).toHaveAttribute('aria-disabled', 'true');
    await userEvent.clear(name);
    await userEvent.type(name, 'Alte Fotos');
    await userEvent.click(submit);
    expect(deleteStates).toHaveBeenCalledExactlyOnceWith('t1', 'old1', { stateIds: [S], name: 'Alte Fotos', password: PASSWORD, emptyConfirmed: true });
  });

  // 21.12.2026: folders, containers and VMs stand on a tab each.
  describe('the tabs', () => {
    const LOCAL = [{ id: 't1', name: 'Lokale Platte', kind: 'local' as const, ticked: true }];
    const nextcloud: RestoreFolder = { itemId: 'c1', name: 'Nextcloud', path: '', enabled: true, container: true, targets: LOCAL };
    const mariadb: RestoreFolder = { itemId: 'c2', name: 'MariaDB', path: '', enabled: true, container: true, targets: LOCAL };
    const vm: RestoreFolder = { itemId: 'v1', name: 'Windows 11', path: '', enabled: true, vm: true, targets: LOCAL };
    const options = (select: HTMLElement) => [...(select as HTMLSelectElement).options].map((one) => one.textContent);

    beforeEach(() => {
      vi.mocked(getRestoreFolders).mockResolvedValue([vm, nextcloud, mariadb, ...folders]);
    });

    it('„Ordner“, „Docker“, „VMs“: „Ordner“ is shown first and offers the folders only', async () => {
      renderPage();
      const tabs = within(screen.getByRole('tablist', { name: t.restorePage.tabs.label })).getAllByRole('tab');
      expect(tabs.map((one) => one.textContent)).toEqual(['Ordner', 'Docker', 'VMs']);
      expect(tabs.map((one) => one.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
      expect(screen.getByRole('tabpanel', { name: 'Ordner' })).toBeInTheDocument();
      const what = await screen.findByRole('combobox', { name: 'Was' });
      await waitFor(() => expect(options(what)).toEqual(['Dokumente', t.restore.former]));
    });

    it('the arrow keys move from tab to tab and show it; only the shown tab stands in the tab order', async () => {
      renderPage();
      await screen.findByRole('combobox', { name: 'Was' });
      const tab = (name: string) => screen.getByRole('tab', { name });
      tab('Ordner').focus();
      await userEvent.keyboard('{ArrowRight}');
      expect(tab('Docker')).toHaveFocus();
      expect(tab('Docker')).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('tabpanel', { name: 'Docker' })).toBeInTheDocument();
      expect(['Ordner', 'Docker', 'VMs'].map((name) => tab(name).tabIndex)).toEqual([-1, 0, -1]);
      await userEvent.keyboard('{ArrowRight}{ArrowRight}');
      expect(tab('Ordner')).toHaveFocus();
      await userEvent.keyboard('{ArrowLeft}');
      expect(tab('VMs')).toHaveFocus();
      await userEvent.keyboard('{Home}');
      expect(tab('Ordner')).toHaveAttribute('aria-selected', 'true');
      await userEvent.keyboard('{End}');
      expect(tab('VMs')).toHaveAttribute('aria-selected', 'true');
    });

    it('„Docker“ lists the containers to tick and reads no target for it', async () => {
      renderPage();
      await screen.findByRole('button', { name: 'Stände löschen …' });
      const before = vi.mocked(getStates).mock.calls.length;
      await openTab('Docker');
      expect(await screen.findByRole('checkbox', { name: 'Nextcloud' })).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'MariaDB' })).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: 'Was' })).not.toBeInTheDocument();
      // The list comes from the app itself; no state of any container is read from a target for it.
      expect(vi.mocked(getStates).mock.calls.length).toBe(before);
    });

    it('several ticked containers open the window that asks what shall come back', async () => {
      renderPage();
      await openTab('Docker');
      await userEvent.click(await screen.findByRole('checkbox', { name: 'Nextcloud' }));
      await userEvent.click(screen.getByRole('checkbox', { name: 'MariaDB' }));
      await userEvent.click(screen.getByRole('button', { name: t.restorePage.containers.submit }));
      const open = within(await screen.findByRole('dialog', { name: t.restorePage.containers.dialog.title(2) }));
      expect(open.getByRole('radio', { name: t.restorePage.containers.dialog.full })).not.toBeChecked();
      expect(open.getByRole('radio', { name: t.restorePage.containers.dialog.template })).not.toBeChecked();
      expect(startWhole).not.toHaveBeenCalled();
    });

    it('„Dateien …“ shows the states and files of that container, by its plain name, and leads back to the list', async () => {
      vi.mocked(getStateRoots).mockResolvedValue({ roots: [{ path: '/mnt/user/appdata/mariadb', kind: 'path', type: 'dir' }] });
      renderPage();
      await openContainerFiles('MariaDB');
      const what = await screen.findByRole('combobox', { name: 'Was' });
      // The containers only, in the order of the server, and the one asked for is chosen.
      await waitFor(() => expect(options(what)).toEqual(['Nextcloud', 'MariaDB', t.restore.former]));
      expect(what).toHaveValue('c2');
      await waitFor(() => expect(getStates).toHaveBeenCalledWith('t1', 'c2'));
      await userEvent.click(screen.getByRole('button', { name: t.restorePage.containers.back }));
      expect(await screen.findByRole('checkbox', { name: 'MariaDB' })).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: 'Was' })).not.toBeInTheDocument();
    });

    it('„VMs“ offers the VMs only, by their plain name', async () => {
      vi.mocked(getStateRoots).mockResolvedValue({ roots: [] });
      renderPage();
      await openTab('VMs');
      const what = await screen.findByRole('combobox', { name: 'Was' });
      await waitFor(() => expect(options(what)).toEqual(['Windows 11', t.restore.former]));
      await waitFor(() => expect(getStates).toHaveBeenCalledWith('t1', 'v1'));
      expect(screen.queryByRole('button', { name: t.restorePage.containers.back })).not.toBeInTheDocument();
    });

    // Who backs up containers only shall not land on an empty tab „Ordner“.
    it('without a folder the first tab that holds something is shown: „Docker“, or „VMs“', async () => {
      vi.mocked(getRestoreFolders).mockResolvedValue([vm, nextcloud]);
      const first = renderPage();
      expect(await screen.findByRole('checkbox', { name: 'Nextcloud' })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: 'Docker' })).toHaveAttribute('aria-selected', 'true');
      first.unmount();
      client.clear();
      vi.mocked(getRestoreFolders).mockResolvedValue([vm]);
      vi.mocked(getStateRoots).mockResolvedValue({ roots: [] });
      renderPage();
      await waitFor(() => expect(screen.getByRole('tab', { name: 'VMs' })).toHaveAttribute('aria-selected', 'true'));
      await waitFor(() => expect(getStates).toHaveBeenCalledWith('t1', 'v1'));
    });

    it('nothing at all: „Ordner“ stays', async () => {
      vi.mocked(getRestoreFolders).mockResolvedValue([]);
      vi.mocked(getTargets).mockResolvedValue([]);
      renderPage();
      await screen.findByRole('combobox', { name: 'Was' });
      expect(screen.getByRole('tab', { name: 'Ordner' })).toHaveAttribute('aria-selected', 'true');
    });

    it('a tab the owner chose stays, whatever the list holds', async () => {
      const list = (() => {
        let resolve!: (value: RestoreFolder[]) => void;
        const promise = new Promise<RestoreFolder[]>((res) => {
          resolve = res;
        });
        return { promise, resolve };
      })();
      vi.mocked(getRestoreFolders).mockReturnValue(list.promise);
      vi.mocked(getStateRoots).mockResolvedValue({ roots: [] });
      renderPage();
      await openTab('VMs');
      await act(async () => list.resolve([nextcloud, vm]));
      await waitFor(() => expect(getStates).toHaveBeenCalledWith('t1', 'v1'));
      expect(screen.getByRole('tab', { name: 'VMs' })).toHaveAttribute('aria-selected', 'true');
    });

    it('coming back to a tab starts it afresh', async () => {
      renderPage();
      await openTab('Docker');
      await userEvent.click(await screen.findByRole('checkbox', { name: 'Nextcloud' }));
      await openTab('Ordner');
      await openTab('Docker');
      expect(await screen.findByRole('checkbox', { name: 'Nextcloud' })).not.toBeChecked();
    });
  });

  describe('the box „… dafür kurz anhalten"', () => {
    const container: RestoreFolder = {
      itemId: 'c1', name: 'Nextcloud', path: '', enabled: true, container: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }],
    };
    const overviewWith = (state: 'running' | 'gone') =>
      ({ areas: [{ kind: 'docker', items: [{ id: 'c1', container: { state } }] }] }) as unknown as Awaited<ReturnType<typeof getOverview>>;

    async function openOriginalPlace(): Promise<void> {
      vi.mocked(getRestoreFolders).mockResolvedValue([container]);
      vi.mocked(previewRestore).mockResolvedValue({
        previewId: 'p1', restored: 1, updated: 0, unchanged: 0, updatedNames: [], placeMissing: false, previewFailed: false,
        replaceOffered: true, place: '/mnt/user/appdata/nextcloud', skipped: [],
      });
      vi.mocked(getStateRoots).mockResolvedValue({ roots: [{ path: '/mnt/user/appdata/nextcloud', kind: 'path', type: 'dir' }] });
      renderPage();
      await openContainerFiles('Nextcloud');
      await userEvent.click(await screen.findByRole('button', { name: '/mnt/user/appdata/nextcloud' }));
      await userEvent.click(await screen.findByRole('checkbox', { name: 'Mietvertrag.pdf' }));
      await userEvent.click(screen.getByRole('button', { name: 'An den alten Platz …' }));
      await screen.findByRole('dialog', { name: 'Zurück an den alten Platz' });
    }

    it('is offered for a container the overview knows', async () => {
      vi.mocked(getOverview).mockResolvedValue(overviewWith('running'));
      await openOriginalPlace();
      await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Nextcloud dafür kurz anhalten (empfohlen)' })).toBeChecked());
      expect(previewRestore).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, ['/Mietvertrag.pdf'], '/mnt/user/appdata/nextcloud');
    });

    it('is not offered for a container that is gone', async () => {
      vi.mocked(getOverview).mockResolvedValue(overviewWith('gone'));
      await openOriginalPlace();
      await screen.findByText('Die App hat nachgesehen, was dort schon liegt:');
      expect(screen.queryByRole('checkbox', { name: /kurz anhalten/ })).not.toBeInTheDocument();
    });

    it('hold checkbox names the group', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        { areas: [{ kind: 'docker', items: [{ id: 'c1', container: { state: 'running', group: ['MariaDB', 'Redis'] } }] }] } as unknown as Awaited<ReturnType<typeof getOverview>>,
      );
      await openOriginalPlace();
      await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Nextcloud dafür kurz anhalten (empfohlen)' })).toBeChecked());
      expect(screen.getByText('Die App hält Nextcloud und MariaDB, Redis an, holt die Dateien zurück und startet sie wieder.')).toBeInTheDocument();
    });

    // I3 of the whole-branch review and (c) of the second order: a run that finds the container off stops nobody, so for
    // an off container there is no stop box and no group.
    it('is not offered for a container that is off, nor its group', async () => {
      vi.mocked(getOverview).mockResolvedValue(
        { areas: [{ kind: 'docker', items: [{ id: 'c1', container: { state: 'stopped', group: ['MariaDB', 'Redis'] } }] }] } as unknown as Awaited<ReturnType<typeof getOverview>>,
      );
      await openOriginalPlace();
      await screen.findByText('Die App hat nachgesehen, was dort schon liegt:');
      expect(screen.queryByRole('checkbox', { name: /kurz anhalten/ })).not.toBeInTheDocument();
      expect(screen.queryByText(/hält Nextcloud/)).not.toBeInTheDocument();
      expect(screen.queryByText(/MariaDB/)).not.toBeInTheDocument();
    });

    it.each(['restarting', 'paused'])('is offered for a container that is %s', async (state) => {
      vi.mocked(getOverview).mockResolvedValue(
        { areas: [{ kind: 'docker', items: [{ id: 'c1', container: { state } }] }] } as unknown as Awaited<ReturnType<typeof getOverview>>,
      );
      await openOriginalPlace();
      await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Nextcloud dafür kurz anhalten (empfohlen)' })).toBeInTheDocument());
    });
  });

  describe('„Ganzen Container zurückspielen …"', () => {
    const container: RestoreFolder = {
      itemId: 'c1', name: 'Nextcloud', path: '', enabled: true, container: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }],
    };
    const wholeButton = () => screen.queryByRole('button', { name: t.docker.whole.button });

    it('whole button only for a container with row', async () => {
      vi.mocked(getRestoreFolders).mockResolvedValue([...folders, container]);
      vi.mocked(getStateRoots).mockResolvedValue({ roots: [{ path: '/mnt/user/appdata/nextcloud', kind: 'path', type: 'dir' }] });
      vi.mocked(getWholeCheck).mockReturnValue(new Promise(() => undefined));
      renderPage();
      // A folder: none.
      await screen.findByRole('button', { name: 'Stände löschen …' });
      expect(wholeButton()).not.toBeInTheDocument();
      // A container with its row: beside „Stände löschen …“, for the state shown.
      await openContainerFiles('Nextcloud');
      await userEvent.click(await screen.findByRole('button', { name: t.docker.whole.button }));
      expect(await screen.findByRole('dialog', { name: 'Nextcloud ganz zurückspielen' })).toBeInTheDocument();
      expect(getWholeCheck).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, expect.any(AbortSignal));
      expect(startWhole).not.toHaveBeenCalled();
      // Esc closes it and sends nothing; the check that still runs is ended (M4).
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(startWhole).not.toHaveBeenCalled();
      expect(vi.mocked(getWholeCheck).mock.calls[0]![3]!.aborted).toBe(true);

      // A removed container: none (P45); its states are read with area=docker.
      vi.mocked(getTargets).mockResolvedValue([{ id: 't1', name: 'Lokale Platte', kind: 'local' } as TargetView]);
      vi.mocked(getFormerFolders).mockResolvedValue([{ itemId: 'oc1', name: 'Gitea', path: '/mnt/user/appdata/gitea', states: 1, container: true }]);
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Was' }), 'Entfernte Einträge …');
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 'Lokale Platte');
      expect(await screen.findByRole('combobox', { name: 'Eintrag' })).toHaveDisplayValue('Gitea');
      await screen.findByRole('button', { name: 'Stände löschen …' });
      expect(getStates).toHaveBeenCalledWith('t1', 'oc1', 'docker');
      expect(getStateRoots).toHaveBeenCalledWith('oc1', 't1', S, 'docker');
      expect(wholeButton()).not.toBeInTheDocument();
    });

    it('deletes states of a removed container with area=docker', async () => {
      vi.mocked(getTargets).mockResolvedValue([{ id: 't1', name: 'Lokale Platte', kind: 'local' } as TargetView]);
      vi.mocked(getFormerFolders).mockResolvedValue([{ itemId: 'oc1', name: 'Gitea', path: '/mnt/user/appdata/gitea', states: 1, container: true }]);
      vi.mocked(getStateRoots).mockResolvedValue({ roots: [] });
      vi.mocked(checkDelete).mockResolvedValueOnce({
        remaining: 0, emptiesTarget: true, uploadWillYield: false, others: [], noneLeftAnywhere: true, times: [NEWER.time],
      });
      vi.mocked(deleteStates).mockResolvedValueOnce({ deleted: 1, remaining: 0, spaceFreedBy: 'next_run' });
      renderPage();
      await openFormerContainers();
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 'Lokale Platte');
      const title = 'Stände löschen: „Gitea“ in Lokale Platte';
      await openDeleteStates(title);
      await userEvent.click(dialog(title).getAllByRole('checkbox')[0] as HTMLElement);
      await userEvent.click(dialog(title).getByRole('button', { name: 'Weiter' }));
      expect(checkDelete).toHaveBeenCalledExactlyOnceWith('t1', 'oc1', [S], 'docker');
      await dialog(title).findByText('Wirklich löschen?');
      await userEvent.type(dialog(title).getByLabelText('Dein Passwort für die App:'), PASSWORD);
      await userEvent.type(dialog(title).getByRole('textbox', { name: 'Tippe zur Bestätigung den Namen ein:' }), 'Gitea');
      await userEvent.click(dialog(title).getByRole('button', { name: 'Endgültig löschen' }));
      expect(deleteStates).toHaveBeenCalledExactlyOnceWith('t1', 'oc1', { stateIds: [S], name: 'Gitea', password: PASSWORD, emptyConfirmed: true }, 'docker');
      // The list it reloads is the container's, with its area.
      await waitFor(() => expect(getStates).toHaveBeenLastCalledWith('t1', 'oc1', 'docker'));
    });
  });

  // Etappe 5, Design 9 „Wo": VMs on „Wiederherstellen“.
  describe('VMs', () => {
    const LOCAL = [{ id: 't1', name: 'Lokale Platte', kind: 'local' as const, ticked: true }];
    const container: RestoreFolder = { itemId: 'c1', name: 'Nextcloud', path: '', enabled: true, container: true, targets: LOCAL };
    const vm: RestoreFolder = { itemId: 'v1', name: 'Windows 11', path: '', enabled: true, vm: true, targets: LOCAL };
    const DISK = '/mnt/user/domains/Windows 11/vdisk1.img';
    const vmButton = () => screen.queryByRole('button', { name: t.restore.vm.wholeButton });

    it('a VM with its row offers the whole restore on the tab „VMs“, a folder none', async () => {
      vi.mocked(getRestoreFolders).mockResolvedValue([vm, container, ...folders]);
      vi.mocked(getStateRoots).mockResolvedValue({ roots: [{ path: DISK, kind: 'vm_disk', type: 'file' }] });
      vi.mocked(getVmWholeCheck).mockReturnValue(new Promise(() => undefined));
      renderPage();
      // A folder: no whole VM restore.
      await screen.findByRole('button', { name: 'Stände löschen …' });
      expect(vmButton()).not.toBeInTheDocument();
      // A VM with its row: the button beside „Stände löschen …“, and no container's.
      await openTab('VMs');
      await userEvent.click(await screen.findByRole('button', { name: t.restore.vm.wholeButton }));
      expect(screen.queryByRole('button', { name: t.docker.whole.button })).not.toBeInTheDocument();
      expect(await screen.findByRole('dialog', { name: 'Windows 11 ganz zurückspielen' })).toBeInTheDocument();
      expect(getVmWholeCheck).toHaveBeenCalledExactlyOnceWith('t1', 'v1', S, expect.any(AbortSignal));
      expect(getWholeCheck).not.toHaveBeenCalled();
      // Esc closes it, ends the check and sends nothing.
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(vi.mocked(getVmWholeCheck).mock.calls[0]![3]!.aborted).toBe(true);
      expect(startVmWhole).not.toHaveBeenCalled();
    });

    it('a removed VM under Entfernte Einträge offers the whole restore', async () => {
      vi.mocked(getTargets).mockResolvedValue([{ id: 't1', name: 'Lokale Platte', kind: 'local' } as TargetView]);
      vi.mocked(getFormerFolders).mockResolvedValue([{ itemId: 'ov1', name: 'Ubuntu Server', path: '', states: 1, vm: true }]);
      vi.mocked(getStateRoots).mockResolvedValue({ roots: [{ path: '/mnt/user/domains/Ubuntu Server/vdisk1.img', kind: 'vm_disk', type: 'file' }] });
      vi.mocked(getVmWholeCheck).mockResolvedValue({
        name: 'Ubuntu Server', uuid: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', stateTime: NEWER.time, vm: 'gone', managedSave: false,
        shutdownWaitSeconds: 300, files: [{ path: '/mnt/user/domains/Ubuntu Server/vdisk1.img', realPath: '/mnt/user/domains/Ubuntu Server/vdisk1.img', existsNow: false, sizeBytes: 20_000_000_000, allocatedBytes: null }],
        nvram: true, tpm: false, description: 'restored', missingIsos: [], way: 'beside', freeBytes: null, neededBytes: 22_000_000_000, refusal: null,
      });
      vi.mocked(startVmWhole).mockResolvedValue({ runId: 'r1' });
      renderPage();
      await openTab('VMs');
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 'Lokale Platte');
      expect(await screen.findByRole('combobox', { name: 'Eintrag' })).toHaveDisplayValue('Ubuntu Server');
      await userEvent.click(await screen.findByRole('button', { name: t.restore.vm.wholeButton }));
      expect(getStates).toHaveBeenCalledWith('t1', 'ov1', 'vms');
      expect(getStateRoots).toHaveBeenCalledWith('ov1', 't1', S, 'vms');
      const open = within(await screen.findByRole('dialog', { name: 'Ubuntu Server ganz zurückspielen' }));
      expect(getVmWholeCheck).toHaveBeenCalledExactlyOnceWith('t1', 'ov1', S, expect.any(AbortSignal));
      await open.findByText(t.restore.vmWhole.descriptionRestored);
      await userEvent.type(open.getByRole('textbox', { name: t.restore.vmWhole.confirmName('Ubuntu Server') }), 'Ubuntu Server');
      await userEvent.click(open.getByRole('button', { name: t.restore.vmWhole.button }));
      expect(startVmWhole).toHaveBeenCalledExactlyOnceWith('t1', 'ov1', S, {
        confirmName: 'Ubuntu Server', startAfter: false,
        // B9: also which of the files are there today (none: the VM is gone) and that the description is laid anew.
        expect: { vm: 'gone', way: 'beside', files: ['/mnt/user/domains/Ubuntu Server/vdisk1.img'], present: [], description: 'restored' },
      }, expect.any(AbortSignal));
      expect(await open.findByText(t.restore.vmWhole.started)).toBeInTheDocument();
    });

    it('deletes states of a removed VM with area=vms', async () => {
      vi.mocked(getTargets).mockResolvedValue([{ id: 't1', name: 'Lokale Platte', kind: 'local' } as TargetView]);
      vi.mocked(getFormerFolders).mockResolvedValue([{ itemId: 'ov1', name: 'Ubuntu Server', path: '', states: 1, vm: true }]);
      vi.mocked(getStateRoots).mockResolvedValue({ roots: [] });
      vi.mocked(checkDelete).mockResolvedValueOnce({
        remaining: 0, emptiesTarget: true, uploadWillYield: false, others: [], noneLeftAnywhere: true, times: [NEWER.time],
      });
      renderPage();
      await openTab('VMs');
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'In welchem Ziel?' }), 'Lokale Platte');
      const title = 'Stände löschen: „Ubuntu Server“ in Lokale Platte';
      await openDeleteStates(title);
      await userEvent.click(dialog(title).getAllByRole('checkbox')[0] as HTMLElement);
      await userEvent.click(dialog(title).getByRole('button', { name: 'Weiter' }));
      expect(checkDelete).toHaveBeenCalledExactlyOnceWith('t1', 'ov1', [S], 'vms');
    });
  });
});
