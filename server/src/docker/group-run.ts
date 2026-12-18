import type { StepCode, StepLevel } from '../api-types.ts';
import { DOCKER_LIMITS, type DockerLimits } from '../limits.ts';
import type { ContainerStore } from '../store/containers.ts';
import type { StoppedUnit, StoppedUnitStore } from '../store/stopped-units.ts';
import { accessStateOfError, type DockerEngine } from './engine.ts';
import { DockerError, redact, secretsOf, type ContainerRunState, type InspectResult } from './types.ts';

// The group layer (Design 3, steps 1, 3, 4, 6, 7; steps 0, 2, 5 and 8 belong to the caller): it asks Docker, stops a
// group, lets the caller work while it is stopped, and starts it again, whatever happens. The rule „Nichts bleibt
// gestoppt": a container is written to the crash list (its own committed transaction) before `stop` is called; the
// starting stands in a `finally`. An entry leaves the list only on positive knowledge: Docker showed the container
// running, Docker accepted the app's start (204/304, P8), Docker answered that neither the id nor a container of that
// name exists, Docker said the container was off already (a stop answered 304), or Docker refused the start twice
// while the app is not stopping (ED14, P9). Never because a time ran out, never because of an error without an answer,
// never for a failure while the app stops (P10). Who cannot decide leaves the entry and kicks the pass over the list.
// A failed stop is certain only when the app refused it itself before calling Docker (`own`); after any other failure,
// a refusal of Docker included („tried to kill container, but did not receive an exit event"), the container may still
// exit: a 304 at its start then leaves the entry to the watcher of P28, as after a stop without an answer.
//
// Groups (4c, P33): `runGroup` trusts the order of the members it is given (groups.ts computes it: the dependents
// first). It stops in that order and starts in exactly the reverse one; a failed start never holds up the next (P37).
// A group is refused as a whole before any stop when a member is paused or is this app (P35); a member whose path is
// missing drops out of the work only. In a group of more than one, every running member stops as soon as one checked,
// worked, running member needs the stop, else none (P36; an off member's files are at rest). The one wanted exception to „Nichts bleibt gestoppt" is `keepOff`
// (P59): what the work names there leaves the list at the end without a start.
//
// Ownership: a run claims each container of its group (heldByRun) under the container's lock, before it reads the
// list and the container; every sequence „read the entry, look at the container, then start, stop or remove" of a
// run, a watcher (P28) or a pass over the list (recovery.ts) holds the same lock (withUnitLock) and acts only on an
// entry that is still its own.

export interface DockerRunDeps {
  engine: DockerEngine; stoppedUnits: StoppedUnitStore; containers: ContainerStore;
  dataRoot: string; metaRoot: string; templatesDir: string; checkTmpfs: boolean;
  /** Without it: DOCKER_LIMITS. */
  limits?: DockerLimits;
  /** Without it: setTimeout. Ends early (resolves) when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** P9: a pass over the crash list, asked for when Docker did not answer a start. */
  recovery?: { kick(): void };
  log?: (line: string) => void;
  /** The clock of the stop time, of the waits (HEALTH_WAIT_MS, P28) and of start_failed_at; without it: new Date(). */
  now?: () => Date;
  /**
   * I1 of the review of task 15: true for a member that an unfinished whole restore holds (its journal is open: the
   * journal's container and everything that needs it). A group with such a member is refused as a whole, like one with
   * a paused member: nothing stopped, nothing worked, the held member neither taken over nor started, its entry on the
   * crash list untouched; step container_group_refused { cause: 'restore', by }. A throw counts as held. The way back at
   * the start of the app (whole-undo.ts) runs without it.
   */
  held?: (member: { itemId: string; name: string }) => boolean;
}

export interface GroupMember {
  itemId: string; name: string; stopWaitSeconds: number;
  /** true: der Lauf arbeitet an diesem Mitglied (sichert es, holt zurück); false: nur angehalten mit der Gruppe (4c). */
  worked: boolean;
  /** ED16: ohne angehakten Pfad muss es nicht anhalten. */
  needsStop: boolean;
}

export interface PreparedMember extends GroupMember {
  containerId: string; inspect: InspectResult; secrets: string[];
  /** lief vor dem Lauf (running, restarting, oder aus und auf der Absturzliste). */
  wasRunning: boolean;
}

export interface HoldRecord {
  step(level: StepLevel, code: StepCode, itemName: string, data?: Record<string, string | number | null>, detail?: string | null): void;
  phase(phase: 'stopping' | 'starting' | 'waiting_healthy' | null, itemName: string | null): void;
}

/** What the work may ask of the group while it is held. */
export interface GroupHeld {
  /** Schritt 6 (ED33): die angehaltenen Mitglieder, die jetzt laufen, ohne dass die App sie gestartet hat; einmal genannt, beim Start nicht noch einmal gemeldet. */
  startedMeanwhile(): Promise<string[]>;
  /**
   * P59: Diese Einträge (Kennungen in items) verlassen am Ende die Absturzliste, ohne gestartet zu werden, ohne Schritt
   * (den schreibt der Aufrufer, `whole_restore_left_off`). Die einzige gewollte Ausnahme von „Nichts bleibt gestoppt";
   * nur das Zurückspielen eines ganzen Containers (restore-run.ts) ruft es.
   */
  keepOff(itemIds: readonly string[]): void;
}

export interface GroupWork {
  /** Schritt 2 (der Aufrufer prüft Pfade, setzt `needsStop`); false: das Mitglied wird nicht bearbeitet, sein Schritt ist geschrieben. */
  check(member: PreparedMember, signal: AbortSignal): Promise<boolean>;
  /** Schritt 5 (und 6 über held.startedMeanwhile), nur für worked-Mitglieder, solange die Gruppe angehalten ist; darf werfen. */
  work(member: PreparedMember, held: GroupHeld, signal: AbortSignal): Promise<void>;
}

