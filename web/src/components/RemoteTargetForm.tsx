import type { TargetView } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiFailure, addRemoteTarget, testConnection } from '../api.ts';
import type { RemoteTargetInput } from '../api.ts';
import { formatBytes } from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Icon } from './Icon.tsx';
import { ConnectSecretField, type ConnectMode } from './TargetForm.tsx';
import { parseLimit } from './UploadLimitDialog.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
// The choices of a form (overview.css).
import '../styles/overview.css';
import '../styles/settings.css';

type Field = 'name' | 'host' | 'port' | 'user' | 'password' | 'path' | 'limit';
type Reasons = Partial<Record<Field, string>>;
/** The order of the fields on screen, for the focus. */
const FIELD_ORDER: readonly Field[] = ['name', 'host', 'user', 'password', 'path', 'port', 'limit'];

const DEFAULT_PATH = 'unraid-backup';
const DEFAULT_PORT = { storagebox: '23', sftp: '22' } as const;
/** The first limit offered when no target over the internet exists yet, in Mbit/s. */
const FIRST_LIMIT = '10';

/** `u123456.your-storagebox.de` and `u123456-sub1.your-storagebox.de` give the user `u123456` / `u123456-sub1`. */
const STORAGEBOX_HOST = /^(u\d+(?:-sub\d+)?)\.your-storagebox\.de$/i;

function userOf(host: string): string {
  return STORAGEBOX_HOST.exec(host.trim())?.[1] ?? '';
}

/**
 * The limit offered in the field: that of the target over the internet that was made last (empty when it has none),
 * and 10 when there is no such target yet.
 */
export function suggestedLimit(targets: TargetView[]): string {
  let newest: TargetView | null = null;
  for (const target of targets) {
    if (target.takesUploadLimit && (newest === null || Date.parse(target.createdAt) > Date.parse(newest.createdAt))) newest = target;
  }
  if (newest === null) return FIRST_LIMIT;
  return newest.uploadLimitMbit === null ? '' : String(newest.uploadLimitMbit);
}

function fieldOf(failure: ApiFailure): Field | null {
  switch (failure.field) {
    case 'name':
    case 'host':
    case 'port':
    case 'user':
    case 'password':
    case 'path':
      return failure.field;
    case 'uploadLimitMbit':
      return 'limit';
    default:
      return null;
  }
}

/**
 * A new target over SFTP: a Hetzner Storage Box or any SFTP server. „Verbindung testen" stores nothing and says the
 * result in words. The password stays in the form's state while the form is open, so one typing serves the test and the
 * set-up; it is emptied once the target is made, and goes with the form. After a set-up with `keyFallback` the form says so and waits for
 * „Fertig". `onAdded` gets the new target at once (the list behind it); `onDone` closes the dialog.
 */
