import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PushKind } from '../api-types.ts';
import { pushSecretOf, sendPush } from './push.ts';

const HOOK = `123456789/${'aB3_-'.repeat(10)}`;
const MESSAGE = { subject: 'Backup auf unraid: Fehler', body: 'lang', shortBody: 'Fotos für @everyone nicht gesichert' };

interface Call { path: string; headers: Record<string, unknown>; body: Record<string, unknown> }
let server: Server;
let base: string;
let calls: Call[];
let status: number;

beforeEach(async () => {
  calls = [];
  status = 200;
  server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on('data', (part: Buffer) => parts.push(part));
    request.on('end', () => {
      calls.push({ path: request.url ?? '', headers: request.headers, body: JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown> });
      response.statusCode = status;
      response.end('{"error":"geheime Worte des Dienstes"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));

const send = (kind: PushKind, token: string | null, topic = '', address = base) =>
  sendPush({ kind, settings: { address: kind === 'discord' ? '' : address, topic }, token }, MESSAGE, { discord: base });

describe('sendPush', () => {
  it('ntfy: the topic stands in the body; the key goes along only when there is one', async () => {
    expect(await send('ntfy', null, 'mein-thema')).toEqual({ ok: true });
    expect(await send('ntfy', 'tk_abc', 'mein-thema', `${base}/unter`)).toEqual({ ok: true });
    expect(calls[0]).toMatchObject({ path: '/', body: { topic: 'mein-thema', title: MESSAGE.subject, message: MESSAGE.shortBody } });
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[1]).toMatchObject({ path: '/unter/', headers: { authorization: 'Bearer tk_abc' } });
  });

  it('Gotify: the key goes as a header, never in the address', async () => {
    expect(await send('gotify', 'Aabc')).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: '/message', headers: { 'x-gotify-key': 'Aabc' }, body: { title: MESSAGE.subject, message: MESSAGE.shortBody } });
  });

  it('Discord: calls nobody, whatever a name says, and stays below 2000 characters', async () => {
    status = 204;
    const long = { subject: 'x'.repeat(5000), body: '', shortBody: 'y'.repeat(5000) };
    expect(await sendPush({ kind: 'discord', settings: { address: '', topic: '' }, token: HOOK }, long, { discord: base })).toEqual({ ok: true });
    expect(calls[0]).toMatchObject({ path: `/api/webhooks/${HOOK}`, body: { allowed_mentions: { parse: [] } } });
    expect(String(calls[0]!.body.content).length).toBeLessThanOrEqual(2000);
  });

  it.each([[401, 'push_token_refused'], [403, 'push_token_refused'], [404, 'push_not_found'], [429, 'push_busy'], [500, 'push_error'], [302, 'push_error']])(
    'status %i is %s, without a word of the service', async (given, code) => {
      status = given;
      expect(await send('gotify', 'Aabc')).toEqual({ ok: false, failure: { code } });
    });

  it('what cannot be used is refused before any call', async () => {
    expect(await send('gotify', null)).toEqual({ ok: false, failure: { code: 'push_token_refused' } });
    expect(await send('gotify', 'a\r\nX: y')).toEqual({ ok: false, failure: { code: 'push_token_refused' } });
    expect(await send('discord', '../../x')).toEqual({ ok: false, failure: { code: 'push_token_refused' } });
    expect(await send('ntfy', null, '../x')).toEqual({ ok: false, failure: { code: 'push_not_found' } });
    expect(await send('ntfy', null, 'x', 'file:///etc')).toEqual({ ok: false, failure: { code: 'push_address_unknown' } });
    expect(calls).toEqual([]);
  });
});

describe('pushSecretOf', () => {
  it('keeps only the end of a Discord webhook address, and takes no other host', () => {
    expect(pushSecretOf('discord', ` https://discord.com/api/webhooks/${HOOK} `)).toBe(HOOK);
    expect(pushSecretOf('discord', `https://canary.discord.com/api/v10/webhooks/${HOOK}/`)).toBe(HOOK);
    for (const wrong of [HOOK, `http://discord.com/api/webhooks/${HOOK}`, `https://discord.com.example.org/api/webhooks/${HOOK}`, `https://discord.com/api/webhooks/${HOOK}?wait=true`]) {
      expect(pushSecretOf('discord', wrong)).toBeNull();
    }
  });
  it('takes a key of visible ASCII only', () => {
    expect(pushSecretOf('ntfy', ' tk_abc ')).toBe('tk_abc');
    expect(pushSecretOf('gotify', 'schlüssel')).toBeNull();
    expect(pushSecretOf('gotify', '')).toBeNull();
  });
});
