import type { EmailProvider, NotifyFailureCode } from '@api';
import type { Texts } from '../strings.de.ts';
import { lastBackups, lastWeekdays, pruneHeldText, pruneMissingText } from './base.ts';
import type { NotifyFacts } from './base.ts';

export const settingsPart: Pick<Texts, 'settings'> = {
  settings: {
    title: 'Settings',
    /** Etappe 14: the language of the app and of its messages, one for the whole server. */
    language: {
      title: 'Language',
      text: 'The app shows everything in this language and writes its messages in it. The page loads again after a change.',
    },
    /** Etappe 11: the six bands (T5.2, T5.3, T5.5). */
    bands: {
      openAll: 'Expand all',
      closeAll: 'Collapse all',
      schedule: 'Schedule',
      security: 'Security',
      help: 'Help',
      targetsError: 'The destinations can’t be loaded right now.',
      targetsLine: (n: number, needy: number) =>
        `${n === 1 ? '1 destination' : `${n} destinations`}${needy === 0 ? '' : needy === 1 ? ', 1 needs you' : `, ${needy} need you`}`,
      scheduleError: 'The schedule can’t be loaded right now.',
      scheduleLine: (rhythm: string, catchUp: boolean) =>
        `${rhythm} · ${catchUp ? 'missed backups are caught up' : 'missed backups aren’t caught up'}`,
      notifyError: 'The notifications can’t be loaded right now.',
      notifyNone: 'Nothing set up yet.',
      channel: {
        email: { on: 'Email on', off: 'Email off', none: 'Email not set up', failing: 'Email isn’t arriving' },
        ha: { on: 'Home Assistant on', off: 'Home Assistant off', none: 'Home Assistant not set up', failing: 'Home Assistant isn’t arriving' },
        /** Named in the line only once Telegram is set up. */
        telegram: { on: 'Telegram on', off: 'Telegram off', none: 'Telegram not set up', failing: 'Telegram isn’t arriving' },
        ntfy: { on: 'ntfy on', off: 'ntfy off', none: 'ntfy not set up', failing: 'ntfy isn’t arriving' },
        gotify: { on: 'Gotify on', off: 'Gotify off', none: 'Gotify not set up', failing: 'Gotify isn’t arriving' },
        discord: { on: 'Discord on', off: 'Discord off', none: 'Discord not set up', failing: 'Discord isn’t arriving' },
      },
      securityOk: 'Backup password set · Emergency key confirmed',
      securityKeyOpen: 'Backup password set · Emergency key not confirmed yet',
      securityNoPassword: 'No backup password yet.',
      accountLine: (username: string | null, version: string) =>
        username === null ? `Version ${version}` : `Signed in as ${username} · Version ${version}`,
      helpLine: 'In an emergency, Forgot your password, Updating',
      helpAll: 'All help topics',
    },
    /** Etappe 11: the table "Schedule by type" (T5.4, T5.5). */
    table: {
      title: 'Schedule by type',
      target: 'Destination',
      not: 'not',
      /** A type without times of its own runs at its destination's: the destination by name, then those times. */
      likeTarget: (target: string, times: string) => `${target} · ${times}`,
      /** The same read out, where the name of the cell has said the destination already (`cell`). */
      likeTargetSpoken: (times: string) => `${times}, the destination’s times`,
      cell: (area: string, target: string, text: string) => `${area} to ${target}: ${text}`,
      lead: 'You set your own schedules for a destination or a type under “Destinations”.',
      toTable: 'To the table “Schedule by type”',
    },
    /** Etappe 11: the entry to the Google access among the targets (T5.4). */
    googleEntry: { change: 'Change Google access' },
    targets: {
      title: 'Destinations',
      /** Lines of a card for a kind with something of its own: its schedule, and apart from it its numbers. */
      kindSchedule: (area: string, rhythm: string) => `Schedule for ${area}: ${rhythm}`,
      kindKeeps: (area: string, d: number, w: number, m: number) =>
        `How long to keep for ${area}: ${d} daily, ${w} weekly, ${m} monthly versions`,
      reachable: 'reachable',
      unreachable: 'not reachable',
      /** Etappe 13 (A4): behind the state of a target while a new check of it is out; the card shows the last one. */
      checkingAgain: 'being checked again …',
      /** A value that is not known: an en dash. */
      unknown: '–',
      empty: 'No destination yet.',
      add: 'Add destination',
      addSubmit: 'Create destination',
      remove: 'Remove',
      inUse: 'in use',
      /** The line "Cleaned up": no clean-up yet, and while a run cleans the target up. */
      neverPruned: 'never',
      prunedLine: (when: string) => `Cleaned up: ${when}`,
      pruning: 'being cleaned up …',
      prune: 'Clean up now',
      /** The question before cleaning up, with English quotation marks on both sides. */
      pruneTitle: (name: string) => `Clean up “${name}” now?`,
      /** `overInternet`: only the target's own scheduled backup cleans it up by itself. */
      pruneText: (overInternet: boolean) =>
        `Cleaning up frees space that removed and deleted versions still take up. If only a few versions were removed, often nothing is freed yet. ${overInternet ? 'In its scheduled backup the app cleans up this destination by itself' : 'After a backup the app cleans up by itself'} when the last clean-up was about a week ago. It usually takes a few minutes; for a large destination it can take an hour or longer. All backups wait until then, and the clean-up can’t be cancelled. Afterwards the log shows whether it worked.`,
      pruneSubmit: 'Clean up now',
      pruneStarting: 'Starting the clean-up …',
      /** Not errorCodeTexts.target_unreachable: that one speaks of removing a folder. */
      pruneUnreachable: 'The destination isn’t reachable. Is the disk mounted? Nothing was cleaned up.',
      /** Not errorCodeTexts.target_timed_out, for the same reason. */
      pruneTimedOut:
        'The destination didn’t answer in time. Check that the disk is mounted and try again. Nothing was cleaned up.',
      /** The same two for a target over the internet. */
      pruneUnreachableRemote: 'The destination isn’t reachable. Check the connection. Nothing was cleaned up.',
      pruneTimedOutRemote:
        'The destination didn’t answer in time. Check the connection and try again. Nothing was cleaned up.',
      pruneHeld: pruneHeldText,
      /** The server found fewer states than it expects: the dialog stays open and asks once more. */
      pruneMissing: pruneMissingText,
      pruneAnyway: 'Clean up anyway',
      /** Under the list: what "used" counts; a clean-up does not change it. */
      usedNote:
        'The figure after “used” counts what the existing versions need. Cleaning up frees the space of removed and deleted versions.',
      /** The question before removing, with English quotation marks on both sides. */
      removeTitle: (name: string) => `Remove “${name}”?`,
      removeText: 'The destination disappears from the app. The backups in that folder stay where they are.',
      change: 'change',
      overallSchedule: 'Overall schedule',
      /** The stored schedule cannot be read: no rhythm to name. */
      scheduleUnreadable: 'can’t be read, please set it again',
      followsOverall: (rhythm: string) => `Schedule same as the overall schedule: ${rhythm}`,
      own: (rhythm: string) => `Schedule: ${rhythm}`,
      uploadLimit: (mbit: string) => `Upload at most ${mbit}`,
      noUploadLimit: 'Upload without limit',
      keeps: (d: number, w: number, m: number) => `How long to keep: ${d} daily, ${w} weekly, ${m} monthly versions`,
      ownNumbersHas: (names: string) => `has its own numbers: ${names}`,
      space: (used: string, free: string) => `used ${used}, free ${free}`,
      spaceFreeUnknown: (used: string) => `used ${used}, free: unknown`,
      /** S3: a provider bills what is used; there is no free space to tell. */
      spaceByUse: (used: string) => `used ${used}, space by usage`,
      /** The badge of a USB drive that is not reachable (yellow, not "not reachable"). */
      notPluggedIn: 'not plugged in',
      usedBy: (names: string) => `Used by: ${names}`,
      /** A target nothing uses yet: the line stays, so "change" leads to "What should go to <destination>?". */
      usedByNone: 'Used by: nothing yet',
      olderStatesOf: (names: string) => `Older versions of: ${names}`,
      showPublicKey: 'Show public key',
      addKinds: {
        local: 'Local folder', usb: 'USB drive', nas: 'NAS or PC on your home network', storagebox: 'Hetzner Storage Box', sftp: 'SFTP',
        onedrive: 'OneDrive', gdrive: 'Google Drive', s3: 'S3 storage',
      },
      signinExpired: 'Sign-in expired',
      reSignIn: 'Sign in again',
      reSignInTitle: (name: string) => `${name}: sign in again`,
      reSignInText: 'Sign in with the same Microsoft account you used when you created this destination.',
      reSignInDone: 'Signed in. The destination is reachable.',
      reSignInDoneUnreachable: 'Signed in. The destination is still not reachable right now; the app will try again at the next check.',
      /** The window "Sign in again" after Microsoft refused the new access twice in the check right after it. */
      reSignInStillRefused: 'Microsoft refused the new sign-in as well. Choose “Sign in with Microsoft” again.',
      testSigninExpired: 'The sign-in with Microsoft has expired. Choose “Sign in again”.',
      /** A target in Google Drive: the badge when Google refuses the app's own access, and the sentences of its windows. */
      clientRefused: 'Access refused by Google',
      reSignInTextGoogle: 'Sign in with the same Google account you used when you created this destination.',
      reSignInStillRefusedGoogle: 'Google refused the new sign-in as well. Choose “Sign in with Google” again.',
      reSignInClientRefused: 'Signed in, but Google refuses the app’s access. In the Google Cloud Console, check that the “Google Drive API” is turned on and that the client still exists, and check the client ID and the client secret under “Settings” › “Destinations” › your Google Drive destination › “Change Google access”.',
      testSigninExpiredGoogle: 'The sign-in with Google has expired. Choose “Sign in again”.',
      testClientRefused: 'Google refuses the app’s access. Check the client ID and the client secret under “Settings” › “Destinations” › your Google Drive destination › “Change Google access”, and check in the Google Cloud Console that the client still exists and the “Google Drive API” is turned on. Signing in again doesn’t help here.',
      newTargetDefaults: (rhythm: string) =>
        `Backs up like the overall schedule (${rhythm}) and keeps 7 daily, 4 weekly, 12 monthly versions. You can change that afterwards in the list.`,
      pruneDeferred: (target: string) => `Clean-up postponed: a first upload is still running in “${target}”.`,
      removeOlderStates: (names: string) =>
        `Older versions of ${names} are in this destination. After this the app no longer shows those versions.`,
      /** "Test connection" of a target over the internet: while the list is asked for again. */
      testing: 'Checking the connection …',
      // Emergency and care (Etappe 7, Design 2.4, 4.7, 4.10, 8; N4: t.targets is t.settings.targets).
      /** `time`: as "Cleaned up:" (formatClock), e.g. "today 03:14". */
      appSettingsLine: (time: string) => `Settings backed up: ${time}`,
      appSettingsNever: 'Settings backed up: not yet',
      /** `day` of the lines: the date (formatDate). */
      check: {
        lineOk: (percent: number, day: string) => `Checked: sample ${percent}% on ${day}, OK`,
        lineNever: (day: string) => `Checked: not yet. The first check comes on ${day}.`,
        /** Never checked and the date of the first check is already past. */
        lineNeverDue: 'Checked: not yet. The first check is due; it comes with the next fitting backup or with “Check now”.',
        lineOpen: (day: string, done: number, parts: number) =>
          `Check started on ${day}: ${done} of ${parts} parts checked. It continues with the next fitting backup or with “Check now”.`,
        /** Etappe 21: the last trial restore. */
        trialOk: (files: number, entries: number, day: string) =>
          `Test restore: ${files === 1 ? 'one file' : `${files} files`} from ${entries === 1 ? 'one item' : `${entries} items`} on ${day}, OK`,
        trialBad: (day: string) => `Test restore on ${day}: not all files came back as they should. The log says which items are affected.`,
        trialNever: 'Test restore: not yet. The app does this by itself once a month, together with a backup, or now with “Check now”.',
        now: 'Check now',
        percent: 'Sample',
        percentHint: 'This much of the stored data the app really reads from the destination every month. A different part each month.',
        /** Only over the internet; `size`: formatBytes of downloadEstimateBytes. */
        download: (size: string) => `Each check downloads about ${size}, plus the management data of the destination.`,
        /** The red box of a damaged target (Design 4.10); `onlyTarget`: he has no other target. One string per paragraph. */
        damaged: {
          title: (target: string) => `“${target}” is damaged.`,
          body: (target: string, day: string, onlyTarget: boolean): string[] => [
            `In the check on ${day} the app found damaged parts in “${target}”, also on the second read. It can’t say for sure which files are affected. Some versions may no longer be fully restorable.`,
            'First check that all disks of your server are mounted (for a USB drive or a NAS: that it is running). If one is missing, a healthy backup looks damaged. Then choose “Check now”.',
            onlyTarget ? 'This is your only destination. Create a second one soon.' : 'Your other destinations aren’t affected.',
            'The app can’t repair a destination. It keeps backing up to it, but new backups can inherit the damage. It no longer cleans up there, so that nothing disappears for good.',
            `To start over: under “Add destination” create a new destination in an empty folder and select it for all items. Keep “${target}” until the new destination has as many versions as you need; then remove it. If you need something from an older version before that, restore it from another destination first.`,
          ],
        },
      },
      /** `day` as at the reasons (formatDayWord: "today", "yesterday", "on 3 Dec"). */
      otherWriterLine: (day: string, clock: string) => `Another server is still backing up to this destination, most recently ${day} at ${clock}.`,
      otherWriterAck: 'The old server is off',
      /** The red box of a target another server took over; `day`: the date (formatDate). */
      takenOver: {
        line: (day: string, clock: string) =>
          `Another server took over this destination on ${day} at ${clock}. This app no longer backs up to it.`,
        /** Opens the question of removing that is there. */
        remove: 'Remove destination here',
        /** Under "Remove destination here" while entries still use the target; `names`: the entries, as "Used by:" has them. */
        removeBlocked: (names: string) => `You can remove it only when no item uses this destination any more. Used by: ${names}.`,
      },
      /** The question before "Keep backing up here"; `day`: the date (formatDate). */
      takeBack: {
        button: 'Keep backing up here',
        title: 'Back up to this destination again?',
        body: (target: string, day: string, clock: string) =>
          `Another server took over “${target}” on ${day} at ${clock}. If two servers back up to the same destination, they can delete each other’s versions when removing old versions. Turn the other server off, or remove the destination there. Should this app back up to it again?`,
        yes: 'Yes, keep backing up here',
        no: 'Cancel',
        pending: 'From the next backup on, this app backs up to this destination again. If the other server is still running, it stops backing up to it after that.',
      },
      /**
       * "Change access" of a Storage Box, an SFTP server, a NAS and an S3 store (Etappe 8, Design 2.8). `keyNote`: SFTP with
       * the login by key; `doneUser`: after a changed user (userChanged).
       */
      access: {
        button: 'Change access',
        title: (name: string) => `Change access to ${name}`,
        intro:
          'Here you enter new access details, for example after you changed the password with the provider. The app first checks that it opens exactly this backup with them. Only then does it replace the old access details. Selections, schedule, how long to keep and all versions stay.',
        keyNote: 'The app signs in here with a key. If it is missing on the server, the app puts it there again using the new password.',
        s3Note: 'The access key isn’t in your emergency file. Keep it safe yourself.',
        submit: 'Check and save',
        busy: 'The app is checking the new access …',
        done: 'The new access is saved. The app opens the same backup with it as before.',
        doneUser: 'The user name is also in your emergency file. Download it again under “Show emergency key” so that it is correct.',
        /** Etappe 10: in place of doneUser when a NAS was changed to "Without sign-in". */
        doneGuest: 'Your emergency file still has the old user. Download it again under “Show emergency key” so that it is correct.',
        keyFallback: 'The app couldn’t put the key on the server. It now signs in with the password.',
      },
    },
    /** The dialog "<destination>: when and how long". */
    when: {
      /** Two windows since 20.12.2026: when a destination is backed up, and how many versions it keeps. */
      titleSchedule: (target: string) => `${target}: Schedule`,
      titleRetention: (target: string) => `${target}: How long to keep`,
      /** The heading of the upper part of either window; the lower part is for the kinds. */
      wholeTarget: 'For the whole destination',
      followOverall: (rhythm: string) => `Same as the overall schedule: ${rhythm}`,
      ownSchedule: 'Own',
      /** Monday first; the plural of the day for "the last 7 Sundays". */
      weekdayPlurals: ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'],
      /** `adverb`: the word of rhythm.weekdays (“Mondays”), so the sentence says “only on Mondays”. */
      weekdayHint: (adverb: string, n: number, plural: string) =>
        `If a destination backs up only on ${adverb}, “${n} daily” means: ${lastWeekdays(n, plural)}.`,
      everyDaysHint: (days: number, n: number) =>
        `If a destination backs up only every ${days} days, “${n} daily” means: ${lastBackups(n)}, so about ${days * n} days.`,
      ownNumbersHave: (names: string) => `Own numbers: ${names}. What is set here doesn’t apply to them.`,
      smaller: (targets: string, items: string) =>
        `At the next backup in ${targets}, the app removes older versions of ${items} that, by the new numbers, no longer stay. That can be many at once. Cleaning up frees the space.`,
      /** The button once the question above it is shown. */
      confirmSave: 'Yes, save',
      // Etappe 9: schedule and numbers per kind (Design 10).
      kindsHeading: 'Own settings for folders, Docker or VMs',
      kindsIntro: 'What you don’t change here follows the destination above.',
      /** Under the own schedule of the VMs: the app shuts a VM down for its backup. */
      vmHint: 'For their backup the app shuts a VM down. If you back up VMs more often here, this can happen more often.',
      sameAsTarget: 'Same as the destination',
      ownKindSchedule: 'Own',
      ownKindRetention: 'Own',
      /** `area`: the name of the kind as the page shows it (“Folders”, “Docker”, “VMs”), so it stands first, with a colon. */
      kindWeekdayHint: (area: string, adverb: string, n: number, plural: string) =>
        `${area}: if this destination backs them up only on ${adverb}, “${n} daily” means: ${lastWeekdays(n, plural)}.`,
      kindEveryDaysHint: (area: string, days: number, n: number) =>
        `${area}: if this destination backs them up only every ${days} days, “${n} daily” means: ${lastBackups(n)}, so about ${days * n} days.`,
    },
    /** The dialog "<destination>: Upload at most". */
    limit: {
      title: (target: string) => `${target}: Upload at most`,
      unit: 'Mbit/s',
      /** For the screen reader, on the field. */
      fieldLabel: 'Upload at most, in Mbit/s',
      text: (target: string) =>
        `Applies to backups right away. If the app is uploading a backup to the destination “${target}” at the moment, it pauses briefly and continues with the new limit. Each time that costs a few minutes of uploading. A clean-up that is running finishes with the old limit. Leave it empty for no limit.`,
      savedCleanUpRunning: 'Saved. The clean-up that is running finishes with the old limit.',
      error: 'Please enter a whole number from 1 or leave the field empty.',
      errorTooBig: 'Please enter 10000 at most or leave the field empty.',
    },
    /** The dialog "Overall schedule". */
    overall: {
      title: 'Overall schedule',
      appliesTo: (names: string) => `Applies to: ${names}`,
      appliesToNone: 'Applies to: no destination yet',
    },
    /** The dialog of a target's public key. */
    publicKey: {
      title: (target: string) => `${target}: public key`,
      text: 'The app signs in to your server with this key. Your server must accept it for the user you entered. The app never gives out the secret part.',
      loading: 'Loading the key …',
    },
    key: {
      title: 'Backup password',
      text: 'Your backup password and the emergency key open your backups. Both are on this server so that backups run without you entering anything. They protect your data at the destination, not on the server itself.',
      show: 'Show emergency key',
      /** Beside "Print" in the dialog of the key: the printout holds a second sheet. */
      printSecondSheet: 'When you print, a second sheet “In an emergency” comes with it. If it is missing from your printout, print it again.',
      dialogTitle: 'Emergency key',
      password: 'Your account password',
      submit: 'Show',
      /** Only a password is asked here, no user name: not the login's text. */
      wrongPassword: 'The password isn’t correct.',
      emergencyTitle: 'What you need in an emergency',
      emergencyStorageBox:
        'Later you need the password of your Storage Box sub-account for the restore program. The app forgets it as soon as its key is stored. Write it down; you can also set a new one in the Hetzner console.',
      /** A Storage Box that logs in with the password: the app keeps it, and a new one locks the app out. */
      emergencyStorageBoxPassword:
        'Later you need the password of your Storage Box sub-account for the restore program. The app signs in with it itself. Write it down, and don’t set a new one in the Hetzner console as long as this destination exists.',
      /** An S3 store among the targets (SD10): the access key is not in the emergency file. */
      emergencyS3:
        'Later you need the access key of your S3 storage for the restore program, the ID and the secret part. The app doesn’t show it again. If you didn’t keep it, create a new one with the provider.',
      emergencyRows: { kind: 'Type', host: 'Address', port: 'Port', user: 'User', path: 'Folder', share: 'Share', bucket: 'Bucket' },
      /** Etappe 10: the value in the row "User" of a NAS or PC without login. */
      emergencyGuest: 'none (no sign-in)',
      /** Under the list: saves the answer that is already there as backup-notfall.json. */
      emergencyFile: 'Download emergency file',
      emergencyFileText:
        'The emergency file tells the restore program for the PC where your destinations are. It contains no password; for a destination in Google Drive it contains the client secret of your Google access. Keep it together with the emergency key and just as safe. You can find the restore program in the releases of this project. For a destination in Google Drive or in S3 storage, take the newest version; older ones don’t show it.',
      /** In place of the button when the app could not make the file now; the key is valid anyway. */
      fileUnavailable:
        'The emergency file can’t be created right now because the app couldn’t read one of its own files. The emergency key is still valid. Try again later.',
      /** The kind of each target in the list of what is needed in an emergency. */
      emergencyKinds: {
        local: 'Local folder',
        usb: 'USB drive',
        nas: 'NAS',
        storagebox: 'Hetzner Storage Box',
        sftp: 'SFTP',
        onedrive: 'OneDrive',
        gdrive: 'Google Drive',
        s3: 'S3',
      },
      /** Etappe 7, Design 8 (under "Show emergency key"): who can read the settings in a target. */
      appSettingsShared:
        'Every destination also holds the app’s settings with the access to your destinations, encrypted. Anyone who has your backup password or this key and reaches a destination can read them. Never give out either.',
      /**
       * "Put the key back from the printout" in the dialog of the key after emergency_key_missing (Etappe 8, Design 4.4).
       * `keyMissing`: under the key field when nothing is typed; nothing is sent then. `putBackDone` stands above the key;
       * with no target to prove it at (proven 0) the third sentence of B9, and never a word about targets out of reach.
       */
      putBack: {
        button: 'Put the key back from the printout',
        intro:
          'Type the emergency key from your printout. The app checks it against your destinations and puts it back only when it fits there. Your printout stays valid.',
        keyLabel: 'Emergency key',
        keyHint: 'Hyphens and spaces don’t matter.',
        passwordLabel: 'Your account password',
        submit: 'Check and put back',
        busy: 'The app is checking the key against your destinations …',
        keyMissing: 'Type your emergency key.',
        putBackDone: (proven: number, unreachable: number): string => {
          const head = 'The emergency key is on the server again.';
          if (proven === 0) {
            return `${head} You have no destination yet where the app could check it. Compare the key below with your printout character by character.`;
          }
          const where = proven === 1 ? 'The app checked it against 1 destination.' : `The app checked it against ${proven} destinations.`;
          const away = unreachable === 0 ? ''
            : unreachable === 1 ? ' 1 destination wasn’t reachable right now.' : ` ${unreachable} destinations weren’t reachable right now.`;
          return `${head} ${where}${away}`;
        },
      },
    },
    account: { title: 'Account' },
    general: {
      catchUp: 'Catch up on missed backups',
      catchUpText:
        'If the server was off at the scheduled time, the app catches up the backup two minutes after it starts. This happens once, even if several times were missed.',
    },
    /** The part "Home Assistant" (Etappe 20): three numbered steps, from the code to the card. */
    ha: {
      title: 'Home Assistant',
      line: 'Show the backup status in Home Assistant',
      intro:
        'See in Home Assistant what is backed up where, when the last backup ran and whether everything is fine. There is an integration for this, with a ready-made card for your dashboard. It only reads: Home Assistant can’t start, change or delete anything here.',
      newTab: '(opens a new tab)',
      copy: 'Copy',
      copied: 'Copied',
      install: {
        title: 'Install the integration in Home Assistant',
        marketplace: {
          title: 'From the Marketplace',
          text: 'From Home Assistant 2026.11: open the integration in the Marketplace of Home Assistant and install it. Home Assistant then asks for the connection code: paste it there.',
          button: 'Open in the Marketplace',
          missing: 'If the Marketplace can’t find it, add it there with this address:',
          addressLabel: 'Address of the integration',
        },
        command: {
          title: 'With a command',
          text: 'For older versions: paste this command into the terminal of Home Assistant (the “Terminal & SSH” app). It fetches the integration from this app.',
          label: 'Command',
        },
        manual: {
          title: 'By hand',
          text: 'Or download it as a ZIP and unpack the folder “backup_butler” into “config/custom_components” in Home Assistant.',
          button: 'Download ZIP',
        },
        /** Under the two older ways: they need a restart and the setup by hand. */
        older: {
          text: 'After the command or unpacking: restart Home Assistant (“Settings” › “System” › “Restart”), then open the setup and paste the connection code there.',
          setUp: 'Set up in Home Assistant',
        },
        version: (version: string) => `This app delivers version ${version} of the integration.`,
      },
      connect: {
        title: 'Create connection code',
        text: 'The code connects Home Assistant with this app. It is shown only once: copy it right away.',
        create: 'Create connection code',
        codeLabel: 'Connection code',
        otherAddress: (origin: string) =>
          `The code contains the address ${origin}. If Home Assistant can’t reach the app there, you can enter a different one, for example the IP address of your server.`,
        createdAt: (date: string) => `Connection code created on ${date}.`,
        lastUsed: (date: string, time: string) => `Home Assistant last asked on ${date} at ${time}.`,
        neverUsed: 'Home Assistant hasn’t asked yet.',
        renew: 'Create new code',
        renewAsk: 'The previous code will stop working. Home Assistant will ask you for the new one.',
        disconnect: 'Disconnect',
        disconnectAsk: 'Home Assistant will then receive no more data from this app.',
        cancel: 'Cancel',
      },
      card: {
        title: 'Card in the dashboard',
        text: 'Open your dashboard in Home Assistant, choose “Add card” and search for “Backup Butler”. If the card is missing there, reload the page of Home Assistant once.',
      },
    },
    /** The sign of life under the notifications (Etappe 21). */
    ping: {
      title: 'Sign of life',
      intro: 'After every backup run the app calls a watching service on the internet. If the call stays away, for example because the whole server is off, the service warns you.',
      how: 'Create a check at healthchecks.io (or your own Healthchecks), set there how often your backup runs, and copy its address here.',
      address: 'Address of the check',
      switchLabel: 'Send a sign of life',
      line: (host: string) => `To ${host}. Backing up a single entry by hand doesn’t count.`,
      setUp: 'Set up',
      change: 'Change',
      save: 'Save',
      test: 'Send test',
      cancel: 'Cancel',
      removeAskButton: 'Remove …',
      removeAsk: 'Remove the sign of life? The address will be deleted. Delete the check at the service too, or it will report your backup as missing.',
      remove: 'Remove',
      never: 'No sign of life sent yet.',
      lastOk: (day: string, time: string) => `Last arrived: ${day} at ${time}.`,
      failing: (since: string, time: string) => `Hasn’t been arriving ${since}, ${time}.`,
      sent: 'Sent. The service accepted the sign of life.',
      loadError: 'The sign of life can’t be loaded right now.',
      failures: {
        ping_address_unknown: 'The server can’t find this address. Check that it is right and that the server is online.',
        ping_unreachable: 'The service doesn’t answer.',
        ping_timeout: 'The service didn’t answer in time.',
        ping_tls_failed: 'The encrypted connection to the service failed.',
        ping_not_found: 'The service doesn’t know this check. Copy the address once more.',
        ping_refused: 'The service refused the sign of life.',
        ping_error: 'The sign of life couldn’t be sent.',
      },
    },
    /** The part "Notifications" with its two cards and dialogs (Etappe 6, Design 10.3, 11 and 17). */
    notify: {
      title: 'Notifications',
      email: {
        title: 'Email',
        intro: 'The app sends you an email when something is wrong and, if you want, after every backup and as a weekly summary on Mondays.',
        setUp: 'Set up',
        switchLabel: 'Email notifications',
        line: (to: string, host: string) => `To ${to} via ${host}`,
        removeAsk: 'Remove email notifications? The settings and the password will be deleted.',
        remove: 'Remove',
        cancel: 'Cancel',
      },
      ha: {
        title: 'Home Assistant',
        intro: 'The app sends a message to Home Assistant, for example to your phone.',
        setUp: 'Set up',
        switchLabel: 'Notifications to Home Assistant',
        line: (serviceLabel: string, address: string) => `To ${serviceLabel} via ${address}`,
        removeAsk: 'Remove notifications to Home Assistant? The settings and the access token will be deleted.',
        remove: 'Remove',
        cancel: 'Cancel',
      },
      telegram: {
        title: 'Telegram',
        intro: 'The app sends a message through your own Telegram bot, for example to your phone.',
        setUp: 'Set up',
        switchLabel: 'Notifications over Telegram',
        /** `chatLabel`: the name Telegram gave for the chat; '' when the chat ID was typed by hand. */
        line: (chatLabel: string, chatId: string) =>
          chatLabel === '' ? `To chat ${chatId} via Telegram` : `To the chat “${chatLabel}” via Telegram`,
        removeAsk: 'Remove notifications over Telegram? The settings and the bot token will be deleted.',
        remove: 'Remove',
        cancel: 'Cancel',
      },
      ntfy: {
        title: 'ntfy',
        intro: 'The app sends a message to a topic at ntfy, through ntfy.sh or your own server.',
        setUp: 'Set up',
        switchLabel: 'Notifications over ntfy',
        removeAsk: 'Remove notifications over ntfy? The settings and the access key will be deleted.',
        remove: 'Remove',
        cancel: 'Cancel',
      },
      gotify: {
        title: 'Gotify',
        intro: 'The app sends a message to your own Gotify server.',
        setUp: 'Set up',
        switchLabel: 'Notifications over Gotify',
        removeAsk: 'Remove notifications over Gotify? The settings and the access key will be deleted.',
        remove: 'Remove',
        cancel: 'Cancel',
      },
      discord: {
        title: 'Discord',
        intro: 'The app writes to a channel of your Discord server.',
        setUp: 'Set up',
        switchLabel: 'Notifications over Discord',
        removeAsk: 'Remove notifications over Discord? The webhook address will be deleted.',
        remove: 'Remove',
        cancel: 'Cancel',
      },
      pushLine: (topic: string, address: string) =>
        address === '' ? 'To the channel of the webhook' : topic === '' ? `To ${address}` : `To the topic “${topic}” at ${address}`,
      pushDialog: {
        address: 'Address of the server',
        topic: 'Topic',
        topicHint: 'Subscribe to the same name in the ntfy app. At ntfy.sh everybody who knows the topic can read along: choose a name nobody guesses.',
        stored: 'Stored. Leave empty to keep the current value.',
        withoutToken: 'Send without an access key',
        demoHint: 'In the demo the app only sends to 127.0.0.1.',
        ntfy: {
          title: 'Set up ntfy', titleChange: 'Change ntfy',
          addressHint: 'https://ntfy.sh or the address of your own server.',
          token: 'Access key (optional)', tokenHint: 'Only needed if your topic is protected. You find it in ntfy under “Account”.',
        },
        gotify: {
          title: 'Set up Gotify', titleChange: 'Change Gotify',
          addressHint: 'As you open Gotify in the browser, with http:// or https:// in front.',
          token: 'Access key', tokenHint: 'Create an application in Gotify under “Apps” and copy its token here.',
        },
        discord: {
          title: 'Set up Discord', titleChange: 'Change Discord', addressHint: '',
          token: 'Webhook address', tokenHint: 'In Discord: settings of the channel, “Integrations”, “Webhooks”, “New Webhook”, then copy the address. Whoever knows it can write to the channel.',
        },
      },
      choices: {
        onErrors: 'On errors',
        onWarnings: 'On warnings',
        afterRuns: 'After every backup',
        weekly: 'Weekly summary (Mondays at 08:00)',
      },
      /**
       * `clock`: "03:12"; `sentence`: notifyFailureShort. `day` of lastOk: "today", "yesterday" or "on 3 Dec"
       * (formatDayWord); `day` of failing: "today", "yesterday" or "3 Dec" (formatSinceDayWord).
       */
      state: {
        lastOk: (day: string, clock: string) => `Last delivered ${day} at ${clock}.`,
        never: 'Nothing delivered yet.',
        failing: (day: string, clock: string, sentence: string) => `Nothing has arrived since ${day} at ${clock}: ${sentence}.`,
      },
      buttons: {
        change: 'Change',
        test: 'Send test',
        testing: 'Sending …',
        remove: 'Remove …',
        save: 'Save',
        loadList: 'Load list',
        findChat: 'Find chat',
        finding: 'Searching …',
        trust: 'Trust this certificate',
        trustNew: 'Trust the new certificate',
      },
      emailDialog: {
        titleNew: 'Set up email',
        titleChange: 'Change email',
        provider: 'Provider',
        host: 'Server',
        port: 'Port',
        security: 'Encryption',
        user: 'User',
        password: 'Password',
        from: 'From',
        to: 'To',
        securityTls: 'SSL/TLS (usually port 465)',
        securityStarttls: 'STARTTLS (usually port 587)',
        securityNone: 'None (only on your home network, without a password)',
        passwordStored: 'A password is stored. Leave empty to keep it.',
        /** Instead of passwordStored once server or port differ from the stored ones: the server keeps it for those only. */
        passwordOtherServer: 'The stored password only applies to the previous server and port. Enter it again for this server.',
        fromHint: 'Usually this has to be the address you sign in with.',
        toHint: 'One address. If several people should get the messages, set up forwarding with your provider.',
      },
      /** The choice of the provider and the hint under it (Design 10.3); server, port and encryption come from the dialog. */
      providers: {
        gmail: {
          label: 'Gmail',
          hint: 'Gmail doesn’t accept your normal password. In your Google account, under “Security”, create an app password (2-Step Verification must be on for that) and enter it here.',
        },
        gmx: {
          label: 'GMX',
          hint: 'With GMX you may first have to allow sending through other programs: in GMX under “Email settings” › “POP3 & IMAP”.',
        },
        webde: {
          label: 'WEB.DE',
          hint: 'With WEB.DE you may first have to allow sending through other programs: in WEB.DE under “Email settings” › “POP3 & IMAP”.',
        },
        tonline: {
          label: 'T-Online',
          hint: 'T-Online wants the password for email programs, not the one for your customer account.',
        },
        icloud: {
          label: 'iCloud',
          hint: 'iCloud doesn’t accept your normal password. At Apple, under “Sign-In and Security”, create an app-specific password and enter it here.',
        },
        outlook: {
          label: 'Outlook.com',
          hint: 'With Outlook.com and Hotmail, Microsoft may no longer accept passwords from other programs. If the test doesn’t work, use another mailbox as the sender.',
        },
        other: {
          label: 'Other',
          hint: 'Server, port and encryption are in your provider’s help, usually under “SMTP” or “outgoing mail”.',
        },
      } satisfies Record<EmailProvider, { label: string; hint: string }>,
      haDialog: {
        title: 'Set up Home Assistant',
        titleChange: 'Change Home Assistant',
        address: 'Address',
        token: 'Access token',
        service: 'Send to',
        addressHint: 'The way you open Home Assistant in the browser, with http:// or https:// at the start and the port, usually 8123.',
        /** Under an address with http://: a hint in the shape of a warning, no error. */
        httpHint:
          'The address starts with http://: the access token then travels unencrypted through your network. That is usual on a home network; over the internet use https://.',
        /** The one text with the word of Home Assistant itself for the access token. */
        tokenHint:
          'In Home Assistant: click your name at the bottom left, then “Security”. At the very bottom, under “Long-lived access tokens”, choose “Create token”. Home Assistant shows the token only once.',
        tokenStored: 'An access token is stored. Leave empty to keep it.',
        /** Instead of tokenStored once the address differs from the stored one: the server keeps it for that one only. */
        tokenOtherAddress: 'The stored access token only applies to the previous address. Enter it again for this address.',
        /** Under the field when no token is typed and none can be used. */
        tokenMissing: 'Enter the access token from Home Assistant.',
      },
      /** "Set up Telegram": the bot token, and the chat the messages go to. */
      telegramDialog: {
        title: 'Set up Telegram',
        titleChange: 'Change Telegram',
        token: 'Bot token',
        /** How to get a bot: the one text with Telegram's own words. */
        tokenHint:
          'In Telegram, write to @BotFather and send it /newbot. It asks for a name for your bot and at the end gives you the bot token.',
        tokenStored: 'A bot token is stored. Leave empty to keep it.',
        /** Under the field when no token is typed and none is stored. */
        tokenMissing: 'Enter the bot token from @BotFather.',
        chat: 'Chat',
        chatHint:
          'Open your bot in Telegram and send it any message; if it is to be a group, add the bot to it. Then choose “Find chat”.',
        chatId: 'Chat ID',
        chatIdHint: '“Find chat” fills it in for you. Enter it by hand only if you already know the number of the chat.',
        /** Under the field when no chat is chosen and no chat ID typed. */
        chatMissing: 'Choose “Find chat” or enter the chat ID.',
        /** Under the dialog while the app runs as a demo: nothing goes to Telegram. */
        demoHint: 'In the demo the app sends nothing to Telegram.',
      },
      /** The answers of "Send test" and "Load list" (Design 11.4); the facts come from the fields. */
      answers: {
        emailSent: 'Sent. The mail server accepted the message; look in your mailbox, also in the spam folder.',
        haSent: (serviceLabel: string) =>
          `Sent. Home Assistant accepted the message; it should appear at ${serviceLabel} shortly.`,
        servicesFound: (n: number) => (n === 1 ? '1 destination for messages found.' : `${n} destinations for messages found.`),
        pushSent: (name: string) => `Sent. ${name} accepted the message.`,
        telegramSent: (chatLabel: string, chatId: string) =>
          `Sent. Telegram accepted the message; it should appear in ${chatLabel === '' ? `chat ${chatId}` : `the chat “${chatLabel}”`} shortly.`,
        /** After "Find chat"; `chosen`: the name of the chat that wrote last (its ID when it has no name). */
        chatsFound: (n: number, chosen: string) =>
          n === 1
            ? `1 chat found: ${chosen}.`
            : `${n} chats found. ${chosen} is selected, it was written to last; under “Chat” you can choose another one.`,
        /** After "Trust this certificate", by the button the answer came from. */
        trustedTest: 'The app now trusts this certificate. Press “Send test” once more. It is saved with “Save”.',
        trustedList: 'The app now trusts this certificate. Press “Load list” once more. It is saved with “Save”.',
        /** On a card, after the answer of a certificate: the card has no button to trust it. */
        trustInDialog: 'You can trust it under “Change”: press “Send test” there and then the button under the answer.',
        failures: {
          mail_address_unknown: (f: NotifyFacts) => `The server ${f.host} doesn’t exist. Check the spelling.`,
          mail_unreachable: (f: NotifyFacts) => `${f.host} doesn’t answer on port ${f.port}. Check server and port.`,
          mail_timeout: (f: NotifyFacts) =>
            `${f.host} didn’t answer in time. Try again in a moment; if it stays like this, check port and encryption.`,
          mail_tls_failed: () =>
            'The encrypted connection couldn’t be made. Does the encryption fit the port? Usually SSL/TLS goes with 465 and STARTTLS with 587.',
          mail_cert_untrusted: (f: NotifyFacts) =>
            `The certificate of ${f.host} isn’t signed by any known authority. If this is your own mail server, you can trust it. Fingerprint: ${f.sha256}`,
          mail_cert_name: (f: NotifyFacts) => `The certificate doesn’t belong to ${f.host}. Check the spelling of the server.`,
          mail_cert_expired: (f: NotifyFacts) => `The certificate of ${f.host} has expired or isn’t valid yet.`,
          mail_cert_changed: (f: NotifyFacts) =>
            `${f.host} shows a different certificate than the one you trusted. If you renewed it yourself, trust the new one. Fingerprint: ${f.sha256}`,
          mail_no_starttls: (f: NotifyFacts) =>
            `${f.host} doesn’t offer encryption with STARTTLS. Choose SSL/TLS or another port.`,
          mail_auth_unsupported: (f: NotifyFacts) =>
            `${f.host} requires a kind of sign-in the app can’t do. Some providers only allow signing in through their own page; then use another mailbox as the sender.`,
          mail_auth_failed: () => 'User or password was refused. Gmail and iCloud require an app password, not your normal one.',
          mail_auth_required: (f: NotifyFacts) => `${f.host} requires a sign-in. Enter user and password.`,
          mail_sender_refused: (f: NotifyFacts) =>
            `${f.host} doesn’t accept ${f.from} as the sender. Usually the sender has to be the address you sign in with.`,
          mail_recipient_refused: (f: NotifyFacts) => `${f.host} doesn’t accept ${f.to} as the recipient. Check the address.`,
          mail_refused: (f: NotifyFacts) =>
            `${f.host} refused the message. Some providers at first take messages from new programs for spam; try again later.`,
          mail_busy: (f: NotifyFacts) => `${f.host} is busy right now. Try again in a few minutes.`,
          mail_protocol: (f: NotifyFacts) => `${f.host} doesn’t answer like a mail server. Check server and port.`,
          ha_address_unknown: (f: NotifyFacts) => `The address ${f.address} doesn’t exist. Check the spelling.`,
          ha_unreachable: (f: NotifyFacts) => `Nothing answers at ${f.address}. Check address and port, usually 8123.`,
          ha_timeout: () => 'Home Assistant didn’t answer in time. Try again in a moment.',
          ha_tls_failed: () =>
            'The encrypted connection couldn’t be made. If you open Home Assistant in the browser with http://, enter the address that way too.',
          // The four of the certificate as for e-mail, with "Home Assistant" for "your own mail server" and the address.
          ha_cert_untrusted: (f: NotifyFacts) =>
            `The certificate of ${f.address} isn’t signed by any known authority. If this is Home Assistant, you can trust it. Fingerprint: ${f.sha256}`,
          ha_cert_name: (f: NotifyFacts) => `The certificate doesn’t belong to ${f.address}. Check the spelling of the address.`,
          ha_cert_expired: (f: NotifyFacts) => `The certificate of ${f.address} has expired or isn’t valid yet.`,
          ha_cert_changed: (f: NotifyFacts) =>
            `${f.address} shows a different certificate than the one you trusted. If you renewed it yourself, trust the new one. Fingerprint: ${f.sha256}`,
          ha_not_ha: (f: NotifyFacts) => `No Home Assistant answers at ${f.address}. Check the address.`,
          ha_token_refused: () => 'Home Assistant refuses the access token. Create a new one and paste it in completely.',
          ha_forbidden: () => 'The access token isn’t allowed to do that. Create it with a user who is allowed to send notifications.',
          ha_service_missing: (f: NotifyFacts) =>
            `Home Assistant no longer knows ${f.service}. Load the list again and choose another destination.`,
          ha_no_services: () =>
            'Home Assistant knows no destination for messages. Set up the Home Assistant app on your phone; after that it appears in the list.',
          ha_error: () => 'Home Assistant reported an error. Try again later.',
          push_address_unknown: () => 'The server can’t find this address. Check the spelling and whether the server is online.',
          push_unreachable: () => 'Nothing answers at this address. Check address and port.',
          push_timeout: () => 'The service didn’t answer in time. Try again in a moment.',
          push_tls_failed: () => 'The encrypted connection failed. The app doesn’t accept a self-made certificate here.',
          push_token_refused: () => 'The service refuses the access. Check the access key and whether it may write.',
          push_not_found: () => 'The service doesn’t know this destination. Check the address; at Discord the webhook may be gone.',
          push_busy: () => 'The service isn’t accepting more messages right now. Try again in a few minutes.',
          push_error: () => 'The service reported an error. Check the address.',
          telegram_address_unknown: () => 'The server can’t find api.telegram.org. Check whether it can reach the internet right now.',
          telegram_unreachable: () => 'Telegram isn’t answering. Is the server connected to the internet right now? Some networks block Telegram.',
          telegram_timeout: () => 'Telegram didn’t answer in time. Try again in a moment.',
          telegram_tls_failed: () =>
            'The encrypted connection to Telegram couldn’t be made. Check the date and time of the server; some networks filter such connections.',
          telegram_token_refused: () =>
            'Telegram refuses the bot token. Copy it from @BotFather once more, completely, from the number at the start to the last character.',
          telegram_chat_not_found: () =>
            'Telegram doesn’t know this chat. Send the bot a message and look for the chat again with “Find chat”.',
          telegram_blocked: () =>
            'The bot isn’t allowed to write to this chat. Open the bot in Telegram and press “Start”; in a group it has to be a member.',
          telegram_busy: () => 'Telegram isn’t accepting more messages from this bot right now. Try again in a few minutes.',
          telegram_in_use: () =>
            'Another program already uses this bot, so the app can’t read its chats. Create a bot of its own for the app with @BotFather, or enter the chat ID by hand.',
          telegram_no_chats: () =>
            'Nobody has written to the bot in the last 24 hours. Open it in Telegram, send it any message and choose “Find chat” once more.',
          telegram_error: () => 'Telegram reported an error. Try again later.',
        } satisfies Record<Exclude<NotifyFailureCode, 'expired'>, (f: NotifyFacts) => string>,
      },
      /** Under the dialogs while the app runs as a demo (Design 17). */
      demoHint: 'In the demo the app only sends to 127.0.0.1.',
    },
    signedInAs: (username: string) => `Signed in as ${username}.`,
    version: (version: string) => `Version ${version}`,
  },
};
