// The German texts of the page (Etappe 14: this was strings.ts). English stands in strings.en.ts and has the same
// shape (`Texts`); strings.ts picks one of the two when the page loads. German is the source: a new sentence is written
// here first.
import type {
  ApiErrorCode, AreaKind, BulkSkipReason, CopyDirectReason, CopyFailReason, EmailProvider, FailureReason, NotifyChannelKind, NotifyFailureCode, PathStatus, RunKind, RunResult,
  SuggestionView, VmDiskStatus,
} from '@api';

const spanHours = (n: number): string => (n === 1 ? '1 Stunde' : `${n} Stunden`);
const spanDays = (n: number): string => (n === 1 ? '1 Tag' : `${n} Tage`);
const fallbackError = 'Das hat nicht geklappt. Im Log des Containers steht mehr.';

/** Where „Neuer Ordner" is locked, and where the server refuses the place: what to do instead. */
const folderNotHereText =
  'Hier lässt sich kein Ordner anlegen. Öffne zuerst eine Freigabe oder einen Ordner auf einer Platte.';

/** One sentence wherever a target for the folders is missing: what to do, and where. */
const noTargetText =
  'Für die Ordner ist noch kein Ziel angelegt. Lege eines unter \u201eEinstellungen\u201c an.';

/** The button of an opened row that leads to the targets of its folder, and the sentences that name it. */
const whereAndHowLongText = 'Wohin und wie lange';

/** After an interrupted run the app may have removed the lock of another program: no clean-up for a while. */
const pruneHeldText = 'Nach einem unterbrochenen Lauf räumt die App 40 Minuten lang nicht auf. Versuch es danach noch einmal.';

/** Fewer states at the target than the app expects: in the dialog and for the code alike. */
const pruneMissingText =
  'Am Ziel fehlen Stände, die beim letzten Mal noch da waren. Fehlt eine Platte deines Servers, dann brich ab: Sonst löscht das Aufräumen endgültig, was diese Stände noch brauchen. Hast du die Stände selbst entfernt, kannst du trotzdem aufräumen.';

/** How long a target is overdue: at least one whole day (the server counts it only after 36 hours). */
/** „A“, „A und B“, „A, B und C“. */
const joinNames = (names: string[]): string =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} und ${names[names.length - 1]}`;
/** Why an entry of a bulk request was left as it was (Design 10). */
const bulkReasons: Record<BulkSkipReason, string> = {
  docker_unreachable: 'Docker antwortet gerade nicht',
  libvirt_unreachable: 'die VM-Verwaltung antwortet gerade nicht',
  not_found: 'gibt es nicht mehr',
  no_target_left: 'hätte sonst kein Ziel mehr',
};

/** At most four names in full; more: the first two and the rest counted („Dokumente, Fotos und 3 weitere“). */
const shortNames = (names: string[]): string =>
  names.length > 4 ? de.bulk.andMore(names.slice(0, 2).join(', '), names.length - 2) : joinNames(names);
const sinceDays = (days: number): string => (days === 1 ? 'seit 1 Tag' : `seit ${days} Tagen`);

/** What an answer of „Test senden" or „Liste laden" names: the fields of the dialog and the fingerprint of a certificate. */
type NotifyFacts = { host: string; port: number; from: string; to: string; address: string; service: string; sha256: string };

/** Since when, in whole calendar days (0 today, 1 yesterday): „seit heute", „seit gestern", „seit 3 Tagen" (Design 3.3). */
export const sinceDayDe = (days: number): string =>
  days === 0 ? 'seit heute' : days === 1 ? 'seit gestern' : `seit ${days} Tagen`;

/** When something was due, in whole calendar days (0 today, 1 yesterday): „heute", „gestern", „vor 3 Tagen" (Design 3.3). */
export const dueDayDe = (days: number): string => (days === 0 ? 'heute' : days === 1 ? 'gestern' : `vor ${days} Tagen`);

/** A count of minutes as words: „1 Minute“, „5 Minuten“. */
const minutesOf = (minutes: number): string => (minutes === 1 ? '1 Minute' : `${minutes} Minuten`);

function tooManyAttempts(seconds: number): string {
  if (seconds < 60) {
    const wait = seconds === 1 ? '1 Sekunde' : `${seconds} Sekunden`;
    return `Zu viele Fehlversuche. Versuch es in ${wait} wieder.`;
  }
  const minutes = Math.ceil(seconds / 60);
  const wait = minutes === 1 ? '1 Minute' : `${minutes} Minuten`;
  return `Zu viele Fehlversuche. Versuch es in ${wait} wieder.`;
}

/** The four refusals of an S3 store: the same in the app and in the program. */
const s3Texts = {
  s3_unreachable: 'Der Speicher antwortet nicht. Prüf die Adresse und die Internetverbindung.',
  s3_key_refused: 'Der Anbieter kennt diesen Zugangsschlüssel nicht, oder der geheime Teil stimmt nicht. Kopiere beide noch einmal ganz.',
  s3_bucket_missing:
    'Diesen Speicherbereich gibt es unter dieser Adresse nicht. Prüf seinen Namen und ob er an diesem Standort liegt. Die App legt keinen an.',
  s3_refused: 'Der Anbieter lehnt den Zugriff ab. Prüf, ob der Zugangsschlüssel diesen Speicherbereich lesen und schreiben darf.',
};

/** The step `whole_restore_changed` and the error of the same name: one sentence (4d). */
const wholeRestoreChanged = 'Seit der Prüfung hat sich etwas geändert; die App hat nichts angefasst. Prüf noch einmal.';

/** The container is gone from Docker after a whole restore with the template back: the sentence of the step `whole_restore_container_gone` (4d). */
const wholeGoneAfter = (name: string): string =>
  `${name} gibt es in Docker nicht mehr. Die Daten und die Vorlage sind zurück. Leg ihn in Unraid neu an: „Docker“, „Container hinzufügen“, bei „Vorlage“ my-${name} wählen, „Anwenden“. Unraid lädt dabei das Image neu.`;

/** The same when the template did not come back (no template in the state, the templates not mounted, or not written). */
const wholeGoneNoTemplate = (name: string): string =>
  `${name} gibt es in Docker nicht mehr. Die Daten sind zurück, die Vorlage nicht. Richte ihn in Unraid neu ein, zum Beispiel unter „Apps“, „Previous Apps“, oder neu aus dem App-Store.`;

/**
 * connect_settings_newer (Etappe 7, Design 3.6) with the version of the app that saved the settings; null: the answer
 * named none.
 */
function connectSettingsNewer(version: string | null): string {
  const which = version === null ? '' : ` (${version})`;
  return `Diese Einstellungen stammen von einer neueren Version der App${which}. Aktualisiere die App auf diesem Server und versuch es dann noch einmal.`;
}

/** The text for each code the server sends. As a Record, the compiler reports a code that has none. */
const errorCodeTexts: Record<ApiErrorCode, string> = {
  invalid_input: 'Bitte prüfe deine Eingaben.',
  setup_already_done: 'Das Konto gibt es schon. Melde dich an.',
  setup_code_wrong: 'Der Code stimmt nicht. Er steht im Log des Containers und ist nach jedem Start ein anderer.',
  setup_required: 'Es gibt noch kein Konto. Lege zuerst eines an.',
  bad_credentials: 'Benutzername oder Passwort stimmt nicht.',
  // When the server names no wait; errorText puts in the one it names.
  too_many_attempts: tooManyAttempts(1),
  not_logged_in: 'Du bist nicht mehr angemeldet.',
  missing_request_header: 'Die Anfrage war unvollständig. Lade die Seite neu.',
  not_found: 'Das gibt es nicht mehr. Lade die Seite neu.',
  host_not_allowed: 'Diese Adresse ist nicht freigegeben.',
  internal_error: fallbackError,
  backup_password_already_set: 'Das Backup-Passwort ist schon festgelegt.',
  backup_password_required: 'Lege zuerst das Backup-Passwort fest.',
  // Etappe 8 (Design 4.4): where it is put back.
  // Etappe 10: the dialog of the key shows it with „Schlüssel vom Ausdruck zurücklegen" under it; step 2 of the set-up can
  // show it too, without the button, so the sentence names the way (Einstellungen, Notfallschlüssel anzeigen) itself.
  emergency_key_damaged:
    'Die Datei mit dem Notfallschlüssel auf dem Server ist beschädigt. Deine Backups laufen weiter und lassen sich mit dem Backup-Passwort öffnen. Unter „Einstellungen“ mit „Notfallschlüssel anzeigen“ legst du ihn vom Ausdruck neu an; die beschädigte Datei bleibt daneben liegen.',
  emergency_key_missing:
    'Der Notfallschlüssel fehlt auf dem Server. Deine Backups laufen weiter und lassen sich mit dem Backup-Passwort öffnen. Unter „Einstellungen“ mit „Notfallschlüssel anzeigen“ legst du ihn vom Ausdruck zurück.',
  path_not_allowed: 'Dieser Ordner ist nicht erlaubt.',
  path_not_found: 'Den Ordner gibt es nicht.',
  target_not_empty:
    'Der Ordner ist nicht leer. Wähle einen leeren Ordner oder einen, in dem schon ein Backup dieser App liegt.',
  target_wrong_password: 'In diesem Ordner liegt ein Backup mit einem anderen Passwort.',
  target_not_on_disk:
    'Dieser Ordner liegt nicht auf einer Platte. Wähle einen Ordner in einer Freigabe oder auf einer eingehängten Platte.',
  target_setup_failed:
    'Das Ziel ließ sich nicht anlegen. Lässt sich in den Ordner schreiben, und ist dort noch Platz? Im Log des Containers steht mehr.',
  remote_unreachable:
    'Der Server ist nicht erreichbar. Prüf Adresse und Port und ob der Zugang von außen eingeschaltet ist. Nach mehreren falschen Anmeldungen sperren manche Server kurz: Warte dann eine Minute und versuch es noch einmal.',
  target_auth_failed: 'Die Anmeldung wurde abgelehnt. Prüf Benutzer und Passwort.',
  target_host_key_changed: 'Der Server meldet sich mit einem anderen Schlüssel als bisher. Prüf die Adresse.',
  target_not_writable: 'In diesen Ordner lässt sich nicht schreiben. Prüf die Rechte des Benutzers.',
  name_taken: 'Den Namen gibt es schon.',
  already_added: 'Das ist schon eingetragen.',
  target_in_use: 'Dieses Ziel wird noch verwendet.',
  nothing_to_back_up: 'Es ist nichts eingeschaltet, das gesichert werden kann.',
  no_target: noTargetText,
  folder_not_here: folderNotHereText,
  folder_in_target:
    'In einem Backup-Ziel und im Datenordner der App lässt sich kein Ordner anlegen. Geh eine Ebene höher.',
  folder_exists: 'Den Ordner gibt es schon.',
  folder_not_created: 'Der Ordner ließ sich nicht anlegen. Lässt sich dort schreiben?',
  busy: 'Gerade läuft oder wartet ein Backup, ein Zurückholen, ein Löschen oder ein Aufräumen. Warte, bis es fertig ist, und versuch es dann noch einmal.',
  target_unreachable: 'Das Ziel ist nicht erreichbar. Ist die Platte eingehängt? Der Ordner wurde nicht entfernt.',
  backups_not_deleted:
    'Die Backups ließen sich nicht vollständig löschen. Der Ordner wurde nicht entfernt. Versuch es noch einmal; im Log des Containers steht mehr.',
  clean_up_held: pruneHeldText,
  states_missing: pruneMissingText,
  timed_out:
    'Die Platte oder Freigabe hat nicht rechtzeitig geantwortet. Vielleicht läuft sie gerade an: Versuch es in einer halben Minute noch einmal. Klappt es dann nicht, prüf, ob sie eingehängt ist.',
  target_timed_out:
    'Das Ziel hat nicht rechtzeitig geantwortet. Prüf, ob die Platte eingehängt ist, und versuch es noch einmal. Der Ordner wurde nicht entfernt.',
  prune_deferred: 'Aufräumen verschoben: In diesem Ziel läuft noch ein erstes Hochladen.',
  backups_partly_deleted:
    'Die Backups ließen sich nicht in allen Zielen löschen. Der Ordner wurde nicht entfernt. Versuch es noch einmal; dann löscht die App den Rest.',
  upload_yielding: 'Das Hochladen macht gerade Platz. Versuch es in einer Minute noch einmal.',
  check_yielding: 'Die Prüfung eines Ziels macht gerade Platz. Versuch es in einer Minute noch einmal.',
  target_busy: 'In diesem Ziel läuft gerade ein anderer Zugriff, ein Aufräumen oder ein Löschen. Versuch es noch einmal, wenn das fertig ist.',
  states_changed: 'Die Stände haben sich inzwischen geändert. Es wurde nichts gelöscht. Die Liste wird neu geladen; wähle danach noch einmal.',
  last_state_unconfirmed: 'Damit wären alle Stände in diesem Ziel weg. Bestätige das im Dialog.',
  /** M11: refused for good; a reload of the list does not change it. */
  states_other_host:
    'Mindestens ein angehakter Stand stammt von einem anderen Server oder von diesem unter einem früheren Namen. Solche Stände löscht die App nicht. Es wurde nichts gelöscht.',
  program_not_open: 'Es ist gerade kein Ziel geöffnet. Öffne zuerst ein Ziel.',
  program_other_target: 'Dort liegt ein anderes Ziel als erwartet. Prüf, ob du das richtige Ziel und den richtigen Ordner angegeben hast, und öffne es noch einmal.',
  program_not_a_target: 'Dort liegt kein Backup.',
  program_no_keyscan: 'Ohne Notfalldatei kann das Programm den Server nicht prüfen, weil diesem PC das Werkzeug ssh-keyscan fehlt. Öffne die Notfalldatei.',
  program_busy: 'Gerade läuft ein Zurückholen. Warte, bis es fertig ist, oder brich es ab.',
  states_not_deleted: 'Die App konnte die Stände nicht löschen. Es wurde nichts gelöscht. Im Protokoll steht mehr.',
  states_partly_deleted: 'Das Löschen wurde unterbrochen. Ein Teil der Stände kann schon gelöscht sein. Die Liste wird neu geladen; wähle danach noch einmal.',
  state_not_found: 'Diesen Stand gibt es nicht mehr. Lade die Liste neu.',
  state_path_not_found: 'Diesen Eintrag gibt es in diesem Stand nicht.',
  state_unsupported: 'Diesen Stand kann die App nicht öffnen.',
  restore_place_not_allowed: 'An diesen Platz kann die App nicht zurückholen. Hol es in einen anderen Ordner.',
  search_too_short: 'Gib mindestens drei und höchstens 200 Zeichen ein.',
  preview_expired: 'Die Vorschau ist abgelaufen oder passt nicht mehr. Öffne \u201eAn den alten Platz\u201c noch einmal.',
  signin_not_found: 'Diese Anmeldung bei Microsoft ist abgelaufen oder wurde durch eine neuere ersetzt. Wähle noch einmal \u201eBei Microsoft anmelden\u201c.',
  signin_wrong_address: 'Das ist nicht die Adresse der Seite, auf der du nach der Anmeldung gelandet bist. Kopiere die ganze Adresse aus der Adresszeile des Tabs mit der Fehlerseite: Sie beginnt mit \u201ehttp://localhost:53682/?code=\u201c.',
  signin_other_state: 'Diese Adresse gehört zu einer früheren Anmeldung. Nimm die Adresse aus dem Tab, den du zuletzt mit \u201eAnmeldeseite öffnen\u201c geöffnet hast.',
  signin_cancelled: 'Microsoft hat die Anmeldung nicht abgeschlossen, zum Beispiel weil du \u201eNein\u201c oder \u201eAbbrechen\u201c gewählt hast. Wähle noch einmal \u201eAnmeldeseite öffnen\u201c.',
  signin_code_refused: 'Microsoft hat den Code aus der Adresse nicht angenommen. Er gilt nur wenige Minuten und nur einmal. Wähle noch einmal \u201eBei Microsoft anmelden\u201c und füge die neue Adresse gleich ein.',
  signin_port_busy: 'Eine andere Anmeldung bei Microsoft belegt gerade den Anschluss 53682. Versuch es in einer Minute noch einmal; klappt es dann nicht, starte den Container neu.',
  signin_failed: 'Die Anmeldung bei Microsoft hat nicht geklappt. Versuch es noch einmal. Im Log des Containers steht, woran es lag.',
  signin_timed_out: 'Die Anmeldung bei Microsoft hat zu lange gedauert. Wähle noch einmal \u201eBei Microsoft anmelden\u201c und füge die Adresse gleich nach der Anmeldung ein.',
  onedrive_no_drive: 'Zu diesem Microsoft-Konto findet die App kein OneDrive, das sie nutzen kann: keins oder mehrere. Melde dich mit einem anderen Konto an.',
  signin_other_account: 'Du hast dich mit einem anderen Microsoft-Konto angemeldet als beim Anlegen dieses Ziels. Melde dich mit dem Konto an, in dessen OneDrive der Ordner liegt.',
  onedrive_unreachable: 'OneDrive ist gerade nicht erreichbar. Prüf die Internetverbindung des Servers und versuch es in ein paar Minuten noch einmal.',
  gdrive_client_missing: 'Trag zuerst unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel deines Google-Zugangs ein.',
  gdrive_client_not_found: 'Google kennt diese Client-ID nicht. Kopiere sie noch einmal ganz aus der Google Cloud Console (Schritt 2, \u201eZugang anlegen\u201c).',
  gdrive_client_wrong_type: 'Diese Client-ID gehört zu einem Client, der die Anmeldung mit Code nicht kann. Das ist meist der erste Client aus Schritt 1 (\u201eDesktop app\u201c). Nimm die Datei des Clients vom Typ \u201eTVs and Limited Input devices\u201c (Schritt 2, \u201eZugang anlegen\u201c).',
  gdrive_client_refused: 'Google lehnt den Zugang der App ab. Prüf unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist.',
  gdrive_client_in_use: 'Solange es ein Ziel in Google Drive gibt, bleibt der Google-Zugang eingetragen: Du kannst nur den Clientschlüssel derselben Client-ID ersetzen. Zum Entfernen oder für einen anderen Client entferne zuerst die Ziele in Google Drive.',
  gdrive_unreachable: 'Google Drive ist gerade nicht erreichbar. Prüf die Internetverbindung des Servers und versuch es in ein paar Minuten noch einmal.',
  gdrive_signin_not_found: 'Diese Anmeldung bei Google gilt nicht mehr: Sie ist abgelaufen, wurde durch eine neuere ersetzt, oder der Google-Zugang wurde inzwischen geändert. Wähle noch einmal \u201eBei Google anmelden\u201c.',
  gdrive_signin_denied: 'Google hat die Anmeldung nicht abgeschlossen, zum Beispiel weil du \u201eAbbrechen\u201c gewählt oder den Zugriff auf Google Drive nicht erlaubt hast. Wähle noch einmal \u201eBei Google anmelden\u201c.',
  gdrive_signin_timed_out: 'Der Code ist abgelaufen, bevor die Anmeldung bei Google fertig war. Wähle noch einmal \u201eBei Google anmelden\u201c und gib den neuen Code gleich ein.',
  gdrive_signin_failed: 'Google hat anders geantwortet, als die App es erwartet. Versuch es noch einmal. Im Log des Containers steht, woran es lag.',
  gdrive_folder_twice: 'In deinem Google Drive gibt es zwei Ordner mit diesem Namen, die die App sehen kann, und sie weiß nicht, welcher gemeint ist. Lösch und benenne nichts um; gib beim Anlegen einen anderen Ordner an. Gilt das für ein Ziel, das schon besteht, sieh in Abschnitt 12b der Anleitung nach.',
  gdrive_other_account: 'Mit dieser Anmeldung sieht die App den Ordner des Ziels nicht. Melde dich mit dem Google-Konto an, in dessen Google Drive der Ordner liegt. Hast du der App vorher bei Google den Zugriff entzogen, sieh in Abschnitt 12b der Anleitung nach.',
  // USB-Platte, NAS oder PC, S3 (Ziele außerhalb, Teil 4).
  usb_not_on_disk:
    'Wähle einen Ordner auf einer eingehängten USB-Platte unter /mnt/disks. Steckt sie am Server, schalte in \u201eUnassigned Devices\u201c \u201eAutomatisch einhängen\u201c ein.',
  nas_unreachable: 'Das Gerät antwortet nicht. Prüf die Adresse und ob es eingeschaltet und im Heimnetz ist.',
  nas_logon_refused: 'Das Gerät hat die Anmeldung abgelehnt. Prüf Benutzer und Passwort.',
  nas_share_missing: 'Diese Freigabe gibt es auf dem Gerät nicht. Prüf ihren Namen; im Explorer steht er unter dem Gerät.',
  nas_not_writable: 'Der Benutzer darf in dieser Freigabe nicht schreiben. Gib ihm am Gerät Schreibrechte für die Freigabe.',
  // Etappe 10: a NAS or PC without login.
  nas_guest_refused:
    'Das Gerät lässt niemanden ohne Anmeldung hinein. Erlaube am Gerät den Zugang für Gäste, oder wähle „Mit Benutzer und Passwort“.',
  nas_guest_not_writable:
    'Ohne Anmeldung darf die App in dieser Freigabe nicht schreiben. Erlaube am Gerät Gästen das Schreiben in dieser Freigabe, oder wähle „Mit Benutzer und Passwort“.',
  ...s3Texts,
  // Docker-Container (Etappe 4). needs_circle without the chain: the page names it with t.docker.needs.circle.
  first_upload_confirm: 'Bitte bestätige zuerst, wie lange der Container angehalten wird.',
  needs_circle: 'Das ergäbe einen Kreis.',
  whole_restore_changed: wholeRestoreChanged,
  docker_unreachable: 'Die App kann diesen Container gerade nicht prüfen. Oben im Bereich \u201eDocker\u201c steht, warum.',
  // VMs (Etappe 5).
  vm_confirm: 'Bitte bestätige zuerst, was das Backup dieser VM bedeutet.',
  libvirt_unreachable: 'Die App kann die VM-Verwaltung gerade nicht erreichen.',
  vm_restore_refused: 'Diese VM lässt sich gerade nicht zurückspielen. Prüf noch einmal.',
  // Benachrichtigungen (Etappe 6, Design 11.3, 11.4 und 17; N3). The fields of the dialogs name the field beside them.
  notify_host_missing: 'Trag den Server ein, etwa den aus der Hilfe deines Anbieters.',
  notify_port_invalid: 'Der Port ist eine Zahl von 1 bis 65535.',
  notify_address_invalid: 'Das ist keine E-Mail-Adresse, wie die App sie kennt: eine Adresse, ohne Leerzeichen und ohne Umlaute.',
  notify_password_in_clear:
    'Ohne Verschlüsselung schickt die App kein Passwort. Wähle SSL/TLS oder STARTTLS, oder lass Benutzer und Passwort leer.',
  notify_password_missing: 'Zum Benutzer fehlt das Passwort.',
  notify_ha_address_invalid: 'Die Adresse beginnt mit http:// oder https:// und enthält keinen Pfad und keinen Benutzer.',
  // The design names no sentence for these two; they say what to do, in the words of the dialogs.
  notify_service_missing: 'Wähle, wohin die Nachrichten gehen. Die Auswahl füllt „Liste laden“.',
  notify_line_break: 'Ein Feld enthält einen Zeilenumbruch. Trag jeden Wert in eine Zeile ein.',
  notify_test_running: 'Ein Test läuft schon. Warte, bis er fertig ist.',
  notify_demo_local_only: 'In der Vorführung schickt die App nur an 127.0.0.1.',
  // Telegram: under the field „Zugangsschlüssel" or „Chat-ID" of the dialog.
  notify_telegram_token_invalid:
    'Das sieht nicht wie der Zugangsschlüssel eines Bots aus: Ziffern, ein Doppelpunkt, dann Buchstaben und Ziffern. Kopier ihn bei @BotFather noch einmal ganz.',
  notify_telegram_chat_invalid: 'Das ist keine Chat-ID. Sie ist eine Zahl, bei Gruppen mit einem Minus davor. Am einfachsten wählst du „Chat finden“.',
  notify_demo_no_telegram: 'In der Vorführung schickt die App nichts an Telegram.',
  notify_push_address_invalid: 'Das ist keine passende Adresse. Sie beginnt mit http:// oder https://, ohne Benutzer und Passwort darin.',
  notify_push_topic_invalid: 'Das Thema darf nur Buchstaben ohne Umlaute, Ziffern, - und _ enthalten, höchstens 64 Zeichen.',
  notify_push_token_invalid: 'Trag den Zugangsschlüssel ein. Hast du die Adresse geändert, brauchst du ihn noch einmal.',
  notify_push_webhook_invalid: 'Das ist keine Webhook-Adresse von Discord. Sie beginnt mit https://discord.com/api/webhooks/.',
  ping_address_invalid: 'Das ist keine passende Adresse. Kopier sie beim Wachdienst ganz, mit https:// am Anfang und ohne /fail am Ende.',
  // Notfall und Pflege (Etappe 7): Verbinden (Design 3.6, Tabelle „Fehler"), Prüfen (Design 8), the rest P11.
  connect_wrong_secret:
    'Mit diesem Passwort oder Schlüssel lässt sich das Backup nicht öffnen. Prüf, ob du dich vertippt hast. Beim Notfallschlüssel zählen nur Buchstaben und Ziffern.',
  connect_no_backup:
    'In diesem Ordner liegt kein Backup. Prüf den Ordner; er steht in der Notfalldatei oder auf dem Blatt „Im Notfall“, wenn du es aus den Einstellungen gedruckt hast.',
  connect_no_settings:
    'In diesem Ziel liegen Backups, aber keine gesicherten Einstellungen der App. Das ist bei Backups so, die vor dieser Version der App entstanden sind. Hat ein anderes Ziel neuere Backups, versuch es mit ihm. Sonst wähle „Ohne Einstellungen weiter“: Die App übernimmt nur dieses Ziel, und du richtest Ordner und Zeitpläne neu ein.',
  // Without the version the answer names; t.errors.connectSettingsNewer puts it in.
  connect_settings_newer: connectSettingsNewer(null),
  connect_settings_damaged:
    'Die gesicherten Einstellungen in diesem Ziel lassen sich nicht lesen. Versuch es mit einem anderen Ziel. Sonst wähle „Ohne Einstellungen weiter“.',
  connect_key_wrong:
    'Dieser Schlüssel öffnet das Backup nicht. Prüf, ob du dich vertippt hast, oder wähle „Ich habe den Schlüssel nicht mehr“.',
  connect_expired: 'Das hat zu lange gedauert. Fang bitte noch einmal mit „Backup öffnen“ an.',
  connect_not_allowed:
    'Diese App ist schon eingerichtet. Ein vorhandenes Backup lässt sich nur bei einer neuen, leeren Installation verbinden.',
  check_held: 'Nach einem unterbrochenen Lauf prüft die App eine halbe Stunde lang nicht. Versuch es danach noch einmal.',
  check_deferred: 'Prüfen verschoben: In diesem Ziel läuft noch ein erstes Hochladen.',
  target_taken_over:
    'Ein anderer Server hat dieses Ziel übernommen. Wähle zuerst „Hier weiter sichern“, oder entferne das Ziel hier.',
  not_taken_over: 'Dieses Ziel ist nicht von einem anderen Server übernommen. Lade die Seite neu.',
  nothing_to_ack: 'Hier ist nichts mehr zu bestätigen. Lade die Seite neu.',
  clean_up_damaged: 'Die letzte Prüfung hat in diesem Ziel einen Schaden gefunden. So lange räumt die App dort nicht auf.',
  // Abschluss (Etappe 8): Zugang ändern (Design 2.8), Notfallschlüssel zurücklegen (4.4), Platz im Programm (N1).
  access_other_target:
    'Mit diesem Zugang findet die App nicht das Backup, das zu diesem Ziel gehört. Prüf, ob es das richtige Konto ist. Geändert wurde nichts.',
  emergency_key_wrong: 'Dieser Schlüssel öffnet deine Backups nicht. Prüf, ob du dich vertippt hast. Es wurde nichts gespeichert.',
  emergency_key_unproven:
    'Gerade ist keines deiner Ziele erreichbar, an dem die App den Schlüssel prüfen kann. Es wurde nichts gespeichert. Versuch es, sobald ein Ziel wieder erreichbar ist.',
  emergency_key_present: 'Der Notfallschlüssel ist schon auf dem Server. Lade die Seite neu.',
  // Einfacher einrichten (Etappe 9).
  bulk_confirm: 'Bitte bestätige zuerst, was sich ändert.',
  // Without the sizes, for an answer that names none; with them t.program.restore.spaceShort.
  program_space_short: 'Auf diesem Laufwerk ist nicht genug Platz. Wähle ein anderes Laufwerk.',
  // Only Home Assistant sees it; here for completeness (the settings never ask with the key).
  ha_key_invalid: 'Der Verbindungscode stimmt nicht. Erzeuge unter „Home Assistant“ einen neuen.',
};

/** Why a path of a container is not backed up (Design 1): in the row, and in the step `path_not_saved`. */
const pathStatusTexts: Record<Exclude<PathStatus, 'readable'>, string> = {
  volume: 'Benanntes Docker-Volume, wird nicht gesichert',
  not_a_path: 'liegt im Arbeitsspeicher, wird nicht gesichert',
  outside: 'liegt außerhalb von /mnt, die App kann ihn nicht lesen',
  missing: 'fehlt auf dem Server',
  link: 'führt über eine Verknüpfung, die App folgt keiner',
  marked: 'gehört zu einem Ziel oder zu dieser App, wird nie gesichert',
  appdata_root: 'ist das ganze appdata-Verzeichnis mit den Ordnern aller Container, wird nie gesichert',
};

/** Why a disk file of a VM keeps the whole VM from being backed up (Design 2); the step `vm_file_problem` says it so. */
const vmDiskReasonTexts: Record<Exclude<VmDiskStatus, 'readable'>, string> = {
  outside: 'liegt nicht unter /mnt',
  missing: 'fehlt',
  link: 'liegt hinter einer Verknüpfung',
  marked: 'liegt in einem Ziel oder im Datenordner der App',
  unsupported: 'hat ein Format oder eine Kette, die die App nicht lesen kann',
};

/** The same in the row of a VM, with what follows from it. */
const vmDiskStatusTexts: Record<Exclude<VmDiskStatus, 'readable'>, string> = {
  outside: `${vmDiskReasonTexts.outside}; die App sichert diese VM deshalb nicht`,
  missing: `${vmDiskReasonTexts.missing}; die App sichert diese VM deshalb nicht`,
  link: `${vmDiskReasonTexts.link}; die App sichert diese VM deshalb nicht`,
  marked: `${vmDiskReasonTexts.marked}; die App sichert diese VM deshalb nicht`,
  unsupported: `${vmDiskReasonTexts.unsupported}; die App sichert diese VM deshalb nicht`,
};

/** Why a file or device of a VM is not backed up (Design 2), told in the step `vm_disk_not_saved`. */
const vmNotSavedReasonTexts: Record<'iso' | 'passthrough' | 'elsewhere' | 'hostdev', string> = {
  iso: 'ISO-Datei',
  passthrough: 'durchgereichtes Laufwerk',
  elsewhere: 'liegt nicht in einer Datei des Servers',
  hostdev: 'durchgereichtes Gerät',
};

/** Why the app thinks a container needs another (Design 5), as the dialog of a suggestion says it; never a value. */
function suggestionReason(view: Pick<SuggestionView, 'reason' | 'needs' | 'variable' | 'port'>): string {
  switch (view.reason) {
    case 'env': return view.variable === undefined ? `eine Einstellung nennt ${view.needs}` : `eine Einstellung nennt ${view.needs} (Variable ${view.variable})`;
    case 'cmd': return `der Startbefehl nennt ${view.needs}`;
    case 'port':
      return view.port === undefined
        ? `eine Einstellung nennt einen Port deines Servers, den ${view.needs} anbietet`
        : `eine Einstellung nennt Port ${view.port} deines Servers, den ${view.needs} anbietet`;
    case 'network': return `nutzt das Netzwerk von ${view.needs}`;
    case 'compose': return 'gehört zum selben Compose-Projekt';
    default: return '';
  }
}

/**
 * The nine steps of the emergency (Etappe 7, Design „Der Notfall, Schritt für Schritt"), without the example name of a
 * server: on the sheet „Im Notfall" and on the page „Hilfe".
 */
const EMERGENCY_STEPS: string[] = [
  'Du installierst die App wie beim ersten Mal: in Unraid über den Reiter „Apps“. Gib dem neuen Server in Unraid am besten denselben Namen wie dem alten.',
  'Du legst das Konto an: Benutzername und Passwort. Das Konto ist neu; das alte Passwort braucht die App nicht.',
  'Die App fragt: „Neu einrichten“ oder „Vorhandenes Backup verbinden“. Du wählst „Vorhandenes Backup verbinden“.',
  'Du sagst ihr, wo ein Backup liegt, so wie beim Anlegen eines Ziels: etwa die lokale Platte (den Ordner), die Storage Box (Adresse, Benutzer, Passwort) oder OneDrive (du meldest dich bei Microsoft an). Dazu dein Backup-Passwort oder den Notfallschlüssel vom Ausdruck.',
  'Die App liest das Ziel und zeigt dir, was sie gefunden hat: von wann und von welchem Server die Einstellungen sind, und wie viele Ordner, Container, VMs und Ziele. Darunter jedes Ziel und ob es von hier aus erreichbar ist.',
  'Hattest du das Backup-Passwort eingetippt, fragt sie nach dem Notfallschlüssel vom Ausdruck. Hast du ihn nicht mehr, macht sie einen neuen und zeigt ihn dir zum Drucken. Hattest du den Notfallschlüssel eingetippt, nimmt sie ihn auch als Backup-Passwort; dein altes Passwort öffnet die Backups weiter.',
  '„Übernehmen“. Die App ist eingerichtet wie zuvor, alle Einträge sind ausgeschaltet. Nur die Benachrichtigungen bleiben an, damit du hörst, wenn etwas schiefgeht. Oben steht, was als Nächstes kommt.',
  'Unter „Wiederherstellen“ holst du zurück, was du brauchst: Ordner, ganze Container, ganze VMs.',
  'Danach schaltest du die Einträge wieder ein, einen nach dem anderen. Erst dann sichert die App wieder.',
];

/** Every text a person can see. Pages are grouped. */
export const de = {
  app: { name: 'Backup Butler' },
  common: {
    retry: 'Erneut versuchen',
    loading: 'Lädt …',
    save: 'Speichern',
    cancel: 'Abbrechen',
    close: 'Schließen',
    moreAbout: 'Mehr dazu',
  },
  nav: {
    label: 'Hauptmenü',
    overview: 'Übersicht',
    restore: 'Wiederherstellen',
    log: 'Protokoll',
    settings: 'Einstellungen',
    logout: 'Abmelden',
  },
  shell: {
    demoHint: 'Demo-Modus: Alles hier ist Beispiel. Deine echten Daten bleiben unberührt.',
    /** The link in the bottom right corner (shown only when the project has a payment page) and its tooltip. */
    support: 'Projekt unterstützen',
    supportHint: 'Die App ist kostenlos. Wer mag, kann ihre Entwicklung freiwillig über PayPal unterstützen; mehr bekommt dafür niemand.',
  },
  setup: {
    title: 'Konto anlegen',
    /** Etappe 14: the label of the two language buttons, shown while no account exists. */
    language: 'Sprache',
    intro: 'Mit diesem Konto meldest du dich künftig an. Es gibt nur dieses eine.',
    code: 'Code aus dem Log des Containers',
    codeHint: 'Den Code schreibt die App bei jedem Start neu in ihr Log; es gilt die unterste Zeile. In Unraid: Docker, auf das Symbol des Containers klicken, \u201eLog\u201c.',
    username: 'Benutzername',
    password: 'Passwort',
    passwordHint: 'Mindestens 10 Zeichen.',
    passwordRepeat: 'Passwort wiederholen',
    submit: 'Konto anlegen',
    errors: {
      codeEmpty: 'Bitte gib den Code aus dem Log des Containers ein.',
      usernameEmpty: 'Bitte gib einen Benutzernamen ein.',
      passwordTooShort: 'Das Passwort braucht mindestens 10 Zeichen.',
      passwordMismatch: 'Die Passwörter stimmen nicht überein.',
    },
  },
  login: {
    title: 'Anmelden',
    username: 'Benutzername',
    password: 'Passwort',
    submit: 'Anmelden',
  },
  /** The first two steps after the first login: backup password and emergency key; the three after them are `setupAssistant`. */
  setupBackup: {
    step: (step: number) => `Schritt ${step} von 5`,
    password: {
      title: 'Backup-Passwort festlegen',
      intro:
        'Mit diesem Passwort werden alle Backups verschlüsselt. Ohne das Passwort oder den Notfallschlüssel kann niemand deine Backups lesen, auch du nicht.',
      password: 'Backup-Passwort',
      repeat: 'Backup-Passwort wiederholen',
      hint: 'Mindestens 10 Zeichen. Nimm ein anderes als für die Anmeldung.',
      submit: 'Weiter',
      errors: {
        tooShort: 'Das Backup-Passwort braucht mindestens 10 Zeichen.',
        mismatch: 'Die Passwörter stimmen nicht überein.',
        refused:
          'Das Backup-Passwort darf nicht mit einem Leerzeichen beginnen oder enden und keine Sonderzeichen enthalten, die sich nicht tippen lassen.',
      },
    },
    key: {
      title: 'Notfallschlüssel sichern',
      intro:
        'Dieser Schlüssel öffnet deine Backups, falls du das Backup-Passwort vergisst. Drucke ihn aus oder speichere ihn an einem sicheren Ort, nicht auf diesem Server.',
      /** After a reload or a lost answer, in place of the key: it is shown again for the account password. */
      showAgain: 'Gib das Passwort deines Kontos ein, um den Schlüssel anzuzeigen.',
      saved: 'Ich habe den Schlüssel gesichert.',
      submit: 'Weiter',
    },
  },
  /**
   * The assistant of the first start (20.12.2026), steps 3 to 5 after backup password and emergency key: the targets,
   * what goes where, the schedule of each target.
   */
  setupAssistant: {
    back: 'Zurück',
    next: 'Weiter',
    targets: {
      title: 'Ziele anlegen',
      intro:
        'Ein Ziel ist der Ort, an dem deine Backups liegen: ein leerer Ordner auf einer anderen Platte als deine Daten, eine USB-Platte, ein NAS oder ein Speicher im Internet. Lege mindestens eines an. Sicherer sind zwei, eines davon außer Haus.',
      made: 'Angelegte Ziele',
      another: 'Weiteres Ziel hinzufügen',
    },
    entries: {
      title: 'Was wird wohin gesichert?',
      intro:
        'Wähle, was gesichert werden soll, und hake je Art an, in welche Ziele es geht. Für einzelne Einträge änderst du das später in der Übersicht.',
      /** The name of the group of ticks, one per target, of a kind. */
      saveIn: { folders: 'Ordner sichern in', docker: 'Container sichern in', vms: 'VMs sichern in' },
      /** The words on the two small buttons of a kind, and their full names. */
      all: 'Alle',
      none: 'Keine',
      allOf: { docker: 'Alle Container anhaken', vms: 'Alle VMs anhaken' },
      noneOf: { docker: 'Keinen Container anhaken', vms: 'Keine VM anhaken' },
      noFolders: 'Noch kein Ordner gewählt.',
      noContainers: 'Auf diesem Server wurde kein Container gefunden.',
      noVms: 'Auf diesem Server wurde keine VM gefunden.',
      dockerUnreachable: 'Docker ist gerade nicht erreichbar. Container wählst du später in der Übersicht.',
      vmsUnreachable: 'Die VMs sind gerade nicht erreichbar. Du wählst sie später in der Übersicht.',
      /** A container is stopped for its backup: said once, where containers are ticked. */
      dockerNote: 'Ein Container wird für sein Backup angehalten und danach wieder gestartet.',
      vmsNote: 'Eine VM wird für ihr Backup heruntergefahren und danach wieder gestartet.',
      nothingChosen: 'Du hast noch nichts zum Sichern gewählt. Das geht auch später in der Übersicht.',
      /** Above the buttons after an order the server did not carry out in full; then „Weiter" goes on. */
      goOn: 'Mit \u201eWeiter\u201c geht es trotzdem zum nächsten Schritt.',
    },
    schedule: {
      title: 'Zeitplan je Ziel',
      intro: (rhythm: string) =>
        `Lege fest, wann in jedes Ziel gesichert wird. Vorgeschlagen ist der Gesamtzeitplan (${rhythm}); ein Ziel, bei dem du nichts änderst, folgt ihm weiter.`,
      /** Every target keeps the same numbers. */
      keepsAll: (d: number, w: number, m: number) =>
        `Jedes Ziel behält ${d} tägliche, ${w} wöchentliche und ${m} monatliche Stände.`,
      keepsOne: (target: string, d: number, w: number, m: number) =>
        `${target} behält ${d} tägliche, ${w} wöchentliche und ${m} monatliche Stände.`,
      keepsWhere: 'Das änderst du später unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel \u203a \u201eAufbewahrung\u201c.',
      done: 'Fertig',
    },
  },
  /**
   * „Vorhandenes Backup verbinden" (Etappe 7, Design 3.6): the choice before the three steps, and the way of a new, empty
   * installation into an existing backup. `day`: the date (formatDate), `clock`: formatTimeOfDay.
   */
  connect: {
    choiceTitle: 'Wie möchtest du anfangen?',
    choiceNew: 'Neu einrichten',
    choiceNewHint: 'Du richtest die App zum ersten Mal ein.',
    choiceConnect: 'Vorhandenes Backup verbinden',
    choiceConnectHint:
      'Dein alter Server ist weg, aber seine Backups gibt es noch. Die App holt sich ihre Einstellungen aus einem Backup zurück.',
    whereTitle: 'Wo liegt dein Backup?',
    whereIntro:
      'Wähle ein Ziel, in das dein alter Server gesichert hat, und gib es so ein wie beim Anlegen. Ein Ziel reicht; die anderen kennt die App danach selbst.',
    secretLabel: 'Backup-Passwort oder Notfallschlüssel',
    secretHint: 'Den Notfallschlüssel tippst du vom Ausdruck ab; Bindestriche und Leerzeichen sind egal.',
    /** Under the field when „Backup öffnen" is pressed with nothing typed; nothing is sent then. */
    secretMissing: 'Tipp dein Backup-Passwort oder deinen Notfallschlüssel ein.',
    /** Under the folder field of a form in the mode connect, in place of „Der Ordner muss leer sein". */
    folderHint: 'Wähle den Ordner, in dem dein Backup liegt.',
    open: 'Backup öffnen',
    opening: 'Die App öffnet das Backup und prüft deine Ziele. Das kann einige Minuten dauern.',
    foundTitle: 'Gefunden',
    foundWhen: (day: string, clock: string, server: string) => `Einstellungen vom ${day} um ${clock}, vom Server „${server}“.`,
    foundCounts: (folders: number, containers: number, vms: number, targets: number) =>
      `${folders} Ordner, ${containers} Container, ${vms === 1 ? '1 VM' : `${vms} VMs`}, ${targets === 1 ? '1 Ziel' : `${targets} Ziele`}.`,
    /** After the name of a target in the list of what was found. */
    targetReachable: 'erreichbar',
    targetUnreachable: 'von hier aus nicht erreichbar. Du kannst es später unter „Einstellungen“ prüfen oder entfernen.',
    targetSigninNeeded:
      'Die Anmeldung ist abgelaufen. Melde dich nach dem Übernehmen unter „Einstellungen“ mit „Neu anmelden“ an.',
    targetWrongSecret: 'lässt sich mit diesem Passwort oder Schlüssel nicht öffnen.',
    hostDiffers: (oldName: string, newName: string) =>
      `Dein neuer Server heißt „${newName}“, der alte hieß „${oldName}“. Die App sichert weiter unter dem alten Namen, damit alte und neue Stände zusammengehören.`,
    keyTitle: 'Dein Notfallschlüssel',
    keyIntro: 'Tipp den Notfallschlüssel vom Ausdruck ab. Dann bleibt der Ausdruck gültig, und die App zeigt dir später denselben.',
    keyLost: 'Ich habe den Schlüssel nicht mehr',
    /** Under the key field when „Weiter" is pressed with nothing typed; nothing is sent then. */
    keyMissing: 'Tipp deinen Notfallschlüssel ein.',
    /** Under the key field when the server refuses the key for its form (invalid_input, field emergencyKey). */
    keyMalformed: 'So sieht ein Notfallschlüssel nicht aus. Prüf, ob du ihn ganz und ohne Tippfehler eingetippt hast.',
    /** Back at step A after a new key was shown (after „Zurück" or when the connecting ran out): that key opens nothing. */
    keyVoid: 'Der eben gezeigte Notfallschlüssel gilt nicht mehr. Wirf den Ausdruck weg.',
    keyNew:
      'Die App hat einen neuen Notfallschlüssel gemacht und legt ihn in jedes Ziel. Druck ihn aus. Dein alter Schlüssel öffnet die Backups weiter; findest du ihn wieder, bewahre beide auf oder vernichte den alten.',
    keyAsPassword:
      'Du hast den Notfallschlüssel eingetippt. Die App nimmt ihn auch als Backup-Passwort. Dein altes Backup-Passwort öffnet deine Backups weiter, aber Ziele, die du ab jetzt neu anlegst, öffnet nur der Notfallschlüssel.',
    takeOver: 'Übernehmen',
    takeOverHint:
      'Die App übernimmt deine Ordner, Container, VMs, Ziele und Benachrichtigungen. Alle Einträge stehen danach auf aus, damit nichts überschrieben wird, bevor du zurückgeholt hast. Die Benachrichtigungen bleiben eingeschaltet. Das Protokoll des alten Servers kommt nicht mit. Läuft dein alter Server noch, hört er nach seinem nächsten Backup auf, in diese Ziele zu sichern, sobald hier das erste Backup gelaufen ist.',
    back: 'Zurück',
    after:
      'Die Einstellungen sind übernommen. Alle Einträge sind ausgeschaltet. Hol unter „Wiederherstellen“ zurück, was du brauchst. Schalte danach die Einträge wieder ein; erst dann sichert die App.',
    /** The box of the overview after „Ohne Einstellungen weiter" (connectHint 'without'): nothing was taken over. */
    afterWithout:
      'Das Ziel ist verbunden, ohne Einstellungen. Deine früheren Einträge findest du unter „Wiederherstellen“ bei den entfernten Einträgen. Leg neu an, was die App sichern soll; erst dann sichert sie.',
    afterClose: 'Verstanden',
    withoutSettings: 'Ohne Einstellungen weiter',
    /** The step `connected` in the log (formatStep). */
    logConnected: (day: string, clock: string, server: string) =>
      `Einstellungen vom ${day} um ${clock} vom Server „${server}“ übernommen. Alle Einträge sind ausgeschaltet.`,
  },
  /** The emergency key on screen, in the downloaded file and on paper. */
  emergencyKey: {
    download: 'Herunterladen',
    print: 'Drucken',
    sheetTitle: 'Notfallschlüssel für Backup Butler',
    purpose: 'Dieser Schlüssel öffnet deine Backups, falls du das Backup-Passwort vergisst.',
    typeExactly: 'Gib ihn genau so ein, wie er hier steht, mit Großbuchstaben und Bindestrichen.',
    /** In the file and on paper only, after typeExactly: the print shows no difference between 0 and O. */
    lookAlikes:
      'Ein rundes Zeichen ist immer die Ziffer Null, ein Strich immer die Ziffer Eins. Die Buchstaben O, I und L kommen im Schlüssel nicht vor.',
    fileName: 'unraid-backup-notfallschluessel.txt',
  },
  targetForm: {
    name: 'Name',
    defaultName: 'Lokale Platte',
    folder: 'Ordner',
    noFolder: 'Noch keiner gewählt',
    choose: 'Ordner wählen',
    busy: 'Ziel wird angelegt …',
    /** Under the button while the target is set up: restic hashes the passwords, several seconds even on a fast machine. */
    busyHint: 'Das dauert meist weniger als eine Minute. Die App richtet gerade die Verschlüsselung für dieses Ziel ein.',
    folderMissing: 'Wähle zuerst einen Ordner.',
    /** The label of the choice of what kind of target to add. */
    kind: 'Art des Ziels',
    /** Under the folder field: the dialog makes a new folder. */
    folderHint: 'Der Ordner muss leer sein. Mit \u201eNeuer Ordner\u201c legst du in der Ordnerwahl einen an.',
  },
  /** The form of a target over SFTP: the Storage Box or any SFTP server. */
  remoteForm: {
    defaultNames: { storagebox: 'Storage Box', sftp: 'SFTP' },
    storageboxHost: 'Adresse der Storage Box',
    host: 'Adresse',
    port: 'Port',
    user: 'Benutzer',
    password: 'Passwort',
    auth: 'Anmeldung',
    authKey: 'Mit Schlüssel (empfohlen)',
    authPassword: 'Mit Passwort',
    storageboxPath: 'Ordner auf der Box',
    path: 'Ordner',
    advanced: 'Erweitert',
    passwordNote:
      'Schreib dir das Passwort des Unterkontos auf. Die App braucht es nur jetzt; sie meldet sich danach mit ihrem Schlüssel an. Um ohne diesen Server an deine Backups zu kommen, brauchst du es wieder; in der Hetzner-Konsole kannst du es auch neu setzen.',
    /**
     * A Storage Box with the login by password: the app keeps the password, the owner still needs it in an emergency.
     * Etappe 8 (Design 2.8): a new one goes in with „Zugang ändern".
     */
    passwordNoteSaved:
      'Die App speichert das Passwort des Unterkontos und meldet sich damit an. Schreib es dir trotzdem auf: Um ohne diesen Server an deine Backups zu kommen, brauchst du es wieder. Setzt du es in der Hetzner-Konsole neu, trag es danach unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.',
    uploadLimit: 'Hochladen höchstens',
    uploadLimitHint:
      'Gilt am Tag und in der Nacht. Gut ist etwa die Hälfte dessen, was dein Internetvertrag beim Hochladen nennt. Leer lassen heißt: ohne Grenze.',
    test: 'Verbindung testen',
    testing: 'Verbindung wird geprüft …',
    connected: (total: string, free: string) => `Verbunden. ${total}, davon ${free} frei.`,
    connectedNoSpace: 'Verbunden. Freien Platz meldet der Server nicht.',
    notConnected: 'Keine Verbindung. Prüf die Verbindung und ob der Zugang von außen eingeschaltet ist.',
    submit: 'Ziel anlegen',
    busy: 'Ziel wird angelegt …',
    done: 'Fertig',
    keyFallback:
      'Die Anmeldung mit Schlüssel hat bei deiner Storage Box nicht geklappt. Die App meldet sich mit dem Passwort an.',
    keyFallbackSftp:
      'Die Anmeldung mit Schlüssel hat bei deinem Server nicht geklappt. Die App meldet sich mit dem Passwort an.',
    /** Spec 2.5. Die Namen in den Anführungszeichen sind die der Spec; ob die Hetzner-Konsole genau so schreibt, prüft die Abnahme. */
    storageboxHelp:
      'Lege für die App ein eigenes Unterkonto an: in der Hetzner-Konsole bei deiner Storage Box ein Unterkonto hinzufügen, als Verzeichnis einen neuen Ordner wählen und \u201eSSH-Unterstützung\u201c und \u201eExterne Erreichbarkeit\u201c einschalten. Trag hier die Adresse und das Passwort des Unterkontos ein.',
    errors: {
      host: 'Gib die Adresse ein.',
      user: 'Gib den Benutzer ein.',
      password: 'Gib das Passwort ein.',
      port: 'Der Port ist eine ganze Zahl von 1 bis 65535.',
      name: 'Gib dem Ziel einen Namen.',
    },
  },
  /** The form of a USB-Platte (UsbTargetForm.tsx); its name and „Ziel anlegen" as the local form's (targetForm). */
  usbForm: {
    defaultName: 'USB-Platte',
    folder: 'Ordner auf der USB-Platte',
    folderHint:
      'Steck die Platte am Server an und schalte für sie in Unraid unter \u201eUnassigned Devices\u201c \u201eAutomatisch einhängen\u201c ein. Wähle dann einen leeren Ordner auf der Platte; mit \u201eNeuer Ordner\u201c legst du einen an. Damit dein Windows-PC die Platte im Notfall lesen kann, formatiere sie vorher dort als NTFS.',
  },
  /**
   * The form of a NAS or PC in the home network (NasTargetForm.tsx): each label, below it its hint. „Verbindung testen",
   * its answers and „Ziel anlegen" as the remote form's (remoteForm).
   */
  nasForm: {
    defaultName: 'NAS',
    /** Above the fields. */
    intro:
      'Die App verbindet sich selbst mit der Windows-Freigabe des Geräts. Leg dort am besten einen eigenen Benutzer für die App an, der nur diese Freigabe beschreiben darf. Ein PC muss zur Backup-Zeit eingeschaltet sein und darf nicht schlafen. Bietet das Gerät nur NFS, oder ist die Freigabe schon in Unraid eingebunden (unter /mnt/remotes), wähle sie stattdessen als \u201eLokaler Ordner\u201c.',
    host: 'Adresse',
    /** Etappe 10: a whole address is spread over the fields when the field is left (web/src/nas-address.ts). */
    hostHint:
      'Der Name des Geräts im Heimnetz oder seine IP-Adresse. Du kannst auch die ganze Adresse einfügen, zum Beispiel \\\\nas\\backup; die App verteilt sie auf die Felder.',
    share: 'Freigabe',
    shareHint: 'Der Name des freigegebenen Ordners, wie er im Explorer unter dem Gerät steht.',
    /** Etappe 10: the choice under the share, in the form and in „Zugang ändern"; `guestHint` in place of user and password. */
    login: 'Anmeldung',
    loginUser: 'Mit Benutzer und Passwort',
    loginGuest: 'Ohne Anmeldung',
    guestHint:
      'Für eine Freigabe, die jeden im Heimnetz ohne Passwort hineinlässt. Dann kann auch jeder im Heimnetz deine Backups dort löschen. Lesen kann sie ohne dein Backup-Passwort oder den Notfallschlüssel niemand.',
    user: 'Benutzer',
    password: 'Passwort',
    passwordHint:
      'Die App speichert das Passwort auf dem Server und meldet sich damit an. Änderst du es am Gerät, trägst du es auf der Karte des Ziels mit „Zugang ändern“ neu ein.',
    path: 'Ordner in der Freigabe',
    /** „Verbindung testen" when the device tells no space. */
    connectedNoSpace: 'Verbunden. Freien Platz meldet das Gerät nicht.',
    /** Under a field the server or the form refused (invalid_input at host, share, user, password). */
    errors: {
      host: 'Gib den Namen des Geräts oder seine IP-Adresse ein.',
      share: 'Gib den Namen der Freigabe ein, ohne \\ und /.',
      user: 'Gib den Benutzer ohne Leerzeichen ein.',
      password: 'Gib das Passwort ein.',
    },
  },
  /**
   * The form of an S3 store (S3TargetForm.tsx): each label, below it its hint. The names of the providers and the words
   * of their consoles stand as the providers write them (H22). „Verbindung testen", its answers, „Hochladen höchstens"
   * and „Ziel anlegen" as the remote form's (remoteForm). The program uses the same labels.
   */
  s3Form: {
    provider: 'Anbieter',
    providers: { hetzner: 'Hetzner Object Storage', b2: 'Backblaze B2', wasabi: 'Wasabi', other: 'Anderer Anbieter' },
    defaultNames: { hetzner: 'Hetzner Object Storage', b2: 'Backblaze B2', wasabi: 'Wasabi', other: 'S3' },
    /** Only Hetzner. */
    location: 'Standort',
    locations: { fsn1: 'Falkenstein', nbg1: 'Nürnberg', hel1: 'Helsinki' },
    /** Every provider but Hetzner. */
    endpoint: 'Adresse des Speichers',
    bucket: 'Speicherbereich',
    bucketHint: 'Leg ihn zuerst beim Anbieter an (dort heißt er \u201eBucket\u201c). Die App legt keinen an.',
    accessKeyId: 'Zugangsschlüssel: Kennung',
    secretAccessKey: 'Zugangsschlüssel: geheimer Teil',
    secretAccessKeyHint:
      'Die App speichert den Schlüssel auf dem Server und zeigt ihn nicht wieder. Heb Kennung und geheimen Teil bei deinem Notfallschlüssel auf: Um ohne diesen Server an deine Backups zu kommen, brauchst du sie wieder; sonst erzeugst du beim Anbieter einen neuen.',
    path: 'Ordner im Speicherbereich',
    advanced: 'Erweitert',
    /** Under „Erweitert", only „Anderer Anbieter". */
    region: 'Region',
    regionHint: 'Nur, wenn dein Anbieter eine nennt.',
    /** „Verbindung testen": an S3 store tells no free space. */
    connectedNoSpace: 'Verbunden. Den freien Platz meldet ein S3-Speicher nicht; du zahlst, was du belegst.',
    /** For each provider (not „Anderer Anbieter"): where its key is made. */
    keyHelp: {
      hetzner:
        'Den Zugangsschlüssel erzeugst du in der Hetzner Console bei Object Storage unter den S3-Zugangsdaten. Den geheimen Teil zeigt Hetzner nur einmal.',
      b2: 'Leg bei Backblaze unter \u201eApplication Keys\u201c einen Schlüssel nur für diesen Speicherbereich an: \u201ekeyID\u201c ist die Kennung, \u201eapplicationKey\u201c der geheime Teil. Der Hauptschlüssel des Kontos geht nicht. Stell beim Speicherbereich \u201eKeep only the last version\u201c ein; sonst bleibt alles, was die App entfernt, als alte Version liegen und kostet weiter.',
      wasabi: 'Bei Wasabi unter \u201eAccess Keys\u201c: \u201eAccess Key\u201c ist die Kennung, \u201eSecret Key\u201c der geheime Teil.',
    },
    /** Under a field the server or the form refused (invalid_input at endpoint, bucket, accessKeyId, secretAccessKey). */
    errors: {
      endpoint: 'Gib die Adresse ohne https:// ein, so wie dein Anbieter sie nennt.',
      endpointB2: 'Die Adresse sieht so aus: s3., die Region, .backblazeb2.com. Du findest sie bei Backblaze unter \u201eBuckets\u201c als \u201eEndpoint\u201c.',
      endpointWasabi: 'Die Adresse sieht so aus: s3., die Region, .wasabisys.com.',
      bucket: 'Der Name hat 3 bis 63 Zeichen: Buchstaben, Ziffern, Punkt und Bindestrich.',
      /** The Kennung and the geheimer Teil alike. */
      key: 'Kopiere den Wert ganz, ohne Leerzeichen.',
      /** invalid_input at region (only „Anderer Anbieter", under „Erweitert"). */
      region: 'Die Region besteht aus Kleinbuchstaben, Ziffern und Bindestrichen, so wie dein Anbieter sie nennt.',
      /** invalid_input at path (the folder in the storage area). */
      path: 'So kann der Ordner nicht heißen. Nimm Buchstaben, Ziffern, Bindestrich, Unterstrich, Punkt und Schrägstrich; „#“, „?“, „%“, „\\“ und „..“ gehen nicht.',
    },
  },
  /** The form of a target in OneDrive and the steps of signing in at Microsoft. */
  oneDrive: {
    defaultName: 'OneDrive',
    path: 'Ordner in OneDrive',
    pathHint: 'Die App legt den Ordner in deinem OneDrive an, wenn es ihn noch nicht gibt. Lösch, verschieb und öffne darin nie etwas von Hand.',
    pathError: 'Der Ordner darf nur Buchstaben, Ziffern, Leerzeichen und - _ . ( ) enthalten, in höchstens drei Teilen mit / dazwischen, jeder bis 100, zusammen bis 200 Zeichen. Jeder Teil beginnt mit einem Buchstaben oder einer Ziffer und endet nicht mit einem Punkt oder Leerzeichen.',
    help: 'Die App braucht Zugriff auf dein OneDrive. Microsoft gibt ihn für alle deine Dateien; die App arbeitet nur im Ordner, den du hier angibst.',
    signInHeading: 'Anmeldung bei Microsoft',
    signIn: 'Bei Microsoft anmelden',
    starting: 'Anmeldung wird vorbereitet …',
    openPage: 'Anmeldeseite öffnen',
    step1: 'Wähle \u201eAnmeldeseite öffnen\u201c. Es öffnet sich ein neuer Tab bei Microsoft. Melde dich dort mit dem Microsoft-Konto an, in dessen OneDrive die Backups sollen. Fragt Microsoft, ob \u201erclone\u201c auf deine Dateien zugreifen darf, stimm zu. rclone ist das Werkzeug, mit dem die App OneDrive erreicht.',
    step2: 'Danach zeigt der neue Tab eine Fehlerseite, etwa \u201eDie Website ist nicht erreichbar\u201c. Das ist richtig so: Die Anmeldung steckt in der Adresse dieser Seite.',
    step3: 'Kopiere die ganze Adresse aus der Adresszeile dieses Tabs (sie beginnt mit http://localhost:53682/?code=), füge sie hier ein und wähle \u201eAnmeldung abschließen\u201c. Tu es gleich: Die Adresse gilt nur wenige Minuten und nur einmal.',
    waitNote: 'Die App wartet 15 Minuten auf die Adresse. Danach wähle noch einmal \u201eBei Microsoft anmelden\u201c.',
    address: 'Adresse der Seite, auf der du gelandet bist',
    addressMissing: 'Füge zuerst die Adresse ein.',
    finish: 'Anmeldung abschließen',
    finishing: 'Anmeldung wird abgeschlossen …',
    signedIn: 'Angemeldet bei Microsoft.',
    folderNew: 'Den Ordner gibt es noch nicht; die App legt ihn an.',
    folderEmpty: 'Der Ordner ist leer; die App legt das Ziel darin an.',
    folderTarget: 'Im Ordner liegt schon ein Ziel dieser App. Die App übernimmt es, wenn dein Backup-Passwort passt.',
    signInFirst: 'Melde dich zuerst bei Microsoft an.',
    notConnected: 'Keine Verbindung zu OneDrive. Prüf die Internetverbindung des Servers und versuch es in ein paar Minuten noch einmal.',
    connectedNoSpace: 'Verbunden. Freien Platz meldet OneDrive nicht.',
  },
  /** „Google-Zugang" in the settings: the client of the owner's own project at Google. */
  googleAccess: {
    heading: 'Google-Zugang',
    open: 'Seite bei Google öffnen',
    copy: 'Kopieren',
    copied: 'Kopiert',
    copyByHand: 'Markiere den Text und kopiere ihn mit Strg+C.',
    chooseFile: 'Datei von Google wählen',
    byHand: 'Stattdessen die zwei Werte von Hand eintragen',
    fileRead: (clientId: string) => `Gelesen: ${clientId}. Der Clientschlüssel ist dabei.`,
    fileNotGoogle: 'Das ist nicht die Datei von Google. Wähle die Datei, die du in Schritt 2 mit \u201eDownload JSON\u201c bekommen hast. Sie heißt meist client_secret_\u2026.json.',
    fileNoSecret: 'In dieser Datei fehlt der Clientschlüssel. Lade die Datei in Schritt 2 noch einmal herunter oder trag die zwei Werte von Hand ein.',
    savedNext: 'Jetzt kannst du dein Google Drive als Ziel anlegen: mit dem Knopf hier unten. Heb die Datei von Google bei deinem Notfallschlüssel auf.',
    stepsAgain: 'Die Schritte bei Google noch einmal zeigen',
    clientId: 'Client-ID',
    clientSecret: 'Clientschlüssel',
    clientIdHint: 'Endet mit .apps.googleusercontent.com.',
    clientSecretHint: 'Die App zeigt ihn nach dem Speichern nicht wieder. Heb ihn bei deinem Notfallschlüssel auf; du brauchst ihn auch, um ohne diesen Server an deine Backups zu kommen.',
    save: 'Speichern',
    saving: 'Wird bei Google geprüft …',
    saved: 'Gespeichert. Google kennt den Client, und er kann die Anmeldung mit Code.',
    none: 'Noch kein Google-Zugang eingetragen.',
    current: (clientId: string) => `Eingetragen: ${clientId}`,
    replace: 'Ersetzen',
    remove: 'Entfernen',
    removing: 'Wird entfernt …',
    removed: 'Der Google-Zugang ist entfernt.',
    replaceNote: 'Solange es ein Ziel in Google Drive gibt, nimmt die App nur einen neuen Clientschlüssel derselben Client-ID.',
    clientIdError: 'Die Client-ID sieht so aus: Ziffern, ein Bindestrich, Buchstaben und Ziffern, dann .apps.googleusercontent.com. Kopiere sie ganz aus der Google Cloud Console.',
    clientSecretError: 'Der Clientschlüssel hat 10 bis 100 Zeichen ohne Leerzeichen. Kopiere ihn ganz aus der Google Cloud Console.',
  },
  /** The form of a target in Google Drive and the steps of signing in at Google. */
  googleDrive: {
    defaultName: 'Google Drive',
    path: 'Ordner in Google Drive',
    pathHint: 'Ein Ordner direkt in \u201eMeine Ablage\u201c: einer, den es noch nicht gibt (die App legt ihn an), oder einer, den diese App angelegt hat. Lösch und verschieb darin nie etwas von Hand.',
    pathError: 'Der Ordner darf nur Buchstaben, Ziffern, Leerzeichen und - _ . ( ) enthalten, ohne / in der Mitte, bis 100 Zeichen. Er beginnt mit einem Buchstaben oder einer Ziffer und endet nicht mit einem Punkt oder Leerzeichen.',
    help: 'Die App sieht in deinem Google Drive nur die Ordner und Dateien, die sie selbst angelegt hat.',
    accessFirst: 'Für Google Drive braucht die App zuerst einen eigenen Zugang bei Google. Geh die vier Schritte hier durch. Hast du die Datei von Google schon, wähle gleich Schritt 4.',
    signInHeading: 'Anmeldung bei Google',
    signIn: 'Bei Google anmelden',
    starting: 'Anmeldung wird vorbereitet …',
    step1: 'Öffne diese Seite, auf diesem PC oder auf dem Handy:',
    step2: 'Gib dort diesen Code ein:',
    step3: 'Melde dich mit dem Google-Konto an, in dessen Google Drive die Backups sollen, und erlaube den Zugriff. Diese Seite merkt von selbst, wenn du fertig bist.',
    waiting: (until: string) => `Wartet auf die Anmeldung bei Google … Der Code gilt bis ${until} Uhr.`,
    /** Under the code while the page asks on through failures that pass (no answer, a 5xx, timed_out). */
    notAnswering: 'Die App ist gerade nicht zu erreichen oder meldet einen Fehler. Der Code gilt weiter, und diese Seite fragt weiter nach.',
    cancel: 'Abbrechen',
    signedIn: 'Angemeldet bei Google.',
    folderNew: 'Einen Ordner mit diesem Namen, den die App angelegt hat, gibt es nicht; die App legt ihn an. Hast du selbst einen Ordner mit diesem Namen angelegt, nimm einen anderen Namen.',
    folderEmpty: 'Der Ordner ist leer; die App legt das Ziel darin an.',
    folderTarget: 'Im Ordner liegt schon ein Ziel dieser App. Die App übernimmt es, wenn dein Backup-Passwort passt.',
    signInFirst: 'Melde dich zuerst bei Google an.',
    notConnected: 'Keine Verbindung zu Google Drive. Prüf die Internetverbindung des Servers und versuch es in ein paar Minuten noch einmal.',
    connectedNoSpace: 'Verbunden. Freien Platz meldet Google Drive nicht.',
    emergencyFolder: 'Ordner in Google Drive',
    emergencyClientId: 'Client-ID',
    emergencyClientSecret: 'Clientschlüssel: steht in der Notfalldatei',
  },
  /** Etappe 11: „Speicher je Ziel“ (T3.2). */
  space: {
    full: (percent: number, free: string, total: string) => `${percent} % voll, frei ${free} von ${total}`,
    used: (used: string) => `${used} belegt`,
    unknown: 'Größe unbekannt',
    percent: (percent: number) => `${percent} %`,
  },
  /** Etappe 11: the map „Was wohin geht“ (T4.4, T4.5). */
  flow: {
    title: 'Was wohin geht',
    area: { folders: 'Ordner', docker: 'Docker', vms: 'VMs' },
    areasList: 'Arten',
    targetsList: 'Ziele',
    goesTo: (area: string, targets: string) => `${area}: gesichert nach ${targets}`,
    nothingOn: { folders: 'Noch kein Ordner eingeschaltet.', docker: 'Noch kein Container eingeschaltet.', vms: 'Noch keine VM eingeschaltet.' },
    nothingOnName: (area: string) => `${area}: noch nichts eingeschaltet`,
    noTicks: (area: string) => `${area}: noch kein Ziel angehakt`,
    kind: { local: 'Lokaler Ordner', usb: 'USB-Platte', nas: 'NAS oder PC', storagebox: 'Storage Box', sftp: 'SFTP', onedrive: 'OneDrive', gdrive: 'Google Drive', s3: 'S3-Speicher' },
    state: {
      ok: 'in Ordnung',
      warning: (areas: string | null) => (areas === null ? 'Warnung' : `Warnung bei ${areas}`),
      error: (areas: string | null) => (areas === null ? 'Fehler' : `Fehler bei ${areas}`),
    },
    checking: 'wird geprüft \u2026',
    running: (item: string, percent: number | null) => (percent === null ? item : `${item}, ${percent} %`),
    runningLine: (item: string, percent: number | null) => (percent === null ? `läuft: ${item}` : `läuft: ${item}, ${percent} %`),
    linkProblem: (target: string, state: string) => `${target}: ${state}`,
    targetName: (name: string, kind: string, state: string, space: string) => `${name}, ${kind}: ${state}. ${space}`,
    noTarget: 'Noch kein Ziel. Leg unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c fest, wohin deine Backups gehen.',
    addTarget: 'Ziel hinzufügen',
  },
  /** Etappe 11: „Die letzten 4 Wochen“ (T4.7). */
  weeks: {
    title: 'Die letzten 4 Wochen',
    weekdayHead: ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'],
    weekdayShort: ['Mo.', 'Di.', 'Mi.', 'Do.', 'Fr.', 'Sa.', 'So.'],
    weekOf: (date: string) => `Woche ab ${date}`,
    field: (weekday: string, date: string, word: string, today: boolean) => `${weekday}, ${date}${today ? ', heute' : ''}: ${word}`,
    none: 'kein Backup',
    legend: { ok: 'In Ordnung', warning: 'Warnung', error: 'Fehler', off: 'Abgebrochen oder unterbrochen', none: 'kein Backup' },
    /** n: the days shown (22 to 28, L2); parts: only the parts with a count > 0, in the order of `count`: „25 Tage: 22 in Ordnung, 2 mit Warnung, 1 ohne Backup.“ */
    summary: (n: number, parts: string[]) => `${n} Tage: ${parts.join(', ')}.`,
    count: {
      ok: (n: number) => `${n} in Ordnung`,
      warning: (n: number) => `${n} mit Warnung`,
      error: (n: number) => `${n} mit Fehler`,
      interrupted: (n: number) => `${n} unterbrochen`,
      cancelled: (n: number) => `${n} abgebrochen`,
      none: (n: number) => `${n} ohne Backup`,
    },
    problem: (weekday: string, date: string, word: string) => `${weekday}, ${date}: ${word}`,
    toLog: 'Diese Läufe ansehen',
    allGood: 'In den letzten 4 Wochen lief jedes Backup ohne Warnung und ohne Fehler.',
    noRuns: 'In den letzten 4 Wochen lief noch kein Backup.',
  },
  /** Etappe 11: „Gesicherte Menge“ (T4.8). */
  amount: {
    title: 'Gesicherte Menge',
    end: (date: string, value: string) => `${date}: ${value}`,
    alt: (last: string, lastDay: string, diff: string, firstDay: string, direction: 'more' | 'less' | 'same') =>
      direction === 'same'
        ? `Gesicherte Menge: ${last} am ${lastDay}, so viel wie am ${firstDay}.`
        : `Gesicherte Menge: ${last} am ${lastDay}, ${diff} ${direction === 'more' ? 'mehr' : 'weniger'} als am ${firstDay}.`,
    empty: 'Hier entsteht die Kurve der gesicherten Menge. Die App merkt sich ab jetzt nach jedem Backup, wie viel gesichert ist. Ab dem zweiten Tag mit einem Backup steht hier die Kurve.',
  },
  /** Etappe 11: „Die nächsten 24 Stunden“ (T5.8, L3). */
  timeline: {
    title: 'Die nächsten 24 Stunden',
    now: 'jetzt',
    today: (clock: string) => `heute ${clock}`,
    tomorrow: (clock: string) => `morgen ${clock}`,
    soon: 'gleich',
    item: (when: string, area: string, targets: string) => `${when} ${area} → ${targets}`,
    error: 'Was geplant ist, lässt sich gerade nicht laden.',
    noTarget: 'Noch kein Ziel, also ist noch nichts geplant.',
    nothingTicked: 'Noch geht kein Eintrag in ein Ziel, also ist nichts geplant.',
    next: (date: string, clock: string, area: string, target: string) =>
      `In den nächsten 24 Stunden ist kein Backup geplant. Das nächste: am ${date} um ${clock}, ${area} → ${target}.`,
    none: 'Es ist kein Backup geplant. Alles läuft nur von Hand.',
    unreadable: (target: string, area: string) =>
      `Der Zeitplan von ${area} für ${target} ist nicht lesbar. Stell ihn in der Tabelle \u201eZeitplan je Art\u201c neu ein.`,
  },
  /** Etappe 11: the guided page to the Google access (T6). The steps themselves are `googleWay` below. */
  googleWay: {
    title: 'Google Drive verbinden',
    back: 'Zurück zu den Zielen',
    intro: 'Für Google Drive braucht die App einen eigenen Zugang bei Google. Du legst ihn einmal an, in vier Schritten, in etwa 5 Minuten.',
    account: 'Melde dich bei Google mit dem Konto an, in dessen Google Drive die Backups sollen. Die Seiten von Google sind englisch; die Namen der Knöpfe stehen hier so, wie Google sie nennt. Heißt einer etwas anders, nimm den, der am besten passt.',
    changes: 'Google ändert seine Seiten ab und zu. Sieht eine anders aus als im Bild, such den Knopf mit demselben Namen.',
    track: 'Die vier Schritte',
    stations: ['Projekt anlegen', 'Zugang anlegen', 'Drive einschalten', 'Datei wählen'],
    station: (n: number, label: string, done: boolean) => `${n}. ${label}${done ? ', erledigt' : ''}`,
    stepOf: (n: number, total: number) => `Schritt ${n} von ${total}`,
    copyLabel: 'Zum Kopieren',
    newTab: '(öffnet einen neuen Tab)',
    prev: 'Zurück',
    next: 'Weiter',
    savedGo: 'Google Drive als Ziel anlegen',
  },
  folderPicker: {
    roots: { shares: 'Freigaben', data: 'Server', pc: 'Dieser PC' },
    loading: 'Ordner werden geladen …',
    empty: 'Keine Unterordner.',
    take: 'Diesen Ordner nehmen',
    /** Only in the picker for a target. */
    newFolder: 'Neuer Ordner',
    newFolderName: 'Name des neuen Ordners',
    create: 'Anlegen',
    /** Closes only the small form; the dialog's own button is „Abbrechen". */
    dontCreate: 'Nicht anlegen',
    /** Under the field while the folder is made: why its buttons are locked. */
    creating: 'Ordner wird angelegt …',
    /** Why „Neuer Ordner" is locked at the root and one level below. */
    newFolderNotHere: folderNotHereText,
    newFolderNoName: 'Gib einen Namen ein.',
    newFolderBadName:
      'Der Name darf keinen Schrägstrich enthalten, nicht mit einem Punkt beginnen und höchstens 100 Zeichen lang sein.',
    /** The disk did not answer in time: the folder may exist all the same, so the list is loaded again. */
    newFolderTimedOut:
      'Die Platte hat nicht rechtzeitig geantwortet. Der Ordner kann trotzdem angelegt sein: Sieh in der Liste nach, bevor du es noch einmal versuchst.',
    /** The name of the tick in front of a folder, where several are chosen at once. */
    pick: (name: string) => `${name} auswählen`,
    /** Beside a folder that is backed up already: its tick is locked. */
    alreadyAdded: 'schon hinzugefügt',
    /** The button that takes the folder shown, where the folders chosen are left out of a backup. */
    takeLeaveOut: 'Diesen Ordner auslassen',
  },
  /** „Ordner auslassen“: folders deeper in a folder or in a path of a container that are not backed up. */
  excludeFolders: {
    /** The button that opens the dialog. */
    open: 'Ordner auslassen …',
    title: 'Ordner auslassen',
    text: 'Angehakte Ordner werden nicht mehr gesichert. Das spart Platz und Zeit. Nach einer Wiederherstellung fehlen sie.',
    textSmall: 'In älteren Ständen bleiben sie, bis die Aufbewahrung diese Stände entfernt.',
    count: (n: number) =>
      n === 0 ? 'Kein Ordner wird ausgelassen.' : n === 1 ? '1 Ordner wird ausgelassen.' : `${n} Ordner werden ausgelassen.`,
    /** The name of the button that takes a folder out of the list. */
    backUpAgain: (name: string) => `${name} wieder sichern`,
    /** The words on that button; its name is the one above. */
    backUpAgainShort: 'wieder sichern',
    apply: 'Übernehmen',
    /** Under the path of a container: what is left out in it. */
    leftOut: 'Ausgelassen:',
    /** Under the folders of a folder entry. */
    leftOutDeeper: 'Ausgelassen in tieferen Ebenen:',
    /** At the end of the paths of a container: entries that lie in no path of it any more. */
    noEffect: 'Ohne Wirkung, der Pfad gehört nicht mehr zum Container:',
    /** The count with the sum of the sizes behind it, when every folder chosen has a known size; `size` from formatBytes. */
    countWithSize: (n: number, size: string) =>
      n === 1 ? `1 Ordner wird ausgelassen, zusammen etwa ${size}.` : `${n} Ordner werden ausgelassen, zusammen etwa ${size}.`,
    /** Over the list: where the sizes stand. `shown`: `read` with its thousands separators. */
    sizesReading: (read: number, shown: string) =>
      `Größen aus dem letzten Backup werden gelesen …${read === 0 ? '' : read === 1 ? ' (1 Eintrag)' : ` (${shown} Einträge)`}. Bei sehr vielen Dateien dauert das Minuten. Du kannst schon wählen.`,
    /** `when` from formatStateTime(…, 'full'). */
    sizesReady: (when: string) => `Größen aus dem Backup vom ${when}.`,
    sizesTooDeep: 'So tief merkt sich die App keine Größen.',
    sizesNone: 'Noch kein Backup: Größen gibt es nach dem ersten.',
    sizesBusy: 'Das Ziel ist gerade beschäftigt. Die Größen kommen, sobald es frei ist.',
    sizesUnreachable: 'Das Ziel ist gerade nicht erreichbar: keine Größen.',
    sizesFailed: 'Die Größen ließen sich nicht lesen.',
  },
  /** Many entries at once (Etappe 9, Design 8 and 10). Lists of names: at most four in full (R13); one name has its own form. */
  bulk: {
    select: 'Mehrere auswählen',
    selectAll: 'Alle auswählen',
    selected: (n: number) => `${n} ausgewählt`,
    pick: (name: string) => `${name} auswählen`,
    on: 'Einschalten',
    off: 'Ausschalten',
    targets: 'Ziele \u2026',
    done: 'Fertig',
    /** Folders only (21.12.2026): the picked folders are removed after one question, their backups always stay. */
    removeFolders: {
      button: 'Entfernen \u2026',
      title: (n: number, name: string) => (n === 1 ? `\u201e${name}\u201c entfernen?` : `${n} Ordner entfernen?`),
      text: (n: number): string => (n === 1 ? 'Der Ordner wird nicht mehr gesichert.' : 'Die Ordner werden nicht mehr gesichert.'),
      /** Quiet, under the sentence where the backups are found (t.overview.removing.keepText). */
      onlyKeep: 'Backups löschen geht nur für einen Ordner auf einmal: in seinem Eintrag unter \u201eEntfernen\u201c.',
      submit: (n: number) => (n === 1 ? 'Ordner entfernen' : `${n} Ordner entfernen`),
      /** Before the refusal when the folders before it were removed. */
      soFar: (done: number, total: number) => `${done} von ${total} Ordnern sind entfernt.`,
      /** The folder that was refused: its name before the reason. */
      failedFor: (name: string, reason: string) => `\u201e${name}\u201c: ${reason}`,
      done: (n: number) => (n === 1 ? '1 Ordner entfernt.' : `${n} Ordner entfernt.`),
    },
    /** What the sign behind a name says before its notes, for screen readers: „Hinweis“ the (i), „Wichtig“ the warning. */
    hint: { info: 'Hinweis', warn: 'Wichtig' },
    /** „3 Ordner“, „1 Container“, „2 VMs“, „1 VM“. */
    count: (n: number, kind: AreaKind) =>
      `${n} ${kind === 'vms' ? (n === 1 ? 'VM' : 'VMs') : kind === 'docker' ? 'Container' : 'Ordner'}`,
    targetsTitle: (what: string) => `Ziele für ${what}`,
    onTitle: (what: string) => `${what} einschalten`,
    add: 'Diese Ziele dazunehmen',
    remove: 'Diese Ziele wegnehmen',
    has: (k: number, n: number) => `hat schon: ${k} von ${n}`,
    apply: 'Übernehmen',
    holds: (target: string, names: string[]) =>
      names.length === 1
        ? `Für das Backup nach ${target} hält die App diesen Container kurz an und startet ihn danach wieder: ${names[0]}.`
        : `Für das Backup nach ${target} hält die App diese Container kurz an und startet sie danach wieder: ${shortNames(names)}.`,
    holdsWith: (names: string[]) =>
      names.length === 1
        ? `Mit angehalten, weil ein anderer ihn braucht: ${names[0]}.`
        : `Mit angehalten, weil ein anderer sie braucht: ${shortNames(names)}.`,
    /** Only containers held along, none of its own for this target (one of them waits for its first upload). */
    holdsWithOnly: (target: string, names: string[]) =>
      names.length === 1
        ? `Für das Backup nach ${target} hält die App auch diesen Container an, weil ein anderer ihn braucht: ${names[0]}.`
        : `Für das Backup nach ${target} hält die App auch diese Container an, weil ein anderer sie braucht: ${shortNames(names)}.`,
    shutdowns: (target: string, names: string[]) =>
      names.length === 1
        ? `Für das Backup nach ${target} fährt die App diese VM herunter und startet sie danach wieder: ${names[0]}.`
        : `Für das Backup nach ${target} fährt die App diese VMs herunter und startet sie danach wieder: ${shortNames(names)}.`,
    folderUpload: (names: string[], target: string, size: string, speed: string, duration: string, measured: boolean) =>
      names.length === 1
        ? `Das erste Backup lädt ${names[0]} (${size}) zu ${target} hoch. Bei ${measured ? 'etwa' : 'höchstens'} ${speed} dauert das ${duration} am Stück. Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.`
        : `Das erste Backup lädt ${shortNames(names)} zu ${target} hoch, zusammen ${size}. Bei ${measured ? 'etwa' : 'höchstens'} ${speed} dauert das ${duration} am Stück. Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.`,
    folderUploadNoTime: (names: string[], target: string) =>
      `Das erste Backup lädt ${shortNames(names)} zu ${target} hoch. Wie lange es dauert, hängt an deiner Leitung. Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.`,
    firstCopies: (target: string, names: string[]) =>
      names.length === 1
        ? `Die erste Kopie nach ${target} lädt ${names[0]} einmal ganz hoch. ${names[0]} läuft dabei weiter.`
        : `Die erste Kopie nach ${target} lädt ${shortNames(names)} einmal ganz hoch. Sie laufen dabei weiter.`,
    dropped: (target: string, names: string[]) =>
      names.length === 1
        ? `${target} fällt weg bei: ${names[0]}. Die Stände bleiben dort, und du kannst sie weiter zurückholen. Die App entfernt dort keine alten Stände mehr.`
        : `${target} fällt weg bei: ${shortNames(names)}. Ihre Stände bleiben dort, und du kannst sie weiter zurückholen. Die App entfernt dort keine alten Stände mehr.`,
    /** „Nicht geändert: Sonarr (Docker antwortet gerade nicht).“ (R12): the brackets are always set, also in the dialog. */
    skipped: (entries: { name: string; reason: BulkSkipReason }[]) =>
      `Nicht geändert: ${shortNames(entries.map((entry) => `${entry.name} (${bulkReasons[entry.reason]})`))}.`,
    /** Why an entry was left as it was; the sentence `skipped` puts it in brackets behind the name. */
    reasons: bulkReasons,
    doneAll: (n: number) => (n === 1 ? '1 Eintrag geändert.' : `${n} Einträge geändert.`),
    nothing: 'Es war schon alles so.',
    working: 'Ein Backup läuft gerade. Was du eingeschaltet oder dazugenommen hast, gilt ab dem nächsten Backup. Was du ausgeschaltet hast, lässt schon das laufende aus, wenn es noch nicht dran war. Einen Ordner kann das laufende Backup noch einmal in ein Ziel sichern, das du ihm weggenommen hast.',
    /** A new question after a yes: the server's plan is not the one that was read. */
    changedMeanwhile: 'Inzwischen hat sich etwas geändert. Lies die Frage bitte noch einmal.',
    /** After an error answer (500) of the bulk call: the call writes all or nothing. */
    notChanged: 'Es wurde nichts geändert.',
    /** The server refused the selection as it stands (400): something changed meanwhile. */
    outdated: 'Inzwischen hat sich etwas geändert, deshalb geht diese Auswahl so nicht mehr. Es wurde nichts geändert. Wähle bitte neu aus.',
    /** More than 4 names: the first 2 and the rest counted („Dokumente, Fotos und 3 weitere“). */
    andMore: (first: string, n: number) => `${first} und ${n} weitere`,
  },
  /** Ausgeschaltete Container und VMs ausblenden: nicht in der Liste, nicht mitgezählt. `what` ist „3 Container“, „1 VM“. */
  hiding: {
    hideOff: 'Ausgeschaltete ausblenden',
    hideSelected: 'Ausblenden',
    done: (what: string) => `${what} ausgeblendet.`,
    stayed: (n: number) => (n === 1 ? 'Einer ist eingeschaltet und bleibt sichtbar.' : `${n} sind eingeschaltet und bleiben sichtbar.`),
    onlyOff: 'Ausblenden geht nur bei ausgeschalteten. Die ausgewählten sind eingeschaltet und bleiben sichtbar.',
    heading: 'Ausgeblendet',
    line: (n: number) => `${n} ausgeblendet`,
    unfold: 'anzeigen',
    fold: 'verbergen',
    showOne: 'Einblenden',
    showOneLabel: (name: string) => `${name} einblenden`,
    showAll: 'Alle einblenden',
    allHidden: (kind: AreaKind): string => (kind === 'vms' ? 'Alle VMs sind ausgeblendet.' : 'Alle Container sind ausgeblendet.'),
  },
  /** „Was soll nach <Ziel>?“ (Etappe 9, Design 8.3). */
  targetEntries: {
    title: (target: string) => `Was soll nach ${target}?`,
    intro: 'Hake an, was in dieses Ziel gesichert werden soll. Was schon dorthin geht, ist angehakt.',
    all: (area: string, n: number) => `Alle ${area} (${n})`,
    single: 'einzeln',
    off: (name: string) => `${name} (aus)`,
    offNote: 'Ausgeschaltete Container und VMs stehen hier nicht. Schaltest du einen neuen in der Übersicht ein, sind die Ziele schon angehakt, die alle eingeschalteten gemeinsam haben.',
    later: 'Später',
  },
  overview: {
    title: 'Übersicht',
    areas: { folders: 'Ordner', docker: 'Docker', vms: 'VMs' },
    health: {
      idle: 'Noch nichts gesichert',
      /** Switched on with a target, and something still waits for its first backup (Design 2.3). */
      waiting: 'Noch nicht alles gesichert',
      ok: 'Alles gesichert',
      warning: 'Achtung',
      error: 'Fehler',
    },
    idleText: 'Sobald Ziele und Ordner eingerichtet sind, steht hier, ob alles gesichert ist.',
    /** Before the first backup, once a folder is switched on and has a target. */
    readyText: 'Alles ist eingerichtet. Starte das erste Backup mit \u201eJetzt sichern\u201c.',
    lastBackup: 'Letztes Backup',
    nextBackup: 'Nächstes Backup',
    protected: 'Gesichert',
    noBackupYet: 'Noch kein Backup',
    noNextBackup: 'Nicht geplant',
    /** Without a target only the amount. */
    protectedOn: (size: string, targets: number) =>
      targets === 0 ? size : targets === 1 ? `${size} auf 1 Ziel` : `${size} auf ${targets} Zielen`,
    backupNow: 'Jetzt sichern',
    /**
     * The small button beside „Jetzt sichern" and its menu: one kind alone. `nothingOn` and `noTarget` stand quietly
     * behind a kind that cannot be backed up alone right now.
     */
    backupPart: {
      menu: 'Nur einen Teil sichern',
      only: { folders: 'Nur Ordner', docker: 'Nur Docker', vms: 'Nur VMs' },
      nothingOn: 'nichts eingeschaltet',
      noTarget: 'kein Ziel gewählt',
    },
    /** The one line under the headline of a warning or an error: why. */
    reasons: {
      nothingOn: 'Kein Ordner, kein Container und keine VM ist zum Sichern eingeschaltet.',
      noTarget: noTargetText,
      /** Targets are set up, yet no switched-on folder ticks one. */
      noTargetTicked: `Kein eingeschalteter Ordner hat ein Ziel angehakt. Öffne einen Ordner und wähle \u201e${whereAndHowLongText}\u201c.`,
      /** The same two sentences while a container is switched on. */
      noTargetDocker: 'Für die Ordner und Container ist noch kein Ziel angelegt. Lege eines unter „Einstellungen“ an.',
      noTargetTickedDocker: `Kein eingeschalteter Ordner oder Container hat ein Ziel angehakt. Öffne einen Ordner oder Container und wähle „${whereAndHowLongText}“.`,
      /** The same two sentences as soon as a VM is switched on. */
      noTargetVms: 'Für die Ordner, Container und VMs ist noch kein Ziel angelegt. Lege eines unter „Einstellungen“ an.',
      noTargetTickedVms: `Kein eingeschalteter Ordner, Container und keine eingeschaltete VM hat ein Ziel angehakt. Öffne einen Eintrag und wähle „${whereAndHowLongText}“.`,
      waiting: (n: number) =>
        n === 1 ? 'Ein Ordner wartet auf das erste Backup.' : `${n} Ordner warten auf das erste Backup.`,
      /** A sign-in at Microsoft that Microsoft refused twice in a row: the target is named twice. */
      signinExpired: (target: string) =>
        `Die Anmeldung bei Microsoft für ${target} ist abgelaufen. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c bei ${target} mit \u201eNeu anmelden\u201c neu an.`,
      /** The same for a target in Google Drive. */
      signinExpiredGoogle: (target: string) => `Die Anmeldung bei Google für ${target} ist abgelaufen. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c bei ${target} mit \u201eNeu anmelden\u201c neu an.`,
      /** Only containers wait for their first backup. */
      waitingContainers: (n: number) =>
        n === 1 ? 'Ein Container wartet auf das erste Backup.' : `${n} Container warten auf das erste Backup.`,
      /** VMs wait for their first backup. */
      waitingVms: (n: number) => (n === 1 ? 'Eine VM wartet auf das erste Backup.' : `${n} VMs warten auf das erste Backup.`),
      /** Containers and VMs wait together. */
      waitingContainersAndVms: (n: number) => `${n} Einträge warten auf das erste Backup.`,
      pairFailed: (item: string, target: string) => `${item} wurde nicht zu ${target} gesichert. Im Protokoll steht, was passiert ist.`,
      pairOverdue: (item: string, target: string, days: number) => `${item} ist ${sinceDays(days)} nicht in ${target} gesichert.`,
      /** A USB-Platte a run by schedule found missing; `days`: whole days since then (0: today, 1: yesterday). */
      usbMissing: (target: string, days: number) =>
        `Die USB-Platte \u201a${target}\u2018 fehlt ${sinceDayDe(days)}. Die Backups dorthin holt die App nach, sobald sie wieder angesteckt ist.`,
      /** Teil 5: ein Paar, das eine Kopie hätte sein sollen, wurde nicht kopiert. */
      pairNotCopied: (item: string, target: string) => `${item} wurde nicht nach ${target} kopiert. Im Protokoll steht, was passiert ist.`,
      /** CP17: eine begonnene erste Kopie; `remaining`: wie bei uploadHint ein fertiger Satzteil; `limit`: null ohne Grenze. */
      copyHint: (item: string, target: string, done: string, total: string, remaining: string, limit: string | null) =>
        `Die erste Kopie von ${item} nach ${target} ist noch nicht fertig: ${done} von ${total}, ${remaining}${limit === null ? '' : ` bei höchstens ${limit}`}.`,
      copyStalled: (item: string, target: string, days: number, vm: boolean) =>
        `Die erste Kopie von ${item} nach ${target} kommt seit ${days} Tagen nicht voran. Drück bei ${item} „Jetzt sichern“, damit es weitergeht; ${item} wird dafür kurz ${vm ? 'heruntergefahren' : 'angehalten'}.`,
      uploadHint: (item: string, target: string, done: string, total: string, remaining: string, limit: string | null) =>
        `${item} wird zum ersten Mal zu ${target} hochgeladen, ${done} von ${total} durchgesehen, ${remaining}${limit === null ? '' : ` bei höchstens ${limit}`}.`,
      uploadStalled: (item: string, target: string, days: number) =>
        `Das erste Hochladen von ${item} zu ${target} kommt seit ${days} Tagen nicht voran. Drück bei ${item} \u201eJetzt sichern\u201c, damit es weitergeht.`,
      shrunk: (name: string) =>
        `\u201e${name}\u201c ist viel kleiner als zuvor. Fehlt eine Platte? Alte Stände bleiben erhalten, bis du bestätigst, dass das so sein soll. Öffne dazu den Eintrag des Ordners.`,
      // Docker-Container (Etappe 4, Design 8).
      containerStartFailed: (name: string) =>
        `${name} ließ sich nach dem Backup nicht wieder starten. Starte ihn in Unraid unter „Docker“; dort siehst du auch, woran es liegt.`,
      dockerUnreachable: 'Die App kann Docker nicht erreichen. Deine Container werden nicht gesichert. Unter „Docker“ steht, was fehlt.',
      containerGone: (name: string) =>
        `${name} gibt es in Docker nicht mehr. Schalte ihn unter „Docker“ aus oder entferne ihn; heißt er jetzt anders, schalte ihn unter dem neuen Namen ein.`,
      containerPaused: (name: string) => `${name} ist pausiert und wird so nicht gesichert.`,
      // VMs (Etappe 5, Design 8 und 10).
      vmRestoreIncomplete: (name: string) =>
        `Das Zurückspielen von ${name} wurde unterbrochen. ${name} bleibt aus und wird nicht gesichert. Spiel sie unter „Wiederherstellen“ noch einmal zurück.`,
      vmStartFailed: (name: string) =>
        `${name} ließ sich nach dem Backup nicht wieder starten. Starte sie in Unraid unter „VMs“; dort siehst du auch, woran es liegt.`,
      libvirtUnreachable: 'Die App kann die VM-Verwaltung nicht erreichen. Deine VMs werden nicht gesichert. Unter „VMs“ steht, was fehlt.',
      vmGone: (name: string) => `${name} gibt es in Unraid nicht mehr. Schalte sie unter „VMs“ aus oder entferne sie; ihre Backups bleiben.`,
      vmPaused: (name: string) => `${name} ist pausiert oder schläft und wird so nicht gesichert.`,
      // Zustand und Benachrichtigungen (Etappe 6, Design 3.3).
      targetUnreachable: (target: string, days: number) =>
        `${target} ist ${sinceDayDe(days)} nicht erreichbar. Backups dorthin schlagen fehl, bis es wieder erreichbar ist.`,
      // Etappe 8 (Design 2.8): both name „Zugang ändern"; server/src/notify/texts.ts says the same.
      targetRefusedAuth: (target: string) =>
        `${target} lehnt die Anmeldung der App ab. Backups dorthin schlagen fehl, bis die Zugangsdaten wieder stimmen. Neue trägst du unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.`,
      targetRefusedS3: (target: string) =>
        `Der Anbieter von ${target} lehnt den Zugangsschlüssel ab. Backups dorthin schlagen fehl, bis er diesen Speicherbereich wieder lesen und schreiben darf. Einen neuen Zugangsschlüssel trägst du unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.`,
      targetHostKey: (target: string) =>
        `${target} meldet sich mit einem anderen Schlüssel als bisher. Die App sichert dorthin nicht, bis das geklärt ist. Ist das gewollt, lege das Ziel neu an.`,
      neverBackedUp: (item: string, target: string, days: number) =>
        `${item} ist noch nie in ${target} gesichert worden, obwohl das erste Backup ${dueDayDe(days)} fällig war.`,
      /** `free`, `total`: finished sizes (formatBytes). */
      almostFull: (target: string, free: string, total: string) =>
        `Auf ${target} sind nur noch ${free} von ${total} frei. Ist es voll, schlagen die Backups dorthin fehl.`,
      sourceMissing: (item: string) =>
        `Den Ordner ${item} findet die App nicht. Ist die Platte da? Solange wird er nicht gesichert; seine Backups bleiben.`,
      unreadableItem: (item: string) =>
        `Bei ${item} ließen sich beim letzten Backup nicht alle Dateien lesen. Im Protokoll steht, welche.`,
      /** Etappe 21. `now`, `usual`: finished sizes (formatBytes). */
      grown: (item: string, target: string, now: string, usual: string) =>
        `Das letzte Backup von ${item} zu ${target} hatte ${now} neue Daten, davor waren es höchstens ${usual}. Hast du viel hinzugefügt oder geändert, ist das in Ordnung. Wenn nicht, sieh nach, ob deine Dateien dort noch so sind, wie sie sein sollen.`,
      slow: (item: string, target: string, times: number) =>
        `Das letzte Backup von ${item} zu ${target} dauerte etwa ${times}-mal so lange wie das längste davor. Bleibt das so, sieh nach, ob eine Platte oder die Verbindung langsam geworden ist.`,
      pairWarning: (item: string, target: string) =>
        `${item} wurde zu ${target} gesichert, aber mit Warnungen. Im Protokoll steht, welche.`,
      /** `day`: „heute", „gestern" or „am 3.12." (formatDayWord); `clock`: „03:12" (formatTimeOfDay). */
      runWarning: (day: string, clock: string) =>
        `Beim Backup ${day} um ${clock} gab es Warnungen, die keinen einzelnen Eintrag betreffen, etwa beim Aufräumen. Im Protokoll steht, welche.`,
      notifyFailingEmail: (days: number) =>
        `Benachrichtigungen per E-Mail kommen ${sinceDayDe(days)} nicht an. Unter „Einstellungen“ › „Benachrichtigungen“ steht, woran es liegt.`,
      notifyFailingHa: (days: number) =>
        `Benachrichtigungen an Home Assistant kommen ${sinceDayDe(days)} nicht an. Unter „Einstellungen“ › „Benachrichtigungen“ steht, woran es liegt.`,
      notifyFailingOver: (name: string, days: number) =>
        `Benachrichtigungen über ${name} kommen ${sinceDayDe(days)} nicht an. Unter „Einstellungen“ › „Benachrichtigungen“ steht, woran es liegt.`,
      noTargetItem: (item: string) =>
        `${item} ist eingeschaltet, hat aber kein Ziel angehakt. Öffne ${item} und wähle „${whereAndHowLongText}“.`,
      // Notfall und Pflege (Etappe 7, Design 4.9). `day` as at runWarning (formatDayWord), `clock` formatTimeOfDay.
      /** Etappe 21. */
      trialFailed: (target: string) =>
        `Beim Zurückspielen zur Probe kamen aus ${target} nicht alle Dateien richtig zurück. Im Protokoll steht, welche Einträge es betrifft. Unter „Einstellungen“ › „Ziele“ kannst du es mit „Jetzt prüfen“ noch einmal versuchen.`,
      checkFailed: (target: string) =>
        `Die monatliche Prüfung hat in ${target} beschädigte Teile gefunden. Unter „Einstellungen“ › „Ziele“ steht, was du jetzt tun kannst.`,
      targetTakenOver: (target: string, day: string, clock: string) =>
        `${target} hat ${day} um ${clock} ein anderer Server übernommen. Diese App sichert nicht mehr dorthin. Unter „Einstellungen“ › „Ziele“ kannst du das Ziel hier entfernen, oder „Hier weiter sichern“ wählen.`,
      otherWriter: (target: string, day: string, clock: string) =>
        `In ${target} sichert noch ein anderer Server, zuletzt ${day} um ${clock}. Schalte ihn aus und wähle dann unter „Einstellungen“ › „Ziele“ „Der alte Server ist aus“.`,
      pruneFailing: (target: string, days: number) =>
        `${target} lässt sich ${sinceDayDe(days)} nicht aufräumen. Die Backups gehen weiter, aber alte Stände bleiben liegen und belegen Platz. Im Protokoll steht, warum.`,
      appSettingsFailing: (target: string, days: number) =>
        `Die Einstellungen der App gehen ${sinceDayDe(days)} nicht mehr nach ${target}. Die Backups sind davon nicht betroffen. Im Protokoll steht, warum.`,
      checkOverdue: (target: string, days: number) =>
        `${target} ist seit ${days} Tagen nicht geprüft worden. Unter „Einstellungen“ › „Ziele“ kannst du „Jetzt prüfen“ wählen.`,
      /** The button behind the first sentence when more reasons stand (Design 4.2); `n`: the others. */
      more: (n: number) => (n === 1 ? 'und 1 weiterer' : `und ${n} weitere`),
      less: 'weniger zeigen',
    },
    /** While a container is stopped, started or waited for („gesund"), in the box of the running backup. */
    live: {
      stopping: (name: string) => `${name} wird angehalten …`,
      starting: (name: string) => `${name} wird gestartet …`,
      waitingHealthy: (name: string) => `${name} wartet auf „gesund“ …`,
      /** A VM is shut down: the seconds waited so far and the seconds it gets. */
      shuttingDown: (name: string, seconds: number, wait: number) => `${name} wird heruntergefahren \u2026 (${seconds} von ${wait} s)`,
    },
    running: {
      title: 'Backup läuft',
      item: (name: string, index: number, count: number) => `${name}, ${index} von ${count}`,
      /** When the run names no entry. */
      count: (index: number, count: number) => `${index} von ${count}`,
      waiting: (n: number) => (n === 1 ? '1 weiterer wartet' : `${n} weitere warten`),
      toTarget: (item: string, target: string) => `${item} zu ${target}`,
      firstUploadTitle: (item: string, target: string) => `${item} zu ${target}, erstes Hochladen`,
      progressLimit: (limit: string) => `bei höchstens ${limit}`,
      /** How far a first copy from a target in the house is while it runs; `limit` null: without a limit. */
      progress: (done: string, total: string, remaining: string, limit: string | null) =>
        `${done} von ${total}, ${remaining}${limit === null ? '' : ` bei höchstens ${limit}`}.`,
      /**
       * How far a first upload by a backup is: what the app has read of the entry, and what of that really went to the
       * target (`added`; null while none is counted). The two differ: nothing goes up twice, and the rest goes packed
       * (the owner's remark of 21.12.2026).
       */
      progressRead: (done: string, total: string, added: string | null, remaining: string, limit: string | null) =>
        `${done} von ${total} durchgesehen${added === null ? '' : `, davon bisher ${added} neu hochgeladen`}, ${remaining}${limit === null ? '' : ` bei höchstens ${limit}`}.`,
      yieldNote: (time: string, target: string) => `Um ${time} macht es Platz für das Backup in ${target} und geht danach weiter.`,
      restarting: (item: string, target: string, limit: string) => `${item} zu ${target}: Grenze jetzt ${limit}, geht gleich weiter.`,
      /** The limit was taken away: no number to name. */
      restartingNoLimit: (item: string, target: string) => `${item} zu ${target}: Die Grenze ist aufgehoben, es geht gleich weiter.`,
      rereading: (done: string, of: string) => `liest bis zur Stelle von vorher: ${done} von ${of}`,
    },
    /** Etappe 7, Design 4.7 (t.status.checking, N4): while a part of a target is checked; no percentage. */
    checking: (target: string, part: number, parts: number, duration: string) => `Prüfe ${target}: Teil ${part} von ${parts}, seit ${duration}`,
    /** The headline of the box while a part of a target is checked: a check is no backup (like `cleaningUp.title`). */
    /** Etappe 21: while files are restored on trial. */
    trying: (target: string, duration: string) => `Spiele Dateien aus ${target} zur Probe zurück, seit ${duration}`,
    checkingTitle: 'Ziel wird geprüft',
    /** While a run cleans up a target: in place of the entry it backs up. */
    cleaningUp: {
      /** Etappe 7, Design 5 point 2 (t.status.pruning, N4): how long the clean-up runs. */
      since: (target: string, duration: string) => `Räume ${target} auf, seit ${duration}`,
      title: 'Ziel wird aufgeräumt',
      text: (target: string) =>
        `\u201e${target}\u201c wird aufgeräumt. Alle Backups warten, bis es fertig ist. Ein Aufräumen lässt sich nicht abbrechen; bei einem großen Ziel kann es eine Stunde oder länger dauern.`,
    },
    /** Entries switched on and backed up, out of all entries of the area. */
    summary: (backedUp: number, total: number) => `${backedUp} von ${total} gesichert`,
    columns: { lastBackup: 'Letztes Backup', duration: 'Dauer' },
    /** The groups of the folders by their state, in this order; also „Bitte ansehen" in the head of Docker and VMs. */
    groups: { attention: 'Bitte ansehen', running: 'Läuft noch', ok: 'In Ordnung', off: 'Ausgeschaltet' },
    switchLabel: (name: string) => `${name} sichern`,
    subfoldersSome: (selected: number, total: number) => `${selected} von ${total} Unterordnern`,
    subfoldersAll: (total: number) => `alle ${total} Unterordner`,
    /** Behind the name of a share whose subfolders are entries, not the share itself (21.12.2026): how many are. */
    onlySubfolders: (n: number) => `nur ${n} Unterordner`,
    notBackedUp: 'nicht gesichert',
    waitingFirst: 'wartet auf das erste Backup',
    /** The last backup of a target line in an opened entry when files could not be read: always in words, never the colour alone. */
    incomplete: (ago: string) => `${ago}, unvollständig`,
    /** The folder shrank to less than half: its old states are held until the owner confirms. */
    shrunk: (ago: string) => `${ago}, viel kleiner als zuvor`,
    sourceMissing: 'Ordner nicht gefunden',
    /** A size not known yet: an en dash. */
    unknownSize: '\u2013',
    empty: {
      folders: 'Noch keine Ordner ausgewählt.',
      docker: 'Docker meldet keine Container.',
      vms: 'Auf diesem Server gibt es keine VM.',
    },
    change: 'ändern',
    noSubfolders: 'Keine Unterordner.',
    /** Below the subfolders of an opened row, with German quotation marks on both sides. */
    alsoBackedUp: (name: string) =>
      `Dateien direkt in \u201e${name}\u201c und neue Unterordner werden mitgesichert.`,
    remove: 'Entfernen',
    removeTitle: (name: string) => `\u201e${name}\u201c entfernen?`,
    removeText: 'Der Ordner wird nicht mehr gesichert.',
    /** The two choices of the question before removing a folder. */
    removing: {
      keep: 'Backups behalten',
      keepText:
        'Die vorhandenen Backups bleiben im Ziel liegen. Du findest sie danach auf der Seite \u201eWiederherstellen\u201c im Reiter \u201eOrdner\u201c unter \u201eEntfernte Einträge \u2026\u201c und kannst dort Dateien zurückholen oder einzelne Stände löschen.',
      delete: 'Backups löschen',
      deleteTextTargets: (targets: string) =>
        `Alle Stände dieses Ordners in ${targets} werden gelöscht. Das lässt sich nicht rückgängig machen. Den Speicherplatz gibt das Aufräumen frei; sofort geht es mit \u201eJetzt aufräumen\u201c unter \u201eEinstellungen\u201c.`,
      targetMissing: (target: string) => `${target} ist gerade nicht erreichbar. Die App hat nichts gelöscht. Versuch es später noch einmal.`,
      /** The check of a target ran out of time: built as targetMissing. */
      targetTimedOut: (target: string) => `${target} hat nicht rechtzeitig geantwortet. Die App hat nichts gelöscht. Versuch es später noch einmal.`,
      partlyDeleted: (deleted: string, notDeleted: string) =>
        `Gelöscht in: ${deleted}. Nicht gelöscht in: ${notDeleted}. Der Ordner wurde nicht entfernt. Versuch es noch einmal; dann löscht die App den Rest.`,
      noTarget: 'Von diesem Ordner liegen noch keine Stände in einem Ziel. Es gibt nichts zu löschen.',
      /** A target in the list of deleteTextTargets that holds a begun first upload of the folder and no finished state. */
      uploadOnly: (target: string) => `${target} (erstes Hochladen, noch kein fertiger Stand)`,
      typeName: (name: string) => `Gib zur Bestätigung den Namen des Ordners ein: ${name}`,
      nameLabel: 'Name des Ordners',
      submitDelete: 'Entfernen und Backups löschen',
      busy: 'Backups werden gelöscht … Das kann einige Minuten dauern.',
    },
    /** The same question for a container: the sentences that name the folder, and the one on where the kept backups are shown. */
    removingContainer: {
      removeText: 'Der Container wird nicht mehr gesichert.',
      keepText:
        'Die vorhandenen Backups bleiben im Ziel liegen. Du findest sie danach auf der Seite „Wiederherstellen“ im Reiter „Docker“ unter „Dateien eines entfernten Containers …“ und kannst dort Dateien zurückholen oder einzelne Stände löschen.',
      deleteTextTargets: (targets: string) =>
        `Alle Stände dieses Containers in ${targets} werden gelöscht. Das lässt sich nicht rückgängig machen. Den Speicherplatz gibt das Aufräumen frei; sofort geht es mit „Jetzt aufräumen“ unter „Einstellungen“.`,
      partlyDeleted: (deleted: string, notDeleted: string) =>
        `Gelöscht in: ${deleted}. Nicht gelöscht in: ${notDeleted}. Der Container wurde nicht entfernt. Versuch es noch einmal; dann löscht die App den Rest.`,
      noTarget: 'Von diesem Container liegen noch keine Stände in einem Ziel. Es gibt nichts zu löschen.',
      /** The refusals of the removal as the codes say them for a folder, with „Container" for „Ordner". */
      failures: {
        target_unreachable: 'Das Ziel ist nicht erreichbar. Ist die Platte eingehängt? Der Container wurde nicht entfernt.',
        backups_not_deleted:
          'Die Backups ließen sich nicht vollständig löschen. Der Container wurde nicht entfernt. Versuch es noch einmal; im Log des Containers steht mehr.',
        target_timed_out:
          'Das Ziel hat nicht rechtzeitig geantwortet. Prüf, ob die Platte eingehängt ist, und versuch es noch einmal. Der Container wurde nicht entfernt.',
        backups_partly_deleted:
          'Die Backups ließen sich nicht in allen Zielen löschen. Der Container wurde nicht entfernt. Versuch es noch einmal; dann löscht die App den Rest.',
      } as Readonly<Record<string, string>>,
      typeName: (name: string) => `Gib zur Bestätigung den Namen des Containers ein: ${name}`,
      nameLabel: 'Name des Containers',
    },
    removingVm: {
      removeText: 'Die VM wird nicht mehr gesichert.',
      keepText:
        'Die vorhandenen Backups bleiben im Ziel liegen. Du findest sie danach auf der Seite „Wiederherstellen“ im Reiter „VMs“ unter „Entfernte Einträge …“ und kannst sie dort ganz zurückspielen, einzelne Dateien zurückholen oder einzelne Stände löschen.',
      deleteTextTargets: (targets: string) =>
        `Alle Stände dieser VM in ${targets} werden gelöscht. Das lässt sich nicht rückgängig machen. Den Speicherplatz gibt das Aufräumen frei; sofort geht es mit „Jetzt aufräumen“ unter „Einstellungen“.`,
      partlyDeleted: (deleted: string, notDeleted: string) =>
        `Gelöscht in: ${deleted}. Nicht gelöscht in: ${notDeleted}. Die VM wurde nicht entfernt. Versuch es noch einmal; dann löscht die App den Rest.`,
      noTarget: 'Von dieser VM liegen noch keine Stände in einem Ziel. Es gibt nichts zu löschen.',
      /** The refusals of the removal as the codes say them for a folder, for a VM. */
      failures: {
        target_unreachable: 'Das Ziel ist nicht erreichbar. Ist die Platte eingehängt? Die VM wurde nicht entfernt.',
        backups_not_deleted:
          'Die Backups ließen sich nicht vollständig löschen. Die VM wurde nicht entfernt. Versuch es noch einmal; im Log des Containers steht mehr.',
        target_timed_out:
          'Das Ziel hat nicht rechtzeitig geantwortet. Prüf, ob die Platte eingehängt ist, und versuch es noch einmal. Die VM wurde nicht entfernt.',
        backups_partly_deleted:
          'Die Backups ließen sich nicht in allen Zielen löschen. Die VM wurde nicht entfernt. Versuch es noch einmal; dann löscht die App den Rest.',
      } as Readonly<Record<string, string>>,
      typeName: (name: string) => `Gib zur Bestätigung den Namen der VM ein: ${name}`,
      nameLabel: 'Name der VM',
    },
    /** In the opened row while the old states of a folder that shrank are held: what confirming does. */
    shrunkText:
      'Der Ordner ist viel kleiner als zuvor. Bis du bestätigst oder der Ordner wieder mindestens halb so groß ist wie zuvor, entfernt die App keine alten Stände von ihm. Bestätigst du, entfernt sie ab dem nächsten Backup, das in Ordnung war, wieder alte Stände nach der Aufbewahrung; Speicherplatz gibt erst das Aufräumen frei. Bestätige nur, wenn der Ordner wirklich so klein sein soll, zum Beispiel weil du Dateien gelöscht oder Unterordner abgewählt hast; fehlt eine Platte, häng sie wieder ein.',
    confirmSmall: 'Der Ordner soll so klein sein',
    /** The same for a container: the words of shrunkText with „Container“ for „Ordner“. */
    shrunkTextContainer:
      'Der Container ist viel kleiner als zuvor. Bis du bestätigst oder der Container wieder mindestens halb so groß ist wie zuvor, entfernt die App keine alten Stände von ihm. Bestätigst du, entfernt sie ab dem nächsten Backup, das in Ordnung war, wieder alte Stände nach der Aufbewahrung; Speicherplatz gibt erst das Aufräumen frei. Bestätige nur, wenn der Container wirklich so klein sein soll, zum Beispiel weil du Dateien gelöscht oder Ordner ausgelassen hast; fehlt eine Platte, häng sie wieder ein.',
    confirmSmallContainer: 'Der Container soll so klein sein',
    addFolder: {
      title: 'Ordner hinzufügen',
      choose: 'Ordner wählen',
      subfoldersOf: (name: string) => `Unterordner von \u201e${name}\u201c`,
      hint: 'Was du abwählst, wird nicht gesichert. Neue Unterordner kommen automatisch dazu.',
      /** Under the picker while no folder was added in this opening. */
      noneChosen:
        'Hake die Ordner an, die gesichert werden sollen; der Haken fügt sie gleich hinzu. Ein Klick auf den Namen zeigt, was darin liegt.',
      /** The heading of the folders added in this opening, read out when it changes. */
      addedCount: (n: number) => (n === 1 ? '1 Ordner hinzugefügt' : `${n} Ordner hinzugefügt`),
      allSubfolders: 'alle Unterordner',
      deselectedCount: (n: number) => (n === 1 ? '1 Unterordner abgewählt' : `${n} Unterordner abgewählt`),
      /** Opens the subfolders of a folder added below its row. */
      deselect: 'Unterordner abwählen',
      remove: 'Entfernen',
      removeNamed: (name: string) => `${name} entfernen`,
      /** The one button of the dialog: everything is stored already, it only closes. */
      done: 'Fertig',
      /** Etappe 17: the appdata folder itself is never added. The note in its row, and the sentence inside it. */
      appdataNote: 'wird nie als Ganzes gesichert',
      appdataWhy:
        'Das ganze appdata-Verzeichnis sichert die App nie. Wähle die Ordner darin, die du sichern willst; die Daten eines Containers sichert die App unter \u201eDocker\u201c mit dem Container.',
      /** Etappe 21: the boot drive of Unraid, below the picker. */
      stick: {
        title: 'Unraid-Stick',
        text: 'Auf dem Stick liegen die Einstellungen von Unraid, die Lizenz, die Benutzer und die Vorlagen deiner Container. Geht er kaputt, richtest du mit diesem Backup einen neuen ein.',
        secret:
          'Darunter sind auch verschlüsselte Passwörter und Zugangsschlüssel. Im Ziel liegt alles verschlüsselt; wer aber dein Backup-Passwort oder den Zugang zu dieser App hat, kommt daran. Zurückholen kannst du den Stick nur in einen anderen Ordner, nie direkt auf ihn.',
        add: 'Stick sichern',
        missing:
          'Die App sieht den Stick nicht: In ihrem Container fehlt die Einbindung „Unraid-Stick“. Füge sie in Unraid unter „Docker“ beim Container der App als Pfad hinzu: Container-Pfad /boot, Host-Pfad /boot, Zugriff „Nur lesen“.',
      },
      /** A tick was refused: the folder's name before the reason. */
      failedFor: (name: string, reason: string) => `„${name}“: ${reason}`,
      /** Above the ticks of the targets. */
      saveIn: 'Sichern in',
      onlyTarget: (target: string, rhythm: string) => `Wird in ${target} gesichert, ${rhythm}.`,
    },
    target: {
      /** One sentence without targets; the middle part is a link to the settings. */
      noTargets: { before: 'Lege zuerst unter ', link: 'Einstellungen', after: ' ein Ziel an.' },
    },
    /** The head of the folders area: the targets with their rhythm, then „ändern" to the settings. */
    noTarget: 'noch kein Ziel',
    headTargets: (parts: string) => parts,
    headPart: (target: string, rhythm: string) => `${target} ${rhythm}`,
    /** The state words of an entry in the group „Läuft noch" while its first upload to a target is not complete. */
    firstUploadMark: (target: string) => `erstes Hochladen: ${target}`,
    pairNext: (when: string) => `als Nächstes ${when}`,
    pairManual: 'Nur von Hand',
    pairLast: (ago: string) => `letzter Erfolg ${ago}`,
    firstUpload: (done: string, total: string, remaining: string, limit: string | null) =>
      `erstes Hochladen: ${done} von ${total} durchgesehen, ${remaining}${limit === null ? '' : ` bei höchstens ${limit}`}.`,
    firstUploadNotSafe: (item: string) => `Bis es fertig ist, ist ${item} dort noch nicht gesichert.`,
    firstUploadPaused: (done: string, total: string) =>
      `erstes Hochladen angehalten: ${done} von ${total} durchgesehen. Geht nach dem nächsten geplanten Backup weiter.`,
    firstUploadPausedManual: (done: string, total: string) =>
      `erstes Hochladen angehalten: ${done} von ${total} durchgesehen. Geht mit \u201eJetzt sichern\u201c weiter.`,
    firstUploadStalledRow: (done: string, total: string) =>
      `erstes Hochladen kommt nicht voran: ${done} von ${total} durchgesehen. Drück \u201eJetzt sichern\u201c, damit es weitergeht.`,
    overdueRow: (target: string, days: number) => `${target} ${sinceDays(days)} nicht`,
    /** A pair never backed up although its first backup was due (Design 4.4). */
    neverRow: (target: string) => `${target} noch nie`,
    /** A pair whose last run had warnings (Design 4.4). */
    warningRow: (target: string) => `${target} mit Warnungen`,
    overdueOpen: (target: string, days: number) => `${target}: ${sinceDays(days)} nicht gesichert`,
    failedRow: (target: string) => `${target} fehlgeschlagen`,
    /** The state of a pair whose USB-Platte is missing (yellow). */
    usbMissingPair: 'USB-Platte fehlt',
    incompleteRow: (target: string) => `${target} unvollständig`,
    stalledRow: (target: string) => `${target} kommt nicht voran`,
    /**
     * Etappe 17: the targets of an entry in its row, each with the shape of its state. The name of that line, and the
     * short words of a state: read out and in the tooltip, the shape says them to the eye.
     */
    targetsLabel: 'Ziele',
    targetMark: {
      ok: 'in Ordnung',
      waiting: 'noch kein Backup',
      unreadable: 'unvollständig',
      overdue: 'überfällig',
      failed: 'fehlgeschlagen',
      first_upload: 'läuft noch',
      first_upload_paused: 'angehalten',
      first_upload_stalled: 'kommt nicht voran',
      usb_missing: 'USB-Platte fehlt',
      never: 'noch nie gesichert',
      warning: 'mit Warnungen',
    },
    /** The same for an entry that is switched off: where it would go, without a state. */
    targetMarkOff: 'ausgeschaltet',
    retentionSame: 'Aufbewahrung: wie das Ziel',
    retentionOwn: (d: number, w: number, m: number) =>
      `Aufbewahrung: eigene, ${d} tägliche, ${w} wöchentliche, ${m} monatliche Stände, in allen Zielen`,
    former: (target: string) => `Ältere Stände in ${target}. Die App entfernt dort nichts mehr.`,
    whereAndHowLong: whereAndHowLongText,
    /** Beside the row of a folder that ticks no target, while targets are set up: why it cannot be backed up. */
    noTargetTickedItem: `Dieser Ordner hat kein Ziel angehakt. Wähle \u201e${whereAndHowLongText}\u201c.`,
    /** The same beside a container or a VM. */
    noTargetTickedUnit: `Kein Ziel angehakt. Wähle \u201e${whereAndHowLongText}\u201c.`,
    nextBackupWith: (when: string, target: string) => `${when} · ${target}`,
    /** Etappe 9 (E9-4): the due kinds do not cover every kind with entries in the target. */
    nextBackupWithAreas: (when: string, target: string, areas: string[]) => `${when} · ${target} (${joinNames(areas)})`,
    /** The dialog \u201e<Ordner>: wohin und wie lange\u201c. */
    folderDialog: {
      title: (item: string) => `${item}: wohin und wie lange`,
      targets: 'Ziele',
      retention: 'Aufbewahrung',
      sameAsTarget: 'Wie das Ziel',
      own: 'Eigene',
      targetNumbers: (parts: string) => parts,
      allTargets: (item: string) => `Gilt in allen Zielen von ${item}.`,
      sundayHint: (target: string, adverb: string, n: number, plural: string) =>
        `Im Ziel \u201e${target}\u201c, das nur ${adverb} sichert, heißt \u201e${n} tägliche\u201c: die letzten ${n} ${plural}.`,
      everyDaysHint: (target: string, days: number, n: number) =>
        `Im Ziel \u201e${target}\u201c, das alle ${days} Tage sichert, heißt \u201e${n} tägliche\u201c: die letzten ${n} Backups, also etwa ${days * n} Tage.`,
      atLeastOne: 'Wähle mindestens ein Ziel.',
      confirmDropped: (item: string, target: string) =>
        `${item} hat Stände in ${target}. Sie bleiben dort, und du kannst sie weiter zurückholen. Die App entfernt dort keine alten Stände mehr.`,
      /** `measured`: the speed is the one last measured at the target, not its limit. */
      confirmUpload: (size: string, target: string, speed: string, duration: string, measured: boolean) =>
        `Das erste Backup lädt bis zu ${size} zu ${target} hoch. Bei ${measured ? 'etwa' : 'höchstens'} ${speed} dauert das ${duration} am Stück. Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.`,
      /** Without a limit or a measurement, or without the size of the folder: no duration. */
      confirmUploadSize: (size: string, target: string) => `Das erste Backup lädt bis zu ${size} zu ${target} hoch.`,
      /** `picked`: how many of the subfolders are picked, when some are deselected; null for the whole folder. */
      confirmUploadNoSize: (target: string, picked: { selected: number; total: number } | null) =>
        picked === null
          ? `Das erste Backup lädt den ganzen Ordner zu ${target} hoch.`
          : `Das erste Backup lädt ${picked.selected} von ${picked.total} Unterordnern und die Dateien direkt im Ordner zu ${target} hoch.`,
      confirmUploadUnknown: 'Wie lange es dauert, hängt an deiner Leitung. Die Übersicht zeigt es, sobald es läuft.',
      confirmUploadOthers: 'Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.',
      firstBackupWhen: 'Das erste Backup kommt mit dem nächsten Lauf des Ziels oder mit \u201eJetzt sichern\u201c.',
      confirmSmaller: (targets: string, item: string) =>
        `Beim nächsten Backup in ${targets} entfernt die App ältere Stände von ${item}, die nach den neuen Zahlen nicht mehr bleiben. Das können viele auf einmal sein. Den Platz gibt das Aufräumen frei.`,
      /** The target of the list was removed meanwhile. */
      targetGone: 'Ein gewähltes Ziel gibt es nicht mehr. Prüf die Haken und speichere noch einmal.',
    },
  },
  /** The part „Zeitplan" of a form; the dialogs of the settings use it. */
  scheduleFields: {
    groupLabel: 'Zeitplan',
    kinds: { manual: 'Nur von Hand', daily: 'Täglich', weekdays: 'An bestimmten Wochentagen', everyDays: 'Alle paar Tage', monthly: 'Monatlich' },
    time: 'Uhrzeit',
    timeHint: 'Es gilt die Uhrzeit des Servers.',
    manualHint: 'Gesichert wird nur, wenn du \u201eJetzt sichern\u201c wählst.',
    /** Monday first. */
    weekdays: ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'],
    day: 'Tag im Monat',
    dayHint: 'Hat ein Monat diesen Tag nicht, läuft das Backup an seinem letzten Tag.',
    everyDaysBefore: 'Alle',
    everyDaysMiddle: 'Tage um',
    everyDaysAfter: '.',
    /** For the screen reader. */
    daysLabel: 'Anzahl der Tage',
    /** `when`: „heute 22:00" or „morgen 02:00" (t.time.today, t.time.tomorrow). */
    firstTime: (when: string) => `Das erste Mal: ${when}.`,
    errors: {
      noWeekday: 'Wähle mindestens einen Wochentag.',
      time: 'Gib eine Uhrzeit ein.',
      day: 'Der Tag muss zwischen 1 und 31 liegen.',
      days: 'Bitte eine ganze Zahl von 2 bis 30 eintragen.',
    },
  },
  /** The part „Aufbewahrung" of a form. */
  retentionFields: {
    /** At most this many of each kind: while a kind is not full yet, the oldest state takes one of its free places. */
    intro:
      'Von jedem Ordner bleiben bis zu so viele Stände erhalten. Die übrigen entfernt die App nach jedem Backup, das in Ordnung war. Von einem ausgeschalteten Ordner entfernt sie nichts.',
    /** The sentence for the parts of Docker and VMs of a target (the entries are containers and VMs, not folders). */
    introDocker:
      'Von jedem Container bleiben bis zu so viele Stände erhalten. Die übrigen entfernt die App nach jedem Backup, das in Ordnung war. Von einem ausgeschalteten Container entfernt sie nichts.',
    introVms:
      'Von jeder VM bleiben bis zu so viele Stände erhalten. Die übrigen entfernt die App nach jedem Backup, das in Ordnung war. Von einer ausgeschalteten VM entfernt sie nichts.',
    daily: 'Tägliche Stände',
    weekly: 'Wöchentliche Stände',
    monthly: 'Monatliche Stände',
    example:
      'Beispiel: 7 tägliche Stände heißt, von den letzten 7 Tagen mit einem Backup bleibt jeweils der letzte Stand.',
    spaceHint:
      'Den Speicherplatz entfernter Stände gibt das Aufräumen frei. Die App räumt von selbst auf, wenn das letzte Aufräumen etwa eine Woche her ist: ein Ziel im Haus nach einem Backup, ein Ziel über das Internet in seinem eigenen geplanten Backup. Unter \u201eEinstellungen\u201c kannst du ein Ziel auch sofort aufräumen.',
    errors: {
      numbers: 'Trag ganze Zahlen von 0 bis 999 ein.',
      allZero: 'Mindestens eine der drei Zahlen muss größer als 0 sein.',
    },
  },
  /** The rhythm of a schedule in few words (formatRhythm). */
  rhythm: {
    /** Monday first. */
    weekdays: ['montags', 'dienstags', 'mittwochs', 'donnerstags', 'freitags', 'samstags', 'sonntags'],
    daily: (time: string) => `täglich ${time}`,
    /** `days`: the names from `weekdays`, joined with ", ". */
    weekdaysAt: (days: string, time: string) => `${days} ${time}`,
    everyDays: (days: number, time: string) => `alle ${days} Tage um ${time}`,
    monthly: (day: number, time: string) => `monatlich am ${day}. um ${time}`,
    manual: 'nur von Hand',
  },
  /** The page „Wiederherstellen“ of the app (21.12.2026): its tabs and the tab „Docker“. Not under `restore`: the program for the PC takes those texts over whole (program/host.ts), and these sentences speak of the app. */
  restorePage: {
    /** The tabs of the page (21.12.2026): folders, containers and VMs each on their own. */
    tabs: { label: 'Was du wiederherstellst', folders: 'Ordner', docker: 'Docker', vms: 'VMs' },
    /** The tab „Docker“: several containers in one go, „nur Docker“ or „Docker mit appdata“. */
    containers: {
      lead: 'Hake an, was zurückkommen soll. Danach wählst du, ob nur die Unraid-Vorlage zurückkommt oder auch die Daten.',
      none: 'Die App sichert noch keinen Container.',
      selectAll: 'Alle auswählen',
      selected: (count: number) => `${count} ausgewählt`,
      fromLabel: (name: string) => `Ziel für ${name}`,
      lastBackup: (when: string) => `letztes Backup ${when}`,
      noBackup: 'noch kein Backup',
      files: 'Dateien \u2026',
      filesOf: (name: string) => `Einzelne Dateien von ${name} \u2026`,
      submit: 'Ausgewählte zurückspielen \u2026',
      formerLink: 'Dateien eines entfernten Containers \u2026',
      back: 'Zurück zu allen Containern',
      dialog: {
        title: (count: number) => (count === 1 ? 'Container zurückspielen' : `${count} Container zurückspielen`),
        question: 'Was soll zurückkommen?',
        full: 'Docker mit appdata',
        fullText:
          'Die gesicherten Daten kommen an ihren Platz zurück, dazu die Unraid-Vorlage, wo sie fehlt. Was heute dort liegt, benennt die App um; es bleibt als Sicherheitskopie daneben liegen.',
        template: 'Nur Docker',
        templateText: 'Nur die Unraid-Vorlage kommt zurück, wo sie fehlt. Die App hält keinen Container an und ändert nichts an den Daten.',
        next: 'Weiter',
        back: 'Zurück',
        checking: (done: number, count: number) => `Die App prüft ${done} von ${count} \u2026`,
        stateLabel: (name: string) => `Stand von ${name}`,
        noState: 'In diesem Ziel liegt kein Stand. Wird ausgelassen.',
        templateLine: 'Die Vorlage aus diesem Stand kommt zurück, wenn sie fehlt.',
        paths: (count: number, size: string) => (count === 1 ? `1 Pfad, ${size}` : `${count} Pfade, ${size}`),
        running: 'Läuft: wird angehalten und danach wieder gestartet.',
        stopped: 'Ist aus und bleibt aus.',
        gone: 'Gibt es in Docker nicht mehr: Du legst ihn danach in Unraid neu an.',
        group: (names: string) => `Mit ihm halten an: ${names}.`,
        noPaths: 'In diesem Stand liegen keine Daten. Nur die Vorlage kommt zurück, wenn sie fehlt.',
        short: 'Zu wenig Platz, um das Heutige als Sicherheitskopie zu behalten. Wird ausgelassen.',
        shortHint: 'Ohne Sicherheitskopie geht es nur einzeln: „Dateien \u2026“ beim Container, dann „Ganzen Container zurückspielen \u2026“.',
        skipped: 'Wird ausgelassen.',
        confirm: (count: number) =>
          count === 1
            ? 'Ich will diesen Container zurückspielen. Was heute an seinen Plätzen liegt, wird umbenannt und nicht gelöscht.'
            : `Ich will diese ${count} Container zurückspielen. Was heute an ihren Plätzen liegt, wird umbenannt und nicht gelöscht.`,
        submitFull: (count: number) => (count === 1 ? 'Container zurückspielen' : `${count} Container zurückspielen`),
        submitTemplate: (count: number) => (count === 1 ? 'Vorlage zurückholen' : `${count} Vorlagen zurückholen`),
        nothingLeft: 'Keiner der ausgewählten Container lässt sich so zurückspielen.',
        sending: (done: number, count: number) => `Die App reiht ${done} von ${count} ein \u2026`,
        queued: 'Eingereiht.',
        done: (count: number) =>
          count === 1
            ? 'Der Lauf ist eingereiht. Unter „Protokoll“ siehst du, wie weit er ist.'
            : `${count} Läufe sind eingereiht. Die App arbeitet sie nacheinander ab; unter „Protokoll“ siehst du, wie weit sie ist.`,
        unraidNext:
          'Einen Container, den es in Docker nicht mehr gibt, legst du danach in Unraid neu an: „Apps“, „Previous Apps“. Dort lassen sich mehrere anhaken und in einem Zug installieren.',
      },
    },
  },
  restore: {
    title: 'Wiederherstellen', what: 'Was', from: 'Von', state: 'Stand', former: 'Entfernte Einträge \u2026', formerTarget: 'In welchem Ziel?',
    /** An option among the removed folders: the name as in the state, and where the folder was. */
    formerOption: (name: string, path: string) => `${name} · früher ${path}`,
    /** The target named for the removed folders holds states of none. */
    noFormer: 'In diesem Ziel liegen keine Stände entfernter Einträge.',
    /** The label of the list of removed entries (folders and containers). */
    formerEntry: 'Eintrag',
    stateInfo: (size: string, added: string, n: number, target: string) =>
      n === 1 ? `${size} · ${added} neu dazu · der einzige Stand in ${target}` : `${size} · ${added} neu dazu · einer von ${n} Ständen in ${target}`,
    /** `when` from formatStateTime(…, 'list'). */
    stateLabel: (when: string, size: string) => `${when} · ${size}`,
    noStates: 'Davon gibt es in diesem Ziel noch keinen Stand.',
    noTargets: 'Davon gibt es noch kein Backup.',
    unreachable: (target: string) => `${target} ist gerade nicht erreichbar. Die Stände dort zeigt die App, sobald das Ziel wieder erreichbar ist. Wähle so lange ein anderes Ziel.`,
    /** target_busy: a clean-up or a deletion works at the target, or another read holds its only place. */
    busy: (target: string) =>
      `In ${target} läuft gerade ein anderer Zugriff (etwa ein Herunterladen), ein Aufräumen oder ein Löschen. Versuch es noch einmal, wenn das fertig ist.`,
    /** target_timed_out, and a read of the target that ran out of time: built as `unreachable`. */
    timedOut: (target: string) => `${target} hat nicht rechtzeitig geantwortet. Versuch es gleich noch einmal.`,
    /** target_unreachable inside a dialog: the states lie on the page behind it. */
    unreachableLater: (target: string) => `${target} ist gerade nicht erreichbar. Versuch es später noch einmal.`,
    /** A reload of the states failed while a list is shown: the list stays, and the cause follows. */
    statesStale: 'Die Liste der Stände ließ sich nicht neu laden. Sie zeigt den Stand von vorhin.',
    /** The state the owner chose is no longer in the reloaded list: nothing of it is shown until he chooses. */
    stateGone: 'Den gewählten Stand gibt es nicht mehr. Wähle einen anderen Stand.',
    /** Beside the locked „Stände löschen …" while the stale list is shown: the dialog would read no states. */
    deleteStatesStale: 'Stände löschen geht erst, wenn die Liste neu geladen ist.',
    opening: (target: string) => `${target} wird geöffnet \u2026 Beim ersten Mal lädt die App das Verzeichnis deiner Backups, das kann ein paar Minuten dauern.`,
    openingHere: 'Lädt \u2026',
    search: 'Suchen in diesem Stand',
    /** The folder in quotation marks after a fixed noun (F-m22); `when` from formatStateTime(…, 'full'). */
    searchHits: (n: number, item: string, when: string) =>
      n === 0
        ? `Keine Treffer in \u201e${item}\u201c, Stand vom ${when}`
        : n === 1
          ? `1 Treffer in \u201e${item}\u201c, Stand vom ${when}`
          : `${n} Treffer in \u201e${item}\u201c, Stand vom ${when}`,
    searchTooMany: 'Mehr als 500 Treffer. Such genauer.',
    selectAll: 'Alles auswählen', folder: 'Ordner', link: 'Verknüpfung', changed: (date: string) => `geändert ${date}`,
    more: 'Weitere 500 zeigen', tooMany: 'Dieser Ordner hat sehr viele Einträge. Die Liste zeigt die ersten 20 000; nutze die Suche.',
    /** Beside an entry whose name holds a control character: the server takes no such path alone. */
    unpickable: 'Diesen Namen kann die App nicht einzeln zurückholen, nur mit dem Ordner darüber.',
    picked: (n: number) => `${n} ausgewählt`,
    /** Beside „Alles auswählen" while more entries of the folder can be loaded. */
    pickedOf: (n: number, total: number) => `${n} von ${total} ausgewählt`,
    download: 'Herunterladen', downloadOne: 'Herunterladen geht für genau eine Datei oder einen Ordner.',
    toFolder: 'In einen anderen Ordner \u2026', toOriginal: 'An den alten Platz \u2026', deleteStates: 'Stände löschen \u2026',
    pathsTooMany: 'Wähle höchstens 1000 Einträge oder den Ordner darüber.',
    /** What is picked, for the dialogs. */
    selection: (files: number, folders: number) =>
      [files === 1 ? '1 Datei' : files > 1 ? `${files} Dateien` : '', folders === 1 ? '1 Ordner' : folders > 1 ? `${folders} Ordner` : '']
        .filter(Boolean)
        .join(' und '),
    everything: 'Alles',
    newFolder: {
      title: 'In einen anderen Ordner', submit: 'Zurückholen',
      /** `name` as the browser works it out: the server names it in its own time zone, and adds ` 2` to a name that exists. */
      text: (name: string) =>
        `Wähle einen Ordner. Die App legt darin einen neuen Ordner an, benannt nach dem Ordner und dem Stand, etwa \u201e${name}\u201c, und holt alles dort hinein. Wie er genau heißt, steht danach im Protokoll.`,
      insideBackedUp: (folder: string) => `Dieser Ordner liegt im gesicherten Ordner \u201e${folder}\u201c. Die zurückgeholte Kopie kommt beim nächsten Backup mit.`,
      /** The name of the new folder as the server makes it; `stamp` from formatFolderStamp. */
      name: (item: string, stamp: string) => `${item} (Stand ${stamp})`,
    },
    original: {
      title: 'Zurück an den alten Platz', submit: 'Zurückholen', reload: 'Vorschau neu laden',
      what: (selection: string, item: string, when: string) => `${selection} aus \u201e${item}\u201c, Stand vom ${when}`,
      where: (place: string) => `nach ${place}, alles an seinen Platz darin.`,
      looked: 'Die App hat nachgesehen, was dort schon liegt:',
      missing: (n: number) => (n === 0 ? 'Keine fehlt dort.' : n === 1 ? '1 Datei fehlt dort und kommt zurück.' : `${n} Dateien fehlen dort und kommen zurück.`),
      other: (n: number) =>
        n === 0 ? 'Keine gibt es dort in einer anderen Fassung.' : n === 1 ? '1 Datei gibt es dort in einer anderen Fassung:' : `${n} Dateien gibt es dort in einer anderen Fassung:`,
      otherRow: (size: string, when: string) => `dort: ${size}, geändert ${when}`,
      otherMore: (n: number) => `und ${n} weitere`,
      same: (n: number) => (n === 0 ? 'Keine ist schon genau so da.' : n === 1 ? '1 Datei ist schon genau so da.' : `${n} Dateien sind schon genau so da.`),
      question: 'Was soll mit Dateien passieren, die es dort schon gibt?',
      keep: 'Behalten. Nur Fehlendes zurückholen.',
      replace: (day: string) => `Durch die Fassung vom ${day} ersetzen. Die jetzige Fassung ist danach weg, außer sie steckt in einem späteren Stand.`,
      nothingDeleted: 'Gelöscht wird nichts: Dateien, die es im Stand nicht gab, bleiben liegen.',
      unsure: 'Bist du unsicher, hol es lieber in einen anderen Ordner.',
      /** Under the choice, only with „Ersetzen". */
      replaceExact: 'Ersetzt wird genau, was hier steht. Hat sich dort bis zum Start etwas geändert, ersetzt die App nichts und sagt es dir.',
      /**
       * One per path left out (Q2, I3), already in the dialog: a link or a change of kind at the path, on the way to it or
       * anywhere in it.
       */
      skipped: (path: string) =>
        `${path} lässt die App aus: Dort, auf dem Weg dorthin oder darin liegt eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hake einzelne Dateien daraus an oder hol es in einen anderen Ordner.`,
      previewFailed: 'Die App konnte nicht nachsehen, was dort liegt. \u201eErsetzen\u201c gibt es deshalb nicht. Kann sie es auch beim Zurückholen nicht, holt sie nichts zurück und sagt es im Protokoll; dann hilft \u201eIn einen anderen Ordner\u201c.',
      tooManyToReplace: 'Dort gibt es zu viele andere Fassungen, um sie einzeln zu prüfen. Die App holt nur Fehlendes zurück.',
      placeMissing: (place: string) => `Den Ordner ${place} gibt es nicht mehr. Die App legt ihn neu an, mit Besitzer und Rechten des Ordners darüber.`,
    },
    /** The folder in quotation marks after a fixed noun (F-m22). */
    running: (item: string, target: string, percent: string) => `Wiederherstellen läuft: \u201e${item}\u201c${target === '' ? '' : ` aus ${target}`}, ${percent}`,
    /** As `running`, while restic has not yet told how far it is. */
    runningNoPercent: (item: string, target: string) => `Wiederherstellen läuft: \u201e${item}\u201c${target === '' ? '' : ` aus ${target}`}`,
    waiting: 'Wartet, bis die Arbeit davor fertig ist.',
    done: (files: number, place: string, kept: number) =>
      `Fertig: ${files === 1 ? '1 Datei' : `${files} Dateien`} nach ${place} zurückgeholt${kept === 0 ? '.' : `, ${kept} behalten.`}`,
    doneWarning: (n: number) =>
      n === 1
        ? 'Fertig mit Warnung: 1 Datei ließ sich nicht schreiben. Das Protokoll nennt sie.'
        : `Fertig mit Warnung: ${n} Dateien ließen sich nicht schreiben. Das Protokoll nennt sie.`,
    /** restore_incomplete: the numbers of that step; never „geprüft", restic did not check such a restore. */
    doneIncomplete: (files: number, place: string, kept: number, failed: number) =>
      `Fertig mit Warnung: ${files === 1 ? '1 Datei' : `${files} Dateien`} nach ${place} zurückgeholt${kept === 0 ? '' : `, ${kept} behalten`}. ${
        failed === 1 ? '1 Datei ließ sich nicht schreiben' : `${failed} Dateien ließen sich nicht schreiben`
      }. Das Protokoll nennt sie.`,
    cancelledOriginal:
      'Abgebrochen. Was schon zurückgeholt war, liegt dort. Die Datei, an der die App gerade schrieb, kann unvollständig sein: Hol sie noch einmal zurück und wähle dabei \u201eErsetzen\u201c.',
    cancelledFolder:
      'Abgebrochen. Was schon zurückgeholt war, liegt dort. Die Datei, an der die App gerade schrieb, kann unvollständig sein: Hol sie noch einmal zurück.',
    failed: 'Das Zurückholen hat nicht geklappt. Das Protokoll sagt, warum.',
    /** The result on the page from the steps of the run (Teil 1, „Während es läuft und danach"). */
    previewChanged: 'Seit der Vorschau hat sich dort etwas geändert. Die App hat nichts ersetzt. Öffne \u201aAn den alten Platz\u2018 noch einmal.',
    /** As the dialog's `original.skipped` (I3). */
    pathSkipped: (path: string) =>
      `${path} lässt die App aus: Dort, auf dem Weg dorthin oder darin liegt eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hake einzelne Dateien daraus an oder hol es in einen anderen Ordner.`,
    /** restore_path_skipped with `count`: the paths left out beyond those named one by one. */
    pathsSkippedMore: (n: number) =>
      n === 1
        ? '1 weiteren Eintrag lässt die App aus: Dort, auf dem Weg dorthin oder darin liegt eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hake einzelne Dateien daraus an oder hol ihn in einen anderen Ordner.'
        : `${n} weitere Einträge lässt die App aus: Dort, auf dem Weg dorthin oder darin liegt jeweils eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hake einzelne Dateien daraus an oder hol sie in einen anderen Ordner.`,
    /** restore_path_skipped with why 'case' (only the program, on Windows and macOS). */
    pathSkippedCase: (path: string) =>
      `${path} ist nicht zurückgeholt: Im selben Ordner gibt es einen Namen, der sich nur in Groß- und Kleinschreibung davon unterscheidet, und dieser Rechner hält beide für dasselbe. Wähle diesen Eintrag allein und hol ihn in einen anderen Ordner.`,
    /** restore_path_skipped with why 'name' (only the program, on Windows). */
    pathSkippedNameFile: (path: string) =>
      `${path} ist nicht zurückgeholt: In diesem Pfad steht ein Name, den Windows nicht oder nicht eindeutig anlegen kann. Lade die Datei einzeln herunter; der Browser gibt ihr einen erlaubten Namen.`,
    pathSkippedNameFolder: (path: string) =>
      `${path} ist nicht zurückgeholt: In diesem Pfad steht ein Name, den Windows nicht oder nicht eindeutig anlegen kann. Lade den Ordner herunter und entpacke ihn im Explorer: Im ZIP trägt jeder solche Name einen, den Windows nimmt, und die Datei \u201eGeänderte Namen.txt\u201c darin nennt die Änderungen.`,
    /** restore_path_skipped with why 'too_many'. */
    pathSkippedTooMany: (path: string, first: string) =>
      `${path} ist nicht zurückgeholt, weil darin ${first} liegt: Diesen Namen kann dieser Rechner nicht oder nicht eindeutig anlegen, und alles andere darin einzeln zurückzuholen wären zu viele Einträge. Wähle kleinere Ordner oder einzelne Dateien daraus.`,
    everythingSkippedTooMany: (first: string) =>
      `Nichts ist zurückgeholt, weil darin ${first} liegt: Diesen Namen kann dieser Rechner nicht oder nicht eindeutig anlegen, und alles andere einzeln zurückzuholen wären zu viele Einträge. Wähle Unterordner oder einzelne Dateien.`,
    /**
     * restore_path_skipped with why 'too_large' (only the program, on Windows and macOS: NARROW_ENTRIES_MAX, counted over
     * all chosen folders of one restore together, so a folder may fall out that alone would fit).
     */
    pathSkippedTooLarge: (path: string) =>
      `${path} ist nicht zurückgeholt: Das sind mehr Einträge, als das Programm auf diesem PC vor einem Zurückholen prüfen kann. Hol weniger auf einmal zurück, oder wähle Unterordner daraus.`,
    everythingSkippedTooLarge:
      'Nichts ist zurückgeholt: Der Ordner hat mehr Einträge, als das Programm auf diesem PC vor dem Zurückholen prüfen kann. Wähle Unterordner und hol sie einzeln zurück.',
    /** restore_path_skipped with `count` and why 'case', 'name', 'too_many' or 'too_large'. */
    pathsSkippedReasonMore: (n: number) =>
      n === 1 ? '1 weiterer Eintrag ist aus einem dieser Gründe nicht zurückgeholt.' : `${n} weitere Einträge sind aus einem dieser Gründe nicht zurückgeholt.`,
    /** Two folders of the list with the same name (the program and the app). */
    folderOption: (name: string, path: string) => `${name} · ${path}`,
    verifyFailed: 'Die Prüfung nach dem Zurückholen hat Abweichungen gefunden. Hol es noch einmal zurück.',
    folderExists: 'Die App fand keinen freien Namen für den neuen Ordner. Wähle einen anderen Ordner.',
    log: 'Protokoll',
    /** VMs (Etappe 5, Design 9): the page „Wiederherstellen“ for a VM. */
    vm: {
      label: (name: string) => `${name} (VM)`,
      /** The lines of the top level of a state beside the disk files. */
      roots: { description: 'Beschreibung', nvram: 'Start-Einstellungen (NVRAM)', tpm: 'TPM-Zustand' },
      secretsNote: 'Die Beschreibung kann das VNC-Kennwort enthalten, NVRAM und TPM-Zustand Schlüssel deiner VM. Heb sie gut auf.',
      /** At a disk file: it can only be fetched into another folder. */
      diskOnlyOther: 'Eine Plattendatei holt die App nur in einen anderen Ordner, ohne leere Teile.',
      wholeButton: 'Ganze VM zurückspielen \u2026',
    },
    /** VMs (Etappe 5, Design 9): the dialog „Ganze VM zurückspielen“. */
    vmWhole: {
      checking: 'Die App prüft den Stand \u2026',
      /** The title of the dialog. */
      title: (name: string) => `${name} ganz zurückspielen`,
      /** While the order is sent: the server checks everything again before it queues the run. */
      sending: 'Die App prüft alles noch einmal und startet dann. Das kann einige Minuten dauern. Solange sie prüft, hält „Abbrechen“ es noch auf.',
      /** A disk file in the list of files of the lead; `allocated` is how much of it is occupied. */
      file: (file: string, size: string, allocated: string) => `${file} (${size}, davon ${allocated} belegt)`,
      /** As `file` when the occupied size is not known. */
      fileNoAllocation: (file: string, size: string) => `${file} (${size})`,
      /** The VM runs; `files`: the files, joined as a list; `stateTime` as the page words it (formatStateTime). */
      lead: (name: string, minutes: number, stateTime: string, files: string) =>
        `Die App fährt ${name} herunter (höchstens ${minutesOf(minutes)}, danach schaltet sie sie hart aus) und spielt den Stand vom ${stateTime} zurück: ${files}.`,
      /** The VM is off. */
      leadOff: (name: string, stateTime: string, files: string) => `Die App spielt den Stand vom ${stateTime} von ${name} zurück: ${files}.`,
      /** The VM is gone from Unraid. */
      leadGone: (name: string, stateTime: string, files: string) =>
        `${name} gibt es in Unraid nicht mehr. Die App legt sie aus dem Stand vom ${stateTime} neu an: ${files}.`,
      /** The names of the small files in the list of files. */
      smallFiles: { nvram: 'Start-Einstellungen', tpm: 'TPM-Zustand' },
      /** In bold. */
      replaced: (name: string) => `Die jetzigen Platten von ${name} werden dabei ersetzt. Es bleibt keine Kopie von ihnen.`,
      beside: (name: string) =>
        `Die App schreibt die Platten zuerst neben die alten und ersetzt sie erst, wenn alles da ist; bricht etwas vorher ab, bleibt ${name}, wie es war.`,
      deleteFirst: (name: string) =>
        `Der Platz reicht nicht, um die Platten erst daneben zu schreiben. Die App kann die jetzigen Platten zuerst löschen. Dann gibt es eine Zeit, in der ${name} keine ganze Platte hat: Bricht das Zurückspielen in dieser Zeit ab, bleibt ${name} aus, bis du es noch einmal versuchst.`,
      deleteFirstTick: (name: string) => `Ich weiß, dass ${name} ohne Platten bleibt, wenn das Zurückspielen abbricht.`,
      tick: (name: string) => `Ich weiß, dass die jetzigen Platten von ${name} ersetzt werden.`,
      confirmName: (name: string) => `Gib zur Bestätigung den Namen der VM ein: ${name}`,
      startAfter: (name: string) => `${name} danach starten`,
      managedSave: (name: string) => `${name} hat einen gespeicherten Arbeitsspeicher; er wird verworfen.`,
      descriptionRestored:
        'Die Einstellungen der VM kommen aus dem Stand; was du seitdem in Unraid an ihr geändert hast, ist danach weg.',
      missingIso: (file: string) => `${file} fehlt; nimm sie in Unraid heraus, sonst startet die VM nicht.`,
      spaceUnknown: 'Wie viel Platz dort frei ist, weiß die App nicht.',
      notPromised:
        'Die App verspricht nicht: dass eine neu angelegte VM nach einem Update von Unraid startet (Unraids VM-Editor repariert das mit „Aktualisieren“), durchgereichte Geräte und Laufwerke, Unraids Liste der Snapshots und ISO-Dateien.',
      button: 'Zurückspielen',
      started: 'Läuft. Den Fortgang siehst du oben und im Protokoll.',
      /** Why the check refuses (VmWholeRefusal.reason); no button then. */
      refused: {
        no_manifest: 'Dieser Stand enthält keine Angaben zum Zurückspielen.',
        libvirt: 'Die App kann die VM-Verwaltung gerade nicht erreichen. Unter „VMs“ steht, was fehlt.',
        /** `name`: the name of the other VM that has it today. */
        name_taken: (name: string) => `Es gibt schon eine andere VM namens ${name}. Benenne sie in Unraid um.`,
        has_snapshots: (name: string) =>
          `${name} hat in Unraid heute Snapshots. Entferne sie zuerst in Unraid; sonst passten Unraids Snapshots nicht mehr zu den Platten.`,
        used_by_other: (path: string, other: string) => `${path} benutzt heute die VM ${other}. Die App ersetzt keine Datei einer anderen VM.`,
        place_ambiguous: (path: string) =>
          `${path} liegt heute auf zwei Laufwerken. Die App weiß nicht, welche Datei die richtige ist, und spielt nicht zurück.`,
        /** Also a file on no drive the app knows (no_drive) and a place outside the fence of the libvirt places (A10, A11). */
        place: (path: string) =>
          `${path}: An diesen Ort spielt die App nicht zurück. Er ist heute eine Verknüpfung, liegt hinter einer, auf keinem Laufwerk, das die App kennt, oder außerhalb der Orte, die sie über Unraids VM-Verwaltung beschreibt.`,
        no_space: (needed: string, free: string) => `Es fehlt Platz: nötig sind ${needed}, frei sind ${free}. Die App spielt nicht zurück.`,
        paused: (name: string) => `${name} ist pausiert oder schläft. Setze sie in Unraid fort oder schalte sie aus, dann geht es.`,
        busy: 'Für diese VM wartet oder läuft schon ein Zurückspielen.',
        crashed: (name: string) => `${name} ist abgestürzt. Schalte sie in Unraid aus und prüfe dann noch einmal.`,
      },
    },
  },
  /** Docker-Container (Etappe 4); the sentences of Design 8, word for word, the others from P14. */
  docker: {
    /** The box at the top of the area Docker, for each state of the access but `ok`. */
    access: {
      no_socket:
        'Die App kann Docker nicht erreichen: In ihrem Container fehlt die Einbindung „Docker“ (/var/run/docker.sock). So fügst du sie hinzu: In Unraid auf „Docker“, auf das Symbol dieser App, „Bearbeiten“. Ganz unten den Link zum Hinzufügen eines weiteren Pfads wählen (auf Englisch „Add another Path, Port, Variable, Label or Device“), als Art „Pfad“, Name „Docker“, Pfad im Container und auf dem Server je /var/run/docker.sock, dann „Hinzufügen“ und „Anwenden“. Deine Ordner sichert die App weiter wie bisher.',
      no_access:
        'Docker lässt die App nicht zu. Die App muss als root laufen: Steht in ihrer Vorlage unter „Extra Parameters“ ein anderer Benutzer (--user), nimm ihn heraus.',
      unreachable: 'Docker antwortet gerade nicht. Die App versucht es gleich wieder. Solange werden keine Container gesichert.',
      too_old: (version: string) =>
        `Docker auf deinem Server ist zu alt für die App (Schnittstelle ${version}, nötig ist mindestens 1.41). Aktualisiere Unraid.`,
      api_unsupported: 'Docker auf deinem Server ist neuer, als diese Version der App kennt. Aktualisiere die App.',
      own_unknown:
        'Die App findet ihren eigenen Container nicht unter deinen Containern. Damit sie sich nie selbst anhält, sichert sie so lange keine Container. Im Log des Containers steht mehr.',
    },
    templatesMissing:
      'Die App sieht die Unraid-Vorlagen nicht: In ihrem Container fehlt die Einbindung „Unraid-Vorlagen“ (/boot/config/plugins/dockerMan/templates-user). Container sichert sie trotzdem, aber ohne ihre Vorlage; einen gelöschten Container legst du dann nicht mit zwei Klicks neu an. Hinzufügen wie oben: Art „Pfad“, Name „Unraid-Vorlagen“, beide Pfade /boot/config/plugins/dockerMan/templates-user, Zugriff „Lesen/Schreiben“.',
    /** The grey hints under the box of the status. */
    hints: {
      intro:
        'Die App kann jetzt auch Docker-Container sichern. Unter „Docker“ stehen alle Container deines Servers, ausgeschaltet. Schalte ein, was gesichert werden soll.',
      newNames: (names: string[]) => `Neu in Docker: ${names.join(', ')}. Schalte unter „Docker“ ein, was gesichert werden soll.`,
      /** 4c. */
      suggestions: (n: number) =>
        n === 1 ? '1 Vorschlag für eine Abhängigkeit unter Docker.' : `${n} Vorschläge für Abhängigkeiten unter Docker.`,
      hide: 'Ausblenden',
      look: 'Ansehen',
    },
    /** A container whose first target is over the internet is stopped for the whole upload (Etappe 16). */
    uploadStop: {
      /** In the opened row. */
      row: (name: string, target: string) =>
        `${name} steht bei jedem Backup, bis das Hochladen zu ${target} fertig ist. Hake zusätzlich ein Ziel im Haus an (Server-Platte, NAS oder USB): Dann steht ${name} nur, bis er dort gesichert ist, und hochgeladen wird danach, während er wieder läuft.`,
      choose: 'Ziele wählen',
      /** No target in the house exists: the sentence is built of these three, the middle one a link. */
      noHouseBefore: 'Ein Ziel im Haus legst du unter ',
      noHouseLink: 'Einstellungen › Ziele',
      noHouseAfter: ' an.',
      /** At the top of the area. */
      area: (n: number) =>
        n === 1
          ? '1 Container steht bei jedem Backup, bis sein Hochladen fertig ist.'
          : `${n} Container stehen bei jedem Backup, bis ihr Hochladen fertig ist.`,
      areaTail: (n: number): string =>
        n === 1
          ? 'Mit einem Ziel im Haus als erstem Ziel steht er nur kurz.'
          : 'Mit einem Ziel im Haus als erstem Ziel stehen sie nur kurz.',
      changeMany: 'Ziele für mehrere ändern',
    },
    /** The row of a container. */
    row: {
      own: 'diese App',
      ownText: 'Wird nie angehalten. Ihre eigenen Einstellungen legt die App nach jedem Backup selbst in die Ziele.',
      isNew: 'neu',
      notBackedUp: 'nicht gesichert',
      waitingFirst: 'wartet auf das erste Backup',
      off: 'ist aus; wird ohne Anhalten gesichert und bleibt aus',
      paused: 'ist pausiert; die App sichert ihn erst, wenn er wieder läuft oder aus ist',
      startFailed: 'ließ sich nach dem Backup nicht starten',
      noPathTicked: 'Kein Pfad angehakt: Gesichert werden nur Vorlage und Beschreibung, ohne Anhalten.',
      noPathOk: 'Ist in Ordnung',
      noPathTickedOk: 'Kein Pfad angehakt, von dir bestätigt: Gesichert werden nur Vorlage und Beschreibung, ohne Anhalten.',
      noPathWarnAgain: 'Wieder warnen',
      gone:
        'Diesen Container gibt es in Docker nicht mehr. Seine Backups bleiben. Heißt er jetzt anders, schalte ihn unter dem neuen Namen ein und entferne diesen Eintrag.',
      goneHeading: 'Nicht mehr vorhanden',
      /** The title of the size before the first backup: why it is not known. */
      noSizeTitle: 'Die Größe kennt die App nach dem ersten Backup.',
      /** Behind the name: whether the container runs, as Docker tells it. */
      run: { running: 'läuft', stopped: 'gestoppt', paused: 'pausiert', restarting: 'startet neu' },
      nameWithKind: (name: string) => `${name} (Container)`,
      empty: 'Docker meldet keine Container.',
    },
    /** The opened row: what is backed up. */
    paths: {
      heading: 'Was gesichert wird',
      /** Why a path is not backed up; `readable` has none. */
      status: pathStatusTexts,
      targetInside: 'Ein Ziel darin wird ausgelassen.',
      stopWait: 'Wartezeit beim Anhalten',
      stopWaitHelp:
        'So lange wartet Docker, bis der Container sich selbst beendet hat; danach beendet Docker ihn hart, wie „Stoppen“ in Unraid.',
      stopWaitError: 'Bitte eine ganze Zahl von 5 bis 600 eintragen.',
    },
    /** The question before a target over the internet is ticked for a container without a state there (ED7, P23). */
    firstUpload: {
      text: (name: string, target: string, duration: string, size: string, limit: string) =>
        `Das erste Backup von ${name} zu ${target} hält ${name} ${duration} an (${size} bei höchstens ${limit}). Danach dauert es meist nur Minuten. Besser: ${name} zuerst auf ein Ziel im Haus sichern.`,
      /** The target has no upload limit: the estimate is made with 10 Mbit/s. */
      textNoLimit: (name: string, target: string, duration: string, size: string) =>
        `Das erste Backup von ${name} zu ${target} hält ${name} ${duration} an (${size}; wie schnell deine Leitung ist, weiß die App nicht, gerechnet ist mit 10 Mbit/s). Danach dauert es meist nur Minuten. Besser: ${name} zuerst auf ein Ziel im Haus sichern.`,
      textNoSize: (name: string, target: string) =>
        `Das erste Backup von ${name} zu ${target} hält ${name} an, und wie lange, weiß die App noch nicht. Danach dauert es meist nur Minuten. Pflicht ist ein Ziel im Haus nicht, aber besser: Dann steht ${name} nur, bis er dort gesichert ist, und hochgeladen wird danach, während er wieder läuft.`,
      confirm: 'Trotzdem anhaken',
      /** The same question after the switch „einschalten": nothing is ticked there. */
      confirmSwitch: 'Trotzdem einschalten',
      cancel: 'Abbrechen',
    },
    /** In „Wohin und wie lange“ of a container with two targets due at the same time (ED32). */
    /** 4c: what a container needs. */
    needs: {
      heading: 'Braucht',
      none: 'Nichts',
      help:
        'Braucht ein Container einen anderen, hält die App beim Backup beide zusammen an: erst den, der braucht, dann den anderen. Gestartet wird in umgekehrter Reihenfolge.',
      title: (name: string) => `Was braucht ${name}?`,
      /** The sentence of the error needs_circle, with the chain the server names. */
      circle: (chain: string[]) => `Das ergäbe einen Kreis: ${chain.join(' → ')}.`,
      change: 'ändern',
      save: 'Speichern',
      cancel: 'Abbrechen',
      /** After the name of a needed container that is switched off. */
      offNote: '(aus, wird nicht gesichert)',
      pick: 'Welche Container braucht er?',
      nobody: 'Es gibt keinen anderen Container.',
    },
    /** 4c: the dialog of the suggestions. */
    suggestions: {
      title: 'Vorschläge für Abhängigkeiten',
      /** „Nextcloud braucht wohl MariaDB: eine Einstellung nennt MariaDB (Variable MYSQL_HOST).“ */
      line: (view: SuggestionView) => `${view.name} braucht wohl ${view.needs}: ${suggestionReason(view)}.`,
      reason: suggestionReason,
      accept: 'Übernehmen',
      refuse: 'Stimmt nicht',
      none: 'Es gibt keine offenen Vorschläge.',
      /** docker_unreachable in this dialog (M3): the list of all containers could not be read, or not in time. */
      unreachable: 'Die App kann die Container gerade nicht lesen. Versuch es gleich noch einmal.',
      /** After the sentence of needs_circle under a line (I5): the way on. */
      circleHint: 'Wähle „Stimmt nicht“.',
    },
    /** 4d: „Ganzen Container zurückspielen“. */
    whole: {
      button: 'Ganzen Container zurückspielen …',
      title: (name: string) => `${name} ganz zurückspielen`,
      /**
       * What the app does with a running container; `when` from formatStateTime(…, 'full'). `aside`: a path of the check
       * is there today (M7 of the whole-branch review); without one nothing is laid aside, and the sentence does not say so.
       */
      intro: (name: string, when: string, aside: boolean) =>
        `Die App hält ${name} an${aside ? ', legt diese Ordner zur Seite und' : ' und'} spielt den Stand vom ${when} frisch zurück:`,
      /** The container is there but not running; `when` and `aside` as in `intro`. */
      introOff: (name: string, when: string, aside: boolean) =>
        `${name} ist aus. Die App ${aside ? 'legt diese Ordner zur Seite und ' : ''}spielt den Stand vom ${when} frisch zurück:`,
      /** The container is gone from Docker (`goneBefore` says so); `when` and `aside` as in `intro`. */
      introGone: (when: string, aside: boolean) =>
        `Die App ${aside ? 'legt diese Ordner zur Seite und ' : ''}spielt den Stand vom ${when} frisch zurück:`,
      /** One line per path of the state: `size` null when not known. */
      pathLine: (path: string, size: string, aside: string) => `${path} (${size}) wird zu ${aside}.`,
      /** A path that does not exist now is simply written back. */
      pathLineNew: (path: string, size: string) => `${path} (${size}) wird neu angelegt.`,
      nothingDeleted: 'Gelöscht wird nichts.',
      startsAgain: (name: string) => `Danach startet sie ${name} wieder.`,
      /** In place of `startsAgain` for a container that is not running. */
      staysOff: (name: string) => `${name} bleibt danach aus.`,
      /**
       * In place of `startsAgain` for a container gone from Docker. Neutral: it does not promise the template (the run
       * tells afterwards whether it came back, with the step's sentence).
       */
      goneBefore: (name: string) =>
        `${name} gibt es in Docker nicht mehr. Nach dem Zurückspielen legst du ihn in Unraid neu an: „Docker“, „Container hinzufügen“, bei „Vorlage“ my-${name} wählen, „Anwenden“. Unraid lädt dabei das Image neu. Fehlt die Vorlage dort, richte ihn unter „Apps“, „Previous Apps“ neu ein.`,
      image: (name: string, image: string) =>
        `Beim Backup hatte ${name} das Image ${image}; ob eine neuere Version mit den alten Daten zurechtkommt, kann die App nicht versprechen.`,
      groupStops: (name: string, group: string) => `Mit ${name} hält die App auch ${group} an und startet sie danach wieder.`,
      /** What the app does not promise (Design 10; M5 of the whole-branch review): always under what it does. */
      notPromised:
        'Zurück kommen nur die Pfade dieses Stands. Benannte Volumes, nicht angehakte Pfade und die Daten anderer Container, auch einer Datenbank, die er braucht, bleiben, wie sie heute sind.',
      noSpace: (path: string) => `Am Ort von ${path} ist nicht genug Platz frei (nötig: der Stand plus 10 %).`,
      spaceUnknown: (path: string) => `Wie viel Platz am Ort von ${path} frei ist, lässt sich nicht ermitteln.`,
      templateMissing: (name: string) =>
        `Die Unraid-Vorlage von ${name} fehlt heute; die App legt sie aus dem Stand wieder an.`,
      typeName: (name: string) => `Gib zur Bestätigung den Namen des Containers ein: ${name}`,
      nameLabel: 'Name des Containers',
      submit: 'Ganzen Container zurückspielen',
      noCopy: 'Ohne Sicherheitskopie zurückspielen',
      noCopyConfirm: (name: string) => `Ich weiß, dass die jetzigen Daten von ${name} dabei gelöscht werden.`,
      /** The container is gone from Docker: after the data and the template are back. */
      goneAfter: wholeGoneAfter,
      /** In the row of the container under Docker, after it. */
      setAside: (date: string, path: string, size: string) => `Zur Seite gelegt beim Zurückspielen am ${date}: ${path}, ${size}`,
      deleteAside: 'Löschen',
      deleteAsideConfirm: (name: string) => `Gib zur Bestätigung den Namen des Containers ein: ${name}`,
      /** M2: in the dialog of the deletion, above the field. */
      deleteFinal: 'Der Ordner wird endgültig gelöscht. Das lässt sich nicht rückgängig machen.',
      /** M2: the deletion refused (code restore_place_not_allowed from the route of the deletion). */
      deleteRefused: 'Diesen Ordner löscht die App nicht: Er ist eine Verknüpfung oder liegt hinter einer, oder er enthält ein Ziel oder den Datenordner der App.',
      checking: 'Die App prüft den Stand …',
      /** While the order is sent: the server checks everything again before it queues the run (I2). */
      sending: 'Die App prüft alles noch einmal und startet dann. Das kann einige Minuten dauern. Solange sie prüft, hält „Abbrechen“ es noch auf.',
      sizeUnknown: 'Größe unbekannt',
      /** Why the check refuses (WholeRefusal.reason); no submit then. */
      refused: {
        /** Causes: a link or behind one, a whole share or disk, holds a target or the app's data folder, or another container uses it too. */
        place: (path: string) => `${path}: Dorthin spielt die App keinen ganzen Container zurück. Der Ort ist eine Verknüpfung oder liegt hinter einer, ist eine ganze Freigabe oder Platte, enthält ein Ziel oder den Datenordner der App, oder ein anderer Container nutzt ihn mit.`,
        /** `by`: the paused one; the container itself, or another member of its group (I6 of the whole-branch review). */
        paused: (name: string, by: string) =>
          `${by === name ? name : `${by} aus der Gruppe von ${name}`} ist pausiert. Setze ihn in Unraid fort oder halte ihn an, dann geht es.`,
        /** No catalog, Docker not answering, no access, too old, or this app not found among the containers. */
        docker: 'Die App kann Docker gerade nicht nutzen. Auf der Übersicht unter „Docker“ steht, warum.',
        no_paths: 'In diesem Stand ist kein Pfad, nur Beschreibung und Vorlage.',
      },
      /** A path has too little space: the ordinary button is off. */
      shortBlocks: 'Mit Sicherheitskopie geht es nicht: Es fehlt Platz.',
      /** In the row of a set-aside folder whose deletion runs. */
      asideDeleting: 'wird gelöscht …',
      /** The heading under the table for set-aside folders of removed containers. */
      orphanHeading: 'Zur Seite gelegt von entfernten Containern',
      deleteOrphanConfirm: (name: string) => `Gib zur Bestätigung den Namen des Ordners ein: ${name}`,
      started: 'Läuft. Den Fortgang siehst du oben und im Protokoll.',
    },
    /** The page „Wiederherstellen“ for a container. */
    restore: {
      meta: 'Beschreibung und Vorlage',
      metaWarning: 'Die Beschreibung enthält die Einstellungen des Containers, auch Passwörter. Heb sie gut auf.',
      stop: (name: string) => `${name} dafür kurz anhalten (empfohlen)`,
      stopExplain: (name: string) => `Die App hält ${name} an, holt die Dateien zurück und startet ihn wieder.`,
      /** 4c: with its group. */
      stopExplainGroup: (name: string, group: string) =>
        `Die App hält ${name} und ${group} an, holt die Dateien zurück und startet sie wieder.`,
      changeRoot: (path: string) => `Deine Auswahl in ${path} verfällt. Weiter?`,
    },
  },
  /** VMs (Etappe 5); the sentences of Design 10, word for word, the others from VP31. */
  vms: {
    /** The box at the top of the area VMs, for each state of the access but `ok`. */
    access: {
      no_socket:
        'Die App kann die VM-Verwaltung von Unraid nicht erreichen. Läuft der VM-Dienst („Einstellungen“ › „VM-Manager“)? Wenn ja, fehlt im Container der App die Einbindung „VM-Verwaltung“ (/var/run/libvirt). So fügst du sie hinzu: In Unraid auf „Docker“, auf das Symbol dieser App, „Bearbeiten“, ganz unten den Link zum Hinzufügen eines weiteren Pfads (auf Englisch „Add another Path, Port, Variable, Label or Device“), Art „Pfad“, Name „VM-Verwaltung“, beide Pfade /var/run/libvirt, dann „Hinzufügen“ und „Anwenden“. Deine Ordner und Container sichert die App weiter wie bisher.',
      no_access:
        'Die VM-Verwaltung lässt die App nicht zu. Die App muss als root laufen: Steht in ihrer Vorlage unter „Extra Parameters“ ein anderer Benutzer (--user), nimm ihn heraus.',
      unreachable:
        'Die VM-Verwaltung antwortet gerade nicht. Ist der VM-Dienst aus, ist das richtig so. Hast du ihn eben neu gestartet, starte auch die App neu (Unraid: „Docker“, diese App, „Neu starten“). Solange werden keine VMs gesichert.',
      no_client: 'Dieser App fehlt ein Teil für VMs. Aktualisiere die App.',
    },
    /** The yellow box at the top of the area, beside every state of the access: the container still has the old mount. */
    legacyMount:
      'Der Container der App hat noch die Einbindung „VM-Einstellungen“ (/etc/libvirt). Die App braucht sie nicht mehr, und sie kann verhindern, dass der VM-Dienst von Unraid wieder startet, nachdem du ihn ausgeschaltet hast. So entfernst du sie: In Unraid auf „Docker“, auf das Symbol dieser App, „Bearbeiten“, bei „VM-Einstellungen“ auf „Entfernen“, dann „Anwenden“. Deine Backups laufen bis dahin weiter wie bisher.',
    /** Under the box of the status, until the owner hides it. */
    intro:
      'Die App kann jetzt auch VMs sichern. Unter „VMs“ stehen alle VMs deines Servers, ausgeschaltet. Schalte ein, was gesichert werden soll; die App fragt dann noch einmal, denn sie fährt die VM für jedes Backup herunter.',
    newNames: (names: string[]) => `Neu unter VMs: ${names.join(', ')}.`,
    hide: 'Ausblenden',
    /** The head of the area, as „1 von 2 gesichert“. */
    head: (saved: number, total: number) => `${saved} von ${total} gesichert`,
    goneHeading: 'Nicht mehr vorhanden',
    backUpNow: 'Jetzt sichern',
    remove: 'Entfernen \u2026',
    row: {
      isNew: 'neu',
      /** Behind the name: whether the VM runs, as Unraid tells it. */
      run: { running: 'läuft', off: 'gestoppt', paused: 'pausiert', suspended: 'schläft', shutting_down: 'fährt herunter', crashed: 'abgestürzt' },
      off: 'ist aus; wird ohne Herunterfahren gesichert und bleibt aus',
      paused: 'ist pausiert; die App sichert sie erst, wenn sie wieder läuft oder aus ist',
      suspended: 'schläft; die App sichert sie erst, wenn sie wieder läuft oder aus ist',
      managedSave: 'hat einen gespeicherten Arbeitsspeicher; starte sie einmal und fahr sie herunter, dann sichert die App sie',
      temporary: 'vorübergehend angelegt; die App sichert nur VMs, die Unraid dauerhaft kennt',
      startFailed: 'ließ sich nach dem Backup nicht starten',
      restoreIncomplete: 'Zurückspielen unterbrochen; die App sichert sie nicht, bis du sie ganz zurückspielst',
      snapshots:
        'hat Snapshots; gesichert wird die ganze Kette, aber jedes Backup ist gelb (ob Unraid die Snapshots nach dem Zurückspielen wieder kennt, ist nicht geprüft)',
      noDisk: 'Keine Plattendatei, die die App sichern kann; gesichert werden nur Einstellungen, NVRAM und TPM-Zustand.',
      gone: 'Diese VM gibt es in Unraid nicht mehr. Ihre Backups bleiben; unter „Wiederherstellen“ spielst du sie ganz zurück.',
    },
    /** „Ist erledigt …“ of a VM whose restore was interrupted. */
    restoreDone: {
      button: 'Ist erledigt \u2026',
      title: 'Zurückspielen als erledigt markieren',
      text: (name: string) => `Die App sichert ${name} wieder, sobald du bestätigst. Tu das nur, wenn ${name} in Unraid wieder richtig läuft.`,
      confirm: (name: string) => `Gib zur Bestätigung den Namen der VM ein: ${name}`,
      ok: 'Erledigt',
      nameLabel: 'Name der VM',
    },
    disks: {
      /** A disk file with its sizes; `allocated` is how much of it is occupied. */
      line: (file: string, virtual: string, allocated: string, path: string) => `${file} · ${virtual}, davon ${allocated} belegt · ${path}`,
      /** As `line` when the occupied size is not known. */
      lineNoAllocation: (file: string, virtual: string, path: string) => `${file} · ${virtual} · ${path}`,
      /** Why a disk file is not backed up and the VM with it (red): Design 2, the table „Platten nach Art“. */
      status: vmDiskStatusTexts,
      /** What the app does not back up, with its reason (Design 2): ISO files, passed-through drives, files elsewhere. */
      notSaved: {
        iso: 'ISO-Datei, wird nicht gesichert',
        passthrough: 'durchgereichtes Laufwerk, wird nicht gesichert',
        elsewhere: 'liegt nicht in einer Datei des Servers, wird nicht gesichert',
      },
      hostdev: (label: string) => `durchgereichtes Gerät (${label})`,
      hostdevNote:
        'Liegen Daten deiner VM auf einem durchgereichten Laufwerk oder Gerät, sichert die App sie nicht; sichere sie in der VM selbst oder als Ordner.',
      /** Under a disk whose file builds on another (a snapshot). */
      chain: (file: string) => `baut auf ${file} auf (Snapshot)`,
      nvram: 'Start-Einstellungen (NVRAM): werden beim Backup gelesen',
      tpm: 'TPM-Zustand: wird beim Backup gelesen',
      waitLabel: 'Wartezeit beim Herunterfahren',
      /** Behind the field of the waiting time: the field takes minutes (the server keeps seconds). */
      waitUnit: 'Minuten',
      waitHelp: 'So lange wartet die App, bis die VM sich selbst ausgeschaltet hat.',
      waitError: 'Bitte eine ganze Zahl von 1 bis 60 eintragen.',
      forceLabel: 'Notfalls hart ausschalten',
      forceHelp:
        'Ist die VM nach der Wartezeit noch an, schaltet die App sie aus wie Stecker ziehen. Was die VM gerade schreibt, kann dabei kaputtgehen. Ist der Schalter aus, sichert die App die VM dann nicht und meldet es.',
    },
    size: {
      /** Where the occupied size is not known: the title of the dash. */
      unknownTitle: 'Die Belegung kennt die App nicht; gerechnet wird mit der Dateigröße.',
      /** The title of the occupied size: the size of the disk as the VM sees it. */
      ofTitle: (virtual: string) => `von ${virtual}`,
    },
    /** The line under the waiting time: how long a backup holds the VM; `last` null or missing: no backup yet. */
    estimate: (name: string, duration: string, last?: string | null) =>
      last === undefined || last === null
        ? `Ein Backup hält ${name} etwa ${duration} aus.`
        : `Ein Backup hält ${name} etwa ${duration} aus (zuletzt ${last}).`,
    /** The question when switching a VM on, and when a new target is ticked (VD17). */
    confirm: {
      /** The title of the dialog, for switching on and for a new target alike. */
      title: (name: string) => `${name} sichern`,
      intro: (name: string) => `Die App fährt ${name} für jedes Backup herunter und startet sie danach wieder.`,
      /** One line per target: how long its first backup holds the VM (estimated). */
      first: (name: string, target: string, duration: string) =>
        `Das erste Backup zu ${target} hält ${name} etwa ${duration} aus (geschätzt; genau weiß es die App nach dem ersten Mal).`,
      lead: (name: string, target: string, duration: string) =>
        `Die App fährt ${name} für jedes Backup herunter und startet sie danach wieder. Das erste Backup zu ${target} hält ${name} etwa ${duration} aus (geschätzt; genau weiß es die App nach dem ersten Mal).`,
      /** A target over the internet with an upload limit. */
      remote: (target: string, size: string, limit: string, duration: string, name: string) =>
        `Zu ${target} kommt das Hochladen dazu: ${size} bei höchstens ${limit}, zusammen etwa ${duration}. Besser: ${name} zuerst auf ein Ziel im Haus sichern.`,
      /** A target over the internet without a limit: the estimate takes 10 Mbit/s. */
      remoteNoLimit: (target: string, size: string, duration: string, name: string) =>
        `Zu ${target} kommt das Hochladen dazu: ${size}, gerechnet ist mit 10 Mbit/s, zusammen etwa ${duration}. Besser: ${name} zuerst auf ein Ziel im Haus sichern.`,
      switchOn: 'Einschalten',
      tickAnyway: 'Trotzdem anhaken',
      cancel: 'Abbrechen',
    },
  },
  /** Kopieren auf ein zweites Ziel (Teil 5, Design 9 und 10). */
  copy: {
    /** „Das Fenster Wohin und wie lange“: der Satz zur Quelle; `vm`: herunterfahren statt anhalten. */
    plan: (name: string, source: string, targets: string[], vm: boolean) =>
      `${name} wird nach ${source} gesichert und dafür ${vm ? 'heruntergefahren' : 'kurz angehalten'}. ${joinNames(targets)} ${targets.length === 1 ? 'bekommt' : 'bekommen'} danach eine Kopie dieses Stands, ${targets.length === 1 ? 'im eigenen Rhythmus' : 'jedes Ziel in seinem Rhythmus'}; ${name} läuft dabei weiter.`,
    /** `duration`: die Wendung von formatDurationEstimate („etwa 9 Stunden“, „weniger als eine Stunde“); kein „etwa“ davor. */
    firstEstimate: (target: string, size: string, limit: string, duration: string, name: string) =>
      `Die erste Kopie nach ${target} lädt etwa ${size} hoch, bei höchstens ${limit} ${duration}. ${name} läuft dabei.`,
    firstEstimateNoLimit: (target: string, size: string, duration: string, name: string) =>
      `Die erste Kopie nach ${target} lädt etwa ${size} hoch, gerechnet mit 10 Mbit/s ${duration}. ${name} läuft dabei.`,
    firstEstimateNoSize: (target: string, source: string, name: string) =>
      `Wie viel die erste Kopie nach ${target} hochlädt, weiß die App nach dem ersten Backup nach ${source}. ${name} läuft dabei.`,
    /** Gespeichert, die Quelle hat einen Stand, die Größe ist aber noch nicht gelesen (oder ließ sich noch nicht lesen). */
    firstEstimatePending: (target: string, source: string, name: string) =>
      `Wie viel die erste Kopie nach ${target} hochlädt, weiß die App noch nicht; sie liest es aus dem Stand in ${source}. ${name} läuft dabei.`,
    /** Ein hier zum ersten Mal angehaktes Ziel (CL12): die Größe steht nach dem Speichern in diesem Fenster. */
    firstEstimateAfterSave: (target: string, name: string) =>
      `Die erste Kopie nach ${target} lädt alles einmal hoch. Wie viel das ist und wie lange es dauert, steht nach dem Speichern hier. ${name} läuft dabei.`,
    /** Die Quelle ist keine Platte am Server (über das Internet, oder ein NAS oder PC): die App liest keine Größe (CD30), also verspricht der Satz keine. */
    firstEstimateNever: (target: string, source: string, name: string) =>
      `Wie viel die erste Kopie nach ${target} hochlädt, sagt die App nicht vorher, weil ${source} keine Platte am Server ist. ${name} läuft dabei.`,
    /** Die Zeile einer angehaltenen ersten Kopie. */
    firstCopyPaused: (target: string, done: string, total: string) =>
      `Erste Kopie nach ${target} angehalten: ${done} von ${total}. Geht nach dem nächsten geplanten Backup weiter.`,
    firstCopyPausedManual: (target: string, done: string, total: string) =>
      `Erste Kopie nach ${target} angehalten: ${done} von ${total}. Geht mit „Jetzt sichern“ weiter.`,
    firstCopyStalled: (target: string, done: string, total: string, name: string, vm: boolean) =>
      `Erste Kopie nach ${target} kommt nicht voran: ${done} von ${total}. Drück „Jetzt sichern“, damit es weitergeht; ${name} wird dafür kurz ${vm ? 'heruntergefahren' : 'angehalten'}.`,
    mismatch: (target: string, source: string, size: string) =>
      `${target} zerlegt Dateien anders als ${source}. Kopien belegen dort bis zu ${size} mehr Platz, bis ältere Stände wegfallen.`,
    /** CP17: ohne bekannte Größe. */
    mismatchNoSize: (target: string, source: string) =>
      `${target} zerlegt Dateien anders als ${source}. Kopien belegen dort mehr Platz, bis ältere Stände wegfallen.`,
    rarerSource: (source: string, target: string, name: string, vm: boolean) =>
      `${source} sichert seltener als ${target}. Für ${target} ist der Stand aus ${source} darum meist zu alt, und die App ${vm ? 'fährt' : 'hält'} ${name} dafür selbst ${vm ? 'herunter' : 'an'}.`,
    /** Einstellungen › Ziele: passt das Ziel zu der Quelle, aus der kopiert wird. */
    fits: {
      yes: (source: string) => `Passt zu ${source}: Kopien von dort belegen keinen Platz doppelt.`,
      no: (source: string) =>
        `Passt nicht zu ${source}: Kopien von dort belegen hier mehr Platz, bis ältere Stände wegfallen. Ändern lässt sich das nur, indem du das Ziel neu anlegst; dabei gehen seine Stände verloren. Meist lohnt es nicht.`,
      unknown: (source: string) => `Ob es zu ${source} passt, weiß die App nach der nächsten Prüfung.`,
    },
    /** `source` null: die Quelle ist entfernt. */
    copiedTitle: (last: string, stateTime: string, source: string | null) =>
      `zuletzt ${last} · Stand vom ${stateTime}, kopiert aus ${source === null ? 'einem entfernten Ziel' : source}`,
    /** `remaining`: der Satzteil aus formatRemaining („noch etwa 3 Stunden“); null: keine Dauer bekannt. */
    firstCopy: (target: string, done: string, total: string, remaining: string | null) =>
      `Erste Kopie nach ${target}: ${done} von ${total}${remaining === null ? '' : `, ${remaining}`}`,
    firstCopyTitle: (item: string, source: string, target: string) => `${item} von ${source} nach ${target}, erste Kopie`,
    firstCopyMark: (target: string) => `erste Kopie: ${target}`,
    /** Das Kästchen des laufenden Backups; `percent` ganze Zahl 0 bis 100, null: unbekannt. */
    live: (name: string, source: string, target: string, percent: number | null) =>
      `${name}: Kopie von ${source} nach ${target} …${percent === null ? '' : ` ${percent} %`}`,
  },
  log: {
    title: 'Protokoll',
    empty: 'Noch keine Läufe. Jedes Backup steht hier mit Ergebnis und Dauer.',
    columns: {
      startedAt: 'Zeitpunkt',
      trigger: 'Auslöser',
      areas: 'Bereiche',
      result: 'Ergebnis',
      duration: 'Dauer',
      newBytes: 'Neu gesichert',
    },
    trigger: { manual: 'Von Hand', schedule: 'Zeitplan', resume: 'Hochladen fortgesetzt' },
    /** In place of who started it, for a run that is no backup. */
    kinds: {
      delete: 'Backups löschen', prune: 'Aufräumen', restore: 'Wiederherstellen', download: 'Herunterladen', delete_states: 'Stände löschen',
      recovery: 'Wiederanlauf', notify: 'Benachrichtigung',
      check: 'Prüfen', connect: 'Übernahme',
    } satisfies Record<Exclude<RunKind, 'backup'>, string>,
    /** The step `interrupted` in a record of a deletion: what a stop or a restart left. */
    interruptedDelete:
      'Das Löschen wurde unterbrochen, weil die App angehalten oder neu gestartet wurde. Ein Teil der Stände kann schon gelöscht sein. Der Ordner wurde nicht entfernt.',
    /** The step `interrupted` in a record of a clean-up. */
    interruptedPrune:
      'Das Aufräumen wurde unterbrochen, weil die App angehalten oder neu gestartet wurde. Die Backups sind vollständig; das nächste Aufräumen holt es nach.',
    result: {
      ok: 'In Ordnung',
      warning: 'Warnung',
      error: 'Fehler',
      cancelled: 'Abgebrochen',
      interrupted: 'Unterbrochen',
    } satisfies Record<RunResult, string>,
    /** A run without a result that has begun. */
    running: 'läuft',
    /** A run without a result that waits for its turn. */
    waiting: 'wartet',
    /** A value that is not known (yet): an en dash. */
    none: '\u2013',
    older: 'Ältere anzeigen',
    details: 'Technische Details',
    /** A step about one entry: its name before the text. */
    withName: (name: string, text: string) => `${name}: ${text}`,
    /** The title of a run: who started it, and what it was for. */
    runTitle: (trigger: string, scope: string) => `${trigger} · ${scope}`,
    everything: 'alles',
    /** A step of one folder in one target: both names before the text. */
    pairStep: (item: string, target: string, text: string) => `${item} \u2192 ${target}: ${text}`,
    withLimit: (text: string, limit: string) => `${text} (höchstens ${limit})`,
    /** The text of each step the server writes; the entry's name comes before it (withName). */
    steps: {
      /** A message given up (Design 9.4); `reason`: the short form of notifyFailureShort. */
      notifyNotDelivered: (channel: NotifyChannelKind, reason: string, subject: string) =>
        channel === 'email'
          ? `Eine Benachrichtigung per E-Mail ließ sich nicht zustellen: ${reason}. Betreff: ${subject}`
          : channel === 'ha'
            ? `Eine Benachrichtigung an Home Assistant ließ sich nicht zustellen: ${reason}. Betreff: ${subject}`
            : `Eine Benachrichtigung über ${{ telegram: 'Telegram', ntfy: 'ntfy', gotify: 'Gotify', discord: 'Discord' }[channel]} ließ sich nicht zustellen: ${reason}. Betreff: ${subject}`,
      backup_started: 'Backup begonnen',
      backup_done: (newBytes: string, files: number, duration: string) =>
        `${newBytes} neu gesichert, ${files === 1 ? '1 Datei' : `${files} Dateien`}, ${duration}`,
      file_unreadable: (path: string) => `Datei nicht lesbar: ${path}`,
      more_unreadable: (count: number) =>
        count === 1 ? '1 weitere Datei war nicht lesbar' : `${count} weitere Dateien waren nicht lesbar`,
      backup_failed: (reason: string) => `Backup fehlgeschlagen. ${reason}`,
      no_target: 'Kein Ziel gewählt',
      target_unreachable: 'Das Ziel ist nicht erreichbar. Ist die Platte eingehängt?',
      source_missing: 'Den Ordner gibt es nicht mehr',
      source_not_allowed:
        'Dieser Ordner darf nicht gesichert werden. Er ist ein Ziel, gehört zur App oder ist eine Verknüpfung',
      cancelled: 'Abgebrochen',
      interrupted: 'Der Lauf wurde unterbrochen, weil die App angehalten oder neu gestartet wurde',
      states_removed: (count: number) =>
        `${count === 1 ? '1 alter Stand' : `${count} alte Stände`} entfernt. Den Speicherplatz gibt das Aufräumen frei.`,
      retention_paused: (size: string, previous: string) =>
        `Der Ordner ist viel kleiner als zuvor (${size} statt ${previous}). Alte Stände bleiben erhalten, bis du bestätigst, dass das so sein soll.`,
      retention_failed: (reason: string) => `Alte Stände ließen sich nicht vollständig entfernen. ${reason} Der nächste Lauf versucht es wieder.`,
      states_deleted: (count: number) =>
        `${count === 1 ? '1 Stand' : `${count} Stände`} gelöscht. Den Speicherplatz gibt das Aufräumen frei.`,
      delete_failed: (reason: string) => `Backups löschen fehlgeschlagen. ${reason} Der Ordner wurde nicht entfernt.`,
      delete_timed_out:
        'Die App hat das Löschen nach 2 Minuten beendet, bevor es fertig war. Ein Teil der Stände kann schon gelöscht sein. Der Ordner wurde nicht entfernt.',
      /** `freed` is null when nothing became free. */
      pruned: (freed: string | null, target: string, duration: string) =>
        freed === null
          ? `Aufgeräumt: Am Ziel \u201e${target}\u201c wurde nichts frei, ${duration}`
          : `Aufgeräumt: ${freed} frei geworden am Ziel \u201e${target}\u201c, ${duration}`,
      prune_failed: (target: string, reason: string) =>
        `Aufräumen am Ziel \u201e${target}\u201c fehlgeschlagen. ${reason} Was am Ziel noch belegt ist, gibt erst ein gelungenes Aufräumen frei.`,
      prune_unreachable: (target: string) =>
        `Aufräumen ausgelassen: Das Ziel \u201e${target}\u201c ist nicht erreichbar. Ist die Platte eingehängt?`,
      /** prune_unreachable of a target over the internet. */
      prune_unreachable_remote: (target: string) =>
        `Aufräumen ausgelassen: Das Ziel \u201e${target}\u201c ist nicht erreichbar. Prüf die Verbindung.`,
      prune_states_missing: (target: string, found: number, expected: number) =>
        `Aufräumen ausgelassen: Am Ziel \u201e${target}\u201c sind nur ${found} von ${expected} Ständen zu sehen. Fehlt eine Platte? Es wurde nichts aufgeräumt.`,
      /** The target of a pair is named before the sentence (pairStep): these sentences do not name it again. */
      target_timed_out_pair: (limit: string) =>
        `Das Ziel hat nicht innerhalb von ${limit} geantwortet. Ist die Platte eingehängt? Die App versucht es beim nächsten Lauf wieder.`,
      target_timed_out_delete_pair: (limit: string) =>
        `Das Ziel hat nicht innerhalb von ${limit} geantwortet. Der Ordner wurde nicht entfernt.`,
      target_unreachable_remote: 'Das Ziel ist nicht erreichbar. Prüf die Verbindung. Die App versucht es beim nächsten Lauf wieder.',
      target_timed_out_remote: (limit: string) =>
        `Das Ziel hat nicht innerhalb von ${limit} geantwortet. Prüf die Verbindung. Die App versucht es beim nächsten Lauf wieder.`,
      /** The same two in a deletion of backups, which nothing tries again. */
      target_unreachable_remote_delete: 'Das Ziel ist nicht erreichbar. Prüf die Verbindung. Der Ordner wurde nicht entfernt.',
      target_timed_out_remote_delete: (limit: string) =>
        `Das Ziel hat nicht innerhalb von ${limit} geantwortet. Prüf die Verbindung. Der Ordner wurde nicht entfernt.`,
      host_key_changed: 'Das Ziel meldet sich mit einem anderen Schlüssel als bisher. Es wurde nichts gesichert. Ist das gewollt, lege das Ziel neu an.',
      /** In the step of a pair the formatter names folder and target before the sentence; it does not name the target again. */
      signin_expired:
        'Die Anmeldung bei Microsoft ist abgelaufen. Es wurde nichts gesichert. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c mit \u201eNeu anmelden\u201c neu an.',
      /** The same in a restore, whose line names only the folder before it. */
      signin_expired_restore: (target: string) =>
        `Die Anmeldung bei Microsoft für ${target} ist abgelaufen. Es wurde nichts zurückgeholt. Melde dich in der App unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c bei ${target} mit \u201eNeu anmelden\u201c neu an.`,
      /** The same for a target in Google Drive. */
      signin_expired_google: 'Die Anmeldung bei Google ist abgelaufen. Es wurde nichts gesichert. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c mit \u201eNeu anmelden\u201c neu an.',
      signin_expired_restore_google: (target: string) => `Die Anmeldung bei Google für ${target} ist abgelaufen. Es wurde nichts zurückgeholt. Melde dich in der App unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c bei ${target} mit \u201eNeu anmelden\u201c neu an.`,
      /** Google refuses the app's own access (the client), not the sign-in: in a backup, and in a restore. */
      gdrive_access_refused: 'Google lehnt den Zugang der App ab. Es wurde nichts gesichert. Prüf unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist.',
      gdrive_access_refused_restore: (target: string) => `Google lehnt den Zugang der App zu ${target} ab. Es wurde nichts zurückgeholt. Prüf in der App unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist.`,
      host_key_changed_storagebox:
        'Die Storage Box meldet sich mit einem anderen Schlüssel als bisher. Es wurde nichts gesichert. Ist das gewollt, lege das Ziel neu an.',
      /** A warning: the USB-Platte is missing; a run by schedule is caught up, a run by hand is not (`_manual`). */
      usb_missing: (target: string) =>
        `Die USB-Platte \u201a${target}\u2018 ist nicht angesteckt oder nicht eingehängt. Steck sie an; die App holt das Backup dann nach.`,
      usb_missing_manual: (target: string) =>
        `Die USB-Platte \u201a${target}\u2018 ist nicht angesteckt oder nicht eingehängt. Es wurde nichts dorthin gesichert.`,
      s3_access_refused: (target: string) =>
        `Der Anbieter von \u201a${target}\u2018 lehnt den Zugangsschlüssel ab. Erzeug beim Anbieter einen neuen, entferne das Ziel und leg es mit dem neuen Schlüssel wieder an; die Backups darin übernimmt die App.`,
      /** target_unreachable of a NAS or PC in a run: it is a device in the home network, never a disk. */
      target_unreachable_nas: (target: string) =>
        `Das Gerät \u201a${target}\u2018 ist nicht erreichbar. Ist es eingeschaltet und im Heimnetz? Die App versucht es beim nächsten Lauf wieder.`,
      /** Mbit/s as bare numbers; the sentence names the target and the folder itself. */
      limit_changed: (target: string, from: number, to: number, item: string) =>
        `${target}: Grenze von ${from} auf ${to} Mbit/s geändert. ${item} lädt mit der neuen Grenze weiter.`,
      limit_set: (target: string, to: number, item: string) =>
        `${target}: Grenze auf ${to} Mbit/s gesetzt, vorher ohne Grenze. ${item} lädt mit der neuen Grenze weiter.`,
      limit_removed: (target: string, from: number, item: string) =>
        `${target}: Grenze aufgehoben, vorher ${from} Mbit/s. ${item} lädt ohne Grenze weiter.`,
      /** The subfolders of a folder changed while its backup worked; folder and target stand before it (pairStep). */
      choice_changed: 'Auswahl der Unterordner geändert. Das Backup beginnt mit der neuen Auswahl neu; schon Hochgeladenes muss nicht noch einmal hoch.',
      upload_paused_yield: (done: string, total: string) => `${done} von ${total} durchgesehen. Macht Platz und geht danach weiter.`,
      upload_paused_cancelled: (done: string, total: string) =>
        `${done} von ${total} durchgesehen. Geht nach dem nächsten geplanten Backup weiter oder mit \u201eJetzt sichern\u201c.`,
      // Kopieren auf ein zweites Ziel (Teil 5, Design 10): Sätze mit Namen, die Seite setzt nichts davor.
      copy_done: (name: string, stateTime: string, source: string, target: string, duration: string) =>
        `${name}: Stand vom ${stateTime} von ${source} nach ${target} kopiert (${duration}).`,
      copy_present: (name: string, target: string, stateTime: string) =>
        `${name}: In ${target} liegt schon der Stand vom ${stateTime}; nichts zu kopieren.`,
      /** `reason`: der Nebensatz aus copyDirectReasons, ohne Punkt. */
      copy_direct: (name: string, reason: string, target: string, vm: boolean, stopped: boolean) =>
        `${name}: ${String(reason).charAt(0).toUpperCase()}${String(reason).slice(1)}. ${stopped ? `Die App sichert direkt nach ${target}; ${name} bleibt dafür noch ${vm ? 'aus' : 'angehalten'}.` : `Die App sichert direkt nach ${target} und ${vm ? 'fährt' : 'hält'} ${name} dafür ${vm ? 'herunter' : 'an'}.`}`,
      /** `reason`: der Nebensatz aus copyDirectReasons, ohne Punkt (CL2). */
      copy_first_refused: (name: string, target: string, reason: string, source: string, vm: boolean) =>
        `${name} hat in ${target} noch kein Backup, und ${reason}. Ein erstes Backup über das Internet hielte ${name} stundenlang ${vm ? 'aus' : 'an'}; darum sichert die App nicht direkt nach ${target}. Sobald ${source} wieder einen Stand hat, kopiert die App ihn beim nächsten Lauf von ${target}.`,
      /** `reason`: der Nebensatz aus copyFailReasons oder copyLimitReasons; `stateTime` null: das Ziel hat noch keinen Stand. */
      copy_failed: (name: string, source: string, target: string, reason: string, stateTime: string | null) =>
        `${name}: Kopie von ${source} nach ${target} gescheitert: ${reason}. ${stateTime === null ? `${target} hat noch keinen Stand.` : `${target} behält den Stand vom ${stateTime}.`}`,
      copy_mismatch: (target: string, source: string) =>
        `${target} zerlegt Dateien anders als ${source}; Kopien belegen dort mehr Platz (Einstellungen › Ziele).`,
      copy_waiting_source: (name: string, target: string, source: string) =>
        `${name}: Die erste Kopie nach ${target} wartet auf einen Stand in ${source}.`,
      /** Dasselbe im Lauf der ersten Kopien, wenn die Quelle nicht antwortet (data.unreachable: 1): Sie hat einen Stand, ist aber nicht zu erreichen. */
      copy_waiting_source_unreachable: (name: string, target: string, source: string) =>
        `${name}: Die erste Kopie nach ${target} geht gerade nicht weiter, weil ${source} nicht antwortet.`,
      // Fassungen „Kopie“ der vorhandenen Schritte (CP27).
      cancelled_copy: 'Kopie abgebrochen',
      interrupted_copy: 'Die Kopie wurde unterbrochen, weil die App angehalten oder neu gestartet wurde',
      limit_changed_copy: (target: string, from: number, to: number, item: string) =>
        `${target}: Grenze von ${from} auf ${to} Mbit/s geändert. Die Kopie von ${item} läuft mit der neuen Grenze weiter.`,
      limit_set_copy: (target: string, to: number, item: string) =>
        `${target}: Grenze auf ${to} Mbit/s gesetzt, vorher ohne Grenze. Die Kopie von ${item} läuft mit der neuen Grenze weiter.`,
      limit_removed_copy: (target: string, from: number, item: string) =>
        `${target}: Grenze aufgehoben, vorher ${from} Mbit/s. Die Kopie von ${item} läuft ohne Grenze weiter.`,
      upload_paused_yield_copy: (done: string, total: string) => `${done} von ${total} kopiert. Macht Platz und geht danach weiter.`,
      upload_paused_cancelled_copy: (done: string, total: string) =>
        `${done} von ${total} kopiert. Geht beim nächsten Lauf dieses Ziels weiter oder mit „Jetzt sichern“.`,
      prune_deferred: (target: string) => `Aufräumen verschoben: In \u201a${target}\u2018 läuft noch ein erstes Hochladen.`,
      delete_timed_out_named: (target: string, limit: string) =>
        `Die App hat das Löschen in \u201e${target}\u201c nach ${limit} beendet, bevor es fertig war. Ein Teil der Stände kann schon gelöscht sein. Der Ordner wurde nicht entfernt.`,
      /** target_unreachable when the target did not answer within the limit, in a run. */
      target_timed_out: (target: string, limit: string) =>
        `Das Ziel \u201e${target}\u201c hat nicht innerhalb von ${limit} geantwortet. Ist die Platte eingehängt? Die App versucht es beim nächsten Lauf wieder.`,
      /** The same in a deletion of backups. */
      target_timed_out_delete: (target: string, limit: string) =>
        `Das Ziel \u201e${target}\u201c hat nicht innerhalb von ${limit} geantwortet. Der Ordner wurde nicht entfernt.`,
      /** backup_failed with timed_out: the check of the folder did not answer. */
      source_timed_out: (limit: string) =>
        `Backup fehlgeschlagen. Der Ordner hat nicht innerhalb von ${limit} geantwortet. Ist die Platte eingehängt? Der nächste Lauf versucht es wieder.`,
      prune_unreachable_timed_out: (target: string, limit: string) =>
        `Aufräumen ausgelassen: Das Ziel \u201e${target}\u201c hat nicht innerhalb von ${limit} geantwortet. Das nächste Aufräumen holt es nach.`,
      /** The app ended it, not the owner: not "abgebrochen", the word of a cancel. */
      prune_timed_out: (target: string, limit: string) =>
        `Die App hat das Aufräumen am Ziel \u201e${target}\u201c nach ${limit} beendet, bevor es fertig war. Die Backups sind vollständig; das nächste Aufräumen holt es nach. Steht das nach jedem Aufräumen da, reicht diese Zeit für dein Ziel nicht aus: Melde es dann.`,
      /** prune_timed_out when the step names no limit or no target: no number, no name. */
      prune_timed_out_unnamed:
        'Die App hat das Aufräumen beendet, bevor es fertig war. Die Backups sind vollständig; das nächste Aufräumen holt es nach.',
      // Notfall und Pflege (Etappe 7, Design 8 and 4.11): each sentence names the target itself. `reason`: as at prune_failed.
      checked: (target: string, percent: number, duration: string) =>
        `Stichprobe von ${percent} % in „${target}“ geprüft: in Ordnung, ${duration}.`,
      check_retried: (target: string) =>
        `Beim ersten Lesen sah ein Teil von „${target}“ beschädigt aus, beim zweiten nicht. Das war vermutlich eine Störung beim Lesen.`,
      check_damaged: (target: string) =>
        `Die Prüfung hat in „${target}“ beschädigte Teile gefunden, auch beim zweiten Lesen. Unter „Einstellungen“ › „Ziele“ steht, was du tun kannst.`,
      check_incomplete: (target: string, reason: string) =>
        `Prüfen von „${target}“ nicht fertig geworden. ${reason} Die Prüfung geht beim nächsten Mal weiter.`,
      check_paused: (target: string, done: number, parts: number) =>
        `Prüfen von „${target}“ unterbrochen, damit ein anderer Auftrag zuerst läuft (${done} von ${parts} Teilen fertig). Es geht beim nächsten Mal weiter.`,
      // Etappe 21: the trial restore.
      trial_restored: (target: string, files: number, entries: number, duration: string) =>
        `Zur Probe ${files === 1 ? 'eine Datei' : `${files} Dateien`} aus „${target}“ zurückgespielt (${entries === 1 ? 'ein Eintrag' : `${entries} Einträge`}): alles richtig zurückgekommen, ${duration}. Die App hat sie danach wieder gelöscht.`,
      trial_failed: (target: string, item: string) =>
        `Beim Zurückspielen zur Probe kamen Dateien von ${item} aus „${target}“ nicht richtig zurück, auch beim zweiten Versuch.`,
      trial_incomplete: (target: string, reason: string) =>
        `Zurückspielen zur Probe aus „${target}“ nicht fertig geworden. ${reason} Das nächste passende Backup versucht es wieder.`,
      check_deferred: (target: string) => `Prüfen verschoben: In „${target}“ läuft noch ein erstes Hochladen.`,
      check_states_missing: (target: string, found: number, expected: number) =>
        `Prüfen ausgelassen: In „${target}“ sind nur ${found} von ${expected} Ständen zu sehen. Fehlt eine Platte? Eine Prüfung sähe dann einen Schaden, der keiner ist.`,
      /** The design names no sentence for it (Design 2.3: only in the opened log). */
      app_settings_saved: (target: string) => `Einstellungen der App in „${target}“ gesichert.`,
      app_settings_failed: (target: string, reason: string) =>
        `Die Einstellungen der App ließen sich nicht in „${target}“ sichern. ${reason} Die Backups dieses Laufs sind davon nicht betroffen.`,
      /** `day`: the date (formatDate), `clock`: formatTimeOfDay. */
      target_taken_over: (target: string, day: string, clock: string) =>
        `„${target}“ ausgelassen: Ein anderer Server hat es am ${day} um ${clock} übernommen. Unter „Einstellungen“ › „Ziele“ kannst du es hier entfernen oder „Hier weiter sichern“ wählen.`,
      target_taken_back: (target: string) =>
        `Du hast „${target}“ zurückgenommen. Ab dem nächsten Backup sichert diese App wieder dorthin.`,
      /** connected after „Ohne Einstellungen weiter" (savedAt and serverName empty); the design names no sentence for it. */
      connected_without:
        'Ein Ziel ohne gesicherte Einstellungen übernommen. Deine Einträge findest du unter „Wiederherstellen“ bei den entfernten Einträgen.',
      emergency_key_added: (target: string) => `Der neue Notfallschlüssel ist jetzt auch in „${target}“.`,
      prune_held_damaged: (target: string) =>
        `Aufräumen ausgelassen: Die letzte Prüfung von „${target}“ hat einen Schaden gefunden. So lange räumt die App dort nicht auf.`,
      /** `what`: restore_entries or t.restore.everything; `when` from formatStateTime(…, 'full'). */
      restore_started: (what: string, target: string, when: string, place: string) => `${what} aus ${target}, Stand vom ${when}, nach ${place}`,
      /** restore_started of a target the app no longer knows: no name to give. */
      restore_started_unnamed: (what: string, when: string, place: string) => `${what}, Stand vom ${when}, nach ${place}`,
      restore_entries: (n: number) => (n === 1 ? '1 Eintrag' : `${n} Einträge`),
      restore_done: (files: number, place: string, kept: number) =>
        `${files === 1 ? '1 Datei' : `${files} Dateien`} nach ${place} zurückgeholt, ${kept} behalten`,
      /** In place of restore_done when files failed: never „geprüft", restic did not check such a restore. */
      restore_incomplete: (files: number, place: string, kept: number, failed: number) =>
        `${files === 1 ? '1 Datei' : `${files} Dateien`} nach ${place} zurückgeholt, ${kept} behalten. ${
          failed === 1 ? '1 Datei ließ sich nicht schreiben' : `${failed} Dateien ließen sich nicht schreiben`
        }; welche, steht in den Zeilen darüber.`,
      restore_file_failed: (path: string) => `Datei ließ sich nicht schreiben: ${path}`,
      restore_more_failed: (n: number) => (n === 1 ? '1 weitere Datei ließ sich nicht schreiben' : `${n} weitere Dateien ließen sich nicht schreiben`),
      restore_failed: (reason: string) => `Zurückholen fehlgeschlagen. ${reason}`,
      restore_place_refused: (place: string) =>
        `An ${place} kann die App nicht zurückholen: Der Ort ist jetzt eine Verknüpfung, ein Ziel oder nicht mehr erlaubt. Es wurde nichts geschrieben.`,
      restore_preview_changed: 'Seit der Vorschau hat sich dort etwas geändert. Die App hat nichts ersetzt. Öffne \u201eAn den alten Platz\u201c noch einmal.',
      restore_path_skipped: (path: string) =>
        `Ausgelassen: ${path}. Dort, auf dem Weg dorthin oder darin liegt eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hol es in einen anderen Ordner.`,
      /** restore_path_skipped with `count`: the paths beyond those named one by one. */
      restore_paths_skipped_more: (n: number) =>
        n === 1
          ? 'Ausgelassen: 1 weiterer Eintrag. Dort, auf dem Weg dorthin oder darin liegt eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hol ihn in einen anderen Ordner.'
          : `Ausgelassen: ${n} weitere Einträge. Dort, auf dem Weg dorthin oder darin liegt jeweils eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hol sie in einen anderen Ordner.`,
      restore_folder_exists: (parent: string) => `In ${parent} gab es schon 99 Ordner mit diesem Namen. Es wurde nichts geschrieben.`,
      restore_verify_failed: 'Die Prüfung nach dem Zurückholen hat Abweichungen gefunden. Hol es noch einmal zurück.',
      restore_owner_not_set: (place: string) => `Besitzer und Rechte von ${place} ließen sich nicht vom Ordner darüber übernehmen.`,
      downloaded: (path: string, size: string) => `Heruntergeladen: ${path}, ${size}`,
      download_failed: (path: string) => `Herunterladen von ${path} hat nicht geklappt.`,
      /** download_failed whose data say why 'zip_too_large' (only the app's log: the program has none). */
      download_failed_too_large: (path: string, limit: string) =>
        `Herunterladen von ${path} hat nicht geklappt: Für ein ZIP für Windows hat der Ordner zu viele Einträge oder zu lange Wege (höchstens ${limit} Einträge). Lade Unterordner einzeln herunter, oder hol den Ordner zurück.`,
      /** The pair before it names folder and target; `when` from formatStateTime(…, 'full'). */
      state_deleted: (when: string) => `Stand vom ${when} gelöscht.`,
      /** state_deleted whose time the list did not give. */
      state_deleted_unknown: 'Ein Stand gelöscht.',
      // Docker-Container (Etappe 4, Design 8): each sentence names the container itself (P19).
      container_stopped: (name: string, seconds: number) => `${name} angehalten (${seconds} s).`,
      container_killed: (name: string, seconds: number) => `${name} reagierte nicht in ${seconds} Sekunden; Docker hat ihn hart beendet.`,
      container_was_off: (name: string) => `${name} war schon aus; gesichert ohne Anhalten, bleibt aus.`,
      /** container_started with data healthy 0. */
      container_started: (name: string) => `${name} wieder gestartet.`,
      /** container_started with data healthy 1. */
      container_started_healthy: (name: string) => `${name} wieder gestartet und meldet „gesund“.`,
      /** The same with data seconds (how long the start took); older lines have none. */
      container_started_seconds: (name: string, seconds: number) => `${name} wieder gestartet (${seconds} s).`,
      container_started_healthy_seconds: (name: string, seconds: number) =>
        `${name} wieder gestartet und meldet „gesund“ (${seconds} s).`,
      /** How long the container stood in all; `duration` from formatDuration. */
      container_downtime: (name: string, duration: string) => `${name} stand ${duration}.`,
      container_not_healthy: (name: string) => `${name} läuft wieder, meldete aber nach 2 Minuten nicht „gesund“.`,
      container_start_failed: (name: string) =>
        `${name} ließ sich nicht wieder starten. Starte ihn in Unraid unter „Docker“; dort siehst du, woran es liegt.`,
      /** container_stop_failed with data group 0. */
      container_stop_failed: (name: string) => `${name} ließ sich nicht anhalten. Die App hat ihn nicht gesichert.`,
      /** container_stop_failed with data group 1. */
      container_stop_failed_group: (name: string) =>
        `${name} ließ sich nicht anhalten. Die App hat ${name} und seine Gruppe nicht gesichert und die schon angehaltenen Container wieder gestartet.`,
      container_gone: (name: string) => `${name} gibt es in Docker nicht mehr; nichts gesichert.`,
      container_gone_before_start: (name: string) => `${name} wurde während des Backups gelöscht; die App konnte ihn nicht wieder starten.`,
      container_recreated: (name: string) =>
        `${name} wurde während des Backups neu angelegt (zum Beispiel durch ein Update). Die App hat den neuen Container gestartet.`,
      container_paused: (name: string) => `${name} ist pausiert; die App hat ihn nicht angefasst und nicht gesichert.`,
      container_started_meanwhile: (name: string) =>
        `${name} wurde während des Backups gestartet, nicht von der App. Dieser Stand kann uneinheitlich sein.`,
      /** `inGroup` (data group 1, P61): the container is stopped with its group when another member needs it, so „nicht angehalten“ would be untrue. */
      container_path_missing: (name: string, path: string, inGroup: boolean) =>
        inGroup
          ? `Der Pfad ${path} von ${name} fehlt oder darf nicht gesichert werden. Die App hat ${name} nicht gesichert. Soll der Pfad nicht gesichert werden, nimm seinen Haken bei ${name} weg.`
          : `Der Pfad ${path} von ${name} fehlt oder darf nicht gesichert werden. Die App hat ${name} nicht angehalten und nicht gesichert. Soll der Pfad nicht gesichert werden, nimm seinen Haken bei ${name} weg.`,
      /** `reason` is the PathStatus of data; the words are those of the row (t.docker.paths.status). */
      path_not_saved: (name: string, path: string, reason: string) =>
        `${name}: Der Pfad ${path} wurde nicht gesichert (${(pathStatusTexts as Record<string, string>)[reason] ?? reason}).`,
      template_missing: (name: string) => `Für ${name} gibt es keine Unraid-Vorlage. Gesichert sind seine Daten und seine Beschreibung.`,
      templates_not_mounted: (name: string) =>
        `${name} ohne Unraid-Vorlage gesichert: Die Einbindung „Unraid-Vorlagen“ fehlt. Unter „Docker“ steht, wie du sie hinzufügst.`,
      container_meta_failed: (name: string) => `Beschreibung und Vorlage von ${name} ließen sich nicht bereitlegen; nichts gesichert.`,
      docker_unreachable: (name: string) => `Docker antwortete nicht. Die App hat ${name} nicht angehalten und nicht gesichert.`,
      container_restarted_after_crash: (name: string) =>
        `${name} war von einem Backup noch angehalten, als die App neu startete. Die App hat ihn wieder gestartet.`,
      /** `by`: the member of the group that stopped the backup; `cause` is data cause (`restore`: an unfinished whole restore holds it). */
      container_group_refused: (name: string, cause: 'paused' | 'own' | 'restore', by: string) =>
        cause === 'paused'
          ? `${name} nicht gesichert: ${by} in seiner Gruppe ist pausiert.`
          : cause === 'restore'
            ? `${name} nicht gesichert: Für ${by} ist ein Zurückspielen des ganzen Containers noch nicht abgeschlossen. Starte den Container dieser App neu, damit sie aufräumt.`
            : `${name} nicht gesichert: ${by} in seiner Gruppe ist diese App selbst.`,
      /**
       * The container steps of a run of the kind restore (a restore with the stop box, a whole restore; I4 of the review
       * of parts c and d): what the app did there, never „gesichert“. The steps not named here say the same in every run.
       * `docker_unreachable` does not say „nichts zurückgeholt“: when the container was gone from Docker's list before,
       * the files go back without a stop all the same.
       */
      restoreContainer: {
        container_was_off: (name: string) => `${name} war schon aus; die App hat ihn nicht angehalten, er bleibt aus.`,
        container_paused: (name: string) => `${name} ist pausiert; die App hat ihn nicht angefasst und seine Daten nicht zurückgeholt.`,
        container_group_refused: (name: string, cause: 'paused' | 'own' | 'restore', by: string) =>
          cause === 'paused'
            ? `Nichts zurückgeholt: ${by} in der Gruppe von ${name} ist pausiert.`
            : cause === 'restore'
              ? `Nichts zurückgeholt: Für ${by} ist ein Zurückspielen des ganzen Containers noch nicht abgeschlossen. Starte den Container dieser App neu, damit sie aufräumt.`
              : `Nichts zurückgeholt: ${by} in der Gruppe von ${name} ist diese App selbst.`,
        docker_unreachable: (name: string) => `Docker antwortete nicht. Die App hat ${name} nicht angehalten.`,
        container_stop_failed: (name: string) => `${name} ließ sich nicht anhalten. Die App hat nichts zurückgeholt.`,
        container_stop_failed_group: (name: string) =>
          `${name} ließ sich nicht anhalten. Die App hat nichts zurückgeholt und die schon angehaltenen Container wieder gestartet.`,
        container_gone: (name: string) => `${name} gibt es in Docker nicht mehr; die App holt die Daten ohne Anhalten zurück.`,
        container_gone_before_start: (name: string) => `${name} wurde während des Zurückholens gelöscht; die App konnte ihn nicht wieder starten.`,
        container_recreated: (name: string) =>
          `${name} wurde während des Zurückholens neu angelegt (zum Beispiel durch ein Update). Die App hat den neuen Container gestartet.`,
        container_started_meanwhile: (name: string) => `${name} wurde während des Zurückholens gestartet, nicht von der App.`,
        /** Written only into a recovery run; here for completeness, with its words. */
        container_restarted_after_crash: (name: string) =>
          `${name} war von der App noch angehalten, als sie neu startete. Die App hat ihn wieder gestartet.`,
      },
      /**
       * The container steps of a run of the kind recovery (the way back of a whole restore at the start of the app, and the
       * pass over the crash list): neutral words, neither „gesichert“ nor „zurückgeholt“.
       */
      recoveryContainer: {
        container_was_off: (name: string) => `${name} war schon aus; die App hat ihn nicht angehalten, er bleibt aus.`,
        container_paused: (name: string) => `${name} ist pausiert; die App hat ihn nicht angefasst.`,
        container_group_refused: (name: string, cause: 'paused' | 'own' | 'restore', by: string) =>
          cause === 'paused'
            ? `Die App hat nichts angefasst: ${by} in der Gruppe von ${name} ist pausiert.`
            : cause === 'restore'
              ? `Die App hat nichts angefasst: Für ${by} ist ein Zurückspielen des ganzen Containers noch nicht abgeschlossen. Starte den Container dieser App neu, damit sie aufräumt.`
              : `Die App hat nichts angefasst: ${by} in der Gruppe von ${name} ist diese App selbst.`,
        docker_unreachable: (name: string) => `Docker antwortete nicht. Die App hat ${name} nicht angehalten.`,
        container_stop_failed: (name: string) => `${name} ließ sich nicht anhalten. Die App hat keine Daten angefasst.`,
        container_stop_failed_group: (name: string) =>
          `${name} ließ sich nicht anhalten. Die App hat keine Daten angefasst und die schon angehaltenen Container wieder gestartet.`,
        container_gone: (name: string) => `${name} gibt es in Docker nicht mehr; die App räumt ohne Anhalten auf.`,
        container_gone_before_start: (name: string) => `${name} wurde gelöscht, während er angehalten war; die App konnte ihn nicht wieder starten.`,
        container_recreated: (name: string) =>
          `${name} wurde neu angelegt, während er angehalten war (zum Beispiel durch ein Update). Die App hat den neuen Container gestartet.`,
        container_started_meanwhile: (name: string) => `${name} wurde gestartet, während er angehalten war, nicht von der App.`,
        /** The crash list holds what any run stopped, a restore's too. */
        container_restarted_after_crash: (name: string) =>
          `${name} war von der App noch angehalten, als sie neu startete. Die App hat ihn wieder gestartet.`,
      },
      // The whole restore of a container (4d); `path` and `aside` as the app wrote them.
      whole_restore_set_aside: (path: string, aside: string) => `${path} liegt jetzt als ${aside}.`,
      whole_restore_deleted: (path: string) => `${path} gelöscht (ohne Sicherheitskopie).`,
      whole_restore_done: (name: string) => `${name} ganz zurückgespielt.`,
      /** `phase` is data phase. */
      whole_restore_failed: (path: string, phase: 'rename' | 'delete' | 'restore') =>
        phase === 'rename'
          ? `Umbenennen von ${path} scheiterte.`
          : phase === 'delete'
            ? `Löschen von ${path} scheiterte.`
            : `Zurückspielen von ${path} scheiterte.`,
      /** whole_restore_failed with data phase 'start': the run touched nothing (not wired, or the group layer threw first). */
      whole_restore_not_begun: (name: string) =>
        `Die App hat das Zurückspielen von ${name} nicht begonnen; nichts wurde angefasst. Im Log des Containers steht mehr.`,
      whole_restore_undone: (path: string) => `${path} ist wieder wie vorher.`,
      whole_restore_partial_aside: (path: string, aside: string) => `Das halb Zurückgespielte von ${path} liegt als ${aside}.`,
      whole_restore_undo_failed: (aside: string, gone: boolean) =>
        gone ? `${aside} ist nicht mehr da; die alten Daten ließen sich nicht zurückholen.` : `${aside} ließ sich nicht zurückbenennen; die alten Daten liegen dort.`,
      /**
       * `name`: the container whose data are not whole (the step's itemName); `others`: the rest of data names, those that
       * stay off because they need it. A container that was off before stays off after; so the sentence says to start it.
       */
      whole_restore_left_off: (name: string, ...others: string[]) =>
        others.length === 0
          ? `${name} bleibt aus: Seine Daten sind nicht vollständig zurück. Spiel den Stand noch einmal zurück und starte ${name} danach in Unraid.`
          : others.length === 1
            ? `${name} bleibt aus: Seine Daten sind nicht vollständig zurück. Auch ${others[0]} bleibt aus, weil er ${name} braucht. Spiel den Stand von ${name} noch einmal zurück und starte danach beide in Unraid.`
            : `${name} bleibt aus: Seine Daten sind nicht vollständig zurück. Auch ${others.join(', ')} bleiben aus, weil sie ${name} brauchen. Spiel den Stand von ${name} noch einmal zurück und starte danach alle in Unraid.`,
      whole_restore_changed: wholeRestoreChanged,
      /** whole_restore_changed with data open: another whole restore was not finished (its journal is open). */
      whole_restore_open:
        'Ein früheres Zurückspielen eines ganzen Containers ist nicht abgeschlossen; die App hat nichts angefasst. Starte den Container dieser App neu, damit sie aufräumt, und versuch es dann noch einmal.',
      /**
       * whole_restore_changed with data open and cause: the way back at the start did not undo an interrupted whole
       * restore; `name` the journal's container, `by` the member in the way (data name, data by).
       */
      whole_restore_not_undone: {
        paused: (name: string, by: string) =>
          `Das unterbrochene Zurückspielen von ${name} ist noch nicht zurückgenommen: ${by} ist pausiert. Setze ${by} in Unraid fort oder halte ihn an, und starte dann den Container dieser App neu.`,
        stop: (name: string, by: string) =>
          `Das unterbrochene Zurückspielen von ${name} ist noch nicht zurückgenommen: ${by} ließ sich nicht anhalten. Halte ${by} in Unraid an, und starte dann den Container dieser App neu.`,
        docker: (name: string, _by: string) =>
          `Das unterbrochene Zurückspielen von ${name} ist noch nicht zurückgenommen: Docker hat nicht geantwortet. Starte den Container dieser App neu.`,
        own: (name: string, _by: string) =>
          `Das unterbrochene Zurückspielen von ${name} ist noch nicht zurückgenommen: Zu seiner Gruppe gehört diese App selbst. Nimm die Abhängigkeit unter „Docker“ heraus, und starte dann den Container dieser App neu.`,
      },
      whole_restore_kept_copy: 'Der Platz reicht jetzt; die App hat doch eine Sicherheitskopie behalten.',
      /** whole_restore_kept_copy with data unknown: the size or the free space could not be told. */
      whole_restore_kept_copy_unknown: 'Die App konnte nicht feststellen, ob der Platz reicht. Die Sicherheitskopie bleibt deshalb.',
      /** With data template; without it the template is not back. */
      whole_restore_container_gone: wholeGoneAfter,
      whole_restore_container_gone_no_template: wholeGoneNoTemplate,
      template_written: (name: string) => `Unraid-Vorlage von ${name} wieder angelegt.`,
      template_write_failed: (name: string) => `Die Unraid-Vorlage von ${name} ließ sich nicht anlegen. Die Daten sind zurück.`,
      /** template_write_failed with data alone („nur Docker“): no data came with it. */
      template_write_failed_alone: (name: string) => `Die Unraid-Vorlage von ${name} ließ sich nicht anlegen.`,
      template_kept: (name: string) => `Die Unraid-Vorlage von ${name} ist schon da. Die App hat nichts geändert.`,
      template_install_next: (name: string) =>
        `${name} gibt es in Docker nicht. Leg ihn in Unraid neu an: „Apps“, „Previous Apps“ (dort lassen sich mehrere anhaken), oder „Docker“, „Container hinzufügen“, bei „Vorlage“ my-${name} wählen, „Anwenden“. Unraid lädt dabei das Image neu.`,
      template_not_mounted: (name: string) =>
        `Die Unraid-Vorlage von ${name} wurde nicht angelegt: Die Einbindung „Unraid-Vorlagen“ fehlt. Unter „Docker“ steht, wie du sie hinzufügst.`,
      template_not_in_state: (name: string) =>
        `In diesem Stand von ${name} liegt keine Unraid-Vorlage, oder sie ließ sich nicht lesen. Die App hat nichts angelegt.`,
      // VMs (Etappe 5, Design 10): each sentence names the VM itself.
      vm_shut_down: (name: string, seconds: number) => `${name} heruntergefahren (${seconds} s).`,
      vm_forced_off: (name: string, minutes: number) =>
        `${name} fuhr nicht in ${minutesOf(minutes)} herunter; die App hat sie hart ausgeschaltet, so wie eingestellt.`,
      vm_shutdown_timeout: (name: string, minutes: number) =>
        `${name} fuhr nicht in ${minutesOf(minutes)} herunter. Die App hat sie nicht gesichert; sie läuft weiter.`,
      vm_off_after_giving_up: (name: string) => `${name} fuhr doch noch herunter, nachdem die App aufgegeben hatte. Die App hat sie wieder gestartet.`,
      vm_was_off: (name: string) => `${name} war schon aus; gesichert ohne Herunterfahren, bleibt aus.`,
      vm_started: (name: string) => `${name} wieder gestartet.`,
      vm_start_failed: (name: string) =>
        `${name} ließ sich nicht wieder starten. Starte sie in Unraid unter „VMs“; dort siehst du, woran es liegt.`,
      vm_gone: (name: string) => `${name} gibt es in Unraid nicht mehr; nichts gesichert.`,
      vm_gone_before_start: (name: string) => `${name} wurde während des Backups gelöscht; die App konnte sie nicht wieder starten.`,
      vm_paused: (name: string) => `${name} ist pausiert; die App hat sie nicht angefasst und nicht gesichert.`,
      vm_suspended: (name: string) => `${name} schläft; die App hat sie nicht angefasst und nicht gesichert.`,
      vm_crashed: (name: string) =>
        `${name} ist abgestürzt; die App hat sie nicht angefasst und nicht gesichert. Schalte sie in Unraid aus oder starte sie neu.`,
      vm_managed_save: (name: string) =>
        `${name} hat einen gespeicherten Arbeitsspeicher. Die Platten allein passen nicht dazu; die App hat ${name} nicht gesichert. Starte sie einmal und fahr sie herunter.`,
      vm_state_unknown: (name: string) => `Die VM-Verwaltung nennt für ${name} keinen bekannten Zustand; nichts gesichert.`,
      /** In the words of the row (t.vms.row.temporary). */
      vm_transient: (name: string) =>
        `${name} ist in Unraid nur vorübergehend angelegt; die App sichert nur VMs, die Unraid dauerhaft kennt, und hat ${name} nicht angefasst.`,
      /** `file`: the file restic could not read; '' when restic named none. */
      vm_disk_unreadable: (name: string, file: string) =>
        `${name}: ${file === '' ? 'eine Datei' : file} ließ sich nicht lesen. Dieses Backup ist unvollständig und zählt nicht; die App versucht es beim nächsten Lauf wieder.`,
      /** `reason` is the VmDiskStatus of data; the words are those of the row (t.vms.disks.status) without what follows from it. */
      vm_file_problem: (name: string, path: string, reason: string) =>
        reason === 'not_allowed'
          ? `Eine Datei von ${name} liegt an einem Ort, den die App nicht sichert: ${path}. Die App hat ${name} nicht heruntergefahren und nicht gesichert.`
          : `${path} von ${name}: ${(vmDiskReasonTexts as Record<string, string>)[reason] ?? reason}. Die App hat ${name} nicht heruntergefahren und nicht gesichert.`,
      vm_file_missing: (name: string, path: string) =>
        `Die Start-Einstellungen (NVRAM) von ${name} fehlen unter ${path}. Die App hat ${name} nicht heruntergefahren und nicht gesichert.`,
      /** `places`: the places the app looked at, joined with a comma. */
      vm_tpm_missing: (name: string, places: string) =>
        `${name} hat einen TPM-Chip, aber die App findet seinen Zustand nicht (gesucht: ${places}). Ohne ihn verlangt Windows nach dem Zurückspielen den BitLocker-Schlüssel; die App hat ${name} deshalb nicht gesichert.`,
      vm_description_unreadable: (name: string) => `Die Einstellungen von ${name} kann die App nicht lesen; nichts gesichert.`,
      /** `reason` is data reason ('iso', 'passthrough', 'elsewhere' or 'hostdev'); `path` for a device: its label. */
      vm_disk_not_saved: (path: string, reason: string) =>
        `Nicht gesichert: ${path} (${(vmNotSavedReasonTexts as Record<string, string>)[reason] ?? reason}).`,
      vm_no_disk: (name: string) =>
        `${name} hat keine Plattendatei, die die App sichern kann; gesichert sind nur Einstellungen, NVRAM und TPM-Zustand.`,
      vm_has_snapshots: (name: string) =>
        `${name} hat Snapshots. Gesichert ist die ganze Kette der Platten; ob Unraid die Snapshots nach dem Zurückspielen wieder kennt, ist nicht geprüft.`,
      vm_snapshot_info_missing: (name: string) =>
        `Unraids Angaben zu den Snapshots von ${name} hat die App nicht gefunden; gesichert sind die Platten.`,
      vm_meta_failed: (name: string) => `Einstellungen, NVRAM oder TPM-Zustand von ${name} ließen sich nicht bereitlegen; nichts gesichert.`,
      vm_started_meanwhile: (name: string) =>
        `${name} wurde während des Backups gestartet, nicht von der App. Dieser Stand kann uneinheitlich sein.`,
      vm_restore_incomplete: (name: string) =>
        `${name} wurde unvollständig zurückgespielt; die App sichert sie nicht, bis sie ganz zurückgespielt ist.`,
      vm_restore_memo_unreadable: (name: string) =>
        `Die App kann gerade nicht lesen, ob das Zurückspielen einer VM noch offen ist, und hat ${name} darum nicht gesichert. Starte den Container neu; dann räumt die App auf.`,
      libvirt_unreachable: (name: string) => `Die VM-Verwaltung antwortete nicht. Die App hat ${name} nicht heruntergefahren und nicht gesichert.`,
      vm_restarted_after_crash: (name: string) =>
        `${name} war von einem Backup noch heruntergefahren, als die App neu startete. Die App hat sie wieder gestartet.`,
      /** `time`: the time of the state as the page words it (formatStateTime). */
      vm_restored: (name: string, time: string) => `${name} ganz zurückgespielt: Stand vom ${time}.`,
      vm_defined: (name: string) => `${name} in Unraid neu angelegt aus den gesicherten Einstellungen.`,
      /** `back` and `notYet`: file names, joined with a comma. */
      vm_restore_interrupted: (name: string, back: string, notYet: string) =>
        `Das Zurückspielen von ${name} wurde unterbrochen. Schon zurück: ${back}. Noch nicht: ${notYet}. ${name} bleibt aus.`,
      vm_restore_tpm_failed: (name: string) =>
        `Der TPM-Zustand von ${name} ließ sich nicht zurücklegen. ${name} bleibt aus; startest du sie trotzdem, kann Windows den BitLocker-Schlüssel verlangen.`,
      vm_restore_no_manifest: (name: string) =>
        `Dieser Stand von ${name} enthält keine Angaben zum Zurückspielen; die App hat nichts angefasst.`,
      vm_restore_left_untouched: (name: string) => `${name} ist unverändert; die App hat nichts ersetzt.`,
      // The three steps of a run of the kind restore that say what the app did to the VM for the restore (JD52): format.ts
      // takes these for the codes vm_shut_down, vm_forced_off and vm_shutdown_timeout there; they are no codes of their own.
      vm_shut_down_restore: (name: string, seconds: number) => `${name} für das Zurückspielen heruntergefahren (${seconds} s).`,
      vm_forced_off_restore: (name: string, minutes: number) =>
        `${name} fuhr nicht in ${minutesOf(minutes)} herunter; die App hat sie für das Zurückspielen hart ausgeschaltet.`,
      vm_shutdown_timeout_restore: (name: string) => `${name} fuhr nicht herunter; die App hat nichts zurückgespielt, sie läuft weiter.`,
      // The other steps of the hold in a run of the kind restore (B7): format.ts takes these for the codes of the same
      // name without „_restore“ there; they are no codes of their own.
      vm_gone_restore: (name: string) => `${name} gibt es in Unraid nicht mehr; nichts zurückgespielt.`,
      vm_gone_before_start_restore: (name: string) =>
        `${name} wurde während des Zurückspielens gelöscht; die App konnte sie nicht wieder starten.`,
      vm_paused_restore: (name: string) => `${name} ist pausiert; die App hat sie nicht angefasst und nicht zurückgespielt.`,
      vm_suspended_restore: (name: string) => `${name} schläft; die App hat sie nicht angefasst und nicht zurückgespielt.`,
      vm_crashed_restore: (name: string) =>
        `${name} ist abgestürzt; die App hat sie nicht angefasst und nicht zurückgespielt. Schalte sie in Unraid aus oder starte sie neu.`,
      vm_state_unknown_restore: (name: string) => `Die VM-Verwaltung nennt für ${name} keinen bekannten Zustand; nichts zurückgespielt.`,
      vm_started_meanwhile_restore: (name: string) =>
        `${name} wurde während des Zurückspielens gestartet, nicht von der App. Was zurückgespielt ist, kann deshalb uneinheitlich sein.`,
      libvirt_unreachable_restore: (name: string) =>
        `Die VM-Verwaltung antwortete nicht. Die App hat ${name} nicht heruntergefahren und nichts zurückgespielt.`,
      /**
       * vm_restore_not_off (B1): the VM did not stay off while it was restored. `untouched` (data untouched): before
       * anything was replaced; without it vm_restore_interrupted follows. It may have been started, removed or changed.
       */
      vm_restore_not_off: (name: string, untouched: boolean) =>
        untouched
          ? `${name} blieb während des Zurückspielens nicht ausgeschaltet (jemand hat sie gestartet oder in Unraid geändert). Die App hat nichts ersetzt.`
          : `${name} blieb während des Zurückspielens nicht ausgeschaltet (jemand hat sie gestartet oder in Unraid geändert).`,
      /**
       * vm_restore_other_open (B6): `other` the VM of the open memo (data name); null when the memo cannot be read. The
       * open memo may be this VM's own (an earlier run of it), so the sentence speaks of no „other“ VM. Only a start of
       * the app closes such a memo (undoInterruptedVmRestore): the sentence says so.
       */
      vm_restore_other_open: (name: string, other: string | null) =>
        other === null
          ? `Ein früheres Zurückspielen einer VM ist nicht abgeschlossen. Solange spielt die App keine VM zurück; sie hat ${name} jetzt nicht angefasst. Starte den Container dieser App neu, damit sie aufräumt, und versuch es dann noch einmal.`
          : `Ein früheres Zurückspielen von ${other} ist nicht abgeschlossen. Solange spielt die App keine VM zurück; sie hat ${name} jetzt nicht angefasst. Starte den Container dieser App neu, damit sie aufräumt, und versuch es dann noch einmal.`,
      /** whole_restore_failed with data phase 'swap' (B11), a whole VM only: the first replace failed, nothing changed. */
      whole_restore_swap_failed: (name: string) =>
        `Das Ersetzen der Platten von ${name} scheiterte beim ersten Schritt. Nichts wurde verändert.`,
    },
    /**
     * The steps of a run of the kind restore that a backup shares, told for a restore: nothing tries it again, and once
     * something may have been written the step names where (`destination`).
     */
    restoreRun: {
      written: (place: string) => `Was schon zurückgeholt war, liegt in ${place}.`,
      cancelled: (place: string) =>
        `Abgebrochen. Was schon zurückgeholt war, liegt in ${place}. Die Datei, an der die App gerade schrieb, kann unvollständig sein.`,
      cancelledNothing: 'Abgebrochen. Es wurde nichts zurückgeholt.',
      interrupted: (place: string) =>
        `Unterbrochen, weil die App angehalten oder neu gestartet wurde. Was schon zurückgeholt war, liegt in ${place}; die Datei, an der die App gerade schrieb, kann unvollständig sein.`,
      interruptedNothing: 'Unterbrochen, weil die App angehalten oder neu gestartet wurde. Es wurde nichts zurückgeholt.',
      /**
       * A whole container (4d) whose run a restart of the app ended after it had begun; the start of the app cleaned up.
       * Here, not in t.restore: the program spreads t.restore and never plays a whole container back.
       */
      wholeInterrupted: 'Das Zurückspielen wurde durch einen Neustart der App unterbrochen. Was die App danach aufgeräumt hat, steht im Protokoll.',
      /** interrupted written by the server at its next start (no folder name): what the run had done is not known. */
      interruptedUnknown:
        'Unterbrochen, weil die App angehalten oder neu gestartet wurde. Was schon zurückgeholt war, liegt an dem Ort, den die Zeile zum Beginn nennt; die Datei, an der die App gerade schrieb, kann unvollständig sein. Hol es noch einmal zurück.',
      unreachable: 'Das Ziel ist nicht erreichbar. Es wurde nichts zurückgeholt.',
      unreachableTimedOut: (limit: string) => `Das Ziel hat nicht innerhalb von ${limit} geantwortet. Es wurde nichts zurückgeholt.`,
      hostKeyChanged: 'Das Ziel meldet sich mit einem anderen Schlüssel als bisher. Es wurde nichts zurückgeholt.',
      hostKeyChangedStoragebox: 'Die Storage Box meldet sich mit einem anderen Schlüssel als bisher. Es wurde nichts zurückgeholt.',
      /** The reasons of a backup that speak of a backup or of a next run, told for a restore. */
      stalled: (limit: string) => `${limit} lang ging nichts voran. Die App hat das Zurückholen deshalb beendet.`,
      stalledUnnamed: 'Es ging zu lange nichts voran. Die App hat das Zurückholen deshalb beendet.',
      targetFull: 'Kein Platz mehr: Der Ort, an den zurückgeholt wird, oder der Datenordner der App ist voll.',
    },
    /**
     * The sentences of a run of the kind delete_states (F12). Its title is runTitle(kinds.delete_states, scopeName), without a
     * known folder only „Stände löschen"; before each sentence, as everywhere, „Fotos → SFTP: ".
     */
    statesDeletion: {
      /** delete_failed, forgetBegan 0, without refused. */
      failed: (reason: string) => `Stände löschen fehlgeschlagen. ${reason} Es wurde nichts gelöscht.`,
      /** delete_failed, forgetBegan 1. */
      failedPartly: (reason: string) =>
        `Stände löschen fehlgeschlagen. ${reason} Ein Teil der angehakten Stände kann schon gelöscht sein; die Liste der Stände zeigt, welche noch da sind.`,
      refusedChanged: 'Nichts gelöscht: Die Stände im Ziel passten nicht mehr zur Auswahl.',
      refusedLastState: 'Nichts gelöscht: Danach wäre kein Stand geblieben, und das war nicht bestätigt.',
      refusedName: 'Nichts gelöscht: Der eingetippte Name passte nicht zu den Ständen im Ziel.',
      refusedOtherHost:
        'Nichts gelöscht: Mindestens ein angehakter Stand stammt von einem anderen Server oder von diesem unter einem früheren Namen. Solche Stände löscht die App nicht.',
      /** delete_timed_out, the limit from limitSeconds. */
      timedOut: (limit: string) =>
        `Die App hat das Löschen der Stände nach ${limit} beendet, bevor es fertig war. Ein Teil der angehakten Stände kann schon gelöscht sein; die Liste der Stände zeigt, welche noch da sind.`,
      /** delete_timed_out whose step names no limit: no number. */
      timedOutUnnamed:
        'Die App hat das Löschen der Stände beendet, bevor es fertig war. Ein Teil der angehakten Stände kann schon gelöscht sein; die Liste der Stände zeigt, welche noch da sind.',
      unreachable: 'Das Ziel ist nicht erreichbar. Es wurde nichts gelöscht.',
      unreachableTimedOut: (limit: string) => `Das Ziel hat nicht innerhalb von ${limit} geantwortet. Es wurde nichts gelöscht.`,
      interrupted:
        'Das Löschen der Stände wurde unterbrochen, weil die App angehalten oder neu gestartet wurde. Ob schon Stände gelöscht sind, zeigt die Liste der Stände.',
      /** The reason stalled of a backup speaks of a next run; nothing tries a deletion again. */
      stalled: (limit: string) => `${limit} lang ging nichts voran. Die App hat das Löschen deshalb beendet.`,
      stalledUnnamed: 'Es ging zu lange nichts voran. Die App hat das Löschen deshalb beendet.',
    },
    /** Why a backup failed. */
    reasons: {
      wrong_password: 'Das Backup-Passwort passt nicht zum Ziel.',
      repo_missing: 'Am Ziel liegt kein Backup mehr.',
      locked: 'Das Ziel ist gesperrt.',
      not_installed: 'Das Backup-Programm fehlt im Container.',
      killed: 'Das Backup-Programm wurde vom Server beendet, vermutlich wegen zu wenig Arbeitsspeicher.',
      // restic's "no space left on device" can come from its cache in the app's data folder too.
      target_full: 'Kein Platz mehr: Das Ziel oder der Datenordner der App ist voll.',
      timed_out: 'Keine Antwort in der vorgesehenen Zeit.',
      // The app ended it, not the owner: not "Abgebrochen", the word of a cancel.
      stalled: 'Es ging zu lange nichts voran. Die App hat das Backup deshalb beendet; der nächste Lauf versucht es wieder.',
      upload_limit: 'Google nimmt gerade nichts mehr an: Entweder sind heute schon 750 GB hochgeladen, oder es waren zu viele Anfragen in kurzer Zeit. Der nächste Lauf macht weiter.',
      other: 'Unerwarteter Fehler.',
    } satisfies Record<FailureReason, string>,
    /** The reasons that come with their limit, as formatLimit names it. */
    limitReasons: {
      timed_out: (limit: string) => `Keine Antwort innerhalb von ${limit}.`,
      stalled: (limit: string) =>
        `${limit} lang ging nichts voran. Die App hat das Backup deshalb beendet; der nächste Lauf versucht es wieder.`,
    } satisfies Record<Extract<FailureReason, 'timed_out' | 'stalled'>, (limit: string) => string>,
    /** Teil 5: Nebensätze ohne Punkt für copy_direct und copy_first_refused (Design 10, CP9). */
    copyDirectReasons: {
      source_unreachable: (p) => `${p.source} ist nicht erreichbar`,
      source_usb_missing: (p) => `die USB-Platte ${p.source} fehlt`,
      source_no_state: (p) => `${p.source} hat noch keinen vollständigen Stand`,
      source_too_old: (p) => `der jüngste Stand in ${p.source} ist vom ${p.stateTime} und damit älter als ein Rhythmus von ${p.target}`,
      source_failed: (p) => `das Backup nach ${p.source} ist eben gescheitert`,
      not_combinable: (p) => `die App kann ${p.source} und ${p.target} nicht zugleich öffnen`,
      group: (p) => `${p.by} aus derselben Gruppe lässt sich nicht kopieren`,
    } satisfies Record<CopyDirectReason, (p: { source: string; target: string; stateTime: string; by: string }) => string>,
    /** Teil 5, CP17: Nebensätze ohne Punkt für copy_failed. */
    copyFailReasons: {
      wrong_password: (source, target) => `das Backup-Passwort passt nicht zu ${source} oder ${target}`,
      repo_missing: (source, target) => `in ${source} oder ${target} liegt kein Backup mehr`,
      locked: (_source, _target) => 'ein Ziel ist gesperrt',
      not_installed: (_source, _target) => 'das Backup-Programm fehlt im Container',
      killed: (_source, _target) => 'das Backup-Programm wurde vom Server beendet, vermutlich wegen zu wenig Arbeitsspeicher',
      target_full: (_source, target) => `${target} oder der Datenordner der App ist voll`,
      timed_out: (_source, target) => `${target} hat nicht in der vorgesehenen Zeit geantwortet`,
      stalled: (_source, target) => `beim Hochladen nach ${target} ging zu lange nichts voran`,
      upload_limit: (_source, _target) => 'Google nimmt gerade nichts mehr an (Tagesgrenze oder zu viele Anfragen)',
      other: (_source, _target) => 'Grund unbekannt',
      source_unreachable: (source) => `${source} antwortet nicht`,
      target_unreachable: (_source, target) => `${target} antwortet nicht`,
    } satisfies Record<CopyFailReason, (source: string, target: string) => string>,
    /** Teil 5, CP17: die Gründe mit ihrer Grenze, wie formatLimit sie nennt. */
    copyLimitReasons: {
      timed_out: (target: string, limit: string) => `${target} hat nicht innerhalb von ${limit} geantwortet`,
      stalled: (target: string, limit: string) => `beim Hochladen nach ${target} ging ${limit} lang nichts voran`,
    },
  },
  /**
   * Why a message could not be delivered, as a part of a sentence without advice (Design 11.4, last paragraph): in the log
   * (notifyNotDelivered) and on the card of a channel.
   */
  notifyFailureShort: {
    mail_address_unknown: 'die Verbindung zum Mailserver klappt nicht',
    mail_unreachable: 'der Mailserver antwortet nicht',
    mail_timeout: 'der Mailserver antwortet nicht rechtzeitig',
    mail_tls_failed: 'die Verbindung zum Mailserver klappt nicht',
    mail_cert_untrusted: 'das Zertifikat wird nicht anerkannt',
    mail_cert_name: 'das Zertifikat wird nicht anerkannt',
    mail_cert_expired: 'das Zertifikat wird nicht anerkannt',
    mail_cert_changed: 'das Zertifikat wird nicht anerkannt',
    mail_no_starttls: 'die Verbindung zum Mailserver klappt nicht',
    mail_auth_unsupported: 'die Verbindung zum Mailserver klappt nicht',
    mail_auth_failed: 'die Anmeldung wurde abgelehnt',
    mail_auth_required: 'die Verbindung zum Mailserver klappt nicht',
    mail_sender_refused: 'der Absender wird abgelehnt',
    mail_recipient_refused: 'der Empfänger wird abgelehnt',
    mail_refused: 'die Nachricht wird abgelehnt',
    mail_busy: 'der Mailserver ist beschäftigt',
    mail_protocol: 'die Verbindung zum Mailserver klappt nicht',
    ha_address_unknown: 'die Verbindung zu Home Assistant klappt nicht',
    ha_unreachable: 'Home Assistant antwortet nicht',
    ha_timeout: 'Home Assistant antwortet nicht rechtzeitig',
    ha_tls_failed: 'die Verbindung zu Home Assistant klappt nicht',
    ha_cert_untrusted: 'das Zertifikat wird nicht anerkannt',
    ha_cert_name: 'das Zertifikat wird nicht anerkannt',
    ha_cert_expired: 'das Zertifikat wird nicht anerkannt',
    ha_cert_changed: 'das Zertifikat wird nicht anerkannt',
    ha_not_ha: 'die Verbindung zu Home Assistant klappt nicht',
    ha_token_refused: 'Home Assistant lehnt den Zugangsschlüssel ab',
    ha_forbidden: 'die Verbindung zu Home Assistant klappt nicht',
    ha_service_missing: 'Home Assistant kennt das Ziel nicht mehr',
    ha_no_services: 'die Verbindung zu Home Assistant klappt nicht',
    ha_error: 'die Verbindung zu Home Assistant klappt nicht',
    telegram_address_unknown: 'die Verbindung zu Telegram klappt nicht',
    telegram_unreachable: 'Telegram antwortet nicht',
    telegram_timeout: 'Telegram antwortet nicht rechtzeitig',
    telegram_tls_failed: 'die Verbindung zu Telegram klappt nicht',
    telegram_token_refused: 'Telegram lehnt den Zugangsschlüssel ab',
    telegram_chat_not_found: 'Telegram kennt den Chat nicht',
    telegram_blocked: 'der Bot darf in den Chat nicht schreiben',
    telegram_busy: 'Telegram ist beschäftigt',
    telegram_in_use: 'die Verbindung zu Telegram klappt nicht',
    telegram_no_chats: 'die Verbindung zu Telegram klappt nicht',
    telegram_error: 'die Verbindung zu Telegram klappt nicht',
    push_address_unknown: 'die Adresse des Dienstes gibt es nicht',
    push_unreachable: 'der Dienst antwortet nicht',
    push_timeout: 'der Dienst antwortet nicht rechtzeitig',
    push_tls_failed: 'die verschlüsselte Verbindung klappt nicht',
    push_token_refused: 'der Dienst lehnt den Zugang ab',
    push_not_found: 'der Dienst kennt das Ziel nicht',
    push_busy: 'der Dienst ist beschäftigt',
    push_error: 'die Verbindung zum Dienst klappt nicht',
    expired: 'die App war zu lange beendet',
  } satisfies Record<NotifyFailureCode, string>,
  settings: {
    title: 'Einstellungen',
    /** Etappe 14: the language of the app and of its messages, one for the whole server. */
    language: {
      title: 'Sprache',
      text: 'In dieser Sprache zeigt die App alles an und schreibt ihre Nachrichten. Nach dem Wechsel lädt die Seite neu.',
    },
    /** Etappe 11: the six bands (T5.2, T5.3, T5.5). */
    bands: {
      openAll: 'Alle aufklappen',
      closeAll: 'Alle zuklappen',
      schedule: 'Zeitplan',
      security: 'Sicherheit',
      help: 'Hilfe',
      targetsError: 'Die Ziele lassen sich gerade nicht laden.',
      targetsLine: (n: number, needy: number) =>
        `${n === 1 ? '1 Ziel' : `${n} Ziele`}${needy === 0 ? '' : needy === 1 ? ', 1 braucht dich' : `, ${needy} brauchen dich`}`,
      scheduleError: 'Der Zeitplan lässt sich gerade nicht laden.',
      scheduleLine: (rhythm: string, catchUp: boolean) =>
        `${rhythm} · ${catchUp ? 'verpasste Backups werden nachgeholt' : 'verpasste Backups werden nicht nachgeholt'}`,
      notifyError: 'Die Benachrichtigungen lassen sich gerade nicht laden.',
      notifyNone: 'Noch nichts eingerichtet.',
      channel: {
        email: { on: 'E-Mail an', off: 'E-Mail aus', none: 'E-Mail nicht eingerichtet', failing: 'E-Mail kommt nicht an' },
        ha: { on: 'Home Assistant an', off: 'Home Assistant aus', none: 'Home Assistant nicht eingerichtet', failing: 'Home Assistant kommt nicht an' },
        /** Named in the line only once Telegram is set up. */
        telegram: { on: 'Telegram an', off: 'Telegram aus', none: 'Telegram nicht eingerichtet', failing: 'Telegram kommt nicht an' },
        ntfy: { on: 'ntfy an', off: 'ntfy aus', none: 'ntfy nicht eingerichtet', failing: 'ntfy kommt nicht an' },
        gotify: { on: 'Gotify an', off: 'Gotify aus', none: 'Gotify nicht eingerichtet', failing: 'Gotify kommt nicht an' },
        discord: { on: 'Discord an', off: 'Discord aus', none: 'Discord nicht eingerichtet', failing: 'Discord kommt nicht an' },
      },
      securityOk: 'Backup-Passwort gesetzt · Notfallschlüssel bestätigt',
      securityKeyOpen: 'Backup-Passwort gesetzt · Notfallschlüssel noch nicht bestätigt',
      securityNoPassword: 'Noch kein Backup-Passwort.',
      accountLine: (username: string | null, version: string) =>
        username === null ? `Version ${version}` : `Angemeldet als ${username} · Version ${version}`,
      helpLine: 'Im Notfall, Passwort vergessen, Aktualisieren',
      helpAll: 'Alle Hilfethemen',
    },
    /** Etappe 11: the table „Zeitplan je Art“ (T5.4, T5.5). */
    table: {
      title: 'Zeitplan je Art',
      target: 'Ziel',
      not: 'nicht',
      /** A kind without times of its own runs at its target's: the target by name, then those times. */
      likeTarget: (target: string, times: string) => `${target} · ${times}`,
      /** The same read out, where the name of the cell has said the target already (`cell`). */
      likeTargetSpoken: (times: string) => `${times}, die Zeiten des Ziels`,
      cell: (area: string, target: string, text: string) => `${area} nach ${target}: ${text}`,
      lead: 'Eigene Zeitpläne für ein Ziel oder eine Art stellst du unter \u201eZiele\u201c ein.',
      toTable: 'Zur Tabelle \u201eZeitplan je Art\u201c',
    },
    /** Etappe 11: the entry to the Google access among the targets (T5.4). */
    googleEntry: { change: 'Google-Zugang ändern' },
    targets: {
      title: 'Ziele',
      /** Lines of a card for a kind with something of its own: its schedule, and apart from it its numbers. */
      kindSchedule: (area: string, rhythm: string) => `Zeitplan für ${area}: ${rhythm}`,
      kindKeeps: (area: string, d: number, w: number, m: number) =>
        `Aufbewahrung für ${area}: ${d} tägliche, ${w} wöchentliche, ${m} monatliche Stände`,
      reachable: 'erreichbar',
      unreachable: 'nicht erreichbar',
      /** Etappe 13 (A4): behind the state of a target while a new check of it is out; the card shows the last one. */
      checkingAgain: 'wird neu geprüft …',
      /** A value that is not known: an en dash. */
      unknown: '\u2013',
      empty: 'Noch kein Ziel.',
      add: 'Ziel hinzufügen',
      addSubmit: 'Ziel anlegen',
      remove: 'Entfernen',
      inUse: 'wird verwendet',
      /** The line „Aufgeräumt": no clean-up yet, and while a run cleans the target up. */
      neverPruned: 'noch nie',
      prunedLine: (when: string) => `Aufgeräumt: ${when}`,
      pruning: 'wird aufgeräumt …',
      prune: 'Jetzt aufräumen',
      /** The question before cleaning up, with German quotation marks on both sides. */
      pruneTitle: (name: string) => `\u201e${name}\u201c jetzt aufräumen?`,
      /** `overInternet`: only the target's own scheduled backup cleans it up by itself. */
      pruneText: (overInternet: boolean) =>
        `Aufräumen gibt Speicherplatz frei, den entfernte und gelöschte Stände noch belegen. Sind nur wenige Stände entfernt worden, wird dabei oft noch nichts frei. ${overInternet ? 'In seinem geplanten Backup räumt die App dieses Ziel von selbst auf' : 'Nach einem Backup räumt die App von selbst auf'}, wenn das letzte Aufräumen etwa eine Woche her ist. Meist dauert es wenige Minuten, bei einem großen Ziel kann es eine Stunde oder länger dauern. So lange warten alle Backups, und das Aufräumen lässt sich nicht abbrechen. Ob es geklappt hat, steht danach im Protokoll.`,
      pruneSubmit: 'Jetzt aufräumen',
      pruneStarting: 'Aufräumen wird gestartet …',
      /** Not errorCodeTexts.target_unreachable: that one speaks of removing a folder. */
      pruneUnreachable: 'Das Ziel ist nicht erreichbar. Ist die Platte eingehängt? Es wurde nichts aufgeräumt.',
      /** Not errorCodeTexts.target_timed_out, for the same reason. */
      pruneTimedOut:
        'Das Ziel hat nicht rechtzeitig geantwortet. Prüf, ob die Platte eingehängt ist, und versuch es noch einmal. Es wurde nichts aufgeräumt.',
      /** The same two for a target over the internet. */
      pruneUnreachableRemote: 'Das Ziel ist nicht erreichbar. Prüf die Verbindung. Es wurde nichts aufgeräumt.',
      pruneTimedOutRemote:
        'Das Ziel hat nicht rechtzeitig geantwortet. Prüf die Verbindung und versuch es noch einmal. Es wurde nichts aufgeräumt.',
      pruneHeld: pruneHeldText,
      /** The server found fewer states than it expects: the dialog stays open and asks once more. */
      pruneMissing: pruneMissingText,
      pruneAnyway: 'Trotzdem aufräumen',
      /** Under the list: what „belegt" counts; a clean-up does not change it. */
      usedNote:
        '\u201eBelegt\u201c zählt, was die vorhandenen Stände brauchen. Den Platz entfernter und gelöschter Stände gibt das Aufräumen frei.',
      /** The question before removing, with German quotation marks on both sides. */
      removeTitle: (name: string) => `\u201e${name}\u201c entfernen?`,
      removeText: 'Das Ziel verschwindet aus der App. Die Backups in dem Ordner bleiben liegen.',
      change: 'ändern',
      overallSchedule: 'Gesamtzeitplan',
      /** The stored schedule cannot be read: no rhythm to name. */
      scheduleUnreadable: 'nicht lesbar, bitte neu einstellen',
      followsOverall: (rhythm: string) => `Zeitplan wie Gesamtzeitplan: ${rhythm}`,
      own: (rhythm: string) => `Zeitplan: ${rhythm}`,
      uploadLimit: (mbit: string) => `Hochladen höchstens ${mbit}`,
      noUploadLimit: 'Hochladen ohne Grenze',
      keeps: (d: number, w: number, m: number) => `Aufbewahrung: ${d} tägliche, ${w} wöchentliche, ${m} monatliche Stände`,
      ownNumbersHas: (names: string) => `eigene Zahlen hat: ${names}`,
      space: (used: string, free: string) => `belegt ${used}, frei ${free}`,
      spaceFreeUnknown: (used: string) => `belegt ${used}, frei: unbekannt`,
      /** S3: a provider bills what is used; there is no free space to tell. */
      spaceByUse: (used: string) => `belegt ${used}, Platz nach Verbrauch`,
      /** The badge of a USB-Platte that is not reachable (yellow, not „nicht erreichbar"). */
      notPluggedIn: 'nicht angesteckt',
      usedBy: (names: string) => `Genutzt von: ${names}`,
      /** A target nothing uses yet: the line stays, so „ändern“ leads to „Was soll nach <Ziel>?“. */
      usedByNone: 'Genutzt von: noch nichts',
      olderStatesOf: (names: string) => `Ältere Stände von: ${names}`,
      showPublicKey: 'Öffentlichen Schlüssel anzeigen',
      addKinds: {
        local: 'Lokaler Ordner', usb: 'USB-Platte', nas: 'NAS oder PC im Heimnetz', storagebox: 'Hetzner Storage Box', sftp: 'SFTP',
        onedrive: 'OneDrive', gdrive: 'Google Drive', s3: 'S3-Speicher',
      },
      signinExpired: 'Anmeldung abgelaufen',
      reSignIn: 'Neu anmelden',
      reSignInTitle: (name: string) => `${name}: neu anmelden`,
      reSignInText: 'Melde dich mit demselben Microsoft-Konto an wie beim Anlegen dieses Ziels.',
      reSignInDone: 'Angemeldet. Das Ziel ist erreichbar.',
      reSignInDoneUnreachable: 'Angemeldet. Das Ziel ist gerade trotzdem nicht erreichbar; die App versucht es bei der nächsten Prüfung wieder.',
      /** The window „Neu anmelden" after Microsoft refused the new access twice in the check right after it. */
      reSignInStillRefused: 'Microsoft hat auch die neue Anmeldung abgelehnt. Wähle noch einmal \u201eBei Microsoft anmelden\u201c.',
      testSigninExpired: 'Die Anmeldung bei Microsoft ist abgelaufen. Wähle \u201eNeu anmelden\u201c.',
      /** A target in Google Drive: the badge when Google refuses the app's own access, and the sentences of its windows. */
      clientRefused: 'Zugang bei Google abgelehnt',
      reSignInTextGoogle: 'Melde dich mit demselben Google-Konto an wie beim Anlegen dieses Ziels.',
      reSignInStillRefusedGoogle: 'Google hat auch die neue Anmeldung abgelehnt. Wähle noch einmal \u201eBei Google anmelden\u201c.',
      reSignInClientRefused: 'Angemeldet, aber Google lehnt den Zugang der App ab. Prüf in der Google Cloud Console, ob die \u201eGoogle Drive API\u201c eingeschaltet ist und der Client noch besteht, und unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel.',
      testSigninExpiredGoogle: 'Die Anmeldung bei Google ist abgelaufen. Wähle \u201eNeu anmelden\u201c.',
      testClientRefused: 'Google lehnt den Zugang der App ab. Prüf unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist. Neu anmelden hilft hier nicht.',
      newTargetDefaults: (rhythm: string) =>
        `Sichert wie der Gesamtzeitplan (${rhythm}) und behält 7 tägliche, 4 wöchentliche, 12 monatliche Stände. Ändern kannst du das danach in der Liste.`,
      pruneDeferred: (target: string) => `Aufräumen verschoben: In \u201a${target}\u2018 läuft noch ein erstes Hochladen.`,
      removeOlderStates: (names: string) =>
        `Ältere Stände von ${names} liegen in diesem Ziel. Danach zeigt die App diese Stände nicht mehr an.`,
      /** „Verbindung testen" of a target over the internet: while the list is asked for again. */
      testing: 'Verbindung wird geprüft …',
      // Notfall und Pflege (Etappe 7, Design 2.4, 4.7, 4.10, 8; N4: t.targets is t.settings.targets).
      /** `time`: as „Aufgeräumt:" (formatClock), e.g. „heute 03:14". */
      appSettingsLine: (time: string) => `Einstellungen gesichert: ${time}`,
      appSettingsNever: 'Einstellungen gesichert: noch nicht',
      /** `day` of the lines: the date (formatDate). */
      check: {
        lineOk: (percent: number, day: string) => `Geprüft: Stichprobe ${percent} % am ${day}, in Ordnung`,
        lineNever: (day: string) => `Geprüft: noch nicht. Die erste Prüfung kommt am ${day}.`,
        /** Never checked and the date of the first check is already past. */
        lineNeverDue: 'Geprüft: noch nicht. Die erste Prüfung ist fällig; sie kommt mit dem nächsten passenden Backup oder mit „Jetzt prüfen“.',
        lineOpen: (day: string, done: number, parts: number) =>
          `Prüfung begonnen am ${day}: ${done} von ${parts} Teilen geprüft. Sie geht beim nächsten passenden Backup weiter oder mit „Jetzt prüfen“.`,
        /** Etappe 21: the last trial restore. */
        trialOk: (files: number, entries: number, day: string) =>
          `Zur Probe zurückgespielt: ${files === 1 ? 'eine Datei' : `${files} Dateien`} aus ${entries === 1 ? 'einem Eintrag' : `${entries} Einträgen`} am ${day}, in Ordnung`,
        trialBad: (day: string) => `Zur Probe zurückgespielt am ${day}: Nicht alle Dateien kamen richtig zurück. Im Protokoll steht, welche Einträge es betrifft.`,
        trialNever: 'Zur Probe zurückgespielt: noch nicht. Die App macht das einmal im Monat von selbst, zusammen mit einem Backup, oder jetzt mit „Jetzt prüfen“.',
        now: 'Jetzt prüfen',
        percent: 'Stichprobe',
        percentHint: 'So viel der gespeicherten Daten liest die App jeden Monat wirklich vom Ziel. Jeden Monat einen anderen Teil.',
        /** Only over the internet; `size`: formatBytes of downloadEstimateBytes. */
        download: (size: string) => `Jede Prüfung lädt etwa ${size} herunter, dazu die Verwaltungsdaten des Ziels.`,
        /** The red box of a damaged target (Design 4.10); `onlyTarget`: he has no other target. One string per paragraph. */
        damaged: {
          title: (target: string) => `„${target}“ ist beschädigt.`,
          body: (target: string, day: string, onlyTarget: boolean): string[] => [
            `Bei der Prüfung am ${day} hat die App in „${target}“ beschädigte Teile gefunden, auch beim zweiten Lesen. Welche Dateien betroffen sind, lässt sich nicht sicher sagen. Manche Stände lassen sich vielleicht nicht mehr ganz zurückholen.`,
            'Prüf zuerst, ob alle Platten deines Servers eingehängt sind (bei einer USB-Platte oder einem NAS: ob es läuft). Fehlt eine, sieht ein gesundes Backup beschädigt aus. Wähle danach „Jetzt prüfen“.',
            onlyTarget ? 'Das ist dein einziges Ziel. Leg bald ein zweites an.' : 'Deine anderen Ziele sind davon nicht betroffen.',
            'Reparieren kann die App ein Ziel nicht. Sie sichert weiter hinein, aber neue Backups können den Schaden erben. Aufräumen tut sie dort nicht mehr, damit nichts endgültig verschwindet.',
            `So fängst du neu an: Leg unter „Ziel hinzufügen“ ein neues Ziel in einem leeren Ordner an und hak es bei allen Einträgen an. Behalte „${target}“, bis das neue Ziel so viele Stände hat, wie du brauchst; dann entferne es. Brauchst du bis dahin etwas aus einem älteren Stand, hol es zuerst aus einem anderen Ziel.`,
          ],
        },
      },
      /** `day` as at the reasons (formatDayWord: „heute", „gestern", „am 3.12."). */
      otherWriterLine: (day: string, clock: string) => `In diesem Ziel sichert noch ein anderer Server, zuletzt ${day} um ${clock}.`,
      otherWriterAck: 'Der alte Server ist aus',
      /** The red box of a target another server took over; `day`: the date (formatDate). */
      takenOver: {
        line: (day: string, clock: string) =>
          `Ein anderer Server hat dieses Ziel am ${day} um ${clock} übernommen. Diese App sichert nicht mehr hierher.`,
        /** Opens the question of removing that is there. */
        remove: 'Ziel hier entfernen',
        /** Under „Ziel hier entfernen" while entries still use the target; `names`: the entries, as „Genutzt von:" has them. */
        removeBlocked: (names: string) => `Entfernen geht erst, wenn kein Eintrag mehr dieses Ziel nutzt. Genutzt von: ${names}.`,
      },
      /** The question before „Hier weiter sichern"; `day`: the date (formatDate). */
      takeBack: {
        button: 'Hier weiter sichern',
        title: 'Wieder hierher sichern?',
        body: (target: string, day: string, clock: string) =>
          `Ein anderer Server hat „${target}“ am ${day} um ${clock} übernommen. Sichern zwei Server in dasselbe Ziel, können sie beim Ausdünnen gegenseitig Stände löschen. Schalte den anderen Server aus, oder entferne das Ziel dort. Soll diese App wieder hierher sichern?`,
        yes: 'Ja, hier weiter sichern',
        no: 'Abbrechen',
        pending: 'Diese App sichert ab dem nächsten Backup wieder hierher. Läuft der andere Server noch, hört er danach auf, hierher zu sichern.',
      },
      /**
       * „Zugang ändern" of a Storage Box, an SFTP server, a NAS and an S3 store (Etappe 8, Design 2.8). `keyNote`: SFTP with
       * the login by key; `doneUser`: after a changed user (userChanged).
       */
      access: {
        button: 'Zugang ändern',
        title: (name: string) => `Zugang zu ${name} ändern`,
        intro:
          'Hier trägst du neue Zugangsdaten ein, zum Beispiel nachdem du das Passwort beim Anbieter geändert hast. Die App prüft zuerst, ob sie damit genau dieses Backup öffnet. Erst dann ersetzt sie die alten Zugangsdaten. Haken, Zeitplan, Aufbewahrung und alle Stände bleiben.',
        keyNote: 'Die App meldet sich hier mit einem Schlüssel an. Fehlt er auf dem Server, legt sie ihn mit dem neuen Passwort wieder dort ab.',
        s3Note: 'Der Zugangsschlüssel steht nicht in deiner Notfalldatei. Heb ihn selbst gut auf.',
        submit: 'Prüfen und speichern',
        busy: 'Die App prüft den neuen Zugang …',
        done: 'Der neue Zugang ist gespeichert. Die App öffnet damit dasselbe Backup wie vorher.',
        doneUser: 'Der Benutzername steht auch in deiner Notfalldatei. Lade sie unter „Notfallschlüssel anzeigen“ neu herunter, damit sie stimmt.',
        /** Etappe 10: in place of doneUser when a NAS was changed to „Ohne Anmeldung". */
        doneGuest: 'In deiner Notfalldatei steht noch der alte Benutzer. Lade sie unter „Notfallschlüssel anzeigen“ neu herunter, damit sie stimmt.',
        keyFallback: 'Den Schlüssel konnte die App nicht auf dem Server ablegen. Sie meldet sich jetzt mit dem Passwort an.',
      },
    },
    /** The dialog „<Ziel>: wann und wie lange". */
    when: {
      /** Two windows since 20.12.2026: when a target is backed up, and how many states it keeps. */
      titleSchedule: (target: string) => `${target}: Zeitplan`,
      titleRetention: (target: string) => `${target}: Aufbewahrung`,
      /** The heading of the upper part of either window; the lower part is for the kinds. */
      wholeTarget: 'Für das ganze Ziel',
      followOverall: (rhythm: string) => `Wie der Gesamtzeitplan: ${rhythm}`,
      ownSchedule: 'Eigener',
      /** Monday first; the plural of the day for „die letzten 7 Sonntage". */
      weekdayPlurals: ['Montage', 'Dienstage', 'Mittwoche', 'Donnerstage', 'Freitage', 'Samstage', 'Sonntage'],
      weekdayHint: (adverb: string, n: number, plural: string) =>
        `Sichert ein Ziel nur ${adverb}, heißt \u201e${n} tägliche\u201c: die letzten ${n} ${plural}.`,
      everyDaysHint: (days: number, n: number) =>
        `Sichert ein Ziel nur alle ${days} Tage, heißt \u201e${n} tägliche\u201c: die letzten ${n} Backups, also etwa ${days * n} Tage.`,
      ownNumbersHave: (names: string) => `Eigene Zahlen haben: ${names}. Für sie gilt das hier nicht.`,
      smaller: (targets: string, items: string) =>
        `Beim nächsten Backup in ${targets} entfernt die App ältere Stände von ${items}, die nach den neuen Zahlen nicht mehr bleiben. Das können viele auf einmal sein. Den Platz gibt das Aufräumen frei.`,
      /** The button once the question above it is shown. */
      confirmSave: 'Ja, speichern',
      // Etappe 9: schedule and numbers per kind (Design 10).
      kindsHeading: 'Eigens für Ordner, Docker oder VMs',
      kindsIntro: 'Was du hier nicht änderst, folgt dem Ziel oben.',
      /** Under the own schedule of the VMs: the app shuts a VM down for its backup. */
      vmHint: 'Für ihr Backup fährt die App eine VM herunter. Sicherst du VMs hier öfter, kann das öfter geschehen.',
      sameAsTarget: 'Wie das Ziel',
      ownKindSchedule: 'Eigener',
      ownKindRetention: 'Eigene',
      kindWeekdayHint: (area: string, adverb: string, n: number, plural: string) =>
        `Sichert ${area} in diesem Ziel nur ${adverb}, heißt \u201e${n} tägliche\u201c: die letzten ${n} ${plural}.`,
      kindEveryDaysHint: (area: string, days: number, n: number) =>
        `Sichert ${area} in diesem Ziel nur alle ${days} Tage, heißt \u201e${n} tägliche\u201c: die letzten ${n} Backups, also etwa ${days * n} Tage.`,
    },
    /** The dialog „<Ziel>: Hochladen höchstens". */
    limit: {
      title: (target: string) => `${target}: Hochladen höchstens`,
      unit: 'Mbit/s',
      /** For the screen reader, on the field. */
      fieldLabel: 'Hochladen höchstens, in Mbit/s',
      text: (target: string) =>
        `Gilt sofort für Backups. Lädt die App gerade ein Backup in das Ziel \u201e${target}\u201c hoch, hält sie kurz an und macht mit der neuen Grenze weiter. Das kostet jedes Mal ein paar Minuten Hochladen. Ein Aufräumen, das gerade läuft, macht mit der alten Grenze zu Ende. Leer lassen heißt: ohne Grenze.`,
      savedCleanUpRunning: 'Gespeichert. Das Aufräumen, das gerade läuft, macht mit der alten Grenze zu Ende.',
      error: 'Bitte eine ganze Zahl ab 1 eintragen oder das Feld leer lassen.',
      errorTooBig: 'Bitte höchstens 10000 eintragen oder das Feld leer lassen.',
    },
    /** The dialog „Gesamtzeitplan". */
    overall: {
      title: 'Gesamtzeitplan',
      appliesTo: (names: string) => `Gilt für: ${names}`,
      appliesToNone: 'Gilt für: noch kein Ziel',
    },
    /** The dialog of a target's public key. */
    publicKey: {
      title: (target: string) => `${target}: öffentlicher Schlüssel`,
      text: 'Mit diesem Schlüssel meldet sich die App an deinem Server an. Er muss dort für den Benutzer erlaubt sein. Den geheimen Teil gibt die App nicht heraus.',
      loading: 'Der Schlüssel wird geladen …',
    },
    key: {
      title: 'Backup-Passwort',
      text: 'Dein Backup-Passwort und der Notfallschlüssel öffnen deine Backups. Beide liegen auf diesem Server, damit Backups ohne Eingabe laufen. Sie schützen deine Daten am Ziel, nicht auf dem Server selbst.',
      show: 'Notfallschlüssel anzeigen',
      /** Beside „Drucken" in the dialog of the key: the printout holds a second sheet. */
      printSecondSheet: 'Beim Drucken kommt ein zweites Blatt „Im Notfall“ mit. Fehlt es bei deinem Ausdruck, druck ihn noch einmal.',
      dialogTitle: 'Notfallschlüssel',
      password: 'Passwort deines Kontos',
      submit: 'Anzeigen',
      /** Only a password is asked here, no user name: not the login's text. */
      wrongPassword: 'Das Passwort stimmt nicht.',
      emergencyTitle: 'Was du im Notfall brauchst',
      emergencyStorageBox:
        'Für das Programm brauchst du später das Passwort des Unterkontos deiner Storage Box. Die App vergisst es, sobald ihr Schlüssel hinterlegt ist. Schreib es dir auf; in der Hetzner-Konsole kannst du es auch neu setzen.',
      /** A Storage Box that logs in with the password: the app keeps it, and a new one locks the app out. */
      emergencyStorageBoxPassword:
        'Für das Programm brauchst du später das Passwort des Unterkontos deiner Storage Box. Die App meldet sich selbst damit an. Schreib es dir auf und setz es in der Hetzner-Konsole nicht neu, solange es dieses Ziel gibt.',
      /** An S3 store among the targets (SD10): the access key is not in the emergency file. */
      emergencyS3:
        'Für das Programm brauchst du später den Zugangsschlüssel deines S3-Speichers, Kennung und geheimen Teil. Die App zeigt ihn nicht wieder. Hast du ihn nicht aufgehoben, erzeugst du beim Anbieter einen neuen.',
      emergencyRows: { kind: 'Art', host: 'Adresse', port: 'Port', user: 'Benutzer', path: 'Ordner', share: 'Freigabe', bucket: 'Speicherbereich' },
      /** Etappe 10: the value in the row „Benutzer" of a NAS or PC without login. */
      emergencyGuest: 'keiner (ohne Anmeldung)',
      /** Under the list: saves the answer that is already there as backup-notfall.json. */
      emergencyFile: 'Notfalldatei herunterladen',
      emergencyFileText:
        'Die Notfalldatei sagt dem Programm für den PC, wo deine Ziele liegen. Sie enthält kein Passwort; für ein Ziel in Google Drive enthält sie den Clientschlüssel deines Google-Zugangs. Heb sie zusammen mit dem Notfallschlüssel und genauso sicher auf. Das Programm findest du bei den Releases dieses Projekts. Nimm für ein Ziel in Google Drive oder in einem S3-Speicher die neueste Version; ältere zeigen es nicht.',
      /** In place of the button when the app could not make the file now; the key is valid anyway. */
      fileUnavailable:
        'Die Notfalldatei lässt sich gerade nicht erstellen, weil die App eine ihrer eigenen Dateien nicht lesen konnte. Der Notfallschlüssel gilt trotzdem. Versuch es später noch einmal.',
      /** The kind of each target in the list of what is needed in an emergency. */
      emergencyKinds: {
        local: 'Lokaler Ordner',
        usb: 'USB-Platte',
        nas: 'NAS',
        storagebox: 'Hetzner Storage Box',
        sftp: 'SFTP',
        onedrive: 'OneDrive',
        gdrive: 'Google Drive',
        s3: 'S3',
      },
      /** Etappe 7, Design 8 (under „Notfallschlüssel anzeigen"): who can read the settings in a target. */
      appSettingsShared:
        'In jedem Ziel liegen auch die Einstellungen der App mit den Zugängen zu deinen Zielen, verschlüsselt. Wer dein Backup-Passwort oder diesen Schlüssel hat und an ein Ziel kommt, kann sie lesen. Gib beides nie weiter.',
      /**
       * „Schlüssel vom Ausdruck zurücklegen" in the dialog of the key after emergency_key_missing (Etappe 8, Design 4.4).
       * `keyMissing`: under the key field when nothing is typed; nothing is sent then. `putBackDone` stands above the key;
       * with no target to prove it at (proven 0) the third sentence of B9, and never a word about targets out of reach.
       */
      putBack: {
        button: 'Schlüssel vom Ausdruck zurücklegen',
        intro:
          'Tipp den Notfallschlüssel von deinem Ausdruck ab. Die App prüft ihn an deinen Zielen und legt ihn erst zurück, wenn er dort passt. Dein Ausdruck bleibt gültig.',
        keyLabel: 'Notfallschlüssel',
        keyHint: 'Bindestriche und Leerzeichen sind egal.',
        passwordLabel: 'Passwort deines Kontos',
        submit: 'Prüfen und zurücklegen',
        busy: 'Die App prüft den Schlüssel an deinen Zielen …',
        keyMissing: 'Tipp deinen Notfallschlüssel ein.',
        putBackDone: (proven: number, unreachable: number): string => {
          const head = 'Der Notfallschlüssel ist wieder auf dem Server.';
          if (proven === 0) {
            return `${head} Du hast noch kein Ziel, an dem die App ihn prüfen konnte. Vergleich den Schlüssel unten Zeichen für Zeichen mit deinem Ausdruck.`;
          }
          const where = proven === 1 ? 'Die App hat ihn an 1 Ziel geprüft.' : `Die App hat ihn an ${proven} Zielen geprüft.`;
          const away = unreachable === 0 ? ''
            : unreachable === 1 ? ' 1 Ziel war gerade nicht erreichbar.' : ` ${unreachable} Ziele waren gerade nicht erreichbar.`;
          return `${head} ${where}${away}`;
        },
      },
    },
    account: { title: 'Konto' },
    general: {
      catchUp: 'Verpasste Backups nachholen',
      catchUpText:
        'War der Server zur geplanten Zeit aus, holt die App das Backup zwei Minuten nach dem Start nach. Das geschieht einmal, auch wenn mehrere Zeiten verpasst wurden.',
    },
    /** The part „Home Assistant" (Etappe 20): three numbered steps, from the code to the card. */
    ha: {
      title: 'Home Assistant',
      line: 'Backup-Stand in Home Assistant zeigen',
      intro:
        'Zeig in Home Assistant, was wohin gesichert wird, wann zuletzt gesichert wurde und ob alles in Ordnung ist. Dafür gibt es eine Integration mit einer fertigen Karte für dein Dashboard. Sie liest nur mit: Starten, ändern oder löschen kann Home Assistant hier nichts.',
      newTab: '(öffnet einen neuen Tab)',
      copy: 'Kopieren',
      copied: 'Kopiert',
      install: {
        title: 'Integration in Home Assistant installieren',
        marketplace: {
          title: 'Aus dem Marketplace',
          text: 'Ab Home Assistant 2026.11: Öffne die Integration im Marketplace von Home Assistant und installiere sie. Home Assistant fragt danach nach dem Verbindungscode: Füge ihn dort ein.',
          button: 'Im Marketplace öffnen',
          missing: 'Findet der Marketplace sie nicht, füge sie dort über diese Adresse hinzu:',
          addressLabel: 'Adresse der Integration',
        },
        command: {
          title: 'Mit einem Befehl',
          text: 'Für ältere Versionen: Füge diesen Befehl im Terminal von Home Assistant ein (App »Terminal & SSH«). Er holt die Integration von dieser App.',
          label: 'Befehl',
        },
        manual: {
          title: 'Von Hand',
          text: 'Oder lade sie als ZIP und entpacke den Ordner »backup_butler« in Home Assistant nach »config/custom_components«.',
          button: 'ZIP herunterladen',
        },
        /** Under the two older ways: they need a restart and the setup by hand. */
        older: {
          text: 'Nach dem Befehl oder dem Entpacken: Starte Home Assistant neu (»Einstellungen« › »System« › »Neu starten«), öffne dann die Einrichtung und füge dort den Verbindungscode ein.',
          setUp: 'In Home Assistant einrichten',
        },
        version: (version: string) => `Diese App liefert Version ${version} der Integration.`,
      },
      connect: {
        title: 'Verbindungscode erzeugen',
        text: 'Mit dem Code verbindest du Home Assistant mit dieser App. Er wird nur einmal angezeigt: Kopiere ihn gleich.',
        create: 'Verbindungscode erzeugen',
        codeLabel: 'Verbindungscode',
        otherAddress: (origin: string) =>
          `Im Code steckt die Adresse ${origin}. Erreicht Home Assistant die App darunter nicht, kannst du dort eine andere eintragen, zum Beispiel die IP-Adresse deines Servers.`,
        createdAt: (date: string) => `Verbindungscode erzeugt am ${date}.`,
        lastUsed: (date: string, time: string) => `Home Assistant hat zuletzt am ${date} um ${time} abgefragt.`,
        neverUsed: 'Home Assistant hat noch nicht abgefragt.',
        renew: 'Neuen Code erzeugen',
        renewAsk: 'Der bisherige Code gilt dann nicht mehr. Home Assistant fragt dich nach dem neuen.',
        disconnect: 'Verbindung trennen',
        disconnectAsk: 'Home Assistant bekommt dann keine Daten mehr von dieser App.',
        cancel: 'Abbrechen',
      },
      card: {
        title: 'Karte ins Dashboard',
        text: 'Öffne dein Dashboard in Home Assistant, wähle »Karte hinzufügen« und such nach »Backup Butler«. Fehlt die Karte dort, lade die Seite von Home Assistant einmal neu.',
      },
    },
    /** The sign of life under the notifications (Etappe 21). */
    ping: {
      title: 'Lebenszeichen',
      intro: 'Nach jedem Backup-Lauf ruft die App einen Wachdienst im Internet auf. Bleibt der Anruf aus, etwa weil der ganze Server aus ist, warnt dich der Wachdienst.',
      how: 'Leg bei healthchecks.io (oder deinem eigenen Healthchecks) eine Überwachung an, stell dort ein, wie oft dein Backup läuft, und kopier ihre Adresse hierher.',
      address: 'Adresse der Überwachung',
      switchLabel: 'Lebenszeichen senden',
      line: (host: string) => `An ${host}. Jetzt sichern für einen einzelnen Eintrag zählt nicht.`,
      setUp: 'Einrichten',
      change: 'Ändern',
      save: 'Speichern',
      test: 'Test senden',
      cancel: 'Abbrechen',
      removeAskButton: 'Entfernen …',
      removeAsk: 'Lebenszeichen entfernen? Die Adresse wird gelöscht. Lösch auch die Überwachung beim Wachdienst, sonst meldet er dein Backup als ausgeblieben.',
      remove: 'Entfernen',
      never: 'Noch kein Lebenszeichen gesendet.',
      lastOk: (day: string, time: string) => `Zuletzt angekommen: ${day} um ${time}.`,
      failing: (since: string, time: string) => `Kommt ${since}, ${time} nicht an.`,
      sent: 'Gesendet. Der Wachdienst hat das Lebenszeichen angenommen.',
      loadError: 'Das Lebenszeichen lässt sich gerade nicht laden.',
      failures: {
        ping_address_unknown: 'Der Server findet diese Adresse nicht. Prüf, ob sie stimmt und ob er gerade ins Internet kommt.',
        ping_unreachable: 'Der Wachdienst antwortet nicht.',
        ping_timeout: 'Der Wachdienst hat nicht rechtzeitig geantwortet.',
        ping_tls_failed: 'Die verschlüsselte Verbindung zum Wachdienst kam nicht zustande.',
        ping_not_found: 'Der Wachdienst kennt diese Überwachung nicht. Kopier die Adresse noch einmal.',
        ping_refused: 'Der Wachdienst hat das Lebenszeichen abgelehnt.',
        ping_error: 'Das Lebenszeichen ließ sich nicht senden.',
      },
    },
    /** The part „Benachrichtigungen" with its two cards and dialogs (Etappe 6, Design 10.3, 11 and 17). */
    notify: {
      title: 'Benachrichtigungen',
      email: {
        title: 'E-Mail',
        intro: 'Die App schreibt dir eine E-Mail, wenn etwas nicht stimmt, und auf Wunsch nach jedem Backup und montags eine Übersicht.',
        setUp: 'Einrichten',
        switchLabel: 'E-Mail-Benachrichtigungen',
        line: (to: string, host: string) => `An ${to} über ${host}`,
        removeAsk: 'E-Mail-Benachrichtigungen entfernen? Die Einstellungen und das Passwort werden gelöscht.',
        remove: 'Entfernen',
        cancel: 'Abbrechen',
      },
      ha: {
        title: 'Home Assistant',
        intro: 'Die App schickt eine Nachricht an Home Assistant, etwa auf dein Handy.',
        setUp: 'Einrichten',
        switchLabel: 'Benachrichtigungen an Home Assistant',
        line: (serviceLabel: string, address: string) => `An ${serviceLabel} über ${address}`,
        removeAsk: 'Benachrichtigungen an Home Assistant entfernen? Die Einstellungen und der Zugangsschlüssel werden gelöscht.',
        remove: 'Entfernen',
        cancel: 'Abbrechen',
      },
      telegram: {
        title: 'Telegram',
        intro: 'Die App schickt eine Nachricht über deinen eigenen Telegram-Bot, etwa auf dein Handy.',
        setUp: 'Einrichten',
        switchLabel: 'Benachrichtigungen über Telegram',
        /** `chatLabel`: the name Telegram gave for the chat; '' when the chat ID was typed by hand. */
        line: (chatLabel: string, chatId: string) =>
          chatLabel === '' ? `An den Chat ${chatId} über Telegram` : `An den Chat „${chatLabel}“ über Telegram`,
        removeAsk: 'Benachrichtigungen über Telegram entfernen? Die Einstellungen und der Zugangsschlüssel werden gelöscht.',
        remove: 'Entfernen',
        cancel: 'Abbrechen',
      },
      ntfy: {
        title: 'ntfy',
        intro: 'Die App schickt eine Nachricht an ein Thema bei ntfy, über ntfy.sh oder deinen eigenen Server.',
        setUp: 'Einrichten',
        switchLabel: 'Benachrichtigungen über ntfy',
        removeAsk: 'Benachrichtigungen über ntfy entfernen? Die Einstellungen und der Zugangsschlüssel werden gelöscht.',
        remove: 'Entfernen',
        cancel: 'Abbrechen',
      },
      gotify: {
        title: 'Gotify',
        intro: 'Die App schickt eine Nachricht an deinen eigenen Gotify-Server.',
        setUp: 'Einrichten',
        switchLabel: 'Benachrichtigungen über Gotify',
        removeAsk: 'Benachrichtigungen über Gotify entfernen? Die Einstellungen und der Zugangsschlüssel werden gelöscht.',
        remove: 'Entfernen',
        cancel: 'Abbrechen',
      },
      discord: {
        title: 'Discord',
        intro: 'Die App schreibt in einen Kanal deines Discord-Servers.',
        setUp: 'Einrichten',
        switchLabel: 'Benachrichtigungen über Discord',
        removeAsk: 'Benachrichtigungen über Discord entfernen? Die Webhook-Adresse wird gelöscht.',
        remove: 'Entfernen',
        cancel: 'Abbrechen',
      },
      /** `topic`: ntfy only; Discord has neither. */
      pushLine: (topic: string, address: string) =>
        address === '' ? 'An den Kanal des Webhooks' : topic === '' ? `An ${address}` : `An das Thema „${topic}“ bei ${address}`,
      /** Etappe 21: one dialog for ntfy, Gotify and Discord. */
      pushDialog: {
        address: 'Adresse des Servers',
        topic: 'Thema',
        topicHint: 'Denselben Namen abonnierst du in der ntfy-App. Bei ntfy.sh kann jeder mitlesen, der das Thema kennt: Nimm einen Namen, den niemand errät.',
        stored: 'Gespeichert. Leer lassen, um den bisherigen Wert zu behalten.',
        withoutToken: 'Ohne Zugangsschlüssel senden',
        demoHint: 'In der Vorführung sendet die App nur an 127.0.0.1.',
        ntfy: {
          title: 'ntfy einrichten', titleChange: 'ntfy ändern',
          addressHint: 'https://ntfy.sh oder die Adresse deines eigenen Servers.',
          token: 'Zugangsschlüssel (freiwillig)', tokenHint: 'Nur nötig, wenn dein Thema geschützt ist. Du findest ihn in ntfy unter „Konto“.',
        },
        gotify: {
          title: 'Gotify einrichten', titleChange: 'Gotify ändern',
          addressHint: 'So, wie du Gotify im Browser öffnest, mit http:// oder https:// am Anfang.',
          token: 'Zugangsschlüssel', tokenHint: 'Leg in Gotify unter „Apps“ eine Anwendung an und kopier ihren Schlüssel hierher.',
        },
        discord: {
          title: 'Discord einrichten', titleChange: 'Discord ändern', addressHint: '',
          token: 'Webhook-Adresse', tokenHint: 'In Discord: Einstellungen des Kanals, „Integrationen“, „Webhooks“, „Neuer Webhook“, dann die Adresse kopieren. Wer sie kennt, kann in den Kanal schreiben.',
        },
      },
      choices: {
        onErrors: 'Bei Fehlern',
        onWarnings: 'Bei Warnungen',
        afterRuns: 'Nach jedem Backup',
        weekly: 'Wochenübersicht (montags um 08:00)',
      },
      /**
       * `clock`: „03:12"; `sentence`: notifyFailureShort. `day` of lastOk: „heute", „gestern" or „am 3.12."
       * (formatDayWord); `day` of failing: „heute", „gestern" or „dem 3.12." (formatSinceDayWord).
       */
      state: {
        lastOk: (day: string, clock: string) => `Zuletzt zugestellt: ${day} um ${clock}.`,
        never: 'Noch nichts zugestellt.',
        failing: (day: string, clock: string, sentence: string) => `Seit ${day} um ${clock} kommt nichts an: ${sentence}.`,
      },
      buttons: {
        change: 'Ändern',
        test: 'Test senden',
        testing: 'Wird gesendet …',
        remove: 'Entfernen …',
        save: 'Speichern',
        loadList: 'Liste laden',
        findChat: 'Chat finden',
        finding: 'Wird gesucht …',
        trust: 'Diesem Zertifikat vertrauen',
        trustNew: 'Dem neuen Zertifikat vertrauen',
      },
      emailDialog: {
        titleNew: 'E-Mail einrichten',
        titleChange: 'E-Mail ändern',
        provider: 'Anbieter',
        host: 'Server',
        port: 'Port',
        security: 'Verschlüsselung',
        user: 'Benutzer',
        password: 'Passwort',
        from: 'Absender',
        to: 'Empfänger',
        securityTls: 'SSL/TLS (meist Port 465)',
        securityStarttls: 'STARTTLS (meist Port 587)',
        securityNone: 'Keine (nur im Heimnetz, ohne Passwort)',
        passwordStored: 'Ein Passwort ist gespeichert. Leer lassen, um es zu behalten.',
        /** Instead of passwordStored once server or port differ from the stored ones: the server keeps it for those only. */
        passwordOtherServer: 'Das gespeicherte Passwort gilt nur für den bisherigen Server und Port. Trag es für diesen Server neu ein.',
        fromHint: 'Meist muss das die Adresse sein, mit der du dich anmeldest.',
        toHint: 'Eine Adresse. Sollen mehrere Leute die Nachrichten bekommen, richte bei deinem Anbieter eine Weiterleitung ein.',
      },
      /** The choice of the provider and the hint under it (Design 10.3); server, port and encryption come from the dialog. */
      providers: {
        gmail: {
          label: 'Gmail',
          hint: 'Gmail nimmt dein normales Passwort nicht an. Leg in deinem Google-Konto unter \u201eSicherheit\u201c ein App-Passwort an (dafür muss die Bestätigung in zwei Schritten an sein) und trag es hier ein.',
        },
        gmx: {
          label: 'GMX',
          hint: 'Bei GMX musst du den Versand über andere Programme womöglich erst einschalten: in GMX unter „E-Mail-Einstellungen“ › „POP3 & IMAP“.',
        },
        webde: {
          label: 'WEB.DE',
          hint: 'Bei WEB.DE musst du den Versand über andere Programme womöglich erst einschalten: in WEB.DE unter „E-Mail-Einstellungen“ › „POP3 & IMAP“.',
        },
        tonline: {
          label: 'T-Online',
          hint: 'T-Online verlangt das Passwort für E-Mail-Programme, nicht das deines Kundenkontos.',
        },
        icloud: {
          label: 'iCloud',
          hint: 'iCloud nimmt dein normales Passwort nicht an. Leg bei Apple unter „Anmeldung und Sicherheit“ ein app-spezifisches Passwort an und trag es hier ein.',
        },
        outlook: {
          label: 'Outlook.com',
          hint: 'Microsoft nimmt bei Outlook.com und Hotmail Passwörter fremder Programme womöglich nicht mehr an. Klappt der Test nicht, nimm ein anderes Postfach als Absender.',
        },
        other: {
          label: 'Anderer',
          hint: 'Server, Port und Verschlüsselung stehen in der Hilfe deines Anbieters, meist unter „SMTP“ oder „Postausgang“.',
        },
      } satisfies Record<EmailProvider, { label: string; hint: string }>,
      haDialog: {
        title: 'Home Assistant einrichten',
        titleChange: 'Home Assistant ändern',
        address: 'Adresse',
        token: 'Zugangsschlüssel',
        service: 'Wohin',
        addressHint: 'So, wie du Home Assistant im Browser öffnest, mit http:// oder https:// am Anfang und dem Port, meist 8123.',
        /** Under an address with http://: a hint in the shape of a warning, no error. */
        httpHint:
          'Die Adresse beginnt mit http://: Der Zugangsschlüssel geht dann unverschlüsselt durch dein Netz. Im Heimnetz ist das üblich; über das Internet nimm https://.',
        /** The one text with the word of Home Assistant itself for the access key. */
        tokenHint:
          'In Home Assistant: links unten auf deinen Namen, dann „Sicherheit“, ganz unten bei „Langlebige Zugangs-Token“ auf „Token erstellen“. Home Assistant zeigt ihn nur einmal.',
        tokenStored: 'Ein Zugangsschlüssel ist gespeichert. Leer lassen, um ihn zu behalten.',
        /** Instead of tokenStored once the address differs from the stored one: the server keeps it for that one only. */
        tokenOtherAddress: 'Der gespeicherte Zugangsschlüssel gilt nur für die bisherige Adresse. Trag ihn für diese Adresse neu ein.',
        /** Under the field when no key is typed and none can be used. */
        tokenMissing: 'Trag den Zugangsschlüssel aus Home Assistant ein.',
      },
      /**
       * „Telegram einrichten": the access key of the bot (Telegram's „bot token"), and the chat the messages go to. The
       * app says „Zugangsschlüssel" as for Home Assistant.
       */
      telegramDialog: {
        title: 'Telegram einrichten',
        titleChange: 'Telegram ändern',
        token: 'Zugangsschlüssel',
        /** How to get a bot: the one text with the word of @BotFather itself for the access key. */
        tokenHint:
          'Schreib in Telegram an @BotFather und schick ihm /newbot. Er fragt nach einem Namen für deinen Bot und nennt dir am Ende den Zugangsschlüssel; bei ihm heißt er „token“.',
        tokenStored: 'Ein Zugangsschlüssel ist gespeichert. Leer lassen, um ihn zu behalten.',
        /** Under the field when no key is typed and none is stored. */
        tokenMissing: 'Trag den Zugangsschlüssel von @BotFather ein.',
        chat: 'Chat',
        chatHint:
          'Öffne deinen Bot in Telegram und schick ihm irgendeine Nachricht; soll es eine Gruppe sein, nimm ihn dort auf. Dann wähle „Chat finden“.',
        chatId: 'Chat-ID',
        chatIdHint: '„Chat finden“ trägt sie für dich ein. Von Hand nur, wenn du die Nummer des Chats schon kennst.',
        /** Under the field when no chat is chosen and no chat ID typed. */
        chatMissing: 'Wähle „Chat finden“ oder trag die Chat-ID ein.',
        /** Under the dialog while the app runs as a demonstration: nothing goes to Telegram. */
        demoHint: 'In der Vorführung schickt die App nichts an Telegram.',
      },
      /** The answers of „Test senden" and „Liste laden" (Design 11.4); the facts come from the fields. */
      answers: {
        emailSent: 'Gesendet. Der Mailserver hat die Nachricht angenommen; sieh in deinem Postfach nach, auch im Spam-Ordner.',
        haSent: (serviceLabel: string) =>
          `Gesendet. Home Assistant hat die Nachricht angenommen; sie sollte gleich bei ${serviceLabel} erscheinen.`,
        servicesFound: (n: number) => (n === 1 ? '1 Ziel für Nachrichten gefunden.' : `${n} Ziele für Nachrichten gefunden.`),
        pushSent: (name: string) => `Gesendet. ${name} hat die Nachricht angenommen.`,
        telegramSent: (chatLabel: string, chatId: string) =>
          `Gesendet. Telegram hat die Nachricht angenommen; sie sollte gleich im Chat ${chatLabel === '' ? chatId : `„${chatLabel}“`} erscheinen.`,
        /** After „Chat finden"; `chosen`: the name of the chat that wrote last (its ID when it has no name). */
        chatsFound: (n: number, chosen: string) =>
          n === 1
            ? `1 Chat gefunden: ${chosen}.`
            : `${n} Chats gefunden. Gewählt ist ${chosen}, dort wurde zuletzt geschrieben; unter „Chat“ kannst du einen anderen wählen.`,
        /** After „Diesem Zertifikat vertrauen", by the button the answer came from. */
        trustedTest: 'Die App vertraut diesem Zertifikat jetzt. Drück noch einmal „Test senden“. Gespeichert wird es mit „Speichern“.',
        trustedList: 'Die App vertraut diesem Zertifikat jetzt. Drück noch einmal „Liste laden“. Gespeichert wird es mit „Speichern“.',
        /** On a card, after the answer of a certificate: the card has no button to trust it. */
        trustInDialog: 'Vertrauen kannst du ihm unter „Ändern“: Drück dort „Test senden“ und dann den Knopf unter der Antwort.',
        failures: {
          mail_address_unknown: (f: NotifyFacts) => `Den Server ${f.host} gibt es nicht. Prüf die Schreibweise.`,
          mail_unreachable: (f: NotifyFacts) => `${f.host} antwortet nicht auf Port ${f.port}. Prüf Server und Port.`,
          mail_timeout: (f: NotifyFacts) =>
            `${f.host} hat nicht rechtzeitig geantwortet. Versuch es gleich noch einmal; bleibt es so, prüf Port und Verschlüsselung.`,
          mail_tls_failed: () =>
            'Die verschlüsselte Verbindung kam nicht zustande. Passt die Verschlüsselung zum Port? Meist gehört SSL/TLS zu 465 und STARTTLS zu 587.',
          mail_cert_untrusted: (f: NotifyFacts) =>
            `Das Zertifikat von ${f.host} ist von keiner bekannten Stelle unterschrieben. Ist das dein eigener Mailserver, kannst du ihm vertrauen. Fingerabdruck: ${f.sha256}`,
          mail_cert_name: (f: NotifyFacts) => `Das Zertifikat gehört nicht zu ${f.host}. Prüf die Schreibweise des Servers.`,
          mail_cert_expired: (f: NotifyFacts) => `Das Zertifikat von ${f.host} ist abgelaufen oder noch nicht gültig.`,
          mail_cert_changed: (f: NotifyFacts) =>
            `${f.host} zeigt ein anderes Zertifikat als das, dem du vertraut hast. Hast du es selbst erneuert, vertraue dem neuen. Fingerabdruck: ${f.sha256}`,
          mail_no_starttls: (f: NotifyFacts) =>
            `${f.host} bietet keine Verschlüsselung mit STARTTLS an. Wähle SSL/TLS oder einen anderen Port.`,
          mail_auth_unsupported: (f: NotifyFacts) =>
            `${f.host} verlangt eine Anmeldung, die die App nicht kann. Manche Anbieter erlauben nur noch die Anmeldung über ihre eigene Seite; nimm dann ein anderes Postfach als Absender.`,
          mail_auth_failed: () => 'Benutzer oder Passwort wurden abgelehnt. Gmail und iCloud verlangen ein App-Passwort, nicht dein normales.',
          mail_auth_required: (f: NotifyFacts) => `${f.host} verlangt eine Anmeldung. Trag Benutzer und Passwort ein.`,
          mail_sender_refused: (f: NotifyFacts) =>
            `${f.host} nimmt ${f.from} nicht als Absender an. Meist muss der Absender die Adresse sein, mit der du dich anmeldest.`,
          mail_recipient_refused: (f: NotifyFacts) => `${f.host} nimmt ${f.to} nicht als Empfänger an. Prüf die Adresse.`,
          mail_refused: (f: NotifyFacts) =>
            `${f.host} hat die Nachricht abgelehnt. Manche Anbieter halten Nachrichten neuer Programme anfangs für Spam; versuch es später noch einmal.`,
          mail_busy: (f: NotifyFacts) => `${f.host} ist gerade beschäftigt. Versuch es in ein paar Minuten noch einmal.`,
          mail_protocol: (f: NotifyFacts) => `${f.host} antwortet nicht wie ein Mailserver. Prüf Server und Port.`,
          ha_address_unknown: (f: NotifyFacts) => `Die Adresse ${f.address} gibt es nicht. Prüf die Schreibweise.`,
          ha_unreachable: (f: NotifyFacts) => `Unter ${f.address} antwortet nichts. Prüf Adresse und Port, meist 8123.`,
          ha_timeout: () => 'Home Assistant hat nicht rechtzeitig geantwortet. Versuch es gleich noch einmal.',
          ha_tls_failed: () =>
            'Die verschlüsselte Verbindung kam nicht zustande. Öffnest du Home Assistant im Browser mit http://, trag die Adresse auch so ein.',
          // The four of the certificate as for e-mail, with „Home Assistant" for „dein eigener Mailserver" and the address.
          ha_cert_untrusted: (f: NotifyFacts) =>
            `Das Zertifikat von ${f.address} ist von keiner bekannten Stelle unterschrieben. Ist das Home Assistant, kannst du ihm vertrauen. Fingerabdruck: ${f.sha256}`,
          ha_cert_name: (f: NotifyFacts) => `Das Zertifikat gehört nicht zu ${f.address}. Prüf die Schreibweise der Adresse.`,
          ha_cert_expired: (f: NotifyFacts) => `Das Zertifikat von ${f.address} ist abgelaufen oder noch nicht gültig.`,
          ha_cert_changed: (f: NotifyFacts) =>
            `${f.address} zeigt ein anderes Zertifikat als das, dem du vertraut hast. Hast du es selbst erneuert, vertraue dem neuen. Fingerabdruck: ${f.sha256}`,
          ha_not_ha: (f: NotifyFacts) => `Unter ${f.address} antwortet kein Home Assistant. Prüf die Adresse.`,
          ha_token_refused: () => 'Home Assistant lehnt den Zugangsschlüssel ab. Erstell einen neuen und füge ihn ganz ein.',
          ha_forbidden: () => 'Der Zugangsschlüssel darf das nicht. Erstell ihn mit einem Benutzer, der Benachrichtigungen schicken darf.',
          ha_service_missing: (f: NotifyFacts) =>
            `Home Assistant kennt ${f.service} nicht mehr. Lade die Liste neu und wähle ein anderes Ziel.`,
          ha_no_services: () =>
            'Home Assistant kennt kein Ziel für Nachrichten. Richte die Home-Assistant-App auf deinem Handy ein; danach steht sie in der Liste.',
          ha_error: () => 'Home Assistant hat einen Fehler gemeldet. Versuch es später noch einmal.',
          push_address_unknown: () => 'Der Server findet diese Adresse nicht. Prüf die Schreibweise und ob er gerade ins Internet kommt.',
          push_unreachable: () => 'Unter dieser Adresse antwortet nichts. Prüf Adresse und Port.',
          push_timeout: () => 'Der Dienst hat nicht rechtzeitig geantwortet. Versuch es gleich noch einmal.',
          push_tls_failed: () => 'Die verschlüsselte Verbindung kam nicht zustande. Ein selbst erstelltes Zertifikat nimmt die App hier nicht an.',
          push_token_refused: () => 'Der Dienst lehnt den Zugang ab. Prüf den Zugangsschlüssel und ob er schreiben darf.',
          push_not_found: () => 'Der Dienst kennt dieses Ziel nicht. Prüf die Adresse; bei Discord gibt es den Webhook vielleicht nicht mehr.',
          push_busy: () => 'Der Dienst nimmt gerade keine weiteren Nachrichten an. Versuch es in ein paar Minuten noch einmal.',
          push_error: () => 'Der Dienst hat einen Fehler gemeldet. Prüf die Adresse.',
          telegram_address_unknown: () => 'Der Server findet api.telegram.org nicht. Prüf, ob er gerade ins Internet kommt.',
          telegram_unreachable: () => 'Telegram antwortet nicht. Hat der Server gerade Internet? Manche Netze sperren Telegram.',
          telegram_timeout: () => 'Telegram hat nicht rechtzeitig geantwortet. Versuch es gleich noch einmal.',
          telegram_tls_failed: () =>
            'Die verschlüsselte Verbindung zu Telegram kam nicht zustande. Prüf Datum und Uhrzeit des Servers; manche Netze filtern solche Verbindungen.',
          telegram_token_refused: () =>
            'Telegram lehnt den Zugangsschlüssel ab. Kopier ihn bei @BotFather noch einmal ganz, von der Zahl am Anfang bis zum letzten Zeichen.',
          telegram_chat_not_found: () =>
            'Telegram kennt diesen Chat nicht. Schreib dem Bot eine Nachricht und such den Chat mit „Chat finden“ neu.',
          telegram_blocked: () =>
            'Der Bot darf in diesen Chat nicht schreiben. Öffne den Bot in Telegram und drück „Starten“; in einer Gruppe muss er Mitglied sein.',
          telegram_busy: () => 'Telegram nimmt von diesem Bot gerade keine weiteren Nachrichten an. Versuch es in ein paar Minuten noch einmal.',
          telegram_in_use: () =>
            'Diesen Bot benutzt schon ein anderes Programm; deshalb kann die App seine Chats nicht lesen. Leg bei @BotFather einen eigenen Bot für die App an, oder trag die Chat-ID von Hand ein.',
          telegram_no_chats: () =>
            'Dem Bot hat in den letzten 24 Stunden niemand geschrieben. Öffne ihn in Telegram, schick ihm irgendeine Nachricht und wähle noch einmal „Chat finden“.',
          telegram_error: () => 'Telegram hat einen Fehler gemeldet. Versuch es später noch einmal.',
        } satisfies Record<Exclude<NotifyFailureCode, 'expired'>, (f: NotifyFacts) => string>,
      },
      /** Under the dialogs while the app runs as a demonstration (Design 17). */
      demoHint: 'In der Vorführung schickt die App nur an 127.0.0.1.',
    },
    signedInAs: (username: string) => `Angemeldet als ${username}.`,
    version: (version: string) => `Version ${version}`,
  },
  /**
   * The page „Hilfe" and the sheet „Im Notfall" (Etappe 7, Design 7.2). Shipped in the image and in the program for the
   * PC: no name of a computer, no address but 127.0.0.1, no account, no address of the source.
   */
  help: {
    title: 'Hilfe',
    /**
     * The last line of the page (Etappe 14, R23): Lime Technology's naming policy for third-party apps wants this
     * statement in the app as well. The English text is the policy's long form, word for word; this is its translation.
     */
    /**
     * Etappe 19: the downloads of the restore program for the PC, one link for each system; at the end of the section
     * emergencyPc and in „Einstellungen" after the emergency file. `text` takes the released version the links lead to;
     * after `all` the page writes the address of the project's releases, which is a link (the texts name nobody).
     */
    downloads: {
      title: 'Das Programm für den PC herunterladen',
      text: (version: string): string =>
        `Version ${version}, als ZIP von der Projektseite der App, je etwa 90 MB. Entpack das ZIP und lies die Anleitung darin.`,
      systems: { windows: 'Windows', 'mac-apple': 'Mac mit Apple-Chip', 'mac-intel': 'Mac mit Intel-Chip', linux: 'Linux' },
      all: 'Alle Versionen:',
    },
    trademark:
      'Unraid® ist eine eingetragene Marke von Lime Technology, Inc. Diese App steht in keiner Verbindung zu Lime Technology, Inc. und wird von ihr weder empfohlen noch gefördert.',
    sections: {
      emergencyServer: {
        title: 'Im Notfall: ein neuer Server',
        paragraphs: [
          'Dein Server ist kaputt. Du hast einen neuen (oder den alten mit neuen Platten) und Unraid neu eingerichtet. So kommt alles zurück:',
          ...EMERGENCY_STEPS.map((step, index) => `${index + 1}. ${step}`),
          'Ist dein Ziel Google Drive, fragt die App zuerst nach deinem Google-Zugang, wie beim ersten Anlegen.',
          'Liegen in deinem Ziel noch keine gesicherten Einstellungen, weil seine Backups von einer älteren Version der App stammen, wähle „Ohne Einstellungen weiter“: Die App übernimmt nur dieses Ziel, und deine Einträge findest du unter „Wiederherstellen“ bei den entfernten Einträgen. Ordner, Haken und Zeitpläne richtest du dann neu ein.',
          'Mehrere Container holst du in einem Zug zurück: unter „Wiederherstellen“ im Reiter „Docker“ anhaken, dann „Ausgewählte zurückspielen …“. „Docker mit appdata“ bringt die Daten und die Unraid-Vorlagen zurück, „Nur Docker“ nur die Vorlagen. Die Container selbst legst du danach in Unraid an: „Apps“, „Previous Apps“; dort lassen sich mehrere anhaken und in einem Zug installieren.',
          'Den Verlauf (das Protokoll) bringt der neue Server nicht mit. Er beginnt leer, mit dem Eintrag der Übernahme.',
        ],
      },
      emergencyPc: {
        title: 'Im Notfall ohne Server: das Programm für den PC',
        paragraphs: [
          'Geht die App selbst nicht mehr, oder willst du nur schnell eine Datei: Das Programm „Wiederherstellen“ für den PC und die Anleitung in seinem ZIP gelten weiter, wie bisher. Es holt Dateien und Ordner auf einen PC mit Windows, Mac oder Linux zurück, ohne die App und ohne den Server.',
          // Etappe 19: where the program comes from. No address here: the texts name nobody; the links and the address
          // of the project stand under the section (ProgramDownloads, from program-downloads.ts).
          'Das Programm bekommst du als ZIP für Windows, Mac oder Linux: über die Downloads am Ende dieses Abschnitts oder auf der Projektseite der App bei GitHub unter „Releases“. Lade es herunter, solange alles läuft, nicht erst im Notfall.',
          'Du brauchst dafür das Programm mit seiner Anleitung, dein Backup-Passwort oder den ausgedruckten Notfallschlüssel und am besten die Notfalldatei. Die Notfalldatei sagt dem Programm, wo deine Ziele liegen; du lädst sie unter „Einstellungen“ mit „Notfallschlüssel anzeigen“ herunter. Heb alles zusammen auf, etwa auf einem Stick, und genauso sicher wie den Notfallschlüssel.',
          'Wie du das Programm startest und ein Ziel öffnest, steht in der Anleitung im ZIP. Nutze es auf deinem eigenen PC: Solange es läuft, kann ein anderes Programm auf diesem PC deine Backups lesen.',
        ],
      },
      damaged: {
        title: 'Wenn die Prüfung einen Schaden findet',
        paragraphs: [
          'Einmal im Monat prüft die App jedes Ziel: Sie liest den ganzen Aufbau und eine Stichprobe der gespeicherten Daten, wirklich vom Ziel. Ein Ziel über das Internet, das nur von Hand gesichert wird, prüft sie nur, wenn du dort „Jetzt prüfen“ wählst. Sieht ein Teil beschädigt aus, liest sie ihn ein zweites Mal. Ist er auch dann beschädigt, steht es unter „Einstellungen“ › „Ziele“ im roten Kasten des Ziels und, wenn ein eingeschalteter Eintrag dorthin sichert, auch in der Übersicht.',
          'Prüf zuerst, ob alle Platten deines Servers eingehängt sind (bei einer USB-Platte oder einem NAS: ob es läuft). Fehlt eine, sieht ein gesundes Backup beschädigt aus. Wähle danach „Jetzt prüfen“.',
          'Welche Dateien betroffen sind, lässt sich nicht sicher sagen. Manche Stände lassen sich vielleicht nicht mehr ganz zurückholen. Deine anderen Ziele sind davon nicht betroffen.',
          'Reparieren kann die App ein Ziel nicht. Sie sichert weiter hinein, aber neue Backups können den Schaden erben. Aufräumen tut sie dort nicht mehr, damit nichts endgültig verschwindet.',
          'So fängst du neu an: Leg unter „Ziel hinzufügen“ ein neues Ziel in einem leeren Ordner an und hak es bei allen Einträgen an. Behalte das beschädigte Ziel, bis das neue so viele Stände hat, wie du brauchst; dann entferne es. Brauchst du bis dahin etwas aus einem älteren Stand, hol es zuerst aus einem anderen Ziel.',
          'Für Kundige: restic selbst kennt den Befehl repair. Wie du ein Ziel ohne die App mit restic öffnest, steht in der Anleitung der App (README) unter „Backups ohne die App lesen“. Tu das nur, wenn du weißt, was du tust.',
        ],
      },
      cleanUp: {
        title: 'Aufräumen',
        paragraphs: [
          'Entfernte und gelöschte Stände belegen am Ziel Platz, bis die App aufräumt. Das tut sie nach einem Backup von selbst, wenn das letzte Aufräumen des Ziels etwa eine Woche her ist; ein Ziel über das Internet räumt sie nur in seinem eigenen geplanten Backup auf. Wann zuletzt aufgeräumt wurde, steht unter „Einstellungen“ › „Ziele“ bei „Aufgeräumt:“. Mit „Jetzt aufräumen“ räumst du sofort auf.',
          'Meist dauert es wenige Minuten, bei einem großen Ziel eine Stunde oder länger. So lange warten alle Backups, und ein Aufräumen lässt sich nicht abbrechen. Die Übersicht zeigt, seit wann es läuft.',
          'Fehlen am Ziel Stände, die beim letzten Mal noch da waren, räumt die App nicht auf: Fehlt eine Platte, würde ein Aufräumen endgültig löschen, was diese Stände noch brauchen. Ist die Platte wieder da, räumt sie beim nächsten Mal von selbst auf.',
          'Hat die monatliche Prüfung in einem Ziel einen Schaden gefunden, räumt die App dort nicht mehr auf, bis eine Prüfung wieder „in Ordnung“ sagt.',
          'Lässt sich ein Ziel mehrmals nacheinander nicht aufräumen, sagt es dir die Übersicht. Die Backups gehen trotzdem weiter; im Protokoll steht, warum es nicht klappt.',
        ],
      },
      password: {
        title: 'Passwort vergessen',
        paragraphs: [
          'Hast du das Passwort deines Kontos vergessen, setzt du die Anmeldung zurück. Backup-Passwort, Notfallschlüssel, Ziele, Ordner und Protokoll bleiben erhalten.',
          'Öffne in Unraid unter „Docker“ den Container der App mit „Bearbeiten“. Ganz unten zeigt „Show more settings …“ die weiteren Einstellungen. Trag bei RESET_LOGIN einen beliebigen Wert ein, zum Beispiel 1, und wende die Änderung an.',
          'Beim Start schreibt die App einen Code in ihr Log. Öffne die App, gib unter „Konto anlegen“ den Code aus der untersten Zeile mit „Code für das Anlegen des Kontos:“ ein und leg das Konto neu an.',
          'Leere danach die Variable RESET_LOGIN wieder und wende die Änderung an.',
          'Das Backup-Passwort ist etwas anderes: Es liegt auf dem Server, damit Backups ohne Eingabe laufen. Im Notfall öffnet statt seiner auch der ausgedruckte Notfallschlüssel deine Backups.',
        ],
      },
      update: {
        title: 'Aktualisieren',
        paragraphs: [
          'Öffne in Unraid „Docker“ und wähle „Nach Updates suchen“. Meldet Unraid ein Update, aktualisiere den Container über sein Menü.',
          'Du aktualisierst die App wie jeden anderen Container in Unraid; anmelden musst du dich dafür nirgends. Meldet Unraid einen Fehler, prüf zuerst, ob der Server eine Verbindung ins Internet hat.',
          'Aktualisiere nicht, während ein Backup läuft. Ein Lauf, den ein Update unterbricht, steht im Protokoll als „Unterbrochen“; was bis dahin gesichert war, bleibt gesichert. Ist „Verpasste Backups nachholen“ an, holt die App einen geplanten Lauf nach dem Start nach.',
          'Deine Einstellungen bleiben bei einem Update erhalten; sie liegen im Datenordner der App. Baut ein Update die Datenbank um, legt die App vorher eine Kopie der alten daneben.',
        ],
      },
      internet: {
        title: 'Die App im Internet',
        paragraphs: [
          'Stelle die App nie ohne HTTPS ins Internet. Leg dafür einen Reverse Proxy mit HTTPS davor.',
          'Die App antwortet nur unter Namen, die sie kennt. Den Namen, unter dem du sie über den Reverse Proxy aufrufst, trägst du in der Variable ALLOWED_HOSTS ein, ohne http:// oder https:// und ohne Port. Mehrere Namen trennst du mit Kommas.',
          'Steht die App hinter genau einem Reverse Proxy, setz TRUST_PROXY auf 1. Dann nimmt sie die Adresse des Besuchers aus dem, was der Proxy meldet. Öffnest du die App direkt über ihre Adresse und ihren Port, lass TRUST_PROXY leer.',
          'Wer sich anmelden kann, steuert deinen Server: Die App kann Container und VMs anhalten und starten und jede Freigabe lesen und schreiben. Nimm ein langes Passwort. Nach mehreren falschen Passwörtern wartet die App vor dem nächsten Versuch.',
        ],
      },
      whoReads: {
        title: 'Wer deine Backups lesen kann',
        paragraphs: [
          'Deine Backups liegen verschlüsselt im Ziel. Öffnen kann sie nur, wer dein Backup-Passwort oder deinen Notfallschlüssel hat. Wer nur das Ziel in die Hand bekommt, zum Beispiel eine ausgebaute Platte, kann ohne eines der beiden nichts lesen.',
          'In jedem Ziel liegen auch die Einstellungen der App, verschlüsselt wie jedes Backup: deine Ordner, Container und VMs, die Ziele mit ihren Zugängen und die Benachrichtigungen. Damit richtet sich ein neuer Server im Notfall wieder ein. Dein Backup-Passwort und den Notfallschlüssel enthalten sie nie.',
          'Lesen kann diese Einstellungen, wer beides hat: Zugriff auf die Dateien eines Ziels und dein Backup-Passwort oder deinen Notfallschlüssel. Teilst du ein Ziel mit jemandem, etwa eine Freigabe deines NAS, schützt die Verschlüsselung. Gibst du dazu dein Backup-Passwort weiter, gibst du die Zugänge zu allen deinen Zielen mit, bei OneDrive damit dein ganzes OneDrive. Gib beides nie weiter.',
          'Backup-Passwort und Notfallschlüssel liegen auch auf dem Server, damit Backups ohne Eingabe laufen. Die Daten auf dem Server selbst schützen sie nicht.',
        ],
      },
      takenOver: {
        title: 'Ein anderer Server hat ein Ziel übernommen',
        paragraphs: [
          'Verbindet sich ein neuer Server mit einem Backup und sichert danach in dasselbe Ziel, hat er dieses Ziel übernommen. Merkt das der Server, der vorher dorthin gesichert hat, sichert er nicht mehr in dieses Ziel und zeigt es rot. Verloren geht dabei nichts: Übernehmen löscht keinen Stand.',
          'Bei dem Ziel stehen dann zwei Wege: „Ziel hier entfernen“ oder „Hier weiter sichern“. „Hier weiter sichern“ fragt dich vorher. Danach sichert dieser Server ab dem nächsten Backup wieder dorthin, und der andere hört bei seinem nächsten Backup auf.',
          'Sichern zwei Server in dasselbe Ziel, können sie beim Ausdünnen gegenseitig Stände löschen. Schalte deshalb den anderen Server aus, oder entferne das Ziel dort. Drückst du „Hier weiter sichern“ abwechselnd auf beiden Servern, geht das Ziel hin und her.',
          'Sichert ein alter Server mit einer älteren Version der App noch in ein Ziel, das dieser Server übernommen hat, zeigt die App es gelb. Schalte den alten Server aus und wähle dann bei dem Ziel „Der alte Server ist aus“.',
        ],
      },
    },
    /** The second sheet when the emergency key is printed (Design 7.2); the names and places of the targets come from the server. */
    emergencySheet: {
      title: 'Im Notfall',
      /** The nine steps of „Der Notfall, Schritt für Schritt", without a number (the list counts them). */
      steps: EMERGENCY_STEPS,
      targetsTitle: 'Deine Ziele',
      /** In the place of the list when the sheet has none (the print at the set-up, and while connecting). */
      noTargets:
        'Deine Ziele stehen hier noch nicht. Druck dieses Blatt später noch einmal unter „Einstellungen“ mit „Notfallschlüssel anzeigen“; dann stehen sie dabei.',
      noServer: 'Ohne Server: Das Programm „Wiederherstellen“ für den PC und seine Anleitung liegen auf deinem Stick.',
    },
  },
  /** Stände löschen: single states of a folder in one target, after a check, with the folder's name and the password. */
  deleteStates: {
    title: (item: string, target: string) => `Stände löschen: \u201e${item}\u201c in ${target}`,
    pick: 'Hak an, welche Stände weg sollen.',
    newest: 'der neueste',
    leavesSoon: 'fällt ohnehin bald weg',
    added: (size: string) => `${size} neu dazu`,
    /** Between the size, what came new and the marks of a state, behind its time. */
    factsSeparator: ' · ',
    count: (picked: number, all: number, left: number, target: string) =>
      `${picked} von ${all} ausgewählt. Danach ${left === 1 ? 'bleibt 1 Stand' : `bleiben ${left} Stände`} in ${target}.`,
    next: 'Weiter',
    back: 'Zurück',
    submit: 'Endgültig löschen',
    confirmTitle: 'Wirklich löschen?',
    gone: (n: number, item: string, target: string) =>
      n === 1
        ? `Dieser Stand von \u201e${item}\u201c in ${target} ist danach endgültig weg:`
        : `Diese ${n} Stände von \u201e${item}\u201c in ${target} sind danach endgültig weg:`,
    untouched: (target: string, left: number) =>
      `Andere Ziele und andere Ordner bleiben unberührt. In ${target} ${left === 1 ? 'bleibt 1 Stand' : `bleiben ${left} Stände`}. Den Platz gibt die App beim nächsten Aufräumen in ${target} frei.`,
    all: (item: string, target: string) => `Damit löschst du alle Stände von \u201e${item}\u201c in ${target}.`,
    othersLeft: (target: string, n: number) => (n === 1 ? `In ${target} bleibt 1 Stand.` : `In ${target} bleiben ${n} Stände.`),
    othersSome: (target: string) => `In ${target} bleiben Stände.`,
    noneLeft: (item: string) => `Danach gibt es von \u201e${item}\u201c kein einziges Backup mehr.`,
    uploadYields: 'Das erste Hochladen macht dafür kurz Platz.',
    typeName: 'Tippe zur Bestätigung den Namen ein:',
    password: 'Dein Passwort für die App:',
    wrongPassword: 'Das Passwort stimmt nicht.',
    /** 400 invalid_input mit field 'name' nach dem Passwort: der Name eines entfernten Ordners passt nicht mehr zum Ziel. */
    nameChanged: 'Der Name passt nicht zu den Ständen im Ziel. Schließe das Fenster und lade die Liste neu.',
    tooMany: (seconds: number) =>
      `Zu viele Versuche. Warte ${seconds < 60 ? (seconds === 1 ? '1 Sekunde' : `${seconds} Sekunden`) : Math.ceil(seconds / 60) === 1 ? '1 Minute' : `${Math.ceil(seconds / 60)} Minuten`}.`,
    /** Not errorCodeTexts.target_unreachable and target_timed_out: those speak of removing a folder. */
    unreachable: (target: string) => `Das Ziel \u201e${target}\u201c ist nicht erreichbar. Es wurde nichts gelöscht.`,
    timedOut: (target: string) =>
      `Das Ziel \u201e${target}\u201c hat nicht rechtzeitig geantwortet. Es wurde nichts gelöscht. Versuch es noch einmal.`,
    /** Below the counter when more states are ticked than one deletion takes. */
    tooManyPicked: (max: number) => `Du kannst höchstens ${max} Stände auf einmal löschen.`,
    /** While Weiter waits for the server's check. */
    checking: 'Die App prüft die Stände im Ziel \u2026',
    /** Closing the dialog does not stop the deletion at the server. */
    busyDeleting: 'Löscht \u2026 Schließen hält das Löschen nicht an.',
    /** A deletion was sent and no answer came back, or one the app does not know. */
    answerLost: 'Die Antwort auf das Löschen ist nicht angekommen. Ob Stände gelöscht wurden, zeigt die Liste; sie wird neu geladen.',
    deleted: (n: number, target: string, by: 'next_run' | 'own_scheduled_run') =>
      `${n === 1 ? '1 Stand' : `${n} Stände`} gelöscht. Den Platz gibt die App beim nächsten Aufräumen in ${target} frei (${by === 'own_scheduled_run' ? 'im nächsten geplanten Backup dieses Ziels' : 'nach dem nächsten Backup dorthin'}, wenn das Aufräumen fällig ist), oder sofort mit \u201aJetzt aufräumen\u2018 in den Einstellungen.`,
  },
  /** The program for the PC (3b): its page, and the sentences of the restore views that differ there. */
  program: {
    title: 'Backup Butler · Wiederherstellen',
    version: (v: string) => `Version ${v}`,
    where: 'Wo liegen deine Backups?',
    kindSftp: 'Hetzner Storage Box oder SFTP-Server',
    kindFolder: 'In einem Ordner, den dieser PC sieht (USB-Platte, Netzwerkfreigabe)',
    kindOneDrive: 'OneDrive',
    oneDrivePath: 'Ordner in OneDrive',
    /** path_not_found of an opening of OneDrive: the folder, or the wrong Microsoft account; the sign-in is kept. */
    oneDrivePathNotFound: 'Diesen Ordner gibt es in diesem OneDrive nicht. Prüf den Ordner und ob du dich mit dem Microsoft-Konto angemeldet hast, in dessen OneDrive deine Backups liegen.',
    kindGoogleDrive: 'Google Drive',
    gdrivePath: 'Ordner in Google Drive',
    gdriveClientId: 'Client-ID',
    gdriveClientSecret: 'Clientschlüssel',
    gdriveFromFile: 'Die Notfalldatei füllt beide Felder aus, wenn sie ein Ziel in Google Drive mit seinem Google-Zugang nennt. Sonst trag die zwei Werte ein, die du beim Anlegen des Google-Zugangs aufgehoben hast (Client ID und Client secret aus der Google Cloud Console).',
    gdriveSignInFirst: 'Melde dich zuerst bei Google an.',
    gdriveSignedIn: 'Angemeldet bei Google.',
    gdriveStep3: 'Melde dich mit dem Google-Konto an, in dessen Google Drive deine Backups liegen, und erlaube den Zugriff. Diese Seite merkt von selbst, wenn du fertig bist.',
    gdriveClientIdError: 'Die Client-ID sieht so aus: Ziffern, ein Bindestrich, Buchstaben und Ziffern, dann .apps.googleusercontent.com. Nimm sie aus deiner Notfalldatei oder aus dem, was du beim Anlegen des Google-Zugangs aufgehoben hast.',
    gdriveClientSecretError: 'Der Clientschlüssel hat 10 bis 100 Zeichen ohne Leerzeichen. Nimm ihn aus deiner Notfalldatei oder aus dem, was du beim Anlegen des Google-Zugangs aufgehoben hast.',
    gdrivePathNotFound: 'Diesen Ordner sieht das Programm in diesem Google Drive nicht. Prüf den Ordner, ob du dich mit dem Google-Konto angemeldet hast, in dessen Google Drive deine Backups liegen, und ob Client-ID und Clientschlüssel die deines Google-Zugangs sind. Stimmt das alles, lies in der Datei \u201eAnleitung.txt\u201c im Ordner des Programms unter \u201eAus Google Drive\u201c, wie du den Ordner im Browser herunterlädst und mit dem Programm öffnest.',
    kindS3: 'S3-Speicher',
    /** Under the fields of an S3 store, when the emergency file names one. */
    s3FromFile: 'Die Notfalldatei füllt Adresse, Speicherbereich und Ordner aus. Kennung und geheimen Teil des Zugangsschlüssels tippst du ein; hast du sie nicht mehr, erzeug beim Anbieter einen neuen.',
    /** Under „Adresse des Speichers". */
    s3EndpointHint: 'Ohne https://, so wie dein Anbieter sie nennt, zum Beispiel fsn1.your-objectstorage.com bei Hetzner in Falkenstein.',
    signInSteps: 'Wähle \u201eAnmeldeseite öffnen\u201c und melde dich im neuen Tab bei Microsoft an, mit dem Konto, in dessen OneDrive deine Backups liegen. Fragt Microsoft, ob \u201erclone\u201c auf deine Dateien zugreifen darf, stimm zu. Danach zeigt der Tab eine kurze Seite des Programms; schließ ihn dann und komm hierher zurück. Zeigt der Tab stattdessen eine Fehlermeldung, komm trotzdem hierher zurück: Hier steht, ob die Anmeldung geklappt hat.',
    signInWaiting: 'Wartet auf die Anmeldung bei Microsoft …',
    signedIn: 'Angemeldet bei Microsoft.',
    signInFirst: 'Melde dich zuerst bei Microsoft an.',
    openFile: 'Notfalldatei öffnen \u2026',
    openFileHint: 'füllt alles aus, außer den Passwörtern',
    fileBad: 'Diese Datei ist keine Notfalldatei der App.',
    /** A file of the app in which no target is one the program can open (none at all, or only kinds it does not know). */
    fileNone: 'In dieser Notfalldatei steht kein Ziel, das das Programm öffnen kann.',
    /** A choice of the kind of target of which the file read names none: the file is put aside for this opening. */
    fileUnused: 'Für dieses Öffnen wird die Notfalldatei nicht benutzt: Sie nennt kein Ziel dieser Art.',
    fileTarget: 'Welches Ziel?',
    /**
     * program_other_target of an opening of a folder that carried the id of the file's folder target: likely the
     * downloaded copy of another target, which only opens without the file.
     */
    otherTargetFromFile: 'In diesem Ordner liegt ein anderes Ziel als das, das die Notfalldatei für einen Ordner nennt. Ist es die Kopie eines anderen Ziels, zum Beispiel ein aus Google Drive oder OneDrive heruntergeladener Ordner, wähle oben \u201eBeenden\u201c, starte das Programm neu und öffne den Ordner ohne Notfalldatei.',
    fileFolderHint: (serverPath: string) =>
      `Auf dem Server lag dieses Ziel unter ${serverPath}. Wähle den Ordner, unter dem dieser PC es sieht, zum Beispiel die Freigabe im Netzwerk oder die USB-Platte.`,
    /** In place of fileFolderHint for a NAS or PC of the file: its share, its device and the folder in the share. */
    nasFolderHint: (share: string, host: string, folder: string) =>
      `Auf dem Server lag dieses Ziel in der Freigabe \u201e${share}\u201c auf dem Gerät \u201e${host}\u201c, im Ordner \u201e${folder}\u201c. Verbinde diese Freigabe auf diesem PC (im Explorer \u201eNetzlaufwerk verbinden\u201c) und wähle dann den Ordner.`,
    host: 'Adresse', port: 'Port', user: 'Benutzer', folder: 'Ordner',
    password: 'Passwort des Unterkontos', secret: 'Backup-Passwort oder Notfallschlüssel',
    folderPath: 'Ordner auf diesem PC', choose: 'Auswählen \u2026', chooseTitle: 'Ordner auf diesem PC wählen',
    open: 'Öffnen', opening: 'Öffnet \u2026',
    /** A field that is empty or that the program refused, by its label; the field is marked and has the focus. */
    fieldWrong: (label: string) => `Prüf das Feld \u201e${label}\u201c.`,
    /** internal_error of an opening, which the program answers without a line in its text window. */
    openFailed: 'Das Öffnen hat nicht geklappt. Versuch es noch einmal; klappt es wieder nicht, starte das Programm über \u201eWiederherstellen\u201c in seinem Ordner neu.',
    /** path_not_allowed in the folder choice of the PC: a folder the user may not read. */
    folderNotReadable: 'Diesen Ordner darf das Programm nicht lesen.',
    ownPc: 'Nutze das Programm auf deinem eigenen PC. Solange es läuft, kann ein anderes Programm in diesem Browser auf dem PC deine Backups lesen.',
    /** As ownPc, in the program's own window (there is no browser). */
    ownPcWindow: 'Nutze das Programm auf deinem eigenen PC. Solange es läuft, kann ein anderes Programm auf diesem PC deine Backups lesen.',
    firstHostKey: 'Ohne Notfalldatei verbunden. Der Server meldet sich mit diesem Schlüssel:',
    firstHostKeyAfter: 'Mit der Notfalldatei prüft das Programm ihn selbst.',
    /** As firstHostKey and firstHostKeyAfter, when the server names more than one key. */
    firstHostKeys: 'Ohne Notfalldatei verbunden. Der Server meldet sich mit diesen Schlüsseln:',
    firstHostKeysAfter: 'Mit der Notfalldatei prüft das Programm sie selbst.',
    another: 'Anderes Ziel öffnen',
    quit: 'Beenden',
    quitBusy: 'Beenden geht, wenn das Zurückholen fertig oder abgebrochen ist.',
    /** The button to open another target is locked while a restore runs. */
    anotherBusy: 'Ein anderes Ziel öffnest du, wenn das Zurückholen fertig oder abgebrochen ist.',
    quitDone: 'Das Programm ist beendet. Du kannst dieses Fenster schließen.',
    notConnected: 'Diese Seite ist nicht mit dem laufenden Programm verbunden. Starte das Programm über \u201eWiederherstellen\u201c in seinem Ordner neu.',
    /** In the program's own window (it has no text window), in place of notAnswering. */
    notAnsweringWindow: 'Das Programm antwortet nicht. Wähle \u201eErneut versuchen\u201c; hilft das nicht, schließ dieses Fenster und starte \u201eWiederherstellen\u201c in seinem Ordner neu.',
    /** The page's own state request got no answer (network), not a refusal of its cookie (notConnected). */
    notAnswering: 'Das Programm antwortet nicht. Ist sein Textfenster noch offen, wähle \u201eErneut versuchen\u201c; sonst starte das Programm über \u201eWiederherstellen\u201c in seinem Ordner neu.',
    restore: {
      unreachable: (target: string) => `${target} ist gerade nicht erreichbar. Prüf die Verbindung und versuch es noch einmal.`,
      unreachableLater: (target: string) => `${target} ist gerade nicht erreichbar. Versuch es später noch einmal.`,
      busy: (target: string) =>
        `In ${target} läuft gerade ein anderer Zugriff des Programms (etwa ein Herunterladen oder ein Zurückholen). Versuch es noch einmal, wenn das fertig ist.`,
      opening: (target: string) =>
        `${target} wird geöffnet \u2026 Beim ersten Mal lädt das Programm das Verzeichnis deiner Backups, das kann ein paar Minuten dauern.`,
      unpickable: 'Diesen Namen kann das Programm nicht einzeln zurückholen, nur mit dem Ordner darüber.',
      /**
       * The opened target holds no state of a folder, a container or a VM (the app never reaches it: it always offers its
       * removed entries). Etappe 8 (Design 5.7): the program shows containers and VMs too.
       */
      noFolders:
        'In diesem Ziel liegt kein Stand eines Ordners, eines Containers oder einer VM. Das Programm zeigt, was die App dorthin gesichert hat; ein erstes Hochladen, das nie fertig wurde, hinterlässt keinen Stand. Mit \u201eAnderes Ziel öffnen\u201c öffnest du ein anderes Ziel.',
      // Container und VMs im Programm (Etappe 8, Design 5.7 mit N1). `size`, `needed`, `free`: finished sizes (formatBytes).
      containerDone:
        'Die Dateien des Containers liegen jetzt in diesem Ordner. In Docker läuft dadurch nichts. Um ihn auf einem Unraid-Server wieder einzurichten, kopierst du die Ordner dorthin zurück und legst den Container mit der Vorlage aus „Beschreibung und Vorlage“ neu an.',
      vmDone:
        'Die Dateien der VM liegen jetzt in diesem Ordner. Als VM läuft dadurch nichts. Um sie auf einem Unraid-Server wieder einzurichten, kopierst du die Plattendateien dorthin und legst die VM mit ihrer Beschreibung neu an. NVRAM und TPM-Zustand brauchst du nur, wenn die VM mit UEFI oder TPM startete.',
      diskSize: (size: string) =>
        `Diese Plattendatei ist ${size} groß, so groß wie die Platte der VM. Das Programm prüft vorher, ob genug Platz frei ist.`,
      diskNoDownload: 'Eine Plattendatei lässt sich nicht herunterladen, nur in einen Ordner holen.',
      /** program_space_short with neededBytes and freeBytes; without them errorCodeTexts.program_space_short. */
      spaceShort: (needed: string, free: string) =>
        `Auf diesem Laufwerk ist nicht genug Platz: Die Datei braucht ${needed}, frei sind ${free}. Wähle ein anderes Laufwerk.`,
      newFolder: {
        text: (name: string) =>
          `Wähle einen Ordner auf diesem PC, zum Beispiel Downloads in deinem Benutzerordner. Das Programm legt darin einen neuen Ordner an, benannt nach dem Ordner und dem Stand, etwa \u201e${name}\u201c, und holt alles dort hinein. Wie er genau heißt, steht danach hier.`,
      },
      doneWarning: (n: number) =>
        n === 1
          ? 'Fertig mit Warnung: 1 Datei ließ sich nicht schreiben. Sie steht unten.'
          // Below stand the first RESTORE_FAILED_STEPS_MAX (20, server/src/restore/caps.ts) by name, the rest as a count.
          : n > 20
            ? `Fertig mit Warnung: ${n} Dateien ließen sich nicht schreiben; die ersten 20 stehen unten.`
            : `Fertig mit Warnung: ${n} Dateien ließen sich nicht schreiben. Sie stehen unten.`,
      doneIncomplete: (files: number, place: string, kept: number, failed: number) =>
        `Fertig mit Warnung: ${files === 1 ? '1 Datei' : `${files} Dateien`} nach ${place} zurückgeholt${kept === 0 ? '' : `, ${kept} behalten`}. ${
          failed === 1
            ? '1 Datei ließ sich nicht schreiben; sie steht unten'
            : `${failed} Dateien ließen sich nicht schreiben; ${failed > 20 ? 'die ersten 20 stehen unten' : 'sie stehen unten'}`
        }.`,
      cancelledFolder:
        'Abgebrochen. Was schon zurückgeholt war, liegt dort. Die Datei, an der das Programm gerade schrieb, kann unvollständig sein: Hol sie noch einmal zurück.',
      failed: 'Das Zurückholen hat nicht geklappt.',
      folderExists: 'Das Programm fand keinen freien Namen für den neuen Ordner. Wähle einen anderen Ordner.',
      /**
       * restore_place_refused: right before restic the run found the folder changed since the request (gone, unreadable,
       * now a link, in a target) or could not check it; the step names no reason.
       */
      placeRefused: (place: string) =>
        `In ${place} holt das Programm nicht zurück: Der Ordner hat sich verändert, seit du ihn gewählt hast, oder lässt sich gerade nicht prüfen. Es wurde nichts zurückgeholt. Wähle den Ordner noch einmal.`,
      placeTimedOut: 'Der Ordner auf diesem PC hat nicht rechtzeitig geantwortet. Es wurde nichts zurückgeholt.',
      /** After the check of the names before restic (narrowing) failed or ran out of time: nothing was made. */
      narrowingFailed: 'Es wurde nichts zurückgeholt. Versuch es noch einmal; bei einem sehr großen Ordner wähle Unterordner.',
      /** restore_failed with noWrite: the new folder could not be made (no right to write, read-only or full; restore-job.ts). */
      noWrite: (place: string) =>
        `In ${place} kann das Programm keinen Ordner anlegen: Es darf dort nicht schreiben, oder der Datenträger ist schreibgeschützt oder voll. Es wurde nichts zurückgeholt. Wähle einen anderen Ordner.`,
      hostKeyChanged: 'Der Server meldet sich jetzt mit einem anderen Schlüssel als beim Öffnen. Es wurde nichts zurückgeholt. Prüf die Adresse und öffne das Ziel noch einmal.',
      otherTarget: 'Dort liegt jetzt ein anderes Ziel als beim Öffnen. Es wurde nichts zurückgeholt. Öffne das Ziel noch einmal.',
      /** The program was ended while it restored (core.stop): the run says so before the server closes. */
      interrupted: (place: string) =>
        `Unterbrochen, weil das Programm beendet wurde. Was schon zurückgeholt war, liegt in ${place}; die Datei, an der das Programm gerade schrieb, kann unvollständig sein. Hol es noch einmal zurück.`,
      interruptedNothing: 'Unterbrochen, weil das Programm beendet wurde. Es wurde nichts zurückgeholt.',
      /** „Abbrechen" once the new folder was made: where it lies (the dialog promised to name it). */
      cancelledIn: (place: string) =>
        `Abgebrochen. Was schon zurückgeholt war, liegt in ${place}. Die Datei, an der das Programm gerade schrieb, kann unvollständig sein: Hol sie noch einmal zurück.`,
      /** After verifyFailed: where the folder lies. */
      verifyFailedIn: (place: string) => `Was zurückgeholt wurde, liegt in ${place}.`,
      /**
       * restore_failed with reason timed_out once restic ran (the step names the folder): only the limit of restic's check
       * of the written files on this PC ends a restore so (restic/client.ts, verifyMs); not the target.
       */
      verifyTimedOut:
        'Die Prüfung der zurückgeholten Dateien auf diesem PC ist nicht rechtzeitig fertig geworden. Ob alles richtig angekommen ist, ist deshalb nicht geprüft. Hol es noch einmal zurück.',
      /** invalid_input with field paths: more than 1000, or on Windows a name with \ or more than the command line holds (F4, F2). */
      pathsTooMany:
        'Das sind zu viele oder zu lange Namen für ein einziges Zurückholen auf diesem PC, oder einer der Namen enthält einen Rückstrich. Wähle weniger Einträge oder den Ordner darüber.',
      /**
       * In the program's own window (Wiederherstellen.exe), which has no text window: the sentences of failedWhy that
       * send the owner there, in place of those (host.ts chooses when the texts are needed, with inWindow()).
       */
      failedWhyWindow: {
        locked: 'Der Grund ist nicht bekannt. Welcher Fehler es war, zeigt dieses Fenster nicht: Starte dafür \u201eWiederherstellen.cmd\u201c im selben Ordner und hol es dort noch einmal zurück; in seinem Textfenster steht es dann.',
        upload_limit: 'Der Grund ist nicht bekannt. Welcher Fehler es war, zeigt dieses Fenster nicht: Starte dafür \u201eWiederherstellen.cmd\u201c im selben Ordner und hol es dort noch einmal zurück; in seinem Textfenster steht es dann.',
        killed: 'Der Grund ist nicht bekannt. Welcher Fehler es war, zeigt dieses Fenster nicht: Starte dafür \u201eWiederherstellen.cmd\u201c im selben Ordner und hol es dort noch einmal zurück; in seinem Textfenster steht es dann.',
        other: 'Der Grund ist nicht bekannt. Welcher Fehler es war, zeigt dieses Fenster nicht: Starte dafür \u201eWiederherstellen.cmd\u201c im selben Ordner und hol es dort noch einmal zurück; in seinem Textfenster steht es dann.',
      },
      failedWhy: {
        wrong_password: 'Das Backup-Passwort passt nicht mehr zum Ziel.',
        repo_missing: 'Das Ziel ist nicht mehr da.',
        target_full: 'Dort, wohin zurückgeholt wird, oder auf diesem PC ist kein Platz mehr frei.',
        timed_out: 'Das Ziel hat nicht rechtzeitig geantwortet.',
        stalled: 'Eine Viertelstunde lang kam das Zurückholen nicht voran.',
        locked: 'Der Grund ist nicht bekannt. Im Textfenster des Programms steht, welcher Fehler es war.',
        upload_limit: 'Der Grund ist nicht bekannt. Im Textfenster des Programms steht, welcher Fehler es war.',
        not_installed: 'Das Programm findet sein Werkzeug zum Lesen der Backups nicht. Entpacke das ZIP noch einmal ganz.',
        killed: 'Der Grund ist nicht bekannt. Im Textfenster des Programms steht, welcher Fehler es war.',
        other: 'Der Grund ist nicht bekannt. Im Textfenster des Programms steht, welcher Fehler es war. Hol es noch einmal zurück.',
      },
    },
    /**
     * In the program's own window (no text window), in place of the sentences of the same code in errors that send the
     * owner to the text window (programErrorText chooses, with inWindow()).
     */
    errorsWindow: {
      network: 'Das Programm antwortet nicht. Versuch es noch einmal; hilft das nicht, schließ dieses Fenster und starte \u201eWiederherstellen\u201c in seinem Ordner neu.',
      internal_error: 'Das hat nicht geklappt. Welcher Fehler es war, zeigt dieses Fenster nicht: Starte dafür \u201eWiederherstellen.cmd\u201c im selben Ordner und versuch es dort noch einmal; in seinem Textfenster steht es dann.',
      signin_failed: 'Die Anmeldung bei Microsoft hat nicht geklappt. Versuch es noch einmal. Woran es lag, zeigt dieses Fenster nicht: Starte dafür \u201eWiederherstellen.cmd\u201c im selben Ordner und melde dich dort an; in seinem Textfenster steht es dann.',
      gdrive_signin_failed: 'Google hat anders geantwortet, als das Programm es erwartet. Versuch es noch einmal. Woran es lag, zeigt dieses Fenster nicht: Starte dafür \u201eWiederherstellen.cmd\u201c im selben Ordner und melde dich dort an; in seinem Textfenster steht es dann.',
    },
    errors: {
      network: 'Das Programm antwortet nicht. Läuft sein Textfenster noch? Sonst starte es neu über \u201eWiederherstellen\u201c in seinem Ordner.',
      internal_error: 'Das hat nicht geklappt. Im Textfenster des Programms steht, welcher Fehler es war.',
      /** The program knows no login: its cookie is missing or of an earlier start (as notConnected). */
      not_logged_in: 'Diese Seite ist nicht mit dem laufenden Programm verbunden. Starte das Programm über \u201eWiederherstellen\u201c in seinem Ordner neu.',
      /** Opening (a folder not there or not readable, the folder at the server missing), the folder choice, the place. */
      path_not_found: 'Diesen Ordner gibt es nicht, oder das Programm kann ihn nicht öffnen.',
      /** The place of a restore: not readable, or the folder of the opened target cannot be reached to compare (pc-place). */
      path_not_allowed:
        'In diesen Ordner kann das Programm nicht zurückholen: Es darf ihn nicht lesen, oder es kann gerade nicht prüfen, ob er außerhalb des geöffneten Ziels liegt. Wähle einen anderen Ordner oder versuch es noch einmal.',
      restore_place_not_allowed: 'An diesen Platz kann das Programm nicht zurückholen. Hol es in einen anderen Ordner.',
      /** The place is the opened target's folder or lies in it, or it or a folder above it carries the marker of a target. */
      folder_in_target:
        'Dieser Ordner ist ein Backup-Ziel oder als Ziel gekennzeichnet, oder er liegt in einem solchen Ordner. Dorthin holt das Programm nicht zurück. Wähle einen anderen Ordner.',
      timed_out: 'Das Ziel oder der Ordner hat nicht rechtzeitig geantwortet. Prüf die Verbindung und versuch es noch einmal.',
      target_unreachable: 'Das Ziel ist gerade nicht erreichbar. Prüf die Verbindung und versuch es noch einmal.',
      target_timed_out: 'Das Ziel hat nicht rechtzeitig geantwortet. Prüf die Verbindung und versuch es noch einmal.',
      target_busy: 'In diesem Ziel läuft gerade ein anderer Zugriff des Programms (etwa ein Herunterladen oder ein Zurückholen). Versuch es noch einmal, wenn das fertig ist.',
      target_host_key_changed: 'Der Server meldet sich mit einem anderen Schlüssel als in der Notfalldatei. Prüf die Adresse.',
      state_unsupported: 'Diesen Stand kann das Programm nicht öffnen.',
      target_wrong_password: 'Das Backup-Passwort oder der Notfallschlüssel passt nicht zu diesem Backup.',
      signin_port_busy: 'Ein anderes Programm auf diesem PC belegt den Anschluss 53682, den die Anmeldung bei Microsoft braucht, oft ein anderes rclone. Beende es oder starte den PC neu, dann versuch es noch einmal.',
      signin_failed: 'Die Anmeldung bei Microsoft hat nicht geklappt. Versuch es noch einmal. Im Textfenster des Programms steht, woran es lag.',
      signin_code_refused: 'Microsoft hat die Anmeldung nicht abgeschlossen. Wähle noch einmal \u201eBei Microsoft anmelden\u201c.',
      signin_not_found: 'Diese Anmeldung bei Microsoft ist abgelaufen. Wähle noch einmal \u201eBei Microsoft anmelden\u201c.',
      signin_timed_out: 'Die Anmeldung bei Microsoft hat zu lange gedauert. Wähle noch einmal \u201eBei Microsoft anmelden\u201c.',
      onedrive_no_drive: 'Zu diesem Microsoft-Konto findet das Programm kein OneDrive, das es nutzen kann: keins oder mehrere. Melde dich mit einem anderen Konto an.',
      gdrive_client_not_found: 'Google kennt diese Client-ID nicht. Prüf, ob du sie ganz und richtig eingetragen hast: Sie steht in deiner Notfalldatei und bei dem, was du beim Anlegen des Google-Zugangs aufgehoben hast.',
      gdrive_client_wrong_type: 'Diese Client-ID gehört zu einem Client, der die Anmeldung mit Code nicht kann. Nimm die Client-ID aus deiner Notfalldatei oder die, die du beim Anlegen des Google-Zugangs aufgehoben hast.',
      gdrive_client_refused: 'Google lehnt den Zugang ab. Prüf Client-ID und Clientschlüssel (aus deiner Notfalldatei oder aus dem, was du beim Anlegen des Google-Zugangs aufgehoben hast) und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist.',
      gdrive_unreachable: 'Google ist gerade nicht erreichbar. Prüf die Internetverbindung des PCs und versuch es noch einmal.',
      gdrive_signin_not_found: 'Diese Anmeldung bei Google ist abgelaufen oder wurde durch eine neuere ersetzt. Wähle noch einmal \u201eBei Google anmelden\u201c.',
      gdrive_signin_denied: 'Google hat die Anmeldung nicht abgeschlossen. Wähle noch einmal \u201eBei Google anmelden\u201c.',
      gdrive_signin_timed_out: 'Der Code ist abgelaufen, bevor die Anmeldung bei Google fertig war. Wähle noch einmal \u201eBei Google anmelden\u201c.',
      gdrive_signin_failed: 'Google hat anders geantwortet, als das Programm es erwartet. Versuch es noch einmal. Im Textfenster des Programms steht, woran es lag.',
      gdrive_folder_twice: 'In diesem Google Drive gibt es zwei Ordner mit diesem Namen, die das Programm sehen kann, und es weiß nicht, welcher gemeint ist. Sieh in der Datei \u201eAnleitung.txt\u201c im Ordner des Programms unter \u201eAus Google Drive\u201c nach.',
      ...s3Texts,
      // The program only reads and has no storage area of its own to make: its own two sentences (review I3).
      s3_refused: 'Der Anbieter lehnt den Zugriff ab. Prüf Kennung und geheimen Teil (ganz, ohne Leerzeichen) und ob der Zugangsschlüssel diesen Speicherbereich lesen darf.',
      s3_bucket_missing: 'Diesen Speicherbereich gibt es unter dieser Adresse nicht. Prüf seinen Namen und ob er an diesem Standort liegt.',
    },
  },
  /** Words used by format.ts. */
  units: {
    bytes: ['KB', 'MB', 'GB', 'TB'],
    second: 's',
    minute: 'min',
    hour: 'h',
    /** A limit in words (formatLimit). */
    limitSeconds: (n: number) => (n === 1 ? '1 Sekunde' : `${n} Sekunden`),
    limitMinutes: (n: number) => (n === 1 ? '1 Minute' : `${n} Minuten`),
  },
  /** How long a first upload still takes (formatRemaining) or is expected to take (formatDurationEstimate). */
  remaining: {
    hours: (n: number) => (n === 1 ? 'noch etwa 1 Stunde' : `noch etwa ${n} Stunden`),
    days: (n: number) => (n === 1 ? 'noch etwa 1 Tag' : `noch etwa ${n} Tage`),
    underAnHour: 'noch weniger als eine Stunde',
    unknown: 'Dauer noch unbekannt',
    /** The span without the hedge (a sentence of its own brings it, or the value is a measured one). */
    spanHours,
    spanDays,
    estimateHours: (n: number) => `etwa ${spanHours(n)}`,
    estimateDays: (n: number) => `etwa ${spanDays(n)}`,
    estimateUnderAnHour: 'weniger als eine Stunde',
  },
  time: {
    justNow: 'gerade eben',
    minutesAgo: (n: number) => (n === 1 ? 'vor 1 Minute' : `vor ${n} Minuten`),
    hoursAgo: (n: number) => (n === 1 ? 'vor 1 Stunde' : `vor ${n} Stunden`),
    daysAgo: (n: number) => (n === 1 ? 'vor 1 Tag' : `vor ${n} Tagen`),
    today: 'heute',
    yesterday: 'gestern',
    tomorrow: 'morgen',
    /** Indexed as Date.getDay(): Sunday first. */
    weekdaysShort: ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'],
    todayAt: (time: string) => `Heute ${time}`,
    yesterdayAt: (time: string) => `Gestern ${time}`,
    /** A day before yesterday in words, without leading zeros: „am 3.12." (formatDayWord). */
    onDay: (day: number, month: number) => `am ${day}.${month}.`,
    /** The same day after „Seit": „dem 3.12." (formatSinceDayWord). */
    sinceDate: (day: number, month: number) => `dem ${day}.${month}.`,
  },
  errors: {
    codes: errorCodeTexts,
    network: 'Der Server antwortet nicht. Läuft der Container?',
    fallback: fallbackError,
    tooManyAttempts,
    /** Etappe 7: connect_settings_newer with ApiFailure.version (null: the answer named none). */
    connectSettingsNewer,
  },
  /**
   * What the language fixes in the way a number, a date or a list is written (Etappe 14). Every function gives the
   * German output of before, character for character; strings.en/format.ts writes the English (ruling R11).
   */
  format: {
    /** „A“, „A und B“, „A, B und C“; empty: ''. */
    list: (names: readonly string[]): string =>
      names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} und ${names[names.length - 1]}`,
    /** A number that is already rounded, with the decimal sign of the language: „1,2“. */
    decimal: (value: number): string => String(value).replace('.', ','),
    /** A whole number with its thousands separators: „1.234“. */
    thousands: (value: number): string => value.toLocaleString('de-DE'),
    /** A share as whole percent: „50 %“. */
    percent: (whole: number): string => `${whole} %`,
    /** A time of day: „03:05“. */
    clock: (hours: number, minutes: number): string => `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`,
    /** A time of day with seconds: „03:05:09“. */
    clockSeconds: (hours: number, minutes: number, seconds: number): string =>
      `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`,
    /** A day without its year: „03.12.“ (month 1 to 12). */
    dayMonth: (day: number, month: number): string => `${String(day).padStart(2, '0')}.${String(month).padStart(2, '0')}.`,
    /** A day with its year: „03.12.2026“. */
    date: (day: number, month: number, year: number): string =>
      `${String(day).padStart(2, '0')}.${String(month).padStart(2, '0')}.${year}`,
  },
};

/** The shape of every text: English (strings.en.ts) has to fill exactly this. */
export type Texts = typeof de;

/** A mark of a sketch of a page at Google (T6.3): its number, the Google label it points at, and its shape. */
export interface GoogleMark { n: number; label: string; shape: 'field' | 'button' | 'choice' | 'check' | 'text' | 'file' }
/** The sketch of a page at Google: its address (null: no page) and the marks. */
export interface GooglePicture { address: string | null; marks: readonly GoogleMark[] }
/** One step of the guided page (Etappe 11, T6.3): the clicks one by one, the value to copy, a hint and the sketch. */
export interface GoogleWayStep {
  station: string; heading: string; url: string | null;
  clicks: readonly string[]; copy: string | null; hint: string | null; picture: GooglePicture;
}

/**
 * The four steps of the Google access for the guided page: Google's short way, „Personal mode“ (Etappe 12), in the
 * order that worked for the owner on 13.12.2026. There is no page for branding, scopes or publishing any more. The
 * steps stand outside `t` as before; no sentence holds a forbidden word. The addresses are those of today. The names of
 * the buttons are Google's English ones, word for word.
 */
export const googleWayDe: readonly GoogleWayStep[] = [
  {
    station: 'Projekt anlegen',
    heading: 'Ein Projekt anlegen',
    url: 'https://console.cloud.google.com/auth/overview/personal?hl=en',
    clicks: [
      'Zeigt Google bei \u201ePersonal mode project\u201c eine Auswahl, wähle dort \u201eCreate a new project\u201c.',
      'Wähle bei \u201eApplication type\u201c \u201eDesktop app\u201c.',
      'Setz den Haken bei den \u201eTerms of Service\u201c.',
      'Wähle \u201eContinue\u201c.',
      'Google zeigt ein Fenster mit \u201eClient ID\u201c und \u201eClient secret\u201c. Schließ es: Diesen ersten Zugang braucht die App nicht.',
    ],
    copy: null,
    hint: 'Google legt dabei ein Projekt mit dem Namen \u201epersonal-mode-app\u201c an. Es gilt nur für das Google-Konto, mit dem du gerade angemeldet bist: Nur dieses Konto kann sich später in der App bei Google anmelden.',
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
    station: 'Zugang anlegen',
    heading: 'Den Zugang anlegen',
    url: 'https://console.developers.google.com/auth/clients?hl=en',
    clicks: [
      'Prüf, dass oben das Projekt \u201epersonal-mode-app\u201c gewählt ist.',
      'Wähle \u201eCreate client\u201c.',
      'Wähle bei \u201eApplication type\u201c \u201eTVs and Limited Input devices\u201c.',
      'Trag bei \u201eName\u201c den Namen unten ein.',
      'Wähle \u201eCreate\u201c. Google zeigt jetzt \u201eClient ID\u201c und \u201eClient secret\u201c.',
      'Wähle \u201eDownload JSON\u201c und merk dir, wo die Datei liegt.',
    ],
    copy: 'Backup Butler',
    hint: 'Nimm genau diesen Typ: Nur mit ihm geht die Anmeldung mit Code. Gibt es \u201eDownload JSON\u201c nicht, lass das Fenster mit den zwei Werten offen. In Schritt 4 trägst du sie dann von Hand ein.',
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
    station: 'Drive einschalten',
    heading: 'Google Drive einschalten',
    url: 'https://console.cloud.google.com/apis/enableflow;apiid=drive.googleapis.com',
    clicks: [
      'Prüf, dass oben das Projekt \u201epersonal-mode-app\u201c gewählt ist.',
      'Wähle \u201eNext\u201c.',
      'Wähle \u201eEnable\u201c.',
    ],
    copy: null,
    hint: 'Fertig ist der Schritt, sobald Google meldet, dass die \u201eGoogle Drive API\u201c eingeschaltet ist. Fragt Google anders, bestätige, bis es so weit ist.',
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
    station: 'Datei wählen',
    heading: 'Die Datei von Google hier wählen',
    url: null,
    clicks: [
      'Wähle unten die Datei, die du in Schritt 2 heruntergeladen hast. Sie heißt meist client_secret_\u2026.json.',
      'Wähle \u201eSpeichern\u201c.',
    ],
    copy: null,
    hint: null,
    picture: { address: null, marks: [{ n: 1, label: 'client_secret_\u2026.json', shape: 'file' }] },
  },
];
