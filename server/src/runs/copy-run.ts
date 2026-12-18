import type { CopyFailReason, LiveRun, RunStep, StepCode, StepLevel } from '../api-types.ts';
import { limitSignal, type Limits } from '../limits.ts';
import {
  COPY_IDS_MAX, kindTagOf, ResticError, type CopyOutcome, type CopyProgress, type ResticClient, type SnapshotInfo,
} from '../restic/client.ts';
import type { Item, ItemStore } from '../store/items.ts';
import type { PairState, PairStore } from '../store/pairs.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { resticDetailOfTwo } from '../targets/kinds.ts';
import type { TargetService } from '../targets/service.ts';
import { findCopy } from './copy-plan.ts';
import { FirstCopyProgress } from './first-copy.ts';
import { remainingSeconds } from './first-upload.ts';
import { ABORT_BY_LIMIT, ABORT_BY_STOP, ABORT_BY_YIELD, pairData } from './runner.ts';

// The copy section of a run (Design 5, CD9): after the folders, containers and VMs, before the end of each target.
// Each job is one `restic copy` (a group, or one container or VM; one source Q, one target T; at most COPY_IDS_MAX
// states a call), through TargetService.withTwoTargets, so that restic reaches both targets in one call. Nothing is
// stopped here: the container or VM runs already. After exit 0 the app finds each copied state in T by `original`
// (CD11) and writes the pair as after a backup (CD21, CP39). A failure is ordered by CP37 (CD17) and makes the pair
// red; no direct backup follows it (CD18). A first copy over the internet comes last, keeps its progress
// (FirstCopyProgress, CL4), makes room for another job and goes on in a later run (CD14); a changed upload limit of T
// starts a copy anew (CD15). restic's text reaches a step only when both targets are paths (resticDetailOfTwo); the
// log gets the kind of the error and the exit code, never the text.

/** Ein Aufruf von restic copy (oder mehrere zu je COPY_IDS_MAX): eine Gruppe bzw. ein Eintrag, eine Quelle, ein Ziel. */
export interface CopyJob {
  sourceId: string;
  targetId: string;
  members: { item: Item; stateId: string; stateTime: string | null }[];
  /** Erste Kopie über das Internet (isFirstUpload eines Mitglieds): am Ende, macht Platz (CD14). */
  first: boolean;
}
export type CopyEnd = 'ok' | 'warning' | 'error' | 'cancelled' | 'interrupted';
export interface CopyRunContext {
  runId: string;
  targets: Pick<TargetStore, 'get' | 'chunkerPolynomial'>;
  pairs: Pick<PairStore, 'get' | 'ensure' | 'update' | 'setUpload' | 'setCopied'>;
  restic: Pick<ResticClient, 'copy' | 'listStates'>;
  targetService: Pick<TargetService, 'access' | 'check' | 'withTwoTargets'>;
  limits: Limits;
  now(): Date;
  signal: AbortSignal;
  stopSignal: AbortSignal;
  step(itemName: string | null, level: StepLevel, code: StepCode, data?: RunStep['data'], detail?: string | null): void;
  announce(live: Omit<LiveRun, 'id' | 'waiting'>, always: boolean): void;
  writePair(item: Item, target: Target, patch: Partial<Omit<PairState, 'itemId' | 'targetId' | 'upload'>>): void;
  addExpectedStates(targetId: string, delta: number): void;
  tidy(item: Item, target: Target): void;
  failedAt(targetId: string): void;
  /**
   * K1: the reason a Google Drive refused a backup or a copy earlier in this run (it is closed for the rest of it); null
   * while it is open. Without it every target is open.
   */
  closed?(target: Target): 'upload_limit' | 'target_full' | null;
  /**
   * K1: a copy into T failed with this reason; `detail` is restic's raw detail ('' when the error was none of restic's),
   * read only to tell Google's refusal from the server's own full disk (the run closes a Google Drive at Google's refusal).
   */
  refused?(target: Target, reason: CopyFailReason, detail: string): void;
  /** K1, the run „Hochladen fortgesetzt“: a copy into a closed target is passed over without a step. */
  resumed?: boolean;
  /** RunnerDeps.working mit dem Ziel und seiner Grenze; done(): working(runId, null). */
  working(target: Target): { signal: AbortSignal | null; done(): void };
  /** RunnerDeps.uploading (S1). */
  uploading(on: boolean): AbortSignal | null;
  tried(item: Item, target: Target): void;
  firstCopySize(source: Target, stateId: string): Promise<number | null>;
  itemIndex(item: Item): number;
  itemCount: number;
  log(line: string): void;
  /**
   * Aufgabe 8 (not in the interfaces of the plan): the entries as the store holds them now, so that a member switched
   * off meanwhile is passed over. Without it a member is passed over only when it was removed (its pair with the source
   * went with it).
   */
  items?: Pick<ItemStore, 'get'>;
}

