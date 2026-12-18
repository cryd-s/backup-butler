import type { TargetView } from '@api';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, addOneDrive, dropSignIn, finishSignIn, startSignIn, testOneDrive } from '../api.ts';
import type { ConnectionTestResponse } from '@api';
import { t } from '../strings.ts';
import { targetExtras } from '../test/overview-fixture.ts';
import { ConnectHarness } from '../test/connect-harness.tsx';
import type { ConnectTargetInput } from '../api.ts';
import { OneDriveTargetForm } from './OneDriveTargetForm.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  startSignIn: vi.fn(),
  finishSignIn: vi.fn(),
  dropSignIn: vi.fn(),
  testOneDrive: vi.fn(),
  addOneDrive: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const LOGIN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=b15665d9-eda6-4092-8539-0eec376afd59&state=Zustand_1';
const SIGN_IN_ID = '0b6f5d8e-4c1a-4f2b-9a3e-7d1c2b3a4f5e';
const CODE = 'M.C552_BAY.2.U.erfundener-code-1234';
const ADDRESS = `http://localhost:53682/?code=${CODE}&state=Zustand_1`;

const onAdded = vi.fn();
const onDone = vi.fn();
const codes = t.errors.codes;

/** As a test answers when the folder is new and 5 GB of which 4,9 GB are free. */
const NEW_FOLDER: ConnectionTestResponse = { folder: 'new', freeBytes: 4.9e9, totalBytes: 5e9 };

function oneDrive(partial: Partial<TargetView> = {}): TargetView {
  return {
    id: 'od1',
    name: 'OneDrive',
    kind: 'onedrive',
    signin: 'ok',
    lastPrunedAt: null,
    usedBytes: null,
    freeBytes: 4.9e9,
    totalBytes: 5e9,
    reachable: true,
    inUse: false,
    ...targetExtras('OneDrive/Unraid-Backup'),
    takesUploadLimit: true,
    ...partial,
  };
}

function pending<T>() {
  let settle: (value: T) => void = () => undefined;
  let fail: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { promise, settle, fail };
}

function open(props: { targets?: TargetView[]; note?: string; onBusy?(busy: boolean): void } = {}) {
  return render(
    <main>
      <OneDriveTargetForm targets={props.targets ?? []} note={props.note} onAdded={onAdded} onDone={onDone} onBusy={props.onBusy} />
    </main>,
  );
}

const field = (label: string) => screen.getByLabelText(label);
const button = (name: string) => screen.getByRole('button', { name });
const press = (name: string) => userEvent.click(button(name));

