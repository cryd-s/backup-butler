import type { Schedule, TargetView } from '@api';
import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, saveDefaultSchedule } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { ScheduleFields, scheduleErrors, scheduleFromValues, scheduleValuesOf } from './ScheduleFields.tsx';
import type { ScheduleFieldErrors, ScheduleValues } from './ScheduleFields.tsx';
import { focusFirstWrongScheduleField } from './scheduleFocus.ts';
// The quiet and main buttons (setup-backup.css) and the fields of a dialog (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/settings.css';

/**
 * „Gesamtzeitplan": the rhythm every target follows that has none of its own, and the names of those targets.
 * `schedule` is the stored one (null when it cannot be read). Mounted only while open, so it starts from what is stored.
 */
export function DefaultScheduleDialog(props: {
  schedule: Schedule | null;
  targets: TargetView[];
  onSaved(): void;
  onClose(): void;
}): React.JSX.Element {
  const texts = t.settings.overall;
  const { refresh } = useSession();
  const formId = useId();
  const prefix = useId();
  const [values, setValues] = useState<ScheduleValues>(() => scheduleValuesOf(props.schedule));
  /** Set by a refused „Speichern": from then on the reasons stand at their fields. */
  const [refused, setRefused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Fixed at the opening: the sentence about the first time of „alle N Tage" counts from here. */
  const [openedAt] = useState(() => new Date());

  const found: ScheduleFieldErrors = scheduleErrors(values);
  const shown: ScheduleFieldErrors = refused ? found : {};
  const followers = props.targets.filter((target) => target.schedule === null).map((target) => target.name);

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (focusFirstWrongScheduleField(prefix, found)) {
      setRefused(true);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await saveDefaultSchedule(scheduleFromValues(values));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      setError(errorText(failure.code, failure.retryAfterSeconds));
      setBusy(false);
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      return;
    }
    props.onSaved();
    props.onClose();
  }

  return (
    <Dialog
      title={texts.title}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.common.cancel}
          </button>
          {/* Locked while it sends, yet focusable, so focus stays on it. */}
          <button type="submit" form={formId} className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined}>
            {t.common.save}
          </button>
        </>
      }
    >
      <form id={formId} noValidate onSubmit={(event) => void save(event)}>
        <ScheduleFields
          values={values}
          errors={shown}
          stored={props.schedule}
          now={openedAt}
          onChange={setValues}
          idPrefix={prefix}
        />
        <p className="ov-hint">{followers.length === 0 ? texts.appliesToNone : texts.appliesTo(followers.join(', '))}</p>
        {error !== null && (
          <p className="ov-error ov-error-below" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
