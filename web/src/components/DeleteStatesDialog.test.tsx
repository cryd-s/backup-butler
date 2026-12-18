import type { CheckDeleteResponse, DeleteStatesResponse, StateView } from '@api';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../api.ts';
import { checkDelete, deleteStates } from '../restore/api.ts';
import { errorText } from '../strings.ts';
import { DeleteStatesDialog } from './DeleteStatesDialog.tsx';

vi.mock('../restore/api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../restore/api.ts')>()),
  checkDelete: vi.fn(),
  deleteStates: vi.fn(),
}));
const refresh = vi.fn();
vi.mock('../session.tsx', () => ({ useSession: () => ({ state: { username: 'besitzer' }, refresh }) }));

const TARGET = 'Storage Box';
const ITEM = 'Dokumente';
const TITLE = 'Stände löschen: \u201eDokumente\u201c in Storage Box';
const PASSWORD = 'Pw-geheim-4711';

/** A state's id as the server sends it: 64 lower-case hex characters. */
const idOf = (n: number): string => n.toString(16).padStart(64, '0');
/** 04:00 local time on a day of 2026, as the list shows it in full. */
const at = (month: number, day: number, hours = 4, minutes = 0): string => new Date(2026, month - 1, day, hours, minutes).toISOString();

/** Nine Sundays, the newest first, as the list of the folder in Storage Box. */
const DAYS: [number, number][] = [[11, 29], [11, 22], [11, 15], [11, 8], [11, 1], [10, 25], [10, 18], [10, 11], [10, 4]];
const STATES: StateView[] = DAYS.map(([month, day], index) => ({
  id: idOf(index + 1),
  time: at(month, day),
  sizeBytes: [48_200_000_000, 47_900_000_000, 47_800_000_000][index] ?? 46_000_000_000,
  addedBytes: [120_000_000, 2_100_000_000, 15_000_000][index] ?? 900_000_000,
  files: 1000,
  newest: index === 0,
  leavesSoon: index === 2,
}));

const check = (overrides: Partial<CheckDeleteResponse> = {}): CheckDeleteResponse => ({
  remaining: 8, emptiesTarget: false, uploadWillYield: false, others: [], noneLeftAnywhere: false, times: [at(11, 22)], ...overrides,
});

const onClose = vi.fn();
const onDeleted = vi.fn();
const onStatesChanged = vi.fn();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function failure(status: number, code: ApiFailure['code'], extra: { field?: string; retryAfterSeconds?: number } = {}): ApiFailure {
  const result = new ApiFailure(status, code);
  if (extra.field !== undefined) result.field = extra.field;
  if (extra.retryAfterSeconds !== undefined) result.retryAfterSeconds = extra.retryAfterSeconds;
  return result;
}

function element(states: StateView[] = STATES, names: { item?: string; target?: string } = {}) {
  return (
    <DeleteStatesDialog
      targetId="t1"
      targetName={names.target ?? TARGET}
      itemId="i1"
      itemName={names.item ?? ITEM}
      states={states}
      onClose={onClose}
      onDeleted={onDeleted}
      onStatesChanged={onStatesChanged}
    />
  );
}

const dialog = (title = TITLE) => within(screen.getByRole('dialog', { name: title }));
const boxes = () => dialog().getAllByRole('checkbox');
/** The whole row of a state: its time, size and marks. */
const rowText = (index: number): string => boxes()[index]?.closest('label')?.textContent ?? '';
const nameField = () => dialog().getByRole('textbox', { name: 'Tippe zur Bestätigung den Namen ein:' });
const passwordField = () => dialog().getByLabelText('Dein Passwort für die App:');
const submit = () => dialog().getByRole('button', { name: 'Endgültig löschen' });

/** Ticks the rows `indexes` and goes on to step 2 with `answer` as the server's check. */
async function toStep2(answer: CheckDeleteResponse = check(), indexes: number[] = [1]): Promise<void> {
  vi.mocked(checkDelete).mockResolvedValueOnce(answer);
  for (const index of indexes) await userEvent.click(boxes()[index] as HTMLElement);
  await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
  await screen.findByText('Wirklich löschen?');
}

