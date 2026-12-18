import { useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, login } from '../api.ts';
import { Brand } from '../components/Brand.tsx';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import '../styles/auth.css';

export function Login() {
  const { refresh } = useSession();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    // Nothing to send yet: no call, so it does not count as a failed login.
    if (username.trim() === '' || password === '') return;
    setError(null);
    setBusy(true);
    try {
      // After the call the state decides what comes next: the overview once
      // signed in, the setup page when there is no account (any more).
      let reload = true;
      try {
        await login(username, password);
      } catch (failure) {
        setError(failure instanceof ApiFailure ? errorText(failure.code, failure.retryAfterSeconds) : errorText('unknown'));
        setPassword('');
        reload = failure instanceof ApiFailure && failure.code === 'setup_required';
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
        <h1 className="auth-title">{t.login.title}</h1>
        <div className="auth-field">
          <label className="auth-label" htmlFor="login-username">{t.login.username}</label>
          <input
            className="auth-input"
            id="login-username"
            type="text"
            autoComplete="username"
            autoFocus
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        </div>
        <div className="auth-field">
          <label className="auth-label" htmlFor="login-password">{t.login.password}</label>
          <input
            className="auth-input"
            id="login-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>
        {error !== null && <p className="auth-error" role="alert">{error}</p>}
        <button className="auth-button" type="submit" disabled={busy}>{t.login.submit}</button>
      </form>
    </main>
  );
}
