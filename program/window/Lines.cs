// What the window remembers of the program's lines, and how it names the address (N7). Without WebView2, so that
// program/window/build.test.ts can translate it on its own and check it.
//
// The one-time key in the address (`?k=…`) is never remembered, shown or written: the line `UB-ADRESSE <address>` is no
// line to remember, and neither is any other with `?k=` in it. Where the window names the address (the log of --check),
// it names it without its query.

using System;
using System.Collections.Generic;

static class Lines
{
    /** The start of the program's line for the window (WINDOW_LINE_PREFIX in program/src/window-mode.ts). */
    public const string WindowPrefix = "UB-ADRESSE ";

    /** False for the line for the window and for every line with `?k=`; true for every other line. */
    public static bool Keep(string line)
    {
        if (line == null) return false;
        return !line.StartsWith(WindowPrefix, StringComparison.Ordinal) && line.IndexOf("?k=", StringComparison.Ordinal) < 0;
    }

    /** The address up to its `?`: without the one-time key. */
    public static string WithoutKey(string url)
    {
        if (url == null) return null;
        int at = url.IndexOf('?');
        return at < 0 ? url : url.Substring(0, at);
    }
}

/** The last lines of the program that Lines.Keep lets through, at most `capacity` (40 in the window); thread-safe. */
class Recent
{
    readonly int capacity;
    readonly Queue<string> lines = new Queue<string>();
    readonly object gate = new object();

    public Recent(int capacity)
    {
        this.capacity = Math.Max(1, capacity);
    }

    public void Add(string line)
    {
        if (!Lines.Keep(line)) return;
        lock (gate)
        {
            lines.Enqueue(line);
            while (lines.Count > capacity) lines.Dequeue();
        }
    }

    /** The last `n` lines, oldest first. */
    public string[] Last(int n)
    {
        lock (gate)
        {
            string[] all = lines.ToArray();
            int count = Math.Max(0, Math.Min(n, all.Length));
            string[] last = new string[count];
            Array.Copy(all, all.Length - count, last, 0, count);
            return last;
        }
    }
}
