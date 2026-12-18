import { UPLOAD_PROGRESS_WRITE_MS, UPLOAD_RATE_MIN_MS } from '../limits.ts';
import type { CopyProgress } from '../restic/client.ts';
import type { PairKey, PairState, PairStore } from '../store/pairs.ts';

// The first copy of a container or a VM to a target over the internet (Design 5, CD14): its progress in the pair,
// as the first upload of a folder keeps it (first-upload.ts). restic copy tells packs, not bytes (CD13): the bytes
// done are the share of the packs of the size of the state in the source (`stats --mode raw-data`, CP40). After a
// resume restic counts only the packs still missing, so each attempt goes on from the value stored before it and
// never back (CL4, on every resume: CP41).

type Upload = NonNullable<PairState['upload']>;

/** Der Fortschritt einer ersten Kopie im Paar (CL4 bei jedem Weitermachen, CP40, CP41). */
export class FirstCopyProgress {
  private readonly pairs: Pick<PairStore, 'get' | 'setUpload'>;
  private readonly key: PairKey;
  private readonly now: () => Date;
  /** The size of the state in the source for this attempt; null: not known (CP40). */
  private size: number | null = null;
  /** upload_done_bytes when this attempt began: the share of the packs counts from here (CL4). */
  private base = 0;
  /** The highest bytes done of all attempts. */
  private mark = 0;
  private total: number | null = null;
  private rate: number | null = null;
  private progressAt: string | null = null;
  /** When the mark first grew beyond base in this attempt. */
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
   * Ein Versuch beginnt beim gespeicherten Wert (0 beim ersten); size: Gesamtzahl oder null. A pair never begun gets
   * upload_done_bytes 0 and upload_progress_at now („begonnen“, S8), so that two days without growth warn as well. A
   * known size is the total from now on; an unknown one keeps the stored total (CP40). The row must exist.
   */
  begin(size: number | null): void {
    const pair = this.pairs.get(this.key.itemId, this.key.targetId);
    if (pair === null) throw new TypeError(`No pair of item ${this.key.itemId} and target ${this.key.targetId}`);
    const upload = pair.upload;
    const at = this.now();
    const begunAt = at.toISOString();
    this.size = size;
    this.base = upload?.doneBytes ?? 0;
    this.mark = this.base;
    this.total = size ?? upload?.totalBytes ?? null;
    this.rate = upload?.rateBytesPerSecond ?? null;
    this.progressAt = upload === null ? begunAt : upload.progressAt;
    this.growthFrom = null;
    this.rateAt = null;
    if (upload === null) {
      this.pairs.setUpload(this.key.itemId, this.key.targetId, { doneBytes: 0, totalBytes: this.total, progressAt: begunAt });
    } else if (this.total !== upload.totalBytes) {
      this.pairs.setUpload(this.key.itemId, this.key.targetId, { totalBytes: this.total });
    }
    this.writtenAt = at.getTime();
    this.writtenMark = this.mark;
  }

  /** done = gespeichert + packsDone/packsTotal × (size − gespeichert), unter size; höchstens einmal je Minute geschrieben. */
  seen(p: CopyProgress): void {
    const at = this.now().getTime();
    const done = this.doneOf(p);
    if (done > this.mark) {
      this.mark = done;
      this.progressAt = new Date(at).toISOString();
      this.growthFrom ??= at;
    }
    const rateDue = this.measured(at) !== null && (this.rateAt === null || at - this.rateAt >= UPLOAD_RATE_MIN_MS);
    const progressDue = this.mark > this.writtenMark && at - this.writtenAt >= UPLOAD_PROGRESS_WRITE_MS;
    if (rateDue || progressDue) this.flush('minute');
  }

  /**
   * Writes the progress now. 'end' (restic ended with 0): done is the size. 'limit': also upload_rate = null, the limit
   * counts until measured anew. Each reason but 'minute' ends the attempt or a pause of it.
   */
  flush(reason: 'minute' | 'yield' | 'limit' | 'cancel' | 'error' | 'end'): void {
    const at = this.now().getTime();
    if (reason === 'end' && this.size !== null && this.size > this.mark) {
      this.mark = this.size;
      this.progressAt = new Date(at).toISOString();
    }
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

  get upload(): Upload {
    return { doneBytes: this.mark, totalBytes: this.total, rateBytesPerSecond: this.rate, progressAt: this.progressAt };
  }

  /** The bytes a line of restic stands for; below the size until restic ends with 0, never below the stored value. */
  private doneOf(p: CopyProgress): number {
    if (this.size === null || this.size <= this.base) return this.base;
    const share = p.packsTotal > 0 ? Math.min(1, Math.max(0, p.packsDone / p.packsTotal)) : 0;
    return Math.min(this.base + Math.floor(share * (this.size - this.base)), this.size - 1);
  }

  /** Bytes a second of the growth in this attempt, once it grew for UPLOAD_RATE_MIN_MS; else null. */
  private measured(at: number): number | null {
    if (this.growthFrom === null || at - this.growthFrom < UPLOAD_RATE_MIN_MS) return null;
    return Math.round(((this.mark - this.base) * 1000) / (at - this.growthFrom));
  }
}
