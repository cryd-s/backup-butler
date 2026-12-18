import { describe, expect, it } from 'vitest';
import type { CopyDirectReason, RunStep, Schedule, StepCode, StepLevel, TargetKind } from '../api-types.ts';
import { LIMITS, type Limits, testLimits, TimeLimitError, type TargetCall } from '../limits.ts';
import { ResticError, type RepoAccess } from '../restic/client.ts';
import type { SnapshotInfo } from '../restic/parse.ts';
import type { Item } from '../store/items.ts';
import type { PairState } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import type { CourseNote } from './copy-course.ts';
import { type DecisionRecord, entryFacts, type FactsDeps, recordNotes, recordPlan, resumePlan } from './copy-facts.ts';
import { type EntryFacts, type EntryPlan, type PairPlan, planEntry } from './copy-plan.ts';

function target(id: string, name: string, kind: Target['kind'], createdAt: string): Target {
  return {
    id, name, kind, location: kind === 'local' || kind === 'usb' ? `/mnt/disks/${id}` : `${kind}:${id}`, repoId: id.padEnd(64, '0'),
    createdAt, usedBytes: null, lastPrunedAt: null, expectedStates: null, settings: {}, chunkerFrom: null, uploadLimitMbit: null,
    schedule: null, nextDueAt: null, lastScheduledAt: null, retention: { daily: 7, weekly: 4, monthly: 12 }, signin: null,
    checkedAt: null, missedAt: null,
    freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null,
    appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
    takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
    pruneFailures: 0, pruneFailedSince: null,
  };
}

// The Lokale Platte is the source (in the house, the oldest there); the USB-Platte, the Storage Box and OneDrive.
const LOKAL = target('lokal', 'Lokale Platte', 'local', '2025-02-01T10:00:00.000Z');
const USB = target('usb', 'USB-Platte', 'usb', '2025-03-01T10:00:00.000Z');
const BOX = target('box', 'Storage Box', 'storagebox', '2025-01-01T10:00:00.000Z');
const DRIVE = target('drive', 'OneDrive', 'onedrive', '2025-05-01T10:00:00.000Z');
const ALL = [LOKAL, USB, BOX, DRIVE];

function item(kind: Item['kind'] = 'docker', targetIds: string[] = ['lokal', 'usb', 'box']): Item {
  return {
    id: 'e1d2c3b4', kind, ref: kind === 'vms' ? '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a' : 'nextcloud',
    name: kind === 'vms' ? 'Windows 11' : 'Nextcloud', enabled: true, excluded: [], createdAt: '2026-11-01T10:00:00.000Z',
    targetIds, retention: null, tickedAt: {},
  };
}

function sid(sign: string): string {
  return sign.repeat(64);
}

function state(id: string, time: string): SnapshotInfo {
  return { id, time, tags: ['kind-docker', 'item-e1d2c3b4'], paths: ['/mnt/user/appdata/nextcloud'], host: 'unraid-backup', summary: null, tree: sid('7') };
}

function pair(targetId: string, fields: Partial<PairState> = {}): PairState {
  return {
    itemId: 'e1d2c3b4', targetId, lastSuccessAt: null, lastDurationSeconds: null, lastResult: null, lastWarning: null,
    lastSnapshotId: null, firstComplete: false, upload: null, ...fields,
  };
}

const NOW = new Date('2026-11-29T04:10:00+01:00');
const SUNDAYS: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
/** A text of restic as it may come back: it quotes the place and the configuration. */
const RESTIC_TEXT = 'Fatal: unable to open repository at rclone:ub-test-geheim-ort: ub-test-token-123';

interface ListCall { location: string; tags: string[]; signal: AbortSignal | undefined }

interface Fakes {
  deps: FactsDeps;
  calls: ListCall[];
  limitCalls: [TargetCall, TargetKind][];
  logs: string[];
}

