import type { BrowseResponse, RestoreFolder } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, browse, getOverview } from '../api.ts';
import type { FolderSource } from '../components/FolderPicker.tsx';
import { formatBytes } from '../format.ts';
import { programHost } from '../program/host.ts';
import { t } from '../strings.ts';
import { getRestoreFolders, startRestore } from './api.ts';
import { RestoreHostContext } from './host.tsx';
import { NewFolderDialog } from './NewFolderDialog.tsx';
import type { PickContext } from './RestoreView.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  browse: vi.fn(),
  makeFolder: vi.fn(),
  getOverview: vi.fn(),
}));
vi.mock('./api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api.ts')>()),
  getRestoreFolders: vi.fn(),
  startRestore: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const S = 'b'.repeat(64);

function context(partial: Partial<PickContext> = {}): PickContext {
  return {
    targetId: 't1', targetName: 'Lokale Platte', itemId: 'i1', itemName: 'Dokumente', states: [], listStale: false, reload: vi.fn(),
    stateId: S, stateTime: '2026-11-28T03:12:00', place: '/mnt/user/Dokumente', paths: ['/Verträge'],
    picked: [{ path: '/Verträge', type: 'dir' }], started: vi.fn(), ...partial,
  };
}

/** The data tree: /mnt with user, /mnt/user with Dokumente and Fotos, each with a folder below. */
const tree: Record<string, BrowseResponse> = {
  '': { root: 'data', path: '/mnt', parent: null, entries: [{ name: 'user', path: '/mnt/user' }] },
  '/mnt/user': { root: 'data', path: '/mnt/user', parent: '/mnt', entries: [{ name: 'Dokumente', path: '/mnt/user/Dokumente' }, { name: 'Fotos', path: '/mnt/user/Fotos' }] },
  '/mnt/user/Dokumente': { root: 'data', path: '/mnt/user/Dokumente', parent: '/mnt/user', entries: [{ name: 'Scans', path: '/mnt/user/Dokumente/Scans' }] },
  '/mnt/user/Dokumente/Scans': { root: 'data', path: '/mnt/user/Dokumente/Scans', parent: '/mnt/user/Dokumente', entries: [] },
  '/mnt/user/Fotos': { root: 'data', path: '/mnt/user/Fotos', parent: '/mnt/user', entries: [] },
};

function folder(partial: Partial<RestoreFolder>): RestoreFolder {
  return {
    itemId: 'i9', name: 'Dokumente', path: '/mnt/user/Dokumente', enabled: true,
    targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }], ...partial,
  };
}

let client: QueryClient;

function show(ctx: PickContext, extra: { source?: FolderSource; onClose?: () => void } = {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <NewFolderDialog ctx={ctx} source={extra.source} onClose={extra.onClose ?? vi.fn()} />
    </QueryClientProvider>,
  );
}

async function walk(...names: string[]): Promise<void> {
  for (const name of names) await userEvent.click(await screen.findByRole('button', { name }));
}

const HINT = 'Dieser Ordner liegt im gesicherten Ordner \u201eDokumente\u201c. Die zurückgeholte Kopie kommt beim nächsten Backup mit.';

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(browse).mockImplementation(async (_root, path) => {
    const answer = tree[path ?? ''];
    if (answer === undefined) throw new ApiFailure(404, 'path_not_found');
    return answer;
  });
  vi.mocked(getRestoreFolders).mockResolvedValue([folder({})]);
});

afterEach(() => {
  client.clear();
});

