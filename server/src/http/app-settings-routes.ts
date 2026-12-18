import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ApiErrorBody, ApiErrorCode } from '../api-types.ts';
import type { AppDeps } from './app.ts';

// Stage 7, task 6 (Design 2.7, 2.9, P5): „Hier weiter sichern" on a server another one took a target over from, and
// „Der alte Server ist aus" on the server that took it over. Neither touches the target itself: they change only
// whether this server saves into it, and whether it warns. A run at work keeps what it began with.

const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

function refuse(reply: FastifyReply, status: number, code: ApiErrorCode): FastifyReply {
  return reply.code(status).send({ error: { code } } satisfies ApiErrorBody);
}

export function registerAppSettingsRoutes(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'targets' | 'runs' | 'events'>,
  log: (line: string) => void,
): void {
  /** One line; never throws. */
  function logLine(line: string): void {
    try {
      log(line.replace(/\s+/g, ' '));
    } catch {
      // Nothing is left to tell.
    }
  }

  // „Hier weiter sichern": the first save after it writes without the check, and names the other installation as taken
  // over (Design 2.7). The page asks first.
  app.post<{ Params: { id: string } }>('/api/targets/:id/take-back', NAMED_ERRORS, async (request, reply) => {
    const target = deps.targets.get(request.params.id);
    if (target === null) return refuse(reply, 404, 'not_found');
    if (!deps.targets.takeBack(target.id)) return refuse(reply, 409, 'not_taken_over');

    // The log tells it as a run of its own (kind connect, Design 2.7); a failure to write it changes nothing taken back.
    try {
      const runId = deps.runs.add('manual', { kind: 'target', targetId: target.id }, 'connect');
      deps.runs.begin(runId, { itemCount: 0, areas: [] });
      deps.runs.addStep(runId, {
        itemName: null, level: 'info', code: 'target_taken_back', data: { targetName: target.name }, detail: null,
      });
      deps.runs.finish(runId, 'ok', { newBytes: 0, itemCount: 0, areas: [] });
    } catch (err) {
      logLine(`Hier weiter sichern: Eintrag im Protokoll nicht geschrieben: ${err instanceof Error ? err.name : typeof err}`);
    }
    for (const what of ['runs', 'targets', 'overview'] as const) deps.events.emit({ type: 'changed', what });
    return reply.code(204).send();
  });

  // „Der alte Server ist aus": the warning other_writer ends until a newer state of the other installation comes.
  app.post<{ Params: { id: string } }>('/api/targets/:id/other-writer/ack', NAMED_ERRORS, async (request, reply) => {
    const target = deps.targets.get(request.params.id);
    if (target === null) return refuse(reply, 404, 'not_found');
    if (!deps.targets.ackOtherWriter(target.id)) return refuse(reply, 409, 'nothing_to_ack');
    for (const what of ['targets', 'overview'] as const) deps.events.emit({ type: 'changed', what });
    return reply.code(204).send();
  });
}
