import type { RunStep, StepCode, StepLevel } from '../api-types.ts';
import { WHOLE_UNDO_DOCKER_PAUSE_MS, WHOLE_UNDO_DOCKER_TRIES, type Limits } from '../limits.ts';
import type { RunEvents } from '../runs/events.ts';
import type { ContainerStore } from '../store/containers.ts';
import type { ItemStore } from '../store/items.ts';
import type { RunStore } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { StoppedUnit, StoppedUnitStore } from '../store/stopped-units.ts';
import { defaultSleep, errorForLog, runGroup, type DockerRunDeps, type GroupHeld, type HoldRecord } from './group-run.ts';
import { membersOf, planGroups, type NeedsSource } from './groups.ts';
import type { ContainerSummary } from './types.ts';
import { closeJournal, readJournal, undoInterruptedWhole, WHOLE_JOURNAL_KEY, type WholeDisk } from './whole-restore.ts';

// The way back of a whole restore the app did not finish (P51, I3, M6, M7 of the rulings): at the start of the app,
// before the pass over the crash list, bounded in time by the caller (main.ts). What the journal names is put back by
// the core (undoInterruptedWhole); this file decides around it what Docker does and what leaves the crash list:
//
// - Docker answers and its list shows the journal's container RUNNING (Unraid started it meanwhile): the way back runs
//   inside runGroup with the container's group (planGroups, membersOf), so the group is stopped first and started
//   afterwards, but for what the way back keeps off (held.keepOff, the container and everything that needs it).
// - The container is off or not listed: the way back runs directly (its data is at rest); what it keeps off, with
//   everything that needs it, is taken from the crash list here. Nothing is started here: the pass over the crash list
//   does that once the journal is closed. Inside runGroup only a container gone meanwhile goes this way; Docker failing
//   after it listed the container live does not (I2 of the review of task 15).
// - The container, or a member of its group, is paused, or is this app, a stop fails, Docker fails after it listed the
//   container live, or Docker does not answer at all after WHOLE_UNDO_DOCKER_TRIES tries (M4 of the final review: Unraid
//   may run the container already): nothing is touched; the journal stays open, the recovery run says why
//   (whole_restore_changed with open and cause, M4), and the next start tries again.
// The journal is closed only once every kept-off entry has left the crash list (M6). While it is open, the pass over the
// crash list (recovery.ts `skip`) and every run through runGroup (`held` of DockerRunDeps, I1) leave the journal's
// container and everything that needs it alone (journalHold); only this way back's own runGroup runs without `held`.
// Steps go into a run of the kind recovery, written only when there is a step (P25).

export interface WholeUndoDeps {
  settings: SettingsStore;
  containers: ContainerStore;
  items: Pick<ItemStore, 'get'>;
  stoppedUnits: StoppedUnitStore;
  runs: RunStore;
  events: RunEvents;
  /** What runGroup needs (engine, crash list, limits …), as the runs get it. */
  group: DockerRunDeps;
  dataRoot: string;
  marked: () => readonly string[];
  templatesDir: string;
  limits: Limits;
  log: (line: string) => void;
  now?: () => Date;
  /** Tests: the disk of the core. */
  disk?: WholeDisk;
  /** A stop of the app: runGroup ends as interrupted (the journal stays for the next start). */
  signal?: AbortSignal;
}

/** none: no journal (or one without an entry, removed by the core). done: handled and closed. open: it stays for the next start. */
export type WholeUndoEnd = 'none' | 'done' | 'open';

/** Every entry that needs `itemId`, directly or not (neededBy, transitively), as found (as in runs/restore-run.ts). */
export function dependentsOf(itemId: string, source: Pick<NeedsSource, 'neededBy'>): string[] {
  const found: string[] = [];
  const seen = new Set([itemId]);
  for (let i = -1; i < found.length; i++) {
    const id = i < 0 ? itemId : found[i]!;
    for (const next of source.neededBy(id)) {
      if (seen.has(next)) continue;
      seen.add(next);
      found.push(next);
    }
  }
  return found;
}

