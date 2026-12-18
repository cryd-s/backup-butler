import type { RestoreFolder, RunDetail, RunStep } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRun } from '../api.ts';
import { t } from '../strings.ts';
import { APP_HOST, type RestoreHost, RestoreHostContext, type RestoreTexts } from './host.tsx';
import { NewFolderDialog } from './NewFolderDialog.tsx';
import { outcomeOf, RestoreProgress } from './RestoreProgress.tsx';
import { type PickContext, RestoreView } from './RestoreView.tsx';

vi.mock('../api.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.ts')>()), getRun: vi.fn() }));
vi.mock('../events.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../events.ts')>()), useLiveRun: () => null }));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

function step(code: RunStep['code'], data: RunStep['data'] = {}, level: RunStep['level'] = 'info'): RunStep {
  return { at: '2026-12-01T10:00:00', itemName: 'Dokumente', level, code, data, detail: null };
}

function runOf(result: RunDetail['result'], steps: RunStep[]): RunDetail {
  return {
    id: 'w1', kind: 'restore', trigger: 'manual', scope: { kind: 'item', itemId: 'i1' }, queuedAt: '2026-12-01T10:00:00',
    startedAt: '2026-12-01T10:00:00', finishedAt: '2026-12-01T10:05:00', result, newBytes: 0, itemCount: 1, areas: ['folders'],
    scopeName: 'Dokumente', steps,
  };
}

const failedWhy = Object.fromEntries(Object.keys(t.log.reasons).map((reason) => [reason, `Grund ${reason}`])) as NonNullable<RestoreTexts['failedWhy']>;

/** A host as the program will have it: other sentences, the folders of the PC, the result under the run. */
const PROGRAM_HOST: RestoreHost = {
  texts: {
    ...t.restore,
    openingHere: 'Test: lädt',
    selectAll: 'Test: alles',
    failedWhy,
    placeRefused: (place) => `Test: ${place} abgelehnt`,
    placeTimedOut: 'Test: Ort antwortet nicht',
    hostKeyChanged: 'Test: anderer Schlüssel',
    otherTarget: 'Test: anderes Ziel',
  },
  errorText: (code) => `Test-Fehler ${code}`,
  log: 'inline',
  folderRoot: 'pc',
  folderSource: { browse: vi.fn(), makeFolder: vi.fn() },
  loadingFolders: 'Test: Ordner werden gesucht',
};

let client: QueryClient;
const fetchMock = vi.fn();

function wrap(host: RestoreHost | null, children: React.ReactNode) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const inner = host === null ? children : <RestoreHostContext.Provider value={host}>{children}</RestoreHostContext.Provider>;
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{inner}</MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  client.clear();
  vi.unstubAllGlobals();
});

