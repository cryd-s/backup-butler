import type { StepCode, StepLevel, VmAccessState } from '../api-types.ts';
import { defaultSleep, withUnitLock } from '../docker/group-run.ts';
import { SHUTDOWN_WAIT_MAX_S, VM_GIVE_UP_WINDOW_EXTRA_MS, type VmLimits } from '../limits.ts';
import type { RunEvents } from '../runs/events.ts';
import type { ItemStore } from '../store/items.ts';
import type { RunStore } from '../store/runs.ts';
import type { StoppedUnit, StoppedUnitStore } from '../store/stopped-units.ts';
import type { VmStore } from '../store/vms.ts';
import { VirshError, type VmEngine, type VmHoldRecord } from './types.ts';

// The restart of the VMs on the crash list (Design 7, VD26): at the start of the app, after the containers and before
// the scheduler, with its own limit RECOVERY_START_MS for the start of the app, and again every RECOVERY_RETRY_MS while
// an entry stays. It STARTS VMs and removes leftover pools; it never shuts a VM down.
//
// A pass: first the way back of an interrupted whole restore (beforeRecovery, task 20; until it has gone through once),
// then the leftover pools ub-* (cleanPools; until it has gone through once), then each entry of the kind `vm`, read
// again, looked at and acted on under the lock of its VM (`withUnitLock(['vm:' + uuid], [])`, VP10), passed over while
// a run of this process holds it (`held`). Each entry by its UUID:
// - libvirt has no such VM: the entry goes, `vm_gone_before_start` (error);
// - off: started (`start`, Design 6 step 7), the entry goes, `vm_restarted_after_crash` (warning);
// - running: the entry goes only once more than 2 × wait_seconds + 60 s have passed since stopped_at (VD26): libvirt may
//   still finish a shutdown the app asked for before it went, and the next pass starts the VM then; until then it stays;
// - paused, asleep: as running (not off): within the window it stays, after it the entry goes with a log line that names
//   the state, nothing is started;
// - shutting down, crashed, no state: it stays, the next pass looks again;
// - libvirt does not answer: every entry stays, one line in the log per outage, a pass every RECOVERY_RETRY_MS without
//   an end.
// The run `recovery` (trigger resume, area vms) is made only when a step is to be written (P25).
//
// The rule of sure knowledge (Design 7, ID33): an entry goes only when libvirt shows the VM running (after the window),
// has accepted a start, says that there is no such VM, or refused a start twice; never after time alone, never after a
// call without an answer.

export interface VmRecoveryDeps {
  engine: VmEngine; stoppedUnits: StoppedUnitStore; vms: VmStore; items: Pick<ItemStore, 'get'>; runs: RunStore;
  limits: VmLimits; log: (line: string) => void; now?: () => Date; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** main: hold.startVm mit einem Record, der in den Lauf „Wiederanlauf" schreibt. */
  start: (vm: { itemId: string | null; uuid: string; name: string }, record: VmHoldRecord, signal?: AbortSignal) => Promise<'started' | 'gone' | 'failed' | 'no_answer'>;
  /** main: hold.vmHeldByRun. */
  held: (uuid: string) => boolean;
  /** main: engine.removeLeftoverPools. */
  cleanPools?: (signal?: AbortSignal) => Promise<number>;
  /** main: whole-restore.undoInterruptedVmRestore (Aufgabe 20); läuft vor allem anderen. */
  beforeRecovery?: (signal?: AbortSignal) => Promise<void>;
  /** Told when a run `recovery` was made or finished (the list of runs and the overview change). */
  events?: Pick<RunEvents, 'emit'>;
}

/** The kinds of a VirshError that mean „libvirt does not answer", not „this VM". */
const NO_ANSWER: ReadonlySet<string> = new Set(['no_socket', 'no_access', 'unreachable', 'no_client', 'timeout']);

interface FirstLook { atMs: number; told: boolean }

/** What one crash list (one database) carries from pass to pass in this process. */
interface PassState {
  /** beforeRecovery has gone through once: it never runs again in this process (a run may hold a journal later). */
  beforeDone: boolean;
  /** The leftover pools are removed (only at the start: later a run of this process may hold a pool of its own). */
  poolsDone: boolean;
  /** The present outage of libvirt is in the log. */
  outageTold: boolean;
  /** A failure of beforeRecovery or of cleanPools is in the log. */
  beforeTold: boolean;
  poolsTold: boolean;
  /** The first look of this process at an entry (key uuid|stoppedAt), and whether its wait was told. */
  looks: Map<string, FirstLook>;
}

