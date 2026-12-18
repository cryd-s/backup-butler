import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OverviewItem, SuggestionView } from '../api-types.ts';
import { DockerCatalog, journalSetAsideIds } from '../docker/catalog.ts';
import { FakeDocker, type FakeContainerInit } from '../docker/fake.ts';
import { SetAsideDeleter } from '../docker/set-aside.ts';
import { SuggestionCache } from '../docker/suggestions.ts';
import { WHOLE_JOURNAL_KEY } from '../docker/whole-restore.ts';
import { DOCKER_LIMITS, NEEDS_MAX } from '../limits.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore } from '../store/targets.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { get, makeApp, patch, post, put, signedIn, type TestApp } from './test-helpers.ts';
import type { Target } from '../store/targets.ts';

// The routes of „braucht", of the suggestions and of the set-aside folders (Design 6, 10 Schritt 6). The app is built by
// makeApp, but the stores of the containers, the stand-in for Docker, the catalog, the cache of the suggestions and the
// deleter are made here on one database of the test, as main.ts will wire them (task 15).

const SECRET = 'ub-test-geheim-1';

interface World {
  t: TestApp;
  cookie: string;
  db: DatabaseSync;
  dir: string;
  root: string;
  fake: FakeDocker;
  containers: ContainerStore;
  settings: SettingsStore;
  cache: SuggestionCache;
  deleter: SetAsideDeleter;
  /** Every line the app and the parts made here logged. */
  lines: string[];
}

let w: World;
/** The world to close after the test; null once closed. */
let opened: World | null = null;

async function closeWorld(): Promise<void> {
  if (opened === null) return;
  const { t, db, dir } = opened;
  opened = null;
  await t.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorld();
});

function web(root: string, name: string, extra: Partial<FakeContainerInit> = {}): FakeContainerInit {
  const source = path.join(root, 'user', 'appdata', name);
  fs.mkdirSync(source, { recursive: true });
  return { name, mounts: [{ type: 'bind', source, destination: '/config', rw: true }], ...extra };
}

async function open(
  inits: (root: string) => FakeContainerInit[] = (root) => [web(root, 'nextcloud'), web(root, 'mariadb'), web(root, 'redis')],
  options: { extras?: boolean } = {},
): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-docker-routes-')));
  const root = path.join(dir, 'mnt');
  fs.mkdirSync(path.join(root, 'user'), { recursive: true });
  const db = openDatabase(path.join(dir, 'config'));
  const items = new ItemStore(db);
  const settings = new SettingsStore(db);
  const containers = new ContainerStore(db);
  const fake = new FakeDocker({ containers: inits(root), ownName: 'unraid-backup' });
  const lines: string[] = [];
  const log = (line: string): void => {
    lines.push(line);
  };
  const cache = new SuggestionCache({ engine: fake, limits: DOCKER_LIMITS, hostNames: () => [], log });
  const deleter = new SetAsideDeleter({
    containers, items, dataRoot: root, marked: () => [], log, changed: () => {},
    inJournal: (id) => journalSetAsideIds(settings).has(id),
  });
  const extras = options.extras ?? true;
  const catalog = new DockerCatalog({
    engine: fake, containers, items, dataRoot: root, templatesDir: path.join(dir, 'templates-user'), marked: () => [], log,
    ...(extras ? { suggestions: cache, setAside: deleter, settings } : {}),
  });
  // The stores of the containers on the database of the test; accounts and sessions stay on makeApp's own.
  const t = makeApp({
    items, settings, pairs: new PairStore(db), targets: new TargetStore(db), areas: new LegacyAreaStore(db), runs: new RunStore(db),
    dataRoot: root, sharesRoot: path.join(root, 'user'), logger: log,
    docker: { catalog, containers, ...(extras ? { suggestions: cache, setAside: deleter } : {}) },
  });
  w = { t, cookie: '', db, dir, root, fake, containers, settings, cache, deleter, lines };
  opened = w;
  w.cookie = await signedIn(t.app);
}