/**
 * done: the group was worked. not_worked: nothing was worked (Docker not ok, nobody left to work, a stop failed); the
 * steps say why. cancelled / interrupted: `signal` (the button) or `stopSignal` (a stop of the app) aborted it; the
 * caller writes the step of the abort, as it does for a folder.
 */
export type GroupEnd = 'done' | 'not_worked' | 'cancelled' | 'interrupted';

/** The default wait: setTimeout, ended early (resolved) by `signal`. */
export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

// --- ownership: claims and locks, within this process ---

// The ids a run (or its watcher) of this process holds, by the token of the run: from the run's first look at the
// container until its start is over, or until its watcher ends.
const heldIds = new Map<string, Set<symbol>>();

/** True while a run of this process (or its watcher) holds the container of this entry (recovery.ts passes it over). */
export function heldByRun(unitId: string): boolean {
  return (heldIds.get(unitId)?.size ?? 0) > 0;
}

function claimFor(token: symbol, ids: Iterable<string>): void {
  for (const id of ids) {
    const owners = heldIds.get(id) ?? new Set<symbol>();
    owners.add(token);
    heldIds.set(id, owners);
  }
}

function unclaimFor(token: symbol, ids: Iterable<string>): void {
  for (const id of ids) {
    const owners = heldIds.get(id);
    if (owners === undefined) continue;
    owners.delete(token);
    if (owners.size === 0) heldIds.delete(id);
  }
}

/** Someone other than `token` holds the id. */
function heldByOther(token: symbol, id: string): boolean {
  const owners = heldIds.get(id);
  return owners !== undefined && [...owners].some((owner) => owner !== token);
}

const lockTails = new Map<string, Promise<void>>();

/**
 * Runs `fn` while holding the lock of every container id and every container name given (one lock per key, taken in
 * a fixed order, first come first served). Every sequence that reads an entry, looks at the container and then starts
 * it, stops it or removes the entry runs inside it. Never nested.
 */
export async function withUnitLock<T>(ids: readonly string[], names: readonly string[], fn: () => Promise<T>): Promise<T> {
  const keys = [...new Set([...ids.map((id) => `id:${id}`), ...names.map((name) => `name:${name}`)])].sort();
  const releases: (() => void)[] = [];
  try {
    for (const key of keys) {
      const previous = lockTails.get(key) ?? Promise.resolve();
      let release: () => void = () => undefined;
      const mine = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => mine);
      lockTails.set(key, tail);
      releases.push(() => {
        release();
        if (lockTails.get(key) === tail) lockTails.delete(key);
      });
      await previous;
    }
    return await fn();
  } finally {
    for (const release of releases.reverse()) release();
  }
}

const OFF: readonly ContainerRunState[] = ['created', 'exited', 'dead'];

/** ED12: created, exited, dead are off. */
export function isOff(state: ContainerRunState): boolean {
  return OFF.includes(state);
}

/** ED12: restarting counts as running. */
function isLive(state: ContainerRunState): boolean {
  return state === 'running' || state === 'restarting';
}

/** Status and kind of a Docker error, never its text (ED20); of any other error its name. */
export function errorForLog(err: unknown): string {
  if (err instanceof DockerError) return `${err.kind}${err.status === null ? '' : ' ' + err.status}`;
  return err instanceof Error ? err.name : typeof err;
}

/** Docker's text of an error, redacted by the values of the environment of the container it is about (ED20); null without them. */
function detailOf(err: unknown, secrets: readonly string[] | null): string | null {
  if (secrets === null) return null;
  return err instanceof DockerError && err.detail !== null ? redact(err.detail, secrets) : null;
}

/** A container the group holds: its entry is written, its start is still to come. */
interface Held {
  member: PreparedMember;
  /** The id the entry was written under (the current one). */
  id: string;
  /** Every id under which the crash list holds it (older entries of a container re-created meanwhile too). */
  entryIds: string[];
  /** The stop call failed other than by the app's own refusal (no answer, its limit, Docker's refusal): Docker may still stop it (P28). */
  uncertain: boolean;
  /** A failed stop was reported for it: a 304 at the start is no news. */
  stopFailed: boolean;
  /** Docker said it was off already: the entry only goes, nothing is started. */
  onlyRemove: boolean;
  /** When the stop was asked for, and the limit of its call. */
  stopBeganMs: number;
  stopLimitMs: number;
  /** When the stop call failed: the stop window of P28 counts from here (a call that ran into its limit gets a whole window). */
  stopFailedMs: number | null;
  /**
   * Etappe 16: the stop began here and this run stopped it (it ran, and is off now): container_downtime counts from it.
   * null for a member it did not stop (off already, kept from the crash list, a failed stop).
   */
  downSinceMs: number | null;
  released: boolean;
}

type StartAnswer = 'started' | 'was_running' | 'gone' | { failed: unknown };

/** What the locked part of a start leaves to do outside the lock. */
type Started = { kind: 'done' } | { kind: 'wait'; id: string; hasCheck: boolean } | { kind: 'watch'; id: string };

/**
 * One group: steps 1, 3, 4, 6 and 7 of Design 3, with step 2 (`work.check`) and step 5 (`work.work`) of the caller.
 * Steps 4 to 7 stand in one try … finally: the start runs whatever is thrown. Rejects with whatever `work.check`,
 * `work.work` or the store (reading the crash list) threw, never before the `finally` has started what was stopped
 * (a throw while reading the list comes before anything is stopped); a throw while `signal` or `stopSignal` is
 * aborted ends as the abort instead.
 */
