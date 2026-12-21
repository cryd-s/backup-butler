import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ApiErrorBody, ApiErrorCode, RunDetail, RunScope, RunSummary, ServerEvent } from '../api-types.ts';
import { PING_INTERVAL_MS } from '../limits.ts';
import { pairsOf } from '../runs/pairs.ts';
import type { StoredRunSummary } from '../store/runs.ts';
import type { AppDeps } from './app.ts';
import { fieldOf } from './auth-routes.ts';
import { readSessionToken } from './guards.ts';

// The session guard protects every route here, the live stream included (it
// runs before the stream starts), and the request header the changing ones.
// Starting a run checks only what the app knows by itself; whether the target
// is reachable, the run finds out and records.

/** Unexpected errors are logged by name: the store's messages can quote stored text. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

/** Starts a repeating timer and returns what stops it. */
export type SetRepeatingTimer = (callback: () => void, ms: number) => () => void;

const startRepeating: SetRepeatingTimer = (callback, ms) => {
  const timer = setInterval(callback, ms);
  // It never keeps the process alive.
  timer.unref();
  return () => clearInterval(timer);
};

const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 100;

/** The rest answer 409. */
const STATUS: Partial<Record<ApiErrorCode, number>> = { invalid_input: 400, not_logged_in: 401, not_found: 404 };

function refuse(reply: FastifyReply, code: ApiErrorCode, field?: string): FastifyReply {
  const error: ApiErrorBody['error'] = field === undefined ? { code } : { code, field };
  return reply.code(STATUS[code] ?? 409).send({ error } satisfies ApiErrorBody);
}

/**
 * The scope with only its own fields, as the run records it; null when the value is no scope a run may be started
 * with. An area is one kind alone: `folders` the switched-on folders („Nur Ordner" beside „Jetzt sichern", the
 * owner's wish of 21.12.2026; until then no run of that scope arose), `docker` the switched-on containers (Etappe 4),
 * `vms` the switched-on VMs (Etappe 5).
 */
function scopeOf(value: unknown): RunScope | null {
  if (typeof value !== 'object' || value === null) return null;
  const { kind, itemId, area } = value as Record<string, unknown>;
  switch (kind) {
    case 'all':
      return { kind };
    case 'item':
      return typeof itemId === 'string' ? { kind, itemId } : null;
    case 'area':
      return area === 'folders' || area === 'docker' || area === 'vms' ? { kind, area } : null;
    default:
      return null;
  }
}

/** The page size asked for, 50 when none is; null when it is no whole number from 1 to 100. */
function limitOf(value: unknown): number | null {
  if (value === undefined) return LIMIT_DEFAULT;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const limit = Number(value);
  return limit >= 1 && limit <= LIMIT_MAX ? limit : null;
}

/** A point in time exactly as the store writes the time a run was queued (toISOString). */
function isQueueTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  return !Number.isNaN(ms) && new Date(ms).toISOString() === value;
}

