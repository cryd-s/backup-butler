import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunStep } from '../api-types.ts';
import { limitStruck, uniformLimits } from '../limits.ts';
import { ResticClient, ResticError, StatesCheckError, type RepoAccess, type SnapshotInfo } from '../restic/client.ts';
import { statesCheck } from '../restic/states-check.ts';
import { ReadGate } from '../restore/gate.ts';
import { RunEvents } from '../runs/events.ts';
import { ABORT_BY_STOP } from '../runs/runner.ts';
import { STATES_HOST_SETTING } from '../store/app-identity.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetHealth } from '../targets/service.ts';
import { checkStates, deleteStates, type DeleteStatesDeps, type DeleteStatesRequest } from './delete-states.ts';

// Calls through to the real rule; the spy only shows that checkStates uses it (F-m5).
vi.mock('../restic/states-check.ts', { spy: true });

const ID1 = '1'.repeat(64);
const ID2 = '2'.repeat(64);
const ID3 = '3'.repeat(64);
const ID4 = '4'.repeat(64);
const HOST_LINE = 'Stände löschen: ein Stand trägt einen anderen Rechnernamen';

function state(id: string, time: string, change: Partial<SnapshotInfo> = {}): SnapshotInfo {
  return {
    id, time, tags: ['kind-folder', 'item-i1', 'name-dokumente'], paths: ['/mnt/user/Dokumente'], host: 'unraid', summary: null, ...change,
  };
}

/** How restic reaches a target in these tests: never the access of another target. */
function access(targetId: string): RepoAccess {
  return { location: `/ziele/${targetId}`, passwordFile: '/geheim/passwort' };
}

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

/**
 * The next call of `mock` ends only on its signal (argument `at`); resolves once that call has come, so that a test
 * moves the clock only when the limit is armed.
 */
function reachedThen(mock: Mock, command: string, at: number): Promise<void> {
  const reached = Promise.withResolvers<void>();
  mock.mockImplementationOnce((...args: unknown[]) => {
    reached.resolve();
    return untilItsSignal(command, args[at] as AbortSignal);
  });
  return reached.promise;
}

type FakeRestic = Record<string, Mock> & { unlock: Mock; listStates: Mock; forgetStates: Mock; prune: Mock };

/** Every method of ResticClient as a mock: whatever the work calls shows. */
function fakeRestic(): FakeRestic {
  const names = Object.getOwnPropertyNames(ResticClient.prototype).filter((name) => name !== 'constructor');
  const all = Object.fromEntries(names.map((name) => [name, vi.fn()])) as Record<string, Mock>;
  for (const name of ['unlock', 'listStates', 'forgetStates', 'prune']) expect(all[name], name).toBeDefined();
  const restic = all as FakeRestic;
  restic.unlock.mockResolvedValue(undefined);
  restic.listStates.mockResolvedValue([]);
  return restic;
}

const REACHABLE: TargetHealth = { reachable: true, freeBytes: null, totalBytes: null };

