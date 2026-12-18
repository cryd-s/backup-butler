import type { BulkPlan, Overview, OverviewArea } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, bulkEntries, getOverview } from '../api.ts';
import { errorText, t } from '../strings.ts';
import { containerItem, dockerArea } from '../test/docker-fixture.ts';
import { demoFixture, folderItem, vmArea, vmItem } from '../test/overview-fixture.ts';
import { TargetEntriesDialog, hasEntriesToOffer } from './TargetEntriesDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.ts')>()), bulkEntries: vi.fn(), getOverview: vi.fn() }));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const onClose = vi.fn();
let client: QueryClient;
const target = { id: 't2', name: 'Storage Box' };

const foldersArea: OverviewArea = {
  kind: 'folders', targets: [], sameTargets: true, defaultTargetIds: [],
  items: [
    folderItem({ id: 'f1', name: 'Dokumente', targetIds: ['t1', 't2'] }),
    folderItem({ id: 'f2', name: 'Fotos', targetIds: ['t1'] }),
    folderItem({ id: 'f3', name: 'Musik', enabled: false, targetIds: ['t1'] }),
  ],
};

/** Folders, 3 containers (Plex is off), 2 VMs (one off, one made only for a while). */
const overview = (): Overview => ({
  ...demoFixture,
  areas: [
    foldersArea,
    dockerArea([
      containerItem('Nextcloud', { targetIds: ['t1', 't2'] }),
      containerItem('MariaDB', { targetIds: ['t1', 't2'] }),
      containerItem('Plex', { enabled: false, targetIds: ['t1'] }),
      containerItem('unraid-backup', { targetIds: ['t1'] }, { own: true }),
    ]),
    vmArea({ items: [vmItem({ name: 'Windows 11', targetIds: ['t1'] }), vmItem({ name: 'Ubuntu', enabled: false }), vmItem({ name: 'Kurz', vm: { persistent: false } })] }),
  ],
});

function open(shown?: Overview) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TargetEntriesDialog target={target} {...(shown === undefined ? {} : { overview: shown })} onClose={onClose} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  cleanup();
  client.clear();
});

