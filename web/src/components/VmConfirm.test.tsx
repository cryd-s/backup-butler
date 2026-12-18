import type { VmEstimate, VmPatch } from '@api';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, patchVm } from '../api.ts';
import { t } from '../strings.ts';
import { vmItem } from '../test/overview-fixture.ts';
import { VmConfirm, vmDuration } from './VmConfirm.tsx';

vi.mock('../api.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.ts')>()), patchVm: vi.fn() }));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const onDone = vi.fn();
const onClose = vi.fn();
const UUID = '11111111-2222-4333-8444-555555555555';

function failureWith(estimates: VmEstimate[]): ApiFailure {
  const failure = new ApiFailure(409, 'vm_confirm');
  failure.estimates = estimates;
  return failure;
}

const local: VmEstimate = { targetId: 'l', seconds: 720, remote: false, sizeBytes: null, uploadLimitMbit: null };

function renderConfirm(estimates: VmEstimate[], patch: VmPatch = { enabled: true }) {
  return render(
    <VmConfirm
      uuid={UUID}
      name="Windows 11"
      patch={patch}
      failure={failureWith(estimates)}
      targetName={(id) => ({ l: 'Lokale Platte', r: 'Storage Box' })[id] ?? id}
      onDone={onDone}
      onClose={onClose}
    />,
  );
}

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

describe('VmConfirm', () => {
  it('switching on asks first and only then sends confirmed', async () => {
    vi.mocked(patchVm).mockResolvedValue(vmItem());
    renderConfirm([local]);
    expect(screen.getByRole('dialog', { name: t.vms.confirm.title('Windows 11') })).toBeInTheDocument();
    expect(screen.getByText(t.vms.confirm.intro('Windows 11'))).toBeInTheDocument();
    expect(screen.getByText(t.vms.confirm.first('Windows 11', 'Lokale Platte', '12 Minuten'))).toBeInTheDocument();
    expect(patchVm).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    expect(patchVm).toHaveBeenCalledWith(UUID, { enabled: true, confirmed: true });
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('says the introduction once and one line per target', () => {
    renderConfirm([local, { ...local, targetId: 'r', seconds: 600 }]);
    expect(screen.getAllByText(t.vms.confirm.intro('Windows 11'))).toHaveLength(1);
    expect(screen.getByText(t.vms.confirm.first('Windows 11', 'Storage Box', '10 Minuten'))).toBeInTheDocument();
    expect(screen.getByText(t.vms.confirm.first('Windows 11', 'Lokale Platte', '12 Minuten'))).toBeInTheDocument();
  });

  it('sets the time of each target as a fact above the sentences', () => {
    renderConfirm([local, { ...local, targetId: 'r', seconds: 600 }]);
    const terms = screen.getAllByRole('term');
    expect(terms.map((term) => term.textContent)).toEqual(['Lokale Platte', 'Storage Box']);
    expect(screen.getAllByRole('definition').map((value) => value.textContent)).toEqual(['12 Minuten', '10 Minuten']);
    const sentence = screen.getByText(t.vms.confirm.first('Windows 11', 'Lokale Platte', '12 Minuten'));
    expect(terms[1]!.compareDocumentPosition(sentence) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('one estimate gives one line', () => {
    renderConfirm([local]);
    expect(screen.getAllByText(t.vms.confirm.intro('Windows 11'))).toHaveLength(1);
    expect(screen.getAllByText(t.vms.confirm.first('Windows 11', 'Lokale Platte', '12 Minuten'))).toHaveLength(1);
    expect(screen.queryByText(/Storage Box/)).not.toBeInTheDocument();
  });

  it('a new target says „Trotzdem anhaken“ and sends its numbers again', async () => {
    vi.mocked(patchVm).mockResolvedValue(vmItem());
    renderConfirm([local], { targetIds: ['l'], retention: null });
    await userEvent.click(screen.getByRole('button', { name: 'Trotzdem anhaken' }));
    expect(patchVm).toHaveBeenCalledWith(UUID, { targetIds: ['l'], retention: null, confirmed: true });
  });

  it('remote target with and without limit', () => {
    renderConfirm([
      local,
      { targetId: 'r', seconds: 9 * 3600, remote: true, sizeBytes: 42_000_000_000, uploadLimitMbit: 20 },
    ]);
    expect(screen.getByText(t.vms.confirm.remote('Storage Box', '42 GB', '20 Mbit/s', '9 Stunden', 'Windows 11'))).toBeInTheDocument();
    cleanup();
    renderConfirm([{ targetId: 'r', seconds: 9 * 3600, remote: true, sizeBytes: 42_000_000_000, uploadLimitMbit: null }]);
    expect(screen.getByText(t.vms.confirm.remoteNoLimit('Storage Box', '42 GB', '9 Stunden', 'Windows 11'))).toBeInTheDocument();
    expect(screen.queryByText(/höchstens/)).not.toBeInTheDocument();
  });

  it('Abbrechen leaves it off', async () => {
    renderConfirm([local]);
    await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(patchVm).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('shows a failure in the dialog and keeps it open', async () => {
    vi.mocked(patchVm).mockRejectedValue(new ApiFailure(0, 'network'));
    renderConfirm([local]);
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe('vmDuration', () => {
  it('words minutes under an hour, rounded up, and hours without „etwa“', () => {
    expect(vmDuration(60)).toBe('1 Minute');
    expect(vmDuration(301)).toBe('6 Minuten');
    expect(vmDuration(3 * 3600)).toBe('3 Stunden');
  });
});