/** The item id and name an open journal names, also from one the core cannot read (M7); null without one. */
function namedBy(settings: SettingsStore): { itemId: string | null; name: string | null } | null {
  const raw = settings.get(WHOLE_JOURNAL_KEY);
  if (raw === null) return null;
  const journal = readJournal(settings);
  if (journal !== null) return { itemId: journal.itemId, name: journal.name };
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return { itemId: null, name: null };
    const { itemId, name } = value as Record<string, unknown>;
    return {
      itemId: typeof itemId === 'string' && itemId !== '' ? itemId : null,
      name: typeof name === 'string' && name !== '' ? name : null,
    };
  } catch {
    return { itemId: null, name: null };
  }
}

/**
 * For recovery.ts `skip` and for `held` of the runs' DockerRunDeps (I1 of the review of task 15): true for an entry of
 * the crash list, or a member of a group, that the open journal holds (its container and every one that needs it, by
 * item id; an entry without one by the journal's name). An open journal that names no entry holds every entry (the
 * core removes such a journal at once). Reads the journal at every call; a store that throws, throws (both callers
 * count that as held).
 */
export function journalHold(
  settings: SettingsStore, containers: Pick<NeedsSource, 'neededBy'>,
): (entry: Pick<StoppedUnit, 'itemId' | 'name'>) => boolean {
  return (entry) => {
    const named = namedBy(settings);
    if (named === null) return false;
    if (named.itemId === null) return true;
    if (entry.itemId === null) return named.name !== null && entry.name === named.name;
    if (entry.itemId === named.itemId) return true;
    let held: string[];
    try {
      held = dependentsOf(named.itemId, containers);
    } catch {
      return true;
    }
    return held.includes(entry.itemId);
  };
}

/** The run of the kind recovery for the steps of the way back: its id at once (runGroup writes it into the crash list), begun at its first step. */
class UndoRecord {
  readonly runId: string | null;
  private readonly deps: WholeUndoDeps;
  private begun = false;
  private count = 0;
  private failed = false;

  constructor(deps: WholeUndoDeps) {
    this.deps = deps;
    let runId: string | null = null;
    try {
      runId = deps.runs.add('resume', { kind: 'area', area: 'docker' }, 'recovery');
    } catch (err) {
      say(deps, `Ganzer Container: Protokoll des Rückwegs nicht angelegt (${errorForLog(err)})`);
    }
    this.runId = runId;
  }

  step(level: StepLevel, code: StepCode, itemName: string | null, data: RunStep['data'], detail: string | null = null): void {
    if (this.runId === null) return;
    try {
      if (!this.begun) {
        this.deps.runs.begin(this.runId, { itemCount: 0, areas: ['docker'] });
        this.begun = true;
        this.deps.events.emit({ type: 'changed', what: 'runs' });
      }
      this.deps.runs.addStep(this.runId, { itemName, level, code, data, detail });
      this.count += 1;
      if (level === 'error') this.failed = true;
    } catch (err) {
      say(this.deps, `Ganzer Container: Schritt ${code} nicht geschrieben (${errorForLog(err)})`);
    }
  }

  /** Finished with its steps, or removed when it has none. Never throws. */
  finish(): void {
    if (this.runId === null) return;
    try {
      if (!this.begun) {
        this.deps.runs.remove(this.runId);
        return;
      }
      this.deps.runs.finish(this.runId, this.failed ? 'error' : 'warning', { newBytes: 0, itemCount: this.count, areas: ['docker'] });
      this.deps.events.emit({ type: 'changed', what: 'runs' });
      this.deps.events.emit({ type: 'changed', what: 'overview' });
    } catch (err) {
      say(this.deps, `Ganzer Container: Protokoll des Rückwegs nicht abgeschlossen (${errorForLog(err)})`);
    }
  }
}

function say(deps: Pick<WholeUndoDeps, 'log'>, line: string): void {
  try {
    deps.log(line);
  } catch {
    // Nothing is left to tell.
  }
}

/** The data of a step holds strings and numbers only: a list is joined with „, ". */
function flat(data: Record<string, string | number | string[]>): RunStep['data'] {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value]));
}

/**
 * The way back at the start (see the head of this file). Never rejects: a throw of the store or of Docker leaves the
 * journal open (one log line) and answers `open`.
 */
