// The turn of one VM in a backup run (Design 6 steps 0 to 8, Design 4; VD15, VD16, VD18, VD20, VD42; VP19, VP20): look
// at it, plan it, find its small files, and only when every check passed hand it to the hold layer (vm/hold.ts), which
// writes the crash list, shuts it down and starts it again in every case. While it is off: read the description with
// passwords into its folder below META_ROOT, fetch NVRAM and TPM state through libvirt, write the snapshots and the
// manifest, then one restic backup per target (the house first) of every chain file plus that folder. The folder goes
// in every case.
//
// Rules this file keeps:
// - Nothing is shut down before every check passed (target, libvirt, state, plan, small files).
// - A plan, its facts and a description are never logged, stored or put into a step: steps are built field by field.
// - A VirshError is logged with its message only (`virsh <op>: <kind>`), never its detail; any other error by its name.
import path from 'node:path';
import type { RunStep, StepCode, StepLevel } from '../api-types.ts';
import { limitSignal, VM_LIMITS } from '../limits.ts';
import type { Item } from '../store/items.ts';
import type { PairKey } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import { holdVm, type VmHeld, type VmRunDeps } from '../vm/hold.ts';
import { parseManifest, serializeManifest, type ManifestSmallFile, type VmManifest } from '../vm/manifest.ts';
import {
  checkMetaSize, removeVmMeta, startVmMeta, VmMetaError, writeManifest, writeSnapshots, type VmMetaPlace,
} from '../vm/meta.ts';
import { planDiffers, planVm, type VmPlan } from '../vm/plan.ts';
import { fetchSmallFiles, locateSmallFiles, SmallFileError, type LocatedSmallFiles } from '../vm/small-files.ts';
import { VirshError, type VmHoldRecord, type VmInfo, type VmRunState } from '../vm/types.ts';
import { APP_VERSION } from '../version.ts';
import type { CourseNote, DirectCourse, DirectEnd } from './copy-course.ts';

/** How the turn of a VM ends for the run's result; info steps make none. */
export type VmTurnEnd = 'ok' | 'warning' | 'error' | 'cancelled' | 'interrupted';

/** What the runner gives the turn of a VM. Every function here never throws, except where it says so. */
export interface VmTurnContext {
  run: { id: string };
  vm: VmRunDeps & { snapshots?: boolean; restoreOpen?: (uuid: string) => boolean | 'unreadable' };
  /** Aborted by a cancel and by a stop of the app; `stopSignal` by a stop only. */
  signal: AbortSignal;
  stopSignal: AbortSignal;
  record: {
    step(itemName: string, level: StepLevel, code: StepCode, data?: RunStep['data'], detail?: string | null): void;
    phase(phase: 'shutting_down' | 'starting' | null, itemName: string | null, progress?: { seconds: number; waitSeconds: number }): void;
  };
  /**
   * Step 0 (ED17): the targets of the run the VM still ticks and the store still holds, each checked again whose check
   * is older than recheckBeforeStopMs; a target not reached gets its step (its end in `ends`). 'aborted': an abort
   * during a check.
   */
  targetsOf(item: Item, pairs: readonly PairKey[]): Promise<{
    targets: Target[]; ends: VmTurnEnd[];
    /** Teil 5 (CL13): the source of the run was in the pairs and this check lost it; why (for course.keep). */
    lost?: 'source_unreachable' | 'source_usb_missing';
  } | 'aborted'>;
  /** The marked places (targets on a path, the app's data folder): no disk file may lie in one. */
  marked(): readonly string[];
  /**
   * One restic backup of the VM into the target (tags kind-vm, item, name; `--ignore-inode`); never throws. `side`:
   * where a failure lies (CL3; 'entry' after an incomplete state, KD43); `snapshotId`: the state stored (Teil 5).
   */
  backUpPair(item: Item, target: Target, unit: { paths: string[]; metaDir: string }):
    Promise<{ end: VmTurnEnd | null; newBytes: number; side?: 'target' | 'entry'; snapshotId?: string }>;
  /** Teil 5: der Ablauf dieser VM im Anhalten; ohne ihn jedes Ziel wie bisher. */
  course?: DirectCourse;
  /** Teil 5: die Schritte aus course.ended. */
  notes?(item: Item, notes: readonly CourseNote[]): void;
  /** The failure of the VM (backup_failed), the pair red when a target is named. */
  failed(item: Item, target: Target | null, err: unknown): VmTurnEnd;
  /**
   * K1: the target is a Google Drive closed in this run (it refused with Google's daily limit or as full): its pair is
   * entered as the refused backup was, and the end comes back; null while it is open. Without it every target is open.
   */
  closed?(item: Item, target: Target): VmTurnEnd | null;
  /** The last result of a pair, when the VM was not backed up there (error) or its state is yellow (warning). */
  markPair(item: Item, targetId: string, lastResult: 'error' | 'warning'): void;
  /** The step of an abort without an entry's name, and its end. */
  abortedBetween(): 'cancelled' | 'interrupted';
  log(line: string): void;
}

