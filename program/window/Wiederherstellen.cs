// Wiederherstellen.exe: the restore program of Windows as a window of its own (design B1 to B6, B9; addendum N7, N17).
// C# 5, WinForms, .NET Framework 4.8, WebView2; built by program/window/build.ts with the csc of Windows.
//
// The window starts Node hidden with program.mjs --window (program/src/window-mode.ts), reads its one line
// `UB-ADRESSE <address>`, and shows the page in WebView2 (InPrivate, its own user data folder in %TEMP% with the name
// pattern of the program's session folders). Closing the window closes Node's input: that is the program's request to
// end, and it ends as with "Beenden". The order of closing is the measured one (B3): the window invisible, the helper
// windows and WebView2 freed, Node's input closed and Node awaited, and only after the message loop has ended the
// last references dropped, the browser process of WebView2 awaited and the user data folder removed.
//
// The ladder (B4): WebView2; else Edge as an app window; else the default browser with a small window of its own; and
// beside the .exe stays Wiederherstellen.cmd. The one-time key in the address is never remembered, shown or written,
// and never an argument of a browser that stays open (Lines.cs; Forward.cs). Node.cs starts and ends Node.
//
// Wiederherstellen.exe --check <log> is the check mode of the smoke test (B9): no window, one line per step in <log>.
//
// The TRY build of program/window/try.ts (csc -define:TRY, with Try.cs) replaces what needs a person (the message boxes,
// the default browser) and drives the page; it never goes into a ZIP.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

static class Programm
{
    /** How long the window waits for the line with the address (B2.4). */
    public const int AddressWaitMs = 60000;
    /**
     * How long the window waits for Node after closing its input (B3.4): PROGRAM_STOP_WAIT_MS (22 s, a restore that runs
     * is stopped first) and APP_CLOSE_WAIT_MS (1 s) of server/src/limits.ts, and a margin. Then Node is ended by force.
     */
    public const int NodeEndWaitMs = 25000;
    /** How long the window waits for the browser process of WebView2 after the end of its message loop (B3.5). */
    public const int BrowserEndWaitMs = 5000;

    [STAThread]
    static int Main(string[] args)
    {
        // The two managed DLLs lie in programm\, not beside the .exe, and there is no .config (B1, P2): they are loaded
        // from there when asked for. Main names no type of them, so the handler is in place before the first is needed.
        string programm = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "programm");
        AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs e) { return LoadFrom(programm, e.Name); };
        if (args.Length == 2 && args[0] == "--check") return Check.Run(programm, args[1]);
#if TRY
        if (args.Length == 2 && args[0] == "--try")
        {
            Try.Begin(args[1]);
            return Try.End(Start.Run(programm));
        }
#endif
        return Start.Run(programm);
    }

    static Assembly LoadFrom(string programm, string name)
    {
        string simple = new AssemblyName(name).Name;
        if (simple != "Microsoft.Web.WebView2.Core" && simple != "Microsoft.Web.WebView2.WinForms") return null;
        string file = Path.Combine(programm, simple + ".dll");
        // Not LoadFrom: it refuses a file with the mark of a download (FileLoadException), and Explorer puts that mark on
        // every file it extracts from a downloaded ZIP (review I1). These two are the program's own, beside the .exe.
        return File.Exists(file) ? Assembly.UnsafeLoadFrom(file) : null;
    }
}

/** Folders of the window: the temp folder as Node sees it, its own folders there, and the program's session folders. */
static class Places
{
    /** As Node's os.tmpdir() on Windows: TEMP, then TMP. The program's session folders lie there. */
    public static string Temp()
    {
        foreach (string name in new[] { "TEMP", "TMP" })
        {
            string value = Environment.GetEnvironmentVariable(name);
            if (!string.IsNullOrEmpty(value) && Path.IsPathRooted(value)) return value.TrimEnd('\\');
        }
        return Path.GetTempPath().TrimEnd('\\');
    }

    /**
     * `ub-wiederherstellen-<pid of the window>-<suffix>` in the temp folder: the pattern of the program's session folders
     * (SESSION_NAME in program/src/session-dir.ts), so the next start of the program removes what a crash left.
     */
    public static string Own(string suffix)
    {
        return Path.Combine(Temp(), "ub-wiederherstellen-" + Process.GetCurrentProcess().Id + "-" + suffix);
    }

    /** The name of a session folder of the Node with `pid` that is still there, or null. */
    public static string SessionLeft(int pid)
    {
        try
        {
            string[] left = Directory.GetDirectories(Temp(), "ub-wiederherstellen-" + pid + "-*");
            return left.Length == 0 ? null : Path.GetFileName(left[0]);
        }
        catch (Exception)
        {
            return null;
        }
    }

