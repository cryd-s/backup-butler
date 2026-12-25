import type { TargetKind } from './api-types.ts';
import { isInternetKind } from './targets/kinds.ts';

/*
 * Every time limit of the server in one place. A limit that strikes is neither a cancel nor a stop: the signal it
 * aborts carries a TimeLimitError, and limitStruck tells it apart from any other reason.
 */

export type { TargetKind };

// One constant per kind of call, one value per kind of target (columns: in the house on a path | NAS | over the
// internet by SFTP or S3 | the two clouds, Spec 2.8). A kind missing from a row is a compile error,
// without any caller changing.
/** TargetService.check: in the settings, in dialogs, before a clean-up and a removal. */
export const CHECK_MS: Readonly<Record<TargetKind, number>> = {
  local: 60_000, usb: 60_000, nas: 90_000, storagebox: 90_000, sftp: 90_000, s3: 90_000, onedrive: 120_000, gdrive: 120_000,
};
/**
 * TargetService.check at the start of a run: when it strikes, the whole night is lost, and a share over several
 * sleeping disks wakes them one after another.
 */
export const RUN_CHECK_MS: Readonly<Record<TargetKind, number>> = {
  local: 120_000, usb: 120_000, nas: 180_000, storagebox: 180_000, sftp: 180_000, s3: 180_000, onedrive: 240_000, gdrive: 240_000,
};
/** The check of a folder in a run (folderToBackUp). */
export const FOLDER_CHECK_MS: Readonly<Record<TargetKind, number>> = {
  local: 120_000, usb: 120_000, nas: 120_000, storagebox: 120_000, sftp: 120_000, s3: 120_000, onedrive: 120_000, gdrive: 120_000,
};
export const UNLOCK_MS: Readonly<Record<TargetKind, number>> = {
  local: 120_000, usb: 120_000, nas: 180_000, storagebox: 180_000, sftp: 180_000, s3: 180_000, onedrive: 300_000, gdrive: 300_000,
};
/** `cat config` when a target is taken over. */
export const REPOSITORY_ID_MS: Readonly<Record<TargetKind, number>> = {
  local: 120_000, usb: 120_000, nas: 180_000, storagebox: 180_000, sftp: 180_000, s3: 180_000, onedrive: 300_000, gdrive: 300_000,
};
/** `snapshots`. */
export const COUNT_STATES_MS: Readonly<Record<TargetKind, number>> = {
  local: 120_000, usb: 120_000, nas: 300_000, storagebox: 300_000, sftp: 300_000, s3: 300_000, onedrive: 600_000, gdrive: 600_000,
};
/** Per entry. */
export const FORGET_MS: Readonly<Record<TargetKind, number>> = {
  local: 300_000, usb: 300_000, nas: 300_000, storagebox: 300_000, sftp: 300_000, s3: 300_000, onedrive: 600_000, gdrive: 600_000,
};
/** "Backups löschen", the whole work. */
export const FORGET_ALL_MS: Readonly<Record<TargetKind, number>> = {
  local: 120_000, usb: 120_000, nas: 300_000, storagebox: 300_000, sftp: 300_000, s3: 300_000, onedrive: 600_000, gdrive: 600_000,
};
/** Saving the app's settings into a target, the whole work (Etappe 7, Design 2.3): in the house 2, over the internet 10 minutes. */
export const APP_SETTINGS_MS: Readonly<Record<TargetKind, number>> = {
  local: 120_000, usb: 120_000, nas: 120_000, storagebox: 600_000, sftp: 600_000, s3: 600_000, onedrive: 600_000, gdrive: 600_000,
};
/** The restic part of creating a target. */
export const CREATE_TARGET_MS: Readonly<Record<TargetKind, number>> = {
  local: 300_000, usb: 300_000, nas: 600_000, storagebox: 600_000, sftp: 600_000, s3: 600_000, onedrive: 900_000, gdrive: 900_000,
};
/** `stats`. */
export const MEASURE_USED_MS: Readonly<Record<TargetKind, number>> = {
  local: 600_000, usb: 600_000, nas: 1_200_000, storagebox: 1_200_000, sftp: 1_200_000, s3: 1_200_000, onedrive: 1_800_000, gdrive: 1_800_000,
};
/** `stats --mode raw-data <id>` vor einer ersten Kopie: wie measureUsed je Art (Design 11). */
export const COPY_STATS_MS: Readonly<Record<TargetKind, number>> = MEASURE_USED_MS;
/** Wie lange die Übersicht die Größe einer ersten Kopie je Eintrag und Quelle behält. */
export const COPY_SIZE_CACHE_MS = 600_000;
/** Wie lange die Übersicht auf diese Größe wartet; danach null („Größe unbekannt“), der Aufruf läuft weiter (CL5). */
export const COPY_SIZE_WAIT_MS = 3_000;
/** Schätzung einer Kopie aus der Dauer der letzten. */
export const COPY_ESTIMATE_FACTOR = 1.2;
/** Rhythmus eines Ziels „nur von Hand“ (und eines beschädigten Zeitplans, CP11) für die Regel der Frische. */
export const MANUAL_RHYTHM_MS = 86_400_000;
/** `backup` without progress. */
export const SILENCE_MS: Readonly<Record<TargetKind, number>> = {
  local: 900_000, usb: 900_000, nas: 900_000, storagebox: 900_000, sftp: 900_000, s3: 900_000, onedrive: 900_000, gdrive: 900_000,
};
/** `ls` of one folder of a state. */
export const LIST_DIR_MS: Readonly<Record<TargetKind, number>> = {
  local: 60_000, usb: 60_000, nas: 120_000, storagebox: 180_000, sftp: 180_000, s3: 180_000, onedrive: 300_000, gdrive: 300_000,
};
/** `ls --recursive` of a whole state (the search). */
export const SEARCH_MS: Readonly<Record<TargetKind, number>> = {
  local: 300_000, usb: 300_000, nas: 600_000, storagebox: 600_000, sftp: 600_000, s3: 600_000, onedrive: 900_000, gdrive: 900_000,
};
/** `restore --dry-run`: the preview of a restore. */
export const RESTORE_PREVIEW_MS: Readonly<Record<TargetKind, number>> = {
  local: 600_000, usb: 600_000, nas: 900_000, storagebox: 900_000, sftp: 900_000, s3: 900_000, onedrive: 1_200_000, gdrive: 1_200_000,
};
/** `restore` without progress while it writes. */
export const RESTORE_SILENCE_MS: Readonly<Record<TargetKind, number>> = {
  local: 900_000, usb: 900_000, nas: 900_000, storagebox: 900_000, sftp: 900_000, s3: 900_000, onedrive: 900_000, gdrive: 900_000,
};
/** Q5: reading restic processes per target at the same time (in the house 2, over the internet 1). */
export const READS_PER_TARGET: Readonly<Record<TargetKind, number>> = {
  local: 2, usb: 2, nas: 2, storagebox: 1, sftp: 1, s3: 1, onedrive: 1, gdrive: 1,
};
export const PRUNE_RATE_BYTES_PER_SECOND: Readonly<Record<TargetKind, number>> = {
  local: 50_000_000, usb: 50_000_000, nas: 10_000_000, storagebox: 5_000_000, sftp: 5_000_000, s3: 5_000_000, onedrive: 5_000_000, gdrive: 5_000_000,
};
/** 2 hours. */
export const PRUNE_BASE_MS = 120 * 60_000;
export const FILE_ACCESS_MS = 10_000;
/**
 * Reading the entries of a folder for a request (the folder picker, the subfolders of a folder): longer than a file
 * access. A file system that does not name the kinds of its entries is asked for each one (fs/dirents.ts), which takes
 * its time in a folder with many entries although the disk is there. The check of the folder before it keeps
 * FILE_ACCESS_MS: a disk that is gone shows there.
 */
