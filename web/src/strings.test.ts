import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ApiErrorCode, CopyDirectReason, CopyFailReason, NotifyFailureCode, StepCode } from '@api';
import { describe, expect, it } from 'vitest';
import { ApiFailure, type ClientErrorCode } from './api.ts';
import { dueDay, errorText, googleDriveErrorText, googleWay, sinceDay, t } from './strings.ts';

/** The codes only Google Drive answers, and those the program answers for it. */
const GDRIVE_CODES: ApiErrorCode[] = [
  'gdrive_client_missing', 'gdrive_client_not_found', 'gdrive_client_wrong_type', 'gdrive_client_refused', 'gdrive_client_in_use',
  'gdrive_unreachable', 'gdrive_signin_not_found', 'gdrive_signin_denied', 'gdrive_signin_timed_out', 'gdrive_signin_failed',
  'gdrive_folder_twice', 'gdrive_other_account',
];
const GDRIVE_PROGRAM_CODES = [
  'gdrive_client_not_found', 'gdrive_client_wrong_type', 'gdrive_client_refused', 'gdrive_unreachable', 'gdrive_signin_not_found',
  'gdrive_signin_denied', 'gdrive_signin_timed_out', 'gdrive_signin_failed', 'gdrive_folder_twice',
] as const;

/** Backup jargon the interface never shows. The German "Tag" (day) is allowed. */
const FORBIDDEN = ['Repository', 'Backend', 'Snapshot', 'Retention', 'Policy', 'Prune', 'Check', 'Key'];

/** One sentence for "no target", with German quotation marks around the button and the area. */
const NO_TARGET =
  'Für die Ordner ist noch kein Ziel angelegt. Lege eines unter \u201eEinstellungen\u201c an.';

/** Arguments for the text functions; several values reach singular and plural branches. */
const SAMPLE_ARGUMENTS = [1, 2, 90];

/** Every text in a strings object: plain strings, arrays, nested groups and the output of functions. */
function textsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'function') {
    const fn = value as (...args: unknown[]) => unknown;
    return SAMPLE_ARGUMENTS.flatMap((sample) => {
      const same = Array.from({ length: fn.length }, () => sample);
      try {
        return textsOf(fn(...same));
      } catch {
        // A function over a list (the names of new containers, the chain of a circle): a list of the sample, as strings.
        return textsOf(fn(...same.map((one) => [String(one)])));
      }
    });
  }
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(textsOf);
  return [];
}

