import type { TargetView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render as renderDom, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, getDefaultSchedule, getGeneralSettings, getGoogleClient, getHaKey, getNotify, getTargets, pruneTarget } from '../api.ts';
import type { KindFormProps } from '../components/TargetForm.tsx';
import { offeredKinds } from '../components/TargetForm.tsx';
import type { TimelineProps } from '../components/Timeline.tsx';
import { formatBytes } from '../format.ts';
import { t } from '../strings.ts';
import { targetExtras } from '../test/overview-fixture.ts';
import { Settings } from './Settings.tsx';

// „Ziel hinzufügen" and the list of targets with the kinds of Ziele außerhalb, Teil 4: a kind's form is offered only
// when its file says so (stand-ins here, offered), and the rows speak of a missing USB-Platte, of S3's space and of a
// NAS as of a target over the network.

const formProps = vi.hoisted(() => ({ last: null as unknown }));

function standIn(kind: string) {
  return {
    offered: true,
    Form: (props: KindFormProps) => {
      formProps.last = props;
      return <p>{`Formular ${kind}`}</p>;
    },
  };
}

vi.mock('../components/UsbTargetForm.tsx', () => {
  const { offered, Form } = standIn('usb');
  return { offered, UsbTargetForm: Form };
});
vi.mock('../components/NasTargetForm.tsx', () => {
  const { offered, Form } = standIn('nas');
  return { offered, NasTargetForm: Form };
});
vi.mock('../components/S3TargetForm.tsx', () => {
  const { offered, Form } = standIn('s3');
  return { offered, S3TargetForm: Form };
});
// The timeline is its own task (W2-Z): a stand-in that shows what it gets (P12).
vi.mock('../components/Timeline.tsx', () => ({
  Timeline: (p: TimelineProps) => <div data-testid="timeline" data-targets={p.targets?.length ?? 'none'} data-failed={String(p.failed)} />,
}));
vi.mock('../events.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../events.ts')>()),
  useLiveRun: () => null,
}));
vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getTargets: vi.fn(),
  getGeneralSettings: vi.fn(),
  getNotify: vi.fn(),
  getHaKey: vi.fn(),
  getDefaultSchedule: vi.fn(),
  getGoogleClient: vi.fn(),
  pruneTarget: vi.fn(),
}));
vi.mock('../session.tsx', () => ({
  useSession: () => ({
    state: {
      setupDone: true, loggedIn: true, demo: false, username: 'chef', version: '0.1.0', setupCodeNeeded: false,
      backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true, connectAllowed: false, connectHint: false, assistantOpen: false,
    },
    refresh: vi.fn(),
  }),
}));

let client: QueryClient | undefined;

