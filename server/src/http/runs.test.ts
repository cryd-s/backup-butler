import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveRun, RunStep, RunSummary, ServerEvent } from '../api-types.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { AreaStore } from '../store/areas.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { SettingsStore } from '../store/settings.ts';
import { VmStore } from '../store/vms.ts';
import type { Target } from '../store/targets.ts';
import type { TargetHealth } from '../targets/service.ts';
import { type TestApp, type TestAppOptions, get, makeApp, post, signedIn } from './test-helpers.ts';

const BACKUP_PASSWORD = 'mein-backup-passwort';
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";

const live: LiveRun = { id: 'lauf-1', itemName: 'Dokumente', itemIndex: 1, itemCount: 2, percent: 0.5, waiting: 1 };

let t: TestApp;
let app: FastifyInstance;
let cookie: string;
/** Held target checks, let go before the app closes, so stopping the queue never waits for them. */
const releases: (() => void)[] = [];

/** The app with a session, and with the backup password unless `withPassword` is false. */
async function open(options: TestAppOptions = {}, withPassword = true): Promise<void> {
  t = makeApp(options);
  app = t.app;
  cookie = await signedIn(app);
  if (withPassword) {
    expect((await post(app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, cookie)).statusCode).toBe(201);
  }
}

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  vi.restoreAllMocks();
  await t.close();
});

/** `<sharesRoot>/<name>` with a file in it, as a switched-on folder entry. */
function folder(name = 'Dokumente'): Item {
  const dir = path.join(t.sharesRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'liesmich.txt'), 'x');
  return t.items.addFolder(dir, []);
}

/** A target in the database only; restic never saw it. */
function stored(name = 'Lokale Platte'): Target {
  const location = path.join(t.dataRoot, 'disk1', name);
  fs.mkdirSync(location, { recursive: true });
  return t.targets.add({ name, kind: 'local', location, repoId: name.toLowerCase().padEnd(64, '0') });
}

/** A folder entry whose area backs up to a stored target. */
function ready(): Item {
  const item = folder();
  t.areas.setTargets('folders', [stored().id]);
  return item;
}

function startRun(body: object = { scope: { kind: 'all' } }) {
  return post(app, '/api/runs', body, cookie);
}

/** Holds the target check of the runs until the returned function is called; then the target is as `reachable` says. */
function holdCheck(reachable: boolean): () => void {
  let release!: () => void;
  const held = new Promise<TargetHealth>((resolve) => {
    release = () => resolve({ reachable, freeBytes: null, totalBytes: null });
  });
  releases.push(release);
  vi.spyOn(t.targetService, 'check').mockReturnValue(held);
  return release;
}

