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
const WEDNESDAYS: Schedule = { kind: 'weekdays', weekdays: [3], time: '04:00' };
const MONTHLY: Schedule = { kind: 'monthly', day: 1, time: '05:00' };

/** One kind as the server gives it, with what a test names of it. */
const kindOf = (partial: Partial<TargetKindView> = {}): TargetKindView => ({ ...kindLikeTarget(), ...partial });
const kindsLike = () => ({ folders: kindOf(), docker: kindOf(), vms: kindOf() });
/** What the window of the schedule sends for kinds that follow the target, and what the window of the numbers sends. */
const SCHEDULES_LIKE = { folders: { schedule: null }, docker: { schedule: null }, vms: { schedule: null } };
const NUMBERS_LIKE = { folders: { retention: null }, docker: { retention: null }, vms: { retention: null } };
const own = (numbers: { daily: number; weekly: number; monthly: number }) => ({ retention: numbers, effectiveRetention: numbers });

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

type Part = 'schedule' | 'retention';
const TITLES: Record<Part, string> = { schedule: 'Storage Box: Zeitplan', retention: 'Storage Box: Aufbewahrung' };
let shown: Part = 'schedule';

const dialog = () => screen.getByRole('dialog', { name: TITLES[shown] });
const number = (kind: 'daily' | 'weekly' | 'monthly') => within(dialog()).getByLabelText(kind === 'daily' ? 'Tägliche Stände' : kind === 'weekly' ? 'Wöchentliche Stände' : 'Monatliche Stände');
/** The choices of the target's own schedule, not of a kind. */
const targetSchedule = () => within(within(dialog()).getByRole('radiogroup', { name: 'Für das ganze Ziel' }));
const kindPart = (name: 'Ordner' | 'Docker' | 'VMs') => within(within(dialog()).getByRole('region', { name }));
const save = () => userEvent.click(within(dialog()).getByRole('button', { name: /^(Speichern|Ja, speichern)$/ }));

function open(part: Part, target = box(), overall: Schedule | null = OVERALL) {
  shown = part;
  return render(
    <main>
      <TargetWhenDialog part={part} target={target} overall={overall} onSaved={onSaved} onClose={onClose} />
    </main>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(patchTarget).mockResolvedValue({ cleanUpRunning: false });
});

