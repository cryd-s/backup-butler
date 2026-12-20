import { randomBytes } from 'node:crypto';
import net from 'node:net';
import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ApiErrorBody, StateResponse } from '../api-types.ts';
import { hashPassword, validateCredentialsInput, verifyPassword } from '../auth/password.ts';
import { setupCodeMatches } from '../auth/setup-code.ts';
import { LANGUAGE_SETTING, isLang } from '../language.ts';
import { AccountExistsError } from '../store/account.ts';
import { SESSION_TTL_MS } from '../store/sessions.ts';
import type { AppDeps } from './app.ts';
import { SESSION_COOKIE, readSessionToken } from './guards.ts';

const GLOBAL_KEY = 'all';

/** In the settings once the owner said the emergency key is saved. */
export const EMERGENCY_KEY_CONFIRMED = 'emergency_key_confirmed';
/**
 * In the settings once a target was added for the first time, and never
 * cleared: removing the last target must not send the owner back into the setup.
 */
export const FIRST_TARGET_ADDED = 'first_target_added';
/**
 * In the settings while the assistant of the first start is open: set when the emergency key is confirmed for the first
 * time on an installation without a target, removed by „Fertig“ (POST /api/setup/assistant/done). Connecting a backup
 * that is there already never sets it, and an installation older than the assistant never had it.
 */
export const SETUP_ASSISTANT_OPEN = 'setup_assistant_open';

function sessionCookieOptions(request: FastifyRequest): CookieSerializeOptions {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    // With trustProxy Fastify takes this from x-forwarded-proto, otherwise
    // from the connection itself.
    secure: request.protocol === 'https',
    maxAge: SESSION_TTL_MS / 1000,
  };
}

/**
 * The visitor's address for the throttle and the log. Behind a trusted proxy
 * Fastify takes it from x-forwarded-for; text there that is not an address
 * never gets further, the connected peer's address counts instead.
 */
function clientAddress(request: FastifyRequest): string {
  if (net.isIP(request.ip) !== 0) return request.ip;
  return request.socket.remoteAddress ?? 'unbekannt';
}

/** One field of a JSON body; undefined when the body is no object or lacks it. */
export function fieldOf(body: unknown, name: string): unknown {
  if (typeof body !== 'object' || body === null) return undefined;
  return (body as Record<string, unknown>)[name];
}

function sameUsername(typed: string, stored: string): boolean {
  return typed.normalize('NFC').toLowerCase() === stored.normalize('NFC').toLowerCase();
}

/**
 * What someone typed to prove they know the account's password: at the login
 * with the user name, or as the signed-in person, whose name is the account's own.
 */
export type PasswordAttempt =
  | { kind: 'login'; username: unknown; password: unknown }
  | { kind: 'account'; password: unknown };

export type PasswordCheck =
  | { outcome: 'throttled'; retryAfterSeconds: number }
  | { outcome: 'no_account' }
  | { outcome: 'wrong'; address: string }
  | { outcome: 'right' };

export type CheckPassword = (request: FastifyRequest, attempt: PasswordAttempt) => Promise<PasswordCheck>;

export interface AttemptGate {
  /** 0, or the seconds until the next attempt is allowed. Counts nothing. */
  wait(request: FastifyRequest): number;
  /** Counts a failed attempt in both throttles; returns the address for the log line. */
  failed(request: FastifyRequest): string;
  succeeded(request: FastifyRequest): void;
}

/**
 * The throttle in front of everything a visitor must prove: under the
 * visitor's address and the counter of all addresses. Wrong passwords and
 * wrong setup codes count in the same throttles.
 */
export function createAttemptGate(deps: Pick<AppDeps, 'ipThrottle' | 'globalThrottle'>): AttemptGate {
  const ipKey = (request: FastifyRequest) => `ip:${clientAddress(request)}`;
  return {
    wait(request) {
      let wait = 0;
      for (const result of [deps.ipThrottle.check(ipKey(request)), deps.globalThrottle.check(GLOBAL_KEY)]) {
        if (!result.allowed) wait = Math.max(wait, result.retryAfterSeconds);
      }
      return wait;
    },
    failed(request) {
      const address = clientAddress(request);
      deps.ipThrottle.recordFailure(`ip:${address}`);
      deps.globalThrottle.recordFailure(GLOBAL_KEY);
      return address;
    },
    succeeded(request) {
      deps.ipThrottle.recordSuccess(ipKey(request));
      deps.globalThrottle.recordSuccess(GLOBAL_KEY);
    },
  };
}

