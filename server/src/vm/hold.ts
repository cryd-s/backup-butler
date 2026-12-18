import type { StepCode, StepLevel } from '../api-types.ts';
import { defaultSleep, withUnitLock } from '../docker/group-run.ts';
import { limitSignal, TimeLimitError, VM_GIVE_UP_WINDOW_EXTRA_MS, VM_LIMITS, type VmLimits } from '../limits.ts';
import type { StoppedUnitStore } from '../store/stopped-units.ts';
import type { VmStore } from '../store/vms.ts';
import { UUID_PATTERN, VirshError, type VmEngine, type VmHoldRecord, type VmInfo, type VmRunState } from './types.ts';

// The hold layer of the VMs (Design 6 steps 3 and 7, „Abbrechen", „Stopp der App", „Zeitgrenzen"; Design 7; VD23): it
// shuts a VM down, lets the caller work while it is off, and starts it again, whatever happens. „Nichts bleibt aus":
// the entry of the crash list (kind 'vm', its own committed transaction) is written before `shutdown` or `destroy` is
// called; the start stands in a `finally`. An entry leaves the list only on sure knowledge (Design 7): libvirt shows
// the VM running, accepted a start, says it does not exist, or refused a start twice while the app is not stopping.
// Never because a time ran out, never after an error without an answer, never at a stop of the app. The wanted
// exceptions: the watcher after giving up (VD14) removes the entry of a VM that still runs at the end of its window,
// and `keepOff` (VD32) lets an interrupted restore leave the VM off.
//
// Locks (VP10): every sequence „read the entry, look at the VM, act" holds `withUnitLock(['vm:' + uuid], [])`, the same
// lock the pass over the list (recovery.ts) takes. Two holds of the same VM run one after the other: a hold holds a
// second lock of its own (`'vm-hold:' + uuid`) from its first look to the end of its start, taken before the VM's lock
// and never by anyone else, so no other hold can rewrite the entry or shut the VM down while it is off for the first.
// `vmHeldByRun(uuid)` is true from the call of `holdVm` until its end, or until its watcher ends.

export interface VmRunDeps {
  engine: VmEngine; stoppedUnits: StoppedUnitStore; vms: VmStore;
  dataRoot: string; metaRoot: string; checkTmpfs: boolean;
  limits?: VmLimits; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; now?: () => Date;
  log?: (line: string) => void;
  /** Ein Durchgang des Wiederanlaufs, wenn libvirt einen Start nicht beantwortet hat. */
  recovery?: { kick(): void };
  /**
   * VP11: was der Wächter nach dem Aufgeben erreicht hat: started (die VM ging aus, libvirt nahm seinen Start an), gone
   * (libvirt kennt sie nicht mehr), failed (zweimal abgelehnt; start_failed_at ist gesetzt). Der Aufrufer schreibt den
   * Schritt (vm_off_after_giving_up, vm_gone_before_start, vm_start_failed). Ein Start ohne Antwort stößt den
   * Wiederanlauf an und wird hier nicht gemeldet.
   */
  late?: (vm: { itemId: string; uuid: string; name: string }, outcome: 'started' | 'gone' | 'failed') => void;
}

export interface VmTurn { itemId: string; uuid: string; name: string; waitSeconds: number; forceOff: boolean; purpose: 'backup' | 'restore'; runId: string }

export interface VmHeld {
  /** Schritt 6: läuft die VM, ohne dass die App sie gestartet hat? Einmal true, danach false. */
  startedMeanwhile(): Promise<boolean>;
  /** VD32: der Eintrag verlässt die Absturzliste ohne Start, ohne Schritt. Nur das Zurückspielen ruft es. */
  keepOff(): void;
  /** Für das Zurückspielen: die VM soll am Ende starten, auch wenn sie vorher aus war (VP28). */
  startAtEnd(): void;
}

/**
 * done: the work ran. not_worked: the VM was not worked (it did not shut down in time, it is gone, libvirt did not
 * answer, it is in a state the app does not touch); the steps say why. cancelled / interrupted: `signal` (the button)
 * or `stopSignal` (a stop of the app) ended it; the caller writes the step of the abort.
 */
export type VmHoldEnd = 'done' | 'not_worked' | 'cancelled' | 'interrupted';

type VmRef = { itemId: string | null; uuid: string; name: string };
type StartOutcome = 'started' | 'already_running' | 'gone' | 'failed' | 'no_answer';

// --- ownership: claims, within this process ---

const claims = new Map<string, Set<symbol>>();

/** True while a hold of this process (or its watcher) holds the VM; the pass over the list passes it over. */
export function vmHeldByRun(uuid: string): boolean {
  return (claims.get(uuid)?.size ?? 0) > 0;
}

function claim(token: symbol, uuid: string): void {
  const owners = claims.get(uuid) ?? new Set<symbol>();
  owners.add(token);
  claims.set(uuid, owners);
}