// Asked for on 20.12.2026: „die rotation muss vom zeitplan abgekapselt werden und pro ziel definierbar sein.“ One window
// for when a target is backed up, another for how many states it keeps; neither shows or sends what the other is about.
describe('TargetWhenDialog: Zeitplan', () => {
  it('offers the overall schedule with its rhythm and an own one, starts at what the target has, and has no numbers', () => {
    open('schedule');
    expect(within(dialog()).getByRole('radio', { name: 'Wie der Gesamtzeitplan: täglich 03:00' })).toBeChecked();
    expect(targetSchedule().getByRole('radio', { name: 'Eigener' })).not.toBeChecked();
    expect(within(dialog()).queryByLabelText('Tägliche Stände')).not.toBeInTheDocument();
    expect(within(dialog()).queryByRole('radio', { name: 'Eigene' })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /wann und wie lange/ })).not.toBeInTheDocument();
  });

  it('starts at \u201eEigener" with the own rhythm of the target', () => {
    open('schedule', box({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }));
    expect(targetSchedule().getByRole('radio', { name: 'Eigener' })).toBeChecked();
    expect(within(dialog()).getByRole('radio', { name: 'An bestimmten Wochentagen' })).toBeChecked();
    expect(within(dialog()).getByRole('checkbox', { name: 'Sonntag' })).toBeChecked();
    expect(within(dialog()).getByLabelText('Uhrzeit')).toHaveValue('04:00');
  });

  it('sends schedule null for the overall schedule, and not a word about the numbers', async () => {
    open('schedule', box({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }));
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'Wie der Gesamtzeitplan: täglich 03:00' }));
    // The fields of the own rhythm are gone.
    expect(within(dialog()).queryByLabelText('Uhrzeit')).not.toBeInTheDocument();
    await save();
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { schedule: null, kinds: SCHEDULES_LIKE });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('sends the own rhythm as the server keeps it', async () => {
    open('schedule');
    await userEvent.click(targetSchedule().getByRole('radio', { name: 'Eigener' }));
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'An bestimmten Wochentagen' }));
    await userEvent.click(within(dialog()).getByRole('checkbox', { name: 'Sonntag' }));
    await userEvent.clear(within(dialog()).getByLabelText('Uhrzeit'));
    await userEvent.type(within(dialog()).getByLabelText('Uhrzeit'), '0400');
    await save();
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', {
      schedule: { kind: 'weekdays', weekdays: [7], time: '04:00' },
      kinds: SCHEDULES_LIKE,
    });
  });

  it('sends nothing while a field is wrong, and says which', async () => {
    open('schedule');
    await userEvent.click(targetSchedule().getByRole('radio', { name: 'Eigener' }));
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'An bestimmten Wochentagen' }));
    await save();
    expect(await within(dialog()).findByText('Wähle mindestens einen Wochentag.')).toBeInTheDocument();
    expect(patchTarget).not.toHaveBeenCalled();
  });

  it('never asks about older states, whatever the numbers of the target are', async () => {
    open('schedule', box({ usedBy: ['Fotos'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos'] }) } }));
    await userEvent.click(targetSchedule().getByRole('radio', { name: 'Eigener' }));
    await save();
    expect(patchTarget).toHaveBeenCalledTimes(1);
    expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('explains what the stored seven daily states mean at a Sunday target', () => {
    open('schedule', box({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }));
    expect(
      within(dialog()).getByText('Sichert ein Ziel nur sonntags, heißt \u201e7 tägliche\u201c: die letzten 7 Sonntage.'),
    ).toBeInTheDocument();
  });

  it('follows the chosen rhythm in that sentence, with the numbers the target has', async () => {
    open('schedule', box({ schedule: WEDNESDAYS, effectiveSchedule: WEDNESDAYS, retention: { daily: 14, weekly: 4, monthly: 12 } }));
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
    open('schedule', box());
    expect(within(dialog()).queryByText(/heißt \u201e/)).not.toBeInTheDocument();
  });

  it('says why saving failed and stays open', async () => {
    vi.mocked(patchTarget).mockRejectedValue(new ApiFailure(400, 'invalid_input'));
    open('schedule');
    await save();
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent('Bitte prüfe deine Eingaben.');
    expect(onClose).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('names an overall schedule that cannot be read', () => {
    open('schedule', box(), null);
    expect(within(dialog()).getByRole('radio', { name: /^Wie der Gesamtzeitplan: nicht lesbar/ })).toBeChecked();
  });

  describe('per kind (Etappe 9)', () => {
    it('shows Eigens für Ordner, Docker oder VMs with three open parts, each with the one choice of its schedule', () => {
      open('schedule');
      expect(within(dialog()).getByRole('heading', { name: 'Eigens für Ordner, Docker oder VMs' })).toBeVisible();
      expect(within(dialog()).getByText('Was du hier nicht änderst, folgt dem Ziel oben.')).toBeVisible();
      for (const name of ['Ordner', 'Docker', 'VMs'] as const) {
        const part = kindPart(name);
        expect(part.getAllByRole('radiogroup')).toHaveLength(1);
        expect(part.getByRole('radio', { name: 'Wie das Ziel' })).toBeChecked();
        expect(part.getByRole('radio', { name: 'Eigener' })).not.toBeChecked();
        expect(part.queryByText('Aufbewahrung')).not.toBeInTheDocument();
      }
    });

    it('starts at what each kind has of its own', () => {
      open('schedule', box({ kinds: { ...kindsLike(), docker: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS, ...own({ daily: 4, weekly: 4, monthly: 6 }) }) } }));
      expect(kindPart('Docker').getByRole('radio', { name: 'Eigener' })).toBeChecked();
      expect(kindPart('Docker').getByRole('checkbox', { name: 'Sonntag' })).toBeChecked();
      expect(kindPart('Docker').queryByLabelText('Tägliche Stände')).not.toBeInTheDocument();
      expect(kindPart('Ordner').getByRole('radio', { name: 'Wie das Ziel' })).toBeChecked();
    });

    it('Eigener fills the fields with the target\u2019s schedule as the form stands', async () => {
      open('schedule', box({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }));
      await userEvent.click(kindPart('Docker').getByRole('radio', { name: 'Eigener' }));
      expect(kindPart('Docker').getByRole('checkbox', { name: 'Sonntag' })).toBeChecked();
      expect(kindPart('Docker').getByLabelText('Uhrzeit')).toHaveValue('04:00');
    });

    it('saving sends the schedule of the target and of all three kinds in one PATCH, and no numbers', async () => {
      open(
        'schedule',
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
        kinds: {
          folders: { schedule: null },
          docker: { schedule: { kind: 'weekdays', weekdays: [7], time: '04:00' } },
          vms: { schedule: { kind: 'monthly', day: 1, time: '05:00' } },
        },
      });
    });

    it('going back to Wie das Ziel sends null for the schedule of the kind', async () => {
      open('schedule', box({ kinds: { ...kindsLike(), vms: kindOf({ schedule: MONTHLY, effectiveSchedule: MONTHLY }) } }));
      await userEvent.click(kindPart('VMs').getByRole('radio', { name: 'Wie das Ziel' }));
      await save();
      expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { schedule: null, kinds: SCHEDULES_LIKE });
    });

    it('the hint under the own schedule of a kind names the kind and the numbers in force for it', () => {
      open('schedule', box({ kinds: { ...kindsLike(), docker: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS, ...own({ daily: 4, weekly: 4, monthly: 6 }) }) } }));
      expect(kindPart('Docker').getByText('Sichert Docker in diesem Ziel nur sonntags, heißt \u201e4 tägliche\u201c: die letzten 4 Sonntage.')).toBeVisible();
      // A kind that follows the target has no sentence of its own: the one of the target says it.
      expect(kindPart('Ordner').queryByText(/heißt \u201e/)).not.toBeInTheDocument();
    });

    it('a wrong field in a kind stands at that field, and Speichern jumps to it', async () => {
      open('schedule', box({ kinds: { ...kindsLike(), vms: kindOf({ schedule: MONTHLY, effectiveSchedule: MONTHLY }) } }));
      await userEvent.clear(kindPart('VMs').getByLabelText('Tag im Monat'));
      await save();
      expect(await kindPart('VMs').findByText('Der Tag muss zwischen 1 und 31 liegen.')).toBeVisible();
      expect(kindPart('VMs').getByLabelText('Tag im Monat')).toHaveFocus();
      expect(patchTarget).not.toHaveBeenCalled();
    });

    describe('the sentence for VMs with a schedule of their own', () => {
      const HINT = 'Für ihr Backup fährt die App eine VM herunter. Sicherst du VMs hier öfter, kann das öfter geschehen.';

      it('stands below the schedule fields of the VMs once „Eigener“ is chosen, as plain text', async () => {
        open('schedule');
        expect(within(dialog()).queryByText(HINT)).toBeNull();
        await userEvent.click(kindPart('VMs').getByRole('radio', { name: 'Eigener' }));
        const hint = kindPart('VMs').getByText(HINT);
        expect(hint).toBeVisible();
        expect(hint).not.toHaveAttribute('role');
        expect(hint.compareDocumentPosition(kindPart('VMs').getByLabelText('Uhrzeit')) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
      });

      it('is not there while the VMs follow the target', () => {
        open('schedule');
        expect(within(dialog()).queryByText(HINT)).toBeNull();
      });

      it('is there at the start when the VMs have a schedule of their own', () => {
        open('schedule', box({ kinds: { ...kindsLike(), vms: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }) } }));
        expect(kindPart('VMs').getByText(HINT)).toBeVisible();
      });

      it('is not there for folders or Docker, also with a schedule of their own', async () => {
        open('schedule', box({ kinds: { ...kindsLike(), docker: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }) } }));
        await userEvent.click(kindPart('Ordner').getByRole('radio', { name: 'Eigener' }));
        expect(kindPart('Docker').getByRole('radio', { name: 'Eigener' })).toBeChecked();
        expect(kindPart('Ordner').getByRole('radio', { name: 'Eigener' })).toBeChecked();
        expect(within(dialog()).queryByText(HINT)).toBeNull();
      });
    });
  });
});