/** Every line logged so far: by the app, the stand-ins and makeApp's own parts. */
const linesOf = (): string[] => [...w.lines, ...w.t.lines];
const putNeeds = (name: string, body: object) => put(w.t.app, `/api/docker/containers/${name}/needs`, body, w.cookie);
const answer = (name: string, needs: string, body: object) => post(w.t.app, `/api/docker/suggestions/${name}/${needs}`, body, w.cookie);
const suggestions = () => get(w.t.app, '/api/docker/suggestions', w.cookie);
const namesOf = (ids: string[]): string[] => ids.map((id) => w.t.items.get(id)!.name);

describe('PUT /api/docker/containers/:name/needs', () => {
  it('PUT needs makes rows for both and answers the item', async () => {
    await open();
    expect(w.containers.byName('nextcloud')).toBeNull();
    const res = await putNeeds('nextcloud', { needs: ['mariadb', 'redis'] });
    expect(res.statusCode).toBe(200);
    const item: OverviewItem = res.json();
    expect(item).toMatchObject({ name: 'nextcloud', enabled: false, container: { configured: true, needs: ['mariadb', 'redis'], group: ['mariadb', 'redis'] } });
    const row = w.containers.byName('nextcloud')!;
    expect(namesOf(w.containers.needs(row.id))).toEqual(['mariadb', 'redis']);
    // Both needed ones got their row, switched off.
    expect(w.containers.byName('mariadb')).toMatchObject({ enabled: false });
    expect(w.containers.byName('redis')).toMatchObject({ enabled: false });
    // The answer is what the overview shows.
    const overview = (await get(w.t.app, '/api/overview', w.cookie)).json();
    expect(overview.areas[1].items.find((one: OverviewItem) => one.name === 'nextcloud')).toEqual(item);
    // An empty list takes the needs away; the rows stay.
    const cleared = await putNeeds('nextcloud', { needs: [] });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().container).toMatchObject({ needs: [], group: [] });
    expect(w.containers.byName('mariadb')).not.toBeNull();
  });

  it('two PUTs in turn: the second is needs_circle with the chain', async () => {
    await open();
    expect((await putNeeds('nextcloud', { needs: ['mariadb'] })).statusCode).toBe(200);
    const res = await putNeeds('mariadb', { needs: ['redis', 'nextcloud'] });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'needs_circle', chain: ['mariadb', 'nextcloud', 'mariadb'] } });
    // Nothing of the second was stored, not even the row of redis.
    expect(w.containers.needs(w.containers.byName('mariadb')!.id)).toEqual([]);
    expect(w.containers.byName('redis')).toBeNull();
  });

  it('own on either side is invalid_input', async () => {
    await open();
    const own = await putNeeds('unraid-backup', { needs: ['mariadb'] });
    expect(own.statusCode).toBe(400);
    expect(own.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    const needed = await putNeeds('nextcloud', { needs: ['mariadb', 'unraid-backup'] });
    expect(needed.statusCode).toBe(400);
    expect(needed.json()).toEqual({ error: { code: 'invalid_input', field: 'needs' } });
    // A row of „diese App" made by hand does not make it a name that can be given.
    w.containers.ensureItem('unraid-backup');
    w.containers.ensureItem('nextcloud');
    const withRow = await putNeeds('nextcloud', { needs: ['unraid-backup'] });
    expect(withRow.json()).toEqual({ error: { code: 'invalid_input', field: 'needs' } });
    expect(w.containers.needs(w.containers.byName('nextcloud')!.id)).toEqual([]);
    expect(w.containers.byName('mariadb')).toBeNull();
  });

  it('a name without row while docker is unreachable is 409', async () => {
    await open();
    w.containers.ensureItem('nextcloud');
    w.containers.ensureItem('mariadb');
    w.fake.setAccess('unreachable');
    w.t.dockerCatalog!.dropCache();
    // The container has no row, or one it needs has none: the app cannot check them.
    for (const [name, needs] of [['redis', ['mariadb']], ['nextcloud', ['redis']]] as const) {
      const res = await putNeeds(name, { needs });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'docker_unreachable' } });
    }
    expect(w.containers.byName('redis')).toBeNull();
    // own_unknown is no access either.
    w.fake.setAccess('own_unknown');
    expect((await putNeeds('redis', { needs: [] })).json()).toEqual({ error: { code: 'docker_unreachable' } });
    // With rows on both sides it works without Docker.
    w.fake.setAccess('unreachable');
    w.t.dockerCatalog!.dropCache();
    const res = await putNeeds('nextcloud', { needs: ['mariadb'] });
    expect(res.statusCode).toBe(200);
    expect(res.json().container).toMatchObject({ needs: ['mariadb'], state: 'unknown' });
  });

  it('a name Docker does not know, without a row, is not_found', async () => {
    await open();
    for (const [name, needs] of [['gibtsnicht', []], ['nextcloud', ['gibtsnicht']]] as const) {
      const res = await putNeeds(name, { needs });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'not_found' } });
    }
    expect(w.containers.byName('nextcloud')).toBeNull();
    // A gone container that has its row can still be changed.
    w.containers.ensureItem('alt');
    expect((await putNeeds('alt', { needs: ['mariadb'] })).statusCode).toBe(200);
  });

  it('more than NEEDS_MAX is invalid_input', async () => {
    await open();
    const many = Array.from({ length: NEEDS_MAX + 1 }, (_, at) => `c${at}`);
    for (const body of [
      { needs: many }, { needs: ['mariadb', 'mariadb'] }, { needs: ['nextcloud'] }, { needs: ['-x'] }, { needs: [1] },
      { needs: 'mariadb' }, {},
    ]) {
      const res = await putNeeds('nextcloud', body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'needs' } });
    }
    // The name comes first.
    expect((await putNeeds('-x', { needs: many })).json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    expect(w.containers.byName('nextcloud')).toBeNull();
  });

  it('answers 409 docker_unreachable without Docker in the app', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-docker-routes-'));
    w = { t: makeApp(), db: openDatabase(path.join(dir, 'config')), dir, lines: [] } as unknown as World;
    opened = w;
    w.cookie = await signedIn(w.t.app);
    expect((await putNeeds('nextcloud', { needs: [] })).json()).toEqual({ error: { code: 'docker_unreachable' } });
    expect((await answer('nextcloud', 'mariadb', { answer: 'refuse' })).json()).toEqual({ error: { code: 'docker_unreachable' } });
    expect((await suggestions()).json()).toEqual({ error: { code: 'docker_unreachable' } });
    expect((await post(w.t.app, '/api/docker/set-aside/abc/delete', { name: 'nextcloud' }, w.cookie)).statusCode).toBe(404);
  });
});

