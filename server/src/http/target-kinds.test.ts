import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, ServerEvent, TargetView } from '../api-types.ts';
import { firstDay, nextDue } from '../schedule/next.ts';
import type { Target } from '../store/targets.ts';
import { type TestApp, get, makeApp, patch, signedIn } from './test-helpers.ts';

// Etappe 9 (Design 4 „Ändern", 5, 6): PATCH /api/targets/:id takes a schedule and numbers per kind, GET /api/targets
// tells per kind what is its own and what takes effect. Everything is checked before the first write, and written in one
// savepoint.

const DAILY = { kind: 'daily', time: '03:00' } as const;
const SUNDAYS: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
const MONTHLY = { kind: 'monthly', day: 1, time: '05:00' } as const;
const FAR = '2099-01-01T00:00:00.000Z';
const FARTHER = '2099-02-01T00:00:00.000Z';

let t: TestApp;
let app: FastifyInstance;
let cookie: string;
let disk: Target;

async function open(): Promise<void> {
  t = makeApp();
  app = t.app;
  cookie = await signedIn(app);
  const location = path.join(t.dataRoot, 'disk1', 'a');
  fs.mkdirSync(location, { recursive: true });
  disk = t.targets.add({ name: 'Lokale Platte', kind: 'local', location, repoId: 'lokale platte'.padEnd(64, '0') });
  t.settings.set('default_schedule', JSON.stringify(DAILY));
  t.targets.setDue(disk.id, { nextDueAt: FAR });
}

const patchTarget = (body: object) => patch(app, `/api/targets/${disk.id}`, body, cookie);
const viewOf = async (): Promise<TargetView> => ((await get(app, '/api/targets', cookie)).json() as TargetView[])[0]!;
const dbOf = (): DatabaseSync => (t.targets as unknown as { db: DatabaseSync }).db;
const rowsOf = () => dbOf().prepare('select * from target_kinds order by kind').all();

afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