export async function runGroup(
  deps: DockerRunDeps, runId: string, purpose: 'backup' | 'restore', members: readonly GroupMember[],
  work: GroupWork, record: HoldRecord, signal: AbortSignal, stopSignal: AbortSignal,
): Promise<GroupEnd> {
  return new GroupRun(deps, runId, purpose, record, signal, stopSignal).go(members, work);
}

class GroupRun {
  private readonly deps: DockerRunDeps;
  private readonly runId: string;
  private readonly purpose: 'backup' | 'restore';
  private readonly record: HoldRecord;
  private readonly signal: AbortSignal;
  private readonly stopSignal: AbortSignal;
  private readonly limits: DockerLimits;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => Date;
  /** The token of this run's claims. */
  private readonly token = Symbol('run');
  /** Every id this run claimed; released at the end, but for those its watchers still hold. */
  private readonly claims = new Set<string>();
  private readonly watched = new Set<string>();
  /** By the index of the member in the group: what is started at the end, in reverse order. */
  private readonly held = new Map<number, Held>();
  /** The entries of the crash list this run takes over for a member, as read before the first stop. */
  private readonly listed = new Map<PreparedMember, StoppedUnit[]>();
  /** The members startedMeanwhile() named to the caller, who writes their step (ED33): a 304 at their start is no news. */
  private readonly toldStarted = new Set<string>();
  /** P59: the entries (ids in items) the work asked to leave off; startAll takes them from the list without a start. */
  private readonly keptOff = new Set<string>();

  constructor(
    deps: DockerRunDeps, runId: string, purpose: 'backup' | 'restore', record: HoldRecord, signal: AbortSignal, stopSignal: AbortSignal,
  ) {
    this.deps = deps;
    this.runId = runId;
    this.purpose = purpose;
    this.record = record;
    this.signal = signal;
    this.stopSignal = stopSignal;
    this.limits = deps.limits ?? DOCKER_LIMITS;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? (() => new Date());
  }

  async go(members: readonly GroupMember[], work: GroupWork): Promise<GroupEnd> {
    try {
      return await this.goInside(members, work);
    } finally {
      unclaimFor(this.token, [...this.claims].filter((id) => !this.watched.has(id)));
    }
  }

  private async goInside(members: readonly GroupMember[], work: GroupWork): Promise<GroupEnd> {
    if (this.aborted()) return this.abortedEnd();
    const prepared = await this.prepare(members);
    if (typeof prepared === 'string') return prepared;
    const { group, refused } = prepared;
    let end: GroupEnd = 'done';
    let thrown: { err: unknown } | null = null;
    try {
      // A member that is off and on the crash list was stopped by the app (Design 4): this run takes its entry over
      // (I1) and starts it at the end, whatever happens from here on; it is never stopped (a stop would answer „was
      // off" and take it from the list).
      for (const [index, member] of group.entries()) {
        if (this.listedOff(member)) this.keepListed(index, member);
      }
      end = await this.hold(group, refused, work);
    } catch (err) {
      thrown = { err };
    } finally {
      await this.startAll();
      this.phase(null, null);
    }
    if (this.aborted()) return this.abortedEnd();
    if (thrown !== null) throw thrown.err;
    return end;
  }

  // --- step 1: ask Docker ---

  /**
   * The group as Docker has it now; the end at once when nothing can be worked. Nothing is stopped here. `refused`: a
   * member is paused or is this app (P35, ED11); the group is then not stopped at all, and every other worked member
   * got `container_group_refused`.
   */
  private async prepare(members: readonly GroupMember[]): Promise<{ group: PreparedMember[]; refused: boolean } | GroupEnd> {
    const access = await this.deps.engine.access(this.signal);
    if (this.aborted()) return this.abortedEnd();
    if (access.state !== 'ok') return this.unreachable(members, access.state);
    let listing: Awaited<ReturnType<DockerEngine['list']>>;
    try {
      listing = await this.deps.engine.list(this.signal);
    } catch (err) {
      if (this.aborted()) return this.abortedEnd();
      this.log(`Docker: Liste nicht gelesen (${errorForLog(err)})`);
      return this.unreachable(members, accessStateOfError(err));
    }
    const known = new Set(listing.map((container) => container.id));
    const group: PreparedMember[] = [];
    /** The first member that keeps the whole group from stopping (P35). */
    let refusedBy: { name: string; cause: 'paused' | 'own' | 'restore' } | null = null;
    /** The worked members an unfinished whole restore holds (I1 of the review of task 15): told why, never touched. */
    const heldWorked: GroupMember[] = [];
    for (const member of members) {
      if (this.isHeld(member)) {
        this.log(`Docker: ${member.name} wartet auf den Rückweg eines ganzen Containers; die Gruppe wird nicht angehalten`);
        refusedBy ??= { name: member.name, cause: 'restore' };
        if (member.worked) heldWorked.push(member);
        continue;
      }
      const summary = listing.find((container) => container.name === member.name);
      if (summary === undefined) {
        this.gone(member);
        continue;
      }
      // The claim first, under the container's lock: from here on no pass over the list and no watcher of another
      // run acts on it, and what this run reads is what they left.
      const read = await withUnitLock([summary.id], [member.name], async () => {
        this.claim([summary.id]);
        const entries = this.deps.stoppedUnits.list();
        try {
          return { entries, found: await this.deps.engine.inspect(summary.id, this.signal) };
        } catch (err) {
          return { entries, failed: err };
        }
      });
      if ('failed' in read) {
        if (this.aborted()) return this.abortedEnd();
        this.log(`Docker: Beschreibung von ${member.name} nicht gelesen (${errorForLog(read.failed)})`);
        return this.unreachable(members, accessStateOfError(read.failed));
      }
      const { found } = read;
      // ED12: removing counts as gone.
      if (found === null || found.description.state === 'removing') {
        this.gone(member);
        continue;
      }
      const { description } = found;
      // P35: this app can never be stopped; a group with it is refused as a whole. It gets no step of its own.
      const own = this.deps.engine.ownId();
      if (own !== null && description.id === own) {
        this.log(`Docker: ${member.name} ist diese App und lässt sich nicht anhalten; die Gruppe wird nicht angehalten`);
        refusedBy ??= { name: member.name, cause: 'own' };
        continue;
      }
      this.noteContainerId(member, description.id);
      // Design 2: start_failed_at is cleared as soon as the app sees it running (I2 of the final review).
      if (isLive(description.state)) this.clearStartFailedSeen(member);
      // ED11: paused is not touched; with it the whole group drops out (it could not be stopped as a whole).
      if (description.state === 'paused') {
        this.step('warning', 'container_paused', member.name);
        refusedBy ??= { name: member.name, cause: 'paused' };
        continue;
      }
      // I3: an entry is this container's by its id; by its name or its entry only when Docker no longer has the
      // entry's id (the container was re-created).
      const listed = read.entries.filter(
        (entry) => entry.unitId === description.id
          || (!known.has(entry.unitId) && (entry.itemId === member.itemId || entry.name === member.name)),
      );
      this.claim(listed.map((entry) => entry.unitId));
      const prepared: PreparedMember = {
        ...member, containerId: description.id, inspect: found, secrets: secretsOf(description.env),
        wasRunning: isLive(description.state) || (listed.length > 0 && isOff(description.state)),
      };
      this.listed.set(prepared, listed);
      group.push(prepared);
    }
    if (refusedBy !== null) {
      // Every other worked member learns why it is not backed up (P35): paused a warning, this app an error; an
      // unfinished whole restore an error, the held member itself included.
      const level: StepLevel = refusedBy.cause === 'paused' ? 'warning' : 'error';
      for (const member of [...heldWorked, ...group]) {
        if (member.worked) this.step(level, 'container_group_refused', member.name, { cause: refusedBy.cause, by: refusedBy.name });
      }
    }
    return { group, refused: refusedBy !== null };
  }

