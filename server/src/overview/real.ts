import path from 'node:path';
import type {
  AreaKind, ContainerFacts, Overview, OverviewArea, OverviewItem, OverviewTarget, VmFacts,
} from '../api-types.ts';
import type { DockerCatalog } from '../docker/catalog.ts';
import type { AreaStore } from '../store/areas.ts';
import { isDeepExclusion, type Item, type ItemStore } from '../store/items.ts';
import type { NotifyStore } from '../store/notify.ts';
import type { ProtectedDayStore } from '../store/protected-days.ts';
import type { RunStore } from '../store/runs.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import {
  collectFacts, createFolderReader, type EntryFacts, type FolderFacts, type ItemFacts, type ItemParts, latest, type PartsDeps,
  presentTargets, type SetTimer, type StatusDeps, UNKNOWN,
} from '../status/facts.ts';
import { statusOf } from '../status/reasons.ts';
import { createStatus } from '../status/status.ts';
import type { StatusSource } from '../status/view.ts';
import { AREA_KINDS } from '../runs/scope-areas.ts';
import { kindPlan, taktsOf } from '../schedule/target-schedule.ts';
import type { TargetKindRow } from '../store/target-kinds.ts';
import type { VmCatalog } from '../vm/catalog.ts';
import { itemCopyView } from './copy-view.ts';
import { DAYS_SHOWN, dayResults, lastDays, localDay, midnightBefore } from './days.ts';
import { dueOf } from './pairs.ts';
import type { OverviewProvider } from './provider.ts';

// The overview as the store and the disk tell it, read afresh for every
// request. It claims nothing it does not know: a folder that cannot be read,
// or not in time, has no count; a removed target is not named; a switched-off
// entry does not count towards the state, except that once stored it makes
// "nothing backed up yet" untrue. What is wrong the state of the server
// decides (status/, Design 2.1); the overview shows it as its `status`.

// What the folders, the reading and the state of the server share lives in status/facts.ts; the routes of the entries
// take it from here, as before.
export {
  folderFacts, itemParts, subfolderFacts, type FolderFacts, type ItemFacts, type ItemParts, type PartsDeps, type SetTimer,
} from '../status/facts.ts';

export interface RealOverviewDeps extends PartsDeps {
  items: Pick<ItemStore, 'list' | 'sourceState'>;
  areas: Pick<AreaStore, 'defaultTargets' | 'preselected'>;
  targets: Pick<TargetStore, 'get' | 'list'>;
  /** Where the shares live, the root of the folders to back up. */
  sharesRoot: string;
  /** FOLDER_WAIT_MS unless a test says otherwise. */
  folderWaitMs?: number;
  /** setTimeout unless a test says otherwise. */
  setTimer?: SetTimer;
  /** The containers of the server; without it the area `docker` stays empty. */
  docker?: DockerCatalog;
  /** The VMs of the server (the same catalog the routes use, `AppDeps.vm`); without it the area `vms` stays empty. */
  vm?: { catalog: VmCatalog };
  /** The newest finished backup run (run_warning, Design 5.4); main.ts sets it. Without it: no run_warning. */
  runs?: Pick<RunStore, 'newestFinished'>;
  /**
   * The channels (notify_failing) and the reasons already seen (the threshold of almost_full, Design 5.3); main.ts sets
   * it. Without it: no notify_failing, no threshold at almost_full.
   */
  notify?: Pick<NotifyStore, 'channels' | 'seenKeys'>;
  /** Etappe 11 (P13): the results of the backup runs for the calendar; main.ts sets it. Without it: 28 days of null. */
  runResults?: Pick<RunStore, 'backupResultsSince'>;
  /** Etappe 11 (P13): the protected amount per day for the curve; main.ts sets it. Without it: no history. */
  protectedDays?: Pick<ProtectedDayStore, 'since'>;
}

/**
 * The share a folder lies in, read from the paths alone (nothing on the disk): its name, its path, and the path of the
 * folder below it with `/`. Null for the share itself and for a folder outside every share.
 */
export function parentOf(sharesRoot: string, folder: string): OverviewItem['parent'] | null {
  const below = path.relative(path.resolve(sharesRoot), path.resolve(folder));
  if (below === '' || path.isAbsolute(below) || below.split(path.sep)[0] === '..') return null;
  const [share, ...rest] = below.split(path.sep).filter((part) => part !== '');
  if (share === undefined || rest.length === 0) return null;
  return { name: share, path: path.join(sharesRoot, share), rest: rest.join('/') };
}

/**
 * A folder entry as the overview shows it. With `sharesRoot` an entry inside a share names it (`parent`); the containers
 * and VMs, which reuse this view, give none.
 */
