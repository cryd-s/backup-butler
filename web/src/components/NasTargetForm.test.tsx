import type { TargetView } from '@api';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, addKindTarget, testKindTarget } from '../api.ts';
import type { ConnectTargetInput } from '../api.ts';
import { ConnectHarness } from '../test/connect-harness.tsx';
import { t } from '../strings.ts';
import { targetExtras } from '../test/overview-fixture.ts';
import { NasTargetForm, offered } from './NasTargetForm.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  addKindTarget: vi.fn(),
  testKindTarget: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const onAdded = vi.fn();
const onDone = vi.fn();
const onBusy = vi.fn();

/** Long and invented, with a space at either end, quotes, #, = , a backslash and umlauts: sent exactly as typed. */
const PASSWORD = ' Ein "erfundenes" Pass#wort = \\ mit Ümläuten ';

function nas(partial: Partial<TargetView> = {}): TargetView {
  return {
    id: 'n1',
    name: 'NAS',
    kind: 'nas',
    lastPrunedAt: null,
    usedBytes: null,
    freeBytes: 1.2e12,
    totalBytes: 4e12,
    reachable: true,
    inUse: false,
    ...targetExtras('\\\\nas.fritz.box\\backup\\unraid-backup'),
    takesUploadLimit: false,
    ...partial,
  };
}

function open(note?: string) {
  return render(
    <main>
      <NasTargetForm targets={[]} note={note} onAdded={onAdded} onDone={onDone} onBusy={onBusy} />
    </main>,
  );
}

/** A refusal of the server that names the field. */
function withField(failure: ApiFailure, name: string): ApiFailure {
  failure.field = name;
  return failure;
}

const field = (label: string) => screen.getByLabelText(label);
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));

