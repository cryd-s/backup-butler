import type { AreaKind, OverviewItem, Retention, Schedule, TargetView } from '@api';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiFailure, getTargets, saveItemSettings } from '../api.ts';
import { firstCopySeconds, runOrderOf } from '../copy.ts';
import { formatBytes, formatDurationEstimate, formatMbit, formatRhythm } from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { Checkbox } from './Checkbox.tsx';
import { Dialog } from './Dialog.tsx';
import { RetentionFields, retentionErrors } from './RetentionFields.tsx';
import type { RetentionValues } from './RetentionFields.tsx';
// The quiet and main buttons (setup-backup.css) and the choices and fields of a dialog (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';

const KEYS = ['daily', 'weekly', 'monthly'] as const;
type Numbers = { daily: number; weekly: number; monthly: number };

/** A share of a Mbit/s in bytes per second, as the server counts a limit. */
const BYTES_PER_MBIT = 125_000;

/** The kind of an entry: a VM and a container carry their facts, everything else is a folder. */
const kindOfItem = (item: OverviewItem): AreaKind => (item.vm !== undefined ? 'vms' : item.container !== undefined ? 'docker' : 'folders');

/** What the target does for this kind (Etappe 9): the rhythm and the numbers of the kind, which are the target's unless the kind has its own. */
const rhythmOf = (target: TargetView, kind: AreaKind): string => formatRhythm(target.kinds[kind].effectiveSchedule ?? { kind: 'manual' });
const numbersOf = (target: TargetView, kind: AreaKind): Numbers => target.kinds[kind].effectiveRetention;

const valuesOf = (numbers: Numbers): RetentionValues => ({
  daily: String(numbers.daily),
  weekly: String(numbers.weekly),
  monthly: String(numbers.monthly),
});

const sameNumbers = (a: Numbers, b: Numbers): boolean => KEYS.every((key) => a[key] === b[key]);

/** What „n tägliche" means in a target that does not back up every day; null for a target that does, or when n is no number. */
function rhythmHint(target: TargetView, schedule: Schedule | null, daily: string): string | null {
  if (schedule === null || !/^\d{1,3}$/.test(daily) || Number(daily) === 0) return null;
  const n = Number(daily);
  const texts = t.overview.folderDialog;
  if (schedule.kind === 'weekdays' && schedule.weekdays.length === 1) {
    const day = schedule.weekdays[0] as number;
    const adverb = t.rhythm.weekdays[day - 1];
    const plural = t.settings.when.weekdayPlurals[day - 1];
    return adverb === undefined || plural === undefined ? null : texts.sundayHint(target.name, adverb, n, plural);
  }
  if (schedule.kind === 'everyDays') return texts.everyDaysHint(target.name, schedule.days, n);
  return null;
}

/**
 * The question before the first upload to a target over the internet: how much goes there and about how long that takes,
 * counted with the smaller of the limit and the speed last measured at the target; without either, or without the size of
 * the folder, no duration is named.
 */
function uploadQuestion(item: OverviewItem, target: TargetView): string {
  const texts = t.overview.folderDialog;
  const size = item.sizeBytes;
  const limitRate = target.uploadLimitMbit === null ? null : target.uploadLimitMbit * BYTES_PER_MBIT;
  const rates = [limitRate, target.measuredBytesPerSecond].filter((rate): rate is number => rate !== null && rate > 0);
  // Some subfolders deselected: „den ganzen Ordner“ would be wrong (beta, 20.12.2026).
  const sub = item.subfolders;
  const picked = sub !== null && sub.selected < sub.total ? sub : null;
  if (size === null) return `${texts.confirmUploadNoSize(target.name, picked)} ${texts.confirmUploadUnknown} ${texts.confirmUploadOthers}`;
  if (rates.length === 0) {
    return `${texts.confirmUploadSize(formatBytes(size), target.name)} ${texts.confirmUploadUnknown} ${texts.confirmUploadOthers}`;
  }
  const rate = Math.min(...rates);
  // The limit as it was typed when it is the smaller („höchstens"); else the measured speed in whole Mbit/s („etwa").
  const byLimit = limitRate !== null && rate === limitRate;
  const mbit = byLimit ? (target.uploadLimitMbit as number) : Math.max(1, Math.round(rate / BYTES_PER_MBIT));
  return texts.confirmUpload(formatBytes(size), target.name, formatMbit(mbit), formatDurationEstimate(size / rate), !byLimit);
}

