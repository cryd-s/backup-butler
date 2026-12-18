import type { Schedule } from '@api';
import { t } from '../strings.ts';
import { Checkbox } from './Checkbox.tsx';
import { FieldError, describedBy } from './FieldError.tsx';
// The choices of a form and its fields (overview.css).
import '../styles/overview.css';
import '../styles/settings.css';

// The part „Zeitplan" of a form: the rhythm, the weekdays or the day, the time.
// The parent holds the values as typed and checks them with scheduleErrors; the
// fields carry fixed ids made from `idPrefix` (`-weekdays-group`, `-weekdays`,
// `-day`, `-time`, `-days`), so the parent can move the focus to the first wrong one.

type Kind = Schedule['kind'];
type EveryDays = Extract<Schedule, { kind: 'everyDays' }>;
const ALL_KINDS: readonly Kind[] = ['manual', 'daily', 'weekdays', 'everyDays', 'monthly'];

const DEFAULT_TIME = '03:00';
const DEFAULT_DAYS = '2';
/** The time as the server takes it: hours and minutes. */
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** What the fields hold, as typed. */
export interface ScheduleValues {
  kind: Kind;
  weekdays: number[];
  time: string;
  day: string;
  days: string;
}

export type ScheduleField = 'weekdays' | 'day' | 'time' | 'days';
export type ScheduleFieldErrors = Partial<Record<ScheduleField, string>>;

export function scheduleValuesOf(schedule: Schedule | null): ScheduleValues {
  const stored = schedule ?? { kind: 'manual' as const };
  return {
    kind: stored.kind,
    weekdays: stored.kind === 'weekdays' ? [...stored.weekdays] : [],
    time: stored.kind === 'manual' ? DEFAULT_TIME : stored.time,
    day: String(stored.kind === 'monthly' ? stored.day : 1),
    days: String(stored.kind === 'everyDays' ? stored.days : DEFAULT_DAYS),
  };
}

const isDays = (value: string): boolean => /^\d{1,2}$/.test(value) && Number(value) >= 2 && Number(value) <= 30;

/** The reason per wrong field, in the words of the page. */
export function scheduleErrors(values: ScheduleValues): ScheduleFieldErrors {
  const texts = t.scheduleFields.errors;
  const errors: ScheduleFieldErrors = {};
  if (values.kind === 'weekdays' && values.weekdays.length === 0) errors.weekdays = texts.noWeekday;
  if (values.kind === 'monthly') {
    const day = Number(values.day);
    if (!/^\d{1,2}$/.test(values.day) || day < 1 || day > 31) errors.day = texts.day;
  }
  if (values.kind === 'everyDays' && !isDays(values.days)) errors.days = texts.days;
  if (values.kind !== 'manual' && !TIME.test(values.time)) errors.time = texts.time;
  return errors;
}

/** The schedule in the server's form (only its own fields, weekdays in order); only for values without errors. The first day is the server's to set. */
export function scheduleFromValues(values: ScheduleValues): Schedule | Omit<EveryDays, 'from'> {
  switch (values.kind) {
    case 'manual':
      return { kind: 'manual' };
    case 'daily':
      return { kind: 'daily', time: values.time };
    case 'weekdays':
      return { kind: 'weekdays', weekdays: [...values.weekdays].sort((a, b) => a - b), time: values.time };
    case 'everyDays':
      return { kind: 'everyDays', days: Number(values.days), time: values.time };
    case 'monthly':
      return { kind: 'monthly', day: Number(values.day), time: values.time };
  }
}

/** „heute 22:00" when the time still lies ahead today, else „morgen 02:00"; as the server's firstDay works it out. */
function firstTimeText(time: string, now: Date): string {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute);
  return `${today.getTime() > now.getTime() ? t.time.today : t.time.tomorrow} ${time}`;
}

