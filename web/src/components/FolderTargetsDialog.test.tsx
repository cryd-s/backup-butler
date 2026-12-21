import type { ItemCopyView, OverviewItem, OverviewPair, Schedule, TargetKindView, TargetView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, getTargets, saveItemSettings } from '../api.ts';
import { t } from '../strings.ts';
import { containerItem } from '../test/docker-fixture.ts';
import { folderItem, kindLikeTarget, targetExtras, vmItem } from '../test/overview-fixture.ts';
import { FolderTargetsDialog } from './FolderTargetsDialog.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getTargets: vi.fn(),
  saveItemSettings: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const onClose = vi.fn();
const onSaved = vi.fn();

const DAILY: Schedule = { kind: 'daily', time: '03:00' };
const SUNDAYS: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
const EVERY_2: Schedule = { kind: 'everyDays', days: 2, time: '02:00', from: '2026-12-01' };
const GB = 1_000_000_000;

/** What the server gives for a kind that has nothing of its own: the target's schedule and numbers. */
const likeTarget = (made: TargetView, own: Partial<TargetKindView> = {}): TargetKindView => ({
  ...kindLikeTarget(), effectiveSchedule: made.effectiveSchedule, effectiveRetention: made.retention, ...own,
});

function target(partial: Partial<TargetView> & Pick<TargetView, 'id' | 'name'>, kinds: Partial<Record<'folders' | 'docker' | 'vms', Partial<TargetKindView>>> = {}): TargetView {
  const made: TargetView = {
    kind: 'local',
    lastPrunedAt: null,
    usedBytes: null,
    freeBytes: null,
    totalBytes: null,
    reachable: true,
    inUse: true,
    ...targetExtras('/mnt/ziel'),
    schedule: null,
    effectiveSchedule: DAILY,
    ...partial,
  };
  return { ...made, kinds: { folders: likeTarget(made, kinds.folders), docker: likeTarget(made, kinds.docker), vms: likeTarget(made, kinds.vms) } };
}

const disk = target({ id: 'disk', name: 'Lokale Platte' });
const box = target({
  id: 'box', name: 'Storage Box', kind: 'storagebox', schedule: SUNDAYS, effectiveSchedule: SUNDAYS, takesUploadLimit: true, uploadLimitMbit: 20,
});
const drive = target({
  id: 'drive', name: 'Google Drive', kind: 'gdrive', schedule: EVERY_2, effectiveSchedule: EVERY_2, takesUploadLimit: true, uploadLimitMbit: 20,
});

/** A pair of the folder with a success, as the server sends it. */
const pairIn = (t: TargetView): OverviewPair => ({
  targetId: t.id, targetName: t.name, kind: t.kind, state: 'ok', lastSuccessAt: '2026-12-01T03:00:00.000Z', nextDueAt: null,
  overdueDays: null, upload: null, copiedFrom: null,
});

/** Dokumente: ticks the disk and the box, with states in both, and no numbers of its own. */
const docs = (partial: Partial<OverviewItem> = {}): OverviewItem =>
  folderItem({ id: 'i1', name: 'Dokumente', sizeBytes: 312 * GB, targetIds: ['disk', 'box'], pairs: [pairIn(disk), pairIn(box)], ...partial });

let client: QueryClient;

function open(item: OverviewItem = docs(), targets: TargetView[] = [disk, box, drive]) {
  vi.mocked(getTargets).mockResolvedValue(targets);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <main>
        <FolderTargetsDialog item={item} onSaved={onSaved} onClose={onClose} />
      </main>
    </QueryClientProvider>,
  );
}

const dialog = () => screen.getByRole('dialog', { name: 'Dokumente: wohin und wie lange' });
const tick = (name: string) => within(dialog()).getByRole('checkbox', { name: new RegExp(`^${name}`) });
const number = (kind: 'daily' | 'weekly' | 'monthly') =>
  within(dialog()).getByLabelText(kind === 'daily' ? 'Tägliche Stände' : kind === 'weekly' ? 'Wöchentliche Stände' : 'Monatliche Stände');
const button = (name: RegExp | string) => within(dialog()).getByRole('button', { name });
const save = () => userEvent.click(button(/^(Speichern|Ja, speichern)$/));

async function loaded(item?: OverviewItem, targets?: TargetView[]) {
  open(item, targets);
  await within(dialog()).findByRole('heading', { name: 'Ziele' });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(saveItemSettings).mockResolvedValue();
});

