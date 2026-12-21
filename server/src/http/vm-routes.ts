import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ApiErrorBody, ApiErrorCode, OverviewItem, VmEstimate } from '../api-types.ts';
import { SHUTDOWN_WAIT_MAX_S, SHUTDOWN_WAIT_MIN_S } from '../limits.ts';
import { copySource } from '../runs/copy-plan.ts';
import { retentionOf } from '../store/retention.ts';
import type { VmLook } from '../vm/catalog.ts';
import { UUID_PATTERN } from '../vm/types.ts';
import type { AppDeps } from './app.ts';
import { fieldOf } from './auth-routes.ts';

// The routes behind the area „VMs" (design 8). The session guard protects them, and the request header the changing
// ones. A VM gets its row only when something is set on it (VD22); everything is checked before anything is stored, so a
// refused request leaves no row behind. No answer here carries a plan, the facts of a description or a description: the
// answer of PATCH is the entry of the overview, built field by field; a refusal names only its code, its field and, for
// `vm_confirm`, the estimates (numbers and ids).

/** Unexpected errors are logged by name: the messages of the stores and of libvirt can name paths. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

/** The most UUIDs one request of „neu" hides. */
const SEEN_MAX = 1000;

const STATUS: Partial<Record<ApiErrorCode, number>> = {
  not_found: 404, vm_confirm: 409, libvirt_unreachable: 503,
};

function refuse(reply: FastifyReply, code: ApiErrorCode, field?: string): FastifyReply {
  const error: ApiErrorBody['error'] = field === undefined ? { code } : { code, field };
  return reply.code(STATUS[code] ?? 400).send({ error } satisfies ApiErrorBody);
}

/** The UUID of the address in lower case, or null when it is none. */
function uuidOf(params: unknown): string | null {
  const { uuid } = params as { uuid: string };
  const lower = typeof uuid === 'string' ? uuid.toLowerCase() : '';
  return UUID_PATTERN.test(lower) ? lower : null;
}

/** The estimates built field by field: nothing of the catalog's own objects reaches the answer. */
function estimatesOf(estimates: readonly VmEstimate[]): VmEstimate[] {
  return estimates.map((one) => ({
    targetId: one.targetId, seconds: one.seconds, remote: one.remote, sizeBytes: one.sizeBytes, uploadLimitMbit: one.uploadLimitMbit,
  }));
}

