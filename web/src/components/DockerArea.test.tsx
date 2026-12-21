import type { OverviewArea, OverviewItem, TargetView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, answerSuggestion, deleteSetAside, getSuggestions, getTargets, markDockerSeen, patchContainer, putNeeds, removeItem } from '../api.ts';
import { t } from '../strings.ts';
import { containerItem, dockerArea, okPair, setAsideView } from '../test/docker-fixture.ts';
import { fixtureNow, targetExtras } from '../test/overview-fixture.ts';
import { rememberSectionsOpen } from '../test/sections.ts';
import { DockerArea, DockerHints } from './DockerArea.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  patchContainer: vi.fn(),
  markDockerSeen: vi.fn(),
  getTargets: vi.fn(),
  removeItem: vi.fn(),
  startRun: vi.fn(),
  putNeeds: vi.fn(),
  getSuggestions: vi.fn(),
  answerSuggestion: vi.fn(),
  deleteSetAside: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

let client: QueryClient;

function renderArea(area: OverviewArea) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <DockerArea area={area} now={fixtureNow} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The entries of the area (not the lines of the targets in an opened one). */
const entries = () => screen.getAllByRole('listitem').filter((item) => item.classList.contains('it'));

/** The texts of the entries and of the headings between them, in order of appearance. */
function names(): string[] {
  const nodes = [...entries(), ...screen.queryAllByRole('heading', { level: 3 })];
  nodes.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  return nodes.map((node) => node.textContent ?? '');
}

const target = (id: string, name: string, schedule: TargetView['effectiveSchedule'], takesUploadLimit = false): TargetView =>
  ({ id, name, kind: takesUploadLimit ? 'storagebox' : 'local', ...targetExtras('/x'), effectiveSchedule: schedule, takesUploadLimit }) as TargetView;

beforeEach(() => {
  vi.resetAllMocks();
  rememberSectionsOpen();
});
afterEach(() => {
  cleanup();
  client.clear();
});

