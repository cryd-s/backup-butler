import type { SuggestionView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, answerSuggestion, getSuggestions } from '../api.ts';
import { SuggestionsDialog } from './SuggestionsDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getSuggestions: vi.fn(),
  answerSuggestion: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const onClose = vi.fn();
const onChanged = vi.fn();

const nextcloud: SuggestionView = { name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' };
const paperless: SuggestionView = { name: 'Paperless', needs: 'Redis', reason: 'port', port: 6379 };

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SuggestionsDialog onClose={onClose} onChanged={onChanged} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(cleanup);

describe('SuggestionsDialog', () => {
  it('shows each suggestion with the name of the variable, and no value of the environment', async () => {
    // The server sends only a SuggestionView; even a stray value in the answer is never drawn.
    vi.mocked(getSuggestions).mockResolvedValue({ suggestions: [{ ...nextcloud, value: 'ub-test-geheim-1' } as SuggestionView, paperless] });
    renderDialog();
    expect(await screen.findByText(/Nextcloud braucht wohl MariaDB/)).toBeInTheDocument();
    expect(screen.getByText(/MYSQL_HOST/)).toBeInTheDocument();
    expect(screen.getByText(/Paperless braucht wohl Redis/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('ub-test-geheim-1');
  });

  it('accept and refuse remove the line, send the answer and ask the page to reload', async () => {
    vi.mocked(getSuggestions).mockResolvedValue({ suggestions: [nextcloud, paperless] });
    vi.mocked(answerSuggestion).mockResolvedValue();
    renderDialog();
    const first = (await screen.findByText(/Nextcloud braucht wohl/)).closest('li')!;
    await userEvent.click(within(first).getByRole('button', { name: 'Übernehmen' }));
    expect(answerSuggestion).toHaveBeenCalledWith('Nextcloud', 'MariaDB', 'confirm');
    await waitFor(() => expect(screen.queryByText(/Nextcloud braucht wohl/)).not.toBeInTheDocument());
    expect(onChanged).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Stimmt nicht' }));
    expect(answerSuggestion).toHaveBeenLastCalledWith('Paperless', 'Redis', 'refuse');
    expect(await screen.findByText('Es gibt keine offenen Vorschläge.')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('a refused answer stays under its line, which stays', async () => {
    vi.mocked(getSuggestions).mockResolvedValue({ suggestions: [nextcloud] });
    vi.mocked(answerSuggestion).mockRejectedValue(new ApiFailure(409, 'needs_circle'));
    renderDialog();
    await userEvent.click(await screen.findByRole('button', { name: 'Übernehmen' }));
    // Without the chain: the sentence of the code, and the way on.
    expect(await screen.findByRole('alert')).toHaveTextContent('Das ergäbe einen Kreis. Wähle „Stimmt nicht“.');
    expect(screen.getByText(/Nextcloud braucht wohl/)).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('a circle names its chain and says to choose „Stimmt nicht“ (I5)', async () => {
    const reverse: SuggestionView = { name: 'MariaDB', needs: 'Nextcloud', reason: 'env', variable: 'MYSQL_DATABASE' };
    vi.mocked(getSuggestions).mockResolvedValue({ suggestions: [reverse] });
    const failure = new ApiFailure(409, 'needs_circle');
    failure.chain = ['MariaDB', 'Nextcloud', 'MariaDB'];
    vi.mocked(answerSuggestion).mockRejectedValue(failure);
    renderDialog();
    await userEvent.click(await screen.findByRole('button', { name: 'Übernehmen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Das ergäbe einen Kreis: MariaDB → Nextcloud → MariaDB. Wähle „Stimmt nicht“.');
    expect(screen.getByText(/MariaDB braucht wohl Nextcloud/)).toBeInTheDocument();
  });

  it('after „Übernehmen“ the list is asked for again: a line that would now close a circle goes (I5)', async () => {
    const reverse: SuggestionView = { name: 'MariaDB', needs: 'Nextcloud', reason: 'env', variable: 'MYSQL_DATABASE' };
    vi.mocked(getSuggestions)
      .mockResolvedValueOnce({ suggestions: [reverse, nextcloud] })
      .mockResolvedValue({ suggestions: [] });
    vi.mocked(answerSuggestion).mockResolvedValue();
    renderDialog();
    const line = (await screen.findByText(/Nextcloud braucht wohl MariaDB/)).closest('li')!;
    expect(screen.getByText(/MariaDB braucht wohl Nextcloud/)).toBeInTheDocument();
    await userEvent.click(within(line).getByRole('button', { name: 'Übernehmen' }));
    expect(answerSuggestion).toHaveBeenCalledWith('Nextcloud', 'MariaDB', 'confirm');
    expect(await screen.findByText('Es gibt keine offenen Vorschläge.')).toBeInTheDocument();
    expect(getSuggestions).toHaveBeenCalledTimes(2);
  });

  it('„Stimmt nicht“ does not ask for the list again', async () => {
    vi.mocked(getSuggestions).mockResolvedValue({ suggestions: [nextcloud, paperless] });
    vi.mocked(answerSuggestion).mockResolvedValue();
    renderDialog();
    const line = (await screen.findByText(/Nextcloud braucht wohl/)).closest('li')!;
    await userEvent.click(within(line).getByRole('button', { name: 'Stimmt nicht' }));
    await waitFor(() => expect(screen.queryByText(/Nextcloud braucht wohl/)).not.toBeInTheDocument());
    expect(getSuggestions).toHaveBeenCalledTimes(1);
  });

  it('a suggestion the server no longer knows goes away like an answered one', async () => {
    vi.mocked(getSuggestions).mockResolvedValue({ suggestions: [nextcloud] });
    vi.mocked(answerSuggestion).mockRejectedValue(new ApiFailure(404, 'not_found'));
    renderDialog();
    await userEvent.click(await screen.findByRole('button', { name: 'Stimmt nicht' }));
    expect(await screen.findByText('Es gibt keine offenen Vorschläge.')).toBeInTheDocument();
  });

  it('says so when there are none', async () => {
    vi.mocked(getSuggestions).mockResolvedValue({ suggestions: [] });
    renderDialog();
    expect(await screen.findByText('Es gibt keine offenen Vorschläge.')).toBeInTheDocument();
  });

  it('docker_unreachable gives its sentence of the suggestions (M3), and „Erneut versuchen“ asks again', async () => {
    vi.mocked(getSuggestions).mockRejectedValueOnce(new ApiFailure(503, 'docker_unreachable')).mockResolvedValue({ suggestions: [nextcloud] });
    renderDialog();
    expect(await screen.findByRole('alert')).toHaveTextContent('Die App kann die Container gerade nicht lesen. Versuch es gleich noch einmal.');
    expect(screen.getByRole('alert')).not.toHaveTextContent('diesen Container');
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByText(/Nextcloud braucht wohl/)).toBeInTheDocument();
  });

  it('docker_unreachable on an answer gives the same sentence under its line', async () => {
    vi.mocked(getSuggestions).mockResolvedValue({ suggestions: [nextcloud] });
    vi.mocked(answerSuggestion).mockRejectedValue(new ApiFailure(409, 'docker_unreachable'));
    renderDialog();
    await userEvent.click(await screen.findByRole('button', { name: 'Übernehmen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Die App kann die Container gerade nicht lesen. Versuch es gleich noch einmal.');
  });

  it('Escape closes without answering anything', async () => {
    vi.mocked(getSuggestions).mockResolvedValue({ suggestions: [nextcloud] });
    renderDialog();
    await screen.findByText(/Nextcloud braucht wohl/);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(answerSuggestion).not.toHaveBeenCalled();
  });
});
