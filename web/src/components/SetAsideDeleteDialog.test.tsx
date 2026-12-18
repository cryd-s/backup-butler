import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, deleteSetAside } from '../api.ts';
import { t } from '../strings.ts';
import { setAsideView } from '../test/docker-fixture.ts';
import { SetAsideDeleteDialog } from './SetAsideDeleteDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  deleteSetAside: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const onClose = vi.fn();
const onDone = vi.fn();

function renderDialog() {
  return render(
    <SetAsideDeleteDialog
      view={setAsideView()}
      confirmName="Nextcloud"
      prompt={t.docker.whole.deleteAsideConfirm('Nextcloud')}
      onClose={onClose}
      onDone={onDone}
    />,
  );
}

const button = () => screen.getByRole('button', { name: 'Löschen' });

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(cleanup);

describe('SetAsideDeleteDialog', () => {
  it('asks for the name, puts focus in the field and not on Löschen', () => {
    renderDialog();
    expect(screen.getByText('Gib zur Bestätigung den Namen des Containers ein: Nextcloud')).toBeInTheDocument();
    expect(screen.getByLabelText('Name des Containers')).toHaveFocus();
  });

  it('deletes with the delete button, never the main one (design A6.5)', () => {
    renderDialog();
    expect(button()).toHaveClass('sb-btn', 'sb-btn-danger');
    expect(button()).not.toHaveClass('sb-btn-main');
  });

  it('a wrong name keeps the button locked, and Enter and a click send nothing', async () => {
    renderDialog();
    await userEvent.type(screen.getByLabelText('Name des Containers'), 'nextcloud{Enter}');
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button());
    expect(deleteSetAside).not.toHaveBeenCalled();
  });

  it('the exact name unlocks it and sends the id with the name', async () => {
    vi.mocked(deleteSetAside).mockResolvedValue();
    renderDialog();
    await userEvent.type(screen.getByLabelText('Name des Containers'), 'Nextcloud');
    expect(button()).not.toHaveAttribute('aria-disabled');
    await userEvent.click(button());
    expect(deleteSetAside).toHaveBeenCalledWith('aside-1', 'Nextcloud');
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('Enter in the field sends once the name is right', async () => {
    vi.mocked(deleteSetAside).mockResolvedValue();
    renderDialog();
    await userEvent.type(screen.getByLabelText('Name des Containers'), 'Nextcloud{Enter}');
    expect(deleteSetAside).toHaveBeenCalledTimes(1);
  });

  it('a refusal stands in the dialog, which stays open; a line that is gone counts as done', async () => {
    vi.mocked(deleteSetAside).mockRejectedValueOnce(new ApiFailure(500, 'unknown'));
    renderDialog();
    await userEvent.type(screen.getByLabelText('Name des Containers'), 'Nextcloud');
    await userEvent.click(button());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    vi.mocked(deleteSetAside).mockRejectedValueOnce(new ApiFailure(404, 'not_found'));
    await userEvent.click(button());
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('says above the field that the delete is final (M2)', () => {
    renderDialog();
    const final = screen.getByText('Der Ordner wird endgültig gelöscht. Das lässt sich nicht rückgängig machen.');
    const field = screen.getByLabelText('Name des Containers');
    expect(final.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a folder the app may not delete gets its own sentence, not one of a restore (M2)', async () => {
    vi.mocked(deleteSetAside).mockRejectedValue(new ApiFailure(409, 'restore_place_not_allowed'));
    renderDialog();
    await userEvent.type(screen.getByLabelText('Name des Containers'), 'Nextcloud');
    await userEvent.click(button());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Diesen Ordner löscht die App nicht: Er ist eine Verknüpfung oder liegt hinter einer, oder er enthält ein Ziel oder den Datenordner der App.');
    expect(alert).not.toHaveTextContent('zurückholen');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('Escape closes without doing anything', async () => {
    renderDialog();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(deleteSetAside).not.toHaveBeenCalled();
  });
});