export function registerVmRoutes(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'vm' | 'items' | 'targets' | 'pairs' | 'overview' | 'areas' | 'events'>,
): void {
  /** A list of ids of stored targets without duplicates, and at least one as soon as there is a target at all. */
  function isTickedList(ids: unknown): ids is string[] {
    if (!Array.isArray(ids)) return false;
    if (!ids.every((id) => typeof id === 'string' && deps.targets.get(id) !== null)) return false;
    if (new Set(ids).size !== ids.length) return false;
    return ids.length > 0 || deps.targets.list().length === 0;
  }

  /** The UUIDs the app still has: what libvirt lists (or the stored rows while it does not answer) and the rows. */
  function knownUuids(look: VmLook): string[] {
    return [...look.vms.map((one) => one.info.uuid), ...look.gone.map((one) => one.ref), ...deps.items.list('vms').map((one) => one.ref)];
  }

  app.patch<{ Params: { uuid: string } }>('/api/vms/:uuid', NAMED_ERRORS, async (request, reply) => {
    const uuid = uuidOf(request.params);
    if (uuid === null) return refuse(reply, 'invalid_input', 'uuid');

    // The body, in the shape of VmPatch.
    const body: unknown = request.body;
    const enabled = fieldOf(body, 'enabled');
    if (enabled !== undefined && typeof enabled !== 'boolean') return refuse(reply, 'invalid_input', 'enabled');
    const wait = fieldOf(body, 'shutdownWaitSeconds');
    if (wait !== undefined && !(typeof wait === 'number' && Number.isInteger(wait) && wait >= SHUTDOWN_WAIT_MIN_S && wait <= SHUTDOWN_WAIT_MAX_S)) {
      return refuse(reply, 'invalid_input', 'shutdownWaitSeconds');
    }
    const forceOff = fieldOf(body, 'forceOff');
    if (forceOff !== undefined && typeof forceOff !== 'boolean') return refuse(reply, 'invalid_input', 'forceOff');
    const targetIds = fieldOf(body, 'targetIds');
    if (targetIds !== undefined && !isTickedList(targetIds)) return refuse(reply, 'invalid_input', 'targetIds');
    const sentRetention = fieldOf(body, 'retention');
    const retention = sentRetention === undefined || sentRetention === null ? sentRetention : retentionOf(sentRetention);
    if (retention === null && sentRetention !== null) return refuse(reply, 'invalid_input', 'retention');
    const confirmed = fieldOf(body, 'confirmed');
    if (confirmed !== undefined && confirmed !== true) return refuse(reply, 'invalid_input', 'confirmed');
    const hidden = fieldOf(body, 'hidden');
    if (hidden !== undefined && typeof hidden !== 'boolean') return refuse(reply, 'invalid_input', 'hidden');
    // A VM that is switched on (or is being) cannot be hidden.
    if (hidden === true && enabled === true) return refuse(reply, 'invalid_input', 'hidden');
    const hiddenOnly = hidden !== undefined && enabled === undefined && wait === undefined && forceOff === undefined
      && targetIds === undefined && sentRetention === undefined;
    if (hidden === undefined && enabled === undefined && wait === undefined && forceOff === undefined && targetIds === undefined && sentRetention === undefined) {
      return refuse(reply, 'invalid_input');
    }

    const vm = deps.vm;
    if (vm === undefined) return refuse(reply, 'libvirt_unreachable');
    const { catalog, vms } = vm;

    // Hiding or showing alone: remembered by the UUID, no row is made.
    if (hiddenOnly) {
      const row = vms.byUuid(uuid);
      const look = await catalog.look();
      const listed = look.access === 'ok';
      const entry = listed ? (look.vms.find((one) => one.info.uuid === uuid) ?? null) : null;
      if (row === null && entry === null) return refuse(reply, listed ? 'not_found' : 'libvirt_unreachable');
      if (hidden === true) {
        if (entry !== null && !entry.info.persistent) return refuse(reply, 'invalid_input', 'uuid');
        if (row?.enabled === true) return refuse(reply, 'invalid_input', 'hidden');
      }
      vms.setHidden(uuid, hidden === true, knownUuids(look));
      // Hidden by the owner: he has seen it, so it is no „neu" any more.
      if (hidden === true && entry !== null) vms.addSeen([uuid]);
      deps.events.emit({ type: 'changed', what: 'overview' });
      return await itemOf(uuid);
    }
    if (hidden === true && (enabled ?? vms.byUuid(uuid)?.enabled ?? false)) return refuse(reply, 'invalid_input', 'hidden');

    // What libvirt says (the catalog's look also reads the description the estimate needs). Without a row the app must
    // be able to check that the VM is there (access `ok`, a fresh list); a row of a VM that is gone can still be set.
    let row = vms.byUuid(uuid);
    const look = await catalog.look();
    const listed = look.access === 'ok';
    const entry = listed ? (look.vms.find((one) => one.info.uuid === uuid) ?? null) : null;
    if (row === null) {
      if (!listed) return refuse(reply, 'libvirt_unreachable');
      if (entry === null) return refuse(reply, 'not_found');
    }
    // A VM that exists only until the next restart of the VM service has no switch (VD39).
    if (entry !== null && !entry.info.persistent) return refuse(reply, 'invalid_input', 'uuid');

    // The question before a first backup (VD17, CD23, CP54): only for the source (the first ticked target in the order
    // of the runs), the only target the VM is stopped for. Switching on asks always; a source that changes asks when
    // its pair has no state. One estimate, the source's. Without a source there is no question.
    if (confirmed !== true) {
      const all = deps.targets.list();
      const current = row?.targetIds ?? deps.areas.preselected('vms');
      const next = (targetIds as string[] | undefined) ?? current;
      const before = copySource({ targetIds: current }, all);
      const source = copySource({ targetIds: next }, all);
      const switchingOn = enabled === true && row?.enabled !== true;
      const changed = source !== null && source.id !== before?.id
        && (row === null || deps.pairs.get(row.id, source.id)?.lastSuccessAt == null);
      if (source !== null && (switchingOn || changed)) {
        // The estimate needs the description, read through an access that is `ok`.
        if (!listed) return refuse(reply, 'libvirt_unreachable');
        const error: ApiErrorBody['error'] = {
          code: 'vm_confirm', estimates: estimatesOf(catalog.estimates(uuid, [source.id])),
        };
        return reply.code(409).send({ error } satisfies ApiErrorBody);
      }
    }

    // Everything is valid: now the row, and what is named.
    row ??= vms.ensureItem(uuid, entry!.info.name);
    if (wait !== undefined) vms.setShutdownWait(row.id, wait as number);
    if (forceOff !== undefined) vms.setForceOff(row.id, forceOff as boolean);
    if (enabled !== undefined || targetIds !== undefined || retention !== undefined) {
      deps.items.update(row.id, {
        enabled: enabled as boolean | undefined, targetIds: targetIds as string[] | undefined, retention,
      });
    }
    // Switched on, it leaves the hidden list (so it shows when it is off again later); hidden is a state of an off one.
    if (enabled === true) vms.unhide([uuid]);
    else if (hidden !== undefined) vms.setHidden(uuid, hidden, knownUuids(look));
    deps.events.emit({ type: 'changed', what: 'overview' });
    return await itemOf(uuid);
  });

  /** The entry of the VM as the overview shows it now. */
  async function itemOf(uuid: string): Promise<OverviewItem> {
    const overview = await deps.overview.getOverview(new Date());
    const found = overview.areas.find((area) => area.kind === 'vms')?.items.find((item) => item.vm?.uuid === uuid);
    if (found === undefined) throw new Error('The VM is not in the overview');
    return found;
  }

  app.post('/api/vms/seen', NAMED_ERRORS, async (request, reply) => {
    const uuids = fieldOf(request.body, 'uuids');
    const intro = fieldOf(request.body, 'intro');
    if (!Array.isArray(uuids) || uuids.length > SEEN_MAX || !uuids.every((one) => typeof one === 'string' && UUID_PATTERN.test(one.toLowerCase()))) {
      return refuse(reply, 'invalid_input', 'uuids');
    }
    if (intro !== undefined && intro !== true) return refuse(reply, 'invalid_input', 'intro');
    const vms = deps.vm?.vms;
    if (vms === undefined) return refuse(reply, 'libvirt_unreachable');
    if (uuids.length > 0) vms.addSeen(uuids as string[]);
    if (intro === true) vms.setIntroShown();
    deps.events.emit({ type: 'changed', what: 'overview' });
    return reply.code(204).send();
  });

  // „Ist erledigt" (design 5): the owner typed the name of the VM; the app backs it up again.
  app.post<{ Params: { uuid: string } }>('/api/vms/:uuid/restore-done', NAMED_ERRORS, async (request, reply) => {
    const uuid = uuidOf(request.params);
    if (uuid === null) return refuse(reply, 'invalid_input', 'uuid');
    const confirmName = fieldOf(request.body, 'confirmName');
    if (typeof confirmName !== 'string') return refuse(reply, 'invalid_input', 'confirmName');
    const vms = deps.vm?.vms;
    if (vms === undefined) return refuse(reply, 'libvirt_unreachable');
    const row = vms.byUuid(uuid);
    if (row === null) return refuse(reply, 'not_found');
    // The stored name as typed, case and white space included; both in NFC, as at the removal of an entry.
    if (confirmName.normalize('NFC') !== row.name.normalize('NFC')) return refuse(reply, 'invalid_input', 'confirmName');
    vms.markRestoreIncomplete(row.id, null);
    deps.events.emit({ type: 'changed', what: 'overview' });
    return reply.code(204).send();
  });
}
