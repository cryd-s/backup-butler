import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LANGUAGE_SETTING } from '../language.ts';
import { firstDay, nextDue } from '../schedule/next.ts';
import { CATCH_UP_SETTING } from '../schedule/scheduler.ts';
import { DEFAULT_SCHEDULE_SETTING } from '../schedule/target-schedule.ts';
import { type TestApp, get, makeApp, put, signedIn } from './test-helpers.ts';

let t: TestApp;
let app: FastifyInstance;
let cookie: string;

beforeEach(async () => {
  t = makeApp();
  app = t.app;
  cookie = await signedIn(app);
});

afterEach(async () => {
  await t.close();
});

describe('the general settings', () => {
  it('catches up by default and saves the choice', async () => {
    expect((await get(app, '/api/settings/general', cookie)).json()).toEqual({ catchUpMissed: true, language: 'de' });
    const res = await put(app, '/api/settings/general', { catchUpMissed: false }, cookie);
    expect(res.statusCode).toBe(204);
    expect(t.settings.get(CATCH_UP_SETTING)).toBe('0');
    expect((await get(app, '/api/settings/general', cookie)).json()).toEqual({ catchUpMissed: false, language: 'de' });
    expect((await put(app, '/api/settings/general', { catchUpMissed: true }, cookie)).statusCode).toBe(204);
    expect(t.settings.get(CATCH_UP_SETTING)).toBe('1');
  });

  it('refuses anything but a boolean', async () => {
    for (const body of [{ catchUpMissed: 'ja' }, {}, { catchUpMissed: 1 }]) {
      const res = await put(app, '/api/settings/general', body, cookie);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'catchUpMissed' } });
    }
    expect(t.settings.get(CATCH_UP_SETTING)).toBeNull();
  });

  it('tells the stored language, German without one, and saves a chosen one', async () => {
    t.settings.delete(LANGUAGE_SETTING);
    expect((await get(app, '/api/settings/general', cookie)).json()).toEqual({ catchUpMissed: true, language: 'de' });
    expect((await put(app, '/api/settings/general', { language: 'en' }, cookie)).statusCode).toBe(204);
    expect(t.settings.get(LANGUAGE_SETTING)).toBe('en');
    // Only the language was sent: the other setting stays as it was.
    expect(t.settings.get(CATCH_UP_SETTING)).toBeNull();
    expect((await get(app, '/api/settings/general', cookie)).json()).toEqual({ catchUpMissed: true, language: 'en' });
  });

  it('takes both at once, and refuses the whole body when one is invalid', async () => {
    expect((await put(app, '/api/settings/general', { catchUpMissed: false, language: 'en' }, cookie)).statusCode).toBe(204);
    expect(t.settings.get(CATCH_UP_SETTING)).toBe('0');
    expect(t.settings.get(LANGUAGE_SETTING)).toBe('en');
    const wrongLanguage = await put(app, '/api/settings/general', { catchUpMissed: true, language: 'fr' }, cookie);
    expect(wrongLanguage.statusCode).toBe(400);
    expect(wrongLanguage.json()).toEqual({ error: { code: 'invalid_input', field: 'language' } });
    const wrongCatchUp = await put(app, '/api/settings/general', { catchUpMissed: 'ja', language: 'de' }, cookie);
    expect(wrongCatchUp.statusCode).toBe(400);
    expect(wrongCatchUp.json()).toEqual({ error: { code: 'invalid_input', field: 'catchUpMissed' } });
    // Nothing of the refused bodies was stored.
    expect(t.settings.get(CATCH_UP_SETTING)).toBe('0');
    expect(t.settings.get(LANGUAGE_SETTING)).toBe('en');
  });

  it.each(['fr', 'EN', '', null, 5])('refuses the language %j alone', async (language) => {
    const res = await put(app, '/api/settings/general', { language }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'language' } });
    expect(t.settings.get(LANGUAGE_SETTING)).toBe('de');
  });

  it('needs a session, and the header for writing', async () => {
    const read = await app.inject({ method: 'GET', url: '/api/settings/general' });
    expect(read.statusCode).toBe(401);
    const write = await app.inject({ method: 'PUT', url: '/api/settings/general', headers: { 'x-ub-request': '1' }, payload: { catchUpMissed: false } });
    expect(write.statusCode).toBe(401);
    const noHeader = await app.inject({ method: 'PUT', url: '/api/settings/general', headers: { cookie }, payload: { catchUpMissed: false } });
    expect(noHeader.statusCode).toBe(403);
    expect(t.settings.get(CATCH_UP_SETTING)).toBeNull();
  });
});