function unclaim(token: symbol, uuid: string): void {
  const owners = claims.get(uuid);
  if (owners === undefined) return;
  owners.delete(token);
  if (owners.size === 0) claims.delete(uuid);
}

function heldByOther(token: symbol, uuid: string): boolean {
  const owners = claims.get(uuid);
  return owners !== undefined && [...owners].some((owner) => owner !== token);
}

// --- watchers ---

const watcherStops = new Set<AbortController>();
const watcherRuns = new Set<Promise<void>>();

/** Beim Stopp der App: alle Wächter enden, ohne Einträge anzufassen. */
export function stopVmWatchers(): void {
  for (const stop of watcherStops) stop.abort();
}

/** Resolves once every watcher of this process has ended (tests, and a caller that wants to wait for them). */
export async function settleVmWatchers(): Promise<void> {
  while (watcherRuns.size > 0) await Promise.allSettled([...watcherRuns]);
}

// --- small parts ---
const RUNNING: readonly VmRunState[] = ['running', 'idle', 'blocked'];


/** A VirshError of one of these kinds is an answer of libvirt; anything else (its limit, no socket, …) is none. */
const ANSWERS: readonly string[] = ['not_found', 'already_running', 'not_running', 'failed'];

function answered(err: unknown): boolean {
  return err instanceof VirshError && ANSWERS.includes(err.kind);
}

function isKind(err: unknown, kind: string): boolean {
  return err instanceof VirshError && err.kind === kind;
}

/** The call and the kind of a virsh error (its message is only that), never its text (VD12); of any other error its name. */
function errorForLog(err: unknown): string {
  if (err instanceof VirshError) return err.message;
  if (err instanceof TimeLimitError) return 'Zeitgrenze';
  return err instanceof Error ? err.name : typeof err;
}

function detailOf(err: unknown): string | null {
  return err instanceof VirshError ? err.detail : null;
}

function lockOf<T>(uuid: string, fn: () => Promise<T>): Promise<T> {
  return withUnitLock(['vm:' + uuid], [], fn);
}

function checkUuid(uuid: string): void {
  if (typeof uuid !== 'string' || !UUID_PATTERN.test(uuid)) throw new TypeError('Not the UUID of a VM');
}

function safeLog(deps: Pick<VmRunDeps, 'log'>, line: string): void {
  try {
    deps.log?.(line);
  } catch {
    // Nothing is left to tell.
  }
}

function safeStep(
  deps: Pick<VmRunDeps, 'log'>, record: VmHoldRecord, level: StepLevel, code: StepCode, itemName: string,
  data: Record<string, string | number | null> = {}, detail: string | null = null,
): void {
  try {
    record.step(level, code, itemName, data, detail);
  } catch (err) {
    safeLog(deps, `VM: Schritt ${code} nicht geschrieben (${errorForLog(err)})`);
  }
}

function safePhase(record: VmHoldRecord, phase: 'shutting_down' | 'starting' | null, itemName: string | null, progress?: { seconds: number; waitSeconds: number }): void {
  try {
    if (progress === undefined) record.phase(phase, itemName);
    else record.phase(phase, itemName, progress);
  } catch {
    // Only the live display misses it.
  }
}

function kick(deps: Pick<VmRunDeps, 'recovery' | 'log'>): void {
  try {
    deps.recovery?.kick();
  } catch (err) {
    safeLog(deps, `VM: Wiederanlauf nicht angestoßen (${errorForLog(err)})`);
  }
}

/** Removes the VM's entry; false (logged) when the store failed: the entry then stays for the pass over the list. */
function removeEntry(deps: Pick<VmRunDeps, 'stoppedUnits' | 'log'>, vm: { uuid: string; name: string }): boolean {
  try {
    deps.stoppedUnits.remove('vm', vm.uuid);
    return true;
  } catch (err) {
    safeLog(deps, `VM: Eintrag von ${vm.name} nicht aus der Absturzliste entfernt (${errorForLog(err)})`);
    return false;
  }
}

function markStartFailed(deps: Pick<VmRunDeps, 'vms' | 'log' | 'now'>, vm: VmRef, at: string | null): void {
  if (vm.itemId === null) return;
  try {
    // Cleared only when set: a VM without a row in vms keeps having none (Design 5).
    if (at === null && deps.vms.settings(vm.itemId).startFailedAt === null) return;
    deps.vms.markStartFailed(vm.itemId, at);
  } catch (err) {
    safeLog(deps, `VM: Startfehler von ${vm.name} nicht vermerkt (${errorForLog(err)})`);
  }
}

/**
 * Step 7 under the caller's lock of the VM (never takes it itself: the lock is not re-entrant): one start; after a
 * failure once more after startRetryMs, unless `signal` (the stop of the app) is aborted. The entry goes only on sure
 * knowledge (Design 7). Writes its steps into `record`: vm_started (a start libvirt accepted; not when it ran
 * already), vm_gone_before_start, vm_start_failed.
 */
