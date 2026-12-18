import type { OverviewItem } from '@api';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { confirmSize } from '../api.ts';
import { t } from '../strings.ts';
import { StateIcon } from './StateIcon.tsx';
import { reloadIfOutdated, useFailureText } from './overviewParts.tsx';
import '../styles/overview.css';

/**
 * While the old states of a folder or container that shrank are held: what confirming does, and the button for it.
 * During the request the button is locked, yet keeps the focus; it stays so until the overview has come again, in which
 * the warning, and so this part, is gone. The caller keeps the error sentence, so it outlives a move to another group.
 */
export function ShrunkNote(props: {
  item: OverviewItem;
  /** What it is that shrank: its words say „Ordner“ or „Container“. */
  kind: 'folder' | 'container';
  error: string | null;
  onError(text: string | null): void;
}) {
  const client = useQueryClient();
  const failureText = useFailureText();
  const [busy, setBusy] = useState(false);
  const { error, onError: setError } = props;
  const texts = t.overview;

  async function confirm(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await confirmSize(props.item.id);
      await client.invalidateQueries({ queryKey: ['overview'] });
    } catch (caught) {
      setError(failureText(caught));
      reloadIfOutdated(client, caught);
    } finally {
      setBusy(false);
    }
  }

  // A box of what to do (design A6.12): the shape, the sentence, the button.
  return (
    <div className="todo todo-warning ov-shrunk">
      <StateIcon kind="warning" className="todo-icon" />
      <p className="todo-text">{props.kind === 'container' ? texts.shrunkTextContainer : texts.shrunkText}</p>
      <div className="todo-actions">
        <button
          type="button"
          className="sb-btn sb-btn-quiet"
          aria-disabled={busy ? true : undefined}
          onClick={() => void confirm()}
        >
          {props.kind === 'container' ? texts.confirmSmallContainer : texts.confirmSmall}
        </button>
      </div>
      {error !== null && (
        <p className="ov-error ov-actions-error" role="alert">
          <StateIcon kind="error" /> {error}
        </p>
      )}
    </div>
  );
}