    /** node.exe and program.mjs in programm\ beside the window (B2.2). */
    public static bool Complete(string programm)
    {
        return File.Exists(Path.Combine(programm, "node.exe")) && File.Exists(Path.Combine(programm, "program.mjs"));
    }

    /** Removes a folder of the window, up to 50 tries 100 ms apart (B3.6); true when it is gone. */
    public static bool Remove(string dir)
    {
        for (int i = 0; i < 50; i++)
        {
            try
            {
                if (Directory.Exists(dir)) Directory.Delete(dir, true);
                return true;
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            Thread.Sleep(100);
        }
        return !Directory.Exists(dir);
    }
}

/** The runtime of WebView2. Its own class: only it and the windows name types of the DLLs. */
static class Runtime
{
    static bool loaderSet;

    /** Tells WebView2 where WebView2Loader.dll lies (programm\, B1); once, before anything else of WebView2. */
    [MethodImpl(MethodImplOptions.NoInlining)]
    public static void SetLoader(string programm)
    {
        if (loaderSet) return;
        CoreWebView2Environment.SetLoaderDllFolderPath(programm);
        loaderSet = true;
    }

    /** The version of the installed runtime, or null when there is none. Other failures (a DLL missing) are thrown. */
    [MethodImpl(MethodImplOptions.NoInlining)]
    public static string Version(string programm)
    {
        SetLoader(programm);
        try
        {
            string version = CoreWebView2Environment.GetAvailableBrowserVersionString();
            return string.IsNullOrEmpty(version) ? null : version;
        }
        catch (WebView2RuntimeNotFoundException)
        {
            return null;
        }
    }
}

/** The check mode of the smoke test (B9): Wiederherstellen.exe --check <log>. No window, no message. */
static class Check
{
    [MethodImpl(MethodImplOptions.NoInlining)]
    public static int Run(string programm, string logFile)
    {
        StreamWriter log;
        try
        {
            log = new StreamWriter(logFile, false, new UTF8Encoding(false));
        }
        catch (Exception)
        {
            return 1;
        }
        using (log)
        {
            if (!Places.Complete(programm)) return End(log, "dateien fehlen");
            Node node;
            try
            {
                node = Node.Start(programm);
            }
            catch (Exception e)
            {
                return End(log, "node startet nicht (" + e.GetType().Name + ")");
            }
            try
            {
                string missing = null;
                if (!node.Address.Wait(Programm.AddressWaitMs)) missing = "keine adresse nach " + Programm.AddressWaitMs / 1000 + " s";
                else if (node.Address.Result == null) missing = "node endete vor der adresse";
                if (missing != null)
                {
                    node.CloseInput();
                    node.EndWithin(Programm.NodeEndWaitMs);
                    foreach (string line in node.Recent.Last(40)) log.WriteLine("zeile " + line);
                    return End(log, missing);
                }
                string address = node.Address.Result;
                log.WriteLine("adresse " + Lines.WithoutKey(address));
                int status = Page(address);
                log.WriteLine("seite " + status);
                bool loadable = true;
                try
                {
                    string version = Runtime.Version(programm);
                    log.WriteLine(version == null ? "webview2 fehlt" : "webview2 " + version);
                }
                catch (Exception e)
                {
                    loadable = false;
                    log.WriteLine("webview2 nicht ladbar (" + e.GetType().Name + ")");
                }
                node.CloseInput();
                bool ended = node.EndWithin(Programm.NodeEndWaitMs);
                int code = ended ? node.Process.ExitCode : -1;
                log.WriteLine(ended ? "node " + code : "node hart beendet");
                string left = Places.SessionLeft(node.Process.Id);
                log.WriteLine(left == null ? "sitzungsordner weg" : "sitzungsordner da " + left);
                if (status != 200) return End(log, "seite nicht geladen");
                if (!loadable) return End(log, "webview2 nicht ladbar");
                if (!ended) return End(log, "node endete nicht");
                if (code != 0) return End(log, "node endete mit " + code);
                if (left != null) return End(log, "sitzungsordner blieb");
                return End(log, null);
            }
            finally
            {
                try
                {
                    if (!node.Process.HasExited) node.Process.Kill();
                }
                catch (Exception) { }
            }
        }
    }

    static int End(StreamWriter log, string reason)
    {
        log.WriteLine(reason == null ? "ende 0" : "ende 1 " + reason);
        return reason == null ? 0 : 1;
    }

