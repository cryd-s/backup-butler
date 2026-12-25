import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { ServerEvent, TargetView } from '../api-types.ts';
import { fileCall, hangingFileCalls } from '../fs/bounded.ts';
import * as dirents from '../fs/dirents.ts';
import { setStickDir, SKIP_MARKER, writeSkipMarker } from '../fs/paths.ts';
import { HANGING_FILE_CALLS_MAX, LIMITS, testLimits } from '../limits.ts';
import { RcloneClient, RcloneError } from '../rclone/client.ts';
import { googleDriveConfig, TEST_CLIENT } from '../rclone/test-google.test-helper.ts';
import { ResticClient, ResticError, type SnapshotInfo } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { YieldTimeoutError } from '../runs/queue.ts';
import { LOCKS_SUSPECT_SETTING } from '../runs/runner.ts';
import { firstDay, nextDue } from '../schedule/next.ts';
import { EmergencyKeyMissingError } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { AreaStore } from '../store/areas.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { SettingsStore } from '../store/settings.ts';
import { VmStore } from '../store/vms.ts';
import type { RemoteSettings, Target } from '../store/targets.ts';
import { GoogleSignInError } from '../targets/google-signins.ts';
import { SignInError } from '../targets/onedrive-signins.ts';
import { TargetError, type TargetHealth } from '../targets/service.ts';
import { type TestApp, type TestAppOptions, del, get, makeApp, patch, post, signedIn, STAND_IN_GOOGLE } from './test-helpers.ts';

const posix = process.platform !== 'win32';
const BACKUP_PASSWORD = 'mein-backup-passwort';

let t: TestApp;
let app: FastifyInstance;
let cookie: string;

async function open(options: TestAppOptions = {}): Promise<void> {
  t = makeApp(options);
  app = t.app;
  cookie = await signedIn(app);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

async function withBackupPassword(): Promise<void> {
  expect((await post(app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, cookie)).statusCode).toBe(201);
}

/** A folder below the data root, created with its parents. */
function folder(...parts: string[]): string {
  const dir = path.join(t.dataRoot, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A target in the database only; restic never saw it. */
function stored(name: string, location: string): Target {
  return t.targets.add({ name, kind: 'local', location, repoId: name.toLowerCase().padEnd(64, '0') });
}

/** Bytes of all files below `dir`. */
function sizeOf(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? sizeOf(full) : fs.statSync(full).size;
  }
  return total;
}

async function firstTargetAdded(): Promise<boolean> {
  return (await get(app, '/api/state', cookie)).json().firstTargetAdded;
}

describe('targets with restic', { timeout: 120_000 }, () => {
  async function openWithRestic(): Promise<void> {
    await open({ restic: true });
    await withBackupPassword();
  }

  it('adds a target in an empty folder and lists it', async () => {
    await openWithRestic();
    const place = folder('disk1', 'backup');
    const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie);
    expect(res.statusCode).toBe(201);
    // No folder yet, so none ticks it.
    expect(res.json()).toMatchObject({ name: 'Lokale Platte', kind: 'local', place, reachable: true, inUse: false, usedBy: [] });
    expect(res.json()).not.toHaveProperty('location');
    expect(res.json()).toMatchObject({
      id: t.targets.list()[0]!.id,
      usedBytes: null,
      freeBytes: expect.any(Number),
      totalBytes: expect.any(Number),
    });
    expect((await get(app, '/api/targets', cookie)).json()).toHaveLength(1);
    expect((await get(app, '/api/state', cookie)).json().firstTargetAdded).toBe(true);
    expect((await get(app, '/api/targets', cookie)).json()[0]).toMatchObject({ id: res.json().id, reachable: true });
  });

  // restic hashes a password for about a second each time it opens a target: the set-up has opened it, and the answer
  // (and the list right after it) must not wait for two more openings.
  it('answers for a new target from what the set-up found, without a check of its own', async () => {
    await openWithRestic();
    const check = vi.spyOn(t.targetService, 'check');
    const shared = vi.spyOn(t.targetService, 'checkShared');
    const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: folder('disk1', 'backup') }, cookie);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ reachable: true, freeBytes: expect.any(Number), totalBytes: expect.any(Number) });
    expect(res.json().checkedAt).toEqual(expect.any(String));
    expect((await get(app, '/api/targets', cookie)).json()[0]).toMatchObject({ id: res.json().id, reachable: true });
    expect(check).not.toHaveBeenCalled();
    expect(shared).not.toHaveBeenCalled();
  });

  it('reports the three new facts only to a signed-in person', async () => {
    await openWithRestic();
    expect((await post(app, '/api/setup/emergency-key/confirm', undefined, cookie)).statusCode).toBe(204);
    const added = await post(app, '/api/targets', { name: 'Lokale Platte', location: folder('disk1', 'backup') }, cookie);
    expect(added.statusCode).toBe(201);
    expect((await get(app, '/api/state', cookie)).json()).toMatchObject({ backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true });
    expect((await get(app, '/api/state')).json()).toMatchObject({ loggedIn: false, backupPasswordSet: false, emergencyKeyConfirmed: false, firstTargetAdded: false });
  });

  it('keeps the first target remembered after it is removed', async () => {
    await openWithRestic();
    const added = (await post(app, '/api/targets', { name: 'Lokale Platte', location: folder('disk1', 'backup') }, cookie)).json();
    const removed = await del(app, `/api/targets/${added.id}`, cookie);
    expect(removed.statusCode).toBe(204);
    expect((await get(app, '/api/targets', cookie)).json()).toEqual([]);
    expect(await firstTargetAdded()).toBe(true);
  });

  it('makes the first target the target of the folders, and a further one changes nothing', async () => {
    await openWithRestic();
    const entry = t.items.addFolder(folder('user', 'Dokumente'), [], []);
    const first = await post(app, '/api/targets', { name: 'Erste Platte', location: folder('disk1', 'a') }, cookie);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ inUse: true, usedBy: ['Dokumente'] });
    const area = async () => (await get(app, '/api/overview', cookie)).json().areas[0];
    expect((await area()).targets.map((entry: { id: string }) => entry.id)).toEqual([first.json().id]);
    expect((await area()).defaultTargetIds).toEqual([first.json().id]);
    const second = await post(app, '/api/targets', { name: 'Zweite Platte', location: folder('disk2', 'b') }, cookie);
    expect(second.statusCode).toBe(201);
    expect(second.json()).toMatchObject({ inUse: false });
    expect((await area()).targets.map((entry: { name: string }) => entry.name)).toEqual(['Erste Platte']);
    expect(t.items.get(entry.id)!.targetIds).toEqual([first.json().id]);
  });

  it('ticks only the first target there is: a folder that ticks none gets none of a further one, and the next first one again', async () => {
    await openWithRestic();
    const entry = t.items.addFolder(folder('user', 'Dokumente'), [], []);
    const first = (await post(app, '/api/targets', { name: 'Erste Platte', location: folder('disk1', 'a') }, cookie)).json();
    t.items.update(entry.id, { targetIds: [] });
    const second = (await post(app, '/api/targets', { name: 'Zweite Platte', location: folder('disk2', 'b') }, cookie)).json();
    expect(t.items.get(entry.id)!.targetIds).toEqual([]);
    expect(t.areas.defaultTargets('folders')).toEqual([first.id]);
    // Both go, and the next target is the first one again.
    expect((await del(app, `/api/targets/${first.id}`, cookie)).statusCode).toBe(204);
    expect((await del(app, `/api/targets/${second.id}`, cookie)).statusCode).toBe(204);
    const third = (await post(app, '/api/targets', { name: 'Dritte Platte', location: folder('disk3', 'c') }, cookie)).json();
    expect(t.items.get(entry.id)!.targetIds).toEqual([third.id]);
    expect(t.areas.defaultTargets('folders')).toEqual([third.id]);
  });

  it('gives the folders a target that it takes over', async () => {
    await openWithRestic();
    const place = folder('disk1', 'alt');
    const restic = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(t.configDir, 'cache') });
    await restic.init({ location: place, passwordFile: t.secrets.backupPasswordFile() });
    const res = await post(app, '/api/targets', { name: 'Alte Platte', location: place }, cookie);
    expect(res.statusCode).toBe(201);
    expect(t.areas.get('folders').targetIds).toEqual([res.json().id]);
  });

  it('refuses a target made with another password', async () => {
    await openWithRestic();
    const place = folder('disk1', 'fremd');
    const other = path.join(path.dirname(t.configDir), 'anderes-passwort');
    fs.writeFileSync(other, 'anderes-passwort-7');
    const restic = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(t.configDir, 'cache') });
    await restic.init({ location: place, passwordFile: other });
    const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'target_wrong_password' } });
    expect(t.targets.list()).toEqual([]);
    expect(await firstTargetAdded()).toBe(false);
  });
});

describe('adding a target', () => {
  it('needs the backup password first', async () => {
    await open();
    const place = folder('disk1', 'backup');
    const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'backup_password_required' } });
    expect(fs.readdirSync(place)).toEqual([]);
  });

  describe('with a backup password', () => {
    async function openReady(): Promise<void> {
      await open();
      await withBackupPassword();
    }

    const places: Record<string, () => string> = {
      '<nicht leer>': () => {
        const dir = folder('disk1', 'voll');
        fs.writeFileSync(path.join(dir, 'urlaub.jpg'), 'x');
        return dir;
      },
      '<außerhalb>': () => {
        const dir = path.join(path.dirname(t.dataRoot), 'anderswo');
        fs.mkdirSync(dir);
        return dir;
      },
      '<fehlt>': () => path.join(t.dataRoot, 'disk1', 'fehlt'),
      '<leer>': () => folder('disk1', 'leer'),
    };

    it.each([
      ['Lokale Platte', '<nicht leer>', 409, 'target_not_empty'], ['Lokale Platte', '<außerhalb>', 400, 'path_not_allowed'],
      ['Lokale Platte', '<fehlt>', 404, 'path_not_found'], ['', '<leer>', 400, 'invalid_input'],
    ])('answers %j at %s with %d %s', async (name, where, status, code) => {
      await openReady();
      const res = await post(app, '/api/targets', { name, location: places[where]!() }, cookie);
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({ error: code === 'invalid_input' ? { code, field: 'name' } : { code } });
      expect(t.targets.list()).toEqual([]);
      expect(await firstTargetAdded()).toBe(false);
    });

    it.each<[string, { name?: unknown; location?: unknown }, string]>([
      ['no name', { location: '<leer>' }, 'name'],
      ['a name that is not text', { name: 7, location: '<leer>' }, 'name'],
      ['a name of 41 characters', { name: 'x'.repeat(41), location: '<leer>' }, 'name'],
      ['a name of spaces', { name: '   ', location: '<leer>' }, 'name'],
      ['no folder', { name: 'Lokale Platte' }, 'location'],
      ['a folder that is not text', { name: 'Lokale Platte', location: ['/mnt'] }, 'location'],
      ['a folder of 4097 characters', { name: 'Lokale Platte', location: 'x'.repeat(4097) }, 'location'],
    ])('names the field for %s before it touches the disk', async (_, body, field) => {
      await openReady();
      // A missing field stays missing: JSON leaves out undefined.
      const location = body.location === '<leer>' ? places['<leer>']!() : body.location;
      const stat = vi.spyOn(fsp, 'stat');
      const realpath = vi.spyOn(fsp, 'realpath');
      const res = await post(app, '/api/targets', { ...body, location }, cookie);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field } });
      expect(stat).not.toHaveBeenCalled();
      expect(realpath).not.toHaveBeenCalled();
    });

    it('takes a folder of 4096 characters as far as the folder check', async () => {
      await openReady();
      const location = (t.dataRoot + (path.sep + 'x'.repeat(99)).repeat(50)).slice(0, 4096);
      expect(location).toHaveLength(4096);
      const stat = vi.spyOn(fsp, 'stat');
      const res = await post(app, '/api/targets', { name: 'Lokale Platte', location }, cookie);
      // What the disk says about such a path differs between systems; the length is not refused.
      expect(stat).toHaveBeenCalled();
      expect(res.json()).not.toEqual({ error: { code: 'invalid_input', field: 'location' } });
    });

    it('answers a taken name and a place that is added already with 409', async () => {
      await openReady();
      const place = folder('disk1', 'backup');
      stored('Lokale Platte', place);
      const sameName = await post(app, '/api/targets', { name: 'LOKALE PLATTE', location: folder('disk2', 'backup') }, cookie);
      expect(sameName.statusCode).toBe(409);
      expect(sameName.json()).toEqual({ error: { code: 'name_taken' } });
      const samePlace = await post(app, '/api/targets', { name: 'Zweite', location: place }, cookie);
      expect(samePlace.statusCode).toBe(409);
      expect(samePlace.json()).toEqual({ error: { code: 'already_added' } });
    });

    it('answers a missing backup program with internal_error, as it says nothing about the folder, and logs its kind and last line', async () => {
      await openReady();
      const place = folder('disk1', 'backup');
      const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie);
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'internal_error' } });
      // First how far the steps came and how long they took (never the place), then why it failed.
      expect(t.lines).toHaveLength(2);
      expect(t.lines[0]).toMatch(/^Ziel anlegen \(lokal\): abgebrochen nach \d+,\d s \(Ordner prüfen \d+,\d s, Vorlage \d+,\d s, einrichten \d+,\d s\)$/);
      expect(t.lines[0]).not.toContain(place);
      expect(t.lines[1]).toMatch(/^Ziel ließ sich nicht anlegen: not_installed, /);
      expect(t.lines[1]).toContain('ENOENT');
      expect(t.targets.list()).toEqual([]);
      expect(t.areas.get('folders').targetIds).toEqual([]);
      expect(await firstTargetAdded()).toBe(false);
    });

    it.each(['wrong_password', 'repo_missing', 'locked', 'other'] as const)(
      'answers a restic that fails with %s while setting the target up with target_setup_failed',
      async (kind) => {
        await openReady();
        vi.spyOn(t.targetService, 'addLocal').mockRejectedValue(
          new ResticError('init', kind, 1, 'Fatal: create repository at /mnt/disk1/backup failed: read-only file system'),
        );
        const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: folder('disk1', 'backup') }, cookie);
        expect(res.statusCode).toBe(500);
        expect(res.json()).toEqual({ error: { code: 'target_setup_failed' } });
        expect(t.lines).toEqual([
          `Ziel ließ sich nicht anlegen: ${kind}, Fatal: create repository at /mnt/disk1/backup failed: read-only file system`,
        ]);
      },
    );

    it('logs only the last line restic printed, without control characters and cut to 500 characters', async () => {
      await openReady();
      const last = `Fatal: create key in ${'x'.repeat(600)}\u001b[0m\tpermission denied`;
      vi.spyOn(t.targetService, 'addLocal').mockRejectedValue(
        new ResticError('init', 'other', 1, `erste Zeile\n${last}\n`),
      );
      const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: folder('disk1', 'backup') }, cookie);
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'target_setup_failed' } });
      expect(t.lines).toHaveLength(1);
      const line = t.lines[0]!;
      expect(line.startsWith('Ziel ließ sich nicht anlegen: other, Fatal: create key in xxx')).toBe(true);
      expect(line).not.toContain('erste Zeile');
      expect(line).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(line.length).toBe('Ziel ließ sich nicht anlegen: other, '.length + 500);
    });

    it('refuses a place in memory with target_not_on_disk at the folder, and creates nothing', async () => {
      await open({ fileSystemType: async () => 0x01021994 });
      await withBackupPassword();
      const place = folder('disks');
      const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'target_not_on_disk' } });
      expect(fs.readdirSync(place)).toEqual([]);
      expect(t.targets.list()).toEqual([]);
      expect(t.lines).toEqual([]);
      expect(await firstTargetAdded()).toBe(false);
    });

    it('asks for no file system type unless the app is told to', async () => {
      await openReady();
      const statfs = vi.spyOn(fsp, 'statfs');
      const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: folder('disks') }, cookie);
      // As far as restic, which is missing here.
      expect(res.json()).toEqual({ error: { code: 'internal_error' } });
      expect(statfs).not.toHaveBeenCalled();
    });

    it('makes no new key when the key file is gone, and creates nothing', async () => {
      await openReady();
      const keyFile = path.join(t.configDir, 'secrets', 'emergency-key');
      fs.rmSync(keyFile);
      const place = folder('disk1', 'backup');
      const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'emergency_key_missing' } });
      expect(fs.readdirSync(place)).toEqual([]);
      expect((await get(app, '/api/targets', cookie)).json()).toEqual([]);
      expect(await firstTargetAdded()).toBe(false);
      expect(fs.existsSync(keyFile)).toBe(false);
      expect(t.lines).toHaveLength(1);
      expect(t.lines[0]).toContain('POST /api/targets');
      expect(t.lines[0]).toContain(keyFile);
    });

    it('answers a damaged emergency key file with internal_error and does not name the file', async () => {
      await openReady();
      fs.writeFileSync(path.join(t.configDir, 'secrets', 'emergency-key'), 'kaputt');
      const place = folder('disk1', 'backup');
      const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie);
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'internal_error' } });
      expect(t.lines).toEqual(['Unerwarteter Fehler bei POST /api/targets: Error']);
      expect(fs.readdirSync(place)).toEqual([]);
    });
  });
});

