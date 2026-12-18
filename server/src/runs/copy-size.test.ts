import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COPY_SIZE_CACHE_MS, LIMITS, testLimits } from '../limits.ts';
import type { RepoAccess } from '../restic/client.ts';
import type { Target } from '../store/targets.ts';
import { COPY_SIZE_ENTRIES_MAX, CopySizes } from './copy-size.ts';

const SOURCE: Target = {
  id: 'quelle', name: 'Lokale Platte', kind: 'local', location: '/mnt/disks/quelle', repoId: 'q'.padEnd(64, '0'),
  createdAt: '2025-01-01T10:00:00.000Z', usedBytes: null, lastPrunedAt: null, expectedStates: null, settings: {}, chunkerFrom: null,
  uploadLimitMbit: null, schedule: null, nextDueAt: null, lastScheduledAt: null, retention: { daily: 7, weekly: 4, monthly: 12 },
  signin: null, checkedAt: null, missedAt: null,
    freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null,
  appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
  takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
  pruneFailures: 0, pruneFailedSince: null,
};
const OTHER: Target = { ...SOURCE, id: 'andere', name: 'Andere', location: '/mnt/disks/andere' };
const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);

interface Pending { repo: RepoAccess; id: string; signal: AbortSignal | undefined; resolve(n: number): void; reject(e: Error): void }

let pending: Pending[];
let started: string[];
let clock: number;

function build(limits = LIMITS) {
  const restic = {
    stateSize: vi.fn((repo: RepoAccess, id: string, signal?: AbortSignal) => new Promise<number>((resolve, reject) => {
      started.push(id);
      pending.push({ repo, id, signal, resolve, reject });
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })),
  };
  const sizes = new CopySizes({
    restic, limits, now: () => new Date(clock),
    targetService: { access: (target: Target) => ({ location: target.location, passwordFile: '/x/pass' }) },
  });
  return { restic, sizes };
}

/** Lets the line move on. */
const tick = async (): Promise<void> => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  pending = [];
  started = [];
  clock = Date.parse('2026-12-04T10:00:00Z');
});
afterEach(() => vi.useRealTimers());

describe('CopySizes', () => {
  it('CL5: one stats at a time in the whole app; a second waits in line', async () => {
    const { sizes } = build();
    const first = sizes.size(SOURCE, ID_A);
    const second = sizes.size(OTHER, ID_B);
    await tick();
    expect(started).toEqual([ID_A]);
    pending[0]!.resolve(100);
    expect(await first).toBe(100);
    await tick();
    expect(started).toEqual([ID_A, ID_B]);
    pending[1]!.resolve(200);
    expect(await second).toBe(200);
  });

  it('a caller waiting waitMs gets null and the call goes on to fill the cache', async () => {
    const { sizes, restic } = build();
    const waited = sizes.size(SOURCE, ID_A, { waitMs: 3000 });
    await tick();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await waited).toBeNull();
    pending[0]!.resolve(77);
    await tick();
    expect(await sizes.size(SOURCE, ID_A, { waitMs: 3000 })).toBe(77);
    expect(restic.stateSize).toHaveBeenCalledTimes(1);
  });

  it('a size that was read is given without a call, also long after COPY_SIZE_CACHE_MS', async () => {
    const { sizes, restic } = build();
    const first = sizes.size(SOURCE, ID_A);
    await tick();
    pending[0]!.resolve(5);
    expect(await first).toBe(5);
    clock += COPY_SIZE_CACHE_MS * 100;
    expect(await sizes.size(SOURCE, ID_A)).toBe(5);
    expect(restic.stateSize).toHaveBeenCalledTimes(1);
  });

  it('a failure is asked again after COPY_SIZE_CACHE_MS, not before', async () => {
    const { sizes, restic } = build();
    const first = sizes.size(SOURCE, ID_A);
    await tick();
    pending[0]!.reject(new Error('x'));
    expect(await first).toBeNull();
    clock += COPY_SIZE_CACHE_MS - 1;
    expect(await sizes.size(SOURCE, ID_A)).toBeNull();
    expect(restic.stateSize).toHaveBeenCalledTimes(1);
    clock += 1;
    const again = sizes.size(SOURCE, ID_A);
    await tick();
    expect(restic.stateSize).toHaveBeenCalledTimes(2);
    pending[1]!.resolve(6);
    expect(await again).toBe(6);
  });

  it('the cache holds at most COPY_SIZE_ENTRIES_MAX sizes and drops the oldest ended one', async () => {
    const restic = { stateSize: vi.fn(async () => 1) };
    const sizes = new CopySizes({
      restic, limits: LIMITS, now: () => new Date(clock),
      targetService: { access: (target: Target) => ({ location: target.location, passwordFile: '/x/pass' }) },
    });
    const id = (n: number): string => n.toString(16).padStart(64, '0');
    for (let n = 0; n < COPY_SIZE_ENTRIES_MAX; n += 1) await sizes.size(SOURCE, id(n));
    expect(restic.stateSize).toHaveBeenCalledTimes(COPY_SIZE_ENTRIES_MAX);
    await sizes.size(SOURCE, id(COPY_SIZE_ENTRIES_MAX));
    // The newest are kept, the oldest was dropped and is asked again.
    await sizes.size(SOURCE, id(COPY_SIZE_ENTRIES_MAX));
    await sizes.size(SOURCE, id(1));
    expect(restic.stateSize).toHaveBeenCalledTimes(COPY_SIZE_ENTRIES_MAX + 1);
    await sizes.size(SOURCE, id(0));
    expect(restic.stateSize).toHaveBeenCalledTimes(COPY_SIZE_ENTRIES_MAX + 2);
  });

  it('a failure or a time limit is cached as null', async () => {
    const { sizes, restic } = build(testLimits({ of: () => 1000 }));
    const failing = sizes.size(SOURCE, ID_A);
    await tick();
    pending[0]!.reject(new Error('restic: ub-test-geheim'));
    expect(await failing).toBeNull();
    expect(await sizes.size(SOURCE, ID_A)).toBeNull();
    expect(restic.stateSize).toHaveBeenCalledTimes(1);

    const slow = sizes.size(SOURCE, ID_B);
    await tick();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await slow).toBeNull();
    expect(await sizes.size(SOURCE, ID_B)).toBeNull();
    expect(restic.stateSize).toHaveBeenCalledTimes(2);
  });

  it('each call has the limit copyStats of the kind of the source', async () => {
    const of = vi.fn(() => 4321);
    const { sizes } = build(testLimits({ of }));
    const asked = sizes.size(SOURCE, ID_A);
    await tick();
    expect(of).toHaveBeenCalledWith('copyStats', 'local');
    expect(pending[0]!.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(4321);
    expect(pending[0]!.signal?.aborted).toBe(true);
    expect(await asked).toBeNull();
  });

  it('never throws', async () => {
    const throwing = new CopySizes({
      restic: { stateSize: () => { throw new Error('boom'); } }, limits: LIMITS,
      targetService: { access: () => { throw new Error('no access'); } },
    });
    expect(await throwing.size(SOURCE, ID_A)).toBeNull();
    const badClock = new CopySizes({
      restic: { stateSize: () => Promise.resolve(1) }, limits: LIMITS, now: () => { throw new Error('clock'); },
      targetService: { access: () => ({ location: '/x', passwordFile: '/p' }) },
    });
    expect(await badClock.size(SOURCE, ID_A)).toBeNull();
  });
});