/**
 * The one check of the account's password, for the login and for every call
 * that asks for the password again. Each attempt counts in both throttles
 * (createAttemptGate); a failing calculation is logged by its name.
 */
export function createPasswordCheck(
  deps: Pick<AppDeps, 'accounts' | 'ipThrottle' | 'globalThrottle'>,
  log: (line: string) => void,
): CheckPassword {
  const gate = createAttemptGate(deps);
  // A real hash of a random secret with the current parameters: a login with
  // an unknown user name costs the same scrypt work as one with the right
  // name. Started right away, so even the first such login is not slower.
  const placeholderHash = hashPassword(randomBytes(32).toString('base64url'));
  // Keeps a failure from being an unhandled rejection; the check awaiting it still sees it.
  placeholderHash.catch(() => {});

  return async (request, attempt) => {
    const wait = gate.wait(request);
    // Refused without counting, so retrying during the wait does not make it longer.
    if (wait > 0) return { outcome: 'throttled', retryAfterSeconds: wait };

    const account = deps.accounts.get();
    if (account === null) return { outcome: 'no_account' };

    // Counted as failed before the slow comparison, so attempts arriving at
    // once cannot all pass the check while scrypt runs. Success clears it.
    const address = gate.failed(request);

    // Malformed or out-of-range input never reaches scrypt and is answered
    // like a wrong password, so the answer tells nothing about the rules.
    const username = attempt.kind === 'login' ? attempt.username : account.username;
    const input = validateCredentialsInput(username, attempt.password);
    let ok = false;
    if (input.ok) {
      const known = sameUsername(input.username, account.username);
      const stored = known ? account.passwordHash : await placeholderHash;
      const passwordOk = await verifyPassword(input.password, stored, (name) => {
        log(`Passwortprüfung nicht möglich: ${name}`);
      });
      ok = known && passwordOk;
    }
    if (!ok) return { outcome: 'wrong', address };

    gate.succeeded(request);
    return { outcome: 'right' };
  };
}