describe('PATCH /api/targets/:id with kinds', () => {
  it('PATCH with kinds stores an own schedule and numbers per kind and sets the due time of the new takt', async () => {
    await open();
    const events: ServerEvent[] = [];
    t.events.on((event) => events.push(event));
    const before = new Date();
    const res = await patchTarget({
      kinds: {
        folders: { schedule: null, retention: null },
        docker: { schedule: SUNDAYS, retention: { daily: 4, weekly: 4, monthly: 6 } },
        vms: { schedule: MONTHLY },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ cleanUpRunning: false });
    const after = new Date();
    expect(t.targetKinds.get(disk.id, 'folders')).toBeNull();
    const docker = t.targetKinds.get(disk.id, 'docker')!;
    expect(docker).toMatchObject({ schedule: SUNDAYS, retention: { daily: 4, weekly: 4, monthly: 6 }, lastScheduledAt: null });
    // The due time of the new takt: the next Sunday 04:00 after the request.
    expect([nextDue(SUNDAYS, before)!.toISOString(), nextDue(SUNDAYS, after)!.toISOString()]).toContain(docker.nextDueAt);
    expect(t.targetKinds.get(disk.id, 'vms')).toMatchObject({ schedule: MONTHLY, retention: null });
    expect(t.targetKinds.get(disk.id, 'vms')!.nextDueAt).not.toBeNull();
    // The target itself and its takt are untouched.
    expect(t.targets.get(disk.id)).toMatchObject({ schedule: null, nextDueAt: FAR, retention: { daily: 7, weekly: 4, monthly: 12 } });
    expect(events).toEqual([{ type: 'changed', what: 'targets' }, { type: 'changed', what: 'overview' }]);

    // The same schedule again keeps the due time; numbers alone change no due time either.
    t.targetKinds.setDue(disk.id, 'docker', { nextDueAt: FARTHER });
    expect((await patchTarget({ kinds: { docker: { schedule: SUNDAYS, retention: { daily: 2, weekly: 2, monthly: 2 } } } })).statusCode).toBe(200);
    expect(t.targetKinds.get(disk.id, 'docker')).toMatchObject({ nextDueAt: FARTHER, retention: { daily: 2, weekly: 2, monthly: 2 } });
    // A field left out stays.
    expect((await patchTarget({ kinds: { docker: { retention: null } } })).statusCode).toBe(200);
    expect(t.targetKinds.get(disk.id, 'docker')).toMatchObject({ schedule: SUNDAYS, nextDueAt: FARTHER, retention: null });
    // A real change of the kind's rhythm moves its due time.
    expect((await patchTarget({ kinds: { docker: { schedule: DAILY } } })).statusCode).toBe(200);
    expect(t.targetKinds.get(disk.id, 'docker')!.nextDueAt).not.toBe(FARTHER);

    // Every few days: the kind keeps its own grid (from), as a target does; the same rhythm sent again keeps it.
    // The first day is worked out by the server's own clock: either side of the request (R1-M4).
    const beforeEvery = new Date();
    expect((await patchTarget({ kinds: { vms: { schedule: { kind: 'everyDays', days: 3, time: '02:00', from: '1999-01-01' } } } })).statusCode).toBe(200);
    const afterEvery = new Date();
    const every = t.targetKinds.get(disk.id, 'vms')!;
    expect([beforeEvery, afterEvery].map((now) => ({ kind: 'everyDays', days: 3, time: '02:00', from: firstDay('02:00', now) })))
      .toContainEqual(every.schedule);
    t.targetKinds.setDue(disk.id, 'vms', { nextDueAt: FARTHER });
    expect((await patchTarget({ kinds: { vms: { schedule: { kind: 'everyDays', days: 3, time: '02:00' } } } })).statusCode).toBe(200);
    expect(t.targetKinds.get(disk.id, 'vms')).toMatchObject({ schedule: every.schedule, nextDueAt: FARTHER });
  });

  it('a kind back to Wie das Ziel deletes its row; a changed target or overall schedule leaves own kinds alone', async () => {
    await open();
    expect((await patchTarget({
      kinds: { docker: { schedule: SUNDAYS, retention: { daily: 4, weekly: 4, monthly: 6 } }, vms: { retention: { daily: 1, weekly: 1, monthly: 1 } } },
    })).statusCode).toBe(200);
    t.targetKinds.setDue(disk.id, 'docker', { nextDueAt: FARTHER });
    // The target gets a rhythm of its own and other numbers; the overall schedule changes.
    expect((await patchTarget({ schedule: MONTHLY, retention: { daily: 9, weekly: 9, monthly: 9 } })).statusCode).toBe(200);
    t.settings.set('default_schedule', JSON.stringify(SUNDAYS));
    expect(t.targetKinds.get(disk.id, 'docker')).toMatchObject({
      schedule: SUNDAYS, nextDueAt: FARTHER, retention: { daily: 4, weekly: 4, monthly: 6 },
    });
    expect(t.targetKinds.get(disk.id, 'vms')).toMatchObject({ schedule: null, retention: { daily: 1, weekly: 1, monthly: 1 } });
    // Back to „Wie das Ziel" in both fields: the row is gone; the target's due time stays.
    const dueOfTarget = t.targets.get(disk.id)!.nextDueAt;
    expect((await patchTarget({ kinds: { docker: { schedule: null, retention: null }, vms: { retention: null } } })).statusCode).toBe(200);
    expect(rowsOf()).toEqual([]);
    expect(t.targets.get(disk.id)!.nextDueAt).toBe(dueOfTarget);
    // A body of only kinds is a change; an empty kinds object changes nothing and is no error.
    expect((await patchTarget({ kinds: {} })).statusCode).toBe(200);
  });

  it('everything is checked before the first write: a wrong kind leaves the target unchanged too (invalid_input at kinds.docker.schedule)', async () => {
    await open();
    const events: ServerEvent[] = [];
    t.events.on((event) => events.push(event));
    const valid = { schedule: SUNDAYS, retention: { daily: 9, weekly: 9, monthly: 9 } };
    const cases: [unknown, string][] = [
      [{ folders: valid, docker: { schedule: { kind: 'weekdays', weekdays: [], time: '04:00' } } }, 'kinds.docker.schedule'],
      [{ folders: valid, docker: { schedule: { kind: 'everyDays', days: 31, time: '02:00' } } }, 'kinds.docker.schedule'],
      [{ folders: valid, vms: { retention: { daily: 0, weekly: 0, monthly: 0 } } }, 'kinds.vms.retention'],
      [{ folders: valid, vms: { retention: { daily: 1000, weekly: 0, monthly: 0 } } }, 'kinds.vms.retention'],
      [{ folders: valid, vms: { retention: { daily: 3, weekly: 2 } } }, 'kinds.vms.retention'],
      [{ folders: valid, fotos: valid }, 'kinds'],
      [{ folders: valid, docker: 'eigen' }, 'kinds'],
      [{ folders: valid, docker: { schedule: SUNDAYS, rhythm: SUNDAYS } }, 'kinds'],
      [[valid], 'kinds'],
      ['eigen', 'kinds'],
      [null, 'kinds'],
    ];
    for (const [kinds, field] of cases) {
      const res = await patchTarget({ schedule: MONTHLY, retention: { daily: 1, weekly: 1, monthly: 1 }, checkPercent: 5, kinds });
      expect(res.statusCode, JSON.stringify(kinds)).toBe(400);
      expect(res.json(), JSON.stringify(kinds)).toEqual({ error: { code: 'invalid_input', field } });
    }
    // The fields of the target are checked first, as before.
    const wrongTarget = await patchTarget({ retention: { daily: 0, weekly: 0, monthly: 0 }, kinds: { fotos: valid } });
    expect(wrongTarget.json()).toEqual({ error: { code: 'invalid_input', field: 'retention' } });
    // Nothing written: neither the target nor any kind, and no event.
    expect(t.targets.get(disk.id)).toMatchObject({ schedule: null, nextDueAt: FAR, retention: { daily: 7, weekly: 4, monthly: 12 } });
    expect(rowsOf()).toEqual([]);
    expect(events).toEqual([]);
  });

  it('a write that throws in the middle leaves the target and every kind as before', async () => {
    await open();
    const set = t.targetKinds.set.bind(t.targetKinds);
    vi.spyOn(t.targetKinds, 'set').mockImplementation((...args) => {
      if (args[1] === 'vms') throw new Error('Platte voll');
      set(...args);
    });
    const res = await patchTarget({
      schedule: MONTHLY, retention: { daily: 1, weekly: 1, monthly: 1 },
      kinds: { folders: { retention: { daily: 2, weekly: 2, monthly: 2 } }, docker: { schedule: SUNDAYS }, vms: { schedule: DAILY } },
    });
    expect(res.statusCode).toBe(500);
    expect(t.targets.get(disk.id)).toMatchObject({ schedule: null, nextDueAt: FAR, retention: { daily: 7, weekly: 4, monthly: 12 } });
    expect(rowsOf()).toEqual([]);
  });
});

describe('GET /api/targets with kinds', () => {
  it('GET targets carries kinds with effective schedule, due time, numbers, usedBy and ownRetentionItems per kind', async () => {
    await open();
    vi.spyOn(t.targetService, 'checkShared').mockResolvedValue({ reachable: true, freeBytes: null, totalBytes: null });
    t.targets.setRetention(disk.id, { daily: 7, weekly: 4, monthly: 12 });
    const insert = dbOf().prepare(
      "insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids, keep_daily, keep_weekly, keep_monthly) values (?, ?, ?, ?, 1, '[]', ?, ?, ?, ?, ?)",
    );
    const ticks = JSON.stringify([disk.id]);
    insert.run('c1', 'docker', 'nextcloud', 'Nextcloud', '2026-12-11T10:00:00.000Z', ticks, null, null, null);
    insert.run('c2', 'docker', 'mariadb', 'MariaDB', '2026-12-11T10:00:00.000Z', ticks, 30, 10, 24);
    insert.run('c3', 'docker', 'plex', 'Plex', '2026-12-11T10:00:00.000Z', '[]', null, null, null);
    t.items.addFolder(path.join(t.sharesRoot, 'Dokumente'), [], [disk.id]);
    // Docker: own rhythm and numbers; VMs: own numbers only; the folders follow the target.
    t.targetKinds.set(disk.id, 'docker', { schedule: SUNDAYS, retention: { daily: 4, weekly: 4, monthly: 6 } }, FARTHER);
    t.targetKinds.set(disk.id, 'vms', { retention: { daily: 1, weekly: 1, monthly: 1 } });
    const view = await viewOf();
    expect(view.kinds.folders).toEqual({
      schedule: null, effectiveSchedule: DAILY, nextDueAt: FAR, retention: null, effectiveRetention: { daily: 7, weekly: 4, monthly: 12 },
      usedBy: ['Dokumente'], ownRetentionItems: [],
    });
    expect(view.kinds.docker).toEqual({
      schedule: SUNDAYS, effectiveSchedule: SUNDAYS, nextDueAt: FARTHER,
      retention: { daily: 4, weekly: 4, monthly: 6 }, effectiveRetention: { daily: 4, weekly: 4, monthly: 6 },
      usedBy: ['Nextcloud', 'MariaDB'], ownRetentionItems: ['MariaDB'],
    });
    expect(view.kinds.vms).toEqual({
      schedule: null, effectiveSchedule: DAILY, nextDueAt: FAR, retention: { daily: 1, weekly: 1, monthly: 1 },
      effectiveRetention: { daily: 1, weekly: 1, monthly: 1 }, usedBy: [], ownRetentionItems: [],
    });
    // The target's own fields stay the target's.
    expect(view).toMatchObject({ schedule: null, effectiveSchedule: DAILY, nextDueAt: FAR, retention: { daily: 7, weekly: 4, monthly: 12 } });
    expect(view.usedBy).toEqual(['Nextcloud', 'MariaDB', 'Dokumente']);
  });

  it('all three kinds with their own schedule: the target\'s own earlier due time appears nowhere', async () => {
    await open();
    // The scheduler keeps moving targets.next_due_at by the target's schedule (FAR), but no run belongs to that time.
    t.targetKinds.set(disk.id, 'folders', { schedule: DAILY }, FARTHER);
    t.targetKinds.set(disk.id, 'docker', { schedule: SUNDAYS }, '2099-03-01T00:00:00.000Z');
    t.targetKinds.set(disk.id, 'vms', { schedule: MONTHLY }, '2099-04-01T00:00:00.000Z');
    const view = await viewOf();
    expect(view.nextDueAt).toBe(FARTHER);
    expect([view.kinds.folders.nextDueAt, view.kinds.docker.nextDueAt, view.kinds.vms.nextDueAt])
      .toEqual([FARTHER, '2099-03-01T00:00:00.000Z', '2099-04-01T00:00:00.000Z']);
    expect(JSON.stringify(view)).not.toContain(FAR);
    // A kind of its own due before the target's takt: the target's next run is that one.
    t.targetKinds.set(disk.id, 'folders', { schedule: null });
    t.targetKinds.set(disk.id, 'vms', { schedule: null });
    t.targetKinds.set(disk.id, 'docker', {}, '2098-06-01T00:00:00.000Z');
    expect((await viewOf()).nextDueAt).toBe('2098-06-01T00:00:00.000Z');
  });

  it('a damaged kind schedule reads effectiveSchedule null and nextDueAt null', async () => {
    await open();
    t.targetKinds.set(disk.id, 'docker', { schedule: SUNDAYS }, FARTHER);
    dbOf().prepare("update target_kinds set schedule = 'kaputt' where target_id = ? and kind = 'docker'").run(disk.id);
    const view = await viewOf();
    // Own (it is not the target's), unreadable: the card says „nicht lesbar, bitte neu einstellen".
    expect(view.kinds.docker).toMatchObject({ effectiveSchedule: null, nextDueAt: null, retention: null });
    expect(view.kinds.docker.schedule).not.toBeNull();
    // The other kinds and the target are not touched by it; the stored text stays.
    expect(view.kinds.folders).toMatchObject({ schedule: null, effectiveSchedule: DAILY, nextDueAt: FAR });
    expect(dbOf().prepare("select schedule from target_kinds where kind = 'docker'").get()).toEqual({ schedule: 'kaputt' });
    // A new rhythm for the kind replaces it and gets a due time.
    expect((await patchTarget({ kinds: { docker: { schedule: MONTHLY } } })).statusCode).toBe(200);
    expect((await viewOf()).kinds.docker).toMatchObject({ schedule: MONTHLY, effectiveSchedule: MONTHLY });
    expect(t.targetKinds.get(disk.id, 'docker')!.nextDueAt).not.toBeNull();
  });
});
