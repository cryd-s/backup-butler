import type { TargetView } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, addKindTarget, testKindTarget } from '../api.ts';
import { formatBytes } from '../format.ts';
import { splitNasAddress } from '../nas-address.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { ConnectSecretField, type KindFormProps } from './TargetForm.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/settings.css';

// NAS oder PC im Heimnetz (Ziele außerhalb, Teil 4, Design 3): the app connects itself to the Windows share of the
// device, with the address, the share, the user and the password. No port and no domain (H8: rclone's 445 and
// WORKGROUP), and no upload limit: a NAS is a target in the house. „Verbindung testen", its answers and „Ziel anlegen"
// are the remote form's words (t.remoteForm), but the answer without a space (t.nasForm.connectedNoSpace); a field's
// own sentence is in t.nasForm.errors.

/** „Ziel hinzufügen" lists „NAS oder PC im Heimnetz". */
export const offered: boolean = true;

type Field = 'name' | 'host' | 'share' | 'user' | 'password' | 'path';
type Reasons = Partial<Record<Field, string>>;
/** The values of the three fields a whole address spreads over. */
interface Typed {
  host: string;
  share: string;
  path: string;
}
/** The order of the fields on screen, for the focus. */
const FIELD_ORDER: readonly Field[] = ['name', 'host', 'share', 'user', 'password', 'path'];

const DEFAULT_PATH = 'unraid-backup';
/** What a share's name cannot hold (nas-input.ts refuses more; the form names the two the owner may type). */
const NOT_IN_SHARE = /[\\/]/;

function fieldOf(failure: ApiFailure): Field | null {
  const field = failure.field;
  return FIELD_ORDER.find((known) => known === field) ?? null;
}

/**
 * A new NAS or PC in the home network. „Verbindung testen" stores nothing and says the result in words. The password
 * stays in the form's state while the form is open, so one typing serves the test and the set-up, and is sent exactly
 * as typed (a space at either end belongs to it); it is emptied once the target is made, and goes with the form.
 */
