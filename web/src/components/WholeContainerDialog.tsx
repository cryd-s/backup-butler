import type { WholePathCheck, WholeRefusal, WholeRestoreCheck, WholeRestoreRequest } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure } from '../api.ts';
import { formatBytes, formatStateTime } from '../format.ts';
import { getWholeCheck, startWhole } from '../restore/api.ts';
import { targetFailureText } from '../restore/RestoreView.tsx';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/restore.css';

type Check =
  | { state: 'checking' }
  | { state: 'ready'; check: WholeRestoreCheck }
  | { state: 'failed'; text: string };

/** The sentence of a refusal of the check (P56 and the rules of the place); no way on from there. */
export function refusalText(refusal: WholeRefusal, name: string): string {
  const texts = t.docker.whole.refused;
  if (refusal.reason === 'place') return texts.place(refusal.path);
  if (refusal.reason === 'paused') return texts.paused(name, refusal.by);
  return texts[refusal.reason];
}

/**
 * A refusal of the order that means: the place, the space or Docker changed since the check (I7 of the whole-branch
 * review). The dialog then says so and checks again; the new check shows the right sentence.
 */
export function changedSinceCheck(failure: ApiFailure): boolean {
  return failure.code === 'whole_restore_changed' || failure.code === 'restore_place_not_allowed' || failure.code === 'docker_unreachable'
    || (failure.code === 'invalid_input' && failure.field === 'noCopy');
}

/** One path of the state: renamed aside, or written anew where nothing lies today. */
function pathText(path: WholePathCheck): string {
  const texts = t.docker.whole;
  const size = path.sizeBytes === null ? texts.sizeUnknown : formatBytes(path.sizeBytes);
  return path.now === 'missing' || path.aside === null ? texts.pathLineNew(path.path, size) : texts.pathLine(path.path, size, path.aside);
}

/**
 * „Ganzen Container zurückspielen …" (4d, Design 10): the server checks first, writing nothing; the dialog says what the
 * app will do, path by path, and asks for the container's name. The ordinary way keeps every present folder aside. Only
 * when a folder that exists today has too little space (P52), and no path missing today does, does it offer, below and apart, „Ohne Sicherheitskopie
 * zurückspielen“: that button is never the form's (Enter in the name field sends only the ordinary way, and only when it
 * is free), never the main one, and stays locked until the name fits and the box „Ich weiß, … gelöscht“ is ticked; only
 * it sends `noCopy: { confirmedLoss: true }`. Each request carries what the check showed (`expect`); when the place has
 * changed since (whole_restore_changed, and a refusal of the place, the space or Docker), the dialog says so and checks
 * again, and the box must be ticked anew. Esc, the cross and „Abbrechen“ close it at any moment; closing ends the check
 * and an order still out (the server then queues nothing while it still checks; a run it has queued runs, and the page
 * follows it). An answer after that changes nothing. Mounted only while open.
 */
