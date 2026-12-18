import type { CheckDeleteResponse, DeleteStatesResponse, StateView } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure } from '../api.ts';
import { formatBytes, formatStateTime } from '../format.ts';
import { checkDelete, deleteStates } from '../restore/api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Checkbox } from './Checkbox.tsx';
import { Dialog } from './Dialog.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/overview.css';

/**
 * Where the dialog stands. `confirm` keeps the ids that were checked and the server's answer: step 2 shows the times the
 * server read and deletes exactly these ids, whatever the list of the page says meanwhile.
 */
type Step =
  | { kind: 'pick' }
  | { kind: 'confirm'; ids: string[]; answer: CheckDeleteResponse }
  | { kind: 'done'; answer: DeleteStatesResponse };

/** The codes after which the page loads the states again and the owner picks anew (F11). */
const RELOAD_CODES = new Set<string>(['states_changed', 'last_state_unconfirmed']);

/** Answers to a deletion after which a part of the states can be gone: the list is loaded again. */
const PARTLY_CODES = new Set<string>(['states_partly_deleted', 'timed_out']);

/**
 * At most this many states in one deletion. Twin of the server's `DELETE_STATES_MAX` (`server/src/restore/caps.ts`),
 * which refuses more with invalid_input.
 */
const DELETE_STATES_MAX = 100;

/** Whether a deletion was sent and no answer tells what became of it: no answer at all, or a code the app does not know. */
function answerLost(failure: ApiFailure): boolean {
  return failure.code === 'network' || failure.code === 'unknown' || failure.code === 'internal_error'
    || !Object.hasOwn(t.errors.codes, failure.code);
}

/**
 * „Stände löschen": the owner ticks states of one folder in one target (step 1); the server checks them at a list read
 * fresh, and step 2 says what goes and what stays; the deletion needs the folder's name and the app's password typed.
 * Esc, the cross and „Abbrechen" close it at any moment, also while a request runs; an answer that comes after the dialog
 * was closed or opened anew changes nothing. While it is open every answer counts: „Zurück" is locked while a deletion
 * runs. The password lives only in this state: it leaves it when sent, with „Zurück" and when the dialog closes.
 */
