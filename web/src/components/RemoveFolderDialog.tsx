import type { OverviewItem } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure, removeItem, removeItemWithBackups } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/overview.css';

type Choice = 'keep' | 'delete';

/**
 * The question before removing a folder: keep its backups (the default) or
 * delete them from every target they lie in, which it names. Deleting needs the
 * folder's name typed exactly; until then its button is locked, yet focusable.
 * Without states or a begun first upload in any target there is nothing to delete. While the request runs both buttons are
 * locked and the dialog does not close; a failure stands in the dialog, which
 * stays open. An entry the server no longer knows counts as removed. Mounted
 * only while open, so each question starts afresh.
 */
export function RemoveFolderDialog(props: {
  item: OverviewItem;
  /** The item is a container: the sentences name a container, not a folder. */
  container?: boolean;
  /** The item is a VM: the sentences name a VM. */
  vm?: boolean;
  onClose(): void;
  onRemoved(): void;
}): React.JSX.Element {
  const own = props.vm === true ? t.overview.removingVm : props.container === true ? t.overview.removingContainer : null;
  const texts = own === null ? t.overview.removing : { ...t.overview.removing, ...own };
  const removeText = own === null ? t.overview.removeText : own.removeText;
  const { refresh } = useSession();
  const id = useId();
  const ids = { group: `${id}-group`, keep: `${id}-keep`, delete: `${id}-delete`, noTarget: `${id}-no-target`, typeName: `${id}-type-name`, field: `${id}-field` };
  const [choice, setChoice] = useState<Choice>('keep');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  /**
   * Every target the server deletes in, as the overview tells them: those the folder ticks that hold a state or a begun
   * first upload (said so, it holds no finished state yet), and those it no longer ticks that hold its states.
   */
  const holding = [
    ...props.item.pairs.flatMap((pair) => {
      if (pair.lastSuccessAt !== null) return [pair.targetName];
      return pair.upload === null ? [] : [texts.uploadOnly(pair.targetName)];
    }),
    ...props.item.formerTargets.map((former) => former.name),
  ];
  const noStates = holding.length === 0;
  const deleting = choice === 'delete';
  /** The name must be typed as the folder is named, case and white space included; both in NFC, as the server compares. */
  const locked = deleting && typed.normalize('NFC') !== props.item.name.normalize('NFC');

  // After a failure the button is usable again; focus goes back to it, as locking it may have taken focus away.
  useEffect(() => {
    if (error !== null) submitRef.current?.focus();
  }, [error]);

  async function submit(): Promise<void> {
    if (busy || locked) return;
    setError(null);
    setBusy(true);
    try {
      if (deleting) await removeItemWithBackups(props.item.id, typed);
      else await removeItem(props.item.id);
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // Gone already (another tab, a second click): what was asked for is done.
      if (failure.code === 'not_found') {
        props.onRemoved();
        return;
      }
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      setError(failureText(failure));
      setBusy(false);
      return;
    }
    props.onRemoved();
  }

  /** The words of a refusal; the one that names targets says which, and that nothing or only a part was deleted. */
  function failureText(failure: ApiFailure): string {
    if (failure.code === 'target_unreachable' && failure.targetName !== undefined) return texts.targetMissing(failure.targetName);
    if (failure.code === 'target_timed_out' && failure.targetName !== undefined) return texts.targetTimedOut(failure.targetName);
    if (failure.code === 'backups_partly_deleted' && failure.deletedIn !== undefined && failure.notDeletedIn !== undefined) {
      return texts.partlyDeleted(failure.deletedIn.join(', '), failure.notDeletedIn.join(', '));
    }
    const ofOwn = own?.failures[failure.code];
    return ofOwn ?? errorText(failure.code, failure.retryAfterSeconds);
  }

  function choose(next: Choice): void {
    setChoice(next);
    setError(null);
  }

  return (
    <Dialog
      title={t.overview.removeTitle(props.item.name)}
      open
      // The answer is awaited: the folder may be gone by then, or still there.
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={props.onClose}>
            {t.common.cancel}
          </button>
          <button
            ref={submitRef}
            type="button"
            // Red while it deletes the backups for good (A6.5), the main colour while they stay.
            className={deleting ? 'sb-btn sb-btn-danger' : 'sb-btn sb-btn-main'}
            disabled={busy}
            aria-disabled={locked ? true : undefined}
            onClick={() => void submit()}
          >
            {deleting ? texts.submitDelete : t.overview.remove}
          </button>
        </>
      }
    >
      <p className="ov-dialog-text">{removeText}</p>
      <div role="radiogroup" aria-label={t.overview.removeTitle(props.item.name)} className="ov-choices ov-remove-choices">
        <label className="ov-choice">
          <input
            type="radio"
            className="ov-radio"
            name={ids.group}
            checked={choice === 'keep'}
            disabled={busy}
            aria-labelledby={ids.keep}
            onChange={() => choose('keep')}
          />
          <span className="ov-choice-text">
            <span id={ids.keep} className="ov-choice-name">
              {texts.keep}
            </span>
          </span>
        </label>
        <label className={noStates ? 'ov-choice ov-choice-off' : 'ov-choice'}>
          <input
            type="radio"
            className="ov-radio"
            name={ids.group}
            checked={choice === 'delete'}
            disabled={busy || noStates}
            aria-labelledby={ids.delete}
            aria-describedby={noStates ? ids.noTarget : undefined}
            onChange={() => choose('delete')}
          />
          <span className="ov-choice-text">
            <span id={ids.delete} className="ov-choice-name">
              {texts.delete}
            </span>
            {noStates && (
              <span id={ids.noTarget} className="ov-choice-path">
                {texts.noTarget}
              </span>
            )}
          </span>
        </label>
      </div>
      {deleting && !noStates ? (
        <>
          <p className="ov-dialog-text ov-remove-warning">{texts.deleteTextTargets(holding.join(', '))}</p>
          <form
            className="ov-remove-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <p className="ov-dialog-text" id={ids.typeName}>
              {texts.typeName(props.item.name)}
            </p>
            <div className="auth-field">
              <label className="auth-label" htmlFor={ids.field}>
                {texts.nameLabel}
              </label>
              <input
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
        </>
      ) : (
        <p className="ov-dialog-text ov-remove-explain">{texts.keepText}</p>
      )}
      {/* Always there, so a screen reader announces the text when it appears. */}
      <p className="ov-dialog-text ov-muted ov-remove-busy" role="status">
        {busy && deleting ? texts.busy : null}
      </p>
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
