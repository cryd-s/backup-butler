import { COPY_SIZE_CACHE_MS, type Limits, limitSignal } from '../limits.ts';
import type { ResticClient } from '../restic/client.ts';
import type { Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';

// CL12: a size that was read never expires (the state does not change); a failure (null) is asked again after
// COPY_SIZE_CACHE_MS. The cache holds at most COPY_SIZE_ENTRIES_MAX entries.
// The size of a first copy as the overview asks for it (Design 9, 11): `stats --mode raw-data` of one state, one call at
// a time in the whole app (CL5), the answer kept for a while. A failure is never told: only null, and nothing of the
// text of restic is kept.

export interface CopySizesDeps {
  restic: Pick<ResticClient, 'stateSize'>;
  targetService: Pick<TargetService, 'access'>;
  limits: Limits;
  now?: () => Date;
}

interface Entry {
  /** Set once the call has ended (null: it failed or ran out of time); undefined while it is under way or in line. */
  value?: number | null;
  expiresAt: number;
  done: Promise<number | null>;
}

/** Most entries of the cache (CL12). */
export const COPY_SIZE_ENTRIES_MAX = 500;

/**
 * CL5, CP50, CL12: höchstens ein `stats` zur selben Zeit in der App; eine gelesene Größe je (Quelle, Stand) bleibt, ein
 * Fehler (null) COPY_SIZE_CACHE_MS; höchstens COPY_SIZE_ENTRIES_MAX Einträge.
 */
export class CopySizes {
  private readonly cache = new Map<string, Entry>();
  /** The end of the last call in line: the next one begins when it has ended. */
  private tail: Promise<unknown> = Promise.resolve();

  private readonly deps: CopySizesDeps;

  constructor(deps: CopySizesDeps) {
    this.deps = deps;
  }

  /**
   * The size or null; never throws. `waitMs`: the asker waits that long; the call goes on to its limit
   * (limits.of('copyStats', kind)) and fills the cache. Without it, to the end.
   */
  async size(source: Target, stateId: string, opts?: { waitMs?: number }): Promise<number | null> {
    try {
      const now = (this.deps.now ?? (() => new Date()))().getTime();
      const key = `${source.id}\u0000${stateId}`;
      let entry = this.cache.get(key);
      if (entry !== undefined && entry.value !== undefined && entry.expiresAt <= now) {
        this.cache.delete(key);
        entry = undefined;
      }
      if (entry === undefined) {
        entry = this.start(source, stateId);
        this.makeRoom();
        this.cache.set(key, entry);
      }
      if (entry.value !== undefined) return entry.value;
      const waitMs = opts?.waitMs;
      if (waitMs === undefined) return await entry.done;
      let stop = (): void => {};
      const timeUp = new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), waitMs);
        stop = () => clearTimeout(timer);
      });
      try {
        return await Promise.race([entry.done, timeUp]);
      } finally {
        stop();
      }
    } catch {
      return null;
    }
  }

  private start(source: Target, stateId: string): Entry {
    const entry: Entry = { expiresAt: Number.POSITIVE_INFINITY, done: Promise.resolve(null) };
    const call = this.tail.then(() => this.ask(source, stateId));
    // ask never rejects, so the line never breaks.
    this.tail = call;
    entry.done = call.then((value) => {
      entry.value = value;
      if (value === null) entry.expiresAt = (this.deps.now ?? (() => new Date()))().getTime() + COPY_SIZE_CACHE_MS;
      return value;
    });
    return entry;
  }

  /** Drops the oldest entry whose call has ended while the cache is full; one under way is never dropped. */
  private makeRoom(): void {
    while (this.cache.size >= COPY_SIZE_ENTRIES_MAX) {
      const oldest = [...this.cache].find(([, entry]) => entry.value !== undefined);
      if (oldest === undefined) return;
      this.cache.delete(oldest[0]);
    }
  }

  private async ask(source: Target, stateId: string): Promise<number | null> {
    try {
      const repo = this.deps.targetService.access(source);
      const signal = limitSignal(this.deps.limits.of('copyStats', source.kind));
      const size = await this.deps.restic.stateSize(repo, stateId, signal);
      return Number.isFinite(size) && size >= 0 ? size : null;
    } catch {
      return null;
    }
  }
}
