import { randomUUID } from 'node:crypto';
import { PREVIEW_ENTRIES_TOTAL_MAX, PREVIEWS_MAX } from './caps.ts';

// Q1: what a preview of the old place showed, under its previewId, so that "Ersetzen" replaces exactly that. In memory
// only: a restart forgets every preview. Bounded: at most PREVIEWS_MAX previews with at most PREVIEW_ENTRIES_TOTAL_MAX
// files together; a preview dropped for room, replaced by a newer one of the same request, or expired is gone alike
// (get answers null, the route preview_expired: the owner opens the dialog again).

export interface StoredPreview {
  targetId: string; stateId: string; paths: string[]; place: string;
  /** null: die Vorschau lag über PREVIEW_UPDATED_MAX; mit ihr gibt es kein "Ersetzen" (F1, Route in Aufgabe 6). */
  updated: ReadonlyMap<string, { sizeHere: number; mtimeHere: string }> | null;
}

interface Held {
  preview: StoredPreview;
  at: number;
  /** The request it answers: target, state, place and the set of paths. */
  key: string;
  entries: number;
}

/** One text per request: the paths as a set (sorted, each once). */
function keyOf(preview: Omit<StoredPreview, 'updated'>): string {
  return JSON.stringify([preview.targetId, preview.stateId, preview.place, [...new Set(preview.paths)].sort()]);
}

export class PreviewStore {
  private readonly validMs: number;
  private readonly now: () => number;
  /** In the order they were put: the first is the oldest. */
  private readonly previews = new Map<string, Held>();
  /** The files of all held previews together. */
  private entries = 0;

  /** main.ts gives PREVIEW_VALID_MS; `now` is the clock (tests give their own). */
  constructor(validMs: number, now: () => number = Date.now) {
    this.validMs = validMs;
    this.now = now;
  }

  /**
   * Keeps the preview under a new random id. Before: every expired preview goes, and the older preview of the same
   * request. After: the oldest go until at most PREVIEWS_MAX previews with at most PREVIEW_ENTRIES_TOTAL_MAX files are
   * held; the one just put always stays.
   */
  put(preview: StoredPreview): string {
    this.purge(this.now());
    const key = keyOf(preview);
    for (const [id, held] of this.previews) if (held.key === key) this.drop(id);
    const id = randomUUID();
    const entries = preview.updated?.size ?? 0;
    this.previews.set(id, { preview, at: this.now(), key, entries });
    this.entries += entries;
    for (const oldest of this.previews.keys()) {
      if (this.previews.size <= PREVIEWS_MAX && this.entries <= PREVIEW_ENTRIES_TOTAL_MAX) break;
      if (oldest === id) break;
      this.drop(oldest);
    }
    return id;
  }

  /**
   * Nur, wenn gültig und targetId, stateId, place und paths (als Menge) genau gleich; sonst null. Nimmt sie nicht
   * heraus. Every expired preview goes first.
   */
  get(id: string, key: Omit<StoredPreview, 'updated'>): StoredPreview | null {
    this.purge(this.now());
    const held = this.previews.get(id);
    if (held === undefined) return null;
    const { preview } = held;
    const fits = preview.targetId === key.targetId && preview.stateId === key.stateId && preview.place === key.place
      && held.key === keyOf(key);
    return fits ? preview : null;
  }

  /** How many previews are held now (tests). */
  held(): number {
    return this.previews.size;
  }

  private purge(now: number): void {
    for (const [id, held] of this.previews) if (now - held.at >= this.validMs) this.drop(id);
  }

  private drop(id: string): void {
    const held = this.previews.get(id);
    if (held === undefined) return;
    this.previews.delete(id);
    this.entries -= held.entries;
  }
}