export function folderItemView(item: Item, parts: ItemParts, facts: FolderFacts, sharesRoot?: string): OverviewItem {
  const { source, pairs } = parts;
  // While the hold stands, shrunk and incomplete looks like shrunk; the incomplete shows after confirming.
  let lastWarning: OverviewItem['lastWarning'] = null;
  if (source.holdBytes !== null) lastWarning = 'shrunk';
  else if (pairs.some((pair) => pair.state === 'unreadable')) lastWarning = 'unreadable';
  const parent = sharesRoot === undefined || item.kind !== 'folders' ? null : parentOf(sharesRoot, item.ref);
  return {
    id: item.id,
    name: item.name,
    enabled: item.enabled,
    subfolders:
      facts.kind === 'present'
        ? { selected: facts.subfolders.filter((name) => !item.excluded.includes(name)).length, total: facts.subfolders.length }
        : null,
    // Measured with other subfolders than the stored ones, it is no size of this folder any more: unknown until a backup.
    sizeBytes: parts.sizeOutdated === true ? null : source.lastSizeBytes,
    lastBackupAt: latest(pairs.map((pair) => pair.lastSuccessAt)),
    lastDurationSeconds: parts.lastDurationSeconds ?? null,
    path: item.ref,
    ...(parent === null ? {} : { parent }),
    // Etappe 16: only a folder entry; a container's `excluded` are absolute paths and go in its facts.
    ...(item.kind === 'folders' ? { excludedPaths: item.excluded.filter(isDeepExclusion).sort() } : {}),
    sourceMissing: facts.kind === 'missing',
    lastWarning,
    targetIds: pairs.map((pair) => pair.targetId),
    pairs,
    formerTargets: parts.formerTargets,
    retention: item.retention,
  };
}

/** A container as the overview shows it: the entry's numbers like a folder's, and what the app knows of the container. */
export function containerItemView(
  name: string, item: Item | null, parts: ItemParts | null, container: ContainerFacts, defaultTargetIds: string[],
): OverviewItem {
  if (item === null || parts === null) {
    // No row yet: off, nothing stored, the targets a new one ticks beforehand (Design 2).
    return {
      id: `docker:${name}`, name, enabled: false, subfolders: null, sizeBytes: null, lastBackupAt: null, lastDurationSeconds: null,
      path: null, sourceMissing: false, lastWarning: null, targetIds: defaultTargetIds, pairs: [], formerTargets: [], retention: null,
      container,
    };
  }
  // „diese App" is never switched on.
  return { ...folderItemView(item, parts, UNKNOWN), enabled: item.enabled && !container.own, path: null, container };
}

/**
 * A VM as the overview shows it: the entry's numbers like a folder's, and the facts of the catalog (built field by field
 * there: no plan, no description). Without a row its id is `vm:<uuid>`.
 */
export function vmItemView(name: string, item: Item | null, parts: ItemParts | null, vm: VmFacts, defaultTargetIds: string[]): OverviewItem {
  if (item === null || parts === null) {
    // No row yet: off, nothing stored, the targets a new one ticks beforehand (design 5).
    return {
      id: `vm:${vm.uuid}`, name, enabled: false, subfolders: null, sizeBytes: null, lastBackupAt: null, lastDurationSeconds: null,
      path: null, sourceMissing: false, lastWarning: null, targetIds: defaultTargetIds, pairs: [], formerTargets: [], retention: null,
      vm,
    };
  }
  return { ...folderItemView(item, parts, UNKNOWN), path: null, vm };
}

/** An area without its source (no Docker, no libvirt given to the app). */
function emptyArea(kind: AreaKind): OverviewArea {
  return {
    kind, targets: [], sameTargets: true, defaultTargetIds: [], items: [],
  };
}

/** The overview, and the state alone for the notifications (Design 2.1). */
export interface RealOverview extends OverviewProvider { status: StatusSource }

