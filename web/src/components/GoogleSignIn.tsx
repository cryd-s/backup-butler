import type { GoogleSignInStartResponse, GoogleSignInState } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure, dropGoogleSignIn, googleSignInState, SIGN_IN_POLL_MS, startGoogleSignIn } from '../api.ts';
import { formatTimeOfDay } from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, googleDriveErrorText, t } from '../strings.ts';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/google.css';
import '../styles/settings.css';

/** Only a page of Google over https becomes a link (the server checks it too; Spec G5). */
function isGooglePage(address: unknown): address is string {
  if (typeof address !== 'string') return false;
  try {
    const url = new URL(address);
    const host = url.hostname;
    return url.protocol === 'https:' && url.username === '' && url.password === ''
      && (host === 'google.com' || host.endsWith('.google.com'));
  } catch {
    return false;
  }
}

const failureOf = (caught: unknown) => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/** A refusal of the state request that may pass: no answer, a 5xx (a gateway among them), or a limit that struck. */
function passes(failure: ApiFailure): boolean {
  return failure.status === 0 || failure.status >= 500 || failure.code === 'timed_out';
}

/** Passing failures in a row after which the page says that the app does not answer (six seconds at SIGN_IN_POLL_MS). */
const FAILURES_SHOWN = 3;

type Phase =
  | { phase: 'idle'; error: string | null }
  | { phase: 'starting' }
  | { phase: 'waiting'; id: string; userCode: string; url: string; until: string; expires: number };

/**
 * The sign-in at Google with a short code (Spec G5): „Bei Google anmelden" starts one; the page shows the code large,
 * Google's page as a link (a new tab, without the opener and the referrer), the three steps, until when the code holds
 * (the browser's own time, from `expiresAt`) and „Abbrechen". Meanwhile it asks the app for the state every
 * SIGN_IN_POLL_MS, one request at a time. Signed in: `onSignedIn(id)` hands the sign-in to the caller, which owns it
 * from then on. Failed: the sentence of its code above the button, and no more asking (the app keeps the code of a
 * failed sign-in only for a while; asking on would replace the true reason by „nicht gefunden"). Until handed over the
 * sign-in is this component's own: dropped at „Abbrechen", at a new start and when the component goes; an answer that
 * comes after that changes nothing on screen, and a start that answers then is dropped. `notice`: why the sign-in
 * before this one ended, above „Bei Google anmelden" until a new start.
 *
 * A passing failure of the state request (no answer, a 5xx, timed_out) ends nothing: the code and the steps stay, and
 * it asks again after SIGN_IN_POLL_MS (he may be typing the code at Google while this tab's connection blinks; the app
 * keeps the sign-in meanwhile). After FAILURES_SHOWN of them in a row `notAnswering` stands under the code until the
 * next answer, whichever failed (a gateway's 502 is no sentence about the log, timed_out none about Google). Once `expiresAt` has passed, a passing failure ends the asking as any other refusal
 * does (the sentence above the button, the sign-in dropped), so it never asks for ever; while the app answers, the app
 * says when the time is over (failed, gdrive_signin_timed_out).
 */
