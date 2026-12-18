// Only in the TRY build of program/window/try.ts (csc -define:TRY, this file added; never in a ZIP). Started as
// `Wiederherstellen-try.exe --try <log>` beside the stand-in (stand-in.mjs as program.mjs), it drives the window through
// the stand-in's page and logs one line per step into <log>:
//
//  * clicks over the DevTools protocol inside the page (Input.dispatchMouseEvent), so IsUserInitiated is true as for a
//    real click; never the real mouse or keyboard, and the windows are shown without taking the focus;
//  * downloads into `downloads` beside the log (DefaultDownloadFolderPath), never into the owner's "Downloads";
//  * the message boxes replaced: a message is logged, M5 is answered "Nein" once and then "Ja";
//  * the default browser replaced: a foreign address is logged, never opened.
//
// The address of the page is logged without its key (Lines.WithoutKey), like every address here.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

static class Try
{
    const int StepMs = 30000;

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);

    [StructLayout(LayoutKind.Sequential)]
    struct Frame
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("dwmapi.dll")]
    static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Frame frame, int size);

    /** What has the foreground: this program's window, its helper, a process of WebView2, or another program. */
    static string ForegroundOf(Form window, Form helper, CoreWebView2 core)
    {
        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) return "keins";
        if (foreground == window.Handle) return "fenster";
        if (helper != null && !helper.IsDisposed && foreground == helper.Handle) return "hilfsfenster";
        uint process;
        GetWindowThreadProcessId(foreground, out process);
        // A window of WebView2 whose owner (or parent) chain ends at the window: a part of the window, as its list.
        if (GetAncestor(foreground, 3) == window.Handle || GetAncestor(foreground, 2) == window.Handle) return "teil des fensters";
        if (process == (uint)Process.GetCurrentProcess().Id) return "dieses programm";
        if (core != null && process == core.BrowserProcessId) return "webview2 " + Describe(foreground);
        return "anderes programm";
    }

    [DllImport("user32.dll")]
    static extern IntPtr GetAncestor(IntPtr window, uint flags);

    [DllImport("user32.dll")]
    static extern IntPtr GetWindow(IntPtr window, uint command);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr window, StringBuilder name, int size);

    /** The class of a window and of its owner, for the log. */
    static string Describe(IntPtr window)
    {
        var name = new StringBuilder(256);
        GetClassName(window, name, name.Capacity);
        IntPtr owner = GetWindow(window, 4);
        var ownerName = new StringBuilder(256);
        if (owner != IntPtr.Zero) GetClassName(owner, ownerName, ownerName.Capacity);
        return name + " besitzer " + (owner == IntPtr.Zero ? "keiner" : ownerName.ToString() + " " + (owner == (driven == null ? IntPtr.Zero : driven.Handle) ? "fenster" : "anders"));
    }

    /** The foreground window when the first download was clicked, and whether a helper ever took it (review I2). */
    static IntPtr foregroundBefore;
    static bool helperTookFocus;
    static int downloadsStarted;
    /** The window and its WebView2 while the drive runs; cleared at its end (B3.5: nothing stays referenced). */
    static MainWindow driven;
    static CoreWebView2 drivenCore;

    static readonly object gate = new object();
    static StreamWriter log;
    static int failures;
    static bool driving;
    static readonly Queue<bool> answers = new Queue<bool>(new[] { false, true });
    static readonly Dictionary<string, TaskCompletionSource<string>> downloads = new Dictionary<string, TaskCompletionSource<string>>();
    static TaskCompletionSource<Form> helperShown;
    static TaskCompletionSource<bool> outside;
    static TaskCompletionSource<bool> cancelled;
    static TaskCompletionSource<string> said;

    /** The folder of the log: the try's own folder in %TEMP%. */
    public static string Folder;
    /** Where the window's downloads go in the TRY build. */
    public static string Downloads;

    public static void Begin(string logFile)
    {
        log = new StreamWriter(logFile, false, new UTF8Encoding(false));
        Folder = Path.GetDirectoryName(Path.GetFullPath(logFile));
        Downloads = Path.Combine(Folder, "downloads");
        Directory.CreateDirectory(Downloads);
        // The texts as the build has them: try.ts compares them with Texte.cs (umlauts and quotation marks, N17).
        Log("texte Language " + (Texte.German ? "de" : "en"));
        Log("texte Title " + Texte.Title);
        Log("texte M1 " + Texte.M1);
        Log("texte M2Start " + Texte.M2Start);
        Log("texte M2End " + Texte.M2End);
        Log("texte M3 " + Texte.M3);
        Log("texte M4Start " + Texte.M4Start);
        Log("texte M4End " + Texte.M4End);
        Log("texte M5 " + Texte.M5);
        Log("texte F1 " + Texte.F1);
        Log("texte F1Open " + Texte.F1Open);
        Log("texte F1Quit " + Texte.F1Quit);
    }

    public static int End(int code)
    {
        Log(code == 0 && failures == 0 ? "ende 0" : "ende 1");
        lock (gate)
        {
            log.Close();
            log = null;
        }
        return code == 0 && failures == 0 ? 0 : 1;
    }

    public static void Log(string line)
    {
        lock (gate)
        {
            if (log == null) return;
            log.WriteLine(line);
            log.Flush();
        }
    }

    static void Fail(string what)
    {
        failures++;
        Log("fehler " + what);
    }

    public static void Message(string text)
    {
        Log("meldung " + text.Replace(Environment.NewLine, " | "));
    }

    public static bool Ask(string text)
    {
        Log("frage " + text);
        bool yes = answers.Count == 0 || answers.Dequeue();
        Log(yes ? "m5 ja" : "m5 nein");
        return yes;
    }

    public static void Outside(Uri target, bool navigation)
    {
        Log("fremd geloggt " + (navigation ? "navigation " : "link ") + target.Host);
        if (!navigation && outside != null) outside.TrySetResult(true);
    }

    public static void Cancelled(string uri)
    {
        Uri target;
        Log("navigation abgebrochen " + (Uri.TryCreate(uri, UriKind.Absolute, out target) ? target.Host : "?"));
        if (cancelled != null) cancelled.TrySetResult(true);
    }

    public static void Said(string message)
    {
        Log("seite meldet " + message);
        if (said != null) said.TrySetResult(message);
    }

    public static void DownloadEnded(string file, string state)
    {
        string name = Path.GetFileName(file);
        Log("download " + name + " " + state);
        TaskCompletionSource<string> done;
        if (downloads.TryGetValue(name, out done)) done.TrySetResult(state);
    }

    /** A download began in a helper: it must not have the focus, of Windows or of this program (review I2). */
    public static void DownloadStarting(Form helper)
    {
        downloadsStarted++;
        if (driven != null) Log("vordergrund beim herunterladen " + ForegroundOf(driven, helper, drivenCore));
        IntPtr foreground = GetForegroundWindow();
        if (foreground == helper.Handle || Form.ActiveForm == helper)
        {
            helperTookFocus = true;
            Fail("hilfsfenster hat den fokus");
        }
    }

    /**
     * The window decided about its list "Downloads": at once only when it or a window it owns has the foreground. Checked
     * against what the try sees at that moment; never at once while another program is in front.
     */
    public static void ListDecision(bool atOnce)
    {
        if (driven == null) return;
        string foreground = ForegroundOf(driven, null, drivenCore);
        bool own = foreground == "fenster" || foreground == "teil des fensters";
        Log((atOnce ? "downloadliste sofort " : "downloadliste wartet ") + foreground);
        if (atOnce != own) Fail("downloadliste entscheidung " + atOnce + " " + foreground);
    }

    /** WebView2 opened the list by itself while it waits; the window closed it and gave the foreground back. */
    public static void ListClosed()
    {
        Log("downloadliste von webview2 geoeffnet, gleich geschlossen");
    }

    public static void HelperShown(Form helper, int status)
    {
        Log("hilfsfenster sichtbar " + status);
        if (helperShown != null) helperShown.TrySetResult(helper);
    }

    /** The first page that loaded starts the drive. */
    public static void Navigated(MainWindow window, CoreWebView2 core, bool success)
    {
        if (!success || driving) return;
        driving = true;
        Drive(window, core);
    }

    static async void Drive(MainWindow window, CoreWebView2 core)
    {
        bool restoring = false;
        try
        {
            Log("webview2 " + core.Environment.BrowserVersionString);
            Log("browser pid " + core.BrowserProcessId);
            Log("node pid " + window.Node.Process.Id);
            Log("seite geladen " + Lines.WithoutKey(core.Source));
            await Task.Delay(800);
            long before = await Counter(core);

            driven = window;
            drivenCore = core;
            foregroundBefore = GetForegroundWindow();
            Log("vordergrund vorher " + ForegroundOf(window, null, core));
            // The TRY window is never active: for each download the list waits, and the program in front keeps the
            // foreground (the list WebView2 opens by itself is closed at once). Between them, what Activated runs, run by
            // the try (the window itself never becomes active here), opens the list once: downloadliste.png.
            await Download(core, "dl", "datei.txt");
            await ListWaits(window, core);
            window.TryActivated();
            Log("aktivierung nachgestellt");
            await DownloadList(window, core);
            await Download(core, "dl2", "ordner.zip");
            await ListWaits(window, core);
            await StillThere(core, before);
            // Neither the helper nor the list took the foreground from the program in front of the try (review I2).
            string after = ForegroundOf(window, null, core);
            Log("vordergrund danach " + after);
            if (downloadsStarted == 2 && !helperTookFocus && GetForegroundWindow() == foregroundBefore) Log("vordergrund bleibt beim programm davor");
            else Fail("vordergrund " + downloadsStarted + " " + helperTookFocus + " " + after);
            // The second download waits as well: the next activation opens the list, a further one nothing.
            window.TryActivated();
            await Task.Delay(500);
            if (core.IsDefaultDownloadDialogOpen) Log("downloadliste nach aktivierung offen");
            else Fail("downloadliste nach aktivierung zu");
            core.CloseDefaultDownloadDialog();
            await Task.Delay(300);
            window.TryActivated();
            await Task.Delay(500);
            if (!core.IsDefaultDownloadDialogOpen) Log("downloadliste nur einmal");
            else Fail("downloadliste nach erneuter aktivierung offen");
            core.CloseDefaultDownloadDialog();

            helperShown = new TaskCompletionSource<Form>();
            await Click(core, "bad");
            if (await Within(helperShown.Task))
            {
                Log("409 sichtbar");
                await Task.Delay(300);
                helperShown.Task.Result.Close();
            }
            else Fail("409 nicht sichtbar");

            outside = new TaskCompletionSource<bool>();
            await Click(core, "ext");
            if (!await Within(outside.Task)) Fail("fremder link nicht geloggt");

            cancelled = new TaskCompletionSource<bool>();
            await Click(core, "nav");
            if (!await Within(cancelled.Task)) Fail("fremde navigation nicht abgebrochen");
            await Task.Delay(500);
            await StillThere(core, before);

            said = new TaskCompletionSource<string>();
            await Click(core, "restore");
            restoring = await Within(said.Task) && said.Task.Result == "zurueckholen:an";
            if (!restoring) Fail("keine meldung zurueckholen:an");

            string picture = Path.Combine(Folder, "fenster.png");
            using (FileStream file = File.Create(picture)) await core.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, file);
            Log("bild " + picture + " " + new FileInfo(picture).Length);
        }
        catch (Exception e)
        {
            Fail("ablauf " + e.GetType().Name);
            restoring = false;
        }
        // Nothing of the window stays referenced here: after the end of its message loop it must be collectable (B3.5).
        driven = null;
        drivenCore = null;
        core = null;
        helperShown = null;
        outside = null;
        cancelled = null;
        said = null;
        if (!restoring) answers.Clear();
        try
        {
            // Closing as the owner does with the cross: M5 "Nein" keeps everything open, then "Ja".
            window.Close();
            await Task.Delay(500);
            if (restoring)
            {
                if (!window.IsDisposed && window.Visible && !window.Node.Gone) Log("fenster bleibt");
                else Fail("fenster nach nein nicht mehr da");
                if (!window.IsDisposed) window.Close();
            }
        }
        catch (Exception e)
        {
            Fail("schliessen " + e.GetType().Name);
        }
    }

    /**
     * After the first download: the window's own list "Downloads" is open (review I2), and a picture of the window as
     * the screen shows it (raised for a moment without taking the focus, then back): downloadliste.png beside the log.
     */
    static async Task DownloadList(MainWindow window, CoreWebView2 core)
    {
        for (int i = 0; i < 20 && !core.IsDefaultDownloadDialogOpen; i++) await Task.Delay(100);
        if (core.IsDefaultDownloadDialogOpen) Log("downloadliste offen");
        else Fail("downloadliste zu");
        Log("vordergrund mit liste " + ForegroundOf(window, null, core));
        const uint NoSizeMoveActivate = 0x0001 | 0x0002 | 0x0010;
        IntPtr handle = window.Handle;
        SetWindowPos(handle, new IntPtr(-1), 0, 0, 0, 0, NoSizeMoveActivate);
        try
        {
            await Task.Delay(700);
            // The visible frame (DWMWA_EXTENDED_FRAME_BOUNDS), without the invisible border of the window.
            Frame frame;
            Rectangle bounds = DwmGetWindowAttribute(handle, 9, out frame, Marshal.SizeOf(typeof(Frame))) == 0
                ? Rectangle.FromLTRB(frame.Left, frame.Top, frame.Right, frame.Bottom)
                : window.Bounds;
            string picture = Path.Combine(Folder, "downloadliste.png");
            using (var bitmap = new Bitmap(bounds.Width, bounds.Height))
            {
                using (Graphics graphics = Graphics.FromImage(bitmap)) graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
                bitmap.Save(picture, ImageFormat.Png);
            }
            Log("bild " + picture + " " + new FileInfo(picture).Length);
        }
        finally
        {
            SetWindowPos(handle, new IntPtr(-2), 0, 0, 0, 0, NoSizeMoveActivate);
        }
        if (core.IsDefaultDownloadDialogOpen) Log("downloadliste nach dem bild offen");
        Log("vordergrund nach dem bild " + ForegroundOf(window, null, core));
    }

    /** After a download while the window is not active: no list, and the foreground still where it was. */
    static async Task ListWaits(MainWindow window, CoreWebView2 core)
    {
        await Task.Delay(500);
        string front = ForegroundOf(window, null, core);
        if (!core.IsDefaultDownloadDialogOpen && GetForegroundWindow() == foregroundBefore) Log("downloadliste zu, vordergrund bleibt " + front);
        else Fail("downloadliste ohne aktives fenster " + core.IsDefaultDownloadDialogOpen + " " + front);
    }

    static async Task<bool> Within(Task task)
    {
        Task first = await Task.WhenAny(task, Task.Delay(StepMs));
        return first == task;
    }

    static async Task<long> Counter(CoreWebView2 core)
    {
        string json = await core.ExecuteScriptAsync("window.counter");
        long value;
        return long.TryParse(json, out value) ? value : -1;
    }

    static async Task StillThere(CoreWebView2 core, long before)
    {
        string path = await core.ExecuteScriptAsync("location.pathname");
        long now = await Counter(core);
        if (path == "\"/\"" && now > before) Log("seite noch da");
        else Fail("seite weg " + path);
    }

    static async Task Download(CoreWebView2 core, string id, string name)
    {
        var done = new TaskCompletionSource<string>();
        downloads[name] = done;
        await Click(core, id);
        if (!await Within(done.Task) || done.Task.Result != "Completed")
        {
            Fail("herunterladen " + name);
            return;
        }
        string file = Path.Combine(Downloads, name);
        if (File.Exists(file)) Log("herunterladen " + name + " " + new FileInfo(file).Length);
        else Fail("herunterladen " + name + " nicht im ordner");
    }

    /** A click in the middle-left of the element `id`, over the DevTools protocol (as in the probe). */
    static async Task Click(CoreWebView2 core, string id)
    {
        string json = await core.ExecuteScriptAsync("(function(){var r=document.getElementById('" + id + "').getBoundingClientRect();return Math.round(r.left+8)+','+Math.round(r.top+r.height/2);})()");
        string[] xy = json.Trim('"').Split(',');
        foreach (string type in new[] { "mousePressed", "mouseReleased" })
        {
            await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent",
                "{\"type\":\"" + type + "\",\"x\":" + xy[0] + ",\"y\":" + xy[1] + ",\"button\":\"left\",\"clickCount\":1}");
        }
        Log("klick " + id);
    }

    /** After the end in the measured order: what is left of Node, its session folder, WebView2 and its folder. */
    public static void After(Node node, Process browser, bool browserGone, string userData, bool removed)
    {
        bool nodeGone = false;
        try
        {
            nodeGone = node.Process.HasExited;
        }
        catch (Exception) { }
        if (nodeGone) Log("node weg " + node.Process.ExitCode);
        else Fail("node da");
        string left = Places.SessionLeft(node.Process.Id);
        if (left == null) Log("sitzungsordner weg");
        else Fail("sitzungsordner da " + left);
        if (browser != null && browserGone) Log("browser weg");
        else Fail(browser == null ? "browser unbekannt" : "browser da");
        if (removed && !Directory.Exists(userData)) Log("benutzerordner weg");
        else Fail("benutzerordner da");
    }
}
