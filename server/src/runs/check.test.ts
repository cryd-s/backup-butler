import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { AreaKind, LiveRun, RunScope, RunStep, StepCode, StepLevel } from '../api-types.ts';
import { CHECK_EVERY_MS, limitStruck, testLimits, uniformLimits, uploadLimitKib } from '../limits.ts';
import { ResticError, type ResticClient, type SnapshotInfo } from '../restic/client.ts';
import { openDatabase } from '../store/db.ts';
import { TargetStore, type Target, type TargetCheckRow } from '../store/targets.ts';
import {
  checkDue, checkDueAt, checkRule, checkTargetParts, checkTmpDirOf, targetCheckView, type CheckDeps,
} from './check.ts';

const H = 3_600_000;
const START = '2026-12-10T02:00:00.000Z';
const now = new Date(START);
const ago = (ms: number): string => new Date(now.getTime() - ms).toISOString();

const base = {
  repoId: 'a'.repeat(64), createdAt: '2026-11-01T00:00:00.000Z', usedBytes: null, expectedStates: null,
  chunkerFrom: null, uploadLimitMbit: null, schedule: null, nextDueAt: null, lastScheduledAt: null,
  retention: { daily: 7, weekly: 4, monthly: 12 }, signin: null, checkedAt: null, missedAt: null,
  freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null,
  appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
  takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
  pruneFailures: 0, pruneFailedSince: null, lastPrunedAt: null,
};
const local: Target = { ...base, id: 'l1', name: 'Lokale Platte', kind: 'local', location: '/mnt/user/backup', settings: {} };
const box: Target = {
  ...base, id: 'b1', name: 'Storage Box', kind: 'storagebox', location: 'storagebox:b1',
  settings: { host: 'box.example', port: 23, user: 'u1', path: 'unraid-backup', auth: 'key' },
};

function row(patch: Partial<TargetCheckRow> = {}): TargetCheckRow {
  return {
    targetId: 'l1', percent: 5, nextGroup: 0, createdAt: ago(40 * 24 * H), roundStartedAt: null, partsDone: 0,
    lastCompleteAt: null, result: null, resultAt: null, damage: null, ...patch,
  };
}

const statesOf = (n: number): SnapshotInfo[] =>
  Array.from({ length: n }, (_, i) => ({ id: String(i).padStart(64, '0'), time: START, tags: [], paths: ['/x'], host: 'h', summary: null }));

describe('checkDue', () => {
  it('checkDue: 30 days minus 12 hours after lastCompleteAt or createdAt, or an open round', () => {
    expect(CHECK_EVERY_MS).toBe(30 * 24 * H - 12 * H);
    // Without a complete round, from createdAt on.
    expect(checkDue(row({ createdAt: ago(CHECK_EVERY_MS) }), now)).toBe(true);
    expect(checkDue(row({ createdAt: ago(CHECK_EVERY_MS - 60_000) }), now)).toBe(false);
    // With one, from its beginning on; createdAt no longer counts.
    expect(checkDue(row({ createdAt: ago(400 * 24 * H), lastCompleteAt: ago(CHECK_EVERY_MS - 60_000) }), now)).toBe(false);
    expect(checkDue(row({ createdAt: ago(400 * 24 * H), lastCompleteAt: ago(CHECK_EVERY_MS) }), now)).toBe(true);
    // An open round is due at once.
    expect(checkDue(row({ createdAt: ago(H), roundStartedAt: ago(H), partsDone: 2 }), now)).toBe(true);
    // A time after now (the clock was set back) or one that cannot be read makes it due, as pruneDue.
    expect(checkDue(row({ createdAt: ago(-H) }), now)).toBe(true);
    expect(checkDue(row({ createdAt: 'gestern' }), now)).toBe(true);
    expect(checkDueAt(row({ createdAt: '2026-11-01T00:00:00.000Z' }))).toBe('2026-11-30T12:00:00.000Z');
    expect(checkDueAt(row({ createdAt: '2026-11-01T00:00:00.000Z', lastCompleteAt: '2026-11-20T00:00:00.000Z' })))
      .toBe('2026-12-19T12:00:00.000Z');
  });
});

