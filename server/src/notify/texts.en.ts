// The texts of the messages in English (Etappe 14), the counterpart of texts.ts: the same keys and parameters (the type
// NotifyTexts is that of the German object, so the compiler keeps both complete), plain words, „you", the glossary of the
// design (4.6). The sentences of the status box are the page's (web/src/strings.en/overview.ts `reasons`) word for word;
// web/src/notifyTexts.test.ts holds them equal. Typographic marks are written as escapes, as in the page's files.
// Nothing personal, no path, no address of a target, no secret.

import type { Health, RunResult, RunTrigger, StatusReason } from '../api-types.ts';
import { formatEn } from './format.ts';
import { NAMES_SHOWN, type NotifyChoice, type NotifyTexts, type PeriodDay, type RunLine, type WeekCounts, OVER_NAMES } from './texts.ts';

const { formatBytes, formatTimeOfDay, dayWord, sinceDay, dueDay } = formatEn;

/** „for 1 day", „for 3 days" (the page's `sinceDays`). */
const sinceDays = (days: number): string => (days === 1 ? 'for 1 day' : `for ${days} days`);
const whereAndHowLong = 'Where and how long';

/** „A", „A and B", „A, B and C". */
const joinNames = (names: readonly string[]): string =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** The names of a run: at most NAMES_SHOWN, by comma, then „ and n more". */
function namesOf(names: readonly string[]): string {
  if (names.length <= NAMES_SHOWN) return names.join(', ');
  return `${names.slice(0, NAMES_SHOWN).join(', ')} and ${names.length - NAMES_SHOWN} more`;
}

const entries = (n: number): string => (n === 1 ? '1 item' : `${n} items`);

