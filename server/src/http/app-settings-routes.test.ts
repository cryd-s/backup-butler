import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerEvent } from '../api-types.ts';
import type { Target } from '../store/targets.ts';
import { type TestApp, makeApp, post, signedIn } from './test-helpers.ts';

// Stage 7, task 6: „Hier weiter sichern" and „Der alte Server ist aus" (Design 2.7, 2.9).

const OTHER = 'inst-b-1111';

let t: TestApp;
let app: FastifyInstance;
let cookie: string;
let events: ServerEvent[];
let target: Target;

beforeEach(async () => {
  t = makeApp();
  app = t.app;
  cookie = await signedIn(app);
  events = [];
  t.events.on((event) => events.push(event));
  target = t.targets.add({ name: 'Platte', kind: 'local', location: `${t.dataRoot}/ziel`, repoId: 'p'.repeat(64) });
});

afterEach(async () => {
  await t.close();
});

const changed = () => events.flatMap((event) => (event.type === 'changed' ? [event.what] : []));

describe('POST /api/targets/:id/take-back', () => {
  it('take-back answers 204, writes a connect run with target_taken_back and emits targets', async () => {
    t.targets.setTakenFrom(target.id, null, null);
    t.targets.takenOver(target.id, '2026-12-14T02:00:00.000Z', OTHER);
    t.targets.otherWriter(target.id, '2026-12-13T02:00:00.000Z');
    const before = t.runs.list(10).length;

    const res = await post(app, `/api/targets/${target.id}/take-back`, undefined, cookie);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');

    expect(t.targets.get(target.id)).toMatchObject({
      takenOverAt: null, takenOverBy: null, takenFrom: OTHER, takeBackPending: true, otherWriterAt: null, otherWriterAck: null,
    });
    const runs = t.runs.list(10);
    expect(runs).toHaveLength(before + 1);
    const run = t.runs.get(runs[0]!.id)!;
    expect(run).toMatchObject({ kind: 'connect', trigger: 'manual', scope: { kind: 'target', targetId: target.id }, result: 'ok' });
    expect(run.startedAt).not.toBeNull();
    expect(run.finishedAt).not.toBeNull();
    expect(run.steps).toEqual([
      expect.objectContaining({ itemName: null, level: 'info', code: 'target_taken_back', data: { targetName: 'Platte' }, detail: null }),
    ]);
    expect(changed()).toContain('targets');
    expect(changed()).toContain('runs');
  });

  it('take-back answers 404 and 409 not_taken_over', async () => {
    const missing = await post(app, '/api/targets/gibt-es-nicht/take-back', undefined, cookie);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: { code: 'not_found' } });

    const before = t.runs.list(10).length;
    const res = await post(app, `/api/targets/${target.id}/take-back`, undefined, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'not_taken_over' } });

    // Once taken back it is no longer taken over: a second press is refused the same way, and writes no run.
    t.targets.takenOver(target.id, '2026-12-14T02:00:00.000Z', OTHER);
    expect((await post(app, `/api/targets/${target.id}/take-back`, undefined, cookie)).statusCode).toBe(204);
    const again = await post(app, `/api/targets/${target.id}/take-back`, undefined, cookie);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: { code: 'not_taken_over' } });
    expect(t.runs.list(10)).toHaveLength(before + 1);
    expect(t.targets.get(target.id)).toMatchObject({ takeBackPending: true, takenFrom: OTHER });
  });

  it('needs a session', async () => {
    t.targets.takenOver(target.id, '2026-12-14T02:00:00.000Z', OTHER);
    expect((await post(app, `/api/targets/${target.id}/take-back`)).statusCode).toBe(401);
    expect((await post(app, `/api/targets/${target.id}/other-writer/ack`)).statusCode).toBe(401);
    expect(t.targets.get(target.id)).toMatchObject({ takenOverAt: '2026-12-14T02:00:00.000Z', takeBackPending: false });
  });
});

describe('POST /api/targets/:id/other-writer/ack', () => {
  it('ack answers 204 and then 409 nothing_to_ack until a newer state comes', async () => {
    t.targets.setTakenFrom(target.id, OTHER, '2026-12-10T02:00:00.000Z');
    const none = await post(app, `/api/targets/${target.id}/other-writer/ack`, undefined, cookie);
    expect(none.statusCode).toBe(409);
    expect(none.json()).toEqual({ error: { code: 'nothing_to_ack' } });

    t.targets.otherWriter(target.id, '2026-12-12T02:00:00.000Z');
    const res = await post(app, `/api/targets/${target.id}/other-writer/ack`, undefined, cookie);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(t.targets.get(target.id)).toMatchObject({ otherWriterAt: '2026-12-12T02:00:00.000Z', otherWriterAck: '2026-12-12T02:00:00.000Z' });
    expect(changed()).toContain('targets');

    const twice = await post(app, `/api/targets/${target.id}/other-writer/ack`, undefined, cookie);
    expect(twice.statusCode).toBe(409);
    expect(twice.json()).toEqual({ error: { code: 'nothing_to_ack' } });

    // The same state again is nothing new; a newer one is.
    t.targets.otherWriter(target.id, '2026-12-12T02:00:00.000Z');
    expect((await post(app, `/api/targets/${target.id}/other-writer/ack`, undefined, cookie)).statusCode).toBe(409);
    t.targets.otherWriter(target.id, '2026-12-13T02:00:00.000Z');
    expect((await post(app, `/api/targets/${target.id}/other-writer/ack`, undefined, cookie)).statusCode).toBe(204);
    expect(t.targets.get(target.id)).toMatchObject({ otherWriterAck: '2026-12-13T02:00:00.000Z' });
    // Confirming writes no run.
    expect(t.runs.list(10)).toHaveLength(0);
  });

  it('ack answers 404', async () => {
    const res = await post(app, '/api/targets/gibt-es-nicht/other-writer/ack', undefined, cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found' } });
  });
});
