import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileCall } from '../fs/bounded.ts';
import { FILE_ACCESS_MS, limitSignal, TimeLimitError } from '../limits.ts';
import { notOnDisk } from '../restore/destination.ts';
import type { Target } from '../store/targets.ts';

// The catch-up of a USB-Platte (Ziele außerhalb, Teil 4; the design, section 2 „Nachholen"): at each tick of the
// scheduler, every USB-Platte that a run by schedule found missing (missedAt) is looked at: is it there again? Only
// three file accesses (the folder, its file system, the file config), never restic, never a write, and the tick never
// waits for them. Once a disk is seen there after it was not (after the start it counts as not there), its run is
// queued once; again only after it was seen missing. So another disk under the same name queues one run per plugging
// in, not one every 30 seconds.

/** What a look found: the disk there, missing, or unknown (an access ran out of time or was refused). */
export type Presence = 'there' | 'missing' | 'unknown';

/**
 * Whether the USB-Platte at `location` is there: the folder, on a disk (asked only with `fileSystemType`, as
 * TargetService does), the file config in it. Three file accesses, one after another, each a fileCall with the limit of
 * one (FILE_ACCESS_MS), refused at once while too many hang. Never rejects: an access that ran out of time or was
 * refused is unknown; any other failure (gone, not readable) is missing: there is nothing to catch up into.
 * An access that ran out of time still holds its thread: the answer unknown comes only once that file call returned,
 * so the look of UsbReturn lasts as long, and no second one at the same disk takes another thread meanwhile.
 */
export async function usbPresence(
  location: string, fileSystemType?: (dir: string) => Promise<number>, limitMs: number = FILE_ACCESS_MS,
): Promise<Presence> {
  /** The file call begun last, given up on or not. */
  let begun: Promise<unknown> | null = null;
  const step = <T>(work: () => Promise<T>): Promise<T> => fileCall(() => {
    const running = work();
    begun = running;
    return running;
  }, limitSignal(limitMs));
  try {
    if (!(await step(() => fsp.stat(location))).isDirectory()) return 'missing';
    if (await step(() => notOnDisk(fileSystemType, location))) return 'missing';
    return (await step(() => fsp.stat(path.join(location, 'config')))).isFile() ? 'there' : 'missing';
  } catch (err) {
    if (!(err instanceof TimeLimitError)) return 'missing';
    if (begun !== null) await (begun as Promise<unknown>).then(() => {}, () => {});
    return 'unknown';
  }
}

export interface UsbReturnDeps {
  /**
   * Whether the disk at a folder is there (usbPresence, with the file system as the app asks it). Settles only once
   * the file calls it began have returned, also those it gave up on: until then no new look at that disk begins.
   */
  presence(location: string): Promise<Presence>;
  /** Queues the run that catches the target up; may throw, as the queue does. Called only while not stopped. */
  catchUp(targetId: string): void;
  log(line: string): void;
}

/** Name and code of an error, never its message. */
function nameOf(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && code !== '' ? `${err.name} (${code})` : err.name;
}

export class UsbReturn {
  private readonly deps: UsbReturnDeps;
  /** Per USB-Platte that is missed: whether the last look saw it there. Memory only; after the start: not there. */
  private readonly seen = new Map<string, boolean>();
  /**
   * The disks a look is out for, until its file calls returned (a look that ran out of time included): no second one
   * begins meanwhile, however long a hanging one takes, so a hanging mount holds at most one thread.
   */
  private readonly looking = new Set<string>();
  /** The failure of a catch-up per target that was logged already; forgotten once one is queued. */
  private readonly failedTold = new Map<string, string>();
  private stopped = false;

  constructor(deps: UsbReturnDeps) {
    this.deps = deps;
  }

  /**
   * One tick: begins a look at each USB-Platte with missedAt that has none out, without waiting for any. A target
   * that is no longer missed (or gone) is forgotten.
   */
  look(targets: readonly Target[]): void {
    const missed = targets.filter((target) => target.kind === 'usb' && target.missedAt !== null);
    const ids = new Set(missed.map((target) => target.id));
    for (const id of [...this.seen.keys()]) if (!ids.has(id)) this.seen.delete(id);
    for (const id of [...this.failedTold.keys()]) if (!ids.has(id)) this.failedTold.delete(id);
    for (const target of missed) {
      if (this.looking.has(target.id)) continue;
      this.looking.add(target.id);
      void this.lookAt(target.id, target.location);
    }
  }

  /** After a start every disk counts as not there until a look sees it. */
  start(): void {
    this.stopped = false;
    this.seen.clear();
  }

  /** A look still out then queues nothing. */
  stop(): void {
    this.stopped = true;
  }

  private async lookAt(id: string, location: string): Promise<void> {
    try {
      let presence: Presence;
      try {
        presence = await this.deps.presence(location);
      } catch {
        presence = 'unknown';
      }
      if (this.stopped || presence === 'unknown') return;
      const before = this.seen.get(id) ?? false;
      this.seen.set(id, presence === 'there');
      if (presence !== 'there' || before) return;
      try {
        this.deps.catchUp(id);
        this.failedTold.delete(id);
      } catch (err) {
        // Not seen yet: the next look tries again, the failure is said once.
        this.seen.set(id, false);
        const line = `Nachholen einer USB-Platte nicht eingereiht: ${nameOf(err)}`;
        if (this.failedTold.get(id) !== line) {
          this.failedTold.set(id, line);
          this.deps.log(line);
        }
      }
    } finally {
      this.looking.delete(id);
    }
  }
}
