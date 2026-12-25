import fsp from 'node:fs/promises';
import type {
  AreaKind, ContainerFacts, DockerAccessState, LiveRun, OverviewPair, Schedule, VmAccessState, VmFacts,
} from '../api-types.ts';
import type { DockerCatalog, DockerLook } from '../docker/catalog.ts';
import { fileCall } from '../fs/bounded.ts';
import { folderToBackUp, PathError, readSubfolders } from '../fs/paths.ts';
import { FOLDER_WAIT_MS } from '../limits.ts';
import { type CopyViewDeps, copiedFromOf } from '../overview/copy-view.ts';
import { neverSince, pairView } from '../overview/pairs.ts';
import { copySource } from '../runs/copy-plan.ts';
import type { RunEvents } from '../runs/events.ts';
import { defaultSchedule, type KindPlan, kindPlan } from '../schedule/target-schedule.ts';
import type { AreaStore } from '../store/areas.ts';
import type { Item, ItemStore, SourceState } from '../store/items.ts';
import type { NotifyStore, StoredChannel } from '../store/notify.ts';
import type { PairStore } from '../store/pairs.ts';
import type { RunStore, StoredRunDetail } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import { sizeStillFits } from '../store/size-outdated.ts';
import type { TargetKindRow, TargetKindStore } from '../store/target-kinds.ts';
import type { Target, TargetCheckRow, TargetStore } from '../store/targets.ts';
import { type TrialResult, trialOf } from '../store/trials.ts';
import { type Odd, oddOfPair } from '../store/usual.ts';
import { compareRunOrder } from '../targets/kinds.ts';
import type { VmCatalog, VmLook } from '../vm/catalog.ts';
import { calendarDaysSince } from './reasons.ts';

// What the stores, the disk, Docker and libvirt say, read once for the state of the server (Design 2.1) and for the
// overview: the state judges from it (reasons.ts), the overview builds its rows from the same reading, so both say the
// same. Everything from the store first and without a pause, so the state, the entries and the targets agree; only the
// disk, Docker and libvirt are waited for, all in the one wait.

/** Starts a timer and returns what stops it. */
export type SetTimer = (callback: () => void, ms: number) => () => void;

const startTimer: SetTimer = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  // It only cuts a wait short; it never keeps the process alive.
  timer.unref();
  return () => clearTimeout(timer);
};

/** What the disk says about an entry's folder. */
export type FolderFacts =
  | { kind: 'present'; subfolders: string[] }
  /** Gone, no folder, or no longer allowed: the next run refuses it as well. */
  | { kind: 'missing' }
  /** It could not be read (no permission, a broken disk), or not in time. */
  | { kind: 'unknown' };

const MISSING: FolderFacts = { kind: 'missing' };
export const UNKNOWN: FolderFacts = { kind: 'unknown' };

function factsOfError(err: unknown): FolderFacts {
  return err instanceof PathError ? MISSING : UNKNOWN;
}

async function presentSubfolders(folder: string): Promise<FolderFacts> {
  return { kind: 'present', subfolders: (await readSubfolders(folder)).map((sub) => sub.name) };
}

/** Runs `work` as it is, or with `signal` as one fileCall; whatever it throws, a refusal and an abort included, becomes facts. */
async function factsOf(work: () => Promise<FolderFacts>, signal: AbortSignal | undefined): Promise<FolderFacts> {
  try {
    return await (signal === undefined ? work() : fileCall(work, signal));
  } catch (err) {
    return factsOfError(err);
  }
}

/**
 * The subfolders of a folder that has just passed folderToBackUp. Never rejects. With `signal` the access runs as
 * one fileCall(…, signal); a refusal or an abort gives unknown.
 */
export function subfolderFacts(folder: string, signal?: AbortSignal): Promise<FolderFacts> {
  return factsOf(() => presentSubfolders(folder), signal);
}

/**
 * A stored folder, checked by the one rule and then read. Never rejects. With `signal` the check and the reading
 * run as one fileCall(…, signal); a refusal or an abort gives unknown. Without it (the overview), as they are: the
 * overview bounds them itself.
 */
export function folderFacts(
  sharesRoot: string, folder: string, realRoot?: Promise<string>, signal?: AbortSignal,
): Promise<FolderFacts> {
  return factsOf(async () => presentSubfolders(await folderToBackUp(sharesRoot, folder, realRoot)), signal);
}

