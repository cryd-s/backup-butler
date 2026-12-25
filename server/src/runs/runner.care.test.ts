import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { LiveRun, RunScope, RunStep, RunTrigger, ServerEvent } from '../api-types.ts';
import type { AppSettingsOutcome, AppSettingsSaver } from '../app-settings/types.ts';
import { testLimits } from '../limits.ts';
import { ResticError, type BackupOutcome, type RepoAccess, type ResticClient, type SnapshotInfo } from '../restic/client.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { RunQueue } from './queue.ts';
import { runBackup, runCheck, type RunnerDeps } from './runner.ts';

// Etappe 7, task 5: the end of a target in a run (Design 2.3, 4.4, 6) — thinning, cleaning up, checking, measuring and
// saving the settings follow each other there, and nothing of the check or the saving may spoil a backup or hold up a
// job. The real stores, restic as stand-ins; the queue is the real one where a job asks for room.

const START = '2026-12-01T10:00:00.000Z';
/** Long enough ago that a check is due (30 days minus 12 hours). */
const LONG_AGO = '2026-10-01T00:00:00.000Z';

const outcome = (): BackupOutcome => ({
  snapshotId: 'snap-1', newBytes: 1024, totalBytes: 4096, files: 12, durationSeconds: 3, unreadable: [], complete: true,
});