describe('listing the targets', () => {
  it('lists the targets with their space, use and state', async () => {
    await open();
    const a = stored('A', folder('disk1', 'a'));
    const b = stored('B', path.join(t.dataRoot, 'disk2', 'b'));
    t.targets.setUsedBytes(a.id, 1234);
    t.targets.setLastPrunedAt(b.id, '2026-12-01T02:05:00.000Z');
    t.items.addFolder(path.join(t.sharesRoot, 'Dokumente'), [], [b.id]);
    const res = await get(app, '/api/targets', cookie);
    expect(res.statusCode).toBe(200);
    // restic is missing here, so neither target can be opened.
    expect(res.json()).toMatchObject([
      { id: a.id, name: 'A', kind: 'local', place: a.location, usedBytes: 1234, lastPrunedAt: null, freeBytes: null, totalBytes: null, reachable: false, inUse: false },
      { id: b.id, name: 'B', kind: 'local', place: b.location, usedBytes: null, lastPrunedAt: '2026-12-01T02:05:00.000Z', freeBytes: null, totalBytes: null, reachable: false, inUse: true },
    ]);
  });

  it('GET targets carries user for storagebox, sftp and nas, null for the others', async () => {
    await open();
    // Etappe 8, Design 2.7: the user fills „Zugang ändern“ beforehand; never a password, never the S3 key.
    const remote = { port: 23, path: 'unraid-backup', auth: 'key' as const };
    t.targets.add({ name: 'Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings: { host: 'u1.your-storagebox.de', user: 'u1-sub1', ...remote } });
    t.targets.add({ name: 'Sftp', kind: 'sftp', repoId: 'c'.repeat(64), settings: { host: 'sftp.example.org', user: 'sicher', ...remote } });
    t.targets.add({
      name: 'Nas', kind: 'nas', repoId: 'd'.repeat(64), settings: { host: 'nas.example.org', port: 445, share: 'backup', user: 'app-nutzer', path: 'u' },
    });
    t.targets.add({
      name: 'S3', kind: 's3', repoId: 'e'.repeat(64),
      settings: { provider: 'other', endpoint: 's3.example.org', region: '', bucket: 'eimer', path: 'u', bucketLookup: 'auto' },
    });
    t.targets.add({ name: 'OneDrive', kind: 'onedrive', repoId: 'f'.repeat(64), settings: { path: 'U', driveId: 'abc123', driveType: 'personal' }, signin: 'ok' });
    t.targets.add({ name: 'Google', kind: 'gdrive', repoId: '1'.repeat(64), settings: { path: 'U' }, signin: 'ok' });
    stored('Lokal', folder('disk1', 'lokal'));
    t.targets.add({ name: 'Usb', kind: 'usb', location: folder('disks', 'usb1', 'b'), repoId: '2'.repeat(64) });
    // No target is reached for this: the check of each answers at once.
    vi.spyOn(t.targetService, 'checkShared').mockResolvedValue({ reachable: true, freeBytes: null, totalBytes: null });
    const res = await get(app, '/api/targets', cookie);
    expect(res.statusCode).toBe(200);
    const users = Object.fromEntries((res.json() as { name: string; user: unknown }[]).map((view) => [view.name, view.user]));
    expect(users).toEqual({
      Box: 'u1-sub1', Sftp: 'sicher', Nas: 'app-nutzer', S3: null, OneDrive: null, Google: null, Lokal: null, Usb: null,
    });
  });

  it('GET targets carries kinds for folders, docker and vms, each like the target (R9)', async () => {
    await open();
    const a = stored('A', folder('disk1', 'a'));
    t.targets.setSchedule(a.id, { kind: 'daily', time: '03:00' }, null);
    t.targets.setRetention(a.id, { daily: 5, weekly: 3, monthly: 2 });
    const documents = t.items.addFolder(path.join(t.sharesRoot, 'Dokumente'), [], [a.id]);
    t.items.addFolder(path.join(t.sharesRoot, 'Fotos'), [], [a.id]);
    t.items.update(documents.id, { retention: { daily: 1, weekly: 1, monthly: 1 } });
    vi.spyOn(t.targetService, 'checkShared').mockResolvedValue({ reachable: true, freeBytes: null, totalBytes: null });
    const view = (await get(app, '/api/targets', cookie)).json()[0] as TargetView;
    expect(Object.keys(view.kinds)).toEqual(['folders', 'docker', 'vms']);
    for (const kind of ['folders', 'docker', 'vms'] as const) {
      // Nothing of its own; what takes effect is what the target says.
      expect(view.kinds[kind]).toMatchObject({
        schedule: null, effectiveSchedule: { kind: 'daily', time: '03:00' }, nextDueAt: view.nextDueAt,
        retention: null, effectiveRetention: { daily: 5, weekly: 3, monthly: 2 },
      });
    }
    expect(view.kinds.folders.usedBy.sort()).toEqual(['Dokumente', 'Fotos']);
    expect(view.kinds.folders.ownRetentionItems).toEqual(['Dokumente']);
    expect(view.kinds.docker.usedBy).toEqual([]);
    expect(view.kinds.vms.usedBy).toEqual([]);
  });

  it('lists nothing before the first target', async () => {
    await open();
    expect((await get(app, '/api/targets', cookie)).json()).toEqual([]);
  });

  it('GET /api/targets gives copyFit at every target', async () => {
    await open();
    const a = stored('A', folder('disk1', 'a'));
    const b = stored('B', folder('disk1', 'b'));
    const c = stored('C', folder('disk1', 'c'));
    t.targets.setChunkerPolynomial(a.id, 'abc123');
    t.targets.setChunkerPolynomial(b.id, 'def456');
    // A switched-on container copies from A (its source) into B and C; a folder counts for nothing.
    const db = openDatabase(t.configDir);
    try {
      const entry = new ContainerStore(db).ensureItem('nextcloud');
      new ItemStore(db).update(entry.id, { enabled: true, targetIds: [a.id, b.id, c.id] });
    } finally {
      db.close();
    }
    t.items.addFolder(path.join(t.sharesRoot, 'Dokumente'), [], [b.id]);
    const res = await get(app, '/api/targets', cookie);
    expect(res.statusCode).toBe(200);
    const views = res.json() as { id: string; copyFit: unknown }[];
    expect(views.map((view) => [view.id, view.copyFit])).toEqual([
      [a.id, []],
      [b.id, [{ sourceName: 'A', fits: false }]],
      [c.id, [{ sourceName: 'A', fits: null }]],
    ]);
  });

  it('checks the targets side by side and shows one whose check fails as not reachable', async () => {
    await open();
    const [a, b, c] = ['A', 'B', 'C'].map((name) => stored(name, folder(name)));
    const events: string[] = [];
    vi.spyOn(t.targetService, 'checkShared').mockImplementation(async (id) => {
      events.push(`start ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push(`end ${id}`);
      if (id === b!.id) throw new Error('kaputt, mit /geheimer/pfad');
      return { reachable: true, freeBytes: 10, totalBytes: 20 };
    });
    const res = await get(app, '/api/targets', cookie);
    expect(res.statusCode).toBe(200);
    expect(events.slice(0, 3)).toEqual([`start ${a!.id}`, `start ${b!.id}`, `start ${c!.id}`]);
    expect(res.json().map((v: { name: string; reachable: boolean; freeBytes: number | null; totalBytes: number | null }) => [v.name, v.reachable, v.freeBytes, v.totalBytes]))
      .toEqual([['A', true, 10, 20], ['B', false, null, null], ['C', true, 10, 20]]);
    expect(t.lines).toEqual(['Ziel ließ sich nicht prüfen: Error']);
  });

  /** Holds every `fsp.stat` of `place` until the test lets it go; counts them. */
  function holdStat(place: string): { release: () => void; stats: () => number } {
    const stat = fsp.stat.bind(fsp);
    const gate = Promise.withResolvers<void>();
    let stats = 0;
    vi.spyOn(fsp, 'stat').mockImplementation((async (p: unknown, ...rest: unknown[]) => {
      if (p === place) {
        stats += 1;
        await gate.promise;
      }
      return (stat as (...args: unknown[]) => Promise<unknown>)(p, ...rest);
    }) as never);
    return { release: () => gate.resolve(), stats: () => stats };
  }

  it('starts one check of a never checked target for loads that come while it is out, and none after it within a minute', async () => {
    await open();
    const a = stored('A', folder('disk1', 'a'));
    const held = holdStat(a.location);
    const shared = vi.spyOn(t.targetService, 'checkShared');
    const first = get(app, '/api/targets', cookie);
    const second = get(app, '/api/targets', cookie);
    await vi.waitFor(() => expect(shared).toHaveBeenCalledTimes(2));
    expect(held.stats()).toBe(1);
    held.release();
    const [one, two] = await Promise.all([first, second]);
    expect(one.statusCode).toBe(200);
    expect(two.json()).toEqual(one.json());
    expect(held.stats()).toBe(1);

    // Etappe 13 (A3): what that check found is younger than a minute: the list answers from it and checks nothing.
    const third = await get(app, '/api/targets', cookie);
    expect(third.statusCode).toBe(200);
    expect(third.json()).toEqual(one.json());
    expect(held.stats()).toBe(1);
    expect(shared).toHaveBeenCalledTimes(2);
  });

  it('Etappe 13 (A3): a never checked target is waited for, and its view says when its check was made', async () => {
    await open();
    const a = stored('A', folder('disk1', 'a'));
    const held = holdStat(a.location);
    let settled = false;
    const answer = get(app, '/api/targets', cookie).then((res) => {
      settled = true;
      return res;
    });
    await vi.waitFor(() => expect(held.stats()).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    const before = Date.now();
    held.release();
    const res = await answer;
    expect(res.statusCode).toBe(200);
    // restic is missing here: not reachable.
    const [view] = res.json() as TargetView[];
    expect(view).toMatchObject({ id: a.id, reachable: false, checking: false });
    expect(Date.parse(view!.checkedAt!)).toBeGreaterThanOrEqual(before - 1_000);
  });

  it('Etappe 13 (A3): with a remembered health older than a minute it answers at once, with checking and the old numbers, and starts one check', async () => {
    await open();
    const a = stored('A', folder('disk1', 'a'));
    const at = new Date(Date.now() - 120_000).toISOString();
    t.targets.recordCheck(a.id, { kind: 'reachable', freeBytes: 10, totalBytes: 20 }, at);
    // The check it starts does not settle while the test looks.
    const held = holdStat(a.location);
    const shared = vi.spyOn(t.targetService, 'checkShared');
    const res = await get(app, '/api/targets', cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject([{ id: a.id, reachable: true, freeBytes: 10, totalBytes: 20, checkedAt: at, checking: true }]);
    expect(shared).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(held.stats()).toBe(1));

    // A second load while the check is out starts no second one.
    expect((await get(app, '/api/targets', cookie)).json()).toMatchObject([{ id: a.id, checkedAt: at, checking: true }]);
    expect(shared).toHaveBeenCalledTimes(1);
    expect(held.stats()).toBe(1);

    // Once it has answered (restic is missing here: not reachable), the list says what it found, and checks nothing.
    held.release();
    await vi.waitFor(() => expect(t.targetService.checkingNow(a.id)).toBe(false));
    const after = (await get(app, '/api/targets', cookie)).json() as TargetView[];
    expect(after).toMatchObject([{ id: a.id, reachable: false, checking: false }]);
    expect(Date.parse(after[0]!.checkedAt!)).toBeGreaterThan(Date.parse(at));
    expect(shared).toHaveBeenCalledTimes(1);
  });

  it('Etappe 13 (A3): a check that never settles does not hold the list, and its failure is caught', async () => {
    await open();
    const a = stored('A', folder('disk1', 'a'));
    const b = stored('B', folder('disk1', 'b'));
    const at = new Date(Date.now() - 120_000).toISOString();
    t.targets.recordCheck(a.id, { kind: 'reachable', freeBytes: 10, totalBytes: 20 }, at);
    t.targets.recordCheck(b.id, { kind: 'unreachable' }, at);
    const shared = vi.spyOn(t.targetService, 'checkShared').mockImplementation((id) =>
      (id === a.id ? new Promise<TargetHealth>(() => {}) : Promise.reject(new Error('kaputt, mit /geheimer/pfad'))));
    const res = await get(app, '/api/targets', cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject([
      { id: a.id, reachable: true, freeBytes: 10, totalBytes: 20, checkedAt: at },
      { id: b.id, reachable: false, checkedAt: at },
    ]);
    expect(shared).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(t.lines).toEqual(['Ziel ließ sich nicht prüfen: Error']));
  });

  it('Etappe 13 (A3, Nachbesserung Fix 1): a usb disk or a NAS this service has not checked yet is waited for, though its row was checked', async () => {
    await open();
    const usb = t.targets.add({ name: 'Usb', kind: 'usb', location: folder('disks', 'usb1', 'b'), repoId: '2'.repeat(64) });
    const nas = t.targets.add({
      name: 'Nas', kind: 'nas', repoId: 'd'.repeat(64), settings: { host: 'nas.example.org', port: 445, share: 'backup', user: 'app-nutzer', path: 'u' },
    });
    const at = new Date(Date.now() - 120_000).toISOString();
    for (const one of [usb, nas]) t.targets.recordCheck(one.id, { kind: 'reachable', freeBytes: 10, totalBytes: 20 }, at);
    const answers = new Map([usb, nas].map((one) => [one.id, Promise.withResolvers<TargetHealth>()]));
    const shared = vi.spyOn(t.targetService, 'checkShared').mockImplementation((id) => answers.get(id)!.promise);
    let settled = false;
    const answer = get(app, '/api/targets', cookie).then((res) => {
      settled = true;
      return res;
    });
    await vi.waitFor(() => expect(shared).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    for (const one of answers.values()) one.resolve({ reachable: false, freeBytes: null, totalBytes: null });
    const res = await answer;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject([
      { id: usb.id, reachable: false, freeBytes: null, checking: false },
      { id: nas.id, reachable: false, freeBytes: null, checking: false },
    ]);
    expect(shared).toHaveBeenCalledTimes(2);
  });

  it('Etappe 13 (A3): a remembered health younger than a minute starts no check', async () => {
    await open();
    const a = stored('A', folder('disk1', 'a'));
    const at = new Date(Date.now() - 10_000).toISOString();
    t.targets.recordCheck(a.id, { kind: 'refused', problem: 'auth' }, at);
    const shared = vi.spyOn(t.targetService, 'checkShared');
    const res = await get(app, '/api/targets', cookie);
    expect(res.json()).toMatchObject([{ id: a.id, reachable: false, checkedAt: at, checking: false }]);
    expect(shared).not.toHaveBeenCalled();
  });

  it('checks a target it has just set up with a check of its own, not a shared one', async () => {
    await open();
    const place = folder('disk1', 'backup');
    vi.spyOn(t.targetService, 'addLocal').mockImplementation(async (name) => stored(name, place));
    const shared = vi.spyOn(t.targetService, 'checkShared');
    const direct = vi.spyOn(t.targetService, 'check');
    expect((await post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie)).statusCode).toBe(201);
    expect(direct).toHaveBeenCalledTimes(1);
    expect(shared).not.toHaveBeenCalled();
  });
});

describe('removing a target', () => {
  it('removes a target and keeps one that is in use', async () => {
    await open();
    const a = stored('A', folder('disk1', 'a'));
    const b = stored('B', folder('disk1', 'b'));
    t.items.addFolder(path.join(t.sharesRoot, 'Dokumente'), [], [b.id]);
    const events: ServerEvent[] = [];
    t.events.on((event) => events.push(event));
    const removed = await del(app, `/api/targets/${a.id}`, cookie);
    expect(removed.statusCode).toBe(204);
    expect(removed.body).toBe('');
    // Etappe 13: who keeps something of a target (the file lists of its states, a walk at work) lets it go now.
    expect(events).toEqual([{ type: 'changed', what: 'targets' }]);
    const inUse = await del(app, `/api/targets/${b.id}`, cookie);
    expect(inUse.statusCode).toBe(409);
    expect(inUse.json()).toEqual({ error: { code: 'target_in_use' } });
    const unknown = await del(app, `/api/targets/${a.id}`, cookie);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: { code: 'not_found' } });
    expect(t.targets.list().map((x) => x.id)).toEqual([b.id]);
    expect(fs.existsSync(a.location)).toBe(true);
    // A removal that was refused changed nothing.
    expect(events).toHaveLength(1);
  });
});

describe('browsing', () => {
  async function openShares(): Promise<void> {
    await open();
    for (const name of ['Medien', 'Dokumente', 'Fotos']) fs.mkdirSync(path.join(t.sharesRoot, name));
    fs.mkdirSync(path.join(t.sharesRoot, 'Dokumente', 'Steuern'));
    fs.writeFileSync(path.join(t.sharesRoot, 'notiz.txt'), 'x');
  }

  const browse = (query: string) => get(app, `/api/browse?${query}`, cookie);
  const pathQuery = (root: string, dir: string) => `root=${root}&path=${encodeURIComponent(dir)}`;

  it('browses the shares and refuses to leave them', async () => {
    await openShares();
    const sharesRoot = t.sharesRoot;
    const dataRoot = t.dataRoot;
    const top = (await get(app, '/api/browse?root=shares', cookie)).json();
    expect(top).toMatchObject({ root: 'shares', path: sharesRoot, parent: null });
    expect(top.entries.map((e: { name: string }) => e.name)).toEqual(['Dokumente', 'Fotos', 'Medien']);
    const sub = (await get(app, `/api/browse?root=shares&path=${encodeURIComponent(path.join(sharesRoot, 'Dokumente'))}`, cookie)).json();
    expect(sub.parent).toBe(sharesRoot);
    expect((await get(app, `/api/browse?root=shares&path=${encodeURIComponent(dataRoot)}`, cookie)).statusCode).toBe(400);
    expect((await get(app, '/api/browse?root=anderes', cookie)).statusCode).toBe(400);
  });

  it('lists a folder on a pool under the data root, which the shares refuse (a container on /mnt/<pool>/appdata)', async () => {
    await openShares();
    const kometa = folder('highspeed', 'appdata', 'kometa');
    fs.mkdirSync(path.join(kometa, 'config'));
    expect((await browse(pathQuery('shares', kometa))).statusCode).toBe(400);
    const res = await browse(pathQuery('data', kometa));
    expect(res.statusCode).toBe(200);
    expect(res.json().entries).toEqual([{ name: 'config', path: path.join(kometa, 'config') }]);
  });

  it('lists the stick of Unraid and folders in it under both roots, and nothing beside it (Etappe 21)', async () => {
    await openShares();
    const place = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-stick-')));
    const stick = path.join(place, 'boot');
    fs.mkdirSync(path.join(stick, 'config', 'plugins'), { recursive: true });
    fs.symlinkSync(place, path.join(stick, 'raus'));
    try {
      expect((await browse(pathQuery('data', stick))).statusCode).toBe(400);
      setStickDir(stick);
      for (const root of ['shares', 'data']) {
        const top = (await browse(pathQuery(root, stick))).json();
        expect(top).toMatchObject({ path: stick, parent: null, entries: [{ name: 'config', path: path.join(stick, 'config') }] });
        const sub = (await browse(pathQuery(root, path.join(stick, 'config')))).json();
        expect(sub).toMatchObject({ parent: stick, entries: [{ name: 'plugins' }] });
        for (const bad of [place, path.join(stick, '..'), path.join(stick, 'raus')]) {
          expect((await browse(pathQuery(root, bad))).statusCode).toBe(400);
        }
      }
    } finally {
      setStickDir(null);
      fs.rmSync(place, { recursive: true, force: true });
    }
  });

  it('marks the appdata folder itself among the shares, and only there (Etappe 17)', async () => {
    await openShares();
    folder('user', 'appdata', 'plex');
    const marked = { name: 'appdata', path: path.join(t.sharesRoot, 'appdata'), appdataRoot: true };
    const top = (await browse('root=shares')).json();
    expect(top.entries).toContainEqual(marked);
    expect(top.entries.filter((entry: { appdataRoot?: boolean }) => entry.appdataRoot !== undefined)).toEqual([marked]);
    // A folder in it is a folder as any other.
    const inside = (await browse(pathQuery('shares', path.join(t.sharesRoot, 'appdata')))).json();
    expect(inside.entries).toEqual([{ name: 'plex', path: path.join(t.sharesRoot, 'appdata', 'plex') }]);
    // The picker of a target's folder is told nothing.
    const data = (await browse(pathQuery('data', t.sharesRoot))).json();
    expect(data.entries).toContainEqual({ name: 'appdata', path: path.join(t.sharesRoot, 'appdata') });
  });

  it('answers with the cleaned path, the folder above and the subfolders', async () => {
    await openShares();
    const res = await browse(pathQuery('shares', `${t.sharesRoot}${path.sep}Fotos${path.sep}..${path.sep}Dokumente${path.sep}`));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      root: 'shares',
      path: path.join(t.sharesRoot, 'Dokumente'),
      parent: t.sharesRoot,
      entries: [{ name: 'Steuern', path: path.join(t.sharesRoot, 'Dokumente', 'Steuern') }],
    });
    const deeper = (await browse(pathQuery('shares', path.join(t.sharesRoot, 'Dokumente', 'Steuern')))).json();
    expect(deeper).toMatchObject({ parent: path.join(t.sharesRoot, 'Dokumente'), entries: [] });
    const top = (await browse(pathQuery('shares', t.sharesRoot))).json();
    expect(top).toMatchObject({ path: t.sharesRoot, parent: null });
  });

  it('browses the data folder of the server', async () => {
    await openShares();
    folder('disk1', 'backup');
    const top = (await browse('root=data')).json();
    expect(top).toEqual({
      root: 'data',
      path: t.dataRoot,
      parent: null,
      entries: [
        { name: 'disk1', path: path.join(t.dataRoot, 'disk1') },
        { name: 'user', path: t.sharesRoot },
      ],
    });
    const sub = (await browse(pathQuery('data', path.join(t.dataRoot, 'disk1')))).json();
    expect(sub).toMatchObject({ path: path.join(t.dataRoot, 'disk1'), parent: t.dataRoot });
  });

  it('answers a missing folder and a file with path_not_found', async () => {
    await openShares();
    for (const dir of [path.join(t.sharesRoot, 'fehlt'), path.join(t.sharesRoot, 'notiz.txt')]) {
      const res = await browse(pathQuery('shares', dir));
      expect(res.statusCode, dir).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
    }
    expect(t.lines).toEqual([]);
  });

  it('refuses a path outside the root and a relative path with path_not_allowed', async () => {
    await openShares();
    for (const dir of [t.dataRoot, path.join(t.sharesRoot, '..', 'disk1'), 'Dokumente', `${t.sharesRoot}\u0000x`]) {
      const res = await browse(pathQuery('shares', dir));
      expect(res.statusCode, dir).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'path_not_allowed' } });
    }
  });

  it.each([
    ['an unknown root', 'root=anderes'],
    ['no root', `path=${encodeURIComponent('/mnt/user')}`],
    ['two roots', 'root=shares&root=data'],
    ['two paths', 'root=shares&path=a&path=b'],
    ['a path of 4097 characters', `root=shares&path=${'x'.repeat(4097)}`],
  ])('answers %s with invalid_input', async (_, query) => {
    await openShares();
    const res = await browse(query);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input' } });
  });

  it('answers a folder it cannot read with path_not_found and logs the code', async () => {
    await openShares();
    vi.spyOn(dirents, 'readDirents').mockRejectedValueOnce(
      Object.assign(new Error(`EACCES: permission denied, scandir '${t.sharesRoot}'`), { code: 'EACCES', syscall: 'scandir' }),
    );
    const res = await browse('root=shares');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
    expect(t.lines).toEqual(['Ordner ließ sich nicht lesen: EACCES']);
  });

  it.runIf(posix && process.getuid?.() !== 0)('answers a folder without read permission with path_not_found', async () => {
    await openShares();
    const locked = path.join(t.sharesRoot, 'Dokumente');
    fs.chmodSync(locked, 0o000);
    try {
      const res = await browse(pathQuery('shares', locked));
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
      expect(t.lines).toEqual(['Ordner ließ sich nicht lesen: EACCES']);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  it.runIf(posix)('answers a link loop with path_not_found and leaves links out of the list', async () => {
    await openShares();
    fs.symlinkSync('schleife-b', path.join(t.sharesRoot, 'schleife-a'));
    fs.symlinkSync('schleife-a', path.join(t.sharesRoot, 'schleife-b'));
    const res = await browse(pathQuery('shares', path.join(t.sharesRoot, 'schleife-a')));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
    expect(t.lines).toEqual(['Ordner ließ sich nicht lesen: ELOOP']);
    const top = (await browse('root=shares')).json();
    expect(top.entries.map((e: { name: string }) => e.name)).toEqual(['Dokumente', 'Fotos', 'Medien']);
  });
});

describe('making a folder for a target', () => {
  /** The share `Backups`, two levels below the data root as /mnt/user/Backups: the first place a folder may be made. */
  function share(): string {
    return folder('user', 'Backups');
  }

  const make = (body: object) => post(app, '/api/folders', body, cookie);

  it('makes the folder, answers with its entry of the listing, and the listing shows it', async () => {
    await open();
    const parent = share();
    const res = await make({ root: 'data', path: parent, name: 'unraid-backup' });
    expect(res.statusCode).toBe(201);
    const made = path.join(parent, 'unraid-backup');
    expect(res.json()).toEqual({ name: 'unraid-backup', path: made });
    expect(fs.statSync(made).isDirectory()).toBe(true);
    const listing = await get(app, `/api/browse?root=data&path=${encodeURIComponent(parent)}`, cookie);
    expect(listing.json().entries).toEqual([res.json()]);
    expect(t.lines).toEqual([]);
  });

  it.runIf(posix)('makes the folder for the owner alone', async () => {
    await open();
    const res = await make({ root: 'data', path: share(), name: 'unraid-backup' });
    expect(res.statusCode).toBe(201);
    expect(fs.statSync(res.json().path).mode & 0o777).toBe(0o700);
  });

  it.runIf(posix)('makes the folder for the owner alone under the umask 022 and 077', async () => {
    await open();
    const parent = share();
    for (const mask of [0o022, 0o077]) {
      const before = process.umask(mask);
      try {
        const res = await make({ root: 'data', path: parent, name: `umask-${mask.toString(8)}` });
        expect(res.statusCode).toBe(201);
        expect(fs.statSync(res.json().path).mode & 0o777, mask.toString(8)).toBe(0o700);
      } finally {
        process.umask(before);
      }
    }
  });

  it('makes the folder with mode 0700 in one call, without parents and without chmod afterwards', async () => {
    await open();
    const parent = share();
    const mkdir = vi.spyOn(fsp, 'mkdir');
    const chmod = vi.spyOn(fsp, 'chmod');
    const res = await make({ root: 'data', path: parent, name: 'unraid-backup' });
    expect(res.statusCode).toBe(201);
    const made = path.join(parent, 'unraid-backup');
    expect(mkdir.mock.calls).toEqual([[made, { mode: 0o700 }]]);
    // chmod by path would follow a link put in the folder's place meanwhile.
    expect(chmod).not.toHaveBeenCalled();
  });

  it('makes the folder a level deeper too, and on a disk as in a share', async () => {
    await open();
    const deeper = folder('user', 'Backups', 'Server');
    expect((await make({ root: 'data', path: deeper, name: 'neu' })).statusCode).toBe(201);
    const disk = folder('disk1', 'Backups');
    expect((await make({ root: 'data', path: disk, name: 'neu' })).statusCode).toBe(201);
    expect(fs.readdirSync(deeper)).toEqual(['neu']);
    expect(fs.readdirSync(disk)).toEqual(['neu']);
  });

  it('makes the name NFC and takes 100 characters', async () => {
    await open();
    const parent = share();
    // 100 decomposed umlauts, 200 code units: NFC makes 100 characters of it.
    const res = await make({ root: 'data', path: parent, name: 'a\u0308'.repeat(100) });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ name: '\u00e4'.repeat(100), path: path.join(parent, '\u00e4'.repeat(100)) });
    expect(fs.readdirSync(parent)).toEqual(['\u00e4'.repeat(100)]);
    expect((await make({ root: 'data', path: parent, name: 'x'.repeat(100) })).statusCode).toBe(201);
  });

  it.each<[string, unknown]>([
    ['no name', undefined],
    ['a name that is not text', 7],
    ['an empty name', ''],
    ['.', '.'],
    ['..', '..'],
    ['a slash', 'a/b'],
    ['a backslash', 'a\\b'],
    ['a leading dot', '.versteckt'],
    ['a leading space', ' Backup'],
    ['a trailing space', 'Backup '],
    ['a trailing tab', 'Backup\t'],
    ['a NUL character', 'a\u0000b'],
    ['a control character', 'a\u001fb'],
    ['DEL', 'a\u007fb'],
    ['a line break', 'a\nb'],
    ['101 characters', 'x'.repeat(101)],
    // 100 characters, but 400 bytes in UTF-8: more than a Linux file system takes in one name.
    ['100 characters of four bytes each', String.fromCodePoint(0x1f4c1).repeat(100)],
    ['a lone surrogate', 'a\ud800b'],
  ])('refuses %s with invalid_input at the name and makes nothing', async (_, name) => {
    await open();
    const parent = share();
    const stat = vi.spyOn(fsp, 'stat');
    const res = await make({ root: 'data', path: parent, name });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    // Before the disk is asked anything.
    expect(stat).not.toHaveBeenCalled();
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it('refuses the shares, which hold the folders to back up, with path_not_allowed', async () => {
    await open();
    const parent = folder('user', 'Dokumente', 'Steuer');
    const res = await make({ root: 'shares', path: parent, name: 'neu' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'path_not_allowed' } });
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it.each<[string, object, string]>([
    ['an unknown root', { root: 'anderes' }, 'root'],
    ['no root', { root: undefined }, 'root'],
    ['no path', { path: undefined }, 'path'],
    ['a path that is not text', { path: ['/mnt/user/Backups'] }, 'path'],
    ['a path of 4097 characters', { path: 'x'.repeat(4097) }, 'path'],
  ])('refuses %s with invalid_input', async (_, change, field) => {
    await open();
    const parent = share();
    const res = await make({ root: 'data', path: parent, name: 'neu', ...change });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field } });
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it('refuses a folder outside the data root and a relative path with path_not_allowed', async () => {
    await open();
    const outside = path.join(path.dirname(t.dataRoot), 'anderswo', 'Backups');
    fs.mkdirSync(outside, { recursive: true });
    for (const dir of [outside, path.join(t.dataRoot, '..', 'anderswo', 'Backups'), path.join('user', 'Backups')]) {
      const res = await make({ root: 'data', path: dir, name: 'neu' });
      expect(res.statusCode, dir).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'path_not_allowed' } });
    }
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('answers a folder that is not there and a file with path_not_found', async () => {
    await open();
    const parent = share();
    fs.writeFileSync(path.join(parent, 'notiz.txt'), 'x');
    for (const dir of [path.join(parent, 'fehlt'), path.join(parent, 'notiz.txt')]) {
      const res = await make({ root: 'data', path: dir, name: 'neu' });
      expect(res.statusCode, dir).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
    }
    expect(fs.readdirSync(parent)).toEqual(['notiz.txt']);
    expect(t.lines).toEqual([]);
  });

  it('refuses the data root and a folder one level below it with folder_not_here', async () => {
    await open();
    const disk = folder('disk1');
    // /mnt is memory; in /mnt/user, /mnt/disk1 or a pool every new folder is a new share.
    for (const dir of [t.dataRoot, t.dataRoot + path.sep, t.sharesRoot, disk, path.join(share(), '..')]) {
      const before = fs.readdirSync(dir);
      const res = await make({ root: 'data', path: dir, name: 'neu' });
      expect(res.statusCode, dir).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'folder_not_here' } });
      expect(fs.readdirSync(dir)).toEqual(before);
    }
  });

  // Junctions on Windows (no admin rights needed), symbolic links elsewhere.
  it('refuses a folder two levels down that is a link to one level down', async () => {
    await open();
    const link = path.join(share(), 'kurz');
    fs.symlinkSync(t.sharesRoot, link, 'junction');
    const res = await make({ root: 'data', path: link, name: 'neu' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'folder_not_here' } });
    expect(fs.existsSync(path.join(t.sharesRoot, 'neu'))).toBe(false);
  });

  // The other half: only the path as written is too shallow, the real one would be deep enough.
  it('refuses a folder one level down that is a link to two levels down', async () => {
    await open();
    const deep = share();
    const link = path.join(t.dataRoot, 'kurz');
    fs.symlinkSync(deep, link, 'junction');
    const res = await make({ root: 'data', path: link, name: 'neu' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'folder_not_here' } });
    expect(fs.readdirSync(deep)).toEqual([]);
  });

  it('refuses a marked folder and a folder inside one with folder_in_target', async () => {
    await open();
    const target = folder('user', 'Backups', 'ziel');
    const inside = folder('user', 'Backups', 'ziel', 'innen');
    writeSkipMarker(target);
    for (const dir of [target, inside]) {
      const res = await make({ root: 'data', path: dir, name: 'neu' });
      expect(res.statusCode, dir).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'folder_in_target' } });
    }
    expect(fs.readdirSync(target).sort()).toEqual([SKIP_MARKER, 'innen'].sort());
    expect(fs.readdirSync(inside)).toEqual([]);
  });

  it('refuses a folder reached through a link into a marked folder with folder_in_target', async () => {
    await open();
    const target = folder('user', 'Backups', 'ziel');
    const inside = folder('user', 'Backups', 'ziel', 'innen');
    writeSkipMarker(target);
    const link = path.join(folder('user', 'Ablage'), 'verweis');
    fs.symlinkSync(inside, link, 'junction');
    const res = await make({ root: 'data', path: link, name: 'neu' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'folder_in_target' } });
    expect(fs.readdirSync(inside)).toEqual([]);
  });

  // The other half: only the path as written passes the marker, the real one has none above it.
  it('refuses a folder reached through a marked folder by its given path with folder_in_target', async () => {
    await open();
    const target = folder('user', 'Backups', 'ziel');
    writeSkipMarker(target);
    const elsewhere = folder('user', 'Ablage');
    const link = path.join(target, 'weg');
    fs.symlinkSync(elsewhere, link, 'junction');
    const res = await make({ root: 'data', path: link, name: 'neu' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'folder_in_target' } });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it.each([
    ['tmpfs', 0x01021994],
    ['ramfs', 0x858458f6],
    ['the container layer', 0x794c7630],
  ])('refuses a folder in %s with target_not_on_disk when the check is on', async (_, type) => {
    await open({ fileSystemType: async () => type });
    const parent = share();
    const res = await make({ root: 'data', path: parent, name: 'neu' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'target_not_on_disk' } });
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it('asks the file system of the real folder, and makes the folder on a disk', async () => {
    const asked: string[] = [];
    await open({
      fileSystemType: async (dir) => {
        asked.push(dir);
        return 0x58465342; // xfs
      },
    });
    const parent = share();
    expect((await make({ root: 'data', path: parent, name: 'neu' })).statusCode).toBe(201);
    expect(asked).toEqual([fs.realpathSync.native(parent)]);
  });

  it('asks for no file system type unless the app is told to', async () => {
    await open();
    const statfs = vi.spyOn(fsp, 'statfs');
    expect((await make({ root: 'data', path: share(), name: 'neu' })).statusCode).toBe(201);
    expect(statfs).not.toHaveBeenCalled();
  });

  it('answers a name that is taken, by a folder or a file, with folder_exists and changes nothing', async () => {
    await open();
    const parent = share();
    fs.mkdirSync(path.join(parent, 'da'));
    fs.writeFileSync(path.join(parent, 'datei'), 'x');
    for (const name of ['da', 'datei']) {
      const res = await make({ root: 'data', path: parent, name });
      expect(res.statusCode, name).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'folder_exists' } });
    }
    expect(fs.readFileSync(path.join(parent, 'datei'), 'utf8')).toBe('x');
    expect(fs.readdirSync(path.join(parent, 'da'))).toEqual([]);
    expect(t.lines).toEqual([]);
  });

  it('answers the same request a second time with folder_exists', async () => {
    await open();
    const body = { root: 'data', path: share(), name: 'unraid-backup' };
    expect((await make(body)).statusCode).toBe(201);
    const again = await make(body);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: { code: 'folder_exists' } });
  });

  it('makes nothing without a session or without the request header', async () => {
    await open();
    const parent = share();
    const anonymous = await post(app, '/api/folders', { root: 'data', path: parent, name: 'neu' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toEqual({ error: { code: 'not_logged_in' } });
    const headerless = await app.inject({
      method: 'POST',
      url: '/api/folders',
      headers: { cookie },
      payload: { root: 'data', path: parent, name: 'neu' },
    });
    expect(headerless.statusCode).toBe(403);
    expect(headerless.json()).toEqual({ error: { code: 'missing_request_header' } });
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it.each(['EACCES', 'EROFS', 'ENOSPC', 'ENAMETOOLONG'])(
    'answers %s while making the folder with folder_not_created and logs the code and the route',
    async (code) => {
      await open();
      const parent = share();
      vi.spyOn(fsp, 'mkdir').mockRejectedValueOnce(
        Object.assign(new Error(`${code}: failed, mkdir '${path.join(parent, 'neu')}'`), { code, syscall: 'mkdir' }),
      );
      const res = await make({ root: 'data', path: parent, name: 'neu' });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'folder_not_created' } });
      expect(t.lines).toEqual([`Ordner ließ sich nicht anlegen (POST /api/folders): ${code}`]);
      expect(fs.readdirSync(parent)).toEqual([]);
    },
  );

  it.runIf(posix && process.getuid?.() !== 0)('answers a folder it may not write in with folder_not_created', async () => {
    await open();
    const parent = share();
    fs.chmodSync(parent, 0o500);
    try {
      const res = await make({ root: 'data', path: parent, name: 'neu' });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'folder_not_created' } });
      expect(t.lines).toEqual(['Ordner ließ sich nicht anlegen (POST /api/folders): EACCES']);
    } finally {
      fs.chmodSync(parent, 0o755);
    }
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it('answers a folder it cannot look into with path_not_found and logs the code', async () => {
    await open();
    const parent = share();
    vi.spyOn(fsp, 'stat').mockRejectedValueOnce(
      Object.assign(new Error(`EACCES: permission denied, stat '${parent}'`), { code: 'EACCES', syscall: 'stat' }),
    );
    const res = await make({ root: 'data', path: parent, name: 'neu' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
    expect(t.lines).toEqual(['Ordner ließ sich nicht lesen: EACCES']);
    expect(fs.readdirSync(parent)).toEqual([]);
  });
});

describe('cleaning up a target by hand', () => {
  const pruneUrl = (id: string): string => `/api/targets/${id}/prune`;
  const PRUNE_CODES = ['pruned', 'prune_failed', 'prune_unreachable'];

  describe('with the real backup program', { timeout: 120_000 }, () => {
    let target: Target;
    let place: string;

    async function openWithTarget(): Promise<void> {
      await open({ restic: true });
      await withBackupPassword();
      place = folder('disk1', 'backup');
      const added = await post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie);
      expect(added.statusCode).toBe(201);
      target = t.targets.get(added.json().id)!;
    }

    it('cleans up a target by hand and records it', async () => {
      await openWithTarget();
      const docs = path.join(t.sharesRoot, 'Dokumente');
      fs.mkdirSync(docs, { recursive: true });
      fs.writeFileSync(path.join(docs, 'gross.bin'), crypto.randomBytes(3_000_000));
      const item = t.items.addFolder(docs, []);
      t.queue.enqueue('manual', { kind: 'all' });
      await t.queue.idle();
      expect(t.runs.list(1)[0]!.result).toBe('ok');
      // Through the app, which then expects one state fewer: removed behind its back, the clean-up would ask first.
      const deleted = await post(t.app, `/api/items/${item.id}/remove`, { backups: 'delete', name: 'Dokumente' }, cookie);
      expect(deleted.json()).toEqual({ removedStates: 1 });

      const before = t.targets.get(target.id)!.usedBytes!;
      const clicked = Date.now();
      const res = await post(t.app, pruneUrl(target.id), {}, cookie);
      expect(res.statusCode).toBe(202); await t.queue.idle();
      expect(res.body).toBe('');
      const [record] = t.runs.list(1);
      expect(t.runs.get(record!.id)).toMatchObject({ kind: 'prune', trigger: 'manual', scope: { kind: 'target', targetId: target.id },
        result: 'ok', steps: [{ itemName: null, level: 'info', code: 'pruned', data: { targetName: 'Lokale Platte' } }] });
      expect(Number(t.runs.get(record!.id)!.steps[0]!.data.freedBytes)).toBeGreaterThan(2_900_000);
      // Der Lauf im Aufbau hat das Ziel schon aufgeräumt (das erste Aufräumen ist fällig), also zählt die Zeit nach dem Klick.
      expect(Date.parse(t.targets.get(target.id)!.lastPrunedAt!)).toBeGreaterThan(clicked);
      expect(t.targets.get(target.id)!.usedBytes!).toBeLessThan(before - 2_900_000);
    });

    it('cleans up nothing while the file of a state is hidden, and cleans up once it is back', async () => {
      await openWithTarget();
      const docs = path.join(t.sharesRoot, 'Dokumente');
      const photos = path.join(t.sharesRoot, 'Fotos');
      fs.mkdirSync(docs, { recursive: true });
      fs.mkdirSync(photos, { recursive: true });
      fs.writeFileSync(path.join(docs, 'gross.bin'), crypto.randomBytes(3_000_000));
      fs.writeFileSync(path.join(photos, 'klein.txt'), 'k');
      const hidden = t.items.addFolder(docs, []);
      t.items.addFolder(photos, []);
      t.queue.enqueue('manual', { kind: 'all' });
      await t.queue.idle();
      expect(t.runs.list(1)[0]!.result).toBe('ok');
      const restic = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(t.configDir, 'cache') });
      const repo = t.targetService.access(target);
      expect(await restic.snapshots(repo)).toHaveLength(2);
      t.targets.setExpectedStates(target.id, 2);

      // A disk of the share not mounted: the file of one state is not to be seen, its data is.
      const [state] = await restic.snapshots(repo, ['kind-folder', `item-${hidden.id}`]);
      const file = path.join(place, 'snapshots', state!.id);
      const aside = path.join(t.dataRoot, 'beiseite');
      fs.renameSync(file, aside);
      const data = sizeOf(path.join(place, 'data'));
      const res = await post(app, pruneUrl(target.id), {}, cookie);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'states_missing' } });
      await t.queue.idle();
      expect(t.runs.get(t.runs.list(1)[0]!.id)).toMatchObject({
        kind: 'prune', result: 'error', steps: [{ code: 'prune_states_missing', data: { expected: 2, found: 1 } }],
      });
      expect(sizeOf(path.join(place, 'data'))).toBe(data);

      // The disk is back.
      fs.renameSync(aside, file);
      expect((await post(app, pruneUrl(target.id), {}, cookie)).statusCode).toBe(202);
      await t.queue.idle();
      expect(t.runs.list(1)[0]).toMatchObject({ kind: 'prune', result: 'ok' });
      expect(await restic.snapshots(repo)).toHaveLength(2);
    });

    it('answers target_unreachable for a target folder that was renamed, and calls nothing at it', async () => {
      await openWithTarget();
      const pruned = vi.spyOn(ResticClient.prototype, 'prune');
      const unlocked = vi.spyOn(ResticClient.prototype, 'unlock');
      fs.renameSync(place, `${place}-alt`);
      const res = await post(app, pruneUrl(target.id), undefined, cookie);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'target_unreachable' } });
      await t.queue.idle();
      const [record] = t.runs.list(1);
      expect(t.runs.get(record!.id)).toMatchObject({ kind: 'prune', trigger: 'manual', scope: { kind: 'target', targetId: target.id },
        result: 'error', steps: [{ itemName: null, level: 'error', code: 'prune_unreachable', data: { targetName: 'Lokale Platte', targetKind: 'local' } }] });
      expect(t.targets.get(target.id)!.lastPrunedAt).toBeNull();
      expect(pruned).not.toHaveBeenCalled();
      expect(unlocked).not.toHaveBeenCalled();
    });
  });

  describe('with a stand-in for restic', () => {
    type Client = NonNullable<TestAppOptions['resticClient']>;
    interface FakeClient {
      forgetAll: Mock<Client['forgetAll']>; unlock: Mock<Client['unlock']>;
      prune: Mock<Client['prune']>; usedBytes: Mock<Client['usedBytes']>; snapshots: Mock<Client['snapshots']>;
      // Not called by these routes; the app's client also deletes single states.
      listStates: Mock<Client['listStates']>; forgetStates: Mock<Client['forgetStates']>;
    }
    const GIB = 1024 ** 3;
    const REACHABLE = { reachable: true, freeBytes: 10 * GIB, totalBytes: 20 * GIB };
    /** `n` states as restic lists them. */
    const statesOf = (n: number): SnapshotInfo[] =>
      Array.from({ length: n }, (_, i) => ({ id: String(i).padStart(64, '0'), time: '2026-12-01T02:00:00Z', tags: [], paths: ['/x'], host: 'unraid', summary: null }));

    let target: Target;

    /**
     * The app with a stand-in for the calls of the routes, the target „Lokale
     * Platte" in the store, its check answering reachable. The target holds as
     * many states as the app expects, unless the test says otherwise.
     */
    async function withClient(patch: Partial<FakeClient> = {}, options: TestAppOptions = {}): Promise<FakeClient> {
      const client: FakeClient = {
        forgetAll: vi.fn<Client['forgetAll']>(async () => ({ removed: 0, kept: 0 })),
        unlock: vi.fn<Client['unlock']>(async () => {}),
        prune: vi.fn<Client['prune']>(async () => ({ freedBytes: 1234 })),
        usedBytes: vi.fn<Client['usedBytes']>(async () => 5678),
        snapshots: vi.fn<Client['snapshots']>(async () => statesOf(t.targets.get(target.id)?.expectedStates ?? 0)),
        listStates: vi.fn<Client['listStates']>(async () => []),
        forgetStates: vi.fn<Client['forgetStates']>(async () => {
          throw new Error('forgetStates is not called here');
        }),
        ...patch,
      };
      await open({ ...options, resticClient: client });
      target = stored('Lokale Platte', folder('disk1', 'backup'));
      vi.spyOn(t.targetService, 'check').mockResolvedValue(REACHABLE);
      return client;
    }

    /** The folder Dokumente as an entry that backs up to the target. */
    function withEntry(): void {
      const docs = path.join(t.sharesRoot, 'Dokumente');
      fs.mkdirSync(docs, { recursive: true });
      fs.writeFileSync(path.join(docs, 'liesmich.txt'), 'x');
      t.items.addFolder(docs, []);
      t.areas.setTargets('folders', [target.id]);
    }

    const prune = (id: string = target.id) => post(app, pruneUrl(id), undefined, cookie);

    /** The one entry of the log that cleans up, with its steps. */
    function record() {
      const found = t.runs.list(100).filter((run) => run.kind === 'prune');
      expect(found).toHaveLength(1);
      return t.runs.get(found[0]!.id)!;
    }

    it('closes the gate of the target for its clean-up (Q5)', async () => {
      await withClient();
      const exclusive = vi.spyOn(t.queue, 'exclusive');
      expect((await prune()).statusCode).toBe(202);
      await t.queue.idle();
      expect(exclusive).toHaveBeenCalledTimes(1);
      expect(exclusive.mock.calls[0]![1]).toEqual({ targetIds: [target.id] });
      expect(record().result).toBe('ok');
    });

    it('records what it freed, measures the target afterwards and tells the browsers', async () => {
      const client = await withClient();
      const events: ServerEvent[] = [];
      t.events.on((event) => events.push(event));
      const res = await prune();
      expect(res.statusCode).toBe(202);
      expect(res.body).toBe('');
      await t.queue.idle();
      const done = record();
      expect(done).toMatchObject({
        kind: 'prune', trigger: 'manual', scope: { kind: 'target', targetId: target.id }, result: 'ok',
        newBytes: 0, itemCount: 0, areas: [], startedAt: expect.any(String), finishedAt: expect.any(String),
      });
      expect(done.steps).toMatchObject([{
        itemName: null, level: 'info', code: 'pruned', detail: null,
        data: { freedBytes: 1234, durationSeconds: 1, targetName: 'Lokale Platte' },
      }]);
      expect(client.prune).toHaveBeenCalledTimes(1);
      const [repo, opts, signal] = client.prune.mock.calls[0]!;
      expect(repo).toEqual(t.targetService.access(target));
      // Half the free space in MiB: 10 GiB free.
      expect(opts).toEqual({ maxRepackMiB: 5120, maxUnusedPercent: 5 });
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(client.usedBytes).toHaveBeenCalledTimes(1);
      expect(client.usedBytes.mock.calls[0]![0]).toEqual(repo);
      expect(client.usedBytes.mock.invocationCallOrder[0]).toBeGreaterThan(client.prune.mock.invocationCallOrder[0]!);
      expect(t.targets.get(target.id)).toMatchObject({ usedBytes: 5678, lastPrunedAt: expect.any(String) });
      expect(client.forgetAll).not.toHaveBeenCalled();
      expect(events).toEqual([
        { type: 'changed', what: 'runs' },
        { type: 'run', run: {
          id: done.id, itemName: null, itemIndex: 0, itemCount: 0, percent: null, waiting: 0,
          cleanUpTarget: { id: target.id, name: 'Lokale Platte', startedAt: expect.any(String) },
        } },
        { type: 'run', run: null },
        { type: 'changed', what: 'runs' },
        { type: 'changed', what: 'targets' },
        { type: 'changed', what: 'overview' },
        // After the measurement, so that „Belegt" shows the new value.
        { type: 'changed', what: 'targets' },
      ]);
      // The entry was finished and told before the measurement began.
      const finished = events.findIndex((event) => event.type === 'run' && event.run === null);
      expect(finished).toBeLessThan(events.length - 1);
      expect(t.events.current()).toBeNull();
      expect(t.lines).toEqual([]);
    });

    it('measures the target only once the clean-up has ended, and keeps the old value when that fails', async () => {
      const held = Promise.withResolvers<{ freedBytes: number }>();
      const client = await withClient({
        prune: vi.fn<Client['prune']>(() => held.promise),
        usedBytes: vi.fn<Client['usedBytes']>(async () => {
          throw new ResticError('stats', 'locked', 1, 'repository is already locked');
        }),
      });
      t.targets.setUsedBytes(target.id, 999);
      expect((await prune()).statusCode).toBe(202);
      await vi.waitFor(() => expect(client.prune).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(client.usedBytes).not.toHaveBeenCalled();
      held.resolve({ freedBytes: 7 });
      await t.queue.idle();
      expect(client.usedBytes).toHaveBeenCalledTimes(1);
      expect(t.targets.get(target.id)!.usedBytes).toBe(999);
      expect(record()).toMatchObject({ result: 'ok', steps: [{ code: 'pruned', data: { freedBytes: 7 } }] });
    });

    it('finishes its entry and tells the browsers before it measures, so a measurement that holds keeps nothing open', async () => {
      const measuring = Promise.withResolvers<number>();
      const client = await withClient({ usedBytes: vi.fn<Client['usedBytes']>(() => measuring.promise) });
      const events: ServerEvent[] = [];
      t.events.on((event) => events.push(event));
      expect((await prune()).statusCode).toBe(202);
      await vi.waitFor(() => expect(client.usedBytes).toHaveBeenCalledTimes(1));
      expect(record()).toMatchObject({ result: 'ok', finishedAt: expect.any(String), steps: [{ code: 'pruned' }] });
      expect(t.events.current()).toBeNull();
      expect(events.slice(-4)).toEqual([
        { type: 'run', run: null },
        { type: 'changed', what: 'runs' },
        { type: 'changed', what: 'targets' },
        { type: 'changed', what: 'overview' },
      ]);
      // A stop during the measurement leaves no open entry behind; the queue waits for the measurement to end.
      let stopped = false;
      const stopping = t.queue.stop().then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stopped).toBe(false);
      expect(t.runs.list(10).filter((run) => run.result === null)).toEqual([]);
      measuring.resolve(4321);
      await stopping;
      expect(record()).toMatchObject({ result: 'ok', steps: [{ code: 'pruned' }] });
      expect(t.targets.get(target.id)!.usedBytes).toBe(4321);
    });

    it('refuses while a run works or waits', async () => {
      const client = await withClient();
      withEntry();
      let release!: () => void;
      vi.spyOn(t.targetService, 'check').mockReturnValueOnce(new Promise((resolve) => {
        release = () => resolve(REACHABLE);
      }));
      const working = t.queue.enqueue('manual', { kind: 'all' });
      const waiting = t.queue.enqueue('manual', { kind: 'area', area: 'folders' });
      const res = await prune();
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'busy' } });
      expect(t.runs.list(10).map((run) => run.id).sort()).toEqual([working, waiting].sort());
      expect(client.prune).not.toHaveBeenCalled();
      expect(client.unlock).not.toHaveBeenCalled();
      release();
      await t.queue.idle();
      expect(t.runs.list(10).some((run) => run.kind === 'prune')).toBe(false);
      expect(client.prune).not.toHaveBeenCalled();
    });

    describe('while a first upload works', () => {
      const BOX = 'rclone:ziel:unraid-backup';
      let releases: (() => void)[];
      let boxCalls: number;
      /** The signal of the latest backup to the box. */
      let boxSignal: AbortSignal | null;

      afterEach(() => {
        vi.useRealTimers();
        for (const release of releases.splice(0)) release();
      });

      /**
       * Dokumente backs up to the local disk and, for the first time, to a Storage Box; the box's backup holds until its
       * signal aborts, or, `deaf`, until `release()`. Its run works in that upload when this returns.
       */
      async function uploading(deaf = false): Promise<{ client: FakeClient; runId: string }> {
        releases = [];
        boxCalls = 0;
        boxSignal = null;
        const done = { snapshotId: 's', newBytes: 1, totalBytes: 1, files: 1, durationSeconds: 1, unreadable: [], complete: true };
        const runRestic = {
          backup: vi.fn<ResticClient['backup']>(async (repo, _request, _onProgress, signal) => {
            if (repo.location !== BOX) return done;
            boxCalls += 1;
            boxSignal = signal ?? null;
            await new Promise<void>((resolve, reject) => {
              releases.push(resolve);
              if (!deaf) signal?.addEventListener('abort', () => reject(new ResticError('backup', 'cancelled', null, '')), { once: true });
            });
            return done;
          }),
          unlock: vi.fn<ResticClient['unlock']>(async () => {}),
          usedBytes: vi.fn<ResticClient['usedBytes']>(async () => 0),
          forget: vi.fn<ResticClient['forget']>(async () => ({ removed: 0, kept: 1 })),
          prune: vi.fn<ResticClient['prune']>(async () => ({ freedBytes: 0 })),
          snapshots: vi.fn<ResticClient['snapshots']>(async () => []),
        };
        const client = await withClient({}, { runRestic });
        withEntry();
        const box = t.targets.add({
          name: 'Storage Box', kind: 'storagebox', repoId: 'box'.padEnd(64, '0'),
          settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
        });
        const docs = t.items.list('folders')[0]!;
        t.items.update(docs.id, { targetIds: [target.id, box.id] });
        const access = t.targetService.access.bind(t.targetService);
        vi.spyOn(t.targetService, 'access').mockImplementation((where) =>
          (where.kind === 'storagebox' ? { location: BOX, passwordFile: access(where).passwordFile } : access(where)));
        const runId = t.queue.enqueue('manual', { kind: 'item', itemId: docs.id });
        await vi.waitFor(() => expect(boxCalls).toBe(1));
        return { client, runId };
      }

      it('cleans up after the upload made room', async () => {
        const { client, runId } = await uploading();
        expect((await prune()).statusCode).toBe(202);
        await vi.waitFor(() => expect(client.prune).toHaveBeenCalledTimes(1));
        expect(t.runs.get(runId)).toMatchObject({ result: 'ok' });
        expect(t.runs.get(runId)!.steps.map((s) => s.code)).toContain('upload_paused');
        expect(client.prune.mock.calls[0]![0]).toEqual(t.targetService.access(target));
        // The upload goes on behind it.
        await vi.waitFor(() => expect(boxCalls).toBe(2));
        for (const release of releases.splice(0)) release();
        await t.queue.idle();
        expect(record()).toMatchObject({ result: 'ok' });
        expect(t.runs.list(10).filter((run) => run.scope.kind === 'uploads').map((run) => run.result)).toEqual(['ok']);
      });

      it('answers upload_yielding when the upload does not make room in time', async () => {
        const { client } = await uploading(true);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const pending = prune();
        // The request reaches the queue: the upload is asked for room. setImmediate is not faked.
        while (boxSignal?.aborted !== true) await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(60_000);
        const res = await pending;
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: { code: 'upload_yielding' } });
        vi.useRealTimers();
        for (const release of releases.splice(0)) release();
        await t.queue.idle();
        expect(client.prune).not.toHaveBeenCalled();
        expect(client.unlock).not.toHaveBeenCalled();
        expect(t.runs.list(10).some((run) => run.kind === 'prune')).toBe(false);
      });
    });

    it('lets a run that comes due wait until the clean-up has ended, and it does not clean up again', async () => {
      const held = Promise.withResolvers<{ freedBytes: number }>();
      const client = await withClient({ prune: vi.fn<Client['prune']>(() => held.promise) });
      withEntry();
      expect((await prune()).statusCode).toBe(202);
      await vi.waitFor(() => expect(client.prune).toHaveBeenCalledTimes(1));
      const queued = t.queue.enqueue('schedule', { kind: 'area', area: 'folders' });
      expect(t.runs.get(queued)!.startedAt).toBeNull();
      held.resolve({ freedBytes: 10 });
      await t.queue.idle();
      // Its result does not matter here: the queue has no restic.
      expect(t.runs.get(queued)!.startedAt).not.toBeNull();
      // The entry had its turn, so the run would clean up now if the route had not just done so.
      expect(t.runs.get(queued)!.steps.map((step) => step.code)).toContain('backup_failed');
      expect(t.runs.get(queued)!.steps.filter((step) => PRUNE_CODES.includes(step.code))).toEqual([]);
      expect(client.prune).toHaveBeenCalledTimes(1);
      expect(record()).toMatchObject({ result: 'ok' });
    });

    it('is not ended by „Abbrechen"', async () => {
      const held = Promise.withResolvers<{ freedBytes: number }>();
      const client = await withClient({ prune: vi.fn<Client['prune']>(() => held.promise) });
      expect((await prune()).statusCode).toBe(202);
      await vi.waitFor(() => expect(client.prune).toHaveBeenCalledTimes(1));
      const cancel = await post(app, `/api/runs/${record().id}/cancel`, undefined, cookie);
      expect(cancel.statusCode).toBe(204);
      expect(client.prune.mock.calls[0]![2]!.aborted).toBe(false);
      expect(client.unlock.mock.calls[0]![1]!.signal!.aborted).toBe(false);
      held.resolve({ freedBytes: 3 });
      await t.queue.idle();
      expect(record()).toMatchObject({ result: 'ok', steps: [{ code: 'pruned' }] });
    });

    it('ends as interrupted when the app stops', async () => {
      const ending = Promise.withResolvers<void>();
      const client = await withClient({
        prune: vi.fn<Client['prune']>(async (_repo, _opts, signal) => {
          await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
          // As the client does: restic takes a moment to end after the abort.
          await ending.promise;
          throw new ResticError('prune', 'cancelled', null, '');
        }),
      });
      expect((await prune()).statusCode).toBe(202);
      await vi.waitFor(() => expect(client.prune).toHaveBeenCalledTimes(1));
      let stopped = false;
      const stopping = t.queue.stop().then(() => {
        stopped = true;
      });
      expect(client.prune.mock.calls[0]![2]!.aborted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stopped).toBe(false);
      expect(record().result).toBeNull();
      ending.resolve();
      await stopping;
      expect(record()).toMatchObject({
        result: 'interrupted', steps: [{ itemName: null, level: 'warning', code: 'interrupted', data: {} }],
      });
      expect(t.targets.get(target.id)!.lastPrunedAt).toBeNull();
      expect(client.usedBytes).not.toHaveBeenCalled();
    });

    it('records a clean-up that fails', async () => {
      const client = await withClient({
        prune: vi.fn<Client['prune']>(async () => {
          throw new ResticError('prune', 'locked', 1, 'repository is already locked by PID 7');
        }),
      });
      expect((await prune()).statusCode).toBe(202);
      await t.queue.idle();
      expect(record()).toMatchObject({ result: 'error', steps: [{
        itemName: null, level: 'error', code: 'prune_failed', data: { reason: 'locked', targetName: 'Lokale Platte' },
        detail: 'repository is already locked by PID 7',
      }] });
      expect(t.targets.get(target.id)!.lastPrunedAt).toBeNull();
      expect(client.usedBytes).not.toHaveBeenCalled();
    });

    it('never removes every lock, and cleans up again eleven minutes after the window', async () => {
      const client = await withClient();
      expect((await prune()).statusCode).toBe(202);
      await t.queue.idle();
      expect(client.unlock.mock.calls[0]![1]).toEqual({ all: false, signal: expect.any(AbortSignal) });

      // A lock that is alive would otherwise go, and prune would work beside the command that holds it.
      t.settings.set(LOCKS_SUSPECT_SETTING, new Date(Date.now() - 11 * 60_000).toISOString());
      expect((await prune()).statusCode).toBe(202);
      await t.queue.idle();
      expect(client.unlock.mock.calls[1]![1]).toEqual({ all: false, signal: expect.any(AbortSignal) });
      expect(client.unlock.mock.invocationCallOrder[1]).toBeLessThan(client.prune.mock.invocationCallOrder[1]!);
    });

    it.each([
      ['inside the window of an interrupted run', 10 * 60_000],
      ['nine minutes after that window ended', -9 * 60_000],
    ])('refuses with clean_up_held %s, records nothing and calls nothing', async (_name, ends) => {
      const client = await withClient();
      t.settings.set(LOCKS_SUSPECT_SETTING, new Date(Date.now() + ends).toISOString());
      const events: ServerEvent[] = [];
      t.events.on((event) => events.push(event));
      const res = await prune();
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'clean_up_held' } });
      await t.queue.idle();
      expect(t.runs.list(10)).toEqual([]);
      expect(events).toEqual([]);
      expect(t.targetService.check).not.toHaveBeenCalled();
      expect(client.unlock).not.toHaveBeenCalled();
      expect(client.prune).not.toHaveBeenCalled();
      expect(client.usedBytes).not.toHaveBeenCalled();
      expect(t.targets.get(target.id)!.lastPrunedAt).toBeNull();
    });

    it('refuses \u201eJetzt aufr\u00e4umen\u201c while a first upload is begun at that target', async () => {
      const client = await withClient();
      const box = t.targets.add({
        name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64),
        settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
      });
      const docs = path.join(t.sharesRoot, 'Dokumente');
      fs.mkdirSync(docs, { recursive: true });
      const item = t.items.addFolder(docs, [], [box.id]);
      t.pairs.ensure(item.id, box.id);
      t.pairs.setUpload(item.id, box.id, { doneBytes: 1_000_000 });
      const events: ServerEvent[] = [];
      t.events.on((event) => events.push(event));
      const res = await prune(box.id);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'prune_deferred', targetName: 'Storage Box' } });
      await t.queue.idle();
      // Nothing in the log, nothing called.
      expect(t.runs.list(10)).toEqual([]);
      expect(events).toEqual([]);
      expect(t.targetService.check).not.toHaveBeenCalled();
      expect(client.prune).not.toHaveBeenCalled();

      // Once the first upload is complete, it cleans up; a target in the house never waits for it.
      t.pairs.update(item.id, box.id, { firstComplete: true });
      expect((await prune(box.id)).statusCode).toBe(202);
      await t.queue.idle();
      t.pairs.update(item.id, box.id, { firstComplete: false });
      expect((await prune()).statusCode).toBe(202);
      await t.queue.idle();
      expect(client.prune).toHaveBeenCalledTimes(2);
      expect(client.prune.mock.calls[0]![1]).toMatchObject({ maxUnusedPercent: 10 });
      expect(client.prune.mock.calls[1]![1]).toMatchObject({ maxUnusedPercent: 5 });
    });

    describe('when states are missing at the target', () => {
      it('refuses with states_missing, records it as an error and cleans up nothing', async () => {
        const client = await withClient({ snapshots: vi.fn<Client['snapshots']>(async () => statesOf(11)) });
        t.targets.setExpectedStates(target.id, 13);
        const events: ServerEvent[] = [];
        t.events.on((event) => events.push(event));
        const res = await prune();
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: { code: 'states_missing' } });
        await t.queue.idle();
        expect(record()).toMatchObject({
          kind: 'prune', result: 'error',
          steps: [{ itemName: null, level: 'error', code: 'prune_states_missing', data: { expected: 13, found: 11, targetName: 'Lokale Platte' }, detail: null }],
        });
        expect(client.prune).not.toHaveBeenCalled();
        expect(client.usedBytes).not.toHaveBeenCalled();
        expect(t.targets.get(target.id)).toMatchObject({ lastPrunedAt: null, expectedStates: 13 });
        expect(events.slice(-4)).toEqual([
          { type: 'run', run: null },
          { type: 'changed', what: 'runs' },
          { type: 'changed', what: 'targets' },
          { type: 'changed', what: 'overview' },
        ]);
      });

      it('cleans up when the owner confirms, and takes the count as the number from then on', async () => {
        const client = await withClient({ snapshots: vi.fn<Client['snapshots']>(async () => statesOf(11)) });
        t.targets.setExpectedStates(target.id, 13);
        const res = await post(app, pruneUrl(target.id), { acceptMissing: true }, cookie);
        expect(res.statusCode).toBe(202);
        await t.queue.idle();
        expect(client.prune).toHaveBeenCalledTimes(1);
        expect(record()).toMatchObject({ result: 'ok', steps: [{ code: 'pruned' }] });
        expect(t.targets.get(target.id)!.expectedStates).toBe(11);
        // The next clean-up asks nothing.
        expect((await prune()).statusCode).toBe(202);
      });

      it.each([
        ['the word true', { acceptMissing: 'true' }],
        ['a one', { acceptMissing: 1 }],
        ['an empty body', {}],
      ])('takes only the literal true as the confirmation, not %s', async (_name, body) => {
        const client = await withClient({ snapshots: vi.fn<Client['snapshots']>(async () => statesOf(11)) });
        t.targets.setExpectedStates(target.id, 13);
        const res = await post(app, pruneUrl(target.id), body, cookie);
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: { code: 'states_missing' } });
        await t.queue.idle();
        expect(client.prune).not.toHaveBeenCalled();
      });

      it('refuses a body that is no JSON and records nothing', async () => {
        const client = await withClient();
        const res = await app.inject({
          method: 'POST', url: pruneUrl(target.id), payload: '{acceptMissing',
          headers: { cookie, 'x-ub-request': '1', 'content-type': 'application/json' },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error: { code: 'invalid_input' } });
        await t.queue.idle();
        expect(t.runs.list(10)).toEqual([]);
        expect(client.prune).not.toHaveBeenCalled();
      });
    });

    it('answers only once the states are counted', async () => {
      const counting = Promise.withResolvers<SnapshotInfo[]>();
      const client = await withClient({ snapshots: vi.fn<Client['snapshots']>(() => counting.promise) });
      let answered = false;
      const pending = prune().then((res) => {
        answered = true;
        return res;
      });
      await vi.waitFor(() => expect(client.snapshots).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(answered).toBe(false);
      expect(client.prune).not.toHaveBeenCalled();
      counting.resolve(statesOf(0));
      expect((await pending).statusCode).toBe(202);
      await t.queue.idle();
      expect(client.prune).toHaveBeenCalledTimes(1);
    });

    it('answers 202 when the count fails, and the entry tells it', async () => {
      const client = await withClient({
        snapshots: vi.fn<Client['snapshots']>(async () => {
          throw new ResticError('snapshots', 'locked', 11, 'repository is already locked by PID 7');
        }),
      });
      expect((await prune()).statusCode).toBe(202);
      await t.queue.idle();
      expect(record()).toMatchObject({ result: 'error', steps: [{
        itemName: null, level: 'error', code: 'prune_failed', data: { reason: 'locked', targetName: 'Lokale Platte' },
      }] });
      expect(client.prune).not.toHaveBeenCalled();
    });

    it('cleans up without the question after „Backups löschen“, which took off what it deleted', async () => {
      let held = 5;
      const client = await withClient({
        forgetAll: vi.fn<Client['forgetAll']>(async () => {
          held -= 3;
          return { removed: 3, kept: 0 };
        }),
        snapshots: vi.fn<Client['snapshots']>(async () => statesOf(held)),
      });
      withEntry();
      t.targets.setExpectedStates(target.id, 5);
      const [entry] = t.items.list('folders');
      // Its backups lie in the target: it has its pair row there.
      t.pairs.ensure(entry!.id, target.id);
      const removed = await post(app, `/api/items/${entry!.id}/remove`, { backups: 'delete', name: 'Dokumente' }, cookie);
      expect(removed.json()).toEqual({ removedStates: 3 });
      expect(t.targets.get(target.id)!.expectedStates).toBe(2);
      expect((await prune()).statusCode).toBe(202);
      await t.queue.idle();
      expect(client.prune).toHaveBeenCalledTimes(1);
      expect(record()).toMatchObject({ result: 'ok', steps: [{ code: 'pruned' }] });
    });

    it('answers 500 when the work ends before the check', async () => {
      const client = await withClient();
      vi.spyOn(t.runs, 'add').mockImplementationOnce(() => {
        throw new Error('Datenbank /mnt/user/Geheim kaputt');
      });
      const res = await prune();
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'internal_error' } });
      await t.queue.idle();
      expect(t.runs.list(10)).toEqual([]);
      expect(client.prune).not.toHaveBeenCalled();
      expect(t.lines).toEqual(['Aufräumen unerwartet beendet: Error']);
      // The queue is free again.
      expect((await prune()).statusCode).toBe(202);
      await t.queue.idle();
      expect(record().result).toBe('ok');
    });

    it('answers 500 and ends the entry when it cannot begin', async () => {
      const client = await withClient();
      vi.spyOn(t.runs, 'begin').mockImplementationOnce(() => {
        throw new Error('Datenbank /mnt/user/Geheim kaputt');
      });
      const events: ServerEvent[] = [];
      t.events.on((event) => events.push(event));
      const res = await prune();
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'internal_error' } });
      await t.queue.idle();
      expect(t.runs.list(10).filter((run) => run.result === null)).toEqual([]);
      expect(record()).toMatchObject({ result: 'error', steps: [{
        itemName: null, level: 'error', code: 'prune_failed', data: { reason: 'other', targetName: 'Lokale Platte' },
      }] });
      expect(client.prune).not.toHaveBeenCalled();
      expect(t.targetService.check).not.toHaveBeenCalled();
      expect(t.lines).toEqual(['Aufräumen unerwartet beendet: Error']);
      expect(events.slice(-4)).toEqual([
        { type: 'run', run: null },
        { type: 'changed', what: 'runs' },
        { type: 'changed', what: 'targets' },
        { type: 'changed', what: 'overview' },
      ]);
    });

    it('answers an unknown target with not_found and records nothing', async () => {
      const client = await withClient();
      const res = await prune('gibt-es-nicht');
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'not_found' } });
      expect(t.runs.list(10)).toEqual([]);
      expect(client.prune).not.toHaveBeenCalled();
    });

    it('cleans up nothing without a session or without the request header', async () => {
      const client = await withClient();
      const anonymous = await post(app, pruneUrl(target.id));
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.json()).toEqual({ error: { code: 'not_logged_in' } });
      const headerless = await app.inject({ method: 'POST', url: pruneUrl(target.id), headers: { cookie } });
      expect(headerless.statusCode).toBe(403);
      expect(headerless.json()).toEqual({ error: { code: 'missing_request_header' } });
      await t.queue.idle();
      expect(t.runs.list(10)).toEqual([]);
      expect(client.prune).not.toHaveBeenCalled();
      expect(client.unlock).not.toHaveBeenCalled();
    });

    describe('when a time limit strikes', () => {
      it('answers target_timed_out when the check of a clean-up by hand runs out of time, and records it', async () => {
        const client = await withClient();
        vi.spyOn(t.targetService, 'check').mockResolvedValue({
          reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 60_000,
        });
        const res = await prune();
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: { code: 'target_timed_out' } });
        await t.queue.idle();
        expect(record()).toMatchObject({ result: 'error', steps: [{
          itemName: null, level: 'error', code: 'prune_unreachable', detail: null,
          data: { targetName: 'Lokale Platte', targetKind: 'local', reason: 'timed_out', limitSeconds: 60 },
        }] });
        expect(client.unlock).not.toHaveBeenCalled();
        expect(client.prune).not.toHaveBeenCalled();
      });

      it('answers target_timed_out when the count runs out of time', async () => {
        const client = await withClient({
          snapshots: vi.fn<Client['snapshots']>(async () => {
            throw new ResticError('snapshots', 'timed_out', null, '', 120_000);
          }),
        });
        const res = await prune();
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: { code: 'target_timed_out' } });
        await t.queue.idle();
        expect(record()).toMatchObject({ result: 'error', steps: [{
          itemName: null, level: 'error', code: 'prune_failed',
          data: { reason: 'timed_out', limitSeconds: 120, targetName: 'Lokale Platte' },
        }] });
        expect(client.prune).not.toHaveBeenCalled();
      });

      it('records a clean-up by hand that ran out of time', async () => {
        const client = await withClient({
          prune: vi.fn<Client['prune']>(async () => {
            throw new ResticError('prune', 'timed_out', null, '', 7_200_000);
          }),
        });
        const res = await prune();
        expect(res.statusCode).toBe(202);
        await t.queue.idle();
        expect(record()).toMatchObject({ result: 'error', steps: [{
          itemName: null, level: 'error', code: 'prune_timed_out', detail: null,
          data: { targetName: 'Lokale Platte', limitSeconds: 7200 },
        }] });
        expect(client.usedBytes).not.toHaveBeenCalled();
        expect(t.targets.get(target.id)!.lastPrunedAt).toBeNull();
      });

      it('records a stop during the check of a clean-up by hand as interrupted', async () => {
        const client = await withClient();
        const check = vi.spyOn(t.targetService, 'check').mockImplementation((_id, signal) => new Promise((resolve) => {
          signal!.addEventListener('abort', () => resolve({ reachable: false, freeBytes: null, totalBytes: null }), { once: true });
        }));
        const pending = prune();
        await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
        await t.queue.stop();
        const res = await pending;
        // The work ended before any answer, as before.
        expect(res.statusCode).toBe(500);
        expect(res.json()).toEqual({ error: { code: 'internal_error' } });
        expect(record()).toMatchObject({
          result: 'interrupted', steps: [{ itemName: null, level: 'warning', code: 'interrupted', data: {} }],
        });
        expect(client.unlock).not.toHaveBeenCalled();
        expect(client.prune).not.toHaveBeenCalled();
      });

      it('measures and counts after a clean-up each within its limit, and does not count after a measurement that ran out of time', async () => {
        const client = await withClient({
          usedBytes: vi.fn<Client['usedBytes']>(async () => {
            throw new ResticError('stats', 'timed_out', null, '', 600_000);
          }),
        });
        t.targets.setUsedBytes(target.id, 999);
        expect((await prune()).statusCode).toBe(202);
        await t.queue.idle();
        expect(client.usedBytes).toHaveBeenCalledTimes(1);
        expect(client.usedBytes.mock.calls[0]![1]).toBeInstanceOf(AbortSignal);
        // Once before prune, as the clean-up counts; not again after the measurement.
        expect(client.snapshots).toHaveBeenCalledTimes(1);
        expect(t.targets.get(target.id)!.usedBytes).toBe(999);
        expect(record()).toMatchObject({ result: 'ok' });
      });
    });
  });
});

describe('file accesses of requests that do not answer in time', () => {
  /** What the tests hold; released after each. */
  let gates: (() => void)[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const release of gates) release();
    gates = [];
    await vi.waitFor(() => expect(hangingFileCalls()).toBe(0));
  });

  async function openLimited(options: TestAppOptions = {}): Promise<void> {
    await open({ limits: testLimits({ fileAccessMs: 1_000, folderListMs: 1_000 }), ...options });
  }

  /**
   * Holds every read of a folder's entries (`readdir`: readDirents of fs/dirents.ts) or every `fsp.realpath` for `target`
   * until released; counts how often it began.
   */
  function holdCalls(name: 'readdir' | 'realpath', target: string) {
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
    return { release: () => gate.resolve(), begun: () => begun };
  }

  const holdReaddir = (dir: string) => holdCalls('readdir', dir);
  const holdRealpath = (dir: string) => holdCalls('realpath', dir);

  /** Fake timers, then the request; resolves once `begun` says the held call began, and time moved on by `ms`. */
  async function heldFor<T>(request: () => Promise<T>, begun: () => number, ms: number): Promise<T> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const before = begun();
    const pending = request();
    await vi.waitFor(() => expect(begun()).toBe(before + 1));
    await vi.advanceTimersByTimeAsync(ms);
    return pending;
  }

  it('answers a folder listing that does not come in time with 504 timed_out', async () => {
    await openLimited();
    const dir = path.join(t.dataRoot, 'remotes', 'nas'); fs.mkdirSync(dir, { recursive: true });
    const held = holdReaddir(dir);
    const res = await heldFor(() => get(t.app, `/api/browse?root=data&path=${encodeURIComponent(dir)}`, cookie), held.begun, 1_000);
    expect(res.statusCode).toBe(504); expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.lines).toContain('Zeitgrenze: Dateizugriff nach 1 s aufgegeben (GET /api/browse)');
    held.release();
  });

  // Etappe 15: reading the entries of a folder may take long on a slow disk without the disk being gone, so it has a
  // limit of its own; the check of the folder before it keeps the limit of a file access.
  it('gives the entries of a folder to list their own, longer limit', async () => {
    await open({ limits: testLimits({ fileAccessMs: 1_000, folderListMs: 4_000 }) });
    const dir = path.join(t.dataRoot, 'remotes', 'nas'); fs.mkdirSync(dir, { recursive: true });
    const held = holdReaddir(dir);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answered = false;
    const pending = get(t.app, `/api/browse?root=data&path=${encodeURIComponent(dir)}`, cookie).then((res) => {
      answered = true;
      return res;
    });
    await vi.waitFor(() => expect(held.begun()).toBe(1));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const res = await pending;
    expect(res.statusCode).toBe(504); expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.lines).toContain('Zeitgrenze: Dateizugriff nach 4 s aufgegeben (GET /api/browse)');
    held.release();
  });

  it('gives up on the check of a folder to list after the limit of a file access', async () => {
    await open({ limits: testLimits({ fileAccessMs: 1_000, folderListMs: 4_000 }) });
    const dir = path.join(t.dataRoot, 'remotes', 'nas'); fs.mkdirSync(dir, { recursive: true });
    const held = holdRealpath(dir);
    const res = await heldFor(() => get(t.app, `/api/browse?root=data&path=${encodeURIComponent(dir)}`, cookie), held.begun, 1_000);
    expect(res.statusCode).toBe(504); expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.lines).toContain('Zeitgrenze: Dateizugriff nach 1 s aufgegeben (GET /api/browse)');
    held.release();
  });

  /** A folder below the data root with two folders and a file; the request for its listing, held at its entries for `ms`. */
  async function listedAfter(ms: number) {
    await open();
    const dir = path.join(t.dataRoot, 'remotes', 'nas');
    for (const name of ['a', 'b']) fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, 'notiz.txt'), 'x');
    const held = holdReaddir(dir);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const pending = get(t.app, `/api/browse?root=data&path=${encodeURIComponent(dir)}`, cookie);
    await vi.waitFor(() => expect(held.begun()).toBe(1));
    await vi.advanceTimersByTimeAsync(ms);
    held.release();
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.json().entries.map((e: { name: string }) => e.name)).toEqual(['a', 'b']);
  }

  it('logs a listing that took long: its time and how many entries the folder has, never a name', async () => {
    await listedAfter(2_000);
    expect(t.lines).toEqual(['Ordner lesen dauerte lange: 2 s für 3 Einträge (GET /api/browse)']);
  });

  it('logs nothing about a listing that came soon', async () => {
    await listedAfter(1_000);
    expect(t.lines).toEqual([]);
  });

  it('answers at once while too many file accesses hang', async () => {
    await openLimited();
    const dir = path.join(t.dataRoot, 'remotes', 'nas'); fs.mkdirSync(dir, { recursive: true });
    const held = holdReaddir(dir);
    const url = `/api/browse?root=data&path=${encodeURIComponent(dir)}`;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let i = 1; i <= HANGING_FILE_CALLS_MAX; i++) {
      const pending = get(t.app, url, cookie);
      await vi.waitFor(() => expect(held.begun()).toBe(i));
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await pending).statusCode).toBe(504);
    }
    // Only now do they count as hanging.
    expect(hangingFileCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX);
    const ninth = await get(t.app, url, cookie);
    expect(ninth.statusCode).toBe(504);
    expect(ninth.json()).toEqual({ error: { code: 'timed_out' } });
    expect(held.begun()).toBe(HANGING_FILE_CALLS_MAX);
    expect(t.lines.at(-1)).toBe('Zeitgrenze: Dateizugriff nach 10 s aufgegeben (GET /api/browse)');
  });

  it('lists a target as not reachable at once, without touching it, while too many file accesses hang', async () => {
    await openLimited();
    const a = stored('A', folder('disk1', 'a'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let i = 0; i < HANGING_FILE_CALLS_MAX; i++) {
      const held = Promise.withResolvers<void>();
      gates.push(() => held.resolve());
      void fileCall(() => held.promise);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX);
    const stat = vi.spyOn(fsp, 'stat');
    const res = await get(app, '/api/targets', cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject([{ id: a.id, reachable: false, freeBytes: null, totalBytes: null }]);
    expect(stat.mock.calls.filter((args) => args[0] === a.location)).toEqual([]);
  });

  it('refuses „Neuer Ordner" whose checks do not answer in time and makes no folder', async () => {
    // The file system is asked last of all checks: once it is, the work given up on has ended.
    const asked = Promise.withResolvers<void>();
    await openLimited({
      fileSystemType: async () => {
        asked.resolve();
        return 0xef53;
      },
    });
    const parent = folder('disk1', 'backup');
    const held = holdRealpath(parent);
    const res = await heldFor(() => post(app, '/api/folders', { root: 'data', path: parent, name: 'Neu' }, cookie), held.begun, 1_000);
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.lines).toContain('Zeitgrenze: Dateizugriff nach 1 s aufgegeben (POST /api/folders)');
    vi.useRealTimers();
    held.release();
    await asked.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(fs.existsSync(path.join(parent, 'Neu'))).toBe(false);
  });

  it('answers a set-up whose folder does not answer in time with 504 and stores nothing', async () => {
    await openLimited();
    await withBackupPassword();
    const place = folder('disk1', 'backup');
    const held = holdReaddir(place);
    const res = await heldFor(() => post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie), held.begun, 1_000);
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.lines).toContain('Ziel ließ sich nicht anlegen: timed_out');
    vi.useRealTimers();
    expect((await get(app, '/api/targets', cookie)).json()).toEqual([]);
    expect(await firstTargetAdded()).toBe(false);
  });

  it('answers a set-up whose restic does not answer in time with 504 and stores nothing', { timeout: 120_000 }, async () => {
    await open({ restic: true, limits: testLimits({ of: (c, k) => (c === 'createTarget' ? 1 : LIMITS.of(c, k)), fileAccessMs: 10_000 }) });
    await withBackupPassword();
    const place = folder('disk1', 'backup');
    const res = await post(app, '/api/targets', { name: 'Lokale Platte', location: place }, cookie);
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: { code: 'timed_out' } });
    expect(t.targets.list()).toEqual([]);
    expect((await get(app, '/api/targets', cookie)).json()).toEqual([]);
    expect(await firstTargetAdded()).toBe(false);
    expect(t.lines).toContain('Ziel ließ sich nicht anlegen: timed_out');
  });
});

describe('changing the upload limit of a target', () => {
  const settings = { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;
  let box: Target;
  let limitChanged: Mock<(id: string) => void>;

  async function openWithBox(): Promise<void> {
    await open();
    box = t.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings, uploadLimitMbit: 20 });
    limitChanged = vi.spyOn(t.queue, 'limitChanged').mockImplementation(() => {});
  }
  const patchLimit = (id: string, body: object) => patch(app, `/api/targets/${id}`, body, cookie);

  it('stores the limit at once and tells the queue', async () => {
    await openWithBox();
    const events: ServerEvent[] = [];
    t.events.on((event) => events.push(event));
    const res = await patchLimit(box.id, { uploadLimitMbit: 40 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ cleanUpRunning: false });
    expect(t.targets.get(box.id)!.uploadLimitMbit).toBe(40);
    expect(limitChanged).toHaveBeenCalledExactlyOnceWith(box.id);
    expect(events).toEqual([{ type: 'changed', what: 'targets' }]);
    // Cleared again.
    expect((await patchLimit(box.id, { uploadLimitMbit: null })).statusCode).toBe(200);
    expect(t.targets.get(box.id)!.uploadLimitMbit).toBeNull();
    expect(limitChanged).toHaveBeenCalledTimes(2);
    // The boundaries.
    expect((await patchLimit(box.id, { uploadLimitMbit: 1 })).statusCode).toBe(200);
    expect((await patchLimit(box.id, { uploadLimitMbit: 10000 })).statusCode).toBe(200);
    expect(t.targets.get(box.id)!.uploadLimitMbit).toBe(10000);
  });

  it('says when a clean-up of that target runs', async () => {
    await openWithBox();
    const other = t.targets.add({ name: 'Zweite Box', kind: 'storagebox', repoId: 'c'.repeat(64), settings });
    t.events.emit({
      type: 'run', run: { id: 'r', itemName: null, itemIndex: 0, itemCount: 0, percent: null, waiting: 0, cleanUpTarget: { id: box.id, name: 'Storage Box', startedAt: '2026-12-10T03:00:00.000Z' } },
    });
    expect((await patchLimit(box.id, { uploadLimitMbit: 30 })).json()).toEqual({ cleanUpRunning: true });
    // The clean-up still runs: the new value reaches the queue, which never restarts it.
    expect(limitChanged).toHaveBeenCalledWith(box.id);
    expect((await patchLimit(other.id, { uploadLimitMbit: 30 })).json()).toEqual({ cleanUpRunning: false });
  });

  it('refuses an upload limit for a target in the house', async () => {
    await openWithBox();
    const local = stored('Platte', folder('disk1', 'backup'));
    const res = await patchLimit(local.id, { uploadLimitMbit: 40 });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'uploadLimitMbit' } });
    expect(t.targets.get(local.id)!.uploadLimitMbit).toBeNull();
    expect(limitChanged).not.toHaveBeenCalled();
  });

  it.each([[0], [10001], [1.5], ['40'], [-1], [true], [undefined]])('refuses %s', async (value) => {
    await openWithBox();
    const res = await patchLimit(box.id, { uploadLimitMbit: value });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'uploadLimitMbit' } });
    expect(t.targets.get(box.id)!.uploadLimitMbit).toBe(20);
    expect(limitChanged).not.toHaveBeenCalled();
  });

  it('answers 404 for a target that is not there, and 400 for a body without the field', async () => {
    await openWithBox();
    expect((await patchLimit('nope', { uploadLimitMbit: 40 })).statusCode).toBe(404);
    expect((await patch(app, `/api/targets/${box.id}`, {}, cookie)).statusCode).toBe(400);
    expect(limitChanged).not.toHaveBeenCalled();
  });

  it('checks nothing at the target', async () => {
    await openWithBox();
    const check = vi.spyOn(t.targetService, 'check');
    await patchLimit(box.id, { uploadLimitMbit: 40 });
    expect(check).not.toHaveBeenCalled();
  });
});

describe('targets over SFTP', () => {
  const HOST = 'u123456-sub1.your-storagebox.de';
  const settings = { host: HOST, port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;
  const form = {
    kind: 'storagebox', name: 'Storage Box', host: HOST, user: 'u123456-sub1', password: 'pw-geheim-1', auth: 'key', uploadLimitMbit: 20,
  };
  /** A target over SFTP in the database only. */
  const madeBox = (over: Partial<{ name: string; repoId: string; settings: RemoteSettings; uploadLimitMbit: number | null }> = {}): Target =>
    t.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings, uploadLimitMbit: 20, ...over });
  const logged = () => t.lines.join('\n');

  describe('setting up', () => {
    it('sets up a storage box and never answers with a secret', async () => {
      await open();
      const addRemote = vi.spyOn(t.targetService, 'addRemote').mockImplementation(async () => ({ target: madeBox(), keyFallback: false }));
      const res = await post(app, '/api/targets', form, cookie);
      expect(res.statusCode).toBe(201);
      const box = t.targets.list()[0]!;
      expect(res.json()).toMatchObject({
        id: box.id, name: 'Storage Box', kind: 'storagebox', place: `${HOST}/unraid-backup`,
        auth: 'key', uploadLimitMbit: 20, takesUploadLimit: true, keyFallback: false, retention: { daily: 7, weekly: 4, monthly: 12 },
      });
      // What the service gets is the cleaned input: the port and the folder are filled in.
      expect(addRemote).toHaveBeenCalledExactlyOnceWith({
        kind: 'storagebox', name: 'Storage Box', host: HOST, port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key',
        password: 'pw-geheim-1', uploadLimitMbit: 20,
      });
      for (const word of ['pw-geheim-1', '"password"', '"pass"', 'obscure']) expect(res.body, word).not.toContain(word);
      expect(logged()).not.toContain('pw-geheim-1');
      expect(await firstTargetAdded()).toBe(true);
    });

    it('tells that the login with a key did not work', async () => {
      await open();
      vi.spyOn(t.targetService, 'addRemote').mockImplementation(async () => ({ target: madeBox({ settings: { ...settings, auth: 'password' } }), keyFallback: true }));
      const res = await post(app, '/api/targets', { ...form, kind: 'sftp', port: 2222, path: 'a/b' }, cookie);
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ keyFallback: true, auth: 'password' });
    });

    it('maps the codes of a failed set-up and of a connection test', async () => {
      await open();
      const addRemote = vi.spyOn(t.targetService, 'addRemote');
      const testConnection = vi.spyOn(t.targetService, 'testConnection');
      for (const code of ['remote_unreachable', 'target_auth_failed', 'target_host_key_changed', 'target_not_writable', 'target_not_empty', 'name_taken'] as const) {
        addRemote.mockRejectedValueOnce(new TargetError(code));
        const made = await post(app, '/api/targets', form, cookie);
        expect(made.statusCode, code).toBe(409);
        expect(made.json(), code).toEqual({ error: { code } });
        testConnection.mockResolvedValueOnce({ ok: false, code });
        const tested = await post(app, '/api/targets/test', form, cookie);
        expect(tested.statusCode, code).toBe(409);
        expect(tested.json(), code).toEqual({ error: { code } });
      }
      expect(t.targets.list()).toEqual([]);
      expect(await firstTargetAdded()).toBe(false);
    });

    it('names the field of the remote form, not the one of the local form', async () => {
      await open();
      const addRemote = vi.spyOn(t.targetService, 'addRemote');
      const bad: [string, object][] = [
        ['path', { path: '../x' }], ['host', { host: 'kein host' }], ['port', { port: 0 }], ['user', { user: '' }],
        ['password', { password: '' }], ['uploadLimitMbit', { uploadLimitMbit: 0 }], ['name', { name: 'x'.repeat(41) }],
      ];
      for (const [field, over] of bad) {
        const res = await post(app, '/api/targets', { ...form, ...over }, cookie);
        expect(res.statusCode, field).toBe(400);
        expect(res.json(), field).toEqual({ error: { code: 'invalid_input', field } });
      }
      // The service's own refusal comes back with the name the remote form uses.
      addRemote.mockRejectedValueOnce(new TargetError('invalid_input', 'path'));
      expect((await post(app, '/api/targets', form, cookie)).json()).toEqual({ error: { code: 'invalid_input', field: 'path' } });
      expect(addRemote).toHaveBeenCalledTimes(1);
      // The local form keeps its own name for the folder.
      const local = await post(app, '/api/targets', { name: 'Platte', location: 5 }, cookie);
      expect(local.json()).toEqual({ error: { code: 'invalid_input', field: 'location' } });
      // A kind that is none ('usb' is one since the slice USB-Platte).
      for (const kind of [5, null, 'diskette']) {
        const res = await post(app, '/api/targets', { ...form, kind }, cookie);
        expect(res.json(), String(kind)).toEqual({ error: { code: 'invalid_input', field: 'kind' } });
      }
    });

    it('answers a failure of rclone or restic without their text, in the answer and in the log', async () => {
      await open();
      const addRemote = vi.spyOn(t.targetService, 'addRemote');
      const secret = `sftp://u123456-sub1@${HOST}:23 pass=obscured-xyz`;
      addRemote.mockRejectedValueOnce(new ResticError('init', 'other', 1, secret));
      const failed = await post(app, '/api/targets', form, cookie);
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).toEqual({ error: { code: 'target_setup_failed' } });
      addRemote.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, secret));
      expect((await post(app, '/api/targets', form, cookie)).json()).toEqual({ error: { code: 'target_setup_failed' } });
      addRemote.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'not_found', null, secret));
      expect((await post(app, '/api/targets', form, cookie)).json()).toEqual({ error: { code: 'internal_error' } });
      addRemote.mockRejectedValueOnce(new ResticError('init', 'timed_out', null, secret, 600_000));
      const late = await post(app, '/api/targets', form, cookie);
      expect(late.statusCode).toBe(504);
      expect(late.json()).toEqual({ error: { code: 'timed_out' } });
      addRemote.mockRejectedValueOnce(new Error(`connect ECONNREFUSED ${HOST}`));
      const unexpected = await post(app, '/api/targets', form, cookie);
      expect(unexpected.statusCode).toBe(500);
      expect(unexpected.json()).toEqual({ error: { code: 'internal_error' } });
      // The log names the error and its kind: no address, no user, no password.
      expect(logged()).toContain('Ziel ließ sich nicht anlegen: ResticError (other)');
      expect(logged()).toContain('Ziel ließ sich nicht anlegen: RcloneError (other)');
      for (const word of ['u123456-sub1', 'your-storagebox', 'obscured-xyz', 'sftp://', 'pw-geheim-1']) expect(logged(), word).not.toContain(word);
    });

    it('answers a missing key file like the local set-up', async () => {
      await open();
      vi.spyOn(t.targetService, 'addRemote').mockRejectedValueOnce(new EmergencyKeyMissingError('/config/secrets/emergency.key'));
      const res = await post(app, '/api/targets', form, cookie);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'emergency_key_missing' } });
    });

    it('needs the backup password first, as the service says', async () => {
      await open();
      const res = await post(app, '/api/targets', form, cookie);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'backup_password_required' } });
      expect(t.targets.list()).toEqual([]);
    });

    it('the first target is ticked by every folder without one', async () => {
      await open();
      const none = t.items.addFolder(path.join(t.sharesRoot, 'Fotos'), [], []);
      const other = t.items.addFolder(path.join(t.sharesRoot, 'Dokumente'), [], []);
      const setTargets = vi.spyOn(t.areas, 'setTargets');
      vi.spyOn(t.targetService, 'addRemote').mockImplementation(async () => ({ target: madeBox(), keyFallback: false }));
      const first = (await post(app, '/api/targets', form, cookie)).json();
      expect(t.items.get(none.id)!.targetIds).toEqual([first.id]);
      expect(t.items.get(other.id)!.targetIds).toEqual([first.id]);
      expect(t.areas.defaultTargets('folders')).toEqual([first.id]);
      expect(first.inUse).toBe(true);
      expect(first.usedBy).toEqual(['Fotos', 'Dokumente']);
      // A second target is nobody's until a folder ticks it.
      vi.spyOn(t.targetService, 'addRemote').mockImplementation(async () => ({ target: madeBox({ name: 'Zweite Box', repoId: 'c'.repeat(64) }), keyFallback: false }));
      t.items.update(other.id, { targetIds: [] });
      const second = (await post(app, '/api/targets', { ...form, name: 'Zweite Box' }, cookie)).json();
      expect(second.inUse).toBe(false);
      expect(t.items.get(other.id)!.targetIds).toEqual([]);
      expect(t.areas.defaultTargets('folders')).toEqual([first.id]);
      expect(setTargets).not.toHaveBeenCalled();
    });

    /** A container entry in the database of the app (a second connection; the app holds no store of containers in its deps). */
    function containerEntry(name: string, options: { enabled: boolean; targetIds: string[] }): string {
      const db = openDatabase(t.configDir);
      try {
        const entry = new ContainerStore(db).ensureItem(name);
        new ItemStore(db).update(entry.id, options);
        return entry.id;
      } finally {
        db.close();
      }
    }

    it('tickFirstTarget ticks the first target for switched-on containers too, when it is not over the internet', async () => {
      await open();
      const none = containerEntry('nextcloud', { enabled: true, targetIds: [] });
      const ticking = containerEntry('mariadb', { enabled: true, targetIds: ['ein-anderes-ziel'] });
      const place = path.join(t.dataRoot, 'disk1', 'x');
      fs.mkdirSync(place, { recursive: true });
      vi.spyOn(t.targetService, 'addRemote').mockImplementation(async () => ({
        target: t.targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: 'a'.repeat(64) }), keyFallback: false,
      }));
      const first = (await post(app, '/api/targets', form, cookie)).json();
      expect(t.items.get(none)!.targetIds).toEqual([first.id]);
      expect(t.items.get(ticking)!.targetIds).toEqual(['ein-anderes-ziel']);
      expect(t.areas.defaultTargets('docker')).toEqual([first.id]);
      expect(first.inUse).toBe(true);
      expect(first.usedBy).toEqual(['nextcloud']);
    });

    /** A VM entry in the database of the app (a second connection). */
    function vmEntry(uuid: string, name: string, options: { enabled: boolean; targetIds: string[] }): string {
      const db = openDatabase(t.configDir);
      try {
        const entry = new VmStore(db, new ItemStore(db), new AreaStore(db), new SettingsStore(db)).ensureItem(uuid, name);
        new ItemStore(db).update(entry.id, options);
        return entry.id;
      } finally {
        db.close();
      }
    }

    it('the first target ticks VMs and the vms area unless it is over the internet', async () => {
      await open();
      const none = vmEntry('0a1b2c3d-0000-4000-8000-000000000001', 'windows', { enabled: true, targetIds: [] });
      const place = path.join(t.dataRoot, 'disk1', 'x');
      fs.mkdirSync(place, { recursive: true });
      vi.spyOn(t.targetService, 'addRemote').mockImplementation(async () => ({
        target: t.targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: 'a'.repeat(64) }), keyFallback: false,
      }));
      const first = (await post(app, '/api/targets', form, cookie)).json();
      expect(t.items.get(none)!.targetIds).toEqual([first.id]);
      expect(t.areas.defaultTargets('vms')).toEqual([first.id]);
      expect(first.usedBy).toEqual(['windows']);
    });

    it('a first target over the internet is not ticked by VMs', async () => {
      await open();
      const none = vmEntry('0a1b2c3d-0000-4000-8000-000000000002', 'linux', { enabled: true, targetIds: [] });
      vi.spyOn(t.targetService, 'addRemote').mockImplementation(async () => ({ target: madeBox(), keyFallback: false }));
      await post(app, '/api/targets', form, cookie);
      expect(t.items.get(none)!.targetIds).toEqual([]);
      expect(t.areas.defaultTargets('vms')).toEqual([]);
    });

    it('a target ticked only by a VM is in use and names it in usedBy', async () => {
      await open();
      const target = t.targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(t.dataRoot, 'disk1', 'x'), repoId: 'a'.repeat(64) });
      fs.mkdirSync(target.location!, { recursive: true });
      vmEntry('0a1b2c3d-0000-4000-8000-000000000001', 'windows', { enabled: false, targetIds: [target.id] });
      expect((await get(app, '/api/targets', cookie)).json()[0]).toMatchObject({ inUse: true, usedBy: ['windows'] });
      const removal = await del(app, `/api/targets/${target.id}`, cookie);
      expect(removal.statusCode).toBe(409);
      expect(removal.json()).toEqual({ error: { code: 'target_in_use' } });
    });

    it('a first target over the internet is ticked by folders, not by containers (ED7)', async () => {
      await open();
      const folder = t.items.addFolder(path.join(t.sharesRoot, 'Fotos'), [], []);
      const none = containerEntry('nextcloud', { enabled: true, targetIds: [] });
      vi.spyOn(t.targetService, 'addRemote').mockImplementation(async () => ({ target: madeBox(), keyFallback: false }));
      const first = (await post(app, '/api/targets', form, cookie)).json();
      expect(t.items.get(folder.id)!.targetIds).toEqual([first.id]);
      expect(t.areas.defaultTargets('folders')).toEqual([first.id]);
      expect(t.items.get(none)!.targetIds).toEqual([]);
      expect(t.areas.defaultTargets('docker')).toEqual([]);
      expect(first.usedBy).toEqual(['Fotos']);
    });

    it('a target ticked only by a container is in use and names it in usedBy', async () => {
      await open();
      const target = t.targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(t.dataRoot, 'disk1', 'x'), repoId: 'a'.repeat(64) });
      fs.mkdirSync(target.location!, { recursive: true });
      const id = containerEntry('nextcloud', { enabled: false, targetIds: [target.id] });
      const listed = (await get(app, '/api/targets', cookie)).json();
      expect(listed[0]).toMatchObject({ inUse: true, usedBy: ['nextcloud'] });
      const removal = await del(app, `/api/targets/${target.id}`, cookie);
      expect(removal.statusCode).toBe(409);
      expect(removal.json()).toEqual({ error: { code: 'target_in_use' } });
      t.items.update(id, { targetIds: [] });
      expect((await get(app, '/api/targets', cookie)).json()[0]).toMatchObject({ inUse: false, usedBy: [] });
    });
  });

  describe('testing a connection', () => {
    it('answers what the folder at the server holds and its space, and stores nothing', async () => {
      await open();
      const testConnection = vi.spyOn(t.targetService, 'testConnection')
        .mockResolvedValue({ ok: true, folder: 'new', freeBytes: 820_000_000_000, totalBytes: 1_000_000_000_000 });
      const res = await post(app, '/api/targets/test', form, cookie);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ folder: 'new', freeBytes: 820_000_000_000, totalBytes: 1_000_000_000_000 });
      expect(testConnection.mock.calls[0]![0]).toMatchObject({ host: HOST, port: 23, path: 'unraid-backup', password: 'pw-geheim-1' });
      expect(t.targets.list()).toEqual([]);
      expect(res.body).not.toContain('pw-geheim-1');
      expect(await firstTargetAdded()).toBe(false);
    });

    it('can be pressed before a name is typed: no error at the name, and nothing is stored', async () => {
      await open();
      const testConnection = vi.spyOn(t.targetService, 'testConnection')
        .mockResolvedValue({ ok: true, folder: 'empty', freeBytes: null, totalBytes: null });
      const { name: _name, ...unnamed } = form;
      for (const body of [unnamed, { ...unnamed, name: '' }, { ...unnamed, name: '   ' }, { ...unnamed, name: null }]) {
        const res = await post(app, '/api/targets/test', body, cookie);
        expect(res.statusCode, JSON.stringify(body)).toBe(200);
        expect(res.json()).toEqual({ folder: 'empty', freeBytes: null, totalBytes: null });
      }
      for (const [input] of testConnection.mock.calls) expect(input.name.length).toBeGreaterThan(0);
      expect(t.targets.list()).toEqual([]);
      // The other fields are still checked, and a name that is too long is one the person typed.
      expect((await post(app, '/api/targets/test', { ...unnamed, host: '' }, cookie)).json()).toEqual({ error: { code: 'invalid_input', field: 'host' } });
      expect((await post(app, '/api/targets/test', { ...unnamed, password: undefined }, cookie)).json()).toEqual({ error: { code: 'invalid_input', field: 'password' } });
      expect((await post(app, '/api/targets/test', { ...unnamed, name: 'x'.repeat(41) }, cookie)).json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    });

    it('answers a program that fails without its text', async () => {
      await open();
      const testConnection = vi.spyOn(t.targetService, 'testConnection');
      testConnection.mockRejectedValueOnce(new RcloneError('rclone about', 'not_found', null, `config for ${HOST}`));
      const res = await post(app, '/api/targets/test', form, cookie);
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'internal_error' } });
      expect(logged()).toContain('Ziel ließ sich nicht prüfen: RcloneError (not_found)');
      expect(logged()).not.toContain(HOST);
    });

    it('needs a session and the request header', async () => {
      await open();
      const spy = vi.spyOn(t.targetService, 'testConnection');
      expect((await app.inject({ method: 'POST', url: '/api/targets/test', headers: { 'x-ub-request': '1' }, payload: form })).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url: '/api/targets/test', headers: { cookie }, payload: form })).statusCode).toBe(403);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('the public key', () => {
    it('shows the public key of a target that has one, and never the private one', async () => {
      await open();
      const box = madeBox();
      const targetSecrets = new TargetSecrets(t.configDir);
      targetSecrets.write(box.id, 'ssh-key.pub', 'ssh-ed25519 AAAAC3Nz unraid-backup\n');
      targetSecrets.write(box.id, 'ssh-key', 'PRIVATE-KEY-TEXT');
      const res = await get(app, `/api/targets/${box.id}/public-key`, cookie);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ publicKey: 'ssh-ed25519 AAAAC3Nz unraid-backup' });
      expect(res.body).not.toContain('PRIVATE');
    });

    it('answers 404 without a key, for a target on a path and for one that is not there', async () => {
      await open();
      const box = madeBox();
      const local = stored('Platte', folder('disk1', 'a'));
      for (const id of [box.id, local.id, 'gibt-es-nicht']) {
        const res = await get(app, `/api/targets/${id}/public-key`, cookie);
        expect(res.statusCode, id).toBe(404);
        expect(res.json(), id).toEqual({ error: { code: 'not_found' } });
      }
      expect((await get(app, `/api/targets/${box.id}/public-key`)).statusCode).toBe(401);
    });
  });
});

