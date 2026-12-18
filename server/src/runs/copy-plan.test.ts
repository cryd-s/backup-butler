import { describe, expect, it } from 'vitest';
import type { Schedule } from '../api-types.ts';
import { MANUAL_RHYTHM_MS } from '../limits.ts';
import type { SnapshotInfo } from '../restic/parse.ts';
import type { PairState } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import {
  copySource, countingState, directAllowed, type EntryFacts, type EntryPlan, findCopy, type GroupMemberPlan, needsHold,
  neverTried, type PairPlan, planEntry, planGroup, rhythmMs,
} from './copy-plan.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Sonntag, 29.11.2026, 04:10 (+01:00): the run of the Storage Box (sonntags 04:00) has just begun. */
const NOW = new Date('2026-11-29T04:10:00+01:00');

function target(id: string, kind: Target['kind'], createdAt: string): Target {
  return {
    id, name: id, kind, location: kind === 'local' || kind === 'usb' ? `/mnt/disks/${id}` : `${kind}:${id}`, repoId: id.padEnd(64, '0'),
    createdAt, usedBytes: null, lastPrunedAt: null, expectedStates: null, settings: {}, chunkerFrom: null, uploadLimitMbit: null,
    schedule: null, nextDueAt: null, lastScheduledAt: null, retention: { daily: 7, weekly: 4, monthly: 12 }, signin: null,
    checkedAt: null, missedAt: null,
    freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null,
    appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
    takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
    pruneFailures: 0, pruneFailedSince: null,
  };
}

// The owner's targets: the Storage Box is the oldest, then the Lokale Platte, then a USB-Platte, a NAS and OneDrive.
const BOX = target('box', 'storagebox', '2025-01-01T10:00:00.000Z');
const LOKAL = target('lokal', 'local', '2025-02-01T10:00:00.000Z');
const USB = target('usb', 'usb', '2025-03-01T10:00:00.000Z');
const NAS = target('nas', 'nas', '2025-04-01T10:00:00.000Z');
const DRIVE = target('drive', 'onedrive', '2025-05-01T10:00:00.000Z');
const ALL = [BOX, LOKAL, USB, NAS, DRIVE];

const SUNDAYS: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };

/** A full id of a state: 64 times one hex sign. */
function sid(sign: string): string {
  return sign.repeat(64);
}

function state(id: string, time: string, original?: string): SnapshotInfo {
  const info: SnapshotInfo = {
    id, time, tags: ['kind-container', 'item-nextcloud', 'name-Nextcloud'], paths: ['/mnt/user/appdata/nextcloud'], host: 'unraid-backup',
    summary: null, tree: sid('7'),
  };
  if (original !== undefined) info.original = original;
  return info;
}

function pair(targetId: string, fields: Partial<PairState> = {}): PairState {
  return {
    itemId: 'nextcloud', targetId, lastSuccessAt: null, lastDurationSeconds: null, lastResult: null, lastWarning: null,
    lastSnapshotId: null, firstComplete: false, upload: null, ...fields,
  };
}

/** A pair with a state that counts. */
function counted(targetId: string, snapshotId: string): PairState {
  return pair(targetId, { lastResult: 'ok', lastSnapshotId: snapshotId, lastSuccessAt: '2026-11-20T03:10:00.000Z', firstComplete: true });
}

/** A time as restic writes it: offset +01:00 and nanoseconds; Date.parse keeps the millisecond. */
function resticTime(ms: number, nanos = '000000'): string {
  return `${new Date(ms + HOUR).toISOString().slice(0, -1)}${nanos}+01:00`;
}

interface Setup {
  ticked?: string[];
  targets?: readonly Target[];
  run: readonly Target[];
  sourceReached?: boolean;
  pairs?: Record<string, PairState>;
  states?: Record<string, readonly SnapshotInfo[] | null>;
  schedules?: Record<string, Schedule | null>;
  combinable?: EntryFacts['combinable'];
}

function facts(setup: Setup): EntryFacts {
  const built: EntryFacts = {
    item: { id: 'nextcloud', targetIds: setup.ticked ?? ['lokal', 'box'] },
    targets: setup.targets ?? ALL,
    run: setup.run,
    sourceReached: setup.sourceReached ?? true,
    pair: (id) => setup.pairs?.[id] ?? null,
    states: (id) => (setup.states !== undefined && id in setup.states ? (setup.states[id] ?? null) : []),
    schedule: (id) => (setup.schedules !== undefined && id in setup.schedules ? (setup.schedules[id] ?? null) : SUNDAYS),
    now: NOW,
  };
  if (setup.combinable !== undefined) built.combinable = setup.combinable;
  return built;
}

function only(plan: EntryPlan): PairPlan {
  expect(plan.pairs).toHaveLength(1);
  return plan.pairs[0]!;
}

// States of Nextcloud in the Lokale Platte (Q) and in the Storage Box (T).
const Q_SUNDAY = state(sid('a'), '2026-11-29T03:02:11.482913506+01:00');
const Q_FRIDAY = state(sid('b'), '2026-11-27T03:02:09.120000001+01:00');
const Q_EIGHT_DAYS = state(sid('c'), '2026-11-21T03:02:10.5+01:00');
const T_LAST_SUNDAY = state(sid('d'), '2026-11-22T04:31:07.100200300+01:00');

