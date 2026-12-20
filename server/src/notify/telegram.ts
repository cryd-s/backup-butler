import { request as httpRequest } from 'node:http';
import { isIP } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import type { NotifyFailureCode, TelegramChat, TelegramChatsResult } from '../api-types.ts';
import {
  TELEGRAM_CHAT_LABEL_MAX, TELEGRAM_CONNECT_MS, TELEGRAM_MAX_BODY_BYTES, TELEGRAM_MAX_CHATS, TELEGRAM_MESSAGE_MAX, TELEGRAM_TOTAL_MS,
} from '../limits.ts';
import type { OutgoingMessage, SendFailure, SendResult, TelegramConfig } from './channel.ts';
import { cutShort } from './compose.ts';

// Telegram over its Bot API, with node:tls and node:http only, as ha.ts does it for Home Assistant. The one host is
// TELEGRAM_HOST over HTTPS; its certificate is checked against the known authorities like any other, nothing is pinned
// and nothing can be trusted by hand. No redirect is followed.
//
// The Bot API carries the bot token IN THE PATH of the address (/bot<token>/…). So nothing that could hold the address
// ever leaves this file or is kept in it: no URL, no request, no error of node (only its `code` is read, never its
// message or cause), and no text of Telegram: of an answer that is not a success only the status is read, the body
// with Telegram's `description` is not even taken off the line. Only a NotifyFailureCode leaves this file.

export const TELEGRAM_HOST = 'api.telegram.org';
const TELEGRAM_PORT = 443;

/** For tests only (a stand-in on 127.0.0.1 with a test authority); the app itself gives none of these. */
export interface TelegramOptions { host?: string; port?: number; ca?: string; connectMs?: number; totalMs?: number; maxBodyBytes?: number }

/**
 * A bot token as @BotFather gives it: the number of the bot, a colon, letters, digits, `_` and `-`. Nothing else may
 * stand in it, because it becomes part of the path: no `/`, `?`, `#`, blank or line break.
 */
export const TELEGRAM_TOKEN = /^[0-9]{1,20}:[A-Za-z0-9_-]{10,200}$/;
/** The number of a chat (negative for a group or a channel), or `@name` of a public channel. */
export const TELEGRAM_CHAT_ID = /^(?:-?[0-9]{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

/** What may hold a chat in an update of getUpdates. */
const CHAT_HOLDERS = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'my_chat_member'] as const;
/** The codes node:tls gives a certificate it refuses. */
const CERTIFICATE = /^(?:CERT_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_|HOSTNAME_MISMATCH|INVALID_|PATH_LENGTH_|ERR_OSSL_)/;
/** Control characters, line and paragraph separators, and the marks that turn the direction of writing. */
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

interface Reply { status: number; body: string | null; overLimit: boolean }
type Called = { ok: true; reply: Reply } | { ok: false; failure: SendFailure };

function failure(code: NotifyFailureCode): { ok: false; failure: SendFailure } {
  return { ok: false, failure: { code } };
}

/** The code of a failure of the connection, from the `code` of the error alone; its text is never read. Exported for its test. */
export function codeOfError(error: unknown): NotifyFailureCode {
  const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA' || code === 'EAI_NONAME') return 'telegram_address_unknown';
  if (code === 'ETIMEDOUT') return 'telegram_timeout';
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'EADDRNOTAVAIL'].includes(code)) return 'telegram_unreachable';
  if (code.startsWith('ERR_SSL') || code.startsWith('ERR_TLS') || code === 'EPROTO' || CERTIFICATE.test(code)) return 'telegram_tls_failed';
  return 'telegram_error';
}

/**
 * One request: connect, let node:tls check the certificate, send, read the status and, when asked and the status is
 * 200, a bounded body. `action` is one of the two fixed names; the token is checked by the callers before.
 */
function call(
  token: string, method: 'GET' | 'POST', action: 'sendMessage' | 'getUpdates?limit=100&timeout=0', payload: string | null, readBody: boolean,
  options: TelegramOptions,
): Promise<Called> {
  return new Promise<Called>((resolve) => {
    let settled = false;
    let socket: TLSSocket | undefined;
    const timers: NodeJS.Timeout[] = [];
    const finish = (result: Called): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      socket?.destroy();
      resolve(result);
    };
    const fail = (code: NotifyFailureCode): void => finish(failure(code));

    const host = options.host ?? TELEGRAM_HOST;
    const port = options.port ?? TELEGRAM_PORT;
    let connected = false;
    timers.push(setTimeout(() => fail('telegram_timeout'), options.totalMs ?? TELEGRAM_TOTAL_MS));
    timers.push(setTimeout(() => { if (!connected) fail('telegram_timeout'); }, options.connectMs ?? TELEGRAM_CONNECT_MS));

    const send = (open: TLSSocket): void => {
      connected = true;
      const headers: Record<string, string | number> = { Host: port === TELEGRAM_PORT ? host : `${host}:${port}`, Accept: 'application/json' };
      if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const limit = options.maxBodyBytes ?? TELEGRAM_MAX_BODY_BYTES;
      try {
        const req = httpRequest({
          method, path: `/bot${token}/${action}`, headers, setHost: false, createConnection: () => open,
        }, (res) => {
          const status = res.statusCode ?? 0;
          if (!readBody || status !== 200) {
            // Nothing of the body is read: an answer that is not a success holds Telegram's own words.
            finish({ ok: true, reply: { status, body: null, overLimit: false } });
            return;
          }
          const parts: Buffer[] = [];
          let size = 0;
          res.on('data', (part: Buffer) => {
            size += part.length;
            if (size > limit) finish({ ok: true, reply: { status, body: null, overLimit: true } });
            else parts.push(part);
          });
          res.on('end', () => finish({ ok: true, reply: { status, body: Buffer.concat(parts).toString('utf8'), overLimit: false } }));
          res.on('error', (error) => fail(codeOfError(error)));
        });
        req.on('error', (error) => fail(codeOfError(error)));
        req.end(payload ?? undefined);
      } catch {
        fail('telegram_error');
      }
    };

    try {
      // rejectUnauthorized stays at its default (true): node:tls ends the handshake itself when the certificate is not
      // signed by a known authority, has expired or names another host.
      const tls = tlsConnect({
        host, port, ...(isIP(host) === 0 ? { servername: host } : {}), ...(options.ca === undefined ? {} : { ca: options.ca }),
      });
      socket = tls;
      tls.on('error', (error) => fail(codeOfError(error)));
      tls.once('secureConnect', () => {
        // Belt and braces: the token goes only to a certificate node:tls has accepted.
        if (tls.authorized) send(tls);
        else fail('telegram_tls_failed');
      });
      tls.once('close', () => fail('telegram_unreachable'));
    } catch {
      fail('telegram_error');
    }
  });
}