/** Der Kopierabschnitt (Design 5): erst die Aufträge ohne `first` in ihrer Reihenfolge, dann die mit; wirft nie. */
export async function runCopySection(ctx: CopyRunContext, jobs: readonly CopyJob[]):
  Promise<{ ends: CopyEnd[]; yielded: boolean }> {
  const section = new CopySection(ctx);
  try {
    await section.run(jobs);
  } catch (err) {
    // Nothing is meant to come here; the run must end recorded all the same.
    section.lost(err);
  }
  return { ends: section.ends, yielded: section.yielded };
}

const DETAIL_MAX = 2000;

type Member = CopyJob['members'][number];
type Aborted = 'cancelled' | 'interrupted';
type Live = Omit<LiveRun, 'id' | 'waiting' | 'percent'>;
type FirstLive = Partial<Pick<LiveRun, 'doneBytes' | 'totalBytes' | 'remainingSeconds'>>;
/** The progress of each member of a first copy (null: the store could not take it); null for any other copy. */
type Progresses = (FirstCopyProgress | null)[] | null;

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : `kein Error-Objekt (${typeof err})`;
}

/** The queue asked a first copy to make room (read anew each time: the queue aborts it while restic works). */
function roomAsked(yieldSignal: AbortSignal | null): boolean {
  return yieldSignal?.aborted === true;
}

class CopySection {
  readonly ends: CopyEnd[] = [];
  yielded = false;
  private readonly ctx: CopyRunContext;
  /** The run was cancelled or stopped: the section ends, no further call begins. */
  private over = false;
  /** copy_mismatch is told once per run and pair (Q, T). */
  private readonly mismatchTold = new Set<string>();
  /** The lists of states of T this section read, by item and target: the state T counted before (copy_failed). */
  private readonly lists = new Map<string, readonly SnapshotInfo[]>();
  private uploadStoreFailed = false;

  constructor(ctx: CopyRunContext) {
    this.ctx = ctx;
  }

  async run(jobs: readonly CopyJob[]): Promise<void> {
    const ordered = [...jobs.filter((job) => !job.first), ...jobs.filter((job) => job.first)];
    for (const job of ordered) {
      // After making room no further first copy begins; the ordinary ones came before.
      if (this.over || (job.first && this.yielded)) return;
      if (this.ctx.signal.aborted) {
        this.abortedBetween();
        return;
      }
      try {
        await this.job(job);
      } catch (err) {
        this.lost(err);
      }
    }
  }

  /** Something no step could record: logged, and the run is not ok. */
  lost(err: unknown): void {
    this.log(`Lauf ${this.ctx.runId}: Kopie nicht zu Ende geführt: ${describeError(err)}`);
    this.ends.push('error');
  }