export const FOLDER_LIST_MS = 60_000;
/** A listing for a request that took this long or longer gets one line in the log (its time and its entries). */
export const SLOW_FOLDER_LIST_MS = 2_000;
export const RESTIC_VERSION_MS = 10_000;
export const HANGING_FILE_CALLS_MAX = 8;
/** "Verbindung prüfen" of a target over the internet, the whole work. */
export const CONNECTION_TEST_MS = 120_000;
/**
 * After a NAS or PC refused the login, a check of the list of targets does not ask it again for this long (5 minutes):
 * each look at the list would cost one more refused login, which can lock the account or block the server's address.
 */
export const NAS_REFUSED_PAUSE_MS = 300_000;
/** `rclone obscure -` (and `rclone version`): a call without network. */
export const RCLONE_OBSCURE_MS = 10_000;
export const SSH_KEYSCAN_MS = 15_000;
/** Placing the app's key in ~/.ssh/authorized_keys of a Storage Box. */
export const AUTHORIZED_KEYS_MS = 60_000;
export const LIMIT_SETTLE_MS = 10_000;
/** This long after the last change of a folder's subfolders, its working backup starts anew with them. */
export const CHOICE_SETTLE_MS = 10_000;
/** S5: this long exclusive() waits for a first upload to make room before the work is given up. */
export const YIELD_WAIT_MS = 60_000;
/** The progress of a first upload is written at most once a minute. */
export const UPLOAD_PROGRESS_WRITE_MS = 60_000;
/** The rate of a first upload is measured only after ten minutes of growth, then every ten minutes. */
export const UPLOAD_RATE_MIN_MS = 600_000;
/** Two days without progress of a begun first upload: the overview warns. */
export const UPLOAD_STALL_MS = 172_800_000;
/**
 * What restic may hold back in packs on their way (128 MiB) before the silence of a backup must strike: a target over
 * the internet gets at least the time to upload it at its limit (Messung M, part C).
 */
