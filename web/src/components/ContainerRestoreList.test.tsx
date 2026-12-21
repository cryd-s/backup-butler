import type { Overview, RestoreFolder } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, getOverview } from '../api.ts';
import { useLiveRun } from '../events.ts';
import { formatAgo } from '../format.ts';
import { getRestoreFolders } from '../restore/api.ts';
import { t } from '../strings.ts';
import { containerItem, dockerArea } from '../test/docker-fixture.ts';
import { emptyFixture } from '../test/overview-fixture.ts';
import { ContainerRestoreList } from './ContainerRestoreList.tsx';
import type { ChosenContainer } from './ContainersRestoreDialog.tsx';

/** What the list handed to the window it opened; null while none is open. */
const opened = vi.hoisted(() => ({
  current: null as null | { containers: readonly ChosenContainer[]; onClose(): void; onQueued(runIds: string[]): void },
}));

// The window has its own tests; here only what the list hands to it counts.
vi.mock('./ContainersRestoreDialog.tsx', () => ({
  ContainersRestoreDialog: (props: NonNullable<typeof opened.current>) => {
    opened.current = props;
    return <div role="dialog" aria-label="Fenster" />;
  },
}));
vi.mock('../restore/api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../restore/api.ts')>()),
  getRestoreFolders: vi.fn(),
}));
vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getOverview: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ state: { username: 'besitzer' }, refresh: vi.fn() }) }));
vi.mock('../events.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../events.ts')>()),
  useLiveRun: vi.fn(),
}));
// The box of a run has its own tests; here only which run the list follows.
vi.mock('../restore/RestoreProgress.tsx', () => ({
  RestoreProgress: (props: { runId: string; itemName: string; targetName: string }) => (
    <p data-testid="followed">{`${props.runId} ${props.itemName} ${props.targetName}`}</p>
  ),
}));

const texts = t.restorePage.containers;
const local = { id: 't1', name: 'Lokale Platte', kind: 'local' as const, ticked: true };
const box = { id: 't2', name: 'Storage Box', kind: 'storagebox' as const, ticked: true };
const folders: RestoreFolder[] = [
  { itemId: 'i1', name: 'Dokumente', path: '/mnt/user/Dokumente', enabled: true, targets: [local] },
  { itemId: 'c1', name: 'MariaDB', path: '', enabled: true, targets: [local, box], container: true },
  { itemId: 'c2', name: 'Nextcloud', path: '', enabled: true, targets: [local], container: true },
  { itemId: 'c3', name: 'Plex', path: '', enabled: false, targets: [], container: true },
  { itemId: 'v1', name: 'Windows 11', path: '', enabled: true, targets: [local], vm: true },
];

let client: QueryClient;
const onFiles = vi.fn();
const onFormer = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  opened.current = null;
  vi.mocked(getRestoreFolders).mockResolvedValue(folders);
  vi.mocked(getOverview).mockReturnValue(new Promise(() => undefined));
  vi.mocked(useLiveRun).mockReturnValue(null);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  client.clear();
});

function show() {
  return render(
    <QueryClientProvider client={client}>
      <ContainerRestoreList onFiles={onFiles} onFormer={onFormer} />
    </QueryClientProvider>,
  );
}

const tick = (name: string) => screen.getByRole('checkbox', { name });
const row = (name: string) => within(screen.getByRole('listitem', { name }));
const submit = () => screen.getByRole('button', { name: texts.submit });
const locked = (element: HTMLElement) => element.getAttribute('aria-disabled') === 'true';