    /** Loads the page as a browser does (the key traded for the cookie, then the page); its status, 0 without an answer. */
    static int Page(string address)
    {
        try
        {
            var request = (HttpWebRequest)WebRequest.Create(address);
            request.Proxy = null;
            request.AllowAutoRedirect = true;
            request.CookieContainer = new CookieContainer();
            request.Timeout = 30000;
            using (var response = (HttpWebResponse)request.GetResponse()) return (int)response.StatusCode;
        }
        catch (WebException e)
        {
            var response = e.Response as HttpWebResponse;
            return response == null ? 0 : (int)response.StatusCode;
        }
        catch (Exception)
        {
            return 0;
        }
    }
}

/** The start of the window and its ladder (B2, B4). */
static class Start
{
    [MethodImpl(MethodImplOptions.NoInlining)]
    public static int Run(string programm)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (!Places.Complete(programm))
        {
            Say.Message(null, Texte.M1);
            return 1;
        }
        Node node;
        try
        {
            node = Node.Start(programm);
        }
        catch (Exception)
        {
            Say.Message(null, Say.WithLines(Texte.M2Start, new string[0], Texte.M2End));
            return 1;
        }
        int stage = StageOf(programm);
        string address = null;
        if (stage == 1)
        {
            if (!RunWindow(node, programm, out address)) return 0;
            // WebView2 failed after all: the next step of the ladder, with the address the window has (AD21: no message).
            stage = Ladder.EdgeOf() != null ? 2 : 3;
        }
        else
        {
            address = Ladder.WaitForAddress(node);
            if (address == null) return 1;
        }
        return stage == 2 ? Ladder.RunEdge(node, address) : Ladder.RunBrowser(node, address);
    }

    /** 1 with a runtime of WebView2, 2 with Edge, else 3 (B4). The TRY build may force 2 or 3 (TRY_STAGE). */
    static int StageOf(string programm)
    {
#if TRY
        string forced = Environment.GetEnvironmentVariable("TRY_STAGE");
        if (forced == "2" || forced == "3") return forced == "2" ? 2 : 3;
#endif
        try
        {
            if (Runtime.Version(programm) != null) return 1;
        }
        catch (Exception) { }
        return Ladder.EdgeOf() != null ? 2 : 3;
    }

    /**
     * The window with WebView2 until it is closed, then the end in the measured order (B3.5, B3.6). True when WebView2
     * failed and the next step of the ladder must show the page; `address` is then the one Node named.
     */
    [MethodImpl(MethodImplOptions.NoInlining)]
    static bool RunWindow(Node node, string programm, out string address)
    {
        var window = new MainWindow(node);
        Application.Run(window);
        bool fellBack = window.FellBack;
        address = window.Address;
        Process browser = window.Browser;
        string userData = window.UserData;
        window.Dispose();
        window = null;
        // Only now, with the message loop ended and every reference dropped, does the browser process of WebView2 end
        // (measured: waiting in FormClosed, it never did).
        GC.Collect();
        GC.WaitForPendingFinalizers();
        GC.Collect();
        bool browserGone = true;
        try
        {
            if (browser != null) browserGone = browser.WaitForExit(Programm.BrowserEndWaitMs);
        }
        catch (Exception) { }
        bool removed = Places.Remove(userData);
#if TRY
        Try.After(node, browser, browserGone, userData, removed);
#endif
        return fellBack;
    }
}

/** The steps 2 and 3 of the ladder (B4), and the wait for the address without a window. */
static class Ladder
{
    /** msedge.exe from App Paths, else from Program Files (x86); null without Edge. */
    public static string EdgeOf()
    {
        try
        {
            using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe"))
            {
                string file = key == null ? null : key.GetValue(null) as string;
                if (!string.IsNullOrEmpty(file) && File.Exists(file.Trim('"'))) return file.Trim('"');
            }
        }
        catch (Exception) { }
        string programs = Environment.GetEnvironmentVariable("ProgramFiles(x86)");
        if (string.IsNullOrEmpty(programs)) return null;
        string edge = Path.Combine(programs, @"Microsoft\Edge\Application\msedge.exe");
        return File.Exists(edge) ? edge : null;
    }

    /** The address, or null after M2 or M3 (B2.4); without a window of its own. */
    public static string WaitForAddress(Node node)
    {
        if (!node.Address.Wait(Programm.AddressWaitMs))
        {
            Say.Message(null, Texte.M3);
            node.CloseInput();
            node.EndWithin(Programm.NodeEndWaitMs);
            return null;
        }
        if (node.Address.Result == null)
        {
            Say.Message(null, Say.WithLines(Texte.M2Start, node.Recent.Last(40), Texte.M2End));
            return null;
        }
        return node.Address.Result;
    }