describe('listing a target over SFTP with what it is used for', () => {
  const HOST = 'u123456-sub1.your-storagebox.de';
  const settings = { host: HOST, port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;

  it('lists a target with place, rhythm, retention, limit, users, own numbers and older states', async () => {
    await open();
    const disk = stored('Lokale Platte', folder('disk1', 'a'));
    const box = t.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings, uploadLimitMbit: 20 });
    const fotos = t.items.addFolder(path.join(t.sharesRoot, 'Fotos'), [], [disk.id, box.id]);
    const dokumente = t.items.addFolder(path.join(t.sharesRoot, 'Dokumente'), [], [disk.id, box.id]);
    t.items.update(dokumente.id, { retention: { daily: 14, weekly: 8, monthly: 24 } });
    const alt = t.items.addFolder(path.join(t.sharesRoot, 'Alt'), [], [disk.id]);
    t.settings.set('default_schedule', JSON.stringify({ kind: 'daily', time: '03:00' }));
    t.targets.setSchedule(box.id, { kind: 'weekdays', weekdays: [7], time: '04:00' }, '2099-01-03T03:00:00.000Z');
    // Older states: Alt held states in the box once. Two pairs measured, the one that made progress last counts.
    t.pairs.ensure(alt.id, box.id);
    t.pairs.update(alt.id, box.id, { lastResult: 'ok', lastSuccessAt: '2026-11-20T03:00:00.000Z', firstComplete: true });
    // A folder whose only attempt at the box failed left no state there: no older states.
    const fehl = t.items.addFolder(path.join(t.sharesRoot, 'Fehl'), [], [disk.id]);
    t.pairs.ensure(fehl.id, box.id);
    t.pairs.update(fehl.id, box.id, { lastResult: 'error' });
    t.pairs.ensure(fotos.id, box.id);
    t.pairs.setUpload(fotos.id, box.id, { doneBytes: 1, totalBytes: 2, rateBytesPerSecond: 2_500_000, progressAt: '2026-12-01T10:00:00.000Z' });
    t.pairs.ensure(dokumente.id, box.id);
    t.pairs.setUpload(dokumente.id, box.id, { doneBytes: 1, totalBytes: 2, rateBytesPerSecond: 1_000_000, progressAt: '2026-11-30T10:00:00.000Z' });
    const setTargets = vi.spyOn(t.areas, 'setTargets');

    const res = await get(app, '/api/targets', cookie);
    expect(res.statusCode).toBe(200);
    const [shownDisk, shownBox] = res.json();
    expect(shownBox).toMatchObject({
      id: box.id, name: 'Storage Box', kind: 'storagebox', place: 'u123456-sub1.your-storagebox.de/unraid-backup', auth: 'key',
      schedule: { kind: 'weekdays', weekdays: [7], time: '04:00' }, effectiveSchedule: { kind: 'weekdays', weekdays: [7], time: '04:00' },
      nextDueAt: '2099-01-03T03:00:00.000Z', retention: { daily: 7, weekly: 4, monthly: 12 }, uploadLimitMbit: 20, takesUploadLimit: true,
      measuredBytesPerSecond: 2_500_000, usedBy: ['Fotos', 'Dokumente'], ownRetentionItems: ['Dokumente'], olderStatesOf: ['Alt'],
      inUse: true, createdAt: box.createdAt,
    });
    expect(shownDisk).toMatchObject({
      id: disk.id, place: disk.location, auth: null, schedule: null, effectiveSchedule: { kind: 'daily', time: '03:00' },
      uploadLimitMbit: null, takesUploadLimit: false, measuredBytesPerSecond: null, usedBy: ['Fotos', 'Dokumente', 'Alt', 'Fehl'],
      ownRetentionItems: ['Dokumente'], olderStatesOf: [],
    });
    expect(setTargets).not.toHaveBeenCalled();
  });

  it('writes the port of an SFTP server into its place unless it is the usual one', async () => {
    await open();
    const sftp = (name: string, port: number) =>
      t.targets.add({ name, kind: 'sftp', repoId: name.padEnd(64, '0'), settings: { host: 'nas.example.org', port, user: 'u', path: 'a/b', auth: 'password' } });
    sftp('Standard', 22);
    sftp('Anders', 2222);
    const places = (await get(app, '/api/targets', cookie)).json().map((view: { place: string; auth: string }) => [view.place, view.auth]);
    expect(places).toEqual([['nas.example.org/a/b', 'password'], ['nas.example.org:2222/a/b', 'password']]);
  });

  it('shows a rhythm that cannot be read as none, and leaves the stored text alone', async () => {
    await open();
    const disk = stored('Lokale Platte', folder('disk1', 'a'));
    const db = (t.targets as unknown as { db: DatabaseSync }).db;
    db.prepare('update targets set schedule = ?, next_due_at = ? where id = ?').run('kaputt', '2099-01-03T03:00:00.000Z', disk.id);
    const [view] = (await get(app, '/api/targets', cookie)).json();
    expect(view).toMatchObject({ schedule: null, effectiveSchedule: null, nextDueAt: null });
    expect((db.prepare('select schedule from targets where id = ?').get(disk.id) as { schedule: string }).schedule).toBe('kaputt');
  });
});

