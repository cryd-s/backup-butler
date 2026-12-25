import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { fileCall, hangingFileCalls } from '../fs/bounded.ts';
import * as dirents from '../fs/dirents.ts';
import { setStickDir, writeSkipMarker } from '../fs/paths.ts';
import { FILE_ACCESS_MS, HANGING_FILE_CALLS_MAX, LIMITS, testLimits, TimeLimitError } from '../limits.ts';
import { ResticClient, ResticError, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { YieldTimeoutError } from '../runs/queue.ts';
import { holdAfter, LOCKS_SUSPECT_SETTING } from '../runs/runner.ts';
import { nextDue } from '../schedule/next.ts';
import { openDatabase } from '../store/db.ts';
import { AreaStore } from '../store/areas.ts';
import { ContainerStore } from '../store/containers.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { SettingsStore } from '../store/settings.ts';
import { VmStore } from '../store/vms.ts';
import type { Target } from '../store/targets.ts';
import { VirshError } from '../vm/types.ts';
import { type TestApp, type TestAppOptions, del, get, makeApp, patch, post, put, signedIn } from './test-helpers.ts';
import { legacyState, legacySetState } from '../store/legacy-state.test-helper.ts';

const VERTRAEGE = 'Vertr\u00e4ge';

let t: TestApp;
let app: FastifyInstance;
let cookie: string;
/** `<sharesRoot>/Dokumente` with four subfolders and a file. */
let docs: string;

beforeEach(async () => {
  t = makeApp();
  app = t.app;
  cookie = await signedIn(app);
  docs = path.join(t.sharesRoot, 'Dokumente');
  for (const name of [VERTRAEGE, 'Steuer', 'Scans', 'Downloads']) fs.mkdirSync(path.join(docs, name), { recursive: true });
  fs.writeFileSync(path.join(docs, 'liesmich.txt'), 'x');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

/** Adds the folder through the route and returns the new entry's id. */
async function add(folder: string, excluded: string[] = []): Promise<string> {
  const res = await post(app, '/api/items/folders', { path: folder, excluded }, cookie);
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

async function overview(): Promise<{ areas: { targetIds: string[]; targetNames: string[]; items: { id: string }[] }[] }> {
  const res = await get(app, '/api/overview', cookie);
  expect(res.statusCode).toBe(200);
  return res.json();
}

/** A target in the database only; restic never saw it. */
function stored(name: string): Target {
  const location = path.join(t.dataRoot, 'disk1', name);
  fs.mkdirSync(location, { recursive: true });
  return t.targets.add({ name, kind: 'local', location, repoId: name.toLowerCase().padEnd(64, '0') });
}

const running = { id: 'lauf-1', itemName: 'Dokumente', itemIndex: 1, itemCount: 1, percent: 0.5, waiting: 0 };

describe('the guards', () => {
  const routes = (id: string): ['POST' | 'GET' | 'PATCH' | 'DELETE' | 'PUT', string, object | undefined][] => [
    ['POST', '/api/items/folders', { path: path.join(docs, 'Steuer'), excluded: [] }],
    ['GET', `/api/items/${id}/subfolders`, undefined],
    ['PATCH', `/api/items/${id}`, { enabled: false }],
    ['DELETE', `/api/items/${id}`, undefined],
    ['POST', `/api/items/${id}/remove`, { backups: 'delete', name: 'Dokumente' }],
  ];

  it('needs a session for every new route', async () => {
    const id = await add(docs);
    const target = stored('Lokale Platte');
    t.areas.setTargets('folders', [target.id]);
    for (const [method, url, payload] of routes(id)) {
      const res = await app.inject({ method, url, headers: { 'x-ub-request': '1' }, ...(payload === undefined ? {} : { payload }) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(res.json(), `${method} ${url}`).toEqual({ error: { code: 'not_logged_in' } });
    }
    expect(t.items.list().map((item) => [item.id, item.enabled])).toEqual([[id, true]]);
    expect(t.areas.get('folders').targetIds).toEqual([target.id]);
  });

  it('refuses every changing route without the request header, also with a session', async () => {
    const id = await add(docs);
    const target = stored('Lokale Platte');
    t.areas.setTargets('folders', [target.id]);
    for (const [method, url, payload] of routes(id).filter(([m]) => m !== 'GET')) {
      const res = await app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload }) });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json(), `${method} ${url}`).toEqual({ error: { code: 'missing_request_header' } });
    }
    expect(t.items.list().map((item) => [item.id, item.enabled])).toEqual([[id, true]]);
    expect(t.areas.get('folders').targetIds).toEqual([target.id]);
  });
});

describe('adding a folder', () => {
  it('adds a folder with a deselected subfolder', async () => {
    const res = await post(app, '/api/items/folders', { path: docs, excluded: ['Downloads'] }, cookie);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: 'Dokumente', enabled: true, path: docs, subfolders: { selected: 3, total: 4 },
      sizeBytes: null, lastBackupAt: null, sourceMissing: false });
    const [item] = t.items.list();
    expect(item).toMatchObject({ kind: 'folders', ref: docs, name: 'Dokumente', enabled: true, excluded: ['Downloads'] });
    expect(res.json()).toEqual({
      id: item!.id, name: 'Dokumente', enabled: true, subfolders: { selected: 3, total: 4 }, sizeBytes: null,
      lastBackupAt: null, lastDurationSeconds: null, path: docs, excludedPaths: [], sourceMissing: false, lastWarning: null,
      targetIds: [], pairs: [], formerTargets: [], retention: null,
    });
    expect((await overview()).areas[0]!.items).toEqual([res.json()]);
  });

  const places: Record<string, () => string> = {
    '<außerhalb>': () => {
      const dir = path.join(t.dataRoot, 'disk1', 'Dokumente');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    '<fehlt>': () => path.join(t.sharesRoot, 'fehlt'),
    '<docs>': () => docs,
  };

  it.each<[{ path: string; excluded: unknown }, number, string]>([
    [{ path: '<außerhalb>', excluded: [] }, 400, 'path_not_allowed'], [{ path: '<fehlt>', excluded: [] }, 404, 'path_not_found'],
    [{ path: '<docs>', excluded: ['a/b'] }, 400, 'invalid_input'], [{ path: '<docs>', excluded: 'x' }, 400, 'invalid_input'],
    [{ path: '<docs>', excluded: [''] }, 400, 'invalid_input'], [{ path: '<docs>', excluded: ['.'] }, 400, 'invalid_input'],
    [{ path: '<docs>', excluded: ['..'] }, 400, 'invalid_input'], [{ path: '<docs>', excluded: ['a\\b'] }, 400, 'invalid_input'],
  ])('refuses %j with %d %s', async (body, status, code) => {
    const res = await post(app, '/api/items/folders', { ...body, path: places[body.path]!() }, cookie);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ error: code === 'invalid_input' ? { code, field: 'excluded' } : { code } });
    expect(t.items.list()).toEqual([]);
  });

  it.each<[string, { path?: unknown; excluded?: unknown }, string]>([
    ['no path', { excluded: [] }, 'path'],
    ['a path that is not text', { path: ['/mnt/user/Dokumente'], excluded: [] }, 'path'],
    ['a path of 4097 characters', { path: '<lang>', excluded: [] }, 'path'],
    ['no list of subfolders', { path: '<docs>' }, 'excluded'],
    ['null for the list', { path: '<docs>', excluded: null }, 'excluded'],
    ['a name that is not text', { path: '<docs>', excluded: [7] }, 'excluded'],
    ['a name with a NUL character', { path: '<docs>', excluded: ['a\u0000b'] }, 'excluded'],
    ['a good name beside a bad one', { path: '<docs>', excluded: ['Downloads', '..'] }, 'excluded'],
  ])('names the field for %s before it touches the disk', async (_, body, field) => {
    const long = (t.sharesRoot + (path.sep + 'x'.repeat(99)).repeat(50)).slice(0, 4097);
    expect(long).toHaveLength(4097);
    const given = body.path === '<docs>' ? docs : body.path === '<lang>' ? long : body.path;
    const stat = vi.spyOn(fsp, 'stat');
    const realpath = vi.spyOn(fsp, 'realpath');
    const res = await post(app, '/api/items/folders', { ...body, path: given }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field } });
    expect(stat).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
    expect(t.items.list()).toEqual([]);
  });

  it('takes a path of 4096 characters as far as the folder check', async () => {
    const long = (t.sharesRoot + (path.sep + 'x'.repeat(99)).repeat(50)).slice(0, 4096);
    expect(long).toHaveLength(4096);
    const stat = vi.spyOn(fsp, 'stat');
    const res = await post(app, '/api/items/folders', { path: long, excluded: [] }, cookie);
    // What the disk says about such a path differs between systems; the length is not refused.
    expect(stat).toHaveBeenCalled();
    expect(res.json()).not.toEqual({ error: { code: 'invalid_input', field: 'path' } });
    expect(t.items.list()).toEqual([]);
  });

  it('refuses the shares root, a linked folder, a file and paths outside', async () => {
    const link = path.join(t.sharesRoot, 'Verweis');
    fs.symlinkSync(docs, link, 'junction');
    // A link above the folder that leads back to the root.
    fs.mkdirSync(path.join(t.sharesRoot, 'Ebene'));
    fs.symlinkSync(t.dataRoot, path.join(t.sharesRoot, 'Ebene', 'hoch'), 'junction');
    const cases: [string, number, string][] = [
      [t.sharesRoot, 400, 'path_not_allowed'],
      [t.sharesRoot + path.sep, 400, 'path_not_allowed'],
      [`${docs}${path.sep}..`, 400, 'path_not_allowed'],
      [path.join(t.sharesRoot, 'Ebene', 'hoch', 'user'), 400, 'path_not_allowed'],
      [link, 400, 'path_not_allowed'],
      [path.join(docs, 'liesmich.txt'), 404, 'path_not_found'],
      ['Dokumente', 400, 'path_not_allowed'],
      [`${docs}\u0000`, 400, 'path_not_allowed'],
      [`${t.sharesRoot}${path.sep}..${path.sep}disk1`, 400, 'path_not_allowed'],
    ];
    for (const [given, status, code] of cases) {
      const res = await post(app, '/api/items/folders', { path: given, excluded: [] }, cookie);
      expect(res.statusCode, given).toBe(status);
      expect(res.json(), given).toEqual({ error: { code } });
    }
    expect(t.items.list()).toEqual([]);
    // The folder the link leads to may be added by its own path.
    expect((await post(app, '/api/items/folders', { path: docs, excluded: [] }, cookie)).statusCode).toBe(201);
  });

  it('refuses the same folder twice', async () => {
    const id = await add(docs, ['Downloads']);
    for (const again of [docs, docs + path.sep, `${docs}${path.sep}Steuer${path.sep}..`]) {
      const res = await post(app, '/api/items/folders', { path: again, excluded: [] }, cookie);
      expect(res.statusCode, again).toBe(409);
      expect(res.json(), again).toEqual({ error: { code: 'already_added' } });
    }
    expect(t.items.list().map((item) => [item.id, item.excluded])).toEqual([[id, ['Downloads']]]);
  });

  it('refuses a folder that is a target or lies inside one', async () => {
    fs.mkdirSync(path.join(docs, 'Scans', 'tief'));
    writeSkipMarker(path.join(docs, 'Scans'));
    for (const p of [path.join(docs, 'Scans'), path.join(docs, 'Scans', 'tief')])
      expect((await post(app, '/api/items/folders', { path: p, excluded: [] }, cookie)).json()).toEqual({ error: { code: 'path_not_allowed' } });
    expect(t.items.list()).toEqual([]);
    expect((await post(app, '/api/items/folders', { path: docs, excluded: [] }, cookie)).statusCode).toBe(201);   // der Ordner darüber bleibt wählbar
  });

  it('refuses the appdata folder itself; a folder in it is added (Etappe 17)', async () => {
    const appdata = path.join(t.sharesRoot, 'appdata');
    fs.mkdirSync(path.join(appdata, 'plex'), { recursive: true });
    for (const p of [appdata, appdata + path.sep, path.join(appdata, 'plex', '..')]) {
      const res = await post(app, '/api/items/folders', { path: p, excluded: [] }, cookie);
      expect(res.statusCode, p).toBe(400);
      expect(res.json(), p).toEqual({ error: { code: 'path_not_allowed' } });
    }
    expect(t.items.list()).toEqual([]);
    expect((await post(app, '/api/items/folders', { path: path.join(appdata, 'plex'), excluded: [] }, cookie)).statusCode).toBe(201);
  });

  // Junctions on Windows, symbolic links elsewhere (the type is ignored there).
  it('refuses a folder that a link above it leads into a target', async () => {
    fs.mkdirSync(path.join(t.sharesRoot, 'Backups', 'innen', 'tief'), { recursive: true });
    writeSkipMarker(path.join(t.sharesRoot, 'Backups'));
    fs.mkdirSync(path.join(t.sharesRoot, 'Ebene'));
    fs.symlinkSync(path.join(t.sharesRoot, 'Backups', 'innen'), path.join(t.sharesRoot, 'Ebene', 'y'), 'junction');
    const res = await post(app, '/api/items/folders', { path: path.join(t.sharesRoot, 'Ebene', 'y', 'tief'), excluded: [] }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'path_not_allowed' } });
    expect(t.items.list()).toEqual([]);
  });

  it('refuses a second spelling of a stored folder through a link to the shares', async () => {
    fs.mkdirSync(path.join(t.sharesRoot, 'Ebene'));
    fs.symlinkSync(t.sharesRoot, path.join(t.sharesRoot, 'Ebene', 'r'), 'junction');
    const id = await add(docs);
    for (const again of [path.join(t.sharesRoot, 'Ebene', 'r', 'Dokumente'), path.join(t.sharesRoot, 'Ebene', 'r', 'Ebene', 'r', 'Dokumente')]) {
      const res = await post(app, '/api/items/folders', { path: again, excluded: [] }, cookie);
      expect(res.statusCode, again).toBe(400);
      expect(res.json(), again).toEqual({ error: { code: 'path_not_allowed' } });
    }
    expect(t.items.list().map((item) => item.id)).toEqual([id]);
  });

  it('answers an unexpected error with internal_error and logs only the route and the name', async () => {
    vi.spyOn(t.items, 'addFolder').mockImplementation(() => {
      throw new Error(`kaputt bei ${docs}`);
    });
    const res = await post(app, '/api/items/folders', { path: docs, excluded: [] }, cookie);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines).toEqual(['Unerwarteter Fehler bei POST /api/items/folders: Error']);
  });
});

