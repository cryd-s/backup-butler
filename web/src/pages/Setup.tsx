import { useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, setupAccount } from '../api.ts';
import { Brand } from '../components/Brand.tsx';
import { LANG_NAMES, chooseLang, currentLang, langIsOpen } from '../lang.ts';
import type { Lang } from '../lang.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import '../styles/auth.css';

/** Same rule as the server today. */
const MIN_PASSWORD_LENGTH = 10;

const LANGS: readonly Lang[] = ['de', 'en'];

export function Setup() {
  const { state, refresh } = useSession();
  /** The server asks for the code it wrote to the container's log; never in the demo. */
  const codeNeeded = state.setupCodeNeeded;
  const [code, setCode] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /** The first problem in the order code, name, length, equality; null when all is fine. */
  function check(): string | null {
    if (codeNeeded && code.trim() === '') return t.setup.errors.codeEmpty;
    if (username.trim() === '') return t.setup.errors.usernameEmpty;
    if (password.normalize('NFC').length < MIN_PASSWORD_LENGTH) return t.setup.errors.passwordTooShort;
    if (password !== repeat) return t.setup.errors.passwordMismatch;
    return null;
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const problem = check();
    if (problem !== null) {
      setError(problem);
      return;
    }
    setBusy(true);
    try {
      let reload = true;
      try {
        if (codeNeeded) await setupAccount(username, password, code);
        else await setupAccount(username, password);
      } catch (failure) {
        setError(failure instanceof ApiFailure ? errorText(failure.code, failure.retryAfterSeconds) : errorText('unknown'));
        if (failure instanceof ApiFailure && failure.code === 'setup_code_wrong') {
          // Only the code was wrong; the name and the passwords stay.
          setCode('');
        } else if (failure instanceof ApiFailure && failure.code === 'too_many_attempts') {
          // The server checked nothing: everything stays as typed for the next try.
        } else {
          setPassword('');
          setRepeat('');
        }
        // The account exists already: the state sends the person to the login page.
        reload = failure instanceof ApiFailure && failure.code === 'setup_already_done';
      }
      if (reload) await refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <form className="auth-panel" noValidate onSubmit={(event) => void onSubmit(event)}>
        <Brand className="auth-brand" size={40} />
        <h1 className="auth-title">{t.setup.title}</h1>
        <p className="auth-intro">{t.setup.intro}</p>
        {/* Only while the server leaves the choice to this browser (no account yet). */}
        {langIsOpen() && (
          <div className="auth-field">
            <span className="auth-label" id="setup-language">{t.setup.language}</span>
            <div className="auth-lang" role="group" aria-labelledby="setup-language">
              {LANGS.map((lang) => (
                <button
                  key={lang}
                  type="button"
                  className={`sb-btn ${currentLang() === lang ? 'sb-btn-main' : 'sb-btn-quiet'}`}
                  aria-pressed={currentLang() === lang}
                  disabled={busy}
                  onClick={() => chooseLang(lang)}
                >
                  {LANG_NAMES[lang]}
                </button>
              ))}
            </div>
          </div>
        )}
        {codeNeeded && (
          <div className="auth-field">
            <label className="auth-label" htmlFor="setup-code">{t.setup.code}</label>
            <input
              className="auth-input"
              id="setup-code"
              type="text"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              aria-describedby="setup-code-hint"
              autoFocus
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
            <p className="auth-hint" id="setup-code-hint">{t.setup.codeHint}</p>
          </div>
        )}
        <div className="auth-field">
          <label className="auth-label" htmlFor="setup-username">{t.setup.username}</label>
          <input
            className="auth-input"
            id="setup-username"
            type="text"
            autoComplete="username"
            autoFocus={!codeNeeded}
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        </div>
        <div className="auth-field">
          <label className="auth-label" htmlFor="setup-password">{t.setup.password}</label>
          <input
            className="auth-input"
            id="setup-password"
            type="password"
            autoComplete="new-password"
            aria-describedby="setup-password-hint"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <p className="auth-hint" id="setup-password-hint">{t.setup.passwordHint}</p>
        </div>
        <div className="auth-field">
          <label className="auth-label" htmlFor="setup-repeat">{t.setup.passwordRepeat}</label>
          <input
            className="auth-input"
            id="setup-repeat"
            type="password"
            autoComplete="new-password"
            value={repeat}
            onChange={(event) => setRepeat(event.target.value)}
          />
        </div>
        {error !== null && <p className="auth-error" role="alert">{error}</p>}
        <button className="auth-button" type="submit" disabled={busy}>{t.setup.submit}</button>
      </form>
    </main>
  );
}