describe('deleteStates', () => {
  let dir: string;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let events: RunEvents;
  let settings: SettingsStore;
  let gate: ReadGate;
  let restic: FakeRestic;
  let targetService: { access: Mock; check: Mock };
  let lines: string[];
  let deps: DeleteStatesDeps;
  let signal: AbortSignal;

  const local = (): Target => targets.get('t1')!;

  /** The run recorded last (queue times strictly increase: the newest is first). */
  const lastRun = () => {
    const newest = runs.list(1)[0];
    expect(newest).toBeDefined();
    return runs.get(newest!.id)!;
  };
  /** The steps of the run recorded last. */
  const steps = (): RunStep[] => lastRun().steps;
  /** How many runs are recorded. */
  const runCount = (): number => runs.list(100).length;
  const request = (change: Partial<DeleteStatesRequest> = {}): DeleteStatesRequest => ({
    targetId: 't1', itemId: 'i1', ids: [ID1], emptyConfirmed: false, ...change,
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-delete-states-'));
    db = openDatabase(path.join(dir, 'config'));
    items = new ItemStore(db);
    targets = new TargetStore(db);
    pairs = new PairStore(db);
    runs = new RunStore(db);
    events = new RunEvents();
    settings = new SettingsStore(db);
    targets.add({ id: 't1', name: 'Lokale Platte', kind: 'local', location: path.join(dir, 'ziel'), repoId: 'a'.repeat(64) });
    targets.add({
      id: 't2', name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64),
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
    });
    db.prepare(
      `insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
       values ('i1', 'folders', '/mnt/user/Dokumente', 'Dokumente', 1, '[]', '2026-11-01T00:00:00.000Z', '["t1","t2"]')`,
    ).run();
    gate = new ReadGate({ drainMs: 50, waitMs: 50, abortWaitMs: 50, readsPerTarget: () => 2 });
    restic = fakeRestic();
    targetService = {
      access: vi.fn((target: Target) => access(target.id)),
      check: vi.fn(async () => ({ ...REACHABLE })),
    };
    lines = [];
    deps = {
      items, pairs, targets, runs, events, settings, serverName: 'unraid', gate,
      targetService: targetService as unknown as DeleteStatesDeps['targetService'],
      restic: restic as unknown as DeleteStatesDeps['restic'],
      log: (line) => lines.push(line),
    };
    signal = new AbortController().signal;
    vi.mocked(statesCheck).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lowers the expected number by the removed ids only after exit 0', async () => {
    targets.setExpectedStates('t1', 5);
    restic.listStates.mockResolvedValue([state(ID1, '2026-11-29T03:00:00+01:00'), state(ID2, '2026-11-22T03:00:00+01:00'), state(ID3, '2026-11-20T03:00:00+01:00')]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1, ID2], remaining: [state(ID3, '2026-11-20T03:00:00+01:00')] });
    const end = await deleteStates(deps, { targetId: 't1', itemId: 'i1', ids: [ID1, ID2], emptyConfirmed: false }, signal);
    expect(end).toEqual({ ok: true, deleted: 2, remaining: 1, spaceFreedBy: 'next_run' });
    expect(targets.get('t1')!.expectedStates).toBe(3);
    expect(restic.forgetStates).toHaveBeenCalledWith(access('t1'), ['kind-folder', 'item-i1'], [ID1, ID2],
      { host: 'unraid', name: undefined }, expect.any(AbortSignal));
    expect(steps().map((s) => s.code)).toEqual(['state_deleted', 'state_deleted', 'states_deleted']);
    // The time of each state as freshly read, and the count, each naming the target and the folder.
    expect(steps().map((s) => [s.itemName, s.level, s.data])).toEqual([
      ['Dokumente', 'info', { targetName: 'Lokale Platte', stateTime: '2026-11-29T02:00:00.000Z' }],
      ['Dokumente', 'info', { targetName: 'Lokale Platte', stateTime: '2026-11-22T02:00:00.000Z' }],
      ['Dokumente', 'info', { count: 2, targetName: 'Lokale Platte' }],
    ]);
    expect(lastRun().result).toBe('ok');
    expect(runCount()).toBe(1);
  });

  it('says that a target over the internet frees its space in its own scheduled run', async () => {
    restic.listStates.mockResolvedValue([state(ID1, '2026-11-29T03:00:00+01:00'), state(ID2, '2026-11-22T03:00:00+01:00')]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1], remaining: [state(ID2, '2026-11-22T03:00:00+01:00')] });
    const end = await deleteStates(deps, request({ targetId: 't2' }), signal);
    expect(end).toEqual({ ok: true, deleted: 1, remaining: 1, spaceFreedBy: 'own_scheduled_run' });
  });

  it('delete states of a container uses kind-docker and leaves the folder\'s states', async () => {
    db.prepare(
      `insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
       values ('c1', 'docker', 'nextcloud', 'nextcloud', 1, '[]', '2026-11-01T00:00:00.000Z', '["t1"]')`,
    ).run();
    const container = (id: string, time: string): SnapshotInfo => state(id, time, { tags: ['kind-docker', 'item-c1'], paths: ['/mnt/user/appdata/nextcloud', '/dev/shm/x'] });
    const folderOfSameName = state(ID4, '2026-11-28T03:00:00+01:00', { tags: ['kind-folder', 'item-i1'] });
    const listed = [container(ID1, '2026-11-29T03:00:00+01:00'), container(ID2, '2026-11-22T03:00:00+01:00')];
    restic.listStates.mockResolvedValue([...listed, folderOfSameName]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1], remaining: [listed[1]!] });
    const end = await deleteStates(deps, request({ itemId: 'c1', area: 'docker' }), signal);
    expect(end).toEqual({ ok: true, deleted: 1, remaining: 1, spaceFreedBy: 'next_run' });
    expect(restic.listStates).toHaveBeenCalledWith(access('t1'), ['kind-docker', 'item-c1'], expect.any(AbortSignal));
    expect(restic.forgetStates).toHaveBeenCalledWith(access('t1'), ['kind-docker', 'item-c1'], [ID1], { host: 'unraid', name: undefined }, expect.any(AbortSignal));
    expect(lastRun().areas).toEqual(['docker']);
    // The same id as a folder is no container, and a container's request without its area finds no container.
    expect(await deleteStates(deps, request({ itemId: 'c1' }), signal)).toEqual({ ok: false, code: 'not_found' });
    // The folder's state is no state of the container in the check.
    expect(checkStates([...listed, folderOfSameName], 'c1', [ID4], { host: 'unraid' }, 'docker')).toMatchObject({ ok: false });
    expect(checkStates([...listed, folderOfSameName], 'i1', [ID4], { host: 'unraid' })).toMatchObject({ ok: true, remaining: 0 });
  });

  it('delete states of a VM uses kind-vm and leaves the container and the folder', async () => {
    db.prepare(
      `insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
       values ('v1', 'vms', '5a8b3c1e-0f7d-4b2a-9c61-7e2d4f8a1b30', 'Windows 11', 1, '[]', '2026-11-01T00:00:00.000Z', '["t1"]')`,
    ).run();
    const vm = (id: string, time: string): SnapshotInfo => state(id, time, { tags: ['kind-vm', 'item-v1'], paths: ['/mnt/user/domains/Windows 11/vdisk1.img', '/dev/shm/x'] });
    const container = state(ID4, '2026-11-28T03:00:00+01:00', { tags: ['kind-docker', 'item-v1'] });
    const listed = [vm(ID1, '2026-11-29T03:00:00+01:00'), vm(ID2, '2026-11-22T03:00:00+01:00')];
    restic.listStates.mockResolvedValue([...listed, container]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1], remaining: [listed[1]!] });
    const end = await deleteStates(deps, request({ itemId: 'v1', area: 'vms' }), signal);
    expect(end).toEqual({ ok: true, deleted: 1, remaining: 1, spaceFreedBy: 'next_run' });
    expect(restic.listStates).toHaveBeenCalledWith(access('t1'), ['kind-vm', 'item-v1'], expect.any(AbortSignal));
    expect(restic.forgetStates).toHaveBeenCalledWith(access('t1'), ['kind-vm', 'item-v1'], [ID1], { host: 'unraid', name: undefined }, expect.any(AbortSignal));
    expect(lastRun().areas).toEqual(['vms']);
    expect(await deleteStates(deps, request({ itemId: 'v1' }), signal)).toEqual({ ok: false, code: 'not_found' });
    expect(checkStates([...listed, container], 'v1', [ID4], { host: 'unraid' }, 'vms')).toMatchObject({ ok: false });
  });

  it('lets the pair follow the newest remaining state', async () => {
    const upload = { doneBytes: 100, totalBytes: 400, progressAt: '2026-11-28T03:00:00.000Z', rateBytesPerSecond: 50 };
    const begin = (): void => {
      pairs.ensure('i1', 't1');
      pairs.update('i1', 't1', {
        lastSnapshotId: ID1, lastSuccessAt: '2026-11-29T02:10:00.000Z', lastResult: 'warning', lastWarning: 'unreadable',
        lastDurationSeconds: 60, firstComplete: true,
      });
      pairs.setUpload('i1', 't1', upload);
    };
    const newest = state(ID1, '2026-11-29T03:00:00+01:00');
    const middle = state(ID2, '2026-11-22T03:00:00+01:00', { summary: { sizeBytes: 1, addedBytes: 1, files: 1, endedAt: null } });
    const oldest = state(ID3, '2026-11-20T03:00:00+01:00', { summary: { sizeBytes: 1, addedBytes: 1, files: 1, endedAt: '2026-11-20T03:05:00+01:00' } });

    // The newest goes: the pair follows the next one, with the end of its backup as the time of its success.
    begin();
    restic.listStates.mockResolvedValue([newest, middle, oldest]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1, ID2], remaining: [oldest] });
    expect(await deleteStates(deps, request({ ids: [ID1, ID2] }), signal)).toMatchObject({ ok: true, remaining: 1 });
    expect(pairs.get('i1', 't1')).toMatchObject({
      lastSnapshotId: ID3, lastSuccessAt: '2026-11-20T02:05:00.000Z', lastResult: 'warning', lastWarning: 'unreadable', firstComplete: true,
    });

    // Without a summary, the time of the state.
    begin();
    restic.listStates.mockResolvedValue([newest, middle, oldest]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1], remaining: [middle, oldest] });
    expect(await deleteStates(deps, request({ ids: [ID1] }), signal)).toMatchObject({ ok: true, remaining: 2 });
    expect(pairs.get('i1', 't1')).toMatchObject({ lastSnapshotId: ID2, lastSuccessAt: '2026-11-22T02:00:00.000Z' });

    // The newest stays: the pair stays as it is.
    begin();
    const before = pairs.get('i1', 't1');
    restic.listStates.mockResolvedValue([newest, middle, oldest]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID2], remaining: [newest, oldest] });
    expect(await deleteStates(deps, request({ ids: [ID2] }), signal)).toMatchObject({ ok: true, remaining: 2 });
    expect(pairs.get('i1', 't1')).toEqual(before);

    // None stays: the pair waits for its first backup; the first upload and the hold are left as they are.
    begin();
    items.setSourceState('i1', { holdBytes: 5000 });
    restic.listStates.mockResolvedValue([newest, middle, oldest]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1, ID2, ID3], remaining: [] });
    expect(await deleteStates(deps, request({ ids: [ID1, ID2, ID3], emptyConfirmed: true }), signal)).toMatchObject({ ok: true, remaining: 0 });
    expect(pairs.get('i1', 't1')).toEqual({
      itemId: 'i1', targetId: 't1', lastSuccessAt: null, lastSnapshotId: null, lastResult: null, lastWarning: null,
      lastDurationSeconds: 60, firstComplete: false, upload,
    });
    expect(items.sourceState('i1').holdBytes).toBe(5000);
  });

  it('keeps the expected number when forget fails, is aborted or runs out of time after the ids were found', async () => {
    const listed = [state(ID1, '2026-11-29T03:00:00+01:00'), state(ID2, '2026-11-22T03:00:00+01:00')];
    const fresh = async (): Promise<void> => {
      targets.setExpectedStates('t1', 5);
      restic.listStates.mockResolvedValue(listed);
    };

    // forget fails: a part may be gone.
    await fresh();
    restic.forgetStates.mockRejectedValueOnce(new ResticError('forget', 'locked', 1, 'locked'));
    expect(await deleteStates(deps, request(), signal)).toEqual({ ok: false, code: 'states_partly_deleted' });
    expect(targets.get('t1')!.expectedStates).toBe(5);
    expect(steps().map((s) => s.code)).toEqual(['delete_failed']);

    // The read inside forgetStates fails: nothing is gone.
    await fresh();
    restic.forgetStates.mockRejectedValueOnce(new ResticError('snapshots', 'other', 1, 'kaputt'));
    expect(await deleteStates(deps, request(), signal)).toEqual({ ok: false, code: 'states_not_deleted' });
    expect(targets.get('t1')!.expectedStates).toBe(5);

    // The app stops while forget runs.
    await fresh();
    const stop = new AbortController();
    restic.forgetStates.mockImplementationOnce((...args: unknown[]) => {
      stop.abort(ABORT_BY_STOP);
      return untilItsSignal('forget', args[4] as AbortSignal);
    });
    expect(await deleteStates(deps, request(), stop.signal)).toEqual({ ok: false, code: 'states_partly_deleted' });
    expect(targets.get('t1')!.expectedStates).toBe(5);
    expect(steps().map((s) => [s.code, s.data])).toEqual([['interrupted', {}]]);
    expect(lastRun().result).toBe('interrupted');

    // The limit strikes while forget runs.
    await fresh();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reached = reachedThen(restic.forgetStates, 'forget', 4);
    const pending = deleteStates({ ...deps, limits: uniformLimits(1000) }, request(), signal);
    await reached;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual({ ok: false, code: 'states_partly_deleted' });
    expect(targets.get('t1')!.expectedStates).toBe(5);
    expect(steps().map((s) => s.code)).toEqual(['delete_timed_out']);
    expect(lastRun().result).toBe('error');
  });

  it('closes the gate and checks the target before any other call', async () => {
    const order: string[] = [];
    const close = gate.close.bind(gate);
    const open = gate.open.bind(gate);
    vi.spyOn(gate, 'close').mockImplementation(async (id) => {
      order.push(`gate.close ${id}`);
      await close(id);
    });
    vi.spyOn(gate, 'open').mockImplementation((id) => {
      order.push(`gate.open ${id}`);
      open(id);
    });
    targetService.check.mockImplementation(async (id: string) => {
      order.push(`check ${id}`);
      // The gate is closed while the work is at the target.
      expect(gate.closed('t1')).toBe(true);
      return { ...REACHABLE };
    });
    restic.unlock.mockImplementation(async () => { order.push('unlock'); });
    restic.listStates.mockImplementation(async () => {
      order.push('listStates');
      return [state(ID1, '2026-11-29T03:00:00+01:00'), state(ID2, '2026-11-22T03:00:00+01:00')];
    });
    restic.forgetStates.mockImplementation(async () => {
      order.push('forgetStates');
      return { removedIds: [ID1], remaining: [state(ID2, '2026-11-22T03:00:00+01:00')] };
    });
    expect(await deleteStates(deps, request(), signal)).toMatchObject({ ok: true });
    expect(order).toEqual(['gate.close t1', 'check t1', 'unlock', 'listStates', 'forgetStates', 'gate.open t1']);
    expect(gate.closed('t1')).toBe(false);

    // Not reachable: nothing but the check.
    order.length = 0;
    targetService.check.mockImplementation(async (id: string) => {
      order.push(`check ${id}`);
      return { reachable: false, freeBytes: null, totalBytes: null };
    });
    expect(await deleteStates(deps, request(), signal)).toEqual({ ok: false, code: 'target_unreachable' });
    expect(order).toEqual(['gate.close t1', 'check t1', 'gate.open t1']);

    // A throw at the target, and one of the log itself: the gate opens again, the work does not reject.
    order.length = 0;
    targetService.check.mockImplementation(async (id: string) => {
      order.push(`check ${id}`);
      return { ...REACHABLE };
    });
    restic.listStates.mockImplementation(async () => {
      order.push('listStates');
      throw new Error('kaputt');
    });
    expect(await deleteStates(deps, request(), signal)).toEqual({ ok: false, code: 'states_not_deleted' });
    expect(order).toEqual(['gate.close t1', 'check t1', 'unlock', 'listStates', 'gate.open t1']);
    expect(gate.closed('t1')).toBe(false);

    order.length = 0;
    vi.spyOn(runs, 'add').mockImplementation(() => {
      throw new Error('Datenbank kaputt');
    });
    expect(await deleteStates(deps, request(), signal)).toEqual({ ok: false, code: 'states_not_deleted' });
    expect(order).toEqual(['gate.close t1', 'gate.open t1']);
    expect(gate.closed('t1')).toBe(false);
  });

  it('answers a target that does not answer in time as target_timed_out, with nothing called at it', async () => {
    targetService.check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 90_000 });
    expect(await deleteStates(deps, request({ targetId: 't2' }), signal)).toEqual({ ok: false, code: 'target_timed_out' });
    expect(steps().map((s) => [s.code, s.data])).toEqual([
      ['target_unreachable', { targetName: 'Storage Box', targetKind: 'storagebox', reason: 'timed_out', limitSeconds: 90 }],
    ]);
    expect(restic.unlock).not.toHaveBeenCalled();

    targetService.check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
    expect(await deleteStates(deps, request({ targetId: 't2' }), signal)).toEqual({ ok: false, code: 'target_unreachable' });
    expect(steps().map((s) => [s.code, s.data, s.itemName])).toEqual([
      ['target_unreachable', { targetName: 'Storage Box', targetKind: 'storagebox' }, 'Dokumente'],
    ]);
    expect(lastRun().result).toBe('error');
    for (const name of ['unlock', 'listStates', 'forgetStates', 'prune']) expect(restic[name], name).not.toHaveBeenCalled();
  });

  it('refuses to empty a target without emptyConfirmed', async () => {
    targets.setExpectedStates('t1', 3);
    const all = [state(ID1, '2026-11-29T03:00:00+01:00'), state(ID2, '2026-11-22T03:00:00+01:00'), state(ID3, '2026-11-20T03:00:00+01:00')];
    restic.listStates.mockResolvedValue(all);
    expect(await deleteStates(deps, request({ ids: [ID1, ID2, ID3] }), signal)).toEqual({ ok: false, code: 'last_state_unconfirmed' });
    expect(restic.forgetStates).not.toHaveBeenCalled();
    expect(targets.get('t1')!.expectedStates).toBe(3);
    expect(steps().map((s) => [s.code, s.data])).toEqual([
      ['delete_failed', { reason: 'other', targetName: 'Lokale Platte', refused: 'last_state_unconfirmed', forgetBegan: 0 }],
    ]);

    restic.forgetStates.mockResolvedValue({ removedIds: [ID1, ID2, ID3], remaining: [] });
    expect(await deleteStates(deps, request({ ids: [ID1, ID2, ID3], emptyConfirmed: true }), signal))
      .toEqual({ ok: true, deleted: 3, remaining: 0, spaceFreedBy: 'next_run' });
    expect(targets.get('t1')!.expectedStates).toBe(0);
  });

  it('compares the typed name of a former folder with a fresh listing', async () => {
    // i9 is no folder of the app: only its states are left, named after the path of the newest.
    const former = (id: string, time: string, folder: string): SnapshotInfo =>
      state(id, time, { tags: ['kind-folder', 'item-i9', 'name-ub-test'], paths: [`/mnt/user/${folder}`] });
    const listed = [former(ID1, '2026-11-29T03:00:00+01:00', 'ub-test'), former(ID2, '2026-11-22T03:00:00+01:00', 'ub-alt')];
    restic.listStates.mockResolvedValue(listed);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID2], remaining: [listed[0]] });
    expect(await deleteStates(deps, request({ itemId: 'i9', ids: [ID2], formerName: 'ub-test' }), signal)).toMatchObject({ ok: true, deleted: 1 });
    expect(restic.listStates).toHaveBeenCalledWith(access('t1'), ['kind-folder', 'item-i9'], expect.any(AbortSignal));
    expect(restic.forgetStates).toHaveBeenCalledWith(access('t1'), ['kind-folder', 'item-i9'], [ID2],
      { host: 'unraid', name: 'ub-test' }, expect.any(AbortSignal));
    expect(steps().map((s) => s.itemName)).toEqual(['ub-test', 'ub-test']);
    expect(lastRun().scope).toEqual({ kind: 'item', itemId: 'i9' });

    // The fresh listing names it otherwise: nothing deleted, the run names the folder as the listing does.
    restic.forgetStates.mockClear();
    expect(await deleteStates(deps, request({ itemId: 'i9', ids: [ID2], formerName: 'ub-tset' }), signal))
      .toEqual({ ok: false, code: 'name_mismatch' });
    expect(restic.forgetStates).not.toHaveBeenCalled();
    expect(steps().map((s) => [s.code, s.itemName, s.data])).toEqual([
      ['delete_failed', 'ub-test', { reason: 'other', targetName: 'Lokale Platte', refused: 'name_mismatch', forgetBegan: 0 }],
    ]);

    // forgetStates itself finds another name: the same.
    restic.forgetStates.mockRejectedValue(new StatesCheckError('name', ID2));
    expect(await deleteStates(deps, request({ itemId: 'i9', ids: [ID2], formerName: 'ub-test' }), signal))
      .toEqual({ ok: false, code: 'name_mismatch' });
    expect(steps().map((s) => s.data.refused)).toEqual(['name_mismatch']);

    // A step before the fresh list never names the folder as typed: a typo must not become the title of the run.
    for (const health of [
      { reachable: false, freeBytes: null, totalBytes: null },
      { reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 60_000 },
    ]) {
      targetService.check.mockResolvedValueOnce(health);
      expect(await deleteStates(deps, request({ itemId: 'i9', ids: [ID2], formerName: 'ub-tset' }), signal)).toMatchObject({ ok: false });
      expect(steps().map((s) => [s.code, s.itemName])).toEqual([['target_unreachable', null]]);
    }
    restic.unlock.mockRejectedValueOnce(new ResticError('unlock', 'other', 1, ''));
    expect(await deleteStates(deps, request({ itemId: 'i9', ids: [ID2], formerName: 'ub-tset' }), signal))
      .toEqual({ ok: false, code: 'states_not_deleted' });
    expect(steps().map((s) => [s.code, s.itemName])).toEqual([['delete_failed', null]]);
    const stop = new AbortController();
    targetService.check.mockImplementationOnce(async () => {
      stop.abort(ABORT_BY_STOP);
      return { reachable: false, freeBytes: null, totalBytes: null };
    });
    expect(await deleteStates(deps, request({ itemId: 'i9', ids: [ID2], formerName: 'ub-tset' }), stop.signal))
      .toEqual({ ok: false, code: 'states_not_deleted' });
    expect(steps().map((s) => [s.code, s.itemName])).toEqual([['interrupted', null]]);
  });

  it('refuses a removed folder whose id the app has as a folder', async () => {
    const recorded = runCount();
    const closing = vi.spyOn(gate, 'close');
    expect(await deleteStates(deps, request({ formerName: 'Dokumente' }), signal)).toEqual({ ok: false, code: 'not_found' });
    expect(runCount()).toBe(recorded);
    expect(closing).not.toHaveBeenCalled();
    expect(targetService.check).not.toHaveBeenCalled();
    expect(targetService.access).not.toHaveBeenCalled();
    for (const [name, mock] of Object.entries(restic)) expect(mock, name).not.toHaveBeenCalled();
  });

  it('deletes in the request\'s target only', async () => {
    restic.listStates.mockResolvedValue([state(ID1, '2026-11-29T03:00:00+01:00'), state(ID2, '2026-11-22T03:00:00+01:00')]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1], remaining: [state(ID2, '2026-11-22T03:00:00+01:00')] });
    targets.setExpectedStates('t1', 2);
    targets.setExpectedStates('t2', 2);
    expect(await deleteStates(deps, request(), signal)).toMatchObject({ ok: true });
    expect(targetService.access.mock.calls.map(([target]) => (target as Target).id)).toEqual(['t1']);
    expect(targetService.check.mock.calls.map(([id]) => id)).toEqual(['t1']);
    for (const name of ['unlock', 'listStates', 'forgetStates']) {
      expect(restic[name]!.mock.calls.map(([repo]) => repo), name).toEqual([access('t1')]);
    }
    expect(targets.get('t1')!.expectedStates).toBe(1);
    expect(targets.get('t2')!.expectedStates).toBe(2);
  });

  it('logs no restic or rclone text and no secret for a target over the internet', async () => {
    const secret = 'sftp://u1:geheim@host';
    const listed = [state(ID1, '2026-11-29T03:00:00+01:00'), state(ID2, '2026-11-22T03:00:00+01:00')];
    const failures: [string, () => void][] = [
      ['forget', () => restic.forgetStates.mockRejectedValueOnce(new ResticError('forget', 'other', 1, secret))],
      ['snapshots', () => restic.forgetStates.mockRejectedValueOnce(new ResticError('snapshots', 'other', 1, secret))],
      ['listStates', () => restic.listStates.mockRejectedValueOnce(new ResticError('snapshots', 'other', 1, secret))],
      ['unlock', () => restic.unlock.mockRejectedValueOnce(new ResticError('unlock', 'other', 1, secret))],
      ['no restic error', () => restic.forgetStates.mockRejectedValueOnce(new Error(secret))],
    ];
    for (const [what, fail] of failures) {
      lines.length = 0;
      restic.listStates.mockResolvedValue(listed);
      fail();
      const end = await deleteStates(deps, request({ targetId: 't2' }), signal);
      expect(end.ok, what).toBe(false);
      const written = JSON.stringify(lastRun());
      for (const word of ['geheim', 'host']) {
        expect(written, `${what}: ${word}`).not.toContain(word);
        for (const line of lines) expect(line, `${what}: ${word}`).not.toContain(word);
      }
      expect(JSON.stringify(end), what).not.toContain('geheim');
      expect(steps()[0]!.detail, what).toBeNull();
    }

    // On a path restic's words are kept as they are elsewhere: they name no secret there.
    restic.forgetStates.mockRejectedValueOnce(new ResticError('forget', 'other', 1, 'Fatal: /ziel ist kaputt'));
    await deleteStates(deps, request(), signal);
    expect(steps()[0]!.detail).toBe('Fatal: /ziel ist kaputt');
  });

  it('never calls prune', async () => {
    restic.listStates.mockResolvedValue([state(ID1, '2026-11-29T03:00:00+01:00'), state(ID2, '2026-11-22T03:00:00+01:00')]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1, ID2], remaining: [] });
    expect(await deleteStates(deps, request({ ids: [ID1, ID2], emptyConfirmed: true }), signal)).toMatchObject({ ok: true });
    restic.forgetStates.mockRejectedValueOnce(new ResticError('forget', 'other', 1, ''));
    await deleteStates(deps, request(), signal);
    const called = Object.entries(restic).filter(([, mock]) => mock.mock.calls.length > 0).map(([name]) => name).sort();
    expect(called).toEqual(['forgetStates', 'listStates', 'unlock']);
    expect(restic.prune).not.toHaveBeenCalled();
  });

  // M11 (final review): another host has a code of its own (it was states_changed before).
  it('refuses on missing and other tags as states_changed, and on another host as states_other_host', async () => {
    const pair = { lastSnapshotId: ID1, lastSuccessAt: '2026-11-29T02:10:00.000Z', lastResult: 'ok', firstComplete: true } as const;
    pairs.ensure('i1', 't1');
    pairs.update('i1', 't1', pair);
    const kept = pairs.get('i1', 't1');
    const other = state(ID2, '2026-11-22T03:00:00+01:00');
    const cases: [string, SnapshotInfo[]][] = [
      ['missing', [other]],
      ['tags', [state(ID1, '2026-11-29T03:00:00+01:00', { tags: ['kind-folder', 'item-i1', 'name-dokumente', 'x'] }), other]],
      ['host', [state(ID1, '2026-11-29T03:00:00+01:00', { host: 'anderer' }), other]],
    ];
    const codeOf = (rule: string): string => (rule === 'host' ? 'states_other_host' : 'states_changed');
    for (const [rule, listed] of cases) {
      lines.length = 0;
      targets.setExpectedStates('t1', 5);
      restic.listStates.mockResolvedValue(listed);
      expect(await deleteStates(deps, request(), signal), rule).toEqual({ ok: false, code: codeOf(rule) });
      expect(restic.forgetStates, rule).not.toHaveBeenCalled();
      expect(targets.get('t1')!.expectedStates, rule).toBe(5);
      expect(pairs.get('i1', 't1'), rule).toEqual(kept);
      expect(steps().map((s) => [s.code, s.data]), rule).toEqual([
        ['delete_failed', { reason: 'other', targetName: 'Lokale Platte', refused: codeOf(rule), forgetBegan: 0 }],
      ]);
      // Only another host is told in the log, without its name.
      expect(lines, rule).toEqual(rule === 'host' ? [HOST_LINE] : []);
    }

    // The same when forgetStates' own check refuses.
    for (const rule of ['missing', 'tags', 'host'] as const) {
      lines.length = 0;
      restic.listStates.mockResolvedValue([state(ID1, '2026-11-29T03:00:00+01:00'), other]);
      restic.forgetStates.mockRejectedValueOnce(new StatesCheckError(rule, ID1));
      expect(await deleteStates(deps, request(), signal), rule).toEqual({ ok: false, code: codeOf(rule) });
      expect(targets.get('t1')!.expectedStates, rule).toBe(5);
      expect(pairs.get('i1', 't1'), rule).toEqual(kept);
      expect(steps().map((s) => s.data.refused), rule).toEqual([codeOf(rule)]);
      expect(lines, rule).toEqual(rule === 'host' ? [HOST_LINE] : []);
    }
  });

  it('records a state deletion as its own kind with marks for the log', async () => {
    const listed = [state(ID1, '2026-11-29T03:00:00+01:00'), state(ID2, '2026-11-22T03:00:00+01:00')];
    restic.listStates.mockResolvedValue(listed);

    // A refusal.
    expect(await deleteStates(deps, request({ ids: [ID4] }), signal)).toEqual({ ok: false, code: 'states_changed' });
    const refused = lastRun();
    expect(runCount()).toBe(1);
    expect(refused).toMatchObject({ kind: 'delete_states', trigger: 'manual', scope: { kind: 'item', itemId: 'i1' }, result: 'error' });
    expect(refused.startedAt).not.toBeNull();
    expect(refused.finishedAt).not.toBeNull();
    expect(refused.steps.map((s) => [s.level, s.code, s.data])).toEqual([
      ['error', 'delete_failed', { reason: 'other', targetName: 'Lokale Platte', refused: 'states_changed', forgetBegan: 0 }],
    ]);

    // forget fails.
    restic.forgetStates.mockRejectedValueOnce(new ResticError('forget', 'locked', 1, ''));
    await deleteStates(deps, request(), signal);
    expect(steps().map((s) => [s.level, s.code, s.data])).toEqual([
      ['error', 'delete_failed', { reason: 'locked', targetName: 'Lokale Platte', forgetBegan: 1 }],
    ]);

    // The read before forget fails: forget never began.
    restic.forgetStates.mockRejectedValueOnce(new ResticError('snapshots', 'wrong_password', 1, ''));
    await deleteStates(deps, request(), signal);
    expect(steps().map((s) => [s.level, s.code, s.data])).toEqual([
      ['error', 'delete_failed', { reason: 'wrong_password', targetName: 'Lokale Platte', forgetBegan: 0 }],
    ]);

    // A limit of the client itself (the silence) is named with its seconds as well.
    restic.forgetStates.mockRejectedValueOnce(new ResticError('forget', 'stalled', null, '', 900_000));
    await deleteStates(deps, request(), signal);
    expect(steps().map((s) => [s.level, s.code, s.data])).toEqual([
      ['error', 'delete_failed', { reason: 'stalled', targetName: 'Lokale Platte', forgetBegan: 1, limitSeconds: 900 }],
    ]);

    // The limit strikes during forget: its seconds come from the limit, no fixed number.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reached = reachedThen(restic.forgetStates, 'forget', 4);
    const pending = deleteStates({ ...deps, limits: uniformLimits(1000) }, request(), signal);
    await reached;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual({ ok: false, code: 'states_partly_deleted' });
    expect(steps().map((s) => [s.level, s.code, s.data])).toEqual([
      ['error', 'delete_timed_out', { targetName: 'Lokale Platte', limitSeconds: 1 }],
    ]);
    expect(lines).toContain('Zeitgrenze: Stände löschen nach 1 s abgebrochen');

    // The limit strikes before forget began: nothing deleted.
    const listing = reachedThen(restic.listStates, 'snapshots', 2);
    const early = deleteStates({ ...deps, limits: uniformLimits(1000) }, request(), signal);
    await listing;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await early).toEqual({ ok: false, code: 'states_not_deleted' });
    expect(steps().map((s) => [s.level, s.code, s.data])).toEqual([
      ['error', 'delete_failed', { reason: 'timed_out', targetName: 'Lokale Platte', forgetBegan: 0, limitSeconds: 1 }],
    ]);
  });

  it('counts only this host\'s states and re-reads the folder', async () => {
    // A state of another host with both tags: deleting ours would leave none of this host.
    const ours = state(ID1, '2026-11-22T03:00:00+01:00');
    const theirs = state(ID2, '2026-11-29T03:00:00+01:00', { host: 'anderer' });
    restic.listStates.mockResolvedValue([theirs, ours]);
    expect(await deleteStates(deps, request(), signal)).toEqual({ ok: false, code: 'last_state_unconfirmed' });
    expect(restic.forgetStates).not.toHaveBeenCalled();

    // Confirmed: the pair waits, the other host's state does not count for it.
    pairs.ensure('i1', 't1');
    pairs.update('i1', 't1', { lastSnapshotId: ID1, lastSuccessAt: '2026-11-22T02:10:00.000Z', lastResult: 'ok', firstComplete: true });
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1], remaining: [theirs] });
    expect(await deleteStates(deps, request({ emptyConfirmed: true }), signal)).toEqual({ ok: true, deleted: 1, remaining: 0, spaceFreedBy: 'next_run' });
    expect(pairs.get('i1', 't1')).toMatchObject({ lastSnapshotId: null, lastSuccessAt: null, firstComplete: false });

    // The folder was removed between the request and the work: nothing recorded, nothing called at the target.
    const recorded = runCount();
    vi.clearAllMocks();
    const closing = vi.spyOn(gate, 'close');
    items.remove('i1');
    expect(await deleteStates(deps, request(), signal)).toEqual({ ok: false, code: 'not_found' });
    expect(runCount()).toBe(recorded);
    expect(closing).not.toHaveBeenCalled();
    expect(targetService.check).not.toHaveBeenCalled();
    expect(targetService.access).not.toHaveBeenCalled();
    for (const [name, mock] of Object.entries(restic)) expect(mock, name).not.toHaveBeenCalled();

    // The same for a target that is gone.
    expect(await deleteStates(deps, request({ targetId: 'weg' }), signal)).toEqual({ ok: false, code: 'not_found' });
    expect(runCount()).toBe(recorded);
    expect(targetService.check).not.toHaveBeenCalled();
  });

  it('with statesHost only states of that host are deleted', async () => {
    // Design 2.6: after a connect this server's states carry the old server's name.
    const withHost = { ...deps, statesHost: () => 'Alter-Server' };
    const ours = state(ID1, '2026-11-29T03:00:00+01:00', { host: 'Alter-Server' });
    const kept = state(ID3, '2026-11-20T03:00:00+01:00', { host: 'Alter-Server' });
    const byServerName = state(ID2, '2026-11-22T03:00:00+01:00');
    restic.listStates.mockResolvedValue([ours, byServerName, kept]);
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1], remaining: [byServerName, kept] });
    // Only the states of that host count as remaining: the one named after serverName is another server's.
    expect(await deleteStates(withHost, request(), signal)).toEqual({ ok: true, deleted: 1, remaining: 1, spaceFreedBy: 'next_run' });
    expect(restic.forgetStates).toHaveBeenCalledWith(access('t1'), ['kind-folder', 'item-i1'], [ID1],
      { host: 'Alter-Server', name: undefined }, expect.any(AbortSignal));
    // A state named after serverName is now another host's: refused, nothing deleted.
    restic.forgetStates.mockClear();
    expect(await deleteStates(withHost, request({ ids: [ID2] }), signal)).toEqual({ ok: false, code: 'states_other_host' });
    expect(restic.forgetStates).not.toHaveBeenCalled();
    // Without statesHost, as before: the name of serverName.
    // It is the only state of that name, so emptying is confirmed.
    restic.forgetStates.mockResolvedValue({ removedIds: [ID2], remaining: [ours, kept] });
    expect(await deleteStates(deps, request({ ids: [ID2], emptyConfirmed: true }), signal))
      .toEqual({ ok: true, deleted: 1, remaining: 0, spaceFreedBy: 'next_run' });
    expect(restic.forgetStates).toHaveBeenLastCalledWith(access('t1'), ['kind-folder', 'item-i1'], [ID2],
      { host: 'unraid', name: undefined }, expect.any(AbortSignal));
    // The route gives no statesHost: there the setting states_host names the host (statesHostOf over deps.settings).
    settings.set(STATES_HOST_SETTING, 'Alter-Server');
    restic.forgetStates.mockResolvedValue({ removedIds: [ID1], remaining: [byServerName, kept] });
    expect(await deleteStates(deps, request(), signal)).toMatchObject({ ok: true, deleted: 1 });
    expect(restic.forgetStates).toHaveBeenLastCalledWith(access('t1'), ['kind-folder', 'item-i1'], [ID1],
      { host: 'Alter-Server', name: undefined }, expect.any(AbortSignal));
  });
});

