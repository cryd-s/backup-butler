import type { NotifyFailureCode, PushKind, PushSettings } from '../api-types.ts';
import { PUSH_ADDRESS_MAX, PUSH_CONNECT_MS, PUSH_MESSAGE_MAX, PUSH_TOTAL_MS } from '../limits.ts';
import type { OutgoingMessage, PushConfig, SendResult } from './channel.ts';
import { cutShort } from './compose.ts';
import { postOnce, serverAddressOf } from './post.ts';

// ntfy, Gotify and Discord (Etappe 21): each one POST of a JSON text, sent by post.ts. The secret is the access key of
// ntfy (only where the server asks for one), the key of the application at Gotify, and at Discord the end of the webhook
// address (<id>/<key>), which is all somebody needs to write into the channel. Only a NotifyFailureCode leaves this file.

export const PUSH_KINDS = ['ntfy', 'gotify', 'discord'] as const satisfies readonly PushKind[];

export function isPushKind(value: unknown): value is PushKind {
  return (PUSH_KINDS as readonly unknown[]).includes(value);
}

/** The name of a topic as ntfy takes it: it stands in the JSON, never in the path. */
export const NTFY_TOPIC = /^[A-Za-z0-9_-]{1,64}$/;
/** A key becomes a header: visible ASCII only. */
const HEADER_KEY = /^[\x21-\x7e]{1,300}$/;
const DISCORD_WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v[0-9]{1,2}\/)?webhooks\/([0-9]{1,20}\/[A-Za-z0-9_-]{20,200})\/?$/;
const DISCORD_SECRET = /^[0-9]{1,20}\/[A-Za-z0-9_-]{20,200}$/;

/** The secret as it is stored (Discord: only the end of the webhook address), or null when it has not the right form. */
export function pushSecretOf(kind: PushKind, typed: string): string | null {
  const text = typed.trim();
  if (kind === 'discord') return DISCORD_WEBHOOK.exec(text)?.[1] ?? null;
  return HEADER_KEY.test(text) ? text : null;
}

export function pushAddressOf(text: string): string | null {
  return serverAddressOf(text, PUSH_ADDRESS_MAX);
}

/** For tests only; the app itself gives none of these. */
export interface PushOptions { ca?: string; connectMs?: number; totalMs?: number; discord?: string }

interface Call { address: string; headers: Record<string, string>; body: unknown }

/** The call of a message, or the failure when what is stored cannot be used (a document not written by this app). */
function callOf(kind: PushKind, settings: PushSettings, token: string | null, message: OutgoingMessage, discord: string): Call | NotifyFailureCode {
  const title = message.subject;
  const text = cutShort(message.shortBody, PUSH_MESSAGE_MAX);
  if (kind === 'discord') {
    if (token === null || !DISCORD_SECRET.test(token)) return 'push_token_refused';
    // No name of a folder may call somebody (@everyone) or bring a preview of a link.
    return { address: `${discord}/api/webhooks/${token}`, headers: {}, body: { content: `${cutShort(title, 300)}\n\n${text}`, allowed_mentions: { parse: [] }, flags: 4 } };
  }
  const address = pushAddressOf(settings.address);
  if (address === null) return 'push_address_unknown';
  if (token !== null && !HEADER_KEY.test(token)) return 'push_token_refused';
  if (kind === 'gotify') {
    if (token === null) return 'push_token_refused';
    return { address: `${address}/message`, headers: { 'X-Gotify-Key': token }, body: { title, message: text, priority: 5 } };
  }
  if (!NTFY_TOPIC.test(settings.topic)) return 'push_not_found';
  return {
    address: `${address}/`, headers: token === null ? {} : { Authorization: `Bearer ${token}` }, body: { topic: settings.topic, title, message: text },
  };
}

export async function sendPush(config: PushConfig, message: OutgoingMessage, options: PushOptions = {}): Promise<SendResult> {
  const failed = (code: NotifyFailureCode): SendResult => ({ ok: false, failure: { code } });
  const call = callOf(config.kind, config.settings, config.token, message, options.discord ?? 'https://discord.com');
  if (typeof call === 'string') return failed(call);
  const answer = await postOnce(call.address, { 'Content-Type': 'application/json', ...call.headers }, JSON.stringify(call.body), {
    connectMs: options.connectMs ?? PUSH_CONNECT_MS, totalMs: options.totalMs ?? PUSH_TOTAL_MS, ca: options.ca,
  });
  if ('failure' in answer) return failed(`push_${answer.failure}`);
  const { status } = answer;
  if (status >= 200 && status < 300) return { ok: true };
  if (status === 401 || status === 403) return failed('push_token_refused');
  if (status === 404) return failed('push_not_found');
  return failed(status === 429 ? 'push_busy' : 'push_error');
}
