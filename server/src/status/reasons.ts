import type { AreaKind, Health, RunStep, StatusReason } from '../api-types.ts';
import {
  ALMOST_FULL_BELOW, ALMOST_FULL_CLEAR, NOTIFY_FAILING_WARN_MS, SPACE_FRESH_MS, TARGET_RECHECK_MS,
  APP_SETTINGS_FAILING_AFTER, CHECK_OVERDUE_MS, PRUNE_FAILING_AFTER,
} from '../limits.ts';
import { dayNumber } from '../schedule/next.ts';
import type { Target, TargetCheckRow } from '../store/targets.ts';
import type { TrialResult } from '../store/trials.ts';
import type { EntryFacts, StatusFacts } from './facts.ts';
import { keyOf, REASONS, type StatusView } from './view.ts';

// What is wrong, decided in one place (Design 2, 3): pure, without input or output. Every rule of the table 3.2 is a
// function of its own here; reasonsOf gathers and ranks them, healthOf gives the head line (2.3), pendingOf and
// idleNoteOf the lines below it.

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A reason without what REASONS and keyOf give it. */
type Body = DistributiveOmit<StatusReason, 'key' | 'level' | 'notify'>;

/** The reason with its key (Design 7.3) from its own ids, and its level and notify from REASONS. */
function reason(body: Body): StatusReason {
  const { level, notify } = REASONS[body.code];
  const key = keyOf(body.code, {
    itemId: 'itemId' in body ? body.itemId : undefined,
    targetId: 'targetId' in body ? body.targetId : undefined,
    channel: 'channel' in body ? body.channel : undefined,
  });
  return { ...body, key, level, notify } as StatusReason;
}

/** The local calendar day of `time` (the process's zone, TZ) as a running number, safe across daylight saving. */
function localDayOf(time: Date): number {
  return dayNumber(time.getFullYear(), time.getMonth(), time.getDate());
}

/** Whole days of the calendar of the server from `since` to `now` (0: today, 1: yesterday, Design 3.1); never below 0. */
export function calendarDaysSince(since: string | Date, now: Date): number {
  const from = typeof since === 'string' ? new Date(since) : since;
  if (Number.isNaN(from.getTime())) return 0;
  return Math.max(0, localDayOf(now) - localDayOf(from));
}

const time = (iso: string | null): number => (iso === null ? Number.NaN : Date.parse(iso));

/** The switched-on entries. */
const onOf = (facts: StatusFacts): EntryFacts[] => facts.entries.filter((entry) => entry.enabled);

/** The targets a switched-on entry ticks (those the store holds), in the order of the runs: only they are reasons. */
function usedTargets(facts: StatusFacts): Target[] {
  const ticked = new Set(onOf(facts).flatMap((entry) => entry.parts.pairs.map((pair) => pair.targetId)));
  return facts.targets.filter((target) => ticked.has(target.id));
}

/** 1 to 3: a VM restored incompletely, a container or a VM that did not start again; switched on or not (the app holds it). */
function unitErrors(facts: StatusFacts): StatusReason[] {
  const out: StatusReason[] = [];
  for (const { item, container, vm } of facts.entries) {
    if (vm?.restoreIncompleteAt != null) out.push(reason({ code: 'vm_restore_incomplete', itemId: item.id, name: item.name }));
    if (container?.startFailedAt != null) out.push(reason({ code: 'container_start_failed', itemId: item.id, name: item.name }));
    if (vm?.startFailedAt != null) out.push(reason({ code: 'vm_start_failed', itemId: item.id, name: item.name }));
  }
  return out;
}

/** 4: a sign-in at Microsoft or Google that expired, of a target a switched-on entry ticks. */
function signinReasons(targets: Target[]): StatusReason[] {
  return targets.filter((target) => target.signin === 'expired').map((target) => reason({
    code: 'signin_expired', targetId: target.id, target: target.name, targetKind: target.kind === 'gdrive' ? 'gdrive' : 'onedrive',
  }));
}

/**
 * 5 and 6 (Design 5.2): the target refused the app at its last check (at once), or two checks at least 30 minutes apart
 * did not reach it, and never for a USB-Platte or a NAS or PC (5.2a). Ends with the next check that reaches it, or a run
 * that writes to it (both clear the columns).
 */
