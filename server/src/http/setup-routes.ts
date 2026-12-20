import net from 'node:net';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { emergencyFile } from '../emergency-file.ts';
import type { ApiErrorBody, EmergencyKeyPutBackResponse, EmergencyKeyResponse, EmergencyTarget } from '../api-types.ts';
import { PutBackError, type EmergencyKeyPutBack } from '../secrets/put-back.ts';
import {
  BackupPasswordExistsError,
  EmergencyKeyMissingError,
  InvalidBackupPasswordError,
  normalizeEmergencyKey,
  validateBackupPassword,
} from '../secrets/store.ts';
import type { RemoteSettings, Target } from '../store/targets.ts';
import { handlerOf, isHandledKind } from '../targets/kind-handler.ts';
import { isPathKind } from '../targets/kinds.ts';
import type { AppDeps } from './app.ts';
import {
  type AttemptGate, type CheckPassword, createAttemptGate, EMERGENCY_KEY_CONFIRMED, fieldOf, FIRST_TARGET_ADDED,
  sendTooManyAttempts, SETUP_ASSISTANT_OPEN,
} from './auth-routes.ts';

// The session guard protects every route here, and the request header every
// one of them. The emergency key leaves the server only in the answer that
// sets the backup password and in the two that ask for the account password
// (showing it, and putting it back from the printout).

/** Unexpected errors are logged by name: the store's messages name its files. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

/**
 * 409 for a call that needs the emergency key while its file is gone. The log
 * line names the route and the file (a path, no secret), so the owner can
 * put the file back from a copy.
 */
export function refuseMissingEmergencyKey(
  request: FastifyRequest,
  reply: FastifyReply,
  error: EmergencyKeyMissingError,
  log: (line: string) => void,
): FastifyReply {
  log(`${String(request.routeOptions.method)} ${request.routeOptions.url} abgelehnt: ${error.message}`);
  return reply.code(409).send({ error: { code: 'emergency_key_missing' } } satisfies ApiErrorBody);
}

/**
 * What the page of the emergency key tells of a target, so that someone with only the key and a fresh restic can find it:
 * where it is and how the app logs in there, never a password and never a key. A Google Drive target: its folder and
 * the client id of the stored Google client (no secret), never the client secret (F4; that is in the emergency file only).
 */
function emergencyTargetOf(target: Target, googleClientId: string | null): EmergencyTarget {
  // usb, nas, s3: as their handler says.
  if (isHandledKind(target.kind)) return handlerOf(target.kind).emergency(target).page;
  if (isPathKind(target.kind)) return { name: target.name, kind: target.kind, path: target.location };
  if (target.kind === 'gdrive') {
    const folder = (target.settings as { path?: unknown }).path;
    const entry: EmergencyTarget = { name: target.name, kind: target.kind };
    if (typeof folder === 'string') entry.path = folder;
    if (googleClientId !== null) entry.clientId = googleClientId;
    return entry;
  }
  const s = target.settings as Partial<RemoteSettings>;
  return { name: target.name, kind: target.kind, host: s.host, port: s.port, user: s.user, path: s.path, auth: s.auth };
}

