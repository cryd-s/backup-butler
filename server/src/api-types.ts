// Shapes the server sends and the web client reads. Types only.

/** The language of the app and of its messages (Etappe 14): one for the whole server. */
export type Lang = 'de' | 'en';

export interface StateResponse {
  setupDone: boolean;
  /** Creating the account asks for the code from the container's log; false once there is an account and in the demo. */
  setupCodeNeeded: boolean;
  loggedIn: boolean;
  demo: boolean;
  username: string | null;
  version: string;
  /** The last three are false without a session. */
  backupPasswordSet: boolean;
  emergencyKeyConfirmed: boolean;
  firstTargetAdded: boolean;
  /**
   * The assistant of the first start is open (destinations, what goes where, the schedule of each destination): from the
   * confirmed emergency key of a new installation until „Fertig“. False without a session, after connecting a backup
   * that is there already, and for every installation that was set up before the assistant existed.
   */
  assistantOpen: boolean;
  // Notfall und Pflege (Etappe 7); both false without a session.
  /** Design 3.1: Sitzung, kein Backup-Passwort, kein Ziel, kein Eintrag. */
  connectAllowed: boolean;
  /**
   * P10: nach einem Verbinden, bis ein Eintrag eingeschaltet ist oder „Verstanden" gewählt ist: true nach einem Verbinden
   * mit Einstellungen, 'without' nach „Ohne Einstellungen weiter", sonst false.
   */
  connectHint: boolean | 'without';
}

export type ApiErrorCode =
  | 'invalid_input'
  | 'setup_already_done'
  | 'setup_code_wrong'
  | 'setup_required'
  | 'bad_credentials'
  | 'too_many_attempts'
  | 'not_logged_in'
  | 'missing_request_header'
  | 'not_found'
  | 'host_not_allowed'
  | 'internal_error'
  | 'backup_password_already_set'
  | 'backup_password_required'
  | 'emergency_key_missing'
  /** Etappe 10: the file of the emergency key is there but holds no key; only showing the key answers this (409). */
  | 'emergency_key_damaged'
  | 'path_not_allowed'
  | 'path_not_found'
  | 'target_not_empty'
  | 'target_wrong_password'
  | 'target_not_on_disk'
  | 'target_setup_failed'
  /** 409: the server of a target over the internet did not answer, or dropped the connection before the login. */
  | 'remote_unreachable'
  /** 409: the server refused the login. */
  | 'target_auth_failed'
  /** 409: the server shows another host key than the one stored. */
  | 'target_host_key_changed'
  /** 409: the server took the login but refused to make the folder. */
  | 'target_not_writable'
  | 'name_taken'
  | 'already_added'
  | 'target_in_use'
  | 'nothing_to_back_up'
  | 'no_target'
  | 'folder_not_here'
  | 'folder_in_target'
  | 'folder_exists'
  | 'folder_not_created'
  | 'busy'
  | 'target_unreachable'
  | 'backups_not_deleted'
  /** No clean-up for a while after the app may have removed someone's live lock. */
  | 'clean_up_held'
  /** Fewer states at the target than the app expects: nothing was cleaned up. */
  | 'states_missing'
  /** 504: a disk, a share, or restic while a target was set up, did not answer in time. */
  | 'timed_out'
  /** 409: the check of the target, or for „Jetzt aufräumen" the unlock or the count, ran out of time. */
  | 'target_timed_out'
  /** 409: „Jetzt aufräumen" of a target over the internet while a first upload is begun there (Regel A, point 4). */
  | 'prune_deferred'
  /** 500: „Backups löschen" deleted in some targets of the folder and not in others; the folder stays. */
  | 'backups_partly_deleted'
  /** 409: a first upload was asked to make room for „Backups löschen" or „Jetzt aufräumen" and did not end in time (S5). */
  | 'upload_yielding'
  /** 409: as upload_yielding, but a part of a check was asked to make room (Design 4.6); nothing is uploaded then. */
  | 'check_yielding'
  // Wiederherstellen und Stände löschen (Etappe 3a). target_busy: 409, the gate of the target is closed or full.
  | 'target_busy' | 'states_changed' | 'last_state_unconfirmed' | 'states_not_deleted' | 'states_partly_deleted'
  | 'state_not_found' | 'state_path_not_found' | 'state_unsupported' | 'restore_place_not_allowed' | 'search_too_short' | 'preview_expired'
  /** 409: a ticked state is of another server, or of this one under a former name; nothing was deleted (M11). */
  | 'states_other_host'
  | 'program_not_open'
  | 'program_other_target'
  | 'program_not_a_target'
  | 'program_no_keyscan'
  | 'program_busy'
  // Sign-in at Microsoft (OneDrive). signin_expired is a step code and an overview reason, never an error code (F16).
  | 'signin_not_found' | 'signin_wrong_address' | 'signin_other_state' | 'signin_cancelled' | 'signin_code_refused'
  | 'signin_port_busy' | 'signin_failed' | 'signin_timed_out' | 'onedrive_no_drive' | 'signin_other_account'
  | 'onedrive_unreachable'
  // Sign-in at Google (Google Drive).
  | 'gdrive_client_missing' | 'gdrive_client_not_found' | 'gdrive_client_wrong_type' | 'gdrive_client_refused'
  | 'gdrive_client_in_use' | 'gdrive_unreachable' | 'gdrive_signin_not_found' | 'gdrive_signin_denied'
  | 'gdrive_signin_timed_out' | 'gdrive_signin_failed' | 'gdrive_folder_twice' | 'gdrive_other_account'
  // USB-Platte, NAS oder PC, S3 (Ziele außerhalb, Teil 4); each 409.
  /** The folder of a new USB-Platte does not lie, also after realpath, on a mounted disk under /mnt/disks. */
  | 'usb_not_on_disk'
  /** The NAS or PC did not answer (a name that resolves to nothing, no connection, no answer in time). */
  | 'nas_unreachable'
  /** The NAS or PC refused the login of the user with the password. */
  | 'nas_logon_refused'
  /** The share is not there on the NAS or PC. */
  | 'nas_share_missing'
  /** The user may not write into the share. */
  | 'nas_not_writable'
  /** Etappe 10, a NAS or PC without login: the device lets no guest in. */
  | 'nas_guest_refused'
  /** Etappe 10, a NAS or PC without login: guests may not write into the share (or not enter it at all). */
  | 'nas_guest_not_writable'
  /** The S3 store did not answer. */
  | 's3_unreachable'
  /** The provider does not know the access key, or its secret part does not match. */
  | 's3_key_refused'
  /** There is no such bucket at this address; the app makes none. */
  | 's3_bucket_missing'
  /** The provider refused the access for any other reason. */
  | 's3_refused'
  // Docker-Container (Etappe 4); each 409.
  /** A target over the internet was ticked for a container that has no state there yet; body: sizeBytes, uploadLimitMbit, targetName. */
  | 'first_upload_confirm'
  /** The „braucht" of a container would make a circle; body: chain (the names along the circle). */
  | 'needs_circle'
  /** Docker does not answer or its access is not `ok`, so the app cannot check the container. */
  | 'docker_unreachable'
  /** 409: the check of a whole-container restore the dialog showed no longer holds; nothing was touched (4d). */
  | 'whole_restore_changed'
  // VMs (Etappe 5).
  /** 409: switching a VM on or ticking a new target needs the confirmation of the dialog; body: estimates. */
  | 'vm_confirm'
  /** 503: libvirt does not answer or its access is not `ok`, so the app cannot look at the VM. */
  | 'libvirt_unreachable'
  /** 409: the VM cannot be restored as a whole right now; body: refusal. */
  | 'vm_restore_refused'
  // Benachrichtigungen (Etappe 6, Design 14 mit N3). Each 400 with `field`, except notify_test_running (409).
  | 'notify_host_missing' | 'notify_port_invalid' | 'notify_address_invalid' | 'notify_password_in_clear'
  | 'notify_password_missing' | 'notify_ha_address_invalid' | 'notify_service_missing' | 'notify_line_break'
  | 'notify_demo_local_only' | 'notify_test_running'
  // Telegram: the bot token or the chat ID has not the form Telegram gives them; in the demo nothing goes to Telegram.
  | 'notify_telegram_token_invalid' | 'notify_telegram_chat_invalid' | 'notify_demo_no_telegram'
  // ntfy, Gotify, Discord (Etappe 21).
  | 'notify_push_address_invalid' | 'notify_push_topic_invalid' | 'notify_push_token_invalid' | 'notify_push_webhook_invalid'
  // The sign of life (Etappe 21): not an address of a check.
  | 'ping_address_invalid'
  // Notfall und Pflege (Etappe 7): Verbinden (Design 3.6), Prüfen (4.5), zwei Server (2.9), Aufräumen nach einem Schaden (4.11).
  | 'connect_wrong_secret' | 'connect_no_backup' | 'connect_no_settings' | 'connect_settings_newer'
  | 'connect_settings_damaged' | 'connect_key_wrong' | 'connect_expired' | 'connect_not_allowed'
  | 'check_held' | 'check_deferred' | 'target_taken_over' | 'not_taken_over' | 'nothing_to_ack' | 'clean_up_damaged'
  // Abschluss (Etappe 8).
  /** 409: Anmeldung geht, aber restic öffnet am Ort nicht das Backup mit target.repoId (Design 2.3). */
  | 'access_other_target'
  /** 409: Zurücklegen, die Datei ist da und in Ordnung; der Schlüssel öffnet ein Ziel nicht; kein Ziel erreichbar (Design 4.2). */
  | 'emergency_key_present' | 'emergency_key_wrong' | 'emergency_key_unproven'
  /** 409: das Programm, zu wenig Platz für eine Plattendatei; mit neededBytes und freeBytes (Design 5.5). */
  | 'program_space_short'
  // Einfacher einrichten (Etappe 9).
  /** 409: der Sammelauftrag braucht das Ja; body: plan (Design 8.4). */
  | 'bulk_confirm'
  /** 401: Home Assistant asked without a key, with a wrong one, or no key is set (Etappe 20). */
  | 'ha_key_invalid';

export interface ApiErrorBody {
  /**
   * `field` names the field of the request that was refused; `targetName` the target the refusal is about;
   * `deletedIn` and `notDeletedIn` the targets in which „Backups löschen" deleted and did not.
   * `sizeBytes` and `uploadLimitMbit` (null: unknown or none) belong to `first_upload_confirm`, `chain` to `needs_circle`;
   * `estimates` to `vm_confirm` (one per target of the VM), `refusal` to `vm_restore_refused`.
   */
  error: {
    code: ApiErrorCode; field?: string; retryAfterSeconds?: number;
    targetName?: string; deletedIn?: string[]; notDeletedIn?: string[];
    sizeBytes?: number | null; uploadLimitMbit?: number | null; chain?: string[];
    estimates?: VmEstimate[]; refusal?: VmWholeRefusal;
    /** bulk_confirm: was sich ändert, mit dem Fingerabdruck. */
    plan?: BulkPlan;
    /** connect_no_settings, connect_settings_damaged: mit ihm geht „Ohne Einstellungen weiter". */
    connectId?: string;
    /** connect_no_settings: die übrigen Stände im Ziel. */
    found?: { stateCount: number; newestHost: string | null };
    /** connect_settings_newer: appVersion des Dokuments. */
    version?: string;
    /** program_space_short: was die Datei braucht und was am gewählten Ordner frei ist, in Bytes. */
    neededBytes?: number;
    freeBytes?: number;
  };
}

