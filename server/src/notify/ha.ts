import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import type { HaServicesResult, NotifyFailureCode } from '../api-types.ts';
import { HA_CONNECT_MS, HA_MAX_BODY_BYTES, HA_TOTAL_MS } from '../limits.ts';
import type { HaAccess, HaConfig, OutgoingMessage, SendFailure, SendResult } from './channel.ts';
import { UNTRUSTED } from './smtp.ts';
import { notifyTexts } from './texts.ts';

// Home Assistant over its REST interface (Design 12), with node:http and node:https only: no redirect is followed,
// the certificate can be pinned, and what Home Assistant (or node:tls) says in words is never read out or passed on;
// only a NotifyFailureCode leaves this file.

export interface HaOptions { ca?: string; connectMs?: number; totalMs?: number; maxBodyBytes?: number }

/** A name under notify as saving takes it (notify-routes.ts SERVICE): it becomes part of the address that is called. */
const SERVICE = /^[A-Za-z0-9_]+$/;
/** The most entries „Liste laden" offers. */
const MAX_SERVICES = 500;

interface Reply { status: number; headers: IncomingHttpHeaders; body: string | null; overLimit: boolean }
type Called = { ok: true; reply: Reply } | { ok: false; failure: SendFailure };

function failure(code: NotifyFailureCode, certificate?: { sha256: string }): { ok: false; failure: SendFailure } {
  return { ok: false, failure: certificate === undefined ? { code } : { code, certificate } };
}

/** The code of a failure of the connection; the error text itself is dropped. */
function codeOfError(error: unknown): NotifyFailureCode {
  const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA' || code === 'EAI_NONAME') return 'ha_address_unknown';
  if (code === 'ETIMEDOUT') return 'ha_timeout';
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'EADDRNOTAVAIL'].includes(code)) return 'ha_unreachable';
  if (code.startsWith('ERR_SSL') || code.startsWith('ERR_TLS') || code === 'EPROTO') return 'ha_tls_failed';
  if (code.startsWith('HPE_')) return 'ha_not_ha';
  return 'ha_error';
}

/**
 * Decides at the end of the handshake whether the token may be sent to this certificate (Design 10.2, 12), as smtp.ts
 * judges it: pinned, only the fingerprint counts (trimmed, any case); trusting is offered only where no known authority
 * signed it (UNTRUSTED); every other refusal is ha_tls_failed. Exported for its test.
 */
export function judgeCertificate(socket: TLSSocket, pinnedCert: string | null): { ok: true } | { ok: false; failure: SendFailure } {
  const sha256 = socket.getPeerCertificate().fingerprint256 as string | undefined;
  if (typeof sha256 !== 'string' || sha256 === '') return failure('ha_tls_failed');
  if (pinnedCert !== null) {
    return sha256.toUpperCase() === pinnedCert.trim().toUpperCase() ? { ok: true } : failure('ha_cert_changed', { sha256 });
  }
  if (socket.authorized) return { ok: true };
  const error = socket.authorizationError as unknown;
  const reason = typeof error === 'string' ? error : String((error as { code?: unknown } | null)?.code ?? '');
  if (UNTRUSTED.has(reason)) return failure('ha_cert_untrusted', { sha256 });
  if (reason === 'CERT_HAS_EXPIRED' || reason === 'CERT_NOT_YET_VALID') return failure('ha_cert_expired');
  if (reason === 'ERR_TLS_CERT_ALTNAME_INVALID') return failure('ha_cert_name');
  return failure('ha_tls_failed');
}