export function reachReasonOf(target: Target, now: Date): StatusReason | null {
  const problem = target.reachProblem;
  if (problem === 'auth' || problem === 's3' || problem === 'host_key') {
    return reason({ code: 'target_refused', targetId: target.id, target: target.name, why: problem });
  }
  if (problem !== 'unreachable' || target.kind === 'usb' || target.kind === 'nas') return null;
  const since = time(target.unreachableSince);
  const last = time(target.lastCheckAt);
  if (target.unreachableChecks < 2 || Number.isNaN(since) || Number.isNaN(last) || last - since < TARGET_RECHECK_MS) return null;
  return reason({ code: 'target_unreachable', targetId: target.id, target: target.name, days: calendarDaysSince(target.unreachableSince!, now) });
}

/**
 * 15 (Design 5.3): less than 10 % free, read within the last 8 days; one that stood (status_seen) stays until 11 % or
 * more are free. Never for S3, never without both numbers.
 */
export function almostFullOf(target: Target, seen: ReadonlySet<string> | null, now: Date): StatusReason | null {
  const { freeBytes, totalBytes } = target;
  if (target.kind === 's3' || freeBytes === null || totalBytes === null || totalBytes <= 0) return null;
  const checked = time(target.checkedAt);
  if (Number.isNaN(checked) || now.getTime() - checked >= SPACE_FRESH_MS) return null;
  const body: Body = { code: 'almost_full', targetId: target.id, target: target.name, freeBytes, totalBytes };
  const stood = seen?.has(keyOf('almost_full', { targetId: target.id })) === true;
  const below = freeBytes < (stood ? ALMOST_FULL_CLEAR : ALMOST_FULL_BELOW) * totalBytes;
  return below ? reason(body) : null;
}

/**
 * The ids of the targets another server took over (Etappe 7, P6; review A2, Important 2): this app writes nothing there,
 * so their pairs raise no reason (overdue, never_backed_up, failed and the like); target_taken_over stands for them.
 */
function takenOverIds(facts: StatusFacts): ReadonlySet<string> {
  return new Set(facts.targets.filter((target) => target.takenOverAt !== null).map((target) => target.id));
}

/** 7, 12, 13, 14, 21: what the pairs of the switched-on entries say, each pair with its own reason; none of `skipped`. */
function pairReasons(on: EntryFacts[], skipped: ReadonlySet<string>): StatusReason[] {
  const out: StatusReason[] = [];
  for (const { item, parts, copies } of on) {
    for (const pair of parts.pairs) {
      if (skipped.has(pair.targetId)) continue;
      const named = { itemId: item.id, item: item.name, targetId: pair.targetId, target: pair.targetName };
      const copy = copies.has(pair.targetId);
      switch (pair.state) {
        case 'failed':
          out.push(reason({ code: 'failed', ...named, copy }));
          break;
        case 'never':
          out.push(reason({ code: 'never_backed_up', ...named, days: parts.neverDays.get(pair.targetId) ?? 0 }));
          break;
        case 'overdue':
          out.push(reason({ code: 'overdue', ...named, days: pair.overdueDays ?? 0 }));
          break;
        case 'first_upload_stalled':
          out.push(reason({
            code: 'upload_stalled', ...named, days: parts.stalledDays.get(pair.targetId) ?? 0, copy, vm: item.kind === 'vms',
          }));
          break;
        case 'warning':
          out.push(reason({ code: 'pair_warning', ...named }));
          break;
        default:
          break;
      }
    }
  }
  return out;
}

/** 11: a USB-Platte a run by schedule found missing, once per disk, with the days since it was first missed; none of `skipped`. */
function usbReasons(on: EntryFacts[], targets: Target[], skipped: ReadonlySet<string>): StatusReason[] {
  const days = new Map<string, number>();
  for (const { parts } of on) {
    for (const pair of parts.pairs) {
      if (pair.state !== 'usb_missing' || skipped.has(pair.targetId)) continue;
      days.set(pair.targetId, Math.max(days.get(pair.targetId) ?? 0, parts.missedDays.get(pair.targetId) ?? 0));
    }
  }
  return targets.filter((target) => days.has(target.id))
    .map((target) => reason({ code: 'usb_missing', targetId: target.id, target: target.name, days: days.get(target.id)! }));
}

