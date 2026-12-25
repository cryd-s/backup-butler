import type { CopyDirectReason, CopyFailReason, FailureReason, NotifyFailureCode, RunKind, RunStep, Schedule } from '@api';
import { t } from './strings.ts';

const pad = (n: number) => String(n).padStart(2, '0');

/** „A“, „A und B“, „A, B und C“; empty: ''. */
export function formatList(names: readonly string[]): string {
  return t.format.list(names);
}

/** A size: „1,2 TB". Number and unit are joined by a protected space (U+00A0), so a line never breaks between them. */
export function formatBytes(bytes: number): string {
  const last = t.units.bytes.length - 1;
  let unit = 0;
  let value = bytes / 1000;
  while (unit < last && value >= 1000) {
    value /= 1000;
    unit += 1;
  }
  let rounded = Math.round(value * 10) / 10;
  if (rounded >= 1000 && unit < last) {
    rounded = 1;
    unit += 1;
  }
  const text = rounded >= 10 || Number.isInteger(rounded) ? String(Math.round(rounded)) : t.format.decimal(rounded);
  return `${text}\u00a0${t.units.bytes[unit]}`;
}

/**
 * The size of a state: as formatBytes, but with one decimal at any size („48,2 GB", „120 MB"), so that states of nearly
 * the same size can be told apart.
 */
export function formatStateSize(bytes: number): string {
  const last = t.units.bytes.length - 1;
  let unit = 0;
  let value = bytes / 1000;
  while (unit < last && value >= 1000) {
    value /= 1000;
    unit += 1;
  }
  let rounded = Math.round(value * 10) / 10;
  if (rounded >= 1000 && unit < last) {
    rounded = 1;
    unit += 1;
  }
  const text = Number.isInteger(rounded) ? String(rounded) : t.format.decimal(rounded);
  return `${text} ${t.units.bytes[unit]}`;
}

/** A share from 0 to 1 as whole percent, with a space as in formatBytes; empty when it is not known. */
export function formatPercent(value: number | null): string {
  if (value === null) return '';
  return t.format.percent(Math.round(value * 100));
}