describe('checkRule', () => {
  const due = row();
  const notDue = row({ createdAt: ago(H) });
  const free = { pairs: { resumable: (): { itemId: string; targetId: string }[] => [] }, now, heldBack: false };
  const inRun = (scope: RunScope, trigger: 'manual' | 'schedule' | 'resume' = 'manual', patch: { madeRoom?: boolean; cancelled?: boolean } = {}) =>
    ({ scope, trigger, madeRoom: false, cancelled: false, ...patch });
  const own = inRun({ kind: 'target', targetId: box.id }, 'schedule');

  it('checkRule: in the house every run that reached the target checks it, by schedule or by hand, of any scope', () => {
    for (const scope of [{ kind: 'all' }, { kind: 'area', area: 'folders' }, { kind: 'item', itemId: 'i1' }, { kind: 'target', targetId: local.id }] as RunScope[]) {
      for (const trigger of ['manual', 'schedule'] as const) expect(checkRule(local, due, inRun(scope, trigger), free)).toBe('check');
    }
  });

  it('checkRule: over the internet only its own scheduled run, also one caught up', () => {
    expect(checkRule(box, due, own, free)).toBe('check');
    expect(checkRule(box, due, inRun({ kind: 'target', targetId: box.id }, 'manual'), free)).toBe('not_this_run');
    expect(checkRule(box, due, inRun({ kind: 'target', targetId: 'other' }, 'schedule'), free)).toBe('not_this_run');
    expect(checkRule(box, due, inRun({ kind: 'all' }, 'schedule'), free)).toBe('not_this_run');
    expect(checkRule(box, due, inRun({ kind: 'item', itemId: 'i1' }, 'schedule'), free)).toBe('not_this_run');
  });

  it('a scheduled run with areas docker counts as the own scheduled run of the target (E9-5)', () => {
    for (const areas of [['docker'], ['folders', 'vms'], ['vms']] as AreaKind[][]) {
      expect(checkRule(box, due, inRun({ kind: 'target', targetId: box.id, areas }, 'schedule'), free), areas.join()).toBe('check');
      // The month still limits it, whatever kinds the run has; by hand or of another target it is still not its own.
      expect(checkRule(box, notDue, inRun({ kind: 'target', targetId: box.id, areas }, 'schedule'), free)).toBe('not_due');
      expect(checkRule(box, due, inRun({ kind: 'target', targetId: box.id, areas }, 'manual'), free)).toBe('not_this_run');
      expect(checkRule(box, due, inRun({ kind: 'target', targetId: 'other', areas }, 'schedule'), free)).toBe('not_this_run');
      expect(checkRule(local, due, inRun({ kind: 'target', targetId: local.id, areas }, 'schedule'), free)).toBe('check');
    }
  });

  it('checkRule: only when due, in a run', () => {
    expect(checkRule(local, notDue, inRun({ kind: 'all' }), free)).toBe('not_due');
    expect(checkRule(box, notDue, own, free)).toBe('not_due');
    expect(checkRule(local, row({ createdAt: ago(H), roundStartedAt: ago(H) }), inRun({ kind: 'all' }), free)).toBe('check');
  });

  it('checkRule: never in a run uploads', () => {
    expect(checkRule(local, due, inRun({ kind: 'uploads' }, 'resume'), free)).toBe('not_this_run');
    expect(checkRule(box, due, inRun({ kind: 'uploads' }, 'schedule'), free)).toBe('not_this_run');
  });

  it('checkRule: never in a run that made room', () => {
    expect(checkRule(local, due, inRun({ kind: 'all' }, 'schedule', { madeRoom: true }), free)).toBe('not_this_run');
    expect(checkRule(box, due, { ...own, madeRoom: true }, free)).toBe('not_this_run');
  });

  it('checkRule: never after Abbrechen', () => {
    expect(checkRule(local, due, inRun({ kind: 'all' }, 'schedule', { cancelled: true }), free)).toBe('not_this_run');
    expect(checkRule(box, due, { ...own, cancelled: true }, free)).toBe('not_this_run');
  });

  it('checkRule: deferred over the internet while a first upload is begun there, in a run and by hand', () => {
    const begun = { ...free, pairs: { resumable: (id?: string) => (id === box.id ? [{ itemId: 'i1', targetId: box.id }] : []) } };
    expect(checkRule(box, due, own, begun)).toBe('deferred');
    expect(checkRule(box, notDue, 'by_hand', begun)).toBe('deferred');
    expect(checkRule(local, due, inRun({ kind: 'all' }), begun)).toBe('check');
  });

  it('checkRule: held in the window after an interrupted run, in a run and by hand', () => {
    const held = { ...free, heldBack: true };
    expect(checkRule(local, due, inRun({ kind: 'all' }), held)).toBe('held');
    expect(checkRule(box, due, own, held)).toBe('held');
    expect(checkRule(local, notDue, 'by_hand', held)).toBe('held');
  });

  it('checkRule: by_hand checks whether due or not, at any kind of target', () => {
    expect(checkRule(local, notDue, 'by_hand', free)).toBe('check');
    expect(checkRule(box, notDue, 'by_hand', free)).toBe('check');
  });

  it('checkRule: a damaged target is not due in a run, even with an open round; „Jetzt prüfen" checks it (review A2, Important 3)', () => {
    const damage = { errors: 2, brokenPacks: 1, repairIndex: false };
    const damaged = row({ result: 'damaged', resultAt: ago(H), damage });
    expect(checkDue(damaged, now)).toBe(true);
    for (const scope of [{ kind: 'all' }, { kind: 'target', targetId: local.id }] as RunScope[]) {
      for (const trigger of ['manual', 'schedule'] as const) expect(checkRule(local, damaged, inRun(scope, trigger), free)).toBe('not_due');
    }
    expect(checkRule(box, { ...damaged, targetId: box.id }, own, free)).toBe('not_due');
    // A round begun by hand after the damage and not finished: a run does not go on with it either.
    expect(checkRule(local, { ...damaged, roundStartedAt: ago(H), partsDone: 1 }, inRun({ kind: 'all' }), free)).toBe('not_due');
    // By hand it is checked, whether due or not; a result ok is checked in a run again.
    expect(checkRule(local, damaged, 'by_hand', free)).toBe('check');
    expect(checkRule(local, row({ createdAt: ago(H), result: 'damaged', damage }), 'by_hand', free)).toBe('check');
    expect(checkRule(local, row({ result: 'ok', resultAt: ago(H) }), inRun({ kind: 'all' }), free)).toBe('check');
  });

  it('checkRule: never a target another server took over, in a run or by hand', () => {
    const taken = { ...local, takenOverAt: ago(H), takenOverBy: 'other' };
    expect(checkRule(taken, due, inRun({ kind: 'all' }), free)).toBe('not_this_run');
    expect(checkRule(taken, due, 'by_hand', free)).toBe('not_this_run');
  });
});

