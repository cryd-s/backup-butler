import type { BrowseResponse, TargetView } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, addTarget, browse, makeFolder } from '../api.ts';
import type { ConnectTargetInput } from '../api.ts';
import { errorText, t } from '../strings.ts';
import { ConnectHarness } from '../test/connect-harness.tsx';
import { KindChoice, TargetForm } from './TargetForm.tsx';
import { targetExtras } from '../test/overview-fixture.ts';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  addTarget: vi.fn(),
  browse: vi.fn(),
  makeFolder: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const dataRoot: BrowseResponse = {
  root: 'data',
  path: '/mnt',
  parent: null,
  entries: [
    { name: 'disk2', path: '/mnt/disk2' },
    { name: 'ziel', path: '/mnt/ziel' },
  ],
};
const ziel: BrowseResponse = { root: 'data', path: '/mnt/ziel', parent: '/mnt', entries: [] };

const added: TargetView = {
  id: 't1',
  name: 'Lokale Platte',
  lastPrunedAt: null,
  kind: 'local',
  usedBytes: null,
  freeBytes: null,
  totalBytes: null,
  reachable: true,
  inUse: false,
  ...targetExtras('/mnt/ziel'),
};

const folderDialog = () => screen.getByRole('dialog', { name: 'Ordner wählen' });

/** Opens „Ordner wählen", goes into „ziel" and takes it. */
async function chooseZiel() {
  await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
  await userEvent.click(await within(folderDialog()).findByRole('button', { name: 'ziel' }));
  await within(folderDialog()).findByText('Keine Unterordner.');
  await userEvent.click(within(folderDialog()).getByRole('button', { name: 'Diesen Ordner nehmen' }));
}

