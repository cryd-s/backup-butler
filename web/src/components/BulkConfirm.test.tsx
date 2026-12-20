import type { BulkPlan, BulkRequest } from '@api';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, bulkEntries } from '../api.ts';
import { errorText } from '../strings.ts';
import { BulkConfirm } from './BulkConfirm.tsx';

vi.mock('../api.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.ts')>()), bulkEntries: vi.fn() }));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const plan = (partial: Partial<BulkPlan>): BulkPlan => ({
  fingerprint: 'c'.repeat(64), holds: [], shutdowns: [], firstUploads: [], folderUploads: [], dropped: [], firstCopies: [], skipped: [], changed: 0, unchanged: 0, ...partial,
});
const request: BulkRequest = { changes: [{ entry: { kind: 'docker', name: 'Nextcloud' }, enabled: true }] };
const onDone = vi.fn();
const onClose = vi.fn();
const onOutdated = vi.fn();

function open(title: string, confirmLabel: string, shown: BulkPlan, names?: ReadonlyMap<string, string>) {
  return render(
    <BulkConfirm title={title} confirmLabel={confirmLabel} request={request} plan={shown} names={names} onDone={onDone} onClose={onClose} onOutdated={onOutdated} />,
  );
}

/** The sentences of the question with the protected spaces as plain ones. */
const sentences = () => [...screen.getByRole('dialog').querySelectorAll('p.ov-dialog-text')].map((p) => (p.textContent ?? '').replace(/ /g, ' '));

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  cleanup();
});

