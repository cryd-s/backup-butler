import type { BulkPlan, BulkRequest, BulkResponse } from '@api';
import { useEffect, useRef, useState } from 'react';
import { ApiFailure } from '../api.ts';
import { useSession } from '../session.tsx';
import { t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { bulkFailureText, planLines, sendBulk, withNames } from './bulk.ts';
// The quiet and main buttons (setup-backup.css) and the texts of a dialog (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';

/**
 * The one question before many entries are changed (Design 8.6): everything that will be stopped, shut down, uploaded or
 * dropped, in sentences, for all of them. „Abbrechen“ sends nothing, so everything stays as it was. The button sends the
 * same request again with the fingerprint of the plan as `confirm`; when something changed since the question, the server
 * answers with a new plan, which replaces the lines, and nothing is written. Mounted only while the question is open.
 */
export function BulkConfirm(props: {
  title: string;
  /** „Einschalten“ for switching on, else „Übernehmen“. */
  confirmLabel: string;
  /** The request that was refused, without `confirm`. */
  request: BulkRequest;
  plan: BulkPlan;
  /** What the page knows of the entries it sent, by the key the server may print for them: names for the lines and the result. */
  names?: ReadonlyMap<string, string>;
  onDone(response: BulkResponse): void;
  /** The server refused the selection as out of date (400): the question goes away, the parent shows the sentence. */
  onOutdated(text: string): void;
  onClose(): void;
}): React.JSX.Element {
  const names = props.names ?? new Map<string, string>();
  const { refresh } = useSession();
  const [plan, setPlan] = useState(props.plan);
  const [busy, setBusy] = useState(false);
  /** The lines are a new plan after a yes: the owner is told, as the old lines are gone. */
  const [replaced, setReplaced] = useState(false);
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
      const outcome = await sendBulk({ ...props.request, confirm: plan.fingerprint });
      if (outcome.kind === 'ask') {
        setPlan(outcome.plan);
        setReplaced(true);
        setBusy(false);
        return;
      }
      props.onDone(withNames(outcome.response, names));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      const said = bulkFailureText(failure);
      if (said.closes) {
        props.onOutdated(said.text);
        return;
      }
      setError(said.text);
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={props.title}
      open
      // The answer is awaited: the change may have been made by then.
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={props.onClose}>
            {t.common.cancel}
          </button>
          {/* Locked while it sends, yet focusable, so focus stays on it. */}
          <button
            ref={confirmRef}
            type="button"
            className="sb-btn sb-btn-main"
            aria-disabled={busy ? true : undefined}
            onClick={() => void confirm()}
          >
            {props.confirmLabel}
          </button>
        </>
      }
    >
      <div aria-live="polite">
        {replaced && <p className="ov-dialog-text">{t.bulk.changedMeanwhile}</p>}
        {planLines(withNames(plan, names)).map((line, index) => (
          <p key={`${index}-${line}`} className="ov-dialog-text">
            {line}
          </p>
        ))}
      </div>
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