describe('FolderTargetsDialog', () => {
  it('lists every target with its rhythm, in the order of the settings, the ticked ones ticked', async () => {
    await loaded();
    const boxes = within(dialog()).getAllByRole('checkbox');
    expect(boxes.map((b) => b.closest('label')?.textContent)).toEqual([
      'Lokale Platte täglich 03:00',
      'Storage Box sonntags 04:00',
      'Google Drive alle 2 Tage um 02:00',
    ]);
    expect(tick('Lokale Platte')).toBeChecked();
    expect(tick('Storage Box')).toBeChecked();
    expect(tick('Google Drive')).not.toBeChecked();
  });

  it('sends targetIds and null for \u201eWie das Ziel\u201c', async () => {
    await loaded();
    expect(within(dialog()).getByRole('radio', { name: /^Wie das Ziel/ })).toBeChecked();
    await save();
    expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk', 'box'], retention: null });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('shows only the name of a single target, and is then for the numbers alone', async () => {
    await loaded(docs({ targetIds: ['disk'], pairs: [pairIn(disk)] }), [disk]);
    expect(within(dialog()).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(within(dialog()).getByText('Lokale Platte')).toBeInTheDocument();
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'Eigene' }));
    await userEvent.clear(number('daily'));
    await userEvent.type(number('daily'), '14');
    await save();
    // Smaller than 14? No: the numbers grow, so nothing is asked.
    expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk'], retention: { daily: 14, weekly: 4, monthly: 12 } });
  });

  // After the update a folder can tick no target while one is set up; the dialog is the only place to tick it.
  it('starts with the only target ticked when the folder ticks none, and saves it', async () => {
    await loaded(docs({ targetIds: [], pairs: [] }), [disk]);
    expect(within(dialog()).queryByText('Wähle mindestens ein Ziel.')).not.toBeInTheDocument();
    await save();
    expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk'], retention: null });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('needs at least one tick', async () => {
    await loaded();
    await userEvent.click(tick('Lokale Platte'));
    expect(within(dialog()).queryByText('Wähle mindestens ein Ziel.')).not.toBeInTheDocument();
    await userEvent.click(tick('Storage Box'));
    expect(within(dialog()).getByText('Wähle mindestens ein Ziel.')).toBeInTheDocument();
    await save();
    expect(saveItemSettings).not.toHaveBeenCalled();
    await userEvent.click(tick('Google Drive'));
    expect(within(dialog()).queryByText('Wähle mindestens ein Ziel.')).not.toBeInTheDocument();
  });

  it('prefills own numbers with those of the first ticked target', async () => {
    const other = target({ id: 'disk', name: 'Lokale Platte', retention: { daily: 3, weekly: 2, monthly: 1 } });
    await loaded(docs(), [other, box, drive]);
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'Eigene' }));
    expect([number('daily'), number('weekly'), number('monthly')].map((field) => (field as HTMLInputElement).value)).toEqual(['3', '2', '1']);
    // Unticking the first one does not change what was prefilled, nor what the person typed.
    await userEvent.clear(number('weekly'));
    await userEvent.type(number('weekly'), '9');
    await userEvent.click(tick('Lokale Platte'));
    expect((number('weekly') as HTMLInputElement).value).toBe('9');
  });

  it('starts at the own numbers of the folder', async () => {
    await loaded(docs({ retention: { daily: 14, weekly: 8, monthly: 24 } }));
    expect(within(dialog()).getByRole('radio', { name: 'Eigene' })).toBeChecked();
    expect((number('daily') as HTMLInputElement).value).toBe('14');
    await save();
    expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk', 'box'], retention: { daily: 14, weekly: 8, monthly: 24 } });
  });

  it('says in every target what the numbers of each ticked target are, when they differ', async () => {
    const other = target({ id: 'box2', name: 'Zweite Box', retention: { daily: 3, weekly: 2, monthly: 1 } });
    await loaded(docs({ targetIds: ['disk', 'box2'], pairs: [pairIn(disk), pairIn(other)] }), [disk, other]);
    expect(within(dialog()).getByText('Lokale Platte 7/4/12, Zweite Box 3/2/1')).toBeInTheDocument();
    // Untick one: the numbers are the same then, nothing to compare.
    await userEvent.click(tick('Zweite Box'));
    expect(within(dialog()).queryByText(/7\/4\/12/)).not.toBeInTheDocument();
  });

  it('says nothing about numbers while all ticked targets keep the same', async () => {
    await loaded();
    expect(within(dialog()).queryByText(/7\/4\/12/)).not.toBeInTheDocument();
  });

  it('refuses wrong numbers and names the field', async () => {
    await loaded(docs({ retention: { daily: 14, weekly: 8, monthly: 24 } }));
    await userEvent.clear(number('daily'));
    await save();
    expect(saveItemSettings).not.toHaveBeenCalled();
    expect(await within(dialog()).findByText('Trag ganze Zahlen von 0 bis 999 ein.')).toBeInTheDocument();
    expect(number('daily')).toHaveFocus();
  });

  describe('the questions before saving', () => {
    it('asks before a target with states goes, and closes without saving on \u201eAbbrechen\u201c', async () => {
      await loaded();
      await userEvent.click(tick('Storage Box'));
      await save();
      expect(saveItemSettings).not.toHaveBeenCalled();
      expect(within(dialog()).getByRole('alert')).toHaveTextContent(
        'Dokumente hat Stände in Storage Box. Sie bleiben dort, und du kannst sie weiter zurückholen. Die App entfernt dort keine alten Stände mehr.',
      );
      await userEvent.click(button('Abbrechen'));
      expect(onClose).toHaveBeenCalled();
      expect(saveItemSettings).not.toHaveBeenCalled();
    });

    it('saves after the answer yes', async () => {
      await loaded();
      await userEvent.click(tick('Storage Box'));
      await save();
      await userEvent.click(button('Ja, speichern'));
      expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk'], retention: null });
    });

    it('does not ask for a target that holds no states of the folder', async () => {
      await loaded(docs({ pairs: [pairIn(disk), { ...pairIn(box), state: 'waiting', lastSuccessAt: null }] }));
      await userEvent.click(tick('Storage Box'));
      await save();
      expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk'], retention: null });
    });

    it('tells how long the first upload takes, from the smaller of limit and measured rate', async () => {
      await loaded();
      await userEvent.click(tick('Google Drive'));
      await save();
      // 312 GB at 20 Mbit/s: 124 800 s, about 35 hours.
      expect(within(dialog()).getByRole('alert')).toHaveTextContent(
        'Das erste Backup lädt bis zu 312 GB zu Google Drive hoch. Bei höchstens 20 Mbit/s dauert das etwa 35 Stunden am Stück. Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.',
      );
      expect(within(dialog()).getByRole('alert')).toHaveTextContent(
        'Das erste Backup kommt mit dem nächsten Lauf des Ziels oder mit \u201eJetzt sichern\u201c.',
      );
      expect(saveItemSettings).not.toHaveBeenCalled();
      await userEvent.click(button('Ja, speichern'));
      expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk', 'box', 'drive'], retention: null });
    });

    it('counts with the measured rate when it is the smaller', async () => {
      // 1 250 000 bytes per second are 10 Mbit/s: twice as long as at 20.
      const slow = { ...drive, measuredBytesPerSecond: 1_250_000 };
      await loaded(docs(), [disk, box, slow]);
      await userEvent.click(tick('Google Drive'));
      await save();
      expect(within(dialog()).getByRole('alert')).toHaveTextContent('Bei etwa 10 Mbit/s dauert das etwa 3 Tage am Stück.');
    });

    it('counts with the limit when the measured rate is the larger', async () => {
      const quick = { ...drive, measuredBytesPerSecond: 10_000_000 };
      await loaded(docs(), [disk, box, quick]);
      await userEvent.click(tick('Google Drive'));
      await save();
      expect(within(dialog()).getByRole('alert')).toHaveTextContent('Bei höchstens 20 Mbit/s dauert das etwa 35 Stunden am Stück.');
    });

    it('counts with the measured rate alone when the target has no limit', async () => {
      const unlimited = { ...drive, uploadLimitMbit: null, measuredBytesPerSecond: 2_500_000 };
      await loaded(docs(), [disk, box, unlimited]);
      await userEvent.click(tick('Google Drive'));
      await save();
      expect(within(dialog()).getByRole('alert')).toHaveTextContent('Bei etwa 20 Mbit/s dauert das etwa 35 Stunden am Stück.');
    });

    it('says it does not know without limit and measurement', async () => {
      const unknown = { ...drive, uploadLimitMbit: null, measuredBytesPerSecond: null };
      await loaded(docs(), [disk, box, unknown]);
      await userEvent.click(tick('Google Drive'));
      await save();
      const asked = within(dialog()).getByRole('alert');
      expect(asked).toHaveTextContent('Das erste Backup lädt bis zu 312 GB zu Google Drive hoch.');
      expect(asked).toHaveTextContent('Wie lange es dauert, hängt an deiner Leitung. Die Übersicht zeigt es, sobald es läuft.');
      expect(asked).not.toHaveTextContent('Stunden');
    });

    it('says it does not know the duration when the size of the folder is not known', async () => {
      await loaded(docs({ sizeBytes: null }));
      await userEvent.click(tick('Google Drive'));
      await save();
      const asked = within(dialog()).getByRole('alert');
      expect(asked).toHaveTextContent('Das erste Backup lädt den ganzen Ordner zu Google Drive hoch.');
      expect(asked).toHaveTextContent('Wie lange es dauert, hängt an deiner Leitung.');
    });

    // Beta, 20.12.2026: a tester had picked 1 of 24 subfolders and read „den ganzen Ordner“.
    it('names the subfolders picked instead of the whole folder when some are deselected', async () => {
      await loaded(docs({ sizeBytes: null, subfolders: { selected: 1, total: 24 } }));
      await userEvent.click(tick('Google Drive'));
      await save();
      const asked = within(dialog()).getByRole('alert');
      expect(asked).toHaveTextContent('Das erste Backup lädt 1 von 24 Unterordnern und die Dateien direkt im Ordner zu Google Drive hoch.');
      expect(asked).not.toHaveTextContent('den ganzen Ordner');
    });

    // A former target holds states of the folder: the pair goes on from its last state, there is no first upload.
    it('asks nothing about a first upload when a former target over the internet comes back', async () => {
      await loaded(docs({ formerTargets: [{ targetId: 'drive', name: 'Google Drive' }] }));
      await userEvent.click(tick('Google Drive'));
      await save();
      expect(within(dialog()).queryByText(/Das erste Backup/)).not.toBeInTheDocument();
      expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk', 'box', 'drive'], retention: null });
    });

    it('asks nothing about a target that is added in the house', async () => {
      const second = target({ id: 'usb', name: 'USB-Platte', kind: 'usb' });
      await loaded(docs(), [disk, box, second]);
      await userEvent.click(tick('USB-Platte'));
      await save();
      expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk', 'box', 'usb'], retention: null });
    });

    it('asks before a smaller number', async () => {
      await loaded(docs({ retention: { daily: 14, weekly: 8, monthly: 24 } }));
      await userEvent.clear(number('daily'));
      await userEvent.type(number('daily'), '7');
      await save();
      expect(saveItemSettings).not.toHaveBeenCalled();
      expect(within(dialog()).getByRole('alert')).toHaveTextContent(
        'Beim nächsten Backup in Lokale Platte, Storage Box entfernt die App ältere Stände von Dokumente, die nach den neuen Zahlen nicht mehr bleiben. Das können viele auf einmal sein. Den Platz gibt das Aufräumen frei.',
      );
      await userEvent.click(button('Ja, speichern'));
      expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk', 'box'], retention: { daily: 7, weekly: 8, monthly: 24 } });
    });

    it('asks before going back to the numbers of the target when they are smaller', async () => {
      await loaded(docs({ retention: { daily: 14, weekly: 8, monthly: 24 } }));
      await userEvent.click(within(dialog()).getByRole('radio', { name: /^Wie das Ziel/ }));
      await save();
      expect(within(dialog()).getByRole('alert')).toHaveTextContent('entfernt die App ältere Stände von Dokumente');
      await userEvent.click(button('Ja, speichern'));
      expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk', 'box'], retention: null });
    });

    it('asks nothing when the numbers get larger, or the target has none of its states yet', async () => {
      await loaded(docs({ retention: { daily: 3, weekly: 2, monthly: 1 } }));
      await userEvent.click(within(dialog()).getByRole('radio', { name: /^Wie das Ziel/ }));
      await save();
      expect(saveItemSettings).toHaveBeenCalledTimes(1);
    });

    it('asks the questions one after the other, in the order of the words, and takes them back when a field changes', async () => {
      await loaded(docs({ retention: { daily: 14, weekly: 8, monthly: 24 } }));
      await userEvent.click(tick('Storage Box'));
      await userEvent.click(tick('Google Drive'));
      await userEvent.clear(number('daily'));
      await userEvent.type(number('daily'), '7');
      await save();
      expect(within(dialog()).getByRole('alert')).toHaveTextContent('Dokumente hat Stände in Storage Box.');
      await userEvent.click(button('Ja, speichern'));
      expect(within(dialog()).getByRole('alert')).toHaveTextContent('Das erste Backup lädt bis zu 312 GB zu Google Drive hoch.');
      expect(saveItemSettings).not.toHaveBeenCalled();
      // A change of a field takes the questions back: the button says „Speichern" again.
      await userEvent.click(tick('Google Drive'));
      expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
      expect(button('Speichern')).toBeInTheDocument();
      await save();
      await userEvent.click(button('Ja, speichern'));
      // Only the smaller number is left to ask about, in the target that stays.
      expect(within(dialog()).getByRole('alert')).toHaveTextContent('Beim nächsten Backup in Lokale Platte entfernt die App');
      await userEvent.click(button('Ja, speichern'));
      expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk'], retention: { daily: 7, weekly: 8, monthly: 24 } });
    });
  });

  describe('per kind (Etappe 9)', () => {
    const KIND_RETENTION = { daily: 4, weekly: 4, monthly: 6 };
    /** The disk keeps 4/4/6 of Docker and has Sundays 04:00 for the VMs; folders follow the target. */
    const withKinds = target(
      { id: 'disk', name: 'Lokale Platte' },
      {
        docker: { retention: KIND_RETENTION, effectiveRetention: KIND_RETENTION },
        vms: { schedule: SUNDAYS, effectiveSchedule: SUNDAYS },
      },
    );

    it('Wie das Ziel of a container shows the numbers docker has in that target', async () => {
      const other = target({ id: 'box2', name: 'Zweite Box', retention: { daily: 3, weekly: 2, monthly: 1 } });
      await loaded(containerItem('Dokumente', { targetIds: ['disk', 'box2'] }), [withKinds, other]);
      expect(within(dialog()).getByText('Lokale Platte 4/4/6, Zweite Box 3/2/1')).toBeInTheDocument();
      await userEvent.click(within(dialog()).getByRole('radio', { name: 'Eigene' }));
      // The fields begin with the first ticked target's numbers of this kind, not the target's.
      expect(number('daily')).toHaveValue(4);
      expect(number('monthly')).toHaveValue(6);
    });

    it('a folder still reads the numbers of the target when only docker has its own', async () => {
      await loaded(docs({ targetIds: ['disk'] }), [withKinds]);
      await userEvent.click(within(dialog()).getByRole('radio', { name: 'Eigene' }));
      expect(number('daily')).toHaveValue(7);
    });

    it('smaller numbers of the item are measured against the numbers of its kind', async () => {
      // 4 daily of docker in the disk: own numbers 5 are bigger than 4, so no question, though the target keeps 7.
      await loaded(containerItem('Dokumente', { id: 'i1', targetIds: ['disk'], pairs: [pairIn(withKinds)] }), [withKinds]);
      await userEvent.click(within(dialog()).getByRole('radio', { name: 'Eigene' }));
      await userEvent.clear(number('daily'));
      await userEvent.type(number('daily'), '5');
      await save();
      expect(within(dialog()).queryByRole('alert')).not.toBeInTheDocument();
      expect(saveItemSettings).toHaveBeenCalledExactlyOnceWith('i1', { targetIds: ['disk'], retention: { daily: 5, weekly: 4, monthly: 6 } });
    });

    it('the Sunday hint of a VM reads target.kinds.vms.effectiveSchedule', async () => {
      await loaded(vmItem({ name: 'Dokumente', targetIds: ['disk'] }), [withKinds]);
      await userEvent.click(within(dialog()).getByRole('radio', { name: 'Eigene' }));
      expect(
        within(dialog()).getByText('Im Ziel \u201eLokale Platte\u201c, das nur sonntags sichert, heißt \u201e7 tägliche\u201c: die letzten 7 Sonntage.'),
      ).toBeInTheDocument();
    });

    it('a container in the same target gets no Sunday hint, its kind has no own schedule', async () => {
      await loaded(containerItem('Dokumente', { targetIds: ['disk'] }), [withKinds]);
      await userEvent.click(within(dialog()).getByRole('radio', { name: 'Eigene' }));
      expect(within(dialog()).queryByText(/nur sonntags sichert/)).not.toBeInTheDocument();
    });
  });

  describe('the sentence about the rhythm', () => {
    it('explains the Sunday target only when one is ticked', async () => {
      await loaded(docs({ retention: { daily: 14, weekly: 8, monthly: 24 } }));
      const sundays = 'Im Ziel \u201eStorage Box\u201c, das nur sonntags sichert, heißt \u201e14 tägliche\u201c: die letzten 14 Sonntage.';
      expect(within(dialog()).getByText('Gilt in allen Zielen von Dokumente.')).toBeInTheDocument();
      expect(within(dialog()).getByText(sundays)).toBeInTheDocument();
      await userEvent.click(tick('Storage Box'));
      expect(within(dialog()).queryByText(/das nur sonntags sichert/)).not.toBeInTheDocument();
    });

    it('explains a target that backs up every few days, with its days', async () => {
      await loaded(docs({ retention: { daily: 14, weekly: 8, monthly: 24 } }));
      await userEvent.click(tick('Google Drive'));
      expect(
        within(dialog()).getByText('Im Ziel \u201eGoogle Drive\u201c, das alle 2 Tage sichert, heißt \u201e14 tägliche\u201c: die letzten 14 Backups, also etwa 28 Tage.'),
      ).toBeInTheDocument();
    });

    it('says nothing about the rhythm while the numbers are the target\u2019s', async () => {
      await loaded();
      expect(within(dialog()).queryByText(/Gilt in allen Zielen/)).not.toBeInTheDocument();
      expect(within(dialog()).queryByText(/das nur sonntags sichert/)).not.toBeInTheDocument();
    });
  });

  describe('failures', () => {
    it('shows the failure and stays open', async () => {
      vi.mocked(saveItemSettings).mockRejectedValue(new ApiFailure(0, 'network'));
      await loaded();
      await save();
      expect(await within(dialog()).findByRole('alert')).toHaveTextContent('Der Server antwortet nicht.');
      expect(onClose).not.toHaveBeenCalled();
      expect(onSaved).not.toHaveBeenCalled();
      expect(button('Speichern')).not.toHaveAttribute('aria-disabled');
    });

    it('loads the list again when a target was removed meanwhile', async () => {
      const refused = new ApiFailure(400, 'invalid_input');
      refused.field = 'targetIds';
      vi.mocked(saveItemSettings).mockRejectedValue(refused);
      await loaded();
      await save();
      expect(await within(dialog()).findByText(/Ein gewähltes Ziel gibt es nicht mehr/)).toBeInTheDocument();
      await waitFor(() => expect(getTargets).toHaveBeenCalledTimes(2));
    });

    it('asks for the login again when the session has ended', async () => {
      vi.mocked(saveItemSettings).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
      await loaded();
      await save();
      await waitFor(() => expect(refresh).toHaveBeenCalled());
    });

    it('says when the targets cannot be loaded, and loads them again on request', async () => {
      vi.mocked(getTargets).mockRejectedValueOnce(new ApiFailure(0, 'network'));
      vi.mocked(getTargets).mockResolvedValue([disk, box]);
      client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <main>
            <FolderTargetsDialog item={docs()} onSaved={onSaved} onClose={onClose} />
          </main>
        </QueryClientProvider>,
      );
      expect(await within(dialog()).findByRole('alert')).toHaveTextContent('Der Server antwortet nicht.');
      await userEvent.click(button('Erneut versuchen'));
      expect(await within(dialog()).findByRole('heading', { name: 'Ziele' })).toBeInTheDocument();
    });
  });

  describe('with the keyboard', () => {
    it('takes focus into the dialog and closes with Escape', async () => {
      await loaded();
      expect(dialog().contains(document.activeElement)).toBe(true);
      await userEvent.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('is operated by Space on the ticks and the buttons', async () => {
      await loaded();
      tick('Google Drive').focus();
      await userEvent.keyboard(' ');
      expect(tick('Google Drive')).toBeChecked();
      button('Speichern').focus();
      await userEvent.keyboard('{Enter}');
      // The question about the first upload comes up.
      expect(within(dialog()).getByRole('alert')).toHaveTextContent('Das erste Backup lädt bis zu');
    });
  });
});

