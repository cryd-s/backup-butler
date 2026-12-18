import type { GoogleClientView } from '@api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, JSX, ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { ApiFailure, getGoogleClient, removeGoogleClient, saveGoogleClient } from '../api.ts';
import { GOOGLE_FILE_MAX_BYTES, readGoogleClientFile } from '../lib/google-client-file.ts';
import { useSession } from '../session.tsx';
import { errorText, googleDriveErrorText, googleWay, t } from '../strings.ts';
import { ActionLink } from './ActionLink.tsx';
import { GooglePicture } from './GooglePicture.tsx';
import { Icon } from './Icon.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/settings.css';
import '../styles/google.css';

/** Where the page keeps the client: its id only, the client secret never (the server never answers it). */
export const GOOGLE_CLIENT_KEY = ['google-client'] as const;

/** The query of the stored client, shared by the way to the access and the form of Google Drive. */
export function useGoogleClient() {
  return useQuery({ queryKey: GOOGLE_CLIENT_KEY, queryFn: getGoogleClient });
}

/** What the browser keeps of the steps: the numbers of the steps left with „Weiter", never a value (E9-26, T6.2). */
export const GOOGLE_STEPS_KEY = 'ub-google-steps';
/** The number of the step shown, 1 to the number of steps (T6.2); a number only. */
export const GOOGLE_STEP_KEY = 'ub-google-step';

const STEPS = googleWay.length;

const isStep = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= STEPS;

function readDone(): number[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(GOOGLE_STEPS_KEY) ?? '[]');
    return Array.isArray(parsed) ? [...new Set(parsed.filter(isStep))].sort((a, b) => a - b) : [];
  } catch {
    return [];
  }
}

function readShown(): number {
  try {
    const shown = Number(localStorage.getItem(GOOGLE_STEP_KEY));
    return isStep(shown) ? shown : 1;
  } catch {
    return 1;
  }
}

/** Keeps the done steps and the shown one; both null: the access is saved, nothing is kept. */
function keep(done: number[] | null, shown: number | null): void {
  try {
    if (done === null || done.length === 0) localStorage.removeItem(GOOGLE_STEPS_KEY);
    else localStorage.setItem(GOOGLE_STEPS_KEY, JSON.stringify(done));
    if (shown === null) localStorage.removeItem(GOOGLE_STEP_KEY);
    else localStorage.setItem(GOOGLE_STEP_KEY, String(shown));
  } catch {
    // A browser that keeps nothing: the steps last as long as the page.
  }
}

type Field = 'clientId' | 'clientSecret';

/** How long „Kopiert" stands on the button. */
const COPIED_MS = 2500;

const failureOf = (caught: unknown) => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/** „Google Drive als Ziel anlegen" after saving (T6.5 point 9): to the dialog „Ziel hinzufügen" with Google Drive chosen. */
function SavedGo(): JSX.Element {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      className="sb-btn sb-btn-main gw-go"
      onClick={() => void navigate('/einstellungen#ziele', { state: { addTarget: 'gdrive' } })}
    >
      {t.googleWay.savedGo}
    </button>
  );
}

/**
 * The way to the Google access (T6): a track of four stations, one step at a time, and in the last step the file of Google
 * (or the two values by hand) and „Speichern". The station shown and the ones left with „Weiter" are kept in the browser
 * as numbers; both go once the access is saved.
 *
 * `page` (the page /einstellungen/google, inside the region „Google-Zugang", P9): the names under the stations, the sketch of
 * Google's page beside each step, the box „Eingetragen: …" with „Ersetzen" and „Entfernen" while an access is stored
 * (then the steps fold away under `stepsAgain`), and after saving `savedNext` with „Google Drive als Ziel anlegen".
 * `compact` (the dialog „Ziel hinzufügen" and „Verbinden"): the same track with numbers only, no sketch, no box.
 *
 * The form behaves as the part „Google-Zugang" did: while Google is asked (`saving`) the fields and the button are
 * locked; a wrong form stands at its field until a key in that field, any other refusal above the button, and what he
 * typed stays. The client secret lives only in its field's state (type password): never on the page as text, never in
 * the query cache (no mutation either: it would keep its variables), never stored, emptied once saved or when the
 * fields close. An answer after the component went away changes nothing on screen; a saved client still reaches the
 * shared query, and `onSaved` still runs (the page asks the targets and the overview again with it).
 */