function render(ui: ReactElement) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderDom(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <main>{ui}</main>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function target(partial: Partial<TargetView> = {}): TargetView {
  return {
    id: 't1', name: 'Lokale Platte', lastPrunedAt: null, kind: 'local', usedBytes: null, freeBytes: null, totalBytes: null,
    reachable: true, inUse: false, ...targetExtras('/mnt/disk2/backup'), ...partial,
  };
}

async function rowOf(name: string): Promise<HTMLElement> {
  const row = (await screen.findByRole('heading', { level: 3, name })).closest('li');
  if (row === null) throw new Error(`no row for ${name}`);
  return row;
}

const addDialog = () => screen.getByRole('dialog', { name: 'Ziel hinzufügen' });

beforeEach(() => {
  vi.resetAllMocks();
  // Everything open, as the click tests have it (T9.1).
  localStorage.clear();
  localStorage.setItem('ub.settings.open', '{"all":true}');
  formProps.last = null;
  vi.mocked(getTargets).mockResolvedValue([]);
  vi.mocked(getGeneralSettings).mockResolvedValue({ catchUpMissed: true, language: 'de' });
  vi.mocked(getNotify).mockResolvedValue({ email: null, ha: null, telegram: null, ntfy: null, gotify: null, discord: null, demo: false });
  vi.mocked(getHaKey).mockResolvedValue({ exists: false, createdAt: null, lastUsedAt: null, integrationVersion: null });
  vi.mocked(getDefaultSchedule).mockResolvedValue({ schedule: { kind: 'daily', time: '03:00' } });
  vi.mocked(getGoogleClient).mockResolvedValue({ clientId: null });
});

afterEach(() => {
  client?.clear();
  client = undefined;
});

describe('the kinds \u201eZiel hinzufügen" offers', () => {
  it('are every kind but those whose form is not offered, in their order', () => {
    expect(offeredKinds({ usb: false, nas: false, s3: false })).toEqual(['local', 'storagebox', 'sftp', 'onedrive', 'gdrive']);
    expect(offeredKinds({ usb: true, nas: false, s3: false })).toEqual(['local', 'usb', 'storagebox', 'sftp', 'onedrive', 'gdrive']);
    expect(offeredKinds({ usb: true, nas: true, s3: true })).toEqual(['local', 'usb', 'nas', 'storagebox', 'sftp', 'onedrive', 'gdrive', 's3']);
    // As the files say: here the stand-ins offer all three.
    expect(offeredKinds()).toEqual(['local', 'usb', 'nas', 'storagebox', 'sftp', 'onedrive', 'gdrive', 's3']);
  });

  it('list a kind whose form is offered, and show its form with what every form gets', async () => {
    const added = target({ id: 'u1', name: 'USB-Platte', kind: 'usb', place: '/mnt/disks/usb/backup' });
    render(<Settings />);
    await within(document.querySelector<HTMLElement>('#ziele > .fold-body')!).findByText('Noch kein Ziel.');
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const group = within(addDialog()).getByRole('radiogroup', { name: 'Art des Ziels' });
    expect(within(group).getAllByRole('radio').map((radio) => radio.closest('label')?.textContent)).toEqual([
      'Lokaler Ordner', 'USB-Platte', 'NAS oder PC im Heimnetz', 'Hetzner Storage Box', 'SFTP', 'OneDrive', 'Google Drive', 'S3-Speicher',
    ]);
    for (const [name, text] of [['USB-Platte', 'Formular usb'], ['NAS oder PC im Heimnetz', 'Formular nas'], ['S3-Speicher', 'Formular s3']] as const) {
      await userEvent.click(within(group).getByRole('radio', { name }));
      expect(within(addDialog()).getByText(text)).toBeInTheDocument();
    }
    await userEvent.click(within(group).getByRole('radio', { name: 'USB-Platte' }));
    const props = formProps.last as KindFormProps;
    expect(props.targets).toEqual([]);
    expect(props.note).toBe(t.settings.targets.newTargetDefaults('täglich 03:00'));
    // The new target is in the list at once, and the dialog closes.
    vi.mocked(getTargets).mockResolvedValue([added]);
    act(() => {
      props.onAdded(added);
      props.onDone();
    });
    expect(await rowOf('USB-Platte')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Ziel hinzufügen' })).not.toBeInTheDocument();
  });
});

describe('the row of a target of part 4', () => {
  it('says \u201enicht angesteckt" in yellow for a USB-Platte that is not there', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'u1', name: 'USB-Platte', kind: 'usb', reachable: false, missedAt: null }),
      target({ id: 'l1', name: 'Lokale Platte', kind: 'local', reachable: false }),
    ]);
    render(<Settings />);
    const usb = within(await rowOf('USB-Platte')).getByText('nicht angesteckt');
    expect(usb).toHaveClass('st-state', 'st-state-warning');
    expect(within(await rowOf('USB-Platte')).queryByText('nicht erreichbar')).not.toBeInTheDocument();
    // A local folder stays red (H2).
    expect(within(await rowOf('Lokale Platte')).getByText('nicht erreichbar')).toHaveClass('st-state-error');
  });

  it('says \u201eerreichbar" for a USB-Platte that is there', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ id: 'u1', name: 'USB-Platte', kind: 'usb', reachable: true, missedAt: null })]);
    render(<Settings />);
    expect(within(await rowOf('USB-Platte')).getByText('erreichbar')).toHaveClass('st-state-ok');
  });

  it('tells the space of S3 by its use', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 's1', name: 'S3', kind: 's3', takesUploadLimit: true, usedBytes: 2_000_000_000, freeBytes: null }),
    ]);
    render(<Settings />);
    const row = await rowOf('S3');
    expect(within(row).getByText(/Platz nach Verbrauch/u).textContent).toBe(t.settings.targets.spaceByUse(formatBytes(2_000_000_000)));
    expect(within(row).queryByText(/frei/u)).not.toBeInTheDocument();
  });

  it('speaks of the connection, not of a disk, when a NAS cannot be cleaned up', async () => {
    const nas = target({ id: 'n1', name: 'NAS', kind: 'nas', reachable: false });
    vi.mocked(getTargets).mockResolvedValue([nas]);
    vi.mocked(pruneTarget).mockRejectedValueOnce(new ApiFailure(409, 'target_unreachable'));
    vi.mocked(pruneTarget).mockRejectedValueOnce(new ApiFailure(409, 'target_timed_out'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('NAS')).getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = screen.getByRole('dialog', { name: '\u201eNAS\u201c jetzt aufräumen?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Jetzt aufräumen' }));
    expect(await within(dialog).findByText(t.settings.targets.pruneUnreachableRemote)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Jetzt aufräumen' }));
    expect(await within(dialog).findByText(t.settings.targets.pruneTimedOutRemote)).toBeInTheDocument();
  });
});
