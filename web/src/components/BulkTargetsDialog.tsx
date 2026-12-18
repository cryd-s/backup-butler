import type { AreaKind, BulkChange, BulkPlan, BulkRequest, BulkResponse } from '@api';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { ApiFailure, getTargets } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { BulkConfirm } from './BulkConfirm.tsx';
import { Checkbox } from './Checkbox.tsx';
import { Dialog } from './Dialog.tsx';
import { bulkFailureText, namesOf, sendBulk, withNames } from './bulk.ts';
import type { BulkEntry } from './bulk.ts';
// The quiet and main buttons (setup-backup.css) and the choices and fields of a dialog (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';

/**
 * „Ziele …“ for the entries picked (Design 8.2): take some targets in, or take them away, for all of them at once, in
 * one request. Per target it says how many of the entries have it. Without a tick it says „Wähle mindestens ein Ziel.“.
 * The question of the server (a first upload, a target that falls away) comes in front of this dialog, which stays open
 * behind it. Mounted only while open.
 */
export function BulkTargetsDialog(props: {
  kind: AreaKind;
  /** „3 Container“: what the title names. */
  what: string;
  entries: BulkEntry[];
  /** The order went through (also when it changed nothing): the area shows what came of it. */
  onDone(response: BulkResponse): void;
  onClose(): void;
}): React.JSX.Element {
  const { entries } = props;
  const texts = t.bulk;
  const { refresh } = useSession();
  const groupName = useId();
  const atLeastOneId = useId();
  const query = useQuery({ queryKey: ['targets'], queryFn: getTargets, refetchOnWindowFocus: false });
  const targets = query.data;
  const [mode, setMode] = useState<'add' | 'remove'>('add');
  const [ticked, setTicked] = useState<string[]>([]);
  const [refused, setRefused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ request: BulkRequest; plan: BulkPlan; names: ReadonlyMap<string, string> } | null>(null);

  function tick(id: string, on: boolean): void {
    setError(null);
    setTicked((previous) => (on ? [...previous, id] : previous.filter((other) => other !== id)));
  }

  /** Per entry only what changes it: the ticked targets it lacks (to add) or has (to remove). */
  function changes(): BulkChange[] {
    return entries.flatMap((entry): BulkChange[] => {
      const wanted = ticked.filter((id) => entry.targetIds.includes(id) === (mode === 'remove'));
      if (wanted.length === 0) return [];
      return [{ entry: entry.ref, ...(mode === 'add' ? { addTargetIds: wanted } : { removeTargetIds: wanted }) }];
    });
  }

  async function apply(): Promise<void> {
    if (busy) return;
    if (ticked.length === 0) {
      setRefused(true);
      document.getElementById(atLeastOneId)?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    setError(null);
    const request: BulkRequest = { changes: changes() };
    // Nothing would change: the answer is the same as the server's, without a request.
    if (request.changes.length === 0) {
      props.onDone({ changed: 0, unchanged: entries.length, skipped: [], working: false });
      return;
    }
    const names = namesOf(entries);
    setBusy(true);
    try {
      const outcome = await sendBulk(request);
      if (outcome.kind === 'ask') {
        setAsking({ request, plan: outcome.plan, names });
        setBusy(false);
        return;
      }
      props.onDone(withNames(outcome.response, names));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      setError(bulkFailureText(failure).text);
      setBusy(false);
    }
  }

  const title = texts.targetsTitle(props.what);
  if (targets === undefined) {
    return (
      <Dialog
        title={title}
        open
        onClose={props.onClose}
        footer={
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.common.cancel}
          </button>
        }
      >
        {query.isError ? (
          <div className="ov-line" role="alert">
            <p className="ov-error">
              {errorText(query.error instanceof ApiFailure ? query.error.code : 'unknown', query.error instanceof ApiFailure ? query.error.retryAfterSeconds : undefined)}
            </p>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
              {t.common.retry}
            </button>
          </div>
        ) : (
          <p className="ov-dialog-text ov-muted">{t.common.loading}</p>
        )}
      </Dialog>
    );
  }

  return (
    <>
      <Dialog
        title={title}
        open
        onClose={() => {
          if (!busy) props.onClose();
        }}
        footer={
          <>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
              {t.common.cancel}
            </button>
            {/* Locked while it sends, yet focusable, so focus stays on it. */}
            <button type="button" className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined} onClick={() => void apply()}>
              {texts.apply}
            </button>
          </>
        }
      >
        <div role="radiogroup" aria-label={title} className="ov-choices">
          {(['add', 'remove'] as const).map((value) => (
            <label key={value} className="ov-choice">
              <input
                type="radio"
                className="ov-radio"
                name={groupName}
                checked={mode === value}
                onChange={() => {
                  setMode(value);
                  setError(null);
                }}
              />
              <span className="ov-choice-text">
                <span className="ov-choice-name">{value === 'add' ? texts.add : texts.remove}</span>
              </span>
            </label>
          ))}
        </div>
        <ul className="ov-subfolders">
          {targets.map((target) => (
            <li key={target.id}>
              <Checkbox
                checked={ticked.includes(target.id)}
                onChange={(on) => tick(target.id, on)}
                label={target.name}
                hint={texts.has(entries.filter((entry) => entry.targetIds.includes(target.id)).length, entries.length)}
              />
            </li>
          ))}
        </ul>
        {refused && ticked.length === 0 && (
          <p id={atLeastOneId} className="ov-error ov-field-error">
            {t.overview.folderDialog.atLeastOne}
          </p>
        )}
        {error !== null && (
          <p className="ov-error ov-error-below" role="alert">
            {error}
          </p>
        )}
      </Dialog>
      {asking !== null && (
        <BulkConfirm
          title={title}
          confirmLabel={texts.apply}
          request={asking.request}
          plan={asking.plan}
          names={asking.names}
          onDone={props.onDone}
          onOutdated={(text) => {
            setAsking(null);
            setError(text);
          }}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}