describe('copySource', () => {
  it('home before internet, then the oldest', () => {
    // The Storage Box is the oldest, but over the internet; the Lokale Platte is older than the USB-Platte.
    expect(copySource({ targetIds: ['box', 'usb', 'lokal'] }, ALL)?.id).toBe('lokal');
    // A USB-Platte older than the Lokale Platte is the source.
    const olderUsb = { ...USB, createdAt: '2025-01-15T10:00:00.000Z' };
    expect(copySource({ targetIds: ['box', 'usb', 'lokal'] }, [BOX, LOKAL, olderUsb])?.id).toBe('usb');
    // A NAS counts as in the house.
    expect(copySource({ targetIds: ['box', 'drive', 'nas'] }, ALL)?.id).toBe('nas');
    // Only over the internet: the oldest.
    expect(copySource({ targetIds: ['drive', 'box'] }, ALL)?.id).toBe('box');
  });

  it('same createdAt: by id', () => {
    const a = target('aaa', 'local', '2025-02-01T10:00:00.000Z');
    const b = target('bbb', 'local', '2025-02-01T10:00:00.000Z');
    expect(copySource({ targetIds: ['bbb', 'aaa'] }, [b, a])?.id).toBe('aaa');
  });

  it('a ticked target the store no longer holds is skipped', () => {
    // 'gone' was ticked and removed; the Lokale Platte, older but not ticked, does not count either.
    expect(copySource({ targetIds: ['gone', 'usb', 'box'] }, ALL)?.id).toBe('usb');
  });

  it('nothing ticked: null', () => {
    expect(copySource({ targetIds: [] }, ALL)).toBeNull();
    expect(copySource({ targetIds: ['gone'] }, ALL)).toBeNull();
  });
});

describe('rhythmMs', () => {
  it('is the widest gap of the schedule without the slack', () => {
    expect(rhythmMs({ kind: 'daily', time: '03:00' })).toBe(DAY);
    expect(rhythmMs({ kind: 'weekdays', weekdays: [7], time: '04:00' })).toBe(7 * DAY);
    // Mo, Mi, Fr: the widest gap is Fr → Mo.
    expect(rhythmMs({ kind: 'weekdays', weekdays: [1, 3, 5], time: '04:00' })).toBe(3 * DAY);
    expect(rhythmMs({ kind: 'everyDays', days: 3, time: '04:00', from: '2026-11-01' })).toBe(72 * HOUR);
    expect(rhythmMs({ kind: 'monthly', day: 31, time: '04:00' })).toBe(31 * DAY);
  });

  it('manual and a damaged schedule: 24 h', () => {
    expect(rhythmMs({ kind: 'manual' })).toBe(MANUAL_RHYTHM_MS);
    expect(rhythmMs(null)).toBe(MANUAL_RHYTHM_MS);
    expect(MANUAL_RHYTHM_MS).toBe(DAY);
  });
});

describe('planEntry: freshness per schedule', () => {
  const schedules: [string, Schedule | null, number][] = [
    ['daily', { kind: 'daily', time: '03:00' }, DAY],
    ['weekdays, one day', { kind: 'weekdays', weekdays: [7], time: '04:00' }, 7 * DAY],
    ['weekdays, three days', { kind: 'weekdays', weekdays: [1, 3, 5], time: '04:00' }, 3 * DAY],
    ['every 3 days', { kind: 'everyDays', days: 3, time: '04:00', from: '2026-11-01' }, 3 * DAY],
    ['monthly on the 31st', { kind: 'monthly', day: 31, time: '04:00' }, 31 * DAY],
    ['by hand only', { kind: 'manual' }, DAY],
    ['damaged', null, DAY],
  ];

  function planWith(schedule: Schedule | null, sourceState: SnapshotInfo): PairPlan {
    return only(planEntry(facts({
      run: [BOX],
      pairs: { lokal: counted('lokal', sourceState.id), box: pair('box', { firstComplete: true, lastResult: 'ok' }) },
      states: { lokal: [sourceState] },
      schedules: { box: schedule },
    })));
  }

  for (const [name, schedule, rhythm] of schedules) {
    it(`${name}: a state just younger than the rhythm is copied`, () => {
      const young = state(sid('e'), resticTime(NOW.getTime() - rhythm + 1_000, '123456'));
      expect(planWith(schedule, young)).toEqual({
        kind: 'copy', targetId: 'box', sourceId: 'lokal', state: { id: young.id, time: young.time }, directAllowed: true,
      });
    });

    it(`${name}: a state exactly one rhythm old is too old: source_too_old with its time`, () => {
      const old = state(sid('e'), resticTime(NOW.getTime() - rhythm, '999999'));
      expect(Date.parse(old.time)).toBe(NOW.getTime() - rhythm);
      expect(planWith(schedule, old)).toEqual({ kind: 'direct', targetId: 'box', reason: 'source_too_old', stateTime: old.time });
    });
  }
});