/** 8, 9, 16, 17, 23, 24: Docker and libvirt, and the switched-on containers and VMs that are gone or paused. */
function unitWarnings(facts: StatusFacts, on: EntryFacts[]): StatusReason[] {
  const out: StatusReason[] = [];
  // Docker or libvirt does not answer or is not usable: nothing of a switched-on container or VM is backed up.
  if (facts.dockerAccess !== null && facts.dockerAccess !== 'ok' && on.some((entry) => entry.container !== null)) {
    out.push(reason({ code: 'docker_unreachable' }));
  }
  if (facts.vmAccess !== null && facts.vmAccess !== 'ok' && on.some((entry) => entry.vm !== null)) {
    out.push(reason({ code: 'libvirt_unreachable' }));
  }
  for (const { item, container, vm } of on) {
    if (container?.state === 'gone') out.push(reason({ code: 'container_gone', itemId: item.id, name: item.name }));
    if (container?.state === 'paused') out.push(reason({ code: 'container_paused', itemId: item.id, name: item.name }));
    if (vm?.state === 'gone') out.push(reason({ code: 'vm_gone', itemId: item.id, name: item.name }));
    if (vm?.state === 'paused' || vm?.state === 'suspended') out.push(reason({ code: 'vm_paused', itemId: item.id, name: item.name }));
  }
  return out;
}

/**
 * 18 to 20, each entry with its name (ZD9): the folder is not found; its old states are held because it shrank; the last
 * backup could not read every file (while the hold stands, shrunk says it, as the row of the entry does; a pair of a
 * target in `skipped` does not count).
 */
function itemWarnings(on: EntryFacts[], skipped: ReadonlySet<string>): StatusReason[] {
  const out: StatusReason[] = [];
  for (const { item, parts, folder } of on) {
    const named = { itemId: item.id, item: item.name };
    if (folder?.kind === 'missing') out.push(reason({ code: 'source_missing', ...named }));
    if (parts.source.holdBytes !== null) out.push(reason({ code: 'shrunk', ...named }));
    else if (parts.pairs.some((pair) => pair.state === 'unreadable' && !skipped.has(pair.targetId))) {
      out.push(reason({ code: 'unreadable', ...named }));
    }
    // Etappe 21: the last backup stands out beside the ones before it, in each target by itself.
    for (const pair of parts.pairs) {
      const odd = skipped.has(pair.targetId) ? undefined : parts.odd?.get(pair.targetId);
      if (odd === undefined) continue;
      const where = { ...named, targetId: pair.targetId, target: pair.targetName };
      out.push(odd.kind === 'grown'
        ? reason({ code: 'grown', ...where, newBytes: odd.newBytes, usualBytes: odd.usualBytes })
        : reason({ code: 'slow', ...where, times: odd.times }));
    }
  }
  return out;
}

/**
 * Etappe 7 (its Design 4.9, PD29): a single failed save of the settings and an unfinished check are no warning of the run;
 * what stays, app_settings_failing and check_overdue tell. check_states_missing counts, as prune_states_missing does.
 */
const NOT_A_RUN_WARNING: ReadonlySet<RunStep['code']> = new Set<RunStep['code']>([
  'interrupted', 'cancelled', 'app_settings_failed', 'check_incomplete', 'check_paused', 'check_deferred',
  'trial_incomplete',
]);

/**
 * 22 (Design 5.4, N5): the newest finished backup run has a warning that concerns no entry, other than interrupted and
 * cancelled (what the owner did himself is not reported, ZD40) and the steps of NOT_A_RUN_WARNING, the clean-up, for
 * one. Ends with the next finished backup run, whatever its scope (ZD8).
 */
function runWarningOf(facts: StatusFacts): StatusReason | null {
  const run = facts.newestBackup;
  if (run === null || run.finishedAt === null) return null;
  const warned = run.steps.some((step) =>
    step.level === 'warning' && step.itemName === null && !NOT_A_RUN_WARNING.has(step.code));
  return warned ? reason({ code: 'run_warning', runId: run.id, at: run.finishedAt }) : null;
}

/** 25 (Design 9.5): a switched-on channel that gave a message up and has delivered none for more than 24 hours. */
function notifyReasons(facts: StatusFacts, now: Date): StatusReason[] {
  return (facts.channels ?? []).flatMap((channel) => {
    const since = time(channel.failingSince);
    if (!channel.choices.enabled || Number.isNaN(since) || now.getTime() - since <= NOTIFY_FAILING_WARN_MS) return [];
    return [reason({ code: 'notify_failing', channel: channel.kind, days: calendarDaysSince(channel.failingSince!, now) })];
  });
}

/**
 * Etappe 7, Design 4.9: the last complete round of checking (without one: the making of the row) lies more than
 * CHECK_OVERDUE_MS back. A round begun does not end it. A time that cannot be read, or one after `now` (a clock set
 * back), claims nothing.
 */
export function checkOverdue(row: TargetCheckRow, now: Date): boolean {
  const since = now.getTime() - Date.parse(row.lastCompleteAt ?? row.createdAt);
  return Number.isFinite(since) && since > CHECK_OVERDUE_MS;
}

