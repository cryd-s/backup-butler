import type { PingView } from '@api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, getPing, removePing, savePing, setPingEnabled, testPing } from '../api.ts';
import { formatDayWord, formatSinceDayWord, formatTimeOfDay } from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { describedBy, FieldError } from './FieldError.tsx';
import { StateIcon } from './StateIcon.tsx';
import { Switch } from './Switch.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/settings.css';

// The sign of life (Etappe 21): one card under the notifications. The address is a secret, so a stored one never comes
// back: the card names its host, and changing it means typing it anew. The key begins with 'notify', so a change on
// the server (event 'notify') loads it again together with the channels.

const KEY = ['notify', 'ping'];

function StateLine({ view, now }: { view: PingView; now: Date }) {
  const texts = t.settings.ping;
  const lastOk = view.lastOkAt === null ? null : texts.lastOk(formatDayWord(view.lastOkAt, now), formatTimeOfDay(view.lastOkAt));
  if (view.failingSince === null) return <p className="st-text st-muted">{lastOk ?? texts.never}</p>;
  return (
    <>
      <p className="st-notify-warning">
        <StateIcon kind="warning" />{' '}
        {texts.failing(formatSinceDayWord(view.failingSince, now), formatTimeOfDay(view.failingSince))}{' '}
        {texts.failures[view.lastFailure ?? 'ping_error']}
      </p>
      {lastOk !== null && <p className="st-text st-muted">{lastOk}</p>}
    </>
  );
}

export function PingPart() {
  const texts = t.settings.ping;
  const client = useQueryClient();
  const { refresh } = useSession();
  const query = useQuery({ queryKey: KEY, queryFn: getPing });
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<string | null>(null);
  const id = useId();
  const view = query.data;

  /** One request at a time; a failure becomes a sentence. */
  async function run(work: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setAnswer(null);
    try {
      await work();
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (failure.code === 'not_logged_in') void refresh();
      if (failure.code === 'not_found') void client.invalidateQueries({ queryKey: KEY });
      else setError(errorText(failure.code, failure.retryAfterSeconds));
    } finally {
      setBusy(false);
    }
  }

  const put = (next: PingView) => client.setQueryData<PingView>(KEY, next);

  function close(): void {
    setEditing(false);
    setAddress('');
    setError(null);
    setAnswer(null);
  }

  function save(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      put(await savePing(address.trim()));
      setEditing(false);
      setAddress('');
    });
  }

  const test = (typed?: string) => void run(async () => {
    const result = await testPing(typed);
    setAnswer(result.ok ? texts.sent : texts.failures[result.code]);
  });

  if (view === undefined) return query.isError ? <p className="st-note">{texts.loadError}</p> : <p className="st-note">{t.common.loading}</p>;

  return (
    <div className="st-list">
      <div className="st-target" data-card="ping">
        <div className="st-id">
          <h3 className="st-name">{texts.title}</h3>
        </div>
        <div className="st-details">
          {view.set && !editing ? (
            <>
              <Switch
                showLabel
                checked={view.enabled}
                label={texts.switchLabel}
                onChange={(next) => void run(async () => { put(await setPingEnabled(next)); })}
              />
              <p className="st-text">{texts.line(view.host ?? '')}</p>
              <StateLine view={view} now={new Date()} />
            </>
          ) : (
            <p className="st-text">{texts.intro}</p>
          )}
          {editing ? (
            <form onSubmit={save} noValidate>
              <p className="st-text">{texts.how}</p>
              <label className="auth-label" htmlFor={`${id}-address`}>{texts.address}</label>
              <input
                id={`${id}-address`}
                className="auth-input"
                type="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://hc-ping.com/…"
                value={address}
                aria-invalid={error !== null ? true : undefined}
                aria-describedby={describedBy(error !== null && `${id}-error`)}
                onChange={(event) => setAddress(event.target.value)}
              />
              <FieldError id={`${id}-error`} text={error ?? undefined} />
              <div className="st-actions">
                <button type="submit" className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined}>{texts.save}</button>
                <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={busy ? true : undefined} onClick={() => test(address.trim())}>
                  {texts.test}
                </button>
                <button type="button" className="sb-btn sb-btn-text" onClick={close}>{texts.cancel}</button>
              </div>
            </form>
          ) : removing ? (
            <>
              <p className="st-text">{texts.removeAsk}</p>
              <div className="st-actions">
                <button
                  type="button"
                  className="sb-btn sb-btn-main"
                  aria-disabled={busy ? true : undefined}
                  onClick={() => void run(async () => {
                    await removePing();
                    setRemoving(false);
                    await client.invalidateQueries({ queryKey: KEY });
                  })}
                >
                  {texts.remove}
                </button>
                <button type="button" className="sb-btn sb-btn-quiet" onClick={() => setRemoving(false)}>{texts.cancel}</button>
              </div>
            </>
          ) : (
            <div className="st-actions">
              <button type="button" className={`sb-btn ${view.set ? 'sb-btn-quiet' : 'sb-btn-main'}`} onClick={() => { close(); setEditing(true); }}>
                {view.set ? texts.change : texts.setUp}
              </button>
              {view.set && (
                <>
                  <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={busy ? true : undefined} onClick={() => test()}>{texts.test}</button>
                  <button type="button" className="sb-btn sb-btn-text" onClick={() => setRemoving(true)}>{texts.removeAskButton}</button>
                </>
              )}
            </div>
          )}
          {error !== null && !editing && <p className="st-switch-error" role="alert">{error}</p>}
          <p className="st-test" role="status">{answer}</p>
        </div>
      </div>
    </div>
  );
}