  /** I1 of the review of task 15: the member is held by an unfinished whole restore; a throw counts as held. */
  private isHeld(member: GroupMember): boolean {
    if (this.deps.held === undefined) return false;
    try {
      return this.deps.held({ itemId: member.itemId, name: member.name });
    } catch (err) {
      this.log(`Docker: Journal eines ganzen Containers nicht gelesen (${errorForLog(err)}); ${member.name} gilt als gehalten`);
      return true;
    }
  }

  private gone(member: GroupMember): void {
    if (member.worked) this.step('error', 'container_gone', member.name);
    else this.log(`Docker: ${member.name} gibt es nicht mehr; die Gruppe läuft ohne ihn`);
  }

  /** docker_unreachable for each worked member; nothing is stopped. */
  private unreachable(members: readonly GroupMember[], access: string): GroupEnd {
    for (const member of members) {
      if (member.worked) this.step('error', 'docker_unreachable', member.name, { access });
    }
    return 'not_worked';
  }

  private noteContainerId(member: GroupMember, containerId: string): void {
    try {
      this.deps.containers.setLastContainerId(member.itemId, containerId);
    } catch (err) {
      this.log(`Docker: Kennung von ${member.name} nicht vermerkt (${errorForLog(err)})`);
    }
  }

  private listedOff(member: PreparedMember): boolean {
    return (this.listed.get(member)?.length ?? 0) > 0 && isOff(member.inspect.description.state);
  }

  /** An off member on the crash list: its entry rewritten with this run's id (I1), started at the end. */
  private keepListed(index: number, member: PreparedMember): void {
    const held = this.holdOf(member, this.listed.get(member) ?? []);
    try {
      this.deps.stoppedUnits.add(this.entryOf(member));
    } catch (err) {
      // Its older entries keep it on the list all the same.
      this.log(`Docker: Absturzliste für ${member.name} nicht geschrieben (${errorForLog(err)})`);
    }
    this.held.set(index, held);
  }

  private holdOf(member: PreparedMember, listed: readonly StoppedUnit[]): Held {
    const entryIds = [...new Set([member.containerId, ...listed.map((entry) => entry.unitId)])];
    this.claim(entryIds);
    return {
      member, id: member.containerId, entryIds, uncertain: false, stopFailed: false, onlyRemove: false,
      stopBeganMs: this.now().getTime(), stopLimitMs: member.stopWaitSeconds * 1000 + this.limits.stopGraceMs, stopFailedMs: null,
      downSinceMs: null, released: false,
    };
  }

  private entryOf(member: PreparedMember): Omit<StoppedUnit, 'stoppedAt'> {
    return { kind: 'container', unitId: member.containerId, name: member.name, itemId: member.itemId, runId: this.runId, purpose: this.purpose };
  }

  // --- steps 2 to 6 ---

