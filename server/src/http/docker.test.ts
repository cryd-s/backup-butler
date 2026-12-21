import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OverviewItem, RunStep } from '../api-types.ts';
import { DockerError } from '../docker/types.ts';
import type { FakeContainerInit } from '../docker/fake.ts';
import type { Target } from '../store/targets.ts';
import { del, get, makeApp, patch, post, signedIn, type TestApp } from './test-helpers.ts';

let t: TestApp;
let cookie: string;

afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

/** A container with one mount under the shares: `appdata/<name>` (made when the app is built) and a file in it. */
function container(name: string, extra: Partial<FakeContainerInit> = {}): (roots: { dataRoot: string; sharesRoot: string }) => FakeContainerInit {
  return ({ sharesRoot }) => {
    const source = path.join(sharesRoot, 'appdata', name);
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'config.txt'), name);
    return { name, mounts: [{ type: 'bind', source, destination: '/config', rw: true }], ...extra };
  };
}

async function open(
  names: (string | ((roots: { dataRoot: string; sharesRoot: string }) => FakeContainerInit))[] = ['nextcloud', 'mariadb'],
  more: Parameters<typeof makeApp>[0] = {},
): Promise<void> {
  t = makeApp({
    ...more,
    docker: {
      containers: (roots) => names.map((entry) => (typeof entry === 'string' ? container(entry)(roots) : entry(roots))),
      ownName: 'unraid-backup',
    },
  });
  cookie = await signedIn(t.app);
}

const sendPatch = (name: string, body: object) => patch(t.app, `/api/docker/containers/${name}`, body, cookie);

async function dockerItems(): Promise<OverviewItem[]> {
  const res = await get(t.app, '/api/overview', cookie);
  expect(res.statusCode).toBe(200);
  return res.json().areas.find((area: { kind: string }) => area.kind === 'docker').items;
}

function localTarget(name = 'Lokale Platte'): Target {
  const location = path.join(t.dataRoot, 'disk1', name);
  fs.mkdirSync(location, { recursive: true });
  return t.targets.add({ name, kind: 'local', location, repoId: name.toLowerCase().padEnd(64, '0') });
}

function box(limit: number | null = 20, name = 'Storage Box'): Target {
  return t.targets.add({
    name, kind: 'storagebox', repoId: name.toLowerCase().padEnd(64, '0'), uploadLimitMbit: limit,
    settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
  });
}