describe('planEntry: the table „Frische, Beispiele“ (T = Storage Box, sonntags 04:00)', () => {
  const boxDone = counted('box', T_LAST_SUNDAY.id);

  it('So 03:02 in Q, last Sunday in T: copy', () => {
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: counted('lokal', Q_SUNDAY.id), box: boxDone },
      states: { lokal: [Q_SUNDAY, Q_FRIDAY], box: [T_LAST_SUNDAY] },
    }));
    expect(plan).toEqual({
      sourceId: 'lokal', sourceInRun: false,
      pairs: [{ kind: 'copy', targetId: 'box', sourceId: 'lokal', state: { id: Q_SUNDAY.id, time: Q_SUNDAY.time }, directAllowed: true }],
    });
    expect(needsHold(plan)).toBe(false);
  });

  it('Fr 03:02 in Q (Sa and So failed), last Sunday in T: copy of the state of Friday', () => {
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: { ...counted('lokal', Q_FRIDAY.id), lastResult: 'error' }, box: boxDone },
      states: { lokal: [Q_FRIDAY, Q_EIGHT_DAYS], box: [T_LAST_SUNDAY] },
    }));
    expect(only(plan)).toEqual({
      kind: 'copy', targetId: 'box', sourceId: 'lokal', state: { id: Q_FRIDAY.id, time: Q_FRIDAY.time }, directAllowed: true,
    });
  });

  it('eight days old in Q, last Sunday in T: direct, source_too_old', () => {
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: counted('lokal', Q_EIGHT_DAYS.id), box: boxDone },
      states: { lokal: [Q_EIGHT_DAYS], box: [T_LAST_SUNDAY] },
    }));
    expect(only(plan)).toEqual({ kind: 'direct', targetId: 'box', reason: 'source_too_old', stateTime: Q_EIGHT_DAYS.time });
    expect(needsHold(plan)).toBe(true);
  });

  it('none in Q, none in T over the internet, the source failed: refused, source_no_state', () => {
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: pair('lokal', { lastResult: 'error' }) }, states: { lokal: [], box: [] },
    }));
    expect(only(plan)).toEqual({ kind: 'refused', targetId: 'box', sourceId: 'lokal', reason: 'source_no_state' });
    expect(needsHold(plan)).toBe(false);
  });

  it('So 03:02 in both (already copied, a second run by hand): present', () => {
    // The copy in T has the same moment, written in UTC: compared through Date.parse, never as text (CP23).
    const copied = state(sid('f'), '2026-11-29T02:02:11.482913506Z', Q_SUNDAY.id);
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: counted('lokal', Q_SUNDAY.id), box: counted('box', copied.id) },
      states: { lokal: [Q_SUNDAY], box: [T_LAST_SUNDAY, copied] },
    }));
    expect(only(plan)).toEqual({ kind: 'present', targetId: 'box', sourceId: 'lokal', stateTime: copied.time, directAllowed: true });
    expect(needsHold(plan)).toBe(false);
  });
});

describe('planEntry: the source in the run', () => {
  it('source in the run: exactly the source is direct, every other target a copy with state null', () => {
    const plan = planEntry(facts({ ticked: ['lokal', 'box', 'drive'], run: [LOKAL, BOX, DRIVE] }));
    expect(plan).toEqual({
      sourceId: 'lokal', sourceInRun: true,
      pairs: [
        { kind: 'direct', targetId: 'lokal', reason: null },
        { kind: 'copy', targetId: 'box', sourceId: 'lokal', state: null, directAllowed: false },
        { kind: 'copy', targetId: 'drive', sourceId: 'lokal', state: null, directAllowed: false },
      ],
    });
    expect(plan.pairs.filter((p) => p.kind === 'direct')).toHaveLength(1);
  });

  it('source in the run and combinable false: that target direct not_combinable', () => {
    const plan = planEntry(facts({
      ticked: ['lokal', 'box', 'drive'], run: [LOKAL, BOX, DRIVE], combinable: (_source, dest) => dest.kind !== 'onedrive',
    }));
    expect(plan.pairs).toEqual([
      { kind: 'direct', targetId: 'lokal', reason: null },
      { kind: 'copy', targetId: 'box', sourceId: 'lokal', state: null, directAllowed: false },
      { kind: 'direct', targetId: 'drive', reason: 'not_combinable' },
    ]);
  });

  it('the run only reaches the source: one direct pair', () => {
    const plan = planEntry(facts({ run: [LOKAL] }));
    expect(plan).toEqual({ sourceId: 'lokal', sourceInRun: true, pairs: [{ kind: 'direct', targetId: 'lokal', reason: null }] });
  });
});

