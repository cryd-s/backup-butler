import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { TELEGRAM_MESSAGE_MAX } from '../limits.ts';
import type { OutgoingMessage, TelegramConfig } from './channel.ts';
import {
  codeOfError, findTelegramChats, sendTelegram, TELEGRAM_CHAT_ID, TELEGRAM_HOST, TELEGRAM_TOKEN, type TelegramOptions,
} from './telegram.ts';
import { startTelegramStandIn, type TelegramStandIn, type TelegramStandInOptions } from './telegram-standin.test-helper.ts';
import { TEST_TLS } from './tls-fixtures.test-helper.ts';

// No test talks to the real Telegram: every call goes to the stand-in on 127.0.0.1. The token is made up.
const TOKEN = '000000:TEST-kein-echter-Schluessel';
const OTHER_TOKEN = '111111:TEST-ein-anderer-Schluessel';
const MESSAGE: OutgoingMessage = { subject: 'Betreff der Probe', body: 'Der lange Text', shortBody: 'Der kurze Text' };

const open: TelegramStandIn[] = [];
async function standIn(options: Partial<TelegramStandInOptions> = {}): Promise<TelegramStandIn> {
  const started = await startTelegramStandIn({ token: TOKEN, tls: TEST_TLS.server, ...options });
  open.push(started);
  return started;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((one) => one.close()));
});

const to = (telegram: TelegramStandIn, more: TelegramOptions = {}): TelegramOptions =>
  ({ host: telegram.host, port: telegram.port, ca: TEST_TLS.ca, connectMs: 2000, totalMs: 4000, ...more });
function configOf(chatId = '4711', token = TOKEN): TelegramConfig {
  return { kind: 'telegram', settings: { chatId, chatLabel: 'Testchat' }, token };
}
const failed = (code: string) => ({ ok: false, failure: { code } });

