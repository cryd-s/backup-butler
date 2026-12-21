import type { BulkPlan, OverviewArea } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, bulkEntries, getTargets } from '../api.ts';
import { errorText } from '../strings.ts';
import { containerItem, dockerArea } from '../test/docker-fixture.ts';
import { fixtureNow } from '../test/overview-fixture.ts';
import { rememberSectionsOpen } from '../test/sections.ts';
import { DockerArea } from './DockerArea.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  bulkEntries: vi.fn(),
  getTargets: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

let client: QueryClient;

const view = (area: OverviewArea) => (
  <QueryClientProvider client={client}>
    <MemoryRouter>
      <DockerArea area={area} now={fixtureNow} />
    </MemoryRouter>
  </QueryClientProvider>
);

function renderArea(area: OverviewArea) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(view(area));
}

const plan = (partial: Partial<BulkPlan>): BulkPlan => ({
  fingerprint: 'a'.repeat(64), holds: [], shutdowns: [], firstUploads: [], folderUploads: [], dropped: [], firstCopies: [], skipped: [], changed: 0, unchanged: 0, ...partial,
});

function asked(partial: Partial<BulkPlan>): ApiFailure {
  const failure = new ApiFailure(409, 'bulk_confirm');
  failure.plan = plan(partial);
  return failure;
}

const threeContainers = () =>
  dockerArea([
    containerItem('Nextcloud'),
    containerItem('MariaDB'),
    containerItem('Plex', { enabled: false }),
    containerItem('unraid-backup', {}, { own: true }),
    containerItem('Alt', {}, { state: 'gone' }),
  ]);

const start = () => userEvent.click(screen.getByRole('button', { name: 'Mehrere auswählen' }));

beforeEach(() => {
  vi.resetAllMocks();
  rememberSectionsOpen();
  vi.mocked(getTargets).mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  client.clear();
});

