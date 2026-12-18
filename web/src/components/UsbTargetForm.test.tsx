import type { BrowseResponse, TargetView } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, addKindTarget, addTarget, browse } from '../api.ts';
import { t } from '../strings.ts';
import type { ConnectTargetInput } from '../api.ts';
import { ConnectHarness } from '../test/connect-harness.tsx';
import { targetExtras } from '../test/overview-fixture.ts';
import { offered, UsbTargetForm } from './UsbTargetForm.tsx';

// The form of a USB-Platte (the design, „Für dich" › USB-Platte, section 5 „Formulare"): the name „USB-Platte", the
// folder on the disk chosen in a dialog that begins at /mnt/disks, and the hint how to plug the disk in.

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  addKindTarget: vi.fn(),
  addTarget: vi.fn(),
  browse: vi.fn(),
  makeFolder: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const listings: Record<string, BrowseResponse> = {
  '': {
    root: 'data', path: '/mnt', parent: null,
    entries: [{ name: 'disks', path: '/mnt/disks' }, { name: 'user', path: '/mnt/user' }],
  },
  '/mnt/disks': { root: 'data', path: '/mnt/disks', parent: '/mnt', entries: [{ name: 'usb', path: '/mnt/disks/usb' }] },
  '/mnt/disks/usb': { root: 'data', path: '/mnt/disks/usb', parent: '/mnt/disks', entries: [{ name: 'backup', path: '/mnt/disks/usb/backup' }] },
  '/mnt/disks/usb/backup': { root: 'data', path: '/mnt/disks/usb/backup', parent: '/mnt/disks/usb', entries: [] },
};

const added: TargetView = {
  id: 'u1', name: 'USB-Platte', lastPrunedAt: null, kind: 'usb', usedBytes: null, freeBytes: null, totalBytes: null,
  reachable: true, inUse: false, ...targetExtras('/mnt/disks/usb/backup'), missedAt: null,
};

const folderDialog = () => screen.getByRole('dialog', { name: 'Ordner wählen' });

function renderForm(over: Partial<Parameters<typeof UsbTargetForm>[0]> = {}) {
  const props = { targets: [], onAdded: vi.fn(), onDone: vi.fn(), onBusy: vi.fn(), ...over };
  render(<UsbTargetForm {...props} />);
  return props;
}