describe('planEntry: the source not in the run', () => {
  const boxDone = pair('box', { firstComplete: true, lastResult: 'ok' });

  it('source not reached: source_unreachable; a USB-Platte as source: source_usb_missing', () => {
    const lokal = planEntry(facts({ run: [BOX], sourceReached: false, pairs: { lokal: counted('lokal', Q_SUNDAY.id), box: boxDone } }));
    expect(only(lokal)).toEqual({ kind: 'direct', targetId: 'box', reason: 'source_unreachable' });

    const usb = planEntry(facts({ ticked: ['usb', 'box'], run: [BOX], sourceReached: false, pairs: { usb: counted('usb', Q_SUNDAY.id), box: boxDone } }));
    expect(usb.sourceId).toBe('usb');
    expect(only(usb)).toEqual({ kind: 'direct', targetId: 'box', reason: 'source_usb_missing' });
  });

  it('the list of the source not read: source_unreachable', () => {
    const plan = planEntry(facts({ run: [BOX], pairs: { lokal: counted('lokal', Q_SUNDAY.id), box: boxDone }, states: { lokal: null } }));
    expect(only(plan)).toEqual({ kind: 'direct', targetId: 'box', reason: 'source_unreachable' });
  });

  it('no counting state: source_no_state', () => {
    // The source has states in its list, but none counts (the pair has no lastSnapshotId).
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: pair('lokal', { lastResult: 'error' }), box: boxDone }, states: { lokal: [Q_SUNDAY] },
    }));
    expect(only(plan)).toEqual({ kind: 'direct', targetId: 'box', reason: 'source_no_state' });
  });

  it('a state in the database that is missing from the list of the source: source_no_state', () => {
    // lastSnapshotId names a state the owner removed under „Stände löschen“; older good states are still there.
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: counted('lokal', Q_SUNDAY.id), box: boxDone }, states: { lokal: [Q_FRIDAY, Q_EIGHT_DAYS] },
    }));
    expect(only(plan)).toEqual({ kind: 'direct', targetId: 'box', reason: 'source_no_state' });
  });

  it('only the counting state is copied, never the newest of the list', () => {
    // Sunday's state of the VM is incomplete (KD43): it never became lastSnapshotId; Friday's counts.
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: counted('lokal', Q_FRIDAY.id), box: boxDone }, states: { lokal: [Q_SUNDAY, Q_FRIDAY] },
    }));
    expect(only(plan)).toEqual({
      kind: 'copy', targetId: 'box', sourceId: 'lokal', state: { id: Q_FRIDAY.id, time: Q_FRIDAY.time }, directAllowed: true,
    });
  });

  it('present when the state in T has the same time', () => {
    const same = state(sid('9'), '2026-11-27T02:02:09.120Z');
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: counted('lokal', Q_FRIDAY.id), box: counted('box', same.id) },
      states: { lokal: [Q_FRIDAY], box: [same] },
    }));
    expect(only(plan)).toEqual({ kind: 'present', targetId: 'box', sourceId: 'lokal', stateTime: same.time, directAllowed: true });
  });

  it('present when the state in T is younger', () => {
    // T backed up directly on Saturday, after the state of Friday in Q.
    const saturday = state(sid('8'), '2026-11-28T03:30:00.000000001+01:00');
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: counted('lokal', Q_FRIDAY.id), box: counted('box', saturday.id) },
      states: { lokal: [Q_FRIDAY], box: [saturday] },
    }));
    expect(only(plan)).toEqual({ kind: 'present', targetId: 'box', sourceId: 'lokal', stateTime: saturday.time, directAllowed: true });
  });

  it('the state of T in the database but not in its list: copy', () => {
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: counted('lokal', Q_FRIDAY.id), box: counted('box', sid('9')) },
      states: { lokal: [Q_FRIDAY], box: [T_LAST_SUNDAY] },
    }));
    expect(only(plan)).toEqual({
      kind: 'copy', targetId: 'box', sourceId: 'lokal', state: { id: Q_FRIDAY.id, time: Q_FRIDAY.time }, directAllowed: true,
    });
  });

  it('the list of T not read: copy', () => {
    const plan = planEntry(facts({
      run: [BOX], pairs: { lokal: counted('lokal', Q_FRIDAY.id), box: counted('box', Q_FRIDAY.id) },
      states: { lokal: [Q_FRIDAY], box: null },
    }));
    expect(only(plan)).toEqual({
      kind: 'copy', targetId: 'box', sourceId: 'lokal', state: { id: Q_FRIDAY.id, time: Q_FRIDAY.time }, directAllowed: true,
    });
  });

  it('decides each target of the run on its own, in the order of the run', () => {
    // NAS (daily) has a state too old for it; the Storage Box (Sundays) still gets a copy of Friday.
    const plan = planEntry(facts({
      ticked: ['lokal', 'nas', 'box'], run: [NAS, BOX],
      pairs: { lokal: counted('lokal', Q_FRIDAY.id), box: boxDone },
      states: { lokal: [Q_FRIDAY] },
      schedules: { nas: { kind: 'daily', time: '02:00' }, box: SUNDAYS },
    }));
    expect(plan.pairs).toEqual([
      { kind: 'direct', targetId: 'nas', reason: 'source_too_old', stateTime: Q_FRIDAY.time },
      { kind: 'copy', targetId: 'box', sourceId: 'lokal', state: { id: Q_FRIDAY.id, time: Q_FRIDAY.time }, directAllowed: true },
    ]);
  });

  it('planEntry: every copy and present says whether a direct backup would be allowed', () => {
    // Not in the run: a USB-Platte in the house, OneDrive without a pair, the Storage Box with firstComplete but no
    // counting state, a NAS that already counts Saturday's state.
    const saturday = state(sid('8'), '2026-11-28T03:30:00.000000001+01:00');
    const plan = planEntry(facts({
      ticked: ['lokal', 'usb', 'nas', 'box', 'drive'], run: [USB, NAS, BOX, DRIVE],
      pairs: { lokal: counted('lokal', Q_FRIDAY.id), nas: counted('nas', saturday.id), box: boxDone },
      states: { lokal: [Q_FRIDAY], nas: [saturday] },
    }));
    const friday = { id: Q_FRIDAY.id, time: Q_FRIDAY.time };
    expect(plan.pairs).toEqual([
      { kind: 'copy', targetId: 'usb', sourceId: 'lokal', state: friday, directAllowed: true },
      { kind: 'present', targetId: 'nas', sourceId: 'lokal', stateTime: saturday.time, directAllowed: true },
      { kind: 'copy', targetId: 'box', sourceId: 'lokal', state: friday, directAllowed: true },
      { kind: 'copy', targetId: 'drive', sourceId: 'lokal', state: friday, directAllowed: false },
    ]);

    // The source in the run (state null): the same rule.
    const inRun = planEntry(facts({ ticked: ['lokal', 'usb', 'box', 'drive'], run: [LOKAL, USB, BOX, DRIVE], pairs: { box: boxDone } }));
    expect(inRun.pairs).toEqual([
      { kind: 'direct', targetId: 'lokal', reason: null },
      { kind: 'copy', targetId: 'usb', sourceId: 'lokal', state: null, directAllowed: true },
      { kind: 'copy', targetId: 'box', sourceId: 'lokal', state: null, directAllowed: true },
      { kind: 'copy', targetId: 'drive', sourceId: 'lokal', state: null, directAllowed: false },
    ]);
  });
});