export function sendTooManyAttempts(reply: FastifyReply, retryAfterSeconds: number): FastifyReply {
  return reply
    .code(429)
    .header('retry-after', String(retryAfterSeconds))
    .send({ error: { code: 'too_many_attempts', retryAfterSeconds } } satisfies ApiErrorBody);
}

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: AppDeps,
  log: (line: string) => void,
  checkPassword: CheckPassword,
): void {
  const gate = createAttemptGate(deps);

  function startSession(request: FastifyRequest, reply: FastifyReply): void {
    reply.setCookie(SESSION_COOKIE, deps.sessions.create(), sessionCookieOptions(request));
  }

  app.get('/api/state', async (request, reply): Promise<StateResponse> => {
    const account = deps.accounts.get();
    const loggedIn = account !== null && request.signedIn;
    // The guard has just moved the session's end out by its full lifetime;
    // the cookie gets the same, or the browser drops it 30 days after login
    // however often the app is used. Only here: the page asks for the state
    // each time it is opened.
    const token = readSessionToken(request);
    if (request.signedIn && token !== null) {
      reply.setCookie(SESSION_COOKIE, token, sessionCookieOptions(request));
    }
    return {
      setupDone: account !== null,
      setupCodeNeeded: account === null && deps.setupCode !== null,
      loggedIn,
      demo: deps.demo,
      username: loggedIn ? account.username : null,
      version: deps.version,
      backupPasswordSet: loggedIn && deps.secrets.hasBackupPassword(),
      emergencyKeyConfirmed: loggedIn && deps.settings.get(EMERGENCY_KEY_CONFIRMED) !== null,
      firstTargetAdded: loggedIn && deps.settings.get(FIRST_TARGET_ADDED) !== null,
      assistantOpen: loggedIn && deps.settings.get(SETUP_ASSISTANT_OPEN) !== null,
      // Etappe 7, Design 3.1 and P10: both false without a session and without the service of connecting.
      connectAllowed: deps.connect?.allowed(loggedIn) ?? false,
      connectHint: loggedIn && (deps.connect?.hint() ?? false),
    };
  });

  app.post('/api/setup/account', async (request, reply) => {
    // First: once there is an account, the code is worth nothing.
    if (deps.accounts.get() !== null) {
      return reply.code(409).send({ error: { code: 'setup_already_done' } } satisfies ApiErrorBody);
    }
    if (deps.setupCode !== null) {
      // Checked without a pause in between, so attempts arriving at once are
      // counted one after the other, as at the login.
      const wait = gate.wait(request);
      if (wait > 0) return sendTooManyAttempts(reply, wait);
      if (!setupCodeMatches(fieldOf(request.body, 'code'), deps.setupCode)) {
        // The address only: what was typed may be close to the code.
        log(`Falscher Code beim Anlegen des Kontos von ${gate.failed(request)}`);
        return reply.code(403).send({ error: { code: 'setup_code_wrong' } } satisfies ApiErrorBody);
      }
    }
    const input = validateCredentialsInput(fieldOf(request.body, 'username'), fieldOf(request.body, 'password'));
    if (!input.ok) {
      return reply.code(400).send({ error: { code: 'invalid_input', field: input.field } } satisfies ApiErrorBody);
    }
    // Etappe 14: the language chosen with the account; none sent means German. Checked before an account is made.
    const sentLanguage = fieldOf(request.body, 'language');
    if (sentLanguage !== undefined && !isLang(sentLanguage)) {
      return reply.code(400).send({ error: { code: 'invalid_input', field: 'language' } } satisfies ApiErrorBody);
    }
    const passwordHash = await hashPassword(input.password);
    try {
      deps.accounts.create(input.username, passwordHash);
    } catch (e) {
      // A second setup that ran at the same time won.
      if (e instanceof AccountExistsError) {
        return reply.code(409).send({ error: { code: 'setup_already_done' } } satisfies ApiErrorBody);
      }
      throw e;
    }
    deps.settings.set(LANGUAGE_SETTING, sentLanguage ?? 'de');
    if (deps.setupCode !== null) gate.succeeded(request);
    startSession(request, reply);
    return reply.code(201).send({ ok: true });
  });

  async function login(request: FastifyRequest, reply: FastifyReply, body: unknown): Promise<FastifyReply> {
    const check = await checkPassword(request, {
      kind: 'login',
      username: fieldOf(body, 'username'),
      password: fieldOf(body, 'password'),
    });
    switch (check.outcome) {
      case 'throttled':
        return sendTooManyAttempts(reply, check.retryAfterSeconds);
      case 'no_account':
        return reply.code(409).send({ error: { code: 'setup_required' } } satisfies ApiErrorBody);
      case 'wrong':
        log(`Fehlgeschlagene Anmeldung von ${check.address}`);
        return reply.code(401).send({ error: { code: 'bad_credentials' } } satisfies ApiErrorBody);
      case 'right':
        startSession(request, reply);
        return reply.code(200).send({ ok: true });
    }
  }

  app.post(
    '/api/login',
    {
      // A body that does not even parse (bad JSON, wrong content type, too
      // large) is a failed login like any other bad input, never invalid_input.
      errorHandler: (error, request, reply) => {
        const status = error.statusCode;
        if (status === undefined || status < 400 || status >= 500) throw error;
        return login(request, reply, undefined);
      },
    },
    (request, reply) => login(request, reply, request.body),
  );

  app.post('/api/logout', async (request, reply) => {
    const token = readSessionToken(request);
    if (token !== null) deps.sessions.revoke(token);
    // Same path and attributes as when it was set, or the browser keeps it.
    reply.clearCookie(SESSION_COOKIE, sessionCookieOptions(request));
    return reply.code(204).send();
  });
}
