import type { StateView, WholePathCheck, WholeRestoreCheck } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../api.ts';
import { formatBytes } from '../format.ts';
import { getStates, getWholeCheck, startTemplate, startWhole } from '../restore/api.ts';
import { errorText, t } from '../strings.ts';
import { ContainersRestoreDialog, type ChosenContainer } from './ContainersRestoreDialog.tsx';

const refresh = vi.fn();

vi.mock('../restore/api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../restore/api.ts')>()),
  getStates: vi.fn(),
  getWholeCheck: vi.fn(),
  startTemplate: vi.fn(),
  startWhole: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const NEW = 'a'.repeat(64);
const OLD = 'b'.repeat(64);
const texts = t.restorePage.containers.dialog;

const state = (id: string, time: string): StateView => ({
  id, time, sizeBytes: 3_200_000_000, addedBytes: 1, files: 10, newest: false, leavesSoon: false,
});
/** Oldest first, as the server may send them: the dialog must take the newest itself. */
const STATES = { states: [state(OLD, '2026-12-01T03:12:00'), state(NEW, '2026-12-05T03:12:00')] };

const nextcloud: ChosenContainer = { itemId: 'c1', name: 'Nextcloud', targetId: 't1', targetName: 'Lokale Platte' };
const mariadb: ChosenContainer = { itemId: 'c2', name: 'MariaDB', targetId: 't1', targetName: 'Lokale Platte' };

const place = (path: string, partial: Partial<WholePathCheck> = {}): WholePathCheck => ({
  path, type: 'dir', now: 'dir', sizeBytes: 1_000_000_000, aside: `${path}.alt-2026-12-05-1012`, freeBytes: 100_000_000_000, space: 'enough', ...partial,
});

function check(name: string, partial: Partial<WholeRestoreCheck> = {}): WholeRestoreCheck {
  return {
    name, stateTime: '2026-12-05T03:12:00', paths: [place(`/mnt/user/appdata/${name}`)], container: 'running', group: [], image: null,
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
const onQueued = vi.fn();

function open(containers: ChosenContainer[] = [nextcloud, mariadb]) {
  return render(<ContainersRestoreDialog containers={containers} onClose={onClose} onQueued={onQueued} />);
}

const dialog = () => within(screen.getByRole('dialog'));
const button = (name: string) => dialog().getByRole('button', { name });
const locked = (name: string) => button(name).getAttribute('aria-disabled') === 'true';
const row = (name: string) => within(dialog().getByRole('listitem', { name }));
/** The words of a row as they stand in the page: a size keeps its non-breaking space there. */
const rowText = (name: string): string => dialog().getByRole('listitem', { name }).textContent ?? '';

async function choose(mode: 'full' | 'template'): Promise<void> {
  await userEvent.click(dialog().getByRole('radio', { name: mode === 'full' ? texts.full : texts.template }));
  await userEvent.click(button(texts.next));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getStates).mockResolvedValue(STATES);
  vi.mocked(getWholeCheck).mockImplementation(async (_target, itemId) => check(itemId === 'c1' ? 'Nextcloud' : 'MariaDB'));
  vi.mocked(startTemplate).mockImplementation(async (_target, itemId) => ({ runId: `run-${itemId}` }));
  vi.mocked(startWhole).mockImplementation(async (_target, itemId) => ({ runId: `run-${itemId}` }));
});