describe('planEntry: Regel E', () => {
  it('a target in the house: direct', () => {
    // A USB-Platte with no state at all may be backed up directly.
    const plan = planEntry(facts({ ticked: ['lokal', 'usb'], run: [USB], sourceReached: false }));
    expect(only(plan)).toEqual({ kind: 'direct', targetId: 'usb', reason: 'source_unreachable' });
  });

  it('over the internet with firstComplete: direct', () => {
    const plan = planEntry(facts({ run: [BOX], sourceReached: false, pairs: { box: pair('box', { firstComplete: true, lastResult: 'error' }) } }));
    expect(only(plan)).toEqual({ kind: 'direct', targetId: 'box', reason: 'source_unreachable' });
  });

  it('over the internet without firstComplete: refused', () => {
    const plan = planEntry(facts({
      run: [BOX], sourceReached: false,
      pairs: { lokal: counted('lokal', Q_SUNDAY.id), box: pair('box', { lastResult: 'error', upload: { doneBytes: 10, totalBytes: 100, rateBytesPerSecond: null, progressAt: null } }) },
    }));
    expect(only(plan)).toEqual({ kind: 'refused', targetId: 'box', sourceId: 'lokal', reason: 'source_unreachable' });
    expect(needsHold(plan)).toBe(false);
  });

  it('a source over the internet (no target in the house) in the run: direct', () => {
    const plan = planEntry(facts({ ticked: ['drive', 'box'], run: [BOX, DRIVE] }));
    expect(plan).toEqual({
      sourceId: 'box', sourceInRun: true,
      pairs: [{ kind: 'direct', targetId: 'box', reason: null }, { kind: 'copy', targetId: 'drive', sourceId: 'box', state: null, directAllowed: false }],
    });
  });

  it('not_combinable is direct even over the internet without a state', () => {
    const plan = planEntry(facts({ ticked: ['lokal', 'drive'], run: [DRIVE], combinable: () => false }));
    expect(only(plan)).toEqual({ kind: 'direct', targetId: 'drive', reason: 'not_combinable' });
  });
});

describe('planEntry: waiting for the source (CL1)', () => {
  it('source_no_state, source never tried, target over the internet without a state: waiting', () => {
    // No pair of the source yet, and a pair whose fields are all empty: both never tried.
    for (const sourcePair of [undefined, pair('lokal')]) {
      const plan = planEntry(facts({ run: [BOX], pairs: sourcePair === undefined ? {} : { lokal: sourcePair } }));
      expect(only(plan)).toEqual({ kind: 'waiting', targetId: 'box', sourceId: 'lokal' });
      expect(needsHold(plan)).toBe(false);
    }
  });

  it('the source tried and failed: refused', () => {
    const plan = planEntry(facts({ run: [BOX], pairs: { lokal: pair('lokal', { lastResult: 'error' }) } }));
    expect(only(plan)).toEqual({ kind: 'refused', targetId: 'box', sourceId: 'lokal', reason: 'source_no_state' });
  });

  it('the source with a begun first upload counts as tried: refused', () => {
    // Only targets over the internet: the Storage Box is the source and its first upload has begun.
    const begun = pair('box', { upload: { doneBytes: 1_000, totalBytes: 50_000, rateBytesPerSecond: 100, progressAt: '2026-11-28T03:00:00.000Z' } });
    const plan = planEntry(facts({ ticked: ['box', 'drive'], run: [DRIVE], pairs: { box: begun } }));
    expect(only(plan)).toEqual({ kind: 'refused', targetId: 'drive', sourceId: 'box', reason: 'source_no_state' });
  });

  it('source_too_old over the internet without a state: refused, never waiting', () => {
    const plan = planEntry(facts({ run: [BOX], pairs: { lokal: counted('lokal', Q_EIGHT_DAYS.id) }, states: { lokal: [Q_EIGHT_DAYS] } }));
    expect(only(plan)).toEqual({ kind: 'refused', targetId: 'box', sourceId: 'lokal', reason: 'source_too_old', stateTime: Q_EIGHT_DAYS.time });
  });

  it('source_unreachable over the internet without a state and a source never tried: refused, never waiting', () => {
    const plan = planEntry(facts({ run: [BOX], sourceReached: false }));
    expect(only(plan)).toEqual({ kind: 'refused', targetId: 'box', sourceId: 'lokal', reason: 'source_unreachable' });
  });

  it('source_no_state, source never tried, target in the house: direct, never waiting', () => {
    // A new container ticks the Lokale Platte and the USB-Platte; the USB-Platte runs first (Regel E before CL1).
    const plan = planEntry(facts({ ticked: ['lokal', 'usb'], run: [USB] }));
    expect(only(plan)).toEqual({ kind: 'direct', targetId: 'usb', reason: 'source_no_state' });
  });

  it('source_no_state, source never tried, target over the internet with firstComplete: direct, never waiting', () => {
    // The entry had only the Storage Box and got the Lokale Platte as its new source, never tried yet.
    const plan = planEntry(facts({ run: [BOX], pairs: { box: pair('box', { firstComplete: true, lastResult: 'ok', lastSnapshotId: sid('d') }) } }));
    expect(only(plan)).toEqual({ kind: 'direct', targetId: 'box', reason: 'source_no_state' });
  });
});