  /** Check, stop, work. Returns early (the finally of `goInside` starts what is held) on an abort or a failed stop. */
  private async hold(group: PreparedMember[], refused: boolean, work: GroupWork): Promise<GroupEnd> {
    if (refused) return 'not_worked';
    const checked = new Set<PreparedMember>();
    for (const member of group) {
      if (!member.worked) continue;
      if (await work.check(member, this.signal)) checked.add(member);
      if (this.aborted()) return this.abortedEnd();
    }
    // ED18: nobody left with something to back up: nothing is stopped.
    if (checked.size === 0) return 'not_worked';
    // P36: in a group of more than one, every running member stops as soon as one checked, worked member that runs
    // needs the stop (a ticked path), else none; a group of one keeps the rule of 4a (ED16). An off member's files are
    // at rest: it needs no stop of its neighbours (ruling of the controller on task 4).
    const groupStops = group.some((member) => checked.has(member) && member.worked && member.needsStop && member.wasRunning);
    const mustStop = (member: PreparedMember) => (group.length > 1
      ? member.wasRunning && groupStops
      : member.wasRunning && (member.needsStop || !member.worked));
    for (const [index, member] of group.entries()) {
      if (this.held.has(index)) continue;
      if (!mustStop(member)) {
        if (checked.has(member) && !member.wasRunning) this.step('info', 'container_was_off', member.name);
        continue;
      }
      // A cancel or a stop of the app that came during the stop before: nothing more is stopped.
      if (this.aborted()) return this.abortedEnd();
      // ED10: one member that cannot be stopped: the group is not worked, what is stopped starts at once.
      if (!(await this.stopOne(index, member, group.length > 1, checked.has(member)))) return 'not_worked';
    }
    if (this.aborted()) return this.abortedEnd();
    this.phase(null, null);
    const held: GroupHeld = {
      startedMeanwhile: () => this.startedMeanwhile(),
      keepOff: (itemIds) => {
        for (const itemId of itemIds) this.keptOff.add(itemId);
      },
    };
    for (const member of group) {
      if (!checked.has(member)) continue;
      if (this.aborted()) return this.abortedEnd();
      await work.work(member, held, this.signal);
    }
    return 'done';
  }

  /** Step 4 for one container, under its lock: the entry, then the stop, then the state read again. False: not stopped. */
  private stopOne(index: number, member: PreparedMember, inGroup: boolean, backedUp: boolean): Promise<boolean> {
    return withUnitLock([member.containerId], [member.name], async () => {
      this.phase('stopping', member.name);
      const held = this.holdOf(member, this.listed.get(member) ?? []);
      try {
        this.deps.stoppedUnits.add(this.entryOf(member));
      } catch (err) {
        // Without its entry it is never stopped.
        this.log(`Docker: Absturzliste für ${member.name} nicht geschrieben (${errorForLog(err)}); nicht angehalten`);
        this.stopFailed(member, inGroup, null);
        return false;
      }
      this.held.set(index, held);
      const wait = member.stopWaitSeconds;
      held.stopBeganMs = this.now().getTime();
      let answer: 'stopped' | 'was_off' | 'gone';
      try {
        // Never aborted: Docker stops it anyway; the answer is awaited (Design 3 „Abbrechen").
        answer = await this.deps.engine.stop(held.id, wait, { secrets: member.secrets, timeoutMs: held.stopLimitMs });
      } catch (err) {
        // Only the app's own refusal before Docker is called (`own`) is certain: it runs as it ran. Anything else, a
        // refusal of Docker included (a 500 may come after a kill whose exit Docker has not seen yet), may still stop it.
        held.uncertain = !(err instanceof DockerError && err.kind === 'own');
        held.stopFailed = true;
        held.stopFailedMs = this.now().getTime();
        this.log(`Docker: ${member.name} nicht angehalten (${errorForLog(err)})`);
        this.stopFailed(member, inGroup, err);
        return false;
      }
      const tookMs = this.now().getTime() - held.stopBeganMs;
      if (answer === 'was_off') {
        // Off meanwhile (Docker said so): it counts as „war aus", stays off, and leaves the list.
        held.onlyRemove = true;
        if (this.removeEntries(held)) {
          this.held.delete(index);
          this.release(held);
        }
        if (backedUp) this.step('info', 'container_was_off', member.name);
        return true;
      }
      if (answer === 'gone') {
        held.stopFailed = true;
        this.stopFailed(member, inGroup, null);
        return false;
      }
      let after: InspectResult | null;
      try {
        after = await this.deps.engine.inspect(held.id);
      } catch (err) {
        held.stopFailed = true;
        this.log(`Docker: Zustand von ${member.name} nach dem Anhalten nicht gelesen (${errorForLog(err)})`);
        this.stopFailed(member, inGroup, err);
        return false;
      }
      if (after === null || !isOff(after.description.state)) {
        held.stopFailed = true;
        this.stopFailed(member, inGroup, null);
        return false;
      }
      if (tookMs > wait * 1000) this.step('info', 'container_killed', member.name, { seconds: wait });
      else this.step('info', 'container_stopped', member.name, { seconds: Math.round(tookMs / 1000) });
      held.downSinceMs = held.stopBeganMs;
      return true;
    });
  }

  private stopFailed(member: PreparedMember, inGroup: boolean, err: unknown): void {
    this.step('error', 'container_stop_failed', member.name, { group: inGroup ? 1 : 0 }, detailOf(err, member.secrets));
  }

  /**
   * Step 6 (ED33): the members the app stopped that run now, though the app did not start them. One list, no inspect.
   * Each member is named once per run (M5 of the final review): one named before is not named again after the next target.
   */
  private async startedMeanwhile(): Promise<string[]> {
    const stopped = new Map<string, string>();
    for (const held of this.held.values()) if (!held.onlyRemove) stopped.set(held.id, held.member.name);
    if (stopped.size === 0) return [];
    try {
      const listing = await this.deps.engine.list(this.signal);
      const names = listing
        .filter((container) => stopped.has(container.id) && isLive(container.state))
        .map((container) => stopped.get(container.id)!)
        .filter((name) => !this.toldStarted.has(name));
      for (const name of names) this.toldStarted.add(name);
      return names;
    } catch (err) {
      this.log(`Docker: Liste nach dem Backup nicht gelesen (${errorForLog(err)})`);
      return [];
    }
  }

  // --- step 7: start ---

