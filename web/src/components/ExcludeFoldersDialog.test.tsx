import type { BrowseResponse } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, browse, getFolderSizes } from '../api.ts';
import { formatBytes, formatStateTime } from '../format.ts';
import { errorText, t } from '../strings.ts';
import { ExcludeFoldersDialog } from './ExcludeFoldersDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  browse: vi.fn(),
  getFolderSizes: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const ROOT = '/mnt/user/appdata/plex';

/** The folders below the root, as the server lists them (absolute paths). */
const tree: Record<string, string[]> = {
  [ROOT]: ['Cache', 'Library', 'Logs'],
  [`${ROOT}/Cache`]: ['Metadata', 'Thumbs'],
  [`${ROOT}/Cache/Metadata`]: [],
  [`${ROOT}/Library`]: [],
  [`${ROOT}/Logs`]: [],
};

function listing(path: string): BrowseResponse {
  const names = tree[path];
  if (names === undefined) throw new ApiFailure(404, 'path_not_found');
  return { root: 'shares', path, parent: null, entries: names.map((name) => ({ name, path: `${path}/${name}` })) };
}

const onSave = vi.fn<(paths: string[]) => Promise<void>>();
const onClose = vi.fn();

function renderDialog(initial: string[] = []) {
  return render(<ExcludeFoldersDialog itemId="c1" root={ROOT} initial={initial} onSave={onSave} onClose={onClose} />);
}

const texts = t.excludeFolders;
const tick = (name: string) => screen.findByRole('checkbox', { name: `${name} auswählen` });
/** The part under the picker: the count and the folders left out, named by the count. */
const leftOut = () => within(screen.getByRole('region', { name: /ausgelassen|^Kein Ordner/ }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(browse).mockImplementation(async (_root, path) => listing(path ?? ROOT));
  onSave.mockResolvedValue(undefined);
  vi.mocked(getFolderSizes).mockResolvedValue({ status: 'none' });
});