describe('PATCH /api/docker/containers/:name', () => {
  it('needs a session and the request header', async () => {
    await open();
    const bare = await t.app.inject({ method: 'PATCH', url: '/api/docker/containers/nextcloud', payload: { enabled: true } });
    expect(bare.statusCode).toBeGreaterThanOrEqual(400);
    const noCookie = await patch(t.app, '/api/docker/containers/nextcloud', { enabled: true });
    expect(noCookie.statusCode).toBe(401);
    const noHeader = await t.app.inject({ method: 'PATCH', url: '/api/docker/containers/nextcloud', payload: { enabled: true }, headers: { cookie } });
    expect(noHeader.statusCode).toBeGreaterThanOrEqual(400);
    expect(t.containers!.byName('nextcloud')).toBeNull();
  });

  it('enabled true on a container without row creates it, switched on, with the default targets', async () => {
    await open();
    const disk = localTarget();
    t.areas.setDefaultTargets('docker', [disk.id]);
    expect(t.containers!.byName('nextcloud')).toBeNull();
    const res = await sendPatch('nextcloud', { enabled: true });
    expect(res.statusCode).toBe(200);
    const item: OverviewItem = res.json();
    expect(item).toMatchObject({ name: 'nextcloud', enabled: true, targetIds: [disk.id], container: { configured: true, state: 'running', stopWaitSeconds: 60 } });
    const row = t.containers!.byName('nextcloud')!;
    expect(row).toMatchObject({ enabled: true, targetIds: [disk.id] });
    expect(t.containers!.settings(row.id)).toMatchObject({ stopWaitSeconds: 60 });
    // The other one has no row and is untouched.
    expect(t.containers!.byName('mariadb')).toBeNull();
    // The answer is what the overview shows.
    expect((await dockerItems()).find((entry) => entry.name === 'nextcloud')).toEqual(item);
  });

  it('on „diese App" is invalid_input name, and makes no row', async () => {
    await open();
    const res = await sendPatch('unraid-backup', { enabled: true });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    expect(t.containers!.byName('unraid-backup')).toBeNull();
    // Nor does a row that is there (made by hand) let it be switched on.
    const row = t.containers!.ensureItem('unraid-backup');
    const again = await sendPatch('unraid-backup', { stopWaitSeconds: 30 });
    expect(again.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    expect(t.items.get(row.id)!.enabled).toBe(false);
  });

  it('on an unknown name is not_found, and on a name that is none invalid_input', async () => {
    await open();
    const res = await sendPatch('gibtsnicht', { enabled: true });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found' } });
    expect(t.containers!.byName('gibtsnicht')).toBeNull();
    const bad = await patch(t.app, '/api/docker/containers/-x', { enabled: true }, cookie);
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
  });

  it('refuses an empty body and wrong types', async () => {
    await open();
    for (const [body, field] of [
      [{}, undefined], [{ enabled: 'yes' }, 'enabled'], [{ targetIds: ['gibtsnicht'] }, 'targetIds'], [{ retention: { daily: 'x' } }, 'retention'],
      [{ path: { source: '' , ticked: true } }, 'path'], [{ path: { source: '/x' } }, 'path'], [{ confirmedFirstUpload: false, enabled: true }, 'confirmedFirstUpload'],
    ] as const) {
      const res = await sendPatch('nextcloud', body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: field === undefined ? { code: 'invalid_input' } : { code: 'invalid_input', field } });
    }
    expect(t.containers!.byName('nextcloud')).toBeNull();
  });

  it('path ticks a readable path; a path that is not readable, or not the container\'s, is invalid_input path', async () => {
    await open(['nextcloud', (roots) => ({
      name: 'plex', mounts: [
        { type: 'volume', source: 'plex-data', destination: '/data', rw: true },
        { type: 'bind', source: path.join(roots.dataRoot, '..', 'ausserhalb'), destination: '/x', rw: true },
        { type: 'bind', source: path.join(roots.sharesRoot, 'appdata', 'plex-fehlt'), destination: '/y', rw: true },
      ],
    })]);
    const source = path.join(t.sharesRoot, 'appdata', 'nextcloud');
    // appdata is ticked by default; unticking it is a choice of the owner, and ticking it again another.
    const off = await sendPatch('nextcloud', { path: { source, ticked: false } });
    expect(off.statusCode).toBe(200);
    expect(off.json().container.paths).toEqual([expect.objectContaining({ source, status: 'readable', ticked: false })]);
    const row = t.containers!.byName('nextcloud')!;
    expect(t.containers!.settings(row.id)!.pathChoices).toEqual({ [source]: false });
    const on = await sendPatch('nextcloud', { path: { source, ticked: true } });
    expect(on.json().container.paths[0].ticked).toBe(true);
    expect(t.containers!.settings(row.id)!.pathChoices).toEqual({ [source]: true });

    for (const wrong of ['plex-data', path.join(t.dataRoot, '..', 'ausserhalb'), path.join(t.sharesRoot, 'appdata', 'plex-fehlt'), '/etc']) {
      const res = await sendPatch('plex', { path: { source: wrong, ticked: true } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'path' } });
    }
    expect(t.containers!.byName('plex')).toBeNull();
  });

  it('a path in the place of a target is marked and cannot be ticked', async () => {
    let place = '';
    await open([(roots) => {
      place = path.join(roots.dataRoot, 'disk1', 'Lokale Platte');
      fs.mkdirSync(place, { recursive: true });
      return { name: 'sichern', mounts: [{ type: 'bind', source: place, destination: '/c', rw: true }] };
    }]);
    localTarget();
    const view = (await dockerItems()).find((item) => item.name === 'sichern')!;
    expect(view.container!.paths[0]).toMatchObject({ status: 'marked' });
    const res = await sendPatch('sichern', { path: { source: place, ticked: true } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'path' } });
    expect(t.containers!.byName('sichern')).toBeNull();
    // A tick the owner gave before the place became a target's stays shown, so he can take it away (I3).
    t.containers!.setPathChoice(t.containers!.ensureItem('sichern').id, place, true);
    const shown = (await dockerItems()).find((item) => item.name === 'sichern')!;
    expect(shown.container!.paths[0]).toMatchObject({ status: 'marked', ticked: true });
    expect((await sendPatch('sichern', { path: { source: place, ticked: false } })).statusCode).toBe(200);
    expect((await dockerItems()).find((item) => item.name === 'sichern')!.container!.paths[0]).toMatchObject({ status: 'marked', ticked: false });
  });

  describe('folders left out (Etappe 16)', () => {
    const appdataOf = (name: string): string => path.join(t.sharesRoot, 'appdata', name);
    const expected = (id: string): string | null => t.settings.get(`shrink-expected:${id}`);

    it('stores the whole list, answers it sorted, and makes a row for a container without one', async () => {
      await open(['plex']);
      const cache = path.join(appdataOf('plex'), 'Cache');
      const meta = path.join(appdataOf('plex'), 'Metadata', 'alt');
      const res = await sendPatch('plex', { excluded: [meta, cache] });
      expect(res.statusCode).toBe(200);
      expect(res.json().container.excluded).toEqual([cache, meta]);
      const row = t.containers!.byName('plex')!;
      expect(t.items.get(row.id)!.excluded).toEqual([meta, cache]);
      expect((await dockerItems()).find((item) => item.name === 'plex')!.container!.excluded).toEqual([cache, meta]);
      // It replaces the stored list.
      expect((await sendPatch('plex', { excluded: [cache] })).json().container.excluded).toEqual([cache]);
      expect((await sendPatch('plex', { excluded: [] })).json().container.excluded).toEqual([]);
    });

    it('drops duplicates and one inside another of the list', async () => {
      await open(['plex']);
      const cache = path.join(appdataOf('plex'), 'Cache');
      const res = await sendPatch('plex', { excluded: [path.join(cache, 'a'), cache, cache, path.join(appdataOf('plex'), 'Cache2')] });
      expect(res.statusCode).toBe(200);
      expect(t.items.get(t.containers!.byName('plex')!.id)!.excluded).toEqual([cache, path.join(appdataOf('plex'), 'Cache2')]);
    });

    it('takes a path inside an unticked readable path, but none outside, the path itself, or in a path that is not readable', async () => {
      await open(['plex', (roots) => ({
        name: 'jellyfin', mounts: [
          { type: 'bind', source: path.join(roots.sharesRoot, 'appdata', 'jellyfin'), destination: '/config', rw: true },
          { type: 'bind', source: path.join(roots.sharesRoot, 'appdata', 'jellyfin-fehlt'), destination: '/y', rw: true },
          { type: 'volume', source: 'jelly-data', destination: '/data', rw: true },
        ],
      })]);
      fs.mkdirSync(appdataOf('jellyfin'), { recursive: true });
      const source = appdataOf('plex');
      expect((await sendPatch('plex', { path: { source, ticked: false } })).statusCode).toBe(200);
      expect((await sendPatch('plex', { excluded: [path.join(source, 'Cache')] })).statusCode).toBe(200);
      for (const wrong of [
        source, appdataOf('jellyfin'), path.join(appdataOf('jellyfin-fehlt'), 'Cache'),
        path.join(t.sharesRoot, 'medien'),
      ]) {
        const res = await sendPatch(wrong.includes('jellyfin') ? 'jellyfin' : 'plex', { excluded: [wrong] });
        expect(res.statusCode, wrong).toBe(400);
        expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'excluded' } });
      }
      expect(t.containers!.byName('jellyfin')).toBeNull();
      expect(t.items.get(t.containers!.byName('plex')!.id)!.excluded).toEqual([path.join(source, 'Cache')]);
    });

    it.each<[string, (root: string) => unknown]>([
      ['no list', (root) => path.join(root, 'Cache')],
      ['null', () => null],
      ['a number in it', () => [7]],
      ['an empty text', () => ['']],
      ['a relative path', () => ['appdata/plex/Cache']],
      ['a path not in its clean form', (root) => [`${path.join(root, 'Cache')}${path.sep}..${path.sep}Cache`]],
      ['a separator at the end', (root) => [`${path.join(root, 'Cache')}${path.sep}`]],
      ['a NUL', (root) => [path.join(root, 'Ca\u0000che')]],
      ['a text too long', (root) => [path.join(root, 'a'.repeat(4097))]],
      ['too many', (root) => Array.from({ length: 201 }, (_, i) => path.join(root, `c${i}`))],
    ])('refuses %s and stores nothing', async (_, body) => {
      await open(['plex']);
      const res = await sendPatch('plex', { enabled: true, excluded: body(appdataOf('plex')) });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'excluded' } });
      expect(t.containers!.byName('plex')).toBeNull();
    });

    it('takes 200 of them', async () => {
      await open(['plex']);
      const res = await sendPatch('plex', { excluded: Array.from({ length: 200 }, (_, i) => path.join(appdataOf('plex'), `c${i}`)) });
      expect(res.statusCode).toBe(200);
      expect(res.json().container.excluded).toHaveLength(200);
    });

    it('never for „diese App"', async () => {
      await open(['plex']);
      const res = await sendPatch('unraid-backup', { excluded: [] });
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
      expect(t.containers!.byName('unraid-backup')).toBeNull();
    });

    it('keeps a stored one without the check, also while Docker does not answer or the path is gone', async () => {
      await open(['plex']);
      const cache = path.join(appdataOf('plex'), 'Cache');
      const meta = path.join(appdataOf('plex'), 'Metadata');
      expect((await sendPatch('plex', { excluded: [cache, meta] })).statusCode).toBe(200);
      const row = t.containers!.byName('plex')!;
      t.fakeDocker!.setAccess('unreachable');
      t.dockerCatalog!.dropCache();
      // Only taking away: no Docker needed.
      expect((await sendPatch('plex', { excluded: [meta] })).statusCode).toBe(200);
      expect(t.items.get(row.id)!.excluded).toEqual([meta]);
      // A new one needs the check, and so Docker.
      const fresh = await sendPatch('plex', { excluded: [meta, cache] });
      expect(fresh.statusCode).toBe(409);
      expect(fresh.json()).toEqual({ error: { code: 'docker_unreachable' } });
      expect(t.items.get(row.id)!.excluded).toEqual([meta]);
      // The container lost its path: the stored one stays changeable, a new one is refused.
      t.fakeDocker!.setAccess('ok');
      t.fakeDocker!.remove('plex');
      t.dockerCatalog!.dropCache();
      expect((await sendPatch('plex', { excluded: [meta], stopWaitSeconds: 30 })).statusCode).toBe(200);
      expect((await sendPatch('plex', { excluded: [meta, cache] })).statusCode).toBe(404);
      expect((await sendPatch('plex', { excluded: [] })).statusCode).toBe(200);
      expect(t.items.get(row.id)!.excluded).toEqual([]);
    });

    it('notes an expected shrink only when the list grows', async () => {
      await open(['plex']);
      const cache = path.join(appdataOf('plex'), 'Cache');
      const meta = path.join(appdataOf('plex'), 'Metadata');
      expect((await sendPatch('plex', { stopWaitSeconds: 30 })).statusCode).toBe(200);
      const row = t.containers!.byName('plex')!;
      expect((await sendPatch('plex', { excluded: [] })).statusCode).toBe(200);
      expect(expected(row.id)).toBeNull();
      expect((await sendPatch('plex', { excluded: [cache, meta] })).statusCode).toBe(200);
      expect(expected(row.id)).toBe('1');
      t.settings.delete(`shrink-expected:${row.id}`);
      expect((await sendPatch('plex', { excluded: [meta] })).statusCode).toBe(200);
      expect((await sendPatch('plex', { excluded: [meta] })).statusCode).toBe(200);
      expect(expected(row.id)).toBeNull();
      expect((await sendPatch('plex', { excluded: [cache] })).statusCode).toBe(200);
      expect(expected(row.id)).toBe('1');
    });
  });

  it.each([4, 601, 5.5, '60', null])('stopWaitSeconds %j is invalid_input stopWaitSeconds', async (value) => {
    await open();
    const res = await sendPatch('nextcloud', { stopWaitSeconds: value });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'stopWaitSeconds' } });
    expect(t.containers!.byName('nextcloud')).toBeNull();
  });

  it.each([5, 600, 90])('stopWaitSeconds %d is stored', async (value) => {
    await open();
    const res = await sendPatch('nextcloud', { stopWaitSeconds: value });
    expect(res.statusCode).toBe(200);
    expect(res.json().container.stopWaitSeconds).toBe(value);
    expect(t.containers!.settings(t.containers!.byName('nextcloud')!.id)!.stopWaitSeconds).toBe(value);
  });

  it.each([1, 'true', null, {}])('noPathsOk %j is invalid_input noPathsOk', async (value) => {
    await open();
    const res = await sendPatch('nextcloud', { noPathsOk: value });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'noPathsOk' } });
    expect(t.containers!.byName('nextcloud')).toBeNull();
  });

  it('noPathsOk is stored per container in the settings, shown in the answer, and taken back; the schema stays', async () => {
    await open();
    const on = await sendPatch('nextcloud', { noPathsOk: true });
    expect(on.statusCode).toBe(200);
    expect(on.json().container.noPathsOk).toBe(true);
    const row = t.containers!.byName('nextcloud')!;
    expect(t.settings.get('docker_no_paths_ok')).toBe(JSON.stringify([row.id]));
    expect((await dockerItems()).find((entry) => entry.name === 'nextcloud')!.container!.noPathsOk).toBe(true);
    const off = await sendPatch('nextcloud', { noPathsOk: false });
    expect(off.statusCode).toBe(200);
    expect(off.json().container.noPathsOk).toBe(false);
    expect(t.settings.get('docker_no_paths_ok')).toBe('[]');
  });

  it('writing noPathsOk drops ids that are no Docker item any more', async () => {
    await open();
    t.settings.set('docker_no_paths_ok', JSON.stringify(['weg-1']));
    expect((await sendPatch('nextcloud', { noPathsOk: true })).statusCode).toBe(200);
    expect(t.settings.get('docker_no_paths_ok')).toBe(JSON.stringify([t.containers!.byName('nextcloud')!.id]));
  });

  describe('hidden', () => {
    it.each([1, 'true', null, {}])('hidden %j is invalid_input hidden', async (value) => {
      await open();
      const res = await sendPatch('nextcloud', { hidden: value });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'hidden' } });
    });

    it('hides a switched-off container by its name, without making a row, and shows it again', async () => {
      await open();
      const res = await sendPatch('nextcloud', { hidden: true });
      expect(res.statusCode).toBe(200);
      expect(res.json().container.hidden).toBe(true);
      expect(t.settings.get('docker_hidden')).toBe('["nextcloud"]');
      expect(t.containers!.byName('nextcloud')).toBeNull();
      // He has seen it: it is no „neu" any more.
      expect(t.containers!.seenNames()).toContain('nextcloud');
      const items = await dockerItems();
      expect(items.find((entry) => entry.name === 'nextcloud')!.container!.hidden).toBe(true);
      expect(items.find((entry) => entry.name === 'mariadb')!.container!.hidden).toBe(false);
      const back = await sendPatch('nextcloud', { hidden: false });
      expect(back.statusCode).toBe(200);
      expect(back.json().container.hidden).toBe(false);
      expect(t.settings.get('docker_hidden')).toBe('[]');
    });

    it('refuses to hide a switched-on container, also in the same request', async () => {
      await open();
      expect((await sendPatch('nextcloud', { enabled: true })).statusCode).toBe(200);
      const res = await sendPatch('nextcloud', { hidden: true });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'hidden' } });
      const both = await sendPatch('mariadb', { enabled: true, hidden: true });
      expect(both.json()).toEqual({ error: { code: 'invalid_input', field: 'hidden' } });
      expect(t.containers!.byName('mariadb')).toBeNull();
      expect(t.settings.get('docker_hidden')).toBeNull();
    });

    it('switching off and hiding in one request is allowed', async () => {
      await open();
      expect((await sendPatch('nextcloud', { enabled: true })).statusCode).toBe(200);
      const res = await sendPatch('nextcloud', { enabled: false, hidden: true });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ enabled: false, container: { hidden: true } });
    });

    it('switching a hidden container on takes it out of the list, so that it is visible when it is off again', async () => {
      await open();
      await sendPatch('nextcloud', { hidden: true });
      const on = await sendPatch('nextcloud', { enabled: true });
      expect(on.statusCode).toBe(200);
      expect(on.json().container.hidden).toBe(false);
      expect(t.settings.get('docker_hidden')).toBe('[]');
      const off = await sendPatch('nextcloud', { enabled: false });
      expect(off.json().container.hidden).toBe(false);
    });

    it('„diese App" can be hidden and shown, and still cannot be switched on', async () => {
      await open();
      const res = await sendPatch('unraid-backup', { hidden: true });
      expect(res.statusCode).toBe(200);
      expect(res.json().container).toMatchObject({ own: true, hidden: true });
      expect(t.settings.get('docker_hidden')).toBe('["unraid-backup"]');
      expect(t.containers!.byName('unraid-backup')).toBeNull();
      const on = await sendPatch('unraid-backup', { enabled: true, hidden: false });
      expect(on.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
      expect((await sendPatch('unraid-backup', { hidden: false })).statusCode).toBe(200);
    });

    it('an unknown name is not_found and nothing is stored', async () => {
      await open();
      const res = await sendPatch('gibtsnicht', { hidden: true });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'not_found' } });
      expect(t.settings.get('docker_hidden')).toBeNull();
    });

    it('writing drops names Docker no longer has', async () => {
      await open();
      t.settings.set('docker_hidden', JSON.stringify(['weg-1']));
      expect((await sendPatch('nextcloud', { hidden: true })).statusCode).toBe(200);
      expect(t.settings.get('docker_hidden')).toBe('["nextcloud"]');
    });
  });

  it('stores targets and retention', async () => {
    await open();
    const one = localTarget('Eins');
    const two = localTarget('Zwei');
    const res = await sendPatch('nextcloud', { targetIds: [one.id, two.id], retention: { daily: 3, weekly: 2, monthly: 1 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ targetIds: [one.id, two.id], retention: { daily: 3, weekly: 2, monthly: 1 }, enabled: false });
    const cleared = await sendPatch('nextcloud', { retention: null });
    expect(cleared.json().retention).toBeNull();
    const duplicate = await sendPatch('nextcloud', { targetIds: [one.id, one.id] });
    expect(duplicate.json()).toEqual({ error: { code: 'invalid_input', field: 'targetIds' } });
  });

  describe('the first upload over the internet', () => {
    it('asks first: 409 first_upload_confirm with sizeBytes, uploadLimitMbit and targetName', async () => {
      await open();
      const storage = box(20);
      const res = await sendPatch('nextcloud', { targetIds: [storage.id] });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'first_upload_confirm', targetName: 'Storage Box', sizeBytes: null, uploadLimitMbit: 20 } });
      // Nothing was stored, not even the row.
      expect(t.containers!.byName('nextcloud')).toBeNull();
    });

    it('asks when it is switched on with such a target ticked beforehand', async () => {
      await open();
      const storage = box(null);
      t.areas.setDefaultTargets('docker', [storage.id]);
      const res = await sendPatch('nextcloud', { enabled: true });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'first_upload_confirm', targetName: 'Storage Box', sizeBytes: null, uploadLimitMbit: null } });
      expect(t.containers!.byName('nextcloud')).toBeNull();
    });

    it('with confirmedFirstUpload it is stored', async () => {
      await open();
      const storage = box();
      const res = await sendPatch('nextcloud', { targetIds: [storage.id], enabled: true, confirmedFirstUpload: true });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ enabled: true, targetIds: [storage.id] });
      expect(t.containers!.byName('nextcloud')).toMatchObject({ enabled: true, targetIds: [storage.id] });
    });

    it('does not ask for a target that is ticked already, nor for one with a complete first upload', async () => {
      await open();
      const storage = box();
      const row = t.containers!.ensureItem('nextcloud');
      t.items.update(row.id, { targetIds: [storage.id] });
      // Ticked already, container off: stopWait asks nothing, and a retention change neither.
      expect((await sendPatch('nextcloud', { stopWaitSeconds: 30 })).statusCode).toBe(200);
      expect((await sendPatch('nextcloud', { targetIds: [storage.id], retention: null })).statusCode).toBe(200);
      // A complete first upload there: switching on asks nothing.
      t.pairs.ensure(row.id, storage.id);
      t.pairs.update(row.id, storage.id, { firstComplete: true });
      expect((await sendPatch('nextcloud', { enabled: true })).statusCode).toBe(200);
    });

    it('gives the size of the container once it has been backed up', async () => {
      await open();
      const storage = box();
      const row = t.containers!.ensureItem('nextcloud');
      t.items.setSourceState(row.id, { lastSizeBytes: 123_456 });
      const res = await sendPatch('nextcloud', { targetIds: [storage.id] });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({ sizeBytes: 123_456 });
    });

    it('names the first of two such targets in the order of the runs', async () => {
      await open();
      const first = box(null, 'Erste Box');
      const second = box(10, 'Zweite Box');
      const res = await sendPatch('nextcloud', { targetIds: [second.id, first.id] });
      expect(res.json().error).toMatchObject({ code: 'first_upload_confirm', targetName: 'Erste Box' });
    });

    it('never asks for a local target', async () => {
      await open();
      const disk = localTarget();
      const res = await sendPatch('nextcloud', { targetIds: [disk.id], enabled: true });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ enabled: true, targetIds: [disk.id] });
    });
  });

  describe('while Docker does not answer', () => {
    it('is 409 docker_unreachable without a row and with a path; with a row and without a path it works', async () => {
      await open();
      const row = t.containers!.ensureItem('nextcloud');
      const source = path.join(t.sharesRoot, 'appdata', 'nextcloud');
      t.fakeDocker!.setAccess('unreachable');
      t.dockerCatalog!.dropCache();
      const noRow = await sendPatch('mariadb', { enabled: true });
      expect(noRow.statusCode).toBe(409);
      expect(noRow.json()).toEqual({ error: { code: 'docker_unreachable' } });
      expect(t.containers!.byName('mariadb')).toBeNull();
      const withPath = await sendPatch('nextcloud', { path: { source, ticked: false } });
      expect(withPath.statusCode).toBe(409);
      expect(withPath.json()).toEqual({ error: { code: 'docker_unreachable' } });
      expect(t.containers!.settings(row.id)!.pathChoices).toEqual({});
      const plain = await sendPatch('nextcloud', { enabled: true, stopWaitSeconds: 45 });
      expect(plain.statusCode).toBe(200);
      expect(plain.json()).toMatchObject({ enabled: true, container: { stopWaitSeconds: 45, state: 'unknown' } });
    });

    it('is also 409 docker_unreachable when the access is not ok', async () => {
      await open();
      t.fakeDocker!.setAccess('own_unknown');
      t.dockerCatalog!.dropCache();
      const res = await sendPatch('nextcloud', { enabled: true });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'docker_unreachable' } });
    });

    it('is 409 docker_unreachable when the list fails while it is asked', async () => {
      await open();
      t.dockerCatalog!.dropCache();
      t.fakeDocker!.failNext('list', new DockerError('list', 'unreachable'), 2);
      const res = await sendPatch('nextcloud', { enabled: true });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'docker_unreachable' } });
      expect(t.containers!.byName('nextcloud')).toBeNull();
    });

    it('is 409 docker_unreachable without Docker in the app', async () => {
      t = makeApp();
      cookie = await signedIn(t.app);
      const res = await sendPatch('nextcloud', { enabled: true });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'docker_unreachable' } });
    });
  });

  it('an answer carries no environment value and no description', async () => {
    await open([container('nextcloud', { env: ['UB_GEHEIM=ub-test-geheim-1', 'PASSWORD=ub-test-geheim-2'], labels: { 'org.opencontainers.image.description': 'ub-test-geheim-3' } })]);
    const storage = box();
    const texts: string[] = [];
    texts.push((await sendPatch('nextcloud', { enabled: true })).body);
    texts.push((await sendPatch('nextcloud', { targetIds: [storage.id], confirmedFirstUpload: true })).body);
    texts.push((await sendPatch('nextcloud', { stopWaitSeconds: 10 })).body);
    texts.push((await get(t.app, '/api/overview', cookie)).body);
    texts.push(...t.lines);
    for (const text of texts) expect(text).not.toMatch(/ub-test-geheim/);
  });
});

