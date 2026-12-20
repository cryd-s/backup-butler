import type { ConnectionTestResponse, GoogleSignInStartResponse, TargetView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiFailure,
  addGoogleDrive,
  dropGoogleSignIn,
  getGoogleClient,
  googleSignInState,
  saveGoogleClient,
  SIGN_IN_POLL_MS,
  startGoogleSignIn,
  testGoogleDrive,
} from '../api.ts';
import { googleWay, t } from '../strings.ts';
import { targetExtras } from '../test/overview-fixture.ts';
import { ConnectHarness } from '../test/connect-harness.tsx';
import type { ConnectTargetInput } from '../api.ts';
import { GoogleDriveTargetForm } from './GoogleDriveTargetForm.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getGoogleClient: vi.fn(),
  saveGoogleClient: vi.fn(),
  removeGoogleClient: vi.fn(),
  startGoogleSignIn: vi.fn(),
  googleSignInState: vi.fn(),
  dropGoogleSignIn: vi.fn(),
  testGoogleDrive: vi.fn(),
  addGoogleDrive: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const texts = t.googleDrive;
const remote = t.remoteForm;
const codes = t.errors.codes;
const CLIENT_ID = '111111111111-madeupclientidforthetests1.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-MadeUp-Secret-0004';
const SIGN_IN_ID = '7c1e2a9b-3f4d-4e5a-8b6c-0d1e2f3a4b5c';
const USER_CODE = 'WDJB-MJHT';
const START: GoogleSignInStartResponse = {
  signInId: SIGN_IN_ID, userCode: USER_CODE, verificationUrl: 'https://www.google.com/device',
  expiresAt: new Date(2026, 11, 3, 14, 15).toISOString(),
};
/** As a test answers when the folder is new and 15 GB of which 9,4 GB are free. */
const NEW_FOLDER: ConnectionTestResponse = { folder: 'new', freeBytes: 9.4e9, totalBytes: 15e9 };
/** What no sentence of a Google Drive target may say (G22). */
const NOT_GOOGLE = /Der Server|Adresse und Port|Zugang von außen|Platte|Freigabe|Microsoft|OneDrive/;

const onAdded = vi.fn();
const onDone = vi.fn();
let client: QueryClient;

