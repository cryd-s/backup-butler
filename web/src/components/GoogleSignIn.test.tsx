import type { GoogleSignInStartResponse, GoogleSignInState } from '@api';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { ApiFailure, dropGoogleSignIn, googleSignInState, SIGN_IN_POLL_MS, startGoogleSignIn } from '../api.ts';
import { t } from '../strings.ts';
import { GoogleSignIn } from './GoogleSignIn.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  startGoogleSignIn: vi.fn(),
  googleSignInState: vi.fn(),
  dropGoogleSignIn: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const texts = t.googleDrive;
const codes = t.errors.codes;
const VERIFICATION_URL = 'https://www.google.com/device';
const USER_CODE = 'WDJB-MJHT';
const USER_CODE_2 = 'QXRT-PLMK';
/** 14:15 in the browser's own time: the page names it so. */
const EXPIRES_AT = new Date(2026, 11, 3, 14, 15, 30).toISOString();

const onSignedIn = vi.fn();

function pending<T>() {
  let settle: (value: T) => void = () => undefined;
  let fail: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { promise, settle, fail };
}

const answer = (signInId: string, userCode = USER_CODE): GoogleSignInStartResponse => ({
  signInId, userCode, verificationUrl: VERIFICATION_URL, expiresAt: EXPIRES_AT,
});
const waiting: GoogleSignInState = { phase: 'waiting', code: null };

// Only setTimeout and clearTimeout are faked: React's own scheduling and the promises keep running.
const user = userEvent.setup({ delay: null });
const advance = (ms = SIGN_IN_POLL_MS) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const button = (name: string) => screen.getByRole('button', { name });
const press = (name: string) => user.click(button(name));

function open(props: { disabled?: boolean; notice?: string } = {}) {
  return render(
    <main>
      <GoogleSignIn onSignedIn={onSignedIn} {...props} />
    </main>,
  );
}

/** „Bei Google anmelden" with the answer of `id`: the code is on screen. */
async function started(id = 's1', userCode = USER_CODE) {
  vi.mocked(startGoogleSignIn).mockResolvedValueOnce(answer(id, userCode));
  await press(texts.signIn);
  await screen.findByText(userCode);
}

/** Nothing of a waiting sign-in is on screen. */
function expectNoSteps(userCode = USER_CODE) {
  expect(screen.queryByText(userCode)).not.toBeInTheDocument();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  for (const step of [texts.step1, texts.step2, texts.step3]) expect(screen.queryByText(step)).not.toBeInTheDocument();
  expect(screen.queryByText(texts.waiting('14:15'))).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: texts.cancel })).not.toBeInTheDocument();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // Testing Library waits with setTimeout and moves "Jest" fake timers on by itself; for these it must be told about Vitest's.
  (globalThis as { jest?: unknown }).jest = { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) };
  vi.mocked(dropGoogleSignIn).mockResolvedValue(undefined);
  vi.mocked(googleSignInState).mockResolvedValue(waiting);
});

afterEach(async () => {
  // Nothing of ours keeps asking: once the component is gone, no request goes out any more, however long the clock runs.
  cleanup();
  const asked = vi.mocked(googleSignInState).mock.calls.length;
  await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS * 5);
  expect(vi.mocked(googleSignInState).mock.calls.length).toBe(asked);
  vi.useRealTimers();
  delete (globalThis as { jest?: unknown }).jest;
});