describe('ContainersRestoreDialog', () => {
  it('asks first what should come back, reads nothing before, and locks „Weiter“ until one is chosen', async () => {
    open();
    expect(screen.getByRole('dialog', { name: texts.title(2) })).toBeInTheDocument();
    expect(dialog().getByText(texts.question)).toBeInTheDocument();
    expect(dialog().getByText(texts.fullText)).toBeInTheDocument();
    expect(dialog().getByText(texts.templateText)).toBeInTheDocument();
    expect(dialog().getAllByRole('radio').every((one) => !(one as HTMLInputElement).checked)).toBe(true);
    expect(locked(texts.next)).toBe(true);
    await userEvent.click(button(texts.next));
    expect(getStates).not.toHaveBeenCalled();
    await userEvent.click(dialog().getByRole('radio', { name: texts.template }));
    expect(locked(texts.next)).toBe(false);
  });

  it('one container: the title names no number', () => {
    open([nextcloud]);
    expect(screen.getByRole('dialog', { name: texts.title(1) })).toBeInTheDocument();
  });

  describe('„Nur Docker“', () => {
    it('reads the states one container after the other and takes the newest; the places are never checked', async () => {
      const first = deferred<{ states: StateView[] }>();
      vi.mocked(getStates).mockReturnValueOnce(first.promise);
      open();
      await choose('template');
      expect(getStates).toHaveBeenCalledExactlyOnceWith('t1', 'c1');
      expect(dialog().getByRole('status')).toHaveTextContent(texts.checking(1, 2));
      first.resolve(STATES);
      await waitFor(() => expect(getStates).toHaveBeenCalledTimes(2));
      expect(vi.mocked(getStates).mock.calls[1]).toEqual(['t1', 'c2']);
      await row('MariaDB').findByText(texts.templateLine);
      expect((row('Nextcloud').getByRole('combobox', { name: texts.stateLabel('Nextcloud') }) as HTMLSelectElement).value).toBe(NEW);
      expect(getWholeCheck).not.toHaveBeenCalled();
    });

    it('queues a template run for each, without a tick box, and says what comes next in Unraid', async () => {
      open();
      await choose('template');
      await row('MariaDB').findByText(texts.templateLine);
      expect(dialog().queryByRole('checkbox')).not.toBeInTheDocument();
      await userEvent.click(button(texts.submitTemplate(2)));
      await dialog().findByText(texts.done(2));
      expect(vi.mocked(startTemplate).mock.calls.map((call) => call.slice(0, 3))).toEqual([['t1', 'c1', NEW], ['t1', 'c2', NEW]]);
      expect(startWhole).not.toHaveBeenCalled();
      expect(dialog().getByText(texts.unraidNext)).toBeInTheDocument();
      expect(row('Nextcloud').getByText(texts.queued)).toBeInTheDocument();
      expect(onQueued).toHaveBeenCalledExactlyOnceWith(['run-c1', 'run-c2']);
      expect(dialog().queryByRole('button', { name: 'Abbrechen' })).not.toBeInTheDocument();
      // The cross of the window and the button of the footer carry the same name; the footer's is the last.
      await userEvent.click(dialog().getAllByRole('button', { name: t.common.close }).at(-1)!);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('takes the state chosen for a container', async () => {
      open([nextcloud]);
      await choose('template');
      await userEvent.selectOptions(await row('Nextcloud').findByRole('combobox', { name: texts.stateLabel('Nextcloud') }), OLD);
      await userEvent.click(button(texts.submitTemplate(1)));
      await dialog().findByText(texts.done(1));
      expect(vi.mocked(startTemplate).mock.calls[0]!.slice(0, 3)).toEqual(['t1', 'c1', OLD]);
    });

    it('leaves out a container whose target holds no state, and says so', async () => {
      vi.mocked(getStates).mockImplementation(async (_target, itemId) => (itemId === 'c2' ? { states: [] } : STATES));
      open();
      await choose('template');
      await row('MariaDB').findByText(texts.noState);
      await userEvent.click(button(texts.submitTemplate(1)));
      await dialog().findByText(texts.done(1));
      expect(vi.mocked(startTemplate).mock.calls.map((call) => call[1])).toEqual(['c1']);
    });
  });

  describe('„Docker mit appdata“', () => {
    it('checks each container with its newest state and says what will happen to it', async () => {
      vi.mocked(getWholeCheck).mockImplementation(async (_target, itemId) =>
        itemId === 'c1'
          ? check('Nextcloud', { paths: [place('/mnt/user/appdata/nextcloud'), place('/mnt/user/media/nextcloud', { sizeBytes: 500_000_000 })], group: ['MariaDB'] })
          : check('MariaDB', { container: 'gone' }));
      open();
      await choose('full');
      await row('MariaDB').findByText(texts.gone, { exact: false });
      expect(vi.mocked(getWholeCheck).mock.calls.map((call) => call.slice(0, 3))).toEqual([['t1', 'c1', NEW], ['t1', 'c2', NEW]]);
      expect(rowText('Nextcloud')).toContain(texts.paths(2, formatBytes(1_500_000_000)));
      expect(row('Nextcloud').getByText(texts.running, { exact: false })).toBeInTheDocument();
      expect(row('Nextcloud').getByText(texts.group('MariaDB'), { exact: false })).toBeInTheDocument();
      expect(rowText('MariaDB')).toContain(texts.paths(1, formatBytes(1_000_000_000)));
    });

    it('sends nothing until the box is ticked; then each with its checked name and places, never without a copy', async () => {
      open();
      await choose('full');
      await row('MariaDB').findByText(texts.running, { exact: false });
      expect(locked(texts.submitFull(2))).toBe(true);
      await userEvent.click(button(texts.submitFull(2)));
      expect(startWhole).not.toHaveBeenCalled();
      await userEvent.click(dialog().getByRole('checkbox', { name: texts.confirm(2) }));
      await userEvent.click(button(texts.submitFull(2)));
      await dialog().findByText(texts.done(2));
      expect(vi.mocked(startWhole).mock.calls.map((call) => call.slice(0, 4))).toEqual([
        ['t1', 'c1', NEW, { confirmName: 'Nextcloud', expect: [{ path: '/mnt/user/appdata/Nextcloud', now: 'dir' }] }],
        ['t1', 'c2', NEW, { confirmName: 'MariaDB', expect: [{ path: '/mnt/user/appdata/MariaDB', now: 'dir' }] }],
      ]);
      expect(startTemplate).not.toHaveBeenCalled();
      expect(onQueued).toHaveBeenCalledExactlyOnceWith(['run-c1', 'run-c2']);
      // Both run: nothing about Unraid.
      expect(dialog().queryByText(texts.unraidNext)).not.toBeInTheDocument();
    });

    it('a state without data brings only the template back, and a container gone from Docker brings the sentence about Unraid', async () => {
      vi.mocked(getWholeCheck).mockImplementation(async (_target, itemId) =>
        itemId === 'c1' ? check('Nextcloud', { paths: [], refusal: { reason: 'no_paths' } }) : check('MariaDB', { container: 'gone' }));
      open();
      await choose('full');
      await row('Nextcloud').findByText(texts.noPaths);
      await userEvent.click(dialog().getByRole('checkbox', { name: texts.confirm(2) }));
      await userEvent.click(button(texts.submitFull(2)));
      await dialog().findByText(texts.done(2));
      expect(vi.mocked(startTemplate).mock.calls.map((call) => call.slice(0, 3))).toEqual([['t1', 'c1', NEW]]);
      expect(vi.mocked(startWhole).mock.calls.map((call) => call[1])).toEqual(['c2']);
      expect(dialog().getByText(texts.unraidNext)).toBeInTheDocument();
    });

    it('leaves out a container short of space, says how it goes one at a time, and counts only the rest', async () => {
      vi.mocked(getWholeCheck).mockImplementation(async (_target, itemId) =>
        itemId === 'c1' ? check('Nextcloud', { paths: [place('/mnt/user/appdata/nextcloud', { space: 'short' })] }) : check('MariaDB'));
      open();
      await choose('full');
      await row('Nextcloud').findByText(texts.short);
      expect(dialog().getByText(texts.shortHint)).toBeInTheDocument();
      await userEvent.click(dialog().getByRole('checkbox', { name: texts.confirm(1) }));
      await userEvent.click(button(texts.submitFull(1)));
      await dialog().findByText(texts.done(1));
      expect(vi.mocked(startWhole).mock.calls.map((call) => call[1])).toEqual(['c2']);
    });

    it('shows the sentence of a refusal and of a target that does not answer, and leaves both out', async () => {
      vi.mocked(getWholeCheck).mockImplementation(async (_target, itemId) => {
        if (itemId === 'c1') return check('Nextcloud', { paths: [], refusal: { reason: 'paused', by: 'Nextcloud' } });
        throw new ApiFailure(503, 'target_unreachable');
      });
      open();
      await choose('full');
      await row('MariaDB').findByText(t.restore.unreachableLater('Lokale Platte'), { exact: false });
      expect(row('Nextcloud').getByText(t.docker.whole.refused.paused('Nextcloud', 'Nextcloud'), { exact: false })).toBeInTheDocument();
      expect(dialog().getByText(texts.nothingLeft)).toBeInTheDocument();
      expect(dialog().queryByRole('button', { name: texts.submitFull(0) })).not.toBeInTheDocument();
      expect(dialog().queryByRole('checkbox')).not.toBeInTheDocument();
    });

    it('checks one container again when another state is chosen for it, and unticks the box', async () => {
      open();
      await choose('full');
      await row('MariaDB').findByText(texts.running, { exact: false });
      await userEvent.click(dialog().getByRole('checkbox', { name: texts.confirm(2) }));
      vi.mocked(getWholeCheck).mockClear();
      await userEvent.selectOptions(row('Nextcloud').getByRole('combobox', { name: texts.stateLabel('Nextcloud') }), OLD);
      await waitFor(() => expect(getWholeCheck).toHaveBeenCalledExactlyOnceWith('t1', 'c1', OLD, expect.any(AbortSignal)));
      await row('Nextcloud').findByText(texts.running, { exact: false });
      expect((dialog().getByRole('checkbox', { name: texts.confirm(2) }) as HTMLInputElement).checked).toBe(false);
    });

    it('an order refused because something changed is said at its container; the others are queued', async () => {
      vi.mocked(startWhole).mockImplementation(async (_target, itemId) => {
        if (itemId === 'c1') throw new ApiFailure(409, 'whole_restore_changed');
        return { runId: 'run-c2' };
      });
      open();
      await choose('full');
      await row('MariaDB').findByText(texts.running, { exact: false });
      await userEvent.click(dialog().getByRole('checkbox', { name: texts.confirm(2) }));
      await userEvent.click(button(texts.submitFull(2)));
      await dialog().findByText(texts.done(1));
      expect(row('Nextcloud').getByRole('alert')).toHaveTextContent(errorText('whole_restore_changed'));
      expect(row('MariaDB').getByText(texts.queued)).toBeInTheDocument();
      expect(onQueued).toHaveBeenCalledExactlyOnceWith(['run-c2']);
    });
  });

  it('„Zurück“ leads to the question again; the other choice checks anew', async () => {
    open([nextcloud]);
    await choose('template');
    await row('Nextcloud').findByText(texts.templateLine);
    await userEvent.click(button(texts.back));
    expect(dialog().getByText(texts.question)).toBeInTheDocument();
    await choose('full');
    await row('Nextcloud').findByText(texts.running, { exact: false });
    expect(getWholeCheck).toHaveBeenCalledTimes(1);
  });

  it('closing while it checks ends the check under way, and a late answer changes nothing', async () => {
    const pending = deferred<WholeRestoreCheck>();
    vi.mocked(getWholeCheck).mockReturnValue(pending.promise);
    const view = open([nextcloud]);
    await choose('full');
    await waitFor(() => expect(getWholeCheck).toHaveBeenCalledTimes(1));
    const signal = vi.mocked(getWholeCheck).mock.calls[0]![3]!;
    view.unmount();
    expect(signal.aborted).toBe(true);
    pending.resolve(check('Nextcloud'));
    await Promise.resolve();
    expect(startWhole).not.toHaveBeenCalled();
  });

  it('a session that ended is noticed', async () => {
    vi.mocked(getStates).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    open([nextcloud]);
    await choose('template');
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
});
