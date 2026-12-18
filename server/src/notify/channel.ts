import type { EmailSettings, HaServicesResult, HaSettings, NotifyFailureCode } from '../api-types.ts';
import { listHaServices, sendHa } from './ha.ts';
import { sendEmail } from './smtp.ts';

// The two ways a message leaves the app (Design 9, 10, 12): e-mail over the app's own SMTP sender and Home Assistant
// over its REST interface. The bodies of the senders are in smtp.ts and ha.ts; this file is the one door to them.

export interface OutgoingMessage { subject: string; body: string; shortBody: string }
export interface EmailConfig { kind: 'email'; settings: EmailSettings; password: string | null; pinnedCert: string | null; serverName: string }
export interface HaConfig { kind: 'ha'; settings: HaSettings; token: string; pinnedCert: string | null }
export type ChannelConfig = EmailConfig | HaConfig;
export interface SendFailure { code: NotifyFailureCode; certificate?: { sha256: string } }
export type SendResult = { ok: true } | { ok: false; failure: SendFailure };
export interface HaAccess { address: string; token: string; pinnedCert: string | null }
export interface Channels {
  send(channel: ChannelConfig, message: OutgoingMessage): Promise<SendResult>;
  haServices(access: HaAccess): Promise<HaServicesResult>;
}

/** Design 9.3, Spalte „dauerhaft": ja. */
export const PERMANENT_FAILURES: ReadonlySet<NotifyFailureCode> = new Set<NotifyFailureCode>([
  'mail_tls_failed', 'mail_cert_untrusted', 'mail_cert_name', 'mail_cert_expired', 'mail_cert_changed', 'mail_no_starttls',
  'mail_auth_unsupported', 'mail_auth_failed', 'mail_auth_required', 'mail_sender_refused', 'mail_recipient_refused',
  'mail_refused',
  'ha_tls_failed', 'ha_cert_untrusted', 'ha_cert_name', 'ha_cert_expired', 'ha_cert_changed', 'ha_not_ha',
  'ha_token_refused', 'ha_forbidden', 'ha_service_missing', 'ha_no_services',
]);

/** Runs `call`; whatever it throws, synchronously or as a rejection, becomes `fallback`. The error itself is dropped. */
async function guarded<T>(call: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await call();
  } catch {
    return fallback;
  }
}

/** Ruft sendEmail, sendHa, listHaServices; wirft nie (ein Fehler wird mail_protocol bzw. ha_error). */
export function realChannels(): Channels {
  return {
    send(channel, message) {
      return channel.kind === 'email'
        ? guarded<SendResult>(() => sendEmail(channel, message), { ok: false, failure: { code: 'mail_protocol' } })
        : guarded<SendResult>(() => sendHa(channel, message), { ok: false, failure: { code: 'ha_error' } });
    },
    haServices(access) {
      return guarded<HaServicesResult>(() => listHaServices(access), { ok: false, failure: { code: 'ha_error' } });
    },
  };
}
