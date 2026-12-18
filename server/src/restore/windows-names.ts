// The rule for one name under Windows, shared by the app and the program for the PC. foldedKey, badName and
// pcFolderName came unchanged from program/src/case-names.ts (3b, F15; checked against the real NTFS), which passes
// them on; windowsName and numberedName give the name a file or folder carries in a ZIP for Windows (Spec E3).

/** Characters Windows takes in no name (F15). */
const WIN_BAD_CHAR = /[<>:"|?*\\\p{Cc}]/u;
const WIN_BAD_CHARS = /[<>:"|?*\\\p{Cc}]/gu;
/** Stems Windows keeps for its devices, also with an extension or spaces after them (F15). */
const RESERVED_STEMS = new Set([
  'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
  ...['COM', 'LPT'].flatMap((port) => [
    ...Array.from({ length: 10 }, (_, digit) => `${port}${digit}`), `${port}\u00b9`, `${port}\u00b2`, `${port}\u00b3`,
  ]),
]);
/** The form of a short name (8.3), which may name another file than the one it says. */
const SHORT_NAME = /^[^.]{1,6}~\d+(\.[^.]{0,3})?$/i;

/**
 * Der Schlüssel, unter dem zwei Namen auf `platform` zusammenfallen (F15): win32 Zeichen für Zeichen toUpperCase(), aber
 * nur, wenn das Ergebnis wieder ein Zeichen ist (so bleiben `straße` und `STRASSE` zwei Namen); sonst toLowerCase() des
 * Zeichens (Fix-Runde 1: NTFS nimmt die griechischen Buchstaben mit Iota subscriptum und ihre Großbuchstaben als einen
 * Namen, `ᾳ`/`ᾼ`, obwohl toUpperCase() aus beiden zwei Zeichen macht); darwin normalize('NFC').toLowerCase(); sonst null.
 */
export function foldedKey(name: string, platform: NodeJS.Platform): string | null {
  if (platform === 'win32') {
    return [...name].map((c) => {
      const upper = c.toUpperCase();
      return [...upper].length === 1 ? upper : c.toLowerCase();
    }).join('');
  }
  if (platform === 'darwin') return name.normalize('NFC').toLowerCase();
  return null;
}

/** The part of a name before its first dot, without spaces at its end. */
function stemOf(name: string): string {
  const dot = name.indexOf('.');
  return (dot === -1 ? name : name.slice(0, dot)).replace(/ +$/, '');
}

function reservedStem(name: string): boolean {
  return RESERVED_STEMS.has(stemOf(name).toUpperCase());
}

/**
 * win32 (F15): true für `< > : " | ? * \`, \p{Cc}, Punkt oder Leerzeichen am Ende; für einen reservierten Stamm (CON,
 * PRN, AUX, NUL, COM0–COM9, COM¹–COM³, LPT0–LPT9, LPT¹–LPT³, CONIN$, CONOUT$; `CON .txt` ist reserviert); für einen
 * Namen in der Form eines Kurznamens. Sonst false.
 */
export function badName(name: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return false;
  return WIN_BAD_CHAR.test(name) || /[. ]$/.test(name) || reservedStem(name) || SHORT_NAME.test(name);
}

/**
 * Der Name des neuen Ordners auf dem PC (F11): win32 jedes Zeichen, das Windows in keinem Namen nimmt, durch `_`;
 * Punkte und Leerzeichen am Ende je durch `_`; ein reservierter Stamm bekommt `_` angehängt (`CON` → `CON_`,
 * `con.txt` → `con_.txt`). Sonst unverändert.
 */
export function pcFolderName(name: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return name;
  let result = name.replace(WIN_BAD_CHARS, '_').replace(/[. ]+$/, (end) => '_'.repeat(end.length));
  if (reservedStem(result)) {
    const dot = result.indexOf('.');
    result = dot === -1 ? `${result}_` : `${result.slice(0, dot)}_${result.slice(dot)}`;
  }
  return result;
}

/** Die längste Länge eines Namens unter Windows, in UTF-16-Einheiten. */
export const WINDOWS_NAME_MAX = 255;
/**
 * So viele Codepoints am Anfang eines Namens nimmt das Kürzen nie weg: der Anfang des Namens bleibt. Dass das Kürzen
 * keinen reservierten Stamm und keine Form eines Kurznamens zurückbringt, sichert erst die Prüfung danach in
 * windowsName (`needsMark` nach `cutTo`).
 */
const CUT_KEEPS = 8;

/**
 * Leerzeichen jeder Art, die der Explorer beim Entpacken eines ZIP am Anfang oder am Ende eines Namens weglässt (Abschluss-
 * prüfung A1: U+0020 am Anfang; U+00A0, U+2000–U+200A, U+200B, U+3000, U+FEFF an beiden Enden), mit Absicht etwas weiter
 * gefasst: alles mit \p{White_Space}, dazu U+200B und U+FEFF.
 */
const BLANK_AT_START = /^[\p{White_Space}\u200b\ufeff]+/u;
/** Schritt 2 am Ende: Punkte und Leerzeichen jeder Art sind eine Klasse, so bleibt keins hinter dem anderen übrig. */
const DOT_OR_BLANK_AT_END = /[.\p{White_Space}\u200b\ufeff]+$/u;

/** Schritt 2 am Ende: jeder Punkt und jedes Leerzeichen jeder Art am Ende wird `_`. */
function harmlessEnd(name: string): string {
  return name.replace(DOT_OR_BLANK_AT_END, (end) => '_'.repeat(end.length));
}

/** Schritt 2: jedes Leerzeichen jeder Art am Anfang wird `_`, dann das Ende wie harmlessEnd. */
function harmlessEnds(name: string): string {
  return harmlessEnd(name.replace(BLANK_AT_START, (start) => '_'.repeat(start.length)));
}

/** Ob Schritt 3 greift: ein reservierter Stamm oder die Form eines Kurznamens. */
function needsMark(name: string): boolean {
  return reservedStem(name) || SHORT_NAME.test(name);
}

/** Schritt 3: `_` vor den ersten Punkt, ohne Punkt ans Ende. */
function mark(name: string): string {
  const dot = name.indexOf('.');
  return dot === -1 ? `${name}_` : `${name.slice(0, dot)}_${name.slice(dot)}`;
}

/** Der Teil vor dem letzten Punkt und der Rest ab ihm; ohne Punkt oder mit dem Punkt an erster Stelle der ganze Name. */
function atLastDot(name: string): [base: string, ext: string] {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? [name, ''] : [name.slice(0, dot), name.slice(dot)];
}

/**
 * Nimmt ganze Zeichen (Codepoints, nie ein halbes Ersatzpaar) vom Ende von `chars`, bis `excess` UTF-16-Einheiten weg
 * sind, aber nie die ersten CUT_KEEPS. Gibt zurück, wie viele Einheiten noch zu viel sind (0 oder weniger: keine).
 */
function dropFromEnd(chars: string[], excess: number): number {
  let left = excess;
  while (left > 0 && chars.length > CUT_KEEPS) left -= chars.pop()!.length;
  return left;
}

/**
 * Schritt 4: höchstens `max` UTF-16-Einheiten. Erst vom Teil vor dem letzten Punkt, reicht das nicht, vom Ende des
 * ganzen Namens; danach Schritt 2 noch einmal.
 */
function cutTo(name: string, max: number): string {
  if (name.length <= max) return name;
  const [base, ext] = atLastDot(name);
  const baseChars = [...base];
  const left = dropFromEnd(baseChars, name.length - max);
  const whole = [...baseChars, ...ext];
  dropFromEnd(whole, left);
  return harmlessEnd(whole.join(''));
}

/** Der Name, den `name` in einem ZIP für Windows trägt (Spec E3, Schritte 1 bis 5); derselbe String, wenn nichts zutrifft. */
export function windowsName(name: string): string {
  // Ein halbes Ersatzpaar hat in UTF-8 (im ZIP) keine Form; es wird zu U+FFFD, wie ein ungültiges Byte des Stands.
  // Schritt 2 vor Schritt 3: ` CON.txt` wird `_CON.txt` und ist damit kein reservierter Stamm mehr.
  let result = harmlessEnds(name.toWellFormed().replace(WIN_BAD_CHARS, '_'));
  if (result === '') return '_';
  if (needsMark(result)) result = mark(result);
  if (result.length > WINDOWS_NAME_MAX) {
    result = cutTo(result, WINDOWS_NAME_MAX);
    // Das Kürzen kann das `_` aus Schritt 3 wieder wegnehmen (`CON` mit vielen Leerzeichen vor `.txt`, ein Kurzname mit
    // langer Zahl): dann ein Zeichen weniger und das `_` noch einmal.
    if (needsMark(result)) result = mark(cutTo(result, WINDOWS_NAME_MAX - 1));
  }
  return result;
}

/**
 * `windowsSafe` (ein Ergebnis von windowsName) mit ` (n)`: eine Datei vor dem letzten Punkt (Punkt an erster Stelle oder
 * keiner: am Ende), ein Ordner am Ende. Der Teil vor der Zahl wird vorher so gekürzt, dass alles höchstens WINDOWS_NAME_MAX
 * lang ist: bei einer Datei wie Spec E3, Schritt 4; bei einem Ordner vom Ende des ganzen Namens (F24). Nie die ersten 8 Codepoints.
 */
export function numberedName(windowsSafe: string, n: number, isDir: boolean): string {
  const number = ` (${n})`;
  const max = WINDOWS_NAME_MAX - number.length;
  if (isDir) {
    const chars = [...windowsSafe];
    dropFromEnd(chars, windowsSafe.length - max);
    return `${chars.join('')}${number}`;
  }
  const [base, ext] = atLastDot(cutTo(windowsSafe, max));
  return `${base}${number}${ext}`;
}