describe('changing the rhythm and the numbers of a target', () => {
  const DAILY = { kind: 'daily', time: '03:00' } as const;
  const FAR = '2099-01-01T00:00:00.000Z';
  let disk: Target;
  const patchTarget = (body: object, id = disk.id) => patch(app, `/api/targets/${id}`, body, cookie);

  async function openWithDisk(): Promise<void> {
    await open();
    disk = stored('Lokale Platte', folder('disk1', 'a'));
    t.settings.set('default_schedule', JSON.stringify(DAILY));
    t.targets.setDue(disk.id, { nextDueAt: FAR });
  }

  it('PATCH sets a due time only for a real change of the rhythm, and keeps from', async () => {
    await openWithDisk();
    const events: ServerEvent[] = [];
    t.events.on((event) => events.push(event));
    // An own rhythm that is the overall one: nothing is due sooner.
    let res = await patchTarget({ schedule: DAILY });
    expect(res.statusCode).toBe(200);
    expect(t.targets.get(disk.id)).toMatchObject({ schedule: DAILY, nextDueAt: FAR });
    expect(events).toEqual([{ type: 'changed', what: 'targets' }, { type: 'changed', what: 'overview' }]);
    // A real change sets the next time after now.
    const sundays = { kind: 'weekdays', weekdays: [7, 1, 1], time: '04:30' } as const;
    expect((await patchTarget({ schedule: { ...sundays, mehr: 1 } })).statusCode).toBe(200);
    const after = t.targets.get(disk.id)!;
    expect(after.schedule).toEqual({ kind: 'weekdays', weekdays: [1, 7], time: '04:30' });
    expect(after.nextDueAt).toBe(nextDue({ kind: 'weekdays', weekdays: [1, 7], time: '04:30' }, new Date())!.toISOString());
    // The same again: neither the rhythm nor the due time moves.
    t.targets.setDue(disk.id, { nextDueAt: FAR });
    expect((await patchTarget({ schedule: sundays })).statusCode).toBe(200);
    expect(t.targets.get(disk.id)).toMatchObject({ schedule: { kind: 'weekdays', weekdays: [1, 7], time: '04:30' }, nextDueAt: FAR });
    // Every 2 days: the first day is set once; the same rhythm sent again keeps it and the due time.
    expect((await patchTarget({ schedule: { kind: 'everyDays', days: 2, time: '02:00' } })).statusCode).toBe(200);
    const every = t.targets.get(disk.id)!;
    expect(every.schedule).toEqual({ kind: 'everyDays', days: 2, time: '02:00', from: firstDay('02:00', new Date()) });
    t.targets.setDue(disk.id, { nextDueAt: FAR });
    expect((await patchTarget({ schedule: { kind: 'everyDays', days: 2, time: '02:00' } })).statusCode).toBe(200);
    expect(t.targets.get(disk.id)).toMatchObject({ schedule: every.schedule, nextDueAt: FAR });
    // A change of the time is a change, and moves the first day with it.
    expect((await patchTarget({ schedule: { kind: 'everyDays', days: 2, time: '03:30' } })).statusCode).toBe(200);
    expect(t.targets.get(disk.id)!.nextDueAt).not.toBe(FAR);
    // null: it follows the overall schedule again, which is a change here.
    expect((await patchTarget({ schedule: null })).statusCode).toBe(200);
    expect(t.targets.get(disk.id)).toMatchObject({ schedule: null, nextDueAt: nextDue(DAILY, new Date())!.toISOString() });
    // null again changes nothing.
    t.targets.setDue(disk.id, { nextDueAt: FAR });
    expect((await patchTarget({ schedule: null })).statusCode).toBe(200);
    expect(t.targets.get(disk.id)).toMatchObject({ schedule: null, nextDueAt: FAR });
    // Only by hand: no due time.
    expect((await patchTarget({ schedule: { kind: 'manual' } })).statusCode).toBe(200);
    expect(t.targets.get(disk.id)).toMatchObject({ schedule: { kind: 'manual' }, nextDueAt: null });
  });

  it('PATCH takes everyDays without from, ignores a sent from and refuses 31 days', async () => {
    await openWithDisk();
    const res = await patchTarget({ schedule: { kind: 'everyDays', days: 2, time: '02:00', from: '1999-01-01' } });
    expect(res.statusCode).toBe(200);
    expect(t.targets.get(disk.id)!.schedule).toEqual({ kind: 'everyDays', days: 2, time: '02:00', from: firstDay('02:00', new Date()) });
    const before = t.targets.get(disk.id)!;
    for (const schedule of [
      { kind: 'everyDays', days: 31, time: '02:00' }, { kind: 'everyDays', days: 1, time: '02:00' }, { kind: 'everyDays', days: 2.5, time: '02:00' },
      { kind: 'everyDays', days: 2, time: '25:00' }, { kind: 'everyDays', days: 2 }, { kind: 'daily', time: '99:99' },
      { kind: 'weekdays', weekdays: [], time: '04:00' }, { kind: 'gibt-es-nicht' }, 'täglich', 7, [],
    ]) {
      const refused = await patchTarget({ schedule });
      expect(refused.statusCode, JSON.stringify(schedule)).toBe(400);
      expect(refused.json(), JSON.stringify(schedule)).toEqual({ error: { code: 'invalid_input', field: 'schedule' } });
    }
    expect(t.targets.get(disk.id)).toEqual(before);
  });

  it('sets the numbers of states to keep, checked as the folders\' are', async () => {
    await openWithDisk();
    expect((await patchTarget({ retention: { daily: 14, weekly: 8, monthly: 24 } })).statusCode).toBe(200);
    expect(t.targets.get(disk.id)!.retention).toEqual({ daily: 14, weekly: 8, monthly: 24 });
    for (const retention of [null, 7, { daily: 14, weekly: 8 }, { daily: 0, weekly: 0, monthly: 0 }, { daily: 1000, weekly: 0, monthly: 0 }, { daily: 1.5, weekly: 0, monthly: 0 }]) {
      const res = await patchTarget({ retention });
      expect(res.statusCode, JSON.stringify(retention)).toBe(400);
      expect(res.json(), JSON.stringify(retention)).toEqual({ error: { code: 'invalid_input', field: 'retention' } });
    }
    expect(t.targets.get(disk.id)!.retention).toEqual({ daily: 14, weekly: 8, monthly: 24 });
  });

  it('stores nothing at all when one of the values it is sent is refused', async () => {
    await open();
    const box = t.targets.add({
      name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), uploadLimitMbit: 20,
      settings: { host: 'h.example.org', port: 23, user: 'u', path: 'p', auth: 'key' },
    });
    const limitChanged = vi.spyOn(t.queue, 'limitChanged').mockImplementation(() => {});
    const res = await patch(app, `/api/targets/${box.id}`, { uploadLimitMbit: 40, schedule: DAILY, retention: { daily: 0, weekly: 0, monthly: 0 } }, cookie);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'retention' } });
    expect(t.targets.get(box.id)).toEqual(box);
    expect(limitChanged).not.toHaveBeenCalled();
    // All three at once, when they are right.
    const ok = await patch(app, `/api/targets/${box.id}`, { uploadLimitMbit: 40, schedule: DAILY, retention: { daily: 3, weekly: 2, monthly: 1 } }, cookie);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ cleanUpRunning: false });
    expect(t.targets.get(box.id)).toMatchObject({ uploadLimitMbit: 40, schedule: DAILY, retention: { daily: 3, weekly: 2, monthly: 1 } });
    expect(limitChanged).toHaveBeenCalledExactlyOnceWith(box.id);
  });

  it('answers a limit for a target in the house with the field of the limit, and a schedule alone without touching the limit', async () => {
    await openWithDisk();
    const limitChanged = vi.spyOn(t.queue, 'limitChanged').mockImplementation(() => {});
    expect((await patchTarget({ uploadLimitMbit: 20, schedule: DAILY })).json()).toEqual({ error: { code: 'invalid_input', field: 'uploadLimitMbit' } });
    expect((await patchTarget({ schedule: DAILY })).statusCode).toBe(200);
    expect(limitChanged).not.toHaveBeenCalled();
    expect((await patchTarget({ schedule: DAILY }, 'gibt-es-nicht')).statusCode).toBe(404);
  });
});