describe('FolderTargetsDialog for a container', () => {
  const second = target({ id: 'second', name: 'Zweite Platte', createdAt: '2026-11-02T00:00:00.000Z' });
  const pairOf = (id: string, name: string, partial: Partial<OverviewPair> = {}): OverviewPair => ({ ...pairIn(target({ id, name })), ...partial });
  const noState = (id: string, name: string): OverviewPair =>
    pairOf(id, name, { state: 'waiting', lastSuccessAt: null, kind: 'storagebox' });
  const copyView = (partial: Partial<ItemCopyView> = {}): ItemCopyView => ({
    sourceTargetId: 'disk', firstCopies: [], mismatched: [], rarerSource: [], ...partial,
  });
  const container = (partial: Partial<OverviewItem> = {}): OverviewItem =>
    containerItem('Dokumente', { targetIds: ['disk'], pairs: [pairIn(disk)], sizeBytes: 12 * GB, copy: copyView(), ...partial });

  function openFor(props: { save?: () => Promise<void>; item?: OverviewItem }, targets: TargetView[]) {
    vi.mocked(getTargets).mockResolvedValue(targets);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <main>
          <FolderTargetsDialog
            item={props.item ?? container()}
            onSaved={onSaved}
            onClose={onClose}
            {...(props.save === undefined ? {} : { save: props.save })}
          />
        </main>
      </QueryClientProvider>,
    );
  }
  const heading = () => within(dialog()).findByRole('heading', { name: 'Ziele' });

  it('a container with two ticked targets shows the plan with kurz angehalten', async () => {
    openFor({}, [disk, second, box]);
    await heading();
    expect(within(dialog()).queryByText(/Kopie dieses Stands/)).not.toBeInTheDocument();
    await userEvent.click(tick('Zweite Platte'));
    expect(within(dialog()).getByText(t.copy.plan('Dokumente', 'Lokale Platte', ['Zweite Platte'], false))).toBeInTheDocument();
    expect(within(dialog()).getByText(/kurz angehalten/)).toBeInTheDocument();
    await userEvent.click(tick('Storage Box'));
    expect(within(dialog()).getByText(t.copy.plan('Dokumente', 'Lokale Platte', ['Zweite Platte', 'Storage Box'], false))).toBeInTheDocument();
  });

  it('a VM shows heruntergefahren', async () => {
    const vm = vmItem({ name: 'Windows 11', targetIds: ['disk'], pairs: [pairIn(disk)], copy: copyView() });
    openFor({ item: vm }, [disk, second]);
    await screen.findByRole('heading', { name: 'Ziele' });
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('checkbox', { name: /^Zweite Platte/ }));
    const plan = t.copy.plan('Windows 11', 'Lokale Platte', ['Zweite Platte'], true);
    expect(within(screen.getByRole('dialog')).getByText(plan)).toBeInTheDocument();
    expect(plan).toContain('heruntergefahren');
  });

  it('one target only: no plan', async () => {
    openFor({}, [disk, second]);
    await heading();
    expect(within(dialog()).queryByText(/Kopie dieses Stands/)).not.toBeInTheDocument();
    openFor({}, [disk]);
    expect(document.body.textContent).not.toContain('Kopie dieses Stands');
  });

  it('a ticked target without a complete state shows the first copy with size and duration; without a limit gerechnet mit 10 Mbit/s; without a size the sentence of the first backup', async () => {
    // The server lists a first copy only for a stored tick (CL12).
    const view = copyView({ firstCopies: [{ targetId: 'box', sizeBytes: 12 * GB, seconds: 4800 }, { targetId: 'drive', sizeBytes: 12 * GB, seconds: 9600 }] });
    const noLimit = target({ ...drive, id: 'drive', uploadLimitMbit: null });
    const pairs = [pairIn(disk), noState('box', 'Storage Box'), noState('drive', 'Google Drive')];
    openFor({ item: container({ targetIds: ['disk', 'box', 'drive'], copy: view, pairs }) }, [disk, box, noLimit]);
    await heading();
    // 12 GB at 20 Mbit/s.
    expect(within(dialog()).getByText(t.copy.firstEstimate('Storage Box', '12 GB', '20 Mbit/s', 'etwa 1 Stunde', 'Dokumente'))).toBeInTheDocument();
    expect(within(dialog()).getByText(/^Die erste Kopie nach Google Drive lädt etwa 12 GB hoch, gerechnet mit 10 Mbit\/s etwa /)).toBeInTheDocument();
    cleanup();
    const unknown = copyView({ firstCopies: [{ targetId: 'box', sizeBytes: null, seconds: null }] });
    // Saved, a state in the source, the size not read yet: the app says it reads it, not „after the first backup“.
    openFor({ item: container({ targetIds: ['disk', 'box'], copy: unknown, pairs: [pairIn(disk), noState('box', 'Storage Box')] }) }, [disk, box]);
    await heading();
    expect(within(dialog()).getByText(t.copy.firstEstimatePending('Storage Box', 'Lokale Platte', 'Dokumente'))).toBeInTheDocument();
    expect(within(dialog()).queryByText(t.copy.firstEstimateNoSize('Storage Box', 'Lokale Platte', 'Dokumente'))).not.toBeInTheDocument();
    cleanup();
    // Saved, but no state in the source yet: the size comes with the first backup there.
    openFor({ item: container({ targetIds: ['disk', 'box'], copy: unknown, pairs: [noState('disk', 'Lokale Platte'), noState('box', 'Storage Box')] }) }, [disk, box]);
    await heading();
    expect(within(dialog()).getByText(t.copy.firstEstimateNoSize('Storage Box', 'Lokale Platte', 'Dokumente'))).toBeInTheDocument();
  });

  it('a target over the internet ticked here for the first time: the size comes after saving; without a state in the source, after the first backup', async () => {
    openFor({ item: container({ copy: copyView() }) }, [disk, box]);
    await heading();
    expect(within(dialog()).queryByText(/erste Kopie nach/i)).not.toBeInTheDocument();
    await userEvent.click(tick('Storage Box'));
    expect(within(dialog()).getByText(t.copy.firstEstimateAfterSave('Storage Box', 'Dokumente'))).toBeInTheDocument();
    expect(within(dialog()).queryByText(/lädt etwa/)).not.toBeInTheDocument();
    cleanup();
    openFor({ item: container({ copy: copyView(), pairs: [noState('disk', 'Lokale Platte')] }) }, [disk, box]);
    await heading();
    await userEvent.click(tick('Storage Box'));
    expect(within(dialog()).getByText(t.copy.firstEstimateNoSize('Storage Box', 'Lokale Platte', 'Dokumente'))).toBeInTheDocument();
  });

  it('a source over the internet: a saved and an unsaved second target over the internet say firstEstimateNever (M1)', async () => {
    const never = t.copy.firstEstimateNever('Google Drive', 'Storage Box', 'Dokumente');
    // Saved: the server lists the drive with no size, and it will never read one.
    const saved = copyView({ sourceTargetId: 'box', firstCopies: [{ targetId: 'drive', sizeBytes: null, seconds: null }] });
    openFor({ item: container({ targetIds: ['box', 'drive'], copy: saved, pairs: [pairIn(box), noState('drive', 'Google Drive')] }) }, [box, drive]);
    await heading();
    expect(within(dialog()).getByText(never)).toBeInTheDocument();
    expect(within(dialog()).queryByText(/weiß die App|steht nach dem Speichern|liest es aus/)).not.toBeInTheDocument();
    cleanup();
    // Not saved: ticked here.
    openFor({ item: container({ targetIds: ['box'], copy: copyView({ sourceTargetId: 'box' }), pairs: [pairIn(box)] }) }, [box, drive]);
    await heading();
    await userEvent.click(tick('Google Drive'));
    expect(within(dialog()).getByText(never)).toBeInTheDocument();
    expect(within(dialog()).queryByText(/weiß die App|steht nach dem Speichern|liest es aus/)).not.toBeInTheDocument();
  });

  it('a former target that still holds states, ticked again: no line that it uploads everything once (M2)', async () => {
    const former = { formerTargets: [{ targetId: 'box', name: 'Storage Box' }] };
    openFor({ item: container({ ...former, copy: copyView() }) }, [disk, box]);
    await heading();
    await userEvent.click(tick('Storage Box'));
    expect(within(dialog()).getByText(t.copy.plan('Dokumente', 'Lokale Platte', ['Storage Box'], false))).toBeInTheDocument();
    expect(within(dialog()).queryByText(/lädt alles einmal hoch/)).not.toBeInTheDocument();
    expect(within(dialog()).queryByText(/erste Kopie nach/i)).not.toBeInTheDocument();
    cleanup();
    // A source ticked again that is a former target has a state: the size is one save away, not one backup away.
    const stored = container({ targetIds: ['drive'], copy: copyView({ sourceTargetId: 'drive' }), pairs: [noState('drive', 'Google Drive')], ...{ formerTargets: [{ targetId: 'disk', name: 'Lokale Platte' }] } });
    openFor({ item: stored }, [disk, drive]);
    await heading();
    await userEvent.click(tick('Lokale Platte'));
    expect(within(dialog()).getByText(t.copy.firstEstimateAfterSave('Google Drive', 'Dokumente'))).toBeInTheDocument();
    expect(within(dialog()).queryByText(t.copy.firstEstimateNoSize('Google Drive', 'Lokale Platte', 'Dokumente'))).not.toBeInTheDocument();
  });

  it('a target in the house gets no line about a first copy', async () => {
    openFor({ item: container({ copy: copyView() }) }, [disk, second]);
    await heading();
    await userEvent.click(tick('Zweite Platte'));
    expect(within(dialog()).queryByText(/Die erste Kopie nach/)).not.toBeInTheDocument();
    expect(within(dialog()).queryByText(/erste Kopie nach/)).not.toBeInTheDocument();
  });

  it('ticking a target that changes the source: no size, no mismatch lines', async () => {
    const view = copyView({ firstCopies: [{ targetId: 'box', sizeBytes: 12 * GB, seconds: 4800 }], mismatched: ['box'], rarerSource: ['box'] });
    // The container is stored on the second disk (younger) and the box; ticking the older disk makes that the source.
    const stored = container({
      targetIds: ['second', 'box'],
      pairs: [pairOf('second', 'Zweite Platte'), noState('box', 'Storage Box')],
      copy: { ...view, sourceTargetId: 'second' },
    });
    openFor({ item: stored }, [disk, second, box]);
    await heading();
    expect(within(dialog()).getByText(t.copy.firstEstimate('Storage Box', '12 GB', '20 Mbit/s', 'etwa 1 Stunde', 'Dokumente'))).toBeInTheDocument();
    expect(within(dialog()).getByText(/zerlegt Dateien anders/)).toBeInTheDocument();
    await userEvent.click(tick('Lokale Platte'));
    expect(within(dialog()).getByText(t.copy.firstEstimateNoSize('Storage Box', 'Lokale Platte', 'Dokumente'))).toBeInTheDocument();
    expect(within(dialog()).queryByText(/zerlegt Dateien anders/)).not.toBeInTheDocument();
    expect(within(dialog()).queryByText(/sichert seltener/)).not.toBeInTheDocument();
    expect(within(dialog()).queryByText(/lädt etwa/)).not.toBeInTheDocument();
  });

  it('a mismatched target and a target with a shorter rhythm get their lines', async () => {
    const view = copyView({ mismatched: ['second'], rarerSource: ['box'] });
    openFor({ item: container({ copy: view }) }, [disk, second, box]);
    await heading();
    await userEvent.click(tick('Zweite Platte'));
    await userEvent.click(tick('Storage Box'));
    expect(within(dialog()).getByText(t.copy.mismatch('Zweite Platte', 'Lokale Platte', '12 GB'))).toBeInTheDocument();
    expect(within(dialog()).getByText(t.copy.rarerSource('Lokale Platte', 'Storage Box', 'Dokumente', false))).toBeInTheDocument();
    cleanup();
    openFor({ item: container({ copy: view, sizeBytes: null }) }, [disk, second, box]);
    await heading();
    await userEvent.click(tick('Zweite Platte'));
    expect(within(dialog()).getByText(t.copy.mismatchNoSize('Zweite Platte', 'Lokale Platte'))).toBeInTheDocument();
  });

  it('a folder shows none of these lines', async () => {
    const view = copyView({ mismatched: ['second'], rarerSource: ['second'], firstCopies: [{ targetId: 'box', sizeBytes: GB, seconds: 1 }] });
    openFor({ item: docs({ targetIds: ['disk'], pairs: [pairIn(disk)], copy: view }) }, [disk, second, box]);
    await heading();
    await userEvent.click(tick('Zweite Platte'));
    await userEvent.click(tick('Storage Box'));
    expect(within(dialog()).queryByText(/Kopie/)).not.toBeInTheDocument();
    expect(within(dialog()).queryByText(/zerlegt/)).not.toBeInTheDocument();
    expect(within(dialog()).queryByText(/seltener/)).not.toBeInTheDocument();
  });

  it('no sentence about two targets at the same time', async () => {
    openFor({}, [disk, second]);
    await heading();
    await userEvent.click(tick('Zweite Platte'));
    expect(within(dialog()).queryByText(/selben Zeit/)).not.toBeInTheDocument();
    expect(within(dialog()).queryByText(/zweimal/)).not.toBeInTheDocument();
  });

  it('sends by the given function, and asks no question about the first upload itself', async () => {
    const sendOwn = vi.fn().mockResolvedValue(undefined);
    openFor({ save: sendOwn }, [disk, box]);
    await heading();
    await userEvent.click(tick('Storage Box'));
    await save();
    expect(sendOwn).toHaveBeenCalledWith({ targetIds: ['disk', 'box'], retention: null });
    expect(saveItemSettings).not.toHaveBeenCalled();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