// Vorhandenes Backup verbinden (Etappe 7, Design 3.3).

export type ConnectTargetState = 'reachable' | 'wrong_secret' | 'signin_needed' | 'unreachable';
/** Design 3.3, wörtlich: no secret, no path but `place` (as TargetView.place). */
export interface ConnectFound {
  connectId: string;
  secretKind: 'password' | 'emergency_key';
  savedAt: string; serverName: string; appVersion: string;
  counts: { folders: number; containers: number; vms: number; targets: number };
  targets: { name: string; kind: TargetKind; place: string; first: boolean; state: ConnectTargetState }[];
  hostDiffers: boolean;
  /** Der Name, den diese Installation für sich nimmt (serverName ihres eigenen Dokuments), für t.connect.hostDiffers. */
  newServerName: string;
}
/** target: genau der Körper, den POST /api/targets (alle Arten) heute nimmt; geprüft von denselben Handlern. */
export interface ConnectRequest { target: Record<string, unknown>; secret: string }
export interface ConnectFinished { targets: { id: string; name: string; reachable: boolean }[] }

/**
 * What the emergency key's page tells of a target: where it is, never a password. `auth`: how a target over the
 * internet logs in, as the store keeps it (the way, no secret). `clientId`: only Google Drive, the public id of the
 * owner's Google access.
 */
export interface EmergencyTarget {
  name: string; kind: TargetKind; path?: string; host?: string; port?: number; user?: string; auth?: 'key' | 'password';
  clientId?: string;
  /** Only nas: the share on the device („Freigabe"); `path` is then the folder in it. */
  share?: string;
  /** Etappe 10, only nas: the target has no login (then no `user`). */
  guest?: true;
  /** Only s3: the bucket („Speicherbereich"); `host` is then the address of the store and `path` the folder in the bucket. */
  bucket?: string;
}

export interface EmergencyKeyResponse {
  emergencyKey: string;
  /** Only in the answer of POST /api/secrets/emergency-key. */
  targets?: EmergencyTarget[];
  /** Only in the answer of POST /api/secrets/emergency-key: the content of backup-notfall.json. */
  emergencyFile?: EmergencyFile;
  /** Only true: the file could not be made now (a file of the app could not be read in time); the key is valid anyway. */
  emergencyFileUnavailable?: boolean;
}

/** Design 4.2. Anfrage von POST /api/secrets/emergency-key/restore. */
export interface EmergencyKeyPutBackRequest { password: string; emergencyKey: string }
/** Die Antwort von „Notfallschlüssel anzeigen" (mit targets, emergencyFile wie dort) und putBack. */
export interface EmergencyKeyPutBackResponse extends EmergencyKeyResponse { putBack: { proven: number; unreachable: number } }

/** One target of the emergency file: where it is and the public host keys of its server; no password, no sign-in. */
export interface EmergencyFileTarget {
  name: string; kind: TargetKind; repoId: string;
  /** local, usb: the folder at the server; storagebox, sftp: the folder at the remote server; onedrive: the folder in OneDrive. */
  path: string;
  host?: string; port?: number; user?: string;
  /** Only storagebox, sftp: the lines of the target's known_hosts. */
  knownHosts?: string[];
  /**
   * Only gdrive: the access at Google that the program needs to sign in (Spec G18); never a sign-in. The client
   * secret is the one secret this file holds.
   */
  clientId?: string; clientSecret?: string;
  /**
   * Only s3 (never its access key): the bucket, the region and how the store is addressed ('dns': the bucket in the
   * host name, as Hetzner wants it; 'auto': restic's default). `host` is then the address of the store, without a scheme,
   * and `path` the folder in the bucket. A nas has `path` '<share>/<folder>' and `host`, `user`. Older programs pass over
   * fields they do not know.
   */
  bucket?: string; region?: string; bucketLookup?: 'dns' | 'auto';
}

/**
 * backup-notfall.json: what the program for the PC needs to find and check the targets; it holds no password and no
 * sign-in; for Google Drive it holds the client secret.
 */
export interface EmergencyFile { format: 'unraid-backup-notfall'; version: 1; createdAt: string; appVersion: string; targets: EmergencyFileTarget[] }

/** Der Start einer Anmeldung bei Microsoft: die Kennung und Microsofts Anmeldeseite. */
export interface SignInStartResponse { signInId: string; loginUrl: string }
export interface OneDriveTargetInput { kind: 'onedrive'; name: string; path: string; uploadLimitMbit: number | null; signInId: string }
export interface ProgramSignInState { phase: 'waiting' | 'signed_in' | 'failed'; code: ApiErrorCode | null }

/** Der Start einer Anmeldung bei Google: der Code, den der Besitzer eintippt, und Googles Seite dafür. */
export interface GoogleSignInStartResponse { signInId: string; userCode: string; verificationUrl: string; expiresAt: string }
export interface GoogleSignInState { phase: 'waiting' | 'signed_in' | 'failed'; code: ApiErrorCode | null }
export interface GoogleDriveTargetInput { kind: 'gdrive'; name: string; path: string; uploadLimitMbit: number | null; signInId: string }
export interface GoogleClientView { clientId: string | null }

/** POST /api/targets with a USB-Platte (targets/kinds/usb.ts): a folder on a mounted disk under /mnt/disks. */
export interface UsbTargetInput { kind: 'usb'; name: string; location: string }
/**
 * POST /api/targets and /api/targets/test with a NAS or PC in the home network (targets/kinds/nas.ts). `port`: only
 * the tests send it (without it 445); `path`: the folder in the share. Etappe 10: `guest: true` is a share without login
 * (rclone's user `guest` with no password); `user` and `password` are then not read. Without it both are required.
 */
export interface NasTargetInput {
  kind: 'nas'; name: string; host: string; port?: number; share: string; guest?: boolean; user?: string; password?: string; path: string;
}
/**
 * POST /api/targets and /api/targets/test with an S3 store (targets/kinds/s3.ts). `location`: only Hetzner (fsn1, nbg1,
 * hel1); `endpoint`: every other provider, without https://; `region`: only 'other', and optional; `path`: the folder
 * in the bucket.
 */
export interface S3TargetInput {
  kind: 's3'; name: string; provider: 'hetzner' | 'b2' | 'wasabi' | 'other';
  location?: string; endpoint?: string; region?: string;
  bucket: string; accessKeyId: string; secretAccessKey: string; path: string; uploadLimitMbit: number | null;
}
/** What the form of a kind with a handler sends (web/src/components/<Kind>TargetForm.tsx). */
export type KindTargetInput = UsbTargetInput | NasTargetInput | S3TargetInput;

/** "Verbindung testen": what the folder at the server holds, and its space. */
export interface ConnectionTestResponse { folder: 'new' | 'empty' | 'target'; freeBytes: number | null; totalBytes: number | null }

export type TargetKind = 'local' | 'usb' | 'nas' | 'storagebox' | 'sftp' | 'onedrive' | 'gdrive' | 's3';

/** How much of the stored data a monthly check reads from the target (Design 4.2). */
export type CheckPercent = 1 | 2 | 5 | 10 | 20;
/** Design 4.8, wörtlich, mit percent: CheckPercent. */
export interface TargetCheckView {
  percent: CheckPercent;
  lastCompleteAt: string | null;
  result: 'ok' | 'damaged' | null;
  resultAt: string | null;
  /** When the next round is due. */
  dueAt: string;
  open: { partsDone: number; parts: number; startedAt: string } | null;
  damage: { errors: number; brokenPacks: number; repairIndex: boolean } | null;
  /** Only over the internet. */
  downloadEstimateBytes: number | null;
  /** Etappe 21: how the last trial restore ended; missing before the first. */
  trial?: { at: string; ok: boolean; files: number; entries: number };
}

export interface TargetView {
  id: string;
  name: string;
  kind: TargetKind;
  /** Where the target is: the path, `host/path` of a Storage Box, `host[:port]/path` of an SFTP server. */
  place: string;
  createdAt: string;
  usedBytes: number | null;
  /** When the last successful clean-up began; null when there was none. */
  lastPrunedAt: string | null;
  freeBytes: number | null;
  totalBytes: number | null;
  reachable: boolean;
  /**
   * Etappe 13 (A3): when the check was made that `reachable`, `freeBytes`, `totalBytes` and `signin` come from (ISO);
   * null only when a check of this request answered without a time (it was refused before it reached the target).
   */
  checkedAt: string | null;
  /** Etappe 13 (A3): a check of the target is out right now; the list answered from the last one and follows. */
  checking: boolean;
  /**
   * Bei Arten mit Anmeldung: 'expired' nach zwei Ablehnungen; 'client_refused' nur bei gdrive, aus der Prüfung, von der
   * `checkedAt` spricht (nie gespeichert, nach einem Neustart also nicht mehr).
   */
  signin?: 'ok' | 'expired' | 'client_refused';
  /** A folder ticks the target. */
  inUse: boolean;
  /** How the app logs in at a target over SFTP; null for the others. */
  auth: 'key' | 'password' | null;
  /**
   * Its own rhythm; null when it follows the overall schedule. Stored text that is no readable schedule gives null here
   * and in `effectiveSchedule` (the text stays in the database untouched).
   */
  schedule: Schedule | null;
  effectiveSchedule: Schedule | null;
  /** The next due time; null for "nur von Hand" and for a damaged schedule. */
  nextDueAt: string | null;
  retention: Retention;
  uploadLimitMbit: number | null;
  /** The kinds that go over the internet take an upload limit. */
  takesUploadLimit: boolean;
  /** Bytes per second as last measured at the target; null without a measurement. */
  measuredBytesPerSecond: number | null;
  /** Names of the folders that tick the target. */
  usedBy: string[];
  /** Names of the folders that tick it and keep their own numbers. */
  ownRetentionItems: string[];
  /** Names of the folders that hold states there and no longer tick it. */
  olderStatesOf: string[];
  /**
   * Only usb (there always, also null): when a run by schedule first found the disk missing; null while it was not
   * missed. Left out for every other kind.
   */
  missedAt?: string | null;
  /** Je Quelle, aus der eingeschaltete Container oder VMs in dieses Ziel kopieren; fits null: Polynom unbekannt. */
  copyFit: { sourceName: string; fits: boolean | null }[];
  // Notfall und Pflege (Etappe 7, Design 2.9, N6).
  /** When the app last saved its own settings into this target; null: never. */
  appSettingsSavedAt: string | null;
  /** savedAt of the state of the other server that took this target over; null: not taken over. */
  takenOverAt: string | null;
  /** „Hier weiter sichern" was chosen; the next save writes without the check. */
  takeBackPending: boolean;
  /** Nur unbestätigt. */
  otherWriter: { at: string } | null;
  /** null only while the target has no row in target_checks (N6). */
  check: TargetCheckView | null;
  // Abschluss (Etappe 8, Design 2.7).
  /** storagebox, sftp, nas: settings.user; jede andere Art: null. Etappe 10: ein NAS ohne Anmeldung: null. */
  user: string | null;
  /** Etappe 10: nur ein NAS oder PC ohne Anmeldung. */
  guest?: true;
  /** Etappe 9: immer alle drei Arten. */
  kinds: Record<AreaKind, TargetKindView>;
}