/** „Bei Microsoft anmelden", the address pasted, „Anmeldung abschließen". */
async function signIn(id = SIGN_IN_ID) {
  vi.mocked(startSignIn).mockResolvedValueOnce({ signInId: id, loginUrl: LOGIN_URL });
  vi.mocked(finishSignIn).mockResolvedValueOnce(undefined);
  await press(t.oneDrive.signIn);
  await userEvent.click(await screen.findByLabelText(t.oneDrive.address));
  await userEvent.paste(ADDRESS);
  await press(t.oneDrive.finish);
  await screen.findByText(t.oneDrive.signedIn);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(dropSignIn).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OneDriveTargetForm', () => {
  it('has the fields of OneDrive and says what the access covers', () => {
    open();
    expect(field('Name')).toHaveValue('OneDrive');
    expect(field(t.oneDrive.path)).toHaveValue('Unraid-Backup');
    expect(field(t.oneDrive.path)).toHaveAccessibleDescription(t.oneDrive.pathHint);
    expect(field(t.remoteForm.uploadLimit)).toHaveValue('10');
    expect(screen.getByText(t.oneDrive.help)).toBeInTheDocument();
    expect(button(t.oneDrive.signIn)).toBeInTheDocument();
    // Nothing of a server (F8).
    expect(document.body.textContent).not.toMatch(/Server|Port|Benutzer|Adresse der Storage Box/);
  });

  it('signs in, tests the folder and adds the target', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    const created = oneDrive();
    vi.mocked(addOneDrive).mockResolvedValue(created);
    open({ note: 'Sichert wie der Gesamtzeitplan.' });
    await signIn();
    expect(finishSignIn).toHaveBeenCalledExactlyOnceWith(SIGN_IN_ID, ADDRESS);
    await waitFor(() => expect(testOneDrive).toHaveBeenCalledExactlyOnceWith(SIGN_IN_ID, 'Unraid-Backup'));
    expect(screen.getByText('Angemeldet bei Microsoft.')).toBeInTheDocument();
    expect(await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.')).toBeInTheDocument();
    expect(screen.getByText('Den Ordner gibt es noch nicht; die App legt ihn an.')).toBeInTheDocument();
    // The steps are done: no link, no field with the address.
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(t.oneDrive.address)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(CODE);

    await press('Ziel anlegen');
    expect(addOneDrive).toHaveBeenCalledExactlyOnceWith({
      kind: 'onedrive', name: 'OneDrive', path: 'Unraid-Backup', uploadLimitMbit: 10, signInId: SIGN_IN_ID,
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(onAdded).toHaveBeenCalledExactlyOnceWith(created);
  });

  it('never drops a sign-in that made a target', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    vi.mocked(addOneDrive).mockResolvedValue(oneDrive());
    const view = open();
    await signIn();
    await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.');
    await press('Ziel anlegen');
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(dropSignIn).not.toHaveBeenCalled();
  });

  it('asks for the sign-in before it adds', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    open();
    await press('Ziel anlegen');
    expect(await screen.findByText('Melde dich zuerst bei Microsoft an.')).toBeInTheDocument();
    expect(addOneDrive).not.toHaveBeenCalled();
    // Signed in, the sentence is no longer true.
    await signIn();
    expect(screen.queryByText('Melde dich zuerst bei Microsoft an.')).not.toBeInTheDocument();
  });

  it('shows the refusal of a folder with other things', async () => {
    vi.mocked(testOneDrive).mockRejectedValue(new ApiFailure(409, 'target_not_empty'));
    open();
    await signIn();
    expect(await screen.findByText(codes.target_not_empty)).toBeInTheDocument();
    // Still signed in: another folder can be tried without signing in again.
    expect(screen.getByText(t.oneDrive.signedIn)).toBeInTheDocument();
  });

  it('says of a folder that is empty or holds a target what the app does with it', async () => {
    vi.mocked(testOneDrive).mockResolvedValueOnce({ folder: 'empty', freeBytes: 4.9e9, totalBytes: 5e9 });
    open();
    await signIn();
    expect(await screen.findByText(t.oneDrive.folderEmpty)).toBeInTheDocument();
    vi.mocked(testOneDrive).mockResolvedValueOnce({ folder: 'target', freeBytes: 4.9e9, totalBytes: 5e9 });
    await press(t.remoteForm.test);
    expect(await screen.findByText(t.oneDrive.folderTarget)).toBeInTheDocument();
    expect(screen.queryByText(t.oneDrive.folderEmpty)).not.toBeInTheDocument();
    expect(testOneDrive).toHaveBeenCalledTimes(2);
  });

  it('says that OneDrive names no space, never that the server does', async () => {
    vi.mocked(testOneDrive).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    open();
    await signIn();
    expect(await screen.findByText('Verbunden. Freien Platz meldet OneDrive nicht.')).toBeInTheDocument();
    expect(screen.queryByText(t.remoteForm.connectedNoSpace)).not.toBeInTheDocument();
  });

  it('says that OneDrive was not reached when a limit struck or OneDrive is away, never a sentence of a disk', async () => {
    vi.mocked(testOneDrive).mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    open();
    await signIn();
    expect(await screen.findByText(t.oneDrive.notConnected)).toBeInTheDocument();
    expect(screen.queryByText(codes.timed_out)).not.toBeInTheDocument();
    vi.mocked(testOneDrive).mockRejectedValueOnce(new ApiFailure(409, 'onedrive_unreachable'));
    await press(t.remoteForm.test);
    expect(await screen.findByText(codes.onedrive_unreachable)).toBeInTheDocument();
    expect(screen.queryByText(t.oneDrive.notConnected)).not.toBeInTheDocument();
    // On „Ziel anlegen" too.
    vi.mocked(addOneDrive).mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    await press('Ziel anlegen');
    expect(await screen.findByRole('alert')).toHaveTextContent(t.oneDrive.notConnected);
    expect(screen.queryByText(codes.timed_out)).not.toBeInTheDocument();
  });

  it('takes the result of the test back when the folder changes, and adds the new folder without a test', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    vi.mocked(addOneDrive).mockResolvedValue(oneDrive());
    open();
    await signIn();
    await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.');
    await userEvent.type(field(t.oneDrive.path), '-2');
    expect(screen.queryByText('Verbunden. 5 GB, davon 4,9 GB frei.')).not.toBeInTheDocument();
    expect(screen.queryByText(t.oneDrive.folderNew)).not.toBeInTheDocument();
    // Still signed in.
    expect(screen.getByText(t.oneDrive.signedIn)).toBeInTheDocument();
    await press('Ziel anlegen');
    expect(addOneDrive).toHaveBeenCalledWith(expect.objectContaining({ path: 'Unraid-Backup-2', signInId: SIGN_IN_ID }));
    expect(testOneDrive).toHaveBeenCalledTimes(1);
  });

  it('keeps the result of the test when the name or the limit change', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    open();
    await signIn();
    await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.');
    await userEvent.type(field('Name'), ' 2');
    await userEvent.type(field(t.remoteForm.uploadLimit), '0');
    expect(screen.getByText('Verbunden. 5 GB, davon 4,9 GB frei.')).toBeInTheDocument();
  });

  it.each([
    ['onedrive_unreachable', 409, codes.onedrive_unreachable],
    ['timed_out', 504, t.oneDrive.notConnected],
  ] as const)('takes the result of the test back when the add is refused with %s', async (code, status, sentence) => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    vi.mocked(addOneDrive).mockRejectedValueOnce(new ApiFailure(status, code));
    open();
    await signIn();
    await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.');
    await press('Ziel anlegen');
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    // „Verbunden …" would contradict it.
    expect(screen.queryByText('Verbunden. 5 GB, davon 4,9 GB frei.')).not.toBeInTheDocument();
    expect(screen.queryByText(t.oneDrive.folderNew)).not.toBeInTheDocument();
    expect(screen.getByText(t.oneDrive.signedIn)).toBeInTheDocument();
  });

  it('keeps the result of the test when the add is refused for the name', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    vi.mocked(addOneDrive).mockRejectedValueOnce(new ApiFailure(409, 'name_taken'));
    open();
    await signIn();
    await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.');
    await press('Ziel anlegen');
    expect(await screen.findByText(codes.name_taken)).toBeInTheDocument();
    expect(screen.getByText('Verbunden. 5 GB, davon 4,9 GB frei.')).toBeInTheDocument();
  });

  it('keeps the sign-in after a refused add, so a new name needs no new sign-in', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    vi.mocked(addOneDrive).mockRejectedValueOnce(new ApiFailure(409, 'name_taken')).mockResolvedValueOnce(oneDrive({ name: 'OneDrive 2' }));
    open();
    await signIn();
    await press('Ziel anlegen');
    expect(await screen.findByText(codes.name_taken)).toBeInTheDocument();
    expect(screen.getByText(t.oneDrive.signedIn)).toBeInTheDocument();
    await userEvent.clear(field('Name'));
    await userEvent.type(field('Name'), 'OneDrive 2');
    await press('Ziel anlegen');
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(addOneDrive).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'OneDrive 2', signInId: SIGN_IN_ID }));
    expect(startSignIn).toHaveBeenCalledTimes(1);
    expect(dropSignIn).not.toHaveBeenCalled();
  });

  it('shows a refused folder at the folder', async () => {
    vi.mocked(testOneDrive).mockRejectedValue(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'path' }));
    open();
    await userEvent.clear(field(t.oneDrive.path));
    await userEvent.type(field(t.oneDrive.path), 'a#b');
    await signIn();
    expect(await screen.findByText(t.oneDrive.pathError)).toBeInTheDocument();
    expect(field(t.oneDrive.path)).toHaveAccessibleDescription(expect.stringContaining(t.oneDrive.pathError));
  });

  it.each([
    ['the test', 'test'],
    ['\u201eZiel anlegen\u201c', 'add'],
  ] as const)('goes back to the sign-in when the app forgot it during %s, and keeps what was typed', async (_label, where) => {
    const test = pending<ConnectionTestResponse>();
    if (where === 'test') {
      vi.mocked(testOneDrive).mockReturnValueOnce(test.promise);
    } else {
      vi.mocked(testOneDrive).mockResolvedValueOnce(NEW_FOLDER);
      vi.mocked(addOneDrive).mockRejectedValueOnce(new ApiFailure(404, 'signin_not_found'));
    }
    open();
    await userEvent.clear(field('Name'));
    await userEvent.type(field('Name'), 'Meine Bilder 2024');
    await signIn();
    if (where === 'test') {
      await act(async () => test.fail(new ApiFailure(404, 'signin_not_found')));
    } else {
      await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.');
      await press('Ziel anlegen');
    }
    expect(await screen.findByText(codes.signin_not_found)).toBeInTheDocument();
    // „Angemeldet bei Microsoft." is no longer true, nor the result of the test.
    expect(screen.queryByText(t.oneDrive.signedIn)).not.toBeInTheDocument();
    expect(screen.queryByText('Verbunden. 5 GB, davon 4,9 GB frei.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t.remoteForm.test })).not.toBeInTheDocument();
    expect(button(t.oneDrive.signIn)).toBeInTheDocument();
    expect(field('Name')).toHaveValue('Meine Bilder 2024');
    // Gone at the app: nothing to drop.
    expect(dropSignIn).not.toHaveBeenCalled();
    // A new sign-in takes the sentence away.
    vi.mocked(testOneDrive).mockResolvedValueOnce(NEW_FOLDER);
    await signIn('1c0a7e55-1111-4222-8333-944455556666');
    expect(screen.queryByText(codes.signin_not_found)).not.toBeInTheDocument();
  });

  it('drops the sign-in when it goes away without a target', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    const view = open();
    await signIn();
    await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.');
    view.unmount();
    expect(dropSignIn).toHaveBeenCalledExactlyOnceWith(SIGN_IN_ID);
  });

  it('drops the sign-in only once a request that uses it has answered', async () => {
    const test = pending<ConnectionTestResponse>();
    vi.mocked(testOneDrive).mockReturnValueOnce(test.promise);
    const view = open();
    await signIn();
    await waitFor(() => expect(testOneDrive).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(dropSignIn).not.toHaveBeenCalled();
    await act(async () => test.settle(NEW_FOLDER));
    expect(dropSignIn).toHaveBeenCalledExactlyOnceWith(SIGN_IN_ID);
  });

  it('hands the target over when it is made after the form went away, and drops nothing', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    const add = pending<TargetView>();
    vi.mocked(addOneDrive).mockReturnValueOnce(add.promise);
    const view = open();
    await signIn();
    await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.');
    await press('Ziel anlegen');
    view.unmount();
    const created = oneDrive();
    await act(async () => add.settle(created));
    expect(onAdded).toHaveBeenCalledExactlyOnceWith(created);
    expect(onDone).not.toHaveBeenCalled();
    expect(dropSignIn).not.toHaveBeenCalled();
  });

  it('locks the buttons while the target is made and tells the owner of the dialog', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    const add = pending<TargetView>();
    vi.mocked(addOneDrive).mockReturnValueOnce(add.promise);
    const onBusy = vi.fn();
    open({ onBusy });
    await signIn();
    await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.');
    await press('Ziel anlegen');
    await waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(true));
    expect(button(t.remoteForm.busy)).toHaveAttribute('aria-disabled', 'true');
    expect(button(t.remoteForm.test)).toHaveAttribute('aria-disabled', 'true');
    await press(t.remoteForm.busy);
    await press(t.remoteForm.test);
    expect(addOneDrive).toHaveBeenCalledTimes(1);
    expect(testOneDrive).toHaveBeenCalledTimes(1);
    await act(async () => add.settle(oneDrive()));
    expect(onBusy).toHaveBeenLastCalledWith(false);
  });

  it('locks the buttons while the folder is tested', async () => {
    const test = pending<ConnectionTestResponse>();
    vi.mocked(testOneDrive).mockReturnValueOnce(test.promise);
    open();
    await signIn();
    expect(await screen.findByText(t.remoteForm.testing)).toBeInTheDocument();
    expect(button(t.remoteForm.test)).toHaveAttribute('aria-disabled', 'true');
    expect(button('Ziel anlegen')).toHaveAttribute('aria-disabled', 'true');
    expect(field(t.oneDrive.path)).toHaveAttribute('readonly');
    await press('Ziel anlegen');
    expect(addOneDrive).not.toHaveBeenCalled();
    await act(async () => test.settle(NEW_FOLDER));
    expect(button('Ziel anlegen')).not.toHaveAttribute('aria-disabled');
  });

  it('adds with Enter in the name field', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    vi.mocked(addOneDrive).mockResolvedValue(oneDrive());
    open();
    await signIn();
    await screen.findByText('Verbunden. 5 GB, davon 4,9 GB frei.');
    await userEvent.type(field('Name'), '{Enter}');
    await waitFor(() => expect(addOneDrive).toHaveBeenCalledTimes(1));
  });

  it('refuses a missing name and a limit that is no whole number before it sends', async () => {
    open();
    await userEvent.clear(field('Name'));
    await userEvent.clear(field(t.remoteForm.uploadLimit));
    await userEvent.type(field(t.remoteForm.uploadLimit), '1.5');
    await press('Ziel anlegen');
    expect(await screen.findByText(t.remoteForm.errors.name)).toBeInTheDocument();
    expect(screen.getByText(t.settings.limit.error)).toBeInTheDocument();
    expect(field('Name')).toHaveFocus();
    expect(addOneDrive).not.toHaveBeenCalled();
  });

  it('puts the default back into an empty folder', async () => {
    vi.mocked(testOneDrive).mockResolvedValue(NEW_FOLDER);
    open();
    await userEvent.clear(field(t.oneDrive.path));
    await signIn();
    await waitFor(() => expect(testOneDrive).toHaveBeenCalledWith(SIGN_IN_ID, 'Unraid-Backup'));
    expect(field(t.oneDrive.path)).toHaveValue('Unraid-Backup');
  });

  it('loads the session again when it has ended', async () => {
    vi.mocked(testOneDrive).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    open();
    await signIn();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
});

