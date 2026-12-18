import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ApiErrorBody, ConnectRequest } from '../api-types.ts';
import { ConnectError, type ConnectService } from '../app-settings/connect.ts';
import { fieldOf, sendTooManyAttempts } from './auth-routes.ts';

// „Vorhandenes Backup verbinden" (Etappe 7, Design 3.3, 3.7) and the hint after it (P10). Behind the login like every
// route under /api; the service checks at every step that the installation is still empty. An unexpected error is logged
// by its name only: a message could quote a path or restic's words.

const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

/** The answer to a refusal of the service: its code, its status and what it carries besides; anything else goes on. */
function refuse(reply: FastifyReply, err: unknown): FastifyReply {
  if (!(err instanceof ConnectError)) throw err;
  if (err.status === 429 && typeof err.extra.retryAfterSeconds === 'number') return sendTooManyAttempts(reply, err.extra.retryAfterSeconds);
  return reply.code(err.status).send({ error: { code: err.code, ...err.extra } } satisfies ApiErrorBody);
}

export function registerConnectRoutes(app: FastifyInstance, connect: ConnectService): void {
  // Schritt A: { target: <wie POST /api/targets>, secret } → 200 ConnectFound.
  app.post('/api/setup/connect', NAMED_ERRORS, async (request, reply) => {
    const body = request.body;
    const request_: ConnectRequest = {
      target: fieldOf(body, 'target') as ConnectRequest['target'],
      secret: fieldOf(body, 'secret') as string,
    };
    try {
      return reply.send(await connect.open(request_));
    } catch (err) {
      return refuse(reply, err);
    }
  });

  // Schritt B: { emergencyKey } → 204; { newKey: true } → 200 { emergencyKey }.
  app.post('/api/setup/connect/:id/key', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      if (fieldOf(request.body, 'newKey') === true) return reply.send(await connect.newKey(id));
      await connect.key(id, fieldOf(request.body, 'emergencyKey'));
      return reply.code(204).send();
    } catch (err) {
      return refuse(reply, err);
    }
  });

  // Schritt C: {} or { withoutSettings: true } → 200 ConnectFinished.
  app.post('/api/setup/connect/:id/finish', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    const without = fieldOf(request.body, 'withoutSettings');
    try {
      // A body of the wrong form is refused before the connect is asked (it changes nothing).
      if (without !== undefined && typeof without !== 'boolean') throw new ConnectError('invalid_input', 400, { field: 'withoutSettings' });
      return reply.send(await connect.finish(id, { withoutSettings: without === true }, new Date()));
    } catch (err) {
      return refuse(reply, err);
    }
  });

  // „Zurück": 204, also for an id that is not (or no longer) there.
  app.delete('/api/setup/connect/:id', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    connect.drop(id);
    return reply.code(204).send();
  });

  // „Verstanden" of the hint after a connect (P10).
  app.post('/api/connect-hint/close', NAMED_ERRORS, async (_request, reply) => {
    connect.closeHint();
    return reply.code(204).send();
  });
}
