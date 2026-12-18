import type { AreaKind, RunScope, Schedule } from '../api-types.ts';
import type { RunQueue } from '../runs/queue.ts';
import { AREA_KINDS, targetScope } from '../runs/scope-areas.ts';
import type { AreaStore } from '../store/areas.ts';
import type { ItemStore } from '../store/items.ts';
import type { PairStore } from '../store/pairs.ts';
import type { RunStore } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { TargetKindRow, TargetKindStore } from '../store/target-kinds.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { TARGET_DAILY_CHECK_MS, TARGET_RECHECK_MS } from '../limits.ts';
import { compareRunOrder } from '../targets/kinds.ts';
import type { TargetHealth } from '../targets/service.ts';
import { nextDue } from './next.ts';
import { DEFAULT_SCHEDULE_SETTING, defaultSchedule, taktsOf, type Takt } from './target-schedule.ts';
import { usbPresence, UsbReturn, type Presence } from './usb-return.ts';

export const TICK_MS = 30_000;
/** After the start, a missed run waits this long, so the app has settled first. */
export const CATCH_UP_DELAY_MS = 120_000;
/** '0' means off; anything else, also no value, means on. */
export const CATCH_UP_SETTING = 'catch_up_missed';

const UPLOADS: RunScope = { kind: 'uploads' };

/** The kinds in a log line, as the page names them. */
const KIND_NAMES: Record<AreaKind, string> = { folders: 'Ordner', docker: 'Docker', vms: 'VMs' };

/** Every set of kinds a run of a target can hold, the largest first. */
const KIND_SETS: readonly (readonly AreaKind[])[] = [
  AREA_KINDS, ['folders', 'docker'], ['folders', 'vms'], ['docker', 'vms'], ['folders'], ['docker'], ['vms'],
];

/** A takt that is due in this tick: its stored due time and the next one after now. */
interface DueTakt { takt: Takt; at: string; next: string }

export interface SchedulerDeps {
  targets: Pick<TargetStore, 'list' | 'get' | 'setDue' | 'missedAreas' | 'setMissedAt'>;
  /**
   * Etappe 9 (Design 4): the schedules of their own per target and kind; main.ts gives the one store of the app.
   * Without it no target has a takt of a kind: everything runs as before schema 13.
   */
  targetKinds?: Pick<TargetKindStore, 'list' | 'setDue'>;
  items: Pick<ItemStore, 'list'>;
  areas: Pick<AreaStore, 'defaultTargets'>;
  pairs: Pick<PairStore, 'resumable'>;
  runs: Pick<RunStore, 'newest' | 'newestOfTarget'>;
  queue: Pick<RunQueue, 'enqueue' | 'has'>;
  settings: Pick<SettingsStore, 'get'>;
  /** The clock of the scheduler. */
  now?: () => Date;
  /** Calls `callback` every `ms` until the returned function is called. */
  setTicker?: (callback: () => void, ms: number) => () => void;
  /**
   * The daily check of a used target (TargetService.check, which notes its answer, Design 5.2); with it the sign-in
   * of OneDrive and Google Drive is checked. May throw or reject.
   */
  connectionCheck?: (id: string) => Promise<TargetHealth>;
  /**
   * Whether a USB-Platte is there again (usb-return.ts, usbPresence with the file system as the app asks it); without
   * it usbPresence without asking the file system, as TargetService without fileSystemType.
   */
  usbPresence?: (location: string) => Promise<Presence>;
  log?: (line: string) => void;
  /**
   * Nothing works and no run holds the crash list (main.ts: notifier.ts quietOf, the queue is idle and no entry is held
   * by a run or younger than 30 minutes). Without it the app is never quiet, so there is no daily check (Design 5.2, 16).
   */
  quiet?: () => boolean;
}

const startTicker = (callback: () => void, ms: number): (() => void) => {
  const timer = setInterval(callback, ms);
  // The ticker never keeps the process alive.
  timer.unref();
  return () => clearInterval(timer);
};

/** The name of a target in a log line, in German quotation marks; a name is no path. */
const quoted = (target: Pick<Target, 'name'>): string => `\u201e${target.name}\u201c`;

/** Name and, where there is one, the code of an error; never its message, which may hold paths or secrets. */
function nameOf(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && code !== '' ? `${err.name} (${code})` : err.name;
}

