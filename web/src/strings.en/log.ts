import type { CopyDirectReason, CopyFailReason, FailureReason, RunKind, RunResult } from '@api';
import type { Texts } from '../strings.de.ts';
import {
  minutesOf,
  pathStatusTexts,
  vmDiskReasonTexts,
  vmNotSavedReasonTexts,
  wholeGoneAfter,
  wholeGoneNoTemplate,
  wholeRestoreChanged,
} from './base.ts';

export const logPart: Pick<Texts, 'log'> = {
  log: {
    title: 'Log',
    empty: 'No runs yet. Every backup is listed here with its result and how long it took.',
    columns: {
      startedAt: 'Time',
      trigger: 'Started by',
      areas: 'Areas',
      result: 'Result',
      duration: 'Duration',
      newBytes: 'Newly backed up',
    },
    trigger: { manual: 'Manually', schedule: 'Schedule', resume: 'Upload resumed' },
    /** In place of who started it, for a run that is no backup. */
    kinds: {
      delete: 'Delete backups', prune: 'Clean up', restore: 'Restore', download: 'Download', delete_states: 'Delete versions',
      recovery: 'Recovery', notify: 'Notification',
      check: 'Check', connect: 'Take over',
    } satisfies Record<Exclude<RunKind, 'backup'>, string>,
    /** The step `interrupted` in a record of a deletion: what a stop or a restart left. */
    interruptedDelete:
      'The deletion was interrupted because the app was stopped or restarted. Some of the versions may already be deleted. The folder wasn’t removed.',
    /** The step `interrupted` in a record of a clean-up. */
    interruptedPrune:
      'The clean-up was interrupted because the app was stopped or restarted. The backups are complete; the next clean-up will catch up.',
    result: {
      ok: 'OK',
      warning: 'Warning',
      error: 'Error',
      cancelled: 'Cancelled',
      interrupted: 'Interrupted',
    } satisfies Record<RunResult, string>,
    /** A run without a result that has begun. */
    running: 'running',
    /** A run without a result that waits for its turn. */
    waiting: 'waiting',
    /** A value that is not known (yet): an en dash. */
    none: '–',
    older: 'Show older',
    details: 'Technical details',
    /** A step about one entry: its name before the text. */
    withName: (name: string, text: string) => `${name}: ${text}`,
    /** The title of a run: who started it, and what it was for. */
    runTitle: (trigger: string, scope: string) => `${trigger} · ${scope}`,
    everything: 'everything',
    /** A step of one folder in one target: both names before the text. */
    pairStep: (item: string, target: string, text: string) => `${item} → ${target}: ${text}`,
    withLimit: (text: string, limit: string) => `${text} (at most ${limit})`,
    /** The text of each step the server writes; the entry's name comes before it (withName). */
    steps: {
      /** A message given up (Design 9.4); `reason`: the short form of notifyFailureShort. */
      notifyNotDelivered: (channel, reason: string, subject: string) =>
        channel === 'email'
          ? `A notification by email couldn’t be delivered: ${reason}. Subject: ${subject}`
          : channel === 'ha'
            ? `A notification to Home Assistant couldn’t be delivered: ${reason}. Subject: ${subject}`
            : `A notification over ${{ telegram: 'Telegram', ntfy: 'ntfy', gotify: 'Gotify', discord: 'Discord' }[channel]} couldn’t be delivered: ${reason}. Subject: ${subject}`,
      backup_started: 'Backup started',
      backup_done: (newBytes: string, files: number, duration: string) =>
        `${newBytes} newly backed up, ${files === 1 ? '1 file' : `${files} files`}, ${duration}`,
      file_unreadable: (path: string) => `File not readable: ${path}`,
      more_unreadable: (count: number) =>
        count === 1 ? '1 more file wasn’t readable' : `${count} more files weren’t readable`,
      backup_failed: (reason: string) => `Backup failed. ${reason}`,
      no_target: 'No destination chosen',
      target_unreachable: 'The destination isn’t reachable. Is the disk mounted?',
      source_missing: 'The folder no longer exists',
      source_not_allowed:
        'This folder may not be backed up. It is a destination, belongs to the app or is a link',
      cancelled: 'Cancelled',
      interrupted: 'The run was interrupted because the app was stopped or restarted',
      states_removed: (count: number) =>
        `${count === 1 ? '1 old version' : `${count} old versions`} removed. Cleaning up frees the space.`,
      retention_paused: (size: string, previous: string) =>
        `The folder is much smaller than before (${size} instead of ${previous}). Old versions are kept until you confirm that this is meant to be.`,
      retention_failed: (reason: string) => `Old versions couldn’t be removed completely. ${reason} The next run will try again.`,
      states_deleted: (count: number) =>
        `${count === 1 ? '1 version' : `${count} versions`} deleted. Cleaning up frees the space.`,
      delete_failed: (reason: string) => `Deleting backups failed. ${reason} The folder wasn’t removed.`,
      delete_timed_out:
        'The app stopped the deletion after 2 minutes, before it was finished. Some of the versions may already be deleted. The folder wasn’t removed.',
      /** `freed` is null when nothing became free. */
      pruned: (freed: string | null, target: string, duration: string) =>
        freed === null
          ? `Cleaned up: nothing was freed at the destination “${target}”, ${duration}`
          : `Cleaned up: ${freed} freed at the destination “${target}”, ${duration}`,
      prune_failed: (target: string, reason: string) =>
        `Cleaning up at the destination “${target}” failed. ${reason} The space still used at the destination is only freed by a successful clean-up.`,
      prune_unreachable: (target: string) =>
        `Clean-up skipped: the destination “${target}” isn’t reachable. Is the disk mounted?`,
      /** prune_unreachable of a target over the internet. */
      prune_unreachable_remote: (target: string) =>
        `Clean-up skipped: the destination “${target}” isn’t reachable. Check the connection.`,
      prune_states_missing: (target: string, found: number, expected: number) =>
        `Clean-up skipped: only ${found} of ${expected} versions can be seen at the destination “${target}”. Is a disk missing? Nothing was cleaned up.`,
      /** The target of a pair is named before the sentence (pairStep): these sentences do not name it again. */
      target_timed_out_pair: (limit: string) =>
        `The destination didn’t answer within ${limit}. Is the disk mounted? The app will try again on the next run.`,
      target_timed_out_delete_pair: (limit: string) =>
        `The destination didn’t answer within ${limit}. The folder wasn’t removed.`,
      target_unreachable_remote: 'The destination isn’t reachable. Check the connection. The app will try again on the next run.',
      target_timed_out_remote: (limit: string) =>
        `The destination didn’t answer within ${limit}. Check the connection. The app will try again on the next run.`,
      /** The same two in a deletion of backups, which nothing tries again. */
      target_unreachable_remote_delete: 'The destination isn’t reachable. Check the connection. The folder wasn’t removed.',
      target_timed_out_remote_delete: (limit: string) =>
        `The destination didn’t answer within ${limit}. Check the connection. The folder wasn’t removed.`,
      host_key_changed: 'The destination now identifies itself with a different key than before. Nothing was backed up. If this is intended, set up the destination again.',
      /** In the step of a pair the formatter names folder and target before the sentence; it does not name the target again. */
      signin_expired:
        'Your Microsoft sign-in has expired. Nothing was backed up. Sign in again under “Settings” › “Destinations” with “Sign in again”.',
      /** The same in a restore, whose line names only the folder before it. */
      signin_expired_restore: (target: string) =>
        `The Microsoft sign-in for ${target} has expired. Nothing was restored. In the app, sign in again under “Settings” › “Destinations” at ${target} with “Sign in again”.`,
      /** The same for a target in Google Drive. */
      signin_expired_google: 'Your Google sign-in has expired. Nothing was backed up. Sign in again under “Settings” › “Destinations” with “Sign in again”.',
      signin_expired_restore_google: (target: string) => `The Google sign-in for ${target} has expired. Nothing was restored. In the app, sign in again under “Settings” › “Destinations” at ${target} with “Sign in again”.`,
      /** Google refuses the app's own access (the client), not the sign-in: in a backup, and in a restore. */
      gdrive_access_refused: 'Google refuses the app’s access. Nothing was backed up. Under “Settings” › “Destinations” › your Google Drive destination › “Change Google access”, check the client ID and the client secret, and in the Google Cloud Console check that the client still exists and the “Google Drive API” is turned on.',
      gdrive_access_refused_restore: (target: string) => `Google refuses the app’s access to ${target}. Nothing was restored. In the app under “Settings” › “Destinations” › your Google Drive destination › “Change Google access”, check the client ID and the client secret, and in the Google Cloud Console check that the client still exists and the “Google Drive API” is turned on.`,
      host_key_changed_storagebox:
        'The Storage Box now identifies itself with a different key than before. Nothing was backed up. If this is intended, set up the destination again.',
      /** A warning: the USB drive is missing; a run by schedule is caught up, a run by hand is not (`_manual`). */
      usb_missing: (target: string) =>
        `The USB drive “${target}” isn’t plugged in or not mounted. Plug it in; the app will then catch up on the backup.`,
      usb_missing_manual: (target: string) =>
        `The USB drive “${target}” isn’t plugged in or not mounted. Nothing was backed up to it.`,
      s3_access_refused: (target: string) =>
        `The provider of “${target}” refuses the access key. Create a new one with the provider, remove the destination and set it up again with the new key; the app takes over the backups in it.`,
      /** target_unreachable of a NAS or PC in a run: it is a device in the home network, never a disk. */
      target_unreachable_nas: (target: string) =>
        `The device “${target}” isn’t reachable. Is it turned on and on your home network? The app will try again on the next run.`,
      /** Mbit/s as bare numbers; the sentence names the target and the folder itself. */
      limit_changed: (target: string, from: number, to: number, item: string) =>
        `${target}: limit changed from ${from} to ${to} Mbit/s. ${item} keeps uploading at the new limit.`,
      limit_set: (target: string, to: number, item: string) =>
        `${target}: limit set to ${to} Mbit/s, before that there was no limit. ${item} keeps uploading at the new limit.`,
      limit_removed: (target: string, from: number, item: string) =>
        `${target}: limit removed, before that ${from} Mbit/s. ${item} keeps uploading without a limit.`,
      choice_changed: 'Choice of subfolders changed. The backup starts again with the new choice; what is already uploaded does not need to go up again.',
      upload_paused_yield: (done: string, total: string) => `${done} of ${total} read. Makes room and then carries on.`,
      upload_paused_cancelled: (done: string, total: string) =>
        `${done} of ${total} read. Carries on after the next scheduled backup or with “Back up now”.`,
      // Copying to a second destination (part 5, design 10): sentences with names, the page puts nothing before them.
      copy_done: (name: string, stateTime: string, source: string, target: string, duration: string) =>
        `${name}: version from ${stateTime} copied from ${source} to ${target} (${duration}).`,
      copy_present: (name: string, target: string, stateTime: string) =>
        `${name}: ${target} already has the version from ${stateTime}; nothing to copy.`,
      /** `reason`: the clause from copyDirectReasons, without a full stop. */
      copy_direct: (name: string, reason: string, target: string, vm: boolean, stopped: boolean) =>
        `${name}: ${String(reason).charAt(0).toUpperCase()}${String(reason).slice(1)}. ${stopped ? `The app backs up directly to ${target}; ${name} stays ${vm ? 'off' : 'stopped'} for that.` : `The app backs up directly to ${target} and ${vm ? 'shuts down' : 'stops'} ${name} for that.`}`,
      /** `reason`: the clause from copyDirectReasons, without a full stop (CL2). */
      copy_first_refused: (name: string, target: string, reason: string, source: string, vm: boolean) =>
        `${name} has no backup in ${target} yet, and ${reason}. A first backup over the internet would keep ${name} ${vm ? 'off' : 'stopped'} for hours; that is why the app doesn’t back up directly to ${target}. As soon as ${source} has a version again, the app copies it at the next run of ${target}.`,
      /** `reason`: the clause from copyFailReasons or copyLimitReasons; `stateTime` null: the destination has no version yet. */
      copy_failed: (name: string, source: string, target: string, reason: string, stateTime: string | null) =>
        `${name}: copy from ${source} to ${target} failed: ${reason}. ${stateTime === null ? `${target} has no version yet.` : `${target} keeps the version from ${stateTime}.`}`,
      copy_mismatch: (target: string, source: string) =>
        `${target} splits files differently than ${source}; copies take up more space there (Settings › Destinations).`,
      copy_waiting_source: (name: string, target: string, source: string) =>
        `${name}: The first copy to ${target} is waiting for a version in ${source}.`,
      /** The same in the run of the first copies, when the source does not answer (data.unreachable: 1): it has a version but cannot be reached. */
      copy_waiting_source_unreachable: (name: string, target: string, source: string) =>
        `${name}: The first copy to ${target} can’t go on right now because ${source} isn’t answering.`,
      // Versions "copy" of the existing steps (CP27).
      cancelled_copy: 'Copy cancelled',
      interrupted_copy: 'The copy was interrupted because the app was stopped or restarted',
      limit_changed_copy: (target: string, from: number, to: number, item: string) =>
        `${target}: limit changed from ${from} to ${to} Mbit/s. The copy of ${item} keeps going at the new limit.`,
      limit_set_copy: (target: string, to: number, item: string) =>
        `${target}: limit set to ${to} Mbit/s, before that there was no limit. The copy of ${item} keeps going at the new limit.`,
      limit_removed_copy: (target: string, from: number, item: string) =>
        `${target}: limit removed, before that ${from} Mbit/s. The copy of ${item} keeps going without a limit.`,
      upload_paused_yield_copy: (done: string, total: string) => `${done} of ${total} copied. Makes room and then carries on.`,
      upload_paused_cancelled_copy: (done: string, total: string) =>
        `${done} of ${total} copied. Carries on at the next run of this destination or with “Back up now”.`,
      prune_deferred: (target: string) => `Clean-up postponed: a first upload to “${target}” is still running.`,
      delete_timed_out_named: (target: string, limit: string) =>
        `The app stopped the deletion in “${target}” after ${limit}, before it was finished. Some of the versions may already be deleted. The folder wasn’t removed.`,
      /** target_unreachable when the target did not answer within the limit, in a run. */
      target_timed_out: (target: string, limit: string) =>
        `The destination “${target}” didn’t answer within ${limit}. Is the disk mounted? The app will try again on the next run.`,
      /** The same in a deletion of backups. */
      target_timed_out_delete: (target: string, limit: string) =>
        `The destination “${target}” didn’t answer within ${limit}. The folder wasn’t removed.`,
      /** backup_failed with timed_out: the check of the folder did not answer. */
      source_timed_out: (limit: string) =>
        `Backup failed. The folder didn’t answer within ${limit}. Is the disk mounted? The next run will try again.`,
      prune_unreachable_timed_out: (target: string, limit: string) =>
        `Clean-up skipped: the destination “${target}” didn’t answer within ${limit}. The next clean-up will catch up.`,
      /** The app ended it, not the owner: not "cancelled", the word of a cancel. */
      prune_timed_out: (target: string, limit: string) =>
        `The app stopped the clean-up at the destination “${target}” after ${limit}, before it was finished. The backups are complete; the next clean-up will catch up. If this shows up after every clean-up, this time isn’t enough for your destination: please report it.`,
      /** prune_timed_out when the step names no limit or no target: no number, no name. */
      prune_timed_out_unnamed:
        'The app stopped the clean-up before it was finished. The backups are complete; the next clean-up will catch up.',
      // Emergency and care (stage 7, design 8 and 4.11): each sentence names the target itself. `reason`: as at prune_failed.
      checked: (target: string, percent: number, duration: string) =>
        `Sample of ${percent}% in “${target}” checked: OK, ${duration}.`,
      check_retried: (target: string) =>
        `On the first read, part of “${target}” looked damaged, but not on the second. This was probably a glitch while reading.`,
      check_damaged: (target: string) =>
        `The check found damaged parts in “${target}”, also on the second read. “Settings” › “Destinations” tells you what you can do.`,
      check_incomplete: (target: string, reason: string) =>
        `Checking “${target}” didn’t finish. ${reason} The check will carry on next time.`,
      check_paused: (target: string, done: number, parts: number) =>
        `Checking “${target}” was interrupted so that another job can run first (${done} of ${parts} parts done). It will carry on next time.`,
      // Etappe 21: the trial restore.
      trial_restored: (target: string, files: number, entries: number, duration: string) =>
        `Test restore of ${files === 1 ? 'one file' : `${files} files`} from “${target}” (${entries === 1 ? 'one item' : `${entries} items`}): everything came back as it should, ${duration}. The app has deleted them again.`,
      trial_failed: (target: string, item: string) =>
        `In a test restore, files of ${item} didn’t come back from “${target}” as they should, also on the second try.`,
      trial_incomplete: (target: string, reason: string) =>
        `The test restore from “${target}” didn’t finish. ${reason} The next fitting backup will try again.`,
      check_deferred: (target: string) => `Check postponed: a first upload to “${target}” is still running.`,
      check_states_missing: (target: string, found: number, expected: number) =>
        `Check skipped: only ${found} of ${expected} versions can be seen in “${target}”. Is a disk missing? A check would then see damage that isn’t real.`,
      /** The design names no sentence for it (design 2.3: only in the opened log). */
      app_settings_saved: (target: string) => `The app’s settings were backed up to “${target}”.`,
      app_settings_failed: (target: string, reason: string) =>
        `The app’s settings couldn’t be backed up to “${target}”. ${reason} The backups of this run aren’t affected.`,
      /** `day`: the date (formatDate), `clock`: formatTimeOfDay. */
      target_taken_over: (target: string, day: string, clock: string) =>
        `“${target}” skipped: another server took it over on ${day} at ${clock}. Under “Settings” › “Destinations” you can remove it here or choose “Keep backing up here”.`,
      target_taken_back: (target: string) =>
        `You took “${target}” back. From the next backup on, this app backs up to it again.`,
      /** connected after "Continue without settings" (savedAt and serverName empty); the design names no sentence for it. */
      connected_without:
        'A destination without backed-up settings was taken over. You will find your items under “Restore” in the removed items.',
      emergency_key_added: (target: string) => `The new emergency key is now also in “${target}”.`,
      prune_held_damaged: (target: string) =>
        `Clean-up skipped: the last check of “${target}” found damage. Until then the app doesn’t clean up there.`,
      /** `what`: restore_entries or t.restore.everything; `when` from formatStateTime(…, 'full'). */
      restore_started: (what: string, target: string, when: string, place: string) => `${what} from ${target}, version from ${when}, to ${place}`,
      /** restore_started of a target the app no longer knows: no name to give. */
      restore_started_unnamed: (what: string, when: string, place: string) => `${what}, version from ${when}, to ${place}`,
      restore_entries: (n: number) => (n === 1 ? '1 item' : `${n} items`),
      restore_done: (files: number, place: string, kept: number) =>
        `${files === 1 ? '1 file' : `${files} files`} restored to ${place}, ${kept} kept`,
      /** In place of restore_done when files failed: never "checked", restic did not check such a restore. */
      restore_incomplete: (files: number, place: string, kept: number, failed: number) =>
        `${files === 1 ? '1 file' : `${files} files`} restored to ${place}, ${kept} kept. ${
          failed === 1 ? '1 file couldn’t be written' : `${failed} files couldn’t be written`
        }; the lines above say which.`,
      restore_file_failed: (path: string) => `File couldn’t be written: ${path}`,
      restore_more_failed: (n: number) => (n === 1 ? '1 more file couldn’t be written' : `${n} more files couldn’t be written`),
      restore_failed: (reason: string) => `Restore failed. ${reason}`,
      restore_place_refused: (place: string) =>
        `The app can’t restore to ${place}: the place is now a link, a destination or no longer allowed. Nothing was written.`,
      restore_preview_changed: 'Something there has changed since the preview. The app replaced nothing. Open “To the original place” again.',
      restore_path_skipped: (path: string) =>
        `Skipped: ${path}. There, on the way there or inside it is a link, or something there is of a different kind than in the version. Restore it to another folder.`,
      /** restore_path_skipped with `count`: the paths beyond those named one by one. */
      restore_paths_skipped_more: (n: number) =>
        n === 1
          ? 'Skipped: 1 more item. There, on the way there or inside it is a link, or something there is of a different kind than in the version. Restore it to another folder.'
          : `Skipped: ${n} more items. For each of them there is a link there, on the way there or inside it, or something there is of a different kind than in the version. Restore them to another folder.`,
      restore_folder_exists: (parent: string) => `${parent} already had 99 folders with this name. Nothing was written.`,
      restore_verify_failed: 'The check after restoring found differences. Restore it again.',
      restore_owner_not_set: (place: string) => `Owner and permissions of ${place} couldn’t be taken over from the folder above it.`,
      downloaded: (path: string, size: string) => `Downloaded: ${path}, ${size}`,
      download_failed: (path: string) => `Downloading ${path} didn’t work.`,
      /** download_failed whose data say why 'zip_too_large' (only the app's log: the program has none). */
      download_failed_too_large: (path: string, limit: string) =>
        `Downloading ${path} didn’t work: for a ZIP for Windows, the folder has too many items or paths that are too long (at most ${limit} items). Download subfolders one by one, or restore the folder.`,
      /** The pair before it names folder and target; `when` from formatStateTime(…, 'full'). */
      state_deleted: (when: string) => `Version from ${when} deleted.`,
      /** state_deleted whose time the list did not give. */
      state_deleted_unknown: 'One version deleted.',
      // Docker containers (stage 4, design 8): each sentence names the container itself (P19).
      container_stopped: (name: string, seconds: number) => `${name} stopped (${seconds} s).`,
      container_killed: (name: string, seconds: number) => `${name} didn’t respond within ${seconds} seconds; Docker force-stopped it.`,
      container_was_off: (name: string) => `${name} was already off; backed up without stopping, stays off.`,
      /** container_started with data healthy 0. */
      container_started: (name: string) => `${name} started again.`,
      /** container_started with data healthy 1. */
      container_started_healthy: (name: string) => `${name} started again and reports “healthy”.`,
      /** The same with data seconds (how long the start took); older lines have none. */
      container_started_seconds: (name: string, seconds: number) => `${name} started again (${seconds} s).`,
      container_started_healthy_seconds: (name: string, seconds: number) =>
        `${name} started again and reports “healthy” (${seconds} s).`,
      /** How long the container stood in all; `duration` from formatDuration. */
      container_downtime: (name: string, duration: string) => `${name} was down for ${duration}.`,
      container_not_healthy: (name: string) => `${name} is running again, but didn’t report “healthy” after 2 minutes.`,
      container_start_failed: (name: string) =>
        `${name} couldn’t be started again. Start it in Unraid under “Docker”; there you can see what is wrong.`,
      /** container_stop_failed with data group 0. */
      container_stop_failed: (name: string) => `${name} couldn’t be stopped. The app didn’t back it up.`,
      /** container_stop_failed with data group 1. */
      container_stop_failed_group: (name: string) =>
        `${name} couldn’t be stopped. The app didn’t back up ${name} or its group, and started the containers it had already stopped again.`,
      container_gone: (name: string) => `${name} no longer exists in Docker; nothing backed up.`,
      container_gone_before_start: (name: string) => `${name} was deleted during the backup; the app couldn’t start it again.`,
      container_recreated: (name: string) =>
        `${name} was created anew during the backup (for example by an update). The app started the new container.`,
      container_paused: (name: string) => `${name} is paused; the app didn’t touch it and didn’t back it up.`,
      container_started_meanwhile: (name: string) =>
        `${name} was started during the backup, not by the app. This version may be inconsistent.`,
      /** `inGroup` (data group 1, P61): the container is stopped with its group when another member needs it, so "not stopped" would be untrue. */
      container_path_missing: (name: string, path: string, inGroup: boolean) =>
        inGroup
          ? `The path ${path} of ${name} is missing or may not be backed up. The app didn’t back up ${name}. If the path shouldn’t be backed up, clear its selection at ${name}.`
          : `The path ${path} of ${name} is missing or may not be backed up. The app didn’t stop ${name} and didn’t back it up. If the path shouldn’t be backed up, clear its selection at ${name}.`,
      /** `reason` is the PathStatus of data; the words are those of the row (t.docker.paths.status). */
      path_not_saved: (name: string, path: string, reason: string) =>
        `${name}: The path ${path} wasn’t backed up (${(pathStatusTexts as Record<string, string>)[reason] ?? reason}).`,
      template_missing: (name: string) => `There is no Unraid template for ${name}. Its data and its description are backed up.`,
      templates_not_mounted: (name: string) =>
        `${name} backed up without an Unraid template: the mount “Unraid templates” is missing. Under “Docker” you can see how to add it.`,
      container_meta_failed: (name: string) => `Description and template of ${name} couldn’t be prepared; nothing backed up.`,
      docker_unreachable: (name: string) => `Docker didn’t answer. The app didn’t stop ${name} and didn’t back it up.`,
      container_restarted_after_crash: (name: string) =>
        `${name} was still stopped by a backup when the app restarted. The app started it again.`,
      /** `by`: the member of the group that stopped the backup; `cause` is data cause (`restore`: an unfinished whole restore holds it). */
      container_group_refused: (name: string, cause: 'paused' | 'own' | 'restore', by: string) =>
        cause === 'paused'
          ? `${name} not backed up: ${by} in its group is paused.`
          : cause === 'restore'
            ? `${name} not backed up: a whole-container restore for ${by} isn’t finished yet. Restart this app’s container so it cleans up.`
            : `${name} not backed up: ${by} in its group is this app itself.`,
      /**
       * The container steps of a run of the kind restore (a restore with the stop box, a whole restore; I4 of the review
       * of parts c and d): what the app did there, never "backed up". The steps not named here say the same in every run.
       * `docker_unreachable` does not say "nothing restored": when the container was gone from Docker's list before,
       * the files go back without a stop all the same.
       */
      restoreContainer: {
        container_was_off: (name: string) => `${name} was already off; the app didn’t stop it, it stays off.`,
        container_paused: (name: string) => `${name} is paused; the app didn’t touch it and didn’t restore its data.`,
        container_group_refused: (name: string, cause: 'paused' | 'own' | 'restore', by: string) =>
          cause === 'paused'
            ? `Nothing restored: ${by} in the group of ${name} is paused.`
            : cause === 'restore'
              ? `Nothing restored: a whole-container restore for ${by} isn’t finished yet. Restart this app’s container so it cleans up.`
              : `Nothing restored: ${by} in the group of ${name} is this app itself.`,
        docker_unreachable: (name: string) => `Docker didn’t answer. The app didn’t stop ${name}.`,
        container_stop_failed: (name: string) => `${name} couldn’t be stopped. The app restored nothing.`,
        container_stop_failed_group: (name: string) =>
          `${name} couldn’t be stopped. The app restored nothing and started the containers it had already stopped again.`,
        container_gone: (name: string) => `${name} no longer exists in Docker; the app restores the data without stopping it.`,
        container_gone_before_start: (name: string) => `${name} was deleted during the restore; the app couldn’t start it again.`,
        container_recreated: (name: string) =>
          `${name} was created anew during the restore (for example by an update). The app started the new container.`,
        container_started_meanwhile: (name: string) => `${name} was started during the restore, not by the app.`,
        /** Written only into a recovery run; here for completeness, with its words. */
        container_restarted_after_crash: (name: string) =>
          `${name} was still stopped by the app when it restarted. The app started it again.`,
      },
      /**
       * The container steps of a run of the kind recovery (the way back of a whole restore at the start of the app, and the
       * pass over the crash list): neutral words, neither "backed up" nor "restored".
       */
      recoveryContainer: {
        container_was_off: (name: string) => `${name} was already off; the app didn’t stop it, it stays off.`,
        container_paused: (name: string) => `${name} is paused; the app didn’t touch it.`,
        container_group_refused: (name: string, cause: 'paused' | 'own' | 'restore', by: string) =>
          cause === 'paused'
            ? `The app touched nothing: ${by} in the group of ${name} is paused.`
            : cause === 'restore'
              ? `The app touched nothing: a whole-container restore for ${by} isn’t finished yet. Restart this app’s container so it cleans up.`
              : `The app touched nothing: ${by} in the group of ${name} is this app itself.`,
        docker_unreachable: (name: string) => `Docker didn’t answer. The app didn’t stop ${name}.`,
        container_stop_failed: (name: string) => `${name} couldn’t be stopped. The app touched no data.`,
        container_stop_failed_group: (name: string) =>
          `${name} couldn’t be stopped. The app touched no data and started the containers it had already stopped again.`,
        container_gone: (name: string) => `${name} no longer exists in Docker; the app cleans up without stopping it.`,
        container_gone_before_start: (name: string) => `${name} was deleted while it was stopped; the app couldn’t start it again.`,
        container_recreated: (name: string) =>
          `${name} was created anew while it was stopped (for example by an update). The app started the new container.`,
        container_started_meanwhile: (name: string) => `${name} was started while it was stopped, not by the app.`,
        /** The crash list holds what any run stopped, a restore's too. */
        container_restarted_after_crash: (name: string) =>
          `${name} was still stopped by the app when it restarted. The app started it again.`,
      },
      // The whole restore of a container (4d); `path` and `aside` as the app wrote them.
      whole_restore_set_aside: (path: string, aside: string) => `${path} is now at ${aside}.`,
      whole_restore_deleted: (path: string) => `${path} deleted (without a safety copy).`,
      whole_restore_done: (name: string) => `${name} restored completely.`,
      /** `phase` is data phase. */
      whole_restore_failed: (path: string, phase: 'rename' | 'delete' | 'restore') =>
        phase === 'rename'
          ? `Renaming ${path} failed.`
          : phase === 'delete'
            ? `Deleting ${path} failed.`
            : `Restoring ${path} failed.`,
      /** whole_restore_failed with data phase 'start': the run touched nothing (not wired, or the group layer threw first). */
      whole_restore_not_begun: (name: string) =>
        `The app didn’t begin restoring ${name}; nothing was touched. The container’s log has more.`,
      whole_restore_undone: (path: string) => `${path} is back as it was.`,
      whole_restore_partial_aside: (path: string, aside: string) => `What was half restored of ${path} is at ${aside}.`,
      whole_restore_undo_failed: (aside: string, gone: boolean) =>
        gone ? `${aside} is no longer there; the old data couldn’t be restored.` : `${aside} couldn’t be renamed back; the old data is there.`,
      /**
       * `name`: the container whose data are not whole (the step's itemName); `others`: the rest of data names, those that
       * stay off because they need it. A container that was off before stays off after; so the sentence says to start it.
       */
      whole_restore_left_off: (name: string, ...others: string[]) =>
        others.length === 0
          ? `${name} stays off: its data isn’t completely back. Restore the version again and then start ${name} in Unraid.`
          : others.length === 1
            ? `${name} stays off: its data isn’t completely back. ${others[0]} also stays off because it needs ${name}. Restore the version of ${name} again and then start both in Unraid.`
            : `${name} stays off: its data isn’t completely back. ${others.join(', ')} also stay off because they need ${name}. Restore the version of ${name} again and then start all of them in Unraid.`,
      whole_restore_changed: wholeRestoreChanged,
      /** whole_restore_changed with data open: another whole restore was not finished (its journal is open). */
      whole_restore_open:
        'An earlier whole-container restore wasn’t finished; the app touched nothing. Restart this app’s container so it cleans up, and then try again.',
      /**
       * whole_restore_changed with data open and cause: the way back at the start did not undo an interrupted whole
       * restore; `name` the journal's container, `by` the member in the way (data name, data by).
       */
      whole_restore_not_undone: {
        paused: (name: string, by: string) =>
          `The interrupted restore of ${name} hasn’t been undone yet: ${by} is paused. Resume ${by} in Unraid or stop it, and then restart this app’s container.`,
        stop: (name: string, by: string) =>
          `The interrupted restore of ${name} hasn’t been undone yet: ${by} couldn’t be stopped. Stop ${by} in Unraid, and then restart this app’s container.`,
        docker: (name: string, _by: string) =>
          `The interrupted restore of ${name} hasn’t been undone yet: Docker didn’t answer. Restart this app’s container.`,
        own: (name: string, _by: string) =>
          `The interrupted restore of ${name} hasn’t been undone yet: this app itself is part of its group. Remove the dependency under “Docker”, and then restart this app’s container.`,
      },
      whole_restore_kept_copy: 'There is enough space now; the app kept a safety copy after all.',
      /** whole_restore_kept_copy with data unknown: the size or the free space could not be told. */
      whole_restore_kept_copy_unknown: 'The app couldn’t tell whether there is enough space. The safety copy is kept for that reason.',
      /** With data template; without it the template is not back. */
      whole_restore_container_gone: wholeGoneAfter,
      whole_restore_container_gone_no_template: wholeGoneNoTemplate,
      template_written: (name: string) => `Unraid template of ${name} created again.`,
      template_write_failed: (name: string) => `The Unraid template of ${name} couldn’t be created. The data is back.`,
      template_write_failed_alone: (name: string) => `The Unraid template of ${name} couldn’t be created.`,
      template_kept: (name: string) => `The Unraid template of ${name} is already there. The app changed nothing.`,
      template_install_next: (name: string) =>
        `${name} doesn’t exist in Docker. Add it again in Unraid: “Apps”, “Previous Apps” (you can select several there), or “Docker”, “Add Container”, choose my-${name} under “Template”, “Apply”. Unraid downloads the image again.`,
      template_not_mounted: (name: string) =>
        `The Unraid template of ${name} wasn’t created: the mount “Unraid templates” is missing. Under “Docker” you can see how to add it.`,
      template_not_in_state: (name: string) =>
        `This version of ${name} holds no Unraid template, or it couldn’t be read. The app created nothing.`,
      // VMs (stage 5, design 10): each sentence names the VM itself.
      vm_shut_down: (name: string, seconds: number) => `${name} shut down (${seconds} s).`,
      vm_forced_off: (name: string, minutes: number) =>
        `${name} didn’t shut down within ${minutesOf(minutes)}; the app turned it off by force, as set.`,
      vm_shutdown_timeout: (name: string, minutes: number) =>
        `${name} didn’t shut down within ${minutesOf(minutes)}. The app didn’t back it up; it keeps running.`,
      vm_off_after_giving_up: (name: string) => `${name} did shut down after all, once the app had given up. The app started it again.`,
      vm_was_off: (name: string) => `${name} was already off; backed up without shutting down, stays off.`,
      vm_started: (name: string) => `${name} started again.`,
      vm_start_failed: (name: string) =>
        `${name} couldn’t be started again. Start it in Unraid under “VMs”; there you can see what is wrong.`,
      vm_gone: (name: string) => `${name} no longer exists in Unraid; nothing backed up.`,
      vm_gone_before_start: (name: string) => `${name} was deleted during the backup; the app couldn’t start it again.`,
      vm_paused: (name: string) => `${name} is paused; the app didn’t touch it and didn’t back it up.`,
      vm_suspended: (name: string) => `${name} is asleep; the app didn’t touch it and didn’t back it up.`,
      vm_crashed: (name: string) =>
        `${name} has crashed; the app didn’t touch it and didn’t back it up. Turn it off in Unraid or start it again.`,
      vm_managed_save: (name: string) =>
        `${name} has a saved memory state, and the disks alone don’t match it, so the app didn’t back up ${name}. Start it once and shut it down.`,
      vm_state_unknown: (name: string) => `VM management gives no known state for ${name}; nothing backed up.`,
      /** In the words of the row (t.vms.row.temporary). */
      vm_transient: (name: string) =>
        `${name} exists in Unraid only temporarily; the app only backs up VMs that Unraid knows permanently, and didn’t touch ${name}.`,
      /** `file`: the file restic could not read; '' when restic named none. */
      vm_disk_unreadable: (name: string, file: string) =>
        `${name}: ${file === '' ? 'a file' : file} couldn’t be read. This backup is incomplete and doesn’t count; the app will try again on the next run.`,
      /** `reason` is the VmDiskStatus of data; the words are those of the row (t.vms.disks.status) without what follows from it. */
      vm_file_problem: (name: string, path: string, reason: string) =>
        reason === 'not_allowed'
          ? `A file of ${name} is in a place the app doesn’t back up: ${path}. The app didn’t shut down ${name} and didn’t back it up.`
          : `${path} of ${name}: ${(vmDiskReasonTexts as Record<string, string>)[reason] ?? reason}. The app didn’t shut down ${name} and didn’t back it up.`,
      vm_file_missing: (name: string, path: string) =>
        `The start settings (NVRAM) of ${name} are missing at ${path}. The app didn’t shut down ${name} and didn’t back it up.`,
      /** `places`: the places the app looked at, joined with a comma. */
      vm_tpm_missing: (name: string, places: string) =>
        `${name} has a TPM chip, but the app can’t find its state (looked in: ${places}). Without it, Windows asks for the BitLocker key after a restore; so the app didn’t back up ${name}.`,
      vm_description_unreadable: (name: string) => `The app can’t read the settings of ${name}; nothing backed up.`,
      /** `reason` is data reason ('iso', 'passthrough', 'elsewhere' or 'hostdev'); `path` for a device: its label. */
      vm_disk_not_saved: (path: string, reason: string) =>
        `Not backed up: ${path} (${(vmNotSavedReasonTexts as Record<string, string>)[reason] ?? reason}).`,
      vm_no_disk: (name: string) =>
        `${name} has no disk file that the app can back up; only the settings, NVRAM and TPM state are backed up.`,
      vm_has_snapshots: (name: string) =>
        `${name} has snapshots. The whole chain of disks is backed up; whether Unraid knows the snapshots again after a restore hasn’t been checked.`,
      vm_snapshot_info_missing: (name: string) =>
        `The app didn’t find Unraid’s information about the snapshots of ${name}; the disks are backed up.`,
      vm_meta_failed: (name: string) => `Settings, NVRAM or TPM state of ${name} couldn’t be prepared; nothing backed up.`,
      vm_started_meanwhile: (name: string) =>
        `${name} was started during the backup, not by the app. This version may be inconsistent.`,
      vm_restore_incomplete: (name: string) =>
        `${name} was restored incompletely; the app doesn’t back it up until it is restored completely.`,
      vm_restore_memo_unreadable: (name: string) =>
        `The app can’t read right now whether a VM restore is still open, and so didn’t back up ${name}. Restart the container; the app will then clean up.`,
      libvirt_unreachable: (name: string) => `VM management didn’t answer. The app didn’t shut down ${name} and didn’t back it up.`,
      vm_restarted_after_crash: (name: string) =>
        `${name} was still shut down by a backup when the app restarted. The app started it again.`,
      /** `time`: the time of the state as the page words it (formatStateTime). */
      vm_restored: (name: string, time: string) => `${name} restored completely: version from ${time}.`,
      vm_defined: (name: string) => `${name} created anew in Unraid from the backed-up settings.`,
      /** `back` and `notYet`: file names, joined with a comma. */
      vm_restore_interrupted: (name: string, back: string, notYet: string) =>
        `The restore of ${name} was interrupted. Already back: ${back}. Not yet: ${notYet}. ${name} stays off.`,
      vm_restore_tpm_failed: (name: string) =>
        `The TPM state of ${name} couldn’t be put back. ${name} stays off; if you start it anyway, Windows may ask for the BitLocker key.`,
      vm_restore_no_manifest: (name: string) =>
        `This version of ${name} contains no information for restoring; the app touched nothing.`,
      vm_restore_left_untouched: (name: string) => `${name} is unchanged; the app replaced nothing.`,
      // The three steps of a run of the kind restore that say what the app did to the VM for the restore (JD52): format.ts
      // takes these for the codes vm_shut_down, vm_forced_off and vm_shutdown_timeout there; they are no codes of their own.
      vm_shut_down_restore: (name: string, seconds: number) => `${name} shut down for the restore (${seconds} s).`,
      vm_forced_off_restore: (name: string, minutes: number) =>
        `${name} didn’t shut down within ${minutesOf(minutes)}; the app turned it off by force for the restore.`,
      vm_shutdown_timeout_restore: (name: string) => `${name} didn’t shut down; the app restored nothing, it keeps running.`,
      // The other steps of the hold in a run of the kind restore (B7): format.ts takes these for the codes of the same
      // name without "_restore" there; they are no codes of their own.
      vm_gone_restore: (name: string) => `${name} no longer exists in Unraid; nothing restored.`,
      vm_gone_before_start_restore: (name: string) =>
        `${name} was deleted during the restore; the app couldn’t start it again.`,
      vm_paused_restore: (name: string) => `${name} is paused; the app didn’t touch it and didn’t restore it.`,
      vm_suspended_restore: (name: string) => `${name} is asleep; the app didn’t touch it and didn’t restore it.`,
      vm_crashed_restore: (name: string) =>
        `${name} has crashed; the app didn’t touch it and didn’t restore it. Turn it off in Unraid or start it again.`,
      vm_state_unknown_restore: (name: string) => `VM management gives no known state for ${name}; nothing restored.`,
      vm_started_meanwhile_restore: (name: string) =>
        `${name} was started during the restore, not by the app. What was restored may therefore be inconsistent.`,
      libvirt_unreachable_restore: (name: string) =>
        `VM management didn’t answer. The app didn’t shut down ${name} and restored nothing.`,
      /**
       * vm_restore_not_off (B1): the VM did not stay off while it was restored. `untouched` (data untouched): before
       * anything was replaced; without it vm_restore_interrupted follows. It may have been started, removed or changed.
       */
      vm_restore_not_off: (name: string, untouched: boolean) =>
        untouched
          ? `${name} didn’t stay off during the restore (someone started it or changed it in Unraid). The app replaced nothing.`
          : `${name} didn’t stay off during the restore (someone started it or changed it in Unraid).`,
      /**
       * vm_restore_other_open (B6): `other` the VM of the open memo (data name); null when the memo cannot be read. The
       * open memo may be this VM's own (an earlier run of it), so the sentence speaks of no "other" VM. Only a start of
       * the app closes such a memo (undoInterruptedVmRestore): the sentence says so.
       */
      vm_restore_other_open: (name: string, other: string | null) =>
        other === null
          ? `An earlier VM restore wasn’t finished. Until then the app restores no VM; it didn’t touch ${name} now. Restart this app’s container so it cleans up, and then try again.`
          : `An earlier restore of ${other} wasn’t finished. Until then the app restores no VM; it didn’t touch ${name} now. Restart this app’s container so it cleans up, and then try again.`,
      /** whole_restore_failed with data phase 'swap' (B11), a whole VM only: the first replace failed, nothing changed. */
      whole_restore_swap_failed: (name: string) =>
        `Replacing the disks of ${name} failed at the first step. Nothing was changed.`,
    },
    /**
     * The steps of a run of the kind restore that a backup shares, told for a restore: nothing tries it again, and once
     * something may have been written the step names where (`destination`).
     */
    restoreRun: {
      written: (place: string) => `What was already restored is in ${place}.`,
      cancelled: (place: string) =>
        `Cancelled. What was already restored is in ${place}. The file the app was writing at that moment may be incomplete.`,
      cancelledNothing: 'Cancelled. Nothing was restored.',
      interrupted: (place: string) =>
        `Interrupted because the app was stopped or restarted. What was already restored is in ${place}; the file the app was writing at that moment may be incomplete.`,
      interruptedNothing: 'Interrupted because the app was stopped or restarted. Nothing was restored.',
      /**
       * A whole container (4d) whose run a restart of the app ended after it had begun; the start of the app cleaned up.
       * Here, not in t.restore: the program spreads t.restore and never plays a whole container back.
       */
      wholeInterrupted: 'The restore was interrupted by a restart of the app. What the app cleaned up afterwards is in the log.',
      /** interrupted written by the server at its next start (no folder name): what the run had done is not known. */
      interruptedUnknown:
        'Interrupted because the app was stopped or restarted. What was already restored is in the place named by the line at the start; the file the app was writing at that moment may be incomplete. Restore it again.',
      unreachable: 'The destination isn’t reachable. Nothing was restored.',
      unreachableTimedOut: (limit: string) => `The destination didn’t answer within ${limit}. Nothing was restored.`,
      hostKeyChanged: 'The destination now identifies itself with a different key than before. Nothing was restored.',
      hostKeyChangedStoragebox: 'The Storage Box now identifies itself with a different key than before. Nothing was restored.',
      /** The reasons of a backup that speak of a backup or of a next run, told for a restore. */
      stalled: (limit: string) => `Nothing moved on for ${limit}. So the app ended the restore.`,
      stalledUnnamed: 'Nothing moved on for too long. So the app ended the restore.',
      targetFull: 'No space left: the place the files are restored to, or the app’s data folder, is full.',
    },
    /**
     * The sentences of a run of the kind delete_states (F12). Its title is runTitle(kinds.delete_states, scopeName), without a
     * known folder only "Delete versions"; before each sentence, as everywhere, "Photos → SFTP: ".
     */
    statesDeletion: {
      /** delete_failed, forgetBegan 0, without refused. */
      failed: (reason: string) => `Deleting versions failed. ${reason} Nothing was deleted.`,
      /** delete_failed, forgetBegan 1. */
      failedPartly: (reason: string) =>
        `Deleting versions failed. ${reason} Some of the selected versions may already be deleted; the list of versions shows which are still there.`,
      refusedChanged: 'Nothing deleted: the versions at the destination no longer matched the selection.',
      refusedLastState: 'Nothing deleted: no version would have been left, and that wasn’t confirmed.',
      refusedName: 'Nothing deleted: the name you typed didn’t match the versions at the destination.',
      refusedOtherHost:
        'Nothing deleted: at least one selected version comes from another server, or from this one under an earlier name. The app doesn’t delete such versions.',
      /** delete_timed_out, the limit from limitSeconds. */
      timedOut: (limit: string) =>
        `The app stopped deleting the versions after ${limit}, before it was finished. Some of the selected versions may already be deleted; the list of versions shows which are still there.`,
      /** delete_timed_out whose step names no limit: no number. */
      timedOutUnnamed:
        'The app stopped deleting the versions before it was finished. Some of the selected versions may already be deleted; the list of versions shows which are still there.',
      unreachable: 'The destination isn’t reachable. Nothing was deleted.',
      unreachableTimedOut: (limit: string) => `The destination didn’t answer within ${limit}. Nothing was deleted.`,
      interrupted:
        'Deleting the versions was interrupted because the app was stopped or restarted. The list of versions shows whether any versions are already deleted.',
      /** The reason stalled of a backup speaks of a next run; nothing tries a deletion again. */
      stalled: (limit: string) => `Nothing moved on for ${limit}. So the app ended the deletion.`,
      stalledUnnamed: 'Nothing moved on for too long. So the app ended the deletion.',
    },
    /** Why a backup failed. */
    reasons: {
      wrong_password: 'The backup password doesn’t match the destination.',
      repo_missing: 'There is no backup at the destination any more.',
      locked: 'The destination is locked.',
      not_installed: 'The backup program is missing in the container.',
      killed: 'The backup program was ended by the server, probably because of too little memory.',
      // restic's "no space left on device" can come from its cache in the app's data folder too.
      target_full: 'No space left: the destination or the app’s data folder is full.',
      timed_out: 'No answer in the expected time.',
      // The app ended it, not the owner: not "Cancelled", the word of a cancel.
      stalled: 'Nothing moved on for too long. So the app ended the backup; the next run will try again.',
      upload_limit: 'Google isn’t accepting anything right now: either 750 GB have already been uploaded today, or there were too many requests in a short time. The next run carries on.',
      other: 'Unexpected error.',
    } satisfies Record<FailureReason, string>,
    /** The reasons that come with their limit, as formatLimit names it. */
    limitReasons: {
      timed_out: (limit: string) => `No answer within ${limit}.`,
      stalled: (limit: string) =>
        `Nothing moved on for ${limit}. So the app ended the backup; the next run will try again.`,
    } satisfies Record<Extract<FailureReason, 'timed_out' | 'stalled'>, (limit: string) => string>,
    /** Part 5: clauses without a full stop for copy_direct and copy_first_refused (design 10, CP9). */
    copyDirectReasons: {
      source_unreachable: (p) => `${p.source} isn’t reachable`,
      source_usb_missing: (p) => `the USB drive ${p.source} is missing`,
      source_no_state: (p) => `${p.source} has no complete version yet`,
      source_too_old: (p) => `the newest version in ${p.source} is from ${p.stateTime}, which is older than how often ${p.target} is backed up`,
      source_failed: (p) => `the backup to ${p.source} has just failed`,
      not_combinable: (p) => `the app can’t open ${p.source} and ${p.target} at the same time`,
      group: (p) => `${p.by} from the same group can’t be copied`,
    } satisfies Record<CopyDirectReason, (p: { source: string; target: string; stateTime: string; by: string }) => string>,
    /** Part 5, CP17: clauses without a full stop for copy_failed. */
    copyFailReasons: {
      wrong_password: (source, target) => `the backup password doesn’t match ${source} or ${target}`,
      repo_missing: (source, target) => `there is no backup in ${source} or ${target} any more`,
      locked: (_source, _target) => 'a destination is locked',
      not_installed: (_source, _target) => 'the backup program is missing in the container',
      killed: (_source, _target) => 'the backup program was ended by the server, probably because of too little memory',
      target_full: (_source, target) => `${target} or the app’s data folder is full`,
      timed_out: (_source, target) => `${target} didn’t answer in the expected time`,
      stalled: (_source, target) => `nothing moved on for too long while uploading to ${target}`,
      upload_limit: (_source, _target) => 'Google isn’t accepting anything right now (daily limit or too many requests)',
      other: (_source, _target) => 'reason unknown',
      source_unreachable: (source) => `${source} isn’t answering`,
      target_unreachable: (_source, target) => `${target} isn’t answering`,
    } satisfies Record<CopyFailReason, (source: string, target: string) => string>,
    /** Part 5, CP17: the reasons with their limit, as formatLimit names it. */
    copyLimitReasons: {
      timed_out: (target: string, limit: string) => `${target} didn’t answer within ${limit}`,
      stalled: (target: string, limit: string) => `nothing moved on for ${limit} while uploading to ${target}`,
    },
  },
};
