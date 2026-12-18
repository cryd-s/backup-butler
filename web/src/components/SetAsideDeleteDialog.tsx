import type { SetAsideView } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure, deleteSetAside } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/overview.css';

/**
 * Deletes a folder the app set aside while restoring a whole container. The name must be typed exactly; until then the
 * button stays locked (yet focusable) and Enter does nothing. The field has the first focus, never the deleting button.
 * The server deletes in the background: when it has taken the order, the dialog is done and the line says it is running.
 * Mounted only while open.
 */
export function SetAsideDeleteDialog(props: {
  view: SetAsideView;
  /** The name that must be typed: the container's, or for a removed one the last part of the original path. */
  confirmName: string;
  /** The sentence that asks for it (`deleteAsideConfirm` or `deleteOrphanConfirm`). */
  prompt: string;
  onClose(): void;
  onDone(): void;
}): React.JSX.Element {
  const texts = t.docker.whole;
  const { refresh } = useSession();
  const id = useId();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const locked = typed.normalize('NFC') !== props.confirmName.normalize('NFC');

  useEffect(() => {
    if (error !== null) submitRef.current?.focus();
  }, [error]);

  async function submit(): Promise<void> {
    if (busy || locked) return;
    setError(null);
    setBusy(true);
    try {
      await deleteSetAside(props.view.id, props.confirmName);
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // Gone already (another tab, a second click): what was asked for is done.
      if (failure.code === 'not_found') {
        props.onDone();
        return;
      }
      if (failure.code === 'not_logged_in') void refresh();
      // M2: the route of the deletion refuses a place it may not touch with this code; here it is no restore.
      setError(failure.code === 'restore_place_not_allowed' ? texts.deleteRefused : errorText(failure.code, failure.retryAfterSeconds));
      setBusy(false);
      return;
    }
    props.onDone();
  }

  return (
    <Dialog
      title={texts.deleteAside}
      open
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
            className="sb-btn sb-btn-danger"
            disabled={busy}
            aria-disabled={locked ? true : undefined}
            onClick={() => void submit()}
          >
            {texts.deleteAside}
          </button>
        </>
      }
    >
      <p className="ov-dialog-text">{props.view.path}</p>
      <p className="ov-dialog-text">{texts.deleteFinal}</p>
      <form
        className="ov-remove-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p className="ov-dialog-text" id={`${id}-prompt`}>
          {props.prompt}
        </p>
        <div className="auth-field">
          <label className="auth-label" htmlFor={`${id}-field`}>
            {texts.nameLabel}
          </label>
          <input
            className="auth-input"
            id={`${id}-field`}
            type="text"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={typed}
            readOnly={busy}
            aria-describedby={`${id}-prompt`}
            onChange={(event) => setTyped(event.target.value)}
          />
        </div>
      </form>
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