export function RemoteTargetForm(props: {
  kind: 'storagebox' | 'sftp';
  /** The targets there are: the limit of the last one over the internet is offered. */
  targets: TargetView[];
  /** A sentence above the buttons. */
  note?: ReactNode;
  /** Whether the target is being made right now (the kind cannot be switched meanwhile). */
  onBusy?(busy: boolean): void;
  onAdded(target: TargetView): void;
  onDone(): void;
  /**
   * The mode `connect` (ConnectMode): no „Verbindung testen", no note, no choice of the login (it is the password), the
   * secret field, nothing is added.
   */
  connect?: ConnectMode;
}): React.JSX.Element {
  const { kind } = props;
  const texts = t.remoteForm;
  const isBox = kind === 'storagebox';
  const { refresh } = useSession();
  const id = useId();
  const ids = (field: Field) => `${id}-${field}`;
  const [name, setName] = useState<string>(texts.defaultNames[kind]);
  const [host, setHost] = useState('');
  /** What the owner typed in „Benutzer"; null until he does, so the field follows the address. */
  const [typedUser, setTypedUser] = useState<string | null>(null);
  const [port, setPort] = useState<string>(DEFAULT_PORT[kind]);
  const [password, setPassword] = useState('');
  // While connecting the server signs in with the typed password and keeps it; it deposits no key (TargetService): the
  // form offers no choice then, and says what is true for the password.
  const [auth, setAuth] = useState<'key' | 'password'>(props.connect === undefined ? 'key' : 'password');
  const [path, setPath] = useState(DEFAULT_PATH);
  /** What the owner typed in the limit; null until he does, so the field follows the targets. */
  const [typedLimit, setTypedLimit] = useState<string | null>(null);
  const [reasons, setReasons] = useState<Reasons>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ keyFallback: boolean } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);

  const user = typedUser ?? (isBox ? userOf(host) : '');
  const limit = typedLimit ?? suggestedLimit(props.targets);
  const locked = busy || testing || created !== null;
  const typedPort = port.trim() === '' ? DEFAULT_PORT[kind] : port.trim();
  const typedPath = path.trim() === '' ? DEFAULT_PATH : path.trim();

  // The owner of the dialog may not switch the kind while the target is being made. Closing is never locked.
  useEffect(() => {
    props.onBusy?.(busy);
  }, [busy]);
  // The lock never outlives the form, however it goes (the same render that closes the dialog unmounts it).
  const onBusy = useRef(props.onBusy);
  onBusy.current = props.onBusy;
  useEffect(() => () => onBusy.current?.(false), []);
  // A form that is gone changes nothing visible but hands over the target it made (`onAdded`).
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A result of „Verbindung testen" speaks of what was typed then: a change takes it back.
  useEffect(() => {
    setTest(null);
  }, [name, host, typedUser, port, password, auth, path, typedLimit]);

  // „Fertig" takes the place of „Ziel anlegen": focus goes to it.
  const waitsForDone = created?.keyFallback === true;
  useEffect(() => {
    if (waitsForDone) doneRef.current?.focus();
  }, [waitsForDone]);

  /** The reasons of what is typed; the name only for „Ziel anlegen". */
  function check(withName: boolean): Reasons {
    const found: Reasons = {};
    const errors = texts.errors;
    if (withName && name.trim() === '') found.name = errors.name;
    if (host.trim() === '') found.host = errors.host;
    if (user.trim() === '') found.user = errors.user;
    if (password === '') found.password = errors.password;
    if (!(/^\d{1,5}$/.test(typedPort) && Number(typedPort) >= 1 && Number(typedPort) <= 65535)) {
      found.port = errors.port;
    }
    const parsed = parseLimit(limit);
    if (!parsed.ok) found.limit = parsed.error;
    return found;
  }

  function focusFirst(found: Reasons): void {
    const first = FIELD_ORDER.find((field) => found[field] !== undefined);
    if (first === undefined) return;
    if (first === 'port') formRef.current?.querySelector('details')?.setAttribute('open', '');
    const element = document.getElementById(ids(first));
    element?.focus();
    element?.scrollIntoView?.({ block: 'nearest' });
  }

  /** The request as the form holds it. The caller has checked the fields, so the limit is valid. */
  function input(withName: boolean): RemoteTargetInput {
    const parsed = parseLimit(limit);
    return {
      kind,
      ...(withName ? { name: name.trim() } : {}),
      host: host.trim(),
      port: Number(typedPort),
      user: user.trim(),
      path: typedPath,
      auth,
      password,
      uploadLimitMbit: parsed.ok ? parsed.value : null,
    };
  }

  function showFailure(failure: ApiFailure): void {
    const field = fieldOf(failure);
    const text = errorText(failure.code, failure.retryAfterSeconds);
    if (field === null) {
      setFormError(text);
    } else {
      setReasons({ [field]: text });
      focusFirst({ [field]: text });
    }
    // The session has ended: loading it again brings the login page.
    if (failure.code === 'not_logged_in') void refresh();
  }

  async function onTest(): Promise<void> {
    if (locked) return;
    setFormError(null);
    setTest(null);
    const found = check(false);
    setReasons(found);
    if (Object.keys(found).length > 0) {
      focusFirst(found);
      return;
    }
    const request = input(false);
    setPort(typedPort);
    setPath(typedPath);
    setTesting(true);
    try {
      const result = await testConnection(request);
      if (!mounted.current) return;
      setTest({
        ok: true,
        text:
          result.totalBytes !== null && result.freeBytes !== null
            ? texts.connected(formatBytes(result.totalBytes), formatBytes(result.freeBytes))
            : texts.connectedNoSpace,
      });
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (!mounted.current) {
        if (failure.code === 'not_logged_in') void refresh();
        return;
      }
      setTest({ ok: false, text: errorText(failure.code, failure.retryAfterSeconds) });
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      setTesting(false);
    }
  }

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (locked) return;
    setFormError(null);
    const found = check(true);
    setReasons(found);
    if (Object.keys(found).length > 0) {
      focusFirst(found);
      return;
    }
    const request = input(true);
    setPort(typedPort);
    setPath(typedPath);
    setBusy(true);
    if (props.connect !== undefined) {
      // Vorhandenes Backup verbinden: nothing is made; the input goes to the page and the form stays open.
      try {
        await props.connect.open(request);
      } catch (caught) {
        const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
        if (mounted.current) showFailure(failure);
        else if (failure.code === 'not_logged_in') void refresh();
      } finally {
        if (mounted.current) setBusy(false);
      }
      return;
    }
    let target: TargetView & { keyFallback: boolean };
    try {
      target = await addRemoteTarget(request);
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // The form is gone (the dialog was closed): its error is of no concern to a dialog opened since.
      if (!mounted.current) {
        if (failure.code === 'not_logged_in') void refresh();
        return;
      }
      showFailure(failure);
      setBusy(false);
      return;
    }
    // Hand the target over, also when the form is gone: the list shows it.
    if (!mounted.current) {
      props.onAdded(target);
      return;
    }
    setBusy(false);
    setPassword('');
    // The target is made: the form stays locked for good, as sending it again would make a second one.
    setCreated({ keyFallback: target.keyFallback });
    props.onAdded(target);
    if (!target.keyFallback) props.onDone();
  }

  const describedBy = (field: Field, ...more: (string | false)[]) =>
    [reasons[field] !== undefined && `${ids(field)}-error`, ...more].filter((item) => item !== false).join(' ') || undefined;
  const reason = (field: Field) =>
    reasons[field] === undefined ? null : (
      <p className="auth-error sb-field-error" id={`${ids(field)}-error`} role="alert">
        {reasons[field]}
      </p>
    );

  const portField = (
    <div className={isBox ? 'auth-field' : 'auth-field tf-span-1'}>
      <label className="auth-label" htmlFor={ids('port')}>
        {texts.port}
      </label>
      <input
        className="auth-input"
        id={ids('port')}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        value={port}
        readOnly={locked}
        aria-invalid={reasons.port === undefined ? undefined : true}
        aria-describedby={describedBy('port')}
        onChange={(event) => setPort(event.target.value)}
      />
      {reason('port')}
    </div>
  );

  return (
    <form ref={formRef} className={locked ? 'tf tf-grid tf-busy' : 'tf tf-grid'} noValidate onSubmit={(event) => void onSubmit(event)}>
      {isBox && <p className="auth-hint rf-help">{texts.storageboxHelp}</p>}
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
      <div className={isBox ? 'auth-field' : 'auth-field tf-span-3'}>
        <label className="auth-label" htmlFor={ids('host')}>
          {isBox ? texts.storageboxHost : texts.host}
        </label>
        <input
          className="auth-input"
          id={ids('host')}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={host}
          readOnly={locked}
          aria-invalid={reasons.host === undefined ? undefined : true}
          aria-describedby={describedBy('host')}
          onChange={(event) => setHost(event.target.value)}
        />
        {reason('host')}
      </div>
      {!isBox && portField}
      <div className="auth-field tf-span-2">
        <label className="auth-label" htmlFor={ids('user')}>
          {texts.user}
        </label>
        <input
          className="auth-input"
          id={ids('user')}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={user}
          readOnly={locked}
          aria-invalid={reasons.user === undefined ? undefined : true}
          aria-describedby={describedBy('user')}
          onChange={(event) => setTypedUser(event.target.value)}
        />
        {reason('user')}
      </div>
      <div className="auth-field tf-span-2">
        <label className="auth-label" htmlFor={ids('password')}>
          {texts.password}
        </label>
        <input
          className="auth-input"
          id={ids('password')}
          type="password"
          autoComplete="new-password"
          value={password}
          readOnly={locked}
          aria-invalid={reasons.password === undefined ? undefined : true}
          aria-describedby={describedBy('password', isBox && `${ids('password')}-note`)}
          onChange={(event) => setPassword(event.target.value)}
        />
        {reason('password')}
        {isBox && (
          <p className="auth-hint" id={`${ids('password')}-note`}>
            {auth === 'key' ? texts.passwordNote : texts.passwordNoteSaved}
          </p>
        )}
      </div>
      {props.connect === undefined && (
      <div className="auth-field">
        <span className="auth-label" id={`${id}-auth`}>
          {texts.auth}
        </span>
        <div role="radiogroup" aria-labelledby={`${id}-auth`} className="ov-choices">
          {(['key', 'password'] as const).map((choice) => (
            <label key={choice} className="ov-choice">
              <input
                type="radio"
                className="ov-radio"
                name={`${id}-auth`}
                checked={auth === choice}
                disabled={locked}
                onChange={() => setAuth(choice)}
              />
              <span className="ov-choice-text">
                <span className="ov-choice-name">{choice === 'key' ? texts.authKey : texts.authPassword}</span>
              </span>
            </label>
          ))}
        </div>
      </div>
      )}
      <div className="auth-field">
        <label className="auth-label" htmlFor={ids('path')}>
          {isBox ? texts.storageboxPath : texts.path}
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
          aria-describedby={describedBy('path')}
          onChange={(event) => setPath(event.target.value)}
        />
        {reason('path')}
      </div>
      {isBox && (
        <details className="rf-advanced more">
          <summary>
            {texts.advanced}
            <Icon name="chevron" size="s" />
          </summary>
          {portField}
        </details>
      )}
      <div className="auth-field">
        <label className="auth-label" htmlFor={ids('limit')}>
          {texts.uploadLimit}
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
          {texts.uploadLimitHint}
        </p>
        {reason('limit')}
      </div>

      {props.connect !== undefined && <ConnectSecretField connect={props.connect} locked={locked} />}
      {created === null && props.connect === undefined && props.note !== undefined && <p className="auth-hint rf-note">{props.note}</p>}

      {props.connect === undefined && (
      <div className="rf-test">
        <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={locked ? true : undefined} onClick={() => void onTest()}>
          {texts.test}
        </button>
        {/* Always there, so a screen reader announces the result when it appears. */}
        <p className="rf-test-result" role="status">
          {testing ? texts.testing : (test?.text ?? null)}
        </p>
      </div>
      )}

      {formError !== null && (
        <p className="auth-error" role="alert">
          {formError}
        </p>
      )}
      {created?.keyFallback === true && (
        <p className="auth-hint rf-fallback" role="alert">
          {isBox ? texts.keyFallback : texts.keyFallbackSftp}
        </p>
      )}
      {created?.keyFallback === true ? (
        <button ref={doneRef} className="auth-button" type="button" onClick={props.onDone}>
          {texts.done}
        </button>
      ) : (
        <button className="auth-button" type="submit" aria-disabled={locked ? true : undefined}>
          {props.connect !== undefined ? t.connect.open : busy ? texts.busy : texts.submit}
        </button>
      )}
    </form>
  );
}