/** The sentences of the box, word for word from the page (`overview.reasons`), named as there. */
const box = {
  signinExpired: (target: string) =>
    `The sign-in with Microsoft for ${target} has expired. Under “Settings” › “Destinations”, choose “Sign in again” for ${target} and sign in again.`,
  signinExpiredGoogle: (target: string) =>
    `The sign-in with Google for ${target} has expired. Under “Settings” › “Destinations”, choose “Sign in again” for ${target} and sign in again.`,
  pairFailed: (item: string, target: string) => `${item} wasn’t backed up to ${target}. The log says what happened.`,
  pairNotCopied: (item: string, target: string) => `${item} wasn’t copied to ${target}. The log says what happened.`,
  pairOverdue: (item: string, target: string, days: number) => `${item} hasn’t been backed up to ${target} ${sinceDays(days)}.`,
  usbMissing: (target: string, days: number) =>
    `The USB drive “${target}” has been missing ${sinceDay(days)}. The app will catch up on the backups to it as soon as it is plugged in again.`,
  copyStalled: (item: string, target: string, days: number, vm: boolean) =>
    `The first copy of ${item} to ${target} has made no progress ${sinceDays(days)}. Press “Back up now” for ${item} to keep it going; ${item} will be briefly ${vm ? 'shut down' : 'stopped'} for this.`,
  uploadStalled: (item: string, target: string, days: number) =>
    `The first upload of ${item} to ${target} has made no progress ${sinceDays(days)}. Press “Back up now” for ${item} to keep it going.`,
  shrunk: (name: string) =>
    `“${name}” is much smaller than before. Is a disk missing? The app keeps the old versions until you confirm that the folder is meant to be this small. To do that, open the folder in the Overview.`,
  containerStartFailed: (name: string) =>
    `${name} couldn’t be started again after the backup. Start it in Unraid under “Docker”; there you can also see what is wrong.`,
  dockerUnreachable: 'The app can’t reach Docker. Your containers aren’t being backed up. Under “Docker” you can see what is missing.',
  containerGone: (name: string) =>
    `${name} no longer exists in Docker. Turn it off under “Docker” or remove it; if it has a new name now, turn it on under the new name.`,
  containerPaused: (name: string) => `${name} is paused and isn’t backed up like this.`,
  vmRestoreIncomplete: (name: string) =>
    `Restoring ${name} was interrupted. ${name} stays off and isn’t backed up. Restore it again under “Restore”.`,
  vmStartFailed: (name: string) =>
    `${name} couldn’t be started again after the backup. Start it in Unraid under “VMs”; there you can also see what is wrong.`,
  libvirtUnreachable: 'The app can’t reach VM management. Your VMs aren’t being backed up. Under “VMs” you can see what is missing.',
  vmGone: (name: string) => `${name} no longer exists in Unraid. Turn it off under “VMs” or remove it; its backups stay.`,
  vmPaused: (name: string) => `${name} is paused or asleep and isn’t backed up like this.`,
  nothingOn: 'No folder, container or VM is turned on for backup.',
  noTarget: 'There is no destination for the folders yet. Create one under “Settings”.',
  noTargetDocker: 'No destination has been created yet for the folders and containers. Create one under “Settings”.',
  noTargetVms: 'No destination has been created yet for the folders, containers and VMs. Create one under “Settings”.',
  noTargetTicked: `No folder that is turned on has a destination selected. Open a folder and choose “${whereAndHowLong}”.`,
  noTargetTickedDocker: `No folder or container that is turned on has a destination selected. Open a folder or container and choose “${whereAndHowLong}”.`,
  noTargetTickedVms: `No folder, container or VM that is turned on has a destination selected. Open an item and choose “${whereAndHowLong}”.`,
  targetUnreachable: (target: string, days: number) =>
    `${target} has been unreachable ${sinceDay(days)}. Backups to it fail until it can be reached again.`,
  targetRefusedAuth: (target: string) =>
    `${target} refuses the app’s sign-in. Backups to it fail until the access details are right again. You enter new ones under “Settings” › “Destinations” with “Change access”.`,
  targetRefusedS3: (target: string) =>
    `The provider of ${target} refuses the access key. Backups to it fail until the key may read and write this bucket again. You enter a new access key under “Settings” › “Destinations” with “Change access”.`,
  targetHostKey: (target: string) =>
    `${target} now identifies itself with a different key than before. The app doesn’t back up to it until this is sorted out. If that is intended, set up the destination again.`,
  neverBackedUp: (item: string, target: string, days: number) =>
    `${item} has never been backed up to ${target}, although the first backup was due ${dueDay(days)}.`,
  almostFull: (target: string, free: string, total: string) =>
    `Only ${free} of ${total} is left on ${target}. If it is full, backups to it will fail.`,
  sourceMissing: (item: string) =>
    `The app can’t find the folder ${item}. Is the disk there? Until it is, the folder isn’t backed up; its backups stay.`,
  unreadableItem: (item: string) => `Not all files of ${item} could be read during the last backup. The log says which.`,
  /** Etappe 21. `now`, `usual`: finished sizes (formatBytes). */
  grown: (item: string, target: string, now: string, usual: string) =>
    `The last backup of ${item} to ${target} had ${now} of new data; before that it was ${usual} at most. If you added or changed a lot, that is fine. If not, check that your files there are still as they should be.`,
  slow: (item: string, target: string, times: number) =>
    `The last backup of ${item} to ${target} took about ${times} times as long as the longest one before it. If it stays like this, check whether a disk or the connection has become slow.`,
  pairWarning: (item: string, target: string) => `${item} was backed up to ${target}, but with warnings. The log says which.`,
  runWarning: (day: string, clock: string) =>
    `The backup ${day} at ${clock} had warnings that don’t concern a single item, for example while cleaning up. The log says which.`,
  notifyFailingEmail: (days: number) =>
    `Email notifications haven’t been arriving ${sinceDay(days)}. Under “Settings” › “Notifications” you can see what is wrong.`,
  notifyFailingHa: (days: number) =>
    `Notifications to Home Assistant haven’t been arriving ${sinceDay(days)}. Under “Settings” › “Notifications” you can see what is wrong.`,
  notifyFailingOver: (name: string, days: number) =>
    `Notifications over ${name} haven’t been arriving ${sinceDay(days)}. Under “Settings” › “Notifications” you can see what is wrong.`,
  noTargetItem: (item: string) => `${item} is turned on but has no destination selected. Open ${item} and choose “${whereAndHowLong}”.`,
  /** Etappe 21. */
  trialFailed: (target: string) =>
    `In a test restore, not all files came back from ${target} as they should. The log says which items are affected. Under “Settings” › “Destinations” you can try again with “Check now”.`,
  checkFailed: (target: string) =>
    `The monthly check found damaged parts in ${target}. Under “Settings” › “Destinations” you can see what to do now.`,
  targetTakenOver: (target: string, day: string, clock: string) =>
    `Another server took over ${target} ${day} at ${clock}. This app no longer backs up to it. Under “Settings” › “Destinations” you can remove the destination here, or choose “Keep backing up here”.`,
  otherWriter: (target: string, day: string, clock: string) =>
    `Another server is still backing up to ${target}, most recently ${day} at ${clock}. Turn it off, then choose “The old server is off” under “Settings” › “Destinations”.`,
  pruneFailing: (target: string, days: number) =>
    `${target} hasn’t been cleaned up ${sinceDay(days)}. Backups continue, but old versions stay and take up space. The log says why.`,
  appSettingsFailing: (target: string, days: number) =>
    `The app’s settings haven’t been reaching ${target} ${sinceDay(days)}. Backups aren’t affected. The log says why.`,
  checkOverdue: (target: string, days: number) =>
    `${target} hasn’t been checked ${sinceDays(days)}. Under “Settings” › “Destinations” you can choose “Check now”.`,
};