async function startLocked(deps: VmRunDeps, vm: VmRef, record: VmHoldRecord, signal?: AbortSignal): Promise<StartOutcome> {
  const limits = deps.limits ?? VM_LIMITS;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => new Date());
  const once = async (): Promise<'started' | 'already_running' | { failed: unknown }> => {
    try {
      // Never aborted by a cancel or a stop of the app: a start that is under way is let finish (its limit ends it).
      return await deps.engine.start(vm.uuid, limitSignal(limits.virshStartMs));
    } catch (err) {
      if (isKind(err, 'already_running')) return 'already_running';
      return { failed: err };
    }
  };
  safePhase(record, 'starting', vm.name);
  try {
    let answer = await once();
    if (typeof answer === 'object' && !isKind(answer.failed, 'not_found')) {
      safeLog(deps, `VM: ${vm.name} nicht gestartet (${errorForLog(answer.failed)})`);
      if (!signal?.aborted) await sleep(limits.startRetryMs, signal);
      if (!signal?.aborted) {
        answer = await once();
        if (typeof answer === 'object') safeLog(deps, `VM: ${vm.name} auch im zweiten Versuch nicht gestartet (${errorForLog(answer.failed)})`);
      } else {
        // The app stops: no second try; the entry stays for the next start of the app.
        safeStep(deps, record, 'error', 'vm_start_failed', vm.name, {}, detailOf(answer.failed));
        safeLog(deps, `VM: ${vm.name} bleibt auf der Absturzliste für den nächsten Start der App`);
        return 'no_answer';
      }
    }
    if (typeof answer === 'string') {
      // libvirt accepted the start (or it ran already): only now does the entry go.
      if (!removeEntry(deps, vm)) kick(deps);
      markStartFailed(deps, vm, null);
      if (answer === 'started') safeStep(deps, record, 'info', 'vm_started', vm.name);
      return answer;
    }
    const err = answer.failed;
    if (isKind(err, 'not_found')) {
      // libvirt says the VM does not exist.
      safeStep(deps, record, 'error', 'vm_gone_before_start', vm.name);
      removeEntry(deps, vm);
      return 'gone';
    }
    safeStep(deps, record, 'error', 'vm_start_failed', vm.name, {}, detailOf(err));
    markStartFailed(deps, vm, now().toISOString());
    if (answered(err)) {
      // Refused twice (VD25): the entry goes; start_failed_at keeps the VM red.
      removeEntry(deps, vm);
      return 'failed';
    }
    // No answer (its limit, libvirt gone): the entry stays and the pass over the list is asked for.
    kick(deps);
    return 'no_answer';
  } finally {
    safePhase(record, null, null);
  }
}

/**
 * Schritt 7 mit einem Versuch nach startRetryMs; die Regel des sicheren Wissens (Design 7). Auch für den Wiederanlauf.
 * Der Aufrufer hält die Sperre der VM (`withUnitLock(['vm:' + uuid], [])`); `signal`: der Stopp der App (kein zweiter
 * Versuch). started: libvirt hat den Start angenommen oder die VM lief schon, der Eintrag ist weg. gone: es gibt sie
 * nicht, Eintrag weg (vm_gone_before_start). failed: zweimal abgelehnt, Eintrag weg, start_failed_at (vm_start_failed).
 * no_answer: der Eintrag bleibt (keine Antwort, oder abgelehnt beim Stopp der App). Schritte in `record`: vm_started
 * (nur ein angenommener Start, nicht „lief schon"), vm_gone_before_start, vm_start_failed.
 */
export async function startVm(deps: VmRunDeps, vm: VmRef, record: VmHoldRecord, signal?: AbortSignal): Promise<'started' | 'gone' | 'failed' | 'no_answer'> {
  checkUuid(vm.uuid);
  const outcome = await startLocked(deps, vm, record, signal);
  return outcome === 'already_running' ? 'started' : outcome;
}

/**
 * info: der Blick von vm-turn (Zustand running/idle/blocked/shut off/in shutdown; alles andere ruft hold nicht).
 * forceAfterWait: VD27 (Zurückspielen). Schritte 3 und 7 in try/finally; work läuft nur, wenn die VM aus ist.
 * The state is read again under the VM's lock before anything is done (the look of vm-turn may be old). Rejects with
 * whatever `work` threw (after the start), or the store when the entry cannot be written (nothing touched then); a
 * throw while `signal` or `stopSignal` is aborted ends as the abort instead.
 */
export function holdVm(
  deps: VmRunDeps, turn: VmTurn, info: VmInfo, options: { forceAfterWait: boolean },
  work: (held: VmHeld, signal: AbortSignal) => Promise<void>, record: VmHoldRecord, signal: AbortSignal, stopSignal: AbortSignal,
): Promise<VmHoldEnd> {
  checkUuid(turn.uuid);
  return new VmHold(deps, turn, info, options, record, signal, stopSignal).go(work);
}

