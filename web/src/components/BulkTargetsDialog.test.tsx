import type { BulkPlan, TargetView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, bulkEntries, getTargets } from '../api.ts';
import { errorText } from '../strings.ts';
import { containerItem } from '../test/docker-fixture.ts';
import { folderItem, targetExtras } from '../test/overview-fixture.ts';
import { BulkTargetsDialog } from './BulkTargetsDialog.tsx';
import { bulkEntriesOf } from './bulk.ts';

vi.mock('../api.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.ts')>()), bulkEntries: vi.fn(), getTargets: vi.fn() }));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const target = (id: string, name: string): TargetView => ({ id, name, kind: 'local', ...targetExtras('/x') }) as TargetView;
const onDone = vi.fn();
const onClose = vi.fn();
let client: QueryClient;

/** Three containers: Nextcloud and MariaDB tick the local disk, Plex has no row and counts with its preselected targets. */
const entries = () =>
  bulkEntriesOf('docker', [
    containerItem('Nextcloud', { targetIds: ['t1'] }),
    containerItem('MariaDB', { targetIds: ['t1', 't3'] }),
    containerItem('Plex', { targetIds: ['t1', 't2'] }, { configured: false }),
  ]);

function open() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <BulkTargetsDialog kind="docker" what="3 Container" entries={entries()} onDone={onDone} onClose={onClose} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getTargets).mockResolvedValue([target('t1', 'Lokale Platte'), target('t2', 'Storage Box'), target('t3', 'USB-Platte')]);
});
afterEach(() => {
  cleanup();
  client.clear();
});