export const SILENCE_BUFFER_BYTES = 134_217_728;
/** The rate taken for a target over the internet without an upload limit: 1 Mbit/s. */
export const SLOWEST_UPLOAD_BYTES_PER_SECOND = 125_000;
/** A sign-in at Microsoft, from its start to the pasted address; rclone authorize runs no longer (Spec E17). */
export const SIGN_IN_MS = 900_000;
/** Until rclone names the sign-in page and its redirect is read. */
export const SIGN_IN_START_MS = 15_000;
/** From handing rclone the code until rclone has ended. */
export const SIGN_IN_EXCHANGE_MS = 60_000;
/** A finished sign-in waits this long for „Ziel anlegen“ or „Neu anmelden“. */
export const SIGNED_IN_KEEP_MS = 900_000;
/** The three questions of rclone for the drive, together. */
export const ONEDRIVE_DRIVE_MS = 60_000;
/** A sign-in at Google waits at most this long for the code to be entered (and never longer than Google says; G19). */
export const GDRIVE_SIGN_IN_MS = 900_000;
/** The shortest pause between two questions to Google while a code waits. */
export const GDRIVE_POLL_MIN_MS = 5_000;
/** What Google's slow_down adds to the pause (RFC 8628). */
export const GDRIVE_SLOW_DOWN_MS = 5_000;
/** One call to Google's sign-in (device code, token, the check of the client). */
export const GDRIVE_REQUEST_MS = 15_000;

// Zustand und Benachrichtigungen (Etappe 6, Design 18).
/** The notifier evaluates the state this often. */
export const NOTIFY_EVAL_EVERY_MS = 600_000;
/** A reason must stand this long (a second sighting) before it is sent (Design 7.2). */
export const NOTIFY_CONFIRM_MS = 600_000;
/** After a run ends, the notifier waits this long for the next one before it evaluates. */
export const NOTIFY_RUN_DEBOUNCE_MS = 5_000;
/** Messages are bundled at most this long (Design 7.7). */
export const NOTIFY_BUNDLE_MAX_MS = 1_800_000;
/** The tries of a message after it was made: 1, 3, 7, 15 and 30 minutes (Design 9.1). */
export const NOTIFY_RETRY_OFFSETS_MS: readonly number[] = [60_000, 180_000, 420_000, 900_000, 1_800_000];
/** A message not delivered this long after it was made is given up. */
export const NOTIFY_GIVE_UP_MS = 1_800_000;
/** A channel without success this long, with a message given up, is a reason (notify_failing, Design 9.5). */
export const NOTIFY_FAILING_WARN_MS = 86_400_000;
/** The tick of the notifier: evaluation, outbox and weekly overview. */
export const NOTIFY_TICK_MS = 30_000;
/** The first evaluation after the start. */
export const START_EVAL_DELAY_MS = 120_000;
/** E-mail (Design 9.2): the connection, each answer of the server, the whole delivery. */
export const SMTP_CONNECT_MS = 15_000;
export const SMTP_REPLY_MS = 30_000;
export const SMTP_TOTAL_MS = 60_000;
/** Home Assistant (Design 9.2): the connection, the whole request, the largest answer read. */
export const HA_CONNECT_MS = 10_000;
export const HA_TOTAL_MS = 15_000;
export const HA_MAX_BODY_BYTES = 1_048_576;
/** The longest message sent to Home Assistant, in characters (Design 8.7). */
export const HA_MESSAGE_MAX = 1000;
/** Telegram: the connection, the whole request, the largest answer read („Chat finden"), as for Home Assistant. */
export const TELEGRAM_CONNECT_MS = 10_000;
export const TELEGRAM_TOTAL_MS = 15_000;
export const TELEGRAM_MAX_BODY_BYTES = 1_048_576;
/** The longest text sent to Telegram, in characters; Telegram itself takes 4096. */
export const TELEGRAM_MESSAGE_MAX = 4000;
/** The most chats „Chat finden" offers, and the longest name of one, in characters. */
export const TELEGRAM_MAX_CHATS = 20;
export const TELEGRAM_CHAT_LABEL_MAX = 80;
/** ntfy, Gotify, Discord (Etappe 21): the connection, the whole call, the longest text (Discord takes 2000 characters with the subject), the longest address. */
export const PUSH_CONNECT_MS = 10_000;
export const PUSH_TOTAL_MS = 15_000;
export const PUSH_MESSAGE_MAX = 1000;
export const PUSH_ADDRESS_MAX = 300;
/** The sign of life (Etappe 21): the connection, the whole call, the wait before the next try, the longest address. */
export const PING_CONNECT_MS = 10_000;
export const PING_TOTAL_MS = 15_000;
export const PING_RETRY_MS = 300_000;
export const PING_ADDRESS_MAX = 500;
/** At most this many names in a line of a message, then „und n weitere" (Design 8.2). */
export const MESSAGE_MAX_NAMES = 10;
/** Die tägliche Prüfung: nur wenn 25 Stunden lang weder ein Lauf noch eine Prüfung das Ziel erreicht hat (ZD10). */
export const TARGET_DAILY_CHECK_MS = 90_000_000;
/** A target found unreachable once is checked again after this long (Design 5.2). */
export const TARGET_RECHECK_MS = 1_800_000;
/**
 * Etappe 13 (A3): GET /api/targets answers from what the last check found; one older than this starts a new check,
 * which the list does not wait for.
 */
