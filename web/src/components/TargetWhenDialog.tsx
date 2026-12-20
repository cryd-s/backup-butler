import type { AreaKind, Retention, Schedule, TargetKindsPatch, TargetView } from '@api';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, patchTarget } from '../api.ts';
import { formatRhythm } from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { RetentionFields, retentionErrors } from './RetentionFields.tsx';
import type { RetentionValues } from './RetentionFields.tsx';
import { ScheduleFields, scheduleErrors, scheduleFromValues, scheduleValuesOf } from './ScheduleFields.tsx';
import type { ScheduleFieldErrors, ScheduleValues } from './ScheduleFields.tsx';
import { focusFirstWrongScheduleField } from './scheduleFocus.ts';
// The quiet and main buttons (setup-backup.css) and the choices and fields of a dialog (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/settings.css';

const KEYS = ['daily', 'weekly', 'monthly'] as const;
const KINDS: readonly AreaKind[] = ['folders', 'docker', 'vms'];

/** What one kind has in the form: its own schedule and its own numbers, or none (like the target). */
interface KindState {
  scheduleOwn: boolean;
  schedule: ScheduleValues;
  /** The fields hold something the owner or the stored values gave; else they are filled when „Eigener" is chosen. */
  scheduleFilled: boolean;
  retentionOwn: boolean;
  retention: RetentionValues;
  retentionFilled: boolean;
}

const retentionValuesOf = (numbers: Retention): RetentionValues => ({
  daily: String(numbers.daily),
  weekly: String(numbers.weekly),
  monthly: String(numbers.monthly),
});

const numbersOf = (values: RetentionValues): Retention => ({
  daily: Number(values.daily),
  weekly: Number(values.weekly),
  monthly: Number(values.monthly),
});

/**
 * What the sentence under the numbers says about the rhythm in force, or null when there is none to say. `area` is the
 * name of the kind for the sentences under the numbers of a kind, null for the target's own.
 */
function rhythmHint(schedule: Schedule | null, daily: string, area: string | null): string | null {
  if (schedule === null || !/^\d{1,3}$/.test(daily) || Number(daily) === 0) return null;
  const n = Number(daily);
  const texts = t.settings.when;
  if (schedule.kind === 'weekdays' && schedule.weekdays.length === 1) {
    const day = schedule.weekdays[0] as number;
    const adverb = t.rhythm.weekdays[day - 1];
    const plural = texts.weekdayPlurals[day - 1];
    if (adverb === undefined || plural === undefined) return null;
    return area === null ? texts.weekdayHint(adverb, n, plural) : texts.kindWeekdayHint(area, adverb, n, plural);
  }
  if (schedule.kind === 'everyDays') {
    return area === null ? texts.everyDaysHint(schedule.days, n) : texts.kindEveryDaysHint(area, schedule.days, n);
  }
  return null;
}

/** Which of the two windows of a target: when it is backed up, or how many states it keeps. */
export type WhenPart = 'schedule' | 'retention';

/**
 * Two windows of a target, apart since 20.12.2026 (the owner: the rotation must stand apart from the schedule and be
 * set per target). „<Ziel>: Zeitplan": the target's own rhythm or the overall schedule, below it the same choice for each
 * of the three kinds („Wie das Ziel" or an own schedule). „<Ziel>: Aufbewahrung": how many states the target keeps, below
 * it „Wie das Ziel" or own numbers for each kind. A window shows and sends only its own half; the other half stays as it
 * is stored. `overall` is the stored overall schedule (null when it cannot be read). When a number gets smaller, saving
 * asks first, naming the entries that follow the smaller numbers; any change of a field takes the question back. One
 * PATCH. Mounted only while open.
 */