describe('planEntry: no source', () => {
  it('no source: every pair direct without a reason', () => {
    // The run still backs up into a target it had at its start; the store holds no ticked target any more.
    const gone = target('gone', 'storagebox', '2024-01-01T10:00:00.000Z');
    const plan = planEntry(facts({ ticked: ['gone'], targets: [LOKAL, BOX], run: [gone] }));
    expect(plan).toEqual({ sourceId: null, sourceInRun: false, pairs: [{ kind: 'direct', targetId: 'gone', reason: null }] });

    const none = planEntry(facts({ ticked: [], run: [LOKAL, BOX] }));
    expect(none).toEqual({
      sourceId: null, sourceInRun: false,
      pairs: [{ kind: 'direct', targetId: 'lokal', reason: null }, { kind: 'direct', targetId: 'box', reason: null }],
    });
  });
});

describe('planGroup', () => {
  function member(name: string, pairs: PairPlan[]): GroupMemberPlan {
    return { itemId: name.toLowerCase(), name, plan: { sourceId: 'lokal', sourceInRun: false, pairs } };
  }
  const copyBox: PairPlan = { kind: 'copy', targetId: 'box', sourceId: 'lokal', state: { id: Q_FRIDAY.id, time: Q_FRIDAY.time }, directAllowed: true };
  const tooOldBox: PairPlan = { kind: 'direct', targetId: 'box', reason: 'source_too_old', stateTime: Q_EIGHT_DAYS.time };

  it('one member too old makes every member direct for that target, with group and the name', () => {
    const members = [member('Nextcloud', [copyBox]), member('MariaDB', [tooOldBox]), member('Redis', [copyBox])];
    const before = structuredClone(members);
    const planned = planGroup(members);
    expect(planned).toEqual([
      member('Nextcloud', [{ kind: 'direct', targetId: 'box', reason: 'group', by: 'MariaDB' }]),
      member('MariaDB', [tooOldBox]),
      member('Redis', [{ kind: 'direct', targetId: 'box', reason: 'group', by: 'MariaDB' }]),
    ]);
    expect(planned.every((one) => needsHold(one.plan))).toBe(true);
    // New plans: the given ones stay as they were.
    expect(members).toEqual(before);
  });

  it('by names the first member with direct, in the given order', () => {
    const planned = planGroup([
      member('Nextcloud', [copyBox]), member('MariaDB', [tooOldBox]), member('Redis', [{ kind: 'direct', targetId: 'box', reason: 'source_no_state' }]),
    ]);
    expect(planned[0]!.plan.pairs).toEqual([{ kind: 'direct', targetId: 'box', reason: 'group', by: 'MariaDB' }]);
    expect(planned[2]!.plan.pairs).toEqual([{ kind: 'direct', targetId: 'box', reason: 'source_no_state' }]);
  });

  it('present members become direct too', () => {
    const present: PairPlan = { kind: 'present', targetId: 'box', sourceId: 'lokal', stateTime: Q_FRIDAY.time, directAllowed: true };
    const planned = planGroup([member('Nextcloud', [present]), member('MariaDB', [tooOldBox])]);
    expect(planned[0]!.plan.pairs).toEqual([{ kind: 'direct', targetId: 'box', reason: 'group', by: 'MariaDB' }]);
  });

  it('a refused or waiting member stays and alone holds nobody', () => {
    const refused: PairPlan = { kind: 'refused', targetId: 'box', sourceId: 'lokal', reason: 'source_no_state' };
    const waiting: PairPlan = { kind: 'waiting', targetId: 'box', sourceId: 'lokal' };

    const alone = [member('Nextcloud', [copyBox]), member('MariaDB', [refused]), member('Redis', [waiting])];
    expect(planGroup(alone)).toEqual(alone);
    expect(planGroup(alone).some((one) => needsHold(one.plan))).toBe(false);

    // With a member that is direct anyway, refused and waiting still stay (CP10).
    const withDirect = planGroup([member('Nextcloud', [tooOldBox]), member('MariaDB', [refused]), member('Redis', [waiting])]);
    expect(withDirect[1]!.plan.pairs).toEqual([refused]);
    expect(withDirect[2]!.plan.pairs).toEqual([waiting]);
  });

  it('without a direct member nothing changes', () => {
    const present: PairPlan = { kind: 'present', targetId: 'box', sourceId: 'lokal', stateTime: Q_FRIDAY.time, directAllowed: true };
    const members = [member('Nextcloud', [copyBox]), member('MariaDB', [present])];
    expect(planGroup(members)).toEqual(members);
  });

  it('members with different targets: only the target with a direct member changes', () => {
    const copyDrive: PairPlan = {
      kind: 'copy', targetId: 'drive', sourceId: 'lokal', state: { id: Q_FRIDAY.id, time: Q_FRIDAY.time }, directAllowed: true,
    };
    const directDrive: PairPlan = { kind: 'direct', targetId: 'drive', reason: 'source_no_state' };
    const planned = planGroup([member('Nextcloud', [copyBox, copyDrive]), member('MariaDB', [directDrive]), member('Redis', [copyBox])]);
    expect(planned).toEqual([
      member('Nextcloud', [copyBox, { kind: 'direct', targetId: 'drive', reason: 'group', by: 'MariaDB' }]),
      member('MariaDB', [directDrive]),
      member('Redis', [copyBox]),
    ]);
  });

  it('works on plans planEntry made: MariaDB too old for the Storage Box holds Nextcloud for it too', () => {
    const shared = { run: [BOX] as const, states: { lokal: [Q_FRIDAY, Q_EIGHT_DAYS] } };
    const nextcloud = planEntry(facts({ ...shared, pairs: { lokal: counted('lokal', Q_FRIDAY.id), box: counted('box', sid('0')) } }));
    const mariadb = planEntry(facts({ ...shared, pairs: { lokal: counted('lokal', Q_EIGHT_DAYS.id), box: counted('box', sid('0')) } }));
    expect(needsHold(nextcloud)).toBe(false);
    const planned = planGroup([{ itemId: 'nextcloud', name: 'Nextcloud', plan: nextcloud }, { itemId: 'mariadb', name: 'MariaDB', plan: mariadb }]);
    expect(planned.map((one) => one.plan.pairs)).toEqual([
      [{ kind: 'direct', targetId: 'box', reason: 'group', by: 'MariaDB' }],
      [{ kind: 'direct', targetId: 'box', reason: 'source_too_old', stateTime: Q_EIGHT_DAYS.time }],
    ]);
  });

  // Nextcloud ticks the Lokale Platte (ok, firstComplete) and the Storage Box; MariaDB ticks only the Storage Box, its
  // source. A run of both targets backs MariaDB up directly into the Storage Box (CL11).
  function mixedGroup(nextcloudBox: PairState | undefined): GroupMemberPlan[] {
    const lokalDone = counted('lokal', Q_SUNDAY.id);
    const nextcloud = planEntry(facts({
      ticked: ['lokal', 'box'], run: [LOKAL, BOX], pairs: nextcloudBox === undefined ? { lokal: lokalDone } : { lokal: lokalDone, box: nextcloudBox },
    }));
    const mariadb = planEntry(facts({ ticked: ['box'], run: [BOX] }));
    return planGroup([{ itemId: 'nextcloud', name: 'Nextcloud', plan: nextcloud }, { itemId: 'mariadb', name: 'MariaDB', plan: mariadb }]);
  }

  it('planGroup: a first copy over the internet in a group that is held for T stays a copy, never direct', () => {
    const planned = mixedGroup(undefined);
    expect(planned.map((one) => one.plan.pairs)).toEqual([
      [{ kind: 'direct', targetId: 'lokal', reason: null }, { kind: 'copy', targetId: 'box', sourceId: 'lokal', state: null, directAllowed: false }],
      [{ kind: 'direct', targetId: 'box', reason: null }],
    ]);
  });

  it('planGroup: the same group once the first copy is complete: Nextcloud\'s source is in the run, the Box stays a copy of this hold (M1)', () => {
    // Review M1: a `group` direct would become a copy of the Lokale Platte in the hold anyway (CP33), after a step
    // „MariaDB lässt sich nicht kopieren" that would not hold for Nextcloud.
    const planned = mixedGroup(counted('box', sid('0')));
    expect(planned.map((one) => one.plan.pairs)).toEqual([
      [{ kind: 'direct', targetId: 'lokal', reason: null }, { kind: 'copy', targetId: 'box', sourceId: 'lokal', state: null, directAllowed: true }],
      [{ kind: 'direct', targetId: 'box', reason: null }],
    ]);
  });

  it('planGroup: a member whose source is in the run keeps its copies, also into a target in the house (M1)', () => {
    // Nextcloud: Lokale Platte (source) and USB-Platte; MariaDB: only the USB-Platte, its source. Both in the run.
    const nextcloud = planEntry(facts({ ticked: ['lokal', 'usb'], run: [LOKAL, USB] }));
    const mariadb = planEntry(facts({ ticked: ['usb'], run: [USB] }));
    const planned = planGroup([{ itemId: 'nextcloud', name: 'Nextcloud', plan: nextcloud }, { itemId: 'mariadb', name: 'MariaDB', plan: mariadb }]);
    expect(planned.map((one) => one.plan.pairs)).toEqual([
      [{ kind: 'direct', targetId: 'lokal', reason: null }, { kind: 'copy', targetId: 'usb', sourceId: 'lokal', state: null, directAllowed: true }],
      [{ kind: 'direct', targetId: 'usb', reason: null }],
    ]);
    // The member is held all the same, for its source.
    expect(needsHold(planned[0]!.plan)).toBe(true);
  });

  it('planGroup: a target in the house turns a copy into direct with reason group as before', () => {
    // The USB-Platte has no pair of either member: in the house, Regel E allows a direct backup anyway.
    const shared = { ticked: ['lokal', 'usb'], run: [USB] as const, states: { lokal: [Q_FRIDAY, Q_EIGHT_DAYS] } };
    const nextcloud = planEntry(facts({ ...shared, pairs: { lokal: counted('lokal', Q_FRIDAY.id) } }));
    const mariadb = planEntry(facts({ ...shared, pairs: { lokal: counted('lokal', Q_EIGHT_DAYS.id) } }));
    expect(only(nextcloud)).toEqual({
      kind: 'copy', targetId: 'usb', sourceId: 'lokal', state: { id: Q_FRIDAY.id, time: Q_FRIDAY.time }, directAllowed: true,
    });
    const planned = planGroup([{ itemId: 'nextcloud', name: 'Nextcloud', plan: nextcloud }, { itemId: 'mariadb', name: 'MariaDB', plan: mariadb }]);
    expect(planned.map((one) => one.plan.pairs)).toEqual([
      [{ kind: 'direct', targetId: 'usb', reason: 'group', by: 'MariaDB' }],
      [{ kind: 'direct', targetId: 'usb', reason: 'source_too_old', stateTime: Q_EIGHT_DAYS.time }],
    ]);
  });
});

