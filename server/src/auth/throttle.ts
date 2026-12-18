export interface ThrottleOptions {
  freeAttempts: number;
  baseSeconds: number;
  maxSeconds: number;
}

export const PER_IP: ThrottleOptions = { freeAttempts: 4, baseSeconds: 30, maxSeconds: 900 };
export const GLOBAL: ThrottleOptions = { freeAttempts: 19, baseSeconds: 30, maxSeconds: 900 };

export type ThrottleResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

const FORGET_AFTER_MS = 24 * 3_600_000;
// 2^60 is far above any realistic cap and still a finite double.
const MAX_EXPONENT = 60;

interface Entry {
  failures: number;
  lastFailureAt: number;
  blockedUntil: number;
}

export class LoginThrottle {
  private readonly options: ThrottleOptions;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();

  /** By default a clock that a changed system time does not move. */
  constructor(options: ThrottleOptions, now: () => number = () => performance.now()) {
    this.options = options;
    this.now = now;
  }

  check(key: string): ThrottleResult {
    const entry = this.entries.get(key);
    if (!entry) return { allowed: true };
    const remainingMs = entry.blockedUntil - this.now();
    if (remainingMs <= 0) return { allowed: true };
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
  }

  recordFailure(key: string): void {
    const now = this.now();
    for (const [k, e] of this.entries) {
      if (now - e.lastFailureAt > FORGET_AFTER_MS) this.entries.delete(k);
    }
    const failures = (this.entries.get(key)?.failures ?? 0) + 1;
    const { freeAttempts, baseSeconds, maxSeconds } = this.options;
    let blockedUntil = 0;
    if (failures > freeAttempts) {
      const exponent = Math.min(failures - freeAttempts - 1, MAX_EXPONENT);
      const waitSeconds = Math.min(baseSeconds * 2 ** exponent, maxSeconds);
      blockedUntil = now + waitSeconds * 1000;
    }
    this.entries.set(key, { failures, lastFailureAt: now, blockedUntil });
  }

  recordSuccess(key: string): void {
    this.entries.delete(key);
  }
}