/**
 * Etappe 7, Design 2.7: another server still writes into the target, and the owner has not confirmed it (other_writer_ack
 * empty, older than other_writer_at, or no time), compared as times as GET /api/targets does.
 */
export function otherWriterStands(target: Target): boolean {
  const at = target.otherWriterAt;
  if (at === null) return false;
  const acked = time(target.otherWriterAck);
  return Number.isNaN(acked) || Date.parse(at) > acked;
}

/**
 * Etappe 7, Design 4.9, of one target (its key holds only its code and the target: no time, count or day in it, so it
 * stays one reason however often the runs find it again):
 * - 7 target_taken_over: taken_over_at set; ends with „Hier weiter sichern" or the removal of the target.
 * - 11 check_failed: the result of the checks is damaged (it stays so while each fitting run finds the damage again);
 *   ends with a check in order, or the removal. `days` since the last finding.
 * - 12 other_writer: otherWriterStands; ends with „Der alte Server ist aus".
 * - 25 prune_failing: PRUNE_FAILING_AFTER clean-ups in a row failed; ends with one that succeeds.
 * - 26 app_settings_failing: APP_SETTINGS_FAILING_AFTER saves in a row failed; ends with one that succeeds.
 * - 30 check_overdue: checkOverdue, and neither check_failed nor target_taken_over for the target (this app checks no
 *   target another server took over, and refuses „Jetzt prüfen" there); ends with a complete round.
 */
export function careReasonsOf(target: Target, row: TargetCheckRow | null, now: Date, trial: TrialResult | null = null): StatusReason[] {
  const named = { targetId: target.id, target: target.name };
  const since = (at: string | null): number => (at === null ? 0 : calendarDaysSince(at, now));
  const out: StatusReason[] = [];
  if (target.takenOverAt !== null) out.push(reason({ code: 'target_taken_over', ...named, at: target.takenOverAt }));
  const damaged = row?.result === 'damaged';
  if (damaged) out.push(reason({ code: 'check_failed', ...named, days: since(row.resultAt) }));
  // Etappe 21: ends with a trial that brings everything back. A damaged target says it already.
  if (trial?.ok === false && !damaged) out.push(reason({ code: 'trial_failed', ...named, days: since(trial.at) }));
  if (otherWriterStands(target)) out.push(reason({ code: 'other_writer', ...named, at: target.otherWriterAt! }));
  if (target.pruneFailures >= PRUNE_FAILING_AFTER) out.push(reason({ code: 'prune_failing', ...named, days: since(target.pruneFailedSince) }));
  if (target.appSettingsFailures >= APP_SETTINGS_FAILING_AFTER) {
    out.push(reason({ code: 'app_settings_failing', ...named, days: since(target.appSettingsFailedSince) }));
  }
  if (row !== null && !damaged && target.takenOverAt === null && checkOverdue(row, now)) {
    out.push(reason({ code: 'check_overdue', ...named, days: since(row.lastCompleteAt ?? row.createdAt) }));
  }
  return out;
}

/** Something was stored (a success in any target, a known size) or a first upload was begun; with none on, of any entry. */
function everStored(facts: StatusFacts): boolean {
  const on = onOf(facts);
  if (on.length === 0) return facts.entries.some(({ parts }) => parts.stored);
  return on.some(({ parts }) => parts.stored || parts.pairs.some((pair) => pair.upload !== null));
}

/** The areas that have a switched-on entry, in the order of the areas. */
function areasOn(on: EntryFacts[]): AreaKind[] {
  return (['folders', 'docker', 'vms'] as const).filter((kind) => on.some((entry) => entry.item.kind === kind));
}

/**
 * 27 to 30, what the owner set himself: nothing switched on though something was stored; before anything was stored,
 * no target set up, or none ticked by a switched-on entry; else each switched-on entry that ticks no target.
 */
function setupReasons(facts: StatusFacts): StatusReason[] {
  const on = onOf(facts);
  if (on.length === 0) return everStored(facts) ? [reason({ code: 'nothing_on' })] : [];
  const stored = everStored(facts);
  if (!stored && facts.targets.length === 0) return [reason({ code: 'setup_no_target', areas: areasOn(on) })];
  if (!stored && on.every(({ parts }) => parts.pairs.length === 0)) return [reason({ code: 'setup_none_ticked', areas: areasOn(on) })];
  return on.filter(({ parts }) => parts.pairs.length === 0)
    .map(({ item }) => reason({ code: 'no_target', itemId: item.id, item: item.name }));
}

const collator = new Intl.Collator('de');