const RUNNING: readonly VmRunState[] = ['running', 'idle', 'blocked'];

/** The call and kind of a virsh error (its message is only that), never its detail; of any other error its name. */
function errorForLog(err: unknown): string {
  if (err instanceof VirshError) return err.message;
  if (err instanceof SmallFileError || err instanceof VmMetaError) return err.message;
  return err instanceof Error ? err.name : typeof err;
}

function isAborted(end: VmTurnEnd): end is 'cancelled' | 'interrupted' {
  return end === 'cancelled' || end === 'interrupted';
}

/** How a backup in the hold ended, for the course (Teil 5): a state that counts, a failure and its side, an abort. */
function directEndOf(done: { end: VmTurnEnd | null; side?: 'target' | 'entry'; snapshotId?: string }): DirectEnd {
  switch (done.end) {
    case null:
      return { kind: 'skipped' };
    case 'ok':
    case 'warning':
      return done.snapshotId === undefined ? { kind: 'failed', side: 'target' } : { kind: 'stored', snapshotId: done.snapshotId };
    case 'error':
      return { kind: 'failed', side: done.side ?? 'target' };
    case 'cancelled':
    case 'interrupted':
      return { kind: 'aborted' };
  }
}

function worst(ends: readonly VmTurnEnd[]): VmTurnEnd {
  for (const level of ['interrupted', 'cancelled', 'error', 'warning'] as const) if (ends.includes(level)) return level;
  return 'ok';
}

/** What stops a VM from being shut down, as steps (before the shutdown, and again after it, VP19). */
type Problem = { level: 'error'; code: StepCode; data: RunStep['data'] };

function planProblems(plan: VmPlan): Problem[] {
  return plan.problems.map((problem): Problem =>
    problem.code === 'vm_description_unreadable'
      ? { level: 'error', code: 'vm_description_unreadable', data: {} }
      : { level: 'error', code: 'vm_file_problem', data: { path: problem.path, reason: problem.reason } });
}

/** An NVRAM in a form the app cannot read comes as vm_file_missing without a path: vm_meta_failed (ruling of task 16). */
function smallFileProblems(located: LocatedSmallFiles): Problem[] {
  return located.problems.map((problem): Problem => {
    if (problem.code === 'vm_tpm_missing') return { level: 'error', code: 'vm_tpm_missing', data: { places: problem.places.join(', ') } };
    if (problem.path === '') return { level: 'error', code: 'vm_meta_failed', data: {} };
    return { level: 'error', code: 'vm_file_missing', data: { path: problem.path } };
  });
}

/**
 * Ein ganzer Durchgang einer VM (Design 6 Schritte 0 bis 8); wirft nie; Ergebnis für RunSummary. `item` as the store
 * holds it now (switched on); `pairs` its pairs in this run, at the targets reached. `newBytes` is what its backups
 * stored (the runner counts it already in the run's total).
 */
export async function backUpVm(
  ctx: VmTurnContext, item: Item, pairs: readonly PairKey[],
): Promise<{ result: VmTurnEnd; newBytes: number }> {
  const turn = new VmBackupTurn(ctx, item, pairs);
  try {
    await turn.go();
  } catch (err) {
    turn.thrown(err);
  }
  turn.settlePairs();
  return { result: worst([...turn.targetEnds, ...turn.ends]), newBytes: turn.newBytes };
}

