import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { LiveRun, RunResult, RunScope, RunStep, ServerEvent } from '../api-types.ts';
import { testLimits } from '../limits.ts';
import { localDay } from '../overview/days.ts';
import {
  ResticError, type BackupOutcome, type DirListing, type RepoAccess, type ResticClient, type SnapshotInfo,
} from '../restic/client.ts';
import { restorePlaces } from '../restore/destination.ts';
import type { BackupProgress } from '../restic/parse.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { ProtectedDayStore } from '../store/protected-days.ts';
import { RunStore } from '../store/runs.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { RunQueue } from './queue.ts';
import { runRestore } from './restore-run.ts';
import { ABORT_BY_STOP, pairData, runBackup, runCheck, type RunnerDeps } from './runner.ts';

// Etappe 11 (T7.3, T7.5): what a backup run writes into protected_days at its end, and which target and kind its live
// state names. The real stores, restic as stand-ins.

const START = '2026-12-01T10:00:00.000Z';
/** Long enough ago that a check is due (30 days minus 12 hours). */
const LONG_AGO = '2026-10-01T00:00:00.000Z';

const outcome = (patch: Partial<BackupOutcome> = {}): BackupOutcome => ({
  snapshotId: 'snap-1', newBytes: 1024, totalBytes: 4096, files: 12, durationSeconds: 3, unreadable: [], complete: true, ...patch,
});
const cancelledError = (): ResticError => new ResticError('backup', 'cancelled', null, '');