export const TARGET_LIST_FRESH_MS = 60_000;
/** almost_full stands below this share free and ends at ALMOST_FULL_CLEAR or more (Design 5.3). */
export const ALMOST_FULL_BELOW = 0.10;
export const ALMOST_FULL_CLEAR = 0.11;
/** Space read longer ago than this counts as unknown (8 days, Design 5.3). */
export const SPACE_FRESH_MS = 691_200_000;
/** The weekly overview: Monday (Date.getDay) at 08:00 local time; caught up within a day (Design 8.5). */
export const WEEKLY_DAY = 1;      // Montag (Date.getDay)
export const WEEKLY_HOUR = 8;
export const WEEKLY_CATCH_UP_MS = 86_400_000;

// Notfall und Pflege (Etappe 7, Design 2.3, 3.8, 4.3, 4.4, 5).
/** A target is due for its check this long after the start of its last complete round: 30 days less 12 hours. */
export const CHECK_EVERY_MS = 2_548_800_000;
/** check_overdue stands this long after it (45 days). */
export const CHECK_OVERDUE_MS = 3_888_000_000;
/** The time limit of one part of a check: this hour, and the part at its rate (checkPartMs), at most CHECK_PART_MAX_MS. */
export const CHECK_PART_BASE_MS = 3_600_000;
export const CHECK_PART_MAX_MS = 86_400_000;
/** The rate taken for a part in the house and over the internet without a limit: 2 MiB/s. */
export const CHECK_RATE_BYTES_PER_SECOND = 2_097_152;
/** The shares of a target one round of checks reads, a part per percent. */
export const CHECK_PERCENTS: readonly (1 | 2 | 5 | 10 | 20)[] = [1, 2, 5, 10, 20];
/** The states of the settings each target keeps. */
export const APP_SETTINGS_KEEP = 30;
/** app_settings_failing stands from this many failed saves in a row. */
export const APP_SETTINGS_FAILING_AFTER = 3;
/** prune_failing stands from this many failed clean-ups in a row. */
export const PRUNE_FAILING_AFTER = 3;
/** A connect is given up this long after its last request (15 minutes). */
export const CONNECT_IDLE_MS = 900_000;
/** The largest document of settings that is read from a target (20 MB). */
export const CONNECT_DOCUMENT_MAX_BYTES = 20_971_520;

/** After an abort restic gets this long before it gets SIGKILL (so far in restic/client.ts). */
export const KILL_AFTER_MS = 10_000;
/** This long an overview waits for the check of a folder (so far in overview/real.ts). */
export const FOLDER_WAIT_MS = 3000;
/** Takt der Fortschrittsmeldungen eines Laufs, keine Grenze. */
export const PROGRESS_INTERVAL_MS = 1000;
/** This long stopping waits for the queue, and after that for the server to close (task 6). */
export const STOP_WAIT_MS = 8000;
export const APP_CLOSE_WAIT_MS = 1000;
/** `dump` (a download) without a byte. */
export const DOWNLOAD_SILENCE_MS = 900_000;
/** This long the states of a target, once read, are answered from memory. */
export const STATES_CACHE_MS = 60_000;
/** Q1: this long a previewId is valid (15 minutes). */
export const PREVIEW_VALID_MS = 900_000;
/** Q5: this long changing work waits for running reads before it aborts them. */
export const READ_GATE_DRAIN_MS = 30_000;
/** Q5: this long a read waits for its place, then target_busy. */
export const READ_GATE_WAIT_MS = 10_000;
/** F-m10: this long close() waits after aborting the reads (2 × KILL_AFTER_MS + 5 s). */
export const READ_GATE_ABORT_WAIT_MS = 25_000;
/** Q6: the base time of the check after a restore (`--verify`), 15 minutes. */
export const VERIFY_BASE_MS = 900_000;
/** Q6: and the restored bytes at this rate; the kind of the target does not count, the check reads the server's disks. */
export const VERIFY_RATE_BYTES_PER_SECOND = 20_000_000;
/** M3: and this much for each restored file: the check reads every file again, however small. */
export const VERIFY_PER_FILE_MS = 10;
/** Takt der Lebenszeichen im Strom /api/events. */
export const PING_INTERVAL_MS = 25_000;
/** So lange gilt der einmalige Schlüssel des Programms (F19, F30). */
export const PROGRAM_KEY_MS = 600_000;
/**
 * So lange wartet das Programm beim Beenden, bis ein laufendes Zurückholen geendet hat: 2 × KILL_AFTER_MS + 2 s (restic
 * bekommt nach dem Abbruch KILL_AFTER_MS bis zum SIGKILL, dazu dieselbe Zeit für den Rest des Laufs und zwei Sekunden).
 */
export const PROGRAM_STOP_WAIT_MS = 2 * KILL_AFTER_MS + 2000;

