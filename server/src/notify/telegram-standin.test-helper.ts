import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';

// A stand-in for Telegram's Bot API (the two methods the app calls: sendMessage and getUpdates), in node:https on
// 127.0.0.1 with a port the system gives and a test certificate. Only tests load it; no test and no code talks to the
// real Telegram, and the build leaves *.test-helper.ts out. Like Telegram it carries the token in the path, and its
// error answers repeat the whole path in `description`: a sender that passed that text on would give the token away.

export interface TelegramCall { method: string; path: string; token: string; action: string; body: unknown }
export interface TelegramStandInOptions {
  token: string;
  tls: { key: string; cert: string };
  /** The chats the bot may write to; Vorgabe ['4711']. */
  chats?: string[];
  /** The chats that blocked the bot or never started it. */
  blocked?: string[];
  /** What getUpdates answers in `result`; Vorgabe []. */
  updates?: unknown[];
  /** Für Fehlerfälle der Tests: Antwortcode, Weiterleitung, Übergröße, Schweigen, Abbruch, ein eigener Text. */
  answer?: (call: TelegramCall) =>
    { status?: number; redirect?: string; bodyBytes?: number; silent?: boolean; reset?: boolean; text?: string } | undefined;
}
export interface TelegramStandIn { host: string; port: number; calls: TelegramCall[]; close(): Promise<void> }

const CHUNK = Buffer.alloc(16_384, 0x20);

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    request.on('data', (part: Buffer) => parts.push(part));
    request.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    request.on('error', () => resolve(''));
  });
}

function send(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  response.end(text);
}

function json(response: ServerResponse, status: number, value: unknown): void {
  send(response, status, JSON.stringify(value));
}

/** Writes `bytes` blanks (valid leading white space of a JSON text) in chunks, and stops when the client goes away. */
function bigAnswer(response: ServerResponse, status: number, bytes: number): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  let left = bytes;
  const pump = (): void => {
    if (response.destroyed || response.writableEnded) return;
    if (left <= 0) {
      response.end('{"ok":true,"result":[]}');
      return;
    }
    const size = Math.min(left, CHUNK.length);
    left -= size;
    response.write(CHUNK.subarray(0, size), () => setImmediate(pump));
  };
  pump();
}

export async function startTelegramStandIn(options: TelegramStandInOptions): Promise<TelegramStandIn> {
  const chats = options.chats ?? ['4711'];
  const blocked = options.blocked ?? [];
  const calls: TelegramCall[] = [];
  const sockets = new Set<Socket>();

  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    void (async () => {
      const text = await readBody(request);
      let body: unknown;
      try {
        body = text === '' ? undefined : JSON.parse(text);
      } catch {
        body = text;
      }
      const path = request.url ?? '/';
      const parts = /^\/bot([^/]*)\/([A-Za-z]+)(?:\?.*)?$/.exec(path);
      const call: TelegramCall = { method: request.method ?? 'GET', path, token: parts?.[1] ?? '', action: parts?.[2] ?? '', body };
      calls.push(call);
      /** As Telegram answers a failure; the path, and so the token, is part of the text on purpose. */
      const refuse = (status: number, words: string): void =>
        json(response, status, { ok: false, error_code: status, description: `${words} (${path})` });

      const special = options.answer?.(call);
      if (special?.silent) return;
      if (special?.reset) {
        request.socket.destroy();
        return;
      }
      if (special?.redirect !== undefined) {
        response.writeHead(special.status ?? 302, { Location: special.redirect, 'Content-Length': 0 });
        response.end();
        return;
      }
      if (special?.bodyBytes !== undefined) {
        bigAnswer(response, special.status ?? 200, special.bodyBytes);
        return;
      }
      if (special?.text !== undefined) {
        send(response, special.status ?? 200, special.text);
        return;
      }
      if (special?.status !== undefined) {
        refuse(special.status, 'answer of the stand-in');
        return;
      }

      if (parts === null) {
        refuse(404, 'Not Found');
        return;
      }
      if (call.token !== options.token) {
        refuse(401, 'Unauthorized');
        return;
      }
      if (call.action === 'getUpdates') {
        json(response, 200, { ok: true, result: options.updates ?? [] });
        return;
      }
      if (call.action === 'sendMessage' && call.method === 'POST') {
        const chat = String((body as { chat_id?: unknown } | undefined)?.chat_id ?? '');
        if (blocked.includes(chat)) refuse(403, 'Forbidden: bot was blocked by the user');
        else if (!chats.includes(chat)) refuse(400, 'Bad Request: chat not found');
        else json(response, 200, { ok: true, result: { message_id: calls.length, chat: { id: Number(chat) } } });
        return;
      }
      refuse(404, 'Not Found');
    })();
  };

  const server = createServer({ key: options.tls.key, cert: options.tls.cert }, handler);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  return {
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