/** Etappe 9 (Design 5), wörtlich. */
export interface TargetKindView {
  schedule: Schedule | null;          // eigener Zeitplan der Art, null = wie das Ziel
  effectiveSchedule: Schedule | null; // wirksam (null: nicht lesbar)
  nextDueAt: string | null;
  retention: Retention | null;        // eigene Zahlen der Art, null = wie das Ziel
  effectiveRetention: Retention;
  usedBy: string[];                   // Einträge dieser Art, die das Ziel anhaken
  ownRetentionItems: string[];        // davon die mit eigenen Zahlen
}

/** Ein Zeitplan, wie die Seite ihn schickt: everyDays ohne from (der Server setzt es). */
export type SentSchedule =
  | Exclude<Schedule, { kind: 'everyDays' }> | Omit<Extract<Schedule, { kind: 'everyDays' }>, 'from'>;
/** PATCH /api/targets/:id, Feld kinds (Design 4): eine fehlende Art oder ein fehlendes Feld bleibt; null = wie das Ziel. */
export type TargetKindsPatch = Partial<Record<AreaKind, { schedule?: SentSchedule | null; retention?: Retention | null }>>;

// Sammelauftrag (Etappe 9, Design 8.4).
export type EntryRef = { kind: 'folders'; id: string } | { kind: 'docker'; name: string } | { kind: 'vms'; uuid: string };
export interface BulkChange { entry: EntryRef; enabled?: boolean; addTargetIds?: string[]; removeTargetIds?: string[] }
/** POST /api/entries/bulk; höchstens 2000 Änderungen; confirm: plan.fingerprint aus der Rückfrage. */
export interface BulkRequest { changes: BulkChange[]; confirm?: string }
export type BulkSkipReason = 'docker_unreachable' | 'libvirt_unreachable' | 'not_found' | 'no_target_left';
export interface BulkPlan {
  /**
   * SHA-256 (hex, klein) über die JSON mit sortierten Schlüsseln von { plan ohne fingerprint, request ohne confirm,
   * je geändertem Eintrag: eingeschaltet oder nicht und seine Ziele danach }.
   */
  fingerprint: string;
  /** Je Quelle: die Container, die eingeschaltet werden oder deren Quelle wechselt (ohne die in firstUploads, R14);
   *  with: über „Braucht“ mitangehaltene, die nicht selbst in der Anfrage stehen, nie „diese App“. */
  holds: { targetName: string; names: string[]; with: string[] }[];
  /** Je VM, die eingeschaltet wird oder deren neue Quelle noch keinen Stand hat: die Schätzung ihrer Quelle. */
  shutdowns: { name: string; targetName: string; seconds: number; remote: boolean; sizeBytes: number | null; uploadLimitMbit: number | null }[];
  /** Je Container, für den der Einzelweg first_upload_confirm sagen würde. */
  firstUploads: { name: string; targetName: string; sizeBytes: number | null; uploadLimitMbit: number | null }[];
  /** Je Ziel über das Internet, das Ordnern neu angehakt wird, ohne fertiges erstes Backup dort.
   *  sizeBytes: Summe; null, sobald eine Größe fehlt (E9-23). */
  folderUploads: { targetName: string; names: string[]; sizeBytes: number | null; uploadLimitMbit: number | null; measuredBytesPerSecond: number | null }[];
  /** Je Ziel, das Einträgen (jeder Art) weggenommen wird, die dort Stände haben (lastSuccessAt gesetzt). */
  dropped: { targetName: string; names: string[] }[];
  /** Je Ziel über das Internet, das Containern oder VMs neu angehakt wird, nicht ihre Quelle wird und dort kein fertiges erstes Backup hat. */
  firstCopies: { targetName: string; names: string[] }[];
  skipped: { name: string; reason: BulkSkipReason }[];
  changed: number;
  unchanged: number;
}
export interface BulkResponse { changed: number; unchanged: number; skipped: { name: string; reason: BulkSkipReason }[]; working: boolean }

/** Design 2.3, wörtlich. Anfrage von PUT /api/targets/:id/access. Etappe 10: ein NAS auch ohne Anmeldung (`guest: true`). */
export type TargetAccessInput =
  | { kind: 'storagebox' | 'sftp' | 'nas'; user: string; password: string }
  | { kind: 'nas'; guest: true }
  | { kind: 's3'; accessKeyId: string; secretAccessKey: string };
export interface TargetAccessResponse { target: TargetView; keyFallback: boolean; userChanged: boolean }

/** A folder in a listing; also the answer when a folder was made. */
export interface FolderEntry {
  name: string;
  path: string;
  /**
   * Etappe 17, only in a listing of the shares (`root=shares`): the appdata folder itself. It can be opened, and it is
   * never added as a folder to back up.
   */
  appdataRoot?: true;
}

export interface BrowseResponse {
  root: 'shares' | 'data' | 'pc';
  /** The cleaned path of the folder shown. */
  path: string;
  /** The folder above, never above the root; null at the root. */
  parent: string | null;
  entries: FolderEntry[];
}

/**
 * GET /api/stick (Etappe 21): the boot drive of Unraid. off: not on this server (the demo); missing: the container does
 * not see it (the mount „Unraid-Stick" is not set up); ready: it can be added as a folder with `path`; added: it is one.
 */
export type StickView = { state: 'off' | 'missing' | 'added' } | { state: 'ready'; path: string; name: string };

export type Health = 'idle' | 'waiting' | 'ok' | 'warning' | 'error';
export type ReasonLevel = 'error' | 'warning' | 'note';
interface ReasonBase {
  /** Gleicher Grund = gleicher Schlüssel (7.3): code|itemId|targetId|channel, fehlende Teile '-'. */
  key: string;
  level: ReasonLevel;
  /** false: steht im Kasten, geht nie als Nachricht hinaus. */
  notify: boolean;
}
export type StatusReason = ReasonBase & (
  | { code: 'vm_restore_incomplete'; itemId: string; name: string }
  | { code: 'container_start_failed'; itemId: string; name: string }
  | { code: 'vm_start_failed'; itemId: string; name: string }
  | { code: 'signin_expired'; targetId: string; target: string; targetKind: 'onedrive' | 'gdrive' }
  | { code: 'target_refused'; targetId: string; target: string; why: 'auth' | 's3' | 'host_key' }
  | { code: 'target_unreachable'; targetId: string; target: string; days: number }
  | { code: 'failed'; itemId: string; item: string; targetId: string; target: string; copy: boolean }
  | { code: 'docker_unreachable' }
  | { code: 'libvirt_unreachable' }
  | { code: 'usb_missing'; targetId: string; target: string; days: number }
  | { code: 'never_backed_up'; itemId: string; item: string; targetId: string; target: string; days: number }
  | { code: 'overdue'; itemId: string; item: string; targetId: string; target: string; days: number }
  | { code: 'upload_stalled'; itemId: string; item: string; targetId: string; target: string; days: number; copy: boolean; vm: boolean }
  | { code: 'almost_full'; targetId: string; target: string; freeBytes: number; totalBytes: number }
  | { code: 'container_gone'; itemId: string; name: string }
  | { code: 'vm_gone'; itemId: string; name: string }
  | { code: 'source_missing'; itemId: string; item: string }
  | { code: 'shrunk'; itemId: string; item: string }
  | { code: 'unreadable'; itemId: string; item: string }
  /** Etappe 21: the last backup brought far more new data than any of the ones before it (at most usualBytes). */
  | { code: 'grown'; itemId: string; item: string; targetId: string; target: string; newBytes: number; usualBytes: number }
  /** Etappe 21: the last backup took `times` times as long as the longest of the ones before it. */
  | { code: 'slow'; itemId: string; item: string; targetId: string; target: string; times: number }
  | { code: 'pair_warning'; itemId: string; item: string; targetId: string; target: string }
  | { code: 'run_warning'; runId: string; at: string }
  | { code: 'container_paused'; itemId: string; name: string }
  | { code: 'vm_paused'; itemId: string; name: string }
  | { code: 'notify_failing'; channel: NotifyChannelKind; days: number }
  | { code: 'no_target'; itemId: string; item: string }
  | { code: 'nothing_on' }
  | { code: 'setup_no_target'; areas: AreaKind[] }
  | { code: 'setup_none_ticked'; areas: AreaKind[] }
  // Notfall und Pflege (Etappe 7, Design 4.9).
  /** days: seit result_at. */
  | { code: 'check_failed'; targetId: string; target: string; days: number }
  /** Etappe 21: files restored on trial did not come back whole. days: since then. */
  | { code: 'trial_failed'; targetId: string; target: string; days: number }
  /** at: taken_over_at. */
  | { code: 'target_taken_over'; targetId: string; target: string; at: string }
  /** at: savedAt des fremden Stands. */
  | { code: 'other_writer'; targetId: string; target: string; at: string }
  /** days: seit prune_failed_since. */
  | { code: 'prune_failing'; targetId: string; target: string; days: number }
  /** days: seit dem ersten Fehlschlag der Reihe. */
  | { code: 'app_settings_failing'; targetId: string; target: string; days: number }
  /** days: seit last_complete_at (ohne: created_at). */
  | { code: 'check_overdue'; targetId: string; target: string; days: number }
);
export type AreaKind = 'folders' | 'docker' | 'vms';
export type Schedule =
  | { kind: 'daily'; time: string } // 'HH:MM'
  | { kind: 'weekdays'; weekdays: number[]; time: string } // 1 = Montag … 7 = Sonntag
  | { kind: 'monthly'; day: number; time: string }
  /** days 2..30, from: the first day of the grid, 'YYYY-MM-DD' in local time */
  | { kind: 'everyDays'; days: number; time: string; from: string }
  | { kind: 'manual' };

/** What the backups of one folder into one target left, as the overview tells it. */
export interface OverviewPair {
  targetId: string;
  targetName: string;
  kind: TargetKind;
  /**
   * A target that cannot be reached is `failed`: the pair holds only its last result (the reason is in the log).
   * `waiting`: no backup into this target was tried yet. `usb_missing`: the target is a USB-Platte that a run by
   * schedule found missing (yellow, before `overdue`). `never`: the first planned backup after the tick is past by more
   * than the slack and none was stored (Design 5.1). `warning`: the last backup warned without `lastWarning` (Design 5.4).
   */
  state:
    | 'ok' | 'waiting' | 'unreadable' | 'overdue' | 'failed' | 'first_upload' | 'first_upload_paused' | 'first_upload_stalled'
    | 'usb_missing' | 'never' | 'warning';
  lastSuccessAt: string | null;
  /** The next due time of the target; null: only by hand. */
  nextDueAt: string | null;
  /** Whole days since the last success, only for `overdue`. */
  overdueDays: number | null;
  /** The first upload over the internet that was begun and is not complete; null otherwise. */
  upload: { doneBytes: number; totalBytes: number | null; remainingSeconds: number | null; uploadLimitMbit: number | null } | null;
  /** Woher der zählende Stand kam; null nach einem direkten Backup oder ohne Stand. targetName null: Quelle entfernt. */
  copiedFrom: { targetName: string | null; stateAt: string } | null;
}

