import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ApiErrorBody, ApiErrorCode, DockerSeenRequest, OverviewItem, SuggestionsResponse } from '../api-types.ts';
import { setNoPathsOk } from '../docker/no-paths-ok.ts';
import { setHidden, unhide } from '../store/hidden-entries.ts';
import { SetAsideDeleteRefused } from '../docker/set-aside.ts';
import { openSuggestions } from '../docker/suggestions.ts';
import { DockerError, CONTAINER_NAME } from '../docker/types.ts';
import { isInside } from '../fs/paths.ts';
import { LIMITS, limitSignal, NEEDS_MAX, STOP_WAIT_MAX_S, STOP_WAIT_MIN_S, TimeLimitError } from '../limits.ts';
import { NeedsCircleError } from '../store/containers.ts';
import { copySource } from '../runs/copy-plan.ts';
import { retentionOf } from '../store/retention.ts';
import { noteShrinkExpected } from '../store/shrink-expected.ts';
import { isInternetKind } from '../targets/kinds.ts';
import type { AppDeps } from './app.ts';
import { fieldOf } from './auth-routes.ts';
import { fileAccessTimedOut, PATH_MAX } from './target-routes.ts';

// The routes behind the area „Docker" (Design 6). The session guard protects them, and the request header the changing
// ones. A container gets its row only when something is set on it (ED4); everything is checked before anything is
// stored, so a refused request leaves no row behind. Nothing here sends an environment value or a description: the
// answer is the entry of the overview.

/** Unexpected errors are logged by name: the messages of the stores and of Docker can name paths and values. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

/** The most names one request of „neu" hides. */
const SEEN_MAX = 1000;

const STATUS: Partial<Record<ApiErrorCode, number>> = {
  not_found: 404, docker_unreachable: 409, first_upload_confirm: 409, needs_circle: 409, restore_place_not_allowed: 409, timed_out: 504,
};

/** A refusal: its code, and the field of the request it is about. */
interface Refusal { code: ApiErrorCode; field?: string }

function refuse(reply: FastifyReply, code: ApiErrorCode, field?: string): FastifyReply {
  const error: ApiErrorBody['error'] = field === undefined ? { code } : { code, field };
  return reply.code(STATUS[code] ?? 400).send({ error } satisfies ApiErrorBody);
}

/** „braucht" would close a circle: 409 with the names along it (the page reads `chain`). */
function refuseCircle(reply: FastifyReply, err: NeedsCircleError): FastifyReply {
  return reply.code(409).send({ error: { code: 'needs_circle', chain: [...err.chain] } } satisfies ApiErrorBody);
}

/** Etappe 16: the most folders one container leaves out. */
export const CONTAINER_EXCLUDED_MAX = 200;

/**
 * Etappe 16: the folders a container leaves out, or null when the value is no list of at most CONTAINER_EXCLUDED_MAX
 * absolute paths in their clean form, each at most PATH_MAX long and without NUL. Where they lie is checked later.
 */
function containerExcludedOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > CONTAINER_EXCLUDED_MAX) return null;
  const valid = value.every((one) => typeof one === 'string' && one.length <= PATH_MAX && !one.includes('\u0000')
    && path.isAbsolute(one) && path.resolve(one) === one);
  return valid ? value : null;
}

/** Each once, and none that lies inside another of the list (it is left out with it). */
function withoutInner(list: readonly string[]): string[] {
  const unique = [...new Set(list)];
  return unique.filter((one) => !unique.some((other) => other !== one && isInside(other, one)));
}

/** Strictly inside: below `parent`, not `parent` itself. */
function strictlyInside(parent: string, child: string): boolean {
  return isInside(parent, child) && path.relative(path.resolve(parent), child) !== '';
}

/** A list of names of containers for `needs`: at most NEEDS_MAX, each a name, none twice, not the container itself. */
function isNeedsList(needs: unknown, name: string): needs is string[] {
  return Array.isArray(needs) && needs.length <= NEEDS_MAX
    && needs.every((one) => typeof one === 'string' && CONTAINER_NAME.test(one) && one !== name)
    && new Set(needs).size === needs.length;
}

