import type { StepCode, StepLevel } from '../api-types.ts';
import { DOCKER_LIMITS, STOP_WAIT_MAX_S, type DockerLimits } from '../limits.ts';
import type { RunEvents } from '../runs/events.ts';
import type { ContainerStore } from '../store/containers.ts';
import type { RunStore } from '../store/runs.ts';
import type { StoppedUnit, StoppedUnitStore } from '../store/stopped-units.ts';
import type { DockerEngine } from './engine.ts';
import { defaultSleep, errorForLog, heldByRun, isOff, withUnitLock } from './group-run.ts';
import { componentOf, startOrder, type NeedsSource } from './groups.ts';
import { DockerError, redact, secretsOf, type ContainerSummary, type InspectResult } from './types.ts';

// The pass over the crash list (Design 4, ED15): at the start of the app, before the scheduler, and again whenever
// Docker did not answer, every RECOVERY_RETRY_MS. Each entry: the container by its id, else by its name. Running: the
// entry goes. Off: started (START_SETTLE_MS between two starts, no waiting for „gesund"), the entry goes. Gone: the
// entry goes. Docker does not answer: every entry stays. A run of the kind `recovery` is written only when it has a
// step (P25). An entry a run of this process holds right now is passed over (group-run.ts heldByRun); each entry is
// read again, looked at and acted on under the lock of its container (group-run.ts withUnitLock), so that no run takes
// the container between the look and the start. A crash list that cannot be read is no finished pass (M8).
//
// Running proves something only after the stop window (C1 of the final review): Docker goes on with a stop it accepted
// after the app has gone, so right after a restart of the app a container may still run while Docker waits for it. A
// container that is not off counts as surely running only once now ≥ window end, the window being 2 × (stop wait of its
// item + DOCKER_STOP_GRACE_MS, STOP_WAIT_MAX_S without the item) from `stoppedAt` (from the first look of this process
// when `stoppedAt` lies in the future or cannot be read). Before that the entry stays and the pass ends `waiting`: the
// loop looks again after RECOVERY_RETRY_MS, without telling „Docker antwortet nicht". The same for every other entry a
// pass keeps without an answer that decides it (Docker refused the look, gone between the look and the start). A
// container found off is started at once, whatever the window.
//
// The order of a pass (Design 4 „zuerst die Gebrauchten", P39): the entries whose entry in items is there come in the
// start order of groups.ts over all of them (the needed first; the needs count through containers that are not on the
// list as well), then the entries without one (none written, or removed since) in the reverse order of stopping. Only
// the order changes: each entry is still decided on its own, so one in its stop window, one refused or one that does
// not start holds back none of the others (P37).

export interface RecoveryDeps {
  engine: DockerEngine; stoppedUnits: StoppedUnitStore;
  /**
   * needs, neededBy and ranks give the order „zuerst die Gebrauchten" (P39); without them (or when they cannot be read)
   * every entry comes in the reverse order of stopping, as before 4c. main.ts passes the whole ContainerStore.
   */
  containers: Pick<ContainerStore, 'markStartFailed' | 'settings'> & Partial<Pick<ContainerStore, 'needs' | 'neededBy' | 'ranks'>>;
  runs: RunStore; events: RunEvents; limits?: DockerLimits;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; log: (line: string) => void;
  /** The clock of start_failed_at; without it: new Date(). */
  now?: () => Date;
  /**
   * An entry this pass must leave alone (4d): the container of an open journal of a whole restore and every one that
   * needs it, while the way back at the start has not ended (main.ts, docker/whole-undo.ts journalHold). It stays on the
   * list, untouched; the caller kicks a pass once the journal is closed. A throw counts as true.
   */
  skip?: (entry: StoppedUnit) => boolean;
}

/**
 * Ein Durchgang über die Absturzliste; 'docker_unreachable': Einträge bleiben; 'waiting': Docker antwortet, aber ein
 * Eintrag bleibt ohne Entscheid (im Anhaltefenster, oder Docker lehnte den Blick ab): nächster Durchgang nach
 * RECOVERY_RETRY_MS. Lauf recovery nur mit ≥ 1 Schritt (P25).
 */
