import type { Schedule, TargetKindView, TargetView } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, patchTarget } from '../api.ts';
import { kindLikeTarget, targetExtras } from '../test/overview-fixture.ts';
import { TargetWhenDialog } from './TargetWhenDialog.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  patchTarget: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const onClose = vi.fn();
const onSaved = vi.fn();

const OVERALL: Schedule = { kind: 'daily', time: '03:00' };
const SUNDAYS: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };

/** One kind as the server gives it, with what a test names of it. */
const kindOf = (partial: Partial<TargetKindView> = {}): TargetKindView => ({ ...kindLikeTarget(), ...partial });
const kindsLike = () => ({ folders: kindOf(), docker: kindOf(), vms: kindOf() });
const LIKE = { schedule: null, retention: null };
const ALL_LIKE = { folders: LIKE, docker: LIKE, vms: LIKE };

function box(partial: Partial<TargetView> = {}): TargetView {
  return {
    id: 'box1',
    name: 'Storage Box',
    kind: 'storagebox',
    lastPrunedAt: null,
    usedBytes: null,
    freeBytes: null,
    totalBytes: null,
    reachable: true,
    inUse: true,
    ...targetExtras('u123456.your-storagebox.de/unraid-backup'),
    takesUploadLimit: true,
    ...partial,
  };
}

const dialog = () => screen.getByRole('dialog', { name: 'Storage Box: wann und wie lange' });
const number = (kind: 'daily' | 'weekly' | 'monthly') => within(dialog()).getByLabelText(kind === 'daily' ? 'Tägliche Stände' : kind === 'weekly' ? 'Wöchentliche Stände' : 'Monatliche Stände');
/** The choices of the target's own schedule, not of a kind. */
const targetSchedule = () => within(within(dialog()).getAllByRole('radiogroup', { name: 'Zeitplan' })[0]!);
const save = () => userEvent.click(within(dialog()).getByRole('button', { name: /^(Speichern|Ja, speichern)$/ }));

function open(target = box(), overall: Schedule | null = OVERALL) {
  return render(
    <main>
      <TargetWhenDialog target={target} overall={overall} onSaved={onSaved} onClose={onClose} />
    </main>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(patchTarget).mockResolvedValue({ cleanUpRunning: false });
});

