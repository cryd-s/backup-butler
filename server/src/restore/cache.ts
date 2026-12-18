import type { DirListing } from '../restic/client.ts';

// Two caches in memory for reading states: the lists of states for a while, the folders of states (which never
// change) up to a number of folders and of entries.

/** Each value for `ttlMs` after it was set; `now` is the clock (tests give their own). */
export class TtlCache<K, V> {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly values = new Map<K, { value: V; at: number }>();

  constructor(ttlMs: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  /** The value while it is younger than ttlMs; an older one is dropped. */
  get(key: K): V | undefined {
    const held = this.values.get(key);
    if (held === undefined) return undefined;
    if (this.now() - held.at >= this.ttlMs) {
      this.values.delete(key);
      return undefined;
    }
    return held.value;
  }

  set(key: K, value: V): void {
    // Expired values of other keys go with every set, so the map does not grow with keys never asked again.
    const now = this.now();
    for (const [other, held] of this.values) if (now - held.at >= this.ttlMs) this.values.delete(other);
    this.values.set(key, { value, at: now });
  }

  delete(key: K): void {
    this.values.delete(key);
  }

  clear(): void {
    this.values.clear();
  }
}

/**
 * Folders of states by `${targetId}\u0000${stateId}\u0000${treePath}`. The oldest set goes first, until at most
 * `folders` folders with at most `entries` entries together are held. A state never changes: nothing here gets old.
 */
export class BrowseCache {
  private readonly folders: number;
  private readonly entries: number;
  /** In the order they were set: the first is the oldest. */
  private readonly listings = new Map<string, DirListing>();
  private held = 0;

  constructor(opts: { folders: number; entries: number }) {
    this.folders = opts.folders;
    this.entries = opts.entries;
  }

  get(key: string): DirListing | undefined {
    return this.listings.get(key);
  }

  set(key: string, listing: DirListing): void {
    this.drop(key);
    this.listings.set(key, listing);
    this.held += listing.entries.length;
    while (this.listings.size > this.folders || this.held > this.entries) {
      const oldest = this.listings.keys().next();
      if (oldest.done === true) break;
      this.drop(oldest.value);
    }
  }

  private drop(key: string): void {
    const listing = this.listings.get(key);
    if (listing === undefined) return;
    this.listings.delete(key);
    this.held -= listing.entries.length;
  }
}
