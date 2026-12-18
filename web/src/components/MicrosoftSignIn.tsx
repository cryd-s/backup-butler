import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ApiFailure, dropSignIn, finishSignIn, startSignIn } from '../api.ts';
import type { ClientErrorCode } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/settings.css';

/** Where the sign-in at Microsoft happens: only an address that starts so becomes a link. */
const MICROSOFT_LOGIN = 'https://login.microsoftonline.com/';
function isMicrosoftAddress(address: unknown): address is string {
  if (typeof address !== 'string' || !address.startsWith(MICROSOFT_LOGIN)) return false;
  try {
    return new URL(address).origin === 'https://login.microsoftonline.com';
  } catch {
    return false;
  }
}

/** The answers to „Anmeldung abschließen" after which this sign-in is over: back to „Bei Microsoft anmelden". */
const ENDS_SIGN_IN: ReadonlySet<ClientErrorCode> = new Set([
  'signin_code_refused', 'signin_failed', 'signin_timed_out', 'onedrive_no_drive', 'signin_not_found',
]);

/** The answers that speak of the pasted address: they stand at the field. */
const AT_FIELD: ReadonlySet<ClientErrorCode> = new Set(['signin_wrong_address', 'signin_other_state']);

const failureOf = (caught: unknown) => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/**
 * A refusal about OneDrive in words. A limit that struck (timed_out, 504) is no slow disk here: it says that OneDrive
 * was not reached (F8), never the general sentence about „die Platte oder Freigabe".
 */
export function oneDriveErrorText(failure: ApiFailure): string {
  if (failure.code === 'timed_out') return t.oneDrive.notConnected;
  return errorText(failure.code, failure.retryAfterSeconds);
}

type Phase =
  | { phase: 'idle'; error: string | null }
  | { phase: 'starting' }
  | { phase: 'waiting'; id: string; url: string; error: string | null; fieldError: string | null }
  | { phase: 'finishing'; id: string; url: string };

/**
 * The three steps of a sign-in at Microsoft (Spec, „Was du tust, wenn du OneDrive hinzufügst", 3 to 7): „Bei Microsoft
 * anmelden" starts one; the link „Anmeldeseite öffnen" (a new tab, without the opener and the referrer) to Microsoft's
 * page, the steps, the field for the address of the page the browser landed on, and „Anmeldung abschließen". After
 * the app has finished it, `onSignedIn(id)` hands it to the caller, which then owns it (and drops it when it no longer
 * needs it); until then it is this component's own: dropped when it goes away or starts anew, never while a request
 * that uses it is out. A sentence of a refusal stands at the field (an address that is wrong or of an earlier
 * sign-in) or above the button. The pasted address carries a one-time code: it lives in the field's state only and is
 * emptied once the sign-in is finished or over. `notice`: why the sign-in before this one ended, above „Bei Microsoft
 * anmelden" until a new start.
 */