describe('the subfolders of an entry', () => {
  it('lists the present subfolders with their choice', async () => {
    // "Alt" was deselected once and is gone now.
    const id = await add(docs, ['Downloads', 'Alt']);
    expect((await get(app, `/api/items/${id}/subfolders`, cookie)).json()).toEqual([
      { name: 'Downloads', selected: false }, { name: 'Scans', selected: true },
      { name: 'Steuer', selected: true }, { name: VERTRAEGE, selected: true }]);
  });

  it('lists a subfolder that appears later as selected, and none that is gone', async () => {
    const id = await add(docs, ['Downloads']);
    fs.mkdirSync(path.join(docs, 'Neu'));
    fs.rmSync(path.join(docs, 'Downloads'), { recursive: true });
    expect((await get(app, `/api/items/${id}/subfolders`, cookie)).json()).toEqual([
      { name: 'Neu', selected: true }, { name: 'Scans', selected: true },
      { name: 'Steuer', selected: true }, { name: VERTRAEGE, selected: true }]);
  });

  it('answers an unknown entry with not_found', async () => {
    const res = await get(app, '/api/items/gibt-es-nicht/subfolders', cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found' } });
  });

  it('answers a folder that is gone with path_not_found', async () => {
    const id = await add(docs);
    fs.rmSync(docs, { recursive: true });
    const res = await get(app, `/api/items/${id}/subfolders`, cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
    expect(t.lines).toEqual([]);
  });

  it('answers a folder that became a target with path_not_allowed', async () => {
    const id = await add(docs);
    writeSkipMarker(docs);
    const res = await get(app, `/api/items/${id}/subfolders`, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'path_not_allowed' } });
  });

  it('answers a folder it cannot read with path_not_found and logs the code', async () => {
    const id = await add(docs);
    vi.spyOn(dirents, 'readDirents').mockRejectedValueOnce(
      Object.assign(new Error(`EACCES: permission denied, scandir '${docs}'`), { code: 'EACCES', syscall: 'scandir' }),
    );
    const res = await get(app, `/api/items/${id}/subfolders`, cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
    expect(t.lines).toEqual(['Ordner ließ sich nicht lesen: EACCES']);
  });
});

describe('the folders in the overview', () => {
  it('names the share of a folder inside one in the answers of adding and changing, as the overview does', async () => {
    const steuer = path.join(docs, 'Steuer');
    const res = await post(app, '/api/items/folders', { path: steuer, excluded: [] }, cookie);
    expect(res.statusCode).toBe(201);
    expect(res.json().parent).toEqual({ name: 'Dokumente', path: docs, rest: 'Steuer' });
    const changed = await patch(app, `/api/items/${res.json().id}`, { enabled: false }, cookie);
    expect(changed.json().parent).toEqual({ name: 'Dokumente', path: docs, rest: 'Steuer' });
    expect((await overview()).areas[0]!.items).toEqual([changed.json()]);
  });

  it('includes a subfolder that appears later', async () => {
    await add(docs, ['Downloads']);
    fs.mkdirSync(path.join(docs, 'Neu'));
    expect((await get(app, '/api/overview', cookie)).json().areas[0].items[0].subfolders).toEqual({ selected: 4, total: 5 });
  });
});

describe('changing an entry', () => {
  it('switches an item off and changes its deselected subfolders', async () => {
    const id = await add(docs, ['Downloads']);
    const off = await patch(app, `/api/items/${id}`, { enabled: false }, cookie);
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ id, name: 'Dokumente', enabled: false, path: docs, subfolders: { selected: 3, total: 4 } });
    expect(t.items.get(id)).toMatchObject({ enabled: false, excluded: ['Downloads'] });

    const fewer = await patch(app, `/api/items/${id}`, { excluded: ['Downloads', 'Scans'] }, cookie);
    expect(fewer.statusCode).toBe(200);
    expect(fewer.json()).toMatchObject({ id, enabled: false, subfolders: { selected: 2, total: 4 } });
    expect(t.items.get(id)).toMatchObject({ enabled: false, excluded: ['Downloads', 'Scans'] });

    const both = await patch(app, `/api/items/${id}`, { enabled: true, excluded: [] }, cookie);
    expect(both.json()).toMatchObject({ id, enabled: true, subfolders: { selected: 4, total: 4 } });
    expect((await overview()).areas[0]!.items).toEqual([both.json()]);
  });

  it('refuses a bad subfolder name when changing an item too', async () => {
    const id = await add(docs, ['Downloads']);
    const res = await patch(app, `/api/items/${id}`, { excluded: ['..'] }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'excluded' } });
    for (const excluded of [[''], ['.'], ['a/b'], ['a\\b'], ['a\u0000b'], [7], 'Scans', null]) {
      const again = await patch(app, `/api/items/${id}`, { enabled: false, excluded }, cookie);
      expect(again.json(), JSON.stringify(excluded)).toEqual({ error: { code: 'invalid_input', field: 'excluded' } });
    }
    expect(t.items.get(id)).toMatchObject({ enabled: true, excluded: ['Downloads'] });
  });

  it.each<[string, object | undefined, string | undefined]>([
    ['no body', undefined, undefined],
    ['an empty body', {}, undefined],
    ['only other fields', { name: 'Neu' }, undefined],
    ['a switch that is text', { enabled: 'nein' }, 'enabled'],
    ['a switch that is null', { enabled: null }, 'enabled'],
    ['a switch that is a number, beside a good list', { enabled: 0, excluded: [] }, 'enabled'],
  ])('refuses %s', async (_, body, field) => {
    const id = await add(docs, ['Downloads']);
    const res = await patch(app, `/api/items/${id}`, body, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: field === undefined ? { code: 'invalid_input' } : { code: 'invalid_input', field } });
    expect(t.items.get(id)).toMatchObject({ enabled: true, excluded: ['Downloads'] });
  });

  it('answers an unknown entry with not_found', async () => {
    const res = await patch(app, '/api/items/gibt-es-nicht', { enabled: false }, cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found' } });
  });

  it('shows an entry whose folder is gone as missing', async () => {
    const id = await add(docs);
    fs.rmSync(docs, { recursive: true });
    const res = await patch(app, `/api/items/${id}`, { enabled: false }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id, enabled: false, subfolders: null, sourceMissing: true });
  });

  describe('a deselected subfolder that is not on disk', () => {
    /** `<sharesRoot>/Projekte` with the subfolders a, b and c, added with a and b deselected. */
    async function projects(): Promise<{ id: string; dir: string }> {
      const dir = path.join(t.sharesRoot, 'Projekte');
      for (const name of ['a', 'b', 'c']) fs.mkdirSync(path.join(dir, name), { recursive: true });
      return { id: await add(dir, ['a', 'b']), dir };
    }

    it('stays deselected when a change leaves it out', async () => {
      const { id, dir } = await projects();
      fs.rmSync(path.join(dir, 'b'), { recursive: true });
      // What a client sends that sees only a and c.
      const res = await patch(app, `/api/items/${id}`, { excluded: ['a'] }, cookie);
      expect(res.statusCode).toBe(200);
      expect(t.items.get(id)!.excluded).toEqual(['a', 'b']);
      expect(res.json()).toMatchObject({ subfolders: { selected: 1, total: 2 } });
      expect((await patch(app, `/api/items/${id}`, { excluded: [] }, cookie)).statusCode).toBe(200);
      expect(t.items.get(id)!.excluded).toEqual(['b']);
      // Sent and kept: stored once.
      expect((await patch(app, `/api/items/${id}`, { excluded: ['b', 'c', 'c'] }, cookie)).statusCode).toBe(200);
      expect(t.items.get(id)!.excluded).toEqual(['b', 'c']);
    });

    it('is selected again by a change without it once it is back on disk', async () => {
      const { id, dir } = await projects();
      fs.rmSync(path.join(dir, 'b'), { recursive: true });
      await patch(app, `/api/items/${id}`, { excluded: ['a'] }, cookie);
      fs.mkdirSync(path.join(dir, 'b'));
      const res = await patch(app, `/api/items/${id}`, { excluded: ['a'] }, cookie);
      expect(res.statusCode).toBe(200);
      expect(t.items.get(id)!.excluded).toEqual(['a']);
      expect(res.json()).toMatchObject({ subfolders: { selected: 2, total: 3 } });
    });

    it('keeps every stored name while the folder cannot be listed', async () => {
      const { id, dir } = await projects();
      fs.rmSync(dir, { recursive: true });
      const gone = await patch(app, `/api/items/${id}`, { excluded: [] }, cookie);
      expect(gone.statusCode).toBe(200);
      expect(gone.json()).toMatchObject({ sourceMissing: true, subfolders: null });
      expect(t.items.get(id)!.excluded).toEqual(['a', 'b']);
      expect((await patch(app, `/api/items/${id}`, { excluded: ['x'] }, cookie)).statusCode).toBe(200);
      expect(t.items.get(id)!.excluded).toEqual(['x', 'a', 'b']);
      // Back, but now a target: it may not be backed up, so it is not listed either.
      for (const name of ['a', 'b', 'c']) fs.mkdirSync(path.join(dir, name), { recursive: true });
      writeSkipMarker(dir);
      expect((await patch(app, `/api/items/${id}`, { excluded: [] }, cookie)).statusCode).toBe(200);
      expect(t.items.get(id)!.excluded).toEqual(['x', 'a', 'b']);
    });

    it('leaves the deselected names alone when only the switch changes', async () => {
      const { id, dir } = await projects();
      fs.rmSync(path.join(dir, 'b'), { recursive: true });
      expect((await patch(app, `/api/items/${id}`, { enabled: false }, cookie)).statusCode).toBe(200);
      expect(t.items.get(id)).toMatchObject({ enabled: false, excluded: ['a', 'b'] });
    });
  });

  describe('deeper folders left out (Etappe 16)', () => {
    const deep = (id: string): string[] => t.items.get(id)!.excluded.filter((one) => one.includes('/'));

    it('stores them, answers them sorted, and the overview shows them too', async () => {
      const id = await add(docs, ['Downloads']);
      const res = await patch(app, `/api/items/${id}`, { excludedPaths: ['Steuer/2020/Belege', 'Scans/alt'] }, cookie);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id, excludedPaths: ['Scans/alt', 'Steuer/2020/Belege'], subfolders: { selected: 3, total: 4 } });
      expect(t.items.get(id)!.excluded).toEqual(['Downloads', 'Steuer/2020/Belege', 'Scans/alt']);
      expect((await overview()).areas[0]!.items).toEqual([res.json()]);
    });

    it('shows an empty list for a folder without any', async () => {
      const id = await add(docs);
      expect((await patch(app, `/api/items/${id}`, { enabled: false }, cookie)).json()).toMatchObject({ excludedPaths: [] });
    });

    it('drops duplicates, one inside another, and one below a name of the first level left out by the same call', async () => {
      const id = await add(docs);
      const res = await patch(app, `/api/items/${id}`, {
        excluded: ['Scans'],
        excludedPaths: ['Steuer/2020', 'Steuer/2020/Belege', 'Steuer/2020', 'Scans/alt', 'Steueralt/x', 'Steuer/20201'],
      }, cookie);
      expect(res.statusCode).toBe(200);
      expect(res.json().excludedPaths).toEqual(['Steuer/2020', 'Steuer/20201', 'Steueralt/x']);
      expect(t.items.get(id)!.excluded).toEqual(['Scans', 'Steuer/2020', 'Steueralt/x', 'Steuer/20201']);
    });

    it('drops one below a name of the first level that stays left out', async () => {
      const id = await add(docs, ['Scans']);
      const res = await patch(app, `/api/items/${id}`, { excludedPaths: ['Scans/alt', 'Steuer/2020'] }, cookie);
      expect(res.json().excludedPaths).toEqual(['Steuer/2020']);
    });

    it('replaces the stored ones; an empty list removes them', async () => {
      const id = await add(docs);
      await patch(app, `/api/items/${id}`, { excludedPaths: ['Steuer/2020', 'Scans/alt'] }, cookie);
      expect((await patch(app, `/api/items/${id}`, { excludedPaths: ['Scans/neu'] }, cookie)).json().excludedPaths).toEqual(['Scans/neu']);
      expect((await patch(app, `/api/items/${id}`, { excludedPaths: [] }, cookie)).json().excludedPaths).toEqual([]);
      expect(t.items.get(id)!.excluded).toEqual([]);
    });

    it('keeps them when a call changes only the first level or the switch', async () => {
      const id = await add(docs, ['Downloads']);
      await patch(app, `/api/items/${id}`, { excludedPaths: ['Steuer/2020'] }, cookie);
      expect((await patch(app, `/api/items/${id}`, { excluded: ['Scans'] }, cookie)).statusCode).toBe(200);
      expect(t.items.get(id)!.excluded).toEqual(['Scans', 'Steuer/2020']);
      // Even when its first part is left out now: unchanged, as long as the call does not send them.
      expect((await patch(app, `/api/items/${id}`, { excluded: ['Steuer'] }, cookie)).statusCode).toBe(200);
      expect(deep(id)).toEqual(['Steuer/2020']);
      expect((await patch(app, `/api/items/${id}`, { enabled: false }, cookie)).statusCode).toBe(200);
      expect(deep(id)).toEqual(['Steuer/2020']);
    });

    it('keeps them while the folder cannot be listed and the first level is sent', async () => {
      const id = await add(docs);
      await patch(app, `/api/items/${id}`, { excludedPaths: ['Steuer/2020'] }, cookie);
      fs.rmSync(docs, { recursive: true });
      expect((await patch(app, `/api/items/${id}`, { excluded: [] }, cookie)).statusCode).toBe(200);
      expect(t.items.get(id)!.excluded).toEqual(['Steuer/2020']);
    });

    it('counts only the first level in the subfolders', async () => {
      const id = await add(docs, ['Downloads']);
      const res = await patch(app, `/api/items/${id}`, { excludedPaths: [`${VERTRAEGE}/alt`, 'Scans/a/b'] }, cookie);
      expect(res.json()).toMatchObject({ subfolders: { selected: 3, total: 4 } });
      expect((await get(app, `/api/items/${id}/subfolders`, cookie)).json()).toEqual([
        { name: 'Downloads', selected: false }, { name: 'Scans', selected: true },
        { name: 'Steuer', selected: true }, { name: VERTRAEGE, selected: true },
      ]);
    });

    it.each<[string, unknown]>([
      ['no list', 'Steuer/2020'],
      ['null', null],
      ['a number in it', [7]],
      ['one part only', ['Steuer']],
      ['an empty part at the end', ['Steuer/']],
      ['an empty part at the start', ['/Steuer/2020']],
      ['an empty part in the middle', ['Steuer//2020']],
      ['a dot', ['Steuer/./2020']],
      ['two dots', ['Steuer/../Scans']],
      ['a backslash', ['Steuer/2020\\a']],
      ['a NUL', ['Steuer/20\u000020']],
      ['an empty text', ['']],
      ['a text too long', [`Steuer/${'a'.repeat(4090)}`]],
      ['too many', Array.from({ length: 201 }, (_, i) => `Steuer/${i}`)],
    ])('refuses %s and stores nothing', async (_, excludedPaths) => {
      const id = await add(docs, ['Downloads']);
      await patch(app, `/api/items/${id}`, { excludedPaths: ['Scans/alt'] }, cookie);
      const before = t.items.get(id);
      const res = await patch(app, `/api/items/${id}`, { enabled: false, excluded: [], excludedPaths }, cookie);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'excludedPaths' } });
      expect(t.items.get(id)).toEqual(before);
    });

    it('takes 200 of them, each up to 4096 characters', async () => {
      const id = await add(docs);
      const many = Array.from({ length: 199 }, (_, i) => `Steuer/${i}`);
      const long = `Scans/${'a'.repeat(4090)}`;
      expect(long).toHaveLength(4096);
      const res = await patch(app, `/api/items/${id}`, { excludedPaths: [...many, long] }, cookie);
      expect(res.statusCode).toBe(200);
      expect(res.json().excludedPaths).toHaveLength(200);
    });
  });

  describe('the shrink a person expects (Etappe 16)', () => {
    const expected = (id: string): string | null => t.settings.get(`shrink-expected:${id}`);

    it('is noted when a name of the first level is newly left out', async () => {
      const id = await add(docs, ['Downloads']);
      await patch(app, `/api/items/${id}`, { excluded: ['Downloads'] }, cookie);
      await patch(app, `/api/items/${id}`, { enabled: false }, cookie);
      expect(expected(id)).toBeNull();
      await patch(app, `/api/items/${id}`, { excluded: ['Downloads', 'Scans'] }, cookie);
      expect(expected(id)).toBe('1');
    });

    it('is noted when a deeper folder is newly left out', async () => {
      const id = await add(docs);
      await patch(app, `/api/items/${id}`, { excludedPaths: ['Steuer/2020'] }, cookie);
      expect(expected(id)).toBe('1');
    });

    it('is not noted when the list only gets shorter or stays', async () => {
      const id = await add(docs, ['Downloads', 'Scans']);
      t.items.update(id, { excluded: ['Downloads', 'Scans', 'Steuer/2020'] });
      await patch(app, `/api/items/${id}`, { excluded: ['Downloads'], excludedPaths: ['Steuer/2020'] }, cookie);
      await patch(app, `/api/items/${id}`, { excludedPaths: [] }, cookie);
      expect(expected(id)).toBeNull();
    });

    it('goes with the entry', async () => {
      const id = await add(docs);
      await patch(app, `/api/items/${id}`, { excluded: ['Scans'] }, cookie);
      expect(expected(id)).toBe('1');
      expect((await del(app, `/api/items/${id}`, cookie)).statusCode).toBe(204);
      expect(expected(id)).toBeNull();
    });
  });

  // Beta, 20.12.2026: a first upload that stands at „132 MB von 8 GB" must not keep the size of the old choice.
  describe('a first upload that is under way while the subfolders change', () => {
    const AT = '2026-12-20T10:00:00.000Z';

    /** Dokumente with a pair whose first upload stands at 132 of 8000 (bytes). */
    async function begun(excluded: string[] = []): Promise<{ id: string; targetId: string }> {
      const id = await add(docs, excluded);
      const targetId = stored('Platte').id;
      t.items.update(id, { targetIds: [targetId] });
      t.pairs.ensure(id, targetId);
      t.pairs.setUpload(id, targetId, { doneBytes: 132, totalBytes: 8000, progressAt: AT, rateBytesPerSecond: 50 });
      return { id, targetId };
    }

    it('counts anew, tells the queue and the pages when the list really changes', async () => {
      const { id, targetId } = await begun();
      const told = vi.spyOn(t.queue, 'choiceChanged');
      const seen: unknown[] = [];
      t.events.on((event) => seen.push(event));
      expect((await patch(app, `/api/items/${id}`, { excluded: ['Downloads', 'Scans'] }, cookie)).statusCode).toBe(200);
      expect(t.pairs.get(id, targetId)!.upload).toMatchObject({ doneBytes: 0, totalBytes: null });
      expect(told).toHaveBeenCalledExactlyOnceWith(id);
      expect(seen).toContainEqual({ type: 'changed', what: 'overview' });
    });

    it('counts anew for a deeper folder left out too', async () => {
      const { id, targetId } = await begun();
      const told = vi.spyOn(t.queue, 'choiceChanged');
      expect((await patch(app, `/api/items/${id}`, { excludedPaths: ['Steuer/2020'] }, cookie)).statusCode).toBe(200);
      expect(t.pairs.get(id, targetId)!.upload).toMatchObject({ doneBytes: 0, totalBytes: null });
      expect(told).toHaveBeenCalledExactlyOnceWith(id);
    });

    it('keeps the count when only the switch changes or the same names come again', async () => {
      const { id, targetId } = await begun(['Downloads', 'Scans']);
      const told = vi.spyOn(t.queue, 'choiceChanged');
      expect((await patch(app, `/api/items/${id}`, { enabled: false }, cookie)).statusCode).toBe(200);
      expect((await patch(app, `/api/items/${id}`, { excluded: ['Scans', 'Downloads'] }, cookie)).statusCode).toBe(200);
      expect(t.pairs.get(id, targetId)!.upload).toMatchObject({ doneBytes: 132, totalBytes: 8000 });
      expect(told).not.toHaveBeenCalled();
    });

    it('leaves a pair alone whose first upload is complete', async () => {
      const { id, targetId } = await begun();
      t.pairs.update(id, targetId, { firstComplete: true });
      expect((await patch(app, `/api/items/${id}`, { excluded: ['Scans'] }, cookie)).statusCode).toBe(200);
      expect(t.pairs.get(id, targetId)!.upload).toMatchObject({ doneBytes: 132, totalBytes: 8000 });
    });
  });

  // Beta, 20.12.2026: the size of the last backup is no estimate for the next one once the subfolders changed.
  describe('the size of a folder whose subfolders changed', () => {
    const mark = (id: string): string | null => t.settings.get(`size-outdated:${id}`);
    const shown = async (id: string): Promise<number | null | undefined> =>
      ((await overview()).areas[0]!.items as { id: string; sizeBytes?: number | null }[]).find((item) => item.id === id)?.sizeBytes;

    it('is not told any more, in the answer and in the overview, until a backup measures it again', async () => {
      const id = await add(docs);
      t.items.setSourceState(id, { lastSizeBytes: 8000, holdBytes: null });
      expect(await shown(id)).toBe(8000);
      const res = await patch(app, `/api/items/${id}`, { excluded: ['Downloads', 'Scans'] }, cookie);
      expect(res.json()).toMatchObject({ id, sizeBytes: null });
      expect(await shown(id)).toBeNull();
      expect(mark(id)).toBe('1');
      // What is stored stays: the guard against a shrunken backup compares with it.
      expect(t.items.sourceState(id).lastSizeBytes).toBe(8000);
    });

    it('is not told any more when more is ticked again either', async () => {
      const id = await add(docs, ['Downloads', 'Scans']);
      t.items.setSourceState(id, { lastSizeBytes: 1000, holdBytes: null });
      expect((await patch(app, `/api/items/${id}`, { excluded: [] }, cookie)).json()).toMatchObject({ sizeBytes: null });
    });

    it('stays when only the switch changes or the same names come again', async () => {
      const id = await add(docs, ['Downloads', 'Scans']);
      t.items.setSourceState(id, { lastSizeBytes: 8000, holdBytes: null });
      await patch(app, `/api/items/${id}`, { enabled: false }, cookie);
      const res = await patch(app, `/api/items/${id}`, { excluded: ['Scans', 'Downloads'] }, cookie);
      expect(res.json()).toMatchObject({ sizeBytes: 8000 });
      expect(mark(id)).toBeNull();
    });

    it('goes with the entry', async () => {
      const id = await add(docs);
      await patch(app, `/api/items/${id}`, { excluded: ['Scans'] }, cookie);
      expect(mark(id)).toBe('1');
      expect((await del(app, `/api/items/${id}`, cookie)).statusCode).toBe(204);
      expect(mark(id)).toBeNull();
    });
  });

  it('changes and removes entries while a backup runs', async () => {
    const id = await add(docs);
    const other = await add(path.join(docs, 'Steuer'));
    t.events.emit({ type: 'run', run: running });
    expect((await patch(app, `/api/items/${id}`, { enabled: false }, cookie)).statusCode).toBe(200);
    expect((await del(app, `/api/items/${other}`, cookie)).statusCode).toBe(204);
    expect(t.items.list().map((item) => [item.id, item.enabled])).toEqual([[id, false]]);
  });
});

