import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL, LoginThrottle, PER_IP } from './throttle.ts';

describe('LoginThrottle', () => {
  let ms: number;
  let th: LoginThrottle;
  const fail = (n: number) => {
    for (let i = 0; i < n; i++) th.recordFailure('a');
  };

  beforeEach(() => {
    ms = 0;
    th = new LoginThrottle(PER_IP, () => ms);
  });

  it('allows four failures without waiting', () => {
    fail(4);
    expect(th.check('a')).toEqual({ allowed: true });
  });

  it('waits 30 seconds after the fifth failure', () => {
    fail(5);
    expect(th.check('a')).toEqual({ allowed: false, retryAfterSeconds: 30 });
    ms += 29_000;
    expect(th.check('a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    ms += 1_000;
    expect(th.check('a')).toEqual({ allowed: true });
  });

  it('doubles the wait with every further failure up to 15 minutes', () => {
    fail(6);
    expect(th.check('a')).toEqual({ allowed: false, retryAfterSeconds: 60 });
    fail(1);
    expect(th.check('a')).toEqual({ allowed: false, retryAfterSeconds: 120 });
    fail(10);
    expect(th.check('a')).toEqual({ allowed: false, retryAfterSeconds: 900 });
  });

  it('forgets failures after a success', () => {
    fail(5);
    th.recordSuccess('a');
    expect(th.check('a')).toEqual({ allowed: true });
    fail(4);
    expect(th.check('a')).toEqual({ allowed: true });
  });

  it('keeps keys apart', () => {
    fail(5);
    expect(th.check('b')).toEqual({ allowed: true });
  });

  it('forgets failures after 24 hours', () => {
    fail(4);
    ms += 24 * 3_600_000 + 1;
    fail(1);
    expect(th.check('a')).toEqual({ allowed: true });
  });

  it('uses the global limits', () => {
    const g = new LoginThrottle(GLOBAL, () => ms);
    for (let i = 0; i < 19; i++) g.recordFailure('all');
    expect(g.check('all')).toEqual({ allowed: true });
    g.recordFailure('all');
    expect(g.check('all')).toEqual({ allowed: false, retryAfterSeconds: 30 });
  });

  it('rounds the remaining wait up to whole seconds', () => {
    fail(5);
    ms += 29_500;
    expect(th.check('a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });

  it('caps the wait for very large failure counts', () => {
    fail(5000);
    expect(th.check('a')).toEqual({ allowed: false, retryAfterSeconds: 900 });
  });

  it('keeps the wait when the system clock is set back', () => {
    const wall = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(wall);
    try {
      const real = new LoginThrottle(PER_IP);
      for (let i = 0; i < 5; i++) real.recordFailure('a');
      clock.mockReturnValue(wall - 3_600_000);
      expect(real.check('a')).toEqual({ allowed: false, retryAfterSeconds: 30 });
    } finally {
      clock.mockRestore();
    }
  });

  it('removes old entries of other keys when a failure is recorded', () => {
    th.recordFailure('old');
    ms += 24 * 3_600_000 + 1;
    fail(1);
    ms += 1;
    for (let i = 0; i < 4; i++) th.recordFailure('old');
    expect(th.check('old')).toEqual({ allowed: true });
  });
});
