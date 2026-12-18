import net from 'node:net';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ApiErrorBody } from '../api-types.ts';
import { isApiRequest } from './guards.ts';

export interface HostRules {
  /** The server's name, in lower case; null when Unraid passed none. */
  hostName: string | null;
  /** More names the owner allowed, in lower case. */
  allowedHosts: string[];
}

/** The answer to a refused request outside /api, where no page of the app can show a text. */
export const HOST_REFUSED_TEXT =
  'Diese Adresse ist nicht freigegeben. Öffne die App über die IP-Adresse deines Servers oder trage den Namen in der Variable ALLOWED_HOSTS ein.\n' +
  'This address is not allowed. Open the app at the IP address of your server, or enter the name in the variable ALLOWED_HOSTS.';

// "[address]" with an optional port; the address is checked on its own.
const BRACKETED = /^\[([^\]]*)\](?::\d+)?$/;
// "name" with an optional port. A second port or an IPv6 address without
// brackets has another colon and does not match.
const NAMED = /^([^:]*)(?::\d+)?$/;

/** At most this many characters of a refused value reach the log. */
const LOGGED_LENGTH = 100;

/**
 * Whether a Host value names this server in a way a foreign page cannot
 * bend. A page can point a name it controls at this server (DNS rebinding),
 * but not an IP address: the browser connects to the address itself. So
 * allowed are any IPv4 address, any IPv6 address in brackets without a zone,
 * `localhost`, the server's name with or without `.local`, and the names the
 * owner allowed. Compared in lower case, without the port and one dot at the
 * end. Everything else is refused: a missing host, an address in another
 * spelling ("127.1", "2130706433", which only `net` decides), and a value
 * with userinfo, a path, whitespace or a second port.
 */
export function isHostAllowed(host: string | undefined, opts: HostRules): boolean {
  if (host === undefined) return false;
  const value = host.toLowerCase();
  const bracketed = BRACKETED.exec(value);
  if (bracketed !== null) {
    const address = bracketed[1]!;
    // net.isIPv6 accepts a zone ("fe80::1%eth0"); a Host value has none.
    return !address.includes('%') && net.isIPv6(address);
  }
  const named = NAMED.exec(value);
  if (named === null) return false;
  const name = named[1]!.endsWith('.') ? named[1]!.slice(0, -1) : named[1]!;
  if (name === '') return false;
  if (net.isIPv4(name) || name === 'localhost') return true;
  if (opts.hostName) {
    const server = opts.hostName.toLowerCase();
    if (name === server || name === `${server}.local`) return true;
  }
  return opts.allowedHosts.some((entry) => entry.toLowerCase() === name);
}

/**
 * Whether the value of an Origin header names an allowed host: its host
 * with the port goes through `isHostAllowed`, the scheme does not count.
 * Only the exact origin a browser sends counts as one; a value with a path,
 * userinfo, the default port, capitals or another spelling of an address
 * differs from its own serialization and is refused, as are "null", an
 * empty value and two values (Node joins a repeated header with a comma).
 */
export function isOriginAllowed(origin: string, opts: HostRules): boolean {
  const url = URL.parse(origin);
  if (url === null || url.origin !== origin) return false;
  return isHostAllowed(url.host, opts);
}

// Requests that change nothing; their Origin is not checked (the host still is).
const ORIGIN_FREE_METHODS = new Set(['GET', 'HEAD']);

/**
 * The first value of the request that is not allowed, or null:
 * - `request.host`: the Host header, or behind a trusted proxy the last
 *   entry of X-Forwarded-Host;
 * - the Host header itself, also when a forwarded host was used, or a page
 *   that reaches the port directly could name any address in
 *   X-Forwarded-Host (it is not a header a browser forbids);
 * - on every method but GET and HEAD, the Origin header when there is one.
 *   curl and the health checks send none.
 */
function refusedValue(request: FastifyRequest, rules: HostRules): string | null {
  if (!isHostAllowed(request.host, rules)) return request.host;
  const header = request.headers.host;
  if (!isHostAllowed(header, rules)) return header ?? '';
  const origin = request.headers.origin;
  if (!ORIGIN_FREE_METHODS.has(request.method) && origin !== undefined && !isOriginAllowed(origin, rules)) {
    return origin;
  }
  return null;
}

/** A refused value as the log shows it: without control characters or line breaks, cut to 100 characters. */
function loggedValue(value: string): string {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ''))
    .slice(0, LOGGED_LENGTH)
    .join('');
}

/**
 * 421, never stored: as JSON on an API path (by the guards' own test), as
 * one German line elsewhere. One log line names the refused value, so the
 * owner sees which name to allow; nothing else of the request is logged.
 */
function refuse(request: FastifyRequest, reply: FastifyReply, value: string, log: (line: string) => void): FastifyReply {
  log(
    `Anfrage für "${loggedValue(value)}" abgelehnt: Der Name ist nicht freigegeben. ` +
      'Gehört er zu deinem Server, trage ihn ohne Port in ALLOWED_HOSTS ein.',
  );
  reply.code(421).header('cache-control', 'no-store');
  if (isApiRequest(request)) {
    return reply.send({ error: { code: 'host_not_allowed' } } satisfies ApiErrorBody);
  }
  return reply.type('text/plain; charset=utf-8').send(HOST_REFUSED_TEXT);
}

/**
 * Refuses every request whose host, Host header or origin is not allowed
 * (see `refusedValue`). Register it right after the hook that sets the
 * security headers, so the refusal carries them and comes before the
 * cookies, the guards, the body and every route.
 */
export function registerHostCheck(app: FastifyInstance, rules: HostRules, log: (line: string) => void): void {
  app.addHook('onRequest', async (request, reply) => {
    const refused = refusedValue(request, rules);
    if (refused !== null) return refuse(request, reply, refused, log);
  });
}
