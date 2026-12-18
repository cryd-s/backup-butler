// The sentences of the window of Windows (B11), word for word, in German and in English. German with "du", English
// with "you", nothing personal. The language is chosen ONCE, by the display language of Windows
// (CultureInfo.CurrentUICulture): "de" gives German, everything else English. The file is UTF-8 without a mark;
// program/window/build.ts gives csc -codepage:65001, so the umlauts and the quotation marks stay what they are. Nothing
// here names a part of the inside (no Node, no WebView2): the owner reads these.
//
// The other files read the chosen sentences as Texte.Title, Texte.M1 and so on. Each sentence stands twice below, as
// De<name> and En<name>; build.test.ts holds both.
//
// M2 and M4 put the remembered lines of the program between their two halves, with an empty line before and after.

using System.Globalization;

static class Texte
{
    /** True when Windows shows its own text in German. Read once, when the first sentence is asked for. */
    public static readonly bool German = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "de";

    static string Pick(string german, string english)
    {
        return German ? german : english;
    }

    public static readonly string Title = Pick(DeTitle, EnTitle);
    public static readonly string M1 = Pick(DeM1, EnM1);
    public static readonly string M2Start = Pick(DeM2Start, EnM2Start);
    public static readonly string M2End = Pick(DeM2End, EnM2End);
    public static readonly string M3 = Pick(DeM3, EnM3);
    public static readonly string M4Start = Pick(DeM4Start, EnM4Start);
    public static readonly string M4End = Pick(DeM4End, EnM4End);
    public static readonly string M5 = Pick(DeM5, EnM5);
    public static readonly string F1 = Pick(DeF1, EnF1);
    public static readonly string F1Open = Pick(DeF1Open, EnF1Open);
    public static readonly string F1Quit = Pick(DeF1Quit, EnF1Quit);

    // German

    public const string DeTitle = "Wiederherstellen";

    /** Parts of the program are missing beside the window. */
    public const string DeM1 = "Dem Programm fehlen Dateien. Entpacke das ZIP noch einmal ganz und starte „Wiederherstellen“ von dort.";

    /** The program ended before it named its address. */
    public const string DeM2Start = "Das Programm konnte nicht starten.";
    public const string DeM2End = "Starte stattdessen „Wiederherstellen.cmd“ im selben Ordner; dort siehst du, was es meldet.";

    /** No address after 60 seconds. */
    public const string DeM3 = "Das Programm meldet sich nicht. Starte stattdessen „Wiederherstellen.cmd“ im selben Ordner.";

    /** The program ended unexpectedly. */
    public const string DeM4Start = "Das Programm hat sich unerwartet beendet.";
    public const string DeM4End = "Starte „Wiederherstellen“ neu.";

    /** The owner closes the window while a restore runs (Ja/Nein, Nein first). */
    public const string DeM5 = "Das Zurückholen läuft noch. Schließt du das Fenster, bricht es ab; der neue Ordner kann dann unvollständig sein. Trotzdem schließen?";

    /** The small window of the third step of the ladder, with its two buttons. */
    public const string DeF1 = "Wiederherstellen läuft. Die Seite ist in deinem Browser geöffnet. Lass dieses Fenster offen, solange du zurückholst; zum Beenden schließ es.";
    public const string DeF1Open = "Seite wieder öffnen";
    public const string DeF1Quit = "Beenden";

    // English (the names of the files stay German: Wiederherstellen.exe, Wiederherstellen.cmd)

    public const string EnTitle = "Restore";

    public const string EnM1 = "The restore program is missing files. Unzip the ZIP completely again and start “Wiederherstellen” from there.";

    public const string EnM2Start = "The restore program could not start.";
    public const string EnM2End = "Instead, start “Wiederherstellen.cmd” in the same folder; there you can see what it reports.";

    public const string EnM3 = "The restore program does not respond. Instead, start “Wiederherstellen.cmd” in the same folder.";

    public const string EnM4Start = "The restore program ended unexpectedly.";
    public const string EnM4End = "Start “Wiederherstellen” again.";

    public const string EnM5 = "The restore is still running. If you close the window, it stops; the new folder may then be incomplete. Close anyway?";

    public const string EnF1 = "Restore is running. The page is open in your browser. Keep this window open while you restore; to quit, close it.";
    public const string EnF1Open = "Open page again";
    public const string EnF1Quit = "Quit";
}
