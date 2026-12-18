import type { GoogleClientView } from '@api';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, getGoogleClient, removeGoogleClient, saveGoogleClient } from '../api.ts';
import { GOOGLE_STEP_KEY, GOOGLE_STEPS_KEY } from '../components/GoogleAccess.tsx';
import { GOOGLE_FILE_MAX_BYTES } from '../lib/google-client-file.ts';
import { googleWay, t } from '../strings.ts';
import { GoogleSetup } from './GoogleSetup.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getGoogleClient: vi.fn(),
  saveGoogleClient: vi.fn(),
  removeGoogleClient: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const way = t.googleWay;
const access = t.googleAccess;
const codes = t.errors.codes;
/** Made up, shaped like Google's but shorter on purpose. The secret must never be text on the page. */
const CLIENT_ID = '111111111111-madeupclientidforthetests1.apps.googleusercontent.com';
const OTHER_CLIENT_ID = '222222222222-anothermadeupclientidhere2.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-MadeUp-Secret-0004';

let client: QueryClient;
const targetsAsked = vi.fn(() => Promise.resolve([]));
const overviewAsked = vi.fn(() => Promise.resolve({}));

/** Where „Google Drive als Ziel anlegen" leads: the settings, here only what the router hands over. */
function SettingsProbe() {
  const location = useLocation();
  return <p data-testid="settings">{`${location.pathname}${location.hash} ${JSON.stringify(location.state)}`}</p>;
}

/** Two queries of the settings, so that the test sees when they are asked again. */
function Queries() {
  useQuery({ queryKey: ['targets'], queryFn: targetsAsked });
  useQuery({ queryKey: ['overview'], queryFn: overviewAsked });
  return null;
}

function open() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/einstellungen/google']}>
        <Queries />
        <main>
          <Routes>
            <Route path="/einstellungen/google" element={<GoogleSetup />} />
            <Route path="/einstellungen" element={<SettingsProbe />} />
          </Routes>
        </main>
      </MemoryRouter>
    </QueryClientProvider>,
  );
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

const region = () => screen.getByRole('region', { name: access.heading });
const track = () => screen.getByRole('list', { name: way.track });
const station = (n: number) => within(track()).getByRole('button', { name: new RegExp(`^${n}\\. `) });
const button = (name: string) => screen.getByRole('button', { name });
const press = (name: string) => userEvent.click(button(name));
const idField = () => screen.getByLabelText(access.clientId);
const secretField = () => screen.getByLabelText(access.clientSecret);
const fileOf = (content: string) => new File([content], 'client_secret_1.json', { type: 'application/json' });
const googleFile = (id = CLIENT_ID, secret = CLIENT_SECRET) =>
  fileOf(JSON.stringify({ installed: { client_id: id, client_secret: secret, project_id: 'p', auth_uri: 'https://a' } }));
const choose = (file: File) => userEvent.upload(screen.getByLabelText(access.chooseFile), file);

/**
 * The selectors of every rule of the app's sheets (at any width: media queries included) that hides the element or one
 * of its ancestors. jsdom applies no sheet, so the rules are read as text.
 */
function hidingRules(element: Element): string[] {
  const dir = join(import.meta.dirname, '../styles');
  const found: string[] = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.css'))) {
    const css = readFileSync(join(dir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/display:\s*none|visibility:\s*hidden/.test(body!)) continue;
      for (const selector of selectors!.split(',').map((one) => one.trim())) {
        if (selector.includes('::') || selector.startsWith('@')) continue;
        if (element.closest(selector) !== null) found.push(selector);
      }
    }
  }
  return found;
}

beforeEach(() => {
  vi.resetAllMocks();
  targetsAsked.mockImplementation(() => Promise.resolve([]));
  overviewAsked.mockImplementation(() => Promise.resolve({}));
  vi.mocked(getGoogleClient).mockResolvedValue({ clientId: null });
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  client.clear();
});