class VmBackupTurn {
  /** The ends of the VM's own steps and backups. */
  readonly ends: VmTurnEnd[] = [];
  /** The ends of the steps of its targets that did not answer the check again (step 0). */
  readonly targetEnds: VmTurnEnd[] = [];
  newBytes = 0;
  private readonly ctx: VmTurnContext;
  private item: Item;
  private readonly pairs: readonly PairKey[];
  /** The targets of this turn after step 0; before it, every pair's target counts. */
  private targetIds: string[];
  /** Targets a backup was begun at: their pair says how it ended. */
  private readonly begun = new Set<string>();
  private readonly uuid: string;

  constructor(ctx: VmTurnContext, item: Item, pairs: readonly PairKey[]) {
    this.ctx = ctx;
    this.item = item;
    this.pairs = pairs;
    this.targetIds = pairs.map((pair) => pair.targetId);
    this.uuid = item.ref;
  }

  /** Whether a restore's memo names this VM; 'unreadable' when the memo (or the answer) cannot be read. */
  private restoreOpen(): boolean | 'unreadable' {
    try {
      const open = this.ctx.vm.restoreOpen?.(this.uuid) ?? false;
      return open === 'unreadable' ? 'unreadable' : open === true;
    } catch {
      return 'unreadable';
    }
  }

  async go(): Promise<void> {
    const ctx = this.ctx;
    // A restore that stopped half way: the VM is not backed up until it is whole again (Design 5). The same while a
    // restore's memo still names the VM (the way back after a crash has not come through yet): its disk files may be
    // half replaced.
    const open = this.restoreOpen();
    if (ctx.vm.vms.settings(this.item.id).restoreIncompleteAt !== null || open === true) {
      this.step('error', 'vm_restore_incomplete');
      return;
    }
    // A memo that cannot be read may name this VM: it is not backed up either, but the sentence does not claim that
    // this VM was restored half way (F24-4); the next start of the app clears the memo.
    if (open === 'unreadable') {
      this.step('error', 'vm_restore_memo_unreadable');
      return;
    }

    // Step 0: the targets, checked again right before anything is touched.
    const checked = await ctx.targetsOf(this.item, this.pairs);
    if (checked === 'aborted') {
      this.ends.push(ctx.abortedBetween());
      return;
    }
    // The steps of targets not reached count for the run, not for the pairs of the others (their pairs are red already).
    this.targetEnds.push(...checked.ends);
    const course = ctx.course;
    // K1, without a course (every target backed up directly): a closed target is entered here and left out, so that the
    // VM is not shut down for it.
    const targets = course === undefined ? this.openTargets(checked.targets) : checked.targets;
    this.targetIds = targets.map((target) => target.id);
    if (course !== undefined) {
      // Teil 5, CL13: only the targets that answered stay; a lost source turns the copies waiting for its state.
      this.notes(course.keep(this.targetIds, checked.lost));
      // K1: a direct target closed in this run counts as failed at the target without a try; the course goes on.
      this.passClosed(course, targets);
      // No direct backup left: the VM is not shut down, libvirt is not asked.
      if (course.next() === null) return;
    }
    // No reachable pair: nothing is touched, libvirt is not asked.
    if (targets.length === 0) return;

    // Step 1: libvirt, then the state.
    const info = await this.look();
    if (info === null) return;
    if (!this.handOver(info)) return;

    // Step 2: plan and small files, before the shutdown; a problem means: nothing is touched.
    const plan = await this.plan(false);
    if (plan === null) return;
    const located = await this.locate(plan);
    if (located === null) return;
    for (const note of plan.notSaved) this.step('info', 'vm_disk_not_saved', { path: note.label, reason: note.kind });

    // Steps 3 to 8 in the hold layer. Its lock (`vm-hold:<uuid>`) is per VM: what keeps two VMs from being off at once
    // (VD15) is the serial queue (one run at a time, restore runs included) and the runner, which begins the next VM only
    // after this hold has ended. Accepted: the watcher of a VM given up on still looks for up to 2 × wait + 60 s; if that
    // VM goes off while the next one is down, both are off until the watcher has started it again.
    const settings = ctx.vm.vms.settings(this.item.id);
    const record: VmHoldRecord = {
      step: (level, code, itemName, data = {}, detail = null) => {
        if (level !== 'info') this.ends.push(level);
        ctx.record.step(itemName, level, code, data, detail);
      },
      phase: (phase, itemName, progress) => ctx.record.phase(phase, itemName, progress),
    };
    let end: Awaited<ReturnType<typeof holdVm>>;
    try {
      end = await holdVm(
        ctx.vm,
        {
          itemId: this.item.id, uuid: this.uuid, name: this.item.name, waitSeconds: settings.shutdownWaitSeconds,
          forceOff: settings.forceOff, purpose: 'backup', runId: ctx.run.id,
        },
        info,
        { forceAfterWait: false },
        (held, signal) => this.work(held, signal, targets, info, plan, located),
        record,
        ctx.signal,
        ctx.stopSignal,
      );
    } catch (err) {
      // The store could not write the entry (nothing was shut down), or the work threw: the VM runs again already.
      this.ends.push(ctx.failed(this.item, null, err));
      return;
    }
    if ((end === 'cancelled' || end === 'interrupted') && !this.ends.some(isAborted)) this.ends.push(ctx.abortedBetween());
  }

