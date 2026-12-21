import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HaKeyCreated, HaKeyView, HaStatus } from '../api-types.ts';
import { INSTALL_ID_SETTING } from '../store/app-identity.ts';
import { findIntegrationDir } from './ha-routes.ts';
import { type TestApp, del, get, makeApp, post, signedIn } from './test-helpers.ts';

// Home Assistant (Etappe 20): the status with the key, the key with the session, the integration for everybody.

const opened: TestApp[] = [];
let tmp: string;
let integration: string;

function open(haIntegrationDir?: string | null): TestApp {
  const t = makeApp({ haIntegrationDir: haIntegrationDir === undefined ? integration : haIntegrationDir });
  opened.push(t);
  return t;
}

const asHa = (t: TestApp, key: string | undefined, url = '/api/ha/status') =>
  t.app.inject({ method: 'GET', url, headers: key === undefined ? {} : { authorization: `Bearer ${key}` } });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-ha-routes-'));
  integration = path.join(tmp, 'backup_butler');
  fs.mkdirSync(integration);
  fs.writeFileSync(path.join(integration, 'manifest.json'), '{"version":"0.9.1"}');
  fs.writeFileSync(path.join(integration, '__init__.py'), '# made up');
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map((x) => x.close()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the key routes', () => {
  it('answer 401 without a session, and POST and DELETE need the request header', async () => {
    const t = open();
    expect((await get(t.app, '/api/ha/key')).statusCode).toBe(401);
    expect((await post(t.app, '/api/ha/key')).statusCode).toBe(401);
    expect((await del(t.app, '/api/ha/key')).statusCode).toBe(401);
    const cookie = await signedIn(t.app);
    expect((await t.app.inject({ method: 'POST', url: '/api/ha/key', headers: { cookie } })).statusCode).toBe(403);
  });

  it('show, make and remove the key, and never show it again', async () => {
    const t = open();
    const cookie = await signedIn(t.app);
    const none = await get(t.app, '/api/ha/key', cookie);
    expect(none.headers['cache-control']).toBe('no-store');
    expect(none.json<HaKeyView>()).toEqual({ exists: false, createdAt: null, lastUsedAt: null, integrationVersion: '0.9.1' });

    const made = (await post(t.app, '/api/ha/key', undefined, cookie)).json<HaKeyCreated>();
    expect(made.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.view.exists).toBe(true);
    const shown = await get(t.app, '/api/ha/key', cookie);
    expect(shown.body).not.toContain(made.key);
    expect(t.settings.get('ha_key_hash')).not.toContain(made.key);

    const gone = await del(t.app, '/api/ha/key', cookie);
    expect(gone.json<HaKeyView>().exists).toBe(false);
    expect((await asHa(t, made.key)).statusCode).toBe(401);
  });
});

