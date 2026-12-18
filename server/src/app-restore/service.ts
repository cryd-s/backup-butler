import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  AreaKind, EntriesResponse, FormerFolder, PreviewResponse, RestoreFolder, SearchResponse, StateRoot, StateRootsResponse, StateView,
  VmWholeCheck, WholePathCheck, WholeRefusal, WholeRestoreCheck,
} from '../api-types.ts';
import type { DockerCatalog } from '../docker/catalog.ts';
import { planGroups } from '../docker/groups.ts';
import { findTemplate, META_FILE, TEMPLATE_FILE } from '../docker/meta.ts';
import { containersAtPlaces, wasLive } from '../docker/place-users.ts';
import { AsideNamesTaken, asideNameFor, placesOfWhole, spaceOf, WholeRefused, type WholePlace } from '../docker/whole-restore.ts';
import { fileCall } from '../fs/bounded.ts';
import { CONTAINER_META_MAX_BYTES, LIMITS, limitSignal, SHUTDOWN_WAIT_DEFAULT_S, type Limits } from '../limits.ts';
import { kindTagOf, type DumpCall, type ResticClient, type SnapshotInfo } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { BROWSE_ENTRIES_MAX, PREVIEW_NAMES_MAX, READ_CHECK_FRESH_MS, STATES_LIST_MS } from '../restore/caps.ts';
import { originalPlace, originalPlaceInData } from '../restore/destination.ts';
import { StateNotFoundError, StateRootError } from '../restore/errors.ts';
import { formerFolders } from '../restore/former.ts';
import { TargetBusyError, type ReadGate } from '../restore/gate.ts';
import { previewPlace } from '../restore/preview.ts';
import type { PreviewStore } from '../restore/previews.ts';
import type { StateIndex } from './state-index.ts';
import { busyReason, stateOf, stateRootOf, StateReader, untilAborted, type DownloadNames, type OpenDownload } from '../restore/reader.ts';
import { normalizeQuery } from '../restore/search.ts';
import type { RunEvents } from '../runs/events.ts';
import { hostName } from '../runs/runner.ts';
import type { ContainerStore } from '../store/containers.ts';
import type { ItemStore } from '../store/items.ts';
import { effectiveRetention, keepPreview } from '../store/retention.ts';
import type { StoppedUnitStore } from '../store/stopped-units.ts';
import type { TargetKindStore } from '../store/target-kinds.ts';
import type { Target } from '../store/targets.ts';
import type { VmStore } from '../store/vms.ts';
import type { TargetService } from '../targets/service.ts';
import { UUID_PATTERN } from '../vm/types.ts';
import { checkVmWhole, type VmWholeCheckDeps } from '../vm/whole-check.ts';
import { areaOfRef, restoreFolders, type CatalogDeps, type FolderRef } from './catalog.ts';

// The service "Wiederherstellen" (Spec 3.3): which states a folder has in a target, a folder of a state, a search, the
// preview of a restore to the old place, a download. The reading itself is the StateReader's (restore/reader.ts),
// shared with the program for the PC; here are the folders of the app, the cache's events, leavesSoon and the preview.
// Every read at a target holds a lease of its gate until its restic has ended (Q5), and one request holds at most one
// lease at a time (F-m8). Nothing here writes, at a target or on the disk, but the index of states (Etappe 13, a cache).

export {
  StatePathNotFoundError, StateNotFoundError, StateUnsupportedError, TargetUnreachableError,
} from '../restore/errors.ts';
export type { DownloadNames, OpenDownload } from '../restore/reader.ts';

export interface RestoreServiceDeps extends CatalogDeps {
  /** sourceState besides CatalogDeps: whether a hold rests the retention (leavesSoon). */
  items: Pick<ItemStore, 'list' | 'get' | 'sourceState'>;
  restic: Pick<ResticClient, 'listStates' | 'listDir' | 'walkTree' | 'restorePreview' | 'dump' | 'dumpZip' | 'dumpTar'> &
    Partial<Pick<ResticClient, 'walkState'>>;
  targetService: Pick<TargetService, 'access' | 'checkShared'>; gate: ReadGate; events: Pick<RunEvents, 'on'>;
  sharesRoot: string; /** The old place of a container's path lies below it. */ dataRoot: string;
  /** Where the meta folders of the containers lie in memory, with the closing slash; the paths of a state below it are `meta`. */
  metaPrefix?: string;
  /** Where the folder of a VM lies in memory (<META_ROOT>/vm/), with the closing slash; its `<uuid>` is the last part of a path of a VM's state. */
  vmMetaPrefix?: string;
  serverName: string; limits?: Limits; previews: PreviewStore; now?: () => number;
  /**
   * Etappe 9 (R16): the rows of target_kinds, so that leavesSoon marks what restic forget would remove (the entry's own
   * numbers, else its kind's in this target, else the target's). Without it: no rows, as before schema 13.
   */
  targetKinds?: Pick<TargetKindStore, 'get'>;
  /** Design 2.6: the name of the states (--host); without it hostName(serverName). */
  statesHost?: () => string;
  /**
   * For the check of a whole container (4d): Docker's list through the catalog; „braucht" and the crash list, so that
   * the group and „lief vor dem Lauf" are told exactly as the run tells them. Without it the check refuses `docker`.
   */
  docker?: {
    catalog: DockerCatalog;
    containers: Pick<ContainerStore, 'needs' | 'neededBy' | 'ranks' | 'settings'>;
    stoppedUnits: Pick<StoppedUnitStore, 'list'>;
  };
  /** Where Unraid keeps the templates (templateMissing); without it none is missing. */
  templatesDir?: string;
  /** The marked places (the app's own data, the path targets): a place of a whole restore must not touch one. */
  marked?: () => readonly string[];
  /** The free space of a folder (tests); fsp.statfs otherwise. */
  statfs?: (dir: string) => Promise<{ bavail: number; bsize: number }>;
  /**
   * For the check of a whole VM (Etappe 5, Design 9): libvirt, the places and the limits of the check (the repository and
   * restic are the service's own, at the target's gate), and the VMs of the app for the wait of a VM. Without it the check
   * refuses `libvirt` (`no_client`), after the target.
   */
  vm?: {
    check: Omit<VmWholeCheckDeps, 'repo' | 'restic'>;
    vms: Pick<VmStore, 'byUuid' | 'settings'>;
  };
  /**
   * Etappe 13 (B4, B5): the file lists of states on the disk; it keeps only the states of targets the app has (at the
   * start and at every change of the targets). Without it every folder is read at the target, as before.
   */
  index?: StateIndex;
  /** The line of a walk of a state that did not become complete (its kind only). */
  log?: (line: string) => void;
}