describe('checkStates', () => {
  const TAGS = ['kind-folder', 'item-i1'] as const;

  it('checkStates answers with the rule of forgetStates, without a process', () => {
    const states = [
      state(ID1, '2026-11-01T03:00:00+01:00'),
      state(ID2, '2026-11-02T03:00:00.123456789+01:00', { paths: ['/mnt/user/Dokumente-neu'] }),
      state(ID3, '2026-11-03T03:00:00Z', { host: 'anderer' }),
    ];
    vi.mocked(statesCheck).mockClear();
    expect(checkStates(states, 'i1', [ID1], { host: 'unraid' })).toEqual({ ok: true, remaining: 1, times: ['2026-11-01T02:00:00.000Z'] });
    expect(statesCheck).toHaveBeenCalledWith(states, TAGS, [ID1], { host: 'unraid' });
    // The times in the order of the ids; remaining only of this host.
    expect(checkStates(states, 'i1', [ID2, ID1], { host: 'unraid' }))
      .toEqual({ ok: true, remaining: 0, times: ['2026-11-02T02:00:00.123Z', '2026-11-01T02:00:00.000Z'] });
    // The four refusals, each without the id.
    expect(checkStates(states, 'i1', [ID1, ID4], { host: 'unraid' })).toEqual({ ok: false, rule: 'missing' });
    const tagged = [...states, state(ID4, '2026-11-04T03:00:00Z', { tags: ['kind-folder', 'item-i1', 'x'] })];
    expect(checkStates(tagged, 'i1', [ID4], { host: 'unraid' })).toEqual({ ok: false, rule: 'tags' });
    expect(checkStates(states, 'i1', [ID3], { host: 'unraid' })).toEqual({ ok: false, rule: 'host' });
    expect(checkStates(states, 'i1', [ID1], { host: 'unraid', name: 'Dokumente' })).toEqual({ ok: false, rule: 'name' });
    expect(checkStates(states, 'i1', [ID1], { host: 'unraid', name: 'Dokumente-neu' })).toMatchObject({ ok: true });
    expect(statesCheck).toHaveBeenCalledTimes(7);
  });
});
