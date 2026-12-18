import type { OverviewItem } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure, putNeeds } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Checkbox } from './Checkbox.tsx';
import { Dialog } from './Dialog.tsx';
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/docker.css';

/**
 * „Was braucht <Container>?“: the containers that exist, with a tick for each one it needs. A name it needs that is no
 * longer offered (gone from Docker) stays in the list, ticked, so saving never drops it unseen. A refusal that would
 * make a circle names the chain and leaves the dialog open. Mounted only while open, so it starts from what is stored.
 */
export function NeedsDialog(props: {
  item: OverviewItem;
  /** The names that can be needed: present, not „diese App“, not the container itself. */
  others: string[];
  onClose(): void;
  onSaved(answer: OverviewItem): void;
}): React.JSX.Element {
  const texts = t.docker.needs;
  const { refresh } = useSession();
  const formId = useId();
  const headingId = useId();
  const stored = props.item.container?.needs ?? [];
  const names = [...new Set([...props.others, ...stored])].sort((a, b) => a.localeCompare(b, 'de'));
  const [ticked, setTicked] = useState<string[]>(stored);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (error !== null) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);

  function toggle(name: string, on: boolean): void {
    setTicked((previous) => (on ? [...previous, name] : previous.filter((other) => other !== name)));
    setError(null);
  }

  async function save(event?: React.FormEvent): Promise<void> {
    event?.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      // In the order of the list, so the same ticks always send the same body.
      props.onSaved(await putNeeds(props.item.name, names.filter((name) => ticked.includes(name))));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      if (failure.code === 'not_logged_in') void refresh();
      setError(failure.code === 'needs_circle' && failure.chain !== undefined ? texts.circle(failure.chain) : errorText(failure.code, failure.retryAfterSeconds));
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={texts.title(props.item.name)}
      open
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={props.onClose}>
            {texts.cancel}
          </button>
          <button type="submit" form={formId} className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined}>
            {texts.save}
          </button>
        </>
      }
    >
      <form id={formId} noValidate onSubmit={(event) => void save(event)}>
        <p className="ov-dialog-text">{texts.help}</p>
        {names.length === 0 ? (
          <p className="ov-dialog-text ov-muted">{texts.nobody}</p>
        ) : (
          <section aria-labelledby={headingId}>
            <h3 className="ov-area-heading" id={headingId}>
              {texts.pick}
            </h3>
            <ul className="ov-subfolders">
              {names.map((name) => (
                <li key={name}>
                  <Checkbox checked={ticked.includes(name)} onChange={(on) => toggle(name, on)} label={name} disabled={busy} />
                </li>
              ))}
            </ul>
          </section>
        )}
        {error !== null && (
          <p ref={errorRef} className="ov-error ov-error-below" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
