import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type {
  ApiErrorBody, ApiErrorCode, GoogleSignInStartResponse, ProgramOpenResponse, ProgramSignInState, ProgramState, SignInStartResponse,
  StateResponse,
} from '../../server/src/api-types.ts';
import { isApiRequest, pathReadings, SECURITY_HEADERS } from '../../server/src/http/guards.ts';
import { PING_INTERVAL_MS, PROGRAM_KEY_MS } from '../../server/src/limits.ts';
import type { ProgramCore } from './core.ts';
import { frame } from './events.ts';
import { programCookieName, registerProgramGuard, sameSecret } from './guard.ts';
import { OpenError } from './open-target.ts';
import { registerRestoreRoutes } from './restore-routes.ts';
import { textsFor, type Texts } from './texts.ts';

// The program's own server: on 127.0.0.1 only, at a port the system chooses. The one-time key from the text window
// (or the address the browser was opened with) is traded once for a cookie named after the port; the guard checks
// host, origin, the request header and the cookie (guard.ts). The server sends codes, never sentences, and logs the
// name of an error, never its message.

export interface ProgramServer {
  app: FastifyInstance;
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface ProgramServerOptions {
  /** 32 random bytes as base64url; valid PROGRAM_KEY_MS from the start of the server, once. */
  key: string;
  webDir: string;
  log(line: string): void;
  /** After the answer to POST /api/program/quit. */
  onQuit(): void;
  /** With the address of the page, each time the key was traded (once). */
  onConnected(url: string): void;
  /** Milliseconds, Date.now unless a test says otherwise. */
  now?: () => number;
  /** The sentences of the program's language (main.ts reads it once); German without it. */
  texts?: Texts;
}

const PAGE = 'program.html';
// File names under assets/ carry a hash of their content.
const ASSETS_CACHE = 'public, max-age=31536000, immutable';

/**
 * The rest answer 409 (signin_port_busy, signin_code_refused, onedrive_no_drive, gdrive_client_not_found,
 * gdrive_client_wrong_type, gdrive_unreachable, gdrive_client_refused, gdrive_folder_twice among them).
 */
const OPEN_STATUS: Partial<Record<ApiErrorCode, number>> = {
  invalid_input: 400, path_not_found: 404, timed_out: 504, signin_not_found: 404, signin_failed: 500, signin_timed_out: 504,
  gdrive_signin_not_found: 404, gdrive_signin_timed_out: 504, gdrive_signin_failed: 500,
};

/** The answer for an OpenError: its code (and field), with its status. */
function refuse(reply: FastifyReply, err: OpenError): FastifyReply {
  const error: ApiErrorBody['error'] = err.field === undefined ? { code: err.code } : { code: err.code, field: err.field };
  return reply.code(OPEN_STATUS[err.code] ?? 409).send({ error } satisfies ApiErrorBody);
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' ? status : undefined;
}

/** The name only: never a message, which can name a path or quote a secret. */
function errorName(error: unknown, texts: Texts): string {
  const text = error instanceof Error ? error.name : texts.notAnError(typeof error);
  return text.replace(/\s+/g, ' ');
}

/** A GET or HEAD the page answers: outside /api, not under /assets/, no file extension. */
function isPageRequest(request: FastifyRequest): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (isApiRequest(request)) return false;
  const resolved = pathReadings(request.url)[2];
  return !/^\/assets(?:\/|$)/i.test(resolved) && !/\.[^/]*$/.test(resolved);
}

/** The value of `k` in the query, if it is given once as a plain text. */
function keyOf(request: FastifyRequest): string | null {
  const value = (request.query as Record<string, unknown> | undefined)?.k;
  return typeof value === 'string' ? value : null;
}

