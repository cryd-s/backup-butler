import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOCKER_LIMITS, type DockerLimits } from '../limits.ts';
import { openDatabase } from '../store/db.ts';
import { ContainerStore } from '../store/containers.ts';
import { ItemStore } from '../store/items.ts';
import { SettingsStore } from '../store/settings.ts';
import { DockerCatalog } from './catalog.ts';
import { NO_PATHS_OK_KEY } from './no-paths-ok.ts';
import { FakeDocker, type FakeContainerInit } from './fake.ts';
import { DockerError } from './types.ts';
import { WHOLE_JOURNAL_KEY } from './whole-restore.ts';

let dir: string;
let root: string;
let templates: string;
let db: DatabaseSync;
let containers: ContainerStore;
let items: ItemStore;
let clock: number;
let release: (() => void)[];

const limits = (over: Partial<DockerLimits> = {}): DockerLimits => ({ ...DOCKER_LIMITS, listWaitMs: 40, ...over });
const appdata = (name: string): string => path.join(root, 'user', 'appdata', name);
const bind = (name: string) => ({ type: 'bind', source: appdata(name), destination: '/config', rw: true });
const web = (name: string, extra: Partial<FakeContainerInit> = {}): FakeContainerInit => {
  fs.mkdirSync(appdata(name), { recursive: true });
  return { name, mounts: [bind(name)], ...extra };
};

/**
 * `pathWaitMs`: generous by default, so a test that expects the state of a path gets it also on a loaded machine (with
 * 40 ms the look fell back to the pure rule once in a full run); a test of the waiting itself names its own short wait.
 */
function catalog(docker: FakeDocker, over: { limits?: DockerLimits; marked?: string[]; pathWaitMs?: number } = {}): DockerCatalog {
  return new DockerCatalog({
    engine: docker, containers, items, dataRoot: root, templatesDir: templates, marked: () => over.marked ?? [],
    limits: over.limits ?? limits(), now: () => clock, pathWaitMs: over.pathWaitMs ?? 5_000,
  });
}