export async function recoverStopped(deps: RecoveryDeps, signal: AbortSignal): Promise<'done' | 'waiting' | 'docker_unreachable'> {
  const limits = deps.limits ?? DOCKER_LIMITS;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => new Date());
  const log = (line: string) => {
    try {
      deps.log(line);
    } catch {
      // Nothing is left to tell.
    }
  };
  let entries: StoppedUnit[];
  try {
    entries = deps.stoppedUnits.list();
  } catch (err) {
    // Not done (M8): the rhythm of the caller tries again.
    log(`Absturzliste nicht gelesen (${errorForLog(err)})`);
    return 'docker_unreachable';
  }
  if (entries.length === 0) return 'done';
  try {
    // Does Docker answer at all? What it lists here decides nothing: each entry is looked at under its lock.
    await deps.engine.list(signal);
  } catch {
    // The caller tells it once.
    return 'docker_unreachable';
  }
  const record = new RecoveryRecord(deps, log);
  let outcome: 'done' | 'waiting' | 'docker_unreachable' = 'done';
  try {
    // The needed first (Design 4, P39); the entries without an entry in items last.
    const order = orderOf(deps, entries, log);
    for (const [index, entry] of order.entries()) {
      if (signal.aborted) break;
      const result = await withUnitLock([entry.unitId], [entry.name], () => recoverOne(deps, limits, now, entry, record, log, signal));
      if (result === 'stop') break;
      if (result === 'unreachable') {
        outcome = 'docker_unreachable';
        break;
      }
      if (result === 'later') outcome = 'waiting';
      // START_SETTLE_MS between two starts, no waiting for „gesund", none after the last (outside the lock).
      if (result === 'started' && index < order.length - 1) {
        await sleep(limits.startSettleMs, signal);
      }
    }
  } finally {
    record.finish();
  }
  return outcome;
}

/**
 * The order of a pass (P39): the entries with an entry in items in the start order of groups.ts, computed over
 * everything connected to them by „braucht" and then cut down to them (so a needed one reached through a container
 * that is not on the list still comes first); several entries of one item in the reverse order of stopping. Then the
 * entries without an entry in items (itemId null, or the entry removed since: not among the ranks) in the reverse
 * order of stopping. Without needs, neededBy and ranks, or when they cannot be read: all in the reverse order of
 * stopping (as before 4c).
 */
function orderOf(deps: RecoveryDeps, entries: readonly StoppedUnit[], log: (line: string) => void): StoppedUnit[] {
  const reversed = [...entries].reverse();
  const store = deps.containers;
  if (store.needs === undefined || store.neededBy === undefined || store.ranks === undefined) return reversed;
  const source: NeedsSource = { needs: store.needs.bind(store), neededBy: store.neededBy.bind(store) };
  try {
    const ranks = store.ranks();
    const byItem = new Map<string, StoppedUnit[]>();
    const without: StoppedUnit[] = [];
    for (const entry of reversed) {
      if (entry.itemId === null || !ranks.has(entry.itemId)) {
        without.push(entry);
        continue;
      }
      const list = byItem.get(entry.itemId);
      if (list === undefined) byItem.set(entry.itemId, [entry]);
      else list.push(entry);
    }
    if (byItem.size === 0) return reversed;
    const rank = (id: string) => ranks.get(id) ?? Infinity;
    const ids = startOrder(componentOf([...byItem.keys()], source), source, rank).filter((id) => byItem.has(id));
    return [...ids.flatMap((id) => byItem.get(id)!), ...without];
  } catch (err) {
    log(`Absturzliste: „braucht“ nicht gelesen, Start in umgekehrter Reihenfolge des Anhaltens (${errorForLog(err)})`);
    return reversed;
  }
}

/**
 * One entry, under the lock of its id and its name: read again, and acted on only while it is on the list and no run
 * of this process holds the container (I2). The container by its id; by its name only when Docker no longer has the id.
 */
