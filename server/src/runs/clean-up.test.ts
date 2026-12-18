import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { AreaKind, RunScope, RunTrigger } from '../api-types.ts';
import { limitStruck, testLimits } from '../limits.ts';
import { MAX_REPACK_MIB, ResticError, type RepoAccess, type ResticClient, type SnapshotInfo } from '../restic/client.ts';
import { openDatabase } from '../store/db.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import {
  cleanUp, cleanUpRule, noteStateCount, PRUNE_INTERVAL_MS, PRUNE_SLACK_MS, pruneDue, recordPruneEnd, repackLimitMiB,
  type CleanUpDeps, type CleanUpEnd,
} from './clean-up.ts';

const H = 3_600_000;
const now = new Date('2026-12-08T02:05:00.000Z');
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

afterEach(() => {
  vi.useRealTimers();
});

/**
 * A restic call that ends only on its signal, as the client ends it: `timed_out` with the limit when the limit
 * struck, `cancelled` for any other reason.
 */
function untilItsSignal(command: string, signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    const end = (): void => {
      const limit = limitStruck(signal);
      reject(limit === null ? new ResticError(command, 'cancelled', null, '') : new ResticError(command, 'timed_out', null, '', limit));
    };
    if (signal?.aborted) end();
    else signal?.addEventListener('abort', end, { once: true });
  });
}

describe('pruneDue', () => {
  it('is due six and a half days after the last clean-up', () => {
    expect(PRUNE_INTERVAL_MS - PRUNE_SLACK_MS).toBe(156 * H);
  });

  it.each([
    ['never cleaned up', null, true], ['unreadable', 'gestern', true], ['in the future', ago(-H), true],
    ['six and a half days ago', ago(156 * H), true], ['a minute less', ago(156 * H - 60_000), false], ['yesterday', ago(24 * H), false],
  ] as const)('pruneDue: %s', (_name, last, due) => {
    expect(pruneDue(last, now)).toBe(due);
  });
});

describe('repackLimitMiB', () => {
  it('is at most 50 GiB', () => {
    expect(MAX_REPACK_MIB).toBe(51_200);
  });

  it.each([[null, 0], [1_048_575, 0], [10 * 1024 ** 3, 5120], [1024 ** 4, 51_200]] as const)(
    'repackLimitMiB(%j) is %j for a target in the house', (free, mib) => {
      for (const kind of ['local', 'usb', 'nas'] as const) expect(repackLimitMiB(free, kind)).toBe(mib);
    });

  it.each([[null, 10_240], [1_048_575, 0], [10 * 1024 ** 3, 5120], [1024 ** 4, 51_200]] as const)(
    'repackLimitMiB(%j) is %j for a target over the internet: 10 GiB while its free space is not known', (free, mib) => {
      for (const kind of ['storagebox', 'sftp', 'onedrive', 'gdrive', 's3'] as const) expect(repackLimitMiB(free, kind)).toBe(mib);
    });
});