export async function undoWholeAtStart(deps: WholeUndoDeps): Promise<WholeUndoEnd> {
  let named: ReturnType<typeof namedBy>;
  try {
    named = namedBy(deps.settings);
  } catch (err) {
    say(deps, `Ganzer Container: Journal nicht gelesen (${errorForLog(err)}); der Rückweg wartet auf den nächsten Start`);
    return 'open';
  }
  if (named === null) return 'none';
  const core = {
    settings: deps.settings, containers: deps.containers, dataRoot: deps.dataRoot, marked: deps.marked,
    templatesDir: deps.templatesDir, limits: deps.limits, log: deps.log, now: deps.now ?? (() => new Date()), disk: deps.disk,
  };
  const { itemId } = named;
  if (itemId === null) {
    // Names no entry: the core removes it (M7), nothing is kept off. M8 of the review of task 15: a throw (the store)
    // leaves the journal open, as in the named branch; never a reject.
    try {
      await undoInterruptedWhole({ ...core, record: () => undefined });
    } catch (err) {
      say(deps, `Ganzer Container: Rückweg beim Start unerwartet beendet (${errorForLog(err)}); das Journal bleibt offen`);
      return 'open';
    }
    return 'none';
  }
  const record = new UndoRecord(deps);
  try {
    return await undoNamed(deps, core, itemId, named.name, record);
  } catch (err) {
    say(deps, `Ganzer Container: Rückweg beim Start unerwartet beendet (${errorForLog(err)}); das Journal bleibt offen`);
    return 'open';
  } finally {
    record.finish();
  }
}

type CoreDeps = Omit<Parameters<typeof undoInterruptedWhole>[0], 'record'>;

async function undoNamed(deps: WholeUndoDeps, core: CoreDeps, itemId: string, journalName: string | null, record: UndoRecord): Promise<WholeUndoEnd> {
  const name = deps.items.get(itemId)?.ref ?? journalName;
  const stepName = name ?? null;
  const tell = (level: StepLevel, code: StepCode, data: Record<string, string | number | string[]>) => record.step(level, code, stepName, flat(data));

  // What Docker shows now. M4 of the final review: when it does not answer after its tries, nothing is touched (Unraid
  // may have started the container meanwhile); the journal stays, the next start tries again.
  const listing = await dockerList(deps);
  if (listing === null) {
    say(deps, 'Ganzer Container: Docker antwortet nicht; der Rückweg wartet auf den nächsten Start');
    if (deps.signal?.aborted !== true) notUndone(record, name, 'docker', name ?? '');
    return 'open';
  }
  const own = deps.group.engine.ownId();
  const there = name === null ? undefined : listing.find((one) => one.name === name && one.state !== 'removing');

  if (there !== undefined && (there.state === 'running' || there.state === 'restarting' || there.state === 'paused')) {
    const [plan] = planGroups([itemId], deps.containers, rankOf(deps.containers), deps.log);
    const members = plan === undefined ? [] : membersOf(plan, { items: deps.items, containers: deps.containers });
    const names = new Set(members.map((member) => member.name));
    // A member paused, or this app: the group cannot be stopped as a whole; nothing is touched (runGroup would start
    // what it holds without the way back having run). M4 of the review of task 15: the owner learns why.
    const blocking = listing.find((one) => names.has(one.name) && (one.state === 'paused' || (own !== null && one.id === own)));
    if (blocking !== undefined || !names.has(there.name)) {
      say(deps, 'Ganzer Container: der Container oder einer seiner Gruppe ist pausiert oder diese App; der Rückweg wartet auf den nächsten Start');
      if (blocking !== undefined) {
        notUndone(record, name, blocking.state === 'paused' ? 'paused' : 'own', blocking.name);
      }
      return 'open';
    }
    let worked = false;
    let fellBack = false;
    /** Why runGroup did not let the way back run (M4), as its steps tell it; the first one counts. */
    let why = null as { cause: 'paused' | 'own' | 'stop' | 'docker'; by: string } | null;
    let keptOff: string[] = [];
    const holdRecord: HoldRecord = {
      step: (level, code, itemName, data, detail) => {
        if (itemName === name && code === 'container_gone') fellBack = true;
        if (code === 'docker_unreachable') why ??= { cause: 'docker', by: name ?? itemName };
        else if (code === 'container_paused') why ??= { cause: 'paused', by: itemName };
        else if (code === 'container_stop_failed') why ??= { cause: 'stop', by: itemName };
        else if (code === 'container_group_refused' && (data?.cause === 'paused' || data?.cause === 'own') && typeof data.by === 'string') {
          why ??= { cause: data.cause, by: data.by };
        }
        record.step(level, code, itemName, data ?? {}, detail ?? null);
      },
      phase: () => undefined,
    };
    const signal = deps.signal ?? new AbortController().signal;
    // Its own group runs without `held` (I1): the journal holds exactly the container this way back is for.
    const { held: _held, ...group } = deps.group;
    const end = await runGroup(group, record.runId ?? 'rueckweg-beim-start', 'restore', members, {
      check: async () => true,
      work: async (member, held: GroupHeld) => {
        if (member.itemId !== itemId) return;
        worked = true;
        const result = await undoInterruptedWhole({ ...core, record: tell });
        if (result.keepOff.length > 0) keptOff = keepOffInGroup(deps, held, result.keepOff);
      },
    }, holdRecord, signal, signal);
    if (worked) {
      if (keptOff.length > 0) await tellLeftOff(deps, tell, keptOff, name, itemId);
      return closeIfLeft(deps, keptOff, name);
    }
    // I2 of the review of task 15: only a container gone between the list and the group goes the direct way. Docker
    // failing after it listed the container live (a busy Docker at boot) leaves everything as it is: nothing is renamed
    // under a container that may run; the journal stays, the next start tries again.
    if (!fellBack) {
      say(deps, `Ganzer Container: die Gruppe wurde nicht angehalten (${end}); der Rückweg wartet auf den nächsten Start`);
      if (why !== null) notUndone(record, name, why.cause, why.by);
      return 'open';
    }
    // Gone between the list and the group: the way back runs directly.
  }

  // Directly: the container is off or not there. Its data is at rest; nothing is started here.
  const result = await undoInterruptedWhole({ ...core, record: tell });
  let keptOff: string[] = [];
  if (result.keepOff.length > 0) {
    keptOff = withDependents(deps, result.keepOff);
    removeListed(deps, keptOff, name);
    await tellLeftOff(deps, tell, keptOff, name, itemId);
  }
  return closeIfLeft(deps, keptOff, name);
}

