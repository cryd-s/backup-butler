// Node with program.mjs --window, as the window starts and ends it (B2.3, B3.4). Without WebView2, so that
// program/window/build.test.ts can translate it on its own and try it.

using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

/** Node with program.mjs --window: hidden, its lines read, its input its lifeline (B2.3, B3.4). */
class Node
{
    /**
     * After the end of Node's process, how long the window still waits for its last lines. A child that inherited Node's
     * output may hold it open: then its end is not seen from the output (review M4), and this wait ends it.
     */
    const int LastLinesWaitMs = 1000;
    /** How long the window waits for taskkill when it ends Node with all it started (review M2). */
    const int TreeEndWaitMs = 5000;

    public readonly Process Process;
    /** The last 40 lines the window may keep (Lines.Keep): for M2 and M4. */
    public readonly Recent Recent = new Recent(40);
    /** Called once, on a thread of its own, when Node has ended, with its exit code; set and cleared by a window. */
    public volatile Action<int> Ended;
    readonly TaskCompletionSource<string> address = new TaskCompletionSource<string>();
    readonly ManualResetEvent outputRead = new ManualResetEvent(false);
    readonly ManualResetEvent errorRead = new ManualResetEvent(false);
    volatile bool gone;
    int exitCode;
    int finished;

    Node(Process process)
    {
        Process = process;
    }

    /** The address with the one-time key; null when Node ended before it named one. */
    public Task<string> Address { get { return address.Task; } }
    public bool Gone { get { return gone; } }
    public int ExitCode { get { return exitCode; } }

    public static Node Start(string programm)
    {
        var start = new ProcessStartInfo(Path.Combine(programm, "node.exe"), "\"" + Path.Combine(programm, "program.mjs") + "\" --window");
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardInput = true;
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        start.StandardOutputEncoding = new UTF8Encoding(false);
        start.StandardErrorEncoding = new UTF8Encoding(false);
        start.WorkingDirectory = programm;
        // As Wiederherstellen.cmd: sixteen threads for file calls (program/src/main.ts).
        start.EnvironmentVariables["UV_THREADPOOL_SIZE"] = "16";
        var node = new Node(Process.Start(start));
        // The end of the process too, not only the end of its output (review M4).
        node.Process.Exited += delegate { node.OnExited(); };
        node.Process.EnableRaisingEvents = true;
        var output = new Thread(node.ReadOutput);
        output.IsBackground = true;
        output.Start();
        var error = new Thread(node.ReadError);
        error.IsBackground = true;
        error.Start();
        return node;
    }

    void ReadOutput()
    {
        try
        {
            string line;
            while ((line = Process.StandardOutput.ReadLine()) != null)
            {
                if (line.StartsWith(Lines.WindowPrefix, StringComparison.Ordinal)) address.TrySetResult(line.Substring(Lines.WindowPrefix.Length));
                else Recent.Add(line);
            }
        }
        catch (Exception) { }
        outputRead.Set();
        errorRead.WaitOne(5000);
        Finish();
    }

    /** Node's process has ended: its last lines are awaited a little, then it counts as ended (review M4). */
    void OnExited()
    {
        outputRead.WaitOne(LastLinesWaitMs);
        errorRead.WaitOne(LastLinesWaitMs);
        Finish();
    }

    /** Once, from the end of the output or of the process, whichever comes first. */
    void Finish()
    {
        if (Interlocked.Exchange(ref finished, 1) == 1) return;
        try
        {
            Process.WaitForExit();
            exitCode = Process.ExitCode;
        }
        catch (Exception)
        {
            exitCode = -1;
        }
        gone = true;
        address.TrySetResult(null);
        Action<int> ended = Ended;
        if (ended != null) ended(exitCode);
    }

    void ReadError()
    {
        try
        {
            string line;
            while ((line = Process.StandardError.ReadLine()) != null) Recent.Add(line);
        }
        catch (Exception) { }
        errorRead.Set();
    }

    /** The request to end (B3.4): Node sees the end of its input and runs through its end(). */
    public void CloseInput()
    {
        try
        {
            Process.StandardInput.Close();
        }
        catch (Exception) { }
    }

    /**
     * Waits up to `ms` for the end; ends Node by force when it is still there (B3.4), with all it started (restic,
     * rclone; review M2). True when it ended by itself.
     */
    public bool EndWithin(int ms)
    {
        try
        {
            if (Process.WaitForExit(ms)) return true;
            EndTree();
            if (!Process.HasExited) Process.Kill();
            Process.WaitForExit(5000);
        }
        catch (Exception) { }
        return false;
    }

    /** taskkill /PID <Node> /T /F, by its absolute path in System32, hidden, awaited at most TreeEndWaitMs. */
    void EndTree()
    {
        try
        {
            var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + Process.Id + " /T /F");
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            using (Process taskkill = Process.Start(start)) taskkill.WaitForExit(TreeEndWaitMs);
        }
        catch (Exception) { }
    }
}