function fakes(setup: {
  pairs?: Record<string, PairState>;
  lists?: Record<string, SnapshotInfo[] | Error | 'hang'>;
  limits?: Limits;
} = {}): Fakes {
  const calls: ListCall[] = [];
  const limitCalls: [TargetCall, TargetKind][] = [];
  const logs: string[] = [];
  const base = setup.limits ?? LIMITS;
  const limits: Limits = { ...base, of: (call, kind) => { limitCalls.push([call, kind]); return base.of(call, kind); } };
  const deps: FactsDeps = {
    targets: { get: (id) => ALL.find((t) => t.id === id) ?? null, list: () => [...ALL] },
    pairs: { get: (_itemId, targetId) => setup.pairs?.[targetId] ?? null },
    restic: {
      listStates: (repo: RepoAccess, tags: string[], signal?: AbortSignal) => {
        calls.push({ location: repo.location, tags, signal });
        const id = repo.location.replace(/^repo-/, '');
        const list = setup.lists?.[id] ?? [];
        if (list === 'hang') {
          return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }
        return list instanceof Error ? Promise.reject(list) : Promise.resolve(list);
      },
    },
    targetService: { access: (t: Target) => ({ location: `repo-${t.id}`, passwordFile: '/secrets/backup-password' }) },
    limits,
    schedule: () => SUNDAYS,
    now: () => NOW,
    log: (line) => logs.push(line),
  };
  return { deps, calls, limitCalls, logs };
}

const never = new AbortController().signal;

