// The helpers of the English texts (Etappe 14): the same names and signatures as the helpers at the top of
// strings.de.ts. shortNames writes the words of bulk.andMore itself, so that no part has to read another.
import type {
  ApiErrorCode, AreaKind, BulkSkipReason, CopyDirectReason, CopyFailReason, EmailProvider, FailureReason, NotifyFailureCode, PathStatus, RunKind, RunResult,
  SuggestionView, VmDiskStatus,
} from '@api';
import type { GoogleWayStep, Texts } from '../strings.de.ts';

const spanHours = (n: number): string => (n === 1 ? '1 hour' : `${n} hours`);
const spanDays = (n: number): string => (n === 1 ? '1 day' : `${n} days`);
export const fallbackError = 'That didn’t work. The log of the container has more.';

/** Where "New folder" is locked, and where the server refuses the place: what to do instead. */
export const folderNotHereText =
  'You can’t create a folder here. First open a share or a folder on a disk.';

/** One sentence wherever a destination for the folders is missing: what to do, and where. */
export const noTargetText =
  'There is no destination for the folders yet. Create one under “Settings”.';

/** The button of an opened row that leads to the destinations of its folder, and the sentences that name it. */
export const whereAndHowLongText = 'Where and how long';

/** After an interrupted run the app may have removed the lock of another program: no clean-up for a while. */
export const pruneHeldText = 'After an interrupted run the app doesn’t clean up for 40 minutes. Try again after that.';

/** Fewer versions at the destination than the app expects: in the dialog and for the code alike. */
export const pruneMissingText =
  'The destination is missing versions that were still there last time. If a disk of your server is missing, cancel: otherwise the clean-up permanently deletes what these versions still need. If you removed the versions yourself, you can clean up anyway.';

/** How long a destination is overdue: at least one whole day (the server counts it only after 36 hours). */
/** "A", "A and B", "A, B and C". */
export const joinNames = (names: string[]): string =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
/** Why an item of a bulk request was left as it was (Design 10). */
export const bulkReasons: Record<BulkSkipReason, string> = {
  docker_unreachable: 'Docker isn’t answering right now',
  libvirt_unreachable: 'VM management isn’t answering right now',
  not_found: 'it no longer exists',
  no_target_left: 'it would have no destination left',
};

/** At most four names in full; more: the first two and the rest counted ("Documents, Photos and 3 more"). */
export const shortNames = (names: string[]): string =>
  names.length > 4 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : joinNames(names);
export const sinceDays = (days: number): string => (days === 1 ? 'for 1 day' : `for ${days} days`);

/** What an answer of "Send test" or "Load list" names: the fields of the dialog and the fingerprint of a certificate. */
export type NotifyFacts = { host: string; port: number; from: string; to: string; address: string; service: string; sha256: string };

/** Since when, in whole calendar days (0 today, 1 yesterday): "since today", "since yesterday", "for 3 days" (Design 3.3). */
export const sinceDayEn = (days: number): string =>
  days === 0 ? 'since today' : days === 1 ? 'since yesterday' : `for ${days} days`;

