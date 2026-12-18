import type { TargetView } from '@api';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, addRemoteTarget, testConnection } from '../api.ts';
import type { ConnectTargetInput } from '../api.ts';
import { t } from '../strings.ts';
import { ConnectHarness } from '../test/connect-harness.tsx';
import { targetExtras } from '../test/overview-fixture.ts';
import { RemoteTargetForm, suggestedLimit } from './RemoteTargetForm.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  addRemoteTarget: vi.fn(),
  testConnection: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const onAdded = vi.fn();
const onDone = vi.fn();

const PASSWORD = 'geheimes-unterkonto-passwort';

function target(partial: Partial<TargetView> = {}): TargetView {
  return {
    id: 'x',
    name: 'Storage Box',
    kind: 'storagebox',
    lastPrunedAt: null,
    usedBytes: null,
    freeBytes: null,
    totalBytes: null,
    reachable: true,
    inUse: false,
    ...targetExtras('u123456.your-storagebox.de/unraid-backup'),
    takesUploadLimit: true,
    ...partial,
  };
}

function open(kind: 'storagebox' | 'sftp' = 'storagebox', targets: TargetView[] = [], note?: string) {
  return render(
    <main>
      <RemoteTargetForm kind={kind} targets={targets} note={note} onAdded={onAdded} onDone={onDone} />
    </main>,
  );
}

const field = (label: string) => screen.getByLabelText(label);
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));