    /**
     * Step 2: Edge as an app window with a user data folder of its own (the switches keep it from signing in to the
     * Windows account). The process is the main process of that Edge; its end ends the program (B3.4). When the program
     * ends first ("Beenden"), Edge stays with its last page until the owner closes it.
     */
    public static int RunEdge(Node node, string address)
    {
        string edge = EdgeOf();
        string dir = Places.Own("edge");
        Process process;
        try
        {
            var start = new ProcessStartInfo(edge, "--app=" + Forward.Start(address, Programm.AddressWaitMs) + " --user-data-dir=\"" + dir + "\" --no-first-run --no-default-browser-check --disable-sync --disable-extensions");
            start.UseShellExecute = false;
            process = Process.Start(start);
        }
        catch (Exception)
        {
            return RunBrowser(node, address);
        }
        while (!process.HasExited && !node.Gone) Thread.Sleep(200);
        if (!process.HasExited)
        {
            if (node.ExitCode != 0) Say.Message(null, Say.WithLines(Texte.M4Start, node.Recent.Last(5), Texte.M4End));
            process.WaitForExit();
        }
        node.CloseInput();
        node.EndWithin(Programm.NodeEndWaitMs);
        Places.Remove(dir);
        return 0;
    }

    /** Step 3: the default browser as today, and a small window of its own with F1 (B4.3). */
    public static int RunBrowser(Node node, string address)
    {
        OpenInBrowser(Forward.Start(address, Programm.AddressWaitMs));
        Application.Run(new SmallWindow(node, address));
        return 0;
    }

    /** explorer.exe <url>, as openBrowser in program/src/browser.ts. */
    public static void OpenInBrowser(string url)
    {
        try
        {
            string root = Environment.GetEnvironmentVariable("SystemRoot");
            string explorer = string.IsNullOrEmpty(root) ? "explorer.exe" : Path.Combine(root, "explorer.exe");
            var start = new ProcessStartInfo(explorer, "\"" + url + "\"");
            start.UseShellExecute = false;
            Process.Start(start);
        }
        catch (Exception) { }
    }
}

/** Messages and the question of the window (B11): title "Wiederherstellen", the buttons in the language of Windows. */
static class Say
{
    public static string WithLines(string start, string[] lines, string end)
    {
        string nl = Environment.NewLine;
        return lines.Length == 0 ? start + nl + nl + end : start + nl + nl + string.Join(nl, lines) + nl + nl + end;
    }

