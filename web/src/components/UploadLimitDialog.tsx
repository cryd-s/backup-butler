import type { TargetView } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, patchTarget } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { FieldError } from './FieldError.tsx';
// The quiet and main buttons (setup-backup.css) and the fields of a dialog (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/settings.css';

/** The highest limit the server takes, in Mbit/s. */
const MAX_MBIT = 10_000;

/** What a field for the upload limit holds: no limit (empty), a whole number, or the reason it is no limit. */
export type LimitParse = { ok: true; value: number | null } | { ok: false; error: string };

export function parseLimit(text: string): LimitParse {
  const texts = t.settings.limit;
  const typed = text.trim();
  if (typed === '') return { ok: true, value: null };
  if (!/^\d+$/.test(typed)) return { ok: false, error: texts.error };
  const value = Number(typed);
  if (value < 1) return { ok: false, error: texts.error };
  if (value > MAX_MBIT) return { ok: false, error: texts.errorTooBig };
  return { ok: true, value };
}

/**
 * „<Ziel>: Hochladen höchstens": the limit of one target over the internet. An empty field means no limit. After
 * saving, the dialog closes; only while a clean-up of the target runs it stays and says that the clean-up finishes
 * with the old limit. Mounted only while open, so it starts from what is stored each time.
 */
export function UploadLimitDialog(props: {
  target: TargetView;
  /** The limit is stored: the lists behind are asked for again. */
  onSaved(): void;
  onClose(): void;
}): React.JSX.Element {
  const { target } = props;
  const texts = t.settings.limit;
  const { refresh } = useSession();
  const formId = useId();
  const fieldId = useId();
  const textId = useId();
  const errorId = useId();
  const [value, setValue] = useState(target.uploadLimitMbit === null ? '' : String(target.uploadLimitMbit));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Saved while a clean-up runs: the sentence about it stands, and only „Schließen" is left. */
  const [savedWhileCleaning, setSavedWhileCleaning] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  // „Schließen" takes the place of the focused „Speichern": focus goes to it.
  useEffect(() => {
    if (savedWhileCleaning) closeRef.current?.focus();
  }, [savedWhileCleaning]);

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy || savedWhileCleaning) return;
    const parsed = parseLimit(value);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError(null);
    setBusy(true);
    let cleanUpRunning: boolean;
    try {
      ({ cleanUpRunning } = await patchTarget(target.id, { uploadLimitMbit: parsed.value }));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      setError(failure.code === 'invalid_input' ? texts.error : errorText(failure.code, failure.retryAfterSeconds));
      setBusy(false);
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      return;
    }
    props.onSaved();
    if (cleanUpRunning) {
      setSavedWhileCleaning(true);
      setBusy(false);
    } else {
      props.onClose();
    }
  }

  return (
    <Dialog
      title={texts.title(target.name)}
      open
      onClose={props.onClose}
      footer={
        savedWhileCleaning ? (
          <button ref={closeRef} type="button" className="sb-btn sb-btn-main" onClick={props.onClose}>
            {t.common.close}
          </button>
        ) : (
          <>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
              {t.common.cancel}
            </button>
            {/* Locked while it sends, yet focusable, so focus stays on it. */}
            <button type="submit" form={formId} className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined}>
              {t.common.save}
            </button>
          </>
        )
      }
    >
      <form id={formId} noValidate onSubmit={(event) => void save(event)}>
        <div className="ov-limit-line">
          <input
            id={fieldId}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            className="ov-input ov-input-number"
            aria-label={texts.fieldLabel}
            aria-invalid={error === null ? undefined : true}
            aria-describedby={error === null ? textId : `${errorId} ${textId}`}
            value={value}
            readOnly={savedWhileCleaning}
            onChange={(event) => setValue(event.currentTarget.value)}
          />
          <span>{texts.unit}</span>
        </div>
        <FieldError id={errorId} text={error ?? undefined} />
        <p className="ov-hint" id={textId}>
          {texts.text(target.name)}
        </p>
        {/* Always there, so a screen reader announces the text when it appears. */}
        <p className="ov-dialog-text ov-limit-saved" role="status">
          {savedWhileCleaning ? texts.savedCleanUpRunning : null}
        </p>
      </form>
    </Dialog>
  );
}
