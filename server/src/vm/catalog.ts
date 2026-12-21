import type { VmAccessState, VmAreaFacts, VmEstimate, VmFacts } from '../api-types.ts';
import {
  limitSignal, SHUTDOWN_WAIT_DEFAULT_S, VM_ESTIMATE_DEFAULT_MBIT, VM_ESTIMATE_STEP_S, VM_READ_DATA_BPS, VM_READ_HOLE_BPS,
  type VmLimits,
} from '../limits.ts';
import type { Item, ItemStore } from '../store/items.ts';
import type { PairStore } from '../store/pairs.ts';
import type { TargetStore } from '../store/targets.ts';
import type { VmStore } from '../store/vms.ts';
import { isInternetKind } from '../targets/kinds.ts';
import { planVm, type VmPlan } from './plan.ts';
import { UUID_PATTERN, VirshError, type VirshErrorKind, type VmEngine, type VmInfo, type VmRunState } from './types.ts';

// What the overview and the routes know of the VMs (design 8): libvirt's list and `dominfo` of each VM, cached for
// listCacheMs; the description and the heads of the disk files of each VM, cached for descriptionCacheMs; a look waits
// at most listWaitMs, then it shows the stored rows with the state `unknown`. The description is always read WITHOUT
// passwords (`secure: false`); no plan, no description and no text of an error leaves this file, only the fields of
// `VmFacts` and `VmAreaFacts`.

export interface VmCatalogDeps {
  engine: VmEngine; vms: VmStore; items: ItemStore; pairs: PairStore; targets: TargetStore;
  dataRoot: string; marked: () => readonly string[]; limits: VmLimits; legacyMount: boolean;
  now?: () => Date; log?: (line: string) => void;
}

export interface VmLook {
  access: VmAccessState;
  /** Je VM in libvirt (oder gespeichert, wenn libvirt nicht rechtzeitig antwortet: state 'unknown'). */
  vms: { info: VmInfo; plan: VmPlan | null; item: Item | null }[];
  /** Zeilen ohne VM in libvirt. */
  gone: Item[];
}

interface Snapshot { at: number; access: VmAccessState; infos: VmInfo[]; listed: boolean }
interface Described { at: number; plan: VmPlan; snapshots: number }
interface Running<T> { promise: Promise<T>; waitedOut: boolean }

/** The wait of one look: one timer for everything it waits for, and the caller's own abort. */
interface Budget { race<T>(work: Promise<T>): Promise<T | 'late'>; stop(): void }

