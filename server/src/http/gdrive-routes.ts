import type { FastifyInstance, FastifyReply } from 'fastify';
import type {
  ApiErrorBody, ConnectionTestResponse, GoogleClientView, GoogleSignInStartResponse, GoogleSignInState,
} from '../api-types.ts';
import { GoogleClientInputError, parseGoogleClient } from '../google/client-store.ts';
import { checkClient, DeviceFlowError, type DeviceFlowErrorKind, type GoogleClient } from '../google/device-flow.ts';
import { GoogleSignInError, type GoogleSignInErrorCode } from '../targets/google-signins.ts';
import { TargetError } from '../targets/service.ts';
import type { AppDeps } from './app.ts';
import { fieldOf } from './auth-routes.ts';
import type { AnswerFailure } from './onedrive-routes.ts';

// The routes of Google (Spec G3 to G6; plan „Jeder Code jeder Route“): the owner's Google client in the settings, and the
// sign-in at Google with a short code — start, its state, „Verbindung testen“ with it, drop. A target is made from a
// finished sign-in, and signed in anew with one, in target-routes.ts.
//
// Secrets: the client secret comes in only in the body of PUT /api/google-client. It goes to checkClient (Google's token
// address, in a body), into the file of every Google Drive target (replaceGoogleClientSecret) and into
// secrets/google-client.json; it is never answered (the answer is the client id), never logged, never put into an
// error, never stored in the database. A refused body is answered with its field, never its value. The device code and
// the access stay in GoogleSignIns: start() and state() are answered field by field as the plan's table names them.
// Google's name of an error (googleError) goes into one log line, never into an answer. The session guard and the
// request header of the guards cover every route here as the others; unexpected errors are logged by name only.

/** The status of each code of a sign-in at Google. */
const SIGN_IN_STATUS: Record<GoogleSignInErrorCode, number> = {
  gdrive_signin_not_found: 404,
  gdrive_client_missing: 409,
  gdrive_client_not_found: 409,
  gdrive_client_wrong_type: 409,
  gdrive_unreachable: 409,
  gdrive_signin_failed: 500,
  timed_out: 504,
};

/** A failed check of the client (Spec G4, F11): the code with its status; anything Google answered unexpectedly is 500. */
const CHECK_ANSWER: Record<DeviceFlowErrorKind, { status: number; code: 'gdrive_client_not_found' | 'gdrive_client_wrong_type'
  | 'gdrive_client_refused' | 'gdrive_unreachable' | 'gdrive_signin_failed' | 'timed_out' }> = {
  client_not_found: { status: 409, code: 'gdrive_client_not_found' },
  client_wrong_type: { status: 409, code: 'gdrive_client_wrong_type' },
  client_refused: { status: 409, code: 'gdrive_client_refused' },
  unreachable: { status: 409, code: 'gdrive_unreachable' },
  timed_out: { status: 504, code: 'timed_out' },
  bad_answer: { status: 500, code: 'gdrive_signin_failed' },
  bad_page: { status: 500, code: 'gdrive_signin_failed' },
  // The check knows no consent and no waiting, and it is never cancelled: should one come all the same, it is no answer of
  // the kind the app knows.
  denied: { status: 500, code: 'gdrive_signin_failed' },
  expired: { status: 500, code: 'gdrive_signin_failed' },
  cancelled: { status: 500, code: 'gdrive_signin_failed' },
};

const GOOGLE_ERROR = /^[a-z_]{1,40}$/;

/** A sign-in at Google that failed: its code with its status, nothing else. */
export function refuseGoogleSignIn(reply: FastifyReply, code: GoogleSignInErrorCode): FastifyReply {
  return reply.code(SIGN_IN_STATUS[code]).send({ error: { code } } satisfies ApiErrorBody);
}

