import type { TargetView } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, saveDefaultSchedule } from '../api.ts';
import { targetExtras } from '../test/overview-fixture.ts';
import { DefaultScheduleDialog } from './DefaultScheduleDialog.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  saveDefaultSchedule: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const onClose = vi.fn();
const onSaved = vi.fn();

function target(partial: Partial<TargetView> & Pick<TargetView, 'id' | 'name'>): TargetView {
  return {
    kind: 'local',
    lastPrunedAt: null,
    usedBytes: null,
    freeBytes: null,
    totalBytes: null,
    reachable: true,
    inUse: false,
    ...targetExtras('/mnt/x'),
    ...partial,
  };
}

const dialog = () => screen.getByRole('dialog', { name: 'Gesamtzeitplan' });

function open(targets: TargetView[], schedule: Parameters<typeof DefaultScheduleDialog>[0]['schedule'] = { kind: 'daily', time: '03:00' }) {
  return render(
    <main>
      <DefaultScheduleDialog schedule={schedule} targets={targets} onSaved={onSaved} onClose={onClose} />
    </main>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(saveDefaultSchedule).mockResolvedValue(undefined);
});

describe('DefaultScheduleDialog', () => {
  it('names the targets it applies to', () => {
    open([
      target({ id: 'a', name: 'Lokale Platte', schedule: null }),
      target({ id: 'b', name: 'Storage Box', schedule: { kind: 'weekdays', weekdays: [7], time: '04:00' } }),
      target({ id: 'c', name: 'USB-Platte', schedule: null }),
    ]);
    expect(within(dialog()).getByText('Gilt für: Lokale Platte, USB-Platte')).toBeInTheDocument();
  });

  it('says so when no target follows it', () => {
    open([target({ id: 'b', name: 'Storage Box', schedule: { kind: 'daily', time: '04:00' } })]);
    expect(within(dialog()).getByText('Gilt für: noch kein Ziel')).toBeInTheDocument();
  });

  it('starts with the stored schedule and sends a changed one', async () => {
    open([]);
    expect(within(dialog()).getByRole('radio', { name: 'Täglich' })).toBeChecked();
    expect(within(dialog()).getByLabelText('Uhrzeit')).toHaveValue('03:00');
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'Monatlich' }));
    await userEvent.clear(within(dialog()).getByLabelText('Tag im Monat'));
    await userEvent.type(within(dialog()).getByLabelText('Tag im Monat'), '15');
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
    expect(saveDefaultSchedule).toHaveBeenCalledExactlyOnceWith({ kind: 'monthly', day: 15, time: '03:00' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('starts at \u201eNur von Hand" when the stored schedule cannot be read', () => {
    open([], null);
    expect(within(dialog()).getByRole('radio', { name: 'Nur von Hand' })).toBeChecked();
  });

  it('sends nothing while a field is wrong, and says which', async () => {
    open([]);
    await userEvent.click(within(dialog()).getByRole('radio', { name: 'An bestimmten Wochentagen' }));
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent('Wähle mindestens einen Wochentag.');
    expect(saveDefaultSchedule).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says why saving failed and stays open', async () => {
    vi.mocked(saveDefaultSchedule).mockRejectedValue(new ApiFailure(0, 'network'));
    open([]);
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    expect(onClose).not.toHaveBeenCalled();
  });
});