export function registerSetupRoutes(
  app: FastifyInstance,
  deps: AppDeps,
  log: (line: string) => void,
  checkPassword: CheckPassword,
): void {
  app.post('/api/setup/backup-password', NAMED_ERRORS, async (request, reply) => {
    const alreadySet = () =>
      reply.code(409).send({ error: { code: 'backup_password_already_set' } } satisfies ApiErrorBody);
    if (deps.secrets.hasBackupPassword()) return alreadySet();
    let password: string;
    try {
      password = validateBackupPassword(fieldOf(request.body, 'password'));
    } catch (err) {
      if (!(err instanceof InvalidBackupPasswordError)) throw err;
      return reply.code(400).send({ error: { code: 'invalid_input', field: 'password' } } satisfies ApiErrorBody);
    }
    // The key first: the store makes it only while there is no backup
    // password, and should storing the password fail, the next try finds
    // the same key.
    const emergencyKey = deps.secrets.emergencyKey();
    try {
      deps.secrets.setBackupPassword(password);
    } catch (err) {
      if (err instanceof BackupPasswordExistsError) return alreadySet();
      throw err;
    }
    return reply.code(201).send({ emergencyKey } satisfies EmergencyKeyResponse);
  });

  app.post('/api/setup/emergency-key/confirm', NAMED_ERRORS, async (_request, reply) => {
    if (!deps.secrets.hasBackupPassword()) {
      return reply.code(409).send({ error: { code: 'backup_password_required' } } satisfies ApiErrorBody);
    }
    // The first confirmation on an installation without a target is the first start: its assistant opens (targets, what
    // goes where, the schedule of each target). Never a second time, and never where a target exists or once existed.
    const firstStart =
      deps.settings.get(EMERGENCY_KEY_CONFIRMED) === null &&
      deps.settings.get(FIRST_TARGET_ADDED) === null &&
      deps.targets.list().length === 0;
    deps.settings.set(EMERGENCY_KEY_CONFIRMED, '1');
    if (firstStart) deps.settings.set(SETUP_ASSISTANT_OPEN, '1');
    return reply.code(204).send();
  });

  /** „Fertig“ of the assistant of the first start: it is closed and never opens again. Closing what is closed is no error. */
  app.post('/api/setup/assistant/done', NAMED_ERRORS, async (_request, reply) => {
    deps.settings.delete(SETUP_ASSISTANT_OPEN);
    return reply.code(204).send();
  });

  /**
   * The answer of showing the key (Design 4.2 Schritt 7: also of putting it back): the key as stored, where the targets
   * are, and the emergency file. 409 emergency_key_missing while its file is gone, emergency_key_damaged while it holds
   * no key.
   */
  async function sendKey(
    request: FastifyRequest, reply: FastifyReply, putBack?: EmergencyKeyPutBackResponse['putBack'],
  ): Promise<FastifyReply> {
    // A damaged file has a code of its own (Etappe 10, Design 3); the page offers „Schlüssel vom Ausdruck zurücklegen"
    // for it as for a missing one, which sets the damaged file aside. The store still refuses to replace it on its own;
    // the line names the state only.
    if (deps.secrets.emergencyKeyState() === 'damaged') {
      log(`${String(request.routeOptions.method)} ${request.routeOptions.url} abgelehnt: Die Datei mit dem Notfallschlüssel ist beschädigt.`);
      return reply.code(409).send({ error: { code: 'emergency_key_damaged' } } satisfies ApiErrorBody);
    }
    let emergencyKey: string;
    try {
      emergencyKey = deps.secrets.emergencyKey();
    } catch (err) {
      if (err instanceof EmergencyKeyMissingError) return refuseMissingEmergencyKey(request, reply, err, log);
      throw err;
    }
    const targets = deps.targets.list();
    // The Google client only when a Google Drive target needs it: its secret goes into the emergency file and nowhere else.
    const googleClient = targets.some((target) => target.kind === 'gdrive') ? deps.googleClients.get() : null;
    const answer: EmergencyKeyResponse = {
      emergencyKey, targets: targets.map((target) => emergencyTargetOf(target, googleClient?.clientId ?? null)),
    };
    try {
      answer.emergencyFile = await emergencyFile(
        targets, (id) => deps.targetService.knownHostLines(id), deps.version, new Date(), googleClient,
      );
    } catch (err) {
      // Never a file with host keys missing: the key and the list are answered, the file is not, and the page says so.
      answer.emergencyFileUnavailable = true;
      log(`${String(request.routeOptions.method)} ${request.routeOptions.url}: Notfalldatei nicht erstellt (${err instanceof Error ? err.name : 'Error'})`);
    }
    if (putBack === undefined) return reply.code(200).send(answer);
    return reply.code(200).send({ ...answer, putBack } satisfies EmergencyKeyPutBackResponse);
  }

  app.post('/api/secrets/emergency-key', NAMED_ERRORS, async (request, reply) => {
    const check = await checkPassword(request, { kind: 'account', password: fieldOf(request.body, 'password') });
    switch (check.outcome) {
      case 'throttled':
        return sendTooManyAttempts(reply, check.retryAfterSeconds);
      case 'no_account':
        return reply.code(409).send({ error: { code: 'setup_required' } } satisfies ApiErrorBody);
      case 'wrong':
        log(`Fehlgeschlagener Abruf des Notfallschlüssels von ${check.address}`);
        return reply.code(401).send({ error: { code: 'bad_credentials' } } satisfies ApiErrorBody);
      case 'right':
        break;
    }
    // Showing the key never makes one. Before the backup password there is
    // none to show; after it, the store makes none (EmergencyKeyMissingError).
    if (!deps.secrets.hasBackupPassword()) {
      return reply.code(409).send({ error: { code: 'backup_password_required' } } satisfies ApiErrorBody);
    }
    return sendKey(request, reply);
  });

  // „Schlüssel vom Ausdruck zurücklegen" (Etappe 8, Design 4.2 with N3). A wrong key counts in the gate of every password
  // question, as a wrong password does, and also under marks of its own that only a key put back clears: the right
  // account password, which a key guesser has, clears the gate (here and at the login), never these marks.
  const gate = createAttemptGate(deps);
  const keyGate = createKeyGate(deps);
  // Prüfung M4: one put-back at a time. A wrong key is counted only when its proof has ended, so requests sent side by
  // side would all start a proof before the first one counts. Set before the first await, cleared in the finally.
  let proving = false;
  app.post('/api/secrets/emergency-key/restore', NAMED_ERRORS, async (request, reply) => {
    const service = deps.emergencyKeyPutBack;
    if (service === undefined) return reply.code(404).send({ error: { code: 'not_found' } } satisfies ApiErrorBody);
    // Refused without counting, so retrying during the wait does not make it longer.
    const wait = keyGate.wait(request);
    if (wait > 0) return sendTooManyAttempts(reply, wait);
    // While another one is proven: the throttle's answer with its smallest wait; no proof, nothing counted.
    if (proving) return sendTooManyAttempts(reply, 1);
    proving = true;
    try {
      return await restore(request, reply, service);
    } finally {
      proving = false;
    }
  });

  async function restore(request: FastifyRequest, reply: FastifyReply, service: EmergencyKeyPutBack): Promise<FastifyReply> {
    const check = await checkPassword(request, { kind: 'account', password: fieldOf(request.body, 'password') });
    switch (check.outcome) {
      case 'throttled':
        return sendTooManyAttempts(reply, check.retryAfterSeconds);
      case 'no_account':
        return reply.code(409).send({ error: { code: 'setup_required' } } satisfies ApiErrorBody);
      case 'wrong':
        log(`Fehlgeschlagenes Zurücklegen des Notfallschlüssels von ${check.address}`);
        return reply.code(401).send({ error: { code: 'bad_credentials' } } satisfies ApiErrorBody);
      case 'right':
        break;
    }
    if (!deps.secrets.hasBackupPassword()) {
      return reply.code(409).send({ error: { code: 'backup_password_required' } } satisfies ApiErrorBody);
    }
    if (deps.secrets.emergencyKeyState() === 'ok') {
      return reply.code(409).send({ error: { code: 'emergency_key_present' } } satisfies ApiErrorBody);
    }
    const typed = fieldOf(request.body, 'emergencyKey');
    const key = typeof typed === 'string' ? normalizeEmergencyKey(typed) : null;
    if (key === null) {
      return reply.code(400).send({ error: { code: 'invalid_input', field: 'emergencyKey' } } satisfies ApiErrorBody);
    }
    let putBack: EmergencyKeyPutBackResponse['putBack'];
    try {
      putBack = await service.putBack(key, new Date());
    } catch (err) {
      if (!(err instanceof PutBackError)) throw err;
      if (err.code === 'emergency_key_wrong') {
        gate.failed(request);
        keyGate.failed(request);
      }
      return reply.code(409).send({ error: { code: err.code } } satisfies ApiErrorBody);
    }
    keyGate.succeeded(request);
    return sendKey(request, reply, putBack);
  }
}