/** The check of an entry's folder while it is under way. */
interface Check {
  facts: Promise<FolderFacts>;
  /** The wait of an overview ran out on it once: no later overview waits for it any more. */
  waitedOut: boolean;
}

/** Reads the folders of entries within one wait: `(list) => facts`, in the order of `list`. */
export type FolderReader = (list: Item[]) => Promise<FolderFacts[]>;

/**
 * The reading of the folders that every overview and every state shares: a check under way is used again instead of
 * starting another, a check an earlier wait ran out on is unknown at once, and the real path of the shares is resolved
 * once while it is pending.
 */
export function createFolderReader(deps: { sharesRoot: string; folderWaitMs?: number; setTimer?: SetTimer }): FolderReader {
  const waitMs = deps.folderWaitMs ?? FOLDER_WAIT_MS;
  const setTimer = deps.setTimer ?? startTimer;
  /** The check under way for each entry: a later overview uses the same one instead of starting another. */
  const checks = new Map<string, Check>();
  /** The real path of the shares while it is being resolved: the next overview uses it instead of asking again. */
  let pendingRealRoot: Promise<string> | null = null;

  /**
   * As a fileCall without a signal: a realpath that hangs counts as hanging, and none begins while too many hang.
   * Never counts as unhandled: it stays unused when no check needs it.
   */
  function realRoot(): Promise<string> {
    if (pendingRealRoot === null) {
      const resolving = fileCall(() => fsp.realpath(deps.sharesRoot));
      const settled = (): void => {
        if (pendingRealRoot === resolving) pendingRealRoot = null;
      };
      resolving.then(settled, settled);
      pendingRealRoot = resolving;
    }
    return pendingRealRoot;
  }

  /**
   * Begins the check of an entry, as a fileCall without a signal: it is never given up on, and none begins while
   * too many file accesses hang (then unknown at once).
   */
  function begin(item: Item): Check {
    const root = realRoot();
    const facts = fileCall(() => folderFacts(deps.sharesRoot, item.ref, root)).catch((): FolderFacts => UNKNOWN);
    const check: Check = { facts, waitedOut: false };
    checks.set(item.id, check);
    void facts.finally(() => {
      if (checks.get(item.id) === check) checks.delete(item.id);
    });
    return check;
  }

  /**
   * The facts of each entry; unknown for those not in when the time is up, and at once for a check that an earlier
   * wait ran out on. Without a check to wait for, no timer.
   */
  return async function factsInTime(list: Item[]): Promise<FolderFacts[]> {
    const awaited: Check[] = [];
    const facts = list.map((item): Check | FolderFacts => {
      const running = checks.get(item.id);
      if (running?.waitedOut === true) return UNKNOWN;
      const check = running ?? begin(item);
      awaited.push(check);
      return check;
    });
    if (awaited.length === 0) return facts as FolderFacts[];

    let stop = (): void => {};
    const timeUp = new Promise<FolderFacts>((resolve) => {
      stop = setTimer(() => {
        // Those still under way are not waited for again; one that has ended is out of the map already.
        for (const check of awaited) check.waitedOut = true;
        resolve(UNKNOWN);
      }, waitMs);
    });
    try {
      return await Promise.all(facts.map((entry) => ('facts' in entry ? Promise.race([entry.facts, timeUp]) : entry)));
    } finally {
      stop();
    }
  };
}

/** What the stores hold that the overview of one folder needs. */
export interface PartsDeps {
  items: Pick<ItemStore, 'sourceState'>;
  targets: Pick<TargetStore, 'get'>;
  pairs: Pick<PairStore, 'get' | 'ofItem'>;
  settings: Pick<SettingsStore, 'get'>;
  events: Pick<RunEvents, 'current'>;
  /** What the overview of copies needs (CP49); without it every pair has `copiedFrom: null` and no entry has `copy`. */
  copy?: CopyViewDeps;
  /**
   * Etappe 9 (Design 5): the rows of target_kinds, so that a pair counts by the rhythm and the due time of its entry's
   * kind in that target. main.ts gives it to the overview, and the routes of the entries have it in AppDeps; without it
   * (a stand-in of a test) every kind follows its target, as before Etappe 9.
   */
  targetKinds?: Pick<TargetKindStore, 'list'>;
}

