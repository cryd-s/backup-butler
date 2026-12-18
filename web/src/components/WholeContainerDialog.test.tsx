import type { WholePathCheck, WholeRestoreCheck } from '@api';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../api.ts';
import { formatStateTime } from '../format.ts';
import { getWholeCheck, startWhole } from '../restore/api.ts';
import { errorText, t } from '../strings.ts';
import { WholeContainerDialog } from './WholeContainerDialog.tsx';

const refresh = vi.fn();

vi.mock('../restore/api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../restore/api.ts')>()),
  getWholeCheck: vi.fn(),
  startWhole: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const S = 'a'.repeat(64);
const TIME = '2026-12-05T03:12:00';
const APPDATA = '/mnt/user/appdata/nextcloud';
const ASIDE = '/mnt/user/appdata/nextcloud.alt-2026-12-05-1012';
const MEDIA = '/mnt/user/media/nextcloud';
const IMAGE = 'lscr.io/linuxserver/nextcloud:latest';
const texts = t.docker.whole;
/** The day of the state as the dialog names it. */
const WHEN = () => formatStateTime(TIME, new Date(), 'full');

const present = (partial: Partial<WholePathCheck> = {}): WholePathCheck => ({
  path: APPDATA, type: 'dir', now: 'dir', sizeBytes: 3_200_000_000, aside: ASIDE, freeBytes: 100_000_000_000, space: 'enough', ...partial,
});
const missing = (partial: Partial<WholePathCheck> = {}): WholePathCheck => ({
  path: MEDIA, type: 'dir', now: 'missing', sizeBytes: 1_500_000, aside: null, freeBytes: 100_000_000_000, space: 'enough', ...partial,
});