/**
 * M4 of the review of task 15: the way back at the start ended `open` without having undone anything; ONE error step
 * into the recovery run, whole_restore_changed { open: 1, cause, name, by } (`name` the journal's container, `by` the
 * member in the way; for `docker` the container itself).
 */
function notUndone(record: UndoRecord, name: string | null, cause: 'paused' | 'own' | 'stop' | 'docker', by: string): void {
  const container = name ?? by;
  record.step('error', 'whole_restore_changed', container, { open: 1, cause, name: container, by });
}

/**
 * Docker's list when Docker answers with access ok. M4 of the final review: asked up to WHOLE_UNDO_DOCKER_TRIES times,
 * WHOLE_UNDO_DOCKER_PAUSE_MS apart (through the given sleep); null when it never does, or when the app stops meanwhile.
 * Never throws.
 */
async function dockerList(deps: WholeUndoDeps): Promise<ContainerSummary[] | null> {
  const sleep = deps.group.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      const access = await deps.group.engine.access(deps.signal);
      if (access.state === 'ok') return await deps.group.engine.list(deps.signal);
      say(deps, `Ganzer Container: Docker antwortet nicht (${access.state}), Versuch ${attempt} von ${WHOLE_UNDO_DOCKER_TRIES}`);
    } catch (err) {
      say(deps, `Ganzer Container: Docker antwortet nicht (${errorForLog(err)}), Versuch ${attempt} von ${WHOLE_UNDO_DOCKER_TRIES}`);
    }
    if (attempt >= WHOLE_UNDO_DOCKER_TRIES || deps.signal?.aborted === true) return null;
    await sleep(WHOLE_UNDO_DOCKER_PAUSE_MS, deps.signal);
  }
}

function rankOf(containers: Pick<ContainerStore, 'ranks'>): (id: string) => number {
  const ranks = containers.ranks();
  return (id) => ranks.get(id) ?? Number.MAX_SAFE_INTEGER;
}