describe('NewFolderDialog', () => {
  it('names the new folder', async () => {
    show(context());
    expect(screen.getByRole('heading', { name: 'In einen anderen Ordner' })).toBeInTheDocument();
    expect(
      screen.getByText('Wähle einen Ordner. Die App legt darin einen neuen Ordner an, benannt nach dem Ordner und dem Stand, etwa \u201eDokumente (Stand 2026-11-28 03-12)\u201c, und holt alles dort hinein. Wie er genau heißt, steht danach im Protokoll.'),
    ).toBeInTheDocument();
  });

  it('restores into the folder shown and hands the run on', async () => {
    vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
    const ctx = context();
    const onClose = vi.fn();
    show(ctx, { onClose });
    const submit = within(screen.getByRole('dialog')).getByRole('button', { name: 'Zurückholen' });
    expect(submit).toHaveAttribute('aria-disabled', 'true');
    await walk('user', 'Fotos');
    await screen.findByText('Keine Unterordner.');
    await userEvent.click(submit);
    expect(startRestore).toHaveBeenCalledExactlyOnceWith('t1', 'i1', S, { paths: ['/Verträge'], to: { kind: 'folder', path: '/mnt/user/Fotos' } });
    expect(ctx.started).toHaveBeenCalledExactlyOnceWith('w1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('restores a file of a removed container with area=docker', async () => {
    vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
    const APPDATA = '/mnt/user/appdata/gitea';
    show(context({ itemId: 'oc1', itemName: 'Gitea', root: APPDATA, place: APPDATA, container: true, area: 'docker' }));
    const submit = within(screen.getByRole('dialog')).getByRole('button', { name: 'Zurückholen' });
    await walk('user', 'Fotos');
    await screen.findByText('Keine Unterordner.');
    await userEvent.click(submit);
    expect(startRestore).toHaveBeenCalledExactlyOnceWith(
      't1', 'oc1', S, { paths: ['/Verträge'], to: { kind: 'folder', path: '/mnt/user/Fotos' }, root: APPDATA }, 'docker',
    );
  });

  it('hints only inside a switched-on backed-up folder', async () => {
    show(context());
    await walk('user', 'Dokumente');
    expect(await screen.findByText(HINT)).toBeInTheDocument();
    await walk('Scans');
    await screen.findByText('Keine Unterordner.');
    expect(screen.getByText(HINT)).toBeInTheDocument();
    await walk('user', 'Fotos');
    await screen.findByText('Keine Unterordner.');
    expect(screen.queryByText(/gesicherten Ordner/)).not.toBeInTheDocument();
    // Only the folders of the restore say so: the overview is never asked.
    expect(getOverview).not.toHaveBeenCalled();
  });

  it.each([
    ['switched off', folder({ enabled: false })],
    ['without a ticked target', folder({ targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: false }] })],
    ['a folder whose name only begins the same', folder({ path: '/mnt/user/Dok' })],
  ])('gives no hint in a folder %s', async (_case, one) => {
    vi.mocked(getRestoreFolders).mockResolvedValue([one]);
    show(context());
    await walk('user', 'Dokumente');
    await screen.findByRole('button', { name: 'Scans' });
    expect(screen.queryByText(/gesicherten Ordner/)).not.toBeInTheDocument();
  });

  it('uses the given folder source', async () => {
    const source: FolderSource = {
      browse: vi.fn(async (path?: string): Promise<BrowseResponse> =>
        path === undefined
          ? { root: 'data', path: 'C:/Users', parent: null, entries: [{ name: 'Downloads', path: 'C:/Users/Downloads' }] }
          : { root: 'data', path, parent: 'C:/Users', entries: [] }),
      makeFolder: vi.fn(),
    };
    vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
    show(context(), { source });
    await walk('Downloads');
    await screen.findByText('Keine Unterordner.');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Zurückholen' }));
    expect(source.browse).toHaveBeenCalledWith('C:/Users/Downloads');
    expect(browse).not.toHaveBeenCalled();
    expect(vi.mocked(startRestore).mock.calls[0]![3].to).toEqual({ kind: 'folder', path: 'C:/Users/Downloads' });
  });

  it('says why the server refused, and stays open', async () => {
    vi.mocked(startRestore).mockRejectedValue(new ApiFailure(400, 'folder_in_target'));
    const onClose = vi.fn();
    show(context(), { onClose });
    await walk('user', 'Fotos');
    await screen.findByText('Keine Unterordner.');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Zurückholen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'In einem Backup-Ziel und im Datenordner der App lässt sich kein Ordner anlegen. Geh eine Ebene höher.',
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says in the program how much a disk file needs and how much is free, and stays open (Etappe 8)', async () => {
    const short = new ApiFailure(409, 'program_space_short');
    short.neededBytes = 100_000_000_000;
    short.freeBytes = 12_500_000_000;
    vi.mocked(startRestore).mockRejectedValue(short);
    const DISK = '/mnt/user/domains/Windows 11/vdisk1.img';
    const onClose = vi.fn();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RestoreHostContext.Provider value={programHost({ name: 'Lokale Platte', kind: 'local' })}>
          <NewFolderDialog
            ctx={context({ itemId: 'v1', itemName: 'Windows 11', root: DISK, place: DISK, paths: [], picked: [] })}
            source={{
              browse: async (path?: string): Promise<BrowseResponse> =>
                path === undefined
                  ? { root: 'pc', path: 'C:/Users', parent: null, entries: [{ name: 'Downloads', path: 'C:/Users/Downloads' }] }
                  : { root: 'pc', path, parent: 'C:/Users', entries: [] },
              makeFolder: vi.fn(),
            }}
            onClose={onClose}
          />
        </RestoreHostContext.Provider>
      </QueryClientProvider>,
    );
    await walk('Downloads');
    await screen.findByText('Keine Unterordner.');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Zurückholen' }));
    expect(startRestore).toHaveBeenCalledExactlyOnceWith('t1', 'v1', S, { paths: [], to: { kind: 'folder', path: 'C:/Users/Downloads' }, root: DISK });
    // Compared as it is: formatBytes joins number and unit with a no-break space, which toHaveTextContent would fold.
    expect((await screen.findByRole('alert')).textContent).toBe(t.program.restore.spaceShort(formatBytes(100_000_000_000), formatBytes(12_500_000_000)));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('can be closed while the restore is asked for, and a late answer starts nothing on screen', async () => {
    let answer!: (value: { runId: string }) => void;
    vi.mocked(startRestore).mockReturnValue(new Promise((resolve) => {
      answer = resolve;
    }));
    const ctx = context();
    const onClose = vi.fn();
    const view = show(ctx, { onClose });
    await walk('user', 'Fotos');
    await screen.findByText('Keine Unterordner.');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Zurückholen' }));
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();
    await act(async () => {
      answer({ runId: 'late' });
      await Promise.resolve();
    });
    expect(ctx.started).not.toHaveBeenCalled();
  });
});