/** What the end of a hold does: start the VM, hand it to the watcher, or nothing. */
type After = 'start' | 'watch' | 'none';

class VmHold {
  private readonly deps: VmRunDeps;
  private readonly turn: VmTurn;
  private readonly options: { forceAfterWait: boolean };
  private readonly record: VmHoldRecord;
  private readonly signal: AbortSignal;
  private readonly stopSignal: AbortSignal;
  private readonly anySignal: AbortSignal;
  private readonly limits: VmLimits;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => Date;
  private readonly token = Symbol('vm-hold');
  private readonly vm: VmRef;
  private after: After = 'none';
  /** The watcher holds the claim now; go() leaves it. */
  private watching = false;
  /** startedMeanwhile() said true once (then its entry went, nothing is started at the end). */
  private toldStarted = false;
  private keptOff = false;
  private startWanted = false;
  /** Found „in shutdown": the app waits for it without a shutdown of its own and leaves it off (VP18). */
  private shuttingDownByItself = false;
  /** When the entry was written (the watcher's window counts from here). */
  private stoppedAtMs = 0;
  /** When the waiting began (the first shutdown, or the first look at a VM shutting down by itself). */
  private waitBeganMs = 0;

  constructor(
    deps: VmRunDeps, turn: VmTurn, _info: VmInfo, options: { forceAfterWait: boolean }, record: VmHoldRecord,
    signal: AbortSignal, stopSignal: AbortSignal,
  ) {
    this.deps = deps;
    this.turn = turn;
    this.options = options;
    this.record = record;
    this.signal = signal;
    this.stopSignal = stopSignal;
    this.anySignal = AbortSignal.any([signal, stopSignal]);
    this.limits = deps.limits ?? VM_LIMITS;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? (() => new Date());
    this.vm = { itemId: turn.itemId, uuid: turn.uuid, name: turn.name };
  }

  async go(work: (held: VmHeld, signal: AbortSignal) => Promise<void>): Promise<VmHoldEnd> {
    if (this.aborted()) return this.abortedEnd();
    claim(this.token, this.turn.uuid);
    try {
      return await withUnitLock(['vm-hold:' + this.turn.uuid], [], () => this.inside(work));
    } finally {
      if (!this.watching) unclaim(this.token, this.turn.uuid);
    }
  }

  private async inside(work: (held: VmHeld, signal: AbortSignal) => Promise<void>): Promise<VmHoldEnd> {
    if (this.aborted()) return this.abortedEnd();
    // Step 3 begins: read the entry, look at the VM, and (if it runs) write the entry and send the shutdown, under
    // the VM's lock. A throw of the store here comes before anything is touched.
    const begun = await lockOf(this.turn.uuid, () => this.begin());
    if (begun !== 'go') return begun;
    let end: VmHoldEnd = 'not_worked';
    let thrown: { err: unknown } | null = null;
    try {
      end = await this.holdAndWork(work);
    } catch (err) {
      thrown = { err };
    } finally {
      await this.settle();
    }
    if (this.aborted()) return this.abortedEnd();
    if (thrown !== null) throw thrown.err;
    return end;
  }

  /**
   * Under the VM's lock. 'go': the hold goes on (`after` says what the end does); otherwise the end at once, with
   * nothing touched.
   */
  private async begin(): Promise<'go' | VmHoldEnd> {
    if (this.aborted()) return this.abortedEnd();
    const listed = this.deps.stoppedUnits.list('vm').some((entry) => entry.unitId === this.turn.uuid);
    let state: VmRunState;
    try {
      state = await this.deps.engine.state(this.turn.uuid, limitSignal(this.limits.virshCallMs, this.signal, this.stopSignal));
    } catch (err) {
      if (this.aborted()) return this.abortedEnd();
      if (isKind(err, 'not_found')) {
        this.step('error', 'vm_gone');
        return 'not_worked';
      }
      this.log(`VM: Zustand von ${this.turn.name} nicht gelesen (${errorForLog(err)})`);
      this.step('error', 'libvirt_unreachable');
      return 'not_worked';
    }
    if (RUNNING.includes(state)) {
      // Aufschreiben vor dem Anfassen: the entry is committed before the shutdown is sent.
      this.writeEntry(true);
      this.after = 'watch';
      this.waitBeganMs = this.now().getTime();
      const answer = await this.sendShutdown();
      if (answer === 'not_running') {
        if (listed) {
          // On the crash list before: it counts as „lief vorher" (Design 6, 7). The entry just written stays and the
          // VM is started at the end.
          this.after = 'start';
        } else {
          // Off meanwhile, not by the app: it counts as „war aus", stays off and leaves the list.
          this.after = 'none';
          removeEntry(this.deps, this.vm);
          this.step('info', 'vm_was_off');
        }
      } else if (answer === 'gone') {
        this.gone();
        return 'not_worked';
      }
      return 'go';
    }
    if (state === 'shut off') {
      this.offFound(listed);
      return 'go';
    }
    if (state === 'in shutdown') {
      // VP18: it shuts down by itself; the app waits without a shutdown of its own and leaves it off.
      this.shuttingDownByItself = true;
      this.waitBeganMs = this.now().getTime();
      return 'go';
    }
    this.untouchable(state);
    return 'not_worked';
  }