/** The sentence of a reason, as the box says it; `now` gives the day of a run with warnings. */
function reasonText(reason: StatusReason, now: Date): string {
  switch (reason.code) {
    case 'vm_restore_incomplete': return box.vmRestoreIncomplete(reason.name);
    case 'container_start_failed': return box.containerStartFailed(reason.name);
    case 'vm_start_failed': return box.vmStartFailed(reason.name);
    case 'signin_expired':
      return reason.targetKind === 'gdrive' ? box.signinExpiredGoogle(reason.target) : box.signinExpired(reason.target);
    case 'target_refused':
      if (reason.why === 'auth') return box.targetRefusedAuth(reason.target);
      return reason.why === 's3' ? box.targetRefusedS3(reason.target) : box.targetHostKey(reason.target);
    case 'target_unreachable': return box.targetUnreachable(reason.target, reason.days);
    case 'failed': return reason.copy ? box.pairNotCopied(reason.item, reason.target) : box.pairFailed(reason.item, reason.target);
    case 'docker_unreachable': return box.dockerUnreachable;
    case 'libvirt_unreachable': return box.libvirtUnreachable;
    case 'usb_missing': return box.usbMissing(reason.target, reason.days);
    case 'never_backed_up': return box.neverBackedUp(reason.item, reason.target, reason.days);
    case 'overdue': return box.pairOverdue(reason.item, reason.target, reason.days);
    case 'upload_stalled':
      return reason.copy
        ? box.copyStalled(reason.item, reason.target, reason.days, reason.vm)
        : box.uploadStalled(reason.item, reason.target, reason.days);
    case 'almost_full': return box.almostFull(reason.target, formatBytes(reason.freeBytes), formatBytes(reason.totalBytes));
    case 'container_gone': return box.containerGone(reason.name);
    case 'vm_gone': return box.vmGone(reason.name);
    case 'source_missing': return box.sourceMissing(reason.item);
    case 'shrunk': return box.shrunk(reason.item);
    case 'unreadable': return box.unreadableItem(reason.item);
    case 'grown': return box.grown(reason.item, reason.target, formatBytes(reason.newBytes), formatBytes(reason.usualBytes));
    case 'slow': return box.slow(reason.item, reason.target, reason.times);
    case 'pair_warning': return box.pairWarning(reason.item, reason.target);
    case 'run_warning': return box.runWarning(dayWord(reason.at, now), formatTimeOfDay(reason.at));
    case 'container_paused': return box.containerPaused(reason.name);
    case 'vm_paused': return box.vmPaused(reason.name);
    case 'notify_failing':
      return reason.channel === 'email' ? box.notifyFailingEmail(reason.days)
        : reason.channel === 'ha' ? box.notifyFailingHa(reason.days) : box.notifyFailingOver(OVER_NAMES[reason.channel], reason.days);
    case 'no_target': return box.noTargetItem(reason.item);
    case 'nothing_on': return box.nothingOn;
    case 'setup_no_target':
      if (reason.areas.includes('vms')) return box.noTargetVms;
      return reason.areas.includes('docker') ? box.noTargetDocker : box.noTarget;
    case 'setup_none_ticked':
      if (reason.areas.includes('vms')) return box.noTargetTickedVms;
      return reason.areas.includes('docker') ? box.noTargetTickedDocker : box.noTargetTicked;
    case 'trial_failed': return box.trialFailed(reason.target);
    case 'check_failed': return box.checkFailed(reason.target);
    case 'target_taken_over': return box.targetTakenOver(reason.target, dayWord(reason.at, now), formatTimeOfDay(reason.at));
    case 'other_writer': return box.otherWriter(reason.target, dayWord(reason.at, now), formatTimeOfDay(reason.at));
    case 'prune_failing': return box.pruneFailing(reason.target, reason.days);
    case 'app_settings_failing': return box.appSettingsFailing(reason.target, reason.days);
    case 'check_overdue': return box.checkOverdue(reason.target, reason.days);
  }
}

