import type { FastifyInstance } from 'fastify';
import type { Overview } from '../api-types.ts';
import type { AppDeps } from './app.ts';

/** Unexpected errors are logged by name: a damaged row's message can quote the stored text. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

// The session guard already protects everything under /api/.
export function registerOverviewRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get('/api/overview', NAMED_ERRORS, async (request): Promise<Overview> => {
    // The host the owner reaches the app by: a container that names the server by it needs no container (4c, task 6).
    // The cache keeps only a plain host name; loopback and anything else are dropped there.
    deps.docker?.suggestions?.seenHost(request.hostname);
    return await deps.overview.getOverview(new Date());
  });
}
