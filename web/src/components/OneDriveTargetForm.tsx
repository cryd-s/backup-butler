import type { TargetView } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiFailure, addOneDrive, dropSignIn, testOneDrive } from '../api.ts';
import type { ClientErrorCode } from '../api.ts';
import { formatBytes } from '../format.ts';
import { useSession } from '../session.tsx';
import { t } from '../strings.ts';
import { MicrosoftSignIn, oneDriveErrorText } from './MicrosoftSignIn.tsx';
import { suggestedLimit } from './RemoteTargetForm.tsx';
import { ConnectSecretField, type ConnectMode } from './TargetForm.tsx';
import { parseLimit } from './UploadLimitDialog.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/settings.css';

type Field = 'name' | 'path' | 'limit';
type Reasons = Partial<Record<Field, string>>;
/** The order of the fields on screen, for the focus. */
const FIELD_ORDER: readonly Field[] = ['name', 'path', 'limit'];

/** The folder in OneDrive the form offers (Spec E13, as the server's DEFAULT_ONEDRIVE_PATH). */
const DEFAULT_PATH = 'Unraid-Backup';

const failureOf = (caught: unknown) => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/** Refusals of „Ziel anlegen" that say OneDrive was not reached: the result of an earlier test is no longer true. */
const CONNECTION_REFUSALS: ReadonlySet<ClientErrorCode> = new Set(['onedrive_unreachable', 'timed_out']);

function fieldOf(failure: ApiFailure): Field | null {
  switch (failure.field) {
    case 'name':
    case 'path':
      return failure.field;
    case 'uploadLimitMbit':
      return 'limit';
    default:
      return null;
  }
}

/** The result of „Verbindung testen": the space and what the app does with the folder, or why there is none. */
type TestResult = { ok: true; lines: [string, string] } | { ok: false; text: string };

/**
 * A new target in OneDrive: name, folder, upload limit and the sign-in at Microsoft (MicrosoftSignIn). Once signed in,
 * the form tests the folder at once (testOneDrive), and „Verbindung testen" does so again; the result belongs to the
 * folder it was made for and goes when the folder changes. „Ziel anlegen" before the sign-in only asks for it. The
 * sign-in the form holds is dropped when the form goes without a target made, never while a request that uses it is
 * out; after a target was made the app has dropped it itself. When the app no longer knows it (its 15 minutes are
 * over, another tab began a sign-in), the form says so and is back at „Bei Microsoft anmelden", with what was typed.
 * `onAdded` gets the new target at once, also when the form is gone by then; `onDone` closes the dialog.
 */