describe('sendTelegram', () => {
  it('names api.telegram.org as the one host', () => {
    expect(TELEGRAM_HOST).toBe('api.telegram.org');
  });

  it('sends subject and short text as plain text to the chat, with the token in the path only', async () => {
    const telegram = await standIn();
    expect(await sendTelegram(configOf(), MESSAGE, to(telegram))).toEqual({ ok: true });
    expect(telegram.calls).toHaveLength(1);
    expect(telegram.calls[0]).toEqual({
      method: 'POST', path: `/bot${TOKEN}/sendMessage`, token: TOKEN, action: 'sendMessage',
      body: { chat_id: 4711, text: 'Betreff der Probe\n\nDer kurze Text', link_preview_options: { is_disabled: true } },
    });
    // Plain text: no parse mode, so nothing in a name can be read as formatting.
    expect(Object.keys(telegram.calls[0]!.body as object)).not.toContain('parse_mode');
    expect(JSON.stringify(telegram.calls[0]!.body)).not.toContain(TOKEN);
  });

  it('a group (negative number) and a public channel (@name) are chats too', async () => {
    const telegram = await standIn({ chats: ['-1001234567890', '@testkanal'] });
    expect(await sendTelegram(configOf('-1001234567890'), MESSAGE, to(telegram))).toEqual({ ok: true });
    expect(await sendTelegram(configOf('@testkanal'), MESSAGE, to(telegram))).toEqual({ ok: true });
    // The number of a chat goes as a number, as the Bot API names it („Integer or String"); only `@name` is a text.
    expect(telegram.calls.map((one) => (one.body as { chat_id: unknown }).chat_id)).toEqual([-1001234567890, '@testkanal']);
  });

  it('cuts a text that is longer than Telegram takes', async () => {
    const telegram = await standIn();
    const long = Array.from({ length: 400 }, (_, i) => `Zeile ${i} mit etwas Text darin`).join('\n');
    expect(await sendTelegram(configOf(), { ...MESSAGE, shortBody: long }, to(telegram))).toEqual({ ok: true });
    const text = (telegram.calls[0]!.body as { text: string }).text;
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX);
    expect(text.startsWith('Betreff der Probe\n\nZeile 0')).toBe(true);
    expect(text.endsWith('…')).toBe(true);
  });

  it('a token or a chat that has not the form of Telegram never leaves the app', async () => {
    const telegram = await standIn();
    for (const token of ['', 'kein-schluessel', '000000:mit/schraegstrich-darin', '000000:mit?frage=zeichen1', `${TOKEN}\n`, ` ${TOKEN}`, '000000:kurz']) {
      expect(await sendTelegram(configOf('4711', token), MESSAGE, to(telegram))).toEqual(failed('telegram_token_refused'));
      expect(await findTelegramChats(token, to(telegram))).toEqual(failed('telegram_token_refused'));
    }
    for (const chat of ['', 'abc', '12 34', '4711/../x', '@a', '1'.repeat(21)]) {
      expect(await sendTelegram(configOf(chat), MESSAGE, to(telegram))).toEqual(failed('telegram_chat_not_found'));
    }
    expect(telegram.calls).toHaveLength(0);
    expect(TELEGRAM_TOKEN.test(TOKEN)).toBe(true);
    expect(TELEGRAM_CHAT_ID.test('4711')).toBe(true);
  });

  it('401 and 404 are telegram_token_refused, 400 telegram_chat_not_found, 403 telegram_blocked, 429 telegram_busy', async () => {
    const telegram = await standIn({ blocked: ['99'] });
    expect(await sendTelegram(configOf('4711', OTHER_TOKEN), MESSAGE, to(telegram))).toEqual(failed('telegram_token_refused'));
    expect(await sendTelegram(configOf('12345'), MESSAGE, to(telegram))).toEqual(failed('telegram_chat_not_found'));
    expect(await sendTelegram(configOf('99'), MESSAGE, to(telegram))).toEqual(failed('telegram_blocked'));
    const gone = await standIn({ answer: () => ({ status: 404 }) });
    expect(await sendTelegram(configOf(), MESSAGE, to(gone))).toEqual(failed('telegram_token_refused'));
    const busy = await standIn({ answer: () => ({ status: 429 }) });
    expect(await sendTelegram(configOf(), MESSAGE, to(busy))).toEqual(failed('telegram_busy'));
    expect(await findTelegramChats(TOKEN, to(busy))).toEqual(failed('telegram_busy'));
  });

  it('5xx, a conflict and a redirect are telegram_error; a redirect is not followed', async () => {
    for (const status of [500, 502, 503, 409]) {
      const telegram = await standIn({ answer: () => ({ status }) });
      expect(await sendTelegram(configOf(), MESSAGE, to(telegram))).toEqual(failed('telegram_error'));
    }
    const target = await standIn();
    const redirecting = await standIn({ answer: () => ({ redirect: `https://127.0.0.1:${target.port}/bot${TOKEN}/sendMessage` }) });
    expect(await sendTelegram(configOf(), MESSAGE, to(redirecting))).toEqual(failed('telegram_error'));
    expect(await findTelegramChats(TOKEN, to(redirecting))).toEqual(failed('telegram_error'));
    expect(target.calls).toHaveLength(0);
  });

  it('silence ends as telegram_timeout within the total limit', async () => {
    const telegram = await standIn({ answer: () => ({ silent: true }) });
    const started = Date.now();
    expect(await sendTelegram(configOf(), MESSAGE, to(telegram, { totalMs: 300 }))).toEqual(failed('telegram_timeout'));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await findTelegramChats(TOKEN, to(telegram, { totalMs: 300 }))).toEqual(failed('telegram_timeout'));
  });

  it('a connection that is refused or cut is telegram_unreachable, an unknown name telegram_address_unknown', async () => {
    const cut = await standIn({ answer: () => ({ reset: true }) });
    expect(await sendTelegram(configOf(), MESSAGE, to(cut))).toEqual(failed('telegram_unreachable'));
    const telegram = await standIn();
    const options = to(telegram);
    await telegram.close();
    expect(await sendTelegram(configOf(), MESSAGE, options)).toEqual(failed('telegram_unreachable'));
    expect(await findTelegramChats(TOKEN, options)).toEqual(failed('telegram_unreachable'));
    expect(await sendTelegram(configOf(), MESSAGE, { ...options, host: 'telegram.invalid' })).toEqual(failed('telegram_address_unknown'));
  });

  it('a certificate no known authority signed, of another name or expired is telegram_tls_failed, and nothing is sent', async () => {
    const telegram = await standIn();
    // No CA given: the system does not know the test authority. Nothing can be trusted by hand for Telegram.
    const result = await sendTelegram(configOf(), MESSAGE, to(telegram, { ca: undefined }));
    expect(result).toEqual(failed('telegram_tls_failed'));
    expect(await findTelegramChats(TOKEN, to(telegram, { ca: undefined }))).toEqual(failed('telegram_tls_failed'));
    const wrong = await standIn({ tls: TEST_TLS.wrongName });
    expect(await sendTelegram(configOf(), MESSAGE, to(wrong))).toEqual(failed('telegram_tls_failed'));
    const old = await standIn({ tls: TEST_TLS.expired });
    expect(await sendTelegram(configOf(), MESSAGE, to(old))).toEqual(failed('telegram_tls_failed'));
    expect([...telegram.calls, ...wrong.calls, ...old.calls]).toHaveLength(0);
  });

  it('the code of an error comes from its code alone, never from its words', () => {
    const withUrl = (code: string) => Object.assign(new Error(`request to https://api.telegram.org/bot${TOKEN}/sendMessage failed`), { code });
    expect(codeOfError(withUrl('ENOTFOUND'))).toBe('telegram_address_unknown');
    expect(codeOfError(withUrl('EAI_AGAIN'))).toBe('telegram_address_unknown');
    expect(codeOfError(withUrl('ETIMEDOUT'))).toBe('telegram_timeout');
    for (const code of ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'EADDRNOTAVAIL']) {
      expect(codeOfError(withUrl(code))).toBe('telegram_unreachable');
    }
    for (const code of ['ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_TLS_CERT_ALTNAME_INVALID', 'EPROTO', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
      'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
      'CERT_REVOKED', 'HOSTNAME_MISMATCH']) {
      expect(codeOfError(withUrl(code))).toBe('telegram_tls_failed');
    }
    for (const error of [withUrl('HPE_INVALID_CONSTANT'), withUrl(''), new Error(`https://api.telegram.org/bot${TOKEN}/x`), null, undefined, 'text', 7]) {
      expect(codeOfError(error)).toBe('telegram_error');
    }
  });

  it('no failure carries the token, the address or a word of Telegram', async () => {
    const results: unknown[] = [];
    // Every refusal of the stand-in repeats the path with the token in `description`, as a careless proxy might.
    for (const status of [400, 401, 403, 404, 409, 429, 500, 503]) {
      const telegram = await standIn({ answer: () => ({ status }) });
      results.push(await sendTelegram(configOf(), MESSAGE, to(telegram)), await findTelegramChats(TOKEN, to(telegram)));
    }
    const wrongToken = await standIn();
    results.push(await sendTelegram(configOf('4711', OTHER_TOKEN), MESSAGE, to(wrongToken)));
    results.push(await findTelegramChats(OTHER_TOKEN, to(wrongToken)));
    const cut = await standIn({ answer: () => ({ reset: true }) });
    results.push(await sendTelegram(configOf(), MESSAGE, to(cut)), await findTelegramChats(TOKEN, to(cut)));
    const untrusted = await standIn();
    results.push(await sendTelegram(configOf(), MESSAGE, to(untrusted, { ca: undefined })));
    const broken = await standIn({ answer: () => ({ text: `{"ok":false,"description":"/bot${TOKEN}/getUpdates"}` }) });
    results.push(await findTelegramChats(TOKEN, to(broken)));
    results.push(await sendTelegram(configOf(), MESSAGE, { ...to(cut), host: 'telegram.invalid' }));
    expect(results).toHaveLength(23);
    for (const result of results) {
      expect(Object.keys(result as object).sort()).toEqual(['failure', 'ok']);
      expect(Object.keys((result as { failure: object }).failure)).toEqual(['code']);
      const text = JSON.stringify(result);
      expect(text).toMatch(/^\{"ok":false,"failure":\{"code":"telegram_[a-z_]+"\}\}$/);
      for (const secret of [TOKEN, OTHER_TOKEN, '000000', '111111', '/bot', 'stand-in', 'Unauthorized', 'telegram.org', '127.0.0.1']) {
        expect(text).not.toContain(secret);
      }
    }
  });
});

