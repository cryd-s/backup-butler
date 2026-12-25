import type { EmailSettings, HaServicesResult, HaSettings, NotifyFailureCode, PushKind, PushSettings, TelegramChatsResult, TelegramSettings } from '../api-types.ts';
import { listHaServices, sendHa } from './ha.ts';
import { sendPush } from './push.ts';
import { sendEmail } from './smtp.ts';
import { findTelegramChats, sendTelegram } from './telegram.ts';

// The ways a message leaves the app (Design 9, 10, 12): e-mail over the app's own SMTP sender, Home Assistant
// over its REST interface, Telegram over its Bot API, and ntfy, Gotify and Discord (push.ts). The bodies of the senders are in smtp.ts, ha.ts,
// telegram.ts and push.ts; this file is the one door to them.

export interface OutgoingMessage { subject: string; body: string; shortBody: string }
export interface EmailConfig { kind: 'email'; settings: EmailSettings; password: string | null; pinnedCert: string | null; serverName: string }
export interface HaConfig { kind: 'ha'; settings: HaSettings; token: string; pinnedCert: string | null }
/** `token`: the bot token; it is part of the address Telegram is called at, so it never goes anywhere but to the sender. */
export interface TelegramConfig { kind: 'telegram'; settings: TelegramSettings; token: string }
/** `token`: null only where none is set (ntfy without an access key). */
export interface PushConfig { kind: PushKind; settings: PushSettings; token: string | null }
export type ChannelConfig = EmailConfig | HaConfig | TelegramConfig | PushConfig;
export interface SendFailure { code: NotifyFailureCode; certificate?: { sha256: string } }
export type SendResult = { ok: true } | { ok: false; failure: SendFailure };
export interface HaAccess { address: string; token: string; pinnedCert: string | null }
export interface Channels {
  send(channel: ChannelConfig, message: OutgoingMessage): Promise<SendResult>;
  haServices(access: HaAccess): Promise<HaServicesResult>;
  /** „Chat finden": the chats that wrote to the bot of this token. */
  telegramChats(token: string): Promise<TelegramChatsResult>;
}

/** Design 9.3, Spalte „dauerhaft": ja. */
export const PERMANENT_FAILURES: ReadonlySet<NotifyFailureCode> = new Set<NotifyFailureCode>([
  'mail_tls_failed', 'mail_cert_untrusted', 'mail_cert_name', 'mail_cert_expired', 'mail_cert_changed', 'mail_no_starttls',
  'mail_auth_unsupported', 'mail_auth_failed', 'mail_auth_required', 'mail_sender_refused', 'mail_recipient_refused',
  'mail_refused',
  'ha_tls_failed', 'ha_cert_untrusted', 'ha_cert_name', 'ha_cert_expired', 'ha_cert_changed', 'ha_not_ha',
  'ha_token_refused', 'ha_forbidden', 'ha_service_missing', 'ha_no_services',
  // Telegram: what only the user can put right. A failed handshake is not among them: the host is fixed, so it is the
  // network on the way (a sign-in page of a router, a wrong clock), and that may pass.
  'telegram_token_refused', 'telegram_chat_not_found', 'telegram_blocked',
  'push_token_refused', 'push_not_found',
]);

/** Runs `call`; whatever it throws, synchronously or as a rejection, becomes `fallback`. The error itself is dropped. */
async function guarded<T>(call: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await call();
  } catch {
    return fallback;
  }
}

/**
 * Ruft sendEmail, sendHa, sendTelegram, listHaServices, findTelegramChats; wirft nie (ein Fehler wird mail_protocol,
 * ha_error bzw. telegram_error; the error itself, whose text could hold an address, is dropped).
 */
export function realChannels(): Channels {
  return {
    send(channel, message) {
      if (channel.kind === 'email') return guarded<SendResult>(() => sendEmail(channel, message), { ok: false, failure: { code: 'mail_protocol' } });
      if (channel.kind === 'ha') return guarded<SendResult>(() => sendHa(channel, message), { ok: false, failure: { code: 'ha_error' } });
      if (channel.kind === 'telegram') return guarded<SendResult>(() => sendTelegram(channel, message), { ok: false, failure: { code: 'telegram_error' } });
      return guarded<SendResult>(() => sendPush(channel, message), { ok: false, failure: { code: 'push_error' } });
    },
    haServices(access) {
      return guarded<HaServicesResult>(() => listHaServices(access), { ok: false, failure: { code: 'ha_error' } });
    },
    telegramChats(token) {
      return guarded<TelegramChatsResult>(() => findTelegramChats(token), { ok: false, failure: { code: 'telegram_error' } });
    },
  };
}
