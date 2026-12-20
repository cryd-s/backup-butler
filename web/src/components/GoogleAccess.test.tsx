import type { GoogleClientView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, getGoogleClient, removeGoogleClient, saveGoogleClient } from '../api.ts';
import { googleWay, t } from '../strings.ts';
import { GOOGLE_FILE_MAX_BYTES } from '../lib/google-client-file.ts';
import { GOOGLE_CLIENT_KEY, GOOGLE_STEP_KEY, GOOGLE_STEPS_KEY, GoogleAccess, useGoogleClient } from './GoogleAccess.tsx';
import { GoogleWay } from './GoogleWay.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getGoogleClient: vi.fn(),
  saveGoogleClient: vi.fn(),
  removeGoogleClient: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const texts = t.googleAccess;
const codes = t.errors.codes;
/** Made up, shaped like Google's but shorter on purpose. The secret must never be text on the page. */
const CLIENT_ID = '111111111111-madeupclientidforthetests1.apps.googleusercontent.com';
const OTHER_CLIENT_ID = '222222222222-anothermadeupclientidhere2.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-MadeUp-Secret-0004';
const OTHER_SECRET = 'GOCSPX-MadeUp-Secret-0002';

const onSaved = vi.fn();
let client: QueryClient;

function pending<T>() {
  let settle: (value: T) => void = () => undefined;
  let fail: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { promise, settle, fail };
}

/**
 * The way of the page (what the part „Google-Zugang" of the settings was; since stage 11 the page /einstellungen/google),
 * or with `compact` the way under its old name, as the dialog „Ziel hinzufügen" and „Verbinden" show it.
 */
function open(props: { compact?: boolean } = {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const way = props.compact === true ? <GoogleAccess compact onSaved={onSaved} /> : <GoogleWay layout="page" onSaved={onSaved} />;
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <main>{way}</main>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const button = (name: string) => screen.getByRole('button', { name });
const press = (name: string) => userEvent.click(button(name));
const idField = () => screen.getByLabelText(texts.clientId);
const secretField = () => screen.getByLabelText(texts.clientSecret);
const track = () => screen.getByRole('list', { name: t.googleWay.track });
const station = (n: number) => within(track()).getByRole('button', { name: new RegExp(`^${n}\\. `) });

/** Waits for the way and goes to step 4, the file of Google. */
async function toFile() {
  await screen.findByRole('list', { name: t.googleWay.track });
  await userEvent.click(station(4));
}

async function typeBoth(id: string, secret: string) {
  await userEvent.type(idField(), id);
  await userEvent.type(secretField(), secret);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getGoogleClient).mockResolvedValue({ clientId: null });
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  client.clear();
});

