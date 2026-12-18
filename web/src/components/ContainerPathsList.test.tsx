import type { ContainerPath, PathStatus } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, browse, getFolderSizes, patchContainer } from '../api.ts';
import { t } from '../strings.ts';
import { containerItem, readablePath } from '../test/docker-fixture.ts';
import { ContainerPathsList } from './ContainerPathsList.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  patchContainer: vi.fn(),
  browse: vi.fn(),
  getFolderSizes: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const onChanged = vi.fn();
const renderList = (paths: ContainerPath[], excluded: string[] = []) =>
  render(<ContainerPathsList name="nextcloud" itemId="c-nextcloud" paths={paths} excluded={excluded} onChanged={onChanged} />);

beforeEach(() => {
  vi.resetAllMocks();
});

describe('ContainerPathsList', () => {
  it('shows a readable path with its tick, and sends a click', async () => {
    vi.mocked(patchContainer).mockResolvedValue(containerItem('nextcloud'));
    renderList([readablePath('/mnt/user/appdata/nextcloud'), readablePath('/mnt/user/media', { ticked: false })]);
    expect(screen.getByRole('checkbox', { name: '/mnt/user/appdata/nextcloud' })).toBeChecked();
    const media = screen.getByRole('checkbox', { name: '/mnt/user/media' });
    expect(media).not.toBeChecked();
    expect(media).toBeEnabled();
    await userEvent.click(media);
    expect(patchContainer).toHaveBeenCalledWith('nextcloud', { path: { source: '/mnt/user/media', ticked: true } });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it.each(['volume', 'not_a_path', 'outside', 'missing', 'link', 'marked', 'appdata_root'] satisfies Exclude<PathStatus, 'readable'>[])(
    'says why a path in the state %s is not backed up, and locks its tick',
    async (status) => {
      renderList([{ source: '/somewhere', destination: '/data', status, ticked: false, hasTargetInside: false }]);
      const tick = screen.getByRole('checkbox', { name: /\/somewhere/ });
      expect(tick).toBeDisabled();
      expect(tick).not.toBeChecked();
      expect(screen.getByText(t.docker.paths.status[status])).toBeInTheDocument();
      await userEvent.click(tick);
      expect(patchContainer).not.toHaveBeenCalled();
    },
  );

  it.each(['missing', 'link', 'marked'] satisfies Exclude<PathStatus, 'readable'>[])(
    'lets a ticked path in the state %s be unticked (I3)',
    async (status) => {
      vi.mocked(patchContainer).mockResolvedValue(containerItem('nextcloud'));
      renderList([{ source: '/mnt/disks/weg', destination: '/data', status, ticked: true, hasTargetInside: false }]);
      const tick = screen.getByRole('checkbox', { name: /weg/ });
      expect(tick).toBeChecked();
      expect(tick).toBeEnabled();
      await userEvent.click(tick);
      expect(patchContainer).toHaveBeenCalledWith('nextcloud', { path: { source: '/mnt/disks/weg', ticked: false } });
    },
  );

  it.each(['volume', 'not_a_path', 'outside', 'appdata_root'] satisfies Exclude<PathStatus, 'readable'>[])(
    'keeps a path in the state %s locked even when it is shown ticked',
    (status) => {
      renderList([{ source: '/mnt/disks/weg', destination: '/data', status, ticked: true, hasTargetInside: false }]);
      expect(screen.getByRole('checkbox', { name: /weg/ })).toBeDisabled();
    },
  );

  it('says that a target inside a ticked path is left out', () => {
    renderList([readablePath('/mnt/user/appdata/a', { hasTargetInside: true }), readablePath('/mnt/user/b', { hasTargetInside: true, ticked: false })]);
    // Only the ticked one: an unticked path leaves nothing out.
    expect(screen.getAllByText('Ein Ziel darin wird ausgelassen.')).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: '/mnt/user/appdata/a Ein Ziel darin wird ausgelassen.' })).toBeChecked();
  });

  it('shows a refusal under the list', async () => {
    vi.mocked(patchContainer).mockRejectedValue(new ApiFailure(400, 'invalid_input'));
    renderList([readablePath('/mnt/user/media', { ticked: false })]);
    await userEvent.click(screen.getByRole('checkbox', { name: '/mnt/user/media' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe('ContainerPathsList: Ordner auslassen', () => {
  const PLEX = '/mnt/user/appdata/plex';
  const MEDIA = '/mnt/user/medien';
  const texts = t.excludeFolders;
  const open = (source: string) => screen.getByRole('button', { name: `${texts.open} ${source}` });
  /** The folders below a path, as the server lists them. */
  const tree: Record<string, string[]> = { [PLEX]: ['Cache', 'Logs'], [MEDIA]: ['Serien'] };

  beforeEach(() => {
    vi.mocked(browse).mockImplementation(async (_root, path) => {
      const at = path ?? PLEX;
      return { root: 'shares', path: at, parent: null, entries: (tree[at] ?? []).map((name) => ({ name, path: `${at}/${name}` })) };
    });
    vi.mocked(patchContainer).mockResolvedValue(containerItem('nextcloud'));
    vi.mocked(getFolderSizes).mockResolvedValue({ status: 'none' });
  });

  it('offers the button under each path the app can read, and under no other', () => {
    renderList([
      readablePath(PLEX),
      readablePath(MEDIA, { ticked: false }),
      { source: '/mnt/disks/weg', destination: '/data', status: 'missing', ticked: false, hasTargetInside: false },
    ]);
    expect(screen.getAllByRole('button', { name: new RegExp(texts.open) })).toHaveLength(2);
    expect(open(PLEX)).toBeEnabled();
    expect(screen.queryByRole('button', { name: `${texts.open} /mnt/disks/weg` })).not.toBeInTheDocument();
  });

  it('shows what is left out under its path, by its path behind the source', () => {
    renderList([readablePath(PLEX), readablePath(MEDIA)], [`${PLEX}/Cache/Metadata`, `${MEDIA}/Serien`]);
    expect(screen.getAllByText(texts.leftOut)).toHaveLength(2);
    expect(screen.getByText('Cache/Metadata')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cache/Metadata wieder sichern' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Serien wieder sichern' })).toBeInTheDocument();
    expect(screen.queryByText(texts.noEffect)).not.toBeInTheDocument();
  });

  it('says nothing about folders left out while there are none', () => {
    renderList([readablePath(PLEX)]);
    expect(screen.queryByText(texts.leftOut)).not.toBeInTheDocument();
  });

  it('opens the dialog at the path with what is left out in it, and saves the whole list', async () => {
    renderList([readablePath(PLEX), readablePath(MEDIA)], [`${PLEX}/Logs`, `${MEDIA}/Serien`]);
    await userEvent.click(open(PLEX));
    const dialog = await screen.findByRole('dialog', { name: texts.title });
    expect(browse).toHaveBeenCalledWith('shares', PLEX);
    await waitFor(() => expect(getFolderSizes).toHaveBeenCalledWith('c-nextcloud', PLEX));
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: 'Cache auswählen' }));
    expect(within(dialog).getByText('2 Ordner werden ausgelassen.')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: texts.apply }));
    // The other path keeps its folder; this path's list is what was chosen.
    await waitFor(() => expect(patchContainer).toHaveBeenCalledTimes(1));
    const [name, patch] = vi.mocked(patchContainer).mock.calls[0]!;
    expect(name).toBe('nextcloud');
    expect([...patch.excluded!].sort()).toEqual([`${PLEX}/Cache`, `${PLEX}/Logs`, `${MEDIA}/Serien`]);
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('puts a folder back with its button, keeping the others', async () => {
    renderList([readablePath(PLEX)], [`${PLEX}/Logs`, `${PLEX}/Cache`]);
    await userEvent.click(screen.getByRole('button', { name: 'Logs wieder sichern' }));
    expect(patchContainer).toHaveBeenCalledWith('nextcloud', { excluded: [`${PLEX}/Cache`] });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('lists an entry of no path of the container at the end, and puts it back with its whole path', async () => {
    renderList([readablePath(PLEX)], [`${PLEX}/Logs`, '/mnt/user/alt/Cache']);
    expect(screen.getByText(texts.noEffect)).toBeInTheDocument();
    expect(screen.getByText('/mnt/user/alt/Cache')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '/mnt/user/alt/Cache wieder sichern' }));
    expect(patchContainer).toHaveBeenCalledWith('nextcloud', { excluded: [`${PLEX}/Logs`] });
  });

  it('keeps an entry of no path when another folder is chosen in the dialog', async () => {
    renderList([readablePath(PLEX)], ['/mnt/user/alt/Cache']);
    await userEvent.click(open(PLEX));
    const dialog = await screen.findByRole('dialog', { name: texts.title });
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: 'Logs auswählen' }));
    await userEvent.click(within(dialog).getByRole('button', { name: texts.apply }));
    await waitFor(() => expect(patchContainer).toHaveBeenCalledTimes(1));
    expect([...vi.mocked(patchContainer).mock.calls[0]![1].excluded!].sort()).toEqual(['/mnt/user/alt/Cache', `${PLEX}/Logs`]);
  });

  it('locks the buttons while the list is sent', async () => {
    let finish: (item: ReturnType<typeof containerItem>) => void = () => undefined;
    vi.mocked(patchContainer).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderList([readablePath(PLEX)], [`${PLEX}/Logs`]);
    await userEvent.click(screen.getByRole('button', { name: 'Logs wieder sichern' }));
    expect(screen.getByRole('button', { name: 'Logs wieder sichern' })).toBeDisabled();
    expect(open(PLEX)).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: PLEX })).toBeDisabled();
    finish(containerItem('nextcloud'));
    await waitFor(() => expect(open(PLEX)).toBeEnabled());
  });

  it('shows the refusal under the list and keeps the entry', async () => {
    vi.mocked(patchContainer).mockRejectedValue(new ApiFailure(503, 'docker_unreachable'));
    renderList([readablePath(PLEX)], [`${PLEX}/Logs`]);
    await userEvent.click(screen.getByRole('button', { name: 'Logs wieder sichern' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Logs wieder sichern' })).toBeEnabled();
  });
});