export function createRealOverview(deps: RealOverviewDeps): RealOverview {
  // One reading of the folders for the overview and for the state alone: a check under way is used by both.
  const statusDeps: StatusDeps = { ...deps, readFolders: createFolderReader(deps) };
  const status = createStatus(statusDeps);

  async function getOverview(now: Date): Promise<Overview> {
    // The same reading and the same judgement as status.get(now) (Design 2.1): the state and the rows agree.
    const facts = await collectFacts(statusDeps, now);
    const view = statusOf(facts, now);
    const { overall, running, defaults } = facts;
    const containers = facts.docker?.units ?? [];
    const machines = facts.vms?.units ?? [];
    const entries: EntryFacts[] = facts.entries;
    const on = entries.filter((entry) => entry.enabled);
    const isCopy = (entry: EntryFacts, targetId: string): boolean => entry.copies.has(targetId);

    // The targets the head names, in the order of the runs: those a switched-on entry ticks; as long as no entry is
    // switched on, the ones a new folder ticks beforehand (the head names the target of the area before the first
    // folder is added), of which nothing is due.
    const shown = presentTargets(
      deps, on.length > 0 ? on.flatMap(({ parts }) => parts.pairs.map((pair) => pair.targetId)) : defaults.folders,
    );
    // Etappe 9 (Design 5): the rows of target_kinds of each target, read once for this overview.
    const rowsOf = new Map<string, TargetKindRow[]>();
    const kindRows = (target: Target): TargetKindRow[] => {
      let rows = rowsOf.get(target.id);
      if (rows === undefined) {
        rows = deps.targetKinds?.list(target.id) ?? [];
        rowsOf.set(target.id, rows);
      }
      return rows;
    };
    /** A target in the head of the area of `kind`: the rhythm of that kind there; own = the target's own or the kind's. */
    const targetView = (target: Target, kind: AreaKind): OverviewTarget => {
      const plan = kindPlan(target, kind, kindRows(target).find((row) => row.kind === kind) ?? null, overall);
      return {
        id: target.id, name: target.name, kind: target.kind, schedule: plan.schedule, own: target.schedule !== null || plan.ownSchedule,
        nextDueAt: dueOf({ nextDueAt: plan.nextDueAt }, plan.schedule, now),
      };
    };
    const idsOf = ({ parts }: { parts: ItemFacts }): string => parts.pairs.map((pair) => pair.targetId).sort().join(',');
    /** The head of an area: the targets of its switched-on entries, or the ones a new entry ticks beforehand. */
    const headOf = (kind: AreaKind, areaOn: EntryFacts[], areaDefaults: string[]): Pick<OverviewArea, 'targets' | 'sameTargets' | 'defaultTargetIds'> => ({
      targets: presentTargets(deps, areaOn.length > 0 ? areaOn.flatMap(({ parts }) => parts.pairs.map((pair) => pair.targetId)) : areaDefaults)
        .map((target) => targetView(target, kind)),
      sameTargets: areaOn.every((entry) => idsOf(entry) === idsOf(areaOn[0]!)),
      defaultTargetIds: areaDefaults,
    });
    const onOf = (kind: AreaKind): EntryFacts[] => on.filter((entry) => entry.item.kind === kind);
    const folders: OverviewArea = {
      kind: 'folders',
      ...headOf('folders', onOf('folders'), defaults.folders),
      items: facts.folders.map(({ item, parts, folder }) => folderItemView(item, parts, folder, deps.sharesRoot)),
    };
    const containerItems = containers.map((unit) => containerItemView(unit.name, unit.item, unit.parts, unit.facts, defaults.docker));
    const docker: OverviewArea = facts.docker === null || deps.docker === undefined ? emptyArea('docker') : {
      kind: 'docker',
      ...headOf('docker', onOf('docker'), defaults.docker),
      items: containerItems,
      docker: deps.docker.areaFacts(facts.docker.look),
    };
    const vmCatalog = deps.vm?.catalog;
    const machineItems = machines.map((unit) => vmItemView(unit.name, unit.item, unit.parts, unit.facts, defaults.vms));
    const vms: OverviewArea = facts.vms === null || vmCatalog === undefined ? emptyArea('vms') : {
      kind: 'vms',
      ...headOf('vms', onOf('vms'), defaults.vms),
      items: machineItems,
      vms: vmCatalog.area(facts.vms.look),
    };

    // The takts (Design 4) of the targets switched-on entries tick, in the order of the runs: each with its due time and
    // the kinds of it that have switched-on entries in that target. A takt without such a kind runs nothing.
    const takts = (on.length > 0 ? shown : []).flatMap((target) => {
      const ticking = new Set(on.filter(({ parts }) => parts.pairs.some((pair) => pair.targetId === target.id)).map(({ item }) => item.kind));
      return taktsOf(target, kindRows(target), overall).flatMap((takt) => {
        const kinds = takt.kinds.filter((kind) => ticking.has(kind));
        const at = dueOf({ nextDueAt: takt.nextDueAt }, takt.schedule, now);
        return kinds.length === 0 || at === null ? [] : [{ target, at, kinds, ticking }];
      });
    });
    const earliest = (list: typeof takts): (typeof takts)[number] | null => {
      let first: (typeof takts)[number] | null = null;
      // The first in the order of the runs (then the takt of the target before those of the kinds) wins a tie.
      for (const takt of list) if (first === null || Date.parse(takt.at) < Date.parse(first.at)) first = takt;
      return first;
    };
    const next = earliest(takts);
    // Takts of one target due at the same time are one run (E9-2): its kinds are all of theirs. Brackets only when it
    // lacks a kind with switched-on entries in that target (E9-4).
    let nextAreas: AreaKind[] | null = null;
    if (next !== null) {
      const together = new Set(takts.filter((takt) => takt.target.id === next.target.id && takt.at === next.at).flatMap((takt) => takt.kinds));
      if ([...next.ticking].some((kind) => !together.has(kind))) nextAreas = AREA_KINDS.filter((kind) => together.has(kind));
    }
    // A first upload that was begun: the paused one is told first, it is the one no run works on.
    const uploads = on.flatMap((entry) => entry.parts.pairs.map((pair) => ({ entry, pair })));
    const begun = uploads.find(({ pair }) => pair.state === 'first_upload_paused') ?? uploads.find(({ pair }) => pair.state === 'first_upload');
    // While one runs: the next takt of any other target, for which it makes room.
    let yieldNote: Overview['status']['yieldNote'] = null;
    if (running?.firstUpload === true) {
      const other = earliest(takts.filter((takt) => takt.target.name !== running.targetName));
      if (other !== null) yieldNote = { at: other.at, targetName: other.target.name };
    }

    // „Gesichert … auf N Zielen" holds for all of the bytes: a target counts only when every switched-on folder with a
    // size has a success in it; with no such folder, none counts.
    const counted = on.filter(({ parts }) => parts.source.lastSizeBytes !== null);
    const holding = counted.length === 0 ? [] : shown.filter((target) => counted.every(({ parts }) =>
      parts.pairs.some((pair) => pair.targetId === target.id && pair.lastSuccessAt !== null)));

    // The window „Wohin und wie lange" of every container and VM, the sizes asked for in one wait (CL5, CP49).
    if (deps.copy !== undefined) {
      const copyDeps = deps.copy;
      const units = [
        ...containers.map((unit, index) => ({ unit, view: containerItems[index]!, kind: 'docker' as const })),
        ...machines.map((unit, index) => ({ unit, view: machineItems[index]!, kind: 'vms' as const })),
      ];
      await Promise.all(units.map(async ({ unit, view: shownItem, kind }) => {
        // One without a row: its kind all the same, the rhythm of a target is that of its kind there (Etappe 9).
        const asked = unit.item ?? ({ id: shownItem.id, kind, targetIds: shownItem.targetIds } as Item);
        shownItem.copy = await itemCopyView(copyDeps, asked, now);
      }));
    }

    return {
      status: {
        health: view.health,
        // When the last backup was stays true when a folder is switched off, or no longer ticks the target; the size
        // counts the switched-on ones.
        lastBackupAt: latest(entries.map(({ parts }) => parts.lastSuccessAt)),
        nextBackupAt: next?.at ?? null,
        nextBackupTarget: next?.target.name ?? null,
        // Etappe 9 (E9-4): the kinds of that run, null when it has every kind with switched-on entries in that target.
        nextBackupAreas: nextAreas,
        protectedBytes: on.reduce((sum, { parts }) => sum + (parts.source.lastSizeBytes ?? 0), 0),
        targetCount: holding.length,
        // Set up at all, ticked or not: the overview says then that a folder lacks a tick, not a target.
        hasTargets: facts.targets.length > 0,
        reasons: view.reasons,
        pending: view.pending,
        idleNote: view.idleNote,
        firstUpload: begun?.pair.upload == null ? null : {
          itemName: begun.entry.item.name, targetName: begun.pair.targetName, ...begun.pair.upload,
          ...(isCopy(begun.entry, begun.pair.targetId) ? { copy: true as const } : {}),
        },
        yieldNote,
      },
      areas: [folders, docker, vms],
      running,
      // Etappe 11 (T7.4): every target with its stored measurement, never a live check; already in the order of the runs.
      targets: facts.targets.map((target) => ({
        id: target.id, name: target.name, kind: target.kind,
        usedBytes: target.usedBytes, freeBytes: target.freeBytes, totalBytes: target.totalBytes,
      })),
      // A day of slack before the first day: a run may be queued before midnight and start after it (its day is the start).
      days: dayResults(deps.runResults?.backupResultsSince(midnightBefore(now, DAYS_SHOWN).toISOString()) ?? [], now),
      // The last 30 days, today included; a day after today (written by a clock that was ahead) is none of them.
      history: (deps.protectedDays?.since(lastDays(now, 30)[0]!) ?? []).filter((row) => row.day <= localDay(now)),
    };
  }

  return { getOverview, status };
}
