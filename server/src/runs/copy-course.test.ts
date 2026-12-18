import { describe, expect, it } from 'vitest';
import type { CopyDirectReason } from '../api-types.ts';
import type { PairState } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import { type CourseNote, DirectCourse, type DirectCourseDeps } from './copy-course.ts';
import type { EntryPlan, PairPlan } from './copy-plan.ts';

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

// The source is the Lokale Platte; a USB-Platte and a NAS are in the house, the Storage Box and OneDrive over the internet.
const LOKAL = target('lokal', 'local', '2025-02-01T10:00:00.000Z');
const USB = target('usb', 'usb', '2025-03-01T10:00:00.000Z');
const NAS = target('nas', 'nas', '2025-04-01T10:00:00.000Z');
const BOX = target('box', 'storagebox', '2025-01-01T10:00:00.000Z');
const DRIVE = target('drive', 'onedrive', '2025-05-01T10:00:00.000Z');
const ALL = [LOKAL, USB, NAS, BOX, DRIVE];

function sid(sign: string): string {
  return sign.repeat(64);
}

function pair(targetId: string, fields: Partial<PairState> = {}): PairState {
  return {
    itemId: 'nextcloud', targetId, lastSuccessAt: null, lastDurationSeconds: null, lastResult: null, lastWarning: null,
    lastSnapshotId: null, firstComplete: false, upload: null, ...fields,
  };
}

// The kinds of PairPlan, each built in one place.
const direct = (targetId: string, reason: CopyDirectReason | null = null): PairPlan => ({ kind: 'direct', targetId, reason });
function copyPlan(targetId: string, sourceId: string, state: { id: string; time: string } | null, directAllowed = true): PairPlan {
  return { kind: 'copy', targetId, sourceId, state, directAllowed };
}
function presentPlan(targetId: string, sourceId: string, stateTime: string, directAllowed = true): PairPlan {
  return { kind: 'present', targetId, sourceId, stateTime, directAllowed };
}
const refused = (targetId: string, sourceId: string, reason: CopyDirectReason): PairPlan => ({ kind: 'refused', targetId, sourceId, reason });
const waiting = (targetId: string, sourceId: string): PairPlan => ({ kind: 'waiting', targetId, sourceId });

interface Setup {
  pairs?: Record<string, PairState>;
  targets?: readonly Target[];
  combinable?: DirectCourseDeps['combinable'];
}

function course(plan: EntryPlan, setup: Setup = {}): DirectCourse {
  const targets = setup.targets ?? ALL;
  const deps: DirectCourseDeps = {
    itemId: 'nextcloud',
    pair: (id) => setup.pairs?.[id] ?? null,
    target: (id) => targets.find((t) => t.id === id) ?? null,
  };
  if (setup.combinable !== undefined) deps.combinable = setup.combinable;
  return new DirectCourse(plan, deps);
}

/** The plan with the source (Lokale Platte) in the run and copies into the others. */
function withSource(...others: string[]): EntryPlan {
  return { sourceId: 'lokal', sourceInRun: true, pairs: [direct('lokal'), ...others.map((id) => copyPlan(id, 'lokal', null))] };
}

const order = (sourceId: string, targetId: string, id: string, time: string | null = null) =>
  ({ itemId: 'nextcloud', sourceId, targetId, state: { id, time } });