export function ScheduleFields(props: {
  values: ScheduleValues;
  errors: ScheduleFieldErrors;
  /** The schedule as stored; the sentence about the first time shows only for a rhythm that differs from it. */
  stored: Schedule | null;
  now: Date;
  onChange(values: ScheduleValues): void;
  idPrefix: string;
  /** The rhythms on offer, in this order; all by default. */
  kinds?: readonly Kind[];
}): React.JSX.Element {
  const { values, errors, idPrefix } = props;
  const texts = t.scheduleFields;
  const ids = {
    group: `${idPrefix}-kinds`,
    kind: (kind: Kind) => `${idPrefix}-kind-${kind}`,
    weekdays: `${idPrefix}-weekdays`,
    weekdaysGroup: `${idPrefix}-weekdays-group`,
    day: `${idPrefix}-day`,
    time: `${idPrefix}-time`,
    days: `${idPrefix}-days`,
  };
  const kinds = props.kinds ?? ALL_KINDS;
  const change = (patch: Partial<ScheduleValues>) => props.onChange({ ...values, ...patch });
  const timeHintId = `${ids.time}-hint`;
  const dayHintId = `${ids.day}-hint`;

  const stored = props.stored;
  const sameRhythm =
    stored !== null && stored.kind === 'everyDays' && String(stored.days) === values.days && stored.time === values.time;
  const showsFirstTime =
    values.kind === 'everyDays' && errors.days === undefined && isDays(values.days) && TIME.test(values.time) && !sameRhythm;

  const timeInput = (
    <input
      id={ids.time}
      type="time"
      className="ov-input ov-input-time"
      value={values.time}
      aria-label={values.kind === 'everyDays' ? texts.time : undefined}
      aria-invalid={errors.time === undefined ? undefined : true}
      aria-describedby={describedBy(errors.time !== undefined && `${ids.time}-error`, timeHintId)}
      onChange={(event) => change({ time: event.currentTarget.value })}
    />
  );

  return (
    <>
      <div role="radiogroup" aria-label={texts.groupLabel} id={ids.group} className="ov-choices">
        {kinds.map((kind) => (
          <label key={kind} className="ov-choice">
            <input
              type="radio"
              className="ov-radio"
              name={ids.group}
              checked={values.kind === kind}
              onChange={() => change({ kind })}
            />
            <span className="ov-choice-text">
              <span className="ov-choice-name" id={ids.kind(kind)}>
                {texts.kinds[kind]}
              </span>
            </span>
          </label>
        ))}
      </div>

      {values.kind === 'weekdays' && (
        <div className="ov-area-field">
          <div
            id={ids.weekdaysGroup}
            role="group"
            aria-labelledby={ids.kind('weekdays')}
            aria-describedby={errors.weekdays === undefined ? undefined : ids.weekdays}
            className="ov-weekdays"
          >
            {texts.weekdays.map((name, index) => {
              const day = index + 1;
              return (
                <Checkbox
                  key={name}
                  label={name}
                  checked={values.weekdays.includes(day)}
                  onChange={(next) =>
                    change({ weekdays: next ? [...values.weekdays, day] : values.weekdays.filter((other) => other !== day) })
                  }
                />
              );
            })}
          </div>
          <FieldError id={ids.weekdays} text={errors.weekdays} />
        </div>
      )}

      {values.kind === 'everyDays' && (
        <div className="ov-area-field">
          <div className="ov-every-days">
            <span>{texts.everyDaysBefore}</span>
            <input
              id={ids.days}
              type="number"
              className="ov-input ov-input-day"
              min={2}
              max={30}
              step={1}
              inputMode="numeric"
              value={values.days}
              aria-label={texts.daysLabel}
              aria-invalid={errors.days === undefined ? undefined : true}
              aria-describedby={describedBy(errors.days !== undefined && `${ids.days}-error`)}
              onChange={(event) => change({ days: event.currentTarget.value })}
            />
            <span>{texts.everyDaysMiddle}</span>
            {timeInput}
            <span>{texts.everyDaysAfter}</span>
          </div>
          <FieldError id={`${ids.days}-error`} text={errors.days} />
          <FieldError id={`${ids.time}-error`} text={errors.time} />
          {showsFirstTime && <p className="ov-hint">{texts.firstTime(firstTimeText(values.time, props.now))}</p>}
        </div>
      )}

      {values.kind !== 'manual' && values.kind !== 'everyDays' && (
        <div className="ov-area-row">
          {values.kind === 'monthly' && (
            <div className="ov-area-field">
              <label className="ov-label" htmlFor={ids.day}>
                {texts.day}
              </label>
              <input
                id={ids.day}
                type="number"
                className="ov-input ov-input-day"
                min={1}
                max={31}
                step={1}
                inputMode="numeric"
                value={values.day}
                aria-invalid={errors.day === undefined ? undefined : true}
                aria-describedby={describedBy(errors.day !== undefined && `${ids.day}-error`, dayHintId)}
                onChange={(event) => change({ day: event.currentTarget.value })}
              />
              <FieldError id={`${ids.day}-error`} text={errors.day} />
            </div>
          )}
          <div className="ov-area-field">
            <label className="ov-label" htmlFor={ids.time}>
              {texts.time}
            </label>
            {timeInput}
            <FieldError id={`${ids.time}-error`} text={errors.time} />
          </div>
        </div>
      )}

      {values.kind === 'monthly' && (
        <p className="ov-hint" id={dayHintId}>
          {texts.dayHint}
        </p>
      )}
      <p className="ov-hint" id={timeHintId}>
        {values.kind === 'manual' ? texts.manualHint : texts.timeHint}
      </p>
    </>
  );
}