/** The row of target_kinds of this target and kind; null without one, or without the store. */
export function kindRowOf(deps: { targetKinds?: Pick<TargetKindStore, 'list'> }, targetId: string, kind: AreaKind): TargetKindRow | null {
  return deps.targetKinds?.list(targetId).find((row) => row.kind === kind) ?? null;
}

/** The plan of a kind in a target (Design 3): its schedule, own or not, its due time, its numbers. */
export function kindPlanOf(
  deps: { targetKinds?: Pick<TargetKindStore, 'list'> }, target: Target, kind: AreaKind, overall: Schedule | null,
): KindPlan {
  return kindPlan(target, kind, kindRowOf(deps, target.id, kind), overall);
}

/** What the overview needs of one folder besides the disk. */
export interface ItemParts {
  source: SourceState;
  /** The subfolders changed since `source.lastSizeBytes` was measured (store/size-outdated.ts): it is not told as the size. */
  sizeOutdated?: boolean;
  pairs: OverviewPair[];
  formerTargets: { targetId: string; name: string }[];
  /** The duration of the backup that is the last success; null when there is none. */
  lastDurationSeconds?: number | null;
}

/** What the stores tell of one folder. */
export interface ItemFacts extends ItemParts {
  /** Something of the folder was stored, in any target or by its size. */
  stored: boolean;
  /** The youngest success in any target, one the folder no longer ticks included. */
  lastSuccessAt: string | null;
  /** Whole days without progress, per target, of a stalled first upload. */
  stalledDays: Map<string, number>;
  /** Days of the calendar since a run by schedule first found it missing (0: today), per USB-Platte of a pair usb_missing. */
  missedDays: Map<string, number>;
  /** Days of the calendar since the first due time after the tick (0: today), per target of a pair never (Design 5.1). */
  neverDays: Map<string, number>;
  /** Etappe 21: what stood out about the last backup, per target of a pair; no entry when nothing did. */
  odd?: Map<string, Odd>;
}

/** The youngest of the times; null when there is none. */
export function latest(times: (string | null)[]): string | null {
  let youngest: string | null = null;
  for (const time of times) {
    if (time !== null && (youngest === null || Date.parse(time) > Date.parse(youngest))) youngest = time;
  }
  return youngest;
}

/** The targets of `ids` that the store holds, each once, in the order of the runs. */
export function presentTargets(deps: { targets: Pick<TargetStore, 'get'> }, ids: readonly string[]): Target[] {
  return [...new Set(ids)]
    .map((id) => deps.targets.get(id))
    .filter((target): target is Target => target !== null)
    .sort(compareRunOrder);
}