/** The forbidden words that occur in `text` as whole words, ignoring case. */
function forbiddenWordsIn(text: string): string[] {
  return FORBIDDEN.filter((word) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu').test(text));
}

describe('forbidden words', () => {
  it('are found as whole words in any case', () => {
    expect(forbiddenWordsIn('Snapshot erstellt')).toEqual(['Snapshot']);
    expect(forbiddenWordsIn('der key fehlt')).toEqual(['Key']);
    expect(forbiddenWordsIn('Prune, dann CHECK.')).toEqual(['Prune', 'Check']);
    expect(forbiddenWordsIn('Checkliste, Keyboard, Snapshots, Keyübergabe')).toEqual([]);
    expect(forbiddenWordsIn('vor 1 Tag')).toEqual([]);
  });

  it('reach every text, including the generated ones', () => {
    const texts = textsOf(t);
    expect(texts).toContain('Abmelden');
    expect(texts).toContain('sonntags');
    expect(texts).toContain('vor 1 Tag');
    expect(texts).toContain('vor 2 Tagen');
    expect(texts).toContain('Zu viele Fehlversuche. Versuch es in 2 Minuten wieder.');
    expect(texts).toContain('Schließen');
    expect(texts).toContain('Lege zuerst das Backup-Passwort fest.');
    expect(texts).toContain(
      'Der Notfallschlüssel fehlt auf dem Server. Deine Backups laufen weiter und lassen sich mit dem Backup-Passwort öffnen. Unter „Einstellungen“ mit „Notfallschlüssel anzeigen“ legst du ihn vom Ausdruck zurück.',
    );
  });

  it('appear in no text of the interface', () => {
    const offending = textsOf(t).filter((text) => forbiddenWordsIn(withoutUnraidWords(withoutProviderNames(text))).length > 0);
    expect(offending).toEqual([]);
  });

  it('let the word of Unraid for the snapshot of a VM pass only under a disk of a VM', () => {
    // Unraid's VM manager calls it so; the app's own word for a backed-up state stays „Stand“.
    expect(t.vms.disks.chain('base.qcow2')).toBe('baut auf base.qcow2 auf (Snapshot)');
    const marked = textsOf(t).filter((text) => text !== withoutUnraidWords(text));
    expect(marked).toEqual(textsOf(t.vms.disks.chain));
    expect(forbiddenWordsIn('Snapshot von Windows 11')).toEqual(['Snapshot']);
  });

  it('pass only in the literal names of a provider, and only there', () => {
    // H22: Wasabi's console names the two parts of the key so; the sentence quotes them.
    const quoting = textsOf(t).filter((text) => text !== withoutProviderNames(text));
    expect(quoting).toEqual([t.s3Form.keyHelp.wasabi]);
  });
});

/** The names a provider's console shows, quoted word for word in its sentence (H22): not words of the app. */
const PROVIDER_NAMES = ['\u201eAccess Key\u201c', '\u201eSecret Key\u201c'];

function withoutProviderNames(text: string): string {
  return PROVIDER_NAMES.reduce((rest, name) => rest.replaceAll(name, ''), text);
}

/** How the line under a disk of a VM names what Unraid calls so (Etappe 5, Design 10): Unraid's word, not one of the app. */
const UNRAID_VM_SNAPSHOT = ' auf (Snapshot)';

function withoutUnraidWords(text: string): string {
  return text.replaceAll(UNRAID_VM_SNAPSHOT, ' auf');
}

describe('a target that is overdue', () => {
  it.each([
    [1, 'Fotos ist seit 1 Tag nicht in Lokale Platte gesichert.', 'Lokale Platte seit 1 Tag nicht', 'Lokale Platte: seit 1 Tag nicht gesichert'],
    [2, 'Fotos ist seit 2 Tagen nicht in Lokale Platte gesichert.', 'Lokale Platte seit 2 Tagen nicht', 'Lokale Platte: seit 2 Tagen nicht gesichert'],
  ])('says %d day(s) in correct German', (days, reason, row, open) => {
    expect(t.overview.reasons.pairOverdue('Fotos', 'Lokale Platte', days)).toBe(reason);
    expect(t.overview.overdueRow('Lokale Platte', days)).toBe(row);
    expect(t.overview.overdueOpen('Lokale Platte', days)).toBe(open);
  });
});

describe('errorText', () => {
  it.each([
    ['bad_credentials', 'Benutzername oder Passwort stimmt nicht.'],
    ['invalid_input', 'Bitte prüfe deine Eingaben.'],
    ['setup_already_done', 'Das Konto gibt es schon. Melde dich an.'],
    ['setup_required', 'Es gibt noch kein Konto. Lege zuerst eines an.'],
    ['not_logged_in', 'Du bist nicht mehr angemeldet.'],
    ['network', 'Der Server antwortet nicht. Läuft der Container?'],
    ['internal_error', 'Das hat nicht geklappt. Im Log des Containers steht mehr.'],
    ['unknown', 'Das hat nicht geklappt. Im Log des Containers steht mehr.'],
    ['host_not_allowed', 'Diese Adresse ist nicht freigegeben.'],
    ['backup_password_already_set', 'Das Backup-Passwort ist schon festgelegt.'],
    ['backup_password_required', 'Lege zuerst das Backup-Passwort fest.'],
    ['path_not_allowed', 'Dieser Ordner ist nicht erlaubt.'],
    ['path_not_found', 'Den Ordner gibt es nicht.'],
    [
      'target_not_empty',
      'Der Ordner ist nicht leer. Wähle einen leeren Ordner oder einen, in dem schon ein Backup dieser App liegt.',
    ],
    ['target_wrong_password', 'In diesem Ordner liegt ein Backup mit einem anderen Passwort.'],
    ['name_taken', 'Den Namen gibt es schon.'],
    ['already_added', 'Das ist schon eingetragen.'],
    ['target_in_use', 'Dieses Ziel wird noch verwendet.'],
    ['nothing_to_back_up', 'Es ist nichts eingeschaltet, das gesichert werden kann.'],
    ['no_target', NO_TARGET],
    [
      'target_not_on_disk',
      'Dieser Ordner liegt nicht auf einer Platte. Wähle einen Ordner in einer Freigabe oder auf einer eingehängten Platte.',
    ],
    [
      'target_setup_failed',
      'Das Ziel ließ sich nicht anlegen. Lässt sich in den Ordner schreiben, und ist dort noch Platz? Im Log des Containers steht mehr.',
    ],
    [
      'emergency_key_missing',
      'Der Notfallschlüssel fehlt auf dem Server. Deine Backups laufen weiter und lassen sich mit dem Backup-Passwort öffnen. Unter „Einstellungen“ mit „Notfallschlüssel anzeigen“ legst du ihn vom Ausdruck zurück.',
    ],
    ['missing_request_header', 'Die Anfrage war unvollständig. Lade die Seite neu.'],
    ['not_found', 'Das gibt es nicht mehr. Lade die Seite neu.'],
    ['folder_not_here', 'Hier lässt sich kein Ordner anlegen. Öffne zuerst eine Freigabe oder einen Ordner auf einer Platte.'],
    [
      'folder_in_target',
      'In einem Backup-Ziel und im Datenordner der App lässt sich kein Ordner anlegen. Geh eine Ebene höher.',
    ],
    ['folder_exists', 'Den Ordner gibt es schon.'],
    ['folder_not_created', 'Der Ordner ließ sich nicht anlegen. Lässt sich dort schreiben?'],
    // Etappe 3a: true in every state the server answers the code in (a full gate, a missing file, a long query).
    ['busy', 'Gerade l\u00e4uft oder wartet ein Backup, ein Zur\u00fcckholen, ein L\u00f6schen oder ein Aufr\u00e4umen. Warte, bis es fertig ist, und versuch es dann noch einmal.'],
    ['target_busy', 'In diesem Ziel l\u00e4uft gerade ein anderer Zugriff, ein Aufr\u00e4umen oder ein L\u00f6schen. Versuch es noch einmal, wenn das fertig ist.'],
    ['state_path_not_found', 'Diesen Eintrag gibt es in diesem Stand nicht.'],
    ['search_too_short', 'Gib mindestens drei und h\u00f6chstens 200 Zeichen ein.'],
    ['states_changed', 'Die St\u00e4nde haben sich inzwischen ge\u00e4ndert. Es wurde nichts gel\u00f6scht. Die Liste wird neu geladen; w\u00e4hle danach noch einmal.'],
    ['states_other_host', 'Mindestens ein angehakter Stand stammt von einem anderen Server oder von diesem unter einem früheren Namen. Solche Stände löscht die App nicht. Es wurde nichts gelöscht.'],
    ['states_not_deleted', 'Die App konnte die St\u00e4nde nicht l\u00f6schen. Es wurde nichts gel\u00f6scht. Im Protokoll steht mehr.'],
    ['states_partly_deleted', 'Das L\u00f6schen wurde unterbrochen. Ein Teil der St\u00e4nde kann schon gel\u00f6scht sein. Die Liste wird neu geladen; w\u00e4hle danach noch einmal.'],
  ] as const)('maps %s', (code, text) => {
    expect(errorText(code)).toBe(text);
  });

  it('has a sentence for each new code of the sign-in and none for signin_expired', () => {
    const sentences = {
      signin_not_found: 'Diese Anmeldung bei Microsoft ist abgelaufen oder wurde durch eine neuere ersetzt. W\u00e4hle noch einmal \u201eBei Microsoft anmelden\u201c.',
      signin_wrong_address: 'Das ist nicht die Adresse der Seite, auf der du nach der Anmeldung gelandet bist. Kopiere die ganze Adresse aus der Adresszeile des Tabs mit der Fehlerseite: Sie beginnt mit \u201ehttp://localhost:53682/?code=\u201c.',
      signin_other_state: 'Diese Adresse geh\u00f6rt zu einer fr\u00fcheren Anmeldung. Nimm die Adresse aus dem Tab, den du zuletzt mit \u201eAnmeldeseite \u00f6ffnen\u201c ge\u00f6ffnet hast.',
      signin_cancelled: 'Microsoft hat die Anmeldung nicht abgeschlossen, zum Beispiel weil du \u201eNein\u201c oder \u201eAbbrechen\u201c gew\u00e4hlt hast. W\u00e4hle noch einmal \u201eAnmeldeseite \u00f6ffnen\u201c.',
      signin_code_refused: 'Microsoft hat den Code aus der Adresse nicht angenommen. Er gilt nur wenige Minuten und nur einmal. W\u00e4hle noch einmal \u201eBei Microsoft anmelden\u201c und f\u00fcge die neue Adresse gleich ein.',
      signin_port_busy: 'Eine andere Anmeldung bei Microsoft belegt gerade den Anschluss 53682. Versuch es in einer Minute noch einmal; klappt es dann nicht, starte den Container neu.',
      signin_failed: 'Die Anmeldung bei Microsoft hat nicht geklappt. Versuch es noch einmal. Im Log des Containers steht, woran es lag.',
      signin_timed_out: 'Die Anmeldung bei Microsoft hat zu lange gedauert. W\u00e4hle noch einmal \u201eBei Microsoft anmelden\u201c und f\u00fcge die Adresse gleich nach der Anmeldung ein.',
      onedrive_no_drive: 'Zu diesem Microsoft-Konto findet die App kein OneDrive, das sie nutzen kann: keins oder mehrere. Melde dich mit einem anderen Konto an.',
      signin_other_account: 'Du hast dich mit einem anderen Microsoft-Konto angemeldet als beim Anlegen dieses Ziels. Melde dich mit dem Konto an, in dessen OneDrive der Ordner liegt.',
      onedrive_unreachable: 'OneDrive ist gerade nicht erreichbar. Pr\u00fcf die Internetverbindung des Servers und versuch es in ein paar Minuten noch einmal.',
    } as const;
    for (const [code, text] of Object.entries(sentences)) expect(errorText(code as ApiErrorCode), code).toBe(text);
    expect(Object.keys(t.errors.codes)).not.toContain('signin_expired');
  });

  it('has a sentence for each code of Google Drive', () => {
    const sentences = {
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
    } as const;
    for (const [code, text] of Object.entries(sentences)) expect(errorText(code as ApiErrorCode), code).toBe(text);
    expect(Object.keys(sentences)).toHaveLength(12);
  });

  it('says in the log why a backup stopped at the daily limit of Google', () => {
    expect(t.log.reasons.upload_limit).toBe('Google nimmt gerade nichts mehr an: Entweder sind heute schon 750 GB hochgeladen, oder es waren zu viele Anfragen in kurzer Zeit. Der nächste Lauf macht weiter.');
  });

  it('words the program\'s restore sentence for an upload limit like the unknown reasons', () => {
    expect(t.program.restore.failedWhy.upload_limit).toBe(t.program.restore.failedWhy.locked);
    expect(t.program.restore.failedWhy.upload_limit).toBe(t.program.restore.failedWhy.killed);
  });

  it('says the same where \u201eNeuer Ordner" is locked and where the server refuses the place', () => {
    expect(t.folderPicker.newFolderNotHere).toBe(errorText('folder_not_here'));
  });

  it('says the same about a missing target wherever it comes up', () => {
    expect(t.overview.reasons.noTarget).toBe(NO_TARGET);
  });

  it('names the button of the folder\u2019s dialog where targets are set up and none is ticked', () => {
    expect(t.overview.reasons.noTargetTicked).toBe(
      `Kein eingeschalteter Ordner hat ein Ziel angehakt. Öffne einen Ordner und wähle \u201e${t.overview.whereAndHowLong}\u201c.`,
    );
    expect(t.overview.noTargetTickedItem).toBe(`Dieser Ordner hat kein Ziel angehakt. Wähle \u201e${t.overview.whereAndHowLong}\u201c.`);
  });

  it('gives every code of the table its own text, except internal_error', () => {
    const codes = Object.keys(t.errors.codes) as ApiErrorCode[];
    expect(codes).toContain('too_many_attempts');
    expect(codes).toContain('no_target');
    const generic = codes.filter((code) => errorText(code) === t.errors.fallback);
    expect(generic).toEqual(['internal_error']);
  });

  it('falls back to the general text for a code it does not know', () => {
    expect(errorText('something_new' as ClientErrorCode)).toBe(t.errors.fallback);
    expect(errorText('toString' as ClientErrorCode)).toBe(t.errors.fallback);
  });

  it.each([
    [30, 'Zu viele Fehlversuche. Versuch es in 30 Sekunden wieder.'],
    [1, 'Zu viele Fehlversuche. Versuch es in 1 Sekunde wieder.'],
    [59, 'Zu viele Fehlversuche. Versuch es in 59 Sekunden wieder.'],
    [60, 'Zu viele Fehlversuche. Versuch es in 1 Minute wieder.'],
    [90, 'Zu viele Fehlversuche. Versuch es in 2 Minuten wieder.'],
  ])('rounds the wait of %d s', (seconds, text) => {
    expect(errorText('too_many_attempts', seconds)).toBe(text);
  });

  it('names the shortest wait when the server names none, as in stage 1', () => {
    expect(errorText('too_many_attempts')).toBe('Zu viele Fehlversuche. Versuch es in 1 Sekunde wieder.');
    expect(errorText('too_many_attempts', 0)).toBe('Zu viele Fehlversuche. Versuch es in 1 Sekunde wieder.');
  });
});

describe('the sentences of OneDrive', () => {
  const ALSO_FORBIDDEN = ['Token', 'OAuth', 'Remote', 'Key'];
  const wordsIn = (text: string, words: string[]) =>
    words.filter((word) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu').test(text));

  it('finds the forbidden words of OneDrive as whole words only', () => {
    expect(wordsIn('Dein Token ist abgelaufen', ALSO_FORBIDDEN)).toEqual(['Token']);
    expect(wordsIn('Tokenliste, Keyboard, Anmeldetoken', ALSO_FORBIDDEN)).toEqual([]);
  });

  it('keeps the forbidden words out of every sentence of OneDrive', () => {
    const own = [
      t.oneDrive,
      t.settings.targets.addKinds.onedrive,
      t.settings.targets.signinExpired,
      t.settings.targets.reSignIn,
      t.settings.targets.reSignInTitle,
      t.settings.targets.reSignInText,
      t.settings.targets.reSignInDone,
      t.settings.targets.reSignInDoneUnreachable,
      t.settings.targets.reSignInStillRefused,
      t.settings.targets.testSigninExpired,
      t.overview.reasons.signinExpired,
      t.log.steps.signin_expired,
      t.log.steps.signin_expired_restore,
      t.program.kindOneDrive,
      t.program.oneDrivePath,
      t.program.oneDrivePathNotFound,
      t.program.signInSteps,
      t.program.signInWaiting,
      t.program.signedIn,
      t.program.signInFirst,
      t.program.errors.signin_port_busy,
      t.program.errors.signin_failed,
      t.program.errors.signin_code_refused,
      t.program.errors.signin_not_found,
      t.program.errors.signin_timed_out,
    ];
    const texts = textsOf(own);
    expect(texts.length).toBeGreaterThan(40);
    const offending = texts.filter((text) => [...forbiddenWordsIn(text), ...wordsIn(text, ALSO_FORBIDDEN)].length > 0);
    expect(offending).toEqual([]);
  });

  it('speaks of OneDrive, never of a server, in the sentences of a OneDrive target', () => {
    const texts = [t.oneDrive.notConnected, t.oneDrive.connectedNoSpace, t.errors.codes.onedrive_unreachable];
    for (const text of texts) {
      expect(text).toContain('OneDrive');
      for (const phrase of ['Der Server', 'Adresse und Port', 'Zugang von außen']) expect(text).not.toContain(phrase);
    }
  });

  it('names the target in the sentences that need it, whatever its name', () => {
    for (const name of ['OneDrive', 'Meine Bilder 2024', 'Storage Box']) {
      expect(t.settings.targets.reSignInTitle(name)).toBe(`${name}: neu anmelden`);
      expect(t.overview.reasons.signinExpired(name).split(name)).toHaveLength(3);
      expect(t.log.steps.signin_expired_restore(name).split(name)).toHaveLength(3);
    }
  });

  it('keeps no personal detail in the sentences of the program', () => {
    const texts = textsOf([t.program.signInSteps, t.program.errors.signin_port_busy, t.oneDrive]);
    expect(texts.join('\n')).not.toMatch(/@|\/mnt\/|\b\d{1,3}(\.\d{1,3}){3}\b/);
  });

  // The sentences that were ruled word for word: a changed wording fails here, not only where a test reads it by
  // reference. Each text is written out as it stands in strings.ts.
  it.each([
    ['t.program.signInSteps', t.program.signInSteps, 'Wähle \u201eAnmeldeseite öffnen\u201c und melde dich im neuen Tab bei Microsoft an, mit dem Konto, in dessen OneDrive deine Backups liegen. Fragt Microsoft, ob \u201erclone\u201c auf deine Dateien zugreifen darf, stimm zu. Danach zeigt der Tab eine kurze Seite des Programms; schließ ihn dann und komm hierher zurück. Zeigt der Tab stattdessen eine Fehlermeldung, komm trotzdem hierher zurück: Hier steht, ob die Anmeldung geklappt hat.'],
    ['t.oneDrive.help', t.oneDrive.help, 'Die App braucht Zugriff auf dein OneDrive. Microsoft gibt ihn für alle deine Dateien; die App arbeitet nur im Ordner, den du hier angibst.'],
    ['t.oneDrive.notConnected', t.oneDrive.notConnected, 'Keine Verbindung zu OneDrive. Prüf die Internetverbindung des Servers und versuch es in ein paar Minuten noch einmal.'],
    ['t.oneDrive.waitNote', t.oneDrive.waitNote, 'Die App wartet 15 Minuten auf die Adresse. Danach wähle noch einmal \u201eBei Microsoft anmelden\u201c.'],
    ['t.program.errors.onedrive_no_drive', t.program.errors.onedrive_no_drive, 'Zu diesem Microsoft-Konto findet das Programm kein OneDrive, das es nutzen kann: keins oder mehrere. Melde dich mit einem anderen Konto an.'],
    ['t.program.errors.signin_port_busy', t.program.errors.signin_port_busy, 'Ein anderes Programm auf diesem PC belegt den Anschluss 53682, den die Anmeldung bei Microsoft braucht, oft ein anderes rclone. Beende es oder starte den PC neu, dann versuch es noch einmal.'],
    ['t.program.errors.signin_failed', t.program.errors.signin_failed, 'Die Anmeldung bei Microsoft hat nicht geklappt. Versuch es noch einmal. Im Textfenster des Programms steht, woran es lag.'],
    ['t.program.errors.signin_code_refused', t.program.errors.signin_code_refused, 'Microsoft hat die Anmeldung nicht abgeschlossen. Wähle noch einmal \u201eBei Microsoft anmelden\u201c.'],
    ['t.program.errors.signin_not_found', t.program.errors.signin_not_found, 'Diese Anmeldung bei Microsoft ist abgelaufen. Wähle noch einmal \u201eBei Microsoft anmelden\u201c.'],
    ['t.program.errors.signin_timed_out', t.program.errors.signin_timed_out, 'Die Anmeldung bei Microsoft hat zu lange gedauert. Wähle noch einmal \u201eBei Microsoft anmelden\u201c.'],
    ['t.errors.codes.program_other_target', t.errors.codes.program_other_target, 'Dort liegt ein anderes Ziel als erwartet. Prüf, ob du das richtige Ziel und den richtigen Ordner angegeben hast, und öffne es noch einmal.'],
    ['t.program.otherTargetFromFile', t.program.otherTargetFromFile, 'In diesem Ordner liegt ein anderes Ziel als das, das die Notfalldatei für einen Ordner nennt. Ist es die Kopie eines anderen Ziels, zum Beispiel ein aus Google Drive oder OneDrive heruntergeladener Ordner, wähle oben \u201eBeenden\u201c, starte das Programm neu und öffne den Ordner ohne Notfalldatei.'],
    ['t.settings.targets.reSignInText', t.settings.targets.reSignInText, 'Melde dich mit demselben Microsoft-Konto an wie beim Anlegen dieses Ziels.'],
    ['t.settings.targets.reSignInDone', t.settings.targets.reSignInDone, 'Angemeldet. Das Ziel ist erreichbar.'],
    ['t.settings.targets.reSignInDoneUnreachable', t.settings.targets.reSignInDoneUnreachable, 'Angemeldet. Das Ziel ist gerade trotzdem nicht erreichbar; die App versucht es bei der nächsten Prüfung wieder.'],
    ['t.settings.targets.reSignInStillRefused', t.settings.targets.reSignInStillRefused, 'Microsoft hat auch die neue Anmeldung abgelehnt. Wähle noch einmal \u201eBei Microsoft anmelden\u201c.'],
    ['t.program.oneDrivePathNotFound', t.program.oneDrivePathNotFound, 'Diesen Ordner gibt es in diesem OneDrive nicht. Prüf den Ordner und ob du dich mit dem Microsoft-Konto angemeldet hast, in dessen OneDrive deine Backups liegen.'],
  ])('says %s word for word', (_name, text, expected) => {
    expect(text).toBe(expected);
  });
});

describe('the sentences of Google Drive', () => {
  const ALSO_FORBIDDEN = ['Token', 'OAuth', 'Remote', 'Key'];
  const wordsIn = (text: string, words: string[]) =>
    words.filter((word) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu').test(text));
  /** What a target of Google Drive, its form or the program never says (G22). */
  const NEVER_FOR_GOOGLE = ['Der Server', 'Adresse und Port', 'Zugang von außen', 'Platte', 'Freigabe', 'Microsoft', 'OneDrive'];

  /** Every code a route of Google Drive of the app can answer (the plan's table „Jeder Code jeder Route"). */
  const CODES_OF_THE_ROUTES: ClientErrorCode[] = [
    'invalid_input', 'gdrive_client_missing', 'gdrive_client_not_found', 'gdrive_client_wrong_type', 'gdrive_client_refused',
    'gdrive_client_in_use', 'gdrive_unreachable', 'timed_out', 'gdrive_signin_failed', 'internal_error', 'gdrive_signin_not_found',
    'gdrive_signin_denied', 'gdrive_signin_timed_out', 'gdrive_folder_twice', 'target_not_empty', 'backup_password_required',
    'name_taken', 'already_added', 'target_wrong_password', 'emergency_key_missing', 'target_setup_failed', 'not_found',
    'gdrive_other_account',
  ];

  it('answers every code of a Google Drive route with a sentence of Google', () => {
    for (const code of CODES_OF_THE_ROUTES) {
      const text = googleDriveErrorText(new ApiFailure(code === 'timed_out' ? 504 : 409, code));
      expect(text.length, code).toBeGreaterThan(0);
      for (const phrase of NEVER_FOR_GOOGLE) expect(text, `${code}: ${phrase}`).not.toContain(phrase);
    }
    expect(googleDriveErrorText(new ApiFailure(504, 'timed_out'))).toBe(t.googleDrive.notConnected);
    expect(googleDriveErrorText(new ApiFailure(409, 'gdrive_client_refused'))).toBe(errorText('gdrive_client_refused'));
    expect(googleDriveErrorText(new ApiFailure(429, 'too_many_attempts'))).toBe(errorText('too_many_attempts'));
  });

  it('keeps the forbidden words out of every sentence of Google Drive', () => {
    const own = [
      t.googleAccess,
      t.googleDrive,
      t.settings.targets.addKinds.gdrive,
      t.settings.targets.clientRefused,
      t.settings.targets.reSignInTextGoogle,
      t.settings.targets.reSignInStillRefusedGoogle,
      t.settings.targets.reSignInClientRefused,
      t.settings.targets.testSigninExpiredGoogle,
      t.settings.targets.testClientRefused,
      t.settings.key.emergencyFileText,
      t.overview.reasons.signinExpiredGoogle,
      t.log.steps.signin_expired_google,
      t.log.steps.signin_expired_restore_google,
      t.log.steps.gdrive_access_refused,
      t.log.steps.gdrive_access_refused_restore,
      t.log.reasons.upload_limit,
      t.program.kindGoogleDrive,
      t.program.gdrivePath,
      t.program.gdriveClientId,
      t.program.gdriveClientSecret,
      t.program.gdriveFromFile,
      t.program.gdriveSignInFirst,
      t.program.gdriveSignedIn,
      t.program.gdriveStep3,
      t.program.gdriveClientIdError,
      t.program.gdriveClientSecretError,
      t.program.gdrivePathNotFound,
      ...GDRIVE_PROGRAM_CODES.map((code) => t.program.errors[code]),
    ];
    const texts = textsOf(own);
    expect(texts.length).toBeGreaterThan(60);
    const offending = texts.filter((text) => [...forbiddenWordsIn(text), ...wordsIn(text, ALSO_FORBIDDEN)].length > 0);
    expect(offending).toEqual([]);
  });

  it('never speaks of a server, of Microsoft or of OneDrive in the sentences of Google Drive', () => {
    const own = [
      t.googleAccess,
      t.googleDrive,
      // The page and the compact way to the Google access (stage 11), with the sentences he reads above it.
      t.googleWay,
      t.settings.targets.clientRefused,
      t.settings.targets.reSignInTextGoogle,
      t.settings.targets.reSignInStillRefusedGoogle,
      t.settings.targets.reSignInClientRefused,
      t.settings.targets.testSigninExpiredGoogle,
      t.settings.targets.testClientRefused,
      t.overview.reasons.signinExpiredGoogle,
      t.log.steps.signin_expired_google,
      t.log.steps.signin_expired_restore_google,
      t.log.steps.gdrive_access_refused,
      t.log.steps.gdrive_access_refused_restore,
      t.log.reasons.upload_limit,
      t.program.kindGoogleDrive,
      t.program.gdrivePath,
      t.program.gdriveClientId,
      t.program.gdriveClientSecret,
      t.program.gdriveFromFile,
      t.program.gdriveSignInFirst,
      t.program.gdriveSignedIn,
      t.program.gdriveStep3,
      t.program.gdriveClientIdError,
      t.program.gdriveClientSecretError,
      t.program.gdrivePathNotFound,
      ...GDRIVE_CODES.map((code) => t.errors.codes[code]),
    ];
    for (const text of textsOf(own)) for (const phrase of NEVER_FOR_GOOGLE) expect(text).not.toContain(phrase);
  });

  it('says \u201edas Programm\u201c, never \u201edie App\u201c, in the sentences of the program', () => {
    const own = [
      t.program.gdriveFromFile, t.program.gdriveSignInFirst, t.program.gdriveSignedIn, t.program.gdriveStep3,
      t.program.gdriveClientIdError, t.program.gdriveClientSecretError, t.program.gdrivePathNotFound,
      ...GDRIVE_PROGRAM_CODES.map((code) => t.program.errors[code]),
    ];
    for (const text of textsOf(own)) expect(text).not.toMatch(/\bApp\b|Einstellungen|Container|\bServer\b|\bLog\b/);
  });

  it('writes no German quotation mark as a character in the source of the sentences of Google Drive', () => {
    const source = readFileSync(join(import.meta.dirname, 'strings.de.ts'), 'utf8');
    const lines = source.split('\n').filter((line) => /Google|gdrive/i.test(line) && !/^\s*(\/\/|\/?\*)/.test(line));
    expect(lines.length).toBeGreaterThan(40);
    expect(lines.filter((line) => /[\u201e\u201c\u201d\u203a]/.test(line))).toEqual([]);
  });

  it('names the target in the sentences that need it, whatever its name, and says Google', () => {
    for (const name of ['Google Drive', 'Meine Bilder 2024', 'Ziel X', 'OneDrive']) {
      expect(t.overview.reasons.signinExpiredGoogle(name).split(name)).toHaveLength(3);
      expect(t.log.steps.signin_expired_restore_google(name).split(name)).toHaveLength(3);
      // Named once as the target; for the name "Google Drive" two more times in the sentence itself: in the words
      // "Google Drive API" and in the way to the access ("dein Ziel in Google Drive").
      expect(t.log.steps.gdrive_access_refused_restore(name).split(name)).toHaveLength(name === 'Google Drive' ? 4 : 2);
    }
  });

  it('keeps no personal detail in the sentences of Google Drive', () => {
    const texts = textsOf([t.googleAccess, t.googleDrive, t.program.gdriveStep3, t.program.gdrivePathNotFound]);
    expect(texts.join('\n')).not.toMatch(/@\w|\/mnt\/|\b\d{1,3}(\.\d{1,3}){3}\b/);
  });

  // Every sentence of the delivery, written out as it was ruled: a changed wording fails here (lesson F52).
  it.each([
    ['t.googleAccess.heading', t.googleAccess.heading, 'Google-Zugang'],
    ['t.googleAccess.clientId', t.googleAccess.clientId, 'Client-ID'],
    ['t.googleAccess.clientSecret', t.googleAccess.clientSecret, 'Clientschlüssel'],
    ['t.googleAccess.clientIdHint', t.googleAccess.clientIdHint, 'Endet mit .apps.googleusercontent.com.'],
    ['t.googleAccess.clientSecretHint', t.googleAccess.clientSecretHint, 'Die App zeigt ihn nach dem Speichern nicht wieder. Heb ihn bei deinem Notfallschlüssel auf; du brauchst ihn auch, um ohne diesen Server an deine Backups zu kommen.'],
    ['t.googleAccess.save', t.googleAccess.save, 'Speichern'],
    ['t.googleAccess.saving', t.googleAccess.saving, 'Wird bei Google geprüft …'],
    ['t.googleAccess.saved', t.googleAccess.saved, 'Gespeichert. Google kennt den Client, und er kann die Anmeldung mit Code.'],
    ['t.googleAccess.none', t.googleAccess.none, 'Noch kein Google-Zugang eingetragen.'],
    ['t.googleAccess.current', t.googleAccess.current('Meine Bilder 2024'), 'Eingetragen: Meine Bilder 2024'],
    ['t.googleAccess.replace', t.googleAccess.replace, 'Ersetzen'],
    ['t.googleAccess.remove', t.googleAccess.remove, 'Entfernen'],
    ['t.googleAccess.removing', t.googleAccess.removing, 'Wird entfernt \u2026'],
    ['t.googleAccess.removed', t.googleAccess.removed, 'Der Google-Zugang ist entfernt.'],
    ['t.googleAccess.replaceNote', t.googleAccess.replaceNote, 'Solange es ein Ziel in Google Drive gibt, nimmt die App nur einen neuen Clientschlüssel derselben Client-ID.'],
    ['t.googleAccess.clientIdError', t.googleAccess.clientIdError, 'Die Client-ID sieht so aus: Ziffern, ein Bindestrich, Buchstaben und Ziffern, dann .apps.googleusercontent.com. Kopiere sie ganz aus der Google Cloud Console.'],
    ['t.googleAccess.clientSecretError', t.googleAccess.clientSecretError, 'Der Clientschlüssel hat 10 bis 100 Zeichen ohne Leerzeichen. Kopiere ihn ganz aus der Google Cloud Console.'],
    ['t.googleDrive.defaultName', t.googleDrive.defaultName, 'Google Drive'],
    ['t.googleDrive.path', t.googleDrive.path, 'Ordner in Google Drive'],
    ['t.googleDrive.pathHint', t.googleDrive.pathHint, 'Ein Ordner direkt in \u201eMeine Ablage\u201c: einer, den es noch nicht gibt (die App legt ihn an), oder einer, den diese App angelegt hat. Lösch und verschieb darin nie etwas von Hand.'],
    ['t.googleDrive.pathError', t.googleDrive.pathError, 'Der Ordner darf nur Buchstaben, Ziffern, Leerzeichen und - _ . ( ) enthalten, ohne / in der Mitte, bis 100 Zeichen. Er beginnt mit einem Buchstaben oder einer Ziffer und endet nicht mit einem Punkt oder Leerzeichen.'],
    ['t.googleDrive.help', t.googleDrive.help, 'Die App sieht in deinem Google Drive nur die Ordner und Dateien, die sie selbst angelegt hat.'],
    ['t.googleDrive.accessFirst', t.googleDrive.accessFirst, 'Für Google Drive braucht die App zuerst einen eigenen Zugang bei Google. Geh die vier Schritte hier durch. Hast du die Datei von Google schon, wähle gleich Schritt 4.'],
    ['t.googleDrive.signInHeading', t.googleDrive.signInHeading, 'Anmeldung bei Google'],
    ['t.googleDrive.signIn', t.googleDrive.signIn, 'Bei Google anmelden'],
    ['t.googleDrive.starting', t.googleDrive.starting, 'Anmeldung wird vorbereitet …'],
    ['t.googleDrive.step1', t.googleDrive.step1, 'Öffne diese Seite, auf diesem PC oder auf dem Handy:'],
    ['t.googleDrive.step2', t.googleDrive.step2, 'Gib dort diesen Code ein:'],
    ['t.googleDrive.step3', t.googleDrive.step3, 'Melde dich mit dem Google-Konto an, in dessen Google Drive die Backups sollen, und erlaube den Zugriff. Diese Seite merkt von selbst, wenn du fertig bist.'],
    ['t.googleDrive.waiting', t.googleDrive.waiting('14:30'), 'Wartet auf die Anmeldung bei Google … Der Code gilt bis 14:30 Uhr.'],
    ['t.googleDrive.notAnswering', t.googleDrive.notAnswering, 'Die App ist gerade nicht zu erreichen oder meldet einen Fehler. Der Code gilt weiter, und diese Seite fragt weiter nach.'],
    ['t.googleDrive.cancel', t.googleDrive.cancel, 'Abbrechen'],
    ['t.googleDrive.signedIn', t.googleDrive.signedIn, 'Angemeldet bei Google.'],
    ['t.googleDrive.folderNew', t.googleDrive.folderNew, 'Einen Ordner mit diesem Namen, den die App angelegt hat, gibt es nicht; die App legt ihn an. Hast du selbst einen Ordner mit diesem Namen angelegt, nimm einen anderen Namen.'],
    ['t.googleDrive.folderEmpty', t.googleDrive.folderEmpty, 'Der Ordner ist leer; die App legt das Ziel darin an.'],
    ['t.googleDrive.folderTarget', t.googleDrive.folderTarget, 'Im Ordner liegt schon ein Ziel dieser App. Die App übernimmt es, wenn dein Backup-Passwort passt.'],
    ['t.googleDrive.signInFirst', t.googleDrive.signInFirst, 'Melde dich zuerst bei Google an.'],
    ['t.googleDrive.notConnected', t.googleDrive.notConnected, 'Keine Verbindung zu Google Drive. Prüf die Internetverbindung des Servers und versuch es in ein paar Minuten noch einmal.'],
    ['t.googleDrive.connectedNoSpace', t.googleDrive.connectedNoSpace, 'Verbunden. Freien Platz meldet Google Drive nicht.'],
    ['t.googleDrive.emergencyFolder', t.googleDrive.emergencyFolder, 'Ordner in Google Drive'],
    ['t.googleDrive.emergencyClientId', t.googleDrive.emergencyClientId, 'Client-ID'],
    ['t.googleDrive.emergencyClientSecret', t.googleDrive.emergencyClientSecret, 'Clientschlüssel: steht in der Notfalldatei'],
    ['t.settings.targets.addKinds.gdrive', t.settings.targets.addKinds.gdrive, 'Google Drive'],
    ['t.settings.targets.clientRefused', t.settings.targets.clientRefused, 'Zugang bei Google abgelehnt'],
    ['t.settings.targets.reSignInTextGoogle', t.settings.targets.reSignInTextGoogle, 'Melde dich mit demselben Google-Konto an wie beim Anlegen dieses Ziels.'],
    ['t.settings.targets.reSignInStillRefusedGoogle', t.settings.targets.reSignInStillRefusedGoogle, 'Google hat auch die neue Anmeldung abgelehnt. Wähle noch einmal \u201eBei Google anmelden\u201c.'],
    ['t.settings.targets.reSignInClientRefused', t.settings.targets.reSignInClientRefused, 'Angemeldet, aber Google lehnt den Zugang der App ab. Prüf in der Google Cloud Console, ob die \u201eGoogle Drive API\u201c eingeschaltet ist und der Client noch besteht, und unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel.'],
    ['t.settings.targets.testSigninExpiredGoogle', t.settings.targets.testSigninExpiredGoogle, 'Die Anmeldung bei Google ist abgelaufen. Wähle \u201eNeu anmelden\u201c.'],
    ['t.settings.targets.testClientRefused', t.settings.targets.testClientRefused, 'Google lehnt den Zugang der App ab. Prüf unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist. Neu anmelden hilft hier nicht.'],
    ['t.settings.key.emergencyFileText', t.settings.key.emergencyFileText, 'Die Notfalldatei sagt dem Programm für den PC, wo deine Ziele liegen. Sie enthält kein Passwort; für ein Ziel in Google Drive enthält sie den Clientschlüssel deines Google-Zugangs. Heb sie zusammen mit dem Notfallschlüssel und genauso sicher auf. Das Programm findest du bei den Releases dieses Projekts. Nimm für ein Ziel in Google Drive oder in einem S3-Speicher die neueste Version; ältere zeigen es nicht.'],
    ['t.overview.reasons.signinExpiredGoogle', t.overview.reasons.signinExpiredGoogle('Meine Bilder 2024'), 'Die Anmeldung bei Google für Meine Bilder 2024 ist abgelaufen. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c bei Meine Bilder 2024 mit \u201eNeu anmelden\u201c neu an.'],
    ['t.log.steps.signin_expired_google', t.log.steps.signin_expired_google, 'Die Anmeldung bei Google ist abgelaufen. Es wurde nichts gesichert. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c mit \u201eNeu anmelden\u201c neu an.'],
    ['t.log.steps.signin_expired_restore_google', t.log.steps.signin_expired_restore_google('Meine Bilder 2024'), 'Die Anmeldung bei Google für Meine Bilder 2024 ist abgelaufen. Es wurde nichts zurückgeholt. Melde dich in der App unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c bei Meine Bilder 2024 mit \u201eNeu anmelden\u201c neu an.'],
    ['t.log.steps.gdrive_access_refused', t.log.steps.gdrive_access_refused, 'Google lehnt den Zugang der App ab. Es wurde nichts gesichert. Prüf unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist.'],
    ['t.log.steps.gdrive_access_refused_restore', t.log.steps.gdrive_access_refused_restore('Meine Bilder 2024'), 'Google lehnt den Zugang der App zu Meine Bilder 2024 ab. Es wurde nichts zurückgeholt. Prüf in der App unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist.'],
    ['t.log.reasons.upload_limit', t.log.reasons.upload_limit, 'Google nimmt gerade nichts mehr an: Entweder sind heute schon 750 GB hochgeladen, oder es waren zu viele Anfragen in kurzer Zeit. Der nächste Lauf macht weiter.'],
    ['t.program.kindGoogleDrive', t.program.kindGoogleDrive, 'Google Drive'],
    ['t.program.gdrivePath', t.program.gdrivePath, 'Ordner in Google Drive'],
    ['t.program.gdriveClientId', t.program.gdriveClientId, 'Client-ID'],
    ['t.program.gdriveClientSecret', t.program.gdriveClientSecret, 'Clientschlüssel'],
    ['t.program.gdriveFromFile', t.program.gdriveFromFile, 'Die Notfalldatei füllt beide Felder aus, wenn sie ein Ziel in Google Drive mit seinem Google-Zugang nennt. Sonst trag die zwei Werte ein, die du beim Anlegen des Google-Zugangs aufgehoben hast (Client ID und Client secret aus der Google Cloud Console).'],
    ['t.program.gdriveSignInFirst', t.program.gdriveSignInFirst, 'Melde dich zuerst bei Google an.'],
    ['t.program.gdriveSignedIn', t.program.gdriveSignedIn, 'Angemeldet bei Google.'],
    ['t.program.gdriveStep3', t.program.gdriveStep3, 'Melde dich mit dem Google-Konto an, in dessen Google Drive deine Backups liegen, und erlaube den Zugriff. Diese Seite merkt von selbst, wenn du fertig bist.'],
    ['t.program.gdriveClientIdError', t.program.gdriveClientIdError, 'Die Client-ID sieht so aus: Ziffern, ein Bindestrich, Buchstaben und Ziffern, dann .apps.googleusercontent.com. Nimm sie aus deiner Notfalldatei oder aus dem, was du beim Anlegen des Google-Zugangs aufgehoben hast.'],
    ['t.program.gdriveClientSecretError', t.program.gdriveClientSecretError, 'Der Clientschlüssel hat 10 bis 100 Zeichen ohne Leerzeichen. Nimm ihn aus deiner Notfalldatei oder aus dem, was du beim Anlegen des Google-Zugangs aufgehoben hast.'],
    ['t.program.gdrivePathNotFound', t.program.gdrivePathNotFound, 'Diesen Ordner sieht das Programm in diesem Google Drive nicht. Prüf den Ordner, ob du dich mit dem Google-Konto angemeldet hast, in dessen Google Drive deine Backups liegen, und ob Client-ID und Clientschlüssel die deines Google-Zugangs sind. Stimmt das alles, lies in der Datei \u201eAnleitung.txt\u201c im Ordner des Programms unter \u201eAus Google Drive\u201c, wie du den Ordner im Browser herunterlädst und mit dem Programm öffnest.'],
    ['t.program.errors.gdrive_client_not_found', t.program.errors.gdrive_client_not_found, 'Google kennt diese Client-ID nicht. Prüf, ob du sie ganz und richtig eingetragen hast: Sie steht in deiner Notfalldatei und bei dem, was du beim Anlegen des Google-Zugangs aufgehoben hast.'],
    ['t.program.errors.gdrive_client_wrong_type', t.program.errors.gdrive_client_wrong_type, 'Diese Client-ID gehört zu einem Client, der die Anmeldung mit Code nicht kann. Nimm die Client-ID aus deiner Notfalldatei oder die, die du beim Anlegen des Google-Zugangs aufgehoben hast.'],
    ['t.program.errors.gdrive_client_refused', t.program.errors.gdrive_client_refused, 'Google lehnt den Zugang ab. Prüf Client-ID und Clientschlüssel (aus deiner Notfalldatei oder aus dem, was du beim Anlegen des Google-Zugangs aufgehoben hast) und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist.'],
    ['t.program.errors.gdrive_unreachable', t.program.errors.gdrive_unreachable, 'Google ist gerade nicht erreichbar. Prüf die Internetverbindung des PCs und versuch es noch einmal.'],
    ['t.program.errors.gdrive_signin_not_found', t.program.errors.gdrive_signin_not_found, 'Diese Anmeldung bei Google ist abgelaufen oder wurde durch eine neuere ersetzt. Wähle noch einmal \u201eBei Google anmelden\u201c.'],
    ['t.program.errors.gdrive_signin_denied', t.program.errors.gdrive_signin_denied, 'Google hat die Anmeldung nicht abgeschlossen. Wähle noch einmal \u201eBei Google anmelden\u201c.'],
    ['t.program.errors.gdrive_signin_timed_out', t.program.errors.gdrive_signin_timed_out, 'Der Code ist abgelaufen, bevor die Anmeldung bei Google fertig war. Wähle noch einmal \u201eBei Google anmelden\u201c.'],
    ['t.program.errors.gdrive_signin_failed', t.program.errors.gdrive_signin_failed, 'Google hat anders geantwortet, als das Programm es erwartet. Versuch es noch einmal. Im Textfenster des Programms steht, woran es lag.'],
    ['t.program.errors.gdrive_folder_twice', t.program.errors.gdrive_folder_twice, 'In diesem Google Drive gibt es zwei Ordner mit diesem Namen, die das Programm sehen kann, und es weiß nicht, welcher gemeint ist. Sieh in der Datei \u201eAnleitung.txt\u201c im Ordner des Programms unter \u201eAus Google Drive\u201c nach.'],
  ])('pins %s word for word', (_name, text, expected) => {
    expect(text).toBe(expected);
  });
});

describe('the sentences of USB-Platte, NAS oder PC and S3 (Ziele außerhalb, Teil 4)', () => {
  // Design, section 5, word for word; ‚…' and „…" of the design as the neighbouring lines write them.
  it.each([
    ['t.errors.codes.usb_not_on_disk', t.errors.codes.usb_not_on_disk, 'Wähle einen Ordner auf einer eingehängten USB-Platte unter /mnt/disks. Steckt sie am Server, schalte in \u201eUnassigned Devices\u201c \u201eAutomatisch einhängen\u201c ein.'],
    ['t.errors.codes.nas_unreachable', t.errors.codes.nas_unreachable, 'Das Gerät antwortet nicht. Prüf die Adresse und ob es eingeschaltet und im Heimnetz ist.'],
    ['t.errors.codes.nas_logon_refused', t.errors.codes.nas_logon_refused, 'Das Gerät hat die Anmeldung abgelehnt. Prüf Benutzer und Passwort.'],
    ['t.errors.codes.nas_share_missing', t.errors.codes.nas_share_missing, 'Diese Freigabe gibt es auf dem Gerät nicht. Prüf ihren Namen; im Explorer steht er unter dem Gerät.'],
    ['t.errors.codes.nas_not_writable', t.errors.codes.nas_not_writable, 'Der Benutzer darf in dieser Freigabe nicht schreiben. Gib ihm am Gerät Schreibrechte für die Freigabe.'],
    ['t.errors.codes.s3_unreachable', t.errors.codes.s3_unreachable, 'Der Speicher antwortet nicht. Prüf die Adresse und die Internetverbindung.'],
    ['t.errors.codes.s3_key_refused', t.errors.codes.s3_key_refused, 'Der Anbieter kennt diesen Zugangsschlüssel nicht, oder der geheime Teil stimmt nicht. Kopiere beide noch einmal ganz.'],
    ['t.errors.codes.s3_bucket_missing', t.errors.codes.s3_bucket_missing, 'Diesen Speicherbereich gibt es unter dieser Adresse nicht. Prüf seinen Namen und ob er an diesem Standort liegt. Die App legt keinen an.'],
    ['t.errors.codes.s3_refused', t.errors.codes.s3_refused, 'Der Anbieter lehnt den Zugriff ab. Prüf, ob der Zugangsschlüssel diesen Speicherbereich lesen und schreiben darf.'],
    ['t.program.errors.s3_unreachable', t.program.errors.s3_unreachable, 'Der Speicher antwortet nicht. Prüf die Adresse und die Internetverbindung.'],
    ['t.program.errors.s3_key_refused', t.program.errors.s3_key_refused, 'Der Anbieter kennt diesen Zugangsschlüssel nicht, oder der geheime Teil stimmt nicht. Kopiere beide noch einmal ganz.'],
    // The program's own two sentences differ from the app's (review I3): it only reads and makes no storage area.
    ['t.program.errors.s3_bucket_missing', t.program.errors.s3_bucket_missing, 'Diesen Speicherbereich gibt es unter dieser Adresse nicht. Prüf seinen Namen und ob er an diesem Standort liegt.'],
    ['t.program.errors.s3_refused', t.program.errors.s3_refused, 'Der Anbieter lehnt den Zugriff ab. Prüf Kennung und geheimen Teil (ganz, ohne Leerzeichen) und ob der Zugangsschlüssel diesen Speicherbereich lesen darf.'],
    ['t.nasForm.errors.host', t.nasForm.errors.host, 'Gib den Namen des Geräts oder seine IP-Adresse ein.'],
    ['t.nasForm.errors.share', t.nasForm.errors.share, 'Gib den Namen der Freigabe ein, ohne \\ und /.'],
    ['t.nasForm.errors.user', t.nasForm.errors.user, 'Gib den Benutzer ohne Leerzeichen ein.'],
    ['t.nasForm.errors.password', t.nasForm.errors.password, 'Gib das Passwort ein.'],
    ['t.s3Form.errors.endpoint', t.s3Form.errors.endpoint, 'Gib die Adresse ohne https:// ein, so wie dein Anbieter sie nennt.'],
    ['t.s3Form.errors.endpointB2', t.s3Form.errors.endpointB2, 'Die Adresse sieht so aus: s3., die Region, .backblazeb2.com. Du findest sie bei Backblaze unter \u201eBuckets\u201c als \u201eEndpoint\u201c.'],
    ['t.s3Form.errors.endpointWasabi', t.s3Form.errors.endpointWasabi, 'Die Adresse sieht so aus: s3., die Region, .wasabisys.com.'],
    ['t.s3Form.errors.bucket', t.s3Form.errors.bucket, 'Der Name hat 3 bis 63 Zeichen: Buchstaben, Ziffern, Punkt und Bindestrich.'],
    ['t.s3Form.errors.key', t.s3Form.errors.key, 'Kopiere den Wert ganz, ohne Leerzeichen.'],
    ['t.s3Form.errors.path', t.s3Form.errors.path, 'So kann der Ordner nicht heißen. Nimm Buchstaben, Ziffern, Bindestrich, Unterstrich, Punkt und Schrägstrich; „#“, „?“, „%“, „\\“ und „..“ gehen nicht.'],
    ['t.log.steps.usb_missing', t.log.steps.usb_missing('Meine Platte 2'), 'Die USB-Platte \u201aMeine Platte 2\u2018 ist nicht angesteckt oder nicht eingehängt. Steck sie an; die App holt das Backup dann nach.'],
    ['t.log.steps.usb_missing_manual', t.log.steps.usb_missing_manual('Meine Platte 2'), 'Die USB-Platte \u201aMeine Platte 2\u2018 ist nicht angesteckt oder nicht eingehängt. Es wurde nichts dorthin gesichert.'],
    ['t.log.steps.s3_access_refused', t.log.steps.s3_access_refused('Hetzner Object Storage'), 'Der Anbieter von \u201aHetzner Object Storage\u2018 lehnt den Zugangsschlüssel ab. Erzeug beim Anbieter einen neuen, entferne das Ziel und leg es mit dem neuen Schlüssel wieder an; die Backups darin übernimmt die App.'],
    ['t.log.steps.target_unreachable_nas', t.log.steps.target_unreachable_nas('NAS im Keller'), 'Das Gerät \u201aNAS im Keller\u2018 ist nicht erreichbar. Ist es eingeschaltet und im Heimnetz? Die App versucht es beim nächsten Lauf wieder.'],
    ['t.overview.reasons.usbMissing, 0 days', t.overview.reasons.usbMissing('USB-Platte', 0), 'Die USB-Platte \u201aUSB-Platte\u2018 fehlt seit heute. Die Backups dorthin holt die App nach, sobald sie wieder angesteckt ist.'],
    ['t.overview.reasons.usbMissing, 1 day', t.overview.reasons.usbMissing('USB-Platte', 1), 'Die USB-Platte \u201aUSB-Platte\u2018 fehlt seit gestern. Die Backups dorthin holt die App nach, sobald sie wieder angesteckt ist.'],
    ['t.overview.reasons.usbMissing, 4 days', t.overview.reasons.usbMissing('USB-Platte', 4), 'Die USB-Platte \u201aUSB-Platte\u2018 fehlt seit 4 Tagen. Die Backups dorthin holt die App nach, sobald sie wieder angesteckt ist.'],
    ['t.overview.usbMissingPair', t.overview.usbMissingPair, 'USB-Platte fehlt'],
    ['t.settings.targets.notPluggedIn', t.settings.targets.notPluggedIn, 'nicht angesteckt'],
    ['t.settings.targets.spaceByUse', t.settings.targets.spaceByUse('3,2 GB'), 'belegt 3,2 GB, Platz nach Verbrauch'],
    ['t.settings.targets.addKinds.usb', t.settings.targets.addKinds.usb, 'USB-Platte'],
    ['t.settings.targets.addKinds.nas', t.settings.targets.addKinds.nas, 'NAS oder PC im Heimnetz'],
    ['t.settings.targets.addKinds.s3', t.settings.targets.addKinds.s3, 'S3-Speicher'],
    ['t.settings.key.emergencyRows.share', t.settings.key.emergencyRows.share, 'Freigabe'],
    ['t.settings.key.emergencyRows.bucket', t.settings.key.emergencyRows.bucket, 'Speicherbereich'],
    ['t.usbForm.folder', t.usbForm.folder, 'Ordner auf der USB-Platte'],
    ['t.usbForm.folderHint', t.usbForm.folderHint, 'Steck die Platte am Server an und schalte für sie in Unraid unter \u201eUnassigned Devices\u201c \u201eAutomatisch einhängen\u201c ein. Wähle dann einen leeren Ordner auf der Platte; mit \u201eNeuer Ordner\u201c legst du einen an. Damit dein Windows-PC die Platte im Notfall lesen kann, formatiere sie vorher dort als NTFS.'],
    ['t.nasForm.intro', t.nasForm.intro, 'Die App verbindet sich selbst mit der Windows-Freigabe des Geräts. Leg dort am besten einen eigenen Benutzer für die App an, der nur diese Freigabe beschreiben darf. Ein PC muss zur Backup-Zeit eingeschaltet sein und darf nicht schlafen. Bietet das Gerät nur NFS, oder ist die Freigabe schon in Unraid eingebunden (unter /mnt/remotes), wähle sie stattdessen als \u201eLokaler Ordner\u201c.'],
    ['t.nasForm.host', t.nasForm.host, 'Adresse'],
    ['t.nasForm.hostHint', t.nasForm.hostHint, 'Der Name des Geräts im Heimnetz oder seine IP-Adresse. Du kannst auch die ganze Adresse einfügen, zum Beispiel \\\\nas\\backup; die App verteilt sie auf die Felder.'],
    ['t.nasForm.share', t.nasForm.share, 'Freigabe'],
    ['t.nasForm.shareHint', t.nasForm.shareHint, 'Der Name des freigegebenen Ordners, wie er im Explorer unter dem Gerät steht.'],
    ['t.nasForm.user', t.nasForm.user, 'Benutzer'],
    ['t.nasForm.password', t.nasForm.password, 'Passwort'],
    ['t.nasForm.path', t.nasForm.path, 'Ordner in der Freigabe'],
    ['t.nasForm.passwordHint', t.nasForm.passwordHint, 'Die App speichert das Passwort auf dem Server und meldet sich damit an. Änderst du es am Gerät, trägst du es auf der Karte des Ziels mit \u201eZugang ändern\u201c neu ein.'],
    ['t.nasForm.login', t.nasForm.login, 'Anmeldung'],
    ['t.nasForm.loginUser', t.nasForm.loginUser, 'Mit Benutzer und Passwort'],
    ['t.nasForm.loginGuest', t.nasForm.loginGuest, 'Ohne Anmeldung'],
    ['t.nasForm.guestHint', t.nasForm.guestHint, 'Für eine Freigabe, die jeden im Heimnetz ohne Passwort hineinlässt. Dann kann auch jeder im Heimnetz deine Backups dort löschen. Lesen kann sie ohne dein Backup-Passwort oder den Notfallschlüssel niemand.'],
    ['t.nasForm.defaultName', t.nasForm.defaultName, 'NAS'],
    ['t.nasForm.connectedNoSpace', t.nasForm.connectedNoSpace, 'Verbunden. Freien Platz meldet das Gerät nicht.'],
    ['t.s3Form.provider', t.s3Form.provider, 'Anbieter'],
    ['t.s3Form.providers.hetzner', t.s3Form.providers.hetzner, 'Hetzner Object Storage'],
    ['t.s3Form.providers.b2', t.s3Form.providers.b2, 'Backblaze B2'],
    ['t.s3Form.providers.wasabi', t.s3Form.providers.wasabi, 'Wasabi'],
    ['t.s3Form.providers.other', t.s3Form.providers.other, 'Anderer Anbieter'],
    ['t.s3Form.defaultNames.hetzner', t.s3Form.defaultNames.hetzner, 'Hetzner Object Storage'],
    ['t.s3Form.defaultNames.b2', t.s3Form.defaultNames.b2, 'Backblaze B2'],
    ['t.s3Form.defaultNames.wasabi', t.s3Form.defaultNames.wasabi, 'Wasabi'],
    ['t.s3Form.defaultNames.other', t.s3Form.defaultNames.other, 'S3'],
    ['t.s3Form.location', t.s3Form.location, 'Standort'],
    ['t.s3Form.locations.fsn1', t.s3Form.locations.fsn1, 'Falkenstein'],
    ['t.s3Form.locations.nbg1', t.s3Form.locations.nbg1, 'Nürnberg'],
    ['t.s3Form.locations.hel1', t.s3Form.locations.hel1, 'Helsinki'],
    ['t.s3Form.endpoint', t.s3Form.endpoint, 'Adresse des Speichers'],
    ['t.s3Form.bucket', t.s3Form.bucket, 'Speicherbereich'],
    ['t.s3Form.bucketHint', t.s3Form.bucketHint, 'Leg ihn zuerst beim Anbieter an (dort heißt er \u201eBucket\u201c). Die App legt keinen an.'],
    ['t.s3Form.accessKeyId', t.s3Form.accessKeyId, 'Zugangsschlüssel: Kennung'],
    ['t.s3Form.secretAccessKey', t.s3Form.secretAccessKey, 'Zugangsschlüssel: geheimer Teil'],
    ['t.s3Form.secretAccessKeyHint', t.s3Form.secretAccessKeyHint, 'Die App speichert den Schlüssel auf dem Server und zeigt ihn nicht wieder. Heb Kennung und geheimen Teil bei deinem Notfallschlüssel auf: Um ohne diesen Server an deine Backups zu kommen, brauchst du sie wieder; sonst erzeugst du beim Anbieter einen neuen.'],
    ['t.s3Form.path', t.s3Form.path, 'Ordner im Speicherbereich'],
    ['t.s3Form.advanced', t.s3Form.advanced, 'Erweitert'],
    ['t.s3Form.region', t.s3Form.region, 'Region'],
    ['t.s3Form.regionHint', t.s3Form.regionHint, 'Nur, wenn dein Anbieter eine nennt.'],
    ['t.s3Form.keyHelp.hetzner', t.s3Form.keyHelp.hetzner, 'Den Zugangsschlüssel erzeugst du in der Hetzner Console bei Object Storage unter den S3-Zugangsdaten. Den geheimen Teil zeigt Hetzner nur einmal.'],
    ['t.s3Form.keyHelp.b2', t.s3Form.keyHelp.b2, 'Leg bei Backblaze unter \u201eApplication Keys\u201c einen Schlüssel nur für diesen Speicherbereich an: \u201ekeyID\u201c ist die Kennung, \u201eapplicationKey\u201c der geheime Teil. Der Hauptschlüssel des Kontos geht nicht. Stell beim Speicherbereich \u201eKeep only the last version\u201c ein; sonst bleibt alles, was die App entfernt, als alte Version liegen und kostet weiter.'],
    ['t.s3Form.keyHelp.wasabi', t.s3Form.keyHelp.wasabi, 'Bei Wasabi unter \u201eAccess Keys\u201c: \u201eAccess Key\u201c ist die Kennung, \u201eSecret Key\u201c der geheime Teil.'],
    ['t.program.nasFolderHint', t.program.nasFolderHint('backup', 'nas.fritz.box', 'unraid-backup/fotos'), 'Auf dem Server lag dieses Ziel in der Freigabe \u201ebackup\u201c auf dem Gerät \u201enas.fritz.box\u201c, im Ordner \u201eunraid-backup/fotos\u201c. Verbinde diese Freigabe auf diesem PC (im Explorer \u201eNetzlaufwerk verbinden\u201c) und wähle dann den Ordner.'],
  ])('pins %s word for word', (_name, text, expected) => {
    expect(text).toBe(expected);
  });

  /** The forbidden words of the plan; „Bucket" only in the hint of „Speicherbereich", and the provider's own names (H22). */
  const PART4_FORBIDDEN = [
    'Repository', 'Backend', 'Snapshot', 'Remote', 'Token', 'OAuth', 'Bucket', 'Retention', 'Policy', 'Prune', 'Check', 'Key', 'Lock',
    'Restore', 'Dump',
  ];
  const wordsIn = (text: string): string[] =>
    PART4_FORBIDDEN.filter((word) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu').test(text));

  it('keep every forbidden word out, but for \u201eBucket" once and the names of the providers', () => {
    const texts = textsOf([
      t.usbForm, t.nasForm, t.s3Form,
      ...(['usb_not_on_disk', 'nas_unreachable', 'nas_logon_refused', 'nas_share_missing', 'nas_not_writable', 's3_unreachable',
        's3_key_refused', 's3_bucket_missing', 's3_refused'] as const).map((code) => t.errors.codes[code]),
      t.log.steps.usb_missing, t.log.steps.usb_missing_manual, t.log.steps.s3_access_refused, t.log.steps.target_unreachable_nas,
      t.overview.reasons.usbMissing, t.overview.usbMissingPair, t.settings.targets.notPluggedIn, t.settings.targets.spaceByUse,
      t.settings.targets.addKinds, t.settings.key.emergencyRows, t.program.nasFolderHint,
    ]);
    const offending = texts.filter((text) => wordsIn(text.replace('(dort heißt er \u201eBucket\u201c)', '').replace(/\u201e[^\u201c]*\u201c/gu, (quoted) => (
      ['\u201eAccess Key\u201c', '\u201eSecret Key\u201c', '\u201eApplication Keys\u201c', '\u201eBuckets\u201c'].includes(quoted) ? '' : quoted
    ))).length > 0);
    expect(offending).toEqual([]);
    expect(texts.filter((text) => text.includes('\u201eBucket\u201c'))).toEqual([t.s3Form.bucketHint]);
  });

  it('name no computer and no address but those of the providers', () => {
    const texts = textsOf([t.usbForm, t.nasForm, t.s3Form, t.program.nasFolderHint('F', 'A', 'O')]).join('\n');
    expect(texts).not.toMatch(/\d+\.\d+\.\d+\.\d+/u);
    expect(texts).not.toMatch(/fritz|\.local\b|\.lan\b/iu);
  });
});

describe('the sentences of S3 (S3-Speicher als Ziel)', () => {
  // Design of 4.12.2026, section 7, word for word; „…" as the neighbouring lines write them.
  it('the six S3 sentences are there word for word', () => {
    expect(t.s3Form.connectedNoSpace).toBe('Verbunden. Den freien Platz meldet ein S3-Speicher nicht; du zahlst, was du belegst.');
    expect(t.s3Form.errors.region).toBe('Die Region besteht aus Kleinbuchstaben, Ziffern und Bindestrichen, so wie dein Anbieter sie nennt.');
    expect(t.settings.key.emergencyS3).toBe(
      'Für das Programm brauchst du später den Zugangsschlüssel deines S3-Speichers, Kennung und geheimen Teil. Die App zeigt ihn nicht wieder. Hast du ihn nicht aufgehoben, erzeugst du beim Anbieter einen neuen.',
    );
    expect(t.program.kindS3).toBe('S3-Speicher');
    expect(t.program.s3FromFile).toBe(
      'Die Notfalldatei füllt Adresse, Speicherbereich und Ordner aus. Kennung und geheimen Teil des Zugangsschlüssels tippst du ein; hast du sie nicht mehr, erzeug beim Anbieter einen neuen.',
    );
    expect(t.program.s3EndpointHint).toBe(
      'Ohne https://, so wie dein Anbieter sie nennt, zum Beispiel fsn1.your-objectstorage.com bei Hetzner in Falkenstein.',
    );
  });

  it("no S3 sentence names a host other than the providers' or an account, and Bucket only in the hint", () => {
    const texts = textsOf([t.s3Form, t.program.kindS3, t.program.s3FromFile, t.program.s3EndpointHint, t.settings.key.emergencyS3]);
    expect(texts).toContain(t.program.s3EndpointHint);
    const providerHost = /(^|\.)(your-objectstorage\.com|backblazeb2\.com|wasabisys\.com)$/u;
    // Every word with a dot inside it is a name of a host: only the providers' may stand there.
    const hosts = texts.flatMap((text) => text.match(/[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+/gu) ?? []);
    expect(hosts.filter((host) => !providerHost.test(host))).toEqual([]);
    expect(hosts).toContain('fsn1.your-objectstorage.com');
    const joined = texts.join('\n');
    expect(joined).not.toMatch(/@|\b\d{1,3}(\.\d{1,3}){3}\b|localhost|127\.0\.0\.1|\/mnt\//u);
    // „Bucket" (H22) only in the hint of „Speicherbereich" (and „Buckets" in Backblaze's own words); none of the new ones.
    const bucket = /(?<![\p{L}\p{N}])Bucket(?![\p{L}\p{N}])/iu;
    expect(texts.filter((text) => bucket.test(text))).toEqual([t.s3Form.bucketHint]);
    for (const text of [t.s3Form.connectedNoSpace, t.s3Form.errors.region, t.program.kindS3, t.program.s3FromFile, t.program.s3EndpointHint,
      t.settings.key.emergencyS3]) {
      expect(text, text).not.toMatch(/bucket/iu);
      expect(forbiddenWordsIn(text), text).toEqual([]);
    }
  });
});

describe('docker sentences (Design 8)', () => {
  /** The 19 codes of the table „Schritte im Protokoll". */
  const DOCKER_STEP_CODES = [
    'container_stopped', 'container_killed', 'container_was_off', 'container_started', 'container_not_healthy',
    'container_start_failed', 'container_stop_failed', 'container_gone', 'container_gone_before_start', 'container_recreated',
    'container_paused', 'container_started_meanwhile', 'container_path_missing', 'path_not_saved', 'template_missing',
    'templates_not_mounted', 'container_meta_failed', 'docker_unreachable', 'container_restarted_after_crash',
  ] as const;

  it('names the missing socket mount', () => {
    expect(t.docker.access.no_socket).toBe('Die App kann Docker nicht erreichen: In ihrem Container fehlt die Einbindung „Docker“ (/var/run/docker.sock). So fügst du sie hinzu: In Unraid auf „Docker“, auf das Symbol dieser App, „Bearbeiten“. Ganz unten den Link zum Hinzufügen eines weiteren Pfads wählen (auf Englisch „Add another Path, Port, Variable, Label or Device“), als Art „Pfad“, Name „Docker“, Pfad im Container und auf dem Server je /var/run/docker.sock, dann „Hinzufügen“ und „Anwenden“. Deine Ordner sichert die App weiter wie bisher.');
  });
  it('names the version when docker is too old', () => {
    expect(t.docker.access.too_old('1.40')).toBe('Docker auf deinem Server ist zu alt für die App (Schnittstelle 1.40, nötig ist mindestens 1.41). Aktualisiere Unraid.');
  });
  it('has a sentence for every new step code', () => {
    expect(DOCKER_STEP_CODES).toHaveLength(19);
    for (const code of DOCKER_STEP_CODES) expect(Object.hasOwn(t.log.steps, code), code).toBe(true);
  });
  it('has the sentences of the start with seconds and of the downtime (Etappe 16)', () => {
    const s = t.log.steps;
    expect(s.container_started_seconds('Nextcloud', 7)).toBe('Nextcloud wieder gestartet (7 s).');
    expect(s.container_started_healthy_seconds('Nextcloud', 12)).toBe('Nextcloud wieder gestartet und meldet „gesund“ (12 s).');
    expect(s.container_downtime('Nextcloud', '2 Min')).toBe('Nextcloud stand 2 Min.');
  });
  it('says how long the first upload holds the container', () => {
    expect(t.docker.firstUpload.text('Nextcloud', 'Storage Box', 'etwa 3 Stunden', '12 GB', '10 Mbit/s'))
      .toBe('Das erste Backup von Nextcloud zu Storage Box hält Nextcloud etwa 3 Stunden an (12 GB bei höchstens 10 Mbit/s). Danach dauert es meist nur Minuten. Besser: Nextcloud zuerst auf ein Ziel im Haus sichern.');
  });
  it('restarted after a crash', () => {
    expect(t.log.steps.container_restarted_after_crash('Nextcloud'))
      .toBe('Nextcloud war von einem Backup noch angehalten, als die App neu startete. Die App hat ihn wieder gestartet.');
  });

  it('words the other states of the access', () => {
    expect(t.docker.access.no_access).toBe('Docker lässt die App nicht zu. Die App muss als root laufen: Steht in ihrer Vorlage unter „Extra Parameters“ ein anderer Benutzer (--user), nimm ihn heraus.');
    expect(t.docker.access.unreachable).toBe('Docker antwortet gerade nicht. Die App versucht es gleich wieder. Solange werden keine Container gesichert.');
    expect(t.docker.access.api_unsupported).toBe('Docker auf deinem Server ist neuer, als diese Version der App kennt. Aktualisiere die App.');
    expect(t.docker.access.own_unknown).toBe('Die App findet ihren eigenen Container nicht unter deinen Containern. Damit sie sich nie selbst anhält, sichert sie so lange keine Container. Im Log des Containers steht mehr.');
    expect(t.docker.templatesMissing).toBe('Die App sieht die Unraid-Vorlagen nicht: In ihrem Container fehlt die Einbindung „Unraid-Vorlagen“ (/boot/config/plugins/dockerMan/templates-user). Container sichert sie trotzdem, aber ohne ihre Vorlage; einen gelöschten Container legst du dann nicht mit zwei Klicks neu an. Hinzufügen wie oben: Art „Pfad“, Name „Unraid-Vorlagen“, beide Pfade /boot/config/plugins/dockerMan/templates-user, Zugriff „Lesen/Schreiben“.');
  });

  it('words the hints under the box of the status', () => {
    expect(t.docker.hints.intro).toBe('Die App kann jetzt auch Docker-Container sichern. Unter „Docker“ stehen alle Container deines Servers, ausgeschaltet. Schalte ein, was gesichert werden soll.');
    expect(t.docker.hints.newNames(['Nextcloud', 'Plex'])).toBe('Neu in Docker: Nextcloud, Plex. Schalte unter „Docker“ ein, was gesichert werden soll.');
    expect(t.docker.hints.suggestions(2)).toBe('2 Vorschläge für Abhängigkeiten unter Docker.');
    expect([t.docker.hints.hide, t.docker.hints.look]).toEqual(['Ausblenden', 'Ansehen']);
  });

  it('words the row of a container', () => {
    const row = t.docker.row;
    expect(row.own).toBe('diese App');
    expect(row.ownText).toBe('Wird nie angehalten. Ihre eigenen Einstellungen legt die App nach jedem Backup selbst in die Ziele.');
    expect([row.isNew, row.notBackedUp, row.waitingFirst]).toEqual(['neu', 'nicht gesichert', 'wartet auf das erste Backup']);
    expect(row.off).toBe('ist aus; wird ohne Anhalten gesichert und bleibt aus');
    expect(row.paused).toBe('ist pausiert; die App sichert ihn erst, wenn er wieder läuft oder aus ist');
    expect(row.startFailed).toBe('ließ sich nach dem Backup nicht starten');
    expect(row.noPathTicked).toBe('Kein Pfad angehakt: Gesichert werden nur Vorlage und Beschreibung, ohne Anhalten.');
    expect(row.gone).toBe('Diesen Container gibt es in Docker nicht mehr. Seine Backups bleiben. Heißt er jetzt anders, schalte ihn unter dem neuen Namen ein und entferne diesen Eintrag.');
    expect(row.goneHeading).toBe('Nicht mehr vorhanden');
    expect(row.noSizeTitle).toBe('Die Größe kennt die App nach dem ersten Backup.');
    expect(row.nameWithKind('Nextcloud')).toBe('Nextcloud (Container)');
    expect(row.empty).toBe('Docker meldet keine Container.');
    expect(t.overview.empty.docker).toBe('Docker meldet keine Container.');
  });

  it('words the paths and the waiting time', () => {
    const p = t.docker.paths;
    expect(p.status.volume).toBe('Benanntes Docker-Volume, wird nicht gesichert');
    expect(p.status.not_a_path).toBe('liegt im Arbeitsspeicher, wird nicht gesichert');
    expect(p.status.outside).toBe('liegt außerhalb von /mnt, die App kann ihn nicht lesen');
    expect(p.status.missing).toBe('fehlt auf dem Server');
    expect(p.status.link).toBe('führt über eine Verknüpfung, die App folgt keiner');
    expect(p.status.marked).toBe('gehört zu einem Ziel oder zu dieser App, wird nie gesichert');
    expect(p.status.appdata_root).toBe('ist das ganze appdata-Verzeichnis mit den Ordnern aller Container, wird nie gesichert');
    // Etappe 17: the short words of a target's state in a row, and the name of that list.
    expect(t.overview.targetsLabel).toBe('Ziele');
    expect(t.overview.addFolder.appdataNote).toBe('wird nie als Ganzes gesichert');
    expect(t.overview.targetMark.overdue).toBe('überfällig');
    expect(t.overview.targetMarkOff).toBe('ausgeschaltet');
    expect(Object.keys(p.status)).not.toContain('readable');
    expect(p.targetInside).toBe('Ein Ziel darin wird ausgelassen.');
    expect(p.stopWait).toBe('Wartezeit beim Anhalten');
    expect(p.stopWaitHelp).toBe('So lange wartet Docker, bis der Container sich selbst beendet hat; danach beendet Docker ihn hart, wie „Stoppen“ in Unraid.');
    expect(p.stopWaitError).toBe('Bitte eine ganze Zahl von 5 bis 600 eintragen.');
  });

  it('words the question of the first upload in its three variants', () => {
    const f = t.docker.firstUpload;
    expect(f.textNoLimit('Nextcloud', 'Storage Box', 'etwa 3 Stunden', '12 GB'))
      .toBe('Das erste Backup von Nextcloud zu Storage Box hält Nextcloud etwa 3 Stunden an (12 GB; wie schnell deine Leitung ist, weiß die App nicht, gerechnet ist mit 10 Mbit/s). Danach dauert es meist nur Minuten. Besser: Nextcloud zuerst auf ein Ziel im Haus sichern.');
    expect(f.textNoSize('Nextcloud', 'Storage Box'))
      .toBe('Das erste Backup von Nextcloud zu Storage Box hält Nextcloud an, und wie lange, weiß die App noch nicht. Danach dauert es meist nur Minuten. Pflicht ist ein Ziel im Haus nicht, aber besser: Dann steht Nextcloud nur, bis er dort gesichert ist, und hochgeladen wird danach, während er wieder läuft.');
    expect([f.confirm, f.cancel]).toEqual(['Trotzdem anhaken', 'Abbrechen']);
  });

  it('words the box of the status and the live line', () => {
    const r = t.overview.reasons;
    expect(r.containerStartFailed('Nextcloud')).toBe('Nextcloud ließ sich nach dem Backup nicht wieder starten. Starte ihn in Unraid unter „Docker“; dort siehst du auch, woran es liegt.');
    expect(r.dockerUnreachable).toBe('Die App kann Docker nicht erreichen. Deine Container werden nicht gesichert. Unter „Docker“ steht, was fehlt.');
    expect(r.containerGone('Nextcloud')).toBe('Nextcloud gibt es in Docker nicht mehr. Schalte ihn unter „Docker“ aus oder entferne ihn; heißt er jetzt anders, schalte ihn unter dem neuen Namen ein.');
    expect(r.containerPaused('Nextcloud')).toBe('Nextcloud ist pausiert und wird so nicht gesichert.');
    expect(t.overview.live.stopping('Nextcloud')).toBe('Nextcloud wird angehalten …');
    expect(t.overview.live.starting('Nextcloud')).toBe('Nextcloud wird gestartet …');
    expect(t.overview.live.waitingHealthy('Nextcloud')).toBe('Nextcloud wartet auf „gesund“ …');
  });

  it('words every step of the log', () => {
    const s = t.log.steps;
    expect(s.container_stopped('Nextcloud', 12)).toBe('Nextcloud angehalten (12 s).');
    expect(s.container_killed('Nextcloud', 60)).toBe('Nextcloud reagierte nicht in 60 Sekunden; Docker hat ihn hart beendet.');
    expect(s.container_was_off('Nextcloud')).toBe('Nextcloud war schon aus; gesichert ohne Anhalten, bleibt aus.');
    expect(s.container_started('Nextcloud')).toBe('Nextcloud wieder gestartet.');
    expect(s.container_started_healthy('Nextcloud')).toBe('Nextcloud wieder gestartet und meldet „gesund“.');
    expect(s.container_not_healthy('Nextcloud')).toBe('Nextcloud läuft wieder, meldete aber nach 2 Minuten nicht „gesund“.');
    expect(s.container_start_failed('Nextcloud')).toBe('Nextcloud ließ sich nicht wieder starten. Starte ihn in Unraid unter „Docker“; dort siehst du, woran es liegt.');
    expect(s.container_stop_failed('Nextcloud')).toBe('Nextcloud ließ sich nicht anhalten. Die App hat ihn nicht gesichert.');
    expect(s.container_stop_failed_group('Nextcloud')).toBe('Nextcloud ließ sich nicht anhalten. Die App hat Nextcloud und seine Gruppe nicht gesichert und die schon angehaltenen Container wieder gestartet.');
    expect(s.container_gone('Nextcloud')).toBe('Nextcloud gibt es in Docker nicht mehr; nichts gesichert.');
    expect(s.container_gone_before_start('Nextcloud')).toBe('Nextcloud wurde während des Backups gelöscht; die App konnte ihn nicht wieder starten.');
    expect(s.container_recreated('Nextcloud')).toBe('Nextcloud wurde während des Backups neu angelegt (zum Beispiel durch ein Update). Die App hat den neuen Container gestartet.');
    expect(s.container_paused('Nextcloud')).toBe('Nextcloud ist pausiert; die App hat ihn nicht angefasst und nicht gesichert.');
    expect(s.container_started_meanwhile('Nextcloud')).toBe('Nextcloud wurde während des Backups gestartet, nicht von der App. Dieser Stand kann uneinheitlich sein.');
    expect(s.container_path_missing('Nextcloud', '/mnt/user/appdata/nextcloud', false)).toBe('Der Pfad /mnt/user/appdata/nextcloud von Nextcloud fehlt oder darf nicht gesichert werden. Die App hat Nextcloud nicht angehalten und nicht gesichert. Soll der Pfad nicht gesichert werden, nimm seinen Haken bei Nextcloud weg.');
    expect(s.path_not_saved('Nextcloud', '/mnt/user/media', 'outside')).toBe('Nextcloud: Der Pfad /mnt/user/media wurde nicht gesichert (liegt außerhalb von /mnt, die App kann ihn nicht lesen).');
    expect(s.template_missing('Nextcloud')).toBe('Für Nextcloud gibt es keine Unraid-Vorlage. Gesichert sind seine Daten und seine Beschreibung.');
    expect(s.templates_not_mounted('Nextcloud')).toBe('Nextcloud ohne Unraid-Vorlage gesichert: Die Einbindung „Unraid-Vorlagen“ fehlt. Unter „Docker“ steht, wie du sie hinzufügst.');
    expect(s.container_meta_failed('Nextcloud')).toBe('Beschreibung und Vorlage von Nextcloud ließen sich nicht bereitlegen; nichts gesichert.');
    expect(s.docker_unreachable('Nextcloud')).toBe('Docker antwortete nicht. Die App hat Nextcloud nicht angehalten und nicht gesichert.');
    expect(t.log.kinds.recovery).toBe('Wiederanlauf');
  });

  it('words the three new error codes', () => {
    expect(errorText('first_upload_confirm')).toBe('Bitte bestätige zuerst, wie lange der Container angehalten wird.');
    expect(errorText('needs_circle')).toBe('Das ergäbe einen Kreis.');
    expect(t.docker.needs.circle(['Nextcloud', 'MariaDB', 'Nextcloud'])).toBe('Das ergäbe einen Kreis: Nextcloud → MariaDB → Nextcloud.');
    expect(errorText('docker_unreachable')).toBe('Die App kann diesen Container gerade nicht prüfen. Oben im Bereich \u201eDocker\u201c steht, warum.');
  });

  it('words the suggestions of 4c', () => {
    const line = (view: Parameters<typeof t.docker.suggestions.line>[0]) => t.docker.suggestions.line(view);
    expect(line({ name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' })).toBe('Nextcloud braucht wohl MariaDB: eine Einstellung nennt MariaDB (Variable MYSQL_HOST).');
    expect(line({ name: 'Paperless', needs: 'Redis', reason: 'cmd' })).toBe('Paperless braucht wohl Redis: der Startbefehl nennt Redis.');
    expect(line({ name: 'Nextcloud', needs: 'MariaDB', reason: 'port', port: 3306 })).toBe('Nextcloud braucht wohl MariaDB: eine Einstellung nennt Port 3306 deines Servers, den MariaDB anbietet.');
    expect(line({ name: 'Qbit', needs: 'Gluetun', reason: 'network' })).toBe('Qbit braucht wohl Gluetun: nutzt das Netzwerk von Gluetun.');
    expect(line({ name: 'Paperless', needs: 'Redis', reason: 'compose' })).toBe('Paperless braucht wohl Redis: gehört zum selben Compose-Projekt.');
    expect([t.docker.suggestions.accept, t.docker.suggestions.refuse]).toEqual(['Übernehmen', 'Stimmt nicht']);
    // M3 and I5 of the review of parts c and d.
    expect(t.docker.suggestions.unreachable).toBe('Die App kann die Container gerade nicht lesen. Versuch es gleich noch einmal.');
    expect(t.docker.suggestions.circleHint).toBe('Wähle „Stimmt nicht“.');
  });

  it('words the deletion of a set-aside folder (M2 of the review of parts c and d)', () => {
    expect(t.docker.whole.deleteFinal).toBe('Der Ordner wird endgültig gelöscht. Das lässt sich nicht rückgängig machen.');
    expect(t.docker.whole.deleteRefused).toBe('Diesen Ordner löscht die App nicht: Er ist eine Verknüpfung oder liegt hinter einer, oder er enthält ein Ziel oder den Datenordner der App.');
  });

  it('words the restore of a container', () => {
    const r = t.docker.restore;
    expect(r.meta).toBe('Beschreibung und Vorlage');
    expect(r.metaWarning).toBe('Die Beschreibung enthält die Einstellungen des Containers, auch Passwörter. Heb sie gut auf.');
    expect(r.stop('Nextcloud')).toBe('Nextcloud dafür kurz anhalten (empfohlen)');
    expect(r.stopExplain('Nextcloud')).toBe('Die App hält Nextcloud an, holt die Dateien zurück und startet ihn wieder.');
    expect(r.stopExplainGroup('Nextcloud', 'MariaDB')).toBe('Die App hält Nextcloud und MariaDB an, holt die Dateien zurück und startet sie wieder.');
    expect(r.changeRoot('/mnt/user/appdata/nextcloud')).toBe('Deine Auswahl in /mnt/user/appdata/nextcloud verfällt. Weiter?');
  });

  it('words the whole container of 4d', () => {
    const w = t.docker.whole;
    expect([w.intro('Nextcloud', '5.12. 03:12', true), w.pathLine('/mnt/user/appdata/nextcloud', '3,2 GB', '/mnt/user/appdata/nextcloud.alt-2026-12-05-1012'), w.nothingDeleted, w.startsAgain('Nextcloud')].join(' '))
      .toBe('Die App hält Nextcloud an, legt diese Ordner zur Seite und spielt den Stand vom 5.12. 03:12 frisch zurück: /mnt/user/appdata/nextcloud (3,2 GB) wird zu /mnt/user/appdata/nextcloud.alt-2026-12-05-1012. Gelöscht wird nichts. Danach startet sie Nextcloud wieder.');
    expect(w.image('Nextcloud', 'lscr.io/linuxserver/nextcloud:latest')).toBe('Beim Backup hatte Nextcloud das Image lscr.io/linuxserver/nextcloud:latest; ob eine neuere Version mit den alten Daten zurechtkommt, kann die App nicht versprechen.');
    expect(w.noCopy).toBe('Ohne Sicherheitskopie zurückspielen');
    expect(w.noCopyConfirm('Nextcloud')).toBe('Ich weiß, dass die jetzigen Daten von Nextcloud dabei gelöscht werden.');
    expect(w.goneAfter('Nextcloud')).toBe('Nextcloud gibt es in Docker nicht mehr. Die Daten und die Vorlage sind zurück. Leg ihn in Unraid neu an: „Docker“, „Container hinzufügen“, bei „Vorlage“ my-Nextcloud wählen, „Anwenden“. Unraid lädt dabei das Image neu.');
    expect(w.setAside('5.12.', '/mnt/user/appdata/nextcloud.alt-2026-12-05-1012', '3,2 GB')).toBe('Zur Seite gelegt beim Zurückspielen am 5.12.: /mnt/user/appdata/nextcloud.alt-2026-12-05-1012, 3,2 GB');
  });

  it('use German quotation marks only, and are covered by the checks of the other texts', () => {
    const texts = textsOf([t.docker, t.overview.reasons, t.overview.live, t.log.steps]);
    expect(textsOf(t.docker).length).toBeGreaterThan(60);
    expect(texts.filter((text) => text.includes('"'))).toEqual([]);
    expect(textsOf(t).filter((text) => text.includes('Nextcloud wird angehalten') || text.includes('Docker meldet keine Container.')).length).toBeGreaterThan(1);
  });
  /** The codes parts c and d add. */
  const NEW_STEP_CODES = [
    'container_group_refused', 'whole_restore_set_aside', 'whole_restore_deleted', 'whole_restore_done', 'whole_restore_failed',
    'whole_restore_undone', 'whole_restore_partial_aside', 'whole_restore_undo_failed', 'whole_restore_left_off',
    'whole_restore_changed', 'whole_restore_kept_copy', 'whole_restore_container_gone', 'template_written', 'template_write_failed',
  ] as const;

  it('has a sentence for every new step code of parts c and d', () => {
    expect(NEW_STEP_CODES).toHaveLength(14);
    const steps = t.log.steps as Record<string, unknown>;
    for (const code of NEW_STEP_CODES) {
      const entry = steps[code];
      expect(entry, code).toBeDefined();
      const sentence = typeof entry === 'function' ? (entry as (...args: string[]) => string)('Nextcloud', 'nextcloud.alt-1', 'rename') : entry;
      expect(typeof sentence, code).toBe('string');
      expect(sentence as string, code).not.toContain('undefined');
      expect((sentence as string).length, code).toBeGreaterThan(10);
    }
  });

  it('says the sentences of the whole restore as the plan words them', () => {
    const s = t.log.steps;
    expect(s.whole_restore_set_aside('/mnt/user/appdata/nextcloud', 'nextcloud.alt-2026-12-03-1200')).toBe('/mnt/user/appdata/nextcloud liegt jetzt als nextcloud.alt-2026-12-03-1200.');
    expect(s.whole_restore_deleted('/mnt/user/appdata/nextcloud')).toBe('/mnt/user/appdata/nextcloud gelöscht (ohne Sicherheitskopie).');
    expect(s.whole_restore_done('Nextcloud')).toBe('Nextcloud ganz zurückgespielt.');
    expect(s.whole_restore_failed('/p', 'rename')).toBe('Umbenennen von /p scheiterte.');
    expect(s.whole_restore_failed('/p', 'delete')).toBe('Löschen von /p scheiterte.');
    expect(s.whole_restore_failed('/p', 'restore')).toBe('Zurückspielen von /p scheiterte.');
    expect(s.whole_restore_undone('/p')).toBe('/p ist wieder wie vorher.');
    expect(s.whole_restore_partial_aside('/p', 'p.unvollstaendig-1')).toBe('Das halb Zurückgespielte von /p liegt als p.unvollstaendig-1.');
    expect(s.whole_restore_undo_failed('p.alt-1', false)).toBe('p.alt-1 ließ sich nicht zurückbenennen; die alten Daten liegen dort.');
    expect(s.whole_restore_undo_failed('p.alt-1', true)).toBe('p.alt-1 ist nicht mehr da; die alten Daten ließen sich nicht zurückholen.');
    // I8 of the review of parts c and d: the container itself, and those that stay off because they need it.
    expect(s.whole_restore_left_off('Nextcloud')).toBe('Nextcloud bleibt aus: Seine Daten sind nicht vollständig zurück. Spiel den Stand noch einmal zurück und starte Nextcloud danach in Unraid.');
    expect(s.whole_restore_left_off('MariaDB', 'Nextcloud')).toBe('MariaDB bleibt aus: Seine Daten sind nicht vollständig zurück. Auch Nextcloud bleibt aus, weil er MariaDB braucht. Spiel den Stand von MariaDB noch einmal zurück und starte danach beide in Unraid.');
    expect(s.whole_restore_left_off('MariaDB', 'Nextcloud', 'Collabora')).toBe('MariaDB bleibt aus: Seine Daten sind nicht vollständig zurück. Auch Nextcloud, Collabora bleiben aus, weil sie MariaDB brauchen. Spiel den Stand von MariaDB noch einmal zurück und starte danach alle in Unraid.');
    // M8: a whole restore that touched nothing.
    expect(s.whole_restore_not_begun('Nextcloud')).toBe('Die App hat das Zurückspielen von Nextcloud nicht begonnen; nichts wurde angefasst. Im Log des Containers steht mehr.');
    expect(s.whole_restore_changed).toBe('Seit der Prüfung hat sich etwas geändert; die App hat nichts angefasst. Prüf noch einmal.');
    expect(errorText('whole_restore_changed')).toBe(s.whole_restore_changed);
    expect(s.whole_restore_kept_copy).toBe('Der Platz reicht jetzt; die App hat doch eine Sicherheitskopie behalten.');
    expect(s.whole_restore_container_gone('Nextcloud')).toBe(t.docker.whole.goneAfter('Nextcloud'));
    // The review of task 14 (M1, M2, M5 b): the data flags unknown, template and open.
    expect(s.whole_restore_kept_copy_unknown).toBe('Die App konnte nicht feststellen, ob der Platz reicht. Die Sicherheitskopie bleibt deshalb.');
    expect(s.whole_restore_container_gone_no_template('Nextcloud')).toBe(
      'Nextcloud gibt es in Docker nicht mehr. Die Daten sind zurück, die Vorlage nicht. Richte ihn in Unraid neu ein, zum Beispiel unter „Apps“, „Previous Apps“, oder neu aus dem App-Store.',
    );
    expect(s.whole_restore_open).toBe(
      'Ein früheres Zurückspielen eines ganzen Containers ist nicht abgeschlossen; die App hat nichts angefasst. Starte den Container dieser App neu, damit sie aufräumt, und versuch es dann noch einmal.',
    );
    expect(s.whole_restore_open).not.toContain('Prüf noch einmal');
    expect(s.template_written('Nextcloud')).toBe('Unraid-Vorlage von Nextcloud wieder angelegt.');
    expect(s.template_write_failed('Nextcloud')).toBe('Die Unraid-Vorlage von Nextcloud ließ sich nicht anlegen. Die Daten sind zurück.');
  });

  it('group refused names the cause', () => {
    expect(t.log.steps.container_group_refused('Nextcloud', 'paused', 'MariaDB')).toBe('Nextcloud nicht gesichert: MariaDB in seiner Gruppe ist pausiert.');
    expect(t.log.steps.container_group_refused('Nextcloud', 'own', 'MariaDB')).toBe('Nextcloud nicht gesichert: MariaDB in seiner Gruppe ist diese App selbst.');
    // I1 of the review of task 15: an unfinished whole restore holds the group.
    expect(t.log.steps.container_group_refused('MariaDB', 'restore', 'Nextcloud')).toBe(
      'MariaDB nicht gesichert: Für Nextcloud ist ein Zurückspielen des ganzen Containers noch nicht abgeschlossen. Starte den Container dieser App neu, damit sie aufräumt.',
    );
  });

  it('says why the way back at the start did not undo, by cause (M4 of the review of task 15)', () => {
    const n = t.log.steps.whole_restore_not_undone;
    const head = 'Das unterbrochene Zurückspielen von Nextcloud ist noch nicht zurückgenommen: ';
    expect(n.paused('Nextcloud', 'MariaDB')).toBe(`${head}MariaDB ist pausiert. Setze MariaDB in Unraid fort oder halte ihn an, und starte dann den Container dieser App neu.`);
    expect(n.stop('Nextcloud', 'MariaDB')).toBe(`${head}MariaDB ließ sich nicht anhalten. Halte MariaDB in Unraid an, und starte dann den Container dieser App neu.`);
    expect(n.docker('Nextcloud', 'Nextcloud')).toBe(`${head}Docker hat nicht geantwortet. Starte den Container dieser App neu.`);
    expect(n.own('Nextcloud', 'unraid-backup')).toBe(`${head}Zu seiner Gruppe gehört diese App selbst. Nimm die Abhängigkeit unter „Docker“ heraus, und starte dann den Container dieser App neu.`);
  });

  it('the dialog does not promise the template for a container gone from Docker', () => {
    expect(t.docker.whole.goneBefore('Nextcloud')).toBe(
      'Nextcloud gibt es in Docker nicht mehr. Nach dem Zurückspielen legst du ihn in Unraid neu an: „Docker“, „Container hinzufügen“, bei „Vorlage“ my-Nextcloud wählen, „Anwenden“. Unraid lädt dabei das Image neu. Fehlt die Vorlage dort, richte ihn unter „Apps“, „Previous Apps“ neu ein.',
    );
  });

  it('a missing path in a group does not say the container was not stopped (P61)', () => {
    const inGroup = t.log.steps.container_path_missing('Nextcloud', '/mnt/user/appdata/nextcloud', true);
    expect(inGroup).toBe('Der Pfad /mnt/user/appdata/nextcloud von Nextcloud fehlt oder darf nicht gesichert werden. Die App hat Nextcloud nicht gesichert. Soll der Pfad nicht gesichert werden, nimm seinen Haken bei Nextcloud weg.');
    expect(inGroup).not.toContain('angehalten');
    expect(t.log.steps.container_path_missing('Nextcloud', '/p', false)).toContain('nicht angehalten und nicht gesichert');
  });

  it('former menu is "Entfernte Einträge …"', () => {
    expect(t.restore.former).toBe('Entfernte Einträge \u2026');
  });

  it('keepText of a container points to its tab and to the files of a removed container', () => {
    const expected = 'Die vorhandenen Backups bleiben im Ziel liegen. Du findest sie danach auf der Seite „Wiederherstellen“ im Reiter „Docker“ unter „Dateien eines entfernten Containers …“ und kannst dort Dateien zurückholen oder einzelne Stände löschen.';
    expect(t.overview.removingContainer.keepText).toBe(expected);
    expect(t.overview.removing.keepText).toContain('im Reiter „Ordner“ unter „Entfernte Einträge \u2026“');
    expect(t.overview.removing.keepText).not.toContain('Entfernte Ordner');
  });

  it('words the dialog sentences of needs and of the whole restore', () => {
    expect(t.docker.needs).toMatchObject({
      change: 'ändern', save: 'Speichern', cancel: 'Abbrechen', offNote: '(aus, wird nicht gesichert)',
      pick: 'Welche Container braucht er?', nobody: 'Es gibt keinen anderen Container.',
    });
    const w = t.docker.whole;
    expect(w.checking).toBe('Die App prüft den Stand …');
    expect(w.sizeUnknown).toBe('Größe unbekannt');
    expect(w.refused.place('/mnt/user/appdata/x')).toBe('/mnt/user/appdata/x: Dorthin spielt die App keinen ganzen Container zurück. Der Ort ist eine Verknüpfung oder liegt hinter einer, ist eine ganze Freigabe oder Platte, enthält ein Ziel oder den Datenordner der App, oder ein anderer Container nutzt ihn mit.');
    expect(w.refused.paused('Nextcloud', 'Nextcloud')).toBe('Nextcloud ist pausiert. Setze ihn in Unraid fort oder halte ihn an, dann geht es.');
    expect(w.refused.docker).toBe('Die App kann Docker gerade nicht nutzen. Auf der Übersicht unter „Docker“ steht, warum.');
    expect(w.refused.no_paths).toBe('In diesem Stand ist kein Pfad, nur Beschreibung und Vorlage.');
    expect(w.shortBlocks).toBe('Mit Sicherheitskopie geht es nicht: Es fehlt Platz.');
    expect(w.asideDeleting).toBe('wird gelöscht …');
    expect(w.orphanHeading).toBe('Zur Seite gelegt von entfernten Containern');
    expect(w.deleteOrphanConfirm('nextcloud.alt-1')).toBe('Gib zur Bestätigung den Namen des Ordners ein: nextcloud.alt-1');
    expect(w.started).toBe('Läuft. Den Fortgang siehst du oben und im Protokoll.');
  });

  it('words the dialog of the whole restore as the whole-branch review decided (I2, I6, M1, M5, M7)', () => {
    const w = t.docker.whole;
    expect(w.refused.paused('Nextcloud', 'MariaDB')).toBe('MariaDB aus der Gruppe von Nextcloud ist pausiert. Setze ihn in Unraid fort oder halte ihn an, dann geht es.');
    expect(w.sending).toBe('Die App prüft alles noch einmal und startet dann. Das kann einige Minuten dauern. Solange sie prüft, hält „Abbrechen“ es noch auf.');
    expect(w.notPromised).toBe('Zurück kommen nur die Pfade dieses Stands. Benannte Volumes, nicht angehakte Pfade und die Daten anderer Container, auch einer Datenbank, die er braucht, bleiben, wie sie heute sind.');
    // Nothing there today: nothing is laid aside, and the intro does not say so.
    expect(w.intro('Nextcloud', '5.12. 03:12', true)).toBe('Die App hält Nextcloud an, legt diese Ordner zur Seite und spielt den Stand vom 5.12. 03:12 frisch zurück:');
    expect(w.intro('Nextcloud', '5.12. 03:12', false)).toBe('Die App hält Nextcloud an und spielt den Stand vom 5.12. 03:12 frisch zurück:');
    expect(w.introOff('Nextcloud', '5.12. 03:12', true)).toBe('Nextcloud ist aus. Die App legt diese Ordner zur Seite und spielt den Stand vom 5.12. 03:12 frisch zurück:');
    expect(w.introOff('Nextcloud', '5.12. 03:12', false)).toBe('Nextcloud ist aus. Die App spielt den Stand vom 5.12. 03:12 frisch zurück:');
    // „… gibt es in Docker nicht mehr." stands once, in goneBefore.
    expect(w.introGone('5.12. 03:12', true)).toBe('Die App legt diese Ordner zur Seite und spielt den Stand vom 5.12. 03:12 frisch zurück:');
    expect(w.introGone('5.12. 03:12', false)).toBe('Die App spielt den Stand vom 5.12. 03:12 frisch zurück:');
  });

  it('says that a restart of the app interrupted a whole restore (second order, b)', () => {
    expect(t.log.restoreRun.wholeInterrupted).toBe(
      'Das Zurückspielen wurde durch einen Neustart der App unterbrochen. Was die App danach aufgeräumt hat, steht im Protokoll.',
    );
  });
});

describe('VM sentences (Etappe 5, Design 10)', () => {
  it('words the removal, the name label, and the question of switching on', () => {
    const removing = t.overview.removingVm;
    expect(removing.removeText).toBe('Die VM wird nicht mehr gesichert.');
    expect(removing.keepText).toBe(
      'Die vorhandenen Backups bleiben im Ziel liegen. Du findest sie danach auf der Seite „Wiederherstellen“ im Reiter „VMs“ unter „Entfernte Einträge …“ und kannst sie dort ganz zurückspielen, einzelne Dateien zurückholen oder einzelne Stände löschen.',
    );
    expect(removing.deleteTextTargets('A, B')).toBe(
      'Alle Stände dieser VM in A, B werden gelöscht. Das lässt sich nicht rückgängig machen. Den Speicherplatz gibt das Aufräumen frei; sofort geht es mit „Jetzt aufräumen“ unter „Einstellungen“.',
    );
    expect(removing.partlyDeleted('A', 'B')).toBe(
      'Gelöscht in: A. Nicht gelöscht in: B. Die VM wurde nicht entfernt. Versuch es noch einmal; dann löscht die App den Rest.',
    );
    expect(removing.noTarget).toBe('Von dieser VM liegen noch keine Stände in einem Ziel. Es gibt nichts zu löschen.');
    expect(Object.keys(removing.failures)).toEqual(Object.keys(t.overview.removingContainer.failures));
    for (const text of Object.values(removing.failures)) expect(text).toContain('Die VM wurde nicht entfernt.');
    expect(removing.typeName('X')).toBe('Gib zur Bestätigung den Namen der VM ein: X');
    expect([removing.nameLabel, t.vms.restoreDone.nameLabel]).toEqual(['Name der VM', 'Name der VM']);
    const confirm = t.vms.confirm;
    expect(confirm.intro('W')).toBe('Die App fährt W für jedes Backup herunter und startet sie danach wieder.');
    expect(confirm.first('W', 'T', '5 Minuten')).toBe(
      'Das erste Backup zu T hält W etwa 5 Minuten aus (geschätzt; genau weiß es die App nach dem ersten Mal).',
    );
    expect(confirm.lead('W', 'T', '5 Minuten')).toBe(`${confirm.intro('W')} ${confirm.first('W', 'T', '5 Minuten')}`);
    expect('notBackedUp' in t.vms.row || 'waitingFirst' in t.vms.row).toBe(false);
  });

  /** Every new StepCode of the VMs, with the arguments its sentence takes after the name (as the page gives them). */
  const VM_STEP_ARGS: Record<string, unknown[]> = {
    vm_shut_down: [42], vm_forced_off: [5], vm_shutdown_timeout: [5], vm_off_after_giving_up: [], vm_was_off: [], vm_started: [],
    vm_start_failed: [], vm_gone: [], vm_gone_before_start: [], vm_paused: [], vm_suspended: [], vm_crashed: [], vm_managed_save: [],
    vm_state_unknown: [], vm_transient: [], vm_disk_unreadable: ['/mnt/user/domains/Windows 11/base.qcow2'], vm_file_problem: ['/mnt/user/domains/Windows 11/vdisk1.img', 'missing'], vm_file_missing: ['/mnt/user/domains/Windows 11/nvram.fd'],
    vm_tpm_missing: ['/etc/libvirt/qemu/swtpm/tpm-states/x/tpm2, /var/lib/libvirt/swtpm/x/tpm2'], vm_description_unreadable: [],
    vm_no_disk: [], vm_has_snapshots: [], vm_snapshot_info_missing: [], vm_meta_failed: [], vm_started_meanwhile: [],
    vm_restore_incomplete: [], vm_restore_memo_unreadable: [], libvirt_unreachable: [], vm_restarted_after_crash: [], vm_restored: ['5.12. 03:12'], vm_defined: [],
    vm_restore_interrupted: ['vdisk1.img', 'vdisk2.img'], vm_restore_tpm_failed: [], vm_restore_no_manifest: [], vm_restore_left_untouched: [],
    vm_restore_not_off: [true], vm_restore_other_open: ['Ubuntu Server'],
  };
  const CLEAN = (text: unknown, label: string): void => {
    expect(typeof text, label).toBe('string');
    for (const bad of ['undefined', 'NaN', '{', '}', 'null', '[object']) expect(text as string, label).not.toContain(bad);
    expect((text as string).length, label).toBeGreaterThan(10);
  };

  it('has a sentence for every vm step code', () => {
    const steps = t.log.steps as Record<string, unknown>;
    for (const [code, args] of Object.entries(VM_STEP_ARGS)) {
      const entry = steps[code];
      expect(typeof entry, code).toBe('function');
      const sentence = (entry as (...a: unknown[]) => string)('Windows 11', ...args);
      CLEAN(sentence, code);
      expect(sentence, code).toContain('Windows 11');
    }
    // vm_disk_not_saved names a path, not the VM.
    for (const reason of ['iso', 'passthrough', 'elsewhere', 'hostdev']) CLEAN(t.log.steps.vm_disk_not_saved('/mnt/user/isos/Win11.iso', reason), reason);
    for (const [code, args] of [['vm_shut_down_restore', [42]], ['vm_forced_off_restore', [5]], ['vm_shutdown_timeout_restore', []]] as const) {
      const sentence = (steps[code] as (...a: unknown[]) => string)('Windows 11', ...args);
      CLEAN(sentence, code);
      expect(sentence, code).toContain('Windows 11');
    }
  });

  it('says the sentences of the table of steps as the design words them', () => {
    const s = t.log.steps;
    expect(s.vm_shut_down('Windows 11', 42)).toBe('Windows 11 heruntergefahren (42 s).');
    expect(s.vm_forced_off('Windows 11', 5)).toBe('Windows 11 fuhr nicht in 5 Minuten herunter; die App hat sie hart ausgeschaltet, so wie eingestellt.');
    expect(s.vm_shutdown_timeout('Windows 11', 5)).toBe('Windows 11 fuhr nicht in 5 Minuten herunter. Die App hat sie nicht gesichert; sie läuft weiter.');
    // The shortest wait is one minute: „1 Minute", never „1 Minuten".
    expect(s.vm_shutdown_timeout('Windows 11', 1)).toBe('Windows 11 fuhr nicht in 1 Minute herunter. Die App hat sie nicht gesichert; sie läuft weiter.');
    expect(s.vm_forced_off('Windows 11', 1)).toContain('nicht in 1 Minute herunter;');
    expect(s.vm_file_problem('Windows 11', '/mnt/x/a.img', 'outside')).toBe('/mnt/x/a.img von Windows 11: liegt nicht unter /mnt. Die App hat Windows 11 nicht heruntergefahren und nicht gesichert.');
    expect(s.vm_file_problem('Windows 11', '/etc/shadow', 'not_allowed')).toBe('Eine Datei von Windows 11 liegt an einem Ort, den die App nicht sichert: /etc/shadow. Die App hat Windows 11 nicht heruntergefahren und nicht gesichert.');
    expect(s.vm_disk_not_saved('/mnt/user/isos/Win11.iso', 'iso')).toBe('Nicht gesichert: /mnt/user/isos/Win11.iso (ISO-Datei).');
    expect(s.vm_restored('Windows 11', '5.12. 03:12')).toBe('Windows 11 ganz zurückgespielt: Stand vom 5.12. 03:12.');
    expect(s.vm_restore_interrupted('Windows 11', 'a.img', 'b.img')).toBe('Das Zurückspielen von Windows 11 wurde unterbrochen. Schon zurück: a.img. Noch nicht: b.img. Windows 11 bleibt aus.');
    expect(s.vm_shut_down_restore('Windows 11', 42)).toBe('Windows 11 für das Zurückspielen heruntergefahren (42 s).');
    expect(s.vm_forced_off_restore('Windows 11', 5)).toBe('Windows 11 fuhr nicht in 5 Minuten herunter; die App hat sie für das Zurückspielen hart ausgeschaltet.');
    expect(s.vm_shutdown_timeout_restore('Windows 11')).toBe('Windows 11 fuhr nicht herunter; die App hat nichts zurückgespielt, sie läuft weiter.');
    expect(s.vm_restore_no_manifest('Windows 11')).toBe('Dieser Stand von Windows 11 enthält keine Angaben zum Zurückspielen; die App hat nichts angefasst.');
    expect(s.vm_restore_left_untouched('Windows 11')).toBe('Windows 11 ist unverändert; die App hat nichts ersetzt.');
    expect(s.vm_disk_unreadable('Windows 11', '/mnt/user/domains/Windows 11/base.qcow2')).toBe(
      'Windows 11: /mnt/user/domains/Windows 11/base.qcow2 ließ sich nicht lesen. Dieses Backup ist unvollständig und zählt nicht; die App versucht es beim nächsten Lauf wieder.',
    );
    expect(s.vm_disk_unreadable('Windows 11', '')).toContain('Windows 11: eine Datei ließ sich nicht lesen.');
    // A VM made only for a while: the step says why, in the words of the row.
    expect(s.vm_transient('Windows 11')).toContain(`vorübergehend angelegt; die App sichert nur VMs, die Unraid dauerhaft kennt`);
    expect(s.vm_transient('Windows 11')).toContain(t.vms.row.temporary);
  });

  it('every access state has a sentence', () => {
    for (const state of ['no_socket', 'no_access', 'unreachable', 'no_client'] as const) CLEAN(t.vms.access[state], state);
    expect(t.vms.access.no_socket).toContain('/var/run/libvirt');
    expect(t.vms.access.no_access).toContain('--user');
    expect(t.vms.access.unreachable).toContain('starte auch die App neu');
    expect(t.vms.legacyMount).toContain('„VM-Einstellungen“ (/etc/libvirt)');
    expect(t.vms.legacyMount).toContain('Deine Backups laufen bis dahin weiter wie bisher.');
  });

  it('every VmWholeRefusal reason has a sentence', () => {
    const r = t.restore.vmWhole.refused;
    const texts: Record<string, string> = {
      no_manifest: r.no_manifest, libvirt: r.libvirt, name_taken: r.name_taken('Windows 11'), has_snapshots: r.has_snapshots('Windows 11'),
      used_by_other: r.used_by_other('/mnt/user/domains/a.img', 'Ubuntu Server'), place_ambiguous: r.place_ambiguous('/mnt/user/domains/a.img'),
      place: r.place('/mnt/user/domains/a.img'), no_space: r.no_space('120 GB', '80 GB'), paused: r.paused('Windows 11'), busy: r.busy,
    };
    expect(Object.keys(texts)).toHaveLength(10);
    for (const [reason, text] of Object.entries(texts)) CLEAN(text, reason);
    expect(r.name_taken('Windows 11')).toBe('Es gibt schon eine andere VM namens Windows 11. Benenne sie in Unraid um.');
    expect(r.used_by_other('/p', 'Stur')).toBe('/p benutzt heute die VM Stur. Die App ersetzt keine Datei einer anderen VM.');
    expect(r.no_space('120 GB', '80 GB')).toBe('Es fehlt Platz: nötig sind 120 GB, frei sind 80 GB. Die App spielt nicht zurück.');
    // Also true for a file on no drive the app knows and for a place outside the fence (A10, A11).
    expect(r.place('/mnt/user/domains/a.img')).toBe(
      '/mnt/user/domains/a.img: An diesen Ort spielt die App nicht zurück. Er ist heute eine Verknüpfung, liegt hinter einer, auf keinem Laufwerk, das die App kennt, oder außerhalb der Orte, die sie über Unraids VM-Verwaltung beschreibt.',
    );
  });

  it('the sentences of the fix go of the whole VM (B1, B6, B7, B11)', () => {
    const s = t.log.steps;
    for (const [code, args] of [
      ['vm_gone_restore', []], ['vm_gone_before_start_restore', []], ['vm_paused_restore', []], ['vm_suspended_restore', []],
      ['vm_crashed_restore', []], ['vm_state_unknown_restore', []], ['vm_started_meanwhile_restore', []], ['libvirt_unreachable_restore', []],
      ['vm_restore_not_off', [true]], ['vm_restore_not_off', [false]], ['vm_restore_other_open', ['Ubuntu Server']], ['vm_restore_other_open', [null]],
      ['whole_restore_swap_failed', []],
    ] as const) {
      const sentence = ((s as Record<string, unknown>)[code] as (...a: unknown[]) => string)('Windows 11', ...args);
      CLEAN(sentence, code);
      expect(sentence, code).toContain('Windows 11');
      expect(sentence, code).not.toMatch(/gesichert|Backups?\b/);
    }
    expect(s.vm_gone_before_start_restore('Windows 11')).toBe('Windows 11 wurde während des Zurückspielens gelöscht; die App konnte sie nicht wieder starten.');
    expect(s.vm_paused_restore('Windows 11')).toBe('Windows 11 ist pausiert; die App hat sie nicht angefasst und nicht zurückgespielt.');
    // B1: never „läuft weiter": the VM may have been started, removed or changed.
    expect(s.vm_restore_not_off('Windows 11', true)).not.toContain('läuft');
    expect(s.vm_restore_other_open('Windows 11', null)).toContain('Ein früheres Zurückspielen einer VM');
    expect(s.whole_restore_swap_failed('Windows 11')).toBe('Das Ersetzen der Platten von Windows 11 scheiterte beim ersten Schritt. Nichts wurde verändert.');
  });

  it('the five vm reasons of the status box have sentences', () => {
    const r = t.overview.reasons;
    CLEAN(r.vmRestoreIncomplete('Windows 11'), 'vmRestoreIncomplete');
    CLEAN(r.vmStartFailed('Windows 11'), 'vmStartFailed');
    CLEAN(r.libvirtUnreachable, 'libvirtUnreachable');
    CLEAN(r.vmGone('Windows 11'), 'vmGone');
    CLEAN(r.vmPaused('Windows 11'), 'vmPaused');
    expect(r.vmPaused('Windows 11')).toBe('Windows 11 ist pausiert oder schläft und wird so nicht gesichert.');
    expect(r.libvirtUnreachable).toBe('Die App kann die VM-Verwaltung nicht erreichen. Deine VMs werden nicht gesichert. Unter „VMs“ steht, was fehlt.');
  });

  it('empty vms says there is none', () => {
    expect(t.overview.empty.vms).toBe('Auf diesem Server gibt es keine VM.');
  });

  it('words the head, the row, the disks and the questions', () => {
    expect(t.vms.head(1, 2)).toBe('1 von 2 gesichert');
    expect([t.vms.goneHeading, t.vms.backUpNow, t.vms.remove]).toEqual(['Nicht mehr vorhanden', 'Jetzt sichern', 'Entfernen …']);
    expect(t.vms.newNames(['Windows 11', 'Stur'])).toBe('Neu unter VMs: Windows 11, Stur.');
    expect(t.vms.row.off).toBe('ist aus; wird ohne Herunterfahren gesichert und bleibt aus');
    expect(t.vms.disks.line('vdisk1.img', '100 GB', '42 GB', '/mnt/user/domains/Windows 11')).toBe('vdisk1.img · 100 GB, davon 42 GB belegt · /mnt/user/domains/Windows 11');
    expect(t.vms.disks.lineNoAllocation('vdisk1.img', '100 GB', '/mnt/user/domains/Windows 11')).toBe('vdisk1.img · 100 GB · /mnt/user/domains/Windows 11');
    expect(t.vms.disks.status.outside).toBe('liegt nicht unter /mnt; die App sichert diese VM deshalb nicht');
    expect(t.vms.disks.status.unsupported).toBe('hat ein Format oder eine Kette, die die App nicht lesen kann; die App sichert diese VM deshalb nicht');
    expect(t.vms.disks.hostdev('PCI 0000:03:00.0')).toBe('durchgereichtes Gerät (PCI 0000:03:00.0)');
    expect(t.vms.disks.chain('base.qcow2')).toBe('baut auf base.qcow2 auf (Snapshot)');
    expect([t.vms.disks.waitLabel, t.vms.disks.forceLabel]).toEqual(['Wartezeit beim Herunterfahren', 'Notfalls hart ausschalten']);
    expect(t.vms.size.ofTitle('100 GB')).toBe('von 100 GB');
    expect(t.vms.estimate('Windows 11', '30 Minuten', '12 Minuten')).toBe('Ein Backup hält Windows 11 etwa 30 Minuten aus (zuletzt 12 Minuten).');
    expect(t.vms.estimate('Windows 11', '30 Minuten')).toBe('Ein Backup hält Windows 11 etwa 30 Minuten aus.');
    expect(t.vms.confirm.remoteNoLimit('Storage Box', '80 GB', '20 Stunden', 'Windows 11')).toContain('gerechnet ist mit 10 Mbit/s');
    expect([t.vms.confirm.switchOn, t.vms.confirm.tickAnyway, t.vms.confirm.cancel]).toEqual(['Einschalten', 'Trotzdem anhaken', 'Abbrechen']);
    expect(t.vms.confirm.title('Windows 11')).toBe('Windows 11 sichern');
    expect(t.vms.disks.waitUnit).toBe('Minuten');
    expect(t.vms.restoreDone.text('Stur')).toBe('Die App sichert Stur wieder, sobald du bestätigst. Tu das nur, wenn Stur in Unraid wieder richtig läuft.');
    expect(t.overview.live.shuttingDown('Windows 11', 20, 300)).toBe('Windows 11 wird heruntergefahren … (20 von 300 s)');
  });

  it('words the page of the restore and its dialog', () => {
    expect(t.restore.vm.label('Windows 11')).toBe('Windows 11 (VM)');
    expect(t.restore.vm.secretsNote).toBe('Die Beschreibung kann das VNC-Kennwort enthalten, NVRAM und TPM-Zustand Schlüssel deiner VM. Heb sie gut auf.');
    expect(t.restore.vmWhole.lead('Windows 11', 5, '5.12. 03:12', 'vdisk1.img')).toBe('Die App fährt Windows 11 herunter (höchstens 5 Minuten, danach schaltet sie sie hart aus) und spielt den Stand vom 5.12. 03:12 zurück: vdisk1.img.');
    expect(t.restore.vmWhole.leadOff('Windows 11', '5.12. 03:12', 'vdisk1.img')).toBe('Die App spielt den Stand vom 5.12. 03:12 von Windows 11 zurück: vdisk1.img.');
    expect(t.restore.vmWhole.leadGone('Windows 11', '5.12. 03:12', 'vdisk1.img')).toBe('Windows 11 gibt es in Unraid nicht mehr. Die App legt sie aus dem Stand vom 5.12. 03:12 neu an: vdisk1.img.');
    expect(t.restore.vmWhole.confirmName('Windows 11')).toBe('Gib zur Bestätigung den Namen der VM ein: Windows 11');
    expect(t.restore.vmWhole.checking).toBe('Die App prüft den Stand …');
    expect(t.restore.vmWhole.title('Windows 11')).toBe('Windows 11 ganz zurückspielen');
    expect(t.restore.vmWhole.sending).toBe(
      'Die App prüft alles noch einmal und startet dann. Das kann einige Minuten dauern. Solange sie prüft, hält „Abbrechen“ es noch auf.',
    );
    expect(t.restore.vmWhole.file('vdisk1.img', '100 GB', '42 GB')).toBe('vdisk1.img (100 GB, davon 42 GB belegt)');
    expect(t.restore.vmWhole.fileNoAllocation('vdisk1.img', '100 GB')).toBe('vdisk1.img (100 GB)');
    // The design's example (Für dich, „Eine ganze VM zurückspielen“), put together from the keys.
    const files = [t.restore.vmWhole.file('vdisk1.img', '100 GB', '42 GB'), t.restore.vmWhole.smallFiles.nvram].join(', ')
      + ` und ${t.restore.vmWhole.smallFiles.tpm}`;
    expect(t.restore.vmWhole.lead('Windows 11', 5, '5.12. 04:12', files)).toBe(
      'Die App fährt Windows 11 herunter (höchstens 5 Minuten, danach schaltet sie sie hart aus) und spielt den Stand vom 5.12. 04:12 zurück: vdisk1.img (100 GB, davon 42 GB belegt), Start-Einstellungen und TPM-Zustand.',
    );
  });

  it('names the error codes of the VMs', () => {
    expect(errorText('vm_confirm')).toBe('Bitte bestätige zuerst, was das Backup dieser VM bedeutet.');
    expect(errorText('libvirt_unreachable')).toBe('Die App kann die VM-Verwaltung gerade nicht erreichen.');
    expect(errorText('vm_restore_refused')).toBe('Diese VM lässt sich gerade nicht zurückspielen. Prüf noch einmal.');
  });

  it('no sentence names a host, an address other than 127.0.0.1, or an account', () => {
    const texts = textsOf([t.vms, t.restore.vm, t.restore.vmWhole]);
    expect(texts.length).toBeGreaterThan(60);
    for (const text of texts) {
      expect(text.replaceAll('127.0.0.1', '').match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/), text).toBeNull();
      expect(text, text).not.toMatch(/https?:\/\/|@|\.local\b|\.lan\b|\.fritz\.box/);
      expect(text.includes('"'), text).toBe(false);
    }
  });
});

describe('copy sentences (Teil 5)', () => {
  const COPY_CODES: StepCode[] = [
    'copy_done', 'copy_present', 'copy_direct', 'copy_first_refused', 'copy_failed', 'copy_mismatch', 'copy_waiting_source',
  ];
  const DIRECT: CopyDirectReason[] = [
    'source_unreachable', 'source_usb_missing', 'source_no_state', 'source_too_old', 'source_failed', 'not_combinable', 'group',
  ];
  const FAIL: CopyFailReason[] = [
    'wrong_password', 'repo_missing', 'locked', 'not_installed', 'killed', 'target_full', 'timed_out', 'stalled', 'upload_limit', 'other',
    'source_unreachable', 'target_unreachable',
  ];
  const steps = t.log.steps as Record<string, unknown>;

  function clean(text: string): void {
    expect(text, text).not.toMatch(/undefined|NaN|[{}]|null/);
  }

  it('has a sentence for every copy step code', () => {
    const samples: Record<string, string> = {
      copy_done: t.log.steps.copy_done('Nextcloud', '3. Dez., 02:00', 'Platte', 'Cloud', '4 Minuten'),
      copy_present: t.log.steps.copy_present('Nextcloud', 'Cloud', '3. Dez., 02:00'),
      copy_direct: t.log.steps.copy_direct('Nextcloud', 'Platte ist nicht erreichbar', 'Cloud', false, false),
      copy_first_refused: t.log.steps.copy_first_refused('Nextcloud', 'Cloud', 'Platte ist nicht erreichbar', 'Platte', false),
      copy_failed: t.log.steps.copy_failed('Nextcloud', 'Platte', 'Cloud', 'Grund unbekannt', null),
      copy_mismatch: t.log.steps.copy_mismatch('Cloud', 'Platte'),
      copy_waiting_source: t.log.steps.copy_waiting_source('Nextcloud', 'Cloud', 'Platte'),
    };
    for (const code of COPY_CODES) {
      expect(steps[code], code).toBeDefined();
      clean(samples[code]!);
    }
    expect(Object.keys(samples)).toEqual(COPY_CODES);
  });

  it('every CopyDirectReason, and CopyFailReason has a clause', () => {
    for (const reason of DIRECT) {
      const text = t.log.copyDirectReasons[reason]({ source: 'Platte', target: 'Cloud', stateTime: '3. Dez., 02:00', by: 'MariaDB' });
      clean(text);
      expect(text.endsWith('.'), text).toBe(false);
    }
    for (const reason of FAIL) {
      const text = t.log.copyFailReasons[reason]('Platte', 'Cloud');
      clean(text);
      expect(text.endsWith('.'), text).toBe(false);
    }
    expect(t.log.copyLimitReasons.timed_out('Cloud', '2 Stunden')).toBe('Cloud hat nicht innerhalb von 2 Stunden geantwortet');
    expect(t.log.copyLimitReasons.stalled('Cloud', '15 Minuten')).toBe('beim Hochladen nach Cloud ging 15 Minuten lang nichts voran');
  });

  it('the clauses say the words of the design', () => {
    const p = { source: 'Platte', target: 'Cloud', stateTime: '3. Dez., 02:00', by: 'MariaDB' };
    expect(t.log.copyDirectReasons.source_too_old(p)).toBe('der jüngste Stand in Platte ist vom 3. Dez., 02:00 und damit älter als ein Rhythmus von Cloud');
    expect(t.log.copyDirectReasons.group(p)).toBe('MariaDB aus derselben Gruppe lässt sich nicht kopieren');
    expect(t.log.copyDirectReasons.source_usb_missing(p)).toBe('die USB-Platte Platte fehlt');
    expect(t.log.copyFailReasons.upload_limit('Platte', 'Cloud')).toBe('Google nimmt gerade nichts mehr an (Tagesgrenze oder zu viele Anfragen)');
    expect(t.log.copyFailReasons.target_unreachable('Platte', 'Cloud')).toBe('Cloud antwortet nicht');
  });

  it('copy.plan joins one, two and three targets, for a container and a VM', () => {
    expect(t.copy.plan('Nextcloud', 'Platte', ['Cloud'], false)).toBe(
      'Nextcloud wird nach Platte gesichert und dafür kurz angehalten. Cloud bekommt danach eine Kopie dieses Stands, im eigenen Rhythmus; Nextcloud läuft dabei weiter.',
    );
    expect(t.copy.plan('Nextcloud', 'Platte', ['Cloud', 'Box'], false)).toBe(
      'Nextcloud wird nach Platte gesichert und dafür kurz angehalten. Cloud und Box bekommen danach eine Kopie dieses Stands, jedes Ziel in seinem Rhythmus; Nextcloud läuft dabei weiter.',
    );
    expect(t.copy.plan('Windows 11', 'Platte', ['Cloud', 'Box', 'Drive'], true)).toBe(
      'Windows 11 wird nach Platte gesichert und dafür heruntergefahren. Cloud, Box und Drive bekommen danach eine Kopie dieses Stands, jedes Ziel in seinem Rhythmus; Windows 11 läuft dabei weiter.',
    );
  });

  it('the window sentences say the words of Design 9 and 10', () => {
    // The duration is the phrase of formatDurationEstimate, which says „etwa“ itself: the sentence adds none.
    expect(t.copy.firstEstimate('Cloud', '12 GB', '5 Mbit/s', t.remaining.estimateHours(5), 'Nextcloud')).toBe(
      'Die erste Kopie nach Cloud lädt etwa 12 GB hoch, bei höchstens 5 Mbit/s etwa 5 Stunden. Nextcloud läuft dabei.',
    );
    expect(t.copy.firstEstimateNoLimit('Cloud', '12 GB', t.remaining.estimateHours(3), 'Nextcloud')).toBe(
      'Die erste Kopie nach Cloud lädt etwa 12 GB hoch, gerechnet mit 10 Mbit/s etwa 3 Stunden. Nextcloud läuft dabei.',
    );
    expect(t.copy.firstEstimate('Cloud', '300 MB', '5 Mbit/s', t.remaining.estimateUnderAnHour, 'Nextcloud')).toBe(
      'Die erste Kopie nach Cloud lädt etwa 300 MB hoch, bei höchstens 5 Mbit/s weniger als eine Stunde. Nextcloud läuft dabei.',
    );
    expect(t.copy.firstEstimateNoSize('Cloud', 'Platte', 'Nextcloud')).toBe(
      'Wie viel die erste Kopie nach Cloud hochlädt, weiß die App nach dem ersten Backup nach Platte. Nextcloud läuft dabei.',
    );
    expect(t.copy.firstEstimatePending('Cloud', 'Platte', 'Nextcloud')).toBe(
      'Wie viel die erste Kopie nach Cloud hochlädt, weiß die App noch nicht; sie liest es aus dem Stand in Platte. Nextcloud läuft dabei.',
    );
    expect(t.copy.firstEstimateAfterSave('Cloud', 'Nextcloud')).toBe(
      'Die erste Kopie nach Cloud lädt alles einmal hoch. Wie viel das ist und wie lange es dauert, steht nach dem Speichern hier. Nextcloud läuft dabei.',
    );
    expect(t.copy.firstEstimateNever('Cloud', 'Storage Box', 'Nextcloud')).toBe(
      'Wie viel die erste Kopie nach Cloud hochlädt, sagt die App nicht vorher, weil Storage Box keine Platte am Server ist. Nextcloud läuft dabei.',
    );
    expect(t.copy.mismatch('Cloud', 'Platte', '2 GB')).toBe(
      'Cloud zerlegt Dateien anders als Platte. Kopien belegen dort bis zu 2 GB mehr Platz, bis ältere Stände wegfallen.',
    );
    expect(t.copy.mismatchNoSize('Cloud', 'Platte')).toBe(
      'Cloud zerlegt Dateien anders als Platte. Kopien belegen dort mehr Platz, bis ältere Stände wegfallen.',
    );
    expect(t.copy.rarerSource('Platte', 'Cloud', 'Nextcloud', false)).toBe(
      'Platte sichert seltener als Cloud. Für Cloud ist der Stand aus Platte darum meist zu alt, und die App hält Nextcloud dafür selbst an.',
    );
    expect(t.copy.rarerSource('Platte', 'Cloud', 'Windows 11', true)).toBe(
      'Platte sichert seltener als Cloud. Für Cloud ist der Stand aus Platte darum meist zu alt, und die App fährt Windows 11 dafür selbst herunter.',
    );
    expect(t.copy.fits.yes('Platte')).toBe('Passt zu Platte: Kopien von dort belegen keinen Platz doppelt.');
    expect(t.copy.fits.no('Platte')).toContain('Ändern lässt sich das nur, indem du das Ziel neu anlegst; dabei gehen seine Stände verloren. Meist lohnt es nicht.');
    expect(t.copy.fits.unknown('Platte')).toBe('Ob es zu Platte passt, weiß die App nach der nächsten Prüfung.');
  });

  it('the overview and live sentences say the words of Design 10 and CP17', () => {
    expect(t.copy.copiedTitle('gestern', '3. Dez.', 'Platte')).toBe('zuletzt gestern · Stand vom 3. Dez., kopiert aus Platte');
    expect(t.copy.copiedTitle('gestern', '3. Dez.', null)).toBe('zuletzt gestern · Stand vom 3. Dez., kopiert aus einem entfernten Ziel');
    expect(t.copy.firstCopy('Cloud', '2 GB', '10 GB', 'noch etwa 3 Stunden')).toBe('Erste Kopie nach Cloud: 2 GB von 10 GB, noch etwa 3 Stunden');
    expect(t.copy.firstCopy('Cloud', '2 GB', '10 GB', 'noch weniger als eine Stunde')).toBe(
      'Erste Kopie nach Cloud: 2 GB von 10 GB, noch weniger als eine Stunde',
    );
    expect(t.copy.firstCopy('Cloud', '2 GB', '10 GB', null)).toBe('Erste Kopie nach Cloud: 2 GB von 10 GB');
    expect(t.copy.firstCopyTitle('Nextcloud', 'Platte', 'Cloud')).toBe('Nextcloud von Platte nach Cloud, erste Kopie');
    expect(t.copy.firstCopyMark('Cloud')).toBe('erste Kopie: Cloud');
    expect(t.copy.live('Nextcloud', 'Platte', 'Cloud', 42)).toBe('Nextcloud: Kopie von Platte nach Cloud … 42 %');
    expect(t.copy.live('Nextcloud', 'Platte', 'Cloud', null)).toBe('Nextcloud: Kopie von Platte nach Cloud …');
    expect(t.overview.reasons.pairNotCopied('Nextcloud', 'Cloud')).toBe('Nextcloud wurde nicht nach Cloud kopiert. Im Protokoll steht, was passiert ist.');
    expect(t.overview.reasons.copyHint('Nextcloud', 'Cloud', '2 GB', '10 GB', 'noch etwa 3 Stunden', null)).toBe(
      'Die erste Kopie von Nextcloud nach Cloud ist noch nicht fertig: 2 GB von 10 GB, noch etwa 3 Stunden.',
    );
    expect(t.overview.reasons.copyHint('Nextcloud', 'Cloud', '2 GB', '10 GB', 'noch etwa 3 Stunden', '5 Mbit/s')).toBe(
      'Die erste Kopie von Nextcloud nach Cloud ist noch nicht fertig: 2 GB von 10 GB, noch etwa 3 Stunden bei höchstens 5 Mbit/s.',
    );
    expect(t.overview.reasons.copyStalled('Nextcloud', 'Cloud', 3, false)).toBe(
      'Die erste Kopie von Nextcloud nach Cloud kommt seit 3 Tagen nicht voran. Drück bei Nextcloud „Jetzt sichern“, damit es weitergeht; Nextcloud wird dafür kurz angehalten.',
    );
    expect(t.overview.reasons.copyStalled('Windows 11', 'Cloud', 1, true)).toContain('Windows 11 wird dafür kurz heruntergefahren.');
    expect(t.copy.firstCopyPaused('Cloud', '2 GB', '10 GB')).toBe(
      'Erste Kopie nach Cloud angehalten: 2 GB von 10 GB. Geht nach dem nächsten geplanten Backup weiter.',
    );
    expect(t.copy.firstCopyPausedManual('Cloud', '2 GB', '10 GB')).toBe('Erste Kopie nach Cloud angehalten: 2 GB von 10 GB. Geht mit „Jetzt sichern“ weiter.');
    expect(t.copy.firstCopyStalled('Cloud', '2 GB', '10 GB', 'Nextcloud', false)).toBe(
      'Erste Kopie nach Cloud kommt nicht voran: 2 GB von 10 GB. Drück „Jetzt sichern“, damit es weitergeht; Nextcloud wird dafür kurz angehalten.',
    );
    expect(t.copy.firstCopyStalled('Cloud', '2 GB', '10 GB', 'Windows 11', true)).toContain('Windows 11 wird dafür kurz heruntergefahren.');
  });

  it('the step sentences say the words of Design 10', () => {
    const s = t.log.steps;
    expect(s.copy_done('Nextcloud', '3. Dez.', 'Platte', 'Cloud', '4 Minuten')).toBe('Nextcloud: Stand vom 3. Dez. von Platte nach Cloud kopiert (4 Minuten).');
    expect(s.copy_present('Nextcloud', 'Cloud', '3. Dez.')).toBe('Nextcloud: In Cloud liegt schon der Stand vom 3. Dez.; nichts zu kopieren.');
    expect(s.copy_direct('Nextcloud', 'Platte ist nicht erreichbar', 'Cloud', false, false)).toBe(
      'Nextcloud: Platte ist nicht erreichbar. Die App sichert direkt nach Cloud und hält Nextcloud dafür an.',
    );
    expect(s.copy_direct('Windows 11', 'Platte ist nicht erreichbar', 'Cloud', true, false)).toBe(
      'Windows 11: Platte ist nicht erreichbar. Die App sichert direkt nach Cloud und fährt Windows 11 dafür herunter.',
    );
    expect(s.copy_failed('Nextcloud', 'Platte', 'Cloud', 'Cloud antwortet nicht', '3. Dez., 02:00')).toBe(
      'Nextcloud: Kopie von Platte nach Cloud gescheitert: Cloud antwortet nicht. Cloud behält den Stand vom 3. Dez., 02:00.',
    );
    expect(s.copy_failed('Nextcloud', 'Platte', 'Cloud', 'Cloud antwortet nicht', null)).toBe(
      'Nextcloud: Kopie von Platte nach Cloud gescheitert: Cloud antwortet nicht. Cloud hat noch keinen Stand.',
    );
    expect(s.copy_mismatch('Cloud', 'Platte')).toBe('Cloud zerlegt Dateien anders als Platte; Kopien belegen dort mehr Platz (Einstellungen › Ziele).');
    expect(s.copy_waiting_source('Nextcloud', 'Cloud', 'Platte')).toBe('Nextcloud: Die erste Kopie nach Cloud wartet auf einen Stand in Platte.');
    expect(s.copy_waiting_source_unreachable('Nextcloud', 'Cloud', 'Platte'))
      .toBe('Nextcloud: Die erste Kopie nach Cloud geht gerade nicht weiter, weil Platte nicht antwortet.');
  });

  it('copy_first_refused ends with the sentence of CL2, and says „aus“ for a VM', () => {
    expect(t.log.steps.copy_first_refused('Nextcloud', 'Cloud', 'Platte fehlt', 'Platte', false)).toBe(
      'Nextcloud hat in Cloud noch kein Backup, und Platte fehlt. Ein erstes Backup über das Internet hielte Nextcloud stundenlang an; darum sichert die App nicht direkt nach Cloud. Sobald Platte wieder einen Stand hat, kopiert die App ihn beim nächsten Lauf von Cloud.',
    );
    expect(t.log.steps.copy_first_refused('Windows 11', 'Cloud', 'Platte fehlt', 'Platte', true)).toContain('hielte Windows 11 stundenlang aus;');
  });

  it('the copy versions of the existing steps say Kopie (CP27)', () => {
    const s = t.log.steps;
    expect(s.cancelled_copy).toBe('Kopie abgebrochen');
    expect(s.interrupted_copy).toBe('Die Kopie wurde unterbrochen, weil die App angehalten oder neu gestartet wurde');
    expect(s.limit_changed_copy('Cloud', 5, 10, 'Nextcloud')).toBe('Cloud: Grenze von 5 auf 10 Mbit/s geändert. Die Kopie von Nextcloud läuft mit der neuen Grenze weiter.');
    expect(s.limit_set_copy('Cloud', 10, 'Nextcloud')).toBe('Cloud: Grenze auf 10 Mbit/s gesetzt, vorher ohne Grenze. Die Kopie von Nextcloud läuft mit der neuen Grenze weiter.');
    expect(s.limit_removed_copy('Cloud', 10, 'Nextcloud')).toBe('Cloud: Grenze aufgehoben, vorher 10 Mbit/s. Die Kopie von Nextcloud läuft ohne Grenze weiter.');
    expect(s.upload_paused_yield_copy('2 GB', '10 GB')).toBe('2 GB von 10 GB kopiert. Macht Platz und geht danach weiter.');
    expect(s.upload_paused_cancelled_copy('2 GB', '10 GB')).toBe('2 GB von 10 GB kopiert. Geht beim nächsten Lauf dieses Ziels weiter oder mit „Jetzt sichern“.');
  });

  it('no sentence of the copies names a host, an address other than 127.0.0.1, or an account', () => {
    const texts = textsOf([
      t.copy, t.log.copyDirectReasons, t.log.copyFailReasons, t.log.copyLimitReasons,
      COPY_CODES.map((code) => steps[code]),
      [steps.cancelled_copy, steps.interrupted_copy, steps.limit_changed_copy, steps.limit_set_copy, steps.limit_removed_copy,
        steps.upload_paused_yield_copy, steps.upload_paused_cancelled_copy],
      [t.overview.reasons.pairNotCopied, t.overview.reasons.copyHint, t.overview.reasons.copyStalled],
    ]);
    expect(texts.length).toBeGreaterThan(60);
    for (const text of texts) {
      expect(text.replaceAll('127.0.0.1', '').match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/), text).toBeNull();
      expect(text, text).not.toMatch(/https?:\/\/|@|\.local\b|\.lan\b|\.fritz\.box/);
      expect(text.includes('"'), text).toBe(false);
      expect(forbiddenWordsIn(text), text).toEqual([]);
    }
  });
});

describe('the look „Klartext"', () => {
  it('the groups and the two sentences for the window are there word for word', () => {
    expect(t.overview.groups).toEqual({ attention: 'Bitte ansehen', running: 'Läuft noch', ok: 'In Ordnung', off: 'Ausgeschaltet' });
    expect(t.program.ownPcWindow).toBe(
      'Nutze das Programm auf deinem eigenen PC. Solange es läuft, kann ein anderes Programm auf diesem PC deine Backups lesen.',
    );
    expect(t.program.notAnsweringWindow).toBe(
      'Das Programm antwortet nicht. Wähle „Erneut versuchen“; hilft das nicht, schließ dieses Fenster und starte „Wiederherstellen“ in seinem Ordner neu.',
    );
    // Outside the window the sentences stay as they are.
    expect(t.program.ownPc).toContain('in diesem Browser');
    expect(t.program.notAnswering).toContain('Textfenster');
  });

  it('the window variants hold exactly the sentences that name a text window, and name none themselves wrongly', () => {
    expect(Object.keys(t.program.errorsWindow).sort()).toEqual(['gdrive_signin_failed', 'internal_error', 'network', 'signin_failed']);
    expect(Object.keys(t.program.restore.failedWhyWindow).sort()).toEqual(['killed', 'locked', 'other', 'upload_limit']);
    for (const [key, text] of Object.entries(t.program.errorsWindow)) {
      expect(t.program.errors[key as keyof typeof t.program.errors], key).not.toBe(text);
      expect(text, key).not.toMatch(/Im Textfenster des Programms|Textfenster noch|sein Textfenster noch/);
    }
    for (const text of Object.values(t.program.restore.failedWhyWindow)) expect(text).not.toContain('Im Textfenster des Programms');
  });

  it('nav.menu is gone', () => {
    expect(Object.keys(t.nav)).not.toContain('menu');
    expect(textsOf(t.nav)).not.toContain('Menü');
    expect(t.nav.label).toBe('Hauptmenü');
  });
});

describe('the steps of a sign-in', () => {
  it('carry no number of their own: the list on the page counts them', () => {
    const steps = [
      t.oneDrive.step1, t.oneDrive.step2, t.oneDrive.step3,
      t.googleDrive.step1, t.googleDrive.step2, t.googleDrive.step3,
      t.program.gdriveStep3,
    ];
    for (const step of steps) expect(step).not.toMatch(/^\d/);
  });
});

describe('the sentences of the state and of the notifications (Etappe 6)', () => {
  /** Every NotifyFailureCode once: the type checker refuses a missing or an unknown one. */
  const FAILURE_CODES: Record<NotifyFailureCode, true> = {
    mail_address_unknown: true, mail_unreachable: true, mail_timeout: true, mail_tls_failed: true, mail_cert_untrusted: true,
    mail_cert_name: true, mail_cert_expired: true, mail_cert_changed: true, mail_no_starttls: true, mail_auth_unsupported: true,
    mail_auth_failed: true, mail_auth_required: true, mail_sender_refused: true, mail_recipient_refused: true, mail_refused: true,
    mail_busy: true, mail_protocol: true, ha_address_unknown: true, ha_unreachable: true, ha_timeout: true, ha_tls_failed: true,
    ha_cert_untrusted: true, ha_cert_name: true, ha_cert_expired: true, ha_cert_changed: true, ha_not_ha: true,
    ha_token_refused: true, ha_forbidden: true, ha_service_missing: true, ha_no_services: true, ha_error: true, expired: true,
    telegram_address_unknown: true, telegram_unreachable: true, telegram_timeout: true, telegram_tls_failed: true,
    telegram_token_refused: true, telegram_chat_not_found: true, telegram_blocked: true, telegram_busy: true, telegram_in_use: true,
    telegram_no_chats: true, telegram_error: true,
  push_address_unknown: true, push_unreachable: true, push_timeout: true, push_tls_failed: true, push_token_refused: true, push_not_found: true,
  push_busy: true, push_error: true,
  };
  const codes = Object.keys(FAILURE_CODES) as NotifyFailureCode[];
  const FACTS = {
    host: 'mail.example.org', port: 587, from: 'backup@example.org', to: 'ich@example.org', address: 'https://ha.example.org:8123',
    service: 'mobile_app_handy', sha256: 'AB:CD:EF',
  };
  const NOTIFY_ERROR_CODES = [
    'notify_host_missing', 'notify_port_invalid', 'notify_address_invalid', 'notify_password_in_clear', 'notify_password_missing',
    'notify_ha_address_invalid', 'notify_service_missing', 'notify_line_break', 'notify_demo_local_only', 'notify_test_running',
    'notify_telegram_token_invalid', 'notify_telegram_chat_invalid', 'notify_demo_no_telegram',
    'notify_push_address_invalid', 'notify_push_topic_invalid', 'notify_push_token_invalid', 'notify_push_webhook_invalid', 'ping_address_invalid',
  ] as const satisfies readonly ApiErrorCode[];
  const failureAnswers = Object.entries(t.settings.notify.answers.failures).map(([, answer]) => answer(FACTS));
  /** Every new sentence of this stage, with the answers worked out from real facts. */
  const newTexts = [
    ...textsOf([
      t.overview.health.waiting, t.overview.health.error,
      t.overview.reasons.targetUnreachable, t.overview.reasons.targetRefusedAuth, t.overview.reasons.targetRefusedS3,
      t.overview.reasons.targetHostKey, t.overview.reasons.neverBackedUp, t.overview.reasons.almostFull,
      t.overview.reasons.sourceMissing, t.overview.reasons.unreadableItem, t.overview.reasons.pairWarning,
      t.overview.reasons.runWarning, t.overview.reasons.notifyFailingEmail, t.overview.reasons.notifyFailingHa,
      t.overview.reasons.notifyFailingOver, t.settings.bands.channel,
      t.overview.reasons.noTargetItem, t.overview.reasons.more, t.overview.reasons.less, t.overview.neverRow, t.overview.warningRow,
      t.log.kinds.notify, t.notifyFailureShort, t.settings.notify,
      ...NOTIFY_ERROR_CODES.map((code) => t.errors.codes[code]),
    ]),
    t.log.steps.notifyNotDelivered('email', 'die Anmeldung wurde abgelehnt', 'Backup auf unraid: Testnachricht'),
    t.log.steps.notifyNotDelivered('telegram', 'Telegram antwortet nicht', 'Backup auf unraid: Testnachricht'),
    ...failureAnswers,
  ];

  it('the new sentences have no forbidden word', () => {
    expect(newTexts.length).toBeGreaterThan(100);
    expect(newTexts.filter((text) => forbiddenWordsIn(text).length > 0)).toEqual([]);
    // Nor a word of the plan's longer list, but for „Token" (next test) and the names the providers give.
    const more = ['Remote', 'OAuth', 'Bucket', 'Lock', 'Restore', 'Dump'];
    const wordsIn = (text: string) => more.filter((word) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu').test(text));
    expect(newTexts.filter((text) => wordsIn(text).length > 0)).toEqual([]);
  });

  it('Token stands only in the two hints to an access key: of Home Assistant and of the Telegram bot', () => {
    const token = /(?<![\p{L}\p{N}])Token(?![\p{L}\p{N}])/iu;
    const all = [...textsOf(t), ...failureAnswers];
    expect(all.filter((text) => token.test(text))).toEqual([t.settings.notify.haDialog.tokenHint, t.settings.notify.telegramDialog.tokenHint]);
    // Home Assistant names it so itself: the hint quotes its words.
    expect(t.settings.notify.haDialog.tokenHint).toContain('Langlebige Zugangs-Token');
    expect(t.settings.notify.haDialog.token).toBe('Zugangsschlüssel');
    // So does @BotFather, who hands out the key of a bot: the hint quotes his word, the app says „Zugangsschlüssel".
    expect(t.settings.notify.telegramDialog.tokenHint).toContain('bei ihm heißt er „token“');
    expect(t.settings.notify.telegramDialog.token).toBe('Zugangsschlüssel');
    expect(t.notifyFailureShort.telegram_token_refused).toBe('Telegram lehnt den Zugangsschlüssel ab');
  });

  it('the dialog of Telegram links nowhere: no address stands in its texts', () => {
    const texts = [
      ...textsOf([t.settings.notify.telegram, t.settings.notify.telegramDialog]),
      ...Object.entries(t.settings.notify.answers.failures).filter(([code]) => code.startsWith('telegram_')).map(([, answer]) => answer(FACTS)),
    ];
    expect(texts.length).toBeGreaterThan(20);
    expect(texts.filter((text) => /https?:\/\/|www\./iu.test(text))).toEqual([]);
    // The one host the app talks to is named where the server cannot find it, and nowhere as a link.
    expect(texts.filter((text) => text.includes('telegram.org'))).toEqual(['Der Server findet api.telegram.org nicht. Prüf, ob er gerade ins Internet kommt.']);
  });

  it('every NotifyFailureCode has a short form and an answer', () => {
    expect(codes).toHaveLength(51);
    const answers: Record<string, (f: typeof FACTS) => string> = t.settings.notify.answers.failures;
    for (const code of codes) {
      expect(t.notifyFailureShort[code], code).toMatch(/^\S.*[^.]$/u);
      // 'expired' comes only from the outbox at a start, never from a test: it has no answer.
      if (code === 'expired') expect(answers[code], code).toBeUndefined();
      else expect(answers[code]?.(FACTS), code).toMatch(/\.$|AB:CD:EF$/u);
    }
    expect(Object.keys(t.notifyFailureShort).sort()).toEqual([...codes].sort());
    expect(Object.keys(answers).sort()).toEqual(codes.filter((code) => code !== 'expired').sort());
    // The two that offer „Diesem Zertifikat vertrauen" name the fingerprint.
    expect(answers.mail_cert_untrusted?.(FACTS)).toContain('Fingerabdruck: AB:CD:EF');
    expect(answers.ha_cert_changed?.(FACTS)).toContain('https://ha.example.org:8123');
  });

  it('says the words of the design for the heading, the helpers and the log', () => {
    expect(t.overview.health.waiting).toBe('Noch nicht alles gesichert');
    expect(t.overview.health.error).toBe('Fehler');
    expect([sinceDay(0), sinceDay(1), sinceDay(5)]).toEqual(['seit heute', 'seit gestern', 'seit 5 Tagen']);
    expect([dueDay(0), dueDay(1), dueDay(5)]).toEqual(['heute', 'gestern', 'vor 5 Tagen']);
    expect(t.overview.reasons.usbMissing('Platte', 0)).toBe(
      'Die USB-Platte ‚Platte‘ fehlt seit heute. Die Backups dorthin holt die App nach, sobald sie wieder angesteckt ist.',
    );
    expect(t.overview.reasons.usbMissing('Platte', 3)).toContain('fehlt seit 3 Tagen.');
    expect([t.overview.reasons.more(1), t.overview.reasons.more(4)]).toEqual(['und 1 weiterer', 'und 4 weitere']);
    expect(t.log.kinds.notify).toBe('Benachrichtigung');
    expect(t.log.steps.notifyNotDelivered('ha', 'Home Assistant antwortet nicht', 'Backup auf unraid: Fehler')).toBe(
      'Eine Benachrichtigung an Home Assistant ließ sich nicht zustellen: Home Assistant antwortet nicht. Betreff: Backup auf unraid: Fehler',
    );
  });
});

describe('the sentences of Notfall und Pflege (Etappe 7)', () => {
  const ALSO_FORBIDDEN = ['Token', 'OAuth', 'Remote', 'Lock', 'Restore', 'Dump', 'Bucket'];
  const wordsIn = (text: string): string[] =>
    ALSO_FORBIDDEN.filter((word) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu').test(text));
  const NEW_CODES: ApiErrorCode[] = [
    'connect_wrong_secret', 'connect_no_backup', 'connect_no_settings', 'connect_settings_newer', 'connect_settings_damaged',
    'connect_key_wrong', 'connect_expired', 'connect_not_allowed', 'check_held', 'check_deferred', 'target_taken_over',
    'not_taken_over', 'nothing_to_ack', 'clean_up_damaged',
  ];
  const r = t.overview.reasons;
  const s = t.log.steps;
  const targets = t.settings.targets;
  const texts = (): string[] => [
    ...textsOf(t.connect), ...textsOf(t.help), ...textsOf(t.errors.connectSettingsNewer), ...textsOf(t.settings.key.appSettingsShared),
    ...textsOf([r.checkFailed, r.targetTakenOver, r.otherWriter, r.pruneFailing, r.appSettingsFailing, r.checkOverdue]),
    ...textsOf([s.checked, s.check_retried, s.check_damaged, s.check_incomplete, s.check_paused, s.check_deferred,
      s.check_states_missing, s.app_settings_saved, s.app_settings_failed, s.target_taken_over, s.target_taken_back,
      s.connected_without, s.emergency_key_added, s.prune_held_damaged]),
    ...textsOf([targets.appSettingsLine, targets.appSettingsNever, targets.check, targets.otherWriterLine, targets.otherWriterAck,
      targets.takenOver, targets.takeBack]),
    ...textsOf([t.overview.checking, t.overview.checkingTitle, t.overview.cleaningUp.since, t.log.kinds.check, t.log.kinds.connect]),
    ...NEW_CODES.map((code) => errorText(code)),
  ];

  it('no forbidden word in t.connect, t.help, the new reasons and steps', () => {
    const all = texts();
    expect(all.length).toBeGreaterThan(100);
    expect(all.filter((text) => [...forbiddenWordsIn(text), ...wordsIn(text)].length > 0)).toEqual([]);
    // No address but 127.0.0.1, no person, no path of a computer.
    expect(all.filter((text) => /\b\d{1,3}(?:\.\d{1,3}){3}\b/u.test(text.replaceAll('127.0.0.1', '')))).toEqual([]);
    expect(all.filter((text) => /[A-Z]:\\|\/mnt\/user\/[A-Za-z]|@/u.test(text))).toEqual([]);
  });

  it('gives each new code of the server its own sentence', () => {
    const general = errorText('internal_error');
    const said = NEW_CODES.map((code) => errorText(code));
    for (const [i, text] of said.entries()) expect(text, NEW_CODES[i]).not.toBe(general);
    expect(new Set(said).size).toBe(NEW_CODES.length);
    expect(t.errors.connectSettingsNewer('1.4.0')).toBe(
      'Diese Einstellungen stammen von einer neueren Version der App (1.4.0). Aktualisiere die App auf diesem Server und versuch es dann noch einmal.',
    );
  });

  it('foundCounts says 1 Ordner, 1 Container, 1 VM, 1 Ziel in the singular', () => {
    expect(t.connect.foundCounts(1, 1, 1, 1)).toBe('1 Ordner, 1 Container, 1 VM, 1 Ziel.');
    expect(t.connect.foundCounts(12, 3, 2, 4)).toBe('12 Ordner, 3 Container, 2 VMs, 4 Ziele.');
  });

  it('the sheet for an emergency has the nine steps and the sentence for a lost server', () => {
    expect(t.help.emergencySheet.steps).toHaveLength(9);
    expect(t.help.emergencySheet.title).toBe('Im Notfall');
  });
});

describe('the sentences of the closing delivery (Etappe 8)', () => {
  const ALSO_FORBIDDEN = ['Token', 'OAuth', 'Remote', 'Lock', 'Restore', 'Dump', 'Bucket'];
  const wordsIn = (text: string): string[] =>
    ALSO_FORBIDDEN.filter((word) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu').test(text));
  const NEW_CODES: ApiErrorCode[] = [
    'access_other_target', 'emergency_key_present', 'emergency_key_wrong', 'emergency_key_unproven', 'program_space_short',
  ];
  const restore = t.program.restore;
  /** Every new or changed sentence of this delivery, the functions with the samples of textsOf. */
  const texts = (): string[] => [
    ...textsOf([t.settings.targets.access, t.settings.key.putBack]),
    ...textsOf([restore.containerDone, restore.vmDone, restore.diskSize, restore.diskNoDownload, restore.spaceShort, restore.noFolders]),
    ...textsOf([t.remoteForm.passwordNoteSaved, t.overview.reasons.targetRefusedAuth, t.overview.reasons.targetRefusedS3]),
    ...[...NEW_CODES, 'emergency_key_missing' as const].map((code) => errorText(code)),
  ];

  it('no forbidden word in t.settings.targets.access, t.settings.key.putBack and the new sentences of t.program.restore', () => {
    const all = texts();
    expect(all.length).toBeGreaterThan(30);
    expect(all.filter((text) => [...forbiddenWordsIn(text), ...wordsIn(text)].length > 0)).toEqual([]);
    // No address, no person, no path of a computer, no plain quotation mark.
    expect(all.filter((text) => /\b\d{1,3}(?:\.\d{1,3}){3}\b|[A-Z]:\\|\/mnt\/|@|"/u.test(text))).toEqual([]);
  });

  it('gives each new code of the server its own sentence', () => {
    const said = NEW_CODES.map((code) => errorText(code));
    for (const [i, text] of said.entries()) expect(text, NEW_CODES[i]).not.toBe(t.errors.fallback);
    expect(new Set(said).size).toBe(NEW_CODES.length);
  });

  it('putBackDone says 1 Ziel and n Zielen, adds 1 Ziel war / n Ziele waren gerade nicht erreichbar, and for 0 the three sentences of B9', () => {
    const done = t.settings.key.putBack.putBackDone;
    const head = 'Der Notfallschlüssel ist wieder auf dem Server.';
    expect(done(1, 0)).toBe(`${head} Die App hat ihn an 1 Ziel geprüft.`);
    expect(done(3, 0)).toBe(`${head} Die App hat ihn an 3 Zielen geprüft.`);
    expect(done(1, 1)).toBe(`${head} Die App hat ihn an 1 Ziel geprüft. 1 Ziel war gerade nicht erreichbar.`);
    expect(done(2, 1)).toBe(`${head} Die App hat ihn an 2 Zielen geprüft. 1 Ziel war gerade nicht erreichbar.`);
    expect(done(1, 2)).toBe(`${head} Die App hat ihn an 1 Ziel geprüft. 2 Ziele waren gerade nicht erreichbar.`);
    expect(done(4, 3)).toBe(`${head} Die App hat ihn an 4 Zielen geprüft. 3 Ziele waren gerade nicht erreichbar.`);
    const none = `${head} Du hast noch kein Ziel, an dem die App ihn prüfen konnte. Vergleich den Schlüssel unten Zeichen für Zeichen mit deinem Ausdruck.`;
    expect(done(0, 0)).toBe(none);
    // With nothing proven no addition: a target out of reach would have refused the put-back (emergency_key_unproven).
    expect(done(0, 2)).toBe(none);
  });

  // Design 2.8, 4.4, 5.7 and N1 word for word; „…“ as the neighbouring lines write them.
  it.each([
    ['t.settings.targets.access.button', t.settings.targets.access.button, 'Zugang ändern'],
    ['t.settings.targets.access.title', t.settings.targets.access.title('Storage Box'), 'Zugang zu Storage Box ändern'],
    ['t.settings.targets.access.intro', t.settings.targets.access.intro, 'Hier trägst du neue Zugangsdaten ein, zum Beispiel nachdem du das Passwort beim Anbieter geändert hast. Die App prüft zuerst, ob sie damit genau dieses Backup öffnet. Erst dann ersetzt sie die alten Zugangsdaten. Haken, Zeitplan, Aufbewahrung und alle Stände bleiben.'],
    ['t.settings.targets.access.keyNote', t.settings.targets.access.keyNote, 'Die App meldet sich hier mit einem Schlüssel an. Fehlt er auf dem Server, legt sie ihn mit dem neuen Passwort wieder dort ab.'],
    ['t.settings.targets.access.s3Note', t.settings.targets.access.s3Note, 'Der Zugangsschlüssel steht nicht in deiner Notfalldatei. Heb ihn selbst gut auf.'],
    ['t.settings.targets.access.submit', t.settings.targets.access.submit, 'Prüfen und speichern'],
    ['t.settings.targets.access.busy', t.settings.targets.access.busy, 'Die App prüft den neuen Zugang …'],
    ['t.settings.targets.access.done', t.settings.targets.access.done, 'Der neue Zugang ist gespeichert. Die App öffnet damit dasselbe Backup wie vorher.'],
    ['t.settings.targets.access.doneUser', t.settings.targets.access.doneUser, 'Der Benutzername steht auch in deiner Notfalldatei. Lade sie unter „Notfallschlüssel anzeigen“ neu herunter, damit sie stimmt.'],
    ['t.settings.targets.access.keyFallback', t.settings.targets.access.keyFallback, 'Den Schlüssel konnte die App nicht auf dem Server ablegen. Sie meldet sich jetzt mit dem Passwort an.'],
    ['t.errors.codes.access_other_target', t.errors.codes.access_other_target, 'Mit diesem Zugang findet die App nicht das Backup, das zu diesem Ziel gehört. Prüf, ob es das richtige Konto ist. Geändert wurde nichts.'],
    ['t.remoteForm.passwordNoteSaved', t.remoteForm.passwordNoteSaved, 'Die App speichert das Passwort des Unterkontos und meldet sich damit an. Schreib es dir trotzdem auf: Um ohne diesen Server an deine Backups zu kommen, brauchst du es wieder. Setzt du es in der Hetzner-Konsole neu, trag es danach unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.'],
    ['t.overview.reasons.targetRefusedAuth', t.overview.reasons.targetRefusedAuth('Hetzner'), 'Hetzner lehnt die Anmeldung der App ab. Backups dorthin schlagen fehl, bis die Zugangsdaten wieder stimmen. Neue trägst du unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.'],
    ['t.overview.reasons.targetRefusedS3', t.overview.reasons.targetRefusedS3('Wasabi'), 'Der Anbieter von Wasabi lehnt den Zugangsschlüssel ab. Backups dorthin schlagen fehl, bis er diesen Speicherbereich wieder lesen und schreiben darf. Einen neuen Zugangsschlüssel trägst du unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.'],
    ['t.settings.key.putBack.button', t.settings.key.putBack.button, 'Schlüssel vom Ausdruck zurücklegen'],
    ['t.settings.key.putBack.intro', t.settings.key.putBack.intro, 'Tipp den Notfallschlüssel von deinem Ausdruck ab. Die App prüft ihn an deinen Zielen und legt ihn erst zurück, wenn er dort passt. Dein Ausdruck bleibt gültig.'],
    ['t.settings.key.putBack.keyLabel', t.settings.key.putBack.keyLabel, 'Notfallschlüssel'],
    ['t.settings.key.putBack.keyHint', t.settings.key.putBack.keyHint, 'Bindestriche und Leerzeichen sind egal.'],
    ['t.settings.key.putBack.passwordLabel', t.settings.key.putBack.passwordLabel, 'Passwort deines Kontos'],
    ['t.settings.key.putBack.submit', t.settings.key.putBack.submit, 'Prüfen und zurücklegen'],
    ['t.settings.key.putBack.busy', t.settings.key.putBack.busy, 'Die App prüft den Schlüssel an deinen Zielen …'],
    ['t.settings.key.putBack.keyMissing', t.settings.key.putBack.keyMissing, 'Tipp deinen Notfallschlüssel ein.'],
    ['t.errors.codes.emergency_key_wrong', t.errors.codes.emergency_key_wrong, 'Dieser Schlüssel öffnet deine Backups nicht. Prüf, ob du dich vertippt hast. Es wurde nichts gespeichert.'],
    ['t.errors.codes.emergency_key_unproven', t.errors.codes.emergency_key_unproven, 'Gerade ist keines deiner Ziele erreichbar, an dem die App den Schlüssel prüfen kann. Es wurde nichts gespeichert. Versuch es, sobald ein Ziel wieder erreichbar ist.'],
    ['t.errors.codes.emergency_key_present', t.errors.codes.emergency_key_present, 'Der Notfallschlüssel ist schon auf dem Server. Lade die Seite neu.'],
    ['t.errors.codes.emergency_key_missing', t.errors.codes.emergency_key_missing, 'Der Notfallschlüssel fehlt auf dem Server. Deine Backups laufen weiter und lassen sich mit dem Backup-Passwort öffnen. Unter „Einstellungen“ mit „Notfallschlüssel anzeigen“ legst du ihn vom Ausdruck zurück.'],
    ['t.program.restore.containerDone', t.program.restore.containerDone, 'Die Dateien des Containers liegen jetzt in diesem Ordner. In Docker läuft dadurch nichts. Um ihn auf einem Unraid-Server wieder einzurichten, kopierst du die Ordner dorthin zurück und legst den Container mit der Vorlage aus „Beschreibung und Vorlage“ neu an.'],
    ['t.program.restore.vmDone', t.program.restore.vmDone, 'Die Dateien der VM liegen jetzt in diesem Ordner. Als VM läuft dadurch nichts. Um sie auf einem Unraid-Server wieder einzurichten, kopierst du die Plattendateien dorthin und legst die VM mit ihrer Beschreibung neu an. NVRAM und TPM-Zustand brauchst du nur, wenn die VM mit UEFI oder TPM startete.'],
    ['t.program.restore.diskSize', t.program.restore.diskSize('100 GB'), 'Diese Plattendatei ist 100 GB groß, so groß wie die Platte der VM. Das Programm prüft vorher, ob genug Platz frei ist.'],
    ['t.program.restore.diskNoDownload', t.program.restore.diskNoDownload, 'Eine Plattendatei lässt sich nicht herunterladen, nur in einen Ordner holen.'],
    ['t.program.restore.spaceShort', t.program.restore.spaceShort('100 GB', '12,5 GB'), 'Auf diesem Laufwerk ist nicht genug Platz: Die Datei braucht 100 GB, frei sind 12,5 GB. Wähle ein anderes Laufwerk.'],
    ['t.program.restore.noFolders', t.program.restore.noFolders, 'In diesem Ziel liegt kein Stand eines Ordners, eines Containers oder einer VM. Das Programm zeigt, was die App dorthin gesichert hat; ein erstes Hochladen, das nie fertig wurde, hinterlässt keinen Stand. Mit „Anderes Ziel öffnen“ öffnest du ein anderes Ziel.'],
    ['t.errors.codes.program_space_short', t.errors.codes.program_space_short, 'Auf diesem Laufwerk ist nicht genug Platz. Wähle ein anderes Laufwerk.'],
  ])('pins %s word for word', (_name, text, expected) => {
    expect(text).toBe(expected);
  });
});

describe('the sentences of „Einfacher einrichten“ (Etappe 9)', () => {
  it('the bulk sentences in plural and singular, shortened from five names', () => {
    expect(t.bulk.holds('Lokale Platte', ['Nextcloud', 'Plex'])).toBe('Für das Backup nach Lokale Platte hält die App diese Container kurz an und startet sie danach wieder: Nextcloud und Plex.');
    expect(t.bulk.holds('Lokale Platte', ['Nextcloud'])).toBe('Für das Backup nach Lokale Platte hält die App diesen Container kurz an und startet ihn danach wieder: Nextcloud.');
    expect(t.bulk.holdsWith(['MariaDB'])).toBe('Mit angehalten, weil ein anderer ihn braucht: MariaDB.');
    expect(t.bulk.holdsWith(['MariaDB', 'Redis'])).toBe('Mit angehalten, weil ein anderer sie braucht: MariaDB und Redis.');
    expect(t.bulk.holdsWithOnly('Lokale Platte', ['MariaDB'])).toBe('Für das Backup nach Lokale Platte hält die App auch diesen Container an, weil ein anderer ihn braucht: MariaDB.');
    expect(t.bulk.holdsWithOnly('Lokale Platte', ['MariaDB', 'Redis'])).toBe('Für das Backup nach Lokale Platte hält die App auch diese Container an, weil ein anderer sie braucht: MariaDB und Redis.');
    expect(t.bulk.shutdowns('Lokale Platte', ['Windows 11'])).toBe('Für das Backup nach Lokale Platte fährt die App diese VM herunter und startet sie danach wieder: Windows 11.');
    expect(t.bulk.shutdowns('Lokale Platte', ['Windows 11', 'Ubuntu Server'])).toBe('Für das Backup nach Lokale Platte fährt die App diese VMs herunter und startet sie danach wieder: Windows 11 und Ubuntu Server.');
    expect(t.bulk.folderUpload(['Dokumente', 'Fotos', 'A', 'B', 'C'], 'Storage Box', '320 GB', '10 Mbit/s', 'etwa 3 Tage', false))
      .toBe('Das erste Backup lädt Dokumente, Fotos und 3 weitere zu Storage Box hoch, zusammen 320 GB. Bei höchstens 10 Mbit/s dauert das etwa 3 Tage am Stück. Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.');
    expect(t.bulk.folderUpload(['Fotos'], 'Storage Box', '12 GB', '10 Mbit/s', 'etwa 3 Stunden', true))
      .toBe('Das erste Backup lädt Fotos (12 GB) zu Storage Box hoch. Bei etwa 10 Mbit/s dauert das etwa 3 Stunden am Stück. Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.');
    expect(t.bulk.folderUploadNoTime(['Fotos'], 'Storage Box'))
      .toBe('Das erste Backup lädt Fotos zu Storage Box hoch. Wie lange es dauert, hängt an deiner Leitung. Andere Backups laufen in der Zeit trotzdem: Das Hochladen hält für sie an und geht danach weiter.');
    expect(t.bulk.firstCopies('Storage Box', ['Nextcloud'])).toBe('Die erste Kopie nach Storage Box lädt Nextcloud einmal ganz hoch. Nextcloud läuft dabei weiter.');
    expect(t.bulk.firstCopies('Storage Box', ['Nextcloud', 'Plex'])).toBe('Die erste Kopie nach Storage Box lädt Nextcloud und Plex einmal ganz hoch. Sie laufen dabei weiter.');
    expect(t.bulk.dropped('USB-Platte', ['Fotos'])).toBe('USB-Platte fällt weg bei: Fotos. Die Stände bleiben dort, und du kannst sie weiter zurückholen. Die App entfernt dort keine alten Stände mehr.');
    expect(t.bulk.dropped('USB-Platte', ['Fotos', 'Musik'])).toBe('USB-Platte fällt weg bei: Fotos und Musik. Ihre Stände bleiben dort, und du kannst sie weiter zurückholen. Die App entfernt dort keine alten Stände mehr.');
    expect(t.bulk.skipped([{ name: 'Sonarr', reason: 'docker_unreachable' }])).toBe('Nicht geändert: Sonarr (Docker antwortet gerade nicht).');
    expect(t.bulk.skipped([{ name: 'Sonarr', reason: 'docker_unreachable' }, { name: 'Plex', reason: 'not_found' }]))
      .toBe('Nicht geändert: Sonarr (Docker antwortet gerade nicht) und Plex (gibt es nicht mehr).');
    expect(t.bulk.count(1, 'vms')).toBe('1 VM'); expect(t.bulk.count(2, 'vms')).toBe('2 VMs'); expect(t.bulk.count(3, 'docker')).toBe('3 Container');
    expect(t.bulk.count(12, 'folders')).toBe('12 Ordner');
    expect(t.bulk.doneAll(1)).toBe('1 Eintrag geändert.'); expect(t.bulk.doneAll(7)).toBe('7 Einträge geändert.');
  });

  it('four names stay in full, five are shortened to two and the rest', () => {
    expect(t.bulk.holds('X', ['A', 'B', 'C', 'D'])).toContain(': A, B, C und D.');
    expect(t.bulk.holds('X', ['A', 'B', 'C', 'D', 'E'])).toContain(': A, B und 3 weitere.');
    expect(t.bulk.holdsWith(['A', 'B', 'C', 'D', 'E', 'F'])).toBe('Mit angehalten, weil ein anderer sie braucht: A, B und 4 weitere.');
  });

  it('the lines of a kind on a card name the schedule and, apart from it, the numbers', () => {
    expect(t.settings.targets.kindSchedule('Docker', 'sonntags 04:00')).toBe('Zeitplan für Docker: sonntags 04:00');
    expect(t.settings.targets.kindKeeps('VMs', 4, 4, 6)).toBe('Aufbewahrung für VMs: 4 tägliche, 4 wöchentliche, 6 monatliche Stände');
    expect(t.settings.targets.keeps(7, 4, 12)).toBe('Aufbewahrung: 7 tägliche, 4 wöchentliche, 12 monatliche Stände');
    expect(t.settings.targets.own('täglich 05:00')).toBe('Zeitplan: täglich 05:00');
    expect(t.settings.targets.followsOverall('täglich 03:00')).toBe('Zeitplan wie Gesamtzeitplan: täglich 03:00');
  });

  it('nextBackupWithAreas names the kinds in brackets', () => {
    expect(t.overview.nextBackupWithAreas('heute 04:00', 'Lokale Platte', ['Docker'])).toBe('heute 04:00 · Lokale Platte (Docker)');
    expect(t.overview.nextBackupWithAreas('heute 04:00', 'Lokale Platte', ['Docker', 'VMs'])).toBe('heute 04:00 · Lokale Platte (Docker und VMs)');
  });

  it('no forbidden word in t.bulk, t.targetEntries, t.settings.when and the new sentences of t.googleAccess', () => {
    const { open, copy, copied, copyByHand, chooseFile, byHand, fileRead, fileNotGoogle, fileNoSecret, savedNext, stepsAgain } = t.googleAccess;
    const own = [t.bulk, t.targetEntries, t.settings.when, t.settings.targets.kindSchedule, t.settings.targets.kindKeeps, t.overview.nextBackupWithAreas,
      open, copy, copied, copyByHand, chooseFile, byHand, fileRead, fileNotGoogle, fileNoSecret, savedNext, stepsAgain,
      t.googleDrive.accessFirst, t.errors.codes.bulk_confirm];
    const texts = textsOf(own);
    expect(texts.length).toBeGreaterThan(60);
    expect(texts.filter((text) => forbiddenWordsIn(text).length > 0)).toEqual([]);
  });

  it('gdrive_client_not_found and gdrive_client_wrong_type point to step 2 in the app, not to section 12b', () => {
    expect(errorText('gdrive_client_not_found')).toContain('(Schritt 2, \u201eZugang anlegen\u201c)');
    expect(errorText('gdrive_client_wrong_type')).toContain('(Schritt 2, \u201eZugang anlegen\u201c)');
    expect(errorText('gdrive_client_wrong_type')).not.toContain('12b');
    expect(errorText('gdrive_client_not_found')).not.toContain('12b');
    // Sentences that name 12b for another reason stay.
    expect(errorText('gdrive_folder_twice')).toContain('Abschnitt 12b der Anleitung');
    expect(errorText('gdrive_other_account')).toContain('Abschnitt 12b der Anleitung');
  });

  it('the Google access sentences of the steps never say a word the card must not', () => {
    const own = [t.googleAccess.fileNotGoogle, t.googleAccess.fileNoSecret, t.googleAccess.savedNext];
    for (const text of own) {
      expect(text).not.toContain('12b');
      for (const phrase of ['Der Server', 'Platte', 'Freigabe', 'Microsoft', 'OneDrive']) expect(text).not.toContain(phrase);
    }
  });

  // Every new sentence, written out as it was ruled (lesson F52).
  it.each([
    // The three sentences he reads above the way to the Google access (stage 11, I1): the half sentence about a button
    // named a bit differently is part of account, which stands at every width; changes only under the sketch.
    ['t.googleWay.intro', t.googleWay.intro, 'Für Google Drive braucht die App einen eigenen Zugang bei Google. Du legst ihn einmal an, in vier Schritten, in etwa 5 Minuten.'],
    ['t.googleWay.account', t.googleWay.account, 'Melde dich bei Google mit dem Konto an, in dessen Google Drive die Backups sollen. Die Seiten von Google sind englisch; die Namen der Knöpfe stehen hier so, wie Google sie nennt. Heißt einer etwas anders, nimm den, der am besten passt.'],
    ['t.googleWay.changes', t.googleWay.changes, 'Google ändert seine Seiten ab und zu. Sieht eine anders aus als im Bild, such den Knopf mit demselben Namen.'],
    ['t.settings.when.kindsHeading', t.settings.when.kindsHeading, 'Eigens für Ordner, Docker oder VMs'],
    ['t.settings.when.kindsIntro', t.settings.when.kindsIntro, 'Was du hier nicht änderst, folgt dem Ziel oben.'],
    ['t.settings.when.titleSchedule', t.settings.when.titleSchedule('OneDrive'), 'OneDrive: Zeitplan'],
    ['t.settings.when.titleRetention', t.settings.when.titleRetention('OneDrive'), 'OneDrive: Aufbewahrung'],
    ['t.settings.when.wholeTarget', t.settings.when.wholeTarget, 'Für das ganze Ziel'],
    ['t.settings.when.sameAsTarget', t.settings.when.sameAsTarget, 'Wie das Ziel'],
    ['t.settings.when.ownKindSchedule', t.settings.when.ownKindSchedule, 'Eigener'],
    ['t.settings.when.ownKindRetention', t.settings.when.ownKindRetention, 'Eigene'],
    ['t.settings.when.kindWeekdayHint', t.settings.when.kindWeekdayHint('Docker', 'sonntags', 7, 'Sonntage'), 'Sichert Docker in diesem Ziel nur sonntags, heißt \u201e7 tägliche\u201c: die letzten 7 Sonntage.'],
    ['t.settings.when.kindEveryDaysHint', t.settings.when.kindEveryDaysHint('VMs', 3, 7), 'Sichert VMs in diesem Ziel nur alle 3 Tage, heißt \u201e7 tägliche\u201c: die letzten 7 Backups, also etwa 21 Tage.'],
    ['t.bulk.select', t.bulk.select, 'Mehrere auswählen'],
    ['t.bulk.selectAll', t.bulk.selectAll, 'Alle auswählen'],
    ['t.bulk.selected', t.bulk.selected(3), '3 ausgewählt'],
    ['t.bulk.pick', t.bulk.pick('Nextcloud'), 'Nextcloud auswählen'],
    ['t.bulk.on', t.bulk.on, 'Einschalten'],
    ['t.bulk.off', t.bulk.off, 'Ausschalten'],
    ['t.bulk.targets', t.bulk.targets, 'Ziele …'],
    ['t.bulk.done', t.bulk.done, 'Fertig'],
    ['t.bulk.targetsTitle', t.bulk.targetsTitle('12 Ordner'), 'Ziele für 12 Ordner'],
    ['t.bulk.onTitle', t.bulk.onTitle('5 Container'), '5 Container einschalten'],
    ['t.bulk.add', t.bulk.add, 'Diese Ziele dazunehmen'],
    ['t.bulk.remove', t.bulk.remove, 'Diese Ziele wegnehmen'],
    ['t.bulk.has', t.bulk.has(3, 3), 'hat schon: 3 von 3'],
    ['t.bulk.apply', t.bulk.apply, 'Übernehmen'],
    ['t.bulk.reasons.docker_unreachable', t.bulk.reasons.docker_unreachable, 'Docker antwortet gerade nicht'],
    ['t.bulk.reasons.libvirt_unreachable', t.bulk.reasons.libvirt_unreachable, 'die VM-Verwaltung antwortet gerade nicht'],
    ['t.bulk.reasons.not_found', t.bulk.reasons.not_found, 'gibt es nicht mehr'],
    ['t.bulk.reasons.no_target_left', t.bulk.reasons.no_target_left, 'hätte sonst kein Ziel mehr'],
    ['t.bulk.nothing', t.bulk.nothing, 'Es war schon alles so.'],
    ['t.bulk.working', t.bulk.working, 'Ein Backup läuft gerade. Was du eingeschaltet oder dazugenommen hast, gilt ab dem nächsten Backup. Was du ausgeschaltet hast, lässt schon das laufende aus, wenn es noch nicht dran war. Einen Ordner kann das laufende Backup noch einmal in ein Ziel sichern, das du ihm weggenommen hast.'],
    ['t.bulk.changedMeanwhile', t.bulk.changedMeanwhile, 'Inzwischen hat sich etwas geändert. Lies die Frage bitte noch einmal.'],
    ['t.bulk.notChanged', t.bulk.notChanged, 'Es wurde nichts geändert.'],
    ['t.bulk.outdated', t.bulk.outdated, 'Inzwischen hat sich etwas geändert, deshalb geht diese Auswahl so nicht mehr. Es wurde nichts geändert. Wähle bitte neu aus.'],
    ['t.settings.when.vmHint', t.settings.when.vmHint, 'Für ihr Backup fährt die App eine VM herunter. Sicherst du VMs hier öfter, kann das öfter geschehen.'],
    ['t.retentionFields.introDocker', t.retentionFields.introDocker, 'Von jedem Container bleiben bis zu so viele Stände erhalten. Die übrigen entfernt die App nach jedem Backup, das in Ordnung war. Von einem ausgeschalteten Container entfernt sie nichts.'],
    ['t.retentionFields.introVms', t.retentionFields.introVms, 'Von jeder VM bleiben bis zu so viele Stände erhalten. Die übrigen entfernt die App nach jedem Backup, das in Ordnung war. Von einer ausgeschalteten VM entfernt sie nichts.'],
    ['t.bulk.andMore', t.bulk.andMore('Dokumente, Fotos', 3), 'Dokumente, Fotos und 3 weitere'],
    ['t.targetEntries.title', t.targetEntries.title('Storage Box'), 'Was soll nach Storage Box?'],
    ['t.targetEntries.intro', t.targetEntries.intro, 'Hake an, was in dieses Ziel gesichert werden soll. Was schon dorthin geht, ist angehakt.'],
    ['t.targetEntries.all', t.targetEntries.all('Ordner', 12), 'Alle Ordner (12)'],
    ['t.targetEntries.single', t.targetEntries.single, 'einzeln'],
    ['t.targetEntries.off', t.targetEntries.off('Dokumente'), 'Dokumente (aus)'],
    ['t.targetEntries.offNote', t.targetEntries.offNote, 'Ausgeschaltete Container und VMs stehen hier nicht. Schaltest du einen neuen in der Übersicht ein, sind die Ziele schon angehakt, die alle eingeschalteten gemeinsam haben.'],
    ['t.targetEntries.later', t.targetEntries.later, 'Später'],
    ['errorCodeTexts.bulk_confirm', errorText('bulk_confirm'), 'Bitte bestätige zuerst, was sich ändert.'],
    ['t.googleAccess.open', t.googleAccess.open, 'Seite bei Google öffnen'],
    ['t.googleAccess.copy', t.googleAccess.copy, 'Kopieren'],
    ['t.googleAccess.copied', t.googleAccess.copied, 'Kopiert'],
    ['t.googleAccess.copyByHand', t.googleAccess.copyByHand, 'Markiere den Text und kopiere ihn mit Strg+C.'],
    ['t.googleAccess.chooseFile', t.googleAccess.chooseFile, 'Datei von Google wählen'],
    ['t.googleAccess.byHand', t.googleAccess.byHand, 'Stattdessen die zwei Werte von Hand eintragen'],
    ['t.googleAccess.fileRead', t.googleAccess.fileRead('123-abc.apps.googleusercontent.com'), 'Gelesen: 123-abc.apps.googleusercontent.com. Der Clientschlüssel ist dabei.'],
    ['t.googleAccess.fileNotGoogle', t.googleAccess.fileNotGoogle, 'Das ist nicht die Datei von Google. Wähle die Datei, die du in Schritt 2 mit \u201eDownload JSON\u201c bekommen hast. Sie heißt meist client_secret_\u2026.json.'],
    ['t.googleAccess.fileNoSecret', t.googleAccess.fileNoSecret, 'In dieser Datei fehlt der Clientschlüssel. Lade die Datei in Schritt 2 noch einmal herunter oder trag die zwei Werte von Hand ein.'],
    ['t.googleAccess.savedNext', t.googleAccess.savedNext, 'Jetzt kannst du dein Google Drive als Ziel anlegen: mit dem Knopf hier unten. Heb die Datei von Google bei deinem Notfallschlüssel auf.'],
    ['t.googleAccess.stepsAgain', t.googleAccess.stepsAgain, 'Die Schritte bei Google noch einmal zeigen'],
  ])('pins %s word for word', (_name, text, expected) => {
    expect(text).toBe(expected);
  });

  it('the sentences of stage 11 are there word for word (T8)', () => {
    expect(t.flow.goesTo('Ordner', 'Lokale Platte und Storage Box')).toBe('Ordner: gesichert nach Lokale Platte und Storage Box');
    expect(t.flow.state.error(null)).toBe('Fehler');
    expect(t.flow.state.warning('Ordner und Docker')).toBe('Warnung bei Ordner und Docker');
    expect(t.flow.running('Nextcloud', 64)).toBe('Nextcloud, 64 %');
    expect(t.flow.runningLine('Nextcloud', null)).toBe('läuft: Nextcloud');
    expect(t.flow.targetName('Lokale Platte', 'Lokaler Ordner', 'in Ordnung', '82 % voll, frei 340 GB von 1,9 TB'))
      .toBe('Lokale Platte, Lokaler Ordner: in Ordnung. 82 % voll, frei 340 GB von 1,9 TB');
    expect(t.space.full(82, '340 GB', '1,9 TB')).toBe('82 % voll, frei 340 GB von 1,9 TB');
    expect(t.weeks.field('So.', '13.12.', 'In Ordnung', true)).toBe('So., 13.12., heute: In Ordnung');
    expect(t.weeks.summary(25, ['22 in Ordnung', '2 mit Warnung', '1 ohne Backup'])).toBe('25 Tage: 22 in Ordnung, 2 mit Warnung, 1 ohne Backup.');
    expect(t.amount.alt('1,24 TB', 'Sonntag', '140 GB', 'Samstag', 'more')).toBe('Gesicherte Menge: 1,24 TB am Sonntag, 140 GB mehr als am Samstag.');
    expect(t.amount.alt('1,24 TB', 'Sonntag', '0 B', 'Samstag', 'same')).toBe('Gesicherte Menge: 1,24 TB am Sonntag, so viel wie am Samstag.');
    expect([t.settings.bands.targetsLine(1, 0), t.settings.bands.targetsLine(3, 1), t.settings.bands.targetsLine(3, 2)])
      .toEqual(['1 Ziel', '3 Ziele, 1 braucht dich', '3 Ziele, 2 brauchen dich']);
    expect(t.settings.bands.scheduleLine('täglich 03:00', false)).toBe('täglich 03:00 · verpasste Backups werden nicht nachgeholt');
    expect(t.settings.bands.accountLine('admin', '9.9.9')).toBe('Angemeldet als admin · Version 9.9.9');
    expect(t.settings.bands.accountLine(null, '9.9.9')).toBe('Version 9.9.9');
    expect(t.settings.table.cell('Docker', 'Lokale Platte', 'täglich 04:00')).toBe('Docker nach Lokale Platte: täglich 04:00');
    expect(t.timeline.item('morgen 03:00', 'Ordner', 'Lokale Platte und OneDrive')).toBe('morgen 03:00 Ordner → Lokale Platte und OneDrive');
    expect(t.timeline.next('16.12.', '03:00', 'Ordner', 'Lokale Platte'))
      .toBe('In den nächsten 24 Stunden ist kein Backup geplant. Das nächste: am 16.12. um 03:00, Ordner → Lokale Platte.');
    expect(t.googleWay.station(3, 'Drive einschalten', true)).toBe('3. Drive einschalten, erledigt');
    expect(t.googleWay.stepOf(2, 4)).toBe('Schritt 2 von 4');
    expect(t.common.moreAbout).toBe('Mehr dazu');
  });

  it('googleWay: four steps, the addresses of today, the copy values, every mark within the clicks (T6.3)', () => {
    expect(googleWay).toHaveLength(4);
    expect(googleWay.map((s) => s.url)).toEqual([
      'https://console.cloud.google.com/auth/overview/personal?hl=en', 'https://console.developers.google.com/auth/clients?hl=en',
      'https://console.cloud.google.com/apis/enableflow;apiid=drive.googleapis.com', null]);
    expect(googleWay.flatMap((s) => (s.copy === null ? [] : [s.copy]))).toEqual(['Backup Butler']);
    for (const step of googleWay) for (const mark of step.picture.marks) expect(mark.n).toBeLessThanOrEqual(step.clicks.length);
    expect(googleWay.map((s) => s.heading)).toEqual([
      'Ein Projekt anlegen', 'Den Zugang anlegen', 'Google Drive einschalten', 'Die Datei von Google hier wählen']);
  });

  it('googleWay: no step names what only the long way had (the dead end of publishing)', () => {
    expect(JSON.stringify(googleWay)).not.toMatch(/Publish app|In production|External|auth\/audience|auth\/branding|auth\/scopes|projectcreate/);
    expect(googleWay[0]!.url).toBe('https://console.cloud.google.com/auth/overview/personal?hl=en');
    expect(googleWay[1]!.clicks.join('\n')).toContain('TVs and Limited Input devices');
  });

  it('googleWay: the stations are those of t.googleWay.stations (P8)', () => {
    expect(googleWay.map((s) => s.station)).toEqual([...t.googleWay.stations]);
  });

  /** Every text of the steps of the guided page: heading, clicks, hint (not the values to copy). */
  const wayTexts = googleWay.flatMap((s) => [s.heading, ...s.clicks, ...(s.hint === null ? [] : [s.hint])]);

  it('googleWay: no forbidden word in any sentence of the steps (with or without the quoted names), none in a label', () => {
    const outside = wayTexts.map((text) => text.replace(/\u201e[^\u201c]*\u201c/g, ''));
    expect(outside.flatMap(forbiddenWordsIn)).toEqual([]);
    expect(wayTexts.filter((text) => forbiddenWordsIn(text).length > 0)).toEqual([]);
    expect(googleWay.flatMap((s) => s.picture.marks.map((m) => m.label)).flatMap(forbiddenWordsIn)).toEqual([]);
  });

  it('googleWay: nothing personal, addresses only at Google, every picture address starts with console.', () => {
    const text = [...wayTexts, ...googleWay.flatMap((s) => s.picture.marks.map((m) => m.label))].join('\n');
    expect(text).not.toMatch(/@\w|\/mnt\/|\b\d{1,3}(\.\d{1,3}){3}\b/);
    for (const step of googleWay) {
      if (step.url !== null) expect(step.url).toMatch(/^https:\/\/(console\.cloud\.google\.com|console\.developers\.google\.com)\//);
      if (step.picture.address !== null) expect(step.picture.address).toMatch(/^console\./);
    }
  });

  it('no forbidden word in the sentences of stage 11 (t.flow, t.weeks, t.amount, t.space, t.timeline, t.settings.bands, t.settings.table, t.settings.googleEntry, t.googleWay)', () => {
    const own = [t.flow, t.weeks, t.amount, t.space, t.timeline, t.settings.bands, t.settings.table, t.settings.googleEntry, t.googleWay, t.common.moreAbout];
    const texts = textsOf(own);
    expect(texts.length).toBeGreaterThan(100);
    expect(texts.filter((text) => forbiddenWordsIn(text).length > 0)).toEqual([]);
  });

  it('gdrive_client_wrong_type warns of the first client of step 1 and points to step 2', () => {
    const text = errorText('gdrive_client_wrong_type');
    expect(text).toContain('Schritt 1 (\u201eDesktop app\u201c)');
    expect(text).toContain('(Schritt 2, \u201eZugang anlegen\u201c)');
  });

  it('the way to the Google access is named as after stage 11 (P7)', () => {
    expect(errorText('gdrive_client_missing')).toContain('\u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c');
    expect(errorText('gdrive_client_not_found')).toContain('(Schritt 2, \u201eZugang anlegen\u201c)');
    expect(errorText('gdrive_client_refused')).toContain('\u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c');
    expect(textsOf(t).concat(Object.values(t.errors.codes)).join('\n')).not.toContain('\u201eGoogle-Zugang\u201c');
  });
});