    public static void Message(IWin32Window owner, string text)
    {
#if TRY
        Try.Message(text);
#else
        if (owner == null) MessageBox.Show(text, Texte.Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        else MessageBox.Show(owner, text, Texte.Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
#endif
    }

    /** Ja/Nein with Nein first; true for Ja. */
    public static bool Ask(IWin32Window owner, string text)
    {
#if TRY
        return Try.Ask(text);
#else
        return MessageBox.Show(owner, text, Texte.Title, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
#endif
    }
}

/** Colours, the dark title bar, size and place, the symbol (B6). */
static class Look
{
    public static readonly Color Background = Color.FromArgb(0x0f, 0x1b, 0x2a);
    public static readonly Color Panel = Color.FromArgb(0x1b, 0x30, 0x48);
    public static readonly Color Text = Color.FromArgb(0xee, 0xf3, 0xf8);

    [StructLayout(LayoutKind.Sequential)]
    struct Spot
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Box
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    [DllImport("user32.dll")]
    static extern IntPtr MonitorFromPoint(Spot point, uint flags);

    [DllImport("shcore.dll")]
    static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint dpiX, out uint dpiY);

    /**
     * Dark title bar: DWMWA_USE_IMMERSIVE_DARK_MODE (20), DWMWA_CAPTION_COLOR (35) #0c1622, DWMWA_TEXT_COLOR (36) #eef3f8.
     * Windows 10 knows only 20; a code of failure changes nothing.
     */
    public static void DarkTitle(IntPtr window)
    {
        try
        {
            int on = 1;
            DwmSetWindowAttribute(window, 20, ref on, 4);
            int caption = 0x0022160C;
            DwmSetWindowAttribute(window, 35, ref caption, 4);
            int text = 0x00F8F3EE;
            DwmSetWindowAttribute(window, 36, ref text, 4);
        }
        catch (Exception) { }
    }

    /** The scale of the screen at `point` (its DPI / 96); 1 where Windows cannot say. */
    public static float ScaleAt(Point point)
    {
        try
        {
            Spot spot;
            spot.X = point.X;
            spot.Y = point.Y;
            IntPtr monitor = MonitorFromPoint(spot, 2);
            uint x, y;
            if (GetDpiForMonitor(monitor, 0, out x, out y) == 0 && x > 0) return x / 96f;
        }
        catch (Exception) { }
        return 1f;
    }

    /**
     * `size` logical pixels, centred on the screen of the mouse pointer, at most 90 % of its working area; `least`
     * likewise as the smallest size (B6). Nothing is remembered.
     */
    public static Rectangle Place(Size size, Size least, out Size minimum)
    {
        Point pointer = Cursor.Position;
        Rectangle area = Screen.FromPoint(pointer).WorkingArea;
        float scale = ScaleAt(pointer);
        int width = Math.Min((int)(size.Width * scale), (int)(area.Width * 0.9));
        int height = Math.Min((int)(size.Height * scale), (int)(area.Height * 0.9));
        minimum = new Size(Math.Min((int)(least.Width * scale), width), Math.Min((int)(least.Height * scale), height));
        return new Rectangle(area.Left + (area.Width - width) / 2, area.Top + (area.Height - height) / 2, width, height);
    }

    /** The symbol of the .exe (made from icon.png by Icon.cs) for the window, the taskbar and Alt+Tab. */
    public static void SetIcon(Form form)
    {
        try
        {
            form.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        }
        catch (Exception) { }
    }
}

/** Opens an address outside the window: only http and https, in the default browser (B2, B5). */
static class Outside
{
    public static void Open(string uri, bool navigation)
    {
        Uri target;
        if (!Uri.TryCreate(uri, UriKind.Absolute, out target)) return;
        if (target.Scheme != Uri.UriSchemeHttp && target.Scheme != Uri.UriSchemeHttps) return;
#if TRY
        Try.Outside(target, navigation);
#else
        try
        {
            var start = new ProcessStartInfo(target.AbsoluteUri);
            start.UseShellExecute = true;
            Process.Start(start);
        }
        catch (Exception) { }
#endif
    }
}

/** The window with the page (B2, B3, B5, B6). */
class MainWindow : Form
{
    const string RestoreOn = "zurueckholen:an";
    const string RestoreOff = "zurueckholen:aus";
    const int WM_DPICHANGED = 0x02E0;

    readonly Node node;
    readonly WebView2 web;
    readonly string userData;
    readonly List<Form> helpers = new List<Form>();
    readonly CancellationTokenSource waiting = new CancellationTokenSource();
    CoreWebView2 core;
    string origin;
    string address;
    Process browser;
    bool restoring;
    bool accepted;
    bool fellBack;
    bool listWaiting;
    IntPtr giveBack;
    int nodeEndSeen;

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr window);

    [DllImport("user32.dll")]
    static extern IntPtr GetAncestor(IntPtr window, uint flags);

    public MainWindow(Node node)
    {
        this.node = node;
        Text = Texte.Title;
        BackColor = Look.Background;
        AutoScaleMode = AutoScaleMode.Dpi;
        StartPosition = FormStartPosition.Manual;
        Size minimum;
        Bounds = Look.Place(new Size(1100, 820), new Size(420, 560), out minimum);
        MinimumSize = minimum;
        Look.SetIcon(this);
        userData = Places.Own("fenster");
        web = new WebView2();
        web.CreationProperties = new CoreWebView2CreationProperties { UserDataFolder = userData, IsInPrivateModeEnabled = true };
        web.DefaultBackgroundColor = Look.Background;
        web.Dock = DockStyle.Fill;
        Controls.Add(web);
        FormClosing += OnClosing;
        FormClosed += OnClosed;
        Activated += OnActivatedWindow;
    }

    public bool FellBack { get { return fellBack; } }
    /** The address with the key, for the next step of the ladder when WebView2 failed; null otherwise. */
    public string Address { get { return fellBack ? address : null; } }
    public Process Browser { get { return browser; } }
    public string UserData { get { return userData; } }
    public Node Node { get { return node; } }

#if TRY
    protected override bool ShowWithoutActivation { get { return true; } }
#endif

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        Look.DarkTitle(Handle);
    }

    protected override void WndProc(ref Message m)
    {
        // Moved to a screen with another scale: the size Windows suggests for it.
        if (m.Msg == WM_DPICHANGED)
        {
            var box = (Look.Box)Marshal.PtrToStructure(m.LParam, typeof(Look.Box));
            Bounds = new Rectangle(box.Left, box.Top, box.Right - box.Left, box.Bottom - box.Top);
        }
        base.WndProc(ref m);
    }

