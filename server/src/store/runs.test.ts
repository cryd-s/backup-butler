import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunStep } from '../api-types.ts';
import { openDatabase } from './db.ts';
import { BACKUP_RESULTS_SQL, MAX_STEPS_PER_RUN, RunStore } from './runs.ts';

describe('RunStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let t: Date;
  let runs: RunStore;
  const advance = (ms: number) => { t = new Date(t.getTime() + ms); };
  const DAY = 86_400_000;
  const step: Omit<RunStep, 'at'> = { itemName: 'Dokumente', level: 'info', code: 'backup_started', data: {}, detail: null };
  const totals = { newBytes: 10, itemCount: 2, areas: ['folders' as const] };
  const stepCount = (id: string) => (db.prepare('select count(*) as n from run_steps where run_id = ?').get(id) as { n: number }).n;
  /** What `fn` throws, or null. */
  function thrown(fn: () => unknown): unknown {
    try {
      fn();
      return null;
    } catch (err) {
      return err;
    }
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-'));
    db = openDatabase(dir);
    t = new Date('2026-12-01T10:00:00.000Z');
    runs = new RunStore(db, () => t);
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('records a run that waits', () => {
    const id = runs.add('schedule', { kind: 'area', area: 'docker' });
    expect(runs.get(id)).toEqual({
      id, kind: 'backup', trigger: 'schedule', scope: { kind: 'area', area: 'docker' },
      queuedAt: '2026-12-01T10:00:00.000Z', startedAt: null, finishedAt: null, result: null,
      newBytes: 0, itemCount: 0, areas: [], steps: [],
    });
  });

  /** A run of the kind that begins now and finishes `minutes` later with the result. */
  function finished(kind: 'backup' | 'prune' | 'notify', minutes: number, result: 'ok' | 'warning' = 'ok'): string {
    const id = runs.add('schedule', { kind: 'all' }, kind);
    runs.begin(id, { itemCount: 1, areas: ['folders'] });
    runs.addStep(id, { itemName: null, level: 'info', code: 'backup_started', data: { n: minutes }, detail: null });
    advance(minutes * 60_000);
    runs.finish(id, result, totals);
    return id;
  }

  it('newestFinished takes the newest finished run of the kind with its steps', () => {
    expect(runs.newestFinished('backup')).toBeNull();
    const older = finished('backup', 10);
    advance(DAY);
    const longer = finished('backup', 60, 'warning'); // queued after `older`, finished last
    advance(DAY);
    finished('prune', 120);
    runs.add('manual', { kind: 'all' }); // waiting, never finished
    const newest = runs.newestFinished('backup')!;
    expect(newest.id).toBe(longer);
    expect(newest).toMatchObject({ kind: 'backup', result: 'warning' });
    expect(newest.steps).toEqual([expect.objectContaining({ code: 'backup_started', data: { n: 60 } })]);
    expect(runs.newestFinished('prune')!.kind).toBe('prune');
    expect(runs.newestFinished('restore')).toBeNull();
    expect(older).not.toBe(longer);
  });

  it('recentFinished takes the newest finished runs, newest first, without the waiting and running ones', () => {
    const a = finished('backup', 1);
    advance(DAY);
    const b = finished('prune', 1);
    advance(DAY);
    const c = finished('backup', 1);
    runs.add('manual', { kind: 'all' }); // waiting
    const running = runs.add('manual', { kind: 'all' });
    runs.begin(running, { itemCount: 1, areas: ['folders'] }); // running
    expect(runs.recentFinished(10).map((r) => r.id)).toEqual([c, b, a]);
    expect(runs.recentFinished(2).map((r) => r.id)).toEqual([c, b]);
  });

  it('backupDoneOf gives the finished backups per run in step order, and only those', () => {
    const a = runs.add('manual', { kind: 'all' });
    runs.begin(a, totals);
    const data = (name: string, bytes: number) => ({ targetName: name, newBytes: bytes });
    runs.addStep(a, { itemName: 'Dokumente', level: 'info', code: 'backup_done', data: data('Lokale Platte', 5), detail: 'nicht weitergeben' });
    runs.addStep(a, { itemName: 'Dokumente', level: 'error', code: 'backup_failed', data: {}, detail: 'secret' });
    runs.addStep(a, { itemName: 'Fotos', level: 'info', code: 'backup_done', data: data('OneDrive', 7), detail: null });
    const b = runs.add('manual', { kind: 'all' });
    runs.begin(b, totals);
    expect(runs.backupDoneOf([a, b, 'unknown'])).toEqual(new Map([[a, [
      { entry: 'Dokumente', data: data('Lokale Platte', 5) },
      { entry: 'Fotos', data: data('OneDrive', 7) },
    ]]]));
    expect(runs.backupDoneOf([])).toEqual(new Map());
    expect(JSON.stringify([...runs.backupDoneOf([a])])).not.toContain('secret');
  });

  it('finishedBetween takes from inclusive, to exclusive, oldest first', () => {
    const a = finished('backup', 10); // finishes 10:10
    const b = finished('backup', 10); // 10:20
    finished('notify', 10); // 10:30, another kind
    const c = finished('backup', 10); // 10:40
    finished('backup', 10); // 10:50
    expect(runs.finishedBetween('backup', '2026-12-01T10:10:00.000Z', '2026-12-01T10:50:00.000Z').map((run) => run.id))
      .toEqual([a, b, c]);
    expect(runs.finishedBetween('backup', '2026-12-01T10:10:00.001Z', '2026-12-01T10:40:00.000Z').map((run) => run.id))
      .toEqual([b]);
    expect(runs.finishedBetween('notify', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z')).toHaveLength(1);
    expect(runs.finishedBetween('backup', '2026-12-02T00:00:00.000Z', '2026-12-03T00:00:00.000Z')).toEqual([]);
  });

  it('stores the kind of a run, a backup unless told otherwise', () => {
    const backup = runs.add('manual', { kind: 'all' });
    const deletion = runs.add('manual', { kind: 'item', itemId: 'i1' }, 'delete');
    expect(db.prepare('select kind from runs where id = ?').get(backup)).toEqual({ kind: 'backup' });
    expect(runs.get(backup)!.kind).toBe('backup');
    expect(runs.get(deletion)!.kind).toBe('delete');
    expect(runs.list(10).map((run) => [run.id, run.kind])).toEqual([[deletion, 'delete'], [backup, 'backup']]);
  });

  it('titles the run of a removed folder with its derived name', () => {
    const id = runs.add('manual', { kind: 'item', itemId: 'alt-1' }, 'restore');
    // No step yet, then a step without a name: no name.
    expect(runs.firstItemName(id)).toBeNull();
    runs.addStep(id, { ...step, itemName: null });
    expect(runs.firstItemName(id)).toBeNull();
    // The first step that names one counts, also when a later one names another.
    runs.addStep(id, { ...step, itemName: 'ub-test' });
    runs.addStep(id, { ...step, itemName: 'anders' });
    expect(runs.firstItemName(id)).toBe('ub-test');
    expect(runs.firstItemName('unbekannt')).toBeNull();
    // Only the steps of its own run.
    const other = runs.add('manual', { kind: 'item', itemId: 'alt-2' }, 'download');
    expect(runs.firstItemName(other)).toBeNull();
  });

  it('closes a deletion cut off by the last stop with the step of an interruption', () => {
    const deletion = runs.add('manual', { kind: 'item', itemId: 'i1' }, 'delete');
    runs.begin(deletion, { itemCount: 1, areas: ['folders'] });
    advance(5_000);
    expect(runs.markInterrupted().map((run) => run.id)).toEqual([deletion]);
    expect(runs.get(deletion)).toMatchObject({
      kind: 'delete', result: 'interrupted', newBytes: 0,
      steps: [{ itemName: null, level: 'warning', code: 'interrupted', data: {}, detail: null }],
    });
  });

  it('keeps a queued run waiting until it begins', () => {
    const id = runs.add('manual', { kind: 'all' });
    const never = runs.add('schedule', { kind: 'area', area: 'folders' });
    expect(runs.get(id)!.startedAt).toBeNull();
    advance(90_000);
    runs.begin(id, { itemCount: 2, areas: ['folders'] });
    expect(runs.get(id)).toMatchObject({
      queuedAt: '2026-12-01T10:00:00.000Z', startedAt: '2026-12-01T10:01:30.000Z', finishedAt: null, result: null,
      itemCount: 2, areas: ['folders'],
    });
    advance(60_000);
    runs.markInterrupted();
    const unstarted = runs.get(never)!;
    expect(unstarted).toMatchObject({ result: 'interrupted', startedAt: null });
    expect(unstarted.finishedAt).toBe(unstarted.queuedAt);
    // Begun, but no step yet: it ends when it began.
    expect(runs.get(id)).toMatchObject({ result: 'interrupted', finishedAt: '2026-12-01T10:01:30.000Z' });
  });

  it('throws a plain Error when an unknown or a finished run begins', () => {
    const id = runs.add('manual', { kind: 'all' });
    runs.finish(id, 'cancelled', { newBytes: 0, itemCount: 0, areas: [] });
    for (const target of [id, 'nope']) {
      const error = thrown(() => runs.begin(target, { itemCount: 1, areas: ['folders'] }));
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).constructor).toBe(Error);
    }
    expect(runs.get(id)).toMatchObject({ startedAt: null, itemCount: 0, areas: [] });
  });

  it('returns null for an unknown run', () => {
    expect(runs.get('nope')).toBeNull();
  });

  it('finishes a run with its totals', () => {
    const id = runs.add('manual', { kind: 'item', itemId: 'i1' });
    advance(5000);
    runs.finish(id, 'warning', totals);
    expect(runs.get(id)).toMatchObject({
      result: 'warning', finishedAt: '2026-12-01T10:00:05.000Z', newBytes: 10, itemCount: 2, areas: ['folders'],
      scope: { kind: 'item', itemId: 'i1' },
    });
  });

  it('lists runs newest first and pages with before', () => {
    const a = runs.add('manual', { kind: 'all' }); advance(1000);
    const b = runs.add('manual', { kind: 'all' }); advance(1000);
    const c = runs.add('manual', { kind: 'all' });
    expect(runs.list(2).map((r) => r.id)).toEqual([c, b]);
    expect(runs.list(2, runs.get(b)!.queuedAt).map((r) => r.id)).toEqual([a]);
    expect(runs.list(10, runs.get(a)!.queuedAt)).toEqual([]);
    expect(runs.list(10)).toHaveLength(3);
  });

  it('lists by the time a run was queued, not by when it began', () => {
    const first = runs.add('manual', { kind: 'all' }); advance(1000);
    const second = runs.add('manual', { kind: 'all' }); advance(1000);
    runs.begin(second, { itemCount: 1, areas: ['folders'] }); advance(1000);
    runs.begin(first, { itemCount: 1, areas: ['folders'] });
    expect(runs.list(10).map((r) => r.id)).toEqual([second, first]);
  });

  it('gives runs queued with a standing clock strictly increasing queue times', () => {
    const a = runs.add('manual', { kind: 'all' });
    const b = runs.add('manual', { kind: 'all' });
    expect(runs.get(b)!.queuedAt > runs.get(a)!.queuedAt).toBe(true);
  });

  it('pages through runs that were queued in the same millisecond, each exactly once', () => {
    const ids = [runs.add('manual', { kind: 'all' }), runs.add('manual', { kind: 'all' }), runs.add('manual', { kind: 'all' })];
    const seen: string[] = [];
    let before: string | undefined;
    for (let i = 0; i < 3; i++) {
      const page = runs.list(1, before);
      expect(page).toHaveLength(1);
      seen.push(page[0]!.id);
      before = page[0]!.queuedAt;
    }
    expect(runs.list(1, before)).toEqual([]);
    expect([...seen].sort()).toEqual([...ids].sort());
  });

  it('queues after the newest run even when the clock jumps backwards', () => {
    const a = runs.add('manual', { kind: 'all' });
    advance(-60_000);
    const b = runs.add('manual', { kind: 'all' });
    expect(runs.get(b)!.queuedAt > runs.get(a)!.queuedAt).toBe(true);
    expect(runs.list(1)[0]!.id).toBe(b);
  });

  it('breaks a tie of queue times by id, descending', () => {
    // add() never produces a tie any more, so write the tied rows directly
    const ids = ['b', 'c', 'a'];
    for (const id of ids) {
      db.prepare("insert into runs (id, trigger, scope, queued_at) values (?, 'manual', '{\"kind\":\"all\"}', '2026-12-01T10:00:00.000Z')").run(id);
    }
    expect(runs.list(10).map((r) => r.id)).toEqual(['c', 'b', 'a']);
  });

  it('finds the newest run of a trigger and a scope', () => {
    const folders = { kind: 'area', area: 'folders' } as const;
    expect(runs.newest('schedule', folders)).toBeNull();
    const older = runs.add('schedule', folders); advance(1000);
    const younger = runs.add('schedule', folders); advance(1000);
    runs.add('manual', folders); advance(1000);
    runs.add('schedule', { kind: 'all' }); advance(1000);
    runs.add('schedule', { kind: 'area', area: 'docker' });
    expect(runs.newest('schedule', folders)?.id).toBe(younger);
    expect(runs.newest('schedule', folders)?.id).not.toBe(older);
    expect(runs.newest('manual', { kind: 'all' })).toBeNull();
  });

  describe('newestOfTarget (Etappe 9, R6)', () => {
    const id = 'aaaaaaaa-0000-4000-8000-000000000001';
    const other = 'aaaaaaaa-0000-4000-8000-000000000002';

    it('newestOfTarget finds the newest scheduled run of the target whose areas overlap; missing areas are all three', () => {
      expect(runs.newestOfTarget('schedule', id, ['docker'])).toBeNull();
      runs.add('schedule', { kind: 'target', targetId: id, areas: ['docker'] }); advance(1000); // älter
      const all = runs.add('schedule', { kind: 'target', targetId: id }); advance(1000);          // neuer
      expect(runs.newestOfTarget('schedule', id, ['docker'])?.id).toBe(all);
      expect(runs.newestOfTarget('schedule', id, ['folders', 'vms'])?.id).toBe(all);
      expect(runs.newestOfTarget('schedule', other, ['docker'])).toBeNull();
      // The whole summary, as newest gives it.
      expect(runs.newestOfTarget('schedule', id, ['vms'])).toEqual(runs.newest('schedule', { kind: 'target', targetId: id }));
    });

    it('newestOfTarget skips runs whose areas do not overlap and runs of another trigger', () => {
      const docker = runs.add('schedule', { kind: 'target', targetId: id, areas: ['docker'] }); advance(1000);
      const foldersVms = runs.add('schedule', { kind: 'target', targetId: id, areas: ['folders', 'vms'] }); advance(1000);
      runs.add('manual', { kind: 'target', targetId: id, areas: ['docker'] }); advance(1000);
      runs.add('schedule', { kind: 'target', targetId: other, areas: ['docker'] }); advance(1000);
      runs.add('schedule', { kind: 'all' }); advance(1000);
      runs.add('schedule', { kind: 'area', area: 'docker' }); advance(1000);
      runs.add('schedule', { kind: 'item', itemId: id }); advance(1000);
      // A scope that is no JSON is passed over, never an error (json_extract alone would throw on it).
      db.prepare("insert into runs (id, trigger, scope, queued_at) values ('kaputt', 'schedule', 'x{', ?)").run(t.toISOString());
      expect(runs.newestOfTarget('schedule', id, ['docker'])?.id).toBe(docker);
      expect(runs.newestOfTarget('schedule', id, ['vms'])?.id).toBe(foldersVms);
      expect(runs.newestOfTarget('schedule', id, ['folders', 'docker'])?.id).toBe(foldersVms);
      expect(runs.newestOfTarget('manual', id, ['folders'])).toBeNull();
      expect(runs.newestOfTarget('resume', id, ['docker'])).toBeNull();
      expect(runs.newestOfTarget('schedule', id, [])).toBeNull();
    });

    it('newestOfTarget takes the order queued_at, then id, newest first', () => {
      const at = '2026-12-01T09:00:00.000Z';
      const insert = db.prepare('insert into runs (id, trigger, scope, queued_at) values (?, ?, ?, ?)');
      for (const run of ['b', 'c', 'a']) insert.run(run, 'schedule', JSON.stringify({ kind: 'target', targetId: id }), at);
      expect(runs.newestOfTarget('schedule', id, ['folders'])?.id).toBe('c');
    });
  });

  it('gives summaries without steps', () => {
    const id = runs.add('manual', { kind: 'all' });
    runs.addStep(id, step);
    expect(runs.list(1)[0]).not.toHaveProperty('steps');
  });

  it('stores steps in order with their data', () => {
    const id = runs.add('manual', { kind: 'all' });
    const s1: Omit<RunStep, 'at'> = { itemName: 'A', level: 'info', code: 'backup_started', data: {}, detail: null };
    const s2: Omit<RunStep, 'at'> = { itemName: 'A', level: 'warning', code: 'file_unreadable', data: { path: '/x/y', count: 3 }, detail: 'Zugriff verweigert' };
    const s3: Omit<RunStep, 'at'> = { itemName: null, level: 'error', code: 'no_target', data: {}, detail: null };
    expect(runs.addStep(id, s1)).toBe(true);
    advance(1000);
    expect(runs.addStep(id, s2)).toBe(true);
    advance(1000);
    expect(runs.addStep(id, s3)).toBe(true);
    expect(runs.get(id)!.steps).toEqual([
      { ...s1, at: '2026-12-01T10:00:00.000Z' },
      { ...s2, at: '2026-12-01T10:00:01.000Z' },
      { ...s3, at: '2026-12-01T10:00:02.000Z' },
    ]);
  });

  it('stops storing steps at the limit', () => {
    const small = new RunStore(db, undefined, 3);
    const id = small.add('manual', { kind: 'all' });
    for (let i = 0; i < 3; i++) expect(small.addStep(id, step)).toBe(true);
    expect(small.addStep(id, step)).toBe(false);
    expect(small.get(id)!.steps).toHaveLength(3);
    expect(MAX_STEPS_PER_RUN).toBe(2000);
  });

  it('throws a plain Error for a step on an unknown or a finished run', () => {
    const id = runs.add('manual', { kind: 'all' });
    runs.finish(id, 'ok', totals);
    for (const target of [id, 'nope']) {
      const error = thrown(() => runs.addStep(target, step));
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).constructor).toBe(Error);
    }
    expect(runs.get(id)!.steps).toEqual([]);
  });

  it('marks open runs as interrupted and returns them', () => {
    const id = runs.add('manual', { kind: 'all' });
    advance(3000);
    const closed = runs.markInterrupted();
    expect(closed).toEqual([runs.list(1)[0]]);
    expect(closed[0]).toMatchObject({ id, result: 'interrupted', finishedAt: '2026-12-01T10:00:00.000Z' });
    expect(runs.get(id)!.steps.at(-1)).toMatchObject({ code: 'interrupted', level: 'warning', itemName: null });
    expect(runs.markInterrupted()).toEqual([]);
  });

  it('ends an interrupted run at its last step, with what its backups stored', () => {
    const id = runs.add('manual', { kind: 'all' });
    advance(10_000);
    runs.begin(id, { itemCount: 3, areas: ['folders'] });
    advance(1000);
    runs.addStep(id, step);
    advance(5000);
    runs.addStep(id, { ...step, code: 'backup_done', data: { newBytes: 1000, files: 2, durationSeconds: 5 } });
    advance(1000);
    runs.addStep(id, { ...step, itemName: 'Fotos', level: 'error', code: 'backup_failed', data: { reason: 'locked' } });
    advance(2000);
    runs.addStep(id, { ...step, itemName: 'Musik', code: 'backup_done', data: { newBytes: 24, files: 1, durationSeconds: 2 } });
    advance(3_600_000);
    runs.markInterrupted();
    expect(runs.get(id)).toMatchObject({
      result: 'interrupted', finishedAt: '2026-12-01T10:00:19.000Z', newBytes: 1024, itemCount: 3, areas: ['folders'],
    });
    expect(runs.get(id)!.steps.at(-1)).toEqual({
      at: '2026-12-01T10:00:19.000Z', itemName: null, level: 'warning', code: 'interrupted', data: {}, detail: null,
    });
  });

  it('leaves finished runs alone when marking interruptions', () => {
    const id = runs.add('manual', { kind: 'all' });
    runs.finish(id, 'ok', totals);
    expect(runs.markInterrupted()).toEqual([]);
    expect(runs.get(id)).toMatchObject({ result: 'ok' });
    expect(runs.get(id)!.steps).toEqual([]);
  });

  it('marks several open runs', () => {
    const a = runs.add('manual', { kind: 'all' });
    const b = runs.add('schedule', { kind: 'all' });
    expect(runs.markInterrupted().map((run) => run.id).sort()).toEqual([a, b].sort());
    for (const id of [a, b]) expect(runs.get(id)!.steps.map((s) => s.code)).toEqual(['interrupted']);
  });

  it('still records the interruption of a run that is full', () => {
    const small = new RunStore(db, () => t, 2);
    const id = small.add('manual', { kind: 'all' });
    small.addStep(id, step); small.addStep(id, step);
    expect(small.addStep(id, step)).toBe(false);
    expect(small.markInterrupted()).toHaveLength(1);
    const steps = small.get(id)!.steps;
    expect(steps).toHaveLength(3);
    expect(steps.at(-1)).toMatchObject({ code: 'interrupted' });
  });

  it('purges finished runs older than 90 days with their steps', () => {
    const old = runs.add('manual', { kind: 'all' });
    runs.addStep(old, step);
    runs.finish(old, 'ok', totals);
    advance(90 * DAY - 1000);
    const recent = runs.add('manual', { kind: 'all' });
    runs.addStep(recent, step);
    runs.finish(recent, 'ok', totals);
    advance(1000 + 1);
    // old was queued 90 days and 1 ms ago, recent a bit less than 1 second after that
    expect(runs.purgeOlderThan(90)).toBe(1);
    expect(runs.get(old)).toBeNull();
    expect(stepCount(old)).toBe(0);
    expect(runs.get(recent)).not.toBeNull();
    expect(stepCount(recent)).toBe(1);
  });

  it('purges by the time a run was queued', () => {
    const id = runs.add('manual', { kind: 'all' });
    advance(DAY);
    runs.begin(id, { itemCount: 1, areas: ['folders'] });
    runs.finish(id, 'ok', totals);
    advance(90 * DAY - DAY + 1);
    expect(runs.purgeOlderThan(90)).toBe(1);
  });

  it('keeps a run that was queued exactly the given days ago', () => {
    const id = runs.add('manual', { kind: 'all' });
    runs.finish(id, 'ok', totals);
    advance(90 * DAY);
    expect(runs.purgeOlderThan(90)).toBe(0);
    expect(runs.get(id)).not.toBeNull();
  });

  it('remove takes the run and its steps', () => {
    const gone = runs.add('resume', { kind: 'uploads' });
    runs.addStep(gone, step);
    const kept = runs.add('manual', { kind: 'all' });
    runs.addStep(kept, step);
    runs.remove(gone);
    expect(runs.get(gone)).toBeNull();
    expect(stepCount(gone)).toBe(0);
    expect(runs.list(10).map((run) => run.id)).toEqual([kept]);
    expect(stepCount(kept)).toBe(1);
    // An unknown id changes nothing.
    runs.remove('gibt-es-nicht');
    expect(runs.list(10)).toHaveLength(1);
  });

  it('remove leaves a run that began or ended', () => {
    const begun = runs.add('resume', { kind: 'uploads' });
    runs.begin(begun, { itemCount: 0, areas: [] });
    const ended = runs.add('resume', { kind: 'uploads' });
    runs.addStep(ended, step);
    runs.finish(ended, 'cancelled', totals);
    runs.remove(begun);
    runs.remove(ended);
    expect(runs.get(begun)).not.toBeNull();
    expect(runs.get(ended)).toMatchObject({ result: 'cancelled' });
    expect(stepCount(ended)).toBe(1);
  });

  it('never purges an open run', () => {
    const id = runs.add('manual', { kind: 'all' });
    runs.addStep(id, step);
    advance(400 * DAY);
    expect(runs.purgeOlderThan(90)).toBe(0);
    expect(runs.get(id)).not.toBeNull();
    expect(stepCount(id)).toBe(1);
  });

  it('removes the steps of a purged run through the cascade', () => {
    const id = runs.add('manual', { kind: 'all' });
    for (let i = 0; i < 3; i++) runs.addStep(id, step);
    runs.finish(id, 'error', totals);
    advance(100 * DAY);
    runs.purgeOlderThan(90);
    expect(db.prepare('select count(*) as n from run_steps').get()).toEqual({ n: 0 });
  });

  it('backupResultsSince gives result and coalesce(started_at, queued_at) of finished backup runs queued since from', () => {
    // Queued before `from`: not asked for.
    const early = runs.add('schedule', { kind: 'all' });
    runs.begin(early, { itemCount: 1, areas: ['folders'] });
    runs.finish(early, 'error', totals);
    advance(60_000);
    const from = t.toISOString();
    // Queued exactly at `from`, begun a minute later: its start counts.
    const started = runs.add('schedule', { kind: 'all' });
    advance(60_000);
    const startedAt = t.toISOString();
    runs.begin(started, { itemCount: 1, areas: ['folders'] });
    runs.finish(started, 'ok', totals);
    // Cancelled while it waited: never begun, its queue time counts.
    advance(60_000);
    const waited = runs.add('manual', { kind: 'all' });
    const waitedAt = t.toISOString();
    runs.finish(waited, 'cancelled', { newBytes: 0, itemCount: 0, areas: [] });
    // Still open, a check and a restore: none of them.
    advance(60_000);
    runs.add('manual', { kind: 'all' });
    const check = runs.add('manual', { kind: 'target', targetId: 't' }, 'check');
    runs.begin(check, { itemCount: 0, areas: [] });
    runs.finish(check, 'error', totals);
    const restore = runs.add('manual', { kind: 'all' }, 'restore');
    runs.begin(restore, { itemCount: 0, areas: [] });
    runs.finish(restore, 'ok', totals);
    const read = runs.backupResultsSince(from).sort((a, b) => a.at.localeCompare(b.at));
    expect(read).toEqual([{ result: 'ok', at: startedAt }, { result: 'cancelled', at: waitedAt }]);
    expect(runs.backupResultsSince(new Date(t.getTime() + DAY).toISOString())).toEqual([]);
  });

  it('the query of backupResultsSince uses the index runs_queued', () => {
    const plan = db.prepare(`explain query plan ${BACKUP_RESULTS_SQL}`).all('2026-11-01T00:00:00.000Z') as { detail: string }[];
    expect(plan.map((row) => row.detail).join('\n')).toContain('runs_queued');
  });

  it('throws on damaged JSON instead of inventing a default', () => {
    const id = runs.add('manual', { kind: 'all' });
    db.prepare('update runs set scope = ? where id = ?').run('{kaputt', id);
    expect(() => runs.get(id)).toThrow();
    expect(() => runs.list(10)).toThrow();
    db.prepare('update runs set scope = ?, areas = ? where id = ?').run('{"kind":"all"}', 'kaputt', id);
    expect(() => runs.get(id)).toThrow();
  });
});
