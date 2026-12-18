import { createServer as createHttp, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttps } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';

// A stand-in for Home Assistant (Design 12, 19, N1): the three addresses the app calls, in plain node:http or
// node:https on 127.0.0.1 with a port the system gives. Only tests and the click-through load it; it is not part of
// the product (the build leaves *.test-helper.ts out).

export interface HaCall { method: string; path: string; authorization: string | undefined; body: unknown }
export interface HaStandInOptions {
  token: string;
  /** Namen unter domain notify; Vorgabe ['mobile_app_testhandy', 'persistent_notification', 'send_message']. */
  services?: string[];
  /** 'object' (Vorgabe) oder 'list': die zwei Formen von GET /api/services (U3). */
  servicesShape?: 'object' | 'list';
  tls?: { key: string; cert: string };
  /** Für Fehlerfälle der Tests: Antwortcode, Weiterleitung, Übergröße, Schweigen je Pfad. */
  answer?: (call: HaCall) => { status?: number; redirect?: string; bodyBytes?: number; silent?: boolean } | undefined;
}
export interface HaStandIn { url: string; calls: HaCall[]; close(): Promise<void> }

const DEFAULT_SERVICES = ['mobile_app_testhandy', 'persistent_notification', 'send_message'];
const CHUNK = Buffer.alloc(16_384, 0x20);

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    request.on('data', (part: Buffer) => parts.push(part));
    request.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    request.on('error', () => resolve(''));
  });
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const text = JSON.stringify(value);
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  response.end(text);
}

/** Writes `bytes` blanks (valid leading white space of a JSON text) in chunks, and stops when the client goes away. */
function bigAnswer(response: ServerResponse, status: number, bytes: number): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  let left = bytes;
  const pump = (): void => {
    if (response.destroyed || response.writableEnded) return;
    if (left <= 0) {
      response.end('{}');
      return;
    }
    const size = Math.min(left, CHUNK.length);
    left -= size;
    response.write(CHUNK.subarray(0, size), () => setImmediate(pump));
  };
  pump();
}

export async function startHaStandIn(options: HaStandInOptions): Promise<HaStandIn> {
  const services = options.services ?? DEFAULT_SERVICES;
  const shape = options.servicesShape ?? 'object';
  const calls: HaCall[] = [];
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
      const path = (request.url ?? '/').split('?')[0] ?? '/';
      const call: HaCall = { method: request.method ?? 'GET', path, authorization: request.headers.authorization, body };
      calls.push(call);

      const special = options.answer?.(call);
      if (special?.silent) return;
      if (special?.redirect !== undefined) {
        response.writeHead(special.status ?? 302, { Location: special.redirect, 'Content-Length': 0 });
        response.end();
        return;
      }
      if (special?.bodyBytes !== undefined) {
        bigAnswer(response, special.status ?? 200, special.bodyBytes);
        return;
      }
      if (special?.status !== undefined) {
        json(response, special.status, { message: 'answer of the stand-in' });
        return;
      }

      if (call.authorization !== `Bearer ${options.token}`) {
        json(response, 401, { message: 'Unauthorized' });
        return;
      }
      if (call.method === 'GET' && path === '/api/') {
        json(response, 200, { message: 'API running.' });
        return;
      }
      if (call.method === 'GET' && path === '/api/services') {
        const named = shape === 'list' ? services : Object.fromEntries(services.map((name) => [name, { fields: {} }]));
        json(response, 200, [{ domain: 'notify', services: named }, { domain: 'light', services: shape === 'list' ? ['turn_on'] : { turn_on: {} } }]);
        return;
      }
      const sending = /^\/api\/services\/notify\/([^/]+)$/.exec(path);
      if (call.method === 'POST' && sending?.[1] !== undefined) {
        if (services.includes(decodeURIComponent(sending[1]))) json(response, 200, []);
        else json(response, 404, { message: 'Service not found.' });
        return;
      }
      json(response, 404, { message: '404: Not Found' });
    })();
  };

  const server: Server = options.tls === undefined ? createHttp(handler) : createHttps({ key: options.tls.key, cert: options.tls.cert }, handler);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `${options.tls === undefined ? 'http' : 'https'}://127.0.0.1:${port}`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