  /**
   * Every held container, in reverse order (4c: the needed first); a failed start does not hold up the next (P37). What
   * the work named in keepOff only leaves the list (P59). Never throws.
   */
  private async startAll(): Promise<void> {
    const order = [...this.held.entries()].sort((a, b) => b[0] - a[0]).map(([, held]) => held);
    this.held.clear();
    for (const held of order) {
      try {
        await this.startOne(held);
      } catch (err) {
        this.release(held);
        this.log(`Docker: Start von ${held.member.name} unerwartet beendet (${errorForLog(err)})`);
      }
    }
  }

  private async startOne(held: Held): Promise<void> {
    const { member } = held;
    let watching = false;
    try {
      if (held.onlyRemove) {
        await withUnitLock([held.id], [member.name], async () => void this.removeEntries(held));
        return;
      }
      if (this.keptOff.has(member.itemId)) {
        // P59: its data is not whole; it stays off and leaves the list. The caller writes the step.
        await withUnitLock([held.id], [member.name], async () => void this.removeEntries(held));
        this.log(`Docker: ${member.name} bleibt auf Wunsch des Laufs aus; nicht gestartet`);
        return;
      }
      // A cancel before this start: the usual waiting (ED13); a cancel during the waiting ends it.
      const cancelEndsWait = !this.signal.aborted;
      this.phase('starting', member.name);
      // Etappe 16: container_started tells how long starting and waiting took, from here.
      const startBeganMs = this.now().getTime();
      const started = await withUnitLock([held.id], [member.name], () => this.startLocked(held));
      if (started.kind === 'watch') {
        // P28: its stop ended without an answer and it runs: Docker may still stop it. The entry stays; a watcher looks on.
        watching = true;
        for (const id of held.entryIds) this.watched.add(id);
        void this.watch(held, started.id);
        return;
      }
      if (started.kind === 'wait') await this.waitAfterStart(held, startBeganMs, started.id, started.hasCheck, cancelEndsWait);
    } finally {
      if (!watching) this.release(held);
    }
  }

  /** The start of one held container, under its lock. The app's stop is read anew at every decision (P10). */
  private async startLocked(held: Held): Promise<Started> {
    const { member } = held;
    let id = held.id;
    let secrets: string[] | null = member.secrets;
    let hasCheck = member.inspect.description.hasHealthcheck;
    let answer = await this.tryStart(member.name, id, secrets);
    if (answer === 'gone') {
      // ED34: the id is gone; a container of the same name is the one to start.
      const other = await this.sameName(member.name, id);
      if (other === null) {
        // Docker answered: neither the id nor a container of this name.
        this.step('error', 'container_gone_before_start', member.name);
        this.removeEntries(held);
        return { kind: 'done' };
      }
      if (typeof other === 'object') {
        answer = other;
      } else {
        this.step('info', 'container_recreated', member.name);
        id = other;
        // I4: Docker's text of its start is redacted with the values of this container; unread, it carries none.
        const read = await this.inspectQuietly(id);
        secrets = read ? secretsOf(read.description.env) : null;
        hasCheck = read?.description.hasHealthcheck ?? false;
        answer = await this.tryStart(member.name, id, secrets);
        if (answer === 'gone') {
          // Gone between the list and the start: the next pass over the list looks again.
          this.startFailed(held, null, null);
          return { kind: 'done' };
        }
      }
    }
    if (typeof answer === 'object') {
      this.startFailed(held, answer.failed, secrets);
      return { kind: 'done' };
    }
    if (answer === 'was_running' && held.uncertain) return { kind: 'watch', id };
    // P8: 204 or 304 is a start Docker accepted; only now does the entry go.
    this.removeEntries(held);
    this.clearStartFailed(member);
    if (answer === 'was_running') {
      // Running though the app stopped it and no failure of its stop was told: someone started it (M6). Told once: not
      // again when the caller learned it through startedMeanwhile() and wrote the step itself.
      if (!held.stopFailed && !this.toldStarted.has(member.name)) this.step('warning', 'container_started_meanwhile', member.name);
      return { kind: 'done' };
    }
    return { kind: 'wait', id, hasCheck };
  }

  /** One start; after a failure, once more after START_RETRY_MS. Never a second try once the app stops (P10). */
  private async tryStart(name: string, id: string, secrets: readonly string[] | null): Promise<StartAnswer> {
    const options = { secrets: secrets ?? [], timeoutMs: this.limits.startMs };
    try {
      return await this.deps.engine.start(id, options);
    } catch (first) {
      this.log(`Docker: ${name} nicht gestartet (${errorForLog(first)})`);
      if (this.stopSignal.aborted) return { failed: first };
      await this.sleep(this.limits.startRetryMs, this.stopSignal);
      if (this.stopSignal.aborted) return { failed: first };
      try {
        return await this.deps.engine.start(id, options);
      } catch (second) {
        this.log(`Docker: ${name} auch im zweiten Versuch nicht gestartet (${errorForLog(second)})`);
        return { failed: second };
      }
    }
  }

  /** The id of another container of this name; null: Docker has none; a failure when Docker did not answer. */
  private async sameName(name: string, oldId: string): Promise<string | null | { failed: unknown }> {
    try {
      const listing = await this.deps.engine.list();
      return listing.find((container) => container.name === name && container.id !== oldId && container.state !== 'removing')?.id ?? null;
    } catch (err) {
      this.log(`Docker: Liste beim Starten von ${name} nicht gelesen (${errorForLog(err)})`);
      return { failed: err };
    }
  }