export function NasTargetForm(props: KindFormProps): React.JSX.Element {
  const texts = t.nasForm;
  const remote = t.remoteForm;
  const { refresh } = useSession();
  const id = useId();
  const ids = (field: Field) => `${id}-${field}`;
  const [name, setName] = useState<string>(texts.defaultName);
  const [host, setHost] = useState('');
  const [share, setShare] = useState('');
  const [guest, setGuest] = useState(false);
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [path, setPath] = useState(DEFAULT_PATH);
  const [reasons, setReasons] = useState<Reasons>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [test, setTest] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(false);

  const locked = busy || testing || created;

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
  }, [name, host, share, guest, user, password, path]);

  /** The reasons of what is typed; the name only for „Ziel anlegen". */
  function check(withName: boolean, typed: Typed): Reasons {
    const found: Reasons = {};
    const errors = texts.errors;
    if (withName && name.trim() === '') found.name = remote.errors.name;
    if (typed.host.trim() === '') found.host = errors.host;
    if (typed.share.trim() === '' || NOT_IN_SHARE.test(typed.share)) found.share = errors.share;
    // A guest has neither user nor password.
    if (!guest) {
      if (user.trim() === '' || /\s/.test(user.trim())) found.user = errors.user;
      if (password === '') found.password = errors.password;
    }
    return found;
  }

  /**
   * A whole address in „Adresse" is spread over host, share and folder (the folder only when the address has one).
   * Returns the values the fields hold afterwards, so the check and the request of the same click use them already.
   */
  function spread(): Typed {
    const parts = splitNasAddress(host);
    if (parts === null) return { host, share, path };
    setHost(parts.host);
    setShare(parts.share);
    if (parts.path !== null) setPath(parts.path);
    return { host: parts.host, share: parts.share, path: parts.path ?? path };
  }

  function focusFirst(found: Reasons): void {
    const first = FIELD_ORDER.find((field) => found[field] !== undefined);
    if (first === undefined) return;
    const element = document.getElementById(ids(first));
    element?.focus();
    element?.scrollIntoView?.({ block: 'nearest' });
  }

  /** The request as the form holds it; the password as typed; a guest sends neither user nor password. */
  function input(typed: Typed) {
    const where = {
      kind: 'nas' as const,
      host: typed.host.trim(),
      share: typed.share.trim(),
      path: typed.path.trim() === '' ? DEFAULT_PATH : typed.path.trim(),
    };
    return guest ? { ...where, guest: true as const } : { ...where, user: user.trim(), password };
  }

  /** A refusal at a field: the field's own sentence, if it has one. */
  function fieldText(field: Field, failure: ApiFailure): string {
    if (failure.code === 'invalid_input') {
      if (field === 'name') return remote.errors.name;
      if (field !== 'path') return texts.errors[field];
    }
    return errorText(failure.code, failure.retryAfterSeconds);
  }

  function showFailure(failure: ApiFailure): void {
    const field = fieldOf(failure);
    if (field === null) {
      setFormError(errorText(failure.code, failure.retryAfterSeconds));
    } else {
      const text = fieldText(field, failure);
      setReasons({ [field]: text });
      focusFirst({ [field]: text });
    }
    // The session has ended: loading it again brings the login page.
    if (failure.code === 'not_logged_in') void refresh();
  }

  /** Spreads a whole address and checks the fields; null (and the reasons shown) when one is not right. */
  function ready(withName: boolean): Typed | null {
    setFormError(null);
    const typed = spread();
    const found = check(withName, typed);
    setReasons(found);
    if (Object.keys(found).length > 0) {
      focusFirst(found);
      return null;
    }
    const folder = typed.path.trim() === '' ? DEFAULT_PATH : typed.path.trim();
    setPath(folder);
    return { ...typed, path: folder };
  }

  /** The choice „Anmeldung": what a result or a reason said of the other way is taken back. */
  function chooseGuest(next: boolean): void {
    if (locked || next === guest) return;
    setGuest(next);
    setTest(null);
    setReasons((before) => ({ ...before, user: undefined, password: undefined }));
  }

  async function onTest(): Promise<void> {
    if (locked) return;
    setTest(null);
    const typed = ready(false);
    if (typed === null) return;
    const request = input(typed);
    setTesting(true);
    try {
      const result = await testKindTarget(request);
      if (!mounted.current) return;
      setTest(
        result.totalBytes !== null && result.freeBytes !== null
          ? remote.connected(formatBytes(result.totalBytes), formatBytes(result.freeBytes))
          : texts.connectedNoSpace,
      );
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // A refusal at a field: under the field, as at „Ziel anlegen"; the line under the button stays empty.
      if (mounted.current) {
        if (fieldOf(failure) !== null) showFailure(failure);
        else setTest(errorText(failure.code, failure.retryAfterSeconds));
      }
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      if (mounted.current) setTesting(false);
    }
  }

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (locked) return;
    const typed = ready(true);
    if (typed === null) return;
    const request = { ...input(typed), name: name.trim() };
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
    let target: TargetView;
    try {
      target = await addKindTarget(request);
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
    setCreated(true);
    props.onAdded(target);
    props.onDone();
  }

  const describedBy = (field: Field, hint: boolean) =>
    [reasons[field] !== undefined && `${ids(field)}-error`, hint && `${ids(field)}-hint`].filter((item) => item !== false).join(' ') ||
    undefined;
  const reason = (field: Field) =>
    reasons[field] === undefined ? null : (
      <p className="auth-error sb-field-error" id={`${ids(field)}-error`} role="alert">
        {reasons[field]}
      </p>
    );

  /** A text field with its label, its hint below it if it has one, and its reason. */
  function textField(
    field: Field, label: string, value: string, set: (value: string) => void,
    options: { hint?: string; secret?: boolean; onLeave?: () => void; /** Half the width of the form's grid, beside its partner (wide only). */ half?: boolean } = {},
  ): React.JSX.Element {
    const hint = options.hint;
    return (
      <div className={options.half === true ? 'auth-field tf-span-2' : 'auth-field'}>
        <label className="auth-label" htmlFor={ids(field)}>
          {label}
        </label>
        <input
          className="auth-input"
          id={ids(field)}
          type={options.secret === true ? 'password' : 'text'}
          autoComplete={options.secret === true ? 'new-password' : 'off'}
          autoCapitalize={options.secret === true ? undefined : 'none'}
          spellCheck={options.secret === true ? undefined : false}
          value={value}
          readOnly={locked}
          aria-invalid={reasons[field] === undefined ? undefined : true}
          aria-describedby={describedBy(field, hint !== undefined)}
          onChange={(event) => set(event.target.value)}
          onBlur={options.onLeave}
        />
        {reason(field)}
        {hint !== undefined && (
          <p className="auth-hint" id={`${ids(field)}-hint`}>
            {hint}
          </p>
        )}
      </div>
    );
  }

  return (
    // The grid of the target forms (settings.css): user and password side by side, as in the Storage Box form.
    <form className={locked ? 'tf tf-grid tf-busy' : 'tf tf-grid'} noValidate onSubmit={(event) => void onSubmit(event)}>
      <p className="auth-hint rf-help">{texts.intro}</p>
      {textField('name', t.targetForm.name, name, setName)}
      {textField('host', texts.host, host, setHost, { hint: texts.hostHint, onLeave: () => void spread() })}
      {textField('share', texts.share, share, setShare, { hint: texts.shareHint })}
      <div className="auth-field">
        <span className="auth-label" id={`${id}-login`}>
          {texts.login}
        </span>
        <div role="radiogroup" aria-labelledby={`${id}-login`} aria-describedby={guest ? `${id}-guest-hint` : undefined} className="ov-choices">
          {([false, true] as const).map((choice) => (
            <label key={String(choice)} className="ov-choice">
              <input
                type="radio"
                className="ov-radio"
                name={`${id}-login`}
                checked={guest === choice}
                disabled={locked}
                onChange={() => chooseGuest(choice)}
              />
              <span className="ov-choice-text">
                <span className="ov-choice-name">{choice ? texts.loginGuest : texts.loginUser}</span>
              </span>
            </label>
          ))}
        </div>
        {guest && (
          <p className="auth-hint" id={`${id}-guest-hint`}>
            {texts.guestHint}
          </p>
        )}
      </div>
      {!guest && (
        <>
          {textField('user', texts.user, user, setUser, { half: true })}
          {textField('password', texts.password, password, setPassword, { hint: texts.passwordHint, secret: true, half: true })}
        </>
      )}
      {textField('path', texts.path, path, setPath)}

      {props.connect !== undefined && <ConnectSecretField connect={props.connect} locked={locked} />}
      {!created && props.connect === undefined && props.note !== undefined && <p className="auth-hint rf-note">{props.note}</p>}

      {props.connect === undefined && (
        <div className="rf-test">
          <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={locked ? true : undefined} onClick={() => void onTest()}>
            {remote.test}
          </button>
          {/* Always there, so a screen reader announces the result when it appears. */}
          <p className="rf-test-result" role="status">
            {testing ? remote.testing : test}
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