  /** Q and T and each member as the store holds them now; whatever was removed or switched off is passed over without a step. */
  private async job(job: CopyJob): Promise<void> {
    const source = this.ctx.targets.get(job.sourceId);
    const target = this.ctx.targets.get(job.targetId);
    if (source === null || target === null) return;
    const members: Member[] = [];
    for (const member of job.members) {
      const item = this.current(member.item, source);
      if (item !== null) members.push({ ...member, item });
    }
    if (members.length === 0) return;
    this.mismatch(source, target);
    for (let at = 0; at < members.length; at += COPY_IDS_MAX) {
      if (this.over || (job.first && this.yielded)) return;
      if (this.ctx.signal.aborted) {
        this.abortedBetween();
        return;
      }
      await this.call(source, target, members.slice(at, at + COPY_IDS_MAX), job.first);
    }
  }

  /** The entry now; null when it was removed (its pair with the source went with it) or switched off. */
  private current(listed: Item, source: Target): Item | null {
    try {
      let item = listed;
      if (this.ctx.items !== undefined) {
        const now = this.ctx.items.get(listed.id);
        if (now === null || !now.enabled) return null;
        item = now;
      }
      return this.ctx.pairs.get(item.id, source.id) === null ? null : item;
    } catch (err) {
      this.log(`Lauf ${this.ctx.runId}: Eintrag einer Kopie nicht gelesen: ${describeError(err)}`);
      return null;
    }
  }

  /** copy_mismatch once per run and pair (Q, T), only when both polynomials are known and differ (CD19). */
  private mismatch(source: Target, target: Target): void {
    const key = `${source.id}\n${target.id}`;
    if (this.mismatchTold.has(key)) return;
    const ofSource = this.ctx.targets.chunkerPolynomial(source.id);
    const ofTarget = this.ctx.targets.chunkerPolynomial(target.id);
    if (ofSource === null || ofTarget === null || ofSource === ofTarget) return;
    this.mismatchTold.add(key);
    this.ctx.step(null, 'info', 'copy_mismatch', { sourceName: source.name, targetName: target.name });
  }

