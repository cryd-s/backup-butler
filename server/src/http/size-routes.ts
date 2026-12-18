import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ApiErrorBody, FolderSizesResponse } from '../api-types.ts';
import { ITEM_ID } from '../restore/request.ts';
import type { FolderSizes } from '../sizes/service.ts';

// Etappe 16 „Ordner auslassen“: GET /api/sizes?item=<id>&path=<folder>, how big each folder directly in `path` was in
// the newest stored backup of the entry. The session guard protects it as every path under /api/. The path is checked
// here as text (absolute, cleaned, at most SIZES_PATH_MAX characters); whether it lies in a root of the entry, the
// service says. Nothing here touches the disk or a target.

/** Unexpected errors are logged by name: nothing of a path or of restic in the log. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };
/** The longest path taken, in characters. */
const SIZES_PATH_MAX = 4096;

export interface SizeRouteDeps {
  /** Without it the route answers 404 not_found. */
  sizes?: Pick<FolderSizes, 'has' | 'ask'>;
}

/** An absolute path in its cleaned form, as the page names a folder; null for anything else. */
function folderOf(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > SIZES_PATH_MAX || value.includes('\0')) return null;
  return path.isAbsolute(value) && path.resolve(value) === value ? value : null;
}

export function registerSizeRoutes(app: FastifyInstance, deps: SizeRouteDeps): void {
  app.get('/api/sizes', NAMED_ERRORS, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const notFound = (): unknown => reply.code(404).send({ error: { code: 'not_found' } } satisfies ApiErrorBody);
    const { sizes } = deps;
    if (sizes === undefined || typeof query.item !== 'string' || !ITEM_ID.test(query.item) || !sizes.has(query.item)) return notFound();
    const folder = folderOf(query.path);
    const invalid = (): unknown => reply.code(400).send({ error: { code: 'invalid_input', field: 'path' } } satisfies ApiErrorBody);
    if (folder === null) return invalid();
    const asked = await sizes.ask(query.item, folder);
    if (asked.kind === 'not_found') return notFound();
    if (asked.kind === 'invalid_path') return invalid();
    return asked.answer satisfies FolderSizesResponse;
  });
}