describe('targetCheckView', () => {
  it('gives dueAt, the open round and the damage, and the download estimate only over the internet', () => {
    const open = row({ roundStartedAt: ago(H), partsDone: 2, percent: 10 });
    expect(targetCheckView(local, null)).toBeNull();
    expect(targetCheckView({ ...local, usedBytes: 1000 }, open)).toEqual({
      percent: 10, lastCompleteAt: null, result: null, resultAt: null, dueAt: checkDueAt(open),
      open: { partsDone: 2, parts: 10, startedAt: ago(H) }, damage: null, downloadEstimateBytes: null,
    });
    expect(targetCheckView({ ...box, usedBytes: 1000 }, open)?.downloadEstimateBytes).toBe(100);
    expect(targetCheckView(box, open)?.downloadEstimateBytes).toBeNull();
    const damaged = row({ result: 'damaged', resultAt: ago(H), damage: { errors: 2, brokenPacks: 1, repairIndex: false } });
    expect(targetCheckView(local, damaged)?.damage).toEqual({ errors: 2, brokenPacks: 1, repairIndex: false });
  });

  it('the open round never says more parts done than parts, after the percent was lowered (review A2, Minor 2)', () => {
    // 12 parts of 20 % done, then the percent set to 5: the card must not read „12 von 5 Teilen".
    const lowered = row({ roundStartedAt: ago(H), partsDone: 12, percent: 5 });
    expect(targetCheckView(local, lowered)?.open).toEqual({ partsDone: 12, parts: 12, startedAt: ago(H) });
    expect(targetCheckView(local, lowered)?.percent).toBe(5);
    expect(targetCheckView(local, row({ roundStartedAt: ago(H), partsDone: 3, percent: 5 }))?.open?.parts).toBe(5);
  });
});

