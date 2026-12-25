import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

// One POST whose answer is only its status (Etappe 21), for the sign of life (ping.ts) and for ntfy, Gotify and Discord
// (push.ts). The address or a header may hold a secret, so nothing of them ever leaves this file: no URL, no request, no
// error of node (only its `code` is read) and no word of the answer. No redirect is followed, and the certificate is
// checked against the known authorities; nothing can be trusted by hand.

export type PostFailure = 'address_unknown' | 'unreachable' | 'timeout' | 'tls_failed' | 'error';
export type PostResult = { status: number } | { failure: PostFailure };
/** `ca`: for tests only. */
export interface PostOptions { connectMs: number; totalMs: number; ca?: string | undefined }

/** The codes node:tls gives a certificate it refuses. */
const CERTIFICATE = /^(?:CERT_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_|HOSTNAME_MISMATCH|INVALID_|PATH_LENGTH_|ERR_OSSL_)/;

/** What a failure of the connection is, from the `code` of the error alone; its text is never read. */
export function failureOfError(error: unknown): PostFailure {
  const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA' || code === 'EAI_NONAME') return 'address_unknown';
  if (code === 'ETIMEDOUT') return 'timeout';
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'EADDRNOTAVAIL'].includes(code)) return 'unreachable';
  if (code.startsWith('ERR_SSL') || code.startsWith('ERR_TLS') || code === 'EPROTO' || CERTIFICATE.test(code)) return 'tls_failed';
  return 'error';
}

/**
 * An address of a server as it is stored: http or https, no user and no password, no query and no fragment, no slash at
 * the end; null when the text is no such address.
 */
export function serverAddressOf(text: string, max: number): string | null {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.length > max || /[\s\u0000-\u001f\u007f?#]/.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username !== '' || url.password !== '') return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** Never rejects. */
export function postOnce(address: string, headers: Record<string, string>, payload: string, options: PostOptions): Promise<PostResult> {
  return new Promise<PostResult>((resolve) => {
    let settled = false;
    let connected = false;
    let destroy = (): void => {};
    const timers: NodeJS.Timeout[] = [];
    const finish = (result: PostResult): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      destroy();
      resolve(result);
    };
    const fail = (failure: PostFailure): void => finish({ failure });
    timers.push(setTimeout(() => fail('timeout'), options.totalMs));
    timers.push(setTimeout(() => { if (!connected) fail('timeout'); }, options.connectMs));
    try {
      const url = new URL(address);
      const secure = url.protocol === 'https:';
      const req = (secure ? httpsRequest : httpRequest)(url, {
        method: 'POST', agent: false, headers: { ...headers, 'Content-Length': Buffer.byteLength(payload) },
        ...(secure && options.ca !== undefined ? { ca: options.ca } : {}),
      }, (res) => finish({ status: res.statusCode ?? 0 }));
      destroy = () => { req.destroy(); };
      req.on('socket', (socket) => {
        socket.once(secure ? 'secureConnect' : 'connect', () => { connected = true; });
      });
      // Stays after the end: destroy() may still raise an error nobody else would take.
      req.on('error', (error) => fail(failureOfError(error)));
      req.end(payload);
    } catch {
      fail('error');
    }
  });
}
