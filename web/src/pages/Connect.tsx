import type { ConnectFound } from '@api';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ApiFailure,
  connectDrop,
  connectFinish,
  connectKey,
  connectNewKey,
  connectOpen,
} from '../api.ts';
import type { ClientErrorCode, ConnectTargetInput } from '../api.ts';
import { Brand } from '../components/Brand.tsx';
import { Checkbox } from '../components/Checkbox.tsx';
import { EmergencyKeyView } from '../components/EmergencyKeyView.tsx';
import { GoogleDriveTargetForm } from '../components/GoogleDriveTargetForm.tsx';
import { OneDriveTargetForm } from '../components/OneDriveTargetForm.tsx';
import { RemoteTargetForm } from '../components/RemoteTargetForm.tsx';
import {
  CONNECT_SECRET_ID,
  isHandledKind,
  KindChoice,
  kindForms,
  offeredKinds,
  TargetForm,
} from '../components/TargetForm.tsx';
import type { ConnectMode } from '../components/TargetForm.tsx';
import { formatDate, formatTimeOfDay } from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/connect.css';

// „Vorhandenes Backup verbinden" (Etappe 7, Design 3.3 bis 3.7). Step A asks where the backup lies (the form of a target
// in the mode `connect`), step B shows what was found and asks for the emergency key (or makes a new one), step C is
// „Übernehmen". The backup password and the emergency key a person types live only in this page's state and appear in no
// address and no sentence. They are emptied once they did their work and when the server says they are wrong; after a
// refusal about the target itself (no backup there, no settings, not reachable, no connection) they stay, so that he
// need not type them from paper again for the next target. `connectDrop` cleans up when the page is left.

/** What kind of target the form of step A makes; as „Ziel hinzufügen" lists them. */
type AddKind = keyof typeof t.settings.targets.addKinds;

/** The refusals of the connecting itself; the page says them. Every other refusal belongs to the form of the target. */
const CONNECT_CODES: ReadonlySet<ClientErrorCode> = new Set<ClientErrorCode>([
  'connect_wrong_secret',
  'connect_no_backup',
  'connect_no_settings',
  'connect_settings_newer',
  'connect_settings_damaged',
  'connect_expired',
  'connect_not_allowed',
]);

type Phase = 'where' | 'found' | 'key';

const failureOf = (caught: unknown): ApiFailure => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/** The sentence of a refusal; `connect_settings_newer` names the version that saved the settings. */
function sentenceOf(failure: ApiFailure): string {
  if (failure.code === 'connect_settings_newer') return t.errors.connectSettingsNewer(failure.version ?? null);
  return errorText(failure.code, failure.retryAfterSeconds);
}

const placeLabel: Record<ConnectFound['targets'][number]['state'], () => string> = {
  reachable: () => t.connect.targetReachable,
  wrong_secret: () => t.connect.targetWrongSecret,
  signin_needed: () => t.connect.targetSigninNeeded,
  unreachable: () => t.connect.targetUnreachable,
};

/** What was found: when and by which server, the counts, each target with its state, and the name of the server. */
function Found(props: { found: ConnectFound }) {
  const { found } = props;
  const texts = t.connect;
  return (
    <div className="cn-found">
      <p className="auth-intro">{texts.foundWhen(formatDate(found.savedAt), formatTimeOfDay(found.savedAt), found.serverName)}</p>
      <p className="auth-intro">{texts.foundCounts(found.counts.folders, found.counts.containers, found.counts.vms, found.counts.targets)}</p>
      <ul className="cn-targets">
        {found.targets.map((target, index) => (
          <li key={index} className="cn-target">
            <span className="cn-target-name">{target.name}</span>
            {target.place !== '' && <span className="cn-target-place"> {target.place}</span>}
            <span className={target.state === 'reachable' ? 'cn-target-state' : 'cn-target-state cn-target-state-warn'}>
              {placeLabel[target.state]()}
            </span>
          </li>
        ))}
      </ul>
      {found.hostDiffers && <p className="auth-hint">{texts.hostDiffers(found.serverName, found.newServerName)}</p>}
    </div>
  );
}

/**
 * Step B with a password: the emergency key from the printout, or a new one. `onFresh` is told when a new key is shown:
 * should the connecting not go through, that key opens nothing.
 */