/**
 * Whether the item holds a state of the target: a pair with a success, and not a first upload still going on; or a former
 * target (no longer ticked) that still holds states of it. `formerTargets` cannot say whether such a state is complete, so
 * listed there counts as having one.
 */
function hasCompleteState(item: OverviewItem, targetId: string): boolean {
  if (item.formerTargets.some((former) => former.targetId === targetId)) return true;
  const pair = item.pairs.find((entry) => entry.targetId === targetId);
  return pair !== undefined && pair.lastSuccessAt !== null && !pair.state.startsWith('first_upload');
}

/** The server reads the size of a first copy only from a source on a path (local, usb): see copy-view.ts. */
const readsSize = (target: TargetView): boolean => target.kind === 'local' || target.kind === 'usb';

/**
 * What a container or VM with two or more ticked targets will do (Design 9): the source and the copies, the first copy to
 * a target over the internet with size and duration, a target that splits files differently, a source that backs up less
 * often than a target. The server's answer (`item.copy`) knows only the stored ticks (CL12): a target ticked here for the
 * first time has no size yet, and when the ticks here give another source (CP44), the size is unknown and the lines
 * about the fit are left out. A folder gets none of this.
 */
function copyLinesOf(item: OverviewItem, tickedTargets: TargetView[]): string[] {
  const vm = item.vm !== undefined;
  if (item.container === undefined && !vm) return [];
  const ordered = runOrderOf(
    tickedTargets.map((target) => target.id),
    tickedTargets,
  );
  const source = ordered[0];
  if (source === undefined || ordered.length < 2) return [];
  const others = ordered.slice(1);
  const copy = item.copy;
  const sameSource = copy !== undefined && copy.sourceTargetId === source.id;
  const texts = t.copy;
  const lines = [texts.plan(item.name, source.name, others.map((target) => target.name), vm)];
  for (const target of others) {
    // Only a target over the internet has a first copy worth a line (CL10). For a stored tick with the stored source the
    // server lists it, with its size; a target ticked here for the first time, or another source, has no size (CL12).
    const entry = sameSource ? copy.firstCopies.find((candidate) => candidate.targetId === target.id) : undefined;
    const size = entry?.sizeBytes ?? null;
    const unsaved = !sameSource || !item.targetIds.includes(target.id);
    if (entry !== undefined || (unsaved && target.takesUploadLimit && !hasCompleteState(item, target.id))) {
      if (size === null && !readsSize(source)) {
        // A source over the internet: the app never reads a size, so no line promises one (CD30).
        lines.push(texts.firstEstimateNever(target.name, source.name, item.name));
      } else if (size === null) {
        // Without a state in the source the size is one backup away. With one: a tick not saved yet is one save away,
        // a saved one is being read from the source (or could not be read yet).
        const inSource = hasCompleteState(item, source.id);
        lines.push(
          !inSource
            ? texts.firstEstimateNoSize(target.name, source.name, item.name)
            : entry === undefined
              ? texts.firstEstimateAfterSave(target.name, item.name)
              : texts.firstEstimatePending(target.name, source.name, item.name),
        );
      } else {
        const duration = formatDurationEstimate(firstCopySeconds(size, target.uploadLimitMbit));
        lines.push(
          target.uploadLimitMbit === null
            ? texts.firstEstimateNoLimit(target.name, formatBytes(size), duration, item.name)
            : texts.firstEstimate(target.name, formatBytes(size), formatMbit(target.uploadLimitMbit), duration, item.name),
        );
      }
    }
    if (!sameSource) continue;
    if (copy.mismatched.includes(target.id)) {
      lines.push(
        item.sizeBytes === null
          ? texts.mismatchNoSize(target.name, source.name)
          : texts.mismatch(target.name, source.name, formatBytes(item.sizeBytes)),
      );
    }
    if (copy.rarerSource.includes(target.id)) lines.push(texts.rarerSource(source.name, target.name, item.name, vm));
  }
  return lines;
}

