import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure, markVmRestoreDone } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/overview.css';

/**
 * „Ist erledigt …“ of a VM whose restore was interrupted: the app backs it up again once the owner has typed its name. Until
 * then the button stays locked (yet focusable) and Enter does nothing. The field has the first focus. Mounted only while open.
 */
export function VmRestoreDoneDialog(props: { uuid: string; name: string; onClose(): void; onDone(): void }): React.JSX.Element {
  const texts = t.vms.restoreDone;
  const { refresh } = useSession();
  const id = useId();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const locked = typed.normalize('NFC') !== props.name.normalize('NFC');

  useEffect(() => {
    if (error !== null) submitRef.current?.focus();
  }, [error]);

  async function submit(): Promise<void> {
    if (busy || locked) return;
    setError(null);
    setBusy(true);
    try {
      await markVmRestoreDone(props.uuid, props.name);
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (failure.code === 'not_logged_in') void refresh();
      setError(errorText(failure.code, failure.retryAfterSeconds));
      setBusy(false);
      return;
    }
    props.onDone();
  }

  return (
    <Dialog
      title={texts.title}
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
            className="sb-btn sb-btn-main"
            disabled={busy}
            aria-disabled={locked ? true : undefined}
            onClick={() => void submit()}
          >
            {texts.ok}
          </button>
        </>
      }
    >
      <p className="ov-dialog-text">{texts.text(props.name)}</p>
      <form
        className="ov-remove-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p className="ov-dialog-text" id={`${id}-prompt`}>
          {texts.confirm(props.name)}
        </p>
        <div className="auth-field">
          <input
            className="auth-input"
            id={`${id}-field`}
            type="text"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={typed}
            readOnly={busy}
            aria-label={texts.nameLabel}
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