describe('DirectCourse', () => {
  it('the source in the run is backed up first and its success turns every other target into a copy of that state', () => {
    const c = course(withSource('usb', 'box'));
    expect(c.next()).toBe('lokal');
    expect(c.ended('lokal', { kind: 'stored', snapshotId: sid('a') })).toEqual([]);
    // One hold, one backup: nothing more to back up directly.
    expect(c.next()).toBeNull();
    expect(c.settle()).toEqual({
      orders: [order('lokal', 'usb', sid('a')), order('lokal', 'box', sid('a'))],
      red: [],
    });
  });

  it('a failure at the source turns waiting copies into direct with source_failed when allowed, else refused, with their notes', () => {
    // USB-Platte in the house: direct. Storage Box without a complete state: refused. OneDrive complete: direct.
    const c = course(withSource('usb', 'box', 'drive'), { pairs: { drive: pair('drive', { firstComplete: true }) } });
    expect(c.next()).toBe('lokal');
    // The refusal at once (its pair turns red); each copy_direct when that backup begins (M1).
    const notes = c.ended('lokal', { kind: 'failed', side: 'target' });
    expect(notes).toEqual<CourseNote[]>([
      { code: 'copy_first_refused', targetId: 'box', sourceId: 'lokal', reason: 'source_failed' },
    ]);
    // Still held: the next target from the run, then the one after.
    expect(c.next()).toBe('usb');
    expect(c.begin('usb')).toEqual<CourseNote[]>([{ code: 'copy_direct', targetId: 'usb', sourceId: 'lokal', reason: 'source_failed' }]);
    // Once: a second question gives nothing.
    expect(c.begin('usb')).toEqual([]);
    expect(c.ended('usb', { kind: 'failed', side: 'target' })).toEqual([]);
    expect(c.next()).toBe('drive');
    expect(c.begin('drive')).toEqual<CourseNote[]>([{ code: 'copy_direct', targetId: 'drive', sourceId: 'lokal', reason: 'source_failed' }]);
    expect(c.ended('drive', { kind: 'failed', side: 'target' })).toEqual([]);
    expect(c.next()).toBeNull();
    // The refused pair is red through its note, not through settle; nothing to copy.
    expect(c.settle()).toEqual({ orders: [], red: [] });
  });

  it('after the first success at a later target the rest are copies of that target', () => {
    // CP33: the source fails, USB and NAS become direct; the USB-Platte stores, the NAS gets a copy of the USB-Platte.
    const c = course(withSource('usb', 'nas', 'box'), { pairs: { box: pair('box', { firstComplete: true }) } });
    expect(c.ended('lokal', { kind: 'failed', side: 'target' })).toEqual([]);
    expect(c.next()).toBe('usb');
    expect(c.begin('usb')).toMatchObject([{ code: 'copy_direct', targetId: 'usb' }]);
    expect(c.ended('usb', { kind: 'stored', snapshotId: sid('b') })).toEqual([]);
    expect(c.next()).toBeNull();
    // M1: the NAS and the Box were never backed up directly: no copy_direct names them, ever.
    expect(c.begin('nas')).toEqual([]);
    expect(c.begin('box')).toEqual([]);
    expect(c.settle()).toEqual({ orders: [order('usb', 'nas', sid('b')), order('usb', 'box', sid('b'))], red: [] });
  });

  it('M1: three targets in the house, the source locked: only the target really backed up directly is announced', () => {
    // The review's sequence: Lokale Platte (Q), USB-Platte, NAS; Q fails at the target, the USB-Platte stores.
    const c = course(withSource('usb', 'nas'));
    const written: CourseNote[] = [];
    for (let id = c.next(); id !== null; id = c.next()) {
      written.push(...c.begin(id));
      written.push(...c.ended(id, id === 'lokal' ? { kind: 'failed', side: 'target' } : { kind: 'stored', snapshotId: sid('b') }));
    }
    expect(written).toEqual<CourseNote[]>([{ code: 'copy_direct', targetId: 'usb', sourceId: 'lokal', reason: 'source_failed' }]);
    expect(c.settle()).toEqual({ orders: [order('usb', 'nas', sid('b'))], red: [] });
  });

  it('M1: a course that ends before a converted target is backed up never announces it', () => {
    for (const end of [{ kind: 'aborted' }, { kind: 'failed', side: 'entry' }] as const) {
      const c = course(withSource('usb', 'nas'));
      c.ended('lokal', { kind: 'failed', side: 'target' });
      expect(c.next()).toBe('usb');
      expect(c.begin('nas')).toEqual([]);
      c.ended('usb', end);
      expect(c.next()).toBeNull();
      expect(c.begin('nas')).toEqual([]);
    }
  });

  it('after a stored state every direct target not tried yet becomes a copy, also with the source not in the run', () => {
    // Q not in R: the USB-Platte and the NAS are direct (source_unreachable); the first stored one serves the other.
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: false, pairs: [direct('usb', 'source_unreachable'), direct('nas', 'source_unreachable')],
    };
    const c = course(plan);
    c.ended('usb', { kind: 'stored', snapshotId: sid('c') });
    expect(c.next()).toBeNull();
    expect(c.settle()).toEqual({ orders: [order('usb', 'nas', sid('c'))], red: [] });
  });

  it('a target that is not combinable with the successful one stays in the queue', () => {
    // Not combinable: the Lokale Platte with OneDrive. OneDrive was direct already (not_combinable).
    const combinable = (a: Pick<Target, 'kind'>, b: Pick<Target, 'kind'>) => !(a.kind === 'local' && b.kind === 'onedrive');
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: true,
      pairs: [direct('lokal'), copyPlan('usb', 'lokal', null), direct('drive', 'not_combinable')],
    };
    const c = course(plan, { combinable, pairs: { drive: pair('drive', { firstComplete: true }) } });
    c.ended('lokal', { kind: 'stored', snapshotId: sid('a') });
    expect(c.next()).toBe('drive');
    c.ended('drive', { kind: 'stored', snapshotId: sid('d') });
    expect(c.next()).toBeNull();
    expect(c.settle().orders).toEqual([order('lokal', 'usb', sid('a'))]);
  });

  it('a target not combinable with a later success stays in the queue while the others become copies of it', () => {
    const combinable = (a: Pick<Target, 'kind'>, b: Pick<Target, 'kind'>) => !(a.kind === 'usb' && b.kind === 'nas');
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: false,
      pairs: [direct('usb', 'source_too_old'), direct('nas', 'source_too_old'), direct('box', 'source_too_old')],
    };
    const c = course(plan, { combinable });
    c.ended('usb', { kind: 'stored', snapshotId: sid('b') });
    expect(c.next()).toBe('nas');
    c.ended('nas', { kind: 'failed', side: 'target' });
    expect(c.next()).toBeNull();
    expect(c.settle()).toEqual({ orders: [order('usb', 'box', sid('b'))], red: [] });
  });

  it('a failure at the entry ends the course: no orders, every pair not begun is red', () => {
    // CP35: the source failed at the target, the USB-Platte (direct now) fails at the entry: no further target.
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: true,
      pairs: [direct('lokal'), copyPlan('usb', 'lokal', null), copyPlan('nas', 'lokal', null), direct('drive', 'not_combinable')],
    };
    const c = course(plan, { combinable: (a, b) => !(a.kind === 'local' && b.kind === 'onedrive') });
    c.ended('lokal', { kind: 'failed', side: 'target' });
    expect(c.next()).toBe('drive');
    expect(c.ended('drive', { kind: 'failed', side: 'entry' })).toEqual([]);
    expect(c.next()).toBeNull();
    // lokal and drive ended through a backup of their own; usb and nas (direct now, not begun) are red.
    expect(c.settle()).toEqual({ orders: [], red: ['usb', 'nas'] });
  });

  it('a failure at the entry makes even the pairs red that could have copied an older state of the source', () => {
    // Q not in R: Storage Box copy of Friday's state, NAS present, OneDrive refused, the USB-Platte direct (too old).
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: false,
      pairs: [
        direct('usb', 'source_too_old'), copyPlan('box', 'lokal', { id: sid('f'), time: '2026-11-27T03:02:09+01:00' }),
        presentPlan('nas', 'lokal', '2026-11-27T03:02:09+01:00'), refused('drive', 'lokal', 'source_too_old'),
      ],
    };
    const c = course(plan);
    c.ended('usb', { kind: 'failed', side: 'entry' });
    // CL15 (Review M8): the NAS holds the newest state already: not red.
    expect(c.settle()).toEqual({ orders: [], red: ['box', 'drive'] });
  });

  it('CL15: after a failure at the entry a present pair and a first copy waiting for the source stay as they were', () => {
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: false,
      pairs: [
        direct('usb', 'source_too_old'), presentPlan('nas', 'lokal', '2026-11-27T03:02:09+01:00'), waiting('box', 'lokal'),
        copyPlan('drive', 'lokal', { id: sid('f'), time: '2026-11-27T03:02:09+01:00' }),
      ],
    };
    const c = course(plan);
    c.ended('usb', { kind: 'failed', side: 'entry' });
    // Only the copy that would have run is red; present and waiting (CL1: no fault) are not.
    expect(c.settle()).toEqual({ orders: [], red: ['drive'] });
  });

  it('a failure at the entry after a stored state: no orders, the stored pair is not red', () => {
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: true,
      pairs: [direct('lokal'), copyPlan('usb', 'lokal', null), direct('drive', 'not_combinable')],
    };
    const c = course(plan, { combinable: (a, b) => !(a.kind === 'local' && b.kind === 'onedrive') });
    c.ended('lokal', { kind: 'stored', snapshotId: sid('a') });
    c.ended('drive', { kind: 'failed', side: 'entry' });
    expect(c.settle()).toEqual({ orders: [], red: ['usb'] });
  });

  it('the entry failed before the next backup began: that target was never tried, so it is red too', () => {
    // A container that cannot be stopped, a VM that does not shut down: no backup wrote a pair.
    const single = course({ sourceId: 'lokal', sourceInRun: true, pairs: [direct('lokal')] });
    single.entryFailed();
    expect(single.next()).toBeNull();
    expect(single.settle()).toEqual({ orders: [], red: ['lokal'] });

    // With the others (CL15): the direct target and the copy that would have run are red; present and waiting stay.
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: false,
      pairs: [
        direct('usb', 'source_too_old'), presentPlan('nas', 'lokal', '2026-11-27T03:02:09+01:00'), waiting('box', 'lokal'),
        copyPlan('drive', 'lokal', { id: sid('f'), time: '2026-11-27T03:02:09+01:00' }),
      ],
    };
    const c = course(plan);
    c.entryFailed();
    expect(c.settle()).toEqual({ orders: [], red: ['usb', 'drive'] });

    // A target whose own backup ended keeps what that backup wrote: only the one never begun is added.
    const second = course({ sourceId: 'lokal', sourceInRun: false, pairs: [direct('usb', 'source_unreachable'), direct('nas', 'source_unreachable')] }, {
      combinable: (a, b) => !(a.kind === 'usb' && b.kind === 'nas'),
    });
    second.ended('usb', { kind: 'failed', side: 'target' });
    second.entryFailed();
    expect(second.settle()).toEqual({ orders: [], red: ['nas'] });

    // After the course is over it changes nothing: an abort stays an abort.
    const aborted = course({ sourceId: 'lokal', sourceInRun: true, pairs: [direct('lokal')] });
    aborted.ended('lokal', { kind: 'aborted' });
    aborted.entryFailed();
    expect(aborted.settle()).toEqual({ orders: [], red: [] });
  });

  it('an abort ends the course without orders', () => {
    const c = course(withSource('usb', 'box'));
    expect(c.ended('lokal', { kind: 'aborted' })).toEqual([]);
    expect(c.next()).toBeNull();
    expect(c.settle()).toEqual({ orders: [], red: [] });
    // Also after a stored state: an abort leaves nothing to copy.
    const later = course({ sourceId: 'lokal', sourceInRun: false, pairs: [direct('usb', 'source_no_state'), direct('nas', 'source_no_state')] }, {
      combinable: (a, b) => !(a.kind === 'usb' && b.kind === 'nas'),
    });
    later.ended('usb', { kind: 'stored', snapshotId: sid('b') });
    later.ended('nas', { kind: 'aborted' });
    expect(later.settle()).toEqual({ orders: [], red: [] });
  });

  it('a removed target counts as a failure at the target, without a note', () => {
    // A direct target that is not the source: no note, the next one follows.
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: false, pairs: [direct('usb', 'source_unreachable'), direct('nas', 'source_unreachable')],
    };
    const c = course(plan);
    expect(c.ended('usb', { kind: 'skipped' })).toEqual([]);
    expect(c.next()).toBe('nas');
    c.ended('nas', { kind: 'failed', side: 'entry' });
    // The removed target's pair is gone: it is not named red.
    expect(c.settle()).toEqual({ orders: [], red: [] });

    // The source removed: as a failure at the source, the waiting copies change, with their notes.
    const source = course(withSource('usb', 'box'));
    expect(source.ended('lokal', { kind: 'skipped' })).toEqual<CourseNote[]>([
      { code: 'copy_first_refused', targetId: 'box', sourceId: 'lokal', reason: 'source_failed' },
    ]);
    expect(source.next()).toBe('usb');
    expect(source.begin('usb')).toEqual<CourseNote[]>([{ code: 'copy_direct', targetId: 'usb', sourceId: 'lokal', reason: 'source_failed' }]);
  });

  it('a waiting copy whose target the store lost meanwhile gets neither a note nor a direct backup', () => {
    const c = course(withSource('usb', 'box'), { targets: [LOKAL, BOX] });
    expect(c.ended('lokal', { kind: 'failed', side: 'target' })).toEqual<CourseNote[]>([
      { code: 'copy_first_refused', targetId: 'box', sourceId: 'lokal', reason: 'source_failed' },
    ]);
    expect(c.next()).toBeNull();
  });

  it('keep drops the targets the recheck lost; next() is null when no direct target is left', () => {
    // Q not in R; the USB-Platte (direct) and the box (a copy) are lost in the recheck: no hold for the NAS copy.
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: false,
      pairs: [
        direct('usb', 'source_too_old'), copyPlan('nas', 'lokal', { id: sid('f'), time: '2026-11-29T03:02:09+01:00' }),
        copyPlan('box', 'lokal', { id: sid('f'), time: '2026-11-29T03:02:09+01:00' }),
      ],
    };
    const c = course(plan);
    expect(c.next()).toBe('usb');
    c.keep(['nas']);
    expect(c.next()).toBeNull();
    expect(c.settle()).toEqual({ orders: [order('lokal', 'nas', sid('f'), '2026-11-29T03:02:09+01:00')], red: [] });

    // Only one direct target lost of two: the other is next.
    const two = course({ sourceId: 'lokal', sourceInRun: false, pairs: [direct('usb', 'source_no_state'), direct('nas', 'source_no_state')] });
    two.keep(['nas']);
    expect(two.next()).toBe('nas');
  });

  it('the source lost in the recheck turns waiting copies into direct when allowed, else refused, with the reason given (CL13)', () => {
    // USB-Platte in the house: direct. Storage Box without a complete state: refused. OneDrive complete: direct.
    const c = course(withSource('usb', 'box', 'drive'), { pairs: { drive: pair('drive', { firstComplete: true }) } });
    expect(c.keep(['usb', 'box', 'drive'], 'source_usb_missing')).toEqual<CourseNote[]>([
      { code: 'copy_first_refused', targetId: 'box', sourceId: 'lokal', reason: 'source_usb_missing' },
    ]);
    expect(c.next()).toBe('usb');
    expect(c.begin('usb')).toEqual<CourseNote[]>([{ code: 'copy_direct', targetId: 'usb', sourceId: 'lokal', reason: 'source_usb_missing' }]);
    c.ended('usb', { kind: 'failed', side: 'target' });
    expect(c.next()).toBe('drive');
    expect(c.begin('drive')).toEqual<CourseNote[]>([{ code: 'copy_direct', targetId: 'drive', sourceId: 'lokal', reason: 'source_usb_missing' }]);
    c.ended('drive', { kind: 'failed', side: 'target' });
    expect(c.next()).toBeNull();
    // The refused pair turns red through its note, not through settle.
    expect(c.settle()).toEqual({ orders: [], red: [] });
  });

  it('the source lost in the recheck without a reason given: source_unreachable', () => {
    const c = course(withSource('usb'));
    expect(c.keep(['usb'])).toEqual([]);
    expect(c.next()).toBe('usb');
    expect(c.begin('usb')).toEqual<CourseNote[]>([
      { code: 'copy_direct', targetId: 'usb', sourceId: 'lokal', reason: 'source_unreachable' },
    ]);
    // The first success serves nothing else here; the USB-Platte stores directly.
    c.ended('usb', { kind: 'stored', snapshotId: sid('b') });
    expect(c.settle()).toEqual({ orders: [], red: [] });
  });

  it('the source and a waiting target lost in the same recheck: no note for that target, not queued', () => {
    const c = course(withSource('usb', 'nas'));
    expect(c.keep(['nas'], 'source_unreachable')).toEqual([]);
    expect(c.next()).toBe('nas');
    expect(c.begin('usb')).toEqual([]);
    expect(c.begin('nas')).toEqual<CourseNote[]>([
      { code: 'copy_direct', targetId: 'nas', sourceId: 'lokal', reason: 'source_unreachable' },
    ]);
    c.ended('nas', { kind: 'failed', side: 'target' });
    expect(c.next()).toBeNull();
    expect(c.settle()).toEqual({ orders: [], red: [] });
  });

  it('keep with the source kept returns no note, also when other targets are dropped', () => {
    const c = course(withSource('usb', 'box'));
    expect(c.keep(['lokal', 'usb', 'box'])).toEqual([]);
    expect(c.keep(['lokal', 'box'], 'source_usb_missing')).toEqual([]);
    expect(c.next()).toBe('lokal');
    c.ended('lokal', { kind: 'stored', snapshotId: sid('a') });
    expect(c.settle()).toEqual({ orders: [order('lokal', 'box', sid('a'))], red: [] });
  });

  it('the source dropped when it is not in the run: no note, the copies with a state stay orders', () => {
    const friday = { id: sid('f'), time: '2026-11-27T03:02:09+01:00' };
    const c = course({ sourceId: 'lokal', sourceInRun: false, pairs: [copyPlan('usb', 'lokal', friday), copyPlan('box', 'lokal', friday)] });
    expect(c.keep(['usb', 'box'], 'source_unreachable')).toEqual([]);
    expect(c.next()).toBeNull();
    expect(c.settle()).toEqual({ orders: [order('lokal', 'usb', friday.id, friday.time), order('lokal', 'box', friday.id, friday.time)], red: [] });
  });

  it('with the source not in the run: copies keep their state from the source, direct targets run in order', () => {
    const friday = { id: sid('f'), time: '2026-11-27T03:02:09.120000001+01:00' };
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: false,
      pairs: [
        direct('usb', 'source_too_old'), copyPlan('nas', 'lokal', friday), direct('box', 'source_too_old'),
        waiting('drive', 'lokal'),
      ],
    };
    // A failure at a direct target that is not the source changes nothing else.
    const c = course(plan, { pairs: { box: pair('box', { firstComplete: true }) } });
    expect(c.next()).toBe('usb');
    expect(c.ended('usb', { kind: 'failed', side: 'target' })).toEqual([]);
    expect(c.next()).toBe('box');
    expect(c.ended('box', { kind: 'failed', side: 'target' })).toEqual([]);
    expect(c.next()).toBeNull();
    expect(c.settle()).toEqual({ orders: [order('lokal', 'nas', friday.id, friday.time)], red: [] });
  });

  it('a plan without a direct pair asks for no hold', () => {
    const c = course({ sourceId: 'lokal', sourceInRun: false, pairs: [copyPlan('usb', 'lokal', { id: sid('f'), time: '2026-11-29T03:02:09+01:00' })] });
    expect(c.next()).toBeNull();
    expect(c.settle().orders).toEqual([order('lokal', 'usb', sid('f'), '2026-11-29T03:02:09+01:00')]);
  });

  it('ended for another target than next() throws', () => {
    const c = course(withSource('usb'));
    expect(() => c.ended('usb', { kind: 'stored', snapshotId: sid('a') })).toThrow(TypeError);
    c.ended('lokal', { kind: 'aborted' });
    expect(() => c.ended('lokal', { kind: 'aborted' })).toThrow(TypeError);
  });

  it('copies get the state of the stored backup in the order of the plan, also those that were direct', () => {
    // The source is not combinable with the NAS (direct before it in the plan); the copy into the USB-Platte waits.
    const plan: EntryPlan = {
      sourceId: 'lokal', sourceInRun: true,
      pairs: [direct('nas', 'not_combinable'), direct('lokal'), copyPlan('usb', 'lokal', null)],
    };
    const c = course(plan, { combinable: (a, b) => !(a.kind === 'local' && b.kind === 'nas') && !(a.kind === 'nas' && b.kind === 'local') });
    expect(c.next()).toBe('nas');
    c.ended('nas', { kind: 'stored', snapshotId: sid('n') });
    // The NAS cannot serve the Lokale Platte: it stays direct.
    expect(c.next()).toBe('lokal');
    c.ended('lokal', { kind: 'stored', snapshotId: sid('a') });
    expect(c.settle()).toEqual({ orders: [order('lokal', 'usb', sid('a'))], red: [] });
  });
});
