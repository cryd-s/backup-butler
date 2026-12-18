import type { VmWholeCheck, VmWholeFile, VmWholeRefusal } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../api.ts';
import { formatStateTime } from '../format.ts';
import { getVmWholeCheck, startVmWhole } from '../restore/api.ts';
import { errorText, t } from '../strings.ts';
import { WholeVmDialog } from './WholeVmDialog.tsx';

const refresh = vi.fn();

// The server as the dialog meets it: the check and the start (the routes come with a later task).
vi.mock('../restore/api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../restore/api.ts')>()),
  getVmWholeCheck: vi.fn(),
  startVmWhole: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const S = 'b'.repeat(64);
const UUID = '5f1c3a4e-0b7d-4c2a-9e61-7d3b2f8a1c90';
const TIME = '2026-12-05T04:12:00';
const DISK = '/mnt/user/domains/Windows 11/vdisk1.img';
const DISK2 = '/mnt/user/domains/Windows 11/vdisk2.img';
const NAME = 'Windows 11';
const texts = t.restore.vmWhole;
const GB = 1_000_000_000;
/** The day of the state as the dialog names it, computed at the moment of the check. */
const WHEN = () => formatStateTime(TIME, new Date(), 'full');

const disk = (partial: Partial<VmWholeFile> = {}): VmWholeFile => ({
  path: DISK, realPath: '/mnt/cache/domains/Windows 11/vdisk1.img', existsNow: true, sizeBytes: 100 * GB, allocatedBytes: 42 * GB, ...partial,
});

function check(partial: Partial<VmWholeCheck> = {}): VmWholeCheck {
  return {
    name: NAME, uuid: UUID, stateTime: TIME, vm: 'running', managedSave: false, shutdownWaitSeconds: 300,
    files: [disk()], nvram: true, tpm: true, description: 'kept', missingIsos: [], way: 'beside',
    freeBytes: 500 * GB, neededBytes: 47 * GB, refusal: null, ...partial,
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
    <WholeVmDialog targetId="t1" targetName="Lokale Platte" itemId="v1" stateId={S} name={NAME} onClose={onClose} onStarted={onStarted} />,
  );
}

const dialog = () => within(screen.getByRole('dialog', { name: texts.title(NAME) }));
const nameField = () => dialog().getByRole('textbox', { name: texts.confirmName(NAME) });
const submit = () => dialog().getByRole('button', { name: texts.button });
const tick = () => dialog().getByRole('checkbox', { name: texts.tick(NAME) });
const deleteTick = () => dialog().queryByRole('checkbox', { name: texts.deleteFirstTick(NAME) });
const startBox = () => dialog().getByRole('checkbox', { name: texts.startAfter(NAME) });

/** Opens the dialog and waits for the check shown. */
async function openChecked(answer: VmWholeCheck = check()): Promise<ReturnType<typeof open>> {
  vi.mocked(getVmWholeCheck).mockResolvedValue(answer);
  const view = open();
  await dialog().findByRole('textbox', { name: texts.confirmName(answer.name) });
  return view;
}