/** What the overview says of one folder besides the disk: its pairs in the order of the runs, and its former targets. */
export function itemParts(
  deps: PartsDeps, item: Item, now: Date, overall: Schedule | null = defaultSchedule(deps.settings),
): ItemFacts {
  const source = deps.items.sourceState(item.id);
  const running = deps.events.current();
  const rows = deps.pairs.ofItem(item.id);
  // An item made without the column (a stand-in of a test) has no times of the tick: none of its pairs is „noch nie".
  const tickedAt = item.tickedAt ?? {};
  // Etappe 9 (Design 5): the rhythm and the due time of the entry's kind in each target, never of another kind.
  const plans = new Map<string, KindPlan>();
  const planOf = (target: Target): KindPlan => {
    let plan = plans.get(target.id);
    if (plan === undefined) {
      plan = kindPlanOf(deps, target, item.kind, overall);
      plans.set(target.id, plan);
    }
    return plan;
  };
  const pairs = presentTargets(deps, item.targetIds).map((target) => {
    const working = running !== null && running.itemName === item.name && running.targetName === target.name;
    const plan = planOf(target);
    const view = pairView(
      deps.pairs.get(item.id, target.id), { ...target, nextDueAt: plan.nextDueAt }, plan.schedule, now, working, tickedAt[target.id] ?? null,
    );
    return { ...view, copiedFrom: deps.copy === undefined ? null : copiedFromOf(deps.copy, item.id, target.id) };
  });
  const ticked = new Set(pairs.map((pair) => pair.targetId));
  const formerTargets = presentTargets(deps, rows.filter((row) => row.lastSuccessAt !== null).map((row) => row.targetId).filter((id) => !item.targetIds.includes(id) && !ticked.has(id)))
    .map((target) => ({ targetId: target.id, name: target.name }));
  // The duration of the backup that the shown time of the last success belongs to.
  const lastSuccess = latest(pairs.map((pair) => pair.lastSuccessAt));
  const lastRow = rows.find((row) => row.lastSuccessAt === lastSuccess && ticked.has(row.targetId));
  const stalledDays = new Map<string, number>();
  const missedDays = new Map<string, number>();
  const neverDays = new Map<string, number>();
  const oddOnes = new Map<string, Odd>();
  for (const pair of pairs) {
    const odd = oddOfPair(deps.settings, item.id, pair.targetId);
    if (odd !== null) oddOnes.set(pair.targetId, odd);
    const target = pair.state === 'usb_missing' || pair.state === 'never' ? deps.targets.get(pair.targetId) : null;
    const missedAt = pair.state === 'usb_missing' ? (target?.missedAt ?? null) : null;
    // Days of the calendar, not periods of 24 hours: missed by the run at 22:00, it reads "since yesterday" the next morning.
    if (missedAt !== null) missedDays.set(pair.targetId, calendarDaysSince(missedAt, now));
    if (pair.state === 'never' && target != null) {
      const due = neverSince(planOf(target).schedule, tickedAt[target.id] ?? null);
      if (due !== null) neverDays.set(pair.targetId, calendarDaysSince(due, now));
    }
    const progressAt = rows.find((row) => row.targetId === pair.targetId)?.upload?.progressAt ?? null;
    if (pair.state === 'first_upload_stalled' && progressAt !== null) {
      stalledDays.set(pair.targetId, Math.floor((now.getTime() - Date.parse(progressAt)) / 86_400_000));
    }
  }
  return {
    source, pairs, formerTargets, stalledDays, missedDays, neverDays, odd: oddOnes,
    sizeOutdated: item.kind === 'folders' && !sizeStillFits(deps.settings, item.id),
    lastDurationSeconds: lastSuccess === null ? null : (lastRow?.lastDurationSeconds ?? null),
    // Something of this folder was stored: in any target (also one it no longer ticks), or its size is known.
    stored: source.lastSizeBytes !== null || rows.some((row) => row.lastSuccessAt !== null),
    lastSuccessAt: latest(rows.map((row) => row.lastSuccessAt)),
  };
}

/** One folder, container or VM with a row, as the state of the whole is judged. */
export interface EntryFacts {
  item: Item;
  parts: ItemFacts;
  /** Switched on as the overview shows it: „diese App" never is. */
  enabled: boolean;
  /** Only a folder: what the disk says; null for a container and a VM. */
  folder: FolderFacts | null;
  /** Only a container. */
  container: ContainerFacts | null;
  /** Only a VM. */
  vm: VmFacts | null;
  /** The targets whose pair a copy backs up: a container or VM, and the target is not its source (CP26). */
  copies: ReadonlySet<string>;
}

/** One container or VM as listed, with its row when there is one (the overview shows those without a row too). */
export interface Unit<F> {
  name: string;
  item: Item | null;
  parts: ItemFacts | null;
  facts: F;
}

/** What the state of the server is judged from (reasons.ts); the form is this file's, only status/ reads it. */
export interface StatusFacts {
  /** The folders, then the containers with a row (never „diese App"), then the VMs with a row. */
  entries: EntryFacts[];
  /** Every target the store holds, in the order of the runs. */
  targets: Target[];
  /** null: the app was given no Docker. */
  dockerAccess: DockerAccessState | null;
  /** null: the app was given no libvirt. */
  vmAccess: VmAccessState | null;
  /** The newest finished run of the kind backup, with its steps (run_warning, Design 5.4); null: none, or not given. */
  newestBackup: Pick<StoredRunDetail, 'id' | 'finishedAt' | 'steps'> | null;
  /** The channels of the notifications (notify_failing); null: not given. */
  channels: Pick<StoredChannel, 'kind' | 'choices' | 'failingSince'>[] | null;
  /** The keys of the reasons seen before (status_seen: the threshold of almost_full, Design 5.3); null: not given. */
  seen: ReadonlySet<string> | null;
  /**
   * Etappe 7 (its Design 4.9): the row of target_checks of each target that has one, by the id of the target
   * (check_failed, check_overdue); null: not given. Take-over, other writer and the two counters stand on the Target.
   */
  checks: ReadonlyMap<string, TargetCheckRow> | null;
  /** Etappe 21: the last trial restore of each target that had one. */
  trials?: ReadonlyMap<string, TrialResult>;
}

