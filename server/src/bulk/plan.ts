import { createHash } from 'node:crypto';
import type { BulkChange, BulkPlan, BulkRequest, BulkSkipReason, EntryRef, VmEstimate } from '../api-types.ts';
import { copySource } from '../runs/copy-plan.ts';
import type { Item } from '../store/items.ts';
import type { PairState } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import { isInternetKind } from '../targets/kinds.ts';

// The bulk order (Etappe 9, Design 8.4 steps 2 and 3), pure: what each change does, with exactly the rules of the
// single routes, so that no question of theirs is lost (Review Focus 2):
// - a container: `PATCH /api/docker/containers/:name` asks first_upload_confirm (docker-routes.ts, the source over the
//   internet without a complete first upload, when it is switched on or its source changes) → firstUploads, and its
//   group over „braucht" under holds.with of that source when it will be on; else it is held for its source when it is
//   switched on, or stays on and its source changes → holds, with its group (what a run stops with it,
//   docker/groups.ts planGroups);
// - a VM: `PATCH /api/vms/:uuid` asks vm_confirm (vm-routes.ts, switched on, or a new source without a state; also a VM
//   that is off) → shutdowns, with the estimate of its source;
// - a folder: what the dialog „Wohin und wie lange" asks (FolderTargetsDialog.tsx questionsFor, E9-20) → folderUploads;
// - every kind: a target taken away with states in it → dropped; a container or VM: a new target over the internet that
//   is not its source → firstCopies.
// The route reads the facts (rows, Docker, libvirt) and writes; nothing here reads a disk, the database or the clock.

/** What the route found for the entry of one change, at the same index as `request.changes`. */
export type BulkEntry =
  | {
    found: true;
    /** The name of the entry (a folder's, a container's, a VM's in Unraid). */
    name: string;
    /** Its row; null: a container or VM without one yet (made only after the yes, with `preselected`). */
    row: Item | null;
    /** What a container or VM without a row ticks (AreaStore.preselected, Design 8.5); unused with a row. */
    preselected: readonly string[];
  }
  | { found: false; name: string; reason: Exclude<BulkSkipReason, 'no_target_left'> };

/** Everything the plan reads, gathered by the route before (Design 8.4 step 1). */
export interface BulkFacts {
  /** Every target that is set up. */
  targets: readonly Target[];
  entries: readonly BulkEntry[];
  pair(itemId: string, targetId: string): Pick<PairState, 'lastSuccessAt' | 'firstComplete'> | null;
  /** The size of the entry as the app knows it (item_state.last_size_bytes); null: unknown. */
  sizeOf(itemId: string): number | null;
  /** The speed last measured at the target (as `TargetView.measuredBytesPerSecond`); null: none. */
  measured(targetId: string): number | null;
  /** The names of the other members of the container's group over „braucht" (componentOf), never „diese App"; [] alone. */
  groupOf(itemId: string): readonly string[];
  /** The estimate of the VM for the target (VmCatalog.estimates); null: libvirt does not answer, so there is none. */
  estimate(uuid: string, targetId: string): Omit<VmEstimate, 'targetId'> | null;
}

/** What is written after the yes: the row (made first when `itemId` is null), then what changes. */
export interface BulkWrite {
  entry: EntryRef;
  name: string;
  itemId: string | null;
  enabled?: boolean;
  targetIds?: string[];
}

type PlanBody = Omit<BulkPlan, 'fingerprint'>;

/** The JSON of a value with the keys of every object sorted; undefined values left out as JSON.stringify does. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((one) => (one === undefined ? 'null' : canonical(one))).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * What a changed entry is after the write: switched on or not, and the targets it ticks (in the order written). The
 * fingerprint covers it (R2-M4), so that a yes writes exactly what was planned when the question was asked, also what
 * asks nothing (a new row's preselection, the targets of a row changed meanwhile). Only ids and a switch: nothing secret.
 */
export interface BulkAfter {
  entry: EntryRef;
  enabled: boolean;
  targetIds: readonly string[];
}

/**
 * SHA-256 (hex, lower case) over the JSON with sorted keys of { plan without fingerprint, request without confirm, what
 * each changed entry is afterwards }.
 */
export function fingerprintOf(plan: PlanBody, request: BulkRequest, after: readonly BulkAfter[] = []): string {
  const { confirm: _, ...asked } = request;
  return createHash('sha256').update(canonical({ plan, request: asked, after }), 'utf8').digest('hex');
}

/** One of holds, shutdowns, firstUploads, folderUploads, dropped, firstCopies, skipped is not empty (E9-12). */
export function needsConfirm(plan: BulkPlan): boolean {
  return plan.holds.length > 0 || plan.shutdowns.length > 0 || plan.firstUploads.length > 0 || plan.folderUploads.length > 0
    || plan.dropped.length > 0 || plan.firstCopies.length > 0 || plan.skipped.length > 0;
}

