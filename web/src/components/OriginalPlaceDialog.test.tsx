import type { PreviewResponse } from '@api';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../api.ts';
import { previewRestore, startRestore } from '../restore/api.ts';
import type { PickContext } from '../restore/RestoreView.tsx';
import { errorText } from '../strings.ts';
import { OriginalPlaceDialog } from './OriginalPlaceDialog.tsx';

const refresh = vi.fn();

vi.mock('../restore/api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../restore/api.ts')>()),
  previewRestore: vi.fn(),
  startRestore: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const S = 'a'.repeat(64);
const PATHS = ['/Verträge/Mietvertrag.pdf', '/Verträge/Strom.pdf'];

/** Today 10:14 in local time, as the server would name the time of a file there. */
function todayAt(hours: number, minutes: number): string {
  const day = new Date();
  day.setHours(hours, minutes, 0, 0);
  return day.toISOString();
}

function context(partial: Partial<PickContext> = {}): PickContext {
  return {
    targetId: 't1', targetName: 'Lokale Platte', itemId: 'i1', itemName: 'Dokumente', states: [], listStale: false, reload: vi.fn(),
    stateId: S, stateTime: '2026-11-28T03:12:00', place: '/mnt/user/Dokumente', paths: PATHS,
    picked: PATHS.map((path) => ({ path, type: 'file' as const })), started: vi.fn(), ...partial,
  };
}