describe('BulkConfirm', () => {
  it('5 Container einschalten: holds, holdsWith, the first upload of Immich, and Nicht geändert: Sonarr (Docker antwortet gerade nicht).', () => {
    open(
      '5 Container einschalten',
      'Einschalten',
      plan({
        holds: [{ targetName: 'Lokale Platte', names: ['Nextcloud', 'Plex', 'Jellyfin', 'Home Assistant'], with: ['MariaDB'] }],
        firstUploads: [{ name: 'Immich', targetName: 'Storage Box', sizeBytes: 42_000_000_000, uploadLimitMbit: 10 }],
        skipped: [{ name: 'Sonarr', reason: 'docker_unreachable' }],
      }),
    );
    expect(screen.getByRole('dialog', { name: '5 Container einschalten' })).toBeInTheDocument();
    const lines = sentences();
    expect(lines[0]).toBe('Für das Backup nach Lokale Platte hält die App diese Container kurz an und startet sie danach wieder: Nextcloud, Plex, Jellyfin und Home Assistant.');
    expect(lines[1]).toBe('Mit angehalten, weil ein anderer ihn braucht: MariaDB.');
    expect(lines[2]).toMatch(/^Das erste Backup von Immich zu Storage Box hält Immich etwa 9 Stunden an \(42 GB bei höchstens 10 Mbit\/s\)\./);
    expect(lines[3]).toBe('Nicht geändert: Sonarr (Docker antwortet gerade nicht).');
    expect(lines).toHaveLength(4);
  });

  it('2 VMs einschalten: the sentence of the target and one line per VM', () => {
    open(
      '2 VMs einschalten',
      'Einschalten',
      plan({
        shutdowns: [
          { name: 'Windows 11', targetName: 'Lokale Platte', seconds: 720, remote: false, sizeBytes: null, uploadLimitMbit: null },
          { name: 'Ubuntu Server', targetName: 'Lokale Platte', seconds: 240, remote: false, sizeBytes: null, uploadLimitMbit: null },
        ],
      }),
    );
    expect(sentences()).toEqual([
      'Für das Backup nach Lokale Platte fährt die App diese VMs herunter und startet sie danach wieder: Windows 11 und Ubuntu Server.',
      'Das erste Backup zu Lokale Platte hält Windows 11 etwa 12 Minuten aus (geschätzt; genau weiß es die App nach dem ersten Mal).',
      'Das erste Backup zu Lokale Platte hält Ubuntu Server etwa 4 Minuten aus (geschätzt; genau weiß es die App nach dem ersten Mal).',
    ]);
  });

  it('Ziele für 12 Ordner: the sum and the time, or no time without a size', () => {
    const base = { targetName: 'Storage Box', names: ['Dokumente', 'Fotos', 'Musik', 'Filme', 'Bilder'], uploadLimitMbit: 10, measuredBytesPerSecond: null };
    const { unmount } = open('Ziele für 12 Ordner', 'Übernehmen', plan({ folderUploads: [{ ...base, sizeBytes: 320_000_000_000 }] }));
    expect(sentences()[0]).toBe(
      'Das erste Backup lädt Dokumente, Fotos und 3 weitere zu Storage Box hoch, zusammen 320 GB. Bei höchstens 10 Mbit/s dauert das etwa 3 Tage am Stück. Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.',
    );
    unmount();
    open('Ziele für 12 Ordner', 'Übernehmen', plan({ folderUploads: [{ ...base, sizeBytes: null }] }));
    expect(sentences()[0]).toBe(
      'Das erste Backup lädt Dokumente, Fotos und 3 weitere zu Storage Box hoch. Wie lange es dauert, hängt an deiner Leitung. Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.',
    );
  });

  it('Abbrechen sends nothing and closes', async () => {
    open('Ziele für 3 Ordner', 'Übernehmen', plan({ dropped: [{ targetName: 'USB-Platte', names: ['Fotos'] }] }));
    await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(bulkEntries).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('the button sends the same request with the fingerprint as confirm and hands over the answer', async () => {
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 3, unchanged: 0, skipped: [], working: false });
    open('Ziele für 3 Ordner', 'Übernehmen', plan({ dropped: [{ targetName: 'USB-Platte', names: ['Fotos'] }] }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ changed: 3, unchanged: 0, skipped: [], working: false }));
    expect(bulkEntries).toHaveBeenCalledWith({ ...request, confirm: 'c'.repeat(64) });
  });

  it('a new 409 shows the new question and nothing is done', async () => {
    const again = new ApiFailure(409, 'bulk_confirm');
    again.plan = plan({ fingerprint: 'd'.repeat(64), firstCopies: [{ targetName: 'Storage Box', names: ['Plex'] }] });
    vi.mocked(bulkEntries).mockRejectedValueOnce(again);
    open('2 Container einschalten', 'Einschalten', plan({ holds: [{ targetName: 'Lokale Platte', names: ['Plex'], with: [] }] }));
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    expect(await screen.findByText('Die erste Kopie nach Storage Box lädt Plex einmal ganz hoch. Plex läuft dabei weiter.')).toBeInTheDocument();
    expect(screen.getByText('Inzwischen hat sich etwas geändert. Lies die Frage bitte noch einmal.')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).queryByText(/Lokale Platte/)).not.toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 1, unchanged: 0, skipped: [], working: false });
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(bulkEntries).toHaveBeenLastCalledWith({ ...request, confirm: 'd'.repeat(64) });
  });

  it('a second click while the first still sends is ignored: one call, then the answer', async () => {
    let answer: (response: { changed: number; unchanged: number; skipped: []; working: boolean }) => void = () => {};
    vi.mocked(bulkEntries).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    open('Ziele für 3 Ordner', 'Übernehmen', plan({ dropped: [{ targetName: 'USB-Platte', names: ['Fotos'] }] }));
    const yes = screen.getByRole('button', { name: 'Übernehmen' });
    await userEvent.click(yes);
    await waitFor(() => expect(yes).toHaveAttribute('aria-disabled', 'true'));
    await userEvent.click(yes);
    await userEvent.click(yes);
    expect(bulkEntries).toHaveBeenCalledTimes(1);
    answer({ changed: 3, unchanged: 0, skipped: [], working: false });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(bulkEntries).toHaveBeenCalledTimes(1);
  });

  it('says that something changed meanwhile only after a new question, not for the first one, and keeps the lines in a polite region', async () => {
    const again = new ApiFailure(409, 'bulk_confirm');
    again.plan = plan({ fingerprint: 'd'.repeat(64), firstCopies: [{ targetName: 'Storage Box', names: ['Plex'] }] });
    vi.mocked(bulkEntries).mockRejectedValueOnce(again);
    open('2 Container einschalten', 'Einschalten', plan({ holds: [{ targetName: 'Lokale Platte', names: ['Plex'], with: [] }] }));
    const region = screen.getByRole('dialog').querySelector('[aria-live="polite"]') as HTMLElement;
    expect(region).not.toBeNull();
    expect(within(region).getByText(/Lokale Platte/)).toBeInTheDocument();
    expect(within(region).queryByText(/Inzwischen hat sich etwas geändert/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    // The click that brought the new question sent once and did nothing else: it needs a fresh click.
    expect(await within(region).findByText('Inzwischen hat sich etwas geändert. Lies die Frage bitte noch einmal.')).toBeInTheDocument();
    expect(bulkEntries).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
    // The sentence stands above the lines.
    const [first] = region.querySelectorAll('p');
    expect(first?.textContent).toBe('Inzwischen hat sich etwas geändert. Lies die Frage bitte noch einmal.');
  });

  it('names an entry the server prints by its key with the name the page knows; an unknown one as sent', async () => {
    const names = new Map([['7c0e-id', 'Fotos']]);
    open('Ziele für 2 Ordner', 'Übernehmen', plan({ skipped: [{ name: '7c0e-id', reason: 'not_found' }, { name: 'Fremd', reason: 'not_found' }] }), names);
    expect(sentences()).toEqual(['Nicht geändert: Fotos (gibt es nicht mehr) und Fremd (gibt es nicht mehr).']);
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 0, unchanged: 0, skipped: [{ name: '7c0e-id', reason: 'not_found' }], working: false });
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ changed: 0, unchanged: 0, skipped: [{ name: 'Fotos', reason: 'not_found' }], working: false }));
  });

  it('400 invalid_input closes the question and says the selection is out of date; nothing is shown inside it', async () => {
    vi.mocked(bulkEntries).mockRejectedValue(new ApiFailure(400, 'invalid_input'));
    open('Ziele für 3 Ordner', 'Übernehmen', plan({ dropped: [{ targetName: 'USB-Platte', names: ['Fotos'] }] }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() =>
      expect(onOutdated).toHaveBeenCalledExactlyOnceWith('Inzwischen hat sich etwas geändert, deshalb geht diese Auswahl so nicht mehr. Es wurde nichts geändert. Wähle bitte neu aus.'),
    );
    expect(screen.queryByText('Bitte prüfe deine Eingaben.')).not.toBeInTheDocument();
  });

  it('500 shows the general sentence and then that nothing was changed; no answer at all shows only the general sentence', async () => {
    vi.mocked(bulkEntries).mockRejectedValueOnce(new ApiFailure(500, 'internal_error'));
    open('Ziele für 3 Ordner', 'Übernehmen', plan({ dropped: [{ targetName: 'USB-Platte', names: ['Fotos'] }] }));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/ Es wurde nichts geändert.$/);
    expect(alert.textContent).toBe(`${errorText('internal_error')} Es wurde nichts geändert.`);
    vi.mocked(bulkEntries).mockRejectedValueOnce(new ApiFailure(0, 'unknown'));
    await userEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(errorText('unknown')));
    expect(onOutdated).not.toHaveBeenCalled();
  });
});