// Docker is always local, so these do not depend on the kind of a target (Design 9).
/** `_ping`, the list, an inspect. */
export const DOCKER_REQUEST_MS = 30_000;
/** This long an overview waits for the list of containers. */
export const DOCKER_LIST_WAIT_MS = 3_000;
/** The list of containers, once read, is answered from memory this long. */
export const DOCKER_LIST_CACHE_MS = 5_000;
/** On top of the wait of a container, for the call that stops it. */
export const DOCKER_STOP_GRACE_MS = 60_000;
/** One start. */
export const DOCKER_START_MS = 60_000;
/** Waiting for „healthy“ after a start (Design 7.3). */
export const HEALTH_WAIT_MS = 120_000;
/** The beat of the questions about the health of a started container. */
export const HEALTH_POLL_MS = 2_000;
/** Waiting after a start of a container without a health check (Design 7.3). */
export const START_SETTLE_MS = 10_000;
/** The pause before the second try to start a container. */
export const START_RETRY_MS = 30_000;
/** The age of the check of a target from which it is checked again before a container is stopped. */
export const RECHECK_BEFORE_STOP_MS = 600_000;
/** The restart of the list of stopped containers when the app starts. */
export const RECOVERY_START_MS = 180_000;
/** The further tries while Docker does not answer. */
export const RECOVERY_RETRY_MS = 60_000;
/** The largest template of a container. */
export const CONTAINER_META_MAX_BYTES = 1_048_576;
/** The wait of a container for its stop, in seconds: default, least, most. */
export const STOP_WAIT_DEFAULT_S = 60;
export const STOP_WAIT_MIN_S = 5;
export const STOP_WAIT_MAX_S = 600;
/** 4c: the list of suggestions, once computed, is answered from memory this long; the overview recomputes in the background after it. */
export const SUGGESTIONS_CACHE_MS = 600_000;
/** 4c: how many containers are inspected at the same time for suggestions. */
export const SUGGESTIONS_PARALLEL = 4;
/** 4d: the most time the size of one path of a state may take to add up in the check of a whole restore; then it is unknown. */
export const WHOLE_SIZE_MS = 60_000;
/** 4d: the most time the size of one set-aside folder may take to add up; then it is unknown. */
export const SET_ASIDE_SIZE_MS = 60_000;
/** 4d: the highest number appended to a set-aside name when the name exists („ 2“ … „ 99“). */
export const SET_ASIDE_SUFFIX_MAX = 99;
/** 4d: free space must be at least the size of the state times this much for a copy to be kept. */
export const WHOLE_SPACE_FACTOR = 1.1;
/** 4c: the most containers one container may need. */
export const NEEDS_MAX = 50;
/** Etappe 9 (Design 8.4): the most changes one bulk order (`POST /api/entries/bulk`) may carry. */
export const BULK_MAX = 2000;
/**
 * 4d (M4 of the final review): how often the way back at the start of the app asks Docker for its list before it leaves
 * the journal open; Docker slow at boot answers at a later try.
 */
export const WHOLE_UNDO_DOCKER_TRIES = 4;
/** 4d: the pause between two of those tries; the three pauses (30 s) stay within the bound of the start (WHOLE_SIZE_MS). */
export const WHOLE_UNDO_DOCKER_PAUSE_MS = 10_000;

/** The limits of the Docker layer in `Limits.docker`; tests give smaller ones. */
export interface DockerLimits {
  requestMs: number;
  listWaitMs: number;
  listCacheMs: number;
  stopGraceMs: number;
  startMs: number;
  healthWaitMs: number;
  healthPollMs: number;
  startSettleMs: number;
  startRetryMs: number;
  recheckBeforeStopMs: number;
  recoveryStartMs: number;
  recoveryRetryMs: number;
  suggestionsCacheMs: number;
  wholeSizeMs: number;
  setAsideSizeMs: number;
}

export const DOCKER_LIMITS: DockerLimits = {
  requestMs: DOCKER_REQUEST_MS,
  listWaitMs: DOCKER_LIST_WAIT_MS,
  listCacheMs: DOCKER_LIST_CACHE_MS,
  stopGraceMs: DOCKER_STOP_GRACE_MS,
  startMs: DOCKER_START_MS,
  healthWaitMs: HEALTH_WAIT_MS,
  healthPollMs: HEALTH_POLL_MS,
  startSettleMs: START_SETTLE_MS,
  startRetryMs: START_RETRY_MS,
  recheckBeforeStopMs: RECHECK_BEFORE_STOP_MS,
  recoveryStartMs: RECOVERY_START_MS,
  recoveryRetryMs: RECOVERY_RETRY_MS,
  suggestionsCacheMs: SUGGESTIONS_CACHE_MS,
  wholeSizeMs: WHOLE_SIZE_MS,
  setAsideSizeMs: SET_ASIDE_SIZE_MS,
};

