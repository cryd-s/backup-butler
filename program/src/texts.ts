import type { Lang } from './lang.ts';

// The lines of the program's text window (Node does not load web/src/strings.ts). The same rules as for the page:
// German with "du", nothing personal, German quotation marks only as escapes.

export const textsDe = {
  lang: 'de' as Lang,
  // Windows ends the program without a clean-up when the PC is shut down, restarted or logged off with it open: the
  // session folder stays until the next start. So the line asks to close it first.
  start: 'Dieses Fenster offen lassen, solange du zurückholst. Zum Beenden schließen, auch bevor du den PC herunterfährst oder neu startest.',
  address: (url: string, minutes: number) => `Falls sich der Browser nicht öffnet, öffne in den nächsten ${minutes} Minuten diese Adresse: ${url}`,
  connected: (url: string) =>
    `Die Seite ist verbunden. Hast du sie geschlossen, öffne ${url} im selben Browser. Hast du den Browser ganz geschlossen, starte das Programm neu.`,
  ended: 'Das Programm ist beendet. Du kannst dieses Fenster schließen.',
  noRestic: 'Das Programm findet sein Werkzeug zum Lesen der Backups nicht. Entpacke das ZIP noch einmal ganz und starte es von dort.',
  noPage: 'Das Programm findet seine Seite nicht. Entpacke das ZIP noch einmal ganz und starte es von dort.',
  leftovers: (n: number) =>
    n === 1
      ? '1 Ordner eines früheren Laufs ließ sich nicht entfernen (er gehört einem anderen Benutzer oder wird gerade benutzt). Das Programm lässt ihn liegen und versucht es beim nächsten Start wieder.'
      : `${n} Ordner früherer Läufe ließen sich nicht entfernen (sie gehören einem anderen Benutzer oder werden gerade benutzt). Das Programm lässt sie liegen und versucht es beim nächsten Start wieder.`,
  failed: (name: string) => `Das Programm ist mit einem Fehler beendet (${name}).`,
  error: (route: string, name: string) => `Fehler bei ${route}: ${name}`,
  /** A file access of a request that did not answer in time: the seconds and the route as registered, never a path. */
  fileTimeLimit: (seconds: number, route: string) => `Zeitgrenze: Dateizugriff nach ${seconds} s aufgegeben (${route})`,
  /** restic's limit struck: its subcommand, the seconds and the route, never a path or restic's words. */
  resticTimeLimit: (command: string, seconds: number | null, route: string) =>
    `Zeitgrenze: restic ${command}${seconds === null ? '' : ` nach ${seconds} s`} aufgegeben (${route})`,
  downloadFailed: (name: string) => `Herunterladen gescheitert: ${name}`,
  /** The free space at the chosen folder could not be read: a disk file comes without the check (Etappe 8, M4). Only the error's code, never a path. */
  spaceCheckSkipped: (code: string) => `Platzprüfung übersprungen: Der freie Platz ließ sich nicht lesen (${code}). Die Plattendatei wird ohne Prüfung geholt.`,
  /** A ZIP for Windows over its caps (Spec E7): what he can do, as the app's log says it. */
  downloadTooLarge:
    'Herunterladen gescheitert: F\u00fcr ein ZIP f\u00fcr Windows hat der Ordner zu viele Eintr\u00e4ge oder zu lange Wege. Lade Unterordner einzeln herunter, oder hol sie einzeln zur\u00fcck.',
  downloadEndedUnexpectedly: (name: string) => `Herunterladen unerwartet beendet: ${name}`,
  restoreEndedUnexpectedly: (name: string) => `Zurückholen unerwartet beendet: ${name}`,
  /** After PROGRAM_STOP_WAIT_MS the restore has still not ended; the program ends all the same. */
  restoreNotStopped:
    'Das Zurückholen hat nicht rechtzeitig angehalten. Das Programm endet trotzdem. Der neue Ordner kann unvollständig sein, und es kann noch kurz etwas hineingeschrieben werden.',
  /**
   * The page rclone shows in the owner's browser tab after the return from Microsoft (onedrive-signin.ts makes the
   * template). rclone shows it before it exchanges the code: it says "übergeben", never that it worked (F18: "Tab").
   */
  signInPage: {
    title: 'Wiederherstellen',
    ok: 'Microsoft hat die Anmeldung an das Programm übergeben. Schließ diesen Tab und geh zurück zur Seite des Programms; dort steht, ob alles geklappt hat.',
    failed: 'Die Anmeldung bei Microsoft wurde nicht abgeschlossen. Schließ diesen Tab und versuch es auf der Seite des Programms noch einmal.',
  },
  /** A failed sign-in: its kind only (an AuthorizeErrorKind, onedrive_no_drive with the numbers of the drives behind it, or drive_<kind>; F10), never rclone's or Microsoft's words. */
  signInFailed: (kind: string) => `Anmeldung bei Microsoft gescheitert (${kind})`,
  /**
   * A failed sign-in at Google (gdrive-signin.ts): its kind (a DeviceFlowErrorKind or internal_error), with Google's error
   * name after it when Google gave one, `<kind> (<name>)` (F11); never Google's words, a path, an id or the client id.
   */
  googleSignInFailed: (kind: string) => `Anmeldung bei Google gescheitert (${kind})`,
  /** The name of something that was thrown and is no Error (a line for a report to the developer). */
  notAnError: (type: string) => `kein Error-Objekt (${type})`,
  /** How long one read at the destination took (timed-restic.ts): the name of the call and the seconds, nothing else. */
  readAtDestination: (call: string, seconds: number, ok: boolean) =>
    `Lesen am Ziel (${call}): ${ok ? '' : 'nach '}${seconds.toFixed(1).replace('.', ',')} s${ok ? '' : ' gescheitert'}`,
};