describe('ExcludeFoldersDialog', () => {
  it('shows the title, the root, the two sentences and says that nothing is left out', async () => {
    renderDialog();
    const dialog = await screen.findByRole('dialog', { name: texts.title });
    expect(dialog).toHaveTextContent(ROOT);
    expect(within(dialog).getByText(texts.text)).toBeInTheDocument();
    expect(within(dialog).getByText(texts.textSmall)).toBeInTheDocument();
    expect(within(dialog).getByText('Kein Ordner wird ausgelassen.')).toBeInTheDocument();
  });

  it('lists the root folder with ticks, offers no new folder, and cannot take the root itself', async () => {
    renderDialog();
    await tick('Cache');
    // 'data', not 'shares': a container's folder may lie on a pool (/mnt/<pool>/appdata/…), outside /mnt/user.
    expect(browse).toHaveBeenCalledWith('data', ROOT);
    expect(screen.queryByRole('button', { name: 'Neuer Ordner' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: t.folderPicker.takeLeaveOut })).toBeDisabled();
  });

  it('shows what was left out already, by its path behind the root, and counts it', async () => {
    renderDialog([`${ROOT}/Cache/Metadata`, `${ROOT}/Logs`]);
    expect(await screen.findByText('2 Ordner werden ausgelassen.')).toBeInTheDocument();
    expect(leftOut().getByText('Cache/Metadata')).toBeInTheDocument();
    expect(leftOut().getByText('Logs')).toBeInTheDocument();
    expect(await tick('Logs')).toBeChecked();
  });

  it('ticks a folder into the list, one folder deeper too, and takes it out by its button', async () => {
    renderDialog();
    await userEvent.click(await tick('Logs'));
    expect(screen.getByText('1 Ordner wird ausgelassen.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cache' }));
    await userEvent.click(await tick('Metadata'));
    expect(screen.getByText('2 Ordner werden ausgelassen.')).toBeInTheDocument();
    expect(leftOut().getByText('Cache/Metadata')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Logs wieder sichern' }));
    expect(screen.getByText('1 Ordner wird ausgelassen.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Logs wieder sichern' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cache/Metadata wieder sichern' }));
    expect(screen.getByText('Kein Ordner wird ausgelassen.')).toBeInTheDocument();
  });

  it('lists only the outer folder when one lies in another, and sends only that one', async () => {
    renderDialog([`${ROOT}/Cache/Metadata`]);
    await screen.findByText('1 Ordner wird ausgelassen.');
    await userEvent.click(await tick('Cache'));
    expect(screen.getByText('1 Ordner wird ausgelassen.')).toBeInTheDocument();
    expect(screen.queryByText('Cache/Metadata')).not.toBeInTheDocument();
    expect(leftOut().getByText('Cache')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: texts.apply }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([`${ROOT}/Cache`]));
  });

  it('takes the inner folders with the outer one when it is put back', async () => {
    renderDialog([`${ROOT}/Cache`, `${ROOT}/Cache/Metadata`]);
    await userEvent.click(await screen.findByRole('button', { name: 'Cache wieder sichern' }));
    expect(screen.getByText('Kein Ordner wird ausgelassen.')).toBeInTheDocument();
  });

  it('sends the chosen paths with „Übernehmen“, locks while it sends, and closes when it worked', async () => {
    let finish: () => void = () => undefined;
    onSave.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    renderDialog([`${ROOT}/Logs`]);
    await tick('Logs');
    await userEvent.click(screen.getByRole('button', { name: texts.apply }));
    expect(onSave).toHaveBeenCalledWith([`${ROOT}/Logs`]);
    expect(screen.getByRole('button', { name: texts.apply })).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
    finish();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('keeps the dialog open and says why when the server refuses', async () => {
    onSave.mockRejectedValue(new ApiFailure(400, 'invalid_input'));
    renderDialog([`${ROOT}/Logs`]);
    await userEvent.click(await screen.findByRole('button', { name: texts.apply }));
    expect(await screen.findByRole('alert')).toHaveTextContent(errorText('invalid_input'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: texts.apply })).toBeEnabled();
    expect(leftOut().getByText('Logs')).toBeInTheDocument();
  });

  it('closes with „Abbrechen“ and sends nothing', async () => {
    renderDialog([`${ROOT}/Logs`]);
    await userEvent.click(await screen.findByRole('button', { name: t.common.cancel }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('works with the backslashes of a development PC', async () => {
    const root = 'C:\\demo\\medien';
    vi.mocked(browse).mockImplementation(async (_root, path) => {
      const at = path ?? root;
      return {
        root: 'shares',
        path: at,
        parent: null,
        entries: at === root ? [{ name: 'Cache', path: `${root}\\Cache` }] : [],
      };
    });
    render(<ExcludeFoldersDialog itemId="c1" root={root} initial={[`${root}\\Cache\\Metadata`]} onSave={onSave} onClose={onClose} />);
    expect(await screen.findByText('1 Ordner wird ausgelassen.')).toBeInTheDocument();
    expect(leftOut().getByText('Cache/Metadata')).toBeInTheDocument();
    await userEvent.click(await tick('Cache'));
    await userEvent.click(screen.getByRole('button', { name: texts.apply }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith([`${root}\\Cache`]));
  });
});

describe('ExcludeFoldersDialog: sizes', () => {
  const STATE = '2026-12-16T03:12:00.000Z';
  const GB = 1_000_000_000;
  /** Testing Library compares text with its spaces made plain; the protected space of a size becomes one. */
  const plain = (text: string) => text.replace(/ /g, ' ');
  const ready = (entries: { name: string; bytes: number }[], more: { tooDeep?: boolean; totalBytes?: number | null } = {}) => ({
    status: 'ready' as const,
    stateTime: STATE,
    totalBytes: more.totalBytes ?? null,
    entries: entries.map((one) => ({ ...one, files: 3 })),
    tooDeep: more.tooDeep ?? false,
  });
  const showDialog = (initial: string[] = []) =>
    render(
      <ExcludeFoldersDialog
        itemId="c1"
        root={ROOT}
        initial={initial}
        pollMs={{ reading: 15, busy: 30 }}
        onSave={onSave}
        onClose={onClose}
      />,
    );
  /** The names of the folders listed in the picker, top to bottom. */
  const listed = () => [...document.querySelectorAll('.fp-list .fp-name')].map((node) => node.textContent);

  it('asks for the sizes of the root with the id of the entry, and says where they come from', async () => {
    vi.mocked(getFolderSizes).mockResolvedValue(ready([{ name: 'Cache', bytes: 40 * GB }]));
    showDialog();
    expect(await screen.findByText(texts.sizesReady(formatStateTime(STATE, new Date(), 'full')))).toBeInTheDocument();
    expect(getFolderSizes).toHaveBeenCalledWith('c1', ROOT);
  });

  it('shows the size at the right of a row and puts the biggest folder on top, those without a size after, by name', async () => {
    vi.mocked(getFolderSizes).mockResolvedValue(ready([{ name: 'Logs', bytes: 2 * GB }, { name: 'Library', bytes: 90 * GB }]));
    showDialog();
    await screen.findByText(/^Größen aus dem Backup vom /);
    await waitFor(() => expect(listed()).toEqual(['Library', 'Logs', 'Cache']));
    expect(screen.getByRole('button', { name: 'Library' })).toHaveAccessibleDescription(formatBytes(90 * GB));
    expect(screen.getByRole('button', { name: 'Cache' })).not.toHaveAccessibleDescription();
  });

  it('keeps the order of the server while no sizes are there', async () => {
    showDialog();
    await screen.findByText(texts.sizesNone);
    expect(listed()).toEqual(['Cache', 'Library', 'Logs']);
  });

  it('asks again every poll while the state is read, says how many entries it has seen, and stops when it is ready', async () => {
    vi.mocked(getFolderSizes)
      .mockResolvedValueOnce({ status: 'reading', read: 0 })
      .mockResolvedValueOnce({ status: 'reading', read: 12_345 })
      .mockResolvedValue(ready([{ name: 'Cache', bytes: GB }]));
    showDialog();
    expect(await screen.findByText(texts.sizesReading(0, '0'))).toBeInTheDocument();
    expect(texts.sizesReading(0, '0')).not.toContain('(');
    expect(await screen.findByText(texts.sizesReading(12_345, t.format.thousands(12_345)))).toBeInTheDocument();
    expect(await screen.findByText(/^Größen aus dem Backup vom /)).toBeInTheDocument();
    const calls = vi.mocked(getFolderSizes).mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(getFolderSizes).toHaveBeenCalledTimes(calls);
    expect(calls).toBe(3);
  });

  it('asks again while the target is busy, and says so', async () => {
    vi.mocked(getFolderSizes)
      .mockResolvedValueOnce({ status: 'unavailable', reason: 'busy' })
      .mockResolvedValue(ready([{ name: 'Cache', bytes: GB }]));
    showDialog();
    expect(await screen.findByText(texts.sizesBusy)).toBeInTheDocument();
    expect(await screen.findByText(/^Größen aus dem Backup vom /)).toBeInTheDocument();
    expect(getFolderSizes).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['none', { status: 'none' as const }, t.excludeFolders.sizesNone],
    ['unreachable', { status: 'unavailable' as const, reason: 'unreachable' as const }, t.excludeFolders.sizesUnreachable],
    ['failed', { status: 'unavailable' as const, reason: 'failed' as const }, t.excludeFolders.sizesFailed],
  ])('says %s once and does not ask again; the choice still works', async (_name, answer, text) => {
    vi.mocked(getFolderSizes).mockResolvedValue(answer);
    showDialog();
    expect(await screen.findByText(text)).toBeInTheDocument();
    await userEvent.click(await tick('Logs'));
    expect(screen.getByText('1 Ordner wird ausgelassen.')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(getFolderSizes).toHaveBeenCalledTimes(1);
  });

  it('takes a 404 for „no backup yet“ and any other failure for „could not be read“', async () => {
    vi.mocked(getFolderSizes).mockRejectedValue(new ApiFailure(404, 'not_found'));
    const { unmount } = showDialog();
    expect(await screen.findByText(texts.sizesNone)).toBeInTheDocument();
    unmount();
    vi.mocked(getFolderSizes).mockRejectedValue(new ApiFailure(0, 'network'));
    showDialog();
    expect(await screen.findByText(texts.sizesFailed)).toBeInTheDocument();
  });

  it('says that the app keeps no sizes this deep, instead of the date', async () => {
    vi.mocked(getFolderSizes).mockResolvedValue(ready([], { tooDeep: true }));
    showDialog();
    expect(await screen.findByText(texts.sizesTooDeep)).toBeInTheDocument();
    expect(screen.queryByText(/^Größen aus dem Backup vom /)).not.toBeInTheDocument();
  });

  it('asks for each level shown, once, and remembers a level that was ready', async () => {
    vi.mocked(getFolderSizes).mockImplementation(async (_id, path) =>
      path === ROOT ? ready([{ name: 'Cache', bytes: 40 * GB }]) : ready([{ name: 'Metadata', bytes: 7 * GB }]),
    );
    showDialog();
    await screen.findByText(/^Größen aus dem Backup vom /);
    await userEvent.click(screen.getByRole('button', { name: 'Cache' }));
    expect(await screen.findByRole('button', { name: 'Metadata' })).toHaveAccessibleDescription(formatBytes(7 * GB));
    expect(getFolderSizes).toHaveBeenCalledWith('c1', `${ROOT}/Cache`);
    await userEvent.click(screen.getByRole('button', { name: 'plex' }));
    await screen.findByRole('button', { name: 'Library' });
    expect(screen.getByRole('button', { name: 'Cache' })).toHaveAccessibleDescription(formatBytes(40 * GB));
    expect(getFolderSizes).toHaveBeenCalledTimes(2);
  });

  it('stops asking when another level is shown and when the dialog is closed', async () => {
    vi.mocked(getFolderSizes).mockImplementation(async (_id, path) =>
      path === ROOT ? { status: 'reading', read: 5 } : ready([{ name: 'Metadata', bytes: GB }]),
    );
    const { unmount } = showDialog();
    await screen.findByText(texts.sizesReading(5, '5'));
    await userEvent.click(screen.getByRole('button', { name: 'Cache' }));
    await screen.findByText(/^Größen aus dem Backup vom /);
    const atRoot = () => vi.mocked(getFolderSizes).mock.calls.filter(([, path]) => path === ROOT).length;
    const before = atRoot();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(atRoot()).toBe(before);
    unmount();
    const total = vi.mocked(getFolderSizes).mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(getFolderSizes).toHaveBeenCalledTimes(total);
  });

  it('adds the sum to the count when every folder chosen has a known size, and not otherwise', async () => {
    vi.mocked(getFolderSizes).mockResolvedValue(ready([{ name: 'Cache', bytes: 40 * GB }, { name: 'Logs', bytes: 2 * GB }]));
    showDialog();
    await screen.findByText(/^Größen aus dem Backup vom /);
    await userEvent.click(await tick('Cache'));
    expect(screen.getByText(plain(`1 Ordner wird ausgelassen, zusammen etwa ${formatBytes(40 * GB)}.`))).toBeInTheDocument();
    await userEvent.click(await tick('Logs'));
    expect(screen.getByText(plain(`2 Ordner werden ausgelassen, zusammen etwa ${formatBytes(42 * GB)}.`))).toBeInTheDocument();
    // „Library“ has no size: the sum is not told.
    await userEvent.click(await tick('Library'));
    expect(screen.getByText('3 Ordner werden ausgelassen.')).toBeInTheDocument();
  });

  it('counts only the outer folder in the sum', async () => {
    vi.mocked(getFolderSizes).mockImplementation(async (_id, path) =>
      path === ROOT ? ready([{ name: 'Cache', bytes: 40 * GB }]) : ready([{ name: 'Metadata', bytes: 7 * GB }]),
    );
    showDialog([`${ROOT}/Cache/Metadata`]);
    await screen.findByText(/^Größen aus dem Backup vom /);
    await userEvent.click(await tick('Cache'));
    expect(screen.getByText(plain(`1 Ordner wird ausgelassen, zusammen etwa ${formatBytes(40 * GB)}.`))).toBeInTheDocument();
  });
});