/** The fields as the owner types them. */
async function fill() {
  await userEvent.type(field('Adresse'), ' nas.fritz.box ');
  await userEvent.type(field('Freigabe'), 'backup');
  await userEvent.type(field('Benutzer'), 'unraid-app');
  await userEvent.type(field('Passwort'), PASSWORD);
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('NasTargetForm', () => {
  it('is offered', () => {
    expect(offered).toBe(true);
  });

  it('has the fields of the design with their hints, and neither a port nor an upload limit', () => {
    open();
    expect(screen.getByText(/^Die App verbindet sich selbst mit der Windows-Freigabe des Geräts\./)).toBeInTheDocument();
    expect(screen.getByText(/wähle sie stattdessen als „Lokaler Ordner“\.$/)).toBeInTheDocument();
    expect(screen.getByText(/Bietet das Gerät nur NFS, oder ist die Freigabe schon in Unraid eingebunden/)).toBeInTheDocument();
    expect(field('Name')).toHaveValue('NAS');
    expect(field('Adresse')).toHaveValue('');
    expect(field('Adresse')).toHaveAccessibleDescription(
      'Der Name des Geräts im Heimnetz oder seine IP-Adresse. Du kannst auch die ganze Adresse einfügen, zum Beispiel \\\\nas\\backup; die App verteilt sie auf die Felder.',
    );
    expect(field('Freigabe')).toHaveValue('');
    expect(field('Freigabe')).toHaveAccessibleDescription('Der Name des freigegebenen Ordners, wie er im Explorer unter dem Gerät steht.');
    expect(field('Benutzer')).toHaveValue('');
    expect(field('Passwort')).toHaveAttribute('type', 'password');
    expect(field('Passwort')).toHaveAttribute('autocomplete', 'new-password');
    expect(field('Passwort')).toHaveAccessibleDescription(
      'Die App speichert das Passwort auf dem Server und meldet sich damit an. Änderst du es am Gerät, trägst du es auf der Karte des Ziels mit „Zugang ändern“ neu ein.',
    );
    expect(field('Ordner in der Freigabe')).toHaveValue('unraid-backup');
    // H8: no port; a NAS is a target in the house: no upload limit.
    expect(screen.queryByLabelText('Port')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Hochladen höchstens')).not.toBeInTheDocument();
    expect(screen.queryByText('Erweitert')).not.toBeInTheDocument();
  });

  it('tests the connection with what is typed, the password exactly so, and says the space in words', async () => {
    vi.mocked(testKindTarget).mockResolvedValue({ folder: 'new', freeBytes: 1.2e12, totalBytes: 4e12 });
    open();
    await fill();
    await userEvent.clear(field('Name'));
    await press('Verbindung testen');
    expect(testKindTarget).toHaveBeenCalledExactlyOnceWith({
      kind: 'nas', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', password: PASSWORD, path: 'unraid-backup',
    });
    expect(await screen.findByText('Verbunden. 4 TB, davon 1,2 TB frei.')).toBeInTheDocument();
    expect(addKindTarget).not.toHaveBeenCalled();
    // One typing serves the test and the set-up.
    expect(field('Passwort')).toHaveValue(PASSWORD);
  });

  it('says that the device names no space', async () => {
    vi.mocked(testKindTarget).mockResolvedValue({ folder: 'empty', freeBytes: null, totalBytes: null });
    open();
    await fill();
    await press('Verbindung testen');
    expect(await screen.findByText('Verbunden. Freien Platz meldet das Gerät nicht.')).toBeInTheDocument();
  });

  it.each([
    ['nas_unreachable', 'Das Gerät antwortet nicht. Prüf die Adresse und ob es eingeschaltet und im Heimnetz ist.'],
    ['nas_logon_refused', 'Das Gerät hat die Anmeldung abgelehnt. Prüf Benutzer und Passwort.'],
    ['nas_share_missing', 'Diese Freigabe gibt es auf dem Gerät nicht. Prüf ihren Namen; im Explorer steht er unter dem Gerät.'],
    ['nas_not_writable', 'Der Benutzer darf in dieser Freigabe nicht schreiben. Gib ihm am Gerät Schreibrechte für die Freigabe.'],
  ] as const)('says why the connection failed: %s', async (code, sentence) => {
    vi.mocked(testKindTarget).mockRejectedValue(new ApiFailure(409, code));
    open();
    await fill();
    await press('Verbindung testen');
    expect(await screen.findByText(sentence)).toBeInTheDocument();
  });

  it('shows a refusal of the server at „Verbindung testen" under its field, and nothing under the button', async () => {
    vi.mocked(testKindTarget).mockRejectedValue(withField(new ApiFailure(400, 'invalid_input'), 'host'));
    open();
    await fill();
    await press('Verbindung testen');
    expect(await screen.findByText('Gib den Namen des Geräts oder seine IP-Adresse ein.')).toBeInTheDocument();
    expect(field('Adresse')).toHaveAttribute('aria-invalid', 'true');
    expect(field('Adresse')).toHaveFocus();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(screen.queryByText('Bitte prüfe deine Eingaben.')).not.toBeInTheDocument();
  });

  it('locks „Verbindung testen" while the test runs, and takes its result back when a field changes', async () => {
    let answer: (value: { folder: 'new'; freeBytes: null; totalBytes: null }) => void = () => undefined;
    vi.mocked(testKindTarget).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    open();
    await fill();
    await press('Verbindung testen');
    expect(screen.getByText('Verbindung wird geprüft …')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Verbindung testen' })).toHaveAttribute('aria-disabled', 'true');
    await press('Verbindung testen');
    await act(async () => answer({ folder: 'new', freeBytes: null, totalBytes: null }));
    expect(testKindTarget).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Verbunden. Freien Platz meldet das Gerät nicht.')).toBeInTheDocument();
    await userEvent.type(field('Freigabe'), '2');
    expect(screen.queryByText('Verbunden. Freien Platz meldet das Gerät nicht.')).not.toBeInTheDocument();
  });

  it('sends nothing while a field is empty or not possible, and says which under it', async () => {
    open();
    await press('Verbindung testen');
    expect(await screen.findByText('Gib den Namen des Geräts oder seine IP-Adresse ein.')).toBeInTheDocument();
    expect(screen.getByText('Gib den Namen der Freigabe ein, ohne \\ und /.')).toBeInTheDocument();
    expect(screen.getByText('Gib den Benutzer ohne Leerzeichen ein.')).toBeInTheDocument();
    expect(screen.getByText('Gib das Passwort ein.')).toBeInTheDocument();
    expect(field('Adresse')).toHaveFocus();
    expect(field('Freigabe')).toHaveAttribute('aria-invalid', 'true');

    await userEvent.type(field('Adresse'), 'nas');
    await userEvent.type(field('Freigabe'), 'backup\\daten');
    await userEvent.type(field('Benutzer'), 'unraid app');
    await userEvent.type(field('Passwort'), 'x');
    await userEvent.clear(field('Name'));
    await press('Ziel anlegen');
    expect(await screen.findByText('Gib dem Ziel einen Namen.')).toBeInTheDocument();
    expect(screen.getByText('Gib den Namen der Freigabe ein, ohne \\ und /.')).toBeInTheDocument();
    expect(screen.getByText('Gib den Benutzer ohne Leerzeichen ein.')).toBeInTheDocument();
    expect(field('Name')).toHaveFocus();
    expect(testKindTarget).not.toHaveBeenCalled();
    expect(addKindTarget).not.toHaveBeenCalled();
  });

  it('creates the target, hands it over, empties the password and is done', async () => {
    const created = nas({ id: 'neu' });
    vi.mocked(addKindTarget).mockResolvedValue(created);
    open('Sichert wie der Gesamtzeitplan (täglich 03:00).');
    expect(screen.getByText('Sichert wie der Gesamtzeitplan (täglich 03:00).')).toBeInTheDocument();
    await fill();
    await userEvent.clear(field('Ordner in der Freigabe'));
    await userEvent.type(field('Ordner in der Freigabe'), 'server/unraid');
    await press('Ziel anlegen');
    expect(addKindTarget).toHaveBeenCalledExactlyOnceWith({
      kind: 'nas', name: 'NAS', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', password: PASSWORD, path: 'server/unraid',
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(onAdded).toHaveBeenCalledExactlyOnceWith(created);
    expect(field('Passwort')).toHaveValue('');
  });

  it('fills an empty folder with the default', async () => {
    vi.mocked(testKindTarget).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    open();
    await fill();
    await userEvent.clear(field('Ordner in der Freigabe'));
    await press('Verbindung testen');
    expect(testKindTarget).toHaveBeenCalledWith(expect.objectContaining({ path: 'unraid-backup' }));
    expect(field('Ordner in der Freigabe')).toHaveValue('unraid-backup');
  });

  it('locks the form while the target is being made, and says so to its dialog', async () => {
    let answer: (value: TargetView) => void = () => undefined;
    vi.mocked(addKindTarget).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    open();
    await fill();
    await press('Ziel anlegen');
    expect(screen.getByRole('button', { name: 'Ziel wird angelegt …' })).toHaveAttribute('aria-disabled', 'true');
    expect(field('Adresse')).toHaveAttribute('readonly');
    expect(onBusy).toHaveBeenLastCalledWith(true);
    await press('Verbindung testen');
    expect(testKindTarget).not.toHaveBeenCalled();
    await act(async () => answer(nas()));
    expect(onBusy).toHaveBeenLastCalledWith(false);
    expect(addKindTarget).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['host', 'Adresse', 'Gib den Namen des Geräts oder seine IP-Adresse ein.'],
    ['share', 'Freigabe', 'Gib den Namen der Freigabe ein, ohne \\ und /.'],
    ['user', 'Benutzer', 'Gib den Benutzer ohne Leerzeichen ein.'],
    ['password', 'Passwort', 'Gib das Passwort ein.'],
    ['name', 'Name', 'Gib dem Ziel einen Namen.'],
    ['path', 'Ordner in der Freigabe', 'Bitte prüfe deine Eingaben.'],
  ] as const)('shows a refusal of the server at %s under its field', async (fieldName, label, sentence) => {
    vi.mocked(addKindTarget).mockRejectedValue(withField(new ApiFailure(400, 'invalid_input'), fieldName));
    open();
    await fill();
    await press('Ziel anlegen');
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(field(label)).toHaveAttribute('aria-invalid', 'true');
    expect(field(label)).toHaveFocus();
    // The form is open again for a change.
    expect(screen.getByRole('button', { name: 'Ziel anlegen' })).not.toHaveAttribute('aria-disabled');
  });

  it('shows a refusal of the device and a name taken above the button', async () => {
    vi.mocked(addKindTarget).mockRejectedValueOnce(new ApiFailure(409, 'nas_not_writable'));
    open();
    await fill();
    await press('Ziel anlegen');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Der Benutzer darf in dieser Freigabe nicht schreiben. Gib ihm am Gerät Schreibrechte für die Freigabe.',
    );
    expect(onAdded).not.toHaveBeenCalled();
    // The password stays for the next try.
    expect(field('Passwort')).toHaveValue(PASSWORD);
  });

  it('loads the session again when it has ended', async () => {
    vi.mocked(testKindTarget).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    open();
    await fill();
    await press('Verbindung testen');
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('never puts the password into the page, the console or the storage of the browser', async () => {
    vi.mocked(testKindTarget).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    vi.mocked(addKindTarget).mockResolvedValue(nas());
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    const warn = vi.spyOn(console, 'warn');
    open();
    await fill();
    await press('Verbindung testen');
    await screen.findByText('Verbunden. Freien Platz meldet das Gerät nicht.');
    expect(document.body.textContent).not.toContain(PASSWORD.trim());
    await press('Ziel anlegen');
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(document.body.innerHTML).not.toContain('Pass#wort');
    for (const input of document.querySelectorAll('input')) expect(input.value).not.toContain('Pass#wort');
    expect(JSON.stringify([log.mock.calls, error.mock.calls, warn.mock.calls])).not.toContain('Pass#wort');
    expect(JSON.stringify({ ...localStorage })).not.toContain('Pass#wort');
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('Pass#wort');
  });
});

describe('NasTargetForm: Anmeldung (Etappe 10)', () => {
  const GUEST_HINT = t.nasForm.guestHint;
  const group = () => screen.getByRole('radiogroup', { name: 'Anmeldung' });
  const choose = (name: string) => userEvent.click(screen.getByRole('radio', { name }));

  /** Everything but user and password. */
  async function fillDevice() {
    await userEvent.type(field('Adresse'), 'nas.fritz.box');
    await userEvent.type(field('Freigabe'), 'backup');
  }

  it('offers the choice, with the login chosen at first', () => {
    open();
    expect(group()).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Mit Benutzer und Passwort' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Ohne Anmeldung' })).not.toBeChecked();
    expect(screen.queryByText(GUEST_HINT)).not.toBeInTheDocument();
  });

  it('takes user and password away for a guest, shows the hint, and sends guest: true without user and password', async () => {
    vi.mocked(testKindTarget).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    vi.mocked(addKindTarget).mockResolvedValue(nas());
    open();
    await fillDevice();
    // A password typed before the switch never goes into a request of a guest.
    await userEvent.type(field('Benutzer'), 'unraid-app');
    await userEvent.type(field('Passwort'), PASSWORD);
    await choose('Ohne Anmeldung');
    expect(screen.queryByLabelText('Benutzer')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Passwort')).not.toBeInTheDocument();
    expect(screen.getByText(GUEST_HINT)).toBeInTheDocument();
    // The radiogroup is described by the hint, which sits inside the group „Anmeldung“.
    const group = screen.getByRole('radiogroup');
    expect(group.getAttribute('aria-describedby')).toBe(screen.getByText(GUEST_HINT).id);
    expect(screen.getByText(GUEST_HINT).id).not.toBe('');

    await press('Verbindung testen');
    expect(testKindTarget).toHaveBeenCalledExactlyOnceWith({ kind: 'nas', host: 'nas.fritz.box', share: 'backup', guest: true, path: 'unraid-backup' });
    await press('Ziel anlegen');
    expect(addKindTarget).toHaveBeenCalledExactlyOnceWith({
      kind: 'nas', name: 'NAS', host: 'nas.fritz.box', share: 'backup', guest: true, path: 'unraid-backup',
    });
    const sent = [...vi.mocked(testKindTarget).mock.calls, ...vi.mocked(addKindTarget).mock.calls].map((call) => Object.keys(call[0]));
    for (const keys of sent) {
      expect(keys).not.toContain('user');
      expect(keys).not.toContain('password');
    }
  });

  it('does not ask for user and password of a guest', async () => {
    open();
    await fillDevice();
    await choose('Ohne Anmeldung');
    await press('Verbindung testen');
    expect(testKindTarget).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(t.nasForm.errors.user)).not.toBeInTheDocument();
    expect(screen.queryByText(t.nasForm.errors.password)).not.toBeInTheDocument();
  });

  it('shows the typed user again when the owner goes back, and sends no guest', async () => {
    vi.mocked(testKindTarget).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    open();
    await fill();
    await choose('Ohne Anmeldung');
    await choose('Mit Benutzer und Passwort');
    expect(field('Benutzer')).toHaveValue('unraid-app');
    expect(field('Passwort')).toHaveValue(PASSWORD);
    expect(screen.queryByText(GUEST_HINT)).not.toBeInTheDocument();
    await press('Verbindung testen');
    expect(testKindTarget).toHaveBeenCalledExactlyOnceWith({
      kind: 'nas', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', password: PASSWORD, path: 'unraid-backup',
    });
  });

  it('takes the test result back when the choice changes, and the reasons under user and password', async () => {
    vi.mocked(testKindTarget).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    open();
    await fillDevice();
    await press('Verbindung testen');
    expect(await screen.findByText(t.nasForm.errors.user)).toBeInTheDocument();
    await choose('Ohne Anmeldung');
    expect(screen.queryByText(t.nasForm.errors.user)).not.toBeInTheDocument();
    await press('Verbindung testen');
    expect(await screen.findByText('Verbunden. Freien Platz meldet das Gerät nicht.')).toBeInTheDocument();
    await choose('Mit Benutzer und Passwort');
    expect(screen.queryByText('Verbunden. Freien Platz meldet das Gerät nicht.')).not.toBeInTheDocument();
    expect(screen.queryByText(t.nasForm.errors.user)).not.toBeInTheDocument();
  });

  it('passes guest: true to connect.open in the connect mode', async () => {
    const connectOpen = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockResolvedValue(true);
    render(
      <main>
        <ConnectHarness open={connectOpen}>
          {(connect) => <NasTargetForm targets={[]} connect={connect} onAdded={onAdded} onDone={onDone} onBusy={onBusy} />}
        </ConnectHarness>
      </main>,
    );
    await fillDevice();
    await choose('Ohne Anmeldung');
    await userEvent.type(screen.getByLabelText(t.connect.secretLabel), 'geheimnis');
    await press('Backup öffnen');
    await waitFor(() => expect(connectOpen).toHaveBeenCalledTimes(1));
    expect(connectOpen).toHaveBeenCalledWith({ kind: 'nas', host: 'nas.fritz.box', share: 'backup', guest: true, path: 'unraid-backup', name: 'NAS' });
  });
});

describe('NasTargetForm: the whole address (Etappe 10)', () => {
  it('spreads a whole address over the fields when the field is left, and replaces a share typed before', async () => {
    open();
    await userEvent.type(field('Freigabe'), 'alt');
    await userEvent.type(field('Adresse'), '\\\\192.168.1.20\\backup\\unraid\\alt');
    await userEvent.tab();
    expect(field('Adresse')).toHaveValue('192.168.1.20');
    expect(field('Freigabe')).toHaveValue('backup');
    expect(field('Ordner in der Freigabe')).toHaveValue('unraid/alt');
  });

  it('leaves the folder as it is when the address has none, and does not touch a device alone', async () => {
    open();
    await userEvent.clear(field('Ordner in der Freigabe'));
    await userEvent.type(field('Ordner in der Freigabe'), 'mein-ordner');
    await userEvent.type(field('Adresse'), '\\\\nas\\backup\\');
    await userEvent.tab();
    expect(field('Adresse')).toHaveValue('nas');
    expect(field('Freigabe')).toHaveValue('backup');
    expect(field('Ordner in der Freigabe')).toHaveValue('mein-ordner');

    await userEvent.clear(field('Adresse'));
    await userEvent.type(field('Adresse'), '\\\\anderes');
    await userEvent.tab();
    expect(field('Adresse')).toHaveValue('\\\\anderes');
    expect(field('Freigabe')).toHaveValue('backup');
  });

  it('sends the spread values when sent with Enter, without leaving the field', async () => {
    vi.mocked(addKindTarget).mockResolvedValue(nas());
    open();
    await userEvent.type(field('Benutzer'), 'unraid-app');
    await userEvent.type(field('Passwort'), 'geheim');
    await userEvent.type(field('Adresse'), '\\\\nas\\backup\\server\\unraid{enter}');
    await waitFor(() => expect(addKindTarget).toHaveBeenCalledTimes(1));
    expect(addKindTarget).toHaveBeenCalledWith({
      kind: 'nas', name: 'NAS', host: 'nas', share: 'backup', user: 'unraid-app', password: 'geheim', path: 'server/unraid',
    });
  });

  it('spreads at the start of „Verbindung testen", and checks with the spread values', async () => {
    vi.mocked(testKindTarget).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    open();
    await userEvent.type(field('Benutzer'), 'unraid-app');
    await userEvent.type(field('Passwort'), 'geheim');
    // The share field stays empty: only the address holds it.
    await userEvent.type(field('Adresse'), 'smb://nas/backup');
    await press('Verbindung testen');
    expect(testKindTarget).toHaveBeenCalledExactlyOnceWith({
      kind: 'nas', host: 'nas', share: 'backup', user: 'unraid-app', password: 'geheim', path: 'unraid-backup',
    });
    expect(field('Freigabe')).toHaveValue('backup');
  });
});

describe('NasTargetForm in the mode connect (Etappe 7)', () => {
  it('has no Verbindung testen and no note, asks for the secret and hands over the input instead of adding', async () => {
    const connectOpen = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockResolvedValue(true);
    render(
      <main>
        <ConnectHarness open={connectOpen}>
          {(connect) => <NasTargetForm targets={[]} note="Notiz" connect={connect} onAdded={onAdded} onDone={onDone} onBusy={onBusy} />}
        </ConnectHarness>
      </main>,
    );
    expect(screen.queryByRole('button', { name: 'Verbindung testen' })).not.toBeInTheDocument();
    expect(screen.queryByText('Notiz')).not.toBeInTheDocument();
    expect(screen.getByLabelText(t.connect.secretLabel)).toHaveAttribute('autocomplete', 'off');
    await fill();
    await userEvent.type(screen.getByLabelText(t.connect.secretLabel), 'geheimnis');
    await press('Backup öffnen');
    await waitFor(() => expect(connectOpen).toHaveBeenCalledTimes(1));
    expect(connectOpen).toHaveBeenCalledWith({
      kind: 'nas', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', password: PASSWORD, path: 'unraid-backup', name: 'NAS',
    });
    expect(addKindTarget).not.toHaveBeenCalled();
    expect(testKindTarget).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    // The form stays open for another try.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Backup öffnen' })).not.toHaveAttribute('aria-disabled'));
  });

  it('puts a refusal at a field under that field', async () => {
    const failure = new ApiFailure(400, 'invalid_input');
    failure.field = 'host';
    const connectOpen = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockRejectedValue(failure);
    render(
      <main>
        <ConnectHarness open={connectOpen}>
          {(connect) => <NasTargetForm targets={[]} connect={connect} onAdded={onAdded} onDone={onDone} />}
        </ConnectHarness>
      </main>,
    );
    await fill();
    await press('Backup öffnen');
    expect(await screen.findByText(t.nasForm.errors.host)).toBeInTheDocument();
  });
});
