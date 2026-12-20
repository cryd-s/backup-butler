import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StateResponse } from '@api';
import { ApiFailure, getState } from './api.ts';
import { Gate, SessionProvider, useSession } from './session.tsx';

vi.mock('./api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api.ts')>()),
  getState: vi.fn(),
}));

function mockState(partial: Partial<StateResponse>) {
  vi.mocked(getState).mockResolvedValue({
    demo: false,
    username: null,
    version: '0.1.0',
    setupDone: false,
    setupCodeNeeded: false,
    loggedIn: false,
    backupPasswordSet: false,
    emergencyKeyConfirmed: false,
    firstTargetAdded: false,
    connectAllowed: false,
    connectHint: false, assistantOpen: false,
    ...partial,
  });
}

const gate = (
  <SessionProvider>
    <Gate setup={<p>SETUP</p>} login={<p>LOGIN</p>} setupBackup={<p>SETUP-BACKUP</p>}>
      <p>APP</p>
    </Gate>
  </SessionProvider>
);

/** The three facts of the backup setup, all done. */
const backupSetUp = { backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true };

beforeEach(() => vi.mocked(getState).mockReset());

describe('Gate', () => {
  it('shows setup on a fresh install', async () => {
    mockState({ setupDone: false, loggedIn: false });
    render(gate);
    expect(await screen.findByText('SETUP')).toBeInTheDocument();
  });
  it('shows login when signed out', async () => {
    mockState({ setupDone: true, loggedIn: false });
    render(gate);
    expect(await screen.findByText('LOGIN')).toBeInTheDocument();
  });
  it('shows the backup step for a signed-in person without a backup password', async () => {
    mockState({ setupDone: true, loggedIn: true, backupPasswordSet: false });
    render(gate);
    expect(await screen.findByText('SETUP-BACKUP')).toBeInTheDocument();
  });
  it.each(['backupPasswordSet', 'emergencyKeyConfirmed', 'firstTargetAdded'] as const)(
    'shows the backup step while %s is false',
    async (missing) => {
      mockState({ setupDone: true, loggedIn: true, ...backupSetUp, [missing]: false });
      render(gate);
      expect(await screen.findByText('SETUP-BACKUP')).toBeInTheDocument();
      expect(screen.queryByText('APP')).not.toBeInTheDocument();
    },
  );
  it('shows the app once all three are done', async () => {
    mockState({ setupDone: true, loggedIn: true, ...backupSetUp });
    render(gate);
    expect(await screen.findByText('APP')).toBeInTheDocument();
    expect(screen.queryByText('SETUP-BACKUP')).not.toBeInTheDocument();
  });
  it('keeps the backup step while the assistant of the first start is open, also with a target', async () => {
    mockState({ setupDone: true, loggedIn: true, ...backupSetUp, assistantOpen: true });
    render(gate);
    expect(await screen.findByText('SETUP-BACKUP')).toBeInTheDocument();
    expect(screen.queryByText('APP')).not.toBeInTheDocument();
  });
  it('tells the caller of refresh whether the state could be loaded, and keeps the old one meanwhile', async () => {
    let refreshNow: () => Promise<ApiFailure | null> = async () => null;
    function Grab() {
      refreshNow = useSession().refresh;
      return null;
    }
    mockState({ setupDone: true, loggedIn: true, ...backupSetUp });
    render(
      <SessionProvider>
        <Gate setup={<p>SETUP</p>} login={<p>LOGIN</p>} setupBackup={<p>SETUP-BACKUP</p>}>
          <p>APP</p>
          <Grab />
        </Gate>
      </SessionProvider>,
    );
    await screen.findByText('APP');
    vi.mocked(getState).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    let outcome: ApiFailure | null = null;
    await act(async () => {
      outcome = await refreshNow();
    });
    expect(outcome).toMatchObject({ status: 0, code: 'network' });
    expect(screen.getByText('APP')).toBeInTheDocument();
    await act(async () => {
      outcome = await refreshNow();
    });
    expect(outcome).toBeNull();
  });
  it('offers a retry when the server does not answer', async () => {
    vi.mocked(getState).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    render(gate);
    expect(await screen.findByText('Der Server antwortet nicht. Läuft der Container?')).toBeInTheDocument();
    mockState({ setupDone: true, loggedIn: true, ...backupSetUp });
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByText('APP')).toBeInTheDocument();
  });
});
