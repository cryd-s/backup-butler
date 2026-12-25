import { describe, expect, it } from 'vitest';
import type { ContainerFacts, OverviewPair, ReasonLevel, RunStep, StatusReason, VmFacts } from '../api-types.ts';
import { APP_SETTINGS_FAILING_AFTER, CHECK_OVERDUE_MS, PRUNE_FAILING_AFTER } from '../limits.ts';
import type { Item } from '../store/items.ts';
import type { Target, TargetCheckRow } from '../store/targets.ts';
import type { Odd } from '../store/usual.ts';
import type { EntryFacts, StatusFacts } from './facts.ts';
import { healthOf, idleNoteOf, pendingOf, reasonsOf, statusOf } from './reasons.ts';
import { REASONS } from './view.ts';

// Local time only through the local constructor: Monday 14.12.2026 12:00 in every zone.
const NOW = new Date(2026, 11, 14, 12, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const daysAgo = (days: number, hour = 12): string => new Date(2026, 11, 14 - days, hour, 0).toISOString();

/**
 * Design 3.2, Rang, Stufe, Nachricht, row by row; the ranks are those of Etappe 7 (whole numbers 1 to 34, B7), with the
 * six reasons of its Design 4.9.
 */
const DESIGN: Record<StatusReason['code'], [number, ReasonLevel, boolean]> = {
  vm_restore_incomplete: [1, 'error', true],
  container_start_failed: [2, 'error', true],
  vm_start_failed: [3, 'error', true],
  signin_expired: [4, 'error', true],
  target_refused: [5, 'error', true],
  target_unreachable: [6, 'error', true],
  target_taken_over: [7, 'error', true],
  failed: [8, 'error', true],
  docker_unreachable: [9, 'error', true],
  libvirt_unreachable: [10, 'error', true],
  check_failed: [11, 'error', true],
  trial_failed: [12, 'error', true],
  other_writer: [13, 'warning', true],
  usb_missing: [14, 'warning', true],
  never_backed_up: [15, 'warning', true],
  overdue: [16, 'warning', true],
  upload_stalled: [17, 'warning', true],
  almost_full: [18, 'warning', true],
  container_gone: [19, 'warning', true],
  vm_gone: [20, 'warning', true],
  source_missing: [21, 'warning', true],
  shrunk: [22, 'warning', true],
  unreadable: [23, 'warning', true],
  grown: [24, 'warning', true],
  slow: [25, 'warning', true],
  pair_warning: [26, 'warning', true],
  run_warning: [27, 'warning', true],
  prune_failing: [28, 'warning', true],
  app_settings_failing: [29, 'warning', true],
  container_paused: [30, 'warning', true],
  vm_paused: [31, 'warning', true],
  notify_failing: [32, 'warning', true],
  check_overdue: [33, 'warning', true],
  no_target: [34, 'warning', false],
  nothing_on: [35, 'warning', false],
  setup_no_target: [36, 'note', false],
  setup_none_ticked: [37, 'note', false],
};

function target(id: string, over: Partial<Target> = {}): Target {
  return {
    id, name: id, kind: 'local', location: `/mnt/disks/${id}`, repoId: id.padEnd(64, '0'), createdAt: '2026-11-01T00:00:00.000Z',
    usedBytes: null, lastPrunedAt: null, expectedStates: null, settings: {}, chunkerFrom: null, uploadLimitMbit: null,
    schedule: null, nextDueAt: null, lastScheduledAt: null, retention: { daily: 7, weekly: 4, monthly: 12 }, signin: null,
    appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
    takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
    pruneFailures: 0, pruneFailedSince: null,
    checkedAt: null, missedAt: null, freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null,
    unreachableChecks: 0, reachProblem: null, ...over,
  };
}

function pair(at: Target, state: OverviewPair['state'], over: Partial<OverviewPair> = {}): OverviewPair {
  const stored = state === 'ok' || state === 'overdue' || state === 'unreadable' || state === 'warning';
  return {
    targetId: at.id, targetName: at.name, kind: at.kind, state, lastSuccessAt: stored ? ago(HOUR) : null, nextDueAt: null,
    overdueDays: null, upload: null, copiedFrom: null, ...over,
  };
}

const CONTAINER: ContainerFacts = {
  state: 'running', own: false, isNew: false, configured: true, stopWaitSeconds: 30, paths: [], needs: [], group: [],
  setAside: [], startFailedAt: null, image: 'example/nextcloud:latest', excluded: [], noPathsOk: false, hidden: false,
};
const VM: VmFacts = {
  uuid: '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01', state: 'running', persistent: true, managedSave: false, isNew: false,
  configured: true, shutdownWaitSeconds: 120, forceOff: false, disks: [], notSaved: [], nvram: false, tpm: false, snapshots: 0,
  allocatedBytes: null, estimateSeconds: {}, startFailedAt: null, restoreIncompleteAt: null, hidden: false,
};

interface EntrySpec {
  id?: string; name?: string; kind?: Item['kind']; enabled?: boolean; pairs?: OverviewPair[]; stored?: boolean;
  holdBytes?: number | null; missing?: boolean; container?: Partial<ContainerFacts>; vm?: Partial<VmFacts>; copies?: string[];
  stalledDays?: Record<string, number>; missedDays?: Record<string, number>; neverDays?: Record<string, number>;
  odd?: Record<string, Odd>;
}

let counter = 0;
function entry(spec: EntrySpec = {}): EntryFacts {
  const kind = spec.kind ?? (spec.container !== undefined ? 'docker' : spec.vm !== undefined ? 'vms' : 'folders');
  const id = spec.id ?? `e${++counter}`;
  const name = spec.name ?? id;
  const pairs = spec.pairs ?? [];
  const item: Item = {
    id, kind, ref: name, name, enabled: spec.enabled ?? true, excluded: [], createdAt: '2026-11-01T00:00:00.000Z',
    targetIds: pairs.map((p) => p.targetId), retention: null, tickedAt: {},
  };
  return {
    item,
    parts: {
      source: { lastSizeBytes: spec.stored === false ? null : 100, holdBytes: spec.holdBytes ?? null }, pairs, formerTargets: [],
      lastDurationSeconds: null, stored: spec.stored ?? true, lastSuccessAt: null,
      stalledDays: new Map(Object.entries(spec.stalledDays ?? {})), missedDays: new Map(Object.entries(spec.missedDays ?? {})),
      neverDays: new Map(Object.entries(spec.neverDays ?? {})), odd: new Map(Object.entries(spec.odd ?? {})),
    },
    enabled: spec.enabled ?? true,
    folder: kind === 'folders' ? (spec.missing === true ? { kind: 'missing' } : { kind: 'present', subfolders: [] }) : null,
    container: kind === 'docker' ? { ...CONTAINER, ...spec.container } : null,
    vm: kind === 'vms' ? { ...VM, ...spec.vm } : null,
    copies: new Set(spec.copies ?? []),
  };
}

function facts(over: Partial<StatusFacts> = {}): StatusFacts {
  return {
    entries: [], targets: [], dockerAccess: null, vmAccess: null, newestBackup: null, channels: null, seen: null, checks: null, ...over,
  };
}

/** A row of target_checks as TargetStore.check gives it: made with the target, never checked. */
function checkRow(targetId: string, over: Partial<TargetCheckRow> = {}): TargetCheckRow {
  return {
    targetId, percent: 5, nextGroup: 0, createdAt: '2026-11-01T00:00:00.000Z', roundStartedAt: null, partsDone: 0,
    lastCompleteAt: null, result: null, resultAt: null, damage: null, ...over,
  };
}

/** The rows of target_checks by the id of their target. */
const checksOf = (...rows: TargetCheckRow[]): ReadonlyMap<string, TargetCheckRow> => new Map(rows.map((row) => [row.targetId, row]));

const DAMAGE = { errors: 3, brokenPacks: 1, repairIndex: false };

const codes = (f: StatusFacts, now = NOW): string[] => reasonsOf(f, now).map((r) => r.code);
const only = (f: StatusFacts, code: StatusReason['code'], now = NOW): StatusReason[] => reasonsOf(f, now).filter((r) => r.code === code);

const DISK = target('Platte');
/** One switched-on folder that is fine in the disk. */
const fine = (): EntryFacts => entry({ name: 'Fein', pairs: [pair(DISK, 'ok')] });

/** A backup run as RunStore.newestFinished gives it, with its steps. */
function run(id: string, steps: Partial<RunStep>[]): StatusFacts['newestBackup'] {
  return {
    id, finishedAt: daysAgo(0, 3),
    steps: steps.map((step) => ({ at: daysAgo(0, 3), itemName: null, level: 'info', code: 'pruned', data: {}, detail: null, ...step }) as RunStep),
  };
}

/** Per code: facts where it stands, facts where it no longer stands, and what the reason says. */
type Row = [keyof typeof DESIGN, () => StatusFacts, () => StatusFacts, Record<string, unknown>];

const OD = target('OneDrive', { kind: 'onedrive', signin: 'expired' });
const BOX = target('Box', { kind: 'storagebox' });
const USB = target('USB', { kind: 'usb', missedAt: daysAgo(3) });

const ROWS: Row[] = [
  ['vm_restore_incomplete',
    () => facts({ entries: [entry({ id: 'v1', name: 'Windows 11', enabled: false, vm: { restoreIncompleteAt: ago(HOUR) } })] }),
    () => facts({ entries: [entry({ id: 'v1', name: 'Windows 11', enabled: false, vm: {} })] }),
    { itemId: 'v1', name: 'Windows 11', key: 'vm_restore_incomplete|v1|-|-' }],
  ['container_start_failed',
    () => facts({ entries: [entry({ id: 'c1', name: 'nextcloud', container: { state: 'stopped', startFailedAt: ago(HOUR) } })] }),
    () => facts({ entries: [entry({ id: 'c1', name: 'nextcloud', container: {} })] }),
    { itemId: 'c1', name: 'nextcloud', key: 'container_start_failed|c1|-|-' }],
  ['vm_start_failed',
    () => facts({ entries: [entry({ id: 'v1', name: 'Windows 11', vm: { state: 'off', startFailedAt: ago(HOUR) } })] }),
    () => facts({ entries: [entry({ id: 'v1', name: 'Windows 11', vm: {} })] }),
    { itemId: 'v1', name: 'Windows 11', key: 'vm_start_failed|v1|-|-' }],
  ['signin_expired',
    () => facts({ targets: [OD], entries: [entry({ pairs: [pair(OD, 'ok')] })] }),
    () => facts({ targets: [{ ...OD, signin: 'ok' }], entries: [entry({ pairs: [pair(OD, 'ok')] })] }),
    { targetId: 'OneDrive', target: 'OneDrive', targetKind: 'onedrive', key: 'signin_expired|-|OneDrive|-' }],
  ['target_refused',
    () => facts({ targets: [{ ...BOX, reachProblem: 'host_key', lastCheckAt: ago(HOUR) }], entries: [entry({ pairs: [pair(BOX, 'ok')] })] }),
    () => facts({ targets: [{ ...BOX, lastCheckAt: ago(MIN) }], entries: [entry({ pairs: [pair(BOX, 'ok')] })] }),
    { targetId: 'Box', target: 'Box', why: 'host_key', key: 'target_refused|-|Box|-' }],
  ['target_unreachable',
    () => facts({
      targets: [{ ...BOX, reachProblem: 'unreachable', unreachableChecks: 2, unreachableSince: daysAgo(2), lastCheckAt: ago(HOUR) }],
      entries: [entry({ pairs: [pair(BOX, 'ok')] })],
    }),
    () => facts({ targets: [{ ...BOX, lastCheckAt: ago(MIN) }], entries: [entry({ pairs: [pair(BOX, 'ok')] })] }),
    { targetId: 'Box', target: 'Box', days: 2, key: 'target_unreachable|-|Box|-' }],
  ['failed',
    () => facts({ targets: [DISK], entries: [entry({ id: 'i1', name: 'Dokumente', pairs: [pair(DISK, 'failed')] })] }),
    () => facts({ targets: [DISK], entries: [entry({ id: 'i1', name: 'Dokumente', pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'i1', item: 'Dokumente', targetId: 'Platte', target: 'Platte', copy: false, key: 'failed|i1|Platte|-' }],
  ['docker_unreachable',
    () => facts({ dockerAccess: 'no_access', entries: [entry({ container: { state: 'unknown' }, pairs: [pair(DISK, 'ok')] })] }),
    () => facts({ dockerAccess: 'ok', entries: [entry({ container: {}, pairs: [pair(DISK, 'ok')] })] }),
    { key: 'docker_unreachable|-|-|-' }],
  ['libvirt_unreachable',
    () => facts({ vmAccess: 'no_socket', entries: [entry({ vm: { state: 'unknown' }, pairs: [pair(DISK, 'ok')] })] }),
    () => facts({ vmAccess: 'ok', entries: [entry({ vm: {}, pairs: [pair(DISK, 'ok')] })] }),
    { key: 'libvirt_unreachable|-|-|-' }],
  ['usb_missing',
    () => facts({ targets: [USB], entries: [entry({ pairs: [pair(USB, 'usb_missing')], missedDays: { USB: 3 } })] }),
    () => facts({ targets: [{ ...USB, missedAt: null }], entries: [entry({ pairs: [pair(USB, 'ok')] })] }),
    { targetId: 'USB', target: 'USB', days: 3, key: 'usb_missing|-|USB|-' }],
  ['never_backed_up',
    () => facts({ targets: [DISK], entries: [entry({ id: 'i1', name: 'Fotos', pairs: [pair(DISK, 'never')], neverDays: { Platte: 2 } })] }),
    () => facts({ targets: [DISK], entries: [entry({ id: 'i1', name: 'Fotos', pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'i1', item: 'Fotos', targetId: 'Platte', target: 'Platte', days: 2, key: 'never_backed_up|i1|Platte|-' }],
  ['overdue',
    () => facts({ targets: [DISK], entries: [entry({ id: 'i1', name: 'Fotos', pairs: [pair(DISK, 'overdue', { overdueDays: 4 })] })] }),
    () => facts({ targets: [DISK], entries: [entry({ id: 'i1', name: 'Fotos', pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'i1', item: 'Fotos', targetId: 'Platte', target: 'Platte', days: 4, key: 'overdue|i1|Platte|-' }],
  ['upload_stalled',
    () => facts({ targets: [BOX], entries: [entry({ id: 'v1', name: 'Windows 11', vm: {}, pairs: [pair(BOX, 'first_upload_stalled')], stalledDays: { Box: 3 }, copies: ['Box'] })] }),
    () => facts({ targets: [BOX], entries: [entry({ id: 'v1', name: 'Windows 11', vm: {}, pairs: [pair(BOX, 'first_upload_paused')] })] }),
    { itemId: 'v1', item: 'Windows 11', targetId: 'Box', target: 'Box', days: 3, copy: true, vm: true, key: 'upload_stalled|v1|Box|-' }],
  ['almost_full',
    () => facts({ targets: [{ ...DISK, freeBytes: 5, totalBytes: 100, checkedAt: ago(DAY) }], entries: [fine()] }),
    () => facts({ targets: [{ ...DISK, freeBytes: 20, totalBytes: 100, checkedAt: ago(DAY) }], entries: [fine()] }),
    { targetId: 'Platte', target: 'Platte', freeBytes: 5, totalBytes: 100, key: 'almost_full|-|Platte|-' }],
  ['container_gone',
    () => facts({ entries: [entry({ id: 'c1', name: 'nextcloud', container: { state: 'gone' }, pairs: [pair(DISK, 'ok')] })] }),
    () => facts({ entries: [entry({ id: 'c1', name: 'nextcloud', container: { state: 'gone' }, enabled: false }), fine()] }),
    { itemId: 'c1', name: 'nextcloud', key: 'container_gone|c1|-|-' }],
  ['vm_gone',
    () => facts({ entries: [entry({ id: 'v1', name: 'Windows 11', vm: { state: 'gone' }, pairs: [pair(DISK, 'ok')] })] }),
    () => facts({ entries: [entry({ id: 'v1', name: 'Windows 11', vm: { state: 'running' }, pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'v1', name: 'Windows 11', key: 'vm_gone|v1|-|-' }],
  ['source_missing',
    () => facts({ entries: [entry({ id: 'i1', name: 'Dokumente', missing: true, pairs: [pair(DISK, 'ok')] })] }),
    () => facts({ entries: [entry({ id: 'i1', name: 'Dokumente', pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'i1', item: 'Dokumente', key: 'source_missing|i1|-|-' }],
  ['shrunk',
    () => facts({ entries: [entry({ id: 'i1', name: 'Dokumente', holdBytes: 1000, pairs: [pair(DISK, 'warning')] })] }),
    () => facts({ entries: [entry({ id: 'i1', name: 'Dokumente', pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'i1', item: 'Dokumente', key: 'shrunk|i1|-|-' }],
  ['unreadable',
    () => facts({ entries: [entry({ id: 'i1', name: 'Dokumente', pairs: [pair(DISK, 'unreadable')] })] }),
    () => facts({ entries: [entry({ id: 'i1', name: 'Dokumente', pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'i1', item: 'Dokumente', key: 'unreadable|i1|-|-' }],
  ['trial_failed',
    () => facts({ targets: [DISK], entries: [fine()], trials: new Map([[DISK.id, { at: daysAgo(2), ok: false, files: 4, entries: 2 }]]) }),
    () => facts({ targets: [DISK], entries: [fine()], trials: new Map([[DISK.id, { at: daysAgo(0), ok: true, files: 8, entries: 2 }]]) }),
    { targetId: 'Platte', target: 'Platte', days: 2, key: 'trial_failed|-|Platte|-' }],
  ['grown',
    () => facts({ entries: [entry({ id: 'i1', name: 'Fotos', pairs: [pair(DISK, 'ok')], odd: { Platte: { kind: 'grown', newBytes: 900, usualBytes: 10 } } })] }),
    () => facts({ entries: [entry({ id: 'i1', name: 'Fotos', pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'i1', item: 'Fotos', targetId: 'Platte', target: 'Platte', newBytes: 900, usualBytes: 10, key: 'grown|i1|Platte|-' }],
  ['slow',
    () => facts({ entries: [entry({ id: 'i1', name: 'Fotos', pairs: [pair(DISK, 'ok')], odd: { Platte: { kind: 'slow', times: 4 } } })] }),
    () => facts({ entries: [entry({ id: 'i1', name: 'Fotos', pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'i1', item: 'Fotos', targetId: 'Platte', target: 'Platte', times: 4, key: 'slow|i1|Platte|-' }],
  ['pair_warning',
    () => facts({ entries: [entry({ id: 'i1', name: 'Windows 11', vm: {}, pairs: [pair(DISK, 'warning')] })] }),
    () => facts({ entries: [entry({ id: 'i1', name: 'Windows 11', vm: {}, pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'i1', item: 'Windows 11', targetId: 'Platte', target: 'Platte', key: 'pair_warning|i1|Platte|-' }],
  ['run_warning',
    () => facts({ entries: [fine()], newestBackup: run('r1', [{ level: 'warning', code: 'prune_failed' }]) }),
    () => facts({ entries: [fine()], newestBackup: run('r2', [{ level: 'info', code: 'pruned' }]) }),
    { runId: 'r1', at: daysAgo(0, 3), key: 'run_warning|-|-|-' }],
  ['container_paused',
    () => facts({ entries: [entry({ id: 'c1', name: 'nextcloud', container: { state: 'paused' }, pairs: [pair(DISK, 'ok')] })] }),
    () => facts({ entries: [entry({ id: 'c1', name: 'nextcloud', container: { state: 'running' }, pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'c1', name: 'nextcloud', key: 'container_paused|c1|-|-' }],
  ['vm_paused',
    () => facts({ entries: [entry({ id: 'v1', name: 'Windows 11', vm: { state: 'suspended' }, pairs: [pair(DISK, 'ok')] })] }),
    () => facts({ entries: [entry({ id: 'v1', name: 'Windows 11', vm: { state: 'running' }, pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'v1', name: 'Windows 11', key: 'vm_paused|v1|-|-' }],
  ['notify_failing',
    () => facts({
      entries: [fine()],
      channels: [{ kind: 'email', choices: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: true }, failingSince: daysAgo(2) }],
    }),
    () => facts({
      entries: [fine()],
      channels: [{ kind: 'email', choices: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: true }, failingSince: null }],
    }),
    { channel: 'email', days: 2, key: 'notify_failing|-|-|email' }],
  ['no_target',
    () => facts({ targets: [DISK], entries: [fine(), entry({ id: 'i2', name: 'Fotos' })] }),
    () => facts({ targets: [DISK], entries: [fine(), entry({ id: 'i2', name: 'Fotos', pairs: [pair(DISK, 'ok')] })] }),
    { itemId: 'i2', item: 'Fotos', key: 'no_target|i2|-|-' }],
  ['nothing_on',
    () => facts({ targets: [DISK], entries: [entry({ enabled: false, pairs: [pair(DISK, 'ok')] })] }),
    () => facts({ targets: [DISK], entries: [entry({ enabled: true, pairs: [pair(DISK, 'ok')] })] }),
    { key: 'nothing_on|-|-|-' }],
  ['setup_no_target',
    () => facts({ entries: [entry({ stored: false }), entry({ stored: false, container: {} })] }),
    () => facts({ targets: [DISK], entries: [entry({ stored: false, pairs: [pair(DISK, 'waiting')] }), entry({ stored: false, container: {} })] }),
    { areas: ['folders', 'docker'], key: 'setup_no_target|-|-|-' }],
  ['setup_none_ticked',
    () => facts({ targets: [DISK], entries: [entry({ stored: false, vm: {} })] }),
    () => facts({ targets: [DISK], entries: [entry({ stored: false, vm: {}, pairs: [pair(DISK, 'waiting')] })] }),
    { areas: ['vms'], key: 'setup_none_ticked|-|-|-' }],
  // Etappe 7, Design 4.9: each from the facts of a target a switched-on entry ticks.
  ['target_taken_over',
    () => facts({ targets: [{ ...DISK, takenOverAt: daysAgo(1, 3), takenOverBy: 'andere' }], entries: [fine()] }),
    // „Hier weiter sichern": taken_over_* empty, taken_from the other one, the first save still to come.
    () => facts({ targets: [{ ...DISK, takenFrom: 'andere', takeBackPending: true }], entries: [fine()] }),
    { targetId: 'Platte', target: 'Platte', at: daysAgo(1, 3), key: 'target_taken_over|-|Platte|-' }],
  ['check_failed',
    () => facts({ targets: [DISK], entries: [fine()], checks: checksOf(checkRow('Platte', { result: 'damaged', resultAt: daysAgo(2, 3), damage: DAMAGE })) }),
    () => facts({
      targets: [DISK], entries: [fine()],
      checks: checksOf(checkRow('Platte', { result: 'ok', resultAt: daysAgo(0, 4), lastCompleteAt: daysAgo(0, 3) })),
    }),
    { targetId: 'Platte', target: 'Platte', days: 2, key: 'check_failed|-|Platte|-' }],
  ['other_writer',
    () => facts({ targets: [{ ...DISK, otherWriterAt: daysAgo(0, 3), otherWriterAck: daysAgo(5, 3) }], entries: [fine()] }),
    // „Der alte Server ist aus".
    () => facts({ targets: [{ ...DISK, otherWriterAt: daysAgo(0, 3), otherWriterAck: daysAgo(0, 3) }], entries: [fine()] }),
    { targetId: 'Platte', target: 'Platte', at: daysAgo(0, 3), key: 'other_writer|-|Platte|-' }],
  ['prune_failing',
    () => facts({ targets: [{ ...DISK, pruneFailures: 3, pruneFailedSince: daysAgo(4, 3) }], entries: [fine()] }),
    () => facts({ targets: [{ ...DISK, pruneFailures: 0, pruneFailedSince: null, lastPrunedAt: daysAgo(0, 3) }], entries: [fine()] }),
    { targetId: 'Platte', target: 'Platte', days: 4, key: 'prune_failing|-|Platte|-' }],
  ['app_settings_failing',
    () => facts({ targets: [{ ...DISK, appSettingsFailures: 3, appSettingsFailedSince: daysAgo(2, 4) }], entries: [fine()] }),
    () => facts({ targets: [{ ...DISK, appSettingsSavedAt: daysAgo(0, 4) }], entries: [fine()] }),
    { targetId: 'Platte', target: 'Platte', days: 2, key: 'app_settings_failing|-|Platte|-' }],
  ['check_overdue',
    () => facts({ targets: [DISK], entries: [fine()], checks: checksOf(checkRow('Platte', { result: 'ok', lastCompleteAt: daysAgo(46) })) }),
    () => facts({ targets: [DISK], entries: [fine()], checks: checksOf(checkRow('Platte', { result: 'ok', lastCompleteAt: daysAgo(10) })) }),
    { targetId: 'Platte', target: 'Platte', days: 46, key: 'check_overdue|-|Platte|-' }],
];

describe('reasonsOf', () => {
  it('has a row for every code of StatusReason', () => {
    expect(ROWS.map(([code]) => code).sort()).toEqual(Object.keys(DESIGN).sort());
  });

  it.each(ROWS)('%s: begins, ends, level, rank and notify', (code, begins, ends, said) => {
    const [rank, level, notify] = DESIGN[code];
    const stands = only(begins(), code);
    expect(stands).toHaveLength(1);
    expect(stands[0]).toEqual({ code, level, notify, ...said });
    expect(REASONS[code]).toEqual({ rank, level, notify });
    expect(codes(ends())).not.toContain(code);
  });

  it('names a sign-in at Google with its kind, a refused access key of S3 and a refused login, and a failed copy as one', () => {
    const gd = target('Google', { kind: 'gdrive', signin: 'expired' });
    expect(only(facts({ targets: [gd], entries: [entry({ pairs: [pair(gd, 'ok')] })] }), 'signin_expired')[0]).toMatchObject({ targetKind: 'gdrive' });
    for (const why of ['auth', 's3'] as const) {
      const t = target('S3', { kind: 's3', reachProblem: why });
      expect(only(facts({ targets: [t], entries: [entry({ pairs: [pair(t, 'ok')] })] }), 'target_refused')[0]).toMatchObject({ why });
    }
    const copied = entry({ container: {}, pairs: [pair(BOX, 'failed')], copies: ['Box'] });
    expect(only(facts({ targets: [BOX], entries: [copied] }), 'failed')[0]).toMatchObject({ copy: true });
  });

  it('a reason of a target counts only where a switched-on entry ticks it', () => {
    const off = entry({ enabled: false, pairs: [pair(OD, 'ok')] });
    expect(codes(facts({ targets: [OD, DISK], entries: [off, fine()] }))).toEqual([]);
  });

  it('equal codes: more days first, then the name in German order', () => {
    const late = (name: string, days: number): EntryFacts => entry({ name, pairs: [pair(DISK, 'overdue', { overdueDays: days })] });
    const said = reasonsOf(facts({ targets: [DISK], entries: [late('Zander', 3), late('Äpfel', 3), late('Öl', 5), late('Birne', 3)] }), NOW);
    expect(said.map((r) => (r.code === 'overdue' ? `${r.item} ${r.days}` : r.code))).toEqual(['Öl 5', 'Äpfel 3', 'Birne 3', 'Zander 3']);
    // Of one entry, by the name of the target.
    const two = entry({ name: 'Fotos', pairs: [pair(target('Zweite'), 'failed'), pair(target('Erste'), 'failed')] });
    expect(reasonsOf(facts({ entries: [two] }), NOW).map((r) => (r.code === 'failed' ? r.target : r.code))).toEqual(['Erste', 'Zweite']);
  });

  it('note reasons only when there is no error and no warning', () => {
    const waiting = entry({ stored: false });
    expect(codes(facts({ targets: [DISK], entries: [waiting] }))).toEqual(['setup_none_ticked']);
    const gone = entry({ stored: false, container: { state: 'gone' } });
    expect(codes(facts({ targets: [DISK], entries: [waiting, gone] }))).toEqual(['container_gone']);
    expect(codes(facts({ entries: [waiting, entry({ stored: false, container: { startFailedAt: ago(HOUR) } })] }))).toEqual(['container_start_failed']);
  });

  it('the old fault: a Docker warning never stands before a failed pair', () => {
    const paused = entry({ name: 'nextcloud', container: { state: 'paused' }, pairs: [pair(DISK, 'ok')] });
    const gone = entry({ name: 'Windows 11', vm: { state: 'gone' }, pairs: [pair(DISK, 'ok')] });
    const broken = entry({ name: 'Dokumente', pairs: [pair(DISK, 'failed')] });
    const f = facts({ targets: [DISK], entries: [paused, gone, broken] });
    expect(codes(f)).toEqual(['failed', 'vm_gone', 'container_paused']);
    expect(healthOf(f, reasonsOf(f, NOW))).toBe('error');
  });
});

describe('healthOf, pendingOf, idleNoteOf', () => {
  const health = (f: StatusFacts): string => healthOf(f, reasonsOf(f, NOW));

  it('healthOf gives idle, waiting, ok, warning and error by the order of Design 2.3', () => {
    const never = (spec: EntrySpec = {}): EntryFacts => entry({ stored: false, ...spec });
    // 1. An error goes first, also before anything was stored.
    expect(health(facts({ targets: [DISK], entries: [never({ pairs: [pair(DISK, 'failed')] })] }))).toBe('error');
    // 2. Nothing stored and no warning but no_target: idle; a warning makes it a warning.
    expect(health(facts())).toBe('idle');
    expect(health(facts({ targets: [DISK], entries: [never({ pairs: [pair(DISK, 'waiting')] })] }))).toBe('idle');
    expect(health(facts({ targets: [DISK], entries: [never({ pairs: [pair(DISK, 'waiting')] }), never()] }))).toBe('idle');
    expect(health(facts({ targets: [USB], entries: [never({ pairs: [pair(USB, 'usb_missing')] })] }))).toBe('warning');
    // A begun first upload is no longer idle: it waits.
    expect(health(facts({ targets: [BOX], entries: [never({ pairs: [pair(BOX, 'first_upload_paused', { upload: { doneBytes: 1, totalBytes: 9, remainingSeconds: null, uploadLimitMbit: null } })] })] }))).toBe('waiting');
    // 3. A warning.
    expect(health(facts({ targets: [DISK], entries: [entry({ pairs: [pair(DISK, 'overdue', { overdueDays: 2 })] })] }))).toBe('warning');
    // 4. A switched-on entry with a pair that waits: waiting, not a warning (Design 1, ZD1).
    expect(health(facts({ targets: [DISK], entries: [fine(), entry({ stored: false, pairs: [pair(DISK, 'waiting')] })] }))).toBe('waiting');
    expect(health(facts({ targets: [DISK], entries: [fine(), entry({ enabled: false, stored: false, pairs: [pair(DISK, 'waiting')] })] }))).toBe('ok');
    // 5. Else ok.
    expect(health(facts({ targets: [DISK], entries: [fine()] }))).toBe('ok');
  });

  it('idleNote is nothing_on, setup or ready only with idle', () => {
    const view = (f: StatusFacts) => statusOf(f, NOW);
    expect(view(facts())).toMatchObject({ health: 'idle', idleNote: 'nothing_on', reasons: [] });
    expect(view(facts({ targets: [DISK], entries: [entry({ enabled: false, stored: false })] }))).toMatchObject({ health: 'idle', idleNote: 'nothing_on' });
    expect(view(facts({ entries: [entry({ stored: false })] }))).toMatchObject({ health: 'idle', idleNote: 'setup', reasons: [{ code: 'setup_no_target' }] });
    expect(view(facts({ targets: [DISK], entries: [entry({ stored: false })] }))).toMatchObject({ health: 'idle', idleNote: 'setup', reasons: [{ code: 'setup_none_ticked' }] });
    expect(view(facts({ targets: [DISK], entries: [entry({ stored: false, pairs: [pair(DISK, 'waiting')] })] }))).toMatchObject({ health: 'idle', idleNote: 'ready' });
    // Ready also with a switched-on entry that ticks nothing beside one that does (no_target does not end idle).
    const beside = facts({ targets: [DISK], entries: [entry({ stored: false, pairs: [pair(DISK, 'waiting')] }), entry({ name: 'Fotos', stored: false })] });
    expect(view(beside)).toMatchObject({ health: 'idle', idleNote: 'ready', reasons: [{ code: 'no_target', item: 'Fotos' }] });
    for (const f of [facts({ targets: [DISK], entries: [fine()] }), facts({ targets: [DISK], entries: [entry({ pairs: [pair(DISK, 'failed')] })] })]) {
      expect(view(f).idleNote).toBeNull();
    }
    expect(idleNoteOf(facts(), 'ok', [])).toBeNull();
  });

  it('pending counts folders, containers and VMs that wait and are not overdue', () => {
    const upload = { doneBytes: 1, totalBytes: 9, remainingSeconds: null, uploadLimitMbit: null };
    const f = facts({
      targets: [DISK, BOX],
      entries: [
        entry({ pairs: [pair(DISK, 'waiting')] }),
        entry({ pairs: [pair(DISK, 'ok'), pair(BOX, 'waiting')] }),
        entry({ pairs: [pair(DISK, 'never')] }),
        entry({ pairs: [pair(DISK, 'overdue', { overdueDays: 3 })] }),
        entry({ enabled: false, pairs: [pair(DISK, 'waiting')] }),
        entry({ container: {}, pairs: [pair(BOX, 'first_upload_paused', { upload })] }),
        entry({ container: {}, pairs: [pair(DISK, 'ok')] }),
        entry({ vm: {}, pairs: [pair(DISK, 'waiting'), pair(BOX, 'waiting')] }),
        entry({ vm: {}, pairs: [pair(BOX, 'first_upload_stalled')] }),
      ],
    });
    expect(pendingOf(f)).toEqual({ folders: 2, containers: 1, vms: 1 });
    expect(pendingOf(facts())).toEqual({ folders: 0, containers: 0, vms: 0 });
  });
});

describe('the rules of the targets, the runs and the channels', () => {
  it('almost_full stays between 10 and 11 percent when it stood, and not without fresh space', () => {
    const at = (over: Partial<Target>, seen: string[] = []): string[] =>
      codes(facts({ targets: [{ ...DISK, totalBytes: 1000, checkedAt: ago(DAY), ...over }], entries: [fine()], seen: new Set(seen) }));
    const KEY = 'almost_full|-|Platte|-';
    expect(at({ freeBytes: 99 })).toEqual(['almost_full']);
    expect(at({ freeBytes: 100 })).toEqual([]);
    // Between 10 and 11 %: as it was.
    expect(at({ freeBytes: 105 })).toEqual([]);
    expect(at({ freeBytes: 105 }, [KEY])).toEqual(['almost_full']);
    expect(at({ freeBytes: 110 }, [KEY])).toEqual([]);
    // Without the notifications' memory: only the threshold of 10 %.
    expect(codes(facts({ targets: [{ ...DISK, freeBytes: 105, totalBytes: 1000, checkedAt: ago(DAY) }], entries: [fine()] }))).toEqual([]);
    // The space older than 8 days, never read, a total unknown, or an S3 store: unknown, no reason.
    expect(at({ freeBytes: 50, checkedAt: ago(8 * DAY) })).toEqual([]);
    expect(at({ freeBytes: 50, checkedAt: ago(8 * DAY - MIN) })).toEqual(['almost_full']);
    expect(at({ freeBytes: 50, checkedAt: null })).toEqual([]);
    expect(at({ freeBytes: 50, totalBytes: null })).toEqual([]);
    expect(at({ freeBytes: 50, kind: 's3' })).toEqual([]);
  });

  it('target_unreachable needs two checks 30 minutes apart and never stands for usb or nas', () => {
    const at = (over: Partial<Target>): string[] => {
      const t = { ...BOX, reachProblem: 'unreachable' as const, unreachableSince: ago(2 * HOUR), lastCheckAt: ago(2 * HOUR - 30 * MIN), unreachableChecks: 2, ...over };
      return codes(facts({ targets: [t], entries: [entry({ pairs: [pair(t, 'ok')] })] }));
    };
    expect(at({})).toEqual(['target_unreachable']);
    expect(at({ lastCheckAt: ago(2 * HOUR - 29 * MIN) })).toEqual([]);
    expect(at({ unreachableChecks: 1 })).toEqual([]);
    expect(at({ kind: 'usb' })).toEqual([]);
    expect(at({ kind: 'nas' })).toEqual([]);
    // Days of the calendar since the first failed check.
    const days = reasonsOf(facts({
      targets: [{ ...BOX, reachProblem: 'unreachable', unreachableSince: daysAgo(1, 23), lastCheckAt: ago(HOUR), unreachableChecks: 3 }],
      entries: [entry({ pairs: [pair(BOX, 'ok')] })],
    }), NOW);
    expect(days).toMatchObject([{ code: 'target_unreachable', days: 1 }]);
  });

  it('target_unreachable does not stand beside an expired sign-in of the same target', () => {
    const unreachable = {
      reachProblem: 'unreachable' as const, unreachableSince: ago(2 * HOUR), lastCheckAt: ago(HOUR), unreachableChecks: 2,
    };
    const at = (t: Target): string[] => codes(facts({ targets: [t], entries: [entry({ pairs: [pair(t, 'ok')] })] }));
    expect(at({ ...OD, ...unreachable })).toEqual(['signin_expired']);
    expect(at({ ...OD, ...unreachable, signin: 'ok' })).toEqual(['target_unreachable']);
    // A refused login of the same target stays: it says something the sign-in does not.
    expect(at({ ...OD, reachProblem: 'auth', lastCheckAt: ago(HOUR) })).toEqual(['signin_expired', 'target_refused']);
  });

  it('run_warning from a step without entry other than interrupted, until the next finished backup', () => {
    const said = (steps: Partial<RunStep>[]): string[] => codes(facts({ entries: [fine()], newestBackup: run('r', steps) }));
    expect(said([{ level: 'warning', code: 'prune_unreachable' }])).toEqual(['run_warning']);
    expect(said([{ level: 'warning', code: 'interrupted' }])).toEqual([]);
    // A backup the owner cancelled himself is no warning (ZD40).
    expect(said([{ level: 'warning', code: 'cancelled' }])).toEqual([]);
    expect(said([{ level: 'warning', code: 'cancelled' }, { level: 'warning', code: 'prune_unreachable' }])).toEqual(['run_warning']);
    expect(said([{ level: 'warning', code: 'file_unreadable', itemName: 'Dokumente' }])).toEqual([]);
    expect(said([{ level: 'error', code: 'prune_failed' }])).toEqual([]);
    expect(said([{ level: 'info', code: 'pruned' }, { level: 'warning', code: 'prune_states_missing' }])).toEqual(['run_warning']);
    // The next finished backup run, whatever its scope, ends it: only the newest counts.
    expect(codes(facts({ entries: [fine()], newestBackup: null }))).toEqual([]);
  });

  it('run_warning leaves out app_settings_failed, check_incomplete, check_paused and check_deferred, and counts check_states_missing', () => {
    const said = (steps: Partial<RunStep>[]): string[] => codes(facts({ entries: [fine()], newestBackup: run('r', steps) }));
    // A single time is no cause for worry (PD29): what stays, app_settings_failing and check_overdue tell.
    for (const code of ['app_settings_failed', 'check_incomplete', 'check_paused', 'check_deferred'] as const) {
      expect(said([{ level: 'warning', code }]), code).toEqual([]);
    }
    expect(said([{ level: 'warning', code: 'app_settings_failed' }, { level: 'warning', code: 'check_incomplete' }])).toEqual([]);
    // A missing disk he should see at once, as prune_states_missing.
    expect(said([{ level: 'warning', code: 'check_states_missing' }])).toEqual(['run_warning']);
    expect(said([{ level: 'warning', code: 'app_settings_failed' }, { level: 'warning', code: 'check_states_missing' }])).toEqual(['run_warning']);
    // A damage or a take-over is an error of the run, never its warning: their own reasons tell them.
    expect(said([{ level: 'error', code: 'check_damaged' }, { level: 'error', code: 'target_taken_over' }])).toEqual([]);
  });

  it('check_overdue never beside check_failed of the same target', () => {
    const OTHER = target('Zweite');
    const both = entry({ name: 'Beide', pairs: [pair(DISK, 'ok'), pair(OTHER, 'ok')] });
    const at = (row: Partial<TargetCheckRow>): string[] =>
      codes(facts({ targets: [DISK], entries: [fine()], checks: checksOf(checkRow('Platte', row)) }));
    expect(at({ lastCompleteAt: daysAgo(60) })).toEqual(['check_overdue']);
    // The last complete round long ago, and the next one found damage: only the damage.
    expect(at({ lastCompleteAt: daysAgo(60), result: 'damaged', resultAt: daysAgo(1), damage: DAMAGE })).toEqual(['check_failed']);
    // Damaged in the first round, the row made long ago.
    expect(at({ createdAt: daysAgo(90), result: 'damaged', resultAt: daysAgo(1), damage: DAMAGE })).toEqual(['check_failed']);
    // Another target that is overdue stands beside it.
    const two = facts({
      targets: [DISK, OTHER], entries: [both],
      checks: checksOf(
        checkRow('Platte', { createdAt: daysAgo(90), result: 'damaged', resultAt: daysAgo(1), damage: DAMAGE }),
        checkRow('Zweite', { createdAt: daysAgo(90) }),
      ),
    });
    expect(reasonsOf(two, NOW).map((r) => `${r.code} ${'target' in r ? r.target : ''}`)).toEqual(['check_failed Platte', 'check_overdue Zweite']);
    // Nor beside target_taken_over: this app checks no target another server took over, and „Jetzt prüfen" is refused there.
    expect(codes(facts({
      targets: [{ ...DISK, takenOverAt: daysAgo(2) }], entries: [fine()], checks: checksOf(checkRow('Platte', { lastCompleteAt: daysAgo(60) })),
    }))).toEqual(['target_taken_over']);
  });

  it('check_overdue more than 45 days after the last complete round, else after the row was made', () => {
    const at = (row: Partial<TargetCheckRow>): string[] =>
      codes(facts({ targets: [DISK], entries: [fine()], checks: checksOf(checkRow('Platte', row)) }));
    expect(at({ lastCompleteAt: ago(CHECK_OVERDUE_MS) })).toEqual([]);
    expect(at({ lastCompleteAt: ago(CHECK_OVERDUE_MS + 1) })).toEqual(['check_overdue']);
    expect(at({ createdAt: ago(CHECK_OVERDUE_MS) })).toEqual([]);
    expect(at({ createdAt: ago(CHECK_OVERDUE_MS + 1) })).toEqual(['check_overdue']);
    // A complete round counts from its start, not from when the row was made.
    expect(at({ createdAt: ago(CHECK_OVERDUE_MS + DAY), lastCompleteAt: ago(DAY) })).toEqual([]);
    // A round begun does not end it; only a complete one does.
    expect(at({ lastCompleteAt: ago(CHECK_OVERDUE_MS + 1), roundStartedAt: ago(HOUR), partsDone: 3 })).toEqual(['check_overdue']);
    // A time that cannot be read, or one after now (a clock set back), claims nothing.
    expect(at({ lastCompleteAt: 'kein Datum' })).toEqual([]);
    expect(at({ lastCompleteAt: new Date(NOW.getTime() + DAY).toISOString() })).toEqual([]);
    // The days of the calendar since then.
    expect(only(facts({ targets: [DISK], entries: [fine()], checks: checksOf(checkRow('Platte', { createdAt: daysAgo(50, 23) })) }), 'check_overdue'))
      .toMatchObject([{ days: 50 }]);
    // Without the rows (not given): nothing.
    expect(codes(facts({ targets: [DISK], entries: [fine()] }))).toEqual([]);
  });

  it('prune_failing and app_settings_failing from the third failure in a row, until one succeeds', () => {
    const at = (over: Partial<Target>): StatusReason[] => reasonsOf(facts({ targets: [{ ...DISK, ...over }], entries: [fine()] }), NOW);
    expect(PRUNE_FAILING_AFTER).toBe(3);
    expect(APP_SETTINGS_FAILING_AFTER).toBe(3);
    expect(at({ pruneFailures: 2, pruneFailedSince: daysAgo(2) })).toEqual([]);
    expect(at({ pruneFailures: 3, pruneFailedSince: daysAgo(2) })).toMatchObject([{ code: 'prune_failing', days: 2 }]);
    expect(at({ pruneFailures: 9, pruneFailedSince: daysAgo(8, 1) })).toMatchObject([{ code: 'prune_failing', days: 8 }]);
    expect(at({ appSettingsFailures: 2, appSettingsFailedSince: daysAgo(2) })).toEqual([]);
    expect(at({ appSettingsFailures: 3, appSettingsFailedSince: daysAgo(0, 3) })).toMatchObject([{ code: 'app_settings_failing', days: 0 }]);
    // Both of one target, by rank.
    expect(at({ pruneFailures: 3, pruneFailedSince: daysAgo(3), appSettingsFailures: 4, appSettingsFailedSince: daysAgo(3) }).map((r) => r.code))
      .toEqual(['prune_failing', 'app_settings_failing']);
  });

  it('other_writer while the confirmation is empty or older than the newest foreign state, compared as times', () => {
    const at = (otherWriterAck: string | null, otherWriterAt: string | null = daysAgo(1, 3)): string[] =>
      codes(facts({ targets: [{ ...DISK, otherWriterAt, otherWriterAck }], entries: [fine()] }));
    expect(at(null)).toEqual(['other_writer']);
    expect(at(daysAgo(2))).toEqual(['other_writer']);
    expect(at(daysAgo(1, 3))).toEqual([]);
    expect(at(daysAgo(0))).toEqual([]);
    // The same time written another way is the same time.
    expect(at(new Date(daysAgo(1, 3)).toISOString().replace('.000Z', 'Z'))).toEqual([]);
    expect(at('kein Datum')).toEqual(['other_writer']);
    expect(at(null, null)).toEqual([]);
  });

  it('a taken-over target raises no reason of its pairs, only target_taken_over (review A2, Important 2; P6)', () => {
    const taken = { ...DISK, takenOverAt: daysAgo(3), takenOverBy: 'andere' };
    const takenUsb = { ...USB, takenOverAt: daysAgo(3), takenOverBy: 'andere' };
    const old = (state: OverviewPair['state'], over: Partial<OverviewPair> = {}): EntryFacts => entry({
      name: `Alt ${state}`, pairs: [pair(taken, state, over)], neverDays: { Platte: 4 }, stalledDays: { Platte: 4 },
    });
    const entries = [
      old('overdue', { overdueDays: 2 }), old('failed'), old('never'), old('first_upload_stalled'), old('warning'), old('unreadable'),
      entry({ name: 'Alt USB', pairs: [pair(takenUsb, 'usb_missing')], missedDays: { USB: 3 } }),
    ];
    expect(reasonsOf(facts({ targets: [taken, takenUsb], entries }), NOW).map((r) => `${r.code} ${'target' in r ? r.target : ''}`))
      .toEqual(['target_taken_over Platte', 'target_taken_over USB']);
    // A target not taken over beside it keeps the reasons of its pairs.
    const both = entry({ name: 'Beide', pairs: [pair(taken, 'overdue', { overdueDays: 2 }), pair(BOX, 'overdue', { overdueDays: 2 })] });
    expect(reasonsOf(facts({ targets: [taken, BOX], entries: [both] }), NOW).map((r) => `${r.code} ${'target' in r ? r.target : ''}`))
      .toEqual(['target_taken_over Platte', 'overdue Box']);
    // Taken back (takenOverAt empty again): the reasons of its pairs stand as before.
    expect(codes(facts({ targets: [DISK], entries: [old('overdue', { overdueDays: 2 })] }))).toEqual(['overdue']);
  });

  it('the six reasons of Etappe 7 count only for a target a switched-on entry ticks', () => {
    const all: Partial<Target> = {
      takenOverAt: daysAgo(1), otherWriterAt: daysAgo(1), pruneFailures: 5, pruneFailedSince: daysAgo(5),
      appSettingsFailures: 5, appSettingsFailedSince: daysAgo(5),
    };
    const checks = checksOf(checkRow('Platte', { result: 'damaged', resultAt: daysAgo(1), damage: DAMAGE }));
    const off = entry({ enabled: false, pairs: [pair(DISK, 'ok')] });
    expect(codes(facts({ targets: [{ ...DISK, ...all }], entries: [off], checks }))).toEqual(['nothing_on']);
    expect(codes(facts({ targets: [{ ...DISK, ...all }], entries: [entry({ pairs: [pair(DISK, 'ok')] })], checks })))
      .toEqual(['target_taken_over', 'check_failed', 'other_writer', 'prune_failing', 'app_settings_failing']);
  });

  it('the key of each new reason stays while it stands, as its days, times and counts move', () => {
    const A = target('Alpha');
    const B = target('Beta');
    const C = target('Gamma');
    const ticks = entry({ name: 'Alles', pairs: [pair(A, 'ok'), pair(B, 'ok'), pair(C, 'ok')] });
    // Night 1, and five nights later: each run found the damage again, cleaning up and saving failed again, the other
    // server wrote again, and the overdue target got older.
    const night = (n: number): StatusFacts => facts({
      targets: [
        { ...A, takenOverAt: daysAgo(10, 3) },
        { ...B, otherWriterAt: daysAgo(6 - n, 3), pruneFailures: 2 + n, pruneFailedSince: daysAgo(10), appSettingsFailures: 2 + n, appSettingsFailedSince: daysAgo(9) },
        C,
      ],
      entries: [ticks],
      checks: checksOf(
        checkRow('Alpha'),
        checkRow('Beta', { result: 'damaged', resultAt: daysAgo(6 - n, 4), damage: { ...DAMAGE, errors: n } }),
        checkRow('Gamma', { createdAt: daysAgo(46 + n) }),
      ),
    });
    const first = reasonsOf(night(1), NOW);
    const later = reasonsOf(night(6), new Date(NOW.getTime() + 5 * DAY));
    expect(first.map((r) => r.code)).toEqual(['target_taken_over', 'check_failed', 'other_writer', 'prune_failing', 'app_settings_failing', 'check_overdue']);
    expect(later.map((r) => r.key)).toEqual(first.map((r) => r.key));
    expect(first.map((r) => r.key)).toEqual([
      'target_taken_over|-|Alpha|-', 'check_failed|-|Beta|-', 'other_writer|-|Beta|-', 'prune_failing|-|Beta|-',
      'app_settings_failing|-|Beta|-', 'check_overdue|-|Gamma|-',
    ]);
    // What moved is in the reason, not in its key.
    expect(later.find((r) => r.code === 'check_overdue')).toMatchObject({ days: 57 });
    expect(later.find((r) => r.code === 'other_writer')).toMatchObject({ at: daysAgo(0, 3) });
  });

  it('notify_failing after 24 hours of a switched-on channel without success', () => {
    const choices = { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false };
    const at = (failingSince: string | null, enabled = true): StatusReason[] =>
      only(facts({ entries: [fine()], channels: [{ kind: 'ha', choices: { ...choices, enabled }, failingSince }] }), 'notify_failing');
    expect(at(ago(DAY))).toEqual([]);
    expect(at(ago(DAY + MIN))).toMatchObject([{ channel: 'ha', days: 1, key: 'notify_failing|-|-|ha' }]);
    expect(at(ago(DAY + MIN), false)).toEqual([]);
    expect(at(null)).toEqual([]);
    expect(codes(facts({ entries: [fine()], channels: null }))).toEqual([]);
  });
});