  /** A VM found off: on the crash list it counts as „lief vorher" (its entry taken over, started at the end); else it stays off. */
  private offFound(listed: boolean): void {
    if (listed) {
      this.writeEntry(false);
      this.after = 'start';
      return;
    }
    this.after = 'none';
    this.step('info', 'vm_was_off');
  }

  /** The entry of this hold (kind 'vm', the wait, the purpose). `strict`: a failure throws (nothing is shut down without it). */
  private writeEntry(strict: boolean): void {
    try {
      this.deps.stoppedUnits.add({
        kind: 'vm', unitId: this.turn.uuid, name: this.turn.name, itemId: this.turn.itemId, runId: this.turn.runId,
        purpose: this.turn.purpose, waitSeconds: this.turn.waitSeconds,
      });
      this.stoppedAtMs = this.now().getTime();
    } catch (err) {
      this.log(`VM: Absturzliste für ${this.turn.name} nicht geschrieben (${errorForLog(err)})`);
      // Taken over: its older entry keeps it on the list all the same.
      if (strict) throw err;
    }
  }

  /** States the hold does not touch (the caller does not hand them over; the state may have changed since its look). */
  private untouchable(state: VmRunState): void {
    if (state === 'paused') this.step('warning', 'vm_paused');
    else if (state === 'pmsuspended') this.step('warning', 'vm_suspended');
    else if (state === 'crashed') this.step('error', 'vm_crashed');
    else this.step('error', 'vm_state_unknown');
  }

  /** One shutdown, under the VM's lock. A failure or its limit counts as a failed shutdown: the waiting goes on (Design 6). */
  private async sendShutdown(): Promise<'sent' | 'not_running' | 'gone' | 'failed'> {
    try {
      return await this.deps.engine.shutdown(this.turn.uuid, limitSignal(this.limits.virshCallMs, this.signal, this.stopSignal));
    } catch (err) {
      if (isKind(err, 'not_found')) return 'gone';
      if (isKind(err, 'not_running')) return 'not_running';
      this.log(`VM: Herunterfahren von ${this.turn.name} nicht angenommen (${errorForLog(err)})`);
      return 'failed';
    }
  }

  /** libvirt says the VM does not exist: its entry goes, nothing is worked. */
  private gone(): void {
    this.after = 'none';
    removeEntry(this.deps, this.vm);
    this.step('error', 'vm_gone');
  }

  /** Steps 3 (the waiting) to 6: wait for the VM to go off, maybe switch it off hard, then the work. */
  private async holdAndWork(work: (held: VmHeld, signal: AbortSignal) => Promise<void>): Promise<VmHoldEnd> {
    if (this.after === 'watch') {
      // The app sent the shutdown: wait for it.
      const seen = await this.waitOff(true);
      if (seen === 'aborted') return this.abortedEnd();
      if (seen === 'gone') {
        await lockOf(this.turn.uuid, async () => this.gone());
        return 'not_worked';
      }
      if (seen === 'off') {
        this.after = 'start';
        this.step('info', 'vm_shut_down', { seconds: this.shownSeconds() });
      } else if (!(await this.forceOff())) {
        return 'not_worked';
      }
    } else if (this.shuttingDownByItself) {
      // In shutdown by itself: wait for it without a shutdown of the app's own.
      const seen = await this.waitOff(false);
      if (seen === 'aborted') return this.abortedEnd();
      if (seen === 'gone') {
        this.step('error', 'vm_gone');
        return 'not_worked';
      }
      if (seen === 'timeout') {
        // Nothing of the app's own to undo: no entry, no watcher.
        this.step('error', 'vm_shutdown_timeout', { minutes: this.waitMinutes() });
        return 'not_worked';
      }
      // Off now: on the crash list it counts as „lief vorher" (VP18), as when it was found off.
      await lockOf(this.turn.uuid, async () => {
        this.offFound(this.deps.stoppedUnits.list('vm').some((entry) => entry.unitId === this.turn.uuid));
      });
    }
    this.phase(null);
    if (this.aborted()) return this.abortedEnd();
    const held: VmHeld = {
      startedMeanwhile: () => this.startedMeanwhile(),
      keepOff: () => {
        this.keptOff = true;
      },
      startAtEnd: () => {
        this.startWanted = true;
      },
    };
    await work(held, this.anySignal);
    return 'done';
  }