/** Für das Fenster „Wohin und wie lange“ eines Containers oder einer VM (Design 9). */
export interface ItemCopyView {
  /** Die Quelle heute (copySource); null ohne angehaktes Ziel. */
  sourceTargetId: string | null;
  /** Je angehaktes Ziel über das Internet außer der Quelle, ohne vollständigen Stand (CL10, CL12): Größe und Dauer der ersten Kopie (null: unbekannt). */
  firstCopies: { targetId: string; sizeBytes: number | null; seconds: number | null }[];
  /** Jedes gespeicherte Ziel außer der Quelle, dessen Polynom bekannt und ungleich dem der Quelle ist (CP43). */
  mismatched: string[];
  /** Jedes gespeicherte Ziel außer der Quelle mit kürzerem Rhythmus als die Quelle (rhythmMs, CP43). */
  rarerSource: string[];
}

export interface OverviewItem {
  id: string;
  name: string;
  enabled: boolean;
  /** The present direct subfolders and how many of them are not deselected; null when the folder cannot be read. */
  subfolders: { selected: number; total: number } | null;
  sizeBytes: number | null;
  lastBackupAt: string | null;
  lastDurationSeconds: number | null;
  /** The folder of a folder entry; null for the examples. */
  path: string | null;
  /**
   * Only for a folder entry that lies inside a share, not the share itself: the share („Hauptordner“, the first level of
   * the folder picker under „Freigaben“), its path, and the path of the folder below it, its parts joined with `/`. The
   * overview shows such entries under one row of their share; nothing else changes.
   */
  parent?: { name: string; path: string; rest: string };
  /**
   * Only for a folder entry (Etappe 16): the folders left out that lie deeper than the first level, each relative to the
   * folder, its parts joined with `/` (`a/b`). The first level is the list of the subfolders (`SubfolderView`).
   */
  excludedPaths?: string[];
  /** The folder is gone, is no folder, or may no longer be backed up (a link, outside the shares, a target). */
  sourceMissing: boolean;
  /**
   * What the last stored backup warned of; 'shrunk' while the old states are held because the folder shrank to less than half.
   */
  lastWarning: 'unreadable' | 'shrunk' | null;
  /** The targets the folder ticks, as stored (those the store still holds). */
  targetIds: string[];
  /** One per target the folder ticks, in the order of the runs. */
  pairs: OverviewPair[];
  /** Targets the folder no longer ticks and that still hold its states. */
  formerTargets: { targetId: string; name: string }[];
  /** The folder's own numbers; null: like each target. */
  retention: Retention | null;
  /** Only in the area `docker`: what the app knows of the container. */
  container?: ContainerFacts;
  /** Only in the area `vms`: what the app knows of the VM. */
  vm?: VmFacts;
  /** Only in the areas `docker` and `vms`: what the window „Wohin und wie lange“ shows about copies (CP7). */
  copy?: ItemCopyView;
}

// Docker-Container (Etappe 4)

/** What Docker lets the app do; `ok` is the only state in which containers are backed up. */
export type DockerAccessState = 'ok' | 'no_socket' | 'no_access' | 'unreachable' | 'too_old' | 'api_unsupported' | 'own_unknown';
/**
 * Why a mount of a container is, or is not, backed up; only `readable` can be ticked. `appdata_root` (Etappe 17): the
 * mount is the appdata folder itself (`<way>/appdata`), with the folders of all containers in it; never backed up.
 */
export type PathStatus = 'readable' | 'volume' | 'not_a_path' | 'outside' | 'missing' | 'link' | 'marked' | 'appdata_root';
export interface ContainerPath { source: string; destination: string; status: PathStatus; ticked: boolean; hasTargetInside: boolean }
export interface ContainerFacts {
  state: 'running' | 'stopped' | 'paused' | 'restarting' | 'gone' | 'unknown';
  /** „diese App": never stopped, no switch. */
  own: boolean;
  /** No row yet, and the name is not in `docker_seen`. */
  isNew: boolean;
  /** There is a row. */
  configured: boolean;
  stopWaitSeconds: number;
  paths: ContainerPath[];
  /**
   * The folders left out of its backups (Etappe 16): absolute, as stored, each strictly inside the `source` of one of its
   * paths when it was chosen. One that lies in no ticked path now does nothing.
   */
  excluded: string[];
  /** The names of the containers it needs (4c). */
  needs: string[];
  /** The other members of its group in stop order, without itself (4c); empty when it stands alone. */
  group: string[];
  /** The folders the app set aside when it restored this container as a whole (4d). */
  setAside: SetAsideView[];
  startFailedAt: string | null;
  /** As Docker names it, e.g. `lscr.io/linuxserver/nextcloud:latest`. */
  image: string;
  /** The owner confirmed that this container is backed up without any path. */
  noPathsOk: boolean;
  /** The owner hid this switched-off container from the list; it is not counted there. Never true for a switched-on one. */
  hidden: boolean;
}
/** A folder the app set aside while restoring a whole container: `id` is what deletes it, `path` where it lies now. */
export interface SetAsideView { id: string; path: string; originalPath: string; createdAt: string; sizeBytes: number | null; deleting: boolean }
export interface DockerAreaFacts {
  access: DockerAccessState;
  /** The API version of Docker, for the sentence of `too_old`; null when unknown. */
  apiVersion: string | null;
  templates: 'ok' | 'not_mounted';
  /** The introduction is still shown. */
  intro: boolean;
  newNames: string[];
  /** Open suggestions for „braucht" (4c). */
  suggestions: number;
  /** The set-aside rows whose entry was removed (4d). */
  setAside: SetAsideView[];
}
/** `PATCH /api/docker/containers/:name`; a container without a row gets one. */
export interface ContainerPatch {
  enabled?: boolean; stopWaitSeconds?: number; path?: { source: string; ticked: boolean };
  targetIds?: string[]; retention?: Retention | null; confirmedFirstUpload?: true;
  /** Etappe 16: the whole list of the folders left out (`ContainerFacts.excluded`); it replaces the stored one. */
  excluded?: string[];
  /** Confirms (or takes back) that the container is backed up without any path (`ContainerFacts.noPathsOk`). */
  noPathsOk?: boolean;
  /** Hides (or shows again) a switched-off container (`ContainerFacts.hidden`); true on a switched-on one is `invalid_input`. */
  hidden?: boolean;
}
/**
 * `PATCH /api/items/:id` (a folder entry); at least one field. `excluded`: the deselected subfolders of the first level,
 * by name. `excludedPaths` (Etappe 16): the whole list of the deeper folders left out (`OverviewItem.excludedPaths`); it
 * replaces the stored one.
 */
export interface FolderPatch { enabled?: boolean; excluded?: string[]; excludedPaths?: string[] }
/**
 * `GET /api/sizes?item=<id>&path=<absolute folder>` (Etappe 16): how big the folders directly inside `path` were in the
 * newest stored backup of the entry (a folder entry or a container). `path` is a folder as `/api/browse` names it: the
 * folder of the entry or the `source` of a path of the container, or a folder below one of them. The first question for
 * a state starts reading it once in the background; the answer is `reading` until that is done.
 */
export type FolderSizesResponse =
  | {
    status: 'ready';
    /** When the state was made. */
    stateTime: string;
    /** Everything below `path` in the state; null when the state does not hold `path` (new since, or left out). */
    totalBytes: number | null;
    /** One per folder directly inside `path` that the state holds; a folder it does not hold is not listed. */
    entries: FolderSize[];
    /** `path` lies deeper than the app keeps sizes for: `entries` is empty for that reason. */
    tooDeep: boolean;
  }
  /** The state is being read; `read`: its entries seen so far. */
  | { status: 'reading'; read: number }
  /** The entry has no stored backup yet. */
  | { status: 'none' }
  /** `busy`: the target is in use and reading waits; `unreachable`: the target cannot be opened now; `failed`: anything else. */
  | { status: 'unavailable'; reason: 'busy' | 'unreachable' | 'failed' };
/** A folder of a state: the bytes and the number of the files below it, at any depth. */
export interface FolderSize { name: string; bytes: number; files: number }
/** `POST /api/docker/seen`: hides „neu" for the names; `intro` hides the introduction. */
export interface DockerSeenRequest { names: string[]; intro?: true }
/** `GET /api/docker/suggestions` (4c): `needs` is the container that is needed; `variable` and `port` only for the reasons that have them. */
export interface SuggestionView { name: string; needs: string; reason: 'env' | 'cmd' | 'port' | 'network' | 'compose'; variable?: string; port?: number }
/** `PUT /api/docker/containers/:name/needs` (4c): replaces the list. */
export interface NeedsRequest { needs: string[] }
/** `POST /api/docker/suggestions/:name/:needs` (4c). */
export interface SuggestionAnswer { answer: 'confirm' | 'refuse' }
/** `GET /api/docker/suggestions` (4c). */
export interface SuggestionsResponse { suggestions: SuggestionView[] }
/** `POST /api/docker/set-aside/:id/delete` (4d): the name of the container (of a removed one: the last part of the original path). */
export interface SetAsideDeleteRequest { name: string }

// VMs (Etappe 5)

/** What libvirt lets the app do; `ok` is the only state in which VMs are backed up. */
export type VmAccessState = 'ok' | 'no_socket' | 'no_access' | 'unreachable' | 'no_client';
/** Why a disk file of a VM is, or is not, backed up; only `readable` is. */
export type VmDiskStatus = 'readable' | 'outside' | 'missing' | 'link' | 'marked' | 'unsupported';
/** A disk of a VM: `chain` lists the files from the top one (the file of the description) down to the base. */
export interface VmDisk {
  target: string; path: string; format: 'raw' | 'qcow2' | 'other';
  chain: string[]; virtualBytes: number | null; allocatedBytes: number | null;
  status: VmDiskStatus;
}
export interface VmFacts {
  uuid: string;
  state: 'running' | 'off' | 'paused' | 'suspended' | 'shutting_down' | 'crashed' | 'gone' | 'unknown';
  /** False: a VM that exists only until the next restart of the VM service. */
  persistent: boolean;
  /** libvirt holds a saved memory of it. */
  managedSave: boolean;
  /** No row yet, and the UUID is not in `vm_seen`. */
  isNew: boolean;
  /** There is a row. */
  configured: boolean;
  shutdownWaitSeconds: number;
  /** After the waiting time the app switches it off hard. */
  forceOff: boolean;
  disks: VmDisk[];
  /** What the app does not back up: ISO files, passed-through drives, files elsewhere, passed-through devices. */
  notSaved: { kind: 'iso' | 'passthrough' | 'elsewhere' | 'hostdev'; label: string }[];
  /** The description names an NVRAM file. */
  nvram: boolean;
  /** The description has a TPM with an emulator. */
  tpm: boolean;
  /** Links of the chains above the base plus the snapshots in libvirt. */
  snapshots: number;
  /** The sum of the occupied size of all files; null: unknown. */
  allocatedBytes: number | null;
  /** The estimated seconds a backup holds the VM off, per target id of the VM. */
  estimateSeconds: Record<string, number>;
  startFailedAt: string | null;
  restoreIncompleteAt: string | null;
  /** The owner hid this switched-off VM from the list; it is not counted there. Never true for a switched-on one. */
  hidden: boolean;
}
export interface VmAreaFacts {
  access: VmAccessState;
  /** The introduction is still shown. */
  intro: boolean;
  newNames: string[];
  /** The container of the app still has the old mount /etc/libvirt. */
  legacyMount: boolean;
}
/** `PATCH /api/vms/:uuid`; a VM without a row gets one. Switching on and a new target without a state need `confirmed`. */
export interface VmPatch {
  enabled?: boolean; shutdownWaitSeconds?: number; forceOff?: boolean;
  targetIds?: string[]; retention?: Retention | null; confirmed?: true;
  /** Hides (or shows again) a switched-off VM (`VmFacts.hidden`); true on a switched-on one is `invalid_input`. */
  hidden?: boolean;
}
/** One per target in the body of `vm_confirm`: how long a first backup holds the VM off, estimated. */
export interface VmEstimate { targetId: string; seconds: number; remote: boolean; sizeBytes: number | null; uploadLimitMbit: number | null }
/** `POST /api/vms/seen`: hides „neu" for the UUIDs; `intro` hides the introduction. */
export interface VmSeenRequest { uuids: string[]; intro?: true }
/** `POST /api/vms/:uuid/restore-done`. */
export interface VmRestoreDoneRequest { confirmName: string }