  /**
   * container_start_failed. While the app stops (read now, P10): the entry stays for the start of the app, nothing
   * more. Otherwise start_failed_at (ED14, P9); the entry goes only when Docker answered no (refused); without an
   * answer it stays and the pass over the list is kicked.
   */
  private startFailed(held: Held, err: unknown, secrets: readonly string[] | null): void {
    const { member } = held;
    this.step('error', 'container_start_failed', member.name, {}, detailOf(err, secrets));
    if (this.stopSignal.aborted) {
      this.log(`Docker: ${member.name} bleibt auf der Absturzliste für den nächsten Start der App`);
      return;
    }
    try {
      this.deps.containers.markStartFailed(member.itemId, this.now().toISOString());
    } catch (markErr) {
      this.log(`Docker: Startfehler von ${member.name} nicht vermerkt (${errorForLog(markErr)})`);
    }
    if (err instanceof DockerError && err.kind === 'refused') {
      this.removeEntries(held);
      return;
    }
    this.release(held);
    this.kick();
  }

  /**
   * After a start: until „gesund" (P11: unhealthy ends it at once), for at most HEALTH_WAIT_MS of time (now), else
   * START_SETTLE_MS. Never after a stop of the app (P10).
   */
  private async waitAfterStart(
    held: Held, startBeganMs: number, id: string, hasCheck: boolean, cancelEndsWait: boolean,
  ): Promise<void> {
    const { member } = held;
    const started = (healthy: 0 | 1): void => this.started(held, startBeganMs, healthy);
    if (this.stopSignal.aborted) {
      started(0);
      return;
    }
    const waitSignal = cancelEndsWait ? AbortSignal.any([this.signal, this.stopSignal]) : this.stopSignal;
    if (!hasCheck) {
      await this.sleep(this.limits.startSettleMs, waitSignal);
      started(0);
      return;
    }
    this.phase('waiting_healthy', member.name);
    const deadline = this.now().getTime() + this.limits.healthWaitMs;
    // Only a guard against a clock that does not move or jumps back; the time decides.
    const maxLooks = 2 * Math.ceil(this.limits.healthWaitMs / Math.max(1, this.limits.healthPollMs)) + 10;
    for (let looks = 1; ; looks++) {
      const found = await this.inspectQuietly(id);
      const health = found === undefined ? undefined : found?.description.health ?? null;
      if (health === 'healthy') {
        started(1);
        return;
      }
      if (health === null) {
        // Gone right after its start: nothing to wait for.
        started(0);
        return;
      }
      const left = deadline - this.now().getTime();
      if (health === 'unhealthy' || left <= 0 || looks >= maxLooks) {
        this.step('warning', 'container_not_healthy', member.name);
        // It runs again, only not „gesund": how long it was down belongs here too.
        this.downtime(held, this.now().getTime());
        return;
      }
      if (!waitSignal.aborted) await this.sleep(Math.min(this.limits.healthPollMs, left), waitSignal);
      if (waitSignal.aborted) {
        started(0);
        return;
      }
    }
  }

  /**
   * container_started with how long starting and waiting took (Etappe 16), and then, for a container this run stopped,
   * container_downtime: from the begin of its stop until now.
   */
  private started(held: Held, startBeganMs: number, healthy: 0 | 1): void {
    const nowMs = this.now().getTime();
    this.step('info', 'container_started', held.member.name, { healthy, seconds: Math.round((nowMs - startBeganMs) / 1000) });
    this.downtime(held, nowMs);
  }

  /** container_downtime for a container this run stopped: from the begin of its stop until `nowMs`. */
  private downtime(held: Held, nowMs: number): void {
    if (held.downSinceMs === null) return;
    this.step('info', 'container_downtime', held.member.name, { seconds: Math.round((nowMs - held.downSinceMs) / 1000) });
  }

  /** undefined: Docker did not answer. */
  private async inspectQuietly(id: string): Promise<InspectResult | null | undefined> {
    try {
      return await this.deps.engine.inspect(id);
    } catch (err) {
      this.log(`Docker: Zustand von ${id.slice(0, 12)} nicht gelesen (${errorForLog(err)})`);
      return undefined;
    }
  }

  /**
   * P28: a stop without a sure answer, and the container still ran at the start. The entry stays. Every
   * HEALTH_POLL_MS, under the container's lock and only while the entry is still this run's and no other run holds the
   * container, the watcher looks: off → its start; accepted → entry removed. Running, seen after the stop window (wait
   * + DOCKER_STOP_GRACE_MS since the stop call failed, I1 of the final review: a call that ran into its limit would
   * otherwise leave no window at all) → entry removed. Neither id nor name → entry removed. Without
   * such knowledge after one more stop window (or when its start fails): the entry stays and the pass over the list is
   * kicked. Never throws, writes no step (the run may have ended), only log lines.
   */
  private async watch(held: Held, id: string): Promise<void> {
    const { member } = held;
    const windowEnd = (held.stopFailedMs ?? held.stopBeganMs) + held.stopLimitMs;
    const deadline = windowEnd + held.stopLimitMs;
    // Only a guard against a clock that does not move; the time decides.
    const maxLooks = 4 * Math.ceil((2 * held.stopLimitMs) / this.limits.healthPollMs) + 10;
    this.log(`Docker: ${member.name} lief nach einem Anhalten ohne Antwort weiter; die App sieht weiter nach`);
    let handOver = true;
    try {
      for (let looks = 0; looks < maxLooks && this.now().getTime() < deadline; looks++) {
        await this.sleep(this.limits.healthPollMs);
        const verdict = await withUnitLock([id], [member.name], () => this.look(held, id, windowEnd));
        if (verdict === 'not_ours') {
          handOver = false;
          this.log(`Docker: ${member.name} gehört jetzt einem anderen Lauf; die App sieht hier nicht mehr nach`);
          return;
        }
        if (verdict === 'done') {
          handOver = false;
          return;
        }
        if (verdict === 'hand_over') return;
      }
      this.log(`Docker: über ${member.name} weiß die App nichts Sicheres; der Eintrag bleibt auf der Absturzliste`);
    } catch (err) {
      this.log(`Docker: Nachsehen bei ${member.name} unerwartet beendet (${errorForLog(err)})`);
    } finally {
      for (const entryId of held.entryIds) this.watched.delete(entryId);
      this.release(held);
      if (handOver) this.kick();
    }
  }

