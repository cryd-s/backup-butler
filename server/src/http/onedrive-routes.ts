import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ConnectionTestResponse, SignInStartResponse } from '../api-types.ts';
import { TargetError } from '../targets/service.ts';
import type { AppDeps } from './app.ts';
import { fieldOf } from './auth-routes.ts';

// The sign-in at Microsoft over HTTP (Spec E2 to E6): start, finish with the address the owner pasted, test the folder,
// drop. The pasted address carries a one-time code that is as good as the access to the whole OneDrive for a few
// minutes: it travels in the body only, is handed to the sign-ins as it is and never echoed, logged or put into an
// error; every failure answers { error: { code } }. The session guard and the request header of the guards cover every
// route here as the others; the answers and the unexpected errors are those of the other routes of a target over the
// internet (target-routes.ts hands its `answer` in), the unexpected ones logged by name only (F13).

/** Answers a failure: a sign-in's or a target's code with its status, a limit, a missing program; anything else is thrown on. */
export type AnswerFailure = (
  reply: FastifyReply, request: FastifyRequest, err: unknown, doing: string, signInId?: string,
) => FastifyReply;

export function registerOneDriveRoutes(
  app: FastifyInstance, deps: AppDeps, named: { config: { logErrorNameOnly: boolean } }, answer: AnswerFailure,
): void {
  app.post('/api/onedrive/signin', named, async (request, reply) => {
    try {
      const started = await deps.oneDriveSignIns.start();
      return reply.code(201).send({ signInId: started.id, loginUrl: started.loginUrl } satisfies SignInStartResponse);
    } catch (err) {
      return answer(reply, request, err, 'anmelden');
    }
  });

  app.post('/api/onedrive/signin/:id/finish', named, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await deps.oneDriveSignIns.finish(id, fieldOf(request.body, 'address'));
      return reply.send({ signedIn: true });
    } catch (err) {
      return answer(reply, request, err, 'anmelden');
    }
  });

  app.post('/api/onedrive/signin/:id/test', named, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const signedIn = deps.oneDriveSignIns.signedIn(id);
      const result = await deps.targetService.testOneDrive(signedIn, fieldOf(request.body, 'path'));
      if (!result.ok) return answer(reply, request, new TargetError(result.code), 'prüfen', id);
      return reply.send({ folder: result.folder, freeBytes: result.freeBytes, totalBytes: result.totalBytes } satisfies ConnectionTestResponse);
    } catch (err) {
      return answer(reply, request, err, 'prüfen', id);
    }
  });

  // Unknown ones too: 204. It ends the sign-in and removes its file.
  app.delete('/api/onedrive/signin/:id', named, async (request, reply) => {
    const { id } = request.params as { id: string };
    await deps.oneDriveSignIns.drop(id);
    return reply.code(204).send();
  });
}