function budgetOf(ms: number, signal?: AbortSignal): Budget {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), ms);
    timer.unref();
  });
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    if (signal === undefined) return;
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});
  return {
    race: (work) => Promise.race([work, late, aborted]),
    stop: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

const ACCESS_OF: Partial<Record<VirshErrorKind, VmAccessState>> = {
  no_socket: 'no_socket', no_access: 'no_access', unreachable: 'unreachable', no_client: 'no_client',
};

function stateOf(state: VmRunState): VmFacts['state'] {
  switch (state) {
    case 'running': case 'idle': case 'blocked': return 'running';
    case 'shut off': return 'off';
    case 'paused': return 'paused';
    case 'pmsuspended': return 'suspended';
    case 'in shutdown': return 'shutting_down';
    case 'crashed': return 'crashed';
    default: return 'unknown';
  }
}

/** Seconds, whole, as design 6 and VP17 say: the measured time times 1.2 up to 60 s; else read plus upload up to 300 s. */
export function estimateSeconds(input: {
  allocatedBytes: number | null; virtualBytes: number | null; sizeBytes: number;
  lastDurationSeconds: number | null; remote: boolean; uploadLimitMbit: number | null;
}): number {
  if (input.lastDurationSeconds !== null) return Math.ceil((input.lastDurationSeconds * 1.2) / 60) * 60;
  // An occupied size that is unknown is the size of the file.
  const occupied = input.allocatedBytes ?? input.sizeBytes;
  const virtual = Math.max(input.virtualBytes ?? occupied, occupied);
  let seconds = occupied / VM_READ_DATA_BPS + (virtual - occupied) / VM_READ_HOLE_BPS;
  if (input.remote) {
    const mbit = input.uploadLimitMbit ?? VM_ESTIMATE_DEFAULT_MBIT;
    seconds += occupied / ((mbit * 1_000_000) / 8);
  }
  return Math.max(VM_ESTIMATE_STEP_S, Math.ceil(seconds / VM_ESTIMATE_STEP_S) * VM_ESTIMATE_STEP_S);
}

export class VmCatalog {
  private readonly engine: VmEngine;
  private readonly vms: VmStore;
  private readonly items: ItemStore;
  private readonly pairs: PairStore;
  private readonly targets: TargetStore;
  private readonly dataRoot: string;
  private readonly marked: () => readonly string[];
  private readonly limits: VmLimits;
  private readonly legacyMount: boolean;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;

  private snapshot: Snapshot | null = null;
  private refreshing: Running<Snapshot> | null = null;
  private readonly described = new Map<string, Described>();
  private readonly describing = new Map<string, Running<void>>();

  constructor(deps: VmCatalogDeps) {
    this.engine = deps.engine;
    this.vms = deps.vms;
    this.items = deps.items;
    this.pairs = deps.pairs;
    this.targets = deps.targets;
    this.dataRoot = deps.dataRoot;
    this.marked = deps.marked;
    this.limits = deps.limits;
    this.legacyMount = deps.legacyMount;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => {});
  }

  /** Never rejects, except for the caller's own abort; libvirt not answering is the access `unreachable` and the stored rows. */
  async look(signal?: AbortSignal): Promise<VmLook> {
    if (signal?.aborted) throw signal.reason;
    const budget = budgetOf(this.limits.listWaitMs, signal);
    let fresh: Snapshot | null;
    let access: VmAccessState;
    try {
      const got = await this.snapshotInTime(budget);
      fresh = got.fresh;
      access = got.access;
      if (fresh !== null) await this.describeAll(fresh.infos, budget);
    } finally {
      budget.stop();
    }
    if (signal?.aborted) throw signal.reason;

    const rows = this.items.list('vms');
    if (fresh === null) {
      // Without a fresh answer: the stored rows, of which nothing is known (not even whether they are gone).
      return { access, vms: rows.map((item) => ({ info: storedInfo(item), plan: this.described.get(item.ref)?.plan ?? null, item })), gone: [] };
    }

    this.markFirstLook(fresh.infos, rows);
    const byRef = new Map(rows.map((item) => [item.ref, item]));
    const entries = [...fresh.infos]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((info) => {
        let item = byRef.get(info.uuid) ?? null;
        if (item !== null) {
          item = this.followName(item, info.name);
          this.clearStartFailed(item, info);
        }
        return { info, plan: this.described.get(info.uuid)?.plan ?? null, item };
      });
    const listed = new Set(fresh.infos.map((info) => info.uuid));
    return { access, vms: entries, gone: rows.filter((item) => !listed.has(item.ref)) };
  }

  /** For the run and the routes: asks libvirt afresh and reads the description afresh. null: libvirt does not list it. Throws what libvirt throws. */
  async fresh(uuid: string, signal?: AbortSignal): Promise<{ info: VmInfo; plan: VmPlan } | null> {
    const ref = uuid.toLowerCase();
    if (!UUID_PATTERN.test(ref)) return null;
    const limited = limitSignal(this.limits.virshCallMs * 3, signal);
    let info: VmInfo;
    try {
      info = await this.engine.info(ref, limited);
    } catch (err) {
      if (err instanceof VirshError && err.kind === 'not_found') return null;
      throw err;
    }
    const xml = await this.engine.describe(ref, { secure: false }, limited);
    const plan = await planVm({ dataRoot: this.dataRoot, marked: this.marked, signal: limited }, xml, ref);
    const item = this.vms.byUuid(ref);
    if (item !== null) this.followName(item, info.name);
    return { info, plan };
  }

  facts(entry: VmLook['vms'][number] | { gone: Item }): VmFacts {
    if ('gone' in entry) return this.factsOf(entry.gone, null, null, 'gone', true, false);
    const { info, plan, item } = entry;
    return this.factsOf(item, info, plan, stateOf(info.state), info.persistent, info.managedSave);
  }

  area(look: VmLook): VmAreaFacts {
    return { access: look.access, intro: this.introNow(), newNames: this.newNames(look), legacyMount: this.legacyMount };
  }

  /** One per target that is known; the plan is the last one read (the sizes are those of the files in it). */
  estimates(uuid: string, targetIds: readonly string[]): VmEstimate[] {
    const ref = uuid.toLowerCase();
    const item = this.vms.byUuid(ref);
    const plan = this.described.get(ref)?.plan ?? null;
    const sizeBytes = plan === null ? 0 : plan.files.reduce((sum, file) => sum + file.sizeBytes, 0);
    const known = plan === null ? null : (plan.allocatedBytes ?? sizeBytes);
    const out: VmEstimate[] = [];
    for (const targetId of targetIds) {
      const target = this.targets.get(targetId);
      if (target === null) continue;
      const remote = isInternetKind(target.kind);
      const last = item === null ? null : (this.pairs.get(item.id, targetId)?.lastDurationSeconds ?? null);
      out.push({
        targetId,
        seconds: estimateSeconds({
          allocatedBytes: plan?.allocatedBytes ?? null, virtualBytes: plan?.virtualBytes ?? null, sizeBytes,
          lastDurationSeconds: last, remote, uploadLimitMbit: remote ? target.uploadLimitMbit : null,
        }),
        remote, sizeBytes: known, uploadLimitMbit: remote ? target.uploadLimitMbit : null,
      });
    }
    return out;
  }

  /** Does libvirt list the VM? Throws a VirshError when the access is not ok. */
  async present(uuid: string, signal?: AbortSignal): Promise<boolean> {
    const ref = uuid.toLowerCase();
    const access = await this.engine.access(signal);
    if (access !== 'ok') throw new VirshError('list', access);
    return (await this.engine.list(signal)).includes(ref);
  }

  // --- facts ---

  private factsOf(item: Item | null, info: VmInfo | null, plan: VmPlan | null, state: VmFacts['state'], persistent: boolean, managedSave: boolean): VmFacts {
    const uuid = info?.uuid ?? item?.ref ?? '';
    const settings = item === null ? null : this.vms.settings(item.id);
    const estimateSeconds: Record<string, number> = {};
    if (item !== null && info !== null) {
      for (const estimate of this.estimates(uuid, item.targetIds)) estimateSeconds[estimate.targetId] = estimate.seconds;
    }
    return {
      uuid, state, persistent, managedSave,
      isNew: item === null && info !== null && !this.vms.seenUuids().includes(uuid),
      configured: item !== null,
      shutdownWaitSeconds: settings?.shutdownWaitSeconds ?? SHUTDOWN_WAIT_DEFAULT_S,
      forceOff: settings?.forceOff ?? false,
      disks: (plan?.disks ?? []).map((disk) => ({
        target: disk.target, path: disk.path, format: disk.format, chain: [...disk.chain],
        virtualBytes: disk.virtualBytes, allocatedBytes: disk.allocatedBytes, status: disk.status,
      })),
      notSaved: (plan?.notSaved ?? []).map((note) => ({ kind: note.kind, label: note.label })),
      nvram: plan?.facts.nvram != null,
      tpm: plan?.facts.tpm != null && plan.facts.tpm.backend === 'emulator',
      snapshots: plan === null ? 0 : plan.chainLinks + (this.described.get(uuid)?.snapshots ?? 0),
      allocatedBytes: plan?.allocatedBytes ?? null,
      estimateSeconds,
      startFailedAt: settings?.startFailedAt ?? null,
      restoreIncompleteAt: settings?.restoreIncompleteAt ?? null,
      // A switched-on VM is never hidden, whatever the list says.
      hidden: item?.enabled !== true && uuid !== '' && this.vms.hiddenUuids().includes(uuid),
    };
  }

  // --- the rules of look() ---

  /**
   * The first look at all: every UUID that is there counts as seen, and the introduction is shown instead of „neu".
   * Without a stored UUID and without a row it is the first look (a first look at an empty list marks nothing).
   */
  private markFirstLook(infos: readonly VmInfo[], rows: readonly Item[]): void {
    try {
      if (infos.length > 0 && this.vms.seenUuids().length === 0 && rows.length === 0) this.vms.addSeen(infos.map((info) => info.uuid));
      // The introduction stands until it is hidden, or until the first row of a VM is made.
      if (rows.length > 0 && !this.vms.introShown()) this.vms.setIntroShown();
    } catch (err) {
      this.log(`Erster Blick auf die VMs nicht gespeichert (${err instanceof Error ? err.name : 'Fehler'})`);
    }
  }

  private introNow(): boolean {
    return this.vms.seenUuids().length > 0 && !this.vms.introShown();
  }

  private newNames(look: VmLook): string[] {
    const seen = new Set(this.vms.seenUuids());
    return look.vms.filter((entry) => entry.item === null && !seen.has(entry.info.uuid)).map((entry) => entry.info.name);
  }

  private followName(item: Item, name: string): Item {
    if (item.name === name || name === '') return item;
    try {
      this.vms.rename(item.id, name);
      return this.items.get(item.id) ?? item;
    } catch (err) {
      this.log(`Neuer Name einer VM nicht gespeichert (${err instanceof Error ? err.name : 'Fehler'})`);
      return item;
    }
  }

  /** A VM the app sees running no longer counts as one that did not start. */
  private clearStartFailed(item: Item, info: VmInfo): void {
    if (stateOf(info.state) !== 'running') return;
    try {
      if (this.vms.settings(item.id).startFailedAt !== null) this.vms.markStartFailed(item.id, null);
    } catch (err) {
      this.log(`Merker „ließ sich nicht starten" nicht gelöscht (${err instanceof Error ? err.name : 'Fehler'})`);
    }
  }

  // --- libvirt ---

  /** The cached list while it is fresh, else a new one; after the wait nothing (`fresh: null`). */
  private async snapshotInTime(budget: Budget): Promise<{ fresh: Snapshot | null; access: VmAccessState }> {
    const cached = this.snapshot;
    if (cached !== null && this.now().getTime() - cached.at < this.limits.listCacheMs) return this.answer(cached);
    let running = this.refreshing;
    if (running === null) {
      const started: Running<Snapshot> = { promise: this.refresh(), waitedOut: false };
      running = started;
      this.refreshing = started;
      const done = (): void => {
        if (this.refreshing === started) this.refreshing = null;
      };
      void started.promise.then(done, done);
    }
    if (running.waitedOut) return { fresh: null, access: 'unreachable' };
    const winner = await budget.race(running.promise);
    if (winner === 'late') {
      running.waitedOut = true;
      return { fresh: null, access: 'unreachable' };
    }
    return this.answer(winner);
  }

  private answer(snapshot: Snapshot): { fresh: Snapshot | null; access: VmAccessState } {
    return { fresh: snapshot.listed ? snapshot : null, access: snapshot.access };
  }

  private async refresh(): Promise<Snapshot> {
    const snapshot = await this.fetch(limitSignal(this.limits.virshCallMs));
    this.snapshot = snapshot;
    return snapshot;
  }

  /** Asks libvirt; a failure of libvirt is the access `unreachable` (or the kind it names). Never rejects. */
  private async fetch(signal: AbortSignal): Promise<Snapshot> {
    try {
      const access = await this.engine.access(signal);
      if (access !== 'ok') return { at: this.now().getTime(), access, infos: [], listed: false };
      const uuids = await this.engine.list(signal);
      const infos: VmInfo[] = [];
      for (const uuid of uuids) {
        try {
          infos.push(await this.engine.info(uuid, signal));
        } catch (err) {
          // One that vanished between the list and its info is not there.
          if (!(err instanceof VirshError && err.kind === 'not_found')) throw err;
        }
      }
      return { at: this.now().getTime(), access: 'ok', infos, listed: true };
    } catch (err) {
      const access = err instanceof VirshError ? (ACCESS_OF[err.kind] ?? 'unreachable') : 'unreachable';
      return { at: this.now().getTime(), access, infos: [], listed: false };
    }
  }

  /** Starts the reading of every description that is older than descriptionCacheMs, and waits for them as long as the budget lasts. */
  private async describeAll(infos: readonly VmInfo[], budget: Budget): Promise<void> {
    const there = new Set(infos.map((info) => info.uuid));
    for (const uuid of this.described.keys()) if (!there.has(uuid)) this.described.delete(uuid);
    const now = this.now().getTime();
    const awaited: Running<void>[] = [];
    for (const info of infos) {
      const cached = this.described.get(info.uuid);
      if (cached !== undefined && now - cached.at < this.limits.descriptionCacheMs) continue;
      let running = this.describing.get(info.uuid);
      if (running === undefined) running = this.begin(info.uuid);
      if (!running.waitedOut) awaited.push(running);
    }
    if (awaited.length === 0) return;
    const result = await budget.race(Promise.all(awaited.map((running) => running.promise)));
    if (result === 'late') for (const running of awaited) running.waitedOut = true;
  }

  /** One reading of one description, without passwords; a failure keeps the last known plan. */
  private begin(uuid: string): Running<void> {
    const signal = limitSignal(this.limits.virshCallMs * 3);
    const work = async (): Promise<void> => {
      try {
        const xml = await this.engine.describe(uuid, { secure: false }, signal);
        const plan = await planVm({ dataRoot: this.dataRoot, marked: this.marked, signal }, xml, uuid);
        let snapshots = 0;
        try {
          snapshots = (await this.engine.snapshotNames(uuid, signal)).length;
        } catch {
          // The count of the snapshots of libvirt is an extra; the plan stands without it.
        }
        this.described.set(uuid, { at: this.now().getTime(), plan, snapshots });
      } catch (err) {
        this.log(`Beschreibung einer VM nicht gelesen (${err instanceof VirshError ? `${err.op}: ${err.kind}` : err instanceof Error ? err.name : 'Fehler'})`);
      }
    };
    const running: Running<void> = { promise: work(), waitedOut: false };
    this.describing.set(uuid, running);
    void running.promise.finally(() => {
      if (this.describing.get(uuid) === running) this.describing.delete(uuid);
    });
    return running;
  }
}

/** A stored row as libvirt's answer would have it, when libvirt does not answer. */
function storedInfo(item: Item): VmInfo {
  return { uuid: item.ref, name: item.name, state: 'unknown', persistent: true, autostart: false, managedSave: false };
}