async function recoverOne(
  deps: RecoveryDeps, limits: DockerLimits, now: () => Date, listed: StoppedUnit, record: RecoveryRecord,
  log: (line: string) => void, signal: AbortSignal,
): Promise<'started' | 'next' | 'later' | 'stop' | 'unreachable'> {
  let entry: StoppedUnit | undefined;
  try {
    entry = deps.stoppedUnits.list().find((unit) => unit.kind === listed.kind && unit.unitId === listed.unitId);
  } catch (err) {
    log(`Absturzliste nicht gelesen (${errorForLog(err)})`);
    return 'unreachable';
  }
  // Gone meanwhile (a run started it), or a run of this process has it stopped right now or watches it (P28; the
  // loop looks again while a run holds an entry).
  if (entry === undefined || heldByRun(entry.unitId)) return 'next';
  const look = lookOf(deps, entry, now().getTime());
  if (skipped(deps, entry)) {
    if (!look.skipTold) {
      look.skipTold = true;
      log(`Absturzliste: ${entry.name} bleibt aus, solange der Rückweg eines ganzen Containers offen ist`);
    }
    return 'next';
  }
  const failed = (err: unknown): 'later' | 'stop' | 'unreachable' => {
    if (signal.aborted) return 'stop';
    // Docker answered, but not about this container: the entry stays, the next pass looks again (Minor 1).
    if (err instanceof DockerError && err.kind === 'refused') return 'later';
    log(`Absturzliste: ${entry.name} nicht gelesen (${errorForLog(err)})`);
    return 'unreachable';
  };
  let found: InspectResult | null;
  try {
    found = await deps.engine.inspect(entry.unitId, signal);
  } catch (err) {
    return failed(err);
  }
  if (found === null) {
    // Its id is gone: a container of its name is the one now (re-created).
    let other: ContainerSummary | undefined;
    try {
      other = (await deps.engine.list(signal)).find((container) => container.name === entry.name && container.state !== 'removing');
    } catch (err) {
      return failed(err);
    }
    if (other === undefined) {
      // Docker answered: neither its id nor its name.
      remove(deps, entry, log);
      log(`Absturzliste: ${entry.name} gibt es nicht mehr; Eintrag entfernt`);
      return 'next';
    }
    if (heldByRun(other.id)) return 'later';
    try {
      found = await deps.engine.inspect(other.id, signal);
    } catch (err) {
      return failed(err);
    }
    // Gone between the list and the look: the next pass looks again.
    if (found === null) return 'later';
  }
  const { description } = found;
  // ED12: removing counts as gone; the next pass looks again.
  if (description.state === 'removing') return 'later';
  if (!isOff(description.state)) {
    if (now().getTime() < windowEndOf(deps, limits, entry, look)) {
      // Docker may still be stopping it (a stop it accepted before the app went): running proves nothing yet (C1).
      if (!look.told) {
        look.told = true;
        log(`Absturzliste: ${entry.name} läuft noch, Docker hält ihn vielleicht noch an; die App sieht später wieder nach`);
      }
      return 'later';
    }
    remove(deps, entry, log);
    forget(deps, entry);
    // Design 2: seen running, start_failed_at is cleared (I2 of the final review).
    markStartFailed(deps, entry, null, log);
    log(`Absturzliste: ${entry.name} läuft; Eintrag entfernt`);
    return 'next';
  }
  // The values of its environment, so that Docker's text of a failure can be redacted (ED20).
  const secrets = secretsOf(description.env);
  let answer: 'started' | 'was_running' | 'gone';
  try {
    answer = await deps.engine.start(description.id, { secrets, timeoutMs: limits.startMs });
  } catch (err) {
    if (err instanceof DockerError && err.kind === 'refused') {
      // Docker answered no: red, and the entry goes (ED14).
      record.step('error', 'container_start_failed', entry.name, err.detail === null ? null : redact(err.detail, secrets));
      markStartFailed(deps, entry, now().toISOString(), log);
      remove(deps, entry, log);
      return 'next';
    }
    // Docker does not answer: this entry and the rest stay for the next pass.
    log(`Absturzliste: ${entry.name} nicht gestartet (${errorForLog(err)})`);
    return signal.aborted ? 'stop' : 'unreachable';
  }
  // Gone between the look and the start: the next pass looks again (Minor 1).
  if (answer === 'gone') return 'later';
  remove(deps, entry, log);
  forget(deps, entry);
  markStartFailed(deps, entry, null, log);
  if (answer === 'was_running') {
    log(`Absturzliste: ${entry.name} läuft; Eintrag entfernt`);
    return 'next';
  }
  record.step('warning', 'container_restarted_after_crash', entry.name, null);
  return 'started';
}

