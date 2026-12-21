import type { OverviewItem, OverviewPair } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, removeItem, removeItemWithBackups, type ClientErrorCode } from '../api.ts';
import { t } from '../strings.ts';
import { folderItem } from '../test/overview-fixture.ts';
import { RemoveFolderDialog } from './RemoveFolderDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  removeItem: vi.fn(),
  removeItemWithBackups: vi.fn(),
}));
const refresh = vi.fn();
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const KEEP_TEXT =
  'Die vorhandenen Backups bleiben im Ziel liegen. Du findest sie danach auf der Seite \u201eWiederherstellen\u201c im Reiter \u201eOrdner\u201c unter \u201eEntfernte Einträge \u2026\u201c und kannst dort Dateien zurückholen oder einzelne Stände löschen.';
const DELETE_TEXT =
  'Alle Stände dieses Ordners in Lokale Platte werden gelöscht. Das lässt sich nicht rückgängig machen. Den Speicherplatz gibt das Aufräumen frei; sofort geht es mit \u201eJetzt aufräumen\u201c unter \u201eEinstellungen\u201c.';
const NO_STATES = 'Von diesem Ordner liegen noch keine Stände in einem Ziel. Es gibt nichts zu löschen.';

/** A pair of the folder with a success in the target, as the server sends it. */
const pairIn = (name: string, lastSuccessAt: string | null = '2026-12-01T03:00:00.000Z'): OverviewPair => ({
  targetId: name, targetName: name, kind: 'local', state: lastSuccessAt === null ? 'waiting' : 'ok', lastSuccessAt, nextDueAt: null,
  overdueDays: null, upload: null, copiedFrom: null,
});

const item = folderItem({ id: 'i1', name: 'Dokumente', targetIds: ['Lokale Platte'], pairs: [pairIn('Lokale Platte')] });
const onClose = vi.fn();
const onRemoved = vi.fn();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderDialog(shown: OverviewItem = item, container = false, vm = false) {
  return render(<RemoveFolderDialog item={shown} {...(container ? { container: true } : {})} {...(vm ? { vm: true } : {})} onClose={onClose} onRemoved={onRemoved} />);
}

const dialog = () => within(screen.getByRole('dialog', { name: '\u201eDokumente\u201c entfernen?' }));