/** A list that never answers, until the test ends. */
function hangingFake(inits: FakeContainerInit[]): FakeDocker {
  const fake = new FakeDocker({ containers: inits, sleep: () => new Promise<void>((resolve) => release.push(resolve)) });
  fake.failNext('list', 'hang', 100);
  return fake;
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-catalog-')));
  root = path.join(dir, 'mnt');
  templates = path.join(dir, 'templates-user');
  fs.mkdirSync(templates);
  db = openDatabase(path.join(dir, 'config'));
  containers = new ContainerStore(db);
  items = new ItemStore(db);
  clock = 1_000_000;
  release = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const resolve of release) resolve();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the catalog of containers', () => {
  it('first look after the update writes all names to docker_seen and sets intro', async () => {
    const cat = catalog(new FakeDocker({ containers: [web('nextcloud'), web('mariadb')] }));
    expect(containers.seenNames()).toBeNull();
    const look = await cat.look();
    expect(containers.seenNames()).toEqual(['nextcloud', 'mariadb']);
    expect(look.intro).toBe(true);
    expect(look.newNames).toEqual([]);
    expect(look.entries.map((entry) => entry.summary.name)).toEqual(['mariadb', 'nextcloud']);
    expect(cat.areaFacts(look)).toEqual({ access: 'ok', apiVersion: '1.43', templates: 'ok', intro: true, newNames: [], suggestions: 0, setAside: [] });
  });

  it('the introduction ends with the first row of a container, and with "Ausblenden"', async () => {
    const cat = catalog(new FakeDocker({ containers: [web('nextcloud')] }));
    expect((await cat.look()).intro).toBe(true);
    containers.ensureItem('nextcloud');
    clock += 10_000;
    expect((await cat.look()).intro).toBe(false);
    expect(containers.introShown()).toBe(true);
  });

  it('a container without row and not in docker_seen is new; addSeen hides it', async () => {
    const docker = new FakeDocker({ containers: [web('nextcloud')] });
    const cat = catalog(docker);
    await cat.look();
    const second = new FakeDocker({ containers: [web('nextcloud'), web('plex')] });
    const cat2 = catalog(second);
    const look = await cat2.look();
    expect(look.newNames).toEqual(['plex']);
    const plex = look.entries.find((entry) => entry.summary.name === 'plex')!;
    expect(cat2.facts(look, plex, null)).toMatchObject({ isNew: true, configured: false, stopWaitSeconds: 60 });
    containers.addSeen(['plex']);
    const again = await cat2.look();
    expect(again.newNames).toEqual([]);
    expect(cat2.facts(again, plex, null).isNew).toBe(false);
  });

  it('a container with a row is not new, and its choices make the ticks', async () => {
    const docker = new FakeDocker({
      containers: [web('nextcloud', { mounts: [bind('nextcloud'), { type: 'bind', source: path.join(root, 'user', 'media'), destination: '/media', rw: false }, { type: 'volume', source: 'db', destination: '/db', rw: true }] })],
    });
    fs.mkdirSync(path.join(root, 'user', 'media'), { recursive: true });
    const item = containers.ensureItem('nextcloud');
    containers.setPathChoice(item.id, path.join(root, 'user', 'media'), true);
    containers.setStopWait(item.id, 90);
    const cat = catalog(docker);
    const look = await cat.look();
    const facts = cat.facts(look, look.entries[0]!, look.entries[0]!.item);
    expect(look.entries[0]!.item?.id).toBe(item.id);
    expect(facts).toMatchObject({ state: 'running', configured: true, isNew: false, stopWaitSeconds: 90, image: 'fake/image:latest' });
    expect(facts.paths.map((p) => [p.destination, p.status, p.ticked])).toEqual([
      ['/config', 'readable', true], ['/media', 'readable', true], ['/db', 'volume', false],
    ]);
  });

  it('Etappe 16: the folders a container leaves out, sorted; without a row none', async () => {
    const docker = new FakeDocker({ containers: [web('plex'), web('nextcloud')] });
    const item = containers.ensureItem('plex');
    items.update(item.id, { excluded: [path.join(appdata('plex'), 'Metadata'), path.join(appdata('plex'), 'Cache')] });
    const cat = catalog(docker);
    const look = await cat.look();
    const plex = look.entries.find((entry) => entry.summary.name === 'plex')!;
    const nextcloud = look.entries.find((entry) => entry.summary.name === 'nextcloud')!;
    expect(cat.facts(look, plex, plex.item).excluded).toEqual([path.join(appdata('plex'), 'Cache'), path.join(appdata('plex'), 'Metadata')]);
    expect(cat.facts(look, nextcloud, null).excluded).toEqual([]);
    // Gone from Docker, the stored list stays.
    expect(cat.facts(look, null, items.get(item.id)).excluded).toHaveLength(2);
  });

  it('own container: own true, never enabled', async () => {
    const cat = catalog(new FakeDocker({ containers: [web('nextcloud')], ownName: 'unraid-backup' }));
    const look = await cat.look();
    const own = look.entries.find((entry) => entry.summary.name === 'unraid-backup')!;
    expect(own.own).toBe(true);
    expect(cat.facts(look, own, null)).toMatchObject({ own: true, configured: false });
    expect(look.entries.find((entry) => entry.summary.name === 'nextcloud')!.own).toBe(false);
    // Docker does not know the own id: nothing is "this app" then.
    const unknown = new FakeDocker({ containers: [web('nextcloud')], ownName: 'unraid-backup' });
    unknown.setAccess('own_unknown');
    const other = await catalog(unknown).look();
    expect(other.access).toBe('own_unknown');
    expect(other.entries.every((entry) => !entry.own)).toBe(true);
  });

  it('a switched-on container docker no longer lists is gone and stays in the list', async () => {
    const docker = new FakeDocker({ containers: [web('nextcloud')] });
    const item = containers.ensureItem('nextcloud');
    items.update(item.id, { enabled: true });
    docker.remove('nextcloud');
    const cat = catalog(docker);
    const look = await cat.look();
    expect(look.entries).toEqual([]);
    expect(cat.facts(look, null, item)).toMatchObject({ state: 'gone', configured: true, paths: [] });
  });

  it('a switched-off container without row that disappears leaves no trace (ED4)', async () => {
    const docker = new FakeDocker({ containers: [web('nextcloud'), web('plex')] });
    const cat = catalog(docker);
    await cat.look();
    docker.remove('plex');
    clock += 10_000;
    const look = await cat.look();
    expect(look.entries.map((entry) => entry.summary.name)).toEqual(['nextcloud']);
    expect(items.list('docker')).toEqual([]);
    expect(containers.byName('plex')).toBeNull();
  });

  it('docker slow: answers after listWaitMs with stored rows, state unknown, access unreachable', async () => {
    const item = containers.ensureItem('nextcloud');
    const slow = hangingFake([web('nextcloud')]);
    const cat = catalog(slow);
    const started = Date.now();
    const look = await cat.look();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(look).toMatchObject({ access: 'unreachable', stale: true, entries: [] });
    expect(cat.facts(look, null, item).state).toBe('unknown');
    // A later look does not wait again for the same slow answer.
    const t = Date.now();
    expect((await cat.look()).stale).toBe(true);
    expect(Date.now() - t).toBeLessThan(30);
  });

  it('keeps the list it had while docker is slow, and shows it as unknown', async () => {
    const docker = new FakeDocker({ containers: [web('nextcloud')] });
    const cat = catalog(docker);
    await cat.look();
    docker.failNext('list', 'hang', 100);
    clock += 10_000;
    // The stand-in's sleep answers at once, so the hang ends in timed_out: docker is unreachable.
    const look = await cat.look();
    expect(look.access).toBe('unreachable');
    expect(look.entries.map((entry) => entry.summary.name)).toEqual(['nextcloud']);
    expect(cat.facts(look, look.entries[0]!, null).state).toBe('unknown');
  });

  it('serves the list from the cache for listCacheMs', async () => {
    const docker = new FakeDocker({ containers: [web('nextcloud')] });
    const cat = catalog(docker);
    await cat.look();
    await cat.look();
    expect(docker.calls.filter((call) => call.op === 'list')).toHaveLength(1);
    clock += DOCKER_LIMITS.listCacheMs + 1;
    await cat.look();
    expect(docker.calls.filter((call) => call.op === 'list')).toHaveLength(2);
    cat.dropCache();
    await cat.look();
    expect(docker.calls.filter((call) => call.op === 'list')).toHaveLength(3);
  });

  it('30 containers on a hanging disk do not hold up the folders', async () => {
    const inits = Array.from({ length: 30 }, (_, i) => web(`app${i}`));
    const realStat = fsp.stat.bind(fsp);
    vi.spyOn(fsp, 'stat').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (String(p).includes(`${path.sep}appdata${path.sep}app`)) return new Promise((resolve) => release.push(() => resolve(undefined)));
      return (realStat as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
    }) as typeof fsp.stat);
    const cat = catalog(new FakeDocker({ containers: inits }), { pathWaitMs: 50 });
    const started = Date.now();
    const look = await cat.look();
    // The list and the wait for the paths, nothing more.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(look.entries).toHaveLength(30);
    // Without a known state the pure rule: readable.
    expect(look.entries.every((entry) => entry.paths[0]!.status === 'readable')).toBe(true);
    // The wait ran out: the next look answers at once.
    const t = Date.now();
    await cat.look();
    expect(Date.now() - t).toBeLessThan(40);
  });

  it('shows the last known state of a path while a new check is not ready', async () => {
    const docker = new FakeDocker({ containers: [web('nextcloud')] });
    const cat = catalog(docker, { pathWaitMs: 30 });
    expect((await cat.look()).entries[0]!.paths[0]!.status).toBe('readable');
    fs.rmSync(appdata('nextcloud'), { recursive: true });
    clock += 10_000;
    expect((await cat.look()).entries[0]!.paths[0]!.status).toBe('missing');
  });

  it('marks a path that is a place of a target', async () => {
    const docker = new FakeDocker({ containers: [web('nextcloud')] });
    const cat = catalog(docker, { marked: [appdata('nextcloud')] });
    expect((await cat.look()).entries[0]!.paths[0]).toMatchObject({ status: 'marked', ticked: true });
  });

  it('a path of the appdata rule that turned into a link stays ticked with its reason (I3)', async () => {
    web('nextcloud');
    const linked = appdata('nextcloud-neu');
    fs.symlinkSync(appdata('nextcloud'), linked, process.platform === 'win32' ? 'junction' : 'dir');
    const cat = catalog(new FakeDocker({ containers: [{ name: 'nextcloud', mounts: [{ type: 'bind', source: linked, destination: '/config', rw: true }] }] }));
    expect((await cat.look()).entries[0]!.paths[0]).toMatchObject({ status: 'link', ticked: true });
  });

  it('logs only the name of the error when the mark „ließ sich nicht starten" cannot be cleared', async () => {
    const item = containers.ensureItem('nextcloud');
    containers.markStartFailed(item.id, '2026-12-01T03:00:00.000Z');
    vi.spyOn(containers, 'markStartFailed').mockImplementation(() => {
      throw new TypeError('database is locked at /config/app.db');
    });
    const lines: string[] = [];
    const cat = new DockerCatalog({
      engine: new FakeDocker({ containers: [web('nextcloud')] }), containers, items, dataRoot: root, templatesDir: templates,
      marked: () => [], limits: limits(), now: () => clock, pathWaitMs: 40, log: (line) => lines.push(line),
    });
    await cat.look();
    expect(lines).toEqual(['Merker „ließ sich nicht starten" nicht gelöscht (TypeError)']);
  });

  it('a ticked path that is gone stays ticked (ED18)', async () => {
    const docker = new FakeDocker({ containers: [web('nextcloud')] });
    fs.rmSync(appdata('nextcloud'), { recursive: true });
    const cat = catalog(docker);
    expect((await cat.look()).entries[0]!.paths[0]).toMatchObject({ status: 'missing', ticked: true });
  });

  it('templates not_mounted when templatesDir is missing', async () => {
    fs.rmdirSync(templates);
    const cat = catalog(new FakeDocker({ containers: [] }));
    const look = await cat.look();
    expect(look.templates).toBe('not_mounted');
    expect(cat.areaFacts(look).templates).toBe('not_mounted');
  });

  it('too_old carries apiVersion', async () => {
    const docker = new FakeDocker({ containers: [web('nextcloud')] });
    docker.setAccess('too_old', '1.30');
    const cat = catalog(docker);
    const look = await cat.look();
    expect(look).toMatchObject({ access: 'too_old', apiVersion: '1.30', entries: [] });
    expect(cat.areaFacts(look)).toMatchObject({ access: 'too_old', apiVersion: '1.30' });
    // Nothing is listed and no name is written while Docker cannot be used.
    expect(containers.seenNames()).toBeNull();
    expect(look.intro).toBe(false);
  });

  it('find asks afresh, checks the paths completely and names the container', async () => {
    const docker = new FakeDocker({ containers: [web('nextcloud')], ownName: 'unraid-backup' });
    const cat = catalog(docker);
    await cat.look();
    docker.remove('nextcloud');
    docker.rename('unraid-backup', 'unraid-backup');
    expect(await cat.find('nextcloud')).toBeNull();
    expect((await cat.find('unraid-backup'))?.own).toBe(true);
    const fresh = new FakeDocker({ containers: [web('mariadb')] });
    const found = await catalog(fresh).find('mariadb');
    expect(found?.paths[0]).toMatchObject({ status: 'readable', ticked: true });
    fresh.setAccess('unreachable');
    await expect(catalog(fresh).find('mariadb')).rejects.toBeInstanceOf(DockerError);
  });
});

