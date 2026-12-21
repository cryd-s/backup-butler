import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BulkPlan, BulkRequest, OverviewArea, ServerEvent, VmEstimate } from '../api-types.ts';
import { DockerCatalog } from '../docker/catalog.ts';
import { FakeDocker, type FakeContainerInit } from '../docker/fake.ts';
import { VM_LIMITS } from '../limits.ts';
import type { ResticClient } from '../restic/client.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { type Item, ItemStore } from '../store/items.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { type Target, TargetStore } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import { VmCatalog } from '../vm/catalog.ts';
import { FakeVm, type FakeVmInit } from '../vm/fake.ts';
import { get, makeApp, patch, post, signedIn, type TestApp } from './test-helpers.ts';

// POST /api/entries/bulk (Etappe 9, Design 8.4). Every store, Docker's stand-in and libvirt's stand-in lie on ONE database
// of the test, as main.ts wires them: the savepoint of the order covers the rows of containers and VMs too. Docker and
// libvirt are the stand-ins; no test here backs up a container (the run of U1 backs up folders only).

const SECRET = 'ub-test-geheim-1';
/** Windows 11 */
const U1 = '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01';
/** Ubuntu Server */
const U2 = '7b2e9d14-0a6c-4f38-b5d1-2c8e4a6f3d02';
/** Stur, a VM that exists only until the next restart of the VM service */
const U3 = 'c4d8e6a0-1b3f-4a79-8e5c-9d0b2f7a6e03';
/** A VM libvirt does not list. */
const U9 = '9e9e9e9e-1b3f-4a79-8e5c-9d0b2f7a6e09';
const OWN = 'unraid-backup';

interface World {
  t: TestApp;
  cookie: string;
  db: DatabaseSync;
  dir: string;
  root: string;
  items: ItemStore;
  pairs: PairStore;
  targets: TargetStore;
  areas: LegacyAreaStore;
  settings: SettingsStore;
  docker: FakeDocker;
  containers: ContainerStore;
  libvirt: FakeVm;
  vms: VmStore;
  vmCatalog: VmCatalog;
  home: Target;
  box: Target;
  lines: string[];
}

let w: World;
let opened: World | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  if (opened === null) return;
  const { t, db, dir } = opened;
  opened = null;
  await t.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function container(root: string, name: string): FakeContainerInit {
  const source = path.join(root, 'user', 'appdata', name);
  fs.mkdirSync(source, { recursive: true });
  return { name, mounts: [{ type: 'bind', source, destination: '/config', rw: true }] };
}

/** A description as libvirt writes it, with a disk file below dataRoot and a password that must never leave. */
function xml(root: string, uuid: string, name: string): string {
  const file = path.join(root, 'user', 'domains', name, 'vdisk1.img');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(4096, 1));
  return `<domain type='kvm'>
  <name>${name}</name>
  <uuid>${uuid}</uuid>
  <os><type arch='x86_64' machine='pc-q35-9.2'>hvm</type></os>
  <devices>
    <disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='${file.replaceAll('\\', '/')}'/><target dev='vda' bus='virtio'/></disk>
    <graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/>
  </devices>
</domain>`;
}

/**
 * The app with the containers Nextcloud, MariaDB, Redis, Plex, Immich, Sonarr, Gitea and diese App, the VMs Windows 11,
 * Ubuntu Server (off) and the transient Stur, the target Lokale Platte and the Storage Box (20 Mbit/s) over the internet.
 */