  /** Something unforeseen outside the hold (the VM was not touched then, or runs again already). */
  thrown(err: unknown): void {
    if (this.ctx.signal.aborted) {
      if (!this.ends.some(isAborted)) this.ends.push(this.ctx.abortedBetween());
      return;
    }
    this.ends.push(this.ctx.failed(this.item, null, err));
  }

  /**
   * A VM not backed up into a target for an error: that pair is red. A warning alone (paused) and an abort leave the
   * pair as it was; a pair whose backup began says itself how it ended.
   */
  settlePairs(): void {
    const course = this.ctx.course;
    if (course !== undefined) {
      // Teil 5: the course settles the pairs (the runner calls settle). A direct target left untried: after an error
      // (before or around the backups) a failure at the entry, every pair not backed up red (CP35); after an abort or
      // a warning alone the pairs stay as they were.
      const next = course.next();
      if (next === null) return;
      const aborted = this.ends.some(isAborted) || this.ctx.signal.aborted;
      // The target left untried was never begun: no backup wrote its pair, so it must not count as tried.
      if (!aborted && this.ends.includes('error')) course.entryFailed();
      else this.notes(course.ended(next, { kind: 'aborted' }));
      return;
    }
    if (!this.ends.includes('error')) return;
    for (const targetId of this.targetIds) {
      if (!this.begun.has(targetId)) this.ctx.markPair(this.item, targetId, 'error');
    }
  }

  // --- before the shutdown ---

  /** Step 1: access and dominfo; null with its step when the VM cannot be looked at. Follows a new name in Unraid. */
  private async look(): Promise<VmInfo | null> {
    const { engine } = this.ctx.vm;
    const limits = this.limits();
    let info: VmInfo;
    try {
      const access = await engine.access(limitSignal(limits.virshCallMs, this.ctx.signal, this.ctx.stopSignal));
      if (access !== 'ok') {
        this.ctx.log(`VM: libvirt nicht erreichbar (${access})`);
        this.step('error', 'libvirt_unreachable');
        return null;
      }
      info = await engine.info(this.uuid, limitSignal(limits.virshCallMs, this.ctx.signal, this.ctx.stopSignal));
    } catch (err) {
      if (this.abortedNow()) return null;
      if (err instanceof VirshError && err.kind === 'not_found') {
        this.step('error', 'vm_gone');
        return null;
      }
      this.ctx.log(`VM: ${this.item.name} nicht angesehen (${errorForLog(err)})`);
      this.step('error', 'libvirt_unreachable');
      return null;
    }
    if (info.name !== '' && info.name !== this.item.name) {
      // Design 5: the name follows Unraid; the state gets the new name tag from now on.
      try {
        this.ctx.vm.vms.rename(this.item.id, info.name);
        this.item = { ...this.item, name: info.name };
      } catch (err) {
        this.ctx.log(`VM: neuer Name von ${this.item.name} nicht gespeichert (${errorForLog(err)})`);
      }
    }
    return info;
  }

