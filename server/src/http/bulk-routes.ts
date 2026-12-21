import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ApiErrorBody, BulkChange, BulkResponse, EntryRef } from '../api-types.ts';
import { type BulkEntry, type BulkFacts, needsConfirm, planBulk } from '../bulk/plan.ts';
import type { DockerListing } from '../docker/catalog.ts';
import { componentOf } from '../docker/groups.ts';
import { CONTAINER_NAME } from '../docker/types.ts';
import { BULK_MAX } from '../limits.ts';
import { unhide } from '../store/hidden-entries.ts';
import { sizeStillFits } from '../store/size-outdated.ts';
import type { VmLook } from '../vm/catalog.ts';
import { UUID_PATTERN } from '../vm/types.ts';
import type { AppDeps } from './app.ts';
import { fieldOf } from './auth-routes.ts';

// „Viele auf einmal" (Etappe 9, Design 8.4): one order that switches many folders, containers and VMs on or off and
// gives them targets or takes targets away, all or nothing. It asks once for all (409 bulk_confirm with the plan and
// its fingerprint) whenever the single routes would ask for one of them, and asks again when anything changed between
// the question and the yes. The session guard protects the route, and the request header. Nothing here answers with a
// path, an address or a user: the names are those of the entries and the targets.

/** Unexpected errors are logged by name: the messages of the stores, of Docker and of libvirt can name paths. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

/** The longest id of a folder's entry the route reads (a UUID; anything longer is no id of the app). */
const ID_MAX = 100;

function invalid(reply: FastifyReply, field: string): FastifyReply {
  return reply.code(400).send({ error: { code: 'invalid_input', field } } satisfies ApiErrorBody);
}

/** The entry as the request names it, the UUID of a VM in lower case; null when it is none. */
function entryOf(value: unknown): EntryRef | null {
  const kind = fieldOf(value, 'kind');
  if (kind === 'folders') {
    const id = fieldOf(value, 'id');
    return typeof id === 'string' && id.length > 0 && id.length <= ID_MAX ? { kind, id } : null;
  }
  if (kind === 'docker') {
    const name = fieldOf(value, 'name');
    return typeof name === 'string' && CONTAINER_NAME.test(name) ? { kind, name } : null;
  }
  if (kind === 'vms') {
    const uuid = fieldOf(value, 'uuid');
    const lower = typeof uuid === 'string' ? uuid.toLowerCase() : '';
    return UUID_PATTERN.test(lower) ? { kind, uuid: lower } : null;
  }
  return null;
}

/** A list of ids of stored targets, none twice; undefined stays undefined, anything else is null. */
function idsOf(value: unknown, known: ReadonlySet<string>): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && known.has(id))) return null;
  return new Set(value).size === value.length ? (value as string[]) : null;
}

/** The fields a change may have. Anything else (own numbers, a path) is not for this order and refuses it. */
const CHANGE_FIELDS = new Set(['entry', 'enabled', 'addTargetIds', 'removeTargetIds']);

/** One change in the shape of BulkChange, rebuilt field by field; null when it is none (nothing to do counts as none). */
function changeOf(value: unknown, known: ReadonlySet<string>): BulkChange | null {
  if (typeof value !== 'object' || value === null || Object.keys(value).some((key) => !CHANGE_FIELDS.has(key))) return null;
  const entry = entryOf(fieldOf(value, 'entry'));
  const enabled = fieldOf(value, 'enabled');
  const add = idsOf(fieldOf(value, 'addTargetIds'), known);
  const remove = idsOf(fieldOf(value, 'removeTargetIds'), known);
  if (entry === null || (enabled !== undefined && typeof enabled !== 'boolean') || add === null || remove === null) return null;
  if (enabled === undefined && add === undefined && remove === undefined) return null;
  // A target both to add and to take away says nothing clear.
  if (add !== undefined && remove !== undefined && add.some((id) => remove.includes(id))) return null;
  const change: BulkChange = { entry };
  if (enabled !== undefined) change.enabled = enabled;
  if (add !== undefined) change.addTargetIds = add;
  if (remove !== undefined) change.removeTargetIds = remove;
  return change;
}