    protected override async void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        Task timeout = Task.Delay(Programm.AddressWaitMs, waiting.Token);
        Task first = await Task.WhenAny(node.Address, timeout);
        waiting.Cancel();
        // Closed while it waited (review M3): no message on a closed window.
        if (accepted || IsDisposed) return;
        if (first != node.Address)
        {
            Say.Message(this, Texte.M3);
            CloseNow();
            return;
        }
        address = node.Address.Result;
        if (address == null)
        {
            Say.Message(this, Say.WithLines(Texte.M2Start, node.Recent.Last(40), Texte.M2End));
            CloseNow();
            return;
        }
        origin = new Uri(address).GetLeftPart(UriPartial.Authority);
        node.Ended = OnNodeEnded;
        if (node.Gone) OnNodeEnded(node.ExitCode);
        try
        {
            await web.EnsureCoreWebView2Async(null);
        }
        catch (Exception)
        {
            // Closed while WebView2 started (review M3): no next step of the ladder for a program that is ending.
            if (accepted || IsDisposed) return;
            fellBack = true;
            CloseNow();
            return;
        }
        if (accepted || IsDisposed) return;
        core = web.CoreWebView2;
        try
        {
            browser = Process.GetProcessById((int)core.BrowserProcessId);
        }
        catch (Exception) { }
        Configure(core.Settings);
        core.NavigationStarting += OnNavigationStarting;
        core.NewWindowRequested += OnNewWindow;
        core.WebMessageReceived += OnMessage;
        core.IsDefaultDownloadDialogOpenChanged += OnListChanged;
#if TRY
        core.Profile.DefaultDownloadFolderPath = Try.Downloads;
        CoreWebView2 own = core;
        core.NavigationCompleted += delegate(object sender, CoreWebView2NavigationCompletedEventArgs a) { Try.Navigated(this, own, a.IsSuccess); };
#endif
        core.Navigate(address);
    }

    /** As B2: no developer tools, no status bar, nothing saved for forms; zoom and the context menu stay. */
    static void Configure(CoreWebView2Settings settings)
    {
        settings.AreDevToolsEnabled = false;
        settings.IsStatusBarEnabled = false;
        settings.IsPasswordAutosaveEnabled = false;
        settings.IsGeneralAutofillEnabled = false;
        settings.IsZoomControlEnabled = true;
        settings.AreDefaultContextMenusEnabled = true;
    }

    bool Own(string uri)
    {
        return origin != null && uri != null && uri.StartsWith(origin + "/", StringComparison.Ordinal);
    }

    /** Only the program's own address in the window; any other is stopped and, http or https, opened outside. */
    void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (Own(e.Uri)) return;
        e.Cancel = true;
#if TRY
        Try.Cancelled(e.Uri);
#endif
        Outside.Open(e.Uri, true);
    }

    /** A foreign new window opens outside; an own one (a download) goes to an invisible helper window (B5). */
    void OnNewWindow(object sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        if (!Own(e.Uri))
        {
            e.Handled = true;
            Outside.Open(e.Uri, false);
            return;
        }
        OpenHelper(e, e.GetDeferral());
    }

    async void OpenHelper(CoreWebView2NewWindowRequestedEventArgs e, CoreWebView2Deferral deferral)
    {
        var helper = new HelperWindow(this);
        helpers.Add(helper);
        helper.FormClosed += delegate { helpers.Remove(helper); };
        try
        {
            helper.Show(this);
            // The same environment and InPrivate: the helper has the session's cookie, the default browser would not.
            CoreWebView2ControllerOptions options = core.Environment.CreateCoreWebView2ControllerOptions();
            options.IsInPrivateModeEnabled = true;
            await helper.Web.EnsureCoreWebView2Async(core.Environment, options);
            CoreWebView2 inner = helper.Web.CoreWebView2;
            Configure(inner.Settings);
            inner.NavigationStarting += OnNavigationStarting;
            inner.NewWindowRequested += OnNewWindow;
#if TRY
            inner.Profile.DefaultDownloadFolderPath = Try.Downloads;
#endif
            inner.DownloadStarting += delegate(object sender, CoreWebView2DownloadStartingEventArgs a)
            {
                // Closed at once, the helper would cancel the download (measured): it stays invisible until the end.
                helper.Downloading = true;
#if TRY
                Try.DownloadStarting(helper);
#endif
                // The list "Downloads" of WebView2 belongs to the view the download started in, and the helper is
                // invisible: the window shows its own, which shows the downloads of the same profile (review I2), but
                // only while it is in front (decided now, before WebView2 opens that list by itself).
                ShowDownloads();
                CoreWebView2DownloadOperation operation = a.DownloadOperation;
                operation.StateChanged += delegate
                {
                    if (operation.State == CoreWebView2DownloadState.InProgress) return;
#if TRY
                    Try.DownloadEnded(operation.ResultFilePath, operation.State.ToString());
#endif
                    if (!helper.IsDisposed) helper.Close();
                };
            };
            inner.NavigationCompleted += delegate(object sender, CoreWebView2NavigationCompletedEventArgs a)
            {
                if (helper.Downloading || helper.IsDisposed) return;
                // An answer with an error (or a page) is shown as a tab would show it; a download ends this navigation
                // with ConnectionAborted before DownloadStarting, and anything else ends the helper.
                if (a.HttpStatusCode >= 400 || a.IsSuccess)
                {
                    helper.Opacity = 1;
#if TRY
                    Try.HelperShown(helper, a.HttpStatusCode);
#else
                    helper.Activate();
#endif
                }
                else if (a.WebErrorStatus != CoreWebView2WebErrorStatus.ConnectionAborted)
                {
                    helper.Close();
                }
            };
            e.NewWindow = inner;
            e.Handled = true;
        }
        catch (Exception)
        {
            e.Handled = true;
            if (!helper.IsDisposed) helper.Close();
        }
        finally
        {
            deferral.Complete();
        }
    }

    /**
     * The list "Downloads" takes the keyboard when it opens, so it never pulls the owner out of another program: it opens
     * at once only while the window (or a window it owns, as the list) has the foreground, else when the window is next
     * activated, once. WebView2 opens it by itself a moment after the download began, in front of any program
     * (measured, also with Handled): while it waits, the window closes it at once and gives the foreground back.
     */
    void ShowDownloads()
    {
        if (core == null) return;
        IntPtr foreground = GetForegroundWindow();
        bool active = OwnWindow(foreground);
#if TRY
        Try.ListDecision(active);
#endif
        if (active)
        {
            BeginInvoke(new Action(delegate
            {
                if (core != null) core.OpenDefaultDownloadDialog();
            }));
            return;
        }
        listWaiting = true;
        giveBack = foreground;
        // Still open from before, it would stay open over the new download: closed, so that it shows only when asked.
        if (core.IsDefaultDownloadDialogOpen) core.CloseDefaultDownloadDialog();
    }

    /** The window itself or a window it owns, as its list "Downloads" or a helper. */
    bool OwnWindow(IntPtr window)
    {
        return window != IntPtr.Zero && (window == Handle || GetAncestor(window, 3) == Handle);
    }

    void OnListChanged(object sender, object e)
    {
        if (!listWaiting || core == null || !core.IsDefaultDownloadDialogOpen) return;
        core.CloseDefaultDownloadDialog();
        if (giveBack != IntPtr.Zero && OwnWindow(GetForegroundWindow())) SetForegroundWindow(giveBack);
#if TRY
        Try.ListClosed();
#endif
    }

    /** Activated also comes without the foreground (measured: when a helper closes); only a real one counts. */
    void OnActivatedWindow(object sender, EventArgs e)
    {
        bool inFront = OwnWindow(GetForegroundWindow());
#if TRY
        Try.Log("fenster aktiviert, vorn " + inFront);
#endif
        if (inFront) OpenWaitingList();
    }

    void OpenWaitingList()
    {
        if (!listWaiting) return;
        listWaiting = false;
        giveBack = IntPtr.Zero;
        BeginInvoke(new Action(delegate
        {
            if (core != null) core.OpenDefaultDownloadDialog();
        }));
    }