  /**
   * One call of restic copy for `members` (each pair's row made first, so that a failure stands as an error), anew as
   * often as the upload limit of T changes under it. A first copy is tried, begins at its stored progress, makes room.
   */
  private async call(source: Target, listed: Target, members: Member[], first: boolean): Promise<void> {
    for (const { item } of members) this.ensurePair(item, listed);
    // In a group, a member whose pair with T is complete already is no first copy: it is copied along, nothing more.
    const firstOf = first ? members.map(({ item }) => this.isFirstPair(item, listed)) : null;
    members.forEach(({ item }, index) => {
      if (firstOf?.[index] === true) this.tried(item, listed);
    });
    // K1: T refused earlier in this run (Google's daily limit or a full Drive): restic is not started, each pair is
    // entered as after that refusal; in the run „Hochladen fortgesetzt“ nothing new is entered, its progress stays.
    const closed = this.ctx.closed?.(listed) ?? null;
    if (closed !== null) {
      if (this.ctx.resumed !== true) for (const member of members) this.failedPair(member, source, listed, closed, null, null);
      return;
    }
    const ids = members.map((member) => member.stateId);
    let target = listed;
    let outcome: CopyOutcome | null = null;
    let failure: unknown = null;
    let progresses: Progresses = null;
    let seconds = 0;
    for (;;) {
      // Each attempt of a first copy goes on from the stored value (CL4): no other step, no other call of restic.
      progresses = firstOf === null ? null : await this.beginFirst(source, target, members, firstOf);
      if (this.ctx.signal.aborted) {
        this.abortedAt(members, target, progresses, firstOf);
        return;
      }
      // Review M2: the size of a first copy may take minutes; T as the store holds it now, right before restic, so that
      // a limit changed meanwhile counts (the queue heard no `working` while it was read). Removed meanwhile: nothing.
      if (firstOf !== null) {
        const now = this.ctx.targets.get(target.id);
        if (now === null) return;
        target = now;
      }
      const live = this.liveOf(members, source, target, first);
      this.ctx.announce({ ...live, ...this.firstLive(progresses, target), percent: null }, true);
      const work = this.ctx.working(target);
      // S1: right before restic starts, only for a first copy; the signal is the one the queue makes room with.
      const yieldSignal = first ? this.uploadPhase(true) : null;
      const reading = target;
      const attemptProgress = progresses;
      try {
        // The queue asked for room before restic started: a run waits already.
        if (roomAsked(yieldSignal)) {
          this.madeRoom(members, reading, attemptProgress, firstOf);
          return;
        }
        const signals = [this.ctx.signal, work.signal, yieldSignal].filter((signal): signal is AbortSignal => signal !== null);
        const signal = signals.length === 1 ? this.ctx.signal : AbortSignal.any(signals);
        const startedAt = this.ctx.now().getTime();
        outcome = await this.ctx.targetService.withTwoTargets(source, reading, (dest, from) =>
          this.ctx.restic.copy(
            dest, from, ids, (p) => this.progressed(p, live, reading, attemptProgress), signal, this.ctx.limits.silenceMs(reading),
          ));
        seconds = Math.max(0, Math.round((this.ctx.now().getTime() - startedAt) / 1000));
        // Room asked for as the copy ended: it is complete, and the run ends at once all the same (S3, S5).
        if (roomAsked(yieldSignal)) this.yielded = true;
        this.flush(attemptProgress, 'end');
        break;
      } catch (err) {
        // Making room ends the attempt; the run begins no further first copy and does not finish its targets.
        if (this.endedByYield(err, yieldSignal)) {
          this.madeRoom(members, reading, attemptProgress, firstOf);
          return;
        }
        // Only the limit's own abort starts anew: a cancel or a stop of the run, or any other end, is no restart.
        if (!this.endedByLimit(err, work.signal)) {
          this.flush(attemptProgress, this.abortedByRun(err) ? 'cancel' : 'error');
          failure = err;
          break;
        }
        this.flush(attemptProgress, 'limit');
        const changed = this.ctx.targets.get(reading.id);
        if (changed === null) return;
        // Back at the value it ran with (changed back while restic was ending): it starts anew all the same, but nothing changed.
        if (changed.uploadLimitMbit !== reading.uploadLimitMbit) {
          for (const { item } of members) {
            this.ctx.step(item.name, 'info', 'limit_changed', {
              targetName: changed.name, fromMbit: reading.uploadLimitMbit, toMbit: changed.uploadLimitMbit, copy: 1,
            });
          }
        }
        target = changed;
        this.ctx.announce({ ...this.liveOf(members, source, target, first), percent: null, restarting: true }, true);
      } finally {
        work.done();
        if (first) this.uploadPhase(false);
      }
    }
    if (outcome !== null) {
      await this.recognise(source, target, members, outcome, seconds);
      return;
    }
    if (this.abortedByRun(failure)) {
      this.abortedAt(members, target, progresses, firstOf);
      return;
    }
    await this.failed(source, target, members, failure);
  }

  /**
   * After exit 0: the states of T with the tags of each member, the copy found by its original (CD11, CP24). Found: the
   * pair as after a backup (CD21, CP39). Not found: copy_failed with `other`, the pair red. T's expected states grow by
   * the states this call saved, once (CD25).
   */
  private async recognise(source: Target, target: Target, members: Member[], outcome: CopyOutcome, seconds: number): Promise<void> {
    this.ctx.addExpectedStates(target.id, outcome.saved.length);
    for (const [index, member] of members.entries()) {
      let states: readonly SnapshotInfo[] | null;
      try {
        states = await this.ctx.restic.listStates(
          this.ctx.targetService.access(target),
          [kindTagOf(member.item.kind), `item-${member.item.id}`],
          limitSignal(this.ctx.limits.of('countStates', target.kind), this.ctx.signal),
        );
        this.lists.set(this.listKey(member.item, target), states);
      } catch (err) {
        if (this.ctx.signal.aborted) {
          this.abortedAt(members.slice(index), target, null, null);
          return;
        }
        this.log(`Lauf ${this.ctx.runId}: Kopie nicht wiedererkannt: ${this.kindOf(err)}`);
        states = null;
      }
      const found = states === null ? null : findCopy(states, member.stateId);
      if (found === null) {
        // restic said it copied, but the state is not there (or the list could not be read): no state counts.
        this.ctx.failedAt(target.id);
        this.failedPair(member, source, target, 'other', null, null);
        continue;
      }
      this.stored(member, source, target, found, seconds);
    }
  }