describe('the host of the restore views', () => {
  it('keeps every sentence of the app when no host is given', async () => {
    vi.mocked(getRun).mockResolvedValue(
      runOf('ok', [step('restore_started', { mode: 'keep' }), step('restore_done', { files: 2, destination: '/mnt/user/Dokumente', skipped: 0 })]),
    );
    wrap(null, <RestoreProgress runId="w1" itemName="Dokumente" targetName="Lokale Platte" />);
    expect(await screen.findByText(t.restore.done(2, '/mnt/user/Dokumente', 0))).toBeInTheDocument();
    expect(screen.getByRole('link', { name: t.restore.log })).toHaveAttribute('href', '/protokoll');
    expect(APP_HOST.log).toBe('link');
    expect(APP_HOST.folderRoot).toBe('data');
    expect(APP_HOST.loadingFolders).toBeNull();
    expect(APP_HOST.texts).toBe(t.restore);
  });

  it('takes the texts, the error texts and the folder root of the host', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: { code: 'busy' } }), { status: 409 }));
    const first = wrap(PROGRAM_HOST, <RestoreView formerFolders={false} />);
    expect(screen.getByText('Test: Ordner werden gesucht')).toBeInTheDocument();
    expect(await screen.findByText('Test-Fehler busy')).toBeInTheDocument();
    first.unmount();
    client.clear();

    vi.mocked(PROGRAM_HOST.folderSource!.browse).mockResolvedValue({
      root: 'pc', path: '', parent: null, entries: [{ name: 'Dokumente', path: 'C:\\Dokumente' }],
    });
    const ctx = {
      targetId: 't1', targetName: 'Lokale Platte', itemId: 'i1', itemName: 'Dokumente', states: [], listStale: false, reload: () => undefined,
      stateId: 's', stateTime: '2026-11-28T03:12:00', place: '/mnt/user/Dokumente', paths: [], picked: [], started: () => undefined,
    } satisfies PickContext;
    fetchMock.mockImplementation(async () => new Response(JSON.stringify([]), { status: 200 }));
    wrap(PROGRAM_HOST, <NewFolderDialog ctx={ctx} source={PROGRAM_HOST.folderSource} onClose={() => undefined} />);
    expect(await screen.findByRole('button', { name: 'Dokumente' })).toBeInTheDocument();
    expect(screen.getByText('Dieser PC')).toHaveAttribute('aria-current', 'location');
    expect(screen.queryByRole('button', { name: 'Neuer Ordner' })).not.toBeInTheDocument();
  });

  it('lists the files that failed below the result when the host says inline', async () => {
    vi.mocked(getRun).mockResolvedValue(
      runOf('warning', [
        step('restore_started', { mode: 'new_folder' }),
        step('restore_file_failed', { path: '/a/eins.txt' }, 'warning'),
        step('restore_file_failed', { path: '/a/zwei.txt' }, 'warning'),
        step('restore_incomplete', { files: 5, destination: 'C:\\Neu', skipped: 0, failed: 2 }, 'warning'),
      ]),
    );
    wrap(PROGRAM_HOST, <RestoreProgress runId="w1" itemName="Dokumente" targetName="Lokale Platte" />);
    expect(await screen.findByText('Datei ließ sich nicht schreiben: /a/eins.txt')).toBeInTheDocument();
    expect(screen.getByText('Datei ließ sich nicht schreiben: /a/zwei.txt')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    // The app names none of them: it points to the log.
    const appLines = outcomeOf(
      runOf('warning', [step('restore_file_failed', { path: '/a/eins.txt' }), step('restore_incomplete', { files: 1, destination: 'x', skipped: 0, failed: 1 })]),
    );
    expect(appLines.join('\n')).not.toContain('eins.txt');
  });

  it('says why a restore failed when the host says inline', () => {
    const lines = (steps: RunStep[], host: RestoreHost = PROGRAM_HOST) => outcomeOf(runOf('error', steps), host);
    expect(lines([step('target_unreachable', { targetName: 'SFTP', otherTarget: 1 }, 'error')])).toContain('Test: anderes Ziel');
    const plain: RestoreHost = { ...PROGRAM_HOST, texts: { ...PROGRAM_HOST.texts, otherTarget: undefined } };
    expect(lines([step('target_unreachable', { targetName: 'SFTP' }, 'error')], plain)).toContain(t.restore.unreachableLater('SFTP'));
    expect(lines([step('host_key_changed', {}, 'error')])).toContain('Test: anderer Schlüssel');
    expect(lines([step('restore_place_refused', { destination: 'C:\\Neu' }, 'error')])).toContain('Test: C:\\Neu abgelehnt');
    expect(lines([step('restore_failed', { reason: 'timed_out', place: 1 }, 'error')])).toContain('Test: Ort antwortet nicht');
    const full = lines([step('restore_failed', { reason: 'target_full' }, 'error')]);
    expect(full).toContain('Grund target_full');
    expect(full).not.toContain('Test: Ort antwortet nicht');
    // The app says none of this.
    expect(lines([step('restore_failed', { reason: 'target_full' }, 'error')], APP_HOST)).toEqual([t.restore.failed]);
    // A folder that could not be made (noWrite, 3b): the app's sentence stays as it was.
    expect(lines([step('restore_failed', { reason: 'other', noWrite: 1, parent: '/mnt/user/Fotos' }, 'error')], APP_HOST)).toEqual([t.restore.failed]);
  });

  it('says why a path was left out for case, name and too many', () => {
    const one = (data: RunStep['data'], host: RestoreHost) => outcomeOf(runOf('warning', [step('restore_path_skipped', data, 'warning')]), host)[0];
    for (const host of [APP_HOST, PROGRAM_HOST]) {
      expect(one({ path: '/Fotos/A.jpg', why: 'case' }, host)).toBe(t.restore.pathSkippedCase('Fotos/A.jpg'));
      expect(one({ path: '/Fotos', why: 'name', type: 'dir' }, host)).toBe(t.restore.pathSkippedNameFolder('Fotos'));
      expect(one({ path: '/Fotos/a:b.jpg', why: 'name', type: 'file' }, host)).toBe(t.restore.pathSkippedNameFile('Fotos/a:b.jpg'));
      expect(one({ path: '/Fotos', why: 'too_many', first: '/Fotos/x:y' }, host)).toBe(t.restore.pathSkippedTooMany('Fotos', 'Fotos/x:y'));
      expect(one({ count: 1, why: 'case' }, host)).toBe(t.restore.pathsSkippedReasonMore(1));
      expect(one({ count: 7, why: 'too_many' }, host)).toBe(t.restore.pathsSkippedReasonMore(7));
      expect(one({ path: '/Fotos/l', type: 'link' }, host)).toBe(t.restore.pathSkipped('Fotos/l'));
      expect(one({ count: 3 }, host)).toBe(t.restore.pathsSkippedMore(3));
      const all = one({ path: '/', why: 'too_many', first: '/a:b' }, host);
      expect(all).toBe(t.restore.everythingSkippedTooMany('a:b'));
      expect(all).not.toContain('/ ist nicht zurückgeholt');
      // More entries than the program can check before it restores (only on Windows and macOS).
      expect(one({ path: '/Fotos', why: 'too_large' }, host)).toBe(
        'Fotos ist nicht zurückgeholt: Das sind mehr Einträge, als das Programm auf diesem PC vor einem Zurückholen prüfen kann. Hol weniger auf einmal zurück, oder wähle Unterordner daraus.',
      );
      expect(one({ path: '/', why: 'too_large' }, host)).toBe(
        'Nichts ist zurückgeholt: Der Ordner hat mehr Einträge, als das Programm auf diesem PC vor dem Zurückholen prüfen kann. Wähle Unterordner und hol sie einzeln zurück.',
      );
      expect(one({ count: 2, why: 'too_large' }, host)).toBe(t.restore.pathsSkippedReasonMore(2));
    }
  });

  it('shows two folders of the same name with their paths, in the app too (intended)', async () => {
    const folder = (itemId: string, name: string, path: string): RestoreFolder => ({
      itemId, name, path, enabled: true, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }],
    });
    const list = [folder('i1', 'Fotos', 'C:\\Familie\\Fotos'), folder('i2', 'Fotos', 'D:\\Alt\\Fotos'), folder('i3', 'Musik', 'C:\\Musik')];
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/restore/folders'
        ? new Response(JSON.stringify(list), { status: 200 })
        : new Response(JSON.stringify({ error: { code: 'busy' } }), { status: 409 }));
    wrap(APP_HOST, <RestoreView formerFolders={false} />);
    const select = (await screen.findByRole('combobox', { name: 'Was' })) as HTMLSelectElement;
    await waitFor(() => expect([...select.options].map((one) => one.textContent)).toEqual(['Fotos · C:\\Familie\\Fotos', 'Fotos · D:\\Alt\\Fotos', 'Musik']));
  });
});
