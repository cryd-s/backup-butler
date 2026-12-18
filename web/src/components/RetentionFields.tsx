import { t } from '../strings.ts';
import { FieldError, describedBy } from './FieldError.tsx';
// The fields of a form (overview.css).
import '../styles/overview.css';
import '../styles/settings.css';

// The part „Aufbewahrung" of a form: how many states stay, as three numbers.
// The parent holds the values as typed and checks them with retentionErrors.
// The fields carry fixed ids made from `idPrefix` (`-numbers-daily`, `-numbers-weekly`,
// `-numbers-monthly`), and the sentence under all three (`-zero-box`, inside it `-numbers-zero`).

const FIELDS = ['daily', 'weekly', 'monthly'] as const;
type RetentionField = (typeof FIELDS)[number];
const WHOLE = /^\d{1,3}$/;

/** What the fields hold, as typed. */
export interface RetentionValues {
  daily: string;
  weekly: string;
  monthly: string;
}

/** The reason per wrong field; `allZero` stands under the three numbers. */
export type RetentionFieldErrors = Partial<Record<RetentionField | 'allZero', string>>;

export function retentionErrors(values: RetentionValues): RetentionFieldErrors {
  const texts = t.retentionFields.errors;
  const errors: RetentionFieldErrors = {};
  for (const field of FIELDS) {
    if (!WHOLE.test(values[field])) errors[field] = texts.numbers;
  }
  if (FIELDS.every((field) => WHOLE.test(values[field]) && Number(values[field]) === 0)) errors.allZero = texts.allZero;
  return errors;
}

export function RetentionFields(props: {
  values: RetentionValues;
  errors: RetentionFieldErrors;
  onChange(values: RetentionValues): void;
  idPrefix: string;
  /** Another sentence for the top, where the entries are not folders; absent: the sentence about folders. */
  intro?: string;
}): React.JSX.Element {
  const { values, errors } = props;
  const texts = t.retentionFields;
  const numbers = `${props.idPrefix}-numbers`;
  return (
    <>
      <p className="ov-dialog-text">{props.intro ?? texts.intro}</p>
      <div className="ov-numbers">
        {FIELDS.map((field) => {
          const id = `${numbers}-${field}`;
          const wrong = errors[field] !== undefined || errors.allZero !== undefined;
          return (
            <div key={field} className="ov-number">
              <label className="ov-label ov-number-label" htmlFor={id}>
                {texts[field]}
              </label>
              <input
                id={id}
                type="number"
                className="ov-input ov-input-number"
                min={0}
                max={999}
                step={1}
                inputMode="numeric"
                value={values[field]}
                aria-invalid={wrong ? true : undefined}
                aria-describedby={describedBy(errors[field] !== undefined && `${id}-error`, errors.allZero !== undefined && `${numbers}-zero`)}
                onChange={(event) => props.onChange({ ...values, [field]: event.currentTarget.value })}
              />
              <FieldError id={`${id}-error`} text={errors[field]} />
            </div>
          );
        })}
      </div>
      <div id={`${props.idPrefix}-zero-box`}>
        <FieldError id={`${numbers}-zero`} text={errors.allZero} />
      </div>
      <p className="ov-hint">{texts.example}</p>
      <p className="ov-hint">{texts.spaceHint}</p>
    </>
  );
}
