import type { StateResponse } from '@api';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, confirmEmergencyKey, setBackupPassword } from '../api.ts';
import { Brand } from '../components/Brand.tsx';
import { Checkbox } from '../components/Checkbox.tsx';
import { EmergencyKeyView } from '../components/EmergencyKeyView.tsx';
import { KeyRevealForm } from '../components/KeyRevealForm.tsx';
import { TargetForm } from '../components/TargetForm.tsx';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Connect } from './Connect.tsx';
import '../styles/auth.css';
import '../styles/connect.css';
import '../styles/setup-backup.css';
// The helper class that hides the user name for the browser (overview.css).
import '../styles/overview.css';

/** Same rule as the server (secrets/store.ts): counted after joining combined letters. */
const MIN_PASSWORD_LENGTH = 10;

type Step = 1 | 2 | 3;

type Refresh = () => Promise<ApiFailure | null>;

/** The first of the three facts that is still false, so a reload goes on where the person stopped. */
function stepOf(state: StateResponse): Step {
  if (!state.backupPasswordSet) return 1;
  if (!state.emergencyKeyConfirmed) return 2;
  return 3;
}

const titles: Record<Step, string> = {
  1: t.setupBackup.password.title,
  2: t.setupBackup.key.title,
  3: t.setupBackup.target.title,
};

const failureOf = (caught: unknown) => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/**
 * After a step's own request went through: load the state, which brings the
 * next step. Should that fail, `failure` says why. The step then stays locked,
 * as its work is done and doing it again would be wrong, and offers only to
 * load the state again (`moveOn`).
 */
function useMoveOn(refresh: Refresh) {
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const running = useRef(false);
  async function moveOn(): Promise<void> {
    if (running.current) return;
    running.current = true;
    try {
      setFailure(await refresh());
    } finally {
      running.current = false;
    }
  }
  return { failure, moveOn };
}

/** The state could not be loaded after the step went through: why, and the one thing left to do. */
function ReloadFailed(props: { failure: ApiFailure; onRetry(): void }) {
  return (
    <div className="sb-reload">
      <p className="auth-error sb-reload-text" role="alert">
        {errorText(props.failure.code, props.failure.retryAfterSeconds)}
      </p>
      {/* The button that was used is locked now; focus goes to this one. */}
      <button type="button" className="sb-btn sb-btn-quiet" autoFocus onClick={props.onRetry}>
        {t.common.retry}
      </button>
    </div>
  );
}

function PasswordStep(props: { onKey(emergencyKey: string): void; refresh: Refresh }) {
  const texts = t.setupBackup.password;
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useMoveOn(props.refresh);
  const stuck = reload.failure !== null;

  /** The first problem in the order length, equality; null when all is fine. */
  function check(): string | null {
    if (password.normalize('NFC').length < MIN_PASSWORD_LENGTH) return texts.errors.tooShort;
    if (password !== repeat) return texts.errors.mismatch;
    return null;
  }

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy || stuck) return;
    setError(null);
    const problem = check();
    if (problem !== null) {
      setError(problem);
      return;
    }
    setBusy(true);
    try {
      let done = true;
      try {
        props.onKey((await setBackupPassword(password)).emergencyKey);
      } catch (caught) {
        const failure = failureOf(caught);
        // Set before (an answer that got lost, another tab): done as well; the key is under Einstellungen.
        if (failure.code !== 'backup_password_already_set') {
          const refused = failure.code === 'invalid_input' && failure.field === 'password';
          setError(refused ? texts.errors.refused : errorText(failure.code, failure.retryAfterSeconds));
          done = false;
          // The session has ended: loading it again brings the login page.
          if (failure.code === 'not_logged_in') void props.refresh();
        }
      }
      // Set: the password is not needed here any more. Refused: it is typed anew.
      setPassword('');
      setRepeat('');
      if (done) await reload.moveOn();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p className="auth-intro">{texts.intro}</p>
      <form noValidate onSubmit={(event) => void onSubmit(event)}>
        {/*
          Two new passwords without a user name look to a browser like a new
          login password; it might offer to replace the saved one. This name
          of their own, unseen and out of reach, keeps them apart.
        */}
        <input
          className="ov-visually-hidden"
          type="text"
          name="username"
          autoComplete="username"
          value={texts.password}
          readOnly
          tabIndex={-1}
          aria-hidden="true"
        />
        <div className="auth-field">
          <label className="auth-label" htmlFor="backup-password">
            {texts.password}
          </label>
          <input
            className="auth-input"
            id="backup-password"
            type="password"
            autoComplete="new-password"
            aria-describedby="backup-password-hint"
            disabled={stuck}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <p className="auth-hint" id="backup-password-hint">
            {texts.hint}
          </p>
        </div>
        <div className="auth-field">
          <label className="auth-label" htmlFor="backup-password-repeat">
            {texts.repeat}
          </label>
          <input
            className="auth-input"
            id="backup-password-repeat"
            type="password"
            autoComplete="new-password"
            disabled={stuck}
            value={repeat}
            onChange={(event) => setRepeat(event.target.value)}
          />
        </div>
        {error !== null && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}
        <button className="auth-button" type="submit" disabled={busy || stuck}>
          {texts.submit}
        </button>
      </form>
      {reload.failure !== null && <ReloadFailed failure={reload.failure} onRetry={() => void reload.moveOn()} />}
    </>
  );
}

/**
 * `emergencyKey` is null after a reload, or when the answer of step 1 got
 * lost: then the key is shown again for the account password, as in the
 * settings, and only once it is on screen can the person say it is saved.
 * The key lives only in memory here, in this step's state or its parent's.
 */
