import type { VmWholeCheck, VmWholeFile, VmWholeRefusal, VmWholeRequest } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure } from '../api.ts';
import { formatBytes, formatList, formatStateTime } from '../format.ts';
import { getVmWholeCheck, startVmWhole } from '../restore/api.ts';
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
  | { state: 'ready'; check: VmWholeCheck }
  | { state: 'failed'; text: string };

/** The name of a file: the last part of its path. */
function fileName(path: string): string {
  const parts = path.split('/').filter((part) => part !== '');
  return parts.at(-1) ?? path;
}

/** The sentence of a refusal (of the check, or of the start); no way on from there. */
export function vmRefusalText(refusal: VmWholeRefusal, name: string): string {
  const texts = t.restore.vmWhole.refused;
  switch (refusal.reason) {
    case 'no_manifest': return texts.no_manifest;
    case 'libvirt': return texts.libvirt;
    case 'name_taken': return texts.name_taken(refusal.otherName);
    case 'has_snapshots': return texts.has_snapshots(name);
    case 'used_by_other': return texts.used_by_other(refusal.path, refusal.otherName);
    case 'place_ambiguous': return texts.place_ambiguous(refusal.path);
    case 'place': return texts.place(refusal.path);
    case 'no_space':
      return texts.no_space(formatBytes(refusal.neededBytes), refusal.freeBytes === null ? t.overview.unknownSize : formatBytes(refusal.freeBytes));
    case 'paused': return texts.paused(name);
    case 'busy': return texts.busy;
    case 'crashed': return texts.crashed(name);
  }
}

/** One disk file of the state in the lead: its name with its sizes („vdisk1.img (100 GB, davon 42 GB belegt)"). */
function diskText(file: VmWholeFile): string {
  const texts = t.restore.vmWhole;
  return file.allocatedBytes === null
    ? texts.fileNoAllocation(fileName(file.path), formatBytes(file.sizeBytes))
    : texts.file(fileName(file.path), formatBytes(file.sizeBytes), formatBytes(file.allocatedBytes));
}

/** The lead of the check: what the app does with the VM, by whether it runs, is off or is gone from Unraid. */
function leadText(check: VmWholeCheck, name: string): string {
  const texts = t.restore.vmWhole;
  const when = formatStateTime(check.stateTime, new Date(), 'full');
  const files = formatList([
    ...check.files.map(diskText),
    ...(check.nvram ? [texts.smallFiles.nvram] : []),
    ...(check.tpm ? [texts.smallFiles.tpm] : []),
  ]);
  if (check.vm === 'running') {
    // The waiting time in whole minutes, never shorter than it is („höchstens").
    const minutes = Math.max(1, Math.ceil(check.shutdownWaitSeconds / 60));
    return texts.lead(name, minutes, when, files);
  }
  return check.vm === 'off' ? texts.leadOff(name, when, files) : texts.leadGone(name, when, files);
}

/**
 * „Ganze VM zurückspielen …" (Etappe 5, Design 9): the server checks first, writing nothing; the dialog says what the
 * app will do (shut the VM down, at most its waiting time, then hard off; write the disks beside the old ones, or delete
 * them first), and asks for the VM's name and the tick „Ich weiß, … ersetzt werden.“ (when a disk lies there today). The
 * way „erst löschen“ needs a second tick and sends `deleteFirst: { confirmedLoss: true }`. A refusal of the check, or of
 * the start (`vm_restore_refused`), is a sentence without a button. Each request carries what the check showed
 * (`expect`); when that changed since (whole_restore_changed), the dialog says so and checks again, and the ticks are
 * given anew. „… danach starten“ is ticked when the VM runs today (VP28). Esc, the cross and „Abbrechen" close it at any
 * moment; closing ends the check and an order still out. Mounted only while open. The program never shows it.
 */