describe('the end of a target in a run (Etappe 7)', () => {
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
  let hub: RunEvents;
  let events: ServerEvent[];
  let target: Target;
  let controller: AbortController;
  let stopController: AbortController;
  /** Every call at a target, in order: `<call> <target name>`. */
  let calls: string[];
  let backup: Mock<ResticClient['backup']>;
  let check: Mock<ResticClient['check']>;
  let usedBytes: Mock<ResticClient['usedBytes']>;
  let forget: Mock<ResticClient['forget']>;
  let prune: Mock<ResticClient['prune']>;
  let snapshots: Mock<ResticClient['snapshots']>;
  let save: Mock<AppSettingsSaver['save']>;
  let runId: string;

  const now = (): Date => t;
  const nameAt = (repo: RepoAccess): string => targets.list().find((where) => where.location === repo.location)?.name ?? '?';
  const steps = (id: string): RunStep[] => runs.get(id)!.steps;
  const codes = (id: string): string[] => steps(id).map((s) => s.code);
  const liveRuns = (): LiveRun[] => events.flatMap((e) => (e.type === 'run' && e.run !== null ? [e.run] : []));

  function folder(name: string): Item {
    const dir = path.join(shares, name);
    fs.mkdirSync(dir, { recursive: true });
    return items.addFolder(dir, []);
  }

  /** No clean-up yet at the target with this id: one is due. */
  function neverPruned(id: string): void {
    db.prepare('update targets set last_pruned_at = null where id = ?').run(id);
  }

  /** The check of `where` is due: its row was made long ago. */
  function due(where: Target): void {
    db.prepare('update target_checks set created_at = ? where target_id = ?').run(LONG_AGO, where.id);
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: {
        access: (where) => ({ location: where.location, passwordFile: path.join(configDir, 'pw') }),
        check: vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: 1000, totalBytes: 2000 })),
      },
      restic: { backup, unlock: vi.fn<ResticClient['unlock']>(async () => {}), usedBytes, forget, prune, snapshots, check },
      serverName: 'homeserver', configDir, sharesRoot: shares, events: hub, now,
      appSettings: { save },
      limits: testLimits({ checkPartMs: () => 60_000 }),
      ...patch,
    };
  }

  function run(scope: RunScope = { kind: 'all' }, patch: Partial<RunnerDeps> = {}, trigger: RunTrigger = 'manual') {
    runId = runs.add(trigger, scope);
    return runBackup(deps(patch), runId, { scope, trigger }, controller.signal, stopController.signal);
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-care-'));
    shares = path.join(tmp, 'shares');
    fs.mkdirSync(shares);
    configDir = path.join(tmp, 'config');
    db = openDatabase(configDir);
    t = new Date(START);
    items = new ItemStore(db, now);
    areas = new LegacyAreaStore(db);
    targets = new TargetStore(db, now);
    pairs = new PairStore(db);
    runs = new RunStore(db, now);
    hub = new RunEvents();
    events = [];
    hub.on((e) => events.push(e));
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    targets.setLastPrunedAt(target.id, START);
    target = targets.get(target.id)!;
    areas.setTargets('folders', [target.id]);
    controller = new AbortController();
    stopController = new AbortController();
    calls = [];
    backup = vi.fn<ResticClient['backup']>(async (repo) => {
      calls.push(`backup ${nameAt(repo)}`);
      return outcome();
    });
    check = vi.fn<ResticClient['check']>(async (repo, request) => {
      calls.push(`check ${nameAt(repo)} ${request.subset}`);
      return { ok: true };
    });
    usedBytes = vi.fn<ResticClient['usedBytes']>(async (repo) => {
      calls.push(`measure ${nameAt(repo)}`);
      return 5000;
    });
    forget = vi.fn<ResticClient['forget']>(async (repo) => {
      calls.push(`forget ${nameAt(repo)}`);
      return { removed: 0, kept: 1 };
    });
    prune = vi.fn<ResticClient['prune']>(async (repo) => {
      calls.push(`prune ${nameAt(repo)}`);
      return { freedBytes: 10 };
    });
    // As many states as the app expects at that target.
    snapshots = vi.fn<ResticClient['snapshots']>(async (repo): Promise<SnapshotInfo[]> => Array.from(
      { length: targets.list().find((where) => where.location === repo.location)?.expectedStates ?? 0 },
      (_, i) => ({ id: String(i).padStart(64, '0'), time: START, tags: [], paths: ['/x'], host: 'homeserver', summary: null }),
    ));
    save = vi.fn<AppSettingsSaver['save']>(async (where, at) => {
      calls.push(`save ${where.name}`);
      return { kind: 'saved', savedAt: at.toISOString(), removed: 0 };
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('finishTarget saves settings after thinning, cleaning up, checking and measuring', async () => {
    folder('Dokumente');
    neverPruned(target.id);
    targets.setCheckPercent(target.id, 1);
    due(target);
    expect(await run()).toBe('ok');
    expect(calls).toEqual([
      'backup Lokale Platte', 'forget Lokale Platte', 'prune Lokale Platte', 'check Lokale Platte 1', 'measure Lokale Platte',
      'save Lokale Platte',
    ]);
    expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'pruned', 'checked', 'app_settings_saved']);
    expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'info', data: { targetName: 'Lokale Platte' } });
    // The saver gets the target as stored now, the run's clock and its signal.
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: target.id }), t, controller.signal);
  });

  describe('the trial restore (Etappe 21)', () => {
    let settings: SettingsStore;
    let restore: Mock<ResticClient['restore']>;
    const tryable = (): Partial<RunnerDeps> => {
      const base = deps();
      return {
        trials: settings,
        restic: {
          ...base.restic, restore,
          walkState: vi.fn<ResticClient['walkState']>(async (_repo, _id, onNode) => {
            onNode({ path: '/mnt/a.txt', name: 'a.txt', type: 'file', size: 3, mtime: START });
            return { stopped: false };
          }),
        },
      };
    };

    beforeEach(() => {
      settings = new SettingsStore(db);
      const item = folder('Dokumente');
      snapshots.mockImplementation(async () => [
        { id: 'a'.repeat(64), time: START, tags: ['kind-folder', `item-${item.id}`], paths: ['/x'], host: 'homeserver', summary: null },
      ]);
      restore = vi.fn<ResticClient['restore']>(async (_repo, _id, _root, _files, to) => {
        calls.push('restore');
        fs.mkdirSync(path.join(to, 'mnt'), { recursive: true });
        fs.writeFileSync(path.join(to, 'mnt', 'a.txt'), 'abc');
        return { restored: 1, kept: 0, bytes: 3, failed: [], failedCount: 0 };
      });
    });

    it('comes by its own time, also when no check is due, and then not again', async () => {
      expect(await run({ kind: 'all' }, tryable())).toBe('ok');
      expect(calls).not.toContain('restore');
      due(target);
      targets.beginCheckRound(target.id, START);
      targets.checkCompleted(target.id, START);
      expect(await run({ kind: 'all' }, tryable())).toBe('ok');
      expect(codes(runId)).toContain('trial_restored');
      expect(codes(runId)).not.toContain('checked');
      expect(liveRuns().some((live) => live.checkTarget?.trial === true)).toBe(true);
      expect(fs.existsSync(path.join(configDir, 'cache', 'trial'))).toBe(false);
      calls = [];
      expect(await run({ kind: 'all' }, tryable())).toBe('ok');
      expect(calls).not.toContain('restore');
    });

    it('files that do not come back make the run fail and leave the pairs as they were', async () => {
      due(target);
      restore.mockImplementation(async () => ({ restored: 0, kept: 0, bytes: 0, failed: ['/mnt/a.txt'], failedCount: 1 }));
      expect(await run({ kind: 'all' }, tryable())).toBe('error');
      expect(steps(runId).find((s) => s.code === 'trial_failed')).toMatchObject({ level: 'error', data: { targetName: 'Lokale Platte', item: 'Dokumente' } });
      expect(restore).toHaveBeenCalledTimes(2);
      expect(pairs.ofItem(items.list()[0]!.id)[0]).toMatchObject({ lastResult: 'ok' });
    });

    it('„Jetzt prüfen" tries the way back every time, after a check in order', async () => {
      const id = runs.add('manual', { kind: 'target', targetId: target.id }, 'check');
      expect(await runCheck(deps(tryable()), id, target.id, controller.signal)).toBe('ok');
      expect(codes(id)).toEqual(['checked', 'trial_restored']);
      check.mockResolvedValue({ ok: false, summary: { numErrors: 1, brokenPacks: ['x'], suggestRepairIndex: false } } as Awaited<ReturnType<ResticClient['check']>>);
      const bad = runs.add('manual', { kind: 'target', targetId: target.id }, 'check');
      expect(await runCheck(deps(tryable()), bad, target.id, controller.signal)).toBe('error');
      expect(codes(bad)).toEqual(['check_damaged']);
    });
  });

  it('the run tells the browsers after each save of the settings, whatever its outcome', async () => {
    folder('Dokumente');
    for (const result of [
      { kind: 'saved', savedAt: START, removed: 0 }, { kind: 'failed', reason: 'locked', limitMs: null }, { kind: 'taken_over', at: START },
    ] as AppSettingsOutcome[]) {
      events = [];
      let marked = -1;
      save.mockImplementationOnce(async () => {
        marked = events.length;
        return result;
      });
      await run();
      // Right after the save, before the run's end: the target's card changed.
      expect(marked).toBeGreaterThan(-1);
      expect(events[marked]).toEqual({ type: 'changed', what: 'targets' });
    }
  });

  it('a failing settings save, a failing check part and a check that times out leave the pairs of the run as they were', async () => {
    const dir = folder('Dokumente');
    const box = targets.add({ name: 'Zweite Platte', kind: 'local', location: path.join(tmp, 'zweite'), repoId: 'b'.repeat(64) });
    const third = targets.add({ name: 'Dritte Platte', kind: 'local', location: path.join(tmp, 'dritte'), repoId: 'c'.repeat(64) });
    for (const where of [box, third]) targets.setLastPrunedAt(where.id, START);
    areas.setTargets('folders', [target.id, box.id, third.id]);
    for (const where of [target, box, third]) {
      targets.setCheckPercent(where.id, 1);
      due(where);
    }
    save.mockImplementation(async (where, at) => (where.id === target.id
      ? { kind: 'failed', reason: 'timed_out', limitMs: 120_000 }
      : { kind: 'saved', savedAt: at.toISOString(), removed: 0 }));
    check.mockImplementation(async (repo) => {
      const name = nameAt(repo);
      if (name === 'Zweite Platte') throw new ResticError('check', 'locked', 11, '');
      if (name === 'Dritte Platte') throw new ResticError('check', 'timed_out', null, '', 60_000);
      return { ok: true };
    });
    expect(await run()).toBe('warning');
    expect(steps(runId).filter((s) => s.level !== 'info').map((s) => [s.code, s.data])).toEqual([
      ['app_settings_failed', { targetName: 'Lokale Platte', reason: 'timed_out', limitSeconds: 120 }],
      ['check_incomplete', { targetName: 'Zweite Platte', reason: 'locked' }],
      ['check_incomplete', { targetName: 'Dritte Platte', reason: 'timed_out', limitSeconds: 60 }],
    ]);
    for (const where of [target, box, third]) {
      expect(pairs.get(dir.id, where.id)).toMatchObject({ lastResult: 'ok', lastSuccessAt: START });
    }
    // The rounds stay open where they were.
    expect(targets.check(box.id)).toMatchObject({ roundStartedAt: START, partsDone: 0, result: null });
  });

  it('a damaged check makes the run end as error with its backups saved', async () => {
    const dir = folder('Dokumente');
    targets.setCheckPercent(target.id, 1);
    due(target);
    check.mockResolvedValue({ ok: false, summary: { numErrors: 3, brokenPacks: ['b'.repeat(64)], suggestRepairIndex: true, suggestPrune: false } });
    expect(await run()).toBe('error');
    expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'check_damaged', 'app_settings_saved']);
    expect(pairs.get(dir.id, target.id)).toMatchObject({ lastResult: 'ok', lastSuccessAt: START });
    expect(targets.check(target.id)).toMatchObject({ result: 'damaged', damage: { errors: 3, brokenPacks: 1, repairIndex: true } });
    // Design 4.11: the next runs clean up nowhere there, and say so; they do not check it again either (review A2,
    // Important 3), so the run itself ends well.
    neverPruned(target.id);
    check.mockClear();
    check.mockResolvedValue({ ok: true });
    for (let i = 0; i < 2; i += 1) {
      expect(await run()).toBe('ok');
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'prune_held_damaged', 'app_settings_saved']);
    }
    expect(check).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
    // „Jetzt prüfen" (here ok) lifts it for the run after.
    const byHand = runs.add('manual', { kind: 'target', targetId: target.id }, 'check');
    expect(await runCheck(deps(), byHand, target.id, controller.signal, stopController.signal)).toBe('ok');
    expect(codes(byHand)).toEqual(['checked']);
    expect(targets.check(target.id)).toMatchObject({ result: 'ok', damage: null });
    expect(await run()).toBe('ok');
    expect(codes(runId)).toContain('pruned');
  });

  it('a taken-over target is left out with one step target_taken_over and its pairs untouched', async () => {
    const dir = folder('Dokumente');
    const fotos = folder('Fotos');
    const other = targets.add({ name: 'Zweite Platte', kind: 'local', location: path.join(tmp, 'zweite'), repoId: 'b'.repeat(64) });
    targets.setLastPrunedAt(other.id, START);
    // Its check is not due: made just now by the run's clock.
    db.prepare('update target_checks set created_at = ? where target_id = ?').run(START, other.id);
    areas.setTargets('folders', [target.id, other.id]);
    due(target);
    pairs.ensure(dir.id, target.id);
    pairs.update(dir.id, target.id, { lastResult: 'ok', lastSuccessAt: '2026-11-30T02:00:00.000Z' });
    const before = pairs.get(dir.id, target.id);
    targets.takenOver(target.id, '2026-11-30T12:00:00.000Z', 'andere-installation');
    expect(await run()).toBe('error');
    expect(steps(runId).filter((s) => s.code === 'target_taken_over')).toEqual([{
      at: START, itemName: null, level: 'error', code: 'target_taken_over',
      data: { targetName: 'Lokale Platte', at: '2026-11-30T12:00:00.000Z' }, detail: null,
    }]);
    expect(calls.filter((call) => call.endsWith('Lokale Platte'))).toEqual([]);
    expect(pairs.get(dir.id, target.id)).toEqual(before);
    expect(pairs.get(fotos.id, target.id)).toBeNull();
    // The other target is backed up, and its settings saved; never into the taken-over one.
    expect(calls).toEqual([
      'backup Zweite Platte', 'backup Zweite Platte', 'forget Zweite Platte', 'forget Zweite Platte', 'measure Zweite Platte',
      'save Zweite Platte',
    ]);
  });

  // B1 I6: another server writes into a taken-over target; the run removes nothing there, not even a lock.
  it('a run starts no clean-up and no unlock at a taken-over target, also when one is due', async () => {
    folder('Dokumente');
    neverPruned(target.id);
    const unlock = vi.fn<ResticClient['unlock']>(async (repo) => {
      calls.push(`unlock ${nameAt(repo)}`);
    });
    targets.takenOver(target.id, '2026-11-30T12:00:00.000Z', 'andere-installation');
    expect(await run({ kind: 'all' }, { restic: { ...deps().restic, unlock } })).toBe('error');
    expect(prune).not.toHaveBeenCalled();
    expect(unlock).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(codes(runId)).toEqual(['target_taken_over']);
  });

  it('a target found taken over in the middle of a run is not cleaned up there', async () => {
    folder('Dokumente');
    neverPruned(target.id);
    const unlock = vi.fn<ResticClient['unlock']>(async (repo) => {
      calls.push(`unlock ${nameAt(repo)}`);
    });
    // Another server takes the target over while the backup works (the run learns it from the target's row).
    backup.mockImplementationOnce(async (repo) => {
      calls.push(`backup ${nameAt(repo)}`);
      targets.takenOver(target.id, '2026-11-30T12:00:00.000Z', 'andere-installation');
      return outcome();
    });
    await run({ kind: 'all' }, { restic: { ...deps().restic, unlock } });
    expect(prune).not.toHaveBeenCalled();
    // Only the unlock of the opening, before the backup: none of a clean-up after it.
    expect(calls.filter((call) => call.startsWith('unlock') || call.startsWith('prune'))).toEqual(['unlock Lokale Platte']);
    expect(codes(runId)).not.toContain('pruned');
  });

  it('saves the settings only after a run that had a turn there, not in uploads, not after a cancel', async () => {
    // No pair had its turn: nothing saved.
    expect(await run()).toBe('ok');
    expect(save).not.toHaveBeenCalled();
    folder('Dokumente');
    // A cancel during the last backup: nothing saved.
    backup.mockImplementationOnce(async () => {
      controller.abort();
      return outcome();
    });
    expect(await run()).toBe('cancelled');
    expect(save).not.toHaveBeenCalled();
    // A run `uploads` neither.
    controller = new AbortController();
    expect(await run({ kind: 'uploads' }, {}, 'resume')).toBe('ok');
    expect(save).not.toHaveBeenCalled();
    // Without a saver nothing is saved, and the run is as before.
    expect(await run({ kind: 'all' }, { appSettings: undefined })).toBe('ok');
    expect(save).not.toHaveBeenCalled();
  });

  it('a new job in the queue pauses the check part: check_paused, the round open, the job starts', async () => {
    const dir = folder('Dokumente');
    targets.setCheckPercent(target.id, 5);
    due(target);
    let hold = true;
    check.mockImplementation((repo, request, signal) => {
      calls.push(`check ${nameAt(repo)} ${request.subset}`);
      if (!hold || request.subset !== 2) return Promise.resolve({ ok: true });
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new ResticError('check', 'cancelled', null, '')), { once: true });
      });
    });
    const queue = new RunQueue(deps());
    try {
      const first = queue.enqueue('schedule', { kind: 'all' });
      await vi.waitFor(() => expect(calls).toContain('check Lokale Platte 2'));
      hold = false;
      // Asking for room is all it takes: the queue ends the part, no waiting time decides it.
      const job = queue.enqueue('manual', { kind: 'item', itemId: dir.id });
      await queue.idle();
      expect(codes(first)).toEqual(['backup_started', 'backup_done', 'check_paused', 'app_settings_saved']);
      expect(steps(first).find((s) => s.code === 'check_paused')!.data).toEqual({ targetName: 'Lokale Platte', partsDone: 1, parts: 5 });
      expect(runs.get(first)!.result).toBe('ok');
      // The job started after it and went on with the open round from the paused part.
      expect(runs.get(job)!.startedAt).not.toBeNull();
      expect(codes(job)).toEqual(['backup_started', 'backup_done', 'checked', 'app_settings_saved']);
      expect(calls.filter((call) => call.startsWith('check'))).toEqual([
        'check Lokale Platte 1', 'check Lokale Platte 2', 'check Lokale Platte 2', 'check Lokale Platte 3', 'check Lokale Platte 4',
        'check Lokale Platte 5',
      ]);
    } finally {
      await queue.stop();
    }
  });

  it('after a pause the run checks no other target and does not measure, but still saves settings', async () => {
    folder('Dokumente');
    const other = targets.add({ name: 'Zweite Platte', kind: 'local', location: path.join(tmp, 'zweite'), repoId: 'b'.repeat(64) });
    areas.setTargets('folders', [target.id, other.id]);
    for (const where of [target, other]) {
      targets.setCheckPercent(where.id, 1);
      due(where);
      // A clean-up would be due at both.
      neverPruned(where.id);
    }
    check.mockImplementation((repo, request, signal) => {
      calls.push(`check ${nameAt(repo)} ${request.subset}`);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new ResticError('check', 'cancelled', null, '')), { once: true });
      });
    });
    const queue = new RunQueue(deps());
    try {
      const first = queue.enqueue('manual', { kind: 'all' });
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      // Exclusive work asks for room as a job does, and begins once the run has ended: what the run did is all there is.
      const seen = await queue.exclusive(async () => [...calls]);
      expect(seen).toEqual([
        'backup Lokale Platte', 'backup Zweite Platte', 'forget Lokale Platte', 'prune Lokale Platte', 'check Lokale Platte 1',
        'save Lokale Platte', 'forget Zweite Platte', 'save Zweite Platte',
      ]);
      expect(runs.get(first)!.result).toBe('ok');
      expect(codes(first)).toEqual([
        'backup_started', 'backup_done', 'backup_started', 'backup_done', 'pruned', 'check_paused', 'app_settings_saved',
        'app_settings_saved',
      ]);
    } finally {
      await queue.stop();
    }
  });

  it('Abbrechen stops the check, the run ends cancelled, the round stays', async () => {
    folder('Dokumente');
    targets.setCheckPercent(target.id, 5);
    due(target);
    check.mockImplementation((_repo, request, signal) => {
      if (request.subset === 1) return Promise.resolve({ ok: true });
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new ResticError('check', 'cancelled', null, '')), { once: true });
        controller.abort();
      });
    });
    expect(await run()).toBe('cancelled');
    expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'cancelled']);
    expect(targets.check(target.id)).toMatchObject({ roundStartedAt: START, partsDone: 1, result: null });
    expect(usedBytes).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('a check run by hand checks only and never saves settings', async () => {
    const dir = folder('Dokumente');
    targets.setCheckPercent(target.id, 2);
    neverPruned(target.id);
    const id = runs.add('manual', { kind: 'target', targetId: target.id }, 'check');
    // Not due: by hand it checks all the same.
    expect(await runCheck(deps(), id, target.id, controller.signal, stopController.signal)).toBe('ok');
    expect(calls).toEqual(['check Lokale Platte 1', 'check Lokale Platte 2']);
    expect(runs.get(id)).toMatchObject({ kind: 'check', result: 'ok' });
    expect(codes(id)).toEqual(['checked']);
    expect(save).not.toHaveBeenCalled();
    expect(pairs.get(dir.id, target.id)).toBeNull();
    expect(events.slice(-4)).toEqual([
      { type: 'run', run: null }, { type: 'changed', what: 'overview' }, { type: 'changed', what: 'runs' },
      { type: 'changed', what: 'targets' },
    ]);
    // A damage makes it an error; a target taken over is not called at all.
    check.mockResolvedValue({ ok: false, summary: { numErrors: 1, brokenPacks: [], suggestRepairIndex: false, suggestPrune: false } });
    const damaged = runs.add('manual', { kind: 'target', targetId: target.id }, 'check');
    expect(await runCheck(deps(), damaged, target.id, controller.signal)).toBe('error');
    expect(codes(damaged)).toEqual(['check_damaged']);
    targets.takenOver(target.id, START, 'andere');
    const taken = runs.add('manual', { kind: 'target', targetId: target.id }, 'check');
    check.mockClear();
    expect(await runCheck(deps(), taken, target.id, controller.signal)).toBe('error');
    expect(codes(taken)).toEqual(['target_taken_over']);
    expect(check).not.toHaveBeenCalled();
  });

  it('the live run carries checkTarget with part and parts, and cleanUpTarget with startedAt', async () => {
    folder('Dokumente');
    targets.setCheckPercent(target.id, 2);
    neverPruned(target.id);
    due(target);
    prune.mockImplementation(async () => {
      t = new Date(Date.parse(START) + 60_000);
      return { freedBytes: 1 };
    });
    expect(await run()).toBe('ok');
    const cleaning = liveRuns().filter((live) => live.cleanUpTarget !== undefined);
    expect(cleaning.map((live) => live.cleanUpTarget)).toEqual([{ id: target.id, name: 'Lokale Platte', startedAt: START }]);
    const checking = liveRuns().filter((live) => live.checkTarget !== undefined);
    expect(checking.map((live) => live.checkTarget)).toEqual([
      { id: target.id, name: 'Lokale Platte', part: 1, parts: 2, startedAt: '2026-12-01T10:01:00.000Z' },
      { id: target.id, name: 'Lokale Platte', part: 2, parts: 2, startedAt: '2026-12-01T10:01:00.000Z' },
    ]);
    expect(checking.every((live) => live.id === runId && live.cleanUpTarget === undefined)).toBe(true);
    // After the check the live run carries neither.
    const last = liveRuns().at(-1)!;
    expect(last.checkTarget).toBeUndefined();
  });
});