describe('the overall schedule', () => {
  const DAILY = { kind: 'daily', time: '03:00' } as const;
  const FAR = '2099-01-01T00:00:00.000Z';
  const store = (name: string, schedule: object | null = null) => {
    const target = t.targets.add({ name, kind: 'local', location: `/mnt/disk1/${name}`, repoId: name.toLowerCase().padEnd(64, '0') });
    t.targets.setSchedule(target.id, schedule as never, null);
    t.targets.setDue(target.id, { nextDueAt: FAR });
    return target;
  };
  const save = (body: object) => put(app, '/api/settings/schedule', body, cookie);

  it('is by hand until one is saved, and is read as it is stored', async () => {
    expect((await get(app, '/api/settings/schedule', cookie)).json()).toEqual({ schedule: { kind: 'manual' } });
    expect((await save({ schedule: DAILY })).statusCode).toBe(204);
    expect(t.settings.get(DEFAULT_SCHEDULE_SETTING)).toBe(JSON.stringify(DAILY));
    expect((await get(app, '/api/settings/schedule', cookie)).json()).toEqual({ schedule: DAILY });
    // A stored schedule that cannot be read is told as none.
    t.settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '99:99' }));
    expect((await get(app, '/api/settings/schedule', cookie)).json()).toEqual({ schedule: null });
  });

  it('PUT /api/settings/schedule moves the due time of every target that follows it, in one transaction, and only for a real change', async () => {
    const follows = store('Folgt');
    const alsoFollows = store('Folgt auch');
    const own = store('Eigener', { kind: 'weekdays', weekdays: [7], time: '04:00' });
    const events: unknown[] = [];
    t.events.on((event) => events.push(event));
    // From nothing (by hand) to daily: a real change.
    expect((await save({ schedule: DAILY })).statusCode).toBe(204);
    const due = nextDue(DAILY, new Date())!.toISOString();
    expect(t.targets.get(follows.id)!.nextDueAt).toBe(due);
    expect(t.targets.get(alsoFollows.id)!.nextDueAt).toBe(due);
    // The target with its own rhythm is left alone.
    expect(t.targets.get(own.id)!.nextDueAt).toBe(FAR);
    expect(events).toEqual([{ type: 'changed', what: 'overview' }, { type: 'changed', what: 'targets' }]);
    // The same again, also with the fields in another order and an extra: nothing moves.
    t.targets.setDue(follows.id, { nextDueAt: FAR });
    events.length = 0;
    expect((await save({ schedule: { time: '03:00', kind: 'daily', mehr: 1 } })).statusCode).toBe(204);
    expect(t.targets.get(follows.id)!.nextDueAt).toBe(FAR);
    expect(events).toEqual([]);
    // By hand: no due time for those that follow.
    expect((await save({ schedule: { kind: 'manual' } })).statusCode).toBe(204);
    expect(t.targets.get(follows.id)!.nextDueAt).toBeNull();
    expect(t.targets.get(own.id)!.nextDueAt).toBe(FAR);

    // One transaction: when the update of the targets fails, the schedule is not saved either.
    const db = (t.targets as unknown as { db: DatabaseSync }).db;
    db.exec("create trigger refuse_due before update of next_due_at on targets begin select raise(abort, 'nicht jetzt'); end");
    const failed = await save({ schedule: { kind: 'daily', time: '05:00' } });
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.settings.get(DEFAULT_SCHEDULE_SETTING)).toBe(JSON.stringify({ kind: 'manual' }));
    expect(t.lines).toEqual(['Unerwarteter Fehler bei PUT /api/settings/schedule: Error']);
  });

  it('takes everyDays without from and sets the first day itself, once', async () => {
    store('Folgt');
    expect((await save({ schedule: { kind: 'everyDays', days: 2, time: '02:00', from: '1999-01-01' } })).statusCode).toBe(204);
    const stored = JSON.parse(t.settings.get(DEFAULT_SCHEDULE_SETTING)!);
    expect(stored).toEqual({ kind: 'everyDays', days: 2, time: '02:00', from: firstDay('02:00', new Date()) });
    // Sent again without it, the first day stays; so does the due time of those that follow.
    const target = t.targets.list()[0]!;
    t.targets.setDue(target.id, { nextDueAt: FAR });
    expect((await save({ schedule: { kind: 'everyDays', days: 2, time: '02:00' } })).statusCode).toBe(204);
    expect(JSON.parse(t.settings.get(DEFAULT_SCHEDULE_SETTING)!)).toEqual(stored);
    expect(t.targets.get(target.id)!.nextDueAt).toBe(FAR);
  });

  it('refuses what is no schedule and changes nothing', async () => {
    const target = store('Folgt');
    for (const schedule of [{ kind: 'everyDays', days: 31, time: '02:00' }, { kind: 'daily', time: '24:00' }, { kind: 'gibt-es-nicht' }, 'täglich', null, 7]) {
      const res = await save({ schedule });
      expect(res.statusCode, JSON.stringify(schedule)).toBe(400);
      expect(res.json(), JSON.stringify(schedule)).toEqual({ error: { code: 'invalid_input', field: 'schedule' } });
    }
    expect((await save({})).json()).toEqual({ error: { code: 'invalid_input', field: 'schedule' } });
    expect(t.settings.get(DEFAULT_SCHEDULE_SETTING)).toBeNull();
    expect(t.targets.get(target.id)!.nextDueAt).toBe(FAR);
  });

  it('needs a session, and the header for writing', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/settings/schedule' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PUT', url: '/api/settings/schedule', headers: { 'x-ub-request': '1' }, payload: { schedule: DAILY } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PUT', url: '/api/settings/schedule', headers: { cookie }, payload: { schedule: DAILY } })).statusCode).toBe(403);
    expect(t.settings.get(DEFAULT_SCHEDULE_SETTING)).toBeNull();
  });
});
