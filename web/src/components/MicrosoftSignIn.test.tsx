import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, dropSignIn, finishSignIn, startSignIn } from '../api.ts';
import { t } from '../strings.ts';
import { MicrosoftSignIn } from './MicrosoftSignIn.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  startSignIn: vi.fn(),
  finishSignIn: vi.fn(),
  dropSignIn: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const LOGIN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=b15665d9-eda6-4092-8539-0eec376afd59&state=Zustand_1';
const LOGIN_URL_2 = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=b15665d9-eda6-4092-8539-0eec376afd59&state=Zustand_2';
/** Made up, shaped like what Microsoft hands out: never to be seen anywhere but in the field. */
const CODE = 'M.C552_BAY.2.U.6f1d1e2a-0000-4c3b-9d7e-geheimer-code';
const ADDRESS = `http://localhost:53682/?code=${CODE}&state=Zustand_1`;

const onSignedIn = vi.fn();
const codes = t.errors.codes;

function pending<T>() {
  let settle: (value: T) => void = () => undefined;
  let fail: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { promise, settle, fail };
}

const button = (name: string) => screen.getByRole('button', { name });
const press = (name: string) => userEvent.click(button(name));
const addressField = () => screen.getByLabelText(t.oneDrive.address);

function open(props: { disabled?: boolean; notice?: string } = {}) {
  return render(
    <main>
      <MicrosoftSignIn onSignedIn={onSignedIn} {...props} />
    </main>,
  );
}

/** „Bei Microsoft anmelden" with the answer `s1` and the first page. */
async function started(id = 's1', loginUrl = LOGIN_URL) {
  vi.mocked(startSignIn).mockResolvedValueOnce({ signInId: id, loginUrl });
  await press(t.oneDrive.signIn);
  await screen.findByRole('link', { name: t.oneDrive.openPage });
}