describe('TargetEntriesDialog', () => {
  it('Was soll nach Storage Box?: the groups with their counts, only switched-on containers and VMs, and the note', async () => {
    open(overview());
    const dialog = screen.getByRole('dialog', { name: 'Was soll nach Storage Box?' });
    expect(within(dialog).getByText('Hake an, was in dieses Ziel gesichert werden soll. Was schon dorthin geht, ist angehakt.')).toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox', { name: 'Alle Ordner (3)' })).toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox', { name: 'Alle Container (2)' })).toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox', { name: 'Alle VMs (1)' })).toBeInTheDocument();
    expect(within(dialog).getByText(/^Ausgeschaltete Container und VMs stehen hier nicht\./)).toBeInTheDocument();
    // Folders one by one: all of them, the switched-off one marked.
    const buttons = within(dialog).getAllByRole('button', { name: /^einzeln/ });
    await userEvent.click(buttons[0]!);
    expect(buttons[0]).toHaveAttribute('aria-expanded', 'true');
    expect(within(dialog).getByRole('checkbox', { name: 'Dokumente' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'Fotos' })).not.toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'Musik (aus)' })).not.toBeChecked();
    // Containers: not Plex (off), not „diese App“; VMs: not the off one, not the one made for a while.
    await userEvent.click(buttons[1]!);
    await userEvent.click(buttons[2]!);
    expect(within(dialog).queryByRole('checkbox', { name: /Plex/ })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox', { name: /unraid-backup/ })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox', { name: /Ubuntu/ })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox', { name: /Kurz/ })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox', { name: 'Windows 11' })).not.toBeChecked();
  });

  it('a group box is mixed when some are ticked; a click ticks all, the next none', async () => {
    open(overview());
    const folders = screen.getByRole('checkbox', { name: 'Alle Ordner (3)' }) as HTMLInputElement;
    expect(folders).toHaveAttribute('aria-checked', 'mixed');
    expect(folders.indeterminate).toBe(true);
    const containers = screen.getByRole('checkbox', { name: 'Alle Container (2)' });
    expect(containers).toBeChecked();
    expect(containers).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(folders);
    expect(folders).toBeChecked();
    expect(folders).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(folders);
    expect(folders).not.toBeChecked();
    expect(folders).toHaveAttribute('aria-checked', 'false');
  });

  it('Übernehmen sends add and remove only, never enabled (E9-16); Fotos and Musik are added, Nextcloud is taken away', async () => {
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 3, unchanged: 0, skipped: [], working: false });
    open(overview());
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alle Ordner (3)' }));
    const buttons = screen.getAllByRole('button', { name: /^einzeln/ });
    await userEvent.click(buttons[1]!);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Nextcloud' }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('3 Einträge geändert.'));
    expect(bulkEntries).toHaveBeenCalledTimes(1);
    expect(bulkEntries).toHaveBeenCalledWith({
      changes: [
        { entry: { kind: 'folders', id: 'f2' }, addTargetIds: ['t2'] },
        { entry: { kind: 'folders', id: 'f3' }, addTargetIds: ['t2'] },
        { entry: { kind: 'docker', name: 'Nextcloud' }, removeTargetIds: ['t2'] },
      ],
    });
    const sent = JSON.stringify(vi.mocked(bulkEntries).mock.calls[0]);
    expect(sent).not.toContain('enabled');
    // The window has done its work: only „Fertig“ is left, and it closes.
    await userEvent.click(screen.getByRole('button', { name: 'Fertig' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Später closes without a change; Übernehmen without a change sends nothing', async () => {
    open(overview());
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    expect(bulkEntries).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Es war schon alles so.');
    cleanup();
    open(overview());
    await userEvent.click(screen.getByRole('button', { name: 'Später' }));
    expect(onClose).toHaveBeenCalled();
    expect(bulkEntries).not.toHaveBeenCalled();
  });

  it('a question of the server stands in front; Abbrechen leaves everything, the yes sends the fingerprint', async () => {
    const question = new ApiFailure(409, 'bulk_confirm');
    question.plan = {
      fingerprint: '9'.repeat(64), holds: [], shutdowns: [], firstUploads: [], folderUploads: [{ targetName: 'Storage Box', names: ['Fotos'], sizeBytes: null, uploadLimitMbit: null, measuredBytesPerSecond: null }],
      dropped: [], firstCopies: [], skipped: [], changed: 1, unchanged: 0,
    };
    vi.mocked(bulkEntries).mockRejectedValueOnce(question).mockRejectedValueOnce(question).mockResolvedValueOnce({ changed: 1, unchanged: 0, skipped: [], working: false });
    open(overview());
    await userEvent.click(screen.getAllByRole('button', { name: /^einzeln/ })[0]!);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Fotos' }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    const dialogs = await screen.findAllByRole('dialog');
    expect(dialogs).toHaveLength(2);
    expect(within(dialogs[1]!).getByText(/^Das erste Backup lädt Fotos ganz zu Storage Box hoch\./)).toBeInTheDocument();
    await userEvent.click(within(dialogs[1]!).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: 'Fotos' })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await userEvent.click(within((await screen.findAllByRole('dialog'))[1]!).getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 Eintrag geändert.'));
    expect(bulkEntries).toHaveBeenLastCalledWith({ changes: [{ entry: { kind: 'folders', id: 'f2' }, addTargetIds: ['t2'] }], confirm: '9'.repeat(64) });
  });

  it('without an overview given it asks for one and begins from what it finds, not from an older one in the cache', async () => {
    vi.mocked(getOverview).mockResolvedValue(overview());
    open();
    client.setQueryData(['overview'], { ...overview(), areas: [] });
    expect(screen.getByText(t.common.loading)).toBeInTheDocument();
    expect(await screen.findByRole('checkbox', { name: 'Alle Ordner (3)' })).toBeInTheDocument();
  });

  it('knows whether there is anything to offer', () => {
    expect(hasEntriesToOffer(overview())).toBe(true);
    expect(hasEntriesToOffer({ ...overview(), areas: [{ ...foldersArea, items: [] }, dockerArea([containerItem('Plex', { enabled: false })])] })).toBe(false);
  });

  const OUTDATED = 'Inzwischen hat sich etwas geändert, deshalb geht diese Auswahl so nicht mehr. Es wurde nichts geändert. Wähle bitte neu aus.';
  const askFor = (skipped: BulkPlan['skipped'] = []): ApiFailure => {
    const question = new ApiFailure(409, 'bulk_confirm');
    question.plan = {
      fingerprint: '8'.repeat(64), holds: [], shutdowns: [], firstUploads: [], folderUploads: [], dropped: [], firstCopies: [], skipped, changed: 1, unchanged: 0,
    };
    return question;
  };
  const tickFotos = async () => {
    open(overview());
    await userEvent.click(screen.getAllByRole('button', { name: /^einzeln/ })[0]!);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Fotos' }));
  };

  it('400 on the call says the selection is out of date, 500 adds that nothing was changed, no answer says only the general sentence', async () => {
    vi.mocked(bulkEntries)
      .mockRejectedValueOnce(new ApiFailure(400, 'invalid_input'))
      .mockRejectedValueOnce(new ApiFailure(500, 'internal_error'))
      .mockRejectedValueOnce(new ApiFailure(0, 'unknown'));
    await tickFotos();
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(OUTDATED);
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(`${errorText('internal_error')} Es wurde nichts geändert.`));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(errorText('unknown')));
  });

  it('400 on the yes closes the question and shows the sentence in this window', async () => {
    vi.mocked(bulkEntries).mockRejectedValueOnce(askFor()).mockRejectedValueOnce(new ApiFailure(400, 'invalid_input'));
    await tickFotos();
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    const dialogs = await screen.findAllByRole('dialog');
    await userEvent.click(within(dialogs[1]!).getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(screen.getAllByRole('dialog')).toHaveLength(1));
    expect(screen.getByRole('alert')).toHaveTextContent(OUTDATED);
  });

  it('names a folder the server prints by its id with the name of the page, in the question and in the result', async () => {
    vi.mocked(bulkEntries)
      .mockRejectedValueOnce(askFor([{ name: 'f2', reason: 'not_found' }]))
      .mockResolvedValueOnce({ changed: 0, unchanged: 0, skipped: [{ name: 'f2', reason: 'not_found' }], working: false });
    await tickFotos();
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    const dialogs = await screen.findAllByRole('dialog');
    expect(within(dialogs[1]!).getByText('Nicht geändert: Fotos (gibt es nicht mehr).')).toBeInTheDocument();
    await userEvent.click(within(dialogs[1]!).getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Nicht geändert: Fotos (gibt es nicht mehr).'));
  });

  it('says that only the targets all switched-on entries share are ticked for a new one', async () => {
    open(overview());
    expect(
      await screen.findByText('Ausgeschaltete Container und VMs stehen hier nicht. Schaltest du einen neuen in der Übersicht ein, sind die Ziele schon angehakt, die alle eingeschalteten gemeinsam haben.'),
    ).toBeInTheDocument();
  });

});