  /** The table of Design 6 step 1: true when the hold may take the VM. */
  private handOver(info: VmInfo): boolean {
    if (!info.persistent) {
      // A VM made only for a while is never backed up (Design 6): a shutdown would end it for good, it could not be started again.
      this.ctx.log(`VM: ${this.item.name} ist nur vorübergehend angelegt; nicht gesichert`);
      this.step('error', 'vm_transient');
      return false;
    }
    switch (info.state) {
      case 'running':
      case 'idle':
      case 'blocked':
      case 'in shutdown':
        return true;
      case 'shut off':
        if (info.managedSave) {
          this.step('error', 'vm_managed_save');
          return false;
        }
        return true;
      case 'paused':
        this.step('warning', 'vm_paused');
        return false;
      case 'pmsuspended':
        this.step('warning', 'vm_suspended');
        return false;
      case 'crashed':
        this.step('error', 'vm_crashed');
        return false;
      default:
        this.step('error', 'vm_state_unknown');
        return false;
    }
  }

  /**
   * The description (without passwords before the shutdown, with them after it) and its plan; null with the steps when
   * the VM must not be backed up. `secure` also returns the text, which goes only into vm.xml.
   */
  private async plan(secure: false): Promise<VmPlan | null>;
  private async plan(secure: true): Promise<{ plan: VmPlan; xml: string } | null>;
  private async plan(secure: boolean): Promise<VmPlan | { plan: VmPlan; xml: string } | null> {
    const limits = this.limits();
    let xml: string;
    try {
      xml = await this.ctx.vm.engine.describe(this.uuid, { secure }, limitSignal(limits.virshCallMs, this.ctx.signal, this.ctx.stopSignal));
    } catch (err) {
      if (this.abortedNow()) throw err;
      this.ctx.log(`VM: Beschreibung von ${this.item.name} nicht gelesen (${errorForLog(err)})`);
      if (secure) this.step('error', 'vm_meta_failed');
      else if (err instanceof VirshError && err.kind === 'not_found') this.step('error', 'vm_gone');
      else this.step('error', 'libvirt_unreachable');
      return null;
    }
    let plan: VmPlan;
    try {
      plan = await planVm({ dataRoot: this.ctx.vm.dataRoot, marked: () => this.ctx.marked(), signal: this.ctx.signal }, xml, this.uuid);
    } catch (err) {
      if (this.abortedNow()) throw err;
      // A check of a file that did not answer in time: the VM's failure, nothing touched (or started again).
      this.ends.push(this.ctx.failed(this.item, null, err));
      return null;
    }
    const problems = planProblems(plan);
    if (problems.length > 0) {
      this.steps(problems);
      return null;
    }
    return secure ? { plan, xml } : plan;
  }

  /** Step 2, the small files: only listed through libvirt; null with the steps when one is missing. */
  private async locate(plan: VmPlan): Promise<LocatedSmallFiles | null> {
    const { engine } = this.ctx.vm;
    try {
      // „vor jedem Gebrauch" (Design 4): pools left by an earlier hard end go first; a failure does not stop the turn.
      await engine.removeLeftoverPools(limitSignal(this.limits().virshCallMs, this.ctx.signal, this.ctx.stopSignal));
    } catch (err) {
      if (this.abortedNow()) throw err;
      this.ctx.log(`VM: übrig gebliebene Bereiche nicht entfernt (${errorForLog(err)})`);
    }
    let located: LocatedSmallFiles;
    try {
      located = await locateSmallFiles({ engine, log: (line) => this.ctx.log(line), metaRoot: this.ctx.vm.metaRoot }, plan.facts, this.ctx.signal);
    } catch (err) {
      if (this.abortedNow()) throw err;
      this.ctx.log(`VM: kleine Dateien von ${this.item.name} nicht gefunden (${errorForLog(err)})`);
      this.step('error', 'libvirt_unreachable');
      return null;
    }
    const problems = smallFileProblems(located);
    if (problems.length > 0) {
      this.steps(problems);
      return null;
    }
    return located;
  }