/** The name a reason is ordered by within its code: the entry's, else the target's, else the channel. */
function nameOf(r: StatusReason): [string, string] {
  const first = 'item' in r ? r.item : 'name' in r ? r.name : 'target' in r ? r.target : 'channel' in r ? r.channel : '';
  return [first, 'item' in r && 'target' in r ? r.target : ''];
}

/** Design 3.2: by rank; within a code more days first, then the name in German order. */
function compareReasons(a: StatusReason, b: StatusReason): number {
  const rank = REASONS[a.code].rank - REASONS[b.code].rank;
  if (rank !== 0) return rank;
  const days = ('days' in b ? b.days : 0) - ('days' in a ? a.days : 0);
  if (days !== 0) return days;
  const [a1, a2] = nameOf(a);
  const [b1, b2] = nameOf(b);
  return collator.compare(a1, b1) || collator.compare(a2, b2);
}

/** Every reason of Design 3.2, ranked; a note only while there is no error and no warning. */
export function reasonsOf(facts: StatusFacts, now: Date): StatusReason[] {
  const on = onOf(facts);
  const used = usedTargets(facts);
  const takenOver = takenOverIds(facts);
  const all = [
    ...unitErrors(facts),
    ...signinReasons(used),
    // While the sign-in of a target is expired, that says why it is not reached: no second error for it.
    ...used.flatMap((target) => {
      const reach = reachReasonOf(target, now);
      return reach === null || (reach.code === 'target_unreachable' && target.signin === 'expired') ? [] : [reach];
    }),
    ...pairReasons(on, takenOver),
    ...usbReasons(on, used, takenOver),
    ...used.flatMap((target) => almostFullOf(target, facts.seen, now) ?? []),
    ...unitWarnings(facts, on),
    ...itemWarnings(on, takenOver),
    ...[runWarningOf(facts)].flatMap((r) => r ?? []),
    ...notifyReasons(facts, now),
    // Etappe 7: as every reason of a target, only for one a switched-on entry ticks.
    ...used.flatMap((target) => careReasonsOf(target, facts.checks?.get(target.id) ?? null, now, facts.trials?.get(target.id) ?? null)),
    ...setupReasons(facts),
  ].sort(compareReasons);
  const serious = all.some((r) => r.level !== 'note');
  return serious ? all.filter((r) => r.level !== 'note') : all;
}

/** A pair that waits for its first backup and is not overdue: never tried, or a first upload begun. */
const WAITING_STATES: ReadonlySet<string> = new Set(['waiting', 'first_upload', 'first_upload_paused']);

/**
 * Design 2.3, the first that applies: an error; idle while nothing was ever stored and no warning stands but no_target;
 * a warning; a switched-on entry with a pair that waits; else ok.
 */
export function healthOf(facts: StatusFacts, reasons: StatusReason[]): Health {
  if (reasons.some((r) => r.level === 'error')) return 'error';
  const warned = reasons.some((r) => r.level === 'warning' && r.code !== 'no_target');
  if (!everStored(facts) && !warned) return 'idle';
  if (reasons.some((r) => r.level === 'warning')) return 'warning';
  if (onOf(facts).some(({ parts }) => parts.pairs.some((pair) => WAITING_STATES.has(pair.state)))) return 'waiting';
  return 'ok';
}

/** The switched-on folders, containers and VMs with a pair that waits for its first backup and is not overdue. */
export function pendingOf(facts: StatusFacts): StatusView['pending'] {
  const pending = { folders: 0, containers: 0, vms: 0 };
  for (const { item, parts } of onOf(facts)) {
    if (!parts.pairs.some((pair) => WAITING_STATES.has(pair.state))) continue;
    if (item.kind === 'folders') pending.folders++;
    else if (item.kind === 'docker') pending.containers++;
    else pending.vms++;
  }
  return pending;
}

/** Only with idle: nothing switched on; something to set up (a setup_* reason); else ready for the first backup. */
export function idleNoteOf(facts: StatusFacts, health: Health, reasons: StatusReason[]): StatusView['idleNote'] {
  if (health !== 'idle') return null;
  if (onOf(facts).length === 0) return 'nothing_on';
  if (reasons.some((r) => r.code === 'setup_no_target' || r.code === 'setup_none_ticked')) return 'setup';
  return 'ready';
}

/** The state of the server from its facts (Design 2.1): what status.get(now) and the overview both say. */
export function statusOf(facts: StatusFacts, now: Date): StatusView {
  const reasons = reasonsOf(facts, now);
  const health = healthOf(facts, reasons);
  return { health, reasons, pending: pendingOf(facts), idleNote: idleNoteOf(facts, health, reasons) };
}