/** Every sentence the program says, in one language: the shape of the German ones, which are the source. */
export type Texts = typeof textsDe;

// The English lines (stage 14): plain words, "you", the words of the app's glossary. Quotation marks and apostrophes as
// escapes, like the German ones.
export const textsEn: Texts = {
  lang: 'en',
  start: 'Keep this window open while you restore. Close it to quit, also before you shut down or restart your PC.',
  address: (url: string, minutes: number) => `If your browser does not open, open this address within the next ${minutes} minutes: ${url}`,
  connected: (url: string) =>
    `The page is connected. If you closed it, open ${url} in the same browser. If you closed the browser completely, start the restore program again.`,
  ended: 'The restore program has ended. You can close this window.',
  noRestic: 'The restore program cannot find its tool for reading backups. Unzip the ZIP completely again and start it from there.',
  noPage: 'The restore program cannot find its page. Unzip the ZIP completely again and start it from there.',
  leftovers: (n: number) =>
    n === 1
      ? '1 folder from an earlier run could not be removed (it belongs to another user or is in use). The restore program leaves it and tries again at the next start.'
      : `${n} folders from earlier runs could not be removed (they belong to another user or are in use). The restore program leaves them and tries again at the next start.`,
  failed: (name: string) => `The restore program ended with an error (${name}).`,
  error: (route: string, name: string) => `Error at ${route}: ${name}`,
  fileTimeLimit: (seconds: number, route: string) => `Time limit: gave up on file access after ${seconds} s (${route})`,
  resticTimeLimit: (command: string, seconds: number | null, route: string) =>
    `Time limit: gave up on restic ${command}${seconds === null ? '' : ` after ${seconds} s`} (${route})`,
  downloadFailed: (name: string) => `Download failed: ${name}`,
  spaceCheckSkipped: (code: string) => `Space check skipped: the free space could not be read (${code}). The disk file is fetched without the check.`,
  downloadTooLarge:
    'Download failed: For a ZIP for Windows the folder has too many items or paths that are too long. Download subfolders one by one, or restore them one by one.',
  downloadEndedUnexpectedly: (name: string) => `Download ended unexpectedly: ${name}`,
  restoreEndedUnexpectedly: (name: string) => `Restore ended unexpectedly: ${name}`,
  restoreNotStopped:
    'The restore did not stop in time. The restore program ends anyway. The new folder may be incomplete, and something may still be written into it for a moment.',
  signInPage: {
    title: 'Restore',
    ok: 'Microsoft has handed the sign-in over to the restore program. Close this tab and go back to the restore program\u2019s page; it says there whether everything worked.',
    failed: 'The sign-in with Microsoft was not completed. Close this tab and try again on the restore program\u2019s page.',
  },
  signInFailed: (kind: string) => `Sign-in with Microsoft failed (${kind})`,
  googleSignInFailed: (kind: string) => `Sign-in with Google failed (${kind})`,
  notAnError: (type: string) => `not an Error object (${type})`,
  readAtDestination: (call: string, seconds: number, ok: boolean) =>
    `Reading at the destination (${call}): ${ok ? '' : 'failed after '}${seconds.toFixed(1)} s`,
};

/** The sentences of one language. The caller reads the language once (main.ts, systemLang) and passes the result down. */
export function textsFor(lang: Lang): Texts {
  return lang === 'de' ? textsDe : textsEn;
}