  /** The pair after a copy (CD21): ok, or yellow as the pair with Q when that state is yellow there (CP39). */
  private stored(member: Member, source: Target, target: Target, found: SnapshotInfo, seconds: number): void {
    const { item } = member;
    const ofSource = this.ctx.pairs.get(item.id, source.id);
    const yellow = ofSource !== null && ofSource.lastSnapshotId === member.stateId && ofSource.lastResult === 'warning';
    const end = yellow ? 'warning' : 'ok';
    this.ctx.writePair(item, target, {
      lastResult: end, lastSuccessAt: this.ctx.now().toISOString(), lastDurationSeconds: seconds,
      lastWarning: yellow ? ofSource.lastWarning : null, lastSnapshotId: found.id, firstComplete: true,
    });
    try {
      this.ctx.pairs.setCopied(item.id, target.id, { targetId: source.id, stateAt: found.time });
    } catch (err) {
      // An entry or a target removed meanwhile has no pair any more.
      this.log(`Lauf ${this.ctx.runId}: Herkunft einer Kopie nicht gespeichert: ${describeError(err)}`);
    }
    this.ctx.step(item.name, 'info', 'copy_done', {
      sourceName: source.name, targetKind: target.kind, stateTime: found.time, durationSeconds: seconds, ...pairData(target),
    });
    if (end === 'ok') this.ctx.tidy(item, target);
    this.ends.push(end);
  }

  /** A call that failed: the reason by CP37, T in failedAt but when full (CP38), each pair red. */
  private async failed(source: Target, target: Target, members: Member[], err: unknown): Promise<void> {
    const { reason, limitMs, detail } = await this.reasonOf(source, target, err);
    // A cancel or a stop during the checks: the run ends; the reason was never told.
    if (this.ctx.signal.aborted) {
      this.abortedAt(members, target, null, null);
      return;
    }
    this.log(`Lauf ${this.ctx.runId}: Kopie gescheitert: ${this.kindOf(err)}`);
    if (reason !== 'target_full') this.ctx.failedAt(target.id);
    this.ctx.refused?.(target, reason, err instanceof ResticError ? err.detail : '');
    for (const member of members) this.failedPair(member, source, target, reason, limitMs, detail);
  }

  /**
   * CP37: full, Google's daily limit (only at Google Drive, else other), timed out and stalled name T without a check;
   * locked stays locked; any other kind checks Q, then T (runCheck): source_unreachable, target_unreachable, else the
   * kind of restic. A throw that is no ResticError is other.
   */
  private async reasonOf(source: Target, target: Target, err: unknown):
    Promise<{ reason: CopyFailReason; limitMs: number | null; detail: string | null }> {
    if (!(err instanceof ResticError)) return { reason: 'other', limitMs: null, detail: null };
    const detail = resticDetailOfTwo(source.kind, target.kind, err.detail)?.slice(0, DETAIL_MAX) ?? null;
    switch (err.kind) {
      case 'target_full':
      case 'locked':
        return { reason: err.kind, limitMs: null, detail };
      case 'timed_out':
      case 'stalled':
        return { reason: err.kind, limitMs: err.limitMs, detail };
      case 'upload_limit':
        return { reason: target.kind === 'gdrive' ? 'upload_limit' : 'other', limitMs: null, detail };
      default:
        break;
    }
    if (!(await this.answers(source))) return { reason: 'source_unreachable', limitMs: null, detail };
    if (!(await this.answers(target))) return { reason: 'target_unreachable', limitMs: null, detail };
    // A cancel restic did not get from this run: restic was ended from outside.
    return { reason: err.kind === 'cancelled' ? 'other' : err.kind, limitMs: null, detail };
  }

