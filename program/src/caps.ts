// Upper bounds of the program that are no times (times stand in server/src/limits.ts; bounds shared with the app in
// server/src/restore/caps.ts).

/** Längstes Passwort, längster Pfad, längster Benutzername einer Eingabe. */
export const SECRET_LINE_MAX = 1024;
/** So viele Läufe hält das Programm im Speicher (Aufgabe 6c). */
export const RUNS_KEPT = 20;
export const STEPS_PER_RUN_MAX = 200;
/**
 * F2: höchstens so viele Zeichen haben alle --include- und --exclude-Argumente eines restic unter Windows zusammen
 * (Grenze der Befehlszeile 32 767; mit 25 497 Zeichen startete restic, mit 33 177 nicht).
 */
export const INCLUDE_CHARS_MAX_WIN32 = 24_000;
/**
 * So viele Einträge eines Stands hält die Prüfung der Namen vor dem Zurückholen (case-names.ts) auf Windows und macOS
 * höchstens im Speicher: gemessen 780 MiB und 5 s ohne Antwort des Servers je Million; einige Millionen beenden Node.
 * Darüber fällt der gewählte Eintrag (oder alles) mit `too_large` heraus.
 */
export const NARROW_ENTRIES_MAX = 1_000_000;
/** The emergency file is input from outside: at most this many host key lines, each at most KNOWN_HOST_LINE_CHARS_MAX long. */
export const KNOWN_HOSTS_LINES_MAX = 16;
export const KNOWN_HOST_LINE_CHARS_MAX = 2048;
/** The most bytes the deflated chunks of all states hold together in the program's memory; the state used longest ago goes first. */
export const PROGRAM_STATE_INDEX_BYTES_MAX = 128 * 1024 * 1024;
/**
 * How long the program trusts a successful check of the opened destination, in ms. A read that fails asks the destination
 * again at once (the reader's `recheck`), so a destination that went away is still told apart from an error of the program.
 */
export const PROGRAM_CHECK_FRESH_MS = 600_000;