/** The code a status of Telegram stands for in both calls; null when the call must look at it itself. */
function commonFailure(status: number): NotifyFailureCode | null {
  // 404 is what Telegram answers to a token it cannot read at all: the two names of the methods are fixed.
  if (status === 401 || status === 404) return 'telegram_token_refused';
  if (status === 429) return 'telegram_busy';
  return null;
}

/**
 * Subject, an empty line and the short form of the message (the one Home Assistant gets), as plain text: no parse mode,
 * so nothing in a name of a folder or a destination can be read as formatting, and nothing needs escaping.
 */
export async function sendTelegram(config: TelegramConfig, message: OutgoingMessage, options: TelegramOptions = {}): Promise<SendResult> {
  if (!TELEGRAM_TOKEN.test(config.token)) return failure('telegram_token_refused');
  const chatId = config.settings.chatId;
  if (!TELEGRAM_CHAT_ID.test(chatId)) return failure('telegram_chat_not_found');
  const text = cutShort(`${message.subject}\n\n${message.shortBody}`, TELEGRAM_MESSAGE_MAX);
  // No preview of a link: Telegram would fetch whatever looks like an address in the text.
  // The number of a chat goes as a number (it has at most 52 bits), `@name` of a public channel as a text.
  const numbered = chatId.startsWith('@') ? Number.NaN : Number(chatId);
  const payload = JSON.stringify({ chat_id: Number.isSafeInteger(numbered) ? numbered : chatId, text, link_preview_options: { is_disabled: true } });
  const answer = await call(config.token, 'POST', 'sendMessage', payload, false, options);
  if (!answer.ok) return answer;
  const { status } = answer.reply;
  if (status >= 200 && status < 300) return { ok: true };
  if (status === 400) return failure('telegram_chat_not_found');
  if (status === 403) return failure('telegram_blocked');
  return failure(commonFailure(status) ?? 'telegram_error');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A name without anything that is not seen, in one line, cut; '' when nothing is left. */
function clean(text: unknown): string {
  if (typeof text !== 'string') return '';
  const plain = text.replace(UNSEEN, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(plain).slice(0, TELEGRAM_CHAT_LABEL_MAX).join('').trim();
}

/** The title of a group or a channel, else first and last name, else `@name`; '' when Telegram names nothing. */
function labelOf(chat: Record<string, unknown>): string {
  const title = clean(chat.title);
  if (title !== '') return title;
  const person = clean(`${clean(chat.first_name)} ${clean(chat.last_name)}`);
  if (person !== '') return person;
  const username = clean(chat.username);
  return username === '' ? '' : clean(`@${username}`);
}

/**
 * „Chat finden": the chats that wrote to the bot, from getUpdates, the one that wrote last first, each once. Read only:
 * without `offset` nothing is confirmed, so the bot loses no update, and without `allowed_updates` what the bot gets
 * stays as it is. A bot that another program reads (a webhook, or another getUpdates) answers 409: telegram_in_use.
 */
export async function findTelegramChats(token: string, options: TelegramOptions = {}): Promise<TelegramChatsResult> {
  if (!TELEGRAM_TOKEN.test(token)) return failure('telegram_token_refused');
  const answer = await call(token, 'GET', 'getUpdates?limit=100&timeout=0', null, true, options);
  if (!answer.ok) return failure(answer.failure.code);
  const { status, body, overLimit } = answer.reply;
  if (status === 409) return failure('telegram_in_use');
  if (status !== 200) return failure(commonFailure(status) ?? 'telegram_error');
  if (overLimit || body === null) return failure('telegram_error');
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return failure('telegram_error');
  }
  if (!isObject(parsed) || parsed.ok !== true || !Array.isArray(parsed.result)) return failure('telegram_error');

  const chats = new Map<string, TelegramChat>();
  const updates = parsed.result as unknown[];
  for (let index = updates.length - 1; index >= 0 && chats.size < TELEGRAM_MAX_CHATS; index -= 1) {
    const update = updates[index];
    if (!isObject(update)) continue;
    for (const holder of CHAT_HOLDERS) {
      const held = update[holder];
      const chat = isObject(held) ? held.chat : undefined;
      if (!isObject(chat) || typeof chat.id !== 'number' || !Number.isSafeInteger(chat.id)) continue;
      const id = String(chat.id);
      if (!chats.has(id) && chats.size < TELEGRAM_MAX_CHATS) chats.set(id, { id, label: labelOf(chat) });
    }
  }
  if (chats.size === 0) return failure('telegram_no_chats');
  return { ok: true, chats: [...chats.values()] };
}