describe('TargetWhenDialog: Aufbewahrung', () => {
  it('shows the numbers of the target and nothing of the schedule', () => {
    open('retention');
    expect(number('daily')).toHaveValue(7);
    expect(number('weekly')).toHaveValue(4);
    expect(number('monthly')).toHaveValue(12);
    expect(within(dialog()).queryByRole('radio', { name: /^Wie der Gesamtzeitplan/ })).not.toBeInTheDocument();
    expect(within(dialog()).queryByRole('radio', { name: 'Eigener' })).not.toBeInTheDocument();
    expect(within(dialog()).queryByLabelText('Uhrzeit')).not.toBeInTheDocument();
  });

  it('sends the numbers, and not a word about the schedule', async () => {
    open('retention', box({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }));
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '9');
    await save();
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { retention: { daily: 9, weekly: 4, monthly: 12 }, kinds: NUMBERS_LIKE });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('sends nothing while a number is wrong, says so and goes to it', async () => {
    open('retention');
    await userEvent.clear(number('weekly'));
    await save();
    expect(await within(dialog()).findByText('Trag ganze Zahlen von 0 bis 999 ein.')).toBeInTheDocument();
    expect(number('weekly')).toHaveFocus();
    expect(patchTarget).not.toHaveBeenCalled();
  });

  it('asks before smaller numbers and names the folders that follow', async () => {
    open('retention', box({ usedBy: ['Fotos', 'Dokumente'], ownRetentionItems: ['Dokumente'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos', 'Dokumente'], ownRetentionItems: ['Dokumente'] }) } }));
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
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { retention: { daily: 3, weekly: 4, monthly: 12 }, kinds: NUMBERS_LIKE });
  });

  it('sends nothing when \u201eAbbrechen\u201c is pressed while the question stands', async () => {
    open('retention', box({ usedBy: ['Fotos'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos'] }) } }));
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
    open('retention', box({ usedBy: ['Fotos'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos'] }) } }));
    await userEvent.clear(number('monthly'));
    await userEvent.type(number('monthly'), '6');
    await save();
    await within(dialog()).findByRole('alert');
    await userEvent.clear(number('monthly'));
    await userEvent.type(number('monthly'), '24');
    expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
    await save();
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { retention: { daily: 7, weekly: 4, monthly: 24 }, kinds: NUMBERS_LIKE });
  });

  it('does not ask for bigger numbers', async () => {
    open('retention', box({ usedBy: ['Fotos'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos'] }) } }));
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '10');
    await save();
    expect(patchTarget).toHaveBeenCalledTimes(1);
    expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not ask when no folder follows the numbers of the target', async () => {
    open('retention', box({ usedBy: ['Dokumente'], ownRetentionItems: ['Dokumente'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Dokumente'], ownRetentionItems: ['Dokumente'] }) } }));
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '3');
    await save();
    expect(patchTarget).toHaveBeenCalledTimes(1);
  });

  it('explains seven daily states at a Sunday target, from the schedule the target has', () => {
    open('retention', box({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS }));
    expect(
      within(dialog()).getByText('Sichert ein Ziel nur sonntags, heißt \u201e7 tägliche\u201c: die letzten 7 Sonntage.'),
    ).toBeInTheDocument();
  });

  it('follows the typed number in that sentence', async () => {
    open('retention', box({ schedule: WEDNESDAYS, effectiveSchedule: WEDNESDAYS }));
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '14');
    expect(
      within(dialog()).getByText('Sichert ein Ziel nur mittwochs, heißt \u201e14 tägliche\u201c: die letzten 14 Mittwoche.'),
    ).toBeInTheDocument();
  });

  it('says nothing about days for a daily rhythm or for several weekdays', () => {
    open('retention', box());
    expect(within(dialog()).queryByText(/heißt \u201e/)).not.toBeInTheDocument();
  });

  it('names the folders with own numbers', () => {
    open('retention', box({ ownRetentionItems: ['Dokumente', 'Rechnungen'], kinds: { ...kindsLike(), folders: kindOf({ ownRetentionItems: ['Dokumente', 'Rechnungen'] }) } }));
    expect(
      within(dialog()).getByText('Eigene Zahlen haben: Dokumente, Rechnungen. Für sie gilt das hier nicht.'),
    ).toBeInTheDocument();
  });

  it('says nothing about own numbers when no folder has them', () => {
    open('retention', box());
    expect(within(dialog()).queryByText(/Eigene Zahlen haben/)).not.toBeInTheDocument();
  });

  it('says why saving failed and stays open', async () => {
    vi.mocked(patchTarget).mockRejectedValue(new ApiFailure(400, 'invalid_input'));
    open('retention');
    await save();
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent('Bitte prüfe deine Eingaben.');
    expect(onClose).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  describe('per kind (Etappe 9)', () => {
    it('shows Eigens für Ordner, Docker oder VMs with three open parts, each with the one choice of its numbers', () => {
      open('retention');
      expect(within(dialog()).getByRole('heading', { name: 'Eigens für Ordner, Docker oder VMs' })).toBeVisible();
      expect(within(dialog()).getByText('Was du hier nicht änderst, folgt dem Ziel oben.')).toBeVisible();
      for (const name of ['Ordner', 'Docker', 'VMs'] as const) {
        const part = kindPart(name);
        expect(part.getAllByRole('radiogroup')).toHaveLength(1);
        expect(part.getByRole('radio', { name: 'Wie das Ziel' })).toBeChecked();
        expect(part.getByRole('radio', { name: 'Eigene' })).not.toBeChecked();
        expect(part.queryByText('Zeitplan')).not.toBeInTheDocument();
      }
    });

    it('starts at what each kind has of its own', () => {
      open('retention', box({ kinds: { ...kindsLike(), docker: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS, ...own({ daily: 4, weekly: 4, monthly: 6 }) }) } }));
      expect(kindPart('Docker').getByRole('radio', { name: 'Eigene' })).toBeChecked();
      expect(kindPart('Docker').getByLabelText('Tägliche Stände')).toHaveValue(4);
      expect(kindPart('Docker').queryByRole('checkbox', { name: 'Sonntag' })).not.toBeInTheDocument();
      expect(kindPart('Ordner').getByRole('radio', { name: 'Wie das Ziel' })).toBeChecked();
    });

    it('Eigene fills the fields with the numbers of the form above', async () => {
      open('retention');
      await userEvent.clear(number('daily'));
      await userEvent.type(number('daily'), '9');
      await userEvent.click(kindPart('Docker').getByRole('radio', { name: 'Eigene' }));
      expect(kindPart('Docker').getByLabelText('Tägliche Stände')).toHaveValue(9);
      expect(kindPart('Docker').getByLabelText('Wöchentliche Stände')).toHaveValue(4);
      expect(kindPart('Docker').getByLabelText('Monatliche Stände')).toHaveValue(12);
    });

    it('saving sends the numbers of the target and of all three kinds in one PATCH, and no schedule', async () => {
      open(
        'retention',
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
        retention: { daily: 7, weekly: 4, monthly: 12 },
        kinds: {
          folders: { retention: null },
          docker: { retention: { daily: 4, weekly: 4, monthly: 6 } },
          vms: { retention: null },
        },
      });
    });

    it('the hint under the numbers of a kind names the kind: Sichert Docker in diesem Ziel nur sonntags, heißt \u201e4 tägliche\u201c: die letzten 4 Sonntage.', () => {
      open('retention', box({ kinds: { ...kindsLike(), docker: kindOf({ schedule: SUNDAYS, effectiveSchedule: SUNDAYS, ...own({ daily: 4, weekly: 4, monthly: 6 }) }) } }));
      expect(kindPart('Docker').getByText('Sichert Docker in diesem Ziel nur sonntags, heißt \u201e4 tägliche\u201c: die letzten 4 Sonntage.')).toBeVisible();
    });

    it('the hint of a kind uses the schedule in force for the kind, and says nothing for a daily rhythm', () => {
      const everyThree: Schedule = { kind: 'everyDays', days: 3, from: '2026-12-01', time: '04:00' };
      open(
        'retention',
        box({
          schedule: everyThree,
          effectiveSchedule: everyThree,
          kinds: { ...kindsLike(), docker: kindOf(own({ daily: 6, weekly: 4, monthly: 12 })), vms: kindOf({ effectiveSchedule: everyThree, ...own({ daily: 5, weekly: 4, monthly: 12 }) }) },
        }),
      );
      expect(kindPart('VMs').getByText('Sichert VMs in diesem Ziel nur alle 3 Tage, heißt \u201e5 tägliche\u201c: die letzten 5 Backups, also etwa 15 Tage.')).toBeVisible();
      // Docker backs up daily here (the fixture's schedule of a kind): no sentence.
      expect(kindPart('Docker').queryByText(/heißt \u201e/)).not.toBeInTheDocument();
    });

    it('smaller numbers of a kind ask once, naming the entries of that kind without own numbers', async () => {
      open(
        'retention',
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
      open('retention', box({ kinds: { folders: kindOf({ usedBy: ['Nextcloud', 'MariaDB'] }), docker: kindOf({ usedBy: ['Plex'] }), vms: kindOf() } }));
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
      const { unmount } = open('retention', box({ kinds: { ...kindsLike(), docker: kindOf({ usedBy: ['Nextcloud'], ...larger }) } }));
      await userEvent.click(kindPart('Docker').getByRole('radio', { name: 'Wie das Ziel' }));
      await save();
      expect(await within(dialog()).findByText(/entfernt die App ältere Stände von Nextcloud,/)).toBeVisible();
      expect(patchTarget).not.toHaveBeenCalled();
      unmount();

      open('retention', box({ kinds: { ...kindsLike(), docker: kindOf({ usedBy: ['Nextcloud'], ownRetentionItems: ['Nextcloud'], ...larger }) } }));
      await userEvent.click(kindPart('Docker').getByRole('radio', { name: 'Wie das Ziel' }));
      await save();
      expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { retention: { daily: 7, weekly: 4, monthly: 12 }, kinds: NUMBERS_LIKE });
      expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
    });

    it('Eigene Zahlen haben above names only entries whose kind has no own numbers; the part of the kind names its own', () => {
      open(
        'retention',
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

    it('a wrong number in a kind stands at that field, and Speichern jumps to it', async () => {
      open('retention', box({ kinds: { ...kindsLike(), docker: kindOf(own({ daily: 4, weekly: 4, monthly: 6 })) } }));
      await userEvent.clear(kindPart('Docker').getByLabelText('Wöchentliche Stände'));
      await save();
      expect(await kindPart('Docker').findByText('Trag ganze Zahlen von 0 bis 999 ein.')).toBeVisible();
      expect(kindPart('Docker').getByLabelText('Wöchentliche Stände')).toHaveFocus();
      expect(patchTarget).not.toHaveBeenCalled();
    });

    it('a change of a field in a kind takes the question back', async () => {
      open('retention', box({ kinds: { ...kindsLike(), docker: kindOf({ usedBy: ['Nextcloud'], ...own({ daily: 10, weekly: 4, monthly: 12 }) }) } }));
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
        open('retention', box({ usedBy: ['Fotos'], kinds: { ...kindsLike(), folders: kindOf({ usedBy: ['Fotos'] }) } }));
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

    describe('the sentence under the numbers of a kind', () => {
      const FOLDERS = /Von jedem Ordner bleiben bis zu so viele Stände erhalten/;
      const DOCKER = 'Von jedem Container bleiben bis zu so viele Stände erhalten. Die übrigen entfernt die App nach jedem Backup, das in Ordnung war. Von einem ausgeschalteten Container entfernt sie nichts.';
      const VMS = 'Von jeder VM bleiben bis zu so viele Stände erhalten. Die übrigen entfernt die App nach jedem Backup, das in Ordnung war. Von einer ausgeschalteten VM entfernt sie nichts.';

      it('speaks of containers in the part of Docker and of VMs in the part of the VMs, not of folders', async () => {
        open('retention');
        for (const name of ['Docker', 'VMs'] as const) await userEvent.click(kindPart(name).getByRole('radio', { name: 'Eigene' }));
        expect(kindPart('Docker').getByText(DOCKER)).toBeVisible();
        expect(kindPart('Docker').queryByText(FOLDERS)).toBeNull();
        expect(kindPart('VMs').getByText(VMS)).toBeVisible();
        expect(kindPart('VMs').queryByText(FOLDERS)).toBeNull();
      });

      it('keeps the sentence about folders for the part of the folders and for the target’s own numbers', async () => {
        open('retention');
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