describe('entryFacts', () => {
  it('with the source in the run no list is read', async () => {
    const f = fakes({ pairs: { lokal: pair('lokal', { lastSnapshotId: sid('a') }) } });
    const facts = await entryFacts(f.deps, item(), [LOKAL, BOX], true, never);
    expect(f.calls).toEqual([]);
    expect(facts.states('lokal')).toBeNull();
    expect(facts.states('box')).toBeNull();
    expect(facts.run).toEqual([LOKAL, BOX]);
    expect(facts.targets).toEqual(ALL);
    expect(facts.now).toEqual(NOW);
    expect(facts.item.id).toBe('e1d2c3b4');
  });

  it('without a source no list is read', async () => {
    const f = fakes();
    await entryFacts(f.deps, item('docker', ['weg']), [], true, never);
    expect(f.calls).toEqual([]);
  });

  it('with the source not in the run: its list and the list of each target, with kind and item tags, without a lock, within countStates', async () => {
    const inSource = [state(sid('a'), '2026-11-29T03:02:11+01:00')];
    const inBox = [state(sid('b'), '2026-11-22T04:31:07+01:00')];
    const f = fakes({
      pairs: {
        lokal: pair('lokal', { lastSnapshotId: sid('a') }), usb: pair('usb', { lastSnapshotId: sid('c') }),
        box: pair('box', { lastSnapshotId: sid('b') }),
      },
      lists: { lokal: inSource, box: inBox },
    });
    const facts = await entryFacts(f.deps, item(), [USB, BOX], true, never);
    // listStates is the read without a lock (snapshots --no-lock).
    expect(f.calls.map((call) => call.location)).toEqual(['repo-lokal', 'repo-usb', 'repo-box']);
    for (const call of f.calls) {
      expect(call.tags).toEqual(['kind-docker', 'item-e1d2c3b4']);
      expect(call.signal).toBeDefined();
    }
    expect(f.limitCalls).toEqual([['countStates', 'local'], ['countStates', 'usb'], ['countStates', 'storagebox']]);
    expect(facts.states('lokal')).toEqual(inSource);
    expect(facts.states('usb')).toEqual([]);
    expect(facts.states('box')).toEqual(inBox);
    expect(facts.states('drive')).toBeNull();
    expect(facts.pair('box')?.lastSnapshotId).toBe(sid('b'));
    expect(facts.schedule('box')).toEqual(SUNDAYS);

    // A VM: kind-vm.
    const vm = fakes({ pairs: { lokal: pair('lokal', { lastSnapshotId: sid('a') }), box: pair('box', { lastSnapshotId: sid('b') }) } });
    await entryFacts(vm.deps, item('vms'), [BOX], true, never);
    expect(vm.calls.map((call) => call.tags)).toEqual([['kind-vm', 'item-e1d2c3b4'], ['kind-vm', 'item-e1d2c3b4']]);
  });

  it('the list of a target is read only when the list of the source was read and the target counts a state (M1)', async () => {
    // The USB-Platte has no counting state (never backed up, or no id): planEntry would never look at its list.
    const f = fakes({
      pairs: { lokal: pair('lokal', { lastSnapshotId: sid('a') }), usb: pair('usb', { lastResult: 'error' }), box: pair('box', { lastSnapshotId: sid('b') }) },
    });
    const facts = await entryFacts(f.deps, item(), [USB, BOX], true, never);
    expect(f.calls.map((call) => call.location)).toEqual(['repo-lokal', 'repo-box']);
    expect(facts.states('usb')).toBeNull();

    // The list of the source could not be read: no list of a target either.
    const failed = fakes({
      pairs: { lokal: pair('lokal', { lastSnapshotId: sid('a') }), box: pair('box', { lastSnapshotId: sid('b') }) },
      lists: { lokal: new ResticError('snapshots', 'locked', 11, RESTIC_TEXT) },
    });
    const none = await entryFacts(failed.deps, item(), [BOX], true, never);
    expect(failed.calls.map((call) => call.location)).toEqual(['repo-lokal']);
    expect(none.states('box')).toBeNull();
  });

  it('a list that takes longer than countStates is null', async () => {
    const f = fakes({
      pairs: { lokal: pair('lokal', { lastSnapshotId: sid('a') }), box: pair('box', { lastSnapshotId: sid('b') }) },
      lists: { lokal: 'hang' },
      limits: testLimits({ of: () => 30 }),
    });
    const facts = await entryFacts(f.deps, item(), [BOX], true, never);
    expect(f.calls[0]!.signal?.reason).toBeInstanceOf(TimeLimitError);
    expect(facts.states('lokal')).toBeNull();
    // Without the list of the source the list of the box is not read.
    expect(f.calls).toHaveLength(1);
    expect(facts.states('box')).toBeNull();
    expect(f.logs).toHaveLength(1);
  });

  it('the source not reached or without a counting state: its list is not read', async () => {
    const counted = { lokal: pair('lokal', { lastSnapshotId: sid('a') }), box: pair('box', { lastSnapshotId: sid('b') }) };
    const notReached = fakes({ pairs: counted });
    const a = await entryFacts(notReached.deps, item(), [BOX], false, never);
    // Nor the list of the box (M1): planEntry decides from the source alone.
    expect(notReached.calls).toEqual([]);
    expect(a.states('lokal')).toBeNull();
    expect(a.sourceReached).toBe(false);

    // Reached, but its pair counts no state (Review 11 M7): the list is [] without a call of restic, not null
    // (null would read as „not reached" in planEntry); the list of the box is not read either.
    const noState = fakes({ pairs: { lokal: pair('lokal', { lastResult: 'error' }), box: counted.box } });
    const b = await entryFacts(noState.deps, item(), [BOX], true, never);
    expect(noState.calls).toEqual([]);
    expect(b.states('lokal')).toEqual([]);
    expect(b.states('box')).toBeNull();

    const noPair = fakes({ pairs: { box: counted.box } });
    const c = await entryFacts(noPair.deps, item(), [BOX], true, never);
    expect(noPair.calls).toEqual([]);
    expect(c.states('lokal')).toEqual([]);
  });

  it('a source reached without a counting state: planEntry gives source_no_state or waiting, resumePlan waiting (Review 11 M7)', async () => {
    // The source never tried (no pair): the box waits (CL1), the USB-Platte is backed up directly.
    const never1 = fakes();
    const fresh = await entryFacts(never1.deps, item(), [USB, BOX], true, never);
    expect(never1.calls).toEqual([]);
    expect(resumePlan(fresh, 'box')).toEqual({ kind: 'waiting', sourceId: 'lokal' });
    expect(planEntry(fresh).pairs).toEqual([
      { kind: 'direct', targetId: 'usb', reason: 'source_no_state' },
      { kind: 'waiting', targetId: 'box', sourceId: 'lokal' },
    ]);
    // Tried and failed: the box is refused with source_no_state, not source_unreachable.
    const failed = fakes({ pairs: { lokal: pair('lokal', { lastResult: 'error' }) } });
    const tried = await entryFacts(failed.deps, item(), [BOX], true, never);
    expect(planEntry(tried).pairs).toEqual([{ kind: 'refused', targetId: 'box', sourceId: 'lokal', reason: 'source_no_state' }]);
  });

  it('a list that throws is null and logs no text of restic', async () => {
    const f = fakes({
      pairs: {
        lokal: pair('lokal', { lastSnapshotId: sid('a') }), usb: pair('usb', { lastSnapshotId: sid('c') }),
        box: pair('box', { lastSnapshotId: sid('b') }),
      },
      lists: { usb: new ResticError('snapshots', 'repo_missing', 10, RESTIC_TEXT), box: new Error(RESTIC_TEXT) },
    });
    const facts = await entryFacts(f.deps, item(), [USB, BOX], true, never);
    expect(facts.states('lokal')).toEqual([]);
    expect(facts.states('usb')).toBeNull();
    expect(facts.states('box')).toBeNull();
    expect(f.logs).toHaveLength(2);
    expect(f.logs[0]).toContain('repo_missing');
    for (const line of f.logs) {
      expect(line).not.toContain('ub-test-');
      expect(line).not.toContain('Fatal');
    }
  });
});