/** Why a VM cannot be restored as a whole (the check of the dialog). */
export type VmWholeRefusal =
  | { reason: 'no_manifest' } | { reason: 'libvirt'; access: VmAccessState }
  | { reason: 'name_taken'; otherName: string } | { reason: 'has_snapshots' }
  | { reason: 'used_by_other'; path: string; otherName: string }
  | { reason: 'place_ambiguous'; path: string } | { reason: 'place'; path: string }
  | { reason: 'no_space'; neededBytes: number; freeBytes: number | null }
  | { reason: 'paused' } | { reason: 'busy' }
  /** libvirt says crashed: qemu is kept, the files are not free. */
  | { reason: 'crashed' };
/** One disk file of the state in the check of a whole-VM restore. */
export interface VmWholeFile {
  path: string; realPath: string; existsNow: boolean;
  sizeBytes: number; allocatedBytes: number | null;
}
/** `GET …/states/:stateId/whole?area=vms`: writes nothing. */
export interface VmWholeCheck {
  name: string; uuid: string; stateTime: string;
  vm: 'running' | 'off' | 'gone'; managedSave: boolean; shutdownWaitSeconds: number;
  files: VmWholeFile[]; nvram: boolean; tpm: boolean;
  /** 'restored': die Beschreibung aus dem Stand wird angelegt (VM fehlt oder Platten weichen ab, VD30). */
  description: 'kept' | 'restored';
  missingIsos: string[];
  way: 'beside' | 'delete_first' | null;
  freeBytes: number | null; neededBytes: number;
  refusal: VmWholeRefusal | null;
}
/** `POST …/states/:stateId/whole` with `area: 'vms'` added by the client. */
export interface VmWholeRequest {
  confirmName: string; startAfter: boolean;
  deleteFirst?: { confirmedLoss: true };
  /**
   * Was der Dialog zeigte; weicht es im Lauf ab: whole_restore_changed. `present`: die Pfade aus `files`, die heute da
   * sind (existsNow der Prüfung); `description`: ob die Beschreibung aus dem Stand angelegt wird.
   */
  expect: {
    vm: 'running' | 'off' | 'gone'; way: 'beside' | 'delete_first'; files: string[];
    present: string[]; description: 'kept' | 'restored';
  };
}

/** A target the head of the folders area names (OverviewArea.targets). */
export interface OverviewTarget {
  id: string;
  name: string;
  kind: TargetKind;
  /** The effective rhythm; null when the stored schedule is damaged. */
  schedule: Schedule | null;
  /** The target has a rhythm of its own. */
  own: boolean;
  nextDueAt: string | null;
}

export interface OverviewArea {
  kind: AreaKind;
  /**
   * The targets the head names, in the order of the runs: those a switched-on folder ticks; while no folder is switched
   * on, those a new folder ticks beforehand (`defaultTargetIds`).
   */
  targets: OverviewTarget[];
  /** Every switched-on folder ticks exactly the same targets. */
  sameTargets: boolean;
  /** What a new folder ticks beforehand. */
  defaultTargetIds: string[];
  items: OverviewItem[];
  /** Only in the area `docker`. */
  docker?: DockerAreaFacts;
  /** Only in the area `vms`. */
  vms?: VmAreaFacts;
}

/** A target as the overview's map shows it: the stored values of its last measurement, never a live check. */
export interface OverviewTargetSpace {
  id: string; name: string; kind: TargetKind;
  usedBytes: number | null; freeBytes: number | null; totalBytes: number | null;
}
/** One day of the last 28 in the server's time zone; result: the worst of that day's finished backup runs, null: none. */
export interface OverviewDay { day: string; result: RunResult | null }
/** The protected amount at the end of the last backup run of a day. */
export interface OverviewAmount { day: string; bytes: number }

export interface Overview {
  status: {
    health: Health;
    lastBackupAt: string | null;
    nextBackupAt: string | null;
    /** The name of the target whose due time `nextBackupAt` is. */
    nextBackupTarget: string | null;
    /** Die Arten des Takts von nextBackupAt mit eingeschalteten Einträgen in diesem Ziel; null: alle Arten mit solchen Einträgen (E9-4). */
    nextBackupAreas: AreaKind[] | null;
    protectedBytes: number;
    /** The targets in which every switched-on folder with a size has a success: they hold all of `protectedBytes`. */
    targetCount: number;
    /** A target is set up, whether or not a folder ticks it. */
    hasTargets: boolean;
    /** Gereiht (Design 3.2); reasons[0] ist der Satz im Kasten. */
    reasons: StatusReason[];
    /** Warten aufs erste Backup, nicht überfällig. */
    pending: { folders: number; containers: number; vms: number };
    /** Nur bei health 'idle'; sonst null. */
    idleNote: 'nothing_on' | 'setup' | 'ready' | null;
    /** A first upload that was begun and is under way or paused; null when there is none. */
    firstUpload: {
      itemName: string; targetName: string; doneBytes: number; totalBytes: number | null;
      remainingSeconds: number | null; uploadLimitMbit: number | null;
      /** A first copy. */
      copy?: true;
    } | null;
    /** While a first upload runs: when another target is due next, and for which it makes room. */
    yieldNote: { at: string; targetName: string } | null;
  };
  /** Always three areas: folders, docker, vms. */
  areas: OverviewArea[];
  /** The run that works right now; null when none works. */
  running: LiveRun | null;
  /** Every target, in the order of the runs (compareRunOrder). */
  targets: OverviewTargetSpace[];
  /** Exactly 28, oldest first, the last one today. */
  days: OverviewDay[];
  /** Up to 30, oldest first: the days of the last 30 (today included) that have a value. */
  history: OverviewAmount[];
}

/** A present subfolder of a folder entry; `selected` is false when the owner deselected it. */
export interface SubfolderView {
  name: string;
  selected: boolean;
}

/** The settings that belong to no area. */
export interface GeneralSettings { catchUpMissed: boolean; language: Lang }

/** How many states of an entry stay: the newest of each of the last days, weeks and months. */
export interface Retention { daily: number; weekly: number; monthly: number }

/** 'resume': the run 'uploads'. */
export type RunTrigger = 'manual' | 'schedule' | 'resume';
/** 'delete': deleting the backups of an entry. 'prune': cleaning up a target ("Jetzt aufräumen"). */
export type RunKind = 'backup' | 'delete' | 'prune' | 'restore' | 'download' | 'delete_states'
  /** „Wiederanlauf": the app started again what a run had stopped (Absturzliste). */
  | 'recovery'
  /** eine aufgegebene Benachrichtigung, Design 9.4 */
  | 'notify'
  /** Prüfen von Hand (Etappe 7, Design 4.5). */
  | 'check'
  /** Verbinden und „Hier weiter sichern" (Etappe 7, Design 3.4, 2.7). */
  | 'connect';
/** 'interrupted': the app stopped or restarted while the run waited or worked. */
export type RunResult = 'ok' | 'warning' | 'error' | 'cancelled' | 'interrupted';
export type RunScope = { kind: 'all' } | { kind: 'area'; area: AreaKind } | { kind: 'item'; itemId: string }
  | { kind: 'target'; targetId: string;
      /** Etappe 9 (Design 4): nur diese Arten, in der Reihenfolge folders, docker, vms, nie leer, nie alle drei; fehlt: alle drei. */
      areas?: AreaKind[] }
  /** Continues the begun first uploads. */
  | { kind: 'uploads' };
