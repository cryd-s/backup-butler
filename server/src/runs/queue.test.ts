import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunScope, RunStep, ServerEvent } from '../api-types.ts';
import { uploadLimitKib } from '../limits.ts';
import { ResticError, type BackupOutcome, type BackupRequest, type RepoAccess, type ResticClient } from '../restic/client.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { TargetStore } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { ReadGate } from '../restore/gate.ts';
import { RunQueue, YieldTimeoutError } from './queue.ts';
import {
  runRestore, type RestoreRequest, type RestoreRunDeps, type VmWholeRunRequest, type WholeRunRequest,
} from './restore-run.ts';
import { ABORT_BY_CHOICE, ABORT_BY_LIMIT, ABORT_BY_STOP, ABORT_BY_YIELD, runBackup, type RunnerDeps } from './runner.ts';
import { legacyState } from '../store/legacy-state.test-helper.ts';

// The real run, watched: a test sees what the queue hands to it.
vi.mock('./runner.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('./runner.ts')>();
  return { ...original, runBackup: vi.fn(original.runBackup) };
});

// The real restore, watched the same way.
vi.mock('./restore-run.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('./restore-run.ts')>();
  return { ...original, runRestore: vi.fn(original.runRestore) };
});

type Backup = ResticClient['backup'];

const all: RunScope = { kind: 'all' };
const START = '2026-12-01T10:00:00.000Z';