interface Recorded { itemName: string; level: StepLevel; code: StepCode; data: RunStep['data'] }

function recorder(): { record: DecisionRecord; steps: Recorded[]; red: string[] } {
  const steps: Recorded[] = [];
  const red: string[] = [];
  return {
    steps, red,
    record: {
      step: (itemName, level, code, data) => steps.push({ itemName, level, code, data }),
      red: (_item, targetId) => red.push(targetId),
    },
  };
}

const lookup = (id: string): Target | null => ALL.find((t) => t.id === id) ?? null;

// The kinds of PairPlan, each built in one place.
const direct = (targetId: string, reason: CopyDirectReason | null, more: { stateTime?: string; by?: string } = {}): PairPlan =>
  ({ kind: 'direct', targetId, reason, ...more });
function copyPlan(targetId: string, sourceId: string, state: { id: string; time: string } | null, directAllowed = true): PairPlan {
  return { kind: 'copy', targetId, sourceId, state, directAllowed };
}
function presentPlan(targetId: string, sourceId: string, stateTime: string, directAllowed = true): PairPlan {
  return { kind: 'present', targetId, sourceId, stateTime, directAllowed };
}
const refused = (targetId: string, sourceId: string, reason: CopyDirectReason, stateTime?: string): PairPlan =>
  stateTime === undefined ? { kind: 'refused', targetId, sourceId, reason } : { kind: 'refused', targetId, sourceId, reason, stateTime };
const waiting = (targetId: string, sourceId: string): PairPlan => ({ kind: 'waiting', targetId, sourceId });

