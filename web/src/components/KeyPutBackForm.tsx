import type { EmergencyKeyPutBackResponse } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, putBackEmergencyKey } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import '../styles/auth.css';

/**
 * „Schlüssel vom Ausdruck zurücklegen" in the dialog of the key, after emergency_key_missing (Etappe 8, Design 4.3).
 * The key as typed from the printout (the server makes it clean) and the account password; both leave the state as soon
 * as they are sent. The answer (the key, where the targets are, and `putBack`) goes to `onKey` and nowhere else; the
 * dialog shows the key with putBackDone above it.
 * The key field is a text field without autocomplete: a password field would have the browser offer to keep the key as
 * the password of this site.
 */
export function KeyPutBackForm(props: { onKey(answer: EmergencyKeyPutBackResponse): void }): React.JSX.Element {
  const texts = t.settings.key.putBack;
  const { refresh } = useSession();
  const keyId = useId();
  const hintId = useId();
  const passwordId = useId();
  const errorId = useId();
  const [key, setKey] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<{ text: string; about: 'key' | 'password' } | null>(null);
  const [busy, setBusy] = useState(false);
  const keyRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  // After a failure the field the sentence is about takes the next try.
  useEffect(() => {
    if (error === null) return;
    (error.about === 'password' ? passwordRef : keyRef).current?.focus();
  }, [error]);

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (key.trim() === '') {
      // Nothing is sent.
      setError({ text: texts.keyMissing, about: 'key' });
      keyRef.current?.focus();
      return;
    }
    // No password yet: nothing is sent, so it does not count as a failed attempt.
    if (password === '') {
      passwordRef.current?.focus();
      return;
    }
    const sentKey = key;
    const sentPassword = password;
    setKey('');
    setPassword('');
    setError(null);
    setBusy(true);
    try {
      props.onKey(await putBackEmergencyKey(sentPassword, sentKey));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (failure.code === 'bad_credentials') {
        // Only a password is asked here, no user name: the sentence of the dialog, not the login's.
        setError({ text: t.settings.key.wrongPassword, about: 'password' });
      } else if (failure.code === 'invalid_input' && failure.field === 'emergencyKey') {
        setError({ text: t.connect.keyMalformed, about: 'key' });
      } else {
        setError({ text: errorText(failure.code, failure.retryAfterSeconds), about: 'key' });
      }
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      setBusy(false);
    }
  }

  const keyDescribed = error?.about === 'key' ? `${hintId} ${errorId}` : hintId;
  return (
    <form noValidate onSubmit={(event) => void onSubmit(event)}>
      <p className="auth-intro">{texts.intro}</p>
      <div className="auth-field">
        <label className="auth-label" htmlFor={keyId}>
          {texts.keyLabel}
        </label>
        <input
          ref={keyRef}
          className="auth-input"
          id={keyId}
          type="text"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          value={key}
          readOnly={busy}
          aria-invalid={error?.about === 'key' ? true : undefined}
          aria-describedby={keyDescribed}
          onChange={(event) => setKey(event.target.value)}
        />
        <p className="auth-hint" id={hintId}>
          {texts.keyHint}
        </p>
      </div>
      <div className="auth-field">
        <label className="auth-label" htmlFor={passwordId}>
          {texts.passwordLabel}
        </label>
        <input
          ref={passwordRef}
          className="auth-input"
          id={passwordId}
          type="password"
          autoComplete="current-password"
          value={password}
          readOnly={busy}
          aria-invalid={error?.about === 'password' ? true : undefined}
          aria-describedby={error?.about === 'password' ? errorId : undefined}
          onChange={(event) => setPassword(event.target.value)}
        />
      </div>
      {error !== null && (
        <p className="auth-error" id={errorId} role="alert">
          {error.text}
        </p>
      )}
      {busy && (
        <p className="auth-hint" role="status">
          {texts.busy}
        </p>
      )}
      <button className="auth-button" type="submit" disabled={busy}>
        {texts.submit}
      </button>
    </form>
  );
}