  // --- while it is off (inside the hold) ---

  /**
   * Steps 4 to 6 and 8: read again with passwords and compare (VP19), lay the folder ready, back up into each target.
   * A failure is a step and ends the work without a backup (the hold starts the VM); only an abort is thrown on.
   */
  private async work(held: VmHeld, signal: AbortSignal, targets: readonly Target[], info: VmInfo, before: VmPlan,
    locatedBefore: LocatedSmallFiles): Promise<void> {
    const place: VmMetaPlace = { root: path.join(this.ctx.vm.metaRoot, 'vm'), checkTmpfs: this.ctx.vm.checkTmpfs };
    try {
      const fresh = await this.plan(true);
      if (fresh === null) return;
      const { plan } = fresh;
      // A CD, a passed-through drive or device added during the shutdown is told too (only what the first plan lacked).
      const told = new Set(before.notSaved.map((note) => `${note.kind}|${note.label}`));
      for (const note of plan.notSaved) {
        if (!told.has(`${note.kind}|${note.label}`)) this.step('info', 'vm_disk_not_saved', { path: note.label, reason: note.kind });
      }
      let located = locatedBefore;
      if (planDiffers(before, plan)) {
        // Another disk, NVRAM or TPM after the shutdown: checked anew; a failing check backs nothing up.
        const again = await this.locate(plan);
        if (again === null) return;
        located = again;
      }
      const ready = await this.layReady(place, fresh.xml, plan, located, info);
      if (ready === null) return;
      const hasSnapshots = plan.chainLinks > 0 || ready.snapshots > 0;
      const noDisk = plan.files.length === 0;
      if (hasSnapshots) this.step('warning', 'vm_has_snapshots');
      if (noDisk) this.step('warning', 'vm_no_disk');
      const paths = plan.files.map((file) => file.path);
      if (this.ctx.course !== undefined) {
        await this.workThroughCourse(this.ctx.course, held, signal, targets, { paths, metaDir: ready.dir }, hasSnapshots || noDisk);
        return;
      }
      for (const target of targets) {
        if (signal.aborted) return;
        this.begun.add(target.id);
        const { end, newBytes } = await this.ctx.backUpPair(this.item, target, { paths, metaDir: ready.dir });
        this.newBytes += newBytes;
        if (end === null) continue;
        this.ends.push(end);
        if (isAborted(end)) return;
        // A state with snapshots or without a disk is yellow (Design 4, VD10, VD11).
        if (end === 'ok' && (hasSnapshots || noDisk)) this.ctx.markPair(this.item, target.id, 'warning');
        // Step 6 (VD42): started by someone else during this backup: this state is yellow, no further target.
        if (await held.startedMeanwhile()) {
          this.step('warning', 'vm_started_meanwhile');
          if (end === 'ok') this.ctx.markPair(this.item, target.id, 'warning');
          return;
        }
      }
    } catch (err) {
      if (signal.aborted || this.abortedNow()) throw err;
      // Unforeseen: the VM's failure; the hold starts it again.
      this.ends.push(this.ctx.failed(this.item, null, err));
    } finally {
      await removeVmMeta(place, this.uuid, (line) => this.ctx.log(line));
    }
  }

