// The forwarding of the steps 2 and 3 of the ladder (B4). Without WebView2, so that program/window/build.test.ts can
// translate it on its own and try it.

using System;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

/**
 * A forwarding of one request on 127.0.0.1 for the steps 2 and 3: the browser gets its address, which carries no key,
 * and is sent on to the address with the key once (303). So the key is never an argument of a browser that stays open.
 *
 * The address of the forwarding has a secret path, 32 random bytes in base64url (review M1): a port on 127.0.0.1 is open
 * to every account of the PC, the browser's argument only to the owner's. Only `GET /<secret>` is sent on; any other
 * request gets 404 and the forwarding goes on. It ends after the one 303, or after `ms`.
 */
static class Forward
{
    static int used;

    /** True once a forwarding has sent the browser on to the address with the key. */
    public static bool Used { get { return Volatile.Read(ref used) == 1; } }

    /** Starts a forwarding to `address` for at most `ms`; its address, with the secret path. */
    public static string Start(string address, int ms)
    {
        string secret = Secret();
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        int port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var thread = new Thread(delegate() { Serve(listener, address, "GET /" + secret + " ", ms); });
        thread.IsBackground = true;
        thread.Start();
        return "http://127.0.0.1:" + port + "/" + secret;
    }

    /** 32 random bytes in base64url without padding: 43 characters. */
    static string Secret()
    {
        var bytes = new byte[32];
        using (var random = new RNGCryptoServiceProvider()) random.GetBytes(bytes);
        return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }

    static void Serve(TcpListener listener, string address, string request, int ms)
    {
        DateTime until = DateTime.UtcNow.AddMilliseconds(ms);
        try
        {
            while (DateTime.UtcNow < until)
            {
                if (!listener.Pending())
                {
                    Thread.Sleep(50);
                    continue;
                }
                if (Answer(listener.AcceptTcpClient(), address, request)) break;
            }
        }
        catch (Exception) { }
        finally
        {
            listener.Stop();
        }
    }

    /** Answers one request: 303 to `address` for `request`, else 404. True when the 303 went out. */
    static bool Answer(TcpClient client, string address, string request)
    {
        try
        {
            using (client)
            {
                client.ReceiveTimeout = 5000;
                client.SendTimeout = 5000;
                NetworkStream stream = client.GetStream();
                string head = HeadOf(stream);
                if (head == null) return false;
                bool right = head.StartsWith(request, StringComparison.Ordinal);
                string answer = right
                    ? "HTTP/1.1 303 See Other\r\nLocation: " + address + "\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    : "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                byte[] bytes = Encoding.ASCII.GetBytes(answer);
                // Marked before the browser can have the answer: whoever asks Used after it sees true.
                if (right) Volatile.Write(ref used, 1);
                stream.Write(bytes, 0, bytes.Length);
                return right;
            }
        }
        catch (Exception)
        {
            return false;
        }
    }

    /** The head of a request, up to its empty line (at most 8 KB); null when none came. */
    static string HeadOf(NetworkStream stream)
    {
        var head = new StringBuilder();
        var buffer = new byte[1024];
        try
        {
            while (head.Length < 8192)
            {
                int read = stream.Read(buffer, 0, buffer.Length);
                if (read <= 0) break;
                head.Append(Encoding.ASCII.GetString(buffer, 0, read));
                if (head.ToString().Contains("\r\n\r\n")) return head.ToString();
            }
        }
        catch (Exception) { }
        return null;
    }
}