/** One request: connect (and check the certificate), send, read the status and, when asked, a bounded body. */
function call(
  access: HaAccess, method: 'GET' | 'POST', path: string, payload: string | null, readBody: boolean, options: HaOptions,
): Promise<Called> {
  return new Promise<Called>((resolve) => {
    let settled = false;
    let socket: Socket | undefined;
    const timers: NodeJS.Timeout[] = [];
    const finish = (result: Called): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      socket?.destroy();
      resolve(result);
    };
    const fail = (code: NotifyFailureCode): void => finish(failure(code));

    let target: URL;
    try {
      target = new URL(access.address);
    } catch {
      fail('ha_address_unknown');
      return;
    }
    const secure = target.protocol === 'https:';
    if (!secure && target.protocol !== 'http:') {
      fail('ha_address_unknown');
      return;
    }
    const host = target.hostname.replace(/^\[|\]$/g, '');
    const port = Number(target.port === '' ? (secure ? 443 : 80) : target.port);

    timers.push(setTimeout(() => fail('ha_timeout'), options.totalMs ?? HA_TOTAL_MS));
    timers.push(setTimeout(() => { if (!connected) fail('ha_timeout'); }, options.connectMs ?? HA_CONNECT_MS));
    let connected = false;

    const send = (): void => {
      connected = true;
      const open = socket;
      if (open === undefined) return;
      const headers: Record<string, string | number> = {
        Authorization: `Bearer ${access.token}`,
        Accept: 'application/json',
      };
      if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const limit = options.maxBodyBytes ?? HA_MAX_BODY_BYTES;
      try {
        const req = httpRequest({
          method, path, headers, host, port, createConnection: () => open,
        }, (res) => {
          const status = res.statusCode ?? 0;
          if (!readBody || status !== 200) {
            finish({ ok: true, reply: { status, headers: res.headers, body: null, overLimit: false } });
            return;
          }
          const parts: Buffer[] = [];
          let size = 0;
          res.on('data', (part: Buffer) => {
            size += part.length;
            if (size > limit) finish({ ok: true, reply: { status, headers: res.headers, body: null, overLimit: true } });
            else parts.push(part);
          });
          res.on('end', () => finish({ ok: true, reply: { status, headers: res.headers, body: Buffer.concat(parts).toString('utf8'), overLimit: false } }));
          res.on('error', (error) => fail(codeOfError(error)));
        });
        req.on('error', (error) => fail(codeOfError(error)));
        req.end(payload ?? undefined);
      } catch {
        fail('ha_error');
      }
    };

    if (secure) {
      const tls = tlsConnect({
        host, port, rejectUnauthorized: false, ...(isIP(host) === 0 ? { servername: host } : {}),
        ...(options.ca === undefined ? {} : { ca: options.ca }),
      });
      socket = tls;
      tls.on('error', (error) => fail(codeOfError(error)));
      tls.once('secureConnect', () => {
        // Nothing may leave this listener (review M1): whatever the verdict throws is a failed handshake.
        let verdict: ReturnType<typeof judgeCertificate>;
        try {
          verdict = judgeCertificate(tls, access.pinnedCert);
        } catch {
          verdict = failure('ha_tls_failed');
        }
        if (verdict.ok) send();
        else finish(verdict);
      });
    } else {
      const plain = netConnect({ host, port });
      socket = plain;
      plain.on('error', (error) => fail(codeOfError(error)));
      plain.once('connect', send);
    }
    socket.once('close', () => fail('ha_unreachable'));
  });
}

/** The code a status of Home Assistant stands for in every call; null when the call must look at it itself. */
function commonFailure(status: number): NotifyFailureCode | null {
  if (status === 401) return 'ha_token_refused';
  if (status === 403) return 'ha_forbidden';
  if (status >= 300 && status < 400) return 'ha_not_ha';
  if (status >= 500) return 'ha_error';
  return null;
}

function parseJson(text: string | null): { ok: true; value: unknown } | { ok: false } {
  if (text === null) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export async function sendHa(config: HaConfig, message: OutgoingMessage, options: HaOptions = {}): Promise<SendResult> {
  const service = config.settings.service;
  if (service === '') return failure('ha_service_missing');
  const access: HaAccess = { address: config.settings.address, token: config.token, pinnedCert: config.pinnedCert };
  const payload = JSON.stringify({ title: message.subject, message: message.shortBody });
  const answer = await call(access, 'POST', `/api/services/notify/${encodeURIComponent(service)}`, payload, false, options);
  if (!answer.ok) return answer;
  const { status } = answer.reply;
  if (status >= 200 && status < 300) return { ok: true };
  if (status === 400 || status === 404) return failure('ha_service_missing');
  return failure(commonFailure(status) ?? 'ha_error');
}

/** GET /api/, dann GET /api/services (Design 12); label über notifyTexts.haServiceLabel, Handy-Apps zuerst. */
export async function listHaServices(access: HaAccess, options: HaOptions = {}): Promise<HaServicesResult> {
  const hello = await call(access, 'GET', '/api/', null, true, options);
  if (!hello.ok) return hello;
  if (hello.reply.status !== 200) return failure(commonFailure(hello.reply.status) ?? 'ha_not_ha');
  const greeting = parseJson(hello.reply.body);
  const isHa = greeting.ok && typeof greeting.value === 'object' && greeting.value !== null && 'message' in greeting.value;
  if (hello.reply.overLimit || !isHa) return failure('ha_not_ha');

  const listed = await call(access, 'GET', '/api/services', null, true, options);
  if (!listed.ok) return listed;
  if (listed.reply.status !== 200) return failure(commonFailure(listed.reply.status) ?? 'ha_not_ha');
  const parsed = parseJson(listed.reply.body);
  if (listed.reply.overLimit || !parsed.ok || !Array.isArray(parsed.value)) return failure('ha_not_ha');

  // Only names saving takes (SERVICE), each once (review M8); a Set, so that a huge answer costs no quadratic time.
  const names = new Set<string>();
  for (const entry of parsed.value as unknown[]) {
    if (typeof entry !== 'object' || entry === null || (entry as { domain?: unknown }).domain !== 'notify') continue;
    const inside = (entry as { services?: unknown }).services;
    const found = Array.isArray(inside) ? inside : typeof inside === 'object' && inside !== null ? Object.keys(inside) : [];
    for (const name of found) if (typeof name === 'string' && name !== 'send_message' && SERVICE.test(name)) names.add(name);
  }
  if (names.size === 0) return failure('ha_no_services');
  const phones = [...names].filter((name) => name.startsWith('mobile_app_')).sort();
  const others = [...names].filter((name) => !name.startsWith('mobile_app_')).sort();
  return {
    ok: true,
    services: [...phones, ...others].slice(0, MAX_SERVICES).map((service) => ({ service, label: notifyTexts.haServiceLabel(service) })),
  };
}