describe('BulkBar in an area', () => {
  it('offers „Entfernen …“ for folders only: the bar of the containers has none', async () => {
    renderArea(threeContainers());
    await start();
    await userEvent.click(screen.getByRole('checkbox', { name: 'MariaDB auswählen' }));
    expect(screen.getByRole('button', { name: 'Ziele \u2026' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Entfernen \u2026' })).not.toBeInTheDocument();
  });

  it('Mehrere auswählen stands above the list; a tick before each pickable entry and none at diese App or under Nicht mehr vorhanden (E9-14)', async () => {
    renderArea(threeContainers());
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await start();
    expect(screen.queryByRole('button', { name: 'Mehrere auswählen' })).not.toBeInTheDocument();
    const names = screen.getAllByRole('checkbox').map((box) => box.getAttribute('aria-label'));
    expect(names).toEqual([null, 'MariaDB auswählen', 'Nextcloud auswählen', 'Plex auswählen']);
    expect(screen.queryByRole('checkbox', { name: 'unraid-backup auswählen' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Alt auswählen' })).not.toBeInTheDocument();
    // The bar is above the list.
    const bar = screen.getByRole('checkbox', { name: 'Alle auswählen' });
    const list = screen.getByRole('list', { name: 'Docker' });
    expect(bar.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('while selecting each list has as many list items as entries, the tick inside the item of its entry; none at diese App or Nicht mehr vorhanden, which keep the room', async () => {
    renderArea(threeContainers());
    const count = () => screen.getAllByRole('listitem').filter((item) => item.classList.contains('it')).length;
    expect(count()).toBe(5);
    await start();
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    const item = (name: string) => screen.getAllByRole('listitem').find((li) => li.querySelector('.it-name')?.textContent === name)!;
    for (const name of ['Nextcloud', 'MariaDB', 'Plex']) expect(within(item(name)).getByRole('checkbox', { name: `${name} auswählen` })).toBeInTheDocument();
    for (const name of ['unraid-backup', 'Alt']) {
      expect(within(item(name)).queryByRole('checkbox')).not.toBeInTheDocument();
      expect(item(name).querySelector('.it-lead')).toHaveAttribute('aria-hidden', 'true');
    }
    // The tick comes before the name in the keyboard order.
    const tick = within(item('Nextcloud')).getByRole('checkbox');
    const name = within(item('Nextcloud')).getByRole('button', { name: 'Nextcloud' });
    expect(tick.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    tick.focus();
    await userEvent.keyboard(' ');
    expect(tick).toBeChecked();
  });

  it('no button while Docker does not answer and the list is missing', () => {
    renderArea(dockerArea([], { access: 'no_socket' }));
    expect(screen.queryByRole('button', { name: 'Mehrere auswählen' })).not.toBeInTheDocument();
  });

  it('no button in an area without a pickable entry', () => {
    renderArea(dockerArea([containerItem('unraid-backup', {}, { own: true })]));
    expect(screen.queryByRole('button', { name: 'Mehrere auswählen' })).not.toBeInTheDocument();
  });

  it('Alle auswählen picks every pickable entry, a second click none; the count follows', async () => {
    renderArea(threeContainers());
    await start();
    expect(screen.getByText('0 ausgewählt')).toBeInTheDocument();
    const all = screen.getByRole('checkbox', { name: 'Alle auswählen' });
    await userEvent.click(all);
    expect(screen.getByText('3 ausgewählt')).toBeInTheDocument();
    for (const name of ['MariaDB', 'Nextcloud', 'Plex']) expect(screen.getByRole('checkbox', { name: `${name} auswählen` })).toBeChecked();
    await userEvent.click(all);
    expect(screen.getByText('0 ausgewählt')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Plex auswählen' }));
    expect(screen.getByText('1 ausgewählt')).toBeInTheDocument();
    // Some, not all: the box of all is mixed, not ticked.
    expect((all as HTMLInputElement).indeterminate).toBe(true);
    expect(all).not.toBeChecked();
  });

  it('without a selection Einschalten, Ausschalten and Ziele … are aria-disabled and focusable and send nothing', async () => {
    renderArea(threeContainers());
    await start();
    for (const name of ['Einschalten', 'Ausschalten', 'Ziele …']) {
      const button = screen.getByRole('button', { name });
      expect(button).toHaveAttribute('aria-disabled', 'true');
      button.focus();
      expect(button).toHaveFocus();
      await userEvent.click(button);
    }
    expect(bulkEntries).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Plex auswählen' }));
    expect(screen.getByRole('button', { name: 'Einschalten' })).not.toHaveAttribute('aria-disabled');
  });

  it('the selection survives a reload of the overview, held by name; Fertig leaves it', async () => {
    const { rerender } = renderArea(threeContainers());
    await start();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Nextcloud auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Plex auswählen' }));
    // After the reload Nextcloud has a new id and sorts elsewhere; Plex is gone from the list.
    rerender(view(dockerArea([containerItem('Nextcloud', { id: 'c-neu' }), containerItem('MariaDB')])));
    expect(screen.getByRole('checkbox', { name: 'Nextcloud auswählen' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'MariaDB auswählen' })).not.toBeChecked();
    expect(screen.getByText('1 ausgewählt')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Fertig' }));
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await start();
    expect(screen.getByText('0 ausgewählt')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Nextcloud auswählen' })).not.toBeChecked();
  });

  it('Ausschalten sends at once and never asks (E9-13); the status says 5 Einträge geändert.', async () => {
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 5, unchanged: 0, skipped: [], working: false });
    renderArea(threeContainers());
    await start();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ausschalten' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('5 Einträge geändert.'));
    expect(bulkEntries).toHaveBeenCalledTimes(1);
    expect(bulkEntries).toHaveBeenCalledWith({
      changes: [
        { entry: { kind: 'docker', name: 'Nextcloud' }, enabled: false },
        { entry: { kind: 'docker', name: 'MariaDB' }, enabled: false },
        { entry: { kind: 'docker', name: 'Plex' }, enabled: false },
      ],
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('a failure stands under the bar and nothing is shown as done', async () => {
    vi.mocked(bulkEntries).mockRejectedValue(new ApiFailure(500, 'internal_error'));
    renderArea(threeContainers());
    await start();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Plex auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });
});

describe('Einschalten asks once for everything', () => {
  it('shows what is stopped, Abbrechen sends nothing more, and the yes sends the fingerprint as confirm', async () => {
    const question = asked({
      fingerprint: 'b'.repeat(64),
      holds: [{ targetName: 'Lokale Platte', names: ['MariaDB', 'Nextcloud'], with: [] }],
      skipped: [{ name: 'Sonarr', reason: 'docker_unreachable' }],
    });
    vi.mocked(bulkEntries).mockRejectedValueOnce(question);
    renderArea(threeContainers());
    await start();
    await userEvent.click(screen.getByRole('checkbox', { name: 'MariaDB auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Nextcloud auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    const dialog = await screen.findByRole('dialog', { name: '2 Container einschalten' });
    expect(within(dialog).getByText('Für das Backup nach Lokale Platte hält die App diese Container kurz an und startet sie danach wieder: MariaDB und Nextcloud.')).toBeInTheDocument();
    expect(within(dialog).getByText('Nicht geändert: Sonarr (Docker antwortet gerade nicht).')).toBeInTheDocument();
    // „Nein“: nothing is sent, nothing changes.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(bulkEntries).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(screen.getByText('2 ausgewählt')).toBeInTheDocument();

    // Once more, and the yes.
    vi.mocked(bulkEntries).mockRejectedValueOnce(question).mockResolvedValueOnce({ changed: 7, unchanged: 0, skipped: [], working: true });
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    await userEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Einschalten' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(bulkEntries).toHaveBeenLastCalledWith({
      changes: [
        { entry: { kind: 'docker', name: 'Nextcloud' }, enabled: true },
        { entry: { kind: 'docker', name: 'MariaDB' }, enabled: true },
      ],
      confirm: 'b'.repeat(64),
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      '7 Einträge geändert. Ein Backup läuft gerade. Was du eingeschaltet oder dazugenommen hast, gilt ab dem nächsten Backup. Was du ausgeschaltet hast, lässt schon das laufende aus, wenn es noch nicht dran war. Einen Ordner kann das laufende Backup noch einmal in ein Ziel sichern, das du ihm weggenommen hast.',
    );
  });

  it('a new question after the yes (something changed meanwhile) replaces the lines and writes nothing', async () => {
    vi.mocked(bulkEntries)
      .mockRejectedValueOnce(asked({ fingerprint: '1'.repeat(64), holds: [{ targetName: 'Lokale Platte', names: ['Nextcloud'], with: [] }] }))
      .mockRejectedValueOnce(asked({ fingerprint: '2'.repeat(64), holds: [{ targetName: 'Storage Box', names: ['Nextcloud'], with: ['MariaDB'] }] }))
      .mockResolvedValueOnce({ changed: 1, unchanged: 0, skipped: [], working: false });
    renderArea(threeContainers());
    await start();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Nextcloud auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    const dialog = await screen.findByRole('dialog', { name: '1 Container einschalten' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Einschalten' }));
    expect(await within(dialog).findByText(/Storage Box hält die App diesen Container kurz an/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/Lokale Platte/)).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Einschalten' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(bulkEntries).toHaveBeenLastCalledWith(expect.objectContaining({ confirm: '2'.repeat(64) }));
    expect(screen.getByRole('status')).toHaveTextContent('1 Eintrag geändert.');
  });

  it('the question can be answered with the keyboard and takes the focus back to its button after a failure', async () => {
    vi.mocked(bulkEntries)
      .mockRejectedValueOnce(asked({ holds: [{ targetName: 'Lokale Platte', names: ['Nextcloud'], with: [] }] }))
      .mockRejectedValueOnce(new ApiFailure(500, 'internal_error'));
    renderArea(threeContainers());
    await start();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Nextcloud auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    const dialog = await screen.findByRole('dialog');
    const yes = within(dialog).getByRole('button', { name: 'Einschalten' });
    yes.focus();
    await userEvent.keyboard('{Enter}');
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(yes).toHaveFocus());
    // Esc closes it and changes nothing.
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('BulkBar after an error and when the list runs empty', () => {
  const OUTDATED = 'Inzwischen hat sich etwas geändert, deshalb geht diese Auswahl so nicht mehr. Es wurde nichts geändert. Wähle bitte neu aus.';
  const pickPlex = async () => {
    await start();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Plex auswählen' }));
  };

  it('400 invalid_input says the selection is out of date instead of the general sentence', async () => {
    vi.mocked(bulkEntries).mockRejectedValue(new ApiFailure(400, 'invalid_input'));
    renderArea(threeContainers());
    await pickPlex();
    await userEvent.click(screen.getByRole('button', { name: 'Ausschalten' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(OUTDATED);
    expect(screen.queryByText('Bitte prüfe deine Eingaben.')).not.toBeInTheDocument();
  });

  it('500 says the general sentence and then that nothing was changed; no answer says only the general sentence', async () => {
    vi.mocked(bulkEntries).mockRejectedValueOnce(new ApiFailure(500, 'internal_error')).mockRejectedValueOnce(new ApiFailure(0, 'unknown'));
    renderArea(threeContainers());
    await pickPlex();
    await userEvent.click(screen.getByRole('button', { name: 'Ausschalten' }));
    expect((await screen.findByRole('alert')).textContent).toBe(`${errorText('internal_error')} Es wurde nichts geändert.`);
    await userEvent.click(screen.getByRole('button', { name: 'Ausschalten' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(errorText('unknown')));
  });

  it('400 on the yes closes the open question and shows the sentence under the bar', async () => {
    vi.mocked(bulkEntries)
      .mockRejectedValueOnce(asked({ holds: [{ targetName: 'Lokale Platte', names: ['Plex'], with: [] }] }))
      .mockRejectedValueOnce(new ApiFailure(400, 'invalid_input'));
    renderArea(threeContainers());
    await pickPlex();
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Einschalten' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(OUTDATED);
  });

  it('the question stays open while its area has no pickable entry any more; the buttons of the bar go', async () => {
    vi.mocked(bulkEntries).mockRejectedValueOnce(asked({ holds: [{ targetName: 'Lokale Platte', names: ['Plex'], with: [] }] }));
    const { rerender } = renderArea(threeContainers());
    await pickPlex();
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    const dialog = await screen.findByRole('dialog', { name: '1 Container einschalten' });
    rerender(view(dockerArea([], { access: 'no_socket' })));
    expect(screen.getByRole('dialog', { name: '1 Container einschalten' })).toBe(dialog);
    expect(within(dialog).getByText(/Lokale Platte/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ausschalten' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mehrere auswählen' })).not.toBeInTheDocument();
  });

  it('the sentence of the result stays while the list is empty; with nothing to show the bar is gone', async () => {
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 1, unchanged: 0, skipped: [], working: false });
    const { rerender } = renderArea(threeContainers());
    await pickPlex();
    await userEvent.click(screen.getByRole('button', { name: 'Ausschalten' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 Eintrag geändert.'));
    rerender(view(dockerArea([], { access: 'no_socket' })));
    expect(screen.getByRole('status')).toHaveTextContent('1 Eintrag geändert.');
    expect(screen.queryByRole('button', { name: 'Ausschalten' })).not.toBeInTheDocument();
  });

  it('the window Ziele … stays open with its title while the list runs empty', async () => {
    const { rerender } = renderArea(threeContainers());
    await pickPlex();
    await userEvent.click(screen.getByRole('button', { name: 'Ziele …' }));
    const dialog = await screen.findByRole('dialog', { name: 'Ziele für 1 Container' });
    rerender(view(dockerArea([], { access: 'no_socket' })));
    expect(screen.getByRole('dialog', { name: 'Ziele für 1 Container' })).toBe(dialog);
  });
});