describe('GoogleSetup', () => {
  it('h1 Google Drive verbinden, the link Zurück zu den Zielen to /einstellungen#ziele, intro, account, changes', async () => {
    open();
    expect(screen.getByRole('heading', { level: 1, name: way.title })).toBeInTheDocument();
    const back = screen.getByRole('link', { name: way.back });
    expect(back).toHaveAttribute('href', '/einstellungen#ziele');
    // No word of the navigation in its name (T2.8).
    expect(back.textContent).not.toMatch(/Übersicht|Wiederherstellen|Protokoll|Einstellungen/);
    expect(screen.getByText(way.intro)).toBeInTheDocument();
    expect(screen.getByText(way.account)).toBeInTheDocument();
    expect(way.account).toContain('Heißt einer etwas anders, nimm den, der am besten passt.');
    expect(await screen.findByText(way.changes)).toBeInTheDocument();
    // Without an access: no box, the track and the first step at once.
    expect(screen.queryByText(access.stepsAgain)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: access.replace })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: googleWay[0]!.heading })).toBeInTheDocument();
    await userEvent.click(back);
    expect(screen.getByTestId('settings')).toHaveTextContent('/einstellungen#ziele null');
  });

  it('the half sentence about a button named a bit differently stands at every width: in account, which no sheet hides (I1)', async () => {
    open();
    await screen.findByRole('heading', { level: 2, name: googleWay[0]!.heading });
    const account = screen.getByText(way.account);
    // Not in the sketch, which a phone does not show.
    expect(account.closest('.gw-figure')).toBeNull();
    expect(hidingRules(account)).toEqual([]);
    // The sketch's sentence is the one a phone loses, and it no longer carries the half sentence.
    expect(hidingRules(screen.getByText(way.changes))).toEqual(['.gw-figure']);
  });

  it('says Lädt … in the region Google-Zugang while the stored access loads (M5)', async () => {
    const answer = pending<GoogleClientView>();
    vi.mocked(getGoogleClient).mockReturnValueOnce(answer.promise);
    open();
    expect(within(region()).getByText(t.common.loading)).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: way.track })).not.toBeInTheDocument();
    await act(async () => answer.settle({ clientId: null }));
    expect(await screen.findByRole('list', { name: way.track })).toBeInTheDocument();
    expect(screen.queryByText(t.common.loading)).not.toBeInTheDocument();
  });

  it('with a stored access: the box Eingetragen with Ersetzen and Entfernen before the track, track and steps in a details stepsAgain', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    open();
    const line = await screen.findByText(access.current(CLIENT_ID));
    expect(screen.getByText(access.replaceNote)).toBeInTheDocument();
    const replace = button(access.replace);
    const remove = button(access.remove);
    const again = screen.getByText(access.stepsAgain).closest('details')!;
    expect(again).not.toBeNull();
    expect(again).not.toHaveAttribute('open');
    for (const before of [line, replace, remove]) {
      expect(before.compareDocumentPosition(again) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(again).toContainElement(track());
    expect(again).toContainElement(screen.getByRole('heading', { level: 2, name: googleWay[0]!.heading }));
    // A click on the summary opens it.
    await userEvent.click(screen.getByText(access.stepsAgain));
    expect(again).toHaveAttribute('open');
    await userEvent.click(screen.getByText(access.stepsAgain));
    expect(again).not.toHaveAttribute('open');

    // „Ersetzen": the steps open at step 4, the fields with the stored client id, the focus in the first.
    await press(access.replace);
    expect(again).toHaveAttribute('open');
    expect(screen.getByRole('heading', { level: 2, name: googleWay[3]!.heading })).toBeInTheDocument();
    expect(again).toContainElement(idField());
    expect(idField()).toHaveValue(CLIENT_ID);
    expect(idField()).toHaveFocus();
    expect(secretField()).toHaveValue('');
  });

  it('the region Google-Zugang holds the box, the track, the step, the form and the status lines (P9)', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
    open();
    await screen.findByText(access.current(CLIENT_ID));
    const part = region();
    expect(part.tagName).toBe('SECTION');
    expect(part).toContainElement(screen.getByText(access.current(CLIENT_ID)));
    expect(part).toContainElement(track());
    expect(part).toContainElement(screen.getByRole('heading', { level: 2, name: googleWay[0]!.heading }));
    expect(part).toContainElement(screen.getByRole('status'));
    await press(access.replace);
    expect(part).toContainElement(screen.getByLabelText(access.chooseFile));
    await userEvent.type(secretField(), CLIENT_SECRET);
    await press(access.save);
    expect(await within(part).findByText(access.saved)).toBeInTheDocument();
    expect(within(part).getByText(access.savedNext)).toBeInTheDocument();
    expect(within(part).getByRole('button', { name: way.savedGo })).toBeInTheDocument();
    // The head of the page stands outside it.
    expect(part).not.toContainElement(screen.getByRole('heading', { level: 1 }));
  });

  it('everything the part Google-Zugang offered is on the page (T6.5 1 to 9)', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name));
    const save = pending<GoogleClientView>();
    vi.mocked(saveGoogleClient)
      .mockRejectedValueOnce(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'clientId' }))
      .mockRejectedValueOnce(new ApiFailure(409, 'gdrive_client_not_found'))
      .mockReturnValueOnce(save.promise);
    const view = open();
    // 1. The query of the stored client, under its key.
    await screen.findByRole('heading', { level: 2, name: googleWay[0]!.heading });
    expect(client.getQueryData(['google-client'])).toEqual({ clientId: null });
    await userEvent.click(station(4));

    // 2. The file of Google, read in the browser; the input keeps nothing; its two sentences; read: no secret field.
    const input = screen.getByLabelText<HTMLInputElement>(access.chooseFile);
    expect(input).toHaveAttribute('type', 'file');
    await choose(fileOf('x'.repeat(GOOGLE_FILE_MAX_BYTES + 1)));
    expect(await screen.findByRole('alert')).toHaveTextContent(access.fileNotGoogle);
    await choose(fileOf(JSON.stringify({ installed: { client_id: CLIENT_ID } })));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(access.fileNoSecret));
    await choose(googleFile());
    expect(await screen.findByText(access.fileRead(CLIENT_ID))).toBeInTheDocument();
    expect(input.value).toBe('');
    expect(screen.queryByLabelText(access.clientSecret)).not.toBeInTheDocument();

    // 3. By hand: the two fields with their hints; the secret as a password the browser does not offer to keep.
    await press(access.byHand);
    expect(idField()).toHaveFocus();
    expect(idField()).toHaveAccessibleDescription(access.clientIdHint);
    expect(secretField()).toHaveAttribute('type', 'password');
    expect(secretField()).toHaveAttribute('autocomplete', 'new-password');
    expect(secretField()).toHaveAccessibleDescription(access.clientSecretHint);

    // 4. „Speichern": a wrong form at its field with the focus; another refusal above the button, the typed stays.
    await userEvent.clear(idField());
    await userEvent.type(idField(), 'abc');
    await userEvent.clear(secretField());
    await userEvent.type(secretField(), CLIENT_SECRET);
    await press(access.save);
    await waitFor(() => expect(idField()).toHaveAttribute('aria-invalid', 'true'));
    expect(idField()).toHaveAccessibleDescription(`${access.clientIdError} ${access.clientIdHint}`);
    expect(idField()).toHaveFocus();
    await userEvent.clear(idField());
    await userEvent.type(idField(), CLIENT_ID);
    await press(access.save);
    expect(await screen.findByRole('alert')).toHaveTextContent(codes.gdrive_client_not_found);
    expect(idField()).toHaveValue(CLIENT_ID);
    expect(secretField()).toHaveValue(CLIENT_SECRET);

    // 5. The status line: saving …
    await press(access.save);
    expect(screen.getByRole('status')).toHaveTextContent(access.saving);
    // 7. The secret only in the field's state: never stored, never in the address, never in a console call.
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(CLIENT_SECRET);
    await act(async () => save.settle({ clientId: CLIENT_ID }));
    // … saved, the focus on the line of the client.
    expect(screen.getByRole('status')).toHaveTextContent(access.saved);
    const line = screen.getByText(access.current(CLIENT_ID));
    expect(line).toHaveFocus();
    expect(document.body.innerHTML).not.toContain(CLIENT_SECRET);
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(CLIENT_SECRET);
    // 9. After saving: the next step and its button.
    expect(screen.getByText(access.savedNext)).toBeInTheDocument();
    expect(button(way.savedGo)).toHaveClass('sb-btn-main');

    // 6. With the access: replaceNote, „Ersetzen" (above), and „Entfernen" with its status lines and the focus.
    expect(screen.getByText(access.replaceNote)).toBeInTheDocument();
    const removal = pending<undefined>();
    vi.mocked(removeGoogleClient).mockRejectedValueOnce(new ApiFailure(409, 'gdrive_client_in_use')).mockReturnValueOnce(removal.promise);
    await press(access.remove);
    expect(await screen.findByRole('alert')).toHaveTextContent(codes.gdrive_client_in_use);
    await press(access.remove);
    expect(screen.getByRole('status')).toHaveTextContent(access.removing);
    expect(button(access.remove)).toHaveAttribute('aria-disabled', 'true');
    await act(async () => removal.settle(undefined));
    expect(screen.getByRole('status')).toHaveTextContent(access.removed);
    expect(screen.getByText(access.none)).toHaveFocus();
    expect(client.getQueryData(['google-client'])).toEqual({ clientId: null });
    expect(screen.queryByText(access.savedNext)).not.toBeInTheDocument();

    // 8. An answer after the page went away changes nothing.
    await userEvent.click(station(4));
    await press(access.byHand);
    const late = pending<GoogleClientView>();
    vi.mocked(saveGoogleClient).mockReturnValueOnce(late.promise);
    await userEvent.type(idField(), CLIENT_ID);
    await userEvent.type(secretField(), CLIENT_SECRET);
    await press(access.save);
    view.unmount();
    await act(async () => late.fail(new ApiFailure(401, 'not_logged_in')));
    expect(refresh).toHaveBeenCalledTimes(1);
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(CLIENT_SECRET);
      spy.mockRestore();
    }
  });

  it('after saving: both keys are empty, savedNext and the button savedGo, which goes to /einstellungen#ziele with state { addTarget: gdrive }', async () => {
    localStorage.setItem(GOOGLE_STEPS_KEY, '[1,2,3]');
    localStorage.setItem(GOOGLE_STEP_KEY, '4');
    vi.mocked(saveGoogleClient).mockResolvedValueOnce({ clientId: CLIENT_ID });
    open();
    await screen.findByRole('heading', { level: 2, name: googleWay[3]!.heading });
    expect(screen.queryByText(access.savedNext)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: way.savedGo })).not.toBeInTheDocument();
    await choose(googleFile());
    await screen.findByText(access.fileRead(CLIENT_ID));
    await press(access.save);
    expect(await screen.findByText(access.savedNext)).toBeInTheDocument();
    expect(localStorage.getItem(GOOGLE_STEPS_KEY)).toBeNull();
    expect(localStorage.getItem(GOOGLE_STEP_KEY)).toBeNull();
    // The steps are folded away under the box now, back at step 1 with nothing done.
    const again = screen.getByText(access.stepsAgain).closest('details')!;
    expect(again).not.toHaveAttribute('open');
    expect(within(track()).getAllByRole('button').map((stop) => stop.getAttribute('aria-label'))).toEqual(
      way.stations.map((label, at) => way.station(at + 1, label, false)),
    );
    await press(way.savedGo);
    expect(screen.getByTestId('settings')).toHaveTextContent('/einstellungen#ziele {"addTarget":"gdrive"}');
    expect(screen.getByTestId('settings').textContent).not.toContain(CLIENT_SECRET);
  });

  it('after saving the queries targets and overview are asked again, after a refusal not (P19)', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    vi.mocked(saveGoogleClient)
      .mockRejectedValueOnce(new ApiFailure(409, 'gdrive_client_refused'))
      .mockResolvedValueOnce({ clientId: CLIENT_ID });
    open();
    await screen.findByText(access.current(CLIENT_ID));
    await waitFor(() => expect(targetsAsked).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(overviewAsked).toHaveBeenCalledTimes(1));
    await press(access.replace);
    await userEvent.type(secretField(), CLIENT_SECRET);
    await press(access.save);
    expect(await screen.findByRole('alert')).toHaveTextContent(codes.gdrive_client_refused);
    expect(targetsAsked).toHaveBeenCalledTimes(1);
    expect(overviewAsked).toHaveBeenCalledTimes(1);
    await press(access.save);
    await screen.findByText(access.saved);
    await waitFor(() => expect(targetsAsked).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(overviewAsked).toHaveBeenCalledTimes(2));
  });

  it('an answer after leaving the page changes nothing on screen, but asks targets and overview again (M3)', async () => {
    const save = pending<GoogleClientView>();
    vi.mocked(saveGoogleClient).mockReturnValueOnce(save.promise);
    const error = vi.spyOn(console, 'error');
    const view = open();
    await screen.findByRole('heading', { level: 2, name: googleWay[0]!.heading });
    await waitFor(() => expect(targetsAsked).toHaveBeenCalledTimes(1));
    await userEvent.click(station(4));
    await press(access.byHand);
    await userEvent.type(idField(), OTHER_CLIENT_ID);
    await userEvent.type(secretField(), CLIENT_SECRET);
    await press(access.save);
    // He leaves for the settings by the link while Google is asked.
    await userEvent.click(screen.getByRole('link', { name: way.back }));
    expect(screen.getByTestId('settings')).toBeInTheDocument();
    await act(async () => save.settle({ clientId: OTHER_CLIENT_ID }));
    // Still the settings; nothing said; the steps of the page stay as they were.
    expect(screen.getByTestId('settings')).toHaveTextContent('/einstellungen#ziele null');
    expect(screen.queryByText(access.saved)).not.toBeInTheDocument();
    // But the access is saved: the targets and the overview are asked again, so a card refused by Google says what
    // the app finds now.
    await waitFor(() => expect(targetsAsked).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(overviewAsked).toHaveBeenCalledTimes(2));
    expect(client.getQueryData(['google-client'])).toEqual({ clientId: OTHER_CLIENT_ID });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
    view.unmount();
  });
});