/**
 * Erster Durchgang mit Grenze RECOVERY_START_MS (ready löst danach in jedem Fall), dann alle RECOVERY_RETRY_MS, solange Docker
 * nicht antwortet (Fehlschlag einmal ins Log); kick() stößt einen Durchgang an; stop() beendet das Warten.
 * Also every RECOVERY_RETRY_MS while an entry waits for a run of this process to let go of it (a kick of P9 came while
 * the run still held it). Never rejects.
 */
export function startRecovery(deps: RecoveryDeps): { ready: Promise<void>; kick(): void; stop(): void } {
  const limits = deps.limits ?? DOCKER_LIMITS;
  const sleep = deps.sleep ?? defaultSleep;
  const stopping = new AbortController();
  let kicked = false;
  let wake: (() => void) | null = null;
  let readyResolve: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });
  // The start of the app goes on after RECOVERY_START_MS, whatever the first pass does.
  const readyLimit = new AbortController();
  sleep(limits.recoveryStartMs, AbortSignal.any([readyLimit.signal, stopping.signal])).then(readyResolve, readyResolve);

  const log = (line: string) => {
    try {
      deps.log(line);
    } catch {
      // Nothing is left to tell.
    }
  };

  /** Waits ms (null: until a kick); ends early at a kick or at stop(). */
  const pause = (ms: number | null) => new Promise<void>((resolve) => {
    if (stopping.signal.aborted || kicked) {
      resolve();
      return;
    }
    const ended = new AbortController();
    const done = () => {
      if (wake === done) wake = null;
      stopping.signal.removeEventListener('abort', done);
      ended.abort();
      resolve();
    };
    wake = done;
    stopping.signal.addEventListener('abort', done, { once: true });
    if (ms !== null) sleep(ms, ended.signal).then(done, done);
  });

  /** An entry is left that a run of this process holds: look again later. */
  const waitingForRun = (): boolean => {
    try {
      return deps.stoppedUnits.list().some((entry) => heldByRun(entry.unitId));
    } catch {
      return false;
    }
  };

  const loop = async () => {
    let told = false;
    let first = true;
    while (!stopping.signal.aborted) {
      kicked = false;
      let outcome: 'done' | 'waiting' | 'docker_unreachable';
      try {
        outcome = await recoverStopped(deps, stopping.signal);
      } catch (err) {
        log(`Absturzliste: Durchgang unerwartet beendet (${errorForLog(err)})`);
        outcome = 'done';
      }
      if (first) {
        first = false;
        readyLimit.abort();
        readyResolve();
      }
      if (stopping.signal.aborted) break;
      if (outcome === 'docker_unreachable') {
        if (!told) {
          told = true;
          log(`Absturzliste: Docker antwortet nicht; die App versucht es alle ${Math.round(limits.recoveryRetryMs / 1000)} Sekunden wieder`);
        }
        await pause(limits.recoveryRetryMs);
      } else if (outcome === 'waiting') {
        // Docker answers; an entry waits for its stop window or for a look Docker refused: again, without a line.
        told = false;
        await pause(limits.recoveryRetryMs);
      } else {
        told = false;
        await pause(waitingForRun() ? limits.recoveryRetryMs : null);
      }
    }
    readyResolve();
  };
  void loop();

  return {
    ready,
    kick() {
      kicked = true;
      wake?.();
    },
    stop() {
      stopping.abort();
      readyResolve();
    },
  };
}

/** deps.skip, a throw counted as true. */
function skipped(deps: RecoveryDeps, entry: StoppedUnit): boolean {
  if (deps.skip === undefined) return false;
  try {
    return deps.skip(entry);
  } catch {
    return true;
  }
}

interface FirstLook { atMs: number; told: boolean; skipTold?: boolean }

/** Per crash list (one per database): the first look of this process at an entry, and whether its wait was told. */
const firstLooks = new WeakMap<object, Map<string, FirstLook>>();