  /** The check of a run (runCheck); a check that throws does not answer. */
  private async answers(target: Target): Promise<boolean> {
    try {
      return (await this.ctx.targetService.check(target.id, this.ctx.signal, { limit: 'runCheck' })).reachable;
    } catch {
      return false;
    }
  }

  /** The pair red, and copy_failed with the state T counted before, from a list this section read (null: none read). */
  private failedPair(
    member: Member, source: Target, target: Target, reason: CopyFailReason, limitMs: number | null, detail: string | null,
  ): void {
    const { item } = member;
    const stateTime = this.stateBefore(item, target);
    try {
      this.ctx.writePair(item, target, { lastResult: 'error' });
    } catch (err) {
      // The step tells it; a pair that cannot be written must not stop the section.
      this.log(`Lauf ${this.ctx.runId}: Paar nicht geschrieben: ${describeError(err)}`);
    }
    const data: RunStep['data'] = { sourceName: source.name, targetKind: target.kind, reason, stateTime, ...pairData(target) };
    if (limitMs !== null && (reason === 'timed_out' || reason === 'stalled')) data.limitSeconds = Math.round(limitMs / 1000);
    this.ctx.step(item.name, 'error', 'copy_failed', data, detail);
    this.ends.push('error');
  }

  /** The time of the state T counts for the entry, when it is in a list of T this section read; else null. */
  private stateBefore(item: Item, target: Target): string | null {
    const states = this.lists.get(this.listKey(item, target));
    if (states === undefined) return null;
    let id: string | null;
    try {
      id = this.ctx.pairs.get(item.id, target.id)?.lastSnapshotId ?? null;
    } catch {
      return null;
    }
    if (id === null) return null;
    return states.find((state) => state.id === id)?.time ?? null;
  }

  private listKey(item: Item, target: Target): string {
    return `${item.id}\n${target.id}`;
  }

  /** Whether the pair with T is not complete, as the store holds it now; a first copy when it cannot be told. */
  private isFirstPair(item: Item, target: Target): boolean {
    try {
      return this.ctx.pairs.get(item.id, target.id)?.firstComplete !== true;
    } catch {
      return true;
    }
  }

  /**
   * The progress of each member that is a first copy (`firstOf`), begun at its stored value with the size of its state
   * in Q (CP40); null for any other member and where the store could not take it.
   */
  private async beginFirst(source: Target, target: Target, members: Member[], firstOf: boolean[]): Promise<(FirstCopyProgress | null)[]> {
    const progresses: (FirstCopyProgress | null)[] = [];
    for (const [index, { item, stateId }] of members.entries()) {
      if (firstOf[index] !== true) {
        progresses.push(null);
        continue;
      }
      let size: number | null;
      try {
        size = await this.ctx.firstCopySize(source, stateId);
      } catch {
        size = null;
      }
      try {
        const progress = new FirstCopyProgress(this.ctx.pairs, { itemId: item.id, targetId: target.id }, () => this.ctx.now());
        progress.begin(size);
        // While the first copy is not complete, an attempt clears the last one's result: only a failure writes it again.
        if (this.ctx.pairs.get(item.id, target.id)?.firstComplete === false) {
          this.ctx.pairs.update(item.id, target.id, { lastResult: null });
        }
        progresses.push(progress);
      } catch (err) {
        this.uploadNotStored(err);
        progresses.push(null);
      }
    }
    return progresses;
  }