/** One event as the stream sends it: its type, and its content as one line of JSON. */
function frame(event: ServerEvent): string {
  const data = event.type === 'run' ? event.run : { what: event.what };
  return `event: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

export function registerRunRoutes(app: FastifyInstance, deps: AppDeps, log: (line: string) => void): void {
  const pingTimer = deps.pingTimer ?? startRepeating;
  /** What ends each open stream. All of them end before the server closes, so closing never waits for a browser. */
  const openStreams = new Set<() => void>();

  /**
   * The name of the target or of the folder a run is about; null for the other scopes and when it is gone. A restore, a
   * download or a deletion of states of a folder the app does not know (any more) is titled by the name its first
   * step names, the one derived from the states (F-m18); a backup of such a folder stays without a name.
   */
  function scopeNameOf(run: StoredRunSummary): string | null {
    const { scope } = run;
    if (scope.kind === 'target') return deps.targets.get(scope.targetId)?.name ?? null;
    if (scope.kind !== 'item') return null;
    const name = deps.items.get(scope.itemId)?.name;
    if (name !== undefined) return name;
    return run.kind === 'restore' || run.kind === 'download' || run.kind === 'delete_states' ? deps.runs.firstItemName(run.id) : null;
  }
  const withScopeName = <T extends StoredRunSummary>(run: T): T & { scopeName: string | null } => ({
    ...run, scopeName: scopeNameOf(run),
  });
  app.addHook('preClose', async () => {
    for (const end of [...openStreams]) end();
  });

  app.post('/api/runs', NAMED_ERRORS, async (request, reply) => {
    const scope = scopeOf(fieldOf(request.body, 'scope'));
    if (scope === null) return refuse(reply, 'invalid_input', 'scope');
    if (!deps.secrets.hasBackupPassword()) return refuse(reply, 'backup_password_required');
    // As the run takes them: an unknown or switched-off entry has nothing to back up either, and a folder needs a
    // target the store holds. One folder with a target is enough; the others get no_target in the run.
    const { pairs, withoutTarget } = pairsOf(deps, scope);
    if (pairs.length === 0 && withoutTarget.length === 0) return refuse(reply, 'nothing_to_back_up');
    if (pairs.length === 0) return refuse(reply, 'no_target');
    // After stop() the queue throws: the server is shutting down, and the error handler answers.
    const runId = deps.queue.enqueue('manual', scope);
    return reply.code(202).send({ runId });
  });

  // The run is named, so a press that comes late never cancels the one after it. A run that is over answers 204 too.
  app.post('/api/runs/:id/cancel', NAMED_ERRORS, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!deps.queue.cancel(id) && deps.runs.get(id) === null) return refuse(reply, 'not_found');
    return reply.code(204).send();
  });

  app.get('/api/runs', NAMED_ERRORS, async (request, reply): Promise<RunSummary[] | FastifyReply> => {
    const query = request.query as Record<string, unknown>;
    const limit = limitOf(query.limit);
    const before = query.before;
    if (limit === null) return refuse(reply, 'invalid_input');
    if (before === undefined) return deps.runs.list(limit).map(withScopeName);
    // `before` is the queue time of the last row shown.
    if (!isQueueTime(before)) return refuse(reply, 'invalid_input');
    return deps.runs.list(limit, before).map(withScopeName);
  });

  app.get('/api/runs/:id', NAMED_ERRORS, async (request, reply): Promise<RunDetail | FastifyReply> => {
    const { id } = request.params as { id: string };
    const run = deps.runs.get(id);
    return run === null ? refuse(reply, 'not_found') : withScopeName(run);
  });

  // No HEAD: a stream without a body would stay open for nothing.
  app.get('/api/events', { ...NAMED_ERRORS, exposeHeadRoute: false }, async (request, reply) => {
    // The guard let the request through, so it carries the token of a valid session.
    const given = readSessionToken(request);
    if (given === null) return refuse(reply, 'not_logged_in');
    const token: string = given;

    reply.headers({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      // nginx, and the reverse proxies built on it, would hold the frames back otherwise.
      'x-accel-buffering': 'no',
    });
    reply.hijack();
    const res = reply.raw;
    // With these the security headers every answer carries, set by the first hook.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) res.setHeader(name, value);
    }
    res.writeHead(200);

    let ended = false;
    /** Never throws: the hub calls it while a run works. */
    function write(text: string): void {
      if (ended) return;
      try {
        res.write(text);
      } catch {
        end();
      }
    }
    function end(): void {
      if (ended) return;
      ended = true;
      openStreams.delete(end);
      signOff();
      stopPings();
      if (!res.destroyed && !res.writableEnded) res.end();
    }
    function ping(): void {
      let valid = false;
      try {
        valid = deps.sessions.touch(token);
      } catch (err) {
        log(`Unerwarteter Fehler bei GET /api/events: ${errorName(err)}`);
      }
      // Logged out or expired: the stream ends; a new one meets the guard.
      if (valid) write(': ping\n\n');
      else end();
    }

    // The state and the sign-up in one go: no event can fall between them.
    const signOff = deps.events.on((event) => write(frame(event)));
    // A comment line every PING_INTERVAL_MS, so no proxy closes the stream, and the session checked again.
    const stopPings = pingTimer(ping, PING_INTERVAL_MS);
    openStreams.add(end);
    res.on('close', end);
    res.on('error', end);
    write(frame({ type: 'run', run: deps.events.current() }));
    // The browser may have gone while the guards ran.
    if (res.destroyed) end();
  });
}