const outcome = (): BackupOutcome => ({
  snapshotId: 'snap-1', newBytes: 1, totalBytes: 2, files: 1, durationSeconds: 1, unreadable: [], complete: true,
});

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe('RunQueue', () => {
  let tmp: string;
  let shares: string;
  let db: DatabaseSync;
  let items: ItemStore;
  let areas: LegacyAreaStore;
  let targets: TargetStore;
  let runs: RunStore;
  let hub: RunEvents;
  let events: ServerEvent[];
  let requests: BackupRequest[];
  let backup: Mock<Backup>;
  let queue: RunQueue;

  const now = (): Date => new Date(START);
  const runEvents = () => events.filter((e) => e.type === 'run');

  /** A restore of the whole folder to its old place, at the first target. */
  function request(patch: Partial<RestoreRequest> = {}): RestoreRequest {
    return {
      targetId: targets.list()[0]!.id, itemId: 'i1', itemName: 'Dokumente', stateId: 'e'.repeat(64), stateTime: START,
      treeRoot: '/mnt/user/Dokumente', paths: [],
      to: { kind: 'original', place: path.join(shares, 'Dokumente'), replace: false, shown: null }, ...patch,
    };
  }

  function folder(name: string): Item {
    const dir = path.join(shares, name);
    fs.mkdirSync(dir);
    return items.addFolder(dir, []);
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, pairs: new PairStore(db), targets, runs,
      targetService: {
        access: (target) => ({ location: target.location, passwordFile: path.join(tmp, 'pw') }),
        check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: null, totalBytes: null })),
      },
      restic: {
        backup,
        unlock: vi.fn<ResticClient['unlock']>(async () => {}),
        usedBytes: vi.fn<ResticClient['usedBytes']>(async () => 1),
        forget: vi.fn<ResticClient['forget']>(async () => ({ removed: 0, kept: 1 })),
        prune: vi.fn<ResticClient['prune']>(async () => ({ freedBytes: 0 })),
        snapshots: vi.fn<ResticClient['snapshots']>(async () => []),
      },
      serverName: 'homeserver', configDir: path.join(tmp, 'config'), sharesRoot: shares, events: hub, now,
      ...patch,
    };
  }

  /** A backup that holds until `open()` is called; a cancel ends it as restic would, also one that came before it started. */
  function gate(): { impl: Backup; open: () => void } {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const impl: Backup = async (_repo, request, _onProgress, signal) => {
      if (signal?.aborted) throw new ResticError('backup', 'cancelled', null, '');
      requests.push(request);
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new ResticError('backup', 'cancelled', null, '')), { once: true });
        void opened.then(resolve);
      });
      return outcome();
    };
    return { impl, open };
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-'));
    shares = path.join(tmp, 'shares');
    fs.mkdirSync(shares);
    db = openDatabase(path.join(tmp, 'config'));
    items = new ItemStore(db, now);
    areas = new LegacyAreaStore(db);
    targets = new TargetStore(db, now);
    runs = new RunStore(db, now);
    hub = new RunEvents();
    events = [];
    hub.on((e) => events.push(e));
    const target = targets.add({ name: 'Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    // Cleaned up just now: no clean-up is due.
    targets.setLastPrunedAt(target.id, START);
    areas.setTargets('folders', [target.id]);
    requests = [];
    backup = vi.fn<Backup>(async (_repo, request) => {
      requests.push(request);
      return outcome();
    });
    queue = new RunQueue(deps());
  });

  afterEach(async () => {
    await queue.stop();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('runs one after another', async () => {
    const a = folder('Dokumente');
    const b = folder('Fotos');
    const held = gate();
    backup.mockImplementationOnce(held.impl);
    const first = queue.enqueue('manual', { kind: 'item', itemId: a.id });
    const second = queue.enqueue('schedule', { kind: 'item', itemId: b.id });
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
    await tick();
    expect(backup).toHaveBeenCalledTimes(1);
    expect(runs.get(second)).toMatchObject({ trigger: 'schedule', result: null, steps: [] });
    held.open();
    await queue.idle();
    expect(requests.map((r) => r.paths)).toEqual([[a.ref], [b.ref]]);
    expect(runs.get(first)!.result).toBe('ok');
    expect(runs.get(second)!.result).toBe('ok');
    const firstEnd = events.findIndex((e) => e.type === 'run' && e.run === null);
    const secondStart = events.findIndex((e) => e.type === 'run' && e.run?.id === second);
    expect(firstEnd).toBeGreaterThan(-1);
    expect(secondStart).toBeGreaterThan(firstEnd);
  });

  it('hands the run its scope and its trigger', async () => {
    folder('Dokumente');
    const id = queue.enqueue('schedule', all);
    await queue.idle();
    expect(vi.mocked(runBackup).mock.calls.at(-1)!.slice(1, 3)).toEqual([id, { scope: all, trigger: 'schedule' }]);
  });

  it('asks before each run whether every lock is to be removed', async () => {
    await queue.stop();
    folder('Dokumente');
    let suspect = true;
    const given = deps({ removeAllLocks: () => suspect });
    const unlock = given.restic.unlock as Mock<ResticClient['unlock']>;
    queue = new RunQueue(given);
    queue.enqueue('manual', all);
    await queue.idle();
    suspect = false;
    queue.enqueue('manual', all);
    await queue.idle();
    expect(unlock.mock.calls.map(([, opts]) => opts?.all)).toEqual([true, false]);
  });

  it('returns the same run for the same scope', () => { expect(queue.enqueue('manual', all)).toBe(queue.enqueue('manual', all)); });

  it('compares scopes by what they hold, for running and waiting runs alike', async () => {
    const a = folder('Dokumente');
    const held = gate();
    backup.mockImplementationOnce(held.impl);
    const running = queue.enqueue('manual', { kind: 'all' });
    const area = queue.enqueue('manual', { kind: 'area', area: 'folders' });
    const item = queue.enqueue('manual', { kind: 'item', itemId: a.id });
    expect(new Set([running, area, item]).size).toBe(3);
    expect(queue.enqueue('schedule', { kind: 'all' })).toBe(running);
    expect(queue.enqueue('schedule', { kind: 'area', area: 'folders' })).toBe(area);
    expect(queue.enqueue('schedule', { kind: 'item', itemId: a.id })).toBe(item);
    expect([running, area, item]).not.toContain(queue.enqueue('manual', { kind: 'area', area: 'docker' }));
    expect([running, area, item]).not.toContain(queue.enqueue('manual', { kind: 'item', itemId: 'anderer' }));
    held.open();
    await queue.idle();
    expect(runs.list(10)).toHaveLength(5);
  });

  it('the same target with the same set of areas is the same run; missing areas equal all three; another set is another run', async () => {
    const id = targets.list()[0]!.id;
    folder('Dokumente');
    const held = gate();
    backup.mockImplementationOnce(held.impl);
    // The working run: a whole run of the target.
    const whole = queue.enqueue('schedule', { kind: 'target', targetId: id });
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
    expect(queue.enqueue('schedule', { kind: 'target', targetId: id, areas: ['folders', 'docker', 'vms'] })).toBe(whole);
    expect(queue.has({ kind: 'target', targetId: id, areas: ['vms', 'folders', 'docker'] })).toBe(true);
    // Waiting runs: one per set, whatever the order the set is given in.
    const docker = queue.enqueue('schedule', { kind: 'target', targetId: id, areas: ['docker'] });
    const foldersVms = queue.enqueue('schedule', { kind: 'target', targetId: id, areas: ['folders', 'vms'] });
    expect(new Set([whole, docker, foldersVms]).size).toBe(3);
    expect(queue.enqueue('manual', { kind: 'target', targetId: id, areas: ['docker'] })).toBe(docker);
    expect(queue.enqueue('schedule', { kind: 'target', targetId: id, areas: ['vms', 'folders'] })).toBe(foldersVms);
    expect(queue.has({ kind: 'target', targetId: id, areas: ['folders'] })).toBe(false);
    expect(queue.has({ kind: 'target', targetId: id, areas: ['docker', 'vms'] })).toBe(false);
    // Another target with the same set is another run.
    expect(queue.has({ kind: 'target', targetId: 'anderes', areas: ['docker'] })).toBe(false);
    expect(runs.get(docker)!.scope).toEqual({ kind: 'target', targetId: id, areas: ['docker'] });
    held.open();
    await queue.idle();
    expect(runs.list(10)).toHaveLength(3);
  });

  it('treats uploads as its own scope', async () => {
    const uploads: RunScope = { kind: 'uploads' };
    // A run works, so uploads waits (S8: without pairs it would end at once without a trace).
    folder('Dokumente');
    const held = gate();
    backup.mockImplementationOnce(held.impl);
    queue.enqueue('manual', { kind: 'area', area: 'folders' });
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
    const first = queue.enqueue('resume', uploads);
    expect(queue.enqueue('resume', uploads)).toBe(first);
    expect(queue.has(uploads)).toBe(true);
    // Not the same as any other scope, and no other scope is the same as it.
    expect(queue.has(all)).toBe(false);
    expect(queue.has({ kind: 'target', targetId: 'uploads' })).toBe(false);
    const other = queue.enqueue('manual', { kind: 'target', targetId: 'z1' });
    expect(other).not.toBe(first);
    expect(queue.enqueue('manual', { kind: 'target', targetId: 'z1' })).toBe(other);
    expect(runs.get(first)).toMatchObject({ trigger: 'resume', scope: uploads });
    held.open();
    await queue.idle();
    expect(queue.has(uploads)).toBe(false);
    // No begun first upload: its turn came without pairs, and it left no row.
    expect(runs.get(first)).toBeNull();
  });

  it('starts a new run for a scope whose run has ended', async () => {
    folder('Dokumente');
    const first = queue.enqueue('manual', all);
    await queue.idle();
    const second = queue.enqueue('manual', all);
    expect(second).not.toBe(first);
    await queue.idle();
    expect(runs.get(second)!.result).toBe('ok');
  });

  it('records a run as soon as it is queued', async () => {
    const a = folder('Dokumente');
    const held = gate();
    backup.mockImplementationOnce(held.impl);
    const first = queue.enqueue('manual', all);
    const second = queue.enqueue('schedule', { kind: 'item', itemId: a.id });
    expect(runs.get(first)).toMatchObject({ trigger: 'manual', scope: all, result: null });
    expect(runs.get(second)).toMatchObject({ trigger: 'schedule', scope: { kind: 'item', itemId: a.id }, result: null });
    held.open();
    await queue.idle();
  });

  it('cancels only what runs', async () => {
    const a = folder('Dokumente');
    backup.mockImplementationOnce(gate().impl);
    const first = queue.enqueue('manual', all);
    const second = queue.enqueue('manual', { kind: 'item', itemId: a.id });
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
    expect(queue.cancel(first)).toBe(true);
    await queue.idle();
    expect(runs.get(first)!.result).toBe('cancelled');
    expect(runs.get(second)!.result).toBe('ok');
    expect(queue.cancel(first)).toBe(false);
  });

  it('cancels the run it is given, working or waiting, and no other', async () => {
    const a = folder('Dokumente');
    const b = folder('Fotos');
    const held = gate(); backup.mockImplementation(held.impl);
    const first = queue.enqueue('manual', { kind: 'item', itemId: a.id });
    const second = queue.enqueue('manual', { kind: 'item', itemId: b.id });
    expect(queue.cancel('gibt-es-nicht')).toBe(false);
    expect(queue.cancel(second)).toBe(true);
    expect(runs.get(second)).toMatchObject({ result: 'cancelled', startedAt: null });
    expect(queue.cancel(first)).toBe(true); await queue.idle();
    expect(runs.get(first)!.result).toBe('cancelled');
    expect(queue.cancel(first)).toBe(false);          // vorbei: ein später Druck trifft keinen anderen Lauf
  });

  it('ends a waiting run it cancels without a start, and tells the browsers one fewer waits', async () => {
    const a = folder('Dokumente');
    const b = folder('Fotos');
    backup.mockImplementationOnce(gate().impl);
    const first = queue.enqueue('manual', { kind: 'item', itemId: a.id });
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
    const second = queue.enqueue('manual', { kind: 'item', itemId: b.id });
    expect(hub.current()).toMatchObject({ id: first, waiting: 1 });
    const before = events.length;
    expect(queue.cancel(second)).toBe(true);
    expect(runs.get(second)).toMatchObject({
      result: 'cancelled', startedAt: null, itemCount: 0,
      steps: [{ itemName: null, level: 'warning', code: 'cancelled', data: {}, detail: null }],
    });
    expect(events.slice(before)).toEqual([
      { type: 'changed', what: 'runs' },
      { type: 'run', run: {
        id: first, itemName: 'Dokumente', itemIndex: 1, itemCount: 1, percent: null, waiting: 0, targetName: 'Platte',
        targetId: targets.list()[0]!.id, area: 'folders',
      } },
    ]);
    expect(queue.cancel(second)).toBe(false);
    expect(queue.cancel(first)).toBe(true);
    await queue.idle();
    expect(backup).toHaveBeenCalledTimes(1);
  });

  it('never hands out the id of a run that has ended', async () => {
    folder('Dokumente');
    let again: string | null = null;
    // Between the end of a run and the start of the next, a listener asks for the same scope.
    hub.on((e) => {
      if (e.type === 'run' && e.run === null && again === null) again = queue.enqueue('manual', all);
    });
    const first = queue.enqueue('manual', all);
    await queue.idle();
    expect(again).not.toBeNull();
    expect(again).not.toBe(first);
    expect(runs.get(again!)!.result).toBe('ok');
  });

  it('tells the log page when a run is queued and when it begins', () => {
    const a = folder('Dokumente');
    const b = folder('Fotos');
    backup.mockImplementation(gate().impl);
    /** For each event that the runs changed: which runs the log holds then, newest first, and whether each began. */
    const seen: boolean[][] = [];
    hub.on((e) => {
      if (e.type === 'changed' && e.what === 'runs') seen.push(runs.list(10).map((run) => run.startedAt !== null));
    });
    queue.enqueue('manual', { kind: 'item', itemId: a.id });
    expect(seen).toEqual([[false], [true]]);
    queue.enqueue('manual', { kind: 'item', itemId: b.id });
    expect(seen).toEqual([[false], [true], [false, true]]);
    expect(events.filter((e) => e.type === 'changed')).toEqual(Array(3).fill({ type: 'changed', what: 'runs' }));
  });

  it('knows whether a run of a scope works or waits', async () => {
    const a = folder('Dokumente');
    expect(queue.has(all)).toBe(false);
    queue.enqueue('manual', all);
    expect(queue.has(all)).toBe(true);
    await queue.idle();
    expect(queue.has(all)).toBe(false);

    backup.mockImplementationOnce(gate().impl);
    const working = queue.enqueue('manual', all);
    queue.enqueue('schedule', { kind: 'item', itemId: a.id });
    expect(queue.has({ kind: 'item', itemId: a.id })).toBe(true);
    expect(queue.has({ kind: 'area', area: 'folders' })).toBe(false);
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(2));
    // A run that is being cancelled no longer counts.
    queue.cancel(working);
    expect(queue.has(all)).toBe(false);
    await queue.idle();
    expect(queue.has({ kind: 'item', itemId: a.id })).toBe(false);
  });

  it('starts the same scope anew while its run is being cancelled', async () => {
    folder('Dokumente');
    backup.mockImplementationOnce(gate().impl);
    const first = queue.enqueue('manual', all);
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
    queue.cancel(first);
    const again = queue.enqueue('manual', all);
    expect(again).not.toBe(first);
    await queue.idle();
    expect(runs.get(first)!.result).toBe('cancelled');
    expect(runs.get(again)!.result).toBe('ok');
  });

  it('resolves idle when nothing is left', async () => { queue.enqueue('manual', all); await queue.idle(); expect(runs.list(10)[0]!.result).not.toBeNull(); });

  it('resolves idle at once when nothing runs', async () => {
    const first = await Promise.race([queue.idle().then(() => 'idle'), tick().then(() => 'still waiting')]);
    expect(first).toBe('idle');
  });

  it('isIdle is true only when nothing waits and nothing works', async () => {
    expect(queue.isIdle()).toBe(true);
    const a = folder('Dokumente');
    const held = gate();
    backup.mockImplementationOnce(held.impl);
    queue.enqueue('manual', { kind: 'item', itemId: a.id });
    expect(queue.isIdle()).toBe(false); // waits for its turn
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
    expect(queue.isIdle()).toBe(false); // works
    queue.enqueue('manual', all);
    held.open();
    await queue.idle();
    expect(queue.isIdle()).toBe(true);

    let release!: () => void;
    const done = queue.exclusive(() => new Promise<void>((resolve) => { release = resolve; }))!;
    expect(queue.isIdle()).toBe(false); // exclusive work counts like a run
    release();
    await done;
    await queue.idle();
    expect(queue.isIdle()).toBe(true);
  });

  it('goes on after a run that fails in an unexpected way', async () => {
    folder('Dokumente');
    class FailsOnce extends RunStore {
      failed = false;

      override finish(...args: Parameters<RunStore['finish']>): void {
        if (!this.failed) {
          this.failed = true;
          throw new Error('Datenbank weg');
        }
        super.finish(...args);
      }
    }
    const log = vi.fn<(line: string) => void>();
    queue = new RunQueue(deps({ runs: new FailsOnce(db, now), log }));
    const first = queue.enqueue('manual', all);
    const second = queue.enqueue('manual', { kind: 'area', area: 'folders' });
    await queue.idle();
    expect(runs.get(first)!.result).toBeNull();
    expect(runs.get(second)!.result).toBe('ok');
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('never runs two at once', async () => {
    const a = folder('Dokumente');
    folder('Fotos');
    let active = 0;
    let most = 0;
    backup.mockImplementation(async () => {
      active += 1;
      most = Math.max(most, active);
      await tick();
      active -= 1;
      return outcome();
    });
    queue.enqueue('manual', all);
    queue.enqueue('manual', { kind: 'area', area: 'folders' });
    queue.enqueue('schedule', { kind: 'item', itemId: a.id });
    await queue.idle();
    expect(backup).toHaveBeenCalledTimes(5);
    expect(most).toBe(1);
  });

  it('tells how many runs wait', async () => {
    const a = folder('Dokumente');
    const b = folder('Fotos');
    const held = gate();
    backup.mockImplementationOnce(held.impl);
    const first = queue.enqueue('manual', { kind: 'item', itemId: a.id });
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
    expect(hub.current()).toMatchObject({ id: first, waiting: 0 });
    queue.enqueue('manual', { kind: 'item', itemId: b.id });
    expect(runEvents().at(-1)).toEqual({
      type: 'run', run: {
        id: first, itemName: 'Dokumente', itemIndex: 1, itemCount: 1, percent: null, waiting: 1, targetName: 'Platte',
        targetId: targets.list()[0]!.id, area: 'folders',
      },
    });
    queue.enqueue('manual', all);
    expect(hub.current()).toMatchObject({ id: first, waiting: 2 });
    held.open();
    await queue.idle();
    const fotos = runEvents().find((e) => e.run !== null && e.run.itemName === 'Fotos' && e.run.itemCount === 1);
    expect(fotos?.run?.waiting).toBe(1);
  });

  it('answers a cancel between the end of a run and the start of the next with false', async () => {
    folder('Dokumente');
    const first = queue.enqueue('manual', all);
    const second = queue.enqueue('manual', { kind: 'area', area: 'folders' });
    let answer: boolean | null = null;
    // The end of the first run is announced after its result is stored, before the second begins.
    hub.on((e) => {
      if (e.type === 'run' && e.run === null && answer === null) answer = queue.cancel(first);
    });
    await queue.idle();
    expect(answer).toBe(false);
    expect(runs.get(first)!.result).toBe('ok');
    expect(runs.get(second)!.result).toBe('ok');
  });

  describe('exclusive work', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    it('holds the runs back while exclusive work is under way', async () => {
      folder('Dokumente');
      const work = deferred<number>(); const done = queue.exclusive(async () => work.promise);
      const id = queue.enqueue('manual', all); expect(runs.get(id)!.startedAt).toBeNull();
      expect(queue.exclusive(async () => 1)).toBeNull();
      work.resolve(7); expect(await done).toBe(7); await queue.idle(); expect(runs.get(id)!.result).toBe('ok');
    });

    it('is refused while a run works or waits, also between the end of one run and the start of the next', async () => {
      const a = folder('Dokumente');
      const held = gate();
      backup.mockImplementationOnce(held.impl);
      queue.enqueue('manual', { kind: 'item', itemId: a.id });
      await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
      expect(queue.exclusive(async () => 1)).toBeNull();
      queue.enqueue('manual', all);
      held.open();
      const gaps: (Promise<number> | null)[] = [];
      hub.on((e) => {
        if (e.type === 'run' && e.run === null) gaps.push(queue.exclusive(async () => 1));
      });
      await queue.idle();
      // Once after each of the two runs: the first still waits, the second has ended but not left yet.
      expect(gaps).toEqual([null, null]);
      const after = queue.exclusive(async () => 2);
      expect(after).not.toBeNull();
      expect(await after).toBe(2);
    });

    it('lets the runs go on after work that fails', async () => {
      folder('Dokumente');
      const work = deferred<number>();
      const done = queue.exclusive(async () => work.promise)!;
      const id = queue.enqueue('manual', all);
      work.reject(new Error('kaputt'));
      await expect(done).rejects.toThrow('kaputt');
      await queue.idle();
      expect(runs.get(id)!.result).toBe('ok');
      const thrown = queue.exclusive(() => {
        throw new Error('sofort');
      });
      await expect(thrown).rejects.toThrow('sofort');
      expect(await queue.exclusive(async () => 3)).toBe(3);
    });

    it('aborts the work on a stop, and the stop and idle resolve only once it has ended', async () => {
      folder('Dokumente');
      const work = deferred<string>();
      let seen: AbortSignal | null = null;
      const done = queue.exclusive(async (signal) => {
        seen = signal;
        return work.promise;
      })!;
      const waiting = queue.enqueue('schedule', all);
      let stopped = false;
      let idle = false;
      void queue.stop().then(() => {
        stopped = true;
      });
      void queue.idle().then(() => {
        idle = true;
      });
      expect(seen!.aborted).toBe(true);
      await tick();
      expect([stopped, idle]).toEqual([false, false]);
      expect(runs.get(waiting)).toMatchObject({ result: 'interrupted', startedAt: null });
      expect(queue.exclusive(async () => 1)).toBeNull();
      work.resolve('fertig');
      expect(await done).toBe('fertig');
      await vi.waitFor(() => expect([stopped, idle]).toEqual([true, true]));
      expect(backup).not.toHaveBeenCalled();
    });

    it('is refused once the queue has stopped', async () => {
      await queue.stop();
      expect(queue.exclusive(async () => 1)).toBeNull();
    });
  });

  describe('stop', () => {
    /** The stop signal the queue handed to its latest run. */
    const stopSignal = (): AbortSignal => vi.mocked(runBackup).mock.calls.at(-1)![4]!;

    it('gives the run a stop signal that only stop() aborts, also after \u201eAbbrechen\u201c', async () => {
      const a = folder('Dokumente');
      backup.mockImplementation(gate().impl);
      const first = queue.enqueue('manual', { kind: 'item', itemId: a.id });
      await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
      const firstSignal = stopSignal();
      expect(vi.mocked(runBackup).mock.calls.at(-1)![1]).toBe(first);
      expect(firstSignal).toBeInstanceOf(AbortSignal);
      expect(queue.cancel(first)).toBe(true);
      expect(firstSignal.aborted).toBe(false);
      await queue.idle();
      expect(runs.get(first)!.result).toBe('cancelled');
      expect(firstSignal.aborted).toBe(false);

      // The stop comes after the cancel, while the run is still at work: it aborts the stop signal all the same.
      const second = queue.enqueue('manual', { kind: 'item', itemId: a.id });
      await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(2));
      const secondSignal = stopSignal();
      expect(secondSignal).not.toBe(firstSignal);
      expect(queue.cancel(second)).toBe(true);
      expect(secondSignal.aborted).toBe(false);
      const stopped = queue.stop();
      expect(secondSignal.aborted).toBe(true);
      expect(secondSignal.reason).toBe(ABORT_BY_STOP);
      await stopped;
    });

    it('aborts the stop signal of the working run with the reason of a stop', async () => {
      const a = folder('Dokumente');
      backup.mockImplementationOnce(gate().impl);
      queue.enqueue('manual', { kind: 'item', itemId: a.id });
      await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
      const signal = stopSignal();
      expect(signal.aborted).toBe(false);
      const stopped = queue.stop();
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe(ABORT_BY_STOP);
      await stopped;
    });

    it('leaves a run interrupted when a cancel follows the stop, and the cancel still answers true', async () => {
      const a = folder('Dokumente');
      backup.mockImplementationOnce(gate().impl);
      const working = queue.enqueue('manual', { kind: 'item', itemId: a.id });
      await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
      const stopped = queue.stop();
      expect(queue.cancel(working)).toBe(true);
      await stopped;
      expect(runs.get(working)!.result).toBe('interrupted');
      expect(runs.get(working)!.steps.at(-1)).toMatchObject({ code: 'interrupted' });
    });

    /** What `fn` throws, or null. */
    function thrown(fn: () => unknown): unknown {
      try {
        fn();
        return null;
      } catch (err) {
        return err;
      }
    }

    it('ends everything as interrupted when the app stops, and leaves the entries as they were', async () => {
      const a = folder('Dokumente');
      const held = gate(); backup.mockImplementation(held.impl);
      const working = queue.enqueue('manual', { kind: 'item', itemId: a.id }); const waiting = queue.enqueue('schedule', all);
      // The stop comes while the folder is backed up.
      await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
      await queue.stop();
      expect(runs.get(working)!.result).toBe('interrupted');
      expect(runs.get(working)!.steps.at(-1)).toMatchObject({ itemName: 'Dokumente', code: 'interrupted', level: 'warning' });
      expect(runs.get(waiting)).toMatchObject({ result: 'interrupted', startedAt: null, steps: [{ itemName: null, level: 'warning', code: 'interrupted' }] });
      expect(legacyState(items, a.id).lastResult).toBeNull();
    });

    it('interrupts the working run, ends the waiting ones unstarted and takes nothing new', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      backup.mockImplementationOnce(gate().impl);
      const working = queue.enqueue('manual', { kind: 'item', itemId: a.id });
      const second = queue.enqueue('manual', { kind: 'item', itemId: b.id });
      const third = queue.enqueue('schedule', all);
      await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
      await queue.stop();
      expect(runs.get(working)!.result).toBe('interrupted');
      for (const id of [second, third]) {
        expect(runs.get(id)).toMatchObject({
          result: 'interrupted', itemCount: 0, newBytes: 0, areas: [],
          steps: [{ itemName: null, level: 'warning', code: 'interrupted', data: {}, detail: null }],
        });
        expect(runs.get(id)!.finishedAt).not.toBeNull();
      }
      expect(backup).toHaveBeenCalledTimes(1);
      expect(requests.map((r) => r.paths)).toEqual([[a.ref]]);
      const refused = thrown(() => queue.enqueue('manual', all));
      expect(refused).toBeInstanceOf(Error);
      expect((refused as Error).constructor).toBe(Error);
      expect(runs.list(10)).toHaveLength(3);
      expect(queue.cancel(working)).toBe(false);
      await queue.stop();
      await queue.idle();
    });

    it('stops even when a waiting run cannot be recorded', async () => {
      folder('Dokumente');
      class Broken extends RunStore {
        override finish(...args: Parameters<RunStore['finish']>): void {
          if (args[1] === 'interrupted' && args[2].itemCount === 0) throw new Error('Datenbank weg');
          super.finish(...args);
        }
      }
      const log = vi.fn<(line: string) => void>();
      queue = new RunQueue(deps({ runs: new Broken(db, now), log }));
      backup.mockImplementationOnce(gate().impl);
      const working = queue.enqueue('manual', all);
      const waiting = queue.enqueue('manual', { kind: 'area', area: 'folders' });
      await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
      await queue.stop();
      expect(runs.get(working)!.result).toBe('interrupted');
      expect(runs.get(waiting)!.result).toBeNull();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]![0]).toContain(waiting);
      expect(log.mock.calls[0]![0]).toContain('Datenbank weg');
    });

    it('stops an idle queue at once, also twice', async () => {
      expect(await Promise.race([queue.stop().then(() => 'stopped'), tick().then(() => 'still waiting')])).toBe('stopped');
      expect(await Promise.race([queue.stop().then(() => 'stopped'), tick().then(() => 'still waiting')])).toBe('stopped');
      expect(await Promise.race([queue.idle().then(() => 'idle'), tick().then(() => 'still waiting')])).toBe('idle');
      expect(thrown(() => queue.enqueue('manual', all))).toBeInstanceOf(Error);
      expect(runs.list(10)).toHaveLength(0);
    });
  });

  // A changed upload limit: the queue waits for ten seconds of quiet, then ends a backup to that target that works with
  // another value. A run is imitated that reports its backup to `working` as the real one does.
  describe('a changed upload limit', () => {
    const BOX = { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;
    interface Mark { runId: string; deps: RunnerDeps; signal: AbortSignal; limit: AbortSignal | null }
    let boxId: string;
    let otherId: string;
    let mark: Mark | null;
    let finish: () => void;
    let aborts: number;

    /** The imitated run works at `box` with the limit stored now (20 Mbit/s, 2441 KiB/s), until `finish()`. */
    function imitate(afterwards?: (run: Mark) => Promise<void>): void {
      vi.mocked(runBackup).mockImplementationOnce(async (d, runId, _run, signal) => {
        const limit = d.working!(runId, { targetId: boxId, limitKib: 2441 });
        const here: Mark = { runId, deps: d, signal, limit };
        mark = here;
        limit?.addEventListener('abort', () => {
          aborts += 1;
        });
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        if (afterwards !== undefined) await afterwards(here);
        d.working!(runId, null);
        d.ended?.(runId);
        d.runs.finish(runId, 'ok', { newBytes: 0, itemCount: 0, areas: [] });
        return 'ok';
      });
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      boxId = targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings: BOX }).id;
      otherId = targets.add({ name: 'Zweite Box', kind: 'storagebox', repoId: 'c'.repeat(64), settings: BOX }).id;
      targets.setUploadLimit(boxId, 20);
      mark = null;
      aborts = 0;
      finish = () => {};
    });

    afterEach(() => {
      finish();
      vi.useRealTimers();
    });

    async function working(): Promise<Mark> {
      queue.enqueue('manual', all);
      await vi.advanceTimersByTimeAsync(0);
      expect(mark).not.toBeNull();
      return mark!;
    }

    it('restarts only a backup to the same target, only with another value, after ten seconds of quiet', async () => {
      imitate();
      const attempt = await working();
      targets.setUploadLimit(boxId, 40);
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(attempt.limit!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempt.limit!.reason).toBe(ABORT_BY_LIMIT);
      // The run itself is not cancelled.
      expect(attempt.signal.aborted).toBe(false);
    });

    it('takes the newest value of a burst once', async () => {
      imitate();
      const attempt = await working();
      for (const mbit of [30, 40, 50]) {
        targets.setUploadLimit(boxId, mbit);
        queue.limitChanged(boxId);
        await vi.advanceTimersByTimeAsync(2_000);
      }
      // The last change was 2 s ago: the quiet time ends 8 s from now, not before.
      await vi.advanceTimersByTimeAsync(7_999);
      expect(aborts).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(aborts).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(aborts).toBe(1);
      expect(attempt.limit!.reason).toBe(ABORT_BY_LIMIT);
    });

    it('does nothing for 20 \u2192 30 \u2192 20 within the quiet time', async () => {
      imitate();
      const attempt = await working();
      targets.setUploadLimit(boxId, 30);
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(5_000);
      targets.setUploadLimit(boxId, 20);
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(attempt.limit!.aborted).toBe(false);
    });

    it('restarts for a limit cleared', async () => {
      imitate();
      const attempt = await working();
      targets.setUploadLimit(boxId, null);
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempt.limit!.reason).toBe(ABORT_BY_LIMIT);
    });

    it('does nothing for another target, nor while no backup works', async () => {
      imitate();
      const attempt = await working();
      targets.setUploadLimit(otherId, 40);
      queue.limitChanged(otherId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempt.limit!.aborted).toBe(false);
      // No backup works (thinning, say): the report is null.
      attempt.deps.working!(attempt.runId, null);
      targets.setUploadLimit(boxId, 40);
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempt.limit!.aborted).toBe(false);
      // Nothing works at all.
      finish();
      await vi.advanceTimersByTimeAsync(0);
      await queue.idle();
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(aborts).toBe(0);
    });

    it('never restarts a clean-up, in a run or by hand', async () => {
      let signalOfCleanUp: AbortSignal | null = null;
      imitate(async (run) => {
        // The backup is done; the clean-up of the run goes on with the signal the backup had.
        run.deps.working!(run.runId, null);
        signalOfCleanUp = run.limit;
        targets.setUploadLimit(boxId, 40);
        queue.limitChanged(boxId);
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await working();
      finish();
      await vi.advanceTimersByTimeAsync(0);
      await queue.idle();
      expect(signalOfCleanUp).not.toBeNull();
      expect(signalOfCleanUp!.aborted).toBe(false);
      expect(aborts).toBe(0);

      // By hand: no run works at all.
      const hand = queue.exclusive(async (signal) => {
        targets.setUploadLimit(boxId, 50);
        queue.limitChanged(boxId);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(signal.aborted).toBe(false);
        return 'cleaned';
      });
      expect(await hand).toBe('cleaned');
      expect(aborts).toBe(0);
    });

    it('does not restart once the run is cancelled in the quiet time', async () => {
      imitate();
      const attempt = await working();
      targets.setUploadLimit(boxId, 40);
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(queue.cancel(attempt.runId)).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempt.signal.aborted).toBe(true);
      expect(attempt.limit!.aborted).toBe(false);
    });

    it('does not restart once the app stops in the quiet time, and keeps no timer', async () => {
      imitate();
      const attempt = await working();
      targets.setUploadLimit(boxId, 40);
      queue.limitChanged(boxId);
      const stopping = queue.stop();
      expect(vi.getTimerCount()).toBe(0);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      await stopping;
      expect(attempt.limit!.aborted).toBe(false);
    });

    it('ends a backup only once, however long it takes to end', async () => {
      imitate();
      const attempt = await working();
      targets.setUploadLimit(boxId, 40);
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(10_000);
      // Another change while restic is still ending.
      targets.setUploadLimit(boxId, 50);
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(aborts).toBe(1);
      expect(attempt.signal.aborted).toBe(false);
    });

    it('queues no uploads and changes no due time', async () => {
      imitate();
      await working();
      const before = { runs: runs.list(10).length, pruned: targets.get(boxId)!.lastPrunedAt };
      targets.setUploadLimit(boxId, 40);
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(runs.list(10)).toHaveLength(before.runs);
      expect(queue.has({ kind: 'uploads' })).toBe(false);
      expect(targets.get(boxId)!.lastPrunedAt).toBe(before.pruned);
    });

    it('gives a run that is not the working one no signal', async () => {
      imitate();
      const attempt = await working();
      expect(attempt.deps.working!('another-run', { targetId: boxId, limitKib: 1 })).toBeNull();
    });
  });
  // The first upload of Fotos to a Storage Box (Spec 2.4, S1 to S10), with the real run: each backup to the box holds
  // until `openBox()`, and ends as restic does once its signal aborts. Fotos backs up to the local disk first.
  // Beta, 20.12.2026: the subfolders of a folder change while it is backed up. The queue ends that backup with
  // ABORT_BY_CHOICE, and the run starts it anew with the folder as it is stored now.
  describe('a changed choice of subfolders', () => {
    const BOX = { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;
    interface Mark { runId: string; deps: RunnerDeps; signal: AbortSignal; working: AbortSignal | null }
    let boxId: string;
    let fotosId: string;
    let otherId: string;
    let mark: Mark | null;
    let finish: () => void;
    let aborts: number;

    /** The imitated run backs up Fotos to the box, leaving out „Alt“, until `finish()`. */
    function imitate(): void {
      vi.mocked(runBackup).mockImplementationOnce(async (d, runId, _run, signal) => {
        const working = d.working!(runId, { targetId: boxId, limitKib: null, folder: { id: fotosId, excluded: ['Alt'] } });
        mark = { runId, deps: d, signal, working };
        working?.addEventListener('abort', () => {
          aborts += 1;
        });
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        d.working!(runId, null);
        d.ended?.(runId);
        d.runs.finish(runId, 'ok', { newBytes: 0, itemCount: 0, areas: [] });
        return 'ok';
      });
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      boxId = targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings: BOX }).id;
      fotosId = items.addFolder('/mnt/user/Fotos', ['Alt'], [boxId]).id;
      otherId = items.addFolder('/mnt/user/Musik', [], [boxId]).id;
      mark = null;
      aborts = 0;
      finish = () => {};
    });

    afterEach(() => {
      finish();
      vi.useRealTimers();
    });

    async function working(): Promise<Mark> {
      imitate();
      queue.enqueue('manual', all);
      await vi.advanceTimersByTimeAsync(0);
      expect(mark).not.toBeNull();
      return mark!;
    }

    it('ends only the backup of the same folder, only with other subfolders, after ten seconds of quiet', async () => {
      const attempt = await working();
      items.update(fotosId, { excluded: ['Alt', 'Roh'] });
      queue.choiceChanged(fotosId);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(attempt.working!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempt.working!.reason).toBe(ABORT_BY_CHOICE);
      // The run itself is not cancelled.
      expect(attempt.signal.aborted).toBe(false);
    });

    it('ends it once after a burst of ticks, ten seconds after the last', async () => {
      const attempt = await working();
      for (const excluded of [['Alt', 'A'], ['Alt', 'A', 'B'], ['Alt', 'A', 'B', 'C']]) {
        items.update(fotosId, { excluded });
        queue.choiceChanged(fotosId);
        await vi.advanceTimersByTimeAsync(2_000);
      }
      await vi.advanceTimersByTimeAsync(7_999);
      expect(aborts).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(aborts).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(aborts).toBe(1);
      expect(attempt.working!.reason).toBe(ABORT_BY_CHOICE);
    });

    it('does nothing when the subfolders are back as the backup began with them, in any order', async () => {
      const attempt = await working();
      items.update(fotosId, { excluded: ['Alt', 'Roh'] });
      queue.choiceChanged(fotosId);
      await vi.advanceTimersByTimeAsync(5_000);
      items.update(fotosId, { excluded: ['Alt'] });
      queue.choiceChanged(fotosId);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(attempt.working!.aborted).toBe(false);
    });

    it('does nothing for another folder, for a folder that is gone, nor while no backup works', async () => {
      const attempt = await working();
      items.update(otherId, { excluded: ['Neu'] });
      queue.choiceChanged(otherId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempt.working!.aborted).toBe(false);
      queue.choiceChanged('unbekannt');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempt.working!.aborted).toBe(false);
      // No backup works (thinning, say): the report is null.
      attempt.deps.working!(attempt.runId, null);
      items.update(fotosId, { excluded: [] });
      queue.choiceChanged(fotosId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempt.working!.aborted).toBe(false);
      // Nothing works at all.
      finish();
      await vi.advanceTimersByTimeAsync(0);
      await queue.idle();
      queue.choiceChanged(fotosId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(aborts).toBe(0);
    });

    it('does nothing for a backup that is not told as a folder (a container, a copy)', async () => {
      vi.mocked(runBackup).mockImplementationOnce(async (d, runId, _run, signal) => {
        const signalOfWork = d.working!(runId, { targetId: boxId, limitKib: null });
        mark = { runId, deps: d, signal, working: signalOfWork };
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        d.working!(runId, null);
        d.ended?.(runId);
        d.runs.finish(runId, 'ok', { newBytes: 0, itemCount: 0, areas: [] });
        return 'ok';
      });
      queue.enqueue('manual', all);
      await vi.advanceTimersByTimeAsync(0);
      items.update(fotosId, { excluded: [] });
      queue.choiceChanged(fotosId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mark!.working!.aborted).toBe(false);
    });

    it('a limit changed for the same backup still restarts it with ABORT_BY_LIMIT', async () => {
      const attempt = await working();
      targets.setUploadLimit(boxId, 40);
      queue.limitChanged(boxId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempt.working!.reason).toBe(ABORT_BY_LIMIT);
    });
  });

  describe('a first upload that makes room', () => {
    const BOX = { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;
    const uploads: RunScope = { kind: 'uploads' };
    let local: string;
    let box: string;
    let fotos: Item;
    let forget: Mock<ResticClient['forget']>;
    let prune: Mock<ResticClient['prune']>;
    let usedBytes: Mock<ResticClient['usedBytes']>;
    let snapshots: Mock<ResticClient['snapshots']>;
    /** The signal each run's latest backup to the box got. */
    let boxSignals: Map<string, AbortSignal>;
    let boxCalls: RepoAccess[];
    /** Once true, a backup to the box ends well at once. */
    let boxOpen: boolean;
    /** True: a backup to the box takes no notice of its signal (restic that does not end). */
    let boxDeaf: boolean;
    /** The status line each backup to the box reports first, in turn (bytes done); none when empty. */
    let boxStatus: number[];
    let releaseBox: (() => void)[];
    /** While true, a backup to the local disk holds until `releaseLocal()`. */
    let holdLocal: boolean;
    let localHeld: boolean;
    let releaseLocal: () => void;
    /** How many runs the queue had started before the test. */
    let startedBefore: number;

    const access = (where: { location: string; uploadLimitMbit: number | null; kind: string }): RepoAccess => ({
      location: where.location, passwordFile: path.join(tmp, 'pw'),
      ...(where.kind === 'storagebox' && where.uploadLimitMbit !== null ? { limitUploadKib: uploadLimitKib(where.uploadLimitMbit) } : {}),
    });
    const boxRepo = (): RepoAccess => access(targets.get(box)!);
    /** The runs in the order the queue started them. */
    const order = (): string[] => vi.mocked(runBackup).mock.calls.slice(startedBefore).map((call) => call[1]);
    const scopeOf = (id: string): RunScope => runs.get(id)!.scope;
    const stepsOf = (id: string): RunStep[] => runs.get(id)!.steps;
    const yieldSignal = (id: string): AbortSignal => boxSignals.get(id)!;
    const ended = (id: string): Promise<void> => vi.waitFor(() => expect(runs.get(id)!.result).not.toBeNull());
    const resumeRuns = (): string[] => runs.list(100).filter((run) => run.scope.kind === 'uploads').map((run) => run.id);
    const openBox = (): void => {
      boxOpen = true;
      for (const release of releaseBox.splice(0)) release();
    };

    /** Queues `scope` and waits until its run uploads to the box. */
    async function uploadingRun(scope: RunScope = { kind: 'item', itemId: fotos.id }, trigger: 'manual' | 'schedule' | 'resume' = 'manual'): Promise<string> {
      const id = queue.enqueue(trigger, scope);
      await vi.waitFor(() => expect(boxSignals.has(id)).toBe(true));
      return id;
    }

    function newQueueDeps(): RunnerDeps {
      const given = deps();
      return {
        ...given,
        targetService: { ...given.targetService, access },
        restic: { ...given.restic, forget, prune, usedBytes, snapshots },
      };
    }

    function newQueue(): RunQueue {
      return new RunQueue(newQueueDeps());
    }

    beforeEach(async () => {
      await queue.stop();
      local = targets.list().find((where) => where.kind === 'local')!.id;
      box = targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings: BOX }).id;
      fotos = folder('Fotos');
      items.update(fotos.id, { targetIds: [local, box] });
      forget = vi.fn<ResticClient['forget']>(async () => ({ removed: 0, kept: 1 }));
      prune = vi.fn<ResticClient['prune']>(async () => ({ freedBytes: 0 }));
      usedBytes = vi.fn<ResticClient['usedBytes']>(async () => 1);
      snapshots = vi.fn<ResticClient['snapshots']>(async () => []);
      boxSignals = new Map();
      boxCalls = [];
      boxOpen = false;
      boxDeaf = false;
      boxStatus = [];
      releaseBox = [];
      holdLocal = false;
      localHeld = false;
      releaseLocal = () => {};
      backup.mockImplementation(async (repo, request, onProgress, signal) => {
        requests.push(request);
        if (repo.location !== targets.get(box)?.location) {
          if (!holdLocal) return outcome();
          localHeld = true;
          await new Promise<void>((resolve) => {
            releaseLocal = () => {
              holdLocal = false;
              localHeld = false;
              resolve();
            };
          });
          return outcome();
        }
        boxCalls.push(repo);
        boxSignals.set(hub.current()!.id, signal!);
        const first = boxStatus.shift();
        if (first !== undefined) onProgress?.({ percent: null, filesDone: 0, bytesDone: first, totalBytes: 1000 });
        if (boxOpen) return outcome();
        await new Promise<void>((resolve, reject) => {
          releaseBox.push(resolve);
          if (boxDeaf) return;
          if (signal!.aborted) reject(new ResticError('backup', 'cancelled', null, ''));
          signal!.addEventListener('abort', () => reject(new ResticError('backup', 'cancelled', null, '')), { once: true });
        });
        return outcome();
      });
      startedBefore = vi.mocked(runBackup).mock.calls.length;
      queue = newQueue();
    });

    afterEach(() => {
      vi.useRealTimers();
      releaseLocal();
      openBox();
    });

    it('makes room for a queued run without thinning, cleaning up or measuring, and resumes behind it (S2, S3, S7)', async () => {
      const A = await uploadingRun();
      const b = queue.enqueue('schedule', { kind: 'target', targetId: local });
      expect(yieldSignal(A).reason).toBe(ABORT_BY_YIELD);
      await ended(A);
      // The resumed upload works at the box: it has not come to its end yet.
      await vi.waitFor(() => expect(order()).toHaveLength(3));
      await vi.waitFor(() => expect(boxSignals.has(order()[2]!)).toBe(true));
      expect(order()).toEqual([A, b, expect.any(String)]);
      expect(scopeOf(order()[2]!)).toEqual({ kind: 'uploads' });
      expect(runs.get(order()[2]!)!.trigger).toBe('resume');
      expect(stepsOf(A).map((s) => s.code)).toContain('upload_paused');
      for (const call of [forget, prune, usedBytes, snapshots]) {
        expect(call.mock.calls.some(([repo]) => repo.location === boxRepo().location)).toBe(false);
      }
      // Its result is that of its other pair.
      expect(runs.get(A)!.result).toBe('ok');
      openBox();
      await queue.idle();
      expect(runs.get(order()[2]!)!.result).toBe('ok');
      expect(new PairStore(db).get(fotos.id, box)).toMatchObject({ firstComplete: true });
    });

    it('makes no room while the run still backs up other pairs (S1), and makes it once its upload begins', async () => {
      holdLocal = true;
      const A = queue.enqueue('manual', { kind: 'item', itemId: fotos.id });
      await vi.waitFor(() => expect(localHeld).toBe(true));
      const localSignal = backup.mock.calls.at(-1)![3]!;
      const b = queue.enqueue('schedule', { kind: 'target', targetId: local });
      expect(b).not.toBe(A);
      expect(localSignal.aborted).toBe(false);
      expect(queue.exclusive(async () => 1)).toBeNull();
      expect(resumeRuns()).toEqual([]);
      // The run comes to its upload while b waits: it makes room before restic starts there.
      openBox();
      releaseLocal();
      await queue.idle();
      expect(boxCalls).toHaveLength(1);
      expect(order()).toEqual([A, b, expect.any(String)]);
      expect(scopeOf(order()[2]!)).toEqual(uploads);
      expect(stepsOf(A).find((s) => s.code === 'upload_paused')!.data).toMatchObject({ reason: 'yield', doneBytes: 0 });
    });

    it('makes room for \u201eJetzt sichern\u201c of the folder that uploads, for a scheduled run and for the catch-up (S2)', async () => {
      const asks: [RunScope, 'manual' | 'schedule'][] = [
        [{ kind: 'item', itemId: fotos.id }, 'manual'],
        [{ kind: 'target', targetId: local }, 'schedule'],
        // The run of the box itself, caught up after a start, while a run of Fotos uploads there.
        [{ kind: 'target', targetId: box }, 'schedule'],
      ];
      for (const [scope, trigger] of asks) {
        new PairStore(db).remove(fotos.id, box);
        const A = await uploadingRun();
        const asked = queue.enqueue(trigger, scope);
        expect(asked).not.toBe(A);
        expect(yieldSignal(A).reason).toBe(ABORT_BY_YIELD);
        await ended(A);
        await queue.stop();
        queue = newQueue();
      }
    });

    it('starts a new run of the same scope instead of answering \u201el\u00e4uft schon\u201c (S4)', async () => {
      const own: RunScope = { kind: 'target', targetId: box };
      const A = await uploadingRun(own, 'schedule');
      expect(queue.has(own)).toBe(false);
      const again = queue.enqueue('schedule', own);
      expect(again).not.toBe(A);
      expect(yieldSignal(A).reason).toBe(ABORT_BY_YIELD);
      // From now on the new run answers for the scope, not the one that makes room.
      expect(queue.has(own)).toBe(true);
      expect(queue.enqueue('manual', own)).toBe(again);
    });

    it('lets exclusive work begin once the run ended, before what was queued meanwhile (S5)', async () => {
      const A = await uploadingRun();
      const seen: { aEnded: boolean; cStarted: boolean }[] = [];
      let c = '';
      const work = queue.exclusive(async (signal) => {
        seen.push({ aEnded: runs.get(A)!.result !== null, cStarted: runs.get(c)!.startedAt !== null });
        expect(signal.aborted).toBe(false);
        return 'fertig';
      });
      expect(work).not.toBeNull();
      expect(yieldSignal(A).reason).toBe(ABORT_BY_YIELD);
      c = queue.enqueue('manual', { kind: 'target', targetId: local });
      expect(await work).toBe('fertig');
      expect(seen).toEqual([{ aEnded: true, cStarted: false }]);
      openBox();
      await queue.idle();
      expect(order()[0]).toBe(A);
      expect(order()).toContain(c);
    });

    it('rejects with YieldTimeoutError and never runs the work when the run does not end within yieldWaitMs (S5)', async () => {
      boxDeaf = true;
      const A = await uploadingRun();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const work = vi.fn(async () => 'fertig');
      const asked = queue.exclusive(work);
      expect(asked).not.toBeNull();
      let outcome: unknown = 'pending';
      asked!.then((value) => {
        outcome = value;
      }, (err: unknown) => {
        outcome = err;
      });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(outcome).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBeInstanceOf(YieldTimeoutError);
      expect((outcome as Error).name).toBe('YieldTimeoutError');
      // An upload made room, not a check (A2 Minor 1).
      expect((outcome as YieldTimeoutError).by).toBe('upload');
      vi.useRealTimers();
      // restic ends late; the queue goes on, the work never runs.
      openBox();
      await queue.idle();
      expect(runs.get(A)!.result).not.toBeNull();
      expect(work).not.toHaveBeenCalled();
      expect(await queue.exclusive(async () => 'danach')).toBe('danach');
    });

    it('answers null when a run waits already (S5)', async () => {
      await uploadingRun();
      queue.enqueue('schedule', { kind: 'target', targetId: local });
      expect(queue.exclusive(async () => 1)).toBeNull();
    });

    it('makes room for exclusive work when only an uploads waits, which never asked for room itself (S5)', async () => {
      holdLocal = true;
      const A = queue.enqueue('manual', { kind: 'item', itemId: fotos.id });
      await vi.waitFor(() => expect(localHeld).toBe(true));
      const U = queue.enqueue('resume', uploads);
      releaseLocal();
      await vi.waitFor(() => expect(boxSignals.has(A)).toBe(true));
      let uStarted: boolean | null = null;
      const work = queue.exclusive(async () => {
        uStarted = runs.get(U)!.startedAt !== null;
        return 'fertig';
      });
      expect(work).not.toBeNull();
      expect(yieldSignal(A).reason).toBe(ABORT_BY_YIELD);
      // The waiting uploads continues the upload behind the work; no second one is queued.
      expect(resumeRuns()).toEqual([U]);
      expect(await work).toBe('fertig');
      expect(uStarted).toBe(false);
      openBox();
      await queue.idle();
      expect(order()).toEqual([A, U]);
    });

    it('queues no uploads when the run that makes room is cancelled before it ended (S10)', async () => {
      const A = await uploadingRun();
      // By hand: after a scheduled run S9, 2 would queue uploads again.
      const b = queue.enqueue('manual', { kind: 'target', targetId: local });
      const [U] = resumeRuns();
      expect(U).toBeDefined();
      expect(queue.cancel(A)).toBe(true);
      // The uploads its making room queued is gone without a trace.
      expect(runs.get(U!)).toBeNull();
      expect(resumeRuns()).toEqual([]);
      await queue.idle();
      expect(order()).toEqual([A, b]);
      expect(runs.get(A)!.result).toBe('cancelled');
      expect(stepsOf(A).find((s) => s.code === 'upload_paused')!.data).toMatchObject({ reason: 'cancelled' });
      expect(resumeRuns()).toEqual([]);
    });

    it('keeps the queued uploads when a request for uploads from elsewhere was merged into it and the run is cancelled', async () => {
      const A = await uploadingRun();
      const b = queue.enqueue('manual', { kind: 'target', targetId: local });
      const [U] = resumeRuns();
      expect(U).toBeDefined();
      // The catch-up after a start asks for uploads in those seconds: it is merged into the queued one.
      expect(queue.enqueue('resume', uploads)).toBe(U);
      expect(queue.cancel(A)).toBe(true);
      expect(runs.get(U!)).not.toBeNull();
      expect(resumeRuns()).toEqual([U]);
      openBox();
      await queue.idle();
      expect(order()).toEqual([A, b, U]);
      expect(runs.get(U!)!.result).not.toBeNull();
    });

    it('never queues a second uploads, and uploads never asks for room (S6)', async () => {
      const A = await uploadingRun();
      expect(queue.enqueue('resume', uploads)).toBe(A);
      expect(yieldSignal(A).aborted).toBe(false);
      expect(runs.list(10)).toHaveLength(1);
      queue.cancel(A);
      await queue.idle();
      // The run uploads itself uploads: asked again, it answers with its own id.
      const U = await uploadingRun(uploads, 'resume');
      expect(queue.enqueue('resume', uploads)).toBe(U);
      expect(yieldSignal(U).aborted).toBe(false);
      expect(resumeRuns()).toEqual([U]);
    });

    it('queues no second uploads when one waits already (S7)', async () => {
      holdLocal = true;
      const A = queue.enqueue('manual', { kind: 'item', itemId: fotos.id });
      await vi.waitFor(() => expect(localHeld).toBe(true));
      // Asked before the run uploads: it waits.
      const U = queue.enqueue('resume', uploads);
      expect(U).not.toBe(A);
      releaseLocal();
      // Only uploads waits: the run begins its upload without making room.
      await vi.waitFor(() => expect(boxSignals.has(A)).toBe(true));
      expect(yieldSignal(A).aborted).toBe(false);
      const b = queue.enqueue('schedule', { kind: 'target', targetId: local });
      expect(yieldSignal(A).reason).toBe(ABORT_BY_YIELD);
      expect(resumeRuns()).toEqual([U]);
      // uploads comes first; b waits behind it, so uploads makes room for b before it starts its upload.
      openBox();
      await queue.idle();
      expect(order()).toEqual([A, U, b, expect.any(String)]);
      expect(resumeRuns()).toHaveLength(2);
    });

    it('queues uploads after a scheduled run that did not try the begun pair, not after one that tried it, not after a manual run (S9, 2)', async () => {
      const pairs = new PairStore(db);
      pairs.ensure(fotos.id, box);
      pairs.setUpload(fotos.id, box, { doneBytes: 10 });
      // Every try at the box fails: the first upload stays begun and unfinished.
      backup.mockImplementation(async (repo, request) => {
        requests.push(request);
        if (repo.location === targets.get(box)!.location) throw new ResticError('backup', 'other', 1, 'Fatal: connection lost');
        return outcome();
      });
      queue.enqueue('schedule', { kind: 'target', targetId: local });
      await queue.idle();
      expect(resumeRuns()).toHaveLength(1);
      expect(runs.get(resumeRuns()[0]!)!.result).toBe('error');

      queue.enqueue('schedule', { kind: 'target', targetId: box });
      await queue.idle();
      expect(resumeRuns()).toHaveLength(1);

      queue.enqueue('manual', { kind: 'target', targetId: local });
      await queue.idle();
      expect(resumeRuns()).toHaveLength(1);

      // Nor after a cancel.
      let started = false;
      backup.mockImplementation(async (_repo, request, _onProgress, signal) => {
        requests.push(request);
        started = true;
        await new Promise<void>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(new ResticError('backup', 'cancelled', null, '')), { once: true });
        });
        return outcome();
      });
      const cancelled = queue.enqueue('schedule', { kind: 'target', targetId: local });
      await vi.waitFor(() => expect(started).toBe(true));
      queue.cancel(cancelled);
      await queue.idle();
      expect(runs.get(cancelled)!.result).toBe('cancelled');
      expect(resumeRuns()).toHaveLength(1);
    });

    it('an uploads run without pairs leaves no row in the log (S8)', async () => {
      const seen = events.length;
      const id = queue.enqueue('resume', uploads);
      await queue.idle();
      expect(runs.get(id)).toBeNull();
      expect(runs.list(10)).toEqual([]);
      expect(order()).toEqual([]);
      expect(events.slice(seen)).toEqual([{ type: 'changed', what: 'runs' }, { type: 'changed', what: 'runs' }]);
    });

    it('cancel pauses with reason cancelled and queues no uploads (S10)', async () => {
      const A = await uploadingRun();
      expect(queue.cancel(A)).toBe(true);
      await queue.idle();
      expect(runs.get(A)!.result).toBe('cancelled');
      expect(stepsOf(A).find((s) => s.code === 'upload_paused')!.data).toMatchObject({ reason: 'cancelled' });
      expect(resumeRuns()).toEqual([]);
    });

    it('a stop ends a queued uploads as interrupted (S10)', async () => {
      await uploadingRun();
      queue.enqueue('schedule', { kind: 'target', targetId: local });
      const [U] = resumeRuns();
      expect(U).toBeDefined();
      await queue.stop();
      expect(runs.get(U!)).toMatchObject({ result: 'interrupted', startedAt: null });
    });

    it('takes a limit changed while it makes room at the resume', async () => {
      targets.setUploadLimit(box, 20);
      // The upload reached 500 bytes before it makes room; the resumed one rereads up to there.
      boxStatus = [500, 100];
      const A = await uploadingRun();
      holdLocal = true;
      const b = queue.enqueue('schedule', { kind: 'target', targetId: local });
      await ended(A);
      await vi.waitFor(() => expect(localHeld).toBe(true));
      // Changed after the room was made, before uploads begins: nothing is restarted, nothing recorded.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      targets.setUploadLimit(box, 40);
      queue.limitChanged(box);
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      releaseLocal();
      await vi.waitFor(() => expect(boxCalls).toHaveLength(2));
      const U = order()[2]!;
      expect(order()).toEqual([A, b, U]);
      expect(boxCalls[1]).toMatchObject({ limitUploadKib: uploadLimitKib(40) });
      for (const id of [A, b, U]) expect(stepsOf(id).map((s) => s.code)).not.toContain('limit_changed');

      // Changed twice while uploads rereads: one restart after the quiet time, with the newest value.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      targets.setUploadLimit(box, 50);
      queue.limitChanged(box);
      await vi.advanceTimersByTimeAsync(3_000);
      targets.setUploadLimit(box, 60);
      queue.limitChanged(box);
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(boxCalls).toHaveLength(3));
      expect(boxCalls[2]).toMatchObject({ limitUploadKib: uploadLimitKib(60) });
      expect(stepsOf(U).filter((s) => s.code === 'limit_changed').map((s) => s.data)).toEqual([
        { targetName: 'Storage Box', fromMbit: 40, toMbit: 60 },
      ]);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await vi.advanceTimersByTimeAsync(20_000);
      vi.useRealTimers();
      expect(boxCalls).toHaveLength(3);
      openBox();
      await queue.idle();
      expect(runs.get(U)!.result).toBe('ok');
    });

    it('asks a first upload for room for a restore', async () => {
      const A = await uploadingRun();
      const r = queue.enqueueRestore(request({ itemId: fotos.id }));
      expect(r).not.toBe(A);
      expect(yieldSignal(A).reason).toBe(ABORT_BY_YIELD);
      await ended(A);
      // The upload goes on behind the restore (S7): the restore had its turn first (not wired here: an error).
      await vi.waitFor(() => expect(order()).toHaveLength(2));
      expect(scopeOf(order()[1]!)).toEqual(uploads);
      expect(runs.get(r)).toMatchObject({ kind: 'restore', result: 'error' });
      openBox();
      await queue.idle();
    });

    it('reads the targets of exclusive work when it begins after the room was made (Q5)', async () => {
      await queue.stop();
      const gate = new ReadGate({ drainMs: 10, waitMs: 10, abortWaitMs: 10, readsPerTarget: () => 4 });
      queue = new RunQueue({ ...newQueueDeps(), gate });
      const A = await uploadingRun();
      const ids = ['t1'];
      const work = queue.exclusive(async () => [gate.closed('t1'), gate.closed('t2')], { targetIds: () => ids });
      expect(yieldSignal(A).reason).toBe(ABORT_BY_YIELD);
      // A target that came while the work waited for the room (a pair row made then, say).
      ids.push('t2');
      expect(await work).toEqual([true, true]);
      expect([gate.closed('t1'), gate.closed('t2')]).toEqual([false, false]);
      openBox();
      await queue.idle();
    });

    it('exclusiveState tells free, after_yield and busy', async () => {
      expect(queue.exclusiveState()).toBe('free');
      holdLocal = true;
      const A = queue.enqueue('manual', { kind: 'item', itemId: fotos.id });
      await vi.waitFor(() => expect(localHeld).toBe(true));
      // A run works, outside its upload.
      expect(queue.exclusiveState()).toBe('busy');
      releaseLocal();
      await vi.waitFor(() => expect(boxSignals.has(A)).toBe(true));
      expect(queue.exclusiveState()).toBe('after_yield');
      // Asking has no effect: the upload is not asked for room.
      expect(queue.exclusiveState()).toBe('after_yield');
      expect(yieldSignal(A).aborted).toBe(false);
      expect(resumeRuns()).toEqual([]);
      const work = queue.exclusive(async () => 'fertig');
      // The work waits for the room.
      expect(queue.exclusiveState()).toBe('busy');
      expect(await work).toBe('fertig');
      openBox();
      await queue.idle();
      expect(queue.exclusiveState()).toBe('free');
      // A run that waits.
      const held = queue.exclusive(() => new Promise<string>((resolve) => setTimeout(() => resolve('x'), 20)));
      queue.enqueue('manual', { kind: 'target', targetId: local });
      expect(queue.exclusiveState()).toBe('busy');
      await held;
      await queue.idle();
      await queue.stop();
      expect(queue.exclusiveState()).toBe('busy');
    });
  });

  describe('restores', () => {
    let restore: Mock<ResticClient['restore']>;
    let restoreSignals: AbortSignal[];
    let releaseRestore: (() => void)[];
    const unused = vi.fn(async () => {
      throw new Error('not in this test');
    });

    beforeEach(async () => {
      await queue.stop();
      restoreSignals = [];
      releaseRestore = [];
      // restic that holds until released, and ends as cancelled on its signal.
      restore = vi.fn<ResticClient['restore']>(async (_repo, _id, _root, _includes, _target, _mode, _opts, signal) => {
        restoreSignals.push(signal!);
        await new Promise<void>((resolve, reject) => {
          releaseRestore.push(resolve);
          if (signal!.aborted) reject(new ResticError('restore', 'cancelled', null, ''));
          signal!.addEventListener('abort', () => reject(new ResticError('restore', 'cancelled', null, '')), { once: true });
        });
        return { restored: 1, kept: 0, bytes: 1, failed: [], failedCount: 0 };
      });
      queue = new RunQueue(deps({
        restoreRestic: { restore, restorePreview: unused, listDir: unused, walkTree: unused },
        // A missing old place: the run makes it (here in a folder of its own for each run, so that the next run of the
        // same place finds it missing too), no preview, restic at once.
        places: {
          original: async (place) => ({
            place, exists: false, realParent: fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'platz-'))),
          }),
          folderParent: async (parent) => parent,
        },
      }));
    });

    afterEach(() => {
      for (const release of releaseRestore.splice(0)) release();
    });

    it('never merges a restore into a waiting or running restore or backup', () => {
      const backup = queue.enqueue('manual', { kind: 'item', itemId: 'i1' });            // arbeitet
      const r1 = queue.enqueueRestore(request({ itemId: 'i1' }));
      const r2 = queue.enqueueRestore(request({ itemId: 'i1' }));
      expect(new Set([backup, r1, r2]).size).toBe(3);
      expect(runs.list(10).filter((r) => r.kind === 'restore')).toHaveLength(2);
    });

    it("never answers a backup request with a restore's id", async () => {
      const r = queue.enqueueRestore(request({ itemId: 'i1' }));                         // arbeitet (restic hängt)
      await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
      const w = queue.enqueueRestore(request({ itemId: 'i1' }));                         // wartet
      expect(queue.has({ kind: 'item', itemId: 'i1' })).toBe(false);
      const b = queue.enqueue('manual', { kind: 'item', itemId: 'i1' });
      expect([r, w]).not.toContain(b);
      expect(queue.has({ kind: 'item', itemId: 'i1' })).toBe(true);                     // nur wegen b
      expect(queue.enqueue('manual', { kind: 'item', itemId: 'i1' })).toBe(b);
    });

    it('never runs a restore beside exclusive work', async () => {
      let finish!: (value: string) => void;
      const work = queue.exclusive(() => new Promise<string>((resolve) => {
        finish = resolve;
      }));
      expect(work).not.toBeNull();
      const r = queue.enqueueRestore(request());
      await tick();
      expect(restore).not.toHaveBeenCalled();
      expect(runs.get(r)!.startedAt).toBeNull();
      finish('fertig');
      expect(await work).toBe('fertig');
      await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
      // A restore works: no exclusive work beside it.
      expect(queue.exclusive(async () => 1)).toBeNull();
      expect(queue.exclusiveState()).toBe('busy');
      // One works, one waits.
      const w = queue.enqueueRestore(request());
      expect(queue.exclusive(async () => 1)).toBeNull();
      releaseRestore.shift()!();
      await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
      expect(runs.get(r)!.result).toBe('ok');
      expect(queue.exclusive(async () => 1)).toBeNull();
      releaseRestore.shift()!();
      await queue.idle();
      expect(runs.get(w)!.result).toBe('ok');
      expect(await queue.exclusive(async () => 2)).toBe(2);
    });

    it('cancels a waiting and a working restore', async () => {
      const working = queue.enqueueRestore(request());
      await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
      const waiting = queue.enqueueRestore(request());
      expect(queue.cancel(waiting)).toBe(true);
      expect(runs.get(waiting)).toMatchObject({ result: 'cancelled', startedAt: null });
      expect(queue.cancel(working)).toBe(true);
      expect(restoreSignals[0]!.aborted).toBe(true);
      await queue.idle();
      expect(runs.get(working)).toMatchObject({ kind: 'restore', result: 'cancelled' });
      expect(runs.get(working)!.steps.map((s) => s.code)).toEqual(['restore_started', 'cancelled']);
      expect(restore).toHaveBeenCalledTimes(1);
      // A late press hits nothing.
      expect(queue.cancel(working)).toBe(false);
    });

    it('queues nothing after a restore', async () => {
      const r = queue.enqueueRestore(request());
      await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
      releaseRestore.shift()!();
      await queue.idle();
      expect(runs.list(10).map((run) => run.id)).toEqual([r]);
    });

    it('takes a whole-container restore like a restore and hands it whole, items and docker', async () => {
      await queue.stop();
      // Only handed on: the run itself is the business of restore-run.test.ts.
      const whole = { templatesDir: path.join(tmp, 'vorlagen') } as unknown as NonNullable<RestoreRunDeps['whole']>;
      const docker = { dataRoot: tmp } as unknown as NonNullable<RunnerDeps['docker']>;
      queue = new RunQueue({ ...deps({ docker }), whole });
      vi.mocked(runRestore).mockClear();
      vi.mocked(runRestore).mockResolvedValueOnce('ok');
      const req: WholeRunRequest = {
        whole: true, targetId: targets.list()[0]!.id, itemId: 'c1', itemName: 'nextcloud', stateId: 'e'.repeat(64), stateTime: START,
        paths: [{ path: path.join(tmp, 'appdata', 'nextcloud'), type: 'dir' }],
        expect: [{ path: path.join(tmp, 'appdata', 'nextcloud'), now: 'dir' }], noCopy: false,
      };
      const id = queue.enqueueRestore(req);
      expect(queue.has({ kind: 'item', itemId: 'c1' })).toBe(false);
      await queue.idle();
      expect(runRestore).toHaveBeenCalledTimes(1);
      const [handed, runId, request] = vi.mocked(runRestore).mock.calls[0]!;
      expect(runId).toBe(id);
      expect(request).toBe(req);
      expect(handed).toMatchObject({ whole, items, docker });
      expect(runs.get(id)).toMatchObject({ kind: 'restore', scope: { kind: 'item', itemId: 'c1' } });
    });

    describe('a whole VM', () => {
      const VM = '0d6a3c1e-2b4f-4c5d-8e9f-1a2b3c4d5e6f';
      const OTHER = '6b1f3c2a-9d4e-4f8a-b2c1-7e5d4a3b2c10';
      /** Only handed on: the run itself is the business of restore-run.vm.test.ts. */
      const vmWhole = { dataRoot: '/mnt' } as unknown as NonNullable<RestoreRunDeps['vmWhole']>;
      const vmRequest = (uuid = VM, itemId = 'v1'): VmWholeRunRequest => ({
        wholeVm: true, targetId: targets.list()[0]!.id, itemId, itemName: 'Windows 11', uuid, stateId: 'e'.repeat(64), stateTime: START,
        startAfter: true,
        expect: {
          vm: 'running', way: 'beside', files: ['/mnt/user/domains/Windows 11/vdisk1.img'], present: ['/mnt/user/domains/Windows 11/vdisk1.img'],
          description: 'kept',
        },
      });

      it('queue: a second whole restore of the same VM is refused while one waits (hasVmRestore)', async () => {
        await queue.stop();
        queue = new RunQueue({
          ...deps({ restoreRestic: { restore, restorePreview: unused, listDir: unused, walkTree: unused }, places: {
            original: async (place) => ({ place, exists: false, realParent: fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'platz-'))) }),
            folderParent: async (parent) => parent,
          } }),
          vmWhole,
        });
        // A restore of a folder works (restic holds); the VM's waits behind it.
        const folderRun = queue.enqueueRestore(request());
        await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
        expect(queue.hasVmRestore(VM)).toBe(false);
        const waiting = queue.enqueueRestore(vmRequest());
        expect(queue.hasVmRestore(VM)).toBe(true);
        expect(queue.hasVmRestore(VM.toUpperCase())).toBe(true);
        expect(queue.hasVmRestore(OTHER)).toBe(false);
        // A backup of the same entry or a restore of a folder does not count.
        expect(queue.has({ kind: 'item', itemId: 'v1' })).toBe(false);
        // A cancelled one waits no more.
        expect(queue.cancel(waiting)).toBe(true);
        expect(queue.hasVmRestore(VM)).toBe(false);
        // While it works it counts too, until its result is stored.
        let release!: () => void;
        vi.mocked(runRestore).mockClear();
        vi.mocked(runRestore).mockImplementationOnce(async () => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return 'ok';
        });
        const vmRun = queue.enqueueRestore(vmRequest());
        releaseRestore.shift()!();
        await vi.waitFor(() => expect(runRestore).toHaveBeenCalledTimes(1));
        const [handed, runId, handedRequest] = vi.mocked(runRestore).mock.calls[0]!;
        expect(runId).toBe(vmRun);
        expect(handedRequest).toMatchObject({ wholeVm: true, uuid: VM });
        expect(handed).toMatchObject({ vmWhole });
        expect(queue.hasVmRestore(VM)).toBe(true);
        expect(queue.cancel(vmRun)).toBe(true);
        // Being cancelled, it still works (from the swap on it goes on to the end).
        expect(queue.hasVmRestore(VM)).toBe(true);
        release();
        await queue.idle();
        expect(queue.hasVmRestore(VM)).toBe(false);
        expect(runs.get(folderRun)!.result).toBe('ok');
        expect(runs.get(vmRun)).toMatchObject({ kind: 'restore', scope: { kind: 'item', itemId: 'v1' } });
      });
    });
  });

  describe('checks (Design 4.5, 4.6)', () => {
    /** The signal of each restic check, in turn. */
    let checkSignals: AbortSignal[];
    /** While true, a check holds until its signal aborts or `releaseCheck()`. */
    let holdCheck: boolean;
    let releaseCheck: () => void;
    let check: Mock<ResticClient['check']>;
    let gateOf: ReadGate;

    beforeEach(async () => {
      checkSignals = [];
      holdCheck = true;
      releaseCheck = () => {};
      check = vi.fn<ResticClient['check']>((_repo, _request, signal) => {
        checkSignals.push(signal!);
        if (!holdCheck) return Promise.resolve({ ok: true });
        return new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new ResticError('check', 'cancelled', null, '')), { once: true });
          releaseCheck = () => resolve({ ok: true });
        });
      });
      gateOf = new ReadGate({ drainMs: 10, waitMs: 10, abortWaitMs: 10, readsPerTarget: () => 4 });
      await queue.stop();
      const given = deps();
      // As many states as the app expects: a check goes on to its parts.
      const snapshots = vi.fn<ResticClient['snapshots']>(async (repo) => Array.from(
        { length: targets.list().find((where) => where.location === repo.location)?.expectedStates ?? 0 },
        (_, i) => ({ id: String(i).padStart(64, '0'), time: START, tags: [], paths: ['/x'], host: 'homeserver', summary: null }),
      ));
      queue = new RunQueue({ ...given, gate: gateOf, restic: { ...given.restic, check, snapshots } });
    });

    it('enqueueCheck gives the runId of a waiting or running check of the same target', async () => {
      const first = targets.list()[0]!;
      const second = targets.add({ name: 'Zweite', kind: 'local', location: path.join(tmp, 'zweite'), repoId: 'b'.repeat(64) });
      const { runId: a } = queue.enqueueCheck(first.id);
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      expect(runs.get(a)).toMatchObject({ kind: 'check', trigger: 'manual', scope: { kind: 'target', targetId: first.id } });
      // The same target, while its check works: the same run.
      expect(queue.enqueueCheck(first.id)).toEqual({ runId: a });
      // Another target: a run of its own, which waits; asked again, the same.
      const { runId: b } = queue.enqueueCheck(second.id);
      expect(b).not.toBe(a);
      expect(queue.enqueueCheck(second.id)).toEqual({ runId: b });
      expect(runs.get(b)!.startedAt).toBeNull();
      // A check asks no run for room, and is never found for a backup's scope.
      expect(checkSignals[0]!.aborted).toBe(false);
      expect(queue.has({ kind: 'target', targetId: first.id })).toBe(false);
      holdCheck = false;
      releaseCheck();
      await queue.idle();
      expect(runs.get(a)!.result).toBe('ok');
      expect(runs.get(b)!.result).toBe('ok');
      expect(runs.get(a)!.steps.map((s) => s.code)).toEqual(['checked']);
      // Ended: asked again, a new run.
      const { runId: c } = queue.enqueueCheck(first.id);
      expect([a, b]).not.toContain(c);
      await queue.idle();
    });

    it('a check run of the target has no areas and is never the same as a backup run', async () => {
      const target = targets.list()[0]!;
      folder('Dokumente');
      const backups = [
        queue.enqueue('schedule', { kind: 'target', targetId: target.id, areas: ['docker'] }),
        queue.enqueue('schedule', { kind: 'target', targetId: target.id }),
      ];
      const { runId } = queue.enqueueCheck(target.id);
      expect(backups).not.toContain(runId);
      // Stored without areas, as a check always is.
      expect(runs.get(runId)!.scope).toEqual({ kind: 'target', targetId: target.id });
      expect(JSON.stringify(runs.get(runId)!.scope)).toBe(`{"kind":"target","targetId":"${target.id}"}`);
      // Neither way round: a backup of any set is not answered with the check, nor a check with a backup.
      expect(queue.enqueue('schedule', { kind: 'target', targetId: target.id, areas: ['docker'] })).toBe(backups[0]);
      expect(queue.enqueue('schedule', { kind: 'target', targetId: target.id })).toBe(backups[1]);
      expect(queue.enqueueCheck(target.id)).toEqual({ runId });
      holdCheck = false;
      releaseCheck();
      await queue.idle();
      expect(runs.get(runId)).toMatchObject({ kind: 'check', result: 'ok' });
    });

    it('askRoom aborts a running check part by yield, but not for browsing', async () => {
      const target = targets.list()[0]!;
      const dir = folder('Dokumente');
      const { runId: checkRun } = queue.enqueueCheck(target.id);
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      // Browsing, searching and downloading read through the gate: it stays open, the part goes on.
      const lease = await gateOf.enter(target.id);
      expect(lease.signal.aborted).toBe(false);
      expect(gateOf.closed(target.id)).toBe(false);
      lease.leave();
      expect(checkSignals[0]!.aborted).toBe(false);
      // A backup asks for room: the part ends by yield, the run ends with check_paused, then the backup begins (and,
      // a run in the house, goes on with the open round).
      holdCheck = false;
      const backupRun = queue.enqueue('manual', { kind: 'item', itemId: dir.id });
      expect(checkSignals[0]!.aborted).toBe(true);
      expect(checkSignals[0]!.reason).toBe(ABORT_BY_YIELD);
      await queue.idle();
      expect(runs.get(checkRun)).toMatchObject({ result: 'ok' });
      expect(runs.get(checkRun)!.steps.map((s) => [s.code, s.data])).toEqual([
        ['check_paused', { targetName: 'Platte', partsDone: 0, parts: 5 }],
      ]);
      expect(runs.get(backupRun)!.result).toBe('ok');
      expect(requests).toHaveLength(1);
      expect(runs.get(backupRun)!.steps.map((s) => s.code)).toEqual(['backup_started', 'backup_done', 'checked']);
      expect(targets.check(target.id)).toMatchObject({ roundStartedAt: null, lastCompleteAt: START, result: 'ok' });
      // No run `uploads` follows a check that made room.
      expect(runs.list(10).filter((run) => run.scope.kind === 'uploads')).toEqual([]);
    });

    it('exclusive work waits for a check part to make room, and begins before what waits', async () => {
      const target = targets.list()[0]!;
      const { runId: checkRun } = queue.enqueueCheck(target.id);
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      // A2 Minor 1: a check makes room, no upload; asking has no effect.
      expect(queue.exclusiveState()).toBe('after_check');
      expect(queue.exclusiveState()).toBe('after_check');
      expect(checkSignals[0]!.aborted).toBe(false);
      const work = queue.exclusive(async () => runs.get(checkRun)!.result);
      expect(work).not.toBeNull();
      expect(checkSignals[0]!.reason).toBe(ABORT_BY_YIELD);
      // The work begins once the check run has ended.
      expect(await work).toBe('ok');
      expect(runs.get(checkRun)!.steps.map((s) => s.code)).toEqual(['check_paused']);
    });

    it('rejects with a YieldTimeoutError by a check when the check run does not end within yieldWaitMs', async () => {
      const target = targets.list()[0]!;
      // restic does not hear the abort: the run ends only once released.
      let release!: () => void;
      check.mockImplementationOnce((_repo, _request, signal) => {
        checkSignals.push(signal!);
        return new Promise((resolve) => {
          release = () => resolve({ ok: true });
        });
      });
      const { runId: checkRun } = queue.enqueueCheck(target.id);
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const work = vi.fn(async () => 'fertig');
      const asked = queue.exclusive(work);
      expect(asked).not.toBeNull();
      let outcome: unknown = 'pending';
      asked!.then((value) => {
        outcome = value;
      }, (err: unknown) => {
        outcome = err;
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(outcome).toBeInstanceOf(YieldTimeoutError);
      expect((outcome as YieldTimeoutError).by).toBe('check');
      vi.useRealTimers();
      release();
      await queue.idle();
      expect(runs.get(checkRun)!.result).not.toBeNull();
      expect(work).not.toHaveBeenCalled();
    });

    it('a part that begins while a job waits makes room at once', async () => {
      const target = targets.list()[0]!;
      const dir = folder('Dokumente');
      // The check run's turn comes after a backup; another backup is queued behind it meanwhile.
      const held = gate();
      backup.mockImplementationOnce(held.impl);
      const first = queue.enqueue('manual', { kind: 'item', itemId: dir.id });
      await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));
      const { runId: checkRun } = queue.enqueueCheck(target.id);
      const second = queue.enqueue('manual', all);
      holdCheck = false;
      held.open();
      await queue.idle();
      expect(runs.get(first)!.result).toBe('ok');
      expect(runs.get(checkRun)!.steps.map((s) => s.code)).toEqual(['check_paused']);
      // The round it began stays open; the next fitting run (in the house: the next) goes on with it.
      expect(runs.get(second)!.result).toBe('ok');
      expect(runs.get(second)!.steps.map((s) => s.code)).toEqual(['backup_started', 'backup_done', 'checked']);
      // Five parts, all in that run: the paused part never called restic, the job behind it came first.
      expect(check).toHaveBeenCalledTimes(5);
      expect(targets.check(target.id)).toMatchObject({ result: 'ok', roundStartedAt: null, nextGroup: 5 });
    });
  });

  describe('the gate of a target', () => {
    it('closes the gate around exclusive work and around a clean-up in a run', async () => {
      const gate = new ReadGate({ drainMs: 10, waitMs: 10, abortWaitMs: 10, readsPerTarget: () => 4 });
      const record: string[] = [];
      const close = gate.close.bind(gate);
      const open = gate.open.bind(gate);
      vi.spyOn(gate, 'close').mockImplementation(async (id) => {
        record.push(`close ${id}`);
        await close(id);
        record.push(`done ${id}`);
      });
      vi.spyOn(gate, 'open').mockImplementation((id) => {
        record.push(`open ${id}`);
        open(id);
      });
      const target = targets.list()[0]!;
      const given = deps();
      const prune = vi.fn<ResticClient['prune']>(async () => {
        record.push(`prune ${gate.closed(target.id)}`);
        return { freedBytes: 0 };
      });
      // As many states as the app expects: the clean-up goes on to prune.
      const snapshots = vi.fn<ResticClient['snapshots']>(async () => Array.from(
        { length: targets.get(target.id)!.expectedStates ?? 0 },
        (_, i) => ({ id: String(i).padStart(64, '0'), time: START, tags: [], paths: ['/x'], host: 'homeserver', summary: null }),
      ));
      backup.mockImplementation(async (_repo, request) => {
        requests.push(request);
        record.push(`backup ${gate.closed(target.id)}`);
        return outcome();
      });
      await queue.stop();
      queue = new RunQueue({ ...given, gate, restic: { ...given.restic, prune, snapshots } });

      // Exclusive work with a target: closed while it works, open after.
      const first = queue.exclusive(async () => {
        record.push(`work ${gate.closed('t1')} ${gate.closed('t2')}`);
        return 1;
      }, { targetIds: ['t1'] });
      expect(await first).toBe(1);
      expect(record).toEqual(['close t1', 'done t1', 'work true false', 'open t1']);
      expect(gate.closed('t1')).toBe(false);

      // A read at work is ended before the work begins; work that fails opens the gate all the same. Both gates close at
      // once: t2 is closed (and done) while t1 still waits for its read.
      record.length = 0;
      const lease = await gate.enter('t1');
      lease.signal.addEventListener('abort', () => lease.leave(), { once: true });
      const failing = queue.exclusive(async () => {
        record.push(`work ${lease.signal.aborted} ${gate.closed('t1')} ${gate.closed('t2')}`);
        throw new Error('kaputt');
      }, { targetIds: ['t1', 't2'] });
      await expect(failing).rejects.toThrow('kaputt');
      expect(record).toEqual(['close t1', 'close t2', 'done t2', 'done t1', 'work true true true', 'open t1', 'open t2']);
      expect([gate.closed('t1'), gate.closed('t2')]).toEqual([false, false]);

      // As a function: read as the work begins (here at once; after a wait for room see the test of S5 above).
      record.length = 0;
      const late = queue.exclusive(async () => `work ${gate.closed('t1')} ${gate.closed('t3')}`, { targetIds: () => ['t1', 't3'] });
      expect(await late).toBe('work true true');
      expect(record).toEqual(['close t1', 'close t3', 'done t1', 'done t3', 'open t1', 'open t3']);

      // Without targetIds nothing is closed (Stände löschen closes its own).
      record.length = 0;
      expect(await queue.exclusive(async () => gate.closed('t1'))).toBe(false);
      expect(record).toEqual([]);

      // In a run: closed while it cleans up, open while it backs up and after.
      db.prepare('update targets set last_pruned_at = null where id = ?').run(target.id);
      folder('Dokumente');
      queue.enqueue('manual', all);
      await queue.idle();
      expect(record).toEqual(['backup false', `close ${target.id}`, `done ${target.id}`, 'prune true', `open ${target.id}`]);
      expect(gate.closed(target.id)).toBe(false);
    });
  });
});
