import { pipeline, Transform } from 'node:stream';
import type { FastifyReply } from 'fastify';
import type { OpenDownload } from '../restore/reader.ts';
import { WindowsZipError } from '../restore/windows-zip.ts';

// Sending a download (Spec 3.3, Herunterladen) as the answer of a request, shared by the app and the program for the
// PC: the bytes of restic's dump, counted, under a header that names the file safely. What the download means for the
// log, each caller decides in `onEnd`.

/**
 * `attachment; filename="<only [A-Za-z0-9._ -], else _>"; filename*=UTF-8''<encodeURIComponent, with ' ( ) * encoded>`:
 * no line break, no quotation mark and nothing beyond ASCII can leave the header's value (RFC 6266, RFC 8187).
 */
export function contentDisposition(name: string): string {
  const whole = name.toWellFormed();
  const ascii = whole.replace(/[^A-Za-z0-9._ -]/g, '_');
  const encoded = encodeURIComponent(whole).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** True when the User-Agent names Windows (/\bWindows\b/); undefined or anything else: false (Spec E2). */
export function windowsAsking(userAgent: string | undefined): boolean {
  return typeof userAgent === 'string' && /\bWindows\b/.test(userAgent);
}

/**
 * Whether a download that failed ended because its browser went. The ZIP for Windows tells it by itself: `reader_gone`
 * is its reader going after restic had ended, any other WindowsZipError the ZIP stopping on its own. In either case the
 * answer is closed before `done` rejects (by the browser that went, or by the ZIP destroying its stream), and `done`
 * rejects only after restic's end, so the route may already have taken a closed answer for a browser that went; the
 * kind decides, not that order. windowsZip cannot tell a failure inside its writer from its reader going, so such a
 * failure after restic's end also comes as `reader_gone` and is logged as a cancel. Everything else as the route saw
 * it (`browser.gone`).
 */
function wentAway(err: unknown, browser: { gone: boolean }): boolean {
  if (err instanceof WindowsZipError) return err.kind === 'reader_gone';
  return browser.gone;
}

/**
 * How a download ended: every byte sent after restic ended well, the browser went first, or it failed (restic failed,
 * or the ZIP for Windows stopped on its own: too_large, tar_format, tar_order).
 */
export type DownloadEnd = { kind: 'sent'; bytes: number } | { kind: 'gone' } | { kind: 'failed'; error: unknown };

/**
 * Sends `opened.call.stream` as the answer (the headers of the answer, content-type, content-disposition). The lease
 * leaves once restic has ended, in every case, whatever is still on its way to the browser. A download that fails
 * after the head was sent ends with the connection destroyed, so the browser reports it and keeps no cut-off file as
 * complete (Q5). `onEnd` is called exactly once, unless something fails after restic ended and before it (destroying
 * the answer threw): then `onUnexpected` gets that error instead, as it gets an error thrown by `onEnd` (the app logs
 * it as „unerwartet beendet", as before). `browser` as the route keeps it: `gone` once the browser went before the answer
 * was finished, `settled` (set here) once restic's end was seen.
 */
export function streamDownload(
  reply: FastifyReply, opened: OpenDownload, browser: { gone: boolean; settled: boolean }, onEnd: (end: DownloadEnd) => void,
  onUnexpected?: (err: unknown) => void,
): void {
  const { call, lease, name, zip } = opened;
  const leave = (): void => lease.leave();
  // Restic has ended: the lease leaves at once. Registered before anything below can throw (M9).
  call.done.then(leave, leave);

  let bytes = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  reply.hijack();
  const res = reply.raw;
  // The headers every answer carries (security, no-store), set by the first hook.
  for (const [header, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) res.setHeader(header, value);
  }
  res.setHeader('content-type', zip ? 'application/zip' : 'application/octet-stream');
  res.setHeader('content-disposition', contentDisposition(name));
  res.writeHead(200);
  // Ends the answer only when restic's stream ended (after exit code 0); a stream destroyed without an end destroys
  // the answer, and an answer that closes (the browser went) destroys the stream, which ends restic.
  const sent = new Promise<boolean>((resolve) => {
    pipeline(call.stream, counted, res, (err) => resolve(err === undefined || err === null));
  });

  call.done.then(
    async () => {
      // Every byte has passed the count once the answer has ended.
      const whole = await sent;
      browser.settled = true;
      // Not whole: the browser went after restic had ended, before it had every byte.
      onEnd(whole ? { kind: 'sent', bytes } : { kind: 'gone' });
    },
    (err: unknown) => {
      browser.settled = true;
      if (!res.destroyed) res.destroy(err instanceof Error ? err : undefined);
      onEnd(wentAway(err, browser) ? { kind: 'gone' } : { kind: 'failed', error: err });
    },
  ).catch((err: unknown) => {
    try {
      onUnexpected?.(err);
    } catch {
      // Nothing is left to tell.
    }
  });
}