describe('BulkTargetsDialog', () => {
  it('Ziele für 3 Container: per target how many have it already; a container without a row counts with its preselected targets', async () => {
    open();
    const dialog = await screen.findByRole('dialog', { name: 'Ziele für 3 Container' });
    expect(await within(dialog).findByRole('checkbox', { name: /Lokale Platte/ })).toHaveAccessibleName('Lokale Platte hat schon: 3 von 3');
    expect(within(dialog).getByRole('checkbox', { name: /Storage Box/ })).toHaveAccessibleName('Storage Box hat schon: 1 von 3');
    expect(within(dialog).getByRole('checkbox', { name: /USB-Platte/ })).toHaveAccessibleName('USB-Platte hat schon: 1 von 3');
    expect(within(dialog).getByRole('radio', { name: 'Diese Ziele dazunehmen' })).toBeChecked();
    expect(within(dialog).getByRole('radio', { name: 'Diese Ziele wegnehmen' })).not.toBeChecked();
  });

  it('without a tick it says Wähle mindestens ein Ziel. and sends nothing', async () => {
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Übernehmen' }));
    expect(screen.getByText('Wähle mindestens ein Ziel.')).toBeInTheDocument();
    expect(bulkEntries).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('Übernehmen sends add per changed entry in one request, and only for entries that lack the target', async () => {
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 2, unchanged: 1, skipped: [], working: false });
    open();
    await userEvent.click(await screen.findByRole('checkbox', { name: /Storage Box/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ changed: 2, unchanged: 1, skipped: [], working: false }));
    expect(bulkEntries).toHaveBeenCalledTimes(1);
    // Plex has Storage Box already: no change for it.
    expect(bulkEntries).toHaveBeenCalledWith({
      changes: [
        { entry: { kind: 'docker', name: 'Nextcloud' }, addTargetIds: ['t2'] },
        { entry: { kind: 'docker', name: 'MariaDB' }, addTargetIds: ['t2'] },
      ],
    });
  });

  it('wegnehmen sends remove for the entries that have the target', async () => {
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 2, unchanged: 1, skipped: [], working: false });
    open();
    await userEvent.click(await screen.findByRole('radio', { name: 'Diese Ziele wegnehmen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: /USB-Platte/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(bulkEntries).toHaveBeenCalledWith({ changes: [{ entry: { kind: 'docker', name: 'MariaDB' }, removeTargetIds: ['t3'] }] });
  });

  it('when nothing would change it sends nothing and says it was all so', async () => {
    open();
    await userEvent.click(await screen.findByRole('checkbox', { name: /Lokale Platte/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    expect(bulkEntries).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledWith({ changed: 0, unchanged: 3, skipped: [], working: false });
  });

  it('a question of the server comes in front, the dialog stays behind; Abbrechen changes nothing, the yes sends the fingerprint', async () => {
    const question = new ApiFailure(409, 'bulk_confirm');
    question.plan = {
      fingerprint: 'e'.repeat(64), holds: [], shutdowns: [], firstUploads: [], folderUploads: [], dropped: [{ targetName: 'USB-Platte', names: ['MariaDB'] }],
      firstCopies: [], skipped: [], changed: 1, unchanged: 0,
    } satisfies BulkPlan;
    vi.mocked(bulkEntries).mockRejectedValueOnce(question).mockRejectedValueOnce(question).mockResolvedValueOnce({ changed: 1, unchanged: 0, skipped: [], working: false });
    open();
    await userEvent.click(await screen.findByRole('radio', { name: 'Diese Ziele wegnehmen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: /USB-Platte/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    const asking = await screen.findAllByRole('dialog');
    expect(asking).toHaveLength(2);
    expect(screen.getByText(/USB-Platte fällt weg bei: MariaDB\./)).toBeInTheDocument();
    await userEvent.click(within(asking[1]!).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(onDone).not.toHaveBeenCalled();
    expect(bulkEntries).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    const second = (await screen.findAllByRole('dialog'))[1]!;
    await userEvent.click(within(second).getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(bulkEntries).toHaveBeenLastCalledWith({ changes: [{ entry: { kind: 'docker', name: 'MariaDB' }, removeTargetIds: ['t3'] }], confirm: 'e'.repeat(64) });
  });

  const OUTDATED = 'Inzwischen hat sich etwas geändert, deshalb geht diese Auswahl so nicht mehr. Es wurde nichts geändert. Wähle bitte neu aus.';
  const planOf = (): BulkPlan => ({
    fingerprint: 'e'.repeat(64), holds: [], shutdowns: [], firstUploads: [], folderUploads: [], dropped: [{ targetName: 'USB-Platte', names: ['MariaDB'] }],
    firstCopies: [], skipped: [], changed: 1, unchanged: 0,
  });

  it('400 on the call says the selection is out of date; 500 adds that nothing was changed', async () => {
    vi.mocked(bulkEntries).mockRejectedValueOnce(new ApiFailure(400, 'invalid_input')).mockRejectedValueOnce(new ApiFailure(500, 'internal_error'));
    open();
    await userEvent.click(await screen.findByRole('checkbox', { name: /USB-Platte/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(OUTDATED);
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(`${errorText('internal_error')} Es wurde nichts geändert.`));
  });

  it('400 on the yes closes the question; the sentence stands in the window Ziele …, which stays open', async () => {
    const question = new ApiFailure(409, 'bulk_confirm');
    question.plan = planOf();
    vi.mocked(bulkEntries).mockRejectedValueOnce(question).mockRejectedValueOnce(new ApiFailure(400, 'invalid_input'));
    open();
    await userEvent.click(await screen.findByRole('radio', { name: 'Diese Ziele wegnehmen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: /USB-Platte/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    const asking = await screen.findAllByRole('dialog');
    await userEvent.click(within(asking[1]!).getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(screen.getAllByRole('dialog')).toHaveLength(1));
    expect(screen.getByRole('alert')).toHaveTextContent(OUTDATED);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('names a folder the server prints by its id with the name of the page, in the question and in the result', async () => {
    const entriesOfFolders = bulkEntriesOf('folders', [folderItem({ id: 'f-7c0e', name: 'Fotos', targetIds: ['t1'] })]);
    const question = new ApiFailure(409, 'bulk_confirm');
    question.plan = { ...planOf(), dropped: [], skipped: [{ name: 'f-7c0e', reason: 'not_found' }] };
    vi.mocked(bulkEntries)
      .mockRejectedValueOnce(question)
      .mockResolvedValueOnce({ changed: 0, unchanged: 0, skipped: [{ name: 'f-7c0e', reason: 'not_found' }], working: false });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <BulkTargetsDialog kind="folders" what="1 Ordner" entries={entriesOfFolders} onDone={onDone} onClose={onClose} />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('checkbox', { name: /USB-Platte/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    const asking = await screen.findAllByRole('dialog');
    expect(within(asking[1]!).getByText('Nicht geändert: Fotos (gibt es nicht mehr).')).toBeInTheDocument();
    await userEvent.click(within(asking[1]!).getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ changed: 0, unchanged: 0, skipped: [{ name: 'Fotos', reason: 'not_found' }], working: false }));
  });

});