export function GoogleSignIn(props: { onSignedIn(signInId: string): void; disabled?: boolean; notice?: string }): React.JSX.Element {
  const texts = t.googleDrive;
  const { refresh } = useSession();
  const id = useId();
  const [state, setState] = useState<Phase>(() => ({ phase: 'idle', error: props.notice ?? null }));
  /** The sentence under the code after FAILURES_SHOWN or more passing failures in a row, while it waits. */
  const [trouble, setTrouble] = useState<string | null>(null);
  /** The component is on screen; an answer after it went away changes nothing on it. */
  const alive = useRef(true);
  /** Counts the starts and „Abbrechen": an answer to an earlier start changes nothing. */
  const attempt = useRef(0);
  /** The sign-in this component holds and has not handed over. */
  const owned = useRef<string | null>(null);
  const onSignedIn = useRef(props.onSignedIn);
  onSignedIn.current = props.onSignedIn;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      attempt.current++;
      if (owned.current !== null) void dropGoogleSignIn(owned.current);
      owned.current = null;
    };
  }, []);

  /** The session has ended: loading it again brings the login page. */
  function sessionEnded(failure: ApiFailure): void {
    if (failure.code === 'not_logged_in') void refresh();
  }

  // While a sign-in waits: ask the app for its state every SIGN_IN_POLL_MS, one request at a time. Ends with the state
  // (a new start, „Abbrechen", the end of the component): an answer after that changes nothing.
  useEffect(() => {
    if (state.phase !== 'waiting') return;
    const signInId = state.id;
    const expires = state.expires;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Passing failures in a row. */
    let failures = 0;
    const tick = async (): Promise<void> => {
      let answer: GoogleSignInState;
      try {
        answer = await googleSignInState(signInId);
      } catch (caught) {
        const failure = failureOf(caught);
        sessionEnded(failure);
        if (!current) return;
        if (passes(failure) && Date.now() < expires) {
          failures++;
          if (failures >= FAILURES_SHOWN) setTrouble(t.googleDrive.notAnswering);
          timer = setTimeout(() => void tick(), SIGN_IN_POLL_MS);
          return;
        }
        setTrouble(null);
        owned.current = null;
        // Gone at the app: nothing to drop. Any other refusal, and a passing one once the code has expired, ends the
        // asking, so nobody needs the sign-in any more.
        if (failure.code !== 'gdrive_signin_not_found') void dropGoogleSignIn(signInId);
        setState({ phase: 'idle', error: googleDriveErrorText(failure) });
        return;
      }
      if (!current) return;
      failures = 0;
      setTrouble(null);
      if (answer.phase === 'waiting') {
        timer = setTimeout(() => void tick(), SIGN_IN_POLL_MS);
        return;
      }
      owned.current = null;
      if (answer.phase === 'signed_in') {
        setState({ phase: 'idle', error: null });
        onSignedIn.current(signInId);
        return;
      }
      // Failed: its code was read; the sign-in is of no use any more.
      void dropGoogleSignIn(signInId);
      setState({ phase: 'idle', error: googleDriveErrorText(new ApiFailure(200, answer.code ?? 'gdrive_signin_failed')) });
    };
    timer = setTimeout(() => void tick(), SIGN_IN_POLL_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [state]);

  const locked = props.disabled === true || state.phase === 'starting';

  /** Gives up the sign-in held (if any) and forgets a start still on its way. */
  function abandon(): void {
    attempt.current++;
    const old = owned.current;
    owned.current = null;
    if (old !== null) void dropGoogleSignIn(old);
  }

  async function start(): Promise<void> {
    if (locked) return;
    abandon();
    const mine = attempt.current;
    setTrouble(null);
    setState({ phase: 'starting' });
    let answer: GoogleSignInStartResponse;
    try {
      answer = await startGoogleSignIn();
    } catch (caught) {
      const failure = failureOf(caught);
      sessionEnded(failure);
      if (alive.current && attempt.current === mine) setState({ phase: 'idle', error: googleDriveErrorText(failure) });
      return;
    }
    if (!alive.current || attempt.current !== mine) {
      void dropGoogleSignIn(answer.signInId);
      return;
    }
    if (!isGooglePage(answer.verificationUrl) || Number.isNaN(Date.parse(answer.expiresAt))) {
      void dropGoogleSignIn(answer.signInId);
      setState({ phase: 'idle', error: errorText('gdrive_signin_failed') });
      return;
    }
    owned.current = answer.signInId;
    setState({
      phase: 'waiting', id: answer.signInId, userCode: answer.userCode, url: answer.verificationUrl,
      until: formatTimeOfDay(answer.expiresAt), expires: Date.parse(answer.expiresAt),
    });
  }

  function cancel(): void {
    abandon();
    setTrouble(null);
    setState({ phase: 'idle', error: null });
  }

  const idleError = state.phase === 'idle' ? state.error : null;
  let status: string | null = null;
  if (state.phase === 'starting') status = texts.starting;
  if (state.phase === 'waiting') status = texts.waiting(state.until);

  return (
    <div className="auth-field" role="group" aria-labelledby={`${id}-heading`}>
      <span className="auth-label" id={`${id}-heading`}>
        {texts.signInHeading}
      </span>
      {idleError !== null && (
        <p className="auth-error" role="alert">
          {idleError}
        </p>
      )}
      <button
        type="button"
        className={state.phase === 'waiting' ? 'sb-btn sb-btn-quiet' : 'sb-btn sb-btn-main'}
        aria-disabled={locked ? true : undefined}
        onClick={() => void start()}
      >
        {texts.signIn}
      </button>
      {state.phase === 'waiting' && (
        <div className="rf-test">
          <ol className="rf-steps">
            <li>
              <p className="auth-hint">{texts.step1}</p>
              <p className="gs-link">
                <a href={state.url} target="_blank" rel="noopener noreferrer">
                  {state.url}
                </a>
              </p>
            </li>
            <li>
              <p className="auth-hint">{texts.step2}</p>
              <p className="gs-code">{state.userCode}</p>
            </li>
            <li>
              <p className="auth-hint">{texts.step3}</p>
            </li>
          </ol>
          {/* The app has not answered for a while: said under the code, which stays. */}
          {trouble !== null && (
            <p className="auth-error" role="alert">
              {trouble}
            </p>
          )}
        </div>
      )}
      {/* Always there, so a screen reader announces the text when it appears. */}
      <p className="rf-test-result" role="status">
        {status}
      </p>
      {/* A way out while it starts and while it waits. */}
      {(state.phase === 'starting' || state.phase === 'waiting') && (
        <div className="gs-actions">
          <button type="button" className="sb-btn sb-btn-quiet" onClick={cancel}>
            {texts.cancel}
          </button>
        </div>
      )}
    </div>
  );
}