describe('checkTargetParts', () => {
  let tmp: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let target: Target;
  let t: Date;
  let steps: Pick<RunStep, 'level' | 'code' | 'data'>[];
  let live: (NonNullable<LiveRun['checkTarget']> | null)[];
  let check: Mock<ResticClient['check']>;
  let snapshots: Mock<ResticClient['snapshots']>;
  let checking: ((on: boolean) => AbortSignal | null) | undefined;
  let controller: AbortController;

  const clock = (): Date => t;
  const tmpDir = (): string => checkTmpDirOf(path.join(tmp, 'config'));
  const codes = (): StepCode[] => steps.map((s) => s.code);
  const subsets = (): number[] => check.mock.calls.map((call) => call[1].subset);

  function deps(patch: Partial<CheckDeps> = {}): CheckDeps {
    return {
      restic: { check, snapshots },
      targets,
      access: (where) => ({ location: where.location, passwordFile: path.join(tmp, 'pw') }),
      limits: uniformLimits(60_000),
      tmpDir: tmpDir(),
      step: (level: StepLevel, code: StepCode, data: RunStep['data']) => steps.push({ level, code, data }),
      live: (checkingNow) => live.push(checkingNow),
      ...(checking === undefined ? {} : { checking }),
      ...patch,
    };
  }

  const parts = (patch: Partial<CheckDeps> = {}, which: Target = target) => checkTargetParts(deps(patch), which, clock, controller.signal);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-'));
    t = new Date(START);
    db = openDatabase(path.join(tmp, 'config'));
    targets = new TargetStore(db, clock);
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    targets.setExpectedStates(target.id, 3);
    target = targets.get(target.id)!;
    steps = [];
    live = [];
    checking = undefined;
    controller = new AbortController();
    check = vi.fn<ResticClient['check']>(async () => {
      t = new Date(t.getTime() + 1000);
      return { ok: true };
    });
    snapshots = vi.fn<ResticClient['snapshots']>(async () => statesOf(3));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('fewer states than expected: no check and check_states_missing', async () => {
    snapshots.mockResolvedValue(statesOf(2));
    expect(await parts()).toBe('states_missing');
    expect(check).not.toHaveBeenCalled();
    expect(steps).toEqual([{ level: 'warning', code: 'check_states_missing', data: { targetName: 'Lokale Platte', found: 2, expected: 3 } }]);
    // No round was begun.
    expect(targets.check(target.id)!.roundStartedAt).toBeNull();
    // As many or more: it checks.
    snapshots.mockResolvedValue(statesOf(4));
    expect(await parts()).toBe('completed');
  });

  it('counts the states within the limit of a count, and a count that fails is check_incomplete', async () => {
    snapshots.mockRejectedValue(new ResticError('snapshots', 'timed_out', null, 'restic sagt etwas', 90_000));
    expect(await parts({ limits: testLimits({ of: (call) => (call === 'countStates' ? 7000 : 1) }) })).toBe('incomplete');
    expect(steps).toEqual([{ level: 'warning', code: 'check_incomplete', data: { targetName: 'Lokale Platte', reason: 'timed_out', limitSeconds: 90 } }]);
    expect(check).not.toHaveBeenCalled();
  });

  it('parts run from parts_done to percent, each with group (next_group + k) mod 100 plus 1', async () => {
    targets.setCheckPercent(target.id, 5);
    db.prepare('update target_checks set next_group = 97 where target_id = ?').run(target.id);
    expect(await parts()).toBe('completed');
    expect(subsets()).toEqual([98, 99, 100, 1, 2]);
    const done = targets.check(target.id)!;
    expect(done).toMatchObject({ result: 'ok', resultAt: '2026-12-10T02:00:05.000Z', lastCompleteAt: START, nextGroup: 2, roundStartedAt: null, partsDone: 0 });
    expect(steps).toEqual([{ level: 'info', code: 'checked', data: { targetName: 'Lokale Platte', percent: 5, seconds: 5 } }]);

    // An open round goes on from parts_done; its beginning stays the beginning of the round.
    check.mockClear();
    steps = [];
    db.prepare("update target_checks set round_started_at = '2026-12-01T00:00:00.000Z', parts_done = 3 where target_id = ?").run(target.id);
    expect(await parts()).toBe('completed');
    expect(subsets()).toEqual([6, 7]);
    expect(targets.check(target.id)).toMatchObject({ lastCompleteAt: '2026-12-01T00:00:00.000Z', nextGroup: 7, partsDone: 0 });
  });

  it('the first part of a round goes without with-cache, the next ones with it', async () => {
    targets.setCheckPercent(target.id, 2);
    expect(await parts()).toBe('completed');
    expect(check.mock.calls.map((call) => call[1].withCache)).toEqual([false, true]);
    // A round that goes on after its first part takes the cache for every part.
    check.mockClear();
    targets.setCheckPercent(target.id, 5);
    db.prepare("update target_checks set round_started_at = ?, parts_done = 3 where target_id = ?").run(START, target.id);
    expect(await parts()).toBe('completed');
    expect(check.mock.calls.map((call) => call[1].withCache)).toEqual([true, true]);
  });

  it('a finding is read again before it counts; a finding only at the first reading is check_retried', async () => {
    targets.setCheckPercent(target.id, 2);
    check.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({
      ok: false, summary: { numErrors: 1, brokenPacks: ['b'.repeat(64)], suggestRepairIndex: false, suggestPrune: false },
    });
    expect(await parts()).toBe('completed');
    // Part 2 (group 2) twice, the second reading fresh from the target.
    expect(check.mock.calls.map((call) => [call[1].subset, call[1].withCache])).toEqual([[1, false], [2, true], [2, false]]);
    expect(steps.map((s) => [s.level, s.code])).toEqual([['info', 'check_retried'], ['info', 'checked']]);
    expect(steps[0]!.data).toEqual({ targetName: 'Lokale Platte' });
    expect(targets.check(target.id)).toMatchObject({ result: 'ok', damage: null });
  });

  it('two findings make damaged with the numbers of the summary and end the round', async () => {
    targets.setCheckPercent(target.id, 5);
    const finding = { ok: false as const, summary: { numErrors: 4, brokenPacks: ['b'.repeat(64), 'c'.repeat(64)], suggestRepairIndex: false, suggestPrune: true } };
    check.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(finding).mockResolvedValueOnce(finding);
    expect(await parts()).toBe('damaged');
    expect(subsets()).toEqual([1, 2, 2]);
    expect(targets.check(target.id)).toMatchObject({
      result: 'damaged', resultAt: START, damage: { errors: 4, brokenPacks: 2, repairIndex: false },
      roundStartedAt: null, partsDone: 0, nextGroup: 0, lastCompleteAt: null,
    });
    expect(steps).toEqual([{ level: 'error', code: 'check_damaged', data: { targetName: 'Lokale Platte' } }]);
  });

  it('two runs after a damage read nothing; „Jetzt prüfen" reads again and clears it (review A2, Important 3)', async () => {
    targets.setCheckPercent(target.id, 1);
    const finding = { ok: false as const, summary: { numErrors: 2, brokenPacks: ['b'.repeat(64)], suggestRepairIndex: false, suggestPrune: false } };
    check.mockResolvedValue(finding);
    expect(await parts()).toBe('damaged');
    expect(check).toHaveBeenCalledTimes(2);
    // The first round long due, as for a target more than 30 days old: without the damage every run would check it.
    db.prepare('update target_checks set created_at = ? where target_id = ?').run(ago(40 * 24 * H), target.id);
    expect(checkDue(targets.check(target.id)!, t)).toBe(true);
    check.mockClear();
    check.mockResolvedValue({ ok: true });
    const free = { pairs: { resumable: (): { itemId: string; targetId: string }[] => [] }, heldBack: false };
    // As the runner does: the rule with the target and the row as stored, and the parts only for 'check'.
    for (const day of [1, 2]) {
      t = new Date(t.getTime() + 24 * H);
      const run = { trigger: 'schedule' as const, scope: { kind: 'all' } as RunScope, madeRoom: false, cancelled: false };
      const rule = checkRule(targets.get(target.id)!, targets.check(target.id)!, run, { ...free, now: t });
      expect(rule, `run ${day}`).toBe('not_due');
      if (rule === 'check') await parts();
    }
    expect(check).not.toHaveBeenCalled();
    expect(targets.check(target.id)).toMatchObject({ result: 'damaged' });
    // „Jetzt prüfen": checked, and a good round clears the damage as before.
    expect(checkRule(targets.get(target.id)!, targets.check(target.id)!, 'by_hand', { ...free, now: t })).toBe('check');
    expect(await parts()).toBe('completed');
    expect(check).toHaveBeenCalledTimes(1);
    expect(targets.check(target.id)).toMatchObject({ result: 'ok', damage: null });
  });

  it('a finding without a named pack counts the index as to repair, whatever restic suggests (N10)', async () => {
    targets.setCheckPercent(target.id, 1);
    check.mockResolvedValue({ ok: false, summary: { numErrors: 1, brokenPacks: [], suggestRepairIndex: false, suggestPrune: true } });
    expect(await parts()).toBe('damaged');
    expect(targets.check(target.id)!.damage).toEqual({ errors: 1, brokenPacks: 0, repairIndex: true });
  });

  it.each([
    ['a timeout', new ResticError('check', 'timed_out', null, '', 3_600_000), { reason: 'timed_out', limitSeconds: 3600 }],
    ['a lock', new ResticError('check', 'locked', 11, ''), { reason: 'locked' }],
    ['an unreachable target', new ResticError('check', 'repo_missing', 10, ''), { reason: 'repo_missing' }],
    ['something else', new TypeError('kaputt'), { reason: 'other' }],
  ] as const)('a timeout, a lock or an unreachable target is check_incomplete and the round stays: %s', async (_name, err, data) => {
    targets.setCheckPercent(target.id, 5);
    check.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(err);
    expect(await parts()).toBe('incomplete');
    expect(steps).toEqual([{ level: 'warning', code: 'check_incomplete', data: { targetName: 'Lokale Platte', ...data } }]);
    expect(targets.check(target.id)).toMatchObject({ roundStartedAt: START, partsDone: 2, result: null, nextGroup: 0 });
    // The next call goes on with the third part, with the cache.
    check.mockClear();
    check.mockResolvedValue({ ok: true });
    expect(await parts()).toBe('completed');
    expect(check.mock.calls.map((call) => [call[1].subset, call[1].withCache])).toEqual([[3, true], [4, true], [5, true]]);
  });

  it('each part within limits.checkPartMs of the target as stored now', async () => {
    targets.setCheckPercent(target.id, 1);
    targets.setUsedBytes(target.id, 12_345);
    const checkPartMs = vi.fn(() => 30);
    let struck: number | null = null;
    // Ends only on its signal, as the client does.
    check.mockImplementation((_repo, _request, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        struck = limitStruck(signal);
        reject(new ResticError('check', 'timed_out', null, '', struck));
      }, { once: true });
    }));
    expect(await parts({ limits: testLimits({ checkPartMs }) })).toBe('incomplete');
    expect(checkPartMs).toHaveBeenCalledWith(expect.objectContaining({ id: target.id, usedBytes: 12_345 }));
    expect(struck).toBe(30);
    expect(steps).toEqual([{ level: 'warning', code: 'check_incomplete', data: { targetName: 'Lokale Platte', reason: 'timed_out', limitSeconds: 0 } }]);
  });

  it('a part that runs out of time at both readings ends incomplete, not damaged (review A2, Important 1)', async () => {
    targets.setCheckPercent(target.id, 1);
    // Ends only on its signal, and then with a finding: restic prints its summary with num_errors 1 after SIGTERM.
    check.mockImplementation((_repo, _request, signal) => new Promise((resolve) => {
      signal?.addEventListener('abort', () => resolve({
        ok: false, summary: { numErrors: 1, brokenPacks: [], suggestRepairIndex: false, suggestPrune: false },
      }), { once: true });
    }));
    expect(await parts({ limits: testLimits({ checkPartMs: () => 30 }) })).toBe('incomplete');
    // A part that ran out of time is no finding, so it is not read a second time.
    expect(check).toHaveBeenCalledTimes(1);
    expect(steps).toEqual([{ level: 'warning', code: 'check_incomplete', data: { targetName: 'Lokale Platte', reason: 'timed_out', limitSeconds: 0 } }]);
    expect(targets.check(target.id)).toMatchObject({ result: null, damage: null, roundStartedAt: START, partsDone: 0 });

    // The same when the client throws the time-out (as it does): at every reading, incomplete, never damaged.
    check.mockReset();
    steps = [];
    check.mockImplementation((_repo, _request, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new ResticError('check', 'timed_out', null, '', limitStruck(signal))), { once: true });
    }));
    expect(await parts({ limits: testLimits({ checkPartMs: () => 30 }) })).toBe('incomplete');
    expect(steps.map((s) => s.code)).toEqual(['check_incomplete']);
    expect(targets.check(target.id)).toMatchObject({ result: null, damage: null });
  });

  it('a finding that arrives after the queue asked for room is a pause, not a finding', async () => {
    targets.setCheckPercent(target.id, 1);
    let room: AbortController | null = null;
    checking = (on) => {
      room = on ? new AbortController() : null;
      return room?.signal ?? null;
    };
    check.mockImplementation((_repo, _request, signal) => new Promise((resolve) => {
      signal?.addEventListener('abort', () => resolve({
        ok: false, summary: { numErrors: 1, brokenPacks: [], suggestRepairIndex: false, suggestPrune: false },
      }), { once: true });
      room!.abort('yield');
    }));
    expect(await parts()).toBe('paused');
    expect(check).toHaveBeenCalledTimes(1);
    expect(steps.map((s) => s.code)).toEqual(['check_paused']);
    expect(targets.check(target.id)).toMatchObject({ result: null, damage: null });
  });

  it('limit-download only over the internet with a limit', async () => {
    const internet = targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), uploadLimitMbit: 10 });
    targets.setCheckPercent(internet.id, 1);
    expect(await parts({}, internet)).toBe('completed');
    expect(check.mock.calls[0]![1].limitDownloadKib).toBe(uploadLimitKib(10));
    // Without a limit, and in the house, none.
    targets.setUploadLimit(internet.id, null);
    expect(await parts({}, targets.get(internet.id)!)).toBe('completed');
    expect('limitDownloadKib' in check.mock.calls[1]![1]).toBe(false);
    targets.setCheckPercent(target.id, 1);
    expect(await parts()).toBe('completed');
    expect('limitDownloadKib' in check.mock.calls[2]![1]).toBe(false);
  });

  it('TMPDIR lies below cache/check and is emptied before each part', async () => {
    targets.setCheckPercent(target.id, 2);
    const seen: string[][] = [];
    check.mockImplementation(async (_repo, request) => {
      seen.push(fs.readdirSync(request.tmpDir));
      fs.writeFileSync(path.join(request.tmpDir, 'rest-von-restic'), 'x');
      return { ok: true };
    });
    // Left from before the start, as a hard stop leaves it.
    fs.mkdirSync(tmpDir(), { recursive: true });
    fs.writeFileSync(path.join(tmpDir(), 'alt'), 'x');
    expect(await parts()).toBe('completed');
    expect(check.mock.calls.map((call) => call[1].tmpDir)).toEqual([tmpDir(), tmpDir()]);
    expect(tmpDir()).toBe(path.join(tmp, 'config', 'cache', 'check'));
    expect(seen).toEqual([[], []]);
    if (process.platform !== 'win32') expect(fs.statSync(tmpDir()).mode & 0o777).toBe(0o700);
  });

  it('tells each part live with part and parts, and null at its end', async () => {
    targets.setCheckPercent(target.id, 2);
    expect(await parts()).toBe('completed');
    expect(live).toEqual([
      { id: target.id, name: 'Lokale Platte', part: 1, parts: 2, startedAt: START },
      { id: target.id, name: 'Lokale Platte', part: 2, parts: 2, startedAt: START },
      null,
    ]);
  });

  it('a part the queue asks room of ends as paused with check_paused, the round open', async () => {
    targets.setCheckPercent(target.id, 5);
    let room: AbortController | null = null;
    const told: boolean[] = [];
    checking = (on) => {
      told.push(on);
      room = on ? new AbortController() : null;
      return room?.signal ?? null;
    };
    check.mockResolvedValueOnce({ ok: true }).mockImplementationOnce((_repo, _request, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new ResticError('check', 'cancelled', null, '')), { once: true });
      room!.abort('yield');
    }));
    expect(await parts()).toBe('paused');
    expect(told).toEqual([true, false, true, false]);
    expect(steps).toEqual([{ level: 'info', code: 'check_paused', data: { targetName: 'Lokale Platte', partsDone: 1, parts: 5 } }]);
    expect(targets.check(target.id)).toMatchObject({ roundStartedAt: START, partsDone: 1, result: null });
  });

  it('a cancel ends it as cancelled without a step, the round open', async () => {
    targets.setCheckPercent(target.id, 5);
    check.mockResolvedValueOnce({ ok: true }).mockImplementationOnce((_repo, _request, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new ResticError('check', 'cancelled', null, '')), { once: true });
      controller.abort();
    }));
    expect(await parts()).toBe('cancelled');
    expect(steps).toEqual([]);
    expect(check).toHaveBeenCalledTimes(2);
    expect(targets.check(target.id)).toMatchObject({ roundStartedAt: START, partsDone: 1 });
  });
});