const preview: PreviewResponse = {
  previewId: 'p1', restored: 1, updated: 1, unchanged: 0,
  updatedNames: [{ path: '/Verträge/Mietvertrag.pdf', sizeHere: 1_300_000, mtimeHere: todayAt(10, 14) }],
  placeMissing: false, previewFailed: false, replaceOffered: true, place: '/mnt/user/Dokumente', skipped: [],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const dialog = () => screen.getByRole('dialog');
const submit = () => within(dialog()).getByRole('button', { name: 'Zurückholen' });

beforeEach(() => {
  vi.resetAllMocks();
});

describe('OriginalPlaceDialog', () => {
  it('shows what lies there and keeps by default', async () => {
    vi.mocked(previewRestore).mockResolvedValue(preview);
    vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
    const ctx = context();
    const onClose = vi.fn();
    render(<OriginalPlaceDialog ctx={ctx} onClose={onClose} />);
    expect(screen.getByRole('heading', { name: 'Zurück an den alten Platz' })).toBeInTheDocument();
    expect(await screen.findByText('Die App hat nachgesehen, was dort schon liegt:')).toBeInTheDocument();
    expect(previewRestore).toHaveBeenCalledExactlyOnceWith('t1', 'i1', S, PATHS);
    expect(screen.getByText('2 Dateien aus \u201eDokumente\u201c, Stand vom Sa 28.11.2026 03:12')).toBeInTheDocument();
    expect(screen.getByText('nach /mnt/user/Dokumente, alles an seinen Platz darin.')).toBeInTheDocument();
    expect(screen.getByText('1 Datei fehlt dort und kommt zurück.')).toBeInTheDocument();
    expect(screen.getByText('1 Datei gibt es dort in einer anderen Fassung:')).toBeInTheDocument();
    expect(screen.getByText('Verträge/Mietvertrag.pdf')).toBeInTheDocument();
    expect(screen.getByText('dort: 1,3 MB, geändert heute 10:14')).toBeInTheDocument();
    expect(screen.getByText('Keine ist schon genau so da.')).toBeInTheDocument();
    expect(screen.getByText('Was soll mit Dateien passieren, die es dort schon gibt?')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Behalten. Nur Fehlendes zurückholen.' })).toBeChecked();
    expect(
      screen.getByRole('radio', {
        name: 'Durch die Fassung vom 28.11.2026 ersetzen. Die jetzige Fassung ist danach weg, außer sie steckt in einem späteren Stand.',
      }),
    ).not.toBeChecked();
    expect(screen.getByText('Gelöscht wird nichts: Dateien, die es im Stand nicht gab, bleiben liegen.')).toBeInTheDocument();
    expect(screen.getByText('Bist du unsicher, hol es lieber in einen anderen Ordner.')).toBeInTheDocument();
    expect(screen.queryByText(/Ersetzt wird genau/)).not.toBeInTheDocument();

    await userEvent.click(submit());
    expect(startRestore).toHaveBeenCalledExactlyOnceWith('t1', 'i1', S, { paths: PATHS, to: { kind: 'original', replace: false, previewId: 'p1' } });
    expect(ctx.started).toHaveBeenCalledExactlyOnceWith('w1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('names the whole folder and a folder with files', async () => {
    vi.mocked(previewRestore).mockResolvedValue(preview);
    const first = render(<OriginalPlaceDialog ctx={context({ paths: [], picked: [{ path: '/a', type: 'dir' }] })} onClose={vi.fn()} />);
    expect(await screen.findByText('Alles aus \u201eDokumente\u201c, Stand vom Sa 28.11.2026 03:12')).toBeInTheDocument();
    first.unmount();
    const picked = [{ path: '/a', type: 'dir' as const }, { path: '/b.pdf', type: 'file' as const }];
    render(<OriginalPlaceDialog ctx={context({ paths: ['/a', '/b.pdf'], picked })} onClose={vi.fn()} />);
    expect(await screen.findByText('1 Datei und 1 Ordner aus \u201eDokumente\u201c, Stand vom Sa 28.11.2026 03:12')).toBeInTheDocument();
  });

  it('sends replace only with the preview it showed', async () => {
    vi.mocked(previewRestore).mockResolvedValue(preview);
    vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
    render(<OriginalPlaceDialog ctx={context()} onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole('radio', { name: /^Durch die Fassung vom 28.11.2026 ersetzen/ }));
    expect(
      screen.getByText('Ersetzt wird genau, was hier steht. Hat sich dort bis zum Start etwas geändert, ersetzt die App nichts und sagt es dir.'),
    ).toBeInTheDocument();
    await userEvent.click(submit());
    expect(startRestore).toHaveBeenCalledExactlyOnceWith('t1', 'i1', S, { paths: PATHS, to: { kind: 'original', replace: true, previewId: 'p1' } });
  });

  it.each<[string, Partial<PreviewResponse>, string]>([
    ['the preview failed', { previewId: null, previewFailed: true, replaceOffered: false, restored: 0, updated: 0, updatedNames: [] },
      'Die App konnte nicht nachsehen, was dort liegt. \u201eErsetzen\u201c gibt es deshalb nicht. Kann sie es auch beim Zurückholen nicht, holt sie nichts zurück und sagt es im Protokoll; dann hilft \u201eIn einen anderen Ordner\u201c.'],
    ['the place is missing', { previewId: null, placeMissing: true, replaceOffered: false, restored: 0, updated: 0, updatedNames: [] },
      'Den Ordner /mnt/user/Dokumente gibt es nicht mehr. Die App legt ihn neu an, mit Besitzer und Rechten des Ordners darüber.'],
    ['there are too many', { replaceOffered: false, updated: 200_000, updatedNames: [] },
      'Dort gibt es zu viele andere Fassungen, um sie einzeln zu prüfen. Die App holt nur Fehlendes zurück.'],
  ])('offers only keep when %s', async (_case, change, sentence) => {
    vi.mocked(previewRestore).mockResolvedValue({ ...preview, ...change });
    vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
    render(<OriginalPlaceDialog ctx={context()} onClose={vi.fn()} />);
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.queryByText(/ersetzen\./)).not.toBeInTheDocument();
    await userEvent.click(submit());
    const sent = vi.mocked(startRestore).mock.calls[0]![3];
    expect(sent.to).toMatchObject({ kind: 'original', replace: false });
    if (change.previewId === null) expect(sent.to).not.toHaveProperty('previewId');
  });

  it('names the paths it will leave out', async () => {
    vi.mocked(previewRestore).mockResolvedValue({
      ...preview,
      skipped: [{ path: '/Verträge', why: 'link' }, { path: '/Scans/alt', why: 'type' }],
    });
    render(<OriginalPlaceDialog ctx={context()} onClose={vi.fn()} />);
    expect(
      await screen.findByText('Verträge lässt die App aus: Dort, auf dem Weg dorthin oder darin liegt eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hake einzelne Dateien daraus an oder hol es in einen anderen Ordner.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Scans/alt lässt die App aus: Dort, auf dem Weg dorthin oder darin liegt eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hake einzelne Dateien daraus an oder hol es in einen anderen Ordner.'),
    ).toBeInTheDocument();
  });

  it('shows the first 20 names and how many more', async () => {
    const names = Array.from({ length: 20 }, (_, index) => ({ path: `/f${index}.pdf`, sizeHere: 1000, mtimeHere: '2026-03-12T10:00:00' }));
    vi.mocked(previewRestore).mockResolvedValue({ ...preview, updated: 332, updatedNames: names });
    render(<OriginalPlaceDialog ctx={context()} onClose={vi.fn()} />);
    expect(await screen.findByText('332 Dateien gibt es dort in einer anderen Fassung:')).toBeInTheDocument();
    expect(screen.getByText('f0.pdf')).toBeInTheDocument();
    expect(screen.getByText('f19.pdf')).toBeInTheDocument();
    expect(screen.getAllByText(/^dort: 1 KB, geändert/)).toHaveLength(20);
    expect(screen.getByText('und 312 weitere')).toBeInTheDocument();
  });

  it('reloads the preview after preview_expired', async () => {
    vi.mocked(previewRestore).mockResolvedValueOnce(preview);
    vi.mocked(previewRestore).mockResolvedValueOnce({ ...preview, previewId: 'p2', updated: 2 });
    vi.mocked(startRestore).mockRejectedValueOnce(new ApiFailure(409, 'preview_expired'));
    vi.mocked(startRestore).mockResolvedValueOnce({ runId: 'w2' });
    const ctx = context();
    render(<OriginalPlaceDialog ctx={ctx} onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole('radio', { name: /^Durch die Fassung/ }));
    await userEvent.click(submit());
    expect(await screen.findByText(errorText('preview_expired'))).toBeInTheDocument();
    expect(ctx.started).not.toHaveBeenCalled();
    // No new preview by itself: only when the owner asks.
    expect(previewRestore).toHaveBeenCalledTimes(1);
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau neu laden' }));
    expect(await screen.findByText('2 Dateien gibt es dort in einer anderen Fassung:')).toBeInTheDocument();
    expect(previewRestore).toHaveBeenCalledTimes(2);
    // The choice to replace is asked again for what the new preview shows.
    expect(screen.getByRole('radio', { name: 'Behalten. Nur Fehlendes zurückholen.' })).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: /^Durch die Fassung/ }));
    await userEvent.click(submit());
    expect(vi.mocked(startRestore).mock.calls[1]![3].to).toEqual({ kind: 'original', replace: true, previewId: 'p2' });
    expect(ctx.started).toHaveBeenCalledExactlyOnceWith('w2');
  });

  it('asks for the preview once when it opens, not again when it renders again', async () => {
    vi.mocked(previewRestore).mockResolvedValue(preview);
    const onClose = vi.fn();
    const ctx = context();
    const view = render(<OriginalPlaceDialog ctx={ctx} onClose={onClose} />);
    await screen.findByText('Die App hat nachgesehen, was dort schon liegt:');
    view.rerender(<OriginalPlaceDialog ctx={{ ...ctx }} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('radio', { name: /^Durch die Fassung/ }));
    expect(previewRestore).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['target_unreachable', 'Lokale Platte ist gerade nicht erreichbar. Versuch es später noch einmal.'],
    ['target_timed_out', 'Lokale Platte hat nicht rechtzeitig geantwortet. Versuch es gleich noch einmal.'],
    ['target_busy', 'In Lokale Platte läuft gerade ein anderer Zugriff (etwa ein Herunterladen), ein Aufräumen oder ein Löschen. Versuch es noch einmal, wenn das fertig ist.'],
  ] as const)('says %s in the words of the page and offers the preview again', async (code, sentence) => {
    vi.mocked(previewRestore).mockRejectedValueOnce(new ApiFailure(409, code));
    vi.mocked(previewRestore).mockResolvedValueOnce(preview);
    render(<OriginalPlaceDialog ctx={context()} onClose={vi.fn()} />);
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(screen.queryByText(errorText(code))).not.toBeInTheDocument();
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau neu laden' }));
    expect(await screen.findByText('Die App hat nachgesehen, was dort schon liegt:')).toBeInTheDocument();
  });

  it('can be closed while it previews and changes nothing when the late answer comes', async () => {
    const answer = deferred<PreviewResponse>();
    vi.mocked(previewRestore).mockReturnValue(answer.promise);
    const onClose = vi.fn();
    const view = render(<OriginalPlaceDialog ctx={context()} onClose={onClose} />);
    expect(screen.getByText('Lädt \u2026')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    view.unmount();
    await act(async () => {
      answer.resolve(preview);
      await answer.promise;
    });
    expect(screen.queryByText('Die App hat nachgesehen, was dort schon liegt:')).not.toBeInTheDocument();
    expect(startRestore).not.toHaveBeenCalled();
  });

  it('can be closed while the restore is asked for, and a late answer starts no progress', async () => {
    vi.mocked(previewRestore).mockResolvedValue(preview);
    const started = deferred<{ runId: string }>();
    vi.mocked(startRestore).mockReturnValue(started.promise);
    const ctx = context();
    const onClose = vi.fn();
    const view = render(<OriginalPlaceDialog ctx={ctx} onClose={onClose} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Zurückholen' }));
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();
    await act(async () => {
      started.resolve({ runId: 'late' });
      await started.promise;
    });
    expect(ctx.started).not.toHaveBeenCalled();
  });

  it('says why the server refused the restore and stays open', async () => {
    vi.mocked(previewRestore).mockResolvedValue(preview);
    vi.mocked(startRestore).mockRejectedValue(new ApiFailure(400, 'invalid_input'));
    vi.mocked(startRestore).mockRejectedValueOnce(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'paths' }));
    const onClose = vi.fn();
    render(<OriginalPlaceDialog ctx={context()} onClose={onClose} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Zurückholen' }));
    expect(await screen.findByText('Wähle höchstens 1000 Einträge oder den Ordner darüber.')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(submit()).not.toHaveAttribute('aria-disabled'));
  });

  describe('a container', () => {
    const APPDATA = '/mnt/user/appdata/nextcloud';
    const box = () => screen.queryByRole('checkbox', { name: 'Nextcloud dafür kurz anhalten (empfohlen)' });
    const forContainer = () => context({ itemId: 'c1', itemName: 'Nextcloud', place: APPDATA, root: APPDATA, container: true });

    it('shows „Nextcloud dafür kurz anhalten (empfohlen)", ticked, with the explanation, for a container', async () => {
      vi.mocked(previewRestore).mockResolvedValue(preview);
      vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
      render(<OriginalPlaceDialog ctx={forContainer()} stoppable onClose={vi.fn()} />);
      await screen.findByText('Die App hat nachgesehen, was dort schon liegt:');
      expect(box()).toBeChecked();
      expect(screen.getByText('Die App hält Nextcloud an, holt die Dateien zurück und startet ihn wieder.')).toBeInTheDocument();
      expect(previewRestore).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, PATHS, APPDATA);
      await userEvent.click(submit());
      expect(startRestore).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, {
        paths: PATHS, to: { kind: 'original', replace: false, previewId: 'p1' }, root: APPDATA, stopContainer: true,
      });
    });

    it('unticked sends stopContainer false', async () => {
      vi.mocked(previewRestore).mockResolvedValue(preview);
      vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
      render(<OriginalPlaceDialog ctx={forContainer()} stoppable onClose={vi.fn()} />);
      await screen.findByText('Die App hat nachgesehen, was dort schon liegt:');
      await userEvent.click(box()!);
      expect(box()).not.toBeChecked();
      await userEvent.click(submit());
      expect(startRestore).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, {
        paths: PATHS, to: { kind: 'original', replace: false, previewId: 'p1' }, root: APPDATA, stopContainer: false,
      });
    });

    it('hold checkbox names the group', async () => {
      vi.mocked(previewRestore).mockResolvedValue(preview);
      vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
      render(<OriginalPlaceDialog ctx={forContainer()} stoppable group={['MariaDB', 'Redis']} onClose={vi.fn()} />);
      await screen.findByText('Die App hat nachgesehen, was dort schon liegt:');
      expect(box()).toBeChecked();
      expect(screen.getByText('Die App hält Nextcloud und MariaDB, Redis an, holt die Dateien zurück und startet sie wieder.')).toBeInTheDocument();
      expect(screen.queryByText('Die App hält Nextcloud an, holt die Dateien zurück und startet ihn wieder.')).not.toBeInTheDocument();
      await userEvent.click(submit());
      expect(startRestore).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, {
        paths: PATHS, to: { kind: 'original', replace: false, previewId: 'p1' }, root: APPDATA, stopContainer: true,
      });
    });

    it('an empty group keeps the sentence of one container', async () => {
      vi.mocked(previewRestore).mockResolvedValue(preview);
      render(<OriginalPlaceDialog ctx={forContainer()} stoppable group={[]} onClose={vi.fn()} />);
      await screen.findByText('Die App hat nachgesehen, was dort schon liegt:');
      expect(screen.getByText('Die App hält Nextcloud an, holt die Dateien zurück und startet ihn wieder.')).toBeInTheDocument();
    });

    it('a removed container previews and restores with area=docker', async () => {
      vi.mocked(previewRestore).mockResolvedValue(preview);
      vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
      render(<OriginalPlaceDialog ctx={{ ...forContainer(), area: 'docker' }} onClose={vi.fn()} />);
      await screen.findByText('Die App hat nachgesehen, was dort schon liegt:');
      expect(box()).not.toBeInTheDocument();
      expect(previewRestore).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, PATHS, APPDATA, 'docker');
      await userEvent.click(submit());
      expect(startRestore).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, {
        paths: PATHS, to: { kind: 'original', replace: false, previewId: 'p1' }, root: APPDATA,
      }, 'docker');
    });

    it('shows no box for a container the overview does not offer', async () => {
      vi.mocked(previewRestore).mockResolvedValue(preview);
      render(<OriginalPlaceDialog ctx={forContainer()} onClose={vi.fn()} />);
      await screen.findByText('Die App hat nachgesehen, was dort schon liegt:');
      expect(box()).not.toBeInTheDocument();
    });

    it('shows no such box for a folder', async () => {
      vi.mocked(previewRestore).mockResolvedValue(preview);
      vi.mocked(startRestore).mockResolvedValue({ runId: 'w1' });
      render(<OriginalPlaceDialog ctx={context()} stoppable onClose={vi.fn()} />);
      await screen.findByText('Die App hat nachgesehen, was dort schon liegt:');
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
      expect(screen.queryByText(/kurz anhalten/)).not.toBeInTheDocument();
      await userEvent.click(submit());
      expect(vi.mocked(startRestore).mock.calls[0]![3]).not.toHaveProperty('stopContainer');
      expect(vi.mocked(startRestore).mock.calls[0]![3]).not.toHaveProperty('root');
    });
  });
});