/** Opens „Ordner wählen" (it begins at /mnt/disks), goes into the disk and its folder and takes it. */
async function chooseBackup() {
  await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
  await userEvent.click(await within(folderDialog()).findByRole('button', { name: 'usb' }));
  await userEvent.click(await within(folderDialog()).findByRole('button', { name: 'backup' }));
  await within(folderDialog()).findByText('Keine Unterordner.');
  await userEvent.click(within(folderDialog()).getByRole('button', { name: 'Diesen Ordner nehmen' }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(browse).mockImplementation(async (_root, path) => {
    const listing = listings[path ?? ''];
    if (listing === undefined) throw new ApiFailure(404, 'path_not_found');
    return listing;
  });
  vi.mocked(addKindTarget).mockResolvedValue(added);
});

describe('UsbTargetForm', () => {
  it('is offered', () => {
    expect(offered).toBe(true);
  });

  it('offers the name \u201eUSB-Platte", the folder on the disk and the hint how to plug it in', () => {
    renderForm({ note: 'Täglich um 03:00, 7 tägliche Stände.' });
    expect(screen.getByLabelText('Name')).toHaveValue('USB-Platte');
    const folder = screen.getByLabelText('Ordner auf der USB-Platte');
    expect(folder).toHaveTextContent('Noch keiner gewählt');
    expect(screen.getByText(t.usbForm.folderHint)).toBeInTheDocument();
    expect(screen.getByText('Täglich um 03:00, 7 tägliche Stände.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ziel anlegen' })).toBeEnabled();
  });

  it('begins the folder choice at /mnt/disks, sends a USB-Platte, hands the target over and closes', async () => {
    const props = renderForm();
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    expect(await within(folderDialog()).findByRole('button', { name: 'usb' })).toBeInTheDocument();
    expect(browse).toHaveBeenCalledWith('data', '/mnt/disks');
    await userEvent.click(within(folderDialog()).getByRole('button', { name: 'Abbrechen' }));
    await chooseBackup();
    expect(screen.getByLabelText('Ordner auf der USB-Platte').textContent).toBe('/mnt/disks/usb/backup');
    await userEvent.click(screen.getByRole('button', { name: 'Ziel anlegen' }));
    expect(addKindTarget).toHaveBeenCalledWith({ kind: 'usb', name: 'USB-Platte', location: '/mnt/disks/usb/backup' });
    expect(addTarget).not.toHaveBeenCalled();
    await waitFor(() => expect(props.onAdded).toHaveBeenCalledWith(added));
    expect(props.onDone).toHaveBeenCalled();
  });

  it('stays at the server when there is no /mnt/disks', async () => {
    vi.mocked(browse).mockImplementation(async (_root, path) => {
      if (path === undefined) return { ...listings['']!, entries: [{ name: 'user', path: '/mnt/user' }] };
      throw new ApiFailure(404, 'path_not_found');
    });
    renderForm();
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    expect(await within(folderDialog()).findByRole('button', { name: 'user' })).toBeInTheDocument();
    expect(browse).toHaveBeenCalledTimes(1);
  });

  it('says at the folder when it lies on no mounted USB-Platte', async () => {
    // As request() makes it of the answer { error: { code: 'usb_not_on_disk', field: 'location' } }.
    vi.mocked(addKindTarget).mockRejectedValue(Object.assign(new ApiFailure(409, 'usb_not_on_disk'), { field: 'location' }));
    const props = renderForm();
    await chooseBackup();
    await userEvent.click(screen.getByRole('button', { name: 'Ziel anlegen' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Wähle einen Ordner auf einer eingehängten USB-Platte unter /mnt/disks. Steckt sie am Server, schalte in \u201eUnassigned Devices\u201c \u201eAutomatisch einhängen\u201c ein.',
    );
    expect(screen.getByLabelText('Ordner auf der USB-Platte')).toHaveAttribute('aria-describedby', alert.id);
    expect(props.onAdded).not.toHaveBeenCalled();
    expect(props.onDone).not.toHaveBeenCalled();
  });

  it('says a name taken at the name', async () => {
    vi.mocked(addKindTarget).mockRejectedValue(new ApiFailure(409, 'name_taken'));
    renderForm();
    await chooseBackup();
    await userEvent.click(screen.getByRole('button', { name: 'Ziel anlegen' }));
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-describedby', (await screen.findByRole('alert')).id);
  });

  it('is busy while the target is made', async () => {
    let answer!: (target: TargetView) => void;
    vi.mocked(addKindTarget).mockReturnValue(new Promise((resolve) => {
      answer = resolve;
    }));
    const props = renderForm();
    await chooseBackup();
    await userEvent.click(screen.getByRole('button', { name: 'Ziel anlegen' }));
    expect(screen.getByRole('button', { name: 'Ziel wird angelegt …' })).toBeDisabled();
    expect(props.onBusy).toHaveBeenLastCalledWith(true);
    answer(added);
    await waitFor(() => expect(props.onBusy).toHaveBeenLastCalledWith(false));
  });
});

describe('UsbTargetForm in the mode connect (Etappe 7)', () => {
  it('hands over { kind: usb, name, location } instead of adding', async () => {
    const connectOpen = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockResolvedValue(true);
    const props = { targets: [], onAdded: vi.fn(), onDone: vi.fn() };
    render(<ConnectHarness open={connectOpen}>{(connect) => <UsbTargetForm {...props} connect={connect} />}</ConnectHarness>);
    expect(screen.queryByText(t.usbForm.folderHint)).not.toBeInTheDocument();
    expect(screen.getByText(t.connect.folderHint)).toBeInTheDocument();
    await chooseBackup();
    await userEvent.type(screen.getByLabelText(t.connect.secretLabel), 'geheimnis');
    await userEvent.click(screen.getByRole('button', { name: 'Backup öffnen' }));
    await waitFor(() =>
      expect(connectOpen).toHaveBeenCalledWith({ kind: 'usb', name: 'USB-Platte', location: '/mnt/disks/usb/backup' }),
    );
    expect(addKindTarget).not.toHaveBeenCalled();
    expect(props.onAdded).not.toHaveBeenCalled();
    expect(props.onDone).not.toHaveBeenCalled();
  });
});