/** The fields a storage box needs, as the owner types them. */
async function fillBox() {
  await userEvent.type(field('Adresse der Storage Box'), 'u123456.your-storagebox.de');
  await userEvent.type(field('Passwort'), PASSWORD);
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RemoteTargetForm', () => {
  it('has the fields of a storage box, with the port under \u201eErweitert"', () => {
    open('storagebox');
    expect(field('Name')).toHaveValue('Storage Box');
    expect(field('Adresse der Storage Box')).toHaveValue('');
    expect(field('Benutzer')).toHaveValue('');
    expect(field('Passwort')).toHaveAttribute('type', 'password');
    // As the other secret fields: the browser does not fill in a saved password of another site.
    expect(field('Passwort')).toHaveAttribute('autocomplete', 'new-password');
    expect(screen.getByRole('radio', { name: 'Mit Schlüssel (empfohlen)' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Mit Passwort' })).not.toBeChecked();
    expect(field('Ordner auf der Box')).toHaveValue('unraid-backup');
    expect(field('Port')).toHaveValue('23');
    expect(field('Port').closest('details')).not.toBeNull();
    expect(screen.getByText('Erweitert')).toBeInTheDocument();
    expect(screen.getByText(/Lege für die App ein eigenes Unterkonto an/)).toBeInTheDocument();
    expect(screen.getByText(/\u201eSSH-Unterstützung\u201c und \u201eExterne Erreichbarkeit\u201c einschalten/)).toBeInTheDocument();
  });

  it('has the fields of an SFTP server, with the port in plain sight', () => {
    open('sftp');
    expect(field('Name')).toHaveValue('SFTP');
    expect(field('Adresse')).toHaveValue('');
    expect(field('Port')).toHaveValue('22');
    expect(field('Port').closest('details')).toBeNull();
    expect(field('Ordner')).toHaveValue('unraid-backup');
    expect(screen.queryByText(/Lege für die App ein eigenes Unterkonto an/)).not.toBeInTheDocument();
    // The sentence on the sub-account's password is the Storage Box's.
    expect(screen.queryByText(/Schreib dir das Passwort des Unterkontos auf/)).not.toBeInTheDocument();
  });

  it('says what to write down about the password at a storage box, while the login is by key', async () => {
    open('storagebox');
    const note =
      'Schreib dir das Passwort des Unterkontos auf. Die App braucht es nur jetzt; sie meldet sich danach mit ihrem Schlüssel an. Um ohne diesen Server an deine Backups zu kommen, brauchst du es wieder; in der Hetzner-Konsole kannst du es auch neu setzen.';
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(field('Passwort')).toHaveAccessibleDescription(note);
    // With the password as the login the sentence would not be true.
    await userEvent.click(screen.getByRole('radio', { name: 'Mit Passwort' }));
    expect(screen.queryByText(note)).not.toBeInTheDocument();
  });

  it('fills the user from the address of a storage box until the owner changes it', async () => {
    open('storagebox');
    await userEvent.type(field('Adresse der Storage Box'), 'u123456-sub1.your-storagebox.de');
    expect(field('Benutzer')).toHaveValue('u123456-sub1');
    await userEvent.clear(field('Adresse der Storage Box'));
    expect(field('Benutzer')).toHaveValue('');
    await userEvent.type(field('Adresse der Storage Box'), 'u999.your-storagebox.de');
    expect(field('Benutzer')).toHaveValue('u999');
    // Once the owner typed in the field, it keeps his text.
    await userEvent.clear(field('Benutzer'));
    await userEvent.type(field('Benutzer'), 'anderer');
    await userEvent.clear(field('Adresse der Storage Box'));
    await userEvent.type(field('Adresse der Storage Box'), 'u123456.your-storagebox.de');
    expect(field('Benutzer')).toHaveValue('anderer');
  });

  it('does not guess a user for an SFTP server', async () => {
    open('sftp');
    await userEvent.type(field('Adresse'), 'u123456.your-storagebox.de');
    expect(field('Benutzer')).toHaveValue('');
  });

  it('suggests 10 for the first target over the internet, else the limit of the newest', () => {
    const view = open('storagebox', [target({ id: 'house', kind: 'local', takesUploadLimit: false, uploadLimitMbit: null })]);
    expect(field('Hochladen höchstens')).toHaveValue('10');
    view.unmount();

    open('sftp', [
      target({ id: 'old', createdAt: '2026-01-01T00:00:00.000Z', uploadLimitMbit: 50 }),
      target({ id: 'new', createdAt: '2026-06-01T00:00:00.000Z', uploadLimitMbit: 20 }),
      target({ id: 'house', kind: 'local', takesUploadLimit: false, createdAt: '2026-09-01T00:00:00.000Z', uploadLimitMbit: null }),
    ]);
    expect(field('Hochladen höchstens')).toHaveValue('20');
  });

  it('suggests an empty field when the newest target has no limit', () => {
    expect(
      suggestedLimit([
        target({ id: 'old', createdAt: '2026-01-01T00:00:00.000Z', uploadLimitMbit: 50 }),
        target({ id: 'new', createdAt: '2026-06-01T00:00:00.000Z', uploadLimitMbit: null }),
      ]),
    ).toBe('');
  });

  it('keeps what the owner typed in the limit when the targets arrive later', async () => {
    const view = open('storagebox', []);
    await userEvent.clear(field('Hochladen höchstens'));
    await userEvent.type(field('Hochladen höchstens'), '5');
    view.rerender(
      <main>
        <RemoteTargetForm kind="storagebox" targets={[target({ uploadLimitMbit: 20 })]} onAdded={onAdded} onDone={onDone} />
      </main>,
    );
    expect(field('Hochladen höchstens')).toHaveValue('5');
  });

  it('shows the test result in words and sends what is typed, with no name needed', async () => {
    vi.mocked(testConnection).mockResolvedValue({ folder: 'new', freeBytes: 8.2e11, totalBytes: 1e12 });
    open('storagebox');
    await fillBox();
    await userEvent.clear(field('Name'));
    await press('Verbindung testen');
    expect(testConnection).toHaveBeenCalledExactlyOnceWith({
      kind: 'storagebox',
      host: 'u123456.your-storagebox.de',
      port: 23,
      user: 'u123456',
      path: 'unraid-backup',
      auth: 'key',
      password: PASSWORD,
      uploadLimitMbit: 10,
    });
    expect(await screen.findByText('Verbunden. 1 TB, davon 820 GB frei.')).toBeInTheDocument();
    expect(addRemoteTarget).not.toHaveBeenCalled();
  });

  it('says that the server names no space', async () => {
    vi.mocked(testConnection).mockResolvedValue({ folder: 'empty', freeBytes: null, totalBytes: null });
    open('sftp');
    await userEvent.type(field('Adresse'), 'sftp.example.org');
    await userEvent.type(field('Benutzer'), 'sicherung');
    await userEvent.type(field('Passwort'), PASSWORD);
    await press('Verbindung testen');
    expect(await screen.findByText('Verbunden. Freien Platz meldet der Server nicht.')).toBeInTheDocument();
  });

  it('says why the connection failed', async () => {
    vi.mocked(testConnection).mockRejectedValue(new ApiFailure(502, 'remote_unreachable'));
    open('storagebox');
    await fillBox();
    await press('Verbindung testen');
    expect(await screen.findByText(/^Der Server ist nicht erreichbar\. Prüf Adresse und Port/)).toBeInTheDocument();
  });

  it('locks \u201eVerbindung testen" while the test runs', async () => {
    let answer: (value: { folder: 'new'; freeBytes: null; totalBytes: null }) => void = () => undefined;
    vi.mocked(testConnection).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    open('storagebox');
    await fillBox();
    await press('Verbindung testen');
    expect(screen.getByText('Verbindung wird geprüft …')).toBeInTheDocument();
    // Locked the way the app does it: the button keeps focus.
    expect(screen.getByRole('button', { name: 'Verbindung testen' })).toHaveAttribute('aria-disabled', 'true');
    await press('Verbindung testen');
    expect(testConnection).toHaveBeenCalledTimes(1);
    await act(async () => answer({ folder: 'new', freeBytes: null, totalBytes: null }));
    expect(testConnection).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Verbindung testen' })).not.toHaveAttribute('aria-disabled');
  });

  it('tests without any request while a field is empty, and says which', async () => {
    open('storagebox');
    await press('Verbindung testen');
    expect(await screen.findByText('Gib die Adresse ein.')).toBeInTheDocument();
    expect(screen.getByText('Gib den Benutzer ein.')).toBeInTheDocument();
    expect(screen.getByText('Gib das Passwort ein.')).toBeInTheDocument();
    expect(field('Adresse der Storage Box')).toHaveFocus();
    expect(testConnection).not.toHaveBeenCalled();
  });

  it('refuses a limit that is no whole number, and a port that is none', async () => {
    open('sftp');
    await userEvent.type(field('Adresse'), 'sftp.example.org');
    await userEvent.type(field('Benutzer'), 'sicherung');
    await userEvent.type(field('Passwort'), PASSWORD);
    await userEvent.clear(field('Hochladen höchstens'));
    await userEvent.type(field('Hochladen höchstens'), '1.5');
    await userEvent.clear(field('Port'));
    await userEvent.type(field('Port'), '70000');
    await press('Ziel anlegen');
    expect(await screen.findByText('Bitte eine ganze Zahl ab 1 eintragen oder das Feld leer lassen.')).toBeInTheDocument();
    expect(screen.getByText('Der Port ist eine ganze Zahl von 1 bis 65535.')).toBeInTheDocument();
    expect(addRemoteTarget).not.toHaveBeenCalled();
  });

  it('creates the target, hands it over and is done', async () => {
    const created = { ...target({ id: 'new1' }), keyFallback: false };
    vi.mocked(addRemoteTarget).mockResolvedValue(created);
    open('storagebox', [], 'Sichert wie der Gesamtzeitplan (täglich 03:00).');
    expect(screen.getByText('Sichert wie der Gesamtzeitplan (täglich 03:00).')).toBeInTheDocument();
    await fillBox();
    await userEvent.clear(field('Hochladen höchstens'));
    await press('Ziel anlegen');
    expect(addRemoteTarget).toHaveBeenCalledExactlyOnceWith({
      kind: 'storagebox',
      name: 'Storage Box',
      host: 'u123456.your-storagebox.de',
      port: 23,
      user: 'u123456',
      path: 'unraid-backup',
      auth: 'key',
      password: PASSWORD,
      uploadLimitMbit: null,
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(onAdded).toHaveBeenCalledExactlyOnceWith(created);
  });

  it('shows the fallback sentence of the Storage Box after the set-up and waits for \u201eFertig\u201c', async () => {
    vi.mocked(addRemoteTarget).mockResolvedValue({ ...target({ id: 'new1' }), keyFallback: true });
    open('storagebox');
    await fillBox();
    await press('Ziel anlegen');
    expect(
      await screen.findByText(
        'Die Anmeldung mit Schlüssel hat bei deiner Storage Box nicht geklappt. Die App meldet sich mit dem Passwort an.',
      ),
    ).toBeInTheDocument();
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
    // The target exists: the field is empty, and nothing asks for the password again.
    expect(field('Passwort')).toHaveValue('');
    expect(screen.queryByText(/noch einmal ein/)).not.toBeInTheDocument();
    // Made once: the form cannot make a second target; focus moved to the button that took its place.
    expect(screen.queryByRole('button', { name: 'Ziel anlegen' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Fertig' })).toHaveFocus();
    await press('Fertig');
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(addRemoteTarget).toHaveBeenCalledTimes(1);
  });

  it('shows the fallback sentence of an SFTP server, which does not name the Storage Box', async () => {
    vi.mocked(addRemoteTarget).mockResolvedValue({ ...target({ id: 'new1', kind: 'sftp' }), keyFallback: true });
    open('sftp');
    await userEvent.type(field('Adresse'), 'sftp.example.org');
    await userEvent.type(field('Benutzer'), 'sicherung');
    await userEvent.type(field('Passwort'), PASSWORD);
    await press('Ziel anlegen');
    expect(
      await screen.findByText(
        'Die Anmeldung mit Schlüssel hat bei deinem Server nicht geklappt. Die App meldet sich mit dem Passwort an.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Storage Box nicht geklappt/)).not.toBeInTheDocument();
  });

  it('never puts the password into the page after sending', async () => {
    vi.mocked(addRemoteTarget).mockResolvedValue({ ...target({ id: 'new1' }), keyFallback: true });
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    const warn = vi.spyOn(console, 'warn');
    open('storagebox');
    await fillBox();
    await press('Ziel anlegen');
    await screen.findByText(/Die Anmeldung mit Schlüssel hat bei deiner Storage Box nicht geklappt/);
    expect(field('Passwort')).toHaveValue('');
    expect(document.body.textContent).not.toContain(PASSWORD);
    expect((document.body.innerHTML.match(new RegExp(PASSWORD, 'g')) ?? []).length).toBe(0);
    for (const input of document.querySelectorAll('input')) expect(input.value).not.toContain(PASSWORD);
    expect(JSON.stringify([log.mock.calls, error.mock.calls, warn.mock.calls])).not.toContain(PASSWORD);
    expect(JSON.stringify({ ...localStorage })).not.toContain(PASSWORD);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(PASSWORD);
  });

  it('keeps the password after a test, so one typing serves the test and the set-up', async () => {
    vi.mocked(testConnection).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    vi.mocked(addRemoteTarget).mockResolvedValue({ ...target({ id: 'n' }), keyFallback: false });
    open('storagebox');
    await fillBox();
    await press('Verbindung testen');
    await screen.findByText('Verbunden. Freien Platz meldet der Server nicht.');
    expect(field('Passwort')).toHaveValue(PASSWORD);
    expect(screen.queryByText(/Aus dem Formular ist das Passwort gelöscht/)).not.toBeInTheDocument();
    await press('Ziel anlegen');
    await waitFor(() => expect(addRemoteTarget).toHaveBeenCalledWith(expect.objectContaining({ password: PASSWORD })));
  });

  it('takes the result of the test back when a field changes', async () => {
    vi.mocked(testConnection).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    open('storagebox');
    await fillBox();
    await press('Verbindung testen');
    await screen.findByText('Verbunden. Freien Platz meldet der Server nicht.');
    await userEvent.type(field('Ordner auf der Box'), 'x');
    expect(screen.queryByText('Verbunden. Freien Platz meldet der Server nicht.')).not.toBeInTheDocument();
  });

  it('keeps the password after a refusal, with the rest, and shows the error at the folder', async () => {
    vi.mocked(addRemoteTarget).mockRejectedValue(
      Object.assign(new ApiFailure(409, 'target_not_empty'), { field: 'path' }),
    );
    open('storagebox');
    await fillBox();
    await press('Ziel anlegen');
    expect(await screen.findByText(/^Der Ordner ist nicht leer/)).toBeInTheDocument();
    expect(field('Passwort')).toHaveValue(PASSWORD);
    expect(field('Adresse der Storage Box')).toHaveValue('u123456.your-storagebox.de');
    expect(field('Ordner auf der Box')).toHaveFocus();
    expect(field('Ordner auf der Box')).toHaveAccessibleDescription(/^Der Ordner ist nicht leer/);
    expect(onAdded).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Ziel anlegen' })).not.toHaveAttribute('aria-disabled');
  });

  it('puts the default back into an empty folder and an empty port, and sends what the fields show', async () => {
    vi.mocked(addRemoteTarget).mockResolvedValue({ ...target({ id: 'n' }), keyFallback: false });
    open('sftp');
    await userEvent.type(field('Adresse'), 'sftp.example.org');
    await userEvent.type(field('Benutzer'), 'sicherung');
    await userEvent.type(field('Passwort'), PASSWORD);
    await userEvent.clear(field('Ordner'));
    await userEvent.clear(field('Port'));
    await press('Ziel anlegen');
    await waitFor(() => expect(addRemoteTarget).toHaveBeenCalledTimes(1));
    expect(addRemoteTarget).toHaveBeenCalledWith(expect.objectContaining({ port: 22, path: 'unraid-backup' }));
    expect(field('Ordner')).toHaveValue('unraid-backup');
    expect(field('Port')).toHaveValue('22');
  });

  it('says to write the password down at a storage box with the login by password too', async () => {
    open('storagebox');
    await userEvent.click(screen.getByRole('radio', { name: 'Mit Passwort' }));
    expect(
      screen.getByText(
        'Die App speichert das Passwort des Unterkontos und meldet sich damit an. Schreib es dir trotzdem auf: Um ohne diesen Server an deine Backups zu kommen, brauchst du es wieder. Setzt du es in der Hetzner-Konsole neu, trag es danach unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.',
      ),
    ).toBeInTheDocument();
  });

  it('says the sentence about the new target above both buttons', () => {
    open('storagebox', [], 'Sichert wie der Gesamtzeitplan.');
    const note = screen.getByText('Sichert wie der Gesamtzeitplan.');
    const test = screen.getByRole('button', { name: 'Verbindung testen' });
    expect(note.compareDocumentPosition(test) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('tells the owner when the target is being made, and locks the button with aria-disabled', async () => {
    const onBusy = vi.fn();
    let finish: (value: TargetView & { keyFallback: boolean }) => void = () => undefined;
    vi.mocked(addRemoteTarget).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(
      <main>
        <RemoteTargetForm kind="storagebox" targets={[]} onAdded={onAdded} onDone={onDone} onBusy={onBusy} />
      </main>,
    );
    await fillBox();
    await press('Ziel anlegen');
    await waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(true));
    expect(screen.getByRole('button', { name: 'Ziel wird angelegt …' })).toHaveAttribute('aria-disabled', 'true');
    await act(async () => finish({ ...target({ id: 'n' }), keyFallback: false }));
    expect(onBusy).toHaveBeenLastCalledWith(false);
  });

  it('lets go of the busy lock when the form goes while the request still runs', async () => {
    const onBusy = vi.fn();
    vi.mocked(addRemoteTarget).mockReturnValue(new Promise(() => undefined));
    const view = render(
      <main>
        <RemoteTargetForm kind="storagebox" targets={[]} onAdded={onAdded} onDone={onDone} onBusy={onBusy} />
      </main>,
    );
    await fillBox();
    await press('Ziel anlegen');
    await waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(true));
    view.unmount();
    expect(onBusy).toHaveBeenLastCalledWith(false);
  });

  it('says an error without a field above the button', async () => {
    vi.mocked(addRemoteTarget).mockRejectedValue(new ApiFailure(502, 'remote_unreachable'));
    open('storagebox');
    await fillBox();
    await press('Ziel anlegen');
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Der Server ist nicht erreichbar/);
  });

  it('loads the session again when it has ended', async () => {
    vi.mocked(addRemoteTarget).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    open('storagebox');
    await fillBox();
    await press('Ziel anlegen');
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('refuses a missing name only for \u201eZiel anlegen"', async () => {
    open('storagebox');
    await fillBox();
    await userEvent.clear(field('Name'));
    await press('Ziel anlegen');
    expect(await screen.findByText('Gib dem Ziel einen Namen.')).toBeInTheDocument();
    expect(field('Name')).toHaveFocus();
    expect(addRemoteTarget).not.toHaveBeenCalled();
  });

  it('sends the login with the password when it is chosen', async () => {
    vi.mocked(addRemoteTarget).mockResolvedValue({ ...target(), keyFallback: false });
    open('sftp');
    await userEvent.type(field('Adresse'), 'sftp.example.org');
    await userEvent.type(field('Benutzer'), 'sicherung');
    await userEvent.type(field('Passwort'), PASSWORD);
    await userEvent.click(screen.getByRole('radio', { name: 'Mit Passwort' }));
    await press('Ziel anlegen');
    await waitFor(() => expect(addRemoteTarget).toHaveBeenCalledTimes(1));
    expect(addRemoteTarget).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sftp', port: 22, auth: 'password', host: 'sftp.example.org' }));
  });
});

describe('RemoteTargetForm in the mode connect (Etappe 7)', () => {
  it('has no Verbindung testen and no note, asks for the secret and hands over the input instead of adding', async () => {
    const connectOpen = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockResolvedValue(true);
    render(
      <main>
        <ConnectHarness open={connectOpen}>
          {(connect) => (
            <RemoteTargetForm kind="storagebox" targets={[]} note="Notiz" connect={connect} onAdded={onAdded} onDone={onDone} />
          )}
        </ConnectHarness>
      </main>,
    );
    expect(screen.queryByRole('button', { name: 'Verbindung testen' })).not.toBeInTheDocument();
    expect(screen.queryByText('Notiz')).not.toBeInTheDocument();
    await fillBox();
    await userEvent.type(screen.getByLabelText(t.connect.secretLabel), 'geheimnis');
    await press('Backup öffnen');
    await waitFor(() => expect(connectOpen).toHaveBeenCalledTimes(1));
    expect(connectOpen.mock.calls[0]![0]).toMatchObject({ kind: 'storagebox', host: 'u123456.your-storagebox.de', password: PASSWORD, name: 'Storage Box' });
    expect(addRemoteTarget).not.toHaveBeenCalled();
    expect(testConnection).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it.each(['storagebox', 'sftp'] as const)(
    'promises no key (%s): no choice of the login, the note of the kept password, and the login by password',
    async (kind) => {
      const connectOpen = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockResolvedValue(true);
      render(
        <main>
          <ConnectHarness open={connectOpen}>
            {(connect) => <RemoteTargetForm kind={kind} targets={[]} connect={connect} onAdded={onAdded} onDone={onDone} />}
          </ConnectHarness>
        </main>,
      );
      expect(screen.queryByRole('radiogroup', { name: t.remoteForm.auth })).not.toBeInTheDocument();
      expect(screen.queryByRole('radio', { name: t.remoteForm.authKey })).not.toBeInTheDocument();
      expect(screen.queryByRole('radio', { name: t.remoteForm.authPassword })).not.toBeInTheDocument();
      expect(screen.queryByText(t.remoteForm.passwordNote)).not.toBeInTheDocument();
      if (kind === 'storagebox') {
        expect(screen.getByText(t.remoteForm.passwordNoteSaved)).toBeInTheDocument();
        await fillBox();
      } else {
        await userEvent.type(field('Adresse'), 'sftp.example.org');
        await userEvent.type(field('Benutzer'), 'sicherung');
        await userEvent.type(field('Passwort'), PASSWORD);
      }
      await userEvent.type(screen.getByLabelText(t.connect.secretLabel), 'geheimnis');
      await press('Backup öffnen');
      await waitFor(() => expect(connectOpen).toHaveBeenCalledTimes(1));
      expect(connectOpen.mock.calls[0]![0]).toMatchObject({ kind, auth: 'password' });
    },
  );
});