describe('POST /api/docker/seen', () => {
  const docker = async () => (await get(t.app, '/api/overview', cookie)).json().areas[1].docker;

  it('hides the names; intro true ends the introduction', async () => {
    await open(['nextcloud', 'mariadb']);
    // The first look has happened with nextcloud only: mariadb is new, and the introduction stands.
    t.containers!.addSeen(['nextcloud']);
    expect(await docker()).toMatchObject({ intro: true, newNames: ['mariadb'] });
    const res = await post(t.app, '/api/docker/seen', { names: ['mariadb'], intro: true }, cookie);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await docker()).toMatchObject({ intro: false, newNames: [] });
    expect(t.containers!.byName('mariadb')).toBeNull();
  });

  it('hides only the names it gets, each once, and the introduction stays without intro', async () => {
    await open(['nextcloud', 'mariadb', 'plex']);
    t.containers!.addSeen(['nextcloud']);
    const res = await post(t.app, '/api/docker/seen', { names: ['plex', 'plex'] }, cookie);
    expect(res.statusCode).toBe(204);
    expect(t.containers!.seenNames()).toEqual(['nextcloud', 'plex']);
    expect(await docker()).toMatchObject({ intro: true, newNames: ['mariadb'] });
  });

  it.each([
    [{}], [{ names: 'plex' }], [{ names: [1] }], [{ names: ['-x'] }], [{ names: [], intro: false }], [{ names: ['plex', ''] }],
  ])('refuses %j', async (body) => {
    await open();
    const res = await post(t.app, '/api/docker/seen', body, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_input');
  });
});