describe('DockerArea', () => {
  it('lists „diese App“ first without a switch, then by name, „Nicht mehr vorhanden“ last', async () => {
    renderArea(
      dockerArea([
        containerItem('Zulu'),
        containerItem('Alt', {}, { state: 'gone' }),
        containerItem('alpha'),
        containerItem('unraid-backup', { enabled: false }, { own: true }),
        containerItem('Mike'),
      ]),
    );
    const rows = names();
    expect(rows[0]).toMatch(/^unraid-backup/);
    const order = ['unraid-backup', 'alpha', 'Mike', 'Zulu', 'Nicht mehr vorhanden', 'Alt'].map((name) => rows.findIndex((row) => row.startsWith(name)));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Each entry but „diese App“ has its switch before the name, without opening, and opens.
    expect(screen.getAllByRole('switch')).toHaveLength(4);
    for (const name of ['alpha', 'Mike', 'Zulu', 'Alt']) await userEvent.click(screen.getByRole('button', { name }));
    expect(screen.getAllByRole('switch')).toHaveLength(4);
    const own = entries().find((entry) => entry.textContent?.startsWith('unraid-backup'))!;
    expect(within(own).queryByRole('switch')).not.toBeInTheDocument();
    expect(within(own).queryByRole('button', { name: 'unraid-backup' })).not.toBeInTheDocument();
  });

  it('the area is a section with its heading and the containers are list items', () => {
    renderArea(dockerArea([containerItem('Nextcloud'), containerItem('Plex', { enabled: false, sizeBytes: null, lastBackupAt: null })]));
    const heading = screen.getByRole('heading', { level: 2, name: /^Docker/ });
    const area = heading.closest('section')!;
    expect(area).not.toBeNull();
    const list = within(area).getByRole('list', { name: 'Docker' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.getAttribute('data-item-id'))).toEqual(['c-Nextcloud', 'c-Plex']);
    expect(items[0]!.querySelector('.it-size')).toHaveTextContent('2 GB');
    expect(items[1]!.querySelector('.it-size')).toHaveAttribute('title', t.docker.row.noSizeTitle);
    expect(within(items[1]!).getByText('nicht gesichert')).toHaveClass('ov-never');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('row')).not.toBeInTheDocument();
  });

  it('the head says Bitte ansehen with the error shape when a container failed', () => {
    renderArea(
      dockerArea([
        containerItem('A', { pairs: [okPair('Lokale Platte', { state: 'overdue', overdueDays: 3 })] }),
        containerItem('B', { pairs: [okPair('Lokale Platte', { state: 'failed' })] }),
        containerItem('C'),
      ]),
    );
    const heading = screen.getByRole('heading', { level: 2, name: /^Docker/ });
    const attention = within(heading).getByText('Bitte ansehen');
    expect(attention).toHaveClass('sec-attention', 'ov-when-error');
    expect(attention.querySelector('svg[data-kind="error"]')).not.toBeNull();
  });

  it('the head says Bitte ansehen with the warning shape when a container is overdue and none failed', () => {
    renderArea(dockerArea([containerItem('A', { pairs: [okPair('Lokale Platte', { state: 'overdue', overdueDays: 3 })] }), containerItem('C')]));
    const attention = within(screen.getByRole('heading', { level: 2, name: /^Docker/ })).getByText('Bitte ansehen');
    expect(attention).toHaveClass('sec-attention', 'ov-when-warning');
    expect(attention.querySelector('svg[data-kind="warning"]')).not.toBeNull();
    cleanup();
    client.clear();
    // All in order, or only switched off: nothing to look at.
    renderArea(dockerArea([containerItem('C'), containerItem('D', { enabled: false, pairs: [okPair('Lokale Platte', { state: 'failed' })] })]));
    expect(screen.queryByText('Bitte ansehen')).not.toBeInTheDocument();
  });

  it('containers Docker no longer has stand under their own heading', () => {
    renderArea(dockerArea([containerItem('Alt', {}, { state: 'gone' }), containerItem('Plex')]));
    const heading = screen.getByRole('heading', { level: 3, name: 'Nicht mehr vorhanden' });
    const present = screen.getByRole('list', { name: 'Docker' });
    const gone = screen.getByRole('list', { name: 'Nicht mehr vorhanden' });
    expect(within(present).getByRole('button', { name: 'Plex' })).toBeInTheDocument();
    expect(within(present).queryByRole('button', { name: 'Alt' })).not.toBeInTheDocument();
    expect(within(gone).getByRole('button', { name: 'Alt' })).toBeInTheDocument();
    expect(present.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(heading.compareDocumentPosition(gone) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says „3 von 4 gesichert“ in the head, without „diese App“, and names the targets', () => {
    renderArea(
      dockerArea([
        containerItem('A'),
        containerItem('B'),
        containerItem('C'),
        // Switched on, but one of its two targets has no success yet.
        containerItem('D', {}, {}),
        containerItem('unraid-backup', { enabled: false }, { own: true }),
      ].map((item) => (item.name === 'D' ? { ...item, pairs: [okPair('Lokale Platte'), okPair('Storage Box', { state: 'waiting', lastSuccessAt: null })] } : item))),
    );
    // A, B, C count; D lacks a success in a target. „diese App“ is not counted: 3 of 4.
    expect(screen.getByText('3 von 4 gesichert')).toBeInTheDocument();
    expect(screen.getByText('Lokale Platte täglich 03:00')).toBeInTheDocument();
    // „ändern" opens the band „Zeitplan" of the settings at the table of the kinds (B2-M7).
    expect(screen.getByRole('link', { name: 'ändern' })).toHaveAttribute('href', '/einstellungen#zeitplan-je-art');
  });

  it('does not count a switched-off container or one Docker no longer has as backed up', () => {
    renderArea(dockerArea([containerItem('A'), containerItem('B', { enabled: false }), containerItem('C', {}, { state: 'gone' })]));
    expect(screen.getByText('1 von 2 gesichert')).toBeInTheDocument();
  });

  it.each([
    ['no_socket', t.docker.access.no_socket],
    ['no_access', t.docker.access.no_access],
    ['api_unsupported', t.docker.access.api_unsupported],
  ] as const)('shows the access sentence instead of the list for %s', (access, text) => {
    renderArea(dockerArea([containerItem('A')], { access }));
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByText('Docker meldet keine Container.')).not.toBeInTheDocument();
  });

  it('too_old names the version', () => {
    renderArea(dockerArea([], { access: 'too_old', apiVersion: '1.38' }));
    expect(
      screen.getByText('Docker auf deinem Server ist zu alt für die App (Schnittstelle 1.38, nötig ist mindestens 1.41). Aktualisiere Unraid.'),
    ).toBeInTheDocument();
  });

  it.each([
    ['unreachable', t.docker.access.unreachable],
    ['own_unknown', t.docker.access.own_unknown],
  ] as const)('shows the sentence for %s above the stored rows', (access, text) => {
    renderArea(dockerArea([containerItem('A', {}, { state: 'unknown' })], { access }));
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Docker' })).toBeInTheDocument();
  });

  it('shows the templates sentence when templates is not_mounted, above the list', () => {
    renderArea(dockerArea([containerItem('A')], { templates: 'not_mounted' }));
    const sentence = screen.getByText(t.docker.templatesMissing);
    const list = screen.getByRole('list', { name: 'Docker' });
    expect(sentence.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows no sentence of access when all is well', () => {
    renderArea(dockerArea([containerItem('A')]));
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('says „Docker meldet keine Container.“ only when Docker answers', () => {
    renderArea(dockerArea([], { access: 'unreachable' }));
    expect(screen.queryByText('Docker meldet keine Container.')).not.toBeInTheDocument();
    cleanup();
    renderArea(dockerArea([], { access: 'own_unknown' }));
    expect(screen.queryByText('Docker meldet keine Container.')).not.toBeInTheDocument();
  });

  it('empty list says „Docker meldet keine Container.“', () => {
    renderArea(dockerArea([]));
    expect(screen.getByText('Docker meldet keine Container.')).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('removes a switched-off container at once when it is removed', async () => {
    vi.mocked(removeItem).mockResolvedValue();
    renderArea(dockerArea([containerItem('A', { enabled: false }), containerItem('B')]));
    await userEvent.click(screen.getByRole('button', { name: 'A' }));
    await userEvent.click(screen.getByRole('button', { name: 'Entfernen' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Entfernen' }));
    expect(removeItem).toHaveBeenCalledWith('c-A');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'A' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'B' })).toBeInTheDocument();
  });

  it('a container switched on for the first time stays open when the overview names it by the id of its new row', async () => {
    const before = containerItem('Nextcloud', {}, { configured: false });
    const after = containerItem('Nextcloud', { enabled: true });
    expect(before.id).not.toBe(after.id);
    vi.mocked(patchContainer).mockResolvedValue(after);
    const { rerender } = renderArea(dockerArea([before]));
    await userEvent.click(screen.getByRole('button', { name: 'Nextcloud' }));
    await userEvent.click(screen.getByRole('switch', { name: 'Nextcloud sichern' }));
    await waitFor(() => expect(patchContainer).toHaveBeenCalledWith('Nextcloud', { enabled: true }));
    rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <DockerArea area={dockerArea([after])} now={fixtureNow} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole('button', { name: 'Nextcloud' })).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Nextcloud sichern' })).toHaveAttribute('aria-checked', 'true'));
  });

  describe('„Wohin und wie lange“ of a container', () => {
    const targets = [target('t1', 'Lokale Platte', { kind: 'daily', time: '03:00' }), target('t2', 'Storage Box', { kind: 'daily', time: '03:00' }, true)];

    async function openDialog(list: TargetView[] = targets) {
      vi.mocked(getTargets).mockResolvedValue(list);
      renderArea(dockerArea([containerItem('Nextcloud', { targetIds: ['t1'], pairs: [okPair('Lokale Platte', { targetId: 't1' })] })]));
      await userEvent.click(screen.getByRole('button', { name: 'Nextcloud' }));
      await userEvent.click(screen.getByRole('button', { name: 'Wohin und wie lange' }));
      return await screen.findByRole('dialog');
    }

    it('ticking a second target in the house asks nothing', async () => {
      const dialog = within(await openDialog([...targets, target('t3', 'Zweite Platte', { kind: 'daily', time: '03:00' })]));
      await userEvent.click(await dialog.findByRole('checkbox', { name: /Zweite Platte/ }));
      expect(dialog.getByText(/Nextcloud wird nach Lokale Platte gesichert/)).toBeInTheDocument();
      expect(dialog.queryByText(/Zwei Ziele zur selben Zeit/)).not.toBeInTheDocument();
      expect(dialog.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('sends the targets by the name, without the question of a folder about the first upload', async () => {
      vi.mocked(patchContainer).mockResolvedValue(containerItem('Nextcloud'));
      const dialog = within(await openDialog());
      await userEvent.click(await dialog.findByRole('checkbox', { name: /Storage Box/ }));
      await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
      expect(patchContainer).toHaveBeenCalledWith('Nextcloud', { targetIds: ['t1', 't2'], retention: null });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('asks about the first upload after the refusal of the server, and sends again with the confirmation', async () => {
      const failure = new ApiFailure(409, 'first_upload_confirm');
      failure.sizeBytes = 12_000_000_000;
      failure.uploadLimitMbit = 10;
      failure.targetName = 'Storage Box';
      vi.mocked(patchContainer).mockRejectedValueOnce(failure).mockResolvedValue(containerItem('Nextcloud'));
      const dialog = within(await openDialog());
      await userEvent.click(await dialog.findByRole('checkbox', { name: /Storage Box/ }));
      await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
      expect(await screen.findByText(/hält Nextcloud etwa 3 Stunden an/)).toBeInTheDocument();
      expect(patchContainer).toHaveBeenCalledTimes(1);
      await userEvent.click(screen.getByRole('button', { name: 'Trotzdem anhaken' }));
      expect(patchContainer).toHaveBeenLastCalledWith('Nextcloud', { targetIds: ['t1', 't2'], retention: null, confirmedFirstUpload: true });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('sends nothing more on „Abbrechen“ of the question, and keeps the targets dialog open with what was changed in it', async () => {
      const failure = new ApiFailure(409, 'first_upload_confirm');
      failure.sizeBytes = null;
      failure.uploadLimitMbit = null;
      failure.targetName = 'Storage Box';
      vi.mocked(patchContainer).mockRejectedValue(failure);
      const dialog = within(await openDialog());
      await userEvent.click(await dialog.findByRole('checkbox', { name: /Storage Box/ }));
      await userEvent.click(dialog.getByRole('button', { name: 'Speichern' }));
      expect(await screen.findByText(/und wie lange, weiß die App noch nicht/)).toBeInTheDocument();
      const cancels = screen.getAllByRole('button', { name: 'Abbrechen' });
      await userEvent.click(cancels[cancels.length - 1]!);
      expect(patchContainer).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/und wie lange, weiß die App noch nicht/)).not.toBeInTheDocument();
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: /Storage Box/ })).toBeChecked();
    });
  });
});

describe('Braucht in the area', () => {
  it('the dialog offers the other present containers (not itself, not „diese App“, not a gone one) and saves', async () => {
    vi.mocked(putNeeds).mockResolvedValue(containerItem('Nextcloud', {}, { needs: ['MariaDB'] }));
    renderArea(
      dockerArea([
        containerItem('Nextcloud'),
        containerItem('MariaDB', { enabled: false }),
        containerItem('unraid-backup', {}, { own: true }),
        containerItem('Alt', {}, { state: 'gone' }),
      ]),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Nextcloud' }));
    expect(screen.getByText('Nichts')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'ändern' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByRole('checkbox').map((box) => box.parentElement?.textContent)).toEqual(['MariaDB']);
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'MariaDB' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(putNeeds).toHaveBeenCalledWith('Nextcloud', ['MariaDB']);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('names a needed container that is switched off with the off note', async () => {
    renderArea(dockerArea([containerItem('Nextcloud', {}, { needs: ['MariaDB'] }), containerItem('MariaDB', { enabled: false })]));
    await userEvent.click(screen.getByRole('button', { name: 'Nextcloud' }));
    expect(screen.getByText('MariaDB (aus, wird nicht gesichert)')).toBeInTheDocument();
  });
});

describe('Braucht in the area, while the id changes', () => {
  // A container without a row is `docker:<name>`; its first change gives it a row with another id (MD32).
  it('does not offer a container to itself when it got its row while the window was open', async () => {
    const { rerender } = renderArea(dockerArea([containerItem('Nextcloud', { pairs: [] }, { configured: false }), containerItem('MariaDB')]));
    await userEvent.click(screen.getByRole('button', { name: 'Nextcloud' }));
    await userEvent.click(screen.getByRole('button', { name: t.docker.needs.change }));
    rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <DockerArea area={dockerArea([containerItem('Nextcloud', { pairs: [] }), containerItem('MariaDB')])} now={fixtureNow} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByRole('checkbox', { name: 'MariaDB' })).toBeInTheDocument();
    expect(dialog.queryByRole('checkbox', { name: 'Nextcloud' })).not.toBeInTheDocument();
  });
});

describe('Zur Seite gelegt in the area', () => {
  it('deletes the line of a container after its name is typed', async () => {
    vi.mocked(deleteSetAside).mockResolvedValue();
    renderArea(dockerArea([containerItem('Nextcloud', {}, { setAside: [setAsideView()] })]));
    await userEvent.click(screen.getByRole('button', { name: 'Nextcloud' }));
    await userEvent.click(screen.getByRole('button', { name: 'Löschen' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Gib zur Bestätigung den Namen des Containers ein: Nextcloud')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Name des Containers'), 'Nextcloud');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Löschen' }));
    expect(deleteSetAside).toHaveBeenCalledWith('aside-1', 'Nextcloud');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('orphan rows under the list, deleted with the last part of the original path', async () => {
    vi.mocked(deleteSetAside).mockResolvedValue();
    renderArea(dockerArea([containerItem('Plex')], { setAside: [setAsideView({ id: 'o-1', originalPath: '/mnt/user/appdata/grafana', path: '/mnt/user/appdata/grafana.alt-2026-12-02' })] }));
    const heading = screen.getByRole('heading', { name: 'Zur Seite gelegt von entfernten Containern' });
    expect(heading).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Docker' }).compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(/grafana.alt-2026-12-02, 1,5 GB/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Löschen' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Gib zur Bestätigung den Namen des Ordners ein: grafana')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Name des Containers'), 'grafana');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Löschen' }));
    expect(deleteSetAside).toHaveBeenCalledWith('o-1', 'grafana');
  });

  it('shows no heading without orphan rows', () => {
    renderArea(dockerArea([containerItem('Plex')]));
    expect(screen.queryByText('Zur Seite gelegt von entfernten Containern')).not.toBeInTheDocument();
  });
});

describe('DockerHints', () => {
  function renderHints(docker: Parameters<typeof dockerArea>[1]) {
    client = new QueryClient();
    const { docker: facts } = dockerArea([], docker);
    return render(
      <QueryClientProvider client={client}>
        <DockerHints docker={facts!} />
      </QueryClientProvider>,
    );
  }

  it('shows nothing when there is nothing to say', () => {
    const { container } = renderHints({});
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the introduction, and „Ausblenden“ hides only it', async () => {
    vi.mocked(markDockerSeen).mockResolvedValue();
    renderHints({ intro: true });
    expect(screen.getByText(t.docker.hints.intro)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ausblenden' }));
    expect(markDockerSeen).toHaveBeenCalledWith({ names: [], intro: true });
  });

  it('names the new containers, and „Ausblenden“ sends their names', async () => {
    vi.mocked(markDockerSeen).mockResolvedValue();
    renderHints({ newNames: ['A', 'B'] });
    expect(screen.getByText('Neu in Docker: A, B. Schalte unter „Docker“ ein, was gesichert werden soll.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ausblenden' }));
    expect(markDockerSeen).toHaveBeenCalledWith({ names: ['A', 'B'] });
  });

  it('hint shows the number and opens the dialog', async () => {
    vi.mocked(getSuggestions).mockResolvedValue({ suggestions: [{ name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' }] });
    vi.mocked(answerSuggestion).mockResolvedValue();
    renderHints({ suggestions: 2 });
    expect(screen.getByText('2 Vorschläge für Abhängigkeiten unter Docker.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ansehen' }));
    expect(await screen.findByRole('dialog', { name: 'Vorschläge für Abhängigkeiten' })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Übernehmen' }));
    expect(answerSuggestion).toHaveBeenCalledWith('Nextcloud', 'MariaDB', 'confirm');
  });

  it('shows no suggestion hint for none', () => {
    const { container } = renderHints({ suggestions: 0 });
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a failure beside the hint', async () => {
    vi.mocked(markDockerSeen).mockRejectedValue(new ApiFailure(500, 'unknown'));
    renderHints({ intro: true });
    await userEvent.click(screen.getByRole('button', { name: 'Ausblenden' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });
});

describe('DockerArea: containers that stand for the whole upload', () => {
  const texts = t.docker.uploadStop;
  const view = (id: string, kind: TargetView['kind']): TargetView => ({ id, name: id, kind, ...targetExtras('/x') }) as TargetView;
  const copyFrom = (sourceTargetId: string | null) => ({ sourceTargetId, firstCopies: [], mismatched: [], rarerSource: [] });
  const stands = (name: string, partial: Partial<OverviewItem> = {}) => containerItem(name, { copy: copyFrom('Storage Box'), ...partial });

  beforeEach(() => {
    vi.mocked(getTargets).mockResolvedValue([view('Storage Box', 'storagebox'), view('Lokale Platte', 'local')]);
  });

  it('says how many containers stand for the whole upload, with the way to change their targets', async () => {
    renderArea(dockerArea([stands('Plex'), stands('Nextcloud'), containerItem('Paperless', { copy: copyFrom('Lokale Platte') })]));
    expect(await screen.findByText(`${texts.area(2)} ${texts.areaTail(2)}`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: texts.changeMany }));
    // The selection is open with exactly those two picked, and „Ziele …“ is one press away.
    expect(screen.getByRole('checkbox', { name: 'Plex auswählen' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Nextcloud auswählen' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Paperless auswählen' })).not.toBeChecked();
    expect(screen.getByText(t.bulk.selected(2))).toBeInTheDocument();
  });

  it('uses the singular for one container', async () => {
    renderArea(dockerArea([stands('Plex')]));
    expect(await screen.findByText(`${texts.area(1)} ${texts.areaTail(1)}`)).toBeInTheDocument();
    expect(texts.area(1)).toBe('1 Container steht bei jedem Backup, bis sein Hochladen fertig ist.');
  });

  it.each([
    ['a source in the house', () => [containerItem('Plex', { copy: copyFrom('Lokale Platte') })]],
    ['containers that are switched off', () => [stands('Plex', { enabled: false })]],
    ['containers without a source', () => [containerItem('Plex', { copy: copyFrom(null) })]],
  ])('says nothing with %s', async (_what, make) => {
    renderArea(dockerArea(make()));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText(new RegExp(texts.areaTail(1)))).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: texts.changeMany })).not.toBeInTheDocument();
  });

  it('does not ask for the targets when no container could stand for an upload', async () => {
    renderArea(dockerArea([containerItem('Plex')]));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(getTargets).not.toHaveBeenCalled();
  });
});

describe('hidden containers', () => {
  const off = (name: string, container: Partial<import('@api').ContainerFacts> = {}) =>
    containerItem(name, { enabled: false, pairs: [], lastBackupAt: null, sizeBytes: null }, container);

  it('leaves what is hidden out of the list and the count, and says how many there are', () => {
    renderArea(dockerArea([containerItem('Alpha'), off('Bravo'), off('Charlie', { hidden: true }), off('Delta', { hidden: true })]));
    // Backed up 1 of 2 (Alpha, Bravo); the two hidden ones are no part of it.
    expect(screen.getByText(t.overview.summary(1, 2))).toBeInTheDocument();
    expect(entries().map((item) => item.getAttribute('data-item-id'))).toEqual(['c-Alpha', 'c-Bravo']);
    expect(screen.getByText('2 ausgeblendet')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 3, name: 'Ausgeblendet' })).not.toBeInTheDocument();
  });

  it('shows nothing about hiding while no container is hidden', () => {
    renderArea(dockerArea([containerItem('Alpha')]));
    expect(screen.queryByText(/ausgeblendet/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ausgeschaltete ausblenden' })).not.toBeInTheDocument();
  });

  it('„anzeigen“ unfolds the group „Ausgeblendet“ with a switch and „Einblenden“ in each row, „verbergen“ folds it', async () => {
    renderArea(dockerArea([containerItem('Alpha'), off('Charlie', { hidden: true }), off('Delta', { hidden: true })]));
    await userEvent.click(screen.getByRole('button', { name: 'anzeigen' }));
    expect(screen.getByRole('heading', { level: 3, name: 'Ausgeblendet' })).toBeInTheDocument();
    const group = screen.getByRole('list', { name: 'Ausgeblendet' });
    expect(within(group).getAllByRole('listitem').filter((item) => item.classList.contains('it'))).toHaveLength(2);
    expect(within(group).getAllByRole('switch')).toHaveLength(2);
    expect(within(group).getByRole('button', { name: 'Charlie einblenden' })).toBeInTheDocument();
    // Still not counted, and the count stays out of the list above.
    expect(screen.getByText(t.overview.summary(1, 1))).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'verbergen' }));
    expect(screen.queryByRole('heading', { level: 3, name: 'Ausgeblendet' })).not.toBeInTheDocument();
    expect(screen.getByText('2 ausgeblendet')).toBeInTheDocument();
  });

  it('„Einblenden“ shows one container again, „Alle einblenden“ all of them', async () => {
    vi.mocked(patchContainer).mockResolvedValue(containerItem('Charlie'));
    renderArea(dockerArea([off('Charlie', { hidden: true }), off('Delta', { hidden: true })]));
    await userEvent.click(screen.getByRole('button', { name: 'anzeigen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Charlie einblenden' }));
    await waitFor(() => expect(patchContainer).toHaveBeenCalledWith('Charlie', { hidden: false }));
    expect(patchContainer).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Alle einblenden' }));
    await waitFor(() => expect(patchContainer).toHaveBeenCalledTimes(3));
    expect(vi.mocked(patchContainer).mock.calls.slice(1)).toEqual([['Charlie', { hidden: false }], ['Delta', { hidden: false }]]);
  });

  it('says so when a container cannot be shown again', async () => {
    vi.mocked(patchContainer).mockRejectedValue(new ApiFailure(404, 'not_found'));
    renderArea(dockerArea([off('Charlie', { hidden: true })]));
    await userEvent.click(screen.getByRole('button', { name: 'anzeigen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Alle einblenden' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/\S/);
  });

  it('with every container hidden the list is a sentence and the line, not an empty box', () => {
    renderArea(dockerArea([off('Charlie', { hidden: true }), off('Delta', { hidden: true })]));
    expect(screen.getByText('Alle Container sind ausgeblendet.')).toBeInTheDocument();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(screen.getByText('2 ausgeblendet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'anzeigen' })).toBeInTheDocument();
  });

  it('a container hidden and switched on again is back in the list (the server says hidden false)', () => {
    renderArea(dockerArea([containerItem('Alpha', {}, { hidden: false }), off('Delta', { hidden: true })]));
    expect(entries().map((item) => item.getAttribute('data-item-id'))).toEqual(['c-Alpha']);
  });

  it('the head does not ask to look at a hidden container', () => {
    renderArea(dockerArea([containerItem('Alpha'), off('Delta', { hidden: true, startFailedAt: '2026-12-01T03:00:00.000Z' })]));
    expect(within(screen.getByRole('heading', { level: 2, name: /^Docker/ })).queryByText('Bitte ansehen')).not.toBeInTheDocument();
  });

  describe('„Ausgeschaltete ausblenden“', () => {
    it('hides every switched-off container that is there, one after another, and no other', async () => {
      vi.mocked(patchContainer).mockResolvedValue(containerItem('x'));
      renderArea(
        dockerArea([
          containerItem('Alpha'),
          off('Bravo'),
          off('Echo'),
          off('Gone', { state: 'gone' }),
          containerItem('unraid-backup', { enabled: false }, { own: true }),
          off('Hidden', { hidden: true }),
        ]),
      );
      await userEvent.click(screen.getByRole('button', { name: 'Ausgeschaltete ausblenden' }));
      await waitFor(() => expect(patchContainer).toHaveBeenCalledTimes(3));
      expect(vi.mocked(patchContainer).mock.calls.map(([name]) => name).sort()).toEqual(['Bravo', 'Echo', 'unraid-backup']);
      for (const [, patch] of vi.mocked(patchContainer).mock.calls) expect(patch).toEqual({ hidden: true });
      expect(await screen.findByText('3 Container ausgeblendet.')).toBeInTheDocument();
    });

    it('is not offered when nothing visible is switched off', () => {
      renderArea(dockerArea([containerItem('Alpha'), off('Hidden', { hidden: true }), off('Gone', { state: 'gone' })]));
      expect(screen.queryByRole('button', { name: 'Ausgeschaltete ausblenden' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: t.bulk.select })).toBeInTheDocument();
    });

    it('stops at the first failure and says what went wrong, keeping what was done', async () => {
      vi.mocked(patchContainer).mockResolvedValueOnce(containerItem('x')).mockRejectedValueOnce(new ApiFailure(404, 'not_found'));
      renderArea(dockerArea([off('Bravo'), off('Echo'), off('Zulu')]));
      await userEvent.click(screen.getByRole('button', { name: 'Ausgeschaltete ausblenden' }));
      expect(await screen.findByText('1 Container ausgeblendet.')).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(/\S/);
      expect(patchContainer).toHaveBeenCalledTimes(2);
    });
  });

  describe('in „Mehrere auswählen“', () => {
    it('„Ausblenden“ hides the switched-off ones of the selection and says that the switched-on ones stay', async () => {
      vi.mocked(patchContainer).mockResolvedValue(containerItem('x'));
      renderArea(dockerArea([containerItem('Alpha'), off('Bravo'), off('Echo')]));
      await userEvent.click(screen.getByRole('button', { name: t.bulk.select }));
      await userEvent.click(screen.getByRole('checkbox', { name: t.bulk.pick('Alpha') }));
      await userEvent.click(screen.getByRole('checkbox', { name: t.bulk.pick('Bravo') }));
      await userEvent.click(screen.getByRole('button', { name: 'Ausblenden' }));
      await waitFor(() => expect(patchContainer).toHaveBeenCalledTimes(1));
      expect(patchContainer).toHaveBeenCalledWith('Bravo', { hidden: true });
      expect(await screen.findByText('1 Container ausgeblendet. Einer ist eingeschaltet und bleibt sichtbar.')).toBeInTheDocument();
    });

    it('only switched-on ones selected: nothing is sent, and the sentence says they stay', async () => {
      renderArea(dockerArea([containerItem('Alpha'), off('Bravo')]));
      await userEvent.click(screen.getByRole('button', { name: t.bulk.select }));
      await userEvent.click(screen.getByRole('checkbox', { name: t.bulk.pick('Alpha') }));
      await userEvent.click(screen.getByRole('button', { name: 'Ausblenden' }));
      expect(await screen.findByText(t.hiding.onlyOff)).toBeInTheDocument();
      expect(patchContainer).not.toHaveBeenCalled();
    });

    it('„Alle auswählen“ takes only what is in the list, not the folded group', async () => {
      renderArea(dockerArea([containerItem('Alpha'), off('Bravo'), off('Charlie', { hidden: true })]));
      await userEvent.click(screen.getByRole('button', { name: t.bulk.select }));
      await userEvent.click(screen.getByRole('checkbox', { name: t.bulk.selectAll }));
      expect(screen.getByText(t.bulk.selected(2))).toBeInTheDocument();
      // Unfolded, the hidden row has no tick either: it cannot be picked.
      await userEvent.click(screen.getByRole('button', { name: 'anzeigen' }));
      expect(screen.queryByRole('checkbox', { name: t.bulk.pick('Charlie') })).not.toBeInTheDocument();
      expect(screen.getByText(t.bulk.selected(2))).toBeInTheDocument();
    });
  });
});