#if TRY
    /** The TRY window never really becomes active: the try runs what a real activation runs, and says so in its log. */
    public void TryActivated()
    {
        OpenWaitingList();
    }
#endif

    /** The page says when a restore begins and ends (B2.7); only the own page is heard. */
    void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (!Own(e.Source)) return;
        string message;
        try
        {
            message = e.TryGetWebMessageAsString();
        }
        catch (ArgumentException)
        {
            return;
        }
        if (message == RestoreOn) restoring = true;
        else if (message == RestoreOff) restoring = false;
#if TRY
        Try.Said(message);
#endif
    }

    /** Node ended by itself: quietly with code 0 ("Beenden"), else M4 with its last lines (B3.1). */
    void OnNodeEnded(int code)
    {
        if (Interlocked.Exchange(ref nodeEndSeen, 1) == 1) return;
        try
        {
            BeginInvoke(new Action(delegate
            {
                if (accepted) return;
                if (code != 0) Say.Message(this, Say.WithLines(Texte.M4Start, node.Recent.Last(5), Texte.M4End));
                CloseNow();
            }));
        }
        catch (Exception) { }
    }

    void CloseNow()
    {
        accepted = true;
        Close();
    }

    /** M5 while a restore runs and the owner closes (B3.2); never at the shutdown of Windows. Then invisible (B3.3). */
    void OnClosing(object sender, FormClosingEventArgs e)
    {
        if (!accepted && !node.Gone && restoring && e.CloseReason != CloseReason.WindowsShutDown)
        {
            if (!Say.Ask(this, Texte.M5))
            {
                e.Cancel = true;
                return;
            }
        }
        accepted = true;
        Hide();
    }

    /** B3.3 and B3.4: the helpers and WebView2 freed, then Node's input closed and Node awaited. */
    void OnClosed(object sender, FormClosedEventArgs e)
    {
        node.Ended = null;
        foreach (Form helper in helpers.ToArray()) helper.Dispose();
        helpers.Clear();
        core = null;
        web.Dispose();
        if (fellBack) return;
        node.CloseInput();
        node.EndWithin(Programm.NodeEndWaitMs);
    }
}