export function WholeVmDialog(props: {
  targetId: string;
  /** For the sentences of a target that does not answer. */
  targetName: string;
  itemId: string;
  stateId: string;
  /** The VM's name as the page shows it; the check's name is the one to type. */
  name: string;
  onClose(): void;
  /** The run was started; the dialog then says so and offers only „Schließen“. */
  onStarted(runId: string): void;
}): React.JSX.Element {
  const texts = t.restore.vmWhole;
  const { refresh } = useSession();
  const id = useId();
  const ids = { field: `${id}-field` };
  const [check, setCheck] = useState<Check>({ state: 'checking' });
  const [typed, setTyped] = useState('');
  const [replaceKnown, setReplaceKnown] = useState(false);
  const [deleteKnown, setDeleteKnown] = useState(false);
  const [startAfter, setStartAfter] = useState(false);
  const [busy, setBusy] = useState(false);
  /** whole_restore_changed or another failure of the start, shown until the next request. */
  const [notice, setNotice] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const fieldRef = useRef<HTMLInputElement>(null);
  /** False once the dialog is gone: a late answer then changes nothing. */
  const mounted = useRef(false);
  /** The check whose answer counts; an older one's is dropped. */
  const generation = useRef(0);
  /** Ends the check that runs: on a new check and when the dialog closes. */
  const checkCall = useRef<AbortController | null>(null);
  /** Ends the order that is out when the dialog closes. */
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
    setReplaceKnown(false);
    setDeleteKnown(false);
    checkCall.current?.abort();
    const call = new AbortController();
    checkCall.current = call;
    getVmWholeCheck(props.targetId, props.itemId, props.stateId, call.signal).then(
      (answer) => {
        if (!mounted.current || mine !== generation.current) return;
        setStartAfter(answer.vm === 'running');
        setCheck({ state: 'ready', check: answer });
      },
      (caught: unknown) => {
        if (!mounted.current || mine !== generation.current) return;
        setCheck({ state: 'failed', text: targetFailureText(failureOf(caught), props.targetName, 'dialog') });
      },
    );
  }

  // Once, when it opens; closing ends the check at the server too. A second effect of StrictMode ends the first check
  // and asks anew; the first one's answer is dropped (generation).
  useEffect(() => {
    ask();
    return () => checkCall.current?.abort();
  }, []);

  const shown = check.state === 'ready' ? check.check : null;
  const refusal = shown?.refusal ?? null;
  /** A check without a refusal: the name field, the ticks and the button are there. */
  const usable = shown !== null && refusal === null && !started;
  const name = shown?.name ?? props.name;
  // Typed exactly as the VM is named, case and white space included; both in NFC. An empty name never fits.
  const nameFits = name !== '' && typed.normalize('NFC') === name.normalize('NFC');
  const way = shown?.way ?? null;
  /** A disk lies there today: it is replaced, and the owner ticks that he knows. */
  const replacing = shown?.files.some((file) => file.existsNow) ?? false;
  const submitLocked = !usable || busy || way === null || !nameFits || (replacing && !replaceKnown)
    || (way === 'delete_first' && !deleteKnown);

  // The name field takes the focus once there is something to confirm.
  useEffect(() => {
    if (usable) fieldRef.current?.focus();
  }, [shown]);

  async function send(): Promise<void> {
    if (shown === null || way === null || submitLocked) return;
    const body: VmWholeRequest = {
      confirmName: typed,
      startAfter,
      ...(way === 'delete_first' ? { deleteFirst: { confirmedLoss: true } } : {}),
      expect: {
        vm: shown.vm, way, files: shown.files.map((file) => file.path),
        // B9: which files lie there today (the tick „ersetzt" was asked for them) and whether the description is laid anew.
        present: shown.files.filter((file) => file.existsNow).map((file) => file.path), description: shown.description,
      },
    };
    setBusy(true);
    setNotice(null);
    const call = new AbortController();
    orderCall.current = call;
    let runId: string;
    try {
      ({ runId } = await startVmWhole(props.targetId, props.itemId, props.stateId, body, call.signal));
    } catch (caught) {
      if (!mounted.current) return;
      const known = failureOf(caught);
      setBusy(false);
      if (known.code === 'vm_restore_refused' && known.refusal !== undefined) {
        // The server refuses for a reason the dialog words as the check would: no button from here.
        setCheck({ state: 'ready', check: { ...shown, refusal: known.refusal } });
        return;
      }
      if (known.code === 'whole_restore_changed' || known.code === 'vm_restore_refused' || known.code === 'libvirt_unreachable') {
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
        {vmRefusalText(refusal, name)}
      </p>
    );
  } else if (started) {
    body = null;
  } else if (shown !== null) {
    body = (
      <>
        <p className="ov-dialog-text">{leadText(shown, name)}</p>
        {/* The full path of each disk file, which the lead does not name. */}
        {shown.files.length > 0 && (
          <ul className="rs-dialog-list">
            {shown.files.map((file) => (
              <li key={file.path}>{file.path}</li>
            ))}
          </ul>
        )}
        <div className="rs-dialog-part">
          {replacing && (
            <p className="ov-dialog-text">
              <strong>{texts.replaced(name)}</strong>
            </p>
          )}
          {way === 'beside' && replacing && <p className="ov-dialog-text">{texts.beside(name)}</p>}
          {way === 'delete_first' && <p className="ov-dialog-text">{texts.deleteFirst(name)}</p>}
          {shown.managedSave && <p className="ov-dialog-text">{texts.managedSave(name)}</p>}
          {shown.description === 'restored' && <p className="ov-dialog-text">{texts.descriptionRestored}</p>}
          {shown.missingIsos.map((file) => (
            <p key={file} className="ov-dialog-text">
              {texts.missingIso(file)}
            </p>
          ))}
          {shown.freeBytes === null && <p className="ov-dialog-text">{texts.spaceUnknown}</p>}
          <p className="ov-dialog-text">{texts.notPromised}</p>
        </div>
        <form
          className="ov-remove-form"
          noValidate
          onSubmit={(event) => {
            // Enter in the field: only when everything is given.
            event.preventDefault();
            void send();
          }}
        >
          <div className="auth-field">
            <label className="auth-label" htmlFor={ids.field}>
              {texts.confirmName(name)}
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
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
        </form>
        <div className="rs-dialog-part">
          {replacing && (
            <label className="cb">
              <input
                type="checkbox"
                className="cb-input"
                checked={replaceKnown}
                disabled={busy}
                onChange={() => setReplaceKnown(!replaceKnown)}
              />
              <span className="cb-text">
                <span className="cb-label">{texts.tick(name)}</span>
              </span>
            </label>
          )}
          {way === 'delete_first' && (
            <label className="cb">
              <input
                type="checkbox"
                className="cb-input"
                checked={deleteKnown}
                disabled={busy}
                onChange={() => setDeleteKnown(!deleteKnown)}
              />
              <span className="cb-text">
                <span className="cb-label">{texts.deleteFirstTick(name)}</span>
              </span>
            </label>
          )}
          <label className="cb">
            <input
              type="checkbox"
              className="cb-input"
              checked={startAfter}
              disabled={busy}
              onChange={() => setStartAfter(!startAfter)}
            />
            <span className="cb-text">
              <span className="cb-label">{texts.startAfter(name)}</span>
            </span>
          </label>
        </div>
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
                className="sb-btn sb-btn-danger"
                aria-disabled={submitLocked ? true : undefined}
                onClick={() => void send()}
              >
                {texts.button}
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