describe('GET /api/ha/status', () => {
  it('answers 401 ha_key_invalid without a header, with a wrong key and with no key set', async () => {
    const t = open();
    for (const key of [undefined, 'A'.repeat(43), 'kurz']) {
      const res = await asHa(t, key);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: { code: 'ha_key_invalid' } });
    }
    const cookie = await signedIn(t.app);
    await post(t.app, '/api/ha/key', undefined, cookie);
    const wrong = await asHa(t, 'A'.repeat(43));
    expect(wrong.json()).toEqual({ error: { code: 'ha_key_invalid' } });
    const notBearer = await t.app.inject({ method: 'GET', url: '/api/ha/status', headers: { authorization: 'Basic abc' } });
    expect(notBearer.statusCode).toBe(401);
  });

  it('answers 200 with the status for the right key, without a session, and does not store the answer', async () => {
    const t = open();
    t.settings.set(INSTALL_ID_SETTING, 'install-geheim');
    const cookie = await signedIn(t.app);
    const { key } = (await post(t.app, '/api/ha/key', undefined, cookie)).json<HaKeyCreated>();
    const res = await asHa(t, key);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const status = res.json<HaStatus>();
    expect(status).toMatchObject({ api: 1, app: { name: 'Backup Butler', version: '0.1.0', language: 'de' } });
    expect(status.app.id).toMatch(/^[0-9a-f]{32}$/);
    expect(res.body).not.toContain('install-geheim');
    // The key was used: the settings show when.
    expect((await get(t.app, '/api/ha/key', cookie)).json<HaKeyView>().lastUsedAt).not.toBeNull();
  });

  it('tells the last finished runs with their finished backups, and nothing of the steps beyond that', async () => {
    const t = open();
    const cookie = await signedIn(t.app);
    const { key } = (await post(t.app, '/api/ha/key', undefined, cookie)).json<HaKeyCreated>();
    expect((await asHa(t, key)).json<HaStatus>().recent).toEqual([]);

    const id = t.runs.add('schedule', { kind: 'all' });
    t.runs.begin(id, { itemCount: 1, areas: ['folders'] });
    t.runs.addStep(id, {
      itemName: 'Dokumente', level: 'info', code: 'backup_done', detail: null,
      data: { targetName: 'Lokale Platte', newBytes: 120, files: 3, durationSeconds: 2 },
    });
    t.runs.addStep(id, {
      itemName: 'Fotos', level: 'error', code: 'backup_failed', data: { path: '/mnt/user/geheim' },
      detail: 'restic: Fatal: wrong password GEHEIMER-FEHLERTEXT',
    });
    t.runs.finish(id, 'warning', { newBytes: 120, itemCount: 1, areas: ['folders'] });
    t.runs.add('manual', { kind: 'all' }); // waiting: not listed

    const res = await asHa(t, key);
    const { recent } = res.json<HaStatus>();
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({
      kind: 'backup', trigger: 'schedule', what: 'alles', result: 'warning', newBytes: 120, itemCount: 1, areas: ['folders'],
      done: [{ entry: 'Dokumente', destination: 'Lokale Platte', newBytes: 120 }], more: 0,
    });
    expect(res.body).not.toContain('GEHEIMER-FEHLERTEXT');
    expect(res.body).not.toContain('/mnt/user/geheim');
  });

  it('puts nothing of the key into any line of the log', async () => {
    const t = open();
    const cookie = await signedIn(t.app);
    const { key } = (await post(t.app, '/api/ha/key', undefined, cookie)).json<HaKeyCreated>();
    await asHa(t, key);
    await asHa(t, key.slice(1) + 'A');
    expect(t.lines.join('\n')).not.toContain(key);
  });
});

describe('the integration downloads', () => {
  it('need no session and hold the folder under backup_butler/', async () => {
    const t = open();
    const zip = await get(t.app, '/api/ha/integration.zip');
    expect(zip.statusCode).toBe(200);
    expect(zip.headers['content-type']).toBe('application/zip');
    expect(zip.rawPayload.includes(Buffer.from('backup_butler/__init__.py'))).toBe(true);
    expect(zip.rawPayload.includes(Buffer.from('backup_butler/manifest.json'))).toBe(true);
    const tar = await get(t.app, '/api/ha/integration.tar.gz');
    expect(tar.statusCode).toBe(200);
    const text = zlib.gunzipSync(tar.rawPayload).toString('latin1');
    expect(text).toContain('backup_butler/manifest.json');
    expect(text).toContain('# made up');
  });

  it('answer 404 not_found when the folder is missing or holds no manifest, and the version is null', async () => {
    for (const dir of [null, path.join(tmp, 'gibt-es-nicht'), tmp]) {
      const t = open(dir);
      for (const url of ['/api/ha/integration.zip', '/api/ha/integration.tar.gz']) {
        const res = await get(t.app, url);
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({ error: { code: 'not_found' } });
      }
      const cookie = await signedIn(t.app);
      expect((await get(t.app, '/api/ha/key', cookie)).json<HaKeyView>().integrationVersion).toBeNull();
    }
  });
});

describe('findIntegrationDir', () => {
  it('finds the folder of the repository from this folder, or none', () => {
    const found = findIntegrationDir();
    if (found !== null) expect(found.replaceAll('\\', '/')).toMatch(/homeassistant\/custom_components\/backup_butler$/);
    expect(findIntegrationDir(pathToFileURL(path.join(tmp, 'server', 'src', 'http', 'x.ts')).href)).toBeNull();
  });
});