export type StepLevel = 'info' | 'warning' | 'error';
export type StepCode =
  | 'backup_started' | 'backup_done' | 'file_unreadable' | 'more_unreadable' | 'backup_failed'
  | 'no_target' | 'target_unreachable' | 'source_missing' | 'source_not_allowed' | 'cancelled' | 'interrupted'
  | 'states_removed' | 'retention_paused' | 'retention_failed'
  | 'states_deleted' | 'delete_failed' | 'delete_timed_out'
  | 'state_deleted'
  | 'pruned' | 'prune_failed' | 'prune_unreachable' | 'prune_states_missing' | 'prune_timed_out'
  | 'host_key_changed' | 'prune_deferred' | 'limit_changed' | 'choice_changed'
  | 'restore_started' | 'restore_done' | 'restore_file_failed' | 'restore_more_failed' | 'restore_failed' | 'restore_place_refused'
  | 'restore_folder_exists' | 'restore_preview_changed' | 'restore_path_skipped' | 'restore_verify_failed' | 'restore_owner_not_set'
  | 'restore_incomplete'
  | 'downloaded' | 'download_failed'
  /** A first upload stopped: data { targetName, reason: 'yield' | 'cancelled', doneBytes, totalBytes (null: unknown) }. */
  | 'upload_paused'
  /** The sign-in at Microsoft of a target has expired: data { targetName, targetKind }. */
  | 'signin_expired'
  /** The access of a Google Drive target was refused by Google (client, not sign-in): data { targetName, targetKind }. */
  | 'gdrive_access_refused'
  /**
   * A warning: the USB-Platte of the pair is missing: data { targetName, targetKind, catchUp } (catchUp 1: a run by
   * schedule, the app catches up when the disk is back; 0: a run by hand).
   */
  | 'usb_missing'
  /** An error: the provider of an S3 target refuses its access key: data { targetName, targetKind }. */
  | 's3_access_refused'
  // Docker-Container (Etappe 4); `itemName` is the name of the container, data as written.
  /** Info: data { seconds } (how long the stop took). */
  | 'container_stopped'
  /** Info: Docker ended it hard; data { seconds } (the waiting time). */
  | 'container_killed'
  /** Info: it was off already; backed up without stopping. data {}. */
  | 'container_was_off'
  /**
   * Info: started again; data { healthy, seconds } (healthy 1: it reports „gesund", 0: no health check or not waited for;
   * seconds: how long starting and waiting took, since Etappe 16; older lines have none).
   */
  | 'container_started'
  /** Info (Etappe 16): how long the container was down for this backup, from the begin of its stop until it was started again; data { seconds }. */
  | 'container_downtime'
  /** Warning: running again, but not „gesund" after 2 minutes. data {}. */
  | 'container_not_healthy'
  /** Error: it could not be started again. data {}. */
  | 'container_start_failed'
  /** Error: it could not be stopped; data { group } (1: it is the group that was not backed up, 0: the container alone). */
  | 'container_stop_failed'
  /** Error: it is gone from Docker; nothing backed up. data {}. */
  | 'container_gone'
  /** Error: deleted during the backup, so not startable. data {}. */
  | 'container_gone_before_start'
  /** Info: created anew during the backup; the app started the new one. data {}. */
  | 'container_recreated'
  /** Warning: paused, not touched, not backed up. data {}. */
  | 'container_paused'
  /** Warning: started during the backup, not by the app. data {}. */
  | 'container_started_meanwhile'
  /** Error: data { path, group? } (a path that is missing or may not be backed up; group 1: its container belongs to a group of more than one, P61). */
  | 'container_path_missing'
  /** Info: data { path, reason } (reason: the PathStatus, never `readable`). */
  | 'path_not_saved'
  /** Info: there is no Unraid template for it. data {}. */
  | 'template_missing'
  /** Warning: backed up without the template because the mount is missing. data {}. */
  | 'templates_not_mounted'
  /** Error: description and template could not be laid ready. data {}. */
  | 'container_meta_failed'
  /** Error: Docker did not answer; data { access } (the DockerAccessState). */
  | 'docker_unreachable'
  /** Warning: stopped by a run before the app restarted; the app started it again. data {}. */
  | 'container_restarted_after_crash'
  /** 4c: not backed up because of a member of its group; data { cause, by } (cause 'paused': warning, 'own': error; by: the name of the member). */
  | 'container_group_refused'
  // The whole-container restore (4d); `itemName` is the name of the container.
  /** Info: a folder was renamed to its set-aside name; data { path, aside }. */
  | 'whole_restore_set_aside'
  /** Warning: a folder was deleted without a copy; data { path }. */
  | 'whole_restore_deleted'
  /** Info: the container is whole again. data {}. */
  | 'whole_restore_done'
  /**
   * Error: data { path, phase } (phase: 'rename' | 'delete' | 'restore' | 'start' | 'swap'; 'start': the restore did not
   * begin, nothing was touched; 'swap', a whole VM only: the first replace of its disks failed after everything was
   * restored, nothing was changed). A whole VM writes its name as `path`.
   */
  | 'whole_restore_failed'
  /** Info: a folder is as it was before; data { path }. */
  | 'whole_restore_undone'
  /** Warning: what was half restored lies set aside; data { path, aside }. */
  | 'whole_restore_partial_aside'
  /** Error: the old data could not be renamed back and lie at `aside`; data { path, aside }. */
  | 'whole_restore_undo_failed'
  /** Error: these stay off because their data is not whole; data { names } (the names, joined with a comma). */
  | 'whole_restore_left_off'
  /** Error: the check the dialog showed no longer holds; the app touched nothing. data {}. */
  | 'whole_restore_changed'
  /** Info: there is enough space now; the app kept a copy after all. data {}. */
  | 'whole_restore_kept_copy'
  /** Info: the container is gone from Docker; data and template are back. data {}. */
  | 'whole_restore_container_gone'
  /** Info: the Unraid template was written again. data {}. */
  | 'template_written'
  /** Info, „nur Docker“ (21.12.2026): a template of the container is there already; the app changed nothing. data {}. */
  | 'template_kept'
  /** Info, „nur Docker“: Docker has no container of this name; the owner installs it again in Unraid. data {}. */
  | 'template_install_next'
  /** Warning, „nur Docker“: the app does not see the folder of Unraid's templates; nothing was written. data {}. */
  | 'template_not_mounted'
  /** Warning, „nur Docker“: the state holds no template that could be read; nothing was written. data {}. */
  | 'template_not_in_state'
  /** Warning: the Unraid template could not be written; the data is back. data {}, or { alone: 1 } for „nur Docker“ (no data came with it). */
  | 'template_write_failed'
  // VMs (Etappe 5); `itemName` is the name of the VM, data as written ({} where none is named).
  /** Info: data { seconds } (how long the shutdown took). */
  | 'vm_shut_down'
  /** Warning: switched off hard, as set; data { minutes } (the waiting time). */
  | 'vm_forced_off'
  /** Error: it did not shut down in time, the app did not back it up, it runs on; data { minutes }. */
  | 'vm_shutdown_timeout'
  /** Warning: it shut down after the app had given up, the app started it. data {}. */
  | 'vm_off_after_giving_up'
  /** Info: it was off already; backed up without shutting down. data {}. */
  | 'vm_was_off'
  /** Info: started again. data {}. */
  | 'vm_started'
  /** Error: it could not be started again. data {}. */
  | 'vm_start_failed'
  /** Error: it is gone from libvirt; nothing backed up. data {}. */
  | 'vm_gone'
  /** Error: deleted during the backup, so not startable. data {}. */
  | 'vm_gone_before_start'
  /** Warning: paused, not touched, not backed up. data {}. */
  | 'vm_paused'
  /** Warning: asleep (pmsuspended), not touched, not backed up. data {}. */
  | 'vm_suspended'
  /** Error: crashed, not touched, not backed up. data {}. */
  | 'vm_crashed'
  /** Error: it has a saved memory, so the disks alone do not fit; not backed up. data {}. */
  | 'vm_managed_save'
  /** Error: libvirt names no known state; nothing backed up. data {}. */
  | 'vm_state_unknown'
  /** Error: made in Unraid only for a while (not persistent); never shut down or backed up. data {}. */
  | 'vm_transient'
  /** Error: restic could not read a file of the VM; the state is incomplete and does not count. data { path, targetName, uploadLimitMbit? } (path '' when restic named none). */
  | 'vm_disk_unreadable'
  /**
   * Error: data { path, reason } (reason: the VmDiskStatus, never `readable`; or `not_allowed`: an NVRAM or TPM place
   * outside the places the app reads through libvirt); nothing was shut down.
   */
  | 'vm_file_problem'
  /** Error: the NVRAM file is missing; data { path }; nothing was shut down. */
  | 'vm_file_missing'
  /** Error: the TPM state is not found; data { places } (the places looked at, joined with „, "). */
  | 'vm_tpm_missing'
  /** Error: the description cannot be read; nothing backed up. data {}. */
  | 'vm_description_unreadable'
  /** Info: data { path, reason } (reason: 'iso' | 'passthrough' | 'elsewhere' | 'hostdev'). */
  | 'vm_disk_not_saved'
  /** Warning: no disk file the app can back up; only description, NVRAM and TPM state. data {}. */
  | 'vm_no_disk'
  /** Warning: it has snapshots; the whole chain is backed up. data {}. */
  | 'vm_has_snapshots'
  /** Info: Unraid's data on the snapshots was not found. data {}. */
  | 'vm_snapshot_info_missing'
  /** Error: description, NVRAM or TPM state could not be laid ready; nothing backed up. data {}. */
  | 'vm_meta_failed'
  /** Warning: started during the backup, not by the app; this state may be uneven. data {}. */
  | 'vm_started_meanwhile'
  /** Error: restored incompletely; not backed up until restored as a whole. data {}. */
  | 'vm_restore_incomplete'
  /** Error: the memo of a whole restore cannot be read (it may name this VM); not backed up, nothing touched. data {}. */
  | 'vm_restore_memo_unreadable'
  /** Error: libvirt did not answer; the app did not shut the VM down and did not back it up. data {}. */
  | 'libvirt_unreachable'
  /** Warning: still shut down by a run before the app restarted; the app started it again. data {}. */
  | 'vm_restarted_after_crash'
  /** Info: restored as a whole; data { stateTime } (the time of the state). */
  | 'vm_restored'
  /** Info: created anew in Unraid from the backed-up description. data {}. */
  | 'vm_defined'
  /** Error: data { back, notYet } (the file names already back and not yet back, each joined with „, "); the VM stays off. */
  | 'vm_restore_interrupted'
  /** Error: the TPM state could not be put back; the VM stays off. data {}. */
  | 'vm_restore_tpm_failed'
  /** Error: the state has no manifest; the app touched nothing. data {}. */
  | 'vm_restore_no_manifest'
  /** Info: the VM is unchanged; the app replaced nothing. data {}. */
  | 'vm_restore_left_untouched'
  /**
   * Error: the VM did not stay off while it was restored (someone started it or changed it in Unraid). data { untouched }
   * (1: before anything was replaced, the app replaced nothing and let it be; without it: after, vm_restore_interrupted
   * follows).
   */
  | 'vm_restore_not_off'
  /**
   * Error: an earlier whole restore of a VM is not finished (its memo is open); the app did not touch this VM. data
   * { name } (the VM of the memo; without it: the memo cannot be read).
   */
  | 'vm_restore_other_open'
  // Kopieren auf ein zweites Ziel (Teil 5); `itemName` is the name of the container or VM, except at copy_mismatch (null).
  // `targetKind` is the kind of the target that gets the copy. `cancelled`, `interrupted`, `limit_changed` and
  // `upload_paused` get `copy: 1` in `data` when they concern a copy.
  /** Info: copied. data { sourceName, targetName, targetKind, stateTime, durationSeconds, uploadLimitMbit? }. */
  | 'copy_done'
  /** Info: the target holds this state already. data { targetName, targetKind, stateTime } (stateTime: the state in the target). */
  | 'copy_present'
  /**
   * Info: backed up directly into the target instead of copied. data { sourceName, targetName, targetKind, reason:
   * CopyDirectReason, stateTime? (only source_too_old: the state in the source), by? (only group), vm? (1: a VM) }.
   */
  | 'copy_direct'
  /** Error: the first backup into the target was refused, the entry untouched. data { sourceName, targetName, targetKind, reason: CopyDirectReason, stateTime?, vm? }. */
  | 'copy_first_refused'
  /**
   * Error: the copy failed. data { sourceName, targetName, targetKind, reason: CopyFailReason, stateTime (the counting state
   * in the target before; null: none), limitSeconds?, uploadLimitMbit? }. detail: only resticDetailOfTwo(…).
   */
  | 'copy_failed'
  /** Info: the two targets chunk files differently (itemName null; once per run and pair of targets). data { sourceName, targetName }. */
  | 'copy_mismatch'
  /**
   * Info: the first copy waits for the first state of the source. data { sourceName, targetName, targetKind,
   * unreachable? (1: in the run of the first copies the source did not answer; it may well hold a state) }.
   */
  | 'copy_waiting_source'
  /** Warnung: data { channel: NotifyChannelKind, reason: NotifyFailureCode, subject } */
  | 'notify_not_delivered'
  // Notfall und Pflege (Etappe 7, Design 4.4 to 4.11, 2.3, 2.7, 3.4); none names an entry (itemName null).
  /** Info: a round of the check is complete; data { targetName, percent, seconds }. */
  | 'checked'
  /** Info: a part looked damaged at the first reading and not at the second; data { targetName }. */
  | 'check_retried'
  /** Error: a part was damaged at both readings; data { targetName }. */
  | 'check_damaged'
  /** Warning: the check did not finish (time limit, not reachable, locked …); data { targetName, reason: FailureReason, limitSeconds? } (as prune_failed). */
  | 'check_incomplete'
  /** Info: the check made room for another job; data { targetName, partsDone, parts }. */
  | 'check_paused'
  /** Info, as prune_deferred: a first upload is begun there; data { targetName }. */
  | 'check_deferred'
  /** Warning: fewer states than expected, so no check; data { targetName, found, expected }. */
  | 'check_states_missing'
  /** Etappe 21, info: files restored on trial came back whole; data { targetName, files, entries, seconds }. */
  | 'trial_restored'
  /** Etappe 21, error: files of an entry did not, at both tries; data { targetName, item }. */
  | 'trial_failed'
  /** Etappe 21, warning: the trial did not finish; data { targetName, reason: FailureReason, limitSeconds? }. */
  | 'trial_incomplete'
  /** Info: the settings of the app are saved into the target; data { targetName }. */
  | 'app_settings_saved'
  /** Warning: data { targetName, reason: FailureReason, limitSeconds? } (as prune_failed). */
  | 'app_settings_failed'
  /** Error: another server took the target over, the run left it out; data { targetName, at } (at: savedAt of its state). */
  | 'target_taken_over'
  /** Info: „Hier weiter sichern"; data { targetName }. */
  | 'target_taken_back'
  /**
   * Info: the settings of a backup are taken over; data { savedAt, serverName, folders, containers, vms, targets }
   * (savedAt and serverName '' after „Ohne Einstellungen weiter").
   */
  | 'connected'
  /** Info: the new emergency key is now in the target too; data { targetName }. */
  | 'emergency_key_added'
  /** Info (Design 4.11): no clean-up after a damaged check; data { targetName }. */
  | 'prune_held_damaged';