// VMs (Design 11): libvirt is always local, so these do not depend on the kind of a target.
/** Every reading call of virsh, `shutdown`, `define`, `autostart` and the temporary pools. */
export const VIRSH_CALL_MS = 30_000;
/** One start (a VM with a passed-through graphics card needs longer). */
export const VIRSH_START_MS = 120_000;
/** Switching a VM off hard. */
export const VIRSH_DESTROY_MS = 60_000;
/** `vol-download` and `vol-upload` (at most 16 MiB). */
export const VIRSH_TRANSFER_MS = 120_000;
/** This long an overview waits for libvirt. */
export const VM_LIST_WAIT_MS = 3_000;
/** The list and `dominfo` of the VMs, once read, are answered from memory this long. */
export const VM_LIST_CACHE_MS = 5_000;
/** The description and the heads of the disk files of a VM for the overview, once read, are answered from memory this long. */
export const VM_DESCRIPTION_CACHE_MS = 60_000;
/** The beat of the looks at the state of a VM while it shuts down. */
export const SHUTDOWN_POLL_MS = 2_000;
/** `shutdown` is sent again after this long. */
export const SHUTDOWN_RESEND_MS = 60_000;
/** The time a VM gets to shut itself down, in seconds: default, least, most. */
export const SHUTDOWN_WAIT_DEFAULT_S = 300;
export const SHUTDOWN_WAIT_MIN_S = 60;
export const SHUTDOWN_WAIT_MAX_S = 3_600;
/**
 * The fixed part of the window after a shutdown the app has given up on (VD14, VD26): the watcher looks, and the
 * recovery keeps the entry of a running VM, until stopped_at + 2 × the wait + this.
 */
export const VM_GIVE_UP_WINDOW_EXTRA_MS = 60_000;
/** The beat of the watcher after the app has given up waiting for a VM. */
export const GIVE_UP_WATCH_POLL_MS = 10_000;
/** The pause before the second try to start a VM. */
export const VM_START_RETRY_MS = 30_000;
/** The restart of the list of VMs held off when the app starts. */
export const VM_RECOVERY_START_MS = 180_000;
/** The further tries while libvirt does not answer. */
export const VM_RECOVERY_RETRY_MS = 60_000;
/** The largest description of a VM and the largest manifest (1 MiB). */
export const VM_DESCRIPTION_MAX_BYTES = 1_048_576;
/** The deepest nesting of elements the reader of a description accepts (Design 2: more than 64 levels is unreadable). */
export const VM_DESCRIPTION_MAX_DEPTH = 64;
/** The largest NVRAM file (16 MiB). */
export const VM_NVRAM_MAX_BYTES = 16 * 1_048_576;
/** The largest folder of TPM state (1 MiB). */
export const VM_TPM_MAX_BYTES = 1_048_576;
/** The largest snapshot file of Unraid (8 MiB). */
export const VM_SNAPSHOTDB_MAX_BYTES = 8 * 1_048_576;
/** All small files of a VM together (32 MiB); /dev/shm of a container has 64 MiB. */
export const VM_META_MAX_BYTES = 32 * 1_048_576;
/** The reader of qcow2 heads reads this much of a file (64 KiB). */
export const QCOW2_HEADER_READ_BYTES = 65_536;
/** The most files in a chain of one disk. */
export const QCOW2_CHAIN_MAX = 64;
/** The estimate before the first backup: a disk with data is read at this rate (100 MB/s). */
export const VM_READ_DATA_BPS = 100_000_000;
/** The estimate before the first backup: the empty parts of a disk are read at this rate (500 MB/s). */
export const VM_READ_HOLE_BPS = 500_000_000;
/** Whole VM back: the free space must be the occupied size of the files times this much. */
export const VM_RESTORE_SPACE_FACTOR = 1.1;
/** Whole VM back: and this much on top for each drive (1 GiB). */
export const VM_RESTORE_SPACE_SPARE = 1_073_741_824;
/** Whole VM back: the check lists at most this many entries of a folder of the state's disk files (restic ls). */
export const VM_STATE_FOLDER_LIST_MAX = 1000;
/** The estimate of a backup is rounded up to this many seconds (VP17). */
export const VM_ESTIMATE_STEP_S = 300;
/** The rate taken for a target over the internet without an upload limit, in Mbit/s (VP17). */
export const VM_ESTIMATE_DEFAULT_MBIT = 10;

/** The limits of the VM layer in `Limits.vm`; tests give smaller ones. */
export interface VmLimits {
  virshCallMs: number;
  virshStartMs: number;
  virshDestroyMs: number;
  virshTransferMs: number;
  listWaitMs: number;
  listCacheMs: number;
  descriptionCacheMs: number;
  shutdownPollMs: number;
  shutdownResendMs: number;
  giveUpWatchPollMs: number;
  startRetryMs: number;
  recoveryStartMs: number;
  recoveryRetryMs: number;
  /** 1 in der App; im Demo 1/60 (VP12). */
  shutdownWaitScale: number;
}