function check(partial: Partial<WholeRestoreCheck> = {}): WholeRestoreCheck {
  return {
    name: 'Nextcloud', stateTime: TIME, paths: [present(), missing()], container: 'running', group: [], image: IMAGE,
    templateMissing: false, refusal: null, ...partial,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const onClose = vi.fn();
const onStarted = vi.fn();

function open() {
  return render(
    <WholeContainerDialog
      targetId="t1" targetName="Lokale Platte" itemId="c1" name="Nextcloud" stateId={S} stateTime={TIME}
      onClose={onClose} onStarted={onStarted}
    />,
  );
}

const dialog = () => within(screen.getByRole('dialog', { name: 'Nextcloud ganz zurückspielen' }));
const nameField = () => dialog().getByRole('textbox', { name: texts.nameLabel });
const submit = () => dialog().getByRole('button', { name: texts.submit });
const noCopyButton = () => dialog().queryByRole('button', { name: texts.noCopy });
const lossBox = () => dialog().queryByRole('checkbox', { name: texts.noCopyConfirm('Nextcloud') });

/** Opens the dialog and waits for the check shown. */
async function openChecked(answer: WholeRestoreCheck = check()): Promise<ReturnType<typeof open>> {
  vi.mocked(getWholeCheck).mockResolvedValue(answer);
  const view = open();
  await dialog().findByText(texts.typeName(answer.name));
  return view;
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('WholeContainerDialog', () => {
  it('checks first, writing nothing, and shows only „Abbrechen" while it does', async () => {
    const later = deferred<WholeRestoreCheck>();
    vi.mocked(getWholeCheck).mockReturnValue(later.promise);
    open();
    expect(getWholeCheck).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, expect.any(AbortSignal));
    expect(dialog().getByRole('status')).toHaveTextContent(texts.checking);
    expect(dialog().queryByRole('button', { name: texts.submit })).not.toBeInTheDocument();
    expect(noCopyButton()).not.toBeInTheDocument();
    expect(dialog().queryByRole('textbox')).not.toBeInTheDocument();
    expect(dialog().getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument();
    later.resolve(check());
    await dialog().findByRole('textbox', { name: texts.nameLabel });
    // The focus is set in an effect after the commit (M9 of the whole-branch review): waited for, not raced.
    await waitFor(() => expect(nameField()).toHaveFocus());
    expect(dialog().getByRole('status')).toHaveTextContent('');
  });

  it('says what it does not promise (M5)', async () => {
    await openChecked();
    expect(dialog().getByText(texts.notPromised)).toBeInTheDocument();
  });

  it('closing while the check runs ends it; a new check ends the one before (M4)', async () => {
    const first = deferred<WholeRestoreCheck>();
    vi.mocked(getWholeCheck).mockReturnValueOnce(first.promise);
    const view = open();
    const signal = vi.mocked(getWholeCheck).mock.calls[0]![3]!;
    expect(signal.aborted).toBe(false);
    view.unmount();
    expect(signal.aborted).toBe(true);
    // A failed check asked again: the first one's signal ends when the second is asked for.
    vi.mocked(getWholeCheck).mockRejectedValueOnce(new ApiFailure(504, 'target_unreachable'));
    open();
    await dialog().findByRole('button', { name: t.common.retry });
    const failed = vi.mocked(getWholeCheck).mock.calls[1]![3]!;
    const again = deferred<WholeRestoreCheck>();
    vi.mocked(getWholeCheck).mockReturnValueOnce(again.promise);
    await userEvent.click(dialog().getByRole('button', { name: t.common.retry }));
    expect(failed.aborted).toBe(true);
    expect(vi.mocked(getWholeCheck).mock.calls[2]![3]!.aborted).toBe(false);
  });

  it('while the order is sent it says so, and closing then ends the order (I2)', async () => {
    const later = deferred<{ runId: string }>();
    vi.mocked(startWhole).mockReturnValue(later.promise);
    const view = await openChecked();
    await userEvent.type(nameField(), 'Nextcloud');
    await userEvent.click(submit());
    expect(dialog().getByRole('status')).toHaveTextContent(texts.sending);
    const signal = vi.mocked(startWhole).mock.calls[0]![4]!;
    expect(signal.aborted).toBe(false);
    // „Abbrechen" closes it while the order is out; the page then unmounts it, and that ends the order.
    await userEvent.click(dialog().getByRole('button', { name: t.common.cancel }));
    expect(onClose).toHaveBeenCalledOnce();
    view.unmount();
    expect(signal.aborted).toBe(true);
    later.resolve({ runId: 'w1' });
    await Promise.resolve();
    expect(onStarted).not.toHaveBeenCalled();
  });

  it('enough space: says what it does, path by path, with the sizes, the image and the group', async () => {
    await openChecked(check({ group: ['MariaDB', 'Redis'], templateMissing: true }));
    expect(dialog().getByText(`${APPDATA} (3,2 GB) wird zu ${ASIDE}.`)).toBeInTheDocument();
    expect(dialog().getByText(`${MEDIA} (1,5 MB) wird neu angelegt.`)).toBeInTheDocument();
    expect(dialog().getByText(texts.nothingDeleted)).toBeInTheDocument();
    expect(dialog().getByText(texts.startsAgain('Nextcloud'))).toBeInTheDocument();
    expect(dialog().getByText(texts.groupStops('Nextcloud', 'MariaDB, Redis'))).toBeInTheDocument();
    expect(dialog().getByText(texts.image('Nextcloud', IMAGE))).toBeInTheDocument();
    expect(dialog().getByText(texts.templateMissing('Nextcloud'))).toBeInTheDocument();
    expect(dialog().getByText(texts.typeName('Nextcloud'))).toBeInTheDocument();
    expect(dialog().queryByText(/nicht genug Platz/)).not.toBeInTheDocument();
    expect(noCopyButton()).not.toBeInTheDocument();
    expect(lossBox()).not.toBeInTheDocument();
  });

  it('names an unknown size, and leaves out the image, the group and the template when there is nothing to say', async () => {
    await openChecked(check({ paths: [present({ sizeBytes: null, space: 'unknown' })], image: null }));
    expect(dialog().getByText(`${APPDATA} (${texts.sizeUnknown}) wird zu ${ASIDE}.`)).toBeInTheDocument();
    expect(dialog().queryByText(/Image/)).not.toBeInTheDocument();
    expect(dialog().queryByText(/hält die App auch/)).not.toBeInTheDocument();
    expect(dialog().queryByText(/Vorlage/)).not.toBeInTheDocument();
  });

  it('refusal shows its sentence and no submit', async () => {
    const cases: [WholeRestoreCheck['refusal'], string][] = [
      [{ reason: 'place', path: APPDATA }, texts.refused.place(APPDATA)],
      [{ reason: 'paused', by: 'Nextcloud' }, 'Nextcloud ist pausiert. Setze ihn in Unraid fort oder halte ihn an, dann geht es.'],
      // Another member of its group is the paused one: it is named (I6).
      [{ reason: 'paused', by: 'MariaDB' }, 'MariaDB aus der Gruppe von Nextcloud ist pausiert. Setze ihn in Unraid fort oder halte ihn an, dann geht es.'],
      [{ reason: 'docker' }, texts.refused.docker],
      [{ reason: 'no_paths' }, texts.refused.no_paths],
    ];
    for (const [refusal, sentence] of cases) {
      vi.mocked(getWholeCheck).mockResolvedValue(check({ refusal, paths: [present({ space: 'short' })] }));
      const view = open();
      expect(await dialog().findByText(sentence)).toBeInTheDocument();
      expect(dialog().getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label'))).toEqual([
        t.common.close, t.common.close,
      ]);
      expect(dialog().queryByRole('textbox')).not.toBeInTheDocument();
      expect(lossBox()).not.toBeInTheDocument();
      expect(dialog().queryByText(/wird zu/)).not.toBeInTheDocument();
      view.unmount();
    }
    expect(startWhole).not.toHaveBeenCalled();
  });

  it('submit stays disabled until the name matches exactly', async () => {
    vi.mocked(startWhole).mockResolvedValue({ runId: 'w1' });
    await openChecked();
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(submit());
    for (const wrong of ['nextcloud', 'Nextcloud ', ' Nextcloud', 'Nextclou']) {
      await userEvent.clear(nameField());
      await userEvent.type(nameField(), wrong);
      expect(submit()).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(submit());
      await userEvent.type(nameField(), '{Enter}');
    }
    expect(startWhole).not.toHaveBeenCalled();
    await userEvent.clear(nameField());
    await userEvent.type(nameField(), 'Nextcloud');
    expect(submit()).not.toHaveAttribute('aria-disabled');
    await userEvent.click(submit());
    expect(startWhole).toHaveBeenCalledOnce();
    expect(vi.mocked(startWhole).mock.calls[0]![3]).not.toHaveProperty('noCopy');
  });

  it('Enter in the name field sends the ordinary restore once the name fits, then says it runs', async () => {
    vi.mocked(startWhole).mockResolvedValue({ runId: 'w1' });
    await openChecked();
    await userEvent.type(nameField(), 'Nextcloud{Enter}');
    expect(startWhole).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, {
      confirmName: 'Nextcloud', expect: [{ path: APPDATA, now: 'dir' }, { path: MEDIA, now: 'missing' }],
    }, expect.any(AbortSignal));
    expect(await dialog().findByText(texts.started)).toBeInTheDocument();
    expect(onStarted).toHaveBeenCalledExactlyOnceWith('w1');
    expect(dialog().queryByRole('textbox')).not.toBeInTheDocument();
    await userEvent.click(dialog().getAllByRole('button', { name: t.common.close }).at(-1)!);
    expect(onClose).toHaveBeenCalled();
  });

  it('the request carries expect from the check', async () => {
    vi.mocked(startWhole).mockResolvedValue({ runId: 'w1' });
    const paths = [present({ now: 'file', type: 'file', path: '/mnt/user/appdata/nc.conf', aside: '/mnt/user/appdata/nc.conf.alt-2026-12-05-1012' }), missing()];
    await openChecked(check({ paths }));
    await userEvent.type(nameField(), 'Nextcloud');
    await userEvent.click(submit());
    expect(startWhole).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, {
      confirmName: 'Nextcloud', expect: [{ path: '/mnt/user/appdata/nc.conf', now: 'file' }, { path: MEDIA, now: 'missing' }],
    }, expect.any(AbortSignal));
  });

  it('a short path disables submit and shows the noCopy box', async () => {
    await openChecked(check({ paths: [present({ space: 'short', freeBytes: 1_000_000_000 }), missing()] }));
    expect(dialog().getByText(texts.noSpace(APPDATA))).toBeInTheDocument();
    expect(dialog().getByText(texts.shortBlocks)).toBeInTheDocument();
    // The ordinary way would fail halfway: locked whatever is typed, and it says why.
    await userEvent.type(nameField(), 'Nextcloud');
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    expect(submit()).toHaveAccessibleDescription(texts.shortBlocks);
    // „Gelöscht wird nichts" would be untrue of the only way left.
    expect(dialog().queryByText(texts.nothingDeleted)).not.toBeInTheDocument();
    expect(lossBox()).not.toBeChecked();
    expect(noCopyButton()).toHaveAttribute('aria-disabled', 'true');
    // The dangerous button is never the one of the form, and never the main one.
    expect(noCopyButton()).toHaveAttribute('type', 'button');
    expect(noCopyButton()).not.toHaveClass('sb-btn-main');
    // Red, as every final deletion (A6.5).
    expect(noCopyButton()).toHaveClass('sb-btn', 'sb-btn-danger');
    expect(noCopyButton()?.closest('form')).toBeNull();
  });

  it('noCopy needs name and tick; Enter never sends noCopy', async () => {
    vi.mocked(startWhole).mockResolvedValue({ runId: 'w1' });
    await openChecked(check({ paths: [present({ space: 'short' }), missing()] }));
    // Tick alone: locked.
    await userEvent.click(lossBox()!);
    expect(noCopyButton()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(noCopyButton()!);
    // Name alone: locked.
    await userEvent.click(lossBox()!);
    await userEvent.type(nameField(), 'Nextcloud');
    expect(noCopyButton()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(noCopyButton()!);
    // Name and tick: Enter in the field still sends nothing.
    await userEvent.click(lossBox()!);
    expect(noCopyButton()).not.toHaveAttribute('aria-disabled');
    await userEvent.type(nameField(), '{Enter}');
    expect(startWhole).not.toHaveBeenCalled();
    // Only the button itself sends it, with the loss confirmed.
    await userEvent.click(noCopyButton()!);
    expect(startWhole).toHaveBeenCalledExactlyOnceWith('t1', 'c1', S, {
      confirmName: 'Nextcloud', noCopy: { confirmedLoss: true }, expect: [{ path: APPDATA, now: 'dir' }, { path: MEDIA, now: 'missing' }],
    }, expect.any(AbortSignal));
  });

  it('the name typed wrong again locks noCopy again', async () => {
    await openChecked(check({ paths: [present({ space: 'short' })] }));
    await userEvent.type(nameField(), 'Nextcloud');
    await userEvent.click(lossBox()!);
    expect(noCopyButton()).not.toHaveAttribute('aria-disabled');
    await userEvent.type(nameField(), 'x');
    expect(noCopyButton()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(noCopyButton()!);
    expect(startWhole).not.toHaveBeenCalled();
  });

  it('space unknown: no noCopy at all', async () => {
    vi.mocked(startWhole).mockResolvedValue({ runId: 'w1' });
    await openChecked(check({ paths: [present({ space: 'unknown', freeBytes: null }), missing({ space: 'unknown', sizeBytes: null })] }));
    expect(dialog().getByText(texts.spaceUnknown(APPDATA))).toBeInTheDocument();
    expect(dialog().getByText(texts.spaceUnknown(MEDIA))).toBeInTheDocument();
    expect(noCopyButton()).not.toBeInTheDocument();
    expect(lossBox()).not.toBeInTheDocument();
    expect(dialog().queryByText(texts.shortBlocks)).not.toBeInTheDocument();
    // The ordinary way only.
    await userEvent.type(nameField(), 'Nextcloud');
    await userEvent.click(submit());
    expect(vi.mocked(startWhole).mock.calls[0]![3]).not.toHaveProperty('noCopy');
  });

  it('a short path that does not exist today offers no noCopy: there is nothing to delete', async () => {
    await openChecked(check({ paths: [present(), missing({ space: 'short' })] }));
    expect(dialog().getByText(texts.noSpace(MEDIA))).toBeInTheDocument();
    await userEvent.type(nameField(), 'Nextcloud');
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    expect(noCopyButton()).not.toBeInTheDocument();
  });

  it('a short path there today and a short path missing today: no noCopy, the sentences stay (M7)', async () => {
    await openChecked(check({ paths: [present({ space: 'short' }), missing({ space: 'short' })] }));
    expect(dialog().getByText(texts.noSpace(APPDATA))).toBeInTheDocument();
    expect(dialog().getByText(texts.noSpace(MEDIA))).toBeInTheDocument();
    expect(dialog().getByText(texts.shortBlocks)).toBeInTheDocument();
    await userEvent.type(nameField(), 'Nextcloud');
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    expect(noCopyButton()).not.toBeInTheDocument();
    expect(lossBox()).not.toBeInTheDocument();
  });

  it('whole_restore_changed checks again', async () => {
    vi.mocked(startWhole).mockRejectedValueOnce(new ApiFailure(409, 'whole_restore_changed'));
    await openChecked(check({ paths: [present({ space: 'short' }), missing()] }));
    await userEvent.type(nameField(), 'Nextcloud');
    await userEvent.click(lossBox()!);
    // The place changed meanwhile: the new check finds the path gone.
    vi.mocked(getWholeCheck).mockResolvedValue(check({ paths: [missing({ path: APPDATA }), missing()] }));
    await userEvent.click(noCopyButton()!);
    expect(await dialog().findByText(t.log.steps.whole_restore_changed)).toBeInTheDocument();
    await dialog().findByText(`${APPDATA} (1,5 MB) wird neu angelegt.`);
    expect(getWholeCheck).toHaveBeenCalledTimes(2);
    // What it shows now: no noCopy any more, and the request carries the new check.
    expect(noCopyButton()).not.toBeInTheDocument();
    vi.mocked(startWhole).mockResolvedValue({ runId: 'w2' });
    await userEvent.click(submit());
    expect(startWhole).toHaveBeenLastCalledWith('t1', 'c1', S, {
      confirmName: 'Nextcloud', expect: [{ path: APPDATA, now: 'missing' }, { path: MEDIA, now: 'missing' }],
    }, expect.any(AbortSignal));
  });

  // I7 of the whole-branch review: the place, the space or Docker changed between the check and the order.
  it.each([
    ['the space changed (invalid_input noCopy)', Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'noCopy' })],
    ['the place is not allowed now', new ApiFailure(409, 'restore_place_not_allowed')],
    ['Docker does not answer now', new ApiFailure(409, 'docker_unreachable')],
  ])('%s: says that something changed and checks again', async (_, failure) => {
    vi.mocked(startWhole).mockRejectedValueOnce(failure);
    await openChecked();
    await userEvent.type(nameField(), 'Nextcloud');
    vi.mocked(getWholeCheck).mockResolvedValue(check({ refusal: { reason: 'docker' }, paths: [] }));
    await userEvent.click(submit());
    expect(await dialog().findByText(t.log.steps.whole_restore_changed)).toBeInTheDocument();
    // The new check shows its own sentence.
    expect(await dialog().findByText(texts.refused.docker)).toBeInTheDocument();
    expect(getWholeCheck).toHaveBeenCalledTimes(2);
    expect(dialog().queryByText(errorText('invalid_input'))).not.toBeInTheDocument();
  });

  it('another invalid_input keeps its sentence and checks nothing again', async () => {
    vi.mocked(startWhole).mockRejectedValueOnce(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'confirmName' }));
    await openChecked();
    await userEvent.type(nameField(), 'Nextcloud');
    await userEvent.click(submit());
    expect(await dialog().findByRole('alert')).not.toHaveTextContent(t.log.steps.whole_restore_changed);
    expect(getWholeCheck).toHaveBeenCalledOnce();
  });

  it('a new check after whole_restore_changed takes the tick away', async () => {
    vi.mocked(startWhole).mockRejectedValueOnce(new ApiFailure(409, 'whole_restore_changed'));
    await openChecked(check({ paths: [present({ space: 'short' })] }));
    await userEvent.type(nameField(), 'Nextcloud');
    await userEvent.click(lossBox()!);
    await userEvent.click(noCopyButton()!);
    await dialog().findByText(t.log.steps.whole_restore_changed);
    await waitFor(() => expect(getWholeCheck).toHaveBeenCalledTimes(2));
    expect(await dialog().findByRole('checkbox', { name: texts.noCopyConfirm('Nextcloud') })).not.toBeChecked();
    expect(noCopyButton()).toHaveAttribute('aria-disabled', 'true');
  });

  it('running: intro and startsAgain', async () => {
    await openChecked(check({ container: 'running' }));
    expect(dialog().getByText(`Die App hält Nextcloud an, legt diese Ordner zur Seite und spielt den Stand vom ${WHEN()} frisch zurück:`)).toBeInTheDocument();
    expect(dialog().getByText('Danach startet sie Nextcloud wieder.')).toBeInTheDocument();
    expect(dialog().queryByText(/ist aus\.|bleibt danach aus|gibt es in Docker nicht mehr|aus der Vorlage neu an/)).not.toBeInTheDocument();
  });

  it('stopped: introOff and staysOff, no startsAgain', async () => {
    await openChecked(check({ container: 'stopped' }));
    expect(dialog().getByText(`Nextcloud ist aus. Die App legt diese Ordner zur Seite und spielt den Stand vom ${WHEN()} frisch zurück:`)).toBeInTheDocument();
    expect(dialog().getByText('Nextcloud bleibt danach aus.')).toBeInTheDocument();
    expect(dialog().queryByText(/^Die App hält Nextcloud an/)).not.toBeInTheDocument();
    expect(dialog().queryByText(texts.startsAgain('Nextcloud'))).not.toBeInTheDocument();
  });

  it('stopped with a group: the run stops nobody, so the dialog promises no stop of the group (I3)', async () => {
    await openChecked(check({ container: 'stopped', group: ['MariaDB'] }));
    expect(dialog().getByText('Nextcloud bleibt danach aus.')).toBeInTheDocument();
    expect(dialog().queryByText(texts.groupStops('Nextcloud', 'MariaDB'))).not.toBeInTheDocument();
    expect(dialog().queryByText(/hält die App auch/)).not.toBeInTheDocument();
  });

  it('no path there today: nothing is laid aside, and the intro does not say so (M7)', async () => {
    const none = [missing({ path: APPDATA }), missing()];
    await openChecked(check({ container: 'running', paths: none }));
    expect(dialog().getByText(`Die App hält Nextcloud an und spielt den Stand vom ${WHEN()} frisch zurück:`)).toBeInTheDocument();
    expect(dialog().queryByText(/zur Seite/)).not.toBeInTheDocument();
    cleanup();
    await openChecked(check({ container: 'stopped', paths: none }));
    expect(dialog().getByText(`Nextcloud ist aus. Die App spielt den Stand vom ${WHEN()} frisch zurück:`)).toBeInTheDocument();
    cleanup();
    await openChecked(check({ container: 'gone', paths: none }));
    expect(dialog().getByText(`Die App spielt den Stand vom ${WHEN()} frisch zurück:`)).toBeInTheDocument();
  });

  it('gone: introGone and goneBefore, no startsAgain and no group', async () => {
    await openChecked(check({ container: 'gone', group: ['MariaDB'] }));
    // „… gibt es in Docker nicht mehr." stands once, in goneBefore (M7).
    expect(dialog().getByText(`Die App legt diese Ordner zur Seite und spielt den Stand vom ${WHEN()} frisch zurück:`)).toBeInTheDocument();
    expect(dialog().getAllByText(/gibt es in Docker nicht mehr/)).toHaveLength(1);
    // Neutral: it does not promise the template (the step after the run says whether it came back).
    expect(dialog().getByText('Nextcloud gibt es in Docker nicht mehr. Nach dem Zurückspielen legst du ihn in Unraid neu an: „Docker“, „Container hinzufügen“, bei „Vorlage“ my-Nextcloud wählen, „Anwenden“. Unraid lädt dabei das Image neu. Fehlt die Vorlage dort, richte ihn unter „Apps“, „Previous Apps“ neu ein.')).toBeInTheDocument();
    expect(dialog().queryByText(/Die Daten und die Vorlage sind zurück/)).not.toBeInTheDocument();
    expect(dialog().queryByText(/^Die App hält Nextcloud an/)).not.toBeInTheDocument();
    expect(dialog().queryByText(texts.startsAgain('Nextcloud'))).not.toBeInTheDocument();
    expect(dialog().queryByText(texts.staysOff('Nextcloud'))).not.toBeInTheDocument();
    expect(dialog().queryByText(/hält die App auch/)).not.toBeInTheDocument();
    expect(dialog().getByText(`${APPDATA} (3,2 GB) wird zu ${ASIDE}.`)).toBeInTheDocument();
  });

  it('says why the server refused the start and stays open', async () => {
    vi.mocked(startWhole).mockRejectedValueOnce(new ApiFailure(409, 'target_busy'));
    await openChecked();
    await userEvent.type(nameField(), 'Nextcloud');
    await userEvent.click(submit());
    expect(await dialog().findByRole('alert')).toHaveTextContent(t.restore.busy('Lokale Platte'));
    expect(onStarted).not.toHaveBeenCalled();
    expect(getWholeCheck).toHaveBeenCalledOnce();
    expect(submit()).not.toHaveAttribute('aria-disabled');
  });

  it('a check that fails says why and can be asked again', async () => {
    vi.mocked(getWholeCheck).mockRejectedValueOnce(new ApiFailure(504, 'target_unreachable'));
    open();
    expect(await dialog().findByRole('alert')).toHaveTextContent(t.restore.unreachableLater('Lokale Platte'));
    expect(dialog().queryByRole('button', { name: texts.submit })).not.toBeInTheDocument();
    vi.mocked(getWholeCheck).mockResolvedValue(check());
    await userEvent.click(dialog().getByRole('button', { name: t.common.retry }));
    expect(await dialog().findByRole('textbox', { name: texts.nameLabel })).toBeInTheDocument();
    expect(dialog().queryByRole('alert')).not.toBeInTheDocument();
  });

  it('Escape closes without doing anything', async () => {
    await openChecked(check({ paths: [present({ space: 'short' })] }));
    await userEvent.type(nameField(), 'Nextcloud');
    await userEvent.click(lossBox()!);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
    expect(startWhole).not.toHaveBeenCalled();
  });

  it('locks both ways while the start is asked for, and a late answer after closing starts nothing', async () => {
    const later = deferred<{ runId: string }>();
    vi.mocked(startWhole).mockReturnValue(later.promise);
    vi.mocked(getWholeCheck).mockResolvedValue(check({ paths: [present({ space: 'short' })] }));
    const view = open();
    await userEvent.type(await dialog().findByRole('textbox', { name: texts.nameLabel }), 'Nextcloud');
    await userEvent.click(lossBox()!);
    await userEvent.click(noCopyButton()!);
    expect(noCopyButton()).toHaveAttribute('aria-disabled', 'true');
    expect(lossBox()).toBeDisabled();
    await userEvent.click(noCopyButton()!);
    await userEvent.type(nameField(), '{Enter}');
    expect(startWhole).toHaveBeenCalledOnce();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
    // The page unmounts it; the answer that comes then changes nothing.
    view.unmount();
    later.resolve({ runId: 'w1' });
    await Promise.resolve();
    expect(onStarted).not.toHaveBeenCalled();
  });
});