const keyOf = (entry: EntryRef): string =>
  `${entry.kind}\n${entry.kind === 'folders' ? entry.id : entry.kind === 'docker' ? entry.name : entry.uuid}`;

export function registerBulkRoutes(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'items' | 'targets' | 'pairs' | 'areas' | 'docker' | 'vm' | 'events' | 'settings'>,
  log: (line: string) => void = () => {},
): void {
  /** The speed measured last at the target: the pair that made progress last (as the view of a target reads it). */
  function measured(targetId: string): number | null {
    let speed: number | null = null;
    let at = Number.NEGATIVE_INFINITY;
    for (const row of deps.pairs.ofTarget(targetId)) {
      const progress = row.upload?.progressAt == null ? Number.NaN : Date.parse(row.upload.progressAt);
      if (!Number.isNaN(progress) && progress > at) {
        at = progress;
        speed = row.upload?.rateBytesPerSecond ?? null;
      }
    }
    return speed;
  }

  app.post('/api/entries/bulk', NAMED_ERRORS, async (request, reply) => {
    // Step 1, the shape (nothing is written before the yes).
    const sent = fieldOf(request.body, 'changes');
    if (!Array.isArray(sent) || sent.length === 0 || sent.length > BULK_MAX) return invalid(reply, 'changes');
    const confirm = fieldOf(request.body, 'confirm');
    if (confirm !== undefined && typeof confirm !== 'string') return invalid(reply, 'confirm');
    const known = new Set(deps.targets.list().map((target) => target.id));
    const changes: BulkChange[] = [];
    const seen = new Set<string>();
    for (const [index, value] of sent.entries()) {
      const change = changeOf(value, known);
      // An entry at most once; an unknown target refuses the whole order.
      if (change === null || seen.has(keyOf(change.entry))) return invalid(reply, `changes.${index}`);
      seen.add(keyOf(change.entry));
      changes.push(change);
    }

    // What Docker and libvirt say, asked once each and only when the order names such an entry. Docker afresh (as the
    // routes of „braucht" ask it); libvirt through the catalog's look, which also reads the descriptions the estimates need.
    const { docker, vm } = deps;
    const listing: DockerListing | null = docker !== undefined && changes.some((change) => change.entry.kind === 'docker')
      ? await docker.catalog.listing()
      : null;
    const look: VmLook | null = vm !== undefined && changes.some((change) => change.entry.kind === 'vms') ? await vm.catalog.look() : null;
    // A target removed while the route waited (R2-U1) refuses the whole order as an unknown one: else its id would be
    // written into an entry. Only a target no entry ticks can be removed, so the rows themselves hold no such id.
    const still = new Set(deps.targets.list().map((target) => target.id));
    for (const [index, change] of changes.entries()) {
      if ([...(change.addTargetIds ?? []), ...(change.removeTargetIds ?? [])].some((id) => !still.has(id))) {
        return invalid(reply, `changes.${index}`);
      }
    }
    const own = listing?.access === 'ok' ? listing.own : null;
    const libvirtOk = look?.access === 'ok';
    const listedVm = (uuid: string) => (libvirtOk ? (look!.vms.find((one) => one.info.uuid === uuid) ?? null) : null);
    // „diese App" and a VM that exists only until the next restart of the VM service refuse the whole order (E9-14).
    for (const [index, change] of changes.entries()) {
      const { entry } = change;
      if (entry.kind === 'docker' && own !== null && entry.name === own) return invalid(reply, `changes.${index}`);
      if (entry.kind === 'vms' && listedVm(entry.uuid)?.info.persistent === false) return invalid(reply, `changes.${index}`);
    }

    // What each entry is now. A container or VM without a row needs Docker or libvirt to say it is there.
    const entries = changes.map(({ entry }): BulkEntry => {
      if (entry.kind === 'folders') {
        const row = deps.items.get(entry.id);
        return row === null || row.kind !== 'folders'
          ? { found: false, name: entry.id, reason: 'not_found' }
          : { found: true, name: row.name, row, preselected: [] };
      }
      if (entry.kind === 'docker') {
        const row = docker?.containers.byName(entry.name) ?? null;
        if (row !== null) return { found: true, name: entry.name, row, preselected: [] };
        if (listing === null || listing.access !== 'ok') return { found: false, name: entry.name, reason: 'docker_unreachable' };
        if (!listing.names.has(entry.name)) return { found: false, name: entry.name, reason: 'not_found' };
        return { found: true, name: entry.name, row: null, preselected: deps.areas.preselected('docker') };
      }
      const row = vm?.vms.byUuid(entry.uuid) ?? null;
      if (row !== null) return { found: true, name: row.name, row, preselected: [] };
      // Without a row the app knows no name of the VM but its UUID.
      if (!libvirtOk) return { found: false, name: entry.uuid, reason: 'libvirt_unreachable' };
      const listed = listedVm(entry.uuid);
      if (listed === null) return { found: false, name: entry.uuid, reason: 'not_found' };
      return { found: true, name: listed.info.name, row: null, preselected: deps.areas.preselected('vms') };
    });
    const facts: BulkFacts = {
      targets: deps.targets.list(),
      entries,
      pair: (itemId, targetId) => deps.pairs.get(itemId, targetId),
      // A size measured with other subfolders is no estimate (store/size-outdated.ts): asked about without one.
      sizeOf: (itemId) => (sizeStillFits(deps.settings, itemId) ? deps.items.sourceState(itemId).lastSizeBytes : null),
      measured,
      groupOf: (itemId) => {
        if (docker === undefined) return [];
        return componentOf([itemId], docker.containers).filter((id) => id !== itemId)
          .flatMap((id) => deps.items.get(id)?.name ?? []).filter((name) => name !== own);
      },
      estimate: (uuid, targetId) => {
        if (vm === undefined || !libvirtOk) return null;
        const found = vm.catalog.estimates(uuid, [targetId])[0];
        return found === undefined ? null
          : { seconds: found.seconds, remote: found.remote, sizeBytes: found.sizeBytes, uploadLimitMbit: found.uploadLimitMbit };
      },
    };

    // Steps 2 and 3: the plan; the question, unless the yes names exactly this plan of exactly this order.
    const { plan, writes } = planBulk({ changes }, facts);
    if (needsConfirm(plan) && confirm !== plan.fingerprint) {
      return reply.code(409).send({ error: { code: 'bulk_confirm', plan } } satisfies ApiErrorBody);
    }

    // Step 4: everything in one savepoint; anything that throws rolls everything back and answers internal_error.
    deps.items.inSavepoint('bulk', () => {
      // The rows first (with the preselection), then what changes.
      const ids = writes.map((write) => {
        if (write.itemId !== null) return write.itemId;
        if (write.entry.kind === 'docker') return docker!.containers.ensureItem(write.entry.name).id;
        if (write.entry.kind === 'vms') return vm!.vms.ensureItem(write.entry.uuid, write.name).id;
        throw new Error('A folder always has its row');
      });
      writes.forEach((write, index) => {
        if (write.enabled === undefined && write.targetIds === undefined) return;
        deps.items.update(ids[index]!, { enabled: write.enabled, targetIds: write.targetIds });
      });
      // Switched on, an entry leaves the hidden list (so it shows when it is off again later).
      const on = writes.filter((write) => write.enabled === true);
      unhide(deps.settings, 'docker', on.flatMap((write) => (write.entry.kind === 'docker' ? [write.entry.name] : [])));
      unhide(deps.settings, 'vms', on.flatMap((write) => (write.entry.kind === 'vms' ? [write.entry.uuid] : [])));
    });
    log(`Sammelauftrag: ${plan.changed} geändert, ${plan.skipped.length} nicht`);
    if (writes.some((write) => write.entry.kind === 'docker')) docker?.catalog.dropCache();
    deps.events.emit({ type: 'changed', what: 'overview' });
    deps.events.emit({ type: 'changed', what: 'targets' });

    // Step 5. `working` (R17): a run works, and it is no restore and no check. Such a run takes only the entries it read
    // at its start, but reads each again before its turn: one switched off meanwhile is passed over (U1, bulk.test.ts).
    const current = deps.events.current();
    const working = current !== null && current.restore === undefined && current.checkTarget === undefined;
    return { changed: plan.changed, unchanged: plan.unchanged, skipped: plan.skipped, working } satisfies BulkResponse;
  });
}