async function open(): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-bulk-')));
  const root = path.join(dir, 'mnt');
  fs.mkdirSync(path.join(root, 'user'), { recursive: true });
  const db = openDatabase(path.join(dir, 'config'));
  const items = new ItemStore(db);
  const pairs = new PairStore(db);
  const targets = new TargetStore(db);
  const areas = new LegacyAreaStore(db);
  const settings = new SettingsStore(db);
  const containers = new ContainerStore(db);
  const docker = new FakeDocker({
    containers: ['Nextcloud', 'MariaDB', 'Redis', 'Plex', 'Immich', 'Sonarr', 'Gitea'].map((name) => container(root, name)),
    ownName: OWN,
  });
  const lines: string[] = [];
  const log = (line: string): void => {
    lines.push(line);
  };
  const catalog = new DockerCatalog({
    engine: docker, containers, items, dataRoot: root, templatesDir: path.join(dir, 'templates-user'), marked: () => [], log,
  });
  const vms = new VmStore(db, items, areas, settings);
  const libvirt = new FakeVm({
    vms: ([[U1, 'Windows 11', 'running'], [U2, 'Ubuntu Server', 'shut off'], [U3, 'Stur', 'running']] as const)
      .map(([uuid, name, state]): FakeVmInit => ({ uuid, name, state, xml: xml(root, uuid, name), persistent: uuid !== U3 })),
    serverRoot: path.join(dir, 'server'),
  });
  // The catalog reads afresh on every look, so a change of the stand-in shows at once.
  const vmCatalog = new VmCatalog({
    engine: libvirt, vms, items, pairs, targets, dataRoot: root, marked: () => [],
    limits: { ...VM_LIMITS, listWaitMs: 2_000, virshCallMs: 2_000, listCacheMs: 0, descriptionCacheMs: 0 }, legacyMount: false,
  });
  const t = makeApp({
    items, pairs, targets, areas, settings, runs: new RunStore(db), targetKinds: new TargetKindStore(db),
    dataRoot: root, sharesRoot: path.join(root, 'user'), logger: log,
    docker: { catalog, containers }, vm: { catalog: vmCatalog, vms },
  });
  const location = path.join(root, 'disk1', 'Lokale Platte');
  fs.mkdirSync(location, { recursive: true });
  const home = targets.add({ name: 'Lokale Platte', kind: 'local', location, repoId: 'l'.repeat(64) });
  const box = targets.add({
    name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), uploadLimitMbit: 20,
    settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
  });
  w = {
    t, cookie: '', db, dir, root, items, pairs, targets, areas, settings, docker, containers, libvirt, vms, vmCatalog, home, box, lines,
  };
  opened = w;
  w.cookie = await signedIn(t.app);
}

const bulk = (body: object): Promise<LightMyRequestResponse> => post(w.t.app, '/api/entries/bulk', body, w.cookie);

/** A container's row with these targets, on or off. */
function containerRow(name: string, targetIds: string[], enabled: boolean): Item {
  const made = w.containers.ensureItem(name);
  return w.items.update(made.id, { enabled, targetIds });
}

/** A VM's row with these targets, on or off. */
function vmRow(uuid: string, name: string, targetIds: string[], enabled: boolean): Item {
  const made = w.vms.ensureItem(uuid, name);
  return w.items.update(made.id, { enabled, targetIds });
}

function folder(name: string, targetIds: string[], enabled = true): Item {
  const dir = path.join(w.root, 'user', name);
  fs.mkdirSync(dir, { recursive: true });
  const made = w.items.addFolder(dir, [], targetIds);
  return enabled ? made : w.items.update(made.id, { enabled: false });
}

/** A state of the entry in the target; `complete`: its first backup there is complete. */
function stateIn(item: Item, target: Target, complete = true): void {
  w.pairs.ensure(item.id, target.id);
  w.pairs.update(item.id, target.id, {
    lastResult: 'ok', lastSuccessAt: '2026-12-04T03:00:00.000Z', lastDurationSeconds: 600, firstComplete: complete,
  });
}

/** The entries as stored, to see that nothing was written. */
const stored = () => w.items.list().map(({ name, enabled, targetIds }) => ({ name, enabled, targetIds }));

function planOf(res: LightMyRequestResponse): BulkPlan {
  expect(res.statusCode).toBe(409);
  const body = res.json() as { error: { code: string; plan: BulkPlan } };
  expect(body.error.code).toBe('bulk_confirm');
  return body.error.plan;
}

