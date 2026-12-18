import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '../api-types.ts';
import { COPY_SIZE_WAIT_MS } from '../limits.ts';
import { kindPlan } from '../schedule/target-schedule.ts';
import { openDatabase } from '../store/db.ts';
import { type Item, ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { type Target, TargetStore } from '../store/targets.ts';
import { type CopyViewDeps, copiedFromOf, itemCopyView } from './copy-view.ts';

const now = new Date('2026-12-04T12:00:00Z');
const POLY_A = '3da3358b4dc173';
const POLY_B = '1111111111111f';
const SID = 'c'.repeat(64);

let dir: string;
let db: DatabaseSync;
let items: ItemStore;
let targets: TargetStore;
let pairs: PairStore;
let schedules: Map<string, Schedule | null>;
let size: ReturnType<typeof vi.fn<(source: Target, id: string, opts?: { waitMs?: number }) => Promise<number | null>>>;
let item: Item;

const deps = (): CopyViewDeps => ({
  targets, pairs, schedule: (target) => schedules.get(target.id) ?? { kind: 'daily', time: '03:00' }, sizes: { size },
});

function local(name: string, createdSecond = 0): Target {
  const added = targets.add({ name, kind: 'local', location: path.join(dir, 'mnt', name), repoId: name.padEnd(64, '0') });
  db.prepare('update targets set created_at = ? where id = ?').run(`2025-01-01T10:00:0${createdSecond}.000Z`, added.id);
  return targets.get(added.id)!;
}

function box(name: string, mbit: number | null = 20): Target {
  return targets.add({
    name, kind: 'storagebox', repoId: name.padEnd(64, '0'), uploadLimitMbit: mbit,
    settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456', path: 'unraid-backup', auth: 'key' },
  });
}

function tick(...ticked: Target[]): void {
  item = items.update(item.id, { targetIds: ticked.map((t) => t.id) })!;
}

function withState(target: Target, id = SID, complete = true): void {
  pairs.ensure(item.id, target.id);
  pairs.update(item.id, target.id, { lastResult: 'ok', lastSnapshotId: id, firstComplete: complete });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-copyview-'));
  db = openDatabase(path.join(dir, 'config'));
  items = new ItemStore(db);
  targets = new TargetStore(db);
  pairs = new PairStore(db);
  schedules = new Map();
  size = vi.fn(async () => 1_250_000);
  const ref = path.join(dir, 'mnt', 'user', 'x');
  fs.mkdirSync(ref, { recursive: true });
  item = items.addFolder(ref, [], []);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('copiedFromOf', () => {
  it('copiedFrom names the source, or null for a removed one, and is null after a direct backup', () => {
    const q = local('Platte');
    const t = box('Box');
    pairs.ensure(item.id, t.id);
    expect(copiedFromOf(deps(), item.id, t.id)).toBeNull();
    pairs.setCopied(item.id, t.id, { targetId: q.id, stateAt: '2026-12-03T03:00:00.000Z' });
    expect(copiedFromOf(deps(), item.id, t.id)).toEqual({ targetName: 'Platte', stateAt: '2026-12-03T03:00:00.000Z' });
    pairs.setCopied(item.id, t.id, { targetId: 'gone-target', stateAt: '2026-12-03T03:00:00.000Z' });
    expect(copiedFromOf(deps(), item.id, t.id)).toEqual({ targetName: null, stateAt: '2026-12-03T03:00:00.000Z' });
    pairs.setCopied(item.id, t.id, null);
    expect(copiedFromOf(deps(), item.id, t.id)).toBeNull();
  });
});

describe('itemCopyView', () => {
  it('the source is copySource of the ticks', async () => {
    const q = local('Platte');
    const t = box('Box');
    expect((await itemCopyView(deps(), item, now)).sourceTargetId).toBeNull();
    tick(t, q);
    expect((await itemCopyView(deps(), item, now)).sourceTargetId).toBe(q.id);
  });

  it('firstCopies holds every ticked target over the internet but the source without a complete state', async () => {
    const q = local('Platte');
    const a = box('BoxA');
    const b = box('BoxB');
    const c = box('BoxC');
    tick(q, a, b, c);
    withState(b);
    withState(c, SID, false);
    const view = await itemCopyView(deps(), item, now);
    expect(view.firstCopies.map((f) => f.targetId).sort()).toEqual([a.id, c.id].sort());
  });

  it('an unticked target over the internet is not in firstCopies and no stats is asked for it', async () => {
    const q = local('Platte');
    box('BoxA');
    tick(q);
    withState(q);
    const view = await itemCopyView(deps(), item, now);
    expect(view.firstCopies).toEqual([]);
    expect(size).not.toHaveBeenCalled();
  });

  it('a target in the house is never in firstCopies and no stats is asked for it', async () => {
    const q = local('Platte');
    const other = local('Zweite', 1);
    tick(q, other);
    withState(q);
    const view = await itemCopyView(deps(), item, now);
    expect(view.firstCopies).toEqual([]);
    expect(size).not.toHaveBeenCalled();
  });

  it('the size only for a source on a path with a state, else null', async () => {
    const q = local('Platte');
    const t = box('Box');
    tick(q, t);
    // No state in the source yet.
    expect((await itemCopyView(deps(), item, now)).firstCopies[0]!.sizeBytes).toBeNull();
    expect(size).not.toHaveBeenCalled();
    withState(q);
    const view = await itemCopyView(deps(), item, now);
    expect(view.firstCopies[0]!.sizeBytes).toBe(1_250_000);
    expect(size).toHaveBeenCalledWith(expect.objectContaining({ id: q.id }), SID, { waitMs: COPY_SIZE_WAIT_MS });
    // A source over the internet is never asked.
    size.mockClear();
    const first = box('AlteBox');
    db.prepare('update targets set created_at = ? where id = ?').run('2024-01-01T00:00:00.000Z', first.id);
    tick(first, t);
    withState(first);
    expect((await itemCopyView(deps(), item, now)).firstCopies.every((f) => f.sizeBytes === null)).toBe(true);
    expect(size).not.toHaveBeenCalled();
  });

  it('seconds from the size and the limit of the target, without a limit 10 Mbit/s', async () => {
    const q = local('Platte');
    const limited = box('Begrenzt', 20);
    const free = box('Frei', null);
    tick(q, limited, free);
    withState(q);
    size.mockResolvedValue(25_000_000);
    const view = await itemCopyView(deps(), item, now);
    const by = new Map(view.firstCopies.map((f) => [f.targetId, f.seconds]));
    expect(by.get(limited.id)).toBe(10);
    expect(by.get(free.id)).toBe(20);
    size.mockResolvedValue(null);
    expect((await itemCopyView(deps(), item, now)).firstCopies.every((f) => f.seconds === null)).toBe(true);
  });

  it('mismatched only with both polynomials known and different', async () => {
    const q = local('Platte');
    const same = local('Gleich', 1);
    const differs = local('Anders', 2);
    const unknown = local('Unbekannt', 3);
    tick(q, same, differs, unknown);
    targets.setChunkerPolynomial(same.id, POLY_A);
    targets.setChunkerPolynomial(differs.id, POLY_B);
    expect((await itemCopyView(deps(), item, now)).mismatched).toEqual([]);
    targets.setChunkerPolynomial(q.id, POLY_A);
    expect((await itemCopyView(deps(), item, now)).mismatched).toEqual([differs.id]);
  });

  it('rarerSource when the target backs up more often than the source', async () => {
    const q = local('Platte');
    const often = local('Oft', 1);
    const rare = local('Selten', 2);
    const equal = local('Gleich', 3);
    tick(q, often, rare, equal);
    schedules.set(q.id, { kind: 'weekdays', weekdays: [7], time: '04:00' });
    schedules.set(often.id, { kind: 'daily', time: '03:00' });
    schedules.set(rare.id, { kind: 'everyDays', days: 30, time: '03:00', from: '2026-01-01' });
    schedules.set(equal.id, { kind: 'weekdays', weekdays: [7], time: '05:00' });
    expect((await itemCopyView(deps(), item, now)).rarerSource).toEqual([often.id]);
  });
});

describe('itemCopyView and the rhythm of a kind (Etappe 9, Design 5)', () => {
  const DAILY = { kind: 'daily', time: '03:00' } as const;
  const SUNDAYS: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };

  it('rarerSource compares the rhythm of the entry\'s kind in both targets', async () => {
    const kinds = new TargetKindStore(db);
    // As main.ts builds it: the schedule of the kind in the target, else the target's, else the overall one (daily).
    const byKind: CopyViewDeps = {
      targets, pairs, sizes: { size },
      schedule: (target, kind) => kindPlan(target, kind, kinds.get(target.id, kind), DAILY).schedule,
    };
    const q = local('Platte');
    const t = box('Box');
    db.prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids) values ('c1', 'docker', 'nextcloud', 'nextcloud', 1, '[]', ?, ?)")
      .run(now.toISOString(), JSON.stringify([q.id, t.id]));
    const nextcloud = items.get('c1')!;
    tick(q, t);
    // Docker in the source only on Sundays; the box backs Docker up daily (its rhythm): it is more often than the source.
    kinds.set(q.id, 'docker', { schedule: SUNDAYS });
    expect((await itemCopyView(byKind, nextcloud, now)).rarerSource).toEqual([t.id]);
    // The folders of the same targets both follow the overall schedule: none rarer.
    expect((await itemCopyView(byKind, item, now)).rarerSource).toEqual([]);
    // The box backs the folders up on Sundays: that changes nothing for Docker, whose rhythm there is still daily.
    kinds.set(t.id, 'folders', { schedule: SUNDAYS });
    expect((await itemCopyView(byKind, nextcloud, now)).rarerSource).toEqual([t.id]);
    // Docker in the box on Sundays too: as often as in the source.
    kinds.set(t.id, 'docker', { schedule: SUNDAYS });
    expect((await itemCopyView(byKind, nextcloud, now)).rarerSource).toEqual([]);
    // Every call names the kind of the entry, never another.
    const asked = vi.fn(byKind.schedule);
    await itemCopyView({ ...byKind, schedule: asked }, nextcloud, now);
    expect(asked.mock.calls.map(([target, kind]) => [target.id, kind])).toEqual([[q.id, 'docker'], [t.id, 'docker']]);
  });
});