describe('removing an entry', () => {
  it('removes an item', async () => {
    const id = await add(docs, ['Downloads']);
    const kept = await add(path.join(docs, 'Steuer'));
    legacySetState(t.items, id, { lastResult: 'ok', lastSuccessAt: '2026-12-01T03:00:00.000Z', lastSizeBytes: 1000 });
    const res = await del(app, `/api/items/${id}`, cookie);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect((await overview()).areas[0]!.items.map((item) => item.id)).toEqual([kept]);
    expect(legacyState(t.items, id)).toMatchObject({ lastResult: null, lastSuccessAt: null, lastSizeBytes: null });
    // The folder itself stays as it is.
    expect(fs.readdirSync(docs).sort()).toEqual(['Downloads', 'Scans', 'Steuer', VERTRAEGE, 'liesmich.txt'].sort());
    const again = await del(app, `/api/items/${id}`, cookie);
    expect(again.statusCode).toBe(404);
    expect(again.json()).toEqual({ error: { code: 'not_found' } });
  });
});

describe('removing an entry with its backups', () => {
  type Client = NonNullable<TestAppOptions['resticClient']>;
  interface FakeClient {
    forgetAll: Mock<Client['forgetAll']>; unlock: Mock<Client['unlock']>;
    prune: Mock<Client['prune']>; usedBytes: Mock<Client['usedBytes']>; snapshots: Mock<Client['snapshots']>;
    // Not called by these routes; the app's client also deletes single states.
    listStates: Mock<Client['listStates']>; forgetStates: Mock<Client['forgetStates']>;
  }
  const REACHABLE = { reachable: true, freeBytes: null, totalBytes: null };

  /** The folders Dokumente (a) and Fotos (b), each with a file. */
  let a: Item;
  let b: Item;

  /** Starts the app afresh with these options, signed in, with the two folders. */
  async function reopen(options: TestAppOptions = {}): Promise<void> {
    await t.close();
    t = makeApp(options);
    app = t.app;
    cookie = await signedIn(app);
    const folder = (name: string): Item => {
      const dir = path.join(t.sharesRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'liesmich.txt'), name);
      return t.items.addFolder(dir, []);
    };
    a = folder('Dokumente');
    b = folder('Fotos');
  }

  /** A client whose calls do nothing unless the test says otherwise; the target check answers reachable. */
  async function withClient(patch: Partial<FakeClient> = {}, options: TestAppOptions = {}): Promise<FakeClient> {
    const client: FakeClient = {
      forgetAll: vi.fn<Client['forgetAll']>(async () => ({ removed: 2, kept: 0 })),
      unlock: vi.fn<Client['unlock']>(async () => {}),
      prune: vi.fn<Client['prune']>(async () => ({ freedBytes: 0 })),
      usedBytes: vi.fn<Client['usedBytes']>(async () => 0),
      snapshots: vi.fn<Client['snapshots']>(async () => []),
      listStates: vi.fn<Client['listStates']>(async () => []),
      forgetStates: vi.fn<Client['forgetStates']>(async () => {
        throw new Error('forgetStates is not called here');
      }),
      ...patch,
    };
    await reopen({ ...options, resticClient: client });
    const local = stored('Lokale Platte');
    t.areas.setTargets('folders', [local.id]);
    // A backup of both folders was tried there: each has its pair row.
    for (const item of [a, b]) t.pairs.ensure(item.id, local.id);
    vi.spyOn(t.targetService, 'check').mockResolvedValue(REACHABLE);
    return client;
  }

  /** A target over the internet in the database only. */
  function storedBox(name = 'Storage Box'): Target {
    return t.targets.add({
      name, kind: 'storagebox', repoId: name.toLowerCase().padEnd(64, '0'),
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
    });
  }

  const remove = (id: string, body: object) => post(app, `/api/items/${id}/remove`, body, cookie);

  /**
   * Waits until `signal` aborts, then, after `afterMs` (restic taking a moment to end), throws what the real client
   * throws for it: `timed_out` with the limit when the reason was a limit, `cancelled` otherwise. The reason is read
   * at the moment of the abort.
   */
  async function endedBy(command: string, signal: AbortSignal, afterMs = 0): Promise<never> {
    const reason = await new Promise<unknown>((resolve) => {
      signal.addEventListener('abort', () => resolve(signal.reason), { once: true });
    });
    if (afterMs > 0) await new Promise((resolve) => setTimeout(resolve, afterMs));
    throw reason instanceof TimeLimitError
      ? new ResticError(command, 'timed_out', null, '', reason.limitMs)
      : new ResticError(command, 'cancelled', null, '');
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('with the real backup program', () => {
    let client: ResticClient;
    let repo: RepoAccess;

    beforeEach(async () => {
      await reopen({ restic: true });
      expect((await post(app, '/api/setup/backup-password', { password: 'mein-backup-passwort' }, cookie)).statusCode).toBe(201);
      const location = path.join(t.dataRoot, 'disk1', 'backup');
      fs.mkdirSync(location, { recursive: true });
      const added = await post(app, '/api/targets', { name: 'Lokale Platte', location }, cookie);
      expect(added.statusCode).toBe(201);
      t.areas.setTargets('folders', [added.json().id]);
      t.queue.enqueue('manual', { kind: 'all' });
      await t.queue.idle();
      client = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(t.configDir, 'cache'), log: () => {} });
      repo = t.targetService.access(t.targets.get(added.json().id)!);
    }, 120_000);

    it('deletes the states of the entry from the target, then removes the entry', { timeout: 120_000 }, async () => {
      const res = await post(t.app, `/api/items/${a.id}/remove`, { backups: 'delete', name: 'Dokumente' }, cookie);
      expect(res.statusCode).toBe(200); expect(res.json()).toEqual({ removedStates: 1 });
      expect(t.items.get(a.id)).toBeNull();
      expect(await client.snapshots(repo, ['kind-folder', `item-${a.id}`])).toEqual([]);
      expect(await client.snapshots(repo, ['kind-folder', `item-${b.id}`])).toHaveLength(1);
      const [record] = t.runs.list(1);
      expect(t.runs.get(record!.id)).toMatchObject({ kind: 'delete', trigger: 'manual', result: 'ok',
        steps: [{ itemName: 'Dokumente', level: 'info', code: 'states_deleted', data: { count: 1 } }] });
    });

    it('keeps the entry and its states when the target folder was renamed', { timeout: 120_000 }, async () => {
      fs.renameSync(repo.location, `${repo.location}-alt`);
      const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'target_unreachable', targetName: 'Lokale Platte' } });
      expect(t.items.get(a.id)).not.toBeNull();
      const [record] = t.runs.list(1);
      expect(t.runs.get(record!.id)).toMatchObject({ kind: 'delete', scope: { kind: 'item', itemId: a.id }, result: 'error',
        steps: [{ itemName: 'Dokumente', level: 'error', code: 'target_unreachable', data: { targetName: 'Lokale Platte', targetKind: 'local' } }] });
      fs.renameSync(`${repo.location}-alt`, repo.location);
      expect(await client.snapshots(repo, ['kind-folder', `item-${a.id}`])).toHaveLength(1);
    });
  });

  it.each<[string, object, string]>([
    ['the name in other case', { backups: 'delete', name: 'dokumente' }, 'name'],
    ['the name with a space before it', { backups: 'delete', name: ' Dokumente' }, 'name'],
    ['no name', { backups: 'delete' }, 'name'],
    ['a name that is no text', { backups: 'delete', name: ['Dokumente'] }, 'name'],
    ['the choice to keep the backups', { backups: 'keep', name: 'Dokumente' }, 'backups'],
    ['no choice', { name: 'Dokumente' }, 'backups'],
  ])('refuses %s and keeps the entry', async (_, body, field) => {
    const client = await withClient();
    const res = await remove(a.id, body);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field } });
    expect(t.items.get(a.id)).not.toBeNull();
    expect(client.forgetAll).not.toHaveBeenCalled();
    expect(t.runs.list(10)).toEqual([]);
  });

  it('takes the name composed or decomposed, whichever way it is stored', async () => {
    const client = await withClient();
    const decomposed = 'Vertra\u0308ge';
    const composed = 'Vertr\u00e4ge';
    const dir = path.join(t.sharesRoot, decomposed);
    fs.mkdirSync(dir);
    const stored = t.items.addFolder(dir, []);
    const local = t.areas.get('folders').targetIds[0]!;
    t.pairs.ensure(stored.id, local);
    expect(stored.name).toBe(decomposed);
    const res = await remove(stored.id, { backups: 'delete', name: composed });
    expect(res.statusCode).toBe(200);
    expect(t.items.get(stored.id)).toBeNull();
    expect(client.forgetAll.mock.calls[0]![1]).toEqual(['kind-folder', `item-${stored.id}`]);

    const other = path.join(t.sharesRoot, 'Kl\u00e4rung');
    fs.mkdirSync(other);
    const plain = t.items.addFolder(other, []);
    t.pairs.ensure(plain.id, local);
    expect(plain.name).toBe('Kl\u00e4rung');
    expect((await remove(plain.id, { backups: 'delete', name: 'Kla\u0308rung' })).statusCode).toBe(200);
    expect(t.items.get(plain.id)).toBeNull();
  });

  it('counts an entry that another tab removed meanwhile as removed, and records what was deleted', async () => {
    await withClient({
      forgetAll: vi.fn<Client['forgetAll']>(async () => {
        // What a second tab does, keeping the backups, while the states go.
        expect((await del(app, `/api/items/${a.id}`, cookie)).statusCode).toBe(204);
        return { removed: 2, kept: 0 };
      }),
    });
    const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removedStates: 2 });
    expect(t.items.get(a.id)).toBeNull();
    expect(t.lines).toEqual([]);
    expect(t.runs.get(t.runs.list(1)[0]!.id)).toMatchObject({ kind: 'delete', result: 'ok',
      steps: [{ itemName: 'Dokumente', level: 'info', code: 'states_deleted', data: { count: 2 } }] });
  });

  describe('the number of states the target should hold', () => {
    const target = () => t.targets.get(t.areas.get('folders').targetIds[0]!)!;

    it('goes down by what the deletion removed', async () => {
      await withClient({ forgetAll: vi.fn<Client['forgetAll']>(async () => ({ removed: 4, kept: 0 })) });
      t.targets.setExpectedStates(target().id, 10);
      expect((await remove(a.id, { backups: 'delete', name: 'Dokumente' })).json()).toEqual({ removedStates: 4 });
      expect(target().expectedStates).toBe(6);
    });

    it('stays unknown while it is not known', async () => {
      await withClient({ forgetAll: vi.fn<Client['forgetAll']>(async () => ({ removed: 4, kept: 0 })) });
      expect((await remove(a.id, { backups: 'delete', name: 'Dokumente' })).statusCode).toBe(200);
      expect(target().expectedStates).toBeNull();
    });

    it('goes down also when the deletion reported its number only after the time was up', async () => {
      const started = Promise.withResolvers<void>();
      await withClient({
        forgetAll: vi.fn<Client['forgetAll']>(async (_repo, _tags, signal) => {
          started.resolve();
          await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
          return { removed: 3, kept: 0 };
        }),
      });
      t.targets.setExpectedStates(target().id, 10);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const pending = remove(a.id, { backups: 'delete', name: 'Dokumente' });
      await started.promise;
      await vi.advanceTimersByTimeAsync(120_000);
      expect((await pending).statusCode).toBe(500);
      vi.useRealTimers();
      await t.queue.idle();
      expect(t.items.get(a.id)).not.toBeNull();
      expect(target().expectedStates).toBe(7);
    });

    it('stays as it is when the deletion failed', async () => {
      await withClient({
        forgetAll: vi.fn<Client['forgetAll']>(async () => {
          throw new ResticError('forget', 'locked', 1, 'repository is already locked by PID 7');
        }),
      });
      t.targets.setExpectedStates(target().id, 10);
      expect((await remove(a.id, { backups: 'delete', name: 'Dokumente' })).statusCode).toBe(500);
      expect(target().expectedStates).toBe(10);
    });
  });

  it('answers an unknown entry with not_found before it looks at the body', async () => {
    await withClient();
    const res = await remove('gibt-es-nicht', { backups: 'keep' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found' } });
  });

  it('refuses while a run works or waits, and records nothing', async () => {
    const client = await withClient();
    let release!: () => void;
    vi.spyOn(t.targetService, 'check').mockReturnValueOnce(new Promise((resolve) => {
      release = () => resolve(REACHABLE);
    }));
    const working = t.queue.enqueue('manual', { kind: 'all' });
    const waiting = t.queue.enqueue('manual', { kind: 'item', itemId: b.id });
    const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'busy' } });
    expect(t.runs.list(10).map((run) => run.id).sort()).toEqual([working, waiting].sort());
    expect(client.forgetAll).not.toHaveBeenCalled();
    release();
    await t.queue.idle();
    expect(t.items.get(a.id)).not.toBeNull();
  });

  it('removes a folder without pair rows at once, deleting nothing and recording nothing', async () => {
    const client = await withClient();
    t.pairs.remove(a.id, t.areas.get('folders').targetIds[0]!);
    const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removedStates: 0 });
    expect(t.items.get(a.id)).toBeNull();
    expect(t.targetService.check).not.toHaveBeenCalled();
    expect(client.unlock).not.toHaveBeenCalled();
    expect(client.forgetAll).not.toHaveBeenCalled();
    expect(t.runs.list(10)).toEqual([]);
  });

  it('finds a state stored before a hard stop', async () => {
    const client = await withClient();
    const local = t.areas.get('folders').targetIds[0]!;
    // What a first try that a hard end cut off leaves: the row, made before restic started, without a success.
    expect(t.pairs.get(a.id, local)).toMatchObject({ lastSuccessAt: null, lastResult: null, firstComplete: false });
    const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
    expect(res.json()).toEqual({ removedStates: 2 });
    expect(client.forgetAll).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ location: path.join(t.dataRoot, 'disk1', 'Lokale Platte') }), ['kind-folder', `item-${a.id}`],
      expect.any(AbortSignal),
    );
    expect(t.pairs.get(a.id, local)).toBeNull();
    expect(t.items.get(a.id)).toBeNull();
  });

  describe('in several targets', () => {
    let local: Target;
    let box: Target;
    /** The box's access as the target service gives it for a target over rclone. */
    const BOX = 'rclone:ziel:unraid-backup';

    /** Dokumente ticks the local disk and the box, with a pair row in each. */
    async function withTwo(patch: Partial<FakeClient> = {}, options: TestAppOptions = {}): Promise<FakeClient> {
      const client = await withClient(patch, options);
      local = t.targets.get(t.areas.get('folders').targetIds[0]!)!;
      box = storedBox();
      t.items.update(a.id, { targetIds: [local.id, box.id] });
      t.pairs.ensure(a.id, box.id);
      const access = t.targetService.access.bind(t.targetService);
      vi.spyOn(t.targetService, 'access').mockImplementation((where) =>
        (where.kind === 'storagebox' ? { location: BOX, passwordFile: access(where).passwordFile } : access(where)));
      return client;
    }

    /**
     * What a run calls instead of restic: a backup to the local disk ends well, one to the box (a first upload) holds
     * until its signal aborts, or, `deaf`, until `release()`.
     */
    function uploadingRestic(deaf = false) {
      const releases: (() => void)[] = [];
      const fake = {
        boxCalls: 0,
        /** The signal of the latest backup to the box. */
        boxSignal: null as AbortSignal | null,
        release: () => {
          for (const release of releases.splice(0)) release();
        },
        restic: {
          backup: vi.fn<ResticClient['backup']>(async (repo, _request, _onProgress, signal) => {
            if (repo.location !== BOX) return { snapshotId: 's', newBytes: 1, totalBytes: 1, files: 1, durationSeconds: 1, unreadable: [], complete: true };
            fake.boxCalls += 1;
            fake.boxSignal = signal ?? null;
            await new Promise<void>((resolve, reject) => {
              releases.push(resolve);
              if (!deaf) signal?.addEventListener('abort', () => reject(new ResticError('backup', 'cancelled', null, '')), { once: true });
            });
            return { snapshotId: 's', newBytes: 1, totalBytes: 1, files: 1, durationSeconds: 1, unreadable: [], complete: true };
          }),
          unlock: vi.fn<ResticClient['unlock']>(async () => {}),
          usedBytes: vi.fn<ResticClient['usedBytes']>(async () => 0),
          forget: vi.fn<ResticClient['forget']>(async () => ({ removed: 0, kept: 1 })),
          prune: vi.fn<ResticClient['prune']>(async () => ({ freedBytes: 0 })),
          snapshots: vi.fn<ResticClient['snapshots']>(async () => []),
        },
      };
      return fake;
    }

    it('closes the gate of every target of the folder for its deletion, read when the work begins (Q5)', async () => {
      await withTwo();
      const original = t.queue.exclusive.bind(t.queue);
      let atCall: readonly string[] = [];
      let atBegin: readonly string[] = [];
      let third = '';
      const exclusive = vi.spyOn(t.queue, 'exclusive').mockImplementation((work, options) => {
        const ids = options?.targetIds;
        if (typeof ids !== 'function') throw new Error('targetIds is no function');
        atCall = ids();
        // A pair row made while the work waits for room (an upload making room, say).
        third = storedBox('Zweite Box').id;
        t.pairs.ensure(a.id, third);
        return original(work, { ...options, targetIds: () => (atBegin = ids()) });
      });
      const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
      expect(res.statusCode).toBe(200);
      expect(exclusive).toHaveBeenCalledTimes(1);
      expect([...atCall].sort()).toEqual([local.id, box.id].sort());
      expect([...atBegin].sort()).toEqual([local.id, box.id, third].sort());
    });

    it('deletes the backups of the folder that uploads after it made room', async () => {
      const runs = uploadingRestic();
      const client = await withTwo({}, { runRestic: runs.restic });
      const uploading = t.queue.enqueue('manual', { kind: 'item', itemId: a.id });
      await vi.waitFor(() => expect(runs.boxCalls).toBe(1));
      const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ removedStates: 4 });
      expect(client.forgetAll.mock.calls.map(([repo]) => repo.location)).toEqual([local.location, BOX]);
      expect(t.runs.get(uploading)).toMatchObject({ result: 'ok' });
      expect(t.runs.get(uploading)!.steps.map((s) => s.code)).toContain('upload_paused');
      expect(t.pairs.ofItem(a.id)).toEqual([]);
      expect(t.items.get(a.id)).toBeNull();
      // The upload it made room for has nothing left to go on with: no further backup, no row in the log.
      await t.queue.idle();
      expect(runs.boxCalls).toBe(1);
      expect(t.runs.list(10).filter((run) => run.scope.kind === 'uploads')).toEqual([]);
    });

    it('answers upload_yielding when the upload does not make room in time', async () => {
      const runs = uploadingRestic(true);
      const client = await withTwo({}, { runRestic: runs.restic });
      t.queue.enqueue('manual', { kind: 'item', itemId: a.id });
      await vi.waitFor(() => expect(runs.boxCalls).toBe(1));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const pending = remove(a.id, { backups: 'delete', name: 'Dokumente' });
      // The request reaches the queue: the upload is asked for room. setImmediate is not faked.
      while (runs.boxSignal?.aborted !== true) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(client.forgetAll).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const res = await pending;
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'upload_yielding' } });
      vi.useRealTimers();
      // restic ends late: the deletion never runs.
      runs.release();
      await t.queue.idle();
      expect(client.forgetAll).not.toHaveBeenCalled();
      expect(t.items.get(a.id)).not.toBeNull();
      expect(t.runs.list(10).filter((run) => run.kind === 'delete')).toEqual([]);
    });

    it('deletes nothing while a target of the folder is not reachable, and names it', async () => {
      const client = await withTwo();
      vi.mocked(t.targetService.check).mockImplementation(async (id) =>
        (id === box.id ? { reachable: false, freeBytes: null, totalBytes: null } : REACHABLE));
      const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'target_unreachable', targetName: 'Storage Box' } });
      expect(client.unlock).not.toHaveBeenCalled();
      expect(client.forgetAll).not.toHaveBeenCalled();
      expect(t.items.get(a.id)).not.toBeNull();
      expect(t.pairs.ofItem(a.id).map((pair) => pair.targetId)).toEqual([local.id, box.id]);
      expect(t.runs.get(t.runs.list(1)[0]!.id)).toMatchObject({ kind: 'delete', result: 'error', steps: [{
        itemName: 'Dokumente', level: 'error', code: 'target_unreachable', data: { targetName: 'Storage Box', targetKind: 'storagebox' },
      }] });
    });

    // B1 C1: another server writes into a taken-over target under the same entry ids and host; a forget by the tags would
    // take its states too. No existing answer says truthfully that the backups there stay for good (each asks for a
    // retry that deletes the rest), so the whole removal is refused before anything is deleted, as for a target not
    // reachable.
    it('deletes nothing, in no target, while a target of the folder is taken over by another server, and names it', async () => {
      const client = await withTwo();
      t.targets.takenOver(box.id, '2026-12-09T02:00:00.000Z', 'andere-installation');
      const exclusive = vi.spyOn(t.queue, 'exclusive');
      const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'target_taken_over', targetName: 'Storage Box' } });
      // Nothing is called at either target: no check, no unlock, no forget; every state stays, the other server's too.
      expect(exclusive).not.toHaveBeenCalled();
      expect(t.targetService.check).not.toHaveBeenCalled();
      expect(client.unlock).not.toHaveBeenCalled();
      expect(client.forgetAll).not.toHaveBeenCalled();
      expect(t.items.get(a.id)).not.toBeNull();
      expect(t.pairs.ofItem(a.id).map((pair) => pair.targetId).sort()).toEqual([local.id, box.id].sort());
      expect(t.runs.list(10)).toEqual([]);
    });

    it('deletes nothing when a target of the folder was taken over while the work waited for room', async () => {
      const client = await withTwo();
      const original = t.queue.exclusive.bind(t.queue);
      // The run that made room found the box taken over when it saved the settings there, before the work began.
      vi.spyOn(t.queue, 'exclusive').mockImplementation((work, options) => {
        t.targets.takenOver(box.id, '2026-12-09T02:00:00.000Z', 'andere-installation');
        return original(work, options);
      });
      const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'target_taken_over', targetName: 'Storage Box' } });
      expect(client.unlock).not.toHaveBeenCalled();
      expect(client.forgetAll).not.toHaveBeenCalled();
      expect(t.items.get(a.id)).not.toBeNull();
      expect(t.pairs.ofItem(a.id)).toHaveLength(2);
      expect(t.runs.list(10)).toEqual([]);
    });

    it('answers check_yielding when a check that makes room does not end in time', async () => {
      const client = await withTwo();
      vi.spyOn(t.queue, 'exclusive').mockImplementation(() => Promise.reject(new YieldTimeoutError('check')));
      const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'check_yielding' } });
      expect(client.forgetAll).not.toHaveBeenCalled();
      expect(t.items.get(a.id)).not.toBeNull();
    });

    it('deletes in every target with a pair row, former ones too', async () => {
      const client = await withTwo();
      // A former target: the folder no longer ticks it, but states of it lie there.
      const former = stored('Alte Platte');
      t.pairs.ensure(a.id, former.id);
      for (const where of [local, box, former]) t.targets.setExpectedStates(where.id, 10);
      const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ removedStates: 6 });
      // The house first, then by age; each with exactly the two tags of the folder.
      expect(client.forgetAll.mock.calls.map(([repo, tags]) => [repo.location, tags])).toEqual([
        [local.location, ['kind-folder', `item-${a.id}`]],
        [former.location, ['kind-folder', `item-${a.id}`]],
        [BOX, ['kind-folder', `item-${a.id}`]],
      ]);
      expect(t.runs.get(t.runs.list(1)[0]!.id)).toMatchObject({ kind: 'delete', result: 'ok', steps: [
        { itemName: 'Dokumente', level: 'info', code: 'states_deleted', data: { count: 2, targetName: 'Lokale Platte' } },
        { itemName: 'Dokumente', level: 'info', code: 'states_deleted', data: { count: 2, targetName: 'Alte Platte' } },
        { itemName: 'Dokumente', level: 'info', code: 'states_deleted', data: { count: 2, targetName: 'Storage Box' } },
      ] });
      expect(t.pairs.ofItem(a.id)).toEqual([]);
      expect(t.items.get(a.id)).toBeNull();
      // Each target holds that many fewer, and only it; Fotos keeps its row.
      for (const where of [local, box, former]) expect(t.targets.get(where.id)!.expectedStates).toBe(8);
      expect(t.pairs.ofItem(b.id).map((pair) => pair.targetId)).toEqual([local.id]);
    });

    it('keeps the folder and names where it deleted when one target fails midway', async () => {
      const client = await withTwo();
      client.forgetAll.mockImplementation(async (repo) => {
        if (repo.location === BOX) throw new ResticError('forget', 'other', 1, 'Fatal: unable to open repository at rclone:ziel');
        return { removed: 2, kept: 0 };
      });
      const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'backups_partly_deleted', deletedIn: ['Lokale Platte'], notDeletedIn: ['Storage Box'] } });
      expect(t.items.get(a.id)).not.toBeNull();
      expect(t.pairs.ofItem(a.id).map((pair) => pair.targetId)).toEqual([box.id]);
      // restic's words about a target over the internet can quote its address: neither the step nor the log has them.
      expect(t.runs.get(t.runs.list(1)[0]!.id)).toMatchObject({ result: 'error', steps: [
        { code: 'states_deleted', data: { count: 2, targetName: 'Lokale Platte' } },
        { code: 'delete_failed', level: 'error', data: { reason: 'other', targetName: 'Storage Box' }, detail: null },
      ] });
      expect(t.lines.join('\n')).not.toContain('rclone:ziel');

      // A second try deletes the rest.
      client.forgetAll.mockClear();
      client.forgetAll.mockResolvedValue({ removed: 3, kept: 0 });
      const again = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
      expect(again.json()).toEqual({ removedStates: 3 });
      expect(client.forgetAll.mock.calls.map(([repo]) => repo.location)).toEqual([BOX]);
      expect(t.items.get(a.id)).toBeNull();
    });

    it('gives each target its own limit, and names the one that ran out of time', async () => {
      const started = Promise.withResolvers<void>();
      const client = await withTwo({
        forgetAll: vi.fn<Client['forgetAll']>(async (repo, _tags, signal) => {
          if (repo.location !== BOX) return { removed: 2, kept: 0 };
          started.resolve();
          return endedBy('forget', signal!);
        }),
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let answered = false;
      const pending = remove(a.id, { backups: 'delete', name: 'Dokumente' }).then((res) => {
        answered = true;
        return res;
      });
      await started.promise;
      // The box has a limit of its own, longer than the one of the local disk.
      await vi.advanceTimersByTimeAsync(LIMITS.of('forgetAll', 'storagebox') - 1);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const res = await pending;
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'backups_partly_deleted', deletedIn: ['Lokale Platte'], notDeletedIn: ['Storage Box'] } });
      vi.useRealTimers();
      await t.queue.idle();
      expect(t.runs.get(t.runs.list(1)[0]!.id)).toMatchObject({ result: 'error', steps: [
        { code: 'states_deleted', data: { targetName: 'Lokale Platte' } },
        { code: 'delete_timed_out', level: 'error', data: { targetName: 'Storage Box', limitSeconds: 300 } },
      ] });
      expect(client.forgetAll).toHaveBeenCalledTimes(2);
      expect(t.items.get(a.id)).not.toBeNull();
    });
  });

  it('keeps the entry when the states cannot be deleted, and logs the kind of the failure', async () => {
    await withClient({
      forgetAll: vi.fn<Client['forgetAll']>(async () => {
        throw new ResticError('forget', 'locked', 1, 'repository is already locked by PID 7');
      }),
    });
    const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'backups_not_deleted' } });
    expect(t.items.get(a.id)).not.toBeNull();
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toContain('locked');
    const [record] = t.runs.list(1);
    expect(t.runs.get(record!.id)).toMatchObject({ kind: 'delete', result: 'error', steps: [{
      itemName: 'Dokumente', level: 'error', code: 'delete_failed', data: { reason: 'locked' },
      detail: 'repository is already locked by PID 7',
    }] });
  });

  it('keeps the entry when the unlock fails', async () => {
    const client = await withClient({
      unlock: vi.fn<Client['unlock']>(async () => {
        throw new ResticError('unlock', 'wrong_password', 12, 'wrong password');
      }),
    });
    const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
    expect(res.json()).toEqual({ error: { code: 'backups_not_deleted' } });
    expect(client.forgetAll).not.toHaveBeenCalled();
    expect(t.items.get(a.id)).not.toBeNull();
    expect(t.runs.get(t.runs.list(1)[0]!.id)!.steps).toMatchObject([{ code: 'delete_failed', data: { reason: 'wrong_password' } }]);
  });

  it('deletes with exactly the tags of the stored entry, and removes every lock only while one may be left', async () => {
    const client = await withClient();
    const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
    expect(res.json()).toEqual({ removedStates: 2 });
    expect(client.forgetAll).toHaveBeenCalledTimes(1);
    const [repo, tags, signal] = client.forgetAll.mock.calls[0]!;
    expect(repo).toMatchObject({ location: path.join(t.dataRoot, 'disk1', 'Lokale Platte') });
    expect(tags).toEqual(['kind-folder', `item-${a.id}`]);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(client.unlock.mock.calls[0]![1]).toEqual({ all: false, signal });

    t.settings.set(LOCKS_SUSPECT_SETTING, new Date(Date.now() + 10 * 60_000).toISOString());
    expect((await remove(b.id, { backups: 'delete', name: 'Fotos' })).json()).toEqual({ removedStates: 2 });
    const [, , second] = client.forgetAll.mock.calls[1]!;
    expect(client.forgetAll.mock.calls[1]![1]).toEqual(['kind-folder', `item-${b.id}`]);
    expect(client.unlock.mock.calls[1]![1]).toEqual({ all: true, signal: second });
    expect(t.items.list()).toEqual([]);
  });

  it('gives up after two minutes and frees the queue only when restic has ended', async () => {
    const started = Promise.withResolvers<void>();
    await withClient({
      forgetAll: vi.fn<Client['forgetAll']>(async (_repo, _tags, signal) => {
        started.resolve();
        // As the client does: restic gets 10 seconds to end after the abort.
        return endedBy('forget', signal!, 10_000);
      }),
    });
    t.targets.setExpectedStates(t.areas.get('folders').targetIds[0]!, 10);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answered = false;
    const pending = remove(a.id, { backups: 'delete', name: 'Dokumente' }).then((res) => {
      answered = true;
      return res;
    });
    await started.promise;
    const queued = t.queue.enqueue('manual', { kind: 'all' });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'backups_not_deleted' } });
    expect(t.runs.get(queued)!.startedAt).toBeNull();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(t.runs.get(queued)!.startedAt).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.runs.get(queued)!.startedAt).not.toBeNull();
    vi.useRealTimers();
    await t.queue.idle();
    const record = t.runs.list(10).find((run) => run.kind === 'delete')!;
    expect(t.runs.get(record.id)).toMatchObject({ result: 'error', steps: [{
      itemName: 'Dokumente', level: 'error', code: 'delete_timed_out', data: { targetName: 'Lokale Platte', limitSeconds: 120 },
    }] });
    expect(t.items.get(a.id)).not.toBeNull();
    // One line, and no count claimed: states may be gone already, the call reported none.
    expect(t.lines).toEqual(['Zeitgrenze: Backups löschen nach 120 s abgebrochen']);
    expect(t.targets.get(t.areas.get('folders').targetIds[0]!)!.expectedStates).toBe(10);
  });

  it('gives up when the unlock does not end in time, and deletes nothing', async () => {
    const started = Promise.withResolvers<void>();
    const client = await withClient({
      unlock: vi.fn<Client['unlock']>(async (_repo, opts) => {
        started.resolve();
        return endedBy('unlock', opts!.signal!);
      }),
    });
    t.targets.setExpectedStates(t.areas.get('folders').targetIds[0]!, 10);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = remove(a.id, { backups: 'delete', name: 'Dokumente' });
    await started.promise;
    await vi.advanceTimersByTimeAsync(120_000);
    const res = await pending;
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'backups_not_deleted' } });
    vi.useRealTimers();
    await t.queue.idle();
    expect(t.runs.get(t.runs.list(1)[0]!.id)).toMatchObject({ kind: 'delete', result: 'error',
      steps: [{ itemName: 'Dokumente', level: 'error', code: 'delete_timed_out' }] });
    expect(t.lines).toEqual(['Zeitgrenze: Backups löschen nach 120 s abgebrochen']);
    expect(client.forgetAll).not.toHaveBeenCalled();
    expect(t.items.get(a.id)).not.toBeNull();
    expect(t.targets.get(t.areas.get('folders').targetIds[0]!)!.expectedStates).toBe(10);
  });

  it('records a forget that succeeds only after the time limit as done, and keeps the entry', async () => {
    const started = Promise.withResolvers<void>();
    await withClient({
      forgetAll: vi.fn<Client['forgetAll']>(async (_repo, _tags, signal) => {
        started.resolve();
        await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
        // restic had finished all the same before it saw the abort.
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        return { removed: 3, kept: 0 };
      }),
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = remove(a.id, { backups: 'delete', name: 'Dokumente' });
    await started.promise;
    const queued = t.queue.enqueue('manual', { kind: 'all' });
    await vi.advanceTimersByTimeAsync(120_000);
    const res = await pending;
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'backups_not_deleted' } });
    const record = t.runs.list(10).find((run) => run.kind === 'delete')!;
    expect(t.runs.get(record.id)!.result).toBeNull();
    expect(t.runs.get(queued)!.startedAt).toBeNull();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(t.runs.get(queued)!.startedAt).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.runs.get(queued)!.startedAt).not.toBeNull();
    vi.useRealTimers();
    await t.queue.idle();
    expect(t.runs.get(record.id)).toMatchObject({ result: 'ok',
      steps: [{ itemName: 'Dokumente', level: 'info', code: 'states_deleted', data: { count: 3 } }] });
    expect(t.items.get(a.id)).not.toBeNull();
  });

  it('records a deletion that a stop of the app cuts off as interrupted, and keeps the entry', async () => {
    const client = await withClient({
      forgetAll: vi.fn<Client['forgetAll']>(async (_repo, _tags, signal) => endedBy('forget', signal!)),
    });
    const pending = remove(a.id, { backups: 'delete', name: 'Dokumente' });
    await vi.waitFor(() => expect(client.forgetAll).toHaveBeenCalledTimes(1));
    await t.queue.stop();
    const res = await pending;
    expect(res.json()).toEqual({ error: { code: 'backups_not_deleted' } });
    expect(t.items.get(a.id)).not.toBeNull();
    expect(t.runs.get(t.runs.list(1)[0]!.id)).toMatchObject({ result: 'interrupted',
      steps: [{ itemName: 'Dokumente', level: 'warning', code: 'interrupted' }] });
  });

  it('answers target_timed_out when the check runs out of time and keeps the folder', async () => {
    const client = await withClient();
    vi.spyOn(t.targetService, 'check').mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 60_000 });
    const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'target_timed_out', targetName: 'Lokale Platte' } });
    expect(t.items.get(a.id)).not.toBeNull();
    expect(client.unlock).not.toHaveBeenCalled();
    expect(client.forgetAll).not.toHaveBeenCalled();
    expect(t.runs.get(t.runs.list(1)[0]!.id)).toMatchObject({ kind: 'delete', result: 'error', steps: [{
      itemName: 'Dokumente', level: 'error', code: 'target_unreachable',
      data: { reason: 'timed_out', limitSeconds: 60, targetName: 'Lokale Platte', targetKind: 'local' },
    }] });
  });

  it('gives the check a signal of its own, which a stop of the app ends, and the unlock and the forget another', async () => {
    const client = await withClient();
    expect((await remove(a.id, { backups: 'delete', name: 'Dokumente' })).statusCode).toBe(200);
    const [id, signal] = vi.mocked(t.targetService.check).mock.calls[0]!;
    expect(id).toBe(t.areas.get('folders').targetIds[0]);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal).not.toBe(client.forgetAll.mock.calls[0]![2]);
    expect(client.unlock.mock.calls[0]![1]!.signal).toBe(client.forgetAll.mock.calls[0]![2]);
    expect(signal!.aborted).toBe(false);
  });

  it('ends a removal whose check hangs at the time of the work', async () => {
    const client = await withClient({}, {
      limits: testLimits({ of: (call, kind) => (call === 'forgetAll' ? 1_000 : LIMITS.of(call, kind)) }),
    });
    const check = vi.spyOn(t.targetService, 'check').mockImplementation((_id, signal) => new Promise((resolve) => {
      signal!.addEventListener('abort', () => resolve({ reachable: false, freeBytes: null, totalBytes: null }), { once: true });
    }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = remove(a.id, { backups: 'delete', name: 'Dokumente' });
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(1_000);
    const res = await pending;
    // A check that runs out of the time of its work is a target that did not answer in time: nothing is deleted.
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'target_timed_out', targetName: 'Lokale Platte' } });
    vi.useRealTimers();
    await t.queue.idle();
    expect(t.runs.get(t.runs.list(1)[0]!.id)).toMatchObject({ kind: 'delete', result: 'error', steps: [{
      itemName: 'Dokumente', level: 'error', code: 'target_unreachable',
      data: { reason: 'timed_out', limitSeconds: 1, targetName: 'Lokale Platte', targetKind: 'local' },
    }] });
    expect(t.lines).toEqual(['Zeitgrenze: Backups löschen nach 1 s abgebrochen']);
    expect(client.unlock).not.toHaveBeenCalled();
    expect(client.forgetAll).not.toHaveBeenCalled();
    expect(t.items.get(a.id)).not.toBeNull();
  });

  it('writes no line about the time limit long after a deletion that went through', async () => {
    await withClient();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const res = await remove(a.id, { backups: 'delete', name: 'Dokumente' });
    expect(res.json()).toEqual({ removedStates: 2 });
    // The limit of the work still strikes at its time; nothing may listen to it any more.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.lines).toEqual([]);
    expect(t.items.get(a.id)).toBeNull();
  });
});