/** Where the description and the template of a container lie while they are backed up (docker/meta.ts: <META_ROOT>/container). */
export const META_PREFIX = '/dev/shm/unraid-backup/container/';

/** Where the description, NVRAM and TPM state of a VM lie while they are backed up (<META_ROOT>/vm/<uuid>). */
export const VM_META_PREFIX = '/dev/shm/unraid-backup/vm/';

/** The small files of a VM's folder an owner may fetch: the description, the NVRAM file, the TPM folder (never manifest.json or snapshots/). */
const VM_SMALL = [
  { name: 'vm.xml', kind: 'vm_description', type: 'file' },
  { name: 'nvram.fd', kind: 'vm_nvram', type: 'file' },
  { name: 'tpm', kind: 'vm_tpm', type: 'dir' },
] as const;

/** The key of the list of a removed container or VM (P46): its id may also be asked as a folder, which has other states. */
const removedKey = (area: AreaKind, itemId: string): string => `${area}|${itemId}`;

/** The id in the tag item-<id> of a folder. */
function itemIdOf(ref: FolderRef): string {
  return ref.kind === 'app' ? ref.item.id : ref.itemId;
}

export class RestoreService {
  private readonly deps: RestoreServiceDeps;
  private readonly limits: Limits;
  /**
   * Reads at the targets. Its lists of states are kept by `${targetId}|${itemId}`, as the list shows them
   * (`${targetId}|*`: all folders), and dropped at every event that something changed.
   */
  private readonly reader: StateReader<Target>;
  /**
   * Etappe 13 (B1): when a check of each target last said „reachable“ (deps.now), trusted by the reads for
   * READ_CHECK_FRESH_MS. A failed check is never kept; every change of the targets drops all of it.
   */
  private readonly checked = new Map<string, number>();
  /** Counts the changes of the targets: a check that began before one is not kept after it. */
  private targetsGeneration = 0;

  constructor(deps: RestoreServiceDeps) {
    this.deps = deps;
    this.limits = deps.limits ?? LIMITS;
    this.reader = new StateReader<Target>({
      restic: deps.restic,
      gate: deps.gate,
      access: (target) => deps.targetService.access(target),
      // checkShared, given up on when the lease aborts; a successful one is trusted for a minute.
      reachable: (target, signal) => this.reachable(target, signal),
      // A read failed: the trust of the last check ends, and the target itself says whether it is still there.
      recheck: (target, signal) => {
        this.checked.delete(target.id);
        return this.reachable(target, signal);
      },
      limits: deps.limits,
      now: deps.now,
      // B2: the list of states is kept ten minutes, and still dropped at every change below.
      listsTtlMs: STATES_LIST_MS,
      index: deps.index,
      log: deps.log,
    });
    this.keepTargets();
    deps.events.on((event) => {
      if (event.type !== 'changed') return;
      this.reader.dropLists();
      if (event.what === 'targets') {
        this.targetsGeneration++;
        this.checked.clear();
        this.keepTargets();
      }
    });
  }

  /** The index keeps the states of the targets the app has; never throws (a cache). */
  private keepTargets(): void {
    const { index } = this.deps;
    if (index === undefined) return;
    try {
      index.keepTargets(this.deps.targets.list().map((target) => target.id));
    } catch {
      // The store could not be read: the index keeps what it has until the next change.
    }
  }