  /** One look of the watcher, under the lock. */
  private async look(held: Held, id: string, windowEnd: number): Promise<'not_ours' | 'done' | 'hand_over' | 'unknown'> {
    const { member } = held;
    const owned = this.ownsEntry(id);
    if (owned !== 'yes') return owned === 'no' ? 'not_ours' : 'unknown';
    let found: InspectResult | null;
    try {
      found = await this.deps.engine.inspect(id);
    } catch (err) {
      this.log(`Docker: Zustand von ${member.name} nicht gelesen (${errorForLog(err)})`);
      return 'unknown';
    }
    if (found === null) {
      // Gone by its id: the entry goes only when Docker has no container of its name either.
      const other = await this.sameName(member.name, id);
      if (other === null) {
        this.removeEntries(held);
        return 'done';
      }
      return typeof other === 'object' ? 'unknown' : 'hand_over';
    }
    const { state } = found.description;
    if (isOff(state)) {
      if (this.ownsEntry(id) !== 'yes') return 'unknown';
      try {
        await this.deps.engine.start(id, { secrets: secretsOf(found.description.env), timeoutMs: this.limits.startMs });
      } catch (err) {
        this.log(`Docker: ${member.name} nach spätem Anhalten nicht gestartet (${errorForLog(err)})`);
        return 'hand_over';
      }
      this.removeEntries(held);
      this.clearStartFailed(member);
      this.log(`Docker: ${member.name} hielt nach Ablauf der Grenze doch noch an; die App hat ihn wieder gestartet`);
      return 'done';
    }
    if (isLive(state) && this.now().getTime() >= windowEnd) {
      // Seen running after the whole stop window: Docker no longer stops it.
      this.removeEntries(held);
      this.log(`Docker: ${member.name} läuft weiter; die App sieht nicht mehr nach`);
      return 'done';
    }
    return 'unknown';
  }

  /** The entry under `id` is still this run's, and no other run holds the container; unknown when the store cannot tell. */
  private ownsEntry(id: string): 'yes' | 'no' | 'unknown' {
    if (heldByOther(this.token, id)) return 'no';
    try {
      return this.deps.stoppedUnits.list().some((entry) => entry.unitId === id && entry.runId === this.runId) ? 'yes' : 'no';
    } catch {
      return 'unknown';
    }
  }

  // --- small parts ---

  private claim(ids: readonly string[]): void {
    for (const id of ids) this.claims.add(id);
    claimFor(this.token, ids);
  }

  /**
   * Removes the entries of a held container that are still this run's: written by it, or taken over by it (an older
   * entry, one of a container re-created meanwhile) and held by no other run. True when nothing is left; a failure is
   * logged and leaves the entry.
   */
  private removeEntries(held: Held): boolean {
    try {
      const mine = this.deps.stoppedUnits.list().filter(
        (entry) => held.entryIds.includes(entry.unitId) && (entry.runId === this.runId || !heldByOther(this.token, entry.unitId)),
      );
      for (const entry of mine) this.deps.stoppedUnits.remove('container', entry.unitId);
      return true;
    } catch (err) {
      this.log(`Docker: Eintrag von ${held.member.name} nicht aus der Absturzliste entfernt (${errorForLog(err)})`);
      return false;
    }
  }

  private clearStartFailed(member: GroupMember): void {
    try {
      this.deps.containers.markStartFailed(member.itemId, null);
    } catch (err) {
      this.log(`Docker: Startfehler von ${member.name} nicht zurückgesetzt (${errorForLog(err)})`);
    }
  }

  /** clearStartFailed, written only when the field is set. */
  private clearStartFailedSeen(member: GroupMember): void {
    try {
      if ((this.deps.containers.settings(member.itemId)?.startFailedAt ?? null) === null) return;
    } catch {
      // Unread: cleared all the same.
    }
    this.clearStartFailed(member);
  }

  private release(held: Held): void {
    if (held.released) return;
    held.released = true;
    unclaimFor(this.token, held.entryIds);
  }

  private kick(): void {
    try {
      this.deps.recovery?.kick();
    } catch (err) {
      this.log(`Docker: Wiederanlauf nicht angestoßen (${errorForLog(err)})`);
    }
  }

  private aborted(): boolean {
    return this.signal.aborted || this.stopSignal.aborted;
  }

  private abortedEnd(): 'cancelled' | 'interrupted' {
    return this.stopSignal.aborted ? 'interrupted' : 'cancelled';
  }

  /** Never throws: a step that cannot be written (after a stop of the app the database may be closed) is logged. */
  private step(level: StepLevel, code: StepCode, itemName: string, data: Record<string, string | number | null> = {}, detail: string | null = null): void {
    try {
      this.record.step(level, code, itemName, data, detail);
    } catch (err) {
      this.log(`Docker: Schritt ${code} nicht geschrieben (${errorForLog(err)})`);
    }
  }

  private phase(phase: 'stopping' | 'starting' | 'waiting_healthy' | null, itemName: string | null): void {
    try {
      this.record.phase(phase, itemName);
    } catch {
      // Only the live display misses it.
    }
  }

  private log(line: string): void {
    try {
      this.deps.log?.(line);
    } catch {
      // Nothing is left to tell.
    }
  }
}