export type FailureReason =
  | 'wrong_password' | 'repo_missing' | 'locked' | 'not_installed' | 'killed' | 'target_full' | 'timed_out' | 'stalled'
  /** Google accepts no more uploads today (its daily limit). */
  | 'upload_limit'
  | 'other';
/** Warum ein Paar eines Containers oder einer VM direkt (oder gar nicht) statt als Kopie gesichert wird (Design 3, CP9). */
export type CopyDirectReason =
  | 'source_unreachable' | 'source_usb_missing' | 'source_no_state' | 'source_too_old' | 'source_failed'
  | 'not_combinable' | 'group';
/** Warum eine Kopie scheiterte: wie backup_failed, dazu wer nicht antwortete (Design 5, CD17). */
export type CopyFailReason = FailureReason | 'source_unreachable' | 'target_unreachable';
export interface RunStep {
  at: string;
  itemName: string | null;
  level: StepLevel;
  code: StepCode;
  data: Record<string, string | number | null>;
  detail: string | null;
}
export interface RunSummary {
  id: string;
  kind: RunKind;
  trigger: RunTrigger;
  scope: RunScope;
  /** When the run was asked for; the runs are listed and paged by it. */
  queuedAt: string;
  /** When its turn came; null while it waits, and for a run that ended without its turn. */
  startedAt: string | null;
  finishedAt: string | null;
  result: RunResult | null;
  newBytes: number;
  itemCount: number;
  areas: AreaKind[];
  /** The name of the target (scope `target`) or of the folder (scope `item`); null otherwise or when it is gone. */
  scopeName: string | null;
}
export interface RunDetail extends RunSummary { steps: RunStep[] }

/** "Stände löschen", step 1 to 2: what deleting the ticked states would leave, checked at a fresh listing; changes nothing. */
export interface CheckDeleteResponse {
  remaining: number; emptiesTarget: boolean; uploadWillYield: boolean;
  /** hasStates: states > 0, or states null and the pair there has lastSuccessAt. */
  others: { targetName: string; states: number | null; hasStates: boolean }[];
  /** emptiesTarget und in keinem anderen Ziel ein Stand, so weit der Server es weiß (bei entfernten Ordnern: jedes andere Ziel als 0 bekannt). */
  noneLeftAnywhere: boolean;
  /** Zeiten der angehakten Stände, wie im Ziel frisch gelesen. */
  times: string[];
}
export interface DeleteStatesResponse { deleted: number; remaining: number; spaceFreedBy: 'next_run' | 'own_scheduled_run' }

/** The run that works right now. `itemIndex` counts from 1; `percent` is 0 to 1, null when unknown. */
export interface LiveRun {
  id: string; itemName: string | null; itemIndex: number; itemCount: number;
  percent: number | null; waiting: number;
  /** Set while the run cleans up this target; startedAt: when the clean-up began (Etappe 7, Design 5). */
  cleanUpTarget?: { id: string; name: string; startedAt: string };
  /** Design 4.7: während ein Teil geprüft wird; part zählt ab 1. */
  checkTarget?: { id: string; name: string; part: number; parts: number; startedAt: string;
    /** Etappe 21: files are being restored on trial; part and parts say nothing then. */
    trial?: true };
  /** The target of the pair being backed up. */
  targetName?: string;
  /** The target of the pair being backed up (with targetName); not during restore, clean-up or check. */
  targetId?: string;
  /** The kind of the entry being backed up (of a group's lead member). */
  area?: AreaKind;
  /** Its upload limit, when it has one. */
  uploadLimitMbit?: number;
  /** True while the backup of this pair is started anew because its target's upload limit changed. */
  restarting?: boolean;
  /** Set while the pair is a first upload over the internet. */
  firstUpload?: boolean;
  /** True while restic reads again up to where an attempt before got (rereadOf). */
  rereading?: boolean;
  /** bytes_done and total_bytes of restic's last status line: what this attempt has read and what there is to read. */
  doneBytes?: number;
  totalBytes?: number;
  /**
   * What this attempt has really added to the target so far, as it lies there (packed): less than doneBytes, since
   * restic sends nothing the target holds already. Counted from the files restic has finished, so a file still being
   * read is not in it. Only a first upload by a backup carries it (a copy from a target in the house does not).
   */
  addedBytes?: number;
  /** While rereading: the bytes an attempt before got to. */
  rereadOf?: number;
  /** About how long the first upload still takes; null when that is not known. */
  remainingSeconds?: number | null;
  /** Set while the run restores; itemName und targetName des LiveRun bleiben dann leer (keine Verwechslung mit einem Backup). */
  restore?: { itemName: string; targetName: string; doneBytes: number; totalBytes: number };
  /** Set while a container is stopped, started, or waited for („gesund"), or a VM is shut down or started; `itemName` names it. */
  phase?: 'stopping' | 'starting' | 'waiting_healthy' | 'shutting_down';
  /** Only with phase 'shutting_down': the seconds waited so far and the seconds the VM gets. */
  shutdown?: { seconds: number; waitSeconds: number };
  /** Während einer Kopie: der Name der Quelle; targetName ist das Ziel, percent der Anteil der Pakete. */
  copyFrom?: string;
}
export type ServerEvent =
  | { type: 'run'; run: LiveRun | null }
  | { type: 'changed'; what: 'overview' | 'runs' | 'targets' | 'notify' };

// Benachrichtigungen (Etappe 6, Design 14)

/** Etappe 21: the three that differ only in the address and the form of the message (notify/push.ts). */
export type PushKind = 'ntfy' | 'gotify' | 'discord';
export type NotifyChannelKind = 'email' | 'ha' | 'telegram' | PushKind;
export interface NotifyChoices { enabled: boolean; onErrors: boolean; onWarnings: boolean; afterRuns: boolean; weekly: boolean }
export type EmailProvider = 'gmail' | 'gmx' | 'webde' | 'tonline' | 'icloud' | 'outlook' | 'other';
export type EmailSecurity = 'tls' | 'starttls' | 'none';
/** notify_channels.settings von 'email' (Design 6); ohne Passwort. */
export interface EmailSettings { provider: EmailProvider; host: string; port: number; security: EmailSecurity; user: string; from: string; to: string }
/** notify_channels.settings von 'ha'; ohne Zugangsschlüssel. */
export interface HaSettings { address: string; service: string; serviceLabel: string }
/**
 * notify_channels.settings von 'telegram'; ohne Bot-Token. `chatId`: the number of the chat (negative for a group) or
 * `@name` of a public channel; `chatLabel`: the name Telegram gave for it, '' when the ID was typed by hand.
 */
export interface TelegramSettings { chatId: string; chatLabel: string }
/** notify_channels.settings of ntfy, Gotify and Discord, without the secret. `topic`: ntfy only; Discord: both ''. */
export interface PushSettings { address: string; topic: string }
/** Design 9.3, Reihenfolge der Tabelle; 'expired' zuletzt. */
export type NotifyFailureCode =
  | 'mail_address_unknown' | 'mail_unreachable' | 'mail_timeout' | 'mail_tls_failed' | 'mail_cert_untrusted' | 'mail_cert_name'
  | 'mail_cert_expired' | 'mail_cert_changed' | 'mail_no_starttls' | 'mail_auth_unsupported' | 'mail_auth_failed'
  | 'mail_auth_required' | 'mail_sender_refused' | 'mail_recipient_refused' | 'mail_refused' | 'mail_busy' | 'mail_protocol'
  | 'ha_address_unknown' | 'ha_unreachable' | 'ha_timeout' | 'ha_tls_failed' | 'ha_cert_untrusted' | 'ha_cert_name'
  | 'ha_cert_expired' | 'ha_cert_changed' | 'ha_not_ha' | 'ha_token_refused' | 'ha_forbidden' | 'ha_service_missing'
  | 'ha_no_services' | 'ha_error'
  // Telegram: telegram_no_chats and telegram_in_use only from „Chat finden", never from a send.
  | 'telegram_address_unknown' | 'telegram_unreachable' | 'telegram_timeout' | 'telegram_tls_failed'
  | 'telegram_token_refused' | 'telegram_chat_not_found' | 'telegram_blocked' | 'telegram_busy' | 'telegram_in_use'
  | 'telegram_no_chats' | 'telegram_error'
  // ntfy, Gotify, Discord (Etappe 21).
  | 'push_address_unknown' | 'push_unreachable' | 'push_timeout' | 'push_tls_failed' | 'push_token_refused' | 'push_not_found'
  | 'push_busy' | 'push_error'
  | 'expired';
interface ChannelState extends NotifyChoices {
  lastOkAt: string | null; failingSince: string | null; lastFailure: NotifyFailureCode | null;
  /** Nachrichten im Ausgang, noch nicht zugestellt. */
  waiting: number;
  /** SHA-256 des angehefteten Zertifikats wie X509Certificate.fingerprint256 (Hex in Großbuchstaben, je Byte durch ':'), oder null. */
  pinnedCert: string | null;
}
export interface EmailChannelView extends ChannelState, EmailSettings { passwordSet: boolean }
export interface HaChannelView extends ChannelState, HaSettings { tokenSet: boolean }
/** `pinnedCert` is always null: Telegram's certificate is checked against the known authorities, nothing is pinned. */
export interface TelegramChannelView extends ChannelState, TelegramSettings { tokenSet: boolean }
/** `pinnedCert` is always null, as for Telegram. */
export interface PushChannelView extends ChannelState, PushSettings { tokenSet: boolean }
export interface NotifyView extends Record<PushKind, PushChannelView | null> {
  email: EmailChannelView | null; ha: HaChannelView | null; telegram: TelegramChannelView | null; demo: boolean;
}
export interface EmailInput extends EmailSettings {
  /** fehlt: behalten; '': entfernen; sonst neu. */
  password?: string;
  pinnedCert?: string | null;
}
export interface HaInput extends HaSettings { token?: string; pinnedCert?: string | null }
/** certificate.sha256 wie X509Certificate.fingerprint256. */
export type NotifyTestResult = { ok: true } | { ok: false; failure: { code: NotifyFailureCode; certificate?: { sha256: string } } };
export type HaServicesResult =
  | { ok: true; services: { service: string; label: string }[] }
  | { ok: false; failure: { code: NotifyFailureCode; certificate?: { sha256: string } } };
