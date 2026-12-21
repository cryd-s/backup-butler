import { useEffect, useRef, useState } from 'react';
import { ApiFailure, removeItem } from '../api.ts';
import { t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import type { BulkEntry } from './bulk.ts';
import { useFailureText } from './overviewParts.tsx';
// The quiet and main buttons (setup-backup.css) and the texts of a dialog and the list of names (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';

/**
 * „Entfernen …“ of „Mehrere auswählen“ in the folders (21.12.2026): one question for the folders picked, their names,
 * that they are no longer backed up, and where their backups are found, for they always stay (`DELETE /api/items/:id`,
 * one after the other; deleting backups goes one folder at a time, in its entry). Each folder removed is told at once
 * (`onRemoved`), so it leaves the list and the selection. A refusal stops there: the dialog stays open, says how many are
 * removed and names the folder with the reason; the rest stay picked. One the server no longer knows counts as removed.
 * When all are removed, `onDone`. Mounted only while open.
 */
export function BulkRemoveDialog(props: {
  /** The folders picked, as they are now: the key is the id of the entry. */
  entries: BulkEntry[];
  onRemoved(key: string): void;
  onDone(count: number): void;
  onClose(): void;
}): React.JSX.Element {
  const texts = t.bulk.removeFolders;
  const failureText = useFailureText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const { entries } = props;
  const count = entries.length;

  // After a refusal the button is usable again; the focus goes back to it, as locking it may have taken focus away.
  useEffect(() => {
    if (error !== null) submitRef.current?.focus();
  }, [error]);

  async function remove(): Promise<void> {
    if (busy || count === 0) return;
    setError(null);
    setBusy(true);
    const sending = entries;
    for (const [done, entry] of sending.entries()) {
      try {
        await removeItem(entry.key);
      } catch (caught) {
        if (!(caught instanceof ApiFailure && caught.code === 'not_found')) {
          const named = texts.failedFor(entry.name, failureText(caught));
          setError(done > 0 ? `${texts.soFar(done, sending.length)} ${named}` : named);
          setBusy(false);
          return;
        }
      }
      props.onRemoved(entry.key);
    }
    props.onDone(sending.length);
  }

  return (
    <Dialog
      title={texts.title(count, entries[0]?.name ?? '')}
      open
      // The answers are awaited: a folder may be gone by then, or still there.
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={props.onClose}>
            {t.common.cancel}
          </button>
          <button ref={submitRef} type="button" className="sb-btn sb-btn-main" disabled={busy} onClick={() => void remove()}>
            {texts.submit(count)}
          </button>
        </>
      }
    >
      <ul className="bulk-remove-names">
        {entries.map((entry) => (
          <li key={entry.key}>{entry.name}</li>
        ))}
      </ul>
      <p className="ov-dialog-text">{texts.text(count)}</p>
      <p className="ov-dialog-text">{t.overview.removing.keepText}</p>
      <p className="ov-dialog-text ov-muted">{texts.onlyKeep}</p>
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