export function DeleteStatesDialog(props: {
  targetId: string;
  targetName: string;
  itemId: string;
  itemName: string;
  states: StateView[];
  onClose(): void;
  onDeleted(answer: DeleteStatesResponse): void;
  /** F11: after states_changed and last_state_unconfirmed; the page loads the states again and passes them as new `states`. */
  onStatesChanged(): void;
  /** 'docker' for a removed container (P46), 'vms' for a removed VM (Etappe 5): both requests carry it. */
  area?: 'docker' | 'vms';
}): React.JSX.Element {
  const texts = t.deleteStates;
  const { state: session, refresh } = useSession();
  const id = useId();
  const ids = { name: `${id}-name`, password: `${id}-password`, error: `${id}-error` };
  const [now] = useState(() => new Date());
  const [step, setStep] = useState<Step>({ kind: 'pick' });
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<'checking' | 'deleting' | null>(null);
  /** An object, so the same words a second time still move the focus. */
  const [error, setError] = useState<{ text: string } | null>(null);
  /** Counts the requests; an answer whose number is no longer the last one is stale and changes nothing. */
  const requestRef = useRef(0);
  const listRef = useRef<HTMLUListElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const firstStep = useRef(true);

  // A tick on a state the reloaded list no longer has is gone (F11).
  const [listed, setListed] = useState(props.states);
  if (listed !== props.states) {
    setListed(props.states);
    setPicked((before) => new Set(props.states.filter((state) => before.has(state.id)).map((state) => state.id)));
  }
  const ticked = props.states.filter((state) => picked.has(state.id));
  const tooManyPicked = ticked.length > DELETE_STATES_MAX;
  const pickLocked = ticked.length === 0 || tooManyPicked;

  // No answer reaches a dialog that is gone.
  useEffect(
    () => () => {
      requestRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      return;
    }
    if (step.kind === 'confirm') nameRef.current?.focus();
    else if (step.kind === 'done') closeRef.current?.focus();
    else listRef.current?.querySelector('input')?.focus();
  }, [step]);

  // After a refusal the field or button that takes the next try has the focus (locking it while busy took it away). Runs
  // after the effect of the step, so after a reload the focus is on „Weiter".
  const stepKind = step.kind;
  useEffect(() => {
    if (error === null) return;
    if (stepKind === 'confirm') passwordRef.current?.focus();
    else if (stepKind === 'pick') nextRef.current?.focus();
  }, [error, stepKind]);

  /** Only closing (and unmounting) makes the answer of a running request stale. */
  function close(): void {
    requestRef.current += 1;
    setBusy(null);
    setPassword('');
    props.onClose();
  }

  /** Locked while a deletion runs: its answer still belongs on screen. */
  function back(): void {
    if (busy === 'deleting') return;
    setPassword('');
    setError(null);
    setStep({ kind: 'pick' });
  }

  function tick(stateId: string, on: boolean): void {
    setPicked((before) => {
      const next = new Set(before);
      if (on) next.add(stateId);
      else next.delete(stateId);
      return next;
    });
  }

  /** The words of a refusal; the server sends a code, never a sentence, and never the password back. */
  function failureText(failure: ApiFailure): string {
    switch (failure.code) {
      case 'bad_credentials':
        return texts.wrongPassword;
      case 'too_many_attempts':
        return failure.retryAfterSeconds === undefined ? errorText(failure.code) : texts.tooMany(Math.max(1, failure.retryAfterSeconds));
      case 'invalid_input':
        return failure.field === 'name' ? texts.nameChanged : errorText(failure.code);
      case 'target_unreachable':
        return texts.unreachable(props.targetName);
      case 'target_timed_out':
        return texts.timedOut(props.targetName);
      default:
        return errorText(failure.code, failure.retryAfterSeconds);
    }
  }

  /** Back to step 1 with `text`; the page loads the states again (F11). */
  function reload(text: string): void {
    setStep({ kind: 'pick' });
    setError({ text });
    props.onStatesChanged();
  }

  /** `deleting`: the failure answers a deletion that was sent, not the check. */
  function fail(caught: unknown, deleting: boolean): void {
    const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
    setBusy(null);
    // The list was not what the server found: the page reloads it and the owner picks again.
    if (RELOAD_CODES.has(failure.code)) return reload(errorText(failure.code));
    // A state of another server: refused for good, a reload would not change it; told in step 1 (M11).
    if (failure.code === 'states_other_host') {
      setStep({ kind: 'pick' });
      setError({ text: errorText(failure.code) });
      return;
    }
    // A part of the states can be gone, or nobody knows: the set of step 2 may no longer exist.
    if (deleting && PARTLY_CODES.has(failure.code)) return reload(errorText('states_partly_deleted'));
    if (deleting && answerLost(failure)) return reload(texts.answerLost);
    // The session has ended: loading it again brings the login page.
    if (failure.code === 'not_logged_in') void refresh();
    setError({ text: failureText(failure) });
  }

  async function check(): Promise<void> {
    if (busy !== null || step.kind !== 'pick' || pickLocked) return;
    const stateIds = ticked.map((state) => state.id);
    const request = ++requestRef.current;
    setError(null);
    setBusy('checking');
    let answer: CheckDeleteResponse;
    try {
      answer = await (props.area === undefined
        ? checkDelete(props.targetId, props.itemId, stateIds)
        : checkDelete(props.targetId, props.itemId, stateIds, props.area));
    } catch (caught) {
      if (request === requestRef.current) fail(caught, false);
      return;
    }
    if (request !== requestRef.current) return;
    setBusy(null);
    setPassword('');
    setStep({ kind: 'confirm', ids: stateIds, answer });
  }

  // An empty expected name (a removed folder whose name the server could not derive) never fits.
  const nameFits = props.itemName !== '' && name.normalize('NFC') === props.itemName.normalize('NFC');
  const locked = !nameFits || password === '';

  async function remove(): Promise<void> {
    if (busy !== null || step.kind !== 'confirm' || locked) return;
    // The password leaves the state as it is sent, whatever the answer.
    const sent = password;
    setPassword('');
    const request = ++requestRef.current;
    setError(null);
    setBusy('deleting');
    let answer: DeleteStatesResponse;
    try {
      const body = { stateIds: step.ids, name, password: sent, emptyConfirmed: step.answer.emptiesTarget };
      answer = await (props.area === undefined
        ? deleteStates(props.targetId, props.itemId, body)
        : deleteStates(props.targetId, props.itemId, body, props.area));
    } catch (caught) {
      if (request === requestRef.current) fail(caught, true);
      return;
    }
    if (request !== requestRef.current) return;
    setBusy(null);
    setStep({ kind: 'done', answer });
    props.onDeleted(answer);
  }

  const errorLine =
    error === null ? null : (
      <p className="ov-error ov-error-below" id={ids.error} role="alert">
        {error.text}
      </p>
    );

  let body: React.JSX.Element;
  let footer: React.JSX.Element;
  if (step.kind === 'pick') {
    body = (
      <>
        <p className="ov-dialog-text">{texts.pick}</p>
        <ul ref={listRef} className="ov-subfolders">
          {props.states.map((state) => {
            const facts = [
              ...(state.sizeBytes === null ? [] : [formatBytes(state.sizeBytes)]),
              ...(state.addedBytes === null ? [] : [texts.added(formatBytes(state.addedBytes))]),
              ...(state.newest ? [texts.newest] : []),
              ...(state.leavesSoon ? [texts.leavesSoon] : []),
            ];
            return (
              <li key={state.id}>
                <Checkbox
                  checked={picked.has(state.id)}
                  onChange={(on) => tick(state.id, on)}
                  label={formatStateTime(state.time, now, 'full')}
                  hint={facts.length === 0 ? undefined : facts.join(texts.factsSeparator)}
                  disabled={busy !== null}
                />
              </li>
            );
          })}
        </ul>
        <p className="ov-dialog-text ov-hint">
          {texts.count(ticked.length, props.states.length, props.states.length - ticked.length, props.targetName)}
        </p>
        {tooManyPicked && <p className="ov-error ov-error-below">{texts.tooManyPicked(DELETE_STATES_MAX)}</p>}
        {/* Always there, so a screen reader announces the text when it appears. */}
        <p className="ov-dialog-text ov-muted" role="status">
          {busy === 'checking' ? texts.checking : null}
        </p>
        {errorLine}
      </>
    );
    footer = (
      <>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={close}>
          {t.common.cancel}
        </button>
        <button
          ref={nextRef}
          type="button"
          className="sb-btn sb-btn-main"
          disabled={busy !== null}
          aria-disabled={pickLocked ? true : undefined}
          onClick={() => void check()}
        >
          {texts.next}
        </button>
      </>
    );
  } else if (step.kind === 'confirm') {
    const { answer } = step;
    const deleting = busy === 'deleting';
    body = (
      <>
        <p className="ov-dialog-text">
          <strong>{texts.confirmTitle}</strong>
        </p>
        <p className="ov-dialog-text">{texts.gone(step.ids.length, props.itemName, props.targetName)}</p>
        <ul className="ov-subfolders">
          {answer.times.map((time, index) => (
            <li key={step.ids[index] ?? index}>{formatStateTime(time, now, 'full')}</li>
          ))}
        </ul>
        <p className="ov-dialog-text">{texts.untouched(props.targetName, answer.remaining)}</p>
        {answer.emptiesTarget && (
          <>
            <p className="ov-dialog-text">{texts.all(props.itemName, props.targetName)}</p>
            {answer.others.map((other, index) => {
              const line =
                other.states !== null
                  ? other.states > 0
                    ? texts.othersLeft(other.targetName, other.states)
                    : null
                  : other.hasStates
                    ? texts.othersSome(other.targetName)
                    : null;
              return line === null ? null : (
                <p key={index} className="ov-dialog-text">
                  {line}
                </p>
              );
            })}
          </>
        )}
        {answer.noneLeftAnywhere && <p className="ov-dialog-text">{texts.noneLeft(props.itemName)}</p>}
        {answer.uploadWillYield && <p className="ov-dialog-text">{texts.uploadYields}</p>}
        {/*
          Deleting needs the button, on purpose: Enter in a field deletes nothing. Without a submit button the form is
          never sent by Enter; should a browser send it anyway, it stays on the page, so the password never reaches a URL.
        */}
        <form className="ov-remove-form" noValidate onSubmit={(event) => event.preventDefault()}>
          <div className="auth-field">
            <label className="auth-label" htmlFor={ids.name}>
              {texts.typeName}
            </label>
            <input
              ref={nameRef}
              className="auth-input"
              id={ids.name}
              type="text"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              value={name}
              readOnly={deleting}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          {/*
            The user name of the session, unseen and out of reach, right before the password: a password manager takes
            this one as the user name, not the folder's name above.
          */}
          <input
            className="ov-visually-hidden"
            type="text"
            name="username"
            autoComplete="username"
            value={session.username ?? ''}
            readOnly
            tabIndex={-1}
            aria-hidden="true"
          />
          <div className="auth-field">
            <label className="auth-label" htmlFor={ids.password}>
              {texts.password}
            </label>
            <input
              ref={passwordRef}
              className="auth-input"
              id={ids.password}
              type="password"
              autoComplete="current-password"
              value={password}
              readOnly={deleting}
              aria-describedby={error === null ? undefined : ids.error}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
        </form>
        {/* Always there, so a screen reader announces the text when it appears. */}
        <p className="ov-dialog-text ov-muted" role="status">
          {deleting ? texts.busyDeleting : null}
        </p>
        {errorLine}
      </>
    );
    footer = (
      <>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={close}>
          {t.common.cancel}
        </button>
        <button type="button" className="sb-btn sb-btn-quiet" disabled={deleting} onClick={back}>
          {texts.back}
        </button>
        <button
          type="button"
          className="sb-btn sb-btn-danger"
          disabled={deleting}
          aria-disabled={locked ? true : undefined}
          onClick={() => void remove()}
        >
          {texts.submit}
        </button>
      </>
    );
  } else {
    body = (
      <p className="ov-dialog-text" role="status">
        {texts.deleted(step.answer.deleted, props.targetName, step.answer.spaceFreedBy)}
      </p>
    );
    footer = (
      <button ref={closeRef} type="button" className="sb-btn sb-btn-main" onClick={close}>
        {t.common.close}
      </button>
    );
  }

  return (
    <Dialog title={texts.title(props.itemName, props.targetName)} open onClose={close} footer={footer}>
      {body}
    </Dialog>
  );
}