function gdrive(partial: Partial<TargetView> = {}): TargetView {
  return {
    id: 'gd1',
    name: 'Google Drive',
    kind: 'gdrive',
    signin: 'ok',
    lastPrunedAt: null,
    usedBytes: null,
    freeBytes: 9.4e9,
    totalBytes: 15e9,
    reachable: true,
    inUse: false,
    ...targetExtras('Google Drive/Unraid-Backup'),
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

// Only setTimeout and clearTimeout are faked: React's own scheduling and the promises keep running.
const user = userEvent.setup({ delay: null });
const advance = (ms = SIGN_IN_POLL_MS) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const field = (label: string) => screen.getByLabelText(label);
const button = (name: string) => screen.getByRole('button', { name });
const press = (name: string) => user.click(button(name));

function open(props: { targets?: TargetView[]; note?: string; onBusy?(busy: boolean): void } = {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    // The form links to the page of the Google access: a link needs a router around it.
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <main>
          <GoogleDriveTargetForm targets={props.targets ?? []} note={props.note} onAdded={onAdded} onDone={onDone} onBusy={props.onBusy} />
        </main>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

/** „Bei Google anmelden", the code on screen, and the next question of the page answered: signed in. */
async function signIn(id = SIGN_IN_ID) {
  vi.mocked(startGoogleSignIn).mockResolvedValueOnce({ ...START, signInId: id });
  vi.mocked(googleSignInState).mockResolvedValueOnce({ phase: 'signed_in', code: null });
  await press(texts.signIn);
  await screen.findByText(USER_CODE);
  await advance();
  await screen.findByText(texts.signedIn);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // Testing Library waits with setTimeout and moves "Jest" fake timers on by itself; for these it must be told about Vitest's.
  (globalThis as { jest?: unknown }).jest = { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) };
  vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
  vi.mocked(dropGoogleSignIn).mockResolvedValue(undefined);
  vi.mocked(googleSignInState).mockResolvedValue({ phase: 'waiting', code: null });
});

afterEach(async () => {
  cleanup();
  client.clear();
  vi.useRealTimers();
  delete (globalThis as { jest?: unknown }).jest;
});

describe('GoogleDriveTargetForm', () => {
  it('asks for the Google client first', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: null });
    vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
    open();
    expect(await screen.findByText(texts.accessFirst)).toBeInTheDocument();
    // Nothing of the target before the access: no name, no folder, no sign-in.
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(texts.path)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: texts.signIn })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: remote.submit })).not.toBeInTheDocument();

    // The steps stand here in their compact form: the track of four, one step, in step 4 the file of Google first,
    // the two fields only by hand.
    const track = screen.getByRole('list', { name: t.googleWay.track });
    expect(within(track).getAllByRole('button')).toHaveLength(googleWay.length);
    expect(screen.getAllByRole('heading')).toHaveLength(1);
    expect(screen.queryByText(t.googleAccess.heading)).not.toBeInTheDocument();
    await user.click(within(track).getByRole('button', { name: t.googleWay.station(4, t.googleWay.stations[3]!, false) }));
    expect(screen.getByRole('heading', { name: googleWay[3]!.heading })).toBeInTheDocument();
    expect(screen.getByLabelText(t.googleAccess.chooseFile)).toBeInTheDocument();
    expect(screen.queryByLabelText(t.googleAccess.clientId)).not.toBeInTheDocument();
    await press(t.googleAccess.byHand);
    await user.type(field(t.googleAccess.clientId), CLIENT_ID);
    await user.type(field(t.googleAccess.clientSecret), CLIENT_SECRET);
    await press(t.googleAccess.save);
    expect(saveGoogleClient).toHaveBeenCalledExactlyOnceWith(CLIENT_ID, CLIENT_SECRET);
    // Then the form, the focus on its first field, and no trace of the secret.
    expect(await screen.findByLabelText('Name')).toHaveFocus();
    expect(screen.queryByText(texts.accessFirst)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(CLIENT_SECRET);
    expect(button(texts.signIn)).toBeInTheDocument();
  });

  it('without access: accessFirst, then the compact way; after saving the target part appears and the focus is on Name', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: null });
    vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
    open();
    const first = await screen.findByText(texts.accessFirst);
    // The sentence stands above the way, and the way is the one of the page, compact: numbers only, no sketch.
    const track = screen.getByRole('list', { name: t.googleWay.track });
    expect(first.compareDocumentPosition(track) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(track).getAllByRole('button').map((stop) => stop.textContent)).toEqual(['1', '2', '3', '4']);
    expect(document.querySelector('svg.gp')).toBeNull();
    // Without a sketch, the account sentence says what to do when a button is named a bit differently (I1).
    const account = screen.getByText(t.googleWay.account);
    expect(account).toHaveTextContent('Heißt einer etwas anders, nimm den, der am besten passt.');
    expect(account.compareDocumentPosition(track) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('link', { name: `${t.googleAccess.open} ${t.googleWay.newTab}` })).toHaveAttribute('href', googleWay[0]!.url);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    // „Weiter" goes on step by step; „Hast du die Datei von Google schon, wähle gleich Schritt 4."
    await press(t.googleWay.next);
    expect(screen.getByRole('heading', { name: googleWay[1]!.heading })).toHaveFocus();
    await user.click(within(track).getByRole('button', { name: /^4\. / }));
    await press(t.googleAccess.byHand);
    await user.type(field(t.googleAccess.clientId), CLIENT_ID);
    await user.type(field(t.googleAccess.clientSecret), CLIENT_SECRET);
    await press(t.googleAccess.save);
    expect(await screen.findByLabelText('Name')).toHaveFocus();
    expect(screen.queryByRole('list', { name: t.googleWay.track })).not.toBeInTheDocument();
    expect(screen.queryByText(t.googleAccess.savedNext)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(CLIENT_SECRET);
  });

  // The way to the Google access stands where Google Drive is chosen, not as a button of its own in the settings.
  it('names the stored Google access under the fields and links to its page', async () => {
    open();
    await screen.findByLabelText('Name');
    const line = screen.getByText(t.googleAccess.current(CLIENT_ID), { exact: false });
    const link = within(line).getByRole('link', { name: 'Google-Zugang ändern' });
    expect(link).toHaveAttribute('href', '/einstellungen/google');
    // After the fields: the target is what the form is about.
    expect(screen.getByLabelText('Name').compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // The assistant of the first start stands outside the app: no router, and the settings cannot be reached yet.
  it('leaves the line of the Google access out where the settings cannot be reached, and needs no router then', async () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <main>
          <GoogleDriveTargetForm targets={[]} accessLink={false} onAdded={onAdded} onDone={onDone} />
        </main>
      </QueryClientProvider>,
    );
    expect(await screen.findByLabelText('Name')).toHaveValue('Google Drive');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText(t.googleAccess.current(CLIENT_ID), { exact: false })).not.toBeInTheDocument();
    expect(button(texts.signIn)).toBeInTheDocument();
  });

  it('has no link to the Google access while it asks for it', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: null });
    open();
    await screen.findByText(texts.accessFirst);
    expect(screen.queryByRole('link', { name: 'Google-Zugang ändern' })).not.toBeInTheDocument();
  });

  it('has the fields of Google Drive and says what the app sees', async () => {
    open();
    expect(await screen.findByLabelText('Name')).toHaveValue('Google Drive');
    expect(field(texts.path)).toHaveValue('Unraid-Backup');
    expect(field(texts.path)).toHaveAccessibleDescription(texts.pathHint);
    expect(field(remote.uploadLimit)).toHaveValue('10');
    expect(screen.getByText(texts.help)).toBeInTheDocument();
    expect(button(texts.signIn)).toBeInTheDocument();
    expect(screen.queryByText(texts.accessFirst)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(NOT_GOOGLE);
  });

  it('signs in, tests the folder and adds the target', async () => {
    vi.mocked(testGoogleDrive).mockResolvedValue(NEW_FOLDER);
    const created = gdrive();
    vi.mocked(addGoogleDrive).mockResolvedValue(created);
    open({ note: 'Sichert wie der Gesamtzeitplan.' });
    await screen.findByLabelText('Name');
    await signIn();
    await waitFor(() => expect(testGoogleDrive).toHaveBeenCalledExactlyOnceWith(SIGN_IN_ID, 'Unraid-Backup'));
    expect(screen.getByText('Angemeldet bei Google.')).toBeInTheDocument();
    expect(await screen.findByText('Verbunden. 15 GB, davon 9,4 GB frei.')).toBeInTheDocument();
    expect(screen.getByText(texts.folderNew)).toBeInTheDocument();
    // The steps are done: no code, and no link but the one to the Google access.
    expect(screen.queryByText(USER_CODE)).not.toBeInTheDocument();
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/einstellungen/google']);
    expect(document.body.textContent).not.toMatch(NOT_GOOGLE);

    await press(remote.submit);
    expect(addGoogleDrive).toHaveBeenCalledExactlyOnceWith({
      kind: 'gdrive', name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: 10, signInId: SIGN_IN_ID,
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(onAdded).toHaveBeenCalledExactlyOnceWith(created);
    // The app dropped the sign-in with the target made.
    cleanup();
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
  });

  it('says what it finds in the folder, and that Google Drive names no free space', async () => {
    vi.mocked(testGoogleDrive)
      .mockResolvedValueOnce({ folder: 'target', freeBytes: null, totalBytes: null })
      .mockResolvedValueOnce({ folder: 'empty', freeBytes: 9.4e9, totalBytes: 15e9 });
    open();
    await screen.findByLabelText('Name');
    await signIn();
    expect(await screen.findByText(texts.connectedNoSpace)).toBeInTheDocument();
    expect(screen.getByText(texts.folderTarget)).toBeInTheDocument();
    await press(remote.test);
    expect(await screen.findByText(texts.folderEmpty)).toBeInTheDocument();
    expect(screen.queryByText(texts.folderTarget)).not.toBeInTheDocument();
    expect(testGoogleDrive).toHaveBeenCalledTimes(2);
  });

  it('asks for the sign-in before it adds', async () => {
    vi.mocked(testGoogleDrive).mockResolvedValue(NEW_FOLDER);
    open();
    await screen.findByLabelText('Name');
    await press(remote.submit);
    expect(await screen.findByText('Melde dich zuerst bei Google an.')).toBeInTheDocument();
    expect(addGoogleDrive).not.toHaveBeenCalled();
    // Signed in, the sentence is no longer true.
    await signIn();
    expect(screen.queryByText('Melde dich zuerst bei Google an.')).not.toBeInTheDocument();
  });

  it('takes the result of a test back when the folder changes, and adds without testing again', async () => {
    vi.mocked(testGoogleDrive).mockResolvedValue(NEW_FOLDER);
    vi.mocked(addGoogleDrive).mockResolvedValue(gdrive({ place: 'Google Drive/Sicherung' }));
    open();
    await screen.findByLabelText('Name');
    await signIn();
    await screen.findByText(texts.folderNew);
    await user.clear(field(texts.path));
    await user.type(field(texts.path), 'Sicherung');
    expect(screen.queryByText(texts.folderNew)).not.toBeInTheDocument();
    expect(screen.queryByText('Verbunden. 15 GB, davon 9,4 GB frei.')).not.toBeInTheDocument();
    // As the form of OneDrive: „Ziel anlegen" sends at once; the app checks the folder when it makes the target.
    await press(remote.submit);
    expect(addGoogleDrive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'Sicherung', signInId: SIGN_IN_ID }));
    expect(testGoogleDrive).toHaveBeenCalledTimes(1);
  });

  it('puts a folder of the wrong form at its field', async () => {
    vi.mocked(testGoogleDrive).mockRejectedValueOnce(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'path' }));
    open();
    await screen.findByLabelText('Name');
    await user.clear(field(texts.path));
    await user.type(field(texts.path), 'Backups/Server');
    await signIn();
    await waitFor(() => expect(field(texts.path)).toHaveAttribute('aria-invalid', 'true'));
    expect(field(texts.path)).toHaveAccessibleDescription(`${texts.pathError} ${texts.pathHint}`);
    expect(screen.queryByText(codes.invalid_input)).not.toBeInTheDocument();
  });

  it('is back at \u201eBei Google anmelden\u201c with what was typed when the app no longer knows the sign-in', async () => {
    vi.mocked(testGoogleDrive).mockResolvedValueOnce(NEW_FOLDER);
    vi.mocked(addGoogleDrive).mockRejectedValueOnce(new ApiFailure(404, 'gdrive_signin_not_found'));
    open();
    await screen.findByLabelText('Name');
    await user.clear(field('Name'));
    await user.type(field('Name'), 'Meine Bilder 2024');
    await signIn();
    await screen.findByText(texts.folderNew);
    await press(remote.submit);
    const sentence = await screen.findByText(codes.gdrive_signin_not_found);
    expect(sentence.compareDocumentPosition(button(texts.signIn)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(texts.signedIn)).not.toBeInTheDocument();
    expect(screen.queryByText(texts.folderNew)).not.toBeInTheDocument();
    expect(field('Name')).toHaveValue('Meine Bilder 2024');
    cleanup();
    // Gone at the app: nothing to drop.
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
  });

  it('is back at the sign-in when the test finds the sign-in gone, and signs in anew', async () => {
    // A save of the client in another tab ends every sign-in at Google: the test answers gdrive_signin_not_found.
    vi.mocked(testGoogleDrive)
      .mockRejectedValueOnce(new ApiFailure(404, 'gdrive_signin_not_found'))
      .mockResolvedValueOnce(NEW_FOLDER);
    open();
    await screen.findByLabelText('Name');
    // As signIn(), but „Angemeldet bei Google." stands only until the test answers: not waited for.
    vi.mocked(startGoogleSignIn).mockResolvedValueOnce(START);
    vi.mocked(googleSignInState).mockResolvedValueOnce({ phase: 'signed_in', code: null });
    await press(texts.signIn);
    await screen.findByText(USER_CODE);
    await advance();
    const sentence = await screen.findByText(codes.gdrive_signin_not_found);
    expect(testGoogleDrive).toHaveBeenCalledWith(SIGN_IN_ID, 'Unraid-Backup');
    expect(sentence.compareDocumentPosition(button(texts.signIn)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(texts.signedIn)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: remote.test })).not.toBeInTheDocument();
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
    await signIn('s2');
    expect(await screen.findByText(texts.folderNew)).toBeInTheDocument();
    expect(screen.queryByText(codes.gdrive_signin_not_found)).not.toBeInTheDocument();
    expect(testGoogleDrive).toHaveBeenLastCalledWith('s2', 'Unraid-Backup');
  });

  it('says that Google refuses the access when it adds, and takes the result of the test back', async () => {
    vi.mocked(testGoogleDrive).mockResolvedValueOnce(NEW_FOLDER);
    vi.mocked(addGoogleDrive)
      .mockRejectedValueOnce(new ApiFailure(409, 'gdrive_client_refused'))
      .mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    open();
    await screen.findByLabelText('Name');
    await signIn();
    await screen.findByText(texts.folderNew);
    await press(remote.submit);
    expect(await screen.findByText(codes.gdrive_client_refused)).toBeInTheDocument();
    expect(screen.queryByText(texts.folderNew)).not.toBeInTheDocument();
    // Still signed in: the app keeps the sign-in after a refusal.
    expect(screen.getByText(texts.signedIn)).toBeInTheDocument();
    await press(remote.submit);
    expect(await screen.findByText(texts.notConnected)).toBeInTheDocument();
    expect(screen.queryByText(codes.timed_out)).not.toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('drops a sign-in it did not use when it goes, never while a request with it is out', async () => {
    const test = pending<ConnectionTestResponse>();
    vi.mocked(testGoogleDrive).mockReturnValueOnce(test.promise);
    const view = open();
    await screen.findByLabelText('Name');
    await signIn();
    view.unmount();
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
    await act(async () => test.settle(NEW_FOLDER));
    expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith(SIGN_IN_ID);
  });

  it('hands over a target made after it went away, and shows nothing of it', async () => {
    vi.mocked(testGoogleDrive).mockResolvedValueOnce(NEW_FOLDER);
    const add = pending<TargetView>();
    vi.mocked(addGoogleDrive).mockReturnValueOnce(add.promise);
    const onBusy = vi.fn();
    const view = open({ onBusy });
    await screen.findByLabelText('Name');
    await signIn();
    await screen.findByText(texts.folderNew);
    await press(remote.submit);
    expect(onBusy).toHaveBeenLastCalledWith(true);
    view.unmount();
    expect(onBusy).toHaveBeenLastCalledWith(false);
    const created = gdrive();
    await act(async () => add.settle(created));
    expect(onAdded).toHaveBeenCalledExactlyOnceWith(created);
    expect(onDone).not.toHaveBeenCalled();
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
  });

  it('explains a client that could not be loaded and tries again', async () => {
    vi.mocked(getGoogleClient).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent(t.errors.network);
    await press(t.common.retry);
    expect(await screen.findByLabelText('Name')).toBeInTheDocument();
  });
});

describe('GoogleDriveTargetForm in the mode connect (Etappe 7)', () => {
  it('has no Verbindung testen, no test after the sign-in, asks for the secret and hands over the input with the sign-in', async () => {
    const connectOpen = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockResolvedValue(true);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <main>
          <ConnectHarness open={connectOpen}>
            {(connect) => <GoogleDriveTargetForm targets={[]} note="Notiz" connect={connect} onAdded={onAdded} onDone={onDone} />}
          </ConnectHarness>
        </main>
      </QueryClientProvider>,
    );
    await screen.findByLabelText('Name');
    expect(screen.queryByText('Notiz')).not.toBeInTheDocument();
    await signIn();
    expect(testGoogleDrive).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Verbindung testen' })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(t.connect.secretLabel), 'geheimnis');
    await press('Backup öffnen');
    await waitFor(() => expect(connectOpen).toHaveBeenCalledTimes(1));
    expect(connectOpen).toHaveBeenCalledWith({ kind: 'gdrive', name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: 10, signInId: SIGN_IN_ID });
    expect(addGoogleDrive).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    cleanup();
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
  });
});