describe('file accesses of requests that do not answer in time', () => {
  let gates: (() => void)[] = [];

  beforeEach(async () => {
    await t.close();
    t = makeApp({ limits: testLimits({ fileAccessMs: 1_000 }) });
    app = t.app;
    cookie = await signedIn(app);
    docs = path.join(t.sharesRoot, 'Dokumente');
    for (const name of [VERTRAEGE, 'Steuer', 'Scans', 'Downloads']) fs.mkdirSync(path.join(docs, name), { recursive: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const release of gates) release();
    gates = [];
  });

  /**
   * Holds every `fsp.stat`, or every read of a folder's entries (`readdir`: readDirents of fs/dirents.ts), for `target`
   * until the test ends; counts how often it began.
   */
  function holdCalls(name: 'stat' | 'readdir', target: string): () => number {
    type Call = (...args: unknown[]) => Promise<unknown>;
    const original = (name === 'readdir' ? dirents.readDirents : fsp[name].bind(fsp)) as Call;
    const spy = name === 'readdir' ? vi.spyOn(dirents, 'readDirents') : vi.spyOn(fsp, name);
    const gate = Promise.withResolvers<void>();
    gates.push(() => gate.resolve());
    let begun = 0;
    (spy as unknown as { mockImplementation(f: Call): void }).mockImplementation(async (p, ...rest) => {
      if (p === target) {
        begun += 1;
        await gate.promise;
      }
      return original(p, ...rest);
    });
    return () => begun;
  }

  /** Fake timers, then the request; resolves once the held call began and a second has passed. */
  async function afterASecond<T>(request: () => Promise<T>, begun: () => number): Promise<T> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = request();
    await vi.waitFor(() => expect(begun()).toBe(1));
    await vi.advanceTimersByTimeAsync(1_000);
    return pending;
  }

  it('answers the subfolders of a folder that does not answer in time with 504', async () => {
    const item = t.items.addFolder(docs, []);
    const begun = holdCalls('stat', docs);
    const res = await afterASecond(() => get(app, `/api/items/${item.id}/subfolders`, cookie), begun);
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.lines).toEqual(['Zeitgrenze: Dateizugriff nach 1 s aufgegeben (GET /api/items/:id/subfolders)']);
  });

  // Etappe 15: reading the entries has a limit of its own (folderListMs); the check of the folder keeps fileAccessMs.
  it('gives the entries of the subfolders their own, longer limit', async () => {
    await t.close();
    t = makeApp({ limits: testLimits({ fileAccessMs: 1_000, folderListMs: 4_000 }) });
    app = t.app;
    cookie = await signedIn(app);
    docs = path.join(t.sharesRoot, 'Dokumente');
    fs.mkdirSync(path.join(docs, 'Steuer'), { recursive: true });
    const item = t.items.addFolder(docs, []);
    const begun = holdCalls('readdir', docs);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answered = false;
    const pending = get(app, `/api/items/${item.id}/subfolders`, cookie).then((res) => {
      answered = true;
      return res;
    });
    await vi.waitFor(() => expect(begun()).toBe(1));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const res = await pending;
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.lines).toEqual(['Zeitgrenze: Dateizugriff nach 4 s aufgegeben (GET /api/items/:id/subfolders)']);
  });

  it('logs subfolders that took long to read: the time and how many entries, never a name', async () => {
    fs.writeFileSync(path.join(docs, 'notiz.txt'), 'x');
    const item = t.items.addFolder(docs, []);
    const begun = holdCalls('readdir', docs);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const pending = get(app, `/api/items/${item.id}/subfolders`, cookie);
    await vi.waitFor(() => expect(begun()).toBe(1));
    await vi.advanceTimersByTimeAsync(2_000);
    for (const release of gates) release();
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(t.lines).toEqual(['Ordner lesen dauerte lange: 2 s für 5 Einträge (GET /api/items/:id/subfolders)']);
  });

  it('adds no folder that does not answer in time', async () => {
    const begun = holdCalls('stat', docs);
    const res = await afterASecond(() => post(app, '/api/items/folders', { path: docs, excluded: [] }, cookie), begun);
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.items.list()).toEqual([]);
    expect(t.lines).toEqual(['Zeitgrenze: Dateizugriff nach 1 s aufgegeben (POST /api/items/folders)']);
  });

  it('adds a folder whose subfolders do not come in time, without their count', async () => {
    const begun = holdCalls('readdir', docs);
    const res = await afterASecond(() => post(app, '/api/items/folders', { path: docs, excluded: ['Scans'] }, cookie), begun);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: 'Dokumente', subfolders: null, sourceMissing: false });
    expect(t.items.list()).toMatchObject([{ ref: docs, excluded: ['Scans'] }]);
  });

  it('changes nothing in a folder that does not answer in time when its subfolders are sent, and answers 504', async () => {
    const item = t.items.addFolder(docs, ['Downloads', 'Alt']);
    const before = t.items.get(item.id);
    const begun = holdCalls('stat', docs);
    const res = await afterASecond(
      () => patch(app, `/api/items/${item.id}`, { enabled: false, excluded: ['Scans'] }, cookie), begun,
    );
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.items.get(item.id)).toEqual(before);
    expect(t.items.get(item.id)!.excluded).toEqual(['Downloads', 'Alt']);
    expect(t.lines).toEqual(['Zeitgrenze: Dateizugriff nach 1 s aufgegeben (PATCH /api/items/:id)']);
  });

  it('changes nothing in the subfolders while too many file accesses hang, and answers 504', async () => {
    const item = t.items.addFolder(docs, ['Downloads', 'Alt']);
    const before = t.items.get(item.id);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let i = 0; i < HANGING_FILE_CALLS_MAX; i++) {
      const held = Promise.withResolvers<void>();
      gates.push(() => held.resolve());
      void fileCall(() => held.promise);
    }
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_MS);
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX);
    const res = await patch(app, `/api/items/${item.id}`, { excluded: ['Scans'] }, cookie);
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.items.get(item.id)).toEqual(before);
    expect(t.lines).toEqual(['Zeitgrenze: Dateizugriff nach 10 s aufgegeben (PATCH /api/items/:id)']);
    for (const release of gates) release();
    await vi.advanceTimersByTimeAsync(0);
    expect(hangingFileCalls()).toBe(0);
  });

  it('stores the deeper folders alone although the folder does not answer in time (Etappe 16)', async () => {
    const item = t.items.addFolder(docs, ['Downloads', 'Alt']);
    const begun = holdCalls('stat', docs);
    const res = await afterASecond(() => patch(app, `/api/items/${item.id}`, { excludedPaths: ['Scans/alt'] }, cookie), begun);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: item.id, subfolders: null, excludedPaths: ['Scans/alt'] });
    expect(t.items.get(item.id)!.excluded).toEqual(['Downloads', 'Alt', 'Scans/alt']);
  });

  it('switches an entry off although its folder does not answer in time', async () => {
    const item = t.items.addFolder(docs, ['Downloads', 'Alt']);
    const begun = holdCalls('stat', docs);
    const res = await afterASecond(() => patch(app, `/api/items/${item.id}`, { enabled: false }, cookie), begun);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: item.id, enabled: false, subfolders: null, sourceMissing: false });
    expect(t.items.get(item.id)).toMatchObject({ enabled: false, excluded: ['Downloads', 'Alt'] });
  });
});