/** The sentence once a reason has ended; null where none is said (the same reasons as in German). */
function doneText(reason: StatusReason): string | null {
  switch (reason.code) {
    case 'failed':
    case 'overdue':
    case 'never_backed_up':
    case 'pair_warning':
    case 'upload_stalled':
      return `${reason.item} is backed up to ${reason.target} again.`;
    case 'unreadable':
      return `Everything is OK again with ${reason.item}.`;
    case 'grown':
    case 'slow':
      return `The backup of ${reason.item} to ${reason.target} was as usual again.`;
    case 'usb_missing': return `The USB drive “${reason.target}” is back.`;
    case 'target_unreachable': return `${reason.target} can be reached again.`;
    case 'target_refused': return `${reason.target} lets the app in again.`;
    case 'signin_expired': return `The sign-in for ${reason.target} works again.`;
    case 'almost_full': return `There is enough space on ${reason.target} again.`;
    case 'container_start_failed':
    case 'vm_start_failed':
      return `${reason.name} is running again.`;
    case 'docker_unreachable': return 'The app can reach Docker again.';
    case 'libvirt_unreachable': return 'The app can reach VM management again.';
    case 'container_gone':
    case 'vm_gone':
    case 'container_paused':
    case 'vm_paused':
    case 'vm_restore_incomplete':
      return `Everything is OK again with ${reason.name}.`;
    case 'source_missing':
    case 'shrunk':
      return `Everything is OK again with ${reason.item}.`;
    case 'notify_failing':
      return reason.channel === 'email' ? 'Email notifications are arriving again.'
        : reason.channel === 'ha' ? 'Notifications to Home Assistant are arriving again.'
          : `Notifications over ${OVER_NAMES[reason.channel]} are arriving again.`;
    case 'run_warning':
    case 'no_target':
    case 'nothing_on':
    case 'setup_no_target':
    case 'setup_none_ticked':
      return null;
    case 'trial_failed': return `The test restore from ${reason.target} works again.`;
    case 'check_failed': return `The check of ${reason.target} is OK again.`;
    case 'target_taken_over': return `This app backs up to ${reason.target} again.`;
    case 'other_writer': return null;
    case 'prune_failing': return `${reason.target} can be cleaned up again.`;
    case 'app_settings_failing': return `The app’s settings are reaching ${reason.target} again.`;
    case 'check_overdue': return `${reason.target} has been checked again.`;
  }
}

/** How a run was started, in a line and before „backup". */
const TRIGGER_WORD: Record<RunTrigger, string> = { schedule: 'scheduled', manual: 'manually', resume: 'resumed' };
const TRIGGER_ADJECTIVE: Record<RunTrigger, string> = { schedule: 'scheduled', manual: 'manually started', resume: 'resumed' };

function scopeOf(run: RunLine): string {
  if (run.scope === null || run.scopeName === null) return '';
  return run.scope === 'item' ? ` for ${run.scopeName}` : ` to ${run.scopeName}`;
}

/** „ With warnings: A, B." and the like, or nothing when no name is known. */
const namedPart = (label: string, names: readonly string[]): string => (names.length === 0 ? '' : ` ${label}: ${namesOf(names)}.`);

function runLineText(run: RunLine): string {
  const how = `${TRIGGER_WORD[run.trigger]}${scopeOf(run)}`;
  if (run.result === 'interrupted') return `${run.day} from ${run.start}, ${how}: interrupted.`;
  const head = `${run.day} ${run.start} to ${run.end}, ${how}:`;
  switch (run.result) {
    case 'ok': return `${head} OK. ${entries(run.itemCount)}, ${formatBytes(run.newBytes)} new.`;
    case 'warning': return `${head} with warnings.${namedPart('With warnings', run.warningNames)}`;
    case 'error':
      return `${head} failed.${namedPart('Not backed up', run.errorNames)}${namedPart('With warnings', run.warningNames)}`;
    case 'cancelled': return `${head} cancelled.`;
  }
}

/** The addition to a run „recovery" in which a start failed; „above under „Errors"" only where that part is there. */
function startFailedText(startFailed: boolean, shownAbove: boolean): string {
  if (!startFailed) return '';
  return shownAbove
    ? ' Not everything could be started; this is listed above under “Errors”.'
    : ' Not everything could be started. What did not start is listed in the app under “Overview”.';
}

