import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, putNeeds } from '../api.ts';
import { containerItem } from '../test/docker-fixture.ts';
import { NeedsDialog } from './NeedsDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  putNeeds: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const onClose = vi.fn();
const onSaved = vi.fn();

function renderDialog(needs: string[] = [], others = ['MariaDB', 'Redis']) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <NeedsDialog item={containerItem('Nextcloud', {}, { needs })} others={others} onClose={onClose} onSaved={onSaved} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(cleanup);

describe('NeedsDialog', () => {
  it('saves the ticked names and hands the answer on', async () => {
    const answer = containerItem('Nextcloud', {}, { needs: ['MariaDB', 'Redis'] });
    vi.mocked(putNeeds).mockResolvedValue(answer);
    renderDialog(['Redis']);
    expect(screen.getByRole('dialog', { name: 'Was braucht Nextcloud?' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Redis' })).toBeChecked();
    await userEvent.click(screen.getByRole('checkbox', { name: 'MariaDB' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(putNeeds).toHaveBeenCalledWith('Nextcloud', ['MariaDB', 'Redis']);
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(answer));
  });

  it('keeps a needed name that is no longer offered, ticked, so saving does not drop it', async () => {
    vi.mocked(putNeeds).mockResolvedValue(containerItem('Nextcloud'));
    renderDialog(['Altlast'], ['Redis']);
    expect(screen.getByRole('checkbox', { name: 'Altlast' })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(putNeeds).toHaveBeenCalledWith('Nextcloud', ['Altlast']);
  });

  it('shows the circle chain and stays open', async () => {
    const failure = new ApiFailure(409, 'needs_circle');
    failure.chain = ['Nextcloud', 'MariaDB', 'Nextcloud'];
    vi.mocked(putNeeds).mockRejectedValue(failure);
    renderDialog();
    await userEvent.click(screen.getByRole('checkbox', { name: 'MariaDB' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Das ergäbe einen Kreis: Nextcloud → MariaDB → Nextcloud.');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says so when there is no other container, and Escape closes without saving', async () => {
    renderDialog([], []);
    expect(screen.getByText('Es gibt keinen anderen Container.')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(putNeeds).not.toHaveBeenCalled();
  });
});
