import type { EmergencyKeyResponse } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, revealEmergencyKey } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import '../styles/auth.css';

/**
 * The account password, asked for to show the emergency key again (in the
 * settings and in step 2 of the setup). The password leaves the state as soon
 * as it is sent; the answer (the key, and where the targets are) goes to `onKey` and nowhere else. A wrong password
 * has a text of its own, as only a password is asked here, no user name.
 * Etappe 8 (Design 4.3): when the key is missing on the server (emergency_key_missing; Etappe 10: also a damaged file, emergency_key_damaged, with a sentence of its own) and `onMissing` is given (only
 * the dialog of the settings, not the setup), „Schlüssel vom Ausdruck zurücklegen" stands under the sentence; it sends
 * nothing itself and calls `onMissing`.
 */
export function KeyRevealForm(props: { onKey(answer: EmergencyKeyResponse): void; onMissing?(): void }): React.JSX.Element {
  const texts = t.settings.key;
  const { refresh } = useSession();
  const fieldId = useId();
  const errorId = useId();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<{ text: string; aboutPassword: boolean; missing: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const fieldRef = useRef<HTMLInputElement>(null);

  // After a failure the field is empty and takes the next try.
  useEffect(() => {
    if (error !== null) fieldRef.current?.focus();
  }, [error]);

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    // Nothing to send yet: no call, so it does not count as a failed attempt.
    if (busy || password === '') return;
    const sent = password;
    setPassword('');
    setError(null);
    setBusy(true);
    try {
      props.onKey(await revealEmergencyKey(sent));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      const wrong = failure.code === 'bad_credentials';
      setError({
        text: wrong ? texts.wrongPassword : errorText(failure.code, failure.retryAfterSeconds),
        aboutPassword: wrong,
        missing: failure.code === 'emergency_key_missing' || failure.code === 'emergency_key_damaged',
      });
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      setBusy(false);
    }
  }

  const { onMissing } = props;
  return (
    <form noValidate onSubmit={(event) => void onSubmit(event)}>
      <div className="auth-field">
        <label className="auth-label" htmlFor={fieldId}>
          {texts.password}
        </label>
        <input
          ref={fieldRef}
          className="auth-input"
          id={fieldId}
          type="password"
          autoComplete="current-password"
          value={password}
          aria-describedby={error?.aboutPassword === true ? errorId : undefined}
          onChange={(event) => setPassword(event.target.value)}
        />
      </div>
      {error !== null && (
        <p className="auth-error" id={errorId} role="alert">
          {error.text}
        </p>
      )}
      {error?.missing === true && onMissing !== undefined && (
        <div className="auth-field">
          <button type="button" className="sb-btn sb-btn-quiet" onClick={() => onMissing()}>
            {texts.putBack.button}
          </button>
        </div>
      )}
      <button className="auth-button" type="submit" disabled={busy}>
        {texts.submit}
      </button>
    </form>
  );
}