const event: NotifyTexts['event'] = {
  restoreFailed: (day, start) => `Restoring ${day} at ${start} failed. The log says what happened.`,
  pruneFailed: (target, day, start) =>
    `Cleaning up ${target === null ? '' : `${target} `}${day} at ${start} failed. The log says what happened.`,
  pruneWarning: (target, day, start) =>
    `Cleaning up ${target === null ? '' : `${target} `}${day} at ${start} had warnings. The log says which.`,
  deleteFailed: (day, start) => `Deleting ${day} at ${start} failed. The log says what happened.`,
  recovery: (day, start, startFailed, shownAbove) =>
    `The app was quit during a backup. After its restart ${day} at ${start}, it started again what it had stopped.${
      startFailedText(startFailed, shownAbove)}`,
  recoveryLater: (day, start, startFailed, shownAbove) =>
    `The app started again ${day} at ${start} what it had stopped for a backup.${startFailedText(startFailed, shownAbove)}`,
  interrupted: (day, start) =>
    `The backup ${day} from ${start} was interrupted because the app was quit or restarted. The next backup will back up what is missing.`,
};

function singleRunText(run: RunLine): string {
  if (run.result === 'interrupted') return event.interrupted(run.day, run.start);
  const head = `The ${TRIGGER_ADJECTIVE[run.trigger]} backup ${run.day} from ${run.start} to ${run.end}`;
  switch (run.result) {
    case 'ok': return `${head} is OK. ${entries(run.itemCount)}, ${formatBytes(run.newBytes)} newly backed up.`;
    case 'warning': return `${head} is finished, but with warnings.${namedPart('With warnings', run.warningNames)} The log says which.`;
    case 'error':
      return `${head} failed: not everything was backed up.${namedPart('Not backed up', run.errorNames)} The log says what happened.`;
    case 'cancelled': return `${head} was cancelled. What was finished by then is backed up.`;
  }
}

/** „1 error", „2 errors"; „1 warning", „2 warnings". */
const errorsCount = (n: number): string => (n === 1 ? '1 error' : `${n} errors`);
const warningsCount = (n: number): string => (n === 1 ? '1 warning' : `${n} warnings`);

/** The line of the state; errors and warnings: the open reasons with notify true. */
function standLine(health: Health, errors: number, warnings: number): string {
  if (health === 'ok') return 'Everything is backed up.';
  if (health === 'waiting') return 'Some items are still waiting for their first backup.';
  if (health === 'idle') return 'Nothing backed up yet.';
  if (errors === 0 && warnings === 0) return 'No errors and no warnings open.';
  if (errors === 0) return `${warningsCount(warnings)} open.`;
  if (warnings === 0) return `${errorsCount(errors)} open.`;
  return `${errorsCount(errors)} and ${warningsCount(warnings)} open.`;
}

const CHOICE_WORDS: Record<NotifyChoice, string> = {
  onErrors: 'on errors',
  onWarnings: 'on warnings',
  afterRuns: 'after every backup',
  weekly: 'a weekly summary on Mondays',
};
const CHOICE_ORDER: readonly NotifyChoice[] = ['onErrors', 'onWarnings', 'afterRuns', 'weekly'];

const testNone = 'Nothing is selected yet: you won’t get any messages.';