describe('removing a target over the internet', () => {
  const settings = { host: 'h.example.org', port: 23, user: 'u', path: 'p', auth: 'key' } as const;

  it('refuses to remove a target a folder ticks, and removes pairs and secrets otherwise', async () => {
    await open();
    const box = t.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings });
    const targetSecrets = new TargetSecrets(t.configDir);
    targetSecrets.write(box.id, 'rclone.conf', '[ziel]');
    targetSecrets.write(box.id, 'ssh-key', 'PRIVATE');
    const entry = t.items.addFolder(path.join(t.sharesRoot, 'Fotos'), [], [box.id]);
    t.pairs.ensure(entry.id, box.id);
    t.areas.setDefaultTargets('folders', [box.id]);
    const setTargets = vi.spyOn(t.areas, 'setTargets');

    const refused = await del(app, `/api/targets/${box.id}`, cookie);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: { code: 'target_in_use' } });
    expect(t.targets.get(box.id)).not.toBeNull();
    expect(fs.existsSync(targetSecrets.dir(box.id))).toBe(true);
    expect(t.pairs.get(entry.id, box.id)).not.toBeNull();

    // Unticked, the folder still holds states there: they go with the pair, the data at the server stays.
    t.items.update(entry.id, { targetIds: [] });
    const removed = await del(app, `/api/targets/${box.id}`, cookie);
    expect(removed.statusCode).toBe(204);
    expect(t.targets.get(box.id)).toBeNull();
    expect(t.pairs.get(entry.id, box.id)).toBeNull();
    expect(t.areas.defaultTargets('folders')).toEqual([]);
    expect(fs.existsSync(targetSecrets.dir(box.id))).toBe(false);
    expect(setTargets).not.toHaveBeenCalled();
  });

  it('removes the row first and does not fail when the files cannot be deleted; the log names the error only', async () => {
    await open();
    const box = t.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings });
    class DiskError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'DiskError';
      }
    }
    const rows: (Target | null)[] = [];
    vi.spyOn(TargetSecrets.prototype, 'remove').mockImplementation(() => {
      // By now the row is gone.
      rows.push(t.targets.get(box.id));
      throw new DiskError(`EACCES: permission denied, rmdir '/config/secrets/targets/${box.id}'`);
    });
    const res = await del(app, `/api/targets/${box.id}`, cookie);
    expect(res.statusCode).toBe(204);
    expect(rows).toEqual([null]);
    expect(t.targets.get(box.id)).toBeNull();
    expect(t.lines).toEqual(['Die Zugangsdaten eines entfernten Ziels ließen sich nicht löschen: DiskError']);
  });

  it('answers a target that is not there with 404, and removes the secrets of none', async () => {
    await open();
    const remove = vi.spyOn(TargetSecrets.prototype, 'remove');
    const res = await del(app, '/api/targets/gibt-es-nicht', cookie);
    expect(res.statusCode).toBe(404);
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('targets in OneDrive', () => {
  const SETTINGS = { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' } as const;
  const REACHABLE: TargetHealth = { reachable: true, freeBytes: 500, totalBytes: 1000 };

  /** A sign-in that is finished, over the routes with the stand-in for rclone authorize. */
  async function finishedSignIn(): Promise<string> {
    const started = await post(app, '/api/onedrive/signin', undefined, cookie);
    const id = (started.json() as { signInId: string }).signInId;
    const state = t.standIn.handles.at(-1)!.state;
    const done = await post(app, `/api/onedrive/signin/${id}/finish`, { address: `http://localhost:53682/?code=GOOD&state=${state}` }, cookie);
    expect(done.statusCode).toBe(200);
    return id;
  }

  /** What addOneDrive stores, without rclone or restic. */
  function storing() {
    return vi.spyOn(t.targetService, 'addOneDrive').mockImplementation(async (input, signedIn) =>
      t.targets.add({
        name: input.name, kind: 'onedrive', repoId: 'e'.repeat(64), uploadLimitMbit: input.uploadLimitMbit, signin: 'ok',
        settings: { path: input.path, driveId: signedIn.driveId, driveType: signedIn.driveType },
      }));
  }

  function oneDrive(name = 'OneDrive', signin: 'ok' | 'expired' | null = 'ok'): Target {
    const target = t.targets.add({ name, kind: 'onedrive', repoId: 'e'.repeat(64), settings: SETTINGS, signin: signin === 'expired' ? null : signin });
    if (signin === 'expired') t.targets.setSignin(target.id, 'expired');
    return target;
  }

  it('adds a OneDrive target from a finished sign-in and drops the sign-in', async () => {
    await open();
    const signInId = await finishedSignIn();
    const adding = storing();
    const dropping = vi.spyOn(t.signIns, 'drop');
    vi.spyOn(t.targetService, 'checkShared').mockResolvedValue(REACHABLE);
    vi.spyOn(t.targetService, 'check').mockResolvedValue(REACHABLE);
    const res = await post(app, '/api/targets', { kind: 'onedrive', name: 'OneDrive', path: 'Unraid-Backup', uploadLimitMbit: 20, signInId }, cookie);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      name: 'OneDrive', kind: 'onedrive', place: 'OneDrive/Unraid-Backup', signin: 'ok', reachable: true, uploadLimitMbit: 20, takesUploadLimit: true,
    });
    expect(adding).toHaveBeenCalledTimes(1);
    expect(adding.mock.calls[0]![0]).toEqual({ name: 'OneDrive', path: 'Unraid-Backup', uploadLimitMbit: 20 });
    expect(adding.mock.calls[0]![1]).toMatchObject({ driveId: 'abc123', driveType: 'personal' });
    expect(dropping).toHaveBeenCalledExactlyOnceWith(signInId);
    expect(() => t.signIns.signedIn(signInId)).toThrow(SignInError);
    expect(await firstTargetAdded()).toBe(true);
    // The first target there is: every folder without one ticks it.
    expect(t.areas.defaultTargets('folders')).toEqual([t.targets.list()[0]!.id]);
    // Nothing of the access in the answer.
    expect(res.body).not.toContain('A1');
    expect(res.body).not.toContain('abc123');
  });

  it('keeps the sign-in when making the target fails, and refuses what the service refuses', async () => {
    await open();
    const signInId = await finishedSignIn();
    const adding = vi.spyOn(t.targetService, 'addOneDrive');
    const dropping = vi.spyOn(t.signIns, 'drop');
    const add = (body: object) => post(app, '/api/targets', { kind: 'onedrive', name: 'OneDrive', path: 'Unraid-Backup', signInId, ...body }, cookie);

    adding.mockRejectedValueOnce(new TargetError('name_taken', 'name'));
    let res = await add({});
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'name_taken', field: 'name' } });
    // The same sign-in serves the next try: another name.
    expect(dropping).not.toHaveBeenCalled();
    expect(t.signIns.signedIn(signInId)).toMatchObject({ driveId: 'abc123' });
    expect(await firstTargetAdded()).toBe(false);

    // Checked before the service is asked, and the answer names the field only, never the value.
    adding.mockClear();
    res = await add({ name: '' });
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    res = await add({ path: '../nein' });
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'path' } });
    res = await add({ uploadLimitMbit: 0 });
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'uploadLimitMbit' } });
    res = await add({ signInId: 'GEHEIM-nicht-erlaubt' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input' } });
    expect(res.body).not.toContain('GEHEIM');
    // A sign-in nobody knows.
    res = await add({ signInId: '00000000-0000-4000-8000-000000000000' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'signin_not_found' } });
    expect(adding).not.toHaveBeenCalled();

    // A missing program says nothing about the sign-in: the general answer, never onedrive_unreachable.
    adding.mockRejectedValueOnce(new RcloneError('rclone', 'not_installed', 0, 'geheim-123'));
    res = await add({});
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines.join('\n')).not.toContain('geheim-123');
    expect(dropping).not.toHaveBeenCalled();
  });

  it('answers signin_not_found when the sign-in went away while the target was made', async () => {
    await open();
    // Adding: the sign-in ends while the add waits; the service then finds no file and fails with a plain Error.
    let signInId = await finishedSignIn();
    vi.spyOn(t.targetService, 'addOneDrive').mockImplementation(async () => {
      await t.signIns.drop(signInId);
      throw new Error('ENOENT: no such file, open geheim-123');
    });
    let res = await post(app, '/api/targets', { kind: 'onedrive', name: 'OneDrive', path: 'Unraid-Backup', signInId }, cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'signin_not_found' } });
    expect(res.body).not.toContain('geheim-123');
    expect(t.lines.join('\n')).not.toContain('geheim-123');
    // The error stays traceable: its name in the log, nothing of its message.
    expect(t.lines.filter((line) => line.includes('anlegen'))).toEqual(['Ziel ließ sich nicht anlegen: Error']);
    expect(t.targets.list()).toEqual([]);

    // Signing in again: the same.
    const target = oneDrive();
    signInId = await finishedSignIn();
    const again = vi.spyOn(t.targetService, 'reSignIn').mockImplementation(async () => {
      await t.signIns.drop(signInId);
      throw new Error('The sign-in has no access');
    });
    res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'signin_not_found' } });
    expect(t.lines).toContain('Ziel ließ sich nicht anmelden: Error');
    expect(t.lines.join('\n')).not.toContain('has no access');

    // The sign-in is still there: the error is unexpected, 500 and the name only in the log.
    again.mockRejectedValue(new SyntaxError('Unexpected token x in "geheim-123"'));
    signInId = await finishedSignIn();
    res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.lines.some((line) => line.includes('SyntaxError'))).toBe(true);
    expect(t.lines.join('\n')).not.toContain('geheim-123');
    // A failed sign-in again is not dropped: the owner tries again with it.
    expect(t.signIns.signedIn(signInId)).toMatchObject({ driveId: 'abc123' });
  });

  it('signs a OneDrive target in again and refuses another kind', async () => {
    await open();
    const target = oneDrive('OneDrive', 'expired');
    const box = t.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings: { host: 'h.example', port: 23, user: 'u', path: 'p', auth: 'key' } });
    const signInId = await finishedSignIn();
    // As the service does it: the check that reaches Microsoft sets the sign-in 'ok'.
    const again = vi.spyOn(t.targetService, 'reSignIn').mockImplementation(async (id) => {
      t.targets.setSignin(id, 'ok');
      return REACHABLE;
    });
    const checking = vi.spyOn(t.targetService, 'check');
    const dropping = vi.spyOn(t.signIns, 'drop');
    const res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: target.id, kind: 'onedrive', place: 'OneDrive/Unraid-Backup', signin: 'ok', reachable: true, freeBytes: 500 });
    expect(again).toHaveBeenCalledTimes(1);
    expect(again.mock.calls[0]![0]).toBe(target.id);
    expect(again.mock.calls[0]![1]).toMatchObject({ driveId: 'abc123' });
    // The check of the service is the one of this request: the view asks no second one.
    expect(checking).not.toHaveBeenCalled();
    expect(dropping).toHaveBeenCalledExactlyOnceWith(signInId);

    // Another kind, an unknown target, an unknown sign-in.
    again.mockClear();
    const other = await finishedSignIn();
    let refused = await post(app, `/api/targets/${box.id}/signin`, { signInId: other }, cookie);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toEqual({ error: { code: 'invalid_input' } });
    refused = await post(app, '/api/targets/gibt-es-nicht/signin', { signInId: other }, cookie);
    expect(refused.statusCode).toBe(404);
    expect(refused.json()).toEqual({ error: { code: 'not_found' } });
    refused = await post(app, `/api/targets/${target.id}/signin`, { signInId: '00000000-0000-4000-8000-000000000000' }, cookie);
    expect(refused.statusCode).toBe(404);
    expect(refused.json()).toEqual({ error: { code: 'signin_not_found' } });
    // An id that is none is a wrong input, as on the add route.
    for (const bad of [42, '', 'keine-uuid', null]) {
      refused = await post(app, `/api/targets/${target.id}/signin`, { signInId: bad }, cookie);
      expect(refused.statusCode, String(bad)).toBe(400);
      expect(refused.json()).toEqual({ error: { code: 'invalid_input' } });
    }
    expect(again).not.toHaveBeenCalled();
    // Nothing of these dropped the sign-in that was left.
    expect(t.signIns.signedIn(other)).toMatchObject({ driveId: 'abc123' });
  });

  it('answers ok and not reachable after a new sign-in whose check cannot reach Microsoft, and expired after two refusals', async () => {
    // Through the real reSignIn and check of the service; only rclone's about is a stand-in.
    await open();
    const target = oneDrive('OneDrive', 'expired');
    const about = vi.spyOn(RcloneClient.prototype, 'about');
    vi.spyOn(t.targetService, 'checkShared').mockResolvedValue(REACHABLE);

    // The check after it fails without a refusal: the page shows reSignInDoneUnreachable, not „abgelaufen“.
    about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, 'dial tcp: no such host'));
    let signInId = await finishedSignIn();
    let res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: target.id, signin: 'ok', reachable: false });
    expect(t.targets.get(target.id)!.signin).toBe('ok');

    // Microsoft refuses the new access twice: expired again.
    about.mockRejectedValueOnce(new RcloneError('rclone about', 'signin_expired', 1, ''))
      .mockRejectedValueOnce(new RcloneError('rclone about', 'signin_expired', 1, ''));
    signInId = await finishedSignIn();
    res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: target.id, signin: 'expired', reachable: false });
    expect(t.targets.get(target.id)!.signin).toBe('expired');
    expect(about).toHaveBeenCalledTimes(3);
  });

  it('answers ok to a new sign-in although an older check stored expired', async () => {
    // Through the real reSignIn and check of the service; rclone's about and restic's repositoryId are stand-ins.
    await open();
    const target = oneDrive('OneDrive', 'expired');
    vi.spyOn(t.targetService, 'checkShared').mockResolvedValue(REACHABLE);
    vi.spyOn(ResticClient.prototype, 'repositoryId').mockResolvedValue(target.repoId);
    vi.spyOn(RcloneClient.prototype, 'about').mockImplementationOnce(async () => {
      // reSignIn has stored 'ok' by now; an older check, still asking with the old access, stores 'expired' now.
      expect(t.targets.get(target.id)!.signin).toBe('ok');
      t.targets.setSignin(target.id, 'expired');
      return { totalBytes: 1000, usedBytes: 500, freeBytes: 500 };
    });
    const signInId = await finishedSignIn();
    const res = await post(app, '/api/targets/' + target.id + '/signin', { signInId }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: target.id, signin: 'ok', reachable: true });
    expect(t.targets.get(target.id)!.signin).toBe('ok');
    const listed = await get(app, '/api/targets', cookie);
    expect(listed.json()).toMatchObject([{ id: target.id, signin: 'ok' }]);
  });

  it('answers 201 and 200 although the sign-in cannot be dropped once the target stands', async () => {
    await open();
    storing();
    vi.spyOn(t.targetService, 'check').mockResolvedValue(REACHABLE);
    vi.spyOn(t.targetService, 'checkShared').mockResolvedValue(REACHABLE);
    vi.spyOn(t.signIns, 'drop').mockRejectedValue(new SyntaxError('Unexpected token x in "geheim-123"'));
    let signInId = await finishedSignIn();
    const added = await post(app, '/api/targets', { kind: 'onedrive', name: 'OneDrive', path: 'Unraid-Backup', signInId }, cookie);
    expect(added.statusCode).toBe(201);
    expect(await firstTargetAdded()).toBe(true);
    expect(t.targets.list()).toHaveLength(1);

    const target = t.targets.list()[0]!;
    vi.spyOn(t.targetService, 'reSignIn').mockResolvedValue(REACHABLE);
    signInId = await finishedSignIn();
    const again = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: target.id, signin: 'ok' });
    // The log names the error, nothing of its message.
    expect(t.lines.filter((line) => line.includes('SyntaxError'))).toHaveLength(2);
    expect(t.lines.join('\n')).not.toContain('geheim-123');
  });

  it('answers signin_other_account for another Microsoft account', async () => {
    await open();
    const target = oneDrive();
    const signInId = await finishedSignIn();
    vi.spyOn(t.targetService, 'reSignIn').mockRejectedValue(new TargetError('signin_other_account'));
    const dropping = vi.spyOn(t.signIns, 'drop');
    const res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'signin_other_account' } });
    expect(dropping).not.toHaveBeenCalled();
  });

  it('shows signin and place of a OneDrive target, and no signin for the others', async () => {
    await open();
    const drive = oneDrive('OneDrive', null);
    const disk = stored('Lokale Platte', folder('disk1', 'a'));
    vi.spyOn(t.targetService, 'checkShared').mockResolvedValue(REACHABLE);
    const res = await get(app, '/api/targets', cookie);
    expect(res.statusCode).toBe(200);
    const views = res.json() as Record<string, unknown>[];
    const driveView = views.find((v) => v.id === drive.id)!;
    // Not checked yet: nothing says it is expired.
    expect(driveView).toMatchObject({ place: 'OneDrive/Unraid-Backup', signin: 'ok', kind: 'onedrive', auth: null });
    const diskView = views.find((v) => v.id === disk.id)!;
    expect('signin' in diskView).toBe(false);
    expect(diskView.place).toBe(disk.location);
    // The drive's id and type are no part of the view.
    expect(JSON.stringify(views)).not.toContain('abc123');
    t.targets.setSignin(drive.id, 'expired');
    const again = (await get(app, '/api/targets', cookie)).json() as Record<string, unknown>[];
    expect(again.find((v) => v.id === drive.id)).toMatchObject({ signin: 'expired' });
  });

  it('answers expired on the first check that finds it', async () => {
    await open();
    const drive = oneDrive('OneDrive', 'ok');
    expect(t.targets.get(drive.id)!.signin).toBe('ok');
    // The check finds the refusal: it stores 'expired' and says so; the list was read before it.
    const checking = vi.spyOn(t.targetService, 'checkShared').mockImplementation(async (id) => {
      t.targets.setSignin(id, 'expired');
      return { reachable: false, freeBytes: null, totalBytes: null, problem: 'signin_expired' };
    });
    let res = await get(app, '/api/targets', cookie);
    expect(res.json()).toMatchObject([{ id: drive.id, signin: 'expired', reachable: false }]);
    expect(checking).toHaveBeenCalledTimes(1);

    // Only the answer of the check says it (the store could not be written): still expired in this answer.
    t.targets.setSignin(drive.id, 'ok');
    checking.mockImplementation(async () => ({ reachable: false, freeBytes: null, totalBytes: null, problem: 'signin_expired' }));
    res = await get(app, '/api/targets', cookie);
    expect(res.json()).toMatchObject([{ signin: 'expired', reachable: false }]);

    // Only the stored value says it: read after the check, so it shows too.
    checking.mockImplementation(async (id) => {
      t.targets.setSignin(id, 'expired');
      return { reachable: false, freeBytes: null, totalBytes: null };
    });
    t.targets.setSignin(drive.id, 'ok');
    res = await get(app, '/api/targets', cookie);
    expect(res.json()).toMatchObject([{ signin: 'expired' }]);

    // A check that reaches Microsoft sets it 'ok' again, and the answer says so.
    checking.mockImplementation(async (id) => {
      t.targets.setSignin(id, 'ok');
      return REACHABLE;
    });
    res = await get(app, '/api/targets', cookie);
    expect(res.json()).toMatchObject([{ signin: 'ok', reachable: true }]);
  });

  it('leaves the config file untouched when the limit, rhythm or retention change', async () => {
    await open();
    const drive = oneDrive();
    const secrets = new TargetSecrets(t.configDir);
    secrets.write(drive.id, 'rclone.conf', '[remote]\ntype = onedrive\ntoken = {"access_token":"A1","refresh_token":"R1"}\ndrive_id = abc123\n');
    const file = secrets.file(drive.id, 'rclone.conf');
    const before = { bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs };
    vi.spyOn(t.queue, 'limitChanged').mockImplementation(() => {});
    const patchDrive = (body: object) => patch(app, `/api/targets/${drive.id}`, body, cookie);
    expect((await patchDrive({ uploadLimitMbit: 30 })).statusCode).toBe(200);
    expect((await patchDrive({ schedule: { kind: 'daily', time: '04:00' } })).statusCode).toBe(200);
    expect((await patchDrive({ retention: { daily: 3, weekly: 2, monthly: 1 } })).statusCode).toBe(200);
    expect(t.targets.get(drive.id)).toMatchObject({ uploadLimitMbit: 30, schedule: { kind: 'daily', time: '04:00' }, retention: { daily: 3, weekly: 2, monthly: 1 } });
    expect(fs.readFileSync(file).equals(before.bytes)).toBe(true);
    expect(fs.statSync(file).mtimeMs).toBe(before.mtime);

    // The same for a Google Drive target (Spec G8: the app writes its file only at the four places named there).
    const google = t.targets.add({ name: 'Google Drive', kind: 'gdrive', repoId: 'f'.repeat(64), settings: { path: 'Unraid-Backup' }, signin: 'ok' });
    secrets.write(google.id, 'rclone.conf', googleDriveConfig());
    const googleFile = secrets.file(google.id, 'rclone.conf');
    const googleBefore = { bytes: fs.readFileSync(googleFile), mtime: fs.statSync(googleFile).mtimeMs };
    const patchGoogle = (body: object) => patch(app, `/api/targets/${google.id}`, body, cookie);
    expect((await patchGoogle({ uploadLimitMbit: 30 })).statusCode).toBe(200);
    expect((await patchGoogle({ schedule: { kind: 'daily', time: '04:00' } })).statusCode).toBe(200);
    expect((await patchGoogle({ retention: { daily: 3, weekly: 2, monthly: 1 } })).statusCode).toBe(200);
    expect(t.targets.get(google.id)).toMatchObject({ uploadLimitMbit: 30, schedule: { kind: 'daily', time: '04:00' }, retention: { daily: 3, weekly: 2, monthly: 1 } });
    expect(fs.readFileSync(googleFile).equals(googleBefore.bytes)).toBe(true);
    expect(fs.statSync(googleFile).mtimeMs).toBe(googleBefore.mtime);
  });
});