  /**
   * Teil 5, while the VM is off: one direct backup into each target the course names (course.next()), until it names
   * none; each end goes back to the course (ended, once per next()). The first state that counts turns every target
   * not tried into a copy (CP33): the loop ends with it. An incomplete state fails at the entry (KD43): no further
   * target. Started meanwhile (VD42): the warning, and no further direct backup (CP16: a stored state still counts).
   */
  private async workThroughCourse(
    course: DirectCourse, held: VmHeld, signal: AbortSignal, targets: readonly Target[],
    unit: { paths: string[]; metaDir: string }, yellow: boolean,
  ): Promise<void> {
    let stored = false;
    for (let id = course.next(); id !== null; id = course.next()) {
      if (signal.aborted) {
        course.ended(id, { kind: 'aborted' });
        return;
      }
      const target = targets.find((one) => one.id === id);
      if (target === undefined) {
        this.notes(course.ended(id, { kind: 'skipped' }));
        continue;
      }
      // K1: a target a failure turned direct may be closed: failed at the target without a try.
      if (this.closedNow(course, target)) continue;
      this.begun.add(target.id);
      // Review M1: a target a failure or a lost source turned direct is announced now that it is backed up directly.
      this.notes(course.begin(target.id));
      const done = await this.ctx.backUpPair(this.item, target, unit);
      this.newBytes += done.newBytes;
      if (done.end !== null) this.ends.push(done.end);
      const end = directEndOf(done);
      if (end.kind === 'stored') stored = true;
      this.notes(course.ended(target.id, end));
      if (done.end === null) continue;
      if (isAborted(done.end)) return;
      // A state with snapshots or without a disk is yellow (Design 4, VD10, VD11).
      if (done.end === 'ok' && yellow) this.ctx.markPair(this.item, target.id, 'warning');
      if (await held.startedMeanwhile()) {
        this.step('warning', 'vm_started_meanwhile');
        if (done.end === 'ok') this.ctx.markPair(this.item, target.id, 'warning');
        // No further direct backup of a VM that runs: after a stored state the rest stays as the course has it, else
        // the entry failed for this run.
        // The targets left here were never begun: without a stored state none of them may count as tried.
        if (stored) {
          for (let rest = course.next(); rest !== null; rest = course.next()) this.notes(course.ended(rest, { kind: 'failed', side: 'target' }));
        } else if (course.next() !== null) course.entryFailed();
        return;
      }
    }
  }

  /** K1: the targets that are not closed; the pair at each closed one is entered by ctx.closed, its end with the targets'. */
  private openTargets(targets: readonly Target[]): Target[] {
    return targets.filter((target) => {
      const end = this.ctx.closed?.(this.item, target) ?? null;
      if (end !== null) this.targetEnds.push(end);
      return end === null;
    });
  }

  /**
   * K1: when `target` (the course's next) is closed, its pair is entered by ctx.closed and the course hears a failure at
   * the target, without a try; true then. Its end goes with the targets' (it is no failure of the VM itself).
   */
  private closedNow(course: DirectCourse, target: Target): boolean {
    const end = this.ctx.closed?.(this.item, target) ?? null;
    if (end === null) return false;
    this.targetEnds.push(end);
    this.notes(course.ended(target.id, { kind: 'failed', side: 'target' }));
    return true;
  }

  /** K1, before the shutdown: passes over each closed target the course names next (closedNow). */
  private passClosed(course: DirectCourse, targets: readonly Target[]): void {
    for (let id = course.next(); id !== null; id = course.next()) {
      const target = targets.find((one) => one.id === id);
      if (target === undefined || !this.closedNow(course, target)) return;
    }
  }

  /** The steps of the course (Teil 5), written by the runner. */
  private notes(notes: readonly CourseNote[]): void {
    if (notes.length > 0) this.ctx.notes?.(this.item, notes);
  }