const passStates = new WeakMap<object, PassState>();

function stateOf(deps: VmRecoveryDeps): PassState {
  let state = passStates.get(deps.stoppedUnits);
  if (state === undefined) {
    state = { beforeDone: false, poolsDone: false, outageTold: false, beforeTold: false, poolsTold: false, looks: new Map() };
    passStates.set(deps.stoppedUnits, state);
  }
  return state;
}

/** Kind of a VirshError (op and kind, never its text), of any other error its name. */
function errorForLog(err: unknown): string {
  if (err instanceof VirshError) return `${err.op} ${err.kind}`;
  return err instanceof Error ? err.name : typeof err;
}

function safeLog(deps: Pick<VmRecoveryDeps, 'log'>): (line: string) => void {
  return (line) => {
    try {
      deps.log(line);
    } catch {
      // Nothing is left to tell.
    }
  };
}

type EntryOutcome = 'started' | 'next' | 'later' | 'stop' | 'unreachable';

/** Ein Durchgang; pending: ein Eintrag bleibt und ein nächster Durchgang ist nötig. */
export async function recoverStoppedVms(deps: VmRecoveryDeps, signal?: AbortSignal): Promise<{ pending: boolean }> {
  const log = safeLog(deps);
  const now = deps.now ?? (() => new Date());
  const state = stateOf(deps);
  const aborted = () => signal?.aborted === true;

  // 1. The way back of an interrupted whole restore, before anything else (VP25), until it has gone through once.
  if (!state.beforeDone) {
    if (deps.beforeRecovery === undefined) {
      state.beforeDone = true;
    } else {
      try {
        await deps.beforeRecovery(signal);
        state.beforeDone = true;
      } catch (err) {
        if (aborted()) return { pending: true };
        if (!state.beforeTold) {
          state.beforeTold = true;
          log(`Absturzliste (VMs): Rückweg eines unterbrochenen Zurückspielens nicht abgeschlossen (${errorForLog(err)}); die VMs dieses Zurückspielens bleiben aus, die App versucht es wieder`);
        }
      }
    }
  }
  if (aborted()) return { pending: true };

  let entries: StoppedUnit[];
  try {
    entries = deps.stoppedUnits.list('vm');
  } catch (err) {
    log(`Absturzliste (VMs) nicht gelesen (${errorForLog(err)})`);
    return { pending: true };
  }
  const beforeOpen = !state.beforeDone;
  if (entries.length === 0 && (state.poolsDone || deps.cleanPools === undefined)) return { pending: beforeOpen };

  // 2. Does libvirt answer at all? Without it every entry stays (one line per outage).
  let access: VmAccessState;
  try {
    access = await deps.engine.access(signal);
  } catch (err) {
    if (aborted()) return { pending: true };
    access = err instanceof VirshError && (err.kind === 'no_socket' || err.kind === 'no_access' || err.kind === 'no_client') ? err.kind : 'unreachable';
  }
  if (access !== 'ok') {
    if (!state.outageTold) {
      state.outageTold = true;
      log(`Absturzliste (VMs): libvirt antwortet nicht (${access}); die App versucht es alle ${Math.round(deps.limits.recoveryRetryMs / 1000)} Sekunden wieder`);
    }
    return { pending: entries.length > 0 || beforeOpen };
  }
  state.outageTold = false;

  let pending = beforeOpen;

  // 3. The leftover pools ub-* (VP5), at the start only.
  if (!state.poolsDone) {
    if (deps.cleanPools === undefined) {
      state.poolsDone = true;
    } else {
      try {
        const removed = await deps.cleanPools(signal);
        state.poolsDone = true;
        if (removed > 0) log(`Absturzliste (VMs): ${removed} übrig gebliebene vorübergehende Bereiche entfernt`);
      } catch (err) {
        if (aborted()) return { pending: true };
        pending = true;
        if (!state.poolsTold) {
          state.poolsTold = true;
          log(`Absturzliste (VMs): übrig gebliebene vorübergehende Bereiche nicht entfernt (${errorForLog(err)})`);
        }
      }
    }
  }

  // 4. Each entry, under the lock of its VM.
  const record = new RecoveryRecord(deps, log);
  try {
    for (const listed of entries) {
      if (aborted()) {
        pending = true;
        break;
      }
      const uuid = listed.unitId;
      const outcome = await withUnitLock(['vm:' + uuid], [], () => recoverOne(deps, state, now, uuid, record, log, signal));
      if (outcome === 'stop' || outcome === 'unreachable') {
        pending = true;
        break;
      }
      if (outcome === 'later') pending = true;
    }
  } finally {
    record.finish();
  }
  return { pending };
}