describe('the suggestions', () => {
  /** nextcloud names mariadb in DB_HOST, and carries the secret in another variable and in a label. */
  const withSigns = (root: string): FakeContainerInit[] => [
    web(root, 'nextcloud', {
      env: ['DB_HOST=mariadb', `UB_GEHEIM=${SECRET}`, `PASSWORD=${SECRET}`],
      labels: { 'org.opencontainers.image.description': SECRET },
      cmd: ['--secret', SECRET],
    }),
    web(root, 'mariadb', { env: [`MYSQL_ROOT_PASSWORD=${SECRET}`] }),
    web(root, 'redis'),
  ];

  it('GET suggestions answers only views; ub-test-geheim-1 in no answer body', async () => {
    await open(withSigns);
    // Without a row on either side nothing is offered.
    const none = await suggestions();
    expect(none.statusCode).toBe(200);
    expect(none.json()).toEqual({ suggestions: [] });
    w.containers.ensureItem('nextcloud');
    const res = await suggestions();
    expect(res.statusCode).toBe(200);
    const views: SuggestionView[] = res.json().suggestions;
    expect(views).toEqual([{ name: 'nextcloud', needs: 'mariadb', reason: 'env', variable: 'DB_HOST' }]);
    for (const view of views) expect(Object.keys(view).every((key) => ['name', 'needs', 'reason', 'variable', 'port'].includes(key))).toBe(true);
    const bodies = [none.body, res.body];
    bodies.push((await get(w.t.app, '/api/overview', w.cookie)).body);
    bodies.push((await answer('nextcloud', 'mariadb', { answer: 'confirm' })).body);
    bodies.push((await putNeeds('nextcloud', { needs: ['mariadb', 'redis'] })).body);
    bodies.push((await suggestions()).body);
    for (const text of [...bodies, ...linesOf()]) expect(text).not.toContain(SECRET);
  });

  it('GET suggestions is 409 docker_unreachable while the access is not ok', async () => {
    await open(withSigns);
    w.containers.ensureItem('nextcloud');
    for (const state of ['unreachable', 'no_access', 'own_unknown'] as const) {
      w.fake.setAccess(state);
      const res = await suggestions();
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'docker_unreachable' } });
    }
    // Without the cache in the app as well.
    await closeWorld();
    await open(withSigns, { extras: false });
    expect((await suggestions()).json()).toEqual({ error: { code: 'docker_unreachable' } });
  });

  it('confirm adds origin suggestion', async () => {
    await open(withSigns);
    const res = await answer('nextcloud', 'mariadb', { answer: 'confirm' });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    const row = w.containers.byName('nextcloud')!;
    expect(namesOf(w.containers.needs(row.id))).toEqual(['mariadb']);
    expect(w.db.prepare('select origin from container_needs').all()).toEqual([{ origin: 'suggestion' }]);
    // A need the owner stored keeps its origin when the suggestion is confirmed afterwards.
    expect((await putNeeds('redis', { needs: ['mariadb'] })).statusCode).toBe(200);
    expect((await answer('redis', 'mariadb', { answer: 'confirm' })).statusCode).toBe(204);
    expect(w.db.prepare('select origin from container_needs order by origin').all()).toEqual([{ origin: 'owner' }, { origin: 'suggestion' }]);
    // The other direction closes a circle; the suggestion is no longer offered.
    const back = await answer('mariadb', 'nextcloud', { answer: 'confirm' });
    expect(back.statusCode).toBe(409);
    expect(back.json()).toEqual({ error: { code: 'needs_circle', chain: ['mariadb', 'nextcloud', 'mariadb'] } });
    expect((await suggestions()).json()).toEqual({ suggestions: [] });
  });

  it('confirm checks the names as PUT does; a gone one is not_found', async () => {
    await open(withSigns);
    const cases: [string, string, object, number, object][] = [
      ['-x', 'mariadb', { answer: 'confirm' }, 400, { code: 'invalid_input', field: 'name' }],
      ['nextcloud', '-x', { answer: 'confirm' }, 400, { code: 'invalid_input', field: 'needs' }],
      ['nextcloud', 'nextcloud', { answer: 'confirm' }, 400, { code: 'invalid_input', field: 'needs' }],
      ['nextcloud', 'mariadb', { answer: 'ja' }, 400, { code: 'invalid_input', field: 'answer' }],
      ['nextcloud', 'mariadb', {}, 400, { code: 'invalid_input', field: 'answer' }],
      ['unraid-backup', 'mariadb', { answer: 'confirm' }, 400, { code: 'invalid_input', field: 'name' }],
      ['nextcloud', 'unraid-backup', { answer: 'confirm' }, 400, { code: 'invalid_input', field: 'needs' }],
      ['unraid-backup', 'mariadb', { answer: 'refuse' }, 400, { code: 'invalid_input', field: 'name' }],
      ['gibtsnicht', 'mariadb', { answer: 'confirm' }, 404, { code: 'not_found' }],
      ['nextcloud', 'gibtsnicht', { answer: 'confirm' }, 404, { code: 'not_found' }],
      ['gibtsnicht', 'mariadb', { answer: 'refuse' }, 404, { code: 'not_found' }],
    ];
    for (const [name, needs, body, status, error] of cases) {
      const res = await answer(name, needs, body);
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({ error });
    }
    expect(w.t.items.list('docker')).toEqual([]);
    w.fake.setAccess('unreachable');
    expect((await answer('nextcloud', 'mariadb', { answer: 'confirm' })).json()).toEqual({ error: { code: 'docker_unreachable' } });
    expect(w.t.items.list('docker')).toEqual([]);
  });

  it('refuse makes the row of the one that needs and hides the suggestion', async () => {
    await open(withSigns);
    w.containers.ensureItem('mariadb');
    expect((await suggestions()).json().suggestions).toHaveLength(1);
    expect(w.containers.byName('nextcloud')).toBeNull();
    const res = await answer('nextcloud', 'mariadb', { answer: 'refuse' });
    expect(res.statusCode).toBe(204);
    expect(w.containers.byName('nextcloud')).toMatchObject({ enabled: false });
    expect(w.containers.needs(w.containers.byName('nextcloud')!.id)).toEqual([]);
    expect(w.containers.refusedPairs()).toEqual(new Set(['nextcloud\nmariadb']));
    expect((await suggestions()).json()).toEqual({ suggestions: [] });
    // Refusing again is no error; the refusal is not checked against the suggestions of the moment.
    expect((await answer('nextcloud', 'mariadb', { answer: 'refuse' })).statusCode).toBe(204);
    expect((await answer('nextcloud', 'redis', { answer: 'refuse' })).statusCode).toBe(204);
  });

  it('overview count comes from the cache and never calls inspect', async () => {
    await open(withSigns);
    w.containers.ensureItem('nextcloud');
    const docker = async () => (await get(w.t.app, '/api/overview', w.cookie)).json().areas[1].docker;
    // Filled by the route; from now on the cache is fresh, so the overview starts no refresh in the background.
    expect((await suggestions()).json().suggestions).toHaveLength(1);
    w.fake.calls.length = 0;
    expect(await docker()).toMatchObject({ suggestions: 1 });
    expect(w.fake.calls.map((call) => call.op)).not.toContain('inspect');
    // A refusal counts at once, without asking Docker.
    expect((await answer('nextcloud', 'mariadb', { answer: 'refuse' })).statusCode).toBe(204);
    expect(await docker()).toMatchObject({ suggestions: 0 });
    expect(w.fake.calls.map((call) => call.op)).not.toContain('inspect');
  });

  it('the overview with an empty cache does not wait for a refresh', async () => {
    await open(withSigns);
    w.containers.ensureItem('nextcloud');
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inspect = vi.spyOn(w.fake, 'inspect').mockImplementation(async () => {
      await held;
      return null;
    });
    // The overview answers with the empty memory while the refresh it started waits for its inspects.
    const res = await get(w.t.app, '/api/overview', w.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().areas[1].docker).toMatchObject({ suggestions: 0 });
    release();
    inspect.mockRestore();
  });
});