/** All the facts and what the overview builds its rows from besides. */
export interface Collected extends StatusFacts {
  overall: Schedule | null;
  running: LiveRun | null;
  folders: { item: Item; parts: ItemFacts; folder: FolderFacts }[];
  docker: { look: DockerLook; units: Unit<ContainerFacts>[] } | null;
  vms: { look: VmLook; units: Unit<VmFacts>[] } | null;
  /** What a new entry of each area ticks beforehand. */
  defaults: Record<AreaKind, string[]>;
}

/** What the state of the server reads (StatusDeps ⊂ RealOverviewDeps, with the reading of the folders besides). */
export interface StatusDeps extends PartsDeps {
  items: Pick<ItemStore, 'list' | 'sourceState'>;
  areas: Pick<AreaStore, 'defaultTargets' | 'preselected'>;
  /**
   * With `check` (main.ts gives the TargetStore itself) the rows of target_checks are read; without it there is no
   * check_failed and no check_overdue (Etappe 7).
   */
  targets: Pick<TargetStore, 'get' | 'list'> & Partial<Pick<TargetStore, 'check'>>;
  sharesRoot: string;
  folderWaitMs?: number;
  setTimer?: SetTimer;
  docker?: DockerCatalog;
  vm?: { catalog: VmCatalog };
  runs?: Pick<RunStore, 'newestFinished'>;
  notify?: Pick<NotifyStore, 'channels' | 'seenKeys'>;
  /** The reading of the folders the overview shares (real.ts); without it a reader of its own. */
  readFolders?: FolderReader;
}

/**
 * The containers Docker lists, by name; then the entries with a row that Docker no longer names (gone, or unknown while
 * Docker does not answer). Only store reads and no pause.
 */
function containerUnits(deps: StatusDeps, docker: DockerCatalog, look: DockerLook, now: Date, overall: Schedule | null): Unit<ContainerFacts>[] {
  const rows = new Map(deps.items.list('docker').map((item) => [item.ref, item]));
  const make = (name: string, entry: DockerLook['entries'][number] | null): Unit<ContainerFacts> => {
    const item = rows.get(name) ?? null;
    const facts = docker.facts(look, entry, item);
    return { name, item, parts: item === null ? null : itemParts(deps, item, now, overall), facts };
  };
  const out = look.entries.map((entry) => make(entry.summary.name, entry));
  const listed = new Set(look.entries.map((entry) => entry.summary.name));
  for (const [name, item] of rows) {
    if (listed.has(name)) continue;
    const unit = make(name, null);
    // One the owner switched on or set up stays; Docker no longer names it.
    if (item.enabled || unit.facts.configured) out.push(unit);
  }
  return out;
}

/**
 * The VMs libvirt lists (or the stored rows while it does not answer), by name; then the rows libvirt no longer lists
 * (gone). Only store reads and no pause.
 */
function vmUnits(deps: StatusDeps, catalog: VmCatalog, look: VmLook, now: Date, overall: Schedule | null): Unit<VmFacts>[] {
  const make = (name: string, item: Item | null, facts: VmFacts): Unit<VmFacts> =>
    ({ name, item, parts: item === null ? null : itemParts(deps, item, now, overall), facts });
  return [
    ...look.vms.map((entry) => make(entry.item?.name ?? entry.info.name, entry.item, catalog.facts(entry))),
    ...look.gone.map((item) => make(item.name, item, catalog.facts({ gone: item }))),
  ];
}

/** The readers of the folders made for deps without one, so that two states read in a row share their checks. */
const ownReaders = new WeakMap<StatusDeps, FolderReader>();

function readerOf(deps: StatusDeps): FolderReader {
  if (deps.readFolders !== undefined) return deps.readFolders;
  let reader = ownReaders.get(deps);
  if (reader === undefined) {
    reader = createFolderReader(deps);
    ownReaders.set(deps, reader);
  }
  return reader;
}