/** A list per key in the order the keys came first. */
class Grouped<T> {
  readonly order: string[] = [];
  readonly lists = new Map<string, T[]>();

  add(key: string, ...values: T[]): void {
    let list = this.lists.get(key);
    if (list === undefined) {
      list = [];
      this.lists.set(key, list);
      this.order.push(key);
    }
    list.push(...values);
  }

  get(key: string): T[] {
    return this.lists.get(key) ?? [];
  }
}

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id) => b.includes(id));

/** What one entry adds to the plan; kept apart until it is clear the entry is not skipped. */
interface Share {
  /** named: the entry itself stands under holds; false: only its group does (it is in firstUploads, R14). */
  hold?: { source: Target; group: readonly string[]; named: boolean };
  shutdown?: BulkPlan['shutdowns'][number];
  firstUpload?: BulkPlan['firstUploads'][number];
  folderUploads: Target[];
  dropped: Target[];
  firstCopies: Target[];
}

export function planBulk(request: BulkRequest, facts: BulkFacts): { plan: BulkPlan; writes: BulkWrite[] } {
  const byId = new Map(facts.targets.map((target) => [target.id, target]));
  const holds = new Grouped<string>();
  const holdGroups = new Grouped<string>();
  /** The containers in firstUploads, by the id of their source. */
  const uploading = new Grouped<string>();
  const shutdowns: BulkPlan['shutdowns'] = [];
  const firstUploads: BulkPlan['firstUploads'] = [];
  const folderUploads = new Grouped<{ name: string; sizeBytes: number | null }>();
  const dropped = new Grouped<string>();
  const firstCopies = new Grouped<string>();
  const skipped: BulkPlan['skipped'] = [];
  const writes: BulkWrite[] = [];
  const afterwards: BulkAfter[] = [];
  let changed = 0;
  let unchanged = 0;

  request.changes.forEach((change: BulkChange, index) => {
    const entry = facts.entries[index];
    if (entry === undefined) throw new Error(`No facts for change ${index}`);
    if (!entry.found) {
      skipped.push({ name: entry.name, reason: entry.reason });
      return;
    }
    const { name, row } = entry;
    const kind = change.entry.kind;
    const pairOf = (target: Target) => (row === null ? null : facts.pair(row.id, target.id));

    // Design 8.4 step 2: (targets of the row, else the preselection) + add − remove.
    const current = row?.targetIds ?? [...entry.preselected];
    const add = change.addTargetIds ?? [];
    const remove = change.removeTargetIds ?? [];
    const next = [...current.filter((id) => !remove.includes(id)), ...unique(add).filter((id) => !current.includes(id))];
    // E9-17: taking away what would leave the entry without any target, while targets are set up, changes nothing.
    if (next.length === 0 && facts.targets.length > 0 && current.some((id) => remove.includes(id))) {
      skipped.push({ name, reason: 'no_target_left' });
      return;
    }
    const enabledBefore = row?.enabled ?? false;
    const enabledAfter = change.enabled ?? enabledBefore;
    const targetsChanged = !sameSet(current, next);
    if (enabledAfter === enabledBefore && !targetsChanged) {
      unchanged += 1;
      return;
    }

    const switchingOn = enabledAfter && !enabledBefore;
    const before = copySource({ targetIds: current }, facts.targets);
    const after = copySource({ targetIds: next }, facts.targets);
    const sourceMoves = after !== null && after.id !== before?.id;
    const added = next.filter((id) => !current.includes(id)).flatMap((id) => byId.get(id) ?? []);
    const share: Share = {
      folderUploads: [],
      // Every kind: a target taken away that holds states of the entry (the dialog's question „dropped").
      dropped: current.filter((id) => !next.includes(id)).flatMap((id) => byId.get(id) ?? [])
        .filter((target) => pairOf(target)?.lastSuccessAt != null),
      // A container or VM: a new target over the internet that is not its source and has no complete first backup there.
      firstCopies: kind === 'folders' ? [] : added.filter((target) => isInternetKind(target.kind) && target.id !== after?.id
        && pairOf(target)?.firstComplete !== true),
    };

    if (kind === 'docker' && after !== null) {
      // docker-routes.ts: first_upload_confirm for the source over the internet without a complete first upload, when the
      // container is switched on or its source changes, whether it is on or off.
      if (isInternetKind(after.kind) && (switchingOn || sourceMoves) && pairOf(after)?.firstComplete !== true) {
        share.firstUpload = {
          name, targetName: after.name, sizeBytes: row === null ? null : facts.sizeOf(row.id), uploadLimitMbit: after.uploadLimitMbit,
        };
        // R14: it is named there, not under holds; but a run that backs it up stops its group with it, so the group is
        // named under holds of that source (with names empty when no other container is held there).
        if (enabledAfter && row !== null) share.hold = { source: after, group: facts.groupOf(row.id), named: false };
      } else if (switchingOn || (enabledBefore && enabledAfter && sourceMoves)) {
        // Held for its source from now on, and with it everything connected over „braucht".
        share.hold = { source: after, group: row === null ? [] : facts.groupOf(row.id), named: true };
      }
    }
    if (kind === 'vms' && after !== null) {
      // vm-routes.ts: vm_confirm when it is switched on, or its new source has no state yet; also for a VM that is off.
      const newSourceWithoutState = sourceMoves && pairOf(after)?.lastSuccessAt == null;
      if (switchingOn || newSourceWithoutState) {
        const uuid = (change.entry as Extract<EntryRef, { kind: 'vms' }>).uuid;
        const estimate = facts.estimate(uuid, after.id);
        // The estimate needs the description, read through an access that is ok: without it the VM is not changed.
        if (estimate === null) {
          skipped.push({ name, reason: 'libvirt_unreachable' });
          return;
        }
        share.shutdown = {
          name, targetName: after.name, seconds: estimate.seconds, remote: estimate.remote, sizeBytes: estimate.sizeBytes,
          uploadLimitMbit: estimate.uploadLimitMbit,
        };
      }
    }
    if (kind === 'folders') {
      // The dialog's question „upload": a new target over the internet without a complete first backup there.
      share.folderUploads = added.filter((target) => isInternetKind(target.kind) && pairOf(target)?.firstComplete !== true);
    }

    // The entry is changed: its share of the plan, and its write.
    changed += 1;
    if (share.hold !== undefined) {
      const { source, group, named } = share.hold;
      if (named) holds.add(source.id, name);
      else if (group.length > 0) holds.add(source.id);
      holdGroups.add(source.id, ...group);
    }
    if (share.shutdown !== undefined) shutdowns.push(share.shutdown);
    if (share.firstUpload !== undefined) {
      firstUploads.push(share.firstUpload);
      uploading.add(after!.id, name);
    }
    const size = row === null ? null : facts.sizeOf(row.id);
    for (const target of share.folderUploads) folderUploads.add(target.id, { name, sizeBytes: size });
    for (const target of share.dropped) dropped.add(target.id, name);
    for (const target of share.firstCopies) firstCopies.add(target.id, name);
    const write: BulkWrite = { entry: change.entry, name, itemId: row?.id ?? null };
    if (enabledAfter !== enabledBefore) write.enabled = enabledAfter;
    // A new row gets its targets written, so that it ticks what was planned whatever the preselection says by then.
    if (targetsChanged || row === null) write.targetIds = next;
    writes.push(write);
    afterwards.push({ entry: change.entry, enabled: enabledAfter, targetIds: next });
  });

  // Every list per target is kept by the target's id and named by its name.
  const nameOf = (targetId: string): string => byId.get(targetId)!.name;
  const body: PlanBody = {
    holds: holds.order.map((targetId) => {
      const names = holds.get(targetId);
      // Members of the groups not named already for this source (held, or in firstUploads): stopped with them, as a run
      // stops the whole group (docker/groups.ts planGroups).
      const named = new Set([...names, ...uploading.get(targetId)]);
      return { targetName: nameOf(targetId), names, with: unique(holdGroups.get(targetId)).filter((member) => !named.has(member)) };
    }).filter((hold) => hold.names.length > 0 || hold.with.length > 0),
    shutdowns,
    firstUploads,
    folderUploads: folderUploads.order.map((targetId) => {
      const target = byId.get(targetId)!;
      const entries = folderUploads.get(targetId);
      const sizes = entries.map((one) => one.sizeBytes);
      return {
        targetName: target.name, names: entries.map((one) => one.name),
        // E9-23: the sum of the sizes the app knows; null as soon as one is missing.
        sizeBytes: sizes.some((size) => size === null) ? null : (sizes as number[]).reduce((sum, size) => sum + size, 0),
        uploadLimitMbit: target.uploadLimitMbit, measuredBytesPerSecond: facts.measured(target.id),
      };
    }),
    dropped: dropped.order.map((targetId) => ({ targetName: nameOf(targetId), names: dropped.get(targetId) })),
    firstCopies: firstCopies.order.map((targetId) => ({ targetName: nameOf(targetId), names: firstCopies.get(targetId) })),
    skipped,
    changed,
    unchanged,
  };
  return { plan: { fingerprint: fingerprintOf(body, request, afterwards), ...body }, writes };
}
