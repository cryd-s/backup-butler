import { FILE_ACCESS_MS, HANGING_FILE_CALLS_MAX, TimeLimitError } from '../limits.ts';

/*
 * A file call in Node cannot be aborted: its promise can be given up on, but its thread in libuv's pool stays busy
 * until the disk answers. So a work given up on is still counted as hanging until it returns, and while
 * HANGING_FILE_CALLS_MAX works hang, the accesses of requests are refused instead of taking further threads.
 *
 * One exception to "one work, one thread" (Etappe 15): readDirents (fs/dirents.ts) in a folder whose file system does
 * not name the kinds of its entries asks for all of them side by side, so such a work can fill the pool until they are
 * answered. That is the price of not asking for them on the main thread, where the whole server stood still meanwhile.
 */

/** Works running for FILE_ACCESS_MS or longer, given up on or not. */
let hanging = 0;

/** How many works are hanging now. */
export function hangingFileCalls(): number {
  return hanging;
}

/**
 * Runs `work` (file calls one after another, never side by side: one work takes at most one thread) and settles with
 * it, or rejects with `signal.reason` as soon as `signal` aborts before; what `work` delivers or throws after that is
 * dropped. If `signal` is aborted already, nothing begins. A work still running FILE_ACCESS_MS after it began counts
 * as hanging until it ends. While HANGING_FILE_CALLS_MAX works hang, none begins: the call rejects at once with
 * `new TimeLimitError(FILE_ACCESS_MS)`. With `{ refuse: false }` the work is counted but never refused (so call the
 * check of the target and the check of a folder in a run; only the accesses of requests are refused).
 */
export function fileCall<T>(work: () => Promise<T>, signal?: AbortSignal, options?: { refuse?: boolean }): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (options?.refuse !== false && hanging >= HANGING_FILE_CALLS_MAX) {
    return Promise.reject(new TimeLimitError(FILE_ACCESS_MS));
  }

  let running: Promise<T>;
  try {
    running = work();
  } catch (err) {
    return Promise.reject(err);
  }

  // The bookkeeping, which also runs when the work returns after it was given up on: counted up at most once,
  // counted down once when the work ends, in whatever order abort and the work's answer arrive.
  let counted = false;
  const timer = setTimeout(() => {
    counted = true;
    hanging++;
  }, FILE_ACCESS_MS);
  timer.unref();
  const ended = () => {
    clearTimeout(timer);
    if (counted) {
      counted = false;
      hanging--;
    }
  };

  return new Promise<T>((resolve, reject) => {
    let givenUp = false;
    const giveUp = () => {
      givenUp = true;
      reject(signal!.reason);
    };
    // Removed when the work answers, and by `once` when the signal aborts: none stays on the signal.
    signal?.addEventListener('abort', giveUp, { once: true });
    running.then(
      (value) => {
        ended();
        if (givenUp) return;
        signal?.removeEventListener('abort', giveUp);
        resolve(value);
      },
      (err: unknown) => {
        ended();
        if (givenUp) return;
        signal?.removeEventListener('abort', giveUp);
        reject(err);
      },
    );
  });
}