describe('TargetWhenDialog', () => {
  it('offers the overall schedule with its rhythm and an own one, and starts at what the target has', () => {
    open();
    expect(within(dialog()).getByRole('radio', { name: 'Wie der Gesamtzeitplan: täglich 03:00' })).toBeChecked();
    expect(targetSchedule().getByRole('radio', { name: 'Eigener' })).not.toBeChecked();
  });

  it('starts at \u201eEigener" with the own rhythm of the target', () => {
    open(box({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }));
    expect(targetSchedule().getByRole('radio', { name: 'Eigener' })).toBeChecked();
    expect(within(dialog()).getByRole('radio', { name: 'An bestimmten Wochentagen' })).toBeChecked();
    expect(within(dialog()).getByRole('checkbox', { name: 'Sonntag' })).toBeChecked();
    expect(within(dialog()).getByLabelText('Uhrzeit')).toHaveValue('04:00');
  });

  it('sends schedule null for the overall schedule, with the numbers', async () => {
    open(box({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }));
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'Wie der Gesamtzeitplan: täglich 03:00' }));
    // The fields of the own rhythm are gone.
    expect(within(dialog()).queryByLabelText('Uhrzeit')).not.toBeInTheDocument();
    await save();
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { schedule: null, retention: { daily: 7, weekly: 4, monthly: 12 }, kinds: ALL_LIKE });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('sends the own rhythm as the server keeps it, and new numbers', async () => {
    open();
    await userEvent.click(targetSchedule().getByRole('radio', { name: 'Eigener' }));
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'An bestimmten Wochentagen' }));
    await userEvent.click(within(dialog()).getByRole('checkbox', { name: 'Sonntag' }));
    await userEvent.clear(within(dialog()).getByLabelText('Uhrzeit'));
    await userEvent.type(within(dialog()).getByLabelText('Uhrzeit'), '0400');
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '9');
    await save();
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', {
      schedule: { kind: 'weekdays', weekdays: [7], time: '04:00' },
      retention: { daily: 9, weekly: 4, monthly: 12 },
      kinds: ALL_LIKE,
    });
  });

  it('sends nothing while a field is wrong, and says which', async () => {
    open();
    await userEvent.click(targetSchedule().getByRole('radio', { name: 'Eigener' }));
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'An bestimmten Wochentagen' }));
    await save();
    expect(await within(dialog()).findByText('Wähle mindestens einen Wochentag.')).toBeInTheDocument();
    expect(patchTarget).not.toHaveBeenCalled();
    await userEvent.click(within(dialog()).getByRole('checkbox', { name: 'Montag' }));
    await userEvent.clear(number('weekly'));
    await save();
    expect(await within(dialog()).findByText('Trag ganze Zahlen von 0 bis 999 ein.')).toBeInTheDocument();
    expect(number('weekly')).toHaveFocus();
    expect(patchTarget).not.toHaveBeenCalled();
  });

  it('asks before smaller numbers and names the folders that follow', async () => {
    open(box({ usedBy: ['Fotos', 'Dokumente'], ownRetentionItems: ['Dokumente'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos', 'Dokumente'], ownRetentionItems: ['Dokumente'] }) } }));
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '3');
    await save();
    // Only Fotos follows the target's numbers.
    expect(
      await within(dialog()).findByText(
        'Beim nächsten Backup in Storage Box entfernt die App ältere Stände von Fotos, die nach den neuen Zahlen nicht mehr bleiben. Das können viele auf einmal sein. Den Platz gibt das Aufräumen frei.',
      ),
    ).toBeInTheDocument();
    expect(patchTarget).not.toHaveBeenCalled();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Ja, speichern' }));
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { schedule: null, retention: { daily: 3, weekly: 4, monthly: 12 }, kinds: ALL_LIKE });
  });

  it('sends nothing when \u201eAbbrechen\u201c is pressed while the question stands', async () => {
    open(box({ usedBy: ['Fotos'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos'] }) } }));
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '3');
    await save();
    await within(dialog()).findByRole('alert');
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Abbrechen' }));
    expect(patchTarget).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('takes the question back when a number changes again', async () => {
    open(box({ usedBy: ['Fotos'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos'] }) } }));
    await userEvent.clear(number('monthly'));
    await userEvent.type(number('monthly'), '6');
    await save();
    await within(dialog()).findByRole('alert');
    await userEvent.clear(number('monthly'));
    await userEvent.type(number('monthly'), '24');
    expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
    await save();
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { schedule: null, retention: { daily: 7, weekly: 4, monthly: 24 }, kinds: ALL_LIKE });
  });

  it('does not ask for bigger numbers', async () => {
    open(box({ usedBy: ['Fotos'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos'] }) } }));
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '10');
    await save();
    expect(patchTarget).toHaveBeenCalledTimes(1);
    expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not ask when no folder follows the numbers of the target', async () => {
    open(box({ usedBy: ['Dokumente'], ownRetentionItems: ['Dokumente'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Dokumente'], ownRetentionItems: ['Dokumente'] }) } }));
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '3');
    await save();
    expect(patchTarget).toHaveBeenCalledTimes(1);
  });

  it('explains seven daily states at a Sunday target', () => {
    open(box({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }));
    expect(
      within(dialog()).getByText('Sichert ein Ziel nur sonntags, heißt \u201e7 tägliche\u201c: die letzten 7 Sonntage.'),
    ).toBeInTheDocument();
  });

  it('follows the typed number and the chosen rhythm in that sentence', async () => {
    open(box({ schedule: { kind: 'weekdays', weekdays: [3], time: '04:00' } }));
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '14');
    expect(
      within(dialog()).getByText('Sichert ein Ziel nur mittwochs, heißt \u201e14 tägliche\u201c: die letzten 14 Mittwoche.'),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'Alle paar Tage' }));
    expect(within(dialog()).queryByText(/die letzten 14 Mittwoche/)).not.toBeInTheDocument();
    expect(
      within(dialog()).getByText('Sichert ein Ziel nur alle 2 Tage, heißt \u201e14 tägliche\u201c: die letzten 14 Backups, also etwa 28 Tage.'),
    ).toBeInTheDocument();
  });

  it('says nothing about days for a daily rhythm or for several weekdays', () => {
    open(box());
    expect(within(dialog()).queryByText(/heißt \u201e/)).not.toBeInTheDocument();
  });

  it('names the folders with own numbers', () => {
    open(box({ ownRetentionItems: ['Dokumente', 'Rechnungen'], kinds: { ...kindsLike(), folders: kindOf({ ownRetentionItems: ['Dokumente', 'Rechnungen'] }) } }));
    expect(
      within(dialog()).getByText('Eigene Zahlen haben: Dokumente, Rechnungen. Für sie gilt das hier nicht.'),
    ).toBeInTheDocument();
  });

  it('says nothing about own numbers when no folder has them', () => {
    open(box());
    expect(within(dialog()).queryByText(/Eigene Zahlen haben/)).not.toBeInTheDocument();
  });

  it('says why saving failed and stays open', async () => {
    vi.mocked(patchTarget).mockRejectedValue(new ApiFailure(400, 'invalid_input'));
    open();
    await save();
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent('Bitte prüfe deine Eingaben.');
    expect(onClose).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('names an overall schedule that cannot be read', () => {
    open(box(), null);
    expect(within(dialog()).getByRole('radio', { name: /^Wie der Gesamtzeitplan: nicht lesbar/ })).toBeChecked();
  });

  describe('per kind (Etappe 9)', () => {
    const MONTHLY: Schedule = { kind: 'monthly', day: 1, time: '05:00' };
    const kindPart = (name: 'Ordner' | 'Docker' | 'VMs') => within(within(dialog()).getByRole('region', { name }));
    const own = (numbers: { daily: number; weekly: number; monthly: number }) => ({ retention: numbers, effectiveRetention: numbers });

    it('shows Eigens für Ordner, Docker oder VMs with three open parts, also without containers and VMs', () => {
      open();
      expect(within(dialog()).getByRole('heading', { name: 'Eigens für Ordner, Docker oder VMs' })).toBeVisible();
      expect(within(dialog()).getByText('Was du hier nicht änderst, folgt dem Ziel oben.')).toBeVisible();
      for (const name of ['Ordner', 'Docker', 'VMs'] as const) {
        const part = kindPart(name);
        expect(part.getByText('Zeitplan')).toBeVisible();
        expect(part.getByText('Aufbewahrung')).toBeVisible();
        // Both choices of both rows are on screen at once, nothing folded away.
        expect(part.getAllByRole('radio', { name: 'Wie das Ziel' })).toHaveLength(2);
        expect(part.getByRole('radio', { name: 'Eigener' })).not.toBeChecked();
        expect(part.getByRole('radio', { name: 'Eigene' })).not.toBeChecked();
      }
    });

    it('starts at what each kind has of its own', () => {
      open(box({ kinds: { ...kindsLike(), docker: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS, ...own({ daily: 4, weekly: 4, monthly: 6 }) }) } }));
      expect(kindPart('Docker').getByRole('radio', { name: 'Eigener' })).toBeChecked();
      expect(kindPart('Docker').getByRole('radio', { name: 'Eigene' })).toBeChecked();
      expect(kindPart('Docker').getByRole('checkbox', { name: 'Sonntag' })).toBeChecked();
      expect(kindPart('Docker').getByLabelText('Tägliche Stände')).toHaveValue(4);
      expect(kindPart('Ordner').getAllByRole('radio', { name: 'Wie das Ziel' })[0]).toBeChecked();
    });

    it('Eigener fills the fields with the target\u2019s schedule, Eigene with the numbers of the form', async () => {
      open(box({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }));
      await userEvent.clear(number('daily'));
      await userEvent.type(number('daily'), '9');
      await userEvent.click(kindPart('Docker').getByRole('radio', { name: 'Eigener' }));
      await userEvent.click(kindPart('Docker').getByRole('radio', { name: 'Eigene' }));
      expect(kindPart('Docker').getByRole('checkbox', { name: 'Sonntag' })).toBeChecked();
      expect(kindPart('Docker').getByLabelText('Uhrzeit')).toHaveValue('04:00');
      expect(kindPart('Docker').getByLabelText('Tägliche Stände')).toHaveValue(9);
      expect(kindPart('Docker').getByLabelText('Wöchentliche Stände')).toHaveValue(4);
      expect(kindPart('Docker').getByLabelText('Monatliche Stände')).toHaveValue(12);
    });

    it('saving sends schedule, retention and kinds with all three kinds in one PATCH', async () => {
      open(
        box({
          kinds: {
            folders: kindOf(),
            docker: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS, ...own({ daily: 4, weekly: 4, monthly: 6 }) }),
            vms: kindOf({ schedule: MONTHLY, effectiveSchedule: MONTHLY }),
          },
        }),
      );
      await save();
      expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', {
        schedule: null,
        retention: { daily: 7, weekly: 4, monthly: 12 },
        kinds: {
          folders: { schedule: null, retention: null },
          docker: { schedule: { kind: 'weekdays', weekdays: [7], time: '04:00' }, retention: { daily: 4, weekly: 4, monthly: 6 } },
          vms: { schedule: { kind: 'monthly', day: 1, time: '05:00' }, retention: null },
        },
      });
    });

    it('going back to Wie das Ziel sends null for that part of the kind', async () => {
      open(box({ kinds: { ...kindsLike(), vms: kindOf({ schedule: MONTHLY, effectiveSchedule: MONTHLY }) } }));
      await userEvent.click(kindPart('VMs').getAllByRole('radio', { name: 'Wie das Ziel' })[0]!);
      await save();
      expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { schedule: null, retention: { daily: 7, weekly: 4, monthly: 12 }, kinds: ALL_LIKE });
    });

    it('the hint under the numbers of a kind names the kind: Sichert Docker in diesem Ziel nur sonntags, heißt \u201e4 tägliche\u201c: die letzten 4 Sonntage.', () => {
      open(box({ kinds: { ...kindsLike(), docker: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS, ...own({ daily: 4, weekly: 4, monthly: 6 }) }) } }));
      expect(kindPart('Docker').getByText('Sichert Docker in diesem Ziel nur sonntags, heißt \u201e4 tägliche\u201c: die letzten 4 Sonntage.')).toBeVisible();
    });

    it('the hint of a kind that follows the target\u2019s schedule uses that one, and says nothing for a daily rhythm', async () => {
      open(box({ schedule: { kind: 'everyDays', days: 3, from: '2026-12-01', time: '04:00' }, kinds: { ...kindsLike(), vms: kindOf(own({ daily: 5, weekly: 4, monthly: 12 })) } }));
      expect(kindPart('VMs').getByText('Sichert VMs in diesem Ziel nur alle 3 Tage, heißt \u201e5 tägliche\u201c: die letzten 5 Backups, also etwa 15 Tage.')).toBeVisible();
      await userEvent.click(kindPart('VMs').getByRole('radio', { name: 'Eigener' }));
      await userEvent.click(kindPart('VMs').getByRole('radio', { name: 'Täglich' }));
      expect(kindPart('VMs').queryByText(/heißt \u201e/)).not.toBeInTheDocument();
    });

    it('smaller numbers of a kind ask once, naming the entries of that kind without own numbers', async () => {
      open(
        box({
          kinds: {
            ...kindsLike(),
            folders: kindOf({ usedBy: ['Dokumente'] }),
            docker: kindOf({ usedBy: ['Nextcloud', 'MariaDB', 'Plex'], ownRetentionItems: ['Plex'], ...own({ daily: 10, weekly: 4, monthly: 12 }) }),
          },
        }),
      );
      await userEvent.clear(kindPart('Docker').getByLabelText('Tägliche Stände'));
      await userEvent.type(kindPart('Docker').getByLabelText('Tägliche Stände'), '5');
      await save();
      expect(
        await within(dialog()).findByText(
          'Beim nächsten Backup in Storage Box entfernt die App ältere Stände von Nextcloud, MariaDB, die nach den neuen Zahlen nicht mehr bleiben. Das können viele auf einmal sein. Den Platz gibt das Aufräumen frei.',
        ),
      ).toBeVisible();
      expect(patchTarget).not.toHaveBeenCalled();
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Ja, speichern' }));
      expect(patchTarget).toHaveBeenCalledTimes(1);
    });

    it('smaller numbers of the target ask for the entries of the kinds that follow it, all kinds in one sentence', async () => {
      open(box({ kinds: { folders: kindOf({ usedBy: ['Nextcloud', 'MariaDB'] }), docker: kindOf({ usedBy: ['Plex'] }), vms: kindOf() } }));
      await userEvent.clear(number('daily'));
      await userEvent.type(number('daily'), '3');
      await save();
      expect(
        await within(dialog()).findByText(
          'Beim nächsten Backup in Storage Box entfernt die App ältere Stände von Nextcloud, MariaDB, Plex, die nach den neuen Zahlen nicht mehr bleiben. Das können viele auf einmal sein. Den Platz gibt das Aufräumen frei.',
        ),
      ).toBeVisible();
    });

    it('a kind going back from larger own numbers to Wie das Ziel asks too; no entry hit saves without asking', async () => {
      const larger = own({ daily: 10, weekly: 4, monthly: 12 });
      const { unmount } = open(box({ kinds: { ...kindsLike(), docker: kindOf({ usedBy: ['Nextcloud'], ...larger }) } }));
      await userEvent.click(kindPart('Docker').getAllByRole('radio', { name: 'Wie das Ziel' })[1]!);
      await save();
      expect(await within(dialog()).findByText(/entfernt die App ältere Stände von Nextcloud,/)).toBeVisible();
      expect(patchTarget).not.toHaveBeenCalled();
      unmount();

      open(box({ kinds: { ...kindsLike(), docker: kindOf({ usedBy: ['Nextcloud'], ownRetentionItems: ['Nextcloud'], ...larger }) } }));
      await userEvent.click(kindPart('Docker').getAllByRole('radio', { name: 'Wie das Ziel' })[1]!);
      await save();
      expect(patchTarget).toHaveBeenCalledTimes(1);
      expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
    });

    it('Eigene Zahlen haben above names only entries whose kind has no own numbers; the part of the kind names its own', () => {
      open(
        box({
          kinds: {
            ...kindsLike(),
            folders: kindOf({ ownRetentionItems: ['Dokumente'] }),
            docker: kindOf({ ownRetentionItems: ['Plex'], ...own({ daily: 4, weekly: 4, monthly: 6 }) }),
          },
        }),
      );
      expect(within(dialog()).getAllByText(/^Eigene Zahlen haben:/).map((node) => node.textContent)).toEqual([
        'Eigene Zahlen haben: Dokumente. Für sie gilt das hier nicht.',
        'Eigene Zahlen haben: Plex. Für sie gilt das hier nicht.',
      ]);
      expect(kindPart('Docker').getByText('Eigene Zahlen haben: Plex. Für sie gilt das hier nicht.')).toBeVisible();
    });

    it('a wrong field in a kind stands at that field, and Speichern jumps to the first wrong field', async () => {
      open(box({ kinds: { ...kindsLike(), docker: kindOf(own({ daily: 4, weekly: 4, monthly: 6 })), vms: kindOf({ schedule: MONTHLY, effectiveSchedule: MONTHLY }) } }));
      await userEvent.clear(kindPart('VMs').getByLabelText('Tag im Monat'));
      await userEvent.clear(kindPart('Docker').getByLabelText('Wöchentliche Stände'));
      await save();
      expect(await kindPart('Docker').findByText('Trag ganze Zahlen von 0 bis 999 ein.')).toBeVisible();
      expect(kindPart('VMs').getByText('Der Tag muss zwischen 1 und 31 liegen.')).toBeVisible();
      // Docker stands above the VMs: the first wrong field is its numbers.
      expect(kindPart('Docker').getByLabelText('Wöchentliche Stände')).toHaveFocus();
      expect(patchTarget).not.toHaveBeenCalled();
    });

    it('a change of a field in a kind takes the question back', async () => {
      open(box({ kinds: { ...kindsLike(), docker: kindOf({ usedBy: ['Nextcloud'], ...own({ daily: 10, weekly: 4, monthly: 12 }) }) } }));
      await userEvent.clear(kindPart('Docker').getByLabelText('Tägliche Stände'));
      await userEvent.type(kindPart('Docker').getByLabelText('Tägliche Stände'), '2');
      await save();
      await within(dialog()).findByRole('alert');
      await userEvent.clear(kindPart('Docker').getByLabelText('Tägliche Stände'));
      await userEvent.type(kindPart('Docker').getByLabelText('Tägliche Stände'), '20');
      expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
    });

    describe('the question before smaller numbers', () => {
      const scrolled = vi.fn();
      const asked = () => within(dialog()).getByRole('alert');
      beforeEach(() => {
        scrolled.mockReset();
        Element.prototype.scrollIntoView = scrolled;
      });
      afterEach(() => {
        // jsdom has no scrollIntoView of its own.
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      });

      it('is scrolled into view when it appears, and again when it appears anew after a change', async () => {
        open(box({ usedBy: ['Fotos'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos'] }) } }));
        await userEvent.clear(number('daily'));
        await userEvent.type(number('daily'), '3');
        expect(scrolled).not.toHaveBeenCalled();
        await save();
        const question = await within(dialog()).findByRole('alert');
        await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
        expect(scrolled.mock.contexts[0]).toBe(question);
        expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' });
        await userEvent.clear(number('daily'));
        await userEvent.type(number('daily'), '2');
        await save();
        await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(2));
        expect(scrolled.mock.contexts[1]).toBe(asked());
      });
    });

    describe('the sentence for VMs with a schedule of their own', () => {
      const HINT = 'Für ihr Backup fährt die App eine VM herunter. Sicherst du VMs hier öfter, kann das öfter geschehen.';

      it('stands below the schedule fields of the VMs once „Eigener“ is chosen, as plain text', async () => {
        open();
        expect(within(dialog()).queryByText(HINT)).toBeNull();
        await userEvent.click(kindPart('VMs').getByRole('radio', { name: 'Eigener' }));
        const hint = kindPart('VMs').getByText(HINT);
        expect(hint).toBeVisible();
        expect(hint).not.toHaveAttribute('role');
        expect(hint.compareDocumentPosition(kindPart('VMs').getByLabelText('Uhrzeit')) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
        // The numbers row of the part stands below it.
        expect(hint.compareDocumentPosition(kindPart('VMs').getByText('Aufbewahrung')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      });

      it('is not there while the VMs follow the target', () => {
        open();
        expect(within(dialog()).queryByText(HINT)).toBeNull();
      });

      it('is there at the start when the VMs have a schedule of their own', () => {
        open(box({ kinds: { ...kindsLike(), vms: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }) } }));
        expect(kindPart('VMs').getByText(HINT)).toBeVisible();
      });

      it('is not there for folders or Docker, also with a schedule of their own', async () => {
        open(box({ kinds: { ...kindsLike(), docker: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }) } }));
        await userEvent.click(kindPart('Ordner').getByRole('radio', { name: 'Eigener' }));
        expect(kindPart('Docker').getByRole('radio', { name: 'Eigener' })).toBeChecked();
        expect(kindPart('Ordner').getByRole('radio', { name: 'Eigener' })).toBeChecked();
        expect(within(dialog()).queryByText(HINT)).toBeNull();
      });
    });

    describe('the sentence under the numbers of a kind', () => {
      const FOLDERS = /Von jedem Ordner bleiben bis zu so viele Stände erhalten/;
      const DOCKER = 'Von jedem Container bleiben bis zu so viele Stände erhalten. Die übrigen entfernt die App nach jedem Backup, das in Ordnung war. Von einem ausgeschalteten Container entfernt sie nichts.';
      const VMS = 'Von jeder VM bleiben bis zu so viele Stände erhalten. Die übrigen entfernt die App nach jedem Backup, das in Ordnung war. Von einer ausgeschalteten VM entfernt sie nichts.';

      it('speaks of containers in the part of Docker and of VMs in the part of the VMs, not of folders', async () => {
        open();
        for (const name of ['Docker', 'VMs'] as const) await userEvent.click(kindPart(name).getByRole('radio', { name: 'Eigene' }));
        expect(kindPart('Docker').getByText(DOCKER)).toBeVisible();
        expect(kindPart('Docker').queryByText(FOLDERS)).toBeNull();
        expect(kindPart('VMs').getByText(VMS)).toBeVisible();
        expect(kindPart('VMs').queryByText(FOLDERS)).toBeNull();
      });

      it('keeps the sentence about folders for the part of the folders and for the target’s own numbers', async () => {
        open();
        await userEvent.click(kindPart('Ordner').getByRole('radio', { name: 'Eigene' }));
        expect(kindPart('Ordner').getByText(FOLDERS)).toBeVisible();
        // The target's own part: the one sentence outside every kind part.
        expect(within(dialog()).getAllByText(FOLDERS)).toHaveLength(2);
        expect(within(dialog()).queryByText(DOCKER)).toBeNull();
        expect(within(dialog()).queryByText(VMS)).toBeNull();
      });
    });
  });
});
