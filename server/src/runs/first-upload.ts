import { UPLOAD_PROGRESS_WRITE_MS, UPLOAD_RATE_MIN_MS, UPLOAD_STALL_MS, uploadBytesPerSecond } from '../limits.ts';
import type { PairKey, PairState, PairStore } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import { isInternetKind } from '../targets/kinds.ts';

// The first upload of a folder to a target over the internet (Spec 2.4, „Das
// erste Hochladen"): whether a pair is one, how long it still takes, whether it
// stalls, and its progress in the store. restic cannot continue a state; it
// only uploads nothing twice that the target's index holds. So each attempt
// reads the folder from the start, and the mark of an attempt is the highest
// bytes_done any attempt reached.

type Upload = NonNullable<PairState['upload']>;

/**
 * Whether two lists of the subfolders a folder leaves out name the same ones, in any order (`Item.excluded`). What an
 * attempt counted (bytes done, the total) belongs to the list it was made with.
 */
export function sameChoice(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const names = new Set(a);
  return b.every((name) => names.has(name));
}

/** Over the internet and not complete: begun or never tried. */
export function isFirstUpload(target: Pick<Target, 'kind'>, pair: PairState | null): boolean {
  return isInternetKind(target.kind) && pair?.firstComplete !== true;
}

/**
 * (total − done) / Rate; ohne Rate / Grenze in B/s; ohne beides null. Nach einer geänderten Grenze gilt die Grenze,
 * bis neu gemessen ist (the restart for the limit clears the rate). Whole seconds, rounded up; null without a total.
 */
export function remainingSeconds(upload: Upload, uploadLimitMbit: number | null): number | null {
  if (upload.totalBytes === null) return null;
  const rest = Math.max(0, upload.totalBytes - upload.doneBytes);
  const rate = upload.rateBytesPerSecond !== null && upload.rateBytesPerSecond > 0
    ? upload.rateBytesPerSecond
    : uploadLimitMbit === null ? null : uploadBytesPerSecond(uploadLimitMbit);
  return rate === null ? null : Math.ceil(rest / rate);
}

/** Begun, not complete, and its mark last grew UPLOAD_STALL_MS ago or longer. */
export function uploadStalled(pair: PairState, now: Date): boolean {
  if (pair.upload === null || pair.firstComplete || pair.upload.progressAt === null) return false;
  const grewAt = Date.parse(pair.upload.progressAt);
  return Number.isFinite(grewAt) && now.getTime() - grewAt >= UPLOAD_STALL_MS;
}

/**
 * The progress of one attempt of one pair. Every status line goes to `seen`;
 * the store gets the mark (with the total and when it last grew) at most once
 * a minute and only when it grew, and at once on each `flush` but 'minute'.
 * The rate is the growth beyond the mark the attempt began with, per second
 * since it first grew beyond it; written only after UPLOAD_RATE_MIN_MS of
 * growth, then every UPLOAD_RATE_MIN_MS and at the end of the attempt. A
 * restart for the limit clears it: until measured anew, the limit counts.
 */
export class UploadProgress {
  private readonly pairs: Pick<PairStore, 'get' | 'setUpload'>;
  private readonly key: PairKey;
  private readonly now: () => Date;
  /** The highest bytes_done of all attempts. */
  private mark = 0;
  /** The mark when this attempt began: below it, restic rereads what an attempt before read. */
  private startMark = 0;
  private total: number | null = null;
  private rate: number | null = null;
  private progressAt: string | null = null;
  /** When the mark first grew beyond startMark in this attempt. */
  private growthFrom: number | null = null;
  private writtenAt = 0;
  private writtenMark = 0;
  /** When this attempt last wrote a measured rate. */
  private rateAt: number | null = null;

  constructor(pairs: Pick<PairStore, 'get' | 'setUpload'>, key: PairKey, now: () => Date) {
    this.pairs = pairs;
    this.key = key;
    this.now = now;
  }

  /**
   * upload_done_bytes = 0 when it is null (S8: „begonnen"), and upload_progress_at = now, so that two days without
   * any growth warn as well (uploadStalled); takes what earlier attempts reached. The row must exist.
   */
  begin(): void {
    const pair = this.pairs.get(this.key.itemId, this.key.targetId);
    if (pair === null) throw new TypeError(`No pair of item ${this.key.itemId} and target ${this.key.targetId}`);
    const upload = pair.upload;
    const begunAt = this.now().toISOString();
    if (upload === null) this.pairs.setUpload(this.key.itemId, this.key.targetId, { doneBytes: 0, progressAt: begunAt });
    this.mark = upload?.doneBytes ?? 0;
    this.startMark = this.mark;
    this.writtenMark = this.mark;
    this.total = upload?.totalBytes ?? null;
    this.rate = upload?.rateBytesPerSecond ?? null;
    this.progressAt = upload === null ? begunAt : upload.progressAt;
    this.writtenAt = this.now().getTime();
  }

  /** The mark this attempt began with: what „liest bis zur Stelle von vorher" reads up to. */
  get rereadOf(): number {
    return this.startMark;
  }

  /** As it stands now, with the rate measured in this attempt, else the one stored when it began. */
  get upload(): Upload {
    return { doneBytes: this.mark, totalBytes: this.total, rateBytesPerSecond: this.rate, progressAt: this.progressAt };
  }

  /** One status line of restic. rereading: still below the mark this attempt began with. */
  seen(bytesDone: number, totalBytes: number): { rereading: boolean } {
    const at = this.now().getTime();
    this.total = totalBytes;
    if (bytesDone > this.mark) {
      this.mark = bytesDone;
      this.progressAt = new Date(at).toISOString();
      this.growthFrom ??= at;
    }
    const rateDue = this.measured(at) !== null && (this.rateAt === null || at - this.rateAt >= UPLOAD_RATE_MIN_MS);
    const progressDue = this.mark > this.writtenMark && at - this.writtenAt >= UPLOAD_PROGRESS_WRITE_MS;
    if (rateDue || progressDue) this.flush('minute');
    return { rereading: bytesDone < this.startMark };
  }

  /** Writes the progress now; limit: also upload_rate = null. Each reason but 'minute' ends the attempt or a pause of it. */
  flush(reason: 'minute' | 'yield' | 'limit' | 'choice' | 'cancel' | 'error' | 'end'): void {
    const at = this.now().getTime();
    const patch: { doneBytes: number; totalBytes: number | null; progressAt: string | null; rateBytesPerSecond?: number | null } = {
      doneBytes: this.mark, totalBytes: this.total, progressAt: this.progressAt,
    };
    if (reason === 'limit') {
      patch.rateBytesPerSecond = null;
    } else {
      const measured = this.measured(at);
      const due = reason !== 'minute' || this.rateAt === null || at - this.rateAt >= UPLOAD_RATE_MIN_MS;
      if (measured !== null && due) patch.rateBytesPerSecond = measured;
    }
    this.pairs.setUpload(this.key.itemId, this.key.targetId, patch);
    this.writtenAt = at;
    this.writtenMark = this.mark;
    if (patch.rateBytesPerSecond !== undefined) {
      this.rate = patch.rateBytesPerSecond;
      if (patch.rateBytesPerSecond !== null) this.rateAt = at;
    }
  }

  /** Bytes a second of the growth in this attempt, once it grew for UPLOAD_RATE_MIN_MS; else null. */
  private measured(at: number): number | null {
    if (this.growthFrom === null || at - this.growthFrom < UPLOAD_RATE_MIN_MS) return null;
    return Math.round(((this.mark - this.startMark) * 1000) / (at - this.growthFrom));
  }
}
