import type { ScheduleFieldErrors } from './ScheduleFields.tsx';

/** The fields of ScheduleFields in the order they stand on screen. */
const ORDER = ['weekdays', 'day', 'days', 'time'] as const;

/**
 * Moves focus to the first field of ScheduleFields (made with `idPrefix`) that has a reason, and its reason into view.
 * Returns whether there was one.
 */
export function focusFirstWrongScheduleField(idPrefix: string, errors: ScheduleFieldErrors): boolean {
  const first = ORDER.find((field) => errors[field] !== undefined);
  if (first === undefined) return false;
  const field =
    first === 'weekdays'
      ? document.getElementById(`${idPrefix}-weekdays-group`)?.querySelector('input')
      : document.getElementById(`${idPrefix}-${first}`);
  field?.focus();
  (field?.closest('.ov-area-field') ?? field?.parentElement)?.scrollIntoView?.({ block: 'nearest' });
  return true;
}
