import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ApiErrorBody } from '../api-types.ts';
import type { SessionStore } from '../store/sessions.ts';

export const SESSION_COOKIE = 'ub_session';
export const REQUEST_HEADER = 'x-ub-request'; // value '1'

/** The headers every answer of the app carries (and every answer of the program for the PC). */
export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
};

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the session guard for every request under /api/. */
    signedIn: boolean;
  }
}

// What SessionStore.create hands out: 32 random bytes as base64url.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const READING_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// The only calls under /api/ that need no session.
const PUBLIC_ROUTES = new Set([
  'GET /api/health',
  'GET /api/state',
  'POST /api/setup/account',
  'POST /api/login',
  'POST /api/logout',
  // Home Assistant asks with its own key (the route checks it), and the integration's download needs nothing.
  'GET /api/ha/status',
  'GET /api/ha/integration.zip',
  'GET /api/ha/integration.tar.gz',
]);

/** The session token from the cookie, or null when it is missing or malformed. */
export function readSessionToken(request: FastifyRequest): string | null {
  const value = request.cookies[SESSION_COOKIE];
  return value !== undefined && TOKEN_PATTERN.test(value) ? value : null;
}

/** `/api` and everything below it, in any letter case, after either slash. */
const API_PATH = /^[/\\]api(?:[/\\]|$)/i;

/**
 * Three readings of the path of a request target, the scheme and host of an
 * absolute-form target ("GET http://host/api/x") and the query and fragment
 * dropped:
 * - as sent;
 * - every ASCII percent escape decoded once, as the router and the file
 *   handling decode once;
 * - decoded, with backslashes read as slashes and repeated slashes and dot
 *   segments resolved.
 * Decoding can move a path into /api ("/%61pi/x"), and so can resolving
 * ("/x/../api"), but resolving can also move it out ("/api/..%2fx" becomes
 * "/x"). So a path counts as under /api when any reading is. (A path under
 * /api as sent is so decoded as well; the first reading is the plain rule.)
 */
export function pathReadings(target: string): [sent: string, decoded: string, resolved: string] {
  let rest = target;
  if (!rest.startsWith('/')) {
    const origin = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i.exec(rest);
    if (origin !== null) rest = rest.slice(origin[0].length);
  }
  const sent = rest.split(/[?#]/, 1)[0]!;
  const decoded = sent.replace(/%([0-7][\da-f])/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  return [sent, decoded, path.posix.normalize('/' + decoded.replaceAll('\\', '/'))];
}

function isApiRoute(request: FastifyRequest): boolean {
  const route = request.routeOptions.url; // undefined for unknown paths
  return route !== undefined && route.startsWith('/api/');
}

/**
 * When in doubt, a request is an API request: when any reading of its path
 * lies under /api, or the route it matched does. The router decodes before
 * matching, so "/%61pi/x" reaches the route "/api/x", and it drops the host
 * of "http://host/api/x"; the matched route is canonical however the URL was
 * spelled. Used by the guards and by the page fallback alike.
 */
export function isApiRequest(request: FastifyRequest): boolean {
  return pathReadings(request.url).some((reading) => API_PATH.test(reading)) || isApiRoute(request);
}

function isPublicRoute(request: FastifyRequest): boolean {
  const route = request.routeOptions.url; // undefined for unknown paths
  if (route === undefined) return false;
  const method = request.method === 'HEAD' ? 'GET' : request.method; // HEAD is GET without a body
  return PUBLIC_ROUTES.has(`${method} ${route}`);
}

/**
 * The checks for everything under /api/: changing calls must carry the
 * request header (a page on another site cannot set it without the browser
 * asking first), and everything except the public calls needs a session.
 * Unknown paths count as not public, so without a session they answer 401.
 * Past both checks, only the API's own routes answer: an API path that
 * matched no API route gets 404 here, never the web UI's catch-all.
 */
export function registerGuards(app: FastifyInstance, sessions: SessionStore): void {
  app.decorateRequest('signedIn', false);

  app.addHook('onRequest', async (request, reply) => {
    if (!isApiRequest(request)) return;
    if (!READING_METHODS.has(request.method) && request.headers[REQUEST_HEADER] !== '1') {
      return reply.code(403).send({ error: { code: 'missing_request_header' } } satisfies ApiErrorBody);
    }
    const token = readSessionToken(request);
    request.signedIn = token !== null && sessions.touch(token);
    if (!request.signedIn && !isPublicRoute(request)) {
      return reply.code(401).send({ error: { code: 'not_logged_in' } } satisfies ApiErrorBody);
    }
    if (!isApiRoute(request)) {
      return reply.code(404).send({ error: { code: 'not_found' } } satisfies ApiErrorBody);
    }
  });
}
