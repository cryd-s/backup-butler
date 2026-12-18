import type { S3TargetInput, TargetView } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, addKindTarget, testKindTarget } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Icon } from './Icon.tsx';
import { suggestedLimit } from './RemoteTargetForm.tsx';
import { ConnectSecretField, type KindFormProps } from './TargetForm.tsx';
import { parseLimit } from './UploadLimitDialog.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
// The choices of a form (overview.css).
import '../styles/overview.css';
import '../styles/settings.css';

// S3-Speicher (design of 4.12.2026, „Für dich"; old design „Für dich" › S3-Speicher and section 5): a store at Hetzner,
// Backblaze B2, Wasabi or another provider that speaks S3. Hetzner by its location, the others by the address of the
// store; „Anderer Anbieter" also its region under „Erweitert". The form checks none of the fields itself (server/src/
// targets/s3-input.ts does): it shows the sentence of the field the server refuses, only the upload limit is read here
// as the remote form reads it. „Verbindung testen" and „Ziel anlegen" as the remote form's (t.remoteForm); the answer
// of the test always connectedNoSpace (an S3 store tells no space).
//
// How a form is wired (TargetForm.tsx, kindForms; Settings.tsx, „Ziel hinzufügen"):
// - this file exports `offered` (true: „Ziel hinzufügen" lists „S3-Speicher", last) and `S3TargetForm`;
// - the form gets KindFormProps: the targets there are (the upload limit of the last one over the internet is offered,
//   as RemoteTargetForm's suggestedLimit does), the note above its button (the defaults of a new target),
//   `onAdded(target)` with the new target as soon as it exists, also when the form is gone by then, `onDone()` to close
//   the dialog, and `onBusy(busy)` while the target is being made (the kind cannot be switched meanwhile; false again
//   when the form goes);
// - „Verbindung testen" sends `testKindTarget({ kind: 's3', provider, location | endpoint, region?, bucket,
//   accessKeyId, secretAccessKey, path, uploadLimitMbit })` and „Ziel anlegen" `addKindTarget` with the name as well
//   (api.ts; S3TargetInput in api-types.ts); a refusal is an ApiFailure whose code has its sentence in errorText
//   (strings.ts) and whose field, if any, is the input's name of it;
// - its words are t.s3Form (a field's own sentence in t.s3Form.errors), with t.remoteForm for „Verbindung testen", its
//   answers, „Hochladen höchstens" and „Ziel anlegen". The key never leaves the form's state but in these two requests,
//   is sent exactly as typed (the server refuses a space in it), and is emptied once the target is made.

/** „Ziel hinzufügen" lists „S3-Speicher". */
export const offered: boolean = true;

type Provider = S3TargetInput['provider'];
type Location = 'fsn1' | 'nbg1' | 'hel1';
const PROVIDERS: readonly Provider[] = ['hetzner', 'b2', 'wasabi', 'other'];
const LOCATIONS: readonly Location[] = ['fsn1', 'nbg1', 'hel1'];

type Field = 'name' | 'provider' | 'location' | 'endpoint' | 'bucket' | 'accessKeyId' | 'secretAccessKey' | 'path' | 'limit' | 'region';
type Reasons = Partial<Record<Field, string>>;
/** The order of the fields on screen, for the focus. */
const FIELD_ORDER: readonly Field[] = ['name', 'provider', 'location', 'endpoint', 'bucket', 'accessKeyId', 'secretAccessKey', 'path', 'limit', 'region'];

const DEFAULT_PATH = 'unraid-backup';

/** The field of the form a refusal of the server names (the input's names; uploadLimitMbit is the limit). */
function fieldOf(failure: ApiFailure): Field | null {
  if (failure.field === 'uploadLimitMbit') return 'limit';
  const field = failure.field;
  return FIELD_ORDER.find((known) => known !== 'limit' && known === field) ?? null;
}

/**
 * A new S3 store. „Verbindung testen" stores nothing and says the result in words. The key (Kennung and geheimer Teil)
 * stays in the form's state while the form is open, so one typing serves the test and the set-up; it is emptied once
 * the target is made, and goes with the form.
 */