function KeyStep(props: { onDone(): void; connectId: string; onGone(failure: ApiFailure): void; onFresh(): void }) {
  const texts = t.connect;
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A new key from the app: in memory until the person says it is saved. */
  const [fresh, setFresh] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const keyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (fresh !== null) keyRef.current?.focus();
  }, [fresh]);

  /** A refusal that ends the connecting goes to the page; any other stands here. */
  function refuse(failure: ApiFailure): void {
    if (failure.code === 'connect_expired' || failure.code === 'connect_not_allowed' || failure.code === 'not_logged_in') {
      props.onGone(failure);
      return;
    }
    // A key the server refuses for its form: a slip in typing, which the field keeps to be corrected.
    if (failure.code === 'invalid_input' && failure.field === 'emergencyKey') {
      setError(texts.keyMalformed);
      return;
    }
    setError(errorText(failure.code, failure.retryAfterSeconds));
  }

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (key.trim() === '') {
      setError(texts.keyMissing);
      document.getElementById('connect-key')?.focus();
      return;
    }
    const sent = key;
    setError(null);
    setBusy(true);
    try {
      await connectKey(props.connectId, sent);
      // The key did its work: it leaves the state of the page.
      setKey('');
      props.onDone();
    } catch (caught) {
      const failure = failureOf(caught);
      // A wrong key goes; after any other refusal (no connection, a time-out) it stays for the next try.
      if (failure.code === 'connect_key_wrong') setKey('');
      refuse(failure);
    } finally {
      setBusy(false);
    }
  }

  async function onLost(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      setFresh((await connectNewKey(props.connectId)).emergencyKey);
      props.onFresh();
    } catch (caught) {
      refuse(failureOf(caught));
    } finally {
      setBusy(false);
    }
  }

  if (fresh !== null) {
    return (
      <>
        <p className="auth-intro">{texts.keyNew}</p>
        <div ref={keyRef} className="sb-key" tabIndex={-1}>
          <EmergencyKeyView emergencyKey={fresh} />
        </div>
        <div className="sb-confirm">
          <Checkbox checked={saved} onChange={setSaved} label={t.setupBackup.key.saved} />
        </div>
        <button
          type="button"
          className="auth-button"
          disabled={!saved}
          onClick={() => {
            // The key is on paper now; it leaves the state of the page.
            setFresh(null);
            props.onDone();
          }}
        >
          {t.setupBackup.key.submit}
        </button>
      </>
    );
  }

  return (
    <form noValidate onSubmit={(event) => void onSubmit(event)}>
      <p className="auth-intro">{texts.keyIntro}</p>
      <div className="auth-field">
        {/* The hidden name keeps a browser from taking the field for a login password (as in PasswordStep). */}
        <input
          className="ov-visually-hidden"
          type="text"
          name="username"
          autoComplete="username"
          value={texts.keyTitle}
          readOnly
          tabIndex={-1}
          aria-hidden="true"
        />
        <label className="auth-label" htmlFor="connect-key">
          {texts.keyTitle}
        </label>
        <input
          className="auth-input"
          id="connect-key"
          type="password"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={key}
          readOnly={busy}
          aria-invalid={error === null ? undefined : true}
          aria-describedby={error === null ? undefined : 'connect-key-error'}
          onChange={(event) => setKey(event.target.value)}
        />
        {error !== null && (
          <p className="auth-error sb-field-error" id="connect-key-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="cn-actions">
        <button className="auth-button" type="submit" disabled={busy}>
          {t.setupBackup.key.submit}
        </button>
        <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={() => void onLost()}>
          {texts.keyLost}
        </button>
      </div>
    </form>
  );
}

/**
 * The page of connecting: it follows the choice in SetupBackup.tsx. `onBack` leads back to that choice. After „Übernehmen"
 * the state is loaded again, which brings the overview (and its box `after`).
 */
export function Connect(props: { onBack(): void }) {
  const texts = t.connect;
  const { refresh } = useSession();
  const [phase, setPhase] = useState<Phase>('where');
  const [kind, setKind] = useState<AddKind>('local');
  const [kinds] = useState<readonly AddKind[]>(offeredKinds);
  const [secret, setSecret] = useState('');
  const [secretError, setSecretError] = useState<string | null>(null);
  /** The sentence of a refusal of the connecting itself, below the form. */
  const [problem, setProblem] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [found, setFound] = useState<ConnectFound | null>(null);
  /** The connecting the server holds (a found backup, or one without settings); dropped when the page is left. */
  const [connectId, setConnectId] = useState<string | null>(null);
  /** Whether „Ohne Einstellungen weiter" is offered: no settings in the target, or they cannot be read. */
  const [withoutOffered, setWithoutOffered] = useState(false);
  /** Taking over without settings (step B of it asks for the key when a password opened the backup). */
  const [without, setWithout] = useState(false);
  const [keyDone, setKeyDone] = useState(false);
  const [taking, setTaking] = useState(false);
  const [takeError, setTakeError] = useState<string | null>(null);
  /** The connecting went through and the state is not loaded yet. */
  const [reload, setReload] = useState<ApiFailure | null>(null);
  const [finished, setFinished] = useState(false);
  /** Back at step A after a new key was shown: that key opens nothing, and the page says so (until the next try). */
  const [keyVoid, setKeyVoid] = useState(false);

  /** The id the cleanup drops; null once the connecting is over. */
  const live = useRef<string | null>(null);
  /** A new key was shown in this connecting. */
  const freshShown = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, [phase]);

  // Leaving the page drops what the server holds; a failure is of no concern (it forgets after 15 minutes).
  useEffect(
    () => () => {
      if (live.current !== null) void connectDrop(live.current);
    },
    [],
  );

  function hold(id: string | null): void {
    live.current = id;
    setConnectId(id);
  }

  async function drop(): Promise<void> {
    const id = live.current;
    hold(null);
    if (id !== null) await connectDrop(id);
  }

  /** Back to step A with what the server held dropped; `sentence` stands below the form. */
  async function restart(sentence: string | null): Promise<void> {
    await drop();
    // A new key shown in the connecting that ends here was never laid into a target.
    setKeyVoid(freshShown.current);
    freshShown.current = false;
    setFound(null);
    setWithout(false);
    setKeyDone(false);
    setWithoutOffered(false);
    setTakeError(null);
    setProblem(sentence);
    setPhase('where');
  }

  async function open(target: ConnectTargetInput): Promise<boolean> {
    if (opening) return false;
    if (secret === '') {
      setSecretError(t.connect.secretMissing);
      document.getElementById(CONNECT_SECRET_ID)?.focus();
      return false;
    }
    const sent = secret;
    setSecretError(null);
    setProblem(null);
    setKeyVoid(false);
    setWithoutOffered(false);
    setOpening(true);
    try {
      // Only one connecting at a time: a found backup the person walked away from is dropped first.
      await drop();
      const result = await connectOpen(target, sent);
      // The backup is open: the secret leaves the state of the page.
      setSecret('');
      hold(result.connectId);
      setFound(result);
      setKeyDone(result.secretKind === 'emergency_key');
      setPhase('found');
      return true;
    } catch (caught) {
      const failure = failureOf(caught);
      // A refusal about the target (the form says it) and every one below but the wrong secret keep the secret.
      if (!CONNECT_CODES.has(failure.code)) throw failure;
      if (failure.code === 'connect_wrong_secret') {
        setSecret('');
        setSecretError(errorText(failure.code));
        document.getElementById(CONNECT_SECRET_ID)?.focus();
        return false;
      }
      if (failure.code === 'connect_no_settings' || failure.code === 'connect_settings_damaged') {
        if (failure.connectId !== undefined) hold(failure.connectId);
        setWithoutOffered(failure.connectId !== undefined);
      }
      setProblem(sentenceOf(failure));
      // The app is set up already: loading the state leaves this page.
      if (failure.code === 'connect_not_allowed') void refresh();
      return false;
    } finally {
      setOpening(false);
    }
  }

  const connect: ConnectMode = { secret, onSecret: setSecret, secretError, open };

  /** The connecting is gone (too long ago, or the app is set up already). */
  function gone(failure: ApiFailure): void {
    if (failure.code === 'not_logged_in' || failure.code === 'connect_not_allowed') {
      hold(null);
      void refresh();
      if (failure.code === 'connect_not_allowed') setTakeError(sentenceOf(failure));
      return;
    }
    void restart(sentenceOf(failure));
  }

  /** The state is loaded after the connecting went through; it brings the overview. */
  async function moveOn(): Promise<void> {
    setReload(await refresh());
  }

  async function takeOver(withoutSettings: boolean): Promise<void> {
    const id = live.current;
    if (id === null || taking) return;
    setTakeError(null);
    setTaking(true);
    try {
      await connectFinish(id, withoutSettings ? { withoutSettings: true } : undefined);
    } catch (caught) {
      const failure = failureOf(caught);
      setTaking(false);
      // A backup opened with a password needs its emergency key first, also without settings.
      if (withoutSettings && !without && failure.code === 'invalid_input') {
        setWithout(true);
        setKeyDone(false);
        setPhase('key');
        return;
      }
      if (failure.code === 'connect_expired' || failure.code === 'connect_not_allowed' || failure.code === 'not_logged_in') {
        gone(failure);
        return;
      }
      setTakeError(errorText(failure.code, failure.retryAfterSeconds));
      return;
    }
    // Done: nothing is left for the page to drop, and the secret (kept after „Ohne Einstellungen") has done its work.
    hold(null);
    setSecret('');
    setFinished(true);
    setTaking(false);
    await moveOn();
  }

  async function goBack(): Promise<void> {
    await drop();
    props.onBack();
  }

  const title = phase === 'where' ? texts.whereTitle : phase === 'found' ? texts.foundTitle : texts.keyTitle;
  const lock = taking || finished;
  const needsKey = phase === 'found' ? found?.secretKind === 'password' : true;

  return (
    <main className="auth-page">
      <div className="auth-panel sb-panel">
        <Brand className="auth-brand" size={40} />
        <h1 ref={headingRef} className="auth-title sb-title" tabIndex={-1}>
          {title}
        </h1>

        {phase === 'where' && (
          <>
            <p className="auth-intro">{texts.whereIntro}</p>
            <KindChoice kinds={kinds} kind={kind} busy={opening} onChange={setKind} />
            <ConnectForm kind={kind} connect={connect} />
            {/* Always there, so a screen reader announces it when it appears. */}
            <p className="cn-status" role="status">
              {opening ? texts.opening : ''}
            </p>
            {problem !== null && (
              <p className="auth-error" role="alert">
                {problem}
              </p>
            )}
            {keyVoid && (
              <p className="auth-error" role="alert">
                {texts.keyVoid}
              </p>
            )}
            {withoutOffered && (
              <div className="cn-actions">
                <button type="button" className="sb-btn sb-btn-quiet" disabled={taking || opening} onClick={() => void takeOver(true)}>
                  {texts.withoutSettings}
                </button>
              </div>
            )}
            {takeError !== null && (
              <p className="auth-error" role="alert">
                {takeError}
              </p>
            )}
            <div className="cn-actions">
              <button type="button" className="sb-btn sb-btn-text" disabled={opening || taking} onClick={() => void goBack()}>
                {texts.back}
              </button>
            </div>
          </>
        )}

        {phase !== 'where' && (
          <>
            {found !== null && <Found found={found} />}
            {needsKey && !keyDone && connectId !== null && (
              <KeyStep
                connectId={connectId}
                onDone={() => setKeyDone(true)}
                onGone={gone}
                onFresh={() => {
                  freshShown.current = true;
                }}
              />
            )}
            {!needsKey && found !== null && <p className="auth-hint">{texts.keyAsPassword}</p>}
            {keyDone && (
              <>
                {!without && <p className="auth-hint">{texts.takeOverHint}</p>}
                {takeError !== null && (
                  <p className="auth-error" role="alert">
                    {takeError}
                  </p>
                )}
                {reload === null ? (
                  <button type="button" className="auth-button" disabled={lock} onClick={() => void takeOver(without)}>
                    {without ? texts.withoutSettings : texts.takeOver}
                  </button>
                ) : (
                  <div className="sb-reload">
                    <p className="auth-error sb-reload-text" role="alert">
                      {errorText(reload.code, reload.retryAfterSeconds)}
                    </p>
                    <button type="button" className="sb-btn sb-btn-quiet" autoFocus onClick={() => void moveOn()}>
                      {t.common.retry}
                    </button>
                  </div>
                )}
              </>
            )}
            {!finished && (
              <div className="cn-actions">
                <button type="button" className="sb-btn sb-btn-text" disabled={taking} onClick={() => void restart(null)}>
                  {texts.back}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </main>
  );
}

/** The form of the chosen kind, in the mode `connect`; a new one for each kind, so what was typed does not carry over. */
function ConnectForm(props: { kind: AddKind; connect: ConnectMode }) {
  const { kind, connect } = props;
  const none = () => undefined;
  if (kind === 'local') {
    return <TargetForm key="local" submitLabel={t.connect.open} connect={connect} onAdded={none} />;
  }
  if (kind === 'onedrive') {
    return <OneDriveTargetForm key="onedrive" targets={[]} connect={connect} onAdded={none} onDone={none} />;
  }
  if (kind === 'gdrive') {
    return <GoogleDriveTargetForm key="gdrive" targets={[]} connect={connect} onAdded={none} onDone={none} />;
  }
  if (kind === 'storagebox' || kind === 'sftp') {
    return <RemoteTargetForm key={kind} kind={kind} targets={[]} connect={connect} onAdded={none} onDone={none} />;
  }
  const KindForm = isHandledKind(kind) ? kindForms()[kind].Form : null;
  return KindForm === null ? null : <KindForm key={kind} targets={[]} connect={connect} onAdded={none} onDone={none} />;
}