/** One entry, read again under the lock of its VM and acted on only while it is still on the list and no run holds it. */
async function recoverOne(
  deps: VmRecoveryDeps, state: PassState, now: () => Date, uuid: string, record: RecoveryRecord,
  log: (line: string) => void, signal: AbortSignal | undefined,
): Promise<EntryOutcome> {
  let entry: StoppedUnit | undefined;
  try {
    entry = deps.stoppedUnits.list('vm').find((unit) => unit.unitId === uuid);
  } catch (err) {
    log(`Absturzliste (VMs) nicht gelesen (${errorForLog(err)})`);
    return 'unreachable';
  }
  // Gone meanwhile (a run started it), or a run of this process (or its watcher) holds it right now.
  if (entry === undefined) return 'next';
  if (heldByRun(deps, uuid)) return 'later';
  // The way back of an interrupted restore has not gone through: the VM of that restore stays off for now (VP25).
  if (entry.purpose === 'restore' && !state.beforeDone) return 'later';

  const itemId = itemIdOf(deps, entry);
  const name = nameOf(deps, entry, itemId);
  const look = lookOf(state, entry, now().getTime());

  let vmState: string;
  try {
    vmState = (await deps.engine.info(uuid, signal)).state;
  } catch (err) {
    if (signal?.aborted) return 'stop';
    if (err instanceof VirshError && err.kind === 'not_found') {
      // libvirt answered: there is no such VM.
      remove(deps, entry, log);
      forget(state, entry);
      record.step('error', 'vm_gone_before_start', name);
      return 'next';
    }
    log(`Absturzliste (VMs): ${name} nicht gelesen (${errorForLog(err)})`);
    return err instanceof VirshError && NO_ANSWER.has(err.kind) ? 'unreachable' : 'later';
  }

  if (vmState === 'shut off') {
    let answer: 'started' | 'gone' | 'failed' | 'no_answer';
    try {
      answer = await deps.start({ itemId, uuid, name }, record.forStart(), signal);
    } catch (err) {
      if (signal?.aborted) return 'stop';
      log(`Absturzliste (VMs): ${name} nicht gestartet (${errorForLog(err)})`);
      return 'later';
    }
    switch (answer) {
      case 'started':
        remove(deps, entry, log);
        forget(state, entry);
        markStartFailed(deps, itemId, null, name, log);
        record.step('warning', 'vm_restarted_after_crash', name);
        return 'started';
      case 'gone':
        // libvirt said there is no such VM; the start wrote its step.
        remove(deps, entry, log);
        forget(state, entry);
        return 'next';
      case 'failed':
        // Refused twice (VD25); the start wrote its step: red, and the entry goes.
        markStartFailed(deps, itemId, now().toISOString(), name, log);
        remove(deps, entry, log);
        forget(state, entry);
        return 'next';
      case 'no_answer':
        // A start without an answer decides nothing: the entry stays for the next pass.
        return signal?.aborted ? 'stop' : 'later';
    }
  }

  if (vmState === 'running' || vmState === 'idle' || vmState === 'blocked') {
    if (now().getTime() <= windowEndOf(deps, entry, itemId, look)) {
      // libvirt may still finish a shutdown the app asked for before it went: running proves nothing yet (VD26).
      if (!look.told) {
        look.told = true;
        log(`Absturzliste (VMs): ${name} läuft noch, fährt vielleicht noch herunter; die App sieht später wieder nach`);
      }
      return 'later';
    }
    remove(deps, entry, log);
    forget(state, entry);
    markStartFailed(deps, itemId, null, name, log);
    log(`Absturzliste (VMs): ${name} läuft; Eintrag entfernt`);
    return 'next';
  }

  if (vmState === 'paused' || vmState === 'pmsuspended') {
    // A13: paused or asleep is not off. Within the window it may still be a shutdown of the app's; after it the VM counts
    // as running: the entry goes, nothing is started (a later backup run says vm_paused or vm_suspended).
    if (now().getTime() <= windowEndOf(deps, entry, itemId, look)) return 'later';
    remove(deps, entry, log);
    forget(state, entry);
    markStartFailed(deps, itemId, null, name, log);
    log(`Absturzliste (VMs): ${name} ist ${vmState === 'paused' ? 'pausiert' : 'schlafend'} (${vmState}), nicht aus; Eintrag entfernt`);
    return 'next';
  }

  // Shutting down, crashed, no state: nothing decides; the next pass looks again.
  return 'later';
}