/** An error of the operating system by its code (EACCES, ENOSPC …), any other by its name; never a message or a path. */
function nameOf(err: unknown): string {
  const { code, syscall } = (err ?? {}) as { code?: unknown; syscall?: unknown };
  if (typeof code === 'string' && typeof syscall === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

export function registerGoogleRoutes(
  app: FastifyInstance,
  deps: AppDeps,
  named: { config: { logErrorNameOnly: boolean } },
  answer: AnswerFailure,
  log: (line: string) => void,
): void {
  /** One line; never throws. */
  function logLine(line: string): void {
    try {
      log(line);
    } catch {
      // A failing log changes no answer.
    }
  }

  /** Ruling 1 of the reviews: decided from the list, never from a client id a file may not give. */
  function hasGoogleDriveTargets(): boolean {
    return deps.targets.list().some((target) => target.kind === 'gdrive');
  }

  /**
   * Whether `clientId` may be stored while Google Drive targets exist (Spec G4, F40): the stored client's id counts, and
   * without one the id in a target's file. 'in_use' for another one; 'uncompared' when no target's file names one either
   * (the owner must be able to enter his client again; „Neu anmelden" writes a missing file anew).
   */
  function clientAllowed(clientId: string): 'same' | 'in_use' | 'uncompared' | 'no_targets' {
    if (!hasGoogleDriveTargets()) return 'no_targets';
    const stored = deps.googleClients.get()?.clientId ?? deps.targetService.googleClientIdOfTargets();
    if (stored === null) return 'uncompared';
    return stored === clientId ? 'same' : 'in_use';
  }

  function inUse(reply: FastifyReply): FastifyReply {
    return reply.code(409).send({ error: { code: 'gdrive_client_in_use' } } satisfies ApiErrorBody);
  }

  app.get('/api/google-client', named, async (): Promise<GoogleClientView> => ({ clientId: deps.googleClients.get()?.clientId ?? null }));

  // Spec G4: the form, then the rule of the targets (before Google is asked), then Google, then every target's file, then
  // the store. The store is written last, so that a write that fails in a target's file leaves the old client stored,
  // and the same request again completes what replaceGoogleClientSecret began (it is safe to repeat). One at a time with
  // the start of a sign-in and with making a target from one (exclusive): no Google Drive target can come between the
  // look at the targets and the store, so the rule is asked once. Once another client or a new secret is stored, every
  // sign-in ends: each was started with the client before, and a target made from it would not be opened by the stored
  // one (drive.file). A refusal ends none, and neither does saving exactly the stored client again.
  app.put('/api/google-client', named, async (request, reply) => deps.googleSignIns.exclusive(async () => {
    let client: GoogleClient;
    try {
      client = parseGoogleClient(request.body);
    } catch (err) {
      if (!(err instanceof GoogleClientInputError)) throw err;
      return reply.code(400).send({ error: { code: 'invalid_input', field: err.field } } satisfies ApiErrorBody);
    }
    const allowed = clientAllowed(client.clientId);
    if (allowed === 'in_use') return inUse(reply);

    try {
      await checkClient(client, deps.googleFetch === undefined ? {} : { fetchImpl: deps.googleFetch });
    } catch (err) {
      if (!(err instanceof DeviceFlowError)) throw err;
      // Google's name of its error, when it gave one (F11): in this line only.
      const googleName = err.googleError !== null && GOOGLE_ERROR.test(err.googleError) ? ` (${err.googleError})` : '';
      logLine(`Prüfung des Google-Zugangs gescheitert: ${err.kind}${googleName}`);
      const { status, code } = CHECK_ANSWER[err.kind];
      return reply.code(status).send({ error: { code } } satisfies ApiErrorBody);
    }

    if (allowed !== 'no_targets') {
      try {
        deps.targetService.replaceGoogleClientSecret(client.clientSecret);
      } catch (err) {
        // The files before the one that failed hold the new secret, the rest the old one; the store keeps the old client.
        logLine(`Google-Zugang nicht gespeichert: Der Clientschlüssel ließ sich nicht in jede Datei der Ziele schreiben (${nameOf(err)}).`);
        return reply.code(500).send({ error: { code: 'internal_error' } } satisfies ApiErrorBody);
      }
    }
    const before = deps.googleClients.get();
    const unchanged = before !== null && before.clientId === client.clientId && before.clientSecret === client.clientSecret;
    deps.googleClients.set(client);
    if (allowed === 'uncompared') {
      logLine('Google-Zugang ohne Vergleich gespeichert: Es gibt Ziele in Google Drive, aber keine ihrer Dateien nennt eine lesbare Client-ID.');
    }
    // Exactly the stored client again: nothing changed, every sign-in was started with it and stays.
    if (!unchanged) await deps.googleSignIns.endAll();
    return reply.send({ clientId: client.clientId } satisfies GoogleClientView);
  }));

  // Without Google Drive targets only: each of them signs in with this client. Every sign-in ends with it.
  app.delete('/api/google-client', named, async (_request, reply) => deps.googleSignIns.exclusive(async () => {
    if (hasGoogleDriveTargets()) return inUse(reply);
    deps.googleClients.remove();
    await deps.googleSignIns.endAll();
    return reply.code(204).send();
  }));

  // Reads the stored client: after a save that is running, never during it.
  app.post('/api/gdrive/signin', named, async (_request, reply) => {
    let started: GoogleSignInStartResponse;
    try {
      started = await deps.googleSignIns.exclusive(() => deps.googleSignIns.start());
    } catch (err) {
      if (!(err instanceof GoogleSignInError)) throw err;
      return refuseGoogleSignIn(reply, err.code);
    }
    // Field by field: the plan's table, nothing else.
    const body: GoogleSignInStartResponse = {
      signInId: started.signInId, userCode: started.userCode, verificationUrl: started.verificationUrl, expiresAt: started.expiresAt,
    };
    return reply.code(201).send(body);
  });

  app.get('/api/gdrive/signin/:id', named, async (request, reply) => {
    const { id } = request.params as { id: string };
    let state: GoogleSignInState;
    try {
      state = deps.googleSignIns.state(id);
    } catch (err) {
      if (!(err instanceof GoogleSignInError)) throw err;
      return refuseGoogleSignIn(reply, err.code);
    }
    return reply.send({ phase: state.phase, code: state.code } satisfies GoogleSignInState);
  });

  // „Verbindung testen" with the sign-in's own file; a sign-in that is gone meanwhile is answered as such (F35).
  app.post('/api/gdrive/signin/:id/test', named, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await deps.targetService.testGoogleDrive(deps.googleSignIns.signedIn(id), fieldOf(request.body, 'path'));
      if (!result.ok) return answer(reply, request, new TargetError(result.code), 'prüfen', id);
      return reply.send({ folder: result.folder, freeBytes: result.freeBytes, totalBytes: result.totalBytes } satisfies ConnectionTestResponse);
    } catch (err) {
      return answer(reply, request, err, 'prüfen', id);
    }
  });

  // Unknown ones too: 204. It ends the sign-in and removes its file.
  app.delete('/api/gdrive/signin/:id', named, async (request, reply) => {
    const { id } = request.params as { id: string };
    await deps.googleSignIns.drop(id);
    return reply.code(204).send();
  });
}
