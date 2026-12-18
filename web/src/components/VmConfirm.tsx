import type { OverviewItem, VmEstimate, VmPatch } from '@api';
import { useEffect, useRef, useState } from 'react';
import { ApiFailure, patchVm } from '../api.ts';
import { formatBytes, formatDurationSpan, formatMbit } from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
// The quiet and main buttons (setup-backup.css) and the texts of a dialog (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/docker.css';
import '../styles/vms.css';

const HOUR_SECONDS = 3600;

/** How long a VM is held, in words without „etwa“: whole minutes (rounded up) under an hour, else the words of the first upload. */
export function vmDuration(seconds: number): string {
  if (seconds < HOUR_SECONDS) return t.units.limitMinutes(Math.max(1, Math.ceil(seconds / 60)));
  return formatDurationSpan(seconds);
}

/**
 * The lines of the question: for each target the estimate, and for a target over the internet the upload that adds to it.
 * The times stand first as facts, one per target, the sentences below them (design A7 „Dialoge“, A6.18).
 */
function Lines(props: { name: string; estimates: VmEstimate[]; targetName(id: string): string }) {
  const texts = t.vms.confirm;
  return (
    <>
      <p className="ov-dialog-text">{texts.intro(props.name)}</p>
      {props.estimates.length > 0 && (
        <dl className="facts dk-facts">
          {props.estimates.map((estimate) => (
            <div key={estimate.targetId}>
              <dt>{props.targetName(estimate.targetId)}</dt>
              <dd>{vmDuration(estimate.seconds)}</dd>
            </div>
          ))}
        </dl>
      )}
      {props.estimates.map((estimate) => {
        const target = props.targetName(estimate.targetId);
        const duration = vmDuration(estimate.seconds);
        return (
          <div key={estimate.targetId} className="vm-confirm-target">
            <p className="ov-dialog-text">{texts.first(props.name, target, duration)}</p>
            {estimate.remote && estimate.sizeBytes !== null && (
              <p className="ov-dialog-text vm-confirm-remote">
                {estimate.uploadLimitMbit === null
                  ? texts.remoteNoLimit(target, formatBytes(estimate.sizeBytes), duration, props.name)
                  : texts.remote(target, formatBytes(estimate.sizeBytes), formatMbit(estimate.uploadLimitMbit), duration, props.name)}
              </p>
            )}
          </div>
        );
      })}
    </>
  );
}

/**
 * The question before a VM is switched on or a new target is ticked: how long the first backup holds the VM off, per target
 * (the `estimates` of the refusal `vm_confirm`). „Einschalten“ (for a new target „Trotzdem anhaken“) sends the same change
 * again, now with `confirmed: true`; „Abbrechen“ sends nothing, so the VM stays as it was. A second refusal with fresh
 * estimates replaces the lines. Mounted only while the question is open.
 */
export function VmConfirm(props: {
  uuid: string;
  name: string;
  /** The change that was refused. */
  patch: VmPatch;
  /** The refusal, with one estimate per target. */
  failure: ApiFailure;
  /** The name of a target by its id; the id itself when it is not known. */
  targetName(id: string): string;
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
      props.onDone(await patchVm(props.uuid, { ...props.patch, confirmed: true }));
    } catch (caught) {
      const refused = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (refused.code === 'vm_confirm') setFailure(refused);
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
      title={t.vms.confirm.title(props.name)}
      open
      // The answer is awaited: the change may have been made by then.
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={props.onClose}>
            {t.vms.confirm.cancel}
          </button>
          <button ref={confirmRef} type="button" className="sb-btn sb-btn-main" disabled={busy} onClick={() => void confirm()}>
            {props.patch.enabled === true ? t.vms.confirm.switchOn : t.vms.confirm.tickAnyway}
          </button>
        </>
      }
    >
      <Lines name={props.name} estimates={failure.estimates ?? []} targetName={props.targetName} />
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