  /** What the live state says of a call: the names of its members, source, target, its limit. */
  private liveOf(members: Member[], source: Target, target: Target, first: boolean): Live {
    const lead = members[0]!.item;
    return {
      itemName: members.map((member) => member.item.name).join(', '), itemIndex: this.ctx.itemIndex(lead),
      itemCount: this.ctx.itemCount, ...pairData(target), copyFrom: source.name,
      // Etappe 11 (T7.5): the target of the copy and the kind of the lead member, only live.
      targetId: target.id, area: lead.kind, ...(first ? { firstUpload: true } : {}),
    };
  }

  /**
   * A first copy's bytes in the live state: the sums over its members that keep a progress, when each size is known;
   * else only the percent (CP40).
   */
  private firstLive(progresses: Progresses, target: Target): FirstLive {
    if (progresses === null) return {};
    const uploads = progresses.flatMap((progress) => (progress === null ? [] : [progress.upload]));
    if (uploads.length === 0 || uploads.some((upload) => upload.totalBytes === null)) return {};
    let doneBytes = 0;
    let totalBytes = 0;
    let rate: number | null = 0;
    for (const upload of uploads) {
      doneBytes += upload.doneBytes;
      totalBytes += upload.totalBytes!;
      rate = rate === null || upload.rateBytesPerSecond === null ? null : rate + upload.rateBytesPerSecond;
    }
    const whole = { doneBytes, totalBytes, rateBytesPerSecond: rate, progressAt: null };
    return { doneBytes, totalBytes, remainingSeconds: remainingSeconds(whole, target.uploadLimitMbit) };
  }

  /** A line of restic: announced at most once a second; a first copy also keeps its progress. */
  private progressed(p: CopyProgress, live: Live, target: Target, progresses: Progresses): void {
    if (progresses !== null) {
      for (const progress of progresses) {
        try {
          progress?.seen(p);
        } catch (err) {
          this.uploadNotStored(err);
        }
      }
    }
    this.ctx.announce({ ...live, ...this.firstLive(progresses, target), percent: p.percent }, false);
  }

  /** Never throws. */
  private flush(progresses: Progresses, reason: Parameters<FirstCopyProgress['flush']>[0]): void {
    if (progresses === null) return;
    for (const progress of progresses) {
      try {
        progress?.flush(reason);
      } catch (err) {
        this.uploadNotStored(err);
      }
    }
  }

  /**
   * S3: the first copy made room. Its progress is stored, each member that is a first copy is told paused; no further
   * first copy begins; the pairs count for nothing.
   */
  private madeRoom(members: Member[], target: Target, progresses: Progresses, firstOf: boolean[] | null): void {
    this.yielded = true;
    this.flush(progresses, 'yield');
    for (const [index, { item }] of members.entries()) {
      if (firstOf?.[index] !== true) continue;
      this.ctx.step(item.name, 'info', 'upload_paused', this.pausedData(item, target, progresses?.[index] ?? null, 'yield'));
    }
  }

  /** What upload_paused says of the progress: as the attempt has it, else as stored. */
  private pausedData(item: Item, target: Target, progress: FirstCopyProgress | null, reason: 'yield' | 'cancelled'): RunStep['data'] {
    let upload = progress?.upload ?? null;
    if (upload === null) {
      try {
        upload = this.ctx.pairs.get(item.id, target.id)?.upload ?? null;
      } catch {
        upload = null;
      }
    }
    return { targetName: target.name, reason, doneBytes: upload?.doneBytes ?? 0, totalBytes: upload?.totalBytes ?? null, copy: 1 };
  }

