import type { LiveRun, RunDetail, RunStep } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, cancelRun, getRun } from '../api.ts';
import { formatBytes, formatStep } from '../format.ts';
import { programHost } from '../program/host.ts';
import { t } from '../strings.ts';
import { RestoreHostContext } from './host.tsx';
import { outcomeOf, RestoreProgress } from './RestoreProgress.tsx';
import { targetFailureText } from './RestoreView.tsx';

let streamRun: LiveRun | null = null;
const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getRun: vi.fn(),
  cancelRun: vi.fn(),
}));
vi.mock('../events.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../events.ts')>()),
  useLiveRun: () => streamRun,
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const PLACE = '/mnt/user/Dokumente';

function step(code: RunStep['code'], data: RunStep['data'] = {}, level: RunStep['level'] = 'info'): RunStep {
  return { at: '2026-12-01T10:00:00', itemName: 'Dokumente', level, code, data, detail: null };
}

const startedKeep = step('restore_started', {
  targetName: 'Lokale Platte', stateTime: '2026-11-28T03:12:00', destination: PLACE, mode: 'keep', count: 2, whole: 0,
});
const startedFolder = step('restore_started', {
  targetName: 'Lokale Platte', stateTime: '2026-11-28T03:12:00', destination: '/mnt/user/Fotos', mode: 'new_folder', count: 2, whole: 0,
});

function runOf(partial: Partial<RunDetail>): RunDetail {
  return {
    id: 'w1', kind: 'restore', trigger: 'manual', scope: { kind: 'item', itemId: 'i1' }, queuedAt: '2026-12-01T10:00:00',
    startedAt: '2026-12-01T10:00:00', finishedAt: null, result: null, newBytes: 0, itemCount: 1, areas: ['folders'],
    scopeName: 'Dokumente', steps: [startedKeep], ...partial,
  };
}

function finished(result: RunDetail['result'], steps: RunStep[]): RunDetail {
  return runOf({ result, finishedAt: '2026-12-01T10:05:00', steps });
}

let client: QueryClient;

function show() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RestoreProgress runId="w1" itemName="Dokumente" targetName="Lokale Platte" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  streamRun = null;
});

afterEach(() => {
  client.clear();
});