async function chooseDelete(): Promise<void> {
  await userEvent.click(dialog().getByRole('radio', { name: 'Backups löschen' }));
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('RemoveFolderDialog for a container', () => {
  it('names a container, not a folder, and does not promise the page of removed folders', async () => {
    renderDialog(folderItem({ id: 'c1', name: 'Dokumente', targetIds: ['Lokale Platte'], pairs: [pairIn('Lokale Platte')] }), true);
    expect(dialog().getByText('Der Container wird nicht mehr gesichert.')).toBeInTheDocument();
    expect(dialog().getByText('Die vorhandenen Backups bleiben im Ziel liegen. Du findest sie danach auf der Seite „Wiederherstellen“ im Reiter „Docker“ unter „Dateien eines entfernten Containers …“ und kannst dort Dateien zurückholen oder einzelne Stände löschen.')).toBeInTheDocument();
    await chooseDelete();
    expect(dialog().getByText(DELETE_TEXT.replace('dieses Ordners', 'dieses Containers'))).toBeInTheDocument();
    expect(dialog().getByText('Gib zur Bestätigung den Namen des Containers ein: Dokumente')).toBeInTheDocument();
    expect(dialog().getByLabelText('Name des Containers')).toBeInTheDocument();
  });

  it.each([
    ['target_unreachable', 'Das Ziel ist nicht erreichbar. Ist die Platte eingehängt? Der Container wurde nicht entfernt.'],
    ['target_timed_out', 'Das Ziel hat nicht rechtzeitig geantwortet. Prüf, ob die Platte eingehängt ist, und versuch es noch einmal. Der Container wurde nicht entfernt.'],
    ['backups_not_deleted', 'Die Backups ließen sich nicht vollständig löschen. Der Container wurde nicht entfernt. Versuch es noch einmal; im Log des Containers steht mehr.'],
    ['backups_partly_deleted', 'Die Backups ließen sich nicht in allen Zielen löschen. Der Container wurde nicht entfernt. Versuch es noch einmal; dann löscht die App den Rest.'],
  ])('words the refusal %s for a container', async (code, text) => {
    vi.mocked(removeItem).mockRejectedValue(new ApiFailure(409, code as ClientErrorCode));
    renderDialog(folderItem({ id: 'c1', name: 'Dokumente', targetIds: ['Lokale Platte'], pairs: [pairIn('Lokale Platte')] }), true);
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen' }));
    expect(await dialog().findByRole('alert')).toHaveTextContent(text);
  });

  it('says there is nothing to delete without states', () => {
    renderDialog(folderItem({ id: 'c1', name: 'Dokumente', targetIds: [], pairs: [] }), true);
    expect(dialog().getByText('Von diesem Container liegen noch keine Stände in einem Ziel. Es gibt nichts zu löschen.')).toBeInTheDocument();
  });
});

describe('RemoveFolderDialog', () => {
  it('keeps the backups unless asked otherwise', async () => {
    vi.mocked(removeItem).mockResolvedValue();
    renderDialog();
    expect(dialog().getByText('Der Ordner wird nicht mehr gesichert.')).toBeInTheDocument();
    expect(dialog().getByRole('radio', { name: 'Backups behalten' })).toBeChecked();
    expect(dialog().getByRole('radio', { name: 'Backups löschen' })).not.toBeChecked();
    expect(dialog().getByText(KEEP_TEXT)).toBeInTheDocument();
    expect(dialog().queryByText(DELETE_TEXT)).not.toBeInTheDocument();
    expect(dialog().queryByRole('textbox')).not.toBeInTheDocument();
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen' }));
    expect(removeItem).toHaveBeenCalledWith('i1');
    expect(removeItemWithBackups).not.toHaveBeenCalled();
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1));
  });

  it('paints its button red while the backups are to be deleted, orange while they stay (A6.5)', async () => {
    renderDialog();
    const keep = dialog().getByRole('button', { name: 'Entfernen' });
    expect(keep).toHaveClass('sb-btn', 'sb-btn-main');
    expect(keep).not.toHaveClass('sb-btn-danger');
    await chooseDelete();
    const remove = dialog().getByRole('button', { name: 'Entfernen und Backups löschen' });
    expect(remove).toHaveClass('sb-btn', 'sb-btn-danger');
    expect(remove).not.toHaveClass('sb-btn-main');
    await userEvent.click(dialog().getByRole('radio', { name: 'Backups behalten' }));
    expect(dialog().getByRole('button', { name: 'Entfernen' })).toHaveClass('sb-btn-main');
  });

  it('deletes the backups only after the name was typed', async () => {
    vi.mocked(removeItemWithBackups).mockResolvedValue({ removedStates: 3 });
    renderDialog();
    await chooseDelete();
    expect(dialog().getByText(DELETE_TEXT)).toBeInTheDocument();
    expect(dialog().queryByText(KEEP_TEXT)).not.toBeInTheDocument();
    expect(dialog().getByText('Gib zur Bestätigung den Namen des Ordners ein: Dokumente')).toBeInTheDocument();
    const submit = dialog().getByRole('button', { name: 'Entfernen und Backups löschen' });
    expect(dialog().queryByRole('button', { name: 'Entfernen' })).not.toBeInTheDocument();
    expect(submit).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(submit);
    expect(removeItemWithBackups).not.toHaveBeenCalled();

    const field = dialog().getByRole('textbox', { name: 'Name des Ordners' });
    await userEvent.type(field, 'dokumente');
    expect(submit).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(submit);
    expect(removeItemWithBackups).not.toHaveBeenCalled();

    await userEvent.clear(field);
    await userEvent.type(field, 'Dokumente');
    expect(submit).not.toHaveAttribute('aria-disabled');
    await userEvent.click(submit);
    expect(removeItemWithBackups).toHaveBeenCalledWith('i1', 'Dokumente');
    expect(removeItem).not.toHaveBeenCalled();
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1));
  });

  it('sends the typed name with Enter in the field', async () => {
    vi.mocked(removeItemWithBackups).mockResolvedValue({ removedStates: 1 });
    renderDialog();
    await chooseDelete();
    await userEvent.type(dialog().getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente{Enter}');
    expect(removeItemWithBackups).toHaveBeenCalledWith('i1', 'Dokumente');
  });

  it('says that it deletes, and locks both buttons meanwhile', async () => {
    const answer = deferred<{ removedStates: number }>();
    vi.mocked(removeItemWithBackups).mockReturnValue(answer.promise);
    renderDialog();
    await chooseDelete();
    await userEvent.type(dialog().getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente');
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' }));
    expect(dialog().getByText('Backups werden gelöscht … Das kann einige Minuten dauern.')).toBeInTheDocument();
    expect(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' })).toBeDisabled();
    expect(dialog().getByRole('button', { name: 'Abbrechen' })).toBeDisabled();
    expect(dialog().getByRole('radio', { name: 'Backups behalten' })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    answer.resolve({ removedStates: 1 });
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1));
  });

  it('shows why the backups were not deleted and stays open', async () => {
    vi.mocked(removeItemWithBackups).mockRejectedValue(new ApiFailure(409, 'target_unreachable'));
    renderDialog();
    await chooseDelete();
    await userEvent.type(dialog().getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente');
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' }));
    expect(await dialog().findByRole('alert')).toHaveTextContent(
      'Das Ziel ist nicht erreichbar. Ist die Platte eingehängt? Der Ordner wurde nicht entfernt.',
    );
    expect(onRemoved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // The choice and the name stay; it can be tried again.
    expect(dialog().getByRole('textbox', { name: 'Name des Ordners' })).toHaveValue('Dokumente');
    expect(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' })).toBeEnabled();
  });

  it('names the target that did not answer in time, says that nothing was deleted, and stays open', async () => {
    vi.mocked(removeItemWithBackups).mockRejectedValue(Object.assign(new ApiFailure(409, 'target_timed_out'), { targetName: 'Storage Box' }));
    renderDialog();
    await chooseDelete();
    await userEvent.type(dialog().getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente');
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' }));
    expect(await dialog().findByRole('alert')).toHaveTextContent(
      'Storage Box hat nicht rechtzeitig geantwortet. Die App hat nichts gelöscht. Versuch es später noch einmal.',
    );
    expect(onRemoved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog().getByRole('textbox', { name: 'Name des Ordners' })).toHaveValue('Dokumente');
    expect(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' })).toBeEnabled();
  });

  it('says that the target did not answer in time in general words when the server names none', async () => {
    vi.mocked(removeItemWithBackups).mockRejectedValue(new ApiFailure(409, 'target_timed_out'));
    renderDialog();
    await chooseDelete();
    await userEvent.type(dialog().getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente');
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' }));
    expect(await dialog().findByRole('alert')).toHaveTextContent(t.errors.codes.target_timed_out);
    expect(onRemoved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog().getByRole('textbox', { name: 'Name des Ordners' })).toHaveValue('Dokumente');
    expect(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' })).toBeEnabled();
  });

  it('counts an entry the server no longer knows as removed', async () => {
    vi.mocked(removeItemWithBackups).mockRejectedValue(new ApiFailure(404, 'not_found'));
    renderDialog();
    await chooseDelete();
    await userEvent.type(dialog().getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente');
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' }));
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1));
  });

  it('takes the name composed or decomposed, as the server does, but not in other case', async () => {
    vi.mocked(removeItemWithBackups).mockResolvedValue({ removedStates: 1 });
    render(
      <RemoveFolderDialog
        item={folderItem({ id: 'i2', name: 'Vertra\u0308ge', pairs: [pairIn('Lokale Platte')] })}
        onClose={onClose}
        onRemoved={onRemoved}
      />,
    );
    await userEvent.click(screen.getByRole('radio', { name: 'Backups löschen' }));
    const field = screen.getByRole('textbox', { name: 'Name des Ordners' });
    const submit = screen.getByRole('button', { name: 'Entfernen und Backups löschen' });
    await userEvent.type(field, 'vertr\u00e4ge');
    expect(submit).toHaveAttribute('aria-disabled', 'true');
    await userEvent.clear(field);
    await userEvent.type(field, 'Vertr\u00e4ge');
    expect(submit).not.toHaveAttribute('aria-disabled');
    await userEvent.click(submit);
    expect(removeItemWithBackups).toHaveBeenCalledWith('i2', 'Vertr\u00e4ge');
  });

  it('offers no deletion while the folder has no states anywhere', async () => {
    vi.mocked(removeItem).mockResolvedValue();
    // A pair that waits for its first backup holds nothing.
    renderDialog(folderItem({ id: 'i1', name: 'Dokumente', pairs: [pairIn('Lokale Platte', null)] }));
    expect(dialog().getByRole('radio', { name: 'Backups löschen' })).toBeDisabled();
    expect(dialog().getByText(NO_STATES)).toBeInTheDocument();
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen' }));
    expect(removeItem).toHaveBeenCalledWith('i1');
  });

  it('names every target the states lie in, those the folder no longer ticks too', async () => {
    renderDialog(
      folderItem({
        id: 'i1', name: 'Dokumente', pairs: [pairIn('Lokale Platte'), pairIn('Storage Box', null)],
        formerTargets: [{ targetId: 'alt', name: 'Alte Platte' }],
      }),
    );
    await chooseDelete();
    expect(dialog().getByText(/^Alle Stände dieses Ordners in Lokale Platte, Alte Platte werden gelöscht\./)).toBeInTheDocument();
    expect(dialog().queryByText(/Storage Box/)).not.toBeInTheDocument();
  });

  /** A target over the internet whose first upload of the folder was begun and is not complete: no finished state yet. */
  const uploadIn = (name: string): OverviewPair => ({
    targetId: name, targetName: name, kind: 'storagebox', state: 'first_upload_paused', lastSuccessAt: null, nextDueAt: null,
    overdueDays: null, upload: { doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, remainingSeconds: null, uploadLimitMbit: 20 }, copiedFrom: null,
  });

  // The server deletes in every target with a pair row of the folder, a begun first upload included.
  it('names a target with a begun first upload too, and says that it holds no finished state', async () => {
    renderDialog(folderItem({ id: 'i1', name: 'Dokumente', pairs: [pairIn('Lokale Platte'), uploadIn('Storage Box')] }));
    await chooseDelete();
    expect(
      dialog().getByText(
        /^Alle Stände dieses Ordners in Lokale Platte, Storage Box \(erstes Hochladen, noch kein fertiger Stand\) werden gelöscht\./,
      ),
    ).toBeInTheDocument();
  });

  it('offers the deletion when the only target holds a begun first upload', async () => {
    vi.mocked(removeItemWithBackups).mockResolvedValue({ removedStates: 0 });
    renderDialog(folderItem({ id: 'i1', name: 'Dokumente', pairs: [uploadIn('Storage Box')] }));
    expect(dialog().getByRole('radio', { name: 'Backups löschen' })).toBeEnabled();
    expect(dialog().queryByText(NO_STATES)).not.toBeInTheDocument();
    await chooseDelete();
    expect(
      dialog().getByText(/^Alle Stände dieses Ordners in Storage Box \(erstes Hochladen, noch kein fertiger Stand\) werden gelöscht\./),
    ).toBeInTheDocument();
    await userEvent.type(dialog().getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente');
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' }));
    expect(removeItemWithBackups).toHaveBeenCalledWith('i1', 'Dokumente');
  });

  it('names the target that is missing, and that nothing was deleted', async () => {
    vi.mocked(removeItemWithBackups).mockRejectedValue(Object.assign(new ApiFailure(409, 'target_unreachable'), { targetName: 'Storage Box' }));
    renderDialog();
    await chooseDelete();
    await userEvent.type(dialog().getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente');
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' }));
    expect(await dialog().findByRole('alert')).toHaveTextContent('Storage Box ist gerade nicht erreichbar. Die App hat nichts gelöscht. Versuch es später noch einmal.');
    expect(onRemoved).not.toHaveBeenCalled();
    expect(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' })).toBeEnabled();
  });

  it('names where it deleted and where not', async () => {
    vi.mocked(removeItemWithBackups).mockRejectedValue(
      Object.assign(new ApiFailure(500, 'backups_partly_deleted'), { deletedIn: ['Lokale Platte', 'Alte Platte'], notDeletedIn: ['Storage Box'] }),
    );
    renderDialog();
    await chooseDelete();
    await userEvent.type(dialog().getByRole('textbox', { name: 'Name des Ordners' }), 'Dokumente');
    await userEvent.click(dialog().getByRole('button', { name: 'Entfernen und Backups löschen' }));
    expect(await dialog().findByRole('alert')).toHaveTextContent(
      'Gelöscht in: Lokale Platte, Alte Platte. Nicht gelöscht in: Storage Box. Der Ordner wurde nicht entfernt. Versuch es noch einmal; dann löscht die App den Rest.',
    );
    expect(onRemoved).not.toHaveBeenCalled();
  });
});

describe('RemoveFolderDialog for a VM', () => {
  it('names a VM, not a folder or a container', async () => {
    renderDialog(item, false, true);
    const texts = t.overview.removingVm;
    const vmDialog = within(screen.getByRole('dialog'));
    expect(vmDialog.getByText(texts.removeText)).toBeInTheDocument();
    expect(vmDialog.getByText(texts.keepText)).toBeInTheDocument();
    await userEvent.click(vmDialog.getByRole('radio', { name: /löschen/i }));
    expect(vmDialog.getByText(texts.deleteTextTargets('Lokale Platte'))).toBeInTheDocument();
    expect(vmDialog.getByText(texts.typeName('Dokumente'))).toBeInTheDocument();
    expect(vmDialog.getByRole('textbox', { name: 'Name der VM' })).toBeInTheDocument();
  });

  it('words a refusal for a VM', async () => {
    vi.mocked(removeItemWithBackups).mockRejectedValue(new ApiFailure(500, 'backups_not_deleted'));
    renderDialog(item, false, true);
    const vmDialog = within(screen.getByRole('dialog'));
    await userEvent.click(vmDialog.getByRole('radio', { name: /löschen/i }));
    await userEvent.type(vmDialog.getByRole('textbox', { name: 'Name der VM' }), 'Dokumente');
    await userEvent.click(vmDialog.getByRole('button', { name: 'Entfernen und Backups löschen' }));
    expect(await vmDialog.findByRole('alert')).toHaveTextContent(t.overview.removingVm.failures.backups_not_deleted as string);
  });
});