export function WholeContainerDialog(props: {
  targetId: string;
  /** For the sentences of a target that does not answer. */
  targetName: string;
  itemId: string;
  /** The container's name as the page shows it; the check's name is the one to type. */
  name: string;
  stateId: string;
  stateTime: string;
  onClose(): void;
  /** The run was started; the dialog then says so and offers only „Schließen“. */
  onStarted(runId: string): void;
}): React.JSX.Element {
  const texts = t.docker.whole;
  const { refresh } = useSession();
  const id = useId();
  const ids = { typeName: `${id}-type-name`, field: `${id}-field`, short: `${id}-short`, loss: `${id}-loss` };
  const [check, setCheck] = useState<Check>({ state: 'checking' });
  const [typed, setTyped] = useState('');
  const [lossKnown, setLossKnown] = useState(false);
  const [busy, setBusy] = useState(false);
  /** A refusal of the start (or whole_restore_changed), shown until the next request. */
  const [notice, setNotice] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const fieldRef = useRef<HTMLInputElement>(null);
  /** False once the dialog is gone: a late answer then changes nothing. */
  const mounted = useRef(false);
  /** The check whose answer counts; an older one's is dropped. */
  const generation = useRef(0);
  /** Ends the check that runs (M4): on a new check and when the dialog closes. */
  const checkCall = useRef<AbortController | null>(null);
  /** Ends the order that is out (I2) when the dialog closes. */
  const orderCall = useRef<AbortController | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      orderCall.current?.abort();
    };
  }, []);

  function failureOf(caught: unknown): ApiFailure {
    const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
    if (known.code === 'not_logged_in') void refresh();
    return known;
  }

  /** Asks the server to check (again). What was ticked belongs to the check before and goes. */
  function ask(): void {
    generation.current += 1;
    const mine = generation.current;
    setCheck({ state: 'checking' });
    setLossKnown(false);
    checkCall.current?.abort();
    const call = new AbortController();
    checkCall.current = call;
    getWholeCheck(props.targetId, props.itemId, props.stateId, call.signal).then(
      (answer) => {
        if (mounted.current && mine === generation.current) setCheck({ state: 'ready', check: answer });
      },
      (caught: unknown) => {
        if (!mounted.current || mine !== generation.current) return;
        setCheck({ state: 'failed', text: targetFailureText(failureOf(caught), props.targetName, 'dialog') });
      },
    );
  }

  // Once, when it opens; closing ends the check at the server too (M4). A second effect of StrictMode ends the first
  // check and asks anew; the first one's answer is dropped (generation).
  useEffect(() => {
    ask();
    return () => checkCall.current?.abort();
  }, []);

  const shown = check.state === 'ready' ? check.check : null;
  const refusal = shown?.refusal ?? null;
  /** A check without a refusal: the name field and the buttons are there. */
  const usable = shown !== null && refusal === null && !started;
  const name = shown?.name ?? props.name;
  // Typed exactly as the container is named, case and white space included; both in NFC. An empty name never fits.
  const nameFits = name !== '' && typed.normalize('NFC') === name.normalize('NFC');
  const paths = shown?.paths ?? [];
  /** A path has too little space: the ordinary way would fail halfway (P52). */
  const anyShort = paths.some((path) => path.space === 'short');
  /**
   * Only a folder that exists today and lacks space makes deleting it first worth anything (P52); and never while a
   * path missing today lacks space: no deletion is known to free room for it (M7 of the review of task 15).
   */
  const noCopyOffered = usable && paths.some((path) => path.now !== 'missing' && path.space === 'short')
    && !paths.some((path) => path.now === 'missing' && path.space === 'short');
  const submitLocked = !usable || busy || !nameFits || anyShort;
  const noCopyLocked = !noCopyOffered || busy || !nameFits || !lossKnown;

  // The name field takes the focus once there is something to confirm.
  useEffect(() => {
    if (usable) fieldRef.current?.focus();
  }, [shown]);

  async function send(noCopy: boolean): Promise<void> {
    if (shown === null || (noCopy ? noCopyLocked : submitLocked)) return;
    const body: WholeRestoreRequest = {
      confirmName: typed,
      ...(noCopy ? { noCopy: { confirmedLoss: true } } : {}),
      expect: shown.paths.map((path) => ({ path: path.path, now: path.now })),
    };
    setBusy(true);
    setNotice(null);
    const call = new AbortController();
    orderCall.current = call;
    let runId: string;
    try {
      ({ runId } = await startWhole(props.targetId, props.itemId, props.stateId, body, call.signal));
    } catch (caught) {
      if (!mounted.current) return;
      const known = failureOf(caught);
      setBusy(false);
      if (changedSinceCheck(known)) {
        setNotice(errorText('whole_restore_changed'));
        ask();
        return;
      }
      setNotice(targetFailureText(known, props.targetName, 'dialog'));
      return;
    } finally {
      if (orderCall.current === call) orderCall.current = null;
    }
    if (!mounted.current) return;
    setBusy(false);
    setStarted(true);
    props.onStarted(runId);
  }

  let body: React.JSX.Element | null = null;
  if (check.state === 'failed') {
    body = (
      <>
        <p className="rs-dialog-part ov-dialog-text" role="alert">
          {check.text}
        </p>
        <p className="rs-dialog-part">
          <button type="button" className="sb-btn sb-btn-quiet" onClick={ask}>
            {t.common.retry}
          </button>
        </p>
      </>
    );
  } else if (shown !== null && refusal !== null) {
    body = (
      <p className="ov-dialog-text" role="alert">
        {refusalText(refusal, name)}
      </p>
    );
  } else if (started) {
    body = null;
  } else if (shown !== null) {
    const when = formatStateTime(shown.stateTime, new Date(), 'full');
    // Running: stopped and started again; there but off: stays off; gone from Docker: laid out anew by the owner. Only a
    // path there today is laid aside (M7).
    const aside = shown.paths.some((path) => path.now !== 'missing');
    const intro = shown.container === 'running'
      ? texts.intro(name, when, aside)
      : shown.container === 'stopped' ? texts.introOff(name, when, aside) : texts.introGone(when, aside);
    const after = shown.container === 'running'
      ? texts.startsAgain(name)
      : shown.container === 'stopped' ? texts.staysOff(name) : texts.goneBefore(name);
    body = (
      <>
        <p className="ov-dialog-text">{intro}</p>
        <ul className="rs-dialog-list">
          {shown.paths.map((path) => (
            <li key={path.path}>{pathText(path)}</li>
          ))}
        </ul>
        {shown.paths.some((path) => path.space !== 'enough') && (
          <ul className="rs-dialog-part rs-dialog-list">
            {shown.paths.map((path) =>
              path.space === 'enough' ? null : (
                <li key={path.path}>{path.space === 'short' ? texts.noSpace(path.path) : texts.spaceUnknown(path.path)}</li>
              ))}
          </ul>
        )}
        <div className="rs-dialog-part">
          {/* The ordinary way deletes nothing; with a short path it is locked, and the sentence would speak of the other. */}
          {!anyShort && <p className="ov-dialog-text">{texts.nothingDeleted}</p>}
          <p className="ov-dialog-text">{after}</p>
          {/* The run stops a group only when the container runs (I3): off, it stops nobody. */}
          {shown.container === 'running' && shown.group.length > 0 && (
            <p className="ov-dialog-text">{texts.groupStops(name, shown.group.join(', '))}</p>
          )}
          <p className="ov-dialog-text">{texts.notPromised}</p>
        </div>
        {shown.image !== null && <p className="rs-dialog-part ov-dialog-text">{texts.image(name, shown.image)}</p>}
        {shown.templateMissing && <p className="rs-dialog-part ov-dialog-text">{texts.templateMissing(name)}</p>}
        <form
          className="ov-remove-form"
          noValidate
          onSubmit={(event) => {
            // Enter in the field: only ever the ordinary way, and only when it is free.
            event.preventDefault();
            void send(false);
          }}
        >
          <p className="ov-dialog-text" id={ids.typeName}>
            {texts.typeName(name)}
          </p>
          <div className="auth-field">
            <label className="auth-label" htmlFor={ids.field}>
              {texts.nameLabel}
            </label>
            <input
              ref={fieldRef}
              className="auth-input"
              id={ids.field}
              type="text"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              value={typed}
              readOnly={busy}
              aria-describedby={ids.typeName}
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
        </form>
        {anyShort && (
          <p className="rs-hint" id={ids.short}>
            {texts.shortBlocks}
          </p>
        )}
        {noCopyOffered && (
          <div className="rs-dialog-part rs-nocopy">
            <label className="cb">
              <input
                type="checkbox"
                className="cb-input"
                checked={lossKnown}
                disabled={busy}
                onChange={() => setLossKnown(!lossKnown)}
              />
              <span className="cb-text">
                <span className="cb-label">{texts.noCopyConfirm(name)}</span>
              </span>
            </label>
            <p className="rs-dialog-part">
              <button
                type="button"
                className="sb-btn sb-btn-danger"
                aria-disabled={noCopyLocked ? true : undefined}
                onClick={() => void send(true)}
              >
                {texts.noCopy}
              </button>
            </p>
          </div>
        )}
      </>
    );
  }

  const closeOnly = started || refusal !== null;
  return (
    <Dialog
      title={texts.title(props.name)}
      open
      onClose={props.onClose}
      footer={
        closeOnly ? (
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.common.close}
          </button>
        ) : (
          <>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
              {t.common.cancel}
            </button>
            {usable && (
              <button
                type="button"
                className="sb-btn sb-btn-main"
                aria-disabled={submitLocked ? true : undefined}
                aria-describedby={anyShort ? ids.short : undefined}
                onClick={() => void send(false)}
              >
                {texts.submit}
              </button>
            )}
          </>
        )
      }
    >
      {/* Always there, so a screen reader announces the text when it appears. */}
      <div className="ov-dialog-text" role="status">
        {check.state === 'checking' ? texts.checking : started ? texts.started : busy ? texts.sending : null}
      </div>
      {body}
      {notice !== null && (
        <p className="rs-error" role="alert">
          {notice}
        </p>
      )}
    </Dialog>
  );
}