export function OneDriveTargetForm(props: {
  /** The targets there are: the limit of the last one over the internet is offered. */
  targets: TargetView[];
  /** A sentence above the buttons. */
  note?: ReactNode;
  onAdded(target: TargetView): void;
  onDone(): void;
  /** Whether the target is being made right now (the kind cannot be switched meanwhile). */
  onBusy?(busy: boolean): void;
  /** The mode `connect` (ConnectMode): no „Verbindung testen", no note, the secret field, nothing is added. */
  connect?: ConnectMode;
}): React.JSX.Element {
  const texts = t.oneDrive;
  const remote = t.remoteForm;
  const { refresh } = useSession();
  const id = useId();
  const ids = (field: Field) => `${id}-${field}`;
  const [name, setName] = useState<string>(texts.defaultName);
  const [path, setPath] = useState(DEFAULT_PATH);
  /** What the owner typed in the limit; null until he does, so the field follows the targets. */
  const [typedLimit, setTypedLimit] = useState<string | null>(null);
  const [reasons, setReasons] = useState<Reasons>({});
  const [formError, setFormError] = useState<string | null>(null);
  /** The finished sign-in the form holds. */
  const [signedIn, setSignedIn] = useState<string | null>(null);
  /** Why the sign-in before ended; MicrosoftSignIn shows it until a new start. */
  const [notice, setNotice] = useState<string | null>(null);
  /** A new MicrosoftSignIn for each return to the sign-in. */
  const [round, setRound] = useState(0);
  const [test, setTest] = useState<TestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  /** The sign-in this form holds and must drop when it goes; null once handed to a target or gone at the app. */
  const owned = useRef<string | null>(null);
  /** Requests out that use it: it is not dropped before they have answered. */
  const out = useRef(0);
  /** A form that is gone changes nothing visible but hands over the target it made (`onAdded`). */
  const alive = useRef(true);

  const limit = typedLimit ?? suggestedLimit(props.targets);
  const locked = busy || testing || created;
  const typedPath = path.trim() === '' ? DEFAULT_PATH : path.trim();

  function dropIfDone(): void {
    if (alive.current || out.current > 0 || owned.current === null) return;
    void dropSignIn(owned.current);
    owned.current = null;
  }

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      dropIfDone();
    };
  }, []);

  // The owner of the dialog may not switch the kind while the target is being made. Closing is never locked.
  useEffect(() => {
    props.onBusy?.(busy);
  }, [busy]);
  // The lock never outlives the form, however it goes.
  const onBusy = useRef(props.onBusy);
  onBusy.current = props.onBusy;
  useEffect(() => () => onBusy.current?.(false), []);

  // A result of the test speaks of the folder it was made for: another folder takes it back.
  useEffect(() => {
    setTest(null);
  }, [path]);

  function focusFirst(found: Reasons): void {
    const first = FIELD_ORDER.find((field) => found[field] !== undefined);
    if (first === undefined) return;
    const element = document.getElementById(ids(first));
    element?.focus();
    element?.scrollIntoView?.({ block: 'nearest' });
  }

  /** The app no longer knows the sign-in: back to „Bei Microsoft anmelden", with the reason above it. */
  function lost(failure: ApiFailure): void {
    owned.current = null;
    setSignedIn(null);
    setTest(null);
    setFormError(null);
    setNotice(oneDriveErrorText(failure));
    setRound((previous) => previous + 1);
  }

  /** A refusal of the test or the set-up: at its field, or in `elsewhere`. */
  function showFailure(failure: ApiFailure, elsewhere: (text: string) => void): void {
    if (failure.code === 'signin_not_found') {
      lost(failure);
      return;
    }
    const field = fieldOf(failure);
    if (field === null) {
      elsewhere(oneDriveErrorText(failure));
      return;
    }
    // The folder has a rule of its own, which the general „Bitte prüfe deine Eingaben." does not tell.
    const text = field === 'path' && failure.code === 'invalid_input' ? texts.pathError : oneDriveErrorText(failure);
    setReasons({ [field]: text });
    focusFirst({ [field]: text });
  }

  async function runTest(signInId: string): Promise<void> {
    setTest(null);
    setReasons({});
    setPath(typedPath);
    setTesting(true);
    out.current += 1;
    try {
      const result = await testOneDrive(signInId, typedPath);
      if (!alive.current) return;
      const space = result.totalBytes !== null && result.freeBytes !== null
        ? remote.connected(formatBytes(result.totalBytes), formatBytes(result.freeBytes))
        : texts.connectedNoSpace;
      const folder = result.folder === 'new' ? texts.folderNew : result.folder === 'empty' ? texts.folderEmpty : texts.folderTarget;
      setTest({ ok: true, lines: [space, folder] });
    } catch (caught) {
      const failure = failureOf(caught);
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      if (!alive.current) return;
      showFailure(failure, (text) => setTest({ ok: false, text }));
    } finally {
      out.current -= 1;
      if (alive.current) setTesting(false);
      dropIfDone();
    }
  }

  function onSignedIn(signInId: string): void {
    owned.current = signInId;
    setSignedIn(signInId);
    setNotice(null);
    // „Melde dich zuerst bei Microsoft an." and whatever stood there before are no longer true.
    setFormError(null);
    // Nothing is tested when a backup is connected: the folder is the one the owner opens.
    if (props.connect === undefined) void runTest(signInId);
  }

  function onTest(): void {
    if (locked || signedIn === null) return;
    setFormError(null);
    void runTest(signedIn);
  }

  function check(): Reasons {
    const found: Reasons = {};
    if (name.trim() === '') found.name = remote.errors.name;
    const parsed = parseLimit(limit);
    if (!parsed.ok) found.limit = parsed.error;
    return found;
  }

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (locked) return;
    setFormError(null);
    const found = check();
    setReasons(found);
    if (Object.keys(found).length > 0) {
      focusFirst(found);
      return;
    }
    if (signedIn === null) {
      setFormError(texts.signInFirst);
      return;
    }
    const parsed = parseLimit(limit);
    const request = {
      kind: 'onedrive' as const,
      name: name.trim(),
      path: typedPath,
      uploadLimitMbit: parsed.ok ? parsed.value : null,
      signInId: signedIn,
    };
    setPath(typedPath);
    setBusy(true);
    out.current += 1;
    if (props.connect !== undefined) {
      // Vorhandenes Backup verbinden: nothing is made; the input goes to the page and the form stays open.
      try {
        // The app takes the sign-in with the backup it opened; after a refusal it keeps it, as at „Ziel anlegen".
        if (await props.connect.open(request)) owned.current = null;
      } catch (caught) {
        const failure = failureOf(caught);
        if (failure.code === 'not_logged_in') void refresh();
        if (alive.current) showFailure(failure, setFormError);
      } finally {
        out.current -= 1;
        if (alive.current) setBusy(false);
        else dropIfDone();
      }
      return;
    }
    let target: TargetView;
    try {
      target = await addOneDrive(request);
    } catch (caught) {
      out.current -= 1;
      const failure = failureOf(caught);
      if (failure.code === 'not_logged_in') void refresh();
      // The form is gone (the dialog was closed): its error is of no concern to a dialog opened since.
      if (!alive.current) {
        dropIfDone();
        return;
      }
      setBusy(false);
      // OneDrive was not reached now: an earlier „Verbunden …" would contradict the sentence.
      if (CONNECTION_REFUSALS.has(failure.code)) setTest(null);
      // The sign-in is kept by the app after a refusal: a new name or folder needs no new sign-in.
      showFailure(failure, setFormError);
      return;
    }
    out.current -= 1;
    // The app dropped the sign-in with the target made.
    owned.current = null;
    if (!alive.current) {
      props.onAdded(target);
      return;
    }
    setBusy(false);
    // The target is made: the form stays locked for good, as sending it again would make a second one.
    setCreated(true);
    props.onAdded(target);
    props.onDone();
  }

  const describedBy = (field: Field, ...more: string[]) =>
    [...(reasons[field] === undefined ? [] : [`${ids(field)}-error`]), ...more].join(' ') || undefined;
  const reason = (field: Field) =>
    reasons[field] === undefined ? null : (
      <p className="auth-error sb-field-error" id={`${ids(field)}-error`} role="alert">
        {reasons[field]}
      </p>
    );

  let testText: ReactNode = null;
  if (testing) testText = remote.testing;
  else if (test?.ok === true) testText = <><span>{test.lines[0]}</span> <span>{test.lines[1]}</span></>;
  else if (test?.ok === false) testText = test.text;

  return (
    <form ref={formRef} className={locked ? 'tf tf-busy' : 'tf'} noValidate onSubmit={(event) => void onSubmit(event)}>
      <p className="auth-hint rf-help">{texts.help}</p>
      <div className="auth-field">
        <label className="auth-label" htmlFor={ids('name')}>
          {t.targetForm.name}
        </label>
        <input
          className="auth-input"
          id={ids('name')}
          type="text"
          autoComplete="off"
          value={name}
          readOnly={locked}
          aria-invalid={reasons.name === undefined ? undefined : true}
          aria-describedby={describedBy('name')}
          onChange={(event) => setName(event.target.value)}
        />
        {reason('name')}
      </div>
      <div className="auth-field">
        <label className="auth-label" htmlFor={ids('path')}>
          {texts.path}
        </label>
        <input
          className="auth-input"
          id={ids('path')}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={path}
          readOnly={locked}
          aria-invalid={reasons.path === undefined ? undefined : true}
          aria-describedby={describedBy('path', `${ids('path')}-hint`)}
          onChange={(event) => setPath(event.target.value)}
        />
        <p className="auth-hint" id={`${ids('path')}-hint`}>
          {texts.pathHint}
        </p>
        {reason('path')}
      </div>
      <div className="auth-field">
        <label className="auth-label" htmlFor={ids('limit')}>
          {remote.uploadLimit}
        </label>
        <div className="rf-limit">
          <input
            className="auth-input rf-limit-input"
            id={ids('limit')}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={limit}
            readOnly={locked}
            aria-invalid={reasons.limit === undefined ? undefined : true}
            aria-describedby={describedBy('limit', `${ids('limit')}-hint`)}
            onChange={(event) => setTypedLimit(event.target.value)}
          />
          <span>{t.settings.limit.unit}</span>
        </div>
        <p className="auth-hint" id={`${ids('limit')}-hint`}>
          {remote.uploadLimitHint}
        </p>
        {reason('limit')}
      </div>

      {signedIn === null ? (
        <MicrosoftSignIn key={round} onSignedIn={onSignedIn} disabled={locked} {...(notice === null ? {} : { notice })} />
      ) : (
        <div className="auth-field">
          <span className="auth-label">{texts.signInHeading}</span>
          <p className="auth-hint">{texts.signedIn}</p>
        </div>
      )}

      {props.connect !== undefined && <ConnectSecretField connect={props.connect} locked={locked} />}
      {!created && props.connect === undefined && props.note !== undefined && <p className="auth-hint rf-note">{props.note}</p>}

      {props.connect === undefined && (
      <div className="rf-test">
        {signedIn !== null && (
          <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={locked ? true : undefined} onClick={onTest}>
            {remote.test}
          </button>
        )}
        {/* Always there, so a screen reader announces the result when it appears. */}
        <p className="rf-test-result" role="status">
          {testText}
        </p>
      </div>
      )}

      {formError !== null && (
        <p className="auth-error" role="alert">
          {formError}
        </p>
      )}
      <button className="auth-button" type="submit" aria-disabled={locked ? true : undefined}>
        {props.connect !== undefined ? t.connect.open : busy ? remote.busy : remote.submit}
      </button>
    </form>
  );
}