describe('recordPlan', () => {
  it('recordPlan writes copy_direct with each reason, copy_present, copy_first_refused with the pair red, copy_waiting_source, and vm: 1 for a VM', () => {
    const too = '2026-11-21T03:02:10+01:00';
    const reasons: CopyDirectReason[] = ['source_unreachable', 'source_usb_missing', 'source_no_state', 'source_failed', 'not_combinable'];
    for (const reason of reasons) {
      const r = recorder();
      recordPlan(r.record, item(), { sourceId: 'lokal', sourceInRun: false, pairs: [direct('usb', reason)] }, lookup);
      expect(r.steps).toEqual([{
        itemName: 'Nextcloud', level: 'info', code: 'copy_direct',
        data: { sourceName: 'Lokale Platte', targetName: 'USB-Platte', targetKind: 'usb', reason },
      }]);
      expect(r.red).toEqual([]);
    }

    const r = recorder();
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: false,
      pairs: [
        direct('usb', 'source_too_old', { stateTime: too }),
        direct('drive', 'group', { by: 'MariaDB' }),
        presentPlan('box', 'lokal', '2026-11-29T03:02:11+01:00'),
        copyPlan('usb', 'lokal', { id: sid('a'), time: '2026-11-29T03:02:11+01:00' }),
      ],
    };
    recordPlan(r.record, item(), plan, lookup);
    expect(r.steps).toEqual([
      {
        itemName: 'Nextcloud', level: 'info', code: 'copy_direct',
        data: { sourceName: 'Lokale Platte', targetName: 'USB-Platte', targetKind: 'usb', reason: 'source_too_old', stateTime: too },
      },
      {
        itemName: 'Nextcloud', level: 'info', code: 'copy_direct',
        data: { sourceName: 'Lokale Platte', targetName: 'OneDrive', targetKind: 'onedrive', reason: 'group', by: 'MariaDB' },
      },
      {
        itemName: 'Nextcloud', level: 'info', code: 'copy_present',
        data: { targetName: 'Storage Box', targetKind: 'storagebox', stateTime: '2026-11-29T03:02:11+01:00' },
      },
    ]);

    // Refused (red) and waiting, for a VM: vm: 1 at copy_direct and copy_first_refused.
    const v = recorder();
    const vmPlan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: false,
      pairs: [
        direct('usb', 'source_unreachable'), refused('box', 'lokal', 'source_too_old', too), refused('drive', 'lokal', 'source_no_state'),
      ],
    };
    recordPlan(v.record, item('vms'), vmPlan, lookup);
    expect(v.steps).toEqual([
      {
        itemName: 'Windows 11', level: 'info', code: 'copy_direct',
        data: { sourceName: 'Lokale Platte', targetName: 'USB-Platte', targetKind: 'usb', reason: 'source_unreachable', vm: 1 },
      },
      {
        itemName: 'Windows 11', level: 'error', code: 'copy_first_refused',
        data: { sourceName: 'Lokale Platte', targetName: 'Storage Box', targetKind: 'storagebox', reason: 'source_too_old', stateTime: too, vm: 1 },
      },
      {
        itemName: 'Windows 11', level: 'error', code: 'copy_first_refused',
        data: { sourceName: 'Lokale Platte', targetName: 'OneDrive', targetKind: 'onedrive', reason: 'source_no_state', vm: 1 },
      },
    ]);
    expect(v.red).toEqual(['box', 'drive']);

    const w = recorder();
    recordPlan(w.record, item(), { sourceId: 'lokal', sourceInRun: false, pairs: [waiting('box', 'lokal')] }, lookup);
    expect(w.steps).toEqual([{
      itemName: 'Nextcloud', level: 'info', code: 'copy_waiting_source',
      data: { sourceName: 'Lokale Platte', targetName: 'Storage Box', targetKind: 'storagebox' },
    }]);
    expect(w.red).toEqual([]);
  });

  it('no step for the direct pair of the source itself', () => {
    const r = recorder();
    recordPlan(r.record, item(), { sourceId: 'lokal', sourceInRun: true, pairs: [direct('lokal', null), copyPlan('box', 'lokal', null)] }, lookup);
    expect(r.steps).toEqual([]);
    // Without a source (CP14): every pair direct without a reason, no step either.
    recordPlan(r.record, item(), { sourceId: null, sourceInRun: false, pairs: [direct('usb', null)] }, lookup);
    expect(r.steps).toEqual([]);
    expect(r.red).toEqual([]);
  });

  it('a target the store no longer holds gets no step', () => {
    const r = recorder();
    recordPlan(r.record, item(), { sourceId: 'lokal', sourceInRun: false, pairs: [refused('weg', 'lokal', 'source_no_state')] }, lookup);
    expect(r.steps).toEqual([]);
    expect(r.red).toEqual([]);
  });
});

describe('recordNotes', () => {
  it('writes copy_direct and copy_first_refused with source_failed, the refused pair red, vm: 1 for a VM', () => {
    const notes: CourseNote[] = [
      { code: 'copy_direct', targetId: 'usb', sourceId: 'lokal', reason: 'source_failed' },
      { code: 'copy_first_refused', targetId: 'box', sourceId: 'lokal', reason: 'source_failed' },
    ];
    const r = recorder();
    recordNotes(r.record, item(), notes, lookup);
    expect(r.steps).toEqual([
      {
        itemName: 'Nextcloud', level: 'info', code: 'copy_direct',
        data: { sourceName: 'Lokale Platte', targetName: 'USB-Platte', targetKind: 'usb', reason: 'source_failed' },
      },
      {
        itemName: 'Nextcloud', level: 'error', code: 'copy_first_refused',
        data: { sourceName: 'Lokale Platte', targetName: 'Storage Box', targetKind: 'storagebox', reason: 'source_failed' },
      },
    ]);
    expect(r.red).toEqual(['box']);

    const v = recorder();
    recordNotes(v.record, item('vms'), notes, lookup);
    expect(v.steps.map((step) => step.data['vm'])).toEqual([1, 1]);
  });
});