/** The visitor's address as the throttle of the login takes it (clientAddress in auth-routes.ts). */
function addressOf(request: FastifyRequest): string {
  if (net.isIP(request.ip) !== 0) return request.ip;
  return request.socket.remoteAddress ?? 'unbekannt';
}

/**
 * N3: the marks of wrong emergency keys, in the same two throttles as every password question (under the visitor's
 * address and for all addresses, with their rules), under keys of their own; cleared only by a key put back.
 */
function createKeyGate(deps: Pick<AppDeps, 'ipThrottle' | 'globalThrottle'>): AttemptGate {
  const ipKey = (request: FastifyRequest) => `emergency-key:${addressOf(request)}`;
  const allKey = 'emergency-key';
  return {
    wait(request) {
      let wait = 0;
      for (const result of [deps.ipThrottle.check(ipKey(request)), deps.globalThrottle.check(allKey)]) {
        if (!result.allowed) wait = Math.max(wait, result.retryAfterSeconds);
      }
      return wait;
    },
    failed(request) {
      deps.ipThrottle.recordFailure(ipKey(request));
      deps.globalThrottle.recordFailure(allKey);
      return addressOf(request);
    },
    succeeded(request) {
      deps.ipThrottle.recordSuccess(ipKey(request));
      deps.globalThrottle.recordSuccess(allKey);
    },
  };
}