  /**
   * Step 5: vm.xml, the small files, the snapshots, manifest.json (read back before it is written: a state whose
   * manifest the restore cannot read is never written), the size of it all. null with vm_meta_failed.
   */
  private async layReady(place: VmMetaPlace, secureXml: string, plan: VmPlan, located: LocatedSmallFiles, info: VmInfo):
    Promise<{ dir: string; snapshots: number } | null> {
    const ctx = this.ctx;
    const { engine } = ctx.vm;
    const signal = this.ctx.signal;
    const failed = (what: string, err: unknown): null => {
      if (this.abortedNow()) throw err;
      ctx.log(`VM: ${what} von ${this.item.name} nicht bereitgelegt (${errorForLog(err)})`);
      this.step('error', 'vm_meta_failed');
      return null;
    };
    let dir: string;
    try {
      dir = await startVmMeta(place, this.uuid, secureXml);
    } catch (err) {
      return failed('Beschreibung', err);
    }
    let smallFiles: ManifestSmallFile[];
    try {
      // A pool left by a hard end in between goes first, as before every use.
      await engine.removeLeftoverPools(limitSignal(this.limits().virshCallMs, signal, ctx.stopSignal)).catch((err: unknown) => {
        if (this.abortedNow()) throw err;
        ctx.log(`VM: übrig gebliebene Bereiche nicht entfernt (${errorForLog(err)})`);
      });
      smallFiles = await fetchSmallFiles({ engine, log: (line) => ctx.log(line), metaRoot: ctx.vm.metaRoot }, located, dir, signal);
    } catch (err) {
      return failed('NVRAM und TPM-Zustand', err);
    }
    const names: string[] = [];
    try {
      if (ctx.vm.snapshots !== false) {
        const limit = (): AbortSignal => limitSignal(this.limits().virshCallMs, signal, ctx.stopSignal);
        const snapshots: { name: string; xml: string }[] = [];
        for (const name of await engine.snapshotNames(this.uuid, limit())) {
          snapshots.push({ name, xml: await engine.snapshotXml(this.uuid, name, limit()) });
          names.push(name);
        }
        await writeSnapshots(dir, snapshots);
        if (snapshots.length > 0 && located.snapshotDb === null) this.step('info', 'vm_snapshot_info_missing');
      }
    } catch (err) {
      return failed('Snapshots', err);
    }
    const manifest: VmManifest = {
      version: 1,
      app: APP_VERSION,
      createdAt: (ctx.vm.now ?? (() => new Date()))().toISOString(),
      name: plan.name !== '' ? plan.name : this.item.name,
      uuid: this.uuid,
      autostart: info.autostart,
      wasRunning: this.startsAtEnd(info),
      disks: plan.disks
        .filter((disk) => disk.status === 'readable' && (disk.format === 'raw' || disk.format === 'qcow2'))
        .map((disk) => ({
          target: disk.target,
          path: disk.path,
          format: disk.format as 'raw' | 'qcow2',
          chain: disk.files.map((file) => ({
            path: file.path, format: file.format, sizeBytes: file.sizeBytes, allocatedBytes: file.allocatedBytes,
            virtualBytes: file.virtualBytes,
          })),
        })),
      smallFiles,
      tpm: located.tpm === null ? null : { version: located.tpm.version, dir: located.tpm.dir, source: plan.facts.tpm?.source ?? null },
      snapshots: names,
    };
    try {
      // Read back first: never a state whose manifest the restore could not read.
      parseManifest(serializeManifest(manifest));
      await writeManifest(dir, manifest);
      await checkMetaSize(dir);
    } catch (err) {
      return failed('manifest.json', err);
    }
    return { dir, snapshots: names.length };
  }

  /**
   * `wasRunning` of the manifest (A8): whether the hold starts the VM at the end. Inside the hold that is exactly when
   * the crash list names it: a VM the app shut down, and a VM found off that a crash left on the list („lief vorher",
   * hold.ts), are on it; a VM found off without an entry, or one that went off by itself, is not. A list that cannot be
   * read: the state of the first look.
   */
  private startsAtEnd(info: VmInfo): boolean {
    try {
      return this.ctx.vm.stoppedUnits.list('vm').some((entry) => entry.unitId === this.uuid);
    } catch {
      return RUNNING.includes(info.state);
    }
  }

  // --- small parts ---

  private limits() {
    return this.ctx.vm.limits ?? VM_LIMITS;
  }

  private abortedNow(): boolean {
    return this.ctx.signal.aborted || this.ctx.stopSignal.aborted;
  }

  private step(level: StepLevel, code: StepCode, data: RunStep['data'] = {}): void {
    if (level !== 'info') this.ends.push(level);
    this.ctx.record.step(this.item.name, level, code, data);
  }

  private steps(problems: readonly Problem[]): void {
    for (const problem of problems) this.step(problem.level, problem.code, problem.data);
  }
}