describe('ContainerRestoreList', () => {
  it('lists the containers of the app in the order of the server, and neither folders nor VMs', async () => {
    show();
    await screen.findByRole('checkbox', { name: 'MariaDB' });
    // Each row is named by its container; the box in it too.
    const names = screen.getAllByRole('listitem').map((one) => document.getElementById(one.getAttribute('aria-labelledby') ?? '')?.textContent);
    expect(names).toEqual(['MariaDB', 'Nextcloud', 'Plex']);
    for (const name of ['MariaDB', 'Nextcloud', 'Plex']) expect(row(name).getByRole('checkbox', { name })).toBeInTheDocument();
    expect(screen.queryByText('Dokumente')).not.toBeInTheDocument();
    expect(screen.queryByText('Windows 11')).not.toBeInTheDocument();
    expect(screen.getByText(texts.lead)).toBeInTheDocument();
  });

  it('while the list is read, says so', () => {
    vi.mocked(getRestoreFolders).mockReturnValue(new Promise(() => undefined));
    show();
    expect(screen.getByText(t.common.loading)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('a read that failed says so and can be tried again', async () => {
    vi.mocked(getRestoreFolders).mockRejectedValueOnce(new ApiFailure(500, 'unknown'));
    show();
    const alert = await screen.findByRole('alert');
    vi.mocked(getRestoreFolders).mockResolvedValue(folders);
    await userEvent.click(within(alert).getByRole('button', { name: t.common.retry }));
    expect(await screen.findByRole('checkbox', { name: 'Nextcloud' })).toBeInTheDocument();
  });

  it('no container: says so, offers nothing to send, and the removed ones stay reachable', async () => {
    vi.mocked(getRestoreFolders).mockResolvedValue(folders.filter((one) => one.container !== true));
    show();
    expect(await screen.findByText(texts.none)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: texts.submit })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: texts.formerLink }));
    expect(onFormer).toHaveBeenCalledTimes(1);
  });

  it('„Ausgewählte zurückspielen …“ is locked until one is ticked, and the line says how many are', async () => {
    show();
    await screen.findByRole('checkbox', { name: 'MariaDB' });
    expect(locked(submit())).toBe(true);
    await userEvent.click(submit());
    expect(opened.current).toBeNull();
    expect(screen.queryByText(texts.selected(1))).not.toBeInTheDocument();
    await userEvent.click(tick('Nextcloud'));
    expect(locked(submit())).toBe(false);
    expect(screen.getByText(texts.selected(1))).toBeInTheDocument();
  });

  it('„Alle auswählen“ ticks every container with a backup, is mixed while only some are, and unticks them all', async () => {
    show();
    await screen.findByRole('checkbox', { name: 'MariaDB' });
    const all = screen.getByRole('checkbox', { name: texts.selectAll }) as HTMLInputElement;
    await userEvent.click(tick('MariaDB'));
    expect(all.indeterminate).toBe(true);
    await userEvent.click(all);
    expect(tick('MariaDB')).toBeChecked();
    expect(tick('Nextcloud')).toBeChecked();
    expect(tick('Plex')).not.toBeChecked();
    expect(all).toBeChecked();
    expect(all.indeterminate).toBe(false);
    expect(screen.getByText(texts.selected(2))).toBeInTheDocument();
    await userEvent.click(all);
    expect(tick('MariaDB')).not.toBeChecked();
    expect(tick('Nextcloud')).not.toBeChecked();
  });

  it('a container that was never backed up cannot be ticked, says so, and offers no files', async () => {
    show();
    await screen.findByRole('checkbox', { name: 'Plex' });
    expect(tick('Plex')).toBeDisabled();
    expect(row('Plex').getByText(texts.noBackup)).toBeInTheDocument();
    expect(row('Plex').queryByRole('button')).not.toBeInTheDocument();
    expect(row('Plex').queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('says when the last backup was where the overview knows it, and nothing where it does not', async () => {
    const days = new Date(Date.now() - 3 * 86_400_000 - 60_000).toISOString();
    const overview: Overview = {
      ...emptyFixture,
      areas: [dockerArea([containerItem('Nextcloud', { id: 'c2', lastBackupAt: days }), containerItem('MariaDB', { id: 'c1', lastBackupAt: null })])],
    };
    vi.mocked(getOverview).mockResolvedValue(overview);
    show();
    await screen.findByRole('checkbox', { name: 'Nextcloud' });
    expect(await row('Nextcloud').findByText(texts.lastBackup(formatAgo(days, new Date())))).toBeInTheDocument();
    expect(row('MariaDB').queryByText(/letztes Backup/)).not.toBeInTheDocument();
    expect(row('MariaDB').queryByText(texts.noBackup)).not.toBeInTheDocument();
  });

  it('one target: its name stands there; several: a choice, first the first', async () => {
    show();
    await screen.findByRole('checkbox', { name: 'MariaDB' });
    expect(row('Nextcloud').getByText('Lokale Platte')).toBeInTheDocument();
    expect(row('Nextcloud').queryByRole('combobox')).not.toBeInTheDocument();
    const from = row('MariaDB').getByRole('combobox', { name: texts.fromLabel('MariaDB') });
    expect(from).toHaveValue('t1');
    expect(within(from).getAllByRole('option').map((one) => one.textContent)).toEqual(['Lokale Platte', 'Storage Box']);
  });

  it('opens the window with the ticked containers in the order of the list, each with the target chosen for it', async () => {
    show();
    await screen.findByRole('checkbox', { name: 'MariaDB' });
    await userEvent.click(tick('Nextcloud'));
    await userEvent.click(tick('MariaDB'));
    await userEvent.selectOptions(row('MariaDB').getByRole('combobox'), 't2');
    await userEvent.click(submit());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(opened.current!.containers).toEqual([
      { itemId: 'c1', name: 'MariaDB', targetId: 't2', targetName: 'Storage Box' },
      { itemId: 'c2', name: 'Nextcloud', targetId: 't1', targetName: 'Lokale Platte' },
    ]);
  });

  it('closing the window keeps what is ticked; runs that were queued untick it', async () => {
    show();
    await screen.findByRole('checkbox', { name: 'MariaDB' });
    await userEvent.click(tick('Nextcloud'));
    await userEvent.click(submit());
    act(() => opened.current!.onClose());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(tick('Nextcloud')).toBeChecked();
    await userEvent.click(submit());
    act(() => opened.current!.onQueued(['run-1']));
    // The window stays open with its closing words until the owner closes it.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    act(() => opened.current!.onClose());
    expect(tick('Nextcloud')).not.toBeChecked();
    expect(locked(submit())).toBe(true);
  });

  it('runs that were all refused leave the ticks as they are', async () => {
    show();
    await screen.findByRole('checkbox', { name: 'MariaDB' });
    await userEvent.click(tick('Nextcloud'));
    await userEvent.click(submit());
    act(() => opened.current!.onQueued([]));
    act(() => opened.current!.onClose());
    expect(tick('Nextcloud')).toBeChecked();
  });

  describe('a restore that runs', () => {
    const live = (id: string, itemName: string) =>
      ({ id, kind: 'restore', restore: { itemName, targetName: 'Lokale Platte' } }) as unknown as NonNullable<ReturnType<typeof useLiveRun>>;

    it('is followed above the list, and the next one of the queue after it', async () => {
      vi.mocked(useLiveRun).mockReturnValue(live('run-1', 'MariaDB'));
      const shown = show();
      await screen.findByRole('checkbox', { name: 'MariaDB' });
      expect(screen.getByTestId('followed')).toHaveTextContent('run-1 MariaDB Lokale Platte');
      vi.mocked(useLiveRun).mockReturnValue(live('run-2', 'Nextcloud'));
      shown.rerender(
        <QueryClientProvider client={client}>
          <ContainerRestoreList onFiles={onFiles} onFormer={onFormer} />
        </QueryClientProvider>,
      );
      expect(screen.getByTestId('followed')).toHaveTextContent('run-2 Nextcloud Lokale Platte');
    });

    it('stays shown with its result once it ended, and a backup that runs is not followed', async () => {
      vi.mocked(useLiveRun).mockReturnValue(live('run-1', 'MariaDB'));
      const shown = show();
      await screen.findByRole('checkbox', { name: 'MariaDB' });
      vi.mocked(useLiveRun).mockReturnValue({ id: 'run-9', kind: 'backup' } as unknown as NonNullable<ReturnType<typeof useLiveRun>>);
      shown.rerender(
        <QueryClientProvider client={client}>
          <ContainerRestoreList onFiles={onFiles} onFormer={onFormer} />
        </QueryClientProvider>,
      );
      expect(screen.getByTestId('followed')).toHaveTextContent('run-1 MariaDB Lokale Platte');
    });

    it('nothing is shown while none ran', async () => {
      show();
      await screen.findByRole('checkbox', { name: 'MariaDB' });
      expect(screen.queryByTestId('followed')).not.toBeInTheDocument();
    });
  });

  it('„Dateien …“ opens the files of that container', async () => {
    show();
    await screen.findByRole('checkbox', { name: 'MariaDB' });
    await userEvent.click(row('Nextcloud').getByRole('button', { name: texts.filesOf('Nextcloud') }));
    expect(onFiles).toHaveBeenCalledExactlyOnceWith('c2');
    expect(row('Nextcloud').getByRole('button')).toHaveTextContent(texts.files);
  });
});
