import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type { ApiErrorBody, HaKeyCreated, HaKeyView, HaRun, HaStatus, Lang } from '../api-types.ts';
import { readIntegrationFolder, writeTarGz, writeZip } from '../ha/archive.ts';
import { HaKey } from '../ha/key.ts';
import { composeHaRuns } from '../ha/recent.ts';
import { HA_RECENT_MAX } from '../limits.ts';
import { composeHaStatus, haAppId } from '../ha/status.ts';
import { languageOf } from '../language.ts';
import { ensureInstallId } from '../store/app-identity.ts';
import type { AppDeps } from './app.ts';

/** Unexpected errors are logged by name: nothing of a request (the key is in its header) may reach a line. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

const INTEGRATION_PATH = ['homeassistant', 'custom_components', 'backup_butler'] as const;

/**
 * The integration's folder, found the way the web UI's is (findWebDir in main.ts): from this file, three folders up is
 * the repository in development and `/app` in the image (server/dist/http/ha-routes.js), and the folder lies there.
 * Null when it is missing.
 */
export function findIntegrationDir(moduleUrl: string = import.meta.url): string | null {
  const dir = path.join(fileURLToPath(new URL('../../..', moduleUrl)), ...INTEGRATION_PATH);
  return fs.existsSync(dir) ? dir : null;
}

const BEARER = /^Bearer ([^\s]+)$/i;

export function registerHaRoutes(app: FastifyInstance, deps: AppDeps): void {
  const key = new HaKey(deps.settings);
  // Read once at the start: the folder does not change while the app runs, and the downloads are the same bytes each time.
  const dir = deps.haIntegrationDir === undefined ? findIntegrationDir() : deps.haIntegrationDir;
  const folder = dir === null ? null : readIntegrationFolder(dir);
  const archives = folder === null ? null : { zip: writeZip(folder.files), tarGz: writeTarGz(folder.files) };
  const notFound = { error: { code: 'not_found' } } satisfies ApiErrorBody;

  const viewOf = (): HaKeyView => ({ ...key.view(), integrationVersion: folder?.version ?? null });

  /**
   * The last finished runs for the status: two small queries (the runs, then the finished backups of exactly these runs)
   * and the names of the destinations and folders. A run the store cannot read must not take the whole status down: the
   * card then simply has no history this minute.
   */
  const recentRuns = (language: Lang): HaRun[] => {
    try {
      const runs = deps.runs.recentFinished(HA_RECENT_MAX);
      const names = new Map<string, string | null>();
      for (const run of runs) {
        const { scope } = run;
        let name: string | null = null;
        if (scope.kind === 'target') name = deps.targets.get(scope.targetId)?.name ?? null;
        else if (scope.kind === 'item') {
          // As the log page: a folder the app no longer knows is named by its first step for these kinds.
          name = deps.items.get(scope.itemId)?.name
            ?? (run.kind === 'restore' || run.kind === 'download' || run.kind === 'delete_states' ? deps.runs.firstItemName(run.id) : null);
        }
        names.set(run.id, name);
      }
      const backups = runs.filter((run) => run.kind === 'backup').map((run) => run.id);
      return composeHaRuns(runs, deps.runs.backupDoneOf(backups), names, language);
    } catch {
      return [];
    }
  };

  // Home Assistant asks with the key, not with a session (the guards let this route through).
  app.get('/api/ha/status', NAMED_ERRORS, async (request, reply): Promise<HaStatus | typeof reply> => {
    const presented = BEARER.exec(request.headers.authorization ?? '')?.[1];
    if (presented === undefined || !key.verify(presented)) {
      return reply.code(401).send({ error: { code: 'ha_key_invalid' } } satisfies ApiErrorBody);
    }
    const now = new Date();
    const overview = await deps.overview.getOverview(now);
    const language = languageOf(deps.settings);
    return composeHaStatus(overview, {
      appId: haAppId(ensureInstallId(deps.settings)),
      version: deps.version,
      server: deps.serverName,
      language,
      now,
      recent: recentRuns(language),
    });
  });

  app.get('/api/ha/integration.zip', async (_request, reply) => {
    if (archives === null) return reply.code(404).send(notFound);
    return reply.type('application/zip').header('content-disposition', 'attachment; filename="backup_butler.zip"').send(archives.zip);
  });
  app.get('/api/ha/integration.tar.gz', async (_request, reply) => {
    if (archives === null) return reply.code(404).send(notFound);
    return reply.type('application/gzip').header('content-disposition', 'attachment; filename="backup_butler.tar.gz"').send(archives.tarGz);
  });

  // With the session, like every other route; the guards also ask the request header of POST and DELETE.
  app.get('/api/ha/key', NAMED_ERRORS, async (): Promise<HaKeyView> => viewOf());
  app.post('/api/ha/key', NAMED_ERRORS, async (): Promise<HaKeyCreated> => {
    const created = key.create();
    return { key: created, view: viewOf() };
  });
  app.delete('/api/ha/key', NAMED_ERRORS, async (): Promise<HaKeyView> => {
    key.remove();
    return viewOf();
  });
}