/** Name and tick as the owner gives them. */
async function confirm(name = NAME): Promise<void> {
  await userEvent.type(nameField(), name);
  await userEvent.click(tick());
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('WholeVmDialog', () => {
  it('running VM: lead with minutes and hard off', async () => {
    await openChecked();
    expect(getVmWholeCheck).toHaveBeenCalledExactlyOnceWith('t1', 'v1', S, expect.any(AbortSignal));
    // As the design's example (Für dich, „Eine ganze VM zurückspielen"), with the time of the state as the page words it.
    expect(dialog().getByText(
      `Die App fährt Windows 11 herunter (höchstens 5 Minuten, danach schaltet sie sie hart aus) und spielt den Stand vom ${WHEN()} zurück: vdisk1.img (100 GB, davon 42 GB belegt), Start-Einstellungen und TPM-Zustand.`,
    )).toBeInTheDocument();
    // Below: only the full path, the sizes stand in the lead.
    expect(dialog().getByText(DISK).tagName).toBe('LI');
    expect(dialog().getAllByText(/42 GB/)).toHaveLength(1);
    // In bold, and how it writes.
    expect(dialog().getByText(texts.replaced(NAME)).tagName).toBe('STRONG');
    expect(dialog().getByText(texts.beside(NAME))).toBeInTheDocument();
    expect(dialog().getByText(texts.notPromised)).toBeInTheDocument();
    expect(dialog().queryByText(texts.deleteFirst(NAME))).not.toBeInTheDocument();
    expect(dialog().queryByText(texts.descriptionRestored)).not.toBeInTheDocument();
    expect(dialog().queryByText(texts.spaceUnknown)).not.toBeInTheDocument();
    await waitFor(() => expect(nameField()).toHaveFocus());
  });

  it('running VM: a waiting time of seconds is said in whole minutes, never less', async () => {
    await openChecked(check({ shutdownWaitSeconds: 90, files: [disk(), disk({ path: DISK2, allocatedBytes: null })], nvram: false, tpm: false }));
    // A disk whose occupied size is not known: its size alone.
    expect(dialog().getByText(texts.lead(NAME, 2, WHEN(), 'vdisk1.img (100 GB, davon 42 GB belegt) und vdisk2.img (100 GB)'))).toBeInTheDocument();
    expect(dialog().getByText(DISK2)).toBeInTheDocument();
  });

  it('off VM: leadOff', async () => {
    await openChecked(check({ vm: 'off', nvram: false }));
    expect(dialog().getByText(texts.leadOff(NAME, WHEN(), 'vdisk1.img (100 GB, davon 42 GB belegt) und TPM-Zustand'))).toBeInTheDocument();
    expect(dialog().queryByText(/herunter/)).not.toBeInTheDocument();
    expect(dialog().getByText(texts.replaced(NAME))).toBeInTheDocument();
  });

  it('gone VM: leadGone and description restored', async () => {
    await openChecked(check({ vm: 'gone', description: 'restored', files: [disk({ existsNow: false })] }));
    expect(dialog().getByText(texts.leadGone(NAME, WHEN(), `${texts.file('vdisk1.img', '100 GB', '42 GB')}, Start-Einstellungen und TPM-Zustand`))).toBeInTheDocument();
    expect(dialog().getByText(texts.descriptionRestored)).toBeInTheDocument();
    // Nothing lies there today: nothing is replaced, and nothing to tick for it.
    expect(dialog().queryByText(texts.replaced(NAME))).not.toBeInTheDocument();
    expect(dialog().queryByRole('checkbox', { name: texts.tick(NAME) })).not.toBeInTheDocument();
    expect(startBox()).not.toBeChecked();
    vi.mocked(startVmWhole).mockResolvedValue({ runId: 'r1' });
    await userEvent.type(nameField(), NAME);
    await userEvent.click(submit());
    expect(startVmWhole).toHaveBeenCalledExactlyOnceWith('t1', 'v1', S, {
      confirmName: NAME, startAfter: false, expect: { vm: 'gone', way: 'beside', files: [DISK], present: [], description: 'restored' },
    }, expect.any(AbortSignal));
  });

  it('says a saved memory, missing ISO files and a space not known', async () => {
    await openChecked(check({ managedSave: true, missingIsos: ['Win11.iso', 'virtio-win.iso'], freeBytes: null }));
    expect(dialog().getByText(texts.managedSave(NAME))).toBeInTheDocument();
    expect(dialog().getByText(texts.missingIso('Win11.iso'))).toBeInTheDocument();
    expect(dialog().getByText(texts.missingIso('virtio-win.iso'))).toBeInTheDocument();
    expect(dialog().getByText(texts.spaceUnknown)).toBeInTheDocument();
  });

  it('the button waits for name and tick', async () => {
    vi.mocked(startVmWhole).mockResolvedValue({ runId: 'r1' });
    await openChecked();
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    // A name that does not fit: locked, also with the tick.
    await userEvent.type(nameField(), 'windows 11');
    await userEvent.click(tick());
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(submit());
    expect(startVmWhole).not.toHaveBeenCalled();
    // The name without the tick: locked; Enter in the field sends nothing either.
    await userEvent.clear(nameField());
    await userEvent.type(nameField(), NAME);
    await userEvent.click(tick());
    expect(tick()).not.toBeChecked();
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.type(nameField(), '{Enter}');
    expect(startVmWhole).not.toHaveBeenCalled();
    // Both: free.
    await userEvent.click(tick());
    expect(submit()).not.toHaveAttribute('aria-disabled');
    await userEvent.click(submit());
    expect(startVmWhole).toHaveBeenCalledTimes(1);
    expect(await dialog().findByText(texts.started)).toBeInTheDocument();
    expect(onStarted).toHaveBeenCalledExactlyOnceWith('r1');
    expect(dialog().queryByRole('button', { name: texts.button })).not.toBeInTheDocument();
    // The cross and „Schließen" in the foot; „Abbrechen" is gone.
    expect(dialog().getAllByRole('button', { name: t.common.close })).toHaveLength(2);
    expect(dialog().queryByRole('button', { name: t.common.cancel })).not.toBeInTheDocument();
  });

  it('paints its button red, as every final deletion (A6.5)', async () => {
    await openChecked();
    expect(submit()).toHaveClass('sb-btn', 'sb-btn-danger');
    expect(submit()).not.toHaveClass('sb-btn-main');
  });

  it('delete_first needs the second tick', async () => {
    vi.mocked(startVmWhole).mockResolvedValue({ runId: 'r1' });
    await openChecked(check({ way: 'delete_first' }));
    expect(dialog().getByText(texts.deleteFirst(NAME))).toBeInTheDocument();
    expect(dialog().queryByText(texts.beside(NAME))).not.toBeInTheDocument();
    await confirm();
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(submit());
    expect(startVmWhole).not.toHaveBeenCalled();
    await userEvent.click(deleteTick()!);
    expect(submit()).not.toHaveAttribute('aria-disabled');
    await userEvent.click(submit());
    expect(startVmWhole).toHaveBeenCalledExactlyOnceWith('t1', 'v1', S, {
      confirmName: NAME, startAfter: true, deleteFirst: { confirmedLoss: true },
      expect: { vm: 'running', way: 'delete_first', files: [DISK], present: [DISK], description: 'kept' },
    }, expect.any(AbortSignal));
  });

  it('beside: no second tick, and no deleteFirst sent', async () => {
    vi.mocked(startVmWhole).mockResolvedValue({ runId: 'r1' });
    await openChecked();
    expect(deleteTick()).not.toBeInTheDocument();
    await confirm();
    await userEvent.click(submit());
    expect(vi.mocked(startVmWhole).mock.calls[0]![3]).not.toHaveProperty('deleteFirst');
  });

  const refusals: [VmWholeRefusal, string][] = [
    [{ reason: 'no_manifest' }, texts.refused.no_manifest],
    [{ reason: 'libvirt', access: 'unreachable' }, texts.refused.libvirt],
    [{ reason: 'name_taken', otherName: NAME }, texts.refused.name_taken(NAME)],
    [{ reason: 'has_snapshots' }, texts.refused.has_snapshots(NAME)],
    [{ reason: 'used_by_other', path: DISK, otherName: 'Ubuntu Server' }, texts.refused.used_by_other(DISK, 'Ubuntu Server')],
    [{ reason: 'place_ambiguous', path: DISK }, texts.refused.place_ambiguous(DISK)],
    [{ reason: 'place', path: DISK }, texts.refused.place(DISK)],
    [{ reason: 'no_space', neededBytes: 47 * GB, freeBytes: 12 * GB }, texts.refused.no_space('47 GB', '12 GB')],
    [{ reason: 'paused' }, texts.refused.paused(NAME)],
    [{ reason: 'busy' }, texts.refused.busy],
    [{ reason: 'crashed' }, `${NAME} ist abgestürzt. Schalte sie in Unraid aus und prüfe dann noch einmal.`],
  ];

  it.each(refusals)('each refusal shows its sentence and no button (%o)', async (refusal, sentence) => {
    vi.mocked(getVmWholeCheck).mockResolvedValue(check({ refusal, way: refusal.reason === 'no_space' ? null : 'beside' }));
    open();
    expect(await dialog().findByRole('alert')).toHaveTextContent(sentence);
    expect(dialog().queryByRole('button', { name: texts.button })).not.toBeInTheDocument();
    expect(dialog().queryByRole('textbox')).not.toBeInTheDocument();
    expect(dialog().queryByRole('checkbox')).not.toBeInTheDocument();
    expect(dialog().getAllByRole('button', { name: t.common.close })).toHaveLength(2);
    expect(dialog().queryByRole('button', { name: t.common.cancel })).not.toBeInTheDocument();
  });

  it('no_space with a free space not known says it with the dash', async () => {
    vi.mocked(getVmWholeCheck).mockResolvedValue(check({ refusal: { reason: 'no_space', neededBytes: 47 * GB, freeBytes: null }, way: null }));
    open();
    expect(await dialog().findByRole('alert')).toHaveTextContent(texts.refused.no_space('47 GB', t.overview.unknownSize));
  });

  it('a refusal of the start shows its sentence and no button', async () => {
    const failure = new ApiFailure(409, 'vm_restore_refused');
    failure.refusal = { reason: 'has_snapshots' };
    vi.mocked(startVmWhole).mockRejectedValue(failure);
    await openChecked();
    await confirm();
    await userEvent.click(submit());
    expect(await dialog().findByRole('alert')).toHaveTextContent(texts.refused.has_snapshots(NAME));
    expect(dialog().queryByRole('button', { name: texts.button })).not.toBeInTheDocument();
    expect(onStarted).not.toHaveBeenCalled();
  });

  it('whole_restore_changed on the start: says so and checks again, the ticks anew', async () => {
    vi.mocked(startVmWhole).mockRejectedValueOnce(new ApiFailure(409, 'whole_restore_changed'));
    await openChecked();
    await confirm();
    vi.mocked(getVmWholeCheck).mockResolvedValue(check({ vm: 'off' }));
    await userEvent.click(submit());
    expect(await dialog().findByText(errorText('whole_restore_changed'))).toBeInTheDocument();
    expect(getVmWholeCheck).toHaveBeenCalledTimes(2);
    await dialog().findByText(texts.leadOff(NAME, WHEN(), 'vdisk1.img (100 GB, davon 42 GB belegt), Start-Einstellungen und TPM-Zustand'));
    expect(tick()).not.toBeChecked();
    expect(startBox()).not.toBeChecked();
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
  });

  it('a target that does not answer: the sentence of the page and „Erneut versuchen"', async () => {
    vi.mocked(getVmWholeCheck).mockRejectedValueOnce(new ApiFailure(504, 'target_unreachable'));
    open();
    expect(await dialog().findByRole('alert')).toHaveTextContent(t.restore.unreachableLater('Lokale Platte'));
    vi.mocked(getVmWholeCheck).mockResolvedValue(check());
    await userEvent.click(dialog().getByRole('button', { name: t.common.retry }));
    expect(await dialog().findByRole('textbox', { name: texts.confirmName(NAME) })).toBeInTheDocument();
  });

  it('startAfter defaults to running and is sent', async () => {
    vi.mocked(startVmWhole).mockResolvedValue({ runId: 'r1' });
    const view = await openChecked();
    expect(startBox()).toBeChecked();
    await confirm();
    await userEvent.click(startBox());
    await userEvent.click(submit());
    expect(vi.mocked(startVmWhole).mock.calls[0]![3]).toMatchObject({ startAfter: false });
    view.unmount();

    // Off: not ticked; ticked by the owner, it is sent.
    await openChecked(check({ vm: 'off' }));
    expect(startBox()).not.toBeChecked();
    await confirm();
    await userEvent.click(startBox());
    await userEvent.click(submit());
    expect(vi.mocked(startVmWhole).mock.calls[1]![3]).toMatchObject({ startAfter: true });
  });

  it('expect is what the check showed: the files there today and the description too (B9)', async () => {
    vi.mocked(startVmWhole).mockResolvedValue({ runId: 'r1' });
    await openChecked(check({ vm: 'off', description: 'restored', files: [disk(), disk({ path: DISK2, existsNow: false })] }));
    await confirm();
    await userEvent.click(submit());
    expect(startVmWhole).toHaveBeenCalledExactlyOnceWith('t1', 'v1', S, {
      confirmName: NAME, startAfter: false,
      expect: { vm: 'off', way: 'beside', files: [DISK, DISK2], present: [DISK], description: 'restored' },
    }, expect.any(AbortSignal));
  });

  it('while the order is sent it says so, and closing then ends the order', async () => {
    const later = deferred<{ runId: string }>();
    vi.mocked(startVmWhole).mockReturnValue(later.promise);
    const view = await openChecked();
    await confirm();
    await userEvent.click(submit());
    expect(dialog().getByRole('status')).toHaveTextContent(texts.sending);
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    const signal = vi.mocked(startVmWhole).mock.calls[0]![4]!;
    view.unmount();
    expect(signal.aborted).toBe(true);
    later.resolve({ runId: 'r1' });
    await Promise.resolve();
    expect(onStarted).not.toHaveBeenCalled();
  });

  it('closing aborts the check', async () => {
    const later = deferred<VmWholeCheck>();
    vi.mocked(getVmWholeCheck).mockReturnValue(later.promise);
    const view = open();
    expect(dialog().getByRole('status')).toHaveTextContent(texts.checking);
    expect(dialog().queryByRole('button', { name: texts.button })).not.toBeInTheDocument();
    const signal = vi.mocked(getVmWholeCheck).mock.calls[0]![3]!;
    expect(signal.aborted).toBe(false);
    await userEvent.click(dialog().getByRole('button', { name: t.common.cancel }));
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(signal.aborted).toBe(true);
    later.resolve(check());
    expect(startVmWhole).not.toHaveBeenCalled();
  });
});
