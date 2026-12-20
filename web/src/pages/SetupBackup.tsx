import type { StateResponse } from '@api';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { confirmEmergencyKey, setBackupPassword } from '../api.ts';
import { Brand } from '../components/Brand.tsx';
import { Checkbox } from '../components/Checkbox.tsx';
import { EmergencyKeyView } from '../components/EmergencyKeyView.tsx';
import { KeyRevealForm } from '../components/KeyRevealForm.tsx';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Connect } from './Connect.tsx';
import { EntriesStep, ScheduleStep, TargetsStep, emptyDraft } from './SetupAssistant.tsx';
import type { AssistantDraft } from './SetupAssistant.tsx';
import { ReloadFailed, failureOf, useMoveOn } from './setupParts.tsx';
import type { Refresh } from './setupParts.tsx';
import '../styles/auth.css';
import '../styles/connect.css';
import '../styles/setup-backup.css';
// The helper class that hides the user name for the browser (overview.css).
import '../styles/overview.css';

/** Same rule as the server (secrets/store.ts): counted after joining combined letters. */
const MIN_PASSWORD_LENGTH = 10;

type Step = 1 | 2 | 3 | 4 | 5;

/** The first of the three facts that is still false, so a reload goes on where the person stopped. */
function stepOf(state: StateResponse): 1 | 2 | 3 {
  if (!state.backupPasswordSet) return 1;
  if (!state.emergencyKeyConfirmed) return 2;
  return 3;
}

const titles: Record<Step, string> = {
  1: t.setupBackup.password.title,
  2: t.setupBackup.key.title,
  3: t.setupAssistant.targets.title,
  4: t.setupAssistant.entries.title,
  5: t.setupAssistant.schedule.title,
};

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
 * The steps after the first login: backup password, emergency key, then the assistant of the first start (the targets,
 * what goes where, the schedule of each target). The first three follow from the state alone; after each one the state
 * is loaded again. The steps 4 and 5 exist only while the server says the assistant is open (`assistantOpen`) and a
 * target is there: then „Weiter" and „Zurück" move between 3, 4 and 5, which the page keeps itself, so a reload starts
 * again at step 3. `Gate` shows the app once the first three are done and the assistant is closed („Fertig"); an
 * installation that was at the first target before the assistant existed leaves after that target, as before.
 */
export function SetupBackup() {
  const { state, refresh } = useSession();
  const reached = stepOf(state);
  /** Where the person is in the assistant. */
  const [position, setPosition] = useState<3 | 4 | 5>(3);
  /** What was set in the steps 4 and 5, kept across „Zurück" and „Weiter". */
  const [draft, setDraft] = useState<AssistantDraft>(emptyDraft);
  const step: Step = reached === 3 && state.firstTargetAdded && state.assistantOpen ? position : reached;
  /** Before the first step, on an empty installation: undecided, or the way chosen. */
  const [way, setWay] = useState<'choice' | 'new' | 'connect'>('choice');
  // The key from step 1 lives only here, in memory, and is dropped once step 2 is left.
  const [emergencyKey, setEmergencyKey] = useState<string | null>(null);
  if (step >= 3 && emergencyKey !== null) setEmergencyKey(null);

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
        {step === 3 && <TargetsStep state={state} refresh={refresh} onNext={() => setPosition(4)} />}
        {step === 4 && (
          <EntriesStep draft={draft} onDraft={setDraft} refresh={refresh} onBack={() => setPosition(3)} onNext={() => setPosition(5)} />
        )}
        {step === 5 && <ScheduleStep draft={draft} onDraft={setDraft} refresh={refresh} onBack={() => setPosition(4)} />}
      </div>
    </main>
  );
}