describe('POST /api/runs with the area docker', () => {
  it('is accepted for the switched-on containers, with the scope of the area', async () => {
    await open();
    expect((await post(t.app, '/api/setup/backup-password', { password: 'mein-backup-passwort' }, cookie)).statusCode).toBe(201);
    const disk = localTarget();
    // Only the answer of the route is looked at here; the run of the containers is the next test.
    const enqueue = vi.spyOn(t.queue, 'enqueue').mockReturnValue('lauf-1');
    expect((await sendPatch('nextcloud', { enabled: true, targetIds: [disk.id] })).statusCode).toBe(200);
    const res = await post(t.app, '/api/runs', { scope: { kind: 'area', area: 'docker' } }, cookie);
    expect(res.statusCode).toBe(202);
    expect(enqueue.mock.calls.map((call) => call[1])).toEqual([{ kind: 'area', area: 'docker' }]);
  });

  it('runs the switched-on containers', { timeout: 120_000 }, async () => {
    await open(['nextcloud', 'mariadb'], { restic: true });
    expect((await post(t.app, '/api/setup/backup-password', { password: 'mein-backup-passwort' }, cookie)).statusCode).toBe(201);
    const location = path.join(t.dataRoot, 'disk1', 'backup');
    fs.mkdirSync(location, { recursive: true });
    const target = await post(t.app, '/api/targets', { name: 'Lokale Platte', location }, cookie);
    expect(target.statusCode).toBe(201);
    const id: string = target.json().id;
    expect((await sendPatch('nextcloud', { enabled: true, targetIds: [id] })).statusCode).toBe(200);
    // The folder of the templates is there and holds none of this container: an info, not the warning of a missing folder.
    fs.mkdirSync(path.join(path.dirname(t.dataRoot), 'templates-user'), { recursive: true });

    const res = await post(t.app, '/api/runs', { scope: { kind: 'area', area: 'docker' } }, cookie);
    expect(res.statusCode).toBe(202);
    await t.queue.idle();
    const [run] = (await get(t.app, '/api/runs', cookie)).json();
    expect(run).toMatchObject({ id: res.json().runId, result: 'ok', itemCount: 1, areas: ['docker'] });
    const steps: RunStep[] = (await get(t.app, `/api/runs/${run.id}`, cookie)).json().steps;
    expect(steps.filter((step) => step.itemName === 'nextcloud').map((step) => step.code)).toEqual(expect.arrayContaining(['container_stopped', 'backup_done', 'container_started']));
    expect(steps.some((step) => step.itemName === 'mariadb')).toBe(false);
    // Nothing is left stopped.
    expect(t.fakeDocker!.stateOf('nextcloud')).toBe('running');
    expect(t.stoppedUnits.list()).toEqual([]);
    const item = (await dockerItems()).find((entry) => entry.name === 'nextcloud')!;
    expect(item.lastBackupAt).not.toBeNull();
  });
});

describe('DELETE of a container through /api/items/:id', () => {
  it('removes the row of a switched-off container and keeps nothing of it', async () => {
    await open();
    const row = t.containers!.ensureItem('nextcloud');
    const res = await del(t.app, `/api/items/${row.id}`, cookie);
    expect(res.statusCode).toBe(204);
    expect(t.containers!.byName('nextcloud')).toBeNull();
    const item = (await dockerItems()).find((entry) => entry.name === 'nextcloud')!;
    expect(item.container).toMatchObject({ configured: false, isNew: false });
  });
});