describe('cleanUpRule (Regel A, points 1 to 4)', () => {
  const base = {
    repoId: 'a'.repeat(64), createdAt: '2026-11-01T00:00:00.000Z', usedBytes: null, expectedStates: null,
    chunkerFrom: null, uploadLimitMbit: null, schedule: null, nextDueAt: null, lastScheduledAt: null,
    retention: { daily: 7, weekly: 4, monthly: 12 }, signin: null, checkedAt: null, missedAt: null,
    freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null,
    appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
    takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
    pruneFailures: 0, pruneFailedSince: null,
  };
  const local: Target = { ...base, id: 'l1', name: 'Lokale Platte', kind: 'local', location: '/mnt/user/backup', settings: {}, lastPrunedAt: null };
  const box: Target = {
    ...base, id: 'b1', name: 'Storage Box', kind: 'storagebox', location: 'storagebox:b1', lastPrunedAt: null,
    settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
  };
  /** No first upload begun anywhere, not held back. */
  const free = { pairs: { resumable: (): { itemId: string; targetId: string }[] => [] }, now, heldBack: false };
  const begunAt = (targetId: string) => ({
    ...free, pairs: { resumable: (id?: string) => (id === targetId ? [{ itemId: 'i1', targetId }] : []) },
  });
  const run = (scope: RunScope, trigger: RunTrigger, yielded = false) => ({ scope, trigger, yielded });

  it('cleans up a target in the house after any run but uploads, and one over the internet only in its own scheduled run', () => {
    for (const scope of [{ kind: 'all' }, { kind: 'item', itemId: 'i1' }, { kind: 'target', targetId: 'l1' }] as RunScope[]) {
      for (const trigger of ['manual', 'schedule'] as const) expect(cleanUpRule(local, run(scope, trigger), free)).toBe('clean');
    }
    expect(cleanUpRule(local, run({ kind: 'uploads' }, 'resume'), free)).toBe('not_this_run');
    expect(cleanUpRule(box, run({ kind: 'target', targetId: 'b1' }, 'schedule'), free)).toBe('clean');
    for (const [scope, trigger] of [
      [{ kind: 'all' }, 'manual'], [{ kind: 'all' }, 'schedule'], [{ kind: 'item', itemId: 'i1' }, 'manual'],
      [{ kind: 'target', targetId: 'b1' }, 'manual'], [{ kind: 'target', targetId: 'anderes' }, 'schedule'], [{ kind: 'uploads' }, 'resume'],
    ] as [RunScope, RunTrigger][]) {
      expect(cleanUpRule(box, run(scope, trigger), free), JSON.stringify([scope, trigger])).toBe('not_this_run');
    }
  });

  it('a scheduled run with areas docker counts as the own scheduled run of the target (E9-5)', () => {
    for (const areas of [['docker'], ['folders', 'vms'], ['vms']] as AreaKind[][]) {
      expect(cleanUpRule(box, run({ kind: 'target', targetId: 'b1', areas }, 'schedule'), free), areas.join()).toBe('clean');
      // The week still limits it, whatever kinds the run has; by hand or of another target it is still not its own.
      expect(cleanUpRule({ ...box, lastPrunedAt: ago(24 * H) }, run({ kind: 'target', targetId: 'b1', areas }, 'schedule'), free)).toBe('not_due');
      expect(cleanUpRule(box, run({ kind: 'target', targetId: 'b1', areas }, 'manual'), free)).toBe('not_this_run');
      expect(cleanUpRule(box, run({ kind: 'target', targetId: 'anderes', areas }, 'schedule'), free)).toBe('not_this_run');
      expect(cleanUpRule(local, run({ kind: 'target', targetId: 'l1', areas }, 'schedule'), free)).toBe('clean');
    }
  });

  it('never cleans up in a run that made room', () => {
    expect(cleanUpRule(local, run({ kind: 'all' }, 'manual', true), free)).toBe('not_this_run');
    expect(cleanUpRule(box, run({ kind: 'target', targetId: 'b1' }, 'schedule', true), free)).toBe('not_this_run');
  });

  it('cleans up in a run only when due and not held back', () => {
    const own = run({ kind: 'target', targetId: 'b1' }, 'schedule');
    for (const target of [local, box]) {
      expect(cleanUpRule({ ...target, lastPrunedAt: ago(24 * H) }, own, free)).toBe('not_due');
      expect(cleanUpRule(target, own, { ...free, heldBack: true })).toBe('held');
    }
  });

  it('defers the clean-up of a target over the internet while a first upload is begun there, also by hand', () => {
    const own = run({ kind: 'target', targetId: 'b1' }, 'schedule');
    expect(cleanUpRule(box, own, begunAt('b1'))).toBe('deferred');
    expect(cleanUpRule(box, 'by_hand', begunAt('b1'))).toBe('deferred');
    expect(cleanUpRule(box, own, begunAt('anderes'))).toBe('clean');
    // A target in the house is never deferred.
    expect(cleanUpRule(local, run({ kind: 'all' }, 'manual'), begunAt('l1'))).toBe('clean');
  });

  // B1 I6, A1 Minor 5: another server writes into a taken-over target; this one removes nothing there, not even a lock.
  it('never cleans up a target another server took over, in no run and not by hand, before every other rule', () => {
    const taken = { takenOverAt: '2026-12-09T02:00:00.000Z', takenOverBy: 'andere-installation' };
    const own = run({ kind: 'target', targetId: 'b1' }, 'schedule');
    for (const target of [{ ...local, ...taken }, { ...box, ...taken }]) {
      for (const how of [own, run({ kind: 'all' }, 'manual'), run({ kind: 'all' }, 'schedule'), 'by_hand'] as const) {
        expect(cleanUpRule(target, how, free), `${target.kind} ${JSON.stringify(how)}`).toBe('not_this_run');
        expect(cleanUpRule(target, how, { ...free, heldBack: true })).toBe('not_this_run');
        expect(cleanUpRule(target, how, begunAt(target.id))).toBe('not_this_run');
      }
    }
  });

  it('cleans up by hand whether due or not, unless held back or deferred', () => {
    for (const target of [local, box]) {
      expect(cleanUpRule({ ...target, lastPrunedAt: ago(H) }, 'by_hand', free)).toBe('clean');
      expect(cleanUpRule(target, 'by_hand', { ...free, heldBack: true })).toBe('held');
    }
  });

  it('cleanUpRule is held_damaged after a damaged result, in the run and by hand, and clean again after ok', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clean-up-rule-'));
    const db = openDatabase(path.join(tmp, 'config'));
    try {
      const targets = new TargetStore(db, () => now);
      const stored = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
      const target = targets.get(stored.id)!;
      const inRun = run({ kind: 'all' }, 'schedule');
      const own = run({ kind: 'target', targetId: target.id }, 'schedule');
      const checks = { ...free, checks: targets };
      expect(cleanUpRule(target, inRun, checks)).toBe('clean');
      targets.checkDamaged(target.id, ago(H), { errors: 2, brokenPacks: 1, repairIndex: false });
      expect(cleanUpRule(target, inRun, checks)).toBe('held_damaged');
      expect(cleanUpRule(target, own, checks)).toBe('held_damaged');
      expect(cleanUpRule(target, 'by_hand', checks)).toBe('held_damaged');
      // Before held and deferred: the route answers clean_up_damaged first.
      expect(cleanUpRule(target, 'by_hand', { ...checks, heldBack: true })).toBe('held_damaged');
      // A run that would not clean up anyway says so, not the damage: no step every night for nothing.
      expect(cleanUpRule({ ...target, lastPrunedAt: ago(H) }, inRun, checks)).toBe('not_due');
      expect(cleanUpRule(target, run({ kind: 'uploads' }, 'resume'), checks)).toBe('not_this_run');
      targets.checkCompleted(target.id, now.toISOString());
      expect(cleanUpRule(target, inRun, checks)).toBe('clean');
      expect(cleanUpRule(target, 'by_hand', checks)).toBe('clean');
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('recordPruneEnd', () => {
  it('recordPruneEnd counts prune_failed, prune_timed_out and prune_states_missing and clears on pruned', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clean-up-record-'));
    const db = openDatabase(path.join(tmp, 'config'));
    try {
      const targets = new TargetStore(db, () => now);
      const { id } = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
      const counted = () => {
        const target = targets.get(id)!;
        return [target.pruneFailures, target.pruneFailedSince];
      };
      recordPruneEnd(targets, id, { kind: 'failed', reason: 'locked', detail: '' }, ago(3 * H));
      expect(counted()).toEqual([1, ago(3 * H)]);
      recordPruneEnd(targets, id, { kind: 'timed_out', limitMs: 1000 }, ago(2 * H));
      recordPruneEnd(targets, id, { kind: 'states_missing', expected: 3, found: 2 }, ago(H));
      // The first of the row keeps its time.
      expect(counted()).toEqual([3, ago(3 * H)]);
      // Neither a target not reached, nor a clean-up that never began, nor a stop counts either way.
      for (const end of [{ kind: 'unreachable' }, { kind: 'skipped' }, { kind: 'stopped' }] as CleanUpEnd[]) {
        recordPruneEnd(targets, id, end, now.toISOString());
      }
      expect(counted()).toEqual([3, ago(3 * H)]);
      recordPruneEnd(targets, id, { kind: 'done', freedBytes: 1, durationSeconds: 1 }, now.toISOString());
      expect(counted()).toEqual([0, null]);
      // An unknown target: nothing, no error.
      recordPruneEnd(targets, 'weg', { kind: 'failed', reason: 'other', detail: '' }, now.toISOString());
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('cleanUp', () => {
  const target: Target = {
    id: 't1', name: 'Lokale Platte', kind: 'local', location: '/mnt/user/backup', repoId: 'a'.repeat(64),
    createdAt: '2026-11-01T00:00:00.000Z', usedBytes: null, lastPrunedAt: null, expectedStates: null,
    settings: {}, chunkerFrom: null, uploadLimitMbit: null, schedule: null, nextDueAt: null, lastScheduledAt: null,
    retention: { daily: 7, weekly: 4, monthly: 12 }, signin: null, checkedAt: null, missedAt: null,
    freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null,
    appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
    takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
    pruneFailures: 0, pruneFailedSince: null,
  };
  const repo: RepoAccess = { location: target.location, passwordFile: '/config/pw' };
  /** `n` states as restic lists them. */
  const statesOf = (n: number): SnapshotInfo[] =>
    Array.from({ length: n }, (_, i) => ({ id: String(i).padStart(64, '0'), time: '2026-12-01T02:00:00Z', tags: [], paths: ['/x'], host: 'h', summary: null }));

  /** The target holds `found` states; the store expects `expected`. */
  function setUp(expected: number | null = null, found = 3) {
    const check = vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: 10 * 1024 ** 3, totalBytes: null }));
    const access = vi.fn<TargetService['access']>(() => repo);
    const unlock = vi.fn<ResticClient['unlock']>(async () => {});
    const snapshots = vi.fn<ResticClient['snapshots']>(async () => statesOf(found));
    const prune = vi.fn<ResticClient['prune']>(async () => ({ freedBytes: 42 }));
    const setLastPrunedAt = vi.fn<TargetStore['setLastPrunedAt']>();
    let stored = expected;
    const get = vi.fn<TargetStore['get']>(() => ({ ...target, expectedStates: stored }));
    const setExpectedStates = vi.fn<TargetStore['setExpectedStates']>((_id, count) => {
      stored = count;
    });
    const deps: CleanUpDeps = {
      targetService: { check, access }, restic: { unlock, snapshots, prune },
      targets: { get, setLastPrunedAt, setExpectedStates }, now: () => now,
    };
    return { deps, check, unlock, snapshots, prune, get, setLastPrunedAt, setExpectedStates };
  }

  it('cleans up a reachable target and stores when it began', async () => {
    const { deps, check, unlock, snapshots, prune, setLastPrunedAt } = setUp();
    const stopping = new AbortController();
    const stop = stopping.signal;
    const onChecked: Mock<(reachable: boolean) => boolean> = vi.fn(() => true);
    expect(await cleanUp(deps, target, stop, { onChecked })).toEqual({ kind: 'done', freedBytes: 42, durationSeconds: 1 });
    expect(check).toHaveBeenCalledWith('t1', stop);
    expect(onChecked).toHaveBeenCalledExactlyOnceWith(true);
    expect(unlock).toHaveBeenCalledWith(repo, { all: false, signal: expect.any(AbortSignal) });
    expect(prune).toHaveBeenCalledWith(repo, { maxRepackMiB: 5120, maxUnusedPercent: 5 }, expect.any(AbortSignal));
    expect(unlock.mock.invocationCallOrder[0]!).toBeLessThan(prune.mock.invocationCallOrder[0]!);
    expect(setLastPrunedAt).toHaveBeenCalledWith('t1', '2026-12-08T02:05:00.000Z');
    // Each call has a signal of its own, which aborts with the stop.
    const signals = [unlock.mock.calls[0]![1]!.signal!, snapshots.mock.calls[0]![2]!, prune.mock.calls[0]![2]!];
    expect(new Set([...signals, stop]).size).toBe(4);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false, false]);
    stopping.abort('stop');
    expect(signals.map((signal) => signal.reason)).toEqual(['stop', 'stop', 'stop']);
  });

  it('leaves 10 % unused at a target over the internet, and repacks 10 GiB while its free space is not known', async () => {
    const { deps, check, prune } = setUp();
    const box: Target = {
      ...target, kind: 'storagebox', location: 'storagebox:t1',
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
    };
    check.mockResolvedValue({ reachable: true, freeBytes: null, totalBytes: null });
    expect(await cleanUp(deps, box, new AbortController().signal)).toMatchObject({ kind: 'done' });
    expect(prune).toHaveBeenCalledWith(repo, { maxRepackMiB: 10_240, maxUnusedPercent: 10 }, expect.any(AbortSignal));
    check.mockResolvedValue({ reachable: true, freeBytes: 4 * 1024 ** 3, totalBytes: null });
    await cleanUp(deps, box, new AbortController().signal);
    expect(prune).toHaveBeenLastCalledWith(repo, { maxRepackMiB: 2048, maxUnusedPercent: 10 }, expect.any(AbortSignal));
  });

  it('calls nothing at a target whose check throws', async () => {
    const { deps, check, unlock, prune, setLastPrunedAt } = setUp();
    check.mockRejectedValueOnce(new Error('kaputt'));
    const onChecked = vi.fn((_reachable: boolean) => true);
    expect(await cleanUp(deps, target, new AbortController().signal, { onChecked })).toEqual({ kind: 'unreachable' });
    expect(onChecked).toHaveBeenCalledExactlyOnceWith(false);
    expect(unlock).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
    expect(setLastPrunedAt).not.toHaveBeenCalled();
  });

  it('calls nothing at a target that is not the expected one', async () => {
    const { deps, check, unlock, prune } = setUp();
    check.mockResolvedValueOnce({ reachable: false, freeBytes: null, totalBytes: null });
    expect(await cleanUp(deps, target, new AbortController().signal)).toEqual({ kind: 'unreachable' });
    expect(unlock).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
  });

  it('ends as skipped, calling nothing at the target, when onChecked says no', async () => {
    const { deps, unlock, prune, setLastPrunedAt } = setUp();
    const onChecked = vi.fn((_reachable: boolean) => false);
    expect(await cleanUp(deps, target, new AbortController().signal, { onChecked })).toEqual({ kind: 'skipped' });
    expect(onChecked).toHaveBeenCalledExactlyOnceWith(true);
    expect(unlock).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
    expect(setLastPrunedAt).not.toHaveBeenCalled();
  });

  it('cleans up although the unlock fails', async () => {
    const { deps, unlock, prune } = setUp();
    unlock.mockRejectedValueOnce(new ResticError('unlock', 'locked', 1, 'gesperrt'));
    expect(await cleanUp(deps, target, new AbortController().signal)).toMatchObject({ kind: 'done' });
    expect(prune).toHaveBeenCalledTimes(1);
  });

  it('ends as stopped when the unlock fails after the stop', async () => {
    const { deps, unlock, prune, setLastPrunedAt } = setUp();
    const stop = new AbortController();
    unlock.mockImplementationOnce(async () => {
      stop.abort('stop');
      throw new ResticError('unlock', 'cancelled', null, '');
    });
    expect(await cleanUp(deps, target, stop.signal)).toEqual({ kind: 'stopped' });
    expect(prune).not.toHaveBeenCalled();
    expect(setLastPrunedAt).not.toHaveBeenCalled();
  });

  it('never removes every lock for a clean-up', async () => {
    const { deps, unlock, prune } = setUp();
    const stop = new AbortController().signal;
    // Also when the caller hands over more than CleanUpDeps names: nothing in it is asked.
    const removeAllLocks = vi.fn(() => true);
    expect(await cleanUp({ ...deps, removeAllLocks } as CleanUpDeps, target, stop)).toMatchObject({ kind: 'done' });
    expect(unlock).toHaveBeenCalledExactlyOnceWith(repo, { all: false, signal: expect.any(AbortSignal) });
    expect(unlock.mock.invocationCallOrder[0]!).toBeLessThan(prune.mock.invocationCallOrder[0]!);
    expect(removeAllLocks).not.toHaveBeenCalled();
  });

  it('records a TypeError from prune as failed for another reason', async () => {
    const { deps, prune, setLastPrunedAt } = setUp();
    prune.mockRejectedValueOnce(new TypeError('restic: maxRepackMiB 1.5 is not a whole number from 0 to 51200'));
    expect(await cleanUp(deps, target, new AbortController().signal)).toEqual({
      kind: 'failed', reason: 'other', detail: 'TypeError: restic: maxRepackMiB 1.5 is not a whole number from 0 to 51200',
    });
    expect(setLastPrunedAt).not.toHaveBeenCalled();
  });

  it('cuts the detail of another error short', async () => {
    const { deps, prune } = setUp();
    prune.mockRejectedValueOnce(new Error('x'.repeat(3000)));
    const end = await cleanUp(deps, target, new AbortController().signal);
    expect(end).toMatchObject({ kind: 'failed', reason: 'other' });
    expect((end as { detail: string }).detail).toHaveLength(2000);
  });

  it('names the reason restic gives', async () => {
    const { deps, prune } = setUp();
    prune.mockRejectedValueOnce(new ResticError('prune', 'target_full', 1, 'no space left on device'));
    expect(await cleanUp(deps, target, new AbortController().signal)).toEqual({
      kind: 'failed', reason: 'target_full', detail: 'no space left on device',
    });
  });

  it('treats a prune ended from outside as failed, and one ended by the stop as stopped', async () => {
    const { deps, prune, setLastPrunedAt } = setUp();
    prune.mockRejectedValueOnce(new ResticError('prune', 'cancelled', null, 'von au\u00dfen beendet'));
    expect(await cleanUp(deps, target, new AbortController().signal)).toEqual({
      kind: 'failed', reason: 'other', detail: 'von au\u00dfen beendet',
    });
    const stop = new AbortController();
    prune.mockImplementationOnce(async () => {
      stop.abort('stop');
      throw new ResticError('prune', 'cancelled', null, '');
    });
    expect(await cleanUp(deps, target, stop.signal)).toEqual({ kind: 'stopped' });
    expect(setLastPrunedAt).not.toHaveBeenCalled();
  });

  describe('the count of the states', () => {
    const stop = new AbortController().signal;
    /** A spy for onCounted. */
    const counted = () => vi.fn<(missing: { expected: number; found: number } | null) => void>();

    it('stores the count when no number is known yet, and cleans up', async () => {
      const { deps, snapshots, prune, setExpectedStates, setLastPrunedAt } = setUp(null, 3);
      const onCounted = counted();
      expect(await cleanUp(deps, target, stop, { onCounted })).toMatchObject({ kind: 'done' });
      expect(snapshots).toHaveBeenCalledExactlyOnceWith(repo, [], expect.any(AbortSignal));
      expect(setExpectedStates).toHaveBeenCalledExactlyOnceWith('t1', 3);
      expect(onCounted).toHaveBeenCalledExactlyOnceWith(null);
      expect(onCounted.mock.invocationCallOrder[0]!).toBeLessThan(prune.mock.invocationCallOrder[0]!);
      expect(prune).toHaveBeenCalledTimes(1);
      expect(setLastPrunedAt).toHaveBeenCalledTimes(1);
    });

    it.each([['as many states as expected', 3], ['more states than expected', 5]] as const)('stores the count when it finds %s, and cleans up', async (_name, found) => {
      const { deps, prune, setExpectedStates } = setUp(3, found);
      const onCounted = counted();
      expect(await cleanUp(deps, target, stop, { onCounted })).toMatchObject({ kind: 'done' });
      expect(setExpectedStates).toHaveBeenCalledExactlyOnceWith('t1', found);
      expect(onCounted).toHaveBeenCalledExactlyOnceWith(null);
      expect(onCounted.mock.invocationCallOrder[0]!).toBeLessThan(prune.mock.invocationCallOrder[0]!);
      expect(prune).toHaveBeenCalledTimes(1);
    });

    it('does not clean up when fewer states are there than expected', async () => {
      const { deps, prune, setExpectedStates, setLastPrunedAt } = setUp(13, 11);
      const onCounted = counted();
      expect(await cleanUp(deps, target, stop, { onCounted })).toEqual({ kind: 'states_missing', expected: 13, found: 11 });
      expect(onCounted).toHaveBeenCalledExactlyOnceWith({ expected: 13, found: 11 });
      expect(prune).not.toHaveBeenCalled();
      expect(setExpectedStates).not.toHaveBeenCalled();
      expect(setLastPrunedAt).not.toHaveBeenCalled();
    });

    it('cleans up with fewer states once the owner confirmed that they are gone, and takes the count as expected', async () => {
      const { deps, prune, setExpectedStates } = setUp(13, 11);
      const onCounted = counted();
      expect(await cleanUp(deps, target, stop, { onCounted, acceptMissing: true })).toMatchObject({ kind: 'done' });
      expect(setExpectedStates).toHaveBeenCalledExactlyOnceWith('t1', 11);
      expect(onCounted).toHaveBeenCalledExactlyOnceWith(null);
      expect(onCounted.mock.invocationCallOrder[0]!).toBeLessThan(prune.mock.invocationCallOrder[0]!);
      expect(prune).toHaveBeenCalledTimes(1);
    });

    it('counts after the unlock and reads the expected number afresh after the count', async () => {
      const { deps, unlock, snapshots, get, prune } = setUp(3, 3);
      expect(await cleanUp(deps, target, stop)).toMatchObject({ kind: 'done' });
      expect(unlock.mock.invocationCallOrder[0]!).toBeLessThan(snapshots.mock.invocationCallOrder[0]!);
      expect(get).toHaveBeenCalledWith('t1');
      expect(get.mock.invocationCallOrder[0]!).toBeGreaterThan(snapshots.mock.invocationCallOrder[0]!);
      expect(prune.mock.invocationCallOrder[0]!).toBeGreaterThan(get.mock.invocationCallOrder[0]!);
    });

    it('ends as failed with its kind when the count fails, and calls nothing more', async () => {
      const { deps, snapshots, prune, setExpectedStates, setLastPrunedAt } = setUp(3, 3);
      snapshots.mockRejectedValueOnce(new ResticError('snapshots', 'locked', 11, 'repository is already locked'));
      const onCounted = counted();
      expect(await cleanUp(deps, target, stop, { onCounted })).toEqual({
        kind: 'failed', reason: 'locked', detail: 'repository is already locked',
      });
      // Nothing was counted, so nothing is told about it.
      expect(onCounted).not.toHaveBeenCalled();
      expect(prune).not.toHaveBeenCalled();
      expect(setExpectedStates).not.toHaveBeenCalled();
      expect(setLastPrunedAt).not.toHaveBeenCalled();
    });

    it('ends as stopped when the app stops during the count', async () => {
      const { deps, snapshots, prune, setExpectedStates } = setUp(3, 3);
      const stopping = new AbortController();
      snapshots.mockImplementationOnce(async () => {
        stopping.abort('stop');
        throw new ResticError('snapshots', 'cancelled', null, '');
      });
      const onCounted = counted();
      expect(await cleanUp(deps, target, stopping.signal, { onCounted })).toEqual({ kind: 'stopped' });
      expect(onCounted).not.toHaveBeenCalled();
      expect(prune).not.toHaveBeenCalled();
      expect(setExpectedStates).not.toHaveBeenCalled();
    });

    it('does not clean up a target that is no longer stored', async () => {
      const { deps, get, prune, setExpectedStates } = setUp(null, 3);
      get.mockReturnValueOnce(null);
      expect(await cleanUp(deps, target, stop)).toMatchObject({ kind: 'failed', reason: 'other' });
      expect(prune).not.toHaveBeenCalled();
      expect(setExpectedStates).not.toHaveBeenCalled();
    });

    it('calls nothing for the count at a target that is not reachable', async () => {
      const { deps, check, snapshots } = setUp(3, 3);
      check.mockResolvedValueOnce({ reachable: false, freeBytes: null, totalBytes: null });
      const onCounted = counted();
      expect(await cleanUp(deps, target, stop, { onCounted })).toEqual({ kind: 'unreachable' });
      expect(snapshots).not.toHaveBeenCalled();
      expect(onCounted).not.toHaveBeenCalled();
    });
  });

  it('takes the duration from the beginning to the end, at least one second', async () => {
    const { deps, prune } = setUp();
    let t = now;
    prune.mockImplementationOnce(async () => {
      t = new Date(now.getTime() + 15 * 60_000);
      return { freedBytes: 7 };
    });
    expect(await cleanUp({ ...deps, now: () => t }, target, new AbortController().signal)).toEqual({
      kind: 'done', freedBytes: 7, durationSeconds: 900,
    });
  });

  describe('its time limits', () => {
    it('gives prune the limit for the amount it may repack, and keeps the clean-up due', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { deps, prune, setLastPrunedAt } = setUp();       // its check finds 10 GiB free: maxRepackMiB 5120
      prune.mockImplementation((_repo, _opts, signal) => new Promise((_resolve, reject) => signal!.addEventListener('abort', () =>
        reject(new ResticError('prune', 'timed_out', null, '', limitStruck(signal))), { once: true })));
      const ended = cleanUp(deps, target, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(7_414_748); expect(prune.mock.calls[0]![2]!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await ended).toEqual({ kind: 'timed_out', limitMs: 7_414_749 });
      expect(setLastPrunedAt).not.toHaveBeenCalled();
    });

    it('gives prune the limit of the target as the store holds it right before the prune', async () => {
      const { deps, prune, get } = setUp();
      // The upload limit changed while the run went on: the clean-up takes the target as stored now.
      get.mockImplementation(() => ({ ...target, kind: 'storagebox', uploadLimitMbit: 20, expectedStates: null }));
      const pruneMs = vi.fn((_mib: number, _target: { kind: string; uploadLimitMbit: number | null }) => 11_494_968);
      deps.limits = testLimits({ pruneMs });
      expect(await cleanUp(deps, target, new AbortController().signal)).toMatchObject({ kind: 'done' });
      expect(pruneMs).toHaveBeenCalledExactlyOnceWith(5120, expect.objectContaining({ kind: 'storagebox', uploadLimitMbit: 20 }));
      expect(prune).toHaveBeenCalledWith(repo, { maxRepackMiB: 5120, maxUnusedPercent: 5 }, expect.any(AbortSignal));
    });

    it('ends as stopped, not timed out, when the stop comes first', async () => {
      const { deps, prune, setLastPrunedAt } = setUp();
      prune.mockImplementation((_repo, _opts, signal) => untilItsSignal('prune', signal));
      const stop = new AbortController();
      const ended = cleanUp(deps, target, stop.signal);
      await vi.waitFor(() => expect(prune).toHaveBeenCalledTimes(1));
      stop.abort('stop');
      expect(await ended).toEqual({ kind: 'stopped' });
      expect(setLastPrunedAt).not.toHaveBeenCalled();
    });

    it.each([
      ['the unlock', 'unlock'],
      ['the count', 'snapshots'],
    ] as const)('ends unlock and count at their limits: %s', async (_name, call) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { deps, unlock, snapshots, prune, setExpectedStates, setLastPrunedAt } = setUp(3, 3);
      if (call === 'unlock') unlock.mockImplementation((_repo, opts) => untilItsSignal('unlock', opts?.signal));
      else snapshots.mockImplementation((_repo, _tags, signal) => untilItsSignal('snapshots', signal));
      const onCounted = vi.fn();
      const ended = cleanUp(deps, target, new AbortController().signal, { onCounted });
      await vi.advanceTimersByTimeAsync(119_999);
      expect(prune).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await ended).toEqual({ kind: 'failed', reason: 'timed_out', detail: '', limitMs: 120_000 });
      // Nothing after it: no count after the unlock, no prune after the count.
      if (call === 'unlock') expect(snapshots).not.toHaveBeenCalled();
      expect(onCounted).not.toHaveBeenCalled();
      expect(prune).not.toHaveBeenCalled();
      expect(setExpectedStates).not.toHaveBeenCalled();
      expect(setLastPrunedAt).not.toHaveBeenCalled();
    });

    it('ends as skipped when checkSignal aborts during the check', async () => {
      const { deps, check, unlock, prune } = setUp();
      // As the service: a check whose signal aborts says not reachable, without a limit.
      check.mockImplementation((_id, signal) => new Promise((resolve) => signal!.addEventListener('abort', () =>
        resolve({ reachable: false, freeBytes: null, totalBytes: null }), { once: true })));
      const checking = new AbortController();
      const stop = new AbortController().signal;
      const onChecked = vi.fn((_reachable: boolean) => true);
      const ended = cleanUp(deps, target, stop, { checkSignal: checking.signal, onChecked });
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      expect(check).toHaveBeenCalledWith('t1', checking.signal);
      checking.abort();
      expect(await ended).toEqual({ kind: 'skipped' });
      expect(onChecked).not.toHaveBeenCalled();
      expect(unlock).not.toHaveBeenCalled();
      expect(prune).not.toHaveBeenCalled();
    });

    it('ends as unreachable with the limit when the check ran out of time, and tells onChecked', async () => {
      const { deps, check, unlock } = setUp();
      check.mockResolvedValueOnce({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 60_000 });
      const onChecked = vi.fn((_reachable: boolean, _timedOutAfterMs?: number) => true);
      expect(await cleanUp(deps, target, new AbortController().signal, { onChecked })).toEqual({ kind: 'unreachable', limitMs: 60_000 });
      expect(onChecked).toHaveBeenCalledExactlyOnceWith(false, 60_000);
      expect(unlock).not.toHaveBeenCalled();
    });

    it('noteStateCount passes its signal to snapshots', async () => {
      const { snapshots, get, setExpectedStates } = setUp(2, 5);
      const signal = new AbortController().signal;
      await noteStateCount({ restic: { snapshots }, targets: { get, setExpectedStates } }, 't1', repo, signal);
      expect(snapshots).toHaveBeenCalledExactlyOnceWith(repo, [], signal);
      expect(setExpectedStates).toHaveBeenCalledExactlyOnceWith('t1', 5);
    });
  });
});