export function registerDockerRoutes(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'docker' | 'items' | 'targets' | 'pairs' | 'overview' | 'areas' | 'events' | 'limits' | 'settings'>,
  log: (line: string) => void = () => {},
): void {
  const limits = deps.limits ?? LIMITS;

  /** A list of ids of stored targets without duplicates, and at least one as soon as there is a target at all. */
  function isTickedList(ids: unknown): ids is string[] {
    if (!Array.isArray(ids)) return false;
    if (!ids.every((id) => typeof id === 'string' && deps.targets.get(id) !== null)) return false;
    if (new Set(ids).size !== ids.length) return false;
    return ids.length > 0 || deps.targets.list().length === 0;
  }

  app.patch<{ Params: { name: string } }>('/api/docker/containers/:name', NAMED_ERRORS, async (request, reply) => {
    const { name } = request.params;
    // ensureItem throws for a name that is none.
    if (!CONTAINER_NAME.test(name)) return refuse(reply, 'invalid_input', 'name');

    // The body, in the shape of ContainerPatch.
    const body: unknown = request.body;
    const enabled = fieldOf(body, 'enabled');
    if (enabled !== undefined && typeof enabled !== 'boolean') return refuse(reply, 'invalid_input', 'enabled');
    const wait = fieldOf(body, 'stopWaitSeconds');
    if (wait !== undefined && !(typeof wait === 'number' && Number.isInteger(wait) && wait >= STOP_WAIT_MIN_S && wait <= STOP_WAIT_MAX_S)) {
      return refuse(reply, 'invalid_input', 'stopWaitSeconds');
    }
    const noPathsOk = fieldOf(body, 'noPathsOk');
    if (noPathsOk !== undefined && typeof noPathsOk !== 'boolean') return refuse(reply, 'invalid_input', 'noPathsOk');
    const pathChange = fieldOf(body, 'path');
    if (pathChange !== undefined) {
      const source = fieldOf(pathChange, 'source');
      if (typeof source !== 'string' || source === '' || typeof fieldOf(pathChange, 'ticked') !== 'boolean') {
        return refuse(reply, 'invalid_input', 'path');
      }
    }
    const targetIds = fieldOf(body, 'targetIds');
    if (targetIds !== undefined && !isTickedList(targetIds)) return refuse(reply, 'invalid_input', 'targetIds');
    const sentRetention = fieldOf(body, 'retention');
    const retention = sentRetention === undefined || sentRetention === null ? sentRetention : retentionOf(sentRetention);
    if (retention === null && sentRetention !== null) return refuse(reply, 'invalid_input', 'retention');
    const confirmed = fieldOf(body, 'confirmedFirstUpload');
    if (confirmed !== undefined && confirmed !== true) return refuse(reply, 'invalid_input', 'confirmedFirstUpload');
    const sentExcluded = fieldOf(body, 'excluded');
    const excluded = sentExcluded === undefined ? undefined : containerExcludedOf(sentExcluded);
    if (excluded === null) return refuse(reply, 'invalid_input', 'excluded');
    const hidden = fieldOf(body, 'hidden');
    if (hidden !== undefined && typeof hidden !== 'boolean') return refuse(reply, 'invalid_input', 'hidden');
    // A container that is switched on (or is being) cannot be hidden.
    if (hidden === true && enabled === true) return refuse(reply, 'invalid_input', 'hidden');
    const hiddenOnly = hidden !== undefined && enabled === undefined && wait === undefined && pathChange === undefined
      && targetIds === undefined && sentRetention === undefined && excluded === undefined && noPathsOk === undefined;
    if (
      hidden === undefined && enabled === undefined && wait === undefined && pathChange === undefined && targetIds === undefined
      && sentRetention === undefined && excluded === undefined && noPathsOk === undefined
    ) {
      return refuse(reply, 'invalid_input');
    }

    const docker = deps.docker;
    if (docker === undefined) return refuse(reply, 'docker_unreachable');
    const { catalog, containers } = docker;

    // Hiding or showing alone: remembered by the name, no row is made, and „diese App" may be hidden too. The cached
    // list is enough to know the name; a name without a row that Docker does not list is not_found.
    if (hiddenOnly) {
      const look = await catalog.look();
      const listed = look.access === 'ok' || look.access === 'own_unknown';
      const entry = listed ? look.entries.find((one) => one.summary.name === name) : undefined;
      const row = containers.byName(name);
      if (row === null && entry === undefined) return refuse(reply, listed ? 'not_found' : 'docker_unreachable');
      if (hidden === true && row?.enabled === true && entry?.own !== true) return refuse(reply, 'invalid_input', 'hidden');
      const known = [...look.entries.map((one) => one.summary.name), ...deps.items.list('docker').map((one) => one.ref)];
      setHidden(deps.settings, 'docker', name, hidden === true, known);
      // Hidden by the owner: he has seen it, so it is no „neu" any more.
      if (hidden === true && entry !== undefined) containers.addSeen([name]);
      catalog.dropCache();
      deps.events.emit({ type: 'changed', what: 'overview' });
      return await itemOf(name);
    }

    let row = containers.byName(name);
    // Hiding needs the container to be off afterwards: what the request leaves of its switch.
    if (hidden === true && (enabled ?? row?.enabled ?? false)) return refuse(reply, 'invalid_input', 'hidden');
    // Etappe 16: only a folder not stored yet is checked against the paths; one stored is taken as it is (the path of the
    // container may be gone), so a list that only takes away needs no Docker.
    const stored = new Set(row?.excluded ?? []);
    const fresh = (excluded ?? []).filter((one) => !stored.has(one));
    // What Docker says. Without a row, or for a path or a new folder to leave out, the app must be able to check (P17):
    // the access `ok` and a fresh list.
    const checks = row === null || pathChange !== undefined || fresh.length > 0;
    const look = await catalog.look();
    if (checks && look.access !== 'ok') return refuse(reply, 'docker_unreachable');
    let pathSource: string | null = null;
    let own = look.access === 'ok' && look.entries.some((entry) => entry.summary.name === name && entry.own);
    if (checks) {
      let entry;
      try {
        entry = await catalog.find(name);
      } catch (err) {
        if (err instanceof DockerError) return refuse(reply, 'docker_unreachable');
        if (err instanceof TimeLimitError) return fileAccessTimedOut(request, reply, err, log);
        throw err;
      }
      if (entry === null) return refuse(reply, 'not_found');
      own = entry.own;
      if (!own && pathChange !== undefined) {
        const source = fieldOf(pathChange, 'source') as string;
        const ticked = fieldOf(pathChange, 'ticked') as boolean;
        const known = entry.paths.find((path) => path.source === source);
        // Only a path the container has can be chosen; ticking needs the full check (`readable`), unticking never does.
        if (known === undefined || (ticked && known.status !== 'readable')) return refuse(reply, 'invalid_input', 'path');
        pathSource = source;
      }
      // A new folder to leave out lies strictly inside a readable path of the container, ticked or not.
      const readable = entry.paths.filter((one) => one.status === 'readable');
      if (!own && fresh.some((one) => !readable.some((known) => strictlyInside(known.source, one)))) {
        return refuse(reply, 'invalid_input', 'excluded');
      }
    }
    // „diese App" is never switched on, ticked, or given targets: the catalog's own mark decides, not a name.
    if (own) return refuse(reply, 'invalid_input', 'name');

    // The question before the first upload over the internet (ED7, P23, CD23, CP53): only for the source (the first ticked
    // target in the order of the runs), the only target the container is stopped for. It asks when the source is over
    // the internet and its pair has no complete first upload, and the container is switched on or its source changes.
    if (confirmed !== true && (targetIds !== undefined || enabled === true)) {
      const all = deps.targets.list();
      const current = row?.targetIds ?? deps.areas.preselected('docker');
      const next = (targetIds as string[] | undefined) ?? current;
      const switchingOn = enabled === true && row?.enabled !== true;
      const before = copySource({ targetIds: current }, all);
      const first = copySource({ targetIds: next }, all);
      const asks = first !== null && isInternetKind(first.kind) && (switchingOn || first.id !== before?.id)
        && (row === null || deps.pairs.get(row.id, first.id)?.firstComplete !== true);
      if (first !== null && asks) {
        const sizeBytes = row === null ? null : deps.items.sourceState(row.id).lastSizeBytes;
        const error: ApiErrorBody['error'] = {
          code: 'first_upload_confirm', targetName: first.name, sizeBytes, uploadLimitMbit: first.uploadLimitMbit,
        };
        return reply.code(409).send({ error } satisfies ApiErrorBody);
      }
    }

    // Everything is valid: now the row, and what is named.
    row ??= containers.ensureItem(name);
    if (wait !== undefined) containers.setStopWait(row.id, wait as number);
    if (noPathsOk !== undefined) setNoPathsOk(deps.settings, row.id, noPathsOk, deps.items.list('docker').map((one) => one.id));
    if (pathSource !== null) containers.setPathChoice(row.id, pathSource, fieldOf(pathChange, 'ticked') as boolean);
    const nextExcluded = excluded === undefined ? undefined : withoutInner(excluded);
    if (enabled !== undefined || targetIds !== undefined || retention !== undefined || nextExcluded !== undefined) {
      deps.items.update(row.id, {
        enabled: enabled as boolean | undefined, targetIds: targetIds as string[] | undefined, retention, excluded: nextExcluded,
      });
    }
    // Etappe 16: more left out, so the next backup may be much smaller without anything being wrong.
    if (nextExcluded !== undefined) noteShrinkExpected(deps.settings, row.id, [...stored], nextExcluded);
    // Switched on, it leaves the hidden list (so it shows when it is off again later); hidden is a state of an off one.
    if (enabled === true) unhide(deps.settings, 'docker', [name]);
    else if (hidden !== undefined) {
      const known = [...look.entries.map((one) => one.summary.name), ...deps.items.list('docker').map((one) => one.ref)];
      setHidden(deps.settings, 'docker', name, hidden, known);
    }
    catalog.dropCache();
    deps.events.emit({ type: 'changed', what: 'overview' });
    return await itemOf(name);
  });

  /** The entry of the container as the overview shows it now. */
  async function itemOf(name: string): Promise<OverviewItem> {
    const overview = await deps.overview.getOverview(new Date());
    const found = overview.areas.find((area) => area.kind === 'docker')?.items.find((item) => item.name === name);
    if (found === undefined) throw new Error('The container is not in the overview');
    return found;
  }

  app.post('/api/docker/seen', NAMED_ERRORS, async (request, reply) => {
    const names = fieldOf(request.body, 'names') as DockerSeenRequest['names'] | undefined;
    const intro = fieldOf(request.body, 'intro');
    if (!Array.isArray(names) || names.length > SEEN_MAX || !names.every((name) => typeof name === 'string' && CONTAINER_NAME.test(name))) {
      return refuse(reply, 'invalid_input', 'names');
    }
    if (intro !== undefined && intro !== true) return refuse(reply, 'invalid_input', 'intro');
    const containers = deps.docker?.containers;
    if (containers === undefined) return refuse(reply, 'docker_unreachable');
    if (names.length > 0) containers.addSeen(names);
    if (intro === true) containers.setIntroShown();
    deps.events.emit({ type: 'changed', what: 'overview' });
    return reply.code(204).send();
  });

  /**
   * The checks of P17 for the names of „braucht" (`name` needs each of `needs`), before anything is stored: a name
   * without a row gets one, so Docker must list it now with the access `ok` (409 docker_unreachable, else 404
   * not_found); „diese App" is on neither side (the catalog's own mark decides, as at PATCH). With rows on both sides
   * the app works without Docker; „diese App" is then known only while the access is `ok`.
   */
  async function refuseNames(docker: NonNullable<AppDeps['docker']>, name: string, needs: readonly string[]): Promise<Refusal | null> {
    const { catalog, containers } = docker;
    const rowless = [name, ...needs].filter((one) => containers.byName(one) === null);
    let own: string | null;
    if (rowless.length > 0) {
      const listing = await catalog.listing();
      if (listing.access !== 'ok') return { code: 'docker_unreachable' };
      if (rowless.some((one) => !listing.names.has(one))) return { code: 'not_found' };
      own = listing.own;
    } else {
      const look = await catalog.look();
      own = look.access === 'ok' ? (look.entries.find((entry) => entry.own)?.summary.name ?? null) : null;
    }
    if (own === name) return { code: 'invalid_input', field: 'name' };
    if (own !== null && needs.includes(own)) return { code: 'invalid_input', field: 'needs' };
    return null;
  }

  // „Braucht" (P40): replaces the list; missing rows, the check for a circle and the writing are one transaction.
  app.put<{ Params: { name: string } }>('/api/docker/containers/:name/needs', NAMED_ERRORS, async (request, reply) => {
    const { name } = request.params;
    if (!CONTAINER_NAME.test(name)) return refuse(reply, 'invalid_input', 'name');
    const needs = fieldOf(request.body, 'needs');
    if (!isNeedsList(needs, name)) return refuse(reply, 'invalid_input', 'needs');
    const docker = deps.docker;
    if (docker === undefined) return refuse(reply, 'docker_unreachable');

    const refusal = await refuseNames(docker, name, needs);
    if (refusal !== null) return refuse(reply, refusal.code, refusal.field);
    try {
      docker.containers.setNeedsByName(name, needs);
    } catch (err) {
      if (err instanceof NeedsCircleError) return refuseCircle(reply, err);
      throw err;
    }
    deps.events.emit({ type: 'changed', what: 'overview' });
    return await itemOf(name);
  });

  // The answer to a suggestion (P41). Whether the suggestion is offered right now is not checked: it is only an offer.
  app.post<{ Params: { name: string; needs: string } }>('/api/docker/suggestions/:name/:needs', NAMED_ERRORS, async (request, reply) => {
    const { name, needs } = request.params;
    if (!CONTAINER_NAME.test(name)) return refuse(reply, 'invalid_input', 'name');
    if (!CONTAINER_NAME.test(needs) || needs === name) return refuse(reply, 'invalid_input', 'needs');
    const answer = fieldOf(request.body, 'answer');
    if (answer !== 'confirm' && answer !== 'refuse') return refuse(reply, 'invalid_input', 'answer');
    const docker = deps.docker;
    if (docker === undefined) return refuse(reply, 'docker_unreachable');
    const { containers } = docker;

    if (answer === 'confirm') {
      const refusal = await refuseNames(docker, name, [needs]);
      if (refusal !== null) return refuse(reply, refusal.code, refusal.field);
      // One more need must stay within NEEDS_MAX, as a list of PUT must.
      const row = containers.byName(name);
      const needed = containers.byName(needs);
      const current = row === null ? [] : containers.needs(row.id);
      if (current.length >= NEEDS_MAX && (needed === null || !current.includes(needed.id))) return refuse(reply, 'invalid_input', 'needs');
      try {
        containers.addNeedByName(name, needs, 'suggestion');
      } catch (err) {
        if (err instanceof NeedsCircleError) return refuseCircle(reply, err);
        throw err;
      }
    } else {
      // „Stimmt nicht" makes the row of the one that needs; the needed one is remembered by its name only.
      const refusal = await refuseNames(docker, name, []);
      if (refusal !== null) return refuse(reply, refusal.code, refusal.field);
      containers.refuseSuggestion(name, needs);
    }
    deps.events.emit({ type: 'changed', what: 'overview' });
    return reply.code(204).send();
  });

  // The open suggestions, computed afresh from the descriptions (P42); only views leave the cache, never a value.
  app.get('/api/docker/suggestions', NAMED_ERRORS, async (request, reply) => {
    const cache = deps.docker?.suggestions;
    const containers = deps.docker?.containers;
    if (cache === undefined || containers === undefined) return refuse(reply, 'docker_unreachable');
    // The name the owner reaches the server by counts as an address of the server (P43).
    cache.seenHost(request.hostname);
    let raw;
    try {
      raw = await cache.fresh(limitSignal(limits.docker.requestMs));
    } catch (err) {
      // The access is not ok (also own_unknown), or Docker did not answer within the limit.
      if (err instanceof DockerError || err instanceof TimeLimitError) return refuse(reply, 'docker_unreachable');
      throw err;
    }
    return { suggestions: openSuggestions(raw, containers) } satisfies SuggestionsResponse;
  });

  // Deleting a folder the app set aside (P53): only the id of its row and the typed name; no field of the body is a path.
  app.post<{ Params: { id: string } }>('/api/docker/set-aside/:id/delete', NAMED_ERRORS, async (request, reply) => {
    const deleter = deps.docker?.setAside;
    if (deleter === undefined) return refuse(reply, 'not_found');
    const name = fieldOf(request.body, 'name');
    if (typeof name !== 'string') return refuse(reply, 'invalid_input', 'name');
    try {
      await deleter.start(request.params.id, name);
    } catch (err) {
      if (err instanceof SetAsideDeleteRefused) {
        if (err.code === 'not_found') return refuse(reply, 'not_found');
        if (err.code === 'confirm_name') return refuse(reply, 'invalid_input', 'name');
        return refuse(reply, 'restore_place_not_allowed');
      }
      if (err instanceof TimeLimitError) return fileAccessTimedOut(request, reply, err, log);
      throw err;
    }
    // The row now says „wird gelöscht"; the deleter tells the end itself.
    deps.events.emit({ type: 'changed', what: 'overview' });
    return reply.code(202).send();
  });
}