describe('resumePlan', () => {
  /** Facts of the run uploads for the Storage Box. */
  function uploadFacts(setup: { ticked?: string[]; pairs?: Record<string, PairState>; source?: SnapshotInfo[] | null }): EntryFacts {
    return {
      item: { id: 'e1d2c3b4', targetIds: setup.ticked ?? ['lokal', 'box'] },
      targets: ALL,
      run: [BOX],
      sourceReached: true,
      pair: (id) => setup.pairs?.[id] ?? null,
      states: (id) => (id === 'lokal' ? (setup.source === undefined ? [] : setup.source) : []),
      schedule: () => SUNDAYS,
      now: NOW,
    };
  }

  it('resumePlan copies the counting state of the source without freshness', () => {
    // A state of a month ago: far older than a rhythm of the box, copied all the same.
    const old = state(sid('a'), '2026-10-25T03:02:11+01:00');
    const newer = state(sid('c'), '2026-11-29T03:02:11+01:00');
    const facts = uploadFacts({ pairs: { lokal: pair('lokal', { lastSnapshotId: sid('a') }) }, source: [newer, old] });
    expect(resumePlan(facts, 'box')).toEqual({
      kind: 'copy',
      order: { itemId: 'e1d2c3b4', sourceId: 'lokal', targetId: 'box', state: { id: sid('a'), time: '2026-10-25T03:02:11+01:00' } },
    });
  });

  it('resumePlan without a counting state of the source: waiting', () => {
    // The counting state is no longer in the list (deleted), the list could not be read, or the pair has none.
    const deleted = uploadFacts({ pairs: { lokal: pair('lokal', { lastSnapshotId: sid('a') }) }, source: [state(sid('c'), '2026-11-29T03:02:11+01:00')] });
    expect(resumePlan(deleted, 'box')).toEqual({ kind: 'waiting', sourceId: 'lokal' });
    const unread = uploadFacts({ pairs: { lokal: pair('lokal', { lastSnapshotId: sid('a') }) }, source: null });
    expect(resumePlan(unread, 'box')).toEqual({ kind: 'waiting', sourceId: 'lokal' });
    expect(resumePlan(uploadFacts({}), 'box')).toEqual({ kind: 'waiting', sourceId: 'lokal' });
  });

  it('resumePlan when the target is the source now, or without a source: none', () => {
    // The Lokale Platte no longer ticked: the box is the source now.
    expect(resumePlan(uploadFacts({ ticked: ['box'] }), 'box')).toEqual({ kind: 'none' });
    // No ticked target the store holds.
    expect(resumePlan(uploadFacts({ ticked: ['weg'] }), 'box')).toEqual({ kind: 'none' });
  });
});

describe('entryFacts and the rhythm of a kind (Etappe 9, Design 5)', () => {
  const DAILY: Schedule = { kind: 'daily', time: '03:00' };

  it("a copy is too old by the rhythm of the entry's kind in the receiving target", async () => {
    // The counting state of the source is two days old at NOW: too old for a daily rhythm, fresh for one on Sundays.
    const counting = state(sid('a'), '2026-11-27T03:02:11+01:00');
    const asked: [string, string][] = [];
    /** The plan of the entry of `kind` for the USB-Platte, where only `dailyKind` is backed up daily (the rest on Sundays). */
    async function planFor(kind: Item['kind'], dailyKind: Item['kind']): Promise<PairPlan[]> {
      const f = fakes({ pairs: { lokal: pair('lokal', { lastSnapshotId: sid('a') }) }, lists: { lokal: [counting] } });
      f.deps.schedule = (target, which) => {
        asked.push([target.id, which]);
        return target.id === 'usb' && which === dailyKind ? DAILY : SUNDAYS;
      };
      return planEntry(await entryFacts(f.deps, item(kind, ['lokal', 'usb']), [USB], true, never)).pairs;
    }
    // Docker in the USB-Platte daily: the state is too old for it, the container is backed up there directly.
    expect(await planFor('docker', 'docker')).toMatchObject([{ kind: 'direct', targetId: 'usb', reason: 'source_too_old' }]);
    // Only the folders of the USB-Platte daily: Docker there is on Sundays, the state is copied.
    expect(await planFor('docker', 'folders')).toMatchObject([{ kind: 'copy', targetId: 'usb', sourceId: 'lokal', state: { id: sid('a') } }]);
    // A VM reads the rhythm of the VMs, never that of Docker.
    expect(await planFor('vms', 'docker')).toMatchObject([{ kind: 'copy', targetId: 'usb' }]);
    expect(await planFor('vms', 'vms')).toMatchObject([{ kind: 'direct', targetId: 'usb', reason: 'source_too_old' }]);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter(([targetId]) => targetId === 'usb').map(([, which]) => which)).toEqual(['docker', 'docker', 'vms', 'vms']);
  });
});
