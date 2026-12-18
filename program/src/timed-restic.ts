import type { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';

// The text window names how long each read at the destination took: with a slow destination (OneDrive) these numbers are
// all the owner can read out. The facade is wrapped, not changed: every call goes to the real object, and what is
// reported is the name of the call, the milliseconds and whether it resolved, never a path, an id, an argument or a
// word of an error.

/** The calls that return a promise and are measured; `version` and the `dump…` streams go through as they are. */
const MEASURED: ReadonlySet<string | symbol> = new Set(['repositoryId', 'listStates', 'listDir', 'walkTree', 'walkState', 'restore']);

/**
 * `restic` as it is, with the calls of MEASURED reported once when they settle: `report(name, ms, ok)`. A `report` that
 * throws changes nothing. The real object is `this` of every call (it has private fields, a proxy would not do).
 */
export function timedRestic(
  restic: ReadOnlyRestic, report: (call: string, ms: number, ok: boolean) => void, now: () => number = Date.now,
): ReadOnlyRestic {
  const say = (call: string, began: number, ok: boolean): void => {
    try {
      report(call, now() - began, ok);
    } catch {
      // A line that cannot be written must not end a read.
    }
  };
  return new Proxy(restic, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      if (!MEASURED.has(name)) return (...args: unknown[]): unknown => method.apply(target, args);
      return (...args: unknown[]): unknown => {
        const began = now();
        const call = String(name);
        let pending: unknown;
        try {
          pending = method.apply(target, args);
        } catch (err) {
          say(call, began, false);
          throw err;
        }
        if (!(pending instanceof Promise)) return pending;
        return pending.then(
          (result: unknown) => {
            say(call, began, true);
            return result;
          },
          (err: unknown) => {
            say(call, began, false);
            throw err;
          },
        );
      };
    },
  });
}