export const VM_LIMITS: VmLimits = {
  virshCallMs: VIRSH_CALL_MS,
  virshStartMs: VIRSH_START_MS,
  virshDestroyMs: VIRSH_DESTROY_MS,
  virshTransferMs: VIRSH_TRANSFER_MS,
  listWaitMs: VM_LIST_WAIT_MS,
  listCacheMs: VM_LIST_CACHE_MS,
  descriptionCacheMs: VM_DESCRIPTION_CACHE_MS,
  shutdownPollMs: SHUTDOWN_POLL_MS,
  shutdownResendMs: SHUTDOWN_RESEND_MS,
  giveUpWatchPollMs: GIVE_UP_WATCH_POLL_MS,
  startRetryMs: VM_START_RETRY_MS,
  recoveryStartMs: VM_RECOVERY_START_MS,
  recoveryRetryMs: VM_RECOVERY_RETRY_MS,
  shutdownWaitScale: 1,
};

export type TargetCall =
  | 'check' | 'runCheck' | 'folderCheck' | 'unlock' | 'repositoryId' | 'countStates'
  | 'forget' | 'forgetAll' | 'createTarget' | 'measureUsed'
  | 'listDir' | 'search' | 'restorePreview' | 'restoreSilence' | 'copyStats'
  | 'appSettings';

/** What a limit of a backup or a clean-up depends on. */
export interface LimitedTarget {
  kind: TargetKind;
  uploadLimitMbit: number | null;
}

/** Where the callers take their limits from; tests give smaller ones. */
export interface Limits {
  of(call: TargetCall, kind: TargetKind): number;
  /**
   * Ziele über das Internet: max(SILENCE_MS[kind], ceil(SILENCE_BUFFER_BYTES × 1000 / rate)), rate = Grenze in B/s,
   * ohne Grenze SLOWEST_UPLOAD_BYTES_PER_SECOND; sonst SILENCE_MS[kind].
   */
  silenceMs(target: LimitedTarget): number;
  /**
   * ceil(PRUNE_BASE_MS + 2 × maxRepackMiB × MiB × 1000 / rate), rate = min(Grenze in B/s,
   * PRUNE_RATE_BYTES_PER_SECOND[kind]), ohne Grenze PRUNE_RATE_BYTES_PER_SECOND[kind]: two hours, and the time to
   * read and to write the most that prune may repack.
   */
  pruneMs(maxRepackMiB: number, target: LimitedTarget): number;
  fileAccessMs: number;
  /** FOLDER_LIST_MS. */
  folderListMs: number;
  /**
   * ceil(VERIFY_BASE_MS + restoredBytes × 1000 / VERIFY_RATE_BYTES_PER_SECOND + restoredFiles × VERIFY_PER_FILE_MS): the
   * check after a restore.
   */
  verifyMs(restoredBytes: number, restoredFiles: number): number;
  /** DOWNLOAD_SILENCE_MS. */
  downloadSilenceMs: number;
  /** The times of the Docker layer; the same for every kind of target (DOCKER_LIMITS). */
  docker: DockerLimits;
  /** The times of the VM layer; the same for every kind of target (VM_LIMITS). */
  vm: VmLimits;
  /**
   * Design 4.4 Punkt 7: min(CHECK_PART_MAX_MS, CHECK_PART_BASE_MS + ceil((usedBytes ?? 0) / 100 × 1000 / rate)), rate =
   * uploadBytesPerSecond(Grenze) / 2 bei einem Ziel über das Internet mit Grenze, sonst CHECK_RATE_BYTES_PER_SECOND.
   */
  checkPartMs(target: LimitedTarget & { usedBytes: number | null }): number;
}

const ROWS: Readonly<Record<TargetCall, Readonly<Record<TargetKind, number>>>> = {
  check: CHECK_MS,
  runCheck: RUN_CHECK_MS,
  folderCheck: FOLDER_CHECK_MS,
  unlock: UNLOCK_MS,
  repositoryId: REPOSITORY_ID_MS,
  countStates: COUNT_STATES_MS,
  forget: FORGET_MS,
  forgetAll: FORGET_ALL_MS,
  createTarget: CREATE_TARGET_MS,
  measureUsed: MEASURE_USED_MS,
  listDir: LIST_DIR_MS,
  search: SEARCH_MS,
  restorePreview: RESTORE_PREVIEW_MS,
  restoreSilence: RESTORE_SILENCE_MS,
  copyStats: COPY_STATS_MS,
  appSettings: APP_SETTINGS_MS,
};

const MIB = 1024 * 1024;

/** floor(mbit × 1 000 000 / 8 / 1024): restic's --limit-upload in KiB/s for a limit in Mbit/s. */
export function uploadLimitKib(mbit: number): number {
  return Math.floor((mbit * 1_000_000) / 8 / 1024);
}

/** mbit × 125 000. */
export function uploadBytesPerSecond(mbit: number): number {
  return mbit * 125_000;
}