describe('GoogleAccess', () => {
  it('says that there is no client yet and offers its two fields by hand', async () => {
    open();
    expect(screen.getByRole('region', { name: texts.heading })).toBeInTheDocument();
    // No client: no box, the way at once; step 4 holds the file and the fields.
    await toFile();
    expect(screen.queryByText(texts.none)).not.toBeInTheDocument();
    expect(screen.queryByText(texts.stepsAgain)).not.toBeInTheDocument();
    // The file first; the two fields only after „von Hand".
    expect(screen.queryByLabelText(texts.clientId)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: texts.save })).not.toBeInTheDocument();
    await press(texts.byHand);
    expect(screen.queryByRole('button', { name: texts.byHand })).not.toBeInTheDocument();
    expect(idField()).toHaveFocus();
    expect(idField()).toHaveAttribute('type', 'text');
    expect(idField()).toHaveAttribute('autocomplete', 'off');
    expect(idField()).toHaveAccessibleDescription(texts.clientIdHint);
    expect(secretField()).toHaveAttribute('type', 'password');
    // Not „off": browsers ignore it in the shape of a login and would offer to save the secret as a password of the app.
    expect(secretField()).toHaveAttribute('autocomplete', 'new-password');
    expect(secretField()).toHaveAccessibleDescription(texts.clientSecretHint);
    // Nothing to remove.
    expect(screen.queryByRole('button', { name: texts.remove })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: texts.replace })).not.toBeInTheDocument();
  });

  it('saves a client and shows only its id', async () => {
    const save = pending<GoogleClientView>();
    vi.mocked(saveGoogleClient).mockReturnValueOnce(save.promise);
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    open();
    await toFile();
    await press(texts.byHand);
    await typeBoth(CLIENT_ID, CLIENT_SECRET);
    await press(texts.save);
    expect(saveGoogleClient).toHaveBeenCalledExactlyOnceWith(CLIENT_ID, CLIENT_SECRET);
    expect(screen.getByRole('status')).toHaveTextContent(texts.saving);
    expect(button(texts.save)).toHaveAttribute('aria-disabled', 'true');
    expect(idField()).toHaveAttribute('readonly');
    expect(secretField()).toHaveAttribute('readonly');
    // One request at a time.
    await press(texts.save);
    expect(saveGoogleClient).toHaveBeenCalledTimes(1);

    await act(async () => save.settle({ clientId: CLIENT_ID }));
    expect(screen.getByRole('status')).toHaveTextContent(texts.saved);
    expect(screen.getByText(texts.current(CLIENT_ID))).toBeInTheDocument();
    expect(screen.queryByText(texts.none)).not.toBeInTheDocument();
    expect(screen.getByText(texts.savedNext)).toBeInTheDocument();
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(CLIENT_ID);
    // The fields are empty (here: closed), and the secret is nowhere: not as text, not in an attribute, not stored.
    expect(screen.queryByLabelText(texts.clientSecret)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(CLIENT_SECRET);
    expect(document.body.innerHTML).not.toContain(CLIENT_SECRET);
    expect(document.title).not.toContain(CLIENT_SECRET);
    expect(window.location.href).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify({ ...localStorage })).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(CLIENT_SECRET);
    const cache = client.getQueryCache().getAll().map((query) => ({ key: query.queryKey, data: query.state.data }));
    expect(JSON.stringify(cache)).not.toContain(CLIENT_SECRET);
    expect(client.getQueryData(['google-client'])).toEqual({ clientId: CLIENT_ID });
    expect(client.getMutationCache().getAll()).toEqual([]);
    for (const spy of [log, error]) expect(JSON.stringify(spy.mock.calls)).not.toContain(CLIENT_SECRET);
    log.mockRestore();
    error.mockRestore();

    // „Ersetzen" opens the fields again: the stored client id, the secret empty.
    await press(texts.replace);
    expect(idField()).toHaveValue(CLIENT_ID);
    expect(secretField()).toHaveValue('');
    // saved goes with the next „Speichern".
    vi.mocked(saveGoogleClient).mockReturnValueOnce(new Promise(() => undefined));
    await userEvent.type(secretField(), OTHER_SECRET);
    expect(screen.getByRole('status')).toHaveTextContent(texts.saved);
    await press(texts.save);
    expect(screen.getByRole('status')).toHaveTextContent(texts.saving);
    expect(screen.queryByText(texts.saved)).not.toBeInTheDocument();
  });

  it('puts a wrong form at its field and clears it on typing', async () => {
    vi.mocked(saveGoogleClient).mockRejectedValueOnce(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'clientId' }));
    open();
    await toFile();
    await press(texts.byHand);
    await typeBoth('abc', CLIENT_SECRET);
    await press(texts.save);
    await waitFor(() => expect(idField()).toHaveAttribute('aria-invalid', 'true'));
    expect(idField()).toHaveAccessibleDescription(`${texts.clientIdError} ${texts.clientIdHint}`);
    expect(idField()).toHaveFocus();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    // What he typed stays.
    expect(idField()).toHaveValue('abc');
    expect(secretField()).toHaveValue(CLIENT_SECRET);
    // A key in the other field leaves it; one in its own field takes it away.
    await userEvent.type(secretField(), 'x');
    expect(screen.getByText(texts.clientIdError)).toBeInTheDocument();
    await userEvent.type(idField(), 'd');
    expect(screen.queryByText(texts.clientIdError)).not.toBeInTheDocument();
    expect(idField()).not.toHaveAttribute('aria-invalid');

    vi.mocked(saveGoogleClient).mockRejectedValueOnce(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'clientSecret' }));
    await press(texts.save);
    await waitFor(() => expect(secretField()).toHaveAttribute('aria-invalid', 'true'));
    expect(secretField()).toHaveAccessibleDescription(`${texts.clientSecretError} ${texts.clientSecretHint}`);
    expect(secretField()).toHaveFocus();
    expect(screen.queryByText(texts.clientIdError)).not.toBeInTheDocument();
    await userEvent.type(secretField(), 'y');
    expect(screen.queryByText(texts.clientSecretError)).not.toBeInTheDocument();
  });

  it('shows gdrive_client_in_use above the button', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    vi.mocked(saveGoogleClient).mockRejectedValueOnce(new ApiFailure(409, 'gdrive_client_in_use'));
    open();
    expect(await screen.findByText(texts.current(CLIENT_ID))).toBeInTheDocument();
    expect(screen.getByText(texts.replaceNote)).toBeInTheDocument();
    await press(texts.replace);
    await userEvent.clear(idField());
    await typeBoth(OTHER_CLIENT_ID, OTHER_SECRET);
    await press(texts.save);
    const sentence = await screen.findByRole('alert');
    expect(sentence).toHaveTextContent(codes.gdrive_client_in_use);
    expect(sentence.compareDocumentPosition(button(texts.save)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // At no field, and what he typed stays.
    expect(idField()).not.toHaveAttribute('aria-invalid');
    expect(idField()).toHaveValue(OTHER_CLIENT_ID);
    expect(secretField()).toHaveValue(OTHER_SECRET);
    // The stored client is still the one shown.
    expect(screen.getByText(texts.current(CLIENT_ID))).toBeInTheDocument();
    // Until the next key.
    await userEvent.type(idField(), '{Backspace}');
    expect(screen.queryByText(codes.gdrive_client_in_use)).not.toBeInTheDocument();
  });

  it('keeps what he typed after a refusal, so that saving again completes it', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    vi.mocked(saveGoogleClient)
      .mockRejectedValueOnce(new ApiFailure(500, 'internal_error'))
      .mockResolvedValueOnce({ clientId: CLIENT_ID });
    open();
    await screen.findByText(texts.current(CLIENT_ID));
    await press(texts.replace);
    await userEvent.type(secretField(), OTHER_SECRET);
    await press(texts.save);
    expect(await screen.findByRole('alert')).toHaveTextContent(codes.internal_error);
    expect(idField()).toHaveValue(CLIENT_ID);
    expect(secretField()).toHaveValue(OTHER_SECRET);
    await press(texts.save);
    expect(await screen.findByText(texts.saved)).toBeInTheDocument();
    expect(saveGoogleClient).toHaveBeenNthCalledWith(2, CLIENT_ID, OTHER_SECRET);
    expect(screen.queryByText(codes.internal_error)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(OTHER_SECRET);
  });

  it('opens „Ersetzen" with the stored client id, so that a new secret alone replaces the old one', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
    open();
    await screen.findByText(texts.current(CLIENT_ID));
    await press(texts.replace);
    expect(idField()).toHaveValue(CLIENT_ID);
    expect(secretField()).toHaveValue('');
    expect(idField()).not.toHaveAttribute('readonly');
    await userEvent.type(secretField(), OTHER_SECRET);
    await press(texts.save);
    expect(await screen.findByText(texts.saved)).toBeInTheDocument();
    expect(saveGoogleClient).toHaveBeenCalledExactlyOnceWith(CLIENT_ID, OTHER_SECRET);
    // Saved: closed and empty, as before.
    expect(screen.queryByLabelText(texts.clientId)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(texts.clientSecret)).not.toBeInTheDocument();
  });

  it('says what Google found about the client, in words of Google', async () => {
    vi.mocked(saveGoogleClient)
      .mockRejectedValueOnce(new ApiFailure(409, 'gdrive_client_not_found'))
      .mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    open();
    await toFile();
    await press(texts.byHand);
    await typeBoth(CLIENT_ID, CLIENT_SECRET);
    await press(texts.save);
    expect(await screen.findByRole('alert')).toHaveTextContent(codes.gdrive_client_not_found);
    await press(texts.save);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(t.googleDrive.notConnected));
    expect(screen.queryByText(codes.timed_out)).not.toBeInTheDocument();
    expect(screen.queryByText(codes.gdrive_client_not_found)).not.toBeInTheDocument();
  });

  it('removes a client only when there is one, and says so', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    const removal = pending<undefined>();
    vi.mocked(removeGoogleClient).mockReturnValueOnce(removal.promise);
    vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
    open();
    await screen.findByText(texts.current(CLIENT_ID));
    // A saved sentence first: removing takes it away.
    await press(texts.replace);
    await userEvent.type(secretField(), CLIENT_SECRET);
    await press(texts.save);
    await screen.findByText(texts.saved);
    await press(texts.remove);
    expect(removeGoogleClient).toHaveBeenCalledTimes(1);
    // While it runs (the app may wait for a target being made in another tab): said in the status line.
    expect(screen.getByRole('status')).toHaveTextContent(texts.removing);
    expect(screen.queryByText(texts.saved)).not.toBeInTheDocument();
    expect(button(texts.remove)).toHaveAttribute('aria-disabled', 'true');
    expect(button(texts.replace)).toHaveAttribute('aria-disabled', 'true');
    await press(texts.remove);
    expect(removeGoogleClient).toHaveBeenCalledTimes(1);
    await act(async () => removal.settle(undefined));
    expect(await screen.findByText(texts.removed)).toBeInTheDocument();
    expect(screen.queryByText(texts.removing)).not.toBeInTheDocument();
    expect(screen.queryByText(texts.saved)).not.toBeInTheDocument();
    expect(screen.getByText(texts.none)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: texts.remove })).not.toBeInTheDocument();
    expect(client.getQueryData(['google-client'])).toEqual({ clientId: null });
    // The steps are back, unfolded, the fields closed.
    expect(screen.queryByText(texts.stepsAgain)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(texts.clientId)).not.toBeInTheDocument();
    await userEvent.click(station(4));
    expect(button(texts.byHand)).toBeInTheDocument();
  });

  it('keeps the client when Google Drive targets need it', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    vi.mocked(removeGoogleClient).mockRejectedValueOnce(new ApiFailure(409, 'gdrive_client_in_use'));
    open();
    await screen.findByText(texts.current(CLIENT_ID));
    await press(texts.remove);
    expect(await screen.findByRole('alert')).toHaveTextContent(codes.gdrive_client_in_use);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(screen.getByText(texts.current(CLIENT_ID))).toBeInTheDocument();
    expect(screen.queryByText(texts.removed)).not.toBeInTheDocument();
  });

  it('closes the fields again with \u201eAbbrechen\u201c and forgets what was typed', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    open();
    await screen.findByText(texts.current(CLIENT_ID));
    await press(texts.replace);
    await userEvent.clear(idField());
    await typeBoth(OTHER_CLIENT_ID, OTHER_SECRET);
    await press(t.common.cancel);
    expect(screen.queryByLabelText(texts.clientSecret)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(OTHER_SECRET);
    await press(texts.replace);
    expect(idField()).toHaveValue(CLIENT_ID);
    expect(secretField()).toHaveValue('');
    expect(saveGoogleClient).not.toHaveBeenCalled();
  });

  it('is the track, one step and in step 4 the file, without region, line of the client and savedNext, in its compact form', async () => {
    vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
    open({ compact: true });
    // The track of 4 buttons, one step shown, no sketch.
    await screen.findByRole('list', { name: t.googleWay.track });
    expect(within(track()).getAllByRole('button')).toHaveLength(googleWay.length);
    expect(screen.getAllByRole('heading')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 3, name: googleWay[0]!.heading })).toBeInTheDocument();
    expect(document.querySelector('svg.gp')).toBeNull();
    expect(screen.queryByRole('region', { name: texts.heading })).not.toBeInTheDocument();
    expect(screen.queryByText(texts.none)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(texts.chooseFile)).not.toBeInTheDocument();
    // Step 4: the file and the form.
    await userEvent.click(station(4));
    expect(screen.getByRole('heading', { level: 3, name: googleWay[3]!.heading })).toBeInTheDocument();
    expect(screen.getByLabelText(texts.chooseFile)).toBeInTheDocument();
    await press(texts.byHand);
    await typeBoth(CLIENT_ID, CLIENT_SECRET);
    await press(texts.save);
    await waitFor(() => expect(onSaved).toHaveBeenCalledExactlyOnceWith(CLIENT_ID));
    // It goes on to the sign-in as before: no sentence about the next target here, and nothing typed is left.
    expect(screen.queryByText(texts.savedNext)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(texts.clientSecret)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(CLIENT_SECRET);
  });

  it('changes nothing when the answer comes after it went away, and loads the session again when it ended', async () => {
    const save = pending<GoogleClientView>();
    vi.mocked(saveGoogleClient).mockReturnValueOnce(save.promise);
    const error = vi.spyOn(console, 'error');
    const view = open();
    await toFile();
    await press(texts.byHand);
    await typeBoth(CLIENT_ID, CLIENT_SECRET);
    await press(texts.save);
    view.unmount();
    await act(async () => save.fail(new ApiFailure(401, 'not_logged_in')));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('explains a client that could not be loaded and tries again', async () => {
    vi.mocked(getGoogleClient).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent(t.errors.network);
    expect(screen.queryByLabelText(texts.clientId)).not.toBeInTheDocument();
    await press(t.common.retry);
    expect(await screen.findByRole('list', { name: t.googleWay.track })).toBeInTheDocument();
  });

  it('without a client: a track of 4 buttons, one step shown, a link each to Google with target _blank and rel noopener noreferrer, step 4 with the form', async () => {
    open();
    await screen.findByRole('list', { name: t.googleWay.track });
    expect(within(track()).getAllByRole('button')).toHaveLength(googleWay.length);
    const links: (string | null)[] = [];
    for (const [index, step] of googleWay.entries()) {
      await userEvent.click(station(index + 1));
      // One step at a time.
      expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual([step.heading]);
      const link = screen.queryByRole('link', { name: `${texts.open} ${t.googleWay.newTab}` });
      if (link !== null) {
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      }
      links.push(link?.getAttribute('href') ?? null);
    }
    expect(links).toEqual(googleWay.map((step) => step.url));
    // No ticks any more: a step is done when he leaves it with „Weiter".
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByLabelText(texts.chooseFile)).toBeInTheDocument();
    expect(button(texts.byHand)).toBeInTheDocument();
  });

  it('a done step is kept in localStorage under ub-google-steps as numbers only, and is empty after a saved client', async () => {
    localStorage.setItem(GOOGLE_STEPS_KEY, JSON.stringify([1]));
    vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
    const view = open();
    await screen.findByRole('list', { name: t.googleWay.track });
    expect(station(1)).toHaveAccessibleName(t.googleWay.station(1, t.googleWay.stations[0]!, true));
    expect(station(2)).toHaveAccessibleName(t.googleWay.station(2, t.googleWay.stations[1]!, false));
    await userEvent.click(station(3));
    await press(t.googleWay.next);
    expect(localStorage.getItem(GOOGLE_STEPS_KEY)).toBe('[1,3]');
    expect(localStorage.getItem(GOOGLE_STEP_KEY)).toBe('4');
    // After a new load of the page the steps stand.
    view.unmount();
    client.clear();
    open();
    await screen.findByRole('list', { name: t.googleWay.track });
    expect(within(track()).getAllByRole('button').map((stop) => stop.getAttribute('aria-label')?.endsWith(', erledigt'))).toEqual(
      [true, false, true, false],
    );
    expect(Object.keys(localStorage).sort()).toEqual([GOOGLE_STEP_KEY, GOOGLE_STEPS_KEY]);

    await userEvent.click(station(4));
    await press(texts.byHand);
    await typeBoth(CLIENT_ID, CLIENT_SECRET);
    await press(texts.save);
    await screen.findByText(texts.saved);
    expect(localStorage.getItem(GOOGLE_STEPS_KEY)).toBeNull();
    expect(localStorage.getItem(GOOGLE_STEP_KEY)).toBeNull();
    expect(JSON.stringify({ ...localStorage })).not.toContain(CLIENT_SECRET);
  });

  describe('Kopieren', () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    afterEach(() => {
      if (original === undefined) delete (navigator as { clipboard?: unknown }).clipboard;
      else Object.defineProperty(navigator, 'clipboard', original);
    });
    const withClipboard = (value: unknown) => Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
    const firstCopy = async () => {
      open();
      await screen.findByRole('list', { name: t.googleWay.track });
      // Step 1 has no value to copy any more; the name for the client stands in step 2.
      await userEvent.click(station(2));
      return screen.getAllByRole('button', { name: texts.copy })[0]!;
    };

    it('writes the value and says Kopiert', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      withClipboard({ writeText });
      const copy = await firstCopy();
      fireEvent.click(copy);
      await waitFor(() => expect(copy).toHaveTextContent(texts.copied));
      expect(writeText).toHaveBeenCalledExactlyOnceWith('Backup Butler');
    });

    it('a refused clipboard says Markiere den Text und kopiere ihn mit Strg+C. and leaves the value to mark', async () => {
      withClipboard({ writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) });
      const copy = await firstCopy();
      fireEvent.click(copy);
      await waitFor(() => expect(copy).toHaveTextContent(texts.copyByHand));
      expect(screen.getAllByText('Backup Butler', { selector: 'code' })[0]).toBeInTheDocument();
      expect(window.getSelection()?.toString()).toBe('Backup Butler');
    });

    describe('no clipboard at all (no HTTPS)', () => {
      // The app is usually opened as http://<server>:8484; a browser offers `navigator.clipboard` only over HTTPS.
      const commandBefore = Object.getOwnPropertyDescriptor(document, 'execCommand');
      afterEach(() => {
        if (commandBefore === undefined) delete (document as { execCommand?: unknown }).execCommand;
        else Object.defineProperty(document, 'execCommand', commandBefore);
      });
      const withCommand = (value: unknown) => Object.defineProperty(document, 'execCommand', { value, configurable: true });

      it('copies the marked value with the copy command of the browser and says Kopiert', async () => {
        withClipboard(undefined);
        /** What was marked at the moment the browser was told to copy. */
        const marked: string[] = [];
        const command = vi.fn((_name: string) => {
          marked.push(window.getSelection()?.toString() ?? '');
          return true;
        });
        withCommand(command);
        const copy = await firstCopy();
        fireEvent.click(copy);
        await waitFor(() => expect(copy).toHaveTextContent(texts.copied));
        expect(command).toHaveBeenCalledExactlyOnceWith('copy');
        expect(marked).toEqual(['Backup Butler']);
      });

      it('says Markiere den Text und kopiere ihn mit Strg+C. when the copy command copies nothing either', async () => {
        withClipboard(undefined);
        withCommand(vi.fn().mockReturnValue(false));
        const copy = await firstCopy();
        fireEvent.click(copy);
        await waitFor(() => expect(copy).toHaveTextContent(texts.copyByHand));
        expect(window.getSelection()?.toString()).toBe('Backup Butler');
      });
    });
  });

  describe('the file of Google', () => {
    const fileOf = (content: string) => new File([content], 'client_secret_1.json', { type: 'application/json' });
    const googleFile = (id = CLIENT_ID, secret = CLIENT_SECRET) =>
      fileOf(JSON.stringify({ installed: { client_id: id, client_secret: secret, project_id: 'p', auth_uri: 'https://a' } }));
    const choose = (file: File) => userEvent.upload(screen.getByLabelText(texts.chooseFile), file);

    it('a chosen file says Gelesen: <id>. Der Clientschlüssel ist dabei. and Speichern sends the two values', async () => {
      vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
      open();
      await toFile();
      expect(screen.queryByRole('button', { name: texts.save })).not.toBeInTheDocument();
      await choose(googleFile());
      expect(await screen.findByText(texts.fileRead(CLIENT_ID))).toBeInTheDocument();
      // The fields stay closed: nothing of the secret on the page.
      expect(screen.queryByLabelText(texts.clientSecret)).not.toBeInTheDocument();
      await press(texts.save);
      expect(saveGoogleClient).toHaveBeenCalledExactlyOnceWith(CLIENT_ID, CLIENT_SECRET);
      expect(await screen.findByText(texts.current(CLIENT_ID))).toBeInTheDocument();
      expect(screen.queryByText(texts.fileRead(CLIENT_ID))).not.toBeInTheDocument();
    });

    it('a file over 100 KB, not JSON or without a secret says its sentence', async () => {
      open();
      await toFile();
      await choose(fileOf('x'.repeat(GOOGLE_FILE_MAX_BYTES + 1)));
      expect(await screen.findByRole('alert')).toHaveTextContent(texts.fileNotGoogle);
      await choose(fileOf('kein JSON'));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(texts.fileNotGoogle));
      await choose(fileOf(JSON.stringify({ installed: { client_id: CLIENT_ID } })));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(texts.fileNoSecret));
      expect(screen.queryByRole('button', { name: texts.save })).not.toBeInTheDocument();
      // A good file takes the sentence away.
      await choose(googleFile());
      await screen.findByText(texts.fileRead(CLIENT_ID));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(saveGoogleClient).not.toHaveBeenCalled();
    });

    it('values that break the rules of the two fields show clientIdError or clientSecretError', async () => {
      vi.mocked(saveGoogleClient)
        .mockRejectedValueOnce(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'clientId' }))
        .mockRejectedValueOnce(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'clientSecret' }));
      open();
      await toFile();
      await choose(googleFile('abc', 'kurz'));
      await press(texts.save);
      expect(await screen.findByRole('alert')).toHaveTextContent(texts.clientIdError);
      await press(texts.save);
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(texts.clientSecretError));
      expect(saveGoogleClient).toHaveBeenNthCalledWith(2, 'abc', 'kurz');
    });

    it('the secret from the file is never in the page text, in localStorage or in a console call, and is gone after saving and after cancelling', async () => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name));
      const nowhere = () => {
        expect(document.body.textContent).not.toContain(CLIENT_SECRET);
        expect(document.body.innerHTML).not.toContain(CLIENT_SECRET);
        expect(JSON.stringify({ ...localStorage })).not.toContain(CLIENT_SECRET);
        expect(JSON.stringify({ ...sessionStorage })).not.toContain(CLIENT_SECRET);
        expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data))).not.toContain(CLIENT_SECRET);
        for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(CLIENT_SECRET);
      };
      vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
      open();
      await toFile();
      await choose(googleFile());
      await screen.findByText(texts.fileRead(CLIENT_ID));
      nowhere();
      await press(texts.save);
      await screen.findByText(texts.current(CLIENT_ID));
      nowhere();

      // Replacing: a file read, then „Abbrechen": the next „Ersetzen" starts empty.
      await press(texts.replace);
      await choose(googleFile(OTHER_CLIENT_ID, CLIENT_SECRET));
      await screen.findByText(texts.fileRead(OTHER_CLIENT_ID));
      await press(t.common.cancel);
      nowhere();
      expect(screen.queryByText(texts.fileRead(OTHER_CLIENT_ID))).not.toBeInTheDocument();
      await press(texts.replace);
      expect(idField()).toHaveValue(CLIENT_ID);
      expect(secretField()).toHaveValue('');
      nowhere();
      expect(saveGoogleClient).toHaveBeenCalledTimes(1);
      for (const spy of spies) spy.mockRestore();
    });
  });

  it('Stattdessen die zwei Werte von Hand eintragen opens the two fields as before', async () => {
    vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
    open();
    await toFile();
    await press(texts.byHand);
    await typeBoth(CLIENT_ID, CLIENT_SECRET);
    await press(texts.save);
    await screen.findByText(texts.saved);
    expect(saveGoogleClient).toHaveBeenCalledExactlyOnceWith(CLIENT_ID, CLIENT_SECRET);
  });

  it('with a client: the steps folded under Die Schritte bei Google noch einmal zeigen; Ersetzen opens them at step 4 with the fields', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    open();
    await screen.findByText(texts.current(CLIENT_ID));
    // While a client stands the way is folded away (T6.1), the fields closed.
    const again = screen.getByText(texts.stepsAgain).closest('details');
    expect(again).not.toBeNull();
    expect(again).not.toHaveAttribute('open');
    expect(again).toContainElement(track());
    expect(screen.queryByLabelText(texts.clientId)).not.toBeInTheDocument();
    await press(texts.replace);
    expect(again).toHaveAttribute('open');
    expect(screen.getByRole('heading', { level: 2, name: googleWay[3]!.heading })).toBeInTheDocument();
    expect(screen.getByLabelText(texts.chooseFile)).toBeInTheDocument();
    expect(idField()).toHaveValue(CLIENT_ID);
    expect(secretField()).toBeInTheDocument();
  });

  it('keeps its exports: the query of the client under its key, and the two keys of the browser', async () => {
    expect(GOOGLE_CLIENT_KEY).toEqual(['google-client']);
    expect(GOOGLE_STEPS_KEY).toBe('ub-google-steps');
    expect(GOOGLE_STEP_KEY).toBe('ub-google-step');
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Probe() {
      const query = useGoogleClient();
      return <p>{query.data === undefined ? '' : String(query.data.clientId)}</p>;
    }
    render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('null')).toBeInTheDocument();
    expect(getGoogleClient).toHaveBeenCalledTimes(1);
  });
});
