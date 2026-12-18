import type { OverviewPair, Schedule } from '../api-types.ts';
import { isFirstUpload, remainingSeconds, uploadStalled } from '../runs/first-upload.ts';
import { nextDue } from '../schedule/next.ts';
import type { PairState } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';

// What the overview says of one pair of folder and target (Spec 2.4, „Zustand und Statuskasten").

const DAY_MS = 86_400_000;
/** What a backup may be late before it counts as overdue. */
const SLACK_MS = 12 * 3_600_000;

type PairTarget = Pick<Target, 'id' | 'name' | 'kind' | 'uploadLimitMbit' | 'nextDueAt' | 'missedAt'>;

/**
 * Abstand zweier Fälligkeiten + 12 h: täglich 36 h, Wochentage größter Abstand (ein Tag: 7 d), everyDays days × 24 h,
 * monatlich 31 d; manual null.
 */
export function overdueAfterMs(schedule: Schedule): number | null {
  switch (schedule.kind) {
    case 'manual':
      return null;
    case 'daily':
      return DAY_MS + SLACK_MS;
    case 'everyDays':
      return schedule.days * DAY_MS + SLACK_MS;
    case 'monthly':
      return 31 * DAY_MS + SLACK_MS;
    case 'weekdays': {
      const days = [...new Set(schedule.weekdays)].sort((a, b) => a - b);
      // The gap after the last chosen day wraps round the week; one day alone gives 7.
      let widest = 0;
      for (const [index, day] of days.entries()) {
        const next = days[index + 1] ?? days[0]! + 7;
        widest = Math.max(widest, next - day);
      }
      return widest * DAY_MS + SLACK_MS;
    }
  }
}

/**
 * The next due time of a target as the overview shows it: the stored one, else the one worked out, never before `now`;
 * null for a schedule that is manual or damaged.
 */
export function dueOf(target: Pick<Target, 'nextDueAt'>, schedule: Schedule | null, now: Date): string | null {
  if (schedule === null || schedule.kind === 'manual') return null;
  const stored = target.nextDueAt === null ? Number.NaN : Date.parse(target.nextDueAt);
  const due = Number.isNaN(stored) ? nextDue(schedule, now) : new Date(stored);
  if (due === null) return null;
  return (due.getTime() < now.getTime() ? now : due).toISOString();
}

/**
 * The first due time after the target was ticked (Design 5.1): from it a pair that was never tried counts the days of
 * „noch nie", once 12 hours of slack are past. null for a rhythm by hand or a damaged one, and without a time of the tick.
 */
export function neverSince(schedule: Schedule | null, tickedAt: string | null): Date | null {
  if (schedule === null || schedule.kind === 'manual' || tickedAt === null) return null;
  const ticked = Date.parse(tickedAt);
  return Number.isNaN(ticked) ? null : nextDue(schedule, new Date(ticked));
}

/**
 * The state of a pair in this order, after a USB-Platte that a run by schedule found missing (usb_missing, also before a
 * first backup), which only a failed backup goes before: no pair or no attempt → never once the first due time after the
 * tick is past by more than the slack, else waiting; a first upload whose last attempt failed → failed; stalled; begun and
 * not at work → paused, else first_upload; a failed backup; a success older than the rhythm allows → overdue; unreadable
 * files; another warning of the last backup → warning; else ok. `schedule` is the effective rhythm of the target (null:
 * damaged); `working`: a run works on this pair right now; `tickedAt`: when the entry ticked the target or was switched
 * on (Item.tickedAt; null: unknown, then never „noch nie"). Where the state came from (`copiedFrom`) is not known here:
 * the overview adds it.
 */
export function pairView(
  pair: PairState | null, target: PairTarget, schedule: Schedule | null, now: Date, working = false, tickedAt: string | null = null,
): Omit<OverviewPair, 'copiedFrom'> {
  const first = isFirstUpload(target, pair);
  const upload = pair !== null && first && pair.upload !== null
    ? {
        doneBytes: pair.upload.doneBytes,
        totalBytes: pair.upload.totalBytes,
        remainingSeconds: remainingSeconds(pair.upload, target.uploadLimitMbit),
        uploadLimitMbit: target.uploadLimitMbit,
      }
    : null;
  const allowed = schedule === null ? null : overdueAfterMs(schedule);
  const age = pair?.lastSuccessAt == null ? null : now.getTime() - Date.parse(pair.lastSuccessAt);
  const overdue = allowed !== null && age !== null && age > allowed;

  // A USB-Platte whose run by schedule found it missing: yellow until a run reaches it again (Spec, part 4, H7).
  const missed = target.kind === 'usb' && target.missedAt !== null;

  // Never tried, and the first due time after the tick is past by more than the slack (Design 5.1).
  const firstDue = neverSince(schedule, tickedAt);
  const never = firstDue !== null && now.getTime() > firstDue.getTime() + SLACK_MS;

  let state: OverviewPair['state'];
  if (pair === null || (pair.lastResult === null && pair.upload === null)) state = missed ? 'usb_missing' : never ? 'never' : 'waiting';
  else if (first && pair.lastResult === 'error') state = 'failed';
  else if (first && uploadStalled(pair, now)) state = 'first_upload_stalled';
  else if (first && pair.upload !== null) state = working ? 'first_upload' : 'first_upload_paused';
  else if (pair.lastResult === 'error') state = 'failed';
  else if (missed) state = 'usb_missing';
  else if (overdue) state = 'overdue';
  else if (pair.lastWarning === 'unreadable') state = 'unreadable';
  // Any other warning of the last backup (a VM without snapshots, old states held, Design 5.4).
  else if (pair.lastResult === 'warning') state = 'warning';
  else state = 'ok';

  return {
    targetId: target.id,
    targetName: target.name,
    kind: target.kind,
    state,
    lastSuccessAt: pair?.lastSuccessAt ?? null,
    nextDueAt: dueOf(target, schedule, now),
    overdueDays: state === 'overdue' && age !== null ? Math.floor(age / DAY_MS) : null,
    upload,
  };
}