describe('targets in Google Drive', () => {
  const REACHABLE: TargetHealth = { reachable: true, freeBytes: 500, totalBytes: 1000 };

  /** A sign-in at Google that is finished, over the routes (the stand-in grants at its first question, about 1 s on). */
  async function finishedGoogleSignIn(): Promise<string> {
    t.googleClients.set(TEST_CLIENT);
    const started = await post(app, '/api/gdrive/signin', undefined, cookie);
    expect(started.statusCode).toBe(201);
    const id = (started.json() as { signInId: string }).signInId;
    await vi.waitFor(async () => {
      expect((await get(app, `/api/gdrive/signin/${id}`, cookie)).json()).toEqual({ phase: 'signed_in', code: null });
    }, { timeout: 15_000, interval: 50 });
    return id;
  }

  function googleDrive(name = 'Google Drive', signin: 'ok' | 'expired' = 'ok'): Target {
    // Each its own repository id: the store refuses a second target with the same one.
    const repoId = String(t.targets.list().length + 1).padStart(64, 'f');
    const target = t.targets.add({ name, kind: 'gdrive', repoId, settings: { path: 'Unraid-Backup' }, signin: 'ok' });
    if (signin === 'expired') t.targets.setSignin(target.id, 'expired');
    return target;
  }

  it('adds a Google Drive target from a finished sign-in and drops the sign-in', { timeout: 30_000 }, async () => {
    await open();
    const signInId = await finishedGoogleSignIn();
    const adding = vi.spyOn(t.targetService, 'addGoogleDrive').mockImplementation(async (input) =>
      t.targets.add({
        name: input.name, kind: 'gdrive', repoId: 'e'.repeat(64), uploadLimitMbit: input.uploadLimitMbit, signin: 'ok',
        settings: { path: input.path },
      }));
    const dropping = vi.spyOn(t.googleSignIns, 'drop');
    vi.spyOn(t.targetService, 'checkShared').mockResolvedValue(REACHABLE);
    const checking = vi.spyOn(t.targetService, 'check').mockResolvedValue(REACHABLE);
    const res = await post(app, '/api/targets', { kind: 'gdrive', name: 'Google Drive', path: '/Unraid-Backup/', uploadLimitMbit: 20, signInId }, cookie);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      name: 'Google Drive', kind: 'gdrive', place: 'Google Drive/Unraid-Backup', signin: 'ok', reachable: true, freeBytes: 500,
      uploadLimitMbit: 20, takesUploadLimit: true, auth: null,
    });
    // The folder as the rule cleans it; the sign-in's file, as the sign-in hands it over.
    expect(adding).toHaveBeenCalledTimes(1);
    expect(adding.mock.calls[0]![0]).toEqual({ name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: 20 });
    expect(adding.mock.calls[0]![1]).toEqual({ configFile: path.join(t.configDir, 'secrets', 'tmp', signInId, 'rclone.conf') });
    // A check of its own for a target just set up.
    expect(checking).toHaveBeenCalledExactlyOnceWith(t.targets.list()[0]!.id);
    expect(dropping).toHaveBeenCalledExactlyOnceWith(signInId);
    expect(() => t.googleSignIns.signedIn(signInId)).toThrow(GoogleSignInError);
    expect(await firstTargetAdded()).toBe(true);
    expect(t.areas.defaultTargets('folders')).toEqual([t.targets.list()[0]!.id]);
    // Nothing of the access or the client in the answer.
    for (const secret of [TEST_CLIENT.clientSecret, STAND_IN_GOOGLE.access, STAND_IN_GOOGLE.refresh, 'geheimer-geraetecode']) {
      expect(res.body, secret).not.toContain(secret);
    }
    // In the list as well.
    const listed = (await get(app, '/api/targets', cookie)).json() as Record<string, unknown>[];
    expect(listed).toMatchObject([{ kind: 'gdrive', place: 'Google Drive/Unraid-Backup', signin: 'ok' }]);
  });

  it('signs a Google Drive target in again and answers gdrive_other_account', { timeout: 30_000 }, async () => {
    await open();
    const target = googleDrive('Google Drive', 'expired');
    let signInId = await finishedGoogleSignIn();
    // As the service does it: the check that reaches Google sets the sign-in 'ok'.
    const again = vi.spyOn(t.targetService, 'reSignInGoogle').mockImplementation(async (id) => {
      t.targets.setSignin(id, 'ok');
      return REACHABLE;
    });
    const reSignInMicrosoft = vi.spyOn(t.targetService, 'reSignIn');
    const checking = vi.spyOn(t.targetService, 'check');
    const dropping = vi.spyOn(t.googleSignIns, 'drop');
    let res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: target.id, kind: 'gdrive', place: 'Google Drive/Unraid-Backup', signin: 'ok', reachable: true, freeBytes: 500 });
    expect(again).toHaveBeenCalledExactlyOnceWith(target.id, { configFile: path.join(t.configDir, 'secrets', 'tmp', signInId, 'rclone.conf') });
    // Never the sign-in at Microsoft, and the view asks no second check.
    expect(reSignInMicrosoft).not.toHaveBeenCalled();
    expect(checking).not.toHaveBeenCalled();
    expect(dropping).toHaveBeenCalledExactlyOnceWith(signInId);

    // Another account: refused, nothing dropped, the sign-in serves the next try.
    signInId = await finishedGoogleSignIn();
    again.mockRejectedValueOnce(new TargetError('gdrive_other_account'));
    dropping.mockClear();
    res = await post(app, `/api/targets/${target.id}/signin`, { signInId }, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'gdrive_other_account' } });
    expect(dropping).not.toHaveBeenCalled();
    expect(t.googleSignIns.signedIn(signInId)).toMatchObject({ configFile: expect.any(String) });

    // A sign-in at Microsoft is no sign-in at Google, and the other way round.
    const microsoft = (await post(app, '/api/onedrive/signin', undefined, cookie)).json() as { signInId: string };
    res = await post(app, `/api/targets/${target.id}/signin`, { signInId: microsoft.signInId }, cookie);
    expect([res.statusCode, res.json()]).toEqual([404, { error: { code: 'gdrive_signin_not_found' } }]);
    const drive = t.targets.add({ name: 'OneDrive', kind: 'onedrive', repoId: 'e'.repeat(64), settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' }, signin: 'ok' });
    res = await post(app, `/api/targets/${drive.id}/signin`, { signInId }, cookie);
    expect([res.statusCode, res.json()]).toEqual([404, { error: { code: 'signin_not_found' } }]);
    expect(reSignInMicrosoft).not.toHaveBeenCalled();
  });

  it('shows client_refused in the row of a Google Drive target from this check', async () => {
    await open();
    const google = googleDrive();
    const expired = googleDrive('Meine Bilder 2024', 'expired');
    const drive = t.targets.add({ name: 'OneDrive', kind: 'onedrive', repoId: 'e'.repeat(64), settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' }, signin: 'ok' });
    const disk = stored('Lokale Platte', folder('disk1', 'a'));
    const refused: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null, problem: 'client_refused' };
    const checking = vi.spyOn(t.targetService, 'checkShared').mockResolvedValue(refused);
    let views = (await get(app, '/api/targets', cookie)).json() as Record<string, unknown>[];
    const view = (id: string) => views.find((v) => v.id === id)!;
    // Only from this check: also above a stored 'expired' (a new sign-in would not help while Google refuses the client).
    expect(view(google.id)).toMatchObject({ signin: 'client_refused', reachable: false, place: 'Google Drive/Unraid-Backup' });
    expect(view(expired.id)).toMatchObject({ signin: 'client_refused', reachable: false });
    // Never stored.
    expect(t.targets.get(google.id)!.signin).toBe('ok');
    expect(t.targets.get(expired.id)!.signin).toBe('expired');
    // A OneDrive target never shows a state of Google: the same health shows what OneDrive always showed.
    expect(view(drive.id)).toMatchObject({ signin: 'ok', reachable: false });
    t.targets.setSignin(drive.id, 'expired');
    views = (await get(app, '/api/targets', cookie)).json() as Record<string, unknown>[];
    expect(view(drive.id)).toMatchObject({ signin: 'expired' });
    // A target without a sign-in has no state of one.
    expect('signin' in view(disk.id)).toBe(false);

    // The next check reaches Google: ok again, nothing kept from before; a stored 'expired' shows as it did.
    checking.mockResolvedValue(REACHABLE);
    views = (await get(app, '/api/targets', cookie)).json() as Record<string, unknown>[];
    expect(view(google.id)).toMatchObject({ signin: 'ok', reachable: true });
    expect(view(expired.id)).toMatchObject({ signin: 'expired' });
    // Two refusals in this check: expired, as at OneDrive.
    checking.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null, problem: 'signin_expired' });
    views = (await get(app, '/api/targets', cookie)).json() as Record<string, unknown>[];
    expect(view(google.id)).toMatchObject({ signin: 'expired' });
  });
});