/** When something was due, in whole calendar days (0 today, 1 yesterday): "today", "yesterday", "3 days ago" (Design 3.3). */
export const dueDayEn = (days: number): string => (days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`);

/** A count of minutes as words: "1 minute", "5 minutes". */
export const minutesOf = (minutes: number): string => (minutes === 1 ? '1 minute' : `${minutes} minutes`);

/** "the last 7 Sundays", "the last Sunday": what “n daily” means where a destination backs up on one weekday only. */
export const lastWeekdays = (n: number, plural: string): string => (n === 1 ? `the last ${plural.replace(/s$/, '')}` : `the last ${n} ${plural}`);

/** "the last 5 backups", "the last backup": the same where a destination backs up every few days. */
export const lastBackups = (n: number): string => (n === 1 ? 'the last backup' : `the last ${n} backups`);

export function tooManyAttempts(seconds: number): string {
  if (seconds < 60) {
    const wait = seconds === 1 ? '1 second' : `${seconds} seconds`;
    return `Too many failed attempts. Try again in ${wait}.`;
  }
  const minutes = Math.ceil(seconds / 60);
  const wait = minutes === 1 ? '1 minute' : `${minutes} minutes`;
  return `Too many failed attempts. Try again in ${wait}.`;
}

/** The four refusals of an S3 store: the same in the app and in the program. */
export const s3Texts = {
  s3_unreachable: 'The storage isn’t answering. Check the address and the internet connection.',
  s3_key_refused: 'The provider doesn’t know this access key, or the secret part is wrong. Copy both again in full.',
  s3_bucket_missing:
    'This bucket doesn’t exist at this address. Check its name and whether it is in this region. The app doesn’t create one.',
  s3_refused: 'The provider refuses access. Check whether the access key may read and write this bucket.',
};

/** The step `whole_restore_changed` and the error of the same name: one sentence (4d). */
export const wholeRestoreChanged = 'Something has changed since the check; the app didn’t touch anything. Check again.';

/** The container is gone from Docker after a whole restore with the template back: the sentence of the step `whole_restore_container_gone` (4d). */
export const wholeGoneAfter = (name: string): string =>
  `${name} no longer exists in Docker. The data and the template are back. Create it again in Unraid: “Docker”, “Add Container”, pick my-${name} under “Template”, then “Apply”. Unraid downloads the image again.`;

/** The same when the template did not come back (no template in the state, the templates not mounted, or not written). */
export const wholeGoneNoTemplate = (name: string): string =>
  `${name} no longer exists in Docker. The data is back, the template isn’t. Set it up again in Unraid, for example under “Apps”, “Previous Apps”, or install it again from the “Apps” tab.`;

/**
 * connect_settings_newer (Etappe 7, Design 3.6) with the version of the app that saved the settings; null: the answer
 * named none.
 */
export function connectSettingsNewer(version: string | null): string {
  const which = version === null ? '' : ` (${version})`;
  return `These settings come from a newer version of the app${which}. Update the app on this server and try again.`;
}

/** The text for each code the server sends. As a Record, the compiler reports a code that has none. */
export const errorCodeTexts: Record<ApiErrorCode, string> = {
  invalid_input: 'Please check what you entered.',
  setup_already_done: 'The account already exists. Sign in.',
  setup_code_wrong: 'The code is wrong. It is in the log of the container and is different after every start.',
  setup_required: 'There is no account yet. Create one first.',
  bad_credentials: 'The user name or password is wrong.',
  // When the server names no wait; errorText puts in the one it names.
  too_many_attempts: tooManyAttempts(1),
  not_logged_in: 'You are no longer signed in.',
  missing_request_header: 'The request was incomplete. Reload the page.',
  not_found: 'That no longer exists. Reload the page.',
  host_not_allowed: 'This address isn’t allowed.',
  internal_error: fallbackError,
  backup_password_already_set: 'The backup password is already set.',
  backup_password_required: 'Set the backup password first.',
  // Etappe 8 (Design 4.4): where it is put back.
  // Etappe 10: the dialog of the key shows it with "Put the key back from the printout" under it; step 2 of the set-up can
  // show it too, without the button, so the sentence names the way (Settings, Show emergency key) itself.
  emergency_key_damaged:
    'The file with the emergency key on the server is damaged. Your backups keep running and can be opened with the backup password. Under “Settings”, with “Show emergency key”, you set it up again from the printout; the damaged file stays next to it.',
  emergency_key_missing:
    'The emergency key is missing on the server. Your backups keep running and can be opened with the backup password. Under “Settings”, with “Show emergency key”, you put it back from the printout.',
  path_not_allowed: 'This folder isn’t allowed.',
  path_not_found: 'That folder doesn’t exist.',
  target_not_empty:
    'The folder isn’t empty. Choose an empty folder, or one that already holds a backup of this app.',
  target_wrong_password: 'This folder holds a backup with a different password.',
  target_not_on_disk:
    'This folder isn’t on a disk. Choose a folder in a share or on a mounted disk.',
  target_setup_failed:
    'The destination couldn’t be created. Can the folder be written to, and is there still space? The log of the container has more.',
  remote_unreachable:
    'The server isn’t reachable. Check the address and port, and whether access from outside is turned on. After several wrong sign-ins some servers lock you out for a short while: then wait a minute and try again.',
  target_auth_failed: 'The sign-in was refused. Check the user name and password.',
  target_host_key_changed: 'The server now identifies itself with a different key than before. Check the address.',
  target_not_writable: 'This folder can’t be written to. Check the rights of the user.',
  name_taken: 'That name already exists.',
  already_added: 'That is already added.',
  target_in_use: 'This destination is still in use.',
  nothing_to_back_up: 'Nothing is turned on that can be backed up.',
  no_target: noTargetText,
  folder_not_here: folderNotHereText,
  folder_in_target:
    'You can’t create a folder in a backup destination or in the data folder of the app. Go up one level.',
  folder_exists: 'That folder already exists.',
  folder_not_created: 'The folder couldn’t be created. Can it be written to there?',
  busy: 'A backup, a restore, a deletion or a clean-up is running or waiting right now. Wait until it is done, then try again.',
  target_unreachable: 'The destination isn’t reachable. Is the disk mounted? The folder wasn’t removed.',
  backups_not_deleted:
    'The backups couldn’t be deleted completely. The folder wasn’t removed. Try again; the log of the container has more.',
  clean_up_held: pruneHeldText,
  states_missing: pruneMissingText,
  timed_out:
    'The disk or share didn’t answer in time. It may be spinning up: try again in half a minute. If that doesn’t work, check whether it is mounted.',
  target_timed_out:
    'The destination didn’t answer in time. Check whether the disk is mounted, and try again. The folder wasn’t removed.',
  prune_deferred: 'Clean-up postponed: a first upload is still running in this destination.',
  backups_partly_deleted:
    'The backups couldn’t be deleted in all destinations. The folder wasn’t removed. Try again; the app then deletes the rest.',
  upload_yielding: 'The upload is making room right now. Try again in a minute.',
  check_yielding: 'The check of a destination is making room right now. Try again in a minute.',
  target_busy: 'Another access, a clean-up or a deletion is running in this destination right now. Try again when it is done.',
  states_changed: 'The versions have changed in the meantime. Nothing was deleted. The list is being reloaded; then choose again.',
  last_state_unconfirmed: 'That would remove all versions in this destination. Confirm it in the dialog.',
  /** M11: refused for good; a reload of the list does not change it. */
  states_other_host:
    'At least one selected version comes from another server, or from this one under an earlier name. The app doesn’t delete such versions. Nothing was deleted.',
  program_not_open: 'No destination is open right now. Open a destination first.',
  program_other_target: 'There is a different destination there than expected. Check whether you chose the right destination and the right folder, then open it again.',
  program_not_a_target: 'There is no backup there.',
  program_no_keyscan: 'Without an emergency file the restore program can’t check the server, because this PC doesn’t have the tool ssh-keyscan. Open the emergency file.',
  program_busy: 'A restore is running right now. Wait until it is done, or cancel it.',
  states_not_deleted: 'The app couldn’t delete the versions. Nothing was deleted. The log has more.',
  states_partly_deleted: 'The deletion was interrupted. Some of the versions may already be deleted. The list is being reloaded; then choose again.',
  state_not_found: 'This version no longer exists. Reload the list.',
  state_path_not_found: 'This item doesn’t exist in this version.',
  state_unsupported: 'The app can’t open this version.',
  restore_place_not_allowed: 'The app can’t restore to this place. Restore to another folder.',
  search_too_short: 'Enter at least three and at most 200 characters.',
  preview_expired: 'The preview has expired or no longer fits. Open “To the original place” again.',
  signin_not_found: 'This sign-in with Microsoft has expired or was replaced by a newer one. Choose “Sign in with Microsoft” again.',
  signin_wrong_address: 'That isn’t the address of the page you landed on after signing in. Copy the whole address from the address bar of the tab with the error page: it starts with “http://localhost:53682/?code=”.',
  signin_other_state: 'This address belongs to an earlier sign-in. Use the address from the tab you opened last with “Open sign-in page”.',
  signin_cancelled: 'Microsoft didn’t finish the sign-in, for example because you chose “No” or “Cancel”. Choose “Open sign-in page” again.',
  signin_code_refused: 'Microsoft didn’t accept the code from the address. It is valid for a few minutes only, and only once. Choose “Sign in with Microsoft” again and paste the new address right away.',
  signin_port_busy: 'Another sign-in with Microsoft is using port 53682 right now. Try again in a minute; if that doesn’t work, restart the container.',
  signin_failed: 'The sign-in with Microsoft didn’t work. Try again. The log of the container says why.',
  signin_timed_out: 'The sign-in with Microsoft took too long. Choose “Sign in with Microsoft” again and paste the address right after signing in.',
  onedrive_no_drive: 'For this Microsoft account the app finds no OneDrive it can use: none, or several. Sign in with another account.',
  signin_other_account: 'You signed in with a different Microsoft account than when you created this destination. Sign in with the account whose OneDrive holds the folder.',
  onedrive_unreachable: 'OneDrive isn’t reachable right now. Check the internet connection of the server and try again in a few minutes.',
  gdrive_client_missing: 'First enter the client ID and the client secret of your Google access under “Settings” › “Destinations” › your Google Drive destination › “Change Google access”.',
  gdrive_client_not_found: 'Google doesn’t know this client ID. Copy it again in full from the Google Cloud Console (step 2, “Create access”).',
  gdrive_client_wrong_type: 'This client ID belongs to a client that can’t sign in with a code. That is usually the first client from step 1 (“Desktop app”). Use the file of the client of type “TVs and Limited Input devices” (step 2, “Create access”).',
  gdrive_client_refused: 'Google refuses the access of the app. Under “Settings” › “Destinations” › your Google Drive destination › “Change Google access”, check the client ID and the client secret, and in the Google Cloud Console check that the client still exists and the “Google Drive API” is turned on.',
  gdrive_client_in_use: 'As long as there is a destination in Google Drive, the Google access stays entered: you can only replace the client secret of the same client ID. To remove it or to use another client, first remove the destinations in Google Drive.',
  gdrive_unreachable: 'Google Drive isn’t reachable right now. Check the internet connection of the server and try again in a few minutes.',
  gdrive_signin_not_found: 'This sign-in with Google is no longer valid: it has expired, was replaced by a newer one, or the Google access was changed in the meantime. Choose “Sign in with Google” again.',
  gdrive_signin_denied: 'Google didn’t finish the sign-in, for example because you chose “Cancel” or didn’t allow access to Google Drive. Choose “Sign in with Google” again.',
  gdrive_signin_timed_out: 'The code expired before the sign-in with Google was done. Choose “Sign in with Google” again and enter the new code right away.',
  gdrive_signin_failed: 'Google answered differently than the app expects. Try again. The log of the container says why.',
  gdrive_folder_twice: 'Your Google Drive has two folders with this name that the app can see, and it doesn’t know which one is meant. Don’t delete or rename anything; give another folder when you create the destination. If this is about a destination that already exists, see section 12b of the guide.',
  gdrive_other_account: 'With this sign-in the app can’t see the folder of the destination. Sign in with the Google account whose Google Drive holds the folder. If you took away the app’s access at Google earlier, see section 12b of the guide.',
  // USB drive, NAS or PC, S3 (destinations outside, part 4).
  usb_not_on_disk:
    'Choose a folder on a mounted USB drive under /mnt/disks. If it is plugged into the server, turn on “Auto mount” in “Unassigned Devices”.',
  nas_unreachable: 'The device isn’t answering. Check the address, and whether it is turned on and on your home network.',
  nas_logon_refused: 'The device refused the sign-in. Check the user name and password.',
  nas_share_missing: 'This share doesn’t exist on the device. Check its name; in Explorer it is shown under the device.',
  nas_not_writable: 'The user may not write to this share. On the device, give them write rights for the share.',
  // Etappe 10: a NAS or PC without login.
  nas_guest_refused:
    'The device lets nobody in without signing in. On the device, allow access for guests, or choose “With user name and password”.',
  nas_guest_not_writable:
    'Without signing in, the app may not write to this share. On the device, allow guests to write to this share, or choose “With user name and password”.',
  ...s3Texts,
  // Docker container (Etappe 4). needs_circle without the chain: the page names it with t.docker.needs.circle.
  first_upload_confirm: 'Please confirm first how long the container will be stopped.',
  needs_circle: 'That would make a circle.',
  whole_restore_changed: wholeRestoreChanged,
  docker_unreachable: 'The app can’t check this container right now. At the top, in the “Docker” section, it says why.',
  // VMs (Etappe 5).
  vm_confirm: 'Please confirm first what the backup of this VM means.',
  libvirt_unreachable: 'The app can’t reach VM management right now.',
  vm_restore_refused: 'This VM can’t be restored right now. Check again.',
  // Notifications (Etappe 6, Design 11.3, 11.4 and 17; N3). The fields of the dialogs name the field beside them.
  notify_host_missing: 'Enter the server, for example the one from the help of your provider.',
  notify_port_invalid: 'The port is a number from 1 to 65535.',
  notify_address_invalid: 'That isn’t an email address as the app knows it: an address without spaces and without umlauts.',
  notify_password_in_clear:
    'Without encryption the app sends no password. Choose SSL/TLS or STARTTLS, or leave user name and password empty.',
  notify_password_missing: 'The password for the user is missing.',
  notify_ha_address_invalid: 'The address starts with http:// or https:// and has no path and no user.',
  // The design names no sentence for these two; they say what to do, in the words of the dialogs.
  notify_service_missing: 'Choose where the messages go. The choice fills “Load list”.',
  notify_line_break: 'A field contains a line break. Enter each value on one line.',
  notify_test_running: 'A test is already running. Wait until it is done.',
  notify_demo_local_only: 'In the demo the app only sends to 127.0.0.1.',
  // Telegram: under the field "Bot token" or "Chat ID" of the dialog.
  notify_telegram_token_invalid:
    'That doesn’t look like a bot token: digits, a colon, then letters and digits. Copy it from @BotFather once more, completely.',
  notify_telegram_chat_invalid: 'That isn’t a chat ID. It is a number, for groups with a minus in front. The easiest way is “Find chat”.',
  notify_demo_no_telegram: 'In the demo the app sends nothing to Telegram.',
  notify_push_address_invalid: 'That isn’t a fitting address. It starts with http:// or https://, without a user and password in it.',
  notify_push_topic_invalid: 'The topic may only contain plain letters, digits, - and _, at most 64 characters.',
  notify_push_token_invalid: 'Enter the access key. If you changed the address, you need it once more.',
  notify_push_webhook_invalid: 'That isn’t a webhook address of Discord. It starts with https://discord.com/api/webhooks/.',
  ping_address_invalid: 'That isn’t a fitting address. Copy it from the watching service completely, with https:// in front and without /fail at the end.',
  // Emergency and care (Etappe 7): Connect (Design 3.6, table "Errors"), Check (Design 8), the rest P11.
  connect_wrong_secret:
    'The backup can’t be opened with this password or key. Check whether you made a typo. For the emergency key only letters and digits count.',
  connect_no_backup:
    'This folder holds no backup. Check the folder; it is in the emergency file or on the sheet “In an emergency” if you printed it from Settings.',
  connect_no_settings:
    'This destination holds backups, but no saved settings of the app. That is so for backups made before this version of the app. If another destination has newer backups, try that one. Otherwise choose “Continue without settings”: the app only takes over this destination, and you set up folders and schedules again.',
  // Without the version the answer names; t.errors.connectSettingsNewer puts it in.
  connect_settings_newer: connectSettingsNewer(null),
  connect_settings_damaged:
    'The saved settings in this destination can’t be read. Try another destination. Otherwise choose “Continue without settings”.',
  connect_key_wrong:
    'This key doesn’t open the backup. Check whether you made a typo, or choose “I no longer have the key”.',
  connect_expired: 'That took too long. Please start again with “Open backup”.',
  connect_not_allowed:
    'This app is already set up. An existing backup can only be connected on a new, empty installation.',
  check_held: 'After an interrupted run the app doesn’t check for half an hour. Try again after that.',
  check_deferred: 'Check postponed: a first upload is still running in this destination.',
  target_taken_over:
    'Another server has taken over this destination. First choose “Keep backing up here”, or remove the destination here.',
  not_taken_over: 'This destination hasn’t been taken over by another server. Reload the page.',
  nothing_to_ack: 'There is nothing left to confirm here. Reload the page.',
  clean_up_damaged: 'The last check found damage in this destination. Until then the app doesn’t clean up there.',
  // Wrap-up (Etappe 8): Change access (Design 2.8), put the emergency key back (4.4), space in the program (N1).
  access_other_target:
    'With this access the app doesn’t find the backup that belongs to this destination. Check whether it is the right account. Nothing was changed.',
  emergency_key_wrong: 'This key doesn’t open your backups. Check whether you made a typo. Nothing was saved.',
  emergency_key_unproven:
    'Right now none of your destinations that the app could use to check the key is reachable. Nothing was saved. Try again as soon as one of them is reachable again.',
  emergency_key_present: 'The emergency key is already on the server. Reload the page.',
  // Easier set-up (Etappe 9).
  bulk_confirm: 'Please confirm first what will change.',
  // Without the sizes, for an answer that names none; with them t.program.restore.spaceShort.
  program_space_short: 'There isn’t enough space on this drive. Choose another drive.',
  // Only Home Assistant sees it; here for completeness (the settings never ask with the code).
  ha_key_invalid: 'The connection code isn’t right. Create a new one under “Home Assistant”.',
};

/** Why a path of a container is not backed up (Design 1): in the row, and in the step `path_not_saved`. */
export const pathStatusTexts: Record<Exclude<PathStatus, 'readable'>, string> = {
  volume: 'Named Docker volume, not backed up',
  not_a_path: 'is in memory, not backed up',
  outside: 'is outside /mnt, the app can’t read it',
  missing: 'is missing on the server',
  link: 'goes through a link, the app doesn’t follow links',
  marked: 'belongs to a destination or to this app, never backed up',
  appdata_root: 'is the whole appdata folder with the folders of all containers, never backed up',
};

/** Why a disk file of a VM keeps the whole VM from being backed up (Design 2); the step `vm_file_problem` says it so. */
export const vmDiskReasonTexts: Record<Exclude<VmDiskStatus, 'readable'>, string> = {
  outside: 'isn’t under /mnt',
  missing: 'is missing',
  link: 'is behind a link',
  marked: 'is in a destination or in the data folder of the app',
  unsupported: 'has a format or a chain that the app can’t read',
};

/** The same in the row of a VM, with what follows from it. */
export const vmDiskStatusTexts: Record<Exclude<VmDiskStatus, 'readable'>, string> = {
  outside: `${vmDiskReasonTexts.outside}; so the app doesn’t back up this VM`,
  missing: `${vmDiskReasonTexts.missing}; so the app doesn’t back up this VM`,
  link: `${vmDiskReasonTexts.link}; so the app doesn’t back up this VM`,
  marked: `${vmDiskReasonTexts.marked}; so the app doesn’t back up this VM`,
  unsupported: `${vmDiskReasonTexts.unsupported}; so the app doesn’t back up this VM`,
};

/** Why a file or device of a VM is not backed up (Design 2), told in the step `vm_disk_not_saved`. */
export const vmNotSavedReasonTexts: Record<'iso' | 'passthrough' | 'elsewhere' | 'hostdev', string> = {
  iso: 'ISO file',
  passthrough: 'passed-through drive',
  elsewhere: 'isn’t in a file on the server',
  hostdev: 'passed-through device',
};

/** Why the app thinks a container needs another (Design 5), as the dialog of a suggestion says it; never a value. */
export function suggestionReason(view: Pick<SuggestionView, 'reason' | 'needs' | 'variable' | 'port'>): string {
  switch (view.reason) {
    case 'env': return view.variable === undefined ? `a setting names ${view.needs}` : `a setting names ${view.needs} (variable ${view.variable})`;
    case 'cmd': return `the start command names ${view.needs}`;
    case 'port':
      return view.port === undefined
        ? `a setting names a port of your server that ${view.needs} offers`
        : `a setting names port ${view.port} of your server, which ${view.needs} offers`;
    case 'network': return `uses the network of ${view.needs}`;
    case 'compose': return 'is part of the same Compose project';
    default: return '';
  }
}

/**
 * The nine steps of the emergency (Etappe 7, Design "The emergency, step by step"), without the example name of a
 * server: on the sheet "In an emergency" and on the page "Help".
 */
export const EMERGENCY_STEPS: string[] = [
  'You install the app from the “Apps” tab in Unraid, as you did the first time. If you can, give the new server in Unraid the same name as the old one.',
  'You create the account: user name and password. The account is new; the app doesn’t need the old password.',
  'The app asks: “Set up new” or “Connect an existing backup”. You choose “Connect an existing backup”.',
  'You tell it where a backup is, just as when you create a destination: for example the local disk (the folder), the Storage Box (address, user name, password) or OneDrive (you sign in with Microsoft). Plus your backup password or the emergency key from the printout.',
  'The app reads the destination and shows you what it found: when the settings are from and which server they come from, and how many folders, containers, VMs and destinations there are. Below that, each destination and whether it can be reached from here.',
  'If you typed the backup password, it asks for the emergency key from the printout. If you no longer have it, it makes a new one and shows it to you so you can print it. If you typed the emergency key, it uses it as the backup password too; your old password keeps opening the backups.',
  '“Take over”. The app is set up as before, and all items are turned off. Only the notifications stay on, so you hear when something goes wrong. At the top it says what comes next.',
  'Under “Restore” you bring back what you need: folders, whole containers, whole VMs.',
  'After that you turn the items back on, one after the other. Only then does the app back up again.',
];

export const basePart: Pick<Texts, 'app' | 'common' | 'nav' | 'shell' | 'setup' | 'login' | 'units' | 'remaining' | 'time' | 'errors'> = {
  app: { name: 'Backup Butler' },
  common: {
    retry: 'Try again',
    loading: 'Loading …',
    save: 'Save',
    cancel: 'Cancel',
    close: 'Close',
    moreAbout: 'More about this',
  },
  nav: {
    label: 'Main menu',
    overview: 'Overview',
    restore: 'Restore',
    log: 'Log',
    settings: 'Settings',
    logout: 'Sign out',
  },
  shell: {
    demoHint: 'Demo mode: everything here is an example. Your real data is untouched.',
    support: 'Support this project',
    supportHint: 'The app is free. If you like, you can support its development through PayPal; it is voluntary, and nobody gets more for it.',
  },
  setup: {
    title: 'Create account',
    /** Etappe 14: the label of the two language buttons, shown while no account exists. */
    language: 'Language',
    intro: 'You will use this account to sign in from now on. There is only this one.',
    code: 'Code from the log of the container',
    codeHint: 'The app writes the code to its log anew at every start; the bottom line counts. In Unraid: Docker, click the icon of the container, “Log”.',
    username: 'User name',
    password: 'Password',
    passwordHint: 'At least 10 characters.',
    passwordRepeat: 'Repeat password',
    submit: 'Create account',
    errors: {
      codeEmpty: 'Please enter the code from the log of the container.',
      usernameEmpty: 'Please enter a user name.',
      passwordTooShort: 'The password needs at least 10 characters.',
      passwordMismatch: 'The passwords don’t match.',
    },
  },
  login: {
    title: 'Sign in',
    username: 'User name',
    password: 'Password',
    submit: 'Sign in',
  },
  units: {
    bytes: ['KB', 'MB', 'GB', 'TB'],
    second: 's',
    minute: 'min',
    hour: 'h',
    /** A limit in words (formatLimit). */
    limitSeconds: (n: number) => (n === 1 ? '1 second' : `${n} seconds`),
    limitMinutes: (n: number) => (n === 1 ? '1 minute' : `${n} minutes`),
  },
  /** How long a first upload still takes (formatRemaining) or is expected to take (formatDurationEstimate). */
  remaining: {
    hours: (n: number) => (n === 1 ? 'about 1 hour left' : `about ${n} hours left`),
    days: (n: number) => (n === 1 ? 'about 1 day left' : `about ${n} days left`),
    underAnHour: 'less than an hour left',
    unknown: 'Duration not known yet',
    /** The span without the hedge (a sentence of its own brings it, or the value is a measured one). */
    spanHours,
    spanDays,
    estimateHours: (n: number) => `about ${spanHours(n)}`,
    estimateDays: (n: number) => `about ${spanDays(n)}`,
    estimateUnderAnHour: 'less than an hour',
  },
  time: {
    justNow: 'just now',
    minutesAgo: (n: number) => (n === 1 ? '1 minute ago' : `${n} minutes ago`),
    hoursAgo: (n: number) => (n === 1 ? '1 hour ago' : `${n} hours ago`),
    daysAgo: (n: number) => (n === 1 ? '1 day ago' : `${n} days ago`),
    today: 'today',
    yesterday: 'yesterday',
    tomorrow: 'tomorrow',
    /** Indexed as Date.getDay(): Sunday first. */
    weekdaysShort: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
    todayAt: (time: string) => `Today ${time}`,
    yesterdayAt: (time: string) => `Yesterday ${time}`,
    /** A day before yesterday in words, without leading zeros: "on 3 Dec" (formatDayWord). */
    onDay: (day: number, month: number) => `on ${day} ${MONTHS_SHORT[month - 1] ?? month}`,
    /** The same day after "Since": "3 Dec" (formatSinceDayWord). */
    sinceDate: (day: number, month: number) => `${day} ${MONTHS_SHORT[month - 1] ?? month}`,
  },
  errors: {
    codes: errorCodeTexts,
    network: 'The server isn’t answering. Is the container running?',
    fallback: fallbackError,
    tooManyAttempts,
    /** Etappe 7: connect_settings_newer with ApiFailure.version (null: the answer named none). */
    connectSettingsNewer,
  },
};

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const googleWayEn: readonly GoogleWayStep[] = [
  {
    station: 'Create project',
    heading: 'Create a project',
    url: 'https://console.cloud.google.com/auth/overview/personal?hl=en',
    clicks: [
      'If Google shows a choice at “Personal mode project”, choose “Create a new project” there.',
      'At “Application type” choose “Desktop app”.',
      'Select “Terms of Service”.',
      'Choose “Continue”.',
      'Google shows a window with “Client ID” and “Client secret”. Close it: the app doesn’t need this first access.',
    ],
    copy: null,
    hint: 'Google creates a project named “personal-mode-app”. It only applies to the Google account you are signed in with right now: only this account can later sign in to Google in the app.',
    picture: {
      address: 'console.cloud.google.com/auth/overview/personal',
      marks: [
        { n: 1, label: 'Personal mode project', shape: 'field' },
        { n: 2, label: 'Desktop app', shape: 'choice' },
        { n: 3, label: 'Terms of Service', shape: 'check' },
        { n: 4, label: 'Continue', shape: 'button' },
      ],
    },
  },
  {
    station: 'Create access',
    heading: 'Create the access',
    url: 'https://console.developers.google.com/auth/clients?hl=en',
    clicks: [
      'Check that the project “personal-mode-app” is selected at the top.',
      'Choose “Create client”.',
      'At “Application type” choose “TVs and Limited Input devices”.',
      'At “Name” enter the name below.',
      'Choose “Create”. Google now shows “Client ID” and “Client secret”.',
      'Choose “Download JSON” and note where the file is saved.',
    ],
    copy: 'Backup Butler',
    hint: 'Use exactly this type: only with it does the sign-in with a code work. If there is no “Download JSON”, leave the window with the two values open. In step 4 you then enter them by hand.',
    picture: {
      address: 'console.developers.google.com/auth/clients',
      marks: [
        { n: 1, label: 'personal-mode-app', shape: 'text' },
        { n: 2, label: 'Create client', shape: 'button' },
        { n: 3, label: 'Application type', shape: 'field' },
        { n: 4, label: 'Name', shape: 'field' },
        { n: 5, label: 'Create', shape: 'button' },
        { n: 6, label: 'Download JSON', shape: 'button' },
      ],
    },
  },
  {
    station: 'Turn on Drive',
    heading: 'Turn on Google Drive',
    url: 'https://console.cloud.google.com/apis/enableflow;apiid=drive.googleapis.com',
    clicks: [
      'Check that the project “personal-mode-app” is selected at the top.',
      'Choose “Next”.',
      'Choose “Enable”.',
    ],
    copy: null,
    hint: 'This step is done as soon as Google says the “Google Drive API” is turned on. If Google asks something else, confirm until it gets that far.',
    picture: {
      address: 'console.cloud.google.com/apis/enableflow',
      marks: [
        { n: 1, label: 'personal-mode-app', shape: 'text' },
        { n: 2, label: 'Next', shape: 'button' },
        { n: 3, label: 'Enable', shape: 'button' },
      ],
    },
  },
  {
    station: 'Choose file',
    heading: 'Choose the file from Google here',
    url: null,
    clicks: [
      'Below, choose the file you downloaded in step 2. It is usually called client_secret_….json.',
      'Choose “Save”.',
    ],
    copy: null,
    hint: null,
    picture: { address: null, marks: [{ n: 1, label: 'client_secret_….json', shape: 'file' }] },
  },
];