export const notifyTextsEn: NotifyTexts = {
  reason: (reason: StatusReason, now: Date = new Date()): string => reasonText(reason, now),
  done: (reason: StatusReason): string | null => doneText(reason),
  subject: {
    prefix: (server) => `Backup on ${server}: `,
    more: (n) => ` (and ${n} more)`,
    restoreFailed: 'Restore failed',
    pruneFailed: 'Clean-up failed',
    pruneWarning: 'Clean-up with warnings',
    deleteFailed: 'Delete failed',
    recovery: 'Started again after a restart',
    recoveryLater: 'Started again what a backup had stopped',
    interrupted: (day, start) => `Backup interrupted – ${day} from ${start}`,
    oneRun: (result: RunResult, day, start, end): string => {
      switch (result) {
        case 'ok': return `OK – ${day} ${start} to ${end}`;
        case 'warning': return `With warnings – ${day} ${start} to ${end}`;
        case 'error': return `Failed – ${day} ${start} to ${end}`;
        case 'cancelled': return `Cancelled – ${day} ${start} to ${end}`;
        case 'interrupted': return `Interrupted – ${day} from ${start}`;
      }
    },
    manyRuns: (n, failed, warned) =>
      failed > 0 ? `${n} backups, ${failed} failed` : warned > 0 ? `${n} backups, ${warned} with warnings` : `${n} backups, all OK`,
    backOk: 'OK again',
    done: (first) => `Done – ${first}`,
    weekly: (health: Health): string => {
      switch (health) {
        case 'ok': return 'Weekly summary – everything backed up';
        case 'waiting': return 'Weekly summary – not everything backed up yet';
        case 'warning': return 'Weekly summary – attention';
        case 'error': return 'Weekly summary – error';
        case 'idle': return 'Weekly summary – nothing backed up yet';
      }
    },
    weeklyPlain: 'Weekly summary',
    test: 'Test message',
  },
  section: {
    errors: 'Errors:',
    warnings: 'Warnings:',
    also: 'Also:',
    done: 'Done:',
    runs: 'Backups:',
    standPrefix: 'Status now: ',
    stand: (health, errors, warnings) => `Status now: ${standLine(health, errors, warnings)}`,
    appHint: 'You can see more in the app under “Overview” and “Log”.',
    signature: (server) => `Backup on ${server}`,
  },
  event,
  runLine: (run: RunLine): string => runLineText(run),
  singleRun: (run: RunLine): string => singleRunText(run),
  outage: (fromDay, fromClock, toDay, toClock, n) =>
    `Between ${fromDay} at ${fromClock} and ${toDay} at ${toClock}, the app couldn’t deliver ${n === 1 ? '1 message' : `${n} messages`} this way. The log says which.`,
  weekly: {
    period: (longDate: string, day: PeriodDay) =>
      day === null
        ? `The 7 days up to Monday, ${longDate}, 08:00.`
        : `The last 7 days up to ${day}, Monday, ${longDate}, 08:00.`,
    runs: (n: number, counts: WeekCounts): string => {
      const parts = [
        counts.ok > 0 ? `${counts.ok} OK` : null,
        counts.warning > 0 ? `${counts.warning} with warnings` : null,
        counts.error > 0 ? `${counts.error} failed` : null,
        counts.cancelled > 0 ? `${counts.cancelled} cancelled` : null,
        counts.interrupted > 0 ? `${counts.interrupted} interrupted` : null,
      ].filter((part): part is string => part !== null);
      const how = counts.ok === n ? 'all OK' : `of which ${parts.join(', ')}`;
      return `Backups: ${n}, ${how}. Newly backed up: ${formatBytes(counts.newBytes)}.`;
    },
    noRuns: 'No backup ran this week.',
    targets: 'Destinations:',
    target: (name, last, free, total): string => {
      const when = last === null ? 'never backed up' : `last backed up ${last.day} at ${last.clock}`;
      const space = free === null ? '' : total === null ? `, ${formatBytes(free)} free` : `, ${formatBytes(free)} of ${formatBytes(total)} free`;
      return `${name}: ${when}${space}.`;
    },
    checked: (longDate): string => (longDate === null ? ', not checked yet' : `, checked on ${longDate}`),
    checkDamaged: ', damaged parts found by the check',
    enabled: (x, y) => `Turned on: ${x} of ${y === 1 ? '1 item' : `${y} items`}.`,
    next: (day, clock) => `Next backup ${day} at ${clock}.`,
    noPlan: 'No backup scheduled.',
  },
  test: {
    intro: (kind) =>
      `You asked for this message under “Settings” › “Notifications” with “Send test”. It arrived: ${
        kind === 'email' ? 'Email notifications work.' : kind === 'ha' ? 'Notifications to Home Assistant work.' : `Notifications over ${OVER_NAMES[kind]} work.`}`,
    choices: (list): string => {
      const ticked = CHOICE_ORDER.filter((choice) => list.includes(choice)).map((choice) => CHOICE_WORDS[choice]);
      return ticked.length === 0 ? testNone : `You get messages: ${joinNames(ticked)}.`;
    },
    none: testNone,
    off: 'This channel is turned off: you won’t get any messages until you turn it on.',
    more: (n) => `and ${n} more`,
  },
  haMore: (n) => `– and ${n} more`,
  ellipsis: '…',
  haServiceLabel: (service): string => {
    if (service === 'persistent_notification') return 'Notice in Home Assistant';
    if (service.startsWith('mobile_app_')) return `Phone app: ${service.slice('mobile_app_'.length).replaceAll('_', ' ')}`;
    return service;
  },
};