describe('the guards', () => {
  it('needs a session for every new route', async () => {
    await open();
    ready();
    const routes: ['POST' | 'GET', string][] = [
      ['POST', '/api/runs'], ['POST', '/api/runs/x/cancel'], ['GET', '/api/runs'], ['GET', '/api/runs/x'],
    ];
    for (const [method, url] of routes) {
      const res = await app.inject({ method, url, headers: { 'x-ub-request': '1' }, ...(method === 'POST' ? { payload: { scope: { kind: 'all' } } } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(res.json(), `${method} ${url}`).toEqual({ error: { code: 'not_logged_in' } });
    }
    expect(t.runs.list(10)).toEqual([]);
  });

  it('refuses the changing routes without the request header, also with a session', async () => {
    await open();
    ready();
    for (const url of ['/api/runs', '/api/runs/x/cancel']) {
      const res = await app.inject({ method: 'POST', url, headers: { cookie }, payload: { scope: { kind: 'all' } } });
      expect(res.statusCode, url).toBe(403);
      expect(res.json(), url).toEqual({ error: { code: 'missing_request_header' } });
    }
    expect(t.runs.list(10)).toEqual([]);
  });
});

describe('starting a run', () => {
  it('refuses a run without anything to back up', async () => {
    await open();
    const res = await startRun({ scope: { kind: 'all' } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'nothing_to_back_up' } });
  });

  it('refuses a run without a target', async () => {
    await open();
    folder();
    const res = await startRun();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'no_target' } });
    // A target the area still names but the store no longer holds is none.
    t.areas.setTargets('folders', ['weg']);
    const again = await startRun();
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: { code: 'no_target' } });
    expect(t.runs.list(10)).toEqual([]);
  });

  it('starts a run when one folder has a target, though another has none', async () => {
    await open();
    const fotos = folder('Fotos');
    ready();
    t.items.update(fotos.id, { targetIds: [] });
    const res = await startRun();
    expect(res.statusCode).toBe(202);
    await t.queue.idle();
    expect(t.runs.get(res.json().runId)!.steps.map((step) => [step.itemName, step.code])).toContainEqual(['Fotos', 'no_target']);
  });

  it.each([{}, { scope: 'alles' }, { scope: { kind: 'area', area: 'x' } }, { scope: { kind: 'item' } }])('refuses the body %j', async (b) => {
    await open();
    ready();
    const res = await startRun(b);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'scope' } });
    expect(t.runs.list(10)).toEqual([]);
  });

  it.each([
    { scope: null }, { scope: [] }, { scope: { kind: 'alles' } }, { scope: { kind: 'item', itemId: 7 } },
    { scope: { kind: 'area' } }, { scope: { area: 'folders' } },
  ])('refuses the body %j as well', async (b) => {
    await open();
    ready();
    const res = await startRun(b);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'scope' } });
  });

  // „Nur Ordner" beside „Jetzt sichern" (the owner's wish of 21.12.2026): until then no run of that scope arose.
  it('accepts the area folders: the run holds the folders alone and records the scope with only its own fields', async () => {
    await open();
    const disk = stored();
    const enqueue = vi.spyOn(t.queue, 'enqueue').mockReturnValue('lauf-1');
    // No folder yet: nothing to back up.
    const none = await startRun({ scope: { kind: 'area', area: 'folders' } });
    expect(none.statusCode).toBe(409);
    expect(none.json()).toEqual({ error: { code: 'nothing_to_back_up' } });
    // A folder whose area names no target: no target.
    folder();
    const bare = await startRun({ scope: { kind: 'area', area: 'folders' } });
    expect(bare.statusCode).toBe(409);
    expect(bare.json()).toEqual({ error: { code: 'no_target' } });
    t.areas.setTargets('folders', [disk.id]);
    const res = await startRun({ scope: { kind: 'area', area: 'folders', itemId: 'x' } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ runId: 'lauf-1' });
    expect(enqueue.mock.calls).toEqual([['manual', { kind: 'area', area: 'folders' }]]);
  });

  it('accepts the area docker and the item of a container', async () => {
    await open();
    const disk = stored();
    // A second connection to the database of the app (WAL): the app has no store of containers in its deps yet.
    const db = openDatabase(t.configDir);
    const entry = new ContainerStore(db).ensureItem('nextcloud');
    db.close();
    // The runner does not know containers yet: only the answer is looked at.
    const enqueue = vi.spyOn(t.queue, 'enqueue').mockReturnValue('lauf-1');
    // Switched off: nothing to back up.
    const off = await startRun({ scope: { kind: 'area', area: 'docker' } });
    expect(off.statusCode).toBe(409);
    expect(off.json()).toEqual({ error: { code: 'nothing_to_back_up' } });
    t.items.update(entry.id, { enabled: true, targetIds: [disk.id] });
    const area = await startRun({ scope: { kind: 'area', area: 'docker' } });
    expect(area.statusCode).toBe(202);
    const one = await startRun({ scope: { kind: 'item', itemId: entry.id } });
    expect(one.statusCode).toBe(202);
    expect(enqueue.mock.calls.map((call) => call[1])).toEqual([
      { kind: 'area', area: 'docker' }, { kind: 'item', itemId: entry.id },
    ]);
  });

  it('runs: area vms is a scope, and the item of a VM is a scope', async () => {
    await open();
    const disk = stored();
    const db = openDatabase(t.configDir);
    const entry = new VmStore(db, new ItemStore(db), new AreaStore(db), new SettingsStore(db)).ensureItem('0a1b2c3d-0000-4000-8000-000000000001', 'windows');
    db.close();
    t.items.update(entry.id, { enabled: true, targetIds: [disk.id] });
    // Only the answer is looked at: the app has no access to libvirt in its deps here.
    const enqueue = vi.spyOn(t.queue, 'enqueue').mockReturnValue('lauf-1');
    // A switched-on VM that ticks a target gives a pair to run (runs/pairs.ts counts VMs).
    for (const scope of [{ kind: 'area', area: 'vms' }, { kind: 'item', itemId: entry.id }]) {
      const res = await startRun({ scope });
      expect(res.statusCode, JSON.stringify(scope)).toBe(202);
    }
    expect(enqueue.mock.calls.map((call) => call[1])).toEqual([{ kind: 'area', area: 'vms' }, { kind: 'item', itemId: entry.id }]);
  });

  it('refuses a run without a backup password', async () => {
    await open({}, false);
    ready();
    const res = await startRun();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'backup_password_required' } });
    expect(t.runs.list(10)).toEqual([]);
  });

  it('refuses a scope without a switched-on entry in it', async () => {
    await open();
    ready();
    const off = t.items.update(folder('Fotos').id, { enabled: false });
    for (const scope of [{ kind: 'item', itemId: 'unbekannt' }, { kind: 'item', itemId: off.id }]) {
      const res = await startRun({ scope });
      expect(res.statusCode, JSON.stringify(scope)).toBe(409);
      expect(res.json(), JSON.stringify(scope)).toEqual({ error: { code: 'nothing_to_back_up' } });
    }
    expect(t.runs.list(10)).toEqual([]);
  });

  it('starts a run and shows it in the list', { timeout: 120_000 }, async () => {
    await open({ restic: true });
    const location = path.join(t.dataRoot, 'disk1', 'backup');
    fs.mkdirSync(location, { recursive: true });
    const target = await post(app, '/api/targets', { name: 'Lokale Platte', location }, cookie);
    expect(target.statusCode).toBe(201);
    const docs = path.join(t.sharesRoot, 'Dokumente');
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, 'liesmich.txt'), 'x');
    expect((await post(app, '/api/items/folders', { path: docs, excluded: [] }, cookie)).statusCode).toBe(201);
    // The only target is the one the new folder ticks.

    const res = await startRun({ scope: { kind: 'all' } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ runId: expect.any(String) });
    await t.queue.idle();
    const [run] = (await get(app, '/api/runs', cookie)).json();
    expect(run).toMatchObject({ id: res.json().runId, trigger: 'manual', result: 'ok', itemCount: 1, areas: ['folders'] });
    expect((await get(app, `/api/runs/${run.id}`, cookie)).json().steps.map((s: RunStep) => s.code)).toEqual(['backup_started', 'backup_done', 'pruned']);
  });

  it('returns the same run when asked twice', async () => {
    await open();
    ready();
    const release = holdCheck(false);
    const first = await startRun();
    const second = await startRun();
    expect([first.statusCode, second.statusCode]).toEqual([202, 202]);
    expect(second.json()).toEqual({ runId: first.json().runId });
    release();
    await t.queue.idle();
    expect(t.runs.list(10).map((run) => run.id)).toEqual([first.json().runId]);
  });

  it('records the scope it was given and nothing more', async () => {
    await open();
    const item = ready();
    const res = await startRun({ scope: { kind: 'item', itemId: item.id, extra: 'x' } });
    expect(res.statusCode).toBe(202);
    await t.queue.idle();
    expect(t.runs.get(res.json().runId)!.scope).toEqual({ kind: 'item', itemId: item.id });
    const all = await startRun({ scope: { kind: 'all', area: 'folders' } });
    expect(all.statusCode).toBe(202);
    await t.queue.idle();
    expect(t.runs.get(all.json().runId)!.scope).toEqual({ kind: 'all' });
  });

  it('answers with internal_error once the queue has stopped', async () => {
    await open();
    ready();
    await t.queue.stop();
    const res = await startRun();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines).toEqual(['Unerwarteter Fehler bei POST /api/runs: Error']);
    expect(t.runs.list(10)).toEqual([]);
  });
});