/** The entries to keep off and everything that needs them; when „braucht" cannot be read, the entries alone (logged). */
function withDependents(deps: WholeUndoDeps, ids: readonly string[]): string[] {
  const all = new Set(ids);
  try {
    for (const id of ids) for (const dependent of dependentsOf(id, deps.containers)) all.add(dependent);
  } catch (err) {
    say(deps, `Ganzer Container: „braucht" nicht gelesen (${errorForLog(err)}); nur der Container selbst bleibt sicher aus`);
  }
  return [...all];
}

/** I1 of task 14: the entries themselves first, then what needs them (a throw there keeps the whole group off). */
function keepOffInGroup(deps: WholeUndoDeps, held: GroupHeld, ids: readonly string[]): string[] {
  held.keepOff(ids);
  const all = withDependents(deps, ids);
  held.keepOff(all);
  return all;
}

/** Takes the crash-list entries of `ids` (by item id; an entry without one by `name`) from the list, without a start. */
function removeListed(deps: WholeUndoDeps, ids: readonly string[], name: string | null): void {
  const wanted = new Set(ids);
  let entries: StoppedUnit[];
  try {
    entries = deps.stoppedUnits.list();
  } catch (err) {
    say(deps, `Ganzer Container: Absturzliste nicht gelesen (${errorForLog(err)})`);
    return;
  }
  for (const entry of entries) {
    const mine = entry.itemId !== null ? wanted.has(entry.itemId) : name !== null && entry.name === name;
    if (!mine) continue;
    try {
      deps.stoppedUnits.remove('container', entry.unitId);
      say(deps, `Docker: ${entry.name} bleibt nach dem Rückweg aus; nicht gestartet`);
    } catch (err) {
      say(deps, `Ganzer Container: Eintrag von ${entry.name} nicht von der Absturzliste genommen (${errorForLog(err)})`);
    }
  }
}

/**
 * whole_restore_left_off, ONE joined string: the container, and those that need it that are there and not running
 * (a list that cannot be read names all of them).
 */
async function tellLeftOff(
  deps: WholeUndoDeps, tell: (level: StepLevel, code: StepCode, data: Record<string, string | number | string[]>) => void,
  ids: readonly string[], name: string | null, itemId: string,
): Promise<void> {
  const named = ids.flatMap((id) => {
    const ref = deps.items.get(id)?.ref ?? (id === itemId ? name : null);
    return ref === null || ref === undefined ? [] : [{ id, name: ref }];
  });
  let names = named.map((one) => one.name);
  try {
    const listing = await deps.group.engine.list(deps.signal);
    const live = new Set(listing.filter((one) => one.state === 'running' || one.state === 'restarting').map((one) => one.name));
    const there = new Set(listing.map((one) => one.name));
    names = named.filter((one) => one.id === itemId || (there.has(one.name) && !live.has(one.name))).map((one) => one.name);
  } catch {
    // Docker does not answer: all are named.
  }
  tell('error', 'whole_restore_left_off', { names: names.join(', ') });
}

/**
 * M6: the journal is closed once no kept-off entry is left on the crash list (one more try to take those left), else it
 * stays open with a log line. A journal the core closed itself (undone, done) is closed already.
 */
function closeIfLeft(deps: WholeUndoDeps, keptOff: readonly string[], name: string | null): WholeUndoEnd {
  if (deps.settings.get(WHOLE_JOURNAL_KEY) === null) return 'done';
  const journal = readJournal(deps.settings);
  // Still open and not marked lost (a journal the core could not write): the next start tries again.
  if (journal !== null && journal.lost !== true) {
    say(deps, 'Ganzer Container: das Journal ist nach dem Rückweg noch offen; der nächste Start versucht es wieder');
    return 'open';
  }
  const left = (): StoppedUnit[] => {
    const wanted = new Set(keptOff);
    return deps.stoppedUnits.list().filter((entry) => (entry.itemId !== null ? wanted.has(entry.itemId) : name !== null && entry.name === name));
  };
  if (left().length > 0) removeListed(deps, keptOff, name);
  const still = left();
  if (still.length > 0) {
    say(deps, `Ganzer Container: ${still.map((entry) => entry.name).join(', ')} noch auf der Absturzliste; das Journal bleibt offen`);
    return 'open';
  }
  closeJournal(deps.settings);
  return 'done';
}