/** 127.0.0.1, port 0 (the system chooses), Fastify without a logger. */
export async function startProgramServer(core: ProgramCore, opts: ProgramServerOptions): Promise<ProgramServer> {
  const now = opts.now ?? Date.now;
  const started = now();
  let keyUsed = false;
  let port = 0;
  const cookie = randomBytes(32).toString('base64url');
  const texts = opts.texts ?? textsFor('de');
  const webDir = path.resolve(opts.webDir);
  // Looked at once, at the start: a missing page is answered 404, never with an error that names a path.
  const pageThere = fs.existsSync(path.join(webDir, PAGE));
  /** What ends each open stream; all of them end before the server closes, so closing never waits for a browser. */
  const openStreams = new Set<() => void>();
  /** What stops each opening that runs; all of them stop before the server closes. */
  const openings = new Set<AbortController>();

  function handleError(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
    const status = statusOf(error);
    if (status !== undefined && status >= 400 && status < 500) {
      // Not logged: the parser's message can quote the body.
      if (!isApiRequest(request)) return reply.code(status).send();
      return reply.code(400).send({ error: { code: 'invalid_input' } } satisfies ApiErrorBody);
    }
    // The route as registered, never the address asked for: it could carry the key.
    opts.log(texts.error(`${request.method} ${request.routeOptions.url ?? '-'}`, errorName(error, texts)));
    return reply.code(500).send({ error: { code: 'internal_error' } } satisfies ApiErrorBody);
  }

  const app = Fastify({
    logger: false,
    // An address the router cannot decode is answered before any hook runs.
    frameworkErrors: (error, request, reply) => {
      reply.headers(SECURITY_HEADERS);
      if (isApiRequest(request)) reply.header('cache-control', 'no-store');
      handleError(error, request, reply);
    },
  });
  app.setErrorHandler(handleError);
  // Registered first: its onRequest hook parses the cookies before the guard runs.
  app.register(fastifyCookie);
  registerProgramGuard(app, { port: () => port, cookie });

  function sendPage(request: FastifyRequest, reply: FastifyReply): FastifyReply {
    const key = request.method === 'GET' ? keyOf(request) : null;
    if (key !== null && !keyUsed && now() - started < PROGRAM_KEY_MS && sameSecret(key, opts.key)) {
      keyUsed = true;
      reply.header('set-cookie', `${programCookieName(port)}=${cookie}; HttpOnly; SameSite=Strict; Path=/`);
      opts.onConnected(`http://127.0.0.1:${port}/`);
      return reply.redirect('/', 303);
    }
    if (!pageThere) return reply.code(404).send({ error: { code: 'not_found' } } satisfies ApiErrorBody);
    // The page itself holds nothing secret; it needs no cookie.
    return reply.header('cache-control', 'no-cache').sendFile(PAGE);
  }

  app.register(fastifyStatic, {
    root: webDir,
    dotfiles: 'ignore',
    index: false,
    // A missing folder is answered 404 like a missing file.
    suppressWarning: true,
    cacheControl: false,
    setHeaders(reply, file) {
      reply.header('cache-control', file.startsWith(path.join(webDir, 'assets') + path.sep) ? ASSETS_CACHE : 'no-cache');
    },
  });

  app.get('/', (request, reply) => sendPage(request, reply));

  app.get('/api/state', async (): Promise<StateResponse> => ({
    setupDone: true, setupCodeNeeded: false, loggedIn: true, demo: false, username: null, version: core.state().version,
    backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true, connectAllowed: false, connectHint: false, assistantOpen: false,
  }));

  app.get('/api/program/state', async (): Promise<ProgramState> => core.state());

  app.post('/api/program/open', async (request, reply): Promise<ProgramOpenResponse | FastifyReply> => {
    // The browser gone, or the server closing: rclone and restic of this opening stop.
    const controller = new AbortController();
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) controller.abort();
    });
    openings.add(controller);
    try {
      return await core.open(request.body, controller.signal);
    } catch (err) {
      // Nobody waits for the answer: nothing to log.
      if (controller.signal.aborted) return reply.code(409).send({ error: { code: 'internal_error' } } satisfies ApiErrorBody);
      if (!(err instanceof OpenError)) throw err;
      return refuse(reply, err);
    } finally {
      openings.delete(controller);
    }
  });

  // The sign-in at Microsoft on this PC (onedrive-signin.ts): the page asks for its state every SIGN_IN_POLL_MS. The
  // answers carry the id, the page's address and the state only; the access never leaves the session folder.
  app.post('/api/program/onedrive/signin', async (_request, reply): Promise<SignInStartResponse | FastifyReply> => {
    try {
      return await core.signIns.start();
    } catch (err) {
      if (!(err instanceof OpenError)) throw err;
      return refuse(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/program/onedrive/signin/:id', async (request): Promise<ProgramSignInState> =>
    core.signIns.state(request.params.id));

  app.delete<{ Params: { id: string } }>('/api/program/onedrive/signin/:id', async (request, reply) => {
    await core.signIns.drop(request.params.id);
    return reply.code(204).send();
  });

  // The sign-in at Google on this PC (gdrive-signin.ts): the client (from the emergency file or typed) comes in this one
  // body and goes to the sign-ins as it came; it is never logged (Fastify has no logger here, an error logs its name
  // only). The answers carry the id, the code to type, Google's page, when the code runs out, and the state; never the
  // device code, the access or the client secret.
  app.post('/api/program/gdrive/signin', async (request, reply): Promise<GoogleSignInStartResponse | FastifyReply> => {
    try {
      return reply.code(201).send(await core.googleSignIns.start(request.body));
    } catch (err) {
      if (!(err instanceof OpenError)) throw err;
      return refuse(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/program/gdrive/signin/:id', async (request): Promise<ProgramSignInState> =>
    core.googleSignIns.state(request.params.id));

  app.delete<{ Params: { id: string } }>('/api/program/gdrive/signin/:id', async (request, reply) => {
    await core.googleSignIns.drop(request.params.id);
    return reply.code(204).send();
  });

  app.post('/api/program/quit', async (_request, reply) => {
    if (!core.quit()) return reply.code(409).send({ error: { code: 'program_busy' } } satisfies ApiErrorBody);
    // Once the answer is out (or the browser gone): the program ends.
    reply.raw.once('close', () => opts.onQuit());
    return reply.code(204).send();
  });

  // No HEAD: a stream without a body would stay open for nothing.
  app.get('/api/events', { exposeHeadRoute: false }, async (_request, reply) => {
    reply.headers({ 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' });
    reply.hijack();
    const res = reply.raw;
    // With these the security headers every answer carries, set by the guard.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) res.setHeader(name, value);
    }
    res.writeHead(200);

    let ended = false;
    function write(text: string): void {
      if (ended) return;
      try {
        res.write(text);
      } catch {
        end();
      }
    }
    function end(): void {
      if (ended) return;
      ended = true;
      openStreams.delete(end);
      signOff();
      clearInterval(pings);
      if (!res.destroyed && !res.writableEnded) res.end();
    }

    // The state and the sign-up in one go: no event can fall between them.
    const signOff = core.events.on((event) => write(frame(event)));
    const pings = setInterval(() => write(': ping\n\n'), PING_INTERVAL_MS);
    pings.unref();
    openStreams.add(end);
    res.on('close', end);
    res.on('error', end);
    write(frame({ type: 'run', run: core.events.current() }));
    if (res.destroyed) end();
  });

  // Reading the opened target, restoring from it, and the folder choice on the PC: behind the same guard.
  registerRestoreRoutes(app, core, opts.log, texts);

  // Under /api the guard has answered already (401 without the cookie, 404 with it).
  app.setNotFoundHandler((request, reply) => {
    if (isPageRequest(request)) return sendPage(request, reply);
    return reply.code(404).send({ error: { code: 'not_found' } } satisfies ApiErrorBody);
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('program: the server has no port');
  port = address.port;

  return {
    app,
    url: `http://127.0.0.1:${port}/`,
    port,
    async close() {
      for (const end of [...openStreams]) end();
      for (const controller of [...openings]) controller.abort();
      await app.close();
    },
  };
}