describe('GoogleSignIn', () => {
  it('says that the sign-in is being prepared after the button, and takes the notice away', async () => {
    const start = pending<GoogleSignInStartResponse>();
    vi.mocked(startGoogleSignIn).mockReturnValueOnce(start.promise);
    open({ notice: codes.gdrive_signin_not_found });
    expect(screen.getByText(texts.signInHeading)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(codes.gdrive_signin_not_found);
    expectNoSteps();

    await press(texts.signIn);
    expect(screen.getByRole('status')).toHaveTextContent(texts.starting);
    expect(screen.queryByText(codes.gdrive_signin_not_found)).not.toBeInTheDocument();
    expect(button(texts.signIn)).toHaveAttribute('aria-disabled', 'true');
    // One start at a time.
    await press(texts.signIn);
    expect(startGoogleSignIn).toHaveBeenCalledTimes(1);
    // A way out while it starts, too.
    expect(button(texts.cancel)).toBeInTheDocument();
    await act(async () => start.settle(answer('s1')));
    expect(screen.getByText(USER_CODE)).toBeInTheDocument();
  });

  it('shows the code and Google\'s page in a new tab', async () => {
    open();
    await started();
    const link = screen.getByRole('link', { name: VERIFICATION_URL });
    expect(link).toHaveAttribute('href', VERIFICATION_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')?.split(' ')).toEqual(expect.arrayContaining(['noopener']));
    expect(screen.getByText(USER_CODE)).toBeInTheDocument();
    for (const step of [texts.step1, texts.step2, texts.step3]) expect(screen.getByText(step)).toBeInTheDocument();
    // The time comes from expiresAt, in the browser's own time.
    expect(screen.getByRole('status')).toHaveTextContent('Wartet auf die Anmeldung bei Google \u2026 Der Code gilt bis 14:15 Uhr.');
    expect(button(texts.cancel)).toBeInTheDocument();
    expect(button(texts.signIn)).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // Nothing of Microsoft.
    expect(document.body.textContent).not.toMatch(/Microsoft|OneDrive|Adresse/);
  });

  it('takes a page that is not Google\'s for no link and drops that sign-in', async () => {
    vi.mocked(startGoogleSignIn).mockResolvedValueOnce({ ...answer('s1'), verificationUrl: 'https://example.org/device' });
    open();
    await press(texts.signIn);
    expect(await screen.findByText(codes.gdrive_signin_failed)).toBeInTheDocument();
    expectNoSteps();
    expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('goes back to the button with the sentence of a refused start', async () => {
    vi.mocked(startGoogleSignIn).mockRejectedValueOnce(new ApiFailure(409, 'gdrive_client_missing'));
    open();
    await press(texts.signIn);
    expect(await screen.findByRole('alert')).toHaveTextContent(codes.gdrive_client_missing);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expectNoSteps();
    expect(button(texts.signIn)).not.toHaveAttribute('aria-disabled');
    // A limit that struck speaks of Google Drive, never of a disk.
    vi.mocked(startGoogleSignIn).mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    await press(texts.signIn);
    expect(await screen.findByRole('alert')).toHaveTextContent(texts.notConnected);
    expect(screen.queryByText(codes.gdrive_client_missing)).not.toBeInTheDocument();
    expect(screen.queryByText(codes.timed_out)).not.toBeInTheDocument();
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
  });

  it('asks every SIGN_IN_POLL_MS, one request at a time, and hands the finished sign-in over', async () => {
    open();
    await started();
    expect(googleSignInState).not.toHaveBeenCalled();
    await advance();
    expect(googleSignInState).toHaveBeenCalledExactlyOnceWith('s1');
    // A request that is out: no second one, however long it takes.
    const slow = pending<GoogleSignInState>();
    vi.mocked(googleSignInState).mockReturnValueOnce(slow.promise);
    await advance();
    expect(googleSignInState).toHaveBeenCalledTimes(2);
    await advance(SIGN_IN_POLL_MS * 3);
    expect(googleSignInState).toHaveBeenCalledTimes(2);
    await act(async () => slow.settle(waiting));
    vi.mocked(googleSignInState).mockResolvedValueOnce({ phase: 'signed_in', code: null });
    await advance();
    expect(googleSignInState).toHaveBeenCalledTimes(3);
    expect(onSignedIn).toHaveBeenCalledExactlyOnceWith('s1');
    expectNoSteps();
    // Handed over: the caller drops it now, not this component.
    await advance(SIGN_IN_POLL_MS * 3);
    expect(googleSignInState).toHaveBeenCalledTimes(3);
    cleanup();
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
  });

  it('removes the code and the steps when the sign-in fails', async () => {
    open();
    await started();
    vi.mocked(googleSignInState).mockResolvedValueOnce({ phase: 'failed', code: 'gdrive_signin_denied' });
    await advance();
    expect(screen.getByRole('alert')).toHaveTextContent(codes.gdrive_signin_denied);
    expectNoSteps();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    // The sentence stands above the button.
    expect(screen.getByRole('alert').compareDocumentPosition(button(texts.signIn)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // It asks no more: the true reason is not replaced by „nicht gefunden".
    await advance(SIGN_IN_POLL_MS * 5);
    expect(googleSignInState).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(codes.gdrive_signin_not_found)).not.toBeInTheDocument();
    expect(onSignedIn).not.toHaveBeenCalled();
    // A new start takes the sentence away.
    await started('s2', USER_CODE_2);
    expect(screen.queryByText(codes.gdrive_signin_denied)).not.toBeInTheDocument();
  });

  it('names a failed sign-in without a code with the sentence of an unexpected answer', async () => {
    open();
    await started();
    vi.mocked(googleSignInState).mockResolvedValueOnce({ phase: 'failed', code: null });
    await advance();
    expect(screen.getByRole('alert')).toHaveTextContent(codes.gdrive_signin_failed);
    expectNoSteps();
  });

  it('says so when the app no longer knows the sign-in, and drops nothing', async () => {
    open();
    await started();
    vi.mocked(googleSignInState).mockRejectedValueOnce(new ApiFailure(404, 'gdrive_signin_not_found'));
    await advance();
    expect(screen.getByRole('alert')).toHaveTextContent(codes.gdrive_signin_not_found);
    expectNoSteps();
    await advance(SIGN_IN_POLL_MS * 5);
    expect(googleSignInState).toHaveBeenCalledTimes(1);
    cleanup();
    // Gone at the app: nothing to drop.
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
  });

  it('stops asking at any other refusal, says why, drops the sign-in and loads the session again when it ended', async () => {
    open();
    await started();
    vi.mocked(googleSignInState).mockRejectedValueOnce(new ApiFailure(401, 'not_logged_in'));
    await advance();
    expect(screen.getByRole('alert')).toHaveTextContent(codes.not_logged_in);
    expectNoSteps();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');
    await advance(SIGN_IN_POLL_MS * 5);
    expect(googleSignInState).toHaveBeenCalledTimes(1);
  });

  it('is back at the button without a sentence after \u201eAbbrechen\u201c, and drops the sign-in', async () => {
    open();
    await started();
    await press(texts.cancel);
    expectNoSteps();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');
    await advance(SIGN_IN_POLL_MS * 5);
    expect(googleSignInState).not.toHaveBeenCalled();
    expect(button(texts.signIn)).not.toHaveAttribute('aria-disabled');
  });

  it('drops the sign-in when it goes away or starts anew', async () => {
    const view = open();
    await started('s1');
    // A new start: the old one is dropped, and its code goes.
    await started('s2', USER_CODE_2);
    expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');
    expect(screen.queryByText(USER_CODE)).not.toBeInTheDocument();
    // The state of the new one is asked, never the old one's.
    await advance();
    expect(googleSignInState).toHaveBeenCalledExactlyOnceWith('s2');
    // A request that is out when it goes: its answer changes nothing, and the sign-in is dropped.
    const late = pending<GoogleSignInState>();
    vi.mocked(googleSignInState).mockReturnValueOnce(late.promise);
    await advance();
    view.unmount();
    expect(dropGoogleSignIn).toHaveBeenLastCalledWith('s2');
    expect(dropGoogleSignIn).toHaveBeenCalledTimes(2);
    await act(async () => late.settle({ phase: 'signed_in', code: null }));
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it('drops a sign-in whose start answers after \u201eAbbrechen\u201c, a new start or the end, and shows nothing of it', async () => {
    const first = pending<GoogleSignInStartResponse>();
    vi.mocked(startGoogleSignIn).mockReturnValueOnce(first.promise);
    const view = open();
    await press(texts.signIn);
    await press(texts.cancel);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    await act(async () => first.settle(answer('s1')));
    expect(screen.queryByText(USER_CODE)).not.toBeInTheDocument();
    expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');

    const second = pending<GoogleSignInStartResponse>();
    vi.mocked(startGoogleSignIn).mockReturnValueOnce(second.promise);
    await press(texts.signIn);
    view.unmount();
    await act(async () => second.settle(answer('s2', USER_CODE_2)));
    expect(dropGoogleSignIn).toHaveBeenLastCalledWith('s2');
    expect(dropGoogleSignIn).toHaveBeenCalledTimes(2);
    expect(googleSignInState).not.toHaveBeenCalled();
  });

  it('ignores a refused start that answers after the component went away', async () => {
    const start = pending<GoogleSignInStartResponse>();
    vi.mocked(startGoogleSignIn).mockReturnValueOnce(start.promise);
    const error = vi.spyOn(console, 'error');
    const view = open();
    await press(texts.signIn);
    view.unmount();
    await act(async () => start.fail(new ApiFailure(409, 'gdrive_unreachable')));
    expect(error).not.toHaveBeenCalled();
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('cannot start while it is disabled', async () => {
    open({ disabled: true });
    expect(button(texts.signIn)).toHaveAttribute('aria-disabled', 'true');
    await press(texts.signIn);
    expect(startGoogleSignIn).not.toHaveBeenCalled();
  });

  // A passing failure of the state request (no answer, a 5xx, timed_out) ends nothing: he may be typing the code at
  // Google on his phone while the Wi-Fi of this tab blinks. Only once expiresAt has passed does the asking end.
  describe('through passing failures', () => {
    /** Before and after EXPIRES_AT (14:15:30), in the browser's own time. */
    const BEFORE = new Date(2026, 11, 3, 14, 0).getTime();
    const AFTER = new Date(2026, 11, 3, 14, 16).getTime();
    let clock: MockInstance<() => number>;
    const network = () => new ApiFailure(0, 'network');
    const fail = (failure: ApiFailure) => vi.mocked(googleSignInState).mockRejectedValueOnce(failure);

    beforeEach(() => {
      clock = vi.spyOn(Date, 'now').mockReturnValue(BEFORE);
    });

    afterEach(() => {
      clock.mockRestore();
    });

    /** The code, the link and the steps of `userCode` are on screen, and the page still waits. */
    function expectSteps(userCode = USER_CODE) {
      expect(screen.getByText(userCode)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: VERIFICATION_URL })).toBeInTheDocument();
      for (const step of [texts.step1, texts.step2, texts.step3]) expect(screen.getByText(step)).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent(texts.waiting('14:15'));
      expect(button(texts.cancel)).toBeInTheDocument();
    }

    it('asks on after a failure that passes, drops nothing, and hands the sign-in over', async () => {
      open();
      await started();
      await advance();
      fail(network());
      await advance();
      expect(googleSignInState).toHaveBeenCalledTimes(2);
      expectSteps();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await advance();
      expect(googleSignInState).toHaveBeenCalledTimes(3);
      vi.mocked(googleSignInState).mockResolvedValueOnce({ phase: 'signed_in', code: null });
      await advance();
      expect(googleSignInState).toHaveBeenCalledTimes(4);
      expect(onSignedIn).toHaveBeenCalledExactlyOnceWith('s1');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      cleanup();
      expect(dropGoogleSignIn).not.toHaveBeenCalled();
    });

    it('shows a sentence of its own under the code after three in a row, whatever failed, asks on, and takes it away at the next answer', async () => {
      open();
      await started();
      // A 5xx and timed_out count as network does.
      fail(new ApiFailure(500, 'internal_error'));
      await advance();
      fail(new ApiFailure(504, 'timed_out'));
      await advance();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      fail(network());
      await advance();
      expect(googleSignInState).toHaveBeenCalledTimes(3);
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(texts.notAnswering);
      expect(screen.queryByText(t.errors.network)).not.toBeInTheDocument();
      expectSteps();
      expect(screen.getByText(USER_CODE).compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // Asks on at the interval, and the sentence stays the same: a gateway's 502 is not a sentence about the log, and
      // timed_out is not one about Google (the state request never asks Google).
      fail(new ApiFailure(502, 'unknown'));
      await advance();
      expect(googleSignInState).toHaveBeenCalledTimes(4);
      expect(screen.getByRole('alert')).toHaveTextContent(texts.notAnswering);
      expect(screen.queryByText(t.errors.fallback)).not.toBeInTheDocument();
      fail(new ApiFailure(504, 'timed_out'));
      await advance();
      expect(googleSignInState).toHaveBeenCalledTimes(5);
      expect(screen.getByRole('alert')).toHaveTextContent(texts.notAnswering);
      expect(screen.queryByText(texts.notConnected)).not.toBeInTheDocument();
      expectSteps();
      // The server answers again: the sentence goes, the waiting stays.
      await advance();
      expect(googleSignInState).toHaveBeenCalledTimes(6);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expectSteps();
      // The count starts anew: two failures show nothing.
      fail(network());
      await advance();
      fail(network());
      await advance();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(dropGoogleSignIn).not.toHaveBeenCalled();
    });

    it('ends at the button with the sentence of the last failure once expiresAt has passed, and drops the sign-in once', async () => {
      open();
      await started();
      fail(network());
      await advance();
      expectSteps();
      // Three in a row: the sentence of its own under the code.
      fail(network());
      await advance();
      fail(network());
      await advance();
      expect(screen.getByRole('alert')).toHaveTextContent(texts.notAnswering);
      clock.mockReturnValue(AFTER);
      fail(new ApiFailure(502, 'unknown'));
      await advance();
      // The end says what the last failure was, not the sentence of its own.
      expect(screen.getByRole('alert')).toHaveTextContent(t.errors.fallback);
      expect(screen.queryByText(texts.notAnswering)).not.toBeInTheDocument();
      expectNoSteps();
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
      expect(screen.getByRole('alert').compareDocumentPosition(button(texts.signIn)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');
      await advance(SIGN_IN_POLL_MS * 5);
      expect(googleSignInState).toHaveBeenCalledTimes(4);
      cleanup();
      expect(dropGoogleSignIn).toHaveBeenCalledTimes(1);
    });

    it('keeps waiting past expiresAt while the server answers: the server says when the time is over', async () => {
      open();
      await started();
      clock.mockReturnValue(AFTER);
      await advance();
      expectSteps();
      vi.mocked(googleSignInState).mockResolvedValueOnce({ phase: 'failed', code: 'gdrive_signin_timed_out' });
      await advance();
      expect(screen.getByRole('alert')).toHaveTextContent(codes.gdrive_signin_timed_out);
      expectNoSteps();
    });

    it('takes a 404 after two failures as a 404', async () => {
      open();
      await started();
      fail(network());
      await advance();
      fail(network());
      await advance();
      fail(new ApiFailure(404, 'gdrive_signin_not_found'));
      await advance();
      expect(screen.getByRole('alert')).toHaveTextContent(codes.gdrive_signin_not_found);
      expectNoSteps();
      await advance(SIGN_IN_POLL_MS * 5);
      expect(googleSignInState).toHaveBeenCalledTimes(3);
      cleanup();
      expect(dropGoogleSignIn).not.toHaveBeenCalled();
    });

    it('ends at any other refusal after failures as it does today', async () => {
      open();
      await started();
      fail(network());
      await advance();
      fail(new ApiFailure(401, 'not_logged_in'));
      await advance();
      expect(screen.getByRole('alert')).toHaveTextContent(codes.not_logged_in);
      expectNoSteps();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');
    });

    it('drops the sign-in and asks no more at \u201eAbbrechen\u201c during failures', async () => {
      open();
      await started();
      for (let i = 0; i < 3; i++) {
        fail(network());
        await advance();
      }
      expect(screen.getByRole('alert')).toHaveTextContent(texts.notAnswering);
      await press(texts.cancel);
      expectNoSteps();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');
      await advance(SIGN_IN_POLL_MS * 5);
      expect(googleSignInState).toHaveBeenCalledTimes(3);
    });

    it('takes the sentence of failures away at a new start', async () => {
      open();
      await started();
      for (let i = 0; i < 3; i++) {
        fail(network());
        await advance();
      }
      expect(screen.getByRole('alert')).toHaveTextContent(texts.notAnswering);
      await started('s2', USER_CODE_2);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');
      await advance();
      expect(googleSignInState).toHaveBeenLastCalledWith('s2');
    });

    it('still asks one at a time when a failing request is slow', async () => {
      open();
      await started();
      const slow = pending<GoogleSignInState>();
      vi.mocked(googleSignInState).mockReturnValueOnce(slow.promise);
      await advance();
      await advance(SIGN_IN_POLL_MS * 4);
      expect(googleSignInState).toHaveBeenCalledTimes(1);
      await act(async () => slow.fail(network()));
      expect(googleSignInState).toHaveBeenCalledTimes(1);
      await advance();
      expect(googleSignInState).toHaveBeenCalledTimes(2);
      expectSteps();
    });
  });
});