describe('needsHold', () => {
  it('needsHold is true only with a direct pair', () => {
    const plans: [PairPlan, boolean][] = [
      [{ kind: 'direct', targetId: 'box', reason: null }, true],
      [{ kind: 'copy', targetId: 'box', sourceId: 'lokal', state: null, directAllowed: false }, false],
      [{ kind: 'present', targetId: 'box', sourceId: 'lokal', stateTime: Q_FRIDAY.time, directAllowed: true }, false],
      [{ kind: 'refused', targetId: 'box', sourceId: 'lokal', reason: 'source_no_state' }, false],
      [{ kind: 'waiting', targetId: 'box', sourceId: 'lokal' }, false],
    ];
    for (const [one, holds] of plans) expect(needsHold({ sourceId: 'lokal', sourceInRun: false, pairs: [one] }), one.kind).toBe(holds);
    expect(needsHold({ sourceId: null, sourceInRun: false, pairs: [] })).toBe(false);
  });
});

describe('directAllowed', () => {
  it('allows the source, a target in the house, and one over the internet with a complete state', () => {
    // The source, even over the internet without a pair.
    expect(directAllowed(BOX, null, 'box')).toBe(true);
    // In the house.
    expect(directAllowed(LOKAL, null, 'box')).toBe(true);
    expect(directAllowed(USB, pair('usb'), 'lokal')).toBe(true);
    expect(directAllowed(NAS, null, 'lokal')).toBe(true);
    // Over the internet: only with firstComplete.
    expect(directAllowed(BOX, pair('box', { firstComplete: true }), 'lokal')).toBe(true);
    expect(directAllowed(BOX, pair('box', { lastResult: 'error' }), 'lokal')).toBe(false);
    // No pair.
    expect(directAllowed(DRIVE, null, 'lokal')).toBe(false);
    expect(directAllowed(DRIVE, null, null)).toBe(false);
  });
});