describe('protected_days and the live state of a run (Etappe 11)', () => {
  let tmp: string;
  let shares: string;
  let configDir: string;
  let db: DatabaseSync;
  let t: Date;
  let items: ItemStore;
  let areas: LegacyAreaStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let days: ProtectedDayStore;
  let hub: RunEvents;
  let events: ServerEvent[];
  let lines: string[];
  let target: Target;
  let controller: AbortController;
  let stopController: AbortController;
  let backup: Mock<ResticClient['backup']>;
  let runId: string;
  let savedZone: string | undefined;

  const now = (): Date => t;
  const steps = (id: string): RunStep[] => runs.get(id)!.steps;
  const liveRuns = (): LiveRun[] => events.flatMap((e) => (e.type === 'run' && e.run !== null ? [e.run] : []));
  const rows = () => db.prepare('select day, bytes, at from protected_days order by day').all();

  function folder(name: string): Item {
    const dir = path.join(shares, name);
    fs.mkdirSync(dir, { recursive: true });
    return items.addFolder(dir, []);
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: {
        access: (where) => ({ location: where.location, passwordFile: path.join(configDir, 'pw') }),
        check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: 1000, totalBytes: 2000 })),
      },
      restic: {
        backup,
        unlock: vi.fn<ResticClient['unlock']>(async () => {}),
        usedBytes: vi.fn<ResticClient['usedBytes']>(async () => 5000),
        forget: vi.fn<ResticClient['forget']>(async () => ({ removed: 0, kept: 1 })),
        prune: vi.fn<ResticClient['prune']>(async () => ({ freedBytes: 10 })),
        snapshots: vi.fn<ResticClient['snapshots']>(async (repo): Promise<SnapshotInfo[]> => Array.from(
          { length: targets.list().find((where) => where.location === repo.location)?.expectedStates ?? 0 },
          (_, i) => ({ id: String(i).padStart(64, '0'), time: START, tags: [], paths: ['/x'], host: 'homeserver', summary: null }),
        )),
        check: vi.fn<ResticClient['check']>(async () => ({ ok: true })),
      },
      serverName: 'homeserver', configDir, sharesRoot: shares, events: hub, now,
      log: (line) => lines.push(line),
      limits: testLimits({ checkPartMs: () => 60_000 }),
      protectedDays: days,
      ...patch,
    };
  }

  function run(scope: RunScope = { kind: 'all' }, patch: Partial<RunnerDeps> = {}): Promise<RunResult> {
    runId = runs.add('manual', scope);
    return runBackup(deps(patch), runId, { scope, trigger: 'manual' }, controller.signal, stopController.signal);
  }

  beforeEach(() => {
    savedZone = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-days-')));
    shares = path.join(tmp, 'mnt', 'user');
    fs.mkdirSync(shares, { recursive: true });
    configDir = path.join(tmp, 'config');
    db = openDatabase(configDir);
    t = new Date(START);
    items = new ItemStore(db, now);
    areas = new LegacyAreaStore(db);
    targets = new TargetStore(db, now);
    pairs = new PairStore(db);
    runs = new RunStore(db, now);
    days = new ProtectedDayStore(db);
    hub = new RunEvents();
    events = [];
    hub.on((e) => events.push(e));
    lines = [];
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    targets.setLastPrunedAt(target.id, START);
    target = targets.get(target.id)!;
    areas.setTargets('folders', [target.id]);
    controller = new AbortController();
    stopController = new AbortController();
    backup = vi.fn<ResticClient['backup']>(async () => outcome());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  });

  it('end() writes the protected sum of today after each result: ok, warning, error, cancelled, interrupted', async () => {
    const docs = folder('Dokumente');
    // Switched on, not in the run: its size counts all the same; a switched-off one does not.
    const fotos = folder('Fotos');
    items.setSourceState(fotos.id, { lastSizeBytes: 7_000 });
    const off = folder('Aus');
    items.setSourceState(off.id, { lastSizeBytes: 1_000_000 });
    items.update(off.id, { enabled: false });
    const record = vi.spyOn(days, 'record');
    const finishedWhenWritten: (RunResult | null)[] = [];
    record.mockImplementation(function (this: ProtectedDayStore, day, bytes, at) {
      finishedWhenWritten.push(runs.get(runId)!.result);
      ProtectedDayStore.prototype.record.call(this, day, bytes, at);
    });
    const ends: [RunResult, () => void][] = [
      ['ok', () => {}],
      ['warning', () => backup.mockResolvedValueOnce(outcome({ complete: false }))],
      ['error', () => backup.mockRejectedValueOnce(new ResticError('backup', 'other', 1, ''))],
      ['cancelled', () => backup.mockImplementationOnce(async () => { controller.abort(); throw cancelledError(); })],
      ['interrupted', () => backup.mockImplementationOnce(async () => { controller.abort(ABORT_BY_STOP); throw cancelledError(); })],
    ];
    for (const [index, [result, arrange]] of ends.entries()) {
      controller = new AbortController();
      // Each run one hour later, the last one after midnight in Berlin: the day of the server's zone counts.
      t = new Date(Date.parse(START) + index * 3_600_000 + (index === 4 ? 13 * 3_600_000 : 0));
      arrange();
      expect(await run({ kind: 'item', itemId: docs.id })).toBe(result);
      expect(record).toHaveBeenCalledTimes(index + 1);
      expect(record.mock.calls[index]).toEqual([localDay(t), items.protectedSum(), t.toISOString()]);
      expect(items.protectedSum()).toBeGreaterThanOrEqual(7_000);
      expect(items.protectedSum()).toBeLessThan(1_000_000);
    }
    // Always after the run's result was stored.
    expect(finishedWhenWritten).toEqual(['ok', 'warning', 'error', 'cancelled', 'interrupted']);
    // The last value of a day wins: one row for 1.12., one for 2.12. (00:00 in Berlin is 23:00 UTC).
    expect((rows() as { day: string }[]).map((row) => row.day)).toEqual(['2026-12-01', '2026-12-02']);
    expect(rows()[0]).toMatchObject({ at: new Date(Date.parse(START) + 3 * 3_600_000).toISOString() });
    expect(lines).toEqual([]);
  });

  it('a failing write of protected_days is only logged; the run still ends', async () => {
    const docs = folder('Dokumente');
    for (const failing of [
      { record: () => { throw new Error(`disk I/O error at ${docs.ref}`); } },
      null,
    ]) {
      events = [];
      lines = [];
      const sum = vi.spyOn(items, 'protectedSum');
      if (failing === null) sum.mockImplementationOnce(() => { throw new TypeError(`Dokumente ${docs.ref}`); });
      expect(await run({ kind: 'all' }, failing === null ? {} : { protectedDays: failing })).toBe('ok');
      expect(runs.get(runId)).toMatchObject({ result: 'ok', finishedAt: START });
      // The end is announced as always.
      expect(events.at(-4)).toEqual({ type: 'run', run: null });
      expect(lines).toEqual([`Lauf ${runId}: gesicherte Menge des Tages nicht gespeichert: ${failing === null ? 'TypeError' : 'Error'}`]);
      for (const line of lines) {
        expect(line).not.toContain(docs.ref);
        expect(line).not.toContain('Dokumente');
      }
      sum.mockRestore();
    }
    expect(rows()).toEqual([]);
  });

  it('a run cancelled before it started (queue.endUnstarted) writes nothing', async () => {
    folder('Dokumente');
    const docs2 = folder('Fotos');
    const record = vi.spyOn(days, 'record');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const working = new Promise<void>((resolve) => { started = resolve; });
    backup.mockImplementationOnce(async () => {
      started();
      await held;
      return outcome();
    });
    const queue = new RunQueue(deps());
    const first = queue.enqueue('manual', { kind: 'all' });
    await working;
    const waiting = queue.enqueue('manual', { kind: 'item', itemId: docs2.id });
    expect(waiting).not.toBe(first);
    expect(queue.cancel(waiting)).toBe(true);
    expect(runs.get(waiting)).toMatchObject({ result: 'cancelled', startedAt: null });
    expect(record).not.toHaveBeenCalled();
    // A waiting run the stop ends is not written either.
    release();
    await queue.idle();
    expect(record).toHaveBeenCalledTimes(1);
    const third = queue.enqueue('manual', { kind: 'item', itemId: docs2.id });
    const fourth = queue.enqueue('manual', { kind: 'all' });
    await queue.stop();
    expect(runs.get(fourth)).toMatchObject({ result: 'interrupted', startedAt: null });
    expect(runs.get(third)!.result).not.toBeNull();
    // Only the two runs that began wrote.
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('the live state of a backup names targetId and area; a restore, a clean-up and a check name neither', async () => {
    folder('Dokumente');
    // A clean-up and a check are due at the target: the run announces both, after the backup.
    db.prepare('update targets set last_pruned_at = null where id = ?').run(target.id);
    targets.setCheckPercent(target.id, 1);
    db.prepare('update target_checks set created_at = ? where target_id = ?').run(LONG_AGO, target.id);
    let progressed = false;
    backup.mockImplementationOnce(async (_repo, _request, onProgress) => {
      onProgress?.({ percent: 0.5, bytesDone: 1, totalBytes: 2, filesDone: 1, totalFiles: 2 } as BackupProgress);
      progressed = true;
      return outcome();
    });
    expect(await run()).toBe('ok');
    expect(progressed).toBe(true);
    const live = liveRuns();
    const ofPair = live.filter((one) => one.itemName !== null);
    expect(ofPair.length).toBeGreaterThan(0);
    for (const one of ofPair) expect(one).toMatchObject({ itemName: 'Dokumente', targetName: 'Lokale Platte', targetId: target.id, area: 'folders' });
    const cleanUp = live.filter((one) => one.cleanUpTarget !== undefined);
    const checking = live.filter((one) => one.checkTarget !== undefined);
    expect(cleanUp.length).toBeGreaterThan(0);
    expect(checking.length).toBeGreaterThan(0);
    for (const one of [...cleanUp, ...checking]) {
      expect(one).not.toHaveProperty('targetId');
      expect(one).not.toHaveProperty('area');
    }

    // „Jetzt prüfen".
    events = [];
    targets.setCheckPercent(target.id, 1);
    const byHand = runs.add('manual', { kind: 'target', targetId: target.id }, 'check');
    await runCheck(deps(), byHand, target.id, controller.signal, stopController.signal);
    expect(liveRuns().length).toBeGreaterThan(0);
    for (const one of liveRuns()) {
      expect(one).not.toHaveProperty('targetId');
      expect(one).not.toHaveProperty('area');
    }

    // A restore of the folder.
    events = [];
    const docs = path.join(shares, 'Dokumente');
    const id = 'f'.repeat(64);
    let at = 0;
    const restoreId = runs.add('manual', { kind: 'item', itemId: 'i1' }, 'restore');
    const restored = await runRestore({
      targets, runs, events: hub, targetService: deps().targetService,
      restic: {
        restore: vi.fn<ResticClient['restore']>(async (_repo, _id, _root, _includes, _target, _mode, opts) => {
          for (const doneBytes of [0, 50, 100]) {
            at += 1500;
            opts.onProgress?.({ percent: doneBytes / 100, doneBytes, totalBytes: 100, filesDone: 0, totalFiles: 1 });
          }
          return { restored: 2, kept: 1, bytes: 10, failed: [], failedCount: 0 };
        }),
        restorePreview: vi.fn<ResticClient['restorePreview']>(async () => ({ restored: 0, updated: 0, unchanged: 0 })),
        listDir: vi.fn<ResticClient['listDir']>(async (): Promise<DirListing> => ({ found: true, entries: [], truncated: false })),
        walkTree: vi.fn<ResticClient['walkTree']>(async () => ({ stopped: false })),
      },
      places: restorePlaces({ sharesRoot: shares, dataRoot: path.join(tmp, 'mnt'), refuse: false }),
      now: () => new Date(Date.parse(START) + at),
    }, restoreId, {
      targetId: target.id, itemId: 'i1', itemName: 'Dokumente', stateId: id, stateTime: START, treeRoot: '/mnt/user/Dokumente', paths: [],
      to: { kind: 'original', place: docs, replace: false, shown: null },
    }, controller.signal, stopController.signal);
    expect(restored).toBe('ok');
    const restoring = liveRuns();
    expect(restoring.length).toBeGreaterThan(0);
    for (const one of restoring) {
      expect(one.restore).toMatchObject({ itemName: 'Dokumente', targetName: 'Lokale Platte' });
      expect(one).not.toHaveProperty('targetId');
      expect(one).not.toHaveProperty('area');
    }
  });

  it('pairData and the data of backup_started do not change', async () => {
    const docs = folder('Dokumente');
    expect(pairData(target)).toEqual({ targetName: 'Lokale Platte' });
    expect(pairData({ name: 'Storage Box', uploadLimitMbit: 20 })).toEqual({ targetName: 'Storage Box', uploadLimitMbit: 20 });
    expect(await run()).toBe('ok');
    const started = steps(runId).filter((step) => step.code === 'backup_started');
    expect(started).toEqual([expect.objectContaining({ itemName: 'Dokumente', data: { targetName: 'Lokale Platte' } })]);
    // No step of the run carries the new fields.
    for (const step of steps(runId)) {
      expect(step.data).not.toHaveProperty('targetId');
      expect(step.data).not.toHaveProperty('area');
    }
    expect(pairs.get(docs.id, target.id)).toMatchObject({ lastResult: 'ok' });
  });
});
