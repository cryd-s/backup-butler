import type { AreaKind, NotifyFailureCode } from '@api';
import type { Texts } from '../strings.de.ts';
import { dueDayEn, joinNames, lastBackups, lastWeekdays, noTargetText, sinceDayEn, sinceDays, whereAndHowLongText } from './base.ts';

export const overviewPart: Pick<
  Texts,
  'overview' | 'scheduleFields' | 'retentionFields' | 'rhythm' | 'copy' | 'notifyFailureShort' | 'excludeFolders' | 'hiding'
> = {
  /** Hiding switched-off containers and VMs: not in the list, not counted. `what` is "3 containers", "1 VM". */
  hiding: {
    hideOff: 'Hide switched-off ones',
    hideSelected: 'Hide',
    done: (what: string) => `${what} hidden.`,
    stayed: (n: number) => (n === 1 ? 'One is switched on and stays visible.' : `${n} are switched on and stay visible.`),
    onlyOff: 'Only switched-off ones can be hidden. The ones selected are switched on and stay visible.',
    heading: 'Hidden',
    line: (n: number) => `${n} hidden`,
    unfold: 'show',
    fold: 'hide',
    showOne: 'Show again',
    showOneLabel: (name: string) => `Show ${name} again`,
    showAll: 'Show all again',
    allHidden: (kind: AreaKind) => (kind === 'vms' ? 'All VMs are hidden.' : 'All containers are hidden.'),
  },
  overview: {
    title: 'Overview',
    areas: { folders: 'Folders', docker: 'Docker', vms: 'VMs' },
    health: {
      idle: 'Nothing backed up yet',
      /** Switched on with a target, and something still waits for its first backup (Design 2.3). */
      waiting: 'Not everything backed up yet',
      ok: 'Everything backed up',
      warning: 'Attention',
      error: 'Error',
    },
    idleText: 'Once destinations and folders are set up, this shows whether everything is backed up.',
    /** Before the first backup, once a folder is switched on and has a target. */
    readyText: 'Everything is set up. Start the first backup with “Back up now”.',
    lastBackup: 'Last backup',
    nextBackup: 'Next backup',
    protected: 'Backed up',
    noBackupYet: 'No backup yet',
    noNextBackup: 'Not scheduled',
    /** Without a target only the amount. */
    protectedOn: (size: string, targets: number) =>
      targets === 0 ? size : targets === 1 ? `${size} on 1 destination` : `${size} on ${targets} destinations`,
    backupNow: 'Back up now',
    backupPart: {
      menu: 'Back up one part only',
      only: { folders: 'Folders only', docker: 'Docker only', vms: 'VMs only' },
      nothingOn: 'nothing switched on',
      noTarget: 'no destination chosen',
    },
    /** The one line under the headline of a warning or an error: why. */
    reasons: {
      nothingOn: 'No folder, container or VM is turned on for backup.',
      noTarget: noTargetText,
      /** Targets are set up, yet no switched-on folder ticks one. */
      noTargetTicked: `No folder that is turned on has a destination selected. Open a folder and choose “${whereAndHowLongText}”.`,
      /** The same two sentences while a container is switched on. */
      noTargetDocker: 'No destination has been created yet for the folders and containers. Create one under “Settings”.',
      noTargetTickedDocker: `No folder or container that is turned on has a destination selected. Open a folder or container and choose “${whereAndHowLongText}”.`,
      /** The same two sentences as soon as a VM is switched on. */
      noTargetVms: 'No destination has been created yet for the folders, containers and VMs. Create one under “Settings”.',
      noTargetTickedVms: `No folder, container or VM that is turned on has a destination selected. Open an item and choose “${whereAndHowLongText}”.`,
      waiting: (n: number) =>
        n === 1 ? 'One folder is waiting for its first backup.' : `${n} folders are waiting for their first backup.`,
      /** A sign-in at Microsoft that Microsoft refused twice in a row: the target is named twice. */
      signinExpired: (target: string) =>
        `The sign-in with Microsoft for ${target} has expired. Under “Settings” › “Destinations”, choose “Sign in again” for ${target} and sign in again.`,
      /** The same for a target in Google Drive. */
      signinExpiredGoogle: (target: string) => `The sign-in with Google for ${target} has expired. Under “Settings” › “Destinations”, choose “Sign in again” for ${target} and sign in again.`,
      /** Only containers wait for their first backup. */
      waitingContainers: (n: number) =>
        n === 1 ? 'One container is waiting for its first backup.' : `${n} containers are waiting for their first backup.`,
      /** VMs wait for their first backup. */
      waitingVms: (n: number) => (n === 1 ? 'One VM is waiting for its first backup.' : `${n} VMs are waiting for their first backup.`),
      /** Containers and VMs wait together. */
      waitingContainersAndVms: (n: number) => `${n} items are waiting for their first backup.`,
      pairFailed: (item: string, target: string) => `${item} wasn’t backed up to ${target}. The log says what happened.`,
      pairOverdue: (item: string, target: string, days: number) => `${item} hasn’t been backed up to ${target} ${sinceDays(days)}.`,
      /** A USB drive a run by schedule found missing; `days`: whole days since then (0: today, 1: yesterday). */
      usbMissing: (target: string, days: number) =>
        `The USB drive “${target}” has been missing ${sinceDayEn(days)}. The app will catch up on the backups to it as soon as it is plugged in again.`,
      /** Part 5: a pair that should have been a copy was not copied. */
      pairNotCopied: (item: string, target: string) => `${item} wasn’t copied to ${target}. The log says what happened.`,
      /** CP17: a begun first copy; `remaining`: as with uploadHint a finished part of a sentence; `limit`: null without a limit. */
      copyHint: (item: string, target: string, done: string, total: string, remaining: string, limit: string | null) =>
        `The first copy of ${item} to ${target} isn’t finished yet: ${done} of ${total}, ${remaining}${limit === null ? '' : ` at no more than ${limit}`}.`,
      copyStalled: (item: string, target: string, days: number, vm: boolean) =>
        `The first copy of ${item} to ${target} has made no progress ${sinceDays(days)}. Press “Back up now” for ${item} to keep it going; ${item} will be briefly ${vm ? 'shut down' : 'stopped'} for this.`,
      uploadHint: (item: string, target: string, done: string, total: string, remaining: string, limit: string | null) =>
        `${item} is being uploaded to ${target} for the first time, ${done} of ${total} read, ${remaining}${limit === null ? '' : ` at no more than ${limit}`}.`,
      uploadStalled: (item: string, target: string, days: number) =>
        `The first upload of ${item} to ${target} has made no progress ${sinceDays(days)}. Press “Back up now” for ${item} to keep it going.`,
      shrunk: (name: string) =>
        `“${name}” is much smaller than before. Is a disk missing? The app keeps the old versions until you confirm that the folder is meant to be this small. To do that, open the folder in the Overview.`,
      // Docker containers (stage 4, Design 8).
      containerStartFailed: (name: string) =>
        `${name} couldn’t be started again after the backup. Start it in Unraid under “Docker”; there you can also see what is wrong.`,
      dockerUnreachable: 'The app can’t reach Docker. Your containers aren’t being backed up. Under “Docker” you can see what is missing.',
      containerGone: (name: string) =>
        `${name} no longer exists in Docker. Turn it off under “Docker” or remove it; if it has a new name now, turn it on under the new name.`,
      containerPaused: (name: string) => `${name} is paused and isn’t backed up like this.`,
      // VMs (stage 5, Design 8 and 10).
      vmRestoreIncomplete: (name: string) =>
        `Restoring ${name} was interrupted. ${name} stays off and isn’t backed up. Restore it again under “Restore”.`,
      vmStartFailed: (name: string) =>
        `${name} couldn’t be started again after the backup. Start it in Unraid under “VMs”; there you can also see what is wrong.`,
      libvirtUnreachable: 'The app can’t reach VM management. Your VMs aren’t being backed up. Under “VMs” you can see what is missing.',
      vmGone: (name: string) => `${name} no longer exists in Unraid. Turn it off under “VMs” or remove it; its backups stay.`,
      vmPaused: (name: string) => `${name} is paused or asleep and isn’t backed up like this.`,
      // State and notifications (stage 6, Design 3.3).
      targetUnreachable: (target: string, days: number) =>
        `${target} has been unreachable ${sinceDayEn(days)}. Backups to it fail until it can be reached again.`,
      // Stage 8 (Design 2.8): both name “Change access”; server/src/notify/texts.ts says the same.
      targetRefusedAuth: (target: string) =>
        `${target} refuses the app’s sign-in. Backups to it fail until the access details are right again. You enter new ones under “Settings” › “Destinations” with “Change access”.`,
      targetRefusedS3: (target: string) =>
        `The provider of ${target} refuses the access key. Backups to it fail until the key may read and write this bucket again. You enter a new access key under “Settings” › “Destinations” with “Change access”.`,
      targetHostKey: (target: string) =>
        `${target} now identifies itself with a different key than before. The app doesn’t back up to it until this is sorted out. If that is intended, set up the destination again.`,
      neverBackedUp: (item: string, target: string, days: number) =>
        `${item} has never been backed up to ${target}, although the first backup was due ${dueDayEn(days)}.`,
      /** `free`, `total`: finished sizes (formatBytes). */
      almostFull: (target: string, free: string, total: string) =>
        `Only ${free} of ${total} is left on ${target}. If it is full, backups to it will fail.`,
      sourceMissing: (item: string) =>
        `The app can’t find the folder ${item}. Is the disk there? Until it is, the folder isn’t backed up; its backups stay.`,
      unreadableItem: (item: string) =>
        `Not all files of ${item} could be read during the last backup. The log says which.`,
      /** Etappe 21. `now`, `usual`: finished sizes (formatBytes). */
      grown: (item: string, target: string, now: string, usual: string) =>
        `The last backup of ${item} to ${target} had ${now} of new data; before that it was ${usual} at most. If you added or changed a lot, that is fine. If not, check that your files there are still as they should be.`,
      slow: (item: string, target: string, times: number) =>
        `The last backup of ${item} to ${target} took about ${times} times as long as the longest one before it. If it stays like this, check whether a disk or the connection has become slow.`,
      pairWarning: (item: string, target: string) =>
        `${item} was backed up to ${target}, but with warnings. The log says which.`,
      /** `day`: “today”, “yesterday” or “on 3 Dec” (formatDayWord); `clock`: “03:12” (formatTimeOfDay). */
      runWarning: (day: string, clock: string) =>
        `The backup ${day} at ${clock} had warnings that don’t concern a single item, for example while cleaning up. The log says which.`,
      notifyFailingEmail: (days: number) =>
        `Email notifications haven’t been arriving ${sinceDayEn(days)}. Under “Settings” › “Notifications” you can see what is wrong.`,
      notifyFailingHa: (days: number) =>
        `Notifications to Home Assistant haven’t been arriving ${sinceDayEn(days)}. Under “Settings” › “Notifications” you can see what is wrong.`,
      notifyFailingOver: (name: string, days: number) =>
        `Notifications over ${name} haven’t been arriving ${sinceDayEn(days)}. Under “Settings” › “Notifications” you can see what is wrong.`,
      noTargetItem: (item: string) =>
        `${item} is turned on but has no destination selected. Open ${item} and choose “${whereAndHowLongText}”.`,
      // Emergency and care (stage 7, Design 4.9). `day` as at runWarning (formatDayWord), `clock` formatTimeOfDay.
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
        `${target} hasn’t been cleaned up ${sinceDayEn(days)}. Backups continue, but old versions stay and take up space. The log says why.`,
      appSettingsFailing: (target: string, days: number) =>
        `The app’s settings haven’t been reaching ${target} ${sinceDayEn(days)}. Backups aren’t affected. The log says why.`,
      checkOverdue: (target: string, days: number) =>
        `${target} hasn’t been checked ${sinceDays(days)}. Under “Settings” › “Destinations” you can choose “Check now”.`,
      /** The button behind the first sentence when more reasons stand (Design 4.2); `n`: the others. */
      more: (n: number) => (n === 1 ? 'and 1 more' : `and ${n} more`),
      less: 'show less',
    },
    /** While a container is stopped, started or waited for (“healthy”), in the box of the running backup. */
    live: {
      stopping: (name: string) => `${name} is being stopped …`,
      starting: (name: string) => `${name} is being started …`,
      waitingHealthy: (name: string) => `${name} is waiting for “healthy” …`,
      /** A VM is shut down: the seconds waited so far and the seconds it gets. */
      shuttingDown: (name: string, seconds: number, wait: number) => `${name} is being shut down … (${seconds} of ${wait} s)`,
    },
    running: {
      title: 'Backup running',
      item: (name: string, index: number, count: number) => `${name}, ${index} of ${count}`,
      /** When the run names no entry. */
      count: (index: number, count: number) => `${index} of ${count}`,
      waiting: (n: number) => (n === 1 ? '1 more waiting' : `${n} more waiting`),
      toTarget: (item: string, target: string) => `${item} to ${target}`,
      firstUploadTitle: (item: string, target: string) => `${item} to ${target}, first upload`,
      progressLimit: (limit: string) => `at no more than ${limit}`,
      /** How far a first upload is while it runs; `limit` null: without a limit. */
      progress: (done: string, total: string, remaining: string, limit: string | null) =>
        `${done} of ${total}, ${remaining}${limit === null ? '' : ` at no more than ${limit}`}.`,
      progressRead: (done: string, total: string, added: string | null, remaining: string, limit: string | null) =>
        `${done} of ${total} read${added === null ? '' : `, ${added} of it newly uploaded so far`}, ${remaining}${limit === null ? '' : ` at no more than ${limit}`}.`,
      yieldNote: (time: string, target: string) => `At ${time} it makes room for the backup to ${target} and then continues.`,
      restarting: (item: string, target: string, limit: string) => `${item} to ${target}: the limit is now ${limit}, continuing shortly.`,
      /** The limit was taken away: no number to name. */
      restartingNoLimit: (item: string, target: string) => `${item} to ${target}: the limit has been removed, continuing shortly.`,
      rereading: (done: string, of: string) => `reading up to where it left off: ${done} of ${of}`,
    },
    /** Stage 7, Design 4.7 (t.status.checking, N4): while a part of a target is checked; no percentage. */
    checking: (target: string, part: number, parts: number, duration: string) => `Checking ${target}: part ${part} of ${parts}, for ${duration}`,
    /** The headline of the box while a part of a target is checked: a check is no backup (like `cleaningUp.title`). */
    /** Etappe 21: while files are restored on trial. */
    trying: (target: string, duration: string) => `Test restore of files from ${target}, for ${duration}`,
    checkingTitle: 'Checking destination',
    /** While a run cleans up a target: in place of the entry it backs up. */
    cleaningUp: {
      /** Stage 7, Design 5 point 2 (t.status.pruning, N4): how long the clean-up runs. */
      since: (target: string, duration: string) => `Cleaning up ${target}, for ${duration}`,
      title: 'Cleaning up destination',
      text: (target: string) =>
        `“${target}” is being cleaned up. All backups wait until it is done. A clean-up can’t be cancelled; for a large destination it can take an hour or longer.`,
    },
    /** Entries switched on and backed up, out of all entries of the area. */
    summary: (backedUp: number, total: number) => `${backedUp} of ${total} backed up`,
    columns: { lastBackup: 'Last backup', duration: 'Duration' },
    /** The groups of the folders by their state, in this order; also “Needs attention” in the head of Docker and VMs. */
    groups: { attention: 'Needs attention', running: 'Still running', ok: 'OK', off: 'Turned off' },
    switchLabel: (name: string) => `Back up ${name}`,
    subfoldersSome: (selected: number, total: number) => `${selected} of ${total} subfolder${total === 1 ? '' : 's'}`,
    subfoldersAll: (total: number) => (total === 1 ? 'the 1 subfolder' : `all ${total} subfolders`),
    /** Behind the name of a share whose subfolders are entries, not the share itself: how many are. */
    onlySubfolders: (n: number) => (n === 1 ? 'only 1 subfolder' : `only ${n} subfolders`),
    notBackedUp: 'not backed up',
    waitingFirst: 'waiting for the first backup',
    /** The last backup of a target line in an opened entry when files could not be read: always in words, never the colour alone. */
    incomplete: (ago: string) => `${ago}, incomplete`,
    /** The folder shrank to less than half: its old states are held until the owner confirms. */
    shrunk: (ago: string) => `${ago}, much smaller than before`,
    sourceMissing: 'Folder not found',
    /** A size not known yet: an en dash. */
    unknownSize: '–',
    empty: {
      folders: 'No folders selected yet.',
      docker: 'Docker reports no containers.',
      vms: 'There is no VM on this server.',
    },
    change: 'change',
    noSubfolders: 'No subfolders.',
    /** Below the subfolders of an opened row, with quotation marks on both sides. */
    alsoBackedUp: (name: string) =>
      `Files directly in “${name}” and new subfolders are backed up too.`,
    remove: 'Remove',
    removeTitle: (name: string) => `Remove “${name}”?`,
    removeText: 'The folder will no longer be backed up.',
    /** The two choices of the question before removing a folder. */
    removing: {
      keep: 'Keep backups',
      keepText:
        'The existing backups stay in the destination. You will find them afterwards on the “Restore” page, on the “Folders” tab under “Removed items …”, and can restore files or delete individual versions there.',
      delete: 'Delete backups',
      deleteTextTargets: (targets: string) =>
        `All versions of this folder in ${targets} will be deleted. This can’t be undone. Cleaning up frees the space; to do it right away, use “Clean up now” under “Settings”.`,
      targetMissing: (target: string) => `${target} isn’t reachable right now. The app hasn’t deleted anything. Try again later.`,
      /** The check of a target ran out of time: built as targetMissing. */
      targetTimedOut: (target: string) => `${target} didn’t answer in time. The app hasn’t deleted anything. Try again later.`,
      partlyDeleted: (deleted: string, notDeleted: string) =>
        `Deleted in: ${deleted}. Not deleted in: ${notDeleted}. The folder wasn’t removed. Try again; the app will then delete the rest.`,
      noTarget: 'No versions of this folder are in any destination yet. There is nothing to delete.',
      /** A target in the list of deleteTextTargets that holds a begun first upload of the folder and no finished state. */
      uploadOnly: (target: string) => `${target} (first upload, no finished version yet)`,
      typeName: (name: string) => `To confirm, enter the name of the folder: ${name}`,
      nameLabel: 'Name of the folder',
      submitDelete: 'Remove and delete backups',
      busy: 'Deleting backups … This can take a few minutes.',
    },
    /** The same question for a container: the sentences that name the folder, and the one on where the kept backups are shown. */
    removingContainer: {
      removeText: 'The container will no longer be backed up.',
      keepText:
        'The existing backups stay in the destination. You will find them afterwards on the “Restore” page, on the “Docker” tab under “Files of a removed container …”, and can restore files or delete individual versions there.',
      deleteTextTargets: (targets: string) =>
        `All versions of this container in ${targets} will be deleted. This can’t be undone. Cleaning up frees the space; to do it right away, use “Clean up now” under “Settings”.`,
      partlyDeleted: (deleted: string, notDeleted: string) =>
        `Deleted in: ${deleted}. Not deleted in: ${notDeleted}. The container wasn’t removed. Try again; the app will then delete the rest.`,
      noTarget: 'No versions of this container are in any destination yet. There is nothing to delete.',
      /** The refusals of the removal as the codes say them for a folder, with “container” for “folder”. */
      failures: {
        target_unreachable: 'The destination isn’t reachable. Is the disk mounted? The container wasn’t removed.',
        backups_not_deleted:
          'The backups couldn’t be deleted completely. The container wasn’t removed. Try again; the container’s log has more.',
        target_timed_out:
          'The destination didn’t answer in time. Check whether the disk is mounted and try again. The container wasn’t removed.',
        backups_partly_deleted:
          'The backups couldn’t be deleted in all destinations. The container wasn’t removed. Try again; the app will then delete the rest.',
      } as Readonly<Record<string, string>>,
      typeName: (name: string) => `To confirm, enter the name of the container: ${name}`,
      nameLabel: 'Name of the container',
    },
    removingVm: {
      removeText: 'The VM will no longer be backed up.',
      keepText:
        'The existing backups stay in the destination. You will find them afterwards on the “Restore” page, on the “VMs” tab under “Removed items …”, and can restore the whole VM or individual files there, or delete individual versions.',
      deleteTextTargets: (targets: string) =>
        `All versions of this VM in ${targets} will be deleted. This can’t be undone. Cleaning up frees the space; to do it right away, use “Clean up now” under “Settings”.`,
      partlyDeleted: (deleted: string, notDeleted: string) =>
        `Deleted in: ${deleted}. Not deleted in: ${notDeleted}. The VM wasn’t removed. Try again; the app will then delete the rest.`,
      noTarget: 'No versions of this VM are in any destination yet. There is nothing to delete.',
      /** The refusals of the removal as the codes say them for a folder, for a VM. */
      failures: {
        target_unreachable: 'The destination isn’t reachable. Is the disk mounted? The VM wasn’t removed.',
        backups_not_deleted:
          'The backups couldn’t be deleted completely. The VM wasn’t removed. Try again; the container’s log has more.',
        target_timed_out:
          'The destination didn’t answer in time. Check whether the disk is mounted and try again. The VM wasn’t removed.',
        backups_partly_deleted:
          'The backups couldn’t be deleted in all destinations. The VM wasn’t removed. Try again; the app will then delete the rest.',
      } as Readonly<Record<string, string>>,
      typeName: (name: string) => `To confirm, enter the name of the VM: ${name}`,
      nameLabel: 'Name of the VM',
    },
    /** In the opened row while the old states of a folder that shrank are held: what confirming does. */
    shrunkText:
      'The folder is much smaller than before. Until you confirm, or the folder is at least half its earlier size again, the app removes no old versions of it. Once you confirm, it starts removing old versions again, as set under “How long to keep”, from the next backup that went OK; only cleaning up frees the space. Confirm only if the folder is really meant to be this small, for example because you deleted files or deselected subfolders; if a disk is missing, connect it again.',
    confirmSmall: 'The folder is meant to be this small',
    shrunkTextContainer:
      'The container is much smaller than before. Until you confirm, or the container is at least half its earlier size again, the app removes no old versions of it. Once you confirm, it starts removing old versions again, as set under “How long to keep”, from the next backup that went OK; only cleaning up frees the space. Confirm only if the container is really meant to be this small, for example because you deleted files or left out folders; if a disk is missing, connect it again.',
    confirmSmallContainer: 'The container is meant to be this small',
    addFolder: {
      title: 'Add folder',
      choose: 'Choose folder',
      subfoldersOf: (name: string) => `Subfolders of “${name}”`,
      hint: 'What you deselect isn’t backed up. New subfolders are added automatically.',
      /** Under the picker while no folder was added in this opening. */
      noneChosen: 'Tick the folders you want to back up; the tick adds them right away. Click a name to see what is inside.',
      /** The heading of the folders added in this opening, read out when it changes. */
      addedCount: (n: number) => (n === 1 ? '1 folder added' : `${n} folders added`),
      allSubfolders: 'all subfolders',
      deselectedCount: (n: number) => (n === 1 ? '1 subfolder deselected' : `${n} subfolders deselected`),
      /** Opens the subfolders of a folder added below its row. */
      deselect: 'Deselect subfolders',
      remove: 'Remove',
      removeNamed: (name: string) => `Remove ${name}`,
      /** The one button of the dialog: everything is stored already, it only closes. */
      done: 'Done',
      /** Etappe 17: the appdata folder itself is never added. The note in its row, and the sentence inside it. */
      appdataNote: 'never backed up as a whole',
      appdataWhy:
        'The app never backs up the whole appdata folder. Choose the folders inside it that you want to back up; the app backs up a container’s data together with the container under “Docker”.',
      /** Etappe 21: the boot drive of Unraid, below the picker. */
      stick: {
        title: 'Unraid flash drive',
        text: 'The flash drive holds the settings of Unraid, the license, the users and the templates of your containers. If it breaks, you set up a new one with this backup.',
        secret:
          'This includes encrypted passwords and access keys. In the destination everything is encrypted; but anyone who has your backup password or can sign in to this app can get at it. You can only restore the flash drive to another folder, never directly onto it.',
        add: 'Back up flash drive',
        missing:
          'The app can’t see the flash drive: its container is missing the mount “Unraid flash drive”. Add it as a path in Unraid under “Docker” for the app’s container: container path /boot, host path /boot, access mode “Read Only”.',
      },
      /** A tick was refused: the folder's name before the reason. */
      failedFor: (name: string, reason: string) => `“${name}”: ${reason}`,
      /** Above the ticks of the targets. */
      saveIn: 'Back up to',
      onlyTarget: (target: string, rhythm: string) => `Backed up to ${target}, ${rhythm}.`,
    },
    target: {
      /** One sentence without targets; the middle part is a link to the settings. */
      noTargets: { before: 'First set up a destination under ', link: 'Settings', after: '.' },
    },
    /** The head of the folders area: the targets with their rhythm, then “change” to the settings. */
    noTarget: 'no destination yet',
    headTargets: (parts: string) => parts,
    headPart: (target: string, rhythm: string) => `${target} ${rhythm}`,
    /** The state words of an entry in the group “Still running” while its first upload to a target is not complete. */
    firstUploadMark: (target: string) => `first upload: ${target}`,
    pairNext: (when: string) => `next ${when}`,
    pairManual: 'Manually only',
    pairLast: (ago: string) => `last success ${ago}`,
    firstUpload: (done: string, total: string, remaining: string, limit: string | null) =>
      `first upload: ${done} of ${total} read, ${remaining}${limit === null ? '' : ` at no more than ${limit}`}.`,
    firstUploadNotSafe: (item: string) => `Until it is done, ${item} isn’t yet backed up there.`,
    firstUploadPaused: (done: string, total: string) =>
      `first upload paused: ${done} of ${total} read. It continues after the next scheduled backup.`,
    firstUploadPausedManual: (done: string, total: string) =>
      `first upload paused: ${done} of ${total} read. It continues with “Back up now”.`,
    firstUploadStalledRow: (done: string, total: string) =>
      `first upload isn’t making progress: ${done} of ${total} read. Press “Back up now” to keep it going.`,
    overdueRow: (target: string, days: number) => `${target} not backed up ${sinceDays(days)}`,
    /** A pair never backed up although its first backup was due (Design 4.4). */
    neverRow: (target: string) => `${target} never`,
    /** A pair whose last run had warnings (Design 4.4). */
    warningRow: (target: string) => `${target} with warnings`,
    overdueOpen: (target: string, days: number) => `${target}: not backed up ${sinceDays(days)}`,
    failedRow: (target: string) => `${target} failed`,
    /** The state of a pair whose USB drive is missing (yellow). */
    usbMissingPair: 'USB drive missing',
    incompleteRow: (target: string) => `${target} incomplete`,
    stalledRow: (target: string) => `${target} not making progress`,
    /**
     * Etappe 17: the destinations of an entry in its row, each with the shape of its state. The name of that line, and
     * the short words of a state: read out and in the tooltip, the shape says them to the eye.
     */
    targetsLabel: 'Destinations',
    targetMark: {
      ok: 'OK',
      waiting: 'no backup yet',
      unreadable: 'incomplete',
      overdue: 'overdue',
      failed: 'failed',
      first_upload: 'still running',
      first_upload_paused: 'paused',
      first_upload_stalled: 'not making progress',
      usb_missing: 'USB drive missing',
      never: 'never backed up',
      warning: 'with warnings',
    },
    /** The same for an entry that is switched off: where it would go, without a state. */
    targetMarkOff: 'turned off',
    retentionSame: 'How long to keep: same as the destination',
    retentionOwn: (d: number, w: number, m: number) =>
      `How long to keep: its own numbers (${d} daily, ${w} weekly, ${m} monthly versions), in all destinations`,
    former: (target: string) => `Older versions in ${target}. The app no longer removes anything there.`,
    whereAndHowLong: whereAndHowLongText,
    /** Beside the row of a folder that ticks no target, while targets are set up: why it cannot be backed up. */
    noTargetTickedItem: `This folder has no destination selected. Choose “${whereAndHowLongText}”.`,
    /** The same beside a container or a VM. */
    noTargetTickedUnit: `No destination selected. Choose “${whereAndHowLongText}”.`,
    nextBackupWith: (when: string, target: string) => `${when} · ${target}`,
    /** Stage 9 (E9-4): the due kinds do not cover every kind with entries in the target. */
    nextBackupWithAreas: (when: string, target: string, areas: string[]) => `${when} · ${target} (${joinNames(areas)})`,
    /** The dialog “<folder>: where and how long”. */
    folderDialog: {
      title: (item: string) => `${item}: where and how long`,
      targets: 'Destinations',
      retention: 'How long to keep',
      sameAsTarget: 'Same as the destination',
      own: 'Own',
      targetNumbers: (parts: string) => parts,
      allTargets: (item: string) => `Applies in all destinations of ${item}.`,
      /** `adverb`: the word of rhythm.weekdays (“Mondays”), `plural` of settings.when.weekdayPlurals; “only on Mondays”. */
      sundayHint: (target: string, adverb: string, n: number, plural: string) =>
        `In the destination “${target}”, which backs up only on ${adverb}, “${n} daily” means: ${lastWeekdays(n, plural)}.`,
      everyDaysHint: (target: string, days: number, n: number) =>
        `In the destination “${target}”, which backs up every ${days} days, “${n} daily” means: ${lastBackups(n)}, so about ${days * n} days.`,
      atLeastOne: 'Choose at least one destination.',
      confirmDropped: (item: string, target: string) =>
        `${item} has versions in ${target}. They stay there, and you can still restore them. The app no longer removes old versions there.`,
      /** `measured`: the speed is the one last measured at the target, not its limit. */
      confirmUpload: (size: string, target: string, speed: string, duration: string, measured: boolean) =>
        `The first backup uploads up to ${size} to ${target}. At ${measured ? 'about' : 'no more than'} ${speed}, that takes ${duration} in one go. Other backups still run in the meantime: the upload pauses for them and continues afterwards.`,
      /** Without a limit or a measurement, or without the size of the folder: no duration. */
      confirmUploadSize: (size: string, target: string) => `The first backup uploads up to ${size} to ${target}.`,
      /** `picked`: how many of the subfolders are picked, when some are deselected; null for the whole folder. */
      confirmUploadNoSize: (target: string, picked: { selected: number; total: number } | null) =>
        picked === null
          ? `The first backup uploads the whole folder to ${target}.`
          : `The first backup uploads ${picked.selected} of ${picked.total} subfolders and the files directly in the folder to ${target}.`,
      confirmUploadUnknown: 'How long it takes depends on your connection. The overview shows it as soon as it is running.',
      confirmUploadOthers: 'Other backups still run in the meantime: the upload pauses for them and continues afterwards.',
      firstBackupWhen: 'The first backup comes with the next run of the destination or with “Back up now”.',
      confirmSmaller: (targets: string, item: string) =>
        `At the next backup in ${targets}, the app removes older versions of ${item} that, by the new numbers, no longer stay. That can be many at once. Cleaning up frees the space.`,
      /** The target of the list was removed meanwhile. */
      targetGone: 'A destination you chose no longer exists. Check the selected boxes and save again.',
    },
  },
  /** The part “Schedule” of a form; the dialogs of the settings use it. */
  scheduleFields: {
    groupLabel: 'Schedule',
    kinds: { manual: 'Manually only', daily: 'Daily', weekdays: 'On certain weekdays', everyDays: 'Every few days', monthly: 'Monthly' },
    time: 'Time',
    timeHint: 'The time of the server applies.',
    manualHint: 'Backups only happen when you choose “Back up now”.',
    /** Monday first. */
    weekdays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
    day: 'Day of the month',
    dayHint: 'If a month doesn’t have this day, the backup runs on its last day.',
    everyDaysBefore: 'Every',
    everyDaysMiddle: 'days at',
    everyDaysAfter: '.',
    /** For the screen reader. */
    daysLabel: 'Number of days',
    /** `when`: “today 22:00” or “tomorrow 02:00” (t.time.today, t.time.tomorrow). */
    firstTime: (when: string) => `The first time: ${when}.`,
    errors: {
      noWeekday: 'Choose at least one weekday.',
      time: 'Enter a time.',
      day: 'The day must be between 1 and 31.',
      days: 'Please enter a whole number from 2 to 30.',
    },
  },
  /** The part “How long to keep” of a form. */
  retentionFields: {
    /** At most this many of each kind: while a kind is not full yet, the oldest state takes one of its free places. */
    intro:
      'For each folder, up to this many versions are kept. The app removes the rest after every backup that went OK. It removes nothing from a folder that is turned off.',
    /** The sentence for the parts of Docker and VMs of a target (the entries are containers and VMs, not folders). */
    introDocker:
      'For each container, up to this many versions are kept. The app removes the rest after every backup that went OK. It removes nothing from a container that is turned off.',
    introVms:
      'For each VM, up to this many versions are kept. The app removes the rest after every backup that went OK. It removes nothing from a VM that is turned off.',
    daily: 'Daily versions',
    weekly: 'Weekly versions',
    monthly: 'Monthly versions',
    example:
      'Example: 7 daily versions means that for each of the last 7 days with a backup, the last version is kept.',
    spaceHint:
      'Cleaning up frees the space of removed versions. The app cleans up by itself when the last clean-up was about a week ago: a destination at home after a backup, a destination over the internet in its own scheduled backup. Under “Settings” you can also clean up a destination right away.',
    errors: {
      numbers: 'Enter whole numbers from 0 to 999.',
      allZero: 'At least one of the three numbers must be greater than 0.',
    },
  },
  /** The rhythm of a schedule in few words (formatRhythm). */
  rhythm: {
    /** Monday first. */
    weekdays: ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'],
    daily: (time: string) => `daily at ${time}`,
    /**
     * `days`: the names from `weekdays`, joined with ", " by formatRhythm; the last comma becomes “and”:
     * “Mondays at 03:00”, “Mondays and Thursdays at 03:00”, “Mondays, Tuesdays, … and Sundays at 03:00”.
     * The same words stand after “only on” in the hints under the numbers of how long to keep.
     */
    weekdaysAt: (days: string, time: string) => `${days.replace(/, ([^,]*)$/, ' and $1')} at ${time}`,
    everyDays: (days: number, time: string) => `every ${days} days at ${time}`,
    monthly: (day: number, time: string) => `monthly on day ${day} at ${time}`,
    manual: 'manually only',
  },
  copy: {
    /** “The Where and how long window”: the sentence about the source; `vm`: shut down instead of stopped. */
    plan: (name: string, source: string, targets: string[], vm: boolean) =>
      `${name} is backed up to ${source} and ${vm ? 'shut down' : 'briefly stopped'} for that. ${joinNames(targets)} ${targets.length === 1 ? 'gets' : 'get'} a copy of this version afterwards, ${targets.length === 1 ? 'on its own schedule' : 'each destination on its own schedule'}; ${name} keeps running meanwhile.`,
    /** `duration`: the phrase of formatDurationEstimate (“about 9 hours”, “less than an hour”); no “about” before it. */
    firstEstimate: (target: string, size: string, limit: string, duration: string, name: string) =>
      `The first copy to ${target} uploads about ${size}. At no more than ${limit}, that takes ${duration}. ${name} keeps running.`,
    firstEstimateNoLimit: (target: string, size: string, duration: string, name: string) =>
      `The first copy to ${target} uploads about ${size}. Calculated at 10 Mbit/s, that takes ${duration}. ${name} keeps running.`,
    firstEstimateNoSize: (target: string, source: string, name: string) =>
      `How much the first copy to ${target} uploads, the app knows after the first backup to ${source}. ${name} keeps running.`,
    /** Saved, the source has a version, but the size has not been read yet (or could not be read yet). */
    firstEstimatePending: (target: string, source: string, name: string) =>
      `How much the first copy to ${target} uploads, the app doesn’t know yet; it reads it from the version in ${source}. ${name} keeps running.`,
    /** A destination ticked here for the first time (CL12): the size appears in this window after saving. */
    firstEstimateAfterSave: (target: string, name: string) =>
      `The first copy to ${target} uploads everything once. How much that is and how long it takes appears here after saving. ${name} keeps running.`,
    /** The source is no disk on the server (over the internet, or a NAS or PC): the app reads no size (CD30), so the sentence promises none. */
    firstEstimateNever: (target: string, source: string, name: string) =>
      `How much the first copy to ${target} uploads, the app doesn’t say in advance, because ${source} isn’t a disk on the server. ${name} keeps running.`,
    /** The line of a paused first copy. */
    firstCopyPaused: (target: string, done: string, total: string) =>
      `First copy to ${target} paused: ${done} of ${total}. It continues after the next scheduled backup.`,
    firstCopyPausedManual: (target: string, done: string, total: string) =>
      `First copy to ${target} paused: ${done} of ${total}. It continues with “Back up now”.`,
    firstCopyStalled: (target: string, done: string, total: string, name: string, vm: boolean) =>
      `First copy to ${target} isn’t making progress: ${done} of ${total}. Press “Back up now” to keep it going; ${name} will be briefly ${vm ? 'shut down' : 'stopped'} for this.`,
    mismatch: (target: string, source: string, size: string) =>
      `${target} splits files differently than ${source}. Copies take up to ${size} more space there until older versions drop out.`,
    /** CP17: without a known size. */
    mismatchNoSize: (target: string, source: string) =>
      `${target} splits files differently than ${source}. Copies take more space there until older versions drop out.`,
    rarerSource: (source: string, target: string, name: string, vm: boolean) =>
      `${source} backs up less often than ${target}. For ${target}, the version from ${source} is therefore usually too old, and the app ${vm ? 'shuts down' : 'stops'} ${name} itself for this.`,
    /** Settings › Destinations: does the destination fit the source that is copied from. */
    fits: {
      yes: (source: string) => `Fits ${source}: copies from there don’t take up space twice.`,
      no: (source: string) =>
        `Doesn’t fit ${source}: copies from there take up more space here until older versions drop out. The only way to change this is to set up the destination again; its versions are lost in doing so. Usually it isn’t worth it.`,
      unknown: (source: string) => `Whether it fits ${source}, the app knows after the next check.`,
    },
    /** `source` null: the source is removed. */
    copiedTitle: (last: string, stateTime: string, source: string | null) =>
      `last ${last} · version from ${stateTime}, copied from ${source === null ? 'a removed destination' : source}`,
    /** `remaining`: the phrase of formatRemaining (“about 3 hours left”); null: no duration known. */
    firstCopy: (target: string, done: string, total: string, remaining: string | null) =>
      `First copy to ${target}: ${done} of ${total}${remaining === null ? '' : `, ${remaining}`}`,
    firstCopyTitle: (item: string, source: string, target: string) => `${item} from ${source} to ${target}, first copy`,
    firstCopyMark: (target: string) => `first copy: ${target}`,
    /** The box of the running backup; `percent` whole number 0 to 100, null: unknown. */
    live: (name: string, source: string, target: string, percent: number | null) =>
      `${name}: copy from ${source} to ${target} …${percent === null ? '' : ` ${percent}%`}`,
  },
  notifyFailureShort: {
    mail_address_unknown: 'the connection to the mail server doesn’t work',
    mail_unreachable: 'the mail server isn’t answering',
    mail_timeout: 'the mail server isn’t answering in time',
    mail_tls_failed: 'the connection to the mail server doesn’t work',
    mail_cert_untrusted: 'the certificate isn’t accepted',
    mail_cert_name: 'the certificate isn’t accepted',
    mail_cert_expired: 'the certificate isn’t accepted',
    mail_cert_changed: 'the certificate isn’t accepted',
    mail_no_starttls: 'the connection to the mail server doesn’t work',
    mail_auth_unsupported: 'the connection to the mail server doesn’t work',
    mail_auth_failed: 'the sign-in was refused',
    mail_auth_required: 'the connection to the mail server doesn’t work',
    mail_sender_refused: 'the sender is refused',
    mail_recipient_refused: 'the recipient is refused',
    mail_refused: 'the message is refused',
    mail_busy: 'the mail server is busy',
    mail_protocol: 'the connection to the mail server doesn’t work',
    ha_address_unknown: 'the connection to Home Assistant doesn’t work',
    ha_unreachable: 'Home Assistant isn’t answering',
    ha_timeout: 'Home Assistant isn’t answering in time',
    ha_tls_failed: 'the connection to Home Assistant doesn’t work',
    ha_cert_untrusted: 'the certificate isn’t accepted',
    ha_cert_name: 'the certificate isn’t accepted',
    ha_cert_expired: 'the certificate isn’t accepted',
    ha_cert_changed: 'the certificate isn’t accepted',
    ha_not_ha: 'the connection to Home Assistant doesn’t work',
    ha_token_refused: 'Home Assistant refuses the access token',
    ha_forbidden: 'the connection to Home Assistant doesn’t work',
    ha_service_missing: 'Home Assistant no longer knows the destination',
    ha_no_services: 'the connection to Home Assistant doesn’t work',
    ha_error: 'the connection to Home Assistant doesn’t work',
    telegram_address_unknown: 'the connection to Telegram doesn’t work',
    telegram_unreachable: 'Telegram isn’t answering',
    telegram_timeout: 'Telegram isn’t answering in time',
    telegram_tls_failed: 'the connection to Telegram doesn’t work',
    telegram_token_refused: 'Telegram refuses the bot token',
    telegram_chat_not_found: 'Telegram doesn’t know the chat',
    telegram_blocked: 'the bot isn’t allowed to write to the chat',
    telegram_busy: 'Telegram is busy',
    telegram_in_use: 'the connection to Telegram doesn’t work',
    telegram_no_chats: 'the connection to Telegram doesn’t work',
    telegram_error: 'the connection to Telegram doesn’t work',
    push_address_unknown: 'the address of the service doesn’t exist',
    push_unreachable: 'the service isn’t answering',
    push_timeout: 'the service isn’t answering in time',
    push_tls_failed: 'the encrypted connection doesn’t work',
    push_token_refused: 'the service refuses the access',
    push_not_found: 'the service doesn’t know the destination',
    push_busy: 'the service is busy',
    push_error: 'the connection to the service doesn’t work',
    expired: 'the app was shut down for too long',
  } satisfies Record<NotifyFailureCode, string>,
  excludeFolders: {
    open: 'Leave out folders …',
    title: 'Leave out folders',
    text: 'Ticked folders are no longer backed up. That saves space and time. After a restore they are missing.',
    textSmall: 'Older versions keep them until the setting “How long to keep” removes those versions.',
    count: (n: number) => (n === 0 ? 'No folder is left out.' : n === 1 ? '1 folder is left out.' : `${n} folders are left out.`),
    backUpAgain: (name: string) => `Back up ${name} again`,
    /** The words on that button; its name is the one above. */
    backUpAgainShort: 'back up again',
    apply: 'Apply',
    leftOut: 'Left out:',
    leftOutDeeper: 'Left out on deeper levels:',
    noEffect: 'No effect, the path no longer belongs to the container:',
    countWithSize: (n: number, size: string) =>
      n === 1 ? `1 folder is left out, together about ${size}.` : `${n} folders are left out, together about ${size}.`,
    sizesReading: (read: number, shown: string) =>
      `Reading the sizes from the last backup …${read === 0 ? '' : read === 1 ? ' (1 entry)' : ` (${shown} entries)`}. With very many files this takes minutes. You can already choose.`,
    sizesReady: (when: string) => `Sizes from the backup of ${when}.`,
    sizesTooDeep: 'The app keeps no sizes this deep.',
    sizesNone: 'No backup yet: sizes come after the first one.',
    sizesBusy: 'The destination is busy right now. The sizes come as soon as it is free.',
    sizesUnreachable: 'The destination cannot be reached right now: no sizes.',
    sizesFailed: 'The sizes could not be read.',
  },
};