/** One question before saving: what the change does, in one or more sentences. */
interface Question {
  key: 'dropped' | 'upload' | 'smaller';
  paragraphs: string[];
}

/**
 * „<Ordner>: wohin und wie lange": the targets a folder is backed up to, and how many states it keeps (the numbers of
 * each target, or its own). Saving asks first, one question after the other and only when needed: a target with states
 * of the folder goes, a target over the internet comes (with how long the first upload takes), a number that counts
 * gets smaller. Any change of a field takes the questions back. With a single target there is nothing to tick: it is
 * ticked, and the dialog is for the numbers. Mounted only while open, so it starts from what is stored each time.
 */
export function FolderTargetsDialog(props: {
  item: OverviewItem;
  onSaved(): void;
  onClose(): void;
  /**
   * Sends the settings in place of the folder's route (a container's goes by its name). It then also asks the question
   * about a first upload itself, so the dialog does not.
   */
  save?(settings: { targetIds: string[]; retention: Retention | null }): Promise<void>;
}): React.JSX.Element {
  const { item } = props;
  const kind = kindOfItem(item);
  const texts = t.overview.folderDialog;
  const { refresh } = useSession();
  const formId = useId();
  const prefix = useId();
  const groupName = useId();
  const targetsHeading = useId();
  const retentionHeading = useId();
  const atLeastOneId = useId();
  const query = useQuery({ queryKey: ['targets'], queryFn: getTargets, refetchOnWindowFocus: false });
  const targets = query.data;
  /** The ids ticked; the stored ones to begin with. */
  const [ticked, setTicked] = useState<string[]>(item.targetIds);
  const [own, setOwn] = useState(item.retention !== null);
  const [values, setValues] = useState<RetentionValues | null>(item.retention === null ? null : valuesOf(item.retention));
  const [refused, setRefused] = useState(false);
  const [asking, setAsking] = useState<{ questions: Question[]; answered: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const errorRef = useRef<HTMLParagraphElement>(null);

  // A failed save stands below the parts: into view, or the owner sees only the button unlock.
  useEffect(() => {
    if (error !== null) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);

  if (targets === undefined) {
    return (
      <Dialog
        title={texts.title(item.name)}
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
            <p className="ov-error">{errorText(failureCode(query.error), failureRetry(query.error))}</p>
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

  const single = targets.length === 1;
  // The targets in the order of the settings; a stored id the list no longer holds is not ticked. The only target is
  // ticked, as in „Sichern in“: there is no box to tick it with, and a folder may tick none since the update.
  const tickedTargets = single ? targets : targets.filter((target) => ticked.includes(target.id));
  const noneTicked = tickedTargets.length === 0 && targets.length > 0;
  const copyLines = copyLinesOf(item, tickedTargets);

  /** What the first ticked target keeps of this kind. */
  const firstNumbers: Numbers | null = tickedTargets[0] === undefined ? null : numbersOf(tickedTargets[0], kind);
  /** What the fields show: the typed numbers, else the first ticked target's (the item's own while it has them). */
  const shown: RetentionValues = values ?? valuesOf(firstNumbers ?? item.retention ?? { daily: 7, weekly: 4, monthly: 12 });
  const found = own ? retentionErrors(shown) : {};
  const shownErrors = refused ? found : {};
  const numbersOfTargets = tickedTargets.map((target) => ({ name: target.name, numbers: numbersOf(target, kind) }));
  const targetsDiffer = numbersOfTargets.some((entry) => !sameNumbers(entry.numbers, numbersOfTargets[0]!.numbers));

  function change(patch: () => void): void {
    patch();
    setAsking(null);
    setError(null);
  }

  function tick(id: string, on: boolean): void {
    change(() => setTicked((previous) => (on ? [...previous, id] : previous.filter((other) => other !== id))));
  }

  function chooseOwn(next: boolean): void {
    change(() => {
      setOwn(next);
      // The fields begin with the numbers of the first ticked target, as long as nothing was typed.
      if (next && values === null) setValues(valuesOf(firstNumbers ?? { daily: 7, weekly: 4, monthly: 12 }));
    });
  }

  function questionsFor(): Question[] {
    const questions: Question[] = [];
    const nowIds = tickedTargets.map((target) => target.id);
    const dropped = item.pairs.filter((pair) => !nowIds.includes(pair.targetId) && pair.lastSuccessAt !== null);
    if (dropped.length > 0) {
      questions.push({ key: 'dropped', paragraphs: [texts.confirmDropped(item.name, dropped.map((pair) => pair.targetName).join(', '))] });
    }
    // A former target that comes back holds states of the folder: the pair goes on from its last one, no first upload.
    const former = new Set(item.formerTargets.map((entry) => entry.targetId));
    const added = tickedTargets.filter(
      (target) => target.takesUploadLimit && !item.targetIds.includes(target.id) && !former.has(target.id),
    );
    if (props.save === undefined && added.length > 0) {
      questions.push({ key: 'upload', paragraphs: [...added.map((target) => uploadQuestion(item, target)), texts.firstBackupWhen] });
    }
    // Where the folder keeps states now and after: the number that counts is its own, else the target's.
    const after: Numbers | null = own ? numbersFrom(shown) : null;
    const smaller = tickedTargets.filter((target) => {
      if (!item.targetIds.includes(target.id)) return false;
      const before = item.retention ?? numbersOf(target, kind);
      const next = after ?? numbersOf(target, kind);
      return KEYS.some((key) => next[key] < before[key]);
    });
    if (smaller.length > 0) {
      questions.push({ key: 'smaller', paragraphs: [texts.confirmSmaller(smaller.map((target) => target.name).join(', '), item.name)] });
    }
    return questions;
  }

  async function send(): Promise<void> {
    setError(null);
    setBusy(true);
    try {
      const settings = { targetIds: tickedTargets.map((target) => target.id), retention: own ? numbersFrom(shown) : null };
      await (props.save === undefined ? saveItemSettings(item.id, settings) : props.save(settings));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // A target removed meanwhile: the list without it, and the owner looks at the ticks again.
      if (failure.code === 'invalid_input' && failure.field === 'targetIds') {
        void query.refetch();
        setError(texts.targetGone);
      } else {
        setError(errorText(failure.code, failure.retryAfterSeconds));
      }
      setAsking(null);
      setBusy(false);
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      return;
    }
    props.onSaved();
    props.onClose();
  }

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (noneTicked) {
      document.getElementById(atLeastOneId)?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    if (Object.keys(found).length > 0) {
      setRefused(true);
      const field = KEYS.find((key) => (found as Record<string, string | undefined>)[key] !== undefined) ?? 'daily';
      document.getElementById(`${prefix}-retention-numbers-${field}`)?.focus();
      return;
    }
    if (asking === null) {
      const questions = questionsFor();
      if (questions.length > 0) {
        setAsking({ questions, answered: 0 });
        return;
      }
    } else if (asking.answered + 1 < asking.questions.length) {
      setAsking({ ...asking, answered: asking.answered + 1 });
      return;
    }
    await send();
  }

  const question = asking === null ? null : asking.questions[asking.answered]!;
  const hints = own
    ? tickedTargets
        .map((target) => rhythmHint(target, target.kinds[kind].effectiveSchedule, shown.daily))
        .filter((hint): hint is string => hint !== null)
    : [];

  return (
    <Dialog
      title={texts.title(item.name)}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.common.cancel}
          </button>
          {/* Locked while it sends, yet focusable, so focus stays on it. */}
          <button type="submit" form={formId} className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined}>
            {asking === null ? t.common.save : t.settings.when.confirmSave}
          </button>
        </>
      }
    >
      <form id={formId} className="ov-area-form" noValidate onSubmit={(event) => void save(event)}>
        <section className="ov-area-part" aria-labelledby={targetsHeading}>
          <h3 className="ov-area-heading" id={targetsHeading}>
            {texts.targets}
          </h3>
          {single ? (
            <p className="ov-dialog-text">{targets[0]!.name}</p>
          ) : (
            <ul className="ov-subfolders">
              {targets.map((target) => (
                <li key={target.id}>
                  <Checkbox
                    checked={ticked.includes(target.id)}
                    onChange={(on) => tick(target.id, on)}
                    label={target.name}
                    hint={rhythmOf(target, kind)}
                  />
                </li>
              ))}
            </ul>
          )}
          {copyLines.map((line) => (
            <p key={line} className="ov-hint">
              {line}
            </p>
          ))}
          {noneTicked && (
            <p id={atLeastOneId} className="ov-error ov-field-error">
              {texts.atLeastOne}
            </p>
          )}
        </section>

        <section className="ov-area-part" aria-labelledby={retentionHeading}>
          <h3 className="ov-area-heading" id={retentionHeading}>
            {texts.retention}
          </h3>
          <div role="radiogroup" aria-labelledby={retentionHeading} className="ov-choices">
            <label className="ov-choice">
              <input type="radio" className="ov-radio" name={groupName} checked={!own} onChange={() => chooseOwn(false)} />
              <span className="ov-choice-text">
                <span className="ov-choice-name">{texts.sameAsTarget}</span>
                {targetsDiffer && (
                  <span className="ov-choice-path">
                    {texts.targetNumbers(
                      numbersOfTargets
                        .map(({ name, numbers }) => `${name} ${numbers.daily}/${numbers.weekly}/${numbers.monthly}`)
                        .join(', '),
                    )}
                  </span>
                )}
              </span>
            </label>
            <label className="ov-choice">
              <input type="radio" className="ov-radio" name={groupName} checked={own} onChange={() => chooseOwn(true)} />
              <span className="ov-choice-text">
                <span className="ov-choice-name">{texts.own}</span>
              </span>
            </label>
          </div>
          {own && (
            <>
              <RetentionFields
                values={shown}
                errors={shownErrors}
                onChange={(next) => change(() => setValues(next))}
                idPrefix={`${prefix}-retention`}
              />
              <p className="ov-hint">{texts.allTargets(item.name)}</p>
              {hints.map((hint) => (
                <p key={hint} className="ov-hint">
                  {hint}
                </p>
              ))}
            </>
          )}
        </section>

        {question !== null && (
          <div className="ov-dialog-text ov-asking" role="alert">
            {question.paragraphs.map((paragraph) => (
              <p key={paragraph} className="ov-asking-text">
                {paragraph}
              </p>
            ))}
          </div>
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

/** The numbers typed, as numbers; only called for values that passed retentionErrors. */
function numbersFrom(values: RetentionValues): Numbers {
  return { daily: Number(values.daily), weekly: Number(values.weekly), monthly: Number(values.monthly) };
}

function failureCode(caught: unknown): ApiFailure['code'] {
  return caught instanceof ApiFailure ? caught.code : 'unknown';
}

function failureRetry(caught: unknown): number | undefined {
  return caught instanceof ApiFailure ? caught.retryAfterSeconds : undefined;
}