  /**
   * After the wait without the VM off: with the switch (or for a restore, VD27) `destroy`; true when the VM is off
   * now. Without it, or when `destroy` fails: vm_shutdown_timeout, and the watcher takes over (after = 'watch').
   */
  private async forceOff(): Promise<boolean> {
    const minutes = this.waitMinutes();
    if (!(this.turn.forceOff || this.options.forceAfterWait) || this.aborted()) {
      if (!this.aborted()) this.step('error', 'vm_shutdown_timeout', { minutes });
      return false;
    }
    const outcome = await lockOf(this.turn.uuid, async (): Promise<'done' | 'not_running' | 'gone' | 'skipped' | { failed: unknown }> => {
      // A cancel (or a stop of the app) while waiting for the lock: after „Abbrechen" there is never a destroy
      // (Design 6). The end goes to the watcher, or to the last look at a stop of the app.
      if (this.aborted()) return 'skipped';
      try {
        // A cancel does not end a destroy under way; a stop of the app does (the entry stays for the next start).
        return await this.deps.engine.destroy(this.turn.uuid, limitSignal(this.limits.virshDestroyMs, this.stopSignal));
      } catch (err) {
        if (isKind(err, 'not_found')) {
          this.gone();
          return 'gone';
        }
        if (isKind(err, 'not_running')) return 'not_running';
        return { failed: err };
      }
    });
    if (outcome === 'gone' || outcome === 'skipped') return false;
    if (outcome === 'done') {
      this.after = 'start';
      this.step('warning', 'vm_forced_off', { minutes });
      return true;
    }
    if (outcome === 'not_running') {
      // It went off by itself just now.
      this.after = 'start';
      this.step('info', 'vm_shut_down', { seconds: this.shownSeconds() });
      return true;
    }
    this.log(`VM: ${this.turn.name} nicht hart ausgeschaltet (${errorForLog(outcome.failed)})`);
    if (!this.stopSignal.aborted) this.step('error', 'vm_shutdown_timeout', { minutes }, detailOf(outcome.failed));
    return false;
  }

  /**
   * Looks at the state every shutdownPollMs until the VM is off or the wait (waitSeconds × 1000 × shutdownWaitScale)
   * is over; with `own` sends the shutdown again every shutdownResendMs. A look without an answer is no news. Ends
   * at once on a cancel or a stop of the app.
   */
  private async waitOff(own: boolean): Promise<'off' | 'gone' | 'timeout' | 'aborted'> {
    const waitMs = this.waitMs();
    const began = this.waitBeganMs;
    let lastSend = began;
    const poll = Math.max(1, this.limits.shutdownPollMs);
    // Only a guard against a clock that does not move; the time decides.
    const maxLooks = 2 * Math.ceil(waitMs / poll) + 10;
    this.phase('shutting_down', 0);
    for (let looks = 0; ; looks++) {
      if (this.aborted()) return 'aborted';
      const elapsed = this.now().getTime() - began;
      if (elapsed >= waitMs || looks >= maxLooks) return 'timeout';
      await this.sleep(Math.min(poll, waitMs - elapsed), this.anySignal);
      if (this.aborted()) return 'aborted';
      const seen = await lockOf(this.turn.uuid, () => this.look());
      const at = this.now().getTime();
      this.phase('shutting_down', at - began);
      if (seen === 'off' || seen === 'gone') return seen;
      if (own && at - lastSend >= this.limits.shutdownResendMs && at - began < waitMs && !this.aborted()) {
        // VD13: a guest that missed the first signal (a lock screen) gets another one.
        lastSend = at;
        const answer = await lockOf(this.turn.uuid, () => this.sendShutdown());
        if (answer === 'not_running') return 'off';
        if (answer === 'gone') return 'gone';
      }
    }
  }

  private async look(): Promise<'off' | 'gone' | 'on' | 'unknown'> {
    try {
      const state = await this.deps.engine.state(this.turn.uuid, limitSignal(this.limits.virshCallMs, this.signal, this.stopSignal));
      return state === 'shut off' ? 'off' : 'on';
    } catch (err) {
      if (isKind(err, 'not_found')) return 'gone';
      this.log(`VM: Zustand von ${this.turn.name} nicht gelesen (${errorForLog(err)})`);
      return 'unknown';
    }
  }

  /** Step 6 (VD42): the VM runs, though the app did not start it. Told once; its entry goes (libvirt shows it running). */
  private async startedMeanwhile(): Promise<boolean> {
    if (this.toldStarted) return false;
    return lockOf(this.turn.uuid, async () => {
      let state: VmRunState;
      try {
        state = await this.deps.engine.state(this.turn.uuid, limitSignal(this.limits.virshCallMs, this.signal, this.stopSignal));
      } catch (err) {
        this.log(`VM: Zustand von ${this.turn.name} nach dem Backup nicht gelesen (${errorForLog(err)})`);
        return false;
      }
      if (state === 'shut off' || state === 'no state' || state === 'unknown') return false;
      this.toldStarted = true;
      // Someone else started it: nothing is started at the end. Its entry goes now; if the store fails, the start at
      // the end answers „läuft schon" and takes it then.
      if (this.after === 'start' && removeEntry(this.deps, this.vm)) this.after = 'none';
      return true;
    });
  }