export function S3TargetForm(props: KindFormProps): React.JSX.Element {
  const texts = t.s3Form;
  const remote = t.remoteForm;
  const { refresh } = useSession();
  const id = useId();
  const ids = (field: Field) => `${id}-${field}`;
  const [provider, setProvider] = useState<Provider>('hetzner');
  /** What the owner typed as the name; null until he does, so the name follows the provider. */
  const [typedName, setTypedName] = useState<string | null>(null);
  const [location, setLocation] = useState<Location>('fsn1');
  const [endpoint, setEndpoint] = useState('');
  const [region, setRegion] = useState('');
  const [bucket, setBucket] = useState('');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [path, setPath] = useState(DEFAULT_PATH);
  /** What the owner typed in the limit; null until he does, so the field follows the targets. */
  const [typedLimit, setTypedLimit] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [reasons, setReasons] = useState<Reasons>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [test, setTest] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(false);
  /** The field that gets the focus after the next render (one under „Erweitert" is shown first). */
  const [focusTo, setFocusTo] = useState<{ field: Field } | null>(null);

  const name = typedName ?? texts.defaultNames[provider];
  const limit = typedLimit ?? suggestedLimit(props.targets);
  const locked = busy || testing || created;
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
  }, [provider, typedName, location, endpoint, region, bucket, accessKeyId, secretAccessKey, path, typedLimit]);

  useEffect(() => {
    if (focusTo === null) return;
    const element = document.getElementById(ids(focusTo.field));
    element?.focus();
    element?.scrollIntoView?.({ block: 'nearest' });
  }, [focusTo]);

  function focusField(field: Field): void {
    if (field === 'region') setAdvancedOpen(true);
    setFocusTo({ field });
  }

  /** The request as the form holds it: the address, the region and the bucket trimmed, the key as typed. */
  function input(limitValue: number | null): Omit<S3TargetInput, 'name'> {
    const where = provider === 'hetzner' ? { location } : { endpoint: endpoint.trim() };
    const typedRegion = region.trim();
    return {
      kind: 's3',
      provider,
      ...where,
      ...(provider === 'other' && typedRegion !== '' ? { region: typedRegion } : {}),
      bucket: bucket.trim(),
      accessKeyId,
      secretAccessKey,
      path: typedPath,
      uploadLimitMbit: limitValue,
    };
  }

  /** A refusal at a field: the field's own sentence, if it has one. */
  function fieldText(field: Field, failure: ApiFailure): string {
    if (failure.code === 'invalid_input') {
      switch (field) {
        case 'name':
          return remote.errors.name;
        case 'endpoint':
          return provider === 'b2' ? texts.errors.endpointB2 : provider === 'wasabi' ? texts.errors.endpointWasabi : texts.errors.endpoint;
        case 'bucket':
          return texts.errors.bucket;
        case 'accessKeyId':
        case 'secretAccessKey':
          return texts.errors.key;
        case 'region':
          return texts.errors.region;
        case 'path':
          return texts.errors.path;
        default:
          break;
      }
    }
    return errorText(failure.code, failure.retryAfterSeconds);
  }

  function showFailure(failure: ApiFailure): void {
    const field = fieldOf(failure);
    if (field === null) {
      setFormError(errorText(failure.code, failure.retryAfterSeconds));
    } else {
      setReasons({ [field]: fieldText(field, failure) });
      focusField(field);
    }
    // The session has ended: loading it again brings the login page.
    if (failure.code === 'not_logged_in') void refresh();
  }

  /** The limit as a number, or null after its reason is shown (nothing is sent then). */
  function ready(): { limit: number | null } | null {
    setFormError(null);
    const parsed = parseLimit(limit);
    if (!parsed.ok) {
      setReasons({ limit: parsed.error });
      focusField('limit');
      return null;
    }
    setReasons({});
    setPath(typedPath);
    return { limit: parsed.value };
  }

  async function onTest(): Promise<void> {
    if (locked) return;
    setTest(null);
    const checked = ready();
    if (checked === null) return;
    const request = input(checked.limit);
    setTesting(true);
    try {
      await testKindTarget(request);
      if (mounted.current) setTest(texts.connectedNoSpace);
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
    const checked = ready();
    if (checked === null) return;
    const request: S3TargetInput = { ...input(checked.limit), name: name.trim() };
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
    // The app keeps the key now; the form forgets it.
    setAccessKeyId('');
    setSecretAccessKey('');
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
    options: { hint?: string; secret?: boolean } = {},
  ): React.JSX.Element {
    const hint = options.hint;
    return (
      <div className="auth-field">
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

  /** A group of choices (the provider, Hetzner's location). */
  function choices<Value extends string>(
    field: Field, label: string, values: readonly Value[], chosen: Value, words: Readonly<Record<Value, string>>, choose: (value: Value) => void,
  ): React.JSX.Element {
    return (
      <div className="auth-field">
        <span className="auth-label" id={ids(field)}>
          {label}
        </span>
        <div role="radiogroup" aria-labelledby={ids(field)} aria-describedby={describedBy(field, false)} className="ov-choices">
          {values.map((value) => (
            <label key={value} className="ov-choice">
              <input
                type="radio"
                className="ov-radio"
                name={ids(field)}
                checked={chosen === value}
                disabled={locked}
                onChange={() => choose(value)}
              />
              <span className="ov-choice-text">
                <span className="ov-choice-name">{words[value]}</span>
              </span>
            </label>
          ))}
        </div>
        {reason(field)}
      </div>
    );
  }

  const keyHelp = provider === 'other' ? undefined : texts.keyHelp[provider];

  return (
    <form className={locked ? 'tf tf-busy' : 'tf'} noValidate onSubmit={(event) => void onSubmit(event)}>
      {textField('name', t.targetForm.name, name, setTypedName)}
      {choices('provider', texts.provider, PROVIDERS, provider, texts.providers, (value) => {
        setProvider(value);
        setReasons({});
      })}
      {provider === 'hetzner'
        ? choices('location', texts.location, LOCATIONS, location, texts.locations, setLocation)
        : textField('endpoint', texts.endpoint, endpoint, setEndpoint)}
      {textField('bucket', texts.bucket, bucket, setBucket, { hint: texts.bucketHint })}
      {textField('accessKeyId', texts.accessKeyId, accessKeyId, setAccessKeyId, { hint: keyHelp })}
      {textField('secretAccessKey', texts.secretAccessKey, secretAccessKey, setSecretAccessKey, { hint: texts.secretAccessKeyHint, secret: true })}
      {textField('path', texts.path, path, setPath)}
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
            aria-describedby={describedBy('limit', true)}
            onChange={(event) => setTypedLimit(event.target.value)}
          />
          <span>{t.settings.limit.unit}</span>
        </div>
        <p className="auth-hint" id={`${ids('limit')}-hint`}>
          {remote.uploadLimitHint}
        </p>
        {reason('limit')}
      </div>
      {provider === 'other' && (
        <details className="rf-advanced more" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
          <summary>
            {texts.advanced}
            <Icon name="chevron" size="s" />
          </summary>
          {textField('region', texts.region, region, setRegion, { hint: texts.regionHint })}
        </details>
      )}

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