describe('OneDriveTargetForm in the mode connect (Etappe 7)', () => {
  it('has no Verbindung testen, no test after the sign-in, asks for the secret and hands over the input with the sign-in', async () => {
    const connectOpen = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockResolvedValue(true);
    render(
      <main>
        <ConnectHarness open={connectOpen}>
          {(connect) => <OneDriveTargetForm targets={[]} note="Notiz" connect={connect} onAdded={onAdded} onDone={onDone} />}
        </ConnectHarness>
      </main>,
    );
    expect(screen.queryByText('Notiz')).not.toBeInTheDocument();
    await signIn();
    // Signed in: nothing is tested, and there is no button for it.
    expect(testOneDrive).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Verbindung testen' })).not.toBeInTheDocument();
    expect(screen.getByLabelText(t.connect.secretLabel)).toHaveAttribute('autocomplete', 'off');
    await userEvent.type(screen.getByLabelText(t.connect.secretLabel), 'geheimnis');
    await press('Backup öffnen');
    await waitFor(() => expect(connectOpen).toHaveBeenCalledTimes(1));
    expect(connectOpen).toHaveBeenCalledWith({ kind: 'onedrive', name: 'OneDrive', path: 'Unraid-Backup', uploadLimitMbit: 10, signInId: SIGN_IN_ID });
    expect(addOneDrive).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    // The backup was opened: the app has the sign-in now, so the form does not drop it when it goes.
    cleanup();
    expect(dropSignIn).not.toHaveBeenCalled();
  });

  it('keeps the sign-in after a refused opening and drops it when the form goes', async () => {
    const connectOpen = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockResolvedValue(false);
    render(
      <main>
        <ConnectHarness open={connectOpen}>
          {(connect) => <OneDriveTargetForm targets={[]} connect={connect} onAdded={onAdded} onDone={onDone} />}
        </ConnectHarness>
      </main>,
    );
    await signIn();
    await userEvent.type(screen.getByLabelText(t.connect.secretLabel), 'geheimnis');
    await press('Backup öffnen');
    await waitFor(() => expect(connectOpen).toHaveBeenCalledTimes(1));
    expect(dropSignIn).not.toHaveBeenCalled();
    cleanup();
    expect(dropSignIn).toHaveBeenCalledWith(SIGN_IN_ID);
  });
});