describe('findTelegramChats', () => {
  const update = (id: number, chat: Record<string, unknown>, key = 'message') => ({ update_id: id, [key]: { message_id: id, chat, text: 'Hallo' } });

  it('asks getUpdates without changing anything at the bot, and names the chat that wrote last first', async () => {
    const telegram = await standIn({
      updates: [
        update(1, { id: 4711, type: 'private', first_name: 'Erika', last_name: 'Beispiel', username: 'erika_beispiel' }),
        update(2, { id: -1001234567890, type: 'supergroup', title: 'Familie Beispiel' }),
        update(3, { id: 4711, type: 'private', first_name: 'Erika', last_name: 'Beispiel' }),
        update(4, { id: 815, type: 'private', username: 'nur_ein_name' }),
        update(5, { id: -100777, type: 'channel', title: 'Testkanal' }, 'channel_post'),
        { update_id: 6, my_chat_member: { chat: { id: -4242, type: 'group', title: 'Neue Gruppe' } } },
        update(7, { id: 23, type: 'private' }),
      ],
    });
    expect(await findTelegramChats(TOKEN, to(telegram))).toEqual({
      ok: true,
      chats: [
        { id: '23', label: '' },
        { id: '-4242', label: 'Neue Gruppe' },
        { id: '-100777', label: 'Testkanal' },
        { id: '815', label: '@nur_ein_name' },
        { id: '4711', label: 'Erika Beispiel' },
        { id: '-1001234567890', label: 'Familie Beispiel' },
      ],
    });
    expect(telegram.calls).toHaveLength(1);
    const call = telegram.calls[0]!;
    expect(call.method).toBe('GET');
    // No offset (nothing is confirmed, so nothing is taken away from the bot) and no allowed_updates (that would change
    // what the bot gets from then on).
    expect(call.path).toBe(`/bot${TOKEN}/getUpdates?limit=100&timeout=0`);
    expect(call.body).toBeUndefined();
  });

  it('no chat wrote yet: telegram_no_chats', async () => {
    const telegram = await standIn();
    expect(await findTelegramChats(TOKEN, to(telegram))).toEqual(failed('telegram_no_chats'));
    const others = await standIn({ updates: [{ update_id: 1, poll: { id: 'x' } }, { update_id: 2 }, 'text', null, 7] });
    expect(await findTelegramChats(TOKEN, to(others))).toEqual(failed('telegram_no_chats'));
  });

  it('a refused token is telegram_token_refused, a bot another program reads is telegram_in_use', async () => {
    const telegram = await standIn();
    expect(await findTelegramChats(OTHER_TOKEN, to(telegram))).toEqual(failed('telegram_token_refused'));
    const inUse = await standIn({ answer: () => ({ status: 409 }) });
    expect(await findTelegramChats(TOKEN, to(inUse))).toEqual(failed('telegram_in_use'));
  });

  it('an answer that is not Telegram\'s is telegram_error', async () => {
    for (const text of ['kein json', '[]', '{"ok":false,"result":[]}', '{"ok":true}', '{"ok":true,"result":{}}', '']) {
      const telegram = await standIn({ answer: () => ({ text }) });
      expect(await findTelegramChats(TOKEN, to(telegram))).toEqual(failed('telegram_error'));
    }
  });

  it('cleans the names: no control characters, no line breaks, cut, and an ID only as a whole number', async () => {
    const telegram = await standIn({
      updates: [
        update(1, { id: 1.5, title: 'Bruch' }),
        update(2, { id: '12', title: 'Text als ID' }),
        update(3, { id: 2 ** 60, title: 'zu gross' }),
        update(4, { id: 31, title: 'Zeile eins\nZeile zwei\t\u0007 Ende\u202e' }),
        update(5, { id: 32, title: 'x'.repeat(500) }),
        update(6, { id: 33, title: 7, first_name: ['a'], username: 'gut_so' }),
        update(7, { id: 34, title: '   ', first_name: '  Nur ', last_name: 5 }),
      ],
    });
    const result = await findTelegramChats(TOKEN, to(telegram));
    expect(result).toEqual({
      ok: true,
      chats: [
        { id: '34', label: 'Nur' },
        { id: '33', label: '@gut_so' },
        { id: '32', label: 'x'.repeat(80) },
        { id: '31', label: 'Zeile eins Zeile zwei Ende' },
      ],
    });
  });

  it('offers at most 20 chats', async () => {
    const telegram = await standIn({ updates: Array.from({ length: 60 }, (_, i) => update(i + 1, { id: 1000 + i, title: `Chat ${i}` })) });
    const result = await findTelegramChats(TOKEN, to(telegram));
    expect(result.ok).toBe(true);
    const chats = (result as { chats: { id: string }[] }).chats;
    expect(chats).toHaveLength(20);
    expect(chats[0]!.id).toBe('1059');
  });

  it('an answer over the size limit ends without reading it whole', async () => {
    // Headers, then body chunks without end: a client that read the body whole would end as telegram_timeout.
    let written = 0;
    let endedByServer = false;
    let closedEarly!: () => void;
    const closed = new Promise<void>((resolve) => { closedEarly = resolve; });
    const server = createServer({ key: TEST_TLS.server.key, cert: TEST_TLS.server.cert }, (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      const pump = (): void => {
        if (response.destroyed) return;
        written += 1000;
        response.write(' '.repeat(1000), () => setImmediate(pump));
      };
      response.on('close', () => {
        if (!endedByServer) closedEarly();
      });
      pump();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const options: TelegramOptions = {
        host: '127.0.0.1', port: (server.address() as AddressInfo).port, ca: TEST_TLS.ca, connectMs: 10_000, totalMs: 10_000, maxBodyBytes: 2000,
      };
      expect(await findTelegramChats(TOKEN, options)).toEqual(failed('telegram_error'));
      await closed;
      expect(written).toBeGreaterThan(2000);
    } finally {
      endedByServer = true;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