/** deps.held, a throw counted as held. */
function heldByRun(deps: VmRecoveryDeps, uuid: string): boolean {
  try {
    return deps.held(uuid);
  } catch {
    return true;
  }
}

/** The entry's item, else the item of its UUID; null without one. */
function itemIdOf(deps: VmRecoveryDeps, entry: StoppedUnit): string | null {
  if (entry.itemId !== null) return entry.itemId;
  try {
    return deps.vms.byUuid(entry.unitId)?.id ?? null;
  } catch {
    return null;
  }
}

/** The name of its item (it follows Unraid), else the name the entry was written with. */
function nameOf(deps: VmRecoveryDeps, entry: StoppedUnit, itemId: string | null): string {
  if (itemId === null) return entry.name;
  try {
    return deps.items.get(itemId)?.name ?? entry.name;
  } catch {
    return entry.name;
  }
}

function lookOf(state: PassState, entry: StoppedUnit, nowMs: number): FirstLook {
  const key = `${entry.unitId}|${entry.stoppedAt}`;
  let look = state.looks.get(key);
  if (look === undefined) {
    look = { atMs: nowMs, told: false };
    state.looks.set(key, look);
  }
  return look;
}

function forget(state: PassState, entry: StoppedUnit): void {
  state.looks.delete(`${entry.unitId}|${entry.stoppedAt}`);
}

/**
 * The end of the window of an entry (VD26): stopped_at + 2 × wait + 60 s, the wait being the one the shutdown began
 * with (wait_seconds; else the setting of its item; else SHUTDOWN_WAIT_MAX_S), times shutdownWaitScale (the demo).
 * From the first look of this process when stopped_at cannot be read or lies after that look (a clock set back).
 */
function windowEndOf(deps: VmRecoveryDeps, entry: StoppedUnit, itemId: string | null, look: FirstLook): number {
  let waitS: number = SHUTDOWN_WAIT_MAX_S;
  const written = entry.waitSeconds;
  if (typeof written === 'number' && Number.isFinite(written) && written >= 0) {
    waitS = written;
  } else if (itemId !== null) {
    try {
      const seconds = deps.vms.settings(itemId).shutdownWaitSeconds;
      if (Number.isFinite(seconds) && seconds >= 0) waitS = seconds;
    } catch {
      // The longest wait.
    }
  }
  const scale = Number.isFinite(deps.limits.shutdownWaitScale) && deps.limits.shutdownWaitScale > 0 ? deps.limits.shutdownWaitScale : 1;
  const stoppedMs = Date.parse(entry.stoppedAt);
  const fromMs = Number.isFinite(stoppedMs) && stoppedMs <= look.atMs ? stoppedMs : look.atMs;
  return fromMs + 2 * waitS * 1000 * scale + VM_GIVE_UP_WINDOW_EXTRA_MS;
}

function remove(deps: VmRecoveryDeps, entry: StoppedUnit, log: (line: string) => void): void {
  try {
    deps.stoppedUnits.remove('vm', entry.unitId);
  } catch (err) {
    log(`Absturzliste (VMs): Eintrag von ${entry.name} nicht entfernt (${errorForLog(err)})`);
  }
}

function markStartFailed(deps: VmRecoveryDeps, itemId: string | null, at: string | null, name: string, log: (line: string) => void): void {
  if (itemId === null) return;
  try {
    if (deps.items.get(itemId)?.kind !== 'vms') return;
    deps.vms.markStartFailed(itemId, at);
  } catch (err) {
    log(`Absturzliste (VMs): Startfehler von ${name} nicht vermerkt (${errorForLog(err)})`);
  }
}