async function pasteAndFinish(address = ADDRESS) {
  await userEvent.click(addressField());
  await userEvent.paste(address);
  await press(t.oneDrive.finish);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(dropSignIn).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MicrosoftSignIn', () => {
  it('the steps are a numbered list', async () => {
    vi.mocked(startSignIn).mockResolvedValueOnce({ signInId: 's1', loginUrl: LOGIN_URL });
    open();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    await press(t.oneDrive.signIn);
    await screen.findByRole('link', { name: t.oneDrive.openPage });
    const list = screen.getByRole('list');
    expect(list.tagName).toBe('OL');
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([t.oneDrive.step1, t.oneDrive.step2, t.oneDrive.step3]);
  });

  it('shows the link to Microsoft\'s page and the three steps after the start', async () => {
    const start = pending<{ signInId: string; loginUrl: string }>();
    vi.mocked(startSignIn).mockReturnValueOnce(start.promise);
    open();
    expect(screen.getByText(t.oneDrive.signInHeading)).toBeInTheDocument();
    // Before the start: no link, no steps, no field.
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText(t.oneDrive.step1)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(t.oneDrive.address)).not.toBeInTheDocument();

    await press(t.oneDrive.signIn);
    expect(screen.getByRole('status')).toHaveTextContent(t.oneDrive.starting);
    expect(button(t.oneDrive.signIn)).toHaveAttribute('aria-disabled', 'true');
    await press(t.oneDrive.signIn);
    expect(startSignIn).toHaveBeenCalledTimes(1);
    await act(async () => start.settle({ signInId: 's1', loginUrl: LOGIN_URL }));

    const link = screen.getByRole('link', { name: t.oneDrive.openPage });
    expect(link).toHaveAttribute('href', LOGIN_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')?.split(' ')).toEqual(expect.arrayContaining(['noopener', 'noreferrer']));
    for (const step of [t.oneDrive.step1, t.oneDrive.step2, t.oneDrive.step3, t.oneDrive.waitNote]) {
      expect(screen.getByText(step)).toBeInTheDocument();
    }
    // The address of Microsoft's page is a link only, never text on the page.
    expect(document.body.textContent).not.toContain('login.microsoftonline');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    const field = addressField();
    expect(field).toHaveAttribute('type', 'text');
    expect(field).toHaveAttribute('autocomplete', 'off');
    expect(field).toHaveAttribute('spellcheck', 'false');
    expect(button(t.oneDrive.signIn)).not.toHaveAttribute('aria-disabled');
  });

  it('finishes with the pasted address, hands the sign-in over and forgets the address', async () => {
    const finish = pending<void>();
    vi.mocked(finishSignIn).mockReturnValueOnce(finish.promise);
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    const warn = vi.spyOn(console, 'warn');
    const view = open();
    await started();
    await pasteAndFinish();
    expect(finishSignIn).toHaveBeenCalledExactlyOnceWith('s1', ADDRESS);
    expect(screen.getByRole('status')).toHaveTextContent(t.oneDrive.finishing);
    expect(button(t.oneDrive.finish)).toHaveAttribute('aria-disabled', 'true');
    expect(button(t.oneDrive.signIn)).toHaveAttribute('aria-disabled', 'true');
    expect(addressField()).toHaveAttribute('readonly');
    await press(t.oneDrive.finish);
    expect(finishSignIn).toHaveBeenCalledTimes(1);
    await act(async () => finish.settle());
    expect(onSignedIn).toHaveBeenCalledExactlyOnceWith('s1');
    // The sign-in is the caller's now: the link and the field are gone, and going away drops nothing.
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(t.oneDrive.address)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(CODE);
    view.unmount();
    expect(dropSignIn).not.toHaveBeenCalled();
    expect(JSON.stringify([log.mock.calls, error.mock.calls, warn.mock.calls])).not.toContain(CODE);
    expect(JSON.stringify({ ...localStorage })).not.toContain(CODE);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(CODE);
    expect(window.location.href).not.toContain(CODE);
  });

  it('finishes with Enter in the address field', async () => {
    vi.mocked(finishSignIn).mockResolvedValueOnce(undefined);
    open();
    await started();
    await userEvent.click(addressField());
    await userEvent.paste(ADDRESS);
    await userEvent.keyboard('{Enter}');
    expect(finishSignIn).toHaveBeenCalledExactlyOnceWith('s1', ADDRESS);
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith('s1'));
  });

  it('asks for the address before it sends anything', async () => {
    open();
    await started();
    await press(t.oneDrive.finish);
    expect(screen.getByText(t.oneDrive.addressMissing)).toBeInTheDocument();
    expect(addressField()).toHaveAccessibleDescription(t.oneDrive.addressMissing);
    expect(finishSignIn).not.toHaveBeenCalled();
  });

  it('puts a wrong or old address at the field and every other refusal above the button', async () => {
    open();
    await started();
    // A wrong address: at the field; the sign-in goes on.
    vi.mocked(finishSignIn).mockRejectedValueOnce(new ApiFailure(400, 'signin_wrong_address'));
    await pasteAndFinish('https://example.org/');
    expect(await screen.findByText(codes.signin_wrong_address)).toBeInTheDocument();
    expect(addressField()).toHaveAccessibleDescription(codes.signin_wrong_address);
    expect(addressField()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('link', { name: t.oneDrive.openPage })).toBeInTheDocument();

    // An address of an earlier sign-in: at the field as well.
    vi.mocked(finishSignIn).mockRejectedValueOnce(new ApiFailure(400, 'signin_other_state'));
    await userEvent.clear(addressField());
    await pasteAndFinish();
    expect(await screen.findByText(codes.signin_other_state)).toBeInTheDocument();
    expect(screen.queryByText(codes.signin_wrong_address)).not.toBeInTheDocument();
    expect(addressField()).toHaveAccessibleDescription(codes.signin_other_state);

    // Microsoft broke off: above the button; the sign-in goes on, the page can be opened again.
    vi.mocked(finishSignIn).mockRejectedValueOnce(new ApiFailure(409, 'signin_cancelled'));
    await press(t.oneDrive.finish);
    const cancelled = await screen.findByText(codes.signin_cancelled);
    expect(screen.queryByText(codes.signin_other_state)).not.toBeInTheDocument();
    expect(addressField()).not.toHaveAttribute('aria-invalid');
    expect(cancelled.compareDocumentPosition(button(t.oneDrive.finish)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('link', { name: t.oneDrive.openPage })).toBeInTheDocument();

    // It goes on: the next press finishes this very sign-in.
    vi.mocked(finishSignIn).mockResolvedValueOnce(undefined);
    await press(t.oneDrive.finish);
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith('s1'));
    expect(screen.queryByText(codes.signin_cancelled)).not.toBeInTheDocument();
    expect(startSignIn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['signin_code_refused', 409],
    ['signin_failed', 500],
    ['signin_timed_out', 504],
    ['onedrive_no_drive', 409],
    ['signin_not_found', 404],
  ] as const)('ends the sign-in on %s: its sentence above \u201eBei Microsoft anmelden\u201c, no link, an empty field', async (code, status) => {
    open();
    await started();
    vi.mocked(finishSignIn).mockRejectedValueOnce(new ApiFailure(status, code));
    await pasteAndFinish();
    const sentence = await screen.findByText(codes[code]);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(t.oneDrive.address)).not.toBeInTheDocument();
    expect(sentence.compareDocumentPosition(button(t.oneDrive.signIn)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(CODE);
    expect(onSignedIn).not.toHaveBeenCalled();
    // A new start takes the sentence of the old sign-in away; the field of the new one is empty.
    await started('s2', LOGIN_URL_2);
    expect(screen.queryByText(codes[code])).not.toBeInTheDocument();
    expect(addressField()).toHaveValue('');
  });

  it('keeps the sign-in after a network failure, with the sentence above the button', async () => {
    open();
    await started();
    vi.mocked(finishSignIn).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await pasteAndFinish();
    expect(await screen.findByText(t.errors.network)).toBeInTheDocument();
    expect(addressField()).toHaveValue(ADDRESS);
    expect(screen.getByRole('link', { name: t.oneDrive.openPage })).toBeInTheDocument();
  });

  it('says why the start failed, and takes it back at the next start', async () => {
    open();
    vi.mocked(startSignIn).mockRejectedValueOnce(new ApiFailure(409, 'signin_port_busy'));
    await press(t.oneDrive.signIn);
    expect(await screen.findByText(codes.signin_port_busy)).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    await started();
    expect(screen.queryByText(codes.signin_port_busy)).not.toBeInTheDocument();
  });

  it('shows the sentence it is given until a new start', async () => {
    open({ notice: codes.signin_not_found });
    expect(screen.getByText(codes.signin_not_found)).toBeInTheDocument();
    await started();
    expect(screen.queryByText(codes.signin_not_found)).not.toBeInTheDocument();
  });

  it.each([
    'https://login.microsoftonline.com.example.org/x',
    'http://login.microsoftonline.com/x',
    'https://login.microsoftonline.com@example.org/x',
    'javascript:alert(1)',
    '',
  ])('makes no link of an address that is not Microsoft\u2019s (%s)', async (loginUrl) => {
    open();
    vi.mocked(startSignIn).mockResolvedValueOnce({ signInId: 's1', loginUrl });
    await press(t.oneDrive.signIn);
    expect(await screen.findByText(codes.signin_failed)).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('javascript:');
    expect(document.body.innerHTML).not.toContain('example.org');
    expect(dropSignIn).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('drops the sign-in when it goes away or starts anew', async () => {
    const view = open();
    await started('s1');
    expect(dropSignIn).not.toHaveBeenCalled();
    // A new start: the old one is dropped first.
    vi.mocked(startSignIn).mockResolvedValueOnce({ signInId: 's2', loginUrl: LOGIN_URL_2 });
    await press(t.oneDrive.signIn);
    await waitFor(() => expect(screen.getByRole('link', { name: t.oneDrive.openPage })).toHaveAttribute('href', LOGIN_URL_2));
    expect(dropSignIn).toHaveBeenCalledExactlyOnceWith('s1');
    expect(vi.mocked(dropSignIn).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(startSignIn).mock.invocationCallOrder[1]!);
    // Going away drops the one it holds.
    view.unmount();
    expect(dropSignIn).toHaveBeenCalledTimes(2);
    expect(dropSignIn).toHaveBeenLastCalledWith('s2');
  });

  it('drops a sign-in whose start answers after it went away, and shows nothing of it', async () => {
    const start = pending<{ signInId: string; loginUrl: string }>();
    vi.mocked(startSignIn).mockReturnValueOnce(start.promise);
    const error = vi.spyOn(console, 'error');
    const view = open();
    await press(t.oneDrive.signIn);
    view.unmount();
    expect(dropSignIn).not.toHaveBeenCalled();
    await act(async () => start.settle({ signInId: 's1', loginUrl: LOGIN_URL }));
    expect(dropSignIn).toHaveBeenCalledExactlyOnceWith('s1');
    expect(error).not.toHaveBeenCalled();
  });

  it('drops a sign-in only once its finish has answered, when it went away meanwhile', async () => {
    const finish = pending<void>();
    vi.mocked(finishSignIn).mockReturnValueOnce(finish.promise);
    const view = open();
    await started('s1');
    await pasteAndFinish();
    view.unmount();
    // Never while a request that uses it is out.
    expect(dropSignIn).not.toHaveBeenCalled();
    await act(async () => finish.settle());
    expect(dropSignIn).toHaveBeenCalledExactlyOnceWith('s1');
    // Nobody to hand it to.
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it('locks everything while it is disabled', async () => {
    const view = open();
    await started();
    view.rerender(
      <main>
        <MicrosoftSignIn onSignedIn={onSignedIn} disabled />
      </main>,
    );
    expect(button(t.oneDrive.signIn)).toHaveAttribute('aria-disabled', 'true');
    expect(button(t.oneDrive.finish)).toHaveAttribute('aria-disabled', 'true');
    expect(addressField()).toHaveAttribute('readonly');
    await press(t.oneDrive.signIn);
    await press(t.oneDrive.finish);
    expect(startSignIn).toHaveBeenCalledTimes(1);
    expect(finishSignIn).not.toHaveBeenCalled();
  });

  it('loads the session again when it has ended', async () => {
    open();
    vi.mocked(startSignIn).mockRejectedValueOnce(new ApiFailure(401, 'not_logged_in'));
    await press(t.oneDrive.signIn);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });
});