describe('RestoreProgress', () => {
  it('says that it waits, and can be cancelled meanwhile', async () => {
    vi.mocked(getRun).mockResolvedValue(runOf({ startedAt: null, steps: [] }));
    vi.mocked(cancelRun).mockResolvedValue();
    show();
    expect(await screen.findByText('Wartet, bis die Arbeit davor fertig ist.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    expect(cancelRun).toHaveBeenCalledExactlyOnceWith('w1');
  });

  it('shows how far it is while it runs, and cancels exactly this run', async () => {
    vi.mocked(getRun).mockResolvedValue(runOf({}));
    vi.mocked(cancelRun).mockResolvedValue();
    streamRun = {
      id: 'w1', itemName: null, itemIndex: 1, itemCount: 1, percent: 0.43, waiting: 0,
      restore: { itemName: 'Dokumente', targetName: 'Lokale Platte', doneBytes: 43, totalBytes: 100 },
    };
    show();
    expect(await screen.findByText('Wiederherstellen läuft: \u201eDokumente\u201c aus Lokale Platte, 43 %')).toBeInTheDocument();
    const cancel = screen.getByRole('button', { name: 'Abbrechen' });
    await userEvent.click(cancel);
    expect(cancelRun).toHaveBeenCalledExactlyOnceWith('w1');
    // Pressed once: locked until the run is over, so a second press cannot reach another run.
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(cancel);
    expect(cancelRun).toHaveBeenCalledTimes(1);
  });

  it('takes no progress of another run', async () => {
    vi.mocked(getRun).mockResolvedValue(runOf({}));
    streamRun = {
      id: 'other', itemName: null, itemIndex: 1, itemCount: 1, percent: 0.9, waiting: 0,
      restore: { itemName: 'Fotos', targetName: 'SFTP', doneBytes: 9, totalBytes: 10 },
    };
    show();
    expect(await screen.findByText('Wiederherstellen läuft: \u201eDokumente\u201c aus Lokale Platte')).toBeInTheDocument();
    expect(screen.queryByText(/90 %/)).not.toBeInTheDocument();
  });

  it('says when it is done, with a way to the log', async () => {
    vi.mocked(getRun).mockResolvedValue(
      finished('ok', [startedKeep, step('restore_done', { files: 2, skipped: 1, bytes: 10, destination: PLACE })]),
    );
    show();
    expect(await screen.findByText('Fertig: 2 Dateien nach /mnt/user/Dokumente zurückgeholt, 1 behalten.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Protokoll' })).toHaveAttribute('href', '/protokoll');
    expect(screen.queryByRole('button', { name: 'Abbrechen' })).not.toBeInTheDocument();
  });

  it('says done without kept files and for one file', async () => {
    vi.mocked(getRun).mockResolvedValue(finished('ok', [startedKeep, step('restore_done', { files: 1, skipped: 0, bytes: 1, destination: PLACE })]));
    show();
    expect(await screen.findByText('Fertig: 1 Datei nach /mnt/user/Dokumente zurückgeholt.')).toBeInTheDocument();
  });

  it('says done with a warning when files could not be written, with the numbers of the run, never as checked', async () => {
    vi.mocked(getRun).mockResolvedValue(
      finished('warning', [
        startedKeep,
        step('restore_file_failed', { path: '/a.pdf' }, 'warning'),
        step('restore_more_failed', { count: 2 }, 'warning'),
        step('restore_incomplete', { files: 5, skipped: 1, destination: PLACE, failed: 3 }, 'warning'),
      ]),
    );
    show();
    const text = await screen.findByText(
      'Fertig mit Warnung: 5 Dateien nach /mnt/user/Dokumente zurückgeholt, 1 behalten. 3 Dateien ließen sich nicht schreiben. Das Protokoll nennt sie.',
    );
    expect(text).toBeInTheDocument();
    expect(screen.queryByText(/geprüft|Prüfung/)).not.toBeInTheDocument();
  });

  it('counts the failed files of the steps when the run holds no end step', async () => {
    vi.mocked(getRun).mockResolvedValue(
      finished('warning', [startedKeep, step('restore_file_failed', { path: '/a.pdf' }, 'warning'), step('restore_more_failed', { count: 2 }, 'warning')]),
    );
    show();
    expect(await screen.findByText('Fertig mit Warnung: 3 Dateien ließen sich nicht schreiben. Das Protokoll nennt sie.')).toBeInTheDocument();
  });

  it('names the paths it left out', async () => {
    vi.mocked(getRun).mockResolvedValue(
      finished('warning', [
        startedKeep,
        step('restore_path_skipped', { path: '/Verträge/Miete.pdf', why: 'link' }, 'warning'),
        step('restore_path_skipped', { count: 4 }, 'warning'),
        step('restore_done', { files: 2, skipped: 0, bytes: 1, destination: PLACE }),
      ]),
    );
    show();
    expect(
      await screen.findByText(
        'Verträge/Miete.pdf lässt die App aus: Dort, auf dem Weg dorthin oder darin liegt eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hake einzelne Dateien daraus an oder hol es in einen anderen Ordner.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText('4 weitere Einträge lässt die App aus: Dort, auf dem Weg dorthin oder darin liegt jeweils eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hake einzelne Dateien daraus an oder hol sie in einen anderen Ordner.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Fertig: 2 Dateien nach /mnt/user/Dokumente zurückgeholt.')).toBeInTheDocument();
  });

  it('says that the place changed since the preview', async () => {
    vi.mocked(getRun).mockResolvedValue(finished('warning', [startedKeep, step('restore_preview_changed', { count: 0 }, 'warning')]));
    show();
    expect(
      await screen.findByText('Seit der Vorschau hat sich dort etwas geändert. Die App hat nichts ersetzt. Öffne \u201aAn den alten Platz\u2018 noch einmal.'),
    ).toBeInTheDocument();
  });

  it('says that the check after the restore found differences', async () => {
    vi.mocked(getRun).mockResolvedValue(finished('error', [startedKeep, step('restore_verify_failed', { destination: PLACE }, 'error')]));
    show();
    expect(await screen.findByText('Die Prüfung nach dem Zurückholen hat Abweichungen gefunden. Hol es noch einmal zurück.')).toBeInTheDocument();
  });

  it('says that there was no free name for the new folder', async () => {
    vi.mocked(getRun).mockResolvedValue(
      finished('error', [startedFolder, step('restore_folder_exists', { destination: '/mnt/user/Fotos' }, 'error')]),
    );
    show();
    expect(await screen.findByText('Die App fand keinen freien Namen für den neuen Ordner. Wähle einen anderen Ordner.')).toBeInTheDocument();
  });

  it('says what a cancel left, by where it went', async () => {
    vi.mocked(getRun).mockResolvedValue(finished('cancelled', [startedKeep, step('cancelled', { destination: PLACE }, 'warning')]));
    const first = show();
    expect(
      await screen.findByText(
        'Abgebrochen. Was schon zurückgeholt war, liegt dort. Die Datei, an der die App gerade schrieb, kann unvollständig sein: Hol sie noch einmal zurück und wähle dabei \u201eErsetzen\u201c.',
      ),
    ).toBeInTheDocument();
    first.unmount();
    client.clear();

    vi.mocked(getRun).mockResolvedValue(
      finished('cancelled', [startedFolder, step('cancelled', { destination: '/mnt/user/Fotos/Dokumente (Stand 2026-11-28 03-12)' }, 'warning')]),
    );
    show();
    expect(
      await screen.findByText(
        'Abgebrochen. Was schon zurückgeholt war, liegt dort. Die Datei, an der die App gerade schrieb, kann unvollständig sein: Hol sie noch einmal zurück.',
      ),
    ).toBeInTheDocument();
  });

  it('says that nothing came back when it was cancelled before anything was written', async () => {
    vi.mocked(getRun).mockResolvedValue(finished('cancelled', [startedKeep, step('cancelled', {}, 'warning')]));
    show();
    expect(await screen.findByText('Abgebrochen. Es wurde nichts zurückgeholt.')).toBeInTheDocument();
    expect(screen.queryByText(/unvollständig/)).not.toBeInTheDocument();
  });

  it('says where files may lie when it failed after something was written', async () => {
    vi.mocked(getRun).mockResolvedValue(
      finished('error', [startedKeep, step('restore_failed', { reason: 'other', targetName: 'Lokale Platte', destination: PLACE }, 'error')]),
    );
    show();
    expect(await screen.findByText('Das Zurückholen hat nicht geklappt. Das Protokoll sagt, warum.')).toBeInTheDocument();
    expect(screen.getByText('Was schon zurückgeholt war, liegt in /mnt/user/Dokumente.')).toBeInTheDocument();
  });

  it('says what a stop left, by who wrote the step', async () => {
    // The run itself, before anything was written.
    vi.mocked(getRun).mockResolvedValue(finished('interrupted', [startedKeep, step('interrupted', {}, 'warning')]));
    const first = show();
    expect(await screen.findByText('Unterbrochen, weil die App angehalten oder neu gestartet wurde. Es wurde nichts zurückgeholt.')).toBeInTheDocument();
    first.unmount();
    client.clear();

    // M10: the server at its next start, for a run that only waited (no line restore_started): nothing came back.
    vi.mocked(getRun).mockResolvedValue(finished('interrupted', [{ ...step('interrupted', {}, 'warning'), itemName: null }]));
    const waited = show();
    expect(await screen.findByText('Unterbrochen, weil die App angehalten oder neu gestartet wurde. Es wurde nichts zurückgeholt.')).toBeInTheDocument();
    expect(screen.queryByText(/Zeile zum Beginn/)).not.toBeInTheDocument();
    waited.unmount();
    client.clear();

    // The server at its next start after a hard stop: restic may have written by then.
    vi.mocked(getRun).mockResolvedValue(
      finished('interrupted', [startedKeep, { ...step('interrupted', {}, 'warning'), itemName: null }]),
    );
    show();
    expect(
      await screen.findByText(
        'Unterbrochen, weil die App angehalten oder neu gestartet wurde. Was schon zurückgeholt war, liegt an dem Ort, den die Zeile zum Beginn nennt; die Datei, an der die App gerade schrieb, kann unvollständig sein. Hol es noch einmal zurück.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/nichts zurückgeholt/)).not.toBeInTheDocument();
  });

  it('says that it failed and where to read why', async () => {
    vi.mocked(getRun).mockResolvedValue(finished('error', [startedKeep, step('restore_failed', { reason: 'other', targetName: 'Lokale Platte' }, 'error')]));
    show();
    expect(await screen.findByText('Das Zurückholen hat nicht geklappt. Das Protokoll sagt, warum.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Protokoll' })).toBeInTheDocument();
  });

  // I1 of the whole-branch review: a whole restore writes no restore_* step; its own steps say how it ended.
  describe('a whole restore', () => {
    const whole = (code: RunStep['code'], data: RunStep['data'] = {}, level: RunStep['level'] = 'info'): RunStep => ({
      ...step(code, data, level), itemName: 'Nextcloud',
    });
    const aside = whole('whole_restore_set_aside', { path: '/mnt/user/appdata/nextcloud', aside: 'nextcloud.alt-2026-12-03-1200' });
    const lines = () => screen.getAllByText((_, element) => element?.classList.contains('rs-progress-line') === true && element.querySelector('a') === null)
      .map((element) => element.textContent);

    it('that ended ok says „Nextcloud ganz zurückgespielt.“', async () => {
      vi.mocked(getRun).mockResolvedValue(finished('ok', [
        whole('container_stopped'), aside, whole('whole_restore_done'), whole('container_started'),
      ]));
      show();
      expect(await screen.findByText('Nextcloud ganz zurückgespielt.')).toBeInTheDocument();
      expect(lines()).toEqual(['Nextcloud ganz zurückgespielt.']);
      expect(screen.getByRole('link', { name: 'Protokoll' })).toBeInTheDocument();
    });

    it('that ended with a warning names the template that was not written', async () => {
      vi.mocked(getRun).mockResolvedValue(finished('warning', [
        whole('container_stopped'), aside, whole('template_write_failed', {}, 'warning'), whole('whole_restore_done'), whole('container_started'),
      ]));
      show();
      expect(await screen.findByText('Nextcloud ganz zurückgespielt.')).toBeInTheDocument();
      expect(lines()).toEqual([
        'Nextcloud ganz zurückgespielt.', 'Die Unraid-Vorlage von Nextcloud ließ sich nicht anlegen. Die Daten sind zurück.',
      ]);
    });

    it('names the copy it kept and the container gone from Docker', async () => {
      vi.mocked(getRun).mockResolvedValue(finished('ok', [
        whole('whole_restore_kept_copy'), aside, whole('whole_restore_done'), whole('whole_restore_container_gone', { template: 1 }),
      ]));
      show();
      expect(await screen.findByText('Nextcloud ganz zurückgespielt.')).toBeInTheDocument();
      expect(lines()).toEqual([
        'Nextcloud ganz zurückgespielt.', t.log.steps.whole_restore_kept_copy, t.docker.whole.goneAfter('Nextcloud'),
      ]);
    });

    it('that ended with an error keeps „Das Zurückholen hat nicht geklappt.“', async () => {
      vi.mocked(getRun).mockResolvedValue(finished('error', [
        whole('container_stopped'), whole('whole_restore_failed', { path: '/mnt/user/appdata/nextcloud', phase: 'restore' }, 'error'),
        whole('whole_restore_undone', { path: '/mnt/user/appdata/nextcloud' }), whole('container_started'),
      ]));
      show();
      expect(await screen.findByText('Das Zurückholen hat nicht geklappt. Das Protokoll sagt, warum.')).toBeInTheDocument();
      expect(screen.queryByText('Nextcloud ganz zurückgespielt.')).not.toBeInTheDocument();
    });

    // (a) of the second order: the data are back, only the start failed; the box says both.
    it('data back and the start failed: says both, not „Das Zurückholen hat nicht geklappt.“', async () => {
      const failed = whole('container_start_failed', {}, 'error');
      vi.mocked(getRun).mockResolvedValue(finished('error', [whole('container_stopped'), aside, whole('whole_restore_done'), failed]));
      show();
      expect(await screen.findByText('Nextcloud ganz zurückgespielt.')).toBeInTheDocument();
      expect(lines()).toEqual(['Nextcloud ganz zurückgespielt.', formatStep(failed, 'restore')]);
      expect(screen.queryByText(/Das Zurückholen hat nicht geklappt/)).not.toBeInTheDocument();
    });

    it('data back: names a container not healthy and one gone before its start', async () => {
      const unhealthy = whole('container_not_healthy', {}, 'warning');
      const gone = { ...whole('container_gone_before_start', {}, 'warning'), itemName: 'MariaDB' };
      vi.mocked(getRun).mockResolvedValue(finished('warning', [aside, whole('whole_restore_done'), gone, unhealthy]));
      show();
      expect(await screen.findByText('Nextcloud ganz zurückgespielt.')).toBeInTheDocument();
      expect(lines()).toEqual(['Nextcloud ganz zurückgespielt.', formatStep(gone, 'restore'), formatStep(unhealthy, 'restore')]);
    });

    // (b) of the second order: a restart of the app ended it after it had begun.
    it('interrupted by a restart after it began: says so and points to the log', async () => {
      vi.mocked(getRun).mockResolvedValue(finished('interrupted', [whole('container_stopped'), aside, whole('interrupted', {}, 'warning')]));
      show();
      expect(await screen.findByText(
        'Das Zurückspielen wurde durch einen Neustart der App unterbrochen. Was die App danach aufgeräumt hat, steht im Protokoll.',
      )).toBeInTheDocument();
      expect(lines()).toHaveLength(1);
      expect(screen.queryByText(/nichts zurückgeholt/)).not.toBeInTheDocument();
    });

    it('interrupted before it touched anything: the sentence of today stays', async () => {
      vi.mocked(getRun).mockResolvedValue(finished('interrupted', [whole('interrupted', {}, 'warning')]));
      show();
      expect(await screen.findByText('Unterbrochen, weil die App angehalten oder neu gestartet wurde. Es wurde nichts zurückgeholt.')).toBeInTheDocument();
      expect(screen.queryByText(/Neustart der App unterbrochen/)).not.toBeInTheDocument();
    });
  });

  // „Nur Docker“ (21.12.2026): a run that only puts the Unraid template back writes neither restore_* nor
  // whole_restore_done; its own steps say what became of the template, never „… hat nicht geklappt“.
  describe('only the template („Nur Docker“)', () => {
    const only = (code: RunStep['code'], data: RunStep['data'] = {}, level: RunStep['level'] = 'info'): RunStep => ({
      ...step(code, data, level), itemName: 'Nextcloud',
    });
    const lines = () => screen.getAllByText((_, element) => element?.classList.contains('rs-progress-line') === true && element.querySelector('a') === null)
      .map((element) => element.textContent);

    it('written, the container gone from Docker: says both, the template first', async () => {
      const written = only('template_written');
      const next = only('template_install_next');
      vi.mocked(getRun).mockResolvedValue(finished('ok', [written, next]));
      show();
      expect(await screen.findByText(formatStep(written, 'restore'))).toBeInTheDocument();
      expect(lines()).toEqual([formatStep(written, 'restore'), formatStep(next, 'restore')]);
      expect(screen.queryByText(/Das Zurückholen hat nicht geklappt/)).not.toBeInTheDocument();
    });

    it('a template that is there already: says that nothing was changed', async () => {
      const kept = only('template_kept');
      vi.mocked(getRun).mockResolvedValue(finished('ok', [kept]));
      show();
      expect(await screen.findByText(formatStep(kept, 'restore'))).toBeInTheDocument();
      expect(lines()).toEqual([formatStep(kept, 'restore')]);
    });

    it.each([
      ['template_write_failed', { alone: 1 }],
      ['template_not_mounted', {}],
      ['template_not_in_state', {}],
    ] as const)('%s: says why no template came, not „… hat nicht geklappt“', async (code, data) => {
      const failed = only(code, data, 'warning');
      vi.mocked(getRun).mockResolvedValue(finished('warning', [failed]));
      show();
      expect(await screen.findByText(formatStep(failed, 'restore'))).toBeInTheDocument();
      expect(lines()).toEqual([formatStep(failed, 'restore')]);
      expect(formatStep(failed, 'restore')).not.toContain('Die Daten sind zurück');
    });

    it('ended with an error before anything was read: the general sentence stays', async () => {
      vi.mocked(getRun).mockResolvedValue(finished('error', [only('whole_restore_changed', {}, 'error')]));
      show();
      expect(await screen.findByText('Das Zurückholen hat nicht geklappt. Das Protokoll sagt, warum.')).toBeInTheDocument();
    });
  });

  // Etappe 5: a whole VM writes no restore_* step either; its own steps name the VM.
  describe('a whole VM restore', () => {
    const VM = 'Windows 11';
    const vm = (code: RunStep['code'], data: RunStep['data'] = {}, level: RunStep['level'] = 'info'): RunStep => ({
      ...step(code, data, level), itemName: VM,
    });
    const restored = vm('vm_restored', { stateTime: '2026-12-05T04:12:00' });
    const lines = () => screen.getAllByText((_, element) => element?.classList.contains('rs-progress-line') === true && element.querySelector('a') === null)
      .map((element) => element.textContent);

    it('a whole VM restore names the VM', async () => {
      vi.mocked(getRun).mockResolvedValue(finished('ok', [vm('vm_shut_down', { seconds: 41 }), restored, vm('vm_started')]));
      show();
      await waitFor(() => expect(lines()).toEqual([formatStep(restored, 'restore')]));
      expect(lines()[0]).toContain(VM);
      expect(screen.queryByText(/Fertig/)).not.toBeInTheDocument();
      expect(screen.queryByText(/nicht geklappt/)).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Protokoll' })).toBeInTheDocument();
    });

    it('back and created anew, the start failed: says all three, each with the VM', async () => {
      const defined = vm('vm_defined');
      const startFailed = vm('vm_start_failed', {}, 'error');
      vi.mocked(getRun).mockResolvedValue(finished('error', [restored, defined, startFailed]));
      show();
      await waitFor(() => expect(lines()).toEqual([formatStep(restored, 'restore'), formatStep(defined, 'restore'), formatStep(startFailed, 'restore')]));
      expect(lines().every((line) => line?.includes(VM))).toBe(true);
      expect(screen.queryByText(/nicht geklappt/)).not.toBeInTheDocument();
    });

    it('interrupted after the first replacing: the general sentence, then what is back and what not', async () => {
      const interrupted = vm('vm_restore_interrupted', { back: 'vdisk1.img', notYet: 'vdisk2.img' }, 'error');
      vi.mocked(getRun).mockResolvedValue(finished('error', [vm('vm_shut_down', { seconds: 12 }), interrupted]));
      show();
      await waitFor(() => expect(lines()).toEqual([t.restore.failed, formatStep(interrupted, 'restore')]));
      expect(lines()[1]).toContain(VM);
    });

    it('B1: started during the restore before anything was replaced: never „ganz zurückgespielt"', async () => {
      const notOff = vm('vm_restore_not_off', { untouched: 1 }, 'error');
      vi.mocked(getRun).mockResolvedValue(finished('error', [vm('vm_shut_down', { seconds: 12 }), notOff]));
      show();
      await waitFor(() => expect(lines()).toEqual([t.restore.failed, formatStep(notOff, 'restore')]));
      expect(lines()[1]).toContain('nicht ausgeschaltet');
      expect(screen.queryByText(/ganz zurückgespielt/)).not.toBeInTheDocument();
    });

    it('B7: started by someone at the end: the restore is told, and that it was started meanwhile', async () => {
      const meanwhile = vm('vm_started_meanwhile', {}, 'warning');
      vi.mocked(getRun).mockResolvedValue(finished('warning', [vm('vm_shut_down', { seconds: 12 }), restored, meanwhile]));
      show();
      await waitFor(() => expect(lines()).toEqual([formatStep(restored, 'restore'), formatStep(meanwhile, 'restore')]));
      expect(lines()[1]).toContain('während des Zurückspielens gestartet');
    });

    it('B6 and B11: another restore not finished; the first replace failed', async () => {
      const open = vm('vm_restore_other_open', { name: 'Ubuntu Server' }, 'error');
      vi.mocked(getRun).mockResolvedValue(finished('error', [open]));
      const view = show();
      await waitFor(() => expect(lines()).toEqual([t.restore.failed, formatStep(open, 'restore')]));
      view.unmount();
      const swap = vm('whole_restore_failed', { path: VM, phase: 'swap' }, 'error');
      const untouched = vm('vm_restore_left_untouched');
      vi.mocked(getRun).mockResolvedValue(finished('error', [vm('vm_shut_down', { seconds: 12 }), swap, untouched, vm('vm_started')]));
      show();
      await waitFor(() => expect(lines()).toEqual([t.restore.failed, formatStep(swap, 'restore'), formatStep(untouched, 'restore')]));
    });

    it('cancelled before anything was replaced: names the VM unchanged', async () => {
      const untouched = vm('vm_restore_left_untouched');
      vi.mocked(getRun).mockResolvedValue(finished('cancelled', [vm('vm_shut_down', { seconds: 12 }), untouched, vm('cancelled', {}, 'warning')]));
      show();
      await waitFor(() => expect(lines()).toEqual([formatStep(untouched, 'restore')]));
      expect(screen.queryByText(/Was schon zurückgeholt war/)).not.toBeInTheDocument();
    });
  });

  it('offers to try again when the run cannot be read', async () => {
    vi.mocked(getRun).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    vi.mocked(getRun).mockResolvedValue(finished('ok', [startedKeep, step('restore_done', { files: 2, skipped: 0, bytes: 1, destination: PLACE })]));
    show();
    expect(await screen.findByText('Der Server antwortet nicht. Läuft der Container?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    await waitFor(() => expect(screen.getByText('Fertig: 2 Dateien nach /mnt/user/Dokumente zurückgeholt.')).toBeInTheDocument());
  });
});

describe('RestoreProgress: the look', () => {
  const kindIn = (container: HTMLElement) => container.querySelector('svg.si')?.getAttribute('data-kind');

  it('a running restore shows the run shape, its sentence and the bar', async () => {
    vi.mocked(getRun).mockResolvedValue(runOf({}));
    streamRun = {
      id: 'w1', itemName: null, itemIndex: 1, itemCount: 1, percent: 0.43, waiting: 0,
      restore: { itemName: 'Dokumente', targetName: 'Lokale Platte', doneBytes: 43, totalBytes: 100 },
    };
    const { container } = show();
    const sentence = await screen.findByText('Wiederherstellen läuft: \u201eDokumente\u201c aus Lokale Platte, 43 %');
    const card = container.querySelector('section.rs-progress')!;
    expect(kindIn(card as HTMLElement)).toBe('run');
    expect(card.contains(sentence)).toBe(true);
    // The shape is no word of its own: the sentence says it all.
    expect(card.querySelector('svg.si')).toHaveAttribute('aria-hidden', 'true');
    expect(card.querySelector<HTMLElement>('.pr > .pr-fill')?.style.width).toBe('43%');
    expect(screen.getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument();
  });

  it('shows no bar while it only waits', async () => {
    vi.mocked(getRun).mockResolvedValue(runOf({ startedAt: null, steps: [] }));
    const { container } = show();
    await screen.findByText('Wartet, bis die Arbeit davor fertig ist.');
    expect(kindIn(container)).toBe('run');
    expect(container.querySelector('.pr')).toBeNull();
  });

  it('the result shows the ok, warning or error shape with its words', async () => {
    vi.mocked(getRun).mockResolvedValueOnce(
      finished('ok', [startedKeep, step('restore_done', { files: 2, skipped: 0, bytes: 10, destination: PLACE })]),
    );
    const ok = show();
    expect(await screen.findByText('Fertig: 2 Dateien nach /mnt/user/Dokumente zurückgeholt.')).toBeInTheDocument();
    expect(kindIn(ok.container)).toBe('ok');
    expect(ok.container.querySelector('.pr')).toBeNull();
    ok.unmount();

    vi.mocked(getRun).mockResolvedValueOnce(
      finished('warning', [startedKeep, step('restore_incomplete', { files: 5, skipped: 1, destination: PLACE, failed: 3 }, 'warning')]),
    );
    const warning = show();
    expect(await screen.findByText(/^Fertig mit Warnung: 5 Dateien/)).toBeInTheDocument();
    expect(kindIn(warning.container)).toBe('warning');
    warning.unmount();

    vi.mocked(getRun).mockResolvedValueOnce(
      finished('error', [startedKeep, step('restore_failed', { reason: 'other', targetName: 'Lokale Platte' }, 'error')]),
    );
    const error = show();
    expect(await screen.findByText('Das Zurückholen hat nicht geklappt. Das Protokoll sagt, warum.')).toBeInTheDocument();
    expect(kindIn(error.container)).toBe('error');
  });

  it('a cancelled restore is no failure: the off shape with its words', async () => {
    vi.mocked(getRun).mockResolvedValue(finished('cancelled', [startedKeep, step('cancelled', {}, 'warning')]));
    const { container } = show();
    await waitFor(() => expect(kindIn(container)).toBe('off'));
  });
});

// Etappe 8 (Design 5.7, N1): what the program says after the files of a container or a VM came into a new folder, and
// when the drive has no room for a disk file.
describe('the program with containers and VMs', () => {
  const PROGRAM = programHost({ name: 'Lokale Platte', kind: 'local' });
  const INTO = 'C:\\Users\\Downloads\\nextcloud (Stand 2026-11-28 03-12)';
  const done = (areas: RunDetail['areas'], result: RunDetail['result'] = 'ok') => runOf({
    result, finishedAt: '2026-12-01T10:05:00', areas,
    steps: [startedFolder, step('restore_done', { files: 3, skipped: 0, bytes: 10, destination: INTO })],
  });

  it('after a container or a VM into a new folder the program says containerDone or vmDone', async () => {
    const said = PROGRAM.texts.done(3, INTO, 0);
    expect(outcomeOf(done(['docker']), PROGRAM)).toEqual([said, t.program.restore.containerDone]);
    expect(outcomeOf(done(['vms']), PROGRAM)).toEqual([said, t.program.restore.vmDone]);
    // With a warning too: what came is there.
    const incomplete = runOf({
      result: 'warning', finishedAt: '2026-12-01T10:05:00', areas: ['vms'],
      steps: [startedFolder, step('restore_incomplete', { files: 1, skipped: 0, failed: 1, destination: INTO }, 'warning')],
    });
    expect(outcomeOf(incomplete, PROGRAM).at(-1)).toBe(t.program.restore.vmDone);
    // A folder, a run that wrote nothing, and the app: as before.
    expect(outcomeOf(done(['folders']), PROGRAM)).toEqual([said]);
    const failed = runOf({ result: 'error', finishedAt: '2026-12-01T10:05:00', areas: ['docker'], steps: [startedFolder, step('restore_failed', {}, 'error')] });
    expect(outcomeOf(failed, PROGRAM)).not.toContain(t.program.restore.containerDone);
    expect(outcomeOf(done(['docker']))).toEqual([t.restore.done(3, INTO, 0)]);

    // On the page, under the result.
    vi.mocked(getRun).mockResolvedValue(done(['docker']));
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <RestoreHostContext.Provider value={PROGRAM}>
            <RestoreProgress runId="w1" itemName="nextcloud" targetName="Lokale Platte" />
          </RestoreHostContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(t.program.restore.containerDone)).toBeInTheDocument();
  });

  it('program_space_short says spaceShort with both sizes', () => {
    const short = new ApiFailure(409, 'program_space_short');
    short.neededBytes = 100_000_000_000;
    short.freeBytes = 12_000_000_000;
    expect(targetFailureText(short, 'Lokale Platte', 'dialog', PROGRAM))
      .toBe(t.program.restore.spaceShort(formatBytes(100_000_000_000), formatBytes(12_000_000_000)));
    expect(t.program.restore.spaceShort(formatBytes(100_000_000_000), formatBytes(12_000_000_000)))
      .toBe('Auf diesem Laufwerk ist nicht genug Platz: Die Datei braucht 100\u00a0GB, frei sind 12\u00a0GB. Wähle ein anderes Laufwerk.');
    // An answer without the sizes: the sentence without numbers (N1).
    expect(targetFailureText(new ApiFailure(409, 'program_space_short'), 'Lokale Platte', 'dialog', PROGRAM))
      .toBe('Auf diesem Laufwerk ist nicht genug Platz. Wähle ein anderes Laufwerk.');
  });
});