describe('cancelling', () => {
  it('cancels the run it names', async () => {
    await open();
    ready();
    const release = holdCheck(true);
    const { runId } = (await startRun()).json();
    const res = await post(app, `/api/runs/${runId}/cancel`, undefined, cookie);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    release();
    await t.queue.idle();
    expect(t.runs.get(runId)).toMatchObject({ result: 'cancelled' });
  });

  it('answers 204 for a run that is over, and leaves it as it ended', async () => {
    await open();
    const runId = t.runs.add('manual', { kind: 'all' });
    t.runs.finish(runId, 'ok', { newBytes: 0, itemCount: 0, areas: [] });
    const res = await post(app, `/api/runs/${runId}/cancel`, undefined, cookie);
    expect(res.statusCode).toBe(204);
    expect(t.runs.get(runId)).toMatchObject({ result: 'ok' });
  });

  it.each(['gibt-es-nicht', 'current'])('answers not_found for the run %s', async (id) => {
    await open();
    const res = await post(app, `/api/runs/${id}/cancel`, undefined, cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found' } });
  });
});

describe('the log of runs', () => {
  /** Finished runs, recorded one after another; the oldest first. */
  function recorded(count: number): string[] {
    return Array.from({ length: count }, () => {
      const id = t.runs.add('manual', { kind: 'all' });
      t.runs.finish(id, 'ok', { newBytes: 0, itemCount: 0, areas: [] });
      return id;
    });
  }

  it('lists the newest runs first, 50 unless told otherwise', async () => {
    await open();
    const ids = recorded(51);
    const res = await get(app, '/api/runs', cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().map((run: RunSummary) => run.id)).toEqual(ids.slice(1).reverse());
    expect((await get(app, '/api/runs?limit=100', cookie)).json()).toHaveLength(51);
    expect((await get(app, '/api/runs?limit=1', cookie)).json()).toEqual(t.runs.list(1).map((run) => ({ ...run, scopeName: null })));
  });

  it('pages on from the queue time of the last row shown', async () => {
    await open();
    const [a, b, c] = recorded(3);
    const page = (await get(app, '/api/runs?limit=2', cookie)).json() as RunSummary[];
    expect(page.map((run) => run.id)).toEqual([c, b]);
    const rest = await get(app, `/api/runs?limit=2&before=${encodeURIComponent(page[1]!.queuedAt)}`, cookie);
    expect(rest.statusCode).toBe(200);
    expect(rest.json().map((run: RunSummary) => run.id)).toEqual([a]);
  });

  it.each([
    'limit=0', 'limit=101', 'limit=1.5', 'limit=abc', 'limit=-1', 'limit=', 'limit=1e2', 'limit=1&limit=2',
    'before=gestern', 'before=2026-11-29', 'before=2026-11-29T10:00:00Z', 'before=2026-11-29T11:00:00.000%2B01:00',
    'before=2026-02-30T10:00:00.000Z', 'before=',
  ])('refuses the query %s', async (query) => {
    await open();
    const res = await get(app, `/api/runs?${query}`, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input' } });
  });

  it('shows a run with its steps', async () => {
    await open();
    const id = t.runs.add('manual', { kind: 'all' });
    t.runs.addStep(id, { itemName: 'Dokumente', level: 'error', code: 'target_unreachable', data: {}, detail: null });
    t.runs.finish(id, 'error', { newBytes: 0, itemCount: 1, areas: ['folders'] });
    const res = await get(app, `/api/runs/${id}`, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ...t.runs.get(id), scopeName: null });
    expect(res.json()).toMatchObject({ id, result: 'error', steps: [{ itemName: 'Dokumente', code: 'target_unreachable' }] });
  });

  it('names the target or the folder of a run', async () => {
    await open();
    const target = stored('Lokale Platte');
    const item = folder('Fotos');
    const ofTarget = t.runs.add('schedule', { kind: 'target', targetId: target.id });
    const ofItem = t.runs.add('manual', { kind: 'item', itemId: item.id });
    const everything = t.runs.add('manual', { kind: 'all' });
    const cleanUp = t.runs.add('manual', { kind: 'target', targetId: target.id }, 'prune');
    const gone = t.runs.add('manual', { kind: 'item', itemId: 'weg' });
    const uploads = t.runs.add('schedule', { kind: 'uploads' });
    const names = async (): Promise<Record<string, string | null>> => {
      const list = (await get(app, '/api/runs', cookie)).json() as RunSummary[];
      return Object.fromEntries(list.map((run) => [run.id, run.scopeName]));
    };
    expect(await names()).toEqual({
      [ofTarget]: 'Lokale Platte', [ofItem]: 'Fotos', [everything]: null, [cleanUp]: 'Lokale Platte', [gone]: null, [uploads]: null,
    });
    // One run alone, with its steps.
    const one = (await get(app, `/api/runs/${ofItem}`, cookie)).json();
    expect(one).toMatchObject({ id: ofItem, scopeName: 'Fotos', steps: [] });
    expect((await get(app, `/api/runs/${everything}`, cookie)).json().scopeName).toBeNull();
    // A target or a folder that was removed since leaves the run without a name.
    t.items.remove(item.id);
    t.targets.remove(target.id);
    expect(await names()).toEqual({
      [ofTarget]: null, [ofItem]: null, [everything]: null, [cleanUp]: null, [gone]: null, [uploads]: null,
    });
  });

  it('answers an unknown run with 404', async () => {
    await open();
    const res = await get(app, '/api/runs/unbekannt', cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found' } });
  });

  it('answers an unexpected error with internal_error and logs only the route and the name', async () => {
    await open();
    vi.spyOn(t.runs, 'list').mockImplementation(() => {
      throw new SyntaxError('Unexpected token in JSON at "/mnt/user/Privat"');
    });
    const res = await get(app, '/api/runs', cookie);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines).toEqual(['Unerwarteter Fehler bei GET /api/runs: SyntaxError']);
  });
});

describe('the live stream', () => {
  interface Stream {
    response: Response;
    /** The next frame with its closing blank line; null once the server ended the stream. */
    next(): Promise<string | null>;
    /** The browser goes away. */
    leave(): void;
  }

  /** Opens /api/events over a real connection, as a browser does. */
  async function openStream(withCookie: string = cookie): Promise<Stream> {
    if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { cookie: withCookie }, signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    return {
      response,
      async next() {
        for (;;) {
          const end = buffered.indexOf('\n\n');
          if (end !== -1) {
            const frame = buffered.slice(0, end + 2);
            buffered = buffered.slice(end + 2);
            return frame;
          }
          const { done, value } = await reader.read();
          if (done) return null;
          buffered += decoder.decode(value, { stream: true });
        }
      },
      leave: () => controller.abort(),
    };
  }

  interface ManualTimer { tick: () => void; ms: number; stopped: boolean }

  /** Takes the place of setInterval for the pings: the test calls `tick` itself. */
  function manualPings(): { timers: ManualTimer[]; pingTimer: (tick: () => void, ms: number) => () => void } {
    const timers: ManualTimer[] = [];
    return {
      timers,
      pingTimer(tick, ms) {
        const timer = { tick, ms, stopped: false };
        timers.push(timer);
        return () => {
          timer.stopped = true;
        };
      },
    };
  }

  /** Counts the listeners the app holds on the run events, and keeps the last one signed up. */
  function watchListeners(): { count(): number; last(): ((event: ServerEvent) => void) | undefined } {
    let count = 0;
    let last: ((event: ServerEvent) => void) | undefined;
    const on = t.events.on.bind(t.events);
    vi.spyOn(t.events, 'on').mockImplementation((listener) => {
      count += 1;
      last = listener;
      const off = on(listener);
      let signedOff = false;
      return () => {
        if (!signedOff) count -= 1;
        signedOff = true;
        off();
      };
    });
    return { count: () => count, last: () => last };
  }

  it('streams the state at once and every change after it', async () => {
    await open();
    const stream = await openStream();
    const first = await stream.next();
    expect(first).toBe('event: run\ndata: null\n\n');
    t.events.emit({ type: 'changed', what: 'overview' });
    expect(await stream.next()).toBe('event: changed\ndata: {"what":"overview"}\n\n');
    t.events.emit({ type: 'run', run: live });
    expect(await stream.next()).toBe(`event: run\ndata: ${JSON.stringify(live)}\n\n`);
    t.events.emit({ type: 'run', run: null });
    expect(await stream.next()).toBe('event: run\ndata: null\n\n');
  });

  it('starts with the run that works right now', async () => {
    await open();
    t.events.emit({ type: 'run', run: live });
    const stream = await openStream();
    expect(await stream.next()).toBe(`event: run\ndata: ${JSON.stringify(live)}\n\n`);
  });

  it('answers with the headers of a stream and those of every answer', async () => {
    await open();
    const { response } = await openStream();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('content-security-policy')).toBe(CSP);
  });

  it('pings every 25 seconds while the session holds', async () => {
    const pings = manualPings();
    await open({ pingTimer: pings.pingTimer });
    const stream = await openStream();
    await stream.next();
    expect(pings.timers.map((timer) => timer.ms)).toEqual([25_000]);
    pings.timers[0]!.tick();
    expect(await stream.next()).toBe(': ping\n\n');
    pings.timers[0]!.tick();
    expect(await stream.next()).toBe(': ping\n\n');
    expect(pings.timers[0]!.stopped).toBe(false);
  });

  it('ends at the next ping once the session is gone', async () => {
    const pings = manualPings();
    await open({ pingTimer: pings.pingTimer });
    const listeners = watchListeners();
    const stream = await openStream();
    await stream.next();
    expect((await post(app, '/api/logout', undefined, cookie)).statusCode).toBe(204);
    pings.timers[0]!.tick();
    expect(await stream.next()).toBeNull();
    expect(listeners.count()).toBe(0);
    expect(pings.timers[0]!.stopped).toBe(true);
    expect(t.lines).toEqual([]);
  });

  it('ends when the session cannot be checked, and logs only the route and the name', async () => {
    const pings = manualPings();
    await open({ pingTimer: pings.pingTimer });
    const stream = await openStream();
    await stream.next();
    vi.spyOn(t.sessions, 'touch').mockImplementation(() => {
      throw new Error(`database is locked: ${cookie}`);
    });
    pings.timers[0]!.tick();
    expect(await stream.next()).toBeNull();
    expect(pings.timers[0]!.stopped).toBe(true);
    expect(t.lines).toEqual(['Unerwarteter Fehler bei GET /api/events: Error']);
  });

  it('stops listening when the browser goes away', async () => {
    const pings = manualPings();
    await open({ pingTimer: pings.pingTimer });
    const listeners = watchListeners();
    const stream = await openStream();
    await stream.next();
    expect(listeners.count()).toBe(1);
    stream.leave();
    await vi.waitFor(() => expect(listeners.count()).toBe(0));
    expect(pings.timers[0]!.stopped).toBe(true);
    // A change that reaches the listener of the gone stream all the same is dropped quietly.
    expect(() => listeners.last()!({ type: 'changed', what: 'runs' })).not.toThrow();
    expect(() => t.events.emit({ type: 'changed', what: 'runs' })).not.toThrow();
    expect(t.lines).toEqual([]);
  });

  it('needs a session for the stream', async () => {
    await open();
    const res = await get(app, '/api/events');
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'not_logged_in' } });
    expect((await post(app, '/api/logout', undefined, cookie)).statusCode).toBe(204);
    const gone = await get(app, '/api/events', cookie);
    expect(gone.statusCode).toBe(401);
    expect(gone.json()).toEqual({ error: { code: 'not_logged_in' } });
  });

  it('has no HEAD, which would hold a connection open without a body', async () => {
    await open();
    const res = await app.inject({ method: 'HEAD', url: '/api/events', headers: { cookie } });
    expect(res.statusCode).toBe(404);
  });

  it('ends every open stream when the app closes', async () => {
    const pings = manualPings();
    await open({ pingTimer: pings.pingTimer });
    const listeners = watchListeners();
    const streams = [await openStream(), await openStream()];
    for (const stream of streams) await stream.next();
    expect(listeners.count()).toBe(2);
    await app.close();
    for (const stream of streams) expect(await stream.next()).toBeNull();
    expect(listeners.count()).toBe(0);
    expect(pings.timers.map((timer) => timer.stopped)).toEqual([true, true]);
  });
});