/** The limits of the server. No function uses `this`: each may be passed on alone. */
export const LIMITS: Limits = {
  of: (call, kind) => ROWS[call][kind],
  silenceMs: (target) => {
    if (!isInternetKind(target.kind)) return SILENCE_MS[target.kind];
    const rate = target.uploadLimitMbit === null ? SLOWEST_UPLOAD_BYTES_PER_SECOND : uploadBytesPerSecond(target.uploadLimitMbit);
    return Math.max(SILENCE_MS[target.kind], Math.ceil((SILENCE_BUFFER_BYTES * 1000) / rate));
  },
  pruneMs: (maxRepackMiB, target) => {
    const kindRate = PRUNE_RATE_BYTES_PER_SECOND[target.kind];
    const rate = target.uploadLimitMbit === null ? kindRate : Math.min(uploadBytesPerSecond(target.uploadLimitMbit), kindRate);
    return Math.ceil(PRUNE_BASE_MS + (2 * maxRepackMiB * MIB * 1000) / rate);
  },
  fileAccessMs: FILE_ACCESS_MS,
  folderListMs: FOLDER_LIST_MS,
  verifyMs: (restoredBytes, restoredFiles) =>
    Math.ceil(VERIFY_BASE_MS + (restoredBytes * 1000) / VERIFY_RATE_BYTES_PER_SECOND + restoredFiles * VERIFY_PER_FILE_MS),
  downloadSilenceMs: DOWNLOAD_SILENCE_MS,
  docker: DOCKER_LIMITS,
  vm: VM_LIMITS,
  checkPartMs: (target) => {
    const rate = isInternetKind(target.kind) && target.uploadLimitMbit !== null
      ? uploadBytesPerSecond(target.uploadLimitMbit) / 2
      : CHECK_RATE_BYTES_PER_SECOND;
    // usedBytes / 100 × 1000 / rate, written as × 10 / rate: exact in floating point for every size a disk has.
    return Math.min(CHECK_PART_MAX_MS, CHECK_PART_BASE_MS + Math.ceil(((target.usedBytes ?? 0) * 10) / rate));
  },
};

/** Every time of the VM layer `ms`, the scale of the shutdown wait 1. */
function uniformVmLimits(ms: number): VmLimits {
  return {
    virshCallMs: ms, virshStartMs: ms, virshDestroyMs: ms, virshTransferMs: ms, listWaitMs: ms, listCacheMs: ms,
    descriptionCacheMs: ms, shutdownPollMs: ms, shutdownResendMs: ms, giveUpWatchPollMs: ms, startRetryMs: ms,
    recoveryStartMs: ms, recoveryRetryMs: ms, shutdownWaitScale: 1,
  };
}

/** Every limit `ms`, also the silence, a clean-up, the check after a restore, a download and a part of a check (tests). */
export function uniformLimits(ms: number): Limits {
  return { of: () => ms, silenceMs: () => ms, pruneMs: () => ms, fileAccessMs: ms, folderListMs: ms, verifyMs: () => ms, downloadSilenceMs: ms, docker: DOCKER_LIMITS, vm: uniformVmLimits(ms), checkPartMs: () => ms };
}

/** The limits of the server, but those in `over` (tests). */
export function testLimits(over: Partial<Limits>): Limits {
  return { ...LIMITS, ...over };
}

/** The reason of a signal that a time limit aborted. Its message names no path. */
export class TimeLimitError extends Error {
  readonly limitMs: number;

  constructor(limitMs: number) {
    super(`Time limit of ${limitMs} ms reached`);
    this.name = 'TimeLimitError';
    this.limitMs = limitMs;
  }
}

/**
 * Aborts after `ms` with `new TimeLimitError(ms)`, unless one of `signals` aborts before: then it carries that
 * signal's reason. If one is aborted already, so is the result, at once.
 * Built with AbortSignal.any, never with listeners of its own on the caller's signals: one listener per call would
 * stay on a long-lived signal (MaxListenersExceededWarning in the log).
 * Beware: the result aborts at its time even when the call it was made for ended long before (its timer cannot be
 * cleared from outside). So a listener left on it fires late: remove every listener once the work has ended. And
 * `limitStruck` read after the work ended can report a limit for a call that succeeded: read it only while the work
 * is still out, or from the error the call threw.
 */
export function limitSignal(ms: number, ...signals: (AbortSignal | undefined)[]): AbortSignal {
  const time = new AbortController();
  // unref: a limit alone keeps the process from nothing.
  setTimeout(() => time.abort(new TimeLimitError(ms)), ms).unref();
  const given = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return AbortSignal.any([time.signal, ...given]);
}

/** The limit that ended `signal`; null if it is not aborted, or was aborted for another reason. */
export function limitStruck(signal: AbortSignal | undefined): number | null {
  if (signal === undefined || !signal.aborted) return null;
  return signal.reason instanceof TimeLimitError ? signal.reason.limitMs : null;
}

/** Home Assistant (Etappe 20): at most this many reasons in the status it is told, so the answer stays small. */
export const HA_REASONS_MAX = 20;
/** The key's "last used" is written at most once per this time, so a question per minute does not write every minute. */
export const HA_KEY_USED_STEP_MS = 15 * 60_000;
/** Home Assistant: how many finished runs the status tells (the card shows up to this many). */
export const HA_RECENT_MAX = 10;
/** Home Assistant: at most this many finished backups are listed per run; the rest is only counted. */
export const HA_RUN_DONE_MAX = 30;