export function GoogleWay(props: { layout: 'page' | 'compact'; onSaved?(clientId: string): void }): JSX.Element {
  const texts = t.googleAccess;
  const way = t.googleWay;
  const page = props.layout === 'page';
  const client = useQueryClient();
  const { refresh } = useSession();
  const query = useGoogleClient();
  const id = useId();
  const ids = (field: Field) => `${id}-${field}`;
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  /** The fields are open while a client is stored („Ersetzen"). */
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState<'saving' | 'removing' | null>(null);
  const [fieldError, setFieldError] = useState<{ field: Field; text: string } | null>(null);
  /** A refusal: of „Speichern" above its button, of „Entfernen" in the box. */
  const [error, setError] = useState<{ text: string; at: 'form' | 'box' } | null>(null);
  const [done, setDone] = useState<'saved' | 'removed' | null>(null);
  /** A field to focus after the next render: one that was refused. */
  const [focusTo, setFocusTo] = useState<{ field: Field } | null>(null);
  const lineRef = useRef<HTMLParagraphElement>(null);
  /** After saving or removing, the buttons pressed may be gone: the focus goes to the line that names the client. */
  const [focusLine, setFocusLine] = useState(0);
  /** The two fields are open by hand („Stattdessen die zwei Werte von Hand eintragen"). */
  const [byHand, setByHand] = useState(false);
  /** The client id of the file read (shown); the values themselves live in `clientId` and `secret`, as typed ones. */
  const [fileRead, setFileRead] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [doneSteps, setDoneSteps] = useState<number[]>(readDone);
  const [shown, setShown] = useState<number>(readShown);
  /** A change of the step puts the focus on its heading (T6.6). */
  const [focusStep, setFocusStep] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** The steps under „Die Schritte bei Google noch einmal zeigen" (an access is stored) are open. */
  const [againOpen, setAgainOpen] = useState(false);
  /** The value copied last (its key) and whether the clipboard refused. */
  const [copied, setCopied] = useState<{ key: string; refused: boolean } | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const onSaved = useRef(props.onSaved);
  onSaved.current = props.onSaved;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
    };
  }, []);

  useEffect(() => {
    if (focusTo !== null) document.getElementById(ids(focusTo.field))?.focus();
  }, [focusTo]);

  useEffect(() => {
    if (focusLine > 0) lineRef.current?.focus();
  }, [focusLine]);

  useEffect(() => {
    if (focusStep > 0) headingRef.current?.focus();
  }, [focusStep]);

  function failed(failure: ApiFailure): void {
    // The session has ended: loading it again brings the login page.
    if (failure.code === 'not_logged_in') void refresh();
  }

  function forgetTyped(): void {
    setClientId('');
    setSecret('');
    setFieldError(null);
    setFileRead(null);
    setFileError(null);
  }

  /** Shows step `n`; `leaving` is the step left with „Weiter", which counts as done from now on. */
  function show(n: number, leaving: number | null): void {
    const next = leaving === null || doneSteps.includes(leaving) ? doneSteps : [...doneSteps, leaving].sort((a, b) => a - b);
    setDoneSteps(next);
    setShown(n);
    keep(next, n);
    setFocusStep((k) => k + 1);
  }

  async function copy(key: string, value: string, valueId: string): Promise<void> {
    let refused = false;
    try {
      // Without HTTPS the browser has no clipboard at all.
      if (navigator.clipboard === undefined) refused = true;
      else await navigator.clipboard.writeText(value);
    } catch {
      refused = true;
    }
    if (!alive.current) return;
    // Refused: the value is marked, so that Strg+C is all that is left to do.
    if (refused) {
      const node = document.getElementById(valueId);
      const selection = window.getSelection();
      if (node !== null && selection !== null) {
        const range = document.createRange();
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    setCopied({ key, refused });
    if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(null), COPIED_MS);
  }

  /** The file of Google is read here in the browser; only the two values go on, and only with „Speichern". */
  async function chooseFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.target;
    const file = input.files?.[0];
    if (file === undefined) return;
    setError(null);
    setFieldError(null);
    setFileRead(null);
    setFileError(null);
    setDone(null);
    let answer: ReturnType<typeof readGoogleClientFile>;
    try {
      answer = file.size > GOOGLE_FILE_MAX_BYTES ? { error: 'not_google' } : readGoogleClientFile(await file.text());
    } catch {
      answer = { error: 'not_google' };
    }
    // The input keeps no trace of the file, and the same file may be chosen again.
    input.value = '';
    if (!alive.current) return;
    if ('error' in answer) {
      setClientId('');
      setSecret('');
      setFileError(answer.error === 'no_secret' ? texts.fileNoSecret : texts.fileNotGoogle);
      return;
    }
    setClientId(answer.clientId);
    setSecret(answer.clientSecret);
    setFileRead(answer.clientId);
  }

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy !== null) return;
    setError(null);
    setFieldError(null);
    setDone(null);
    setBusy('saving');
    let answer: GoogleClientView;
    try {
      answer = await saveGoogleClient(clientId, secret);
    } catch (caught) {
      const failure = failureOf(caught);
      failed(failure);
      if (!alive.current) return;
      setBusy(null);
      if (failure.code === 'invalid_input' && (failure.field === 'clientId' || failure.field === 'clientSecret')) {
        const field: Field = failure.field;
        const text = field === 'clientId' ? texts.clientIdError : texts.clientSecretError;
        // The values of a file have no field on screen: the sentence stands above the button then.
        if (fieldsOpen) {
          setFieldError({ field, text });
          setFocusTo({ field });
        } else {
          setError({ text, at: 'form' });
        }
        return;
      }
      setError({ text: googleDriveErrorText(failure), at: 'form' });
      return;
    }
    const saved = answer.clientId ?? clientId.trim();
    client.setQueryData<GoogleClientView>(GOOGLE_CLIENT_KEY, { clientId: saved });
    // Saved also when he has left meanwhile: the caller asks its queries again (the page: the targets and the overview,
    // M3), which changes no screen of this component.
    onSaved.current?.(saved);
    if (!alive.current) return;
    setBusy(null);
    forgetTyped();
    setReplacing(false);
    setByHand(false);
    // The steps are done: nothing is kept of them, and they start at the first again, folded away.
    setDoneSteps([]);
    setShown(1);
    keep(null, null);
    setAgainOpen(false);
    setDone('saved');
    if (page) setFocusLine((n) => n + 1);
  }

  async function remove(): Promise<void> {
    if (busy !== null) return;
    setError(null);
    setFieldError(null);
    setDone(null);
    setBusy('removing');
    try {
      await removeGoogleClient();
    } catch (caught) {
      const failure = failureOf(caught);
      failed(failure);
      if (!alive.current) return;
      setBusy(null);
      setError({ text: googleDriveErrorText(failure), at: 'box' });
      return;
    }
    client.setQueryData<GoogleClientView>(GOOGLE_CLIENT_KEY, { clientId: null });
    if (!alive.current) return;
    setBusy(null);
    forgetTyped();
    setReplacing(false);
    setAgainOpen(false);
    setDone('removed');
    setFocusLine((n) => n + 1);
  }

  function closeFields(): void {
    if (busy !== null) return;
    forgetTyped();
    setError(null);
    setReplacing(false);
    setByHand(false);
  }

  /** A key in a field: its own refusal goes, and a refusal above the button (it may be about what he changes now). */
  function typed(field: Field, value: string): void {
    if (field === 'clientId') setClientId(value);
    else setSecret(value);
    setError(null);
    setFileRead(null);
    setFileError(null);
    setFieldError((current) => (current?.field === field ? null : current));
  }

  /** The page holds everything in the region „Google-Zugang" (P9); the compact form is a plain block. */
  const part = (children: ReactNode) =>
    page ? (
      <section className="gw" aria-label={texts.heading}>
        {children}
      </section>
    ) : (
      <div className="gw gw-compact">{children}</div>
    );

  if (query.data === undefined) {
    // While it loads the page says so in its region (M5); the dialog names its own heading and waits with it.
    if (!query.isError) return part(page ? <p className="gw-note">{t.common.loading}</p> : null);
    const failure = failureOf(query.error);
    return part(
      <div className="st-failure" role="alert">
        <p>{errorText(failure.code, failure.retryAfterSeconds)}</p>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
          {t.common.retry}
        </button>
      </div>,
    );
  }

  const current = query.data.clientId;
  /** The two fields: by hand, or at „Ersetzen". */
  const fieldsOpen = byHand || replacing;
  const locked = busy !== null;
  let status: string | null = null;
  if (busy === 'saving') status = texts.saving;
  else if (busy === 'removing') status = texts.removing;
  else if (done === 'saved') status = texts.saved;
  else if (done === 'removed') status = texts.removed;

  const errorAt = (at: 'form' | 'box') =>
    error?.at === at ? (
      <p className="auth-error" role="alert">
        {error.text}
      </p>
    ) : null;

  const field = (name: Field, label: string, hint: string) => {
    const refused = fieldError?.field === name ? fieldError.text : null;
    const describedBy = [...(refused === null ? [] : [`${ids(name)}-error`]), `${ids(name)}-hint`].join(' ');
    return (
      <div className="auth-field">
        <label className="auth-label" htmlFor={ids(name)}>
          {label}
        </label>
        <input
          className="auth-input"
          id={ids(name)}
          type={name === 'clientSecret' ? 'password' : 'text'}
          // Not „off" for the secret: browsers ignore it in the shape of a login and offer to save it as a password.
          autoComplete={name === 'clientSecret' ? 'new-password' : 'off'}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={name === 'clientSecret' ? secret : clientId}
          readOnly={locked}
          aria-invalid={refused === null ? undefined : true}
          aria-describedby={describedBy}
          onChange={(event) => typed(name, event.target.value)}
        />
        <p className="auth-hint" id={`${ids(name)}-hint`}>
          {hint}
        </p>
        {refused !== null && (
          <p className="auth-error sb-field-error" id={`${ids(name)}-error`} role="alert">
            {refused}
          </p>
        )}
      </div>
    );
  };

  /** A value of a step with „Kopieren": the text stays selectable, for a browser without a clipboard (no HTTPS). */
  const copyView = (key: string, value: string) => {
    const state = copied?.key === key ? copied : null;
    const valueId = `${id}-value-${key}`;
    return (
      <div className="gw-copy">
        <span className="gw-copy-label">{way.copyLabel}</span>
        <div className="gs-copy">
          <code className="gs-value" id={valueId}>
            {value}
          </code>
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            aria-describedby={valueId}
            onClick={() => {
              void copy(key, value, valueId);
            }}
          >
            <Icon name="copy" />
            {state === null ? texts.copy : state.refused ? texts.copyByHand : texts.copied}
          </button>
        </div>
      </div>
    );
  };

  // The last step: the file of Google, then „Speichern". Without the fields the file is the only way in.
  const form = (
    <form className="tf gw-form" noValidate onSubmit={(event) => void save(event)}>
      <div className="gs-actions gs-choose">
        <label className="sb-btn sb-btn-quiet gs-file">
          <Icon name="file" />
          <span>{texts.chooseFile}</span>
          <input
            className="gs-file-input"
            type="file"
            accept=".json,application/json"
            disabled={locked}
            onChange={(event) => void chooseFile(event)}
          />
        </label>
        {!fieldsOpen && (
          <button
            type="button"
            className="gs-by-hand"
            aria-disabled={locked ? true : undefined}
            onClick={() => {
              if (locked) return;
              setByHand(true);
              setFocusTo({ field: 'clientId' });
            }}
          >
            {texts.byHand}
          </button>
        )}
      </div>
      {fileRead !== null && <p className="gw-read">{texts.fileRead(fileRead)}</p>}
      {fileError !== null && (
        <p className="auth-error" role="alert">
          {fileError}
        </p>
      )}
      {fieldsOpen && field('clientId', texts.clientId, texts.clientIdHint)}
      {fieldsOpen && field('clientSecret', texts.clientSecret, texts.clientSecretHint)}
      {errorAt('form')}
      {(fieldsOpen || fileRead !== null || (page && replacing)) && (
        <div className="gs-actions">
          {(fieldsOpen || fileRead !== null) && (
            <button type="submit" className="sb-btn sb-btn-main" aria-disabled={locked ? true : undefined}>
              {texts.save}
            </button>
          )}
          {page && replacing && (
            <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={locked ? true : undefined} onClick={closeFields}>
              {t.common.cancel}
            </button>
          )}
        </div>
      )}
    </form>
  );

  // The track: four stations in a list; each shows its step. The name of a station is said by its button (T6.2).
  const track = (
    <ol className="gw-track" aria-label={way.track}>
      {way.stations.map((label, index) => {
        const n = index + 1;
        const isDone = doneSteps.includes(n);
        const state = n === shown ? 'current' : isDone ? 'done' : 'todo';
        return (
          <li className="gw-station" key={n} data-state={state}>
            <button
              type="button"
              className="gw-stop"
              aria-current={n === shown ? 'step' : undefined}
              aria-label={way.station(n, label, isDone)}
              onClick={() => show(n, null)}
            >
              {state === 'done' ? <Icon name="check" /> : n}
            </button>
            {page && (
              <span className="gw-name" aria-hidden="true">
                {label}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );

  const step = googleWay[shown - 1]!;
  const Heading = page ? 'h2' : 'h3';
  const stepView = (
    <div className={page ? 'gw-step gw-step-page' : 'gw-step'}>
      {page && (
        <div className="gw-figure">
          <GooglePicture picture={step.picture} />
          {step.picture.address !== null && <p className="gw-changes">{way.changes}</p>}
        </div>
      )}
      <div className="gw-body">
        <div className="gw-title">
          <p className="gw-of">{way.stepOf(shown, STEPS)}</p>
          <Heading ref={headingRef} className="gw-heading" tabIndex={-1}>
            {step.heading}
          </Heading>
        </div>
        <ol className="gw-clicks">
          {step.clicks.map((click, at) => (
            <li key={at}>
              <span className="gw-num" aria-hidden="true">
                {at + 1}
              </span>
              <span>{click}</span>
            </li>
          ))}
        </ol>
        {step.copy !== null && copyView(String(shown), step.copy)}
        {step.hint !== null && <p className="gw-hint">{step.hint}</p>}
        {step.url !== null && (
          <p className="gw-open">
            <ActionLink to={step.url} external>
              {texts.open}
            </ActionLink>
          </p>
        )}
        {shown === STEPS && form}
        <div className="gw-nav">
          {shown > 1 && (
            <button type="button" className="sb-btn sb-btn-quiet" onClick={() => show(shown - 1, null)}>
              <Icon name="back" />
              {way.prev}
            </button>
          )}
          {shown < STEPS && (
            <button type="button" className="sb-btn sb-btn-main gw-next" onClick={() => show(shown + 1, shown)}>
              {way.next}
              <Icon name="next" />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  // Always there, so a screen reader announces the text when it appears.
  const statusLine = (
    <p className="rf-test-result gw-status" role="status">
      {status}
    </p>
  );

  if (!page) {
    // A client stored (just saved here): the form of the target follows; only the status line stays.
    if (current !== null && !replacing) return part(statusLine);
    return part(
      <>
        <p className="auth-hint">{way.account}</p>
        {track}
        {stepView}
        {statusLine}
      </>,
    );
  }

  const stored = current !== null;
  const box = (stored || done === 'removed') && (
    <div className="gw-stored">
      <p ref={lineRef} className="st-google-line gw-line" id={`${id}-line`} tabIndex={-1}>
        {current === null ? texts.none : texts.current(current)}
      </p>
      {stored && <p className="gw-note">{texts.replaceNote}</p>}
      {stored && errorAt('box')}
      {stored && !replacing && (
        <div className="gs-actions">
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            aria-disabled={locked ? true : undefined}
            aria-describedby={`${id}-line`}
            onClick={() => {
              if (locked) return;
              setError(null);
              // Only the same client id is taken while a target needs it: it stands there; he may still change it.
              setClientId(current);
              setReplacing(true);
              setAgainOpen(true);
              setShown(STEPS);
              keep(doneSteps, STEPS);
              setFocusTo({ field: 'clientId' });
            }}
          >
            {texts.replace}
          </button>
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            aria-disabled={locked ? true : undefined}
            aria-describedby={`${id}-line`}
            onClick={() => void remove()}
          >
            {texts.remove}
          </button>
        </div>
      )}
    </div>
  );

  return part(
    <>
      {box}
      {stored ? (
        <details className="gw-again" open={againOpen} onToggle={(event) => setAgainOpen(event.currentTarget.open)}>
          <summary>
            <Icon name="chevron" size="s" />
            {texts.stepsAgain}
          </summary>
          {track}
          {stepView}
        </details>
      ) : (
        <>
          {track}
          {stepView}
        </>
      )}
      {statusLine}
      {done === 'saved' && (
        <div className="gw-saved">
          <p>{texts.savedNext}</p>
          <SavedGo />
        </div>
      )}
    </>,
  );
}