/** The invisible helper window of a new window of the own page (B5): 640×360 over the window when it shows itself. */
class HelperWindow : Form
{
    public readonly WebView2 Web = new WebView2();
    public bool Downloading;

    public HelperWindow(Form owner)
    {
        Text = Texte.Title;
        BackColor = Look.Background;
        ShowInTaskbar = false;
        Opacity = 0;
        StartPosition = FormStartPosition.Manual;
        float scale = owner.DeviceDpi / 96f;
        var size = new Size((int)(640 * scale), (int)(360 * scale));
        Rectangle over = owner.Bounds;
        Bounds = new Rectangle(over.Left + (over.Width - size.Width) / 2, over.Top + (over.Height - size.Height) / 2, size.Width, size.Height);
        Look.SetIcon(this);
        Web.DefaultBackgroundColor = Look.Background;
        Web.Dock = DockStyle.Fill;
        Controls.Add(Web);
    }

    /**
     * Invisible, the helper never takes the keyboard from the window (review I2): keys would go to it, and Alt+F4 would
     * close it and cancel its download. It is activated only when it shows an answer (status 400 and above).
     */
    protected override bool ShowWithoutActivation { get { return true; } }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        Look.DarkTitle(Handle);
    }
}

/** The small window of step 3 (B4.3): F1 and two buttons, 420×200, dark. */
class SmallWindow : Form
{
    readonly Node node;
    readonly string address;
    readonly string page;
    bool accepted;
    int nodeEndSeen;

    /** `address` with the one-time key: only a forwarding gets it (Forward.cs). */
    public SmallWindow(Node node, string address)
    {
        this.node = node;
        this.address = address;
        page = new Uri(address).GetLeftPart(UriPartial.Authority) + "/";
        Text = Texte.Title;
        BackColor = Look.Background;
        ForeColor = Look.Text;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.Manual;
        Point pointer = Cursor.Position;
        float scale = Look.ScaleAt(pointer);
        Rectangle area = Screen.FromPoint(pointer).WorkingArea;
        ClientSize = new Size((int)(420 * scale), (int)(200 * scale));
        Location = new Point(area.Left + (area.Width - Width) / 2, area.Top + (area.Height - Height) / 2);
        Look.SetIcon(this);
        int margin = (int)(16 * scale);
        int buttonHeight = (int)(44 * scale);
        var text = new Label();
        text.Text = Texte.F1;
        text.ForeColor = Look.Text;
        text.Font = new Font("Segoe UI", 10.5f);
        text.Location = new Point(margin, margin);
        text.Size = new Size(ClientSize.Width - 2 * margin, ClientSize.Height - 3 * margin - buttonHeight);
        Controls.Add(text);
        Button quit = ButtonOf(Texte.F1Quit, scale);
        quit.Location = new Point(ClientSize.Width - margin - quit.Width, ClientSize.Height - margin - buttonHeight);
        quit.Click += delegate { Close(); };
        Controls.Add(quit);
        Button open = ButtonOf(Texte.F1Open, scale);
        open.Location = new Point(quit.Left - margin / 2 - open.Width, quit.Top);
        // While the key is unused (the browser never reached the first forwarding), a new forwarding; then the page
        // itself, which knows the browser by its cookie (review M5).
        open.Click += delegate { Ladder.OpenInBrowser(Forward.Used ? page : Forward.Start(this.address, Programm.AddressWaitMs)); };
        Controls.Add(open);
        FormClosing += delegate
        {
            accepted = true;
            Hide();
        };
        FormClosed += delegate
        {
            node.Ended = null;
            node.CloseInput();
            node.EndWithin(Programm.NodeEndWaitMs);
        };
    }

    static Button ButtonOf(string text, float scale)
    {
        var button = new Button();
        button.Text = text;
        button.FlatStyle = FlatStyle.Flat;
        button.BackColor = Look.Panel;
        button.ForeColor = Look.Text;
        button.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
        button.AutoSize = true;
        button.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        button.Padding = new Padding((int)(10 * scale), (int)(6 * scale), (int)(10 * scale), (int)(6 * scale));
        button.MinimumSize = new Size(0, (int)(44 * scale));
        button.Size = button.GetPreferredSize(Size.Empty);
        return button;
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        Look.DarkTitle(Handle);
    }

    protected override void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        node.Ended = OnNodeEnded;
        if (node.Gone) OnNodeEnded(node.ExitCode);
    }

    void OnNodeEnded(int code)
    {
        if (Interlocked.Exchange(ref nodeEndSeen, 1) == 1) return;
        try
        {
            BeginInvoke(new Action(delegate
            {
                if (accepted) return;
                if (code != 0) Say.Message(this, Say.WithLines(Texte.M4Start, node.Recent.Last(5), Texte.M4End));
                accepted = true;
                Close();
            }));
        }
        catch (Exception) { }
    }
}