function KeyStep(props: { emergencyKey: string | null; refresh: Refresh }) {
  const texts = t.setupBackup.key;
  const [revealed, setRevealed] = useState<string | null>(null);
  const emergencyKey = props.emergencyKey ?? revealed;
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useMoveOn(props.refresh);
  const stuck = reload.failure !== null;
  const keyRef = useRef<HTMLDivElement>(null);

  // The password field gives way to the key: focus goes to it, so it is read out and Tab leads on from there.
  useEffect(() => {
    if (revealed !== null) keyRef.current?.focus();
  }, [revealed]);

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!saved || busy || stuck) return;
    setError(null);
    setBusy(true);
    try {
      let done = true;
      try {
        await confirmEmergencyKey();
      } catch (caught) {
        const failure = failureOf(caught);
        setError(errorText(failure.code, failure.retryAfterSeconds));
        done = false;
        // The session has ended: loading it again brings the login page.
        if (failure.code === 'not_logged_in') void props.refresh();
      }
      if (done) await reload.moveOn();
    } finally {
      setBusy(false);
    }
  }

  if (emergencyKey === null) {
    return (
      <>
        <p className="auth-intro">{texts.intro}</p>
        <p className="sb-again">{texts.showAgain}</p>
        <KeyRevealForm onKey={(answer) => setRevealed(answer.emergencyKey)} />
      </>
    );
  }

  return (
    <>
      <p className="auth-intro">{texts.intro}</p>
      <div ref={keyRef} className="sb-key" tabIndex={-1}>
        <EmergencyKeyView emergencyKey={emergencyKey} />
      </div>
      <form noValidate onSubmit={(event) => void onSubmit(event)}>
        <div className="sb-confirm">
          <Checkbox checked={saved} onChange={setSaved} label={texts.saved} disabled={stuck} />
        </div>
        {error !== null && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}
        <button className="auth-button" type="submit" disabled={!saved || busy || stuck}>
          {texts.submit}
        </button>
      </form>
      {reload.failure !== null && <ReloadFailed failure={reload.failure} onRetry={() => void reload.moveOn()} />}
    </>
  );
}

function TargetStep(props: { refresh: Refresh }) {
  const reload = useMoveOn(props.refresh);
  return (
    <>
      <p className="auth-intro">{t.setupBackup.target.intro}</p>
      {/* Once the target is added the form stays locked; the state brings the overview. */}
      <TargetForm submitLabel={t.setupBackup.target.submit} onAdded={() => reload.moveOn()} />
      {reload.failure !== null && <ReloadFailed failure={reload.failure} onRetry={() => void reload.moveOn()} />}
    </>
  );
}

/**
 * The choice before the backup password (Etappe 7, Design 3.2), while the installation is empty: set up anew, or connect
 * a backup that is there already. It is not stored; a reload shows it again.
 */
function Choice(props: { onNew(): void; onConnect(): void }) {
  const texts = t.connect;
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);
  return (
    <main className="auth-page">
      <div className="auth-panel sb-panel">
        <Brand className="auth-brand" size={40} />
        <h1 ref={headingRef} className="auth-title sb-title" tabIndex={-1}>
          {texts.choiceTitle}
        </h1>
        <div className="cn-choices">
          <button type="button" className="cn-choice" aria-labelledby="cn-new-title" aria-describedby="cn-new-hint" onClick={props.onNew}>
            <span className="cn-choice-title" id="cn-new-title">
              {texts.choiceNew}
            </span>
            <span className="cn-choice-hint" id="cn-new-hint">
              {texts.choiceNewHint}
            </span>
          </button>
          <button
            type="button"
            className="cn-choice"
            aria-labelledby="cn-connect-title"
            aria-describedby="cn-connect-hint"
            onClick={props.onConnect}
          >
            <span className="cn-choice-title" id="cn-connect-title">
              {texts.choiceConnect}
            </span>
            <span className="cn-choice-hint" id="cn-connect-hint">
              {texts.choiceConnectHint}
            </span>
          </button>
        </div>
      </div>
    </main>
  );
}

/**
 * The three steps after the first login: backup password, emergency key,
 * first target. The step follows from the state alone; after each one the
 * state is loaded again, and `Gate` shows the app once all three are done.
 */
export function SetupBackup() {
  const { state, refresh } = useSession();
  const step = stepOf(state);
  /** Before the first step, on an empty installation: undecided, or the way chosen. */
  const [way, setWay] = useState<'choice' | 'new' | 'connect'>('choice');
  // The key from step 1 lives only here, in memory, and is dropped once step 2 is left.
  const [emergencyKey, setEmergencyKey] = useState<string | null>(null);
  if (step === 3 && emergencyKey !== null) setEmergencyKey(null);

  // A new step is a new page: focus goes to its heading, so screen readers and the next Tab follow.
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, [step]);

  // The choice stands only before step 1 and only while the server allows connecting; once a step is done it is gone.
  if (step === 1 && state.connectAllowed && way === 'choice') {
    return <Choice onNew={() => setWay('new')} onConnect={() => setWay('connect')} />;
  }
  if (step === 1 && state.connectAllowed && way === 'connect') return <Connect onBack={() => setWay('choice')} />;

  return (
    <main className="auth-page">
      <div className="auth-panel sb-panel">
        <Brand className="auth-brand" size={40} />
        <p className="sb-step" id="setup-backup-step">
          {t.setupBackup.step(step)}
        </p>
        <h1 ref={headingRef} className="auth-title sb-title" tabIndex={-1} aria-describedby="setup-backup-step">
          {titles[step]}
        </h1>
        {step === 1 && <PasswordStep onKey={setEmergencyKey} refresh={refresh} />}
        {step === 2 && <KeyStep emergencyKey={emergencyKey} refresh={refresh} />}
        {step === 3 && <TargetStep refresh={refresh} />}
      </div>
    </main>
  );
}
