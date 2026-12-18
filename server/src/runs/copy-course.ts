import type { CopyDirectReason } from '../api-types.ts';
import type { PairState } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import { combinable } from '../targets/two-targets.ts';
import { directAllowed, type EntryPlan } from './copy-plan.ts';

// Pure (Teil 5, Design 3, CD6, CP33 to CP35): which target an entry is backed up into directly while it is held, what
// a failure there changes, and which copies the copy section gets at the end. No database, no restic, no clock.

/** Was der Kopierabschnitt von einem Eintrag bekommt: den Stand `state` aus `sourceId` nach `targetId` kopieren. */
export interface CopyOrder {
  itemId: string;
  sourceId: string;
  targetId: string;
  /** Kennung in der Quelle; time null: in diesem Lauf gespeichert (die Zeit kommt aus der Liste von T nach der Kopie). */
  state: { id: string; time: string | null };
}

/** Wie ein direktes Backup im Anhalten endete. stored: ein zählender Stand (ok oder warning). */
export type DirectEnd =
  | { kind: 'stored'; snapshotId: string }
  | { kind: 'failed'; side: 'target' | 'entry' }
  | { kind: 'aborted' }
  | { kind: 'skipped' };   // CP34

/**
 * Ein Schritt, den der Ablauf jetzt verlangt; reason source_failed (nach einem Fehler an der Quelle) oder, wenn die
 * Neuprüfung die Quelle verlor (CL13), source_unreachable bzw. source_usb_missing; copy_first_refused: das Paar wird rot
 * (aus keep und ended); copy_direct: dieses Ziel wird jetzt direkt gesichert (nur aus begin, Review M1).
 */
export interface CourseNote { code: 'copy_direct' | 'copy_first_refused'; targetId: string; sourceId: string; reason: CopyDirectReason }

export interface DirectCourseDeps {
  /** The entry the plan belongs to: every CopyOrder names it (EntryPlan does not hold it). */
  itemId: string;
  pair(targetId: string): PairState | null;
  target(id: string): Target | null;
  combinable?: (source: Pick<Target, 'kind'>, dest: Pick<Target, 'kind'>) => boolean;
}

/** Der Ablauf eines Eintrags im Anhalten (Design 3, CD6, CP33 bis CP35); rein. */
export class DirectCourse {
  readonly #plan: EntryPlan;
  readonly #deps: DirectCourseDeps;
  readonly #fits: (source: Pick<Target, 'kind'>, dest: Pick<Target, 'kind'>) => boolean;
  /** The targets of the plan that are still in the course (keep). */
  readonly #kept: Set<string>;
  /** The direct backups still to try, in their order. */
  #queue: string[];
  /** The direct backups that ended (stored or failed): their pair ended through a backup of its own. */
  readonly #tried = new Set<string>();
  /** Copies with `state: null` that wait for the state of the source in this hold. */
  readonly #waiting = new Set<string>();
  /** Copies that have their state, by target. */
  readonly #orders = new Map<string, CopyOrder>();
  /**
   * Review M1: the copy_direct of each waiting copy a failure or a loss of the source turned direct, by target. Given
   * out by begin() when that target is really backed up directly; dropped when #storedAt turns it into a copy, or when
   * the course ends before it (the log never announces a direct backup that did not happen).
   */
  readonly #announce = new Map<string, CourseNote>();
  /** At least one direct backup of this hold stored a counting state. */
  #stored = false;
  /** How the course ended early: a failure at the entry (CP35) or an abort. */
  #over: 'entry' | 'aborted' | null = null;

  constructor(plan: EntryPlan, deps: DirectCourseDeps) {
    this.#plan = plan;
    this.#deps = deps;
    this.#fits = deps.combinable ?? combinable;
    this.#kept = new Set(plan.pairs.map((pair) => pair.targetId));
    this.#queue = [];
    for (const pair of plan.pairs) {
      if (pair.kind === 'direct') this.#queue.push(pair.targetId);
      else if (pair.kind === 'copy') {
        if (pair.state === null) this.#waiting.add(pair.targetId);
        else this.#orders.set(pair.targetId, this.#order(pair.sourceId, pair.targetId, pair.state));
      }
    }
  }

