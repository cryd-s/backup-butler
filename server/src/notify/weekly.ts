import { SPACE_FRESH_MS, WEEKLY_CATCH_UP_MS, WEEKLY_DAY, WEEKLY_HOUR } from '../limits.ts';
import { readHidden } from '../store/hidden-entries.ts';
import type { ItemStore } from '../store/items.ts';
import type { NotifyStore } from '../store/notify.ts';
import type { PairStore } from '../store/pairs.ts';
import type { RunStore } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { TargetStore } from '../store/targets.ts';
import type { StatusSource } from '../status/view.ts';
import { compose as realCompose, type Compose, type WeeklyTarget } from './compose.ts';
import { languageOf } from '../language.ts';
import type { WeekCounts } from './texts.ts';

// The weekly overview (Design 8.5): Monday at 08:00 local time of the server, to every switched-on channel with
// „Wochenübersicht", about the 7 days up to that time. After a start it comes when that Monday 08:00 is less than
// WEEKLY_CATCH_UP_MS ago, else not this week. The settings key notify_weekly_last keeps it from coming twice.

/** 'YYYY-MM-DD' (local) of the Monday last sent. */
export const WEEKLY_SETTING = 'notify_weekly_last';

export interface WeeklyDeps {
  status: StatusSource;
  store: Pick<NotifyStore, 'channels' | 'enqueue'>;
  runs: Pick<RunStore, 'finishedBetween'>;
  items: Pick<ItemStore, 'list'>;
  /** `check`: „geprüft am" (Etappe 7, its Design 4.9). */
  targets: Pick<TargetStore, 'list' | 'check'>;
  pairs: Pick<PairStore, 'ofTarget'>;
  settings: Pick<SettingsStore, 'get' | 'set'>;
  serverName: string;
  /** The real composer unless a test gives another. */
  compose?: Pick<Compose, 'weekly'>;
  /** When the next backup is due; without it „Kein Backup geplant.". */
  nextBackupAt?: (now: Date) => Promise<string | null>;
}

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** The newest Monday WEEKLY_HOUR:00 (local time) that is not after `now`. */
export function weeklySlot(now: Date): Date {
  const back = (now.getDay() - WEEKLY_DAY + 7) % 7;
  const slot = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, WEEKLY_HOUR, 0, 0, 0);
  return slot.getTime() > now.getTime()
    ? new Date(slot.getFullYear(), slot.getMonth(), slot.getDate() - 7, WEEKLY_HOUR, 0, 0, 0)
    : slot;
}

/**
 * Sends the weekly overview when it is due and was not sent for this Monday; the number of messages put into the outbox.
 * The slot counts as done once the messages are in the outbox, or at once when no channel wants it; a reading of the
 * state that fails (it rejects) leaves it open for the next tick.
 */
export async function sendWeeklyIfDue(deps: WeeklyDeps, now: Date): Promise<number> {
  const slot = weeklySlot(now);
  if (now.getTime() - slot.getTime() >= WEEKLY_CATCH_UP_MS) return 0;
  const key = localDate(slot);
  if (deps.settings.get(WEEKLY_SETTING) === key) return 0;
  const channels = deps.store.channels().filter((channel) => channel.choices.enabled && channel.choices.weekly);
  if (channels.length === 0) {
    deps.settings.set(WEEKLY_SETTING, key);
    return 0;
  }

  const view = await deps.status.get(now);
  // The 7 calendar days before the slot, in local time (a change of the clock in between changes nothing).
  const from = new Date(slot.getFullYear(), slot.getMonth(), slot.getDate() - 7, WEEKLY_HOUR, 0, 0, 0);
  const runs = deps.runs.finishedBetween('backup', from.toISOString(), slot.toISOString());
  const counts: WeekCounts = { ok: 0, warning: 0, error: 0, cancelled: 0, interrupted: 0, newBytes: 0 };
  for (const run of runs) {
    if (run.result !== null) counts[run.result] += 1;
    counts.newBytes += run.newBytes;
  }
  const targets: WeeklyTarget[] = deps.targets.list().map((target) => {
    const last = deps.pairs.ofTarget(target.id)
      .map((pair) => pair.lastSuccessAt)
      .filter((at): at is string => at !== null)
      .sort()
      .at(-1) ?? null;
    // Space older than SPACE_FRESH_MS counts as unknown, as in the state (Design 5.3).
    const checked = target.checkedAt === null ? Number.NaN : Date.parse(target.checkedAt);
    const fresh = !Number.isNaN(checked) && now.getTime() - checked < SPACE_FRESH_MS;
    // Etappe 7: the beginning of the last complete round of checking, as TargetCheckView.lastCompleteAt; null without one.
    const row = deps.targets.check(target.id);
    const checkedAt = row?.lastCompleteAt ?? null;
    const said = { name: target.name, last, freeBytes: fresh ? target.freeBytes : null, totalBytes: fresh ? target.totalBytes : null, checkedAt };
    // Review A2, Minor 3: a damage found says so in the line, whatever round was complete before.
    return row?.result === 'damaged' ? { ...said, damaged: true } : said;
  });
  // „x von y eingeschaltet": a container or VM the owner hid (it is off) is not one of the y.
  const hiddenContainers = new Set(readHidden(deps.settings, 'docker'));
  const hiddenVms = new Set(readHidden(deps.settings, 'vms'));
  const items = deps.items.list().filter((item) => !(
    (item.kind === 'docker' && hiddenContainers.has(item.ref)) || (item.kind === 'vms' && hiddenVms.has(item.ref))
  ) || item.enabled);
  const message = (deps.compose ?? realCompose).weekly({
    lang: languageOf(deps.settings), server: deps.serverName, now, slot, health: view.health, open: view.reasons.filter((reason) => reason.notify),
    runs: runs.length, counts, targets, enabled: items.filter((item) => item.enabled).length, items: items.length,
    next: deps.nextBackupAt === undefined ? null : await deps.nextBackupAt(now),
  });
  const at = now.toISOString();
  for (const channel of channels) deps.store.enqueue({ channel: channel.kind, kind: 'weekly', ...message }, at);
  deps.settings.set(WEEKLY_SETTING, key);
  return channels.length;
}