describe('KindChoice', () => {
  it('the kinds are choice cards with a radio in each label', async () => {
    const onChange = vi.fn();
    render(<KindChoice kinds={['local', 'usb', 'gdrive']} kind="usb" busy={false} onChange={onChange} />);
    const group = screen.getByRole('radiogroup', { name: t.targetForm.kind });
    expect(group).toHaveClass('ov-choices', 'ov-choices-cards');
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((radio) => radio.closest('label')?.textContent)).toEqual(['Lokaler Ordner', 'USB-Platte', 'Google Drive']);
    for (const radio of radios) expect(radio.closest('label')).toHaveClass('ov-choice');
    expect(within(group).getByRole('radio', { name: 'USB-Platte' })).toBeChecked();
    await userEvent.click(within(group).getByRole('radio', { name: 'Google Drive' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('gdrive');
  });

  it('locks every radio while a target is being made', () => {
    render(<KindChoice kinds={['local', 'usb']} kind="local" busy onChange={vi.fn()} />);
    for (const radio of screen.getAllByRole('radio')) expect(radio).toBeDisabled();
  });
});

const submit = () => userEvent.click(screen.getByRole('button', { name: 'Ziel anlegen' }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(browse).mockImplementation(async (_root, path) => {
    if (path === undefined) return dataRoot;
    if (path === '/mnt/ziel') return ziel;
    throw new ApiFailure(404, 'path_not_found');
  });
  vi.mocked(addTarget).mockResolvedValue(added);
});

describe('TargetForm', () => {
  it('offers the name "Lokale Platte" and no folder yet', () => {
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    expect(screen.getByLabelText('Name')).toHaveValue('Lokale Platte');
    // The folder is shown, not typed: an output, which a screen reader reads out when it changes.
    const folder = screen.getByLabelText('Ordner');
    expect(folder.tagName).toBe('OUTPUT');
    expect(folder).toHaveTextContent('Noch keiner gewählt');
  });

  it('chooses the folder in a dialog on the data tree and sends name and folder', async () => {
    const onAdded = vi.fn();
    render(<TargetForm onAdded={onAdded} submitLabel="Ziel anlegen" />);
    await chooseZiel();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Ordner').textContent).toBe('/mnt/ziel');
    expect(screen.getByRole('button', { name: 'Ordner wählen' })).toHaveFocus();
    expect(browse).toHaveBeenCalledWith('data', undefined);
    await submit();
    expect(addTarget).toHaveBeenCalledWith('Lokale Platte', '/mnt/ziel');
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(added));
  });

  it('sends the name as typed', async () => {
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await userEvent.clear(screen.getByLabelText('Name'));
    await userEvent.type(screen.getByLabelText('Name'), 'USB-Platte');
    await chooseZiel();
    await submit();
    expect(addTarget).toHaveBeenCalledWith('USB-Platte', '/mnt/ziel');
  });

  it('offers one choosing button in the dialog, usable only below the root', async () => {
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    await within(folderDialog()).findByRole('button', { name: 'ziel' });
    expect(within(folderDialog()).getAllByRole('button', { name: 'Diesen Ordner nehmen' })).toHaveLength(1);
    expect(within(folderDialog()).getByRole('button', { name: 'Diesen Ordner nehmen' })).toBeDisabled();
    await userEvent.click(within(folderDialog()).getByRole('button', { name: 'ziel' }));
    expect(within(folderDialog()).getByRole('button', { name: 'Diesen Ordner nehmen' })).toBeEnabled();
  });

  it('makes a new folder in the dialog, which is then taken with one press', async () => {
    const made = { name: 'unraid-backup', path: '/mnt/user/Backups/unraid-backup' };
    const listings: Record<string, BrowseResponse> = {
      '/mnt/user': { root: 'data', path: '/mnt/user', parent: '/mnt', entries: [{ name: 'Backups', path: '/mnt/user/Backups' }] },
      '/mnt/user/Backups': { root: 'data', path: '/mnt/user/Backups', parent: '/mnt/user', entries: [] },
      [made.path]: { root: 'data', path: made.path, parent: '/mnt/user/Backups', entries: [] },
    };
    vi.mocked(browse).mockImplementation(async (_root, path) =>
      path === undefined ? { ...dataRoot, entries: [{ name: 'user', path: '/mnt/user' }] } : listings[path]!,
    );
    vi.mocked(makeFolder).mockResolvedValue(made);
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    await userEvent.click(await within(folderDialog()).findByRole('button', { name: 'user' }));
    await userEvent.click(await within(folderDialog()).findByRole('button', { name: 'Backups' }));
    await within(folderDialog()).findByText('Keine Unterordner.');
    await userEvent.click(within(folderDialog()).getByRole('button', { name: 'Neuer Ordner' }));
    await userEvent.type(within(folderDialog()).getByLabelText('Name des neuen Ordners'), 'unraid-backup{Enter}');
    expect(makeFolder).toHaveBeenCalledWith('/mnt/user/Backups', 'unraid-backup');
    expect(await within(folderDialog()).findByText('unraid-backup')).toHaveAttribute('aria-current', 'location');
    // The footer's button, the one the dialog chooses with.
    const take = within(folderDialog()).getByRole('button', { name: 'Diesen Ordner nehmen' });
    await waitFor(() => expect(take).toHaveFocus());
    expect(take).toBeEnabled();
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Ordner').textContent).toBe(made.path);
  });

  it('leaves the folder as it was when the dialog is cancelled', async () => {
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    await userEvent.click(await within(folderDialog()).findByRole('button', { name: 'ziel' }));
    await userEvent.click(within(folderDialog()).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Ordner')).toHaveTextContent('Noch keiner gewählt');
    expect(screen.getByRole('button', { name: 'Ordner wählen' })).toHaveFocus();
  });

  it('shows a long path whole, with a break chance after each separator', async () => {
    const deep = '/mnt/disk2/Backups/Server-Sicherung/unraid';
    vi.mocked(browse).mockImplementation(async (_root, path) =>
      path === undefined
        ? { ...dataRoot, entries: [{ name: 'unraid', path: deep }] }
        : { root: 'data', path: deep, parent: '/mnt/disk2/Backups/Server-Sicherung', entries: [] },
    );
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    await userEvent.click(await within(folderDialog()).findByRole('button', { name: 'unraid' }));
    await userEvent.click(within(folderDialog()).getByRole('button', { name: 'Diesen Ordner nehmen' }));
    const folder = screen.getByLabelText('Ordner');
    expect(folder.textContent).toBe(deep);
    expect(folder.querySelectorAll('wbr')).toHaveLength(5);
    // Shown as in the list of targets: one piece per folder, so a hyphen does not split a name.
    expect([...folder.querySelectorAll('.path-piece')].map((piece) => piece.textContent)).toEqual([
      '/', 'mnt/', 'disk2/', 'Backups/', 'Server-Sicherung/', 'unraid',
    ]);
  });

  it('explains a folder that is not empty', async () => {
    vi.mocked(addTarget).mockRejectedValue(new ApiFailure(409, 'target_not_empty'));
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await chooseZiel();
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Der Ordner ist nicht leer.');
    // It stands at the folder field, which it is about.
    expect(screen.getByLabelText('Ordner')).toHaveAccessibleDescription(
      'Der Ordner ist nicht leer. Wähle einen leeren Ordner oder einen, in dem schon ein Backup dieser App liegt.',
    );
    expect(screen.getByRole('button', { name: 'Ziel anlegen' })).toBeEnabled();
  });

  it('says under the folder field that the folder must be empty, and how to make one in the dialog', () => {
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    const hint = screen.getByText(
      'Der Ordner muss leer sein. Mit \u201eNeuer Ordner\u201c legst du in der Ordnerwahl einen an.',
    );
    expect(hint).toBeVisible();
    // Below the folder and its button, above the button that sends.
    expect(screen.getByRole('button', { name: 'Ordner wählen' }).compareDocumentPosition(hint)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(hint.compareDocumentPosition(screen.getByRole('button', { name: 'Ziel anlegen' }))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it.each([
    [
      400,
      'target_not_on_disk',
      'Dieser Ordner liegt nicht auf einer Platte. Wähle einen Ordner in einer Freigabe oder auf einer eingehängten Platte.',
    ],
    [
      500,
      'target_setup_failed',
      'Das Ziel ließ sich nicht anlegen. Lässt sich in den Ordner schreiben, und ist dort noch Platz? Im Log des Containers steht mehr.',
    ],
  ] as const)('puts %s %s at the folder field', async (status, code, text) => {
    vi.mocked(addTarget).mockRejectedValue(new ApiFailure(status, code));
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await chooseZiel();
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(screen.getByLabelText('Ordner')).toHaveAccessibleDescription(text);
  });

  it('puts a refused name at the name field', async () => {
    const failure = new ApiFailure(409, 'name_taken');
    vi.mocked(addTarget).mockRejectedValue(failure);
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await chooseZiel();
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Den Namen gibt es schon.');
    expect(screen.getByLabelText('Name')).toHaveAccessibleDescription('Den Namen gibt es schon.');
    expect(screen.getByLabelText('Ordner')).not.toHaveAccessibleDescription();
  });

  it('explains any other failure above the button', async () => {
    vi.mocked(addTarget).mockRejectedValue(new ApiFailure(0, 'network'));
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await chooseZiel();
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    expect(screen.getByLabelText('Name')).not.toHaveAccessibleDescription();
    expect(screen.getByLabelText('Ordner')).not.toHaveAccessibleDescription();
  });

  it('needs a folder before it sends', async () => {
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await submit();
    expect(addTarget).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Wähle zuerst einen Ordner.');
    expect(screen.getByLabelText('Ordner')).toHaveAccessibleDescription('Wähle zuerst einen Ordner.');
    // Choosing one takes the note away.
    await chooseZiel();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows that it works while the target is set up, and nothing can be changed meanwhile', async () => {
    let finish: (target: TargetView) => void = () => undefined;
    vi.mocked(addTarget).mockReturnValue(
      new Promise<TargetView>((resolve) => {
        finish = resolve;
      }),
    );
    const onAdded = vi.fn();
    render(<TargetForm onAdded={onAdded} submitLabel="Ziel anlegen" />);
    await chooseZiel();
    await submit();
    const busy = screen.getByRole('button', { name: 'Ziel wird angelegt …' });
    expect(busy).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Ziel anlegen' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Ordner wählen' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Name'), 'x');
    expect(screen.getByLabelText('Name')).toHaveValue('Lokale Platte');
    finish(added);
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(added));
    expect(addTarget).toHaveBeenCalledTimes(1);
  });

  // Setting up the encryption takes several seconds even on a fast machine: the wait is named, not only shown.
  it('says while the target is set up why that takes a while, and no longer afterwards', async () => {
    const HINT = 'Das dauert meist weniger als eine Minute. Die App richtet gerade die Verschlüsselung für dieses Ziel ein.';
    let finish: (target: TargetView) => void = () => undefined;
    vi.mocked(addTarget).mockReturnValue(
      new Promise<TargetView>((resolve) => {
        finish = resolve;
      }),
    );
    const onAdded = vi.fn();
    render(<TargetForm onAdded={onAdded} submitLabel="Ziel anlegen" />);
    await chooseZiel();
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    await submit();
    // Read out by a screen reader when it appears.
    expect(screen.getByText(HINT)).toHaveAttribute('role', 'status');
    finish(added);
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(added));
    await waitFor(() => expect(screen.queryByText(HINT)).not.toBeInTheDocument());
  });

  it('stays busy until the caller has taken the new target, and locked after that', async () => {
    let done: () => void = () => undefined;
    const onAdded = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          done = resolve;
        }),
    );
    render(<TargetForm onAdded={onAdded} submitLabel="Ziel anlegen" />);
    await chooseZiel();
    await submit();
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Ziel wird angelegt …' })).toBeDisabled();
    done();
    // The target exists: sending again would make a second one.
    const button = await screen.findByRole('button', { name: 'Ziel anlegen' });
    expect(button).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Ordner wählen' })).toBeDisabled();
    expect(screen.getByLabelText('Name')).toHaveAttribute('readonly');
    await userEvent.click(button);
    expect(addTarget).toHaveBeenCalledTimes(1);
  });

  it('opens the folder dialog at the folder shown, from where Tab leads into the list', async () => {
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    expect(within(folderDialog()).getByText('Server')).toHaveFocus();
    await within(folderDialog()).findByRole('button', { name: 'disk2' });
    await userEvent.tab();
    expect(within(folderDialog()).getByRole('button', { name: 'disk2' })).toHaveFocus();
    // Closing still returns focus to the button that opened it.
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Ordner wählen' })).toHaveFocus();
  });

  it('loads the session again when the server says it has ended', async () => {
    vi.mocked(addTarget).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await chooseZiel();
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Du bist nicht mehr angemeldet.');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('does not load the session again for other failures', async () => {
    vi.mocked(addTarget).mockRejectedValue(new ApiFailure(409, 'target_not_empty'));
    render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    await chooseZiel();
    await submit();
    await screen.findByRole('alert');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('sends nothing by itself: the form has no action', () => {
    const { container } = render(<TargetForm onAdded={() => undefined} submitLabel="Ziel anlegen" />);
    const form = container.querySelector('form');
    expect(form).not.toBeNull();
    expect(form).not.toHaveAttribute('action');
    expect(form).not.toHaveAttribute('method');
  });
});

describe('TargetForm in the mode connect (Etappe 7)', () => {
  it('mode connect has no Verbindung testen, a secret field with autocomplete off and Backup öffnen, and hands over the input instead of adding', async () => {
    const open = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockResolvedValue(true);
    const onAdded = vi.fn();
    vi.mocked(browse).mockImplementation(async (_root, path) => (path === undefined ? dataRoot : ziel));
    render(
      <ConnectHarness open={open}>
        {(connect) => <TargetForm submitLabel={t.connect.open} connect={connect} note="Notiz" onAdded={onAdded} />}
      </ConnectHarness>,
    );
    expect(screen.queryByRole('button', { name: 'Verbindung testen' })).not.toBeInTheDocument();
    // „Der Ordner muss leer sein" would be wrong where a backup is opened; the note of the defaults has no place either.
    expect(screen.queryByText(t.targetForm.folderHint)).not.toBeInTheDocument();
    // In its place: which folder to choose here.
    expect(screen.getByText('Wähle den Ordner, in dem dein Backup liegt.')).toBeInTheDocument();
    expect(screen.queryByText('Notiz')).not.toBeInTheDocument();
    const secret = screen.getByLabelText(t.connect.secretLabel);
    expect(secret).toHaveAttribute('type', 'password');
    expect(secret).toHaveAttribute('autocomplete', 'off');
    expect(secret).toHaveValue('');
    expect(screen.getByText(t.connect.secretHint)).toBeInTheDocument();
    await chooseZiel();
    await userEvent.type(secret, 'ein-geheimnis');
    await userEvent.click(screen.getByRole('button', { name: 'Backup öffnen' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith({ name: 'Lokale Platte', location: '/mnt/ziel' }));
    // Nothing was added; the form is not locked, so another try is possible.
    expect(addTarget).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Backup öffnen' })).toBeEnabled());
  });

  it('shows what the page refused as a sentence above the button and stays open', async () => {
    const open = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockRejectedValue(new ApiFailure(409, 'target_not_empty'));
    vi.mocked(browse).mockImplementation(async (_root, path) => (path === undefined ? dataRoot : ziel));
    render(
      <ConnectHarness open={open}>{(connect) => <TargetForm submitLabel={t.connect.open} connect={connect} onAdded={vi.fn()} />}</ConnectHarness>,
    );
    await chooseZiel();
    await userEvent.type(screen.getByLabelText(t.connect.secretLabel), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Backup öffnen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(errorText('target_not_empty'));
    expect(screen.getByRole('button', { name: 'Backup öffnen' })).toBeEnabled();
  });

  it('shows the sentence of the secret under its field', () => {
    render(
      <ConnectHarness open={vi.fn()} secretError="Falsch.">
        {(connect) => <TargetForm submitLabel={t.connect.open} connect={connect} onAdded={vi.fn()} />}
      </ConnectHarness>,
    );
    const secret = screen.getByLabelText(t.connect.secretLabel);
    expect(secret).toHaveAccessibleDescription(`${t.connect.secretHint} Falsch.`);
    expect(secret).toBeInvalid();
  });
});