/**
 * Reads everything the state and the overview need, once. The folders' rows first, without a pause; then the disk,
 * Docker and libvirt in the one wait; then the rows of the containers and the VMs again, with no pause between.
 * Never rejects for a folder that cannot be read: it is unknown.
 */
export async function collectFacts(deps: StatusDeps, now: Date): Promise<Collected> {
  const overall = defaultSchedule(deps.settings);
  const list = deps.items.list('folders');
  const folderParts = list.map((item) => itemParts(deps, item, now, overall));
  const running = deps.events.current();
  const [folderFactsList, look, vmLook] = await Promise.all([
    readerOf(deps)(list), deps.docker?.look() ?? null, deps.vm?.catalog.look() ?? null,
  ]);
  const folders = list.map((item, index) => ({ item, parts: folderParts[index]!, folder: folderFactsList[index]! }));
  const docker = look === null || deps.docker === undefined ? null : { look, units: containerUnits(deps, deps.docker, look, now, overall) };
  const vmCatalog = deps.vm?.catalog;
  const vms = vmLook === null || vmCatalog === undefined ? null : { look: vmLook, units: vmUnits(deps, vmCatalog, vmLook, now, overall) };

  const targets = deps.targets.list().sort(compareRunOrder);
  // Read with the targets and without a pause, so a row and its target agree.
  let checks: StatusFacts['checks'] = null;
  if (deps.targets.check !== undefined) {
    try {
      const rows = new Map<string, TargetCheckRow>();
      for (const target of targets) {
        const row = deps.targets.check(target.id);
        if (row !== null) rows.set(target.id, row);
      }
      checks = rows;
    } catch {
      // Without the rows there is no check_failed and no check_overdue; the rest of the state stands.
      checks = null;
    }
  }
  const trials = new Map(targets.flatMap((target): [string, TrialResult][] => {
    const trial = trialOf(deps.settings, target.id);
    return trial === null ? [] : [[target.id, trial]];
  }));
  const copyTargets = deps.copy?.targets;
  /** The targets of the entry that a copy backs up: all but its source, for a container or a VM (CP26). */
  const copiesOf = (item: Item, ticked: OverviewPair[]): ReadonlySet<string> => {
    if (copyTargets === undefined || item.kind === 'folders') return new Set();
    const source = copySource(item, copyTargets.list())?.id;
    return new Set(ticked.map((pair) => pair.targetId).filter((id) => id !== source));
  };
  const entries: EntryFacts[] = [
    ...folders.map(({ item, parts, folder }) => ({
      item, parts, enabled: item.enabled, folder, container: null, vm: null, copies: new Set<string>(),
    })),
    // Every container with a row counts, „diese App" never; one without a row is off and says nothing of the state.
    ...(docker?.units ?? []).flatMap((unit) => (unit.item === null || unit.parts === null || unit.facts.own ? [] : [{
      item: unit.item, parts: unit.parts, enabled: unit.item.enabled, folder: null, container: unit.facts, vm: null,
      copies: copiesOf(unit.item, unit.parts.pairs),
    }])),
    // Every VM with a row counts; one without a row (also a new one) is off and says nothing of the state.
    ...(vms?.units ?? []).flatMap((unit) => (unit.item === null || unit.parts === null ? [] : [{
      item: unit.item, parts: unit.parts, enabled: unit.item.enabled, folder: null, container: null, vm: unit.facts,
      copies: copiesOf(unit.item, unit.parts.pairs),
    }])),
  ];

  let newestBackup: StatusFacts['newestBackup'] = null;
  try {
    newestBackup = deps.runs?.newestFinished('backup') ?? null;
  } catch {
    // Without the run there is no run_warning; the rest of the state stands.
  }
  let channels: StatusFacts['channels'] = null;
  let seen: StatusFacts['seen'] = null;
  if (deps.notify !== undefined) {
    try {
      channels = deps.notify.channels();
      seen = deps.notify.seenKeys();
    } catch {
      channels = null;
      seen = null;
    }
  }

  return {
    entries, targets, dockerAccess: look?.access ?? null, vmAccess: vmLook?.access ?? null, newestBackup, channels, seen, checks, trials,
    overall, running, folders, docker, vms,
    defaults: { folders: deps.areas.defaultTargets('folders'), docker: deps.areas.preselected('docker'), vms: deps.areas.preselected('vms') },
  };
}