describe('checking a target (Etappe 7, Design 4.5 to 4.11)', () => {
  const BOX_SETTINGS = { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;
  const checkUrl = (id: string): string => `/api/targets/${id}/check`;

  it('POST check answers 202 with runId, 404, 409 target_taken_over, check_held and check_deferred', async () => {
    await open();
    const target = stored('Lokale Platte', folder('disk1', 'backup'));
    // The queue is busy: the check waits, and asked again gives the same run.
    let release!: () => void;
    const busy = t.queue.exclusive(() => new Promise<void>((resolve) => {
      release = resolve;
    }));
    const first = await post(app, checkUrl(target.id), undefined, cookie);
    expect(first.statusCode).toBe(202);
    const { runId } = first.json() as { runId: string };
    expect(t.runs.get(runId)).toMatchObject({ kind: 'check', trigger: 'manual', scope: { kind: 'target', targetId: target.id }, startedAt: null });
    expect((await post(app, checkUrl(target.id), undefined, cookie)).json()).toEqual({ runId });
    release();
    await busy;
    await t.queue.idle();
    expect(t.runs.get(runId)!.finishedAt).not.toBeNull();

    const unknown = await post(app, checkUrl('gibt-es-nicht'), undefined, cookie);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: { code: 'not_found' } });

    const before = t.runs.list(100).length;
    // The window after an interrupted run.
    t.settings.set(LOCKS_SUSPECT_SETTING, new Date(Date.now() + 10 * 60_000).toISOString());
    const held = await post(app, checkUrl(target.id), undefined, cookie);
    expect(held.statusCode).toBe(409);
    expect(held.json()).toEqual({ error: { code: 'check_held' } });
    // Taken over comes first.
    t.targets.takenOver(target.id, '2026-12-09T02:00:00.000Z', 'andere-installation');
    const taken = await post(app, checkUrl(target.id), undefined, cookie);
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toEqual({ error: { code: 'target_taken_over' } });
    t.settings.set(LOCKS_SUSPECT_SETTING, '');

    // A first upload begun at a target over the internet.
    const box = t.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings: BOX_SETTINGS });
    const docs = path.join(t.sharesRoot, 'Dokumente');
    fs.mkdirSync(docs, { recursive: true });
    const item = t.items.addFolder(docs, [], [box.id]);
    t.pairs.ensure(item.id, box.id);
    t.pairs.setUpload(item.id, box.id, { doneBytes: 1_000_000 });
    const deferred = await post(app, checkUrl(box.id), undefined, cookie);
    expect(deferred.statusCode).toBe(409);
    expect(deferred.json()).toEqual({ error: { code: 'check_deferred' } });
    // Nothing was queued for any refusal.
    expect(t.runs.list(100)).toHaveLength(before);
  });

  it('PATCH checkPercent takes 1, 2, 5, 10, 20 and refuses others', async () => {
    await open();
    const target = stored('Lokale Platte', folder('disk1', 'backup'));
    const events: ServerEvent[] = [];
    t.events.on((event) => events.push(event));
    for (const percent of [1, 2, 5, 10, 20]) {
      const res = await patch(app, `/api/targets/${target.id}`, { checkPercent: percent }, cookie);
      expect(res.statusCode).toBe(200);
      expect(t.targets.check(target.id)!.percent).toBe(percent);
    }
    expect(events.filter((event) => event.type === 'changed' && event.what === 'targets')).toHaveLength(5);
    for (const percent of [0, 3, 50, 100, -1, 2.5, '5', null, true]) {
      const res = await patch(app, `/api/targets/${target.id}`, { checkPercent: percent }, cookie);
      expect(res.statusCode, JSON.stringify(percent)).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'checkPercent' } });
    }
    // Nothing of a refused request is stored, not even what was valid beside it.
    const mixed = await patch(app, `/api/targets/${target.id}`, { retention: { daily: 3, weekly: 2, monthly: 1 }, checkPercent: 7 }, cookie);
    expect(mixed.statusCode).toBe(400);
    expect(t.targets.get(target.id)!.retention).toEqual({ daily: 7, weekly: 4, monthly: 12 });
    expect(t.targets.check(target.id)!.percent).toBe(20);
  });

  it('POST prune answers 409 clean_up_damaged after a damaged check', async () => {
    await open();
    const target = stored('Lokale Platte', folder('disk1', 'backup'));
    t.targets.checkDamaged(target.id, '2026-12-09T02:00:00.000Z', { errors: 2, brokenPacks: 1, repairIndex: false });
    const res = await post(app, `/api/targets/${target.id}/prune`, undefined, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'clean_up_damaged' } });
    await t.queue.idle();
    expect(t.runs.list(10)).toEqual([]);
    // 404 comes first.
    expect((await post(app, '/api/targets/gibt-es-nicht/prune', undefined, cookie)).statusCode).toBe(404);
    // Before clean_up_held too.
    t.settings.set(LOCKS_SUSPECT_SETTING, new Date(Date.now() + 10 * 60_000).toISOString());
    expect((await post(app, `/api/targets/${target.id}/prune`, undefined, cookie)).json()).toEqual({ error: { code: 'clean_up_damaged' } });
  });

  it('POST prune answers 409 target_taken_over at a target another server took over, and calls nothing there', async () => {
    await open();
    const target = stored('Lokale Platte', folder('disk1', 'backup'));
    const exclusive = vi.spyOn(t.queue, 'exclusive');
    t.targets.takenOver(target.id, '2026-12-09T02:00:00.000Z', 'andere-installation');
    const res = await post(app, `/api/targets/${target.id}/prune`, undefined, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'target_taken_over' } });
    // Before any work: nothing waits for the queue, nothing is recorded.
    expect(exclusive).not.toHaveBeenCalled();
    await t.queue.idle();
    expect(t.runs.list(10)).toEqual([]);
    // Also before clean_up_damaged and clean_up_held.
    t.targets.checkDamaged(target.id, '2026-12-09T02:00:00.000Z', { errors: 2, brokenPacks: 1, repairIndex: false });
    t.settings.set(LOCKS_SUSPECT_SETTING, new Date(Date.now() + 10 * 60_000).toISOString());
    expect((await post(app, `/api/targets/${target.id}/prune`, undefined, cookie)).json()).toEqual({ error: { code: 'target_taken_over' } });
  });

  it('POST prune: a target taken over while the work waited for room is left alone', async () => {
    await open();
    const target = stored('Lokale Platte', folder('disk1', 'backup'));
    const original = t.queue.exclusive.bind(t.queue);
    // The run that made room saved the settings and found the target taken over, before the work began.
    vi.spyOn(t.queue, 'exclusive').mockImplementation((work, options) => {
      t.targets.takenOver(target.id, '2026-12-09T02:00:00.000Z', 'andere-installation');
      return original(work, options);
    });
    const check = vi.spyOn(t.targetService, 'check');
    const res = await post(app, `/api/targets/${target.id}/prune`, undefined, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'target_taken_over' } });
    await t.queue.idle();
    // Nothing was called at the target, nothing recorded.
    expect(check).not.toHaveBeenCalled();
    expect(t.runs.list(10)).toEqual([]);
  });

  it('POST prune answers 409 check_yielding when a check that makes room does not end in time', async () => {
    await open();
    const target = stored('Lokale Platte', folder('disk1', 'backup'));
    vi.spyOn(t.queue, 'exclusive').mockImplementation(() => Promise.reject(new YieldTimeoutError('check')));
    const res = await post(app, `/api/targets/${target.id}/prune`, undefined, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'check_yielding' } });
  });

  it('GET targets carries appSettingsSavedAt, takenOverAt, takeBackPending, otherWriter only unconfirmed, and check with dueAt and the download estimate only over the internet', async () => {
    await open();
    const local = stored('Lokale Platte', folder('disk1', 'backup'));
    const box = t.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), settings: BOX_SETTINGS });
    const created = t.targets.get(local.id)!.createdAt;
    const views = async (): Promise<Record<string, Record<string, unknown>>> => {
      const listed = (await get(app, '/api/targets', cookie)).json() as Record<string, unknown>[];
      return Object.fromEntries(listed.map((view) => [view.name as string, view]));
    };

    let seen = await views();
    expect(seen['Lokale Platte']).toMatchObject({
      appSettingsSavedAt: null, takenOverAt: null, takeBackPending: false, otherWriter: null,
      check: {
        percent: 5, lastCompleteAt: null, result: null, resultAt: null,
        dueAt: new Date(Date.parse(created) + 2_548_800_000).toISOString(), open: null, damage: null, downloadEstimateBytes: null,
      },
    });

    t.targets.appSettingsSaved(local.id, '2026-12-09T02:10:00.000Z');
    t.targets.takenOver(local.id, '2026-12-09T03:00:00.000Z', 'andere-installation');
    t.targets.setUsedBytes(local.id, 1_000_000);
    t.targets.setUsedBytes(box.id, 1_000_000);
    t.targets.setCheckPercent(box.id, 2);
    t.targets.beginCheckRound(box.id, '2026-12-09T02:00:00.000Z');
    t.targets.checkPartDone(box.id);
    t.targets.otherWriter(box.id, '2026-12-09T04:00:00.000Z');
    seen = await views();
    expect(seen['Lokale Platte']).toMatchObject({
      appSettingsSavedAt: '2026-12-09T02:10:00.000Z', takenOverAt: '2026-12-09T03:00:00.000Z', takeBackPending: false,
      check: { downloadEstimateBytes: null },
    });
    expect(seen['Storage Box']).toMatchObject({
      otherWriter: { at: '2026-12-09T04:00:00.000Z' },
      check: { percent: 2, open: { partsDone: 1, parts: 2, startedAt: '2026-12-09T02:00:00.000Z' }, downloadEstimateBytes: 20_000 },
    });

    // Confirmed: gone; a newer state of the other: back.
    t.targets.ackOtherWriter(box.id);
    t.targets.takeBack(local.id);
    seen = await views();
    expect(seen['Storage Box']!.otherWriter).toBeNull();
    expect(seen['Lokale Platte']).toMatchObject({ takenOverAt: null, takeBackPending: true });
    t.targets.otherWriter(box.id, '2026-12-09T05:00:00.000Z');
    expect((await views())['Storage Box']!.otherWriter).toEqual({ at: '2026-12-09T05:00:00.000Z' });

    // A damage shows with its numbers.
    t.targets.checkDamaged(local.id, '2026-12-09T06:00:00.000Z', { errors: 2, brokenPacks: 1, repairIndex: true });
    expect((await views())['Lokale Platte']!.check).toMatchObject({
      result: 'damaged', resultAt: '2026-12-09T06:00:00.000Z', damage: { errors: 2, brokenPacks: 1, repairIndex: true },
    });
  });
});