  /**
   * The run was cancelled or stopped during a call: the pairs stay as they were, the section ends. A cancel pauses each
   * member that is a first copy still uploading (`firstOf`; upload_paused cancelled); any other end says cancelled or
   * interrupted.
   */
  private abortedAt(members: Member[], target: Target, progresses: Progresses, firstOf: boolean[] | null): void {
    const end = this.aborted();
    this.over = true;
    for (const [index, { item }] of members.entries()) {
      if (firstOf?.[index] === true && end === 'cancelled') {
        this.ctx.step(item.name, 'warning', 'upload_paused', this.pausedData(item, target, progresses?.[index] ?? null, 'cancelled'));
      } else {
        this.ctx.step(item.name, 'warning', end, { ...pairData(target), copy: 1 });
      }
    }
    this.ends.push(end);
  }

  /** The abort between two calls, told in one step without an entry's name. */
  private abortedBetween(): void {
    const end = this.aborted();
    this.over = true;
    this.ctx.step(null, 'warning', end, { copy: 1 });
    this.ends.push(end);
  }

  /** A stop of the app interrupts the run, a press of the button cancels it. */
  private aborted(): Aborted {
    return this.ctx.signal.reason === ABORT_BY_STOP ? 'interrupted' : 'cancelled';
  }

  /** The run itself was cancelled or stopped: restic's cancel, or anything else thrown once the run's signal is aborted. */
  private abortedByRun(err: unknown): boolean {
    if (!this.ctx.signal.aborted) return false;
    return !(err instanceof ResticError) || err.kind === 'cancelled';
  }

  /** The copy ended because the queue aborted the signal of `uploading` to make room, while the run itself goes on. */
  private endedByYield(err: unknown, yieldSignal: AbortSignal | null): boolean {
    return err instanceof ResticError && err.kind === 'cancelled' && yieldSignal !== null && yieldSignal.aborted
      && yieldSignal.reason === ABORT_BY_YIELD && !this.ctx.signal.aborted && !this.ctx.stopSignal.aborted;
  }

  /** The copy ended because the queue aborted the signal of `working` for a changed upload limit, while the run goes on. */
  private endedByLimit(err: unknown, limit: AbortSignal | null): boolean {
    return err instanceof ResticError && err.kind === 'cancelled' && limit !== null && limit.aborted
      && limit.reason === ABORT_BY_LIMIT && !this.ctx.signal.aborted && !this.ctx.stopSignal.aborted;
  }

  /** Tells the queue in which phase of a first copy this run is (S1); the signal it gives, or null. Never throws. */
  private uploadPhase(on: boolean): AbortSignal | null {
    try {
      return this.ctx.uploading(on);
    } catch (err) {
      this.log(`Lauf ${this.ctx.runId}: Hochladen nicht gemeldet: ${describeError(err)}`);
      return null;
    }
  }

  /** Never throws. */
  private tried(item: Item, target: Target): void {
    try {
      this.ctx.tried(item, target);
    } catch (err) {
      this.log(`Lauf ${this.ctx.runId}: Versuch nicht weitergegeben: ${describeError(err)}`);
    }
  }

  /** The pair's row before restic starts. Never throws: writePair makes it again where it is needed. */
  private ensurePair(item: Item, target: Target): void {
    try {
      this.ctx.pairs.ensure(item.id, target.id);
    } catch (err) {
      this.log(`Lauf ${this.ctx.runId}: Paar nicht angelegt: ${describeError(err)}`);
    }
  }

  /** The progress of a first copy is for the display; a failure to store it is logged once per section. */
  private uploadNotStored(err: unknown): void {
    if (this.uploadStoreFailed) return;
    this.uploadStoreFailed = true;
    this.log(`Lauf ${this.ctx.runId}: Fortschritt der Kopie nicht gespeichert: ${describeError(err)}`);
  }

  /** For the log: a ResticError by its message (command, kind, exit code; never restic's text), else name and message. */
  private kindOf(err: unknown): string {
    return err instanceof ResticError ? err.message : describeError(err);
  }

  /** One line; never throws. */
  private log(line: string): void {
    try {
      this.ctx.log(line.replace(/\s+/g, ' ').slice(0, DETAIL_MAX));
    } catch {
      // Nothing is left to tell.
    }
  }
}