  /**
   * Nach der Neuprüfung (ED17): nur diese Ziele bleiben; die anderen haben ihren Schritt schon.
   * CL13: Verliert die Neuprüfung die Quelle des Laufs vor ihrem Backup, werden die wartenden Kopien wie nach einem
   * Fehler an der Quelle umgewandelt, mit dem Grund `lost` (Vorgabe source_unreachable); zurück kommen die Schritte
   * copy_first_refused, ein copy_direct erst mit begin() (Review M1); sonst [].
   */
  keep(targetIds: readonly string[], lost?: 'source_unreachable' | 'source_usb_missing'): CourseNote[] {
    const keep = new Set(targetIds);
    const source = this.#plan.sourceId;
    const sourceLost = source !== null && !keep.has(source) && this.#plan.sourceInRun && this.#queue.includes(source)
      && !this.#stored;
    for (const id of [...this.#kept]) {
      if (keep.has(id)) continue;
      // A dropped target has its step already; a waiting copy into it gets nothing.
      this.#kept.delete(id);
      this.#waiting.delete(id);
      this.#orders.delete(id);
    }
    this.#queue = this.#queue.filter((id) => keep.has(id));
    return sourceLost ? this.#convertWaiting(source, lost ?? 'source_unreachable') : [];
  }

  /** Das Ziel des nächsten direkten Backups im Anhalten, ohne es zu verbrauchen; null: keines (dann nicht anhalten). */
  next(): string | null {
    if (this.#over !== null) return null;
    return this.#queue[0] ?? null;
  }

  /**
   * Review M1: das direkte Backup nach `targetId` (das next() nannte) beginnt jetzt. Machte ein Fehler oder der Verlust
   * der Quelle aus seiner wartenden Kopie ein direktes Backup, kommt dessen Schritt copy_direct jetzt zurück, einmal;
   * sonst []. Wird so ein Ziel vorher zur Kopie des ersten Erfolgs (CP33) oder endet der Ablauf vorher, gibt es keinen.
   */
  begin(targetId: string): CourseNote[] {
    const note = this.#announce.get(targetId);
    if (note === undefined || this.next() !== targetId) return [];
    this.#announce.delete(targetId);
    return [note];
  }

  /**
   * Wie das direkte Backup nach `targetId` (das next() nannte) endete; gibt die Schritte, die jetzt zu schreiben sind.
   * Nur für ein Backup, das begonnen wurde (stored, failed: sein Paar hat das Backup selbst geschrieben) oder das nicht
   * mehr beginnt (skipped, aborted). Scheitert der Eintrag vor dem Backup: entryFailed().
   */
  ended(targetId: string, end: DirectEnd): CourseNote[] {
    if (this.next() !== targetId) throw new TypeError(`DirectCourse: ${targetId} is not the next direct target`);
    this.#queue.shift();
    switch (end.kind) {
      case 'stored':
        this.#tried.add(targetId);
        this.#storedAt(targetId, end.snapshotId);
        return [];
      case 'failed':
        this.#tried.add(targetId);
        if (end.side === 'entry') {
          this.#over = 'entry';
          this.#queue = [];
          return [];
        }
        return this.#failedAt(targetId);
      case 'skipped':
        // CP34: a target removed while the entry was held counts as a failure at the target, without a step of its own;
        // its pair is gone with it, so no later rule names it.
        this.#kept.delete(targetId);
        return this.#failedAt(targetId);
      case 'aborted':
        this.#over = 'aborted';
        this.#queue = [];
        return [];
    }
  }

  /**
   * Der Eintrag scheiterte, bevor das nächste direkte Backup begann (er ließ sich nicht anhalten oder herunterfahren,
   * seine Dateien waren nicht lesbar; CP35): Der Ablauf ist zu Ende. Anders als ended(…, failed/entry) gilt dabei kein
   * Ziel als versucht: Kein Backup hat ein Paar geschrieben, also nennt settle() jedes Paar rot, das nicht durch ein
   * eigenes Backup endete (CL15 ausgenommen). Nach einem Ende des Ablaufs ohne Wirkung.
   */
  entryFailed(): void {
    if (this.#over !== null) return;
    this.#over = 'entry';
    this.#queue = [];
  }

  /** Am Ende: die Aufträge des Kopierabschnitts und die Ziele, deren Paar rot wird (Fehler am Eintrag, CP35). */
  settle(): { orders: CopyOrder[]; red: string[] } {
    const inPlan = this.#plan.pairs.map((pair) => pair.targetId).filter((id) => this.#kept.has(id));
    if (this.#over === 'aborted') return { orders: [], red: [] };
    // CP35, CL15: every pair of the entry in this run is red, but those whose own backup ended, a pair that holds the
    // newest state already (present) and a first copy that waits for the source (waiting, CL1: no fault).
    if (this.#over === 'entry') {
      const calm = new Set(this.#plan.pairs.filter((pair) => pair.kind === 'present' || pair.kind === 'waiting').map((pair) => pair.targetId));
      return { orders: [], red: inPlan.filter((id) => !this.#tried.has(id) && !calm.has(id)) };
    }
    const orders = inPlan.map((id) => this.#orders.get(id)).filter((order): order is CopyOrder => order !== undefined);
    return { orders, red: [] };
  }

  /** CP33: every direct target not tried yet becomes a copy of this state, unless the two cannot be opened together. */
  #storedAt(targetId: string, snapshotId: string): void {
    this.#stored = true;
    const state = { id: snapshotId, time: null };
    const from = this.#deps.target(targetId);
    this.#queue = this.#queue.filter((id) => {
      const dest = this.#deps.target(id);
      if (from === null || dest === null || !this.#fits(from, dest)) return true;
      this.#orders.set(id, this.#order(targetId, id, state));
      // M1: a copy now, never backed up directly: its copy_direct is never written.
      this.#announce.delete(id);
      return false;
    });
    if (targetId === this.#plan.sourceId) {
      for (const id of this.#waiting) this.#orders.set(id, this.#order(targetId, id, state));
      this.#waiting.clear();
    }
  }

  /** A failure at the target: when it was the source of the run and nothing is stored yet, the waiting copies change. */
  #failedAt(targetId: string): CourseNote[] {
    const sourceId = this.#plan.sourceId;
    if (!this.#plan.sourceInRun || sourceId === null || targetId !== sourceId || this.#stored) return [];
    return this.#convertWaiting(sourceId, 'source_failed');
  }

  /**
   * The source of the run gives no state in this hold (failed or lost in the recheck): each waiting copy, in plan
   * order, is backed up directly at the back of the queue if Regel E allows it (its copy_direct waits for begin(), M1),
   * else refused (its pair turns red; that note comes back now).
   */
  #convertWaiting(sourceId: string, reason: CopyDirectReason): CourseNote[] {
    const notes: CourseNote[] = [];
    for (const id of this.#plan.pairs.map((pair) => pair.targetId)) {
      if (!this.#waiting.has(id)) continue;
      this.#waiting.delete(id);
      const dest = this.#deps.target(id);
      // Removed from the store meanwhile: nothing to back up there, and no step (CP34).
      if (dest === null) continue;
      if (directAllowed(dest, this.#deps.pair(id), sourceId)) {
        this.#queue.push(id);
        this.#announce.set(id, { code: 'copy_direct', targetId: id, sourceId, reason });
      } else {
        notes.push({ code: 'copy_first_refused', targetId: id, sourceId, reason });
      }
    }
    return notes;
  }

  #order(sourceId: string, targetId: string, state: { id: string; time: string | null }): CopyOrder {
    return { itemId: this.#deps.itemId, sourceId, targetId, state: { id: state.id, time: state.time } };
  }
}