export class Scheduler {
  private readonly deps: SchedulerDeps;
  private readonly now: () => Date;
  private startedAt: number;
  private stopTicker: (() => void) | null = null;
  /** Per takt (Takt.key: the target's id, or `<id>:<kind>`), the due time whose failure was logged already. */
  private readonly logged = new Map<string, string>();
  /**
   * Per takt (Takt.key), the stored due time that was enqueued already in this process, whatever became of the write
   * that followed.
   */
  private readonly enqueued = new Map<string, string>();
  /** Per target, the failure of a tick that was logged already; cleared when a tick works again. */
  private readonly failed = new Map<string, string>();
  /** Per takt (Takt.key), the damaged stored schedule that was logged already (kept, never logged). */
  private readonly damaged = new Map<string, string>();
  /**
   * Per target, when its daily check was last started (memory only: a restart starts afresh); blocks the same target
   * for TARGET_RECHECK_MS, also when the check threw.
   */
  private readonly checkStarted = new Map<string, number>();
  /** The target whose daily check is out now: never more than one. */
  private readonly checking = new Set<string>();
  /** Per target, the failure of a connection check that was logged already; cleared when a check works again. */
  private readonly checkFailed = new Map<string, string>();
  /**
   * The Google Drive targets whose refused access (client_refused) was logged already; forgotten by a check that
   * answers without it, not by one that throws. Memory only, as the refusal is never stored (Spec G11): after a
   * restart the first refusal is said again.
   */
  private readonly refusedTold = new Set<string>();
  /** The failure to read the entries for the daily check that was logged already; cleared when they are read again. */
  private checkOutside: string | null = null;
  /** Set by stop(): a check still out then writes nothing. */
  private stopped = false;
  /** The run 'uploads' was looked at (and queued, where an upload had begun) in this start. */
  private uploadsHandled = false;
  /** The failure outside the targets (their list) that was logged already; cleared when a tick works again. */
  private failedOutside: string | null = null;
  /** The catch-up of the USB-Platten a run by schedule found missing. */
  private readonly usbReturn: UsbReturn;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.startedAt = this.now().getTime();
    this.usbReturn = new UsbReturn({
      presence: deps.usbPresence ?? ((location) => usbPresence(location)),
      catchUp: (id) => this.catchUpUsb(id),
      log: (line) => this.log(line),
    });
  }

  /** Notes the start time, prepares the catch-up, ticks once and then every TICK_MS. */
  start(): void {
    if (this.stopTicker !== null) return;
    this.startedAt = this.now().getTime();
    this.stopped = false;
    this.uploadsHandled = false;
    this.usbReturn.start();
    try {
      for (const target of this.deps.targets.list()) {
        try {
          this.prepareCatchUp(target);
        } catch (err) {
          this.logFailure(target.id, `Nachholen für ${quoted(target)} nicht vorbereitet: ${nameOf(err)}`);
        }
      }
    } catch (err) {
      this.logOutside(`Nachholen nicht vorbereitet: ${nameOf(err)}`);
    }
    this.tick();
    this.stopTicker = (this.deps.setTicker ?? startTicker)(() => this.tick(), TICK_MS);
  }

  /** Never throws: a failure of one target is logged with its name, the others go on. */
  tick(): void {
    let now: Date;
    try {
      now = this.now();
    } catch (err) {
      this.log(`Zeitplaner ohne Uhr: ${nameOf(err)}`);
      return;
    }
    // A clock set back: what was due before the start must not count as missed.
    if (now.getTime() < this.startedAt) this.startedAt = now.getTime();
    let targets: Target[];
    let overall: Schedule | null;
    try {
      // The targets in the order of the runs: the house first, then by age. Each is checked, the due ones are queued in that order.
      targets = this.deps.targets.list().sort(compareRunOrder);
      overall = defaultSchedule(this.deps.settings);
    } catch (err) {
      this.logOutside(`Zeitplan nicht gelesen: ${nameOf(err)}`);
      return;
    }
    this.failedOutside = null;
    const present = new Set(targets.map((target) => target.id));
    // A key of a takt of a kind (`<id>:<kind>`) belongs to its target.
    const ofPresent = (key: string): boolean =>
      present.has(key) || AREA_KINDS.some((kind) => key.endsWith(`:${kind}`) && present.has(key.slice(0, -kind.length - 1)));
    for (const map of [this.logged, this.enqueued, this.failed, this.damaged, this.checkStarted, this.checkFailed, this.refusedTold]) {
      for (const key of [...map.keys()]) if (!ofPresent(key)) map.delete(key);
    }
    for (const target of targets) {
      try {
        this.tickTarget(target, now, overall);
        this.failed.delete(target.id);
      } catch (err) {
        this.logFailure(target.id, `Zeitplan für ${quoted(target)} fehlgeschlagen: ${nameOf(err)}`);
      }
    }
    // Never waits: each look runs on its own, and queues its run when it finds the disk back.
    this.usbReturn.look(targets);
    this.dailyCheck(targets, now);
    this.queueUploads(now);
  }

  stop(): void {
    this.stopped = true;
    this.usbReturn.stop();
    this.stopTicker?.();
    this.stopTicker = null;
  }

  /**
   * The daily check (Design 5.2, 16, ZD10): while the app is quiet and no check is out, at most one target per tick, in
   * the order of the runs: one a switched-on entry ticks (OneDrive and Google Drive also unticked, so that their sign-in
   * stays alive), neither a USB disk nor a NAS or PC, that neither a run nor a check reached for TARGET_DAILY_CHECK_MS;
   * or one whose single check did not reach it, again after TARGET_RECHECK_MS. Never throws.
   */
  private dailyCheck(targets: Target[], now: Date): void {
    const check = this.deps.connectionCheck;
    if (check === undefined || this.checking.size > 0) return;
    let quiet: boolean;
    try {
      quiet = this.deps.quiet?.() === true;
    } catch {
      // Not known to be quiet: no check this tick.
      return;
    }
    if (!quiet) return;
    let used: Set<string>;
    try {
      used = new Set(this.deps.items.list()
        .filter((item) => (item.kind === 'folders' || item.kind === 'docker' || item.kind === 'vms') && item.enabled)
        .flatMap((item) => item.targetIds));
    } catch (err) {
      const line = `Verbindungsprüfung nicht gestartet: ${nameOf(err)}`;
      if (this.checkOutside !== line) this.log(line);
      this.checkOutside = line;
      return;
    }
    this.checkOutside = null;
    for (const target of targets) {
      try {
        // A sign-in at Microsoft or Google that nothing uses would expire unseen: those are checked unused as well.
        const signIn = target.kind === 'onedrive' || target.kind === 'gdrive';
        if (target.kind === 'usb' || target.kind === 'nas' || (!used.has(target.id) && !signIn) || !this.checkDue(target, now)) continue;
        this.startCheck(target, now, check);
        return;
      } catch (err) {
        // Not marked: the next target may go in this tick.
        this.logCheckFailure(target.id, `Verbindungsprüfung für ${quoted(target)} nicht gestartet: ${nameOf(err)}`);
      }
    }
  }

  /**
   * Whether the daily check of the target is due. A time later than now (the clock was ahead when it was stored) counts
   * as due, never as fresh: it would block the check until the clock caught up. An attempt noted later than now (the
   * clock was set back) does not block: the retry counts from the new time.
   */
  private checkDue(target: Target, now: Date): boolean {
    const at = now.getTime();
    const started = this.checkStarted.get(target.id);
    if (started !== undefined && started <= at && at - started < TARGET_RECHECK_MS) return false;
    const last = target.lastCheckAt === null ? Number.NaN : Date.parse(target.lastCheckAt);
    if (Number.isNaN(last) || last > at || at - last > TARGET_DAILY_CHECK_MS) return true;
    // Not reached once: the second check 30 minutes later decides (Design 5.2).
    return target.reachProblem === 'unreachable' && target.unreachableChecks === 1 && at - last >= TARGET_RECHECK_MS;
  }

  /**
   * Starts the check without await, so a tick never waits for it; whatever it does ends here (never an unhandled
   * rejection). The service notes the answer; here only the lines of the log.
   */
  private startCheck(target: Target, now: Date, check: (id: string) => Promise<TargetHealth>): void {
    // Everything that can throw comes before the target is marked.
    const wasExpired = target.signin === 'expired';
    const id = target.id;
    const label = quoted(target);
    const atGoogle = target.kind === 'gdrive';
    this.checkStarted.set(id, now.getTime());
    this.checking.add(id);
    void (async () => {
      try {
        const health = await check(id);
        this.checkFailed.delete(id);
        if (!this.stopped && health.problem === 'signin_expired' && !wasExpired) {
          this.log(`Verbindungsprüfung: Die Anmeldung bei ${atGoogle ? 'Google' : 'Microsoft'} für ${label} ist abgelaufen.`);
        }
        // Never stored, so once per change by memory (F36); only Google Drive has it.
        if (health.problem !== 'client_refused' || !atGoogle) {
          this.refusedTold.delete(id);
        } else if (!this.stopped && !this.refusedTold.has(id)) {
          this.refusedTold.add(id);
          this.log(`Verbindungsprüfung: Google lehnt den Zugang der App für ${label} ab.`);
        }
      } catch (err) {
        if (!this.stopped) this.logCheckFailure(id, `Verbindungsprüfung für ${label} fehlgeschlagen: ${nameOf(err)}`);
      } finally {
        this.checking.delete(id);
      }
    })();
  }

  /**
   * A USB-Platte that a run by schedule found missing is there again: its run by schedule, once, whatever „Verpasste
   * Backups nachholen" says (the owner's decision). Etappe 9 (E9-6, R5): the run holds the kinds whose planned run missed
   * the disk (missed_areas; none stored: all three, so a disk missed before the update catches up the whole run as
   * before). A missed kind that no switched-on entry ticks is no longer missed (R5: else the disk stayed yellow for
   * ever); only those kinds are taken out, never the others, and only when this call queues nothing (R1-M1). Nothing
   * is queued while it is no longer missed, while no switched-on entry of a missed kind ticks it, or while runs of it
   * that work or wait hold every missed kind (they reach it); one that holds a part leaves the rest to this run. Throws
   * as the queue does.
   */
  private catchUpUsb(id: string): void {
    if (this.stopped) return;
    const { targets, queue } = this.deps;
    const target = targets.get(id);
    if (target === null || target.missedAt === null) return;
    const missed = targets.missedAreas(id) ?? [...AREA_KINDS];
    const ticked = this.tickedKinds(id);
    const gone = missed.filter((kind) => !ticked.has(kind));
    const left = this.notCovered(id, missed);
    if (!left.some((kind) => ticked.has(kind))) {
      // Only when nothing is queued (R1-M1): a queued run that reaches the disk clears its kinds itself, and one that
      // never reaches it leaves the next catch-up the same scope. The kinds given explicitly: without them every missed
      // kind would be taken out.
      if (gone.length > 0) targets.setMissedAt(id, null, gone);
      return;
    }
    queue.enqueue('schedule', targetScope(id, left));
    this.log('Eine USB-Platte ist wieder eingehängt; die App holt ihr Backup nach.');
  }

  /** The kinds of the switched-on entries (of the three kinds) that tick the target. */
  private tickedKinds(targetId: string): Set<AreaKind> {
    const kinds = new Set<AreaKind>();
    for (const item of this.deps.items.list()) {
      if ((item.kind === 'folders' || item.kind === 'docker' || item.kind === 'vms') && item.enabled && item.targetIds.includes(targetId)) {
        kinds.add(item.kind);
      }
    }
    return kinds;
  }

  /**
   * The kinds of `wanted` that no run of the target holds that works or waits (queue.has, which compares the whole set
   * of kinds), in the order of AREA_KINDS. A run that holds a kind takes it, as a run of the target took a due time
   * before schema 13 (it reaches the target): nothing is queued twice for it.
   */
  private notCovered(targetId: string, wanted: readonly AreaKind[]): AreaKind[] {
    const covered = new Set<AreaKind>();
    for (const set of KIND_SETS) {
      if (!set.some((kind) => wanted.includes(kind) && !covered.has(kind))) continue;
      if (this.deps.queue.has(targetScope(targetId, set))) for (const kind of set) covered.add(kind);
    }
    return AREA_KINDS.filter((kind) => wanted.includes(kind) && !covered.has(kind));
  }

  /** A failure of the connection check is said once; the line is forgotten when a check works again. */
  private logCheckFailure(id: string, line: string): void {
    if (this.checkFailed.get(id) === line) return;
    this.checkFailed.set(id, line);
    this.log(line);
  }

  /** A failure that repeats at every tick is said once. */
  private logFailure(id: string, line: string): void {
    if (this.failed.get(id) === line) return;
    this.failed.set(id, line);
    this.log(line);
  }

  private logOutside(line: string): void {
    if (this.failedOutside === line) return;
    this.failedOutside = line;
    this.log(line);
  }

  private log(line: string): void {
    try {
      this.deps.log?.(line);
    } catch {
      // Nothing is left to tell.
    }
  }

  /** Once per start, after the targets of that tick and the catch-up delay: the begun first uploads go on. */
  private queueUploads(now: Date): void {
    if (this.uploadsHandled || now.getTime() < this.startedAt + CATCH_UP_DELAY_MS) return;
    this.uploadsHandled = true;
    try {
      if (this.deps.pairs.resumable().length > 0) this.deps.queue.enqueue('resume', UPLOADS);
    } catch (err) {
      this.log(`Hochladen nicht fortgesetzt: ${nameOf(err)}`);
    }
  }

  /** The takts of the target (Design 4): its base takt first, then one per kind with a schedule of its own. */
  private taktsOf(target: Target, overall: Schedule | null): { takts: Takt[]; rows: TargetKindRow[] } {
    const rows = this.deps.targetKinds?.list(target.id) ?? [];
    return { takts: taktsOf(target, rows, overall), rows };
  }

  /** Stores a due time of the takt: the base takt's at the target, a kind's in its row of target_kinds. */
  private setTaktDue(targetId: string, takt: Takt, due: { nextDueAt?: string | null; lastScheduledAt?: string | null }): void {
    if (takt.own === null) this.deps.targets.setDue(targetId, due);
    else this.deps.targetKinds?.setDue(targetId, takt.own, due);
  }

  /**
   * Per takt (Design 4): the newest scheduled run of the target that holds a kind of the takt was cut off after the
   * takt's last schedule time and no past due time of the takt waits: the takt is due again. The area's run from before
   * schema 5 counts for the base takt only. A base takt without kinds has no run of its own.
   */
  private prepareCatchUp(target: Target): void {
    if (this.deps.settings.get(CATCH_UP_SETTING) === '0') return;
    const { takts } = this.taktsOf(target, defaultSchedule(this.deps.settings));
    for (const takt of takts) {
      if (takt.kinds.length === 0) continue;
      const stored = takt.nextDueAt === null ? Number.NaN : Date.parse(takt.nextDueAt);
      if (stored < this.startedAt) continue; // a past due time catches up by itself
      let newest = this.deps.runs.newestOfTarget('schedule', target.id, takt.kinds);
      // Before schema 5 the run was the area's: while the target has none of its own, that one counts, but only for a
      // target made before it was queued (one added later never had that run).
      if (takt.own === null && newest === null && this.deps.areas.defaultTargets('folders').includes(target.id)) {
        const areaRun = this.deps.runs.newest('schedule', { kind: 'area', area: 'folders' });
        if (areaRun !== null && Date.parse(target.createdAt) <= Date.parse(areaRun.queuedAt)) newest = areaRun;
      }
      if (newest === null || newest.result !== 'interrupted') continue;
      const queued = Date.parse(newest.queuedAt);
      const last = takt.lastScheduledAt === null ? Number.NaN : Date.parse(takt.lastScheduledAt);
      if (Number.isNaN(queued) || !(Number.isNaN(last) || queued >= last)) continue;
      // One millisecond on: once handled, the run is no longer "at or after" lastScheduledAt.
      this.setTaktDue(target.id, takt, { nextDueAt: new Date(queued + 1).toISOString() });
    }
  }

  /** The stored text a damaged schedule comes from, so that a changed one is said again. */
  private damagedValue(target: Target, takt: Takt, rows: readonly TargetKindRow[]): string {
    if (takt.own !== null) return `kind:${JSON.stringify(rows.find((row) => row.kind === takt.own)?.schedule) ?? ''}`;
    if (target.schedule === null) return `overall:${this.deps.settings.get(DEFAULT_SCHEDULE_SETTING) ?? ''}`;
    return `own:${JSON.stringify(target.schedule) ?? ''}`;
  }

  /**
   * Design 4: each takt of the target goes through the steps 1 to 4 of before (by hand, nothing stored, still ahead,
   * missed before the start); the takts that are due then become one run of the target (E9-2, queueDue).
   */
  private tickTarget(target: Target, now: Date, overall: Schedule | null): void {
    const { takts, rows } = this.taktsOf(target, overall);
    this.forgetTakts(target.id, takts);
    const due: DueTakt[] = [];
    for (const takt of takts) {
      const found = this.dueOf(target, takt, rows, now);
      if (found !== null) due.push(found);
    }
    if (due.length > 0) this.queueDue(target, due);
  }

  /** The marks of a takt of a kind that no longer has a schedule of its own are dropped. */
  private forgetTakts(targetId: string, takts: readonly Takt[]): void {
    for (const kind of AREA_KINDS) {
      const key = `${targetId}:${kind}`;
      if (takts.some((takt) => takt.key === key)) continue;
      this.logged.delete(key);
      this.enqueued.delete(key);
      this.damaged.delete(key);
    }
  }

  /** The steps 1 to 4 of one takt: null while it is not due; else its stored due time and the next one. */
  private dueOf(target: Target, takt: Takt, rows: readonly TargetKindRow[], now: Date): DueTakt | null {
    const setDue = (due: { nextDueAt?: string | null; lastScheduledAt?: string | null }): void => this.setTaktDue(target.id, takt, due);
    // Never call nextDue with anything but what scheduleOf made of the stored value (taktsOf did).
    const schedule = takt.schedule;
    // 1. By hand only. A damaged schedule is said once per stored value; a base takt without kinds runs nothing anyway.
    if (schedule === null && (takt.own !== null || takt.kinds.length > 0)) {
      const value = this.damagedValue(target, takt, rows);
      if (this.damaged.get(takt.key) !== value) {
        this.damaged.set(takt.key, value);
        this.log(takt.own === null
          ? `Zeitplan für ${quoted(target)} ist beschädigt, nichts läuft nach Plan. Stell ihn in den Einstellungen neu ein.`
          : `Zeitplan für ${quoted(target)} (${KIND_NAMES[takt.own]}) ist beschädigt, nichts läuft nach Plan. Stell ihn in den Einstellungen neu ein.`);
      }
    }
    if (schedule === null || schedule.kind === 'manual') {
      if (takt.nextDueAt !== null) setDue({ nextDueAt: null });
      return null;
    }
    // 2. Nothing stored, or later than the next one (the clock was set back).
    const first = nextDue(schedule, now);
    if (first === null) {
      if (takt.nextDueAt !== null) setDue({ nextDueAt: null });
      return null;
    }
    const stored = takt.nextDueAt === null ? Number.NaN : Date.parse(takt.nextDueAt);
    if (Number.isNaN(stored) || stored > first.getTime()) {
      setDue({ nextDueAt: first.toISOString() });
      // A new stored time (the clock was set back) may run again, unless it is the one scheduled last (queueDue).
      this.enqueued.delete(takt.key);
      return null;
    }
    // 3. Still ahead.
    if (stored > now.getTime()) return null;
    // 4. Missed before the start.
    if (stored < this.startedAt) {
      if (this.deps.settings.get(CATCH_UP_SETTING) === '0') {
        setDue({ nextDueAt: first.toISOString() });
        return null;
      }
      if (now.getTime() < this.startedAt + CATCH_UP_DELAY_MS) return null;
    }
    return { takt, at: takt.nextDueAt!, next: first.toISOString() };
  }

  /**
   * 5. Due (Design 4, E9-2, R7): one run of the target for every due takt that a switched-on entry of its kinds ticks,
   * with the kinds of all those takts (also kinds without an entry, so that a run without anything of its own per kind
   * keeps the JSON of before). A takt is not queued again for the due time it was queued for in this process, nor for
   * the due time it was scheduled for last (the clock set back over it). Kinds that a run of the target holds that
   * works or waits are left out (notCovered). Then every due takt moves on; when the queue throws, the takts of that run
   * stay due for the next tick, the failure said once per due time.
   */
  private queueDue(target: Target, due: readonly DueTakt[]): void {
    const ticked = this.tickedKinds(target.id);
    const toRun = due.filter(({ takt, at }) =>
      takt.kinds.some((kind) => ticked.has(kind)) && this.enqueued.get(takt.key) !== at && takt.lastScheduledAt !== at);
    const moveOn = ({ takt, at, next }: DueTakt): void => this.setTaktDue(target.id, takt, { nextDueAt: next, lastScheduledAt: at });
    if (toRun.length > 0) {
      const left = this.notCovered(target.id, AREA_KINDS.filter((kind) => toRun.some(({ takt }) => takt.kinds.includes(kind))));
      if (left.length > 0) {
        try {
          this.deps.queue.enqueue('schedule', targetScope(target.id, left));
        } catch (err) {
          if (toRun.some(({ takt, at }) => this.logged.get(takt.key) !== at)) {
            for (const { takt, at } of toRun) this.logged.set(takt.key, at);
            this.log(`Zeitplan für ${quoted(target)} nicht eingereiht: ${nameOf(err)}`);
          }
          for (const one of due) if (!toRun.includes(one)) moveOn(one);
          return;
        }
        for (const { takt, at } of toRun) this.enqueued.set(takt.key, at);
      }
    }
    for (const one of due) moveOn(one);
  }
}