describe('POST /api/docker/set-aside/:id/delete', () => {
  it('set-aside delete takes only an id; wrong name 400; a path in the body is ignored', async () => {
    await open();
    const original = path.join(w.root, 'user', 'appdata', 'nextcloud');
    const aside = `${original}.alt-2026-12-01-0300`;
    fs.mkdirSync(aside);
    fs.writeFileSync(path.join(aside, 'config.txt'), 'alt');
    // Something the body names as a path: never touched.
    const other = path.join(w.root, 'user', 'appdata', 'mariadb');
    const row = w.containers.ensureItem('nextcloud');
    const id = w.containers.addSetAside({ itemId: row.id, path: aside, originalPath: original });
    const send = (body: object, which = id) => post(w.t.app, `/api/docker/set-aside/${which}/delete`, body, w.cookie);

    for (const body of [{ name: 'mariadb' }, { name: 'Nextcloud' }, {}, { name: 7 }, { path: aside }]) {
      const res = await send(body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    }
    expect(fs.existsSync(aside)).toBe(true);
    expect((await send({ name: 'nextcloud' }, 'gibtsnicht')).json()).toEqual({ error: { code: 'not_found' } });

    // In the open journal of a whole restore the row is not there.
    w.settings.set(WHOLE_JOURNAL_KEY, JSON.stringify({
      runId: 'lauf-1', itemId: row.id, name: 'nextcloud', noCopy: false,
      entries: [{ original, type: 'dir', aside, setAsideId: id, phase: 'aside' }],
    }));
    const inJournal = await send({ name: 'nextcloud' });
    expect(inJournal.statusCode).toBe(404);
    expect(inJournal.json()).toEqual({ error: { code: 'not_found' } });
    w.settings.delete(WHOLE_JOURNAL_KEY);

    const res = await send({ name: 'nextcloud', path: other, originalPath: other, id: 'x' });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(() => expect(w.deleter.deleting(id)).toBe(false));
    expect(fs.existsSync(aside)).toBe(false);
    expect(fs.existsSync(path.join(other))).toBe(true);
    expect(fs.existsSync(original)).toBe(true);
    expect(w.containers.setAsideById(id)).toBeNull();
    // The row is gone: its delete is done.
    expect((await send({ name: 'nextcloud' })).json()).toEqual({ error: { code: 'not_found' } });
    for (const text of linesOf()) expect(text).not.toContain(w.root);
  });

  it('a row whose place the app did not set aside is restore_place_not_allowed', async () => {
    await open();
    const original = path.join(w.root, 'user', 'appdata', 'nextcloud');
    const row = w.containers.ensureItem('nextcloud');
    // Not `<name>.alt-…`: the app never deletes it.
    const id = w.containers.addSetAside({ itemId: row.id, path: path.join(w.root, 'user', 'appdata', 'mariadb'), originalPath: original });
    const res = await post(w.t.app, `/api/docker/set-aside/${id}/delete`, { name: 'nextcloud' }, w.cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'restore_place_not_allowed' } });
    expect(fs.existsSync(path.join(w.root, 'user', 'appdata', 'mariadb'))).toBe(true);
    expect(res.body).not.toContain(w.root);
  });

  it('the overview names the row as being deleted, and the orphans under the table', async () => {
    await open();
    const original = path.join(w.root, 'user', 'appdata', 'nextcloud');
    const row = w.containers.ensureItem('nextcloud');
    const id = w.containers.addSetAside({ itemId: row.id, path: `${original}.alt-2026-12-01-0300`, originalPath: original });
    const gone = w.containers.ensureItem('alt');
    const orphan = w.containers.addSetAside({ itemId: gone.id, path: `${original}.alt-2026-12-02-0300`, originalPath: original });
    w.t.items.remove(gone.id);
    vi.spyOn(w.deleter, 'deleting').mockImplementation((one) => one === id);
    const area = (await get(w.t.app, '/api/overview', w.cookie)).json().areas[1];
    expect(area.items.find((one: OverviewItem) => one.name === 'nextcloud').container.setAside).toEqual([
      { id, path: `${original}.alt-2026-12-01-0300`, originalPath: original, createdAt: expect.any(String), sizeBytes: null, deleting: true },
    ]);
    expect(area.docker.setAside.map((one: { id: string }) => one.id)).toEqual([orphan]);
  });
});