  // --- the end: step 7, the watcher, or nothing ---

  /** Never throws. */
  private async settle(): Promise<void> {
    try {
      if (this.after === 'start') {
        await lockOf(this.turn.uuid, () => this.startOrKeepOff());
      } else if (this.after === 'watch') {
        if (this.stopSignal.aborted) await lockOf(this.turn.uuid, () => this.lastLookAtStop());
        else this.startWatcher();
      } else if (this.startWanted && !this.keptOff && !this.toldStarted) {
        // VP28: a restore that wants the VM running at the end, though it was off before.
        await lockOf(this.turn.uuid, () => this.startOrKeepOff());
      }
    } catch (err) {
      this.log(`VM: Start von ${this.turn.name} unerwartet beendet (${errorForLog(err)})`);
    } finally {
      this.phase(null);
    }
  }

  /** Under the VM's lock. keepOff: the entry leaves the list unstarted (VD32). Otherwise the start (step 7). */
  private async startOrKeepOff(): Promise<void> {
    if (this.keptOff) {
      if (this.after === 'start') removeEntry(this.deps, this.vm);
      this.log(`VM: ${this.turn.name} bleibt auf Wunsch des Laufs aus; nicht gestartet`);
      return;
    }
    // At a stop of the app: one start at once, no second try.
    const outcome = await startLocked(this.deps, this.vm, this.record, this.stopSignal);
    if (outcome === 'already_running' && !this.toldStarted) this.step('warning', 'vm_started_meanwhile');
  }

  /** Stopp der App while it shuts down: off now → one start at once; still shutting down → nothing, the entry stays. */
  private async lastLookAtStop(): Promise<void> {
    let state: VmRunState;
    try {
      state = await this.deps.engine.state(this.turn.uuid, limitSignal(this.limits.virshCallMs));
    } catch (err) {
      this.log(`VM: Zustand von ${this.turn.name} beim Stopp der App nicht gelesen (${errorForLog(err)}); der Eintrag bleibt`);
      return;
    }
    if (state !== 'shut off') {
      this.log(`VM: ${this.turn.name} fährt noch herunter; der Eintrag bleibt für den nächsten Start der App`);
      return;
    }
    this.after = 'start';
    await this.startOrKeepOff();
  }

  /** VD14: the watcher after giving up. The run does not wait for it. */
  private startWatcher(): void {
    this.watching = true;
    const stop = new AbortController();
    watcherStops.add(stop);
    const run = this.watch(stop.signal).finally(() => {
      watcherStops.delete(stop);
      watcherRuns.delete(run);
      unclaim(this.token, this.turn.uuid);
    });
    watcherRuns.add(run);
  }

  /**
   * Until stoppedAt + 2 × wait × scale + VM_GIVE_UP_WINDOW_EXTRA_MS (VP12: only the wait is scaled, as in the pass
   * over the list), every giveUpWatchPollMs, under the VM's lock, while the entry is still this hold's: off → its
   * start; gone → the entry goes; running after the end of the window → the entry goes. While another hold has the VM
   * the look is skipped and the watching goes on (that hold may never take the entry over). Without sure knowledge at
   * the end the entry stays and the pass over the list is asked for. A stop of the app ends it without touching the
   * entry. Never throws, writes no step (the run may have ended): `late` tells the caller what came of its start or
   * that the VM is gone (VP11); a start without an answer kicks the pass over the list, which reports it.
   */
  private async watch(stop: AbortSignal): Promise<void> {
    const scale = this.limits.shutdownWaitScale;
    const windowEnd = this.stoppedAtMs + 2 * this.turn.waitSeconds * 1000 * scale + VM_GIVE_UP_WINDOW_EXTRA_MS;
    const poll = Math.max(1, this.limits.giveUpWatchPollMs);
    const maxLooks = 2 * Math.ceil(Math.max(0, windowEnd - this.now().getTime()) / poll) + 10;
    this.log(`VM: ${this.turn.name} fuhr nicht rechtzeitig herunter; die App sieht weiter nach`);
    let handOver = true;
    try {
      for (let looks = 0; looks < maxLooks; looks++) {
        const left = windowEnd - this.now().getTime();
        await this.sleep(left > 0 ? Math.min(poll, left) : poll, stop);
        if (stop.aborted) {
          handOver = false;
          return;
        }
        const verdict = await lockOf(this.turn.uuid, () => this.watchLook(stop, windowEnd));
        if (verdict === 'done' || verdict === 'stopped') {
          handOver = false;
          return;
        }
        if (verdict === 'not_ours') {
          handOver = false;
          this.log(`VM: ${this.turn.name} gehört jetzt einem anderen Lauf; die App sieht hier nicht mehr nach`);
          return;
        }
        if (this.now().getTime() >= windowEnd) break;
      }
      this.log(`VM: über ${this.turn.name} weiß die App nichts Sicheres; der Eintrag bleibt auf der Absturzliste`);
    } catch (err) {
      this.log(`VM: Nachsehen bei ${this.turn.name} unerwartet beendet (${errorForLog(err)})`);
    } finally {
      if (handOver && !stop.aborted) kick(this.deps);
    }
  }