/** fehlt `token`: der gespeicherte bleibt. */
export interface TelegramInput extends TelegramSettings { token?: string }
/** `token` missing: the stored one stays (same address only); '': none (ntfy). For Discord the whole webhook address. */
export interface PushInput extends PushSettings { token?: string }
/** A chat that wrote to the bot; `label`: its name as Telegram gives it, cleaned of control characters and cut. */
export interface TelegramChat { id: string; label: string }
/** „Chat finden": the chats that wrote to the bot, the one that wrote last first. */
export type TelegramChatsResult =
  | { ok: true; chats: TelegramChat[] }
  | { ok: false; failure: { code: NotifyFailureCode } };

// Lebenszeichen (Etappe 21)

export type PingFailureCode =
  | 'ping_address_unknown' | 'ping_unreachable' | 'ping_timeout' | 'ping_tls_failed' | 'ping_not_found' | 'ping_refused' | 'ping_error';
/** The address is a secret: only its host is told. */
export interface PingView {
  set: boolean; enabled: boolean; host: string | null;
  lastOkAt: string | null; failingSince: string | null; lastFailure: PingFailureCode | null;
}
export type PingTestResult = { ok: true } | { ok: false; code: PingFailureCode };

// Wiederherstellen (Etappe 3a)

/** A folder of the app with the targets in which it has a pair row; `enabled` for the hint in "In einen anderen Ordner". */
export interface RestoreFolder {
  itemId: string; name: string; path: string; enabled: boolean;
  targets: { id: string; name: string; kind: TargetKind; ticked: boolean }[];
  /** True for a container (Etappe 4b): `path` is then empty and the states have a top level of paths. */
  container?: true;
  /** True for a VM (Etappe 5): `path` is then empty and the states have a top level of disk files and small files. */
  vm?: true;
}
/**
 * One top-level line of the state of a container: a backed-up path, or the description and template (`meta`); of a VM:
 * a disk file (`vm_disk`), the description (`vm_description`), the NVRAM file (`vm_nvram`) or the TPM state (`vm_tpm`).
 */
/**
 * `sizeBytes`: only the program for the PC sets it, on a `vm_disk` (its size in the state; null when not known). The
 * app's answers never carry it.
 */
export interface StateRoot {
  path: string; kind: 'path' | 'meta' | 'vm_disk' | 'vm_description' | 'vm_nvram' | 'vm_tpm'; type: 'dir' | 'file';
  sizeBytes?: number | null;
}
export interface StateRootsResponse { roots: StateRoot[] }
/** A folder the app no longer has, from the states of this server in one target. */
export interface FormerFolder { itemId: string; name: string; path: string; states: number; container?: true; vm?: true }

/** What lies at the place of a path of the state today. */
export type WholePlaceNow = 'missing' | 'dir' | 'file';
/** One path of the state in the check of a whole-container restore; `aside`: the name it would get (null: nothing there). */
export interface WholePathCheck {
  path: string; type: 'dir' | 'file'; now: WholePlaceNow; sizeBytes: number | null;
  aside: string | null; freeBytes: number | null; space: 'enough' | 'short' | 'unknown';
}
export type WholeRefusal = { reason: 'place'; path: string }
  /** `by`: the name of the paused one, the container's own name when it is the paused one (I6). */
  | { reason: 'paused'; by: string }
  | { reason: 'docker' } | { reason: 'no_paths' };
/** `GET …/states/:stateId/whole`: writes nothing. */
export interface WholeRestoreCheck {
  name: string; stateTime: string; paths: WholePathCheck[]; container: 'running' | 'stopped' | 'gone';
  group: string[]; image: string | null; templateMissing: boolean; refusal: WholeRefusal | null;
}
/** `POST …/states/:stateId/whole`. */
export interface WholeRestoreRequest {
  confirmName: string; noCopy?: { confirmedLoss: true };
  /** What the dialog showed: the run refuses with whole_restore_changed when the place differs now. */
  expect: { path: string; now: WholePlaceNow }[];
}
export interface StateView {
  id: string; time: string; sizeBytes: number | null; addedBytes: number | null; files: number | null; newest: boolean;
  /** The retention removes it with the next clean-up anyway. */
  leavesSoon: boolean;
}
export interface EntryView { name: string; type: 'dir' | 'file' | 'link' | 'other'; size: number | null; mtime: string | null }
export interface EntriesResponse { path: string; entries: EntryView[]; total: number; truncated: boolean }
export interface SearchMatch { path: string; type: EntryView['type']; size: number | null; mtime: string | null }
export interface SearchResponse { matches: SearchMatch[]; truncated: boolean }
export interface PreviewResponse {
  /** null: the preview failed or the place is missing; then only "Behalten". */
  previewId: string | null;
  restored: number; updated: number; unchanged: number;
  /** At most PREVIEW_NAMES_MAX. */
  updatedNames: { path: string; sizeHere: number; mtimeHere: string }[];
  placeMissing: boolean; previewFailed: boolean; replaceOffered: boolean; place: string;
  /** Gewählte Pfade, die das Zurückholen auslassen wird (Verknüpfung oder Artwechsel vor Ort, Q2). */
  skipped: { path: string; why: 'link' | 'type' }[];
}

// Programm für den PC (Etappe 3b)

export interface ProgramState {
  version: string;
  open: { targetId: string; name: string; kind: TargetKind } | null;
  /** Die Kennung des laufenden Zurückholens, sonst null. */
  restoring: string | null;
  /**
   * Die Kennung des zuletzt gestarteten Zurückholens im geöffneten Ziel, laufend oder beendet; null, solange keins lief,
   * und nachdem ein anderes Ziel geöffnet wurde; ein Lauf, der am Tor eines Ziels übers Internet wartet, erst mit seinem
   * Platz (oder abgebrochen). Die Seite zeigt diesen Lauf, wenn sie keinem folgt (nach einem Neuladen).
   */
  lastRun: string | null;
}
export type ProgramOpenRequest =
  | {
      kind: 'storagebox' | 'sftp'; name: string | null; host: string; port: number; user: string; path: string;
      /** Passwort des Unterkontos. */
      password: string;
      /** Backup-Passwort oder Notfallschlüssel. */
      secret: string;
      /** Zeilen für known_hosts aus der Notfalldatei; null: erstmals verbinden. */
      knownHosts: string[] | null;
      repoId: string | null;
    }
  | { kind: 'folder'; name: string | null; path: string; secret: string; repoId: string | null }
  | { kind: 'onedrive'; name: string | null; signInId: string; path: string; secret: string; repoId: string | null }
  | { kind: 'gdrive'; name: string | null; signInId: string; path: string; secret: string; repoId: string | null }
  /** An S3 store (the S3 slice): the access key lives only in the program's memory. `endpoint` without a scheme. */
  | {
      kind: 's3'; name: string | null; endpoint: string; region: string; bucket: string; bucketLookup: 'dns' | 'auto';
      path: string; accessKeyId: string; secretAccessKey: string; secret: string; repoId: string | null;
    };
export interface ProgramOpenResponse {
  targetId: string; name: string; kind: TargetKind;
  /** Fingerabdrücke, wenn ohne Notfalldatei verbunden. */
  firstHostKeys: string[] | null;
}

// Home Assistant (Etappe 20): what the app tells the integration, and the key that lets it ask.

/** How an entry or a destination stands for Home Assistant. 'off': the entry is switched off. */
export type HaLevel = 'ok' | 'waiting' | 'warning' | 'error' | 'off';

/** One entry in one destination. */
export interface HaCopy {
  destinationId: string;
  destination: string;
  /** The state of the pair as the overview tells it. */
  state: OverviewPair['state'];
  level: Exclude<HaLevel, 'off'>;
  lastSuccessAt: string | null;
  nextDueAt: string | null;
}

/** A folder, a container or a VM the owner added. Its path never leaves the app. */
export interface HaEntry {
  id: string;
  kind: AreaKind;
  name: string;
  enabled: boolean;
  level: HaLevel;
  sizeBytes: number | null;
  lastBackupAt: string | null;
  /** One per destination the entry ticks, in the order of the runs. */
  copies: HaCopy[];
}

export interface HaDestination {
  id: string;
  name: string;
  kind: TargetKind;
  level: Exclude<HaLevel, 'off'>;
  usedBytes: number | null;
  freeBytes: number | null;
  totalBytes: number | null;
  /** The newest success of a switched-on entry in it; null without one. */
  lastSuccessAt: string | null;
  nextDueAt: string | null;
  /** The switched-on entries that tick it. */
  entryCount: number;
}

/**
 * The answer of GET /api/ha/status (with the key). Within `api: 1` fields are only added, never renamed or removed:
 * integrations that are already installed keep reading it.
 */
export interface HaStatus {
  api: 1;
  app: {
    /** Stable for this installation and not its install id: a hash of it. */
    id: string;
    name: string;
    version: string;
    /** The server's name; '' when Unraid passed none. */
    server: string;
    language: Lang;
  };
  health: Health;
  /** The open reasons, ranked, as sentences in the app's language; at most HA_REASONS_MAX. */
  reasons: { level: ReasonLevel; text: string }[];
  lastBackupAt: string | null;
  nextBackupAt: string | null;
  nextBackupDestination: string | null;
  protectedBytes: number;
  /** The backup that works right now; null when none does. */
  running: { entry: string | null; destination: string | null; percent: number | null } | null;
  entries: HaEntry[];
  destinations: HaDestination[];
  /** The last HA_RECENT_MAX finished runs, newest first. Added later within api 1: an older app does not send it. */
  recent: HaRun[];
}

/** One backup of an entry to a destination, finished in a run. Facts only: no path, no error text. */
export interface HaDone {
  entry: string;
  destination: string | null;
  newBytes: number | null;
}

/** A finished run, as harmless facts: no step text, no path, no error text of restic or rclone. */
export interface HaRun {
  kind: RunKind;
  trigger: RunTrigger;
  /** What the run was about, in the app's language, as the log page names it (a folder, a destination, "alles", a kind). */
  what: string;
  areas: AreaKind[];
  startedAt: string | null;
  finishedAt: string | null;
  result: RunResult | null;
  newBytes: number;
  itemCount: number;
  /** The backups this run finished (backup runs only), at most HA_RUN_DONE_MAX; empty for the other kinds. */
  done: HaDone[];
  /** How many more finished backups the run has than `done` lists. */
  more: number;
}

/** The key Home Assistant asks with, as the settings show it: never the key itself. */
export interface HaKeyView {
  exists: boolean;
  createdAt: string | null;
  /** When Home Assistant last asked with it (to a quarter of an hour); null: never. */
  lastUsedAt: string | null;
  /** The version of the integration the app hands out; null when it holds none. */
  integrationVersion: string | null;
}

/** The answer of POST /api/ha/key: the only time the key leaves the app. */
export interface HaKeyCreated { key: string; view: HaKeyView }