async function fillIn(name = ITEM, password = PASSWORD): Promise<void> {
  await userEvent.type(nameField(), name);
  await userEvent.type(passwordField(), password);
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('DeleteStatesDialog', () => {
  it('lists the states with their marks and counts what stays', async () => {
    render(element());
    expect(dialog().getByText('Hak an, welche Stände weg sollen.')).toBeInTheDocument();
    expect(boxes()).toHaveLength(9);
    expect(rowText(0)).toContain('So 29.11.2026 04:00');
    // formatBytes shows one decimal only below 10 (the spec's drawing says 48,2 GB).
    expect(rowText(0)).toContain('48\u00a0GB');
    expect(rowText(0)).toContain('120\u00a0MB neu dazu');
    expect(rowText(0)).toContain('der neueste');
    expect(rowText(1)).toContain('So 22.11.2026 04:00');
    expect(rowText(1)).toContain('2,1\u00a0GB neu dazu');
    expect(rowText(1)).not.toContain('der neueste');
    expect(rowText(2)).toContain('fällt ohnehin bald weg');
    expect(STATES.map((_, index) => rowText(index).includes('fällt ohnehin bald weg'))).toEqual([
      false, false, true, false, false, false, false, false, false,
    ]);
    expect(dialog().getByText('0 von 9 ausgewählt. Danach bleiben 9 Stände in Storage Box.')).toBeInTheDocument();

    const next = dialog().getByRole('button', { name: 'Weiter' });
    expect(next).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(next);
    expect(checkDelete).not.toHaveBeenCalled();

    await userEvent.click(boxes()[1] as HTMLElement);
    await userEvent.click(boxes()[2] as HTMLElement);
    expect(dialog().getByText('2 von 9 ausgewählt. Danach bleiben 7 Stände in Storage Box.')).toBeInTheDocument();
    expect(next).not.toHaveAttribute('aria-disabled');
  });

  it('checks first and stays open with the reason', async () => {
    vi.mocked(checkDelete).mockRejectedValueOnce(failure(409, 'busy'));
    render(element());
    await userEvent.click(boxes()[1] as HTMLElement);
    await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
    expect(checkDelete).toHaveBeenCalledWith('t1', 'i1', [idOf(2)]);
    expect(await dialog().findByText(errorText('busy'))).toBeInTheDocument();
    expect(boxes()).toHaveLength(9);
    expect(boxes()[1]).toBeChecked();
    expect(dialog().queryByText('Wirklich löschen?')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(onStatesChanged).not.toHaveBeenCalled();
  });

  it('shows in step 2 exactly the times the server checked', async () => {
    render(element());
    // The list says 22.11. 04:00 and 15.11. 04:00; the server read other times from the target.
    await toStep2(check({ remaining: 7, times: [at(11, 21, 3, 30), at(11, 14, 2, 15)] }), [1, 2]);
    expect(dialog().getByText('Diese 2 Stände von \u201eDokumente\u201c in Storage Box sind danach endgültig weg:')).toBeInTheDocument();
    expect(dialog().getByText('Sa 21.11.2026 03:30')).toBeInTheDocument();
    expect(dialog().getByText('Sa 14.11.2026 02:15')).toBeInTheDocument();
    expect(dialog().queryByText(/22\.11\.2026/)).not.toBeInTheDocument();
    expect(dialog().queryByText(/15\.11\.2026/)).not.toBeInTheDocument();
    expect(
      dialog().getByText(
        'Andere Ziele und andere Ordner bleiben unberührt. In Storage Box bleiben 7 Stände. Den Platz gibt die App beim nächsten Aufräumen in Storage Box frei.',
      ),
    ).toBeInTheDocument();
  });

  it('locks the final button until the name matches and a password is typed', async () => {
    vi.mocked(deleteStates).mockResolvedValue({ deleted: 1, remaining: 8, spaceFreedBy: 'next_run' });
    render(element());
    await toStep2();
    expect(dialog().getByText('Dieser Stand von \u201eDokumente\u201c in Storage Box ist danach endgültig weg:')).toBeInTheDocument();
    expect(passwordField()).toHaveAttribute('type', 'password');
    expect(passwordField()).toHaveAttribute('autocomplete', 'current-password');
    expect(submit()).toHaveAttribute('aria-disabled', 'true');

    await userEvent.type(nameField(), 'dokumente');
    await userEvent.type(passwordField(), PASSWORD);
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(submit());
    expect(deleteStates).not.toHaveBeenCalled();

    await userEvent.clear(nameField());
    await userEvent.type(nameField(), 'Dokumente');
    await userEvent.clear(passwordField());
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(submit());
    expect(deleteStates).not.toHaveBeenCalled();

    await userEvent.type(passwordField(), PASSWORD);
    expect(submit()).not.toHaveAttribute('aria-disabled');
    await userEvent.click(submit());
    expect(deleteStates).toHaveBeenCalledTimes(1);
    expect(deleteStates).toHaveBeenCalledWith('t1', 'i1', { stateIds: [idOf(2)], name: 'Dokumente', password: PASSWORD, emptyConfirmed: false });
  });

  it('paints the final button red, as every final deletion (A6.5)', async () => {
    render(element());
    await toStep2();
    expect(submit()).toHaveClass('sb-btn', 'sb-btn-danger');
    expect(submit()).not.toHaveClass('sb-btn-main');
  });

  it('compares the name in NFC, as the server does', async () => {
    render(element(STATES, { item: 'M\u00fcnchen', target: TARGET }));
    vi.mocked(checkDelete).mockResolvedValueOnce(check());
    const title = 'Stände löschen: \u201eM\u00fcnchen\u201c in Storage Box';
    await userEvent.click(dialog(title).getAllByRole('checkbox')[1] as HTMLElement);
    await userEvent.click(dialog(title).getByRole('button', { name: 'Weiter' }));
    await screen.findByText('Wirklich löschen?');
    await userEvent.type(dialog(title).getByRole('textbox', { name: 'Tippe zur Bestätigung den Namen ein:' }), 'Mu\u0308nchen');
    await userEvent.type(dialog(title).getByLabelText('Dein Passwort für die App:'), PASSWORD);
    expect(dialog(title).getByRole('button', { name: 'Endgültig löschen' })).not.toHaveAttribute('aria-disabled');
  });

  it('keeps the name and clears the password after a wrong one', async () => {
    vi.mocked(deleteStates).mockRejectedValueOnce(failure(401, 'bad_credentials'));
    render(element());
    await toStep2();
    await fillIn();
    await userEvent.click(submit());
    expect(await dialog().findByText('Das Passwort stimmt nicht.')).toBeInTheDocument();
    expect(nameField()).toHaveValue('Dokumente');
    expect(passwordField()).toHaveValue('');
    expect(dialog().getByText('Wirklich löschen?')).toBeInTheDocument();
    expect(onStatesChanged).not.toHaveBeenCalled();

    // A removed folder: the server compares the name with the one derived from the states in the target.
    vi.mocked(deleteStates).mockRejectedValueOnce(failure(400, 'invalid_input', { field: 'name' }));
    await userEvent.type(passwordField(), PASSWORD);
    await userEvent.click(submit());
    expect(
      await dialog().findByText('Der Name passt nicht zu den Ständen im Ziel. Schließe das Fenster und lade die Liste neu.'),
    ).toBeInTheDocument();
    expect(dialog().queryByText('Das Passwort stimmt nicht.')).not.toBeInTheDocument();
    expect(passwordField()).toHaveValue('');
  });

  it('says that nothing is deleted when the target does not answer', async () => {
    vi.mocked(checkDelete).mockRejectedValueOnce(failure(409, 'target_unreachable'));
    render(element());
    await userEvent.click(boxes()[1] as HTMLElement);
    await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
    expect(
      await dialog().findByText('Das Ziel \u201eStorage Box\u201c ist nicht erreichbar. Es wurde nichts gelöscht.'),
    ).toBeInTheDocument();
    expect(dialog().queryByText(/Ordner wurde nicht entfernt/)).not.toBeInTheDocument();

    vi.mocked(deleteStates).mockRejectedValueOnce(failure(409, 'target_timed_out'));
    await toStep2(check(), []);
    await fillIn();
    await userEvent.click(submit());
    expect(
      await dialog().findByText(
        'Das Ziel \u201eStorage Box\u201c hat nicht rechtzeitig geantwortet. Es wurde nichts gelöscht. Versuch es noch einmal.',
      ),
    ).toBeInTheDocument();
    expect(onStatesChanged).not.toHaveBeenCalled();
  });

  it('says how long to wait after too many tries', async () => {
    vi.mocked(deleteStates).mockRejectedValueOnce(failure(429, 'too_many_attempts', { retryAfterSeconds: 30 }));
    render(element());
    await toStep2();
    await fillIn();
    await userEvent.click(submit());
    expect(await dialog().findByText('Zu viele Versuche. Warte 30 Sekunden.')).toBeInTheDocument();
    expect(nameField()).toHaveValue('Dokumente');
    expect(passwordField()).toHaveValue('');
  });

  it('says all states of the target, what stays elsewhere and when none is left', async () => {
    const ALL = 'Damit löschst du alle Stände von \u201eDokumente\u201c in Storage Box.';
    const NONE = 'Danach gibt es von \u201eDokumente\u201c kein einziges Backup mehr.';
    const allNine = STATES.map((_, index) => index);
    const times = STATES.map((state) => state.time);

    const first = render(element());
    await toStep2(
      check({ remaining: 0, emptiesTarget: true, others: [{ targetName: 'Lokale Platte', states: 14, hasStates: true }], times }),
      allNine,
    );
    expect(dialog().getByText(ALL)).toBeInTheDocument();
    expect(dialog().getByText('In Lokale Platte bleiben 14 Stände.')).toBeInTheDocument();
    expect(dialog().queryByText(NONE)).not.toBeInTheDocument();
    first.unmount();

    const second = render(element());
    await toStep2(
      check({ remaining: 0, emptiesTarget: true, others: [{ targetName: 'Lokale Platte', states: null, hasStates: true }], times }),
      allNine,
    );
    expect(dialog().getByText(ALL)).toBeInTheDocument();
    expect(dialog().getByText('In Lokale Platte bleiben Stände.')).toBeInTheDocument();
    expect(dialog().queryByText(NONE)).not.toBeInTheDocument();
    second.unmount();

    vi.mocked(deleteStates).mockResolvedValueOnce({ deleted: 9, remaining: 0, spaceFreedBy: 'next_run' });
    render(element());
    await toStep2(
      check({
        remaining: 0, emptiesTarget: true, noneLeftAnywhere: true, times,
        others: [{ targetName: 'Lokale Platte', states: 0, hasStates: false }, { targetName: 'SFTP', states: null, hasStates: false }],
      }),
      allNine,
    );
    expect(dialog().getByText(ALL)).toBeInTheDocument();
    expect(dialog().getByText(NONE)).toBeInTheDocument();
    expect(dialog().queryByText(/In Lokale Platte bleib/)).not.toBeInTheDocument();
    expect(dialog().queryByText(/In SFTP bleib/)).not.toBeInTheDocument();
    await fillIn();
    await userEvent.click(submit());
    expect(deleteStates).toHaveBeenCalledWith('t1', 'i1', {
      stateIds: STATES.map((state) => state.id), name: 'Dokumente', password: PASSWORD, emptyConfirmed: true,
    });
  });

  describe('reloads the list after states_changed and last_state_unconfirmed', () => {
    const RELOADED = STATES.filter((_, index) => index !== 3);

    it.each(['states_changed', 'last_state_unconfirmed'] as const)('from step 1 (%s)', async (code) => {
      vi.mocked(checkDelete).mockRejectedValueOnce(failure(409, code));
      const view = render(element());
      await userEvent.click(boxes()[1] as HTMLElement);
      await userEvent.click(boxes()[3] as HTMLElement);
      await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
      expect(await dialog().findByText(errorText(code))).toBeInTheDocument();
      expect(onStatesChanged).toHaveBeenCalledTimes(1);
      view.rerender(element(RELOADED));
      expect(boxes()).toHaveLength(8);
      expect(boxes()[1]).toBeChecked();
      expect(boxes().filter((box) => (box as HTMLInputElement).checked)).toHaveLength(1);
      expect(dialog().getByText('1 von 8 ausgewählt. Danach bleiben 7 Stände in Storage Box.')).toBeInTheDocument();
      expect(dialog().getByText(errorText(code))).toBeInTheDocument();
      // The next check asks only for what is still ticked.
      vi.mocked(checkDelete).mockResolvedValueOnce(check());
      await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
      expect(checkDelete).toHaveBeenLastCalledWith('t1', 'i1', [idOf(2)]);
    });

    it.each(['states_changed', 'last_state_unconfirmed'] as const)('from step 2 (%s)', async (code) => {
      vi.mocked(deleteStates).mockRejectedValueOnce(failure(409, code));
      const view = render(element());
      await toStep2(check({ remaining: 7, times: [at(11, 22), at(11, 8)] }), [1, 3]);
      await fillIn();
      await userEvent.click(submit());
      expect(await dialog().findByText(errorText(code))).toBeInTheDocument();
      expect(onStatesChanged).toHaveBeenCalledTimes(1);
      expect(dialog().queryByText('Wirklich löschen?')).not.toBeInTheDocument();
      expect(dialog().queryByLabelText('Dein Passwort für die App:')).not.toBeInTheDocument();
      view.rerender(element(RELOADED));
      expect(boxes()).toHaveLength(8);
      expect(boxes().filter((box) => (box as HTMLInputElement).checked)).toHaveLength(1);
      expect(dialog().getByText('1 von 8 ausgewählt. Danach bleiben 7 Stände in Storage Box.')).toBeInTheDocument();
      expect(dialog().getByText(errorText(code))).toBeInTheDocument();
      expect(onDeleted).not.toHaveBeenCalled();
    });
  });

  // M11 (final review): a state of another server is refused for good; reloading the list would not change it.
  describe('shows states_other_host in step 1 and does not reload the list', () => {
    it('from step 1', async () => {
      vi.mocked(checkDelete).mockRejectedValueOnce(failure(409, 'states_other_host'));
      render(element());
      await userEvent.click(boxes()[1] as HTMLElement);
      await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
      expect(await dialog().findByText('Mindestens ein angehakter Stand stammt von einem anderen Server oder von diesem unter einem früheren Namen. Solche Stände löscht die App nicht. Es wurde nichts gelöscht.')).toBeInTheDocument();
      expect(onStatesChanged).not.toHaveBeenCalled();
      expect(boxes()[1]).toBeChecked();
    });

    it('from step 2', async () => {
      vi.mocked(deleteStates).mockRejectedValueOnce(failure(409, 'states_other_host'));
      render(element());
      await toStep2(check({ remaining: 7, times: [at(11, 22), at(11, 8)] }), [1, 3]);
      await fillIn();
      await userEvent.click(submit());
      expect(await dialog().findByText('Mindestens ein angehakter Stand stammt von einem anderen Server oder von diesem unter einem früheren Namen. Solche Stände löscht die App nicht. Es wurde nichts gelöscht.')).toBeInTheDocument();
      expect(dialog().queryByText('Wirklich löschen?')).not.toBeInTheDocument();
      expect(dialog().queryByLabelText('Dein Passwort für die App:')).not.toBeInTheDocument();
      expect(onStatesChanged).not.toHaveBeenCalled();
      expect(onDeleted).not.toHaveBeenCalled();
      expect(boxes().filter((box) => (box as HTMLInputElement).checked)).toHaveLength(2);
    });
  });

  it('shows the title with the folder in quotes', () => {
    render(element(STATES, { item: 'a', target: 'Mein Server 2' }));
    expect(screen.getByRole('dialog', { name: 'Stände löschen: \u201ea\u201c in Mein Server 2' })).toBeInTheDocument();
  });

  it('says the first upload makes room', async () => {
    const YIELDS = 'Das erste Hochladen macht dafür kurz Platz.';
    const view = render(element());
    await toStep2(check({ uploadWillYield: true }));
    expect(dialog().getByText(YIELDS)).toBeInTheDocument();
    view.unmount();
    render(element());
    await toStep2(check({ uploadWillYield: false }));
    expect(dialog().queryByText(YIELDS)).not.toBeInTheDocument();
  });

  it('can always be closed and ignores a late answer', async () => {
    /** The page: the dialog lies there only while open, and opens again with the button. */
    function Page() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Öffnen
          </button>
          {open && (
            <DeleteStatesDialog
              targetId="t1"
              targetName={TARGET}
              itemId="i1"
              itemName={ITEM}
              states={STATES}
              onClose={() => {
                onClose();
                setOpen(false);
              }}
              onDeleted={onDeleted}
              onStatesChanged={onStatesChanged}
            />
          )}
        </>
      );
    }

    // While the check runs: „Abbrechen“ works, and its late answer opens no step 2.
    const checking = deferred<CheckDeleteResponse>();
    vi.mocked(checkDelete).mockReturnValueOnce(checking.promise);
    render(<Page />);
    await userEvent.click(boxes()[1] as HTMLElement);
    await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
    const cancel = dialog().getByRole('button', { name: 'Abbrechen' });
    expect(cancel).not.toBeDisabled();
    await userEvent.click(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    await act(async () => checking.resolve(check()));
    expect(dialog().queryByText('Wirklich löschen?')).not.toBeInTheDocument();
    expect(boxes().filter((box) => (box as HTMLInputElement).checked)).toHaveLength(0);

    // A check that answers states_changed after the dialog was closed does not make the page reload.
    const refused = deferred<CheckDeleteResponse>();
    vi.mocked(checkDelete).mockReturnValueOnce(refused.promise);
    await userEvent.click(boxes()[1] as HTMLElement);
    await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);
    await act(async () => refused.reject(failure(409, 'states_changed')));
    expect(onStatesChanged).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    expect(dialog().queryByText(errorText('states_changed'))).not.toBeInTheDocument();

    // While the deletion runs: Esc closes, the late 200 changes nothing, not in a dialog opened again either.
    const deleting = deferred<DeleteStatesResponse>();
    vi.mocked(deleteStates).mockReturnValueOnce(deleting.promise);
    await toStep2();
    await fillIn();
    await userEvent.click(submit());
    expect(dialog().getByText('Löscht \u2026 Schließen hält das Löschen nicht an.')).toBeInTheDocument();
    expect(dialog().getByRole('button', { name: 'Abbrechen' })).not.toBeDisabled();
    expect(dialog().getByRole('button', { name: 'Schließen' })).not.toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    await act(async () => deleting.resolve({ deleted: 1, remaining: 8, spaceFreedBy: 'next_run' }));
    expect(onDeleted).not.toHaveBeenCalled();
    expect(dialog().queryByText(/gelöscht\./)).not.toBeInTheDocument();
    expect(boxes()).toHaveLength(9);
  });

  it('keeps \u201eZurück\u201c locked while a deletion runs and shows its answer', async () => {
    const deleting = deferred<DeleteStatesResponse>();
    vi.mocked(deleteStates).mockReturnValueOnce(deleting.promise);
    render(element());
    await toStep2();
    await fillIn();
    await userEvent.click(submit());
    const back = dialog().getByRole('button', { name: 'Zurück' });
    expect(back).toBeDisabled();
    await userEvent.click(back);
    expect(dialog().getByText('Wirklich löschen?')).toBeInTheDocument();
    await act(async () => deleting.resolve({ deleted: 1, remaining: 8, spaceFreedBy: 'next_run' }));
    expect(onDeleted).toHaveBeenCalledTimes(1);
    expect(dialog().getByText(/^1 Stand gelöscht\./)).toBeInTheDocument();
    expect(dialog().queryByRole('button', { name: 'Zurück' })).not.toBeInTheDocument();
  });

  it('reloads the list when a part of the states can be gone', async () => {
    for (const code of ['states_partly_deleted', 'timed_out'] as const) {
      vi.mocked(deleteStates).mockRejectedValueOnce(failure(500, code));
      const view = render(element());
      await toStep2(check({ remaining: 7, times: [at(11, 22), at(11, 8)] }), [1, 3]);
      await fillIn();
      await userEvent.click(submit());
      expect(await dialog().findByText(errorText('states_partly_deleted'))).toBeInTheDocument();
      expect(onStatesChanged).toHaveBeenCalledTimes(1);
      expect(dialog().queryByText('Wirklich löschen?')).not.toBeInTheDocument();
      view.rerender(element(STATES.filter((_, index) => index !== 3)));
      expect(boxes()).toHaveLength(8);
      expect(dialog().getByText('1 von 8 ausgewählt. Danach bleiben 7 Stände in Storage Box.')).toBeInTheDocument();
      expect(onDeleted).not.toHaveBeenCalled();
      view.unmount();
      onStatesChanged.mockClear();
    }
  });

  it('reloads the list when the answer to a deletion is lost', async () => {
    const LOST = 'Die Antwort auf das Löschen ist nicht angekommen. Ob Stände gelöscht wurden, zeigt die Liste; sie wird neu geladen.';
    const lost: ApiFailure[] = [failure(0, 'network'), failure(0, 'unknown'), failure(500, 'internal_error'), failure(500, 'a_code_from_later' as ApiFailure['code'])];
    for (const answer of [...lost, new TypeError('kaputt')]) {
      vi.mocked(deleteStates).mockRejectedValueOnce(answer);
      const view = render(element());
      await toStep2();
      await fillIn();
      await userEvent.click(submit());
      expect(await dialog().findByText(LOST)).toBeInTheDocument();
      expect(onStatesChanged).toHaveBeenCalledTimes(1);
      expect(dialog().queryByText('Wirklich löschen?')).not.toBeInTheDocument();
      expect(boxes()).toHaveLength(9);
      view.unmount();
      onStatesChanged.mockClear();
    }

    // The check lost: nothing was sent to delete, step 1 stays and the page loads nothing.
    vi.mocked(checkDelete).mockRejectedValueOnce(failure(0, 'network'));
    render(element());
    await userEvent.click(boxes()[1] as HTMLElement);
    await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
    expect(await dialog().findByText(errorText('network'))).toBeInTheDocument();
    expect(dialog().queryByText(LOST)).not.toBeInTheDocument();
    expect(onStatesChanged).not.toHaveBeenCalled();
  });

  it('deletes nothing with Enter', async () => {
    render(element());
    await toStep2();
    await userEvent.type(nameField(), 'Dokumente{Enter}');
    await userEvent.type(passwordField(), `${PASSWORD}{Enter}`);
    expect(submit()).not.toHaveAttribute('aria-disabled');
    expect(deleteStates).not.toHaveBeenCalled();
    expect(dialog().getByText('Wirklich löschen?')).toBeInTheDocument();
  });

  it('gives the password manager the user name, not the folder name', async () => {
    render(element());
    await toStep2();
    const hidden = document.querySelector<HTMLInputElement>('input[autocomplete="username"]');
    expect(hidden).not.toBeNull();
    expect(hidden?.value).toBe('besitzer');
    expect(hidden).toHaveAttribute('readonly');
    expect(hidden).toHaveAttribute('tabindex', '-1');
    expect(hidden).toHaveAttribute('aria-hidden', 'true');
    // Right before the password field, after the folder's name.
    const inputs = [...document.querySelectorAll('input')];
    expect(inputs.indexOf(hidden as HTMLInputElement)).toBe(inputs.indexOf(passwordField() as HTMLInputElement) - 1);
    expect(inputs.indexOf(nameField() as HTMLInputElement)).toBeLessThan(inputs.indexOf(hidden as HTMLInputElement));
    expect(nameField()).toHaveAttribute('autocomplete', 'off');
  });

  it('says that it checks while the check runs', async () => {
    const CHECKING = 'Die App prüft die Stände im Ziel \u2026';
    const checking = deferred<CheckDeleteResponse>();
    vi.mocked(checkDelete).mockReturnValueOnce(checking.promise);
    render(element());
    expect(dialog().queryByText(CHECKING)).not.toBeInTheDocument();
    await userEvent.click(boxes()[1] as HTMLElement);
    await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
    expect(dialog().getByText(CHECKING)).toHaveAttribute('role', 'status');
    await act(async () => checking.resolve(check()));
    expect(dialog().queryByText(CHECKING)).not.toBeInTheDocument();
    expect(dialog().getByText('Wirklich löschen?')).toBeInTheDocument();
  });

  it('takes at most 100 states at once', async () => {
    const many: StateView[] = Array.from({ length: 101 }, (_, index) => ({
      id: idOf(index + 1), time: new Date(2026, 0, 1 + index, 4, 0).toISOString(), sizeBytes: null, addedBytes: null,
      files: null, newest: index === 0, leavesSoon: false,
    }));
    const LIMIT = 'Du kannst höchstens 100 Stände auf einmal löschen.';
    render(element(many));
    for (const box of boxes().slice(0, 100)) fireEvent.click(box);
    expect(dialog().getByText('100 von 101 ausgewählt. Danach bleibt 1 Stand in Storage Box.')).toBeInTheDocument();
    expect(dialog().queryByText(LIMIT)).not.toBeInTheDocument();
    expect(dialog().getByRole('button', { name: 'Weiter' })).not.toHaveAttribute('aria-disabled');

    fireEvent.click(boxes()[100] as HTMLElement);
    expect(dialog().getByText('101 von 101 ausgewählt. Danach bleiben 0 Stände in Storage Box.')).toBeInTheDocument();
    expect(dialog().getByText(LIMIT)).toBeInTheDocument();
    const next = dialog().getByRole('button', { name: 'Weiter' });
    expect(next).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(next);
    expect(checkDelete).not.toHaveBeenCalled();
  });

  it('never takes a name when the expected one is empty', async () => {
    render(element(STATES, { item: '', target: TARGET }));
    vi.mocked(checkDelete).mockResolvedValueOnce(check());
    const title = 'Stände löschen: \u201e\u201c in Storage Box';
    await userEvent.click(dialog(title).getAllByRole('checkbox')[1] as HTMLElement);
    await userEvent.click(dialog(title).getByRole('button', { name: 'Weiter' }));
    await screen.findByText('Wirklich löschen?');
    await userEvent.type(dialog(title).getByLabelText('Dein Passwort für die App:'), PASSWORD);
    const final = dialog(title).getByRole('button', { name: 'Endgültig löschen' });
    expect(final).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(final);
    expect(deleteStates).not.toHaveBeenCalled();
  });

  it('never shows the password anywhere', async () => {
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    const warn = vi.spyOn(console, 'warn');
    const nowhere = () => {
      expect(document.body.textContent).not.toContain(PASSWORD);
      expect(document.body.innerHTML).not.toContain(PASSWORD);
      for (const input of document.querySelectorAll('input')) expect(input.value).not.toContain(PASSWORD);
      expect(JSON.stringify([log.mock.calls, error.mock.calls, warn.mock.calls])).not.toContain(PASSWORD);
      expect(JSON.stringify({ ...localStorage })).not.toContain(PASSWORD);
      expect(JSON.stringify({ ...sessionStorage })).not.toContain(PASSWORD);
    };
    vi.mocked(deleteStates).mockRejectedValueOnce(failure(401, 'bad_credentials'));
    const view = render(element());
    await toStep2();
    await fillIn();
    await userEvent.click(submit());
    await dialog().findByText('Das Passwort stimmt nicht.');
    nowhere();

    // „Zurück“ forgets a typed password too.
    await userEvent.type(passwordField(), PASSWORD);
    await userEvent.click(dialog().getByRole('button', { name: 'Zurück' }));
    nowhere();
    vi.mocked(checkDelete).mockResolvedValueOnce(check());
    await userEvent.click(dialog().getByRole('button', { name: 'Weiter' }));
    await screen.findByText('Wirklich löschen?');
    expect(passwordField()).toHaveValue('');

    await userEvent.type(passwordField(), PASSWORD);
    await userEvent.click(dialog().getByRole('button', { name: 'Schließen' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();
    nowhere();
  });

  it('tells after deleting when the space comes free', async () => {
    vi.mocked(deleteStates).mockResolvedValueOnce({ deleted: 2, remaining: 7, spaceFreedBy: 'own_scheduled_run' });
    const first = render(element());
    await toStep2(check({ remaining: 7, times: [at(11, 22), at(11, 15)] }), [1, 2]);
    await fillIn();
    await userEvent.click(submit());
    expect(
      await dialog().findByText(
        '2 Stände gelöscht. Den Platz gibt die App beim nächsten Aufräumen in Storage Box frei (im nächsten geplanten Backup dieses Ziels, wenn das Aufräumen fällig ist), oder sofort mit \u201aJetzt aufräumen\u2018 in den Einstellungen.',
      ),
    ).toBeInTheDocument();
    expect(onDeleted).toHaveBeenCalledTimes(1);
    expect(onDeleted).toHaveBeenCalledWith({ deleted: 2, remaining: 7, spaceFreedBy: 'own_scheduled_run' });
    expect(dialog().queryByLabelText('Dein Passwort für die App:')).not.toBeInTheDocument();
    first.unmount();

    vi.mocked(deleteStates).mockResolvedValueOnce({ deleted: 1, remaining: 8, spaceFreedBy: 'next_run' });
    render(element());
    await toStep2();
    await fillIn();
    await userEvent.click(submit());
    expect(
      await dialog().findByText(
        '1 Stand gelöscht. Den Platz gibt die App beim nächsten Aufräumen in Storage Box frei (nach dem nächsten Backup dorthin, wenn das Aufräumen fällig ist), oder sofort mit \u201aJetzt aufräumen\u2018 in den Einstellungen.',
      ),
    ).toBeInTheDocument();
    // The cross and the button below both say „Schließen“.
    await userEvent.click(dialog().getAllByRole('button', { name: 'Schließen' }).at(-1) as HTMLElement);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onDeleted).toHaveBeenCalledTimes(2);
  });
});