export function TargetWhenDialog(props: {
  part: WhenPart;
  target: TargetView;
  overall: Schedule | null;
  onSaved(): void;
  onClose(): void;
}): React.JSX.Element {
  const { target, overall, part } = props;
  const texts = t.settings.when;
  const { refresh } = useSession();
  const formId = useId();
  const prefix = useId();
  const scheduleId = `${prefix}-schedule`;
  const wholeHeading = useId();
  const kindsHeading = useId();
  const groupName = useId();
  const [follows, setFollows] = useState(target.schedule === null);
  const [schedule, setSchedule] = useState<ScheduleValues>(() => scheduleValuesOf(target.schedule ?? overall));
  const [retention, setRetention] = useState<RetentionValues>(() => retentionValuesOf(target.retention));
  const [kinds, setKinds] = useState<Record<AreaKind, KindState>>(() => {
    const first = scheduleValuesOf(target.schedule ?? overall);
    const start = (kind: AreaKind): KindState => {
      const view = target.kinds[kind];
      return {
        scheduleOwn: view.schedule !== null,
        schedule: view.schedule === null ? first : scheduleValuesOf(view.schedule),
        scheduleFilled: view.schedule !== null,
        retentionOwn: view.retention !== null,
        retention: retentionValuesOf(view.retention ?? target.retention),
        retentionFilled: view.retention !== null,
      };
    };
    return { folders: start('folders'), docker: start('docker'), vms: start('vms') };
  });
  const [refused, setRefused] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [openedAt] = useState(() => new Date());
  const errorRef = useRef<HTMLParagraphElement>(null);
  const askingRef = useRef<HTMLParagraphElement>(null);

  // A failed save stands below the parts: into view, or the owner sees only the button unlock.
  useEffect(() => {
    if (error !== null) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);
  // The question stands below the three parts, out of sight in a long window: into view whenever it appears.
  useEffect(() => {
    if (asking) askingRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [asking]);

  const overallRhythm = overall === null ? t.settings.targets.scheduleUnreadable : formatRhythm(overall);
  const found: ScheduleFieldErrors = follows ? {} : scheduleErrors(schedule);
  const retentionFound = retentionErrors(retention);
  const shownRetention = refused ? retentionFound : {};
  const shownSchedule = refused ? found : {};

  const fromValues = scheduleFromValues(schedule);
  // What the hint speaks of. In the window of the schedule: the rhythm in force with the choice as it stands (nothing
  // while the fields are wrong). In the window of the numbers: the rhythm the target has.
  const inForce: Schedule | null =
    part === 'retention' ? target.effectiveSchedule : follows ? overall : Object.keys(found).length > 0 ? null : (fromValues as Schedule);

  // Only the half this window shows can be wrong.
  const kindFound = (kind: AreaKind) => {
    const state = kinds[kind];
    return {
      schedule: part === 'schedule' && state.scheduleOwn ? scheduleErrors(state.schedule) : ({} as ScheduleFieldErrors),
      retention: part === 'retention' && state.retentionOwn ? retentionErrors(state.retention) : {},
    };
  };

  /** The entries of every kind whose numbers get smaller, without those that have numbers of their own. */
  function followersOfSmaller(): string[] {
    const names: string[] = [];
    for (const kind of KINDS) {
      const view = target.kinds[kind];
      const state = kinds[kind];
      const after = numbersOf(state.retentionOwn ? state.retention : retention);
      if (!KEYS.some((key) => after[key] < view.effectiveRetention[key])) continue;
      names.push(...view.usedBy.filter((name) => !view.ownRetentionItems.includes(name)));
    }
    return names;
  }

  /** The entries with own numbers that this window's top numbers do not reach: those of the kinds that follow the target. */
  const ownAbove = KINDS.filter((kind) => !kinds[kind].retentionOwn).flatMap((kind) => target.kinds[kind].ownRetentionItems);

  function change(patch: () => void): void {
    patch();
    setAsking(false);
  }

  function changeKind(kind: AreaKind, patch: Partial<KindState>): void {
    change(() => setKinds((previous) => ({ ...previous, [kind]: { ...previous[kind], ...patch } })));
  }

  /** „Eigener": the fields begin with the schedule the kind has now, that is the target's as the form stands. */
  function chooseOwnSchedule(kind: AreaKind): void {
    const state = kinds[kind];
    const now: Schedule | null = follows ? overall : Object.keys(found).length > 0 ? target.effectiveSchedule : (fromValues as Schedule);
    changeKind(
      kind,
      state.scheduleFilled ? { scheduleOwn: true } : { scheduleOwn: true, schedule: scheduleValuesOf(now), scheduleFilled: true },
    );
  }

  /** „Eigene": the fields begin with the numbers of the form above. */
  function chooseOwnRetention(kind: AreaKind): void {
    const state = kinds[kind];
    changeKind(kind, state.retentionFilled ? { retentionOwn: true } : { retentionOwn: true, retention: { ...retention }, retentionFilled: true });
  }

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const wrongSchedule = part === 'schedule' && Object.keys(found).length > 0;
    const wrongRetention = part === 'retention' && Object.keys(retentionFound).length > 0;
    const wrongKinds = KINDS.some((kind) => {
      const own = kindFound(kind);
      return Object.keys(own.schedule).length > 0 || Object.keys(own.retention).length > 0;
    });
    if (wrongSchedule || wrongRetention || wrongKinds) {
      setRefused(true);
      if (wrongSchedule && focusFirstWrongScheduleField(scheduleId, found)) return;
      if (wrongRetention) {
        const field = KEYS.find((key) => retentionFound[key] !== undefined) ?? 'daily';
        document.getElementById(`${prefix}-retention-numbers-${field}`)?.focus();
        return;
      }
      for (const kind of KINDS) {
        const own = kindFound(kind);
        if (focusFirstWrongScheduleField(`${prefix}-${kind}-schedule`, own.schedule)) return;
        if (Object.keys(own.retention).length > 0) {
          const field = KEYS.find((key) => (own.retention as Record<string, string | undefined>)[key] !== undefined) ?? 'daily';
          document.getElementById(`${prefix}-${kind}-retention-numbers-${field}`)?.focus();
          return;
        }
      }
      return;
    }
    // Only numbers that get smaller remove states; the window of the schedule changes none.
    if (part === 'retention' && !asking && followersOfSmaller().length > 0) {
      setAsking(true);
      return;
    }
    setError(null);
    setBusy(true);
    // Only this window's half is sent; what is left out stays as it is stored (the server takes each field alone).
    const perKind: TargetKindsPatch = {};
    for (const kind of KINDS) {
      const state = kinds[kind];
      perKind[kind] =
        part === 'schedule'
          ? { schedule: state.scheduleOwn ? scheduleFromValues(state.schedule) : null }
          : { retention: state.retentionOwn ? numbersOf(state.retention) : null };
    }
    try {
      await patchTarget(
        target.id,
        part === 'schedule' ? { schedule: follows ? null : fromValues, kinds: perKind } : { retention: numbersOf(retention), kinds: perKind },
      );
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

  // The numbers the sentence names: the typed ones in their own window, the stored ones in the window of the schedule.
  const hint = rhythmHint(inForce, part === 'retention' ? retention.daily : String(target.retention.daily), null);

  return (
    <Dialog
      title={part === 'schedule' ? texts.titleSchedule(target.name) : texts.titleRetention(target.name)}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.common.cancel}
          </button>
          {/* Locked while it sends, yet focusable, so focus stays on it. */}
          <button type="submit" form={formId} className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined}>
            {asking ? texts.confirmSave : t.common.save}
          </button>
        </>
      }
    >
      <form id={formId} className="ov-area-form" noValidate onSubmit={(event) => void save(event)}>
        <section className="ov-area-part" aria-labelledby={wholeHeading}>
          <h3 className="ov-area-heading" id={wholeHeading}>
            {texts.wholeTarget}
          </h3>
          {part === 'schedule' ? (
            <>
              <div role="radiogroup" aria-labelledby={wholeHeading} className="ov-choices">
                <label className="ov-choice">
                  <input
                    type="radio"
                    className="ov-radio"
                    name={groupName}
                    checked={follows}
                    onChange={() => change(() => setFollows(true))}
                  />
                  <span className="ov-choice-text">
                    <span className="ov-choice-name">{texts.followOverall(overallRhythm)}</span>
                  </span>
                </label>
                <label className="ov-choice">
                  <input
                    type="radio"
                    className="ov-radio"
                    name={groupName}
                    checked={!follows}
                    onChange={() => change(() => setFollows(false))}
                  />
                  <span className="ov-choice-text">
                    <span className="ov-choice-name">{texts.ownSchedule}</span>
                  </span>
                </label>
              </div>
              {!follows && (
                <ScheduleFields
                  values={schedule}
                  errors={shownSchedule}
                  stored={target.schedule}
                  now={openedAt}
                  onChange={(next) => change(() => setSchedule(next))}
                  idPrefix={scheduleId}
                />
              )}
              {hint !== null && <p className="ov-hint">{hint}</p>}
            </>
          ) : (
            <>
              <RetentionFields
                values={retention}
                errors={shownRetention}
                onChange={(next) => change(() => setRetention(next))}
                idPrefix={`${prefix}-retention`}
              />
              {hint !== null && <p className="ov-hint">{hint}</p>}
              {ownAbove.length > 0 && <p className="ov-hint">{texts.ownNumbersHave(ownAbove.join(', '))}</p>}
            </>
          )}
        </section>

        <section className="ov-area-part" aria-labelledby={kindsHeading}>
          <h3 className="ov-area-heading" id={kindsHeading}>
            {texts.kindsHeading}
          </h3>
          <p className="ov-hint">{texts.kindsIntro}</p>
          {KINDS.map((kind) => (
            <KindPart
              key={kind}
              part={part}
              kind={kind}
              view={target.kinds[kind]}
              state={kinds[kind]}
              errors={refused ? kindFound(kind) : { schedule: {}, retention: {} }}
              hint={(() => {
                const state = kinds[kind];
                const view = target.kinds[kind];
                const area = t.overview.areas[kind];
                // Own numbers: what they mean with the rhythm in force for the kind.
                if (part === 'retention') return state.retentionOwn ? rhythmHint(view.effectiveSchedule, state.retention.daily, area) : null;
                // An own schedule: what the numbers in force for the kind mean with it (nothing while a field is wrong).
                if (!state.scheduleOwn || Object.keys(scheduleErrors(state.schedule)).length > 0) return null;
                return rhythmHint(scheduleFromValues(state.schedule) as Schedule, String(view.effectiveRetention.daily), area);
              })()}
              now={openedAt}
              idPrefix={`${prefix}-${kind}`}
              onSchedule={(own) => (own ? chooseOwnSchedule(kind) : changeKind(kind, { scheduleOwn: false }))}
              onScheduleValues={(values) => changeKind(kind, { schedule: values, scheduleFilled: true })}
              onRetention={(own) => (own ? chooseOwnRetention(kind) : changeKind(kind, { retentionOwn: false }))}
              onRetentionValues={(values) => changeKind(kind, { retention: values, retentionFilled: true })}
            />
          ))}
        </section>

        {asking && (
          <p ref={askingRef} className="ov-dialog-text ov-asking" role="alert">
            {texts.smaller(target.name, followersOfSmaller().join(', '))}
          </p>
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

/** The part of one kind in a window: its schedule, or its numbers, „Wie das Ziel" or its own. */
function KindPart(props: {
  part: WhenPart;
  kind: AreaKind;
  view: TargetView['kinds'][AreaKind];
  state: KindState;
  errors: { schedule: ScheduleFieldErrors; retention: ReturnType<typeof retentionErrors> };
  hint: string | null;
  now: Date;
  idPrefix: string;
  onSchedule(own: boolean): void;
  onScheduleValues(values: ScheduleValues): void;
  onRetention(own: boolean): void;
  onRetentionValues(values: RetentionValues): void;
}): React.JSX.Element {
  const { part, kind, view, state, idPrefix } = props;
  const texts = t.settings.when;
  const headingId = useId();
  const group = useId();
  const own = part === 'schedule' ? state.scheduleOwn : state.retentionOwn;
  const choose = part === 'schedule' ? props.onSchedule : props.onRetention;
  return (
    <section className="st-kind" aria-labelledby={headingId}>
      <h4 className="st-kind-heading" id={headingId}>
        {t.overview.areas[kind]}
      </h4>
      <div role="radiogroup" aria-labelledby={headingId} className="ov-choices">
        <label className="ov-choice">
          <input type="radio" className="ov-radio" name={group} checked={!own} onChange={() => choose(false)} />
          <span className="ov-choice-text">
            <span className="ov-choice-name">{texts.sameAsTarget}</span>
          </span>
        </label>
        <label className="ov-choice">
          <input type="radio" className="ov-radio" name={group} checked={own} onChange={() => choose(true)} />
          <span className="ov-choice-text">
            <span className="ov-choice-name">{part === 'schedule' ? texts.ownKindSchedule : texts.ownKindRetention}</span>
          </span>
        </label>
      </div>
      {part === 'schedule' && state.scheduleOwn && (
        <>
          <ScheduleFields
            values={state.schedule}
            errors={props.errors.schedule}
            stored={view.schedule}
            now={props.now}
            onChange={props.onScheduleValues}
            idPrefix={`${idPrefix}-schedule`}
          />
          {/* A VM is shut down for its backup: an own, more frequent schedule shuts it down more often. */}
          {kind === 'vms' && <p className="ov-hint">{texts.vmHint}</p>}
          {props.hint !== null && <p className="ov-hint">{props.hint}</p>}
        </>
      )}
      {part === 'retention' && state.retentionOwn && (
        <>
          <RetentionFields
            values={state.retention}
            errors={props.errors.retention}
            onChange={props.onRetentionValues}
            idPrefix={`${idPrefix}-retention`}
            intro={kind === 'docker' ? t.retentionFields.introDocker : kind === 'vms' ? t.retentionFields.introVms : undefined}
          />
          {props.hint !== null && <p className="ov-hint">{props.hint}</p>}
          {view.ownRetentionItems.length > 0 && <p className="ov-hint">{texts.ownNumbersHave(view.ownRetentionItems.join(', '))}</p>}
        </>
      )}
    </section>
  );
}