export function formatAgo(iso: string, now: Date): string {
  const seconds = Math.floor((now.getTime() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return t.time.justNow;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t.time.minutesAgo(minutes);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t.time.hoursAgo(hours);
  return t.time.daysAgo(Math.floor(hours / 24));
}

/** Calendar day in the browser's time zone, as a day count (DST safe). */
function dayNumber(date: Date): number {
  return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
}

/**
 * A point in time: today, yesterday or tomorrow in words with the clock, else the
 * date; the year only when it is not the year of `now`.
 */
export function formatClock(iso: string, now: Date): string {
  const date = new Date(iso);
  const clock = t.format.clock(date.getHours(), date.getMinutes());
  const diff = dayNumber(date) - dayNumber(now);
  if (diff === 0) return `${t.time.today} ${clock}`;
  if (diff === -1) return `${t.time.yesterday} ${clock}`;
  if (diff === 1) return `${t.time.tomorrow} ${clock}`;
  const day = date.getFullYear() === now.getFullYear()
    ? t.format.dayMonth(date.getDate(), date.getMonth() + 1)
    : t.format.date(date.getDate(), date.getMonth() + 1, date.getFullYear());
  return `${day} ${clock}`;
}

/**
 * The time of a state, in local time. 'full': „Sa 28.11.2026 03:12". 'list': on the day of `now` „Heute 03:12", on the
 * day before „Gestern 03:12", otherwise as 'full'.
 */
export function formatStateTime(iso: string, now: Date, style: 'list' | 'full'): string {
  const date = new Date(iso);
  const clock = t.format.clock(date.getHours(), date.getMinutes());
  if (style === 'list') {
    const diff = dayNumber(date) - dayNumber(now);
    if (diff === 0) return t.time.todayAt(clock);
    if (diff === -1) return t.time.yesterdayAt(clock);
  }
  const weekday = t.time.weekdaysShort[date.getDay()] ?? '';
  return `${weekday} ${t.format.date(date.getDate(), date.getMonth() + 1, date.getFullYear())} ${clock}`;
}

/** A day in local time with the year: „12.03.2026". */
export function formatDate(iso: string): string {
  const date = new Date(iso);
  return t.format.date(date.getDate(), date.getMonth() + 1, date.getFullYear());
}

/**
 * The time of a state in the name of a new folder, as the server writes it (newFolderName): „2026-11-28 03-12", in local
 * time, without a colon.
 */
export function formatFolderStamp(iso: string): string {
  const date = new Date(iso);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}`;
}

/** The time of day with seconds, as the steps of a run show it. */
export function formatTime(iso: string): string {
  const date = new Date(iso);
  return t.format.clockSeconds(date.getHours(), date.getMinutes(), date.getSeconds());
}

/** How long a run took: „1 min 40"; every space a protected one (U+00A0), so it never breaks inside. */
export function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  if (total < 60) return `${total}\u00a0${t.units.second}`;
  if (total < 3600) return `${Math.floor(total / 60)}\u00a0${t.units.minute}\u00a0${pad(total % 60)}`;
  return `${Math.floor(total / 3600)}\u00a0${t.units.hour}\u00a0${pad(Math.floor((total % 3600) / 60))}\u00a0${t.units.minute}`;
}

/** An upload limit: "20 Mbit/s" (the unit is a symbol, as KB and GB are), joined by a protected space (U+00A0). */
export function formatMbit(mbit: number): string {
  return `${mbit}\u00a0Mbit/s`;
}

const HOUR_SECONDS = 3600;
const TWO_DAYS_SECONDS = 48 * HOUR_SECONDS;

/**
 * How long a duration is, in the words of the first upload: under an hour as such, up to 48 hours in whole hours, beyond
 * in whole days, each rounded to the nearest.
 */
function roughly(seconds: number): { under: true } | { unit: 'hours' | 'days'; n: number } {
  if (seconds < HOUR_SECONDS) return { under: true };
  if (seconds <= TWO_DAYS_SECONDS) return { unit: 'hours', n: Math.round(seconds / HOUR_SECONDS) };
  return { unit: 'days', n: Math.round(seconds / (24 * HOUR_SECONDS)) };
}

/** What is left of a first upload: "noch etwa 21 Stunden"; unknown for null. */
export function formatRemaining(seconds: number | null): string {
  if (seconds === null) return t.remaining.unknown;
  const rough = roughly(seconds);
  if ('under' in rough) return t.remaining.underAnHour;
  return rough.unit === 'hours' ? t.remaining.hours(rough.n) : t.remaining.days(rough.n);
}

/** How long a first upload takes at all, by the same rule and without "noch": "etwa 35 Stunden". */
export function formatDurationEstimate(seconds: number): string {
  const rough = roughly(seconds);
  if ('under' in rough) return t.remaining.estimateUnderAnHour;
  return rough.unit === 'hours' ? t.remaining.estimateHours(rough.n) : t.remaining.estimateDays(rough.n);
}

/** The same span without the hedge: "35 Stunden" / "35 hours"; the phrase for under an hour stays as it is. */
export function formatDurationSpan(seconds: number): string {
  const rough = roughly(seconds);
  if ('under' in rough) return t.remaining.estimateUnderAnHour;
  return rough.unit === 'hours' ? t.remaining.spanHours(rough.n) : t.remaining.spanDays(rough.n);
}

/**
 * A limit in words: below 120 s in seconds ("15 Sekunden", "1 Sekunde"), else
 * in whole minutes ("2 Minuten", "124 Minuten"). Rounded up, so it never names
 * a shorter time than the limit was.
 */
export function formatLimit(seconds: number): string {
  return seconds < 120 ? t.units.limitSeconds(Math.ceil(seconds)) : t.units.limitMinutes(Math.ceil(seconds / 60));
}

type StepData = RunStep['data'];

/** The limit a step names, in words; null when it names none that is a finite number. */
function limitOf(data: StepData): string | null {
  const seconds = data.limitSeconds;
  return typeof seconds === 'number' && Number.isFinite(seconds) ? formatLimit(seconds) : null;
}

/** The name of the target a step names; null when it names none. */
function targetOf(data: StepData): string | null {
  return typeof data.targetName === 'string' && data.targetName !== '' ? data.targetName : null;
}

/**
 * The sentence for the reason in a step's data; a reason from a newer server
 * is named by its code. A limit that ended it is named with it.
 */
function reasonText(data: StepData, kind: RunKind = 'backup'): string {
  const code = String(data.reason);
  const limit = limitOf(data);
  // A backup's stalled speaks of the backup and its next run: a restore and a deletion of states have their own words.
  if (code === 'stalled' && (kind === 'restore' || kind === 'delete_states')) {
    const texts = kind === 'restore' ? t.log.restoreRun : t.log.statesDeletion;
    return limit === null ? texts.stalledUnnamed : texts.stalled(limit);
  }
  if (code === 'target_full' && kind === 'restore') return t.log.restoreRun.targetFull;
  if (limit !== null && (code === 'timed_out' || code === 'stalled')) return t.log.limitReasons[code](limit);
  return Object.hasOwn(t.log.reasons, code) ? t.log.reasons[code as FailureReason] : code;
}

/**
 * A target that did not answer within its limit, with its name and the
 * limit in words; null when the step does not say so, or names either not.
 */
function targetTimedOut(data: StepData): { target: string; limit: string } | null {
  const limit = limitOf(data);
  const target = targetOf(data);
  if (data.reason !== 'timed_out' || limit === null || target === null) return null;
  return { target, limit };
}

/** The kinds of target that go over the internet (server/src/targets/kinds.ts). */
const INTERNET_KINDS: readonly string[] = ['storagebox', 'sftp', 'onedrive', 'gdrive', 's3'];

/** The kinds reached over the network: those over the internet and a NAS or PC in the home network, never a disk. */
const NETWORK_KINDS: readonly string[] = [...INTERNET_KINDS, 'nas'];

/** The upload limit a step names, as a number; null when it names none. */
function uploadLimitOf(data: StepData): number | null {
  return typeof data.uploadLimitMbit === 'number' && Number.isFinite(data.uploadLimitMbit) ? data.uploadLimitMbit : null;
}

/** A number of Mbit/s a step names; null for null and for anything else. */
function mbitOf(value: StepData[string] | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The step of a target that cannot be reached or did not answer. In the step of a pair the target is named before the
 * sentence, so the sentence does not name it again; a target over the internet is told "Prüf die Verbindung", not "Platte". A
 * deletion is never tried again: there the sentence says that the folder stays instead.
 */
function unreachableText(data: StepData, kind: RunKind, pair: boolean): string {
  const texts = t.log.steps;
  const late = targetTimedOut(data);
  const remote = NETWORK_KINDS.includes(String(data.targetKind));
  // A NAS or PC that cannot be reached in a run is a device in the home network; the sentence names it.
  if (data.targetKind === 'nas' && late === null && kind !== 'delete') return texts.target_unreachable_nas(String(data.targetName));
  if (remote && kind === 'delete') {
    return late === null ? texts.target_unreachable_remote_delete : texts.target_timed_out_remote_delete(late.limit);
  }
  if (late === null) return remote ? texts.target_unreachable_remote : texts.target_unreachable;
  if (remote) return texts.target_timed_out_remote(late.limit);
  if (kind === 'delete') return pair ? texts.target_timed_out_delete_pair(late.limit) : texts.target_timed_out_delete(late.target, late.limit);
  return pair ? texts.target_timed_out_pair(late.limit) : texts.target_timed_out(late.target, late.limit);
}

/** The words of a change of the upload limit; null when the step does not name the target, or no number changed. */
function limitChangedText(step: RunStep): string | null {
  const target = targetOf(step.data);
  if (target === null || step.itemName === null) return null;
  const from = mbitOf(step.data.fromMbit);
  const to = mbitOf(step.data.toMbit);
  const texts = t.log.steps;
  if (from !== null && to !== null) return texts.limit_changed(target, from, to, step.itemName);
  if (from === null && to !== null) return texts.limit_set(target, to, step.itemName);
  if (from !== null && to === null) return texts.limit_removed(target, from, step.itemName);
  return null;
}

/** How far a first upload got: "120" and "312 GB" when both are in one unit, else both with their units; the total null: an en dash. */
export function formatProgress(doneBytes: number, totalBytes: number | null): { done: string; total: string } {
  const done = formatBytes(doneBytes);
  if (totalBytes === null) return { done, total: t.overview.unknownSize };
  const total = formatBytes(totalBytes);
  // formatBytes joins number and unit with a protected space (U+00A0).
  const unit = (text: string) => text.slice(text.lastIndexOf('\u00a0') + 1);
  return { done: unit(done) === unit(total) ? done.slice(0, done.lastIndexOf('\u00a0')) : done, total };
}

/** The time of day of a point in time, without seconds: "03:00". */
export function formatTimeOfDay(iso: string): string {
  const date = new Date(iso);
  return t.format.clock(date.getHours(), date.getMinutes());
}

/** whole_restore_left_off: the container is the step's itemName (else the first of data names), the others the rest (I8). */
function leftOffText(step: RunStep): string {
  const names = String(step.data.names ?? '').split(',').map((one) => one.trim()).filter((one) => one !== '');
  const name = step.itemName !== null && step.itemName !== '' ? step.itemName : (names[0] ?? '');
  return t.log.steps.whole_restore_left_off(name, ...names.filter((one) => one !== name));
}

/**
 * The sentence of a step of a container (P19): it names the container itself, so no name and no arrow before it; null for
 * any other step. `kind` is that of its run: a restore and a recovery run say what the app did there (I4), never „gesichert“.
 */
function containerStepText(step: RunStep, kind: RunKind): string | null {
  const texts = t.log.steps;
  const words = kind === 'restore' ? texts.restoreContainer : kind === 'recovery' ? texts.recoveryContainer : texts;
  const { data } = step;
  const name = step.itemName ?? '';
  switch (step.code) {
    case 'container_stopped': return texts.container_stopped(name, Number(data.seconds));
    case 'container_killed': return texts.container_killed(name, Number(data.seconds));
    case 'container_was_off': return words.container_was_off(name);
    case 'container_started': {
      const healthy = data.healthy === 1;
      // Older lines have no seconds.
      if (typeof data.seconds === 'number') {
        return healthy ? texts.container_started_healthy_seconds(name, data.seconds) : texts.container_started_seconds(name, data.seconds);
      }
      return healthy ? texts.container_started_healthy(name) : texts.container_started(name);
    }
    case 'container_downtime': return texts.container_downtime(name, formatDuration(Number(data.seconds)));
    case 'container_not_healthy': return texts.container_not_healthy(name);
    case 'container_start_failed': return texts.container_start_failed(name);
    case 'container_stop_failed': return data.group === 1 ? words.container_stop_failed_group(name) : words.container_stop_failed(name);
    case 'container_gone': return words.container_gone(name);
    case 'container_gone_before_start': return words.container_gone_before_start(name);
    case 'container_recreated': return words.container_recreated(name);
    case 'container_paused': return words.container_paused(name);
    case 'container_started_meanwhile': return words.container_started_meanwhile(name);
    case 'container_path_missing': return texts.container_path_missing(name, String(data.path), data.group === 1);
    case 'path_not_saved': return texts.path_not_saved(name, String(data.path), String(data.reason));
    case 'template_missing': return texts.template_missing(name);
    case 'templates_not_mounted': return texts.templates_not_mounted(name);
    case 'container_meta_failed': return texts.container_meta_failed(name);
    case 'docker_unreachable': return words.docker_unreachable(name);
    case 'container_restarted_after_crash': return words.container_restarted_after_crash(name);
    case 'container_group_refused':
      return words.container_group_refused(name, data.cause === 'own' ? 'own' : data.cause === 'restore' ? 'restore' : 'paused', String(data.by));
    // The whole restore of a container (4d); the same words in a run of the kind restore and in a recovery run. `names` arrives as one joined string.
    case 'whole_restore_set_aside': return texts.whole_restore_set_aside(String(data.path), String(data.aside));
    case 'whole_restore_deleted': return texts.whole_restore_deleted(String(data.path));
    case 'whole_restore_done': return texts.whole_restore_done(name);
    case 'whole_restore_failed':
      // M8: phase 'start' is a run that touched nothing. B11: phase 'swap' (a whole VM) failed at its first replace.
      if (data.phase === 'start') return texts.whole_restore_not_begun(name);
      if (data.phase === 'swap') return texts.whole_restore_swap_failed(name);
      return texts.whole_restore_failed(String(data.path), data.phase === 'delete' ? 'delete' : data.phase === 'restore' ? 'restore' : 'rename');
    case 'whole_restore_undone': return texts.whole_restore_undone(String(data.path));
    case 'whole_restore_partial_aside': return texts.whole_restore_partial_aside(String(data.path), String(data.aside));
    case 'whole_restore_undo_failed': return texts.whole_restore_undo_failed(String(data.aside), data.gone === 1);
    case 'whole_restore_left_off': return leftOffText(step);
    case 'whole_restore_changed': {
      if (data.open !== 1) return texts.whole_restore_changed;
      // The way back at the start did not undo (M4 of the review of task 15): its sentence by `cause`; without one, task 14's.
      const cause = data.cause;
      if (cause === 'paused' || cause === 'stop' || cause === 'docker' || cause === 'own') {
        return texts.whole_restore_not_undone[cause](String(data.name), String(data.by));
      }
      return texts.whole_restore_open;
    }
    case 'whole_restore_kept_copy': return data.unknown === 1 ? texts.whole_restore_kept_copy_unknown : texts.whole_restore_kept_copy;
    case 'whole_restore_container_gone':
      return data.template === 1 ? texts.whole_restore_container_gone(name) : texts.whole_restore_container_gone_no_template(name);
    case 'template_written': return texts.template_written(name);
    case 'template_write_failed': return data.alone === 1 ? texts.template_write_failed_alone(name) : texts.template_write_failed(name);
    case 'template_kept': return texts.template_kept(name);
    case 'template_install_next': return texts.template_install_next(name);
    case 'template_not_mounted': return texts.template_not_mounted(name);
    case 'template_not_in_state': return texts.template_not_in_state(name);
    default: return null;
  }
}

/**
 * The sentence of a step of a VM (Etappe 5): it names the VM itself, so no name and no arrow before it; null for any other
 * step. In a run of the kind restore the three steps of the shutdown say „für das Zurückspielen“ (JD52), and the other
 * steps of the hold say „nicht zurückgespielt“ or „während des Zurückspielens“ (B7). `vm_disk_not_saved` names no VM, only
 * the file. A number or text a step lacks never shows as „undefined“ or „NaN“.
 */
export function vmStepText(step: RunStep, kind: RunKind): string | null {
  const texts = t.log.steps;
  const { data } = step;
  const name = step.itemName ?? '';
  const restore = kind === 'restore';
  switch (step.code) {
    case 'vm_shut_down': return restore ? texts.vm_shut_down_restore(name, countOf(data.seconds)) : texts.vm_shut_down(name, countOf(data.seconds));
    case 'vm_forced_off': return restore ? texts.vm_forced_off_restore(name, countOf(data.minutes)) : texts.vm_forced_off(name, countOf(data.minutes));
    case 'vm_shutdown_timeout': return restore ? texts.vm_shutdown_timeout_restore(name) : texts.vm_shutdown_timeout(name, countOf(data.minutes));
    case 'vm_off_after_giving_up': return texts.vm_off_after_giving_up(name);
    case 'vm_was_off': return texts.vm_was_off(name);
    case 'vm_started': return texts.vm_started(name);
    case 'vm_start_failed': return texts.vm_start_failed(name);
    case 'vm_gone': return restore ? texts.vm_gone_restore(name) : texts.vm_gone(name);
    case 'vm_gone_before_start': return restore ? texts.vm_gone_before_start_restore(name) : texts.vm_gone_before_start(name);
    case 'vm_paused': return restore ? texts.vm_paused_restore(name) : texts.vm_paused(name);
    case 'vm_suspended': return restore ? texts.vm_suspended_restore(name) : texts.vm_suspended(name);
    case 'vm_crashed': return restore ? texts.vm_crashed_restore(name) : texts.vm_crashed(name);
    case 'vm_managed_save': return texts.vm_managed_save(name);
    case 'vm_state_unknown': return restore ? texts.vm_state_unknown_restore(name) : texts.vm_state_unknown(name);
    case 'vm_transient': return texts.vm_transient(name);
    case 'vm_disk_unreadable': return texts.vm_disk_unreadable(name, textOf(data.path) ?? '');
    case 'vm_file_problem': return texts.vm_file_problem(name, textOf(data.path) ?? '', textOf(data.reason) ?? '');
    case 'vm_file_missing': return texts.vm_file_missing(name, textOf(data.path) ?? '');
    case 'vm_tpm_missing': return texts.vm_tpm_missing(name, textOf(data.places) ?? '');
    case 'vm_description_unreadable': return texts.vm_description_unreadable(name);
    case 'vm_disk_not_saved': return texts.vm_disk_not_saved(textOf(data.path) ?? '', textOf(data.reason) ?? '');
    case 'vm_no_disk': return texts.vm_no_disk(name);
    case 'vm_has_snapshots': return texts.vm_has_snapshots(name);
    case 'vm_snapshot_info_missing': return texts.vm_snapshot_info_missing(name);
    case 'vm_meta_failed': return texts.vm_meta_failed(name);
    case 'vm_started_meanwhile': return restore ? texts.vm_started_meanwhile_restore(name) : texts.vm_started_meanwhile(name);
    case 'vm_restore_incomplete': return texts.vm_restore_incomplete(name);
    case 'vm_restore_memo_unreadable': return texts.vm_restore_memo_unreadable(name);
    case 'libvirt_unreachable': return restore ? texts.libvirt_unreachable_restore(name) : texts.libvirt_unreachable(name);
    case 'vm_restarted_after_crash': return texts.vm_restarted_after_crash(name);
    case 'vm_restored': return texts.vm_restored(name, stateTimeOf(data.stateTime) ?? '');
    case 'vm_defined': return texts.vm_defined(name);
    case 'vm_restore_interrupted': return texts.vm_restore_interrupted(name, textOf(data.back) ?? '', textOf(data.notYet) ?? '');
    case 'vm_restore_tpm_failed': return texts.vm_restore_tpm_failed(name);
    case 'vm_restore_no_manifest': return texts.vm_restore_no_manifest(name);
    case 'vm_restore_left_untouched': return texts.vm_restore_left_untouched(name);
    case 'vm_restore_not_off': return texts.vm_restore_not_off(name, data.untouched === 1);
    case 'vm_restore_other_open': return texts.vm_restore_other_open(name, textOf(data.name));
    default: return null;
  }
}

/**
 * The sentence of a step of a copy to a second target (Teil 5, Design 10): it names the container or VM itself, so no name
 * and no arrow before it. The existing step limit_changed says „Kopie“ when its data has
 * `copy: 1` (CP27); cancelled, interrupted and upload_paused do too, but their sentences name nothing and so keep the name or the arrow of formatStep.
 * null for any other step. A time, number or text a step lacks never shows as „undefined“ or „NaN“; a reason from a newer
 * server is named by its code.
 */
function copyStepText(step: RunStep): string | null {
  const texts = t.log.steps;
  const { data } = step;
  const name = step.itemName ?? '';
  const source = textOf(data.sourceName) ?? '';
  const target = textOf(data.targetName) ?? '';
  switch (step.code) {
    case 'copy_done':
      return texts.copy_done(name, stateTimeOf(data.stateTime) ?? '', source, target, formatDuration(countOf(data.durationSeconds)));
    case 'copy_present': return texts.copy_present(name, target, stateTimeOf(data.stateTime) ?? '');
    case 'copy_direct':
    case 'copy_first_refused': {
      const code = String(data.reason);
      const reason = Object.hasOwn(t.log.copyDirectReasons, code)
        ? t.log.copyDirectReasons[code as CopyDirectReason]({ source, target, stateTime: stateTimeOf(data.stateTime) ?? '', by: textOf(data.by) ?? '' })
        : code;
      return step.code === 'copy_direct'
        ? texts.copy_direct(name, reason, target, data.vm === 1, code === 'source_failed')
        : texts.copy_first_refused(name, target, reason, source, data.vm === 1);
    }
    case 'copy_failed': {
      const code = String(data.reason);
      const limit = limitOf(data);
      const reason = limit !== null && (code === 'timed_out' || code === 'stalled')
        ? t.log.copyLimitReasons[code](target, limit)
        : Object.hasOwn(t.log.copyFailReasons, code) ? t.log.copyFailReasons[code as CopyFailReason](source, target) : code;
      return texts.copy_failed(name, source, target, reason, stateTimeOf(data.stateTime));
    }
    case 'copy_mismatch': return texts.copy_mismatch(target, source);
    case 'copy_waiting_source':
      return data.unreachable === 1
        ? texts.copy_waiting_source_unreachable(name, target, source)
        : texts.copy_waiting_source(name, target, source);
    case 'limit_changed': {
      if (data.copy !== 1 || target === '' || step.itemName === null) return null;
      const from = mbitOf(data.fromMbit);
      const to = mbitOf(data.toMbit);
      if (from !== null && to !== null) return texts.limit_changed_copy(target, from, to, step.itemName);
      if (from === null && to !== null) return texts.limit_set_copy(target, to, step.itemName);
      if (from !== null && to === null) return texts.limit_removed_copy(target, from, step.itemName);
      return null;
    }
    default: return null;
  }
}

/**
 * What a step of a run says, in the words of the log. A step of one folder in one target (it names both) reads
 * "Fotos → Google Drive: …", with the upload limit of the target at its end when the step names one; a step that names
 * only the folder has its name and a colon before the text. A step from a newer server is named by its code. `kind` is
 * that of the run the step belongs to: a deletion or a clean-up that was interrupted says what that leaves. `begun`: the
 * run has its line restore_started (a restore that only waited has none, M10).
 */
export function formatStep(step: RunStep, kind: RunKind = 'backup', begun = true): string {
  const copy = copyStepText(step);
  if (copy !== null) return copy;
  const vm = vmStepText(step, kind);
  if (vm !== null) return vm;
  const container = containerStepText(step, kind);
  if (container !== null) return container;
  const texts = t.log.steps;
  const { data } = step;
  const named = targetOf(data);
  // A folder the app no longer has may be named by none yet (delete_states): never "null" or an empty name.
  const itemName = step.itemName === null || step.itemName === '' ? null : step.itemName;
  // A change of the limit names the target and the folder itself.
  if (step.code === 'limit_changed') {
    const changed = limitChangedText(step);
    if (changed !== null) return changed;
  }
  // The deletion of backups that ran out of time at a target: the sentence names it, and so belongs to no pair.
  const deleteLate = kind !== 'delete_states' && step.code === 'delete_timed_out' && limitOf(data) !== null && named !== null;
  // The arrow of a pair is the way of a backup: a restore or a download names only the folder before its sentence.
  const restoreLike = isRestoreLike(step, kind);
  const pair = itemName !== null && named !== null && step.code !== 'limit_changed' && !deleteLate && !restoreLike;
  const own = restoreText(step, kind, begun) ?? statesDeletionText(step, kind);
  let text: string;
  if (own !== null) text = own;
  else switch (step.code) {
    case 'notify_not_delivered':
      text = notifyNotDeliveredText(data);
      break;
    case 'interrupted':
      if (kind === 'delete') text = t.log.interruptedDelete;
      else if (kind === 'prune') text = t.log.interruptedPrune;
      else text = data.copy === 1 ? texts.interrupted_copy : texts.interrupted;
      break;
    case 'pruned': {
      const freed = Number(data.freedBytes);
      text = texts.pruned(
        freed === 0 ? null : formatBytes(freed),
        String(data.targetName),
        formatDuration(Number(data.durationSeconds)),
      );
      break;
    }
    case 'prune_failed':
      text = texts.prune_failed(String(data.targetName), reasonText(data));
      break;
    case 'prune_unreachable': {
      const late = targetTimedOut(data);
      // A step without a kind comes from a version that knew only targets on a path.
      const remote = NETWORK_KINDS.includes(String(data.targetKind));
      if (late !== null) text = texts.prune_unreachable_timed_out(late.target, late.limit);
      else text = remote ? texts.prune_unreachable_remote(String(data.targetName)) : texts.prune_unreachable(String(data.targetName));
      break;
    }
    case 'prune_timed_out': {
      // Without both, a sentence that names neither: never "NaN" or "undefined".
      const limit = limitOf(data);
      const target = targetOf(data);
      text = limit === null || target === null ? texts.prune_timed_out_unnamed : texts.prune_timed_out(target, limit);
      break;
    }
    case 'prune_states_missing':
      text = texts.prune_states_missing(String(data.targetName), Number(data.found), Number(data.expected));
      break;
    case 'prune_deferred':
      text = named === null ? String(step.code) : texts.prune_deferred(named);
      break;
    // Notfall und Pflege (Etappe 7): each sentence names the target itself.
    case 'checked':
      text = texts.checked(String(data.targetName), Number(data.percent), formatDuration(Number(data.seconds)));
      break;
    case 'check_retried':
      text = texts.check_retried(String(data.targetName));
      break;
    case 'check_damaged':
      text = texts.check_damaged(String(data.targetName));
      break;
    case 'check_incomplete':
      text = texts.check_incomplete(String(data.targetName), reasonText(data));
      break;
    case 'trial_restored':
      text = texts.trial_restored(String(data.targetName), countOf(data.files), countOf(data.entries), formatDuration(Number(data.seconds)));
      break;
    case 'trial_failed':
      text = texts.trial_failed(String(data.targetName), String(data.item));
      break;
    case 'trial_incomplete':
      text = texts.trial_incomplete(String(data.targetName), reasonText(data));
      break;
    case 'check_paused':
      text = texts.check_paused(String(data.targetName), countOf(data.partsDone), countOf(data.parts));
      break;
    case 'check_deferred':
      text = texts.check_deferred(String(data.targetName));
      break;
    case 'check_states_missing':
      text = texts.check_states_missing(String(data.targetName), Number(data.found), Number(data.expected));
      break;
    case 'app_settings_saved':
      text = texts.app_settings_saved(String(data.targetName));
      break;
    case 'app_settings_failed':
      text = texts.app_settings_failed(String(data.targetName), reasonText(data));
      break;
    case 'target_taken_over': {
      const at = textOf(data.at);
      text = texts.target_taken_over(String(data.targetName), at === null ? t.log.none : formatDate(at), at === null ? t.log.none : formatTimeOfDay(at));
      break;
    }
    case 'target_taken_back':
      text = texts.target_taken_back(String(data.targetName));
      break;
    case 'connected': {
      // After „Ohne Einstellungen weiter" savedAt and serverName are empty.
      const savedAt = textOf(data.savedAt);
      text = savedAt === null
        ? texts.connected_without
        : t.connect.logConnected(formatDate(savedAt), formatTimeOfDay(savedAt), textOf(data.serverName) ?? t.log.none);
      break;
    }
    case 'emergency_key_added':
      text = texts.emergency_key_added(String(data.targetName));
      break;
    case 'prune_held_damaged':
      text = texts.prune_held_damaged(String(data.targetName));
      break;
    case 'backup_done':
      text = texts.backup_done(
        formatBytes(Number(data.newBytes)),
        Number(data.files),
        formatDuration(Number(data.durationSeconds)),
      );
      break;
    case 'file_unreadable':
      text = texts.file_unreadable(String(data.path));
      break;
    case 'more_unreadable':
      text = texts.more_unreadable(Number(data.count));
      break;
    case 'backup_failed': {
      // The check of the folder did not answer: the folder is named, not the target.
      const limit = limitOf(data);
      text = data.reason === 'timed_out' && limit !== null
        ? texts.source_timed_out(limit)
        : texts.backup_failed(reasonText(data));
      break;
    }
    case 'states_removed':
      text = texts.states_removed(Number(data.count));
      break;
    case 'retention_paused':
      text = texts.retention_paused(formatBytes(Number(data.sizeBytes)), formatBytes(Number(data.previousBytes)));
      break;
    case 'retention_failed':
      text = texts.retention_failed(reasonText(data));
      break;
    case 'states_deleted':
      text = texts.states_deleted(Number(data.count));
      break;
    case 'delete_failed':
      text = texts.delete_failed(reasonText(data));
      break;
    case 'delete_timed_out':
      text = deleteLate ? texts.delete_timed_out_named(String(named), String(limitOf(data))) : texts.delete_timed_out;
      break;
    case 'target_unreachable':
      text = unreachableText(data, kind, pair);
      break;
    case 'host_key_changed':
      text = data.targetKind === 'storagebox' ? texts.host_key_changed_storagebox : texts.host_key_changed;
      break;
    case 'signin_expired': {
      // By the kind of the target; a step without a kind, or of a kind this page does not know, says what it said before.
      const google = data.targetKind === 'gdrive';
      if (kind === 'restore') text = google ? texts.signin_expired_restore_google(String(data.targetName)) : texts.signin_expired_restore(String(data.targetName));
      else text = google ? texts.signin_expired_google : texts.signin_expired;
      break;
    }
    case 'usb_missing':
      // catchUp 1: the app catches the backup up once the disk is back (a run by schedule); else nothing went there.
      text = data.catchUp === 1 ? texts.usb_missing(String(data.targetName)) : texts.usb_missing_manual(String(data.targetName));
      break;
    case 's3_access_refused':
      text = texts.s3_access_refused(String(data.targetName));
      break;
    case 'gdrive_access_refused':
      text = kind === 'restore' ? texts.gdrive_access_refused_restore(String(data.targetName)) : texts.gdrive_access_refused;
      break;
    case 'upload_paused': {
      const done = typeof data.doneBytes === 'number' ? data.doneBytes : 0;
      const total = typeof data.totalBytes === 'number' ? data.totalBytes : null;
      const progress = formatProgress(done, total);
      const copying = data.copy === 1;
      if (data.reason === 'yield') text = copying ? texts.upload_paused_yield_copy(progress.done, progress.total) : texts.upload_paused_yield(progress.done, progress.total);
      else text = copying ? texts.upload_paused_cancelled_copy(progress.done, progress.total) : texts.upload_paused_cancelled(progress.done, progress.total);
      break;
    }
    case 'backup_started':
    case 'no_target':
    case 'source_missing':
    case 'source_not_allowed':
    case 'choice_changed':
    case 'cancelled':
      text = step.code === 'cancelled' && data.copy === 1 ? texts.cancelled_copy : texts[step.code];
      break;
    default:
      text = String(step.code);
  }
  if (pair) {
    const limit = uploadLimitOf(data);
    return t.log.pairStep(
      String(itemName),
      String(named),
      limit === null ? text : t.log.withLimit(text, formatMbit(limit)),
    );
  }
  // A step of a target that names no folder, told by a sentence that does not name the target: the target goes before it.
  // (The sentence of a local target that did not answer in time in a backup or a deletion of backups names it itself, and
  // so does that of a NAS that cannot be reached in a run.)
  const answeredLate = targetTimedOut(data) !== null;
  const nasSentence = data.targetKind === 'nas' && !answeredLate && kind !== 'delete';
  const namesTarget = own === null && step.code === 'target_unreachable'
    && ((answeredLate && !NETWORK_KINDS.includes(String(data.targetKind))) || nasSentence);
  // A deletion of the states of a removed folder that is not named yet: every step of it with a target names that.
  if (itemName === null && named !== null && !namesTarget
    && (kind === 'delete_states' || step.code === 'target_unreachable' || step.code === 'host_key_changed'
      || ((step.code === 'signin_expired' || step.code === 'gdrive_access_refused') && kind !== 'restore'))) {
    return t.log.withName(named, text);
  }
  return itemName === null ? text : t.log.withName(itemName, text);
}

/**
 * A message given up (Design 9.4): the channel, the short reason without advice and the subject. A reason the page does not
 * know says what the short forms say for any other failure of that channel.
 */
function notifyNotDeliveredText(data: StepData): string {
  const known = ['ha', 'telegram', 'ntfy', 'gotify', 'discord'] as const;
  const channel = known.find((kind) => kind === data.channel) ?? 'email';
  const code = typeof data.reason === 'string' && Object.hasOwn(t.notifyFailureShort, data.reason)
    ? (data.reason as NotifyFailureCode)
    : channel === 'ha' ? 'ha_error' : channel === 'telegram' ? 'telegram_error' : channel === 'email' ? 'mail_protocol' : 'push_error';
  return t.log.steps.notifyNotDelivered(channel, t.notifyFailureShort[code], textOf(data.subject) ?? t.log.none);
}

/**
 * A day in words, in local time: „heute", „gestern", else „am 3.12." (for runWarning and the cards of the channels; the
 * messages of the server say it the same way).
 */
export function formatDayWord(iso: string, now: Date): string {
  const date = new Date(iso);
  const diff = dayNumber(date) - dayNumber(now);
  if (diff === 0) return t.time.today;
  if (diff === -1) return t.time.yesterday;
  return t.time.onDay(date.getDate(), date.getMonth() + 1);
}

/**
 * The same day after „Seit": „heute", „gestern", else „dem 3.12." („Seit dem 3.12. um 03:12 …"; with formatDayWord
 * it would read „Seit am 3.12."). For the line of a channel that fails (t.settings.notify.state.failing).
 */
export function formatSinceDayWord(iso: string, now: Date): string {
  const date = new Date(iso);
  const diff = dayNumber(date) - dayNumber(now);
  if (diff === 0) return t.time.today;
  if (diff === -1) return t.time.yesterday;
  return t.time.sinceDate(date.getDate(), date.getMonth() + 1);
}

const RESTORE_KINDS: readonly RunKind[] = ['restore', 'download'];

/** A step of a restore or a download: by the kind of its run, or by its own code where the kind is not given. */
function isRestoreLike(step: RunStep, kind: RunKind): boolean {
  return RESTORE_KINDS.includes(kind) || step.code.startsWith('restore_') || step.code === 'downloaded' || step.code === 'download_failed';
}

/** A text the step names; null when it names none or an empty one. */
function textOf(value: StepData[string] | undefined): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** A count the step names; 0 for anything that is no finite number, never "NaN". */
function countOf(value: StepData[string] | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** The time of a state a step names, as „Sa 28.11.2026 03:12"; null when it names none that is a time. */
function stateTimeOf(value: StepData[string] | undefined): string | null {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return null;
  return formatStateTime(value, new Date(), 'full');
}

/**
 * The sentence of a step of a restore or a download; null for a step it does not tell (then as any other run). The end
 * of a restore names where something may lie (`destination`) once something may have been written, and nothing before:
 * nothing tries a restore again.
 */
function restoreText(step: RunStep, kind: RunKind, begun: boolean): string | null {
  const texts = t.log.steps;
  const run = t.log.restoreRun;
  const { data } = step;
  const place = textOf(data.destination);
  const shownPlace = place ?? t.log.none;
  switch (step.code) {
    case 'restore_started': {
      const what = data.whole === 1 ? t.restore.everything : texts.restore_entries(countOf(data.count));
      const when = stateTimeOf(data.stateTime) ?? t.log.none;
      const target = targetOf(data);
      return target === null ? texts.restore_started_unnamed(what, when, shownPlace) : texts.restore_started(what, target, when, shownPlace);
    }
    case 'restore_done':
      return texts.restore_done(countOf(data.files), shownPlace, countOf(data.skipped));
    case 'restore_incomplete':
      return texts.restore_incomplete(countOf(data.files), shownPlace, countOf(data.skipped), countOf(data.failed));
    case 'restore_file_failed':
      return texts.restore_file_failed(String(data.path));
    case 'restore_more_failed':
      return texts.restore_more_failed(countOf(data.count));
    case 'restore_failed': {
      const failed = texts.restore_failed(reasonText(data, 'restore'));
      return place === null ? failed : `${failed} ${run.written(place)}`;
    }
    case 'restore_place_refused':
      return texts.restore_place_refused(shownPlace);
    case 'restore_preview_changed':
      return texts.restore_preview_changed;
    case 'restore_path_skipped': {
      const path = textOf(data.path);
      return path === null ? texts.restore_paths_skipped_more(countOf(data.count)) : texts.restore_path_skipped(path);
    }
    case 'restore_folder_exists':
      return texts.restore_folder_exists(shownPlace);
    case 'restore_verify_failed':
      return texts.restore_verify_failed;
    case 'restore_owner_not_set':
      return texts.restore_owner_not_set(shownPlace);
    case 'downloaded':
      return texts.downloaded(String(data.path), formatBytes(countOf(data.bytes)));
    case 'download_failed':
      // Only with a limit that is a finite positive number: else the sentence would name a cap that is not one.
      return data.why === 'zip_too_large' && typeof data.limit === 'number' && Number.isFinite(data.limit) && data.limit > 0
        ? texts.download_failed_too_large(String(data.path), t.format.thousands(data.limit))
        : texts.download_failed(String(data.path));
    default:
      break;
  }
  if (kind !== 'restore') return null;
  switch (step.code) {
    case 'cancelled':
      return place === null ? run.cancelledNothing : run.cancelled(place);
    case 'interrupted':
      // Written by the server at its next start (no folder name): restic may have written by then, wherever it was;
      // a run that never began (no line restore_started) wrote nothing (M10).
      if (step.itemName === null) return begun ? run.interruptedUnknown : run.interruptedNothing;
      return place === null ? run.interruptedNothing : run.interrupted(place);
    case 'target_unreachable': {
      const limit = limitOf(data);
      return data.reason === 'timed_out' && limit !== null ? run.unreachableTimedOut(limit) : run.unreachable;
    }
    case 'host_key_changed':
      return data.targetKind === 'storagebox' ? run.hostKeyChangedStoragebox : run.hostKeyChanged;
    default:
      return null;
  }
}

/**
 * The sentence of a step of a run of the kind delete_states (F12); null for a step told as in any other run. No sentence
 * says „Backups löschen" or that a folder was not removed, and a limit comes from the step's limitSeconds.
 */
function statesDeletionText(step: RunStep, kind: RunKind): string | null {
  const texts = t.log.statesDeletion;
  const { data } = step;
  if (step.code === 'state_deleted') {
    const when = stateTimeOf(data.stateTime);
    return when === null ? t.log.steps.state_deleted_unknown : t.log.steps.state_deleted(when);
  }
  if (kind !== 'delete_states') return null;
  const limit = limitOf(data);
  switch (step.code) {
    case 'delete_failed':
      if (data.refused === 'states_changed') return texts.refusedChanged;
      if (data.refused === 'last_state_unconfirmed') return texts.refusedLastState;
      if (data.refused === 'name_mismatch') return texts.refusedName;
      if (data.refused === 'states_other_host') return texts.refusedOtherHost;
      return data.forgetBegan === 1 ? texts.failedPartly(reasonText(data, kind)) : texts.failed(reasonText(data, kind));
    case 'delete_timed_out':
      return limit === null ? texts.timedOutUnnamed : texts.timedOut(limit);
    case 'target_unreachable':
      return data.reason === 'timed_out' && limit !== null ? texts.unreachableTimedOut(limit) : texts.unreachable;
    case 'interrupted':
      return texts.interrupted;
    default:
      return null;
  }
}

/** The rhythm in few words, small: „täglich 03:00", „alle 2 Tage um 02:00", „nur von Hand". */
export function formatRhythm(schedule: Schedule): string {
  const texts = t.rhythm;
  switch (schedule.kind) {
    case 'daily':
      return texts.daily(schedule.time);
    case 'weekdays': {
      const days = [...schedule.weekdays]
        .sort((a, b) => a - b)
        .map((d) => texts.weekdays[d - 1] ?? '')
        .join(', ');
      return texts.weekdaysAt(days, schedule.time);
    }
    case 'everyDays':
      return texts.everyDays(schedule.days, schedule.time);
    case 'monthly':
      return texts.monthly(schedule.day, schedule.time);
    case 'manual':
      return texts.manual;
  }
}