/** The run `recovery` (trigger resume, area vms), made at its first step (P25). Never throws. */
class RecoveryRecord {
  private readonly deps: Pick<VmRecoveryDeps, 'runs' | 'events'>;
  private readonly log: (line: string) => void;
  private runId: string | null = null;
  private readonly names = new Set<string>();
  private worst: StepLevel = 'info';

  constructor(deps: Pick<VmRecoveryDeps, 'runs' | 'events'>, log: (line: string) => void) {
    this.deps = deps;
    this.log = log;
  }

  step(level: StepLevel, code: StepCode, itemName: string, data?: Record<string, string | number | null>, detail?: string | null): void {
    try {
      if (this.runId === null) {
        const runId = this.deps.runs.add('resume', { kind: 'area', area: 'vms' }, 'recovery');
        this.runId = runId;
        this.deps.runs.begin(runId, { itemCount: 0, areas: ['vms'] });
        this.emit('runs');
      }
      this.deps.runs.addStep(this.runId, { itemName, level, code, data: data ?? {}, detail: detail ?? null });
      this.names.add(itemName);
      if (level === 'error' || (level === 'warning' && this.worst === 'info')) this.worst = level;
    } catch (err) {
      this.log(`Absturzliste (VMs): Protokoll nicht geschrieben (${errorForLog(err)})`);
    }
  }

  /**
   * The record a start writes into: its steps go into this run, but its `vm_started` (the recovery says
   * `vm_restarted_after_crash` instead); no live state (a recovery has no live run).
   */
  forStart(): VmHoldRecord {
    return {
      step: (level, code, itemName, data, detail) => {
        if (code === 'vm_started') return;
        this.step(level, code, itemName, data, detail);
      },
      phase: () => undefined,
    };
  }

  finish(): void {
    if (this.runId === null) return;
    const result = this.worst === 'error' ? 'error' : this.worst === 'warning' ? 'warning' : 'ok';
    try {
      this.deps.runs.finish(this.runId, result, { newBytes: 0, itemCount: this.names.size, areas: ['vms'] });
    } catch (err) {
      this.log(`Absturzliste (VMs): Protokoll nicht abgeschlossen (${errorForLog(err)})`);
    }
    this.emit('runs');
    this.emit('overview');
  }

  private emit(what: 'runs' | 'overview'): void {
    try {
      this.deps.events?.emit({ type: 'changed', what });
    } catch {
      // A listener that throws changes nothing here.
    }
  }
}

/** ready: der erste Durchgang ist fertig oder RECOVERY_START_MS vorbei; danach alle recoveryRetryMs, solange pending. */
export function startVmRecovery(deps: VmRecoveryDeps): { ready: Promise<void>; kick(): void; stop(): void } {
  const limits = deps.limits;
  const sleep = deps.sleep ?? defaultSleep;
  const log = safeLog(deps);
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

  const loop = async () => {
    let first = true;
    while (!stopping.signal.aborted) {
      kicked = false;
      let pending: boolean;
      try {
        pending = (await recoverStoppedVms(deps, stopping.signal)).pending;
      } catch (err) {
        log(`Absturzliste (VMs): Durchgang unerwartet beendet (${errorForLog(err)})`);
        pending = true;
      }
      if (first) {
        first = false;
        readyLimit.abort();
        readyResolve();
      }
      if (stopping.signal.aborted) break;
      await pause(pending ? limits.recoveryRetryMs : null);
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

/**
 * VP11: ein Eintrag „Wiederanlauf" (Bereich vms) für das, was der Wächter nach dem Aufgeben erreicht hat (`late` in
 * VmRunDeps): started → vm_off_after_giving_up (Warnung), gone → vm_gone_before_start, failed → vm_start_failed (beide
 * Fehler). Der Wächter selbst schreibt keinen Schritt, weil sein Lauf zu Ende sein kann.
 */
export function recordLate(
  deps: Pick<VmRecoveryDeps, 'runs' | 'log' | 'now' | 'events'>,
  name: string,
  outcome: 'started' | 'gone' | 'failed' = 'started',
): void {
  const record = new RecoveryRecord(deps, safeLog(deps));
  if (outcome === 'started') record.step('warning', 'vm_off_after_giving_up', name);
  else record.step('error', outcome === 'gone' ? 'vm_gone_before_start' : 'vm_start_failed', name);
  record.finish();
}