describe('neverTried', () => {
  it('no pair, or no result, no state and no upload', () => {
    expect(neverTried(null)).toBe(true);
    expect(neverTried(pair('lokal'))).toBe(true);
    expect(neverTried(pair('lokal', { lastResult: 'error' }))).toBe(false);
    expect(neverTried(pair('lokal', { lastSnapshotId: Q_FRIDAY.id }))).toBe(false);
    expect(neverTried(pair('lokal', { upload: { doneBytes: 0, totalBytes: null, rateBytesPerSecond: null, progressAt: null } }))).toBe(false);
  });
});

describe('countingState', () => {
  it('the entry of the list with lastSnapshotId; null without pair, id or list', () => {
    expect(countingState(counted('lokal', Q_FRIDAY.id), [Q_SUNDAY, Q_FRIDAY])).toBe(Q_FRIDAY);
    expect(countingState(null, [Q_FRIDAY])).toBeNull();
    expect(countingState(pair('lokal'), [Q_FRIDAY])).toBeNull();
    expect(countingState(counted('lokal', Q_FRIDAY.id), null)).toBeNull();
    expect(countingState(counted('lokal', Q_FRIDAY.id), [Q_SUNDAY])).toBeNull();
  });
});

describe('findCopy', () => {
  it('findCopy matches original, never the time alone', () => {
    // A state of the same time without original (a direct backup) is not a copy of it.
    const sameTime = state(sid('1'), Q_FRIDAY.time);
    const copy = state(sid('2'), Q_FRIDAY.time, Q_FRIDAY.id);
    expect(findCopy([sameTime, copy], Q_FRIDAY.id)).toBe(copy);
    expect(findCopy([sameTime], Q_FRIDAY.id)).toBeNull();
    expect(findCopy([state(sid('3'), Q_FRIDAY.time, Q_SUNDAY.id)], Q_FRIDAY.id)).toBeNull();
  });

  it('two copies of the same state: the newest', () => {
    const older = state(sid('4'), '2026-11-27T03:02:09.120000001+01:00', Q_FRIDAY.id);
    const newer = state(sid('5'), '2026-11-27T02:02:09.121Z', Q_FRIDAY.id);
    expect(findCopy([newer, older], Q_FRIDAY.id)).toBe(newer);
    expect(findCopy([older, newer], Q_FRIDAY.id)).toBe(newer);
    // The same moment: the higher id, whatever the order of the list.
    const twin = state(sid('6'), older.time, Q_FRIDAY.id);
    expect(findCopy([older, twin], Q_FRIDAY.id)).toBe(twin);
    expect(findCopy([twin, older], Q_FRIDAY.id)).toBe(twin);
  });

  it('none: null', () => {
    expect(findCopy([], Q_FRIDAY.id)).toBeNull();
  });
});