describe('the group and the set-aside folders of a container', () => {
  const facts = async (cat: DockerCatalog, name: string) => {
    const look = await cat.look();
    const entry = look.entries.find((one) => one.summary.name === name) ?? null;
    return cat.facts(look, entry, containers.byName(name));
  };

  it('noPathsOk: true only for a container whose id the owner confirmed; false without a row or without the settings', async () => {
    const nextcloud = containers.ensureItem('nextcloud');
    containers.ensureItem('plex');
    const docker = () => new FakeDocker({ containers: [web('nextcloud'), web('plex'), web('redis')] });
    const withSettings = new DockerCatalog({
      engine: docker(), containers, items, dataRoot: root, templatesDir: templates, marked: () => [], limits: limits(),
      now: () => clock, pathWaitMs: 5_000, settings: new SettingsStore(db),
    });
    new SettingsStore(db).set(NO_PATHS_OK_KEY, JSON.stringify([nextcloud.id]));
    expect((await facts(withSettings, 'nextcloud')).noPathsOk).toBe(true);
    expect((await facts(withSettings, 'plex')).noPathsOk).toBe(false);
    expect((await facts(withSettings, 'redis')).noPathsOk).toBe(false);
    expect((await facts(catalog(docker()), 'nextcloud')).noPathsOk).toBe(false);
  });

  it('facts.group lists the others in stop order', async () => {
    // Made in this order, so the ranks are mariadb 1, paperless 2, nextcloud 3, redis 4.
    containers.setNeedsByName('mariadb', []);
    containers.setNeedsByName('paperless', ['mariadb']);
    containers.setNeedsByName('nextcloud', ['mariadb']);
    containers.ensureItem('redis');
    const cat = catalog(new FakeDocker({ containers: ['nextcloud', 'mariadb', 'paperless', 'redis', 'plex'].map((name) => web(name)) }));
    // Those that need come first, among them the older first (not the order of the names); never the container itself.
    expect((await facts(cat, 'mariadb')).group).toEqual(['paperless', 'nextcloud']);
    expect((await facts(cat, 'nextcloud')).group).toEqual(['paperless', 'mariadb']);
    expect((await facts(cat, 'paperless')).group).toEqual(['nextcloud', 'mariadb']);
    // Alone, or without a row: no group.
    expect((await facts(cat, 'redis')).group).toEqual([]);
    expect((await facts(cat, 'plex')).group).toEqual([]);
    // A gone container with a row keeps its group.
    const look = await cat.look();
    expect(cat.facts(look, null, containers.byName('nextcloud')).group).toEqual(['paperless', 'mariadb']);
  });

  it('facts.setAside hides rows in the open journal', async () => {
    const settings = new SettingsStore(db);
    const nextcloud = containers.ensureItem('nextcloud');
    const gone = containers.ensureItem('alt');
    const original = appdata('nextcloud');
    const first = containers.addSetAside({ itemId: nextcloud.id, path: `${original}.alt-2026-12-01-0300`, originalPath: original });
    const second = containers.addSetAside({ itemId: nextcloud.id, path: `${original}.unvollstaendig-2026-12-02-0300`, originalPath: original });
    const orphan = containers.addSetAside({ itemId: gone.id, path: `${appdata('alt')}.alt-2026-12-01-0300`, originalPath: appdata('alt') });
    const orphanInJournal = containers.addSetAside({ itemId: gone.id, path: `${appdata('alt')}.alt-2026-12-02-0300`, originalPath: appdata('alt') });
    items.remove(gone.id);
    containers.setAsideSize(first, 1234);
    const deleting = new Set([second]);
    const cat = new DockerCatalog({
      engine: new FakeDocker({ containers: [web('nextcloud')] }), containers, items, dataRoot: root, templatesDir: templates,
      marked: () => [], limits: limits(), now: () => clock, pathWaitMs: 40,
      setAside: { deleting: (id) => deleting.has(id) }, settings,
    });
    const view = (id: string, path: string, originalPath: string, sizeBytes: number | null, isDeleting: boolean) => ({
      id, path, originalPath, createdAt: expect.any(String), sizeBytes, deleting: isDeleting,
    });
    // Without a journal every row is shown; the one under way says so.
    expect((await facts(cat, 'nextcloud')).setAside).toEqual([
      view(first, `${original}.alt-2026-12-01-0300`, original, 1234, false),
      view(second, `${original}.unvollstaendig-2026-12-02-0300`, original, null, true),
    ]);
    expect(cat.areaFacts(await cat.look()).setAside.map((row) => row.id)).toEqual([orphan, orphanInJournal]);
    // A row named in the open journal of a whole restore is not there, neither at its container nor under the table.
    settings.set(WHOLE_JOURNAL_KEY, JSON.stringify({
      runId: 'lauf-1', itemId: nextcloud.id, name: 'nextcloud', noCopy: false,
      entries: [
        { original, type: 'dir', aside: `${original}.alt-2026-12-02-0300`, setAsideId: first, phase: 'aside' },
        { original: appdata('alt'), type: 'dir', aside: null, setAsideId: orphanInJournal, phase: 'planned' },
      ],
    }));
    expect((await facts(cat, 'nextcloud')).setAside.map((row) => row.id)).toEqual([second]);
    expect(cat.areaFacts(await cat.look()).setAside.map((row) => row.id)).toEqual([orphan]);
    // Without a row no folders.
    expect(cat.facts(await cat.look(), null, null).setAside).toEqual([]);
  });

  it('areaFacts.suggestions counts the open suggestions of the cache, and asks nothing', async () => {
    containers.ensureItem('nextcloud');
    const raw = [
      { name: 'nextcloud', needs: 'mariadb', reason: 'env' as const, variable: 'DB_HOST' },
      { name: 'nextcloud', needs: 'mariadb', reason: 'compose' as const },
      { name: 'plex', needs: 'redis', reason: 'cmd' as const },
    ];
    let reads = 0;
    const docker = new FakeDocker({ containers: [web('nextcloud'), web('mariadb')] });
    const cat = new DockerCatalog({
      engine: docker, containers, items, dataRoot: root, templatesDir: templates, marked: () => [], limits: limits(),
      now: () => clock, pathWaitMs: 40,
      suggestions: { cached: () => { reads += 1; return raw; } },
    });
    const look = await cat.look();
    // One pair (two signs), the other without a row on either side.
    expect(cat.areaFacts(look).suggestions).toBe(1);
    expect(reads).toBe(1);
    // A refusal counts at once.
    containers.refuseSuggestion('nextcloud', 'mariadb');
    expect(cat.areaFacts(look).suggestions).toBe(0);
    expect(docker.calls.some((call) => call.op === 'inspect')).toBe(false);
  });
});
