import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ApiErrorBody, ApiErrorCode } from '../../server/src/api-types.ts';
import { isApiRequest, REQUEST_HEADER, SECURITY_HEADERS } from '../../server/src/http/guards.ts';

// The door of the program's server: while it runs, it is the door to the owner's whole backup. It answers only
// under its own address (no DNS rebinding), a changing request only from its own page, and /api only with its cookie.

const READING_METHODS = new Set(['GET', 'HEAD']);

/** F3: the name carries the port, so that a second program on the same PC has its own cookie. */
export function programCookieName(port: number): string {
  return `ub_program_${port}`;
}

/** Equal in constant time; texts of another length are unequal at once (the length tells nothing secret). */
export function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function refuse(reply: FastifyReply, status: number, code: ApiErrorCode): FastifyReply {
  return reply.code(status).send({ error: { code } } satisfies ApiErrorBody);
}

function isApiRoute(request: FastifyRequest): boolean {
  const route = request.routeOptions.url; // undefined for unknown paths
  return route !== undefined && route.startsWith('/api/');
}

/**
 * In this order: SECURITY_HEADERS (under /api also cache-control: no-store); the Host header exactly
 * `127.0.0.1:<port>`, else 421 `host_not_allowed`; for everything but GET/HEAD an Origin that is there exactly
 * `http://127.0.0.1:<port>`, else 421; under /api: a changing request without `x-ub-request: 1` → 403
 * `missing_request_header`; the cookie programCookieName(port) not `cookie` → 401 `not_logged_in`; no route → 404
 * `not_found`. The cookies must be parsed before (@fastify/cookie, registered first).
 */
export function registerProgramGuard(app: FastifyInstance, opts: { port(): number; cookie: string }): void {
  app.addHook('onRequest', async (request, reply) => {
    const api = isApiRequest(request);
    reply.headers(SECURITY_HEADERS);
    if (api) reply.header('cache-control', 'no-store');

    const own = `127.0.0.1:${opts.port()}`;
    if (request.headers.host !== own) return refuse(reply, 421, 'host_not_allowed');
    const origin = request.headers.origin;
    if (!READING_METHODS.has(request.method) && origin !== undefined && origin !== `http://${own}`) {
      return refuse(reply, 421, 'host_not_allowed');
    }
    if (!api) return;
    if (!READING_METHODS.has(request.method) && request.headers[REQUEST_HEADER] !== '1') {
      return refuse(reply, 403, 'missing_request_header');
    }
    const cookie = request.cookies[programCookieName(opts.port())];
    if (cookie === undefined || !sameSecret(cookie, opts.cookie)) return refuse(reply, 401, 'not_logged_in');
    if (!isApiRoute(request)) return refuse(reply, 404, 'not_found');
  });
}
