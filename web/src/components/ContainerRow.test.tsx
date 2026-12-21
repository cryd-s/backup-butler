import type { ContainerFacts, OverviewItem, TargetView } from '@api';
import type { OtherFacts } from './ContainerRow.tsx';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, confirmSize, getTargets, patchContainer, startRun } from '../api.ts';
import { formatStateTime } from '../format.ts';
import { t } from '../strings.ts';
import { containerItem, okPair, readablePath, setAsideView } from '../test/docker-fixture.ts';
import { fixtureNow, targetExtras, vmItem } from '../test/overview-fixture.ts';
import { ContainerRow } from './ContainerRow.tsx';
import { PairLine } from './overviewParts.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  patchContainer: vi.fn(),
  startRun: vi.fn(),
  confirmSize: vi.fn(),
  getTargets: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const onTargets = vi.fn();
const onRemove = vi.fn();
const onAsk = vi.fn();
const onNeeds = vi.fn();
const onDeleteAside = vi.fn();
let client: QueryClient;

function renderRow(item: OverviewItem, others: ReadonlyMap<string, OtherFacts> = new Map()) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
      <ul className="it-list" aria-label="Docker">
        <ContainerRow
          item={item}
          container={item.container!}
          now={fixtureNow}
          hasRhythm
          onTargets={onTargets}
          onRemove={onRemove}
          others={others}
          onNeeds={onNeeds}
          onDeleteAside={onDeleteAside}
          onAsk={onAsk}
        />
      </ul>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const open = async (name: string) => userEvent.click(screen.getByRole('button', { name }));

/** The opened part of the entry the button `name` opens. */
function openedPart(name: string): HTMLElement {
  const id = screen.getByRole('button', { name }).getAttribute('aria-controls');
  return document.getElementById(id!)!;
}

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  cleanup();
  client.clear();
});

