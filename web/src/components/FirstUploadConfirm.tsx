import type { ContainerPatch, OverviewItem } from '@api';
import { useEffect, useRef, useState } from 'react';
import { ApiFailure, patchContainer } from '../api.ts';
import { formatBytes, formatDurationEstimate, formatMbit } from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
// The quiet and main buttons (setup-backup.css) and the texts of a dialog (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/docker.css';

/** The speed the estimate is made with when the target has no upload limit (Mbit/s). */
const ASSUMED_MBIT = 10;

/** How long the first upload of `sizeBytes` takes at the limit, or without one at 10 Mbit/s: whole seconds, no extra (P30). */
export function firstUploadSeconds(sizeBytes: number, limitMbit: number | null): number {
  return Math.ceil((sizeBytes * 8) / ((limitMbit ?? ASSUMED_MBIT) * 1e6));
}

/** How long the first backup holds the container, in words („etwa 3 Stunden“); null when the size is not known. */
function durationOf(failure: ApiFailure): string | null {
  const size = failure.sizeBytes ?? null;
  return size === null ? null : formatDurationEstimate(firstUploadSeconds(size, failure.uploadLimitMbit ?? null));
}

/** The question the server's refusal `first_upload_confirm` leads to, in words. */
function questionText(name: string, failure: ApiFailure): string {
  const texts = t.docker.firstUpload;
  const target = failure.targetName ?? '';
  const size = failure.sizeBytes ?? null;
  const duration = durationOf(failure);
  if (size === null || duration === null) return texts.textNoSize(name, target);
  const limit = failure.uploadLimitMbit ?? null;
  return limit === null
    ? texts.textNoLimit(name, target, duration, formatBytes(size))
    : texts.text(name, target, duration, formatBytes(size), formatMbit(limit));
}

/**
 * The question before a container is given a target over the internet that holds no state of it yet: how long the first
 * backup there keeps it stopped. „Trotzdem anhaken“ (from the switch: „Trotzdem einschalten“) sends the same change again, now with the confirmation; „Abbrechen“
 * sends nothing. A second target that needs the question too (P23) comes as the next one in the same dialog. Mounted
 * only while the question is open.
 */
export function FirstUploadConfirm(props: {
  /** The name of the container: the change goes by it. */
  name: string;
  /** The change that was refused; sent again with `confirmedFirstUpload`. */
  patch: ContainerPatch;
  /** The refusal, with the size and limit and the target the question is about. */
  failure: ApiFailure;
  onDone(changed: OverviewItem): void;
  onClose(): void;
}): React.JSX.Element {
  const { refresh } = useSession();
  const [failure, setFailure] = useState(props.failure);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  // After a failure the button is usable again; focus goes back to it, as locking it may have taken focus away.
  useEffect(() => {
    if (error !== null) confirmRef.current?.focus();
  }, [error]);

  async function confirm(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      props.onDone(await patchContainer(props.name, { ...props.patch, confirmedFirstUpload: true }));
    } catch (caught) {
      const refused = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (refused.code === 'first_upload_confirm') setFailure(refused);
      else {
        // The session has ended: loading it again brings the login page.
        if (refused.code === 'not_logged_in') void refresh();
        setError(errorText(refused.code, refused.retryAfterSeconds));
      }
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t.overview.folderDialog.title(props.name)}
      open
      // The answer is awaited: the change may have been made by then.
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={props.onClose}>
            {t.docker.firstUpload.cancel}
          </button>
          <button ref={confirmRef} type="button" className="sb-btn sb-btn-main" disabled={busy} onClick={() => void confirm()}>
            {props.patch.enabled === true ? t.docker.firstUpload.confirmSwitch : t.docker.firstUpload.confirm}
          </button>
        </>
      }
    >
      {/* The time it holds the container as a fact, the sentence below it (design A7 „Dialoge“, A6.18). */}
      {durationOf(failure) !== null && (
        <dl className="facts dk-facts">
          <div>
            <dt>{failure.targetName ?? ''}</dt>
            <dd>{durationOf(failure)}</dd>
          </div>
        </dl>
      )}
      <p className="ov-dialog-text">{questionText(props.name, failure)}</p>
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