describe('the question before the first upload: only for the source (CD23, CP53)', () => {
  const sendPatch = (name: string, body: object) => patch(w.t.app, `/api/docker/containers/${name}`, body, w.cookie);

  function house(name = 'Lokale Platte'): Target {
    const location = path.join(w.root, 'disk1', name);
    fs.mkdirSync(location, { recursive: true });
    return w.t.targets.add({ name, kind: 'local', location, repoId: name.toLowerCase().padEnd(64, '0') });
  }

  function away(name = 'Storage Box'): Target {
    return w.t.targets.add({
      name, kind: 'storagebox', repoId: name.toLowerCase().padEnd(64, '0'), uploadLimitMbit: 20,
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
    });
  }

  it('a container with a target in the house and one over the internet: no 409', async () => {
    await open();
    const disk = house();
    const box = away();
    // The source is the one in the house; the other only gets a copy.
    for (const targetIds of [[disk.id, box.id], [box.id, disk.id]]) {
      const res = await sendPatch('nextcloud', { targetIds, enabled: true });
      expect(res.statusCode).toBe(200);
      expect(res.json().enabled).toBe(true);
      expect([...res.json().targetIds].sort()).toEqual([...targetIds].sort());
      expect((await sendPatch('nextcloud', { enabled: false })).statusCode).toBe(200);
    }
    // Switching on a container whose defaults tick both does not ask either.
    w.t.areas.setDefaultTargets('docker', [disk.id, box.id]);
    expect((await sendPatch('mariadb', { enabled: true })).statusCode).toBe(200);
  });

  it('PATCH of a container without a row asks first_upload_confirm by the preselected source', async () => {
    await open();
    const disk = house();
    const box = away();
    // The stored preselection would be the house; the one container that is switched on ticks only the box.
    new LegacyAreaStore(w.db).setDefaultTargets('docker', [disk.id]);
    const other = w.containers.ensureItem('mariadb');
    w.containers.setPathChoice(other.id, '/mnt/user/appdata/mariadb', true);
    w.t.items.update(other.id, { enabled: true, targetIds: [box.id] });
    const asked = await sendPatch('nextcloud', { enabled: true });
    expect(asked.statusCode).toBe(409);
    expect(asked.json()).toEqual({ error: { code: 'first_upload_confirm', targetName: 'Storage Box', sizeBytes: null, uploadLimitMbit: 20 } });
    expect(w.containers.byName('nextcloud')).toBeNull();
    // Nobody switched on: the stored preselection applies, the house, no question.
    w.t.items.update(other.id, { enabled: false });
    expect((await sendPatch('nextcloud', { enabled: true })).statusCode).toBe(200);
    expect(w.t.items.get(w.containers.byName('nextcloud')!.id)!.targetIds).toEqual([disk.id]);
  });

  it('without a target in the house: 409 for the source as today', async () => {
    await open();
    const box = away('Erste Box');
    const second = away('Zweite Box');
    const res = await sendPatch('nextcloud', { targetIds: [second.id, box.id] });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'first_upload_confirm', targetName: 'Erste Box', sizeBytes: null, uploadLimitMbit: 20 } });
    expect(w.containers.byName('nextcloud')).toBeNull();
  });

  it('switching on asks for the source over the internet without a complete state', async () => {
    await open();
    const box = away();
    const row = w.containers.ensureItem('nextcloud');
    w.t.items.update(row.id, { targetIds: [box.id] });
    const asked = await sendPatch('nextcloud', { enabled: true });
    expect(asked.statusCode).toBe(409);
    expect(asked.json().error).toMatchObject({ code: 'first_upload_confirm', targetName: 'Storage Box' });
    expect(w.t.items.get(row.id)!.enabled).toBe(false);
    w.t.pairs.ensure(row.id, box.id);
    w.t.pairs.update(row.id, box.id, { firstComplete: true });
    expect((await sendPatch('nextcloud', { enabled: true })).statusCode).toBe(200);
  });

  it('ticking a further target over the internet while the source stays: no 409', async () => {
    await open();
    const disk = house();
    const box = away();
    const row = w.containers.ensureItem('nextcloud');
    w.t.items.update(row.id, { targetIds: [disk.id], enabled: true });
    expect((await sendPatch('nextcloud', { targetIds: [disk.id, box.id] })).statusCode).toBe(200);
    // Also when the source is over the internet and already has its state: a further one is only a copy.
    const other = away('Zweite Box');
    w.t.items.update(row.id, { targetIds: [box.id] });
    w.t.pairs.ensure(row.id, box.id);
    w.t.pairs.update(row.id, box.id, { firstComplete: true });
    expect((await sendPatch('nextcloud', { targetIds: [box.id, other.id] })).statusCode).toBe(200);
  });

  it('a change of ticks that makes a target over the internet the source asks', async () => {
    await open();
    const disk = house();
    const box = away();
    const row = w.containers.ensureItem('nextcloud');
    w.t.items.update(row.id, { targetIds: [disk.id, box.id], enabled: true });
    // Unticking the one in the house: the box becomes the source.
    const asked = await sendPatch('nextcloud', { targetIds: [box.id] });
    expect(asked.statusCode).toBe(409);
    expect(asked.json().error).toMatchObject({ code: 'first_upload_confirm', targetName: 'Storage Box' });
    expect(w.t.items.get(row.id)!.targetIds).toEqual([disk.id, box.id]);
  });

  it('confirmed: no 409', async () => {
    await open();
    const box = away();
    const res = await sendPatch('nextcloud', { targetIds: [box.id], enabled: true, confirmedFirstUpload: true });
    expect(res.statusCode).toBe(200);
    expect(w.containers.byName('nextcloud')).toMatchObject({ enabled: true, targetIds: [box.id] });
  });
});