function lookOf(deps: RecoveryDeps, entry: StoppedUnit, nowMs: number): FirstLook {
  let looks = firstLooks.get(deps.stoppedUnits);
  if (looks === undefined) {
    looks = new Map();
    firstLooks.set(deps.stoppedUnits, looks);
  }
  const key = `${entry.unitId}|${entry.stoppedAt}`;
  let look = looks.get(key);
  if (look === undefined) {
    look = { atMs: nowMs, told: false };
    looks.set(key, look);
  }
  return look;
}

function forget(deps: RecoveryDeps, entry: StoppedUnit): void {
  firstLooks.get(deps.stoppedUnits)?.delete(`${entry.unitId}|${entry.stoppedAt}`);
}

/**
 * The end of the stop window of an entry: 2 × (stop wait of its item + DOCKER_STOP_GRACE_MS; STOP_WAIT_MAX_S when the
 * item or its setting cannot be read), from `stoppedAt`, or from the first look of this process when `stoppedAt` cannot
 * be read or lies after that look (a clock set back).
 */
function windowEndOf(deps: RecoveryDeps, limits: DockerLimits, entry: StoppedUnit, look: { atMs: number }): number {
  let waitS = STOP_WAIT_MAX_S;
  if (entry.itemId !== null) {
    try {
      const seconds = deps.containers.settings(entry.itemId)?.stopWaitSeconds;
      if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) waitS = seconds;
    } catch {
      // The longest wait.
    }
  }
  const stoppedMs = Date.parse(entry.stoppedAt);
  const fromMs = Number.isFinite(stoppedMs) && stoppedMs <= look.atMs ? stoppedMs : look.atMs;
  return fromMs + 2 * (waitS * 1000 + limits.stopGraceMs);
}

function remove(deps: RecoveryDeps, entry: StoppedUnit, log: (line: string) => void): void {
  try {
    deps.stoppedUnits.remove('container', entry.unitId);
  } catch (err) {
    log(`Absturzliste: Eintrag von ${entry.name} nicht entfernt (${errorForLog(err)})`);
  }
}

function markStartFailed(deps: RecoveryDeps, entry: StoppedUnit, at: string | null, log: (line: string) => void): void {
  if (entry.itemId === null) return;
  try {
    deps.containers.markStartFailed(entry.itemId, at);
  } catch (err) {
    log(`Absturzliste: Startfehler von ${entry.name} nicht vermerkt (${errorForLog(err)})`);
  }
}

/** The run `recovery`, made at its first step (P25): trigger resume, area docker. Never throws. */
class RecoveryRecord {
  private readonly deps: RecoveryDeps;
  private readonly log: (line: string) => void;
  private runId: string | null = null;
  private count = 0;
  private failed = false;

  constructor(deps: RecoveryDeps, log: (line: string) => void) {
    this.deps = deps;
    this.log = log;
  }

  step(level: StepLevel, code: StepCode, itemName: string, detail: string | null): void {
    try {
      if (this.runId === null) {
        const runId = this.deps.runs.add('resume', { kind: 'area', area: 'docker' }, 'recovery');
        this.runId = runId;
        this.deps.runs.begin(runId, { itemCount: 0, areas: ['docker'] });
        this.deps.events.emit({ type: 'changed', what: 'runs' });
      }
      this.deps.runs.addStep(this.runId, { itemName, level, code, data: {}, detail });
      this.count += 1;
      if (level === 'error') this.failed = true;
    } catch (err) {
      this.log(`Absturzliste: Protokoll nicht geschrieben (${errorForLog(err)})`);
    }
  }

  finish(): void {
    if (this.runId === null) return;
    try {
      this.deps.runs.finish(this.runId, this.failed ? 'error' : 'warning', { newBytes: 0, itemCount: this.count, areas: ['docker'] });
    } catch (err) {
      this.log(`Absturzliste: Protokoll nicht abgeschlossen (${errorForLog(err)})`);
    }
    this.deps.events.emit({ type: 'changed', what: 'runs' });
    this.deps.events.emit({ type: 'changed', what: 'overview' });
  }
}