export function MicrosoftSignIn(props: { onSignedIn(signInId: string): void; disabled?: boolean; notice?: string }): React.JSX.Element {
  const texts = t.oneDrive;
  const { refresh } = useSession();
  const id = useId();
  const [state, setState] = useState<Phase>(() => ({ phase: 'idle', error: props.notice ?? null }));
  const [address, setAddress] = useState('');
  /** The component is on screen; an answer after it went away changes nothing on it. */
  const alive = useRef(true);
  /** Counts the starts: an answer to an earlier one changes nothing. */
  const attempt = useRef(0);
  /** The sign-in this component holds and has not handed over. */
  const owned = useRef<string | null>(null);
  /** Its finish is out: it is not dropped before the answer. */
  const finishing = useRef(false);
  const onSignedIn = useRef(props.onSignedIn);
  onSignedIn.current = props.onSignedIn;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      // A finish that is out drops it once it has answered.
      if (owned.current !== null && !finishing.current) void dropSignIn(owned.current);
    };
  }, []);

  const disabled = props.disabled === true;
  const locked = disabled || state.phase === 'starting' || state.phase === 'finishing';

  function failed(failure: ApiFailure): void {
    // The session has ended: loading it again brings the login page.
    if (failure.code === 'not_logged_in') void refresh();
  }

  async function start(): Promise<void> {
    if (locked) return;
    const old = owned.current;
    owned.current = null;
    if (old !== null) void dropSignIn(old);
    const mine = ++attempt.current;
    setAddress('');
    setState({ phase: 'starting' });
    let answer: { signInId: string; loginUrl: string };
    try {
      answer = await startSignIn();
    } catch (caught) {
      const failure = failureOf(caught);
      failed(failure);
      if (alive.current && attempt.current === mine) setState({ phase: 'idle', error: oneDriveErrorText(failure) });
      return;
    }
    if (!alive.current || attempt.current !== mine) {
      void dropSignIn(answer.signInId);
      return;
    }
    if (!isMicrosoftAddress(answer.loginUrl)) {
      void dropSignIn(answer.signInId);
      setState({ phase: 'idle', error: errorText('signin_failed') });
      return;
    }
    owned.current = answer.signInId;
    setState({ phase: 'waiting', id: answer.signInId, url: answer.loginUrl, error: null, fieldError: null });
  }

  async function finish(): Promise<void> {
    if (locked || state.phase !== 'waiting') return;
    const { id: signInId, url } = state;
    if (address.trim() === '') {
      setState({ ...state, error: null, fieldError: texts.addressMissing });
      document.getElementById(`${id}-address`)?.focus();
      return;
    }
    setState({ phase: 'finishing', id: signInId, url });
    finishing.current = true;
    try {
      await finishSignIn(signInId, address);
    } catch (caught) {
      finishing.current = false;
      const failure = failureOf(caught);
      failed(failure);
      if (!alive.current) {
        void dropSignIn(signInId);
        return;
      }
      if (ENDS_SIGN_IN.has(failure.code)) {
        owned.current = null;
        setAddress('');
        setState({ phase: 'idle', error: oneDriveErrorText(failure) });
        return;
      }
      const text = oneDriveErrorText(failure);
      const atField = AT_FIELD.has(failure.code);
      setState({ phase: 'waiting', id: signInId, url, error: atField ? null : text, fieldError: atField ? text : null });
      if (atField) document.getElementById(`${id}-address`)?.focus();
      return;
    }
    finishing.current = false;
    if (!alive.current) {
      // Finished for nobody: the caller is gone.
      void dropSignIn(signInId);
      return;
    }
    owned.current = null;
    setAddress('');
    setState({ phase: 'idle', error: null });
    onSignedIn.current(signInId);
  }

  function onAddressKey(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter') return;
    // Not the form around: Enter in this field finishes the sign-in.
    event.preventDefault();
    void finish();
  }

  const showsPage = state.phase === 'waiting' || state.phase === 'finishing';
  const fieldError = state.phase === 'waiting' ? state.fieldError : null;
  const error = state.phase === 'waiting' ? state.error : null;
  const idleError = state.phase === 'idle' ? state.error : null;
  let status: string | null = null;
  if (state.phase === 'starting') status = texts.starting;
  if (state.phase === 'finishing') status = texts.finishing;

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
        className={showsPage ? 'sb-btn sb-btn-quiet' : 'sb-btn sb-btn-main'}
        aria-disabled={locked ? true : undefined}
        onClick={() => void start()}
      >
        {texts.signIn}
      </button>
      {showsPage && (
        <div className="rf-test">
          <p className="rf-test-result">
            <a className="sb-btn sb-btn-main" href={state.url} target="_blank" rel="noopener noreferrer">
              {texts.openPage}
            </a>
          </p>
          <ol className="rf-steps">
            <li>
              <p className="auth-hint">{texts.step1}</p>
            </li>
            <li>
              <p className="auth-hint">{texts.step2}</p>
            </li>
            <li>
              <p className="auth-hint">{texts.step3}</p>
            </li>
          </ol>
          <p className="auth-hint">{texts.waitNote}</p>
          <div className="auth-field">
            <label className="auth-label" htmlFor={`${id}-address`}>
              {texts.address}
            </label>
            <input
              className="auth-input"
              id={`${id}-address`}
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={address}
              readOnly={locked}
              aria-invalid={fieldError === null ? undefined : true}
              aria-describedby={fieldError === null ? undefined : `${id}-address-error`}
              onChange={(event) => setAddress(event.target.value)}
              onKeyDown={onAddressKey}
            />
            {fieldError !== null && (
              <p className="auth-error sb-field-error" id={`${id}-address-error`} role="alert">
                {fieldError}
              </p>
            )}
          </div>
          {error !== null && (
            <p className="auth-error" role="alert">
              {error}
            </p>
          )}
          <button type="button" className="sb-btn sb-btn-main" aria-disabled={locked ? true : undefined} onClick={() => void finish()}>
            {texts.finish}
          </button>
        </div>
      )}
      {/* Always there, so a screen reader announces the text when it appears. */}
      <p className="rf-test-result" role="status">
        {status}
      </p>
    </div>
  );
}