describe('POST /api/entries/bulk', () => {
  it('every case in which a single route asks, the bulk plan names: first_upload_confirm → firstUploads, vm_confirm → shutdowns (also switched off), a needed container → holds.with', async () => {
    await open();
    const { home, box } = w;
    // Plex is on and backs up to the box only: a container without a row gets the box beforehand (8.5).
    const plex = containerRow('Plex', [box.id], true);
    stateIn(plex, box);
    // Immich: off, the box, a size; Sonarr: off, the disk in the house, moves to the box.
    const immich = containerRow('Immich', [box.id], false);
    w.items.setSourceState(immich.id, { lastSizeBytes: 123_456 });
    containerRow('Sonarr', [home.id], false);
    // Nextcloud needs MariaDB and Redis.
    containerRow('Nextcloud', [home.id], false);
    w.containers.setNeedsByName('Nextcloud', ['MariaDB', 'Redis']);
    // Windows 11 without a row (the targets of the area beforehand); Ubuntu Server off, with a state in the box only.
    w.areas.setDefaultTargets('vms', [home.id, box.id]);
    const ubuntu = vmRow(U2, 'Ubuntu Server', [box.id], false);
    stateIn(ubuntu, box);
    const before = stored();

    // What the single routes ask, one by one (a question writes nothing).
    const single = {
      immich: await patch(w.t.app, '/api/docker/containers/Immich', { enabled: true }, w.cookie),
      gitea: await patch(w.t.app, '/api/docker/containers/Gitea', { enabled: true }, w.cookie),
      sonarr: await patch(w.t.app, '/api/docker/containers/Sonarr', { targetIds: [box.id] }, w.cookie),
      windows: await patch(w.t.app, `/api/vms/${U1}`, { enabled: true }, w.cookie),
      ubuntu: await patch(w.t.app, `/api/vms/${U2}`, { targetIds: [box.id, home.id] }, w.cookie),
    };
    for (const res of Object.values(single)) expect(res.statusCode).toBe(409);
    const upload = (res: LightMyRequestResponse) => {
      const { code, ...rest } = (res.json() as { error: { code: string; targetName: string; sizeBytes: number | null; uploadLimitMbit: number | null } }).error;
      expect(code).toBe('first_upload_confirm');
      return rest;
    };
    const estimate = (res: LightMyRequestResponse) => {
      const body = res.json() as { error: { code: string; estimates: VmEstimate[] } };
      expect(body.error.code).toBe('vm_confirm');
      expect(body.error.estimates).toHaveLength(1);
      const { targetId, ...rest } = body.error.estimates[0]!;
      return { targetName: w.targets.get(targetId)!.name, ...rest };
    };
    // The group of Nextcloud as the overview names it.
    const overview = (await get(w.t.app, '/api/overview', w.cookie)).json() as { areas: OverviewArea[] };
    const group = overview.areas.find((area) => area.kind === 'docker')!.items.find((one) => one.name === 'Nextcloud')!.container!.group;
    expect([...group].sort()).toEqual(['MariaDB', 'Redis']);
    expect(stored()).toEqual(before);

    // The same changes in one order.
    const request: BulkRequest = {
      changes: [
        { entry: { kind: 'docker', name: 'Immich' }, enabled: true },
        { entry: { kind: 'docker', name: 'Gitea' }, enabled: true },
        { entry: { kind: 'docker', name: 'Sonarr' }, addTargetIds: [box.id], removeTargetIds: [home.id] },
        { entry: { kind: 'docker', name: 'Nextcloud' }, enabled: true },
        { entry: { kind: 'vms', uuid: U1 }, enabled: true },
        { entry: { kind: 'vms', uuid: U2 }, addTargetIds: [home.id] },
      ],
    };
    const plan = planOf(await bulk(request));
    expect(plan.firstUploads).toEqual([
      { name: 'Immich', ...upload(single.immich) },
      { name: 'Gitea', ...upload(single.gitea) },
      { name: 'Sonarr', ...upload(single.sonarr) },
    ]);
    expect(plan.firstUploads[0]).toEqual({ name: 'Immich', targetName: 'Storage Box', sizeBytes: 123_456, uploadLimitMbit: 20 });
    expect(plan.shutdowns).toEqual([
      { name: 'Windows 11', ...estimate(single.windows) },
      { name: 'Ubuntu Server', ...estimate(single.ubuntu) },
    ]);
    expect(plan.shutdowns.map((one) => [one.name, one.targetName])).toEqual([['Windows 11', 'Lokale Platte'], ['Ubuntu Server', 'Lokale Platte']]);
    expect(plan.holds).toEqual([{ targetName: 'Lokale Platte', names: ['Nextcloud'], with: group }]);
    // Asked, nothing written: not a row, not a switch.
    expect(stored()).toEqual(before);
    expect(w.containers.byName('Gitea')).toBeNull();
    expect(w.vms.byUuid(U1)).toBeNull();

    // The yes writes what the plan named, and nothing else.
    const done = await bulk({ ...request, confirm: plan.fingerprint });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toEqual({ changed: 6, unchanged: 0, skipped: [], working: false });
    expect(w.containers.byName('Gitea')).toMatchObject({ enabled: true, targetIds: [box.id] });
    expect(w.containers.byName('Sonarr')).toMatchObject({ enabled: false, targetIds: [box.id] });
    expect(w.vms.byUuid(U1)).toMatchObject({ enabled: true, targetIds: [home.id, box.id] });
    expect(w.items.get(ubuntu.id)).toMatchObject({ enabled: false, targetIds: [box.id, home.id] });
    expect(w.containers.byName('MariaDB')).toMatchObject({ enabled: false });
  });

  it('switching containers on always asks (E9-11), also when every one goes only into the house', async () => {
    await open();
    const { home } = w;
    // MariaDB is on in the house: Plex without a row gets the Lokale Platte beforehand.
    containerRow('MariaDB', [home.id], true);
    containerRow('Nextcloud', [home.id], false);
    const request = { changes: [{ entry: { kind: 'docker', name: 'Nextcloud' }, enabled: true }, { entry: { kind: 'docker', name: 'Plex' }, enabled: true }] };
    const plan = planOf(await bulk(request));
    expect(plan).toMatchObject({
      holds: [{ targetName: 'Lokale Platte', names: ['Nextcloud', 'Plex'], with: [] }],
      shutdowns: [], firstUploads: [], folderUploads: [], dropped: [], firstCopies: [], skipped: [], changed: 2, unchanged: 0,
    });
    expect(w.containers.byName('Nextcloud')!.enabled).toBe(false);
    // The single switch asks nothing for the same container.
    const single = await patch(w.t.app, '/api/docker/containers/Nextcloud', { enabled: true }, w.cookie);
    expect(single.statusCode).toBe(200);
  });

  it('with the fingerprint it writes everything and answers changed, unchanged, skipped and working', async () => {
    await open();
    const { home } = w;
    const docs = folder('Dokumente', [home.id]);
    const photos = folder('Fotos', [home.id]);
    const nextcloud = containerRow('Nextcloud', [home.id], true);
    const ubuntu = vmRow(U2, 'Ubuntu Server', [home.id], true);
    w.docker.setAccess('unreachable');
    const request: BulkRequest = {
      changes: [
        { entry: { kind: 'folders', id: docs.id }, enabled: false },
        { entry: { kind: 'folders', id: photos.id }, addTargetIds: [home.id] },
        { entry: { kind: 'docker', name: 'Nextcloud' }, enabled: false },
        { entry: { kind: 'vms', uuid: U2 }, enabled: false },
        { entry: { kind: 'docker', name: 'Sonarr' }, enabled: true },
      ],
    };
    // Sonarr cannot be changed: that alone asks (E9-12).
    const plan = planOf(await bulk(request));
    expect(plan).toMatchObject({ skipped: [{ name: 'Sonarr', reason: 'docker_unreachable' }], changed: 3, unchanged: 1, holds: [] });
    expect(w.items.get(docs.id)!.enabled).toBe(true);
    const res = await bulk({ ...request, confirm: plan.fingerprint });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ changed: 3, unchanged: 1, skipped: [{ name: 'Sonarr', reason: 'docker_unreachable' }], working: false });
    expect(w.items.get(docs.id)!.enabled).toBe(false);
    expect(w.items.get(photos.id)).toMatchObject({ enabled: true, targetIds: [home.id] });
    expect(w.items.get(nextcloud.id)!.enabled).toBe(false);
    expect(w.items.get(ubuntu.id)!.enabled).toBe(false);
    expect(w.containers.byName('Sonarr')).toBeNull();
    // A wrong yes is no yes.
    const wrong = await bulk({ changes: [{ entry: { kind: 'docker', name: 'Sonarr' }, enabled: true }], confirm: 'f'.repeat(64) });
    expect(planOf(wrong).skipped).toEqual([{ name: 'Sonarr', reason: 'docker_unreachable' }]);
  });

  it('a container without a row gets its row with the preselected targets, only after the yes', async () => {
    await open();
    const { home, box } = w;
    containerRow('MariaDB', [home.id, box.id], true);
    containerRow('Redis', [home.id], true);
    w.areas.setDefaultTargets('docker', [box.id]);
    const seen = w.containers.seenNames();
    const request = { changes: [{ entry: { kind: 'docker', name: 'Plex' }, enabled: true }] };
    const plan = planOf(await bulk(request));
    expect(plan.holds).toEqual([{ targetName: 'Lokale Platte', names: ['Plex'], with: [] }]);
    expect(w.containers.byName('Plex')).toBeNull();
    expect(w.containers.seenNames()).toEqual(seen);
    expect((await bulk({ ...request, confirm: plan.fingerprint })).statusCode).toBe(200);
    // The targets every switched-on container ticks, not the stored preselection of the area.
    expect(w.containers.byName('Plex')).toMatchObject({ enabled: true, targetIds: [home.id] });
    expect(w.containers.settings(w.containers.byName('Plex')!.id)).not.toBeNull();
  });

  it('switching on takes a hidden container and a hidden VM out of the lists, and leaves the others in', async () => {
    await open();
    w.settings.set('docker_hidden', JSON.stringify(['Plex', 'Redis']));
    w.settings.set('vms_hidden', JSON.stringify([U1, U2]));
    const request = { changes: [{ entry: { kind: 'docker', name: 'Plex' }, enabled: true }, { entry: { kind: 'vms', uuid: U2 }, enabled: true }] };
    // No target is ticked anywhere, so nothing needs a yes.
    const res = await bulk(request);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ changed: 2 });
    expect(w.settings.get('docker_hidden')).toBe('["Redis"]');
    expect(w.settings.get('vms_hidden')).toBe(JSON.stringify([U1]));
  });

  it('a write that throws in the middle leaves every entry and every row as before and answers internal_error', async () => {
    await open();
    const { home } = w;
    const docs = folder('Dokumente', [home.id]);
    const nextcloud = containerRow('Nextcloud', [home.id], true);
    containerRow('MariaDB', [home.id], true);
    const request: BulkRequest = {
      changes: [
        { entry: { kind: 'docker', name: 'Plex' }, enabled: true },
        { entry: { kind: 'folders', id: docs.id }, enabled: false },
        { entry: { kind: 'docker', name: 'Nextcloud' }, enabled: false },
      ],
    };
    const plan = planOf(await bulk(request));
    const before = stored();
    const seen = w.containers.seenNames();
    const update = w.items.update.bind(w.items);
    let calls = 0;
    vi.spyOn(w.items, 'update').mockImplementation((id, change) => {
      calls += 1;
      if (calls === 2) throw new Error('Schreiben ging schief');
      return update(id, change);
    });
    const res = await bulk({ ...request, confirm: plan.fingerprint });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error' } });
    expect(calls).toBe(2);
    // Nothing changed: not Plex's new row, not the switch written before the error, not the names seen.
    expect(stored()).toEqual(before);
    expect(w.containers.byName('Plex')).toBeNull();
    expect(w.items.get(nextcloud.id)!.enabled).toBe(true);
    expect(w.containers.seenNames()).toEqual(seen);
    expect(w.lines).toContain('Unerwarteter Fehler bei POST /api/entries/bulk: Error');
    expect(w.lines.some((line) => line.startsWith('Sammelauftrag'))).toBe(false);
  });

  it('Docker stops answering between the question and the yes: 409 with a new plan and a new fingerprint, nothing written', async () => {
    await open();
    containerRow('MariaDB', [w.home.id], true);
    const request = { changes: [{ entry: { kind: 'docker', name: 'Plex' }, enabled: true }, { entry: { kind: 'docker', name: 'MariaDB' }, enabled: false }] };
    const first = planOf(await bulk(request));
    expect(first.skipped).toEqual([]);
    const before = stored();
    w.docker.setAccess('unreachable');
    const again = planOf(await bulk({ ...request, confirm: first.fingerprint }));
    expect(again.skipped).toEqual([{ name: 'Plex', reason: 'docker_unreachable' }]);
    expect(again.holds).toEqual([]);
    expect(again.fingerprint).not.toBe(first.fingerprint);
    expect(stored()).toEqual(before);
    expect(w.containers.byName('Plex')).toBeNull();
    // A state that came in between asks again too: the plan of the same order changes with it.
    w.docker.setAccess('ok');
    const docs = folder('Dokumente', [w.home.id]);
    w.items.setSourceState(docs.id, { lastSizeBytes: 1_000 });
    const toBox = { changes: [{ entry: { kind: 'folders', id: docs.id }, addTargetIds: [w.box.id] }] };
    const asked = planOf(await bulk(toBox));
    expect(asked.folderUploads).toEqual([{ targetName: 'Storage Box', names: ['Dokumente'], sizeBytes: 1_000, uploadLimitMbit: 20, measuredBytesPerSecond: null }]);
    w.items.setSourceState(docs.id, { lastSizeBytes: 5_000 });
    const changed = planOf(await bulk({ ...toBox, confirm: asked.fingerprint }));
    expect(changed.fingerprint).not.toBe(asked.fingerprint);
    expect(w.items.get(docs.id)!.targetIds).toEqual([w.home.id]);
  });

  it('a folder whose subfolders changed since its size was measured is asked about without a size', async () => {
    await open();
    const docs = folder('Dokumente', [w.home.id]);
    w.items.setSourceState(docs.id, { lastSizeBytes: 1_000 });
    w.settings.set(`size-outdated:${docs.id}`, '1');
    const asked = planOf(await bulk({ changes: [{ entry: { kind: 'folders', id: docs.id }, addTargetIds: [w.box.id] }] }));
    expect(asked.folderUploads).toEqual([{ targetName: 'Storage Box', names: ['Dokumente'], sizeBytes: null, uploadLimitMbit: 20, measuredBytesPerSecond: null }]);
  });

  it('the shared preselection changes between the question and the yes: 409 again, nothing written (R2-M4)', async () => {
    await open();
    const { home, box } = w;
    containerRow('MariaDB', [home.id, box.id], true);
    const redis = containerRow('Redis', [home.id], true);
    const request = { changes: [{ entry: { kind: 'docker', name: 'Plex' }, enabled: true }] };
    const asked = planOf(await bulk(request));
    expect(asked.holds).toEqual([{ targetName: 'Lokale Platte', names: ['Plex'], with: [] }]);
    // In another window Redis is switched off: every switched-on container now ticks the Lokale Platte and the box.
    w.items.update(redis.id, { enabled: false });
    const before = stored();
    const again = planOf(await bulk({ ...request, confirm: asked.fingerprint }));
    // The same question, but not what was asked: Plex would get the box too.
    const { fingerprint: _a, ...askedBody } = asked;
    const { fingerprint: _b, ...againBody } = again;
    expect(againBody).toEqual(askedBody);
    expect(again.fingerprint).not.toBe(asked.fingerprint);
    expect(stored()).toEqual(before);
    expect(w.containers.byName('Plex')).toBeNull();
    // The yes to the new question writes what it planned.
    expect((await bulk({ ...request, confirm: again.fingerprint })).statusCode).toBe(200);
    expect(w.containers.byName('Plex')).toMatchObject({ enabled: true, targetIds: [home.id, box.id] });
  });

  it('a target named in the order and removed while the route waits for libvirt: invalid_input, nothing written (R2-U1)', async () => {
    await open();
    const { home } = w;
    const docs = folder('Dokumente', [home.id]);
    vmRow(U2, 'Ubuntu Server', [home.id], true);
    // A second disk in the house that no entry ticks yet, so it may be removed.
    const location = path.join(w.root, 'disk2', 'Zweite Platte');
    fs.mkdirSync(location, { recursive: true });
    const second = w.targets.add({ name: 'Zweite Platte', kind: 'local', location, repoId: 'z'.repeat(64) });
    const look = w.vmCatalog.look.bind(w.vmCatalog);
    vi.spyOn(w.vmCatalog, 'look').mockImplementation(async () => {
      const seen = await look();
      w.targets.remove(second.id);
      return seen;
    });
    const before = stored();
    // Asks nothing: without the second look it would be written at once.
    const res = await bulk({
      changes: [{ entry: { kind: 'folders', id: docs.id }, addTargetIds: [second.id] }, { entry: { kind: 'vms', uuid: U2 }, enabled: false }],
    });
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'changes.0' } }]);
    expect(stored()).toEqual(before);
    expect(w.items.get(docs.id)!.targetIds).toEqual([home.id]);
    expect(w.lines.some((line) => line.startsWith('Sammelauftrag'))).toBe(false);
  });

  it('diese App, a transient VM, an entry twice, an unknown target and more than 2000 changes are invalid_input; nothing written', async () => {
    await open();
    const { home } = w;
    const docs = folder('Dokumente', [home.id]);
    const before = stored();
    const refused = (field: string) => ({ error: { code: 'invalid_input', field } });
    const plex = { entry: { kind: 'docker', name: 'Plex' }, enabled: true };
    const cases: [object, string][] = [
      [{ changes: [plex, { entry: { kind: 'docker', name: OWN }, enabled: true }] }, 'changes.1'],
      [{ changes: [{ entry: { kind: 'vms', uuid: U3 }, enabled: true }] }, 'changes.0'],
      [{ changes: [plex, { entry: { kind: 'docker', name: 'Plex' }, enabled: false }] }, 'changes.1'],
      [{ changes: [{ entry: { kind: 'vms', uuid: U1.toUpperCase() }, enabled: true }, { entry: { kind: 'vms', uuid: U1 }, enabled: false }] }, 'changes.1'],
      [{ changes: [{ entry: { kind: 'folders', id: docs.id }, addTargetIds: ['gibt-es-nicht'] }] }, 'changes.0'],
      [{ changes: [{ entry: { kind: 'folders', id: docs.id }, addTargetIds: [home.id], removeTargetIds: [home.id] }] }, 'changes.0'],
      [{ changes: [{ entry: { kind: 'folders', id: docs.id }, addTargetIds: [home.id, home.id] }] }, 'changes.0'],
      [{ changes: [{ entry: { kind: 'folders', id: docs.id } }] }, 'changes.0'],
      [{ changes: [{ entry: { kind: 'docker', name: '../etc' }, enabled: true }] }, 'changes.0'],
      [{ changes: [{ entry: { kind: 'folders', id: docs.id }, enabled: 'ja' }] }, 'changes.0'],
      // The order changes no numbers (so it never makes fewer states) and nothing else of an entry.
      [{ changes: [{ entry: { kind: 'folders', id: docs.id }, enabled: true, retention: { daily: 1, weekly: 0, monthly: 0 } }] }, 'changes.0'],
      [{ changes: [{ entry: { kind: 'docker', name: 'Plex' }, enabled: true, stopWaitSeconds: 30 }] }, 'changes.0'],
      [{ changes: ['Plex'] }, 'changes.0'],
      [{ changes: Array.from({ length: 2001 }, (_, i) => ({ entry: { kind: 'folders', id: `ordner-${i}` }, enabled: false })) }, 'changes'],
      [{ changes: [] }, 'changes'],
      [{}, 'changes'],
      [{ changes: [plex], confirm: 1 }, 'confirm'],
    ];
    for (const [body, field] of cases) {
      const res = await bulk(body);
      expect([res.statusCode, res.json()]).toEqual([400, refused(field)]);
    }
    expect(stored()).toEqual(before);
    expect(w.containers.byName('Plex')).toBeNull();
    // 2000 changes are the most, and allowed.
    const most = await bulk({ changes: Array.from({ length: 2000 }, (_, i) => ({ entry: { kind: 'folders', id: `ordner-${i}` }, enabled: false })) });
    expect(planOf(most).skipped).toHaveLength(2000);
  });

  it('a container without a row while Docker does not answer, a VM to switch on while libvirt does not, a gone entry are skipped with their reason', async () => {
    await open();
    const { home } = w;
    const docs = folder('Dokumente', [home.id], false);
    vmRow(U2, 'Ubuntu Server', [home.id], false);
    containerRow('Nextcloud', [home.id], true);
    w.docker.setAccess('unreachable');
    w.libvirt.setAccess('unreachable');
    const request: BulkRequest = {
      changes: [
        { entry: { kind: 'docker', name: 'Sonarr' }, enabled: true },
        { entry: { kind: 'vms', uuid: U2 }, enabled: true },
        { entry: { kind: 'vms', uuid: U1 }, enabled: true },
        // With a row, a container is switched off without Docker, and a folder needs neither.
        { entry: { kind: 'docker', name: 'Nextcloud' }, enabled: false },
        { entry: { kind: 'folders', id: docs.id }, enabled: true },
      ],
    };
    const plan = planOf(await bulk(request));
    expect(plan.skipped).toEqual([
      { name: 'Sonarr', reason: 'docker_unreachable' },
      { name: 'Ubuntu Server', reason: 'libvirt_unreachable' },
      // Without a row the app knows the VM only by its UUID.
      { name: U1, reason: 'libvirt_unreachable' },
    ]);
    expect(plan.changed).toBe(2);
    expect((await bulk({ ...request, confirm: plan.fingerprint })).json()).toMatchObject({ changed: 2, unchanged: 0 });
    expect(w.containers.byName('Nextcloud')!.enabled).toBe(false);
    expect(w.items.get(docs.id)!.enabled).toBe(true);
    expect(w.vms.byUuid(U2)!.enabled).toBe(false);

    // Gone: a container and a VM Docker and libvirt do not list, a folder that was removed.
    w.docker.setAccess('ok');
    w.libvirt.setAccess('ok');
    const gone = planOf(await bulk({
      changes: [
        { entry: { kind: 'docker', name: 'Ghost' }, enabled: true },
        { entry: { kind: 'vms', uuid: U9 }, enabled: true },
        { entry: { kind: 'folders', id: 'ordner-weg' }, enabled: true },
      ],
    }));
    expect(gone.skipped).toEqual([
      { name: 'Ghost', reason: 'not_found' }, { name: U9, reason: 'not_found' }, { name: 'ordner-weg', reason: 'not_found' },
    ]);
  });

  it('working is true while a backup run works; the run takes no entry switched on meanwhile and passes over one switched off (U1)', async () => {
    // Folders only, on makeApp's own stores: the run backs up with a stand-in for restic that holds the first backup.
    const releases: (() => void)[] = [];
    const backedUp: string[] = [];
    const done = { snapshotId: 's', newBytes: 1, totalBytes: 1, files: 1, durationSeconds: 1, unreadable: [], complete: true };
    const runRestic = {
      backup: vi.fn<ResticClient['backup']>(async (_repo, request) => {
        backedUp.push(request.tags.find((tag) => tag.startsWith('item-'))!);
        if (backedUp.length === 1) await new Promise<void>((resolve) => releases.push(resolve));
        return done;
      }),
      unlock: vi.fn<ResticClient['unlock']>(async () => {}),
      usedBytes: vi.fn<ResticClient['usedBytes']>(async () => 0),
      forget: vi.fn<ResticClient['forget']>(async () => ({ removed: 0, kept: 1 })),
      prune: vi.fn<ResticClient['prune']>(async () => ({ freedBytes: 0 })),
      snapshots: vi.fn<ResticClient['snapshots']>(async () => []),
    };
    const t = makeApp({ runRestic });
    try {
      await whileRunning(t, releases, backedUp);
    } finally {
      for (const release of releases.splice(0)) release();
      await t.close();
    }
  });

  /** The body of the test of U1, on its own app. */
  async function whileRunning(t: TestApp, releases: (() => void)[], backedUp: string[]): Promise<void> {
    const cookie = await signedIn(t.app);
    const location = path.join(t.dataRoot, 'disk1', 'Lokale Platte');
    fs.mkdirSync(location, { recursive: true });
    const home = t.targets.add({ name: 'Lokale Platte', kind: 'local', location, repoId: 'l'.repeat(64) });
    vi.spyOn(t.targetService, 'check').mockResolvedValue({ reachable: true, freeBytes: null, totalBytes: null });
    const made = ['Dokumente', 'Fotos', 'Musik'].map((name) => {
      const folderPath = path.join(t.sharesRoot, name);
      fs.mkdirSync(folderPath, { recursive: true });
      fs.writeFileSync(path.join(folderPath, 'datei.txt'), name);
      return t.items.addFolder(folderPath, [], [home.id]);
    });
    const [docs, photos, music] = made as [Item, Item, Item];
    t.items.update(music.id, { enabled: false });

    const quiet = await post(t.app, '/api/entries/bulk', { changes: [{ entry: { kind: 'folders', id: docs.id }, enabled: true }] }, cookie);
    expect(quiet.json()).toEqual({ changed: 0, unchanged: 1, skipped: [], working: false });

    const runId = t.queue.enqueue('manual', { kind: 'target', targetId: home.id });
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    // While Dokumente is backed up: Fotos off, Musik on.
    const res = await post(t.app, '/api/entries/bulk', {
      changes: [{ entry: { kind: 'folders', id: photos.id }, enabled: false }, { entry: { kind: 'folders', id: music.id }, enabled: true }],
    }, cookie);
    expect(res.json()).toEqual({ changed: 2, unchanged: 0, skipped: [], working: true });
    for (const release of releases.splice(0)) release();
    await t.queue.idle();
    // The run read its entries at its start (Musik is not in it), but reads each again before its turn: Fotos, switched
    // off meanwhile, is passed over. A switch-off counts at once; a switch-on from the next run.
    expect(backedUp).toEqual([`item-${docs.id}`]);
    expect(t.runs.get(runId)).toMatchObject({ result: 'ok' });
    const after = await post(t.app, '/api/entries/bulk', { changes: [{ entry: { kind: 'folders', id: docs.id }, enabled: true }] }, cookie);
    expect(after.json()).toMatchObject({ working: false });
  }

  it('the answer and the log line name no path, no address, no user; the log says Sammelauftrag: 3 geändert, 1 nicht', async () => {
    await open();
    const { home, box } = w;
    const docs = folder('Dokumente', [home.id]);
    const photos = folder('Fotos', [home.id, box.id]);
    stateIn(photos, box);
    w.items.setSourceState(docs.id, { lastSizeBytes: 1_000 });
    containerRow('Nextcloud', [home.id], false);
    w.docker.setAccess('unreachable');
    const request: BulkRequest = {
      changes: [
        { entry: { kind: 'folders', id: docs.id }, addTargetIds: [box.id] },
        { entry: { kind: 'folders', id: photos.id }, removeTargetIds: [box.id] },
        { entry: { kind: 'docker', name: 'Nextcloud' }, enabled: true },
        { entry: { kind: 'docker', name: 'Sonarr' }, enabled: true },
      ],
    };
    const asked = await bulk(request);
    const plan = planOf(asked);
    expect(plan.dropped).toEqual([{ targetName: 'Storage Box', names: ['Fotos'] }]);
    const res = await bulk({ ...request, confirm: plan.fingerprint });
    expect(res.json()).toEqual({ changed: 3, unchanged: 0, skipped: [{ name: 'Sonarr', reason: 'docker_unreachable' }], working: false });
    for (const text of [asked.body, res.body]) {
      for (const word of [w.root, w.root.replaceAll('\\', '/'), w.dir, 'appdata', '127.0.0.1', 'u123456', 'your-storagebox', 'chef', SECRET, home.location]) {
        expect(text).not.toContain(word);
      }
    }
    const logged = w.lines.filter((line) => line.startsWith('Sammelauftrag'));
    expect(logged).toEqual(['Sammelauftrag: 3 geändert, 1 nicht']);
  });

  it('after the write: one changed overview and one changed targets', async () => {
    await open();
    const docs = folder('Dokumente', [w.home.id]);
    const events: ServerEvent[] = [];
    w.t.events.on((event) => events.push(event));
    // A question writes nothing and tells nothing.
    planOf(await bulk({ changes: [{ entry: { kind: 'folders', id: docs.id }, addTargetIds: [w.box.id] }] }));
    expect(events).toEqual([]);
    const res = await bulk({ changes: [{ entry: { kind: 'folders', id: docs.id }, enabled: false }] });
    expect(res.statusCode).toBe(200);
    expect(events).toEqual([{ type: 'changed', what: 'overview' }, { type: 'changed', what: 'targets' }]);
  });
});