describe('ContainerRow', () => {
  it('marks a new container „neu“ and switches it on by its name, which makes its row', async () => {
    vi.mocked(patchContainer).mockResolvedValue(containerItem('Nextcloud'));
    renderRow(containerItem('Nextcloud', { enabled: false, pairs: [], sizeBytes: null, lastBackupAt: null }, { isNew: true, configured: false }));
    expect(screen.getByText('neu')).toBeInTheDocument();
    await open('Nextcloud');
    await userEvent.click(screen.getByRole('switch', { name: 'Nextcloud sichern' }));
    expect(patchContainer).toHaveBeenCalledWith('Nextcloud', { enabled: true });
  });

  it('names its targets in the row, each with the shape of its state, without opening (Etappe 17)', () => {
    renderRow(containerItem('Nextcloud', { pairs: [okPair(), okPair('Hetzner', { state: 'failed' })] }));
    const line = screen.getByRole('listitem').querySelector<HTMLElement>('.it-head > .it-targets')!;
    expect(line).toHaveTextContent('Ziele: Lokale Platte: in Ordnung, Hetzner: fehlgeschlagen');
    const marks = [...line.querySelectorAll('.it-target')];
    expect(marks.map((mark) => mark.querySelector('svg.si')?.getAttribute('data-kind'))).toEqual(['ok', 'error']);
    expect(screen.getByRole('button', { name: 'Nextcloud' })).toHaveAttribute('aria-expanded', 'false');
  });

  // Beta, 20.12.2026: „ich will dort anklicken können ob sichern oder nicht“.
  it('the switch stands before the name, in the head, without opening the entry; the opened part has none', async () => {
    renderRow(containerItem('Plex', { enabled: false }));
    const head = screen.getByRole('listitem').querySelector<HTMLElement>('.it-head')!;
    const toggle = within(head).getByRole('switch', { name: 'Plex sichern' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    // Before the name in the keyboard order.
    expect(toggle.compareDocumentPosition(screen.getByRole('button', { name: 'Plex' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await open('Plex');
    expect(within(openedPart('Plex')).queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.getAllByRole('switch')).toHaveLength(1);
  });

  it('a click on the switch in the head sends the change by the name of the container', async () => {
    vi.mocked(patchContainer).mockResolvedValue(containerItem('Plex', { enabled: true }));
    renderRow(containerItem('Plex', { enabled: false }));
    await userEvent.click(screen.getByRole('switch', { name: 'Plex sichern' }));
    expect(patchContainer).toHaveBeenCalledWith('Plex', { enabled: true });
  });

  it('the notes stand behind the name as signs, not as lines under it: the warning for what matters, the „i“ for the rest', () => {
    renderRow(containerItem('Plex', {}, { state: 'stopped', paths: [] }));
    const entry = screen.getByRole('listitem');
    expect(entry.querySelector('.it-detail')).toBeNull();
    const warn = entry.querySelector<HTMLElement>('.it-hints [data-hint="warn"]')!;
    const info = entry.querySelector<HTMLElement>('.it-hints [data-hint="info"]')!;
    expect(warn).toHaveTextContent('Wichtig: Kein Pfad angehakt: Gesichert werden nur Vorlage und Beschreibung, ohne Anhalten.');
    expect(info).toHaveTextContent('Hinweis: ist aus; wird ohne Anhalten gesichert und bleibt aus');
    // The words show while the sign has the focus, and go with it.
    expect(document.querySelector('.hint-words')).toBeNull();
    act(() => warn.focus());
    expect(document.querySelector('.hint-words')).toHaveTextContent('Kein Pfad angehakt');
    act(() => warn.blur());
    expect(document.querySelector('.hint-words')).toBeNull();
  });

  it('the warning for no ticked path offers „Ist in Ordnung“, which sends noPathsOk and closes the words', async () => {
    vi.mocked(patchContainer).mockResolvedValue(containerItem('Plex', {}, { paths: [], noPathsOk: true }));
    renderRow(containerItem('Plex', {}, { paths: [] }));
    const warn = document.querySelector<HTMLElement>('.it-hints [data-hint="warn"]')!;
    act(() => warn.focus());
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Ist in Ordnung' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(patchContainer).toHaveBeenCalledWith('Plex', { noPathsOk: true });
    expect(document.querySelector('.hint-words')).toBeNull();
  });

  it('a confirmed container shows only the „i“ with the confirmed words and „Wieder warnen“, which sends noPathsOk false', async () => {
    vi.mocked(patchContainer).mockResolvedValue(containerItem('Plex', {}, { paths: [] }));
    renderRow(containerItem('Plex', {}, { paths: [], noPathsOk: true }));
    expect(document.querySelector('.it-hints [data-hint="warn"]')).toBeNull();
    const info = document.querySelector<HTMLElement>('.it-hints [data-hint="info"]')!;
    expect(info).toHaveTextContent('Kein Pfad angehakt, von dir bestätigt: Gesichert werden nur Vorlage und Beschreibung, ohne Anhalten.');
    await userEvent.hover(info);
    await userEvent.click(screen.getByRole('button', { name: 'Wieder warnen' }));
    expect(patchContainer).toHaveBeenCalledWith('Plex', { noPathsOk: false });
  });

  it('shows what the server said when the confirmation fails', async () => {
    vi.mocked(patchContainer).mockRejectedValue(new ApiFailure(0, 'network'));
    renderRow(containerItem('Plex', {}, { paths: [] }));
    await userEvent.hover(document.querySelector<HTMLElement>('.it-hints [data-hint="warn"]')!);
    await userEvent.click(screen.getByRole('button', { name: 'Ist in Ordnung' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('is an entry: name, state in words, last backup and size in its head', () => {
    renderRow(containerItem('Plex', { pairs: [okPair('Lokale Platte', { state: 'failed' })] }));
    const entry = screen.getByRole('listitem');
    expect(entry).toHaveAttribute('data-item-id', 'c-Plex');
    expect(within(entry).getByText('Lokale Platte fehlgeschlagen')).toHaveClass('ov-when-error');
    expect(entry.querySelector('.it-say svg[data-kind="error"]')).not.toBeNull();
    expect(entry.querySelector('.it-last')).toHaveTextContent(/^Letztes Backup /);
    expect(entry.querySelector('.it-size')).toHaveTextContent('2 GB');
  });

  it('shows the sentence and bar of a first copy under the head while it is closed', () => {
    renderRow(
      containerItem('Plex', {
        lastBackupAt: null,
        pairs: [okPair('Storage Box', {
          state: 'first_upload', lastSuccessAt: null,
          upload: { doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, remainingSeconds: 36_000, uploadLimitMbit: null },
        })],
      }),
    );
    expect(screen.getByText('erste Kopie: Storage Box')).toHaveClass('ov-when-run');
    const strip = document.querySelector('.it-extra')!;
    expect(strip).toHaveTextContent(/^Erste Kopie nach Storage Box: 120 von 312 GB, noch etwa 10 Stunden/);
    expect(strip.querySelector('.pr')).not.toBeNull();
  });

  it('has no switch and no way to open for „diese App“, and says it is never stopped', () => {
    renderRow(containerItem('unraid-backup', { enabled: false }, { own: true }));
    expect(screen.getByText('diese App')).toBeInTheDocument();
    expect(screen.getByText('Wird nie angehalten. Ihre eigenen Einstellungen legt die App nach jedem Backup selbst in die Ziele.')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    // Its one button is the sign of the note; the name opens nothing.
    expect(screen.queryByRole('button', { name: 'unraid-backup' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button')).toHaveAttribute('data-hint', 'info');
  });

  it('says that a switched-on container that is off is backed up without stopping and stays off', () => {
    renderRow(containerItem('Plex', {}, { state: 'stopped' }));
    expect(screen.getByText('ist aus; wird ohne Anhalten gesichert und bleibt aus')).toBeInTheDocument();
  });

  it('says behind the name whether the container runs, backed up or not; nothing for one Docker no longer has or does not tell of (beta 20.12.2026)', () => {
    const word = () => document.querySelector('.it-tags .dk-run')?.textContent ?? null;
    for (const [state, text] of [['running', 'läuft'], ['stopped', 'gestoppt'], ['paused', 'pausiert'], ['restarting', 'startet neu']] as const) {
      const { unmount } = renderRow(containerItem('Plex', { enabled: false }, { state }));
      expect(word()).toBe(text);
      unmount();
    }
    for (const state of ['gone', 'unknown'] as const) {
      const { unmount } = renderRow(containerItem('Plex', {}, { state }));
      expect(word()).toBeNull();
      unmount();
    }
    // Only a running one is quiet; every other state stands out.
    renderRow(containerItem('Plex', {}, { state: 'stopped' }));
    expect(document.querySelector('.dk-run')).toHaveClass('dk-run-off');
  });

  it('says that a paused container is not backed up until it runs or is off', () => {
    renderRow(containerItem('Plex', {}, { state: 'paused' }));
    expect(screen.getByText('ist pausiert; die App sichert ihn erst, wenn er wieder läuft oder aus ist')).toBeInTheDocument();
  });

  it('says in red that it did not start after the backup', () => {
    renderRow(containerItem('Plex', {}, { startFailedAt: '2026-12-01T03:01:00.000Z' }));
    const text = screen.getByText('ließ sich nach dem Backup nicht starten');
    expect(text).toHaveClass('ov-error');
    expect(text).toHaveAttribute('role', 'alert');
  });

  it('says that only the template and the description are backed up when no path is ticked', () => {
    renderRow(containerItem('Plex', {}, { paths: [readablePath('/mnt/user/media', { ticked: false })] }));
    expect(screen.getByText('Kein Pfad angehakt: Gesichert werden nur Vorlage und Beschreibung, ohne Anhalten.')).toBeInTheDocument();
  });

  it('does not say it for a container that is switched off', () => {
    renderRow(containerItem('Plex', { enabled: false }, { paths: [] }));
    expect(screen.queryByText(/Kein Pfad angehakt/)).not.toBeInTheDocument();
  });

  it('shows a dash with the reason in its title for a size that is not known yet', () => {
    renderRow(containerItem('Plex', { sizeBytes: null, lastBackupAt: null, pairs: [] }));
    const dash = screen.getByText('–');
    expect(dash).toHaveAttribute('title', 'Die Größe kennt die App nach dem ersten Backup.');
  });

  it('tells a container Docker no longer has, and offers to remove it although it is switched on', async () => {
    renderRow(containerItem('Alt', {}, { state: 'gone' }));
    expect(screen.getByText(/^Diesen Container gibt es in Docker nicht mehr\./)).toBeInTheDocument();
    await open('Alt');
    await userEvent.click(screen.getByRole('button', { name: 'Entfernen' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
  });

  describe('opened', () => {
    it('offers „Jetzt sichern“ only for a switched-on container with a row, and „Entfernen“ only when it is off', async () => {
      renderRow(containerItem('Plex'));
      await open('Plex');
      expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Entfernen' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Wohin und wie lange' })).toBeInTheDocument();
      cleanup();
      client.clear();

      renderRow(containerItem('Plex', { enabled: false }));
      await open('Plex');
      expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Entfernen' }));
      expect(onRemove).toHaveBeenCalledTimes(1);
      cleanup();
      client.clear();

      // No row yet: nothing to back up now, nothing to remove.
      renderRow(containerItem('Plex', { enabled: false }, { configured: false }));
      await open('Plex');
      expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Entfernen' })).not.toBeInTheDocument();
    });

    it('starts a backup of the container by its id', async () => {
      vi.mocked(startRun).mockResolvedValue({ runId: 'r1' });
      renderRow(containerItem('Plex'));
      await open('Plex');
      await userEvent.click(screen.getByRole('button', { name: 'Jetzt sichern' }));
      expect(startRun).toHaveBeenCalledWith({ kind: 'item', itemId: 'c-Plex' });
    });

    it('opens „Wohin und wie lange“', async () => {
      renderRow(containerItem('Plex'));
      await open('Plex');
      await userEvent.click(screen.getByRole('button', { name: 'Wohin und wie lange' }));
      expect(onTargets).toHaveBeenCalledTimes(1);
    });

    it('hands a refusal that asks for the first upload to the area', async () => {
      const failure = new ApiFailure(409, 'first_upload_confirm');
      vi.mocked(patchContainer).mockRejectedValue(failure);
      renderRow(containerItem('Plex', { enabled: false }));
      await open('Plex');
      await userEvent.click(screen.getByRole('switch', { name: 'Plex sichern' }));
      await waitFor(() => expect(onAsk).toHaveBeenCalledWith({ enabled: true }, failure));
    });

    describe('the waiting time', () => {
      async function field() {
        renderRow(containerItem('Plex'));
        await open('Plex');
        return screen.getByRole('textbox', { name: 'Wartezeit beim Anhalten' });
      }

      it('starts with the stored value and its explanation', async () => {
        const input = await field();
        expect(input).toHaveValue('60');
        expect(screen.getByText(/^So lange wartet Docker, bis der Container sich selbst beendet hat/)).toBeInTheDocument();
      });

      it.each(['4', '601', 'abc', '', '9.5'])('refuses %j and sends nothing', async (typed) => {
        const input = await field();
        await userEvent.clear(input);
        if (typed !== '') await userEvent.type(input, typed);
        await userEvent.keyboard('{Enter}');
        expect(screen.getByText('Bitte eine ganze Zahl von 5 bis 600 eintragen.')).toBeInTheDocument();
        expect(input).toHaveAttribute('aria-invalid', 'true');
        expect(patchContainer).not.toHaveBeenCalled();
      });

      it('sends a good value on Enter', async () => {
        vi.mocked(patchContainer).mockResolvedValue(containerItem('Plex', {}, { stopWaitSeconds: 90 }));
        const input = await field();
        await userEvent.clear(input);
        await userEvent.type(input, '90{Enter}');
        expect(patchContainer).toHaveBeenCalledWith('Plex', { stopWaitSeconds: 90 });
        expect(screen.queryByText('Bitte eine ganze Zahl von 5 bis 600 eintragen.')).not.toBeInTheDocument();
      });

      it('sends a good value when the field is left, and nothing for the value it had', async () => {
        vi.mocked(patchContainer).mockResolvedValue(containerItem('Plex', {}, { stopWaitSeconds: 600 }));
        const input = await field();
        await userEvent.click(input);
        await userEvent.tab();
        expect(patchContainer).not.toHaveBeenCalled();
        await userEvent.clear(input);
        await userEvent.type(input, '600');
        await userEvent.tab();
        expect(patchContainer).toHaveBeenCalledTimes(1);
        expect(patchContainer).toHaveBeenCalledWith('Plex', { stopWaitSeconds: 600 });
      });
    });

    it('lists the paths with their ticks', async () => {
      renderRow(containerItem('Plex'));
      await open('Plex');
      const details = screen.getByRole('checkbox', { name: '/mnt/user/appdata/x' });
      expect(within(details.closest('div')!.parentElement!).getByText('Was gesichert wird')).toBeInTheDocument();
    });
  });

  describe('Braucht', () => {
    const others = new Map<string, OtherFacts>([
      ['MariaDB', { enabled: false, configured: true }],
      ['Redis', { enabled: true, configured: true }],
      ['Ohnezeile', { enabled: false, configured: false }],
    ]);

    it('row shows Braucht with the off note, and „ändern“ asks for the dialog', async () => {
      renderRow(containerItem('Nextcloud', {}, { needs: ['MariaDB', 'Redis'] }), others);
      await open('Nextcloud');
      expect(screen.getByText('MariaDB (aus, wird nicht gesichert), Redis')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'ändern' }));
      expect(onNeeds).toHaveBeenCalledTimes(1);
    });

    it('says Nichts for a container that needs nothing', async () => {
      renderRow(containerItem('Nextcloud'), others);
      await open('Nextcloud');
      expect(screen.getByText('Nichts')).toBeInTheDocument();
    });

    it('puts the off note behind a needed container without a row, and behind one the overview does not list', async () => {
      renderRow(containerItem('Nextcloud', {}, { needs: ['Ohnezeile', 'Unbekannt', 'Redis'] }), others);
      await open('Nextcloud');
      expect(screen.getByText('Ohnezeile (aus, wird nicht gesichert), Unbekannt (aus, wird nicht gesichert), Redis')).toBeInTheDocument();
    });

    it('own and gone rows have no Braucht', async () => {
      renderRow(containerItem('unraid-backup', {}, { own: true }), others);
      expect(screen.queryByText('Braucht:')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'ändern' })).not.toBeInTheDocument();
      cleanup();
      renderRow(containerItem('Alt', {}, { state: 'gone' }), others);
      await open('Alt');
      expect(screen.queryByText('Braucht:')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'ändern' })).not.toBeInTheDocument();
    });
  });

  describe('Zur Seite gelegt', () => {
    it('shows a line with Löschen, and Löschen asks for the dialog with that line', async () => {
      const view = setAsideView();
      renderRow(containerItem('Nextcloud', {}, { setAside: [view] }));
      await open('Nextcloud');
      expect(screen.getByText('Zur Seite gelegt beim Zurückspielen am 02.12.2026: /mnt/user/appdata/nextcloud.alt-2026-12-02, 1,5 GB')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Löschen' }));
      expect(onDeleteAside).toHaveBeenCalledWith(view);
    });

    it('shows a dash for a size not known, and „wird gelöscht …“ instead of the button while it runs', async () => {
      renderRow(containerItem('Nextcloud', {}, { setAside: [setAsideView({ sizeBytes: null, deleting: true })] }));
      await open('Nextcloud');
      expect(screen.getByText(/nextcloud.alt-2026-12-02, —$/)).toBeInTheDocument();
      expect(screen.getByText('wird gelöscht …')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Löschen' })).not.toBeInTheDocument();
    });
  });
});

describe('ContainerRow: copies', () => {
  const stateAt = '2026-11-30T03:00:00.000Z';
  const copied = (from: string | null) => containerItem('Plex', { pairs: [okPair('Storage Box', { copiedFrom: { targetName: from, stateAt } })] });
  const unfinishedPair = (state: 'first_upload' | 'first_upload_paused' | 'first_upload_stalled', remainingSeconds: number | null = 36_000) =>
    okPair('Storage Box', {
      state,
      lastSuccessAt: null,
      upload: { doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, remainingSeconds, uploadLimitMbit: null },
    });

  it('a copied pair says kopiert aus the source', async () => {
    renderRow(copied('Lokale Platte'));
    await open('Plex');
    const stand = formatStateTime(stateAt, fixtureNow, 'full');
    expect(screen.getByText(new RegExp(`^zuletzt .+ · Stand vom ${stand.replaceAll('.', '\.')}, kopiert aus Lokale Platte$`))).toBeInTheDocument();
  });

  it('the copied-from pointer stays at the line of its target in the opened part', async () => {
    renderRow(containerItem('Plex', { pairs: [okPair('Lokale Platte'), okPair('Storage Box', { copiedFrom: { targetName: 'Lokale Platte', stateAt } })] }));
    // Closed, the head says only the time.
    expect(screen.queryByText(/kopiert aus/)).not.toBeInTheDocument();
    await open('Plex');
    const pointer = within(openedPart('Plex')).getByText(/, kopiert aus Lokale Platte$/);
    const line = pointer.closest('li')!;
    expect(line).toHaveClass('ov-pair');
    expect(within(line).getByText('Storage Box')).toHaveClass('ov-pair-target');
    expect(within(line).queryByText('Lokale Platte')).not.toBeInTheDocument();
  });

  it('a copied pair of a removed source says kopiert aus einem entfernten Ziel', async () => {
    renderRow(copied(null));
    await open('Plex');
    expect(screen.getByText(/, kopiert aus einem entfernten Ziel$/)).toBeInTheDocument();
  });

  it('a pair backed up directly keeps zuletzt alone', async () => {
    renderRow(containerItem('Plex', { pairs: [okPair('Lokale Platte', { copiedFrom: null }), okPair('Storage Box')] }));
    await open('Plex');
    expect(screen.queryByText(/kopiert aus/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Stand vom/)).not.toBeInTheDocument();
  });

  it('a first copy says Erste Kopie nach, paused and stalled too', async () => {
    renderRow(containerItem('Plex', { pairs: [unfinishedPair('first_upload')] }));
    await open('Plex');
    expect(within(openedPart('Plex')).getByText(/^Erste Kopie nach Storage Box: 120 von 312 GB, noch etwa 10 Stunden/)).toBeInTheDocument();
    cleanup();
    renderRow(containerItem('Plex', { pairs: [unfinishedPair('first_upload_paused')] }));
    await open('Plex');
    expect(
      within(openedPart('Plex')).getByText('Erste Kopie nach Storage Box angehalten: 120 von 312 GB. Geht nach dem nächsten geplanten Backup weiter.', { exact: false }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/noch etwa/)).not.toBeInTheDocument();
    cleanup();
    renderRow(containerItem('Plex', { pairs: [unfinishedPair('first_upload_stalled')] }));
    await open('Plex');
    const line = screen.getByText(
      'Erste Kopie nach Storage Box kommt nicht voran: 120 von 312 GB. Drück „Jetzt sichern“, damit es weitergeht; Plex wird dafür kurz angehalten.',
    );
    expect(line).toHaveClass('ov-when-warning');
    expect(screen.queryByText(/erstes Hochladen|Erstes Hochladen/i)).not.toBeInTheDocument();
  });

  it('the line of a paused first copy of a target only by hand says „Jetzt sichern“; a stalled one of a VM says heruntergefahren', () => {
    const line = (item: OverviewItem, hasRhythm: boolean) => (
      <ul>
        <PairLine item={item} pair={item.pairs[0]!} now={fixtureNow} hasRhythm={hasRhythm} />
      </ul>
    );
    render(line(containerItem('Plex', { pairs: [unfinishedPair('first_upload_paused')] }), false));
    expect(screen.getByText(t.copy.firstCopyPausedManual('Storage Box', '120', '312 GB'), { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(/nach dem nächsten geplanten Backup/)).not.toBeInTheDocument();
    cleanup();
    render(line(vmItem({ name: 'Windows 11', pairs: [unfinishedPair('first_upload_stalled')] }), true));
    expect(screen.getByText(t.copy.firstCopyStalled('Storage Box', '120', '312 GB', 'Windows 11', true))).toBeInTheDocument();
    expect(screen.getByText(/Windows 11 wird dafür kurz heruntergefahren./)).toBeInTheDocument();
    cleanup();
    render(line(vmItem({ name: 'Windows 11', pairs: [unfinishedPair('first_upload_paused')] }), true));
    expect(screen.getByText(t.copy.firstCopyPaused('Storage Box', '120', '312 GB'), { exact: false })).toBeInTheDocument();
  });

  it('the head of the entry marks an unfinished first copy, never as a first upload', () => {
    const { container } = renderRow(containerItem('Plex', { pairs: [unfinishedPair('first_upload_paused')] }));
    const say = container.querySelector('.it-say')!;
    expect(say).toHaveTextContent('erste Kopie: Storage Box');
    expect(say.querySelector('svg')).toHaveAttribute('data-kind', 'run');
    expect(container.querySelector('.it-head')).not.toHaveTextContent(/erstes Hochladen/);
  });
});

describe('ContainerRow: viel kleiner als zuvor', () => {
  const warned = (warning: OverviewItem['lastWarning']) => containerItem('Plex', { lastWarning: warning });

  it('says in the opened part that the container is much smaller, with the button that confirms it', async () => {
    renderRow(warned('shrunk'));
    await open('Plex');
    const part = within(openedPart('Plex'));
    expect(part.getByText(t.overview.shrunkTextContainer)).toBeInTheDocument();
    expect(part.getByRole('button', { name: 'Der Container soll so klein sein' })).toBeInTheDocument();
    // The words of the folders' note do not stand here.
    expect(part.queryByText(t.overview.shrunkText)).not.toBeInTheDocument();
    expect(part.queryByRole('button', { name: 'Der Ordner soll so klein sein' })).not.toBeInTheDocument();
  });

  it('confirms by the id of the entry, locks the button while it is sent, and reloads the overview', async () => {
    let done: () => void = () => undefined;
    vi.mocked(confirmSize).mockReturnValue(new Promise<void>((resolve) => { done = resolve; }));
    renderRow(warned('shrunk'));
    const reload = vi.spyOn(client, 'invalidateQueries');
    await open('Plex');
    const confirm = within(openedPart('Plex')).getByRole('button', { name: 'Der Container soll so klein sein' });
    await userEvent.click(confirm);
    expect(confirmSize).toHaveBeenCalledWith('c-Plex');
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(confirm);
    expect(confirmSize).toHaveBeenCalledTimes(1);
    done();
    await waitFor(() => expect(reload).toHaveBeenCalledWith({ queryKey: ['overview'] }));
  });

  it('says why it could not be confirmed, and keeps the box', async () => {
    vi.mocked(confirmSize).mockRejectedValue(new ApiFailure(0, 'network'));
    renderRow(warned('shrunk'));
    await open('Plex');
    const part = within(openedPart('Plex'));
    await userEvent.click(part.getByRole('button', { name: 'Der Container soll so klein sein' }));
    expect(await part.findByRole('alert')).toBeInTheDocument();
    expect(part.getByText(t.overview.shrunkTextContainer)).toBeInTheDocument();
  });

  it.each([null, 'unreadable'] as const)('has no box with the warning %s', async (warning) => {
    renderRow(warned(warning));
    await open('Plex');
    expect(screen.queryByText(t.overview.shrunkTextContainer)).not.toBeInTheDocument();
  });
});

describe('ContainerRow: stands for the whole upload', () => {
  const texts = t.docker.uploadStop;
  const target = (id: string, kind: TargetView['kind']): TargetView => ({ id, name: id, kind, ...targetExtras('/x') }) as TargetView;
  const copyFrom = (sourceTargetId: string | null): OverviewItem['copy'] => ({ sourceTargetId, firstCopies: [], mismatched: [], rarerSource: [] });
  const internetOnly = (partial: Partial<OverviewItem> = {}, container: Partial<ContainerFacts> = {}) =>
    containerItem('Plex', { copy: copyFrom('Storage Box'), ...partial }, container);
  const row = texts.row('Plex', 'Storage Box');

  beforeEach(() => {
    vi.mocked(getTargets).mockResolvedValue([target('Storage Box', 'storagebox'), target('Lokale Platte', 'local')]);
  });

  it('says in the opened row that the container stands for the whole upload, with the button to the targets', async () => {
    renderRow(internetOnly());
    await open('Plex');
    const part = within(openedPart('Plex'));
    expect(await part.findByText(row)).toBeInTheDocument();
    await userEvent.click(part.getByRole('button', { name: texts.choose }));
    expect(onTargets).toHaveBeenCalledTimes(1);
    expect(part.getByText(row).closest('[role="alert"]')).toBeNull();
    expect(part.getByText(row)).not.toHaveClass('ov-error');
  });

  it('says where a target in the house is made when the app has none', async () => {
    vi.mocked(getTargets).mockResolvedValue([target('Storage Box', 'storagebox'), target('Bucket', 's3')]);
    renderRow(internetOnly());
    await open('Plex');
    const part = within(openedPart('Plex'));
    await part.findByText(row);
    expect(part.queryByRole('button', { name: texts.choose })).not.toBeInTheDocument();
    const link = part.getByRole('link', { name: texts.noHouseLink });
    expect(link).toHaveAttribute('href', '/einstellungen#ziele');
    expect(link.closest('p')).toHaveTextContent(`${texts.noHouseBefore}${texts.noHouseLink}${texts.noHouseAfter}`);
  });

  it.each([
    ['a source in the house', () => internetOnly({ copy: copyFrom('Lokale Platte') })],
    ['no source', () => internetOnly({ copy: copyFrom(null) })],
    ['no copy facts', () => containerItem('Plex')],
    ['a container that is switched off', () => internetOnly({ enabled: false })],
    ['a container that is gone', () => internetOnly({}, { state: 'gone' })],
  ])('has no hint with %s', async (_what, make) => {
    renderRow(make());
    await open('Plex');
    // The sentence would come with the targets; give the query its time.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText(row)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: texts.choose })).not.toBeInTheDocument();
  });

  it('does not ask for the targets while the entry is closed', async () => {
    renderRow(internetOnly());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(getTargets).not.toHaveBeenCalled();
  });
});