  /** One look of the watcher, under the VM's lock. */
  private async watchLook(stop: AbortSignal, windowEnd: number): Promise<'done' | 'stopped' | 'not_ours' | 'unknown'> {
    if (stop.aborted) return 'stopped';
    try {
      const mine = this.deps.stoppedUnits.list('vm').some((entry) => entry.unitId === this.turn.uuid && entry.runId === this.turn.runId);
      if (!mine) return 'not_ours';
    } catch {
      return 'unknown';
    }
    // Another hold has the VM: skip this look, keep watching. It ends the watching only by taking the entry over.
    if (heldByOther(this.token, this.turn.uuid)) return 'unknown';
    let state: VmRunState;
    try {
      state = await this.deps.engine.state(this.turn.uuid, limitSignal(this.limits.virshCallMs, stop));
    } catch (err) {
      if (stop.aborted) return 'stopped';
      if (isKind(err, 'not_found')) {
        removeEntry(this.deps, this.vm);
        this.log(`VM: ${this.turn.name} gibt es nicht mehr; die App sieht nicht mehr nach`);
        this.tellLate('gone');
        return 'done';
      }
      this.log(`VM: Zustand von ${this.turn.name} nicht gelesen (${errorForLog(err)})`);
      return 'unknown';
    }
    if (stop.aborted) return 'stopped';
    if (state === 'shut off') {
      const outcome = await startLocked(this.deps, this.vm, this.quietRecord(), stop);
      if (outcome === 'started') {
        this.log(`VM: ${this.turn.name} fuhr nach dem Aufgeben doch noch herunter; die App hat sie wieder gestartet`);
      }
      // already running: nothing to tell; no answer: the pass over the list was asked for and reports it.
      if (outcome === 'started' || outcome === 'gone' || outcome === 'failed') this.tellLate(outcome);
      // started, already running, gone, refused twice: the entry is settled; no answer: it stays and the pass over the
      // list was asked for.
      return 'done';
    }
    if (RUNNING.includes(state) && this.now().getTime() >= windowEnd) {
      // Seen running at the end of the window: the app no longer starts it when it goes off (VD14).
      removeEntry(this.deps, this.vm);
      this.log(`VM: ${this.turn.name} läuft weiter; die App sieht nicht mehr nach`);
      return 'done';
    }
    return 'unknown';
  }

  /** VP11: what came of the watcher's start; the caller writes the step. Never throws. */
  private tellLate(outcome: 'started' | 'gone' | 'failed'): void {
    try {
      this.deps.late?.({ itemId: this.turn.itemId, uuid: this.turn.uuid, name: this.turn.name }, outcome);
    } catch (err) {
      this.log(`VM: Ergebnis des späten Starts von ${this.turn.name} nicht gemeldet (${errorForLog(err)})`);
    }
  }

  /** The record of the watcher: the run may have ended, so its steps only go to the log. */
  private quietRecord(): VmHoldRecord {
    return {
      step: (_level, code, itemName) => this.log(`VM: ${itemName}: ${code}`),
      phase: () => undefined,
    };
  }

  // --- small parts ---

  private waitMs(): number {
    return this.turn.waitSeconds * 1000 * this.limits.shutdownWaitScale;
  }

  private waitMinutes(): number {
    return Math.max(1, Math.round(this.turn.waitSeconds / 60));
  }

  /** The seconds of the shutdown as the owner reads them: scaled back like the wait (the demo waits 1/60). */
  private shownSeconds(): number {
    return this.scaledSeconds(this.now().getTime() - this.waitBeganMs);
  }

  private scaledSeconds(ms: number): number {
    const scale = this.limits.shutdownWaitScale > 0 ? this.limits.shutdownWaitScale : 1;
    return Math.round(ms / 1000 / scale);
  }

  private aborted(): boolean {
    return this.signal.aborted || this.stopSignal.aborted;
  }

  private abortedEnd(): 'cancelled' | 'interrupted' {
    return this.stopSignal.aborted ? 'interrupted' : 'cancelled';
  }

  private step(level: StepLevel, code: StepCode, data: Record<string, string | number | null> = {}, detail: string | null = null): void {
    safeStep(this.deps, this.record, level, code, this.turn.name, data, detail);
  }

  private phase(phase: 'shutting_down' | null, elapsedMs?: number): void {
    if (phase === null) safePhase(this.record, null, null);
    else safePhase(this.record, phase, this.turn.name, { seconds: this.scaledSeconds(elapsedMs ?? 0), waitSeconds: this.turn.waitSeconds });
  }

  private log(line: string): void {
    safeLog(this.deps, line);
  }
}