  /** B1: reachable without a check while a successful one of this target is younger than READ_CHECK_FRESH_MS. */
  private async reachable(target: Target, signal: AbortSignal): Promise<{ reachable: boolean; timedOutAfterMs?: number }> {
    const at = this.checked.get(target.id);
    if (at !== undefined && this.now() - at < READ_CHECK_FRESH_MS) return { reachable: true };
    const generation = this.targetsGeneration;
    const health = await untilAborted(this.deps.targetService.checkShared(target.id), signal);
    if (health.reachable && generation === this.targetsGeneration) this.checked.set(target.id, this.now());
    else if (!health.reachable) this.checked.delete(target.id);
    return health;
  }

  folders(): RestoreFolder[] {
    return restoreFolders(this.deps);
  }

  /**
   * The entries the app no longer has, in the target: removed folders, and removed containers marked `container: true`
   * (P46), by name; null when there is no such target.
   */
  async former(targetId: string): Promise<FormerFolder[] | null> {
    const target = this.deps.targets.get(targetId);
    if (target === null) return null;
    const appIds = new Set(this.deps.items.list().map((item) => item.id));
    const host = this.hostName();
    const read = (area: AreaKind) =>
      ({ key: area === 'docker' ? '*docker' : area === 'vms' ? '*vms' : '*', tags: [kindTagOf(area)], shown: (all: SnapshotInfo[]) => all });
    // The lists under one place at the gate: a gate that closes after the first was read („Jetzt aufräumen“, a backup)
    // waits for this request, instead of turning it away before the next.
    const [ofFolders, ofDocker, ofVms] = await this.reader.lists(target, [read('folders'), read('docker'), read('vms')], { fresh: false });
    const folders = formerFolders(ofFolders!, appIds, host, kindTagOf('folders'));
    // A container has no path of its own (its name is the last part of its meta folder, see formerName).
    const containers = formerFolders(ofDocker!, appIds, host, kindTagOf('docker'))
      .map((one): FormerFolder => ({ ...one, path: '', container: true }));
    // A removed VM neither (its name: the folder of its first disk file, see formerName).
    const vms = formerFolders(ofVms!, appIds, host, kindTagOf('vms'))
      .map((one): FormerFolder => ({ ...one, path: '', vm: true }));
    return [...folders, ...containers, ...vms].sort((a, b) => a.name.localeCompare(b.name, 'de') || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
  }

  /**
   * Neuester zuerst. Ein entfernter Ordner ohne einen Stand dieses Servers: StateNotFoundError (die Route macht 404 not_found, F-m7).
   * `signal` (here and in every read below): the browser left; the place at the gate is given up and restic ends (I2).
   */
  async states(ref: FolderRef, signal?: AbortSignal): Promise<StateView[]> {
    const list = await this.listOf(ref, false, signal);
    if (ref.kind === 'former' && list.length === 0) throw new StateNotFoundError();
    const leaving = this.leaving(ref, list);
    return list.map((state, index) => ({
      id: state.id,
      time: state.time,
      sizeBytes: state.summary?.sizeBytes ?? null,
      addedBytes: state.summary?.addedBytes ?? null,
      files: state.summary?.files ?? null,
      newest: index === 0,
      leavesSoon: leaving.has(state.id),
    }));
  }

  /**
   * F4: frisch gelesen, ohne Zwischenspeicher, als Lesender am Tor, unter limits.of('countStates', kind); nur Stände mit
   * beiden Tags, von jedem Rechner (die Prüfung vor dem Löschen vergleicht den Rechnernamen selbst). Füllt danach den
   * Zwischenspeicher der Liste.
   */
  freshStates(ref: FolderRef): Promise<SnapshotInfo[]> {
    return this.listOf(ref, true, undefined);
  }

  /** F4: hostName(serverName), wie der Lauf ihn schreibt; mit statesHost dessen Wert (Design 2.6). */
  hostName(): string {
    return this.deps.statesHost?.() ?? hostName(this.deps.serverName);
  }

  /**
   * StateNotFoundError; a folder: mehr als ein Pfad: StateUnsupportedError. A container (several paths): `root` must be
   * one of them (stateRootOf), the tree is at its full path; without it, or for a folder with it: StateRootError.
   * From the cache of the list, or read anew.
   */
  async state(ref: FolderRef, stateId: string, signal?: AbortSignal, root?: string): Promise<SnapshotInfo & { treeRoot: string }> {
    const list = await this.listOf(ref, false, signal);
    const area = areaOfRef(ref);
    if (area === 'folders') {
      if (root !== undefined) throw new StateRootError();
      return stateOf(list, stateId);
    }
    const info = list.find((state) => state.id === stateId);
    if (info === undefined) throw new StateNotFoundError();
    if (root === undefined) throw new StateRootError();
    if (area === 'vms') return { ...info, treeRoot: this.vmRoot(info, root).treeRoot };
    return { ...info, ...stateRootOf(info, root) };
  }

  /** The top level of a container's state: each saved path with its kind (below metaPrefix: `meta`) and type; the paths, then the meta folder. */
  async roots(ref: FolderRef, stateId: string, signal?: AbortSignal): Promise<StateRootsResponse> {
    const area = areaOfRef(ref);
    if (area === 'folders') throw new StateRootError();
    const info = (await this.listOf(ref, false, signal)).find((state) => state.id === stateId);
    if (info === undefined) throw new StateNotFoundError();
    if (area === 'vms') return this.vmRoots(ref, info, signal);
    const roots: StateRoot[] = [];
    for (const root of info.paths) {
      const kind = this.isMeta(root) ? 'meta' : 'path';
      roots.push({ path: root, kind, type: kind === 'meta' ? 'dir' : await this.reader.typeAt(ref.target, stateId, stateRootOf(info, root).treeRoot, signal) });
    }
    return { roots: [...roots.filter((one) => one.kind === 'path'), ...roots.filter((one) => one.kind === 'meta')] };
  }

  /** What a root of a container's state is: the meta folder, a folder, or one file. StateRootError for a root the state does not hold. */
  async rootKind(ref: FolderRef, stateId: string, root: string, signal?: AbortSignal): Promise<'meta' | 'disk' | 'dir' | 'file'> {
    const state = await this.state(ref, stateId, signal, root);
    // A disk file of a VM (a root that is none of the small files): never browsed, downloaded or put back by itself.
    if (areaOfRef(ref) === 'vms') {
      if (state.paths.includes(root)) return 'disk';
    } else if (this.isMeta(root)) return 'meta';
    return this.reader.typeAt(ref.target, stateId, state.treeRoot, signal);
  }

  private isMeta(root: string): boolean {
    return root.startsWith(this.deps.metaPrefix ?? META_PREFIX);
  }

  /** The folder of a VM in memory, <prefix><uuid>: the path of the state that lies below the prefix. */
  private vmMetaOf(info: SnapshotInfo): string | undefined {
    const prefix = this.deps.vmMetaPrefix ?? VM_META_PREFIX;
    return info.paths.find((one) => one.startsWith(prefix) && one.length > prefix.length && !one.slice(prefix.length).includes('/'));
  }

  /**
   * A root of a VM's state the browser may ask for: a disk file (one of the state's own paths, not the folder in memory),
   * or one of the three small files of that folder (VP22). The folder itself, manifest.json and snapshots/ are none.
   */
  private vmRoot(info: SnapshotInfo, root: string): { treeRoot: string } {
    const meta = this.vmMetaOf(info);
    if (info.paths.includes(root) && root !== meta) return { treeRoot: treePathOf(root) };
    if (meta !== undefined && VM_SMALL.some((small) => root === `${meta}/${small.name}`)) return { treeRoot: treePathOf(root) };
    throw new StateRootError();
  }

  /** The top level of a VM's state: disk files, then Beschreibung, NVRAM and TPM state as far as the state holds them. */
  private async vmRoots(ref: FolderRef, info: SnapshotInfo, signal?: AbortSignal): Promise<StateRootsResponse> {
    const meta = this.vmMetaOf(info);
    const roots: StateRoot[] = info.paths.filter((one) => one !== meta).map((one) => ({ path: one, kind: 'vm_disk', type: 'file' }));
    if (meta === undefined) return { roots };
    const { target } = ref;
    const listing = await this.reader.atGate(target, signal, async (lease) =>
      this.reader.call(target, lease, 'listDir', (repo, limited) =>
        this.deps.restic.listDir(repo, info.id, stateRootOf(info, meta).treeRoot, BROWSE_ENTRIES_MAX, limited)));
    const found = new Map((listing.found ? listing.entries : []).map((entry) => [entry.name, entry.type]));
    for (const small of VM_SMALL) {
      if (found.get(small.name) === small.type) roots.push({ path: `${meta}/${small.name}`, kind: small.kind, type: small.type });
    }
    return { roots };
  }

  /** `rel` was checked by the route (relPathOf with root). StatePathNotFoundError for a path that is no folder in the state. */
  async entries(ref: FolderRef, stateId: string, rel: string, offset: number, signal?: AbortSignal, root?: string): Promise<EntriesResponse> {
    const state = await this.state(ref, stateId, signal, root);
    return this.reader.entries(ref.target, stateId, state.treeRoot, rel, offset, signal);
  }

  /** `query` as the browser sent it; one that normalizeQuery refuses is a TypeError (the route answers search_too_short first). */
  async search(ref: FolderRef, stateId: string, query: string, signal?: AbortSignal, root?: string): Promise<SearchResponse> {
    const normalized = normalizeQuery(query);
    if (normalized === null) throw new TypeError('search_too_short');
    const state = await this.state(ref, stateId, signal, root);
    return this.reader.search(ref.target, stateId, state.treeRoot, normalized, signal);
  }

  /**
   * The preview of a restore of `rels` ([] = the whole folder) to the old place, paths[0] of the state. The place is
   * checked first (restore_place_not_allowed is thrown on); a missing place is placeMissing without restic. A preview
   * that fails (anything but target_busy) offers only "Behalten"; a target that does not answer is target_unreachable
   * (F7). Otherwise what it showed is kept under previewId, also over the cap (updated null: no "Ersetzen" with it, F1).
   */
  async preview(ref: FolderRef, stateId: string, rels: string[], signal?: AbortSignal, root?: string): Promise<PreviewResponse> {
    const state = await this.state(ref, stateId, signal, root);
    // A container's path: its old place is the root itself, under dataRoot.
    const original = await fileCall(
      () => (root === undefined ? originalPlace(this.deps.sharesRoot, state.paths[0]!) : originalPlaceInData(this.deps.dataRoot, root)),
      limitSignal(this.limits.fileAccessMs), { refuse: true },
    );
    const { place } = original;
    // Etappe 8 (Design 3.6, P5): at a share link of Unraid the preview walks the real place; shown is the written one.
    const walkAt = original.real ?? place;
    const nothing = { restored: 0, updated: 0, unchanged: 0, updatedNames: [], skipped: [] };
    if (!original.exists) {
      return { previewId: null, ...nothing, placeMissing: true, previewFailed: false, replaceOffered: false, place };
    }
    const { target } = ref;
    const result = await this.reader.atGate(target, signal, async (lease) => {
      await this.reader.reachable(target, lease);
      const limited = limitSignal(this.limits.of('restorePreview', target.kind), lease.signal);
      try {
        return await previewPlace(
          this.deps.restic, this.deps.targetService.access(target), { stateId, treeRoot: state.treeRoot, chosen: rels, place: walkAt }, limited,
        );
      } catch (err) {
        if (busyReason(lease) !== null || err instanceof TargetBusyError) throw err;
        return null;
      }
    });
    if (result === null) return { previewId: null, ...nothing, placeMissing: false, previewFailed: true, replaceOffered: false, place };
    const previewId = this.deps.previews.put({ targetId: target.id, stateId, paths: [...rels], place, updated: result.updated });
    const updatedNames = result.updated === null
      ? []
      : [...result.updated].slice(0, PREVIEW_NAMES_MAX).map(([where, here]) => ({ path: where, ...here }));
    return {
      previewId, ...result.counts, updatedNames, placeMissing: false, previewFailed: false, replaceOffered: result.updated !== null,
      place, skipped: result.skipped,
    };
  }

  /**
   * See StateReader.openDownload. The ZIP of the root is named after the folder: of the app item.name, of a removed
   * folder the last part of the state's path. Die Leihe gibt der Aufrufer frei, wenn call.done sich erledigt hat.
   * `names`: 'windows' for a browser on Windows (Spec E2); a file is the same for both.
   */
  async openDownload(
    ref: FolderRef, stateId: string, rel: string, signal: AbortSignal, names: DownloadNames = 'as-is', root?: string,
  ): Promise<OpenDownload> {
    const state = await this.state(ref, stateId, undefined, root);
    // A container's root is read as the whole at '/', also when it is one file; its ZIP is named after the root.
    const container = root !== undefined;
    const rootName = ref.kind === 'app' && !container ? ref.item.name : path.posix.basename(state.treeRoot);
    const rootKind = container && rel === '/' ? await this.reader.typeAt(ref.target, stateId, state.treeRoot) : 'dir';
    return this.reader.openDownload(ref.target, stateId, state.treeRoot, rel, rootName, signal, names, rootKind);
  }

  /** Der Name, mit dem eine Bestätigung verglichen wird: App-Ordner item.name, entfernter Ordner aus former(). */
  async nameOf(ref: FolderRef): Promise<string | null> {
    if (ref.kind === 'app') return ref.item.name;
    const former = await this.former(ref.target.id);
    const area = areaOfRef(ref);
    return former?.find((one) => one.itemId === ref.itemId && (one.container === true) === (area === 'docker') && (one.vm === true) === (area === 'vms'))?.name ?? null;
  }

  /**
   * „Ganzen Container zurückspielen“ (P47): the check before the order. Only a container with an entry of the app (P45);
   * anything else, and a state the container does not have: StateNotFoundError. Writes nothing, at the target, on the
   * disk or in the database. The paths are the state's own (`paths` without the meta folder), never the browser's.
   * Refusals, the first that holds: no_paths (the state has only the description), docker (no catalog, Docker not
   * answering or not knowing which container is this app), paused (the container or a member of its group), place
   * (placesOfWhole; another container using a place by the rule of containersAtPlaces, with the group and „lief vor
   * dem Lauf" told as the run tells them; every aside name taken).
   * A refusal answers no paths. Of the description only `Config.Image` is read; nothing else of it leaves this method.
   */
  async wholeCheck(ref: FolderRef, stateId: string, signal?: AbortSignal): Promise<WholeRestoreCheck> {
    if (ref.kind !== 'app' || areaOfRef(ref) !== 'docker') throw new StateNotFoundError();
    const { item, target } = ref;
    const info = (await this.listOf(ref, false, signal)).find((state) => state.id === stateId);
    if (info === undefined) throw new StateNotFoundError();
    const answer = (
      container: WholeRestoreCheck['container'], group: string[], refusal: WholeRefusal | null,
      rest: Pick<WholeRestoreCheck, 'paths' | 'image' | 'templateMissing'> = { paths: [], image: null, templateMissing: false },
    ): WholeRestoreCheck => ({ name: item.name, stateTime: info.time, container, group, refusal, ...rest });

    const roots = info.paths.filter((root) => !this.isMeta(root));
    if (roots.length === 0) return answer('stopped', [], { reason: 'no_paths' });

    // Docker, asked afresh: the state of the container, its group, and every other container's binds.
    const docker = this.deps.docker;
    if (docker === undefined) return answer('stopped', [], { reason: 'docker' });
    const { catalog } = docker;
    const listing = await catalog.listing(signal);
    const look = await catalog.look(signal);
    if (listing.access !== 'ok' || look.access !== 'ok' || look.stale) return answer('stopped', [], { reason: 'docker' });
    const entry = look.entries.find((one) => one.summary.name === item.ref && one.summary.state !== 'removing') ?? null;
    const facts = catalog.facts(look, entry, item);
    // The planned group and „lief vor dem Lauf" exactly as the run tells them (runs/restore-run.ts `container`), from
    // the same look: planGroups over „braucht", wasLive with the crash list (place-users.ts).
    let crashList: ReturnType<StoppedUnitStore['list']> | null;
    try {
      crashList = docker.stoppedUnits.list();
    } catch {
      crashList = null;
    }
    const live = entry !== null && wasLive(entry.summary, item.id, crashList);
    // „läuft" as the run counts it (I3 of the whole-branch review): an off container still on the crash list is started
    // afterwards, so it is told as running; only then does the run stop and start its group.
    const container: WholeRestoreCheck['container'] = entry === null ? 'gone' : live ? 'running' : 'stopped';
    const group = entry === null ? [] : facts.group;
    const planned = this.plannedGroup(item, docker.containers);
    // The paused one by name (I6): the container itself first, else the first paused member of its group.
    const paused = look.entries.filter((one) => planned.has(one.summary.name) && one.summary.state === 'paused')
      .sort((a, b) => Number(b.summary.name === item.ref) - Number(a.summary.name === item.ref))[0];
    if (paused !== undefined) {
      const by = paused.summary.name === item.ref
        ? item.name
        : this.deps.items.list('docker').find((one) => one.ref === paused.summary.name)?.name ?? paused.summary.name;
      return answer(container, group, { reason: 'paused', by });
    }

    // The places on the disk, with the type each path has in the state.
    const typed: { path: string; type: 'dir' | 'file' }[] = [];
    for (const root of roots) {
      typed.push({ path: root, type: await this.reader.typeAt(target, stateId, stateRootOf(info, root).treeRoot, signal) });
    }
    let places: WholePlace[];
    try {
      places = await placesOfWhole({
        dataRoot: this.deps.dataRoot, marked: this.deps.marked ?? (() => []), signal: limitSignal(this.limits.fileAccessMs, signal),
        statfs: this.deps.statfs,
      }, typed);
    } catch (err) {
      if (err instanceof WholeRefused) return answer(container, group, err.refusal);
      throw err;
    }
    // Another container would lose its data under its feet (rulings on tasks 7 and 14): one outside the group in any
    // state, a member of the group when the container is not live and the member runs (containersAtPlaces, as the run).
    const summaries = look.entries.map((one) => one.summary);
    const own = { name: item.ref, live, group: planned };
    const hit = places.find((place) => containersAtPlaces(summaries, [place.path], this.deps.dataRoot, own).length > 0);
    if (hit !== undefined) return answer(container, group, { reason: 'place', path: hit.path });

    // The names the paths there today would get (P49), as of now; the run takes its own.
    const at = new Date(this.now());
    const exists = async (candidate: string): Promise<boolean> => {
      try {
        await fileCall(() => fsp.lstat(candidate), limitSignal(this.limits.fileAccessMs, signal));
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
        throw err;
      }
    };
    const asides = new Map<string, string | null>();
    for (const place of places) {
      if (place.now === 'missing') {
        asides.set(place.path, null);
        continue;
      }
      try {
        asides.set(place.path, await asideNameFor(place.path, at, exists));
      } catch (err) {
        if (err instanceof AsideNamesTaken) return answer(container, group, { reason: 'place', path: place.path });
        throw err;
      }
    }

    const paths: WholePathCheck[] = [];
    for (const place of places) {
      const sizeBytes = await this.sizeInState(ref, info, place, signal);
      paths.push({
        path: place.path, type: place.type, now: place.now, sizeBytes, aside: asides.get(place.path) ?? null,
        freeBytes: place.freeBytes, space: spaceOf(sizeBytes, place.freeBytes),
      });
    }
    const meta = await this.metaOf(ref, info, signal);
    return answer(container, group, null, { paths, image: meta.image, templateMissing: meta.templateInState && (await this.templateMissing(item.ref, signal)) });
  }

  /**
   * „Ganze VM zurückspielen" (Etappe 5, Design 9 „Prüfen"): the check before the order. Only a VM, of the app or removed
   * (VD33); anything else, and a state the VM does not have: StateNotFoundError. The target first (VD40): one that does
   * not answer is TargetUnreachableError before libvirt or the disk is asked. Then checkVmWhole with the state's own paths
   * (never the browser's), restic's dump at the target's gate, and the wait of the VM (its entry today by its UUID, else
   * the entry of the state, else the default). Writes nothing. `name` is the VM's name in the state (its manifest) once
   * the check has read it: the name the owner types to confirm; a refusal keeps the name of the entry. `busy(uuid)`: a
   * whole restore of that VM waits or works (VP30); then the answer is the refusal `busy` without files, way or space,
   * before the check itself (libvirt, restic's dumps, the walk over the drives) is begun (F24-2).
   */
  async vmWholeCheck(ref: FolderRef, stateId: string, signal?: AbortSignal, busy?: (uuid: string) => boolean): Promise<VmWholeCheck> {
    if (areaOfRef(ref) !== 'vms') throw new StateNotFoundError();
    const { target } = ref;
    // VD40: the target answers, or nothing else is asked.
    await this.reader.atGate(target, signal, (lease) => this.reader.reachable(target, lease));
    const info = (await this.listOf(ref, false, signal)).find((state) => state.id === stateId);
    if (info === undefined) throw new StateNotFoundError();
    const itemName = ref.kind === 'app' ? ref.item.name : (await this.nameOf(ref)) ?? '';
    const meta = this.vmMetaOf(info);
    const prefix = this.deps.vmMetaPrefix ?? VM_META_PREFIX;
    const uuid = meta === undefined ? null : meta.slice(prefix.length).toLowerCase();
    if (uuid !== null && busy?.(uuid) === true) {
      return {
        name: itemName, uuid, stateTime: info.time, vm: 'gone', managedSave: false, shutdownWaitSeconds: SHUTDOWN_WAIT_DEFAULT_S,
        files: [], nvram: false, tpm: false, description: 'kept', missingIsos: [], way: null, freeBytes: null, neededBytes: 0,
        refusal: { reason: 'busy' },
      };
    }
    const vm = this.deps.vm;
    if (vm === undefined) {
      return {
        name: itemName, uuid: uuid ?? '', stateTime: info.time, vm: 'gone', managedSave: false, shutdownWaitSeconds: SHUTDOWN_WAIT_DEFAULT_S,
        files: [], nvram: false, tpm: false, description: 'kept', missingIsos: [], way: null, freeBytes: null, neededBytes: 0,
        refusal: { reason: 'libvirt', access: 'no_client' },
      };
    }
    // The entry and the wait as the run takes them (runs/restore-run.ts): the entry of the VM today, else the state's.
    const itemId = (uuid !== null && UUID_PATTERN.test(uuid) ? vm.vms.byUuid(uuid)?.id : undefined) ?? itemIdOf(ref);
    const shutdownWaitSeconds = vm.vms.settings(itemId).shutdownWaitSeconds;
    const answer = await this.reader.atGate(target, signal, (lease) => checkVmWhole(
      { ...vm.check, restic: this.deps.restic, repo: this.deps.targetService.access(target) },
      { itemId, itemName, stateId, stateTime: info.time, statePaths: info.paths, shutdownWaitSeconds },
      lease.signal,
    ));
    return answer.plan === null ? answer.check : { ...answer.check, name: answer.plan.manifest.name };
  }

  /** The names of the planned group of `item` (planGroups, as the run reads it), the container itself included. */
  private plannedGroup(item: { id: string; ref: string }, containers: NonNullable<RestoreServiceDeps['docker']>['containers']): Set<string> {
    const names = new Set([item.ref]);
    const ranks = containers.ranks();
    const [plan] = planGroups([item.id], containers, (id) => ranks.get(id) ?? Number.MAX_SAFE_INTEGER);
    for (const id of plan?.ids ?? [item.id]) {
      const name = this.deps.items.get(id)?.ref;
      if (name !== undefined) names.add(name);
    }
    return names;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * The sum of the file sizes of `place` in the state (walkTree; a file: its size in the listing of its folder), at
   * most limits.docker.wholeSizeMs; null when it cannot be had. Only the caller's abort is passed on; restic's text goes nowhere.
   */
  private async sizeInState(ref: FolderRef, info: SnapshotInfo, place: WholePlace, signal?: AbortSignal): Promise<number | null> {
    const { target } = ref;
    try {
      return await this.reader.atGate(target, signal, async (lease) => {
        await this.reader.reachable(target, lease);
        const limited = limitSignal(this.limits.docker.wholeSizeMs, lease.signal);
        const repo = this.deps.targetService.access(target);
        if (place.type === 'file') {
          const listing = await this.deps.restic.listDir(repo, info.id, treePathOf(path.dirname(place.path)), BROWSE_ENTRIES_MAX, limited);
          const entry = listing.entries.find((one) => one.name === path.basename(place.path));
          return entry?.type === 'file' && entry.size !== null ? entry.size : null;
        }
        let total = 0;
        await this.deps.restic.walkTree(repo, info.id, stateRootOf(info, place.path).treeRoot, (one) => {
          if (one.type === 'file' && one.size !== null) total += one.size;
          return true;
        }, limited);
        return Number.isSafeInteger(total) ? total : null;
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      return null;
    }
  }

  /**
   * Of the meta folder of the state: whether it holds the template, and `Config.Image` of the description (read into
   * memory, at most CONTAINER_META_MAX_BYTES). Nothing else of either is kept; a failure is no image.
   */
  private async metaOf(ref: FolderRef, info: SnapshotInfo, signal?: AbortSignal): Promise<{ image: string | null; templateInState: boolean }> {
    const root = info.paths.find((one) => this.isMeta(one));
    if (root === undefined) return { image: null, templateInState: false };
    const { target } = ref;
    try {
      return await this.reader.atGate(target, signal, async (lease) => {
        const listing = await this.reader.call(target, lease, 'listDir', (repo, limited) =>
          this.deps.restic.listDir(repo, info.id, stateRootOf(info, root).treeRoot, BROWSE_ENTRIES_MAX, limited));
        const names = new Set(listing.found ? listing.entries.filter((one) => one.type === 'file').map((one) => one.name) : []);
        const templateInState = names.has(TEMPLATE_FILE);
        if (!names.has(META_FILE)) return { image: null, templateInState };
        const limited = limitSignal(this.limits.of('listDir', target.kind), lease.signal);
        const call = this.deps.restic.dump(
          this.deps.targetService.access(target), info.id, treePathOf(path.join(root, META_FILE)), this.limits.downloadSilenceMs, limited,
        );
        return { image: imageOf(await readAtMost(call, CONTAINER_META_MAX_BYTES)), templateInState };
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      return { image: null, templateInState: false };
    }
  }

  /** No template of `name` among Unraid's (findTemplate: none); a folder that is not there or cannot be read: not missing. */
  private async templateMissing(name: string, signal?: AbortSignal): Promise<boolean> {
    if (this.deps.templatesDir === undefined) return false;
    try {
      const found = await findTemplate(this.deps.templatesDir, name, CONTAINER_META_MAX_BYTES, limitSignal(this.limits.fileAccessMs, signal));
      return found.kind === 'none';
    } catch (err) {
      if (signal?.aborted) throw err;
      return false;
    }
  }

  /** Anzahl Stände je Ziel aus dem Zwischenspeicher, wie die Liste sie zeigt; null, wo nicht bekannt. */
  cachedCount(targetId: string, itemId: string, removed: boolean | AreaKind = false): number | null {
    const area = removed === true ? 'docker' : removed;
    return this.reader.cached(targetId, area === false || area === 'folders' ? itemId : removedKey(area, itemId))?.length ?? null;
  }

  /**
   * The states of the folder with both tags, newest first: for a former folder only those of this server (Q4). From
   * the cache, unless `fresh`; a list read fresh fills the cache, unless an event emptied it meanwhile. `fresh` answers
   * every state with both tags, of any server.
   */
  private listOf(ref: FolderRef, fresh: boolean, signal: AbortSignal | undefined): Promise<SnapshotInfo[]> {
    const itemId = itemIdOf(ref);
    const host = this.hostName();
    return this.reader.list(ref.target, ref.kind === 'former' && ref.area !== 'folders' ? removedKey(ref.area, itemId) : itemId, {
      tags: [kindTagOf(areaOfRef(ref)), `item-${itemId}`],
      shown: (both) => (ref.kind === 'former' ? both.filter((state) => state.host === host) : both),
    }, { fresh, signal });
  }

  /**
   * The ids leavesSoon marks: only for a folder of the app that is switched on, ticks the target and has no hold
   * (otherwise its retention rests). keepPreview gets restic's own times; one it cannot read leaves none marked.
   */
  private leaving(ref: FolderRef, list: SnapshotInfo[]): Set<string> {
    if (ref.kind !== 'app') return new Set();
    const { item, target } = ref;
    if (!item.enabled || !item.targetIds.includes(target.id) || this.deps.items.sourceState(item.id).holdBytes !== null) return new Set();
    let kept: Set<string>;
    try {
      // Etappe 9 (Design 3, 6): as restic forget after a backup, item ?? its kind in this target ?? the target.
      kept = keepPreview(list, effectiveRetention(item, target, this.deps.targetKinds?.get(target.id, item.kind) ?? null));
    } catch (err) {
      if (err instanceof TypeError) return new Set();
      throw err;
    }
    return new Set(list.filter((state) => !kept.has(state.id)).map((state) => state.id));
  }
}

/** `Config.Image` of a description, when it is a string of sensible length; nothing else of it is looked at or kept. */
function imageOf(bytes: Buffer | null): string | null {
  if (bytes === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  const config = typeof value === 'object' && value !== null ? (value as Record<string, unknown>).Config : undefined;
  const image = typeof config === 'object' && config !== null ? (config as Record<string, unknown>).Image : undefined;
  return typeof image === 'string' && image !== '' && image.length <= IMAGE_MAX ? image : null;
}

/** The longest image name answered (Docker's references stay far below it). */
const IMAGE_MAX = 512;

/** The bytes of a dump, at most `max`; null above it or when the dump fails. Never throws (as in runs/restore-run.ts). */
async function readAtMost(call: DumpCall, max: number): Promise<Buffer | null> {
  const ended = call.done.then(() => true, () => false);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of call.stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > max) {
        call.stream.destroy();
        await ended;
        return null;
      }
      chunks.push(bytes);
    }
  } catch {
    await ended;
    return null;
  }
  return (await ended) ? Buffer.concat(chunks) : null;
}