describe('the settings of an area', () => {
  // The area has no settings of its own any more: the targets and the folders hold them.
  it('has no route to set them', async () => {
    const target = stored('Lokale Platte');
    await add(docs);
    for (const kind of ['folders', 'docker', 'vms']) {
      const res = await put(app, `/api/areas/${kind}`, { targetIds: [target.id], schedule: { kind: 'manual' }, retention: { daily: 1, weekly: 1, monthly: 1 } }, cookie);
      expect(res.statusCode).toBe(404);
    }
    // Nothing was written over the folder's targets or the target's numbers.
    expect(t.items.list()[0]!.targetIds).not.toEqual([]);
    expect(t.targets.get(target.id)!.retention).toEqual({ daily: 7, weekly: 4, monthly: 12 });
  });
});

describe('confirming the smaller size of a folder', () => {
  // Schema 5 keeps retention, due time and the legacy state at the area's target.
  beforeEach(() => {
    const areaTarget = stored('Bereichsziel');
    t.areas.setTargets('folders', [areaTarget.id]);
  });
  it('confirms the smaller size', async () => {
    const id = await add(docs);
    legacySetState(t.items, id, { lastResult: 'warning', lastWarning: 'shrunk', holdBytes: 100_000_000, lastSizeBytes: 4_000_000_000 });
    const seen: unknown[] = [];
    t.events.on((event) => seen.push(event));
    const res = await post(app, `/api/items/${id}/confirm-size`, undefined, cookie);
    expect(res.statusCode).toBe(204);
    expect(legacyState(t.items, id)).toMatchObject({ lastResult: 'ok', lastWarning: null, holdBytes: null, lastSizeBytes: 4_000_000_000 });
    expect(seen).toContainEqual({ type: 'changed', what: 'overview' });
  });

  it('confirm-size lifts the warning of pairs that held only for the hold', async () => {
    const id = await add(docs);
    const [first, second, third] = [stored('Erste'), stored('Zweite'), stored('Dritte')];
    t.items.setSourceState(id, { lastSizeBytes: 40_000_000, holdBytes: 100_000_000 });
    const pair = (target: Target, patch: Parameters<typeof t.pairs.update>[2]): void => {
      t.pairs.ensure(id, target.id);
      t.pairs.update(id, target.id, patch);
    };
    pair(first, { lastResult: 'warning', lastWarning: null });
    pair(second, { lastResult: 'warning', lastWarning: 'unreadable' });
    pair(third, { lastResult: 'error', lastWarning: null });
    expect((await post(app, `/api/items/${id}/confirm-size`, undefined, cookie)).statusCode).toBe(204);
    expect(t.items.sourceState(id)).toEqual({ lastSizeBytes: 40_000_000, holdBytes: null });
    expect([first, second, third].map((target) => t.pairs.get(id, target.id))).toMatchObject([
      { lastResult: 'ok', lastWarning: null }, { lastResult: 'warning', lastWarning: 'unreadable' }, { lastResult: 'error', lastWarning: null },
    ]);
  });

  it('leaves an entry whose last backup was also incomplete as incomplete', async () => {
    const id = await add(docs);
    legacySetState(t.items, id, { lastResult: 'warning', lastWarning: 'shrunk_unreadable', holdBytes: 100_000_000, lastSizeBytes: 40_000_000 });
    expect((await post(app, `/api/items/${id}/confirm-size`, undefined, cookie)).statusCode).toBe(204);
    expect(legacyState(t.items, id)).toMatchObject({ lastResult: 'warning', lastWarning: 'unreadable', holdBytes: null, lastSizeBytes: 40_000_000 });
  });

  it('keeps an error result', async () => {
    const id = await add(docs);
    legacySetState(t.items, id, { lastResult: 'error', lastWarning: 'shrunk', holdBytes: 5, lastSizeBytes: 7 });
    expect((await post(app, `/api/items/${id}/confirm-size`, undefined, cookie)).statusCode).toBe(204);
    expect(legacyState(t.items, id)).toMatchObject({ lastResult: 'error', lastWarning: null, holdBytes: null, lastSizeBytes: 7 });
  });

  it('sets no hold again when the next backup finds the confirmed size', async () => {
    const id = await add(docs);
    const GB = 1_000_000_000;
    legacySetState(t.items, id, { lastResult: 'warning', lastWarning: 'shrunk', holdBytes: 10 * GB, lastSizeBytes: 4 * GB });
    expect((await post(app, `/api/items/${id}/confirm-size`, undefined, cookie)).statusCode).toBe(204);
    const state = legacyState(t.items, id);
    expect(state).toMatchObject({ holdBytes: null, lastSizeBytes: 4 * GB });
    expect(holdAfter(state, 4 * GB)).toBeNull();
  });

  it('changes nothing without a hold', async () => {
    const id = await add(docs);
    legacySetState(t.items, id, { lastResult: 'warning', lastWarning: 'unreadable' });
    expect((await post(app, `/api/items/${id}/confirm-size`, undefined, cookie)).statusCode).toBe(204);
    expect(legacyState(t.items, id)).toMatchObject({ lastResult: 'warning', lastWarning: 'unreadable', holdBytes: null });
  });

  it('confirms the smaller size of a container too, never of a VM (Etappe 16)', async () => {
    const db = openDatabase(t.configDir);
    const plex = new ContainerStore(db).ensureItem('plex');
    const vm = new VmStore(db, new ItemStore(db), new AreaStore(db), new SettingsStore(db)).ensureItem('0a1b2c3d-0000-4000-8000-000000000001', 'windows');
    db.close();
    const disk = stored('Lokale Platte');
    t.pairs.ensure(plex.id, disk.id);
    t.pairs.update(plex.id, disk.id, { lastResult: 'warning', lastWarning: null });
    t.items.setSourceState(plex.id, { lastSizeBytes: 40_000_000, holdBytes: 100_000_000 });
    expect((await post(app, `/api/items/${plex.id}/confirm-size`, undefined, cookie)).statusCode).toBe(204);
    expect(t.items.sourceState(plex.id)).toEqual({ lastSizeBytes: 40_000_000, holdBytes: null });
    expect(t.pairs.get(plex.id, disk.id)).toMatchObject({ lastResult: 'ok', lastWarning: null });
    t.items.setSourceState(vm.id, { lastSizeBytes: 40_000_000, holdBytes: 100_000_000 });
    expect((await post(app, `/api/items/${vm.id}/confirm-size`, undefined, cookie)).statusCode).toBe(404);
    expect(t.items.sourceState(vm.id).holdBytes).toBe(100_000_000);
  });

  it('knows no unknown entry, and needs a session and the header', async () => {
    expect((await post(app, '/api/items/gibt-es-nicht/confirm-size', undefined, cookie)).statusCode).toBe(404);
    const id = await add(docs);
    legacySetState(t.items, id, { lastWarning: 'shrunk', holdBytes: 5 });
    expect((await app.inject({ method: 'POST', url: `/api/items/${id}/confirm-size`, headers: { 'x-ub-request': '1' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/items/${id}/confirm-size`, headers: { cookie } })).statusCode).toBe(403);
    expect(legacyState(t.items, id).holdBytes).toBe(5);
  });
});

describe('the targets and the own numbers of a folder', () => {
  let a: Target;
  let b: Target;
  let fotos: string;
  const settingsOf = (id: string, body: object, withCookie: string | undefined = cookie) => put(app, `/api/items/${id}/settings`, body, withCookie);

  beforeEach(async () => {
    fotos = await add(docs);
    a = stored('Lokale Platte');
    b = stored('Zweite Platte');
    t.items.update(fotos, { targetIds: [b.id] });
  });

  it('refuses duplicate, unknown and empty target lists and partial retention', async () => {   // Review Focus 4
    for (const body of [{ targetIds: [a.id, a.id], retention: null }, { targetIds: ['weg'], retention: null }, { targetIds: [], retention: null }]) {
      const res = await put(app, `/api/items/${fotos}/settings`, body, cookie);
      expect(res.statusCode).toBe(400); expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'targetIds' } });
    }
    const partial = await put(app, `/api/items/${fotos}/settings`, { targetIds: [a.id], retention: { daily: 14, weekly: 8 } }, cookie);
    expect(partial.statusCode).toBe(400);
    expect(partial.json()).toEqual({ error: { code: 'invalid_input', field: 'retention' } });
    expect(t.items.get(fotos)).toMatchObject({ targetIds: [b.id], retention: null });
  });

  it.each([
    [undefined], [7], ['x'], [[1]], [{ daily: 0, weekly: 0, monthly: 0 }], [{ daily: 1000, weekly: 1, monthly: 1 }],
    [{ daily: 1.5, weekly: 1, monthly: 1 }], [{ daily: -1, weekly: 1, monthly: 1 }], [{ daily: '7', weekly: 1, monthly: 1 }],
  ])('refuses the retention %j and a body without a list of targets', async (retention) => {
    const res = await settingsOf(fotos, retention === undefined ? { targetIds: [a.id] } : { targetIds: [a.id], retention });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'retention' } });
    expect((await settingsOf(fotos, { retention: null })).json()).toEqual({ error: { code: 'invalid_input', field: 'targetIds' } });
    expect(t.items.get(fotos)).toMatchObject({ targetIds: [b.id], retention: null });
  });

  it("stores targets and own retention, and null goes back to the target's", async () => {
    const setTargets = vi.spyOn(t.areas, 'setTargets');
    const events: unknown[] = [];
    t.events.on((event) => events.push(event));
    const res = await settingsOf(fotos, { targetIds: [b.id, a.id], retention: { daily: 14, weekly: 8, monthly: 24, mehr: 1 } });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(t.items.get(fotos)).toMatchObject({ targetIds: [b.id, a.id], retention: { daily: 14, weekly: 8, monthly: 24 } });
    expect(events).toEqual([{ type: 'changed', what: 'overview' }]);
    // The folder shows its numbers and its pairs in the order of the runs.
    const shown = (await overview()).areas[0]!.items[0] as unknown as { retention: unknown; targetIds: string[]; pairs: { targetName: string }[] };
    expect(shown.retention).toEqual({ daily: 14, weekly: 8, monthly: 24 });
    expect(shown.pairs.map((pair) => pair.targetName)).toEqual(['Lokale Platte', 'Zweite Platte']);
    // Back to the numbers of each target.
    expect((await settingsOf(fotos, { targetIds: [a.id], retention: null })).statusCode).toBe(204);
    expect(t.items.get(fotos)).toMatchObject({ targetIds: [a.id], retention: null });
    // The old route's overwrite of every folder's own list is never used here.
    expect(setTargets).not.toHaveBeenCalled();
    // Nothing else of the folder changed.
    expect(t.items.get(fotos)).toMatchObject({ enabled: true, excluded: [] });
  });

  it('keeps the states of a target that is no longer ticked as older ones of the folder', async () => {
    t.pairs.ensure(fotos, b.id);
    t.pairs.update(fotos, b.id, { lastResult: 'ok', lastSuccessAt: '2026-12-01T03:00:00.000Z', firstComplete: true });
    expect((await settingsOf(fotos, { targetIds: [a.id], retention: null })).statusCode).toBe(204);
    expect(t.pairs.get(fotos, b.id)).not.toBeNull();
    const shown = (await overview()).areas[0]!.items[0] as unknown as { formerTargets: unknown; pairs: { targetId: string }[] };
    expect(shown.formerTargets).toEqual([{ targetId: b.id, name: 'Zweite Platte' }]);
    expect(shown.pairs.map((pair) => pair.targetId)).toEqual([a.id]);
  });

  it('answers 404 for an unknown folder, and checks session and header', async () => {
    expect((await settingsOf('gibt-es-nicht', { targetIds: [a.id], retention: null })).statusCode).toBe(404);
    const body = { targetIds: [a.id], retention: null };
    expect((await app.inject({ method: 'PUT', url: `/api/items/${fotos}/settings`, headers: { 'x-ub-request': '1' }, payload: body })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PUT', url: `/api/items/${fotos}/settings`, headers: { cookie }, payload: body })).statusCode).toBe(403);
    expect(t.items.get(fotos)).toMatchObject({ targetIds: [b.id] });
  });

  it('takes an empty list only while there is no target at all', async () => {
    for (const target of t.targets.list()) t.targets.remove(target.id);
    expect((await settingsOf(fotos, { targetIds: [], retention: null })).statusCode).toBe(204);
    expect(t.items.get(fotos)).toMatchObject({ targetIds: [] });
  });
});

describe('adding a folder with its targets', () => {
  let a: Target;
  let b: Target;
  const addWith = (body: object) => post(app, '/api/items/folders', { path: docs, excluded: [], ...body }, cookie);

  it('adds a folder with its targets and makes them the default for the next', async () => {
    a = stored('Lokale Platte');
    b = stored('Zweite Platte');
    const setTargets = vi.spyOn(t.areas, 'setTargets');
    const res = await addWith({ targetIds: [b.id, a.id] });
    expect(res.statusCode).toBe(201);
    expect(t.items.get(res.json().id)!.targetIds).toEqual([b.id, a.id]);
    expect(t.areas.defaultTargets('folders')).toEqual([b.id, a.id]);
    expect(res.json()).toMatchObject({ targetIds: [a.id, b.id], pairs: [{ targetName: 'Lokale Platte', state: 'waiting' }, { targetName: 'Zweite Platte', state: 'waiting' }] });
    // The next folder, asked for nothing, ticks what the last one ticked.
    const next = await post(app, '/api/items/folders', { path: path.join(docs, 'Steuer'), excluded: [] }, cookie);
    expect(next.statusCode).toBe(201);
    expect(t.items.get(next.json().id)!.targetIds).toEqual([b.id, a.id]);
    expect(setTargets).not.toHaveBeenCalled();
  });

  it('adds a folder to the only target without targetIds', async () => {
    a = stored('Lokale Platte');
    const res = await addWith({});
    expect(res.statusCode).toBe(201);
    expect(t.items.get(res.json().id)!.targetIds).toEqual([a.id]);
    expect(t.areas.defaultTargets('folders')).toEqual([a.id]);
  });

  it('adds a folder without a target while there is none', async () => {
    const res = await addWith({});
    expect(res.statusCode).toBe(201);
    expect(t.items.get(res.json().id)!.targetIds).toEqual([]);
    expect(t.areas.defaultTargets('folders')).toEqual([]);
  });

  it('refuses a list of targets that is empty, has doubles or names a target that is not there, and adds nothing', async () => {
    a = stored('Lokale Platte');
    b = stored('Zweite Platte');
    for (const targetIds of [[], [a.id, a.id], ['weg'], 'x', [7]]) {
      const res = await addWith({ targetIds });
      expect(res.statusCode, JSON.stringify(targetIds)).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'targetIds' } });
    }
    // With several targets and nothing ticked beforehand there is nothing to take.
    expect((await addWith({})).json()).toEqual({ error: { code: 'invalid_input', field: 'targetIds' } });
    expect(t.items.list()).toEqual([]);
  });
});

describe('a target that goes while a folder is checked', () => {
  it('is not stored as a target of the new folder, nor as the default', async () => {
    const a = stored('Lokale Platte');
    const b = stored('Zweite Platte');
    const stat = fsp.stat.bind(fsp);
    let removed = false;
    vi.spyOn(fsp, 'stat').mockImplementation((async (p: never, ...rest: never[]) => {
      if (!removed) {
        removed = true;
        t.targets.remove(a.id);
      }
      return stat(p, ...rest);
    }) as typeof fsp.stat);
    const res = await post(app, '/api/items/folders', { path: docs, excluded: [], targetIds: [a.id, b.id] }, cookie);
    expect(removed).toBe(true);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'targetIds' } });
    expect(t.items.list()).toEqual([]);
    expect(t.areas.defaultTargets('folders')).toEqual([]);
  });
});

describe('a target that goes while a folder without targetIds is checked', () => {
  it('ticks what is left, and refuses nothing at a field the request did not send', async () => {
    const a = stored('Lokale Platte');
    const b = stored('Zweite Platte');
    t.areas.setDefaultTargets('folders', [a.id, b.id]);
    const stat = fsp.stat.bind(fsp);
    let removed = false;
    vi.spyOn(fsp, 'stat').mockImplementation((async (p: never, ...rest: never[]) => {
      if (!removed) {
        removed = true;
        t.targets.remove(a.id);
      }
      return stat(p, ...rest);
    }) as typeof fsp.stat);
    const res = await post(app, '/api/items/folders', { path: docs, excluded: [] }, cookie);
    expect(removed).toBe(true);
    expect(res.statusCode).toBe(201);
    expect(t.items.get(res.json().id)!.targetIds).toEqual([b.id]);
    expect(t.areas.defaultTargets('folders')).toEqual([b.id]);
  });
});

describe('an entry that is shown with its pairs', () => {
  it('answers a change of the entry with its pairs and former targets', async () => {
    const id = await add(docs);
    const a = stored('Lokale Platte');
    const b = stored('Zweite Platte');
    t.items.update(id, { targetIds: [a.id] });
    t.pairs.ensure(id, b.id);
    t.pairs.update(id, b.id, { lastResult: 'ok', lastSuccessAt: '2026-12-01T03:00:00.000Z', firstComplete: true });
    const res = await patch(app, `/api/items/${id}`, { enabled: false }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      enabled: false, targetIds: [a.id], pairs: [{ targetId: a.id, state: 'waiting' }], formerTargets: [{ targetId: b.id, name: 'Zweite Platte' }],
    });
    expect(res.json()).not.toHaveProperty('state');
  });
});

describe('targets added in the same millisecond', () => {
  it('are shown in the order they were added, whatever their ids are', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const folder = await add(docs);
      vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
      // Ids that sort against the order of adding: with equal times the id would decide.
      const add2 = (name: string, id: string) => {
        const location = path.join(t.dataRoot, 'disk1', name);
        fs.mkdirSync(location, { recursive: true });
        return t.targets.add({ id, name, kind: 'local', location, repoId: name.toLowerCase().padEnd(64, '0') });
      };
      const first = add2('Lokale Platte', 'z-id');
      const second = add2('Zweite Platte', 'a-id');
            t.items.update(folder, { targetIds: [second.id, first.id] });
      const shown = (await overview()).areas[0]!.items[0] as unknown as { pairs: { targetName: string }[] };
      expect(shown.pairs.map((pair) => pair.targetName)).toEqual(['Lokale Platte', 'Zweite Platte']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('removing a VM', () => {
  const REACHABLE = { reachable: true, freeBytes: null, totalBytes: null };
  type Client = NonNullable<TestAppOptions['resticClient']>;
  let forgetAll: Mock<Client['forgetAll']>;
  let present = true;
  /** When set, vmPresent answers with it instead of `present` (the signal is the one the routes pass). */
  let ask: ((signal?: AbortSignal) => Promise<boolean>) | null = null;

  /** The app with a vmPresent that says what `present` says, a client that deletes nothing for real, and one local target. */
  async function reopen(withPresent = true): Promise<Target> {
    await t.close();
    present = true;
    ask = null;
    forgetAll = vi.fn<Client['forgetAll']>(async () => ({ removed: 2, kept: 0 }));
    const client = {
      forgetAll, unlock: vi.fn(async () => {}), prune: vi.fn(async () => ({ freedBytes: 0 })), usedBytes: vi.fn(async () => 0),
      snapshots: vi.fn(async () => []), listStates: vi.fn(async () => []), forgetStates: vi.fn(async () => ({ removed: 0 })),
    } as unknown as Client;
    const vmPresent = async (_uuid: string, signal?: AbortSignal): Promise<boolean> => (ask === null ? present : ask(signal));
    t = makeApp({ resticClient: client, ...(withPresent ? { vmPresent } : {}) });
    app = t.app;
    cookie = await signedIn(app);
    vi.spyOn(t.targetService, 'check').mockResolvedValue(REACHABLE);
    return stored('Lokale Platte');
  }

  /** A VM entry, switched on or off, ticking the target and with a pair row in it. */
  function vmItem(disk: Target, enabled: boolean): Item {
    const db = openDatabase(t.configDir);
    const entry = new VmStore(db, new ItemStore(db), new AreaStore(db), new SettingsStore(db)).ensureItem('0a1b2c3d-0000-4000-8000-000000000001', 'windows');
    db.close();
    t.items.update(entry.id, { enabled, targetIds: [disk.id] });
    t.pairs.ensure(entry.id, disk.id);
    return entry;
  }

  it('remove a present VM only when switched off', async () => {
    const disk = await reopen();
    const row = vmItem(disk, true);
    const expected = { error: { code: 'invalid_input', field: 'enabled' } };
    const plain = await del(app, `/api/items/${row.id}`, cookie);
    expect(plain.statusCode).toBe(400);
    expect(plain.json()).toEqual(expected);
    const withBackups = await post(app, `/api/items/${row.id}/remove`, { backups: 'delete', name: 'windows' }, cookie);
    expect(withBackups.statusCode).toBe(400);
    expect(withBackups.json()).toEqual(expected);
    expect(forgetAll).not.toHaveBeenCalled();
    expect(t.items.get(row.id)).not.toBeNull();
    t.items.update(row.id, { enabled: false });
    expect((await del(app, `/api/items/${row.id}`, cookie)).statusCode).toBe(204);
    expect(t.items.get(row.id)).toBeNull();
  });

  it('remove a gone VM with keep', async () => {
    const disk = await reopen();
    const row = vmItem(disk, true);
    present = false;
    expect((await del(app, `/api/items/${row.id}`, cookie)).statusCode).toBe(204);
    expect(t.items.get(row.id)).toBeNull();
    expect(forgetAll).not.toHaveBeenCalled();
  });

  it('remove a gone VM with its backups deletes by kind-vm', async () => {
    const disk = await reopen();
    const row = vmItem(disk, true);
    present = false;
    const res = await post(app, `/api/items/${row.id}/remove`, { backups: 'delete', name: 'windows' }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removedStates: 2 });
    expect(forgetAll.mock.calls[0]![1]).toEqual(['kind-vm', `item-${row.id}`]);
    expect(t.items.get(row.id)).toBeNull();
  });

  it('without vmPresent a switched-on VM counts as gone', async () => {
    const disk = await reopen(false);
    const row = vmItem(disk, true);
    expect((await del(app, `/api/items/${row.id}`, cookie)).statusCode).toBe(204);
  });

  it('remove a switched-on VM while libvirt does not answer: 503 libvirt_unreachable, nothing removed', async () => {
    const disk = await reopen();
    const row = vmItem(disk, true);
    ask = async () => {
      throw new VirshError('list', 'unreachable');
    };
    const expected = { error: { code: 'libvirt_unreachable' } };
    const plain = await del(app, `/api/items/${row.id}`, cookie);
    expect([plain.statusCode, plain.json()]).toEqual([503, expected]);
    const withBackups = await post(app, `/api/items/${row.id}/remove`, { backups: 'delete', name: 'windows' }, cookie);
    expect([withBackups.statusCode, withBackups.json()]).toEqual([503, expected]);
    expect(forgetAll).not.toHaveBeenCalled();
    expect(t.items.get(row.id)).not.toBeNull();
    expect(t.pairs.get(row.id, disk.id)).not.toBeNull();
    expect(t.runs.list(10)).toEqual([]);

    // The check inside the work, after the one of the route: libvirt stops answering in between.
    let calls = 0;
    ask = async () => {
      calls += 1;
      if (calls === 1) return false;
      throw new VirshError('list', 'timeout');
    };
    const late = await post(app, `/api/items/${row.id}/remove`, { backups: 'delete', name: 'windows' }, cookie);
    expect([late.statusCode, late.json()]).toEqual([503, expected]);
    expect(calls).toBe(2);
    expect(forgetAll).not.toHaveBeenCalled();
    expect(t.items.get(row.id)).not.toBeNull();
  });

  it('a stop of the app while libvirt is asked inside the work is no 503 and deletes nothing', async () => {
    const disk = await reopen();
    const row = vmItem(disk, true);
    let calls = 0;
    const asked = Promise.withResolvers<void>();
    ask = (signal) => {
      calls += 1;
      if (calls === 1) return Promise.resolve(false);
      asked.resolve();
      // libvirt answers only once the work is aborted, and then with an error of its own.
      return new Promise<boolean>((_, reject) => {
        signal!.addEventListener('abort', () => reject(new VirshError('list', 'timeout')), { once: true });
      });
    };
    const answer = post(app, `/api/items/${row.id}/remove`, { backups: 'delete', name: 'windows' }, cookie);
    await asked.promise;
    await t.queue.stop();
    const res = await answer;
    expect([res.statusCode, res.json()]).toEqual([500, { error: { code: 'backups_not_deleted' } }]);
    expect(forgetAll).not.toHaveBeenCalled();
    expect(t.items.get(row.id)).not.toBeNull();
  });
});

describe('removing a container', () => {
  const REACHABLE = { reachable: true, freeBytes: null, totalBytes: null };
  type Client = NonNullable<TestAppOptions['resticClient']>;
  let forgetAll: Mock<Client['forgetAll']>;

  /** The app with the containers `nextcloud` and `mariadb`, a client that deletes nothing for real, and one local target. */
  async function reopenWithDocker(): Promise<Target> {
    await t.close();
    forgetAll = vi.fn<Client['forgetAll']>(async () => ({ removed: 2, kept: 0 }));
    const client = {
      forgetAll, unlock: vi.fn(async () => {}), prune: vi.fn(async () => ({ freedBytes: 0 })), usedBytes: vi.fn(async () => 0),
      snapshots: vi.fn(async () => []), listStates: vi.fn(async () => []), forgetStates: vi.fn(async () => ({ removed: 0 })),
    } as unknown as Client;
    t = makeApp({ resticClient: client, docker: { containers: [{ name: 'nextcloud' }, { name: 'mariadb' }] } });
    app = t.app;
    cookie = await signedIn(app);
    vi.spyOn(t.targetService, 'check').mockResolvedValue(REACHABLE);
    return stored('Lokale Platte');
  }

  const dockerItems = async () => (await get(app, '/api/overview', cookie)).json().areas[1].items as { name: string; container: { configured: boolean; isNew: boolean } }[];

  it('of a switched-off present container keeps its backups, or deletes them by kind-docker', async () => {
    const disk = await reopenWithDocker();
    const keep = t.containers!.ensureItem('nextcloud');
    const gone = t.containers!.ensureItem('mariadb');
    t.pairs.ensure(gone.id, disk.id);
    const kept = await del(app, `/api/items/${keep.id}`, cookie);
    expect(kept.statusCode).toBe(204);
    expect(t.containers!.byName('nextcloud')).toBeNull();
    expect(forgetAll).not.toHaveBeenCalled();
    const res = await post(app, `/api/items/${gone.id}/remove`, { backups: 'delete', name: 'mariadb' }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removedStates: 2 });
    expect(forgetAll).toHaveBeenCalledTimes(1);
    expect(forgetAll.mock.calls[0]![1]).toEqual(['kind-docker', `item-${gone.id}`]);
    expect(t.containers!.byName('mariadb')).toBeNull();
    // They are still there in Docker, off, and not new: the owner has seen them.
    expect((await dockerItems()).map((item) => [item.name, item.container.configured, item.container.isNew])).toEqual([
      ['mariadb', false, false], ['nextcloud', false, false],
    ]);
  });

  it('of a switched-on present container is invalid_input enabled, and nothing goes', async () => {
    const disk = await reopenWithDocker();
    const row = t.containers!.ensureItem('nextcloud');
    t.items.update(row.id, { enabled: true, targetIds: [disk.id] });
    t.pairs.ensure(row.id, disk.id);
    const expected = { error: { code: 'invalid_input', field: 'enabled' } };
    const plain = await del(app, `/api/items/${row.id}`, cookie);
    expect(plain.statusCode).toBe(400);
    expect(plain.json()).toEqual(expected);
    const withBackups = await post(app, `/api/items/${row.id}/remove`, { backups: 'delete', name: 'nextcloud' }, cookie);
    expect(withBackups.statusCode).toBe(400);
    expect(withBackups.json()).toEqual(expected);
    expect(forgetAll).not.toHaveBeenCalled();
    expect(t.containers!.byName('nextcloud')).not.toBeNull();
  });

  it('of a gone container works, also when it is switched on; it is then neither configured nor new', async () => {
    const disk = await reopenWithDocker();
    const one = t.containers!.ensureItem('nextcloud');
    const two = t.containers!.ensureItem('mariadb');
    for (const row of [one, two]) {
      t.items.update(row.id, { enabled: true, targetIds: [disk.id] });
      t.pairs.ensure(row.id, disk.id);
    }
    t.fakeDocker!.remove('nextcloud');
    t.fakeDocker!.remove('mariadb');
    t.dockerCatalog!.dropCache();
    // Both are shown as gone first.
    expect((await dockerItems()).map((item) => [item.name, item.container.configured])).toEqual([['nextcloud', true], ['mariadb', true]]);
    expect((await del(app, `/api/items/${one.id}`, cookie)).statusCode).toBe(204);
    const res = await post(app, `/api/items/${two.id}/remove`, { backups: 'delete', name: 'mariadb' }, cookie);
    expect(res.statusCode).toBe(200);
    expect(forgetAll.mock.calls[0]![1]).toEqual(['kind-docker', `item-${two.id}`]);
    expect(await dockerItems()).toEqual([]);
    expect(t.containers!.byName('nextcloud')).toBeNull();
    expect(t.containers!.byName('mariadb')).toBeNull();
  });

  it('is not possible for a switched-on container while Docker does not answer (it cannot be told that it is gone)', async () => {
    const disk = await reopenWithDocker();
    const row = t.containers!.ensureItem('nextcloud');
    t.items.update(row.id, { enabled: true, targetIds: [disk.id] });
    t.fakeDocker!.setAccess('unreachable');
    t.dockerCatalog!.dropCache();
    const res = await del(app, `/api/items/${row.id}`, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'enabled' } });
  });
});

describe('the stick of Unraid (Etappe 21)', () => {
  afterEach(() => setStickDir(null));

  it('GET /api/stick tells its state, and it is added under its own name', async () => {
    const state = async () => (await get(app, '/api/stick', cookie)).json() as unknown;
    expect((await get(app, '/api/stick')).statusCode).toBe(401);
    expect(await state()).toEqual({ state: 'off' });
    const stick = path.join(t.dataRoot, 'boot');
    fs.mkdirSync(path.join(stick, 'config'), { recursive: true });
    setStickDir(stick);
    expect(await state()).toEqual({ state: 'missing' });
    fs.writeFileSync(path.join(stick, 'bzimage'), 'x');
    expect(await state()).toEqual({ state: 'ready', path: stick, name: 'Unraid-Stick' });
    const res = await post(app, '/api/items/folders', { path: stick, excluded: [] }, cookie);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: 'Unraid-Stick', path: stick, sourceMissing: false, subfolders: { selected: 1, total: 1 } });
    expect(await state()).toEqual({ state: 'added' });
  });
});
